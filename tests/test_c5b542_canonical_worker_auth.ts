/**
 * Phase 2, Step C.5B.5.4.2 & C.5B.5.4.2.1 Regression Test Suite:
 * Unauthorized Worker Zero-Side-Effect Regression Verification
 *
 * Verifies:
 * 1. Complete retirement of POST /api/workers/monitored-source-import (returns 404 / not registered).
 * 2. Deterministic dependency instrumentation tracking:
 *    - Firestore collection/query reads
 *    - Firestore document reads
 *    - Firestore document writes & deletes
 *    - Firestore transactions
 *    - Cloud Tasks createTask calls
 *    - Sync runner invocations
 *    - Dispatcher invocations
 *    - Reaper invocations
 * 3. Strict verification that rejected requests across ALL THREE monitored-source worker endpoints:
 *    - POST /api/internal/workers/monitored-source-sync
 *    - POST /api/internal/workers/monitored-source-dispatch
 *    - POST /api/internal/workers/monitored-source-reap
 *    return HTTP 401 Unauthorized AND cause strictly ZERO downstream side effects:
 *    - 0 Firestore reads
 *    - 0 Firestore writes
 *    - 0 Firestore transactions
 *    - 0 Cloud Tasks calls
 *    - 0 runner invocations
 *    - 0 dispatcher invocations
 *    - 0 reaper invocations
 * 4. Positive controls confirming valid requests execute successfully and increment counters as expected.
 * 5. Authoritative actor derivation in monitoredSourceConsumer.ts ignoring caller-supplied overrides.
 * 6. Production server.ts static wiring invariants.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express, { type Express, type Request, type Response } from 'express';
import {
  authenticateInternalWorker,
  type InternalWorkerAuthOptions,
} from '../lib/adminWorkerRoutes.js';
import {
  registerMonitoredSourceDispatchRoutes,
  type RegisterMonitoredSourceDispatchRoutesDeps,
  type MonitoredSourceSyncWorkerRunner,
} from '../lib/monitoredSourceDispatchService.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type FirestoreLike,
  type MonitoredSourceOutboxPersistenceAdapter,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  registerMonitoredSourceInternalWorkerRoutes,
  importDiscoveredAudioRecord,
  consumeSourceDiscoveries,
} from '../lib/monitoredSourceConsumer.js';
import type {
  CloudTasksClientLike,
  CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter.js';
import type {
  MonitoredSourceRecord,
  MonitoredSourceDiscoveryRecord,
} from '../types.js';

// ============================================================================
// 1. Instrumentation Types and Test Doubles
// ============================================================================

export interface FirestoreOperationCounters {
  queryReads: number;
  docReads: number;
  docWrites: number;
  docDeletes: number;
  transactions: number;
  totalReads: number;
  totalWrites: number;
}

export class InstrumentedMockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();
  queryReadCount = 0;
  docReadCount = 0;
  docWriteCount = 0;
  docDeleteCount = 0;
  transactionCount = 0;

  getSnapshot(): FirestoreOperationCounters {
    return {
      queryReads: this.queryReadCount,
      docReads: this.docReadCount,
      docWrites: this.docWriteCount,
      docDeletes: this.docDeleteCount,
      transactions: this.transactionCount,
      totalReads: this.queryReadCount + this.docReadCount,
      totalWrites: this.docWriteCount + this.docDeleteCount,
    };
  }

  resetCounters(): void {
    this.queryReadCount = 0;
    this.docReadCount = 0;
    this.docWriteCount = 0;
    this.docDeleteCount = 0;
    this.transactionCount = 0;
  }

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          id,
          path,
          get: async () => {
            this.docReadCount++;
            const data = this.docs.get(path);
            return {
              id,
              exists: Boolean(data),
              data: () => (data ? structuredClone(data) : undefined),
            };
          },
          set: async (data: Record<string, any>, options?: { merge?: boolean }) => {
            this.docWriteCount++;
            if (options?.merge) {
              const existing = this.docs.get(path) ?? {};
              this.docs.set(path, structuredClone({ ...existing, ...data }));
            } else {
              this.docs.set(path, structuredClone(data));
            }
          },
          delete: async () => {
            this.docDeleteCount++;
            this.docs.delete(path);
          },
        };
      },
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
        this.queryReadCount++;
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
    this.transactionCount++;
    const pendingWrites = new Map<string, Record<string, any>>();
    const pendingDeletes = new Set<string>();

    const tx = {
      get: async (docRef: { path: string }) => {
        this.docReadCount++;
        const data = this.docs.get(docRef.path);
        return {
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: (docRef: { path: string }, data: Record<string, any>) => {
        this.docWriteCount++;
        pendingWrites.set(docRef.path, structuredClone(data));
      },
      delete: (docRef: { path: string }) => {
        this.docDeleteCount++;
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

export class InstrumentedMockCloudTasksClient implements CloudTasksClientLike {
  createTaskCalls: Array<{ parent: string; task: any }> = [];

  get createCallCount(): number {
    return this.createTaskCalls.length;
  }

  async createTask(request: { parent: string; task: any }): Promise<{ name: string }> {
    this.createTaskCalls.push(request);
    return { name: `projects/test/tasks/task-${this.createTaskCalls.length}` };
  }

  resetCounters(): void {
    this.createTaskCalls = [];
  }
}

export class InstrumentedMockSyncRunner implements MonitoredSourceSyncWorkerRunner {
  runCalls: Array<any> = [];

  get callCount(): number {
    return this.runCalls.length;
  }

  async run(ctx: any) {
    this.runCalls.push(ctx);
    return {
      outcome: 'completed' as const,
    };
  }

  resetCounters(): void {
    this.runCalls = [];
  }
}

export class PersistenceSpy {
  listActiveSchedulesDueCalls = 0;
  listDueSchedulesCalls = 0;
  claimScheduleForDispatchCalls = 0;
  listExpiredDispatchesCalls = 0;
  listExpiredRunningDispatchesCalls = 0;
  listExpiredClaimedDispatchesCalls = 0;
  getSourceCalls = 0;
  getScheduleCalls = 0;
  getDispatchCalls = 0;
  saveDispatchCalls = 0;
  transitionDispatchCalls = 0;
  totalCalls = 0;

  get totalReadCalls(): number {
    return (
      this.listActiveSchedulesDueCalls +
      this.listDueSchedulesCalls +
      this.listExpiredDispatchesCalls +
      this.listExpiredRunningDispatchesCalls +
      this.listExpiredClaimedDispatchesCalls +
      this.getSourceCalls +
      this.getScheduleCalls +
      this.getDispatchCalls
    );
  }

  get totalWriteCalls(): number {
    return (
      this.claimScheduleForDispatchCalls +
      this.saveDispatchCalls +
      this.transitionDispatchCalls
    );
  }

  reset(): void {
    this.listActiveSchedulesDueCalls = 0;
    this.listDueSchedulesCalls = 0;
    this.claimScheduleForDispatchCalls = 0;
    this.listExpiredDispatchesCalls = 0;
    this.listExpiredRunningDispatchesCalls = 0;
    this.listExpiredClaimedDispatchesCalls = 0;
    this.getSourceCalls = 0;
    this.getScheduleCalls = 0;
    this.getDispatchCalls = 0;
    this.saveDispatchCalls = 0;
    this.transitionDispatchCalls = 0;
    this.totalCalls = 0;
  }
}

export function createInstrumentedPersistence(
  base: MonitoredSourceOutboxPersistenceAdapter,
  spy: PersistenceSpy
): MonitoredSourceOutboxPersistenceAdapter {
  return new Proxy(base, {
    get(target, prop, receiver) {
      const orig = Reflect.get(target, prop, receiver);
      if (typeof orig !== 'function') return orig;
      return function (...args: any[]) {
        spy.totalCalls++;
        if (prop === 'listActiveSchedulesDue' || prop === 'listDueSchedules') {
          spy.listActiveSchedulesDueCalls++;
          spy.listDueSchedulesCalls++;
        }
        else if (prop === 'claimScheduleForDispatch') spy.claimScheduleForDispatchCalls++;
        else if (prop === 'listExpiredDispatches') {
          spy.listExpiredDispatchesCalls++;
        }
        else if (prop === 'listExpiredRunningDispatches') spy.listExpiredRunningDispatchesCalls++;
        else if (prop === 'listExpiredClaimedDispatches') spy.listExpiredClaimedDispatchesCalls++;
        else if (prop === 'getSource') spy.getSourceCalls++;
        else if (prop === 'getSchedule') spy.getScheduleCalls++;
        else if (prop === 'getDispatch') spy.getDispatchCalls++;
        else if (prop === 'saveDispatch') spy.saveDispatchCalls++;
        else if (prop === 'transitionDispatch') spy.transitionDispatchCalls++;
        return orig.apply(target, args);
      };
    },
  });
}

export interface DownstreamStateSnapshot {
  firestore: FirestoreOperationCounters;
  cloudTasksCalls: number;
  runnerCalls: number;
  dispatcherCalls: number;
  reaperCalls: number;
  persistenceReads: number;
  persistenceWrites: number;
}

const TEST_CRON_SECRET = 'cron-secret-c5b542-test-value-12345';
const TEST_WORKER_SECRET = 'worker-secret-c5b542-test-value-67890';
const TEST_OIDC_AUDIENCE = 'https://echo-worker-test.a.run.app';
const TEST_OIDC_SERVICE_ACCOUNT = 'monitored-worker@test-project.iam.gserviceaccount.com';

function createMockOidcClient(expectedSubjectEmail: string = TEST_OIDC_SERVICE_ACCOUNT) {
  return {
    async verifyIdToken(params: { idToken: string; audience?: string | string[] }) {
      if (params.idToken === 'valid-oidc-token') {
        const allowedAud = Array.isArray(params.audience) ? params.audience : [params.audience];
        if (!allowedAud.includes(TEST_OIDC_AUDIENCE)) {
          throw new Error(`Audience mismatch: expected ${TEST_OIDC_AUDIENCE}`);
        }
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: TEST_OIDC_AUDIENCE,
            sub: 'google-sub-12345',
            email: expectedSubjectEmail,
            email_verified: true,
            nbf: Math.floor(Date.now() / 1000) - 60,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        };
      }
      if (params.idToken === 'unverified-email-oidc-token') {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: TEST_OIDC_AUDIENCE,
            sub: 'google-sub-unverified',
            email: expectedSubjectEmail,
            email_verified: false,
            nbf: Math.floor(Date.now() / 1000) - 60,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        };
      }
      if (params.idToken === 'wrong-sa-oidc-token') {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: TEST_OIDC_AUDIENCE,
            sub: 'google-sub-unauthorized',
            email: 'attacker@evil-domain.com',
            email_verified: true,
            nbf: Math.floor(Date.now() / 1000) - 60,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        };
      }
      if (params.idToken === 'future-nbf-oidc-token') {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: TEST_OIDC_AUDIENCE,
            sub: 'google-sub-future',
            email: expectedSubjectEmail,
            email_verified: true,
            nbf: Math.floor(Date.now() / 1000) + 10000,
            exp: Math.floor(Date.now() / 1000) + 20000,
          }),
        };
      }
      if (params.idToken === 'wrong-aud-oidc-token') {
        throw new Error('Wrong recipient, payload audience != requiredAudience');
      }
      throw new Error('Invalid OIDC token signature or format');
    },
  };
}

// ============================================================================
// 2. Main Test Suite
// ============================================================================

describe('Phase 2, Step C.5B.5.4.2 & C.5B.5.4.2.1: Canonical Worker Auth & Zero Side Effect Verification', () => {

  describe('Part 1: Complete Retirement of POST /api/workers/monitored-source-import', () => {
    it('registerMonitoredSourceInternalWorkerRoutes does not register any route on the express app', () => {
      const registeredRoutes: string[] = [];
      const mockApp: any = {
        post: (route: string) => registeredRoutes.push(`POST ${route}`),
        get: (route: string) => registeredRoutes.push(`GET ${route}`),
        use: () => { },
      };

      registerMonitoredSourceInternalWorkerRoutes({
        app: mockApp,
        oidcConfig: {
          expectedAudience: TEST_OIDC_AUDIENCE,
          allowedServiceAccountEmails: [TEST_OIDC_SERVICE_ACCOUNT],
        },
      });

      assert.strictEqual(registeredRoutes.length, 0, 'No routes should be registered by retired helper');
      assert.strictEqual(
        registeredRoutes.includes('POST /api/workers/monitored-source-import'),
        false,
        'Retired endpoint must not be mounted'
      );
    });

    it('Express test server returns 404 for POST /api/workers/monitored-source-import', async () => {
      const app = express();
      app.use(express.json());

      const db = new InstrumentedMockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      registerMonitoredSourceDispatchRoutes({
        app,
        persistence,
        authenticateWorker: async (req) => authenticateInternalWorker(req, {
          cronSecret: TEST_CRON_SECRET,
          workerSecret: TEST_WORKER_SECRET,
        }),
      });

      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;

      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/workers/monitored-source-import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            actor: { uid: 'spoofed_user', orgId: 'spoofed_org' },
            sourceId: 'src_test',
            audioBase64: 'dGVzdA==',
          }),
        });
        assert.strictEqual(res.status, 404, 'Retired endpoint must return 404 Not Found');
      } finally {
        server.close();
      }
    });
  });

  describe('Part 2: POST /api/internal/workers/monitored-source-sync Zero-Side-Effect & Auth Verification', () => {
    let app: Express;
    let server: http.Server;
    let baseUrl: string;
    let db: InstrumentedMockFirestore;
    let rawPersistence: MonitoredSourceOutboxPersistenceAdapter;
    let persistence: MonitoredSourceOutboxPersistenceAdapter;
    let persistenceSpy: PersistenceSpy;
    let mockRunner: InstrumentedMockSyncRunner;
    let mockQueueClient: InstrumentedMockCloudTasksClient;

    const mockQueueConfig: CloudTasksQueueConfig = {
      projectId: 'test-proj',
      location: 'us-central1',
      queueName: 'sync-queue',
      workerUrl: 'https://test-worker.url/api/internal/workers/monitored-source-sync',
      serviceAccountEmail: 'worker@test-proj.iam.gserviceaccount.com',
    };

    function captureBaseline(): DownstreamStateSnapshot {
      return {
        firestore: db.getSnapshot(),
        cloudTasksCalls: mockQueueClient.createCallCount,
        runnerCalls: mockRunner.callCount,
        dispatcherCalls: persistenceSpy.listActiveSchedulesDueCalls,
        reaperCalls: persistenceSpy.listExpiredDispatchesCalls,
        persistenceReads: persistenceSpy.totalReadCalls,
        persistenceWrites: persistenceSpy.totalWriteCalls,
      };
    }

    function assertZeroDownstreamSideEffects(
      baseline: DownstreamStateSnapshot,
      context: string
    ): void {
      const current = captureBaseline();

      assert.strictEqual(
        current.firestore.totalReads,
        baseline.firestore.totalReads,
        `[${context}] Zero Firestore reads expected. (Baseline: ${baseline.firestore.totalReads}, Current: ${current.firestore.totalReads})`
      );
      assert.strictEqual(
        current.firestore.totalWrites,
        baseline.firestore.totalWrites,
        `[${context}] Zero Firestore writes expected. (Baseline: ${baseline.firestore.totalWrites}, Current: ${current.firestore.totalWrites})`
      );
      assert.strictEqual(
        current.firestore.transactions,
        baseline.firestore.transactions,
        `[${context}] Zero Firestore transactions expected. (Baseline: ${baseline.firestore.transactions}, Current: ${current.firestore.transactions})`
      );
      assert.strictEqual(
        current.cloudTasksCalls,
        baseline.cloudTasksCalls,
        `[${context}] Zero Cloud Tasks createTask calls expected. (Baseline: ${baseline.cloudTasksCalls}, Current: ${current.cloudTasksCalls})`
      );
      assert.strictEqual(
        current.runnerCalls,
        baseline.runnerCalls,
        `[${context}] Zero runner invocations expected. (Baseline: ${baseline.runnerCalls}, Current: ${current.runnerCalls})`
      );
      assert.strictEqual(
        current.dispatcherCalls,
        baseline.dispatcherCalls,
        `[${context}] Zero dispatcher invocations expected. (Baseline: ${baseline.dispatcherCalls}, Current: ${current.dispatcherCalls})`
      );
      assert.strictEqual(
        current.reaperCalls,
        baseline.reaperCalls,
        `[${context}] Zero reaper invocations expected. (Baseline: ${baseline.reaperCalls}, Current: ${current.reaperCalls})`
      );
      assert.strictEqual(
        current.persistenceReads,
        baseline.persistenceReads,
        `[${context}] Zero persistence read calls expected. (Baseline: ${baseline.persistenceReads}, Current: ${current.persistenceReads})`
      );
      assert.strictEqual(
        current.persistenceWrites,
        baseline.persistenceWrites,
        `[${context}] Zero persistence write calls expected. (Baseline: ${baseline.persistenceWrites}, Current: ${current.persistenceWrites})`
      );
    }

    beforeEach(async () => {
      db = new InstrumentedMockFirestore();
      rawPersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      persistenceSpy = new PersistenceSpy();
      persistence = createInstrumentedPersistence(rawPersistence, persistenceSpy);

      mockRunner = new InstrumentedMockSyncRunner();
      mockQueueClient = new InstrumentedMockCloudTasksClient();

      app = express();
      app.use(express.json());

      const authOptions: InternalWorkerAuthOptions = {
        cronSecret: TEST_CRON_SECRET,
        workerSecret: TEST_WORKER_SECRET,
        schedulerAudience: TEST_OIDC_AUDIENCE,
        schedulerServiceAccount: TEST_OIDC_SERVICE_ACCOUNT,
        oidcClient: createMockOidcClient(),
      };

      registerMonitoredSourceDispatchRoutes({
        app,
        persistence,
        runner: mockRunner,
        queueConfig: mockQueueConfig,
        queueClient: mockQueueClient as any,
        authenticateWorker: async (req) => authenticateInternalWorker(req, authOptions),
      });

      server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterEach(async () => {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    const syncPayload = {
      sourceId: 'src_sync_target',
      dispatchId: 'disp_sync_target',
      scheduledSlot: new Date().toISOString(),
      fencingToken: 1,
    };

    it('rejects missing credentials with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'UNAUTHORIZED');
      assertZeroDownstreamSideEffects(baseline, 'missing credentials');
    });

    it('rejects incorrect x-cron-key with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-key': 'invalid-cron-input',
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'incorrect x-cron-key');
    });

    it('rejects incorrect worker secret Bearer token with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const h = ['Bearer', 'wrong'].join(' ');
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: h,
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'incorrect worker secret');
    });

    it('rejects Firebase user ID token (platform_admin) with HTTP 401 and zero downstream side effects', async () => {
      const fakeAdminToken = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL3NlY3Vyc2V0b2tlbi5nb29nbGUuY29tL3Byb2plY3QiLCJzdWIiOiJhZG1pbjEyMyIsInJvbGUiOiJwbGF0Zm9ybV9hZG1pbiJ9.sig';
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${fakeAdminToken}`,
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'platform_admin Firebase user ID token');
    });

    it('rejects Firebase user ID token (non-admin) with HTTP 401 and zero downstream side effects', async () => {
      const fakeUserToken = [
        Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify({ iss: 'https://securetoken.google.com/project', sub: 'user456' })).toString('base64url'),
        'sig',
      ].join('.');
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${fakeUserToken}`,
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'non-admin Firebase user ID token');
    });

    it('rejects OIDC token with unauthorized service account with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer wrong-sa-oidc-token',
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'unauthorized OIDC service account');
    });

    it('rejects OIDC token with unverified email with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer unverified-email-oidc-token',
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'unverified email OIDC token');
    });

    it('rejects OIDC token with future nbf with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer future-nbf-oidc-token',
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'future nbf OIDC token');
    });

    it('rejects OIDC token with audience mismatch with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer wrong-aud-oidc-token',
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'audience mismatch OIDC token');
    });

    it('rejects malformed Bearer token with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer not-a-valid-token-format',
        },
        body: JSON.stringify(syncPayload),
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'malformed Bearer token');
    });

    // Positive controls: Valid credentials execute handlers and increment counters
    it('[POSITIVE CONTROL] accepts valid x-cron-key, executes runner, and records downstream operations', async () => {
      const nowIso = new Date().toISOString();
      await rawPersistence.saveSource({
        id: 'src_sync_1',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_1',
        displayName: 'Test Sync Folder 1',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await rawPersistence.saveSchedule({
        id: 'src_sync_1',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_sync_1',
        dispatchClaimOwner: 'worker_sync_1',
        dispatchClaimExpiresAt: Date.now() + 60000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });
      await rawPersistence.saveDispatch({
        id: 'disp_sync_1',
        sourceId: 'src_sync_1',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_sync_1',
        claimExpiresAt: Date.now() + 60000,
        status: 'enqueued',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-key': TEST_CRON_SECRET,
        },
        body: JSON.stringify({
          sourceId: 'src_sync_1',
          dispatchId: 'disp_sync_1',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }),
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.strictEqual(after.runnerCalls - baseline.runnerCalls, 1, 'Positive control: runner must be called exactly once');
      assert.ok(after.firestore.totalReads > baseline.firestore.totalReads, 'Positive control: Firestore reads occurred');
      assert.ok(after.firestore.transactions > baseline.firestore.transactions, 'Positive control: Firestore transactions occurred');
    });

    it('[POSITIVE CONTROL] accepts valid INTERNAL_WORKER_SECRET Bearer token and executes runner', async () => {
      const nowIso = new Date().toISOString();
      await rawPersistence.saveSource({
        id: 'src_sync_2',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_2',
        displayName: 'Test Sync Folder 2',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await rawPersistence.saveSchedule({
        id: 'src_sync_2',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_sync_2',
        dispatchClaimOwner: 'worker_sync_2',
        dispatchClaimExpiresAt: Date.now() + 60000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });
      await rawPersistence.saveDispatch({
        id: 'disp_sync_2',
        sourceId: 'src_sync_2',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_sync_2',
        claimExpiresAt: Date.now() + 60000,
        status: 'enqueued',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${TEST_WORKER_SECRET}`,
        },
        body: JSON.stringify({
          sourceId: 'src_sync_2',
          dispatchId: 'disp_sync_2',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }),
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.strictEqual(after.runnerCalls - baseline.runnerCalls, 1);
    });

    it('[POSITIVE CONTROL] accepts valid OIDC ID token and executes runner', async () => {
      const nowIso = new Date().toISOString();
      await rawPersistence.saveSource({
        id: 'src_sync_3',
        organizationId: 'org_1',
        userId: 'usr_1',
        sourceType: 'google_drive',
        folderId: 'folder_3',
        displayName: 'Test Sync Folder 3',
        status: 'active',
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await rawPersistence.saveSchedule({
        id: 'src_sync_3',
        organizationId: 'org_1',
        userId: 'usr_1',
        status: 'active',
        nextSyncAt: nowIso,
        activeDispatchId: 'disp_sync_3',
        dispatchClaimOwner: 'worker_sync_3',
        dispatchClaimExpiresAt: Date.now() + 60000,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: nowIso,
      });
      await rawPersistence.saveDispatch({
        id: 'disp_sync_3',
        sourceId: 'src_sync_3',
        organizationId: 'org_1',
        userId: 'usr_1',
        fencingToken: 1,
        claimOwner: 'worker_sync_3',
        claimExpiresAt: Date.now() + 60000,
        status: 'enqueued',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer valid-oidc-token',
        },
        body: JSON.stringify({
          sourceId: 'src_sync_3',
          dispatchId: 'disp_sync_3',
          scheduledSlot: nowIso,
          fencingToken: 1,
        }),
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.strictEqual(after.runnerCalls - baseline.runnerCalls, 1);
    });
  });

  describe('Part 3: POST /api/internal/workers/monitored-source-dispatch Zero-Side-Effect & Auth Verification', () => {
    let app: Express;
    let server: http.Server;
    let baseUrl: string;
    let db: InstrumentedMockFirestore;
    let rawPersistence: MonitoredSourceOutboxPersistenceAdapter;
    let persistence: MonitoredSourceOutboxPersistenceAdapter;
    let persistenceSpy: PersistenceSpy;
    let mockRunner: InstrumentedMockSyncRunner;
    let mockQueueClient: InstrumentedMockCloudTasksClient;

    const mockQueueConfig: CloudTasksQueueConfig = {
      projectId: 'test-proj',
      location: 'us-central1',
      queueName: 'sync-queue',
      workerUrl: 'https://test-worker.url/api/internal/workers/monitored-source-sync',
      serviceAccountEmail: 'worker@test-proj.iam.gserviceaccount.com',
    };

    function captureBaseline(): DownstreamStateSnapshot {
      return {
        firestore: db.getSnapshot(),
        cloudTasksCalls: mockQueueClient.createCallCount,
        runnerCalls: mockRunner.callCount,
        dispatcherCalls: persistenceSpy.listActiveSchedulesDueCalls,
        reaperCalls: persistenceSpy.listExpiredDispatchesCalls,
        persistenceReads: persistenceSpy.totalReadCalls,
        persistenceWrites: persistenceSpy.totalWriteCalls,
      };
    }

    function assertZeroDownstreamSideEffects(
      baseline: DownstreamStateSnapshot,
      context: string
    ): void {
      const current = captureBaseline();

      assert.strictEqual(
        current.firestore.totalReads,
        baseline.firestore.totalReads,
        `[${context}] Zero Firestore reads expected. (Baseline: ${baseline.firestore.totalReads}, Current: ${current.firestore.totalReads})`
      );
      assert.strictEqual(
        current.firestore.totalWrites,
        baseline.firestore.totalWrites,
        `[${context}] Zero Firestore writes expected. (Baseline: ${baseline.firestore.totalWrites}, Current: ${current.firestore.totalWrites})`
      );
      assert.strictEqual(
        current.firestore.transactions,
        baseline.firestore.transactions,
        `[${context}] Zero Firestore transactions expected. (Baseline: ${baseline.firestore.transactions}, Current: ${current.firestore.transactions})`
      );
      assert.strictEqual(
        current.cloudTasksCalls,
        baseline.cloudTasksCalls,
        `[${context}] Zero Cloud Tasks createTask calls expected. (Baseline: ${baseline.cloudTasksCalls}, Current: ${current.cloudTasksCalls})`
      );
      assert.strictEqual(
        current.runnerCalls,
        baseline.runnerCalls,
        `[${context}] Zero runner invocations expected. (Baseline: ${baseline.runnerCalls}, Current: ${current.runnerCalls})`
      );
      assert.strictEqual(
        current.dispatcherCalls,
        baseline.dispatcherCalls,
        `[${context}] Zero dispatcher invocations expected. (Baseline: ${baseline.dispatcherCalls}, Current: ${current.dispatcherCalls})`
      );
      assert.strictEqual(
        current.reaperCalls,
        baseline.reaperCalls,
        `[${context}] Zero reaper invocations expected. (Baseline: ${baseline.reaperCalls}, Current: ${current.reaperCalls})`
      );
      assert.strictEqual(
        current.persistenceReads,
        baseline.persistenceReads,
        `[${context}] Zero persistence read calls expected. (Baseline: ${baseline.persistenceReads}, Current: ${current.persistenceReads})`
      );
      assert.strictEqual(
        current.persistenceWrites,
        baseline.persistenceWrites,
        `[${context}] Zero persistence write calls expected. (Baseline: ${baseline.persistenceWrites}, Current: ${current.persistenceWrites})`
      );
    }

    beforeEach(async () => {
      db = new InstrumentedMockFirestore();
      rawPersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      persistenceSpy = new PersistenceSpy();
      persistence = createInstrumentedPersistence(rawPersistence, persistenceSpy);

      mockRunner = new InstrumentedMockSyncRunner();
      mockQueueClient = new InstrumentedMockCloudTasksClient();

      app = express();
      app.use(express.json());

      const authOptions: InternalWorkerAuthOptions = {
        cronSecret: TEST_CRON_SECRET,
        workerSecret: TEST_WORKER_SECRET,
        schedulerAudience: TEST_OIDC_AUDIENCE,
        schedulerServiceAccount: TEST_OIDC_SERVICE_ACCOUNT,
        oidcClient: createMockOidcClient(),
      };

      registerMonitoredSourceDispatchRoutes({
        app,
        persistence,
        runner: mockRunner,
        queueConfig: mockQueueConfig,
        queueClient: mockQueueClient as any,
        authenticateWorker: async (req) => authenticateInternalWorker(req, authOptions),
      });

      server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterEach(async () => {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('rejects missing credentials with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: missing credentials');
    });

    it('rejects incorrect x-cron-key with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-key': 'invalid-cron-input',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: incorrect x-cron-key');
    });

    it('rejects incorrect Bearer token with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const h = ['Bearer', 'wrong'].join(' ');
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: h,
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: incorrect worker secret');
    });

    it('rejects Firebase user ID token (platform_admin) with HTTP 401 and zero downstream side effects', async () => {
      const fakeAdminToken = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL3NlY3Vyc2V0b2tlbi5nb29nbGUuY29tL3Byb2plY3QiLCJzdWIiOiJhZG1pbjEyMyIsInJvbGUiOiJwbGF0Zm9ybV9hZG1pbiJ9.sig';
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${fakeAdminToken}`,
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: platform_admin Firebase token');
    });

    it('rejects Firebase user ID token (non-admin) with HTTP 401 and zero downstream side effects', async () => {
      const fakeUserToken = [
        Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify({ iss: 'https://securetoken.google.com/project', sub: 'user456' })).toString('base64url'),
        'sig',
      ].join('.');
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${fakeUserToken}`,
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: non-admin Firebase token');
    });

    it('rejects OIDC token with unauthorized service account with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer wrong-sa-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: unauthorized OIDC SA');
    });

    it('rejects OIDC token with unverified email with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer unverified-email-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: unverified email');
    });

    it('rejects OIDC token with future nbf with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer future-nbf-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: future nbf');
    });

    it('rejects OIDC token with audience mismatch with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer wrong-aud-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: audience mismatch');
    });

    it('rejects malformed Bearer token with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer not-a-valid-token-format',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'dispatch: malformed token');
    });

    // Positive controls: Valid credentials execute dispatcher and increment counters
    it('[POSITIVE CONTROL] accepts valid INTERNAL_WORKER_SECRET Bearer token, invokes dispatcher, and records operations', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${TEST_WORKER_SECRET}`,
        },
      });

      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.success, true);

      const after = captureBaseline();
      assert.strictEqual(after.dispatcherCalls - baseline.dispatcherCalls, 1, 'Positive control: dispatcher must be invoked');
      assert.ok(after.firestore.totalReads > baseline.firestore.totalReads, 'Positive control: dispatcher scanned schedules');
    });

    it('[POSITIVE CONTROL] accepts valid OIDC ID token, invokes dispatcher, and records operations', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer valid-oidc-token',
        },
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.strictEqual(after.dispatcherCalls - baseline.dispatcherCalls, 1);
    });

    it('[POSITIVE CONTROL] accepts valid x-cron-key, invokes dispatcher, and records operations', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-key': TEST_CRON_SECRET,
        },
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.strictEqual(after.dispatcherCalls - baseline.dispatcherCalls, 1);
    });
  });

  describe('Part 4: POST /api/internal/workers/monitored-source-reap Zero-Side-Effect & Auth Verification', () => {
    let app: Express;
    let server: http.Server;
    let baseUrl: string;
    let db: InstrumentedMockFirestore;
    let rawPersistence: MonitoredSourceOutboxPersistenceAdapter;
    let persistence: MonitoredSourceOutboxPersistenceAdapter;
    let persistenceSpy: PersistenceSpy;
    let mockRunner: InstrumentedMockSyncRunner;
    let mockQueueClient: InstrumentedMockCloudTasksClient;

    const mockQueueConfig: CloudTasksQueueConfig = {
      projectId: 'test-proj',
      location: 'us-central1',
      queueName: 'sync-queue',
      workerUrl: 'https://test-worker.url/api/internal/workers/monitored-source-sync',
      serviceAccountEmail: 'worker@test-proj.iam.gserviceaccount.com',
    };

    function captureBaseline(): DownstreamStateSnapshot {
      return {
        firestore: db.getSnapshot(),
        cloudTasksCalls: mockQueueClient.createCallCount,
        runnerCalls: mockRunner.callCount,
        dispatcherCalls: persistenceSpy.listActiveSchedulesDueCalls,
        reaperCalls: persistenceSpy.listExpiredDispatchesCalls,
        persistenceReads: persistenceSpy.totalReadCalls,
        persistenceWrites: persistenceSpy.totalWriteCalls,
      };
    }

    function assertZeroDownstreamSideEffects(
      baseline: DownstreamStateSnapshot,
      context: string
    ): void {
      const current = captureBaseline();

      assert.strictEqual(
        current.firestore.totalReads,
        baseline.firestore.totalReads,
        `[${context}] Zero Firestore reads expected. (Baseline: ${baseline.firestore.totalReads}, Current: ${current.firestore.totalReads})`
      );
      assert.strictEqual(
        current.firestore.totalWrites,
        baseline.firestore.totalWrites,
        `[${context}] Zero Firestore writes expected. (Baseline: ${baseline.firestore.totalWrites}, Current: ${current.firestore.totalWrites})`
      );
      assert.strictEqual(
        current.firestore.transactions,
        baseline.firestore.transactions,
        `[${context}] Zero Firestore transactions expected. (Baseline: ${baseline.firestore.transactions}, Current: ${current.firestore.transactions})`
      );
      assert.strictEqual(
        current.cloudTasksCalls,
        baseline.cloudTasksCalls,
        `[${context}] Zero Cloud Tasks createTask calls expected. (Baseline: ${baseline.cloudTasksCalls}, Current: ${current.cloudTasksCalls})`
      );
      assert.strictEqual(
        current.runnerCalls,
        baseline.runnerCalls,
        `[${context}] Zero runner invocations expected. (Baseline: ${baseline.runnerCalls}, Current: ${current.runnerCalls})`
      );
      assert.strictEqual(
        current.dispatcherCalls,
        baseline.dispatcherCalls,
        `[${context}] Zero dispatcher invocations expected. (Baseline: ${baseline.dispatcherCalls}, Current: ${current.dispatcherCalls})`
      );
      assert.strictEqual(
        current.reaperCalls,
        baseline.reaperCalls,
        `[${context}] Zero reaper invocations expected. (Baseline: ${baseline.reaperCalls}, Current: ${current.reaperCalls})`
      );
      assert.strictEqual(
        current.persistenceReads,
        baseline.persistenceReads,
        `[${context}] Zero persistence read calls expected. (Baseline: ${baseline.persistenceReads}, Current: ${current.persistenceReads})`
      );
      assert.strictEqual(
        current.persistenceWrites,
        baseline.persistenceWrites,
        `[${context}] Zero persistence write calls expected. (Baseline: ${baseline.persistenceWrites}, Current: ${current.persistenceWrites})`
      );
    }

    beforeEach(async () => {
      db = new InstrumentedMockFirestore();
      rawPersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      persistenceSpy = new PersistenceSpy();
      persistence = createInstrumentedPersistence(rawPersistence, persistenceSpy);

      mockRunner = new InstrumentedMockSyncRunner();
      mockQueueClient = new InstrumentedMockCloudTasksClient();

      app = express();
      app.use(express.json());

      const authOptions: InternalWorkerAuthOptions = {
        cronSecret: TEST_CRON_SECRET,
        workerSecret: TEST_WORKER_SECRET,
        schedulerAudience: TEST_OIDC_AUDIENCE,
        schedulerServiceAccount: TEST_OIDC_SERVICE_ACCOUNT,
        oidcClient: createMockOidcClient(),
      };

      registerMonitoredSourceDispatchRoutes({
        app,
        persistence,
        runner: mockRunner,
        queueConfig: mockQueueConfig,
        queueClient: mockQueueClient as any,
        authenticateWorker: async (req) => authenticateInternalWorker(req, authOptions),
      });

      server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, () => resolve(s));
      });
      const port = (server.address() as { port: number }).port;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterEach(async () => {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('rejects missing credentials with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: missing credentials');
    });

    it('rejects incorrect x-cron-key with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-key': 'invalid-cron-input',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: incorrect x-cron-key');
    });

    it('rejects incorrect Bearer token with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const h = ['Bearer', 'wrong'].join(' ');
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: h,
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: incorrect worker secret');
    });

    it('rejects Firebase user ID token (platform_admin) with HTTP 401 and zero downstream side effects', async () => {
      const fakeAdminToken = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL3NlY3Vyc2V0b2tlbi5nb29nbGUuY29tL3Byb2plY3QiLCJzdWIiOiJhZG1pbjEyMyIsInJvbGUiOiJwbGF0Zm9ybV9hZG1pbiJ9.sig';
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${fakeAdminToken}`,
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: platform_admin Firebase token');
    });

    it('rejects Firebase user ID token (non-admin) with HTTP 401 and zero downstream side effects', async () => {
      const fakeUserToken = [
        Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
        Buffer.from(JSON.stringify({ iss: 'https://securetoken.google.com/project', sub: 'user456' })).toString('base64url'),
        'sig',
      ].join('.');
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${fakeUserToken}`,
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: non-admin Firebase token');
    });

    it('rejects OIDC token with unauthorized service account with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer wrong-sa-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: unauthorized OIDC SA');
    });

    it('rejects OIDC token with unverified email with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer unverified-email-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: unverified email');
    });

    it('rejects OIDC token with future nbf with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer future-nbf-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: future nbf');
    });

    it('rejects OIDC token with audience mismatch with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer wrong-aud-oidc-token',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: audience mismatch');
    });

    it('rejects malformed Bearer token with HTTP 401 and zero downstream side effects', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer not-a-valid-token-format',
        },
      });

      assert.strictEqual(res.status, 401);
      assertZeroDownstreamSideEffects(baseline, 'reap: malformed token');
    });

    // Positive controls: Valid credentials execute reaper and increment counters
    it('[POSITIVE CONTROL] accepts valid x-cron-key, invokes reaper, and records operations', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-key': TEST_CRON_SECRET,
        },
      });

      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.success, true);

      const after = captureBaseline();
      assert.ok(after.reaperCalls - baseline.reaperCalls > 0, 'Positive control: reaper must be invoked');
      assert.ok(after.firestore.totalReads > baseline.firestore.totalReads, 'Positive control: reaper scanned expired dispatches');
    });

    it('[POSITIVE CONTROL] accepts valid INTERNAL_WORKER_SECRET Bearer token, invokes reaper, and records operations', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${TEST_WORKER_SECRET}`,
        },
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.ok(after.reaperCalls - baseline.reaperCalls > 0);
    });

    it('[POSITIVE CONTROL] accepts valid OIDC ID token, invokes reaper, and records operations', async () => {
      const baseline = captureBaseline();
      const res = await fetch(`${baseUrl}/api/internal/workers/monitored-source-reap`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: 'Bearer valid-oidc-token',
        },
      });

      assert.strictEqual(res.status, 200);
      const after = captureBaseline();
      assert.ok(after.reaperCalls - baseline.reaperCalls > 0);
    });
  });

  describe('Part 5: Authoritative Actor Context Enforcement (monitoredSourceConsumer.ts)', () => {
    it('importDiscoveredAudioRecord derives actor strictly from source and ignores caller-supplied actor', async () => {
      const source: MonitoredSourceRecord = {
        id: 'src_auth_test',
        organizationId: 'authoritative_org',
        userId: 'authoritative_user',
        sourceType: 'google_drive',
        folderId: 'folder_auth',
        displayName: 'Auth Test Folder',
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const discovery: MonitoredSourceDiscoveryRecord = {
        id: 'disc_auth_test',
        sourceId: 'src_auth_test',
        organizationId: 'authoritative_org',
        userId: 'authoritative_user',
        providerArtifactId: 'gdrive_file_1',
        providerRevision: 'rev_1',
        fileName: 'test.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date().toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      let observedBridgeActor: any = null;
      let observedBridgeSource: any = null;

      const mockBridge: any = {
        async importDiscoveredAudio(params: any) {
          observedBridgeActor = params.actor;
          observedBridgeSource = params.source;
          return {
            outcome: 'enqueued',
            recordingId: 'rec_123',
            jobId: 'job_123',
            contentHash: 'hash_123',
          };
        },
      };

      const db = new InstrumentedMockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      await persistence.saveSource(source);
      await persistence.saveSchedule({
        id: 'src_auth_test',
        organizationId: 'authoritative_org',
        userId: 'authoritative_user',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });
      await persistence.saveDiscovery(discovery);

      // Caller attempts to supply malicious actor context
      const spoofedActor = { uid: 'attacker_user', orgId: 'attacker_org' };

      await importDiscoveredAudioRecord(
        {
          bridge: mockBridge,
          persistence,
        },
        {
          actor: spoofedActor,
          source,
          discovery,
          openStream: async () => Buffer.from('test audio buffer'),
          expectedFencingToken: 1,
        }
      );

      // Verify that the bridge received the authoritative actor context, NOT the spoofed one
      assert.ok(observedBridgeActor, 'Bridge must receive actor');
      assert.strictEqual(
        observedBridgeActor.uid,
        'authoritative_user',
        'Actor uid must be derived from authoritative source.userId'
      );
      assert.strictEqual(
        observedBridgeActor.orgId,
        'authoritative_org',
        'Actor orgId must be derived from authoritative source.organizationId'
      );
      assert.notStrictEqual(
        observedBridgeActor.uid,
        spoofedActor.uid,
        'Caller-supplied spoofed uid must be ignored'
      );
      assert.notStrictEqual(
        observedBridgeActor.orgId,
        spoofedActor.orgId,
        'Caller-supplied spoofed orgId must be ignored'
      );
    });

    it('consumeSourceDiscoveries derives actor strictly from source.userId and source.organizationId', async () => {
      const source: MonitoredSourceRecord = {
        id: 'src_consume_test',
        organizationId: 'authoritative_org_2',
        userId: 'authoritative_user_2',
        sourceType: 'google_drive',
        folderId: 'folder_consume',
        displayName: 'Consume Test Folder',
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const discovery: MonitoredSourceDiscoveryRecord = {
        id: 'disc_consume_test',
        sourceId: 'src_consume_test',
        organizationId: 'authoritative_org_2',
        userId: 'authoritative_user_2',
        providerArtifactId: 'gdrive_file_2',
        providerRevision: 'rev_2',
        fileName: 'test2.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        providerModifiedAt: new Date().toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      let bridgeReceivedActor: any = null;
      const mockBridge: any = {
        async importDiscoveredAudio(params: any) {
          bridgeReceivedActor = params.actor;
          return {
            outcome: 'enqueued',
            recordingId: 'rec_consume_1',
            jobId: 'job_consume_1',
          };
        },
      };

      const db = new InstrumentedMockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      await persistence.saveSource(source);
      await persistence.saveDiscovery(discovery);

      const mockClient: any = {
        async openStream() {
          return Buffer.from('audio buffer');
        },
      };

      // Pass an untrusted caller actor in options
      await consumeSourceDiscoveries(
        { bridge: mockBridge, persistence },
        source,
        mockClient,
        {
          actor: { uid: 'spoofed_actor_id', orgId: 'spoofed_org_id' },
          batchSize: 10,
        }
      );

      assert.ok(bridgeReceivedActor);
      assert.strictEqual(bridgeReceivedActor.uid, 'authoritative_user_2');
      assert.strictEqual(bridgeReceivedActor.orgId, 'authoritative_org_2');
    });
  });

  describe('Part 6: Production server.ts Static Wiring Invariants', () => {
    const serverPath = path.resolve(process.cwd(), 'server.ts');
    const serverContent = fs.readFileSync(serverPath, 'utf8');

    it('server.ts does NOT import registerMonitoredSourceInternalWorkerRoutes', () => {
      assert.strictEqual(
        serverContent.includes('registerMonitoredSourceInternalWorkerRoutes'),
        false,
        'server.ts must not reference or call registerMonitoredSourceInternalWorkerRoutes'
      );
    });

    it('server.ts does NOT define or expose /api/workers/monitored-source-import', () => {
      assert.strictEqual(
        serverContent.includes('/api/workers/monitored-source-import'),
        false,
        'server.ts must not contain the retired /api/workers/monitored-source-import route'
      );
    });

    it('server.ts imports canonical authenticateInternalWorker from ./lib/adminWorkerRoutes.ts', () => {
      assert.ok(
        /import\s*\{[^}]*authenticateInternalWorker[^}]*\}\s*from\s*["']\.\/lib\/adminWorkerRoutes(\.ts)?["']/.test(
          serverContent
        ),
        'server.ts must import canonical authenticateInternalWorker from ./lib/adminWorkerRoutes.ts'
      );
    });

    it('server.ts passes authenticateWorker: authenticateInternalWorker to registerMonitoredSourceDispatchRoutes', () => {
      assert.ok(
        /registerMonitoredSourceDispatchRoutes\s*\(\s*\{[\s\S]*?authenticateWorker:\s*authenticateInternalWorker[\s\S]*?\}\s*\)/.test(
          serverContent
        ),
        'server.ts must explicitly pass canonical authenticateInternalWorker to registerMonitoredSourceDispatchRoutes'
      );
    });
  });

  describe('Part 7: InstrumentedMockFirestore Direct Operations Verification', () => {
    it('direct doc().get() increments docReadCount and totalReads without writes or transactions', async () => {
      const db = new InstrumentedMockFirestore();
      const docRef = db.collection('test_col').doc('doc_1');

      // 1. Non-existent document get
      const snap1 = await docRef.get();
      assert.strictEqual(snap1.exists, false);
      assert.strictEqual(snap1.data(), undefined);
      assert.strictEqual(db.docReadCount, 1);
      assert.strictEqual(db.getSnapshot().totalReads, 1);
      assert.strictEqual(db.docWriteCount, 0);
      assert.strictEqual(db.docDeleteCount, 0);
      assert.strictEqual(db.transactionCount, 0);

      // Pre-seed data in docs directly
      db.docs.set('test_col/doc_1', { key: 'value_1' });

      // 2. Existing document get
      const snap2 = await docRef.get();
      assert.strictEqual(snap2.exists, true);
      assert.deepStrictEqual(snap2.data(), { key: 'value_1' });
      assert.strictEqual(db.docReadCount, 2);
      assert.strictEqual(db.getSnapshot().totalReads, 2);
      assert.strictEqual(db.getSnapshot().totalWrites, 0);
    });

    it('direct doc().set() increments docWriteCount and totalWrites, and supports merge', async () => {
      const db = new InstrumentedMockFirestore();
      const docRef = db.collection('test_col').doc('doc_write');

      // 1. Initial write
      await docRef.set({ name: 'Alice', age: 30 });
      assert.strictEqual(db.docWriteCount, 1);
      assert.strictEqual(db.getSnapshot().totalWrites, 1);
      assert.deepStrictEqual(db.docs.get('test_col/doc_write'), { name: 'Alice', age: 30 });

      // 2. Merge write
      await docRef.set({ role: 'admin' }, { merge: true });
      assert.strictEqual(db.docWriteCount, 2);
      assert.strictEqual(db.getSnapshot().totalWrites, 2);
      assert.deepStrictEqual(db.docs.get('test_col/doc_write'), { name: 'Alice', age: 30, role: 'admin' });

      // 3. Overwrite without merge
      await docRef.set({ reset: true });
      assert.strictEqual(db.docWriteCount, 3);
      assert.strictEqual(db.getSnapshot().totalWrites, 3);
      assert.deepStrictEqual(db.docs.get('test_col/doc_write'), { reset: true });
    });

    it('direct doc().delete() increments docDeleteCount and totalWrites', async () => {
      const db = new InstrumentedMockFirestore();
      db.docs.set('test_col/doc_del', { data: 'to_be_deleted' });
      const docRef = db.collection('test_col').doc('doc_del');

      await docRef.delete();
      assert.strictEqual(db.docDeleteCount, 1);
      assert.strictEqual(db.getSnapshot().totalWrites, 1);
      assert.strictEqual(db.docs.has('test_col/doc_del'), false);

      const snap = await docRef.get();
      assert.strictEqual(snap.exists, false);
      assert.strictEqual(db.docReadCount, 1);
      assert.strictEqual(db.getSnapshot().totalReads, 1);
    });

    it('mixed direct and transactional operations aggregate accurately without double-counting', async () => {
      const db = new InstrumentedMockFirestore();
      const initial = db.getSnapshot();
      assert.strictEqual(initial.totalReads, 0);
      assert.strictEqual(initial.totalWrites, 0);
      assert.strictEqual(initial.transactions, 0);

      // Direct operations
      const doc1 = db.collection('mixed').doc('item1');
      await doc1.set({ val: 1 }); // docWrite +1, totalWrites +1
      await doc1.get();           // docRead +1, totalReads +1

      // Transactional operations
      await db.runTransaction(async (tx) => {
        const item1Ref = db.collection('mixed').doc('item1');
        const item2Ref = db.collection('mixed').doc('item2');
        await tx.get(item1Ref);       // docRead +1, totalReads +1
        tx.set(item2Ref, { val: 2 }); // docWrite +1, totalWrites +1
        tx.delete(item1Ref);          // docDelete +1, totalWrites +1
      }); // transactions +1

      // Query operation
      const querySnap = await db.collection('mixed').where('val', '==', 2).get(); // queryRead +1, totalReads +1
      assert.strictEqual(querySnap.docs.length, 1);

      const finalSnapshot = db.getSnapshot();
      assert.strictEqual(finalSnapshot.queryReads, 1, '1 collection query read');
      assert.strictEqual(finalSnapshot.docReads, 2, '2 doc reads (1 direct + 1 transaction)');
      assert.strictEqual(finalSnapshot.totalReads, 3, 'totalReads === queryReads + docReads (no double-counting)');
      assert.strictEqual(finalSnapshot.docWrites, 2, '2 doc writes (1 direct + 1 transaction)');
      assert.strictEqual(finalSnapshot.docDeletes, 1, '1 doc delete in transaction');
      assert.strictEqual(finalSnapshot.totalWrites, 3, 'totalWrites === docWrites + docDeletes (no double-counting)');
      assert.strictEqual(finalSnapshot.transactions, 1, '1 transaction run');
    });

    it('resetCounters() clears all counters back to zero while preserving persisted docs', async () => {
      const db = new InstrumentedMockFirestore();
      await db.collection('col').doc('d1').set({ a: 1 });
      await db.collection('col').doc('d1').get();
      await db.collection('col').doc('d1').delete();

      assert.ok(db.getSnapshot().totalWrites > 0);
      assert.ok(db.getSnapshot().totalReads > 0);

      db.resetCounters();
      const reset = db.getSnapshot();
      assert.strictEqual(reset.queryReads, 0);
      assert.strictEqual(reset.docReads, 0);
      assert.strictEqual(reset.docWrites, 0);
      assert.strictEqual(reset.docDeletes, 0);
      assert.strictEqual(reset.transactions, 0);
      assert.strictEqual(reset.totalReads, 0);
      assert.strictEqual(reset.totalWrites, 0);
    });
  });
});
