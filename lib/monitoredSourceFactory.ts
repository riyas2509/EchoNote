/**
 * EchoNote Monitored Source Production Composition Factory
 *
 * Phase 2, Step C.5A.2.2: Server-side composition wiring binding canonical
 * Firestore (db), Cloud Storage (getAdminBucket), upload persistence & authorization,
 * canonical ingestion job persistence, and Cloud Tasks queue dispatch.
 *
 * Guarantees:
 * 1. Unconditionally binds canonical Firestore instance (db) and authoritative GCS bucket.
 * 2. Unconditionally binds canonical persistence adapters (monitoredSource, uploadSession, ingestionJob).
 * 3. Binds production Cloud Tasks queue adapter with fail-safe fallback when Cloud Tasks is not configured.
 * 4. Provides createConfigurableMonitoredSourceBridge for hermetic unit testing with test doubles.
 * 5. Fails closed on invalid or missing resources during production initialization.
 */

import { FieldValue } from 'firebase-admin/firestore';
import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  DurableActiveWriterRecord,
  RecordingPurgeGuardRecord,
  UploadIdempotencyIndexRecord,
  UploadSessionRecord,
} from '../types.js';
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
  resolveRecordingLifecycleForWrite,
} from './recordingLifecycleService.js';
import {
  db as defaultDb,
  getRecordingAdminBucket,
  getAuthoritativeRecordingBucketName,
} from './firebaseAdmin.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type FirestoreLike,
  type MonitoredSourceOutboxPersistenceAdapter,
} from './monitoredSourceFirestoreAdapter.js';
import { completeDiscoveryWithPublicationGate } from './transcriptPublicationGate.js';
import {
  createFirestoreIngestionJobPersistenceAdapter,
} from './ingestionJobFirestoreAdapter.js';
import {
  createProductionCloudTasksQueueAdapter,
} from './cloudTasksClientFactory.js';
import {
  createGcsServerAudioStorageAdapter,
  type GcsBucketLike,
} from './monitoredSourceStorageAdapter.js';
import {
  createMonitoredSourceIngestionBridge,
  type MonitoredSourceIngestionBridge,
  type MonitoredSourcePersistenceAdapter,
  type ServerAudioStorageAdapter,
} from './monitoredSourceService.js';
import {
  createOrEnqueueIngestionJob,
  recordIngestionDispatchOutcome,
  type EnqueueIngestionTaskParams,
  type EnqueueIngestionTaskResult,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from './ingestionJobService.js';
import type {
  UploadAuthorizationAdapter,
  UploadPersistenceAdapter,
  UploadTransactionContext,
} from './uploadSessionService.js';
import {
  isPlatformAdminActor,
  resolveActorOrgId,
  computeAuthoritativeRetentionMetadata,
  type RetentionActorContext,
} from './retentionPolicyService.js';

// ============================================================================
// Firestore Upload Persistence Adapter
// ============================================================================

export interface FirestoreUploadAdapterOptions {
  sessionsCollectionName?: string;
  idempotencyCollectionName?: string;
  dedupCollectionName?: string;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  serverTimestampProvider?: () => unknown;
}

export function createFirestoreUploadPersistenceAdapter(
  db: FirestoreLike,
  options?: FirestoreUploadAdapterOptions
): UploadPersistenceAdapter {
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Upload Persistence]: Valid Firestore instance is required.');
  }

  const sessionsColl = options?.sessionsCollectionName ?? 'uploadSessions';
  const idempotencyColl = options?.idempotencyCollectionName ?? 'uploadIdempotencyIndex';
  const dedupColl = options?.dedupCollectionName ?? 'contentDedupIndex';
  const recordingsColl = options?.recordingsCollectionName ?? 'recordings';
  const purgeGuardsColl = options?.purgeGuardsCollectionName ?? RECORDING_PURGE_GUARDS_COLLECTION;
  const getServerTimestamp = options?.serverTimestampProvider;

  const encodeKey = (key: string): string =>
    Buffer.from((key || '').trim(), 'utf-8').toString('base64url');

  return {
    async runTransaction<T>(
      fn: (tx: UploadTransactionContext) => Promise<T>
    ): Promise<T> {
      return db.runTransaction(async (fsTx: any) => {
        const txReadRecordings = new Map<string, AudioToTextRecord | null>();
        const txReadGuards = new Map<string, RecordingPurgeGuardRecord | null>();
        const txContext: UploadTransactionContext = {
          async getSession(sessionId: string): Promise<UploadSessionRecord | null> {
            const cleanId = (sessionId || '').trim();
            if (!cleanId) return null;
            const docRef = db.collection(sessionsColl).doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) return null;
            return snap.data() as UploadSessionRecord;
          },

          async getIdempotencyIndex(
            actorScopeKey: string,
            idempotencyKey: string
          ): Promise<UploadIdempotencyIndexRecord | null> {
            const raw = `${(actorScopeKey || '').trim()}:${(idempotencyKey || '').trim()}`;
            const idmpDocId = encodeKey(raw);
            const idmpRef = db.collection(idempotencyColl).doc(idmpDocId);
            const idmpSnap = await fsTx.get(idmpRef);
            if (!idmpSnap || !idmpSnap.exists) return null;
            return idmpSnap.data() as UploadIdempotencyIndexRecord;
          },

          async getSessionByIdempotencyKey(
            actorScopeKey: string,
            idempotencyKey: string
          ): Promise<UploadSessionRecord | null> {
            const raw = `${(actorScopeKey || '').trim()}:${(idempotencyKey || '').trim()}`;
            const idmpDocId = encodeKey(raw);
            const idmpRef = db.collection(idempotencyColl).doc(idmpDocId);
            const idmpSnap = await fsTx.get(idmpRef);
            if (!idmpSnap || !idmpSnap.exists) return null;

            const sid = idmpSnap.data()?.sessionId;
            if (!sid || typeof sid !== 'string') return null;

            const sessionRef = db.collection(sessionsColl).doc(sid);
            const sessionSnap = await fsTx.get(sessionRef);
            if (!sessionSnap || !sessionSnap.exists) return null;
            return sessionSnap.data() as UploadSessionRecord;
          },

          async saveSession(session: UploadSessionRecord): Promise<void> {
            if (!session || !session.sessionId) {
              throw new Error('[Upload Persistence]: session must have a sessionId.');
            }
            const sessionRef = db.collection(sessionsColl).doc(session.sessionId);

            // Clean up previous idempotency pointer if session's idempotencyKey is promoted
            try {
              const oldSnap = await fsTx.get(sessionRef);
              if (oldSnap && oldSnap.exists) {
                const old = oldSnap.data() as UploadSessionRecord;
                if (
                  old?.idempotencyKey &&
                  session.idempotencyKey &&
                  old.idempotencyKey !== session.idempotencyKey
                ) {
                  const oldScope = old.organizationId
                    ? `org:${old.organizationId}:${old.userId}`
                    : `user:${old.userId}`;
                  const oldIdmpDocId = encodeKey(`${oldScope}:${old.idempotencyKey}`);
                  if (typeof fsTx.delete === 'function') {
                    fsTx.delete(db.collection(idempotencyColl).doc(oldIdmpDocId));
                  }
                }
              }
            } catch {
              // Ignore old index cleanup errors
            }

            const payload: Record<string, any> = {
              ...session,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };
            fsTx.set(sessionRef, payload, { merge: true });

            // Maintain idempotency index
            if (session.idempotencyKey) {
              const actorScopeKey = session.organizationId
                ? `org:${session.organizationId}:${session.userId}`
                : `user:${session.userId}`;
              const raw = `${actorScopeKey}:${session.idempotencyKey}`;
              const idmpDocId = encodeKey(raw);
              const idmpRef = db.collection(idempotencyColl).doc(idmpDocId);
              fsTx.set(
                idmpRef,
                {
                  sessionId: session.sessionId,
                  actorScopeKey,
                  idempotencyKey: session.idempotencyKey,
                  recordingId: session.recordingId,
                  linkedCanonicalRecordingId: session.linkedCanonicalRecordingId ?? null,
                  ...(getServerTimestamp ? { updatedAt: getServerTimestamp() } : {}),
                },
                { merge: true }
              );
            }
          },

          async getDedupRecord(scopeKey: string): Promise<ContentDedupIndexRecord | null> {
            const cleanKey = (scopeKey || '').trim();
            if (!cleanKey) return null;
            const docId = encodeKey(cleanKey);
            const docRef = db.collection(dedupColl).doc(docId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) return null;
            return snap.data() as ContentDedupIndexRecord;
          },

          async createDedupRecordIfAbsent(
            record: ContentDedupIndexRecord
          ): Promise<{ created: boolean }> {
            if (!record || !record.scopeKey) {
              throw new Error('[Upload Persistence]: Dedup record must have a scopeKey.');
            }
            const docId = encodeKey(record.scopeKey);
            const docRef = db.collection(dedupColl).doc(docId);
            const snap = await fsTx.get(docRef);
            if (snap && snap.exists) {
              return { created: false };
            }
            const payload: Record<string, any> = {
              ...record,
              ...(getServerTimestamp ? { createdAtServer: getServerTimestamp() } : {}),
            };
            fsTx.set(docRef, payload);
            return { created: true };
          },

          async getRecording(recordingId: string): Promise<AudioToTextRecord | null> {
            const cleanId = (recordingId || '').trim();
            if (!cleanId) return null;
            const docRef = db.collection(recordingsColl).doc(cleanId);
            const guardRef = db.collection(purgeGuardsColl).doc(cleanId);
            const [snap, guardSnap] = await Promise.all([
              fsTx.get(docRef),
              txReadGuards.has(cleanId) ? Promise.resolve(null) : fsTx.get(guardRef),
            ]);
            if (guardSnap !== null) {
              txReadGuards.set(
                cleanId,
                guardSnap && guardSnap.exists ? (guardSnap.data() as RecordingPurgeGuardRecord) : null
              );
            }
            if (!snap || !snap.exists) {
              txReadRecordings.set(cleanId, null);
              return null;
            }
            const data = snap.data() as AudioToTextRecord;
            txReadRecordings.set(cleanId, data);
            return data;
          },

          async getPurgeGuard(recordingId: string): Promise<RecordingPurgeGuardRecord | null> {
            const cleanId = (recordingId || '').trim();
            if (!cleanId) return null;
            if (txReadGuards.has(cleanId)) {
              return txReadGuards.get(cleanId) ?? null;
            }
            const docRef = db.collection(purgeGuardsColl).doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              txReadGuards.set(cleanId, null);
              return null;
            }
            const data = snap.data() as RecordingPurgeGuardRecord;
            txReadGuards.set(cleanId, data);
            return data;
          },

          async getActiveWriter(
            recordingId: string,
            writerId: string
          ): Promise<DurableActiveWriterRecord | null> {
            const cleanRecId = (recordingId || '').trim();
            const cleanWriterId = (writerId || '').trim();
            if (!cleanRecId || !cleanWriterId) return null;
            const writerRef = db
              .collection(purgeGuardsColl)
              .doc(cleanRecId)
              .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
              .doc(cleanWriterId);
            const snap = await fsTx.get(writerRef);
            if (!snap || !snap.exists) return null;
            return snap.data() as DurableActiveWriterRecord;
          },

          async saveActiveWriter(writer: DurableActiveWriterRecord): Promise<void> {
            if (!writer || !writer.recordingId || !writer.writerId) {
              throw new Error('[Upload Persistence]: activeWriter must have recordingId and writerId.');
            }
            const writerRef = db
              .collection(purgeGuardsColl)
              .doc(writer.recordingId.trim())
              .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
              .doc(writer.writerId.trim());
            const payload: Record<string, any> = {
              ...writer,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };
            fsTx.set(writerRef, payload);
          },

          async saveRecording(recording: AudioToTextRecord): Promise<void> {
            if (!recording || !recording.id) {
              throw new Error('[Upload Persistence]: Recording must have an id.');
            }
            const docRef = db.collection(recordingsColl).doc(recording.id);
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
            const retentionMeta = computeAuthoritativeRetentionMetadata({
              createdAt: (recording as any).createdAt ?? null,
              date: (recording as any).date ?? null,
              retentionUntil: (recording as any).retentionUntil ?? null,
              legalHold: (recording as any).legalHold ?? false,
              legalHoldReason: (recording as any).legalHoldReason ?? null,
            });
            const payload: Record<string, any> = {
              ...recording,
              ...(resolvedLifecycleId !== undefined ? { lifecycleId: resolvedLifecycleId } : {}),
              retentionUntil: retentionMeta.retentionUntil,
              legalHold: retentionMeta.legalHold,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };
            if (resolvedLifecycleId === undefined) {
              delete payload.lifecycleId;
            }
            for (const key of Object.keys(payload)) {
              if (payload[key] === undefined) {
                delete payload[key];
              }
            }
            fsTx.set(docRef, payload, { merge: true });
          },
        };

        return fn(txContext);
      });
    },
  };
}

