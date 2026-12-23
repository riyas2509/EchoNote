import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AudioToTextRecord, IngestionJob } from '../types';
import { createWorkerApp } from '../workerServer';
import {
  buildQueueTaskId,
  createOrEnqueueIngestionJob,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from '../lib/ingestionJobService';
import type { ReconcilerCursorStore } from '../lib/ingestionJobReconciler';
import type {
  IngestionProcessor,
  OidcTokenVerifier,
} from '../lib/ingestionWorkerRoutes';
import { registerTranscriptPaginationRoutes } from '../lib/transcriptPaginationRoutes';
import { resolveMonitoredSourceBridge } from '../lib/monitoredSourceFactory';

function createTestStore() {
  const jobs = new Map<string, IngestionJob>();
  const recordings = new Map<string, AudioToTextRecord>();
  const versions = new Map<string, any>();
  const attempts = new Map<string, any>();

  const persistence: IngestionJobPersistenceAdapter = {
    async runTransaction(fn) {
      return fn({
        async getJob(jobId) {
          const j = jobs.get(jobId);
          return j ? structuredClone(j) : null;
        },
        async saveJob(job) {
          jobs.set(job.jobId, structuredClone(job));
        },
        async getRecording(recId) {
          const r = recordings.get(recId);
          return r ? structuredClone(r) : null;
        },
        async saveRecording(rec) {
          recordings.set(rec.id, structuredClone(rec));
        },
        async getTranscriptVersionMetadata(recId, v) {
          return versions.get(`${recId}:${v}`) ?? null;
        },
        async getStagingAttempt(recId, key) {
          return attempts.get(`${recId}:${key}`) ?? null;
        },
      });
    },
    async queryJobsForReconciliation({ statuses, limit, cursor }) {
      const sorted = Array.from(jobs.values())
        .filter((j) => statuses.includes(j.status))
        .sort((a, b) => a.jobId.localeCompare(b.jobId));
      const startIdx = cursor ? sorted.findIndex((j) => j.jobId > cursor) : 0;
      const slice = startIdx === -1 ? [] : sorted.slice(startIdx, startIdx + limit);
      const nextCursor =
        slice.length === limit && sorted.length > startIdx + limit
          ? slice[slice.length - 1].jobId
          : undefined;
      return { jobs: slice.map((j) => structuredClone(j)), nextCursor };
    },
  };

  let persistedCursor: string | undefined;
  let leaseGen = 0;
  const cursorStore: ReconcilerCursorStore = {
    async claimCursor({ ownerId }) {
      leaseGen++;
      return { ownerId, leaseGeneration: leaseGen, cursor: persistedCursor };
    },
    async renewCursorLease({ leaseGeneration }) {
      return leaseGeneration === leaseGen;
    },
    async advanceCursor({ leaseGeneration, nextCursor }) {
      if (leaseGeneration !== leaseGen) return false;
      persistedCursor = nextCursor;
      return true;
    },
  };

  return { jobs, recordings, versions, attempts, persistence, cursorStore };
}

function makeVerifiedSession(recordingId = 'rec_3a_1') {
  return {
    sessionId: `upl_${recordingId}`,
    recordingId,
    userId: 'usr_1',
    organizationId: 'org_1',
    projectId: null,
    storagePath: `orgs/org_1/recordings/${recordingId}/audio.mp3`,
    expectedFileName: 'audio.mp3',
    expectedFileSize: 1024,
    expectedSizeBytes: 1024,
    expectedMimeType: 'audio/mpeg',
    expectedSha256: 'a'.repeat(64),
    verifiedSha256: 'a'.repeat(64),
    idempotencyKey: `idem_${recordingId}`,
    state: 'verified' as const,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    expiresAt: '2026-12-07T00:00:00.000Z',
  };
}

const VALID_ENV = {
  NODE_ENV: 'test',
  ENABLE_INGESTION_WORKER: 'true',
  INGESTION_RECONCILER_SCHEDULED: 'true',
  INGESTION_WORKER_OIDC_AUDIENCE: 'https://worker.echonote.test/api/internal/workers/ingestion',
  INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: 'tasks@echonote-test.iam.gserviceaccount.com',
  RECONCILER_OIDC_AUDIENCE: 'https://worker.echonote.test/api/internal/workers/ingestion/reconcile',
  RECONCILER_SERVICE_ACCOUNT_EMAIL: 'scheduler@echonote-test.iam.gserviceaccount.com',
};

describe('Batch 3A · Runtime Integration & Dedicated Worker Entrypoint (Mocked)', () => {
  it('2: fails closed at startup when ENABLE_INGESTION_WORKER, queueAdapter, or OIDC config is missing', () => {
    const store = createTestStore();
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        return { taskName: `tasks/${p.taskId}` };
      },
    };
    const processorFactory = (): IngestionProcessor => ({
      isReady: () => true,
      process: async () => ({ outcome: 'completed' }),
    });

    assert.throws(
      () =>
        createWorkerApp({
          env: { ...VALID_ENV, ENABLE_INGESTION_WORKER: 'false' },
          persistence: store.persistence,
          cursorStore: store.cursorStore,
          queueAdapter,
          processorFactory,
          skipFirebaseValidation: true,
        }),
      /not ready/
    );

    assert.throws(
      () =>
        createWorkerApp({
          env: VALID_ENV,
          persistence: store.persistence,
          cursorStore: store.cursorStore,
          queueAdapter: null,
          processorFactory,
          skipFirebaseValidation: true,
        }),
      /Cloud Tasks queue adapter is required/
    );

    assert.throws(
      () =>
        createWorkerApp({
          env: { ...VALID_ENV, INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: '' },
          persistence: store.persistence,
          cursorStore: store.cursorStore,
          queueAdapter,
          processorFactory,
          skipFirebaseValidation: true,
        }),
      /Worker OIDC authentication is required/
    );
  });

  it('1, 3, 4, 5, 6, 7, 8, 9, 10: worker & reconciler routes enforce OIDC, epoch checks, job creation, enqueue failure, and recovery', async () => {
    const store = createTestStore();
    const enqueued: Array<{ taskId: string; dispatchEpoch?: number }> = [];
    let failEnqueue = false;

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        if (failEnqueue) throw new Error('Simulated enqueue outage');
        enqueued.push({ taskId: p.taskId, dispatchEpoch: p.dispatchEpoch });
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const oidcVerifier: OidcTokenVerifier = {
      async verifyBearerToken(token, expectedAud) {
        if (token === 'worker-token') {
          return {
            iss: 'https://accounts.google.com',
            aud: expectedAud,
            email: 'tasks@echonote-test.iam.gserviceaccount.com',
            email_verified: true,
          };
        }
        if (token === 'scheduler-token') {
          return {
            iss: 'https://accounts.google.com',
            aud: expectedAud,
            email: 'scheduler@echonote-test.iam.gserviceaccount.com',
            email_verified: true,
          };
        }
        if (token === 'wrong-sa-token') {
          return {
            iss: 'https://accounts.google.com',
            aud: expectedAud,
            email: 'evil@other.iam.gserviceaccount.com',
            email_verified: true,
          };
        }
        throw new Error('Invalid token');
      },
    };

    const app = createWorkerApp({
      env: VALID_ENV,
      persistence: store.persistence,
      cursorStore: store.cursorStore,
      queueAdapter,
      oidcVerifier,
      skipFirebaseValidation: true,
      logger: () => {},
      processorFactory: () => ({
        isReady: () => true,
        async process({ job, leaseGeneration }) {
          const attemptKey = `${job.recordingId}_att_att1_gen_${leaseGeneration}`;
          store.recordings.set(job.recordingId, {
            id: job.recordingId,
            userId: job.userId,
            organizationId: job.organizationId,
            contentHash: job.contentHash,
            activeTranscriptVersion: 1,
            transcriptStorageMode: 'chunked_v2',
            status: 'processing',
          } as any);
          store.versions.set(`${job.recordingId}:1`, {
            version: 1,
            recordingId: job.recordingId,
            userId: job.userId,
            jobId: job.jobId,
            transcriptionAttemptId: 'att1',
            leaseGeneration,
            contentHash: job.contentHash,
            targetLanguageStrategy: 'original',
            published: true,
            chunkSource: 'staged_attempt',
            stagedAttemptKey: attemptKey,
            chunkCount: 1,
            segmentCount: 1,
            totalBytes: 50,
            createdAt: '2026-12-06T00:00:00.000Z',
          });
          store.attempts.set(`${job.recordingId}:${attemptKey}`, {
            identity: {
              recordingId: job.recordingId,
              jobId: job.jobId,
              leaseOwner: 'worker-1',
              leaseGeneration,
              transcriptionAttemptId: 'att1',
              transcriptVersion: 1,
            },
            status: 'published',
          });
          return {
            outcome: 'completed',
            result: {
              recordingId: job.recordingId,
              transcriptVersion: 1,
              transcriptionAttemptId: 'att1',
              leaseGeneration,
              contentHash: job.contentHash,
              chunkCount: 1,
              segmentCount: 1,
            },
          };
        },
      }),
    });

    const srv = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      // 1. Health endpoint
      const health = await fetch(`${base}/api/health`);
      assert.equal(health.status, 200);

      // 4 & 9. Unauthenticated / invalid OIDC rejected on both endpoints
      assert.equal(
        (await fetch(`${base}/api/internal/workers/ingestion`, { method: 'POST' })).status,
        401
      );
      assert.equal(
        (
          await fetch(`${base}/api/internal/workers/ingestion`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-sa-token' },
            body: JSON.stringify({ jobId: 'x' }),
          })
        ).status,
        403
      );
      assert.equal(
        (await fetch(`${base}/api/internal/workers/ingestion/reconcile`, { method: 'POST' })).status,
        401
      );
      assert.equal(
        (
          await fetch(`${base}/api/internal/workers/ingestion/reconcile`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-sa-token' },
          })
        ).status,
        403
      );

      // 5 & 6. Job creation with enqueue failure -> durable dispatchStatus: 'failed'
      failEnqueue = true;
      const actor = { uid: 'usr_1', orgId: 'org_1', orgRole: 'owner' } as any;
      const createdFail = await createOrEnqueueIngestionJob({
        actor,
        uploadSession: makeVerifiedSession('rec_3a_fail'),
        persistence: store.persistence,
        queueAdapter,
        now: 1000,
      });
      assert.equal(createdFail.job.status, 'queued');
      assert.equal(createdFail.job.dispatchStatus, 'failed');

      // 10. Reconciler endpoint with valid Scheduler OIDC recovers failed dispatch
      failEnqueue = false;
      const recRes = await fetch(`${base}/api/internal/workers/ingestion/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer scheduler-token' },
        body: JSON.stringify({ pageSize: 10, maxPages: 2 }),
      });
      assert.equal(recRes.status, 200);
      const recJson = (await recRes.json()) as any;
      assert.equal(recJson.counters.enqueued, 1);
      assert.equal(store.jobs.get(createdFail.job.jobId)?.dispatchStatus, 'dispatched');

      // 8. Stale dispatch epoch rejected cleanly
      store.jobs.set(createdFail.job.jobId, {
        ...store.jobs.get(createdFail.job.jobId)!,
        dispatchEpoch: 1,
        dispatchTaskId: buildQueueTaskId(createdFail.job.jobId, 1),
      });
      const staleRes = await fetch(`${base}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer worker-token' },
        body: JSON.stringify({ jobId: createdFail.job.jobId, dispatchEpoch: 0 }),
      });
      assert.equal(staleRes.status, 200);
      assert.equal(((await staleRes.json()) as any).reason, 'obsolete_dispatch_epoch');

      // 3 & 7. Valid OIDC + matching dispatchEpoch executes processor and completes job
      const okRes = await fetch(`${base}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer worker-token' },
        body: JSON.stringify({ jobId: createdFail.job.jobId, dispatchEpoch: 1 }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(store.jobs.get(createdFail.job.jobId)?.status, 'completed');

      // 5 (bridge gate): resolveMonitoredSourceBridge stays disabled unless ENABLE_MONITORED_SOURCES === 'true'
      const disabledBridge = resolveMonitoredSourceBridge({ envVal: 'false', logger: () => {} });
      assert.equal(disabledBridge.enabled, false);
      assert.equal(disabledBridge.bridge, null);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('11 & 12: transcript pagination route serves published chunked_v2, hides unpublished attempts, and supports legacy inline transcripts', async () => {
    const app = express();
    app.use(express.json());

    const records = new Map<string, any>([
      [
        'rec_pub',
        {
          id: 'rec_pub',
          activeTranscriptVersion: 1,
          transcriptStorageMode: 'chunked_v2',
          transcript: [],
        },
      ],
      [
        'rec_legacy',
        {
          id: 'rec_legacy',
          transcript: [{ speaker: 'Alice', text: 'Legacy line 1', startMs: 0, endMs: 1000 }],
        },
      ],
    ]);

    registerTranscriptPaginationRoutes({
      app,
      db: {} as any,
      cursorSecret: 'test-cursor-secret-32-chars-minimum',
      requireAuth: (req: any, res, next) => {
        if (!req.headers['x-test-user']) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        req.user = { uid: String(req.headers['x-test-user']) };
        next();
      },
      authorizeRecordingAccess: async (_user, recordingId) => {
        const rec = records.get(recordingId);
        if (!rec) return { authorized: false, status: 404, message: 'Not found' };
        return { authorized: true, status: 200, record: rec };
      },
      chunkReaderOverride: {
        async getVersionMetadata(recordingId, version) {
          if (recordingId === 'rec_pub' && version === 1) {
            return {
              version: 1,
              recordingId,
              userId: 'usr_1',
              jobId: 'job_1',
              transcriptionAttemptId: 'att_1',
              leaseGeneration: 1,
              contentHash: 'a'.repeat(64),
              targetLanguageStrategy: 'original',
              published: true,
              storageMode: 'chunked_v2',
              chunkCount: 1,
              segmentCount: 1,
              totalBytes: 20,
              createdAt: '2026-12-06T00:00:00.000Z',
            };
          }
          // Unpublished version 2 must not be served
          if (recordingId === 'rec_pub' && version === 2) {
            return {
              version: 2,
              recordingId,
              userId: 'usr_1',
              jobId: 'job_2',
              transcriptionAttemptId: 'att_2',
              leaseGeneration: 2,
              contentHash: 'a'.repeat(64),
              targetLanguageStrategy: 'original',
              published: false,
              storageMode: 'chunked_v2',
              chunkCount: 1,
              segmentCount: 1,
              totalBytes: 20,
              createdAt: '2026-12-06T00:00:00.000Z',
            };
          }
          return null;
        },
        async getChunk(recordingId, version, chunkIndex) {
          if (recordingId === 'rec_pub' && version === 1 && chunkIndex === 0) {
            return {
              recordingId,
              version: 1,
              chunkIndex: 0,
              startSegmentIndex: 0,
              endSegmentIndex: 0,
              segmentCount: 1,
              byteLength: 20,
              segments: [
                {
                  segmentId: 'seg_1',
                  speaker: 'Bob',
                  text: 'Published chunk segment',
                  startTime: 0,
                  endTime: 0.5,
                  startMs: 0,
                  endMs: 500,
                },
              ],
              createdAt: '2026-12-06T00:00:00.000Z',
            };
          }
          return null;
        },
      },
    });

    const srv = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      // Unauthenticated -> 401
      assert.equal((await fetch(`${base}/api/recordings/rec_pub/transcript`)).status, 401);

      // Published chunked_v2 retrieval
      const pubRes = await fetch(`${base}/api/recordings/rec_pub/transcript`, {
        headers: { 'x-test-user': 'usr_1' },
      });
      assert.equal(pubRes.status, 200);
      const pubJson = (await pubRes.json()) as any;
      assert.equal(pubJson.segments[0].text, 'Published chunk segment');

      // Unpublished version 2 rejected (404 / not published)
      const unpubRes = await fetch(`${base}/api/recordings/rec_pub/transcript?version=2`, {
        headers: { 'x-test-user': 'usr_1' },
      });
      assert.equal(unpubRes.status >= 400, true);

      // Legacy inline transcript retrieval
      const legRes = await fetch(`${base}/api/recordings/rec_legacy/transcript`, {
        headers: { 'x-test-user': 'usr_1' },
      });
      assert.equal(legRes.status, 200);
      const legJson = (await legRes.json()) as any;
      assert.equal(legJson.segments[0].text, 'Legacy line 1');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
