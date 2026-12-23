import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AudioToTextRecord, IngestionJob, IngestionJobStatus } from '../types';
import {
  acquireIngestionJobLease,
  buildIngestionJobId,
  buildQueueTaskId,
  completeIngestionJob,
  createOrEnqueueIngestionJob,
  failIngestionJobAttempt,
  markIngestionJobProcessing,
  recordIngestionDispatchOutcome,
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
  registerIngestionWorkerRoutes,
  type IngestionOperationalEvent,
  type IngestionProcessor,
  type OidcTokenVerifier,
} from '../lib/ingestionWorkerRoutes';
import {
  reconcileIngestionJobs,
  type ReconcilerLogEvent,
} from '../lib/ingestionJobReconciler';
import { createGcsAudioLoader } from '../lib/gcsAudioLoader';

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

  return { jobs, recordings, versions, attempts, persistence };
}

function makeVerifiedSession(recordingId = 'rec_b2f_1') {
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

const validOidcVerifier: OidcTokenVerifier = {
  verifyBearerToken: async () => ({
    iss: 'https://accounts.google.com',
    aud: CT_CONFIG.workerUrl,
    email: CT_CONFIG.serviceAccountEmail,
    email_verified: true,
  }),
};

describe('Batch 2F · Durable Retry, Dispatch Reconciliation & Delivery Correctness', () => {
  it('separates dispatchEpoch from leaseGeneration and verifies ALREADY_EXISTS epoch matching', async () => {
    const store = createInMemoryPersistence();
    const createdTasks: Array<{ name: string; body: any; scheduleTime?: any }> = [];

    const client: CloudTasksClientLike = {
      async createTask({ task }) {
        if (createdTasks.some((t) => t.name === task.name)) {
          const err: any = new Error('ALREADY_EXISTS');
          err.code = 6;
          throw err;
        }
        const body = JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'));
        createdTasks.push({ name: task.name, body, scheduleTime: task.scheduleTime });
        return { name: task.name };
      },
      async getTask({ name }) {
        const found = createdTasks.find((t) => t.name === name);
        if (!found) return null;
        return {
          name: found.name,
          httpRequest: {
            body: Buffer.from(JSON.stringify(found.body), 'utf8').toString('base64'),
          },
        };
      },
    };

    const queueAdapter = createCloudTasksIngestionQueueAdapter({ config: CT_CONFIG, client });
    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession('rec_epoch'),
      maxAttempts: 3,
      persistence: store.persistence,
      queueAdapter,
      now: 1000,
    });

    assert.equal(resolveDispatchEpoch(job), 0);
    assert.equal(job.dispatchTaskId, buildQueueTaskId(job.jobId, 0));
    assert.equal(createdTasks[0].body.dispatchEpoch, 0);

    // Lease acquisition increments leaseGeneration, NOT dispatchEpoch
    const leased1 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-1',
      leaseDurationMs: 10_000,
      persistence: store.persistence,
      now: 2000,
    });
    assert.equal(leased1.leaseGeneration, 1);
    assert.equal(resolveDispatchEpoch(leased1), 0);

    // Expired lease recovery increments leaseGeneration & leaseRecoveryCount, NOT dispatchEpoch or businessAttemptCount
    const leased2 = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-2',
      leaseDurationMs: 10_000,
      persistence: store.persistence,
      now: 20_000,
    });
    assert.equal(leased2.leaseGeneration, 2);
    assert.equal(resolveDispatchEpoch(leased2), 0);
    assert.equal(resolveLeaseRecoveryCount(leased2), 1);
    assert.equal(resolveBusinessAttemptCount(leased2), 0);

    // Business failure increments dispatchEpoch -> 1 and sets dispatchStatus: pending
    const failed1 = await failIngestionJobAttempt({
      jobId: job.jobId,
      workerId: 'w-2',
      leaseGeneration: 2,
      errorCode: 'GEMINI_503',
      errorMessage: 'Transient',
      backoffOptions: { baseDelayMs: 5000, maxDelayMs: 60_000 },
      persistence: store.persistence,
      now: 21_000,
    });
    assert.equal(failed1.status, 'retry_wait');
    assert.equal(resolveDispatchEpoch(failed1), 1);
    assert.equal(failed1.dispatchStatus, 'pending');
    assert.equal(failed1.dispatchTaskId, buildQueueTaskId(job.jobId, 1));
    assert.equal(resolveBusinessAttemptCount(failed1), 1);

    // ALREADY_EXISTS check rejects mismatched epoch and accepts matching epoch
    const wrongEpochDup = await queueAdapter.enqueueTask({
      jobId: job.jobId,
      taskId: buildQueueTaskId(job.jobId, 0),
      recordingId: job.recordingId,
      organizationId: job.organizationId,
      userId: job.userId,
      jobType: job.jobType,
      dispatchEpoch: 1, // task_jobId_0 has body.dispatchEpoch === 0!
      idempotencyKey: 'k-mismatch',
    });
    assert.equal(wrongEpochDup.alreadyExists, true);
    assert.equal(wrongEpochDup.verifiedLogicalTask, false);

    const rightEpochDup = await queueAdapter.enqueueTask({
      jobId: job.jobId,
      taskId: buildQueueTaskId(job.jobId, 0),
      recordingId: job.recordingId,
      organizationId: job.organizationId,
      userId: job.userId,
      jobType: job.jobType,
      dispatchEpoch: 0,
      idempotencyKey: 'k-match',
    });
    assert.equal(rightEpochDup.alreadyExists, true);
    assert.equal(rightEpochDup.verifiedLogicalTask, true);
  });

  it('worker crashes do not consume business retry budget while maxAttempts still terminates business failures', async () => {
    const store = createInMemoryPersistence();
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession('rec_budget'),
      maxAttempts: 1, // Only 1 business attempt allowed!
      persistence: store.persistence,
      queueAdapter,
      now: 1000,
    });

    // Worker 1 acquires lease and crashes before business failure
    await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-crash-1',
      leaseDurationMs: 5000,
      persistence: store.persistence,
      now: 2000,
    });

    // Worker 2 recovers expired lease even though maxAttempts=1
    const recovered = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w-recover-2',
      leaseDurationMs: 5000,
      persistence: store.persistence,
      now: 10_000,
    });
    assert.equal(recovered.leaseRecoveryCount, 1);
    assert.equal(recovered.businessAttemptCount, 0);

    // Business failure on attempt 1 with maxAttempts=1 transitions to failed
    const terminal = await failIngestionJobAttempt({
      jobId: job.jobId,
      workerId: 'w-recover-2',
      leaseGeneration: recovered.leaseGeneration,
      errorCode: 'GEMINI_500',
      errorMessage: 'Business failure',
      persistence: store.persistence,
      now: 11_000,
    });
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.businessAttemptCount, 1);

    // Manual retry resets businessAttemptCount & leaseRecoveryCount and advances dispatchEpoch
    const replayed = await retryFailedIngestionJob({
      jobId: job.jobId,
      actor: actorOrg1,
      persistence: store.persistence,
      queueAdapter,
      now: 12_000,
    });
    assert.equal(replayed.status, 'queued');
    assert.equal(replayed.businessAttemptCount, 0);
    assert.equal(replayed.leaseRecoveryCount, 0);
    assert.equal(resolveDispatchEpoch(replayed), 1);
  });

  it('enforces worker HTTP contract, durable retry scheduling, obsolete epoch rejection, and reconciler recovery', async () => {
    const store = createInMemoryPersistence();
    const enqueuedTasks: Array<{ taskId: string; dispatchEpoch?: number; scheduleTimeIso?: string | null }> = [];
    let failNextEnqueue = false;

    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        if (failNextEnqueue) {
          throw new Error('Cloud Tasks unavailable');
        }
        const existing = enqueuedTasks.find((t) => t.taskId === p.taskId);
        if (existing) {
          return {
            taskName: `tasks/${p.taskId}`,
            alreadyExists: true,
            verifiedLogicalTask: existing.dispatchEpoch === p.dispatchEpoch,
          };
        }
        enqueuedTasks.push({
          taskId: p.taskId,
          dispatchEpoch: p.dispatchEpoch,
          scheduleTimeIso: p.scheduleTimeIso,
        });
        return { taskName: `tasks/${p.taskId}` };
      },
    };

    let nowMs = 1000;
    const events: IngestionOperationalEvent[] = [];
    let mode: 'retryable' | 'complete' = 'retryable';

    const processor: IngestionProcessor = {
      isReady: () => true,
      async process({ job, leaseGeneration }) {
        if (mode === 'retryable') {
          return { outcome: 'retryable_failure', errorCode: 'GEMINI_503', errorMessage: 'Transient' };
        }
        // Seed published state for completion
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
          segmentCount: 2,
          totalBytes: 100,
          createdAt: new Date(nowMs).toISOString(),
        });
        store.attempts.set(`${job.recordingId}:${attemptKey}`, {
          identity: {
            recordingId: job.recordingId,
            jobId: job.jobId,
            leaseOwner: 'worker-b2f',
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
            segmentCount: 2,
          },
        };
      },
    };

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app,
      persistence: store.persistence,
      processor,
      oidcConfig: {
        expectedAudience: CT_CONFIG.workerUrl,
        allowedServiceAccountEmails: [CT_CONFIG.serviceAccountEmail],
      },
      oidcVerifier: validOidcVerifier,
      logger: (ev) => events.push(ev),
      workerId: 'worker-b2f',
      backoffOptions: { baseDelayMs: 10_000, maxDelayMs: 60_000 },
      nowProvider: () => nowMs,
      queueAdapter,
      reconcilerGuaranteed: true,
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/api/internal/workers/ingestion`;
    const post = (body: Record<string, any>) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        body: JSON.stringify(body),
      });

    try {
      // 1. Malformed payload -> 200 ignored
      const badRes = await post({});
      assert.equal(badRes.status, 200);
      assert.equal(((await badRes.json()) as any).reason, 'invalid_payload');

      // 2. Missing job -> 200 ignored
      const missRes = await post({ jobId: 'job_missing' });
      assert.equal(missRes.status, 200);
      assert.equal(((await missRes.json()) as any).reason, 'job_not_found');

      // 3. Create job -> enqueue failure during retry_wait returns 503 (never acks prematurely)
      const { job } = await createOrEnqueueIngestionJob({
        actor: actorOrg1,
        uploadSession: makeVerifiedSession('rec_contract'),
        maxAttempts: 3,
        persistence: store.persistence,
        queueAdapter,
        now: nowMs,
      });

      failNextEnqueue = true;
      const retryFailRes = await post({ jobId: job.jobId, dispatchEpoch: 0 });
      assert.equal(retryFailRes.status, 503);
      assert.equal(store.jobs.get(job.jobId)?.status, 'retry_wait');
      assert.equal(store.jobs.get(job.jobId)?.dispatchStatus, 'failed');
      assert.equal(store.jobs.get(job.jobId)?.dispatchEpoch, 1);

      // 4. Reconciler recovers failed retry_wait dispatch and schedules at nextAttemptAt
      failNextEnqueue = false;
      const recLogs: ReconcilerLogEvent[] = [];
      const rec1 = await reconcileIngestionJobs({
        persistence: store.persistence,
        queueAdapter,
        nowProvider: () => nowMs,
        logger: (ev) => recLogs.push(ev),
      });
      assert.equal(rec1.counters.enqueued, 1);
      assert.equal(store.jobs.get(job.jobId)?.dispatchStatus, 'dispatched');
      const retryTask = enqueuedTasks.find((t) => t.taskId === buildQueueTaskId(job.jobId, 1));
      assert.ok(retryTask);
      assert.equal(retryTask.scheduleTimeIso, store.jobs.get(job.jobId)?.nextAttemptAt);

      // 5. Obsolete epoch 0 & legacy payload rejected with 200 without acquiring lease
      const oldEpochRes = await post({ jobId: job.jobId, dispatchEpoch: 0 });
      assert.equal(oldEpochRes.status, 200);
      assert.equal(((await oldEpochRes.json()) as any).reason, 'obsolete_dispatch_epoch');

      const legacyOldRes = await post({ jobId: job.jobId });
      assert.equal(legacyOldRes.status, 200);
      assert.equal(((await legacyOldRes.json()) as any).reason, 'obsolete_legacy_dispatch');

      // 6. Early delivery of epoch 1 before nextAttemptAt verifies future task & acks 200
      const earlyRes = await post({ jobId: job.jobId, dispatchEpoch: 1 });
      assert.equal(earlyRes.status, 200);
      assert.equal(((await earlyRes.json()) as any).reason, 'retry_wait_scheduled');

      // 7. Active lease duplicate delivery acks 200 when reconcilerGuaranteed=true
      const activeJob = store.jobs.get(job.jobId)!;
      store.jobs.set(job.jobId, {
        ...activeJob,
        status: 'processing',
        leaseOwner: 'other-worker',
        leaseGeneration: 99,
        leaseExpiresAt: new Date(nowMs + 60_000).toISOString(),
      });
      const dupActiveRes = await post({ jobId: job.jobId, dispatchEpoch: 1 });
      assert.equal(dupActiveRes.status, 200);
      assert.equal(((await dupActiveRes.json()) as any).reason, 'active_lease_duplicate');

      // 8. Expired lease -> reconciler creates deterministic recovery task without bumping dispatchEpoch
      store.jobs.set(job.jobId, {
        ...store.jobs.get(job.jobId)!,
        leaseExpiresAt: new Date(nowMs - 1000).toISOString(),
      });
      const rec2 = await reconcileIngestionJobs({
        persistence: store.persistence,
        queueAdapter,
        nowProvider: () => nowMs,
        logger: () => {},
      });
      assert.equal(rec2.counters.expiredLeaseRecovered, 1);
      assert.ok(enqueuedTasks.some((t) => t.taskId === buildQueueTaskId(job.jobId, 1, 99)));

      // 9. Complete job via valid epoch 1 after lease expiry
      mode = 'complete';
      const okRes = await post({ jobId: job.jobId, dispatchEpoch: 1 });
      assert.equal(okRes.status, 200);
      assert.equal(store.jobs.get(job.jobId)?.status, 'completed');

      // 10. Reconciler skips terminal jobs & heals ALREADY_EXISTS for queued pending jobs
      const { job: jobCrash } = await createOrEnqueueIngestionJob({
        actor: actorOrg1,
        uploadSession: makeVerifiedSession('rec_crash_heal'),
        persistence: store.persistence,
        queueAdapter,
        now: nowMs,
      });
      // Simulate crash after Cloud Tasks accepted task_jobCrash, before Firestore updated
      store.jobs.set(jobCrash.jobId, {
        ...jobCrash,
        dispatchStatus: 'pending',
        dispatchTaskName: null,
      });
      const rec3 = await reconcileIngestionJobs({
        persistence: store.persistence,
        queueAdapter,
        nowProvider: () => nowMs,
        logger: () => {},
      });
      assert.equal(rec3.counters.alreadyExistsHealed, 1);
      assert.equal(store.jobs.get(jobCrash.jobId)?.dispatchStatus, 'dispatched');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recordIngestionDispatchOutcome refuses to overwrite state for obsolete epochs', async () => {
    const store = createInMemoryPersistence();
    const queueAdapter: IngestionQueueAdapter = {
      provider: 'in_memory_mock',
      async enqueueTask(p) {
        return { taskName: `tasks/${p.taskId}` };
      },
    };
    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession('rec_obs'),
      persistence: store.persistence,
      queueAdapter,
      now: 1000,
    });
    store.jobs.set(job.jobId, {
      ...job,
      dispatchEpoch: 2,
      dispatchStatus: 'pending',
      dispatchTaskId: buildQueueTaskId(job.jobId, 2),
    });

    // Stale epoch 0 dispatcher tries to mark dispatched -> ignored
    await recordIngestionDispatchOutcome({
      jobId: job.jobId,
      expectedEpoch: 0,
      outcome: 'dispatched',
      taskId: buildQueueTaskId(job.jobId, 0),
      persistence: store.persistence,
      now: 2000,
    });
    assert.equal(store.jobs.get(job.jobId)?.dispatchStatus, 'pending');
    assert.equal(store.jobs.get(job.jobId)?.dispatchEpoch, 2);
  });

  it('passes configured timeoutMs to GCS getMetadata and download options', async () => {
    const metaCalls: any[] = [];
    const downloadCalls: any[] = [];
    const buf = Buffer.from('hello-audio');
    const crypto = await import('node:crypto');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');

    const loader = createGcsAudioLoader({
      timeoutMs: 45_000,
      bucket: {
        name: 'test-bucket',
        file(name) {
          return {
            name,
            async getMetadata(opts) {
              metaCalls.push(opts);
              return [{ generation: '123', size: buf.length, contentType: 'audio/mpeg' }];
            },
            async download(opts) {
              downloadCalls.push(opts);
              return [buf];
            },
          };
        },
      },
    });

    await loader.loadAudioForRecording({
      id: 'rec_gcs_to',
      userId: 'usr_1',
      date: '2026-12-06',
      textPreview: '',
      fullText: '',
      audioUrl: '',
      gender: 'male',
      group: 'default',
      storagePath: 'recordings/usr_1/rec_gcs_to/a.mp3',
      storageGeneration: 123,
      contentHash: sha,
    } as any);

    assert.deepEqual(metaCalls[0], { timeout: 45_000 });
    assert.deepEqual(downloadCalls[0], { generation: '123', timeout: 45_000 });
  });
});
