import type {
  AudioToTextRecord,
  IngestionJob,
  IngestionJobStatus,
  RecordingPurgeGuardRecord,
  TranscriptVersionMetadata,
} from '../types';
import type { StagingAttemptRecord } from './transcriptStagingService';
import { stripUndefinedFields } from './transcriptStagingFirestoreAdapter';
import {
  buildIngestionJobId,
  IngestionJobError,
  type IngestionJobPersistenceAdapter,
  type IngestionJobTransactionContext,
} from './ingestionJobService';
import { createFirestoreMonitoredSourcePersistenceAdapter } from './monitoredSourceFirestoreAdapter';
import type { MonitoredDiscoveryCompletionPersistence } from './transcriptPublicationGate';
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
  resolveRecordingLifecycleForWrite,
} from './recordingLifecycleService';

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

export interface FirestoreCollectionRefLike {
  doc(id: string): FirestoreDocRefLike;
}

export interface FirestoreTransactionLike {
  get(docRef: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(
    docRef: FirestoreDocRefLike,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ): void;
}

export interface FirestoreLike {
  collection(name: string): FirestoreCollectionRefLike;
  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

export interface FirestoreIngestionJobAdapterOptions {
  collectionName?: string;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  transcriptVersionsSubcollectionName?: string;
  stagedAttemptsSubcollectionName?: string;
  serverTimestampProvider?: () => unknown;
  monitoredDiscoveryPersistence?: MonitoredDiscoveryCompletionPersistence;
}

export function createFirestoreIngestionJobPersistenceAdapter(
  db: FirestoreLike,
  options?: FirestoreIngestionJobAdapterOptions
): IngestionJobPersistenceAdapter {
  const collectionName = options?.collectionName ?? 'ingestionJobs';
  const recordingsCollectionName = options?.recordingsCollectionName ?? 'recordings';
  const purgeGuardsCollectionName =
    options?.purgeGuardsCollectionName ?? RECORDING_PURGE_GUARDS_COLLECTION;
  const transcriptVersionsSubcollectionName =
    options?.transcriptVersionsSubcollectionName ?? 'transcriptVersions';
  const stagedAttemptsSubcollectionName =
    options?.stagedAttemptsSubcollectionName ?? 'stagedAttempts';
  const getServerTimestamp = options?.serverTimestampProvider;
  const monitoredDiscoveryPersistence =
    options?.monitoredDiscoveryPersistence ??
    createFirestoreMonitoredSourcePersistenceAdapter(db as any, {
      serverTimestampProvider: getServerTimestamp,
    });

  return {
    monitoredDiscoveryPersistence,
    async runTransaction<T>(
      fn: (tx: IngestionJobTransactionContext) => Promise<T>
    ): Promise<T> {
      return db.runTransaction(async (fsTx) => {
        const txReadRecordings = new Map<string, AudioToTextRecord | null>();
        const txReadGuards = new Map<string, RecordingPurgeGuardRecord | null>();
        const txContext: IngestionJobTransactionContext = {
          async getJob(jobId: string): Promise<IngestionJob | null> {
            const docRef = db.collection(collectionName).doc(jobId);
            const snap = await fsTx.get(docRef);
            if (!snap.exists) {
              return null;
            }
            return snap.data() as IngestionJob;
          },

          async saveJob(job: IngestionJob): Promise<void> {
            // Enforce deterministic tenant-scoped job identity so tenant & jobId cannot diverge
            const expectedJobId = buildIngestionJobId({
              organizationId: job.organizationId,
              userId: job.userId,
              recordingId: job.recordingId,
              jobType: job.jobType,
            });
            if (job.jobId !== expectedJobId) {
              throw new IngestionJobError(
                'TENANT_MISMATCH',
                `IngestionJob jobId "${job.jobId}" does not match expected tenant-scoped identity.`
              );
            }

            const docRef = db.collection(collectionName).doc(job.jobId);
            const payload: Record<string, any> = stripUndefinedFields({
              ...job,
              ...(getServerTimestamp
                ? {
                    serverUpdatedAt: getServerTimestamp(),
                    ...(job.status === 'completed'
                      ? { serverCompletedAt: getServerTimestamp() }
                      : {}),
                  }
                : {}),
            });
            fsTx.set(docRef, payload);
          },

          async getRecording(recordingId: string): Promise<AudioToTextRecord | null> {
            const docRef = db.collection(recordingsCollectionName).doc(recordingId);
            const guardRef = db.collection(purgeGuardsCollectionName).doc(recordingId);
            const [snap, guardSnap] = await Promise.all([
              fsTx.get(docRef),
              txReadGuards.has(recordingId) ? Promise.resolve(null) : fsTx.get(guardRef),
            ]);
            if (guardSnap !== null) {
              txReadGuards.set(
                recordingId,
                guardSnap && guardSnap.exists ? (guardSnap.data() as RecordingPurgeGuardRecord) : null
              );
            }
            if (!snap.exists) {
              txReadRecordings.set(recordingId, null);
              return null;
            }
            const data = snap.data() as AudioToTextRecord;
            txReadRecordings.set(recordingId, data);
            return data;
          },

          async getPurgeGuard(recordingId: string): Promise<RecordingPurgeGuardRecord | null> {
            if (txReadGuards.has(recordingId)) {
              return txReadGuards.get(recordingId) ?? null;
            }
            const docRef = db.collection(purgeGuardsCollectionName).doc(recordingId);
            const snap = await fsTx.get(docRef);
            if (!snap.exists) {
              txReadGuards.set(recordingId, null);
              return null;
            }
            const data = snap.data() as RecordingPurgeGuardRecord;
            txReadGuards.set(recordingId, data);
            return data;
          },

          async saveRecording(recording: AudioToTextRecord): Promise<void> {
            const docRef = db.collection(recordingsCollectionName).doc(recording.id);
            if (!txReadRecordings.has(recording.id)) {
              throw new RecordingLifecycleError(
                'MISSING_TRANSACTION_READ',
                `Cannot save recording "${recording.id}" without a transaction-local getRecording() read first.`
              );
            }
            if (!txReadGuards.has(recording.id)) {
              throw new RecordingLifecycleError(
                'MISSING_TRANSACTION_READ',
                `Cannot save recording "${recording.id}" without a transaction-local getPurgeGuard() read first.`
              );
            }
            const existing = txReadRecordings.get(recording.id);
            const guard = txReadGuards.get(recording.id);
            assertPurgeGuardAllowsWrite(
              guard,
              recording.id,
              recording.lifecycleId ?? existing?.lifecycleId
            );
            if (existing && isRecordingPurgeFrozenState(existing.purgeState)) {
              throw new RecordingLifecycleError(
                'RECORDING_FROZEN',
                `Cannot save recording "${recording.id}": recording purgeState is "${existing.purgeState}".`
              );
            }
            const resolvedLifecycleId = resolveRecordingLifecycleForWrite(existing, recording, {
              allowCreate: true,
            });
            const payload: Record<string, any> = stripUndefinedFields({
              ...recording,
              ...(resolvedLifecycleId !== undefined ? { lifecycleId: resolvedLifecycleId } : {}),
              ...(getServerTimestamp
                ? { serverUpdatedAt: getServerTimestamp() }
                : {}),
            });
            if (resolvedLifecycleId === undefined) {
              delete payload.lifecycleId;
            }
            fsTx.set(docRef, payload);
          },

          async getTranscriptVersionMetadata(
            recordingId: string,
            version: number
          ): Promise<TranscriptVersionMetadata | null> {
            const recRef = db.collection(recordingsCollectionName).doc(recordingId);
            let versionDocRef: FirestoreDocRefLike;
            if (typeof (recRef as any).collection === 'function') {
              versionDocRef = (recRef as any)
                .collection(transcriptVersionsSubcollectionName)
                .doc(String(version));
            } else {
              versionDocRef = db
                .collection(
                  `${recordingsCollectionName}/${recordingId}/${transcriptVersionsSubcollectionName}`
                )
                .doc(String(version));
            }
            const snap = await fsTx.get(versionDocRef);
            if (!snap.exists) {
              return null;
            }
            return snap.data() as TranscriptVersionMetadata;
          },

          async getStagingAttempt(
            recordingId: string,
            stagedAttemptKey: string
          ): Promise<StagingAttemptRecord | null> {
            const recRef = db.collection(recordingsCollectionName).doc(recordingId);
            let attemptDocRef: FirestoreDocRefLike;
            if (typeof (recRef as any).collection === 'function') {
              attemptDocRef = (recRef as any)
                .collection(stagedAttemptsSubcollectionName)
                .doc(stagedAttemptKey);
            } else {
              attemptDocRef = db
                .collection(
                  `${recordingsCollectionName}/${recordingId}/${stagedAttemptsSubcollectionName}`
                )
                .doc(stagedAttemptKey);
            }
            const snap = await fsTx.get(attemptDocRef);
            if (!snap.exists) {
              return null;
            }
            return snap.data() as StagingAttemptRecord;
          },
        };

        return fn(txContext);
      });
    },

    async queryJobsForReconciliation(params: {
      statuses: IngestionJobStatus[];
      limit: number;
      cursor?: string;
    }): Promise<{ jobs: IngestionJob[]; nextCursor?: string }> {
      const safeLimit = Math.max(1, Math.min(100, Math.floor(params.limit || 25)));
      if (!Array.isArray(params.statuses) || params.statuses.length === 0) {
        return { jobs: [] };
      }

      const collRef = db.collection(collectionName) as any;
      if (typeof collRef.where !== 'function') {
        return { jobs: [] };
      }

      let q = collRef.where('status', 'in', params.statuses.slice(0, 10));
      if (typeof q.orderBy === 'function') {
        q = q.orderBy('jobId', 'asc');
      }
      if (params.cursor && typeof q.startAfter === 'function') {
        q = q.startAfter(params.cursor);
      }
      if (typeof q.limit === 'function') {
        q = q.limit(safeLimit);
      }

      const snap = await q.get();
      const docs = Array.isArray(snap?.docs) ? snap.docs : [];
      const jobs: IngestionJob[] = [];
      for (const docSnap of docs) {
        const data = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
        if (data && typeof data.jobId === 'string') {
          jobs.push(data as IngestionJob);
        }
      }

      const nextCursor =
        docs.length === safeLimit && jobs.length > 0 ? jobs[jobs.length - 1].jobId : undefined;
      return { jobs, nextCursor };
    },
  };
}

/**
 * Firestore-backed transactional, lease-fenced continuation cursor store for `reconcileIngestionJobs`.
 * Uses owner, expiry, and monotonic `leaseGeneration` fencing inside `db.runTransaction` so
 * overlapping invocations cannot overwrite each other and crashed invocations recover after expiry.
 */
export function createFirestoreReconcilerCursorStore(
  db: FirestoreLike,
  options?: { collectionName?: string; docId?: string }
): {
  claimCursor(params: {
    ownerId: string;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<{ ownerId: string; leaseGeneration: number; cursor: string | undefined } | null>;
  renewCursorLease(params: {
    ownerId: string;
    leaseGeneration: number;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<boolean>;
  advanceCursor(params: {
    ownerId: string;
    leaseGeneration: number;
    nextCursor: string | undefined;
    nowMs: number;
  }): Promise<boolean>;
} {
  const collectionName = options?.collectionName ?? 'systemState';
  const docId = options?.docId ?? 'ingestionReconcilerCursor';

  return {
    async claimCursor({ ownerId, leaseDurationMs, nowMs }) {
      const docRef = db.collection(collectionName).doc(docId);
      return db.runTransaction(async (fsTx) => {
        const snap = await fsTx.get(docRef);
        const data = snap.exists ? snap.data() ?? {} : {};
        const existingOwner = typeof data.leaseOwner === 'string' ? data.leaseOwner : null;
        const expiresMs =
          typeof data.leaseExpiresAt === 'string' ? Date.parse(data.leaseExpiresAt) : NaN;
        if (existingOwner && Number.isFinite(expiresMs) && nowMs < expiresMs) {
          return null;
        }
        const prevGen =
          typeof data.leaseGeneration === 'number' && Number.isInteger(data.leaseGeneration)
            ? data.leaseGeneration
            : 0;
        const nextGen = prevGen + 1;
        const currentCursor =
          typeof data.cursor === 'string' && data.cursor.length > 0 ? data.cursor : undefined;
        fsTx.set(docRef, {
          cursor: currentCursor ?? null,
          leaseOwner: ownerId,
          leaseGeneration: nextGen,
          leaseExpiresAt: new Date(nowMs + leaseDurationMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
        });
        return {
          ownerId,
          leaseGeneration: nextGen,
          cursor: currentCursor,
        };
      });
    },
    async renewCursorLease({ ownerId, leaseGeneration, leaseDurationMs, nowMs }) {
      const docRef = db.collection(collectionName).doc(docId);
      return db.runTransaction(async (fsTx) => {
        const snap = await fsTx.get(docRef);
        if (!snap.exists) return false;
        const data = snap.data() ?? {};
        if (data.leaseOwner !== ownerId || data.leaseGeneration !== leaseGeneration) {
          return false;
        }
        const expiresMs =
          typeof data.leaseExpiresAt === 'string' ? Date.parse(data.leaseExpiresAt) : NaN;
        // Expired owner cannot renew even if no takeover has occurred
        if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
          return false;
        }
        fsTx.set(docRef, {
          cursor: data.cursor ?? null,
          leaseOwner: ownerId,
          leaseGeneration,
          leaseExpiresAt: new Date(nowMs + leaseDurationMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
        });
        return true;
      });
    },
    async advanceCursor({ ownerId, leaseGeneration, nextCursor, nowMs }) {
      const docRef = db.collection(collectionName).doc(docId);
      return db.runTransaction(async (fsTx) => {
        const snap = await fsTx.get(docRef);
        if (!snap.exists) return false;
        const data = snap.data() ?? {};
        if (data.leaseOwner !== ownerId || data.leaseGeneration !== leaseGeneration) {
          return false;
        }
        const expiresMs =
          typeof data.leaseExpiresAt === 'string' ? Date.parse(data.leaseExpiresAt) : NaN;
        // Expired owner cannot advance cursor even if no takeover has occurred
        if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
          return false;
        }
        fsTx.set(docRef, {
          cursor: nextCursor ?? null,
          leaseOwner: null,
          leaseGeneration,
          leaseExpiresAt: null,
          updatedAt: new Date(nowMs).toISOString(),
        });
        return true;
      });
    },
  };
}

