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
import {
  reconcileIngestionJobs,
  type ReconcilerCursorStore,
  type ReconcilerLogEvent,
} from '../lib/ingestionJobReconciler';
import type {
  IngestionProcessor,
  OidcTokenVerifier,
} from '../lib/ingestionWorkerRoutes';
import { registerTranscriptPaginationRoutes } from '../lib/transcriptPaginationRoutes';

function createTestStore() {
  const jobs = new Map<string, IngestionJob>();
  const recordings = new Map<string, AudioToTextRecord>();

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

  return { jobs, recordings, persistence };
}

function makeQueuedJob(jobId: string): IngestionJob {
  return {
    jobId,
    schemaVersion: 1,
    recordingId: `rec_${jobId}`,
    uploadSessionId: `upl_${jobId}`,
    userId: 'usr_1',
    organizationId: 'org_1',
    jobType: 'audio_transcription',
    status: 'queued',
    dispatchStatus: 'pending',
    dispatchEpoch: 0,
    dispatchTaskId: buildQueueTaskId(jobId, 0),
    idempotencyKey: `k_${jobId}`,
    contentHash: 'a'.repeat(64),
    attemptCount: 0,
    businessAttemptCount: 0,
    leaseRecoveryCount: 0,
    maxAttempts: 3,
    nextAttemptAt: '2026-12-06T00:00:00.000Z',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    leaseGeneration: 0,
  };
}

const BASE_ENV = {
  NODE_ENV: 'test',
  ENABLE_INGESTION_WORKER: 'true',
  INGESTION_RECONCILER_SCHEDULED: 'true',
  INGESTION_WORKER_OIDC_AUDIENCE: 'https://worker.echonote.test/api/internal/workers/ingestion',
  INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: 'tasks@echonote-test.iam.gserviceaccount.com',
  RECONCILER_OIDC_AUDIENCE: 'https://worker.echonote.test/api/internal/workers/ingestion/reconcile',
  RECONCILER_SERVICE_ACCOUNT_EMAIL: 'scheduler@echonote-test.iam.gserviceaccount.com',
};

const VALID_VERIFIER: OidcTokenVerifier = {
  async verifyBearerToken(_token, expectedAud) {
    const email = expectedAud.includes('reconcile')
      ? 'scheduler@echonote-test.iam.gserviceaccount.com'
      : 'tasks@echonote-test.iam.gserviceaccount.com';
    return {
      iss: 'https://accounts.google.com',
      aud: expectedAud,
      email,
      email_verified: true,
    };
  },
};

