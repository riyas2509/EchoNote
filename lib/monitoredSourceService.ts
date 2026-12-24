/**
 * EchoNote Monitored Source Service & Unified Ingestion Bridge
 *
 * Phase 2, Step C.5A.2: Foundational source-ingestion contracts and unified bridge
 * allowing future Google Drive, OneDrive, Dropbox, and desktop companion integrations
 * to submit discovered audio files into EchoNote's canonical ingestion engine.
 *
 * Guarantees:
 * 1. Strictly validates source ownership, tenant context, and supported MIME types.
 * 2. Enforces the canonical 100 MiB upload ceiling during streaming transfer without full heap buffering.
 * 3. Computes complete SHA-256 content hash and validates actual byte size incrementally.
 * 4. Bridges into canonical initiateResumableUpload -> streaming storage write -> finalizeResumableUpload.
 * 5. Leverages existing tenant-scoped content deduplication (ContentDedupIndexRecord).
 * 6. Enqueues canonical IngestionJob with Cloud Tasks dispatch for new audio.
 * 7. Enforces dual-layer idempotency (source importKey + upload idempotencyKey).
 * 8. Attaches MonitoredSourceProvenance to canonical recording and preserves multi-source associations.
 * 9. Safe provider revision identity without shared constant fallback risks ('initial').
 * 10. Strengthened recursive credential, secret, and signed-URL parameter filtering.
 * 11. Fails closed with sanitized error classifications.
 */

import crypto from 'node:crypto';
import { Readable, Transform, pipeline } from 'node:stream';
import { promisify } from 'node:util';
import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  DiscoveredAudioPayload,
  IngestionJob,
  MonitoredSourceDispatchRecord,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceImportAttempt,
  MonitoredSourceProvenance,
  MonitoredSourceRecord,
  MonitoredSourceStatus,
  MonitoredSourceType,
  MonitoredSourceCredentialRecord,
  SourceSyncScheduleRecord,
  UploadSessionRecord,
  UploadSessionState,
} from '../types.js';
import {
  beginMonitoredSourceStreamingWriter,
  DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
  DEFAULT_MAX_UPLOAD_BYTES,
  finalizeResumableUpload,
  initiateResumableUpload,
  normalizeAudioMimeType,
  normalizeSha256Hex,
  sanitizeUploadFileName,
  type ResumableStorageAdapter,
  type TrustedStorageObjectMetadata,
  type UploadAuthorizationAdapter,
  type UploadPersistenceAdapter,
} from './uploadSessionService.js';
import {
  createOrEnqueueIngestionJob,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from './ingestionJobService.js';
import {
  isPlatformAdminActor,
  resolveActorOrgId,
  type RetentionActorContext,
} from './retentionPolicyService.js';

const pipelinePromise = promisify(pipeline);

// ============================================================================
// Error Codes & Exception
// ============================================================================

export type MonitoredSourceErrorCode =
  | 'UNAUTHENTICATED'
  | 'UNAUTHORIZED'
  | 'TENANT_MISMATCH'
  | 'INVALID_SOURCE'
  | 'INVALID_SOURCE_TYPE'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_INACTIVE'
  | 'INVALID_PAYLOAD'
  | 'INVALID_MIME_TYPE'
  | 'FILE_TOO_LARGE'
  | 'EMPTY_FILE'
  | 'SIZE_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'STREAM_READ_FAILED'
  | 'UPLOAD_FAILED'
  | 'FINALIZATION_FAILED'
  | 'JOB_ENQUEUE_FAILED'
  | 'LEASE_CONFLICT'
  | 'FENCING_VIOLATION'
  | 'INVALID_STATE'
  | 'AMBIGUOUS_OUTCOME'
  | 'TAMPERED_METADATA'
  | 'PROJECT_FORBIDDEN'
  | 'INVALID_QUERY'
  | 'CREDENTIALS_EXPOSED'
  | 'MAX_FOLDERS_EXCEEDED'
  | 'TRANSACTION_READ_REQUIRED'
  | 'INVALID_RECORDING_ID'
  | 'TRANSACTION_REQUIRED'
  | 'DISCOVERY_NOT_FOUND'
  | 'SCHEDULE_NOT_FOUND'
  | 'CLAIM_EXPIRED'
  | 'RECORDING_FROZEN'
  | 'TRANSACTION_WRITE_FAILED';

export class MonitoredSourceError extends Error {
  readonly code: MonitoredSourceErrorCode;
  readonly details?: unknown;

  constructor(code: MonitoredSourceErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'MonitoredSourceError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, MonitoredSourceError.prototype);
  }
}

// ============================================================================
// Supported Source Types & Statuses
// ============================================================================

export const SUPPORTED_MONITORED_SOURCE_TYPES = new Set<MonitoredSourceType>([
  'google_drive',
  'onedrive',
  'dropbox',
  'local_folder',
]);

export const VALID_MONITORED_SOURCE_STATUSES = new Set<MonitoredSourceStatus>([
  'active',
  'paused',
  'error',
  'reauth_required',
  'disconnected',
]);

// ============================================================================
// Storage Adapter Extension for Server Writing
// ============================================================================

export interface ServerAudioStorageAdapter extends ResumableStorageAdapter {
  writeAudioStream(params: {
    storagePath: string;
    stream: NodeJS.ReadableStream | AsyncIterable<Uint8Array | Buffer>;
    contentType: string;
    expectedSize?: number;
    expectedSha256?: string;
    maxBytes?: number;
    heartbeat?: (bytesProcessed: number) => Promise<void>;
    heartbeatIntervalBytes?: number;
    writerId?: string;
    recordingId?: string;
    lifecycleId?: string;
  }): Promise<{
    generation: string | number;
    storagePath: string;
    size: number;
    sha256: string;
  }>;

  writeAudio?(params: {
    storagePath: string;
    content: Buffer;
    contentType: string;
    size: number;
    sha256: string;
  }): Promise<{ generation: string | number; storagePath: string }>;

  deleteObject?(storagePath: string): Promise<void>;
}

// ============================================================================
// Monitored Source Persistence Adapter
// ============================================================================

export interface MonitoredSourceTransactionContext {
  firestoreTransaction?: any;
  db?: any;
  getSource(sourceId: string): Promise<MonitoredSourceRecord | null>;
  saveSource(source: MonitoredSourceRecord): Promise<void>;
  getImportAttempt(importKey: string): Promise<MonitoredSourceImportAttempt | null>;
  saveImportAttempt(attempt: MonitoredSourceImportAttempt): Promise<void>;
  deleteImportAttempt?(importKey: string): Promise<void>;

  // C.5B.2: Control-plane schedules, dispatch outbox & discovery outbox (mandatory schedule persistence)
  getSchedule(sourceId: string): Promise<SourceSyncScheduleRecord | null>;
  saveSchedule(schedule: SourceSyncScheduleRecord): Promise<void>;
  getDispatch?(dispatchId: string): Promise<MonitoredSourceDispatchRecord | null>;
  saveDispatch?(dispatch: MonitoredSourceDispatchRecord): Promise<void>;
  getDiscovery?(discoveryId: string): Promise<MonitoredSourceDiscoveryRecord | null>;
  saveDiscovery?(discovery: MonitoredSourceDiscoveryRecord): Promise<void>;

  // C.5B.5: Transaction-aware credential read (mandatory)
  getCredential(credentialRef: string): Promise<MonitoredSourceCredentialRecord | null>;

  // Provenance and publication gate transaction readers
  getRecording?(recordingId: string): Promise<any | null>;
  getTranscriptVersion?(recordingId: string, version: number): Promise<any | null>;
  getTranscriptChunk?(recordingId: string, version: number, chunkIndex: number): Promise<any | null>;
  getJob?(jobId: string): Promise<any | null>;
  getAttempt?(attemptId: string, jobId?: string): Promise<any | null>;
  updateDiscoveryStatus?(params: any): Promise<MonitoredSourceDiscoveryRecord>;
}

export interface ListIncompleteAttemptsCursor {
  createdAt: string;
  importKey: string;
}

export interface ListIncompleteAttemptsOptions {
  userId?: string;
  organizationId?: string | null;
  sourceId?: string;
  limit?: number;
  orderDirection?: 'asc' | 'desc';
  cursor?: ListIncompleteAttemptsCursor;
  cursorCreatedAt?: string;
  cursorImportKey?: string;
}

export interface MonitoredSourcePersistenceAdapter {
  runTransaction<T>(fn: (tx: MonitoredSourceTransactionContext) => Promise<T>): Promise<T>;
  getSource?(sourceId: string): Promise<MonitoredSourceRecord | null>;
  saveSource?(source: MonitoredSourceRecord): Promise<void>;
  getImportAttempt?(importKey: string): Promise<MonitoredSourceImportAttempt | null>;
  listIncompleteAttempts?(options?: ListIncompleteAttemptsOptions): Promise<MonitoredSourceImportAttempt[]>;
}

// ============================================================================
// Bridge Dependencies & Options
// ============================================================================

export interface MonitoredSourceIngestionBridgeDeps {
  sourcePersistence: MonitoredSourcePersistenceAdapter;
  uploadPersistence: UploadPersistenceAdapter;
  uploadAuthAdapter: UploadAuthorizationAdapter;
  uploadStorageAdapter: ServerAudioStorageAdapter;
  ingestionJobPersistence: IngestionJobPersistenceAdapter;
  ingestionQueueAdapter: IngestionQueueAdapter;
  maxUploadBytes?: number;
  allowedMimeTypes?: Set<string>;
  nowProvider?: () => number;
  leaseDurationMs?: number;
  assertSourceEntitlement?: (userId: string) => Promise<void>;
}

export interface ImportDiscoveredAudioParams {
  actor: RetentionActorContext;
  source: MonitoredSourceRecord;
  payload: DiscoveredAudioPayload;
  projectId?: string | null;
  workerId?: string;
  leaseGeneration?: number;
  leaseToken?: string;
}

export interface ImportDiscoveredAudioResult {
  outcome: 'enqueued' | 'duplicate_linked' | 'already_imported';
  sourceId: string;
  providerArtifactId: string;
  recordingId: string;
  sessionId: string;
  jobId?: string | null;
  deduplicated: boolean;
  contentHash: string;
  fileSize: number;
  provenance: MonitoredSourceProvenance;
  idempotentReplay: boolean;
}

// ============================================================================
// Validation Utilities & Credential Hygiene
// ============================================================================

const FORBIDDEN_CREDENTIAL_PATTERNS = [
  /bearer\s+[a-zA-Z0-9_\-\.]+/i,
  /ya29\.[a-zA-Z0-9_\-]+/i,
  /eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/i,
  /sk-[a-zA-Z0-9_\-]+/i,
  /refresh_token/i,
  /client_secret/i,
  /access_token/i,
  /password/i,
  /passwd/i,
  /api[_-]?key/i,
  /private_key/i,
  // GCS Signed URL query parameters
  /x-goog-signature/i,
  /x-goog-credential/i,
  /x-goog-algorithm/i,
  /x-goog-date/i,
  /x-goog-signedheaders/i,
  // AWS S3 Signed URL query parameters
  /x-amz-signature/i,
  /x-amz-credential/i,
  /x-amz-security-token/i,
  // Azure SAS tokens
  /sig=[a-zA-Z0-9%_-]+/i,
  /se=[a-zA-Z0-9%_-]+/i,
  /sp=[a-zA-Z0-9%_-]+/i,
  /sv=[a-zA-Z0-9%_-]+/i,
  // Generic signed URL query parameters in strings/URLs
  /[?&](x-goog-signature|x-amz-signature|sig|signature|token|access_token)=/i,
];

export function assertNoCredentialsInMetadata(obj: unknown, path = 'metadata'): void {
  if (obj === null || obj === undefined) return;

  if (typeof obj === 'string') {
    for (const pat of FORBIDDEN_CREDENTIAL_PATTERNS) {
      if (pat.test(obj)) {
        throw new MonitoredSourceError(
          'CREDENTIALS_EXPOSED',
          `Credential, token, or signed-URL parameter detected in value at "${path}". Raw credentials must never be persisted in monitored source records.`
        );
      }
    }
    return;
  }

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      assertNoCredentialsInMetadata(obj[i], `${path}[${i}]`);
    }
    return;
  }

  if (typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
      const currentPath = `${path}.${key}`;
      for (const pat of FORBIDDEN_CREDENTIAL_PATTERNS) {
        if (pat.test(key)) {
          throw new MonitoredSourceError(
            'CREDENTIALS_EXPOSED',
            `Credential or token pattern detected in field key "${currentPath}". Raw credentials must never be persisted in monitored source records.`
          );
        }
      }
      assertNoCredentialsInMetadata(val, currentPath);
    }
  }
}

