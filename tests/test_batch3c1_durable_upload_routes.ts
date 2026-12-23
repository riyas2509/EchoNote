import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { registerDurableUploadRoutes } from '../lib/durableUploadRoutes';
import { createFirestoreUploadAuthorizationAdapter } from '../lib/monitoredSourceFactory';
import { createGcsServerAudioStorageAdapter } from '../lib/monitoredSourceStorageAdapter';
import {
  buildQueueTaskId,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from '../lib/ingestionJobService';
import { reconcileIngestionJobs } from '../lib/ingestionJobReconciler';
import type {
  ResumableStorageAdapter,
  UploadAuthorizationAdapter,
  UploadPersistenceAdapter,
  UploadTransactionContext,
} from '../lib/uploadSessionService';
import {
  computeFileSha256Hex,
  DurableUploadClientError,
  fetchDurableIngestionJobStatus,
  isDurableUploadIngestionEnabled,
  uploadAndEnqueueDurableIngestion,
} from '../services/durableUploadClient';
import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  IngestionJob,
  UploadSessionRecord,
} from '../types';

function createInMemoryStores() {
  const sessions = new Map<string, UploadSessionRecord>();
  const idempotency = new Map<string, string>();
  const dedup = new Map<string, ContentDedupIndexRecord>();
  const recordings = new Map<string, AudioToTextRecord>();
  const jobs = new Map<string, IngestionJob>();
  const activeWriters = new Map<string, any>();
  const storageObjects = new Map<
    string,
    { bytes: Buffer; contentType: string; generation: string }
  >();

  const uploadPersistence: UploadPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      const tx: UploadTransactionContext = {
        async getSession(id) {
          const s = sessions.get(id);
          return s ? structuredClone(s) : null;
        },
        async getSessionByIdempotencyKey(scope, key) {
          const id = idempotency.get(`${scope}::${key}`);
          if (!id) return null;
          const s = sessions.get(id);
          return s ? structuredClone(s) : null;
        },
        async saveSession(s) {
          sessions.set(s.sessionId, structuredClone(s));
          idempotency.set(
            `${s.organizationId ? `org:${s.organizationId}:${s.userId}` : `user:${s.userId}`}::${s.idempotencyKey}`,
            s.sessionId
          );
        },
        async getDedupRecord(scopeKey) {
          const d = dedup.get(scopeKey);
          return d ? structuredClone(d) : null;
        },
        async createDedupRecordIfAbsent(rec) {
          if (dedup.has(rec.scopeKey)) return { created: false };
          dedup.set(rec.scopeKey, structuredClone(rec));
          return { created: true };
        },
        async getRecording(id) {
          const r = recordings.get(id);
          return r ? structuredClone(r) : null;
        },
        async saveRecording(rec) {
          recordings.set(rec.id, structuredClone(rec));
        },
        async getPurgeGuard() {
          return null;
        },
        async getActiveWriter(recId, wId) {
          const w = activeWriters.get(`${recId}::${wId}`);
          return w ? structuredClone(w) : null;
        },
        async saveActiveWriter(w) {
          activeWriters.set(`${w.recordingId}::${w.writerId}`, structuredClone(w));
        },
      };
      return fn(tx);
    },
  };

  const ingestionPersistence: IngestionJobPersistenceAdapter = {
    async runTransaction(fn) {
      return fn({
        async getJob(id) {
          const j = jobs.get(id);
          return j ? structuredClone(j) : null;
        },
        async saveJob(j) {
          jobs.set(j.jobId, structuredClone(j));
        },
        async getRecording(id) {
          const r = recordings.get(id);
          return r ? structuredClone(r) : null;
        },
        async saveRecording(r) {
          recordings.set(r.id, structuredClone(r));
        },
      });
    },
    async queryJobsForReconciliation({ statuses, limit, cursor }) {
      const sorted = Array.from(jobs.values())
        .filter((j) => statuses.includes(j.status))
        .sort((a, b) => a.jobId.localeCompare(b.jobId));
      const start = cursor ? sorted.findIndex((j) => j.jobId > cursor) : 0;
      const slice = start === -1 ? [] : sorted.slice(start, start + limit);
      return {
        jobs: slice.map((j) => structuredClone(j)),
        nextCursor: slice.length === limit && sorted.length > start + limit ? slice[slice.length - 1].jobId : undefined,
      };
    },
  };

  const deletedPaths: string[] = [];
  const storageAdapter: ResumableStorageAdapter = {
    async createResumableUploadUrl({ storagePath }) {
      return { uploadUrl: `https://mock-gcs.test/upload?path=${encodeURIComponent(storagePath)}` };
    },
    async getTrustedObjectMetadata(storagePath) {
      const obj = storageObjects.get(storagePath);
      if (!obj) return null;
      return {
        exists: true,
        storagePath,
        size: obj.bytes.length,
        contentType: obj.contentType,
        generation: obj.generation,
        sha256: null,
      };
    },
    async computeObjectSha256(storagePath) {
      const obj = storageObjects.get(storagePath);
      if (!obj) return null;
      return crypto.createHash('sha256').update(obj.bytes).digest('hex');
    },
    async deleteObject(storagePath) {
      deletedPaths.push(storagePath);
      storageObjects.delete(storagePath);
    },
  };

  return {
    sessions,
    recordings,
    jobs,
    storageObjects,
    deletedPaths,
    uploadPersistence,
    ingestionPersistence,
    storageAdapter,
  };
}

