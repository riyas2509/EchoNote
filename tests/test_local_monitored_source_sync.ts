/**
 * EchoNote Test Suite: Local-Only Direct Google Drive Synchronization
 *
 * Verifies:
 * 1. Local direct execution of GoogleDriveSyncWorkerRunner via POST /api/integrations/google-drive/folders/:id/sync.
 * 2. Atomic claimScheduleAndCreateDispatch leasing and monotonic fencing.
 * 3. 409 Conflict when a sync is already leased/in-progress.
 * 4. 409 Conflict when folder or schedule is inactive.
 * 5. Strict multi-tenant isolation and 404 existence masking.
 * 6. Production route protection: route is physically not registered when not in local emulator mode or in production.
 * 7. Fallback ingestion queue bridge activation in local emulator mode.
 */

import assert from 'node:assert/strict';
import test, { describe, beforeEach, afterEach, it } from 'node:test';
import express, { type Express } from 'express';
import type { Server } from 'node:http';
import type {
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
  MonitoredSourceDispatchRecord,
} from '../types.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type FirestoreLike,
  type MonitoredSourceOutboxPersistenceAdapter,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  registerGoogleDriveOAuthRoutes,
} from '../lib/googleDriveOAuthRoutes.js';
import type {
  MonitoredSourceSyncContext,
  MonitoredSourceSyncWorkerResult,
  MonitoredSourceSyncWorkerRunner,
} from '../lib/monitoredSourceDispatchService.js';
import { resolveMonitoredSourceBridge } from '../lib/monitoredSourceFactory.js';

// ============================================================================
// Test Double: MockFirestore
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
    const orderings: Array<{ field: string; direction: 'asc' | 'desc' }> = [];

    const queryObj: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return queryObj;
      },
      orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') => {
        orderings.push({ field, direction });
        return queryObj;
      },
      limit: (n: number) => {
        limitCount = n;
        return queryObj;
      },
      get: async () => {
        let matching: Array<{ id: string; data: () => Record<string, any> }> = [];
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
            else if (f.op === 'in' && Array.isArray(f.value) && !f.value.includes(val)) pass = false;
          }
          if (pass) {
            const id = path.slice(`${collectionName}/`.length);
            matching.push({ id, data: () => ({ ...data }) });
          }
        }

        if (limitCount !== undefined && limitCount > 0) {
          matching = matching.slice(0, limitCount);
        }

        return {
          empty: matching.length === 0,
          docs: matching,
        };
      },
    };
    return queryObj;
  }

  async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    const transaction = {
      get: async (docRef: any) => {
        const path = docRef.path;
        const exists = this.docs.has(path);
        const data = exists ? { ...this.docs.get(path) } : undefined;
        return {
          exists,
          id: docRef.id,
          data: () => data,
        };
      },
      set: (docRef: any, data: any, options?: { merge?: boolean }) => {
        const path = docRef.path;
        if (options?.merge && this.docs.has(path)) {
          this.docs.set(path, { ...this.docs.get(path), ...data });
        } else {
          this.docs.set(path, { ...data });
        }
      },
      delete: (docRef: any) => {
        this.docs.delete(docRef.path);
      },
    };
    return updateFunction(transaction);
  }
}

// ============================================================================
// Test Double: MockSyncRunner
// ============================================================================

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MockSyncRunner implements MonitoredSourceSyncWorkerRunner {
  executedContexts: MonitoredSourceSyncContext[] = [];
  shouldFail = false;
  failureOutcome: 'retryable_failure' | 'permanent_failure' = 'retryable_failure';
  onRunStart?: (context: MonitoredSourceSyncContext) => Promise<void> | void;

  async run(context: MonitoredSourceSyncContext): Promise<MonitoredSourceSyncWorkerResult> {
    this.executedContexts.push(context);
    if (this.onRunStart) {
      await this.onRunStart(context);
    }
    if (this.shouldFail) {
      return {
        outcome: this.failureOutcome,
        error: 'Simulated runner failure',
      };
    }
    return {
      outcome: 'completed',
      nextSyncAt: new Date(Date.now() + 3600_000).toISOString(),
    };
  }
}

