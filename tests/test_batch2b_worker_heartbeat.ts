/**
 * Batch 2B — Worker Lease Heartbeat Test Suite
 *
 * Uses a deterministic fake clock + manual HeartbeatScheduler (zero real-time sleeps)
 * to verify:
 * - Heartbeat timing scaling for short and default lease durations
 * - Multiple renewals during long-running processing, preserving leaseGeneration & attemptCount
 * - Competing worker rejection (LEASE_CONFLICT) during renewed lease
 * - Single-flight renewal (no overlapping renewal transactions)
 * - Clean shutdown & no post-shutdown renewals
 * - Transient renewal failure does not extend confirmed expiry
 * - Definitive failures (STALE_WORKER_LEASE, LEASE_EXPIRED, JOB_NOT_FOUND, terminal) invalidate worker
 * - Pending/late renewal cannot revive an invalidated or stopped heartbeat
 * - Independent watchdog fires before confirmed expiry even when renewal is hanging
 * - Completion, retryable-failure, and permanent-failure races with in-flight renewals
 * - Authority loss short-circuits to HTTP 409 without mutating newer worker's job state
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { IngestionJob } from '../types.js';
import {
  acquireIngestionJobLease,
  IngestionJobError,
  type IngestionJobPersistenceAdapter,
} from '../lib/ingestionJobService.js';
import {
  computeHeartbeatTiming,
  createIngestionLeaseHeartbeat,
  registerIngestionWorkerRoutes,
  type HeartbeatScheduler,
  type HeartbeatTimerHandle,
} from '../lib/ingestionWorkerRoutes.js';

interface ScheduledTask {
  id: number;
  runAtMs: number;
  fn: () => void;
  cancelled: boolean;
}

class DeterministicClockAndScheduler {
  nowMs: number;
  private nextId = 1;
  readonly tasks: ScheduledTask[] = [];

  constructor(startMs = Date.parse('2026-12-05T00:00:00.000Z')) {
    this.nowMs = startMs;
  }

  readonly scheduler: HeartbeatScheduler = {
    setTimeout: (fn: () => void, delayMs: number): HeartbeatTimerHandle => {
      const task: ScheduledTask = {
        id: this.nextId++,
        runAtMs: this.nowMs + Math.max(0, delayMs),
        fn,
        cancelled: false,
      };
      this.tasks.push(task);
      return task as unknown as HeartbeatTimerHandle;
    },
    clearTimeout: (handle: HeartbeatTimerHandle) => {
      const task = handle as unknown as ScheduledTask;
      if (task) task.cancelled = true;
    },
  };

  activeCount(): number {
    return this.tasks.filter((t) => !t.cancelled).length;
  }

  async advanceBy(ms: number): Promise<void> {
    const targetMs = this.nowMs + ms;
    while (true) {
      const next = this.tasks
        .filter((t) => !t.cancelled && t.runAtMs <= targetMs)
        .sort((a, b) => a.runAtMs - b.runAtMs)[0];
      if (!next) break;
      next.cancelled = true;
      this.nowMs = Math.max(this.nowMs, next.runAtMs);
      next.fn();
      for (let i = 0; i < 12; i++) {
        await Promise.resolve();
      }
    }
    this.nowMs = targetMs;
  }
}

function makeJob(overrides: Partial<IngestionJob> = {}): IngestionJob {
  return {
    jobId: 'job_hb_1',
    schemaVersion: 1,
    organizationId: null,
    userId: 'usr_1',
    recordingId: 'rec_hb_1',
    uploadSessionId: 'up_1',
    contentHash: 'hash_hb',
    jobType: 'audio_transcription',
    status: 'queued',
    dispatchStatus: 'dispatched',
    dispatchTaskId: 'task_job_hb_1',
    dispatchTaskName: 'projects/p/locations/l/queues/q/tasks/t1',
    dispatchAttempts: 1,
    dispatchedAt: '2026-12-05T00:00:00.000Z',
    idempotencyKey: 'job_hb_1:v1',
    attemptCount: 0,
    maxAttempts: 5,
    nextAttemptAt: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    startedAt: null,
    completedAt: null,
    leaseOwner: null,
    leaseGeneration: 0,
    leaseExpiresAt: null,
    lastHeartbeatAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    ...overrides,
  };
}

function createInMemoryJobPersistence(initialJob: IngestionJob): {
  persistence: IngestionJobPersistenceAdapter;
  jobs: Map<string, IngestionJob>;
} {
  const jobs = new Map<string, IngestionJob>([[initialJob.jobId, structuredClone(initialJob)]]);
  const recordings = new Map<string, any>([
    [
      initialJob.recordingId,
      {
        id: initialJob.recordingId,
        userId: initialJob.userId,
        organizationId: initialJob.organizationId,
        status: 'pending',
        activeTranscriptVersion: 1,
      },
    ],
  ]);
  const versionMetas = new Map<string, any>([
    [
      `${initialJob.recordingId}:1`,
      {
        recordingId: initialJob.recordingId,
        version: 1,
        published: true,
        jobId: initialJob.jobId,
        transcriptionAttemptId: 'att_hb_1',
        leaseGeneration: 1,
        contentHash: initialJob.contentHash,
        chunkCount: 1,
        segmentCount: 1,
        totalBytes: 100,
        storageMode: 'chunked_v2',
        stagedAttemptKey: `${initialJob.recordingId}_att_att_hb_1_gen_1`,
        chunkSource: 'staged_attempt',
      },
    ],
  ]);
  const stagingAttempts = new Map<string, any>([
    [
      `${initialJob.recordingId}_att_att_hb_1_gen_1`,
      {
        identity: {
          recordingId: initialJob.recordingId,
          jobId: initialJob.jobId,
          leaseOwner: 'worker-1',
          leaseGeneration: 1,
          transcriptionAttemptId: 'att_hb_1',
          transcriptVersion: 1,
        },
        status: 'published',
        expectedChunkCount: 1,
        persistedChunkCount: 1,
        totalSegments: 1,
        totalBytes: 100,
        storageMode: 'chunked_v2',
        publishedAt: '2026-12-05T00:00:00.000Z',
        manifest: {
          identity: {
            recordingId: initialJob.recordingId,
            jobId: initialJob.jobId,
            leaseOwner: 'worker-1',
            leaseGeneration: 1,
            transcriptionAttemptId: 'att_hb_1',
            transcriptVersion: 1,
          },
          expectedChunkCount: 1,
          totalSegments: 1,
          totalBytes: 100,
          orderedChunkIndexes: [0],
          chunkManifest: [{ chunkIndex: 0, segmentCount: 1, byteLength: 100, checksum: 'chk_c0' }],
          transcriptChecksum: 'chk_1',
          storageMode: 'chunked_v2',
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      },
    ],
  ]);

  const persistence: IngestionJobPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        getJob: async (id: string) => {
          const j = jobs.get(id);
          return j ? structuredClone(j) : null;
        },
        saveJob: async (job: IngestionJob) => {
          jobs.set(job.jobId, structuredClone(job));
        },
        getUploadSession: async () => null,
        getRecording: async (id: string) => {
          const r = recordings.get(id);
          return r ? structuredClone(r) : null;
        },
        saveRecording: async (rec: any) => {
          recordings.set(rec.id, structuredClone(rec));
        },
        getTranscriptVersionMetadata: async (recId: string, ver: number) => {
          const m = versionMetas.get(`${recId}:${ver}`);
          return m ? structuredClone(m) : null;
        },
        getStagingAttempt: async (_recId: string, key: string) => {
          const a = stagingAttempts.get(key);
          return a ? structuredClone(a) : null;
        },
      };
      return fn(tx);
    },
  };

  return { persistence, jobs };
}

function makeOidcDeps() {
  return {
    oidcConfig: {
      expectedAudience: 'https://worker.example.com',
      allowedServiceAccountEmails: ['worker@proj.iam.gserviceaccount.com'],
    },
    oidcVerifier: {
      async verifyBearerToken() {
        return {
          iss: 'https://accounts.google.com',
          aud: 'https://worker.example.com',
          email: 'worker@proj.iam.gserviceaccount.com',
          email_verified: true,
          sub: 'svc_hb',
        };
      },
    },
  };
}

// ============================================================================
// 1. Heartbeat Timing & Controller Behavior
// ============================================================================

describe('Batch 2B · Heartbeat Timing & Controller Unit Tests', () => {
  it('computeHeartbeatTiming scales safely for default 300s and short 200ms leases', () => {
    const def = computeHeartbeatTiming({});
    assert.equal(def.leaseDurationMs, 300_000);
    assert.equal(def.safetyMarginMs, 45_000);
    assert.equal(def.renewIntervalMs, 127_500);

    const short = computeHeartbeatTiming({ leaseDurationMs: 200 });
    assert.equal(short.leaseDurationMs, 200);
    assert.equal(short.safetyMarginMs, 50);
    assert.equal(short.renewIntervalMs, 75);
    assert.ok(short.renewIntervalMs < short.leaseDurationMs - short.safetyMarginMs);
  });

  it('prevents overlapping renewals (single-flight) and stops cleanly on shutdown', async () => {
    const clock = new DeterministicClockAndScheduler();
    const { persistence } = createInMemoryJobPersistence(
      makeJob({
        status: 'processing',
        attemptCount: 1,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(clock.nowMs + 1_000).toISOString(),
      })
    );

    let inFlight = 0;
    let maxConcurrent = 0;
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const hb = createIngestionLeaseHeartbeat({
      job: makeJob({
        status: 'processing',
        attemptCount: 1,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(clock.nowMs + 1_000).toISOString(),
      }),
      workerId: 'worker-1',
      persistence,
      leaseDurationMs: 1_000,
      renewIntervalMs: 200,
      safetyMarginMs: 100,
      nowProvider: () => clock.nowMs,
      scheduler: clock.scheduler,
      emit: () => {},
      renewLeaseFn: async (p) => {
        calls++;
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (calls === 1) {
          await firstGate;
        }
        inFlight--;
        return makeJob({
          status: 'processing',
          attemptCount: 1,
          leaseOwner: 'worker-1',
          leaseGeneration: 1,
          leaseExpiresAt: new Date(clock.nowMs + 1_000).toISOString(),
        });
      },
    });

    hb.start();
    // Advance past first renewal tick while renewal 1 is still pending
    await clock.advanceBy(200);
    assert.equal(calls, 1);
    assert.equal(maxConcurrent, 1);

    // Advance further — no overlapping second renewal should start while first is pending
    await clock.advanceBy(300);
    assert.equal(calls, 1);

    // Stop while renewal is in-flight, then release renewal; verify timers cleared and no further renewals
    const stopPromise = hb.stopAndAwaitInFlight();
    releaseFirst();
    await stopPromise;

    assert.equal(clock.activeCount(), 0, 'All timers must be cleared after shutdown');
    await clock.advanceBy(1_000);
    assert.equal(calls, 1, 'No renewal may be scheduled after shutdown');
  });

  it('transient renewal failure does not extend confirmed expiry; watchdog invalidates at margin', async () => {
    const clock = new DeterministicClockAndScheduler();
    const initialExpiryMs = clock.nowMs + 1_000;
    const { persistence } = createInMemoryJobPersistence(
      makeJob({
        status: 'processing',
        attemptCount: 1,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(initialExpiryMs).toISOString(),
      })
    );

    const events: string[] = [];
    const hb = createIngestionLeaseHeartbeat({
      job: makeJob({
        status: 'processing',
        attemptCount: 1,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(initialExpiryMs).toISOString(),
      }),
      workerId: 'worker-1',
      persistence,
      leaseDurationMs: 1_000,
      renewIntervalMs: 300,
      safetyMarginMs: 200,
      nowProvider: () => clock.nowMs,
      scheduler: clock.scheduler,
      emit: (e) => events.push(e.event),
      renewLeaseFn: async () => {
        throw new Error('FIRESTORE_TRANSIENT_UNAVAILABLE');
      },
    });

    hb.start();
    await clock.advanceBy(300);
    assert.equal(hb.getLastConfirmedExpiresAtMs(), initialExpiryMs, 'Transient error must not extend expiry');
    assert.equal(hb.isInvalidated(), false);
    assert.ok(events.includes('lease_renewal_failed'));

    await clock.advanceBy(300);
    assert.equal(hb.getLastConfirmedExpiresAtMs(), initialExpiryMs);
    assert.equal(hb.isInvalidated(), false);

    // Advance to safety margin (t = 800ms = 1000ms - 200ms): watchdog must invalidate
    await clock.advanceBy(200);
    assert.equal(hb.isInvalidated(), true);
    assert.ok(events.includes('lease_watchdog_expired'));
    assert.equal(clock.activeCount(), 0);
  });

  it('definitive failures (STALE_WORKER_LEASE, LEASE_EXPIRED, JOB_NOT_FOUND, terminal) invalidate worker and cannot be revived by late renewal', async () => {
    const cases = [
      new IngestionJobError('STALE_WORKER_LEASE', 'stolen'),
      new IngestionJobError('LEASE_EXPIRED', 'expired'),
      new IngestionJobError('JOB_NOT_FOUND', 'missing'),
      new IngestionJobError('COMPLETED_JOB_IMMUTABLE', 'completed'),
    ];

    for (const err of cases) {
      const clock = new DeterministicClockAndScheduler();
      const { persistence } = createInMemoryJobPersistence(makeJob());
      const hb = createIngestionLeaseHeartbeat({
        job: makeJob({
          status: 'processing',
          leaseOwner: 'worker-1',
          leaseGeneration: 1,
          leaseExpiresAt: new Date(clock.nowMs + 1_000).toISOString(),
        }),
        workerId: 'worker-1',
        persistence,
        leaseDurationMs: 1_000,
        renewIntervalMs: 200,
        safetyMarginMs: 100,
        nowProvider: () => clock.nowMs,
        scheduler: clock.scheduler,
        emit: () => {},
        renewLeaseFn: async () => {
          throw err;
        },
      });

      hb.start();
      await clock.advanceBy(200);
      assert.equal(hb.isInvalidated(), true, `Expected invalidation for ${err.code}`);
      assert.equal(clock.activeCount(), 0);
    }

    // Late pending renewal resolving AFTER watchdog invalidation must NOT revive heartbeat
    const clock = new DeterministicClockAndScheduler();
    const initialExpiryMs = clock.nowMs + 1_000;
    const { persistence } = createInMemoryJobPersistence(makeJob());
    let resolveLate!: (j: IngestionJob) => void;
    const hb = createIngestionLeaseHeartbeat({
      job: makeJob({
        status: 'processing',
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(initialExpiryMs).toISOString(),
      }),
      workerId: 'worker-1',
      persistence,
      leaseDurationMs: 1_000,
      renewIntervalMs: 300,
      safetyMarginMs: 200,
      nowProvider: () => clock.nowMs,
      scheduler: clock.scheduler,
      emit: () => {},
      renewLeaseFn: () =>
        new Promise<IngestionJob>((r) => {
          resolveLate = r;
        }),
    });

    hb.start();
    // Start hanging renewal at t=300
    await clock.advanceBy(300);
    assert.equal(hb.isInvalidated(), false);

    // Watchdog fires independently at t=800 while renewal is STILL hanging!
    await clock.advanceBy(500);
    assert.equal(hb.isInvalidated(), true, 'Watchdog must fire independently of hanging renewal');
    assert.equal(clock.activeCount(), 0);

    // Now late renewal resolves with a future timestamp — must NOT revive or extend
    resolveLate(
      makeJob({
        status: 'processing',
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        leaseExpiresAt: new Date(clock.nowMs + 5_000).toISOString(),
      })
    );
    await hb.stopAndAwaitInFlight();
    assert.equal(hb.isInvalidated(), true);
    assert.equal(hb.getLastConfirmedExpiresAtMs(), initialExpiryMs);
    assert.equal(clock.activeCount(), 0);
  });
});

// ============================================================================
// 2. End-to-End Route Integration & Lifecycle Races
// ============================================================================

describe('Batch 2B · Worker Route Heartbeat & Race Protection', () => {
  it('long-running processor renews lease multiple times, preserves generation/attemptCount, blocks competing worker, and completes with 200', async () => {
    const clock = new DeterministicClockAndScheduler();
    const { persistence, jobs } = createInMemoryJobPersistence(makeJob());
    const events: string[] = [];

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app: app as any,
      persistence,
      workerId: 'worker-1',
      leaseDurationMs: 1_000,
      heartbeatRenewIntervalMs: 300,
      heartbeatSafetyMarginMs: 200,
      heartbeatScheduler: clock.scheduler,
      nowProvider: () => clock.nowMs,
      logger: (e) => events.push(e.event),
      ...makeOidcDeps(),
      processor: {
        isReady: () => true,
        async process({ job, workerId, leaseGeneration }) {
          assert.equal(job.leaseGeneration, 1);
          assert.equal(job.attemptCount, 1);

          // Advance 3 cycles (300ms, 600ms, 900ms, 1200ms > original 1000ms lease!)
          await clock.advanceBy(350);
          await clock.advanceBy(350);
          await clock.advanceBy(350);
          await clock.advanceBy(350);

          // Competing worker must be rejected because lease was renewed
          await assert.rejects(
            () =>
              acquireIngestionJobLease({
                jobId: job.jobId,
                workerId: 'worker-competitor',
                persistence,
                now: clock.nowMs,
              }),
            (err: any) => err instanceof IngestionJobError && err.code === 'LEASE_CONFLICT'
          );

          const midJob = jobs.get(job.jobId)!;
          assert.equal(midJob.leaseGeneration, leaseGeneration);
          assert.equal(midJob.attemptCount, 1);
          assert.equal(midJob.leaseOwner, workerId);

          return {
            outcome: 'completed',
            result: {
              recordingId: 'rec_hb_1',
              transcriptVersion: 1,
              transcriptionAttemptId: 'att_hb_1',
              leaseGeneration: 1,
              contentHash: 'hash_hb',
            },
          };
        },
      },
    });

    const server = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    try {
      const port = (server.address() as any).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ jobId: 'job_hb_1' }),
      });
      assert.equal(res.status, 200);
      const renewEvents = events.filter((e) => e === 'lease_renewed');
      assert.ok(renewEvents.length >= 3, `Expected >= 3 renewals, got ${renewEvents.length}`);
      assert.equal(jobs.get('job_hb_1')?.status, 'completed');
      assert.equal(clock.activeCount(), 0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('completion, retryable_failure, and permanent_failure race safely with an in-flight renewal', async () => {
    for (const outcome of ['completed', 'retryable_failure', 'permanent_failure'] as const) {
      const clock = new DeterministicClockAndScheduler();
      const { persistence, jobs } = createInMemoryJobPersistence(makeJob());

      let renewalStarted = false;
      let renewalFinished = false;
      let releaseRenewal!: () => void;
      const renewalGate = new Promise<void>((r) => {
        releaseRenewal = r;
      });
      let markProcessReturned!: () => void;
      const processReturned = new Promise<void>((r) => {
        markProcessReturned = r;
      });

      const app = express();
      app.use(express.json());
      registerIngestionWorkerRoutes({
        app: app as any,
        persistence,
        workerId: 'worker-1',
        leaseDurationMs: 1_000,
        heartbeatRenewIntervalMs: 200,
        heartbeatSafetyMarginMs: 100,
        heartbeatScheduler: clock.scheduler,
        nowProvider: () => clock.nowMs,
        logger: () => {},
        ...makeOidcDeps(),
        renewLeaseFn: async (p) => {
          renewalStarted = true;
          await renewalGate;
          renewalFinished = true;
          return makeJob({
            status: 'processing',
            attemptCount: 1,
            leaseOwner: 'worker-1',
            leaseGeneration: 1,
            leaseExpiresAt: new Date(clock.nowMs + 1_000).toISOString(),
          });
        },
        processor: {
          isReady: () => true,
          async process() {
            // Trigger renewal so it is in-flight when processor returns
            await clock.advanceBy(200);
            assert.equal(renewalStarted, true);
            assert.equal(renewalFinished, false);
            markProcessReturned();
            if (outcome === 'completed') {
              return {
                outcome: 'completed',
                result: {
                  recordingId: 'rec_hb_1',
                  transcriptVersion: 1,
                  transcriptionAttemptId: 'att_hb_1',
                  leaseGeneration: 1,
                  contentHash: 'hash_hb',
                },
              };
            }
            if (outcome === 'retryable_failure') {
              return { outcome: 'retryable_failure', errorCode: 'TEMP_ERR', errorMessage: 'retry' };
            }
            return { outcome: 'permanent_failure', errorCode: 'PERM_ERR', errorMessage: 'perm' };
          },
        },
      });

      const server = await new Promise<http.Server>((r) => {
        const s = app.listen(0, () => r(s));
      });
      try {
        const port = (server.address() as any).port;
        const resPromise = fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ jobId: 'job_hb_1' }),
        });

        await processReturned;
        // Flush microtasks so stopAndAwaitInFlight() enters await on inFlightRenewal
        for (let i = 0; i < 12; i++) {
          await Promise.resolve();
        }
        assert.equal(renewalFinished, false, 'Renewal must still be in-flight while route awaits it');
        assert.equal(jobs.get('job_hb_1')?.status, 'processing', 'Job must not transition before in-flight renewal settles');

        releaseRenewal();
        const res = await resPromise;
        assert.equal(renewalFinished, true, `Route must await in-flight renewal before ${outcome}`);
        assert.equal(clock.activeCount(), 0);
        if (outcome === 'completed') {
          assert.equal(res.status, 200);
          assert.equal(jobs.get('job_hb_1')?.status, 'completed');
        } else if (outcome === 'retryable_failure') {
          assert.equal(res.status, 503);
          assert.equal(jobs.get('job_hb_1')?.status, 'retry_wait');
        } else {
          assert.equal(res.status, 200);
          assert.equal(jobs.get('job_hb_1')?.status, 'failed');
        }
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
  });

  it('authority loss during processing returns HTTP 409 without overwriting newer worker state', async () => {
    for (const outcome of ['completed', 'retryable_failure', 'permanent_failure'] as const) {
      const clock = new DeterministicClockAndScheduler();
      const { persistence, jobs } = createInMemoryJobPersistence(makeJob());

      const app = express();
      app.use(express.json());
      registerIngestionWorkerRoutes({
        app: app as any,
        persistence,
        workerId: 'worker-1',
        leaseDurationMs: 1_000,
        heartbeatRenewIntervalMs: 200,
        heartbeatSafetyMarginMs: 100,
        heartbeatScheduler: clock.scheduler,
        nowProvider: () => clock.nowMs,
        logger: () => {},
        ...makeOidcDeps(),
        processor: {
          isReady: () => true,
          async process() {
            // Simulate Worker 2 stealing the lease after expiry, then Worker 1 heartbeat runs & sees STALE_WORKER_LEASE
            const cur = jobs.get('job_hb_1')!;
            jobs.set('job_hb_1', {
              ...cur,
              leaseOwner: 'worker-2',
              leaseGeneration: 2,
              attemptCount: 2,
              leaseExpiresAt: new Date(clock.nowMs + 5_000).toISOString(),
            });
            await clock.advanceBy(200);
            if (outcome === 'completed') {
              return {
                outcome: 'completed',
                result: {
                  recordingId: 'rec_hb_1',
                  transcriptVersion: 1,
                  transcriptionAttemptId: 'att_hb_1',
                  leaseGeneration: 1,
                  contentHash: 'hash_hb',
                },
              };
            }
            if (outcome === 'retryable_failure') {
              return { outcome: 'retryable_failure', errorCode: 'TEMP', errorMessage: 'temp' };
            }
            return { outcome: 'permanent_failure', errorCode: 'PERM', errorMessage: 'perm' };
          },
        },
      });

      const server = await new Promise<http.Server>((r) => {
        const s = app.listen(0, () => r(s));
      });
      try {
        const port = (server.address() as any).port;
        const res = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
          body: JSON.stringify({ jobId: 'job_hb_1' }),
        });
        assert.equal(res.status, 409, `Expected 409 for lost authority on ${outcome}`);
        const finalJob = jobs.get('job_hb_1')!;
        assert.equal(finalJob.status, 'processing', 'Newer worker state must not be overwritten');
        assert.equal(finalJob.leaseOwner, 'worker-2');
        assert.equal(finalJob.leaseGeneration, 2);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
  });

  it('hanging renewal while watchdog fires returns HTTP 409 immediately without hanging, and late renewal cannot revive or mutate terminal job', async () => {
    const clock = new DeterministicClockAndScheduler();
    const { persistence, jobs } = createInMemoryJobPersistence(makeJob());

    let releaseHangingRenewal!: (j: IngestionJob) => void;
    const hangingRenewal = new Promise<IngestionJob>((r) => {
      releaseHangingRenewal = r;
    });

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app: app as any,
      persistence,
      workerId: 'worker-1',
      leaseDurationMs: 1_000,
      heartbeatRenewIntervalMs: 200,
      heartbeatSafetyMarginMs: 100,
      heartbeatScheduler: clock.scheduler,
      nowProvider: () => clock.nowMs,
      logger: () => {},
      ...makeOidcDeps(),
      renewLeaseFn: () => hangingRenewal,
      processor: {
        isReady: () => true,
        async process() {
          // Start hanging renewal at t=200
          await clock.advanceBy(200);
          // Advance to watchdog deadline t=900 (1000 - 100) while renewal is STILL hanging
          await clock.advanceBy(700);
          return {
            outcome: 'completed',
            result: {
              recordingId: 'rec_hb_1',
              transcriptVersion: 1,
              transcriptionAttemptId: 'att_hb_1',
              leaseGeneration: 1,
              contentHash: 'hash_hb',
            },
          };
        },
      },
    });

    const server = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    try {
      const port = (server.address() as any).port;
      // Route must resolve 409 immediately even though hangingRenewal has NOT settled
      const res = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ jobId: 'job_hb_1' }),
      });
      assert.equal(res.status, 409);
      assert.equal(jobs.get('job_hb_1')?.status, 'processing', 'Must not transition to completed');
      assert.equal(clock.activeCount(), 0);

      // Simulate a newer worker completing the job, then late renewal finally resolving
      jobs.set('job_hb_1', {
        ...jobs.get('job_hb_1')!,
        status: 'completed',
        leaseOwner: null,
        leaseExpiresAt: null,
        leaseGeneration: 2,
      });
      releaseHangingRenewal(
        makeJob({
          status: 'processing',
          leaseOwner: 'worker-1',
          leaseGeneration: 1,
          leaseExpiresAt: new Date(clock.nowMs + 5_000).toISOString(),
        })
      );
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assert.equal(jobs.get('job_hb_1')?.status, 'completed', 'Late renewal must not mutate terminal job');
      assert.equal(jobs.get('job_hb_1')?.leaseGeneration, 2);
      assert.equal(clock.activeCount(), 0, 'Late renewal must not restart heartbeat timers');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('processor returning while renewal is hanging bounds shutdown wait to safety-margin deadline and returns HTTP 409', async () => {
    const clock = new DeterministicClockAndScheduler();
    const { persistence, jobs } = createInMemoryJobPersistence(makeJob());

    let markProcessReturned!: () => void;
    const processReturned = new Promise<void>((r) => {
      markProcessReturned = r;
    });
    let releaseHangingRenewal!: (j: IngestionJob) => void;
    const hangingRenewal = new Promise<IngestionJob>((r) => {
      releaseHangingRenewal = r;
    });

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app: app as any,
      persistence,
      workerId: 'worker-1',
      leaseDurationMs: 1_000,
      heartbeatRenewIntervalMs: 200,
      heartbeatSafetyMarginMs: 100,
      heartbeatScheduler: clock.scheduler,
      nowProvider: () => clock.nowMs,
      logger: () => {},
      ...makeOidcDeps(),
      renewLeaseFn: () => hangingRenewal,
      processor: {
        isReady: () => true,
        async process() {
          // Start hanging renewal at t=200, then return immediately before watchdog fires
          await clock.advanceBy(200);
          markProcessReturned();
          return {
            outcome: 'completed',
            result: {
              recordingId: 'rec_hb_1',
              transcriptVersion: 1,
              transcriptionAttemptId: 'att_hb_1',
              leaseGeneration: 1,
              contentHash: 'hash_hb',
            },
          };
        },
      },
    });

    const server = await new Promise<http.Server>((r) => {
      const s = app.listen(0, () => r(s));
    });
    try {
      const port = (server.address() as any).port;
      const resPromise = fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify({ jobId: 'job_hb_1' }),
      });

      await processReturned;
      for (let i = 0; i < 12; i++) await Promise.resolve();

      // Advance clock to safety-margin deadline (t=900 = 200 + 700) while renewal STILL hangs
      await clock.advanceBy(700);
      const res = await resPromise;
      assert.equal(res.status, 409, 'Bounded shutdown timeout must fail closed with 409');
      assert.equal(jobs.get('job_hb_1')?.status, 'processing', 'Must not transition to completed');
      assert.equal(clock.activeCount(), 0);

      // Late renewal settlement after 409 cannot revive or restart timers
      releaseHangingRenewal(
        makeJob({
          status: 'processing',
          leaseOwner: 'worker-1',
          leaseGeneration: 1,
          leaseExpiresAt: new Date(clock.nowMs + 5_000).toISOString(),
        })
      );
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assert.equal(clock.activeCount(), 0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