describe('Batch 3C.1 · Canonical Durable Upload Routes, Auth & Client (In-Memory Mocks)', () => {
  it('1: createFirestoreUploadAuthorizationAdapter verifies project existence, org ownership, and member lists (never short-circuiting on orgId)', async () => {
    const projects = new Map<string, any>([
      ['proj_org_a', { organizationId: 'org_a', userId: 'u_owner', memberIds: ['u_owner', 'u_member'] }],
      ['proj_org_b', { organizationId: 'org_b', userId: 'u_other' }],
      ['proj_org_wide', { organizationId: 'org_a', userId: 'u_owner', visibility: 'organization' }],
      [
        'proj_org_with_viewer',
        {
          organizationId: 'org_a',
          userId: 'u_owner',
          visibility: 'organization',
          collaborators: {
            u_viewer: { role: 'viewer' },
            u_editor: { role: 'member' },
          },
        },
      ],
      ['proj_personal', { userId: 'u_owner' }],
    ]);
    const mockDb: any = {
      collection: (name: string) => ({
        doc: (id: string) => ({
          get: async () => {
            if (name !== 'projects') return { exists: false };
            const d = projects.get(id);
            return d ? { exists: true, data: () => d } : { exists: false };
          },
        }),
      }),
    };

    const auth = createFirestoreUploadAuthorizationAdapter(mockDb);
    assert.equal(await auth.canAccessProject({ uid: 'u_member', orgId: 'org_a' }, 'proj_missing', 'org_a'), false);
    assert.equal(await auth.canAccessProject({ uid: 'u_member', orgId: 'org_a' }, 'proj_org_b', 'org_a'), false);
    assert.equal(await auth.canAccessProject({ uid: 'u_nonmember', orgId: 'org_a' }, 'proj_org_a', 'org_a'), false);
    assert.equal(await auth.canAccessProject({ uid: 'u_member', orgId: 'org_a' }, 'proj_org_a', 'org_a'), true);
    // visibility === 'organization' without explicit restrictions allows same-org member, blocks cross-org
    assert.equal(await auth.canAccessProject({ uid: 'u_any_org_a', orgId: 'org_a' }, 'proj_org_wide', 'org_a'), true);
    assert.equal(await auth.canAccessProject({ uid: 'u_any_org_b', orgId: 'org_b' }, 'proj_org_wide', 'org_b'), false);
    // Read-only viewer and non-members are blocked when explicit collaborator restrictions exist, even with visibility === 'organization'
    assert.equal(await auth.canAccessProject({ uid: 'u_viewer', orgId: 'org_a' }, 'proj_org_with_viewer', 'org_a'), false);
    assert.equal(await auth.canAccessProject({ uid: 'u_nonmember', orgId: 'org_a' }, 'proj_org_with_viewer', 'org_a'), false);
    assert.equal(await auth.canAccessProject({ uid: 'u_editor', orgId: 'org_a' }, 'proj_org_with_viewer', 'org_a'), true);
    assert.equal(await auth.canAccessProject({ uid: 'u_other', orgId: null }, 'proj_personal', null), false);
    assert.equal(await auth.canAccessProject({ uid: 'u_owner', orgId: null }, 'proj_personal', null), true);
  });

  it('2: GCS storage adapter uses createResumableUpload with origin & preconditionOpts and fails closed without unsigned fallback', async () => {
    let capturedOpts: any = null;
    const mockBucket: any = {
      name: 'echonote-staging-reports',
      file: () => ({
        createResumableUpload: async (opts: any) => {
          capturedOpts = opts;
          return ['https://storage.googleapis.com/upload/storage/v1/b/echonote-staging-reports/o?upload_id=abc'];
        },
        getMetadata: async () => [{ size: '0', contentType: 'audio/webm', generation: '1' }],
        createWriteStream: () => {
          throw new Error('unused');
        },
        delete: async () => {},
      }),
    };

    const adapter = createGcsServerAudioStorageAdapter(mockBucket);
    const { uploadUrl } = await adapter.createResumableUploadUrl({
      storagePath: 'tenants/org_a/recordings/rec_1/raw/audio.webm',
      expectedMimeType: 'audio/webm',
      expectedFileSize: 100,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      origin: 'https://staging.echonote.test',
    });
    assert.ok(uploadUrl.includes('upload_id=abc'));
    assert.equal(capturedOpts.origin, 'https://staging.echonote.test');
    assert.equal(capturedOpts.preconditionOpts?.ifGenerationMatch, 0);

    // Fail-closed when createResumableUpload is absent (even if getSignedUrl exists: no single-PUT fallback)
    const signedOnlyBucket: any = {
      name: 'echonote-staging-reports',
      file: () => ({
        getSignedUrl: async () => ['https://signed.test/put'],
        getMetadata: async () => [{ size: '0' }],
        createWriteStream: () => {
          throw new Error('unused');
        },
        delete: async () => {},
      }),
    };
    const signedOnlyAdapter = createGcsServerAudioStorageAdapter(signedOnlyBucket);
    await assert.rejects(
      () =>
        signedOnlyAdapter.createResumableUploadUrl({
          storagePath: 'tenants/org_a/recordings/rec_1/raw/audio.webm',
          expectedMimeType: 'audio/webm',
          expectedFileSize: 100,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      /does not support genuine GCS resumable upload/
    );

    // Fail-closed when createResumableUpload throws (must NOT return unsigned storage.googleapis.com URL)
    const failingBucket: any = {
      name: 'echonote-staging-reports',
      file: () => ({
        createResumableUpload: async () => {
          throw new Error('sign/resumable unavailable');
        },
        getMetadata: async () => [{ size: '0' }],
        createWriteStream: () => {
          throw new Error('unused');
        },
        delete: async () => {},
      }),
    };
    const failingAdapter = createGcsServerAudioStorageAdapter(failingBucket);
    await assert.rejects(
      () =>
        failingAdapter.createResumableUploadUrl({
          storagePath: 'tenants/org_a/recordings/rec_1/raw/audio.webm',
          expectedMimeType: 'audio/webm',
          expectedFileSize: 100,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      /Failed to initiate GCS resumable upload session/
    );
  });

  it('3: routes enforce feature gate, fail closed without queueAdapter, enforce auth/project/validation, handle duplicate & dispatch retry', async () => {
    const stores = createInMemoryStores();
    let enabled = false;
    let queueFail = false;
    let enqueuedCount = 0;

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        if (queueFail) {
          throw new Error('Cloud Tasks transient error');
        }
        enqueuedCount++;
        return { taskName: p.taskId };
      },
    };

    let currentQueue: IngestionQueueAdapter | null = queueAdapter;
    const authAdapter: UploadAuthorizationAdapter = {
      async canAccessProject(actor, projectId, orgId) {
        return projectId === 'proj_ok' && actor.uid === 'usr_1' && orgId === 'org_1';
      },
      async canAccessRecording(actor, recId) {
        const rec = stores.recordings.get(recId);
        return !rec || rec.userId === actor.uid || rec.organizationId === actor.orgId;
      },
    };

    const app = express();
    app.use(express.json());
    registerDurableUploadRoutes({
      app,
      requireAuth: (req: any, res, next) => {
        const hdr = req.headers['x-test-user'];
        if (!hdr) return res.status(401).json({ error: 'Unauthorized' });
        req.user = JSON.parse(String(hdr));
        next();
      },
      isEnabled: () => enabled,
      verifyProjectAccess: async (user, projectId) => {
        if (projectId === 'proj_missing') return { hasAccess: false, notFound: true, reason: 'Not found' };
        if (projectId === 'proj_other_org') return { hasAccess: false, reason: 'Cross-org forbidden' };
        if (projectId === 'proj_ok' && user.uid === 'usr_1') return { hasAccess: true };
        return { hasAccess: false, reason: 'Unauthorized member' };
      },
      verifyManualTranscriptionEntitlement: async () => ({ allowed: true }),
      resolveDependencies: () => ({
        uploadPersistence: stores.uploadPersistence,
        uploadAuthAdapter: authAdapter,
        storageAdapter: stores.storageAdapter,
        ingestionPersistence: stores.ingestionPersistence,
        queueAdapter: currentQueue,
      }),
      logger: () => {},
    });

    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as any).port}`;

    try {
      const u1 = JSON.stringify({ uid: 'usr_1', orgId: 'org_1' });
      const u2 = JSON.stringify({ uid: 'usr_2', orgId: 'org_1' });
      const uOtherOrg = JSON.stringify({ uid: 'usr_3', orgId: 'org_2' });

      // Disabled by default -> 503
      const disabledRes = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(disabledRes.status, 503);

      enabled = true;

      // Missing queueAdapter -> fail closed 503
      currentQueue = null;
      const noQueueRes = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(noQueueRes.status, 503);
      currentQueue = queueAdapter;

      // Unauthenticated -> 401
      assert.equal((await fetch(`${base}/api/uploads/resumable/initiate`, { method: 'POST' })).status, 401);

      const audio1 = Buffer.from('hello-durable-audio-1');
      const sha1 = crypto.createHash('sha256').update(audio1).digest('hex');

      // Project auth matrix: missing (404), cross-org (403), unauthorized member (403)
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/initiate`, {
            method: 'POST',
            headers: { 'x-test-user': u1, 'content-type': 'application/json' },
            body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_missing', idempotencyKey: 'k1' }),
          })
        ).status,
        404
      );
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/initiate`, {
            method: 'POST',
            headers: { 'x-test-user': u1, 'content-type': 'application/json' },
            body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_other_org', idempotencyKey: 'k1' }),
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/initiate`, {
            method: 'POST',
            headers: { 'x-test-user': u2, 'content-type': 'application/json' },
            body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_ok', idempotencyKey: 'k1' }),
          })
        ).status,
        403
      );

      // Tampered authoritative field rejected
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/initiate`, {
            method: 'POST',
            headers: { 'x-test-user': u1, 'content-type': 'application/json' },
            body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, idempotencyKey: 'k1', storagePath: 'evil/path' }),
          })
        ).status,
        403
      );

      // Valid initiation -> 201
      const initRes = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_ok', idempotencyKey: 'k1' }),
      });
      assert.equal(initRes.status, 201);
      const initBody = (await initRes.json()) as any;
      assert.ok(initBody.sessionId);

      // Idempotent replay -> 200 same session
      const replayInit = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_ok', idempotencyKey: 'k1' }),
      });
      assert.equal(replayInit.status, 200);
      assert.equal(((await replayInit.json()) as any).sessionId, initBody.sessionId);

      // Missing object on finalize -> 404
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/finalize`, {
            method: 'POST',
            headers: { 'x-test-user': u1, 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: initBody.sessionId }),
          })
        ).status,
        404
      );

      // Cross-user / cross-tenant finalize -> 403 / 401
      assert.equal(
        (
          await fetch(`${base}/api/uploads/resumable/finalize`, {
            method: 'POST',
            headers: { 'x-test-user': uOtherOrg, 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: initBody.sessionId }),
          })
        ).status,
        403
      );

      // Re-initiate fresh key after failure and upload real matching object
      const initRes2 = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'a.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_ok', idempotencyKey: 'k2' }),
      });
      assert.equal(initRes2.status, 201);
      const s2 = ((await initRes2.json()) as any).sessionId;
      const stored2 = stores.sessions.get(s2)!;
      stores.storageObjects.set(stored2.storagePath, { bytes: audio1, contentType: 'audio/webm', generation: '101' });

      // Dispatch failure -> 503 QUEUE_DISPATCH_FAILED with durable jobId
      queueFail = true;
      const finFail = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: s2 }),
      });
      assert.equal(finFail.status, 503);
      const finFailBody = (await finFail.json()) as any;
      assert.equal(finFailBody.code, 'QUEUE_DISPATCH_FAILED');
      assert.equal(finFailBody.retryable, true);
      assert.ok(finFailBody.jobId);
      assert.equal(stores.recordings.size, 1);
      assert.equal(stores.jobs.size, 1);

      // Retry finalization after queue recovers -> 200, reuses same recording & job
      queueFail = false;
      const finRetry = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: s2 }),
      });
      assert.equal(finRetry.status, 200);
      const finRetryBody = (await finRetry.json()) as any;
      assert.equal(finRetryBody.jobId, finFailBody.jobId);
      assert.equal(finRetryBody.recordingId, finFailBody.recordingId);
      assert.equal(finRetryBody.taskEnqueued, true);
      assert.equal(enqueuedCount, 1);
      assert.equal(stores.recordings.size, 1);
      assert.equal(stores.jobs.size, 1);

      // Duplicate content upload -> duplicate_linked, excluded from new job
      const initDup = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'dup.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_ok', idempotencyKey: 'k3' }),
      });
      const sDup = ((await initDup.json()) as any).sessionId;
      stores.storageObjects.set(stores.sessions.get(sDup)!.storagePath, { bytes: audio1, contentType: 'audio/webm', generation: '202' });
      const finDup = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sDup }),
      });
      assert.equal(finDup.status, 200);
      const finDupBody = (await finDup.json()) as any;
      assert.equal(finDupBody.deduplicated, true);
      assert.equal(finDupBody.jobId, null);
      assert.equal(finDupBody.jobStatus, 'duplicate_linked_excluded');
      assert.equal(stores.jobs.size, 1);

      // Reconciler recovery check for failed dispatch job
      const failedJob = stores.jobs.get(finFailBody.jobId)!;
      stores.jobs.set(failedJob.jobId, { ...failedJob, dispatchStatus: 'failed', lastDispatchError: 'transient' });
      const recRes = await reconcileIngestionJobs({
        persistence: stores.ingestionPersistence,
        queueAdapter,
        logger: () => {},
      });
      const reconciledJob = stores.jobs.get(failedJob.jobId)!;
      assert.equal(recRes.counters.enqueued, 1);
      assert.equal(reconciledJob.dispatchStatus, 'dispatched');
      assert.equal(
        reconciledJob.dispatchTaskId,
        buildQueueTaskId(failedJob.jobId, reconciledJob.dispatchEpoch)
      );

      // Job status endpoint: unauthenticated (401), cross-tenant (403), missing (404), owner (200)
      assert.equal((await fetch(`${base}/api/uploads/resumable/jobs/${failedJob.jobId}`)).status, 401);
      assert.equal(
        (await fetch(`${base}/api/uploads/resumable/jobs/${failedJob.jobId}`, { headers: { 'x-test-user': uOtherOrg } })).status,
        403
      );
      assert.equal(
        (await fetch(`${base}/api/uploads/resumable/jobs/job_missing`, { headers: { 'x-test-user': u1 } })).status,
        404
      );
      const statusResp = await fetch(`${base}/api/uploads/resumable/jobs/${failedJob.jobId}`, {
        headers: { 'x-test-user': u1 },
      });
      assert.equal(statusResp.status, 200);
      const statusBody = (await statusResp.json()) as any;
      assert.equal(statusBody.jobId, failedJob.jobId);
      assert.equal(statusBody.status, 'queued');

      // Session expiry cleans up object uploaded after session expiry
      const initExp = await fetch(`${base}/api/uploads/resumable/initiate`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'exp.webm', mimeType: 'audio/webm', fileSize: audio1.length, sha256: sha1, projectId: 'proj_ok', idempotencyKey: 'k_exp' }),
      });
      const sExp = ((await initExp.json()) as any).sessionId;
      const expRec = stores.sessions.get(sExp)!;
      stores.storageObjects.set(expRec.storagePath, { bytes: audio1, contentType: 'audio/webm', generation: '303' });
      stores.sessions.set(sExp, { ...expRec, expiresAt: new Date(Date.now() - 10_000).toISOString() });
      const finExp = await fetch(`${base}/api/uploads/resumable/finalize`, {
        method: 'POST',
        headers: { 'x-test-user': u1, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sExp }),
      });
      assert.equal(finExp.status, 410);
      assert.equal(stores.deletedPaths.length, 0);
      assert.equal(stores.storageObjects.has(expRec.storagePath), true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('4: frontend durableUploadClient defaults feature gate to false, handles progress, retry, and never calls /api/ai/transcribe-audio', async () => {
    assert.equal(isDurableUploadIngestionEnabled(undefined), false);
    assert.equal(isDurableUploadIngestionEnabled('false'), false);
    assert.equal(isDurableUploadIngestionEnabled('true'), true);

    const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'audio/webm' });
    const sha = await computeFileSha256Hex(blob);
    assert.equal(sha.length, 64);

    const calledUrls: string[] = [];
    let failUploadOnce = true;
    let failFinalizeOnce = true;

    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calledUrls.push(url);
      if (url === '/api/uploads/resumable/initiate') {
        return new Response(
          JSON.stringify({
            sessionId: 'upl_fe_1',
            recordingId: 'rec_fe_1',
            state: 'uploading',
            uploadUrl: 'https://upload.test/session',
            expectedMimeType: 'audio/webm',
          }),
          { status: 201 }
        );
      }
      if (url === '/api/uploads/resumable/finalize') {
        if (failFinalizeOnce) {
          failFinalizeOnce = false;
          return new Response(
            JSON.stringify({ error: 'QUEUE_DISPATCH_FAILED', retryable: true, message: 'retry' }),
            { status: 503 }
          );
        }
        return new Response(
          JSON.stringify({
            sessionId: 'upl_fe_1',
            recordingId: 'rec_fe_1',
            state: 'verified',
            deduplicated: false,
            idempotentReplay: true,
            jobId: 'job_fe_1',
            jobStatus: 'queued',
            taskEnqueued: true,
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url} ${init?.method}`);
    };

    const fakeUpload = async (args: { onProgress?: (p: number) => void }) => {
      if (failUploadOnce) {
        failUploadOnce = false;
        throw new Error('temporary network drop');
      }
      args.onProgress?.(50);
      args.onProgress?.(100);
    };

    // 1. Upload fails -> preserves idempotencyKey
    let firstErr: DurableUploadClientError | null = null;
    try {
      await uploadAndEnqueueDurableIngestion({
        file: blob,
        fileName: 'meeting.webm',
        mimeType: 'audio/webm',
        fetchImpl: fakeFetch,
        uploadImpl: fakeUpload,
      });
    } catch (e: any) {
      firstErr = e;
    }
    assert.ok(firstErr instanceof DurableUploadClientError);
    assert.equal(firstErr.stage, 'upload');
    assert.ok(firstErr.idempotencyKey);

    // 2. Retry upload -> finalize fails 503 -> preserves sessionId
    const progressVals: number[] = [];
    let secondErr: DurableUploadClientError | null = null;
    try {
      await uploadAndEnqueueDurableIngestion({
        file: blob,
        fileName: 'meeting.webm',
        mimeType: 'audio/webm',
        idempotencyKey: firstErr.idempotencyKey,
        onProgress: (p) => progressVals.push(p),
        fetchImpl: fakeFetch,
        uploadImpl: fakeUpload,
      });
    } catch (e: any) {
      secondErr = e;
    }
    assert.deepEqual(progressVals, [50, 100]);
    assert.ok(secondErr instanceof DurableUploadClientError);
    assert.equal(secondErr.stage, 'finalize');
    assert.equal(secondErr.sessionId, 'upl_fe_1');

    // 3. Retry finalize with existingSessionId -> succeeds without re-initiating
    const finalRes = await uploadAndEnqueueDurableIngestion({
      file: blob,
      fileName: 'meeting.webm',
      mimeType: 'audio/webm',
      existingSessionId: secondErr.sessionId,
      idempotencyKey: secondErr.idempotencyKey,
      fetchImpl: fakeFetch,
      uploadImpl: fakeUpload,
    });
    assert.equal(finalRes.recordingId, 'rec_fe_1');
    assert.equal(finalRes.jobId, 'job_fe_1');
    assert.equal(finalRes.taskEnqueued, true);
    assert.ok(!calledUrls.includes('/api/ai/transcribe-audio'));

    const jobStatus = await fetchDurableIngestionJobStatus('job_fe_1', async (url) => {
      assert.equal(url, '/api/uploads/resumable/jobs/job_fe_1');
      return new Response(
        JSON.stringify({
          jobId: 'job_fe_1',
          recordingId: 'rec_fe_1',
          status: 'completed',
          dispatchStatus: 'dispatched',
          attemptCount: 1,
          publishedTranscriptVersion: 1,
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: '2026-12-06T00:00:00.000Z',
        }),
        { status: 200 }
      );
    });
    assert.equal(jobStatus.status, 'completed');
    assert.equal(jobStatus.publishedTranscriptVersion, 1);
  });
});
