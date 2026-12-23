/**
 * tests/test_phase2_transcription_accounting_emulator.ts
 *
 * Firebase Emulator-backed integration suite for Phase 2 Transcription-Minute Accounting:
 * - C. Google Drive asynchronous ingestion processor + quota accounting
 * - D. Manual transcription coordinator + idempotency + uncertain outcome preservation
 * - E. Zoom Cloud Recording import + unmapped host deferral + duplicate zero-charge
 * - F. Recovery & reconciliation lifecycle via /api/internal/workers/quota/reap & /reconcile
 *
 * Authenticity: Uses real Firebase Firestore Emulator (no mock DB) + mock Gemini/storage boundaries.
 */

import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { db } from '../lib/firebaseAdmin.ts';
import {
  deriveLateEvidenceKey,
  deriveQuotaReservationKey,
  QUOTA_LATE_EVIDENCE_COLLECTION,
  QUOTA_RESERVATIONS_COLLECTION,
  TranscriptionQuotaService,
} from '../lib/transcriptionQuotaService.ts';
import { executeMeteredTranscription } from '../lib/transcriptionQuotaCoordinator.ts';
import { createTranscriptionIngestionProcessor } from '../lib/transcriptionIngestionProcessor.ts';
import { createInMemoryTranscriptStagingAdapter } from '../lib/transcriptStagingService.ts';
import { importZoomRecording } from '../lib/zoomRecordingImportService.ts';
import { registerQuotaReaperRoutes } from '../lib/quotaReaperRoutes.ts';
import type { IngestionJob, Recording } from '../types.ts';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
    failed++;
  }
}

function makeMockGeminiResponse(text = 'Hello world') {
  return {
    text: JSON.stringify({
      transcript: [{ speaker: 'Speaker 1', text, startTime: 0, endTime: 2 }],
      qualityScore: 95,
      summary: { mainTopic: 'Test', keyPoints: ['Point 1'], decisions: [], actionItems: [] },
      detectedLanguage: 'English',
    }),
    usageMetadata: {
      promptTokenCount: 120,
      candidatesTokenCount: 45,
      totalTokenCount: 165,
    },
  };
}

async function seedEmulatorUser(userId: string, overrides: Record<string, any> = {}) {
  await db.collection('users').doc(userId).set({
    uid: userId,
    email: `${userId}@example.com`,
    plan: 'pro',
    monthlyMinuteLimit: 60,
    monthlyMinutesUsed: 0,
    minuteTopupBalance: 0,
    extraMinutes: 0,
    transcriptionReservedMinutes: 0,
    minutesUsed: 0,
    ...overrides,
  });
}

async function cleanupDocs(paths: Array<[string, string]>) {
  for (const [col, docId] of paths) {
    await db.collection(col).doc(docId).delete().catch(() => {});
  }
}

