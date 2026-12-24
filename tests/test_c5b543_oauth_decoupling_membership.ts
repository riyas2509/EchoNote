/**
 * Phase 2, Step C.5B.5.4.3: OAuth Route Activation Decoupling & Active-Membership Revalidation
 *
 * Verifies:
 * 1. OAuth Route Activation Decoupling:
 *    - OAuth routes are registered when monitoredSourceActivation.enabled = true
 *    - OAuth routes are registered when monitoredSourceActivation.enabled = false
 *    - Monitored source worker routes are registered when enabled, and NOT registered (404) when disabled
 *    - requireAuth middleware protection is enforced on all OAuth routes
 * 2. Active Organization Membership Authorization:
 *    - Active member succeeds
 *    - Missing membership is rejected with 403
 *    - Revoked membership is rejected with 403
 *    - Disabled membership is rejected with 403
 *    - Insufficient role or permission is rejected with 403
 *    - Client-supplied organization ID cannot override authoritative tenant context
 *    - Previously authorized user session cannot bypass current membership checks
 * 3. OAuth State Lifecycle & Atomic Consumption Verification (Correction 1):
 *    - Valid state succeeds in callback and creates credential
 *    - Missing transaction support on state creation fails closed
 *    - Missing transaction support on callback rejects before code exchange
 *    - Missing state document on server rejected before code exchange
 *    - Nonce mismatch rejected before code exchange
 *    - Stored user mismatch rejected before code exchange
 *    - Stored organization mismatch rejected before code exchange
 *    - Stored provider mismatch rejected before code exchange
 *    - Expired stored state rejected before code exchange
 *    - Already-consumed state rejected before code exchange (replay protection)
 *    - Concurrent callback attempts: only one succeeds, second rejected with replay error
 *    - Tampered HMAC signature on state token is rejected with 400 Bad Request
 *    - State cannot be used by a different user (403)
 *    - Callback with revoked membership is rejected with 403 BEFORE credential persistence
 *    - Zero token exchange and zero credential writes on any state validation failure
 * 4. Return URL Security Policy Verification (Correction 2):
 *    - Non-empty string within documented maximum length of 2,048 characters
 *    - Relative path beginning with exactly one '/'
 *    - Rejects protocol-relative paths ('//')
 *    - Rejects backslashes anywhere in the value ('\')
 *    - Rejects URI schemes (in path part or leading)
 *    - Rejects control characters (0x00-0x1F and 0x7F DEL)
 *    - Rejects silent normalization (leading/trailing whitespace)
 *    - Tested on both unit validator and HTTP endpoint
 * 5. Pre-Authorization Credential Reads, Tenant Isolation & Existence Masking (Correction 3):
 *    - Foreign tenant credential GET returns 404 NOT_FOUND (preventing existence leak)
 *    - Foreign tenant credential DELETE returns 404 NOT_FOUND
 *    - Foreign tenant credential refresh returns 404 NOT_FOUND
 *    - Non-existent credential returns 404 NOT_FOUND (identical to foreign tenant)
 *    - Deactivated member credential GET rejected with 403 with ZERO credential reads
 *    - Deactivated member credential DELETE rejected with 403 with ZERO credential reads and 0 writes
 *    - Intra-tenant regular member cannot access another member's credential (403)
 *    - Intra-tenant org admin / owner CAN access and disconnect member's credential (200)
 *    - Personal credential isolation: User B querying User A personal credential returns 404
 *    - Personal credential owner (User A) CAN access and disconnect personal credential (200)
 *    - Distinguishes and asserts on database reads: membership reads vs credential reads vs writes
 * 6. Production server.ts Static Wiring Invariants
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import express, { Express, Request, Response, NextFunction } from 'express';

import {
  registerGoogleDriveOAuthRoutes,
  revalidateOrgMembership,
  isSafeReturnUrl,
  RETURN_URL_MAX_LENGTH,
} from '../lib/googleDriveOAuthRoutes.js';
import {
  GoogleDriveOAuthConnectionService,
  OAUTH_STATES_COLLECTION,
  OAUTH_STATE_MAX_AGE_MS,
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
  registerMonitoredSourceDispatchRoutes,
} from '../lib/monitoredSourceDispatchService.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import type {
  MonitoredSourceCredentialRecord,
  GoogleDriveOAuthStatePayload,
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
  stateReads: number;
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
  membershipReadCount = 0;
  credentialReadCount = 0;
  stateReadCount = 0;
  docWriteCount = 0;
  docDeleteCount = 0;
  transactionCount = 0;

  private txLock: Promise<void> = Promise.resolve();

  getSnapshot(): FirestoreOperationCounters {
    return {
      queryReads: this.queryReadCount,
      docReads: this.docReadCount,
      membershipReads: this.membershipReadCount,
      credentialReads: this.credentialReadCount,
      stateReads: this.stateReadCount,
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
    this.membershipReadCount = 0;
    this.credentialReadCount = 0;
    this.stateReadCount = 0;
    this.docWriteCount = 0;
    this.docDeleteCount = 0;
    this.transactionCount = 0;
  }

  private trackReadPath(p: string) {
    this.docReadCount++;
    if (p.startsWith('organizations') || p.startsWith('orgMembers')) {
      this.membershipReadCount++;
    } else if (p.startsWith(CREDENTIALS_COLLECTION)) {
      this.credentialReadCount++;
    } else if (p.startsWith(OAUTH_STATES_COLLECTION)) {
      this.stateReadCount++;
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
    const prevLock = this.txLock;
    let releaseLock: () => void = () => {};
    this.txLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await prevLock;
    try {
      this.transactionCount++;
      const pendingWrites = new Map<string, Record<string, any>>();
      const pendingDeletes = new Set<string>();

      const tx = {
        get: async (docRef: { path: string }) => {
          this.trackReadPath(docRef.path);
          const data = this.docs.get(docRef.path);
          return {
            id: docRef.path.split('/').pop() || '',
            path: docRef.path,
            exists: Boolean(data),
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set: (docRef: { path: string }, data: Record<string, any>, options?: { merge?: boolean }) => {
          this.docWriteCount++;
          if (options?.merge) {
            const existing = pendingWrites.get(docRef.path) ?? this.docs.get(docRef.path) ?? {};
            pendingWrites.set(docRef.path, structuredClone({ ...existing, ...data }));
          } else {
            pendingWrites.set(docRef.path, structuredClone(data));
          }
        },
        delete: (docRef: { path: string }) => {
          this.docDeleteCount++;
          pendingDeletes.add(docRef.path);
        },
      };

      const result = await fn(tx);

      for (const [p, d] of pendingWrites.entries()) {
        this.docs.set(p, d);
      }
      for (const p of pendingDeletes) {
        this.docs.delete(p);
      }
      return result;
    } finally {
      releaseLock();
    }
  }
}

// Mock OAuth2Client
export class MockOAuth2Client implements OAuth2ClientLike {
  public getTokenCallCount = 0;
  public tokensToReturn: any = {
    access_token: 'mock_access_token_xyz',
    refresh_token: 'mock_refresh_token_secret_123',
    id_token: 'mock_id_token_jwt',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    token_type: 'Bearer',
    expiry_date: Date.now() + 3600 * 1000,
  };

  generateAuthUrl(options: any): string {
    return `https://accounts.google.com/o/oauth2/v2/auth?client_id=mock_client_id&state=${options.state}&scope=${encodeURIComponent(options.scope.join(' '))}`;
  }

  async getToken(code: string): Promise<{ tokens: any }> {
    this.getTokenCallCount++;
    if (code === 'invalid_code') {
      throw new Error('invalid_grant: Bad code');
    }
    return { tokens: this.tokensToReturn };
  }

  async verifyIdToken(options: { idToken: string }): Promise<{ getPayload(): any }> {
    return {
      getPayload: () => ({
        iss: 'https://accounts.google.com',
        aud: 'mock_client_id_123',
        sub: 'mock_google_subject_999',
        email: 'mock_connected_user@example.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    };
  }

  setCredentials(credentials: any): void {}

  async getAccessToken(): Promise<{ token?: string | null }> {
    return { token: 'mock_refreshed_access_token_456' };
  }

  async revokeToken(token: string): Promise<any> {
    return { success: true };
  }
}

// Middleware factory for requireAuth in tests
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

describe('Phase 2, Step C.5B.5.4.3: OAuth Route Activation Decoupling & Active-Membership Revalidation', () => {
  const TEST_STATE_SECRET = 'test_state_hmac_secret_key_at_least_32_bytes_long';
  let db: InstrumentedMockFirestore;
  let mockOAuthClient: MockOAuth2Client;
  let credentialStore: MonitoredSourceCredentialStore;
  let connectionService: GoogleDriveOAuthConnectionService;
  let tokenProvider: GoogleDriveOAuthTokenProvider;
  let app: Express;
  let server: http.Server;
  let baseUrl: string;
  let recordedAuditEvents: any[] = [];

  // Active session user state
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

    // Default setup: Alice in Acme Corp (active org member)
    currentUser = {
      uid: 'user_alice_123',
      email: 'alice@acme.corp',
      orgId: 'org_acme',
    };

    // Seed organization in mock Firestore
    db.docs.set('organizations/org_acme', {
      id: 'org_acme',
      name: 'Acme Corporation',
      ownerUserId: 'user_owner_000',
    });

    // Seed active membership
    db.docs.set('orgMembers/mem_alice', {
      id: 'mem_alice',
      orgId: 'org_acme',
      userId: 'user_alice_123',
      email: 'alice@acme.corp',
      role: 'member',
      status: 'active',
    });

    // Initialize stores and services
    credentialStore = new MonitoredSourceCredentialStore(db as any);
    connectionService = new GoogleDriveOAuthConnectionService({
      db: db as any,
      credentialStore,
      clientId: 'mock_client_id_123',
      clientSecret: 'mock_client_secret_xyz',
      redirectUri: 'https://app.echonote.io/api/integrations/google-drive/callback',
      stateSecret: TEST_STATE_SECRET,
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

    // Register routes with canonical dependencies
    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService,
      credentialStore,
      tokenProvider,
      requireAuth: createAuthMiddleware(() => currentUser),
      db,
      recordOrgAuditEvent: async (_auditDb: any, event: any) => {
        recordedAuditEvents.push(event);
      },
    });

    // Start ephemeral HTTP server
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
  // Part 1: Route Registration Decoupling Verification
  // ==========================================================================

  describe('Part 1: Route Registration Decoupling Verification', () => {
    it('registers OAuth routes when monitored-source activation is enabled', async () => {
      const testApp = express();
      testApp.use(express.json());

      const monitoredSourceEnabled = true;

      // 1. Google Drive OAuth routes registered independently
      registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
        app: testApp,
        connectionService,
        credentialStore,
        tokenProvider,
        requireAuth: createAuthMiddleware(() => currentUser),
        db,
      });

      // 2. Monitored source worker routes guarded by monitoredSourceActivation.enabled
      if (monitoredSourceEnabled) {
        const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
        registerMonitoredSourceDispatchRoutes({
          app: testApp,
          persistence,
          authenticateWorker: async () => ({ authorized: false, reason: 'unauthorized' }),
        });
      }

      const s = await new Promise<http.Server>((res) => {
        const serverInstance = testApp.listen(0, () => res(serverInstance));
      });
      const port = (s.address() as any).port;

      try {
        const authUrlRes = await fetch(`http://127.0.0.1:${port}/api/integrations/google-drive/auth-url`);
        assert.strictEqual(authUrlRes.status, 200);

        const statusRes = await fetch(`http://127.0.0.1:${port}/api/integrations/google-drive/status`);
        assert.strictEqual(statusRes.status, 200);

        const workerRes = await fetch(`http://127.0.0.1:${port}/api/internal/workers/monitored-source-sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.strictEqual(workerRes.status, 401);
      } finally {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    });

    it('registers OAuth routes when monitored-source activation is disabled (monitoredSourceActivation.enabled = false)', async () => {
      const testApp = express();
      testApp.use(express.json());

      const monitoredSourceEnabled = false;

      // Decoupled registration: OAuth routes MUST still be registered
      registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
        app: testApp,
        connectionService,
        credentialStore,
        tokenProvider,
        requireAuth: createAuthMiddleware(() => currentUser),
        db,
      });

      // Worker routes are NOT registered when disabled
      if (monitoredSourceEnabled) {
        const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
        registerMonitoredSourceDispatchRoutes({
          app: testApp,
          persistence,
          authenticateWorker: async () => ({ authorized: false, reason: 'unauthorized' }),
        });
      }

      const s = await new Promise<http.Server>((res) => {
        const serverInstance = testApp.listen(0, () => res(serverInstance));
      });
      const port = (s.address() as any).port;

      try {
        const authUrlRes = await fetch(`http://127.0.0.1:${port}/api/integrations/google-drive/auth-url`);
        assert.strictEqual(authUrlRes.status, 200);

        const statusRes = await fetch(`http://127.0.0.1:${port}/api/integrations/google-drive/status`);
        assert.strictEqual(statusRes.status, 200);

        const workerSyncRes = await fetch(`http://127.0.0.1:${port}/api/internal/workers/monitored-source-sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        assert.strictEqual(workerSyncRes.status, 404);

        const workerDispatchRes = await fetch(`http://127.0.0.1:${port}/api/internal/workers/monitored-source-dispatch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        assert.strictEqual(workerDispatchRes.status, 404);

        const workerReapRes = await fetch(`http://127.0.0.1:${port}/api/internal/workers/monitored-source-reap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        assert.strictEqual(workerReapRes.status, 404);
      } finally {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    });

    it('enforces requireAuth: rejects unauthenticated requests with HTTP 401 on all OAuth routes', async () => {
      currentUser = null; // Unauthenticated

      const authUrlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(authUrlRes.status, 401);

      const callbackRes = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=c&state=s`);
      assert.strictEqual(callbackRes.status, 401);

      const statusRes = await fetch(`${baseUrl}/api/integrations/google-drive/status`);
      assert.strictEqual(statusRes.status, 401);

      const deleteRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_1`, {
        method: 'DELETE',
      });
      assert.strictEqual(deleteRes.status, 401);
    });
  });

  // ==========================================================================
  // Part 2: Active Organization Membership Authorization Verification
  // ==========================================================================

  describe('Part 2: Active Organization Membership Authorization Verification', () => {
    it('active authorized member succeeds when generating OAuth auth URL', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.ok(data.url && data.url.includes('accounts.google.com'));
      assert.ok(data.state && typeof data.state === 'string');
    });

    it('personal workspace (null organizationId) succeeds without organization membership requirement', async () => {
      currentUser = {
        uid: 'personal_user_1',
        email: 'person@gmail.com',
        orgId: null,
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 200);
      const data: any = await res.json();
      assert.ok(data.url);
    });

    it('missing organization membership is rejected with HTTP 403 Forbidden', async () => {
      currentUser = {
        uid: 'user_stranger',
        email: 'stranger@nowhere.com',
        orgId: 'org_acme', // Claims org_acme, but has no record in orgMembers
      };

      const baseline = db.getSnapshot();
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');

      const after = db.getSnapshot();
      assert.strictEqual(after.totalWrites, baseline.totalWrites);
    });

    it('revoked membership (status: revoked) is rejected with HTTP 403 Forbidden', async () => {
      db.docs.set('orgMembers/mem_revoked', {
        id: 'mem_revoked',
        orgId: 'org_acme',
        userId: 'user_revoked_123',
        email: 'revoked@acme.corp',
        role: 'member',
        status: 'revoked',
      });

      currentUser = {
        uid: 'user_revoked_123',
        email: 'revoked@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });

    it('disabled membership (status: disabled) is rejected with HTTP 403 Forbidden', async () => {
      db.docs.set('orgMembers/mem_disabled', {
        id: 'mem_disabled',
        orgId: 'org_acme',
        userId: 'user_disabled_123',
        email: 'disabled@acme.corp',
        role: 'member',
        status: 'disabled',
      });

      currentUser = {
        uid: 'user_disabled_123',
        email: 'disabled@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });

    it('insufficient role (role: guest / external not permitted) is rejected with HTTP 403 Forbidden', async () => {
      db.docs.set('orgMembers/mem_guest', {
        id: 'mem_guest',
        orgId: 'org_acme',
        userId: 'user_guest_123',
        email: 'guest@acme.corp',
        role: 'unauthorized_role_visitor',
        status: 'active',
      });

      currentUser = {
        uid: 'user_guest_123',
        email: 'guest@acme.corp',
        orgId: 'org_acme',
      };

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });

    it('client-supplied organizationId cannot override authoritative tenant context', async () => {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url?organizationId=org_target`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });

    it('stale token orgId where user was removed from Firestore orgMembers fails closed with HTTP 403', async () => {
      db.docs.delete('orgMembers/mem_alice');

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
    });
  });

  // ==========================================================================
  // Part 3: OAuth State Lifecycle & Atomic Consumption Verification (Correction 1)
  // ==========================================================================

  describe('Part 3: OAuth State Lifecycle & Atomic Consumption Verification (Correction 1)', () => {
    it('valid state and active member completes callback, encrypts token, and creates credential record', async () => {
      const urlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      const { state } = (await urlRes.json()) as { state: string };

      const baseline = db.getSnapshot();

      const cbRes = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_auth_code_123&state=${encodeURIComponent(state)}`);
      assert.strictEqual(cbRes.status, 200);
      const cbData: any = await cbRes.json();
      assert.strictEqual(cbData.success, true);
      assert.ok(cbData.credentialId);
      assert.strictEqual(cbData.provider, 'google_drive');
      assert.strictEqual(cbData.status, 'active');
      assert.strictEqual(cbData.encryptedRefreshToken, undefined);
      assert.strictEqual(cbData.refreshToken, undefined);

      const saved = db.docs.get(`${CREDENTIALS_COLLECTION}/${cbData.credentialId}`);
      assert.ok(saved);
      assert.strictEqual(saved.organizationId, 'org_acme');
      assert.strictEqual(saved.userId, 'user_alice_123');
      assert.ok(saved.encryptedRefreshToken?.ciphertext);

      const after = db.getSnapshot();
      assert.ok(after.totalWrites > baseline.totalWrites);
    });

    it('missing transaction support on state creation fails closed and does not return usable state', async () => {
      const noTxDb: any = {
        collection: () => ({ doc: () => ({ set: async () => {} }) }),
        runTransaction: undefined, // Missing transaction support!
      };
      const unbackedService = new GoogleDriveOAuthConnectionService({
        db: noTxDb,
        credentialStore,
        clientId: 'mock_client_id_123',
        clientSecret: 'mock_client_secret_xyz',
        redirectUri: 'https://app.echonote.io/api/integrations/google-drive/callback',
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      await assert.rejects(
        () => unbackedService.createAuthorizationUrl({ organizationId: 'org_acme', userId: 'user_alice_123' }),
        /Atomic transaction support is required/
      );
    });

    it('missing transaction support on callback state consumption rejects before code exchange', async () => {
      // 1. Generate auth URL with normal db
      const urlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      const { state } = (await urlRes.json()) as { state: string };

      // 2. Instantiate service with db missing runTransaction
      const noTxDb: any = {
        collection: (name: string) => db.collection(name),
        runTransaction: undefined,
      };
      const noTxService = new GoogleDriveOAuthConnectionService({
        db: noTxDb,
        credentialStore,
        clientId: 'mock_client_id_123',
        clientSecret: 'mock_client_secret_xyz',
        redirectUri: 'https://app.echonote.io/api/integrations/google-drive/callback',
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const initialCredCount = Array.from(db.docs.keys()).filter((k) => k.startsWith(CREDENTIALS_COLLECTION)).length;

      await assert.rejects(
        () =>
          noTxService.handleCallback({
            code: 'test_code',
            state,
            sessionUser: { organizationId: 'org_acme', userId: 'user_alice_123' },
          }),
        /Atomic transaction support is required/
      );

      // Verify ZERO code exchange and ZERO credential writes
      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
      const finalCredCount = Array.from(db.docs.keys()).filter((k) => k.startsWith(CREDENTIALS_COLLECTION)).length;
      assert.strictEqual(finalCredCount, initialCredCount);
    });

    it('missing state document on server is rejected before code exchange', async () => {
      // Valid signed token for a non-existent stateId
      const payload: GoogleDriveOAuthStatePayload = {
        stateId: 'gdrive_state_nonexistent_999',
        nonce: 'nonce_random_abc',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() + 60000,
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const missingDocState = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(missingDocState)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('does not exist on server'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('nonce mismatch between state record and signed payload is rejected before code exchange', async () => {
      // Create state record in DB with nonce 'stored_nonce_AAA'
      const stateId = 'state_nonce_mismatch_test';
      db.docs.set(`${OAUTH_STATES_COLLECTION}/${stateId}`, {
        id: stateId,
        nonce: 'stored_nonce_AAA',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        consumed: false,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });

      // Sign payload with nonce 'signed_nonce_BBB'
      const payload: GoogleDriveOAuthStatePayload = {
        stateId,
        nonce: 'signed_nonce_BBB',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() + 60000,
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const stateToken = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(stateToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('nonce mismatch'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('stored user mismatch is rejected before code exchange', async () => {
      const stateId = 'state_user_mismatch_test';
      db.docs.set(`${OAUTH_STATES_COLLECTION}/${stateId}`, {
        id: stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_victim_diff', // DB says victim
        provider: 'google_drive',
        consumed: false,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });

      const payload: GoogleDriveOAuthStatePayload = {
        stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123', // Payload says Alice
        provider: 'google_drive',
        exp: Date.now() + 60000,
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const stateToken = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(stateToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('stored user mismatch'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('stored organization mismatch is rejected before code exchange', async () => {
      const stateId = 'state_org_mismatch_test';
      db.docs.set(`${OAUTH_STATES_COLLECTION}/${stateId}`, {
        id: stateId,
        nonce: 'test_nonce',
        organizationId: 'org_other_corp', // DB says org_other_corp
        userId: 'user_alice_123',
        provider: 'google_drive',
        consumed: false,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });

      const payload: GoogleDriveOAuthStatePayload = {
        stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme', // Payload says org_acme
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() + 60000,
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const stateToken = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(stateToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('stored organization mismatch'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('stored provider mismatch is rejected before code exchange', async () => {
      const stateId = 'state_provider_mismatch_test';
      db.docs.set(`${OAUTH_STATES_COLLECTION}/${stateId}`, {
        id: stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'dropbox', // DB says dropbox
        consumed: false,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });

      const payload: GoogleDriveOAuthStatePayload = {
        stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() + 60000,
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const stateToken = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(stateToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('stored provider mismatch'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('expired stored state in database is rejected before code exchange', async () => {
      const stateId = 'state_stored_expired_test';
      db.docs.set(`${OAUTH_STATES_COLLECTION}/${stateId}`, {
        id: stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        consumed: false,
        expiresAt: new Date(Date.now() - 5000).toISOString(), // Expired 5s ago
      });

      const payload: GoogleDriveOAuthStatePayload = {
        stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() + 60000, // Token exp still valid, but DB record expired!
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const stateToken = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(stateToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('record has expired'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('already-consumed state in database is rejected before code exchange (replay protection)', async () => {
      const stateId = 'state_already_consumed_test';
      db.docs.set(`${OAUTH_STATES_COLLECTION}/${stateId}`, {
        id: stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        consumed: true, // Already consumed!
        consumedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });

      const payload: GoogleDriveOAuthStatePayload = {
        stateId,
        nonce: 'test_nonce',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() + 60000,
        returnUrl: null,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const stateToken = `${b64}.${sig}`;

      const initialGetTokenCalls = mockOAuthClient.getTokenCallCount;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=mock_code&state=${encodeURIComponent(stateToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.ok(data.message.includes('already been consumed'));

      assert.strictEqual(mockOAuthClient.getTokenCallCount, initialGetTokenCalls);
    });

    it('two concurrent callback attempts using the same state: exactly one succeeds, second rejected', async () => {
      // 1. Generate real auth URL with state in DB
      const urlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      const { state } = (await urlRes.json()) as { state: string };

      const initialCredCount = Array.from(db.docs.keys()).filter((k) => k.startsWith(CREDENTIALS_COLLECTION)).length;

      // 2. Fire two concurrent callback requests simultaneously
      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/integrations/google-drive/callback?code=code_concurrent_1&state=${encodeURIComponent(state)}`),
        fetch(`${baseUrl}/api/integrations/google-drive/callback?code=code_concurrent_2&state=${encodeURIComponent(state)}`),
      ]);

      const statuses = [res1.status, res2.status].sort();
      assert.deepStrictEqual(statuses, [200, 400], 'One request must succeed (200) and the other must fail (400)');

      // Exactly ONE credential record created
      const finalCredCount = Array.from(db.docs.keys()).filter((k) => k.startsWith(CREDENTIALS_COLLECTION)).length;
      assert.strictEqual(finalCredCount, initialCredCount + 1, 'Exactly one credential record must be created');
    });

    it('expired OAuth state token is rejected with HTTP 400 Bad Request', async () => {
      const expiredPayload: GoogleDriveOAuthStatePayload = {
        stateId: 'state_expired_1',
        nonce: 'nonce_123',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        provider: 'google_drive',
        exp: Date.now() - 1000,
        returnUrl: null,
      };
      const jsonStr = JSON.stringify(expiredPayload);
      const b64 = Buffer.from(jsonStr).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const expiredToken = `${b64}.${sig}`;

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=code123&state=${encodeURIComponent(expiredToken)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'OAUTH_CALLBACK_FAILED');
      assert.ok(data.message.includes('expired'));
    });

    it('tampered HMAC signature on state token is rejected with HTTP 400 Bad Request', async () => {
      const urlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      const { state } = (await urlRes.json()) as { state: string };

      const tamperedState = state + 'tampered';

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=code123&state=${encodeURIComponent(tamperedState)}`);
      assert.strictEqual(res.status, 400);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'OAUTH_CALLBACK_FAILED');
    });

    it('state bound to user A cannot be redeemed by user B (HTTP 403 Forbidden)', async () => {
      const urlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      const { state } = (await urlRes.json()) as { state: string };

      currentUser = {
        uid: 'user_bob_999',
        email: 'bob@acme.corp',
        orgId: 'org_acme',
      };
      db.docs.set('orgMembers/mem_bob', {
        id: 'mem_bob',
        orgId: 'org_acme',
        userId: 'user_bob_999',
        email: 'bob@acme.corp',
        role: 'member',
        status: 'active',
      });

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=code123&state=${encodeURIComponent(state)}`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');
      assert.ok(data.message.includes('mismatch'));
    });

    it('callback with revoked membership is rejected with HTTP 403 BEFORE credential persistence', async () => {
      const urlRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url`);
      const { state } = (await urlRes.json()) as { state: string };

      // Revoke membership in Firestore while user was on consent screen
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'revoked',
      });

      const baseline = db.getSnapshot();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/callback?code=code123&state=${encodeURIComponent(state)}`);
      assert.strictEqual(res.status, 403);
      const data: any = await res.json();
      assert.strictEqual(data.error, 'FORBIDDEN');

      let credCount = 0;
      for (const key of db.docs.keys()) {
        if (key.startsWith(`${CREDENTIALS_COLLECTION}/`)) credCount++;
      }
      assert.strictEqual(credCount, 0, 'No credential record must be saved after membership revocation');

      const after = db.getSnapshot();
      assert.strictEqual(after.docWrites, baseline.docWrites);
    });
  });

  // ==========================================================================
  // Part 4: Return URL Security Policy Verification (Correction 2)
  // ==========================================================================

  describe('Part 4: Return URL Security Policy Verification (Correction 2)', () => {
    it('isSafeReturnUrl unit validator enforces complete security policy', () => {
      // 1. Valid paths
      assert.strictEqual(isSafeReturnUrl('/dashboard'), true);
      assert.strictEqual(isSafeReturnUrl('/settings/integrations'), true);
      assert.strictEqual(isSafeReturnUrl('/projects/123/edit?tab=details&sort=asc'), true);
      assert.strictEqual(isSafeReturnUrl('/dashboard#section-2'), true);

      // Boundary length test: exactly 2,048 chars starting with /
      const boundaryValid = '/' + 'a'.repeat(RETURN_URL_MAX_LENGTH - 1);
      assert.strictEqual(boundaryValid.length, 2048);
      assert.strictEqual(isSafeReturnUrl(boundaryValid), true);

      // 2. Invalid: exceeds 2048 chars
      const overBoundary = '/' + 'a'.repeat(RETURN_URL_MAX_LENGTH);
      assert.strictEqual(overBoundary.length, 2049);
      assert.strictEqual(isSafeReturnUrl(overBoundary), false);

      // 3. Invalid: empty string or non-string
      assert.strictEqual(isSafeReturnUrl(''), false);
      assert.strictEqual(isSafeReturnUrl(null), false);
      assert.strictEqual(isSafeReturnUrl(undefined), false);
      assert.strictEqual(isSafeReturnUrl(12345 as any), false);

      // 4. Invalid: does not start with /
      assert.strictEqual(isSafeReturnUrl('dashboard'), false);
      assert.strictEqual(isSafeReturnUrl('https://evil.com'), false);

      // 5. Invalid: protocol-relative URLs
      assert.strictEqual(isSafeReturnUrl('//evil.com'), false);
      assert.strictEqual(isSafeReturnUrl('///evil.com'), false);

      // 6. Invalid: backslashes anywhere in the value
      assert.strictEqual(isSafeReturnUrl('/\\evil'), false);
      assert.strictEqual(isSafeReturnUrl('/path\\subpath'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard\\'), false);
      assert.strictEqual(isSafeReturnUrl('/safe/path?param=foo\\bar'), false);

      // 7. Invalid: URI schemes in path
      assert.strictEqual(isSafeReturnUrl('javascript:alert(1)'), false);
      assert.strictEqual(isSafeReturnUrl('/javascript:alert(1)'), false);
      assert.strictEqual(isSafeReturnUrl('data:text/html,attack'), false);
      assert.strictEqual(isSafeReturnUrl('/data:text/html'), false);
      assert.strictEqual(isSafeReturnUrl('/https://evil.com'), false);

      // 8. Invalid: control characters including DEL
      assert.strictEqual(isSafeReturnUrl('/dashboard\x00'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard\r'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard\n'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard\t'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard\x1F'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard\x7F'), false); // DEL

      // 9. Invalid: silent normalization rejection (leading/trailing whitespace)
      assert.strictEqual(isSafeReturnUrl(' /dashboard'), false);
      assert.strictEqual(isSafeReturnUrl('/dashboard '), false);
      assert.strictEqual(isSafeReturnUrl('\t/dashboard'), false);
    });

    it('route handler GET /auth-url enforces returnUrl security policy consistently', async () => {
      const maliciousUrls = [
        'https://attacker.com/steal-token',
        'http://evil.org',
        '//protocol-relative-evil.com',
        '/\\malicious-slash.com',
        '/path\\subpath',
        'javascript:alert(1)',
        '/javascript:alert(1)',
        'data:text/html,attack',
        '/dashboard\x7F',
        '/dashboard ',
        ' /dashboard',
        '/' + 'b'.repeat(2049),
      ];

      for (const badUrl of maliciousUrls) {
        const res = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url?returnUrl=${encodeURIComponent(badUrl)}`);
        assert.strictEqual(res.status, 400, `Expected 400 for unsafe returnUrl: ${badUrl}`);
        const data: any = await res.json();
        assert.strictEqual(data.error, 'INVALID_RETURN_URL');
      }

      // Safe relative returnUrl succeeds
      const safeRes = await fetch(`${baseUrl}/api/integrations/google-drive/auth-url?returnUrl=${encodeURIComponent('/dashboard/settings')}`);
      assert.strictEqual(safeRes.status, 200);
    });
  });

  // ==========================================================================
  // Part 5: Pre-Authorization Credential Reads, Tenant Isolation & Existence Masking (Correction 3)
  // ==========================================================================

  describe('Part 5: Pre-Authorization Credential Reads, Tenant Isolation & Existence Masking (Correction 3)', () => {
    it('status retrieval succeeds for active member and reflects connection state', async () => {
      const res1 = await fetch(`${baseUrl}/api/integrations/google-drive/status`);
      assert.strictEqual(res1.status, 200);
      const data1: any = await res1.json();
      assert.strictEqual(data1.connected, false);
      assert.strictEqual(data1.credentials.length, 0);

      // Pre-seed an active credential
      await credentialStore.saveCredential({
        id: 'cred_active_1',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@acme.corp',
        connectedAccountSubject: 'sub_123',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'enc', iv: 'iv', tag: 'tag', keyId: 'k1' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      const res2 = await fetch(`${baseUrl}/api/integrations/google-drive/status`);
      assert.strictEqual(res2.status, 200);
      const data2: any = await res2.json();
      assert.strictEqual(data2.connected, true);
      assert.strictEqual(data2.credentials.length, 1);
      assert.strictEqual(data2.credentials[0].id, 'cred_active_1');
    });

    it('status retrieval rejects deactivated member with HTTP 403 Forbidden', async () => {
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'disabled',
      });

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/status`);
      assert.strictEqual(res.status, 403);
    });

    it('foreign tenant credential retrieval returns HTTP 404 NOT_FOUND (preventing existence leak)', async () => {
      // Seed credential belonging to org_other
      await credentialStore.saveCredential({
        id: 'cred_victim_in_org_other',
        provider: 'google_drive',
        organizationId: 'org_other',
        userId: 'user_victim',
        connectedAccountEmail: 'victim@other.corp',
        connectedAccountSubject: 'sub_v',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      // Alice (org_acme) queries foreign credential in org_other
      const foreignRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_victim_in_org_other`);
      assert.strictEqual(foreignRes.status, 404, 'Must return 404 to avoid revealing foreign existence');
      const foreignData: any = await foreignRes.json();
      assert.strictEqual(foreignData.error, 'NOT_FOUND');

      // Alice queries completely non-existent credential
      const nonExistentRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_nonexistent_999`);
      assert.strictEqual(nonExistentRes.status, 404);
      const nonExistentData: any = await nonExistentRes.json();
      assert.strictEqual(nonExistentData.error, 'NOT_FOUND');

      // The responses are indistinguishable, preventing existence probing
      assert.strictEqual(foreignData.message, nonExistentData.message);
    });

    it('foreign tenant credential DELETE returns HTTP 404 NOT_FOUND with zero mutations', async () => {
      await credentialStore.saveCredential({
        id: 'cred_victim_del',
        provider: 'google_drive',
        organizationId: 'org_other',
        userId: 'user_victim',
        connectedAccountEmail: 'victim@other.corp',
        connectedAccountSubject: 'sub_v',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      const baseline = db.getSnapshot();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_victim_del`, {
        method: 'DELETE',
      });
      assert.strictEqual(res.status, 404);

      // Credential remains active and untouched
      const cred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_victim_del`);
      assert.strictEqual(cred?.status, 'active');

      const after = db.getSnapshot();
      assert.strictEqual(after.docWrites, baseline.docWrites);
    });

    it('foreign tenant credential refresh returns HTTP 404 NOT_FOUND', async () => {
      await credentialStore.saveCredential({
        id: 'cred_victim_ref',
        provider: 'google_drive',
        organizationId: 'org_other',
        userId: 'user_victim',
        connectedAccountEmail: 'victim@other.corp',
        connectedAccountSubject: 'sub_v',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_victim_ref/refresh`, {
        method: 'POST',
      });
      assert.strictEqual(res.status, 404);
    });

    it('deactivated member credential retrieval is rejected with 403 with ZERO credential reads', async () => {
      await credentialStore.saveCredential({
        id: 'cred_org_item_1',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@acme.corp',
        connectedAccountSubject: 'sub_123',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      // Revoke Alice's membership
      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'revoked',
      });

      db.resetCounters();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_org_item_1`);
      assert.strictEqual(res.status, 403);

      const snap = db.getSnapshot();
      assert.ok(snap.membershipReads > 0, 'Membership check must have executed');
      assert.strictEqual(snap.credentialReads, 0, 'Credential must NOT be read when membership fails');
      assert.strictEqual(snap.totalWrites, 0, 'Zero writes on rejection');
    });

    it('deactivated member credential DELETE is rejected with 403 with ZERO credential reads and zero writes', async () => {
      await credentialStore.saveCredential({
        id: 'cred_safe_del_1',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@acme.corp',
        connectedAccountSubject: 'sub_123',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      db.docs.set('orgMembers/mem_alice', {
        id: 'mem_alice',
        orgId: 'org_acme',
        userId: 'user_alice_123',
        email: 'alice@acme.corp',
        role: 'member',
        status: 'disabled',
      });

      db.resetCounters();

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_safe_del_1`, {
        method: 'DELETE',
      });
      assert.strictEqual(res.status, 403);

      const snap = db.getSnapshot();
      assert.ok(snap.membershipReads > 0);
      assert.strictEqual(snap.credentialReads, 0, 'Credential must NOT be read on failed membership');
      assert.strictEqual(snap.totalWrites, 0);

      const cred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_safe_del_1`);
      assert.strictEqual(cred?.status, 'active');
    });

    it('intra-tenant authorization: regular member cannot access another member credential (HTTP 403)', async () => {
      // Alice created this credential in org_acme
      await credentialStore.saveCredential({
        id: 'cred_alice_in_acme',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@acme.corp',
        connectedAccountSubject: 'sub_123',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      // Charlie is also in org_acme, but only a regular member
      currentUser = {
        uid: 'user_charlie_777',
        email: 'charlie@acme.corp',
        orgId: 'org_acme',
      };
      db.docs.set('orgMembers/mem_charlie', {
        id: 'mem_charlie',
        orgId: 'org_acme',
        userId: 'user_charlie_777',
        email: 'charlie@acme.corp',
        role: 'member', // Regular member, not admin/owner
        status: 'active',
      });

      // 1. GET fails with 403 (intra-tenant role restriction)
      const getRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_alice_in_acme`);
      assert.strictEqual(getRes.status, 403);
      const getData: any = await getRes.json();
      assert.strictEqual(getData.error, 'FORBIDDEN');

      // 2. DELETE fails with 403
      const delRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_alice_in_acme`, {
        method: 'DELETE',
      });
      assert.strictEqual(delRes.status, 403);

      // Verify zero credential mutations: status remains active, disconnectedBy is undefined
      const unmutatedCred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_in_acme`);
      assert.strictEqual(unmutatedCred?.status, 'active');
      assert.strictEqual(unmutatedCred?.disconnectedBy, undefined);
      assert.strictEqual(unmutatedCred?.disconnectedAt, undefined);

      // Verify zero audit events were recorded for this attempt
      const attemptAuditEvents = recordedAuditEvents.filter(
        (e) => e.metadata?.credentialId === 'cred_alice_in_acme'
      );
      assert.strictEqual(attemptAuditEvents.length, 0);
    });

    it('intra-tenant authorization: org admin/owner CAN access and disconnect member credential (HTTP 200)', async () => {
      await credentialStore.saveCredential({
        id: 'cred_alice_managed_by_admin',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@acme.corp',
        connectedAccountSubject: 'sub_123',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      // Switch to Org Admin Bob
      currentUser = {
        uid: 'user_bob_admin',
        email: 'bob@acme.corp',
        orgId: 'org_acme',
      };
      db.docs.set('orgMembers/mem_bob', {
        id: 'mem_bob',
        orgId: 'org_acme',
        userId: 'user_bob_admin',
        email: 'bob@acme.corp',
        role: 'org_admin', // Admin!
        status: 'active',
      });

      // 1. GET succeeds for admin
      const getRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_alice_managed_by_admin`);
      assert.strictEqual(getRes.status, 200);
      const credData: any = await getRes.json();
      assert.strictEqual(credData.id, 'cred_alice_managed_by_admin');

      // 2. DELETE succeeds for admin
      const delRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_alice_managed_by_admin`, {
        method: 'DELETE',
      });
      assert.strictEqual(delRes.status, 200);
      const delData: any = await delRes.json();
      assert.strictEqual(delData.status, 'revoked');

      // Inspect the persisted credential document and assert:
      const updatedCred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_alice_managed_by_admin`);
      assert.ok(updatedCred, 'Credential document must exist in Firestore');
      // 1. status === 'revoked'
      assert.strictEqual(updatedCred.status, 'revoked');
      // 2. userId === 'user_alice_123' — ownership remains unchanged
      assert.strictEqual(updatedCred.userId, 'user_alice_123');
      // 3. disconnectedBy === 'user_bob_admin'
      assert.strictEqual(updatedCred.disconnectedBy, 'user_bob_admin');
      // 4. disconnectedAt is a valid timestamp
      assert.ok(updatedCred.disconnectedAt, 'disconnectedAt must be present');
      assert.ok(!isNaN(Date.parse(updatedCred.disconnectedAt as string)), 'disconnectedAt must be valid timestamp');
      // 5. disconnectedBy !== userId
      assert.notStrictEqual(updatedCred.disconnectedBy, updatedCred.userId);

      // Inspect captured audit event and assert:
      const adminAuditEvent = recordedAuditEvents.find(
        (e) => e.metadata?.credentialId === 'cred_alice_managed_by_admin'
      );
      assert.ok(adminAuditEvent, 'Audit event must be captured in recordedAuditEvents');
      // 1. actorUserId === 'user_bob_admin'
      assert.strictEqual(adminAuditEvent.actorUserId, 'user_bob_admin');
      // 2. metadata.disconnectedBy === 'user_bob_admin'
      assert.strictEqual(adminAuditEvent.metadata.disconnectedBy, 'user_bob_admin');
      // 3. metadata.credentialOwnerUserId === 'user_alice_123'
      assert.strictEqual(adminAuditEvent.metadata.credentialOwnerUserId, 'user_alice_123');
    });

    it('personal credential cross-user isolation: user B querying user A credential returns 404 NOT_FOUND', async () => {
      await credentialStore.saveCredential({
        id: 'cred_personal_alice',
        provider: 'google_drive',
        organizationId: null, // Personal!
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@personal.com',
        connectedAccountSubject: 'sub_a',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      // Switch to Bob in personal mode
      currentUser = {
        uid: 'user_bob_999',
        email: 'bob@personal.com',
        orgId: null,
      };

      // 1. GET returns 404 (does not expose existence of Alice's personal credential)
      const getRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_personal_alice`);
      assert.strictEqual(getRes.status, 404);

      // 2. DELETE returns 404
      const delRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_personal_alice`, {
        method: 'DELETE',
      });
      assert.strictEqual(delRes.status, 404);

      // Credential remains intact
      const cred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_personal_alice`);
      assert.strictEqual(cred?.status, 'active');

      // 3. Switch back to Alice: GET succeeds
      currentUser = {
        uid: 'user_alice_123',
        email: 'alice@personal.com',
        orgId: null,
      };
      const aliceRes = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_personal_alice`);
      assert.strictEqual(aliceRes.status, 200);
    });

    it('credential disconnect for active owner pauses associated monitored sources', async () => {
      await credentialStore.saveCredential({
        id: 'cred_owner_disconnect',
        provider: 'google_drive',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        connectedAccountEmail: 'alice@acme.corp',
        connectedAccountSubject: 'sub_123',
        scopes: ['drive.readonly'],
        encryptedRefreshToken: { ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k' },
        status: 'active',
        version: 1,
        leaseGeneration: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastRefreshedAt: new Date().toISOString(),
      });

      // Seed an active monitored source referencing this credential
      db.docs.set('monitoredSources/src_1', {
        id: 'src_1',
        organizationId: 'org_acme',
        userId: 'user_alice_123',
        credentialRef: 'cred_owner_disconnect',
        status: 'active',
        version: 1,
      });

      const res = await fetch(`${baseUrl}/api/integrations/google-drive/credentials/cred_owner_disconnect`, {
        method: 'DELETE',
      });
      assert.strictEqual(res.status, 200);

      const updatedCred = db.docs.get(`${CREDENTIALS_COLLECTION}/cred_owner_disconnect`);
      assert.ok(updatedCred, 'Credential document must exist in Firestore');
      assert.strictEqual(updatedCred.status, 'revoked');
      // 1. userId === 'user_alice_123'
      assert.strictEqual(updatedCred.userId, 'user_alice_123');
      // 2. disconnectedBy === 'user_alice_123'
      assert.strictEqual(updatedCred.disconnectedBy, 'user_alice_123');
      assert.ok(updatedCred.disconnectedAt, 'disconnectedAt must be present');
      assert.ok(!isNaN(Date.parse(updatedCred.disconnectedAt as string)), 'disconnectedAt must be valid timestamp');

      // 3. The audit event identifies Alice as actor and credential owner
      const ownerAuditEvent = recordedAuditEvents.find(
        (e) => e.metadata?.credentialId === 'cred_owner_disconnect'
      );
      assert.ok(ownerAuditEvent, 'Audit event must be captured for self-disconnect');
      assert.strictEqual(ownerAuditEvent.actorUserId, 'user_alice_123');
      assert.strictEqual(ownerAuditEvent.metadata.disconnectedBy, 'user_alice_123');
      assert.strictEqual(ownerAuditEvent.metadata.credentialOwnerUserId, 'user_alice_123');

      const updatedSource = db.docs.get('monitoredSources/src_1');
      assert.strictEqual(updatedSource?.status, 'paused');
    });
  });

  // ==========================================================================
  // Part 6: Production server.ts Static Wiring Invariants
  // ==========================================================================

  describe('Part 6: Production server.ts Static Wiring Invariants', () => {
    const serverPath = path.resolve(process.cwd(), 'server.ts');
    const serverContent = fs.readFileSync(serverPath, 'utf8');

    it('server.ts calls registerGoogleDriveOAuthRoutes independently of monitoredSourceActivation.enabled', () => {
      const oauthCallIndex = serverContent.indexOf('registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),');
      assert.ok(oauthCallIndex !== -1, 'registerGoogleDriveOAuthRoutes must be called in server.ts');

      const monitoredActivationIfIndex = serverContent.indexOf('if (monitoredSourceActivation.enabled) {');
      assert.ok(monitoredActivationIfIndex !== -1, 'monitoredSourceActivation check must exist');

      assert.ok(
        oauthCallIndex < monitoredActivationIfIndex,
        'registerGoogleDriveOAuthRoutes must be registered before the monitoredSourceActivation.enabled conditional block'
      );
    });

    it('server.ts passes checkOrgAccess to registerGoogleDriveOAuthRoutes', () => {
      assert.ok(
        /registerGoogleDriveOAuthRoutes\s*\(\s*\{[\s\S]*?checkOrgAccess[\s\S]*?\}\s*\)/.test(serverContent),
        'server.ts must explicitly pass checkOrgAccess to registerGoogleDriveOAuthRoutes'
      );
    });

    it('server.ts passes requireAuth to registerGoogleDriveOAuthRoutes', () => {
      assert.ok(
        /registerGoogleDriveOAuthRoutes\s*\(\s*\{[\s\S]*?requireAuth[\s\S]*?\}\s*\)/.test(serverContent),
        'server.ts must explicitly pass requireAuth to registerGoogleDriveOAuthRoutes'
      );
    });

    it('server.ts keeps registerMonitoredSourceDispatchRoutes conditioned on monitoredSourceActivation.enabled', () => {
      const dispatchCallIndex = serverContent.indexOf('registerMonitoredSourceDispatchRoutes({');
      assert.ok(dispatchCallIndex !== -1, 'registerMonitoredSourceDispatchRoutes must be called');

      const monitoredActivationIfIndex = serverContent.indexOf('if (monitoredSourceActivation.enabled) {');
      assert.ok(
        dispatchCallIndex > monitoredActivationIfIndex,
        'registerMonitoredSourceDispatchRoutes must remain inside if (monitoredSourceActivation.enabled)'
      );
    });
  });
});
