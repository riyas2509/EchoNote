/**
 * Batch 2A — Lease Authority & Fencing Hardening Test Suite
 *
 * Covers:
 * 1. renewIngestionJobLease() negative cases (wrong owner, stale generation, expired lease,
 *    missing job, completed/failed/cancelled jobs) with zero unintended writes.
 * 2. failIngestionJobPermanently() and ingestionWorkerRoutes permanent_failure fencing
 *    (stale/expired worker receives HTTP 409 and cannot mark job permanently failed).
 * 3. initStagingAttempt() transactional lease verification (missing job, inactive status,
 *    wrong owner, stale generation, expired lease, idempotent matching retry, mismatched
 *    identity/manifest rejection, existing attempt isolation).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { IngestionJob } from '../types.js';
import {
  failIngestionJobPermanently,
  IngestionJobError,
  renewIngestionJobLease,
  type IngestionJobPersistenceAdapter,
} from '../lib/ingestionJobService.js';
import { registerIngestionWorkerRoutes } from '../lib/ingestionWorkerRoutes.js';
import { createFirestoreTranscriptStagingAdapter } from '../lib/transcriptStagingFirestoreAdapter.js';
import {
  prepareStagedChunks,
  TranscriptStagingError,
  type StagingAttemptIdentity,
} from '../lib/transcriptStagingService.js';

function makeJob(overrides: Partial<IngestionJob> = {}): IngestionJob {
  return {
    jobId: 'job_b2a_1',
    schemaVersion: 1,
    organizationId: null,
    userId: 'usr_1',
    recordingId: 'rec_b2a_1',
    uploadSessionId: 'up_1',
    contentHash: 'hash_b2a',
    jobType: 'audio_transcription',
    status: 'processing',
    dispatchStatus: 'dispatched',
    dispatchTaskId: 'task_job_b2a_1',
    dispatchTaskName: 'projects/p/locations/l/queues/q/tasks/t1',
    dispatchAttempts: 1,
    dispatchedAt: '2026-12-05T00:00:00.000Z',
    idempotencyKey: 'job_b2a_1:v1',
    attemptCount: 1,
    maxAttempts: 5,
    nextAttemptAt: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:01:00.000Z',
    startedAt: '2026-12-05T00:01:00.000Z',
    completedAt: null,
    leaseOwner: 'worker-1',
    leaseGeneration: 1,
    leaseExpiresAt: '2026-12-05T00:06:00.000Z',
    lastHeartbeatAt: '2026-12-05T00:01:00.000Z',
    lastErrorCode: null,
    lastErrorMessage: null,
    ...overrides,
  };
}

function createTrackingJobPersistence(initialJob?: IngestionJob): {
  persistence: IngestionJobPersistenceAdapter;
  jobs: Map<string, IngestionJob>;
  saveCalls: () => number;
  resetSaveCalls: () => void;
} {
  const jobs = new Map<string, IngestionJob>();
  if (initialJob) jobs.set(initialJob.jobId, structuredClone(initialJob));
  let writes = 0;

  const persistence: IngestionJobPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        getJob: async (id: string) => {
          const j = jobs.get(id);
          return j ? structuredClone(j) : null;
        },
        saveJob: async (job: IngestionJob) => {
          writes++;
          jobs.set(job.jobId, structuredClone(job));
        },
        getUploadSession: async () => null,
        getRecording: async () => null,
        saveRecording: async () => {},
        getTranscriptVersionMetadata: async () => null,
        getStagingAttempt: async () => null,
      };
      return fn(tx);
    },
  };

  return {
    persistence,
    jobs,
    saveCalls: () => writes,
    resetSaveCalls: () => {
      writes = 0;
    },
  };
}

class TrackingMockFirestore {
  readonly docs = new Map<string, Record<string, any>>();
  setCalls = 0;

  collection(name: string) {
    const self = this;
    return {
      doc(id: string) {
        const path = `${name}/${id}`;
        return {
          id,
          path,
          async get() {
            const raw = self.docs.get(path);
            return {
              exists: !!raw,
              id,
              data: () => (raw ? structuredClone(raw) : undefined),
            };
          },
          async set(data: any, opts?: { merge?: boolean }) {
            self.setCalls++;
            const prev = self.docs.get(path);
            self.docs.set(path, opts?.merge && prev ? { ...prev, ...structuredClone(data) } : structuredClone(data));
          },
          collection(sub: string) {
            return self.collection(`${path}/${sub}`);
          },
        };
      },
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const pending: Array<{ path: string; data: any; merge?: boolean }> = [];
    let writeStarted = false;
    const tx = {
      get: async (ref: any) => {
        if (writeStarted) throw new Error('READ_AFTER_WRITE');
        return ref.get();
      },
      set: (ref: any, data: any, opts?: { merge?: boolean }) => {
        writeStarted = true;
        pending.push({ path: ref.path, data: structuredClone(data), merge: opts?.merge });
      },
    };
    const res = await fn(tx);
    for (const w of pending) {
      this.setCalls++;
      const prev = this.docs.get(w.path);
      this.docs.set(w.path, w.merge && prev ? { ...prev, ...w.data } : w.data);
    }
    return res;
  }
}

// ============================================================================
// 1. renewIngestionJobLease() Negative Tests
// ============================================================================

describe('Batch 2A · renewIngestionJobLease() Negative Cases', () => {
  const activeNow = Date.parse('2026-12-05T00:03:00.000Z');

  it('rejects wrong worker owner with STALE_WORKER_LEASE and zero writes', async () => {
    const { persistence, saveCalls } = createTrackingJobPersistence(makeJob());
    await assert.rejects(
      () =>
        renewIngestionJobLease({
          jobId: 'job_b2a_1',
          workerId: 'worker-other',
          leaseGeneration: 1,
          persistence,
          now: activeNow,
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'STALE_WORKER_LEASE'
    );
    assert.equal(saveCalls(), 0);
  });

  it('rejects stale leaseGeneration with STALE_WORKER_LEASE and zero writes', async () => {
    const { persistence, saveCalls } = createTrackingJobPersistence(makeJob({ leaseGeneration: 2 }));
    await assert.rejects(
      () =>
        renewIngestionJobLease({
          jobId: 'job_b2a_1',
          workerId: 'worker-1',
          leaseGeneration: 1,
          persistence,
          now: activeNow,
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'STALE_WORKER_LEASE'
    );
    assert.equal(saveCalls(), 0);
  });

  it('rejects expired lease with LEASE_EXPIRED and zero writes', async () => {
    const { persistence, saveCalls } = createTrackingJobPersistence(makeJob());
    const afterExpiry = Date.parse('2026-12-05T00:06:01.000Z');
    await assert.rejects(
      () =>
        renewIngestionJobLease({
          jobId: 'job_b2a_1',
          workerId: 'worker-1',
          leaseGeneration: 1,
          persistence,
          now: afterExpiry,
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'LEASE_EXPIRED'
    );
    assert.equal(saveCalls(), 0);
  });

  it('rejects missing job with JOB_NOT_FOUND and zero writes', async () => {
    const { persistence, saveCalls } = createTrackingJobPersistence();
    await assert.rejects(
      () =>
        renewIngestionJobLease({
          jobId: 'job_missing',
          workerId: 'worker-1',
          leaseGeneration: 1,
          persistence,
          now: activeNow,
        }),
      (err: any) => err instanceof IngestionJobError && err.code === 'JOB_NOT_FOUND'
    );
    assert.equal(saveCalls(), 0);
  });

  it('rejects completed, failed, and cancelled jobs with zero writes', async () => {
    const cases: Array<{ status: IngestionJob['status']; expectedCode: string }> = [
      { status: 'completed', expectedCode: 'COMPLETED_JOB_IMMUTABLE' },
      { status: 'failed', expectedCode: 'STALE_WORKER_LEASE' },
      { status: 'cancelled', expectedCode: 'STALE_WORKER_LEASE' },
    ];

    for (const c of cases) {
      const { persistence, saveCalls } = createTrackingJobPersistence(makeJob({ status: c.status }));
      await assert.rejects(
        () =>
          renewIngestionJobLease({
            jobId: 'job_b2a_1',
            workerId: 'worker-1',
            leaseGeneration: 1,
            persistence,
            now: activeNow,
          }),
        (err: any) => err instanceof IngestionJobError && err.code === c.expectedCode
      );
      assert.equal(saveCalls(), 0, `Zero writes expected for status=${c.status}`);
    }
  });
});

// ============================================================================
// 2. failIngestionJobPermanently() & Worker Route HTTP 409 Tests
// ============================================================================

describe('Batch 2A · Permanent Failure Fencing', () => {
  it('failIngestionJobPermanently transitions active lease owner to failed and clears lease', async () => {
    const { persistence, jobs } = createTrackingJobPersistence(makeJob());
    const now = Date.parse('2026-12-05T00:02:00.000Z');
    const failed = await failIngestionJobPermanently({
      jobId: 'job_b2a_1',
      workerId: 'worker-1',
      leaseGeneration: 1,
      errorCode: 'UNSUPPORTED_FORMAT',
      errorMessage: 'Corrupt audio header',
      persistence,
      now,
    });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.leaseOwner, null);
    assert.equal(failed.leaseExpiresAt, null);
    assert.equal(failed.nextAttemptAt, null);
    assert.equal(failed.lastErrorCode, 'UNSUPPORTED_FORMAT');
    assert.equal(jobs.get('job_b2a_1')?.status, 'failed');
  });

  it('failIngestionJobPermanently rejects expired lease, wrong owner, and stale generation with zero writes', async () => {
    const activeNow = Date.parse('2026-12-05T00:02:00.000Z');
    const expiredNow = Date.parse('2026-12-05T00:07:00.000Z');

    // Expired
    {
      const { persistence, saveCalls } = createTrackingJobPersistence(makeJob());
      await assert.rejects(
        () =>
          failIngestionJobPermanently({
            jobId: 'job_b2a_1',
            workerId: 'worker-1',
            leaseGeneration: 1,
            errorCode: 'ERR',
            errorMessage: 'msg',
            persistence,
            now: expiredNow,
          }),
        (err: any) => err instanceof IngestionJobError && err.code === 'LEASE_EXPIRED'
      );
      assert.equal(saveCalls(), 0);
    }

    // Wrong owner
    {
      const { persistence, saveCalls } = createTrackingJobPersistence(makeJob());
      await assert.rejects(
        () =>
          failIngestionJobPermanently({
            jobId: 'job_b2a_1',
            workerId: 'worker-2',
            leaseGeneration: 1,
            errorCode: 'ERR',
            errorMessage: 'msg',
            persistence,
            now: activeNow,
          }),
        (err: any) => err instanceof IngestionJobError && err.code === 'STALE_WORKER_LEASE'
      );
      assert.equal(saveCalls(), 0);
    }

    // Stale generation
    {
      const { persistence, saveCalls } = createTrackingJobPersistence(makeJob({ leaseGeneration: 2 }));
      await assert.rejects(
        () =>
          failIngestionJobPermanently({
            jobId: 'job_b2a_1',
            workerId: 'worker-1',
            leaseGeneration: 1,
            errorCode: 'ERR',
            errorMessage: 'msg',
            persistence,
            now: activeNow,
          }),
        (err: any) => err instanceof IngestionJobError && err.code === 'STALE_WORKER_LEASE'
      );
      assert.equal(saveCalls(), 0);
    }
  });

  it('worker route returns HTTP 409 when permanent_failure occurs after lease expiry without marking job failed', async () => {
    let nowMs = Date.parse('2026-12-05T00:00:00.000Z');
    const { persistence, jobs } = createTrackingJobPersistence(
      makeJob({
        status: 'queued',
        attemptCount: 0,
        leaseOwner: null,
        leaseGeneration: 0,
        leaseExpiresAt: null,
        lastHeartbeatAt: null,
      })
    );

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app: app as any,
      persistence,
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
      nowProvider: () => nowMs,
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
            sub: 'svc_sub_1',
          };
        },
      },
      processor: {
        isReady: () => true,
        async process() {
          // Simulate processing taking longer than 60s lease before returning permanent_failure
          nowMs += 90_000;
          return {
            outcome: 'permanent_failure',
            errorCode: 'BAD_AUDIO',
            errorMessage: 'Corrupt audio',
          };
        },
      },
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const port = (server.address() as any).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-oidc-token',
        },
        body: JSON.stringify({ jobId: 'job_b2a_1' }),
      });
      assert.equal(res.status, 409);
      const jobAfter = jobs.get('job_b2a_1');
      assert.equal(jobAfter?.status, 'processing', 'Expired worker must not transition job to failed');
      assert.equal(jobAfter?.leaseOwner, 'worker-1');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ============================================================================
// 3. initStagingAttempt() Lease Fencing Tests
// ============================================================================

describe('Batch 2A · initStagingAttempt() Lease Fencing', () => {
  const fixedNow = Date.parse('2026-12-05T00:03:00.000Z');
  const identity: StagingAttemptIdentity = {
    recordingId: 'rec_b2a_1',
    jobId: 'job_b2a_1',
    leaseOwner: 'worker-1',
    leaseGeneration: 1,
    transcriptionAttemptId: 'att_b2a_1',
    transcriptVersion: 1,
  };

  function makePrepared() {
    return prepareStagedChunks({
      identity,
      rawSegments: [{ segmentId: 'seg_1', speaker: 'A', text: 'Hello world', startTime: 0, endTime: 1 }],
    });
  }

  it('rejects new staging attempt when job is missing, inactive, wrong owner, stale generation, or expired with zero writes', async () => {
    const prep = makePrepared();
    const cases: Array<{ name: string; job?: IngestionJob; expectedCode: string }> = [
      { name: 'missing job', job: undefined, expectedCode: 'JOB_NOT_FOUND' },
      { name: 'queued job', job: makeJob({ status: 'queued' }), expectedCode: 'STALE_WORKER_LEASE' },
      { name: 'completed job', job: makeJob({ status: 'completed' }), expectedCode: 'STALE_WORKER_LEASE' },
      { name: 'wrong leaseOwner', job: makeJob({ leaseOwner: 'worker-2' }), expectedCode: 'STALE_WORKER_LEASE' },
      { name: 'stale leaseGeneration', job: makeJob({ leaseGeneration: 2 }), expectedCode: 'STALE_WORKER_LEASE' },
      {
        name: 'expired lease',
        job: makeJob({ leaseExpiresAt: '2026-12-05T00:02:59.000Z' }),
        expectedCode: 'LEASE_EXPIRED',
      },
    ];

    for (const c of cases) {
      const db = new TrackingMockFirestore();
      if (c.job) db.docs.set(`ingestionJobs/${c.job.jobId}`, c.job);
      db.setCalls = 0;

      const adapter = createFirestoreTranscriptStagingAdapter(db as any, { nowProvider: () => fixedNow });
      await assert.rejects(
        () =>
          adapter.initStagingAttempt(identity, {
            expectedChunkCount: prep.chunks.length,
            totalSegments: prep.totalSegments,
            totalBytes: prep.totalBytes,
            storageMode: prep.storageMode,
            manifest: prep.manifest,
          }),
        (err: any) => err instanceof TranscriptStagingError && err.code === c.expectedCode,
        `Case "${c.name}" must reject with ${c.expectedCode}`
      );
      assert.equal(db.setCalls, 0, `Case "${c.name}" must perform zero writes`);
    }
  });

  it('preserves idempotency for existing matching attempt and isolates existing attempts', async () => {
    const db = new TrackingMockFirestore();
    db.docs.set('ingestionJobs/job_b2a_1', makeJob());
    const adapter = createFirestoreTranscriptStagingAdapter(db as any, { nowProvider: () => fixedNow });
    const prep = makePrepared();

    const first = await adapter.initStagingAttempt(identity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    assert.equal(first.status, 'staging');

    // Even if job later moves to generation 2, idempotent re-init of existing attempt 1 with matching identity succeeds
    db.docs.set('ingestionJobs/job_b2a_1', makeJob({ leaseGeneration: 2, leaseOwner: 'worker-2' }));
    db.setCalls = 0;
    const second = await adapter.initStagingAttempt(identity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    assert.deepEqual(second, first);
    assert.equal(db.setCalls, 0);

    // Mismatched identity on existing attempt is rejected
    await assert.rejects(
      () =>
        adapter.initStagingAttempt(
          { ...identity, leaseOwner: 'worker-rogue' },
          {
            expectedChunkCount: prep.chunks.length,
            totalSegments: prep.totalSegments,
            totalBytes: prep.totalBytes,
            storageMode: prep.storageMode,
            manifest: prep.manifest,
          }
        ),
      (err: any) => err instanceof TranscriptStagingError && err.code === 'ATTEMPT_IDENTITY_CONFLICT'
    );
  });

  it('rejects recordingId mismatch and noncanonical whitespace-padded jobId with zero writes', async () => {
    const prep = makePrepared();

    // recordingId mismatch
    {
      const db = new TrackingMockFirestore();
      db.docs.set('ingestionJobs/job_b2a_1', makeJob({ recordingId: 'rec_other' }));
      db.setCalls = 0;
      const adapter = createFirestoreTranscriptStagingAdapter(db as any, { nowProvider: () => fixedNow });
      await assert.rejects(
        () =>
          adapter.initStagingAttempt(identity, {
            expectedChunkCount: prep.chunks.length,
            totalSegments: prep.totalSegments,
            totalBytes: prep.totalBytes,
            storageMode: prep.storageMode,
            manifest: prep.manifest,
          }),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'INVALID_STAGING_IDENTITY'
      );
      assert.equal(db.setCalls, 0);
    }

    // noncanonical whitespace-padded jobId
    {
      const db = new TrackingMockFirestore();
      db.docs.set('ingestionJobs/job_b2a_1', makeJob());
      db.setCalls = 0;
      const adapter = createFirestoreTranscriptStagingAdapter(db as any, { nowProvider: () => fixedNow });
      await assert.rejects(
        () =>
          adapter.initStagingAttempt(
            { ...identity, jobId: ' job_b2a_1 ' },
            {
              expectedChunkCount: prep.chunks.length,
              totalSegments: prep.totalSegments,
              totalBytes: prep.totalBytes,
              storageMode: prep.storageMode,
              manifest: prep.manifest,
            }
          ),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'INVALID_STAGING_IDENTITY'
      );
      assert.equal(db.setCalls, 0);
    }
  });

  it('fails closed for missing, null, invalid, and exact-boundary leaseExpiresAt across validateWorkerLease, initStagingAttempt, writeStagedChunkBatch, and publishTranscriptVersion with zero writes', async () => {
    const prep = makePrepared();
    const boundaryIso = new Date(fixedNow).toISOString();
    const expiryCases: Array<{ label: string; leaseExpiresAt: any }> = [
      { label: 'missing', leaseExpiresAt: undefined },
      { label: 'null', leaseExpiresAt: null },
      { label: 'invalid', leaseExpiresAt: 'not-a-valid-iso-timestamp' },
      { label: 'exact_boundary', leaseExpiresAt: boundaryIso },
    ];

    for (const c of expiryCases) {
      const db = new TrackingMockFirestore();
      const adapter = createFirestoreTranscriptStagingAdapter(db as any, { nowProvider: () => fixedNow });

      // Seed valid attempt + chunks while lease is still valid (fixedNow + 60s), then mutate job expiry
      db.docs.set('ingestionJobs/job_b2a_1', makeJob({ leaseExpiresAt: new Date(fixedNow + 60_000).toISOString() }));
      db.docs.set('recordings/rec_b2a_1', { id: 'rec_b2a_1', userId: 'usr_1', status: 'pending' });
      await adapter.initStagingAttempt(identity, {
        expectedChunkCount: prep.chunks.length,
        totalSegments: prep.totalSegments,
        totalBytes: prep.totalBytes,
        storageMode: prep.storageMode,
        manifest: prep.manifest,
      });

      const badJob = makeJob({ leaseExpiresAt: c.leaseExpiresAt });
      if (c.leaseExpiresAt === undefined) {
        delete (badJob as any).leaseExpiresAt;
      }
      db.docs.set('ingestionJobs/job_b2a_1', badJob);

      // 1. validateWorkerLease -> false
      const valid = await adapter.validateWorkerLease('job_b2a_1', 'worker-1', 1);
      assert.equal(valid, false, `validateWorkerLease must return false for ${c.label}`);

      // 2. writeStagedChunkBatch -> LEASE_EXPIRED, zero writes
      db.setCalls = 0;
      await assert.rejects(
        () => adapter.writeStagedChunkBatch(identity, prep.chunks),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'LEASE_EXPIRED',
        `writeStagedChunkBatch must reject ${c.label}`
      );
      assert.equal(db.setCalls, 0, `writeStagedChunkBatch zero writes for ${c.label}`);

      // 3. publishTranscriptVersion -> LEASE_EXPIRED, zero writes
      db.setCalls = 0;
      await assert.rejects(
        () =>
          adapter.publishTranscriptVersion({
            identity,
            userId: 'usr_1',
            contentHash: 'hash_b2a',
          }),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'LEASE_EXPIRED',
        `publishTranscriptVersion must reject ${c.label}`
      );
      assert.equal(db.setCalls, 0, `publishTranscriptVersion zero writes for ${c.label}`);

      // 4. initStagingAttempt for a brand-new attempt -> LEASE_EXPIRED, zero writes
      const newIdentity: StagingAttemptIdentity = {
        ...identity,
        transcriptionAttemptId: `att_fresh_${c.label}`,
      };
      db.setCalls = 0;
      await assert.rejects(
        () =>
          adapter.initStagingAttempt(newIdentity, {
            expectedChunkCount: prep.chunks.length,
            totalSegments: prep.totalSegments,
            totalBytes: prep.totalBytes,
            storageMode: prep.storageMode,
            manifest: prep.manifest,
          }),
        (err: any) => err instanceof TranscriptStagingError && err.code === 'LEASE_EXPIRED',
        `initStagingAttempt must reject ${c.label}`
      );
      assert.equal(db.setCalls, 0, `initStagingAttempt zero writes for ${c.label}`);
    }
  });
});
