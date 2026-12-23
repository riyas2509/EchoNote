import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';

import {
  createDeterministicMockGeminiClient,
  createLocalEmulatorIngestionProcessor,
  isLocalEmulatorIngestionAllowed,
  selectDurableUploadQueueAdapter,
} from '../lib/localEmulatorIngestionProcessor.js';
import { resolveIngestionWorkerProcessor } from '../lib/ingestionWorkerActivation.js';
import { createLocalHttpIngestionQueueAdapter } from '../lib/monitoredSourceFactory.js';
import { registerDurableUploadRoutes } from '../lib/durableUploadRoutes.js';
import { registerIngestionWorkerRoutes } from '../lib/ingestionWorkerRoutes.js';
import {
  createFirestoreUploadAuthorizationAdapter,
  createFirestoreUploadPersistenceAdapter,
} from '../lib/monitoredSourceFactory.js';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.js';
import { createGcsServerAudioStorageAdapter } from '../lib/monitoredSourceStorageAdapter.js';
import { requireAuth, resolveProjectAccess } from '../middleware/auth.js';
import { appAdmin, db, getAdminBucket } from '../lib/firebaseAdmin.js';

const hasEmulators = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST &&
    process.env.FIREBASE_STORAGE_EMULATOR_HOST &&
    process.env.FIREBASE_AUTH_EMULATOR_HOST
);

