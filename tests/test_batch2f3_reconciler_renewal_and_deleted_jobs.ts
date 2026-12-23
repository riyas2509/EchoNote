import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AudioToTextRecord, IngestionJob } from '../types';
import {
  buildIngestionJobId,
  buildQueueTaskId,
  createOrEnqueueIngestionJob,
  IngestionJobError,
  retryFailedIngestionJob,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from '../lib/ingestionJobService';
import {
  createFirestoreReconcilerCursorStore,
  type FirestoreLike,
} from '../lib/ingestionJobFirestoreAdapter';
import {
  reconcileIngestionJobs,
  type ReconcilerLogEvent,
} from '../lib/ingestionJobReconciler';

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
  let txQueue = Promise.resolve();

  return {
    collection(name: string) {
      return {
        doc(id: string) {
          return { id, path: `${name}/${id}` };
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

function makeVerifiedSession(recordingId = 'rec_2f3') {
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

describe('Batch 2F.3 · Reconciler Lease Renewal & Deleted-Job Result Semantics', () => {
  it('1 & 3: long-running reconciler renews past original lease duration and blocks concurrent takeover', async () => {
    const store = createInMemoryPersistence();
    for (let i = 1; i <= 4; i++) {
      store.jobs.set(`job_long_${i}`, makeQueuedJob(`job_long_${i}`));
    }

    const cursorDb = createTransactionalCursorFirestoreMock();
    const cursorStore = createFirestoreReconcilerCursorStore(cursorDb);

    let clockMs = 10_000;
    const enqueued: string[] = [];
    const logs: ReconcilerLogEvent[] = [];

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        // Advance clock by 6000ms per job -> total > original 10_000ms lease!
        clockMs += 6_000;
        enqueued.push(p.taskId);

        // While worker 1 holds a valid renewed lease, a second invocation cannot take over
        const takeover = await cursorStore.claimCursor({
          ownerId: 'inv-intruder',
          leaseDurationMs: 10_000,
          nowMs: clockMs,
        });
        assert.equal(takeover, null);

        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const res = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-long',
      leaseDurationMs: 10_000,
      renewIntervalMs: 5_000,
      pageSize: 2,
      maxPages: 5,
      nowProvider: () => clockMs,
      logger: (ev) => logs.push(ev),
    });

    assert.equal(res.counters.enqueued, 4);
    assert.equal(res.cursorAdvanced, true);
    assert.equal(res.leaseLost, undefined);
    assert.ok(logs.some((e) => e.event === 'reconciler_lease_renewed'));
    assert.equal(enqueued.length, 4);
  });

  it('2: renewal failure stops processing immediately and prevents cursor advancement', async () => {
    const store = createInMemoryPersistence();
    for (let i = 1; i <= 4; i++) {
      store.jobs.set(`job_stop_${i}`, makeQueuedJob(`job_stop_${i}`));
    }

    const cursorDb = createTransactionalCursorFirestoreMock();
    const cursorStore = createFirestoreReconcilerCursorStore(cursorDb);

    let clockMs = 10_000;
    const enqueued: string[] = [];
    const logs: ReconcilerLogEvent[] = [];

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        enqueued.push(p.taskId);
        // Simulate stall past lease expiry after 1st job
        clockMs += 15_000;
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const res = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-stalled',
      leaseDurationMs: 10_000,
      renewIntervalMs: 5_000,
      pageSize: 2,
      maxPages: 5,
      nowProvider: () => clockMs,
      logger: (ev) => logs.push(ev),
    });

    assert.equal(res.leaseLost, true);
    assert.equal(res.cursorAdvanced, false);
    assert.equal(enqueued.length, 1); // Stopped immediately before processing job 2..4!
    assert.ok(logs.some((e) => e.event === 'reconciler_lease_lost'));
  });

  it('4 & 5: expired owner cannot advance cursor without takeover, and stale owner cannot renew after takeover', async () => {
    const cursorDb = createTransactionalCursorFirestoreMock();
    const cursorStore = createFirestoreReconcilerCursorStore(cursorDb);

    const claim1 = await cursorStore.claimCursor({
      ownerId: 'inv-1',
      leaseDurationMs: 10_000,
      nowMs: 1000,
    });
    assert.ok(claim1);

    // 4. Expired owner attempts advanceCursor at nowMs=15_000 without any takeover -> false
    const expiredAdvance = await cursorStore.advanceCursor({
      ownerId: 'inv-1',
      leaseGeneration: claim1.leaseGeneration,
      nextCursor: 'job_x',
      nowMs: 15_000,
    });
    assert.equal(expiredAdvance, false);

    // Expired owner attempts renewCursorLease at nowMs=15_000 -> false
    const expiredRenew = await cursorStore.renewCursorLease({
      ownerId: 'inv-1',
      leaseGeneration: claim1.leaseGeneration,
      leaseDurationMs: 10_000,
      nowMs: 15_000,
    });
    assert.equal(expiredRenew, false);

    // 5. inv-2 takes over expired lease -> inv-1 cannot renew even with valid clock
    const claim2 = await cursorStore.claimCursor({
      ownerId: 'inv-2',
      leaseDurationMs: 10_000,
      nowMs: 15_000,
    });
    assert.ok(claim2);
    assert.equal(claim2.leaseGeneration, claim1.leaseGeneration + 1);

    const staleRenew = await cursorStore.renewCursorLease({
      ownerId: 'inv-1',
      leaseGeneration: claim1.leaseGeneration,
      leaseDurationMs: 10_000,
      nowMs: 16_000,
    });
    assert.equal(staleRenew, false);
  });

  it('6: deleted-job dispatch throws JOB_NOT_FOUND without recreating doc (initial & manual retry, success & failure)', async () => {
    // Initial dispatch: success & failure
    for (const shouldThrow of [false, true]) {
      const store = createInMemoryPersistence();
      const recId = shouldThrow ? 'rec_del_init_fail' : 'rec_del_init_ok';
      const expectedId = buildIngestionJobId({
        organizationId: 'org_1',
        userId: 'usr_1',
        recordingId: recId,
        jobType: 'audio_transcription',
      });
      const adapter: IngestionQueueAdapter = {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          store.jobs.delete(p.jobId);
          if (shouldThrow) throw new Error('Enqueue error');
          return { taskName: `tasks/${p.taskId}` };
        },
      };
      await assert.rejects(
        () =>
          createOrEnqueueIngestionJob({
            actor: actorOrg1,
            uploadSession: makeVerifiedSession(recId),
            persistence: store.persistence,
            queueAdapter: adapter,
            now: 1000,
          }),
        (e: unknown) => e instanceof IngestionJobError && e.code === 'JOB_NOT_FOUND'
      );
      assert.equal(store.jobs.has(expectedId), false);
    }

    // Manual retry: success & failure
    for (const shouldThrow of [false, true]) {
      const store = createInMemoryPersistence();
      const jobId = buildIngestionJobId({
        organizationId: 'org_1',
        userId: 'usr_1',
        recordingId: shouldThrow ? 'rec_del_man_fail' : 'rec_del_man_ok',
        jobType: 'audio_transcription',
      });
      store.jobs.set(jobId, {
        ...makeQueuedJob(jobId),
        status: 'failed',
      });
      const adapter: IngestionQueueAdapter = {
        provider: 'in_memory_mock',
        async enqueueTask(p) {
          store.jobs.delete(p.jobId);
          if (shouldThrow) throw new Error('Retry enqueue error');
          return { taskName: `tasks/${p.taskId}` };
        },
      };
      await assert.rejects(
        () =>
          retryFailedIngestionJob({
            jobId,
            actor: actorOrg1,
            persistence: store.persistence,
            queueAdapter: adapter,
            now: 2000,
          }),
        (e: unknown) => e instanceof IngestionJobError && e.code === 'JOB_NOT_FOUND'
      );
      assert.equal(store.jobs.has(jobId), false);
    }
  });

  it('7: lease expiry during final candidate causes advanceCursor rejection with hasMore=false and nextCursor=undefined (mock-level)', async () => {
    const store = createInMemoryPersistence();
    for (let i = 1; i <= 3; i++) {
      store.jobs.set(`job_exp_${i}`, makeQueuedJob(`job_exp_${i}`));
    }

    const cursorDb = createTransactionalCursorFirestoreMock();
    const cursorStore = createFirestoreReconcilerCursorStore(cursorDb);

    let clockMs = 10_000;
    let calls = 0;
    const logs: ReconcilerLogEvent[] = [];

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        calls++;
        // On the final candidate of the 1-page budget (job_exp_2), advance clock past lease expiry (10_000ms)
        if (calls === 2) {
          clockMs += 15_000;
        }
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const result = await reconcileIngestionJobs({
      persistence: store.persistence,
      queueAdapter,
      cursorStore,
      ownerId: 'inv-final-expiry',
      leaseDurationMs: 10_000,
      renewIntervalMs: 5_000,
      pageSize: 2,
      maxPages: 1,
      nowProvider: () => clockMs,
      logger: (ev) => logs.push(ev),
    });

    assert.equal(calls, 2);
    assert.equal(result.leaseLost, true);
    assert.equal(result.cursorAdvanced, false);
    assert.equal(result.hasMore, false);
    assert.equal(result.nextCursor, undefined);
    assert.ok(logs.some((e) => e.event === 'reconciler_cursor_advance_fenced'));

    // Verify persisted cursor was NOT advanced to 'job_exp_2'
    const nextClaim = await cursorStore.claimCursor({
      ownerId: 'inv-next',
      leaseDurationMs: 10_000,
      nowMs: clockMs + 1000,
    });
    assert.equal(nextClaim?.cursor, undefined);
  });
});