// ============================================================================
// Firestore Upload Authorization Adapter
// ============================================================================

export function createFirestoreUploadAuthorizationAdapter(
  db: FirestoreLike
): UploadAuthorizationAdapter {
  return {
    async canAccessProject(
      actor: RetentionActorContext,
      projectId: string,
      organizationId: string | null
    ): Promise<boolean> {
      if (!actor || !actor.uid) return false;
      const cleanProjectId = (projectId || '').trim();
      if (!cleanProjectId) return false;

      // Always verify project existence, organization ownership, and user authorization in Firestore.
      try {
        const snap = await db.collection('projects').doc(cleanProjectId).get?.();
        if (!snap || !snap.exists) return false;
        const data = snap.data() as Record<string, any> | undefined;
        if (!data) return false;

        if (isPlatformAdminActor(actor)) {
          return true;
        }

        const actorOrgId = resolveActorOrgId(actor);
        const projectOrgId =
          typeof data.organizationId === 'string' && data.organizationId.trim().length > 0
            ? data.organizationId.trim()
            : null;

        if (organizationId && projectOrgId !== organizationId) {
          return false;
        }

        if (projectOrgId) {
          if (actorOrgId !== projectOrgId) return false;
          if (data.userId === actor.uid || data.ownerId === actor.uid) return true;

          // Resolve explicit collaborator/member role before organization-wide visibility
          let explicitRole: string | null = null;
          if (data.collaborators && typeof data.collaborators === 'object' && actor.uid in data.collaborators) {
            const entry = data.collaborators[actor.uid];
            explicitRole =
              typeof entry === 'string'
                ? entry.trim().toLowerCase()
                : typeof entry?.role === 'string'
                  ? entry.role.trim().toLowerCase()
                  : 'member';
          }
          if (!explicitRole && Array.isArray(data.members)) {
            const found = data.members.find(
              (m: any) => m === actor.uid || m?.uid === actor.uid || m?.userId === actor.uid
            );
            if (found) {
              explicitRole =
                typeof found === 'object' && typeof found.role === 'string'
                  ? found.role.trim().toLowerCase()
                  : 'member';
            }
          }

          if (explicitRole) {
            if (explicitRole === 'viewer' || explicitRole === 'read_only' || explicitRole === 'readonly') {
              return false;
            }
            return true;
          }

          const hasExplicitMemberList =
            data.restrictedToMembers === true ||
            data.visibility === 'private' ||
            Array.isArray(data.memberIds) ||
            Array.isArray(data.members) ||
            (data.collaborators &&
              typeof data.collaborators === 'object' &&
              Object.keys(data.collaborators).length > 0);

          if (hasExplicitMemberList) {
            return Array.isArray(data.memberIds) && data.memberIds.includes(actor.uid);
          }

          return data.visibility === 'organization';
        }

        if (data.userId === actor.uid || data.ownerId === actor.uid) return true;
        if (Array.isArray(data.memberIds) && data.memberIds.includes(actor.uid)) return true;
        return false;
      } catch {
        return false;
      }
    },

    async canAccessRecording(
      actor: RetentionActorContext,
      recordingId: string
    ): Promise<boolean> {
      if (!actor || !actor.uid) return false;
      if (isPlatformAdminActor(actor)) return true;

      try {
        const snap = await db.collection('recordings').doc(recordingId).get?.();
        if (!snap || !snap.exists) return true; // Brand new recording allowed
        const data = snap.data();
        const actorOrgId = resolveActorOrgId(actor);
        if (data?.organizationId) {
          return actorOrgId === data.organizationId;
        }
        return data?.userId === actor.uid;
      } catch {
        return false;
      }
    },
  };
}

