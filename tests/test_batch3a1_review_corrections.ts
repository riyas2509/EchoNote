import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AudioToTextRecord, IngestionJob } from '../types';
import {
  createWorkerApp,
  resolveReconcilerGuaranteed,
  resolveWorkerOidcConfigs,
} from '../workerServer';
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
import { encodeTranscriptCursor } from '../lib/transcriptPaginationService';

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
      return { jobs: slice.map((j) => structuredClone(j)), nextCursor: undefined };
    },
  };

  let leaseGen = 0;
  const cursorStore: ReconcilerCursorStore = {
    async claimCursor({ ownerId }) {
      leaseGen++;
      return { ownerId, leaseGeneration: leaseGen, cursor: undefined };
    },
    async renewCursorLease({ leaseGeneration }) {
      return leaseGeneration === leaseGen;
    },
    async advanceCursor() {
      return true;
    },
  };

  return { jobs, recordings, persistence, cursorStore };
}

const BASE_ENV = {
  NODE_ENV: 'test',
  ENABLE_INGESTION_WORKER: 'true',
  INGESTION_WORKER_OIDC_AUDIENCE: 'https://worker.echonote.test/api/internal/workers/ingestion',
  INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: 'tasks@echonote-test.iam.gserviceaccount.com',
  RECONCILER_OIDC_AUDIENCE: 'https://worker.echonote.test/api/internal/workers/ingestion/reconcile',
  RECONCILER_SERVICE_ACCOUNT_EMAIL: 'scheduler@echonote-test.iam.gserviceaccount.com',
};

const VALID_VERIFIER: OidcTokenVerifier = {
  async verifyBearerToken(_token, expectedAud) {
    return {
      iss: 'https://accounts.google.com',
      aud: expectedAud,
      email: 'tasks@echonote-test.iam.gserviceaccount.com',
      email_verified: true,
    };
  },
};