describe('Local Emulator Ingestion Processor & Queue Wiring (Batch 1A)', () => {
  it('enforces strict environment guards for isLocalEmulatorIngestionAllowed and createLocalEmulatorIngestionProcessor', () => {
    assert.equal(
      isLocalEmulatorIngestionAllowed({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'development',
        STAGING_ISOLATION_REQUIRED: 'false',
      }),
      true
    );

    // Production mode rejected
    assert.equal(
      isLocalEmulatorIngestionAllowed({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'production',
      }),
      false
    );
    assert.throws(() =>
      createLocalEmulatorIngestionProcessor({
        env: { LOCAL_EMULATOR_MODE: 'true', NODE_ENV: 'production' },
      })
    );

    // Staging isolation rejected
    assert.equal(
      isLocalEmulatorIngestionAllowed({
        LOCAL_EMULATOR_MODE: 'true',
        NODE_ENV: 'test',
        STAGING_ISOLATION_REQUIRED: 'true',
      }),
      false
    );
    assert.throws(() =>
      createLocalEmulatorIngestionProcessor({
        env: { LOCAL_EMULATOR_MODE: 'true', NODE_ENV: 'test', STAGING_ISOLATION_REQUIRED: 'true' },
      })
    );

    // Missing LOCAL_EMULATOR_MODE rejected
    assert.equal(
      isLocalEmulatorIngestionAllowed({
        NODE_ENV: 'development',
      }),
      false
    );
    assert.throws(() =>
      createLocalEmulatorIngestionProcessor({
        env: { NODE_ENV: 'development' },
      })
    );
  });

  it('keeps disabled worker activation disabled even with local processor factory', () => {
    let called = 0;
    const res = resolveIngestionWorkerProcessor({
      envVal: 'false',
      processorFactory: () => {
        called++;
        return { isReady: () => true, process: async () => ({ outcome: 'completed' }) };
      },
      logger: () => {},
    });
    assert.equal(res.enabled, false);
    assert.equal(res.processor, null);
    assert.equal(res.status, 'disabled_by_config');
    assert.equal(called, 0);
  });

  it('selects local queue adapter only in permitted emulator mode and Cloud Tasks in production/staging', () => {
    const mockLocal = { provider: 'local_http' as const, enqueueTask: async () => ({ taskName: 'local' }) };
    const mockCloudTasks = { provider: 'cloud_tasks' as const, enqueueTask: async () => ({ taskName: 'ct' }) };

    const localSelected = selectDurableUploadQueueAdapter({
      env: { LOCAL_EMULATOR_MODE: 'true', NODE_ENV: 'development' },
      localQueueAdapter: mockLocal,
      createProductionQueueAdapter: () => mockCloudTasks,
    });
    assert.equal(localSelected, mockLocal);

    const prodSelected = selectDurableUploadQueueAdapter({
      env: { LOCAL_EMULATOR_MODE: 'true', NODE_ENV: 'production' },
      localQueueAdapter: mockLocal,
      createProductionQueueAdapter: () => mockCloudTasks,
    });
    assert.equal(prodSelected, mockCloudTasks);

    const stagingSelected = selectDurableUploadQueueAdapter({
      env: { LOCAL_EMULATOR_MODE: 'true', NODE_ENV: 'test', STAGING_ISOLATION_REQUIRED: 'true' },
      localQueueAdapter: mockLocal,
      createProductionQueueAdapter: () => mockCloudTasks,
    });
    assert.equal(stagingSelected, mockCloudTasks);
  });

  it('provides a deterministic zero-network Gemini mock client', async () => {
    const origFetch = globalThis.fetch;
    let networkCalled = false;
    globalThis.fetch = (async () => {
      networkCalled = true;
      throw new Error('Unexpected network call');
    }) as any;

    try {
      const client = createDeterministicMockGeminiClient();
      const resp1 = await client.models.generateContent({});
      const resp2 = await client.models.generateContent({});
      assert.equal(networkCalled, false);
      assert.equal(resp1.text, resp2.text);
      const parsed = JSON.parse(resp1.text);
      assert.ok(Array.isArray(parsed.transcript) && parsed.transcript.length === 2);
      assert.equal(parsed.transcript[0].speaker, 'Speaker 1');
      assert.ok(parsed.summary?.mainTopic);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe(
  'Local Emulator Durable Upload -> Local HTTP Queue -> Local Worker E2E (Batch 1A)',
  { skip: !hasEmulators },
  () => {
    it('executes upload -> finalize -> local HTTP dispatch -> local processor -> completed job, and fails closed on dispatch error / missing secret / invalid recording', async () => {
      void appAdmin;
      const bucket = getAdminBucket();
      const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!;
      const email = `local_e2e_${Date.now()}@emu.test`;
      const signUpResp = await fetch(
        `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: 'Password123!', returnSecureToken: true }),
        }
      );
      assert.equal(signUpResp.status, 200);
      const { localId: uid } = (await signUpResp.json()) as { localId: string };
      await admin.auth().setCustomUserClaims(uid, { orgId: 'org_local_1a', orgRole: 'owner' });

      const signInResp = await fetch(
        `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: 'Password123!', returnSecureToken: true }),
        }
      );
      const { idToken } = (await signInResp.json()) as { idToken: string };

      await db.collection('organizations').doc('org_local_1a').set({
        id: 'org_local_1a',
        name: 'Local Org 1A',
        ownerId: uid,
        ownerEmail: email,
      });
      await db.collection('projects').doc('proj_local_1a').set({
        id: 'proj_local_1a',
        name: 'Local Project 1A',
        organizationId: 'org_local_1a',
        userId: uid,
        memberIds: [uid],
      });

      const sharedPersistence = createFirestoreIngestionJobPersistenceAdapter(db as any, {
        serverTimestampProvider: () => FieldValue.serverTimestamp(),
      });

      const origLocalMode = process.env.LOCAL_EMULATOR_MODE;
      const origNodeEnv = process.env.NODE_ENV;
      const origSecret = process.env.INTERNAL_WORKER_SECRET;
      const origStaging = process.env.STAGING_ISOLATION_REQUIRED;

      process.env.LOCAL_EMULATOR_MODE = 'true';
      process.env.NODE_ENV = 'test';
      delete process.env.STAGING_ISOLATION_REQUIRED;
      process.env.INTERNAL_WORKER_SECRET = 'local-test-worker-secret-1a';

      const app = express();
      app.use(express.json());

      let serverPort = 0;
      let dynamicQueueAdapter: ReturnType<typeof createLocalHttpIngestionQueueAdapter> | null = null;

      const localProcessor = createLocalEmulatorIngestionProcessor();
      assert.equal(localProcessor.isReady?.(), true);

      registerDurableUploadRoutes({
        app,
        requireAuth,
        isEnabled: () => true,
        verifyProjectAccess: (user, projId) =>
          resolveProjectAccess(db, user, projId, { requiredPermission: 'EDIT_CONTENT' }),
        verifyManualTranscriptionEntitlement: async () => ({ allowed: true }),
        resolveDependencies: () => ({
          uploadPersistence: createFirestoreUploadPersistenceAdapter(db as any, {
            serverTimestampProvider: () => FieldValue.serverTimestamp(),
          }),
          uploadAuthAdapter: createFirestoreUploadAuthorizationAdapter(db as any),
          storageAdapter: createGcsServerAudioStorageAdapter(bucket as any),
          ingestionPersistence: sharedPersistence,
          queueAdapter: dynamicQueueAdapter,
        }),
      });

      registerIngestionWorkerRoutes({
        app,
        persistence: sharedPersistence,
        processor: localProcessor,
        oidcConfig: null,
        localWorkerSecret: 'local-test-worker-secret-1a',
        queueAdapter: {
          provider: 'local_http',
          enqueueTask: (p) => dynamicQueueAdapter!.enqueueTask(p),
        },
      });

      const srv = http.createServer(app);
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      serverPort = (srv.address() as any).port;
      const base = `http://127.0.0.1:${serverPort}`;

      dynamicQueueAdapter = createLocalHttpIngestionQueueAdapter({
        persistence: sharedPersistence,
        awaitDispatch: true,
        workerSecret: 'local-test-worker-secret-1a',
        workerUrl: `${base}/api/internal/workers/ingestion`,
      });

      try {
        const audioBytes = Buffer.from(`local-1a-audio-${Date.now()}`);
        const sha256 = crypto.createHash('sha256').update(audioBytes).digest('hex');
        const authHeaders = { authorization: `Bearer ${idToken}`, 'content-type': 'application/json' };

        // 1. Happy path: initiate -> PUT to Storage Emulator -> finalize -> local HTTP dispatch -> completed
        const initRes = await fetch(`${base}/api/uploads/resumable/initiate`, {
          method: 'POST',
          headers: { ...authHeaders, origin: 'http://localhost:3000' },
          body: JSON.stringify({
            fileName: 'local_1a.webm',
            mimeType: 'audio/webm',
            fileSize: audioBytes.length,
            sha256,
            projectId: 'proj_local_1a',
            idempotencyKey: `local_1a_ok_${Date.now()}`,
          }),
        });
        assert.equal(initRes.status, 201);
        const initBody = (await initRes.json()) as any;

        const putRes = await fetch(initBody.uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': 'audio/webm' },
          body: audioBytes,
        });
        assert.ok(putRes.ok);

        const finRes = await fetch(`${base}/api/uploads/resumable/finalize`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ sessionId: initBody.sessionId }),
        });
        assert.equal(finRes.status, 200, await finRes.clone().text());
        const finBody = (await finRes.json()) as any;
        assert.equal(finBody.taskEnqueued, true);
        assert.ok(finBody.jobId);

        const jobSnap = await db.collection('ingestionJobs').doc(finBody.jobId).get();
        assert.equal(jobSnap.data()?.status, 'completed');

        const recSnap = await db.collection('recordings').doc(finBody.recordingId).get();
        assert.equal(recSnap.data()?.status, 'completed');
        assert.ok(recSnap.data()?.activeTranscriptVersion >= 1);

        // 2. Missing INTERNAL_WORKER_SECRET fails closed & persists dispatch failure
        delete process.env.INTERNAL_WORKER_SECRET;
        dynamicQueueAdapter = createLocalHttpIngestionQueueAdapter({
          persistence: sharedPersistence,
          awaitDispatch: true,
          workerUrl: `${base}/api/internal/workers/ingestion`,
        });

        const failBytes = Buffer.from(`local-1a-fail-${Date.now()}`);
        const failSha = crypto.createHash('sha256').update(failBytes).digest('hex');
        const failInit = await fetch(`${base}/api/uploads/resumable/initiate`, {
          method: 'POST',
          headers: { ...authHeaders, origin: 'http://localhost:3000' },
          body: JSON.stringify({
            fileName: 'local_1a_fail.webm',
            mimeType: 'audio/webm',
            fileSize: failBytes.length,
            sha256: failSha,
            projectId: 'proj_local_1a',
            idempotencyKey: `local_1a_fail_${Date.now()}`,
          }),
        });
        assert.equal(failInit.status, 201);
        const failInitBody = (await failInit.json()) as any;
        await fetch(failInitBody.uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': 'audio/webm' },
          body: failBytes,
        });

        const failFin = await fetch(`${base}/api/uploads/resumable/finalize`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ sessionId: failInitBody.sessionId }),
        });
        assert.equal(failFin.status, 503);
        const failFinBody = (await failFin.json()) as any;
        assert.equal(failFinBody.error, 'QUEUE_DISPATCH_FAILED');
        assert.equal(failFinBody.taskEnqueued, false);
        assert.equal(failFinBody.dispatchStatus, 'failed');

        const failedJobSnap = await db.collection('ingestionJobs').doc(failFinBody.jobId).get();
        assert.equal(failedJobSnap.data()?.dispatchStatus, 'failed');
        assert.equal(failedJobSnap.data()?.lastErrorCode, 'QUEUE_ENQUEUE_FAILED');

        // 3. Invalid lifecycle identity / missing recording does not produce completed job
        const badResult = await localProcessor.process({
          job: {
            ...(jobSnap.data() as any),
            jobId: 'job_missing_rec',
            recordingId: 'rec_does_not_exist',
          },
          workerId: 'worker-test',
          leaseGeneration: 1,
        });
        assert.notEqual(badResult.outcome, 'completed');
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
        if (origLocalMode === undefined) delete process.env.LOCAL_EMULATOR_MODE;
        else process.env.LOCAL_EMULATOR_MODE = origLocalMode;
        if (origNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origNodeEnv;
        if (origSecret === undefined) delete process.env.INTERNAL_WORKER_SECRET;
        else process.env.INTERNAL_WORKER_SECRET = origSecret;
        if (origStaging === undefined) delete process.env.STAGING_ISOLATION_REQUIRED;
        else process.env.STAGING_ISOLATION_REQUIRED = origStaging;
      }
    });
  }
);
