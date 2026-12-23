import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AudioToTextRecord, IngestionJob } from '../types';
import {
  acquireIngestionJobLease,
  buildIngestionJobId,
  buildQueueTaskId,
  createOrEnqueueIngestionJob,
  failIngestionJobAttempt,
  IngestionJobError,
  resolveDispatchEpoch,
  retryFailedIngestionJob,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from '../lib/ingestionJobService';
import {
  createFirestoreReconcilerCursorStore,
  type FirestoreLike,
} from '../lib/ingestionJobFirestoreAdapter';
import {
  createCloudTasksIngestionQueueAdapter,
  type CloudTasksClientLike,
  type CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter';
import { reconcileIngestionJobs } from '../lib/ingestionJobReconciler';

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

function createTransactionalCursorFirestoreMock(): FirestoreLike {
  const docs = new Map<string, Record<string, any>>();
  // Simple async mutex to serialize transactions accurately like Firestore optimistic locking
  let txQueue = Promise.resolve();

  return {
    collection(name: string) {
      return {
        doc(id: string) {
          const path = `${name}/${id}`;
          return { id, path };
        },
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const run = txQueue.then(async () => {
        const stagingWrites = new Map<string, Record<string, any>>();
        const tx = {
          async get(docRef: { path: string }) {
            const val = docs.get(docRef.path);
            return {
              exists: val !== undefined,
              data: () => (val ? structuredClone(val) : undefined),
            };
          },
          set(docRef: { path: string }, data: Record<string, any>) {
            stagingWrites.set(docRef.path, structuredClone(data));
          },
        };
        const result = await fn(tx);
        for (const [k, v] of stagingWrites.entries()) {
          docs.set(k, v);
        }
        return result;
      });
      txQueue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}

function makeVerifiedSession(recordingId = 'rec_2f2') {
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

describe('Batch 2F.2 · Residual Dispatch Race & Reconciler Concurrency Corrections', () => {
  it('Fix 1: retryFailedIngestionJob dispatch bookkeeping cannot overwrite newer epoch or recreate deleted job', async () => {
    // 1. Enqueue success after immediate worker execution -> newer epoch preserved
    const store1 = createInMemoryPersistence();
    const jobId1 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_retry_race_ok',
      jobType: 'audio_transcription',
    });
    store1.jobs.set(jobId1, {
      jobId: jobId1,
      schemaVersion: 1,
      recordingId: 'rec_retry_race_ok',
      uploadSessionId: 'upl_1',
      userId: 'usr_1',
      organizationId: 'org_1',
      jobType: 'audio_transcription',
      status: 'failed',
      dispatchStatus: 'dispatched',
      dispatchEpoch: 0,
      dispatchTaskId: buildQueueTaskId(jobId1, 0),
      idempotencyKey: 'k1',
      contentHash: 'a'.repeat(64),
      attemptCount: 1,
      businessAttemptCount: 1,
      leaseRecoveryCount: 0,
      maxAttempts: 2,
      nextAttemptAt: null,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      leaseGeneration: 1,
    });

    const raceRetryOk: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        // Worker immediately executes epoch-1 task and fails into retry_wait at epoch-2
        const l = await acquireIngestionJobLease({
          jobId: p.jobId,
          workerId: 'w-fast',
          persistence: store1.persistence,
          now: 2000,
        });
        await failIngestionJobAttempt({
          jobId: p.jobId,
          workerId: 'w-fast',
          leaseGeneration: l.leaseGeneration,
          errorCode: 'GEMINI_503',
          errorMessage: 'Transient',
          persistence: store1.persistence,
          now: 3000,
        });
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const res1 = await retryFailedIngestionJob({
      jobId: jobId1,
      actor: actorOrg1,
      persistence: store1.persistence,
      queueAdapter: raceRetryOk,
      now: 1000,
    });
    const after1 = store1.jobs.get(jobId1)!;
    assert.equal(after1.status, 'retry_wait');
    assert.equal(resolveDispatchEpoch(after1), 2);
    assert.equal(after1.dispatchStatus, 'pending');
    assert.equal(after1.dispatchTaskId, buildQueueTaskId(jobId1, 2));
    assert.equal(resolveDispatchEpoch(res1), 2);

    // 2. Enqueue failure after immediate worker execution -> newer epoch preserved
    const store2 = createInMemoryPersistence();
    const jobId2 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_retry_race_fail',
      jobType: 'audio_transcription',
    });
    store2.jobs.set(jobId2, {
      ...store1.jobs.get(jobId1)!,
      jobId: jobId2,
      recordingId: 'rec_retry_race_fail',
      status: 'failed',
      dispatchEpoch: 0,
      dispatchTaskId: buildQueueTaskId(jobId2, 0),
    });

    const raceRetryFail: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        const l = await acquireIngestionJobLease({
          jobId: p.jobId,
          workerId: 'w-fast',
          persistence: store2.persistence,
          now: 2000,
        });
        await failIngestionJobAttempt({
          jobId: p.jobId,
          workerId: 'w-fast',
          leaseGeneration: l.leaseGeneration,
          errorCode: 'GEMINI_503',
          errorMessage: 'Transient',
          persistence: store2.persistence,
          now: 3000,
        });
        throw new Error('Enqueue response lost');
      },
    };

    const res2 = await retryFailedIngestionJob({
      jobId: jobId2,
      actor: actorOrg1,
      persistence: store2.persistence,
      queueAdapter: raceRetryFail,
      now: 1000,
    });
    const after2 = store2.jobs.get(jobId2)!;
    assert.equal(after2.status, 'retry_wait');
    assert.equal(resolveDispatchEpoch(after2), 2);
    assert.equal(after2.dispatchStatus, 'pending');
    assert.equal(after2.dispatchTaskId, buildQueueTaskId(jobId2, 2));
    assert.equal(resolveDispatchEpoch(res2), 2);

    // 3. Job deleted before post-enqueue bookkeeping -> never recreated
    const store3 = createInMemoryPersistence();
    const jobId3 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_retry_del',
      jobType: 'audio_transcription',
    });
    store3.jobs.set(jobId3, {
      ...store1.jobs.get(jobId1)!,
      jobId: jobId3,
      recordingId: 'rec_retry_del',
      status: 'failed',
      dispatchEpoch: 0,
      dispatchTaskId: buildQueueTaskId(jobId3, 0),
    });

    const deleteDuringRetryEnqueue: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        store3.jobs.delete(p.jobId);
        return { taskName: `tasks/${p.taskId}` };
      },
    };
    await assert.rejects(
      () =>
        retryFailedIngestionJob({
          jobId: jobId3,
          actor: actorOrg1,
          persistence: store3.persistence,
          queueAdapter: deleteDuringRetryEnqueue,
          now: 1000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'JOB_NOT_FOUND'
    );
    assert.equal(store3.jobs.has(jobId3), false);
  });

  it('Fix 2: transactional reconciler lease prevents overlapping cursor overwrites, supports expiry takeover, and wraps around', async () => {
    const store = createInMemoryPersistence();
    const enqueued: string[] = [];
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        if (!enqueued.includes(p.taskId)) {
          enqueued.push(p.taskId);
        }
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    for (let i = 1; i <= 5; i++) {
      const jobId = `job_conc_${i}`;
      store.jobs.set(jobId, {
        jobId,
        schemaVersion: 1,
        recordingId: `rec_${i}`,
        uploadSessionId: `upl_${i}`,
        userId: 'usr_1',
        organizationId: 'org_1',
        jobType: 'audio_transcription',
        status: 'queued',
        dispatchStatus: 'pending',
        dispatchEpoch: 0,
        dispatchTaskId: buildQueueTaskId(jobId, 0),
        idempotencyKey: `k_${i}`,
        contentHash: 'a'.repeat(64),
        attemptCount: 0,
        businessAttemptCount: 0,
        leaseRecoveryCount: 0,
        maxAttempts: 3,
        nextAttemptAt: '2026-12-06T00:00:00.000Z',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
        leaseGeneration: 0,
      });
    }

    const cursorDb = createTransactionalCursorFirestoreMock();
    const cursorStore = createFirestoreReconcilerCursorStore(cursorDb);

    // 1. Two concurrent invocations claim the same cursor -> only one succeeds
    const [claimA, claimB] = await Promise.all([
      cursorStore.claimCursor({ ownerId: 'inv-A', leaseDurationMs: 10_000, nowMs: 1000 }),
      cursorStore.claimCursor({ ownerId: 'inv-B', leaseDurationMs: 10_000, nowMs: 1000 }),
    ]);
    assert.ok((claimA && !claimB) || (!claimA && claimB));
    const winner = (claimA ?? claimB)!;

    // 2. Lease expires (crash simulation) -> inv-C takes over & advances cursor
    const claimC = await cursorStore.claimCursor({
      ownerId: 'inv-C',
      leaseDurationMs: 10_000,
      nowMs: 15_000,
    });
    assert.ok(claimC);
    assert.equal(claimC.leaseGeneration, winner.leaseGeneration + 1);
    assert.equal(
      await cursorStore.advanceCursor({
        ownerId: 'inv-C',
        leaseGeneration: claimC.leaseGeneration,
        nextCursor: 'job_conc_2',
        nowMs: 16_000,
      }),
      true
    );

    // 3. Stale winner attempts to advance after inv-C -> fenced (false), cursor stays 'job_conc_2'
    const staleAdvance = await cursorStore.advanceCursor({
      ownerId: winner.ownerId,
      leaseGeneration: winner.leaseGeneration,
      nextCursor: 'job_conc_999',
      nowMs: 17_000,
    });
    assert.equal(staleAdvance, false);

    // 4. Overlapping reconcileIngestionJobs while active lease is held skips cleanly
    const activeClaim = await cursorStore.claimCursor({
      ownerId: 'inv-D',
      leaseDurationMs: 10_000,
      nowMs: 18_000,
    });
    assert.equal(activeClaim?.cursor, 'job_conc_2');
    const overlapping = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-E',
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 19_000,
      logger: () => {},
    });
    assert.equal(overlapping.skippedActiveReconcilerLease, true);
    assert.equal(overlapping.cursorAdvanced, false);

    // Release inv-D back to 'job_conc_2' and scan remaining jobs across bounded pages until wraparound
    await cursorStore.advanceCursor({
      ownerId: 'inv-D',
      leaseGeneration: activeClaim!.leaseGeneration,
      nextCursor: undefined,
      nowMs: 20_000,
    });

    const page1 = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-1',
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 21_000,
      logger: () => {},
    });
    assert.equal(page1.hasMore, true);
    assert.equal(page1.counters.enqueued, 2);

    const page2 = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-2',
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 22_000,
      logger: () => {},
    });
    assert.equal(page2.hasMore, true);
    assert.equal(page2.counters.enqueued, 2);

    const page3 = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-3',
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => 23_000,
      logger: () => {},
    });
    assert.equal(page3.hasMore, false);
    assert.equal(page3.counters.enqueued, 1);

    // Wraparound verified: next claim starts back at undefined
    const wrapped = await cursorStore.claimCursor({
      ownerId: 'inv-wrap',
      leaseDurationMs: 10_000,
      nowMs: 24_000,
    });
    assert.equal(wrapped?.cursor, undefined);
    assert.deepEqual(enqueued, [
      'task_job_conc_1',
      'task_job_conc_2',
      'task_job_conc_3',
      'task_job_conc_4',
      'task_job_conc_5',
    ]);
  });

  it('Fix 3: strict canonical base64 validation rejects permissive/malformed bodies', async () => {
    const validBody = Buffer.from(JSON.stringify({ jobId: 'job-1', dispatchEpoch: 0 })).toString('base64');
    // Non-canonical padding bit (last base64 char altered in a way permissive Buffer.from accepts)
    const nonCanonicalPadding = validBody.slice(0, -2) + 'B=';

    const testCases: Array<{ body: string; expected: boolean }> = [
      { body: validBody, expected: true },
      { body: nonCanonicalPadding, expected: false },
      { body: 'abc', expected: false }, // invalid length % 4 !== 0
      { body: ` ${validBody} `, expected: false }, // whitespace
      { body: 'eyJqb2JJZCI6ImpvYi0xIn0=!!', expected: false }, // invalid chars
      { body: '', expected: false }, // empty
      { body: Buffer.from('not-json').toString('base64'), expected: false }, // malformed JSON
    ];

    for (const tc of testCases) {
      const client: CloudTasksClientLike = {
        async createTask() {
          const err: any = new Error('ALREADY_EXISTS');
          err.code = 6;
          throw err;
        },
        async getTask({ name }) {
          return { name, httpRequest: { body: tc.body } };
        },
      };
      const adapter = createCloudTasksIngestionQueueAdapter({ config: CT_CONFIG, client });
      const res = await adapter.enqueueTask({
        jobId: 'job-1',
        taskId: 'task_job-1',
        recordingId: 'rec-1',
        organizationId: 'org-1',
        userId: 'u1',
        jobType: 'audio_transcription',
        dispatchEpoch: 0,
        idempotencyKey: 'k1',
      });
      assert.equal(res.verifiedLogicalTask, tc.expected, `Failed for body="${tc.body}"`);
    }
  });

  it('Fix 4: createOrEnqueueIngestionJob does not recreate job deleted during enqueue', async () => {
    const store1 = createInMemoryPersistence();
    const deleteOnSuccess: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        store1.jobs.delete(p.jobId);
        return { taskName: `tasks/${p.taskId}` };
      },
    };
    const expectedId1 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_init_del_ok',
      jobType: 'audio_transcription',
    });
    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorOrg1,
          uploadSession: makeVerifiedSession('rec_init_del_ok'),
          persistence: store1.persistence,
          queueAdapter: deleteOnSuccess,
          now: 1000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'JOB_NOT_FOUND'
    );
    assert.equal(store1.jobs.has(expectedId1), false);

    const store2 = createInMemoryPersistence();
    const deleteOnFail: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        store2.jobs.delete(p.jobId);
        throw new Error('Enqueue failed after deletion');
      },
    };
    const expectedId2 = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'usr_1',
      recordingId: 'rec_init_del_fail',
      jobType: 'audio_transcription',
    });
    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorOrg1,
          uploadSession: makeVerifiedSession('rec_init_del_fail'),
          persistence: store2.persistence,
          queueAdapter: deleteOnFail,
          now: 1000,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'JOB_NOT_FOUND'
    );
    assert.equal(store2.jobs.has(expectedId2), false);
  });
});