async function main() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error('FIRESTORE_EMULATOR_HOST must be set to run Phase 2 emulator integration tests.');
  }
  process.env.ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID || 'test-zoom-client-id';
  process.env.ZOOM_CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET || 'test-zoom-secret';
  process.env.ZOOM_ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID || 'test-zoom-account-id';

  console.log('================================================================================');
  console.log('EchoNote Phase 2: Firebase Emulator Transcription Accounting Integration Suite');
  console.log(`FIRESTORE_EMULATOR_HOST=${process.env.FIRESTORE_EMULATOR_HOST}`);
  console.log('================================================================================');

  const quotaService = new TranscriptionQuotaService(db as any);
  const runId = crypto.randomBytes(4).toString('hex');
  const createdDocs: Array<[string, string]> = [];

  try {
    // =========================================================================
    // C. Google Drive Asynchronous Ingestion + Quota Accounting
    // =========================================================================

    await runTest('C1. Drive ingestion: reserves, heartbeats, calls Gemini, and settles 3 mins for 125s audio', async () => {
      const userId = `p2_drv_u1_${runId}`;
      const jobId = `p2_drv_j1_${runId}`;
      const recId = `p2_drv_r1_${runId}`;
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, `ing_${jobId}`)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 5 });

      const audioBuf = Buffer.from('fake-wav-bytes-for-test');
      const contentHash = crypto.createHash('sha256').update(audioBuf).digest('hex');
      const nowIso = new Date().toISOString();

      const job: IngestionJob = {
        schemaVersion: 1,
        uploadSessionId: 'sess_test',
        dispatchStatus: 'dispatched',
        nextAttemptAt: nowIso,
        jobId,
        recordingId: recId,
        userId,
        organizationId: null,
        jobType: 'audio_transcription',
        status: 'processing',
        attemptCount: 1,
        maxAttempts: 5,
        idempotencyKey: `idem_${jobId}`,
        contentHash,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const recording: Recording = {
        id: recId,
        userId,
        fileName: 'clip.wav',
        storagePath: `recordings/${userId}/${recId}/clip.wav`,
        contentHash,
        fileSize: audioBuf.length,
        mimeType: 'audio/wav',
        status: 'queued',
        createdAt: nowIso,
        updatedAt: nowIso,
      } as any;

      let geminiCalls = 0;
      const stagingAdapter = createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, job]]),
        recordings: new Map([[recording.id, recording as any]]),
      });
      const processor = createTranscriptionIngestionProcessor({
        entityLookup: {
          getJob: async () => job,
          getRecording: async () => recording as any,
        },
        audioLoader: {
          loadAudio: async () => ({
            buffer: audioBuf,
            size: audioBuf.length,
            storagePath: recording.storagePath!,
            normalizedMimeType: 'audio/wav',
          }),
        },
        stagingAdapter,
        geminiClient: {
          models: {
            generateContent: async () => {
              geminiCalls++;
              return makeMockGeminiResponse('Drive test');
            },
          },
        },
        quotaService,
        audioDurationProber: async () => ({ durationSeconds: 125 }),
      });

      const res = await processor.process({ job, workerId: 'worker-1', leaseGeneration: 1 });
      assert.strictEqual(res.outcome, 'completed');
      assert.strictEqual(geminiCalls, 1);
      assert.strictEqual((recording as any).activeTranscriptVersion, 1);

      const userSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(userSnap.data()?.monthlyMinutesUsed, 8); // 5 + ceil(125/60)=3
      assert.strictEqual(userSnap.data()?.transcriptionReservedMinutes, 0);
    });

    await runTest('C2. Drive ingestion: insufficient quota blocks Gemini (0 calls) and already-published incurs 0 charge', async () => {
      const userId = `p2_drv_u2_${runId}`;
      const jobId = `p2_drv_j2_${runId}`;
      const recId = `p2_drv_r2_${runId}`;
      createdDocs.push(['users', userId]);
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 10, monthlyMinutesUsed: 9 }); // 1 min left

      const audioBuf = Buffer.from('fake-wav-2');
      const contentHash = crypto.createHash('sha256').update(audioBuf).digest('hex');
      const nowIso = new Date().toISOString();

      const job: IngestionJob = {
        schemaVersion: 1,
        uploadSessionId: 'sess_test',
        dispatchStatus: 'dispatched',
        nextAttemptAt: nowIso,
        jobId,
        recordingId: recId,
        userId,
        organizationId: null,
        jobType: 'audio_transcription',
        status: 'processing',
        attemptCount: 1,
        maxAttempts: 5,
        idempotencyKey: `idem_${jobId}`,
        contentHash,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const recording: Recording = {
        id: recId,
        userId,
        fileName: 'clip.wav',
        storagePath: `recordings/${userId}/${recId}/clip.wav`,
        contentHash,
        fileSize: audioBuf.length,
        mimeType: 'audio/wav',
        status: 'queued',
        createdAt: nowIso,
        updatedAt: nowIso,
      } as any;

      let geminiCalls = 0;
      let activeTranscript: any = null;
      const baseStaging2 = createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, job]]),
        recordings: new Map([[recording.id, recording as any]]),
      });
      const stagingAdapter2 = {
        ...baseStaging2,
        getPublishedVersionMetadata: async (rid: string, ver: number) =>
          activeTranscript ? activeTranscript : baseStaging2.getPublishedVersionMetadata(rid, ver),
      };
      const processor = createTranscriptionIngestionProcessor({
        entityLookup: {
          getJob: async () => job,
          getRecording: async () => recording as any,
        },
        audioLoader: {
          loadAudio: async () => ({
            buffer: audioBuf,
            size: audioBuf.length,
            storagePath: recording.storagePath!,
            normalizedMimeType: 'audio/wav',
          }),
        },
        stagingAdapter: stagingAdapter2 as any,
        geminiClient: {
          models: {
            generateContent: async () => {
              geminiCalls++;
              return makeMockGeminiResponse();
            },
          },
        },
        quotaService,
        audioDurationProber: async () => ({ durationSeconds: 180 }), // needs 3 mins, only 1 left
      });

      const blocked = await processor.process({ job, workerId: 'worker-1', leaseGeneration: 1 });
      assert.strictEqual(blocked.outcome, 'permanent_failure');
      assert.strictEqual(blocked.errorCode, 'INSUFFICIENT_QUOTA');
      assert.strictEqual(geminiCalls, 0);

      // Now simulate already-published transcript recovery -> 0 quota charge, 0 Gemini calls
      // First genuinely publish with sufficient quota, then drop user quota to 0 and retry!
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });
      const pubRes = await processor.process({ job, workerId: 'worker-1', leaseGeneration: 1 });
      assert.strictEqual(pubRes.outcome, 'completed');
      assert.strictEqual(geminiCalls, 1);
      assert.strictEqual((await db.collection('users').doc(userId).get()).data()?.monthlyMinutesUsed, 3);

      // Now user has 0 remaining minutes, and job is retried -> already-published short-circuits with 0 Gemini & 0 charge
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 3, monthlyMinutesUsed: 3 });
      const recovered = await processor.process({ job, workerId: 'worker-1', leaseGeneration: 1 });
      assert.strictEqual(recovered.outcome, 'completed');
      assert.strictEqual(geminiCalls, 1);
      const userSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(userSnap.data()?.monthlyMinutesUsed, 3);
    });

    await runTest('C3. Drive ingestion: lease loss during Gemini -> records late evidence & second worker cannot repeat', async () => {
      const userId = `p2_drv_u3_${runId}`;
      const jobId = `p2_drv_j3_${runId}`;
      const recId = `p2_drv_r3_${runId}`;
      const resId = `ing_${jobId}`;
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, resId)],
        [QUOTA_LATE_EVIDENCE_COLLECTION, deriveLateEvidenceKey(userId, resId)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const audioBuf = Buffer.from('fake-wav-3');
      const contentHash = crypto.createHash('sha256').update(audioBuf).digest('hex');
      const nowIso = new Date().toISOString();
      const job: IngestionJob = {
        schemaVersion: 1,
        uploadSessionId: 'sess_test',
        dispatchStatus: 'dispatched',
        nextAttemptAt: nowIso,
        jobId,
        recordingId: recId,
        userId,
        organizationId: null,
        jobType: 'audio_transcription',
        status: 'processing',
        attemptCount: 1,
        maxAttempts: 5,
        idempotencyKey: `idem_${jobId}`,
        contentHash,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const recording: Recording = {
        id: recId,
        userId,
        fileName: 'clip.wav',
        storagePath: `recordings/${userId}/${recId}/clip.wav`,
        contentHash,
        fileSize: audioBuf.length,
        mimeType: 'audio/wav',
        status: 'queued',
        createdAt: nowIso,
        updatedAt: nowIso,
      } as any;

      let leaseCheckCount = 0;
      let geminiCalls = 0;
      const baseStaging3 = createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, job]]),
        recordings: new Map([[recording.id, recording as any]]),
      });
      const stagingAdapter3 = {
        ...baseStaging3,
        validateWorkerLease: async () => {
          leaseCheckCount++;
          // Valid before Gemini (checks 1, 2, and preInferenceCheck = 3), lost after Gemini (check 4)!
          return leaseCheckCount <= 3;
        },
      };
      const processor = createTranscriptionIngestionProcessor({
        entityLookup: { getJob: async () => job, getRecording: async () => recording as any },
        audioLoader: {
          loadAudio: async () => ({
            buffer: audioBuf,
            size: audioBuf.length,
            storagePath: recording.storagePath!,
            normalizedMimeType: 'audio/wav',
          }),
        },
        stagingAdapter: stagingAdapter3 as any,
        geminiClient: {
          models: {
            generateContent: async () => {
              geminiCalls++;
              // Simulate scavenger rotating reservation to recovery_required while Gemini was running
              const key = deriveQuotaReservationKey(userId, resId);
              await db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(key).update({
                status: 'recovery_required',
                operationId: 'rotated-op-id',
                recoveryGeneration: 1,
              });
              return makeMockGeminiResponse('Late completion');
            },
          },
        },
        quotaService,
        audioDurationProber: async () => ({ durationSeconds: 95 }), // 2 mins
      });

      const res1 = await processor.process({ job, workerId: 'worker-1', leaseGeneration: 1 });
      assert.strictEqual(res1.outcome, 'retryable_failure');
      assert.strictEqual(geminiCalls, 1);

      // Verify late completion evidence was persisted in Firestore Emulator
      const evSnap = await db.collection(QUOTA_LATE_EVIDENCE_COLLECTION).doc(deriveLateEvidenceKey(userId, resId)).get();
      assert.strictEqual(evSnap.exists, true);
      assert.strictEqual(evSnap.data()?.billableMinutes, 2);

      // Second worker retrying the same job must NOT invoke Gemini again while reservation is recovery_required
      leaseCheckCount = 0;
      const res2 = await processor.process({ job: { ...job, attemptCount: 2, leaseGeneration: 2 }, workerId: 'worker-2', leaseGeneration: 2 });
      assert.strictEqual(res2.outcome, 'retryable_failure');
      assert.strictEqual(res2.errorCode, 'RESERVATION_IN_RECOVERY');
      assert.strictEqual(geminiCalls, 1); // still 1!
    });

    // =========================================================================
    // D. Manual Transcription Coordinator (Idempotency & Uncertain Outcomes)
    // =========================================================================

    await runTest('D1. Manual flow: settles once, blocks duplicate retry, and preserves uncertain failure', async () => {
      const userId = `p2_man_u1_${runId}`;
      const resIdOk = `manual_ok_${runId}`;
      const resIdUnc = `manual_unc_${runId}`;
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, resIdOk)],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, resIdUnc)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 30, monthlyMinutesUsed: 0 });

      let geminiCalls = 0;
      const first = await executeMeteredTranscription({
        quotaService,
        userId,
        reservationId: resIdOk,
        audioDurationSeconds: 61, // 2 mins
        runInference: async () => {
          geminiCalls++;
          return makeMockGeminiResponse('Manual');
        },
      });
      assert.strictEqual(first.ok, true);
      assert.strictEqual(geminiCalls, 1);

      // Duplicate retry with same reservationId -> recovers checkpoint without calling Gemini or charging again
      const dup = await executeMeteredTranscription({
        quotaService,
        userId,
        reservationId: resIdOk,
        audioDurationSeconds: 61,
        runInference: async () => {
          geminiCalls++;
          return makeMockGeminiResponse('Manual');
        },
      });
      assert.strictEqual(dup.ok, true);
      assert.strictEqual(dup.recoveredFromCheckpoint, true);
      assert.strictEqual(dup.alreadySettled, true);
      assert.strictEqual(geminiCalls, 1);

      // Uncertain Gemini timeout -> preserves reserved minutes in inference_in_flight
      const unc = await executeMeteredTranscription({
        quotaService,
        userId,
        reservationId: resIdUnc,
        audioDurationSeconds: 120, // 2 mins
        runInference: async () => {
          throw new Error('Socket hangup mid-inference');
        },
      });
      assert.strictEqual(unc.ok, false);
      assert.strictEqual(unc.preservedForRecovery, true);
      const uSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(uSnap.data()?.monthlyMinutesUsed, 2);
      assert.strictEqual(uSnap.data()?.transcriptionReservedMinutes, 2);
    });

    // =========================================================================
    // E. Zoom Import (Mapped Billing, Unmapped Host Hold, Duplicate Zero-Charge)
    // =========================================================================

    await runTest('E1. Zoom import: unmapped host stores recording without Gemini/quota; mapped host bills accurately', async () => {
      const userId = `p2_zm_u1_${runId}`;
      const unmappedExtId = `zm_ext_unmapped_${runId}`;
      const mappedExtId = `zm_ext_mapped_${runId}`;
      const unmappedJobId = `zoom_imp_${unmappedExtId}_f1`;
      const mappedJobId = `zoom_imp_${mappedExtId}_f2`;
      createdDocs.push(
        ['users', userId],
        ['zoom_import_jobs', unmappedJobId],
        ['zoom_import_jobs', mappedJobId],
        ['recordings', `zoom_rec_${unmappedExtId}`],
        ['recordings', `zoom_rec_${mappedExtId}`],
        ['meetingSessions', `zoom_sess_${unmappedExtId}`],
        ['meetingSessions', `zoom_sess_${mappedExtId}`],
        ['provenanceManifests', `zoom_prov_${unmappedExtId}`],
        ['provenanceManifests', `zoom_prov_${mappedExtId}`],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, `zoom_${mappedJobId}`)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const audioBuf = Buffer.from('zoom-audio-bytes-1');
      let geminiCalls = 0;
      const mockFetch = async (url: any) => {
        if (String(url).includes('oauth/token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'test-zoom-token', expires_in: 3600 }),
          } as any;
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'audio/mp4']]) as any,
          arrayBuffer: async () => audioBuf.buffer.slice(audioBuf.byteOffset, audioBuf.byteOffset + audioBuf.byteLength),
        } as any;
      };

      const mockBucket = {
        file: () => ({
          save: async () => {},
          download: async () => [audioBuf] as [Buffer],
        }),
      };

      // 1. Unmapped host -> stored, 0 Gemini calls, 0 quota reserved
      const unmappedRes = await importZoomRecording(
        db as any,
        {
          externalMeetingId: unmappedExtId,
          hostId: `unknown_host_${runId}`,
          meetingTopic: 'Unmapped Zoom Call',
          recordingFiles: [{ id: 'f1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/f1' }],
        },
        {
          customFetch: mockFetch,
          customStorageBucket: mockBucket,
          customAiClient: {
            models: {
              generateContent: async () => {
                geminiCalls++;
                return makeMockGeminiResponse('Zoom');
              },
            },
          },
          quotaService,
          audioDurationProber: async () => ({ durationSeconds: 70 }),
        }
      );
      assert.strictEqual(unmappedRes.status, 'stored');
      assert.strictEqual(geminiCalls, 0);

      // 2. Mapped host -> transcribes and bills ceil(70/60) = 2 mins
      const mappedRes = await importZoomRecording(
        db as any,
        {
          externalMeetingId: mappedExtId,
          userId,
          meetingTopic: 'Mapped Zoom Call',
          recordingFiles: [{ id: 'f2', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/f2' }],
        },
        {
          customFetch: mockFetch,
          customStorageBucket: mockBucket,
          customAiClient: {
            models: {
              generateContent: async () => {
                geminiCalls++;
                return makeMockGeminiResponse('Zoom mapped');
              },
            },
          },
          quotaService,
          audioDurationProber: async () => ({ durationSeconds: 70 }),
        }
      );
      assert.strictEqual(mappedRes.status, 'completed');
      assert.strictEqual(geminiCalls, 1);
      if (mappedRes.transcriptionId) {
        createdDocs.push(['transcriptions', mappedRes.transcriptionId]);
      }

      const uSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(uSnap.data()?.monthlyMinutesUsed, 2);
      assert.strictEqual(uSnap.data()?.transcriptionReservedMinutes, 0);
    });

    // =========================================================================
    // F. Full Recovery Integration via /api/internal/workers/quota/reap & /reconcile
    // =========================================================================

    await runTest('F1. Full recovery flow: reap -> late evidence -> reconcile once -> idempotent retry', async () => {
      const userId = `p2_rec_u1_${runId}`;
      const resId = `rec_flow_${runId}`;
      const resKey = deriveQuotaReservationKey(userId, resId);
      const evKey = deriveLateEvidenceKey(userId, resId);
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, resKey],
        [QUOTA_LATE_EVIDENCE_COLLECTION, evKey]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 50, monthlyMinutesUsed: 0 });

      const t0 = Date.now() - 300_000;
      const r = await quotaService.reserveQuota({ userId, reservationId: resId, estimatedMinutes: 2, leaseDurationMs: 1000, now: t0 });
      assert.strictEqual(r.success, true);
      const s = await quotaService.startInference({ userId, reservationId: resId, operationId: r.operationId!, leaseDurationMs: 1000, now: t0 });
      assert.strictEqual(s.success, true);

      // Start Express server with quota reaper & reconcile routes using local-secret auth
      const app = express();
      app.use(express.json());
      const secret = 'test-quota-worker-secret';
      registerQuotaReaperRoutes({
        app,
        quotaService,
        oidcConfig: null,
        localWorkerSecret: secret,
      });

      const server = await new Promise<http.Server>((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      });
      const port = (server.address() as any).port;

      try {
        // 1. Reap expired reservations -> moves to recovery_required
        const reapResp = await fetch(`http://127.0.0.1:${port}/api/internal/workers/quota/reap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ pageSize: 50 }),
        });
        assert.strictEqual(reapResp.status, 200);
        const reapJson: any = await reapResp.json();
        assert.ok(reapJson.recoveryRequiredCount >= 1);

        // 2. Stale worker records late completion evidence (200s => 4 billable mins)
        const ev = await quotaService.recordLateCompletionEvidence({
          userId,
          reservationId: resId,
          inferenceOperationId: s.inferenceOperationId!,
          audioDurationSeconds: 200,
        });
        assert.strictEqual(ev.success, true);

        // 3. Reconcile via authenticated HTTP route -> settles 4 mins
        const recResp = await fetch(`http://127.0.0.1:${port}/api/internal/workers/quota/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify({
            userId,
            reservationId: resId,
            outcome: 'settled',
            inferenceOperationId: s.inferenceOperationId!,
          }),
        });
        assert.strictEqual(recResp.status, 200);
        const recJson: any = await recResp.json();
        assert.strictEqual(recJson.settledMinutes, 4);
        assert.strictEqual(recJson.alreadyReconciled, false);

        // 4. Retry reconciliation -> idempotent, zero extra debit
        const recDupResp = await fetch(`http://127.0.0.1:${port}/api/internal/workers/quota/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify({
            userId,
            reservationId: resId,
            outcome: 'settled',
            inferenceOperationId: s.inferenceOperationId!,
          }),
        });
        assert.strictEqual(recDupResp.status, 200);
        const recDupJson: any = await recDupResp.json();
        assert.strictEqual(recDupJson.alreadyReconciled, true);

        const uSnap = await db.collection('users').doc(userId).get();
        assert.strictEqual(uSnap.data()?.monthlyMinutesUsed, 4);
        assert.strictEqual(uSnap.data()?.transcriptionReservedMinutes, 0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    // =========================================================================
    // G. Crash-Window Recovery, Authorization & Organization Audit Context
    // =========================================================================

    await runTest('G1. Drive crash-window 1: Gemini completes, crash before staging & settlement -> retry settles once without Gemini', async () => {
      const userId = `p2_g1_u_${runId}`;
      const jobId = `p2_g1_j_${runId}`;
      const recId = `p2_g1_r_${runId}`;
      const resId = `ing_${jobId}`;
      const resKey = deriveQuotaReservationKey(userId, resId);
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, resKey],
        ['transcription_inference_checkpoints', resKey]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const audioBuf = Buffer.from('crash-before-staging');
      const contentHash = crypto.createHash('sha256').update(audioBuf).digest('hex');
      const nowIso = new Date().toISOString();
      const job: IngestionJob = {
        schemaVersion: 1,
        uploadSessionId: 'sess_test',
        dispatchStatus: 'dispatched',
        nextAttemptAt: nowIso,
        jobId,
        recordingId: recId,
        userId,
        organizationId: 'org_g1',
        jobType: 'audio_transcription',
        status: 'processing',
        attemptCount: 1,
        maxAttempts: 5,
        idempotencyKey: `idem_${jobId}`,
        contentHash,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const recording: Recording = {
        id: recId,
        userId,
        organizationId: 'org_g1',
        fileName: 'g1.wav',
        storagePath: `recordings/${userId}/${recId}/g1.wav`,
        contentHash,
        fileSize: audioBuf.length,
        mimeType: 'audio/wav',
        status: 'queued',
        createdAt: nowIso,
        updatedAt: nowIso,
      } as any;

      // Simulate crash before settlement: reserve + startInference + save checkpoint (unsettled!)
      const r = await quotaService.reserveQuota({ userId, reservationId: resId, estimatedMinutes: 2, organizationId: 'org_g1' });
      const s = await quotaService.startInference({ userId, reservationId: resId, operationId: r.operationId! });
      await db.collection('transcription_inference_checkpoints').doc(resKey).set({
        userId,
        reservationId: resId,
        organizationId: 'org_g1',
        operationId: r.operationId!,
        inferenceOperationId: s.inferenceOperationId!,
        audioDurationSeconds: 100,
        billableMinutes: 2,
        result: {
          transcript: [{ speaker: 'Speaker 1', text: 'Recovered pre-settle', startTime: 0, endTime: 2 }],
          qualityScore: 92,
          summary: { mainTopic: 'Crash 1', keyPoints: [], decisions: [], actionItems: [] },
          inputTokens: 50,
          outputTokens: 20,
          durationMs: 100,
          modelUsed: 'gemini-3.5-flash',
        },
        createdAt: nowIso,
      });

      let geminiCalls = 0;
      const retryJob = { ...job, leaseOwner: 'worker-2', leaseGeneration: 2 };
      const stagingAdapterG1 = createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, retryJob]]),
        recordings: new Map([[recording.id, recording as any]]),
      });
      const processor = createTranscriptionIngestionProcessor({
        entityLookup: { getJob: async () => retryJob, getRecording: async () => recording as any },
        audioLoader: {
          loadAudio: async () => ({
            buffer: audioBuf,
            size: audioBuf.length,
            storagePath: recording.storagePath!,
            normalizedMimeType: 'audio/wav',
          }),
        },
        stagingAdapter: stagingAdapterG1,
        geminiClient: {
          models: {
            generateContent: async () => {
              geminiCalls++;
              return makeMockGeminiResponse();
            },
          },
        },
        quotaService,
        audioDurationProber: async () => ({ durationSeconds: 100 }),
      });

      const retryRes = await processor.process({ job: retryJob, workerId: 'worker-2', leaseGeneration: 2 });
      assert.strictEqual(retryRes.outcome, 'completed');
      assert.strictEqual(geminiCalls, 0);
      assert.strictEqual((recording as any).activeTranscriptVersion, 1);
      const uSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(uSnap.data()?.monthlyMinutesUsed, 2);
      assert.strictEqual(uSnap.data()?.transcriptionReservedMinutes, 0);
    });

    await runTest('G2. Drive crash-window 2: quota settled, crash before publication -> retry publishes with 0 Gemini & 0 extra charge', async () => {
      const userId = `p2_g2_u_${runId}`;
      const jobId = `p2_g2_j_${runId}`;
      const recId = `p2_g2_r_${runId}`;
      const resId = `ing_${jobId}`;
      const resKey = deriveQuotaReservationKey(userId, resId);
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, resKey],
        ['transcription_inference_checkpoints', resKey]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const audioBuf = Buffer.from('crash-after-settle');
      const contentHash = crypto.createHash('sha256').update(audioBuf).digest('hex');
      const nowIso = new Date().toISOString();
      const job: IngestionJob = {
        schemaVersion: 1,
        uploadSessionId: 'sess_test',
        dispatchStatus: 'dispatched',
        nextAttemptAt: nowIso,
        jobId,
        recordingId: recId,
        userId,
        organizationId: null,
        jobType: 'audio_transcription',
        status: 'processing',
        attemptCount: 1,
        maxAttempts: 5,
        idempotencyKey: `idem_${jobId}`,
        contentHash,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const recording: Recording = {
        id: recId,
        userId,
        fileName: 'g2.wav',
        storagePath: `recordings/${userId}/${recId}/g2.wav`,
        contentHash,
        fileSize: audioBuf.length,
        mimeType: 'audio/wav',
        status: 'queued',
        createdAt: nowIso,
        updatedAt: nowIso,
      } as any;

      let geminiCalls = 0;
      let shouldCrashBeforePublish = true;
      let activeJobG2: IngestionJob = { ...job };
      const jobsMapG2 = new Map([[job.jobId, activeJobG2]]);
      const baseStagingG2 = createInMemoryTranscriptStagingAdapter({
        jobs: jobsMapG2,
        recordings: new Map([[recording.id, recording as any]]),
      });
      const stagingAdapterG2 = {
        ...baseStagingG2,
        writeStagedChunkBatch: async (...args: any[]) => {
          if (shouldCrashBeforePublish) {
            throw new Error('Simulated crash during staging after settleQuota');
          }
          return (baseStagingG2 as any).writeStagedChunkBatch(...args);
        },
      };
      const processor = createTranscriptionIngestionProcessor({
        entityLookup: { getJob: async () => activeJobG2, getRecording: async () => recording as any },
        audioLoader: {
          loadAudio: async () => ({
            buffer: audioBuf,
            size: audioBuf.length,
            storagePath: recording.storagePath!,
            normalizedMimeType: 'audio/wav',
          }),
        },
        stagingAdapter: stagingAdapterG2 as any,
        geminiClient: {
          models: {
            generateContent: async () => {
              geminiCalls++;
              return makeMockGeminiResponse('G2');
            },
          },
        },
        quotaService,
        audioDurationProber: async () => ({ durationSeconds: 120 }), // 2 mins
      });

      const crashRes = await processor.process({ job: activeJobG2, workerId: 'worker-1', leaseGeneration: 1 });
      assert.strictEqual(crashRes.outcome, 'retryable_failure');
      assert.strictEqual(geminiCalls, 1);
      assert.strictEqual((await db.collection('users').doc(userId).get()).data()?.monthlyMinutesUsed, 2);

      // Retry after crash with new worker lease -> recovers checkpoint, publishes without calling Gemini or charging again
      shouldCrashBeforePublish = false;
      activeJobG2 = { ...job, attemptCount: 2, leaseOwner: 'worker-2', leaseGeneration: 2 };
      jobsMapG2.set(job.jobId, activeJobG2);
      const retryRes = await processor.process({ job: activeJobG2, workerId: 'worker-2', leaseGeneration: 2 });
      assert.strictEqual(retryRes.outcome, 'completed', JSON.stringify(retryRes));
      assert.strictEqual(geminiCalls, 1);
      assert.strictEqual((await db.collection('users').doc(userId).get()).data()?.monthlyMinutesUsed, 2);
    });

    await runTest('G3. Zoom crash-window: transcript persists before quota settlement -> retry settles once without Gemini', async () => {
      const userId = `p2_g3_u_${runId}`;
      const extId = `zm_g3_${runId}`;
      const jobId = `zoom_imp_${extId}_f3`;
      const recId = `zoom_rec_${extId}`;
      const prePersistedTrnId = `trn_pre_${runId}`;
      createdDocs.push(
        ['users', userId],
        ['zoom_import_jobs', jobId],
        ['recordings', recId],
        ['meetingSessions', `zoom_sess_${extId}`],
        ['provenanceManifests', `zoom_prov_${extId}`],
        ['transcriptions', prePersistedTrnId],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, `zoom_${jobId}`)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const audioBuf = Buffer.from('zoom-crash-audio');
      let geminiCalls = 0;
      const zoomFetch = async (url: any) => {
        if (String(url).includes('oauth/token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'test-zoom-token', expires_in: 3600 }),
          } as any;
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'audio/mp4']]) as any,
          arrayBuffer: async () => audioBuf.buffer.slice(audioBuf.byteOffset, audioBuf.byteOffset + audioBuf.byteLength),
        } as any;
      };
      const zoomBucket = {
        file: () => ({
          save: async () => {},
          exists: async () => [true] as [boolean],
          download: async () => [audioBuf] as [Buffer],
        }),
      };

      // Simulate crash right before settleQuota on Attempt 1 (transcriptions doc already persisted!)
      let crashOnSettle = true;
      const crashingQuotaProxy = new Proxy(quotaService, {
        get(target, prop) {
          if (prop === 'settleQuota' && crashOnSettle) {
            return async () => {
              crashOnSettle = false;
              throw new Error('Simulated crash before settleQuota');
            };
          }
          const val = (target as any)[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      const crashAttempt = await importZoomRecording(
        db as any,
        {
          externalMeetingId: extId,
          userId,
          meetingTopic: 'Zoom Crash Recovery',
          recordingFiles: [{ id: 'f3', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/f3' }],
        },
        {
          customFetch: zoomFetch,
          customStorageBucket: zoomBucket,
          customAiClient: {
            models: {
              generateContent: async () => {
                geminiCalls++;
                return makeMockGeminiResponse('Persisted before settle');
              },
            },
          },
          quotaService: crashingQuotaProxy,
          audioDurationProber: async () => ({ durationSeconds: 130 }), // 3 mins
        }
      );
      assert.strictEqual(crashAttempt.status, 'failed');
      assert.strictEqual(geminiCalls, 1);
      assert.strictEqual((await db.collection('users').doc(userId).get()).data()?.monthlyMinutesUsed, 0);
      assert.strictEqual((await db.collection('users').doc(userId).get()).data()?.transcriptionReservedMinutes, 3);

      // Clear lease on zoom_import_jobs so retry can immediately claim
      await db.collection('zoom_import_jobs').doc(jobId).update({ leaseExpiresAt: Date.now() - 1000, nextRetryAt: Date.now() - 1000 });
      if (crashAttempt.recordingId) createdDocs.push(['recordings', crashAttempt.recordingId]);

      // Retry with real quotaService -> finds persisted transcription, does NOT call Gemini, settles 3 mins once!
      const res = await importZoomRecording(
        db as any,
        {
          externalMeetingId: extId,
          userId,
          meetingTopic: 'Zoom Crash Recovery',
          recordingFiles: [{ id: 'f3', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/f3' }],
        },
        {
          customFetch: zoomFetch,
          customStorageBucket: zoomBucket,
          customAiClient: {
            models: {
              generateContent: async () => {
                geminiCalls++;
                return makeMockGeminiResponse('Should not run');
              },
            },
          },
          quotaService,
          audioDurationProber: async () => ({ durationSeconds: 130 }),
        }
      );

      assert.strictEqual(res.status, 'completed');
      assert.strictEqual(geminiCalls, 1);
      if (res.transcriptionId) createdDocs.push(['transcriptions', res.transcriptionId]);
      const uSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(uSnap.data()?.monthlyMinutesUsed, 3);
      assert.strictEqual(uSnap.data()?.transcriptionReservedMinutes, 0);
    });

    await runTest('G4. Negative authorization & evidence checks on recovery endpoints', async () => {
      const userId = `p2_g4_u_${runId}`;
      const resId = `rec_g4_${runId}`;
      const resKey = deriveQuotaReservationKey(userId, resId);
      createdDocs.push(['users', userId], [QUOTA_RESERVATIONS_COLLECTION, resKey]);
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 50, monthlyMinutesUsed: 0 });

      const t0 = Date.now() - 300_000;
      const r = await quotaService.reserveQuota({ userId, reservationId: resId, estimatedMinutes: 2, leaseDurationMs: 1000, now: t0 });
      await quotaService.startInference({ userId, reservationId: resId, operationId: r.operationId!, leaseDurationMs: 1000, now: t0 });
      await quotaService.reapExpiredReservations({ now: t0 + 10_000 });

      const app = express();
      app.use(express.json());
      const secret = 'worker-secret-g4';
      registerQuotaReaperRoutes({
        app,
        quotaService,
        oidcConfig: null,
        localWorkerSecret: secret,
        requireAdminAuth: (_req, res, next) => {
          // Reject non-admin tokens
          if (_req.headers['x-admin-token'] === 'valid-admin') return next();
          return res.status(403).json({ error: 'Forbidden' });
        },
      });

      const server = await new Promise<http.Server>((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      });
      const port = (server.address() as any).port;

      try {
        // 1. Unauthenticated caller -> 401
        const unauth = await fetch(`http://127.0.0.1:${port}/api/internal/workers/quota/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId, reservationId: resId, outcome: 'settled' }),
        });
        assert.strictEqual(unauth.status, 401);

        // 2. Ordinary worker credentials attempting release with verifiedNonExecution=true -> 403 ADMIN_AUTHORIZATION_REQUIRED
        const workerRelease = await fetch(`http://127.0.0.1:${port}/api/internal/workers/quota/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ userId, reservationId: resId, outcome: 'released', verifiedNonExecution: true }),
        });
        assert.strictEqual(workerRelease.status, 403);
        const workerReleaseJson: any = await workerRelease.json();
        assert.strictEqual(workerReleaseJson.errorCode, 'ADMIN_AUTHORIZATION_REQUIRED');

        // 3. Recovery without late evidence on worker settle route -> 409 LATE_COMPLETION_EVIDENCE_REQUIRED
        const noEvidence = await fetch(`http://127.0.0.1:${port}/api/internal/workers/quota/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ userId, reservationId: resId, outcome: 'settled' }),
        });
        assert.strictEqual(noEvidence.status, 409);
        const noEvJson: any = await noEvidence.json();
        assert.strictEqual(noEvJson.errorCode, 'LATE_COMPLETION_EVIDENCE_REQUIRED');

        // 4. Non-admin caller on /api/admin/quota/reconcile -> 403
        const nonAdmin = await fetch(`http://127.0.0.1:${port}/api/admin/quota/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ userId, reservationId: resId, outcome: 'released', verifiedNonExecution: true }),
        });
        assert.strictEqual(nonAdmin.status, 403);

        // Verify reservation remains held in recovery_required
        const resDoc = await db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(resKey).get();
        assert.strictEqual(resDoc.data()?.status, 'recovery_required');
        assert.strictEqual((await db.collection('users').doc(userId).get()).data()?.transcriptionReservedMinutes, 2);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    await runTest('G5. Organization audit context persisted & mismatch/missing-org rejected across reserve, late evidence, and reconcile', async () => {
      const userId = `p2_g5_u_${runId}`;
      const resIdOrg = `org_res_${runId}`;
      const resIdPersonal = `pers_res_${runId}`;
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, resIdOrg)],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, resIdPersonal)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const t0 = Date.now() - 200_000;
      const rOrg = await quotaService.reserveQuota({
        userId,
        reservationId: resIdOrg,
        estimatedMinutes: 2,
        organizationId: 'org_alpha',
        leaseDurationMs: 1000,
        now: t0,
      });
      assert.strictEqual(rOrg.success, true);

      // Mismatched org on idempotent reserve -> rejected
      const badReserve = await quotaService.reserveQuota({
        userId,
        reservationId: resIdOrg,
        estimatedMinutes: 2,
        organizationId: 'org_beta',
        now: t0 + 100,
      });
      assert.strictEqual(badReserve.success, false);
      assert.strictEqual(badReserve.errorCode, 'ORGANIZATION_MISMATCH');

      const sOrg = await quotaService.startInference({
        userId,
        reservationId: resIdOrg,
        operationId: rOrg.operationId!,
        leaseDurationMs: 1000,
        now: t0,
      });
      await quotaService.reapExpiredReservations({ now: t0 + 5000 });

      // Mismatched org on late evidence -> rejected
      const badEv = await quotaService.recordLateCompletionEvidence({
        userId,
        reservationId: resIdOrg,
        organizationId: 'org_beta',
        inferenceOperationId: sOrg.inferenceOperationId!,
        audioDurationSeconds: 100,
      });
      assert.strictEqual(badEv.success, false);
      assert.strictEqual(badEv.errorCode, 'ORGANIZATION_MISMATCH');

      // Mismatched org on reconcile -> rejected
      const badRec = await quotaService.reconcileRecoveryReservation({
        userId,
        reservationId: resIdOrg,
        outcome: 'released',
        verifiedNonExecution: true,
        organizationId: 'org_beta',
      });
      assert.strictEqual(badRec.success, false);
      assert.strictEqual(badRec.errorCode, 'ORGANIZATION_MISMATCH');

      // Personal reservation (missing organizationId) rejects caller claiming an organizationId
      const rPers = await quotaService.reserveQuota({
        userId,
        reservationId: resIdPersonal,
        estimatedMinutes: 1,
        leaseDurationMs: 1000,
        now: t0,
      });
      const sPers = await quotaService.startInference({
        userId,
        reservationId: resIdPersonal,
        operationId: rPers.operationId!,
        leaseDurationMs: 1000,
        now: t0,
      });
      await quotaService.reapExpiredReservations({ now: t0 + 5000 });

      const missingOrgEv = await quotaService.recordLateCompletionEvidence({
        userId,
        reservationId: resIdPersonal,
        organizationId: 'org_alpha',
        inferenceOperationId: sPers.inferenceOperationId!,
        audioDurationSeconds: 60,
      });
      assert.strictEqual(missingOrgEv.success, false);
      assert.strictEqual(missingOrgEv.errorCode, 'ORGANIZATION_MISMATCH');
    });

    await runTest('G6. Checkpoint save failure fails closed before settlement, preserves reservation, and blocks duplicate Gemini', async () => {
      const userId = `p2_g6_u_${runId}`;
      const resId = `cp_fail_${runId}`;
      const resKey = deriveQuotaReservationKey(userId, resId);
      createdDocs.push(['users', userId], [QUOTA_RESERVATIONS_COLLECTION, resKey]);
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      let settleCalled = false;
      const spyQuotaService = new Proxy(quotaService, {
        get(target, prop) {
          if (prop === 'settleQuota') {
            return async (...args: any[]) => {
              settleCalled = true;
              return target.settleQuota(...(args as [any]));
            };
          }
          const val = (target as any)[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      let geminiCalls = 0;
      const failingCheckpointStore = {
        load: async () => null,
        save: async () => {
          throw new Error('Firestore checkpoint write failed');
        },
      };

      const res1 = await executeMeteredTranscription({
        quotaService: spyQuotaService,
        userId,
        reservationId: resId,
        audioDurationSeconds: 100, // 2 mins
        checkpointStore: failingCheckpointStore,
        inferenceLeaseDurationMs: 1000,
        runInference: async () => {
          geminiCalls++;
          return makeMockGeminiResponse('G6');
        },
      });

      assert.strictEqual(res1.ok, false);
      assert.strictEqual(res1.stage, 'checkpoint');
      assert.strictEqual(res1.errorCode, 'INFERENCE_CHECKPOINT_PERSISTENCE_FAILED');
      assert.strictEqual(res1.isRetryable, true);
      assert.strictEqual(res1.preservedForRecovery, true);
      assert.strictEqual(settleCalled, false);
      assert.strictEqual(geminiCalls, 1);

      const uSnap = await db.collection('users').doc(userId).get();
      assert.strictEqual(uSnap.data()?.monthlyMinutesUsed, 0);
      assert.strictEqual(uSnap.data()?.transcriptionReservedMinutes, 2);

      // Retry while still inference_in_flight -> must NOT invoke Gemini again
      const res2 = await executeMeteredTranscription({
        quotaService,
        userId,
        reservationId: resId,
        audioDurationSeconds: 100,
        checkpointStore: failingCheckpointStore,
        runInference: async () => {
          geminiCalls++;
          return makeMockGeminiResponse('Should not run');
        },
      });
      assert.strictEqual(res2.ok, false);
      assert.strictEqual(res2.neverInvokedGemini, true);
      assert.strictEqual(res2.errorCode, 'INFERENCE_ALREADY_IN_FLIGHT');
      assert.strictEqual(geminiCalls, 1);

      // Reap to recovery_required, then retry -> still must NOT invoke Gemini again
      await quotaService.reapExpiredReservations({ now: Date.now() + 10_000 });
      const res3 = await executeMeteredTranscription({
        quotaService,
        userId,
        reservationId: resId,
        audioDurationSeconds: 100,
        checkpointStore: failingCheckpointStore,
        runInference: async () => {
          geminiCalls++;
          return makeMockGeminiResponse('Should not run');
        },
      });
      assert.strictEqual(res3.ok, false);
      assert.strictEqual(res3.neverInvokedGemini, true);
      assert.strictEqual(res3.errorCode, 'RESERVATION_IN_RECOVERY');
      assert.strictEqual(geminiCalls, 1);
    });

    await runTest('G7. Exact organization-context equality rejects omitted, null, and mismatched orgId; preserves personal accounts', async () => {
      const userId = `p2_g7_u_${runId}`;
      const orgResId = `g7_org_${runId}`;
      const persResId = `g7_pers_${runId}`;
      createdDocs.push(
        ['users', userId],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, orgResId)],
        [QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey(userId, persResId)]
      );
      await seedEmulatorUser(userId, { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

      const t0 = Date.now() - 200_000;
      const rOrg = await quotaService.reserveQuota({
        userId,
        reservationId: orgResId,
        estimatedMinutes: 2,
        organizationId: 'org_alpha',
        leaseDurationMs: 1000,
        now: t0,
      });
      assert.strictEqual(rOrg.success, true);

      // Omitted, null, and wrong orgId must all be rejected on reserveQuota reuse
      for (const badOrg of [undefined, null, 'org_beta']) {
        const resReuse = await quotaService.reserveQuota({
          userId,
          reservationId: orgResId,
          estimatedMinutes: 2,
          ...(badOrg !== undefined ? { organizationId: badOrg } : {}),
          now: t0 + 100,
        });
        assert.strictEqual(resReuse.success, false, `Expected ORGANIZATION_MISMATCH for reserveQuota org=${String(badOrg)}`);
        assert.strictEqual(resReuse.errorCode, 'ORGANIZATION_MISMATCH');
      }

      const sOrg = await quotaService.startInference({
        userId,
        reservationId: orgResId,
        operationId: rOrg.operationId!,
        leaseDurationMs: 1000,
        now: t0,
      });
      await quotaService.reapExpiredReservations({ now: t0 + 5000 });

      // Omitted, null, and wrong orgId must all be rejected on recordLateCompletionEvidence
      for (const badOrg of [undefined, null, 'org_beta']) {
        const evBad = await quotaService.recordLateCompletionEvidence({
          userId,
          reservationId: orgResId,
          ...(badOrg !== undefined ? { organizationId: badOrg } : {}),
          inferenceOperationId: sOrg.inferenceOperationId!,
          audioDurationSeconds: 90,
        });
        assert.strictEqual(evBad.success, false, `Expected ORGANIZATION_MISMATCH for lateEvidence org=${String(badOrg)}`);
        assert.strictEqual(evBad.errorCode, 'ORGANIZATION_MISMATCH');
      }

      // Omitted, null, and wrong orgId must all be rejected on reconcileRecoveryReservation
      for (const badOrg of [undefined, null, 'org_beta']) {
        const recBad = await quotaService.reconcileRecoveryReservation({
          userId,
          reservationId: orgResId,
          outcome: 'released',
          verifiedNonExecution: true,
          ...(badOrg !== undefined ? { organizationId: badOrg } : {}),
        });
        assert.strictEqual(recBad.success, false, `Expected ORGANIZATION_MISMATCH for reconcile org=${String(badOrg)}`);
        assert.strictEqual(recBad.errorCode, 'ORGANIZATION_MISMATCH');
      }

      // Personal reservation: omitted & null both succeed cleanly
      const rPers = await quotaService.reserveQuota({
        userId,
        reservationId: persResId,
        estimatedMinutes: 1,
        organizationId: null,
        leaseDurationMs: 1000,
        now: t0,
      });
      assert.strictEqual(rPers.success, true);
      const rPersReuse = await quotaService.reserveQuota({
        userId,
        reservationId: persResId,
        estimatedMinutes: 1,
        now: t0 + 100,
      });
      assert.strictEqual(rPersReuse.success, true);
      assert.strictEqual(rPersReuse.alreadyReserved, true);
    });
  } finally {
    await cleanupDocs(createdDocs);
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed (Total: ${passed + failed})`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in test_phase2_transcription_accounting_emulator:', err);
  process.exit(1);
});
