/**
 * Batch 4B.3b.1 — Real Local Firestore Emulator Verification Suite
 *
 * Verifies against the actual Firebase Local Firestore Emulator (127.0.0.1:8088, demo-echonote-test):
 * 1. New recording creation assigns a UUIDv4 lifecycleId.
 * 2. Existing lifecycleId cannot be replaced.
 * 3. A write without a transaction-local read is rejected (MISSING_TRANSACTION_READ).
 * 4. Two concurrent creation attempts cannot overwrite one another.
 * 5. Two concurrent migration attempts cannot overwrite one another.
 * 6. Migration retry preserves the first assigned lifecycleId.
 * 7. Malformed lifecycleIds are reported and not overwritten.
 * 8. Migration dry-run performs no writes.
 * 9. Zoom import fails closed when transaction support is unavailable.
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
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import {
  generateLifecycleId,
  isValidLifecycleId,
  migrateLegacyRecordingLifecycleIds,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';
import { createFirestoreUploadPersistenceAdapter } from '../lib/monitoredSourceFactory.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { finalizeResumableUpload } from '../lib/uploadSessionService.ts';
import { importZoomRecording } from '../lib/zoomRecordingImportService.ts';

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
    const existingApp = admin.apps.find((a: any) => a?.name === 'batch4b3b1-emu');
    const emuApp = existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, 'batch4b3b1-emu');
    const db = admin.firestore(emuApp);
    const uploadAdapter = createFirestoreUploadPersistenceAdapter(db);
    const ingAdapter = createFirestoreIngestionJobPersistenceAdapter(db);

    console.log('Running Batch 4B.3b.1 Real Firestore Emulator Suite...');

    // 1. New recording creation assigns a UUIDv4
    await clearEmulatorDb();
    await test('1. New recording creation assigns a UUIDv4 lifecycleId', async () => {
      const nowIso = '2026-12-14T12:00:00.000Z';
      const session: any = {
        sessionId: 'emu_sess_1',
        recordingId: 'emu_rec_1',
        userId: 'u_emu_1',
        organizationId: null,
        expectedFileName: 'emu.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 1024,
        expectedSha256: 'c'.repeat(64),
        storagePath: 'recordings/u_emu_1/emu_rec_1/emu.webm',
        state: 'initiated',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T14:00:00.000Z',
      };
      await db.collection('uploadSessions').doc('emu_sess_1').set(session);

      const res = await finalizeResumableUpload({
        actor: { uid: 'u_emu_1', email: 'emu1@example.com' } as any,
        sessionId: 'emu_sess_1',
        now: nowIso,
        authAdapter: {
          canAccessProject: async () => true,
          canAccessRecording: async () => true,
          resolveAuthoritativeOrgId: async () => null,
        } as any,
        storageAdapter: {
          getTrustedObjectMetadata: async () => ({
            exists: true,
            storagePath: session.storagePath,
            size: 1024,
            contentType: 'audio/webm',
            generation: '1',
            sha256: 'c'.repeat(64),
          }),
        } as any,
        persistence: uploadAdapter,
      });

      assert.equal(isValidLifecycleId(res.recording.lifecycleId), true);
      const snap = await db.collection('recordings').doc('emu_rec_1').get();
      assert.equal(snap.exists, true);
      assert.equal(snap.data()?.lifecycleId, res.recording.lifecycleId);
    });

    // 2. Existing lifecycleId cannot be replaced
    await test('2. Existing lifecycleId cannot be replaced on update', async () => {
      const snapBefore = await db.collection('recordings').doc('emu_rec_1').get();
      const origLifecycle = snapBefore.data()?.lifecycleId;
      assert.equal(isValidLifecycleId(origLifecycle), true);

      await assert.rejects(
        () =>
          ingAdapter.runTransaction(async (tx) => {
            const rec = await tx.getRecording('emu_rec_1');
            assert.ok(rec);
            await tx.saveRecording({ ...rec, lifecycleId: generateLifecycleId() });
          }),
        (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_ID_IMMUTABLE'
      );

      const snapAfter = await db.collection('recordings').doc('emu_rec_1').get();
      assert.equal(snapAfter.data()?.lifecycleId, origLifecycle);
    });

    // 3. Write without transaction-local read is rejected
    await test('3. Write without transaction-local getRecording() read is rejected', async () => {
      await assert.rejects(
        () =>
          uploadAdapter.runTransaction(async (tx) => {
            await tx.saveRecording({ id: 'emu_noread', userId: 'u_emu_1' } as any);
          }),
        (err: any) => err instanceof RecordingLifecycleError && err.code === 'MISSING_TRANSACTION_READ'
      );

      await assert.rejects(
        () =>
          ingAdapter.runTransaction(async (tx) => {
            await tx.saveRecording({ id: 'emu_noread', userId: 'u_emu_1' } as any);
          }),
        (err: any) => err instanceof RecordingLifecycleError && err.code === 'MISSING_TRANSACTION_READ'
      );
      const snap = await db.collection('recordings').doc('emu_noread').get();
      assert.equal(snap.exists, false);
    });

    // 4. Two concurrent creation attempts targeting same recordingId cannot overwrite each other
    await test('4. Two concurrent creation attempts cannot overwrite each other', async () => {
      const nowIso = '2026-12-14T12:00:00.000Z';
      const mkSession = (sid: string, sha: string) => ({
        sessionId: sid,
        recordingId: 'emu_rec_race',
        userId: 'u_emu_1',
        organizationId: null,
        expectedFileName: `${sid}.webm`,
        expectedMimeType: 'audio/webm',
        expectedFileSize: 1024,
        expectedSha256: sha,
        storagePath: `recordings/u_emu_1/emu_rec_race/${sid}.webm`,
        state: 'initiated',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T14:00:00.000Z',
      });
      await db.collection('uploadSessions').doc('emu_race_a').set(mkSession('emu_race_a', 'd'.repeat(64)));
      await db.collection('uploadSessions').doc('emu_race_b').set(mkSession('emu_race_b', 'e'.repeat(64)));

      const runOne = (sid: string, sha: string) =>
        finalizeResumableUpload({
          actor: { uid: 'u_emu_1', email: 'emu1@example.com' } as any,
          sessionId: sid,
          now: nowIso,
          authAdapter: {
            canAccessProject: async () => true,
            canAccessRecording: async () => true,
            resolveAuthoritativeOrgId: async () => null,
          } as any,
          storageAdapter: {
            getTrustedObjectMetadata: async () => ({
              exists: true,
              storagePath: `recordings/u_emu_1/emu_rec_race/${sid}.webm`,
              size: 1024,
              contentType: 'audio/webm',
              generation: '1',
              sha256: sha,
            }),
          } as any,
          persistence: uploadAdapter,
        });

      const results = await Promise.allSettled([
        runOne('emu_race_a', 'd'.repeat(64)),
        runOne('emu_race_b', 'e'.repeat(64)),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal((rejected[0] as PromiseRejectedResult).reason.code, 'RECORDING_ALREADY_EXISTS');

      const winnerSnap = await db.collection('recordings').doc('emu_rec_race').get();
      assert.equal(
        winnerSnap.data()?.lifecycleId,
        (fulfilled[0] as PromiseFulfilledResult<any>).value.recording.lifecycleId
      );
    });

    // 5. Two concurrent migration attempts cannot overwrite one another
    await clearEmulatorDb();
    await test('5. Two concurrent migration attempts cannot overwrite one another', async () => {
      await db.collection('recordings').doc('emu_mig_1').set({ id: 'emu_mig_1', userId: 'u1' });
      await db.collection('recordings').doc('emu_mig_2').set({ id: 'emu_mig_2', userId: 'u1' });

      const [resA, resB] = await Promise.all([
        migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 }),
        migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 }),
      ]);

      assert.equal(resA.migrated + resB.migrated, 2);
      assert.equal(resA.failed + resB.failed, 0);
      const snap1 = await db.collection('recordings').doc('emu_mig_1').get();
      const snap2 = await db.collection('recordings').doc('emu_mig_2').get();
      assert.equal(isValidLifecycleId(snap1.data()?.lifecycleId), true);
      assert.equal(isValidLifecycleId(snap2.data()?.lifecycleId), true);
    });

    // 6. Migration retry preserves the first assigned lifecycleId
    await test('6. Migration retry preserves first assigned lifecycleId', async () => {
      const first1 = (await db.collection('recordings').doc('emu_mig_1').get()).data()?.lifecycleId;
      const first2 = (await db.collection('recordings').doc('emu_mig_2').get()).data()?.lifecycleId;

      const retryRes = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
      assert.equal(retryRes.candidatesObserved, 0);
      assert.equal(retryRes.migrated, 0);
      assert.equal(retryRes.skipped, 2);
      assert.equal((await db.collection('recordings').doc('emu_mig_1').get()).data()?.lifecycleId, first1);
      assert.equal((await db.collection('recordings').doc('emu_mig_2').get()).data()?.lifecycleId, first2);
    });

    // 7. Malformed lifecycleIds are reported and not overwritten
    await test('7. Malformed lifecycleIds are reported and not overwritten', async () => {
      await db.collection('recordings').doc('emu_malformed').set({
        id: 'emu_malformed',
        userId: 'u1',
        fileName: 'private-name.webm',
        lifecycleId: 'bad-id-123',
      });
      const res = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
      assert.equal(res.failed, 1);
      assert.equal(res.failures[0].recordingId, 'emu_malformed');
      assert.equal(res.failures[0].code, 'MALFORMED_LIFECYCLE_ID');
      assert.equal(JSON.stringify(res.failures).includes('private-name.webm'), false);
      const snap = await db.collection('recordings').doc('emu_malformed').get();
      assert.equal(snap.data()?.lifecycleId, 'bad-id-123');
    });

    // 8. Migration dry-run performs no writes
    await test('8. Migration dry-run performs no writes', async () => {
      await db.collection('recordings').doc('emu_dry').set({ id: 'emu_dry', userId: 'u1' });
      const res = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10, dryRun: true });
      assert.equal(res.dryRun, true);
      assert.equal(res.candidatesObserved, 1);
      assert.equal(res.migrated, 0);
      const snap = await db.collection('recordings').doc('emu_dry').get();
      assert.equal(snap.data()?.lifecycleId, undefined);
    });

    // 9. Zoom import fails closed when transaction support is unavailable
    await test('9. Zoom import fails closed when transaction support is unavailable', async () => {
      let recordingWrites = 0;
      const nonTxDb: any = {
        collection: (coll: string) => ({
          doc: (id: string) => ({
            id,
            get: async () => ({
              exists: coll === 'meetingSessions',
              data: () => ({
                userId: 'u1',
                organizationId: null,
                projectId: null,
                externalMeetingId: 'zm_123',
                recordingFiles: [
                  {
                    id: 'file_1',
                    fileType: 'M4A',
                    downloadUrl: 'https://zoom.example.com/rec.m4a',
                    fileSize: 128,
                  },
                ],
              }),
            }),
            set: async () => {
              if (coll === 'recordings') recordingWrites++;
            },
            update: async () => {
              if (coll === 'recordings') recordingWrites++;
            },
          }),
          where: () => ({
            where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
            limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
          }),
        }),
      };

      const prevAccountId = process.env.ZOOM_ACCOUNT_ID;
      const prevClientId = process.env.ZOOM_CLIENT_ID;
      const prevClientSecret = process.env.ZOOM_CLIENT_SECRET;
      process.env.ZOOM_ACCOUNT_ID = 'zm_acc_test';
      process.env.ZOOM_CLIENT_ID = 'zm_cid_test';
      process.env.ZOOM_CLIENT_SECRET = 'zm_sec_test';
      try {
        await assert.rejects(
          () =>
            importZoomRecording(
              nonTxDb,
              {
                organizationId: null,
                projectId: null,
                externalMeetingId: 'zm_123',
                userId: 'u1',
                recordingFiles: [
                  {
                    id: 'file_1',
                    fileType: 'M4A',
                    downloadUrl: 'https://zoom.example.com/rec.m4a',
                    fileSize: 128,
                  },
                ],
              },
              {
                skipAiTranscription: true,
                customFetch: (async (url: string) => {
                  if (String(url).includes('oauth/token')) {
                    return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
                  }
                  return new Response(Buffer.from('audio-bytes'), {
                    status: 200,
                    headers: { 'content-type': 'audio/mp4' },
                  });
                }) as any,
                customStorageBucket: {
                  file: () => ({ save: async () => {} }),
                },
              }
            ),
          (err: any) =>
            (err instanceof RecordingLifecycleError && err.code === 'TRANSACTION_UNAVAILABLE') ||
            (err instanceof TypeError && /runTransaction/i.test(err.message))
        );
        assert.equal(recordingWrites, 0);
      } finally {
        if (prevAccountId === undefined) delete process.env.ZOOM_ACCOUNT_ID; else process.env.ZOOM_ACCOUNT_ID = prevAccountId;
        if (prevClientId === undefined) delete process.env.ZOOM_CLIENT_ID; else process.env.ZOOM_CLIENT_ID = prevClientId;
        if (prevClientSecret === undefined) delete process.env.ZOOM_CLIENT_SECRET; else process.env.ZOOM_CLIENT_SECRET = prevClientSecret;
      }
    });

    console.log(`\nAll ${passed} Batch 4B.3b.1 Emulator tests passed!`);
  } finally {
    await clearEmulatorDb().catch(() => {});
    emu.process.kill();
  }
  process.exit(0);
}

runEmulatorTests().catch((err) => {
  console.error('Batch 4B.3b.1 Emulator suite failed:', err);
  process.exit(1);
});
