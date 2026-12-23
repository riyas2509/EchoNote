import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { cleanupExpiredUploadSession } from '../lib/uploadSessionCleanupService.ts';
import {
  buildServerStoragePath,
  type ResumableStorageAdapter,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService.ts';
import {
  DEFAULT_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS,
  createCloudTasksIngestionQueueAdapter,
  type CloudTasksHttpTaskPayload,
} from '../lib/cloudTasksQueueAdapter.ts';
import {
  CloudTasksSdkClientBridge,
  resolveProductionCloudTasksConfig,
} from '../lib/cloudTasksClientFactory.ts';
import { resolveReconcilerGuaranteed } from '../workerServer.ts';
import { registerPdfExportRoutes } from '../lib/pdfExportRoutes.ts';
import type { UploadSessionRecord } from '../types.ts';

function createInMemoryUploadPersistence(initial?: UploadSessionRecord): {
  persistence: UploadPersistenceAdapter;
  sessions: Map<string, UploadSessionRecord>;
} {
  const sessions = new Map<string, UploadSessionRecord>();
  if (initial) {
    sessions.set(initial.sessionId, { ...initial });
  }

  const persistence: UploadPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      const tx: UploadTransactionContext = {
        async getSession(id) {
          const s = sessions.get(id);
          return s ? { ...s } : null;
        },
        async getSessionByIdempotencyKey() {
          return null;
        },
        async saveSession(session) {
          sessions.set(session.sessionId, { ...session });
        },
        async getDedupRecord() {
          return null;
        },
        async createDedupRecordIfAbsent() {
          return { created: true };
        },
        async getRecording() {
          return null;
        },
        async saveRecording() {},
        async getPurgeGuard() {
          return null;
        },
        async getActiveWriter() {
          return null;
        },
        async saveActiveWriter() {},
      };
      return fn(tx);
    },
  };

  return { persistence, sessions };
}

function makeExpiredSession(overrides: Partial<UploadSessionRecord> = {}): UploadSessionRecord {
  const orgId = 'org-1';
  const userId = 'user-1';
  const recordingId = 'rec-3d1';
  const fileName = 'meeting.mp3';
  return {
    sessionId: 'sess-3d1',
    organizationId: orgId,
    userId,
    projectId: null,
    recordingId,
    storagePath: buildServerStoragePath({
      organizationId: orgId,
      userId,
      recordingId,
      fileName,
    }),
    expectedFileName: fileName,
    expectedMimeType: 'audio/mpeg',
    expectedFileSize: 1024,
    expectedSha256: 'a'.repeat(64),
    state: 'uploading',
    idempotencyKey: 'idemp-3d1',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    expiresAt: '2026-12-06T01:00:00.000Z',
    ...overrides,
  };
}

test('Task 1 (in-memory): Worker A stalls before deletion, lease expires, Worker B claims, Worker A aborts without calling deleteObject', async () => {
  const session = makeExpiredSession();
  const { persistence, sessions } = createInMemoryUploadPersistence(session);
  const deleteCalls: Array<{ path: string; gen?: string | number }> = [];

  let currentNowMs = Date.parse('2026-12-06T02:00:00.000Z');
  let workerAResume!: () => void;
  const workerABlocked = new Promise<void>((resolve) => {
    workerAResume = resolve;
  });
  let workerAEnteredMeta!: () => void;
  const workerAMetaStarted = new Promise<void>((resolve) => {
    workerAEnteredMeta = resolve;
  });

  const storageA: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      workerAEnteredMeta();
      await workerABlocked;
      return {
        exists: true,
        storagePath,
        size: 1024,
        contentType: 'audio/mpeg',
        generation: '1001',
      };
    },
    async deleteObject(storagePath, opts) {
      deleteCalls.push({ path: storagePath, gen: opts?.ifGenerationMatch });
    },
  };

  const storageB: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 1024,
        contentType: 'audio/mpeg',
        generation: '1001',
      };
    },
    async deleteObject(storagePath, opts) {
      deleteCalls.push({ path: storagePath, gen: opts?.ifGenerationMatch });
    },
  };

  const workerAPromise = cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storageA,
    ownerToken: 'worker-A',
    leaseDurationMs: 10_000,
    nowProvider: () => currentNowMs,
  });

  await workerAMetaStarted;

  // Advance clock past Worker A's 10s lease
  currentNowMs += 15_000;

  const workerBResult = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storageB,
    ownerToken: 'worker-B',
    leaseDurationMs: 10_000,
    nowProvider: () => currentNowMs,
  });
  assert.equal(workerBResult.outcome, 'cleaned');
  assert.equal(deleteCalls.length, 1);

  // Resume Worker A: pre-delete transactional check must reject without submitting deleteObject
  workerAResume();
  const workerAResult = await workerAPromise;
  assert.equal(workerAResult.outcome, 'skipped_stale_cleanup_owner');
  assert.equal(deleteCalls.length, 1);
  assert.equal(sessions.get(session.sessionId)?.cleanupStatus, 'cleaned');
});

