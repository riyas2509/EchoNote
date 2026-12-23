import assert from 'node:assert/strict';
import {
  IngestionJobError,
  acquireIngestionJobLease,
  buildIngestionJobId,
  cancelIngestionJob,
  completeIngestionJob,
  computeRetryBackoffMs,
  createOrEnqueueIngestionJob,
  failIngestionJobAttempt,
  markIngestionJobProcessing,
  renewIngestionJobLease,
  retryFailedIngestionJob,
  validateIngestionJobTransition,
  type EnqueueIngestionTaskParams,
  type IngestionJobPersistenceAdapter,
  type IngestionJobTransactionContext,
  type IngestionQueueAdapter,
} from '../lib/ingestionJobService';
import type { RetentionActorContext } from '../lib/retentionPolicyService';
import type { IngestionJob, UploadSessionRecord } from '../types';

class InMemoryIngestionHarness {
  jobs = new Map<string, IngestionJob>();
  enqueuedTasks: EnqueueIngestionTaskParams[] = [];
  failNextEnqueue = false;
  private txChain: Promise<unknown> = Promise.resolve();

  persistence: IngestionJobPersistenceAdapter = {
    runTransaction: async <T>(fn: (tx: IngestionJobTransactionContext) => Promise<T>): Promise<T> => {
      const run = this.txChain.then(async () => {
        const tx: IngestionJobTransactionContext = {
          getJob: async (jobId) => {
            const j = this.jobs.get(jobId);
            return j ? structuredClone(j) : null;
          },
          saveJob: async (job) => {
            this.jobs.set(job.jobId, structuredClone(job));
          },
        };
        return fn(tx);
      });
      this.txChain = run.catch(() => undefined);
      return run;
    },
  };

  queueAdapter: IngestionQueueAdapter = {
    provider: 'in_memory_mock',
    enqueueTask: async (params) => {
      if (this.failNextEnqueue) {
        this.failNextEnqueue = false;
        throw new Error('Simulated Cloud Tasks transient 503');
      }
      this.enqueuedTasks.push(structuredClone(params));
      return { taskName: `tasks/${params.jobId}/${this.enqueuedTasks.length}` };
    },
  };
}

const actorOrg1Owner: RetentionActorContext = { uid: 'u1', orgId: 'org-1', orgRole: 'owner' };
const actorOrg1Member2: RetentionActorContext = { uid: 'u2', orgId: 'org-1', orgRole: 'member' };
const actorOrg2Owner: RetentionActorContext = { uid: 'u3', orgId: 'org-2', orgRole: 'owner' };
const actorPersonal: RetentionActorContext = { uid: 'u1' };