describe('Local-Only Direct Google Drive Synchronization', () => {
  let db: MockFirestore;
  let persistence: MonitoredSourceOutboxPersistenceAdapter;
  let mockRunner: MockSyncRunner;
  let app: Express;
  let server: Server;
  let baseUrl: string;
  let currentUser: { uid: string; email: string; orgId: string | null } | null;
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env.LOCAL_EMULATOR_MODE = 'true';
    process.env.NODE_ENV = 'test';
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    process.env.ENABLE_MONITORED_SOURCES = 'true';
    process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET = 'test_secret_for_cursor_at_least_32_characters!';

    db = new MockFirestore();
    persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    mockRunner = new MockSyncRunner();

    currentUser = {
      uid: 'user_alice_123',
      email: 'alice@acme.corp',
      orgId: 'org_acme',
    };

    // Seed org and membership
    db.docs.set('organizations/org_acme', {
      id: 'org_acme',
      name: 'Acme Corp',
    });
    db.docs.set('orgMembers/mem_alice', {
      id: 'mem_alice',
      orgId: 'org_acme',
      userId: 'user_alice_123',
      email: 'alice@acme.corp',
      role: 'member',
      status: 'active',
    });

    // Seed active monitored source for Acme
    const sourceRecord: MonitoredSourceRecord = {
      id: 'src_folder_1',
      organizationId: 'org_acme',
      userId: 'user_alice_123',
      sourceType: 'google_drive',
      folderId: 'gdrive_folder_1',
      displayName: 'Testing',
      status: 'active',
      credentialRef: 'cred_alice',
      syncCursor: null,
      lastSyncAt: null,
      nextSyncAt: '2026-11-29T12:00:00.000Z',
      errorMessage: null,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.docs.set('monitoredSources/src_folder_1', sourceRecord);

    // Seed active schedule for Acme
    const scheduleRecord: SourceSyncScheduleRecord = {
      id: 'src_folder_1',
      organizationId: 'org_acme',
      userId: 'user_alice_123',
      status: 'active',
      dispatchFencingToken: 0,
      activeDispatchId: null,
      dispatchClaimOwner: null,
      dispatchClaimExpiresAt: null,
      nextSyncAt: '2026-11-29T12:00:00.000Z',
      version: 1,
      updatedAt: new Date().toISOString(),
    };
    db.docs.set('sourceSyncSchedules/src_folder_1', scheduleRecord);

    app = express();
    app.use(express.json());

    // Auth middleware test double
    const requireAuth = (req: any, res: any, next: any) => {
      if (!currentUser) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated.' });
      }
      req.user = currentUser;
      next();
    };

    // checkOrgAccess mock
    const checkOrgAccess = async (_d: any, email: string, orgId: string) => {
      if (email === 'alice@acme.corp' && orgId === 'org_acme') {
        return { hasAccess: true, role: 'member' };
      }
      return { hasAccess: false };
    };

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService: {} as any,
      credentialStore: {} as any,
      tokenProvider: {} as any,
      requireAuth,
      db,
      checkOrgAccess: checkOrgAccess as any,
      persistence,
      syncRunner: mockRunner,
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('1. Successfully executes direct sync and completes dispatch', async () => {
    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.status, 'completed');
    assert.ok(body.dispatchId);

    // Verify runner executed
    assert.equal(mockRunner.executedContexts.length, 1);
    assert.equal(mockRunner.executedContexts[0].source.id, 'src_folder_1');
    assert.equal(mockRunner.executedContexts[0].fencingToken, 1);

    // Verify dispatch persistence
    const savedDispatch = db.docs.get(`monitoredSourceDispatches/${body.dispatchId}`) as MonitoredSourceDispatchRecord;
    assert.ok(savedDispatch);
    assert.equal(savedDispatch.status, 'completed');
    assert.equal(savedDispatch.fencingToken, 1);

    // Verify schedule fencing token advanced
    const updatedSchedule = db.docs.get('sourceSyncSchedules/src_folder_1') as SourceSyncScheduleRecord;
    assert.ok(updatedSchedule);
    assert.equal(updatedSchedule.dispatchFencingToken, 1);
  });

  it('2. Returns 409 Conflict when a sync is already leased and in-progress', async () => {
    // Simulate active lease by another worker
    const schedule = db.docs.get('sourceSyncSchedules/src_folder_1') as SourceSyncScheduleRecord;
    schedule.dispatchClaimOwner = 'other_worker_999';
    schedule.dispatchClaimExpiresAt = Date.now() + 300_000; // 5 mins in future
    db.docs.set('sourceSyncSchedules/src_folder_1', schedule);

    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, 'SYNC_IN_PROGRESS');
    assert.equal(mockRunner.executedContexts.length, 0);
  });

  it('2b. True concurrent synchronization race: competing request is rejected with 409 SYNC_IN_PROGRESS while first request is actively executing', async () => {
    const firstRequestEntered = createDeferred<void>();
    const secondRequestFinished = createDeferred<void>();

    mockRunner.onRunStart = async (_context) => {
      // Signal that the first request has acquired the claim and entered the runner
      firstRequestEntered.resolve();
      // Hold execution open deterministically until the competing request attempts its claim
      await secondRequestFinished.promise;
    };

    // 1. Launch first sync request concurrently (do not await completion yet)
    const req1Promise = fetch(
      `${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }
    );

    // 2. Deterministically wait until first request has acquired the schedule claim and started executing
    await firstRequestEntered.promise;

    // 3. Launch competing second sync request for the same active folder
    const res2 = await fetch(
      `${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }
    );

    // 4. Verify competing request receives HTTP 409 with SYNC_IN_PROGRESS
    assert.equal(res2.status, 409);
    const body2 = await res2.json();
    assert.equal(body2.error, 'SYNC_IN_PROGRESS');
    assert.equal(body2.message, 'A synchronization is already in progress for this folder.');

    // 5. Release first request to complete its execution
    secondRequestFinished.resolve();
    const res1 = await req1Promise;

    // 6. Verify exactly one request (first request) acquired claim and completed
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.success, true);
    assert.equal(body1.status, 'completed');
    assert.ok(body1.dispatchId);

    // 7. Verify exactly one runner execution occurred
    assert.equal(mockRunner.executedContexts.length, 1);
    assert.equal(mockRunner.executedContexts[0].source.id, 'src_folder_1');
    assert.equal(mockRunner.executedContexts[0].fencingToken, 1);

    // 8. Verify only one dispatch was created and it reached 'completed'
    const dispatches = Array.from(db.docs.entries())
      .filter(([path]) => path.startsWith('monitoredSourceDispatches/'))
      .map(([, doc]) => doc as MonitoredSourceDispatchRecord);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].id, body1.dispatchId);
    assert.equal(dispatches[0].status, 'completed');
    assert.equal(dispatches[0].fencingToken, 1);

    // 9. Verify schedule fencing token advanced only once
    const updatedSchedule = db.docs.get('sourceSyncSchedules/src_folder_1') as SourceSyncScheduleRecord;
    assert.ok(updatedSchedule);
    assert.equal(updatedSchedule.dispatchFencingToken, 1);
  });

  it('3. Returns 409 Conflict when folder status is paused', async () => {
    const source = db.docs.get('monitoredSources/src_folder_1') as MonitoredSourceRecord;
    source.status = 'paused';
    db.docs.set('monitoredSources/src_folder_1', source);

    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, 'FOLDER_NOT_ACTIVE');
    assert.equal(mockRunner.executedContexts.length, 0);
  });

  it('4. Returns 409 Conflict when schedule status is paused', async () => {
    const schedule = db.docs.get('sourceSyncSchedules/src_folder_1') as SourceSyncScheduleRecord;
    schedule.status = 'paused';
    db.docs.set('sourceSyncSchedules/src_folder_1', schedule);

    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, 'FOLDER_NOT_ACTIVE');
    assert.equal(mockRunner.executedContexts.length, 0);
  });

  it('5. Returns 404 existence masking across tenant boundary', async () => {
    // Source belongs to org_other
    const otherSource: MonitoredSourceRecord = {
      id: 'src_folder_other',
      organizationId: 'org_other',
      userId: 'user_bob',
      sourceType: 'google_drive',
      folderId: 'gdrive_other',
      displayName: 'Other Folder',
      status: 'active',
      credentialRef: 'cred_bob',
      syncCursor: null,
      lastSyncAt: null,
      nextSyncAt: new Date().toISOString(),
      errorMessage: null,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    db.docs.set('monitoredSources/src_folder_other', otherSource);

    // Alice requests other org's folder in her org context
    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_other/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'NOT_FOUND');
    assert.equal(mockRunner.executedContexts.length, 0);
  });

  it('6. Returns 401 when unauthenticated', async () => {
    currentUser = null;

    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error, 'UNAUTHORIZED');
  });

  it('7. Returns 403 when user does not have organization access', async () => {
    currentUser = {
      uid: 'user_intruder',
      email: 'intruder@other.corp',
      orgId: 'org_acme',
    };

    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'FORBIDDEN');
  });

  it('8. Does not register route in production mode (fails closed / 404)', async () => {
    // In production mode, the endpoint must NOT be registered
    const prodApp = express();
    prodApp.use(express.json());

    process.env.LOCAL_EMULATOR_MODE = 'false';
    process.env.NODE_ENV = 'production';

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app: prodApp,
      connectionService: {} as any,
      credentialStore: {} as any,
      tokenProvider: {} as any,
      requireAuth: (req: any, _res: any, next: any) => { req.user = currentUser; next(); },
      db,
      persistence,
      syncRunner: mockRunner,
    });

    const prodServer: Server = await new Promise((resolve) => {
      const s = prodApp.listen(0, () => resolve(s));
    });
    const addr = prodServer.address() as any;
    const prodUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const res = await fetch(`${prodUrl}/api/integrations/google-drive/folders/src_folder_1/sync?organizationId=org_acme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });

      // Express default 404 when route does not exist
      assert.equal(res.status, 404);
      assert.equal(mockRunner.executedContexts.length, 0);
    } finally {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
  });

  it('9. Local emulator mode activates fallback ingestion queue adapter', () => {
    process.env.LOCAL_EMULATOR_MODE = 'true';
    process.env.NODE_ENV = 'development';
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
    process.env.ENABLE_MONITORED_SOURCES = 'true';
    delete process.env.CLOUD_TASKS_PROJECT;
    delete process.env.CLOUD_TASKS_QUEUE;

    const activation = resolveMonitoredSourceBridge();
    assert.equal(activation.enabled, true);
    assert.ok(activation.bridge);
  });
});