test('Task 1 (in-memory): GCS deletion exceeding operationTimeoutMs preserves active lease and recovers after lease expiry', async () => {
  const session = makeExpiredSession({ sessionId: 'sess-timeout' });
  const { persistence, sessions } = createInMemoryUploadPersistence(session);

  let nowMs = Date.parse('2026-12-06T02:00:00.000Z');
  let failDeleteWithHang = true;
  const storage: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 1024,
        contentType: 'audio/mpeg',
        generation: '2002',
      };
    },
    async deleteObject() {
      if (failDeleteWithHang) {
        await new Promise(() => {}); // Remains unresolved past operationTimeoutMs
      }
    },
  };

  const timedOut = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storage,
    ownerToken: 'worker-timeout',
    leaseDurationMs: 5_000,
    operationTimeoutMs: 50,
    nowProvider: () => nowMs,
  });

  assert.equal(timedOut.outcome, 'failed');
  assert.match(timedOut.error || '', /exceeded bounded timeout/i);
  const storedAfterTimeout = sessions.get(session.sessionId)!;
  assert.equal(storedAfterTimeout.cleanupStatus, 'pending');
  assert.equal(storedAfterTimeout.cleanupOwnerToken, 'worker-timeout');
  assert.ok(storedAfterTimeout.cleanupLeaseExpiresAt);

  // Before lease expires, second worker is blocked
  const blocked = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storage,
    ownerToken: 'worker-blocked',
    leaseDurationMs: 5_000,
    nowProvider: () => nowMs + 1_000,
  });
  assert.equal(blocked.outcome, 'skipped_active_cleanup_lease');

  // After lease expires, recovery run succeeds once GCS responds within bound
  nowMs += 6_000;
  failDeleteWithHang = false;
  const recovered = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storage,
    ownerToken: 'worker-recover',
    leaseDurationMs: 5_000,
    operationTimeoutMs: 500,
    nowProvider: () => nowMs,
  });
  assert.equal(recovered.outcome, 'cleaned');
});

test('Task 1 (in-memory): generation precondition mismatch prevents deleting replacement object & expired owner persistence is rejected', async () => {
  const session = makeExpiredSession({ sessionId: 'sess-gen' });
  const { persistence, sessions } = createInMemoryUploadPersistence(session);

  const storageGenMismatch: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 1024,
        contentType: 'audio/mpeg',
        generation: '3001',
      };
    },
    async deleteObject(_path, opts) {
      assert.equal(opts?.ifGenerationMatch, '3001');
      const err: any = new Error('Precondition Failed: generation mismatch');
      err.code = 412;
      throw err;
    },
  };

  const genResult = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storageGenMismatch,
    ownerToken: 'worker-gen',
  });
  assert.equal(genResult.outcome, 'failed');
  assert.match(genResult.error || '', /generation mismatch/i);
  assert.equal(sessions.get(session.sessionId)?.cleanupStatus, 'delete_failed');

  // Expired owner persistence rejection: lease expires while deleteObject is running
  let nowMs = Date.parse('2026-12-06T03:00:00.000Z');
  const storageSlowFinish: ResumableStorageAdapter = {
    async createResumableUploadUrl() {
      return { uploadUrl: 'https://example.invalid/upload' };
    },
    async getTrustedObjectMetadata(storagePath) {
      return {
        exists: true,
        storagePath,
        size: 1024,
        contentType: 'audio/mpeg',
        generation: '3002',
      };
    },
    async deleteObject() {
      // Advance clock past lease expiry before persistOwnedOutcome runs
      nowMs += 15_000;
    },
  };

  const expiredPersist = await cleanupExpiredUploadSession({
    sessionId: session.sessionId,
    persistence,
    storageAdapter: storageSlowFinish,
    ownerToken: 'worker-slow-persist',
    leaseDurationMs: 10_000,
    nowProvider: () => nowMs,
  });
  assert.equal(expiredPersist.outcome, 'skipped_stale_cleanup_owner');
  assert.equal(sessions.get(session.sessionId)?.cleanupStatus, 'pending');
});

