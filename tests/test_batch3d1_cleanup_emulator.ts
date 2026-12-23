import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { db, getAdminBucket } from '../lib/firebaseAdmin.ts';
import { createFirestoreUploadPersistenceAdapter } from '../lib/monitoredSourceFactory.ts';
import { createGcsServerAudioStorageAdapter } from '../lib/monitoredSourceStorageAdapter.ts';
import { cleanupExpiredUploadSession } from '../lib/uploadSessionCleanupService.ts';
import { buildServerStoragePath, type ResumableStorageAdapter } from '../lib/uploadSessionService.ts';
import type { UploadSessionRecord } from '../types.ts';

function ensureEmulatorEnv() {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST must be set');
  assert.ok(process.env.FIREBASE_STORAGE_EMULATOR_HOST, 'FIREBASE_STORAGE_EMULATOR_HOST must be set');
  process.env.VITE_USE_FIREBASE_EMULATOR = 'true';
  process.env.LOCAL_EMULATOR_MODE = 'true';
  process.env.NODE_ENV = 'test';
  process.env.GOOGLE_CLOUD_PROJECT = process.env.GOOGLE_CLOUD_PROJECT || 'echonote-emulator';
}

test('Task 1 (Firestore + Storage Emulator): concurrent cleanup lease contention and pre-delete lease expiry fencing', async () => {
  ensureEmulatorEnv();

  const bucket = getAdminBucket();
  const persistence = createFirestoreUploadPersistenceAdapter(db as any);
  const realStorage: ResumableStorageAdapter = createGcsServerAudioStorageAdapter(bucket as any);

  const runId = crypto.randomUUID().slice(0, 8);
  const orgId = `org-emu-${runId}`;
  const userId = `user-emu-${runId}`;

  // 1. Concurrent cleanup calls on the same expired session: only one acquires lease and deletes
  const rec1 = `rec-conc-${runId}`;
  const sess1Id = `sess-conc-${runId}`;
  const path1 = buildServerStoragePath({
    organizationId: orgId,
    userId,
    recordingId: rec1,
    fileName: 'audio.mp3',
  });
  await bucket.file(path1).save(Buffer.from('fake-mp3-bytes'), {
    contentType: 'audio/mpeg',
    resumable: false,
  });

  const sess1: UploadSessionRecord = {
    sessionId: sess1Id,
    organizationId: orgId,
    userId,
    projectId: null,
    recordingId: rec1,
    storagePath: path1,
    expectedFileName: 'audio.mp3',
    expectedMimeType: 'audio/mpeg',
    expectedFileSize: 14,
    expectedSha256: 'a'.repeat(64),
    state: 'uploading',
    idempotencyKey: `idemp-${rec1}`,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    expiresAt: '2026-12-06T01:00:00.000Z',
  };
  await db.collection('uploadSessions').doc(sess1Id).set(sess1);

  const [res1, res2] = await Promise.all([
    cleanupExpiredUploadSession({
      sessionId: sess1Id,
      persistence,
      storageAdapter: realStorage,
      ownerToken: 'emu-worker-1',
      leaseDurationMs: 30_000,
    }),
    cleanupExpiredUploadSession({
      sessionId: sess1Id,
      persistence,
      storageAdapter: realStorage,
      ownerToken: 'emu-worker-2',
      leaseDurationMs: 30_000,
    }),
  ]);

  const outcomes = [res1.outcome, res2.outcome].sort();
  assert.equal(outcomes.includes('cleaned'), true);
  assert.equal(
    outcomes.includes('skipped_active_cleanup_lease') || outcomes.includes('already_cleaned'),
    true
  );
  const [existsAfterConc] = await bucket.file(path1).exists();
  assert.equal(existsAfterConc, false);

  // 2. Stalled Worker A vs Worker B on real Firestore Emulator
  const rec2 = `rec-stall-${runId}`;
  const sess2Id = `sess-stall-${runId}`;
  const path2 = buildServerStoragePath({
    organizationId: orgId,
    userId,
    recordingId: rec2,
    fileName: 'stalled.mp3',
  });
  await bucket.file(path2).save(Buffer.from('stalled-bytes'), {
    contentType: 'audio/mpeg',
    resumable: false,
  });

  const sess2: UploadSessionRecord = {
    ...sess1,
    sessionId: sess2Id,
    recordingId: rec2,
    storagePath: path2,
    expectedFileName: 'stalled.mp3',
    idempotencyKey: `idemp-${rec2}`,
  };
  await db.collection('uploadSessions').doc(sess2Id).set(sess2);

  let nowMs = Date.parse('2026-12-06T02:00:00.000Z');
  let resumeWorkerA!: () => void;
  const workerABlocked = new Promise<void>((r) => {
    resumeWorkerA = r;
  });
  let signalWorkerAMeta!: () => void;
  const workerAAtMeta = new Promise<void>((r) => {
    signalWorkerAMeta = r;
  });
  let workerADeleteAttempted = false;

  const stallingAdapterA = {
    ...realStorage,
    async getTrustedObjectMetadata(p: string) {
      const meta = await realStorage.getTrustedObjectMetadata(p);
      signalWorkerAMeta();
      await workerABlocked;
      return meta;
    },
    async deleteObject(p: string, opts?: { ifGenerationMatch?: string | number }) {
      workerADeleteAttempted = true;
      return realStorage.deleteObject?.(p, opts);
    },
  };

  const pA = cleanupExpiredUploadSession({
    sessionId: sess2Id,
    persistence,
    storageAdapter: stallingAdapterA,
    ownerToken: 'emu-stalled-A',
    leaseDurationMs: 10_000,
    nowProvider: () => nowMs,
  });

  await workerAAtMeta;
  nowMs += 15_000;

  const pBResult = await cleanupExpiredUploadSession({
    sessionId: sess2Id,
    persistence,
    storageAdapter: realStorage,
    ownerToken: 'emu-owner-B',
    leaseDurationMs: 10_000,
    nowProvider: () => nowMs,
  });
  assert.equal(pBResult.outcome, 'cleaned');

  resumeWorkerA();
  const pAResult = await pA;
  assert.equal(pAResult.outcome, 'skipped_stale_cleanup_owner');
  assert.equal(workerADeleteAttempted, false);

  const [existsAfterStall] = await bucket.file(path2).exists();
  assert.equal(existsAfterStall, false);

  // 3. Batch 3D.1.1 (Firestore + Storage Emulator): delete timeout preserves lease, blocks second worker, and recovers after lease expiry
  const rec3 = `rec-timeout-emu-${runId}`;
  const sess3Id = `sess-timeout-emu-${runId}`;
  const path3 = buildServerStoragePath({
    organizationId: orgId,
    userId,
    recordingId: rec3,
    fileName: 'timeout.mp3',
  });
  await bucket.file(path3).save(Buffer.from('timeout-bytes'), {
    contentType: 'audio/mpeg',
    resumable: false,
  });
  const sess3: UploadSessionRecord = {
    ...sess1,
    sessionId: sess3Id,
    recordingId: rec3,
    storagePath: path3,
    expectedFileName: 'timeout.mp3',
    idempotencyKey: `idemp-${rec3}`,
  };
  await db.collection('uploadSessions').doc(sess3Id).set(sess3);

  let emuNowMs = Date.parse('2026-12-06T04:00:00.000Z');
  let emuDeleteAttempts = 0;
  const hangingStorage = {
    ...realStorage,
    async deleteObject() {
      emuDeleteAttempts += 1;
      await new Promise(() => {}); // Never resolves
    },
  };

  const timedOutEmu = await cleanupExpiredUploadSession({
    sessionId: sess3Id,
    persistence,
    storageAdapter: hangingStorage,
    ownerToken: 'emu-timeout-1',
    leaseDurationMs: 10_000,
    operationTimeoutMs: 40,
    nowProvider: () => emuNowMs,
  });
  assert.equal(timedOutEmu.outcome, 'failed');
  assert.equal(emuDeleteAttempts, 1);

  const snapAfterTimeout = (await db.collection('uploadSessions').doc(sess3Id).get()).data() as UploadSessionRecord;
  assert.equal(snapAfterTimeout.cleanupStatus, 'pending');
  assert.equal(snapAfterTimeout.cleanupOwnerToken, 'emu-timeout-1');

  // Second worker blocked while lease is active
  const blockedEmu = await cleanupExpiredUploadSession({
    sessionId: sess3Id,
    persistence,
    storageAdapter: realStorage,
    ownerToken: 'emu-timeout-2',
    leaseDurationMs: 10_000,
    nowProvider: () => emuNowMs + 2_000,
  });
  assert.equal(blockedEmu.outcome, 'skipped_active_cleanup_lease');

  // After lease expiry, recovery worker deletes the real Storage Emulator object
  emuNowMs += 15_000;
  const recoveredEmu = await cleanupExpiredUploadSession({
    sessionId: sess3Id,
    persistence,
    storageAdapter: realStorage,
    ownerToken: 'emu-timeout-recover',
    leaseDurationMs: 10_000,
    nowProvider: () => emuNowMs,
  });
  assert.equal(recoveredEmu.outcome, 'cleaned');
  const [existsAfterTimeoutRecover] = await bucket.file(path3).exists();
  assert.equal(existsAfterTimeoutRecover, false);
});