// ============================================================================
// Fallback Ingestion Queue Adapter
// ============================================================================

export interface LocalHttpIngestionQueueAdapterOptions {
  workerUrl?: string;
  workerSecret?: string;
  fetchFn?: typeof fetch;
  persistence?: IngestionJobPersistenceAdapter;
  monitoredPersistence?: MonitoredSourceOutboxPersistenceAdapter;
  delayMs?: number;
  awaitDispatch?: boolean;
  logger?: (msg: string) => void;
}

/**
 * Local-emulator HTTP dispatch adapter.
 * Sends queued ingestion tasks to the local Express worker endpoint
 * (POST /api/internal/workers/ingestion) using INTERNAL_WORKER_SECRET.
 * Strictly restricted to LOCAL_EMULATOR_MODE === 'true' && NODE_ENV !== 'production'.
 */
export function createLocalHttpIngestionQueueAdapter(
  options?: LocalHttpIngestionQueueAdapterOptions
): IngestionQueueAdapter {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const log = options?.logger ?? ((msg: string) => console.error(msg));

  const recordDispatchFailure = async (params: EnqueueIngestionTaskParams, errorMessage: string) => {
    log(`[LocalIngestionQueueAdapter] Dispatch failed for job ${params.jobId}: ${errorMessage}`);
    try {
      const persistence =
        options?.persistence ??
        (defaultDb
          ? createFirestoreIngestionJobPersistenceAdapter(defaultDb, {
              serverTimestampProvider: () => FieldValue.serverTimestamp(),
            })
          : null);
      if (persistence) {
        await recordIngestionDispatchOutcome({
          jobId: params.jobId,
          expectedEpoch: params.dispatchEpoch ?? 1,
          outcome: 'failed',
          taskId: params.taskId,
          errorMessage,
          persistence,
          now: Date.now(),
        });
      }
    } catch (recordErr: any) {
      log(
        `[LocalIngestionQueueAdapter] Failed to persist dispatch failure for job ${params.jobId}: ${
          recordErr?.message || String(recordErr)
        }`
      );
    }
  };

  return {
    provider: 'local_http',
    async enqueueTask(
      params: EnqueueIngestionTaskParams
    ): Promise<EnqueueIngestionTaskResult> {
      const isLocalEmulator =
        process.env.LOCAL_EMULATOR_MODE === 'true' &&
        process.env.NODE_ENV !== 'production';
      if (!isLocalEmulator) {
        throw new Error(
          '[LocalIngestionQueueAdapter]: Refusing local HTTP dispatch outside LOCAL_EMULATOR_MODE.'
        );
      }

      const secret = (
        options?.workerSecret ??
        process.env.INTERNAL_WORKER_SECRET ??
        ''
      ).trim();
      if (!secret) {
        throw new Error(
          '[LocalIngestionQueueAdapter]: INTERNAL_WORKER_SECRET is required for local ingestion dispatch.'
        );
      }

      const workerUrl = (
        options?.workerUrl ??
        process.env.INGESTION_WORKER_URL ??
        `http://127.0.0.1:${process.env.PORT || '3000'}/api/internal/workers/ingestion`
      ).trim();

      const executeDispatch = async () => {
        const res = await fetchFn(workerUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify({
            jobId: params.jobId,
            taskId: params.taskId,
            recordingId: params.recordingId,
            organizationId: params.organizationId,
            userId: params.userId,
            jobType: params.jobType,
            dispatchEpoch: params.dispatchEpoch,
            idempotencyKey: params.idempotencyKey,
          }),
        });

        // 409 indicates the job is already leased/in-flight (idempotent duplicate)
        if (!res.ok && res.status !== 409) {
          const bodyText = await res.text().catch(() => '');
          throw new Error(
            `Worker HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`
          );
        }

        // Complete any remaining 'enqueued' monitoredSourceDiscoveries for this recording via the
        // existing atomic publication gate (when no active sync worker holds the schedule lease).
        if (res.ok && defaultDb) {
          const monitoredPersistence =
            options?.monitoredPersistence ??
            createFirestoreMonitoredSourcePersistenceAdapter(defaultDb as any);
          let discoveries: any[] = [];
          if (typeof monitoredPersistence.listDiscoveriesByRecording === 'function') {
            discoveries = await monitoredPersistence.listDiscoveriesByRecording(
              params.recordingId
            );
          } else if (typeof (defaultDb as any).collection === 'function') {
            const discSnap = await (defaultDb as any)
              .collection('monitoredSourceDiscoveries')
              .where('canonicalRecordingId', '==', params.recordingId)
              .get();
            discoveries = discSnap.docs.map((d: any) => d.data());
          }
          for (const disc of discoveries) {
            if (disc.status === 'completed' || disc.status === 'superseded') continue;
            let claim: { fencingToken: number } | null = null;
            try {
              const claimOwner = `local-ingestion-complete-${process.pid}`;
              claim = await monitoredPersistence.claimSchedule(disc.sourceId, {
                claimOwner,
                claimDurationMs: 30_000,
              });
              await completeDiscoveryWithPublicationGate({
                discoveryId: disc.id,
                persistence: monitoredPersistence,
                db: defaultDb as any,
                expectedFencingToken: claim.fencingToken,
                workerId: claimOwner,
                expectedRecordingId: params.recordingId,
                expectedJobId: params.jobId,
              });
            } catch (gateErr: any) {
              log(
                `[LocalIngestionQueueAdapter] Discovery completion notice for ${disc.id}: ${
                  gateErr?.message || String(gateErr)
                }`
              );
            } finally {
              if (claim) {
                await monitoredPersistence
                  .releaseScheduleClaim(disc.sourceId, {
                    expectedFencingToken: claim.fencingToken,
                  })
                  .catch(() => {});
              }
            }
          }
        }
      };

      if (options?.awaitDispatch) {
        try {
          await executeDispatch();
        } catch (err: any) {
          await recordDispatchFailure(params, err?.message || String(err));
          throw err;
        }
      } else {
        const delayMs = options?.delayMs ?? 75;
        const timer = setTimeout(() => {
          void executeDispatch().catch((err: any) => {
            void recordDispatchFailure(params, err?.message || String(err));
          });
        }, delayMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      }

      return {
        taskName: `local-http-task-${params.taskId}`,
      };
    },
  };
}

