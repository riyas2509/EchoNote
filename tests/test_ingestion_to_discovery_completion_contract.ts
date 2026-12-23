/**
 * Regression Suite: Ingestion-to-Discovery Completion Contract (Priority 1)
 * Uses real `createFirestoreIngestionJobPersistenceAdapter(db)` and
 * real `createFirestoreMonitoredSourcePersistenceAdapter(db)` against Firebase Firestore Emulator.
 *
 * Covers Tests A through I:
 * - Test A: Successful completion via completeIngestionJobWithProvenance -> discovery becomes 'completed'
 * - Test B: Missing discovery -> legitimate no-op
 * - Test C: Incomplete publication (missing chunks) -> discovery NOT marked completed
 * - Test D: Explicit unpublished metadata (published: false) -> discovery completion rejected
 * - Test E: Tenant mismatch -> discovery belonging to another tenant is NOT modified
 * - Test F: Stale lease / fencing token -> stale worker cannot complete discovery
 * - Test G: Idempotent completion -> repeated execution preserves valid state
 * - Test H: Persistence failure & missing adapter capability -> observable errors, never silent empty success
 * - Test I: Production adapter contract -> createFirestoreIngestionJobPersistenceAdapter(db) auto-composes monitoredDiscoveryPersistence
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  buildIngestionJobId,
  completeIngestionJobWithProvenance,
  type IngestionJobPersistenceAdapter,
} from '../lib/ingestionJobService.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createFirestoreMonitoredSourcePersistenceAdapter } from '../lib/monitoredSourceFirestoreAdapter.ts';
import {
  completeDiscoveryWithPublicationGate,
  completeMonitoredDiscoveriesForRecording,
} from '../lib/transcriptPublicationGate.ts';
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

async function seedFullPipeline(opts: {
  suffix: string;
  ts: number;
  orgId?: string | null;
  userId?: string;
  discoveryOrgId?: string | null;
  discoveryUserId?: string;
  createDiscovery?: boolean;
  published?: boolean;
  createChunk?: boolean;
  claimExpiresAtMs?: number;
  fencingToken?: number;
}) {
  const {
    suffix,
    ts,
    orgId = `org_p1_${ts}`,
    userId = `user_p1_${ts}`,
    discoveryOrgId = orgId,
    discoveryUserId = userId,
    createDiscovery = true,
    published = true,
    createChunk = true,
    claimExpiresAtMs = Date.now() + 60_000,
    fencingToken = 1,
  } = opts;

  const nowIso = new Date().toISOString();
  const sourceId = `src_${suffix}_${ts}`;
  const recordingId = `rec_${suffix}_${ts}`;
  const discoveryId = `disc_${suffix}_${ts}`;
  const artifactId = `drive_file_${suffix}_${ts}`;
  const contentHash = sha256(`audio-content-${suffix}-${ts}`);
  const attemptId = `att_${suffix}_${ts}`;
  const leaseGeneration = 1;
  const stagedAttemptKey = `${recordingId}_att_${attemptId}_gen_${leaseGeneration}`;
  const workerId = `worker_${suffix}`;

  const jobId = buildIngestionJobId({
    organizationId: orgId,
    userId,
    recordingId,
    jobType: 'audio_transcription',
  });

  if (createDiscovery) {
    const source: MonitoredSourceRecord = {
      id: sourceId,
      userId: discoveryUserId,
      organizationId: discoveryOrgId,
      sourceType: 'google_drive',
      folderId: `folder_${suffix}`,
      displayName: `Folder ${suffix}`,
      status: 'active',
      credentialRef: `cred_${suffix}`,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await db.collection('monitoredSources').doc(sourceId).set(source);

    const schedule: SourceSyncScheduleRecord = {
      id: sourceId,
      userId: discoveryUserId,
      organizationId: discoveryOrgId,
      status: 'active',
      nextSyncAt: nowIso,
      dispatchFencingToken: fencingToken,
      activeDispatchId: `disp_${sourceId}_1`,
      dispatchClaimOwner: workerId,
      dispatchClaimExpiresAt: claimExpiresAtMs,
      version: 1,
      updatedAt: nowIso,
    };
    await db.collection('sourceSyncSchedules').doc(sourceId).set(schedule);

    const discovery: MonitoredSourceDiscoveryRecord = {
      id: discoveryId,
      sourceId,
      organizationId: discoveryOrgId,
      userId: discoveryUserId,
      providerArtifactId: artifactId,
      providerRevision: 'rev_1',
      fileName: `meeting_${suffix}.mp3`,
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'enqueued',
      canonicalRecordingId: recordingId,
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await db.collection('monitoredSourceDiscoveries').doc(discoveryId).set({
      ...discovery,
      jobId,
      transcriptionAttemptId: attemptId,
      contentHash,
    });
  }

  const recording: AudioToTextRecord = {
    id: recordingId,
    userId,
    organizationId: orgId ?? undefined,
    fileName: `meeting_${suffix}.mp3`,
    date: nowIso,
    duration: '00:05',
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

  const versionMeta = {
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
    published,
    createdAt: nowIso,
  };
  await db
    .collection('recordings')
    .doc(recordingId)
    .collection('transcriptVersions')
    .doc('1')
    .set(versionMeta);

  if (createChunk) {
    await db
      .collection('recordings')
      .doc(recordingId)
      .collection('transcriptVersions')
      .doc('1')
      .collection('chunks')
      .doc('0')
      .set({
        recordingId,
        version: 1,
        chunkIndex: 0,
        segmentCount: 1,
        segments: [{ speaker: 'Speaker 1', text: 'Hello team', startTime: '00:00', endTime: '00:05' }],
      });
  }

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
    uploadSessionId: `ups_${suffix}_${ts}`,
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
    leaseOwner: workerId,
    leaseGeneration,
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    lastHeartbeatAt: nowIso,
    activeAttemptId: attemptId,
  } as any;
  await db.collection('ingestionJobs').doc(jobId).set(job);
  await db
    .collection('ingestionJobs')
    .doc(jobId)
    .collection('attempts')
    .doc(attemptId)
    .set({
      id: attemptId,
      attemptId,
      transcriptionAttemptId: attemptId,
      jobId,
      recordingId,
      organizationId: orgId,
      userId,
      status: 'completed',
      leaseGeneration,
      createdAt: nowIso,
    });

  return {
    sourceId,
    recordingId,
    discoveryId,
    jobId,
    attemptId,
    contentHash,
    workerId,
    fencingToken,
    orgId,
    userId,
    nowIso,
  };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Priority 1: Ingestion-to-Discovery Completion Contract Suite (Emulator)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const jobAdapter = createFirestoreIngestionJobPersistenceAdapter(db);
  const monitoredAdapter = createFirestoreMonitoredSourcePersistenceAdapter(db);

  // Test A & Test I: Production adapter contract + Successful completion
  {
    const ctx = await seedFullPipeline({ suffix: 'a_success', ts });
    assert.ok(
      jobAdapter.monitoredDiscoveryPersistence,
      'createFirestoreIngestionJobPersistenceAdapter must expose monitoredDiscoveryPersistence'
    );

    const completed = await completeIngestionJobWithProvenance({
      jobId: ctx.jobId,
      workerId: ctx.workerId,
      leaseGeneration: 1,
      result: {
        recordingId: ctx.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      expectedProvenance: {
        requireProvenance: true,
        recordingId: ctx.recordingId,
        contentHash: ctx.contentHash,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      persistence: jobAdapter,
      now: new Date(),
    });

    assert.equal(completed.status, 'completed');
    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.equal(discSnap.data()?.status, 'completed', 'Discovery must transition to completed via production adapter composition');
    const jobSnap = await db.collection('ingestionJobs').doc(ctx.jobId).get();
    assert.equal(jobSnap.data()?.status, 'completed');
    const recSnap = await db.collection('recordings').doc(ctx.recordingId).get();
    assert.equal(recSnap.data()?.status, 'completed');
    console.log('  [PASS] Test A & Test I: Production adapter contract completes discovery transactionally after ingestion completion');
  }

  // Test B: Missing discovery -> legitimate no-op
  {
    const ctx = await seedFullPipeline({ suffix: 'b_nodisc', ts, createDiscovery: false });
    const completed = await completeIngestionJobWithProvenance({
      jobId: ctx.jobId,
      workerId: ctx.workerId,
      leaseGeneration: 1,
      result: {
        recordingId: ctx.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      expectedProvenance: {
        requireProvenance: true,
        recordingId: ctx.recordingId,
        contentHash: ctx.contentHash,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      persistence: jobAdapter,
      now: new Date(),
    });
    assert.equal(completed.status, 'completed');

    const res = await completeMonitoredDiscoveriesForRecording({
      recordingId: ctx.recordingId,
      expectedJobId: ctx.jobId,
      persistence: monitoredAdapter,
    });
    assert.equal(res.success, true);
    assert.equal(res.completedDiscoveryIds.length, 0);
    console.log('  [PASS] Test B: Missing discovery handled as legitimate no-op');
  }

  // Test C: Incomplete publication (missing required chunk) -> discovery NOT marked completed
  {
    const ctx = await seedFullPipeline({ suffix: 'c_nochunk', ts, createChunk: false });
    const res = await completeMonitoredDiscoveriesForRecording({
      recordingId: ctx.recordingId,
      expectedJobId: ctx.jobId,
      expectedTranscriptionAttemptId: ctx.attemptId,
      expectedContentHash: ctx.contentHash,
      persistence: monitoredAdapter,
    });
    assert.equal(res.completedDiscoveryIds.length, 0);
    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.notEqual(discSnap.data()?.status, 'completed', 'Discovery must NOT be completed when chunks are missing');
    console.log('  [PASS] Test C: Incomplete publication (missing chunks) does not complete discovery');
  }

  // Test D: Explicit unpublished metadata (published: false) -> discovery completion rejected
  {
    const ctx = await seedFullPipeline({ suffix: 'd_unpub', ts, published: false });
    const res = await completeMonitoredDiscoveriesForRecording({
      recordingId: ctx.recordingId,
      expectedJobId: ctx.jobId,
      expectedTranscriptionAttemptId: ctx.attemptId,
      expectedContentHash: ctx.contentHash,
      persistence: monitoredAdapter,
    });
    assert.equal(res.completedDiscoveryIds.length, 0);
    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.notEqual(discSnap.data()?.status, 'completed', 'Discovery must NOT be completed when published === false');
    console.log('  [PASS] Test D: Explicit published: false rejects discovery completion');
  }

  // Test E: Tenant mismatch -> discovery belonging to another tenant is NOT modified
  {
    const ctx = await seedFullPipeline({
      suffix: 'e_tenant',
      ts,
      orgId: `org_job_${ts}`,
      discoveryOrgId: `org_other_${ts}`,
    });

    await completeIngestionJobWithProvenance({
      jobId: ctx.jobId,
      workerId: ctx.workerId,
      leaseGeneration: 1,
      result: {
        recordingId: ctx.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      expectedProvenance: {
        requireProvenance: true,
        recordingId: ctx.recordingId,
        contentHash: ctx.contentHash,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      persistence: jobAdapter,
      now: new Date(),
    });

    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.equal(discSnap.data()?.status, 'enqueued', 'Cross-tenant discovery must remain unmodified');
    assert.equal(discSnap.data()?.organizationId, `org_other_${ts}`);
    console.log('  [PASS] Test E: Tenant mismatch leaves cross-tenant discovery untouched');
  }

  // Test F: Stale lease / fencing token -> stale worker cannot complete discovery
  {
    const ctx = await seedFullPipeline({ suffix: 'f_stale', ts, fencingToken: 5 });

    await assert.rejects(
      () =>
        completeDiscoveryWithPublicationGate({
          discoveryId: ctx.discoveryId,
          persistence: monitoredAdapter,
          expectedFencingToken: 4, // stale fencing token
          workerId: ctx.workerId,
          expectedJobId: ctx.jobId,
          expectedTranscriptionAttemptId: ctx.attemptId,
          expectedContentHash: ctx.contentHash,
        }),
      (err: any) => err?.code === 'FENCING_VIOLATION' || String(err?.message).includes('FENCING_VIOLATION')
    );

    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.equal(discSnap.data()?.status, 'enqueued', 'Stale worker must not complete discovery');
    console.log('  [PASS] Test F: Stale lease/fencing token rejected without completing discovery');
  }

  // Test G: Idempotent completion -> repeated execution succeeds cleanly
  {
    const ctx = await seedFullPipeline({ suffix: 'g_idemp', ts });

    const first = await completeIngestionJobWithProvenance({
      jobId: ctx.jobId,
      workerId: ctx.workerId,
      leaseGeneration: 1,
      result: {
        recordingId: ctx.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      expectedProvenance: {
        requireProvenance: true,
        recordingId: ctx.recordingId,
        contentHash: ctx.contentHash,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      persistence: jobAdapter,
      now: new Date(),
    });
    assert.equal(first.status, 'completed');

    const second = await completeIngestionJobWithProvenance({
      jobId: ctx.jobId,
      workerId: ctx.workerId,
      leaseGeneration: 1,
      result: {
        recordingId: ctx.recordingId,
        transcriptVersion: 1,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      expectedProvenance: {
        requireProvenance: true,
        recordingId: ctx.recordingId,
        contentHash: ctx.contentHash,
        transcriptionAttemptId: ctx.attemptId,
        leaseGeneration: 1,
      },
      persistence: jobAdapter,
      now: new Date(),
    });
    assert.equal(second.status, 'completed');

    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.equal(discSnap.data()?.status, 'completed');
    console.log('  [PASS] Test G: Idempotent completion preserves valid state');
  }

  // Test H: Persistence failure & missing adapter capability
  {
    const ctx = await seedFullPipeline({ suffix: 'h_fail', ts });

    // H1: Missing discovery persistence capability must throw INVALID_ADAPTER_CONFIGURATION (not silent empty success)
    await assert.rejects(
      () =>
        completeMonitoredDiscoveriesForRecording({
          recordingId: ctx.recordingId,
          persistence: { runTransaction: async (fn: any) => fn({}) } as any,
        }),
      (err: any) => err?.code === 'INVALID_ADAPTER_CONFIGURATION'
    );

    // H2: Simulated Firestore query failure in monitoredDiscoveryPersistence must propagate from completeMonitoredDiscoveriesForRecording
    const failingAdapter = {
      ...monitoredAdapter,
      async listDiscoveriesByRecording() {
        throw new Error('Simulated Firestore unavailability');
      },
    };
    await assert.rejects(
      () =>
        completeMonitoredDiscoveriesForRecording({
          recordingId: ctx.recordingId,
          persistence: failingAdapter,
        }),
      /Simulated Firestore unavailability/
    );

    // H3: Same failure inside completeIngestionJob must be observable (logged) without failing already-completed ingestion job
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };
    let completedJobAfterDiscFail: IngestionJob;
    try {
      const adapterWithFailingDiscovery: IngestionJobPersistenceAdapter = {
        runTransaction: (fn) => jobAdapter.runTransaction(fn),
        monitoredDiscoveryPersistence: failingAdapter,
      };
      completedJobAfterDiscFail = await completeIngestionJobWithProvenance({
        jobId: ctx.jobId,
        workerId: ctx.workerId,
        leaseGeneration: 1,
        result: {
          recordingId: ctx.recordingId,
          transcriptVersion: 1,
          transcriptionAttemptId: ctx.attemptId,
          leaseGeneration: 1,
        },
        expectedProvenance: {
          requireProvenance: true,
          recordingId: ctx.recordingId,
          contentHash: ctx.contentHash,
          transcriptionAttemptId: ctx.attemptId,
          leaseGeneration: 1,
        },
        persistence: adapterWithFailingDiscovery,
        now: new Date(),
      });
    } finally {
      console.warn = origWarn;
    }

    assert.equal(completedJobAfterDiscFail.status, 'completed', 'Ingestion job must stay completed when post-publish discovery sync fails');
    assert.equal(
      warnings.some((w) => w.includes('Error completing discoveries for recording') && w.includes(ctx.recordingId)),
      true,
      'Discovery completion failure must be logged observably'
    );
    const discSnap = await db.collection('monitoredSourceDiscoveries').doc(ctx.discoveryId).get();
    assert.equal(discSnap.data()?.status, 'enqueued', 'Discovery remains recoverable for worker retry');
    console.log('  [PASS] Test H: Persistence failures and invalid adapter config are observable and never silently succeed');
  }

  // Test J: Parent Monitored Source Existence & Tenant Ownership Enforcement
  {
    // J1: Missing parent monitored source is rejected (SOURCE_NOT_FOUND)
    const ctxMissing = await seedFullPipeline({ suffix: 'j1_nosrc', ts });
    await db.collection('monitoredSources').doc(ctxMissing.sourceId).delete();
    await assert.rejects(
      () =>
        completeDiscoveryWithPublicationGate({
          discoveryId: ctxMissing.discoveryId,
          persistence: monitoredAdapter,
          expectedFencingToken: ctxMissing.fencingToken,
          workerId: ctxMissing.workerId,
          expectedJobId: ctxMissing.jobId,
          expectedTranscriptionAttemptId: ctxMissing.attemptId,
          expectedContentHash: ctxMissing.contentHash,
          expectedTenant: { organizationId: ctxMissing.orgId, userId: ctxMissing.userId },
        }),
      (err: any) => err?.code === 'SOURCE_NOT_FOUND'
    );
    const discMissingSnap = await db.collection('monitoredSourceDiscoveries').doc(ctxMissing.discoveryId).get();
    assert.equal(discMissingSnap.data()?.status, 'enqueued', 'Discovery must stay uncompleted when parent source is missing');

    // J2: Parent source organizationId mismatch is rejected (TENANT_MISMATCH) without modifying source or discovery
    const ctxOrgMismatch = await seedFullPipeline({ suffix: 'j2_srcorg', ts });
    const otherOrgId = `org_foreign_${ts}`;
    await db.collection('monitoredSources').doc(ctxOrgMismatch.sourceId).set(
      { organizationId: otherOrgId },
      { merge: true }
    );
    const beforeOrgSrc = (await db.collection('monitoredSources').doc(ctxOrgMismatch.sourceId).get()).data()!;

    await assert.rejects(
      () =>
        completeDiscoveryWithPublicationGate({
          discoveryId: ctxOrgMismatch.discoveryId,
          persistence: monitoredAdapter,
          expectedFencingToken: ctxOrgMismatch.fencingToken,
          workerId: ctxOrgMismatch.workerId,
          expectedJobId: ctxOrgMismatch.jobId,
          expectedTranscriptionAttemptId: ctxOrgMismatch.attemptId,
          expectedContentHash: ctxOrgMismatch.contentHash,
          expectedTenant: { organizationId: ctxOrgMismatch.orgId, userId: ctxOrgMismatch.userId },
        }),
      (err: any) => err?.code === 'TENANT_MISMATCH'
    );
    assert.equal(
      (await db.collection('monitoredSourceDiscoveries').doc(ctxOrgMismatch.discoveryId).get()).data()?.status,
      'enqueued',
      'Discovery must stay uncompleted on parent source org mismatch'
    );
    assert.deepEqual(
      (await db.collection('monitoredSources').doc(ctxOrgMismatch.sourceId).get()).data(),
      beforeOrgSrc,
      'Foreign-org parent source must remain unmodified'
    );

    // J3: Parent source userId mismatch is rejected (TENANT_MISMATCH) without modifying source or discovery
    const ctxUserMismatch = await seedFullPipeline({ suffix: 'j3_srcuser', ts });
    const otherUserId = `user_foreign_${ts}`;
    await db.collection('monitoredSources').doc(ctxUserMismatch.sourceId).set(
      { userId: otherUserId },
      { merge: true }
    );
    const beforeUserSrc = (await db.collection('monitoredSources').doc(ctxUserMismatch.sourceId).get()).data()!;

    await assert.rejects(
      () =>
        completeDiscoveryWithPublicationGate({
          discoveryId: ctxUserMismatch.discoveryId,
          persistence: monitoredAdapter,
          expectedFencingToken: ctxUserMismatch.fencingToken,
          workerId: ctxUserMismatch.workerId,
          expectedJobId: ctxUserMismatch.jobId,
          expectedTranscriptionAttemptId: ctxUserMismatch.attemptId,
          expectedContentHash: ctxUserMismatch.contentHash,
          expectedTenant: { organizationId: ctxUserMismatch.orgId, userId: ctxUserMismatch.userId },
        }),
      (err: any) => err?.code === 'TENANT_MISMATCH'
    );
    assert.equal(
      (await db.collection('monitoredSourceDiscoveries').doc(ctxUserMismatch.discoveryId).get()).data()?.status,
      'enqueued',
      'Discovery must stay uncompleted on parent source user mismatch'
    );
    assert.deepEqual(
      (await db.collection('monitoredSources').doc(ctxUserMismatch.sourceId).get()).data(),
      beforeUserSrc,
      'Foreign-user parent source must remain unmodified'
    );

    console.log('  [PASS] Test J: Missing/mismatched parent monitored source ownership rejected without mutations');
  }

  console.log('\n🎉 All Priority 1 Ingestion-to-Discovery Completion Contract tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Ingestion-to-Discovery Completion Contract suite failed:', err);
  process.exit(1);
});
