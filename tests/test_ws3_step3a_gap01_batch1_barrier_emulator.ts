import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import { resetFirebaseAdminInstancesForTesting } from '../lib/firebaseAdmin.ts';
import {
  freezeRecordingLifecycleForDeletion,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.js';
import {
  deriveReservationKey,
  FirestoreTranscriptionReservationStore,
  MemoryTranscriptionReservationStore,
  ReservationBarrierError,
  type TranscriptionReservationStore,
} from '../lib/transcriptionReservationService.js';
import { executeMeteredTranscription } from '../lib/transcriptionQuotaCoordinator.js';
import { importZoomRecording } from '../lib/zoomRecordingImportService.js';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'org_gap01_b1';
const OWNER_ID = 'user_gap01_b1_owner';
const ADMIN_ID = 'user_gap01_b1_admin';

async function clearCollections(db: any, names: string[]) {
  for (const name of names) {
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) {
      const subs = await doc.ref.listCollections();
      for (const sub of subs) {
        const subSnap = await sub.get();
        for (const sDoc of subSnap.docs) {
          await sDoc.ref.delete();
        }
      }
      await doc.ref.delete();
    }
  }
}

function createMockQuotaService() {
  let releasedCount = 0;
  return {
    getReleasedCount: () => releasedCount,
    reserveQuota: async (p: any) => ({
      success: true,
      reservationId: p.reservationId,
      operationId: `qop_${crypto.randomUUID()}`,
    }),
    startInference: async (p: any) => ({
      success: true,
      operationId: p.operationId,
      inferenceOperationId: p.inferenceOperationId || `qinf_${crypto.randomUUID()}`,
    }),
    heartbeatInference: async () => ({ success: true }),
    settleQuota: async () => ({ success: true, billedMinutes: 1 }),
    releaseQuota: async () => {
      releasedCount++;
      return { success: true };
    },
    recordLateCompletionEvidence: async () => ({ success: true }),
  };
}

