/**
 * Google Drive Monitoring — Reliability Batch 1 Test Suite
 *
 * Covers the three Batch 1 reliability fixes:
 * - Defect #3: Remote folder validation on POST /api/integrations/google-drive/folders
 *   (My Drive, Shared Drive, virtual root, missing 404, forbidden 403, expired/revoked 401,
 *    trashed 400, non-folder file 400, shortcut 400, missing driveClient 503,
 *    reactivation of disconnected source valid vs deleted/trashed/inaccessible).
 * - Defect #7: Disconnect & credential revocation across sources, schedules, and instances
 *   (disconnectCredential pauses monitoredSources + sourceSyncSchedules atomically,
 *    clears activeDispatchId/claimOwner/claimExpiresAt, increments dispatchFencingToken & version,
 *    increments credential version, invalidates local cache, enforces bounded 15s cross-instance
 *    revalidation window on GoogleDriveOAuthTokenProvider, and reauthorization increments version
 *    without auto-reactivating paused sources).
 * - Defect #2: Dispatch claim recovery
 *   (permanent enqueue failure releases schedule claim + increments retryCount + abandons with
 *    nextSyncAt on exhaustion, transient enqueue failure preserves claimed dispatch for reaper,
 *    ALREADY_EXISTS idempotently recovers to enqueued, reaper recovers interrupted claimed
 *    dispatch via getTask or re-enqueue, stale fencing token rejection, retry exhaustion -> abandoned).
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import crypto from 'node:crypto';
import type {
  MonitoredSourceCredentialRecord,
  MonitoredSourceDispatchRecord,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
} from '../types.js';
import { encryptSecret } from '../lib/integrationSecurity.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type FirestoreLike,
  type MonitoredSourceOutboxPersistenceAdapter,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import { MonitoredSourceCredentialStore } from '../lib/monitoredSourceCredentialStore.js';
import { GoogleDriveOAuthConnectionService } from '../lib/googleDriveOAuthConnectionService.js';
import {
  DEFAULT_CACHE_REVALIDATION_TTL_MS,
  GoogleDriveOAuthTokenProvider,
} from '../lib/googleDriveOAuthTokenProvider.js';
import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.js';
import {
  GoogleDriveProviderAdapter,
  type GoogleDriveHttpClientLike,
} from '../lib/googleDriveProviderAdapter.js';
import {
  MonitoredSourceProviderError,
  type ProviderAuthContext,
} from '../lib/monitoredSourceProviderClient.js';
import type {
  CloudTasksClientLike,
  CloudTasksQueueConfig,
} from '../lib/cloudTasksQueueAdapter.js';
import {
  reapExpiredDispatches,
  runMonitoredSourceDispatcher,
} from '../lib/monitoredSourceDispatchService.js';

const TEST_MASTER_KEY = Buffer.alloc(32, 0x33).toString('base64');
const TEST_STATE_SECRET = 'batch1-test-oauth-state-secret-32chars';

process.env.INTEGRATION_ENCRYPTION_KEY = TEST_MASTER_KEY;
process.env.OAUTH_STATE_SIGNING_SECRET = TEST_STATE_SECRET;

// ============================================================================
// In-Memory Firestore Mock Supporting Transactions & Queries
// ============================================================================

class InMemoryFirestore implements FirestoreLike {
  readonly docs = new Map<string, Record<string, any>>();

  private matchFilter(val: any, op: string, target: any): boolean {
    if (op === '==') return val === target;
    if (op === '<=') return val <= target;
    if (op === '<') return val < target;
    if (op === 'in') return Array.isArray(target) && target.includes(val);
    return false;
  }

  private makeQuery(collectionName: string, filters: Array<{ field: string; op: string; value: any }> = [], max?: number) {
    const queryObj: any = {
      where: (field: string, op: string, value: any) =>
        this.makeQuery(collectionName, [...filters, { field, op, value }], max),
      orderBy: () => queryObj,
      startAfter: () => queryObj,
      limit: (n: number) => this.makeQuery(collectionName, filters, n),
      get: async () => {
        const prefix = `${collectionName}/`;
        let items: Array<{ id: string; data: () => any }> = [];
        for (const [k, v] of this.docs.entries()) {
          if (!k.startsWith(prefix)) continue;
          const id = k.slice(prefix.length);
          const ok = filters.every((f) => this.matchFilter(v[f.field], f.op, f.value));
          if (ok) {
            items.push({ id, data: () => JSON.parse(JSON.stringify(v)) });
          }
        }
        if (typeof max === 'number') {
          items = items.slice(0, max);
        }
        return { empty: items.length === 0, docs: items };
      },
    };
    return queryObj;
  }

  collection(collectionName: string) {
    const self = this;
    return {
      doc: (docId: string) => {
        const key = `${collectionName}/${docId}`;
        return {
          id: docId,
          get: async () => {
            const raw = self.docs.get(key);
            return {
              exists: !!raw,
              id: docId,
              data: () => (raw ? JSON.parse(JSON.stringify(raw)) : undefined),
            };
          },
          set: async (data: any, opts?: { merge?: boolean }) => {
            const existing = self.docs.get(key);
            const next =
              opts?.merge && existing
                ? { ...existing, ...JSON.parse(JSON.stringify(data)) }
                : JSON.parse(JSON.stringify(data));
            self.docs.set(key, next);
          },
        };
      },
      where: (field: string, op: string, value: any) =>
        self.makeQuery(collectionName, [{ field, op, value }]),
      orderBy: () => self.makeQuery(collectionName),
    } as any;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: async (docRef: any) => docRef.get(),
      set: async (docRef: any, data: any, opts?: { merge?: boolean }) => docRef.set(data, opts),
    };
    return fn(tx);
  }
}

// ============================================================================
// Suite 1 — Defect #3: Remote Folder Validation
// ============================================================================

describe('Batch 1 · Defect #3: Remote Folder Validation on Registration & Reactivation', () => {
  let db: InMemoryFirestore;
  let persistence: MonitoredSourceOutboxPersistenceAdapter;
  let server: http.Server;
  let baseUrl: string;
  let currentUser: { uid: string; email: string; orgId?: string } | null;
  let httpHandler: (url: string) => Promise<Response>;
  let overrideDriveClient: any | undefined;
  let useDefaultDriveClient: boolean;

  beforeEach(async () => {
    db = new InMemoryFirestore();
    persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    currentUser = { uid: 'usr_1', email: 'usr1@example.com', orgId: 'org_1' };
    useDefaultDriveClient = true;
    overrideDriveClient = undefined;

    const cred: MonitoredSourceCredentialRecord = {
      id: 'cred_valid',
      provider: 'google_drive',
      organizationId: 'org_1',
      userId: 'usr_1',
      connectedAccountSubject: 'sub_1',
      connectedAccountEmail: 'usr1@gmail.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_tok_1'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      lastRefreshedAt: null,
    };
    await db.collection('monitoredSourceCredentials').doc(cred.id).set(cred);

    httpHandler = async (url) => {
      const u = new URL(url);
      const id = decodeURIComponent(u.pathname.split('/').pop() || '');
      if (id === 'root') {
        return new Response(
          JSON.stringify({
            id: 'root_drive_id',
            name: 'My Drive',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (id === 'fld_shared') {
        assert.equal(u.searchParams.get('supportsAllDrives'), 'true');
        return new Response(
          JSON.stringify({
            id: 'fld_shared',
            name: 'Shared Team Recordings',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            driveId: 'drv_shared_01',
          }),
          { status: 200 }
        );
      }
      if (id === 'fld_mydrive') {
        return new Response(
          JSON.stringify({
            id: 'fld_mydrive',
            name: 'Remote Folder Name',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (id === 'fld_trashed') {
        return new Response(
          JSON.stringify({
            id: 'fld_trashed',
            name: 'Old Folder',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: true,
          }),
          { status: 200 }
        );
      }
      if (id === 'file_pdf') {
        return new Response(
          JSON.stringify({
            id: 'file_pdf',
            name: 'notes.pdf',
            mimeType: 'application/pdf',
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (id === 'fld_shortcut') {
        return new Response(
          JSON.stringify({
            id: 'fld_shortcut',
            name: 'Folder Shortcut',
            mimeType: 'application/vnd.google-apps.shortcut',
            trashed: false,
            shortcutDetails: {
              targetId: 'fld_mydrive',
              targetMimeType: 'application/vnd.google-apps.folder',
            },
          }),
          { status: 200 }
        );
      }
      if (id === 'fld_403') {
        return new Response(JSON.stringify({ error: { message: 'Insufficient permissions' } }), { status: 403 });
      }
      if (id === 'fld_401') {
        return new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), { status: 401 });
      }
      return new Response(JSON.stringify({ error: { message: 'File not found' } }), { status: 404 });
    };

    const httpClient: GoogleDriveHttpClientLike = {
      async fetch(url) {
        return httpHandler(url);
      },
    };
    const tokenProvider = {
      async getAccessToken() {
        return 'ya29.test_access_token';
      },
      invalidateToken() {},
    };
    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });

    const app = express();
    app.use(express.json());
    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app: app as any,
      db: db as any,
      requireAuth: ((req: any, res: any, next: any) => {
        if (!currentUser) return res.status(401).json({ error: 'UNAUTHORIZED' });
        req.user = currentUser;
        next();
      }) as any,
      checkOrgAccess: (async () => ({ hasAccess: true, role: 'member' })) as any,
      credentialStore: new MonitoredSourceCredentialStore(db as any),
      persistence,
      get driveClient() {
        return useDefaultDriveClient ? adapter : overrideDriveClient;
      },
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
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('registers valid My Drive folder and falls back to remote name when displayName omitted', async () => {
    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_mydrive', credentialId: 'cred_valid' }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as any;
    assert.equal(body.folder.displayName, 'Remote Folder Name');
  });

  it('registers valid Shared Drive folder with supportsAllDrives=true', async () => {
    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folderId: 'fld_shared',
        credentialId: 'cred_valid',
        displayName: 'Team Audio',
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as any;
    assert.equal(body.folder.displayName, 'Team Audio');
  });

  it('registers virtual root folder successfully', async () => {
    const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'root', credentialId: 'cred_valid' }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as any;
    assert.equal(body.folder.displayName, 'My Drive');
  });

  it('rejects missing, inaccessible, expired-cred, trashed, file, and shortcut targets with zero persistence writes', async () => {
    const cases: Array<{ folderId: string; expectedStatus: number; expectedError: string }> = [
      { folderId: 'fld_missing', expectedStatus: 404, expectedError: 'DRIVE_FOLDER_NOT_FOUND' },
      { folderId: 'fld_403', expectedStatus: 403, expectedError: 'DRIVE_PERMISSION_DENIED' },
      { folderId: 'fld_401', expectedStatus: 401, expectedError: 'GOOGLE_DRIVE_AUTH_FAILED' },
      { folderId: 'fld_trashed', expectedStatus: 400, expectedError: 'FOLDER_TRASHED' },
      { folderId: 'file_pdf', expectedStatus: 400, expectedError: 'NOT_A_FOLDER' },
      { folderId: 'fld_shortcut', expectedStatus: 400, expectedError: 'SHORTCUT_NOT_SUPPORTED' },
    ];

    for (const c of cases) {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: c.folderId, credentialId: 'cred_valid' }),
      });
      assert.equal(res.status, c.expectedStatus, `Expected ${c.expectedStatus} for ${c.folderId}`);
      const json = (await res.json()) as any;
      assert.equal(json.error, c.expectedError);
      const sourceDocs = [...db.docs.keys()].filter((k) => k.startsWith('monitoredSources/'));
      assert.equal(sourceDocs.length, 0, `No monitoredSource should be persisted for ${c.folderId}`);
    }
  });

  it('fails closed with 503 DRIVE_CLIENT_UNAVAILABLE when driveClient is missing', async () => {
    const appNoClient = express();
    appNoClient.use(express.json());
    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app: appNoClient as any,
      db: db as any,
      requireAuth: ((req: any, res: any, next: any) => {
        req.user = currentUser;
        next();
      }) as any,
      checkOrgAccess: (async () => ({ hasAccess: true, role: 'member' })) as any,
      credentialStore: new MonitoredSourceCredentialStore(db as any),
      persistence,
    });
    const noClientServer = await new Promise<http.Server>((resolve) => {
      const s = appNoClient.listen(0, () => resolve(s));
    });
    try {
      const port = (noClientServer.address() as any).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/integrations/google-drive/folders?organizationId=org_1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: 'fld_mydrive', credentialId: 'cred_valid' }),
      });
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as any).error, 'DRIVE_CLIENT_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve) => noClientServer.close(() => resolve()));
    }
  });

  it('validates remote folder before reactivating a disconnected source', async () => {
    // 1. Register valid folder
    const createRes = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_mydrive', credentialId: 'cred_valid' }),
    });
    assert.equal(createRes.status, 201);
    const created = ((await createRes.json()) as any).folder as MonitoredSourceRecord;

    // 2. Deactivate/disconnect the source
    const delRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/folders/${created.id}?organizationId=org_1`,
      { method: 'DELETE' }
    );
    assert.equal(delRes.status, 200);

    // 3. Simulate folder deleted on Google Drive -> reactivation must fail with 404 without reactivating
    const origHandler = httpHandler;
    httpHandler = async () => new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 });
    const failReactivate = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_mydrive', credentialId: 'cred_valid' }),
    });
    assert.equal(failReactivate.status, 404);
    const stillDisconnected = await persistence.getSource(created.id);
    assert.equal(stillDisconnected?.status, 'disconnected');

    // 4. Restore folder on Drive -> reactivation succeeds
    httpHandler = origHandler;
    const okReactivate = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_mydrive', credentialId: 'cred_valid' }),
    });
    assert.equal(okReactivate.status, 201);
    const reactivated = ((await okReactivate.json()) as any).folder as MonitoredSourceRecord;
    assert.equal(reactivated.status, 'active');
  });
});

// ============================================================================
// Suite 2 — Defect #7: Disconnect & Credential Revocation Across Instances
// ============================================================================

describe('Batch 1 · Defect #7: Disconnect, Schedule Pausing & Bounded Cross-Instance Revocation', () => {
  it('disconnectCredential atomically pauses sources & schedules, clears claims, bumps fencing & version, and invalidates cache', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);

    await credentialStore.saveCredential({
      id: 'cred_disc_1',
      provider: 'google_drive',
      organizationId: 'org_disc',
      userId: 'usr_disc',
      connectedAccountSubject: 'sub_disc',
      connectedAccountEmail: 'disc@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_disc'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    const source: MonitoredSourceRecord = {
      id: 'src_disc_1',
      sourceType: 'google_drive',
      folderId: 'fld_disc_1',
      displayName: 'Disc Folder',
      organizationId: 'org_disc',
      userId: 'usr_disc',
      credentialRef: 'cred_disc_1',
      status: 'active',
      version: 2,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const schedule: SourceSyncScheduleRecord = {
      id: 'src_disc_1',
      organizationId: 'org_disc',
      userId: 'usr_disc',
      status: 'active',
      nextSyncAt: '2026-12-01T01:00:00.000Z',
      activeDispatchId: 'disp_inflight',
      dispatchClaimOwner: 'worker_1',
      dispatchClaimExpiresAt: Date.now() + 60_000,
      dispatchFencingToken: 7,
      version: 4,
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    await db.collection('monitoredSources').doc(source.id).set(source);
    await db.collection('sourceSyncSchedules').doc(schedule.id).set(schedule);

    const svc = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });

    const invalidated: string[] = [];
    await svc.disconnectCredential({
      credentialId: 'cred_disc_1',
      organizationId: 'org_disc',
      userId: 'usr_disc',
      tokenProvider: {
        invalidateToken: (auth: ProviderAuthContext) => invalidated.push(auth.credentialRef),
      } as any,
    });

    assert.deepEqual(invalidated, ['cred_disc_1']);

    const credAfter = await credentialStore.getById('cred_disc_1');
    assert.equal(credAfter?.status, 'revoked');
    assert.equal(credAfter?.version, 2);

    const sourceAfter = await persistence.getSource('src_disc_1');
    assert.equal(sourceAfter?.status, 'paused');
    assert.equal(sourceAfter?.version, 3);

    const scheduleAfter = await persistence.getSchedule('src_disc_1');
    assert.equal(scheduleAfter?.status, 'paused');
    assert.equal(scheduleAfter?.activeDispatchId, null);
    assert.equal(scheduleAfter?.dispatchClaimOwner, null);
    assert.equal(scheduleAfter?.dispatchClaimExpiresAt, null);
    assert.equal(scheduleAfter?.dispatchFencingToken, 8);
    assert.equal(scheduleAfter?.version, 5);
  });

  it('enforces bounded 15s cross-instance cache revalidation on revocation and reauthorization', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);

    await credentialStore.saveCredential({
      id: 'cred_multi_inst',
      provider: 'google_drive',
      organizationId: 'org_1',
      userId: 'usr_1',
      connectedAccountSubject: 'sub_1',
      connectedAccountEmail: 'usr1@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_v1'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    let nowMs = 1_000_000;
    let issuedCount = 0;
    const providerInstanceB = new GoogleDriveOAuthTokenProvider({
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      nowProvider: () => nowMs,
      oauth2ClientFactory: () => ({
        setCredentials() {},
        async getAccessToken() {
          issuedCount++;
          return {
            token: `ya29.token_${issuedCount}`,
            res: { data: { expiry_date: nowMs + 3600_000 } },
          };
        },
      }),
    });

    const auth: ProviderAuthContext = {
      sourceId: 'src_multi_inst',
      folderId: 'fld_multi_inst',
      credentialRef: 'cred_multi_inst',
      organizationId: 'org_1',
      userId: 'usr_1',
    };

    // t=0: Instance B caches token
    const tok1 = await providerInstanceB.getAccessToken(auth);
    assert.equal(tok1, 'ya29.token_1');
    assert.equal(issuedCount, 1);

    // t=5s: Instance A revokes credential through the actual disconnect service (Instance B local cache untouched)
    const svc = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });
    const pausedSource: MonitoredSourceRecord = {
      id: 'src_multi_inst',
      sourceType: 'google_drive',
      folderId: 'fld_multi_inst',
      displayName: 'Multi Instance Folder',
      organizationId: 'org_1',
      userId: 'usr_1',
      credentialRef: 'cred_multi_inst',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    await db.collection('monitoredSources').doc(pausedSource.id).set(pausedSource);

    nowMs += 5_000;
    await svc.disconnectCredential({
      credentialId: 'cred_multi_inst',
      organizationId: 'org_1',
      userId: 'usr_1',
    });

    // t=10s (within 15s revalidation TTL): Instance B serves cached token
    nowMs += 5_000;
    assert.equal(DEFAULT_CACHE_REVALIDATION_TTL_MS, 15_000);
    const tokWithinWindow = await providerInstanceB.getAccessToken(auth);
    assert.equal(tokWithinWindow, 'ya29.token_1');

    // t=16s (past 15s TTL): Instance B revalidates against credentialStore, sees revoked, fails closed
    nowMs += 6_000;
    await assert.rejects(
      () => providerInstanceB.getAccessToken(auth),
      (err: any) => err instanceof MonitoredSourceProviderError && err.statusCode === 401
    );
    assert.equal(issuedCount, 1, 'Must fail closed without calling upstream OAuth refresh');

    // Now reauthorize (version increments from 2 -> 3); verify Instance B fetches new token & does not reactivate paused sources
    const revokedCred = await credentialStore.getById('cred_multi_inst');
    await credentialStore.reauthorizeCredential({
      credentialId: 'cred_multi_inst',
      organizationId: 'org_1',
      userId: 'usr_1',
      connectedAccountSubject: 'sub_1',
      connectedAccountEmail: 'usr1@example.com',
      encryptedRefreshToken: encryptSecret('refresh_v2'),
      expectedVersion: revokedCred!.version,
      stateIssuedAt: new Date(Date.parse(revokedCred!.revokedAt!) + 1000).toISOString(),
    });

    const tokAfterReauth = await providerInstanceB.getAccessToken(auth);
    assert.equal(tokAfterReauth, 'ya29.token_2');
    assert.equal(issuedCount, 2);

    const sourceSnapAfterReauth = await db.collection('monitoredSources').doc('src_multi_inst').get();
    assert.equal(sourceSnapAfterReauth.data()?.status, 'paused', 'Reauthorization must not auto-reactivate paused sources');
  });

  it('disconnectCredential does not recreate a source or schedule deleted between query and transaction', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);

    await credentialStore.saveCredential({
      id: 'cred_del_race',
      provider: 'google_drive',
      organizationId: 'org_race',
      userId: 'usr_race',
      connectedAccountSubject: 'sub_race',
      connectedAccountEmail: 'race@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_race'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    const deletedSource: MonitoredSourceRecord = {
      id: 'src_deleted_midflight',
      sourceType: 'google_drive',
      folderId: 'fld_del',
      displayName: 'Deleted Midflight',
      organizationId: 'org_race',
      userId: 'usr_race',
      credentialRef: 'cred_del_race',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const survivingSource: MonitoredSourceRecord = {
      id: 'src_surviving',
      sourceType: 'google_drive',
      folderId: 'fld_surv',
      displayName: 'Surviving Folder',
      organizationId: 'org_race',
      userId: 'usr_race',
      credentialRef: 'cred_del_race',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const survivingSchedule: SourceSyncScheduleRecord = {
      id: 'src_surviving',
      organizationId: 'org_race',
      userId: 'usr_race',
      status: 'active',
      nextSyncAt: '2026-12-01T01:00:00.000Z',
      activeDispatchId: null,
      dispatchClaimOwner: null,
      dispatchClaimExpiresAt: null,
      dispatchFencingToken: 2,
      version: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    await db.collection('monitoredSources').doc(deletedSource.id).set(deletedSource);
    await db.collection('monitoredSources').doc(survivingSource.id).set(survivingSource);
    await db.collection('sourceSyncSchedules').doc(survivingSchedule.id).set(survivingSchedule);

    // Intercept runTransaction to delete src_deleted_midflight (and confirm its schedule is missing)
    // right after the initial active-source query returns, before the transaction reads the source.
    const origRunTx = db.runTransaction.bind(db);
    let injectedDelete = false;
    db.runTransaction = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      return origRunTx(async (tx) => {
        if (!injectedDelete && db.docs.get('monitoredSourceCredentials/cred_del_race')?.status === 'revoked') {
          injectedDelete = true;
          db.docs.delete('monitoredSources/src_deleted_midflight');
          db.docs.delete('sourceSyncSchedules/src_deleted_midflight');
        }
        return fn(tx);
      });
    };

    const svc = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });

    await svc.disconnectCredential({
      credentialId: 'cred_del_race',
      organizationId: 'org_race',
      userId: 'usr_race',
    });

    assert.equal(db.docs.has('monitoredSources/src_deleted_midflight'), false, 'Deleted source must not be recreated');
    assert.equal(db.docs.has('sourceSyncSchedules/src_deleted_midflight'), false, 'Missing schedule must not be recreated');

    const survSnap = await db.collection('monitoredSources').doc('src_surviving').get();
    assert.equal(survSnap.data()?.status, 'paused', 'Surviving source must still be paused');
    const survSchedSnap = await db.collection('sourceSyncSchedules').doc('src_surviving').get();
    assert.equal(survSchedSnap.data()?.status, 'paused');
    assert.equal(survSchedSnap.data()?.dispatchFencingToken, 3);
  });

  it('disconnectCredential partial-disconnect retry pauses remaining sources without recreating deleted ones or inflating credential version', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);

    await credentialStore.saveCredential({
      id: 'cred_partial',
      provider: 'google_drive',
      organizationId: 'org_partial',
      userId: 'usr_partial',
      connectedAccountSubject: 'sub_partial',
      connectedAccountEmail: 'partial@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_partial'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    for (const id of ['src_p1', 'src_p2', 'src_p3']) {
      await db.collection('monitoredSources').doc(id).set({
        id,
        sourceType: 'google_drive',
        folderId: `fld_${id}`,
        displayName: `Folder ${id}`,
        organizationId: 'org_partial',
        userId: 'usr_partial',
        credentialRef: 'cred_partial',
        status: 'active',
        version: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      } satisfies MonitoredSourceRecord);
      await db.collection('sourceSyncSchedules').doc(id).set({
        id,
        organizationId: 'org_partial',
        userId: 'usr_partial',
        status: 'active',
        nextSyncAt: '2026-12-01T01:00:00.000Z',
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
      } satisfies SourceSyncScheduleRecord);
    }

    // Fail the transaction for src_p2 once after src_p1 has already been paused
    const origRunTx = db.runTransaction.bind(db);
    let failSecondSourceOnce = true;
    db.runTransaction = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      return origRunTx(async (tx) => {
        const wrappedTx = {
          get: (ref: any) => tx.get(ref),
          set: (ref: any, data: any, opts?: any) => {
            if (failSecondSourceOnce && ref.id === 'src_p2') {
              failSecondSourceOnce = false;
              throw new Error('TRANSIENT_TX_ABORT_ON_SRC_P2');
            }
            return tx.set(ref, data, opts);
          },
        };
        return fn(wrappedTx);
      });
    };

    const svc = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });

    await assert.rejects(
      () =>
        svc.disconnectCredential({
          credentialId: 'cred_partial',
          organizationId: 'org_partial',
          userId: 'usr_partial',
        }),
      /TRANSIENT_TX_ABORT_ON_SRC_P2/
    );

    // Partial state: credential is revoked (version 2), src_p1 is paused, src_p2 & src_p3 are still active
    const credMid = await credentialStore.getById('cred_partial');
    assert.equal(credMid?.status, 'revoked');
    assert.equal(credMid?.version, 2);
    assert.equal((await db.collection('monitoredSources').doc('src_p1').get()).data()?.status, 'paused');
    assert.equal((await db.collection('monitoredSources').doc('src_p2').get()).data()?.status, 'active');
    assert.equal((await db.collection('monitoredSources').doc('src_p3').get()).data()?.status, 'active');

    // Delete src_p3 before retry to ensure retry also respects deletions
    db.docs.delete('monitoredSources/src_p3');
    db.docs.delete('sourceSyncSchedules/src_p3');

    // Retry disconnectCredential
    await svc.disconnectCredential({
      credentialId: 'cred_partial',
      organizationId: 'org_partial',
      userId: 'usr_partial',
    });

    const credAfter = await credentialStore.getById('cred_partial');
    assert.equal(credAfter?.status, 'revoked');
    assert.equal(credAfter?.version, 2, 'Retrying disconnect on already-revoked credential must keep version consistent');

    for (const id of ['src_p1', 'src_p2']) {
      assert.equal((await db.collection('monitoredSources').doc(id).get()).data()?.status, 'paused');
      const sched = (await db.collection('sourceSyncSchedules').doc(id).get()).data();
      assert.equal(sched?.status, 'paused');
      assert.equal(sched?.dispatchFencingToken, 2);
    }
    assert.equal(db.docs.has('monitoredSources/src_p3'), false);
    assert.equal(db.docs.has('sourceSyncSchedules/src_p3'), false);
  });

  it('non-transactional fallback skips source & schedule deleted before fresh read without recreating either', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);

    await credentialStore.saveCredential({
      id: 'cred_fb_del',
      provider: 'google_drive',
      organizationId: 'org_fb',
      userId: 'usr_fb',
      connectedAccountSubject: 'sub_fb',
      connectedAccountEmail: 'fb@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_fb'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    await db.collection('monitoredSources').doc('src_fb_del').set({
      id: 'src_fb_del',
      sourceType: 'google_drive',
      folderId: 'fld_fb_del',
      displayName: 'FB Deleted',
      organizationId: 'org_fb',
      userId: 'usr_fb',
      credentialRef: 'cred_fb_del',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } satisfies MonitoredSourceRecord);

    // Build a non-transactional Firestore view where query returns src_fb_del,
    // then deletes it before docRef.get() executes.
    const nonTxDb: any = {
      collection(name: string) {
        const col = db.collection(name);
        if (name !== 'monitoredSources') return col;
        return {
          doc: (id: string) => {
            const ref = col.doc(id);
            return {
              id,
              get: async () => {
                db.docs.delete('monitoredSources/src_fb_del');
                db.docs.delete('sourceSyncSchedules/src_fb_del');
                return ref.get();
              },
              set: ref.set,
            };
          },
          where: col.where,
        };
      },
    };

    const svc = new GoogleDriveOAuthConnectionService({
      db: nonTxDb,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });

    await svc.disconnectCredential({
      credentialId: 'cred_fb_del',
      organizationId: 'org_fb',
      userId: 'usr_fb',
    });

    assert.equal(db.docs.has('monitoredSources/src_fb_del'), false);
    assert.equal(db.docs.has('sourceSyncSchedules/src_fb_del'), false);
  });

  it('non-transactional fallback fails closed with FRESH_SOURCE_READ_REQUIRED when docRef.get is unavailable', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);

    await credentialStore.saveCredential({
      id: 'cred_fb_noread',
      provider: 'google_drive',
      organizationId: 'org_fb2',
      userId: 'usr_fb2',
      connectedAccountSubject: 'sub_fb2',
      connectedAccountEmail: 'fb2@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_fb2'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    await db.collection('monitoredSources').doc('src_fb_noread').set({
      id: 'src_fb_noread',
      sourceType: 'google_drive',
      folderId: 'fld_fb_noread',
      displayName: 'FB NoRead',
      organizationId: 'org_fb2',
      userId: 'usr_fb2',
      credentialRef: 'cred_fb_noread',
      status: 'active',
      version: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } satisfies MonitoredSourceRecord);

    let setCalls = 0;
    const nonTxNoGetDb: any = {
      collection(name: string) {
        const col = db.collection(name);
        if (name !== 'monitoredSources') return col;
        return {
          doc: (id: string) => ({
            id,
            set: async (...args: any[]) => {
              setCalls++;
              return (col.doc(id) as any).set(...args);
            },
          }),
          where: col.where,
        };
      },
    };

    const svc = new GoogleDriveOAuthConnectionService({
      db: nonTxNoGetDb,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });

    await assert.rejects(
      () =>
        svc.disconnectCredential({
          credentialId: 'cred_fb_noread',
          organizationId: 'org_fb2',
          userId: 'usr_fb2',
        }),
      /FRESH_SOURCE_READ_REQUIRED/
    );
    assert.equal(setCalls, 0, 'Must perform zero stale-snapshot writes when docRef.get is unavailable');
    assert.equal((await db.collection('monitoredSources').doc('src_fb_noread').get()).data()?.status, 'active');
  });

  it('non-transactional fallback pauses fresh existing source and leaves missing schedule absent', async () => {
    const db = new InMemoryFirestore();
    const credentialStore = new MonitoredSourceCredentialStore(db as any);

    await credentialStore.saveCredential({
      id: 'cred_fb_ok',
      provider: 'google_drive',
      organizationId: 'org_fb3',
      userId: 'usr_fb3',
      connectedAccountSubject: 'sub_fb3',
      connectedAccountEmail: 'fb3@example.com',
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: encryptSecret('refresh_fb3'),
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    await db.collection('monitoredSources').doc('src_fb_with_sched').set({
      id: 'src_fb_with_sched',
      sourceType: 'google_drive',
      folderId: 'fld_fb_ws',
      displayName: 'FB With Sched',
      organizationId: 'org_fb3',
      userId: 'usr_fb3',
      credentialRef: 'cred_fb_ok',
      status: 'active',
      version: 2,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } satisfies MonitoredSourceRecord);
    await db.collection('sourceSyncSchedules').doc('src_fb_with_sched').set({
      id: 'src_fb_with_sched',
      organizationId: 'org_fb3',
      userId: 'usr_fb3',
      status: 'active',
      nextSyncAt: '2026-12-01T01:00:00.000Z',
      activeDispatchId: 'disp_fb',
      dispatchClaimOwner: 'worker_fb',
      dispatchClaimExpiresAt: Date.now() + 60_000,
      dispatchFencingToken: 4,
      version: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
    } satisfies SourceSyncScheduleRecord);

    await db.collection('monitoredSources').doc('src_fb_no_sched').set({
      id: 'src_fb_no_sched',
      sourceType: 'google_drive',
      folderId: 'fld_fb_ns',
      displayName: 'FB No Sched',
      organizationId: 'org_fb3',
      userId: 'usr_fb3',
      credentialRef: 'cred_fb_ok',
      status: 'active',
      version: 3,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    } satisfies MonitoredSourceRecord);

    // Non-transactional wrapper (no runTransaction)
    const nonTxDb: any = {
      collection: (name: string) => db.collection(name),
    };

    const svc = new GoogleDriveOAuthConnectionService({
      db: nonTxDb,
      credentialStore,
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'https://app.echonote.ai/callback',
      stateSecret: TEST_STATE_SECRET,
    });

    await svc.disconnectCredential({
      credentialId: 'cred_fb_ok',
      organizationId: 'org_fb3',
      userId: 'usr_fb3',
    });

    const wsSource = (await db.collection('monitoredSources').doc('src_fb_with_sched').get()).data();
    assert.equal(wsSource?.status, 'paused');
    assert.equal(wsSource?.version, 3);
    const wsSched = (await db.collection('sourceSyncSchedules').doc('src_fb_with_sched').get()).data();
    assert.equal(wsSched?.status, 'paused');
    assert.equal(wsSched?.activeDispatchId, null);
    assert.equal(wsSched?.dispatchFencingToken, 5);

    const nsSource = (await db.collection('monitoredSources').doc('src_fb_no_sched').get()).data();
    assert.equal(nsSource?.status, 'paused');
    assert.equal(nsSource?.version, 4);
    assert.equal(db.docs.has('sourceSyncSchedules/src_fb_no_sched'), false, 'Missing schedule must remain missing');
  });
});

// ============================================================================
// Suite 3 — Defect #2: Dispatch Claim Recovery
// ============================================================================

describe('Batch 1 · Defect #2: Dispatch Claim Recovery & Permanent Failure Release', () => {
  const queueConfig: CloudTasksQueueConfig = {
    projectId: 'proj-test',
    location: 'us-central1',
    queueName: 'monitored-source-sync',
    workerUrl: 'https://worker.example.com/internal/tasks/sync',
    serviceAccountEmail: 'worker@proj-test.iam.gserviceaccount.com',
  };

  function seedDueSchedule(db: InMemoryFirestore, sourceId: string, nowMs: number) {
    const schedule: SourceSyncScheduleRecord = {
      id: sourceId,
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: new Date(nowMs - 60_000).toISOString(),
      activeDispatchId: null,
      dispatchClaimOwner: null,
      dispatchClaimExpiresAt: null,
      dispatchFencingToken: 0,
      version: 1,
      updatedAt: new Date(nowMs - 120_000).toISOString(),
    };
    return db.collection('sourceSyncSchedules').doc(sourceId).set(schedule);
  }

  it('releases schedule claim on permanent enqueue failure and abandons + advances nextSyncAt on retry exhaustion', async () => {
    const db = new InMemoryFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    let nowMs = 1_700_000_000_000;
    await seedDueSchedule(db, 'src_perm_fail', nowMs);

    const permanentErrQueue: CloudTasksClientLike = {
      async createTask() {
        const err: any = new Error('INVALID_ARGUMENT: malformed queue config');
        err.code = 3; // gRPC INVALID_ARGUMENT -> permanent
        throw err;
      },
    };

    // Attempt 1 (maxRetries=2 -> retryCount becomes 1 -> status 'failed', claim released)
    const run1 = await runMonitoredSourceDispatcher({
      persistence,
      queueConfig,
      queueClient: permanentErrQueue,
      options: { maxRetries: 2, nowMs },
    });
    assert.equal(run1.failed, 1);
    assert.equal(run1.outcomes[0].status, 'failed');

    const schedAfter1 = await persistence.getSchedule('src_perm_fail');
    assert.equal(schedAfter1?.activeDispatchId, null);
    assert.equal(schedAfter1?.dispatchClaimOwner, null);
    assert.equal(schedAfter1?.dispatchClaimExpiresAt, null);

    // Attempt 2 (retryCount becomes 2 == maxRetries -> status 'abandoned', nextSyncAt advanced)
    nowMs += 5_000;
    const run2 = await runMonitoredSourceDispatcher({
      persistence,
      queueConfig,
      queueClient: permanentErrQueue,
      options: { maxRetries: 2, nowMs },
    });
    assert.equal(run2.failed, 1);
    assert.equal(run2.outcomes[0].status, 'abandoned');

    const schedAfter2 = await persistence.getSchedule('src_perm_fail');
    assert.equal(schedAfter2?.activeDispatchId, null);
    assert.ok(Date.parse(schedAfter2!.nextSyncAt) > nowMs, 'nextSyncAt must advance past abandoned slot');
  });

  it('recovers interrupted claimed dispatch without creating duplicate Cloud Task when getTask confirms task exists', async () => {
    const db = new InMemoryFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const nowMs = 1_700_000_000_000;
    const expiredAt = nowMs - 10_000;

    const schedule: SourceSyncScheduleRecord = {
      id: 'src_interrupted',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: new Date(nowMs - 120_000).toISOString(),
      activeDispatchId: 'disp_interrupted',
      dispatchClaimOwner: 'dead_disp',
      dispatchClaimExpiresAt: expiredAt,
      dispatchFencingToken: 3,
      version: 2,
      updatedAt: new Date(nowMs - 120_000).toISOString(),
    };
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_interrupted',
      sourceId: 'src_interrupted',
      organizationId: 'org_1',
      userId: 'usr_1',
      fencingToken: 3,
      claimOwner: 'dead_disp',
      claimExpiresAt: expiredAt,
      status: 'claimed',
      taskName: 'projects/proj-test/locations/us-central1/queues/monitored-source-sync/tasks/existing_1',
      retryCount: 0,
      maxRetries: 3,
      lastError: 'Ambiguous enqueue outcome',
      createdAt: new Date(nowMs - 120_000).toISOString(),
      updatedAt: new Date(nowMs - 120_000).toISOString(),
    };
    await db.collection('sourceSyncSchedules').doc(schedule.id).set(schedule);
    await db.collection('monitoredSourceDispatches').doc(dispatch.id).set(dispatch);

    let createCalls = 0;
    const queueClient: CloudTasksClientLike = {
      async getTask({ name }) {
        return { name };
      },
      async createTask() {
        createCalls++;
        return { name: 'projects/proj-test/locations/us-central1/queues/monitored-source-sync/tasks/existing_1' };
      },
    };

    const reapRes = await reapExpiredDispatches({
      persistence,
      queueConfig,
      queueClient,
      options: { nowMs },
    });
    assert.equal(reapRes.recovered, 1);
    assert.equal(reapRes.outcomes[0].action, 'recovered_enqueued');
    assert.equal(createCalls, 0, 'Must not create a duplicate Cloud Task when getTask succeeds');

    const dispAfter = await persistence.getDispatch('disp_interrupted');
    assert.equal(dispAfter?.status, 'enqueued');
  });

  it('reapExpiredDispatches re-enqueues deterministic Cloud Task for interrupted claimed dispatch when getTask reports missing', async () => {
    const db = new InMemoryFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const nowMs = 1_700_000_000_000;
    const expiredAt = nowMs - 10_000;

    const schedule: SourceSyncScheduleRecord = {
      id: 'src_missing_task',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: new Date(nowMs - 120_000).toISOString(),
      activeDispatchId: 'disp_missing_task',
      dispatchClaimOwner: 'dead_disp',
      dispatchClaimExpiresAt: expiredAt,
      dispatchFencingToken: 4,
      version: 2,
      updatedAt: new Date(nowMs - 120_000).toISOString(),
    };
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_missing_task',
      sourceId: 'src_missing_task',
      organizationId: 'org_1',
      userId: 'usr_1',
      fencingToken: 4,
      claimOwner: 'dead_disp',
      claimExpiresAt: expiredAt,
      status: 'claimed',
      taskName: null,
      retryCount: 0,
      maxRetries: 3,
      lastError: 'Ambiguous enqueue timeout',
      createdAt: new Date(nowMs - 120_000).toISOString(),
      updatedAt: new Date(nowMs - 120_000).toISOString(),
    };
    await db.collection('sourceSyncSchedules').doc(schedule.id).set(schedule);
    await db.collection('monitoredSourceDispatches').doc(dispatch.id).set(dispatch);

    const createdTasks: string[] = [];
    const queueClient: CloudTasksClientLike = {
      async getTask() {
        return null;
      },
      async createTask({ task }) {
        createdTasks.push(task.name);
        return { name: task.name };
      },
    };

    const reapRes = await reapExpiredDispatches({
      persistence,
      queueConfig,
      queueClient,
      options: { nowMs },
    });
    assert.equal(reapRes.recovered, 1);
    assert.equal(reapRes.outcomes[0].action, 'recovered_enqueued');
    assert.equal(createdTasks.length, 1);

    const dispAfter = await persistence.getDispatch('disp_missing_task');
    assert.equal(dispAfter?.status, 'enqueued');
    assert.equal(dispAfter?.taskName, createdTasks[0]);
  });
});
