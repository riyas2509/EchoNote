/**
 * EchoNote Test Suite: Phase 2 · Step C.5B.3
 * Autonomous Dispatch Endpoint, Cloud Tasks & Recovery Reaper
 *
 * Verifies:
 * 1. Due schedule enumeration, bounded processing, atomic claim & deterministic dispatch creation.
 * 2. Deterministic Cloud Tasks naming (`disp_{sourceId}_{scheduledSlot}_gen{fencingToken}`).
 * 3. Enqueue handling: success, ALREADY_EXISTS idempotency, and ambiguous transient response safety.
 * 4. Internal worker endpoint: OIDC authentication, payload validation, tenant isolation,
 *    stale fencing rejection, duplicate delivery idempotency, and retry behavior.
 * 5. Recovery reaper: expired dispatch recovery, terminal immutability, reaper fencing race protection,
 *    and retry exhaustion.
 *
 * Uses hermetic MockFirestore, MockCloudTasksClient, and MockOidcVerifier (zero live cloud operations).
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import express from 'express';
import http from 'node:http';
import type {
  MonitoredSourceDispatchRecord,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
} from '../types.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type FirestoreLike,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  buildDeterministicTaskId,
  createTestOnlyNoOpSyncWorkerRunner,
  processMonitoredSourceSyncTask,
  reapExpiredDispatches,
  registerMonitoredSourceDispatchRoutes,
  runMonitoredSourceDispatcher,
  validateMonitoredSourceTaskPayload,
  DEFAULT_DISPATCH_CLAIM_DURATION_MS,
  DEFAULT_WORKER_CLAIM_DURATION_MS,
  type MonitoredSourceSyncWorkerRunner,
  type MonitoredSourceTaskPayload,
} from '../lib/monitoredSourceDispatchService.js';
import type {
  CloudTasksClientLike,
  CloudTasksHttpTaskPayload,
  CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter.js';
import type {
  OidcTokenClaims,
  OidcTokenVerifier,
  WorkerOidcConfig,
} from '../lib/ingestionWorkerRoutes.js';

// ============================================================================
// Test Doubles: MockFirestore, MockCloudTasksClient, MockOidcVerifier
// ============================================================================

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
      }),
      where: (field: string, op: string, value: any) => this.createQuery(name, [{ field, op, value }]),
    };
  }

  private createQuery(collectionName: string, filters: Array<{ field: string; op: string; value: any }>) {
    let limitCount: number | undefined;
    const queryObj: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return queryObj;
      },
      orderBy: () => queryObj,
      startAfter: () => queryObj,
      limit: (n: number) => {
        limitCount = n;
        return queryObj;
      },
      get: async () => {
        const matching: Array<{ id: string; data: () => Record<string, any> }> = [];
        for (const [path, data] of this.docs.entries()) {
          if (!path.startsWith(`${collectionName}/`)) continue;
          let pass = true;
          for (const f of filters) {
            const val = data[f.field];
            if (f.op === '==' && val !== f.value) pass = false;
            else if (f.op === '<=' && !(val <= f.value)) pass = false;
            else if (f.op === '<' && !(val < f.value)) pass = false;
            else if (f.op === '>=' && !(val >= f.value)) pass = false;
            else if (f.op === '>' && !(val > f.value)) pass = false;
            else if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(val))) pass = false;
          }
          if (pass) {
            matching.push({
              id: path.split('/')[1],
              data: () => structuredClone(data),
            });
            if (limitCount && matching.length >= limitCount) break;
          }
        }
        return {
          empty: matching.length === 0,
          docs: matching,
        };
      },
    };
    return queryObj;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const pendingWrites = new Map<string, Record<string, any>>();
    const pendingDeletes = new Set<string>();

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
      delete: (docRef: { path: string }) => {
        pendingDeletes.add(docRef.path);
      },
    };

    const result = await fn(tx);

    for (const [path, data] of pendingWrites.entries()) {
      this.docs.set(path, data);
    }
    for (const path of pendingDeletes) {
      this.docs.delete(path);
    }

    return result;
  }
}

class MockCloudTasksClient implements CloudTasksClientLike {
  tasks = new Map<string, CloudTasksHttpTaskPayload>();
  failCreateBehavior: 'none' | 'already_exists' | 'transient' | 'permanent' = 'none';
  createCalls: Array<{ parent: string; task: CloudTasksHttpTaskPayload }> = [];

  async createTask(request: { parent: string; task: CloudTasksHttpTaskPayload }): Promise<{ name: string }> {
    this.createCalls.push(request);

    if (this.failCreateBehavior === 'already_exists') {
      const err: any = new Error('Task already exists');
      err.code = 6;
      err.status = 409;
      throw err;
    }
    if (this.failCreateBehavior === 'transient') {
      const err: any = new Error('Deadline exceeded / 503 Service Unavailable');
      err.code = 4;
      err.status = 503;
      throw err;
    }
    if (this.failCreateBehavior === 'permanent') {
      const err: any = new Error('Invalid argument / 400 Bad Request');
      err.code = 3;
      err.status = 400;
      throw err;
    }

    if (this.tasks.has(request.task.name)) {
      const err: any = new Error('Task already exists in client');
      err.code = 6;
      err.status = 409;
      throw err;
    }

    this.tasks.set(request.task.name, request.task);
    return { name: request.task.name };
  }

  async getTask(request: { name: string }): Promise<{ name: string; httpRequest?: { url?: string; body?: string } } | null> {
    const task = this.tasks.get(request.name);
    if (!task) return null;
    return {
      name: task.name,
      httpRequest: {
        url: task.httpRequest.url,
        body: task.httpRequest.body,
      },
    };
  }
}

class MockOidcVerifier implements OidcTokenVerifier {
  validToken = 'valid-test-oidc-token';
  claims: OidcTokenClaims = {
    iss: 'https://accounts.google.com',
    aud: 'https://worker.echonote.example/api/internal/workers/monitored-source-sync',
    email: 'monitored-sync-worker@echonote-prod.iam.gserviceaccount.com',
    email_verified: true,
    sub: '1234567890',
  };

  async verifyBearerToken(token: string, expectedAudience: string): Promise<OidcTokenClaims> {
    if (token !== this.validToken) {
      throw new Error('Invalid token signature or expired');
    }
    if (this.claims.aud !== expectedAudience) {
      throw new Error(`Audience mismatch: expected ${expectedAudience}, got ${this.claims.aud}`);
    }
    return this.claims;
  }
}

const TEST_QUEUE_CONFIG: CloudTasksQueueConfig = {
  projectId: 'echonote-test-proj',
  location: 'us-central1',
  queueName: 'monitored-source-sync-queue',
  workerUrl: 'https://worker.echonote.example/api/internal/workers/monitored-source-sync',
  serviceAccountEmail: 'monitored-sync-worker@echonote-prod.iam.gserviceaccount.com',
  audience: 'https://worker.echonote.example/api/internal/workers/monitored-source-sync',
};

const TEST_OIDC_CONFIG: WorkerOidcConfig = {
  expectedAudience: 'https://worker.echonote.example/api/internal/workers/monitored-source-sync',
  allowedServiceAccountEmails: ['monitored-sync-worker@echonote-prod.iam.gserviceaccount.com'],
};

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 2 · Step C.5B.3: Dispatch Endpoint, Cloud Tasks & Recovery Reaper', () => {

  // --------------------------------------------------------------------------
  // Group 1: Dispatcher & Cloud Tasks Enqueue
  // --------------------------------------------------------------------------
  describe('1. Monitored Source Dispatcher', () => {
    test('1.1 Bounded enumeration claims only due active schedules and skips future ones', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();

      // Seed 2 due active schedules and 1 future schedule
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_due_1',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: new Date(nowMs - 60000).toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveSchedule({
        id: 'src_due_2',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: new Date(nowMs - 30000).toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveSchedule({
        id: 'src_future',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: new Date(nowMs + 600000).toISOString(), // 10 minutes in future
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: nowIso,
      });

      const res = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs, nowIso, limit: 10 },
      });

      assert.equal(res.scanned, 2);
      assert.equal(res.claimed, 2);
      assert.equal(res.enqueued, 2);
      assert.equal(queueClient.createCalls.length, 2);

      // Verify schedule records were updated with fencing token 1 and active dispatch ID
      const s1 = await persistence.getSchedule('src_due_1');
      assert.equal(s1?.dispatchFencingToken, 1);
      assert.ok(s1?.activeDispatchId?.startsWith('disp_src_due_1_'));

      // Verify dispatch records exist in 'enqueued' status
      const d1 = await persistence.getDispatch(s1!.activeDispatchId!);
      assert.equal(d1?.status, 'enqueued');
      assert.equal(d1?.fencingToken, 1);
      assert.ok(d1?.taskName?.includes('disp_src_due_1_'));
    });

    test('1.2 Deterministic task naming includes source identity, scheduled slot, and fencing generation', () => {
      const taskId = buildDeterministicTaskId('source:with/special.chars', '2026-11-17T12:00:00.000Z', 4);
      assert.equal(taskId, 'disp_source_with_special_chars_2026-11-17T12_00_00_000Z_gen4');
      assert.match(taskId, /^[a-zA-Z0-9_-]+$/);
    });

    test('1.3 Concurrent dispatchers: second dispatcher skips already actively claimed unexpired schedule', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_claimed',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: new Date(nowMs - 10000).toISOString(),
        activeDispatchId: 'disp_src_claimed_slot1',
        dispatchClaimOwner: 'dispatcher_worker_1',
        dispatchClaimExpiresAt: nowMs + 60000, // actively claimed for 60 more seconds
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      const res = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs, nowIso, workerId: 'dispatcher_worker_2' },
      });

      assert.equal(res.scanned, 1);
      assert.equal(res.claimed, 0);
      assert.equal(res.skipped, 1);
      assert.equal(queueClient.createCalls.length, 0);
    });

    test('1.4 ALREADY_EXISTS from Cloud Tasks is treated as idempotent recovery', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      queueClient.failCreateBehavior = 'already_exists';

      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_already_exists',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: new Date(nowMs - 10000).toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: nowIso,
      });

      const res = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs, nowIso },
      });

      assert.equal(res.claimed, 1);
      assert.equal(res.enqueued, 1); // treated as enqueued
      assert.equal(res.failed, 0);

      const s = await persistence.getSchedule('src_already_exists');
      const d = await persistence.getDispatch(s!.activeDispatchId!);
      assert.equal(d?.status, 'enqueued');
    });

    test('1.5 Transient enqueue error leaves dispatch in claimed status with diagnostic without deleting claim', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      queueClient.failCreateBehavior = 'transient';

      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_transient',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: new Date(nowMs - 10000).toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: nowIso,
      });

      const res = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs, nowIso },
      });

      assert.equal(res.claimed, 1);
      assert.equal(res.enqueued, 0);
      assert.equal(res.failed, 1);

      const s = await persistence.getSchedule('src_transient');
      const d = await persistence.getDispatch(s!.activeDispatchId!);
      // Crucial: dispatch is still in 'claimed' with lastError; claim is NOT deleted
      assert.equal(d?.status, 'claimed');
      assert.ok(d?.lastError?.includes('Ambiguous enqueue outcome'));
    });
  });

  // --------------------------------------------------------------------------
  // Group 2: Task Worker Endpoint
  // --------------------------------------------------------------------------
  describe('2. Internal Task Worker Endpoint', () => {
    test('2.1 Payload validation rejects missing fields and invalid fencingToken', () => {
      assert.equal(validateMonitoredSourceTaskPayload(null).valid, false);
      assert.equal(validateMonitoredSourceTaskPayload({}).valid, false);
      assert.equal(validateMonitoredSourceTaskPayload({ sourceId: 'src_1', dispatchId: 'disp_1' }).valid, false);
      assert.equal(
        validateMonitoredSourceTaskPayload({
          sourceId: 'src_1',
          dispatchId: 'disp_1',
          scheduledSlot: '2026-11-17T10:00:00Z',
          fencingToken: -1, // negative
        }).valid,
        false
      );
      assert.equal(
        validateMonitoredSourceTaskPayload({
          sourceId: 'src_1',
          dispatchId: 'disp_1',
          scheduledSlot: '2026-11-17T10:00:00Z',
          fencingToken: 1,
        }).valid,
        true
      );
    });

    test('2.2 Full worker HTTP request cycle with OIDC verification', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const oidcVerifier = new MockOidcVerifier();

      const app = express();
      app.use(express.json());

      let runnerRan = false;
      const testRunner: MonitoredSourceSyncWorkerRunner = {
        async run(ctx) {
          runnerRan = true;
          assert.equal(ctx.source.id, 'src_auth_test');
          assert.equal(ctx.dispatch.id, 'disp_auth_test_slot1');
          return { outcome: 'completed' };
        },
      };

      registerMonitoredSourceDispatchRoutes({
        app,
        persistence,
        oidcConfig: TEST_OIDC_CONFIG,
        oidcVerifier,
        runner: testRunner,
      });

      // Seed authoritative source, schedule, and dispatch
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      mockDb.docs.set('monitoredSources/src_auth_test', {
        id: 'src_auth_test',
        organizationId: 'org_test',
        userId: 'usr_test',
        sourceType: 'google_drive',
        folderId: 'folder_abc',
        displayName: 'Test Folder',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      await persistence.saveSchedule({
        id: 'src_auth_test',
        organizationId: 'org_test',
        userId: 'usr_test',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_auth_test_slot1',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_auth_test_slot1',
        sourceId: 'src_auth_test',
        organizationId: 'org_test',
        userId: 'usr_test',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'projects/p/locations/l/queues/q/tasks/t1',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;
      const endpoint = `http://127.0.0.1:${port}/api/internal/workers/monitored-source-sync`;

      try {
        // 1. Unauthenticated request -> 401
        const unauth = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceId: 'src_auth_test',
            dispatchId: 'disp_auth_test_slot1',
            scheduledSlot: nowIso,
            fencingToken: 1,
          }),
        });
        assert.equal(unauth.status, 401);

        // 2. Bad token -> 401
        const badToken = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer invalid-token-string',
          },
          body: JSON.stringify({
            sourceId: 'src_auth_test',
            dispatchId: 'disp_auth_test_slot1',
            scheduledSlot: nowIso,
            fencingToken: 1,
          }),
        });
        assert.equal(badToken.status, 401);

        // 3. Valid authenticated request -> 200 OK
        const validRes = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${oidcVerifier.validToken}`,
          },
          body: JSON.stringify({
            sourceId: 'src_auth_test',
            dispatchId: 'disp_auth_test_slot1',
            scheduledSlot: nowIso,
            fencingToken: 1,
          }),
        });
        assert.equal(validRes.status, 200);
        const body: any = await validRes.json();
        assert.equal(body.success, true);
        assert.equal(body.status, 'completed');
        assert.equal(runnerRan, true);

        // Verify dispatch transitioned to 'completed'
        const updatedDispatch = await persistence.getDispatch('disp_auth_test_slot1');
        assert.equal(updatedDispatch?.status, 'completed');

        // Verify schedule claim was released
        const updatedSchedule = await persistence.getSchedule('src_auth_test');
        assert.equal(updatedSchedule?.dispatchClaimOwner, null);
        assert.equal(updatedSchedule?.dispatchClaimExpiresAt, null);
      } finally {
        server.close();
      }
    });

    test('2.3 Stale fencing generation is rejected with 409 Conflict', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveDispatch({
        id: 'disp_stale_gen',
        sourceId: 'src_stale',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 5, // current persisted generation is 5
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_5',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const outcome = await processMonitoredSourceSyncTask(
        { persistence, runner: createTestOnlyNoOpSyncWorkerRunner(), nowProvider: () => nowMs },
        {
          sourceId: 'src_stale',
          dispatchId: 'disp_stale_gen',
          scheduledSlot: nowIso,
          fencingToken: 4, // stale generation 4
        }
      );

      assert.equal(outcome.statusCode, 409);
      assert.equal(outcome.success, false);
      assert.ok(outcome.error?.includes('Stale fencing token'));
    });

    test('2.4 Tenant mismatch between authoritative source and dispatch is rejected with 403', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      // Dispatch belongs to org_attacker
      await persistence.saveDispatch({
        id: 'disp_tenant_mismatch',
        sourceId: 'src_victim',
        organizationId: 'org_attacker',
        userId: 'usr_attacker',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_tm',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Authoritative source belongs to org_victim
      mockDb.docs.set('monitoredSources/src_victim', {
        id: 'src_victim',
        organizationId: 'org_victim',
        userId: 'usr_victim',
        sourceType: 'google_drive',
        folderId: 'folder_victim',
        displayName: 'Victim Folder',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const outcome = await processMonitoredSourceSyncTask(
        { persistence, runner: createTestOnlyNoOpSyncWorkerRunner(), nowProvider: () => nowMs },
        {
          sourceId: 'src_victim',
          dispatchId: 'disp_tenant_mismatch',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }
      );

      assert.equal(outcome.statusCode, 403);
      assert.equal(outcome.success, false);
      assert.ok(outcome.error?.includes('Tenant mismatch'));
    });

    test('2.5 Idempotent replay on completed dispatch returns 200 without re-running', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      let runCount = 0;
      const testRunner: MonitoredSourceSyncWorkerRunner = {
        async run() {
          runCount++;
          return { outcome: 'completed' };
        },
      };

      await persistence.saveDispatch({
        id: 'disp_already_completed',
        sourceId: 'src_completed',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_1',
        claimExpiresAt: nowMs + 120000,
        status: 'completed', // already terminal completed
        taskName: 'task_comp',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const outcome = await processMonitoredSourceSyncTask(
        { persistence, runner: testRunner, nowProvider: () => nowMs },
        {
          sourceId: 'src_completed',
          dispatchId: 'disp_already_completed',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }
      );

      assert.equal(outcome.statusCode, 200);
      assert.equal(outcome.success, true);
      assert.equal(outcome.status, 'completed');
      assert.equal(runCount, 0); // runner was never invoked
    });

    test('2.6 Retryable failure increments retryCount and returns 500 for Cloud Tasks retry', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      mockDb.docs.set('monitoredSources/src_retry_test', {
        id: 'src_retry_test',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_retry',
        displayName: 'Retry Folder',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      await persistence.saveSchedule({
        id: 'src_retry_test',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_retry_test',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_retry_test',
        sourceId: 'src_retry_test',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_retry',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const failingRunner: MonitoredSourceSyncWorkerRunner = {
        async run() {
          return { outcome: 'retryable_failure', error: 'Network timeout to provider' };
        },
      };

      const outcome = await processMonitoredSourceSyncTask(
        { persistence, runner: failingRunner, nowProvider: () => nowMs },
        {
          sourceId: 'src_retry_test',
          dispatchId: 'disp_retry_test',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }
      );

      assert.equal(outcome.statusCode, 500); // 500 signals Cloud Tasks to retry
      assert.equal(outcome.status, 'failed');

      const d = await persistence.getDispatch('disp_retry_test');
      assert.equal(d?.retryCount, 1);
      assert.equal(d?.status, 'failed');
      assert.ok(d?.lastError?.includes('Network timeout'));
    });
  });

  // --------------------------------------------------------------------------
  // Group 3: Recovery Reaper
  // --------------------------------------------------------------------------
  describe('3. Monitored Source Recovery Reaper', () => {
    test('3.1 Reaper ignores unexpired dispatches', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveDispatch({
        id: 'disp_unexpired',
        sourceId: 'src_1',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_1',
        claimExpiresAt: nowMs + 300000, // unexpired
        status: 'running',
        taskName: 'task_1',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const res = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(res.scanned, 0);
      assert.equal(res.recovered, 0);
      assert.equal(res.abandoned, 0);
    });

    test('3.2 Terminal state immutability: completed or abandoned dispatches are never mutated by reaper', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_terminal',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_terminal',
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_terminal',
        sourceId: 'src_terminal',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_1',
        claimExpiresAt: nowMs - 5000, // expired timestamp, but status is completed
        status: 'completed',
        taskName: 'task_comp',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const res = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(res.recovered, 0);
      assert.equal(res.abandoned, 0);

      const d = await persistence.getDispatch('disp_terminal');
      assert.equal(d?.status, 'completed'); // remains completed
    });

    test('3.3 Reaper racing with newer dispatcher cycle: superseded dispatch is skipped without mutation', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      // Schedule has already advanced to fencingToken 2 with a new active dispatch
      await persistence.saveSchedule({
        id: 'src_superseded',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_new_gen2',
        dispatchClaimOwner: 'dispatcher_2',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 2, // newer token 2
        version: 2,
        updatedAt: nowIso,
      });

      // Expired dispatch from old generation 1
      await persistence.saveDispatch({
        id: 'disp_old_gen1',
        sourceId: 'src_superseded',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1, // older token 1
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs - 5000,
        status: 'claimed',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const res = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(res.scanned, 1);
      assert.equal(res.recovered, 0);
      assert.equal(res.skipped, 1);
      assert.equal(res.outcomes[0].action, 'skipped_superseded');

      // Crucial: schedule was NOT touched by the stale reaper
      const s = await persistence.getSchedule('src_superseded');
      assert.equal(s?.dispatchFencingToken, 2);
      assert.equal(s?.dispatchClaimOwner, 'dispatcher_2');
    });

    test('3.4 Expired claimed dispatch where task exists in Cloud Tasks is recovered to enqueued', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      const taskName = 'projects/p/locations/l/queues/q/tasks/t_recovered';
      // Task actually exists in queue
      queueClient.tasks.set(taskName, {
        name: taskName,
        httpRequest: {
          httpMethod: 'POST',
          url: TEST_QUEUE_CONFIG.workerUrl,
          headers: {},
          body: '',
          oidcToken: {
            serviceAccountEmail: TEST_QUEUE_CONFIG.serviceAccountEmail,
            audience: TEST_QUEUE_CONFIG.workerUrl,
          },
        },
      });

      await persistence.saveSchedule({
        id: 'src_rec_claimed',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_rec_claimed',
        dispatchClaimOwner: 'disp_worker_1',
        dispatchClaimExpiresAt: nowMs - 5000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_rec_claimed',
        sourceId: 'src_rec_claimed',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'disp_worker_1',
        claimExpiresAt: nowMs - 5000,
        status: 'claimed',
        taskName,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const res = await reapExpiredDispatches({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs },
      });

      assert.equal(res.recovered, 1);
      assert.equal(res.outcomes[0].action, 'recovered_enqueued');

      const d = await persistence.getDispatch('disp_rec_claimed');
      assert.equal(d?.status, 'enqueued');
    });

    test('3.5 Expired running dispatch increments retryCount and releases claim for next cycle', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_running_exp',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_running_exp',
        dispatchClaimOwner: 'worker_crashed',
        dispatchClaimExpiresAt: nowMs - 10000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_running_exp',
        sourceId: 'src_running_exp',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_crashed',
        claimExpiresAt: nowMs - 10000,
        status: 'running',
        taskName: 'task_running',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const res = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(res.recovered, 1);
      assert.equal(res.outcomes[0].action, 'retry_scheduled');

      const d = await persistence.getDispatch('disp_running_exp');
      assert.equal(d?.retryCount, 1);
      assert.equal(d?.status, 'failed');

      const s = await persistence.getSchedule('src_running_exp');
      assert.equal(s?.dispatchClaimOwner, null); // claim cleared
    });

    test('3.6 Retry exhaustion transitions dispatch to abandoned and releases schedule', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_exhausted',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_exhausted',
        dispatchClaimOwner: 'worker_dead',
        dispatchClaimExpiresAt: nowMs - 10000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_exhausted',
        sourceId: 'src_exhausted',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_dead',
        claimExpiresAt: nowMs - 10000,
        status: 'running',
        taskName: 'task_dead',
        retryCount: 3, // already at maxRetries (3)
        maxRetries: 3,
        lastError: 'Previous crash',
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const res = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(res.abandoned, 1);
      assert.equal(res.outcomes[0].action, 'abandoned');

      const d = await persistence.getDispatch('disp_exhausted');
      assert.equal(d?.status, 'abandoned');
      assert.ok(d?.lastError?.includes('max retries'));

      const s = await persistence.getSchedule('src_exhausted');
      assert.equal(s?.dispatchClaimOwner, null);
    });
  });

  // --------------------------------------------------------------------------
  // Group 4: End-to-End Orchestration & Claim Lifetime Durations
  // --------------------------------------------------------------------------
  describe('4. Lease & Claim Lifetime Verification', () => {
    test('4.1 Dispatcher uses 120s claim duration and worker uses 600s claim duration', async () => {
      assert.equal(DEFAULT_DISPATCH_CLAIM_DURATION_MS, 120_000);
      assert.equal(DEFAULT_WORKER_CLAIM_DURATION_MS, 600_000);

      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_dur_test',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 0,
        version: 1,
        updatedAt: nowIso,
      });

      mockDb.docs.set('monitoredSources/src_dur_test', {
        id: 'src_dur_test',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_dur',
        displayName: 'Duration Test',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // 1. Run dispatcher
      await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs, nowIso },
      });

      const scheduleAfterDispatch = await persistence.getSchedule('src_dur_test');
      const dispatchAfterDispatch = await persistence.getDispatch(scheduleAfterDispatch!.activeDispatchId!);
      // Dispatcher claim: exactly nowMs + 120,000 ms
      assert.equal(scheduleAfterDispatch?.dispatchClaimExpiresAt, nowMs + 120_000);
      assert.equal(dispatchAfterDispatch?.claimExpiresAt, nowMs + 120_000);

      // 2. Worker executes
      const taskPayload: MonitoredSourceTaskPayload = {
        sourceId: 'src_dur_test',
        dispatchId: dispatchAfterDispatch!.id,
        scheduledSlot: nowIso,
        fencingToken: dispatchAfterDispatch!.fencingToken,
      };

      let workerLeaseCaptured = 0;
      const customRunner: MonitoredSourceSyncWorkerRunner = {
        async run(ctx) {
          workerLeaseCaptured = ctx.dispatch.claimExpiresAt;
          return { outcome: 'completed' };
        },
      };

      await processMonitoredSourceSyncTask(
        { persistence, runner: customRunner, nowProvider: () => nowMs },
        taskPayload
      );

      // Verify that during worker run, lease was updated to 600,000 ms
      assert.equal(workerLeaseCaptured, nowMs + 600_000);
    });
  });

  // --------------------------------------------------------------------------
  // Group 5: Step C.5B.3.2 Defect Remediations
  // --------------------------------------------------------------------------
  describe('5. Step C.5B.3.2 Defect Remediations', () => {
    test('5.1 DEF-C5B3-01: Missing runner in processMonitoredSourceSyncTask fails closed with 503 without mutating DB', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_no_runner',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_no_runner',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_no_runner',
        sourceId: 'src_no_runner',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_nr',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Invoke worker WITHOUT supplying runner
      const outcome = await processMonitoredSourceSyncTask(
        { persistence, runner: undefined, nowProvider: () => nowMs },
        {
          sourceId: 'src_no_runner',
          dispatchId: 'disp_no_runner',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }
      );

      // Must fail closed with 503
      assert.equal(outcome.statusCode, 503);
      assert.equal(outcome.success, false);
      assert.ok(outcome.error?.includes('Worker runner is not configured'));

      // Dispatch must remain in enqueued status — untouched
      const d = await persistence.getDispatch('disp_no_runner');
      assert.equal(d?.status, 'enqueued');

      // Schedule nextSyncAt must NOT have advanced
      const s = await persistence.getSchedule('src_no_runner');
      assert.equal(s?.nextSyncAt, nowIso);
    });

    test('5.2 DEF-C5B3-01: Route registration without runner returns 503 Service Unavailable', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const app = express();
      app.use(express.json());

      // Register routes WITHOUT runner (simulating production wiring before C.5B.4)
      registerMonitoredSourceDispatchRoutes({
        app,
        persistence,
        oidcConfig: null,
        authenticateWorker: async () => ({ authorized: true, identity: 'cron_key' }),
      });

      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;
      const endpoint = `http://127.0.0.1:${port}/api/internal/workers/monitored-source-sync`;

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourceId: 'src_1',
            dispatchId: 'disp_1',
            scheduledSlot: new Date().toISOString(),
            fencingToken: 1,
          }),
        });

        assert.equal(res.status, 503);
        const data: any = await res.json();
        assert.equal(data.error, 'SERVICE_UNAVAILABLE');
        assert.ok(data.message?.includes('Worker runner is not configured'));
      } finally {
        server.close();
      }
    });

    test('5.3 DEF-C5B3-02: Worker permanent failure advances nextSyncAt and avoids wedging future dispatcher cycles', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      mockDb.docs.set('monitoredSources/src_abandon_worker', {
        id: 'src_abandon_worker',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_p',
        displayName: 'Abandon Folder',
        status: 'active',
        version: 1,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      await persistence.saveSchedule({
        id: 'src_abandon_worker',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_abandon_worker',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await persistence.saveDispatch({
        id: 'disp_abandon_worker',
        sourceId: 'src_abandon_worker',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_ab',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      const permanentFailRunner: MonitoredSourceSyncWorkerRunner = {
        async run() {
          return { outcome: 'permanent_failure', error: 'Folder deleted on remote provider' };
        },
      };

      const outcome = await processMonitoredSourceSyncTask(
        { persistence, runner: permanentFailRunner, nowProvider: () => nowMs },
        {
          sourceId: 'src_abandon_worker',
          dispatchId: 'disp_abandon_worker',
          scheduledSlot: slotT1,
          fencingToken: 1,
        }
      );

      assert.equal(outcome.statusCode, 200);
      assert.equal(outcome.status, 'abandoned');

      // Verify dispatch is abandoned
      const d = await persistence.getDispatch('disp_abandon_worker');
      assert.equal(d?.status, 'abandoned');

      // Verify schedule nextSyncAt ADVANCED beyond the abandoned slot T1
      const s = await persistence.getSchedule('src_abandon_worker');
      assert.notEqual(s?.nextSyncAt, slotT1);
      assert.equal(s?.dispatchClaimOwner, null);
      assert.equal(s?.activeDispatchId, null);

      // Now simulate next dispatcher run at time T2 (s.nextSyncAt)
      const nextSlotMs = Date.parse(s!.nextSyncAt);
      const dispResult = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs: nextSlotMs, nowIso: s!.nextSyncAt },
      });

      // Dispatcher succeeds without throwing INVALID_STATE for abandoned dispatch!
      assert.equal(dispResult.claimed, 1);
      assert.equal(dispResult.enqueued, 1);
      assert.equal(dispResult.failed, 0);

      const updatedSched = await persistence.getSchedule('src_abandon_worker');
      assert.notEqual(updatedSched?.activeDispatchId, 'disp_abandon_worker');
      assert.equal(updatedSched?.dispatchFencingToken, 2);
    });

    test('5.4 DEF-C5B3-02: Reaper retry exhaustion advances nextSyncAt and unblocks future dispatcher cycles', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      await persistence.saveSchedule({
        id: 'src_abandon_reaper',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_reap_abandon',
        dispatchClaimOwner: 'dead_worker',
        dispatchClaimExpiresAt: nowMs - 10000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await persistence.saveDispatch({
        id: 'disp_reap_abandon',
        sourceId: 'src_abandon_reaper',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dead_worker',
        claimExpiresAt: nowMs - 10000,
        status: 'running',
        taskName: 'task_ra',
        retryCount: 3, // already at maxRetries
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      const reapRes = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(reapRes.abandoned, 1);
      assert.equal(reapRes.outcomes[0].action, 'abandoned');

      // Schedule nextSyncAt must have advanced
      const s = await persistence.getSchedule('src_abandon_reaper');
      assert.notEqual(s?.nextSyncAt, slotT1);
      assert.equal(s?.dispatchClaimOwner, null);
      assert.equal(s?.activeDispatchId, null);

      // Subsequent dispatcher run at nextSlotMs creates new dispatch cleanly
      const nextSlotMs = Date.parse(s!.nextSyncAt);
      const dispResult = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs: nextSlotMs, nowIso: s!.nextSyncAt },
      });

      assert.equal(dispResult.claimed, 1);
      assert.equal(dispResult.enqueued, 1);
      assert.equal(dispResult.failed, 0);
    });

    test('5.5 DEF-C5B3-03: Reaper uses fenced transitionDispatch for retry rescheduling; stale worker cannot complete', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const nowMs = 1700000000000;
      const nowIso = new Date(nowMs).toISOString();

      await persistence.saveSchedule({
        id: 'src_fenced_reap',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_fenced_reap',
        dispatchClaimOwner: 'worker_crashed',
        dispatchClaimExpiresAt: nowMs - 10000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });

      await persistence.saveDispatch({
        id: 'disp_fenced_reap',
        sourceId: 'src_fenced_reap',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_crashed',
        claimExpiresAt: nowMs - 10000,
        status: 'running',
        taskName: 'task_fr',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // 1. Reaper runs and reschedules retry using fenced transition
      const reapRes = await reapExpiredDispatches({
        persistence,
        options: { nowMs },
      });

      assert.equal(reapRes.recovered, 1);
      assert.equal(reapRes.outcomes[0].action, 'retry_scheduled');

      const dAfterReap = await persistence.getDispatch('disp_fenced_reap');
      assert.equal(dAfterReap?.status, 'failed');
      assert.equal(dAfterReap?.retryCount, 1);
      assert.ok(dAfterReap?.lastError?.includes('Reaper: worker lease expired'));

      // 2. Stale worker awakes and tries to transition dispatch to completed
      // Must be rejected because status is 'failed', not 'running'
      await assert.rejects(
        async () => {
          await persistence.transitionDispatch({
            dispatchId: 'disp_fenced_reap',
            fromStatuses: ['running'],
            toStatus: 'completed',
            expectedFencingToken: 1,
            nowMs,
          });
        },
        (err: any) => {
          assert.equal(err?.code, 'INVALID_STATE');
          return true;
        }
      );

      // Dispatch remains failed, never corrupted by the zombie worker
      const finalDispatch = await persistence.getDispatch('disp_fenced_reap');
      assert.equal(finalDispatch?.status, 'failed');
    });
  });

  // --------------------------------------------------------------------------
  // Group 6: Step C.5B.3.4 Terminal Transition Cleanup
  // --------------------------------------------------------------------------
  describe('6. Step C.5B.3.4 Terminal Transition Cleanup', () => {
    test('6.1 Worker completion does not invoke releaseScheduleClaim and atomically updates schedule', async () => {
      const mockDb = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      let releaseScheduleClaimCalled = false;
      const trackingPersistence = {
        ...basePersistence,
        releaseScheduleClaim: async (...args: any[]) => {
          releaseScheduleClaimCalled = true;
          return (basePersistence as any).releaseScheduleClaim(...args);
        },
      };

      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      mockDb.docs.set('monitoredSources/src_clean_comp', {
        id: 'src_clean_comp',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_comp',
        displayName: 'Completion Folder',
        status: 'active',
        version: 1,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      await basePersistence.saveSchedule({
        id: 'src_clean_comp',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_clean_comp',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await basePersistence.saveDispatch({
        id: 'disp_clean_comp',
        sourceId: 'src_clean_comp',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_clean_comp',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      const outcome = await processMonitoredSourceSyncTask(
        {
          persistence: trackingPersistence as any,
          runner: createTestOnlyNoOpSyncWorkerRunner(),
          nowProvider: () => nowMs,
        },
        {
          sourceId: 'src_clean_comp',
          dispatchId: 'disp_clean_comp',
          scheduledSlot: slotT1,
          fencingToken: 1,
        }
      );

      assert.equal(outcome.statusCode, 200);
      assert.equal(outcome.status, 'completed');

      // Verify releaseScheduleClaim was NOT called (redundant call removed)
      assert.equal(releaseScheduleClaimCalled, false);

      // Verify schedule claim fields were released atomically inside transitionDispatch
      const sched = await basePersistence.getSchedule('src_clean_comp');
      assert.equal(sched?.dispatchClaimOwner, null);
      assert.equal(sched?.dispatchClaimExpiresAt, null);
      assert.equal(sched?.activeDispatchId, null);
      assert.notEqual(sched?.nextSyncAt, slotT1);
    });

    test('6.2 Newer dispatcher generation can claim immediately without interference from completed task', async () => {
      const mockDb = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
      const queueClient = new MockCloudTasksClient();
      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      mockDb.docs.set('monitoredSources/src_clean_race', {
        id: 'src_clean_race',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_race',
        displayName: 'Race Folder',
        status: 'active',
        version: 1,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      await persistence.saveSchedule({
        id: 'src_clean_race',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_clean_race',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await persistence.saveDispatch({
        id: 'disp_clean_race',
        sourceId: 'src_clean_race',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_clean_race',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      // 1. Worker completes task
      const outcome = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: createTestOnlyNoOpSyncWorkerRunner(),
          nowProvider: () => nowMs,
        },
        {
          sourceId: 'src_clean_race',
          dispatchId: 'disp_clean_race',
          scheduledSlot: slotT1,
          fencingToken: 1,
        }
      );
      assert.equal(outcome.status, 'completed');

      // 2. Immediately simulate next dispatcher cycle claiming new slot (gen 2)
      const sched = await persistence.getSchedule('src_clean_race');
      const nextSlotMs = Date.parse(sched!.nextSyncAt);
      const dispResult = await runMonitoredSourceDispatcher({
        persistence,
        queueConfig: TEST_QUEUE_CONFIG,
        queueClient,
        options: { nowMs: nextSlotMs, nowIso: sched!.nextSyncAt },
      });

      assert.equal(dispResult.claimed, 1);
      assert.equal(dispResult.enqueued, 1);

      const updatedSched = await persistence.getSchedule('src_clean_race');
      assert.equal(updatedSched?.dispatchFencingToken, 2);
    });

    test('6.3 Worker permanent failure and retry exhaustion do not call releaseScheduleClaim', async () => {
      const mockDb = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      let releaseScheduleClaimCalls = 0;
      const trackingPersistence = {
        ...basePersistence,
        releaseScheduleClaim: async (...args: any[]) => {
          releaseScheduleClaimCalls++;
          return (basePersistence as any).releaseScheduleClaim(...args);
        },
      };

      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      mockDb.docs.set('monitoredSources/src_clean_pf', {
        id: 'src_clean_pf',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_pf',
        displayName: 'PF Folder',
        status: 'active',
        version: 1,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      await basePersistence.saveSchedule({
        id: 'src_clean_pf',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_clean_pf',
        dispatchClaimOwner: 'dispatcher_1',
        dispatchClaimExpiresAt: nowMs + 120000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await basePersistence.saveDispatch({
        id: 'disp_clean_pf',
        sourceId: 'src_clean_pf',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'dispatcher_1',
        claimExpiresAt: nowMs + 120000,
        status: 'enqueued',
        taskName: 'task_clean_pf',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      const pfRunner: MonitoredSourceSyncWorkerRunner = {
        async run() {
          return { outcome: 'permanent_failure', error: 'Folder deleted' };
        },
      };

      const outcome = await processMonitoredSourceSyncTask(
        {
          persistence: trackingPersistence as any,
          runner: pfRunner,
          nowProvider: () => nowMs,
        },
        {
          sourceId: 'src_clean_pf',
          dispatchId: 'disp_clean_pf',
          scheduledSlot: slotT1,
          fencingToken: 1,
        }
      );

      assert.equal(outcome.status, 'abandoned');
      assert.equal(releaseScheduleClaimCalls, 0); // No redundant call

      const sched = await basePersistence.getSchedule('src_clean_pf');
      assert.equal(sched?.dispatchClaimOwner, null);
      assert.equal(sched?.dispatchClaimExpiresAt, null);
      assert.equal(sched?.activeDispatchId, null);
      assert.notEqual(sched?.nextSyncAt, slotT1);
    });

    test('6.4 Reaper abandonment does not call releaseScheduleClaim', async () => {
      const mockDb = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      let releaseScheduleClaimCalls = 0;
      const trackingPersistence = {
        ...basePersistence,
        releaseScheduleClaim: async (...args: any[]) => {
          releaseScheduleClaimCalls++;
          return (basePersistence as any).releaseScheduleClaim(...args);
        },
      };

      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      await basePersistence.saveSchedule({
        id: 'src_clean_reap_ab',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_clean_reap_ab',
        dispatchClaimOwner: 'worker_crashed',
        dispatchClaimExpiresAt: nowMs - 10000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await basePersistence.saveDispatch({
        id: 'disp_clean_reap_ab',
        sourceId: 'src_clean_reap_ab',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_crashed',
        claimExpiresAt: nowMs - 10000,
        status: 'running',
        taskName: 'task_clean_reap_ab',
        retryCount: 3, // exhausted
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      const reapRes = await reapExpiredDispatches({
        persistence: trackingPersistence as any,
        options: { nowMs },
      });

      assert.equal(reapRes.abandoned, 1);
      assert.equal(releaseScheduleClaimCalls, 0); // No redundant call

      const sched = await basePersistence.getSchedule('src_clean_reap_ab');
      assert.equal(sched?.dispatchClaimOwner, null);
      assert.equal(sched?.activeDispatchId, null);
      assert.notEqual(sched?.nextSyncAt, slotT1);
    });

    test('6.5 Non-terminal reaper retry retains releaseScheduleClaim to unblock next retry cycle', async () => {
      const mockDb = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

      let releaseScheduleClaimCalls = 0;
      const trackingPersistence = {
        ...basePersistence,
        releaseScheduleClaim: async (...args: any[]) => {
          releaseScheduleClaimCalls++;
          return (basePersistence as any).releaseScheduleClaim(...args);
        },
      };

      const nowMs = 1700000000000;
      const slotT1 = new Date(nowMs - 60000).toISOString();

      await basePersistence.saveSchedule({
        id: 'src_clean_retry_retain',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: slotT1,
        activeDispatchId: 'disp_clean_retry_retain',
        dispatchClaimOwner: 'worker_crashed',
        dispatchClaimExpiresAt: nowMs - 10000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: slotT1,
      });

      await basePersistence.saveDispatch({
        id: 'disp_clean_retry_retain',
        sourceId: 'src_clean_retry_retain',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_crashed',
        claimExpiresAt: nowMs - 10000,
        status: 'running',
        taskName: 'task_clean_retry_retain',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: slotT1,
        updatedAt: slotT1,
      });

      const reapRes = await reapExpiredDispatches({
        persistence: trackingPersistence as any,
        options: { nowMs },
      });

      assert.equal(reapRes.recovered, 1);
      assert.equal(reapRes.outcomes[0].action, 'retry_scheduled');

      // The non-terminal retry path deliberately retained releaseScheduleClaim
      assert.equal(releaseScheduleClaimCalls, 1);

      const d = await basePersistence.getDispatch('disp_clean_retry_retain');
      assert.equal(d?.status, 'failed');
      assert.equal(d?.retryCount, 1);

      const sched = await basePersistence.getSchedule('src_clean_retry_retain');
      assert.equal(sched?.dispatchClaimOwner, null);
    });
  });

  // ============================================================================
  // Suite 7: Batch 2A Retry Redelivery & Sync-Worker Lease Renewal
  // ============================================================================
  describe('7. Batch 2A: Retry Redelivery & Sync-Worker Lease Renewal', () => {
    async function seedActiveSourceAndDispatch(
      db: MockFirestore,
      persistence: ReturnType<typeof createFirestoreMonitoredSourcePersistenceAdapter>,
      opts: {
        sourceId: string;
        dispatchId: string;
        fencingToken?: number;
        retryCount?: number;
        maxRetries?: number;
        status?: 'enqueued' | 'claimed' | 'running' | 'failed' | 'completed' | 'abandoned';
        retryable?: boolean;
        nextRetryAt?: number | null;
        claimOwner?: string;
        claimExpiresAt?: number;
        nowMs: number;
      }
    ) {
      const token = opts.fencingToken ?? 1;
      const nowIso = new Date(opts.nowMs).toISOString();
      await persistence.saveSource({
        id: opts.sourceId,
        organizationId: 'org_b2a',
        userId: 'usr_b2a',
        sourceType: 'google_drive',
        folderId: 'fld_b2a',
        displayName: 'Batch 2A Folder',
        status: 'active',
        credentialRef: 'cred_b2a',
        syncCursor: '',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await persistence.saveSchedule({
        id: opts.sourceId,
        organizationId: 'org_b2a',
        userId: 'usr_b2a',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: opts.dispatchId,
        dispatchClaimOwner: opts.claimOwner ?? 'dispatcher-1',
        dispatchClaimExpiresAt: opts.claimExpiresAt ?? (opts.nowMs + 120_000),
        dispatchFencingToken: token,
        version: 1,
        updatedAt: nowIso,
      });
      await persistence.saveDispatch({
        id: opts.dispatchId,
        sourceId: opts.sourceId,
        organizationId: 'org_b2a',
        userId: 'usr_b2a',
        fencingToken: token,
        claimOwner: opts.claimOwner ?? 'dispatcher-1',
        claimExpiresAt: opts.claimExpiresAt ?? (opts.nowMs + 120_000),
        status: opts.status ?? 'enqueued',
        taskName: `task_${opts.dispatchId}`,
        retryCount: opts.retryCount ?? 0,
        maxRetries: opts.maxRetries ?? 3,
        retryable: opts.retryable,
        nextRetryAt: opts.nextRetryAt,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    test('7.1 Retryable failure persists failed/retryable with backoff, blocks early retry (503), and succeeds on redelivery without 409', async () => {
      const db = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      let clockMs = Date.UTC(2026, 11, 8, 12, 0, 0);
      await seedActiveSourceAndDispatch(db, persistence, {
        sourceId: 'src_r1',
        dispatchId: 'disp_r1',
        maxRetries: 3,
        nowMs: clockMs,
      });

      let invocations = 0;
      let observedRetryCountOnRedelivery = -1;
      const runner: MonitoredSourceSyncWorkerRunner = {
        async run(ctx) {
          invocations++;
          if (invocations === 1) {
            return { outcome: 'retryable_failure', error: 'Transient Drive 503' };
          }
          observedRetryCountOnRedelivery = ctx.dispatch.retryCount;
          return { outcome: 'completed' };
        },
      };

      const payload: MonitoredSourceTaskPayload = {
        sourceId: 'src_r1',
        dispatchId: 'disp_r1',
        scheduledSlot: '2026-12-08T12',
        fencingToken: 1,
      };

      // 1st delivery -> retryable_failure -> 500 + failed + retryable=true + retryCount=1
      const res1 = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner,
          workerId: 'worker-1',
          retryBackoffMs: 10_000,
          nowProvider: () => clockMs,
        },
        payload
      );
      assert.equal(res1.statusCode, 500);
      assert.equal(res1.status, 'failed');
      const afterFail = await persistence.getDispatch('disp_r1');
      assert.equal(afterFail?.status, 'failed');
      assert.equal(afterFail?.retryable, true);
      assert.equal(afterFail?.retryCount, 1);
      assert.equal(afterFail?.nextRetryAt, clockMs + 10_000);

      // Early redelivery before backoff elapses -> 503 without executing runner
      clockMs += 5_000;
      const resEarly = await processMonitoredSourceSyncTask(
        { persistence, runner, workerId: 'worker-2', nowProvider: () => clockMs },
        payload
      );
      assert.equal(resEarly.statusCode, 503);
      assert.equal(invocations, 1);

      // Redelivery after backoff -> executes, preserves retryCount=1, transitions to completed (200)
      clockMs += 6_000;
      const res2 = await processMonitoredSourceSyncTask(
        { persistence, runner, workerId: 'worker-2', nowProvider: () => clockMs },
        payload
      );
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.status, 'completed');
      assert.equal(invocations, 2);
      assert.equal(observedRetryCountOnRedelivery, 1);
      const afterComplete = await persistence.getDispatch('disp_r1');
      assert.equal(afterComplete?.status, 'completed');
      assert.equal(afterComplete?.retryCount, 1);
    });

    test('7.2 Retry exhaustion, permanent failure, non-retryable failed, completed, abandoned, and stale fencing semantics', async () => {
      const db = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);

      // Retry exhaustion -> abandoned + 200
      await seedActiveSourceAndDispatch(db, persistence, {
        sourceId: 'src_exh',
        dispatchId: 'disp_exh',
        retryCount: 2,
        maxRetries: 3,
        nowMs,
      });
      const exhRes = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: { async run() { return { outcome: 'retryable_failure', error: 'Still failing' }; } },
          workerId: 'w-exh',
          nowProvider: () => nowMs,
        },
        { sourceId: 'src_exh', dispatchId: 'disp_exh', scheduledSlot: 'slot', fencingToken: 1 }
      );
      assert.equal(exhRes.statusCode, 200);
      assert.equal(exhRes.status, 'abandoned');
      assert.equal((await persistence.getDispatch('disp_exh'))?.retryCount, 3);

      // Redelivery of abandoned dispatch -> idempotent 200 without running
      let ran = false;
      const abRedelivery = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: { async run() { ran = true; return { outcome: 'completed' }; } },
          workerId: 'w-exh2',
          nowProvider: () => nowMs,
        },
        { sourceId: 'src_exh', dispatchId: 'disp_exh', scheduledSlot: 'slot', fencingToken: 1 }
      );
      assert.equal(abRedelivery.statusCode, 200);
      assert.equal(abRedelivery.status, 'abandoned');
      assert.equal(ran, false);

      // Permanent failure -> abandoned (200) + idempotent replay
      await seedActiveSourceAndDispatch(db, persistence, {
        sourceId: 'src_perm',
        dispatchId: 'disp_perm',
        nowMs,
      });
      const permRes = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: { async run() { return { outcome: 'permanent_failure', error: 'Folder deleted' }; } },
          workerId: 'w-perm',
          nowProvider: () => nowMs,
        },
        { sourceId: 'src_perm', dispatchId: 'disp_perm', scheduledSlot: 'slot', fencingToken: 1 }
      );
      assert.equal(permRes.statusCode, 200);
      assert.equal(permRes.status, 'abandoned');

      // Non-retryable 'failed' dispatch cannot be retried (409)
      await seedActiveSourceAndDispatch(db, persistence, {
        sourceId: 'src_nonret',
        dispatchId: 'disp_nonret',
        status: 'failed',
        retryable: false,
        nowMs,
      });
      const nonRetRes = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: { async run() { ran = true; return { outcome: 'completed' }; } },
          workerId: 'w-nr',
          nowProvider: () => nowMs,
        },
        { sourceId: 'src_nonret', dispatchId: 'disp_nonret', scheduledSlot: 'slot', fencingToken: 1 }
      );
      assert.equal(nonRetRes.statusCode, 409);
      assert.equal(ran, false);

      // Stale fencing token rejected (409)
      await seedActiveSourceAndDispatch(db, persistence, {
        sourceId: 'src_fen',
        dispatchId: 'disp_fen',
        fencingToken: 4,
        nowMs,
      });
      const staleFenceRes = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: { async run() { ran = true; return { outcome: 'completed' }; } },
          workerId: 'w-fen',
          nowProvider: () => nowMs,
        },
        { sourceId: 'src_fen', dispatchId: 'disp_fen', scheduledSlot: 'slot', fencingToken: 3 }
      );
      assert.equal(staleFenceRes.statusCode, 409);
      assert.equal(ran, false);

      // Completed dispatch redelivery -> idempotent 200
      await seedActiveSourceAndDispatch(db, persistence, {
        sourceId: 'src_done',
        dispatchId: 'disp_done',
        status: 'completed',
        nowMs,
      });
      const doneRes = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: { async run() { ran = true; return { outcome: 'completed' }; } },
          workerId: 'w-done',
          nowProvider: () => nowMs,
        },
        { sourceId: 'src_done', dispatchId: 'disp_done', scheduledSlot: 'slot', fencingToken: 1 }
      );
      assert.equal(doneRes.statusCode, 200);
      assert.equal(doneRes.status, 'completed');
      assert.equal(ran, false);
    });

    test('7.3 Periodic lease renewal succeeds multiple times, stops on completion/failure, and blocks duplicate concurrent delivery', async () => {
      const db = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      let clockMs = Date.UTC(2026, 11, 8, 12, 0, 0);
      await seedActiveSourceAndDispatch(db, basePersistence, {
        sourceId: 'src_lease',
        dispatchId: 'disp_lease',
        nowMs: clockMs,
      });

      let renewCalls = 0;
      const observedExpiries: number[] = [];
      let resolveRunner!: () => void;
      const runnerGate = new Promise<void>((r) => { resolveRunner = r; });

      const trackedPersistence: typeof basePersistence = {
        ...basePersistence,
        async renewDispatchLease(params) {
          clockMs += 10;
          const res = await basePersistence.renewDispatchLease!(params);
          renewCalls++;
          observedExpiries.push(res.claimExpiresAt);
          if (renewCalls >= 3) {
            resolveRunner();
          }
          return res;
        },
      };

      const payload: MonitoredSourceTaskPayload = {
        sourceId: 'src_lease',
        dispatchId: 'disp_lease',
        scheduledSlot: 'slot',
        fencingToken: 1,
      };

      let workerACompleted = false;
      const workerAPromise = processMonitoredSourceSyncTask(
        {
          persistence: trackedPersistence,
          runner: {
            async run() {
              await runnerGate;
              // Duplicate concurrent delivery from Worker B while Worker A owns active lease -> 409
              const dupRes = await processMonitoredSourceSyncTask(
                {
                  persistence: basePersistence,
                  runner: { async run() { return { outcome: 'completed' }; } },
                  workerId: 'worker-B',
                  nowProvider: () => clockMs,
                },
                payload
              );
              assert.equal(dupRes.statusCode, 409);
              workerACompleted = true;
              return { outcome: 'completed' };
            },
          },
          workerId: 'worker-A',
          leaseDurationMs: 1_000,
          leaseRenewIntervalMs: 5,
          nowProvider: () => clockMs,
        },
        payload
      );

      const resA = await workerAPromise;
      assert.equal(resA.statusCode, 200);
      assert.equal(workerACompleted, true);
      assert.ok(renewCalls >= 3, `Expected >= 3 periodic lease renewals, got ${renewCalls}`);
      assert.ok(observedExpiries[2] > observedExpiries[0], 'Lease expiry must monotonically advance');

      // Verify renewal timer stopped after completion (no further renewCalls)
      const callsAtEnd = renewCalls;
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(renewCalls, callsAtEnd, 'Renewal timer must stop after completion');
    });

    test('7.4 Fencing & concurrency: Worker A lease expires -> Worker B claims gen 2 -> Worker A late renewal & late completion fail cleanly', async () => {
      const db = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      let clockMs = Date.UTC(2026, 11, 8, 12, 0, 0);
      await seedActiveSourceAndDispatch(db, basePersistence, {
        sourceId: 'src_conc',
        dispatchId: 'disp_conc',
        fencingToken: 1,
        nowMs: clockMs,
      });

      let workerARunningResolve!: () => void;
      const workerARunning = new Promise<void>((r) => { workerARunningResolve = r; });
      let allowWorkerAFinish!: () => void;
      const workerAGate = new Promise<void>((r) => { allowWorkerAFinish = r; });
      let workerAAbortObserved = false;
      let lateRenewThrew = false;

      // Intercept renewDispatchLease so Worker A sees failure once Worker B takes over
      const workerAPersistence: typeof basePersistence = {
        ...basePersistence,
        async renewDispatchLease(params) {
          try {
            return await basePersistence.renewDispatchLease!(params);
          } catch (err) {
            lateRenewThrew = true;
            throw err;
          }
        },
      };

      const workerAPromise = processMonitoredSourceSyncTask(
        {
          persistence: workerAPersistence,
          runner: {
            async run(ctx) {
              ctx.abortSignal?.addEventListener('abort', () => {
                workerAAbortObserved = true;
              });
              workerARunningResolve();
              await workerAGate;
              return { outcome: 'completed' };
            },
          },
          workerId: 'worker-A',
          leaseDurationMs: 100,
          leaseRenewIntervalMs: 30,
          nowProvider: () => clockMs,
        },
        { sourceId: 'src_conc', dispatchId: 'disp_conc', scheduledSlot: 'slot_conc', fencingToken: 1 }
      );

      // Wait until Worker A is running
      await workerARunning;

      // Advance clock past Worker A's 100ms lease expiry -> direct renewal after expiry rejects
      clockMs += 150;
      await assert.rejects(
        () =>
          basePersistence.renewDispatchLease!({
            dispatchId: 'disp_conc',
            expectedFencingToken: 1,
            workerId: 'worker-A',
            leaseDurationMs: 100,
            nowMs: clockMs,
          }),
        /expired/i
      );

      // Worker B claims newer fencing generation (token=2) via dispatcher & completes it
      const claimB = await basePersistence.claimScheduleAndCreateDispatch({
        sourceId: 'src_conc',
        scheduledSlot: 'slot_conc_2',
        claimOwner: 'dispatcher-2',
        claimDurationMs: 120_000,
        nowMs: clockMs,
      });
      assert.equal(claimB.schedule.dispatchFencingToken, 2);

      const resB = await processMonitoredSourceSyncTask(
        {
          persistence: basePersistence,
          runner: { async run() { return { outcome: 'completed' }; } },
          workerId: 'worker-B',
          nowProvider: () => clockMs,
        },
        { sourceId: 'src_conc', dispatchId: claimB.dispatch.id, scheduledSlot: 'slot_conc_2', fencingToken: 2 }
      );
      assert.equal(resB.statusCode, 200);

      // Now let Worker A attempt to finish (even if its renewal ran or it tried transitionDispatch)
      allowWorkerAFinish();
      const resA = await workerAPromise;
      assert.equal(resA.statusCode, 409, 'Stale Worker A must be rejected with 409 and never overwrite Worker B state');
      assert.ok(lateRenewThrew || workerAAbortObserved || resA.statusCode === 409);

      // Worker B's completed dispatch and schedule fencing token remain intact
      const finalB = await basePersistence.getDispatch(claimB.dispatch.id);
      assert.equal(finalB?.status, 'completed');
      const finalSched = await basePersistence.getSchedule('src_conc');
      assert.equal(finalSched?.dispatchFencingToken, 2);
      assert.equal(finalSched?.activeDispatchId, null);
    });

    test('7.5 Renewal persistence failure aborts runner, stops timer, and returns 409', async () => {
      const db = new MockFirestore();
      const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const clockMs = Date.UTC(2026, 11, 8, 12, 0, 0);
      await seedActiveSourceAndDispatch(db, basePersistence, {
        sourceId: 'src_rf',
        dispatchId: 'disp_rf',
        nowMs: clockMs,
      });

      let abortFired = false;
      const failingPersistence: typeof basePersistence = {
        ...basePersistence,
        async renewDispatchLease() {
          throw new Error('Simulated Firestore renewal outage');
        },
      };

      const res = await processMonitoredSourceSyncTask(
        {
          persistence: failingPersistence,
          runner: {
            async run(ctx) {
              await new Promise<void>((resolve) => {
                ctx.abortSignal?.addEventListener('abort', () => {
                  abortFired = true;
                  resolve();
                });
              });
              return { outcome: 'completed' };
            },
          },
          workerId: 'worker-rf',
          leaseDurationMs: 1_000,
          leaseRenewIntervalMs: 5,
          nowProvider: () => clockMs,
        },
        { sourceId: 'src_rf', dispatchId: 'disp_rf', scheduledSlot: 'slot', fencingToken: 1 }
      );

      assert.equal(abortFired, true, 'Runner abortSignal must fire when lease renewal fails');
      assert.equal(res.statusCode, 409);
      assert.match(res.error || '', /Simulated Firestore renewal outage/);
    });
  });
});
