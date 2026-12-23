/**
 * Priority 1 Recovery Verification: Post-Commit Discovery Completion
 * Uses real `createFirestoreIngestionJobPersistenceAdapter(db)` and
 * real `createFirestoreMonitoredSourcePersistenceAdapter(db)` against Firebase Firestore Emulator.
 *
 * Exercises the full failure-and-recovery lifecycle:
 * - Stage A: Seed valid monitored source, discovery, recording, ingestion job, and published transcript provenance.
 * - Stage B: Inject a controlled one-time transient persistence failure during post-commit discovery completion.
 *            Verify ingestion job & recording remain 'completed', discovery remains 'enqueued',
 *            failure is observable in logs, and transcript provenance is unchanged.
 * - Stage C: Restore persistence and recover through the ACTUAL existing scheduler + worker path:
 *            runMonitoredSourceDispatcher -> processMonitoredSourceSyncTask -> GoogleDriveSyncWorkerRunner
 *            -> consumeSourceDiscoveries -> completeDiscoveryWithPublicationGate.
 *            Verify discovery reaches 'completed' without re-importing audio or duplicating jobs/transcripts,
 *            verify stale-worker fencing, idempotent replay, and failure classification.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  buildIngestionJobId,
  completeIngestionJobWithProvenance,
} from '../lib/ingestionJobService.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.ts';
import {
  runMonitoredSourceDispatcher,
  processMonitoredSourceSyncTask,
  type MonitoredSourceTaskPayload,
} from '../lib/monitoredSourceDispatchService.ts';
import type {
  CloudTasksClientLike,
  CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter.ts';
import { GoogleDriveSyncWorkerRunner } from '../lib/googleDriveSyncWorkerRunner.ts';
import {
  completeDiscoveryWithPublicationGate,
  completeMonitoredDiscoveriesForRecording,
} from '../lib/transcriptPublicationGate.ts';
import type { MonitoredSourceProviderClient } from '../lib/monitoredSourceProviderClient.ts';
import type {
  AudioToTextRecord,
  IngestionJob,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
} from '../types.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'echonote-emulator' });
}
const db = admin.firestore();

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

async function seedRecoveryPipeline(ts: number) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const pastDueIso = new Date(nowMs - 60_000).toISOString();

  const orgId = `org_rec_${ts}`;
  const userId = `user_rec_${ts}`;
  const sourceId = `src_rec_${ts}`;
  const recordingId = `rec_rec_${ts}`;
  const discoveryId = `disc_rec_${ts}`;
  const artifactId = `drive_file_rec_${ts}`;
  const contentHash = sha256(`audio-content-recovery-${ts}`);
  const attemptId = `att_rec_${ts}`;
  const leaseGeneration = 1;
  const stagedAttemptKey = `${recordingId}_att_${attemptId}_gen_${leaseGeneration}`;
  const ingestionWorkerId = `ing_worker_${ts}`;
  const activeImportKey = `import_${sourceId}_${artifactId}_rev1`;

  const jobId = buildIngestionJobId({
    organizationId: orgId,
    userId,
    recordingId,
    jobType: 'audio_transcription',
  });

  const source: MonitoredSourceRecord = {
    id: sourceId,
    organizationId: orgId,
    userId,
    sourceType: 'google_drive',
    displayName: 'Recovery Verification Drive Folder',
    folderId: 'drive_folder_rec',
    credentialRef: `cred_${sourceId}`,
    status: 'active',
    syncCursor: 'cursor_initial_v1',
    descendantFolderIds: [],
    shortcutTargetIds: [],
    folderHierarchy: {},
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  await db.collection('monitoredSources').doc(sourceId).set(source);

  const schedule: SourceSyncScheduleRecord = {
    id: sourceId,
    organizationId: orgId,
    userId,
    status: 'active',
    nextSyncAt: pastDueIso,
    activeDispatchId: null,
    dispatchFencingToken: 1,
    dispatchClaimOwner: `worker_initial_${ts}`,
    dispatchClaimExpiresAt: nowMs + 2_000,
    version: 1,
    updatedAt: nowIso,
  };
  await db.collection('sourceSyncSchedules').doc(sourceId).set(schedule);

  const discovery: MonitoredSourceDiscoveryRecord = {
    id: discoveryId,
    sourceId,
    organizationId: orgId,
    userId,
    providerArtifactId: artifactId,
    providerRevision: 'rev_1',
    fileName: 'meeting_recovery.mp3',
    mimeType: 'audio/mpeg',
    fileSize: 2048,
    providerModifiedAt: pastDueIso,
    status: 'enqueued',
    canonicalRecordingId: recordingId,
    activeImportKey,
    discoveredAt: nowIso,
    updatedAt: nowIso,
    ...( {
      jobId,
      transcriptionAttemptId: attemptId,
      contentHash,
    } as any ),
  };
  await db.collection('monitoredSourceDiscoveries').doc(discoveryId).set(discovery);

  await db.collection('monitoredSourceImportAttempts').doc(activeImportKey).set({
    idempotencyKey: activeImportKey,
    sourceId,
    organizationId: orgId,
    userId,
    providerArtifactId: artifactId,
    status: 'completed',
    recordingId,
    sessionId: `sess_${ts}`,
    jobId,
    transcriptionAttemptId: attemptId,
    contentHash,
    updatedAt: nowIso,
    createdAt: nowIso,
  });

  const recording: AudioToTextRecord = {
    id: recordingId,
    userId,
    organizationId: orgId,
    fileName: 'meeting_recovery.mp3',
    date: nowIso,
    duration: '00:42',
    transcript: [],
    status: 'processing',
    storagePath: `recordings/${recordingId}/audio.mp3`,
    sourceType: 'monitored_source',
    monitoredSourceId: sourceId,
    providerArtifactId: artifactId,
    contentHash,
    activeTranscriptVersion: 1,
    activeTranscriptJobId: jobId,
    activeTranscriptAttemptId: attemptId,
  } as any;
  await db.collection('recordings').doc(recordingId).set(recording);

  const versionDoc = {
    version: 1,
    recordingId,
    jobId,
    organizationId: orgId,
    userId,
    transcriptionAttemptId: attemptId,
    leaseGeneration,
    contentHash,
    targetLanguageStrategy: 'original',
    chunkSource: 'staged_attempt',
    stagedAttemptKey,
    chunkCount: 1,
    totalSegments: 1,
    published: true,
    createdAt: nowIso,
  };
  await db.collection('recordings').doc(recordingId).collection('transcriptVersions').doc('1').set(versionDoc);

  const chunkDoc = {
    recordingId,
    version: 1,
    chunkIndex: 0,
    segmentCount: 1,
    segments: [{ speaker: 'Speaker 1', text: 'Hello world from recovery test.', startTime: '00:00', endTime: '00:05' }],
  };
  await db
    .collection('recordings')
    .doc(recordingId)
    .collection('transcriptVersions')
    .doc('1')
    .collection('chunks')
    .doc('0')
    .set(chunkDoc);

  await db.collection('ingestionJobs').doc(jobId).collection('attempts').doc(attemptId).set({
    attemptId,
    transcriptionAttemptId: attemptId,
    recordingId,
    jobId,
    organizationId: orgId,
    userId,
    leaseGeneration,
    status: 'completed',
    version: 1,
    contentHash,
    updatedAt: nowIso,
  });

  await db
    .collection('recordings')
    .doc(recordingId)
    .collection('stagedAttempts')
    .doc(stagedAttemptKey)
    .set({
      recordingId,
      stagedAttemptKey,
      status: 'published',
      identity: {
        recordingId,
        jobId,
        transcriptionAttemptId: attemptId,
        leaseGeneration,
        transcriptVersion: 1,
      },
      createdAt: nowIso,
    });

  const job: IngestionJob = {
    jobId,
    schemaVersion: 1,
    recordingId,
    uploadSessionId: `ups_rec_${ts}`,
    userId,
    organizationId: orgId,
    jobType: 'audio_transcription',
    status: 'processing',
    dispatchStatus: 'dispatched',
    dispatchTaskId: `task_${jobId}`,
    dispatchAttempts: 1,
    idempotencyKey: `${jobId}:v1`,
    contentHash,
    attemptCount: 1,
    maxAttempts: 5,
    nextAttemptAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    startedAt: nowIso,
    leaseOwner: ingestionWorkerId,
    leaseGeneration,
    leaseExpiresAt: new Date(nowMs + 60_000).toISOString(),
    lastHeartbeatAt: nowIso,
    activeAttemptId: attemptId,
  } as any;
  await db.collection('ingestionJobs').doc(jobId).set(job);

  return {
    nowMs,
    nowIso,
    orgId,
    userId,
    sourceId,
    recordingId,
    discoveryId,
    artifactId,
    contentHash,
    attemptId,
    leaseGeneration,
    ingestionWorkerId,
    activeImportKey,
    jobId,
    versionDoc,
    chunkDoc,
  };
}

async function main() {
  const ts = Date.now();
  console.log('================================================================================');
  console.log('Running Priority 1: Post-Commit Discovery Recovery Verification (Emulator)');
  console.log('================================================================================\n');

  const ctx = await seedRecoveryPipeline(ts);
  const realMonitoredAdapter = createFirestoreMonitoredSourcePersistenceAdapter(db);

  try {

  // ==========================================================================
  // STAGE A & B: Complete ingestion job + inject transient discovery failure
  // ==========================================================================
  let injectedFailureCount = 0;
  const transientWrappedAdapter = {
    ...realMonitoredAdapter,
    listDiscoveriesByRecording: (recordingId: string) =>
      realMonitoredAdapter.listDiscoveriesByRecording(recordingId),
    getSchedule: (sourceId: string) => realMonitoredAdapter.getSchedule(sourceId),
    saveDiscovery: (record: MonitoredSourceDiscoveryRecord) =>
      realMonitoredAdapter.saveDiscovery(record),
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      if (injectedFailureCount === 0) {
        injectedFailureCount++;
        throw new Error('TRANSIENT_FIRESTORE_UNAVAILABLE: Deadline exceeded during post-commit discovery completion');
      }
      return realMonitoredAdapter.runTransaction(fn);
    },
  };

  const ingestionAdapter = createFirestoreIngestionJobPersistenceAdapter(db, {
    monitoredDiscoveryPersistence: transientWrappedAdapter as any,
  });

  const capturedWarnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => {
    capturedWarnings.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    origWarn(...args);
  };

  let completedJob: IngestionJob;
  try {
    completedJob = await completeIngestionJobWithProvenance({
      jobId: ctx.jobId,
      workerId: ctx.ingestionWorkerId,
      leaseGeneration: ctx.leaseGeneration,
      result: {
        transcriptionAttemptId: ctx.attemptId,
        transcriptVersion: 1,
        alreadyPublished: true,
      },
      expectedProvenance: {
        requireProvenance: true,
        recordingId: ctx.recordingId,
        contentHash: ctx.contentHash,
      },
      persistence: ingestionAdapter,
      now: ctx.nowMs + 1000,
    });
  } finally {
    console.warn = origWarn;
  }

  assert.equal(injectedFailureCount, 1, 'Transient failure must have been injected exactly once');
  assert.equal(completedJob.status, 'completed', 'Stage A: Ingestion job must commit as completed');

  const persistedJobAfterFailure = (await db.collection('ingestionJobs').doc(ctx.jobId).get()).data()!;
  assert.equal(persistedJobAfterFailure.status, 'completed', 'Stage B: Ingestion job remains completed in Firestore');
  assert.equal(persistedJobAfterFailure.jobId, ctx.jobId);

  const persistedRecAfterFailure = (await db.collection('recordings').doc(ctx.recordingId).get()).data()!;
  assert.equal(persistedRecAfterFailure.status, 'completed', 'Stage B: Recording remains completed in Firestore');
  assert.equal(persistedRecAfterFailure.activeTranscriptVersion, 1);

  const persistedDiscAfterFailure = (await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get()).data()!;
  assert.equal(
    persistedDiscAfterFailure.status,
    'enqueued',
    'Stage B: Discovery remains in recoverable nonterminal enqueued state after transient failure'
  );

  assert.ok(
    capturedWarnings.some((w) => w.includes('TRANSIENT_FIRESTORE_UNAVAILABLE')),
    'Stage B: Transient discovery-completion failure must be observable in logs'
  );

  const versionSnapAfterFailure = await db
    .collection('recordings')
    .doc(ctx.recordingId)
    .collection('transcriptVersions')
    .doc('1')
    .get();
  assert.deepEqual(versionSnapAfterFailure.data(), ctx.versionDoc, 'Stage B: Transcript version metadata unchanged');

  const chunkSnapAfterFailure = await db
    .collection('recordings')
    .doc(ctx.recordingId)
    .collection('transcriptVersions')
    .doc('1')
    .collection('chunks')
    .doc('0')
    .get();
  assert.deepEqual(chunkSnapAfterFailure.data(), ctx.chunkDoc, 'Stage B: Transcript chunks unchanged');

  console.log('  [PASS] Stage A & B: Ingestion committed, transient discovery failure observed, discovery stayed enqueued');

  // ==========================================================================
  // STAGE C: Recover through ACTUAL scheduler -> task worker -> sync runner
  // ==========================================================================
  const queueConfig: CloudTasksQueueConfig = {
    projectId: 'echonote-emulator',
    location: 'us-central1',
    queueName: 'monitored-source-sync',
    workerUrl: 'https://worker.echonote.local/internal/monitored-sources/sync',
    serviceAccountEmail: 'worker@echonote-emulator.iam.gserviceaccount.com',
  };

  const enqueuedPayloads: MonitoredSourceTaskPayload[] = [];
  const queueClient: CloudTasksClientLike = {
    async createTask(req) {
      const bodyStr =
        typeof req.task.httpRequest.body === 'string'
          ? Buffer.from(req.task.httpRequest.body, 'base64').toString('utf8')
          : Buffer.from(req.task.httpRequest.body).toString('utf8');
      enqueuedPayloads.push(JSON.parse(bodyStr));
      return { name: req.task.name };
    },
  };

  let importAudioCalls = 0;
  let openFileStreamCalls = 0;

  const spyBridge = {
    async getSource(sourceId: string) {
      return realMonitoredAdapter.getSource(sourceId);
    },
    async importDiscoveredAudio(): Promise<any> {
      importAudioCalls++;
      throw new Error('BUG: importDiscoveredAudio must NOT be called for already-enqueued discovery');
    },
  };

  const mockDriveClient: MonitoredSourceProviderClient = {
    providerType: 'google_drive',
    async getStartPageToken() {
      return 'cursor_initial_v1';
    },
    async listFiles() {
      return { files: [], nextPageToken: undefined };
    },
    async listChanges() {
      return { changes: [], newStartPageToken: 'cursor_recovered_v2' };
    },
    async getFileMetadata() {
      return null;
    },
    async openFileStream() {
      openFileStreamCalls++;
      throw new Error('BUG: openFileStream must NOT be called during recovery');
    },
    isAudioEligible() {
      return { eligible: true };
    },
  };

  const recoveryNowMs = ctx.nowMs + 5_000;
  const runner = new GoogleDriveSyncWorkerRunner({
    persistence: realMonitoredAdapter,
    clientFactory: async () => mockDriveClient,
    bridge: spyBridge,
    nowProvider: () => recoveryNowMs,
  });

  // 1. Run actual scheduler (runMonitoredSourceDispatcher)
  const dispatchResult = await runMonitoredSourceDispatcher({
    persistence: realMonitoredAdapter,
    queueConfig,
    queueClient,
    options: {
      nowMs: recoveryNowMs,
      workerId: 'dispatcher_recovery_1',
    },
  });

  const recoveryPayload = enqueuedPayloads.find((p) => p.sourceId === ctx.sourceId);
  assert.ok(recoveryPayload, `Stage C: Scheduler must claim & enqueue due source ${ctx.sourceId} (got: ${JSON.stringify(dispatchResult)})`);
  assert.equal(recoveryPayload.sourceId, ctx.sourceId);

  // 2. Verify stale worker fencing protection BEFORE recovery succeeds
  const staleExec = await processMonitoredSourceSyncTask(
    {
      persistence: realMonitoredAdapter,
      runner,
      workerId: 'stale_worker_999',
      nowProvider: () => recoveryNowMs + 500,
    },
    {
      ...recoveryPayload,
      fencingToken: recoveryPayload.fencingToken - 1,
    }
  );
  assert.equal(staleExec.statusCode, 409, 'Stale fencing token must be rejected with 409');
  const discAfterStale = (await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get()).data()!;
  assert.equal(discAfterStale.status, 'enqueued', 'Stale worker cannot complete discovery');

  // 3. Execute actual worker task (processMonitoredSourceSyncTask -> GoogleDriveSyncWorkerRunner -> consumeSourceDiscoveries)
  const workerExec = await processMonitoredSourceSyncTask(
    {
      persistence: realMonitoredAdapter,
      runner,
      workerId: 'worker_recovery_1',
      nowProvider: () => recoveryNowMs + 1000,
    },
    recoveryPayload
  );
  assert.equal(workerExec.statusCode, 200, `Stage C: Worker task must succeed (got ${workerExec.error})`);
  assert.equal(workerExec.status, 'completed');

  // Verify NO reprocessing occurred
  assert.equal(importAudioCalls, 0, 'Stage C: Bridge importDiscoveredAudio must not be called');
  assert.equal(openFileStreamCalls, 0, 'Stage C: Provider openFileStream must not be called');

  // Verify original discovery reached 'completed'
  const recoveredDisc = (await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get()).data()!;
  assert.equal(recoveredDisc.status, 'completed', `Stage C: Original discovery must reach completed (lastError: ${recoveredDisc.lastError})`);
  assert.equal(recoveredDisc.canonicalRecordingId, ctx.recordingId);
  assert.equal(recoveredDisc.organizationId, ctx.orgId);
  assert.equal(recoveredDisc.userId, ctx.userId);
  assert.equal(recoveredDisc.sourceId, ctx.sourceId);
  assert.equal(recoveredDisc.lastError, null);
  assert.ok(recoveredDisc.processedAt, 'processedAt must be recorded');
  assert.ok(recoveredDisc.publishedAt, 'publishedAt must be recorded');

  // Verify no duplicate discoveries, ingestion jobs, transcript versions, or chunks
  const allDiscoveriesForSource = await db
    .collection('monitoredSourceDiscoveries')
    .where('sourceId', '==', ctx.sourceId)
    .get();
  assert.equal(allDiscoveriesForSource.size, 1, 'No duplicate discovery created');

  const allJobsForRecording = await db
    .collection('ingestionJobs')
    .where('recordingId', '==', ctx.recordingId)
    .get();
  assert.equal(allJobsForRecording.size, 1, 'No duplicate ingestion job created');
  const finalJob = allJobsForRecording.docs[0].data()!;
  assert.equal(finalJob.jobId, ctx.jobId);
  assert.equal(finalJob.status, 'completed');
  assert.equal(finalJob.completedAt, persistedJobAfterFailure.completedAt, 'Completed ingestion job untouched');

  const allVersions = await db
    .collection('recordings')
    .doc(ctx.recordingId)
    .collection('transcriptVersions')
    .get();
  assert.equal(allVersions.size, 1, 'No duplicate transcript version created');
  assert.deepEqual(allVersions.docs[0].data(), ctx.versionDoc, 'Transcript version metadata unchanged');

  const allChunks = await db
    .collection('recordings')
    .doc(ctx.recordingId)
    .collection('transcriptVersions')
    .doc('1')
    .collection('chunks')
    .get();
  assert.equal(allChunks.size, 1, 'No duplicate transcript chunk created');
  assert.deepEqual(allChunks.docs[0].data(), ctx.chunkDoc, 'Transcript chunks and hash unchanged');

  const finalRec = (await db.collection('recordings').doc(ctx.recordingId).get()).data()!;
  assert.equal(finalRec.id, ctx.recordingId);
  assert.equal(finalRec.contentHash, ctx.contentHash);
  assert.equal(finalRec.activeTranscriptVersion, 1);

  console.log('  [PASS] Stage C: Actual scheduler + worker recovered enqueued discovery without reprocessing or duplicates');

  // ==========================================================================
  // IDEMPOTENCY: Repeated scheduler + worker recovery cycle is safe and idempotent
  // ==========================================================================
  const completedDiscBeforeReplay = (await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get()).data()!;
  const replayNowMs = recoveryNowMs + 3_700_000;
  const replayDispatch = await runMonitoredSourceDispatcher({
    persistence: realMonitoredAdapter,
    queueConfig,
    queueClient,
    options: {
      nowMs: replayNowMs,
      workerId: 'dispatcher_replay_2',
    },
  });
  const replayPayloadsForSource = enqueuedPayloads.filter((p) => p.sourceId === ctx.sourceId);
  assert.equal(replayPayloadsForSource.length, 2, `Expected replay dispatch for ${ctx.sourceId} (got: ${JSON.stringify(replayDispatch)})`);
  const replayPayload = replayPayloadsForSource[1];
  const replayExec = await processMonitoredSourceSyncTask(
    {
      persistence: realMonitoredAdapter,
      runner,
      workerId: 'worker_replay_2',
      nowProvider: () => replayNowMs + 500,
    },
    replayPayload
  );
  assert.equal(replayExec.statusCode, 200);
  assert.equal(importAudioCalls, 0);

  const completedDiscAfterReplay = (await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get()).data()!;
  assert.equal(completedDiscAfterReplay.status, 'completed');
  assert.equal(completedDiscAfterReplay.processedAt, completedDiscBeforeReplay.processedAt, 'processedAt must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.publishedAt, completedDiscBeforeReplay.publishedAt, 'publishedAt must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.canonicalRecordingId, completedDiscBeforeReplay.canonicalRecordingId, 'canonicalRecordingId must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.activeImportKey, completedDiscBeforeReplay.activeImportKey, 'activeImportKey must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.sourceId, completedDiscBeforeReplay.sourceId, 'sourceId must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.organizationId, completedDiscBeforeReplay.organizationId, 'organizationId must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.userId, completedDiscBeforeReplay.userId, 'userId must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.lastError, completedDiscBeforeReplay.lastError, 'lastError must remain unchanged on replay');
  assert.equal(completedDiscAfterReplay.updatedAt, completedDiscBeforeReplay.updatedAt, 'updatedAt must remain unchanged on replay');
  assert.equal(
    (await db.collection('monitoredSourceDiscoveries').where('sourceId', '==', ctx.sourceId).get()).size,
    1
  );
  assert.equal(
    (await db.collection('ingestionJobs').where('recordingId', '==', ctx.recordingId).get()).size,
    1
  );
  console.log('  [PASS] Idempotency: Repeated scheduler recovery cycle preserves completion metadata and produces zero duplicates');

  // ==========================================================================
  // SECTION 4: Failure Classification Verification
  // ==========================================================================
  // 1. Missing/invalid adapter configuration
  await assert.rejects(
    () =>
      completeMonitoredDiscoveriesForRecording({
        recordingId: ctx.recordingId,
        persistence: {} as any,
      }),
    (err: any) => err?.code === 'INVALID_ADAPTER_CONFIGURATION'
  );
  await assert.rejects(
    () =>
      completeDiscoveryWithPublicationGate({
        discoveryId: ctx.discoveryId,
        persistence: {} as any,
      }),
    (err: any) => err?.code === 'TRANSACTION_REQUIRED'
  );

  // 2. Transient query failure is NOT turned into empty success
  await assert.rejects(
    () =>
      completeMonitoredDiscoveriesForRecording({
        recordingId: ctx.recordingId,
        persistence: {
          ...realMonitoredAdapter,
          async listDiscoveriesByRecording() {
            throw new Error('TRANSIENT_QUERY_FAILURE');
          },
        } as any,
      }),
    /TRANSIENT_QUERY_FAILURE/
  );

  // 3. No matching discovery -> legitimate empty success
  const noMatch = await completeMonitoredDiscoveriesForRecording({
    recordingId: `rec_nonexistent_${ts}`,
    persistence: realMonitoredAdapter,
  });
  assert.equal(noMatch.success, true);
  assert.equal(noMatch.completedDiscoveryIds.length, 0);
  assert.equal(noMatch.failedCount, 0);

  // 4. Already completed discovery -> idempotent replay with active lease
  const replayGateSchedule = await realMonitoredAdapter.getSchedule(ctx.sourceId);
  await db.collection('sourceSyncSchedules').doc(ctx.sourceId).set(
    {
      dispatchClaimOwner: 'worker_idemp_check',
      dispatchClaimExpiresAt: Date.now() + 60_000,
    },
    { merge: true }
  );
  const alreadyCompletedRes = await completeDiscoveryWithPublicationGate({
    discoveryId: ctx.discoveryId,
    persistence: realMonitoredAdapter,
    expectedFencingToken: replayGateSchedule!.dispatchFencingToken,
    workerId: 'worker_idemp_check',
    expectedTenant: { organizationId: ctx.orgId, userId: ctx.userId },
  });
  assert.equal(alreadyCompletedRes.success, true);
  assert.equal(alreadyCompletedRes.status, 'completed');
  assert.equal(alreadyCompletedRes.reason, 'ALREADY_COMPLETED');

  // 5. Stale worker / fencing check on completeDiscoveryWithPublicationGate
  await assert.rejects(
    () =>
      completeDiscoveryWithPublicationGate({
        discoveryId: ctx.discoveryId,
        persistence: realMonitoredAdapter,
        expectedFencingToken: (replayGateSchedule!.dispatchFencingToken || 1) + 99,
        workerId: 'worker_idemp_check',
      }),
    (err: any) => err?.code === 'FENCING_VIOLATION'
  );
  await assert.rejects(
    () =>
      completeDiscoveryWithPublicationGate({
        discoveryId: ctx.discoveryId,
        persistence: realMonitoredAdapter,
        expectedFencingToken: replayGateSchedule!.dispatchFencingToken,
        workerId: 'wrong_worker',
      }),
    (err: any) => err?.code === 'LEASE_CONFLICT'
  );

  // 6. Inactive source
  await db.collection('monitoredSources').doc(ctx.sourceId).set({ status: 'paused' }, { merge: true });
  await assert.rejects(
    () =>
      completeDiscoveryWithPublicationGate({
        discoveryId: ctx.discoveryId,
        persistence: realMonitoredAdapter,
        expectedFencingToken: replayGateSchedule!.dispatchFencingToken,
        workerId: 'worker_idemp_check',
      }),
    (err: any) => err?.code === 'SOURCE_INACTIVE'
  );

  console.log('  [PASS] Failure Classification: All failure and idempotency classes accurately distinguished');
  console.log('\n🎉 All Priority 1 Post-Commit Discovery Recovery tests passed!');
  } finally {
    // Clean up ONLY documents created by this test run
    await db.collection('sourceSyncSchedules').doc(ctx.sourceId).delete().catch(() => {});
    await db.collection('monitoredSources').doc(ctx.sourceId).delete().catch(() => {});
    await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).delete().catch(() => {});
    await db.collection('monitoredSourceImportAttempts').doc(ctx.activeImportKey).delete().catch(() => {});
    await db.collection('ingestionJobs').doc(ctx.jobId).collection('attempts').doc(ctx.attemptId).delete().catch(() => {});
    await db.collection('ingestionJobs').doc(ctx.jobId).delete().catch(() => {});
    await db.collection('recordings').doc(ctx.recordingId).collection('transcriptVersions').doc('1').collection('chunks').doc('0').delete().catch(() => {});
    await db.collection('recordings').doc(ctx.recordingId).collection('transcriptVersions').doc('1').delete().catch(() => {});
    await db.collection('recordings').doc(ctx.recordingId).collection('stagedAttempts').doc(`${ctx.recordingId}_att_${ctx.attemptId}_gen_${ctx.leaseGeneration}`).delete().catch(() => {});
    await db.collection('recordings').doc(ctx.recordingId).delete().catch(() => {});
    const ownDispatches = await db.collection('monitoredSourceDispatches').where('sourceId', '==', ctx.sourceId).get().catch(() => null);
    if (ownDispatches) {
      for (const doc of ownDispatches.docs) {
        await doc.ref.delete().catch(() => {});
      }
    }
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
