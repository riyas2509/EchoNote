import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import {
  CloudTasksAdapterError,
  buildCloudTasksTaskName,
  createCloudTasksIngestionQueueAdapter,
  type CloudTasksClientLike,
  type CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter';
import {
  createFirestoreIngestionJobPersistenceAdapter,
  type FirestoreLike,
} from '../lib/ingestionJobFirestoreAdapter';
import {
  IngestionJobError,
  buildIngestionJobId,
  createOrEnqueueIngestionJob,
} from '../lib/ingestionJobService';
import {
  registerIngestionWorkerRoutes,
  type IngestionOperationalEvent,
  type IngestionProcessor,
  type OidcTokenVerifier,
} from '../lib/ingestionWorkerRoutes';
import type { RetentionActorContext } from '../lib/retentionPolicyService';
import type { UploadSessionRecord } from '../types';

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();
  failFirstCommitRetries = 0;

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
      }),
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    let attempts = 0;
    while (true) {
      attempts += 1;
      const pendingWrites = new Map<string, Record<string, any>>();
      const tx = {
        get: async (docRef: { path: string }) => {
          const data = this.docs.get(docRef.path);
          return {
            exists: Boolean(data),
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set: (docRef: { path: string }, data: Record<string, any>) => {
          pendingWrites.set(docRef.path, structuredClone(data));
        },
      };
      const result = await fn(tx);
      if (this.failFirstCommitRetries > 0 && attempts <= this.failFirstCommitRetries) {
        continue; // Simulate Firestore transaction retry
      }
      for (const [path, data] of pendingWrites.entries()) {
        this.docs.set(path, data);
      }
      return result;
    }
  }
}

const VALID_CT_CONFIG: CloudTasksQueueConfig = {
  projectId: 'echonote-test',
  location: 'us-central1',
  queueName: 'ingestion-queue',
  workerUrl: 'https://worker.echonote.example/api/internal/workers/ingestion',
  serviceAccountEmail: 'tasks-invoker@echonote-test.iam.gserviceaccount.com',
};

const actorOrg1: RetentionActorContext = { uid: 'u1', orgId: 'org-1', orgRole: 'owner' };

