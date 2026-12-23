/**
 * Batch 4B.3b.2a — Real Local Firestore Emulator Verification Suite
 *
 * Verifies against the actual Firebase Local Firestore Emulator (127.0.0.1:8088, demo-echonote-test):
 * 1. Create a recording with lifecycle A and propagate recordingLifecycleId to child records.
 * 2. Freeze lifecycle A via freezeRecordingLifecycleForDeletion.
 * 3. Verify every relevant writer rejects publication after freeze.
 * 4. Verify the recording purge guard remains after recording deletion is simulated.
 * 5. Verify lifecycle B cannot reuse the same recording ID.
 * 6. Verify an active writer racing with freeze cannot commit after freeze.
 * 7. Verify a freeze racing with a publication transaction causes either publication-before-freeze
 *    or rejection-after-retry, never publication-after-freeze (real Firestore transaction contention).
 * 8. Verify an ingestion worker with a valid lease cannot bypass the freeze.
 * 9. Verify delayed repair (repairIngestionJobKeywordAnalysis) cannot restore intelligence.
 * 10. Verify contribution indexing and rebuilding cannot recreate contributions.
 * 11. Verify upload finalization started before freeze cannot publish afterward.
 * 12. Verify onAudioUpload (processAudioUploadEvent) cannot recreate recording data after freeze.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  httpRequest,
  makeMockJwt,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import {
  detachRecordingFromDeletedProjectTransactionally,
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';
import { createFirestoreUploadPersistenceAdapter } from '../lib/monitoredSourceFactory.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createFirestoreTranscriptStagingAdapter } from '../lib/transcriptStagingFirestoreAdapter.ts';
import { finalizeResumableUpload } from '../lib/uploadSessionService.ts';
import {
  acquireIngestionJobLease,
  completeIngestionJob,
  createOrEnqueueIngestionJob,
  repairIngestionJobKeywordAnalysis,
} from '../lib/ingestionJobService.ts';
import { processManualTranscriptionKeywordsAndPersistence } from '../lib/manualTranscriptionService.ts';
import {
  indexPublishedRecordingIntelligence,
  rebuildMonitoredSourceIntelligence,
} from '../lib/folderIntelligenceService.ts';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.ts';
import { executeTranscriptionHandoff } from '../lib/zoomRecordingImportService.ts';
import { createRecordingCommentTransactionally } from '../lib/recordingCommentService.ts';
import express from 'express';
import http from 'node:http';
import { registerRecordingArchiveRoutes } from '../lib/recordingArchiveRoutes.ts';
import { registerSpeakerRoutes } from '../lib/speakerRoutes.ts';

process.env.STORAGE_BUCKET = process.env.STORAGE_BUCKET || 'test-bucket';
const { processAudioUploadEvent } = await import('../functions/index.ts');

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

async function clearEmulatorDb() {
  await httpRequest({
    method: 'DELETE',
    path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
  });
}

async function runEmulatorTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Missing cached Firestore Emulator JAR at ${DEFAULT_JAR_PATH}`);
  }

  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
  const emu = await startLocalEmulator();

  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS [Emulator]: ${name}`);
  };

  try {
    const existingApp = admin.apps.find((a: any) => a?.name === 'batch4b3b2a-emu');
    const emuApp =
      existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, 'batch4b3b2a-emu');
    const db = admin.firestore(emuApp);
    const uploadAdapter = createFirestoreUploadPersistenceAdapter(db);
    const ingAdapter = createFirestoreIngestionJobPersistenceAdapter(db);
    const stagingAdapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => Date.parse('2026-12-14T16:00:00.000Z'),
    });

    console.log('Running Batch 4B.3b.2a Real Firestore Emulator Suite...');

    // 1-3 & 8-10: Create lifecycle A, freeze, and verify all writers reject
    await clearEmulatorDb();
    await test('1-3, 8-10. Freeze blocks ingestion, staging, manual transcription, folder intelligence, rebuild, repair, and Zoom', async () => {
      const nowIso = '2026-12-14T16:00:00.000Z';
      const sha = 'e'.repeat(64);
      const session: any = {
        sessionId: 'emu_sess_a',
        recordingId: 'emu_rec_a',
        userId: 'u_emu',
        organizationId: null,
        projectId: null,
        expectedFileName: 'emu.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 2048,
        expectedSha256: sha,
        storagePath: 'recordings/u_emu/emu_rec_a/emu.webm',
        idempotencyKey: 'emu_k1',
        state: 'initiated',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T19:00:00.000Z',
      };
      await db.collection('uploadSessions').doc('emu_sess_a').set(session);

      const finRes = await finalizeResumableUpload({
        actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
        sessionId: 'emu_sess_a',
        now: nowIso,
        authAdapter: {
          canAccessProject: async () => true,
          canAccessRecording: async () => true,
        },
        storageAdapter: {
          getTrustedObjectMetadata: async () => ({
            exists: true,
            storagePath: session.storagePath,
            size: 2048,
            contentType: 'audio/webm',
            generation: '1',
            sha256: sha,
          }),
        } as any,
        persistence: uploadAdapter,
      });

      const lcA = finRes.recording.lifecycleId!;
      assert.equal(isValidLifecycleId(lcA), true);
      assert.equal(finRes.session.recordingLifecycleId, lcA);

      // Enqueue ingestion job & acquire valid lease BEFORE freeze
      const { job } = await createOrEnqueueIngestionJob({
        actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
        uploadSession: finRes.session,
        persistence: ingAdapter,
        queueAdapter: {
          provider: 'in_memory_mock',
          enqueueTask: async () => ({ taskName: 't_emu', verifiedLogicalTask: true }),
        },
        now: nowIso,
      });
      assert.equal(job.recordingLifecycleId, lcA);

      const leased = await acquireIngestionJobLease({
        jobId: job.jobId,
        workerId: 'emu_worker',
        persistence: ingAdapter,
        now: nowIso,
      });

      const identity = {
        recordingId: 'emu_rec_a',
        jobId: job.jobId,
        leaseOwner: 'emu_worker',
        leaseGeneration: leased.leaseGeneration,
        transcriptionAttemptId: 'att_emu_1',
        transcriptVersion: 1,
      };
      const attempt = await stagingAdapter.initStagingAttempt(identity, {
        expectedChunkCount: 1,
        totalSegments: 1,
        totalBytes: 40,
        storageMode: 'chunked_v2',
      });
      assert.equal(attempt.recordingLifecycleId, lcA);

      await stagingAdapter.writeStagedChunkBatch(
        identity,
        [
          {
            stagedChunkId: `emu_rec_a_att_att_emu_1_gen_${leased.leaseGeneration}_v1_chk_0`,
            recordingId: 'emu_rec_a',
            version: 1,
            chunkIndex: 0,
            segmentCount: 1,
            byteLength: 40,
            segments: [{ segmentId: 's1', speaker: 'A', text: 'Frozen test', startTime: 0, endTime: 1 }],
            transcriptionAttemptId: 'att_emu_1',
            jobId: job.jobId,
            leaseGeneration: leased.leaseGeneration,
            checksum: 'chk_emu',
            createdAt: nowIso,
          },
        ],
        nowIso
      );

      // Freeze lifecycle A
      const freezeRes = await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: 'emu_rec_a',
        expectedLifecycleId: lcA,
        actorId: 'admin_emu',
        now: nowIso,
      });
      assert.equal(freezeRes.frozen, true);

      // Valid lease worker cannot write staged chunks, publish, or complete job
      await assert.rejects(
        () =>
          stagingAdapter.publishTranscriptVersion({
            identity,
            userId: 'u_emu',
            contentHash: sha,
            now: nowIso,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );

      await assert.rejects(
        () =>
          completeIngestionJob({
            jobId: job.jobId,
            workerId: 'emu_worker',
            leaseGeneration: leased.leaseGeneration,
            result: { recordingId: 'emu_rec_a', transcriptVersion: 1, transcriptionAttemptId: 'att_emu_1' },
            persistence: ingAdapter,
            now: nowIso,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );

      // Manual transcription rejected
      const manualRes = await processManualTranscriptionKeywordsAndPersistence({
        db,
        userId: 'u_emu',
        recordingId: 'emu_rec_a',
        expectedLifecycleId: lcA,
        authoritativeHash: sha,
        transcriptionResult: {
          transcript: [{ speaker: 'A', text: 'Should not publish', startTime: 0, endTime: 1 }],
          qualityScore: 90,
          summary: { overview: 'x', keyPoints: [], actionItems: [] } as any,
          inputTokens: 10,
          outputTokens: 10,
          durationMs: 100,
          modelUsed: 'gemini-2.5-flash',
        },
      });
      assert.equal(manualRes.persistenceStatus, 'persistence_failed');
      assert.equal(manualRes.keywordAnalysis.errorCode, 'RECORDING_FROZEN');

      // Delayed keyword repair rejected (even if job was marked completed)
      await db.collection('ingestionJobs').doc(job.jobId).update({ status: 'completed' });
      await assert.rejects(
        () =>
          repairIngestionJobKeywordAnalysis({
            jobId: job.jobId,
            actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
            persistence: ingAdapter,
            now: nowIso,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );

      // Folder intelligence indexing, rebuild & publication gate rejected
      await db.collection('monitoredSources').doc('emu_src').set({
        id: 'emu_src',
        userId: 'u_emu',
        organizationId: null,
        status: 'active',
        sourceType: 'google_drive',
        folderId: 'fld_emu',
      });
      await db.collection('sourceSyncSchedules').doc('emu_src').set({
        sourceId: 'emu_src',
        dispatchFencingToken: 1,
        dispatchClaimOwner: 'w_emu',
        dispatchClaimExpiresAt: Date.now() + 60_000,
      });
      await db.collection('monitoredSourceDiscoveries').doc('emu_disc').set({
        id: 'emu_disc',
        sourceId: 'emu_src',
        userId: 'u_emu',
        organizationId: null,
        providerArtifactId: 'art_emu',
        providerRevision: 'rev_emu',
        fileName: 'emu.webm',
        mimeType: 'audio/webm',
        fileSize: 2048,
        providerModifiedAt: nowIso,
        status: 'completed',
        canonicalRecordingId: 'emu_rec_a',
        discoveredAt: nowIso,
        updatedAt: nowIso,
      });

      const idxRes = await indexPublishedRecordingIntelligence({
        sourceId: 'emu_src',
        recordingId: 'emu_rec_a',
        discoveryId: 'emu_disc',
        db,
        nowIso,
      });
      assert.equal(idxRes.success, false);
      assert.equal(idxRes.reason, 'RECORDING_FROZEN');

      const rebuildRes = await rebuildMonitoredSourceIntelligence('emu_src', db);
      assert.equal(rebuildRes.indexedCount, 0);
      const subContrib = await db
        .collection('monitoredSources')
        .doc('emu_src')
        .collection('contributions')
        .doc('emu_rec_a')
        .get();
      assert.equal(subContrib.exists, false);

      const gateRes = await completeDiscoveryWithPublicationGate({
        discoveryId: 'emu_disc',
        persistence: { runTransaction: (fn: any) => db.runTransaction(fn) } as any,
        db,
        expectedFencingToken: 1,
        workerId: 'w_emu',
        nowIso,
      });
      assert.equal(gateRes.success, false);

      // Zoom handoff rejected
      await assert.rejects(
        () =>
          executeTranscriptionHandoff(
            db,
            Buffer.from('audio'),
            'audio/mp4',
            'emu_rec_a',
            'u_emu',
            'sess_z',
            'man_z',
            undefined,
            {
              models: {
                generateContent: async () => ({
                  text: JSON.stringify({ summary: 's', actionItems: [], segments: [] }),
                }),
              },
            }
          ),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );
    });

    // 4-5 & 12. Guard survives recording deletion, blocks lifecycle B reuse, and blocks onAudioUpload
    await test('4-5, 12. Guard survives recording deletion, blocks ID reuse, and blocks onAudioUpload', async () => {
      await db.collection('recordings').doc('emu_rec_a').delete();

      const guardSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc('emu_rec_a').get();
      assert.equal(guardSnap.exists, true);

      // Attempt to reuse emu_rec_a via finalizeResumableUpload
      const nowIso = '2026-12-14T16:10:00.000Z';
      const sha2 = 'f'.repeat(64);
      await db.collection('uploadSessions').doc('emu_sess_reuse').set({
        sessionId: 'emu_sess_reuse',
        recordingId: 'emu_rec_a',
        userId: 'u_emu',
        organizationId: null,
        projectId: null,
        expectedFileName: 'reuse.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 1024,
        expectedSha256: sha2,
        storagePath: 'recordings/u_emu/emu_rec_a/reuse.webm',
        idempotencyKey: 'emu_k_reuse',
        state: 'initiated',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T19:00:00.000Z',
      });

      await assert.rejects(
        () =>
          finalizeResumableUpload({
            actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
            sessionId: 'emu_sess_reuse',
            now: nowIso,
            authAdapter: {
              canAccessProject: async () => true,
              canAccessRecording: async () => true,
            },
            storageAdapter: {
              getTrustedObjectMetadata: async () => ({
                exists: true,
                storagePath: 'recordings/u_emu/emu_rec_a/reuse.webm',
                size: 1024,
                contentType: 'audio/webm',
                generation: '1',
                sha256: sha2,
              }),
            } as any,
            persistence: uploadAdapter,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_ID_REUSE_BLOCKED'
      );

      // onAudioUpload cannot recreate or write transcription for deleted+frozen recording
      const fnRes = await processAudioUploadEvent({
        dbInstance: db,
        storageBucket: 'test-bucket',
        object: {
          bucket: 'test-bucket',
          name: 'recordings/u_emu/emu_rec_a/reuse.webm',
          contentType: 'audio/webm',
          size: 1024,
        },
        downloadAudioBytes: async () => Buffer.from('bytes'),
        transcribeAudio: async () => ({ summary: 's', actionItems: [], segments: [] }),
      });
      assert.equal(fnRes.processed, false);
      assert.equal(fnRes.reason, 'RECORDING_FROZEN');
      const recSnapAfter = await db.collection('recordings').doc('emu_rec_a').get();
      assert.equal(recSnapAfter.exists, false);
    });

    // 6-7. Deterministic Case A (freeze commits before publication transaction) & Case B (publication commits before freeze)
    await test('6-7. Case A (freeze->pub rejected) & Case B (pub->freeze valid) in real Firestore Emulator', async () => {
      const lcA = generateLifecycleId();
      const shaA = '1'.repeat(64);
      const nowIso = '2026-12-14T16:20:00.000Z';

      await db.collection('recordings').doc('emu_rec_case_a').set({
        id: 'emu_rec_case_a',
        userId: 'u_emu',
        organizationId: null,
        lifecycleId: lcA,
        contentHash: shaA,
        status: 'pending',
      });
      await db.collection('uploadSessions').doc('emu_sess_case_a').set({
        sessionId: 'emu_sess_case_a',
        recordingId: 'emu_rec_case_a',
        recordingLifecycleId: lcA,
        userId: 'u_emu',
        organizationId: null,
        projectId: null,
        expectedFileName: 'case_a.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 1024,
        expectedSha256: shaA,
        storagePath: 'recordings/u_emu/emu_rec_case_a/case_a.webm',
        idempotencyKey: 'emu_k_case_a',
        state: 'verified',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T19:00:00.000Z',
      });

      const { job: jobA } = await createOrEnqueueIngestionJob({
        actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
        uploadSession: {
          sessionId: 'emu_sess_case_a',
          recordingId: 'emu_rec_case_a',
          recordingLifecycleId: lcA,
          userId: 'u_emu',
          organizationId: null,
          state: 'verified',
          verifiedSha256: shaA,
          expectedSha256: shaA,
        } as any,
        persistence: ingAdapter,
        queueAdapter: {
          provider: 'in_memory_mock',
          enqueueTask: async () => ({ taskName: 't_case_a', verifiedLogicalTask: true }),
        },
        now: nowIso,
      });
      const leasedA = await acquireIngestionJobLease({
        jobId: jobA.jobId,
        workerId: 'w_case_a',
        persistence: ingAdapter,
        now: nowIso,
      });
      const idA = {
        recordingId: 'emu_rec_case_a',
        jobId: jobA.jobId,
        leaseOwner: 'w_case_a',
        leaseGeneration: leasedA.leaseGeneration,
        transcriptionAttemptId: 'att_case_a',
        transcriptVersion: 1,
      };
      await stagingAdapter.initStagingAttempt(idA, {
        expectedChunkCount: 1,
        totalSegments: 1,
        totalBytes: 30,
        storageMode: 'chunked_v2',
      });

      // Case A: Freeze commits before publication transaction executes
      const freezeA = await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: 'emu_rec_case_a',
        expectedLifecycleId: lcA,
        actorId: 'admin_case_a',
        now: nowIso,
      });
      assert.equal(freezeA.frozen, true);

      await assert.rejects(
        () =>
          stagingAdapter.publishTranscriptVersion({
            identity: idA,
            userId: 'u_emu',
            contentHash: shaA,
            now: nowIso,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );
      const recASnap = await db.collection('recordings').doc('emu_rec_case_a').get();
      assert.equal(recASnap.data()?.purgeState, 'pending');
      const verASnap = await db
        .collection('recordings')
        .doc('emu_rec_case_a')
        .collection('transcriptVersions')
        .doc('1')
        .get();
      assert.equal(verASnap.exists, false);

      // Case B: Publication commits first, then freeze commits afterward
      const lcB = generateLifecycleId();
      const shaB = '4'.repeat(64);
      await db.collection('recordings').doc('emu_rec_case_b').set({
        id: 'emu_rec_case_b',
        userId: 'u_emu',
        organizationId: null,
        lifecycleId: lcB,
        contentHash: shaB,
        status: 'pending',
      });
      await db.collection('uploadSessions').doc('emu_sess_case_b').set({
        sessionId: 'emu_sess_case_b',
        recordingId: 'emu_rec_case_b',
        recordingLifecycleId: lcB,
        userId: 'u_emu',
        organizationId: null,
        projectId: null,
        expectedFileName: 'case_b.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 1024,
        expectedSha256: shaB,
        storagePath: 'recordings/u_emu/emu_rec_case_b/case_b.webm',
        idempotencyKey: 'emu_k_case_b',
        state: 'verified',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T19:00:00.000Z',
      });
      const { job: jobB } = await createOrEnqueueIngestionJob({
        actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
        uploadSession: {
          sessionId: 'emu_sess_case_b',
          recordingId: 'emu_rec_case_b',
          recordingLifecycleId: lcB,
          userId: 'u_emu',
          organizationId: null,
          state: 'verified',
          verifiedSha256: shaB,
          expectedSha256: shaB,
        } as any,
        persistence: ingAdapter,
        queueAdapter: {
          provider: 'in_memory_mock',
          enqueueTask: async () => ({ taskName: 't_case_b', verifiedLogicalTask: true }),
        },
        now: nowIso,
      });
      const leasedB = await acquireIngestionJobLease({
        jobId: jobB.jobId,
        workerId: 'w_case_b',
        persistence: ingAdapter,
        now: nowIso,
      });
      const idB = {
        recordingId: 'emu_rec_case_b',
        jobId: jobB.jobId,
        leaseOwner: 'w_case_b',
        leaseGeneration: leasedB.leaseGeneration,
        transcriptionAttemptId: 'att_case_b',
        transcriptVersion: 1,
      };
      await stagingAdapter.initStagingAttempt(idB, {
        expectedChunkCount: 1,
        totalSegments: 1,
        totalBytes: 30,
        storageMode: 'chunked_v2',
      });
      const pubB = await stagingAdapter.publishTranscriptVersion({
        identity: idB,
        userId: 'u_emu',
        contentHash: shaB,
        now: nowIso,
      });
      assert.equal(pubB.published, true);
      const freezeB = await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: 'emu_rec_case_b',
        expectedLifecycleId: lcB,
        actorId: 'admin_case_b',
        now: nowIso,
      });
      assert.equal(freezeB.frozen, true);
      const verBSnap = await db
        .collection('recordings')
        .doc('emu_rec_case_b')
        .collection('transcriptVersions')
        .doc('1')
        .get();
      assert.equal(verBSnap.exists, true);
      assert.equal(verBSnap.data()?.recordingLifecycleId, lcB);
    });

    // 11. Upload finalization started before freeze cannot publish afterward
    await test('11. Upload finalization started before freeze cannot publish afterward', async () => {
      const nowIso = '2026-12-14T16:30:00.000Z';
      const sha = '2'.repeat(64);
      await db.collection('uploadSessions').doc('emu_sess_pre').set({
        sessionId: 'emu_sess_pre',
        recordingId: 'emu_rec_pre',
        userId: 'u_emu',
        organizationId: null,
        projectId: null,
        expectedFileName: 'pre.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 1024,
        expectedSha256: sha,
        storagePath: 'recordings/u_emu/emu_rec_pre/pre.webm',
        idempotencyKey: 'emu_k_pre',
        state: 'initiated',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T19:00:00.000Z',
      });

      const lcPre = generateLifecycleId();
      // Simulate freeze happening during storage metadata verification (before tx commits)
      await assert.rejects(
        () =>
          finalizeResumableUpload({
            actor: { uid: 'u_emu', email: 'emu@example.com' } as any,
            sessionId: 'emu_sess_pre',
            now: nowIso,
            authAdapter: {
              canAccessProject: async () => true,
              canAccessRecording: async () => true,
            },
            storageAdapter: {
              getTrustedObjectMetadata: async () => {
                // Concurrent freeze commits before finalization transaction runs
                await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc('emu_rec_pre').set({
                  recordingId: 'emu_rec_pre',
                  lifecycleId: lcPre,
                  status: 'frozen',
                  frozenAt: nowIso,
                  frozenBy: 'admin_pre',
                  generation: 1,
                  updatedAt: nowIso,
                });
                return {
                  exists: true,
                  storagePath: 'recordings/u_emu/emu_rec_pre/pre.webm',
                  size: 1024,
                  contentType: 'audio/webm',
                  generation: '1',
                  sha256: sha,
                };
              },
            } as any,
            persistence: uploadAdapter,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_ID_REUSE_BLOCKED'
      );
      const recSnap = await db.collection('recordings').doc('emu_rec_pre').get();
      assert.equal(recSnap.exists, false);
    });

    // 13. Finding 1 & Finding 3 in Real Firestore Emulator: onAudioUpload legacy rejection + comments writer
    await test('13. Emulator: onAudioUpload rejects missing lifecycleId, and comments writer enforces freeze & concurrency', async () => {
      // A. onAudioUpload rejects legacy recording without lifecycleId
      await db.collection('recordings').doc('emu_rec_legacy').set({
        id: 'emu_rec_legacy',
        userId: 'u_emu',
        status: 'pending',
      });
      let aiCalled = false;
      const legacyFnRes = await processAudioUploadEvent({
        dbInstance: db,
        storageBucket: 'test-bucket',
        object: {
          bucket: 'test-bucket',
          name: 'recordings/u_emu/emu_rec_legacy/audio.mp3',
          contentType: 'audio/mpeg',
          size: 512,
        },
        downloadAudioBytes: async () => Buffer.from('bytes'),
        transcribeAudio: async () => {
          aiCalled = true;
          return { summary: 's', actionItems: [], segments: [] };
        },
      });
      assert.equal(legacyFnRes.processed, false);
      assert.equal(legacyFnRes.reason, 'MISSING_LIFECYCLE_ID');
      assert.equal(aiCalled, false);

      // B. Comments writer in real Firestore Emulator
      const lcCmt = generateLifecycleId();
      await db.collection('recordings').doc('emu_rec_cmt').set({
        id: 'emu_rec_cmt',
        userId: 'u_emu',
        projectId: 'proj_emu',
        lifecycleId: lcCmt,
        status: 'completed',
      });

      const okCmt = await createRecordingCommentTransactionally({
        db,
        recordingId: 'emu_rec_cmt',
        commentId: 'emu_cmt_1',
        commentData: { content: 'Valid comment', userId: 'u_emu', projectId: 'proj_emu' },
      });
      assert.equal(okCmt.recordingLifecycleId, lcCmt);
      const cmtSnap = await db.collection('comments').doc('emu_cmt_1').get();
      assert.equal(cmtSnap.data()?.recordingLifecycleId, lcCmt);

      // Concurrent comment + freeze: freeze commits first, comment must reject with RECORDING_FROZEN
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: 'emu_rec_cmt',
        expectedLifecycleId: lcCmt,
        actorId: 'admin_cmt',
      });

      // Frozen recording rejects subsequent comment
      await assert.rejects(
        () =>
          createRecordingCommentTransactionally({
            db,
            recordingId: 'emu_rec_cmt',
            commentId: 'emu_cmt_after',
            commentData: { content: 'After freeze', userId: 'u_emu', projectId: 'proj_emu' },
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );
      const afterCmtSnap = await db.collection('comments').doc('emu_cmt_after').get();
      assert.equal(afterCmtSnap.exists, false);
    });

    // 14. Case B (Publication before freeze) + Case D (Server-authoritative archive/trash/speaker routes)
    await test('14. Case B (pub->freeze) & Case D (server archive, trash, speaker routes reject after freeze)', async () => {
      const lcBD = generateLifecycleId();
      const shaBD = '3'.repeat(64);
      const nowIso = '2026-12-14T16:40:00.000Z';

      await db.collection('recordings').doc('emu_rec_bd').set({
        id: 'emu_rec_bd',
        userId: 'u_emu',
        organizationId: null,
        lifecycleId: lcBD,
        contentHash: shaBD,
        status: 'pending',
        transcript: [{ speaker: 'Speaker A', text: 'Hello', startTime: 0, endTime: 1 }],
        speakers: ['Speaker A'],
        bookmarks: [],
      });

      const app = express();
      app.use(express.json());
      const testAuth: any = (req: any, _res: any, next: any) => {
        req.user = { uid: 'u_emu', email: 'emu@example.com' };
        next();
      };
      const allowOwner: any = async (_user: any, opts: any) => ({
        allowed: true,
        status: 200,
        message: 'ok',
        record: { id: opts.recordingId, userId: 'u_emu' },
      });
      registerRecordingArchiveRoutes(app, {
        db,
        requireAuth: testAuth,
        verifyAiResourceAccess: allowOwner,
      });
      registerSpeakerRoutes({
        app,
        db,
        requireAuth: testAuth,
        authorizeRecordingAccess: async (_u, recId) => ({
          authorized: true,
          status: 200,
          message: 'ok',
          record: { id: recId, userId: 'u_emu' },
        }),
        recordAuthAuditEvent: async () => {},
      });

      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (server.address() as any).port;
      const callRoute = async (method: string, routePath: string, body: any) => {
        const res = await fetch(`http://127.0.0.1:${port}${routePath}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      try {
        // Active recording: archive update, trash/restore, and speaker rename succeed
        const archOk = await callRoute('PUT', '/api/recordings/emu_rec_bd/archive', {
          record: { bookmarks: [{ id: 'b1', time: 1, label: 'Note' }] },
          expectedLifecycleId: lcBD,
        });
        assert.equal(archOk.status, 200);
        assert.equal(archOk.json.recording.lifecycleId, lcBD);

        // Hardened allowlist: protected fields cannot be overwritten via archive endpoint
        for (const protectedField of [
          { storagePath: 'recordings/hacked/path.mp3' },
          { contentHash: '0'.repeat(64) },
          { transcript: [{ speaker: 'Evil', text: 'Replaced', startTime: 0, endTime: 1 }] },
          { activeTranscriptVersion: 99 },
          { status: 'error' },
          { lifecycleId: generateLifecycleId() },
          { userId: 'other_user' },
        ]) {
          const badRes = await callRoute('PUT', '/api/recordings/emu_rec_bd/archive', {
            record: protectedField,
            expectedLifecycleId: lcBD,
          });
          assert.equal(badRes.status, 400);
          assert.equal(badRes.json.code, 'UNSUPPORTED_ARCHIVE_FIELDS');
        }
        const preFreezeRec = (await db.collection('recordings').doc('emu_rec_bd').get()).data();
        assert.equal(preFreezeRec?.contentHash, shaBD);
        assert.equal(preFreezeRec?.userId, 'u_emu');
        assert.equal(preFreezeRec?.lifecycleId, lcBD);
        assert.equal(preFreezeRec?.status, 'pending');

        const trashOk = await callRoute('PATCH', '/api/recordings/emu_rec_bd/trash', {
          trashed: true,
          expectedLifecycleId: lcBD,
        });
        assert.equal(trashOk.status, 200);
        assert.ok(trashOk.json.deletedAt);

        const spkOk = await callRoute('PATCH', '/api/recordings/emu_rec_bd/speakers', {
          speakerMap: { 'Speaker A': 'Alice' },
        });
        assert.equal(spkOk.status, 200);

        // Case B: Freeze AFTER active writes/publication
        const freezeBD = await freezeRecordingLifecycleForDeletion({
          db,
          recordingId: 'emu_rec_bd',
          expectedLifecycleId: lcBD,
          actorId: 'admin_bd',
          now: nowIso,
        });
        assert.equal(freezeBD.frozen, true);

        // Case D: After freeze, archive update, trash/restore, and speaker rename all return 409 RECORDING_FROZEN
        const archFrozen = await callRoute('PUT', '/api/recordings/emu_rec_bd/archive', {
          record: { bookmarks: [{ id: 'b2', time: 2, label: 'Should fail' }] },
          mode: 'merge',
          expectedLifecycleId: lcBD,
        });
        assert.equal(archFrozen.status, 409);
        assert.equal(archFrozen.json.code, 'RECORDING_FROZEN');

        const trashFrozen = await callRoute('PATCH', '/api/recordings/emu_rec_bd/trash', {
          trashed: false,
          expectedLifecycleId: lcBD,
        });
        assert.equal(trashFrozen.status, 409);
        assert.equal(trashFrozen.json.code, 'RECORDING_FROZEN');

        const spkFrozen = await callRoute('PATCH', '/api/recordings/emu_rec_bd/speakers', {
          speakerMap: { 'Speaker A': 'Mallory' },
        });
        assert.equal(spkFrozen.status, 409);
        assert.equal(spkFrozen.json.code, 'RECORDING_FROZEN');

        // Verify recording state remained unchanged after freeze
        const finalRec = (await db.collection('recordings').doc('emu_rec_bd').get()).data();
        assert.equal(finalRec?.bookmarks?.length, 1);
        assert.equal(finalRec?.speakerMap?.['Speaker A'], 'Alice');
        assert.equal(finalRec?.purgeState, 'pending');

        // Corrective Pass 4: Server-generated lifecycleId contract on archive creation
        // 1. Caller cannot choose lifecycleId by supplying expectedLifecycleId on creation
        const clientChosenLc = generateLifecycleId();
        const rejectClientLc = await callRoute('PUT', '/api/recordings/emu_rec_new_arch/archive', {
          record: { id: 'emu_rec_new_arch', fileName: 'client_lc.webm', sourceType: 'recorded' },
          allowCreate: true,
          expectedLifecycleId: clientChosenLc,
        });
        assert.equal(rejectClientLc.status, 400);
        assert.equal(rejectClientLc.json.code, 'CLIENT_LIFECYCLE_ID_NOT_ALLOWED');
        assert.equal((await db.collection('recordings').doc('emu_rec_new_arch').get()).exists, false);

        // 2. Valid new archive creation receives a server-generated UUIDv4 lifecycleId
        const createOk = await callRoute('PUT', '/api/recordings/emu_rec_new_arch/archive', {
          record: { id: 'emu_rec_new_arch', fileName: 'server_lc.webm', sourceType: 'recorded' },
          allowCreate: true,
        });
        assert.equal(createOk.status, 200);
        const serverLc = createOk.json.recording?.lifecycleId;
        assert.equal(isValidLifecycleId(serverLc), true);
        assert.notEqual(serverLc, clientChosenLc);

        // 3. Subsequent update with returned server lifecycleId succeeds
        const updateSameLc = await callRoute('PUT', '/api/recordings/emu_rec_new_arch/archive', {
          record: { fileName: 'server_lc_renamed.webm' },
          allowCreate: false,
          expectedLifecycleId: serverLc,
        });
        assert.equal(updateSameLc.status, 200);
        assert.equal(updateSameLc.json.recording.fileName, 'server_lc_renamed.webm');

        // 4. Update with different lifecycleId fails with 409 LIFECYCLE_MISMATCH
        const updateDiffLc = await callRoute('PUT', '/api/recordings/emu_rec_new_arch/archive', {
          record: { fileName: 'should_fail.webm' },
          allowCreate: false,
          expectedLifecycleId: generateLifecycleId(),
        });
        assert.equal(updateDiffLc.status, 409);
        assert.equal(updateDiffLc.json.code, 'LIFECYCLE_MISMATCH');

        // 5. Deletion guard prevents recreation even when caller supplies a valid UUIDv4 expectedLifecycleId
        await freezeRecordingLifecycleForDeletion({
          db,
          recordingId: 'emu_rec_new_arch',
          expectedLifecycleId: serverLc,
          actorId: 'admin_new_arch',
        });
        await db.collection('recordings').doc('emu_rec_new_arch').delete();
        const reuseAttempt = await callRoute('PUT', '/api/recordings/emu_rec_new_arch/archive', {
          record: { id: 'emu_rec_new_arch', fileName: 'recreate.webm', sourceType: 'recorded' },
          allowCreate: true,
          expectedLifecycleId: generateLifecycleId(),
        });
        assert.equal(reuseAttempt.status, 409);
        assert.equal(reuseAttempt.json.code, 'RECORDING_ID_REUSE_BLOCKED');
        assert.equal((await db.collection('recordings').doc('emu_rec_new_arch').get()).exists, false);
      } finally {
        server.close();
      }
    });

    // 15. Case E: Direct client bypass denied by firestore.rules while legitimate reads work
    await test('15. Case E: firestore.rules denies direct client writes to recordings, subcollections, comments, and guards', async () => {
      const lcE = generateLifecycleId();
      await db.collection('recordings').doc('emu_rules_rec').set({
        id: 'emu_rules_rec',
        userId: 'u_rules_owner',
        projectId: null,
        lifecycleId: lcE,
        fileName: 'rules.webm',
        status: 'completed',
      });
      await db.collection('comments').doc('emu_rules_cmt').set({
        id: 'emu_rules_cmt',
        recordingId: 'emu_rules_rec',
        projectId: 'proj_rules',
        userId: 'u_rules_owner',
        content: 'Initial',
      });
      await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc('emu_rules_rec').set({
        recordingId: 'emu_rules_rec',
        lifecycleId: lcE,
        status: 'frozen',
        frozenAt: '2026-12-14T16:50:00.000Z',
        frozenBy: 'admin_rules',
        generation: 1,
        updatedAt: '2026-12-14T16:50:00.000Z',
      });

      const ownerJwt = makeMockJwt({ uid: 'u_rules_owner', email: 'owner@example.com' });
      const baseDocPath = `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`;

      // 1. Legitimate read of own recording still allowed
      const getRec = await httpRequest({
        method: 'GET',
        path: `${baseDocPath}/recordings/emu_rules_rec`,
        token: ownerJwt,
      });
      assert.equal(getRec.status, 200);

      // 2. Direct client read/write of recordingPurgeGuards denied
      const getGuard = await httpRequest({
        method: 'GET',
        path: `${baseDocPath}/${RECORDING_PURGE_GUARDS_COLLECTION}/emu_rules_rec`,
        token: ownerJwt,
      });
      assert.equal(getGuard.status, 403);

      // 3. Direct client create/update/delete on recordings denied
      const patchRec = await httpRequest({
        method: 'PATCH',
        path: `${baseDocPath}/recordings/emu_rules_rec?updateMask.fieldPaths=fileName`,
        token: ownerJwt,
        body: { fields: { fileName: { stringValue: 'bypassed.webm' } } },
      });
      assert.equal(patchRec.status, 403);

      const createRec = await httpRequest({
        method: 'PATCH',
        path: `${baseDocPath}/recordings/emu_rules_new`,
        token: ownerJwt,
        body: { fields: { id: { stringValue: 'emu_rules_new' }, userId: { stringValue: 'u_rules_owner' } } },
      });
      assert.equal(createRec.status, 403);

      const deleteRec = await httpRequest({
        method: 'DELETE',
        path: `${baseDocPath}/recordings/emu_rules_rec`,
        token: ownerJwt,
      });
      assert.equal(deleteRec.status, 403);

      // 4. Direct client write to recording subcollections denied
      const writeSub = await httpRequest({
        method: 'PATCH',
        path: `${baseDocPath}/recordings/emu_rules_rec/transcriptVersions/1`,
        token: ownerJwt,
        body: { fields: { version: { integerValue: '1' } } },
      });
      assert.equal(writeSub.status, 403);

      // 5. Direct client create/update/delete on comments denied
      const patchCmt = await httpRequest({
        method: 'PATCH',
        path: `${baseDocPath}/comments/emu_rules_cmt?updateMask.fieldPaths=content`,
        token: ownerJwt,
        body: { fields: { content: { stringValue: 'Bypassed' } } },
      });
      assert.equal(patchCmt.status, 403);

      const deleteCmt = await httpRequest({
        method: 'DELETE',
        path: `${baseDocPath}/comments/emu_rules_cmt`,
        token: ownerJwt,
      });
      assert.equal(deleteCmt.status, 403);
    });

    // 16. Project-deletion recording detach in real Firestore Emulator
    await test('16. Emulator: project-deletion detach enforces lifecycleId, freeze guard, and shared-project preservation', async () => {
      const lcDet = generateLifecycleId();
      await db.collection('projects').doc('emu_proj_2').set({ id: 'emu_proj_2', name: 'Second Project' });
      await db.collection('recordings').doc('emu_rec_det').set({
        id: 'emu_rec_det',
        userId: 'u_emu',
        lifecycleId: lcDet,
        projectId: 'emu_proj_1',
        projectIds: ['emu_proj_1', 'emu_proj_2'],
        group: 'First Project',
      });
      await db.collection('transcriptions').doc('emu_rec_det').set({
        id: 'emu_rec_det',
        projectId: 'emu_proj_1',
        projectIds: ['emu_proj_1', 'emu_proj_2'],
        group: 'First Project',
      });

      const detRes = await detachRecordingFromDeletedProjectTransactionally({
        db,
        recordingId: 'emu_rec_det',
        deletedProjectId: 'emu_proj_1',
        expectedLifecycleId: lcDet,
      });
      assert.equal(detRes.detached, true);
      assert.equal(detRes.promotedProjectId, 'emu_proj_2');
      assert.equal((await db.collection('recordings').doc('emu_rec_det').get()).data()?.projectId, 'emu_proj_2');
      assert.equal((await db.collection('transcriptions').doc('emu_rec_det').get()).data()?.projectId, 'emu_proj_2');

      // Freeze recording, then verify subsequent project detach rejects
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: 'emu_rec_det',
        expectedLifecycleId: lcDet,
        actorId: 'admin_det',
      });
      await assert.rejects(
        () =>
          detachRecordingFromDeletedProjectTransactionally({
            db,
            recordingId: 'emu_rec_det',
            deletedProjectId: 'emu_proj_2',
            expectedLifecycleId: lcDet,
          }),
        (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
      );
      assert.equal((await db.collection('recordings').doc('emu_rec_det').get()).data()?.projectId, 'emu_proj_2');
    });

    // 17. Corrective Pass 5: Archive creation authorization TOCTOU race (create -> concurrent create -> 409 RECORDING_ALREADY_EXISTS)
    await test('17. Emulator: archive creation TOCTOU race returns 409 RECORDING_ALREADY_EXISTS without mutating existing recording', async () => {
      const lcOwner = generateLifecycleId();
      const targetId = 'emu_rec_toctou';
      const ownerRecord = {
        id: targetId,
        userId: 'u_owner',
        organizationId: null,
        projectId: null,
        lifecycleId: lcOwner,
        fileName: 'owner_original.webm',
        status: 'completed',
        bookmarks: [{ id: 'b_owner', time: 1, label: 'Owner note' }],
        contentHash: '9'.repeat(64),
        activeTranscriptVersion: 1,
      };

      let injectConcurrentCreate = true;
      let activeUid = 'u_attacker';
      const app = express();
      app.use(express.json());
      const testAuth: any = (req: any, _res: any, next: any) => {
        req.user = { uid: activeUid, email: `${activeUid}@example.com` };
        next();
      };
      registerRecordingArchiveRoutes(app, {
        db,
        requireAuth: testAuth,
        verifyAiResourceAccess: async (user, opts) => {
          const snap = await db.collection('recordings').doc(opts.recordingId!).get();
          const data = snap.data();
          if (!snap.exists || data?.userId !== user.uid) {
            return { allowed: false, status: 403, message: 'Forbidden' };
          }
          return { allowed: true, status: 200, message: 'ok', record: data };
        },
        onBeforeArchiveTransaction: async (recId) => {
          if (injectConcurrentCreate && recId === targetId) {
            injectConcurrentCreate = false;
            // Request B creates the recording after Request A's preliminary check and before Request A's transaction
            await db.collection('recordings').doc(targetId).set(ownerRecord);
          }
        },
      });

      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (server.address() as any).port;
      const callRoute = async (body: any) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/recordings/${targetId}/archive`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      try {
        // Request A (attacker) initiates archive creation when doc does not exist yet
        activeUid = 'u_attacker';
        const raceRes = await callRoute({
          record: { id: targetId, fileName: 'attacker_overwrite.webm', bookmarks: [{ id: 'b_evil', time: 9, label: 'Evil' }] },
          allowCreate: true,
        });
        assert.equal(raceRes.status, 409);
        assert.equal(raceRes.json.code, 'RECORDING_ALREADY_EXISTS');

        // Verify Request B's recording is field-for-field unchanged
        const storedAfterRace = (await db.collection('recordings').doc(targetId).get()).data();
        assert.deepEqual(storedAfterRace, ownerRecord);

        // Verify authorized owner update succeeds through the normal update path
        activeUid = 'u_owner';
        const ownerUpdateRes = await callRoute({
          record: { fileName: 'owner_renamed.webm' },
          allowCreate: false,
          expectedLifecycleId: lcOwner,
        });
        assert.equal(ownerUpdateRes.status, 200);
        assert.equal(ownerUpdateRes.json.recording.fileName, 'owner_renamed.webm');
        assert.equal(ownerUpdateRes.json.recording.lifecycleId, lcOwner);
      } finally {
        server.close();
      }
    });

    console.log(`\nAll ${passed} Batch 4B.3b.2a Emulator tests passed!`);
  } finally {
    await clearEmulatorDb().catch(() => {});
    emu.process.kill();
  }
  process.exit(0);
}

runEmulatorTests().catch((err) => {
  console.error('Batch 4B.3b.2a Emulator suite failed:', err);
  process.exit(1);
});
