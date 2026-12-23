/**
 * Final Retention Integrity & Completion Gate Verification Suite
 * Runs against Firebase Auth + Firestore + Storage Emulators AND live Express server.ts,
 * plus reusable createRetentionPurgeHandler and creation/import services.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import express from 'express';
import { createRequire } from 'node:module';
import {
  AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS,
  AUTHORITATIVE_RETENTION_YEARS,
  computeAuthoritativeRetentionUntil,
  evaluateAuthoritativeRetentionEligibility,
} from '../lib/retentionPolicyService.ts';
import { createRetentionPurgeHandler } from '../lib/adminWorkerRoutes.ts';
import { purgeRecordingStorageAndDocs } from '../lib/recordingDeletionRoutes.ts';
import { finalizeResumableUpload } from '../lib/uploadSessionService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
process.env.VITE_USE_FIREBASE_EMULATOR = 'true';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const PROJECT_ID = process.env.GCLOUD_PROJECT || 'echonote-2509';
const CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-echonote';

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: PROJECT_ID,
    storageBucket: `${PROJECT_ID}.appspot.com`,
  });
}
const db = admin.firestore();
const bucket = admin.storage().bucket();

async function createTestUser(uid: string, email: string) {
  try { await admin.auth().deleteUser(uid); } catch {}
  await admin.auth().createUser({ uid, email, password: 'Password123!' });
  const customToken = await admin.auth().createCustomToken(uid);
  const res = await fetch(
    `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data: any = await res.json();
  return { uid, email, idToken: data.idToken as string };
}

async function runTests() {
  const ts = Date.now();
  const user = await createTestUser(`ret_user_${ts}`, `ret-user-${ts}@example.com`);

  // 1. Newly created recording via finalizeUploadSession receives 8-year retentionUntil & legalHold=false
  const nowIso = new Date(ts).toISOString();
  const expectedUntil = computeAuthoritativeRetentionUntil(nowIso);
  const expectedYearDiff = new Date(expectedUntil).getUTCFullYear() - new Date(nowIso).getUTCFullYear();
  assert.equal(expectedYearDiff, AUTHORITATIVE_RETENTION_YEARS);

  let savedRec: any = null;
  const sessionObj: any = {
    sessionId: `sess_${ts}`,
    recordingId: `rec_upload_${ts}`,
    userId: user.uid,
    organizationId: null,
    expectedFileName: 'meeting.webm',
    expectedMimeType: 'audio/webm',
    expectedFileSize: 1024,
    expectedSha256: 'a'.repeat(64),
    storagePath: `recordings/${user.uid}/rec_upload_${ts}/meeting.webm`,
    state: 'initiated',
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: new Date(ts + 3600000).toISOString(),
  };
  const finResult = await finalizeResumableUpload({
    actor: { uid: user.uid, email: user.email } as any,
    sessionId: `sess_${ts}`,
    now: nowIso,
    authAdapter: {
      canAccessProject: async () => true,
      canAccessRecording: async () => true,
      resolveAuthoritativeOrgId: async () => null,
    } as any,
    storageAdapter: {
      getTrustedObjectMetadata: async () => ({
        exists: true,
        storagePath: sessionObj.storagePath,
        size: 1024,
        contentType: 'audio/webm',
        generation: '1',
        sha256: 'a'.repeat(64),
      }),
    } as any,
    persistence: {
      getSession: async () => sessionObj,
      updateSession: async () => {},
      runTransaction: async (fn: any) =>
        fn({
          getSession: async () => sessionObj,
          saveSession: async (s: any) => { Object.assign(sessionObj, s); },
          getDedupRecord: async () => null,
          createDedupRecordIfAbsent: async () => ({ created: true }),
          getRecording: async () => null,
          saveRecording: async (rec: any) => {
            savedRec = rec;
          },
          getPurgeGuard: async () => null,
        }),
    } as any,
  });
  assert.ok(savedRec, 'finalizeUploadSession must persist new recording');
  assert.equal(savedRec.retentionUntil, expectedUntil, 'Uploaded recording must receive 8-year retentionUntil');
  assert.equal(savedRec.legalHold, false);
  assert.equal(finResult.recording.retentionUntil, expectedUntil);
  console.log('PASS 1: Newly created recording receives authoritative 8-year retentionUntil.');

  // 2. Seed emulator recordings for live server.ts HTTP tests:
  // a) Active retention (created today, retentionUntil = +8 yrs)
  const recActiveId = `rec_ret_active_${ts}`;
  const recActivePath = `recordings/${user.uid}/${recActiveId}/audio.webm`;
  await bucket.file(recActivePath).save(Buffer.from('active-audio'));
  await db.collection('recordings').doc(recActiveId).set({
    id: recActiveId,
    userId: user.uid,
    ownerEmail: user.email,
    fileName: 'audio.webm',
    storagePath: recActivePath,
    createdAt: nowIso,
    deletedAt: new Date(ts - 10 * 86400000).toISOString(), // soft-deleted 10 days ago, still in 8-yr retention
    retentionUntil: expectedUntil,
    legalHold: false,
  });

  // b) Expired retention + legalHold: true
  const pastIso = new Date(ts - 10 * 86400000).toISOString();
  const ancientIso = '2015-01-01T00:00:00.000Z';
  const recHoldId = `rec_ret_hold_${ts}`;
  const recHoldPath = `recordings/${user.uid}/${recHoldId}/audio.webm`;
  await bucket.file(recHoldPath).save(Buffer.from('hold-audio'));
  await db.collection('recordings').doc(recHoldId).set({
    id: recHoldId,
    userId: user.uid,
    ownerEmail: user.email,
    fileName: 'audio.webm',
    storagePath: recHoldPath,
    createdAt: ancientIso,
    deletedAt: pastIso,
    retentionUntil: pastIso,
    legalHold: true,
    legalHoldReason: 'Litigation hold',
  });

  // c) Expired retention + legalHold: false + linked assets + audit log
  const recExpiredId = `rec_ret_exp_${ts}`;
  const recExpiredPath = `recordings/${user.uid}/${recExpiredId}/audio.webm`;
  await bucket.file(recExpiredPath).save(Buffer.from('expired-audio'));
  await db.collection('recordings').doc(recExpiredId).set({
    id: recExpiredId,
    userId: user.uid,
    ownerEmail: user.email,
    fileName: 'audio.webm',
    storagePath: recExpiredPath,
    createdAt: ancientIso,
    deletedAt: pastIso,
    retentionUntil: pastIso,
    legalHold: false,
  });
  await db.collection('transcriptions').doc(recExpiredId).set({ id: recExpiredId, recordingId: recExpiredId });
  await db.collection('transcriptVersions').doc(`tv_${ts}`).set({ recordingId: recExpiredId });
  await db.collection('transcriptChunks').doc(`tc_${ts}`).set({ recordingId: recExpiredId });
  await db.collection('translationVersions').doc(`trv_${ts}`).set({ recordingId: recExpiredId });
  await db.collection('translationChunks').doc(`trc_${ts}`).set({ recordingId: recExpiredId });
  await db.collection('keywordIntelligence').doc(`ki_${ts}`).set({ recordingId: recExpiredId });
  await db.collection('folderIntelligenceContributions').doc(`fic_${ts}`).set({ recordingId: recExpiredId });
  await db.collection('generatedReports').doc(`rep_${ts}`).set({ meetingId: recExpiredId });
  await db.collection('authAuditLogs').doc(`audit_${ts}`).set({ recordingId: recExpiredId, eventType: 'TEST_KEEP' });

  // d) Missing retention metadata (no retentionUntil, no createdAt/date) -> must fail closed
  const recMissingId = `rec_ret_missing_${ts}`;
  await db.collection('recordings').doc(recMissingId).set({
    id: recMissingId,
    userId: user.uid,
    ownerEmail: user.email,
    fileName: 'audio.webm',
  });

  // 3. Direct DELETE /api/recordings/:id on live server.ts blocked during active retention (409)
  const delActiveRes = await fetch(`${BASE_URL}/api/recordings/${recActiveId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${user.idToken}` },
  });
  const delActiveBody: any = await delActiveRes.json();
  assert.equal(delActiveRes.status, 409, `Expected 409 for active retention delete, got ${delActiveRes.status}: ${JSON.stringify(delActiveBody)}`);
  assert.equal(delActiveBody.code, 'RETENTION_PERIOD_ACTIVE');
  assert.equal((await db.collection('recordings').doc(recActiveId).get()).exists, true);
  console.log('PASS 2: Live DELETE /api/recordings/:id blocked during active 8-year retention.');

  // 4. Direct DELETE /api/recordings/:id blocked under legalHold (even if retention expired)
  const delHoldRes = await fetch(`${BASE_URL}/api/recordings/${recHoldId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${user.idToken}` },
  });
  const delHoldBody: any = await delHoldRes.json();
  assert.equal(delHoldRes.status, 409);
  assert.equal(delHoldBody.code, 'LEGAL_HOLD_ACTIVE');
  assert.equal((await db.collection('recordings').doc(recHoldId).get()).exists, true);
  console.log('PASS 3: Live DELETE /api/recordings/:id blocked under legalHold.');

  // 5. Direct DELETE /api/recordings/:id fails closed on missing retention metadata
  const delMissingRes = await fetch(`${BASE_URL}/api/recordings/${recMissingId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${user.idToken}` },
  });
  const delMissingBody: any = await delMissingRes.json();
  assert.equal(delMissingRes.status, 409);
  assert.equal(delMissingBody.code, 'RETENTION_METADATA_MISSING');
  console.log('PASS 4: Live DELETE /api/recordings/:id fails closed when retention metadata is missing.');

  // 6. Live POST /api/admin/retention/purge-expired with retentionDays: 1 CANNOT shorten policy
  const shortPurgeRes = await fetch(`${BASE_URL}/api/admin/retention/purge-expired`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cron-key': CRON_SECRET },
    body: JSON.stringify({ retentionDays: 1, dryRun: false }),
  });
  const shortPurgeBody: any = await shortPurgeRes.json();
  assert.equal(shortPurgeRes.status, 200, `Admin purge failed: ${JSON.stringify(shortPurgeBody)}`);
  assert.equal(shortPurgeBody.effectiveRetentionDays, AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS);
  // recActiveId (soft-deleted 10 days ago, retentionUntil +8yr) must STILL exist!
  assert.equal((await db.collection('recordings').doc(recActiveId).get()).exists, true, '1-day request must NOT purge active 8-yr recording');
  // recHoldId (expired retentionUntil, legalHold: true) must STILL exist!
  assert.equal((await db.collection('recordings').doc(recHoldId).get()).exists, true, 'legalHold recording must NOT be purged');
  // recExpiredId (expired retentionUntil, legalHold: false) MUST be purged along with linked assets, preserving audit log!
  assert.equal((await db.collection('recordings').doc(recExpiredId).get()).exists, false, 'Expired unlocked recording must be purged');
  assert.equal((await db.collection('transcriptions').doc(recExpiredId).get()).exists, false);
  assert.equal((await db.collection('transcriptVersions').doc(`tv_${ts}`).get()).exists, false);
  assert.equal((await db.collection('transcriptChunks').doc(`tc_${ts}`).get()).exists, false);
  assert.equal((await db.collection('translationVersions').doc(`trv_${ts}`).get()).exists, false);
  assert.equal((await db.collection('translationChunks').doc(`trc_${ts}`).get()).exists, false);
  assert.equal((await db.collection('keywordIntelligence').doc(`ki_${ts}`).get()).exists, false);
  assert.equal((await db.collection('folderIntelligenceContributions').doc(`fic_${ts}`).get()).exists, false);
  assert.equal((await db.collection('generatedReports').doc(`rep_${ts}`).get()).exists, false);
  assert.equal((await db.collection('authAuditLogs').doc(`audit_${ts}`).get()).exists, true, 'Audit logs must be preserved');
  const [expStorageExists] = await bucket.file(recExpiredPath).exists();
  assert.equal(expStorageExists, false, 'Expired recording Storage object must be deleted');
  console.log('PASS 5: Live POST /api/admin/retention/purge-expired enforces 8-yr floor, blocks legalHold, cleans linked assets, preserves audit.');

  // 7. Retry idempotency on purge-expired and direct delete
  const retryPurgeRes = await fetch(`${BASE_URL}/api/admin/retention/purge-expired`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cron-key': CRON_SECRET },
    body: JSON.stringify({ retentionDays: 1, dryRun: false }),
  });
  assert.equal(retryPurgeRes.status, 200);
  const retryDelRes = await fetch(`${BASE_URL}/api/recordings/${recExpiredId}?idempotent=true`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${user.idToken}` },
  });
  assert.equal(retryDelRes.status, 200);
  console.log('PASS 6: Purge and delete retries are idempotent.');

  // 8. Also verify reusable createRetentionPurgeHandler directly against same policy
  const handlerApp = express();
  handlerApp.use(express.json());
  handlerApp.post(
    '/api/admin/retention/purge-expired',
    createRetentionPurgeHandler({
      db,
      getBucket: () => bucket,
      purgeRecordingStorageAndDocs,
      authenticateWorker: async () => ({ authorized: true, identity: 'direct-handler-test' }),
    })
  );
  const srv = await new Promise<any>((resolve) => {
    const s = handlerApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const hPort = (srv.address() as any).port;
  try {
    const hRes = await fetch(`http://127.0.0.1:${hPort}/api/admin/retention/purge-expired`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retentionDays: 1, dryRun: true }),
    });
    const hBody: any = await hRes.json();
    assert.equal(hRes.status, 200);
    assert.equal(hBody.effectiveRetentionDays, AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS);
    assert.ok(!hBody.eligibleRecordingIds.includes(recActiveId));
    assert.ok(!hBody.eligibleRecordingIds.includes(recHoldId));
  } finally {
    srv.close();
  }
  console.log('PASS 7: Reusable createRetentionPurgeHandler enforces identical 8-yr policy.');

  // 9. Verify invalid retentionUntil fails closed in centralized evaluator
  const badMeta = evaluateAuthoritativeRetentionEligibility({
    recording: { id: 'bad', retentionUntil: 'not-a-date', legalHold: false },
    mode: 'direct_delete',
  });
  assert.equal(badMeta.allowed, false);
  assert.equal(badMeta.code, 'RETENTION_METADATA_INVALID');
  console.log('PASS 8: Invalid retentionUntil fails closed.');

  console.log('\n🎉 ALL FINAL RETENTION INTEGRITY & COMPLETION GATE TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Final retention integrity test failed:', err);
  process.exit(1);
});
