/**
 * EchoNote Staged Transcript Persistence Foundation
 *
 * Phase 2, Step 2.2.3C: Adapter-driven, attempt-isolated staging service
 * for reliable transcript chunk persistence and atomic publication.
 *
 * Guarantees:
 * - Isolated staging namespace per worker lease generation / attempt.
 * - Bounded chunk writes (no unbounded memory or giant single-batch writes).
 * - Immediate abort on lease loss during multi-batch staging.
 * - Deep read-back verification (chunk count, ordering, checksum integrity).
 * - Atomic publication boundary re-checking worker lease generation.
 * - Safe O(1) publication transaction (does not pack all chunks into one transaction).
 * - Incomplete attempts remain strictly invisible to normal transcript readers.
 * - Full Unicode and legacy dual-read compatibility.
 */

import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  IngestionJob,
  TranscriptChunkDocument,
  TranscriptSegment,
  TranscriptStorageMode,
  TranscriptVersionMetadata,
  VersionedTranscriptSegment,
} from '../types';
import {
  buildLegacyInlineProjection,
  createInitialVersionedSegments,
  MAX_CHUNK_BYTES,
  MAX_SEGMENTS_PER_CHUNK,
  splitSegmentsIntoChunks,
  validateTranscriptChunks,
  validateVersionedSegments,
} from './transcriptChunkService.js';

export const DEFAULT_STAGING_BATCH_SIZE = 10;

/**
 * Application-level batch size ceiling for staging transcript chunks.
 *
 * NOTE: This is an EchoNote engineering resource-protection policy, NOT a Firestore
 * write-count limit. Firestore Native mode does not enforce a 500-write transaction ceiling;
 * its constraints are a 10 MiB request limit, 270s transaction duration, 60s idle timeout,
 * and 500 field transforms per document.
 *
 * EchoNote caps batch size at 100 chunks to:
 * 1. Protect worker node heap memory when preparing and serializing chunk batches.
 * 2. Limit Node.js event-loop blocking during payload hashing and serialization.
 * 3. Keep transaction commit latency low and reduce lock contention under concurrent load.
 */
export const MAX_STAGING_BATCH_SIZE = 100;

/**
 * Authoritative Firestore Native mode maximum request size (10 MiB).
 * Reference: https://cloud.google.com/firestore/quotas#limits
 */
export const FIRESTORE_MAX_REQUEST_BYTES = 10 * 1024 * 1024; // 10 MiB (10,485,760 bytes)

/**
 * Application-level estimated transaction payload budget (8 MiB).
 *
 * EchoNote establishes this conservative application-level ceiling to stay comfortably
 * below Firestore's authoritative 10 MiB Commit request limit. Because the application
 * estimator uses UTF-8 JSON serialization and fixed per-document framing allowances
 * as approximations (rather than reconstructing the internal gRPC/protobuf wire representation),
 * this 8 MiB budget provides prudent safety margin against serialization variance,
 * metadata overhead, and protocol framing.
 */
export const MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024; // 8 MiB (8,388,608 bytes)

export type StagingErrorCode =
  | 'INVALID_STAGING_IDENTITY'
  | 'INVALID_STAGING_BATCH_SIZE'
  | 'ATTEMPT_IDENTITY_CONFLICT'
  | 'STALE_WORKER_LEASE'
  | 'LEASE_EXPIRED'
  | 'JOB_NOT_FOUND'
  | 'RECORDING_NOT_FOUND'
  | 'SEGMENT_VALIDATION_FAILED'
  | 'SEGMENT_TOO_LARGE'
  | 'MISSING_STAGED_CHUNK'
  | 'DUPLICATE_STAGED_CHUNK'
  | 'CORRUPTED_STAGED_CHUNK'
  | 'ORDERING_MISMATCH'
  | 'ATTEMPT_NOT_FOUND'
  | 'ATTEMPT_ALREADY_PUBLISHED'
  | 'ATTEMPT_ABANDONED'
  | 'MANIFEST_CONFLICT'
  | 'MANIFEST_INTEGRITY_MISMATCH'
  | 'PUBLICATION_FAILED'
  | 'VERIFICATION_FAILED';

export class TranscriptStagingError extends Error {
  readonly code: StagingErrorCode;
  readonly details?: any;

  constructor(code: StagingErrorCode, message: string, details?: any) {
    super(message);
    this.name = 'TranscriptStagingError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, TranscriptStagingError.prototype);
  }
}

/**
 * Explicit staging attempt identity.
 * Isolates chunk writes across worker retries and lease generations.
 */
export interface StagingAttemptIdentity {
  recordingId: string;
  jobId: string;
  leaseOwner: string;
  leaseGeneration: number;
  transcriptionAttemptId: string;
  transcriptVersion: number;
}

/**
 * Compares two staging attempt identities across all six identity fields.
 */
export function stagingIdentitiesEqual(
  a: StagingAttemptIdentity,
  b: StagingAttemptIdentity
): boolean {
  if (!a || !b) return false;
  return (
    a.recordingId === b.recordingId &&
    a.jobId === b.jobId &&
    a.leaseOwner === b.leaseOwner &&
    a.leaseGeneration === b.leaseGeneration &&
    a.transcriptionAttemptId === b.transcriptionAttemptId &&
    a.transcriptVersion === b.transcriptVersion
  );
}

/**
 * Validates batch size for staging chunk operations.
 * Must be a finite positive integer between 1 and MAX_STAGING_BATCH_SIZE (100).
 *
 * NOTE: MAX_STAGING_BATCH_SIZE is an EchoNote engineering resource-protection policy,
 * not a Firestore write-count limit.
 */
export function validateBatchSize(batchSize: unknown): number {
  if (batchSize === undefined) {
    return DEFAULT_STAGING_BATCH_SIZE;
  }
  if (
    typeof batchSize !== 'number' ||
    !Number.isFinite(batchSize) ||
    !Number.isInteger(batchSize) ||
    batchSize <= 0
  ) {
    throw new TranscriptStagingError(
      'INVALID_STAGING_BATCH_SIZE',
      `Invalid staging batchSize: expected a finite positive integer, received ${batchSize}.`
    );
  }
  if (batchSize > MAX_STAGING_BATCH_SIZE) {
    throw new TranscriptStagingError(
      'INVALID_STAGING_BATCH_SIZE',
      `Staging batchSize ${batchSize} exceeds application-level batch size ceiling of ${MAX_STAGING_BATCH_SIZE} (enforced by EchoNote resource protection policy to bound worker memory and event-loop blocking, not a Firestore write limit).`
    );
  }
  return batchSize;
}

export interface TransactionRequestSizeEstimate {
  estimatedBytes: number;
  chunkPayloadBytes: number;
  attemptRecordBytes: number;
  pathOverheadBytes: number;
  framingOverheadBytes: number;
  isWithinBudget: boolean;
}

