/**
 * EchoNote Firestore Transcript Staging Persistence Adapter
 *
 * Phase 2, Step 2.2.4B.1: Concrete Firestore-backed implementation of
 * TranscriptStagingPersistenceAdapter.
 *
 * Document Path Conventions:
 * - Ingestion Job: `ingestionJobs/{jobId}`
 * - Canonical Recording: `recordings/{recordingId}`
 * - Staging Attempt Record & Manifest:
 *     `recordings/{recordingId}/stagedAttempts/{recordingId}_att_{transcriptionAttemptId}_gen_{leaseGeneration}`
 * - Staged Chunk Documents:
 *     `recordings/{recordingId}/stagedAttempts/{recordingId}_att_{transcriptionAttemptId}_gen_{leaseGeneration}/chunks/{stagedChunkId}`
 * - Published Transcript Version:
 *     `recordings/{recordingId}/transcriptVersions/{version}`
 * - Published Chunk Documents:
 *     `recordings/{recordingId}/transcriptVersions/{version}/chunks/{chunkIndex}`
 *
 * Guarantees:
 * - Atomic lease fencing on every chunk write: reads `ingestionJobs/{jobId}` in the same
 *   transaction before issuing chunk writes.
 * - Attempt isolation across lease generations and worker retries.
 * - Upfront independent manifest persistence and conflict rejection.
 * - Small bounded O(1) publication transaction (reads job, recording, meta; writes meta, recording pointer, attempt record).
 * - Read-before-write transaction discipline conforming to Firestore rules.
 */

import type {
  AudioToTextRecord,
  IngestionJob,
  RecordingPurgeGuardRecord,
  TranscriptChunkDocument,
  TranscriptStorageMode,
  TranscriptVersionMetadata,
} from '../types.js';
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from './recordingLifecycleService.js';
import { isIngestionLeaseExpired } from './ingestionJobService.js';
import {
  buildStagedChunkId,
  estimateTransactionRequestBytes,
  manifestsEqual,
  MAX_STAGING_BATCH_SIZE,
  MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
  PublishTranscriptVersionParams,
  PublishTranscriptVersionResult,
  StagedTranscriptChunkDocument,
  StagingAttemptIdentity,
  StagingAttemptRecord,
  stagingIdentitiesEqual,
  StagingManifest,
  StagingVerificationResult,
  TranscriptStagingError,
  TranscriptStagingPersistenceAdapter,
  verifyStagedTranscript,
} from './transcriptStagingService.js';

export interface FirestoreDocSnapshotLike {
  exists: boolean;
  data(): Record<string, any> | undefined;
}

export interface FirestoreDocRefLike {
  id: string;
  path: string;
  collection?(subPath: string): FirestoreCollectionRefLike;
  get?(): Promise<FirestoreDocSnapshotLike>;
}

export interface FirestoreQuerySnapshotLike {
  docs: Array<{ id: string; data(): Record<string, any> }>;
}

export interface FirestoreCollectionRefLike {
  doc(id: string): FirestoreDocRefLike;
  get?(): Promise<FirestoreQuerySnapshotLike>;
}

export interface FirestoreTransactionLike {
  get(docRef: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(docRef: FirestoreDocRefLike, data: Record<string, any>): void;
}

export interface FirestoreLike {
  collection(name: string): FirestoreCollectionRefLike;
  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

/**
 * Recursively omits keys with `undefined` values from plain objects and arrays
 * before writing to Firestore, while preserving non-plain objects such as
 * Firestore `FieldValue` sentinels (e.g., `serverTimestamp()`), `Date`, and `Buffer`.
 */
export function stripUndefinedFields<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedFields(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = stripUndefinedFields(v);
    }
  }
  return out as T;
}

export interface FirestoreTranscriptStagingAdapterOptions {
  jobsCollectionName?: string;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  stagedAttemptsSubcollectionName?: string;
  chunksSubcollectionName?: string;
  transcriptVersionsSubcollectionName?: string;
  nowProvider?: () => number;
  serverTimestampProvider?: () => unknown;
}

export function buildStagedAttemptKey(identity: StagingAttemptIdentity): string {
  return `${identity.recordingId}_att_${identity.transcriptionAttemptId}_gen_${identity.leaseGeneration}`;
}