export function createFallbackIngestionQueueAdapter(): IngestionQueueAdapter {
  return {
    provider: 'in_memory_mock',
    async enqueueTask(
      params: EnqueueIngestionTaskParams
    ): Promise<EnqueueIngestionTaskResult> {
      return {
        taskName: `fallback-task-${params.taskId}`,
      };
    },
  };
}

// ============================================================================
// Production & Configurable Factories
// ============================================================================

export interface ProductionMonitoredSourceBridgeOptions {
  bucketName?: string;
  maxUploadBytes?: number;
  allowedMimeTypes?: Set<string>;
  nowProvider?: () => number;
}

/**
 * Creates the production-authoritative MonitoredSourceIngestionBridge.
 *
 * Unconditionally binds canonical Firestore, GCS admin bucket, upload persistence,
 * upload authorization, canonical ingestion job persistence, and Cloud Tasks.
 */
export function createProductionMonitoredSourceBridge(
  options?: ProductionMonitoredSourceBridgeOptions
): MonitoredSourceIngestionBridge {
  const db = defaultDb;
  if (!db || typeof db.collection !== 'function') {
    throw new Error('[Production Bridge Factory]: Canonical Firestore (db) is required.');
  }

  const bucketName = getAuthoritativeRecordingBucketName(options?.bucketName);
  const bucket = getRecordingAdminBucket(bucketName) as unknown as GcsBucketLike;
  const uploadStorageAdapter = createGcsServerAudioStorageAdapter(bucket, {
    maxUploadBytes: options?.maxUploadBytes,
  });

  const sourcePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db, {
    serverTimestampProvider: () => FieldValue.serverTimestamp(),
  });

  const uploadPersistence = createFirestoreUploadPersistenceAdapter(db, {
    serverTimestampProvider: () => FieldValue.serverTimestamp(),
  });

  const uploadAuthAdapter = createFirestoreUploadAuthorizationAdapter(db);

  const ingestionJobPersistence = createFirestoreIngestionJobPersistenceAdapter(db, {
    serverTimestampProvider: () => FieldValue.serverTimestamp(),
  });

  const cloudTasksAdapter = createProductionCloudTasksQueueAdapter();
  if (!cloudTasksAdapter) {
    throw new Error(
      '[Production Bridge Factory]: Cloud Tasks queue adapter is required in production but is unconfigured or disabled.'
    );
  }
  const ingestionQueueAdapter = cloudTasksAdapter;

  return createMonitoredSourceIngestionBridge({
    sourcePersistence,
    uploadPersistence,
    uploadAuthAdapter,
    uploadStorageAdapter,
    ingestionJobPersistence,
    ingestionQueueAdapter,
    maxUploadBytes: options?.maxUploadBytes,
    allowedMimeTypes: options?.allowedMimeTypes,
    nowProvider: options?.nowProvider,
    assertSourceEntitlement: async (userId) => {
      const entitlement = await assertAutomatedIngestionAllowed(db, userId);
      if (!entitlement.allowed) {
        const error: any = new Error(entitlement.message);
        error.code = entitlement.code;
        error.statusCode = entitlement.status;
        throw error;
      }
    },
  });
}