export interface RequestSizeEstimationOptions {
  recordingId?: string;
  hasServerTimestamp?: boolean;
  perDocFramingBytes?: number;
}

const DEFAULT_PER_DOC_FRAMING_BYTES = 256;
const SERVER_TIMESTAMP_TRANSFORM_BYTES = 128;
const RESOURCE_PREFIX_ALLOWANCE_BYTES = 64; // "projects/*/databases/(default)/documents/"
const BASELINE_ATTEMPT_RECORD_ESTIMATE_BYTES = 2048;

/**
 * Computes a conservative estimate of the transaction commit request payload size.
 *
 * NOTE ON ESTIMATOR DESIGN & LIMITATIONS:
 * Firestore Native mode enforces an authoritative 10 MiB request limit on Commit operations.
 * The internal Firestore wire format uses gRPC/protobuf encoding, which varies based on field
 * tags, varint encodings, and nested message structures. This function does NOT reconstruct
 * Firestore's exact internal protobuf request bytes.
 *
 * Instead, it computes a conservative application-level approximation by combining:
 * 1. Full UTF-8 JSON serialized byte length of all chunk documents (including segment arrays,
 *    segment IDs, timestamps, speaker labels, checksums, and attempt metadata).
 * 2. Full UTF-8 JSON serialized byte length of the updated staging attempt payload to be
 *    persisted, including the complete chunk manifest array and updated totals.
 * 3. Estimated document resource path lengths for all transaction writes.
 * 4. Fixed per-document framing allowances (256 bytes/doc) and server timestamp transform
 *    allowances (128 bytes/transform) to approximate wire overhead.
 *
 * Batches are checked against MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES (8 MiB), EchoNote's
 * conservative application-level budget. This budget does not guarantee an exact 2 MiB
 * wire-level headroom, but provides a substantial buffer against serialization and framing variance.
 */
export function estimateTransactionRequestBytes(
  chunks: StagedTranscriptChunkDocument[],
  attemptRecord?: StagingAttemptRecord | Record<string, any> | null,
  options?: RequestSizeEstimationOptions
): TransactionRequestSizeEstimate {
  const perDocFraming = options?.perDocFramingBytes ?? DEFAULT_PER_DOC_FRAMING_BYTES;
  const hasServerTimestamp = Boolean(options?.hasServerTimestamp);

  let chunkPayloadBytes = 0;
  let pathOverheadBytes = 0;

  for (const chunk of chunks) {
    chunkPayloadBytes += Buffer.byteLength(JSON.stringify(chunk), 'utf8');

    const recId = chunk.recordingId || options?.recordingId || 'unknown';
    const chunkPath = `recordings/${recId}/stagedAttempts/${recId}_att_${chunk.transcriptionAttemptId}_gen_${chunk.leaseGeneration}/chunks/${chunk.stagedChunkId}`;
    pathOverheadBytes += Buffer.byteLength(chunkPath, 'utf8') + RESOURCE_PREFIX_ALLOWANCE_BYTES;
  }

  let attemptRecordBytes = 0;
  if (attemptRecord) {
    attemptRecordBytes = Buffer.byteLength(JSON.stringify(attemptRecord), 'utf8');
    const recId = attemptRecord.identity?.recordingId || options?.recordingId || 'unknown';
    const attId = attemptRecord.identity?.transcriptionAttemptId || 'unknown';
    const leaseGen = attemptRecord.identity?.leaseGeneration ?? 'unknown';
    const attemptPath = `recordings/${recId}/stagedAttempts/${recId}_att_${attId}_gen_${leaseGen}`;
    pathOverheadBytes += Buffer.byteLength(attemptPath, 'utf8') + RESOURCE_PREFIX_ALLOWANCE_BYTES;
  } else {
    // When attemptRecord is not yet loaded, use a conservative baseline for attempt record + path
    attemptRecordBytes = BASELINE_ATTEMPT_RECORD_ESTIMATE_BYTES;
    pathOverheadBytes += 256 + RESOURCE_PREFIX_ALLOWANCE_BYTES;
  }

  // Framing overhead: 1 write per chunk + 1 write for attempt document
  const totalWriteOperations = chunks.length + 1;
  let framingOverheadBytes = totalWriteOperations * perDocFraming;
  if (hasServerTimestamp) {
    framingOverheadBytes += totalWriteOperations * SERVER_TIMESTAMP_TRANSFORM_BYTES;
  }

  const estimatedBytes =
    chunkPayloadBytes + attemptRecordBytes + pathOverheadBytes + framingOverheadBytes;

  return {
    estimatedBytes,
    chunkPayloadBytes,
    attemptRecordBytes,
    pathOverheadBytes,
    framingOverheadBytes,
    isWithinBudget: estimatedBytes <= MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
  };
}

/**
 * Deterministic chunk identifier within an attempt.
 * Unique across different attempts and lease generations.
 */
export function buildStagedChunkId(identity: StagingAttemptIdentity, chunkIndex: number): string {
  return `${identity.recordingId}_att_${identity.transcriptionAttemptId}_gen_${identity.leaseGeneration}_v${identity.transcriptVersion}_chk_${chunkIndex}`;
}

export function computeChunkChecksum(segments: VersionedTranscriptSegment[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(segments)).digest('hex');
}

export function computeTranscriptChecksum(chunks: Array<{ checksum: string }>): string {
  const combined = chunks.map((c) => c.checksum).join(':');
  return crypto.createHash('sha256').update(combined).digest('hex');
}

export interface StagingChunkManifestEntry {
  chunkIndex: number;
  segmentCount: number;
  byteLength: number;
  checksum: string;
}

export interface StagingManifest {
  identity: StagingAttemptIdentity;
  expectedChunkCount: number;
  totalSegments: number;
  totalBytes: number;
  orderedChunkIndexes: number[];
  chunkManifest: StagingChunkManifestEntry[];
  transcriptChecksum: string;
  storageMode: TranscriptStorageMode;
  sourceLanguage?: string;
  inlineTranscript?: TranscriptSegment[];
  createdAt: string;
}

export interface StagedTranscriptChunkDocument extends TranscriptChunkDocument {
  stagedChunkId: string;
  transcriptionAttemptId: string;
  jobId: string;
  leaseGeneration: number;
  checksum: string;
  createdAt: string;
}

export type StagingAttemptStatus = 'staging' | 'verified' | 'published' | 'abandoned';

export interface StagingAttemptRecord {
  identity: StagingAttemptIdentity;
  recordingLifecycleId?: string;
  status: StagingAttemptStatus;
  expectedChunkCount: number;
  persistedChunkCount: number;
  totalSegments: number;
  totalBytes: number;
  sourceLanguage?: string;
  storageMode: TranscriptStorageMode;
  inlineTranscript?: TranscriptSegment[];
  manifest?: StagingManifest;
  abandonReason?: string;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
}