export function validateMonitoredSourceRecord(source: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!source || typeof source !== 'object') {
    return { valid: false, errors: ['MonitoredSourceRecord must be an object.'] };
  }
  const s = source as Partial<MonitoredSourceRecord>;

  if (typeof s.id !== 'string' || s.id.trim().length === 0) {
    errors.push('id must be a non-empty string.');
  }
  if (typeof s.userId !== 'string' || s.userId.trim().length === 0) {
    errors.push('userId must be a non-empty string.');
  }
  if (!s.sourceType || !SUPPORTED_MONITORED_SOURCE_TYPES.has(s.sourceType)) {
    errors.push(
      `sourceType "${s.sourceType}" is invalid. Must be one of: ${Array.from(SUPPORTED_MONITORED_SOURCE_TYPES).join(', ')}.`
    );
  }
  if (typeof s.folderId !== 'string' || s.folderId.trim().length === 0) {
    errors.push('folderId must be a non-empty string.');
  }
  if (typeof s.displayName !== 'string' || s.displayName.trim().length === 0) {
    errors.push('displayName must be a non-empty string.');
  }
  if (!s.status || !VALID_MONITORED_SOURCE_STATUSES.has(s.status)) {
    errors.push(
      `status "${s.status}" is invalid. Must be one of: ${Array.from(VALID_MONITORED_SOURCE_STATUSES).join(', ')}.`
    );
  }
  if (typeof s.version !== 'number' || !Number.isInteger(s.version) || s.version < 1) {
    errors.push('version must be a positive integer.');
  }
  if (typeof s.createdAt !== 'string' || isNaN(Date.parse(s.createdAt))) {
    errors.push('createdAt must be a valid ISO-8601 timestamp.');
  }
  if (typeof s.updatedAt !== 'string' || isNaN(Date.parse(s.updatedAt))) {
    errors.push('updatedAt must be a valid ISO-8601 timestamp.');
  }

  // Credential hygiene check
  try {
    assertNoCredentialsInMetadata(s, 'source');
  } catch (err: any) {
    errors.push(err.message);
  }

  return { valid: errors.length === 0, errors };
}

export function validateDiscoveredAudioPayload(
  payload: unknown,
  allowedMimes: Set<string> = DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
  maxBytes: number = DEFAULT_MAX_UPLOAD_BYTES
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['DiscoveredAudioPayload must be an object.'] };
  }
  const p = payload as Partial<DiscoveredAudioPayload>;

  if (typeof p.sourceId !== 'string' || p.sourceId.trim().length === 0) {
    errors.push('sourceId must be a non-empty string.');
  }
  if (typeof p.providerArtifactId !== 'string' || p.providerArtifactId.trim().length === 0) {
    errors.push('providerArtifactId must be a non-empty string.');
  }
  if (typeof p.fileName !== 'string' || p.fileName.trim().length === 0) {
    errors.push('fileName must be a non-empty string.');
  }
  if (typeof p.mimeType !== 'string' || p.mimeType.trim().length === 0) {
    errors.push('mimeType must be a non-empty string.');
  } else {
    const normalized = normalizeAudioMimeType(p.mimeType);
    if (!allowedMimes.has(normalized)) {
      errors.push(`MIME type "${p.mimeType}" is not supported.`);
    }
  }
  if (typeof p.fileSize !== 'number' || !Number.isInteger(p.fileSize) || p.fileSize <= 0) {
    errors.push('fileSize must be a positive integer.');
  } else if (p.fileSize > maxBytes) {
    errors.push(`fileSize ${p.fileSize} exceeds maximum upload limit of ${maxBytes} bytes.`);
  }
  if (typeof p.openStream !== 'function') {
    errors.push('openStream must be a function returning a readable stream or buffer.');
  }

  // Credential check on providerMetadata
  if (p.providerMetadata) {
    try {
      assertNoCredentialsInMetadata(p.providerMetadata, 'providerMetadata');
    } catch (err: any) {
      errors.push(err.message);
    }
  }

  return { valid: errors.length === 0, errors };
}

export function normalizeProviderModifiedAt(
  modifiedAt: string | number | null | undefined
): string | null {
  if (modifiedAt === null || modifiedAt === undefined) return null;
  const s = String(modifiedAt).trim();
  if (!s) return null;
  const parsed = Date.parse(s);
  if (!isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  const num = Number(s);
  if (!isNaN(num) && Number.isFinite(num) && num > 0) {
    return new Date(num).toISOString();
  }
  return s.replace(/[^a-zA-Z0-9_\-\.]/g, '_');
}

/**
 * Resolves the canonical version identity string from provider revision,
 * modified timestamp, or content SHA-256. Used consistently across C.5A ingestion
 * and C.5B discovery outbox consumers to guarantee identical idempotency keys.
 */
export function buildCanonicalVersionIdentity(params: {
  providerRevision?: string | null;
  providerModifiedAt?: string | null;
  sha256?: string | null;
}): string | null {
  if (params.providerRevision && params.providerRevision.trim().length > 0) {
    return `rev:${params.providerRevision.trim()}`;
  }
  if (params.providerModifiedAt) {
    const normMod = normalizeProviderModifiedAt(params.providerModifiedAt);
    if (normMod) {
      return `mod:${normMod}`;
    }
  }
  if (params.sha256) {
    return `content:${normalizeSha256Hex(params.sha256)}`;
  }
  return null;
}

export function buildSourceImportIdempotencyKey(
  sourceId: string,
  providerArtifactId: string,
  versionIdentity?: string | null
): string {
  const cleanSourceId = (sourceId || '').trim();
  const cleanArtifactId = (providerArtifactId || '').trim();
  const cleanVersion = (versionIdentity || '').trim();
  if (!cleanSourceId) {
    throw new MonitoredSourceError('INVALID_SOURCE', 'sourceId is required for import idempotency key.');
  }
  if (!cleanArtifactId) {
    throw new MonitoredSourceError('INVALID_PAYLOAD', 'providerArtifactId is required for import idempotency key.');
  }
  if (!cleanVersion) {
    throw new MonitoredSourceError(
      'INVALID_PAYLOAD',
      'versionIdentity is required for import idempotency key. Silent fallback to constant is prohibited.'
    );
  }
  return `src_import:${cleanSourceId}:${cleanArtifactId}:${cleanVersion}`;
}

export function assertActorTenantMatch(
  actor: RetentionActorContext | null | undefined,
  resourceOrgId: string | null,
  resourceUserId: string
): void {
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new MonitoredSourceError('UNAUTHENTICATED', 'Authenticated actor is required.');
  }
  if (isPlatformAdminActor(actor)) {
    return;
  }
  const actorOrgId = resolveActorOrgId(actor);
  if (resourceOrgId) {
    if (actorOrgId !== resourceOrgId) {
      throw new MonitoredSourceError(
        'TENANT_MISMATCH',
        `Actor organization "${actorOrgId ?? 'none'}" does not match source organization "${resourceOrgId}".`
      );
    }
    return;
  }
  if (actorOrgId || actor.uid !== resourceUserId) {
    throw new MonitoredSourceError(
      'TENANT_MISMATCH',
      'Cross-user or cross-tenant access to personal monitored source is forbidden.'
    );
  }
}

export function applyUploadSessionFencing(
  session: UploadSessionRecord,
  lease: { generation: number; token: string }
): void {
  if (
    !lease ||
    typeof lease.generation !== 'number' ||
    lease.generation < 1 ||
    typeof lease.token !== 'string' ||
    !lease.token.trim()
  ) {
    throw new MonitoredSourceError('LEASE_CONFLICT', 'Missing or invalid lease fencing credentials.');
  }
  const cleanLeaseToken = lease.token.trim();
  const currentGen = session.fencingGeneration ?? 0;
  if (lease.generation < currentGen) {
    throw new MonitoredSourceError(
      'LEASE_CONFLICT',
      `Upload session "${session.sessionId}" has fencing generation ${currentGen}, worker generation ${lease.generation} is stale.`
    );
  }
  if (lease.generation === currentGen) {
    const cleanSessionToken = typeof session.fencingToken === 'string' ? session.fencingToken.trim() : '';
    if (!cleanSessionToken || cleanSessionToken !== cleanLeaseToken) {
      throw new MonitoredSourceError(
        'LEASE_CONFLICT',
        `Upload session "${session.sessionId}" fencing token is invalid or mismatched.`
      );
    }
  }
  session.fencingGeneration = lease.generation;
  session.fencingToken = cleanLeaseToken;
}

// ============================================================================
// Streaming Helpers
// ============================================================================

export function toNodeReadableStream(
  input: NodeJS.ReadableStream | ReadableStream<Uint8Array> | Buffer | AsyncIterable<Uint8Array | Buffer>
): NodeJS.ReadableStream {
  if (Buffer.isBuffer(input)) {
    return Readable.from([input]);
  }
  if (typeof (input as any).pipe === 'function') {
    return input as NodeJS.ReadableStream;
  }
  if (typeof (input as any).getReader === 'function') {
    return Readable.fromWeb(input as any);
  }
  if (typeof (input as any)[Symbol.asyncIterator] === 'function') {
    return Readable.from(input as AsyncIterable<Uint8Array | Buffer>);
  }
  throw new MonitoredSourceError(
    'STREAM_READ_FAILED',
    'Supplied audio input is not a recognized readable stream or buffer.'
  );
}

export class StreamingHashingVerifier extends Transform {
  readonly hash = crypto.createHash('sha256');
  bytesProcessed = 0;
  readonly maxBytes: number;
  private readonly heartbeat?: (bytesProcessed: number) => Promise<void>;
  private readonly heartbeatIntervalBytes: number;
  private lastHeartbeatBytes = 0;
  private heartbeatPending = false;

  constructor(
    maxBytes: number = DEFAULT_MAX_UPLOAD_BYTES,
    heartbeatOrOptions?: ((bytesProcessed: number) => Promise<void>) | {
      heartbeat?: (bytesProcessed: number) => Promise<void>;
      heartbeatIntervalBytes?: number;
    },
    heartbeatIntervalBytes: number = 5 * 1024 * 1024
  ) {
    super();
    this.maxBytes = maxBytes;
    if (typeof heartbeatOrOptions === 'function') {
      this.heartbeat = heartbeatOrOptions;
      this.heartbeatIntervalBytes = heartbeatIntervalBytes;
    } else if (heartbeatOrOptions && typeof heartbeatOrOptions === 'object') {
      this.heartbeat = heartbeatOrOptions.heartbeat;
      this.heartbeatIntervalBytes = heartbeatOrOptions.heartbeatIntervalBytes ?? heartbeatIntervalBytes;
    } else {
      this.heartbeat = undefined;
      this.heartbeatIntervalBytes = heartbeatIntervalBytes;
    }
  }

  _transform(chunk: any, _encoding: BufferEncoding, callback: (error?: Error | null, data?: any) => void): void {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.bytesProcessed += b.length;
    if (this.bytesProcessed > this.maxBytes) {
      callback(
        new MonitoredSourceError(
          'FILE_TOO_LARGE',
          `Audio size exceeded maximum upload ceiling of ${this.maxBytes} bytes during streaming.`
        )
      );
      return;
    }
    this.hash.update(b);

    if (
      this.heartbeat &&
      this.bytesProcessed - this.lastHeartbeatBytes >= this.heartbeatIntervalBytes &&
      !this.heartbeatPending
    ) {
      this.heartbeatPending = true;
      this.lastHeartbeatBytes = this.bytesProcessed;
      this.heartbeat(this.bytesProcessed)
        .then(() => {
          this.heartbeatPending = false;
          callback(null, b);
        })
        .catch((err) => {
          this.heartbeatPending = false;
          callback(err);
        });
      return;
    }

    callback(null, b);
  }

  getSha256(): string {
    return this.hash.digest('hex');
  }
}

/**
 * Legacy buffer-based verifier preserved for compatibility with isolated tests
 * that explicitly test buffer consumption. Production pipeline uses writeAudioStream.
 */
export async function consumeStreamAndVerify(
  streamOrBuffer: NodeJS.ReadableStream | ReadableStream<Uint8Array> | Buffer,
  maxBytes: number
): Promise<{ buffer: Buffer; size: number; sha256: string }> {
  const verifier = new StreamingHashingVerifier(maxBytes);
  const chunks: Buffer[] = [];
  const sink = new Transform({
    transform(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb(null, chunk);
    },
  });

  const nodeStream = toNodeReadableStream(streamOrBuffer);
  try {
    await pipelinePromise(nodeStream, verifier, sink);
  } catch (err: any) {
    if (err instanceof MonitoredSourceError) throw err;
    throw new MonitoredSourceError(
      'STREAM_READ_FAILED',
      `Audio stream consumption failed: ${err?.message || err}`
    );
  }

  if (verifier.bytesProcessed === 0) {
    throw new MonitoredSourceError('EMPTY_FILE', 'Audio stream is empty (0 bytes).');
  }

  return {
    buffer: Buffer.concat(chunks),
    size: verifier.bytesProcessed,
    sha256: verifier.getSha256(),
  };
}