function makeVerifiedSession(overrides: Partial<UploadSessionRecord> = {}): UploadSessionRecord {
  return {
    sessionId: 'upl-1',
    userId: 'u1',
    organizationId: 'org-1',
    projectId: null,
    recordingId: 'rec-1',
    recordingLifecycleId: crypto.randomUUID(),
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
  console.log('Running Step 2.2.2 Durable Queue & Worker Dispatch Tests...');

  await test('1, 2, 3, 4. Firestore adapter transaction semantics, tenant isolation, atomic creation, and retry', async () => {
    const mockFs = new MockFirestore();
    mockFs.failFirstCommitRetries = 1; // Force transaction retry
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs, {
      serverTimestampProvider: () => 'SERVER_TS',
    });

    const jobId = buildIngestionJobId({
      organizationId: 'org-1',
      userId: 'u1',
      recordingId: 'rec-1',
      jobType: 'audio_transcription',
    });

    await persistence.runTransaction(async (tx) => {
      await tx.saveJob({
        jobId,
        schemaVersion: 1,
        recordingId: 'rec-1',
        recordingLifecycleId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        uploadSessionId: 'upl-1',
        userId: 'u1',
        organizationId: 'org-1',
        jobType: 'audio_transcription',
        status: 'queued',
        dispatchStatus: 'pending',
        idempotencyKey: 'k1',
        contentHash: 'a'.repeat(64),
        attemptCount: 0,
        maxAttempts: 3,
        nextAttemptAt: null,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
        leaseGeneration: 0,
      });
    });

    const saved = mockFs.docs.get(`ingestionJobs/${jobId}`);
    assert.equal(saved?.organizationId, 'org-1');
    assert.equal(saved?.serverUpdatedAt, 'SERVER_TS');

    // Tenant isolation: mismatched jobId vs tenant throws TENANT_MISMATCH
    await assert.rejects(
      () =>
        persistence.runTransaction((tx) =>
          tx.saveJob({
            ...saved,
            organizationId: 'org-2', // tampered tenant
          } as any)
        ),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'TENANT_MISMATCH'
    );
  });

  await test('5, 6, 7, 8. Cloud Tasks deterministic naming, OIDC config validation, ALREADY_EXISTS, and transient vs permanent errors', async () => {
    // 6. Reject insecure HTTP workerUrl
    assert.throws(
      () =>
        createCloudTasksIngestionQueueAdapter({
          config: { ...VALID_CT_CONFIG, workerUrl: 'http://insecure.local/worker' },
          client: { createTask: async () => ({ name: 'x' }) },
        }),
      (e: unknown) => e instanceof CloudTasksAdapterError && e.code === 'INSECURE_WORKER_URL'
    );

    const taskName = buildCloudTasksTaskName(VALID_CT_CONFIG, 'task_job_1');
    assert.equal(
      taskName,
      'projects/echonote-test/locations/us-central1/queues/ingestion-queue/tasks/task_job_1'
    );

    // 7. ALREADY_EXISTS with matching vs mismatched logical task
    const existingClient: CloudTasksClientLike = {
      createTask: async () => {
        const err: any = new Error('ALREADY_EXISTS');
        err.code = 6;
        throw err;
      },
      getTask: async ({ name }) => ({
        name,
        httpRequest: {
          body: Buffer.from(JSON.stringify({ jobId: 'job-1' }), 'utf8').toString('base64'),
        },
      }),
    };
    const adapter = createCloudTasksIngestionQueueAdapter({
      config: VALID_CT_CONFIG,
      client: existingClient,
    });
    const dupOk = await adapter.enqueueTask({
      jobId: 'job-1',
      taskId: 'task_job_1',
      recordingId: 'rec-1',
      organizationId: 'org-1',
      userId: 'u1',
      jobType: 'audio_transcription',
      idempotencyKey: 'k1',
    });
    assert.equal(dupOk.alreadyExists, true);
    assert.equal(dupOk.verifiedLogicalTask, true);

    const dupMismatch = await adapter.enqueueTask({
      jobId: 'job-different',
      taskId: 'task_job_1',
      recordingId: 'rec-1',
      organizationId: 'org-1',
      userId: 'u1',
      jobType: 'audio_transcription',
      idempotencyKey: 'k1',
    });
    assert.equal(dupMismatch.alreadyExists, true);
    assert.equal(dupMismatch.verifiedLogicalTask, false);

    // 8. Transient vs permanent errors
    const transientAdapter = createCloudTasksIngestionQueueAdapter({
      config: VALID_CT_CONFIG,
      client: {
        createTask: async () => {
          const err: any = new Error('Service Unavailable');
          err.code = 14;
          throw err;
        },
      },
    });
    await assert.rejects(
      () =>
        transientAdapter.enqueueTask({
          jobId: 'job-1',
          taskId: 'task_job_1',
          recordingId: 'rec-1',
          organizationId: 'org-1',
          userId: 'u1',
          jobType: 'audio_transcription',
          idempotencyKey: 'k1',
        }),
      (e: unknown) => e instanceof CloudTasksAdapterError && e.transient === true
    );

    const permAdapter = createCloudTasksIngestionQueueAdapter({
      config: VALID_CT_CONFIG,
      client: {
        createTask: async () => {
          const err: any = new Error('Permission Denied');
          err.code = 7;
          throw err;
        },
      },
    });
    await assert.rejects(
      () =>
        permAdapter.enqueueTask({
          jobId: 'job-1',
          taskId: 'task_job_1',
          recordingId: 'rec-1',
          organizationId: 'org-1',
          userId: 'u1',
          jobType: 'audio_transcription',
          idempotencyKey: 'k1',
        }),
      (e: unknown) => e instanceof CloudTasksAdapterError && e.transient === false
    );
  });

  await test('9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20. Worker OIDC auth, lease/fencing, retries, HTTP codes, and sensitive-data-free logs', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const queueAdapter = createCloudTasksIngestionQueueAdapter({
      config: VALID_CT_CONFIG,
      client: { createTask: async ({ task }) => ({ name: task.name }) },
    });

    // 19. Duplicate-linked upload excluded from ingestion queue
    await assert.rejects(
      () =>
        createOrEnqueueIngestionJob({
          actor: actorOrg1,
          uploadSession: makeVerifiedSession({ state: 'duplicate_linked' }),
          persistence,
          queueAdapter,
        }),
      (e: unknown) => e instanceof IngestionJobError && e.code === 'DUPLICATE_LINKED_EXCLUDED'
    );

    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession(),
      maxAttempts: 2,
      persistence,
      queueAdapter,
      now: 1000,
    });

    // Seed canonical recording, transcript version metadata, and published staging attempt
    // to satisfy mandatory worker completion provenance
    const stagedAttemptKey = `${job.recordingId}_att_att-1_gen_1`;
    mockFs.docs.set(`recordings/${job.recordingId}`, {
      id: job.recordingId,
      lifecycleId: job.recordingLifecycleId,
      userId: job.userId,
      organizationId: job.organizationId,
      contentHash: job.contentHash,
      activeTranscriptVersion: 1,
      transcriptStorageMode: 'chunked_v2',
      status: 'processing',
    });
    mockFs.docs.set(`recordings/${job.recordingId}/transcriptVersions/1`, {
      version: 1,
      recordingId: job.recordingId,
      userId: job.userId,
      jobId: job.jobId,
      transcriptionAttemptId: 'att-1',
      leaseGeneration: 1,
      contentHash: job.contentHash,
      targetLanguageStrategy: 'original',
      published: true,
      chunkSource: 'staged_attempt',
      stagedAttemptKey,
      chunkCount: 1,
      segmentCount: 5,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
    });
    mockFs.docs.set(`recordings/${job.recordingId}/stagedAttempts/${stagedAttemptKey}`, {
      identity: {
        recordingId: job.recordingId,
        jobId: job.jobId,
        leaseOwner: 'worker-1',
        leaseGeneration: 1,
        transcriptionAttemptId: 'att-1',
        transcriptVersion: 1,
      },
      status: 'published',
      expectedChunkCount: 1,
      totalSegments: 5,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      publishedAt: new Date().toISOString(),
    });

    const events: IngestionOperationalEvent[] = [];
    let processorBehavior: 'complete' | 'retryable' | 'permanent' | 'steal_lease_mid_flight' =
      'complete';

    const oidcVerifier: OidcTokenVerifier = {
      verifyBearerToken: async (token) => {
        if (token === 'valid-token') {
          return {
            iss: 'https://accounts.google.com',
            aud: VALID_CT_CONFIG.workerUrl,
            email: VALID_CT_CONFIG.serviceAccountEmail,
            email_verified: true,
          };
        }
        if (token === 'wrong-aud') {
          return {
            iss: 'https://accounts.google.com',
            aud: 'https://other-service.example',
            email: VALID_CT_CONFIG.serviceAccountEmail,
            email_verified: true,
          };
        }
        if (token === 'wrong-sa') {
          return {
            iss: 'https://accounts.google.com',
            aud: VALID_CT_CONFIG.workerUrl,
            email: 'attacker@other.iam.gserviceaccount.com',
            email_verified: true,
          };
        }
        throw new Error('Bad token');
      },
    };

    let currentNow = 2000;
    const processor: IngestionProcessor = {
      async process({ job: activeJob }) {
        if (processorBehavior === 'retryable') {
          return { outcome: 'retryable_failure', errorCode: 'TMP', errorMessage: 'Try again' };
        }
        if (processorBehavior === 'permanent') {
          return { outcome: 'permanent_failure', errorCode: 'BAD', errorMessage: 'Fatal' };
        }
        if (processorBehavior === 'steal_lease_mid_flight') {
          // Simulate lease reassignment to another worker while this worker was stalled
          await persistence.runTransaction(async (tx) => {
            const latest = (await tx.getJob(activeJob.jobId))!;
            await tx.saveJob({
              ...latest,
              leaseOwner: 'worker-other',
              leaseGeneration: latest.leaseGeneration + 1,
            });
          });
          return { outcome: 'completed', result: { segmentCount: 99 } };
        }
        return {
          outcome: 'completed',
          result: {
            recordingId: activeJob.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att-1',
            leaseGeneration: 1,
            contentHash: activeJob.contentHash,
            chunkCount: 1,
            segmentCount: 5,
          },
        };
      },
    };

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app,
      persistence,
      processor,
      oidcConfig: {
        expectedAudience: VALID_CT_CONFIG.workerUrl,
        allowedServiceAccountEmails: [VALID_CT_CONFIG.serviceAccountEmail],
      },
      oidcVerifier,
      logger: (ev) => events.push(ev),
      workerId: 'worker-1',
      backoffOptions: { baseDelayMs: 5000, maxDelayMs: 60_000 },
      nowProvider: () => currentNow,
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/api/internal/workers/ingestion`;

    try {
      // 12. Direct unauthenticated request -> 401
      const unauth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(unauth.status, 401);

      // 10. Wrong audience -> 403
      const wrongAud = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-aud',
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(wrongAud.status, 403);

      // 11. Wrong service identity -> 403
      const wrongSa = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-sa',
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(wrongSa.status, 403);

      // 16 & 18. Retryable failure -> 503 so Cloud Tasks retries
      processorBehavior = 'retryable';
      const retryRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(retryRes.status, 503);

      // Advance past backoff window, complete successfully -> 200
      currentNow = 10_000;
      processorBehavior = 'complete';
      const okRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(okRes.status, 200);

      // 13. Duplicate delivery on completed job -> 200 ignored
      const dupRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(dupRes.status, 200);
      const dupJson = (await dupRes.json()) as { ignored?: boolean };
      assert.equal(dupJson.ignored, true);

      // 15. Stale worker completion after lease reassignment -> 409
      const { job: job2 } = await createOrEnqueueIngestionJob({
        actor: actorOrg1,
        uploadSession: makeVerifiedSession({ sessionId: 'upl-2', recordingId: 'rec-2' }),
        persistence,
        queueAdapter,
        now: currentNow,
      });
      mockFs.docs.set(`recordings/${job2.recordingId}`, {
        id: job2.recordingId,
        lifecycleId: job2.recordingLifecycleId,
        userId: job2.userId,
        organizationId: job2.organizationId,
        status: 'processing',
      });
      processorBehavior = 'steal_lease_mid_flight';
      const staleRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
        },
        body: JSON.stringify({ jobId: job2.jobId }),
      });
      assert.equal(staleRes.status, 409);

      // 17. Permanent failure -> 200 (do not retry)
      const { job: job3 } = await createOrEnqueueIngestionJob({
        actor: actorOrg1,
        uploadSession: makeVerifiedSession({ sessionId: 'upl-3', recordingId: 'rec-3' }),
        persistence,
        queueAdapter,
        now: currentNow,
      });
      processorBehavior = 'permanent';
      const permRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
        },
        body: JSON.stringify({ jobId: job3.jobId }),
      });
      assert.equal(permRes.status, 200);

      // 20. Verify structured logs cover expected events and contain no sensitive tokens/credentials
      const eventTypes = new Set(events.map((e) => e.event));
      assert.ok(eventTypes.has('auth_rejected'));
      assert.ok(eventTypes.has('task_received'));
      assert.ok(eventTypes.has('lease_acquired'));
      assert.ok(eventTypes.has('processing_started'));
      assert.ok(eventTypes.has('retry_scheduled'));
      assert.ok(eventTypes.has('processing_completed'));
      assert.ok(eventTypes.has('duplicate_task_ignored'));
      assert.ok(eventTypes.has('lease_expired_or_fenced'));
      assert.ok(eventTypes.has('job_permanently_failed'));

      const serializedLogs = JSON.stringify(events);
      assert.equal(serializedLogs.includes('valid-token'), false);
      assert.equal(serializedLogs.includes('wrong-aud'), false);
      assert.equal(serializedLogs.includes('Bearer'), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await test('21. Step 2.2.2A: Unavailable processor fails closed with 503 without acquiring lease, incrementing attempts, or altering job/dispatch state', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const queueAdapter = createCloudTasksIngestionQueueAdapter({
      config: VALID_CT_CONFIG,
      client: { createTask: async ({ task }) => ({ name: task.name }) },
    });

    const { job } = await createOrEnqueueIngestionJob({
      actor: actorOrg1,
      uploadSession: makeVerifiedSession({ sessionId: 'upl-unready', recordingId: 'rec-unready' }),
      persistence,
      queueAdapter,
      now: 1000,
    });
    assert.equal(job.status, 'queued');
    assert.equal(job.dispatchStatus, 'dispatched');
    assert.equal(job.attemptCount, 0);
    assert.equal(job.leaseGeneration, 0);

    const events: IngestionOperationalEvent[] = [];
    const oidcVerifier: OidcTokenVerifier = {
      verifyBearerToken: async (token) => {
        if (token === 'valid-token') {
          return {
            iss: 'https://accounts.google.com',
            aud: VALID_CT_CONFIG.workerUrl,
            email: VALID_CT_CONFIG.serviceAccountEmail,
            email_verified: true,
          };
        }
        throw new Error('Bad token');
      },
    };

    const app = express();
    app.use(express.json());
    registerIngestionWorkerRoutes({
      app,
      persistence,
      processor: null, // Unimplemented/unready processor
      oidcConfig: {
        expectedAudience: VALID_CT_CONFIG.workerUrl,
        allowedServiceAccountEmails: [VALID_CT_CONFIG.serviceAccountEmail],
      },
      oidcVerifier,
      logger: (ev) => events.push(ev),
      workerId: 'worker-unready',
    });

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/api/internal/workers/ingestion`;

    try {
      // Invalid OIDC still rejected with 401/403
      const unauth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(unauth.status, 401);

      const badAuth = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad' },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(badAuth.status, 403);

      // Client payload cannot override processor readiness
      const unreadyRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-token',
          'x-processor-ready': 'true',
        },
        body: JSON.stringify({ jobId: job.jobId, processorReady: true, isReady: true }),
      });
      assert.equal(unreadyRes.status, 503);
      const body = (await unreadyRes.json()) as { code?: string };
      assert.equal(body.code, 'PROCESSOR_UNAVAILABLE');

      // Job state, attemptCount, leaseGeneration, and dispatchStatus remain completely untouched
      const after = await persistence.runTransaction((tx) => tx.getJob(job.jobId));
      assert.equal(after?.status, 'queued');
      assert.equal(after?.dispatchStatus, 'dispatched');
      assert.equal(after?.attemptCount, 0);
      assert.equal(after?.leaseGeneration, 0);
      assert.equal(after?.leaseOwner, null);

      const unavailEvent = events.find((e) => e.event === 'processor_unavailable');
      assert.ok(unavailEvent);
      assert.equal(unavailEvent.httpStatus, 503);
      assert.equal(JSON.stringify(events).includes('valid-token'), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  console.log(`All ${passed} Step 2.2.2 / 2.2.2A test blocks passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