test('Task 2: Cloud Tasks adapter sets explicit dispatchDeadline (default 960s) and validates bounds', async () => {
  const capturedPayloads: CloudTasksHttpTaskPayload[] = [];
  const sdkCaptured: any[] = [];

  const adapter = createCloudTasksIngestionQueueAdapter({
    config: {
      projectId: 'echonote-staging',
      location: 'us-west1',
      queueName: 'echonote-ingestion-queue',
      workerUrl: 'https://echonote-ingestion-worker-xyz-uw.a.run.app/api/internal/workers/ingestion',
      serviceAccountEmail: 'echo-tasks-invoker@echonote-staging.iam.gserviceaccount.com',
    },
    client: {
      async createTask(req) {
        capturedPayloads.push(req.task);
        return { name: req.task.name };
      },
    },
  });

  await adapter.enqueueTask({
    taskId: 'task_job_1',
    jobId: 'job_1',
    jobType: 'audio_transcription',
    dispatchEpoch: 0,
    recordingId: 'rec_1',
    organizationId: 'org_1',
    userId: 'user_1',
    idempotencyKey: 'idemp_1',
  });

  assert.equal(capturedPayloads.length, 1);
  assert.deepEqual(capturedPayloads[0].dispatchDeadline, {
    seconds: DEFAULT_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS,
    nanos: 0,
  });
  assert.equal(DEFAULT_CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS, 960);

  // Verify SDK bridge forwards dispatchDeadline
  const bridge = new CloudTasksSdkClientBridge({
    async createTask(sdkReq) {
      sdkCaptured.push(sdkReq);
      return [{ name: sdkReq?.task?.name || 'ok' }, sdkReq, undefined];
    },
    async getTask() {
      return [null as any, undefined, undefined];
    },
  });
  await bridge.createTask({
    parent: 'projects/echonote-staging/locations/us-west1/queues/echonote-ingestion-queue',
    task: capturedPayloads[0],
  });
  assert.deepEqual(sdkCaptured[0].task.dispatchDeadline, { seconds: 960, nanos: 0 });

  // Verify env parsing & out-of-range rejection
  const cfg = resolveProductionCloudTasksConfig({
    CLOUD_TASKS_PROJECT_ID: 'echonote-staging',
    CLOUD_TASKS_LOCATION: 'us-west1',
    CLOUD_TASKS_QUEUE_NAME: 'echonote-ingestion-queue',
    CLOUD_TASKS_WORKER_URL: 'https://echonote-ingestion-worker-xyz-uw.a.run.app/api/internal/workers/ingestion',
    CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL: 'echo-tasks-invoker@echonote-staging.iam.gserviceaccount.com',
    CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS: '1200',
  });
  assert.equal(cfg?.dispatchDeadlineSeconds, 1200);

  assert.throws(() =>
    resolveProductionCloudTasksConfig({
      CLOUD_TASKS_PROJECT_ID: 'echonote-staging',
      CLOUD_TASKS_LOCATION: 'us-west1',
      CLOUD_TASKS_QUEUE_NAME: 'echonote-ingestion-queue',
      CLOUD_TASKS_WORKER_URL: 'https://echonote-ingestion-worker-xyz-uw.a.run.app/api/internal/workers/ingestion',
      CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL: 'echo-tasks-invoker@echonote-staging.iam.gserviceaccount.com',
      CLOUD_TASKS_DISPATCH_DEADLINE_SECONDS: '2000',
    })
  );
});

test('Task 3: resolveReconcilerGuaranteed stays false unless INGESTION_RECONCILER_SCHEDULED=true and valid auth exists', () => {
  const validOidc = {
    expectedAudience: 'https://worker.example.run.app',
    allowedServiceAccountEmails: ['echo-scheduler@echonote-staging.iam.gserviceaccount.com'],
  };

  assert.equal(
    resolveReconcilerGuaranteed({ INGESTION_RECONCILER_SCHEDULED: 'false' }, validOidc, false),
    false
  );
  assert.equal(resolveReconcilerGuaranteed({}, validOidc, false), false);
  assert.equal(
    resolveReconcilerGuaranteed({ INGESTION_RECONCILER_SCHEDULED: 'true' }, null, false),
    false
  );
  assert.equal(
    resolveReconcilerGuaranteed({ INGESTION_RECONCILER_SCHEDULED: 'true' }, validOidc, false),
    true
  );
});

test('Task 5: PDF export route fails closed with CURSOR_SECRET_UNAVAILABLE when cursor/playback secret is missing', async () => {
  const prevCursor = process.env.TRANSCRIPT_CURSOR_SECRET;
  const prevPlayback = process.env.PLAYBACK_SECRET;
  delete process.env.TRANSCRIPT_CURSOR_SECRET;
  delete process.env.PLAYBACK_SECRET;

  try {
    const app = express();
    app.use(express.json());
    registerPdfExportRoutes({
      app,
      requireAuth: (req: any, _res, next) => {
        req.user = { uid: 'user-1' };
        next();
      },
      authorizeRecordingAccess: async () => ({
        authorized: true,
        status: 200,
        message: 'ok',
        record: {
          id: 'rec-v2',
          transcriptStorageMode: 'chunked_v2',
          activeTranscriptVersion: 1,
        },
      }),
      chunkReaderOverride: {
        async getVersionMetadata() {
          return {
            recordingId: 'rec-v2',
            version: 1,
            published: true,
            chunkCount: 1,
            segmentCount: 1,
            createdAt: '2026-12-06T00:00:00.000Z',
          } as any;
        },
        async getChunk() {
          return {
            recordingId: 'rec-v2',
            version: 1,
            chunkIndex: 0,
            segments: [{ speaker: 'S1', text: 'hello' }],
          } as any;
        },
      },
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/recordings/rec-v2/export/pdf`, {
        method: 'POST',
      });
      const body = (await resp.json()) as any;
      assert.equal(resp.status, 500);
      assert.equal(body.error, 'CURSOR_SECRET_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    if (prevCursor !== undefined) process.env.TRANSCRIPT_CURSOR_SECRET = prevCursor;
    if (prevPlayback !== undefined) process.env.PLAYBACK_SECRET = prevPlayback;
  }
});