// ============================================================================
// Upload Session Reusability & Expiration Recovery Helper
// ============================================================================

export function isFinalizedSessionState(state: UploadSessionState): boolean {
  return (
    state === 'verified' ||
    state === 'queued' ||
    state === 'completed' ||
    state === 'duplicate_linked'
  );
}

export async function resolveReusableUploadSession(params: {
  existingSession: UploadSessionRecord | null;
  currentNowMs: number;
  uploadPersistence: UploadPersistenceAdapter;
}): Promise<UploadSessionRecord | null> {
  const { existingSession, currentNowMs, uploadPersistence } = params;
  if (!existingSession) {
    return null;
  }

  // Finalized sessions are already canonical and eligible for idempotent replay
  if (isFinalizedSessionState(existingSession.state)) {
    return existingSession;
  }

  // Explicitly terminal or expired states are not reusable
  if (
    existingSession.state === 'failed' ||
    existingSession.state === 'aborted' ||
    existingSession.state === 'expired'
  ) {
    return null;
  }

  // Validate expiresAt timestamp: fail-closed if missing, empty, or unparseable
  if (
    typeof existingSession.expiresAt !== 'string' ||
    existingSession.expiresAt.trim().length === 0
  ) {
    await uploadPersistence.runTransaction(async (tx) => {
      const s = (await tx.getSession(existingSession.sessionId)) ?? existingSession;
      if (s.state !== 'aborted' && s.state !== 'failed') {
        s.state = 'aborted';
        s.failureCode = 'CORRUPTED_METADATA';
        s.failureReason = 'Upload session has missing or empty expiresAt timestamp.';
        s.updatedAt = new Date(currentNowMs).toISOString();
        await tx.saveSession(s);
      }
    });
    throw new MonitoredSourceError(
      'UPLOAD_FAILED',
      `Existing upload session "${existingSession.sessionId}" has missing or empty expiresAt timestamp. Fail-closed: refusing import.`
    );
  }

  const expiresAtMs = Date.parse(existingSession.expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    await uploadPersistence.runTransaction(async (tx) => {
      const s = (await tx.getSession(existingSession.sessionId)) ?? existingSession;
      if (s.state !== 'aborted' && s.state !== 'failed') {
        s.state = 'aborted';
        s.failureCode = 'CORRUPTED_METADATA';
        s.failureReason = `Upload session has unparseable expiresAt timestamp: "${existingSession.expiresAt}".`;
        s.updatedAt = new Date(currentNowMs).toISOString();
        await tx.saveSession(s);
      }
    });
    throw new MonitoredSourceError(
      'UPLOAD_FAILED',
      `Existing upload session "${existingSession.sessionId}" has malformed expiresAt timestamp ("${existingSession.expiresAt}"). Fail-closed: refusing import.`
    );
  }

  // Check if expiration timestamp has passed
  if (expiresAtMs <= currentNowMs) {
    await uploadPersistence.runTransaction(async (tx) => {
      const s = (await tx.getSession(existingSession.sessionId)) ?? existingSession;
      if (s.state !== 'expired') {
        s.state = 'expired';
        s.failureCode = 'SESSION_EXPIRED';
        s.failureReason = 'Upload session expired before reuse or finalization.';
        s.updatedAt = new Date(currentNowMs).toISOString();
        await tx.saveSession(s);
      }
    });
    return null;
  }

  // Expiration timestamp is strictly in the future: genuine eligible reusable session
  return existingSession;
}

// ============================================================================
// Unified Ingestion Bridge Implementation
// ============================================================================

export interface MonitoredSourceIngestionBridge {
  importDiscoveredAudio(params: ImportDiscoveredAudioParams): Promise<ImportDiscoveredAudioResult>;
  getSource(sourceId: string): Promise<MonitoredSourceRecord | null>;
  getDeps?(): MonitoredSourceIngestionBridgeDeps;
}

