/**
 * Phase 2, Step C.5B.5.4.4: Monitored Folder CRUD & Authorization Routes Regression Suite
 *
 * Verifies:
 * 1. Create / Register Monitored Folder:
 *    - Authorized user registers a folder with valid active credential (HTTP 201)
 *    - Schedule record atomically created in sourceSyncSchedules with status: active
 *    - Audit event recorded with authenticated actor attribution
 *    - Unauthenticated requests rejected with HTTP 401
 *    - Missing or disabled/revoked membership rejected with HTTP 403
 *    - Invalid folderId (empty, too long, path traversal '..') rejected with HTTP 400
 *    - Missing credential reference rejected with HTTP 400
 *    - Inactive (revoked/expired) credential rejected with HTTP 400
 *    - Foreign tenant credential rejected with HTTP 404 (existence masking)
 *    - Member attempting to use another member's credential rejected with HTTP 403
 *    - Strict caller-ownership enforced: organization owners/admins CANNOT register folders using another member's credential (HTTP 403)
 *    - Duplicate folder registration in the same workspace rejected with HTTP 409
 *    - Zero secrets/tokens exposed in response body
 * 2. List Monitored Folders:
 *    - Authorized user lists folders in personal workspace
 *    - Authorized member lists own folders in organization workspace
 *    - Organization admin/owner lists all folders in organization workspace
 *    - Cross-tenant folder isolation strictly enforced
 *    - Inactive membership rejected with HTTP 403
 *    - Disconnected/deleted folders excluded by default unless includeDisconnected=true
 * 3. Retrieve Individual Monitored Folder:
 *    - Folder owner can retrieve folder metadata (HTTP 200)
 *    - Organization admin can retrieve member's folder in same organization (HTTP 200)
 *    - Regular member cannot retrieve another member's folder (HTTP 403)
 *    - Foreign tenant folder query returns HTTP 404 (existence masking)
 *    - Inactive membership returns HTTP 403
 * 4. Pause Monitoring:
 *    - Folder owner can pause active folder (HTTP 200)
 *    - Source status becomes 'paused', schedule status becomes 'paused'
 *    - Paused folder excluded from future dispatcher runs (listActiveSchedulesDue)
 *    - Organization admin can pause member's folder (HTTP 200)
 *    - Regular member cannot pause another member's folder (HTTP 403)
 *    - Idempotent: already paused folder returns HTTP 200
 *    - Deactivated/deleted folder cannot be paused (HTTP 400)
 *    - Audit event recorded for pause action
 * 5. Resume Monitoring:
 *    - Folder owner can resume paused folder (HTTP 200)
 *    - Source status becomes 'active', schedule status becomes 'active'
 *    - Resumed folder becomes eligible for future dispatcher runs
 *    - Fails closed if underlying credential is revoked or disconnected (HTTP 400)
 *    - Fails closed if underlying credential was deleted (HTTP 400)
 *    - Regular member cannot resume another member's folder (HTTP 403)
 *    - Idempotent: already active folder returns HTTP 200
 *    - Deactivated/deleted folder cannot be resumed (HTTP 400)
 *    - Audit event recorded for resume action
 * 6. Delete / Deactivate Monitored Folder:
 *    - Folder owner can safely deactivate folder (HTTP 200)
 *    - Source status becomes 'disconnected', schedule status becomes 'disabled'
 *    - Historical records and underlying OAuth credential remain intact (not deleted)
 *    - Excluded from future dispatcher runs
 *    - Stale / in-progress sync worker skips deactivated folder (processMonitoredSourceSyncTask)
 *    - Regular member cannot delete another member's folder (HTTP 403)
 *    - Foreign tenant folder returns HTTP 404 (existence masking)
 *    - Idempotent: already deactivated folder returns HTTP 200
 *    - Audit event recorded for delete action
 * 7. Zero-Side-Effect Guarantees:
 *    - Rejected requests produce zero folder mutations, zero credential mutations,
 *      zero audit events, and zero schedule mutations
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express, { Express, Request, Response, NextFunction } from 'express';

import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.js';
import {
  GoogleDriveOAuthConnectionService,
  type OAuth2ClientLike,
} from '../lib/googleDriveOAuthConnectionService.js';
import {
  MonitoredSourceCredentialStore,
  CREDENTIALS_COLLECTION,
} from '../lib/monitoredSourceCredentialStore.js';
import {
  GoogleDriveOAuthTokenProvider,
} from '../lib/googleDriveOAuthTokenProvider.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type MonitoredSourceOutboxPersistenceAdapter,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  processMonitoredSourceSyncTask,
} from '../lib/monitoredSourceDispatchService.js';
import type {
  MonitoredSourceRecord,
  MonitoredSourceCredentialRecord,
  SourceSyncScheduleRecord,
  MonitoredSourceDispatchRecord,
  MonitoredSourceImportAttempt,
  MonitoredSourceDiscoveryRecord,
} from '../types.js';
import type { FirestoreLike } from '../lib/monitoredSourceFirestoreAdapter.js';

// ============================================================================
// 1. Instrumentation Types and Test Doubles
// ============================================================================

export interface FirestoreOperationCounters {
  queryReads: number;
  docReads: number;
  membershipReads: number;
  credentialReads: number;
  sourceReads: number;
  scheduleReads: number;
  docWrites: number;
  docDeletes: number;
  transactions: number;
  totalReads: number;
  totalWrites: number;
  conflictCount: number;
  retryCount: number;
}

export class InstrumentedMockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();
  docVersions = new Map<string, number>();
  queryReadCount = 0;
  docReadCount = 0;
  membershipReadCount = 0;
  credentialReadCount = 0;
  sourceReadCount = 0;
  scheduleReadCount = 0;
  docWriteCount = 0;
  docDeleteCount = 0;
  transactionCount = 0;
  conflictCount = 0;
  retryCount = 0;
  public enforceReadBeforeWrite: boolean = true;

  private commitLock: Promise<void> = Promise.resolve();
  public onTransactionAttempt?: (attempt: number, tx: any) => Promise<void> | void;
  public onDocRead?: (path: string, tx: any) => Promise<void> | void;

  getSnapshot(): FirestoreOperationCounters {
    return {
      queryReads: this.queryReadCount,
      docReads: this.docReadCount,
      membershipReads: this.membershipReadCount,
      credentialReads: this.credentialReadCount,
      sourceReads: this.sourceReadCount,
      scheduleReads: this.scheduleReadCount,
      docWrites: this.docWriteCount,
      docDeletes: this.docDeleteCount,
      transactions: this.transactionCount,
      totalReads: this.queryReadCount + this.docReadCount,
      totalWrites: this.docWriteCount + this.docDeleteCount,
      conflictCount: this.conflictCount,
      retryCount: this.retryCount,
    };
  }

  resetCounters(): void {
    this.queryReadCount = 0;
    this.docReadCount = 0;
    this.membershipReadCount = 0;
    this.credentialReadCount = 0;
    this.sourceReadCount = 0;
    this.scheduleReadCount = 0;
    this.docWriteCount = 0;
    this.docDeleteCount = 0;
    this.transactionCount = 0;
    this.conflictCount = 0;
    this.retryCount = 0;
    this.onTransactionAttempt = undefined;
    this.onDocRead = undefined;
  }

  private incrementDocVersion(path: string): number {
    const current = this.docVersions.get(path) || 0;
    const next = current + 1;
    this.docVersions.set(path, next);
    return next;
  }

  private trackReadPath(p: string) {
    this.docReadCount++;
    if (p.startsWith('organizations') || p.startsWith('orgMembers')) {
      this.membershipReadCount++;
    } else if (p.startsWith(CREDENTIALS_COLLECTION)) {
      this.credentialReadCount++;
    } else if (p.startsWith('monitoredSources')) {
      this.sourceReadCount++;
    } else if (p.startsWith('sourceSyncSchedules')) {
      this.scheduleReadCount++;
    }
  }

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          id,
          path,
          get: async () => {
            this.trackReadPath(path);
            const data = this.docs.get(path);
            return {
              id,
              path,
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
            this.incrementDocVersion(path);
          },
          delete: async () => {
            this.docDeleteCount++;
            this.docs.delete(path);
            this.incrementDocVersion(path);
          },
          collection: (subName: string) => this.collection(`${path}/${subName}`),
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
    const maxRetries = 5;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      this.transactionCount++;
      const readVersions = new Map<string, number>();
      const pendingWrites = new Map<string, Record<string, any>>();
      const pendingDeletes = new Set<string>();
      let hasWrittenInAttempt = false;

      const tx = {
        get: async (docRef: { path: string }) => {
          if (this.enforceReadBeforeWrite && hasWrittenInAttempt) {
            const err: any = new Error(
              `Firestore transaction read-after-write violation: Cannot read "${docRef.path}" after write operations have started. Firestore requires all reads before writes.`
            );
            err.code = 'READ_AFTER_WRITE';
            throw err;
          }
          this.trackReadPath(docRef.path);
          if (!readVersions.has(docRef.path)) {
            readVersions.set(docRef.path, this.docVersions.get(docRef.path) || 0);
          }
          const data = this.docs.get(docRef.path);
          if (this.onDocRead) {
            await this.onDocRead(docRef.path, tx);
          }
          return {
            id: docRef.path.split('/').pop() || '',
            path: docRef.path,
            exists: Boolean(data),
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set: (docRef: { path: string }, data: Record<string, any>, options?: { merge?: boolean }) => {
          hasWrittenInAttempt = true;
          this.docWriteCount++;
          if (options?.merge) {
            const existing = pendingWrites.get(docRef.path) ?? this.docs.get(docRef.path) ?? {};
            pendingWrites.set(docRef.path, structuredClone({ ...existing, ...data }));
          } else {
            pendingWrites.set(docRef.path, structuredClone(data));
          }
        },
        delete: (docRef: { path: string }) => {
          hasWrittenInAttempt = true;
          this.docDeleteCount++;
          pendingDeletes.add(docRef.path);
        },
      };

      if (this.onTransactionAttempt) {
        await this.onTransactionAttempt(attempt, tx);
      }

      const result = await fn(tx);

      // Commit phase: acquire brief commit lock to validate OCC and apply mutations
      const prevCommit = this.commitLock;
      let releaseCommit = () => {};
      this.commitLock = new Promise<void>((res) => { releaseCommit = res; });
      await prevCommit;

      let conflict = false;
      try {
        for (const [p, readVer] of readVersions.entries()) {
          const currentVer = this.docVersions.get(p) || 0;
          if (currentVer !== readVer) {
            conflict = true;
            break;
          }
        }

        if (conflict) {
          this.conflictCount++;
          if (attempt < maxRetries) {
            this.retryCount++;
            continue;
          }
          const err: any = new Error('Transaction contention: document modified concurrently.');
          err.code = 10;
          throw err;
        }

        // Apply mutations
        for (const [p, d] of pendingWrites.entries()) {
          this.docs.set(p, d);
          this.incrementDocVersion(p);
        }
        for (const p of pendingDeletes) {
          this.docs.delete(p);
          this.incrementDocVersion(p);
        }

        return result;
      } finally {
        releaseCommit();
      }
    }
    throw new Error('Transaction contention: exceeded max retries.');
  }
}

// Mock OAuth2Client
export class MockOAuth2Client implements OAuth2ClientLike {
  public getTokenCallCount = 0;
  generateAuthUrl(options: any): string {
    return `https://accounts.google.com/o/oauth2/v2/auth?client_id=mock_client_id&state=${options.state}`;
  }
  async getToken(code: string): Promise<{ tokens: any }> {
    this.getTokenCallCount++;
    return { tokens: { access_token: 'mock_token', id_token: 'mock_id' } };
  }
  setCredentials(_creds: any): void {}
  async getAccessToken(): Promise<{ token?: string; res?: any }> {
    return { token: 'mock_access_token' };
  }
  async verifyIdToken(_options: any): Promise<any> {
    return { getPayload: () => ({ email_verified: true }) };
  }
}

function createAuthMiddleware(getUser: () => any) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = getUser();
    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'User not authenticated' });
    }
    (req as any).user = user;
    next();
  };
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 2, Step C.5B.5.4.4: Monitored Folder CRUD & Authorization Routes', () => {
  let db: InstrumentedMockFirestore;
  let mockOAuthClient: MockOAuth2Client;
  let credentialStore: MonitoredSourceCredentialStore;
  let connectionService: GoogleDriveOAuthConnectionService;
  let tokenProvider: GoogleDriveOAuthTokenProvider;
  let persistence: MonitoredSourceOutboxPersistenceAdapter;
  let app: Express;
  let server: http.Server;
  let baseUrl: string;
  let recordedAuditEvents: any[] = [];
  let auditHandler: ((auditDb: any, event: any) => Promise<void>) | null = null;

  let currentUser: {
    uid: string;
    email: string;
    orgId: string | null;
  } | null = null;

  beforeEach(async () => {
    process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('hex');
    process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = 'v1';

    db = new InstrumentedMockFirestore();
    mockOAuthClient = new MockOAuth2Client();
    recordedAuditEvents = [];
    auditHandler = null;

    // Alice is active member in Acme Corp
    currentUser = {
      uid: 'user_alice_123',
      email: 'alice@acme.corp',
      orgId: 'org_acme',
    };

    // Seed Organization
    db.docs.set('organizations/org_acme', {
      id: 'org_acme',
      name: 'Acme Corporation',
      ownerUserId: 'user_owner_000',
    });

    // Seed Alice as regular member
    db.docs.set('orgMembers/mem_alice', {
      id: 'mem_alice',
      orgId: 'org_acme',
      userId: 'user_alice_123',
      email: 'alice@acme.corp',
      role: 'member',
      status: 'active',
    });

    // Seed Bob as org administrator
    db.docs.set('orgMembers/mem_bob', {
      id: 'mem_bob',
      orgId: 'org_acme',
      userId: 'user_bob_admin',
      email: 'bob@acme.corp',
      role: 'org_admin',
      status: 'active',
    });

    // Seed Charlie as regular member
    db.docs.set('orgMembers/mem_charlie', {
      id: 'mem_charlie',
      orgId: 'org_acme',
      userId: 'user_charlie_777',
      email: 'charlie@acme.corp',
      role: 'member',
      status: 'active',
    });

    // Pre-seed an active credential for Alice in org_acme
    db.docs.set(`${CREDENTIALS_COLLECTION}/cred_alice_acme`, {
      id: 'cred_alice_acme',
      provider: 'google_drive',
      organizationId: 'org_acme',
      userId: 'user_alice_123',
      connectedAccountEmail: 'alice@acme.corp',
      connectedAccountSubject: 'sub_alice',
      scopes: ['drive.readonly'],
      encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Pre-seed a revoked credential for Alice in org_acme
    db.docs.set(`${CREDENTIALS_COLLECTION}/cred_alice_revoked`, {
      id: 'cred_alice_revoked',
      provider: 'google_drive',
      organizationId: 'org_acme',
      userId: 'user_alice_123',
      connectedAccountEmail: 'alice@acme.corp',
      scopes: ['drive.readonly'],
      encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
      status: 'revoked',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Pre-seed an active credential belonging to foreign organization org_other
    db.docs.set(`${CREDENTIALS_COLLECTION}/cred_foreign`, {
      id: 'cred_foreign',
      provider: 'google_drive',
      organizationId: 'org_other',
      userId: 'user_foreign',
      connectedAccountEmail: 'foreign@other.corp',
      scopes: ['drive.readonly'],
      encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
      status: 'active',
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    credentialStore = new MonitoredSourceCredentialStore(db as any);
    persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);

    connectionService = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'mock_client_id_123',
      clientSecret: 'mock_client_secret_xyz',
      redirectUri: 'https://app.echonote.io/api/integrations/google-drive/callback',
      stateSecret: 'test_state_secret_at_least_32_characters_long',
      oauth2ClientFactory: () => mockOAuthClient,
    });

    tokenProvider = new GoogleDriveOAuthTokenProvider({
      credentialStore,
      clientId: 'mock_client_id_123',
      clientSecret: 'mock_client_secret_xyz',
      oauth2ClientFactory: () => mockOAuthClient,
    });

    app = express();
    app.use(express.json());

    const mockDriveClient = {
      getFileMetadata: async (_auth: any, fileId: string) => ({
        id: fileId,
        name: fileId === 'root' ? 'My Drive' : `Folder ${fileId}`,
        mimeType: 'application/vnd.google-apps.folder',
        size: 0,
        modifiedTime: new Date().toISOString(),
        trashed: false,
        parents: [],
        revisionId: null,
        md5Checksum: null,
        driveId: null,
      }),
    } as any;

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService,
      credentialStore,
      tokenProvider,
      driveClient: mockDriveClient,
      persistence,
      requireAuth: createAuthMiddleware(() => currentUser),
      db,
      recordOrgAuditEvent: async (auditDb: any, event: any) => {
        if (auditHandler) {
          return auditHandler(auditDb, event);
        }
        recordedAuditEvents.push(event);
        if (auditDb && typeof auditDb.collection === 'function' && event.organizationId && event.id) {
          await auditDb.collection('organizations').doc(event.organizationId).collection('auditLogs').doc(event.id).set(event);
        }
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

  // ==========================================================================
  // Part 1: Register Monitored Folder (POST /folders)
  // ==========================================================================

  describe('Part 1: Register Monitored Folder (POST /folders)', () => {
    it('authorized user successfully registers a folder with valid active credential (HTTP 201)', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'gdrive_folder_marketing_101',
          displayName: 'Marketing Recordings',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(res.status, 201);
      const data: any = await res.json();
      assert.strictEqual(data.success, true);
      assert.ok(data.folder);
      assert.ok(data.folder.id.startsWith('src_'));
      assert.strictEqual(data.folder.organizationId, 'org_acme');
      assert.strictEqual(data.folder.userId, 'user_alice_123');
      assert.strictEqual(data.folder.folderId, 'gdrive_folder_marketing_101');
      assert.strictEqual(data.folder.displayName, 'Marketing Recordings');
      assert.strictEqual(data.folder.status, 'active');
      assert.strictEqual(data.folder.credentialRef, 'cred_alice_acme');
      assert.strictEqual(data.folder.encryptedRefreshToken, undefined, 'Must not expose encrypted token');

      // Verify persisted source record
      const source = db.docs.get(`monitoredSources/${data.folder.id}`) as MonitoredSourceRecord;
      assert.ok(source);
      assert.strictEqual(source.status, 'active');
      assert.strictEqual(source.syncCursor, null);
      assert.strictEqual(source.version, 1);

      // Verify persisted schedule record
      const schedule = db.docs.get(`sourceSyncSchedules/${data.folder.id}`) as SourceSyncScheduleRecord;
      assert.ok(schedule);
      assert.strictEqual(schedule.status, 'active');
      assert.strictEqual(schedule.dispatchFencingToken, 1);
      assert.ok(schedule.nextSyncAt);

      // Verify audit event
      const auditEvent = recordedAuditEvents.find(
        (e) => e.metadata?.sourceId === data.folder.id
      );
      assert.ok(auditEvent, 'Audit event must be logged');
      assert.strictEqual(auditEvent.action, 'google_drive_folder_registered');
      assert.strictEqual(auditEvent.actorUserId, 'user_alice_123');
      assert.strictEqual(auditEvent.organizationId, 'org_acme');
      assert.strictEqual(auditEvent.metadata.folderId, 'gdrive_folder_marketing_101');
      assert.strictEqual(auditEvent.metadata.credentialRef, 'cred_alice_acme');
    });

    it('personal workspace folder registration succeeds with null organizationId (HTTP 201)', async () => {
      // Pre-seed personal credential for Alice
      db.docs.set(`${CREDENTIALS_COLLECTION}/cred_alice_personal`, {
        id: 'cred_alice_personal',
        provider: 'google_drive',
        organizationId: null,
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@gmail.com',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      currentUser = {
        uid: 'user_alice_123',
        email: 'alice@gmail.com',
        orgId: null,
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'personal_gdrive_folder_001',
          displayName: 'My Personal Notes',
          credentialId: 'cred_alice_personal',
        }),
      });

      assert.strictEqual(res.status, 201);
      const data: any = await res.json();
      assert.strictEqual(data.folder.organizationId, null);
      assert.strictEqual(data.folder.userId, 'user_alice_123');
    });

    it('rejects unauthenticated request with HTTP 401', async () => {
      currentUser = null;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_x',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(res.status, 401);
    });

    it('rejects deactivated/disabled organization membership with HTTP 403', async () => {
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'disabled',
      });

      const baseline = db.getSnapshot();
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_x',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(res.status, 403);

      const after = db.getSnapshot();
      assert.strictEqual(after.totalWrites, baseline.totalWrites, 'Zero writes on membership rejection');
    });

    it('rejects missing or invalid folderId with HTTP 400', async () => {
      const invalidFolderIds = ['', '   ', '../traversal', 'folder/with/slash/../evil'];
      for (const badId of invalidFolderIds) {
        const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderId: badId,
            credentialId: 'cred_alice_acme',
          }),
        });
        assert.strictEqual(res.status, 400);
        const data: any = await res.json();
        assert.strictEqual(data.error, 'INVALID_FOLDER_ID');
      }
    });

    it('rejects missing credentialId with HTTP 400', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'valid_folder_123',
        }),
      });
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'CREDENTIAL_REQUIRED');
    });

    it('rejects inactive (revoked) credential with HTTP 400', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_test_revoked',
          credentialId: 'cred_alice_revoked',
        }),
      });
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'INACTIVE_CREDENTIAL');
    });

    it('cross-tenant credential access returns HTTP 404 NOT_FOUND (preventing existence leak)', async () => {
      // Alice in org_acme tries to bind cred_foreign in org_other
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_foreign_attempt',
          credentialId: 'cred_foreign',
        }),
      });
      assert.strictEqual(res.status, 404);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'NOT_FOUND');
    });

    it('intra-tenant credential boundary: regular member CANNOT use another member credential (HTTP 403)', async () => {
      // Pre-seed Bob's credential
      db.docs.set(`${CREDENTIALS_COLLECTION}/cred_bob_admin`, {
        id: 'cred_bob_admin',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_bob_admin',
        connectedAccountEmail: 'bob@acme.corp',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Alice (regular member) attempts to register folder using Bob's credential
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_alice_steals_bob',
          credentialId: 'cred_bob_admin',
        }),
      });
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });

    it('intra-tenant credential boundary: org admin CANNOT use another member credential (HTTP 403)', async () => {
      // Bob (admin) attempts to register a folder using Alice's credential in the same org
      currentUser = {
        uid: 'user_bob_admin',
        email: 'bob@acme.corp',
        orgId: 'org_acme',
      };

      const sourceCountBefore = Array.from(db.docs.keys()).filter((k) => k.startsWith('monitoredSources/')).length;
      const scheduleCountBefore = Array.from(db.docs.keys()).filter((k) => k.startsWith('sourceSyncSchedules/')).length;
      const auditsBefore = recordedAuditEvents.length;
      const aliceCredBefore = JSON.stringify(db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_acme`));

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_admin_delegated',
          displayName: 'Admin Delegated Folder',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
      assert.strictEqual(
        Array.from(db.docs.keys()).filter((k) => k.startsWith('monitoredSources/')).length,
        sourceCountBefore,
        'No monitored source must be created'
      );
      assert.strictEqual(
        Array.from(db.docs.keys()).filter((k) => k.startsWith('sourceSyncSchedules/')).length,
        scheduleCountBefore,
        'No schedule must be created'
      );
      assert.strictEqual(recordedAuditEvents.length, auditsBefore, 'No audit event must be recorded');
      assert.strictEqual(
        JSON.stringify(db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_acme`)),
        aliceCredBefore,
        'No credential mutation must occur'
      );
    });

    it('duplicate folder registration in the same workspace is rejected with HTTP 409 Conflict', async () => {
      // First registration succeeds
      const res1 = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_duplicate_test',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(res1.status, 201);

      // Second registration with same folderId in org_acme fails with 409
      const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_duplicate_test',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(res2.status, 409);
      const data: any = await res2.json();
      assert.strictEqual(data.error, 'FOLDER_ALREADY_MONITORED');
    });

    it('concurrent simultaneous attempts to register the same folder in the same workspace: exactly one succeeds', async () => {
      const folderPayload = {
        folderId: 'folder_race_concurrent_123',
        displayName: 'Concurrent Race Folder',
        credentialId: 'cred_alice_acme',
      };

      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(folderPayload),
        }),
        fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(folderPayload),
        }),
      ]);

      const statuses = [res1.status, res2.status].sort();
      assert.deepStrictEqual(statuses, [201, 409], 'Exactly one request succeeds (201) and one receives duplicate error (409)');

      // Verify persistence: exactly one source record exists for this folder
      let matchingSources = 0;
      let persistedSourceId = '';
      for (const [key, val] of db.docs.entries()) {
        if (key.startsWith('monitoredSources/') && val.folderId === 'folder_race_concurrent_123') {
          matchingSources++;
          persistedSourceId = val.id;
        }
      }
      assert.strictEqual(matchingSources, 1, 'Exactly one monitored source record persisted');

      // Verify schedule: exactly one schedule record exists
      let matchingSchedules = 0;
      for (const [key, val] of db.docs.entries()) {
        if (key.startsWith('sourceSyncSchedules/') && val.id === persistedSourceId) {
          matchingSchedules++;
        }
      }
      assert.strictEqual(matchingSchedules, 1, 'Exactly one source schedule record persisted');
    });

    it('independent workspaces can register the same Google Drive folder without conflict', async () => {
      // Alice registers in Acme Corp
      const resAcme = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_shared_between_orgs',
          displayName: 'Shared Folder Acme',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(resAcme.status, 201);
      const dataAcme: any = await resAcme.json();

      // Seed Wayne Corp and Eve's credential in Wayne Corp
      db.docs.set('organizations/org_wayne', { id: 'org_wayne', name: 'Wayne Enterprises' });
      db.docs.set('orgMembers/mem_eve_wayne', {
        id: 'mem_eve_wayne',
        orgId: 'org_wayne',
        userId: 'user_eve_456',
        role: 'member',
        status: 'active',
      });
      db.docs.set(`${CREDENTIALS_COLLECTION}/cred_eve_wayne`, {
        id: 'cred_eve_wayne',
        provider: 'google_drive',
        organizationId: 'org_wayne',
        userId: 'user_eve_456',
        status: 'active',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      });

      currentUser = {
        uid: 'user_eve_456',
        email: 'eve@wayne.corp',
        orgId: 'org_wayne',
      };

      // Eve registers same folder in Wayne Corp
      const resWayne = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_shared_between_orgs',
          displayName: 'Shared Folder Wayne',
          credentialId: 'cred_eve_wayne',
        }),
      });
      assert.strictEqual(resWayne.status, 201);
      const dataWayne: any = await resWayne.json();

      assert.notStrictEqual(dataAcme.folder.id, dataWayne.folder.id, 'Distinct source IDs in distinct workspaces');
      assert.strictEqual(dataAcme.folder.organizationId, 'org_acme');
      assert.strictEqual(dataWayne.folder.organizationId, 'org_wayne');
    });

    it('disconnected folder can be safely re-registered with incremented version and does not duplicate', async () => {
      // 1. Register folder
      const res1 = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_reactivate_test',
          displayName: 'Initial Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(res1.status, 201);
      const data1: any = await res1.json();
      const sourceId = data1.folder.id;

      // 2. Delete / Deactivate folder
      const resDel = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDel.status, 200);

      const sourceAfterDel = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
      assert.strictEqual(sourceAfterDel.status, 'disconnected');
      const delVersion = sourceAfterDel.version;

      // 3. Re-register the disconnected folder
      const resReReg = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_reactivate_test',
          displayName: 'Reactivated Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(resReReg.status, 201);
      const dataReReg: any = await resReReg.json();

      assert.strictEqual(dataReReg.folder.id, sourceId, 'Reuses deterministic sourceId without creating duplicate');
      assert.strictEqual(dataReReg.folder.status, 'active');
      assert.strictEqual(dataReReg.folder.displayName, 'Reactivated Folder');

      const sourceFinal = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
      assert.strictEqual(sourceFinal.status, 'active');
      assert.ok(sourceFinal.version > delVersion, 'Version incremented on re-registration');
    });
  });

  // ==========================================================================
  // Part 2: List Monitored Folders (GET /folders)
  // ==========================================================================

  describe('Part 2: List Monitored Folders (GET /folders)', () => {
    beforeEach(async () => {
      // Seed Folder 1: Alice in Acme
      db.docs.set('monitoredSources/src_alice_1', {
        id: 'src_alice_1',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_alice_1',
        displayName: 'Alice Folder 1',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Seed Folder 2: Charlie in Acme
      db.docs.set('monitoredSources/src_charlie_2', {
        id: 'src_charlie_2',
        organizationId: 'org_acme',
        userId: 'user_charlie_777',
        sourceType: 'google_drive',
        folderId: 'folder_charlie_2',
        displayName: 'Charlie Folder 2',
        status: 'active',
        credentialRef: 'cred_charlie_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Seed Folder 3: Foreign tenant org_other
      db.docs.set('monitoredSources/src_foreign_3', {
        id: 'src_foreign_3',
        organizationId: 'org_other',
        userId: 'user_foreign',
        sourceType: 'google_drive',
        folderId: 'folder_foreign_3',
        displayName: 'Foreign Folder 3',
        status: 'active',
        credentialRef: 'cred_foreign',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });

    it('regular organization member sees only their own folders within the tenant', async () => {
      // Alice queries
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.folders.length, 1);
      assert.strictEqual(data.folders[0].id, 'src_alice_1');
      assert.strictEqual(data.folders[0].userId, 'user_alice_123');
    });

    it('organization administrator sees all folders in the organization', async () => {
      // Bob (admin) queries
      currentUser = {
        uid: 'user_bob_admin',
        email: 'bob@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.folders.length, 2);
      const ids = data.folders.map((f: any) => f.id).sort();
      assert.deepStrictEqual(ids, ['src_alice_1', 'src_charlie_2']);
    });

    it('personal workspace user sees only their own personal folders', async () => {
      // Seed personal folder for Alice
      db.docs.set('monitoredSources/src_alice_personal', {
        id: 'src_alice_personal',
        organizationId: null,
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'personal_f_1',
        displayName: 'Personal Folder 1',
        status: 'active',
        credentialRef: 'cred_personal',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      currentUser = {
        uid: 'user_alice_123',
        email: 'alice@gmail.com',
        orgId: null,
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.folders.length, 1);
      assert.strictEqual(data.folders[0].id, 'src_alice_personal');
      assert.strictEqual(data.folders[0].organizationId, null);
    });

    it('cross-tenant isolation: foreign tenant folders are never returned', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      const foreignFound = data.folders.some((f: any) => f.organizationId === 'org_other');
      assert.strictEqual(foreignFound, false);
    });
  });

  // ==========================================================================
  // Part 3: Retrieve Monitored Folder (GET /folders/:id)
  // ==========================================================================

  describe('Part 3: Retrieve Monitored Folder (GET /folders/:id)', () => {
    beforeEach(async () => {
      db.docs.set('monitoredSources/src_alice_detail', {
        id: 'src_alice_detail',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_detail_101',
        displayName: 'Detail Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        syncCursor: 'cursor_12345',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      db.docs.set('monitoredSources/src_foreign_secret', {
        id: 'src_foreign_secret',
        organizationId: 'org_other',
        userId: 'user_victim',
        sourceType: 'google_drive',
        folderId: 'folder_secret_999',
        displayName: 'Secret Other Corp Folder',
        status: 'active',
        credentialRef: 'cred_other',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });

    it('folder owner successfully retrieves folder details (HTTP 200)', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_alice_detail`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.ok(data.folder);
      assert.strictEqual(data.folder.id, 'src_alice_detail');
      assert.strictEqual(data.folder.displayName, 'Detail Folder');
      assert.strictEqual(data.folder.encryptedRefreshToken, undefined);
    });

    it('organization administrator CAN retrieve member folder in same organization (HTTP 200)', async () => {
      currentUser = {
        uid: 'user_bob_admin',
        email: 'bob@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_alice_detail`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.folder.id, 'src_alice_detail');
    });

    it('regular organization member CANNOT retrieve another member folder (HTTP 403)', async () => {
      currentUser = {
        uid: 'user_charlie_777',
        email: 'charlie@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_alice_detail`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });

    it('foreign tenant folder returns HTTP 404 NOT_FOUND (preventing existence leak)', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_foreign_secret`);
      assert.strictEqual(res.status, 404);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'NOT_FOUND');
    });
  });

  // ==========================================================================
  // Part 4: Pause Monitoring (POST /folders/:id/pause)
  // ==========================================================================

  describe('Part 4: Pause Monitoring (POST /folders/:id/pause)', () => {
    beforeEach(async () => {
      db.docs.set('monitoredSources/src_to_pause', {
        id: 'src_to_pause',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_p_1',
        displayName: 'Folder To Pause',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      db.docs.set('sourceSyncSchedules/src_to_pause', {
        id: 'src_to_pause',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });
    });

    it('folder owner can pause an active folder (HTTP 200)', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_pause/pause`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.status, 'paused');

      // Verify persisted source record
      const source = db.docs.get('monitoredSources/src_to_pause') as MonitoredSourceRecord;
      assert.strictEqual(source.status, 'paused');
      assert.strictEqual(source.version, 2);

      // Verify persisted schedule record
      const schedule = db.docs.get('sourceSyncSchedules/src_to_pause') as SourceSyncScheduleRecord;
      assert.strictEqual(schedule.status, 'paused');
      assert.strictEqual(schedule.version, 2);

      // Verify excluded from active schedules due query
      const due = await persistence.listActiveSchedulesDue({ nowIso: new Date(Date.now() + 60000).toISOString() });
      const foundInDue = due.some((s) => s.id === 'src_to_pause');
      assert.strictEqual(foundInDue, false, 'Paused schedule must NOT be returned by listActiveSchedulesDue');

      // Verify audit event
      const audit = recordedAuditEvents.find((e) => e.metadata?.sourceId === 'src_to_pause');
      assert.ok(audit);
      assert.strictEqual(audit.action, 'google_drive_folder_paused');
      assert.strictEqual(audit.actorUserId, 'user_alice_123');
    });

    it('pausing an already paused folder is idempotent (HTTP 200)', async () => {
      // First pause
      await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_pause/pause`, { method: 'POST' });
      // Second pause
      const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_pause/pause`, { method: 'POST' });
      assert.strictEqual(res2.status, 200);
      const data2: any = await res2.json();
      assert.strictEqual(data2.status, 'paused');
    });

    it('regular organization member cannot pause another member folder (HTTP 403)', async () => {
      currentUser = {
        uid: 'user_charlie_777',
        email: 'charlie@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_pause/pause`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 403);

      const source = db.docs.get('monitoredSources/src_to_pause') as MonitoredSourceRecord;
      assert.strictEqual(source.status, 'active', 'Status must remain active');
    });
  });

  // ==========================================================================
  // Part 5: Resume Monitoring (POST /folders/:id/resume)
  // ==========================================================================

  describe('Part 5: Resume Monitoring (POST /folders/:id/resume)', () => {
    beforeEach(async () => {
      db.docs.set('monitoredSources/src_to_resume', {
        id: 'src_to_resume',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_r_1',
        displayName: 'Folder To Resume',
        status: 'paused',
        credentialRef: 'cred_alice_acme',
        version: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      db.docs.set('sourceSyncSchedules/src_to_resume', {
        id: 'src_to_resume',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'paused',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 2,
        updatedAt: new Date().toISOString(),
      });
    });

    it('folder owner can resume a paused folder when credential is valid (HTTP 200)', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_resume/resume`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.status, 'active');

      // Verify persisted records
      const source = db.docs.get('monitoredSources/src_to_resume') as MonitoredSourceRecord;
      assert.strictEqual(source.status, 'active');
      assert.strictEqual(source.version, 3);

      const schedule = db.docs.get('sourceSyncSchedules/src_to_resume') as SourceSyncScheduleRecord;
      assert.strictEqual(schedule.status, 'active');
      assert.strictEqual(schedule.version, 3);

      // Verify returned by listActiveSchedulesDue
      const due = await persistence.listActiveSchedulesDue({ nowIso: new Date(Date.now() + 60000).toISOString() });
      const foundInDue = due.some((s) => s.id === 'src_to_resume');
      assert.strictEqual(foundInDue, true, 'Resumed schedule must be returned by listActiveSchedulesDue');
    });

    it('resume fails safely when bound credential has been revoked (HTTP 400)', async () => {
      // Point folder to revoked credential
      db.docs.set('monitoredSources/src_to_resume', {
        id: 'src_to_resume',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_r_1',
        displayName: 'Folder With Bad Cred',
        status: 'paused',
        credentialRef: 'cred_alice_revoked',
        version: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_resume/resume`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'CREDENTIAL_INACTIVE');

      const source = db.docs.get('monitoredSources/src_to_resume') as MonitoredSourceRecord;
      assert.strictEqual(source.status, 'paused', 'Must remain paused');
    });

    it('resuming an already active folder is idempotent (HTTP 200)', async () => {
      // First resume
      await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_resume/resume`, { method: 'POST' });
      // Second resume
      const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_resume/resume`, { method: 'POST' });
      assert.strictEqual(res2.status, 200);
      const data2: any = await res2.json();
      assert.strictEqual(data2.status, 'active');
    });
  });

  // ==========================================================================
  // Part 6: Delete / Deactivate Monitored Folder (DELETE /folders/:id)
  // ==========================================================================

  describe('Part 6: Delete / Deactivate Monitored Folder (DELETE /folders/:id)', () => {
    beforeEach(async () => {
      db.docs.set('monitoredSources/src_to_delete', {
        id: 'src_to_delete',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_d_1',
        displayName: 'Folder To Deactivate',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      db.docs.set('sourceSyncSchedules/src_to_delete', {
        id: 'src_to_delete',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });
    });

    it('folder owner can safely deactivate a folder (HTTP 200)', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_delete`, {
        method: 'DELETE',
      });
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.status, 'disconnected');

      // Verify soft deletion: status is disconnected, schedule is disabled
      const source = db.docs.get('monitoredSources/src_to_delete') as MonitoredSourceRecord;
      assert.strictEqual(source.status, 'disconnected');
      assert.strictEqual(source.version, 2);

      const schedule = db.docs.get('sourceSyncSchedules/src_to_delete') as SourceSyncScheduleRecord;
      assert.strictEqual(schedule.status, 'disabled');
      assert.strictEqual(schedule.version, 2);

      // Verify OAuth credential remains intact and active
      const cred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_acme`) as MonitoredSourceCredentialRecord;
      assert.ok(cred);
      assert.strictEqual(cred.status, 'active', 'Credential must NOT be revoked or deleted');

      // Verify audit event
      const audit = recordedAuditEvents.find((e) => e.metadata?.sourceId === 'src_to_delete');
      assert.ok(audit);
      assert.strictEqual(audit.action, 'google_drive_folder_deleted');
      assert.strictEqual(audit.actorUserId, 'user_alice_123');
    });

    it('stale worker dispatch skips deactivated folder without syncing', async () => {
      // 1. Deactivate folder
      await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_delete`, { method: 'DELETE' });

      // 2. Simulate in-flight dispatch created before deletion
      const dispatchRecord: MonitoredSourceDispatchRecord = {
        id: 'disp_stale_task',
        sourceId: 'src_to_delete',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        fencingToken: 1,
        claimOwner: 'worker_1',
        claimExpiresAt: Date.now() + 600000,
        status: 'claimed',
        taskName: 'task_1',
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      db.docs.set('monitoredSourceDispatches/disp_stale_task', dispatchRecord);

      let runnerRan = false;
      const dummyRunner: any = {
        run: async () => {
          runnerRan = true;
          return { outcome: 'completed' };
        },
      };

      const result = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner: dummyRunner,
        },
        {
          dispatchId: 'disp_stale_task',
          sourceId: 'src_to_delete',
          fencingToken: 1,
          scheduledSlot: Date.now(),
        }
      );

      assert.strictEqual(result.statusCode, 200);
      assert.strictEqual(runnerRan, false, 'Runner must NOT execute for deactivated folder');
    });

    it('regular organization member cannot delete another member folder (HTTP 403)', async () => {
      currentUser = {
        uid: 'user_charlie_777',
        email: 'charlie@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_delete`, {
        method: 'DELETE',
      });
      assert.strictEqual(res.status, 403);

      const source = db.docs.get('monitoredSources/src_to_delete') as MonitoredSourceRecord;
      assert.strictEqual(source.status, 'active');
    });

    it('deleting an already deactivated folder is idempotent (HTTP 200)', async () => {
      // First delete
      await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_delete`, { method: 'DELETE' });
      // Second delete
      const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_to_delete`, { method: 'DELETE' });
      assert.strictEqual(res2.status, 200);
      const data2: any = await res2.json();
      assert.strictEqual(data2.status, 'disconnected');
    });
  });

  // ==========================================================================
  // Part 7: Concurrency & State Transition Edge Cases
  // ==========================================================================

  describe('Part 7: Concurrency & State Transition Edge Cases', () => {
    it('concurrent pause vs resume on active folder keeps source and schedule status consistent', async () => {
      // Seed active folder
      db.docs.set('monitoredSources/src_race_pr', {
        id: 'src_race_pr',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_race_pr',
        displayName: 'Race PR Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set('sourceSyncSchedules/src_race_pr', {
        id: 'src_race_pr',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      // Fire pause and resume simultaneously
      const [resPause, resResume] = await Promise.all([
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_pr/pause`, { method: 'POST' }),
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_pr/resume`, { method: 'POST' }),
      ]);

      assert.strictEqual(resPause.status, 200);
      assert.strictEqual(resResume.status, 200);

      // Verify that source and schedule are in identical final states
      const finalSource = db.docs.get('monitoredSources/src_race_pr') as MonitoredSourceRecord;
      const finalSchedule = db.docs.get('sourceSyncSchedules/src_race_pr') as SourceSyncScheduleRecord;

      assert.strictEqual(finalSource.status, finalSchedule.status, 'Source and Schedule lifecycle states MUST match');
      assert.ok(['active', 'paused'].includes(finalSource.status));
    });

    it('concurrent pause vs delete keeps source and schedule status consistent', async () => {
      db.docs.set('monitoredSources/src_race_pd', {
        id: 'src_race_pd',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_race_pd',
        displayName: 'Race PD Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set('sourceSyncSchedules/src_race_pd', {
        id: 'src_race_pd',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      const [resPause, resDelete] = await Promise.all([
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_pd/pause`, { method: 'POST' }),
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_pd`, { method: 'DELETE' }),
      ]);

      // Delete always succeeds (200). Pause either succeeds (200) if it ran before delete, or gets 400 INVALID_STATE if delete ran first
      assert.strictEqual(resDelete.status, 200);
      assert.ok([200, 400].includes(resPause.status));

      const finalSource = db.docs.get('monitoredSources/src_race_pd') as MonitoredSourceRecord;
      const finalSchedule = db.docs.get('sourceSyncSchedules/src_race_pd') as SourceSyncScheduleRecord;

      if (finalSource.status === 'disconnected') {
        assert.strictEqual(finalSchedule.status, 'disabled');
      } else {
        assert.strictEqual(finalSource.status, 'paused');
        assert.strictEqual(finalSchedule.status, 'paused');
      }
    });

    it('concurrent repeated pause increments version once and returns 200 for both', async () => {
      db.docs.set('monitoredSources/src_race_pp', {
        id: 'src_race_pp',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_race_pp',
        displayName: 'Race PP Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set('sourceSyncSchedules/src_race_pp', {
        id: 'src_race_pp',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_pp/pause`, { method: 'POST' }),
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_pp/pause`, { method: 'POST' }),
      ]);

      assert.strictEqual(res1.status, 200);
      assert.strictEqual(res2.status, 200);

      const finalSource = db.docs.get('monitoredSources/src_race_pp') as MonitoredSourceRecord;
      const finalSchedule = db.docs.get('sourceSyncSchedules/src_race_pp') as SourceSyncScheduleRecord;

      assert.strictEqual(finalSource.status, 'paused');
      assert.strictEqual(finalSchedule.status, 'paused');
      assert.strictEqual(finalSource.version, 2, 'Version incremented exactly once');
    });

    it('concurrent repeated delete increments version once and returns 200 for both', async () => {
      db.docs.set('monitoredSources/src_race_dd', {
        id: 'src_race_dd',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_race_dd',
        displayName: 'Race DD Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set('sourceSyncSchedules/src_race_dd', {
        id: 'src_race_dd',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_dd`, { method: 'DELETE' }),
        fetch(`${baseUrl}/api/integrations/google-drive/folders/src_race_dd`, { method: 'DELETE' }),
      ]);

      assert.strictEqual(res1.status, 200);
      assert.strictEqual(res2.status, 200);

      const finalSource = db.docs.get('monitoredSources/src_race_dd') as MonitoredSourceRecord;
      const finalSchedule = db.docs.get('sourceSyncSchedules/src_race_dd') as SourceSyncScheduleRecord;

      assert.strictEqual(finalSource.status, 'disconnected');
      assert.strictEqual(finalSchedule.status, 'disabled');
      assert.strictEqual(finalSource.version, 2, 'Version incremented exactly once');
    });

    it('missing schedule record is safely recovered and synchronized during lifecycle transition', async () => {
      db.docs.set('monitoredSources/src_missing_sched', {
        id: 'src_missing_sched',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_missing_sched',
        displayName: 'Missing Schedule Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      // Explicitly delete schedule
      db.docs.delete('sourceSyncSchedules/src_missing_sched');

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_missing_sched/pause`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 200);

      // Verify schedule was recreated and synchronized to paused
      const recoveredSched = db.docs.get('sourceSyncSchedules/src_missing_sched') as SourceSyncScheduleRecord;
      assert.ok(recoveredSched, 'Missing schedule was created');
      assert.strictEqual(recoveredSched.status, 'paused');
      assert.strictEqual(recoveredSched.id, 'src_missing_sched');
    });

    it('stale version in transactional saveSource is strictly rejected', async () => {
      const source: MonitoredSourceRecord = {
        id: 'src_stale_test',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_stale_test',
        displayName: 'Stale Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 5,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await persistence.runTransaction(async (tx) => {
        await tx.getSource(source.id);
        await tx.saveSource(source);
      });

      // Attempt to save version 3 (stale compared to stored 5)
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.getSource(source.id);
            await tx.saveSource({ ...source, version: 3 });
          });
        },
        /stale/i
      );
    });

    it('optimistic concurrency control detects competing write and triggers automatic transaction retry', async () => {
      const sourceId = 'src_occ_detect';
      db.docs.set(`monitoredSources/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_occ_detect',
        displayName: 'OCC Detect Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set(`sourceSyncSchedules/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      // Hook read: When tx reads the document, simulate concurrent write before commit
      let didInjectConflict = false;
      db.onDocRead = async (path) => {
        if (path === `monitoredSources/${sourceId}` && !didInjectConflict) {
          didInjectConflict = true;
          await db.collection('monitoredSources').doc(sourceId).set({
            ...(db.docs.get(`monitoredSources/${sourceId}`) || {}),
            displayName: 'Concurrent Mutated Title',
          }, { merge: true });
        }
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 200);

      const snap = db.getSnapshot();
      assert.ok(snap.conflictCount >= 1, `Expected at least 1 conflict, got ${snap.conflictCount}`);
      assert.ok(snap.retryCount >= 1, `Expected at least 1 retry, got ${snap.retryCount}`);

      const finalSource = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
      assert.strictEqual(finalSource.status, 'paused');
      assert.strictEqual(finalSource.displayName, 'Concurrent Mutated Title');
      db.onDocRead = undefined;
    });

    it('credential revocation racing with resume fails closed without activating source or schedule', async () => {
      const sourceId = 'src_race_cred_rev';
      const credId = 'cred_race_rev';
      db.docs.set(`monitoredSourceCredentials/${credId}`, {
        id: credId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set(`monitoredSources/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_race_cred_rev',
        displayName: 'Race Cred Rev Folder',
        status: 'paused',
        credentialRef: credId,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set(`sourceSyncSchedules/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'paused',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      // Hook: When credential is read during transaction attempt 0, revoke it concurrently
      let didRevoke = false;
      db.onDocRead = async (path) => {
        if (path === `monitoredSourceCredentials/${credId}` && !didRevoke) {
          didRevoke = true;
          await db.collection('monitoredSourceCredentials').doc(credId).set({
            ...(db.docs.get(`monitoredSourceCredentials/${credId}`) || {}),
            status: 'revoked',
          }, { merge: true });
        }
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'CREDENTIAL_INACTIVE');

      // Verify that neither source nor schedule transitioned to active
      const finalSource = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
      const finalSchedule = db.docs.get(`sourceSyncSchedules/${sourceId}`) as SourceSyncScheduleRecord;
      assert.strictEqual(finalSource.status, 'paused');
      assert.strictEqual(finalSchedule.status, 'paused');
      db.onDocRead = undefined;
    });

    it('mandatory schedule persistence failure rolls back source mutations across lifecycle operations', async () => {
      const sourceId = 'src_sched_fail';
      db.docs.set(`monitoredSources/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_sched_fail',
        displayName: 'Sched Fail Folder',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set(`sourceSyncSchedules/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      // Temporarily override saveSchedule to throw error simulating schedule store failure
      const originalSaveSchedule = persistence.saveSchedule;
      persistence.saveSchedule = async () => {
        throw new Error('Disk quota exceeded in schedule persistence');
      };

      // Wrap runTransaction to intercept tx.saveSchedule
      const originalRunTransaction = persistence.runTransaction;
      (persistence as any).runTransaction = async (fn: any) => {
        return originalRunTransaction(async (tx: any) => {
          const proxiedTx = {
            ...tx,
            saveSchedule: async () => {
              throw new Error('Schedule persistence connection aborted');
            },
          };
          return fn(proxiedTx);
        });
      };

      try {
        const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
          method: 'POST',
        });
        assert.strictEqual(res.status, 500);

        // Verify source did NOT transition to paused (it rolled back)
        const finalSource = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
        const finalSchedule = db.docs.get(`sourceSyncSchedules/${sourceId}`) as SourceSyncScheduleRecord;
        assert.strictEqual(finalSource.status, 'active', 'Source was NOT changed on schedule failure');
        assert.strictEqual(finalSchedule.status, 'active', 'Schedule was NOT changed on schedule failure');
      } finally {
        persistence.saveSchedule = originalSaveSchedule;
        persistence.runTransaction = originalRunTransaction;
      }
    });

    it('read-after-write rejection: tx.get after tx.set strictly throws in mock enforcement mode', async () => {
      assert.strictEqual(db.enforceReadBeforeWrite, true);
      await assert.rejects(
        async () => {
          await db.runTransaction(async (tx) => {
            tx.set({ path: 'test_col/doc1' }, { foo: 'bar' });
            // Attempting read after write must fail closed
            await tx.get({ path: 'test_col/doc2' });
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'READ_AFTER_WRITE');
          assert.match(err.message, /read-after-write violation/i);
          return true;
        }
      );
    });

    it('all lifecycle routes (register, reactivate, pause, resume, delete) strictly obey read-before-write ordering', async () => {
      assert.strictEqual(db.enforceReadBeforeWrite, true, 'Mock enforcement mode MUST be active');

      // 1. Register new folder
      const resReg = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_rbw_lifecycle',
          displayName: 'RBW Lifecycle Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(resReg.status, 201);
      const dataReg: any = await resReg.json();
      const sourceId = dataReg.folder.id;

      // 2. Pause
      const resPause = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(resPause.status, 200);

      // 3. Resume
      const resResume = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(resResume.status, 200);

      // 4. Delete
      const resDel = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDel.status, 200);

      // 5. Reactivate (re-register deleted folder)
      const resReactivate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_rbw_lifecycle',
          displayName: 'RBW Lifecycle Folder Reactivated',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(resReactivate.status, 201);

      const finalSource = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
      const finalSchedule = db.docs.get(`sourceSyncSchedules/${sourceId}`) as SourceSyncScheduleRecord;
      assert.strictEqual(finalSource.status, 'active');
      assert.strictEqual(finalSchedule.status, 'active');
      assert.strictEqual(finalSource.version, 5);
      assert.strictEqual(finalSchedule.version, 5);
    });

    it('missing transactional credential accessor fails closed without non-transactional fallback during resume', async () => {
      const sourceId = 'src_no_tx_cred';
      db.docs.set(`monitoredSources/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_no_tx_cred',
        displayName: 'No Tx Cred Folder',
        status: 'paused',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      db.docs.set(`sourceSyncSchedules/${sourceId}`, {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'paused',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      });

      // Wrap runTransaction to omit getCredential from tx context
      const originalRunTransaction = persistence.runTransaction;
      (persistence as any).runTransaction = async (fn: any) => {
        return originalRunTransaction(async (tx: any) => {
          const strippedTx = { ...tx };
          delete strippedTx.getCredential;
          return fn(strippedTx);
        });
      };

      try {
        const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
          method: 'POST',
        });
        assert.strictEqual(res.status, 500);
        const data: any = await res.json();
        assert.strictEqual(data.error, 'TRANSACTIONAL_CREDENTIAL_UNAVAILABLE');

        // Verify neither source nor schedule became active
        const source = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
        const schedule = db.docs.get(`sourceSyncSchedules/${sourceId}`) as SourceSyncScheduleRecord;
        assert.strictEqual(source.status, 'paused');
        assert.strictEqual(schedule.status, 'paused');
      } finally {
        persistence.runTransaction = originalRunTransaction;
      }
    });

    it('stale and equal-version schedule updates are strictly rejected', async () => {
      const scheduleId = 'src_version_rule_sched';
      const initialSched: SourceSyncScheduleRecord = {
        id: scheduleId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 3,
        updatedAt: new Date().toISOString(),
      };

      await persistence.saveSchedule(initialSched);

      // Stale version (version 2 < version 3) must be rejected
      await assert.rejects(
        async () => {
          await persistence.saveSchedule({
            ...initialSched,
            version: 2,
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'INVALID_SOURCE');
          assert.match(err.message, /stale compared to stored version 3/i);
          return true;
        }
      );

      // Equal version (version 3 == version 3) must be rejected to prevent silent overwrite of newer lifecycle state
      await assert.rejects(
        async () => {
          await persistence.saveSchedule({
            ...initialSched,
            version: 3,
            status: 'paused',
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'INVALID_SOURCE');
          assert.match(err.message, /stale compared to stored version 3/i);
          return true;
        }
      );

      // Strictly incremented version (version 4 > version 3) succeeds
      await persistence.saveSchedule({
        ...initialSched,
        version: 4,
        status: 'paused',
      });

      const updated = await persistence.getSchedule(scheduleId);
      assert.strictEqual(updated?.version, 4);
      assert.strictEqual(updated?.status, 'paused');
    });

    it('direct adapter: saveSource requires prior read, fails with TRANSACTION_READ_REQUIRED when unread, and succeeds after getSource', async () => {
      const sourceId = 'src_direct_rbw_test';
      const newSource: MonitoredSourceRecord = {
        id: sourceId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sourceType: 'google_drive',
        folderId: 'folder_direct_rbw',
        displayName: 'Direct RBW Source',
        status: 'active',
        credentialRef: 'cred_alice_acme',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // 1. Nonexistent document: Calling saveSource without reading first must fail with TRANSACTION_READ_REQUIRED
      const writesBefore1 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveSource(newSource);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore1, 'Failed saveSource must queue zero writes');
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}`), false);

      // 2. Nonexistent document: Calling getSource first (returning null), then saveSource must succeed
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getSource(sourceId);
        assert.strictEqual(existing, null);
        await tx.saveSource(newSource);
      });
      assert.strictEqual(db.docs.has(`monitoredSources/${sourceId}`), true);

      // 3. Existing document: Calling saveSource without reading first in a new transaction must fail with TRANSACTION_READ_REQUIRED
      const updatedSource: MonitoredSourceRecord = {
        ...newSource,
        version: 2,
        displayName: 'Direct RBW Source Updated',
      };
      const writesBefore2 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveSource(updatedSource);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore2, 'Failed saveSource on existing doc must queue zero writes');

      // 4. Existing document: Calling getSource first, then saveSource must succeed without any hidden read-after-write
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getSource(sourceId);
        assert.ok(existing);
        assert.strictEqual(existing.version, 1);
        await tx.saveSource(updatedSource);
      });
      const stored = db.docs.get(`monitoredSources/${sourceId}`) as MonitoredSourceRecord;
      assert.strictEqual(stored.version, 2);
      assert.strictEqual(stored.displayName, 'Direct RBW Source Updated');
    });

    it('direct adapter: saveImportAttempt requires prior read, fails with TRANSACTION_READ_REQUIRED when unread, and succeeds after getImportAttempt', async () => {
      const importKey = 'src_import:src_direct:art_direct:rev_1';
      const newAttempt: MonitoredSourceImportAttempt = {
        importKey,
        sourceId: 'src_direct',
        providerArtifactId: 'art_direct',
        providerRevision: 'rev_1',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sessionId: 'sess_direct_1',
        recordingId: 'rec_direct_1',
        status: 'initiated',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // 1. Nonexistent document: Calling saveImportAttempt without reading first must fail
      const writesBefore1 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveImportAttempt(newAttempt);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore1, 'Failed saveImportAttempt must queue zero writes');

      // 2. Nonexistent document: Read first (null), then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getImportAttempt(importKey);
        assert.strictEqual(existing, null);
        await tx.saveImportAttempt(newAttempt);
      });
      const stored = await persistence.getImportAttempt(importKey);
      assert.ok(stored);
      assert.strictEqual(stored.status, 'initiated');

      // 3. Existing document: Write without read first fails
      const updatedAttempt: MonitoredSourceImportAttempt = {
        ...newAttempt,
        status: 'uploaded',
        contentHash: 'hash_direct_123',
      };
      const writesBefore2 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveImportAttempt(updatedAttempt);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore2, 'Failed saveImportAttempt on existing doc must queue zero writes');

      // 4. Existing document: Read first, then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getImportAttempt(importKey);
        assert.ok(existing);
        assert.strictEqual(existing.status, 'initiated');
        await tx.saveImportAttempt(updatedAttempt);
      });
      const storedAfter = await persistence.getImportAttempt(importKey);
      assert.strictEqual(storedAfter?.status, 'uploaded');
    });

    it('direct adapter: deleteImportAttempt permits unread blind deletion for provisional record cleanup without read-after-write violations', async () => {
      // Setup existing provisional attempt and content attempt in the database
      const provisionalKey = 'src_import:src_direct:art_cleanup:pending';
      const contentKey = 'src_import:src_direct:art_cleanup:content:sha_abc123';

      const provAttempt: MonitoredSourceImportAttempt = {
        importKey: provisionalKey,
        sourceId: 'src_direct',
        providerArtifactId: 'art_cleanup',
        providerRevision: null,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sessionId: 'sess_clean_1',
        recordingId: 'rec_clean_1',
        status: 'initiated',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const contentAttempt: MonitoredSourceImportAttempt = {
        importKey: contentKey,
        sourceId: 'src_direct',
        providerArtifactId: 'art_cleanup',
        providerRevision: null,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        sessionId: 'sess_clean_1',
        recordingId: 'rec_clean_1',
        status: 'initiated',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // Seed both records in the database (all reads before writes)
      await persistence.runTransaction(async (tx) => {
        await tx.getImportAttempt(provisionalKey);
        await tx.getImportAttempt(contentKey);
        await tx.saveImportAttempt(provAttempt);
        await tx.saveImportAttempt(contentAttempt);
      });

      assert.ok(await persistence.getImportAttempt(provisionalKey));
      assert.ok(await persistence.getImportAttempt(contentKey));

      // 1. Unread deletion of a nonexistent document succeeds idempotently (no TRANSACTION_READ_REQUIRED)
      const deletesBefore1 = db.docDeleteCount;
      await persistence.runTransaction(async (tx) => {
        // Blind delete without prior tx.getImportAttempt
        await tx.deleteImportAttempt('src_import:nonexistent:pending');
      });
      assert.strictEqual(db.docDeleteCount, deletesBefore1 + 1, 'Blind delete must queue deletion');

      // 2. Promotion cleanup pattern: Read content attempt, write content attempt, then blindly delete provisional attempt
      // Under enforceReadBeforeWrite, deleting unread provisionalKey after saveImportAttempt MUST succeed
      // without triggering read-after-write violations or TRANSACTION_READ_REQUIRED.
      const deletesBefore2 = db.docDeleteCount;
      const writesBefore2 = db.docWriteCount;
      await persistence.runTransaction(async (tx) => {
        // Read phase
        const existingContent = await tx.getImportAttempt(contentKey);
        assert.ok(existingContent);

        // Write phase: mutate content attempt
        existingContent.status = 'completed';
        await tx.saveImportAttempt(existingContent);

        // Cleanup phase: blind delete unread provisional attempt without reading it
        await tx.deleteImportAttempt(provisionalKey);
      });

      assert.strictEqual(db.docWriteCount, writesBefore2 + 1, 'Content attempt was updated');
      assert.strictEqual(db.docDeleteCount, deletesBefore2 + 1, 'Provisional attempt deletion was queued');

      // Verify outcomes in database
      const storedProv = await persistence.getImportAttempt(provisionalKey);
      assert.strictEqual(storedProv, null, 'Provisional attempt was deleted from database');
      const storedContent = await persistence.getImportAttempt(contentKey);
      assert.strictEqual(storedContent?.status, 'completed', 'Content attempt was updated to completed');

      // 3. In-transaction cache consistency: reading an attempt after deleteImportAttempt in the same transaction returns null
      await persistence.runTransaction(async (tx) => {
        const toDeleteKey = 'src_import:cache_check:to_delete';
        await tx.deleteImportAttempt(toDeleteKey);
        // Transaction cache was set to null by deleteImportAttempt
        const cached = await tx.getImportAttempt(toDeleteKey);
        assert.strictEqual(cached, null, 'Subsequent getImportAttempt in same transaction returns null');
      });
    });

    it('direct adapter: saveSchedule requires prior read, fails with TRANSACTION_READ_REQUIRED when unread, and succeeds after getSchedule', async () => {
      const scheduleId = 'src_direct_sched_rbw';
      const newSchedule: SourceSyncScheduleRecord = {
        id: scheduleId,
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        status: 'active',
        nextSyncAt: new Date().toISOString(),
        activeDispatchId: null,
        dispatchClaimOwner: null,
        dispatchClaimExpiresAt: null,
        dispatchFencingToken: 1,
        version: 1,
        updatedAt: new Date().toISOString(),
      };

      // 1. Nonexistent document: Calling saveSchedule without reading first must fail
      const writesBefore1 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveSchedule(newSchedule);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore1, 'Failed saveSchedule must queue zero writes');

      // 2. Nonexistent document: Read first (null), then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getSchedule(scheduleId);
        assert.strictEqual(existing, null);
        await tx.saveSchedule(newSchedule);
      });
      const stored = await persistence.getSchedule(scheduleId);
      assert.ok(stored);
      assert.strictEqual(stored.version, 1);

      // 3. Existing document: Write without read first fails
      const updatedSchedule: SourceSyncScheduleRecord = {
        ...newSchedule,
        version: 2,
        status: 'paused',
      };
      const writesBefore2 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveSchedule(updatedSchedule);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore2, 'Failed saveSchedule on existing doc must queue zero writes');

      // 4. Existing document: Read first, then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getSchedule(scheduleId);
        assert.ok(existing);
        assert.strictEqual(existing.version, 1);
        await tx.saveSchedule(updatedSchedule);
      });
      const storedAfter = await persistence.getSchedule(scheduleId);
      assert.strictEqual(storedAfter?.version, 2);
      assert.strictEqual(storedAfter?.status, 'paused');
    });

    it('direct adapter: saveDispatch requires prior read, fails with TRANSACTION_READ_REQUIRED when unread, and succeeds after getDispatch', async () => {
      const dispatchId = 'disp_direct_rbw_1';
      const newDispatch: MonitoredSourceDispatchRecord = {
        id: dispatchId,
        sourceId: 'src_direct_sched_rbw',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        fencingToken: 1,
        claimOwner: 'worker_direct_1',
        claimExpiresAt: Date.now() + 60000,
        status: 'enqueued',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // 1. Nonexistent document: Calling saveDispatch without reading first must fail
      const writesBefore1 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveDispatch(newDispatch);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore1, 'Failed saveDispatch must queue zero writes');

      // 2. Nonexistent document: Read first (null), then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getDispatch(dispatchId);
        assert.strictEqual(existing, null);
        await tx.saveDispatch(newDispatch);
      });
      const stored = await persistence.getDispatch(dispatchId);
      assert.ok(stored);
      assert.strictEqual(stored.status, 'enqueued');

      // 3. Existing document: Write without read first fails
      const updatedDispatch: MonitoredSourceDispatchRecord = {
        ...newDispatch,
        status: 'claimed',
        claimOwner: 'worker_direct_2',
      };
      const writesBefore2 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveDispatch(updatedDispatch);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore2, 'Failed saveDispatch on existing doc must queue zero writes');

      // 4. Existing document: Read first, then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getDispatch(dispatchId);
        assert.ok(existing);
        assert.strictEqual(existing.status, 'enqueued');
        await tx.saveDispatch(updatedDispatch);
      });
      const storedAfter = await persistence.getDispatch(dispatchId);
      assert.strictEqual(storedAfter?.status, 'claimed');
    });

    it('direct adapter: saveDiscovery requires prior read, fails with TRANSACTION_READ_REQUIRED when unread, and succeeds after getDiscovery', async () => {
      const discoveryId = 'disc_direct_rbw_1';
      const newDiscovery: MonitoredSourceDiscoveryRecord = {
        id: discoveryId,
        sourceId: 'src_direct_sched_rbw',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        providerArtifactId: 'file_direct_1',
        fileName: 'interview.mp3',
        fileSize: 1024,
        mimeType: 'audio/mp3',
        providerModifiedAt: new Date().toISOString(),
        providerRevision: 'rev_1',
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // 1. Nonexistent document: Calling saveDiscovery without reading first must fail
      const writesBefore1 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveDiscovery(newDiscovery);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore1, 'Failed saveDiscovery must queue zero writes');

      // 2. Nonexistent document: Read first (null), then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getDiscovery(discoveryId);
        assert.strictEqual(existing, null);
        await tx.saveDiscovery(newDiscovery);
      });
      const stored = await persistence.getDiscovery(discoveryId);
      assert.ok(stored);
      assert.strictEqual(stored.status, 'discovered');

      // 3. Existing document: Write without read first fails
      const updatedDiscovery: MonitoredSourceDiscoveryRecord = {
        ...newDiscovery,
        status: 'processing',
        activeImportKey: 'src_import:direct:art:rev_1',
      };
      const writesBefore2 = db.docWriteCount;
      await assert.rejects(
        async () => {
          await persistence.runTransaction(async (tx) => {
            await tx.saveDiscovery(updatedDiscovery);
          });
        },
        (err: any) => {
          assert.strictEqual(err.code, 'TRANSACTION_READ_REQUIRED');
          return true;
        }
      );
      assert.strictEqual(db.docWriteCount, writesBefore2, 'Failed saveDiscovery on existing doc must queue zero writes');

      // 4. Existing document: Read first, then write succeeds
      await persistence.runTransaction(async (tx) => {
        const existing = await tx.getDiscovery(discoveryId);
        assert.ok(existing);
        assert.strictEqual(existing.status, 'discovered');
        await tx.saveDiscovery(updatedDiscovery);
      });
      const storedAfter = await persistence.getDiscovery(discoveryId);
      assert.strictEqual(storedAfter?.status, 'processing');
    });

    it('direct adapter: mutation isolation on getDispatch ensures caller mutations cannot mutate cached snapshot', async () => {
      const dispatchId = 'disp_mut_iso_1';
      await persistence.saveDispatch({
        id: dispatchId,
        sourceId: 'src_direct_sched_rbw',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        fencingToken: 10,
        claimOwner: 'worker_mut_1',
        claimExpiresAt: Date.now() + 60000,
        status: 'claimed',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await persistence.runTransaction(async (tx) => {
        const d1 = await tx.getDispatch(dispatchId);
        assert.ok(d1);
        assert.strictEqual(d1.fencingToken, 10);
        assert.strictEqual(d1.status, 'claimed');

        // Caller mutates the returned snapshot in-place
        d1.fencingToken = 9999;
        d1.status = 'abandoned';
        (d1 as any).maliciousProperty = true;

        // Subsequent read within the same transaction must return original unmodified snapshot
        const d2 = await tx.getDispatch(dispatchId);
        assert.ok(d2);
        assert.strictEqual(d2.fencingToken, 10, 'Cached snapshot fencingToken must remain unmodified');
        assert.strictEqual(d2.status, 'claimed', 'Cached snapshot status must remain unmodified');
        assert.strictEqual((d2 as any).maliciousProperty, undefined);
      });
    });

    it('direct adapter: mutation isolation on getDiscovery ensures caller mutations cannot mutate cached snapshot', async () => {
      const discoveryId = 'disc_mut_iso_1';
      await persistence.saveDiscovery({
        id: discoveryId,
        sourceId: 'src_direct_sched_rbw',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        providerArtifactId: 'file_mut_1',
        fileName: 'original_name.mp3',
        fileSize: 2048,
        mimeType: 'audio/mp3',
        providerModifiedAt: new Date().toISOString(),
        providerRevision: 'rev_1',
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await persistence.runTransaction(async (tx) => {
        const d1 = await tx.getDiscovery(discoveryId);
        assert.ok(d1);
        assert.strictEqual(d1.fileName, 'original_name.mp3');
        assert.strictEqual(d1.status, 'discovered');

        // Caller mutates the returned object in-place
        d1.fileName = 'tampered_name.mp3';
        d1.status = 'failed';

        // Subsequent read in the same transaction must return original cached values
        const d2 = await tx.getDiscovery(discoveryId);
        assert.ok(d2);
        assert.strictEqual(d2.fileName, 'original_name.mp3', 'Cached discovery fileName must remain isolated');
        assert.strictEqual(d2.status, 'discovered', 'Cached discovery status must remain isolated');
      });
    });

    it('direct adapter: mutation isolation on getCredential ensures caller mutations cannot mutate cached snapshot', async () => {
      const credRef = 'cred_alice_acme';

      await persistence.runTransaction(async (tx) => {
        const c1 = await tx.getCredential(credRef);
        assert.ok(c1);
        assert.strictEqual(c1.status, 'active');
        assert.strictEqual(c1.userId, 'user_alice_123');

        // Caller mutates the returned credential object in-place
        c1.status = 'revoked';
        c1.userId = 'user_tampered_hacker';

        // Subsequent read in the same transaction must return original cached values
        const c2 = await tx.getCredential(credRef);
        assert.ok(c2);
        assert.strictEqual(c2.status, 'active', 'Cached credential status must remain active');
        assert.strictEqual(c2.userId, 'user_alice_123', 'Cached credential userId must remain unmutated');
      });
    });
  });

  // ==========================================================================
  // Part 8: Audit Failure and Retry Safety
  // ==========================================================================

  describe('Part 8: Audit Failure and Retry Safety', () => {
    it('POST /folders: audit failure returns 500, subsequent retry writes missing audit and returns 201', async () => {
      // 1. Simulate audit callback failure
      auditHandler = async () => {
        throw new Error('Simulated audit failure on registration');
      };

      const res1 = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_audit_fail_create',
          displayName: 'Audit Fail Folder',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(res1.status, 500);
      assert.strictEqual(recordedAuditEvents.length, 0, 'No audit event recorded in buffer');

      // 2. Restore audit callback to working
      auditHandler = null;

      // 3. Retry the registration
      const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_audit_fail_create',
          displayName: 'Audit Fail Folder',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(res2.status, 201, 'Retry successfully creates/completes registration');
      assert.strictEqual(recordedAuditEvents.length, 1, 'Missing audit event was recorded on retry');
      assert.strictEqual(recordedAuditEvents[0].action, 'google_drive_folder_registered');
    });

    it('POST /pause: audit failure returns 500, subsequent retry writes missing audit and returns 200', async () => {
      // Normal creation
      const resCreate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_audit_fail_pause',
          displayName: 'Audit Fail Pause Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(resCreate.status, 201);
      const dataCreate: any = await resCreate.json();
      const sourceId = dataCreate.folder.id;
      const initialAudits = recordedAuditEvents.length;

      // Simulate audit callback failure on pause
      auditHandler = async () => {
        throw new Error('Simulated audit failure on pause');
      };

      const resPause1 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(resPause1.status, 500);
      assert.strictEqual(recordedAuditEvents.length, initialAudits, 'No pause audit event recorded');

      // Restore audit callback
      auditHandler = null;

      // Retry pause (even though folder was mutated to 'paused', it must NOT silently bypass missing audit)
      const resPause2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(resPause2.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1, 'Missing pause audit event recorded on retry');
      assert.strictEqual(recordedAuditEvents[recordedAuditEvents.length - 1].action, 'google_drive_folder_paused');
    });

    it('POST /resume: audit failure returns 500, subsequent retry writes missing audit and returns 200', async () => {
      // Create and pause folder
      const resCreate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_audit_fail_resume',
          displayName: 'Audit Fail Resume Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      const dataCreate: any = await resCreate.json();
      const sourceId = dataCreate.folder.id;

      await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, { method: 'POST' });
      const baseAudits = recordedAuditEvents.length;

      // Simulate audit failure on resume
      auditHandler = async () => {
        throw new Error('Simulated audit failure on resume');
      };

      const resResume1 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(resResume1.status, 500);
      assert.strictEqual(recordedAuditEvents.length, baseAudits);

      // Restore audit callback
      auditHandler = null;

      // Retry resume
      const resResume2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(resResume2.status, 200);
      assert.strictEqual(recordedAuditEvents.length, baseAudits + 1, 'Missing resume audit event recorded on retry');
      assert.strictEqual(recordedAuditEvents[recordedAuditEvents.length - 1].action, 'google_drive_folder_resumed');
    });

    it('DELETE: audit failure returns 500, subsequent retry writes missing audit and returns 200', async () => {
      // Create folder
      const resCreate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_audit_fail_del',
          displayName: 'Audit Fail Delete Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      const dataCreate: any = await resCreate.json();
      const sourceId = dataCreate.folder.id;
      const baseAudits = recordedAuditEvents.length;

      // Simulate audit failure on delete
      auditHandler = async () => {
        throw new Error('Simulated audit failure on delete');
      };

      const resDel1 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDel1.status, 500);
      assert.strictEqual(recordedAuditEvents.length, baseAudits);

      // Restore audit callback
      auditHandler = null;

      // Retry delete
      const resDel2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDel2.status, 200);
      assert.strictEqual(recordedAuditEvents.length, baseAudits + 1, 'Missing delete audit event recorded on retry');
      assert.strictEqual(recordedAuditEvents[recordedAuditEvents.length - 1].action, 'google_drive_folder_deleted');
    });

    it('cross-user admin retry of un-audited folder registration is rejected (HTTP 403) while original owner retry recovers audit with Alice attribution', async () => {
      // Step 1: User A (Alice) attempts folder registration, but audit fails (HTTP 500)
      currentUser = { uid: 'user_alice_123', email: 'alice@acme.corp', orgId: 'org_acme' };
      auditHandler = async () => {
        throw new Error('Simulated audit failure during Alice registration');
      };

      const resAlice = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_alice_b_retry',
          displayName: 'Alice Folder Bob Retry',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(resAlice.status, 500);
      assert.strictEqual(recordedAuditEvents.length, 0);

      const sourceDocKey = Array.from(db.docs.keys()).find(
        (k) => k.startsWith('monitoredSources/') && db.docs.get(k)?.folderId === 'folder_alice_b_retry'
      );
      assert.ok(sourceDocKey, 'Transactional source record must be committed');
      const expectedSourceId = sourceDocKey.replace('monitoredSources/', '');
      const committedSourceSnapshot = JSON.stringify(db.docs.get(`monitoredSources/${expectedSourceId}`));
      const committedScheduleSnapshot = JSON.stringify(db.docs.get(`sourceSyncSchedules/${expectedSourceId}`));
      const aliceCredSnapshot = JSON.stringify(db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_acme`));
      assert.ok(committedScheduleSnapshot, 'Transactional schedule record must be committed');

      // Step 2: Restore audit handler; Bob (org_admin) attempts cross-user retry using Alice's credential -> 403 FORBIDDEN
      auditHandler = null;
      currentUser = {
        uid: 'user_bob_admin',
        email: 'bob@acme.corp',
        orgId: 'org_acme',
      };

      const resBob = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_alice_b_retry',
          displayName: 'Alice Folder Bob Retry',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(resBob.status, 403);
      const bobData: any = await resBob.json();
      assert.strictEqual(bobData.error, 'FORBIDDEN');
      assert.strictEqual(recordedAuditEvents.length, 0, 'Bob cross-user retry must not record any audit event');
      assert.strictEqual(
        JSON.stringify(db.docs.get(`monitoredSources/${expectedSourceId}`)),
        committedSourceSnapshot,
        'Bob rejected retry must not mutate source'
      );
      assert.strictEqual(
        JSON.stringify(db.docs.get(`sourceSyncSchedules/${expectedSourceId}`)),
        committedScheduleSnapshot,
        'Bob rejected retry must not mutate schedule'
      );
      assert.strictEqual(
        JSON.stringify(db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_acme`)),
        aliceCredSnapshot,
        'Bob rejected retry must not mutate credential'
      );

      // Step 3: Alice (original credential owner) retries -> recovers missing audit event with Alice attribution
      currentUser = { uid: 'user_alice_123', email: 'alice@acme.corp', orgId: 'org_acme' };
      const resAliceRetry = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_alice_b_retry',
          displayName: 'Alice Folder Bob Retry',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(resAliceRetry.status, 201);
      assert.strictEqual(recordedAuditEvents.length, 1);
      const audit = recordedAuditEvents[0];
      assert.strictEqual(audit.actorUserId, 'user_alice_123', 'Audit actor MUST be Alice');
      assert.strictEqual(audit.actorEmail, 'alice@acme.corp');
      assert.strictEqual(audit.action, 'google_drive_folder_registered');

      // Duplicate retry by Alice does NOT produce a duplicate audit event
      const resAliceDup = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_alice_b_retry',
          displayName: 'Alice Folder Bob Retry',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(resAliceDup.status, 409);
      assert.strictEqual(recordedAuditEvents.length, 1, 'No duplicate audit record created');
    });

    it('original actor attribution preserved when User B (admin) retries un-audited folder pause initiated by User A', async () => {
      // Create folder by Alice
      currentUser = { uid: 'user_alice_123', email: 'alice@acme.corp', orgId: 'org_acme' };
      const resCreate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_pause_actor_attr',
          displayName: 'Pause Actor Attr Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      const dataCreate: any = await resCreate.json();
      const sourceId = dataCreate.folder.id;
      const initialAudits = recordedAuditEvents.length;

      // Alice attempts pause, audit fails
      auditHandler = async () => {
        throw new Error('Audit failure on Alice pause');
      };
      const resPauseAlice = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(resPauseAlice.status, 500);
      assert.strictEqual(recordedAuditEvents.length, initialAudits);

      // Restore audit
      auditHandler = null;

      // Bob (admin) retries pause
      currentUser = { uid: 'user_bob_admin', email: 'bob@acme.corp', orgId: 'org_acme' };
      const resPauseBob = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(resPauseBob.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1);

      const audit = recordedAuditEvents[recordedAuditEvents.length - 1];
      assert.strictEqual(audit.actorUserId, 'user_alice_123', 'Audit actor preserved as Alice');
      assert.strictEqual(audit.actorEmail, 'alice@acme.corp');
      assert.strictEqual(audit.action, 'google_drive_folder_paused');
      assert.strictEqual(audit.metadata.pausedBy, 'user_alice_123');
      assert.strictEqual(audit.metadata.retriedBy, 'user_bob_admin');

      // Repeated retry by Bob does NOT produce duplicate audit
      const resPauseBob2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, {
        method: 'POST',
      });
      assert.strictEqual(resPauseBob2.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1, 'No duplicate audit record created');
    });

    it('original actor attribution preserved when User B (admin) retries un-audited folder resume initiated by User A', async () => {
      // Create and pause folder
      currentUser = { uid: 'user_alice_123', email: 'alice@acme.corp', orgId: 'org_acme' };
      const resCreate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_resume_actor_attr',
          displayName: 'Resume Actor Attr Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      const dataCreate: any = await resCreate.json();
      const sourceId = dataCreate.folder.id;
      await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, { method: 'POST' });
      const initialAudits = recordedAuditEvents.length;

      // Alice attempts resume, audit fails
      auditHandler = async () => {
        throw new Error('Audit failure on Alice resume');
      };
      const resResumeAlice = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(resResumeAlice.status, 500);
      assert.strictEqual(recordedAuditEvents.length, initialAudits);

      // Restore audit
      auditHandler = null;

      // Bob (admin) retries resume
      currentUser = { uid: 'user_bob_admin', email: 'bob@acme.corp', orgId: 'org_acme' };
      const resResumeBob = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(resResumeBob.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1);

      const audit = recordedAuditEvents[recordedAuditEvents.length - 1];
      assert.strictEqual(audit.actorUserId, 'user_alice_123', 'Audit actor preserved as Alice');
      assert.strictEqual(audit.actorEmail, 'alice@acme.corp');
      assert.strictEqual(audit.action, 'google_drive_folder_resumed');
      assert.strictEqual(audit.metadata.resumedBy, 'user_alice_123');
      assert.strictEqual(audit.metadata.retriedBy, 'user_bob_admin');

      // Repeated retry by Bob does NOT produce duplicate audit
      const resResumeBob2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, {
        method: 'POST',
      });
      assert.strictEqual(resResumeBob2.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1, 'No duplicate audit record created');
    });

    it('original actor attribution preserved when User B (admin) retries un-audited folder delete initiated by User A', async () => {
      // Create folder
      currentUser = { uid: 'user_alice_123', email: 'alice@acme.corp', orgId: 'org_acme' };
      const resCreate = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_del_actor_attr',
          displayName: 'Delete Actor Attr Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      const dataCreate: any = await resCreate.json();
      const sourceId = dataCreate.folder.id;
      const initialAudits = recordedAuditEvents.length;

      // Alice attempts delete, audit fails
      auditHandler = async () => {
        throw new Error('Audit failure on Alice delete');
      };
      const resDelAlice = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDelAlice.status, 500);
      assert.strictEqual(recordedAuditEvents.length, initialAudits);

      // Restore audit
      auditHandler = null;

      // Bob (admin) retries delete
      currentUser = { uid: 'user_bob_admin', email: 'bob@acme.corp', orgId: 'org_acme' };
      const resDelBob = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDelBob.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1);

      const audit = recordedAuditEvents[recordedAuditEvents.length - 1];
      assert.strictEqual(audit.actorUserId, 'user_alice_123', 'Audit actor preserved as Alice');
      assert.strictEqual(audit.actorEmail, 'alice@acme.corp');
      assert.strictEqual(audit.action, 'google_drive_folder_deleted');
      assert.strictEqual(audit.metadata.deletedBy, 'user_alice_123');
      assert.strictEqual(audit.metadata.retriedBy, 'user_bob_admin');

      // Repeated retry by Bob does NOT produce duplicate audit
      const resDelBob2 = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, {
        method: 'DELETE',
      });
      assert.strictEqual(resDelBob2.status, 200);
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 1, 'No duplicate audit record created');
    });
  });

  // ==========================================================================
  // Part 9: Strengthened Zero-Side-Effect Guarantees for Unauthorized Requests
  // ==========================================================================

  describe('Part 9: Strengthened Zero-Side-Effect Guarantees for Unauthorized Requests', () => {
    it('unauthenticated request (401) results in ZERO database reads, writes, and audit events', async () => {
      currentUser = null;
      db.resetCounters();
      const initialSnap = db.getSnapshot();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: 'folder_noauth', credentialId: 'cred_alice_acme' }),
      });

      assert.strictEqual(res.status, 401);
      const finalSnap = db.getSnapshot();
      assert.strictEqual(finalSnap.membershipReads, 0, 'Zero membership reads on 401');
      assert.strictEqual(finalSnap.credentialReads, 0, 'Zero credential reads on 401');
      assert.strictEqual(finalSnap.sourceReads, 0, 'Zero source reads on 401');
      assert.strictEqual(finalSnap.scheduleReads, 0, 'Zero schedule reads on 401');
      assert.strictEqual(finalSnap.totalWrites, initialSnap.totalWrites, 'Zero writes on 401');
      assert.strictEqual(recordedAuditEvents.length, 0, 'Zero audit logs on 401');
    });

    it('revoked membership (403) on POST /folders performs ONLY membership reads, ZERO credential or source reads', async () => {
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'revoked',
      });

      db.resetCounters();
      const initialSnap = db.getSnapshot();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_revoked_member',
          credentialId: 'cred_alice_acme',
        }),
      });

      assert.strictEqual(res.status, 403);
      const finalSnap = db.getSnapshot();
      assert.ok(finalSnap.membershipReads >= 1, 'Membership read performed for revalidation');
      assert.strictEqual(finalSnap.credentialReads, 0, 'Zero credential reads when membership is rejected');
      assert.strictEqual(finalSnap.sourceReads, 0, 'Zero source reads when membership is rejected');
      assert.strictEqual(finalSnap.scheduleReads, 0, 'Zero schedule reads when membership is rejected');
      assert.strictEqual(finalSnap.totalWrites, initialSnap.totalWrites, 'Zero writes on rejection');
      assert.strictEqual(recordedAuditEvents.length, 0, 'Zero audit logs on rejection');
    });

    it('revoked membership (403) on GET /folders/:id performs ONLY membership reads, ZERO source reads', async () => {
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'revoked',
      });

      db.resetCounters();
      const initialSnap = db.getSnapshot();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_alice_1`);
      assert.strictEqual(res.status, 403);

      const finalSnap = db.getSnapshot();
      assert.ok(finalSnap.membershipReads >= 1, 'Membership read performed');
      assert.strictEqual(finalSnap.sourceReads, 0, 'Source was NOT read before membership check succeeded');
      assert.strictEqual(finalSnap.totalWrites, initialSnap.totalWrites, 'Zero writes');
    });

    it('cross-tenant DELETE (404) performs ZERO writes, ZERO schedule reads, and ZERO audit events', async () => {
      // Alice is active member in Acme, trying to delete Wayne Corp's folder
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'active',
      });

      db.resetCounters();
      const initialSnap = db.getSnapshot();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders/src_foreign`, {
        method: 'DELETE',
      });
      assert.strictEqual(res.status, 404);

      const finalSnap = db.getSnapshot();
      assert.strictEqual(finalSnap.sourceReads, 1, 'Source read to evaluate tenant');
      assert.strictEqual(finalSnap.scheduleReads, 0, 'Schedule NOT read for foreign tenant folder');
      assert.strictEqual(finalSnap.credentialReads, 0, 'Credential NOT read');
      assert.strictEqual(finalSnap.totalWrites, initialSnap.totalWrites, 'Zero writes');
      assert.strictEqual(recordedAuditEvents.length, 0, 'Zero audit logs');
    });

    it('[POSITIVE CONTROL] authorized operations execute runner, write database records, and emit audit events', async () => {
      currentUser = {
        uid: 'user_alice_123',
        email: 'alice@acme.corp',
        orgId: 'org_acme',
      };
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'active',
      });

      db.resetCounters();
      const initialAudits = recordedAuditEvents.length;

      // 1. Create
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          folderId: 'folder_pos_control',
          displayName: 'Positive Control Folder',
          credentialId: 'cred_alice_acme',
        }),
      });
      assert.strictEqual(res.status, 201);
      const data: any = await res.json();
      const sourceId = data.folder.id;

      // 2. Pause
      const resPause = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/pause`, { method: 'POST' });
      assert.strictEqual(resPause.status, 200);

      // 3. Resume
      const resResume = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}/resume`, { method: 'POST' });
      assert.strictEqual(resResume.status, 200);

      // 4. Delete
      const resDel = await fetch(`${baseUrl}/api/integrations/google-drive/folders/${sourceId}`, { method: 'DELETE' });
      assert.strictEqual(resDel.status, 200);

      // Check final mutations and audit records
      const finalSnap = db.getSnapshot();
      assert.ok(finalSnap.totalWrites >= 4, 'Mutations performed for all operations');
      assert.strictEqual(recordedAuditEvents.length, initialAudits + 4, 'Audit events recorded for create, pause, resume, delete');
    });
  });
});
