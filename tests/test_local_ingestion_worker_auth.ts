import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  isLocalWorkerAuthEligible,
  registerIngestionWorkerRoutes,
  type IngestionProcessor,
  type IngestionOperationalEvent,
  type OidcTokenVerifier,
} from '../lib/ingestionWorkerRoutes';
import {
  createFirestoreIngestionJobPersistenceAdapter,
  type FirestoreLike,
} from '../lib/ingestionJobFirestoreAdapter';
import {
  buildIngestionJobId,
  type IngestionJob,
} from '../lib/ingestionJobService';

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
      }),
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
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
    for (const [path, data] of pendingWrites.entries()) {
      this.docs.set(path, data);
    }
    return result;
  }
}

const LOCAL_SECRET = 'test-local-secret-32-chars-minimum-entropy';

function makeMockJob(overrides: Partial<IngestionJob> = {}): IngestionJob {
  const jobId = buildIngestionJobId({
    organizationId: 'org-test',
    userId: 'user-test',
    recordingId: 'rec-test',
    jobType: 'audio_transcription',
  });
  return {
    jobId,
    schemaVersion: 1,
    recordingId: 'rec-test',
    uploadSessionId: 'upl-test',
    userId: 'user-test',
    organizationId: 'org-test',
    jobType: 'audio_transcription',
    status: 'queued',
    dispatchStatus: 'pending',
    idempotencyKey: 'idem-test',
    contentHash: 'b'.repeat(64),
    attemptCount: 0,
    maxAttempts: 3,
    nextAttemptAt: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    leaseGeneration: 0,
    ...overrides,
  };
}