export interface StagingVerificationResult {
  valid: boolean;
  errors: string[];
  chunkCount: number;
  totalSegments: number;
  totalBytes: number;
}

export interface PublishTranscriptVersionParams {
  identity: StagingAttemptIdentity;
  expectedLifecycleId?: string;
  userId: string;
  sourceLanguage?: string;
  contentHash?: string;
  targetLanguageStrategy?: string;
  now?: Date | string | number;
  abortSignal?: AbortSignal;
}

export interface PublishTranscriptVersionResult {
  published: boolean;
  alreadyPublished?: boolean;
  version: number;
  recordingId: string;
  storageMode: TranscriptStorageMode;
  chunkCount: number;
  segmentCount: number;
  totalBytes: number;
  publishedAt: string;
}

/**
 * Adapter interface decoupling the staging service from underlying Firestore operations.
 */
export interface TranscriptStagingPersistenceAdapter {
  initStagingAttempt(
    identity: StagingAttemptIdentity,
    metadata: {
      expectedChunkCount: number;
      totalSegments: number;
      totalBytes: number;
      sourceLanguage?: string;
      storageMode: TranscriptStorageMode;
      inlineTranscript?: TranscriptSegment[];
      manifest?: StagingManifest;
    }
  ): Promise<StagingAttemptRecord>;

  getStagingAttempt(identity: StagingAttemptIdentity): Promise<StagingAttemptRecord | null>;

  writeStagedChunkBatch(
    identity: StagingAttemptIdentity,
    chunks: StagedTranscriptChunkDocument[],
    now?: Date | string | number
  ): Promise<void>;

  readStagedChunks(identity: StagingAttemptIdentity): Promise<StagedTranscriptChunkDocument[]>;

  verifyStagedAttempt(
    identity: StagingAttemptIdentity,
    expected?: {
      expectedChunkCount: number;
      totalSegments: number;
      totalBytes: number;
    }
  ): Promise<StagingVerificationResult>;

  publishTranscriptVersion(
    params: PublishTranscriptVersionParams
  ): Promise<PublishTranscriptVersionResult>;

  abandonStagingAttempt(identity: StagingAttemptIdentity, reason: string): Promise<void>;

  validateWorkerLease(
    jobId: string,
    leaseOwner: string,
    leaseGeneration: number
  ): Promise<boolean>;

  getPublishedVersionMetadata(
    recordingId: string,
    version: number
  ): Promise<TranscriptVersionMetadata | null>;

  getPublishedChunk(
    recordingId: string,
    version: number,
    chunkIndex: number
  ): Promise<TranscriptChunkDocument | null>;
}

export function validateStagingAttemptIdentity(identity: StagingAttemptIdentity): void {
  if (!identity || typeof identity !== 'object') {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'Staging identity must be an object.');
  }
  if (!identity.recordingId || typeof identity.recordingId !== 'string') {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'recordingId is required.');
  }
  if (!identity.jobId || typeof identity.jobId !== 'string') {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'jobId is required.');
  }
  if (!identity.leaseOwner || typeof identity.leaseOwner !== 'string') {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'leaseOwner is required.');
  }
  if (typeof identity.leaseGeneration !== 'number' || identity.leaseGeneration < 0) {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'Valid leaseGeneration is required.');
  }
  if (!identity.transcriptionAttemptId || typeof identity.transcriptionAttemptId !== 'string') {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'transcriptionAttemptId is required.');
  }
  if (typeof identity.transcriptVersion !== 'number' || identity.transcriptVersion <= 0) {
    throw new TranscriptStagingError('INVALID_STAGING_IDENTITY', 'transcriptVersion must be >= 1.');
  }
}

export function buildStagingManifest(params: {
  identity: StagingAttemptIdentity;
  chunks: StagedTranscriptChunkDocument[];
  totalSegments: number;
  totalBytes: number;
  storageMode: TranscriptStorageMode;
  sourceLanguage?: string;
  inlineTranscript?: TranscriptSegment[];
  createdAt?: string;
}): StagingManifest {
  const { identity, chunks, totalSegments, totalBytes, storageMode, sourceLanguage, inlineTranscript } = params;
  validateStagingAttemptIdentity(identity);

  const sortedChunks = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const orderedChunkIndexes = sortedChunks.map((c) => c.chunkIndex);
  const chunkManifest: StagingChunkManifestEntry[] = sortedChunks.map((c) => ({
    chunkIndex: c.chunkIndex,
    segmentCount: c.segmentCount,
    byteLength: c.byteLength,
    checksum: c.checksum,
  }));

  const transcriptChecksum = computeTranscriptChecksum(chunkManifest);

  return {
    identity: { ...identity },
    expectedChunkCount: sortedChunks.length,
    totalSegments,
    totalBytes,
    orderedChunkIndexes,
    chunkManifest,
    transcriptChecksum,
    storageMode,
    ...(sourceLanguage !== undefined ? { sourceLanguage } : {}),
    ...(inlineTranscript !== undefined ? { inlineTranscript: [...inlineTranscript] } : {}),
    createdAt: params.createdAt ?? new Date().toISOString(),
  };
}