describe('Batch 3A.2 · Shutdown Lifecycle & Runtime Compatibility (In-Memory Mocks)', () => {
  it('1: client disconnect does not drop active-request tracking; shutdown cancels processor and waits until settled', async () => {
    const store = createTestStore();
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const { job } = await createOrEnqueueIngestionJob({
      actor: { uid: 'usr_1', orgId: 'org_1', orgRole: 'owner' } as any,
      uploadSession: {
        sessionId: 'upl_disc_1',
        recordingId: 'rec_disc_1',
        userId: 'usr_1',
        organizationId: 'org_1',
        projectId: null,
        storagePath: 'orgs/org_1/recordings/rec_disc_1/audio.mp3',
        expectedFileName: 'audio.mp3',
        expectedFileSize: 1024,
        expectedMimeType: 'audio/mpeg',
        expectedSha256: 'a'.repeat(64),
        verifiedSha256: 'a'.repeat(64),
        idempotencyKey: 'idem_disc_1',
        state: 'verified',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
        expiresAt: '2026-12-07T00:00:00.000Z',
      },
      persistence: store.persistence,
      queueAdapter,
      now: 1000,
    });

    let procStarted!: () => void;
    const procStartedPromise = new Promise<void>((r) => {
      procStarted = r;
    });
    let releaseProcessor!: () => void;
    const releaseProcessorPromise = new Promise<void>((r) => {
      releaseProcessor = r;
    });
    let sawCancel = false;

    const app = createWorkerApp({
      env: BASE_ENV,
      persistence: store.persistence,
      cursorStore: {
        async claimCursor({ ownerId }) {
          return { ownerId, leaseGeneration: 1, cursor: undefined };
        },
        async renewCursorLease() {
          return true;
        },
        async advanceCursor() {
          return true;
        },
      },
      queueAdapter,
      oidcVerifier: VALID_VERIFIER,
      skipFirebaseValidation: true,
      logger: () => {},
      processorFactory: (): IngestionProcessor => ({
        isReady: () => true,
        async process({ abortSignal }) {
          procStarted();
          abortSignal?.addEventListener(
            'abort',
            () => {
              sawCancel = true;
            },
            { once: true }
          );
          await releaseProcessorPromise;
          return { outcome: 'completed' };
        },
      }),
    });

    const srv = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    const port = (srv.address() as { port: number }).port;

    try {
      // Connect via raw http.request and forcibly destroy socket after processor starts
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/internal/workers/ingestion',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer tok',
            },
          },
          () => {}
        );
        req.on('error', () => {});
        req.write(JSON.stringify({ jobId: job.jobId, dispatchEpoch: 0 }));
        req.end();
        procStartedPromise.then(() => {
          req.destroy(); // Simulate client disconnect while processor is still running!
          setTimeout(resolve, 40);
        });
      });

      // Even after socket close, async handler is still tracked!
      assert.equal(app.locals.getActiveRequestCount(), 1);

      // Bounded shutdown while processor is still blocked -> drained must be false, signal aborted
      const partialShutdown = await app.locals.shutdownGracefully(40);
      assert.equal(partialShutdown.drained, false);
      assert.equal(sawCancel, true);
      assert.equal(app.locals.getActiveRequestCount(), 1);

      // Now let processor settle -> active count drops to 0 and shutdown reports drained: true
      releaseProcessor();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(app.locals.getActiveRequestCount(), 0);
      const finalShutdown = await app.locals.shutdownGracefully(100);
      assert.equal(finalShutdown.drained, true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('2: reconciliation aborts cleanly before start, during candidate, between pages, and before cursor advance without advancing cursor', async () => {
    const makeCursorStore = () => {
      let persisted: string | undefined;
      let claimCount = 0;
      let advanceCount = 0;
      const cursorStore: ReconcilerCursorStore = {
        async claimCursor({ ownerId }) {
          claimCount++;
          return { ownerId, leaseGeneration: claimCount, cursor: persisted };
        },
        async renewCursorLease() {
          return true;
        },
        async advanceCursor({ nextCursor }) {
          advanceCount++;
          persisted = nextCursor;
          return true;
        },
      };
      return {
        cursorStore,
        getStats: () => ({ persisted, claimCount, advanceCount }),
      };
    };

    // 2A. Abort before start -> never claims cursor
    const storeA = createTestStore();
    storeA.jobs.set('job_a1', makeQueuedJob('job_a1'));
    const csA = makeCursorStore();
    const acA = new AbortController();
    acA.abort();
    const resA = await reconcileIngestionJobs({
      persistence: storeA.persistence,
      queueAdapter: { provider: 'in_memory_mock', async enqueueTask(p) { return { taskName: p.taskId }; } },
      cursorStore: csA.cursorStore,
      abortSignal: acA.signal,
      logger: () => {},
    });
    assert.equal(resA.aborted, true);
    assert.equal(resA.cursorAdvanced, false);
    assert.equal(csA.getStats().claimCount, 0);
    assert.equal(csA.getStats().advanceCount, 0);

    // 2B. Abort during candidate processing -> stops before next candidate, no cursor advance
    const storeB = createTestStore();
    for (let i = 1; i <= 3; i++) storeB.jobs.set(`job_b${i}`, makeQueuedJob(`job_b${i}`));
    const csB = makeCursorStore();
    const acB = new AbortController();
    let enqB = 0;
    const resB = await reconcileIngestionJobs({
      persistence: storeB.persistence,
      queueAdapter: {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          enqB++;
          if (enqB === 1) acB.abort();
          return { taskName: p.taskId };
        },
      },
      cursorStore: csB.cursorStore,
      pageSize: 3,
      maxPages: 1,
      abortSignal: acB.signal,
      logger: () => {},
    });
    assert.equal(enqB, 1);
    assert.equal(resB.aborted, true);
    assert.equal(resB.cursorAdvanced, false);
    assert.equal(csB.getStats().advanceCount, 0);

    // 2C. Abort between pages -> page 1 completes, page 2 would otherwise be queried, page 2 is never queried
    const makePageStore = (prefix: string) => {
      const base = createTestStore();
      for (let i = 1; i <= 4; i++) base.jobs.set(`${prefix}${i}`, makeQueuedJob(`${prefix}${i}`));
      let queryCount = 0;
      const persistence: IngestionJobPersistenceAdapter = {
        runTransaction: base.persistence.runTransaction,
        async queryJobsForReconciliation(args) {
          queryCount++;
          return base.persistence.queryJobsForReconciliation(args);
        },
      };
      return { persistence, getQueryCount: () => queryCount };
    };

    // Baseline without abort confirms page 2 would otherwise be queried (2 pages total)
    const storeCBase = makePageStore('job_cb');
    const csCBase = makeCursorStore();
    const resCBase = await reconcileIngestionJobs({
      persistence: storeCBase.persistence,
      queueAdapter: {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          return { taskName: p.taskId };
        },
      },
      cursorStore: csCBase.cursorStore,
      pageSize: 2,
      maxPages: 2,
      logger: () => {},
    });
    assert.equal(resCBase.counters.pagesProcessed, 2);
    assert.equal(storeCBase.getQueryCount(), 2);

    // Now abort between page 1 and page 2
    const storeC = makePageStore('job_c');
    const csC = makeCursorStore();
    const acC = new AbortController();
    let enqC = 0;
    const resC = await reconcileIngestionJobs({
      persistence: storeC.persistence,
      queueAdapter: {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          enqC++;
          if (enqC === 2) acC.abort(); // last candidate of page 1
          return { taskName: p.taskId };
        },
      },
      cursorStore: csC.cursorStore,
      pageSize: 2,
      maxPages: 2,
      abortSignal: acC.signal,
      logger: () => {},
    });
    assert.equal(enqC, 2);
    assert.equal(resC.counters.pagesProcessed, 1);
    assert.equal(storeC.getQueryCount(), 1);
    assert.equal(resC.aborted, true);
    assert.equal(resC.cursorAdvanced, false);
    assert.equal(csC.getStats().advanceCount, 0);
    assert.equal(csC.getStats().persisted, undefined);

    // 2D. Abort immediately before cursor advancement (on final candidate of 1-page scan) -> HTTP 503 via route
    const storeD = createTestStore();
    for (let i = 1; i <= 3; i++) storeD.jobs.set(`job_d${i}`, makeQueuedJob(`job_d${i}`));
    const csD = makeCursorStore();
    const acD = new AbortController();
    let enqD = 0;
    const logsD: ReconcilerLogEvent[] = [];
    const resD = await reconcileIngestionJobs({
      persistence: storeD.persistence,
      queueAdapter: {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          enqD++;
          if (enqD === 2) acD.abort();
          return { taskName: p.taskId };
        },
      },
      cursorStore: csD.cursorStore,
      pageSize: 2,
      maxPages: 1,
      abortSignal: acD.signal,
      logger: (ev) => logsD.push(ev),
    });
    assert.equal(resD.aborted, true);
    assert.equal(resD.hasMore, false);
    assert.equal(resD.cursorAdvanced, false);
    assert.equal(csD.getStats().advanceCount, 0);
    assert.ok(logsD.some((e) => e.event === 'reconciler_aborted'));

    // 2E. Abort while claimCursor() is pending -> no query, no candidate processing, no advance, lease expires/reclaimable
    const storeE = makePageStore('job_e');
    const acE = new AbortController();
    let leaseOwner: string | undefined;
    let leaseExpiresAt = 0;
    let leaseGen = 0;
    let advanceCountE = 0;
    let claimEntered!: () => void;
    const claimEnteredPromise = new Promise<void>((r) => {
      claimEntered = r;
    });
    let releaseClaim!: () => void;
    const claimHoldPromise = new Promise<void>((r) => {
      releaseClaim = r;
    });
    let firstClaim = true;
    const cursorStoreE: ReconcilerCursorStore = {
      async claimCursor({ ownerId, leaseDurationMs, nowMs }) {
        if (firstClaim) {
          firstClaim = false;
          claimEntered();
          await claimHoldPromise;
        }
        if (leaseOwner && nowMs < leaseExpiresAt) {
          return null;
        }
        leaseOwner = ownerId;
        leaseExpiresAt = nowMs + leaseDurationMs;
        leaseGen++;
        return { ownerId, leaseGeneration: leaseGen, cursor: undefined };
      },
      async renewCursorLease({ ownerId, leaseGeneration, nowMs }) {
        return leaseOwner === ownerId && leaseGen === leaseGeneration && nowMs < leaseExpiresAt;
      },
      async advanceCursor() {
        advanceCountE++;
        return true;
      },
    };
    let enqE = 0;
    const logsE: ReconcilerLogEvent[] = [];
    const recPromiseE = reconcileIngestionJobs({
      persistence: storeE.persistence,
      queueAdapter: {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          enqE++;
          return { taskName: p.taskId };
        },
      },
      cursorStore: cursorStoreE,
      leaseDurationMs: 60_000,
      nowProvider: () => 10_000,
      abortSignal: acE.signal,
      logger: (ev) => logsE.push(ev),
    });
    await claimEnteredPromise;
    acE.abort();
    releaseClaim();
    const resE = await recPromiseE;
    assert.equal(resE.aborted, true);
    assert.equal(resE.hasMore, false);
    assert.equal(resE.cursorAdvanced, false);
    assert.equal(storeE.getQueryCount(), 0);
    assert.equal(enqE, 0);
    assert.equal(advanceCountE, 0);
    assert.ok(logsE.some((e) => e.event === 'reconciler_aborted' && e.reason === 'aborted_during_claim'));
    // Claimed lease blocks overlapping claim before expiry, and can be reclaimed after expiry
    assert.equal(await cursorStoreE.claimCursor({ ownerId: 'other', leaseDurationMs: 60_000, nowMs: 20_000 }), null);
    const reclaimed = await cursorStoreE.claimCursor({ ownerId: 'other', leaseDurationMs: 60_000, nowMs: 70_000 });
    assert.ok(reclaimed !== null);
    assert.equal(reclaimed.ownerId, 'other');
    assert.equal(reclaimed.leaseGeneration, 2);
  });

  it('2b: real HTTP /api/internal/workers/ingestion/reconcile returns 503 aborted during shutdown without advancing cursor (in-memory mocks)', async () => {
    const storeHttp = createTestStore();
    storeHttp.jobs.set('job_http_1', makeQueuedJob('job_http_1'));

    let persisted: string | undefined;
    let advanceCount = 0;
    const cursorStore: ReconcilerCursorStore = {
      async claimCursor({ ownerId }) {
        return { ownerId, leaseGeneration: 1, cursor: persisted };
      },
      async renewCursorLease() {
        return true;
      },
      async advanceCursor({ nextCursor }) {
        advanceCount++;
        persisted = nextCursor;
        return true;
      },
    };

    let candidateEntered!: () => void;
    const candidateEnteredPromise = new Promise<void>((r) => {
      candidateEntered = r;
    });
    let releaseCandidate!: () => void;
    const candidateHoldPromise = new Promise<void>((r) => {
      releaseCandidate = r;
    });

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        candidateEntered();
        await candidateHoldPromise;
        return { taskName: p.taskId };
      },
    };

    const app = createWorkerApp({
      env: BASE_ENV,
      persistence: storeHttp.persistence,
      cursorStore,
      queueAdapter,
      oidcVerifier: VALID_VERIFIER,
      skipFirebaseValidation: true,
      logger: () => {},
      processorFactory: () => ({
        async process() {
          throw new Error('unused in reconciler test');
        },
      }),
    });

    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const addr = srv.address() as { port: number };

    try {
      const reqPromise = fetch(`http://127.0.0.1:${addr.port}/api/internal/workers/ingestion/reconcile`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-reconciler-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ pageSize: 2, maxPages: 1 }),
      });

      await candidateEnteredPromise;
      assert.equal(app.locals.getActiveRequestCount(), 1);

      const partialShutdown = await app.locals.shutdownGracefully(40);
      assert.equal(partialShutdown.drained, false);
      assert.equal(app.locals.getActiveRequestCount(), 1);

      releaseCandidate();
      const resp = await reqPromise;
      assert.equal(resp.status, 503);
      const body = (await resp.json()) as { status: string; cursorAdvanced: boolean };
      assert.equal(body.status, 'aborted');
      assert.equal(body.cursorAdvanced, false);
      assert.equal(advanceCount, 0);
      assert.equal(persisted, undefined);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(app.locals.getActiveRequestCount(), 0);
      const finalShutdown = await app.locals.shutdownGracefully(100);
      assert.equal(finalShutdown.drained, true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('3: transcript pagination allows single-page without secret, fails closed when signing is required, and checks cross-instance/rotated secrets', async () => {
    const makeApp = (cursorSecret: string) => {
      const app = express();
      registerTranscriptPaginationRoutes({
        app,
        db: {} as any,
        cursorSecret,
        requireAuth: (req: any, _res, next) => {
          req.user = { uid: 'usr_1' };
          next();
        },
        authorizeRecordingAccess: async (_u, id) => {
          if (id === 'rec_leg_single') {
            return {
              authorized: true,
              status: 200,
              record: {
                id,
                transcript: [{ speaker: 'A', text: 'Single legacy', startMs: 0, endMs: 100 }],
              },
            };
          }
          if (id === 'rec_leg_multi') {
            return {
              authorized: true,
              status: 200,
              record: {
                id,
                transcript: Array.from({ length: 5 }, (_, i) => ({
                  speaker: 'A',
                  text: `Seg ${i}`,
                  startMs: i * 100,
                  endMs: (i + 1) * 100,
                })),
              },
            };
          }
          return {
            authorized: true,
            status: 200,
            record: {
              id,
              activeTranscriptVersion: 1,
              transcriptStorageMode: 'chunked_v2',
              transcript: [],
            },
          };
        },
        chunkReaderOverride: {
          async getVersionMetadata(recordingId, version) {
            return {
              version,
              recordingId,
              userId: 'usr_1',
              jobId: 'job_1',
              transcriptionAttemptId: 'att_1',
              leaseGeneration: 1,
              contentHash: 'a'.repeat(64),
              targetLanguageStrategy: 'original',
              published: true,
              storageMode: 'chunked_v2',
              chunkCount: recordingId === 'rec_v2_multi' ? 2 : 1,
              segmentCount: recordingId === 'rec_v2_multi' ? 4 : 1,
              totalBytes: 50,
              createdAt: '2026-12-06T00:00:00.000Z',
            };
          },
          async getChunk(recordingId, version, chunkIndex) {
            const count = recordingId === 'rec_v2_multi' ? 2 : 1;
            const segs =
              count === 1
                ? [{ segmentId: 's0', speaker: 'B', text: 'V2 single', startTime: 0, endTime: 1, startMs: 0, endMs: 100 }]
                : [
                    { segmentId: `s${chunkIndex}_0`, speaker: 'B', text: `V2 c${chunkIndex} 0`, startTime: 0, endTime: 1, startMs: 0, endMs: 100 },
                    { segmentId: `s${chunkIndex}_1`, speaker: 'B', text: `V2 c${chunkIndex} 1`, startTime: 1, endTime: 2, startMs: 100, endMs: 200 },
                  ];
            return {
              recordingId,
              version,
              chunkIndex,
              startSegmentIndex: chunkIndex * 2,
              endSegmentIndex: chunkIndex * 2 + segs.length - 1,
              segmentCount: segs.length,
              byteLength: 20,
              segments: segs,
              createdAt: '2026-12-06T00:00:00.000Z',
            };
          },
        },
      });
      return app;
    };

    const listen = async (app: express.Express) => {
      const srv = await new Promise<http.Server>((r) => {
        const s = app.listen(0, () => r(s));
      });
      return { srv, base: `http://127.0.0.1:${(srv.address() as { port: number }).port}` };
    };

    // Missing secret: /api/recordings/:id/transcript fails closed (500 CURSOR_SECRET_UNAVAILABLE) per Step 2.1.4A
    const noSec = await listen(makeApp(''));
    try {
      const leg1 = await fetch(`${noSec.base}/api/recordings/rec_leg_single/transcript?limit=10`);
      assert.equal(leg1.status, 500);
      assert.equal(((await leg1.json()) as any).error, 'CURSOR_SECRET_UNAVAILABLE');

      const v2Single = await fetch(`${noSec.base}/api/recordings/rec_v2_single/transcript?limit=10`);
      assert.equal(v2Single.status, 500);
      assert.equal(((await v2Single.json()) as any).error, 'CURSOR_SECRET_UNAVAILABLE');

      const legMulti = await fetch(`${noSec.base}/api/recordings/rec_leg_multi/transcript?limit=2`);
      assert.equal(legMulti.status, 500);
      assert.equal(((await legMulti.json()) as any).error, 'CURSOR_SECRET_UNAVAILABLE');

      const v2Multi = await fetch(`${noSec.base}/api/recordings/rec_v2_multi/transcript?limit=2`);
      assert.equal(v2Multi.status, 500);
      assert.equal(((await v2Multi.json()) as any).error, 'CURSOR_SECRET_UNAVAILABLE');
    } finally {
      await new Promise<void>((r) => noSec.srv.close(() => r()));
    }

    // With shared secret: first-page and subsequent-page work for both legacy inline & chunked_v2, across instances
    const instA = await listen(makeApp('shared-secret-v1-32-chars-minimum'));
    const instB = await listen(makeApp('shared-secret-v1-32-chars-minimum'));
    const instRotated = await listen(makeApp('rotated-secret-v2-32-chars-minimum'));
    try {
      const legP1 = (await (await fetch(`${instA.base}/api/recordings/rec_leg_multi/transcript?limit=2`)).json()) as any;
      assert.equal(legP1.hasMore, true);
      const legP2 = await fetch(
        `${instB.base}/api/recordings/rec_leg_multi/transcript?limit=2&cursor=${encodeURIComponent(legP1.nextCursor)}`
      );
      assert.equal(legP2.status, 200);
      assert.equal(((await legP2.json()) as any).segments[0].text, 'Seg 2');

      const p1 = (await (await fetch(`${instA.base}/api/recordings/rec_v2_multi/transcript?limit=2`)).json()) as any;
      assert.equal(p1.hasMore, true);
      assert.ok(p1.nextCursor);

      // Instance B with same secret verifies cursor
      const p2 = await fetch(
        `${instB.base}/api/recordings/rec_v2_multi/transcript?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`
      );
      assert.equal(p2.status, 200);
      assert.equal(((await p2.json()) as any).segments[0].text, 'V2 c1 0');

      // Instance with rotated secret rejects prior cursor with 400 TAMPERED_CURSOR
      const pRot = await fetch(
        `${instRotated.base}/api/recordings/rec_v2_multi/transcript?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`
      );
      assert.equal(pRot.status, 400);
      assert.equal(((await pRot.json()) as any).error, 'TAMPERED_CURSOR');
    } finally {
      await new Promise<void>((r) => instA.srv.close(() => r()));
      await new Promise<void>((r) => instB.srv.close(() => r()));
      await new Promise<void>((r) => instRotated.srv.close(() => r()));
    }
  });
});