async function runTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    console.error(`Firestore emulator JAR not found at ${DEFAULT_JAR_PATH}`);
    process.exit(1);
  }

  let emulatorHandle: Awaited<ReturnType<typeof startLocalEmulator>> | null = null;
  try {
    emulatorHandle = await startLocalEmulator();
    process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
    process.env.GCLOUD_PROJECT = DEMO_PROJECT_ID;

    resetFirebaseAdminInstancesForTesting();
    if (admin.apps.length === 0) {
      admin.initializeApp({ projectId: DEMO_PROJECT_ID });
    }
    const db = admin.firestore();
    const fsStore = new FirestoreTranscriptionReservationStore();
    const memStore = new MemoryTranscriptionReservationStore();

    const collectionsToClear = [
      'recordings',
      'recordingPurgeGuards',
      'transcription_reservations',
      'zoom_import_jobs',
      'meetingSessions',
      'meetingProvenanceManifests',
      'users',
    ];

    // =========================================================================
    // 1. Initialization, generation monotonicity & barrier transitions (Memory + Firestore)
    // =========================================================================
    console.log('\n[1] Testing Batch 1 Initialization, Generation Monotonicity & Barrier...');
    for (const { label, store, isFs } of [
      { label: 'MemoryStore', store: memStore as TranscriptionReservationStore, isFs: false },
      { label: 'FirestoreStore', store: fsStore as TranscriptionReservationStore, isFs: true },
    ]) {
      if (isFs) {
        await clearCollections(db, collectionsToClear);
      } else {
        memStore.clear();
      }

      const hash = 'a1'.repeat(32);
      const key = deriveReservationKey(OWNER_ID, hash);

      // 1.1 New acquisition initializes pre_provider, null providerInvokedAt, recoveryGeneration=1
      const acq1 = await store.acquireReservation(OWNER_ID, hash);
      assert.equal(acq1.acquired, true, `${label}: acq1 succeeded`);
      assert.equal(acq1.recoveryGeneration, 1, `${label}: initial recoveryGeneration=1`);

      const rec1 = isFs
        ? (await db.collection('transcription_reservations').doc(key).get()).data()
        : memStore.getRecord(key);
      assert.equal(rec1?.executionPhase, 'pre_provider');
      assert.equal(rec1?.providerInvokedAt, null);
      assert.equal(rec1?.recoveryGeneration, 1);

      // 1.2 Stale operationId rejected
      await assert.rejects(
        () => store.markProviderInvoked(key, 'wrong_op_id', 1),
        (err: any) => err instanceof ReservationBarrierError && err.code === 'STALE_TOKEN'
      );

      // 1.3 Stale recoveryGeneration rejected
      await assert.rejects(
        () => store.markProviderInvoked(key, acq1.operationId!, 99),
        (err: any) => err instanceof ReservationBarrierError && err.code === 'STALE_GENERATION'
      );

      // 1.4 Unrelated metadata preserved when crossing barrier
      if (isFs) {
        await db.collection('transcription_reservations').doc(key).update({
          metadata: { customTag: 'preserve_me' },
        });
      } else {
        memStore.getRecord(key)!.metadata = { customTag: 'preserve_me' };
      }

      // 1.5 Concurrent barrier attempts: exactly one succeeds
      const [resA, resB] = await Promise.allSettled([
        store.markProviderInvoked(key, acq1.operationId!, 1),
        store.markProviderInvoked(key, acq1.operationId!, 1),
      ]);
      const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
      const rejected = [resA, resB].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1, `${label}: exactly one concurrent barrier succeeds`);
      assert.equal(rejected.length, 1, `${label}: second concurrent barrier rejects`);
      assert.ok(
        rejected[0].reason instanceof ReservationBarrierError &&
          rejected[0].reason.code === 'ALREADY_INVOKED'
      );

      const recAfterBarrier = isFs
        ? (await db.collection('transcription_reservations').doc(key).get()).data()
        : memStore.getRecord(key);
      assert.equal(recAfterBarrier?.executionPhase, 'provider_invoked');
      assert.equal(typeof recAfterBarrier?.providerInvokedAt, 'number');
      assert.deepEqual(recAfterBarrier?.metadata, { customTag: 'preserve_me' });

      // 1.6 Terminal reservation cannot cross barrier
      assert.equal(await store.finalize(key, acq1.operationId!, { customTag: 'preserve_me' }), true);
      await assert.rejects(
        () => store.markProviderInvoked(key, acq1.operationId!, 1),
        (err: any) => err instanceof ReservationBarrierError && err.code === 'NOT_IN_FLIGHT'
      );

      // 1.7 Reacquisition after terminal reservation increments recoveryGeneration
      const acq2 = await store.acquireReservation(OWNER_ID, hash);
      assert.equal(acq2.acquired, true);
      assert.equal(acq2.recoveryGeneration, 2);
      assert.equal(await store.release(key, acq2.operationId!, 'failed_op'), true);
      const acq3 = await store.acquireReservation(OWNER_ID, hash);
      assert.equal(acq3.acquired, true);
      assert.equal(acq3.recoveryGeneration, 3);
    }
    console.log('  PASS: 1. Initialization, generation monotonicity, concurrency & metadata preservation passed');

    // =========================================================================
    // 2. Legacy in-flight record fails closed (never inferred as pre_provider)
    // =========================================================================
    console.log('\n[2] Testing Legacy In-Flight Record Fail-Closed...');
    await clearCollections(db, collectionsToClear);
    {
      const legacyHash = 'b2'.repeat(32);
      const legacyKey = deriveReservationKey(OWNER_ID, legacyHash);
      const legacyOp = crypto.randomUUID();
      await db.collection('transcription_reservations').doc(legacyKey).set({
        reservationId: legacyKey,
        operationId: legacyOp,
        userId: OWNER_ID,
        contentHash: legacyHash,
        status: 'in_flight',
        createdAt: 1000,
        leaseExpiresAt: Date.now() + 60_000,
        // Intentionally missing executionPhase & recoveryGeneration
      });

      await assert.rejects(
        () => fsStore.markProviderInvoked(legacyKey, legacyOp, 1),
        (err: any) => err instanceof ReservationBarrierError && err.code === 'LEGACY_PHASE_AMBIGUOUS'
      );
      console.log('  PASS: 2. Legacy in_flight record failed closed with LEGACY_PHASE_AMBIGUOUS');
    }

    // =========================================================================
    // 3. Recording lifecycle freeze blocks barrier & zero Gemini invocations
    // =========================================================================
    console.log('\n[3] Testing Recording Lifecycle Freeze Blocks Barrier & Zero Gemini Calls...');
    await clearCollections(db, collectionsToClear);
    {
      const recId = 'rec_b1_freeze';
      const lcId = crypto.randomUUID();
      const hash = 'c3'.repeat(32);
      await db.collection('recordings').doc(recId).set({
        id: recId,
        lifecycleId: lcId,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        storagePath: `orgs/${ORG_ID}/recordings/${recId}/audio.mp3`,
        status: 'processing',
      });

      const acq = await fsStore.acquireReservation(OWNER_ID, hash, {
        recordingContext: { recordingId: recId, expectedLifecycleId: lcId, db },
      });
      assert.equal(acq.acquired, true);

      // Freeze recording before barrier is crossed
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: recId,
        expectedLifecycleId: lcId,
        actorId: ADMIN_ID,
        reason: 'Batch 1 freeze before barrier',
      });

      // Execute through quota coordinator (mirrors manual route runInference)
      let geminiCalls = 0;
      const quotaSvc = createMockQuotaService();
      const metered = await executeMeteredTranscription({
        quotaService: quotaSvc as any,
        userId: OWNER_ID,
        reservationId: `manual_${recId}`,
        audioDurationSeconds: 60,
        runInference: async () => {
          await fsStore.markProviderInvoked(
            acq.reservationId!,
            acq.operationId!,
            acq.recoveryGeneration!,
            { recordingContext: { recordingId: recId, expectedLifecycleId: lcId, db } }
          );
          geminiCalls++;
          return { transcript: [] };
        },
      });

      assert.equal(metered.ok, false);
      assert.ok(metered.error instanceof RecordingLifecycleError);
      assert.equal(metered.error.code, 'RECORDING_FROZEN');
      assert.equal(geminiCalls, 0, 'Gemini MUST NOT be called when barrier fails');
      assert.equal(quotaSvc.getReleasedCount(), 1, 'Quota released cleanly on definitiveNonExecution');

      const snap = (await db.collection('transcription_reservations').doc(acq.reservationId!).get()).data();
      assert.equal(snap?.executionPhase, 'pre_provider', 'executionPhase stays pre_provider on barrier failure');
      assert.equal(snap?.providerInvokedAt, null);
      console.log('  PASS: 3. Lifecycle freeze blocked barrier with 0 Gemini calls & released quota');
    }

    // =========================================================================
    // 4. Zoom transcription (custom & standard paths) protected by barrier
    // =========================================================================
    console.log('\n[4] Testing Zoom Transcription Barrier Protection (Zero Gemini on Barrier Failure)...');
    await clearCollections(db, collectionsToClear);
    {
      const audioBuf = Buffer.from('ZOOM_BATCH1_BARRIER_AUDIO_STREAM');
      let zoomAiCalls = 0;
      const customAiClient = {
        models: {
          generateContent: async () => {
            zoomAiCalls++;
            return { text: JSON.stringify({ summary: 'ok', actionItems: [], segments: [] }) };
          },
        },
      };

      // Seed user & un-frozen recording prerequisites, then wrap store whose markProviderInvoked fails
      await db.collection('users').doc(OWNER_ID).set({ email: 'b1@company.com' });
      const prevZoomCid = process.env.ZOOM_CLIENT_ID;
      const prevZoomSec = process.env.ZOOM_CLIENT_SECRET;
      const prevZoomAcc = process.env.ZOOM_ACCOUNT_ID;
      process.env.ZOOM_CLIENT_ID = 'test_zoom_cid';
      process.env.ZOOM_CLIENT_SECRET = 'test_zoom_sec';
      process.env.ZOOM_ACCOUNT_ID = 'test_zoom_acc';

      let barrierCalled = false;
      const barrierBlockingStore: TranscriptionReservationStore = {
        acquireReservation: (u, h, o) => fsStore.acquireReservation(u, h, o),
        finalize: (r, op, m, o) => fsStore.finalize(r, op, m, o),
        release: (r, op, e) => fsStore.release(r, op, e),
        renew: (r, op, o) => fsStore.renew(r, op, o),
        markProviderInvoked: async () => {
          barrierCalled = true;
          throw new ReservationBarrierError('STALE_GENERATION', 'Simulated barrier rejection');
        },
      };

      const mockFetch = async (url: string) => {
        if (url.includes('/oauth/token')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-length', String(audioBuf.length)]]),
          arrayBuffer: async () => audioBuf.buffer.slice(audioBuf.byteOffset, audioBuf.byteOffset + audioBuf.byteLength),
        };
      };

      const storedFiles = new Map<string, { buf: Buffer; meta: any }>();
      const mockBucket = {
        file: (p: string) => ({
          save: async (b: Buffer, opts?: any) => {
            storedFiles.set(p, { buf: Buffer.from(b), meta: opts?.metadata?.metadata || {} });
          },
          exists: async () => [storedFiles.has(p)],
          getMetadata: async () => {
            const item = storedFiles.get(p)!;
            return [{ name: p, generation: '101', size: item.buf.length, metadata: item.meta }];
          },
          download: async () => [storedFiles.get(p)!.buf],
        }),
      };

      try {
        const res = await importZoomRecording(
          db,
          {
            externalMeetingId: 'zm_b1_1',
            meetingInstanceUuid: 'inst_b1_1',
            hostEmail: 'b1@company.com',
            recordingFiles: [{ id: 'f_b1_1', downloadUrl: 'https://zoom.us/rec/download/a', fileType: 'M4A' }],
          },
          {
            customFetch: mockFetch as any,
            customStorageBucket: mockBucket as any,
            customReservationStore: barrierBlockingStore,
            customAiClient,
            audioDurationProber: async () => ({ durationSeconds: 60, source: 'mock' }) as any,
            quotaService: createMockQuotaService() as any,
          }
        );

        assert.equal(barrierCalled, true, 'Zoom import MUST invoke markProviderInvoked before AI');
        assert.equal(res.status, 'failed');
        assert.match(res.message, /Simulated barrier rejection/);
        assert.equal(zoomAiCalls, 0, 'Zoom customAiClient MUST NOT be invoked when barrier fails');
      } finally {
        process.env.ZOOM_CLIENT_ID = prevZoomCid;
        process.env.ZOOM_CLIENT_SECRET = prevZoomSec;
        process.env.ZOOM_ACCOUNT_ID = prevZoomAcc;
      }
      console.log('  PASS: 4. Zoom transcription barrier blocked Gemini invocation (0 AI calls)');
    }

    // =========================================================================
    // 5. Phase-aware release(): Memory & Firestore stores (pre_provider, provider_invoked, stale, legacy, finalize)
    // =========================================================================
    console.log('\n[5] Testing Phase-Aware release() in Memory & Firestore Stores...');
    for (const { label, store, isFs } of [
      { label: 'MemoryStore', store: memStore as TranscriptionReservationStore, isFs: false },
      { label: 'FirestoreStore', store: fsStore as TranscriptionReservationStore, isFs: true },
    ]) {
      const readRecord = async (key: string) =>
        isFs
          ? (await db.collection('transcription_reservations').doc(key).get()).data()
          : structuredClone(memStore.getRecord(key));

      const seedRawRecord = async (key: string, docData: Record<string, any>) => {
        if (isFs) {
          await db.collection('transcription_reservations').doc(key).set(docData);
        } else {
          (memStore as any).records.set(key, structuredClone(docData));
        }
      };

      if (isFs) {
        await clearCollections(db, collectionsToClear);
      } else {
        memStore.clear();
      }

      // 5.1 Stale operationId cannot release pre_provider; valid pre_provider release succeeds
      const preHash = 'd4'.repeat(32);
      const preKey = deriveReservationKey(OWNER_ID, preHash);
      const preAcq = await store.acquireReservation(OWNER_ID, preHash);
      assert.equal(preAcq.acquired, true, `${label}: preAcq succeeded`);

      assert.equal(
        await store.release(preKey, 'stale_op_pre', 'stale_reason'),
        false,
        `${label}: stale operationId cannot release pre_provider`
      );
      const afterStalePre = await readRecord(preKey);
      assert.equal(afterStalePre?.status, 'in_flight', `${label}: status stays in_flight after stale pre release`);
      assert.equal(afterStalePre?.executionPhase, 'pre_provider');

      assert.equal(
        await store.release(preKey, preAcq.operationId!, 'pre_provider_abort'),
        true,
        `${label}: pre_provider release succeeds`
      );
      const afterPreRelease = await readRecord(preKey);
      assert.equal(afterPreRelease?.status, 'failed', `${label}: pre_provider release transitions to failed`);
      assert.equal(afterPreRelease?.executionPhase, 'pre_provider');
      assert.equal(afterPreRelease?.errorMessage, 'pre_provider_abort');
      assert.equal(afterPreRelease?.leaseExpiresAt, 0);
      assert.equal(typeof afterPreRelease?.failedAt, 'number');

      // 5.2 Stale operationId & owner release both blocked after provider_invoked, leaving record unchanged
      const invHash = 'e5'.repeat(32);
      const invKey = deriveReservationKey(OWNER_ID, invHash);
      const invAcq = await store.acquireReservation(OWNER_ID, invHash);
      assert.equal(invAcq.acquired, true, `${label}: invAcq succeeded`);
      if (isFs) {
        await db.collection('transcription_reservations').doc(invKey).update({ metadata: { tag: 'keep_unchanged' } });
      } else {
        memStore.getRecord(invKey)!.metadata = { tag: 'keep_unchanged' };
      }

      await store.markProviderInvoked(invKey, invAcq.operationId!, invAcq.recoveryGeneration!);
      const beforeBlockedRelease = await readRecord(invKey);

      assert.equal(
        await store.release(invKey, 'stale_op_inv', 'stale_err'),
        false,
        `${label}: stale operationId cannot release provider_invoked`
      );
      assert.deepEqual(
        await readRecord(invKey),
        beforeBlockedRelease,
        `${label}: stale release leaves provider_invoked record unchanged`
      );

      assert.equal(
        await store.release(invKey, invAcq.operationId!, 'ambiguous_gemini_timeout'),
        false,
        `${label}: provider_invoked release is blocked`
      );
      const afterBlockedRelease = await readRecord(invKey);
      assert.deepEqual(
        afterBlockedRelease,
        beforeBlockedRelease,
        `${label}: blocked provider_invoked release leaves record completely unchanged`
      );
      assert.equal(afterBlockedRelease?.status, 'in_flight');
      assert.equal(afterBlockedRelease?.executionPhase, 'provider_invoked');
      assert.equal(afterBlockedRelease?.failedAt, undefined);

      // Subsequent acquisition remains blocked
      const reAcq = await store.acquireReservation(OWNER_ID, invHash);
      assert.equal(reAcq.acquired, false, `${label}: reacquisition blocked while provider_invoked in_flight`);
      assert.equal(reAcq.status, 'in_progress');
      assert.equal(reAcq.operationId, invAcq.operationId);

      // Successful provider completion can still finalize normally
      assert.equal(
        await store.finalize(invKey, invAcq.operationId!, { done: true }),
        true,
        `${label}: finalize succeeds after provider_invoked`
      );
      const afterFinalize = await readRecord(invKey);
      assert.equal(afterFinalize?.status, 'completed');
      assert.equal(afterFinalize?.executionPhase, 'provider_invoked');
      assert.equal(typeof afterFinalize?.completedAt, 'number');
      assert.deepEqual(afterFinalize?.metadata, { done: true });

      const postFinalizeAcq = await store.acquireReservation(OWNER_ID, invHash);
      assert.equal(postFinalizeAcq.acquired, true, `${label}: new acquisition allowed after finalize`);
      assert.equal(postFinalizeAcq.recoveryGeneration, 2);

      // 5.3 Legacy / invalid phase or recoveryGeneration fails closed
      const legacyCases = [
        {
          suffix: 'missing_phase_gen',
          patch: { executionPhase: undefined, recoveryGeneration: undefined },
        },
        {
          suffix: 'invalid_phase',
          patch: { executionPhase: 'legacy_unknown', recoveryGeneration: 1 },
        },
        {
          suffix: 'invalid_generation_zero',
          patch: { executionPhase: 'pre_provider', recoveryGeneration: 0 },
        },
      ];
      for (const lc of legacyCases) {
        const legHash = crypto.createHash('sha256').update(`${label}_${lc.suffix}`).digest('hex');
        const legKey = deriveReservationKey(OWNER_ID, legHash);
        const legOp = crypto.randomUUID();
        const rawDoc: Record<string, any> = {
          reservationId: legKey,
          operationId: legOp,
          userId: OWNER_ID,
          contentHash: legHash,
          status: 'in_flight',
          createdAt: 1000,
          leaseExpiresAt: Date.now() + 60_000,
        };
        if (lc.patch.executionPhase !== undefined) rawDoc.executionPhase = lc.patch.executionPhase;
        if (lc.patch.recoveryGeneration !== undefined) rawDoc.recoveryGeneration = lc.patch.recoveryGeneration;

        await seedRawRecord(legKey, rawDoc);
        const beforeLegacy = await readRecord(legKey);
        assert.equal(
          await store.release(legKey, legOp, 'legacy_release_attempt'),
          false,
          `${label}: legacy/invalid record (${lc.suffix}) fails closed on release`
        );
        assert.deepEqual(
          await readRecord(legKey),
          beforeLegacy,
          `${label}: legacy/invalid record (${lc.suffix}) remains unchanged`
        );
      }
    }
    console.log('  PASS: 5. Phase-aware release() verified for Memory & Firestore stores');

    // =========================================================================
    // 6. Manual & Zoom ambiguous Gemini failures keep provider_invoked in_flight;
    //    pre-provider quota & admission failures still release normally
    // =========================================================================
    console.log('\n[6] Testing Manual & Zoom Ambiguous Failures vs Pre-Provider Failures...');
    await clearCollections(db, collectionsToClear);
    {
      // 6.1 Manual pre-provider quota failure releases cleanly
      const manualQuotaHash = 'f6'.repeat(32);
      const manualQuotaAcq = await fsStore.acquireReservation(OWNER_ID, manualQuotaHash);
      assert.equal(manualQuotaAcq.acquired, true);

      const insufficientQuotaSvc = {
        ...createMockQuotaService(),
        reserveQuota: async () => ({
          success: false,
          code: 'INSUFFICIENT_QUOTA',
          errorCode: 'INSUFFICIENT_QUOTA',
          availableMinutes: 0,
          estimatedMinutes: 2,
        }),
      };
      const quotaFailRes = await executeMeteredTranscription({
        quotaService: insufficientQuotaSvc as any,
        userId: OWNER_ID,
        reservationId: `manual_quota_${manualQuotaHash.slice(0, 8)}`,
        audioDurationSeconds: 120,
        runInference: async () => {
          throw new Error('Should not run inference on INSUFFICIENT_QUOTA');
        },
      });
      assert.equal(quotaFailRes.ok, false);
      assert.equal(quotaFailRes.errorCode, 'INSUFFICIENT_QUOTA');
      // Mirrors server.ts releaseDedupReservation(metered.errorCode)
      const quotaReleased = await fsStore.release(
        manualQuotaAcq.reservationId!,
        manualQuotaAcq.operationId!,
        quotaFailRes.errorCode
      );
      assert.equal(quotaReleased, true, 'Manual pre-provider quota failure releases reservation');
      const quotaDoc = (await db.collection('transcription_reservations').doc(manualQuotaAcq.reservationId!).get()).data();
      assert.equal(quotaDoc?.status, 'failed');
      assert.equal(quotaDoc?.executionPhase, 'pre_provider');

      // 6.2 Manual ambiguous Gemini failure after markProviderInvoked does NOT release
      const manualAmbHash = '17'.repeat(32);
      const manualAmbAcq = await fsStore.acquireReservation(OWNER_ID, manualAmbHash);
      assert.equal(manualAmbAcq.acquired, true);

      const manualQuotaSvc = createMockQuotaService();
      const manualAmbMetered = await executeMeteredTranscription({
        quotaService: manualQuotaSvc as any,
        userId: OWNER_ID,
        reservationId: `manual_amb_${manualAmbHash.slice(0, 8)}`,
        audioDurationSeconds: 60,
        runInference: async () => {
          await fsStore.markProviderInvoked(
            manualAmbAcq.reservationId!,
            manualAmbAcq.operationId!,
            manualAmbAcq.recoveryGeneration!
          );
          const timeoutErr: any = new Error('Gemini request timed out (ETIMEDOUT)');
          timeoutErr.code = 'ETIMEDOUT';
          throw timeoutErr;
        },
      });
      assert.equal(manualAmbMetered.ok, false);
      assert.equal(manualAmbMetered.stage, 'inference');
      // Mirrors server.ts outer catch release attempt
      const manualPostRelease = await fsStore.release(
        manualAmbAcq.reservationId!,
        manualAmbAcq.operationId!,
        manualAmbMetered.error?.message
      );
      assert.equal(manualPostRelease, false, 'Manual ambiguous Gemini failure MUST NOT release reservation');
      const manualAmbDoc = (await db.collection('transcription_reservations').doc(manualAmbAcq.reservationId!).get()).data();
      assert.equal(manualAmbDoc?.status, 'in_flight');
      assert.equal(manualAmbDoc?.executionPhase, 'provider_invoked');
      assert.equal(manualAmbDoc?.failedAt, undefined);

      const manualRetryAcq = await fsStore.acquireReservation(OWNER_ID, manualAmbHash);
      assert.equal(manualRetryAcq.acquired, false, 'Subsequent manual acquisition blocked after ambiguous failure');
      assert.equal(manualRetryAcq.status, 'in_progress');
    }

    await clearCollections(db, collectionsToClear);
    {
      // 6.3 Zoom pre-provider admission failure releases cleanly; ambiguous Gemini failure stays in_flight
      await db.collection('users').doc(OWNER_ID).set({ email: 'b1_phase@company.com' });
      const prevZoomCid = process.env.ZOOM_CLIENT_ID;
      const prevZoomSec = process.env.ZOOM_CLIENT_SECRET;
      const prevZoomAcc = process.env.ZOOM_ACCOUNT_ID;
      process.env.ZOOM_CLIENT_ID = 'test_zoom_cid';
      process.env.ZOOM_CLIENT_SECRET = 'test_zoom_sec';
      process.env.ZOOM_ACCOUNT_ID = 'test_zoom_acc';

      const zoomBuf = Buffer.from('ZOOM_AMBIGUOUS_GEMINI_TEST_AUDIO');
      const zoomHash = crypto.createHash('sha256').update(zoomBuf).digest('hex');
      const zoomKey = deriveReservationKey(OWNER_ID, zoomHash);

      const mockFetch = async (url: string) => {
        if (url.includes('/oauth/token')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-length', String(zoomBuf.length)]]),
          arrayBuffer: async () => zoomBuf.buffer.slice(zoomBuf.byteOffset, zoomBuf.byteOffset + zoomBuf.byteLength),
        };
      };

      const storedFiles = new Map<string, { buf: Buffer; meta: any }>();
      const mockBucket = {
        file: (p: string) => ({
          save: async (b: Buffer, opts?: any) => {
            storedFiles.set(p, { buf: Buffer.from(b), meta: opts?.metadata?.metadata || {} });
          },
          exists: async () => [storedFiles.has(p)],
          getMetadata: async () => {
            const item = storedFiles.get(p)!;
            return [{ name: p, generation: '202', size: item.buf.length, metadata: item.meta }];
          },
          download: async () => [storedFiles.get(p)!.buf],
        }),
      };

      try {
        // Pre-provider admission failure
        const throttledRes = await importZoomRecording(
          db,
          {
            externalMeetingId: 'zm_adm_1',
            meetingInstanceUuid: 'inst_adm_1',
            hostEmail: 'b1_phase@company.com',
            recordingFiles: [{ id: 'f_adm_1', downloadUrl: 'https://zoom.us/rec/download/adm', fileType: 'M4A' }],
          },
          {
            customFetch: mockFetch as any,
            customStorageBucket: mockBucket as any,
            customReservationStore: fsStore,
            customRateLimiterStore: { admit: () => ({ admitted: false, retryAfter: 5 }) } as any,
            audioDurationProber: async () => ({ durationSeconds: 60, source: 'mock' }) as any,
            quotaService: createMockQuotaService() as any,
          }
        );
        assert.equal(throttledRes.status, 'failed');
        const afterAdmDoc = (await db.collection('transcription_reservations').doc(zoomKey).get()).data();
        assert.equal(afterAdmDoc?.status, 'failed', 'Zoom pre-provider admission failure releases reservation');
        assert.equal(afterAdmDoc?.executionPhase, 'pre_provider');

        // Ambiguous Gemini failure after markProviderInvoked
        let geminiAttempts = 0;
        const failingAiClient = {
          models: {
            generateContent: async () => {
              geminiAttempts++;
              const netErr: any = new Error('Socket hang up during Gemini response');
              netErr.code = 'ECONNRESET';
              throw netErr;
            },
          },
        };

        const zoomAmbRes = await importZoomRecording(
          db,
          {
            externalMeetingId: 'zm_amb_1',
            meetingInstanceUuid: 'inst_amb_1',
            hostEmail: 'b1_phase@company.com',
            recordingFiles: [{ id: 'f_amb_1', downloadUrl: 'https://zoom.us/rec/download/amb', fileType: 'M4A' }],
          },
          {
            customFetch: mockFetch as any,
            customStorageBucket: mockBucket as any,
            customReservationStore: fsStore,
            customAiClient: failingAiClient,
            audioDurationProber: async () => ({ durationSeconds: 60, source: 'mock' }) as any,
            quotaService: createMockQuotaService() as any,
          }
        );
        assert.equal(zoomAmbRes.status, 'failed');
        assert.equal(geminiAttempts, 1);

        const zoomAmbDoc = (await db.collection('transcription_reservations').doc(zoomKey).get()).data();
        assert.equal(zoomAmbDoc?.status, 'in_flight', 'Zoom ambiguous Gemini failure keeps reservation in_flight');
        assert.equal(zoomAmbDoc?.executionPhase, 'provider_invoked');
        assert.equal(zoomAmbDoc?.recoveryGeneration, 2);
        assert.equal(zoomAmbDoc?.failedAt, undefined);

        // Subsequent acquisition & Zoom retry remain blocked (0 new Gemini calls)
        const zoomRetryAcq = await fsStore.acquireReservation(OWNER_ID, zoomHash);
        assert.equal(zoomRetryAcq.acquired, false, 'Subsequent acquisition blocked after Zoom ambiguous failure');
        assert.equal(zoomRetryAcq.status, 'in_progress');

        const zoomRetryRes = await importZoomRecording(
          db,
          {
            externalMeetingId: 'zm_amb_2',
            meetingInstanceUuid: 'inst_amb_2',
            hostEmail: 'b1_phase@company.com',
            recordingFiles: [{ id: 'f_amb_2', downloadUrl: 'https://zoom.us/rec/download/amb2', fileType: 'M4A' }],
          },
          {
            customFetch: mockFetch as any,
            customStorageBucket: mockBucket as any,
            customReservationStore: fsStore,
            customAiClient: failingAiClient,
            audioDurationProber: async () => ({ durationSeconds: 60, source: 'mock' }) as any,
            quotaService: createMockQuotaService() as any,
          }
        );
        assert.equal(zoomRetryRes.status, 'transcribing', 'Retry yields while provider_invoked reservation is in_flight');
        assert.equal(geminiAttempts, 1, 'Gemini MUST NOT be invoked again after ambiguous failure');
      } finally {
        process.env.ZOOM_CLIENT_ID = prevZoomCid;
        process.env.ZOOM_CLIENT_SECRET = prevZoomSec;
        process.env.ZOOM_ACCOUNT_ID = prevZoomAcc;
      }
      console.log('  PASS: 6. Manual & Zoom ambiguous failures remain in_flight; pre-provider failures release');
    }

    console.log('\nALL GAP-01 BATCH 1 BARRIER TESTS PASSED!');
  } finally {
    try {
      await admin.app().delete();
    } catch {
      // ignore
    }
    if (emulatorHandle) {
      emulatorHandle.process.kill();
    }
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Batch 1 test failed:', err);
  process.exit(1);
});
