import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { registerDurableUploadRoutes } from '../lib/durableUploadRoutes';
import {
  createFirestoreUploadAuthorizationAdapter,
  createFirestoreUploadPersistenceAdapter,
} from '../lib/monitoredSourceFactory';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter';
import { createGcsServerAudioStorageAdapter } from '../lib/monitoredSourceStorageAdapter';
import { requireAuth, resolveProjectAccess } from '../middleware/auth';
import type { IngestionQueueAdapter } from '../lib/ingestionJobService';
import { createWorkerApp } from '../workerServer';
import type { OidcTokenVerifier } from '../lib/ingestionWorkerRoutes';
import { createConfigurableTranscriptionProcessor } from '../lib/ingestionProcessorFactory';
import { registerTranscriptPaginationRoutes } from '../lib/transcriptPaginationRoutes';
import { cleanupExpiredUploadSession } from '../lib/uploadSessionCleanupService';

import { appAdmin, db, getAdminBucket } from '../lib/firebaseAdmin';

const hasEmulators = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST &&
    process.env.FIREBASE_STORAGE_EMULATOR_HOST &&
    process.env.FIREBASE_AUTH_EMULATOR_HOST
);

describe('Batch 3C.1 · Firebase Emulator Integration (Auth + Firestore + Storage Emulators)', { skip: !hasEmulators }, () => {
  it('runs real Auth Emulator token -> initiate -> Storage Emulator resumable upload -> finalize -> Firestore persistence -> dedup -> worker execution -> job status & transcript pagination', async () => {
    void appAdmin;
    const bucket = getAdminBucket();

    // Obtain a real Firebase Auth Emulator ID token with org claims
    const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!;
    const ownerEmail = `owner_${Date.now()}@emu.test`;
    const signUpResp = await fetch(
      `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: ownerEmail, password: 'Password123!', returnSecureToken: true }),
      }
    );
    assert.equal(signUpResp.status, 200, 'Auth Emulator signUp failed');
    const signUpData = (await signUpResp.json()) as { localId: string };
    const ownerUid = signUpData.localId;

    await admin.auth().setCustomUserClaims(ownerUid, { orgId: 'org_emu_a', orgRole: 'owner' });
    const signInResp = await fetch(
      `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: ownerEmail, password: 'Password123!', returnSecureToken: true }),
      }
    );
    assert.equal(signInResp.status, 200, 'Auth Emulator signInWithPassword failed');
    const { idToken } = (await signInResp.json()) as { idToken: string };

    // Seed real Firestore organization and project documents for authorization matrix
    await db.collection('organizations').doc('org_emu_a').set({
      id: 'org_emu_a',
      name: 'Org A',
      ownerId: ownerUid,
      ownerEmail,
    });
    await db.collection('projects').doc('proj_emu_org_a').set({
      id: 'proj_emu_org_a',
      name: 'Org A Project',
      organizationId: 'org_emu_a',
      userId: ownerUid,
      memberIds: [ownerUid],
    });
    await db.collection('projects').doc('proj_emu_org_b').set({
      id: 'proj_emu_org_b',
      name: 'Org B Project',
      organizationId: 'org_emu_b',
      userId: 'usr_emu_b',
      memberIds: ['usr_emu_b'],
    });

    const enqueuedTasks: any[] = [];
    const mockQueueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        enqueuedTasks.push(p);
        return { taskName: p.taskId };
      },
    };

    const app = express();
    app.use(express.json());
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
        ingestionPersistence: createFirestoreIngestionJobPersistenceAdapter(db as any, {
          serverTimestampProvider: () => FieldValue.serverTimestamp(),
        }),
        queueAdapter: mockQueueAdapter,
      }),
    });

    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as any).port}`;

    try {
      // 0. Real requireAuth middleware rejects unauthenticated and invalid tokens
      assert.equal((await fetch(`${base}/api/uploads/resumable/initiate`, { method: 'POST' })).status, 401);
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/initiate`, {
            method: 'POST',
            headers: { authorization: 'Bearer invalid.jwt.token', 'content-type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).status,
        401
      );

      const authHeaders = {
        authorization: `Bearer ${idToken}`,
        'content-type': 'application/json',
      };

      // 1. Authorization checks against real Firestore Emulator
      const nonExistent = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          fileName: 'test.webm',
          mimeType: 'audio/webm',
          fileSize: 12,
          sha256: 'a'.repeat(64),
          projectId: 'proj_does_not_exist',
          idempotencyKey: 'emu_bad_1',
        }),
      });
      assert.equal(nonExistent.status, 404);

      const crossOrg = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          fileName: 'test.webm',
          mimeType: 'audio/webm',
          fileSize: 12,
          sha256: 'a'.repeat(64),
          projectId: 'proj_emu_org_b',
          idempotencyKey: 'emu_bad_2',
        }),
      });
      assert.equal(crossOrg.status, 403);

      // 2. Initiate genuine resumable upload against Storage Emulator
      const audioBytes = Buffer.from(`emu-audio-${Date.now()}`);
      const sha256 = crypto.createHash('sha256').update(audioBytes).digest('hex');

      const initRes = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          fileName: 'meeting.webm',
          mimeType: 'audio/webm',
          fileSize: audioBytes.length,
          sha256,
          projectId: 'proj_emu_org_a',
          idempotencyKey: `emu_k1_${Date.now()}`,
        }),
      });
      assert.equal(initRes.status, 201, await initRes.clone().text());
      const initBody = (await initRes.json()) as any;
      assert.ok(initBody.uploadUrl.includes(process.env.FIREBASE_STORAGE_EMULATOR_HOST!));

      // 3. Upload actual bytes to Storage Emulator resumable upload URI
      const putRes = await fetch(initBody.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'audio/webm' },
        body: audioBytes,
      });
      assert.ok(putRes.ok, `Storage Emulator PUT failed: ${putRes.status}`);

      // 4. Finalize -> server verifies metadata & SHA-256 -> creates recording & ingestionJob in Firestore Emulator
      const finRes = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionId: initBody.sessionId }),
      });
      assert.equal(finRes.status, 200);
      const finBody = (await finRes.json()) as any;
      assert.equal(finBody.taskEnqueued, true);
      assert.equal(finBody.deduplicated, false);
      assert.ok(finBody.jobId);

      // Verify job status endpoint reports queued
      const queuedStatusResp = await fetch(`${base}/api/uploads/resumable/jobs/${finBody.jobId}`, {
        headers: { authorization: `Bearer ${idToken}` },
      });
      assert.equal(queuedStatusResp.status, 200);
      assert.equal(((await queuedStatusResp.json()) as any).status, 'queued');

      const recSnap = await db.collection('recordings').doc(finBody.recordingId).get();
      assert.equal(recSnap.exists, true);
      assert.equal(recSnap.data()?.ingestionJobId, finBody.jobId);
      assert.equal(recSnap.data()?.uploadSessionId, initBody.sessionId);
      assert.ok(recSnap.data()?.createdAt);
      const jobSnap = await db.collection('ingestionJobs').doc(finBody.jobId).get();
      assert.equal(jobSnap.exists, true);
      assert.equal(jobSnap.data()?.status, 'queued');

      // 5. Idempotent replay finalization -> no second recording or job
      const replayFin = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionId: initBody.sessionId }),
      });
      assert.equal(replayFin.status, 200);
      const replayBody = (await replayFin.json()) as any;
      assert.equal(replayBody.idempotentReplay, true);
      assert.equal(replayBody.recordingId, finBody.recordingId);
      assert.equal(replayBody.jobId, finBody.jobId);
      assert.equal(enqueuedTasks.length, 1);

      // 6. Duplicate upload -> duplicate_linked, excluded from new job
      const dupInit = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          fileName: 'meeting_dup.webm',
          mimeType: 'audio/webm',
          fileSize: audioBytes.length,
          sha256,
          projectId: 'proj_emu_org_a',
          idempotencyKey: `emu_dup_${Date.now()}`,
        }),
      });
      const dupInitBody = (await dupInit.json()) as any;
      const dupPut = await fetch(dupInitBody.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'audio/webm' },
        body: audioBytes,
      });
      assert.ok(dupPut.ok);
      const dupFin = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ sessionId: dupInitBody.sessionId }),
      });
      assert.equal(dupFin.status, 200);
      const dupFinBody = (await dupFin.json()) as any;
      assert.equal(dupFinBody.deduplicated, true);
      assert.equal(dupFinBody.jobId, null);
      assert.equal(dupFinBody.recordingId, finBody.recordingId);

      // 7. Worker route execution against real Firestore Emulator job & recording
      const verifier: OidcTokenVerifier = {
        async verifyBearerToken(_token, expectedAud) {
          return {
            iss: 'https://accounts.google.com',
            aud: expectedAud,
            email: 'tasks@echonote-test.iam.gserviceaccount.com',
            email_verified: true,
          };
        },
      };
      const workerPersistence = createFirestoreIngestionJobPersistenceAdapter(db as any, {
        serverTimestampProvider: () => FieldValue.serverTimestamp(),
      });
      const workerApp = createWorkerApp({
        env: {
          NODE_ENV: 'test',
          ENABLE_INGESTION_WORKER: 'true',
          INGESTION_RECONCILER_SCHEDULED: 'true',
          INGESTION_WORKER_OIDC_AUDIENCE: 'https://worker.test',
          INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: 'tasks@echonote-test.iam.gserviceaccount.com',
          RECONCILER_OIDC_AUDIENCE: 'https://reconciler.test',
          RECONCILER_SERVICE_ACCOUNT_EMAIL: 'scheduler@echonote-test.iam.gserviceaccount.com',
        },
        persistence: workerPersistence,
        queueAdapter: mockQueueAdapter,
        oidcVerifier: verifier,
        skipFirebaseValidation: true,
        logger: () => {},
        processorFactory: () =>
          createConfigurableTranscriptionProcessor({
            db: db as any,
            bucket: bucket as any,
            geminiClient: {
              models: {
                generateContent: async () => ({
                  text: JSON.stringify({
                    transcript: [
                      {
                        speaker: 'Speaker 1',
                        text: 'Emulator end-to-end verified transcript',
                        startTime: 0,
                        endTime: 1.2,
                      },
                    ],
                  }),
                }),
              },
            } as any,
            apiKeyProvider: () => 'test-gemini-key',
          }),
      });
      const workerSrv = http.createServer(workerApp);
      await new Promise<void>((r) => workerSrv.listen(0, '127.0.0.1', () => r()));
      try {
        const wAddr = workerSrv.address() as any;
        const wResp = await fetch(`http://127.0.0.1:${wAddr.port}/api/internal/workers/ingestion`, {
          method: 'POST',
          headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
          body: JSON.stringify(enqueuedTasks[0]),
        });
        const wBody = await wResp.text();
        assert.equal(wResp.status, 200, wBody);
        const completedJobSnap = await db.collection('ingestionJobs').doc(finBody.jobId).get();
        assert.equal(
          completedJobSnap.data()?.status,
          'completed',
          `workerResp=${wBody} job=${JSON.stringify({ status: completedJobSnap.data()?.status, errCode: completedJobSnap.data()?.lastErrorCode, errMsg: completedJobSnap.data()?.lastErrorMessage })}`
        );

        // Verify job status endpoint reports completed after worker execution
        const completedStatusResp = await fetch(`${base}/api/uploads/resumable/jobs/${finBody.jobId}`, {
          headers: { authorization: `Bearer ${idToken}` },
        });
        assert.equal(completedStatusResp.status, 200);
        assert.equal(((await completedStatusResp.json()) as any).status, 'completed');

        // 8. Verify published transcript is accessible via transcript pagination route on real Firestore Emulator
        const pgApp = express();
        registerTranscriptPaginationRoutes({
          app: pgApp,
          db,
          cursorSecret: 'emu-cursor-secret-32-chars-minimum-len',
          requireAuth,
          authorizeRecordingAccess: async (_user, recId) => {
            const snap = await db.collection('recordings').doc(recId).get();
            return snap.exists
              ? { authorized: true, status: 200, record: snap.data() as any }
              : { authorized: false, status: 404, message: 'Not found' };
          },
        });
        const pgSrv = http.createServer(pgApp);
        await new Promise<void>((r) => pgSrv.listen(0, '127.0.0.1', () => r()));
        try {
          const pgAddr = pgSrv.address() as any;
          const pgResp = await fetch(
            `http://127.0.0.1:${pgAddr.port}/api/recordings/${finBody.recordingId}/transcript`,
            { headers: { authorization: `Bearer ${idToken}` } }
          );
          assert.equal(pgResp.status, 200);
          const pgBody = (await pgResp.json()) as any;
          assert.ok(Array.isArray(pgBody.segments) && pgBody.segments.length === 1);
          assert.equal(pgBody.segments[0].text, 'Emulator end-to-end verified transcript');
        } finally {
          await new Promise<void>((r) => pgSrv.close(() => r()));
        }

        // 9. Verify cleanupExpiredUploadSession against real Firestore & Storage Emulators
        const expInit = await fetch(`${base}/api/uploads/resumable/initiate`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            fileName: 'abandoned.webm',
            mimeType: 'audio/webm',
            fileSize: audioBytes.length,
            sha256,
            projectId: 'proj_emu_org_a',
            idempotencyKey: `emu_exp_${Date.now()}`,
          }),
        });
        assert.equal(expInit.status, 201);
        const expInitBody = (await expInit.json()) as any;
        const expPut = await fetch(expInitBody.uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': 'audio/webm' },
          body: audioBytes,
        });
        assert.ok(expPut.ok);

        const cleanupRes = await cleanupExpiredUploadSession({
          sessionId: expInitBody.sessionId,
          persistence: createFirestoreUploadPersistenceAdapter(db as any, {
            serverTimestampProvider: () => FieldValue.serverTimestamp(),
          }),
          storageAdapter: createGcsServerAudioStorageAdapter(bucket as any),
          now: Date.now() + 2 * 60 * 60 * 1000,
        });
        assert.equal(cleanupRes.outcome, 'cleaned');
      } finally {
        await new Promise<void>((r) => workerSrv.close(() => r()));
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