function seedStagedAttemptAndTranscript(mockFs: MockFirestore, job: IngestionJob, workerId: string, leaseGen: number) {
  const stagedKey = `${job.recordingId}_att_att-1_gen_${leaseGen}`;
  mockFs.docs.set(`recordings/${job.recordingId}`, {
    id: job.recordingId,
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
    leaseGeneration: leaseGen,
    contentHash: job.contentHash,
    targetLanguageStrategy: 'original',
    published: true,
    chunkSource: 'staged_attempt',
    stagedAttemptKey: stagedKey,
    chunkCount: 1,
    segmentCount: 5,
    totalBytes: 500,
    createdAt: new Date().toISOString(),
  });
  mockFs.docs.set(`recordings/${job.recordingId}/stagedAttempts/${stagedKey}`, {
    identity: {
      recordingId: job.recordingId,
      jobId: job.jobId,
      leaseOwner: workerId,
      leaseGeneration: leaseGen,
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
}

async function startServer(deps: Parameters<typeof registerIngestionWorkerRoutes>[0]) {
  const app = express();
  app.use(express.json());
  registerIngestionWorkerRoutes({ ...deps, app });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/api/internal/workers/ingestion`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
}

async function run() {
  console.log('Running Step 11.3 Local-Only Ingestion Worker Authentication Bridge Tests...\n');

  // Test 1: isLocalWorkerAuthEligible predicate validation
  await test('1. isLocalWorkerAuthEligible validates local conditions and fails closed', () => {
    // Valid local emulator setup
    assert.equal(
      isLocalWorkerAuthEligible({
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        allowProductionResources: 'false',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      }),
      true
    );

    // Rejects production NODE_ENV
    assert.equal(
      isLocalWorkerAuthEligible({
        localEmulatorMode: 'true',
        nodeEnv: 'production',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      }),
      false
    );

    // Rejects allowProductionResources=true
    assert.equal(
      isLocalWorkerAuthEligible({
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        allowProductionResources: 'true',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      }),
      false
    );

    // Rejects non-local firestore host
    assert.equal(
      isLocalWorkerAuthEligible({
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: 'firestore.example.internal:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      }),
      false
    );

    // Rejects non-local storage host
    assert.equal(
      isLocalWorkerAuthEligible({
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: 'storage.googleapis.com',
      }),
      false
    );

    // Rejects missing LOCAL_EMULATOR_MODE
    assert.equal(
      isLocalWorkerAuthEligible({
        localEmulatorMode: 'false',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      }),
      false
    );
  });

  // Test 2: In production environment without OIDC, requests fail closed (500)
  await test('2. Production environment without OIDC fails closed with 500 OIDC_CONFIG_UNAVAILABLE', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const srv = await startServer({
      app: express(),
      persistence,
      processor: null,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'false',
        nodeEnv: 'production',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      // Even with the local secret header, production rejects it because it is not eligible
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: 'test-job' }),
      });
      assert.equal(res.status, 500);
      const data = (await res.json()) as any;
      assert.equal(data.message, 'Worker authentication is not configured.');
    } finally {
      await srv.close();
    }
  });

  // Test 3: Local secret authentication works when eligible
  await test('3. Local secret authenticates successfully when eligible and executes worker handler', async () => {
    const mockFs = new MockFirestore();
    const job = makeMockJob();
    mockFs.docs.set(`ingestionJobs/${job.jobId}`, job);
    seedStagedAttemptAndTranscript(mockFs, job, 'test-worker', 1);

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    let processorCalled = false;
    const processor: IngestionProcessor = {
      isReady: () => true,
      process: async (ctx) => {
        processorCalled = true;
        assert.equal(ctx.job.jobId, job.jobId);
        return {
          outcome: 'completed',
          result: {
            recordingId: ctx.job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att-1',
            leaseGeneration: 1,
            contentHash: ctx.job.contentHash,
            chunkCount: 1,
            segmentCount: 5,
          },
        };
      },
    };

    const srv = await startServer({
      app: express(),
      persistence,
      processor,
      workerId: 'test-worker',
      oidcConfig: null, // No OIDC in local emulator mode
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.status, 'completed');
      assert.equal(processorCalled, true);

      // Verify Firestore state changed atomically
      const updatedJob = mockFs.docs.get(`ingestionJobs/${job.jobId}`);
      assert.equal(updatedJob?.status, 'completed');
    } finally {
      await srv.close();
    }
  });

  // Test 4: Local secret authentication fails if emulator host is non-local or missing
  await test('4. Local secret authentication fails if emulator host is non-local or missing', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const srv = await startServer({
      app: express(),
      persistence,
      processor: null,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '10.0.0.5:8080', // Non-local!
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: 'test-job' }),
      });
      assert.equal(res.status, 500); // Falls through to unconfigured OIDC
    } finally {
      await srv.close();
    }
  });

  // Test 5: Local secret authentication fails if token is invalid or secret missing
  await test('5. Local secret authentication fails if secret is invalid or empty', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const srv = await startServer({
      app: express(),
      persistence,
      processor: null,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      // Wrong secret
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-secret-value',
        },
        body: JSON.stringify({ jobId: 'test-job' }),
      });
      assert.equal(res.status, 403);
      const data = (await res.json()) as any;
      assert.equal(data.message, 'Invalid worker credentials.');
    } finally {
      await srv.close();
    }
  });

  // Test 6: Local secret cannot authenticate outside permitted local mode
  await test('6. Local secret cannot authenticate when LOCAL_EMULATOR_MODE is false even in dev', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const srv = await startServer({
      app: express(),
      persistence,
      processor: null,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'false', // not enabled!
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: 'test-job' }),
      });
      assert.equal(res.status, 500); // Fails closed, does not recognize local secret
    } finally {
      await srv.close();
    }
  });

  // Test 7: OIDC configuration absence does not accidentally enable an unauthenticated route
  await test('7. Unauthenticated request is rejected with 401 when OIDC is absent', async () => {
    const mockFs = new MockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const srv = await startServer({
      app: express(),
      persistence,
      processor: null,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jobId: 'test-job' }),
      });
      assert.equal(res.status, 401);
      const data = (await res.json()) as any;
      assert.equal(data.message, 'Bearer authentication token is required.');
    } finally {
      await srv.close();
    }
  });

  // Test 8: Existing processor readiness check remains active under local secret auth
  await test('8. Existing processor readiness checks remain active under local secret auth', async () => {
    const mockFs = new MockFirestore();
    const job = makeMockJob();
    mockFs.docs.set(`ingestionJobs/${job.jobId}`, job);
    mockFs.docs.set(`recordings/${job.recordingId}`, { id: job.recordingId, status: 'pending' });

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const unreadyProcessor: IngestionProcessor = {
      isReady: () => false, // Not ready!
      process: async () => ({ outcome: 'completed' }),
    };

    const srv = await startServer({
      app: express(),
      persistence,
      processor: unreadyProcessor,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(res.status, 503);
      const data = (await res.json()) as any;
      assert.equal(data.code, 'PROCESSOR_UNAVAILABLE');
    } finally {
      await srv.close();
    }
  });

  // Test 9: Lease acquisition and fencing remain intact
  await test('9. Job lease acquisition and fencing remain intact under local secret auth', async () => {
    const mockFs = new MockFirestore();
    const job = makeMockJob();
    mockFs.docs.set(`ingestionJobs/${job.jobId}`, job);
    seedStagedAttemptAndTranscript(mockFs, job, 'local-test-worker', 1);

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    let capturedLeaseGen = -1;
    let capturedWorkerId = '';

    const processor: IngestionProcessor = {
      isReady: () => true,
      process: async (ctx) => {
        capturedLeaseGen = ctx.leaseGeneration;
        capturedWorkerId = ctx.workerId;
        return {
          outcome: 'completed',
          result: {
            recordingId: ctx.job.recordingId,
            transcriptVersion: 1,
            transcriptionAttemptId: 'att-1',
            leaseGeneration: 1,
            contentHash: ctx.job.contentHash,
            chunkCount: 1,
            segmentCount: 5,
          },
        };
      },
    };

    const srv = await startServer({
      app: express(),
      persistence,
      processor,
      oidcConfig: null,
      workerId: 'local-test-worker',
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(res.status, 200);
      assert.equal(capturedLeaseGen, 1);
      assert.equal(capturedWorkerId, 'local-test-worker');
    } finally {
      await srv.close();
    }
  });

  // Test 10: Duplicate or concurrent dispatch cannot process the same job twice
  await test('10. Duplicate completed job returns 200 with ignored: true without reprocessing', async () => {
    const mockFs = new MockFirestore();
    const job = makeMockJob({ status: 'completed' }); // Already completed
    mockFs.docs.set(`ingestionJobs/${job.jobId}`, job);

    let processorCalled = false;
    const processor: IngestionProcessor = {
      isReady: () => true,
      process: async () => {
        processorCalled = true;
        return { outcome: 'completed' };
      },
    };

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const srv = await startServer({
      app: express(),
      persistence,
      processor,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.ignored, true);
      assert.equal(processorCalled, false);
    } finally {
      await srv.close();
    }
  });

  // Test 11: Production OIDC authentication still succeeds when valid OIDC token is presented
  await test('11. Production OIDC authentication still succeeds when valid OIDC token is presented', async () => {
    const mockFs = new MockFirestore();
    const job = makeMockJob();
    mockFs.docs.set(`ingestionJobs/${job.jobId}`, job);
    seedStagedAttemptAndTranscript(mockFs, job, 'worker-1', 1);

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const processor: IngestionProcessor = {
      isReady: () => true,
      process: async (ctx) => ({
        outcome: 'completed',
        result: {
          recordingId: ctx.job.recordingId,
          transcriptVersion: 1,
          transcriptionAttemptId: 'att-1',
          leaseGeneration: 1,
          contentHash: ctx.job.contentHash,
          chunkCount: 1,
          segmentCount: 5,
        },
      }),
    };

    const mockOidcVerifier: OidcTokenVerifier = {
      verifyBearerToken: async (token, audience) => {
        assert.equal(audience, 'https://worker.echonote.example');
        if (token === 'valid-oidc-token') {
          return {
            iss: 'https://accounts.google.com',
            aud: 'https://worker.echonote.example',
            email: 'task-runner@echonote-prod.iam.gserviceaccount.com',
            email_verified: true,
          };
        }
        throw new Error('Invalid token');
      },
    };

    const srv = await startServer({
      app: express(),
      persistence,
      processor,
      oidcConfig: {
        expectedAudience: 'https://worker.echonote.example',
        allowedServiceAccountEmails: ['task-runner@echonote-prod.iam.gserviceaccount.com'],
      },
      oidcVerifier: mockOidcVerifier,
      // Production mode (local auth disabled)
      localAuthEligibilityOptions: {
        localEmulatorMode: 'false',
        nodeEnv: 'production',
      },
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-oidc-token',
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as any;
      assert.equal(data.status, 'completed');
    } finally {
      await srv.close();
    }
  });

  // Test 12: Concurrent dispatch of currently leased job receives 409 Conflict
  await test('12. Concurrent dispatch of currently leased job receives 409 Conflict', async () => {
    const mockFs = new MockFirestore();
    const job = makeMockJob({
      status: 'leased',
      leaseOwner: 'worker-other',
      leaseGeneration: 1,
      leaseExpiresAt: '2026-06-01T01:00:00.000Z', // In future
    });
    mockFs.docs.set(`ingestionJobs/${job.jobId}`, job);

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs);
    const processor: IngestionProcessor = {
      isReady: () => true,
      process: async () => ({ outcome: 'completed' }),
    };

    const srv = await startServer({
      app: express(),
      persistence,
      processor,
      oidcConfig: null,
      localAuthEligibilityOptions: {
        localEmulatorMode: 'true',
        nodeEnv: 'development',
        firestoreEmulatorHost: '127.0.0.1:8080',
        storageEmulatorHost: '127.0.0.1:9199',
      },
      localWorkerSecret: LOCAL_SECRET,
      nowProvider: () => new Date('2026-06-01T00:30:00.000Z').getTime(),
    });

    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${LOCAL_SECRET}`,
        },
        body: JSON.stringify({ jobId: job.jobId }),
      });
      assert.equal(res.status, 409);
      const data = (await res.json()) as any;
      assert.equal(data.error, 'Conflict');
    } finally {
      await srv.close();
    }
  });

  console.log(`\n======================================================================`);
  console.log(`📊 TEST RESULTS: ${passed} PASSED | 0 FAILED`);
  console.log(`======================================================================\n`);
}

run().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
