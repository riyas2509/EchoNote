import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AudioToTextRecord, IngestionJob } from '../types';
import {
  acquireIngestionJobLease,
  buildIngestionJobId,
  buildQueueTaskId,
  createOrEnqueueIngestionJob,
  exhaustIngestionJobLeaseRecovery,
  failIngestionJobAttempt,
  IngestionJobError,
  renewIngestionJobLease,
  resolveBusinessAttemptCount,
  resolveDispatchEpoch,
  resolveLeaseRecoveryCount,
  retryFailedIngestionJob,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from '../lib/ingestionJobService';
import {
  createCloudTasksIngestionQueueAdapter,
  type CloudTasksClientLike,
  type CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter';
import {
  reconcileIngestionJobs,
  type ReconcilerCursorStore,
} from '../lib/ingestionJobReconciler';
import {
  registerIngestionWorkerRoutes,
  type IngestionProcessor,
  type OidcTokenVerifier,
} from '../lib/ingestionWorkerRoutes';

const CT_CONFIG: CloudTasksQueueConfig = {
  projectId: 'echonote-test',
  location: 'us-central1',
  queueName: 'ingestion-jobs',
  workerUrl: 'https://worker.echonote.test/api/internal/workers/ingestion',
  serviceAccountEmail: 'tasks-invoker@echonote-test.iam.gserviceaccount.com',
};

function createInMemoryPersistence() {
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

function makeVerifiedSession(recordingId = 'rec_2f1') {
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

const actorOrg1 = { uid: 'usr_1', orgId: 'org_1', orgRole: 'owner' } as any;

describe('Batch 2F.1 · Critical Dispatch Race, Recovery Exhaustion & Idempotency Corrections', () => {
  it('Fix 1: initial dispatch success and failure bookkeeping cannot overwrite newer epoch 1 state', async () => {
    // 1A. Enqueue success race
    const store1 = createInMemoryPersistence();
    const expectedJobId1 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_race_ok',
      jobType: 'audio_transcription',
    });

    const raceQueueSuccess: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        // Before enqueue returns, simulate worker acquiring epoch-0 and failing to retry_wait at epoch 1
        const l1 = await acquireIngestionJobLease({
          jobId: p.jobId,
          workerId: 'w-race',
          persistence: store1.persistence,
          now: 2000,
        });
        await failIngestionJobAttempt({
          jobId: p.jobId,
          workerId: 'w-race',
          leaseGeneration: l1.leaseGeneration,
          errorCode: 'GEMINI_503',
          errorMessage: 'Transient',
          persistence: store1.persistence,
          now: 3000,
        });
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const res1 = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession('rec_race_ok'),
      maxAttempts: 3,
      persistence: store1.persistence,
      queueAdapter: raceQueueSuccess,
      now: 1000,
    });
    const stored1 = store1.jobs.get(expectedJobId1)!;
    assert.equal(stored1.status, 'retry_wait');
    assert.equal(resolveDispatchEpoch(stored1), 1);
    assert.equal(stored1.dispatchStatus, 'pending');
    assert.equal(stored1.dispatchTaskId, buildQueueTaskId(expectedJobId1, 1));
    assert.equal(res1.job.dispatchEpoch, 1);

    // 1B. Enqueue failure race
    const store2 = createInMemoryPersistence();
    const expectedJobId2 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_race_fail',
      jobType: 'audio_transcription',
    });

    const raceQueueFail: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        const l1 = await acquireIngestionJobLease({
          jobId: p.jobId,
          workerId: 'w-race',
          persistence: store2.persistence,
          now: 2000,
        });
        await failIngestionJobAttempt({
          jobId: p.jobId,
          workerId: 'w-race',
          leaseGeneration: l1.leaseGeneration,
          errorCode: 'GEMINI_503',
          errorMessage: 'Transient',
          persistence: store2.persistence,
          now: 3000,
        });
        throw new Error('Transient enqueue timeout after worker already ran');
      },
    };

    const res2 = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession('rec_race_fail'),
      maxAttempts: 3,
      persistence: store2.persistence,
      queueAdapter: raceQueueFail,
      now: 1000,
    });
    const stored2 = store2.jobs.get(expectedJobId2)!;
    assert.equal(stored2.status, 'retry_wait');
    assert.equal(resolveDispatchEpoch(stored2), 1);
    assert.equal(stored2.dispatchStatus, 'pending');
    assert.equal(stored2.dispatchTaskId, buildQueueTaskId(expectedJobId2, 1));
    assert.equal(stored2.lastErrorCode, 'GEMINI_503');
    assert.equal(res2.job.dispatchEpoch, 1);
  });

  it('Fix 2: lease recovery exhaustion transitions safely, fences old workers, preserves businessAttemptCount, and allows manual retry', async () => {
    const store = createInMemoryPersistence();
    const tasks: string[] = [];
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        tasks.push(p.taskId);
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession('rec_exhaust'),
      maxAttempts: 3,
      persistence: store.persistence,
      queueAdapter,
      now: 1000,
    });

    // Seed below recovery limit (leaseRecoveryCount = 1, maxLeaseRecoveries = 2, expired)
    store.jobs.set(job.jobId, {
      ...job,
      status: 'processing',
      leaseOwner: 'w-old',
      leaseGeneration: 2,
      leaseRecoveryCount: 1,
      maxLeaseRecoveries: 2,
      leaseExpiresAt: new Date(5000).toISOString(),
    });

    const recBelow = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      nowProvider: () => 10_000,
      logger: () => {},
    });
    assert.equal(recBelow.counters.expiredLeaseRecovered, 1);
    assert.equal(recBelow.counters.exhaustedLeaseFailed, 0);

    // Concurrent race: if lease is NOT expired or already recovered, exhaustion returns transitioned: false
    store.jobs.set(job.jobId, {
      ...store.jobs.get(job.jobId)!,
      leaseRecoveryCount: 2,
      leaseExpiresAt: new Date(20_000).toISOString(), // active!
    });
    const notExpired = await exhaustIngestionJobLeaseRecovery({
      jobId: job.jobId,
      persistence: store.persistence,
      now: 10_000,
    });
    assert.equal(notExpired.transitioned, false);

    // Now expire at recovery limit -> reconciler transitions to failed (MAX_LEASE_RECOVERIES_EXCEEDED)
    store.jobs.set(job.jobId, {
      ...store.jobs.get(job.jobId)!,
      leaseExpiresAt: new Date(5000).toISOString(),
    });
    const recAtLimit = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      nowProvider: () => 10_000,
      logger: () => {},
    });
    assert.equal(recAtLimit.counters.exhaustedLeaseFailed, 1);
    const exhausted = store.jobs.get(job.jobId)!;
    assert.equal(exhausted.status, 'failed');
    assert.equal(exhausted.lastErrorCode, 'MAX_LEASE_RECOVERIES_EXCEEDED');
    assert.equal(exhausted.leaseOwner, null);
    assert.equal(exhausted.leaseExpiresAt, null);
    assert.equal(exhausted.leaseGeneration, 3);
    assert.equal(resolveBusinessAttemptCount(exhausted), 0);

    // Old worker cannot renew or fail after exhaustion
    await assert.rejects(
      () =>
        renewIngestionJobLease({
          jobId: job.jobId,
          workerId: 'w-old',
          leaseGeneration: 2,
          persistence: store.persistence,
          now: 11_000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'STALE_WORKER_LEASE'
    );
    await assert.rejects(
      () =>
        failIngestionJobAttempt({
          jobId: job.jobId,
          workerId: 'w-old',
          leaseGeneration: 2,
          errorCode: 'ERR',
          errorMessage: 'Err',
          persistence: store.persistence,
          now: 11_000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'STALE_WORKER_LEASE'
    );

    // Manual retry succeeds and resets counters
    const replayed = await retryFailedIngestionJob({
      jobId: job.jobId,
      actor: actorOrg1,
      persistence: store.persistence,
      queueAdapter,
      now: 12_000,
    });
    assert.equal(replayed.status, 'queued');
    assert.equal(replayed.leaseRecoveryCount, 0);
    assert.equal(replayed.businessAttemptCount, 0);
    assert.equal(resolveDispatchEpoch(replayed), 1);

    // Worker MAX_ATTEMPTS_EXCEEDED path on an expired exhausted job also transitions it to failed
    const app = express();
    app.use(express.json());
    const verifier: OidcTokenVerifier = {
      verifyBearerToken: async () => ({
        iss: 'https://accounts.google.com',
        aud: CT_CONFIG.workerUrl,
        email: CT_CONFIG.serviceAccountEmail,
        email_verified: true,
      }),
    };
    const processor: IngestionProcessor = { isReady: () => true, process: async () => ({ outcome: 'completed' }) };
    registerIngestionWorkerRoutes({
      app,
      persistence: store.persistence,
      processor,
      oidcConfig: {
        expectedAudience: CT_CONFIG.workerUrl,
        allowedServiceAccountEmails: [CT_CONFIG.serviceAccountEmail],
      },
      oidcVerifier: verifier,
      nowProvider: () => 20_000,
      logger: () => {},
    });
    const srv = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    try {
      store.jobs.set(job.jobId, {
        ...replayed,
        status: 'processing',
        leaseOwner: 'w-stuck',
        leaseGeneration: 4,
        leaseRecoveryCount: 2,
        maxLeaseRecoveries: 2,
        leaseExpiresAt: new Date(15_000).toISOString(),
      });
      const port = (srv.address() as { port: number }).port;
      const wRes = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ jobId: job.jobId, dispatchEpoch: 1 }),
      });
      assert.equal(wRes.status, 200);
      assert.equal(store.jobs.get(job.jobId)?.status, 'failed');
      assert.equal(store.jobs.get(job.jobId)?.lastErrorCode, 'MAX_LEASE_RECOVERIES_EXCEEDED');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('Fix 3: strict ALREADY_EXISTS verification across all 8 edge cases', async () => {
    const makeDupClient = (
      getTaskImpl?: CloudTasksClientLike['getTask']
    ): CloudTasksClientLike => ({
      async createTask() {
        const err: any = new Error('ALREADY_EXISTS');
        err.code = 6;
        throw err;
      },
      ...(getTaskImpl ? { getTask: getTaskImpl } : {}),
    });

    const baseParams = {
      jobId: 'job-1',
      taskId: 'task_job-1',
      recordingId: 'rec-1',
      organizationId: 'org-1',
      userId: 'u1',
      jobType: 'audio_transcription' as const,
      dispatchEpoch: 0,
      idempotencyKey: 'k1',
    };

    const fullTaskName =
      'projects/echonote-test/locations/us-central1/queues/ingestion-jobs/tasks/task_job-1';

    // 1. Matching jobId and epoch
    const a1 = createCloudTasksIngestionQueueAdapter({
      config: CT_CONFIG,
      client: makeDupClient(async () => ({
        name: fullTaskName,
        httpRequest: {
          body: Buffer.from(JSON.stringify({ jobId: 'job-1', dispatchEpoch: 2 })).toString('base64'),
        },
      })),
    });
    assert.equal((await a1.enqueueTask({ ...baseParams, dispatchEpoch: 2 })).verifiedLogicalTask, true);

    // 2. Wrong jobId
    const a2 = createCloudTasksIngestionQueueAdapter({
      config: CT_CONFIG,
      client: makeDupClient(async () => ({
        name: fullTaskName,
        httpRequest: {
          body: Buffer.from(JSON.stringify({ jobId: 'job-OTHER', dispatchEpoch: 0 })).toString('base64'),
        },
      })),
    });
    assert.equal((await a2.enqueueTask(baseParams)).verifiedLogicalTask, false);

    // 3. Wrong epoch
    assert.equal((await a1.enqueueTask({ ...baseParams, dispatchEpoch: 1 })).verifiedLogicalTask, false);

    // 4. Missing HTTP body
    const a4 = createCloudTasksIngestionQueueAdapter({
      config: CT_CONFIG,
      client: makeDupClient(async () => ({ name: fullTaskName, httpRequest: {} })),
    });
    assert.equal((await a4.enqueueTask(baseParams)).verifiedLogicalTask, false);

    // 5. Malformed base64/JSON
    const a5 = createCloudTasksIngestionQueueAdapter({
      config: CT_CONFIG,
      client: makeDupClient(async () => ({
        name: fullTaskName,
        httpRequest: { body: '!!!not-json-or-base64!!!' },
      })),
    });
    assert.equal((await a5.enqueueTask(baseParams)).verifiedLogicalTask, false);

    // 6. Missing getTask capability
    const a6 = createCloudTasksIngestionQueueAdapter({
      config: CT_CONFIG,
      client: makeDupClient(undefined),
    });
    assert.equal((await a6.enqueueTask(baseParams)).verifiedLogicalTask, false);

    // 7 & 8. Legacy body without epoch: allowed at epoch 0, rejected at epoch > 0
    const a7 = createCloudTasksIngestionQueueAdapter({
      config: CT_CONFIG,
      client: makeDupClient(async () => ({
        name: fullTaskName,
        httpRequest: {
          body: Buffer.from(JSON.stringify({ jobId: 'job-1' })).toString('base64'),
        },
      })),
    });
    assert.equal((await a7.enqueueTask({ ...baseParams, dispatchEpoch: 0 })).verifiedLogicalTask, true);
    assert.equal((await a7.enqueueTask({ ...baseParams, dispatchEpoch: 1 })).verifiedLogicalTask, false);
  });

  it('Fix 4: persisted continuation cursor prevents starvation beyond first page budget', async () => {
    const store = createInMemoryPersistence();
    const enqueued: string[] = [];
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        enqueued.push(p.taskId);
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    // Seed 5 jobs: first 2 are active 'processing' (not due), last 3 are 'queued' + 'pending'
    for (let i = 1; i <= 5; i++) {
      const jobId = `job_page_${i}`;
      store.jobs.set(jobId, {
        jobId,
        schemaVersion: 1,
        recordingId: `rec_${i}`,
        uploadSessionId: `upl_${i}`,
        userId: 'usr_1',
        organizationId: 'org_1',
        jobType: 'audio_transcription',
        status: i <= 2 ? 'processing' : 'queued',
        dispatchStatus: i <= 2 ? 'dispatched' : 'pending',
        dispatchEpoch: 0,
        dispatchTaskId: buildQueueTaskId(jobId, 0),
        idempotencyKey: `k_${i}`,
        contentHash: 'a'.repeat(64),
        attemptCount: i <= 2 ? 1 : 0,
        businessAttemptCount: 0,
        leaseRecoveryCount: 0,
        maxAttempts: 3,
        nextAttemptAt: '2026-12-06T00:00:00.000Z',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
        leaseGeneration: i <= 2 ? 1 : 0,
        leaseOwner: i <= 2 ? 'w-active' : null,
        leaseExpiresAt: i <= 2 ? new Date(999_999).toISOString() : null,
      });
    }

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

    // Budget = 2 jobs per invocation (pageSize: 2, maxPages: 1)
    const r1 = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 10_000,
      logger: () => {},
    });
    assert.equal(r1.hasMore, true);
    assert.equal(r1.counters.skippedActiveLease, 2);
    assert.equal(enqueued.length, 0);

    const r2 = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 10_000,
      logger: () => {},
    });
    assert.equal(r2.hasMore, true);
    assert.equal(r2.counters.enqueued, 2);

    const r3 = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 10_000,
      logger: () => {},
    });
    assert.equal(r3.hasMore, false);
    assert.equal(r3.counters.enqueued, 1);
    assert.equal(persistedCursor, undefined); // wrapped back to start
    assert.deepEqual(enqueued, [
      'task_job_page_3',
      'task_job_page_4',
      'task_job_page_5',
    ]);
  });

  it('Fix 5: legacy jobs without businessAttemptCount grandfather historical attemptCount without resetting retry history', async () => {
    const store = createInMemoryPersistence();
    const legacyExhaustedId = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_legacy_1',
      jobType: 'audio_transcription',
    });
    store.jobs.set(legacyExhaustedId, {
      jobId: legacyExhaustedId,
      schemaVersion: 1,
      recordingId: 'rec_legacy_1',
      uploadSessionId: 'upl_leg_1',
      userId: 'usr_1',
      organizationId: 'org_1',
      jobType: 'audio_transcription',
      status: 'retry_wait',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'k_leg_1',
      contentHash: 'a'.repeat(64),
      attemptCount: 2, // Legacy count already at maxAttempts=2
      maxAttempts: 2,
      nextAttemptAt: new Date(1000).toISOString(),
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      leaseGeneration: 2,
    });

    await assert.rejects(
      () =>
        acquireIngestionJobLease({
          jobId: legacyExhaustedId,
          workerId: 'w-leg',
          persistence: store.persistence,
          now: 5000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'MAX_ATTEMPTS_EXCEEDED'
    );

    // Legacy job with attemptCount=1, maxAttempts=2 materializes businessAttemptCount=1 and preserves it across recovery
    const legacyPartialId = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_legacy_2',
      jobType: 'audio_transcription',
    });
    store.jobs.set(legacyPartialId, {
      jobId: legacyPartialId,
      schemaVersion: 1,
      recordingId: 'rec_legacy_2',
      uploadSessionId: 'upl_leg_2',
      userId: 'usr_1',
      organizationId: 'org_1',
      jobType: 'audio_transcription',
      status: 'retry_wait',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'k_leg_2',
      contentHash: 'a'.repeat(64),
      attemptCount: 1,
      maxAttempts: 2,
      nextAttemptAt: new Date(1000).toISOString(),
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      leaseGeneration: 1,
    });

    const acquired = await acquireIngestionJobLease({
      jobId: legacyPartialId,
      workerId: 'w-leg-1',
      leaseDurationMs: 5000,
      persistence: store.persistence,
      now: 5000,
    });
    assert.equal(acquired.businessAttemptCount, 1);

    const recovered = await acquireIngestionJobLease({
      jobId: legacyPartialId,
      workerId: 'w-leg-2',
      leaseDurationMs: 5000,
      persistence: store.persistence,
      now: 15_000,
    });
    assert.equal(recovered.businessAttemptCount, 1); // Recovery did not consume remaining business budget
    assert.equal(recovered.leaseRecoveryCount, 1);
  });
});
