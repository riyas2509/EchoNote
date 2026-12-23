/**
 * EchoNote Google Drive OAuth Credential Broker & Production Runner Integration Test Suite
 *
 * Phase 2, Step C.5B.5.4.2: Comprehensive verification of:
 * 1. OAuth State Generation, Signing, and Replay Protection
 * 2. Credential Storage, AES-256-GCM Encryption, Key Rotation, and Tenant Isolation
 * 3. Token Provider Caching, Single-Flight Concurrency, Distributed Refresh Leasing, and invalid_grant Handling
 * 4. Provider Adapter 401 Recovery Boundary
 * 5. Credential Revocation, Source Lifecycle, and Audit Logging
 * 6. Production Runner Dependency Injection and Worker Route Behavior
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import type {
  EncryptedPayload,
  MonitoredSourceCredentialRecord,
  MonitoredSourceRecord,
} from '../types.js';
import {
  encryptSecret,
  decryptSecret,
  DEFAULT_KEY_ID,
} from '../lib/integrationSecurity.js';
import {
  MonitoredSourceCredentialStore,
} from '../lib/monitoredSourceCredentialStore.js';
import {
  GoogleDriveOAuthConnectionService,
  type OAuth2ClientLike,
} from '../lib/googleDriveOAuthConnectionService.js';
import {
  GoogleDriveOAuthTokenProvider,
  sanitizeOAuthError,
} from '../lib/googleDriveOAuthTokenProvider.js';
import {
  GoogleDriveProviderAdapter,
} from '../lib/googleDriveProviderAdapter.js';
import {
  resolveGoogleDriveSyncWorkerRunner,
} from '../lib/googleDriveSyncWorkerRunner.js';
import {
  MonitoredSourceProviderError,
  type ProviderAuthContext,
} from '../lib/monitoredSourceProviderClient.js';
import type { FirestoreLike } from '../lib/monitoredSourceFirestoreAdapter.js';

// ============================================================================
// Test Environment Setup & Mocks
// ============================================================================

const TEST_AES_KEY_V1 = Buffer.alloc(32, 0x11);
const TEST_AES_KEY_V2 = Buffer.alloc(32, 0x22);
const TEST_STATE_SECRET = 'super-secret-oauth-state-signing-key-32b';
const TEST_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const TEST_CLIENT_SECRET = 'GOCSPX-test-client-secret-value';
const TEST_REDIRECT_URI = 'https://app.echonote.ai/api/integrations/google-drive/callback';

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
        get: async () => {
          const path = `${name}/${id}`;
          const exists = this.docs.has(path);
          const data = exists ? { ...this.docs.get(path) } : undefined;
          return { exists, id, data: () => data };
        },
        set: async (data: any, options?: { merge?: boolean }) => {
          const path = `${name}/${id}`;
          if (options?.merge && this.docs.has(path)) {
            this.docs.set(path, { ...this.docs.get(path), ...data });
          } else {
            this.docs.set(path, { ...data });
          }
        },
      }),
      where: (field: string, op: string, value: any) =>
        this.createQuery(name, [{ field, op, value }]),
    };
  }

  private createQuery(
    collectionName: string,
    filters: Array<{ field: string; op: string; value: any }>
  ) {
    const queryObj: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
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
            else if (f.op === 'in' && Array.isArray(f.value) && !f.value.includes(val)) pass = false;
          }
          if (pass) {
            const id = path.slice(`${collectionName}/`.length);
            matching.push({ id, data: () => ({ ...data }) });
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

class MockOAuth2Client implements OAuth2ClientLike {
  credentials: any = null;
  transporter: { defaults: Record<string, any> } = { defaults: {} };
  getAccessTokenCalls = 0;
  getTokenCalls = 0;
  mockTokenResponse: { token?: string | null; res?: any } = {
    token: 'ya29.mock_fresh_access_token',
    res: { data: { expires_in: 3600, expiry_date: Date.now() + 3600_000 } },
  };
  mockExchangeResponse: { tokens: any } = {
    tokens: {
      refresh_token: '1//mock_refresh_token_xyz',
      access_token: 'ya29.mock_access_token',
      id_token: `header.${Buffer.from(JSON.stringify({ email: 'user@example.com', sub: 'google_user_123' })).toString('base64url')}.sig`,
    },
  };
  shouldThrowOnRefresh: Error | null = null;
  shouldThrowOnExchange: Error | null = null;
  shouldThrowOnVerifyIdToken: Error | null = null;
  mockVerifyIdTokenResponse: any = {
    getPayload: () => ({
      iss: 'https://accounts.google.com',
      sub: 'google_user_123',
      aud: TEST_CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'user@example.com',
    }),
  };

  generateAuthUrl(options: any): string {
    return `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(options.state)}&scope=${encodeURIComponent(options.scope.join(' '))}`;
  }

  async verifyIdToken(options: { idToken: string; audience?: string | string[] }): Promise<any> {
    if (this.shouldThrowOnVerifyIdToken) throw this.shouldThrowOnVerifyIdToken;
    return this.mockVerifyIdTokenResponse;
  }

  async getToken(code: string): Promise<{ tokens: any }> {
    this.getTokenCalls++;
    if (this.shouldThrowOnExchange) throw this.shouldThrowOnExchange;
    return this.mockExchangeResponse;
  }

  async getTokenInfo(accessToken: string): Promise<any> {
    return { email: 'user@example.com', sub: 'google_user_123' };
  }

  setCredentials(credentials: any): void {
    this.credentials = credentials;
  }

  async getAccessToken(): Promise<{ token?: string | null; res?: any }> {
    this.getAccessTokenCalls++;
    if (this.shouldThrowOnRefresh) throw this.shouldThrowOnRefresh;
    return this.mockTokenResponse;
  }
}

// ============================================================================
// Test Suite Execution
// ============================================================================

describe('Phase 2 · Step C.5B.5.4.2: Google Drive OAuth Credential Broker & Runner Integration', () => {
  let mockDb: MockFirestore;
  let credentialStore: MonitoredSourceCredentialStore;
  let mockOAuthClient: MockOAuth2Client;

  beforeEach(() => {
    // Configure encryption environment
    process.env.INTEGRATION_ENCRYPTION_KEY = TEST_AES_KEY_V1.toString('hex');
    process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = 'v1';
    process.env.GOOGLE_DRIVE_OAUTH_STATE_SECRET = TEST_STATE_SECRET;

    mockDb = new MockFirestore();
    credentialStore = new MonitoredSourceCredentialStore(mockDb);
    mockOAuthClient = new MockOAuth2Client();
  });

  // --------------------------------------------------------------------------
  // Group 1: OAuth State & Callback Security
  // --------------------------------------------------------------------------
  describe('Group 1: OAuth State & Callback Security', () => {
    it('1.1 Generates valid authorization URL with offline access, Drive readonly scope, and signed state', async () => {
      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { url, state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
        returnUrl: '/dashboard/sources',
      });

      assert.ok(url.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
      assert.ok(url.includes('drive.readonly'));
      assert.ok(state.includes('.'));

      // Verify state was persisted in Firestore
      const parts = state.split('.');
      const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      assert.equal(payload.userId, 'usr_abc');
      assert.equal(payload.organizationId, 'org_123');

      const savedState = mockDb.docs.get(`oauthStates/${payload.stateId}`);
      assert.ok(savedState);
      assert.equal(savedState.consumed, false);
      assert.equal(savedState.userId, 'usr_abc');
    });

    it('1.2 Rejects callback with tampered state signature', async () => {
      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      // Tamper signature
      const tampered = state.slice(0, -5) + 'xxxxx';

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'valid_auth_code',
            state: tampered,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /Invalid OAuth state signature/
      );
    });

    it('1.3 Rejects callback with expired state (> 10 minutes)', async () => {
      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      // Decode and modify payload exp to be in the past
      const parts = state.split('.');
      const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      payload.exp = Date.now() - 60_000; // 1 minute ago

      // Re-sign with valid secret but expired timestamp
      const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.createHmac('sha256', TEST_STATE_SECRET).update(b64).digest('base64url');
      const expiredState = `${b64}.${sig}`;

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'valid_auth_code',
            state: expiredState,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /OAuth state has expired/
      );
    });

    it('1.4 Rejects callback when state belongs to a different user or organization (cross-tenant attack)', async () => {
      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_victim',
        userId: 'usr_victim',
      });

      // Attacker tries to consume victim's state
      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'attacker_code',
            state,
            sessionUser: { organizationId: 'org_attacker', userId: 'usr_attacker' },
          });
        },
        /OAuth state user mismatch/
      );
    });

    it('1.5 Replay protection: Replayed state is rejected on second callback attempt', async () => {
      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      // First callback succeeds
      const cred = await service.handleCallback({
        code: 'auth_code_1',
        state,
        sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
      });
      assert.ok(cred.id);

      // Replay attempt with same state MUST fail
      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_2',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /OAuth state has already been consumed/
      );
    });

    it('1.6 Cryptographic ID token verification succeeds with valid token and sets version: 1', async () => {
      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      const cred = await service.handleCallback({
        code: 'auth_code_valid',
        state,
        sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
      });

      assert.ok(cred.id);
      assert.equal(cred.connectedAccountSubject, 'google_user_123');
      assert.equal(cred.connectedAccountEmail, 'user@example.com');
      assert.equal(cred.version, 1);
    });

    it('1.7 SEC-C5B54-01: Rejects callback if verifyIdToken throws (invalid signature)', async () => {
      mockOAuthClient.shouldThrowOnVerifyIdToken = new Error('Invalid token signature');

      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_bad_sig',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /Google ID token cryptographic verification failed: Invalid token signature/
      );
    });

    it('1.8 SEC-C5B54-01: Rejects callback if ID token issuer is invalid (not Google)', async () => {
      mockOAuthClient.mockVerifyIdTokenResponse = {
        getPayload: () => ({
          iss: 'https://evil-idp.example.com',
          sub: 'google_user_123',
          aud: TEST_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) + 3600,
          email: 'user@example.com',
        }),
      };

      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_bad_iss',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /Invalid Google ID token issuer/
      );
    });

    it('1.9 SEC-C5B54-01: Rejects callback if ID token audience does not match configured clientId', async () => {
      mockOAuthClient.mockVerifyIdTokenResponse = {
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          sub: 'google_user_123',
          aud: 'wrong_client_id.apps.googleusercontent.com',
          exp: Math.floor(Date.now() / 1000) + 3600,
          email: 'user@example.com',
        }),
      };

      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_bad_aud',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /ID token audience mismatch/
      );
    });

    it('1.10 SEC-C5B54-01: Rejects callback if ID token is expired', async () => {
      mockOAuthClient.mockVerifyIdTokenResponse = {
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          sub: 'google_user_123',
          aud: TEST_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) - 60, // expired 60 seconds ago
          email: 'user@example.com',
        }),
      };

      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_expired_token',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /Google ID token has expired/
      );
    });

    it('1.11 SEC-C5B54-01: Rejects callback if ID token is missing subject (sub)', async () => {
      mockOAuthClient.mockVerifyIdTokenResponse = {
        getPayload: () => ({
          iss: 'https://accounts.google.com',
          sub: '',
          aud: TEST_CLIENT_ID,
          exp: Math.floor(Date.now() / 1000) + 3600,
          email: 'user@example.com',
        }),
      };

      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_missing_sub',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /Google ID token missing required non-empty "sub"/
      );
    });

    it('1.12 SEC-C5B54-01: Rejects callback if client does not support verifyIdToken', async () => {
      const legacyClient: any = {
        generateAuthUrl: (opt: any) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(opt.state)}`,
        getToken: async () => ({
          tokens: {
            refresh_token: '1//mock_refresh',
            access_token: 'ya29.mock',
            id_token: 'some_id_token',
          },
        }),
      };

      const service = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => legacyClient,
      });

      const { state } = await service.createAuthorizationUrl({
        organizationId: 'org_123',
        userId: 'usr_abc',
      });

      await assert.rejects(
        async () => {
          await service.handleCallback({
            code: 'auth_code_no_verify',
            state,
            sessionUser: { organizationId: 'org_123', userId: 'usr_abc' },
          });
        },
        /OAuth2Client does not support verifyIdToken/
      );
    });
  });

  // --------------------------------------------------------------------------
  // Group 2: Credential Storage, AES-256-GCM Encryption & Tenant Boundary
  // --------------------------------------------------------------------------
  describe('Group 2: Credential Storage, Encryption & Tenant Boundary', () => {
    it('2.1 Persists encrypted refresh token and strictly rejects plaintext tokens', async () => {
      const encrypted = encryptSecret('my_plain_refresh_token_123');
      assert.ok(encrypted.ciphertext);
      assert.ok(encrypted.iv);
      assert.ok(encrypted.tag);
      assert.equal(encrypted.keyId, DEFAULT_KEY_ID);

      const cred: MonitoredSourceCredentialRecord = {
        id: 'cred_test_01',
        provider: 'google_drive',
        organizationId: 'org_a',
        userId: 'usr_a',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encrypted,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await credentialStore.saveCredential(cred);

      // Verify stored record in Firestore contains NO plaintext
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_test_01');
      assert.ok(stored);
      assert.equal(stored.encryptedRefreshToken.ciphertext, encrypted.ciphertext);
      assert.equal((stored as any).refreshToken, undefined);
      assert.equal((stored as any).accessToken, undefined);
    });

    it('2.2 Successfully decrypts refresh token within provider boundary', async () => {
      const plaintext = '1//real_google_refresh_token_secure';
      const enc = encryptSecret(plaintext);
      const decrypted = decryptSecret(enc);
      assert.equal(decrypted, plaintext);
    });

    it('2.3 Rejects tampered ciphertext or modified auth tag with failure closed', async () => {
      const enc = encryptSecret('secret_to_tamper');
      const tagBuf = Buffer.from(enc.tag, 'base64');
      tagBuf[0] ^= 0xff;
      const tampered: EncryptedPayload = {
        ...enc,
        tag: tagBuf.toString('base64'),
      };

      assert.throws(() => {
        decryptSecret(tampered);
      }, /Unsupported state or unable to authenticate data|authentication tag/);
    });

    it('2.4 Supports key rotation: historical key decrypts older credentials', async () => {
      // Encrypt with v1
      process.env.INTEGRATION_ENCRYPTION_KEY = TEST_AES_KEY_V1.toString('hex');
      process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = 'v1';
      const encV1 = encryptSecret('v1_refresh_token');

      // Rotate active key to v2, configure v1 as previous key
      process.env.INTEGRATION_ENCRYPTION_KEY = TEST_AES_KEY_V2.toString('hex');
      process.env.INTEGRATION_ENCRYPTION_KEY_VERSION = 'v2';
      process.env.INTEGRATION_ENCRYPTION_PREVIOUS_KEYS = `v1=${TEST_AES_KEY_V1.toString('hex')}`;

      // Decryption of v1 payload succeeds under v2 active key
      const decrypted = decryptSecret(encV1);
      assert.equal(decrypted, 'v1_refresh_token');
    });

    it('2.5 DAO boundary enforces strict tenant isolation (cross-tenant retrieval throws AUTHORIZATION_FAILED)', async () => {
      const encrypted = encryptSecret('tenant_token');
      await credentialStore.saveCredential({
        id: 'cred_org1_user1',
        provider: 'google_drive',
        organizationId: 'org_1',
        userId: 'user_1',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encrypted,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Valid owner retrieval succeeds
      const valid = await credentialStore.getByIdForOwner('cred_org1_user1', 'org_1', 'user_1');
      assert.ok(valid);
      assert.equal(valid.id, 'cred_org1_user1');

      // Different organization retrieval throws AUTHORIZATION_FAILED
      await assert.rejects(
        async () => {
          await credentialStore.getByIdForOwner('cred_org1_user1', 'org_2', 'user_1');
        },
        (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHORIZATION_FAILED'
      );

      // Different user retrieval in same organization throws AUTHORIZATION_FAILED
      await assert.rejects(
        async () => {
          await credentialStore.getByIdForOwner('cred_org1_user1', 'org_1', 'user_2');
        },
        (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHORIZATION_FAILED'
      );
    });

    it('2.6 Personal account credentials (organizationId === null) are strictly isolated', async () => {
      const encrypted = encryptSecret('personal_token');
      await credentialStore.saveCredential({
        id: 'cred_personal',
        provider: 'google_drive',
        organizationId: null,
        userId: 'user_solo',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encrypted,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Personal user access succeeds
      const cred = await credentialStore.getByIdForOwner('cred_personal', null, 'user_solo');
      assert.ok(cred);

      // Organization access is rejected
      await assert.rejects(
        async () => {
          await credentialStore.getByIdForOwner('cred_personal', 'org_corp', 'user_solo');
        },
        (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHORIZATION_FAILED'
      );
    });
  });

  // --------------------------------------------------------------------------
  // Group 3: Token Provider, Refresh Handling, Caching & Distributed Coordination
  // --------------------------------------------------------------------------
  describe('Group 3: Token Provider, Refresh, Caching & Distributed Coordination', () => {
    it('3.1 Acquires access token from upstream and caches in-memory', async () => {
      const enc = encryptSecret('test_refresh_token_valid');
      await credentialStore.saveCredential({
        id: 'cred_live_01',
        provider: 'google_drive',
        organizationId: 'org_test',
        userId: 'usr_test',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_01',
        folderId: 'fld_01',
        credentialRef: 'cred_live_01',
        organizationId: 'org_test',
        userId: 'usr_test',
      };

      // First call fetches from upstream
      const token1 = await provider.getAccessToken(authContext);
      assert.equal(token1, 'ya29.mock_fresh_access_token');
      assert.equal(mockOAuthClient.getAccessTokenCalls, 1);

      // Second call hits in-memory cache without upstream call
      const token2 = await provider.getAccessToken(authContext);
      assert.equal(token2, 'ya29.mock_fresh_access_token');
      assert.equal(mockOAuthClient.getAccessTokenCalls, 1);
    });

    it('3.2 In-process single-flight concurrency: 10 concurrent requests trigger exactly 1 upstream refresh', async () => {
      const enc = encryptSecret('test_refresh_token_concurrency');
      await credentialStore.saveCredential({
        id: 'cred_concurrent',
        provider: 'google_drive',
        organizationId: 'org_c',
        userId: 'usr_c',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_c',
        folderId: 'fld_c',
        credentialRef: 'cred_concurrent',
        organizationId: 'org_c',
        userId: 'usr_c',
      };

      // Launch 10 concurrent requests simultaneously
      const results = await Promise.all(
        Array.from({ length: 10 }).map(() => provider.getAccessToken(authContext))
      );

      assert.equal(results.length, 10);
      for (const res of results) {
        assert.equal(res, 'ya29.mock_fresh_access_token');
      }
      assert.equal(mockOAuthClient.getAccessTokenCalls, 1);
    });

    it('3.3 Multi-instance distributed lease prevents concurrent worker refreshes', async () => {
      const enc = encryptSecret('test_refresh_token_distributed');
      await credentialStore.saveCredential({
        id: 'cred_dist',
        provider: 'google_drive',
        organizationId: 'org_d',
        userId: 'usr_d',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Worker 1 acquires lease
      const lease1 = await credentialStore.acquireRefreshLease('cred_dist', 'worker_alpha', 30_000);
      assert.equal(lease1.acquired, true);

      // Worker 2 attempts to acquire lease while held by worker 1 -> rejected
      const lease2 = await credentialStore.acquireRefreshLease('cred_dist', 'worker_beta', 30_000);
      assert.equal(lease2.acquired, false);

      // Worker 1 completes and releases lease
      await credentialStore.releaseRefreshLease('cred_dist', 'worker_alpha');

      // Now worker 2 can acquire lease
      const lease3 = await credentialStore.acquireRefreshLease('cred_dist', 'worker_beta', 30_000);
      assert.equal(lease3.acquired, true);
    });

    it('3.4 invalid_grant permanently marks credential revoked and fails closed with AUTHENTICATION_FAILED', async () => {
      const enc = encryptSecret('test_revoked_refresh_token');
      await credentialStore.saveCredential({
        id: 'cred_revoked_test',
        provider: 'google_drive',
        organizationId: 'org_r',
        userId: 'usr_r',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      mockOAuthClient.shouldThrowOnRefresh = new Error('invalid_grant: Token has been expired or revoked.');

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_r',
        folderId: 'fld_r',
        credentialRef: 'cred_revoked_test',
        organizationId: 'org_r',
        userId: 'usr_r',
      };

      await assert.rejects(
        async () => {
          await provider.getAccessToken(authContext);
        },
        (err: any) =>
          err instanceof MonitoredSourceProviderError &&
          err.code === 'AUTHENTICATION_FAILED' &&
          err.message.includes('invalid_grant')
      );

      // Verify status in Firestore was updated to 'revoked'
      const updatedCred = mockDb.docs.get('monitoredSourceCredentials/cred_revoked_test');
      assert.equal(updatedCred.status, 'revoked');
      assert.equal(updatedCred.revocationReason, 'INVALID_GRANT');
    });

    it('3.5 Sanitizes error strings to prevent leaking tokens or secrets in logs', () => {
      const sensitiveMsg = [
        'OAuth error: refresh_token=', '1//', 'test_refresh_val',
        ' and Bearer ', 'ya29.', 'test_access_val',
        ' failed with client_secret=', 'test_client_val'
      ].join('');
      const sanitized = sanitizeOAuthError(sensitiveMsg);

      assert.ok(!sanitized.includes('1//test_refresh_val'));
      assert.ok(!sanitized.includes('ya29.test_access_val'));
      assert.ok(!sanitized.includes('test_client_val'));
      assert.ok(sanitized.includes('[REDACTED]'));
    });

    it('3.6 ARCH-C5B54-02: Multi-instance coordination: Instance B polls and waits while Instance A holds lease; Instance B does NOT call Google OAuth endpoint concurrently', async () => {
      const enc = encryptSecret('test_refresh_token_multi');
      await credentialStore.saveCredential({
        id: 'cred_multi_inst',
        provider: 'google_drive',
        organizationId: 'org_m',
        userId: 'usr_m',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Instance A acquires lease
      const leaseA = await credentialStore.acquireRefreshLease('cred_multi_inst', 'instance_a', 2000);
      assert.equal(leaseA.acquired, true);

      let instanceBClientCalls = 0;
      const instanceBClient = {
        setCredentials: () => {},
        getAccessToken: async () => {
          instanceBClientCalls++;
          return {
            token: 'ya29.instance_b_token',
            res: { data: { expires_in: 3600 } },
          };
        },
      };

      const providerB = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => instanceBClient,
        pollIntervalMs: 25,
        coordinationTimeoutMs: 1500,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_m',
        folderId: 'fld_m',
        credentialRef: 'cred_multi_inst',
        organizationId: 'org_m',
        userId: 'usr_m',
      };

      // Instance A releases lease after 75ms
      setTimeout(async () => {
        await credentialStore.releaseRefreshLease(
          'cred_multi_inst',
          'instance_a',
          leaseA.cred?.refreshLease?.generation
        );
      }, 75);

      const tokenB = await providerB.getAccessToken(authContext);
      assert.equal(tokenB, 'ya29.instance_b_token');
      assert.equal(instanceBClientCalls, 1);
    });

    it('3.7 ARCH-C5B54-02: Multi-instance crash recovery: When Instance A crashes without releasing lease, Instance B waits for lease expiry and recovers', async () => {
      const enc = encryptSecret('test_refresh_token_crash');
      await credentialStore.saveCredential({
        id: 'cred_crash_recovery',
        provider: 'google_drive',
        organizationId: 'org_crash',
        userId: 'usr_crash',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Instance A acquires lease for 60ms and crashes (never calls releaseRefreshLease)
      const leaseA = await credentialStore.acquireRefreshLease('cred_crash_recovery', 'crashed_instance_a', 60);
      assert.equal(leaseA.acquired, true);

      const providerB = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
        pollIntervalMs: 15,
        coordinationTimeoutMs: 1000,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_crash',
        folderId: 'fld_crash',
        credentialRef: 'cred_crash_recovery',
        organizationId: 'org_crash',
        userId: 'usr_crash',
      };

      const tokenB = await providerB.getAccessToken(authContext);
      assert.equal(tokenB, 'ya29.mock_fresh_access_token');

      // Check stored credential has lease cleared and lastRefreshedAt updated
      const updated = mockDb.docs.get('monitoredSourceCredentials/cred_crash_recovery');
      assert.equal(updated.refreshLease, null);
      assert.ok(updated.lastRefreshedAt);
    });

    it('3.8 ARCH-C5B54-02: Multi-instance coordination timeout: When lease remains held past coordinationTimeoutMs, Instance B fails closed with 503 SERVICE_UNAVAILABLE', async () => {
      const enc = encryptSecret('test_refresh_token_timeout');
      await credentialStore.saveCredential({
        id: 'cred_timeout_test',
        provider: 'google_drive',
        organizationId: 'org_t',
        userId: 'usr_t',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Instance A holds lease for 10 seconds
      await credentialStore.acquireRefreshLease('cred_timeout_test', 'holding_instance_a', 10_000);

      const providerB = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
        pollIntervalMs: 15,
        coordinationTimeoutMs: 60, // Short timeout
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_t',
        folderId: 'fld_t',
        credentialRef: 'cred_timeout_test',
        organizationId: 'org_t',
        userId: 'usr_t',
      };

      await assert.rejects(
        async () => {
          await providerB.getAccessToken(authContext);
        },
        (err: any) =>
          err instanceof MonitoredSourceProviderError &&
          err.code === 'SERVICE_UNAVAILABLE' &&
          err.statusCode === 503 &&
          err.retryable === true &&
          err.message.includes('Distributed refresh coordination timeout exceeded')
      );
    });

    it('3.9 ARCH-C5B54-02: Monotonic lease generation: Stale release cannot clear newer lease acquired by another instance', async () => {
      const enc = encryptSecret('test_refresh_token_gen');
      await credentialStore.saveCredential({
        id: 'cred_monotonic_gen',
        provider: 'google_drive',
        organizationId: 'org_g',
        userId: 'usr_g',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Worker 1 acquires lease (generation 1)
      const lease1 = await credentialStore.acquireRefreshLease('cred_monotonic_gen', 'worker_alpha', 10);
      assert.equal(lease1.acquired, true);
      assert.equal(lease1.cred?.refreshLease?.generation, 1);

      // Wait for expiration
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Worker 2 acquires lease (generation 2)
      const lease2 = await credentialStore.acquireRefreshLease('cred_monotonic_gen', 'worker_beta', 10_000);
      assert.equal(lease2.acquired, true);
      assert.equal(lease2.cred?.refreshLease?.generation, 2);

      // Worker 1 now attempts stale release with generation 1
      const released = await credentialStore.releaseRefreshLease('cred_monotonic_gen', 'worker_alpha', 1);
      assert.equal(released, false);

      // Worker 2's lease remains fully intact and owned by worker_beta with generation 2
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_monotonic_gen');
      assert.equal(stored.refreshLease?.leaseOwner, 'worker_beta');
      assert.equal(stored.refreshLease?.generation, 2);
    });

    it('3.10 ARCH-C5B54-02: Revocation during refresh prevents reactivation and fails closed', async () => {
      const enc = encryptSecret('test_refresh_token_rev_race');
      await credentialStore.saveCredential({
        id: 'cred_rev_race',
        provider: 'google_drive',
        organizationId: 'org_rr',
        userId: 'usr_rr',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const delayedClient = {
        setCredentials: () => {},
        getAccessToken: async () => {
          // While token endpoint is processing upstream, an admin revokes the credential
          await credentialStore.updateCredentialStatus('cred_rev_race', 'revoked', 'ADMIN_DISCONNECT');
          return {
            token: 'ya29.stale_refreshed_token',
            res: { data: { expires_in: 3600 } },
          };
        },
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => delayedClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_rr',
        folderId: 'fld_rr',
        credentialRef: 'cred_rev_race',
        organizationId: 'org_rr',
        userId: 'usr_rr',
      };

      await assert.rejects(
        async () => {
          await provider.getAccessToken(authContext);
        },
        (err: any) =>
          err instanceof MonitoredSourceProviderError &&
          err.code === 'AUTHENTICATION_FAILED' &&
          err.statusCode === 401 &&
          err.message.includes('revoked during refresh coordination')
      );

      // Verify status remains revoked in store
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_rev_race');
      assert.equal(stored.status, 'revoked');
    });

    it('3.11 ARCH-C5B54-03: Refresh token rotation: Encrypts replacement refresh token and persists with version increment', async () => {
      const initialPlaintext = '1//initial_refresh_token_before_rotation';
      const initialEnc = encryptSecret(initialPlaintext);
      await credentialStore.saveCredential({
        id: 'cred_rotate_test',
        provider: 'google_drive',
        organizationId: 'org_rot',
        userId: 'usr_rot',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: initialEnc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const rotatedPlaintext = '1//newly_rotated_google_refresh_token_xyz999';
      const rotatingClient = {
        setCredentials: () => {},
        getAccessToken: async () => ({
          token: 'ya29.rotated_access_token',
          res: {
            data: {
              expires_in: 3600,
              refresh_token: rotatedPlaintext,
            },
          },
        }),
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => rotatingClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_rot',
        folderId: 'fld_rot',
        credentialRef: 'cred_rotate_test',
        organizationId: 'org_rot',
        userId: 'usr_rot',
      };

      const token = await provider.getAccessToken(authContext);
      assert.equal(token, 'ya29.rotated_access_token');

      // Verify Firestore credential record was rotated and version incremented
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_rotate_test');
      assert.equal(stored.version, 2);
      assert.equal(stored.refreshLease, null);
      assert.ok(stored.lastRefreshedAt);

      // Verify encrypted refresh token can be decrypted to reveal rotated token
      const decrypted = decryptSecret(stored.encryptedRefreshToken);
      assert.equal(decrypted, rotatedPlaintext);
    });

    it('3.12 ARCH-C5B54-03: Standard refresh without replacement preserves existing refresh token and version', async () => {
      const initialPlaintext = '1//stable_refresh_token_no_rotation';
      const initialEnc = encryptSecret(initialPlaintext);
      await credentialStore.saveCredential({
        id: 'cred_no_rotate_test',
        provider: 'google_drive',
        organizationId: 'org_norot',
        userId: 'usr_norot',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: initialEnc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const standardClient = {
        setCredentials: () => {},
        getAccessToken: async () => ({
          token: 'ya29.standard_access_token',
          res: {
            data: {
              expires_in: 3600,
              // No refresh_token returned by Google
            },
          },
        }),
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => standardClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_norot',
        folderId: 'fld_norot',
        credentialRef: 'cred_no_rotate_test',
        organizationId: 'org_norot',
        userId: 'usr_norot',
      };

      const token = await provider.getAccessToken(authContext);
      assert.equal(token, 'ya29.standard_access_token');

      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_no_rotate_test');
      assert.equal(stored.version, 1); // Version unchanged
      assert.equal(stored.encryptedRefreshToken.ciphertext, initialEnc.ciphertext); // Unchanged
      assert.equal(stored.refreshLease, null);
      assert.ok(stored.lastRefreshedAt);
    });

    it('3.13 ARCH-C5B54-03: Concurrent collision / version mismatch during rotation discards token and throws 503', async () => {
      const initialEnc = encryptSecret('1//initial_token');
      await credentialStore.saveCredential({
        id: 'cred_collision_test',
        provider: 'google_drive',
        organizationId: 'org_col',
        userId: 'usr_col',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: initialEnc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const collidingClient = {
        setCredentials: () => {},
        getAccessToken: async () => {
          // Simulate concurrent modification changing version to 2
          const existing = mockDb.docs.get('monitoredSourceCredentials/cred_collision_test');
          existing.version = 2;
          return {
            token: 'ya29.collided_token',
            res: {
              data: {
                expires_in: 3600,
                refresh_token: '1//stale_rotation_attempt',
              },
            },
          };
        },
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        oauth2ClientFactory: () => collidingClient,
      });

      const authContext: ProviderAuthContext = {
        sourceId: 'src_col',
        folderId: 'fld_col',
        credentialRef: 'cred_collision_test',
        organizationId: 'org_col',
        userId: 'usr_col',
      };

      await assert.rejects(
        async () => {
          await provider.getAccessToken(authContext);
        },
        (err: any) =>
          err instanceof MonitoredSourceProviderError &&
          err.code === 'SERVICE_UNAVAILABLE' &&
          err.statusCode === 503 &&
          err.retryable === true &&
          err.message.includes('Concurrent refresh collision')
      );

      // Verify token was NOT cached
      const cached = (provider as any).tokenCache.get('cred_collision_test');
      assert.equal(cached, undefined);
    });

    it('3.14 ARCH-C5B54-04: Multiple successful refresh cycles increment durable leaseGeneration across lease clearing', async () => {
      const enc = encryptSecret('test_refresh_token_durable_gen');
      await credentialStore.saveCredential({
        id: 'cred_durable_gen',
        provider: 'google_drive',
        organizationId: 'org_dg',
        userId: 'usr_dg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Cycle 1: First lease acquisition
      const lease1 = await credentialStore.acquireRefreshLease('cred_durable_gen', 'worker_1', 30_000);
      assert.equal(lease1.acquired, true);
      assert.equal(lease1.cred?.leaseGeneration, 1);
      assert.equal(lease1.cred?.refreshLease?.generation, 1);

      // Cycle 1 completes: persist result clears refreshLease
      const persist1 = await credentialStore.persistRefreshResult({
        credentialId: 'cred_durable_gen',
        leaseOwner: 'worker_1',
        expectedGeneration: 1,
        expectedVersion: 1,
        lastRefreshedAt: new Date().toISOString(),
      });
      assert.equal(persist1.success, true);

      // Check document: refreshLease is null, but leaseGeneration is durably 1!
      const afterCycle1 = mockDb.docs.get('monitoredSourceCredentials/cred_durable_gen');
      assert.equal(afterCycle1.refreshLease, null);
      assert.equal(afterCycle1.leaseGeneration, 1);

      // Cycle 2: Second lease acquisition after lease was cleared
      const lease2 = await credentialStore.acquireRefreshLease('cred_durable_gen', 'worker_2', 30_000);
      assert.equal(lease2.acquired, true);
      assert.equal(lease2.cred?.leaseGeneration, 2);
      assert.equal(lease2.cred?.refreshLease?.generation, 2);

      // Cycle 2 releases lease
      await credentialStore.releaseRefreshLease('cred_durable_gen', 'worker_2', 2);
      const afterRelease2 = mockDb.docs.get('monitoredSourceCredentials/cred_durable_gen');
      assert.equal(afterRelease2.refreshLease, null);
      assert.equal(afterRelease2.leaseGeneration, 2);

      // Cycle 3: Third lease acquisition continues monotonically
      const lease3 = await credentialStore.acquireRefreshLease('cred_durable_gen', 'worker_3', 30_000);
      assert.equal(lease3.acquired, true);
      assert.equal(lease3.cred?.leaseGeneration, 3);
      assert.equal(lease3.cred?.refreshLease?.generation, 3);
    });

    it('3.15 ARCH-C5B54-04: Stale generation-1 worker cannot release or persist after generation 2 is granted', async () => {
      const enc = encryptSecret('test_refresh_token_stale_fencing');
      await credentialStore.saveCredential({
        id: 'cred_stale_fence',
        provider: 'google_drive',
        organizationId: 'org_sf',
        userId: 'usr_sf',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Worker 1 acquires lease (gen 1)
      const lease1 = await credentialStore.acquireRefreshLease('cred_stale_fence', 'worker_1', 30_000);
      assert.equal(lease1.cred?.leaseGeneration, 1);

      // Worker 1 finishes and clears lease
      await credentialStore.persistRefreshResult({
        credentialId: 'cred_stale_fence',
        leaseOwner: 'worker_1',
        expectedGeneration: 1,
        expectedVersion: 1,
        lastRefreshedAt: new Date().toISOString(),
      });

      // Worker 2 acquires lease (gen 2)
      const lease2 = await credentialStore.acquireRefreshLease('cred_stale_fence', 'worker_2', 30_000);
      assert.equal(lease2.cred?.leaseGeneration, 2);

      // Stale Worker 1 attempts to release with generation 1 -> rejected
      const staleRelease = await credentialStore.releaseRefreshLease('cred_stale_fence', 'worker_1', 1);
      assert.equal(staleRelease, false);

      // Stale Worker 1 attempts to persist with generation 1 -> rejected with GENERATION_MISMATCH
      const stalePersist = await credentialStore.persistRefreshResult({
        credentialId: 'cred_stale_fence',
        leaseOwner: 'worker_1',
        expectedGeneration: 1,
        expectedVersion: 1,
        lastRefreshedAt: new Date().toISOString(),
      });
      assert.equal(stalePersist.success, false);
      assert.equal(stalePersist.reason, 'GENERATION_MISMATCH');

      // Worker 2's lease remains valid and untouched
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_stale_fence');
      assert.equal(stored.leaseGeneration, 2);
      assert.equal(stored.refreshLease?.leaseOwner, 'worker_2');
      assert.equal(stored.refreshLease?.generation, 2);
    });

    it('3.16 ARCH-C5B54-04: Legacy documents without top-level leaseGeneration default safely and migrate on acquisition', async () => {
      const enc = encryptSecret('test_refresh_token_legacy');
      // Create legacy record without leaseGeneration field
      mockDb.docs.set('monitoredSourceCredentials/cred_legacy', {
        id: 'cred_legacy',
        provider: 'google_drive',
        organizationId: 'org_leg',
        userId: 'usr_leg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        refreshLease: null,
      });

      const outcome = await credentialStore.acquireRefreshLease('cred_legacy', 'migrating_worker', 30_000);
      assert.equal(outcome.acquired, true);
      assert.equal(outcome.cred?.leaseGeneration, 1);
      assert.equal(outcome.cred?.refreshLease?.generation, 1);

      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_legacy');
      assert.equal(stored.leaseGeneration, 1);
    });

    it('3.17 ARCH-C5B54-04: Revocation preserves durable leaseGeneration', async () => {
      const enc = encryptSecret('test_refresh_token_rev_gen');
      await credentialStore.saveCredential({
        id: 'cred_rev_gen',
        provider: 'google_drive',
        organizationId: 'org_rg',
        userId: 'usr_rg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Acquire two cycles so leaseGeneration is 2
      await credentialStore.acquireRefreshLease('cred_rev_gen', 'w1', 30_000);
      await credentialStore.persistRefreshResult({
        credentialId: 'cred_rev_gen',
        leaseOwner: 'w1',
        expectedGeneration: 1,
        expectedVersion: 1,
        lastRefreshedAt: new Date().toISOString(),
      });
      await credentialStore.acquireRefreshLease('cred_rev_gen', 'w2', 30_000);

      // Disconnect / revoke
      await credentialStore.updateCredentialStatus('cred_rev_gen', 'revoked', 'USER_DISCONNECT');

      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_rev_gen');
      assert.equal(stored.status, 'revoked');
      assert.equal(stored.refreshLease, null);
      assert.equal(stored.leaseGeneration, 2); // Preserved!
    });

    it('3.18 ARCH-C5B54-05: Rejects invalid configuration where requestTimeoutMs >= leaseDurationMs', () => {
      assert.throws(
        () => {
          new GoogleDriveOAuthTokenProvider({
            credentialStore,
            clientId: TEST_CLIENT_ID,
            clientSecret: TEST_CLIENT_SECRET,
            leaseDurationMs: 10_000,
            requestTimeoutMs: 10_000, // Invalid: equal to lease
          });
        },
        /must be strictly less than leaseDurationMs/
      );

      assert.throws(
        () => {
          new GoogleDriveOAuthTokenProvider({
            credentialStore,
            clientId: TEST_CLIENT_ID,
            clientSecret: TEST_CLIENT_SECRET,
            leaseDurationMs: 10_000,
            requestTimeoutMs: 15_000, // Invalid: greater than lease
          });
        },
        /must be strictly less than leaseDurationMs/
      );
    });

    it('3.19 ARCH-C5B54-05: Configures upstream request timeout and forwards signal to transport', async () => {
      const enc = encryptSecret('test_timeout_forwarding');
      await credentialStore.saveCredential({
        id: 'cred_timeout_fwd',
        provider: 'google_drive',
        organizationId: 'org_tf',
        userId: 'usr_tf',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      let capturedOptions: any = null;
      let capturedTransporter: any = null;

      const inspectingClient = {
        transporter: { defaults: {} as Record<string, any> },
        setCredentials: () => {},
        getAccessToken: async () => {
          capturedTransporter = inspectingClient.transporter.defaults;
          return {
            token: 'ya29.inspected_token',
            res: { data: { expires_in: 3600 } },
          };
        },
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        leaseDurationMs: 20_000,
        requestTimeoutMs: 8_000,
        oauth2ClientFactory: (cid, csec, opts) => {
          capturedOptions = opts;
          return inspectingClient;
        },
      });

      const token = await provider.getAccessToken({
        sourceId: 'src_tf',
        folderId: 'fld_tf',
        credentialRef: 'cred_timeout_fwd',
        organizationId: 'org_tf',
        userId: 'usr_tf',
      });

      assert.equal(token, 'ya29.inspected_token');
      assert.equal(capturedOptions?.timeoutMs, 8_000);
      assert.ok(capturedOptions?.signal instanceof AbortSignal);
      assert.equal(capturedTransporter?.timeout, 8_000);
      assert.ok(capturedTransporter?.signal instanceof AbortSignal);
    });

    it('3.20 ARCH-C5B54-05: Timed-out refresh request aborts transport, releases lease with expectedGeneration, and fails closed with 503', async () => {
      const enc = encryptSecret('test_timeout_abort');
      await credentialStore.saveCredential({
        id: 'cred_timeout_abort',
        provider: 'google_drive',
        organizationId: 'org_ta',
        userId: 'usr_ta',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      let abortSignalReceived: AbortSignal | null = null;
      let wasAbortedWhenRejected = false;

      const hangingClient = {
        transporter: { defaults: {} as Record<string, any> },
        setCredentials: () => {},
        getAccessToken: async () => {
          abortSignalReceived = hangingClient.transporter.defaults.signal;
          // Simulate hanging HTTP call that waits until aborted by the signal
          return new Promise((_, reject) => {
            if (abortSignalReceived) {
              abortSignalReceived.addEventListener('abort', () => {
                wasAbortedWhenRejected = true;
                const abortErr = new Error('The operation was aborted.');
                abortErr.name = 'AbortError';
                reject(abortErr);
              });
            }
          });
        },
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        leaseDurationMs: 200, // 200ms lease
        requestTimeoutMs: 50, // 50ms timeout (well before 200ms lease expires)
        oauth2ClientFactory: () => hangingClient,
      });

      await assert.rejects(
        async () => {
          await provider.getAccessToken({
            sourceId: 'src_ta',
            folderId: 'fld_ta',
            credentialRef: 'cred_timeout_abort',
            organizationId: 'org_ta',
            userId: 'usr_ta',
          });
        },
        (err: any) =>
          err instanceof MonitoredSourceProviderError &&
          err.code === 'SERVICE_UNAVAILABLE' &&
          err.statusCode === 503 &&
          err.retryable === true &&
          err.message.includes('timed out or was aborted after 50ms')
      );

      assert.equal(wasAbortedWhenRejected, true);

      // Verify the timed-out worker released the lease
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_timeout_abort');
      assert.equal(stored.refreshLease, null);
      assert.equal(stored.leaseGeneration, 1);
    });

    it('3.21 ARCH-C5B54-05: Second worker recovers cleanly after timeout without overlapping active upstream request', async () => {
      const enc = encryptSecret('test_timeout_recovery');
      await credentialStore.saveCredential({
        id: 'cred_timeout_rec',
        provider: 'google_drive',
        organizationId: 'org_tr',
        userId: 'usr_tr',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      let worker1Aborted = false;
      const worker1Client = {
        transporter: { defaults: {} as Record<string, any> },
        setCredentials: () => {},
        getAccessToken: async () => {
          return new Promise((_, reject) => {
            const sig = worker1Client.transporter.defaults.signal;
            sig?.addEventListener('abort', () => {
              worker1Aborted = true;
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            });
          });
        },
      };

      const provider1 = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        leaseDurationMs: 200,
        requestTimeoutMs: 40,
        oauth2ClientFactory: () => worker1Client,
      });

      // Worker 1 times out
      await assert.rejects(async () => {
        await provider1.getAccessToken({
          sourceId: 'src_tr',
          folderId: 'fld_tr',
          credentialRef: 'cred_timeout_rec',
          organizationId: 'org_tr',
          userId: 'usr_tr',
        });
      });

      assert.equal(worker1Aborted, true);

      // Worker 2 now accesses the same credential
      const worker2Client = {
        setCredentials: () => {},
        getAccessToken: async () => ({
          token: 'ya29.worker_2_clean_token',
          res: { data: { expires_in: 3600 } },
        }),
      };

      const provider2 = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        leaseDurationMs: 200,
        requestTimeoutMs: 100,
        oauth2ClientFactory: () => worker2Client,
      });

      const token2 = await provider2.getAccessToken({
        sourceId: 'src_tr',
        folderId: 'fld_tr',
        credentialRef: 'cred_timeout_rec',
        organizationId: 'org_tr',
        userId: 'usr_tr',
      });

      assert.equal(token2, 'ya29.worker_2_clean_token');

      // Stored record has leaseGeneration 2 and lease cleared
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_timeout_rec');
      assert.equal(stored.leaseGeneration, 2);
      assert.equal(stored.refreshLease, null);
    });

    it('3.22 ARCH-C5B54-05: Late response arriving after timeout/abort is discarded and not cached', async () => {
      const enc = encryptSecret('test_late_response');
      await credentialStore.saveCredential({
        id: 'cred_late_resp',
        provider: 'google_drive',
        organizationId: 'org_lr',
        userId: 'usr_lr',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const slowResolvingClient = {
        transporter: { defaults: {} as Record<string, any> },
        setCredentials: () => {},
        getAccessToken: async () => {
          // Resolves late (after 60ms) with a rotated refresh token
          await new Promise((resolve) => setTimeout(resolve, 60));
          return {
            token: 'ya29.late_unwanted_token',
            res: {
              data: {
                expires_in: 3600,
                refresh_token: '1//late_rotated_token',
              },
            },
          };
        },
      };

      const provider = new GoogleDriveOAuthTokenProvider({
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        leaseDurationMs: 200,
        requestTimeoutMs: 30, // 30ms timeout
        oauth2ClientFactory: () => slowResolvingClient,
      });

      await assert.rejects(
        async () => {
          await provider.getAccessToken({
            sourceId: 'src_lr',
            folderId: 'fld_lr',
            credentialRef: 'cred_late_resp',
            organizationId: 'org_lr',
            userId: 'usr_lr',
          });
        },
        /Upstream Google OAuth refresh/
      );

      // Verify token was NOT cached
      const cached = (provider as any).tokenCache.get('cred_late_resp');
      assert.equal(cached, undefined);

      // Verify rotated token was NOT persisted
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_late_resp');
      assert.equal(stored.version, 1);
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'test_late_response');
    });

    it('3.23 ARCH-C5B54-06: Existing credential with leaseGeneration: 5 and refreshLease: null preserves leaseGeneration: 5 when saveCredential omits leaseGeneration', async () => {
      const enc = encryptSecret('token_preserve_gen_5');
      // Create initial credential
      await credentialStore.saveCredential({
        id: 'cred_preserve_gen_01',
        provider: 'google_drive',
        organizationId: 'org_p5',
        userId: 'usr_p5',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 5,
        refreshLease: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Assert it has leaseGeneration: 5
      const initial = mockDb.docs.get('monitoredSourceCredentials/cred_preserve_gen_01');
      assert.equal(initial.leaseGeneration, 5);
      assert.equal(initial.refreshLease, null);

      // Caller calls saveCredential omitting leaseGeneration and refreshLease
      await credentialStore.saveCredential({
        id: 'cred_preserve_gen_01',
        provider: 'google_drive',
        organizationId: 'org_p5',
        userId: 'usr_p5',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
      } as any);

      const after = mockDb.docs.get('monitoredSourceCredentials/cred_preserve_gen_01');
      assert.equal(after.leaseGeneration, 5, 'leaseGeneration must not reset to 0 when omitted');
      assert.equal(after.refreshLease, null);
    });

    it('3.24 ARCH-C5B54-06: Existing credential with leaseGeneration: 5 preserves leaseGeneration when caller passes same generation', async () => {
      const enc = encryptSecret('token_preserve_gen_same');
      await credentialStore.saveCredential({
        id: 'cred_preserve_gen_02',
        provider: 'google_drive',
        organizationId: 'org_p5',
        userId: 'usr_p5',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 5,
        refreshLease: null,
      } as any);

      await credentialStore.saveCredential({
        id: 'cred_preserve_gen_02',
        provider: 'google_drive',
        organizationId: 'org_p5',
        userId: 'usr_p5',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        leaseGeneration: 5,
      } as any);

      const after = mockDb.docs.get('monitoredSourceCredentials/cred_preserve_gen_02');
      assert.equal(after.leaseGeneration, 5);
    });

    it('3.25 ARCH-C5B54-06: Existing credential with leaseGeneration: 5 prevents regression when caller passes lower generation (2)', async () => {
      const enc = encryptSecret('token_prevent_regression');
      await credentialStore.saveCredential({
        id: 'cred_prevent_reg_01',
        provider: 'google_drive',
        organizationId: 'org_reg',
        userId: 'usr_reg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 5,
        refreshLease: null,
      } as any);

      // Caller passes stale leaseGeneration: 2
      await credentialStore.saveCredential({
        id: 'cred_prevent_reg_01',
        provider: 'google_drive',
        organizationId: 'org_reg',
        userId: 'usr_reg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        leaseGeneration: 2,
      } as any);

      const after = mockDb.docs.get('monitoredSourceCredentials/cred_prevent_reg_01');
      assert.equal(after.leaseGeneration, 5, 'leaseGeneration must not regress from 5 down to 2');
    });

    it('3.26 ARCH-C5B54-06: Legacy credential with refreshLease.generation: 3 migrates safely to top-level leaseGeneration: 3', async () => {
      const enc = encryptSecret('token_legacy_migration');
      // Direct write simulating legacy record without top-level leaseGeneration
      mockDb.docs.set('monitoredSourceCredentials/cred_legacy_01', {
        id: 'cred_legacy_01',
        provider: 'google_drive',
        organizationId: 'org_leg',
        userId: 'usr_leg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        refreshLease: {
          leaseOwner: 'legacy_worker',
          leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
          generation: 3,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Save without specifying leaseGeneration
      await credentialStore.saveCredential({
        id: 'cred_legacy_01',
        provider: 'google_drive',
        organizationId: 'org_leg',
        userId: 'usr_leg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
      } as any);

      const after = mockDb.docs.get('monitoredSourceCredentials/cred_legacy_01');
      assert.equal(after.leaseGeneration, 3, 'legacy generation must be migrated to top-level leaseGeneration');
    });

    it('3.27 ARCH-C5B54-06: Non-transactional fallback preserves durable leaseGeneration on omission', async () => {
      // Create store without runTransaction support
      const nonTxDb = {
        collection: (name: string) => mockDb.collection(name),
      };
      const nonTxStore = new MonitoredSourceCredentialStore(nonTxDb as any);

      const enc = encryptSecret('token_nontx_fallback');
      // Seed document with leaseGeneration: 7
      mockDb.docs.set('monitoredSourceCredentials/cred_nontx_01', {
        id: 'cred_nontx_01',
        provider: 'google_drive',
        organizationId: 'org_ntx',
        userId: 'usr_ntx',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 7,
        refreshLease: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Save via non-transactional store omitting leaseGeneration
      await nonTxStore.saveCredential({
        id: 'cred_nontx_01',
        provider: 'google_drive',
        organizationId: 'org_ntx',
        userId: 'usr_ntx',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
      } as any);

      const after = mockDb.docs.get('monitoredSourceCredentials/cred_nontx_01');
      assert.equal(after.leaseGeneration, 7, 'non-transactional fallback must preserve leaseGeneration: 7');
    });

    it('3.28 ARCH-C5B54-07: Valid zero and positive integer leaseGeneration are accepted in saveCredential and acquireRefreshLease', async () => {
      const enc = encryptSecret('token_valid_gen');
      // Zero is valid (e.g. initial counter)
      await credentialStore.saveCredential({
        id: 'cred_valid_gen_0',
        provider: 'google_drive',
        organizationId: 'org_vg',
        userId: 'usr_vg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 0,
      } as any);

      const stored0 = mockDb.docs.get('monitoredSourceCredentials/cred_valid_gen_0');
      assert.equal(stored0.leaseGeneration, 0);

      // Positive integer is valid
      await credentialStore.saveCredential({
        id: 'cred_valid_gen_10',
        provider: 'google_drive',
        organizationId: 'org_vg',
        userId: 'usr_vg',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 10,
      } as any);

      const stored10 = mockDb.docs.get('monitoredSourceCredentials/cred_valid_gen_10');
      assert.equal(stored10.leaseGeneration, 10);

      // acquireRefreshLease increments from 10 to 11
      const lease = await credentialStore.acquireRefreshLease('cred_valid_gen_10', 'worker_vg');
      assert.equal(lease.acquired, true);
      assert.equal(lease.cred?.leaseGeneration, 11);
    });

    it('3.29 ARCH-C5B54-07: Invalid numeric leaseGeneration (NaN, +Infinity, -Infinity, negative, fractional) are rejected with INVALID_ARGUMENT', async () => {
      const enc = encryptSecret('token_invalid_gen');
      const invalidValues = [NaN, Infinity, -Infinity, -1, -50, 3.14, 0.5];

      for (const badVal of invalidValues) {
        await assert.rejects(
          async () => {
            await credentialStore.saveCredential({
              id: 'cred_bad_val',
              provider: 'google_drive',
              organizationId: 'org_bad',
              userId: 'usr_bad',
              scopes: ['https://www.googleapis.com/auth/drive.readonly'],
              encryptedRefreshToken: enc,
              status: 'active',
              version: 1,
              leaseGeneration: badVal,
            } as any);
          },
          /INVALID_ARGUMENT: leaseGeneration must be a non-negative integer/,
          `Expected rejection for invalid leaseGeneration: ${badVal}`
        );
      }
    });

    it('3.30 ARCH-C5B54-07: Poisoned stored leaseGeneration or legacy refreshLease.generation fails closed with INTEGRITY_ERROR', async () => {
      const enc = encryptSecret('token_poisoned_gen');
      // Direct write simulating database corruption with NaN
      mockDb.docs.set('monitoredSourceCredentials/cred_poisoned_01', {
        id: 'cred_poisoned_01',
        provider: 'google_drive',
        organizationId: 'org_poi',
        userId: 'usr_poi',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: NaN,
      });

      // saveCredential on poisoned document fails closed with INTEGRITY_ERROR
      await assert.rejects(
        async () => {
          await credentialStore.saveCredential({
            id: 'cred_poisoned_01',
            provider: 'google_drive',
            organizationId: 'org_poi',
            userId: 'usr_poi',
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
            encryptedRefreshToken: enc,
            status: 'active',
          } as any);
        },
        /INTEGRITY_ERROR: Stored credential has invalid or poisoned leaseGeneration/
      );

      // acquireRefreshLease on poisoned document fails closed with INTEGRITY_ERROR
      await assert.rejects(
        async () => {
          await credentialStore.acquireRefreshLease('cred_poisoned_01', 'worker_poi');
        },
        /INTEGRITY_ERROR: Stored credential has invalid or poisoned leaseGeneration/
      );

      // Direct write simulating corrupted legacy refreshLease with negative generation
      mockDb.docs.set('monitoredSourceCredentials/cred_poisoned_legacy', {
        id: 'cred_poisoned_legacy',
        provider: 'google_drive',
        organizationId: 'org_poi',
        userId: 'usr_poi',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        refreshLease: {
          generation: -5,
          leaseOwner: 'worker_corrupt',
          leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      });

      await assert.rejects(
        async () => {
          await credentialStore.acquireRefreshLease('cred_poisoned_legacy', 'worker_poi');
        },
        /INTEGRITY_ERROR: Stored credential has invalid or poisoned refreshLease.generation/
      );
    });

    it('3.31 ARCH-C5B54-08: Stale active snapshot cannot reactivate revoked credential via generic saveCredential', async () => {
      const enc = encryptSecret('token_revoked_reactivation');
      // Initial active credential
      await credentialStore.saveCredential({
        id: 'cred_revoked_fenced_01',
        provider: 'google_drive',
        organizationId: 'org_rf',
        userId: 'usr_rf',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
        leaseGeneration: 2,
      } as any);

      // Revoke credential
      await credentialStore.updateCredentialStatus('cred_revoked_fenced_01', 'revoked', 'SECURITY_POLICY');
      const revoked = mockDb.docs.get('monitoredSourceCredentials/cred_revoked_fenced_01');
      assert.equal(revoked.status, 'revoked');

      // Stale worker passes cached active snapshot
      await assert.rejects(
        async () => {
          await credentialStore.saveCredential({
            id: 'cred_revoked_fenced_01',
            provider: 'google_drive',
            organizationId: 'org_rf',
            userId: 'usr_rf',
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
            encryptedRefreshToken: enc,
            status: 'active',
            version: 1,
          } as any);
        },
        /INVALID_STATE: Cannot reactivate revoked credential via generic saveCredential. Explicit reauthorization is required/
      );

      // Verify status is STILL revoked
      const stillRevoked = mockDb.docs.get('monitoredSourceCredentials/cred_revoked_fenced_01');
      assert.equal(stillRevoked.status, 'revoked');
    });

    it('3.32 ARCH-C5B54-08: Valid OAuth reauthorization performs explicit atomic reactivation transition', async () => {
      const encOld = encryptSecret('token_old_reauth');
      await credentialStore.saveCredential({
        id: 'cred_reauth_01',
        provider: 'google_drive',
        organizationId: 'org_ra',
        userId: 'usr_ra',
        connectedAccountSubject: 'google_sub_ra',
        connectedAccountEmail: 'ra@example.com',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encOld,
        status: 'active',
        version: 1,
        leaseGeneration: 3,
      } as any);

      // Disconnect/revoke at 10:00
      await credentialStore.updateCredentialStatus('cred_reauth_01', 'revoked', 'USER_DISCONNECTED');
      const revokedAtIso = mockDb.docs.get('monitoredSourceCredentials/cred_reauth_01').revokedAt;
      assert.ok(revokedAtIso);

      // User initiates new OAuth flow at 10:05 (AFTER revocation)
      const stateIssuedAt = new Date(new Date(revokedAtIso).getTime() + 300_000).toISOString();
      const encNew = encryptSecret('token_new_reauthorized');

      const reauthorized = await credentialStore.reauthorizeCredential({
        credentialId: 'cred_reauth_01',
        organizationId: 'org_ra',
        userId: 'usr_ra',
        connectedAccountSubject: 'google_sub_ra',
        connectedAccountEmail: 'ra@example.com',
        encryptedRefreshToken: encNew,
        expectedVersion: 2,
        stateIssuedAt,
      });

      assert.equal(reauthorized.status, 'active');
      assert.equal(reauthorized.version, 3, 'Version must be incremented atomically to 3');
      assert.equal(reauthorized.revokedAt, null, 'revokedAt must be cleared on reauthorization');
      assert.equal(reauthorized.revocationReason, null);
      assert.equal(reauthorized.leaseGeneration, 3, 'durable leaseGeneration must be preserved');
      assert.equal(reauthorized.refreshLease, null);
      assert.equal(decryptSecret(reauthorized.encryptedRefreshToken), 'token_new_reauthorized');

      // Stored record matches
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_reauth_01');
      assert.equal(stored.status, 'active');
      assert.equal(stored.version, 3);
    });

    it('3.33 ARCH-C5B54-08: Stale OAuth callback initiated before a later revocation cannot reactivate credential (STALE_CALLBACK)', async () => {
      const encOld = encryptSecret('token_stale_reauth');
      await credentialStore.saveCredential({
        id: 'cred_stale_callback_01',
        provider: 'google_drive',
        organizationId: 'org_sc',
        userId: 'usr_sc',
        connectedAccountSubject: 'google_sub_sc',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encOld,
        status: 'active',
        version: 1,
      } as any);

      // User initiates OAuth flow at 10:00
      const stateIssuedAt = '2026-11-18T10:00:00.000Z';

      // Admin revokes credential at 10:02 (AFTER OAuth state was issued)
      const docRef = mockDb.docs.get('monitoredSourceCredentials/cred_stale_callback_01');
      docRef.status = 'revoked';
      docRef.revokedAt = '2026-11-18T10:02:00.000Z';
      docRef.revocationReason = 'ADMIN_DISCONNECTED';

      // Callback from 10:00 arrives late
      const encNew = encryptSecret('token_new_late');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_stale_callback_01',
            organizationId: 'org_sc',
            userId: 'usr_sc',
            connectedAccountSubject: 'google_sub_sc',
            encryptedRefreshToken: encNew,
            expectedVersion: 1,
            stateIssuedAt,
          });
        },
        /STALE_CALLBACK: Credential was revoked after this authorization flow was initiated. Reactivation rejected/
      );

      // Verify status is STILL revoked and token was NOT replaced
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_stale_callback_01');
      assert.equal(stored.status, 'revoked');
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_stale_reauth');
    });

    it('3.34 ARCH-C5B54-08: Disconnect racing with reauthorization through handleCallback fails closed on stale state', async () => {
      const connectionService = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      // Existing credential
      const enc = encryptSecret('token_racing_disco');
      await credentialStore.saveCredential({
        id: 'cred_racing_disco',
        provider: 'google_drive',
        organizationId: 'org_rd',
        userId: 'usr_rd',
        connectedAccountSubject: 'google_user_123',
        connectedAccountEmail: 'user@example.com',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 1,
      } as any);

      // User creates authorization URL at T1
      const { state } = await connectionService.createAuthorizationUrl({
        organizationId: 'org_rd',
        userId: 'usr_rd',
      });

      // Disconnect occurs at T2 (after state was created)
      const credDoc = mockDb.docs.get('monitoredSourceCredentials/cred_racing_disco');
      credDoc.status = 'revoked';
      credDoc.revokedAt = new Date(Date.now() + 1000).toISOString(); // Revoked strictly after state creation

      // User submits callback from T1
      await assert.rejects(
        async () => {
          await connectionService.handleCallback({
            code: 'valid_auth_code_racing',
            state,
            sessionUser: { organizationId: 'org_rd', userId: 'usr_rd' },
          });
        },
        /STALE_CALLBACK/
      );

      // Status remains revoked
      assert.equal(credDoc.status, 'revoked');
    });

    it('3.35 ARCH-C5B54-09: Stored version cannot be overwritten by stale caller with lower version (VERSION_MISMATCH)', async () => {
      const enc1 = encryptSecret('token_v1');
      await credentialStore.saveCredential({
        id: 'cred_version_fence_01',
        provider: 'google_drive',
        organizationId: 'org_vf',
        userId: 'usr_vf',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc1,
        status: 'active',
        version: 2, // Current version is 2
      } as any);

      // Stale caller passes version 1
      await assert.rejects(
        async () => {
          await credentialStore.saveCredential({
            id: 'cred_version_fence_01',
            provider: 'google_drive',
            organizationId: 'org_vf',
            userId: 'usr_vf',
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
            encryptedRefreshToken: enc1,
            status: 'active',
            version: 1,
          } as any);
        },
        /VERSION_MISMATCH: Stale credential version 1. Stored version is 2/
      );

      // Stored record still version 2
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_version_fence_01');
      assert.equal(stored.version, 2);
    });

    it('3.36 ARCH-C5B54-09: Equal-version caller attempting to replace encrypted refresh token throws TOKEN_CONFLICT', async () => {
      const encA = encryptSecret('token_A');
      await credentialStore.saveCredential({
        id: 'cred_token_conflict_01',
        provider: 'google_drive',
        organizationId: 'org_tc',
        userId: 'usr_tc',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encA,
        status: 'active',
        version: 1,
      } as any);

      // Caller attempts to replace token with token B while keeping version 1
      const encB = encryptSecret('token_B');
      await assert.rejects(
        async () => {
          await credentialStore.saveCredential({
            id: 'cred_token_conflict_01',
            provider: 'google_drive',
            organizationId: 'org_tc',
            userId: 'usr_tc',
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
            encryptedRefreshToken: encB,
            status: 'active',
            version: 1,
          } as any);
        },
        /TOKEN_CONFLICT: Cannot replace encrypted refresh token without incrementing credential version/
      );

      // Token A remains stored
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_token_conflict_01');
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_A');
      assert.equal(stored.version, 1);
    });

    it('3.37 ARCH-C5B54-09: Metadata-only save with matching token preserves stored token and version', async () => {
      const enc = encryptSecret('token_metadata_only');
      await credentialStore.saveCredential({
        id: 'cred_meta_update_01',
        provider: 'google_drive',
        organizationId: 'org_mu',
        userId: 'usr_mu',
        connectedAccountEmail: 'old@example.com',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 2,
      } as any);

      // Metadata update omitting version but passing identical token payload
      await credentialStore.saveCredential({
        id: 'cred_meta_update_01',
        provider: 'google_drive',
        organizationId: 'org_mu',
        userId: 'usr_mu',
        connectedAccountEmail: 'new_updated@example.com',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        version: 2,
      } as any);

      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_meta_update_01');
      assert.equal(stored.version, 2);
      assert.equal(stored.connectedAccountEmail, 'new_updated@example.com');
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_metadata_only');
    });

    it('3.38 ARCH-C5B54-09: Intentional reauthorization updates encrypted token and version atomically', async () => {
      const enc1 = encryptSecret('token_rot_1');
      await credentialStore.saveCredential({
        id: 'cred_reauth_atomic_01',
        provider: 'google_drive',
        organizationId: 'org_ra_atomic',
        userId: 'usr_ra_atomic',
        connectedAccountSubject: 'sub_ra_atomic',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc1,
        status: 'active',
        version: 1,
      } as any);

      // Expected version mismatch throws
      const enc2 = encryptSecret('token_rot_2');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_reauth_atomic_01',
            organizationId: 'org_ra_atomic',
            userId: 'usr_ra_atomic',
            connectedAccountSubject: 'sub_ra_atomic',
            encryptedRefreshToken: enc2,
            expectedVersion: 99, // Mismatched version
            stateIssuedAt: new Date().toISOString(),
          });
        },
        /VERSION_MISMATCH: Stale credential version 99. Current stored version is 1/
      );

      // Correct expectedVersion succeeds and updates atomically
      const res = await credentialStore.reauthorizeCredential({
        credentialId: 'cred_reauth_atomic_01',
        organizationId: 'org_ra_atomic',
        userId: 'usr_ra_atomic',
        connectedAccountSubject: 'sub_ra_atomic',
        encryptedRefreshToken: enc2,
        expectedVersion: 1,
        stateIssuedAt: new Date().toISOString(),
      });

      assert.equal(res.version, 2);
      assert.equal(decryptSecret(res.encryptedRefreshToken), 'token_rot_2');

      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_reauth_atomic_01');
      assert.equal(stored.version, 2);
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_rot_2');
    });

    it('3.39 ARCH-C5B54-09: Failed replacement preserves previous token, version, and lifecycle status intact', async () => {
      const encInit = encryptSecret('token_initial_preserved');
      await credentialStore.saveCredential({
        id: 'cred_failed_repl_01',
        provider: 'google_drive',
        organizationId: 'org_fr',
        userId: 'usr_fr',
        connectedAccountSubject: 'sub_correct',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 3,
        leaseGeneration: 4,
      } as any);

      // Failed reauthorization due to subject mismatch
      const encBad = encryptSecret('token_bad');
      await assert.rejects(async () => {
        await credentialStore.reauthorizeCredential({
          credentialId: 'cred_failed_repl_01',
          organizationId: 'org_fr',
          userId: 'usr_fr',
          connectedAccountSubject: 'sub_WRONG',
          encryptedRefreshToken: encBad,
          stateIssuedAt: new Date().toISOString(),
        });
      }, /Subject mismatch/);

      // Verify stored record is 100% unaltered
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_failed_repl_01');
      assert.equal(stored.version, 3);
      assert.equal(stored.leaseGeneration, 4);
      assert.equal(stored.status, 'active');
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_initial_preserved');
    });

    it('3.40 ARCH-C5B54-10: Revoked credential with missing revokedAt is rejected with INTEGRITY_ERROR', async () => {
      const encInit = encryptSecret('token_missing_revoked_at');
      await credentialStore.saveCredential({
        id: 'cred_missing_rev_at_01',
        provider: 'google_drive',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 1,
      } as any);

      // Force record to revoked without revokedAt timestamp (corrupted/legacy state)
      const doc = mockDb.docs.get('monitoredSourceCredentials/cred_missing_rev_at_01');
      doc.status = 'revoked';
      delete doc.revokedAt;

      const encNew = encryptSecret('token_new_reauth');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_missing_rev_at_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            stateIssuedAt: '2026-11-18T10:05:00.000Z',
          });
        },
        /INTEGRITY_ERROR: Revoked credential is missing revokedAt timestamp/
      );

      // Stored record must remain unchanged
      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_missing_rev_at_01');
      assert.equal(stored.status, 'revoked');
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_missing_revoked_at');
    });

    it('3.41 ARCH-C5B54-10: Revoked credential with malformed revokedAt is rejected with INTEGRITY_ERROR', async () => {
      const encInit = encryptSecret('token_malformed_revoked_at');
      await credentialStore.saveCredential({
        id: 'cred_malformed_rev_at_01',
        provider: 'google_drive',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 1,
      } as any);

      const doc = mockDb.docs.get('monitoredSourceCredentials/cred_malformed_rev_at_01');
      doc.status = 'revoked';
      doc.revokedAt = 'not-a-valid-date-string';

      const encNew = encryptSecret('token_new_reauth');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_malformed_rev_at_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            stateIssuedAt: '2026-11-18T10:05:00.000Z',
          });
        },
        /INTEGRITY_ERROR: Revoked credential has invalid or malformed revokedAt timestamp/
      );
    });

    it('3.42 ARCH-C5B54-10: Missing stateIssuedAt is rejected for revoked credentials with INVALID_ARGUMENT', async () => {
      const encInit = encryptSecret('token_missing_state_issued_at');
      await credentialStore.saveCredential({
        id: 'cred_missing_state_at_01',
        provider: 'google_drive',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 1,
      } as any);

      const doc = mockDb.docs.get('monitoredSourceCredentials/cred_missing_state_at_01');
      doc.status = 'revoked';
      doc.revokedAt = '2026-11-18T10:00:00.000Z';

      const encNew = encryptSecret('token_new_reauth');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_missing_state_at_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            // stateIssuedAt intentionally omitted
          } as any);
        },
        /INVALID_ARGUMENT: stateIssuedAt is required to reauthorize a revoked credential/
      );
    });

    it('3.43 ARCH-C5B54-10: Malformed stateIssuedAt is rejected with INVALID_ARGUMENT', async () => {
      const encNew = encryptSecret('token_new_reauth');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_malformed_state_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            stateIssuedAt: 'invalid-iso-string',
          });
        },
        /INVALID_ARGUMENT: stateIssuedAt must be a valid ISO date string/
      );

      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_malformed_state_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            stateIssuedAt: '   ',
          });
        },
        /INVALID_ARGUMENT: stateIssuedAt must be a valid ISO date string/
      );
    });

    it('3.44 ARCH-C5B54-10: Authorization issued before revocation is rejected (STALE_CALLBACK)', async () => {
      const encInit = encryptSecret('token_stale_before');
      await credentialStore.saveCredential({
        id: 'cred_stale_before_01',
        provider: 'google_drive',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 1,
      } as any);

      const doc = mockDb.docs.get('monitoredSourceCredentials/cred_stale_before_01');
      doc.status = 'revoked';
      doc.revokedAt = '2026-11-18T10:05:00.000Z';

      const encNew = encryptSecret('token_new_reauth');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_stale_before_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            stateIssuedAt: '2026-11-18T10:00:00.000Z', // 5 minutes before revocation
          });
        },
        /STALE_CALLBACK: Credential was revoked after this authorization flow was initiated/
      );
    });

    it('3.45 ARCH-C5B54-10: Authorization issued exactly at revocation time is rejected (boundary fence)', async () => {
      const encInit = encryptSecret('token_stale_equal');
      await credentialStore.saveCredential({
        id: 'cred_stale_equal_01',
        provider: 'google_drive',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 1,
      } as any);

      const exactTimestamp = '2026-11-18T10:05:00.000Z';
      const doc = mockDb.docs.get('monitoredSourceCredentials/cred_stale_equal_01');
      doc.status = 'revoked';
      doc.revokedAt = exactTimestamp;

      const encNew = encryptSecret('token_new_reauth');
      await assert.rejects(
        async () => {
          await credentialStore.reauthorizeCredential({
            credentialId: 'cred_stale_equal_01',
            organizationId: 'org_c10',
            userId: 'usr_c10',
            connectedAccountSubject: 'sub_c10',
            encryptedRefreshToken: encNew,
            stateIssuedAt: exactTimestamp, // Exactly equal to revocation time
          });
        },
        /STALE_CALLBACK: Credential was revoked after this authorization flow was initiated/
      );
    });

    it('3.46 ARCH-C5B54-10: Valid authorization issued strictly after revocation succeeds', async () => {
      const encInit = encryptSecret('token_valid_after_rev');
      await credentialStore.saveCredential({
        id: 'cred_valid_after_rev_01',
        provider: 'google_drive',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: encInit,
        status: 'active',
        version: 1,
      } as any);

      const doc = mockDb.docs.get('monitoredSourceCredentials/cred_valid_after_rev_01');
      doc.status = 'revoked';
      doc.revokedAt = '2026-11-18T10:05:00.000Z';
      doc.revocationReason = 'ADMIN_DISCONNECTED';

      // 1 millisecond after revocation
      const encNew = encryptSecret('token_new_valid_after');
      const res = await credentialStore.reauthorizeCredential({
        credentialId: 'cred_valid_after_rev_01',
        organizationId: 'org_c10',
        userId: 'usr_c10',
        connectedAccountSubject: 'sub_c10',
        encryptedRefreshToken: encNew,
        stateIssuedAt: '2026-11-18T10:05:00.001Z',
      });

      assert.equal(res.status, 'active');
      assert.equal(res.version, 2);
      assert.equal(res.revokedAt, null);
      assert.equal(res.revocationReason, null);
      assert.equal(decryptSecret(res.encryptedRefreshToken), 'token_new_valid_after');

      const stored = mockDb.docs.get('monitoredSourceCredentials/cred_valid_after_rev_01');
      assert.equal(stored.status, 'active');
      assert.equal(stored.version, 2);
      assert.equal(stored.revokedAt, null);
      assert.equal(decryptSecret(stored.encryptedRefreshToken), 'token_new_valid_after');
    });
  });

  // --------------------------------------------------------------------------
  // Group 4: Provider Adapter 401 Recovery Boundary
  // --------------------------------------------------------------------------
  describe('Group 4: Provider Adapter 401 Recovery Boundary', () => {
    it('4.1 Detects 401 Unauthorized, invalidates token cache, refreshes once, and retries request', async () => {
      let callCount = 0;
      let token = 'ya29.expired_token';

      const mockProvider = {
        async getAccessToken() {
          return token;
        },
        invalidateToken() {
          token = 'ya29.fresh_token_after_401';
        },
      };

      const mockHttpClient = {
        async fetch(url: string, init?: RequestInit) {
          callCount++;
          const authHeader = (init?.headers as any)?.get?.('Authorization') || (init?.headers as any)?.['Authorization'];
          if (authHeader === 'Bearer ya29.expired_token') {
            return new Response(JSON.stringify({ error: { message: 'Invalid Credentials', code: 401 } }), {
              status: 401,
              statusText: 'Unauthorized',
            });
          }
          return new Response(JSON.stringify({ nextPageToken: 'token_123', changes: [] }), {
            status: 200,
          });
        },
      };

      const adapter = new GoogleDriveProviderAdapter({
        tokenProvider: mockProvider,
        httpClient: mockHttpClient,
      });

      const auth: ProviderAuthContext = {
        sourceId: 's1',
        folderId: 'f1',
        credentialRef: 'c1',
        organizationId: 'o1',
        userId: 'u1',
      };

      const page = await adapter.listChanges(auth, 'initial_token');
      assert.equal(page.nextPageToken, 'token_123');
      assert.equal(callCount, 2); // Initial attempt (401) + retry (200)
    });

    it('4.2 Does not retry indefinitely on persistent 401 (bounded to 1 retry)', async () => {
      let callCount = 0;
      const mockProvider = {
        async getAccessToken() {
          return 'ya29.persistent_bad_token';
        },
        invalidateToken() {},
      };

      const mockHttpClient = {
        async fetch() {
          callCount++;
          return new Response(JSON.stringify({ error: { message: 'Unauthorized', code: 401 } }), {
            status: 401,
          });
        },
      };

      const adapter = new GoogleDriveProviderAdapter({
        tokenProvider: mockProvider,
        httpClient: mockHttpClient,
      });

      const auth: ProviderAuthContext = {
        sourceId: 's1',
        folderId: 'f1',
        credentialRef: 'c1',
        organizationId: 'o1',
        userId: 'u1',
      };

      await assert.rejects(
        async () => {
          await adapter.listChanges(auth, 'token');
        },
        (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHENTICATION_FAILED'
      );

      // Max 2 calls: initial + single retry
      assert.equal(callCount, 2);
    });

    it('4.3 Does NOT retry 403 Forbidden permission denials (conflation prevention)', async () => {
      let callCount = 0;
      const mockProvider = {
        async getAccessToken() {
          return 'ya29.valid_token';
        },
        invalidateToken() {},
      };

      const mockHttpClient = {
        async fetch() {
          callCount++;
          return new Response(JSON.stringify({ error: { message: 'Forbidden', code: 403 } }), {
            status: 403,
          });
        },
      };

      const adapter = new GoogleDriveProviderAdapter({
        tokenProvider: mockProvider,
        httpClient: mockHttpClient,
      });

      const auth: ProviderAuthContext = {
        sourceId: 's1',
        folderId: 'f1',
        credentialRef: 'c1',
        organizationId: 'o1',
        userId: 'u1',
      };

      await assert.rejects(
        async () => {
          await adapter.listChanges(auth, 'token');
        },
        (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHORIZATION_FAILED'
      );

      // Exactly 1 call: 403 is never retried as a token expiry
      assert.equal(callCount, 1);
    });
  });

  // --------------------------------------------------------------------------
  // Group 5: Credential Revocation & Source Lifecycle
  // --------------------------------------------------------------------------
  describe('Group 5: Credential Revocation & Source Lifecycle', () => {
    it('5.1 Disconnect revokes credential, pauses all associated sources with CREDENTIAL_REVOKED, and records audit event', async () => {
      const enc = encryptSecret('token_to_disconnect');
      await credentialStore.saveCredential({
        id: 'cred_disconnect_01',
        provider: 'google_drive',
        organizationId: 'org_lifecycle',
        userId: 'usr_lifecycle',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Populate two active monitored sources referencing this credential
      mockDb.docs.set('monitoredSources/src_active_01', {
        id: 'src_active_01',
        organizationId: 'org_lifecycle',
        userId: 'usr_lifecycle',
        sourceType: 'google_drive',
        folderId: 'fld_1',
        credentialRef: 'cred_disconnect_01',
        status: 'active',
        version: 1,
      });
      mockDb.docs.set('monitoredSources/src_active_02', {
        id: 'src_active_02',
        organizationId: 'org_lifecycle',
        userId: 'usr_lifecycle',
        sourceType: 'google_drive',
        folderId: 'fld_2',
        credentialRef: 'cred_disconnect_01',
        status: 'active',
        version: 3,
      });

      const connectionService = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      let audited = false;
      await connectionService.disconnectCredential({
        credentialId: 'cred_disconnect_01',
        organizationId: 'org_lifecycle',
        userId: 'usr_lifecycle',
        auditLogger: async (evt) => {
          audited = true;
          assert.equal(evt.action, 'google_drive_credential_disconnected');
        },
      });

      // 1. Credential status is revoked
      const cred = mockDb.docs.get('monitoredSourceCredentials/cred_disconnect_01');
      assert.equal(cred.status, 'revoked');
      assert.equal(cred.revocationReason, 'USER_DISCONNECTED');

      // 2. Both sources are paused with CREDENTIAL_REVOKED
      const s1 = mockDb.docs.get('monitoredSources/src_active_01');
      assert.equal(s1.status, 'paused');
      assert.ok(s1.errorMessage.includes('CREDENTIAL_REVOKED'));
      assert.equal(s1.version, 2);

      const s2 = mockDb.docs.get('monitoredSources/src_active_02');
      assert.equal(s2.status, 'paused');
      assert.ok(s2.errorMessage.includes('CREDENTIAL_REVOKED'));
      assert.equal(s2.version, 4);

      // 3. Audit event was logged
      assert.equal(audited, true);
    });

    it('5.2 Historical recordings and discoveries remain intact when a credential is disconnected', async () => {
      const enc = encryptSecret('token_to_disconnect_02');
      await credentialStore.saveCredential({
        id: 'cred_disconnect_02',
        provider: 'google_drive',
        organizationId: 'org_lifecycle',
        userId: 'usr_lifecycle',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        encryptedRefreshToken: enc,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Setup historical recording
      mockDb.docs.set('recordings/rec_historical_01', {
        id: 'rec_historical_01',
        sourceId: 'src_active_01',
        status: 'completed',
        storagePath: 'recordings/rec_historical_01.mp3',
      });

      const connectionService = new GoogleDriveOAuthConnectionService({
        db: mockDb,
        credentialStore,
        clientId: TEST_CLIENT_ID,
        clientSecret: TEST_CLIENT_SECRET,
        redirectUri: TEST_REDIRECT_URI,
        stateSecret: TEST_STATE_SECRET,
        oauth2ClientFactory: () => mockOAuthClient,
      });

      // Disconnect
      await connectionService.disconnectCredential({
        credentialId: 'cred_disconnect_02',
        organizationId: 'org_lifecycle',
        userId: 'usr_lifecycle',
      });

      // Verify historical recording is completely untouched
      const rec = mockDb.docs.get('recordings/rec_historical_01');
      assert.ok(rec);
      assert.equal(rec.status, 'completed');
    });
  });

  // --------------------------------------------------------------------------
  // Group 6: Production Runner Dependency Injection & Route Integration
  // --------------------------------------------------------------------------
  describe('Group 6: Production Runner Dependency Injection & Route Integration', () => {
    it('6.1 resolveGoogleDriveSyncWorkerRunner returns configured runner when tokenProvider is injected', () => {
      const mockTokenProv = {
        async getAccessToken() {
          return 'ya29.token';
        },
      };

      const resolution = resolveGoogleDriveSyncWorkerRunner({
        persistence: {} as any,
        tokenProvider: mockTokenProv,
      });

      assert.equal(resolution.configured, true);
      assert.equal(resolution.status, 'configured');
      assert.ok(resolution.runner);
    });

    it('6.2 resolveGoogleDriveSyncWorkerRunner returns missing_token_provider when tokenProvider is absent', () => {
      const resolution = resolveGoogleDriveSyncWorkerRunner({
        persistence: {} as any,
      });

      assert.equal(resolution.configured, false);
      assert.equal(resolution.status, 'missing_token_provider');
      assert.equal(resolution.runner, null);
      assert.ok(resolution.reason?.includes('Google Drive token provider is not configured'));
    });
  });
});