import { MonitoredSourceRegistry } from './monitoredSourceConsumer.js';
import { assertAutomatedIngestionAllowed } from './aiRequestQuotaService.js';

// ============================================================================
// Runtime Activation & Retention Container
// ============================================================================

export interface MonitoredSourceActivationResult {
  enabled: boolean;
  bridge: MonitoredSourceIngestionBridge | null;
  status: 'disabled_by_config' | 'bridge_ready' | 'bridge_construction_failed';
  errorMessage?: string;
}

let _retainedMonitoredSourceBridge: MonitoredSourceIngestionBridge | null = null;

export function getRetainedMonitoredSourceBridge(): MonitoredSourceIngestionBridge | null {
  return MonitoredSourceRegistry.getInstance().getBridge() ?? _retainedMonitoredSourceBridge;
}

export function resetRetainedMonitoredSourceBridgeForTesting(): void {
  _retainedMonitoredSourceBridge = null;
  MonitoredSourceRegistry.resetForTesting();
}

/**
 * Resolves and retains the production monitored source ingestion bridge at server startup.
 * Controlled by the ENABLE_MONITORED_SOURCES === "true" feature flag.
 * Kept disabled by default (bridge: null).
 * In production when enabled, strictly fails closed if Cloud Tasks or required services are missing.
 */