export function manifestsEqual(a: StagingManifest, b: StagingManifest): boolean {
  if (
    a.expectedChunkCount !== b.expectedChunkCount ||
    a.totalSegments !== b.totalSegments ||
    a.totalBytes !== b.totalBytes ||
    a.transcriptChecksum !== b.transcriptChecksum ||
    a.storageMode !== b.storageMode ||
    a.sourceLanguage !== b.sourceLanguage ||
    a.orderedChunkIndexes.length !== b.orderedChunkIndexes.length ||
    a.chunkManifest.length !== b.chunkManifest.length
  ) {
    return false;
  }

  for (let i = 0; i < a.orderedChunkIndexes.length; i++) {
    if (a.orderedChunkIndexes[i] !== b.orderedChunkIndexes[i]) {
      return false;
    }
  }

  for (let i = 0; i < a.chunkManifest.length; i++) {
    const ma = a.chunkManifest[i];
    const mb = b.chunkManifest[i];
    if (
      ma.chunkIndex !== mb.chunkIndex ||
      ma.segmentCount !== mb.segmentCount ||
      ma.byteLength !== mb.byteLength ||
      ma.checksum !== mb.checksum
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Prepares raw transcript segments for staged persistence:
 * - Generates / preserves stable segment IDs
 * - Validates segment integrity and bounds
 * - Splits into chunks adhering to 200 segments / 256 KiB limits
 * - Derives legacy storage projection
 * - Formats staged chunk documents with deterministic checksums and attempt keys
 * - Builds an independent staging manifest recording all expectations upfront
 */
export function prepareStagedChunks(params: {
  identity: StagingAttemptIdentity;
  rawSegments: Array<Omit<TranscriptSegment, 'segmentId'> & { segmentId?: string }>;
  maxSegmentsPerChunk?: number;
  maxChunkBytes?: number;
  now?: string;
}): {
  versionedSegments: VersionedTranscriptSegment[];
  chunks: StagedTranscriptChunkDocument[];
  totalSegments: number;
  totalBytes: number;
  storageMode: TranscriptStorageMode;
  inlineTranscript?: TranscriptSegment[];
  manifest: StagingManifest;
} {
  const { identity, rawSegments } = params;
  validateStagingAttemptIdentity(identity);

  const versionedSegments = createInitialVersionedSegments(rawSegments as TranscriptSegment[]);

  const segValidation = validateVersionedSegments(versionedSegments, {
    maxSingleSegmentBytes: params.maxChunkBytes ?? MAX_CHUNK_BYTES,
  });
  if (!segValidation.valid) {
    const first = segValidation.errors[0];
    throw new TranscriptStagingError(
      first.code === 'SEGMENT_TOO_LARGE' ? 'SEGMENT_TOO_LARGE' : 'SEGMENT_VALIDATION_FAILED',
      first.message,
      segValidation.errors
    );
  }

  const chunkDocs = splitSegmentsIntoChunks(
    identity.recordingId,
    identity.transcriptVersion,
    versionedSegments,
    {
      maxSegmentsPerChunk: params.maxSegmentsPerChunk ?? MAX_SEGMENTS_PER_CHUNK,
      maxChunkBytes: params.maxChunkBytes ?? MAX_CHUNK_BYTES,
    }
  );

  const nowIso = params.now ?? new Date().toISOString();
  let totalBytes = 0;

  const stagedChunks: StagedTranscriptChunkDocument[] = chunkDocs.map((chunk) => {
    totalBytes += chunk.byteLength;
    const checksum = computeChunkChecksum(chunk.segments);
    const stagedChunkId = buildStagedChunkId(identity, chunk.chunkIndex);

    return {
      ...chunk,
      stagedChunkId,
      transcriptionAttemptId: identity.transcriptionAttemptId,
      jobId: identity.jobId,
      leaseGeneration: identity.leaseGeneration,
      checksum,
      createdAt: nowIso,
    };
  });

  const projection = buildLegacyInlineProjection(versionedSegments);

  const manifest = buildStagingManifest({
    identity,
    chunks: stagedChunks,
    totalSegments: versionedSegments.length,
    totalBytes,
    storageMode: projection.storageMode,
    inlineTranscript: projection.inlineTranscript,
    createdAt: nowIso,
  });

  return {
    versionedSegments,
    chunks: stagedChunks,
    totalSegments: versionedSegments.length,
    totalBytes,
    storageMode: projection.storageMode,
    inlineTranscript: projection.inlineTranscript,
    manifest,
  };
}

/**
 * Persists transcript chunks in bounded batches, checking lease ownership
 * before each batch write. Aborts immediately if lease is lost.
 */
export async function stageTranscriptChunks(params: {
  identity: StagingAttemptIdentity;
  chunks: StagedTranscriptChunkDocument[];
  adapter: TranscriptStagingPersistenceAdapter;
  metadata: {
    totalSegments: number;
    totalBytes: number;
    sourceLanguage?: string;
    storageMode: TranscriptStorageMode;
    inlineTranscript?: TranscriptSegment[];
    manifest?: StagingManifest;
  };
  batchSize?: number;
  now?: Date | string | number;
  abortSignal?: AbortSignal;
}): Promise<StagingAttemptRecord> {
  const { identity, chunks, adapter, metadata, abortSignal } = params;

  // Validate batch size and identity immediately before any attempt initialization or persistence
  const batchSize = validateBatchSize(params.batchSize);
  validateStagingAttemptIdentity(identity);

  if (abortSignal?.aborted) {
    throw new TranscriptStagingError(
      'STALE_WORKER_LEASE',
      `Worker ${identity.leaseOwner} was cancelled before staging initialization for job ${identity.jobId}.`
    );
  }

  // Initial lease check
  const leaseValid = await adapter.validateWorkerLease(
    identity.jobId,
    identity.leaseOwner,
    identity.leaseGeneration
  );
  if (!leaseValid) {
    throw new TranscriptStagingError(
      'STALE_WORKER_LEASE',
      `Worker ${identity.leaseOwner} with leaseGeneration ${identity.leaseGeneration} has lost lease for job ${identity.jobId}.`
    );
  }
  if (abortSignal?.aborted) {
    throw new TranscriptStagingError(
      'STALE_WORKER_LEASE',
      `Worker ${identity.leaseOwner} was cancelled during initial lease validation for job ${identity.jobId}.`
    );
  }

  // If a manifest was not explicitly passed in metadata, generate one independently upfront
  const manifest =
    metadata.manifest ??
    buildStagingManifest({
      identity,
      chunks,
      totalSegments: metadata.totalSegments,
      totalBytes: metadata.totalBytes,
      storageMode: metadata.storageMode,
      sourceLanguage: metadata.sourceLanguage,
      inlineTranscript: metadata.inlineTranscript,
      createdAt: params.now ? new Date(params.now).toISOString() : new Date().toISOString(),
    });

  // Initialize staging attempt record with independent manifest
  const attemptRecord = await adapter.initStagingAttempt(identity, {
    expectedChunkCount: chunks.length,
    totalSegments: metadata.totalSegments,
    totalBytes: metadata.totalBytes,
    sourceLanguage: metadata.sourceLanguage,
    storageMode: metadata.storageMode,
    inlineTranscript: metadata.inlineTranscript,
    manifest,
  });

  // Persist in bounded batches
  for (let i = 0; i < chunks.length; i += batchSize) {
    if (abortSignal?.aborted) {
      throw new TranscriptStagingError(
        'STALE_WORKER_LEASE',
        `Worker ${identity.leaseOwner} was cancelled during batch staging at chunk offset ${i}.`
      );
    }

    // Re-verify lease before writing each batch
    const activeLease = await adapter.validateWorkerLease(
      identity.jobId,
      identity.leaseOwner,
      identity.leaseGeneration
    );
    if (!activeLease) {
      throw new TranscriptStagingError(
        'STALE_WORKER_LEASE',
        `Worker ${identity.leaseOwner} lost lease during batch staging at chunk offset ${i}.`
      );
    }
    if (abortSignal?.aborted) {
      throw new TranscriptStagingError(
        'STALE_WORKER_LEASE',
        `Worker ${identity.leaseOwner} was cancelled during batch lease validation at chunk offset ${i}.`
      );
    }

    const batch = chunks.slice(i, i + batchSize);
    await adapter.writeStagedChunkBatch(identity, batch, params.now);
  }

  return attemptRecord;
}

/**
 * Deeply verifies staged chunks before publication against an independently established manifest:
 * - Expected chunk count matches exactly
 * - Sequential chunk indexing (0 to N-1)
 * - Deterministic attempt-isolated chunk keys
 * - Checksum integrity of each chunk and transcript checksum
 * - Total segments and total serialized byte totals match manifest expectations
 * - No extra, missing, duplicate, reordered, or modified chunks
 */
export async function verifyStagedTranscript(params: {
  identity: StagingAttemptIdentity;
  adapter: TranscriptStagingPersistenceAdapter;
  expectedChunkCount?: number;
  totalSegments?: number;
  totalBytes?: number;
  manifest?: StagingManifest;
}): Promise<StagingVerificationResult> {
  const { identity, adapter } = params;
  validateStagingAttemptIdentity(identity);

  const attempt = await adapter.getStagingAttempt(identity);
  if (!attempt) {
    return {
      valid: false,
      errors: [`Staging attempt not found for ${identity.transcriptionAttemptId}`],
      chunkCount: 0,
      totalSegments: 0,
      totalBytes: 0,
    };
  }

  // Determine the authoritative independent manifest
  const manifest: StagingManifest | undefined = params.manifest ?? attempt.manifest;

  // Expected totals from manifest, falling back to params or attempt record
  const expectedChunkCount =
    manifest?.expectedChunkCount ?? params.expectedChunkCount ?? attempt.expectedChunkCount;
  const expectedTotalSegments =
    manifest?.totalSegments ?? params.totalSegments ?? attempt.totalSegments;
  const expectedTotalBytes =
    manifest?.totalBytes ?? params.totalBytes ?? attempt.totalBytes;

  const stagedChunks = await adapter.readStagedChunks(identity);
  const errors: string[] = [];

  if (stagedChunks.length !== expectedChunkCount) {
    errors.push(
      `Chunk count mismatch: expected ${expectedChunkCount}, found ${stagedChunks.length}`
    );
  }

  // Sort by chunkIndex
  const sorted = [...stagedChunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  let accumulatedSegments = 0;
  let accumulatedBytes = 0;

  const seenIndexes = new Set<number>();
  const seenIds = new Set<string>();

  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i];

    // Check duplicate chunk index
    if (seenIndexes.has(chunk.chunkIndex)) {
      errors.push(`Duplicate chunk index detected: ${chunk.chunkIndex}`);
    } else {
      seenIndexes.add(chunk.chunkIndex);
    }

    // Check duplicate chunk identity
    if (seenIds.has(chunk.stagedChunkId)) {
      errors.push(`Duplicate chunk identity detected: ${chunk.stagedChunkId}`);
    } else {
      seenIds.add(chunk.stagedChunkId);
    }

    // Verify sequential indexing 0..N-1
    if (chunk.chunkIndex !== i) {
      errors.push(`Chunk index mismatch: expected sequential index ${i}, found ${chunk.chunkIndex}`);
    }

    // Verify attempt identity on every chunk
    if (chunk.recordingId !== identity.recordingId) {
      errors.push(
        `Chunk recordingId mismatch at index ${i}: expected ${identity.recordingId}, found ${chunk.recordingId}`
      );
    }
    if (chunk.transcriptionAttemptId !== identity.transcriptionAttemptId) {
      errors.push(
        `Chunk transcriptionAttemptId mismatch at index ${i}: expected ${identity.transcriptionAttemptId}, found ${chunk.transcriptionAttemptId}`
      );
    }
    if (chunk.leaseGeneration !== identity.leaseGeneration) {
      errors.push(
        `Chunk leaseGeneration mismatch at index ${i}: expected ${identity.leaseGeneration}, found ${chunk.leaseGeneration}`
      );
    }
    if (chunk.jobId !== identity.jobId) {
      errors.push(
        `Chunk jobId mismatch at index ${i}: expected ${identity.jobId}, found ${chunk.jobId}`
      );
    }
    if (chunk.version !== identity.transcriptVersion) {
      errors.push(
        `Chunk version mismatch at index ${i}: expected ${identity.transcriptVersion}, found ${chunk.version}`
      );
    }

    const expectedId = buildStagedChunkId(identity, chunk.chunkIndex);
    if (chunk.stagedChunkId !== expectedId) {
      errors.push(
        `Chunk identity mismatch at index ${i}: expected ${expectedId}, found ${chunk.stagedChunkId}`
      );
    }

    // Verify matching segment count inside chunk
    if (chunk.segments.length !== chunk.segmentCount) {
      errors.push(
        `Chunk segment count mismatch at index ${i}: chunk.segmentCount=${chunk.segmentCount}, actual segments.length=${chunk.segments.length}`
      );
    }

    const computedChecksum = computeChunkChecksum(chunk.segments);
    if (chunk.checksum !== computedChecksum) {
      errors.push(
        `Corrupted chunk at index ${i}: checksum mismatch (computed ${computedChecksum}, stored ${chunk.checksum})`
      );
    }

    // Verify against independent manifest entry if manifest is available
    if (manifest && manifest.chunkManifest) {
      const manifestEntry = manifest.chunkManifest.find((m) => m.chunkIndex === chunk.chunkIndex);
      if (!manifestEntry) {
        errors.push(
          `Unexpected chunk at index ${chunk.chunkIndex} not found in staging manifest`
        );
      } else {
        if (manifestEntry.segmentCount !== chunk.segments.length) {
          errors.push(
            `Chunk segment count mismatch against manifest at index ${chunk.chunkIndex}: manifest=${manifestEntry.segmentCount}, actual=${chunk.segments.length}`
          );
        }
        if (manifestEntry.byteLength !== chunk.byteLength) {
          errors.push(
            `Chunk byte length mismatch against manifest at index ${chunk.chunkIndex}: manifest=${manifestEntry.byteLength}, actual=${chunk.byteLength}`
          );
        }
        if (manifestEntry.checksum !== computedChecksum) {
          errors.push(
            `Chunk checksum mismatch against manifest at index ${chunk.chunkIndex}: manifest=${manifestEntry.checksum}, computed=${computedChecksum}`
          );
        }
      }
    }

    if (chunk.segments.length > MAX_SEGMENTS_PER_CHUNK) {
      errors.push(
        `Chunk at index ${i} exceeds max segments limit (${chunk.segments.length} > ${MAX_SEGMENTS_PER_CHUNK})`
      );
    }

    if (chunk.byteLength > MAX_CHUNK_BYTES) {
      errors.push(
        `Chunk at index ${i} exceeds max byte length (${chunk.byteLength} > ${MAX_CHUNK_BYTES})`
      );
    }

    accumulatedSegments += chunk.segments.length;
    accumulatedBytes += chunk.byteLength;
  }

  // Ensure all indices from 0 to expectedChunkCount - 1 are present
  for (let idx = 0; idx < expectedChunkCount; idx++) {
    if (!seenIndexes.has(idx)) {
      errors.push(`Missing chunk at index ${idx} in sequence 0..${expectedChunkCount - 1}`);
    }
  }

  // Verify total segments against independently recorded expectations
  if (accumulatedSegments !== expectedTotalSegments) {
    errors.push(
      `Total segment count mismatch: expected ${expectedTotalSegments}, accumulated ${accumulatedSegments}`
    );
  }

  // Verify total serialized bytes against independently recorded expectations
  if (accumulatedBytes !== expectedTotalBytes) {
    errors.push(
      `Total serialized byte length mismatch: expected ${expectedTotalBytes}, accumulated ${accumulatedBytes}`
    );
  }

  // Verify full transcript checksum against independent manifest
  if (manifest && manifest.transcriptChecksum) {
    const chunkManifestList: StagingChunkManifestEntry[] = sorted.map((c) => ({
      chunkIndex: c.chunkIndex,
      segmentCount: c.segmentCount,
      byteLength: c.byteLength,
      checksum: computeChunkChecksum(c.segments),
    }));
    const actualTranscriptChecksum = computeTranscriptChecksum(chunkManifestList);
    if (actualTranscriptChecksum !== manifest.transcriptChecksum) {
      errors.push(
        `Transcript checksum mismatch against manifest: expected ${manifest.transcriptChecksum}, computed ${actualTranscriptChecksum}`
      );
    }
  }

  // Also run standard transcript chunk validation
  const chunkValidation = validateTranscriptChunks(sorted);
  if (!chunkValidation.valid) {
    for (const err of chunkValidation.errors) {
      errors.push(`${err.code}: ${err.message}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    chunkCount: sorted.length,
    totalSegments: accumulatedSegments,
    totalBytes: accumulatedBytes,
  };
}

/**
 * Atomically publishes a verified staged transcript version:
 * 1. Deeply verifies staged chunks.
 * 2. Re-verifies worker lease generation inside atomic publication boundary.
 * 3. Commits metadata and updates recording's activeTranscriptVersion.
 * 4. Transaction remains O(1) bounded (does not pack all transcript chunks into one transaction).
 */
export async function publishStagedTranscript(params: {
  identity: StagingAttemptIdentity;
  userId: string;
  sourceLanguage?: string;
  contentHash?: string;
  targetLanguageStrategy?: string;
  adapter: TranscriptStagingPersistenceAdapter;
  expectedChunkCount: number;
  totalSegments: number;
  totalBytes: number;
  now?: Date | string | number;
  abortSignal?: AbortSignal;
}): Promise<PublishTranscriptVersionResult> {
  const { identity, adapter, expectedChunkCount, totalSegments, totalBytes, abortSignal } = params;
  validateStagingAttemptIdentity(identity);

  if (abortSignal?.aborted) {
    throw new TranscriptStagingError(
      'STALE_WORKER_LEASE',
      `Worker ${identity.leaseOwner} was cancelled before transcript verification and publication.`
    );
  }

  // 1. Verify complete staged version before publication
  const verification = await verifyStagedTranscript({
    identity,
    adapter,
    expectedChunkCount,
    totalSegments,
    totalBytes,
  });

  if (!verification.valid) {
    throw new TranscriptStagingError(
      'VERIFICATION_FAILED',
      `Cannot publish transcript version: verification failed. Errors: ${verification.errors.join('; ')}`,
      verification.errors
    );
  }

  if (abortSignal?.aborted) {
    throw new TranscriptStagingError(
      'STALE_WORKER_LEASE',
      `Worker ${identity.leaseOwner} was cancelled before atomic publication.`
    );
  }

  // 2. Perform atomic publication with lease generation recheck inside the transaction boundary
  return adapter.publishTranscriptVersion({
    identity,
    userId: params.userId,
    sourceLanguage: params.sourceLanguage,
    contentHash: params.contentHash,
    targetLanguageStrategy: params.targetLanguageStrategy,
    now: params.now,
    abortSignal,
  });
}

/**
 * Creates an in-memory persistence adapter for hermetic unit testing.
 */
export function createInMemoryTranscriptStagingAdapter(initialData?: {
  jobs?: Map<string, IngestionJob>;
  recordings?: Map<string, AudioToTextRecord>;
}): TranscriptStagingPersistenceAdapter & {
  jobs: Map<string, IngestionJob>;
  recordings: Map<string, AudioToTextRecord>;
  stagedAttempts: Map<string, StagingAttemptRecord>;
  stagedChunks: Map<string, StagedTranscriptChunkDocument>;
  publishedVersions: Map<string, TranscriptVersionMetadata>;
  publishedChunks: Map<string, TranscriptChunkDocument>;
  publicationTxDocWrites: number;
} {
  const jobs = initialData?.jobs ?? new Map<string, IngestionJob>();
  const recordings = initialData?.recordings ?? new Map<string, AudioToTextRecord>();
  const stagedAttempts = new Map<string, StagingAttemptRecord>();
  const stagedChunks = new Map<string, StagedTranscriptChunkDocument>();
  const publishedVersions = new Map<string, TranscriptVersionMetadata>();
  const publishedChunks = new Map<string, TranscriptChunkDocument>();
  let publicationTxDocWrites = 0;

  function attemptKey(identity: StagingAttemptIdentity): string {
    return `${identity.recordingId}_${identity.transcriptionAttemptId}_gen_${identity.leaseGeneration}`;
  }

  return {
    jobs,
    recordings,
    stagedAttempts,
    stagedChunks,
    publishedVersions,
    publishedChunks,
    get publicationTxDocWrites() {
      return publicationTxDocWrites;
    },

    async validateWorkerLease(
      jobId: string,
      leaseOwner: string,
      leaseGeneration: number
    ): Promise<boolean> {
      const job = jobs.get(jobId);
      if (!job) return false;
      if (job.status !== 'leased' && job.status !== 'processing') return false;
      if (job.leaseOwner !== leaseOwner) return false;
      if (job.leaseGeneration !== leaseGeneration) return false;
      if (job.leaseExpiresAt && new Date(job.leaseExpiresAt).getTime() < Date.now()) {
        return false;
      }
      return true;
    },

    async initStagingAttempt(identity, metadata): Promise<StagingAttemptRecord> {
      const key = attemptKey(identity);
      const nowIso = new Date().toISOString();

      const existing = stagedAttempts.get(key);
      if (existing) {
        // If manifest is provided, verify whether this retry has conflicting transcript content
        if (existing.manifest && metadata.manifest) {
          if (!manifestsEqual(existing.manifest, metadata.manifest)) {
            throw new TranscriptStagingError(
              'MANIFEST_CONFLICT',
              `Conflicting retry for attempt ${identity.transcriptionAttemptId}: manifest contents do not match previously initialized staging manifest.`
            );
          }
        } else if (
          existing.expectedChunkCount !== metadata.expectedChunkCount ||
          existing.totalSegments !== metadata.totalSegments ||
          existing.totalBytes !== metadata.totalBytes
        ) {
          throw new TranscriptStagingError(
            'MANIFEST_CONFLICT',
            `Conflicting retry for attempt ${identity.transcriptionAttemptId}: expected totals do not match previously initialized staging attempt.`
          );
        }

        // Idempotent re-initialization of identical attempt
        return existing;
      }

      const record: StagingAttemptRecord = {
        identity,
        status: 'staging',
        expectedChunkCount: metadata.expectedChunkCount,
        persistedChunkCount: 0,
        totalSegments: metadata.totalSegments,
        totalBytes: metadata.totalBytes,
        sourceLanguage: metadata.sourceLanguage,
        storageMode: metadata.storageMode,
        inlineTranscript: metadata.inlineTranscript,
        manifest: metadata.manifest,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      stagedAttempts.set(key, record);
      return record;
    },

    async getStagingAttempt(identity): Promise<StagingAttemptRecord | null> {
      return stagedAttempts.get(attemptKey(identity)) ?? null;
    },

    async writeStagedChunkBatch(identity, chunks, now): Promise<void> {
      const nowMs = now ? new Date(now).getTime() : Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // ============================================================================
      // 1. TRANSACTION REQUEST-SIZE ESTIMATION & CONSTRAINTS ENFORCEMENT
      // ============================================================================
      const key = attemptKey(identity);
      const attempt = stagedAttempts.get(key) ?? null;

      // Construct representation of the updated attempt payload without mutating fetched record
      const updatedAttempt: StagingAttemptRecord | null = attempt
        ? {
            ...attempt,
            persistedChunkCount: attempt.persistedChunkCount + chunks.length,
            updatedAt: nowIso,
          }
        : null;

      const sizeEstimate = estimateTransactionRequestBytes(chunks, updatedAttempt, {
        recordingId: identity.recordingId,
      });

      if (!sizeEstimate.isWithinBudget) {
        throw new TranscriptStagingError(
          'INVALID_STAGING_BATCH_SIZE',
          `Cannot write batch: estimated transaction request size of ${sizeEstimate.estimatedBytes} bytes exceeds application payload budget of ${MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES} bytes (8 MiB budget providing headroom below Firestore's 10 MiB limit). Chunk payload: ${sizeEstimate.chunkPayloadBytes} bytes, attempt record: ${sizeEstimate.attemptRecordBytes} bytes, overhead: ${sizeEstimate.pathOverheadBytes + sizeEstimate.framingOverheadBytes} bytes.`
        );
      }

      // ============================================================================
      // 2. ATOMIC TRANSACTION BOUNDARY SIMULATION FOR CHUNK WRITES
      // ============================================================================
      const job = jobs.get(identity.jobId);
      if (!job) {
        throw new TranscriptStagingError('JOB_NOT_FOUND', `Job ${identity.jobId} not found.`);
      }

      if (job.status !== 'leased' && job.status !== 'processing') {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot write chunks: job is in status "${job.status}", expected leased/processing.`
        );
      }

      if (job.leaseOwner !== identity.leaseOwner) {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot write chunks: worker "${identity.leaseOwner}" is not current lease owner (current="${job.leaseOwner}").`
        );
      }

      if (job.leaseGeneration !== identity.leaseGeneration) {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot write chunks: worker lease generation ${identity.leaseGeneration} is fenced out (current generation=${job.leaseGeneration}).`
        );
      }

      if (job.leaseExpiresAt && new Date(job.leaseExpiresAt).getTime() < nowMs) {
        throw new TranscriptStagingError(
          'LEASE_EXPIRED',
          `Cannot write chunks: lease expired at ${job.leaseExpiresAt} (now=${new Date(nowMs).toISOString()}).`
        );
      }

      for (const chunk of chunks) {
        stagedChunks.set(chunk.stagedChunkId, { ...chunk });
      }

      if (updatedAttempt) {
        stagedAttempts.set(key, updatedAttempt);
      }
    },

    async readStagedChunks(identity): Promise<StagedTranscriptChunkDocument[]> {
      const results: StagedTranscriptChunkDocument[] = [];
      for (const chunk of stagedChunks.values()) {
        if (
          chunk.recordingId === identity.recordingId &&
          chunk.transcriptionAttemptId === identity.transcriptionAttemptId &&
          chunk.leaseGeneration === identity.leaseGeneration &&
          chunk.version === identity.transcriptVersion
        ) {
          results.push({ ...chunk });
        }
      }
      return results.sort((a, b) => a.chunkIndex - b.chunkIndex);
    },

    async verifyStagedAttempt(identity, expected): Promise<StagingVerificationResult> {
      return verifyStagedTranscript({
        identity,
        adapter: this,
        expectedChunkCount: expected?.expectedChunkCount,
        totalSegments: expected?.totalSegments,
        totalBytes: expected?.totalBytes,
      });
    },

    async publishTranscriptVersion(
      params: PublishTranscriptVersionParams
    ): Promise<PublishTranscriptVersionResult> {
      const { identity, userId, sourceLanguage } = params;
      const nowMs = params.now ? new Date(params.now).getTime() : Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // ============================================================================
      // ATOMIC TRANSACTION BOUNDARY SIMULATION
      // ============================================================================
      publicationTxDocWrites = 0;

      // 1. Re-check worker lease owner, generation, status, and expiry INSIDE publication boundary
      const job = jobs.get(identity.jobId);
      if (!job) {
        throw new TranscriptStagingError('JOB_NOT_FOUND', `Job ${identity.jobId} not found.`);
      }
      if (job.status !== 'leased' && job.status !== 'processing') {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot publish: job is in status "${job.status}", expected leased/processing.`
        );
      }
      if (job.leaseOwner !== identity.leaseOwner) {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot publish: worker "${identity.leaseOwner}" is not lease owner (current="${job.leaseOwner}").`
        );
      }
      if (job.leaseGeneration !== identity.leaseGeneration) {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot publish: worker generation ${identity.leaseGeneration} is fenced out by current generation ${job.leaseGeneration}.`
        );
      }
      if (job.leaseExpiresAt && new Date(job.leaseExpiresAt).getTime() < nowMs) {
        throw new TranscriptStagingError(
          'LEASE_EXPIRED',
          `Cannot publish: worker lease expired at ${job.leaseExpiresAt} (now=${nowIso}).`
        );
      }

      const rec = recordings.get(identity.recordingId);
      if (!rec) {
        throw new TranscriptStagingError(
          'RECORDING_NOT_FOUND',
          `Recording ${identity.recordingId} not found.`
        );
      }

      const attempt = stagedAttempts.get(attemptKey(identity));
      if (!attempt) {
        throw new TranscriptStagingError(
          'ATTEMPT_NOT_FOUND',
          `Staging attempt ${identity.transcriptionAttemptId} not found.`
        );
      }

      const versionMetaKey = `${identity.recordingId}_v${identity.transcriptVersion}`;
      const existingVersionMeta = publishedVersions.get(versionMetaKey);

      // Tightened Idempotent publication & downgrade protection check:
      // Must verify recordingId, jobId, transcriptionAttemptId, leaseGeneration, transcriptVersion, and published status
      if (
        typeof rec.activeTranscriptVersion === 'number' &&
        rec.activeTranscriptVersion > identity.transcriptVersion
      ) {
        throw new TranscriptStagingError(
          'ATTEMPT_ALREADY_PUBLISHED',
          `Cannot publish stale transcript version ${identity.transcriptVersion}: recording ${identity.recordingId} already has activeTranscriptVersion ${rec.activeTranscriptVersion}.`
        );
      }

      if (rec.activeTranscriptVersion === identity.transcriptVersion) {
        const isExactAttemptMatch =
          attempt.status === 'published' &&
          attempt.identity.recordingId === identity.recordingId &&
          attempt.identity.jobId === identity.jobId &&
          attempt.identity.transcriptionAttemptId === identity.transcriptionAttemptId &&
          attempt.identity.leaseGeneration === identity.leaseGeneration &&
          attempt.identity.transcriptVersion === identity.transcriptVersion &&
          existingVersionMeta !== undefined &&
          (existingVersionMeta as any).transcriptionAttemptId === identity.transcriptionAttemptId &&
          (existingVersionMeta as any).leaseGeneration === identity.leaseGeneration;

        if (isExactAttemptMatch) {
          return {
            published: true,
            alreadyPublished: true,
            version: identity.transcriptVersion,
            recordingId: identity.recordingId,
            storageMode: attempt.storageMode,
            chunkCount: attempt.expectedChunkCount,
            segmentCount: attempt.totalSegments,
            totalBytes: attempt.totalBytes,
            publishedAt: attempt.publishedAt ?? nowIso,
          };
        } else {
          // Version is already active or published by a DIFFERENT attempt
          throw new TranscriptStagingError(
            'ATTEMPT_ALREADY_PUBLISHED',
            `Transcript version ${identity.transcriptVersion} is already published by another attempt; cannot overwrite or report as this attempt's success.`
          );
        }
      }

      if (attempt.status === 'abandoned') {
        throw new TranscriptStagingError(
          'ATTEMPT_ABANDONED',
          `Cannot publish abandoned staging attempt: ${attempt.abandonReason}`
        );
      }

      // Promote staged chunks into published chunk collection (pre-staged in storage)
      const stagedList = await this.readStagedChunks(identity);
      for (const staged of stagedList) {
        const pubKey = `${identity.recordingId}_v${identity.transcriptVersion}_chk_${staged.chunkIndex}`;
        publishedChunks.set(pubKey, {
          recordingId: staged.recordingId,
          version: staged.version,
          chunkIndex: staged.chunkIndex,
          segmentCount: staged.segmentCount,
          byteLength: staged.byteLength,
          segments: [...staged.segments],
          startSegmentId: staged.startSegmentId,
          endSegmentId: staged.endSegmentId,
          startTime: staged.startTime,
          endTime: staged.endTime,
        });
      }

      if (params.abortSignal?.aborted) {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot publish: worker ${identity.leaseOwner} was cancelled before publication commit.`
        );
      }

      // 2. Perform bounded atomic writes:
      // Doc 1: TranscriptVersionMetadata with explicit attempt provenance and logical job identification
      const versionMeta: TranscriptVersionMetadata = {
        version: identity.transcriptVersion,
        recordingId: identity.recordingId,
        userId,
        sourceLanguage: sourceLanguage ?? attempt.sourceLanguage,
        storageMode: attempt.storageMode,
        segmentCount: attempt.totalSegments,
        chunkCount: attempt.expectedChunkCount,
        totalBytes: attempt.totalBytes,
        createdAt: nowIso,
        createdBy: identity.leaseOwner,
        jobId: identity.jobId,
        transcriptionAttemptId: identity.transcriptionAttemptId,
        leaseGeneration: identity.leaseGeneration,
        contentHash: params.contentHash,
        targetLanguageStrategy: params.targetLanguageStrategy,
        published: true,
      };
      publishedVersions.set(versionMetaKey, versionMeta);
      publicationTxDocWrites++;

      // Doc 2: Update Recording document activeTranscriptVersion pointer
      rec.activeTranscriptVersion = identity.transcriptVersion;
      rec.transcriptStorageMode = attempt.storageMode;
      rec.keywordAnalysisStatus = 'pending';
      delete (rec as any).keywordIntelligence;
      delete (rec as any).keywordAnalysis;
      if (attempt.storageMode === 'dual_v1_v2' && attempt.inlineTranscript) {
        rec.transcript = attempt.inlineTranscript;
      }
      (rec as any).updatedAt = nowIso;
      (rec as any).lastPublishedAttemptId = identity.transcriptionAttemptId;
      (rec as any).lastPublishedLeaseGeneration = identity.leaseGeneration;
      recordings.set(identity.recordingId, rec);
      publicationTxDocWrites++;

      // Doc 3: Mark staging attempt as published
      attempt.status = 'published';
      attempt.publishedAt = nowIso;
      attempt.updatedAt = nowIso;
      stagedAttempts.set(attemptKey(identity), attempt);
      publicationTxDocWrites++;

      return {
        published: true,
        version: identity.transcriptVersion,
        recordingId: identity.recordingId,
        storageMode: attempt.storageMode,
        chunkCount: attempt.expectedChunkCount,
        segmentCount: attempt.totalSegments,
        totalBytes: attempt.totalBytes,
        publishedAt: nowIso,
      };
    },

    async abandonStagingAttempt(identity, reason): Promise<void> {
      const key = attemptKey(identity);
      const attempt = stagedAttempts.get(key);
      if (attempt) {
        attempt.status = 'abandoned';
        attempt.abandonReason = reason;
        attempt.updatedAt = new Date().toISOString();
        stagedAttempts.set(key, attempt);
      }
    },

    async getPublishedVersionMetadata(
      recordingId: string,
      version: number
    ): Promise<TranscriptVersionMetadata | null> {
      return publishedVersions.get(`${recordingId}_v${version}`) ?? null;
    },

    async getPublishedChunk(
      recordingId: string,
      version: number,
      chunkIndex: number
    ): Promise<TranscriptChunkDocument | null> {
      return publishedChunks.get(`${recordingId}_v${version}_chk_${chunkIndex}`) ?? null;
    },
  };
}