export function createMonitoredSourceIngestionBridge(
  deps: MonitoredSourceIngestionBridgeDeps
): MonitoredSourceIngestionBridge {
  const {
    sourcePersistence,
    uploadPersistence,
    uploadAuthAdapter,
    uploadStorageAdapter,
    ingestionJobPersistence,
    ingestionQueueAdapter,
    maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
    allowedMimeTypes = DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
    nowProvider = () => Date.now(),
    leaseDurationMs = 5 * 60 * 1000,
    assertSourceEntitlement,
  } = deps;

  const inFlightAttempts = new Map<string, Promise<ImportDiscoveredAudioResult>>();

  return {
    async importDiscoveredAudio(
      params: ImportDiscoveredAudioParams
    ): Promise<ImportDiscoveredAudioResult> {
      const { actor, source, payload, projectId, workerId } = params;

      // Re-check the source owner's current subscription at ingestion time. Existing
      // monitored sources must not continue importing after the owner downgrades to Free.
      if (assertSourceEntitlement) {
        await assertSourceEntitlement(source.userId);
      }
      // Generate an authoritative invocation-unique worker identity if none supplied
      const effectiveWorkerId =
        typeof workerId === 'string' && workerId.trim()
          ? workerId.trim()
          : `worker_svc_${crypto.randomUUID()}`;
      const nowMs = nowProvider();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Authenticate actor & verify tenant context
      assertActorTenantMatch(actor, source.organizationId, source.userId);

      // 2. Validate source record
      const sourceValidation = validateMonitoredSourceRecord(source);
      if (!sourceValidation.valid) {
        throw new MonitoredSourceError(
          'INVALID_SOURCE',
          `Monitored source record is invalid: ${sourceValidation.errors.join('; ')}`
        );
      }

      if (source.status !== 'active') {
        throw new MonitoredSourceError(
          'SOURCE_INACTIVE',
          `Monitored source "${source.id}" is in state "${source.status}". Only active sources can import audio.`
        );
      }

      // 3. Validate discovered payload
      const payloadValidation = validateDiscoveredAudioPayload(
        payload,
        allowedMimeTypes,
        maxUploadBytes
      );
      if (!payloadValidation.valid) {
        const hasLargeError = payloadValidation.errors.some((e) => e.includes('exceeds maximum'));
        const hasMimeError = payloadValidation.errors.some((e) => e.includes('not supported'));
        const errCode = hasLargeError
          ? 'FILE_TOO_LARGE'
          : hasMimeError
            ? 'INVALID_MIME_TYPE'
            : 'INVALID_PAYLOAD';
        throw new MonitoredSourceError(
          errCode,
          `Discovered audio payload is invalid: ${payloadValidation.errors.join('; ')}`
        );
      }

      if (payload.sourceId !== source.id) {
        throw new MonitoredSourceError(
          'INVALID_PAYLOAD',
          `Payload sourceId "${payload.sourceId}" does not match source id "${source.id}".`
        );
      }

      // 4. Determine provider version identity
      let versionIdentity = buildCanonicalVersionIdentity(payload);

      // 5. If version identity is known upfront, check source-layer idempotency before streaming
      if (versionIdentity !== null) {
        const initialImportKey = buildSourceImportIdempotencyKey(
          source.id,
          payload.providerArtifactId,
          versionIdentity
        );

        const existingAttempt = await sourcePersistence.runTransaction(async (tx) => {
          return tx.getImportAttempt(initialImportKey);
        });

        if (
          existingAttempt &&
          (existingAttempt.status === 'completed' || existingAttempt.status === 'duplicate_linked')
        ) {
          const prov: MonitoredSourceProvenance = {
            sourceId: source.id,
            sourceType: source.sourceType,
            providerArtifactId: payload.providerArtifactId,
            originalFileName: payload.fileName,
            providerRevision: payload.providerRevision ?? null,
            providerModifiedAt: payload.providerModifiedAt ?? null,
            importedAt: existingAttempt.createdAt,
            contentHash: existingAttempt.contentHash ?? '',
            fileSize: payload.fileSize,
          };

          return {
            outcome:
              existingAttempt.status === 'duplicate_linked'
                ? 'duplicate_linked'
                : 'already_imported',
            sourceId: source.id,
            providerArtifactId: payload.providerArtifactId,
            recordingId: existingAttempt.recordingId,
            sessionId: existingAttempt.sessionId,
            jobId: existingAttempt.jobId ?? null,
            deduplicated: existingAttempt.status === 'duplicate_linked',
            contentHash: existingAttempt.contentHash ?? '',
            fileSize: payload.fileSize,
            provenance: prov,
            idempotentReplay: true,
          };
        }
      }

      const inFlightCoordinationKey =
        versionIdentity !== null
          ? buildSourceImportIdempotencyKey(source.id, payload.providerArtifactId, versionIdentity)
          : buildSourceImportIdempotencyKey(source.id, payload.providerArtifactId, 'pending');

      const existingInFlight = inFlightAttempts.get(inFlightCoordinationKey);
      if (existingInFlight) {
        const inFlightResult = await existingInFlight;
        return {
          ...inFlightResult,
          idempotentReplay: true,
        };
      }

      interface ActiveAttemptLease {
        importKey: string;
        generation: number;
        token: string;
      }
      const activeAttemptLeases = new Map<string, ActiveAttemptLease>();

      const executeImport = async (): Promise<ImportDiscoveredAudioResult> => {
        try {
          // 6. Obtain audio stream from provider
          let streamData: NodeJS.ReadableStream | ReadableStream<Uint8Array> | Buffer;
          try {
            streamData = await payload.openStream();
          } catch (streamErr: any) {
            throw new MonitoredSourceError(
              'STREAM_READ_FAILED',
              `Failed to open stream for provider artifact "${payload.providerArtifactId}": ${streamErr?.message || streamErr}`
            );
          }

      const normalizedMime = normalizeAudioMimeType(payload.mimeType);

      // 7. Coordinate upload session, streaming transfer, and content hashing
      let importKey: string;
      let session: UploadSessionRecord;
      let calculatedSha256: string;
      let actualBytes: number;

      let currentGeneration = 1;
      let currentLeaseToken = '';

      const createHeartbeat = (key: string) => {
        return async (_bytesProcessed: number) => {
          await sourcePersistence.runTransaction(async (tx) => {
            const att = await tx.getImportAttempt(key);
            const currentNowMs = nowProvider();
            if (!att) {
              throw new MonitoredSourceError('LEASE_CONFLICT', `Attempt "${key}" was removed during streaming.`);
            }
            if (
              (att.leaseGeneration && att.leaseGeneration !== currentGeneration) ||
              (att.leaseWorkerId && effectiveWorkerId && att.leaseWorkerId !== effectiveWorkerId && att.leaseExpiresAt && att.leaseExpiresAt > currentNowMs) ||
              (att.leaseToken && att.leaseToken !== currentLeaseToken && att.leaseExpiresAt && att.leaseExpiresAt > currentNowMs) ||
              (att.leaseExpiresAt && att.leaseExpiresAt <= currentNowMs)
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Stream lease lost to worker "${att.leaseWorkerId}".`
              );
            }
            att.leaseExpiresAt = currentNowMs + leaseDurationMs;
            att.leaseWorkerId = effectiveWorkerId;
            att.leaseGeneration = currentGeneration;
            att.leaseToken = currentLeaseToken;
            att.updatedAt = new Date(currentNowMs).toISOString();
            await tx.saveImportAttempt(att);
          });
        };
      };

      if (versionIdentity !== null) {
        // Revision/modifiedAt/sha256 is known upfront
        importKey = buildSourceImportIdempotencyKey(
          source.id,
          payload.providerArtifactId,
          versionIdentity
        );

        // Atomically claim or renew attempt lease and increment generation in sourcePersistence
        const leaseAcquisition = await sourcePersistence.runTransaction(async (tx) => {
          const existing = await tx.getImportAttempt(importKey);
          const currentNowMs = nowProvider();

          if (
            existing &&
            (existing.status === 'initiated' ||
              existing.status === 'uploaded' ||
              existing.status === 'promotion_pending') &&
            existing.leaseExpiresAt &&
            existing.leaseExpiresAt > currentNowMs &&
            existing.leaseWorkerId &&
            effectiveWorkerId &&
            existing.leaseWorkerId !== effectiveWorkerId
          ) {
            throw new MonitoredSourceError(
              'UPLOAD_FAILED',
              `Import attempt "${importKey}" is currently leased by worker "${existing.leaseWorkerId}".`
            );
          }

          let nextGen: number;
          let nextToken: string;

          if (existing) {
            const isSameWorker =
              existing.leaseWorkerId === effectiveWorkerId &&
              Boolean(existing.leaseToken) &&
              typeof existing.leaseGeneration === 'number' &&
              Boolean(existing.leaseExpiresAt && existing.leaseExpiresAt > currentNowMs);

            if (isSameWorker) {
              if (params.leaseToken && existing.leaseToken !== params.leaseToken) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Lease token mismatch on attempt "${importKey}".`
                );
              }
              if (params.leaseGeneration !== undefined && existing.leaseGeneration !== params.leaseGeneration) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Lease generation mismatch on attempt "${importKey}".`
                );
              }
              nextGen = existing.leaseGeneration!;
              nextToken = existing.leaseToken!;
            } else {
              nextGen = (existing.leaseGeneration ?? 0) + 1;
              nextToken = `${effectiveWorkerId || 'worker'}_gen${nextGen}_${currentNowMs}_${crypto.randomBytes(8).toString('hex')}`;
            }
            existing.leaseWorkerId = effectiveWorkerId;
            existing.leaseExpiresAt = currentNowMs + leaseDurationMs;
            existing.leaseGeneration = nextGen;
            existing.leaseToken = nextToken;
            existing.updatedAt = new Date(currentNowMs).toISOString();
            await tx.saveImportAttempt(existing);
            return { generation: nextGen, token: nextToken, existingSessionId: existing.sessionId, existingStatus: existing.status };
          } else {
            nextGen = 1;
            nextToken = `${effectiveWorkerId || 'worker'}_gen1_${currentNowMs}_${crypto.randomBytes(8).toString('hex')}`;
            const newAttempt: MonitoredSourceImportAttempt = {
              importKey,
              sourceId: source.id,
              providerArtifactId: payload.providerArtifactId,
              providerRevision: payload.providerRevision ?? null,
              organizationId: source.organizationId,
              userId: source.userId,
              sessionId: '',
              recordingId: '',
              storagePath: '',
              status: 'initiated',
              contentHash: null,
              leaseWorkerId: effectiveWorkerId,
              leaseExpiresAt: currentNowMs + leaseDurationMs,
              leaseGeneration: nextGen,
              leaseToken: nextToken,
              createdAt: new Date(currentNowMs).toISOString(),
              updatedAt: new Date(currentNowMs).toISOString(),
            };
            await tx.saveImportAttempt(newAttempt);
            return { generation: nextGen, token: nextToken, existingSessionId: null, existingStatus: null };
          }
        });

        currentGeneration = leaseAcquisition.generation;
        currentLeaseToken = leaseAcquisition.token;
        activeAttemptLeases.set(importKey, {
          importKey,
          generation: currentGeneration,
          token: currentLeaseToken,
        });

        // Recover existing session if available
        let existingSession: UploadSessionRecord | null = null;
        if (leaseAcquisition.existingSessionId) {
          existingSession = await uploadPersistence.runTransaction(async (tx) => {
            return tx.getSession(leaseAcquisition.existingSessionId!);
          });
        }

        const reusableSession = await resolveReusableUploadSession({
          existingSession,
          currentNowMs: nowProvider(),
          uploadPersistence,
        });

        if (reusableSession) {
          session = reusableSession;
        } else {
          // Initiate resumable upload with deterministic importKey
          const initSha = payload.sha256 ? normalizeSha256Hex(payload.sha256) : '0'.repeat(64);
          let initResult;
          try {
            initResult = await initiateResumableUpload({
              actor,
              input: {
                fileName: payload.fileName,
                mimeType: normalizedMime,
                fileSize: payload.fileSize,
                sha256: initSha,
                projectId: projectId ?? null,
                idempotencyKey: importKey,
                fencingGeneration: currentGeneration,
                fencingToken: currentLeaseToken,
              },
              authAdapter: uploadAuthAdapter,
              storageAdapter: uploadStorageAdapter,
              persistence: uploadPersistence,
              options: {
                now: nowMs,
                maxUploadBytes,
                allowedMimeTypes,
              },
            });
          } catch (initErr: any) {
            throw new MonitoredSourceError(
              'UPLOAD_FAILED',
              `Failed to initiate canonical upload session: ${initErr?.message || initErr}`,
              initErr
            );
          }
          session = initResult.session;
        }

        // Bind session identifiers to attempt in sourcePersistence under verified lease
        await sourcePersistence.runTransaction(async (tx) => {
          const attempt = await tx.getImportAttempt(importKey);
          if (!attempt) {
            throw new MonitoredSourceError('UPLOAD_FAILED', `Attempt "${importKey}" was removed during session handoff.`);
          }
          if (attempt.leaseGeneration !== currentGeneration || attempt.leaseToken !== currentLeaseToken) {
            throw new MonitoredSourceError(
              'LEASE_CONFLICT',
              `Lease lost during upload session handoff.`
            );
          }
          attempt.sessionId = session.sessionId;
          attempt.recordingId = session.recordingId;
          attempt.storagePath = session.storagePath;
          attempt.updatedAt = new Date(nowProvider()).toISOString();
          await tx.saveImportAttempt(attempt);
        });

        // Stamp session fencingToken
        await uploadPersistence.runTransaction(async (tx) => {
          const s = await tx.getSession(session.sessionId);
          if (!s) {
            throw new MonitoredSourceError('UPLOAD_FAILED', `Upload session "${session.sessionId}" not found.`);
          }
          applyUploadSessionFencing(s, { generation: currentGeneration, token: currentLeaseToken });
          await tx.saveSession(s);
        });
        session.fencingGeneration = currentGeneration;
        session.fencingToken = currentLeaseToken;

        // Check if object in storage was already written in a previous crash
        const trusted = await uploadStorageAdapter.getTrustedObjectMetadata(session.storagePath);
        const alreadyWritten = Boolean(
          trusted &&
          trusted.exists &&
          trusted.size > 0 &&
          (session.state === 'verified' ||
            session.state === 'duplicate_linked' ||
            session.state === 'queued' ||
            session.state === 'completed' ||
            leaseAcquisition.existingStatus === 'uploaded')
        );

        if (!alreadyWritten) {
          await beginMonitoredSourceStreamingWriter({
            session,
            persistence: uploadPersistence,
            fencingGeneration: currentGeneration,
            now: nowProvider(),
          });

          const writeRes = await uploadStorageAdapter.writeAudioStream({
            storagePath: session.storagePath,
            stream: toNodeReadableStream(streamData),
            contentType: normalizedMime,
            expectedSize: payload.fileSize,
            expectedSha256: payload.sha256 ?? undefined,
            maxBytes: maxUploadBytes,
            heartbeat: createHeartbeat(importKey),
            writerId: session.sessionId,
            recordingId: session.recordingId,
            lifecycleId: session.recordingLifecycleId,
          });

          calculatedSha256 = writeRes.sha256;
          actualBytes = writeRes.size;

          // Update expectedSha256 in upload session if it was initialized with dummy sha
          if (session.expectedSha256 !== calculatedSha256) {
            await uploadPersistence.runTransaction(async (tx) => {
              const s = await tx.getSession(session.sessionId);
              if (s) {
                applyUploadSessionFencing(s, { generation: currentGeneration, token: currentLeaseToken });
                s.expectedSha256 = calculatedSha256;
                s.expectedFileSize = actualBytes;
                await tx.saveSession(s);
              }
            });
            session.expectedSha256 = calculatedSha256;
            session.expectedFileSize = actualBytes;
            session.fencingGeneration = currentGeneration;
            session.fencingToken = currentLeaseToken;
          }

          // Update attempt status to 'uploaded'
          await sourcePersistence.runTransaction(async (tx) => {
            const attempt = await tx.getImportAttempt(importKey);
            const currentNowMs = nowProvider();
            if (attempt) {
              if (
                attempt.leaseWorkerId &&
                effectiveWorkerId &&
                attempt.leaseWorkerId !== effectiveWorkerId &&
                attempt.leaseExpiresAt &&
                attempt.leaseExpiresAt > currentNowMs
              ) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Attempt leased to worker "${attempt.leaseWorkerId}".`
                );
              }
              if (
                attempt.leaseGeneration !== currentGeneration ||
                attempt.leaseToken !== currentLeaseToken
              ) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Attempt lease generation/token mismatch before marking uploaded.`
                );
              }
              if (attempt.status === 'initiated' || attempt.status === 'uploaded') {
                attempt.status = 'uploaded';
                attempt.contentHash = calculatedSha256;
                attempt.storagePath = session.storagePath;
                attempt.updatedAt = nowIso;
                await tx.saveImportAttempt(attempt);
              }
            }
          });
        } else {
          calculatedSha256 =
            trusted?.sha256 ??
            normalizeSha256Hex(payload.sha256 ?? session.expectedSha256);
          actualBytes = trusted!.size;
        }
      } else {
        // Neither revision nor modifiedAt is available: content-derived identity path
        // Use deterministic provisional key to support recovery across crashes/restarts
        const provisionalKey = buildSourceImportIdempotencyKey(
          source.id,
          payload.providerArtifactId,
          'pending'
        );

        // F-05 & F-06: Check if promotion was already committed in Phase 3
        let alreadyWritten = false;
        let resumedFromIntended = false;
        const provisionalAttempt = await sourcePersistence.runTransaction(async (tx) => {
          return tx.getImportAttempt(provisionalKey);
        });

        if (provisionalAttempt && provisionalAttempt.intendedContentKey) {
          const intendedKey = provisionalAttempt.intendedContentKey;
          const targetAcquisition = await sourcePersistence.runTransaction(async (tx) => {
            const contentAttempt = await tx.getImportAttempt(intendedKey);
            if (
              !contentAttempt ||
              !(
                contentAttempt.status === 'uploaded' ||
                contentAttempt.status === 'completed' ||
                contentAttempt.status === 'duplicate_linked'
              ) ||
              contentAttempt.sessionId !== provisionalAttempt.sessionId
            ) {
              return null;
            }

            const currentNowMs = nowProvider();

            // Terminal state: preserve idempotent recovery without altering lease
            if (
              contentAttempt.status === 'completed' ||
              contentAttempt.status === 'duplicate_linked'
            ) {
              return {
                isTerminal: true,
                generation: contentAttempt.leaseGeneration ?? 1,
                token: contentAttempt.leaseToken ?? '',
                sessionId: contentAttempt.sessionId,
                recordingId: contentAttempt.recordingId,
                jobId: contentAttempt.jobId ?? null,
                status: contentAttempt.status,
                createdAt: contentAttempt.createdAt,
                contentHash: contentAttempt.contentHash || provisionalAttempt.contentHash || '',
              };
            }

            // Non-terminal state (e.g. 'uploaded'): enforce authoritative lease ownership
            const isUnexpired = Boolean(
              contentAttempt.leaseExpiresAt && contentAttempt.leaseExpiresAt > currentNowMs
            );

            let nextGen: number;
            let nextToken: string;

            if (isUnexpired) {
              // Rule 6: If another invocation owns an unexpired intended-content lease, reject with LEASE_CONFLICT
              if (
                contentAttempt.leaseWorkerId &&
                effectiveWorkerId &&
                contentAttempt.leaseWorkerId !== effectiveWorkerId
              ) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Intended attempt "${intendedKey}" is currently leased by worker "${contentAttempt.leaseWorkerId}".`
                );
              }

              // Rule 3: If the invocation has no independently established intended-content credentials,
              // do not infer ownership merely because it owns the provisional attempt or shares its worker ID.
              const hasExplicitToken =
                typeof params.leaseToken === 'string' && params.leaseToken.trim().length > 0;

              if (!hasExplicitToken) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Intended-content lease is active on attempt "${intendedKey}" without established credentials.`
                );
              }

              const explicitToken = params.leaseToken!.trim();

              // Rule 5: If explicit intended-content credentials are supplied but mismatch, fail closed with LEASE_CONFLICT
              if (!contentAttempt.leaseToken || contentAttempt.leaseToken !== explicitToken) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  'Intended-content lease token mismatch.'
                );
              }

              if (
                params.leaseGeneration !== undefined &&
                params.leaseGeneration !== null &&
                contentAttempt.leaseGeneration !== params.leaseGeneration
              ) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  'Intended-content lease generation mismatch.'
                );
              }

              if (contentAttempt.leaseWorkerId !== effectiveWorkerId) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Intended attempt "${intendedKey}" is currently leased by worker "${contentAttempt.leaseWorkerId}".`
                );
              }

              // Rule 2 & 4: Preserve the intended attempt's existing generation and token only after ownership has been established
              nextGen = contentAttempt.leaseGeneration!;
              nextToken = contentAttempt.leaseToken!;
            } else {
              // Rule 7: If the intended-content lease is expired or absent, acquire a new generation and cryptographic token transactionally
              nextGen = (contentAttempt.leaseGeneration ?? 0) + 1;
              nextToken = `${effectiveWorkerId || 'worker'}_gen${nextGen}_${currentNowMs}_${crypto.randomBytes(8).toString('hex')}`;
            }

            contentAttempt.leaseWorkerId = effectiveWorkerId;
            contentAttempt.leaseExpiresAt = currentNowMs + leaseDurationMs;
            contentAttempt.leaseGeneration = nextGen;
            contentAttempt.leaseToken = nextToken;
            contentAttempt.updatedAt = new Date(currentNowMs).toISOString();
            await tx.saveImportAttempt(contentAttempt);

            return {
              isTerminal: false,
              generation: nextGen,
              token: nextToken,
              sessionId: contentAttempt.sessionId,
              recordingId: contentAttempt.recordingId,
              jobId: contentAttempt.jobId ?? null,
              status: contentAttempt.status,
              createdAt: contentAttempt.createdAt,
              contentHash: contentAttempt.contentHash || provisionalAttempt.contentHash || '',
            };
          });

          if (targetAcquisition && targetAcquisition.isTerminal) {
            await sourcePersistence.runTransaction(async (tx) => {
              if (tx.deleteImportAttempt) {
                await tx.deleteImportAttempt(provisionalKey);
              }
            });

            const prov: MonitoredSourceProvenance = {
              sourceId: source.id,
              sourceType: source.sourceType,
              providerArtifactId: payload.providerArtifactId,
              originalFileName: payload.fileName,
              providerRevision: null,
              providerModifiedAt: null,
              importedAt: targetAcquisition.createdAt,
              contentHash: targetAcquisition.contentHash,
              fileSize: payload.fileSize,
            };

            return {
              outcome:
                targetAcquisition.status === 'duplicate_linked'
                  ? 'duplicate_linked'
                  : 'already_imported',
              sourceId: source.id,
              providerArtifactId: payload.providerArtifactId,
              recordingId: targetAcquisition.recordingId,
              sessionId: targetAcquisition.sessionId,
              jobId: targetAcquisition.jobId,
              deduplicated: targetAcquisition.status === 'duplicate_linked',
              contentHash: targetAcquisition.contentHash,
              fileSize: payload.fileSize,
              provenance: prov,
              idempotentReplay: true,
            };
          }

          if (targetAcquisition) {
            importKey = intendedKey;
            currentGeneration = targetAcquisition.generation;
            currentLeaseToken = targetAcquisition.token;
            calculatedSha256 = targetAcquisition.contentHash;
            versionIdentity = `content:${calculatedSha256}`;
            activeAttemptLeases.set(intendedKey, {
              importKey: intendedKey,
              generation: currentGeneration,
              token: currentLeaseToken,
            });

            const recoveredSession = await uploadPersistence.runTransaction(async (tx) => {
              return tx.getSession(targetAcquisition.sessionId);
            });
            if (recoveredSession) {
              session = recoveredSession;
              if (!targetAcquisition.isTerminal) {
                // Stamp upload session fencing with the newly acquired intended-content lease
                await uploadPersistence.runTransaction(async (tx) => {
                  const s = await tx.getSession(session.sessionId);
                  if (s) {
                    applyUploadSessionFencing(s, { generation: currentGeneration, token: currentLeaseToken });
                    await tx.saveSession(s);
                  }
                });
                session.fencingGeneration = currentGeneration;
                session.fencingToken = currentLeaseToken;
              }
              const trustedMeta = await uploadStorageAdapter.getTrustedObjectMetadata(session.storagePath);
              actualBytes = trustedMeta?.size ?? session.expectedFileSize;
              alreadyWritten = true;
              resumedFromIntended = true;
            }
          }
        }

        if (!resumedFromIntended) {
          // Atomically claim or renew provisional attempt lease and increment generation in sourcePersistence
          const provAcquisition = await sourcePersistence.runTransaction(async (tx) => {
            const prov = await tx.getImportAttempt(provisionalKey);
            const currentNowMs = nowProvider();

            if (
              prov &&
              (prov.status === 'initiated' ||
                prov.status === 'uploaded' ||
                prov.status === 'promotion_pending') &&
              prov.leaseExpiresAt &&
              prov.leaseExpiresAt > currentNowMs &&
              prov.leaseWorkerId &&
              effectiveWorkerId &&
              prov.leaseWorkerId !== effectiveWorkerId
            ) {
              throw new MonitoredSourceError(
                'UPLOAD_FAILED',
                `Provisional import attempt is currently leased by worker "${prov.leaseWorkerId}".`
              );
            }

            let nextGen: number;
            let nextToken: string;

            if (prov) {
              const isSameWorker =
                prov.leaseWorkerId === effectiveWorkerId &&
                Boolean(prov.leaseToken) &&
                typeof prov.leaseGeneration === 'number' &&
                Boolean(prov.leaseExpiresAt && prov.leaseExpiresAt > currentNowMs);

              if (isSameWorker) {
                if (params.leaseToken && prov.leaseToken !== params.leaseToken) {
                  throw new MonitoredSourceError(
                    'LEASE_CONFLICT',
                    `Lease token mismatch on provisional attempt "${provisionalKey}".`
                  );
                }
                if (params.leaseGeneration !== undefined && prov.leaseGeneration !== params.leaseGeneration) {
                  throw new MonitoredSourceError(
                    'LEASE_CONFLICT',
                    `Lease generation mismatch on provisional attempt "${provisionalKey}".`
                  );
                }
                nextGen = prov.leaseGeneration!;
                nextToken = prov.leaseToken!;
              } else {
                nextGen = (prov.leaseGeneration ?? 0) + 1;
                nextToken = `${effectiveWorkerId || 'worker'}_gen${nextGen}_${currentNowMs}_${crypto.randomBytes(8).toString('hex')}`;
              }
              prov.leaseWorkerId = effectiveWorkerId;
              prov.leaseExpiresAt = currentNowMs + leaseDurationMs;
              prov.leaseGeneration = nextGen;
              prov.leaseToken = nextToken;
              prov.updatedAt = new Date(currentNowMs).toISOString();
              await tx.saveImportAttempt(prov);
              return { generation: nextGen, token: nextToken, existingSessionId: prov.sessionId };
            } else {
              nextGen = 1;
              nextToken = `${effectiveWorkerId || 'worker'}_gen1_${currentNowMs}_${crypto.randomBytes(8).toString('hex')}`;
              const newProv: MonitoredSourceImportAttempt = {
                importKey: provisionalKey,
                provisionalKey,
                sourceId: source.id,
                providerArtifactId: payload.providerArtifactId,
                providerRevision: null,
                organizationId: source.organizationId,
                userId: source.userId,
                sessionId: '',
                recordingId: '',
                storagePath: '',
                status: 'initiated',
                contentHash: null,
                leaseWorkerId: effectiveWorkerId,
                leaseExpiresAt: currentNowMs + leaseDurationMs,
                leaseGeneration: nextGen,
                leaseToken: nextToken,
                createdAt: new Date(currentNowMs).toISOString(),
                updatedAt: new Date(currentNowMs).toISOString(),
              };
              await tx.saveImportAttempt(newProv);
              return { generation: nextGen, token: nextToken, existingSessionId: null };
            }
          });

          currentGeneration = provAcquisition.generation;
          currentLeaseToken = provAcquisition.token;
          activeAttemptLeases.set(provisionalKey, {
            importKey: provisionalKey,
            generation: currentGeneration,
            token: currentLeaseToken,
          });

          // Recover existing upload session if available
          let existingSession: UploadSessionRecord | null = null;
          if (provAcquisition.existingSessionId) {
            existingSession = await uploadPersistence.runTransaction(async (tx) => {
              return tx.getSession(provAcquisition.existingSessionId!);
            });
          }

          const reusableSession = await resolveReusableUploadSession({
            existingSession,
            currentNowMs: nowProvider(),
            uploadPersistence,
          });

          if (reusableSession) {
            session = reusableSession;
          } else {
            let initResult;
            try {
              initResult = await initiateResumableUpload({
                actor,
                input: {
                  fileName: payload.fileName,
                  mimeType: normalizedMime,
                  fileSize: payload.fileSize,
                  sha256: '0'.repeat(64),
                  projectId: projectId ?? null,
                  idempotencyKey: provisionalKey,
                  fencingGeneration: currentGeneration,
                  fencingToken: currentLeaseToken,
                },
                authAdapter: uploadAuthAdapter,
                storageAdapter: uploadStorageAdapter,
                persistence: uploadPersistence,
                options: {
                  now: nowMs,
                  maxUploadBytes,
                  allowedMimeTypes,
                },
              });
            } catch (initErr: any) {
              throw new MonitoredSourceError(
                'UPLOAD_FAILED',
                `Failed to initiate streaming upload session: ${initErr?.message || initErr}`,
                initErr
              );
            }
            session = initResult.session;
          }

          // Bind session identifiers to provisional attempt in sourcePersistence under verified lease
          await sourcePersistence.runTransaction(async (tx) => {
            const prov = await tx.getImportAttempt(provisionalKey);
            if (!prov) {
              throw new MonitoredSourceError('UPLOAD_FAILED', `Provisional attempt disappeared during session handoff.`);
            }
            if (prov.leaseGeneration !== currentGeneration || prov.leaseToken !== currentLeaseToken) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Lease lost during provisional session handoff.`
              );
            }
            prov.sessionId = session.sessionId;
            prov.recordingId = session.recordingId;
            prov.storagePath = session.storagePath;
            prov.updatedAt = new Date(nowProvider()).toISOString();
            await tx.saveImportAttempt(prov);
          });

          // Stamp session fencingToken
          await uploadPersistence.runTransaction(async (tx) => {
            const s = await tx.getSession(session.sessionId);
            if (!s) {
              throw new MonitoredSourceError('UPLOAD_FAILED', `Upload session "${session.sessionId}" not found.`);
            }
            applyUploadSessionFencing(s, { generation: currentGeneration, token: currentLeaseToken });
            await tx.saveSession(s);
          });
          session.fencingGeneration = currentGeneration;
          session.fencingToken = currentLeaseToken;

          // Check if object in storage was already written in a previous crash
          const trusted = await uploadStorageAdapter.getTrustedObjectMetadata(session.storagePath);
          const objectExistsInStorage = Boolean(
            trusted &&
            trusted.exists &&
            trusted.size > 0 &&
            (session.state === 'verified' ||
              session.state === 'duplicate_linked' ||
              session.state === 'queued' ||
              session.state === 'completed' ||
              provisionalAttempt?.status === 'uploaded' ||
              provisionalAttempt?.status === 'promotion_pending')
          );
          alreadyWritten = false;

          if (objectExistsInStorage) {
            const storedHash =
              provisionalAttempt?.contentHash ||
              trusted?.sha256 ||
              (uploadStorageAdapter.computeObjectSha256
                ? await uploadStorageAdapter.computeObjectSha256(session.storagePath)
                : null);

            if (payload.sha256) {
              const providerSha = normalizeSha256Hex(payload.sha256);
              if (storedHash && storedHash === providerSha) {
                alreadyWritten = true;
                calculatedSha256 = providerSha;
                actualBytes = trusted!.size;
              } else {
                alreadyWritten = false;
              }
            } else {
              // Revalidate unversioned content: re-read and hash current provider stream before declaring reusable
              let streamSha256: string;
              let streamBytes: number;

              if (Buffer.isBuffer(streamData)) {
                streamSha256 = crypto.createHash('sha256').update(streamData).digest('hex');
                streamBytes = streamData.length;
              } else {
                const verified = await consumeStreamAndVerify(streamData, maxUploadBytes);
                streamSha256 = verified.sha256;
                streamBytes = verified.size;
              }

              if (storedHash && streamSha256 === storedHash) {
                // Exact content match confirmed: safe to reuse prior storage object
                alreadyWritten = true;
                calculatedSha256 = streamSha256;
                actualBytes = streamBytes;
              } else {
                // Content changed! Must not reuse prior storage object.
                alreadyWritten = false;
                calculatedSha256 = streamSha256;
                actualBytes = streamBytes;
                streamData = await payload.openStream();
              }
            }
          }

          if (!alreadyWritten) {
            await beginMonitoredSourceStreamingWriter({
              session,
              persistence: uploadPersistence,
              fencingGeneration: currentGeneration,
              now: nowProvider(),
            });

            // Stream and calculate exact SHA-256 in transit with heartbeat
            const writeRes = await uploadStorageAdapter.writeAudioStream({
              storagePath: session.storagePath,
              stream: toNodeReadableStream(streamData),
              contentType: normalizedMime,
              expectedSize: payload.fileSize,
              maxBytes: maxUploadBytes,
              heartbeat: createHeartbeat(provisionalKey),
              writerId: session.sessionId,
              recordingId: session.recordingId,
              lifecycleId: session.recordingLifecycleId,
            });

            calculatedSha256 = writeRes.sha256;
            actualBytes = writeRes.size;
          }

          // Content-derived version identity and real importKey
          versionIdentity = `content:${calculatedSha256}`;
          importKey = buildSourceImportIdempotencyKey(
            source.id,
            payload.providerArtifactId,
            versionIdentity
          );

          // Safe lookup/recheck strategy: check if this content was already imported
          const existingCompleted = await sourcePersistence.runTransaction(async (tx) => {
            return tx.getImportAttempt(importKey);
          });

          if (
            existingCompleted &&
            (existingCompleted.status === 'completed' ||
              existingCompleted.status === 'duplicate_linked')
          ) {
            // Clean up provisional attempt doc with lease verification
            await sourcePersistence.runTransaction(async (tx) => {
              const prov = await tx.getImportAttempt(provisionalKey);
              if (prov) {
                if (prov.leaseExpiresAt && prov.leaseExpiresAt <= nowMs) {
                  // Lease expired; do not delete if expired
                } else if (
                  prov.leaseWorkerId &&
                  effectiveWorkerId &&
                  prov.leaseWorkerId !== effectiveWorkerId
                ) {
                  // Not leased to this worker
                } else if (tx.deleteImportAttempt) {
                  await tx.deleteImportAttempt(provisionalKey);
                }
              }
            });

            const prov: MonitoredSourceProvenance = {
              sourceId: source.id,
              sourceType: source.sourceType,
              providerArtifactId: payload.providerArtifactId,
              originalFileName: payload.fileName,
              providerRevision: null,
              providerModifiedAt: null,
              importedAt: existingCompleted.createdAt,
              contentHash: calculatedSha256,
              fileSize: actualBytes,
            };

            return {
              outcome:
                existingCompleted.status === 'duplicate_linked'
                  ? 'duplicate_linked'
                  : 'already_imported',
              sourceId: source.id,
              providerArtifactId: payload.providerArtifactId,
              recordingId: existingCompleted.recordingId,
              sessionId: existingCompleted.sessionId,
              jobId: existingCompleted.jobId ?? null,
              deduplicated: existingCompleted.status === 'duplicate_linked',
              contentHash: calculatedSha256,
              fileSize: actualBytes,
              provenance: prov,
              idempotentReplay: true,
            };
          }

          // ====================================================================
          // Durable Promotion Protocol (Option B) with Strict Lease Fencing
          // Phase 1: Mark provisional attempt promotion_pending in sourcePersistence
          // ====================================================================
          await sourcePersistence.runTransaction(async (tx) => {
            const prov = await tx.getImportAttempt(provisionalKey);
            if (!prov) {
              throw new MonitoredSourceError(
                'INVALID_STATE',
                `Provisional import attempt "${provisionalKey}" not found during promotion.`
              );
            }
            const currentNowMs = nowProvider();
            if (prov.leaseExpiresAt && prov.leaseExpiresAt <= currentNowMs) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker "${effectiveWorkerId}" lost lease on provisional attempt "${provisionalKey}" (expired at ${prov.leaseExpiresAt}, current ${currentNowMs}).`
              );
            }
            if (
              prov.leaseWorkerId &&
              effectiveWorkerId &&
              prov.leaseWorkerId !== effectiveWorkerId
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Provisional import attempt is leased to worker "${prov.leaseWorkerId}", not "${effectiveWorkerId}".`
              );
            }
            if (
              prov.leaseToken &&
              currentLeaseToken &&
              prov.leaseToken !== currentLeaseToken
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Lease token mismatch on provisional attempt during Phase 1.`
              );
            }
            if (
              prov.status !== 'initiated' &&
              prov.status !== 'uploaded' &&
              prov.status !== 'promotion_pending'
            ) {
              throw new MonitoredSourceError(
                'INVALID_STATE',
                `Provisional import attempt is in invalid status "${prov.status}" for promotion.`
              );
            }

            prov.status = 'promotion_pending';
            prov.contentHash = calculatedSha256;
            prov.intendedContentKey = importKey;
            prov.leaseToken = currentLeaseToken;
            prov.updatedAt = nowIso;
            await tx.saveImportAttempt(prov);
          });

          // Phase 2: Promote session idempotencyKey to importKey in uploadPersistence
          // F-01 Fix: Check lease in sourcePersistence before mutating upload session
          const provPreCheck = await sourcePersistence.runTransaction(async (tx) => {
            return tx.getImportAttempt(provisionalKey);
          });
          const preCheckNowMs = nowProvider();
          if (!provPreCheck) {
            throw new MonitoredSourceError(
              'INVALID_STATE',
              `Provisional import attempt "${provisionalKey}" not found before Phase 2.`
            );
          }
          if (provPreCheck.leaseExpiresAt && provPreCheck.leaseExpiresAt <= preCheckNowMs) {
            throw new MonitoredSourceError(
              'LEASE_CONFLICT',
              `Worker "${effectiveWorkerId}" lost lease before Phase 2 upload session update.`
            );
          }
          if (
            provPreCheck.leaseWorkerId &&
            effectiveWorkerId &&
            provPreCheck.leaseWorkerId !== effectiveWorkerId
          ) {
            throw new MonitoredSourceError(
              'LEASE_CONFLICT',
              `Provisional attempt is leased to worker "${provPreCheck.leaseWorkerId}", not "${effectiveWorkerId}".`
            );
          }
          if (
            provPreCheck.leaseGeneration !== currentGeneration ||
            provPreCheck.leaseToken !== currentLeaseToken
          ) {
            throw new MonitoredSourceError(
              'LEASE_CONFLICT',
              `Lease mismatch before Phase 2 upload session update.`
            );
          }

          await uploadPersistence.runTransaction(async (tx) => {
            const s = await tx.getSession(session.sessionId);
            if (s) {
              applyUploadSessionFencing(s, { generation: currentGeneration, token: currentLeaseToken });
              s.expectedSha256 = calculatedSha256;
              s.expectedFileSize = actualBytes;
              s.idempotencyKey = importKey;
              await tx.saveSession(s);
            }
          });
          session.expectedSha256 = calculatedSha256;
          session.expectedFileSize = actualBytes;
          session.idempotencyKey = importKey;
          session.fencingGeneration = currentGeneration;
          session.fencingToken = currentLeaseToken;

          // Phase 3: Persist promoted attempt under importKey & retain provisional attempt with lease fencing
          await sourcePersistence.runTransaction(async (tx) => {
            const prov = await tx.getImportAttempt(provisionalKey);
            const currentNowMs = nowProvider();
            if (!prov) {
              // F-02 Fix: Require provisional attempt to exist unless exact promotion already completed
              const existingPromoted = await tx.getImportAttempt(importKey);
              if (
                existingPromoted &&
                existingPromoted.sessionId === session.sessionId &&
                existingPromoted.contentHash === calculatedSha256 &&
                (existingPromoted.status === 'uploaded' ||
                  existingPromoted.status === 'completed' ||
                  existingPromoted.status === 'duplicate_linked')
              ) {
                return;
              }
              throw new MonitoredSourceError(
                'INVALID_STATE',
                `Provisional import attempt "${provisionalKey}" not found during Phase 3 promotion.`
              );
            }

            if (prov.leaseExpiresAt && prov.leaseExpiresAt <= currentNowMs) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker "${effectiveWorkerId}" lost lease before completing promotion (expired at ${prov.leaseExpiresAt}, current ${currentNowMs}).`
              );
            }
            if (
              prov.leaseWorkerId &&
              effectiveWorkerId &&
              prov.leaseWorkerId !== effectiveWorkerId
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Provisional attempt lease taken over by worker "${prov.leaseWorkerId}".`
              );
            }
            if (
              prov.leaseGeneration !== currentGeneration ||
              prov.leaseToken !== currentLeaseToken
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Lease token/generation mismatch during promotion Phase 3.`
              );
            }
            if (prov.status !== 'promotion_pending') {
              throw new MonitoredSourceError(
                'INVALID_STATE',
                `Provisional attempt is in status "${prov.status}", expected "promotion_pending".`
              );
            }

            // Check if existing attempt under importKey is actively leased by another worker
            const existingContent = await tx.getImportAttempt(importKey);
            if (
              existingContent &&
              existingContent.leaseWorkerId &&
              effectiveWorkerId &&
              existingContent.leaseWorkerId !== effectiveWorkerId &&
              existingContent.leaseExpiresAt &&
              existingContent.leaseExpiresAt > currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Promoted attempt "${importKey}" is actively leased by worker "${existingContent.leaseWorkerId}".`
              );
            }

            await tx.saveImportAttempt({
              importKey,
              provisionalKey,
              sourceId: source.id,
              providerArtifactId: payload.providerArtifactId,
              providerRevision: null,
              organizationId: source.organizationId,
              userId: source.userId,
              sessionId: session.sessionId,
              recordingId: session.recordingId,
              storagePath: session.storagePath,
              status: 'uploaded',
              contentHash: calculatedSha256,
              leaseWorkerId: effectiveWorkerId,
              leaseExpiresAt: currentNowMs + leaseDurationMs,
              leaseGeneration: currentGeneration,
              leaseToken: currentLeaseToken,
              createdAt: nowIso,
              updatedAt: nowIso,
            });

            // Retain provisional record until finalization & queue enqueue succeed (F-05 & F-06)
            prov.status = 'promotion_pending';
            prov.intendedContentKey = importKey;
            prov.updatedAt = nowIso;
            await tx.saveImportAttempt(prov);
          });
          activeAttemptLeases.set(importKey, {
            importKey,
            generation: currentGeneration,
            token: currentLeaseToken,
          });
        }
      }

      // 8. Finalize upload session (authoritative storage check & tenant deduplication)
      let finResult;
      try {
        finResult = await finalizeResumableUpload({
          actor,
          sessionId: session.sessionId,
          authAdapter: uploadStorageAdapter ? uploadAuthAdapter : uploadAuthAdapter,
          storageAdapter: uploadStorageAdapter,
          persistence: uploadPersistence,
          allowedMimeTypes,
          now: nowProvider(),
        });
      } catch (finErr: any) {
        throw new MonitoredSourceError(
          'FINALIZATION_FAILED',
          `Canonical upload finalization failed: ${finErr?.message || finErr}`,
          finErr
        );
      }

      const { session: finalizedSession, recording, deduplicated, idempotentReplay } = finResult;

      // 9. Construct canonical source provenance
      const provenance: MonitoredSourceProvenance = {
        sourceId: source.id,
        sourceType: source.sourceType,
        providerArtifactId: payload.providerArtifactId,
        originalFileName: sanitizeUploadFileName(payload.fileName),
        providerRevision: payload.providerRevision ?? null,
        providerModifiedAt: payload.providerModifiedAt ?? null,
        importedAt: nowIso,
        contentHash: calculatedSha256,
        fileSize: actualBytes,
      };

      // 10. Handle duplicate linking or verified state
      let enqueuedJobId: string | null = null;
      let finalOutcome: 'enqueued' | 'duplicate_linked' | 'already_imported';

      if (finalizedSession.state === 'duplicate_linked') {
        finalOutcome = 'duplicate_linked';

        // Preserve original provenance and append this source association
        await uploadPersistence.runTransaction(async (tx) => {
          const [rec, guard] = await Promise.all([
            tx.getRecording(recording.id),
            tx.getPurgeGuard ? tx.getPurgeGuard(recording.id) : Promise.resolve(null),
          ]);
          if (guard) {
            throw new MonitoredSourceError(
              'RECORDING_FROZEN',
              `Cannot associate monitored source with frozen recording "${recording.id}".`
            );
          }
          if (rec) {
            const existingAssocs =
              rec.sourceAssociations ?? (rec.sourceProvenance ? [rec.sourceProvenance] : []);
            const alreadyAssociated = existingAssocs.some(
              (a) =>
                a.sourceId === source.id &&
                a.providerArtifactId === payload.providerArtifactId &&
                (a.providerRevision ?? null) === (payload.providerRevision ?? null)
            );
            if (!alreadyAssociated) {
              rec.sourceAssociations = [...existingAssocs, provenance];
              await tx.saveRecording(rec);
            }
          }
        });

        // Mark attempt as duplicate_linked with lease fencing
        await sourcePersistence.runTransaction(async (tx) => {
          const existing = await tx.getImportAttempt(importKey);
          const currentNowMs = nowProvider();
          if (existing) {
            if (existing.status === 'completed' || existing.status === 'duplicate_linked') {
              finalOutcome = existing.status === 'duplicate_linked' ? 'duplicate_linked' : 'already_imported';
              return;
            }
            if (
              existing.leaseWorkerId &&
              effectiveWorkerId &&
              existing.leaseWorkerId !== effectiveWorkerId &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt > currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Attempt "${importKey}" is leased to worker "${existing.leaseWorkerId}", not "${effectiveWorkerId}".`
              );
            }
            if (
              existing.leaseWorkerId &&
              effectiveWorkerId &&
              existing.leaseWorkerId === effectiveWorkerId &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt <= currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker lease expired before completing duplicate-linked attempt.`
              );
            }
            if (
              existing.leaseToken &&
              currentLeaseToken &&
              existing.leaseToken !== currentLeaseToken &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt > currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Lease token mismatch before completing duplicate-linked attempt.`
              );
            }
          }
          const attempt: MonitoredSourceImportAttempt = existing ?? {
            importKey,
            sourceId: source.id,
            providerArtifactId: payload.providerArtifactId,
            providerRevision: payload.providerRevision ?? null,
            organizationId: source.organizationId,
            userId: source.userId,
            sessionId: session.sessionId,
            recordingId: recording.id,
            storagePath: session.storagePath,
            status: 'duplicate_linked',
            contentHash: calculatedSha256,
            jobId: null,
            errorMessage: null,
            leaseWorkerId: null,
            leaseExpiresAt: null,
            leaseToken: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          attempt.status = 'duplicate_linked';
          attempt.contentHash = calculatedSha256;
          attempt.storagePath = session.storagePath;
          attempt.errorMessage = null;
          attempt.failureReason = null;
          attempt.leaseWorkerId = null;
          attempt.leaseExpiresAt = null;
          attempt.leaseToken = null;
          attempt.updatedAt = new Date(currentNowMs).toISOString();
          await tx.saveImportAttempt(attempt);

          // Clean up provisional record if one was used
          if (versionIdentity && !payload.providerRevision && !payload.providerModifiedAt && !payload.sha256) {
            const provisionalKey = buildSourceImportIdempotencyKey(source.id, payload.providerArtifactId, 'pending');
            if (tx.deleteImportAttempt) {
              await tx.deleteImportAttempt(provisionalKey);
            }
          }
        });
      } else if (finalizedSession.state === 'verified') {
        // Newly verified: attach primary provenance and initial association
        if (!deduplicated) {
          await uploadPersistence.runTransaction(async (tx) => {
            const [rec, guard] = await Promise.all([
              tx.getRecording(recording.id),
              tx.getPurgeGuard ? tx.getPurgeGuard(recording.id) : Promise.resolve(null),
            ]);
            if (guard) {
              throw new MonitoredSourceError(
                'RECORDING_FROZEN',
                `Cannot attach source provenance to frozen recording "${recording.id}".`
              );
            }
            if (rec) {
              rec.sourceProvenance = provenance;
              rec.sourceAssociations = [provenance];
              if (!rec.provider || rec.provider === 'custom') {
                rec.provider = 'custom';
              }
              await tx.saveRecording(rec);
            }
          });
        }

        // Create or enqueue canonical ingestion job
        let jobResult;
        try {
          jobResult = await createOrEnqueueIngestionJob({
            actor,
            uploadSession: finalizedSession,
            persistence: ingestionJobPersistence,
            queueAdapter: ingestionQueueAdapter,
            now: nowMs,
          });

          const dispatchStatus = jobResult?.job?.dispatchStatus;
          const taskName = jobResult?.taskName ?? jobResult?.job?.dispatchTaskName;
          const queueError = jobResult?.queueError || jobResult?.job?.lastDispatchError;

          if (
            queueError ||
            dispatchStatus !== 'dispatched' ||
            !taskName ||
            typeof taskName !== 'string' ||
            taskName.trim().length === 0
          ) {
            const errDetail =
              queueError ||
              `Queue dispatch unverified (dispatchStatus: "${dispatchStatus}", taskName: "${taskName || 'none'}").`;
            throw new MonitoredSourceError(
              'JOB_ENQUEUE_FAILED',
              `Failed to enqueue canonical ingestion job: ${errDetail}`
            );
          }
          enqueuedJobId = jobResult.job.jobId;
        } catch (jobErr: any) {
          // F-08: Persist failure state subject to lease fencing
          const sanitizedMsg = jobErr?.message || String(jobErr);
          await sourcePersistence.runTransaction(async (tx) => {
            const attempt = await tx.getImportAttempt(importKey);
            const currentNowMs = nowProvider();
            if (
              attempt &&
              attempt.leaseWorkerId &&
              effectiveWorkerId &&
              attempt.leaseWorkerId === effectiveWorkerId &&
              (!attempt.leaseExpiresAt || attempt.leaseExpiresAt > currentNowMs) &&
              (!attempt.leaseToken || !currentLeaseToken || attempt.leaseToken === currentLeaseToken)
            ) {
              attempt.status = 'failed';
              attempt.failureReason = 'JOB_ENQUEUE_FAILED';
              attempt.errorMessage = sanitizedMsg;
              attempt.leaseWorkerId = null;
              attempt.leaseExpiresAt = null;
              attempt.leaseToken = null;
              attempt.updatedAt = new Date(currentNowMs).toISOString();
              await tx.saveImportAttempt(attempt);
            }
          }).catch(() => { });

          if (jobErr instanceof MonitoredSourceError) throw jobErr;
          throw new MonitoredSourceError(
            'JOB_ENQUEUE_FAILED',
            `Failed to enqueue canonical ingestion job: ${jobErr?.message || jobErr}`,
            jobErr
          );
        }

        finalOutcome = 'enqueued';

        // Update import attempt to completed with lease fencing
        await sourcePersistence.runTransaction(async (tx) => {
          const existing = await tx.getImportAttempt(importKey);
          const currentNowMs = nowProvider();
          if (existing) {
            if (existing.status === 'completed' || existing.status === 'duplicate_linked') {
              finalOutcome = existing.status === 'duplicate_linked' ? 'duplicate_linked' : 'already_imported';
              return;
            }
            if (
              existing.leaseWorkerId &&
              effectiveWorkerId &&
              existing.leaseWorkerId !== effectiveWorkerId &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt > currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Import attempt is leased to worker "${existing.leaseWorkerId}", not "${effectiveWorkerId}".`
              );
            }
            if (
              existing.leaseWorkerId &&
              effectiveWorkerId &&
              existing.leaseWorkerId === effectiveWorkerId &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt <= currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker lease expired before completing import attempt.`
              );
            }
            if (
              existing.leaseGeneration !== currentGeneration ||
              existing.leaseToken !== currentLeaseToken
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker lease generation/token mismatch before completing import attempt.`
              );
            }
          }
          const attempt: MonitoredSourceImportAttempt = existing ?? {
            importKey,
            sourceId: source.id,
            providerArtifactId: payload.providerArtifactId,
            providerRevision: payload.providerRevision ?? null,
            organizationId: source.organizationId,
            userId: source.userId,
            sessionId: session.sessionId,
            recordingId: recording.id,
            storagePath: session.storagePath,
            status: 'completed',
            contentHash: calculatedSha256,
            jobId: enqueuedJobId,
            errorMessage: null,
            leaseWorkerId: null,
            leaseExpiresAt: null,
            leaseToken: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          attempt.status = 'completed';
          attempt.jobId = enqueuedJobId;
          attempt.contentHash = calculatedSha256;
          attempt.storagePath = session.storagePath;
          attempt.errorMessage = null;
          attempt.failureReason = null;
          attempt.leaseWorkerId = null;
          attempt.leaseExpiresAt = null;
          attempt.leaseToken = null;
          attempt.updatedAt = new Date(currentNowMs).toISOString();
          await tx.saveImportAttempt(attempt);

          // Safe deletion of provisional record upon successful completion
          if (versionIdentity && !payload.providerRevision && !payload.providerModifiedAt && !payload.sha256) {
            const provisionalKey = buildSourceImportIdempotencyKey(source.id, payload.providerArtifactId, 'pending');
            if (tx.deleteImportAttempt) {
              await tx.deleteImportAttempt(provisionalKey);
            }
          }
        });
      } else {
        // Already 'queued' or 'completed'
        finalOutcome = 'already_imported';
        const expectedJobId = `job_${session.recordingId}_transcription`;
        enqueuedJobId = expectedJobId;

        await sourcePersistence.runTransaction(async (tx) => {
          const existing = await tx.getImportAttempt(importKey);
          const currentNowMs = nowProvider();
          if (existing) {
            if (existing.status === 'completed' || existing.status === 'duplicate_linked') {
              finalOutcome = existing.status === 'duplicate_linked' ? 'duplicate_linked' : 'already_imported';
              return;
            }
            if (
              existing.leaseWorkerId &&
              effectiveWorkerId &&
              existing.leaseWorkerId !== effectiveWorkerId &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt > currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Import attempt is leased to worker "${existing.leaseWorkerId}".`
              );
            }
            if (
              existing.leaseGeneration &&
              existing.leaseGeneration !== currentGeneration
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker lease generation is stale.`
              );
            }
            if (
              existing.leaseToken &&
              existing.leaseToken !== currentLeaseToken
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker lease token is stale or mismatched.`
              );
            }
            if (
              existing.leaseWorkerId &&
              effectiveWorkerId &&
              existing.leaseWorkerId === effectiveWorkerId &&
              existing.leaseExpiresAt &&
              existing.leaseExpiresAt <= currentNowMs
            ) {
              throw new MonitoredSourceError(
                'LEASE_CONFLICT',
                `Worker lease expired before completing import attempt.`
              );
            }
          }
          const attempt: MonitoredSourceImportAttempt = existing ?? {
            importKey,
            sourceId: source.id,
            providerArtifactId: payload.providerArtifactId,
            providerRevision: payload.providerRevision ?? null,
            organizationId: source.organizationId,
            userId: source.userId,
            sessionId: session.sessionId,
            recordingId: recording.id,
            storagePath: session.storagePath,
            status: 'completed',
            contentHash: calculatedSha256,
            jobId: enqueuedJobId,
            errorMessage: null,
            leaseWorkerId: null,
            leaseExpiresAt: null,
            leaseToken: null,
            leaseGeneration: currentGeneration,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          attempt.status = 'completed';
          attempt.jobId = enqueuedJobId;
          attempt.contentHash = calculatedSha256;
          attempt.storagePath = session.storagePath;
          attempt.errorMessage = null;
          attempt.failureReason = null;
          attempt.leaseWorkerId = null;
          attempt.leaseExpiresAt = null;
          attempt.leaseToken = null;
          attempt.leaseGeneration = currentGeneration;
          attempt.updatedAt = new Date(currentNowMs).toISOString();
          await tx.saveImportAttempt(attempt);

          if (versionIdentity && !payload.providerRevision && !payload.providerModifiedAt && !payload.sha256) {
            const provisionalKey = buildSourceImportIdempotencyKey(source.id, payload.providerArtifactId, 'pending');
            if (tx.deleteImportAttempt) {
              await tx.deleteImportAttempt(provisionalKey);
            }
          }
        });
      }

        activeAttemptLeases.clear();

        return {
          outcome: finalOutcome,
          sourceId: source.id,
          providerArtifactId: payload.providerArtifactId,
          recordingId: recording.id,
          sessionId: session.sessionId,
          jobId: enqueuedJobId,
          deduplicated: finalizedSession.state === 'duplicate_linked',
          contentHash: calculatedSha256,
          fileSize: actualBytes,
          provenance,
          idempotentReplay: idempotentReplay || finalOutcome === 'already_imported',
        };
      } catch (err) {
        if (effectiveWorkerId && activeAttemptLeases.size > 0) {
          for (const [key, activeLease] of activeAttemptLeases.entries()) {
            try {
              await sourcePersistence.runTransaction(async (tx) => {
                const att = await tx.getImportAttempt(key);
                if (!att) return;

                // Terminal states must never be mutated
                if (att.status === 'completed' || att.status === 'duplicate_linked') {
                  return;
                }

                // If an attempt has no active lease token or generation, do not infer ownership from worker ID alone
                if (
                  typeof activeLease.generation !== 'number' ||
                  !activeLease.token ||
                  typeof att.leaseGeneration !== 'number' ||
                  !att.leaseToken
                ) {
                  return;
                }

                // Strictly verify worker ID, generation, and token
                if (
                  att.leaseWorkerId === effectiveWorkerId &&
                  att.leaseGeneration === activeLease.generation &&
                  att.leaseToken === activeLease.token
                ) {
                  att.leaseExpiresAt = nowProvider();
                  await tx.saveImportAttempt(att);
                }
                // If any ownership field differs, leave the attempt completely unchanged
              });
            } catch {
              // best-effort lease expiration on unhandled failure; do not mask original error
            }
          }
        }
        throw err;
      }
    };

    const runPromise = executeImport();
    inFlightAttempts.set(inFlightCoordinationKey, runPromise);
    try {
      return await runPromise;
    } finally {
      inFlightAttempts.delete(inFlightCoordinationKey);
    }
  },

    async getSource(sourceId: string): Promise<MonitoredSourceRecord | null> {
      const cleanId = (sourceId || '').trim();
      if (!cleanId) return null;
      return sourcePersistence.runTransaction(async (tx) => tx.getSource(cleanId));
    },

    getDeps(): MonitoredSourceIngestionBridgeDeps {
      return deps;
    },
  };
}

// ============================================================================
// In-Memory Test Harness Adapters
// ============================================================================

export function createInMemoryMonitoredSourcePersistenceAdapter(initialData?: {
  sources?: Map<string, MonitoredSourceRecord>;
  attempts?: Map<string, MonitoredSourceImportAttempt>;
  schedules?: Map<string, SourceSyncScheduleRecord>;
  dispatches?: Map<string, MonitoredSourceDispatchRecord>;
  discoveries?: Map<string, MonitoredSourceDiscoveryRecord>;
  credentials?: Map<string, MonitoredSourceCredentialRecord>;
}): MonitoredSourcePersistenceAdapter & {
  sources: Map<string, MonitoredSourceRecord>;
  attempts: Map<string, MonitoredSourceImportAttempt>;
  schedules: Map<string, SourceSyncScheduleRecord>;
  dispatches: Map<string, MonitoredSourceDispatchRecord>;
  discoveries: Map<string, MonitoredSourceDiscoveryRecord>;
  credentials: Map<string, MonitoredSourceCredentialRecord>;
  deleteImportAttempt?: (key: string) => Promise<void>;
} {
  const sources = initialData?.sources ?? new Map<string, MonitoredSourceRecord>();
  const attempts = initialData?.attempts ?? new Map<string, MonitoredSourceImportAttempt>();
  const schedules = initialData?.schedules ?? new Map<string, SourceSyncScheduleRecord>();
  const dispatches = initialData?.dispatches ?? new Map<string, MonitoredSourceDispatchRecord>();
  const discoveries = initialData?.discoveries ?? new Map<string, MonitoredSourceDiscoveryRecord>();
  const credentials = initialData?.credentials ?? new Map<string, MonitoredSourceCredentialRecord>();
  let txQueue: Promise<void> = Promise.resolve();

  return {
    sources,
    attempts,
    schedules,
    dispatches,
    discoveries,
    credentials,
    async runTransaction<T>(fn: (tx: MonitoredSourceTransactionContext) => Promise<T>): Promise<T> {
      let release: () => void;
      const nextInQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      const prev = txQueue;
      txQueue = nextInQueue;

      await prev;
      try {
        const tx: MonitoredSourceTransactionContext = {
          async getSource(id: string) {
            const s = sources.get(id);
            return s ? structuredClone(s) : null;
          },
          async saveSource(source: MonitoredSourceRecord) {
            assertNoCredentialsInMetadata(source, 'source');
            sources.set(source.id, structuredClone(source));
          },
          async getImportAttempt(key: string) {
            const a = attempts.get(key);
            return a ? structuredClone(a) : null;
          },
          async saveImportAttempt(attempt: MonitoredSourceImportAttempt) {
            assertNoCredentialsInMetadata(attempt, 'attempt');
            attempts.set(attempt.importKey, structuredClone(attempt));
          },
          async deleteImportAttempt(key: string) {
            attempts.delete(key);
          },
          async getSchedule(id: string) {
            const s = schedules.get(id);
            return s ? structuredClone(s) : null;
          },
          async saveSchedule(schedule: SourceSyncScheduleRecord) {
            assertNoCredentialsInMetadata(schedule, 'schedule');
            schedules.set(schedule.id, structuredClone(schedule));
          },
          async getDispatch(id: string) {
            const d = dispatches.get(id);
            return d ? structuredClone(d) : null;
          },
          async saveDispatch(dispatch: MonitoredSourceDispatchRecord) {
            assertNoCredentialsInMetadata(dispatch, 'dispatch');
            dispatches.set(dispatch.id, structuredClone(dispatch));
          },
          async getDiscovery(id: string) {
            const d = discoveries.get(id);
            return d ? structuredClone(d) : null;
          },
          async saveDiscovery(discovery: MonitoredSourceDiscoveryRecord) {
            assertNoCredentialsInMetadata(discovery, 'discovery');
            discoveries.set(discovery.id, structuredClone(discovery));
          },
          async getCredential(credentialRef: string) {
            const cleanRef = (credentialRef || '').trim().replace(/^\/+|\/+$/g, '');
            const c = credentials.get(cleanRef);
            return c ? structuredClone(c) : null;
          },
        };
        return await fn(tx);
      } finally {
        release!();
      }
    },
    async getSource(id: string) {
      const s = sources.get(id);
      return s ? structuredClone(s) : null;
    },
    async getImportAttempt(key: string) {
      const a = attempts.get(key);
      return a ? structuredClone(a) : null;
    },
    async deleteImportAttempt(key: string) {
      attempts.delete(key);
    },
    async listIncompleteAttempts(queryOptions?: ListIncompleteAttemptsOptions) {
      if (queryOptions?.organizationId === null) {
        const cleanUserId = typeof queryOptions.userId === 'string' ? queryOptions.userId.trim() : '';
        if (!cleanUserId) {
          throw new MonitoredSourceError(
            'INVALID_QUERY',
            'userId is required and must not be empty for personal-source queries (organizationId === null).'
          );
        }
      }

      const cleanUserId = typeof queryOptions?.userId === 'string' ? queryOptions.userId.trim() : '';
      const list: MonitoredSourceImportAttempt[] = [];
      for (const a of attempts.values()) {
        if (cleanUserId && a.userId !== cleanUserId) continue;
        if (queryOptions?.sourceId && a.sourceId !== queryOptions.sourceId) continue;
        if (queryOptions?.organizationId !== undefined && a.organizationId !== queryOptions.organizationId) {
          continue;
        }
        if (
          a.status === 'initiated' ||
          a.status === 'uploaded' ||
          a.status === 'promotion_pending'
        ) {
          list.push(structuredClone(a));
        }
      }
      const orderDir = queryOptions?.orderDirection ?? 'asc';
      list.sort((x, y) => {
        const diff = Date.parse(x.createdAt) - Date.parse(y.createdAt);
        if (diff !== 0) {
          return orderDir === 'desc' ? -diff : diff;
        }
        const keyDiff = x.importKey.localeCompare(y.importKey);
        return orderDir === 'desc' ? -keyDiff : keyDiff;
      });

      let filtered = list;
      if (queryOptions?.cursor) {
        const cursor = queryOptions.cursor;
        const cleanImportKey = (cursor.importKey || '').trim();
        if (!cursor.createdAt || !cleanImportKey) {
          throw new MonitoredSourceError(
            'INVALID_QUERY',
            'Compound cursor pagination requires valid createdAt and non-empty importKey.'
          );
        }
        const cursorMs = Date.parse(cursor.createdAt);
        filtered = filtered.filter((item) => {
          const itemMs = Date.parse(item.createdAt);
          if (orderDir === 'asc') {
            if (itemMs > cursorMs) return true;
            if (itemMs === cursorMs) {
              return item.importKey > cleanImportKey;
            }
            return false;
          } else {
            if (itemMs < cursorMs) return true;
            if (itemMs === cursorMs) {
              return item.importKey < cleanImportKey;
            }
            return false;
          }
        });
      } else if (queryOptions?.cursorCreatedAt) {
        const cursorMs = Date.parse(queryOptions.cursorCreatedAt);
        const cleanImportKey = (queryOptions.cursorImportKey || '').trim();
        if (cleanImportKey) {
          filtered = filtered.filter((item) => {
            const itemMs = Date.parse(item.createdAt);
            if (orderDir === 'asc') {
              if (itemMs > cursorMs) return true;
              if (itemMs === cursorMs) {
                return item.importKey > cleanImportKey;
              }
              return false;
            } else {
              if (itemMs < cursorMs) return true;
              if (itemMs === cursorMs) {
                return item.importKey < cleanImportKey;
              }
              return false;
            }
          });
        } else {
          filtered = filtered.filter((item) => {
            const itemMs = Date.parse(item.createdAt);
            return orderDir === 'asc' ? itemMs > cursorMs : itemMs < cursorMs;
          });
        }
      }

      return filtered.slice(0, queryOptions?.limit ?? 50);
    },
  };
}

export function createInMemoryServerAudioStorageAdapter(initialData?: {
  storageObjects?: Map<string, TrustedStorageObjectMetadata>;
  audioBuffers?: Map<string, Buffer>;
}): ServerAudioStorageAdapter & {
  storageObjects: Map<string, TrustedStorageObjectMetadata>;
  audioBuffers: Map<string, Buffer>;
  simulateWriteError?: Error | null;
} {
  const storageObjects = initialData?.storageObjects ?? new Map<string, TrustedStorageObjectMetadata>();
  const audioBuffers = initialData?.audioBuffers ?? new Map<string, Buffer>();
  let generationSeq = 1000;

  const adapter: ServerAudioStorageAdapter & {
    storageObjects: Map<string, TrustedStorageObjectMetadata>;
    audioBuffers: Map<string, Buffer>;
    simulateWriteError?: Error | null;
  } = {
    storageObjects,
    audioBuffers,
    simulateWriteError: null,

    async createResumableUploadUrl({ storagePath, expiresAt }) {
      return {
        uploadUrl: `https://storage.local/resumable?path=${encodeURIComponent(storagePath)}&exp=${encodeURIComponent(expiresAt)}`,
      };
    },
    async getTrustedObjectMetadata(storagePath: string) {
      const meta = storageObjects.get(storagePath);
      return meta ? structuredClone(meta) : null;
    },
    async computeObjectSha256(storagePath: string) {
      const buf = audioBuffers.get(storagePath);
      if (!buf) return null;
      return crypto.createHash('sha256').update(buf).digest('hex');
    },

    async writeAudioStream(params) {
      if (adapter.simulateWriteError) {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `Simulated GCS storage write error: ${adapter.simulateWriteError.message}`,
          adapter.simulateWriteError
        );
      }

      const {
        storagePath,
        stream,
        contentType,
        expectedSize,
        expectedSha256,
        maxBytes = DEFAULT_MAX_UPLOAD_BYTES,
      } = params;
      generationSeq++;
      const genStr = String(generationSeq);

      const verifier = new StreamingHashingVerifier(
        maxBytes,
        params.heartbeat,
        params.heartbeatIntervalBytes
      );
      const nodeStream = toNodeReadableStream(stream);

      // In the in-memory mock harness, collect chunks solely for test assertions
      const capturedChunks: Buffer[] = [];
      const sink = new Transform({
        transform(chunk, _enc, cb) {
          capturedChunks.push(Buffer.from(chunk));
          cb(null, chunk);
        },
      });

      try {
        await pipelinePromise(nodeStream, verifier, sink);
      } catch (err: any) {
        const isLeaseConflict =
          (err as any)?.code === 'LEASE_CONFLICT' ||
          (err instanceof MonitoredSourceError && (err as any).code === 'LEASE_CONFLICT');
        if (!isLeaseConflict) {
          audioBuffers.delete(storagePath);
          storageObjects.delete(storagePath);
        }
        if (err instanceof MonitoredSourceError) throw err;
        throw new MonitoredSourceError(
          'STREAM_READ_FAILED',
          `Failed reading audio stream from source provider: ${err?.message || err}`
        );
      }

      const totalBytes = verifier.bytesProcessed;
      if (totalBytes === 0) {
        throw new MonitoredSourceError('EMPTY_FILE', 'Audio stream is empty (0 bytes).');
      }

      const computedSha = verifier.getSha256();

      if (expectedSize !== undefined && expectedSize !== null && totalBytes !== expectedSize) {
        throw new MonitoredSourceError(
          'SIZE_MISMATCH',
          `Actual audio stream size (${totalBytes} bytes) does not match declared payload size (${expectedSize} bytes).`
        );
      }

      if (expectedSha256) {
        const cleanExpected = normalizeSha256Hex(expectedSha256);
        if (computedSha !== cleanExpected) {
          throw new MonitoredSourceError(
            'CHECKSUM_MISMATCH',
            `Calculated SHA-256 "${computedSha}" does not match declared SHA-256 "${cleanExpected}".`
          );
        }
      }

      const completeBuffer = Buffer.concat(capturedChunks);
      audioBuffers.set(storagePath, completeBuffer);
      storageObjects.set(storagePath, {
        exists: true,
        storagePath,
        size: totalBytes,
        contentType,
        generation: genStr,
        sha256: computedSha,
      });

      return {
        generation: genStr,
        storagePath,
        size: totalBytes,
        sha256: computedSha,
      };
    },

    async writeAudio({ storagePath, content, contentType, size, sha256 }) {
      const stream = Readable.from([content]);
      const res = await this.writeAudioStream({
        storagePath,
        stream,
        contentType,
        expectedSize: size,
        expectedSha256: sha256,
      });
      return { generation: res.generation, storagePath: res.storagePath };
    },
  };

  return adapter;
}

// Re-export production GCS storage adapter
export {
  createGcsServerAudioStorageAdapter,
  type GcsBucketLike,
  type GcsFileLike,
  type GcsFileMetadataLike,
  type GcsServerAudioStorageAdapterOptions,
} from './monitoredSourceStorageAdapter.js';