export function resolveMonitoredSourceBridge(options?: {
  envVal?: string;
  bridgeFactory?: () => MonitoredSourceIngestionBridge;
  logger?: (msg: string) => void;
}): MonitoredSourceActivationResult {
  const envVal =
    options?.envVal !== undefined
      ? options.envVal
      : process.env.ENABLE_MONITORED_SOURCES;
  const logger = options?.logger ?? console.log;

  if (envVal !== 'true') {
    logger(
      "[MonitoredSource] Monitored sources disabled by configuration (ENABLE_MONITORED_SOURCES !== 'true')."
    );
    _retainedMonitoredSourceBridge = null;
    MonitoredSourceRegistry.getInstance().initialize(null, false);
    return {
      enabled: false,
      bridge: null,
      status: 'disabled_by_config',
    };
  }

  const isLocalEmulator =
    process.env.LOCAL_EMULATOR_MODE === 'true' &&
    process.env.NODE_ENV !== 'production';

  const defaultFactory = isLocalEmulator
    ? () =>
        createConfigurableMonitoredSourceBridge({
          ingestionQueueAdapter: createLocalHttpIngestionQueueAdapter(),
        })
    : createProductionMonitoredSourceBridge;

  const factory = options?.bridgeFactory ?? defaultFactory;
  try {
    const bridge = factory();
    _retainedMonitoredSourceBridge = bridge;
    MonitoredSourceRegistry.getInstance().initialize(bridge, true);
    logger('[MonitoredSource] Monitored source ingestion bridge successfully initialized.');
    return {
      enabled: true,
      bridge,
      status: 'bridge_ready',
    };
  } catch (err: unknown) {
    const rawError = err instanceof Error ? err.message : String(err);
    logger(
      `[MonitoredSource] Monitored source bridge construction failed and feature remains unavailable: ${rawError}`
    );
    _retainedMonitoredSourceBridge = null;
    MonitoredSourceRegistry.getInstance().initialize(null, false);
    return {
      enabled: false,
      bridge: null,
      status: 'bridge_construction_failed',
      errorMessage: rawError,
    };
  }
}