export function createFirestoreTranscriptStagingAdapter(
  db: FirestoreLike,
  options?: FirestoreTranscriptStagingAdapterOptions
): TranscriptStagingPersistenceAdapter {
  const jobsColl = options?.jobsCollectionName ?? 'ingestionJobs';
  const recordingsColl = options?.recordingsCollectionName ?? 'recordings';
  const purgeGuardsColl = options?.purgeGuardsCollectionName ?? RECORDING_PURGE_GUARDS_COLLECTION;
  const stagedAttemptsSub = options?.stagedAttemptsSubcollectionName ?? 'stagedAttempts';
  const chunksSub = options?.chunksSubcollectionName ?? 'chunks';
  const versionsSub = options?.transcriptVersionsSubcollectionName ?? 'transcriptVersions';
  const nowProvider = options?.nowProvider ?? (() => Date.now());
  const getServerTimestamp = options?.serverTimestampProvider;

  function getJobDocRef(jobId: string): FirestoreDocRefLike {
    return db.collection(jobsColl).doc(jobId);
  }

  function getRecordingDocRef(recordingId: string): FirestoreDocRefLike {
    return db.collection(recordingsColl).doc(recordingId);
  }

  function getPurgeGuardDocRef(recordingId: string): FirestoreDocRefLike {
    return db.collection(purgeGuardsColl).doc(recordingId);
  }

  function getStagedAttemptDocRef(identity: StagingAttemptIdentity): FirestoreDocRefLike {
    const attemptId = buildStagedAttemptKey(identity);
    const recRef = getRecordingDocRef(identity.recordingId);
    if (typeof recRef.collection === 'function') {
      return recRef.collection(stagedAttemptsSub).doc(attemptId);
    }
    // Path fallback for direct collection addressing
    return db.collection(`${recordingsColl}/${identity.recordingId}/${stagedAttemptsSub}`).doc(attemptId);
  }

  function getStagedChunkDocRef(identity: StagingAttemptIdentity, stagedChunkId: string): FirestoreDocRefLike {
    const attemptDoc = getStagedAttemptDocRef(identity);
    if (typeof attemptDoc.collection === 'function') {
      return attemptDoc.collection(chunksSub).doc(stagedChunkId);
    }
    const attemptId = buildStagedAttemptKey(identity);
    return db.collection(`${recordingsColl}/${identity.recordingId}/${stagedAttemptsSub}/${attemptId}/${chunksSub}`).doc(stagedChunkId);
  }

  function getVersionMetaDocRef(recordingId: string, version: number): FirestoreDocRefLike {
    const recRef = getRecordingDocRef(recordingId);
    if (typeof recRef.collection === 'function') {
      return recRef.collection(versionsSub).doc(String(version));
    }
    return db.collection(`${recordingsColl}/${recordingId}/${versionsSub}`).doc(String(version));
  }

  function getPublishedChunkDocRef(recordingId: string, version: number, chunkIndex: number): FirestoreDocRefLike {
    const versionRef = getVersionMetaDocRef(recordingId, version);
    if (typeof versionRef.collection === 'function') {
      return versionRef.collection(chunksSub).doc(String(chunkIndex));
    }
    return db.collection(`${recordingsColl}/${recordingId}/${versionsSub}/${version}/${chunksSub}`).doc(String(chunkIndex));
  }

  const assertActiveJobLeaseForStaging = (
    job: IngestionJob,
    leaseOwner: string,
    leaseGeneration: number,
    nowMs: number,
    nowIso: string,
    action: string
  ): void => {
    if (job.status !== 'leased' && job.status !== 'processing') {
      throw new TranscriptStagingError(
        'STALE_WORKER_LEASE',
        `Cannot ${action}: job is in status "${job.status}", expected leased/processing.`
      );
    }
    if (job.leaseOwner !== leaseOwner) {
      throw new TranscriptStagingError(
        'STALE_WORKER_LEASE',
        `Cannot ${action}: worker "${leaseOwner}" is not current lease owner (current="${job.leaseOwner}").`
      );
    }
    if (job.leaseGeneration !== leaseGeneration) {
      throw new TranscriptStagingError(
        'STALE_WORKER_LEASE',
        `Cannot ${action}: worker lease generation ${leaseGeneration} is fenced out (current generation=${job.leaseGeneration}).`
      );
    }
    if (isIngestionLeaseExpired(job, nowMs)) {
      throw new TranscriptStagingError(
        'LEASE_EXPIRED',
        `Cannot ${action}: lease expired or missing/invalid (${String(job.leaseExpiresAt ?? null)}) at now=${nowIso}.`
      );
    }
  };

  return {
    async validateWorkerLease(
      jobId: string,
      leaseOwner: string,
      leaseGeneration: number
    ): Promise<boolean> {
      const nowMs = nowProvider();
      const jobRef = getJobDocRef(jobId);
      const isLeaseValid = (job: IngestionJob): boolean => {
        if (job.status !== 'leased' && job.status !== 'processing') return false;
        if (job.leaseOwner !== leaseOwner) return false;
        if (job.leaseGeneration !== leaseGeneration) return false;
        if (isIngestionLeaseExpired(job, nowMs)) return false;
        return true;
      };

      if (typeof jobRef.get !== 'function') {
        // Run inside transaction if standalone get is unsupported
        return db.runTransaction(async (tx) => {
          const snap = await tx.get(jobRef);
          if (!snap.exists) return false;
          return isLeaseValid(snap.data() as IngestionJob);
        });
      }

      const snap = await jobRef.get();
      if (!snap.exists) return false;
      return isLeaseValid(snap.data() as IngestionJob);
    },

    async initStagingAttempt(
      identity: StagingAttemptIdentity,
      metadata: {
        expectedChunkCount: number;
        totalSegments: number;
        totalBytes: number;
        sourceLanguage?: string;
        storageMode: TranscriptStorageMode;
        inlineTranscript?: any[];
        manifest?: StagingManifest;
      }
    ): Promise<StagingAttemptRecord> {
      if (
        typeof identity.jobId !== 'string' ||
        identity.jobId.length === 0 ||
        identity.jobId !== identity.jobId.trim()
      ) {
        throw new TranscriptStagingError(
          'INVALID_STAGING_IDENTITY',
          'Cannot initialize staging attempt: canonical non-empty jobId without leading/trailing whitespace is required.'
        );
      }

      const attemptRef = getStagedAttemptDocRef(identity);
      const jobRef = getJobDocRef(identity.jobId);
      const recRef = getRecordingDocRef(identity.recordingId);
      const guardRef = getPurgeGuardDocRef(identity.recordingId);
      const nowMs = nowProvider();
      const nowIso = new Date(nowMs).toISOString();

      return db.runTransaction(async (tx) => {
        const [snap, jobSnap, recSnap, guardSnap] = await Promise.all([
          tx.get(attemptRef),
          tx.get(jobRef),
          tx.get(recRef),
          tx.get(guardRef),
        ]);

        const guardData = guardSnap && guardSnap.exists ? (guardSnap.data() as RecordingPurgeGuardRecord) : null;
        const recData = recSnap && recSnap.exists ? (recSnap.data() as AudioToTextRecord) : null;
        const jobData = jobSnap && jobSnap.exists ? (jobSnap.data() as IngestionJob) : null;

        assertPurgeGuardAllowsWrite(
          guardData,
          identity.recordingId,
          jobData?.recordingLifecycleId ?? recData?.lifecycleId
        );
        if (recData && isRecordingPurgeFrozenState(recData.purgeState)) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Cannot initialize staging attempt: recording "${identity.recordingId}" is frozen (purgeState="${recData.purgeState}").`
          );
        }

        if (snap.exists) {
          const existing = snap.data() as StagingAttemptRecord;
          // Step 1: Compare all six identity fields
          if (!stagingIdentitiesEqual(existing.identity, identity)) {
            throw new TranscriptStagingError(
              'ATTEMPT_IDENTITY_CONFLICT',
              `Conflicting attempt identity for attempt ${identity.transcriptionAttemptId}: stored identity does not match requested identity.`
            );
          }
          // Step 2: Verify if existing attempt has matching or conflicting manifest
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
          return existing;
        }

        // New staging attempt: verify current job lease and recording alignment inside the same transaction
        if (!jobSnap.exists || !jobData) {
          throw new TranscriptStagingError('JOB_NOT_FOUND', `Job ${identity.jobId} not found.`);
        }
        const job = jobData;
        if (job.recordingId !== identity.recordingId) {
          throw new TranscriptStagingError(
            'INVALID_STAGING_IDENTITY',
            `Cannot initialize staging attempt: job recordingId "${job.recordingId}" does not match identity recordingId "${identity.recordingId}".`
          );
        }
        if (recData && isValidLifecycleId(recData.lifecycleId)) {
          if (!isValidLifecycleId(job.recordingLifecycleId)) {
            throw new RecordingLifecycleError(
              'MISSING_LIFECYCLE_ID',
              `Cannot initialize staging attempt: job "${job.jobId}" is missing recordingLifecycleId.`
            );
          }
          if (job.recordingLifecycleId !== recData.lifecycleId) {
            throw new RecordingLifecycleError(
              'LIFECYCLE_MISMATCH',
              `Cannot initialize staging attempt: job lifecycle "${job.recordingLifecycleId}" does not match recording lifecycle "${recData.lifecycleId}".`
            );
          }
        } else if (job.recordingLifecycleId && !recData) {
          throw new RecordingLifecycleError(
            'RECORDING_NOT_FOUND',
            `Cannot initialize staging attempt: recording "${identity.recordingId}" not found.`
          );
        }
        assertActiveJobLeaseForStaging(
          job,
          identity.leaseOwner,
          identity.leaseGeneration,
          nowMs,
          nowIso,
          'initialize staging attempt'
        );

        const resolvedLifecycleId = recData?.lifecycleId ?? job.recordingLifecycleId;
        const newRecord: StagingAttemptRecord = stripUndefinedFields({
          identity,
          ...(resolvedLifecycleId ? { recordingLifecycleId: resolvedLifecycleId } : {}),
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
        });

        const payload: Record<string, any> = stripUndefinedFields({
          ...newRecord,
          ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
        });
        tx.set(attemptRef, payload);
        return newRecord;
      });
    },

    async getStagingAttempt(identity: StagingAttemptIdentity): Promise<StagingAttemptRecord | null> {
      const attemptRef = getStagedAttemptDocRef(identity);
      let record: StagingAttemptRecord | null = null;
      if (typeof attemptRef.get === 'function') {
        const snap = await attemptRef.get();
        record = snap.exists ? (snap.data() as StagingAttemptRecord) : null;
      } else {
        record = await db.runTransaction(async (tx) => {
          const snap = await tx.get(attemptRef);
          return snap.exists ? (snap.data() as StagingAttemptRecord) : null;
        });
      }
      if (!record) return null;
      if (!stagingIdentitiesEqual(record.identity, identity)) {
        return null;
      }
      return record;
    },

    async writeStagedChunkBatch(
      identity: StagingAttemptIdentity,
      chunks: StagedTranscriptChunkDocument[],
      now?: Date | string | number
    ): Promise<void> {
      // ============================================================================
      // 1. UPFRONT TRANSACTION REQUEST-SIZE ESTIMATION (BEFORE DB OPERATIONS)
      // ============================================================================
      const upfrontEstimate = estimateTransactionRequestBytes(chunks, null, {
        recordingId: identity.recordingId,
        hasServerTimestamp: Boolean(getServerTimestamp),
      });

      if (!upfrontEstimate.isWithinBudget) {
        throw new TranscriptStagingError(
          'INVALID_STAGING_BATCH_SIZE',
          `Cannot write batch: estimated transaction request size of ${upfrontEstimate.estimatedBytes} bytes exceeds application payload budget of ${MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES} bytes (8 MiB budget providing headroom below Firestore's 10 MiB limit). Chunk payload: ${upfrontEstimate.chunkPayloadBytes} bytes, overhead: ${upfrontEstimate.pathOverheadBytes + upfrontEstimate.framingOverheadBytes} bytes.`
        );
      }

      const nowMs = now ? new Date(now).getTime() : nowProvider();
      const nowIso = new Date(nowMs).toISOString();

      const jobRef = getJobDocRef(identity.jobId);
      const attemptRef = getStagedAttemptDocRef(identity);
      const recRef = getRecordingDocRef(identity.recordingId);
      const guardRef = getPurgeGuardDocRef(identity.recordingId);

      await db.runTransaction(async (tx) => {
        // ============================================================================
        // 1. ALL TRANSACTION READS FIRST (FIRESTORE TRANSACTION RULE)
        // ============================================================================
        const [jobSnap, attemptSnap, recSnap, guardSnap] = await Promise.all([
          tx.get(jobRef),
          tx.get(attemptRef),
          tx.get(recRef),
          tx.get(guardRef),
        ]);
        if (!jobSnap.exists) {
          throw new TranscriptStagingError('JOB_NOT_FOUND', `Job ${identity.jobId} not found.`);
        }
        const job = jobSnap.data() as IngestionJob;
        const guardData = guardSnap && guardSnap.exists ? (guardSnap.data() as RecordingPurgeGuardRecord) : null;
        const recData = recSnap && recSnap.exists ? (recSnap.data() as AudioToTextRecord) : null;
        assertPurgeGuardAllowsWrite(
          guardData,
          identity.recordingId,
          job.recordingLifecycleId ?? recData?.lifecycleId
        );
        if (recData && isRecordingPurgeFrozenState(recData.purgeState)) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Cannot write staged chunks: recording "${identity.recordingId}" is frozen (purgeState="${recData.purgeState}").`
          );
        }

        // Atomically enforce worker lease status, ownership, generation, and expiry
        assertActiveJobLeaseForStaging(
          job,
          identity.leaseOwner,
          identity.leaseGeneration,
          nowMs,
          nowIso,
          'write chunks'
        );

        if (!attemptSnap.exists) {
          throw new TranscriptStagingError(
            'ATTEMPT_NOT_FOUND',
            `Staging attempt ${identity.transcriptionAttemptId} not found.`
          );
        }
        const attempt = attemptSnap.data() as StagingAttemptRecord;
        if (recData && isValidLifecycleId(recData.lifecycleId)) {
          const attemptLifecycle = attempt.recordingLifecycleId ?? job.recordingLifecycleId;
          if (!isValidLifecycleId(attemptLifecycle)) {
            throw new RecordingLifecycleError(
              'MISSING_LIFECYCLE_ID',
              `Cannot write staged chunks: staging attempt/job is missing recordingLifecycleId.`
            );
          }
          if (attemptLifecycle !== recData.lifecycleId) {
            throw new RecordingLifecycleError(
              'LIFECYCLE_MISMATCH',
              `Cannot write staged chunks: lifecycle "${attemptLifecycle}" does not match recording lifecycle "${recData.lifecycleId}".`
            );
          }
        }
        if (!stagingIdentitiesEqual(attempt.identity, identity)) {
          throw new TranscriptStagingError(
            'ATTEMPT_IDENTITY_CONFLICT',
            `Conflicting attempt identity for attempt ${identity.transcriptionAttemptId}: stored identity does not match requested identity.`
          );
        }

        // ============================================================================
        // 2. CONSTRUCT INTENDED UPDATED ATTEMPT PAYLOAD & ESTIMATE ACTUAL WRITE PAYLOAD
        // ============================================================================
        // Construct representation of the updated attempt payload without mutating fetched record
        const updatedAttemptRecord: StagingAttemptRecord = stripUndefinedFields({
          ...attempt,
          persistedChunkCount: attempt.persistedChunkCount + chunks.length,
          updatedAt: nowIso,
        });
        const updatedAttemptPayload: Record<string, any> = stripUndefinedFields({
          ...updatedAttemptRecord,
          ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
        });

        const cleanedChunks = chunks.map((c) => stripUndefinedFields(c));
        const fullEstimate = estimateTransactionRequestBytes(cleanedChunks, updatedAttemptPayload, {
          recordingId: identity.recordingId,
          hasServerTimestamp: Boolean(getServerTimestamp),
        });

        if (!fullEstimate.isWithinBudget) {
          throw new TranscriptStagingError(
            'INVALID_STAGING_BATCH_SIZE',
            `Cannot write batch: estimated transaction request size of ${fullEstimate.estimatedBytes} bytes (including updated attempt payload of ${fullEstimate.attemptRecordBytes} bytes) exceeds application payload budget of ${MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES} bytes (8 MiB budget providing headroom below Firestore's 10 MiB limit).`
          );
        }

        // ============================================================================
        // 3. TRANSACTION WRITES AFTER ALL READS AND CHECKS
        // ============================================================================
        for (const chunk of cleanedChunks) {
          const chunkRef = getStagedChunkDocRef(identity, chunk.stagedChunkId);
          const chunkPayload: Record<string, any> = stripUndefinedFields({
            ...chunk,
            ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
          });
          tx.set(chunkRef, chunkPayload);
        }

        // Submit the exact intended updated attempt payload that was evaluated by the estimator
        tx.set(attemptRef, updatedAttemptPayload);
      });
    },

    async readStagedChunks(identity: StagingAttemptIdentity): Promise<StagedTranscriptChunkDocument[]> {
      const attemptDoc = getStagedAttemptDocRef(identity);

      // 1. Retrieve the corresponding staging attempt document
      let attemptSnap: FirestoreDocSnapshotLike;
      if (typeof attemptDoc.get === 'function') {
        attemptSnap = await attemptDoc.get();
      } else {
        attemptSnap = await db.runTransaction(async (tx) => {
          return tx.get(attemptDoc);
        });
      }

      // 2. If it does not exist, return the existing appropriate missing-attempt behavior. Do not create anything.
      if (!attemptSnap.exists) {
        return [];
      }

      // 3. Compare its stored identity with the requested identity using stagingIdentitiesEqual().
      const attempt = attemptSnap.data() as StagingAttemptRecord;
      if (!stagingIdentitiesEqual(attempt.identity, identity)) {
        // 4. Reject mismatches with ATTEMPT_IDENTITY_CONFLICT.
        throw new TranscriptStagingError(
          'ATTEMPT_IDENTITY_CONFLICT',
          `Conflicting attempt identity for attempt ${identity.transcriptionAttemptId}: stored identity does not match requested identity.`
        );
      }

      // 5. Only after successful identity validation, retrieve and return the staged chunks.
      let querySnap: FirestoreQuerySnapshotLike;

      if (typeof attemptDoc.collection === 'function' && typeof attemptDoc.collection(chunksSub).get === 'function') {
        querySnap = await attemptDoc.collection(chunksSub).get!();
      } else {
        const path = `${recordingsColl}/${identity.recordingId}/${stagedAttemptsSub}/${buildStagedAttemptKey(identity)}/${chunksSub}`;
        querySnap = await db.collection(path).get!();
      }

      const results: StagedTranscriptChunkDocument[] = [];
      for (const d of querySnap.docs) {
        const chunk = d.data() as StagedTranscriptChunkDocument;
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

    async verifyStagedAttempt(
      identity: StagingAttemptIdentity,
      expected?: {
        expectedChunkCount: number;
        totalSegments: number;
        totalBytes: number;
      }
    ): Promise<StagingVerificationResult> {
      return verifyStagedTranscript({
        identity,
        adapter: this,
        expectedChunkCount: expected?.expectedChunkCount,
        totalSegments: expected?.totalSegments,
        totalBytes: expected?.totalBytes,
      });
    },

    async getPublishedVersionMetadata(
      recordingId: string,
      version: number
    ): Promise<TranscriptVersionMetadata | null> {
      const metaRef = getVersionMetaDocRef(recordingId, version);
      if (typeof metaRef.get === 'function') {
        const snap = await metaRef.get();
        return snap.exists ? (snap.data() as TranscriptVersionMetadata) : null;
      }
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(metaRef);
        return snap.exists ? (snap.data() as TranscriptVersionMetadata) : null;
      });
    },

    async getPublishedChunk(
      recordingId: string,
      version: number,
      chunkIndex: number
    ): Promise<TranscriptChunkDocument | null> {
      const versionMeta = await this.getPublishedVersionMetadata(recordingId, version);
      if (versionMeta && versionMeta.published === true) {
        const attemptKey =
          versionMeta.stagedAttemptKey ||
          (versionMeta.transcriptionAttemptId && versionMeta.leaseGeneration !== undefined
            ? `${recordingId}_att_${versionMeta.transcriptionAttemptId}_gen_${versionMeta.leaseGeneration}`
            : null);

        if (attemptKey && versionMeta.transcriptionAttemptId && versionMeta.leaseGeneration !== undefined) {
          const stagedChunkId = `${recordingId}_att_${versionMeta.transcriptionAttemptId}_gen_${versionMeta.leaseGeneration}_v${version}_chk_${chunkIndex}`;
          const identity: StagingAttemptIdentity = {
            recordingId,
            jobId: versionMeta.jobId ?? '',
            leaseOwner: versionMeta.createdBy ?? '',
            leaseGeneration: versionMeta.leaseGeneration,
            transcriptionAttemptId: versionMeta.transcriptionAttemptId,
            transcriptVersion: version,
          };
          const chunkRef = getStagedChunkDocRef(identity, stagedChunkId);
          if (typeof chunkRef.get === 'function') {
            const snap = await chunkRef.get();
            if (snap.exists) {
              const chunk = snap.data() as TranscriptChunkDocument;
              if (chunk.recordingId === recordingId && chunk.version === version && chunk.chunkIndex === chunkIndex) {
                return chunk;
              }
            }
          } else {
            const chunk = await db.runTransaction(async (tx) => {
              const snap = await tx.get(chunkRef);
              return snap.exists ? (snap.data() as TranscriptChunkDocument) : null;
            });
            if (chunk && chunk.recordingId === recordingId && chunk.version === version && chunk.chunkIndex === chunkIndex) {
              return chunk;
            }
          }
        }
      }

      // Direct chunks subcollection fallback (backward compatibility)
      const chunkRef = getPublishedChunkDocRef(recordingId, version, chunkIndex);
      if (typeof chunkRef.get === 'function') {
        const snap = await chunkRef.get();
        return snap.exists ? (snap.data() as TranscriptChunkDocument) : null;
      }
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(chunkRef);
        return snap.exists ? (snap.data() as TranscriptChunkDocument) : null;
      });
    },

    async publishTranscriptVersion(
      params: PublishTranscriptVersionParams
    ): Promise<PublishTranscriptVersionResult> {
      const { identity, userId, sourceLanguage, contentHash, targetLanguageStrategy, abortSignal } = params;
      const nowMs = params.now ? new Date(params.now).getTime() : nowProvider();
      const nowIso = new Date(nowMs).toISOString();

      if (abortSignal?.aborted) {
        throw new TranscriptStagingError(
          'STALE_WORKER_LEASE',
          `Cannot publish: worker "${identity.leaseOwner}" was cancelled before publication transaction.`
        );
      }

      const jobRef = getJobDocRef(identity.jobId);
      const recRef = getRecordingDocRef(identity.recordingId);
      const guardRef = getPurgeGuardDocRef(identity.recordingId);
      const attemptRef = getStagedAttemptDocRef(identity);
      const versionMetaRef = getVersionMetaDocRef(identity.recordingId, identity.transcriptVersion);

      return db.runTransaction(async (tx) => {
        // ============================================================================
        // 1. ALL TRANSACTION READS FIRST (FIRESTORE TRANSACTION RULE)
        // ============================================================================
        const [jobSnap, recSnap, guardSnap, attemptSnap, versionMetaSnap] = await Promise.all([
          tx.get(jobRef),
          tx.get(recRef),
          tx.get(guardRef),
          tx.get(attemptRef),
          tx.get(versionMetaRef),
        ]);

        if (!jobSnap.exists) {
          throw new TranscriptStagingError('JOB_NOT_FOUND', `Job ${identity.jobId} not found.`);
        }
        const job = jobSnap.data() as IngestionJob;

        const guardData = guardSnap && guardSnap.exists ? (guardSnap.data() as RecordingPurgeGuardRecord) : null;
        const rec = recSnap && recSnap.exists ? (recSnap.data() as AudioToTextRecord) : null;

        assertPurgeGuardAllowsWrite(
          guardData,
          identity.recordingId,
          params.expectedLifecycleId ?? job.recordingLifecycleId ?? rec?.lifecycleId
        );

        assertActiveJobLeaseForStaging(
          job,
          identity.leaseOwner,
          identity.leaseGeneration,
          nowMs,
          nowIso,
          'publish'
        );

        if (!recSnap.exists || !rec) {
          throw new TranscriptStagingError(
            'RECORDING_NOT_FOUND',
            `Recording ${identity.recordingId} not found.`
          );
        }
        if (isRecordingPurgeFrozenState(rec.purgeState)) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Cannot publish transcript version: recording "${identity.recordingId}" is frozen (purgeState="${rec.purgeState}").`
          );
        }

        if (!attemptSnap.exists) {
          throw new TranscriptStagingError(
            'ATTEMPT_NOT_FOUND',
            `Staging attempt ${identity.transcriptionAttemptId} not found.`
          );
        }
        const attempt = attemptSnap.data() as StagingAttemptRecord;
        if (!stagingIdentitiesEqual(attempt.identity, identity)) {
          throw new TranscriptStagingError(
            'ATTEMPT_IDENTITY_CONFLICT',
            `Conflicting attempt identity for attempt ${identity.transcriptionAttemptId}: stored identity does not match requested identity.`
          );
        }

        const expectedLifecycle =
          params.expectedLifecycleId ?? attempt.recordingLifecycleId ?? job.recordingLifecycleId;
        if (isValidLifecycleId(rec.lifecycleId) || expectedLifecycle !== undefined) {
          if (!isValidLifecycleId(rec.lifecycleId)) {
            throw new RecordingLifecycleError(
              'MISSING_LIFECYCLE_ID',
              `Cannot publish transcript version: recording "${identity.recordingId}" is missing authoritative lifecycleId.`
            );
          }
          if (!isValidLifecycleId(expectedLifecycle)) {
            throw new RecordingLifecycleError(
              'MISSING_LIFECYCLE_ID',
              `Cannot publish transcript version: job/attempt for "${identity.recordingId}" is missing recordingLifecycleId.`
            );
          }
          if (rec.lifecycleId !== expectedLifecycle.trim()) {
            throw new RecordingLifecycleError(
              'LIFECYCLE_MISMATCH',
              `Cannot publish transcript version: expected lifecycle "${expectedLifecycle}" does not match recording lifecycle "${rec.lifecycleId}".`
            );
          }
          if (job.recordingLifecycleId && job.recordingLifecycleId !== rec.lifecycleId) {
            throw new RecordingLifecycleError(
              'LIFECYCLE_MISMATCH',
              `Cannot publish transcript version: job lifecycle "${job.recordingLifecycleId}" does not match recording lifecycle "${rec.lifecycleId}".`
            );
          }
          if (attempt.recordingLifecycleId && attempt.recordingLifecycleId !== rec.lifecycleId) {
            throw new RecordingLifecycleError(
              'LIFECYCLE_MISMATCH',
              `Cannot publish transcript version: attempt lifecycle "${attempt.recordingLifecycleId}" does not match recording lifecycle "${rec.lifecycleId}".`
            );
          }
        }

        const existingVersionMeta = versionMetaSnap.exists
          ? (versionMetaSnap.data() as TranscriptVersionMetadata)
          : null;

        // Idempotency & downgrade protection check:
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
            stagingIdentitiesEqual(attempt.identity, identity) &&
            existingVersionMeta !== null &&
            existingVersionMeta.transcriptionAttemptId === identity.transcriptionAttemptId &&
            existingVersionMeta.leaseGeneration === identity.leaseGeneration;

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

        // Narrow race check immediately before queuing writes.
        // Note: a local AbortController cannot atomically cancel a Firestore commit already
        // submitted to the remote service; single-winner + Step 1B recovery handle commit-RPC races.
        if (abortSignal?.aborted) {
          throw new TranscriptStagingError(
            'STALE_WORKER_LEASE',
            `Cannot publish: worker "${identity.leaseOwner}" was cancelled before publication writes.`
          );
        }

        // ============================================================================
        // 2. TRANSACTION WRITES SECOND (BOUNDED METADATA DOCUMENTS ONLY)
        // ============================================================================
        // Doc 1: TranscriptVersionMetadata with explicit attempt provenance and logical job identification
        const attemptKey = buildStagedAttemptKey(identity);
        const versionMeta: TranscriptVersionMetadata = {
          version: identity.transcriptVersion,
          recordingId: identity.recordingId,
          ...(isValidLifecycleId(rec.lifecycleId) ? { recordingLifecycleId: rec.lifecycleId } : {}),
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
          contentHash,
          targetLanguageStrategy,
          published: true,
          stagedAttemptKey: attemptKey,
          chunkSource: 'staged_attempt',
          chunkPathPattern: `${recordingsColl}/${identity.recordingId}/${stagedAttemptsSub}/${attemptKey}/${chunksSub}/{chunkId}`,
        };
        tx.set(
          versionMetaRef,
          stripUndefinedFields({
            ...versionMeta,
            ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
          })
        );

        // Doc 2: Update Recording document activeTranscriptVersion pointer
        // Invalidate any previous-version keyword intelligence immediately upon new transcript publication.
        const updatedRec: AudioToTextRecord = {
          ...rec,
          activeTranscriptVersion: identity.transcriptVersion,
          transcriptStorageMode: attempt.storageMode,
          keywordAnalysisStatus: 'pending',
          ...(attempt.storageMode === 'dual_v1_v2' && attempt.inlineTranscript
            ? { transcript: attempt.inlineTranscript }
            : {}),
        };
        delete (updatedRec as any).keywordIntelligence;
        delete (updatedRec as any).keywordAnalysis;
        (updatedRec as any).updatedAt = nowIso;
        (updatedRec as any).lastPublishedAttemptId = identity.transcriptionAttemptId;
        (updatedRec as any).lastPublishedLeaseGeneration = identity.leaseGeneration;
        tx.set(
          recRef,
          stripUndefinedFields({
            ...updatedRec,
            ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
          })
        );

        // Doc 3: Mark staging attempt as published
        attempt.status = 'published';
        attempt.publishedAt = nowIso;
        attempt.updatedAt = nowIso;
        tx.set(
          attemptRef,
          stripUndefinedFields({
            ...attempt,
            ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
          })
        );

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
      });
    },

    async abandonStagingAttempt(identity: StagingAttemptIdentity, reason: string): Promise<void> {
      const attemptRef = getStagedAttemptDocRef(identity);
      const nowIso = new Date(nowProvider()).toISOString();

      await db.runTransaction(async (tx) => {
        const snap = await tx.get(attemptRef);
        if (!snap.exists) return;
        const attempt = snap.data() as StagingAttemptRecord;
        if (!stagingIdentitiesEqual(attempt.identity, identity)) {
          throw new TranscriptStagingError(
            'ATTEMPT_IDENTITY_CONFLICT',
            `Conflicting attempt identity for attempt ${identity.transcriptionAttemptId}: stored identity does not match requested identity.`
          );
        }
        attempt.status = 'abandoned';
        attempt.abandonReason = reason;
        attempt.updatedAt = nowIso;
        tx.set(
          attemptRef,
          stripUndefinedFields({
            ...attempt,
            ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
          })
        );
      });
    },
  };
}