function makeVerifiedSession(overrides: Partial<UploadSessionRecord> = {}): UploadSessionRecord {
  return {
    sessionId: 'upl-1',
    userId: 'u1',
    organizationId: 'org-1',
    projectId: null,
    recordingId: 'rec-1',
    expectedFileName: 'call.mp3',
    expectedMimeType: 'audio/mpeg',
    expectedFileSize: 1024,
    expectedSha256: 'a'.repeat(64),
    storagePath: 'orgs/org-1/recordings/rec-1/call.mp3',
    idempotencyKey: 'idem-1',
    state: 'verified',
    expiresAt: '2026-06-01T01:00:00.000Z',
    verifiedGeneration: 'gen-1',
    verifiedSha256: 'a'.repeat(64),
    verifiedFileSize: 1024,
    verifiedMimeType: 'audio/mpeg',
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:01:00.000Z',
    ...overrides,
  };
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

async function run() {
  console.log('Running Step 2.2.1 Ingestion Job Model & State Machine Tests...');

  await test('1 & 2. Job creation, validation, and tenant-scoped job identity', async () => {
    const h = new InMemoryIngestionHarness();
    const orgJobId = buildIngestionJobId({
      organizationId: 'org-1',
      userId: 'u1',
      recordingId: 'rec-1',
      jobType: 'audio_transcription',
    });
    const personalJobId = buildIngestionJobId({
      organizationId: null,
      userId: 'u1',
      recordingId: 'rec-1',
      jobType: 'audio_transcription',
    });
    assert.notEqual(orgJobId, personalJobId);

    const res = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: '2026-06-01T00:02:00.000Z',
    });
    assert.equal(res.created, true);
    assert.equal(res.job.jobId, orgJobId);
    assert.equal(res.job.status, 'queued');
    assert.equal(res.job.schemaVersion, 1);
    assert.equal(res.job.leaseGeneration, 0);
    assert.equal(h.enqueuedTasks.length, 1);
  });

  await test('3 & 15. Duplicate job creation prevention and idempotent event delivery', async () => {
    const h = new InMemoryIngestionHarness();
    const session = makeVerifiedSession();
    const r1 = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: session,
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: '2026-06-01T00:02:00.000Z',
    });
    const r2 = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: session,
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: '2026-06-01T00:02:05.000Z',
    });
    assert.equal(r1.created, true);
    assert.equal(r2.created, false);
    assert.equal(r2.idempotentReplay, true);
    assert.equal(r1.job.jobId, r2.job.jobId);
    assert.equal(h.enqueuedTasks.length, 1);
  });

  await test('4 & 5. Upload verification prerequisite and duplicate-linked exclusion', async () => {
    const h = new InMemoryIngestionHarness();
    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorOrg1Owner,
          uploadSession: makeVerifiedSession({ state: 'uploading' }),
          persistence: h.persistence,
          queueAdapter: h.queueAdapter,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'UPLOAD_NOT_VERIFIED'
    );

    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorOrg1Owner,
          uploadSession: makeVerifiedSession({
            state: 'duplicate_linked',
            linkedCanonicalRecordingId: 'rec-canon',
          }),
          persistence: h.persistence,
          queueAdapter: h.queueAdapter,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'DUPLICATE_LINKED_EXCLUDED'
    );
  });

  await test('6 & 7. Valid/invalid state transitions and completed job immutability', async () => {
    assert.throws(
      () => validateIngestionJobTransition('queued', 'completed'),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'INVALID_STATE_TRANSITION'
    );
    assert.throws(
      () => validateIngestionJobTransition('completed', 'queued'),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'COMPLETED_JOB_IMMUTABLE'
    );

    const h = new InMemoryIngestionHarness();
    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 1000,
    });
    const leased = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-1',
      persistence: h.persistence,
      now: 2000,
    });
    const proc = await markIngestionJobProcessing({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseGeneration: leased.leaseGeneration,
      persistence: h.persistence,
      now: 3000,
    });
    const done = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseGeneration: proc.leaseGeneration,
      result: { transcriptVersion: 1, segmentCount: 12, chunkCount: 1 },
      persistence: h.persistence,
      now: 4000,
    });
    assert.equal(done.status, 'completed');

    await assert.rejects(
      () =>
        cancelIngestionJob({
          jobId: job.jobId,
          actor: actorOrg1Owner,
          reason: 'Too late',
          persistence: h.persistence,
          now: 5000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'COMPLETED_JOB_IMMUTABLE'
    );
  });

  await test('8 & 9. Bounded retry attempts and deterministic exponential backoff', async () => {
    assert.equal(computeRetryBackoffMs(1, { baseDelayMs: 1000, maxDelayMs: 5000 }), 1000);
    assert.equal(computeRetryBackoffMs(2, { baseDelayMs: 1000, maxDelayMs: 5000 }), 2000);
    assert.equal(computeRetryBackoffMs(3, { baseDelayMs: 1000, maxDelayMs: 5000 }), 4000);
    assert.equal(computeRetryBackoffMs(4, { baseDelayMs: 1000, maxDelayMs: 5000 }), 5000);

    const h = new InMemoryIngestionHarness();
    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      maxAttempts: 2,
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 0,
    });

    // Attempt 1 fails -> retry_wait
    const l1 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-1',
      persistence: h.persistence,
      now: 1000,
    });
    const f1 = await failIngestionJobAttempt({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseGeneration: l1.leaseGeneration,
      errorCode: 'GEMINI_503',
      errorMessage: 'Transient error',
      backoffOptions: { baseDelayMs: 5000, maxDelayMs: 60_000 },
      persistence: h.persistence,
      now: 2000,
    });
    assert.equal(f1.status, 'retry_wait');
    assert.equal(f1.nextAttemptAt, new Date(7000).toISOString());

    // Cannot acquire before backoff window
    await assert.rejects(
      () =>
        acquireIngestionJobLease({
          jobId: job.jobId,
          workerId: 'w-2',
          persistence: h.persistence,
          now: 6000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'LEASE_CONFLICT'
    );

    // Attempt 2 fails -> terminal failed (maxAttempts=2 reached)
    const l2 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-2',
      persistence: h.persistence,
      now: 7000,
    });
    const f2 = await failIngestionJobAttempt({
      jobId: job.jobId,
      workerId: 'w-2',
      leaseGeneration: l2.leaseGeneration,
      errorCode: 'GEMINI_500',
      errorMessage: 'Hard failure',
      persistence: h.persistence,
      now: 8000,
    });
    assert.equal(f2.status, 'failed');
    assert.equal(f2.nextAttemptAt, null);
  });

  await test('10, 11, 12, 13, 19. Lease acquisition, renewal, expiry recovery, stale worker fencing, and post-expiry completion rejection', async () => {
    const h = new InMemoryIngestionHarness();
    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 0,
    });

    const l1 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseDurationMs: 10_000,
      persistence: h.persistence,
      now: 1000,
    });
    assert.equal(l1.leaseGeneration, 1);

    // 12. Lease renewal extends expiry
    const renewed = await renewIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseGeneration: l1.leaseGeneration,
      leaseDurationMs: 10_000,
      persistence: h.persistence,
      now: 5000,
    });
    assert.equal(renewed.leaseExpiresAt, new Date(15_000).toISOString());

    // 19. Worker 1 tries to complete after its lease expired (at t=20_000) -> rejected
    await assert.rejects(
      () =>
        completeIngestionJob({
          jobId: job.jobId,
          workerId: 'w-1',
          leaseGeneration: l1.leaseGeneration,
          result: { segmentCount: 5 },
          persistence: h.persistence,
          now: 20_000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'LEASE_EXPIRED'
    );

    // 11. Worker 2 safely recovers expired lease (leaseGeneration=2)
    const l2 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-2',
      leaseDurationMs: 10_000,
      persistence: h.persistence,
      now: 20_000,
    });
    assert.equal(l2.leaseGeneration, 2);
    assert.equal(l2.leaseOwner, 'w-2');

    // 13. Stale Worker 1 (gen=1) cannot overwrite Worker 2 (gen=2)
    await assert.rejects(
      () =>
        completeIngestionJob({
          jobId: job.jobId,
          workerId: 'w-1',
          leaseGeneration: l1.leaseGeneration,
          result: { segmentCount: 999 },
          persistence: h.persistence,
          now: 21_000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'STALE_WORKER_LEASE'
    );
  });

  await test('14. Concurrent lease acquisition allows only one worker', async () => {
    const h = new InMemoryIngestionHarness();
    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 0,
    });

    const results = await Promise.allSettled([
      acquireIngestionJobLease({
        jobId: job.jobId,
        workerId: 'w-a',
        leaseDurationMs: 10_000,
        persistence: h.persistence,
        now: 1000,
      }),
      acquireIngestionJobLease({
        jobId: job.jobId,
        workerId: 'w-b',
        leaseDurationMs: 10_000,
        persistence: h.persistence,
        now: 1000,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
  });

  await test('16, 17, 18. Cancellation, unauthorized retry rejection, and tenant isolation', async () => {
    const h = new InMemoryIngestionHarness();
    // Cross-tenant creation rejected
    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorOrg2Owner,
          uploadSession: makeVerifiedSession(),
          persistence: h.persistence,
          queueAdapter: h.queueAdapter,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'TENANT_MISMATCH'
    );

    // Personal vs org isolation
    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorPersonal,
          uploadSession: makeVerifiedSession({ organizationId: 'org-1' }),
          persistence: h.persistence,
          queueAdapter: h.queueAdapter,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'TENANT_MISMATCH'
    );

    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      maxAttempts: 1,
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 0,
    });

    const l1 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-1',
      persistence: h.persistence,
      now: 100,
    });
    await failIngestionJobAttempt({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseGeneration: l1.leaseGeneration,
      errorCode: 'ERR',
      errorMessage: 'Failed',
      persistence: h.persistence,
      now: 200,
    });

    // 17. Unauthorized org member (not job owner, not org_admin/owner) cannot retry
    await assert.rejects(
      () =>
        retryFailedIngestionJob({
          jobId: job.jobId,
          actor: actorOrg1Member2,
          persistence: h.persistence,
          queueAdapter: h.queueAdapter,
          now: 300,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'UNAUTHORIZED'
    );

    // Authorized owner can retry -> queued, then cancel -> terminal
    const retried = await retryFailedIngestionJob({
      jobId: job.jobId,
      actor: actorOrg1Owner,
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 400,
    });
    assert.equal(retried.status, 'queued');

    const cancelled = await cancelIngestionJob({
      jobId: job.jobId,
      actor: actorOrg1Owner,
      reason: 'User deleted recording',
      persistence: h.persistence,
      now: 500,
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.throws(
      () => validateIngestionJobTransition('cancelled', 'queued'),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'CANCELLED_JOB_TERMINAL'
    );
  });

  await test('20. Queue adapter failure records dispatchStatus=failed and repeated finalization retries dispatch without duplicating job', async () => {
    const h = new InMemoryIngestionHarness();
    h.failNextEnqueue = true;

    const first = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 1000,
    });
    assert.equal(first.created, true);
    assert.equal(first.job.status, 'queued');
    assert.equal(first.job.dispatchStatus, 'failed');
    assert.equal(first.job.lastErrorCode, 'QUEUE_ENQUEUE_FAILED');
    assert.ok(first.queueError);

    // Re-running event delivery retries failed dispatch without creating a duplicate job
    const replay = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 2000,
    });
    assert.equal(replay.created, false);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.job.status, 'queued');
    assert.equal(replay.job.dispatchStatus, 'dispatched');
    assert.equal(h.jobs.size, 1);
    assert.equal(h.enqueuedTasks.length, 1);

    // Already-dispatched job does not enqueue unnecessarily on further replays
    const thirdReplay = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: h.queueAdapter,
      now: 3000,
    });
    assert.equal(thirdReplay.job.dispatchStatus, 'dispatched');
    assert.equal(h.enqueuedTasks.length, 1);
  });

  await test('21. Step 2.2.1A: Existing pending job, crash-between-enqueue-and-persist recovery, and verified duplicate task identity', async () => {
    const h = new InMemoryIngestionHarness();
    const seenTasks = new Map<string, string>();
    const idempotentQueue: IngestionQueueAdapter = {
      provider: 'cloud_tasks',
      enqueueTask: async (params) => {
        if (seenTasks.has(params.taskId)) {
          return {
            taskName: seenTasks.get(params.taskId)!,
            alreadyExists: true,
            verifiedLogicalTask: true,
          };
        }
        const taskName = `projects/p/locations/l/queues/q/tasks/${params.taskId}`;
        seenTasks.set(params.taskId, taskName);
        return { taskName };
      },
    };

    // Simulate crash on the second transaction (persisting 'dispatched' after enqueue succeeds)
    let txCount = 0;
    const crashOncePersistence: IngestionJobPersistenceAdapter = {
      runTransaction: async (fn) => {
        txCount += 1;
        if (txCount === 2) {
          throw new Error('Simulated crash after enqueue before persisting dispatched state');
        }
        return h.persistence.runTransaction(fn);
      },
    };

    const firstRun = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: crashOncePersistence,
      queueAdapter: idempotentQueue,
      now: 1000,
    });

    // Job was NOT marked dispatched after the persistence failure; it remains recoverable
    assert.ok(firstRun.queueError);
    assert.equal(firstRun.job.status, 'queued');
    assert.notEqual(firstRun.job.dispatchStatus, 'dispatched');

    // Recovery call finds existing pending job, re-enqueues with same taskId, receives verified alreadyExists, and marks dispatched
    const recovered = await createOrEnqueueIngestionJob({
      actor: actorOrg1Owner,
      uploadSession: makeVerifiedSession(),
      persistence: h.persistence,
      queueAdapter: idempotentQueue,
      now: 2000,
    });
    assert.equal(recovered.created, false);
    assert.equal(recovered.job.dispatchStatus, 'dispatched');
    assert.equal(recovered.job.status, 'queued');
    assert.equal(seenTasks.size, 1);
  });

  await test('22. Step 2.2.1A: Delimiter-containing tuples cannot collide in buildIngestionJobId', () => {
    const idA = buildIngestionJobId({
      organizationId: 'a_b',
      userId: 'u1',
      recordingId: 'c',
      jobType: 'audio_transcription',
    });
    const idB = buildIngestionJobId({
      organizationId: 'a',
      userId: 'u1',
      recordingId: 'b_c',
      jobType: 'audio_transcription',
    });
    assert.notEqual(idA, idB);
    assert.equal(
      idA,
      buildIngestionJobId({
        organizationId: 'a_b',
        userId: 'u1',
        recordingId: 'c',
        jobType: 'audio_transcription',
      })
    );
  });

  console.log(`All ${passed} Step 2.2.1 / 2.2.1A test blocks passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

