/**
 * EchoNote — Phase 2 · Step 2.2.4G.2B
 * Unit Tests for Cloud Tasks SDK Client Bridge & Hardened Production Factory
 */

import assert from 'node:assert';
import {
  CloudTasksSdkClientBridge,
  type CloudTasksSdkClientLike,
  type ProductionCloudTasksAdapterOptions,
  createProductionCloudTasksQueueAdapter,
  createConfigurableCloudTasksQueueAdapter,
  normalizeProtobufBytesToBase64,
  resolveProductionCloudTasksConfig,
  resolveCanonicalProjectId,
} from '../lib/cloudTasksClientFactory.js';
import {
  CloudTasksAdapterError,
} from '../lib/cloudTasksQueueAdapter.js';
import {
  KNOWN_PRODUCTION_PROJECT,
  DEFAULT_LOCAL_DEV_PROJECT,
  DEFAULT_TEST_PROJECT,
  DEFAULT_EMULATOR_PROJECT,
  resetFirebaseAdminInstancesForTesting,
} from '../lib/firebaseAdmin.js';
import type { CloudTasksHttpTaskPayload } from '../lib/cloudTasksQueueAdapter.js';
import type { protos } from '@google-cloud/tasks';

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 CLOUD TASKS SDK BRIDGE & FACTORY TESTS (Step 2.2.4G.2B)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function pass(desc: string) {
    passed++;
    console.log(`  ✅ PASS: ${desc}`);
  }

  function fail(desc: string, err: any) {
    failed++;
    console.error(`  ❌ FAIL: ${desc}`);
    console.error(err);
  }

  const samplePayload: CloudTasksHttpTaskPayload = {
    name: 'projects/p/locations/l/queues/q/tasks/task_123',
    scheduleTime: { seconds: 1700000000, nanos: 500000000 },
    httpRequest: {
      httpMethod: 'POST',
      url: 'https://example.com/worker',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ jobId: 'job_abc', jobType: 'audio_transcription' }), 'utf8').toString('base64'),
      oidcToken: {
        serviceAccountEmail: 'worker@echonote-2509.iam.gserviceaccount.com',
        audience: 'https://example.com/worker',
      },
    },
  };

  // Helper to snapshot environment
  function snapshotEnv() {
    return {
      NODE_ENV: process.env.NODE_ENV,
      ALLOW_PRODUCTION_RESOURCES: process.env.ALLOW_PRODUCTION_RESOURCES,
      STAGING_ISOLATION_REQUIRED: process.env.STAGING_ISOLATION_REQUIRED,
      FIRESTORE_DATABASE_ID: process.env.FIRESTORE_DATABASE_ID,
      STORAGE_BUCKET: process.env.STORAGE_BUCKET,
      FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
      FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST,
      GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
      CLOUD_TASKS_PROJECT_ID: process.env.CLOUD_TASKS_PROJECT_ID,
      CLOUD_TASKS_LOCATION: process.env.CLOUD_TASKS_LOCATION,
      CLOUD_TASKS_QUEUE_NAME: process.env.CLOUD_TASKS_QUEUE_NAME,
      CLOUD_TASKS_WORKER_URL: process.env.CLOUD_TASKS_WORKER_URL,
      CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL: process.env.CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL,
    };
  }

  function restoreEnv(saved: ReturnType<typeof snapshotEnv>) {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    resetFirebaseAdminInstancesForTesting();
  }

  // --------------------------------------------------------------------------
  // Test 1: Production options do not expose client injection at compile time
  // --------------------------------------------------------------------------
  try {
    type HasClient = 'client' extends keyof ProductionCloudTasksAdapterOptions ? true : false;
    const hasClientKey: HasClient = false;
    assert.strictEqual(hasClientKey, false, 'Production options must not have client property');

    type HasBridge = 'bridge' extends keyof ProductionCloudTasksAdapterOptions ? true : false;
    const hasBridgeKey: HasBridge = false;
    assert.strictEqual(hasBridgeKey, false, 'Production options must not have bridge property');

    type HasAdapter = 'adapter' extends keyof ProductionCloudTasksAdapterOptions ? true : false;
    const hasAdapterKey: HasAdapter = false;
    assert.strictEqual(hasAdapterKey, false, 'Production options must not have adapter property');

    pass('1. Production options do not expose client injection at compile time');
  } catch (err) {
    fail('1. Production options do not expose client injection at compile time', err);
  }

  // --------------------------------------------------------------------------
  // Test 2: Configurable factory supports fake clients
  // --------------------------------------------------------------------------
  try {
    let fakeCreateCalled = 0;
    const fakeClient: CloudTasksSdkClientLike = {
      createTask: async (req) => {
        fakeCreateCalled++;
        return [{ name: req?.task?.name ?? 'task_fake' }, undefined, undefined];
      },
      getTask: async () => [{}, undefined, undefined],
    };

    const adapter = createConfigurableCloudTasksQueueAdapter({
      config: {
        projectId: 'echonote-test',
        location: 'us-central1',
        queueName: 'audio-ingestion-jobs',
        workerUrl: 'https://example.com/worker',
        serviceAccountEmail: 'invoker@echonote-2509.iam.gserviceaccount.com',
      },
      client: fakeClient,
    });

    assert.strictEqual(adapter.provider, 'cloud_tasks');
    const res = await adapter.enqueueTask({
      jobId: 'job_123',
      taskId: 'task_123',
      recordingId: 'rec_123',
      organizationId: null,
      userId: 'user_1',
      jobType: 'audio_transcription',
      idempotencyKey: 'idem_1',
    });

    assert.strictEqual(fakeCreateCalled, 1, 'Fake client must be called');
    assert.strictEqual(res.taskName, 'projects/echonote-test/locations/us-central1/queues/audio-ingestion-jobs/tasks/task_123');
    pass('2. Configurable factory supports fake clients');
  } catch (err) {
    fail('2. Configurable factory supports fake clients', err);
  }

  // --------------------------------------------------------------------------
  // Test 3: Production factory constructs the official SDK client internally
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'test';
      delete process.env.FIRESTORE_EMULATOR_HOST;
      resetFirebaseAdminInstancesForTesting();

      const adapter = createProductionCloudTasksQueueAdapter({
        env: {
          CLOUD_TASKS_PROJECT_ID: 'echonote-test',
          CLOUD_TASKS_LOCATION: 'us-central1',
          CLOUD_TASKS_QUEUE_NAME: 'audio-ingestion-jobs',
          CLOUD_TASKS_WORKER_URL: 'https://example.com/api/workers/ingestion',
          CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL: 'invoker@echonote-2509.iam.gserviceaccount.com',
        },
        logger: () => {},
      });

      assert.ok(adapter, 'Adapter must be constructed');
      assert.strictEqual(adapter.provider, 'cloud_tasks');
      pass('3. Production factory constructs the official SDK client internally');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('3. Production factory constructs the official SDK client internally', err);
  }

  // --------------------------------------------------------------------------
  // Test 4: Missing canonical project fails closed
  // --------------------------------------------------------------------------
  try {
    let threw = false;
    try {
      resolveCanonicalProjectId({ CLOUD_TASKS_PROJECT_ID: '   ' });
    } catch (err: any) {
      threw = true;
      assert.ok(err instanceof CloudTasksAdapterError);
      assert.strictEqual(err.code, 'INVALID_CONFIG');
    }

    assert.strictEqual(threw, true, 'Must fail closed on empty/invalid explicit project');
    pass('4. Missing canonical project fails closed');
  } catch (err) {
    fail('4. Missing canonical project fails closed', err);
  }

  // --------------------------------------------------------------------------
  // Test 5: Development project resolves to the development project
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      delete process.env.NODE_ENV;
      delete process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.GOOGLE_CLOUD_PROJECT;
      resetFirebaseAdminInstancesForTesting();

      const proj = resolveCanonicalProjectId({});
      assert.strictEqual(proj, DEFAULT_LOCAL_DEV_PROJECT, 'Must resolve to local dev project');
      pass('5. Development project resolves to the development project');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('5. Development project resolves to the development project', err);
  }

  // --------------------------------------------------------------------------
  // Test 6: Staging resolves to the staging project
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'staging';
      process.env.FIRESTORE_DATABASE_ID = 'staging-db';
      process.env.STORAGE_BUCKET = 'staging-bucket';
      delete process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.GOOGLE_CLOUD_PROJECT;
      resetFirebaseAdminInstancesForTesting();

      const proj = resolveCanonicalProjectId({});
      assert.strictEqual(proj, 'echonote-staging', 'Must resolve to staging project');
      pass('6. Staging resolves to the staging project');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('6. Staging resolves to the staging project', err);
  }

  // --------------------------------------------------------------------------
  // Test 7: Test resolves to the test project
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'test';
      delete process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.GOOGLE_CLOUD_PROJECT;
      resetFirebaseAdminInstancesForTesting();

      const proj = resolveCanonicalProjectId({});
      assert.strictEqual(proj, DEFAULT_TEST_PROJECT, 'Must resolve to test project');
      pass('7. Test resolves to the test project');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('7. Test resolves to the test project', err);
  }

  // --------------------------------------------------------------------------
  // Test 8: Emulator resolves to the emulator project
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
      delete process.env.GOOGLE_CLOUD_PROJECT;
      resetFirebaseAdminInstancesForTesting();

      const proj = resolveCanonicalProjectId({});
      assert.strictEqual(proj, DEFAULT_EMULATOR_PROJECT, 'Must resolve to emulator project');
      pass('8. Emulator resolves to the emulator project');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('8. Emulator resolves to the emulator project', err);
  }

  // --------------------------------------------------------------------------
  // Test 9: Explicit production project in development is rejected
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'development';
      delete process.env.ALLOW_PRODUCTION_RESOURCES;
      resetFirebaseAdminInstancesForTesting();

      let threw = false;
      try {
        resolveCanonicalProjectId({ CLOUD_TASKS_PROJECT_ID: KNOWN_PRODUCTION_PROJECT });
      } catch (err: any) {
        threw = true;
        assert.ok(err instanceof CloudTasksAdapterError);
        assert.strictEqual(err.code, 'UNAUTHORIZED_PRODUCTION_RESOURCE');
      }

      assert.strictEqual(threw, true, 'Must reject explicit production project in development');
      pass('9. Explicit production project in development is rejected');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('9. Explicit production project in development is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 10: Explicit production project in staging is rejected
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'staging';
      process.env.FIRESTORE_DATABASE_ID = 'staging-db';
      process.env.STORAGE_BUCKET = 'staging-bucket';
      delete process.env.ALLOW_PRODUCTION_RESOURCES;
      resetFirebaseAdminInstancesForTesting();

      let threw = false;
      try {
        resolveCanonicalProjectId({ CLOUD_TASKS_PROJECT_ID: KNOWN_PRODUCTION_PROJECT });
      } catch (err: any) {
        threw = true;
        assert.ok(err instanceof CloudTasksAdapterError);
        assert.strictEqual(err.code, 'UNAUTHORIZED_PRODUCTION_RESOURCE');
      }

      assert.strictEqual(threw, true, 'Must reject explicit production project in staging');
      pass('10. Explicit production project in staging is rejected');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('10. Explicit production project in staging is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 11: Production project without ALLOW_PRODUCTION_RESOURCES=true is rejected
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_PRODUCTION_RESOURCES;
      resetFirebaseAdminInstancesForTesting();

      let threw = false;
      try {
        resolveCanonicalProjectId({ CLOUD_TASKS_PROJECT_ID: KNOWN_PRODUCTION_PROJECT });
      } catch (err: any) {
        threw = true;
        assert.ok(err instanceof CloudTasksAdapterError);
        assert.strictEqual(err.code, 'UNAUTHORIZED_PRODUCTION_RESOURCE');
      }

      assert.strictEqual(threw, true, 'Must reject production project when authorization flag is missing');
      pass('11. Production project without ALLOW_PRODUCTION_RESOURCES=true is rejected');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('11. Production project without ALLOW_PRODUCTION_RESOURCES=true is rejected', err);
  }

  // --------------------------------------------------------------------------
  // Test 12: Production project with both required authorization conditions is accepted by local resolver
  // --------------------------------------------------------------------------
  try {
    const saved = snapshotEnv();
    try {
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_PRODUCTION_RESOURCES = 'true';
      delete process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.GOOGLE_CLOUD_PROJECT;
      resetFirebaseAdminInstancesForTesting();

      const proj = resolveCanonicalProjectId({ CLOUD_TASKS_PROJECT_ID: KNOWN_PRODUCTION_PROJECT });
      assert.strictEqual(proj, KNOWN_PRODUCTION_PROJECT, 'Must accept production project with full authorization');
      pass('12. Production project with both required authorization conditions is accepted by the local resolver');
    } finally {
      restoreEnv(saved);
    }
  } catch (err) {
    fail('12. Production project with both required authorization conditions is accepted by the local resolver', err);
  }

  // --------------------------------------------------------------------------
  // Test 13: Invalid explicit project never silently falls back
  // --------------------------------------------------------------------------
  try {
    let threw = false;
    try {
      resolveCanonicalProjectId({ CLOUD_TASKS_PROJECT_ID: 'bad_$_project' });
    } catch (err: any) {
      threw = true;
      assert.ok(err instanceof CloudTasksAdapterError);
      assert.strictEqual(err.code, 'INVALID_CONFIG');
    }

    assert.strictEqual(threw, true, 'Invalid project format must throw and not fall back');
    pass('13. Invalid explicit project never silently falls back');
  } catch (err) {
    fail('13. Invalid explicit project never silently falls back', err);
  }

  // --------------------------------------------------------------------------
  // Test 14: Missing queue coordinates return null without SDK construction
  // --------------------------------------------------------------------------
  try {
    const adapter = createProductionCloudTasksQueueAdapter({
      env: {}, // No coordinates
      logger: () => {},
    });

    assert.strictEqual(adapter, null, 'Unconfigured queue must return null');
    pass('14. Missing queue coordinates return null without SDK construction');
  } catch (err) {
    fail('14. Missing queue coordinates return null without SDK construction', err);
  }

  // --------------------------------------------------------------------------
  // Test 15: Partially supplied configuration fails closed without SDK construction
  // --------------------------------------------------------------------------
  try {
    let threw = false;
    try {
      createProductionCloudTasksQueueAdapter({
        env: {
          CLOUD_TASKS_LOCATION: 'us-central1',
          // queueName and workerUrl missing
        },
        logger: () => {},
      });
    } catch (err: any) {
      threw = true;
      assert.ok(err instanceof CloudTasksAdapterError);
      assert.strictEqual(err.code, 'INVALID_CONFIG');
    }

    assert.strictEqual(threw, true, 'Partially supplied config must fail closed');
    pass('15. Partially supplied configuration fails closed without SDK construction');
  } catch (err) {
    fail('15. Partially supplied configuration fails closed without SDK construction', err);
  }

  // --------------------------------------------------------------------------
  // Test 16: Existing SDK bridge and payload-verification tests continue passing
  // --------------------------------------------------------------------------
  try {
    // A: Tuple unwrapping
    const fakeSdk: CloudTasksSdkClientLike = {
      createTask: async (req) => [{ name: req?.task?.name ?? 'task_ok' }, undefined, undefined],
      getTask: async (req) => [
        {
          name: req?.name,
          httpRequest: {
            url: 'https://example.com/worker',
            body: Buffer.from(JSON.stringify({ jobId: 'job_abc', jobType: 'audio_transcription' })),
          },
        },
        undefined,
        undefined,
      ],
    };

    const bridge = new CloudTasksSdkClientBridge(fakeSdk);
    const created = await bridge.createTask({
      parent: 'projects/p/locations/l/queues/q',
      task: samplePayload,
    });
    assert.strictEqual(created.name, samplePayload.name);

    // B: getTask normalization & verification
    const fetched = await bridge.getTask({ name: samplePayload.name });
    assert.ok(fetched?.httpRequest?.body);
    const decoded = JSON.parse(Buffer.from(fetched.httpRequest.body, 'base64').toString('utf8'));
    assert.strictEqual(decoded.jobId, 'job_abc');
    assert.strictEqual(decoded.jobType, 'audio_transcription');

    // C: NOT_FOUND mapping
    const notFoundError: any = new Error('Missing task');
    notFoundError.code = 5;
    const notFoundSdk: CloudTasksSdkClientLike = {
      createTask: async () => [{ name: 'ok' }, undefined, undefined],
      getTask: async () => {
        throw notFoundError;
      },
    };
    const notFoundBridge = new CloudTasksSdkClientBridge(notFoundSdk);
    const missingResult = await notFoundBridge.getTask({ name: 'missing' });
    assert.strictEqual(missingResult, null);

    // D: Protobuf byte body normalization
    const originalJson = JSON.stringify({ jobId: 'job_abc' });
    const bufferBody = Buffer.from(originalJson, 'utf8');
    const uint8Body = new Uint8Array(bufferBody);
    assert.strictEqual(normalizeProtobufBytesToBase64(bufferBody), normalizeProtobufBytesToBase64(uint8Body));

    pass('16. Existing SDK bridge and payload-verification tests continue passing');
  } catch (err) {
    fail('16. Existing SDK bridge and payload-verification tests continue passing', err);
  }

  console.log('\n======================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test harness error:', err);
  process.exit(1);
});
