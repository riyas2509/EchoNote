/**
 * Regression Suite: Canonical Worker Auth for POST /api/internal/zoom/process-jobs
 * Verifies:
 * 1. Production server.ts wiring (uses canonical authenticateInternalWorker, no verifyIdToken fallback)
 * 2. Live Express server.ts + Auth/Firestore Emulator enforcement:
 *    - Rejects missing credentials (403)
 *    - Rejects invalid x-cron-key (403)
 *    - Rejects invalid INTERNAL_WORKER_SECRET (403)
 *    - Rejects ordinary Firebase user ID token (403)
 *    - Rejects Firebase platform_admin ID token (403)
 *    - Zero Zoom job mutations on unauthorized requests
 *    - Accepts valid CRON_SECRET (x-cron-key) (200)
 *    - Accepts valid INTERNAL_WORKER_SECRET (Bearer) (200)
 * 3. Express route-level Cloud Scheduler OIDC verification through POST /api/internal/zoom/process-jobs
 * 4. Guaranteed cleanup of Firestore documents and Auth users in finally blocks
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { authenticateInternalWorker } from '../lib/adminWorkerRoutes.ts';
import { registerZoomProcessJobsRoute } from '../lib/zoomRecordingImportService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.VITE_USE_FIREBASE_EMULATOR = 'true';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const PROJECT_ID = process.env.GCLOUD_PROJECT || 'echonote-2509';
const CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-echonote';
const WORKER_SECRET = process.env.INTERNAL_WORKER_SECRET || 'test-internal-worker-secret-echonote';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

async function createUserToken(uid: string, email: string, claims?: Record<string, any>) {
  try { await admin.auth().deleteUser(uid); } catch {}
  await admin.auth().createUser({ uid, email, password: 'Password123!' });
  if (claims) {
    await admin.auth().setCustomUserClaims(uid, claims);
  }
  const customToken = await admin.auth().createCustomToken(uid, claims);
  const res = await fetch(
    `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data: any = await res.json();
  return data.idToken as string;
}

async function runTests() {
  // 1. Verify production server.ts wiring for POST /api/internal/zoom/process-jobs
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf-8');
  const zoomRouteRegMatch = serverSource.match(
    /registerZoomProcessJobsRoute\(\s*app\s*,\s*\{[\s\S]{1,300}?\}\s*\);/
  );
  assert.ok(zoomRouteRegMatch, 'server.ts must register Zoom worker route via registerZoomProcessJobsRoute');
  assert.ok(
    /authenticateWorker:\s*authenticateInternalWorker/.test(zoomRouteRegMatch[0]),
    'server.ts must pass canonical authenticateInternalWorker to registerZoomProcessJobsRoute'
  );
  const zoomHandlerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'lib', 'zoomRecordingImportService.ts'),
    'utf-8'
  );
  assert.ok(
    !/admin\.auth\(\)\.verifyIdToken|decoded\.role\s*===\s*["']admin["']|decoded\.platform_admin/.test(
      zoomHandlerSource
    ),
    'Zoom worker route handler must NOT contain Firebase user verifyIdToken or admin claim fallbacks'
  );
  console.log('PASS 1: Production server.ts wiring verified for registerZoomProcessJobsRoute.');

  // 2. Live HTTP tests against running server.ts + Auth/Firestore emulators
  const ts = Date.now();
  const regUid = `zoom_reg_${ts}`;
  const adminUid = `zoom_padmin_${ts}`;
  const jobId = `zoom_job_auth_test_${ts}`;

  try {
    const regularToken = await createUserToken(regUid, `zoom-reg-${ts}@example.com`);
    const platformAdminToken = await createUserToken(
      adminUid,
      `zoom-padmin-${ts}@example.com`,
      { role: 'admin', platform_admin: true }
    );

    // Seed a queued Zoom job whose status must remain untouched on rejected calls
    await db.collection('zoom_import_jobs').doc(jobId).set({
      id: jobId,
      status: 'pending',
      externalMeetingId: `ext_${ts}`,
      userId: regUid,
      createdAt: new Date(ts).toISOString(),
    });

    const rejectedCases: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'missing credentials', headers: {} },
      { label: 'invalid x-cron-key', headers: { 'x-cron-key': 'wrong-cron-key' } },
      { label: 'invalid Bearer secret', headers: { Authorization: 'Bearer wrong-worker-secret' } },
      { label: 'ordinary Firebase user ID token', headers: { Authorization: `Bearer ${regularToken}` } },
      { label: 'Firebase platform_admin ID token', headers: { Authorization: `Bearer ${platformAdminToken}` } },
    ];

    for (const tc of rejectedCases) {
      const res = await fetch(`${BASE_URL}/api/internal/zoom/process-jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...tc.headers },
        body: JSON.stringify({ batchSize: 1 }),
      });
      assert.equal(res.status, 403, `Expected 403 for ${tc.label}, got ${res.status}`);
    }
    const jobSnapAfterRejects = await db.collection('zoom_import_jobs').doc(jobId).get();
    assert.equal(jobSnapAfterRejects.data()?.status, 'pending', 'Rejected calls must not process Zoom jobs');
    console.log('PASS 2: Unauthorized, invalid, regular-user, and platform-admin tokens rejected with 403 and zero side effects.');

    // Delete job before valid calls so server.ts does not attempt external Zoom OAuth
    await db.collection('zoom_import_jobs').doc(jobId).delete();

    // Valid CRON_SECRET
    const cronRes = await fetch(`${BASE_URL}/api/internal/zoom/process-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-key': CRON_SECRET },
      body: JSON.stringify({ batchSize: 5 }),
    });
    const cronBody: any = await cronRes.json();
    assert.equal(cronRes.status, 200, `Expected 200 for valid CRON_SECRET, got ${JSON.stringify(cronBody)}`);
    assert.equal(cronBody.status, 'ok');

    // Valid INTERNAL_WORKER_SECRET
    const workerRes = await fetch(`${BASE_URL}/api/internal/zoom/process-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WORKER_SECRET}` },
      body: JSON.stringify({ batchSize: 5 }),
    });
    const workerBody: any = await workerRes.json();
    assert.equal(workerRes.status, 200, `Expected 200 for valid INTERNAL_WORKER_SECRET, got ${JSON.stringify(workerBody)}`);
    assert.equal(workerBody.status, 'ok');
    console.log('PASS 3: Live /api/internal/zoom/process-jobs accepts valid CRON_SECRET and INTERNAL_WORKER_SECRET.');
  } finally {
    await db.collection('zoom_import_jobs').doc(jobId).delete().catch(() => {});
    await admin.auth().deleteUser(regUid).catch(() => {});
    await admin.auth().deleteUser(adminUid).catch(() => {});
  }

  // 3. Exercise the ACTUAL production route registration (registerZoomProcessJobsRoute) with controlled OIDC verifier
  const oidcApp = express();
  oidcApp.use(express.json());
  let processCalled = 0;
  let capturedBatchSize: number | undefined;
  const mockOidcClient = {
    verifyIdToken: async ({ idToken, audience }: { idToken: string; audience: string }) => {
      assert.equal(audience, 'https://echonote-api.a.run.app');
      if (idToken === 'valid-scheduler-oidc') {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            email: 'scheduler@echonote.iam.gserviceaccount.com',
            email_verified: true,
          }),
        };
      }
      throw new Error('Invalid OIDC token');
    },
  };
  registerZoomProcessJobsRoute(oidcApp, {
    db: {} as any,
    getBucket: () => ({}),
    authenticateWorker: (req) =>
      authenticateInternalWorker(req, {
        cronSecret: '',
        workerSecret: '',
        schedulerAudience: 'https://echonote-api.a.run.app',
        schedulerServiceAccount: 'scheduler@echonote.iam.gserviceaccount.com',
        oidcClient: mockOidcClient as any,
      }),
    processJobs: async (_db, opts) => {
      processCalled++;
      capturedBatchSize = opts?.batchSize;
      return { processed: 1, succeeded: 1, failed: 0, skipped: 0, results: [] } as any;
    },
  });

  const srv = await new Promise<any>((resolve) => {
    const s = oidcApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (srv.address() as any).port;
    const badOidcRes = await fetch(`http://127.0.0.1:${port}/api/internal/zoom/process-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad-oidc' },
      body: JSON.stringify({ batchSize: 7 }),
    });
    assert.equal(badOidcRes.status, 403);
    assert.equal(processCalled, 0);

    const goodOidcRes = await fetch(`http://127.0.0.1:${port}/api/internal/zoom/process-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-scheduler-oidc' },
      body: JSON.stringify({ batchSize: 7 }),
    });
    const goodOidcBody: any = await goodOidcRes.json();
    assert.equal(goodOidcRes.status, 200);
    assert.equal(goodOidcBody.status, 'ok');
    assert.equal(goodOidcBody.processed, 1);
    assert.equal(processCalled, 1);
    assert.equal(capturedBatchSize, 7);
    console.log('PASS 4: Actual production registerZoomProcessJobsRoute OIDC verification passed.');
  } finally {
    srv.close();
  }

  console.log('\n🎉 ALL ZOOM WORKER CANONICAL AUTHENTICATION REGRESSION TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Zoom worker canonical auth test failed:', err);
  process.exit(1);
});