describe('Batch 3A.1 · Runtime Integration Review Corrections (In-Memory Mocks)', () => {
  it('Finding 1: reconcilerGuaranteed defaults to false (409 on active duplicate) and enables 200 only with INGESTION_RECONCILER_SCHEDULED==="true"', async () => {
    for (const badVal of [undefined, 'false', '1', 'TRUE', 'yes']) {
      assert.equal(
        resolveReconcilerGuaranteed(
          { ...BASE_ENV, INGESTION_RECONCILER_SCHEDULED: badVal },
          {
            expectedAudience: BASE_ENV.RECONCILER_OIDC_AUDIENCE,
            allowedServiceAccountEmails: [BASE_ENV.RECONCILER_SERVICE_ACCOUNT_EMAIL],
          },
          false
        ),
        false
      );
    }

    const runDuplicateActiveCheck = async (scheduledFlag: string | undefined) => {
      const store = createTestStore();
      const jobId = 'job_dup_active_1';
      store.jobs.set(jobId, {
        jobId,
        schemaVersion: 1,
        recordingId: 'rec_dup_1',
        uploadSessionId: 'upl_dup_1',
        userId: 'usr_1',
        organizationId: 'org_1',
        jobType: 'audio_transcription',
        status: 'processing',
        dispatchStatus: 'dispatched',
        dispatchEpoch: 0,
        dispatchTaskId: buildQueueTaskId(jobId, 0),
        idempotencyKey: 'k_dup_1',
        contentHash: 'a'.repeat(64),
        attemptCount: 1,
        businessAttemptCount: 0,
        leaseRecoveryCount: 0,
        maxAttempts: 3,
        nextAttemptAt: null,
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
        leaseGeneration: 1,
        leaseOwner: 'other-worker',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });

      const app = createWorkerApp({
        env: { ...BASE_ENV, INGESTION_RECONCILER_SCHEDULED: scheduledFlag },
        persistence: store.persistence,
        cursorStore: store.cursorStore,
        queueAdapter: {
          provider: 'in_memory_mock',
          async enqueueTask(p) {
            return { taskName: `tasks/${p.taskId}` };
          },
        },
        oidcVerifier: VALID_VERIFIER,
        processorFactory: () => ({ isReady: () => true, process: async () => ({ outcome: 'completed' }) }),
        skipFirebaseValidation: true,
        logger: () => {},
      });

      const srv = await new Promise<http.Server>((r) => {
        const s = app.listen(0, () => r(s));
      });
      try {
        const port = (srv.address() as { port: number }).port;
        const res = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ jobId, dispatchEpoch: 0 }),
        });
        return { status: res.status, body: (await res.json()) as any, flag: app.locals.reconcilerGuaranteed };
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    };

    const withoutFlag = await runDuplicateActiveCheck(undefined);
    assert.equal(withoutFlag.flag, false);
    assert.equal(withoutFlag.status, 409);

    const withFlag = await runDuplicateActiveCheck('true');
    assert.equal(withFlag.flag, true);
    assert.equal(withFlag.status, 200);
    assert.equal(withFlag.body.reason, 'active_lease_duplicate');
  });

  it('Finding 3: enforces independent worker & reconciler OIDC identities in non-local mode and restricts shared identity to local eligible mode', () => {
    // Missing reconciler identity -> throws (does NOT fall back to worker SA)
    assert.throws(
      () =>
        resolveWorkerOidcConfigs(
          {
            INGESTION_WORKER_OIDC_AUDIENCE: BASE_ENV.INGESTION_WORKER_OIDC_AUDIENCE,
            INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: BASE_ENV.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL,
          },
          false
        ),
      /Reconciler OIDC authentication is required/
    );

    // Overlapping worker & reconciler SA in non-local mode -> throws
    assert.throws(
      () =>
        resolveWorkerOidcConfigs(
          {
            ...BASE_ENV,
            RECONCILER_SERVICE_ACCOUNT_EMAIL: BASE_ENV.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL,
          },
          false
        ),
      /must be separated/
    );

    // Local eligible mode allows shared test identity
    const localCfg = resolveWorkerOidcConfigs(
      {
        ...BASE_ENV,
        RECONCILER_SERVICE_ACCOUNT_EMAIL: BASE_ENV.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL,
      },
      true
    );
    assert.ok(localCfg.workerOidcConfig);
    assert.ok(localCfg.reconcilerOidcConfig);
  });

  it('Finding 4: transcript pagination fails closed when cursorSecret is missing and rejects tampered cursor signatures', async () => {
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
        authorizeRecordingAccess: async () => ({
          authorized: true,
          status: 200,
          record: {
            id: 'rec_cur_1',
            transcript: [
              { speaker: 'A', text: 'hello', startMs: 0, endMs: 100 },
              { speaker: 'B', text: 'world', startMs: 100, endMs: 200 },
            ],
          },
        }),
      });
      return app;
    };

    // Missing cursorSecret -> 500 CURSOR_SECRET_UNAVAILABLE when pagination signing is required
    const appNoSecret = makeApp('');
    const srv1 = await new Promise<http.Server>((r) => {
      const s = appNoSecret.listen(0, () => r(s));
    });
    try {
      const port = (srv1.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/recordings/rec_cur_1/transcript?limit=1`);
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as any).error, 'CURSOR_SECRET_UNAVAILABLE');
    } finally {
      await new Promise<void>((r) => srv1.close(() => r()));
    }

    // Tampered / wrong-secret cursor signature -> 400 TAMPERED_CURSOR
    const appWithSecret = makeApp('authoritative-secret-value-32-chars');
    const srv2 = await new Promise<http.Server>((r) => {
      const s = appWithSecret.listen(0, () => r(s));
    });
    try {
      const port = (srv2.address() as { port: number }).port;
      const badCursor = encodeTranscriptCursor(
        {
          recordingId: 'rec_cur_1',
          version: 0,
          chunkIndex: 0,
          segmentOffset: 1,
          mode: 'legacy_inline',
        },
        'wrong-secret-value-32-chars-minimum'
      );
      const res = await fetch(
        `http://127.0.0.1:${port}/api/recordings/rec_cur_1/transcript?cursor=${encodeURIComponent(badCursor)}`
      );
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as any).error, 'TAMPERED_CURSOR');
    } finally {
      await new Promise<void>((r) => srv2.close(() => r()));
    }
  });

  it('Finding 5: graceful shutdown rejects new requests with 503, aborts active processor signal, and prevents stale completion', async () => {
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
        sessionId: 'upl_shut_1',
        recordingId: 'rec_shut_1',
        userId: 'usr_1',
        organizationId: 'org_1',
        projectId: null,
        storagePath: 'orgs/org_1/recordings/rec_shut_1/audio.mp3',
        expectedFileName: 'audio.mp3',
        expectedFileSize: 1024,
        expectedMimeType: 'audio/mpeg',
        expectedSha256: 'a'.repeat(64),
        verifiedSha256: 'a'.repeat(64),
        idempotencyKey: 'idem_shut_1',
        state: 'verified',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
        expiresAt: '2026-12-07T00:00:00.000Z',
      },
      persistence: store.persistence,
      queueAdapter,
      now: 1000,
    });

    let signalAborted = false;
    let markStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      markStarted = r;
    });

    const app = createWorkerApp({
      env: BASE_ENV,
      persistence: store.persistence,
      cursorStore: store.cursorStore,
      queueAdapter,
      oidcVerifier: VALID_VERIFIER,
      skipFirebaseValidation: true,
      logger: () => {},
      processorFactory: (): IngestionProcessor => ({
        isReady: () => true,
        async process({ abortSignal }) {
          markStarted();
          await new Promise<void>((resolve) => {
            if (abortSignal?.aborted) {
              signalAborted = true;
              return resolve();
            }
            abortSignal?.addEventListener(
              'abort',
              () => {
                signalAborted = true;
                resolve();
              },
              { once: true }
            );
          });
          // Even if processor returned completed after abort, worker route must NOT complete job
          return { outcome: 'completed' };
        },
      }),
    });

    const srv = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

    try {
      const activeFetch = fetch(`${base}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ jobId: job.jobId, dispatchEpoch: 0 }),
      });

      await startedPromise;
      assert.equal(app.locals.getActiveRequestCount(), 1);

      const shutdownPromise = app.locals.shutdownGracefully(2000);

      // New requests during shutdown are rejected with 503
      const rejectedRes = await fetch(`${base}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ jobId: job.jobId, dispatchEpoch: 0 }),
      });
      assert.equal(rejectedRes.status, 503);
      assert.equal(((await rejectedRes.json()) as any).code, 'WORKER_SHUTTING_DOWN');

      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 503);

      const activeRes = await activeFetch;
      assert.equal(activeRes.status, 503);

      const { drained } = await shutdownPromise;
      assert.equal(drained, true);
      assert.equal(signalAborted, true);
      // Interrupted job must NOT be marked completed
      assert.equal(store.jobs.get(job.jobId)?.status, 'processing');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