export interface ConfigurableMonitoredSourceBridgeOptions {
  db?: FirestoreLike;
  bucket?: GcsBucketLike;
  sourcePersistence?: MonitoredSourcePersistenceAdapter;
  uploadPersistence?: UploadPersistenceAdapter;
  uploadAuthAdapter?: UploadAuthorizationAdapter;
  uploadStorageAdapter?: ServerAudioStorageAdapter;
  ingestionJobPersistence?: IngestionJobPersistenceAdapter;
  ingestionQueueAdapter?: IngestionQueueAdapter;
  maxUploadBytes?: number;
  allowedMimeTypes?: Set<string>;
  nowProvider?: () => number;
  leaseDurationMs?: number;
}

/**
 * Creates a configurable MonitoredSourceIngestionBridge for testing.
 * Accepts injected doubles for unit and integration testing.
 */
export function createConfigurableMonitoredSourceBridge(
  options: ConfigurableMonitoredSourceBridgeOptions
): MonitoredSourceIngestionBridge {
  const db = options.db !== undefined ? options.db : defaultDb;

  let uploadStorageAdapter = options.uploadStorageAdapter;
  if (!uploadStorageAdapter) {
    let bucket = options.bucket;
    if (!bucket) {
      const bucketName = getAuthoritativeRecordingBucketName();
      bucket = getRecordingAdminBucket(bucketName) as unknown as GcsBucketLike;
    }
    uploadStorageAdapter = createGcsServerAudioStorageAdapter(bucket, {
      maxUploadBytes: options.maxUploadBytes,
    });
  }

  const sourcePersistence =
    options.sourcePersistence ??
    (db
      ? createFirestoreMonitoredSourcePersistenceAdapter(db, {
          serverTimestampProvider: () => FieldValue.serverTimestamp(),
        })
      : (undefined as any));

  const uploadPersistence =
    options.uploadPersistence ??
    (db
      ? createFirestoreUploadPersistenceAdapter(db, {
          serverTimestampProvider: () => FieldValue.serverTimestamp(),
        })
      : (undefined as any));

  const uploadAuthAdapter =
    options.uploadAuthAdapter ?? (db ? createFirestoreUploadAuthorizationAdapter(db) : (undefined as any));

  const ingestionJobPersistence =
    options.ingestionJobPersistence ??
    (db
      ? createFirestoreIngestionJobPersistenceAdapter(db, {
          serverTimestampProvider: () => FieldValue.serverTimestamp(),
        })
      : (undefined as any));

  const ingestionQueueAdapter =
    options.ingestionQueueAdapter ??
    createProductionCloudTasksQueueAdapter() ??
    createFallbackIngestionQueueAdapter();

  return createMonitoredSourceIngestionBridge({
    sourcePersistence,
    uploadPersistence,
    uploadAuthAdapter,
    uploadStorageAdapter,
    ingestionJobPersistence,
    ingestionQueueAdapter,
    maxUploadBytes: options.maxUploadBytes,
    allowedMimeTypes: options.allowedMimeTypes,
    nowProvider: options.nowProvider,
    leaseDurationMs: options.leaseDurationMs,
  });
}
