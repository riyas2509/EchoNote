/**
 * tests/test_ws4_org_security.ts
 *
 * Workstream 4 Regression Tests: Organization Billing, Audit Logging,
 * Project Organization Linking, and API-Key Secret Boundary.
 */

import '../lib/bootstrapEnv.ts';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerOrganizationSecurityRoutes } from '../lib/organizationSecurityRoutes.ts';
import {
  setApiKeyAuthDb,
  requireAuth,
  API_KEY_ALLOWED_ROUTE_POLICIES,
  evaluateApiKeyRouteScope,
} from '../middleware/auth.ts';
import { runLegacyCredentialMigration } from '../scripts/migrate-legacy-org-secrets.ts';

// ---------------------------------------------------------------------------
// Minimal In-Memory Firestore Admin Mock supporting collections, subcollections,
// transactions, and queries used by middleware/auth.ts & organizationSecurityRoutes.ts
// ---------------------------------------------------------------------------
class MockDocRef {
  constructor(private store: Map<string, any>, public path: string, public id: string) {}

  async get() {
    const data = this.store.get(this.path);
    return {
      exists: data !== undefined,
      id: this.id,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }

  async set(data: any) {
    this.store.set(this.path, structuredClone(data));
  }

  async update(patch: Record<string, any>) {
    const existing = this.store.get(this.path);
    if (!existing) throw new Error(`Document not found: ${this.path}`);
    const next = structuredClone(existing);
    for (const [k, v] of Object.entries(patch)) {
      if (k.includes('.')) {
        const parts = k.split('.');
        let cur = next;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = structuredClone(v);
      } else {
        next[k] = structuredClone(v);
      }
    }
    this.store.set(this.path, next);
  }

  collection(subName: string) {
    return new MockCollectionRef(this.store, `${this.path}/${subName}`);
  }
}

class MockQuery {
  constructor(
    private store: Map<string, any>,
    private colPath: string,
    private filters: Array<{ field: string; op: string; val: any }> = []
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.store, this.colPath, [...this.filters, { field, op, val }]);
  }

  limit(_n: number) {
    return this;
  }

  async get() {
    const prefix = `${this.colPath}/`;
    const docs: any[] = [];
    for (const [docPath, data] of this.store.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const rest = docPath.slice(prefix.length);
      if (rest.includes('/')) continue; // direct children only
      const match = this.filters.every((f) => {
        if (f.op === '==') return data?.[f.field] === f.val;
        if (f.op === 'array-contains') return Array.isArray(data?.[f.field]) && data[f.field].includes(f.val);
        return true;
      });
      if (match) {
        docs.push({ id: rest, exists: true, data: () => structuredClone(data) });
      }
    }
    return { empty: docs.length === 0, size: docs.length, docs };
  }
}

class MockCollectionRef extends MockQuery {
  constructor(private _store: Map<string, any>, private _colPath: string) {
    super(_store, _colPath);
  }

  doc(id?: string) {
    const docId = id || `auto_${Math.random().toString(36).slice(2, 10)}`;
    return new MockDocRef(this._store, `${this._colPath}/${docId}`, docId);
  }
}

function createMockDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  const db: any = {
    _store: store,
    collection: (name: string) => new MockCollectionRef(store, name),
    collectionGroup: (subName: string) => {
      const filters: Array<{ field: string; op: string; val: any }> = [];
      const q: any = {
        where: (field: string, op: string, val: any) => {
          filters.push({ field, op, val });
          return q;
        },
        limit: () => q,
        get: async () => {
          const docs: any[] = [];
          for (const [docPath, data] of store.entries()) {
            const parts = docPath.split('/');
            if (parts.length >= 2 && parts[parts.length - 2] === subName) {
              const match = filters.every((f) => (f.op === '==' ? data?.[f.field] === f.val : true));
              if (match) {
                const parentDocId = parts.length >= 4 ? parts[parts.length - 3] : undefined;
                docs.push({
                  id: parts[parts.length - 1],
                  exists: true,
                  data: () => structuredClone(data),
                  ref: { parent: { parent: parentDocId ? { id: parentDocId } : null } },
                });
              }
            }
          }
          return { empty: docs.length === 0, size: docs.length, docs };
        },
      };
      return q;
    },
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const tx = {
        get: (ref: MockDocRef) => ref.get(),
        set: (ref: MockDocRef, data: any) => ref.set(data),
        update: (ref: MockDocRef, patch: any) => ref.update(patch),
      };
      return fn(tx);
    },
  };
  return db;
}

// Mock auth token verification by overriding firebase-admin's auth() via bootstrap or token-less?
// Wait: middleware/auth.ts calls admin.auth().verifyIdToken(token). Let's stub admin.auth()!
import admin from 'firebase-admin';

const TOKENS: Record<string, any> = {
  tok_admin: { uid: 'uid_admin', email: 'admin@org1.com', email_verified: true, orgId: 'org_1', orgRole: 'org_admin' },
  tok_member: { uid: 'uid_member', email: 'member@org1.com', email_verified: true, orgId: 'org_1', orgRole: 'member' },
  tok_outsider: { uid: 'uid_outsider', email: 'outsider@org2.com', email_verified: true, orgId: 'org_2', orgRole: 'org_admin' },
};

Object.defineProperty(admin, 'auth', {
  value: () => ({
    verifyIdToken: async (token: string) => {
      const decoded = TOKENS[token];
      if (!decoded) throw new Error('Invalid token');
      return decoded;
    },
  }),
  configurable: true,
});

type RazorpayTestMode =
  | 'valid'
  | 'unavailable'
  | 'missing_methods'
  | 'sub_not_found'
  | 'sub_missing_org'
  | 'sub_wrong_org'
  | 'payment_not_found'
  | 'payment_failed'
  | 'payment_authorized_sub'
  | 'payment_wrong_sub'
  | 'unknown_plan'
  | 'cancelled_sub'
  | 'order_not_found'
  | 'order_missing_org'
  | 'order_wrong_org'
  | 'unpaid_order'
  | 'order_payment_authorized_only'
  | 'order_payment_wrong_order'
  | 'order_invalid_minutes';

let mockRazorpayMode: RazorpayTestMode = 'valid';

async function startTestServer(db: any) {
  process.env.RAZORPAY_KEY_SECRET = 'test_rzp_secret_123';
  process.env.RAZORPAY_TEAM_MONTHLY_PLAN_ID = 'plan_team_monthly_test';

  setApiKeyAuthDb(db);
  const app = express();
  app.use(express.json());

  // Representative user-session-only, platform-admin, and out-of-scope routes for Task B scope testing
  app.post('/api/auth/sync-claims', requireAuth, (_req, res) => res.json({ ok: true }));
  app.post('/api/user/close-account', requireAuth, (_req, res) => res.json({ ok: true }));
  app.post('/api/create-subscription', requireAuth, (_req, res) => res.json({ ok: true }));
  app.get('/api/admin/audit-logs', requireAuth, (_req, res) => res.json({ ok: true }));
  app.post('/api/organizations', requireAuth, (_req, res) => res.json({ ok: true }));
  app.get('/api/projects/:projectId/tasks', requireAuth, (_req, res) => res.json({ ok: true }));
  app.post('/api/organizations/:organizationId/request-deletion', requireAuth, (_req, res) => res.json({ ok: true }));
  app.get('/api/organizations/:organizationId/integrations', requireAuth, (_req, res) => res.json({ ok: true }));

  registerOrganizationSecurityRoutes(app, db, {
    getRazorpayClient: () => {
      if (mockRazorpayMode === 'unavailable') return null;
      if (mockRazorpayMode === 'missing_methods') return {};
      return {
        subscriptions: {
          fetch: async (_subId: string) => {
            if (mockRazorpayMode === 'sub_not_found') return null;
            const notes: Record<string, any> =
              mockRazorpayMode === 'sub_missing_org'
                ? { planId: 'team', billingCycle: 'monthly' }
                : mockRazorpayMode === 'sub_wrong_org'
                ? { organizationId: 'org_other', planId: 'team', billingCycle: 'monthly' }
                : { organizationId: 'org_1', planId: 'team', billingCycle: 'monthly' };
            return {
              id: _subId,
              status: mockRazorpayMode === 'cancelled_sub' ? 'cancelled' : 'active',
              plan_id: mockRazorpayMode === 'unknown_plan' ? 'plan_unknown_999' : 'plan_team_monthly_test',
              notes,
            };
          },
        },
        payments: {
          fetch: async (payId: string) => {
            if (mockRazorpayMode === 'payment_not_found') return null;
            let status = 'captured';
            if (mockRazorpayMode === 'unpaid_order' || mockRazorpayMode === 'payment_failed') status = 'failed';
            if (mockRazorpayMode === 'order_payment_authorized_only' || mockRazorpayMode === 'payment_authorized_sub') {
              status = 'authorized';
            }
            return {
              id: payId,
              status,
              subscription_id: mockRazorpayMode === 'payment_wrong_sub' ? 'sub_wrong' : 'sub_123',
              order_id: mockRazorpayMode === 'order_payment_wrong_order' ? 'ord_wrong' : 'ord_ok_1',
            };
          },
        },
        orders: {
          fetch: async (orderId: string) => {
            if (mockRazorpayMode === 'order_not_found') return null;
            const notes: Record<string, any> =
              mockRazorpayMode === 'order_missing_org'
                ? { minutes: 100, type: 'minutes' }
                : mockRazorpayMode === 'order_wrong_org'
                ? { organizationId: 'org_other', minutes: 100, type: 'minutes' }
                : mockRazorpayMode === 'order_invalid_minutes'
                ? { organizationId: 'org_1', minutes: 0, type: 'minutes' }
                : { organizationId: 'org_1', minutes: 100, type: 'minutes' };
            return {
              id: orderId,
              status: mockRazorpayMode === 'unpaid_order' ? 'created' : 'paid',
              amount: 49900,
              notes,
            };
          },
        },
      };
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function reqJson(baseUrl: string, method: string, urlPath: string, token?: string, body?: any) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function main() {
  console.log('\n================================================================================');
  console.log('🛡️  WORKSTREAM 4: ORGANIZATION SECURITY & FIRESTORE COMPLIANCE TESTS');
  console.log('================================================================================');

  const db = createMockDb({
    'users/uid_admin': { uid: 'uid_admin', email: 'admin@org1.com', role: 'user' },
    'users/uid_member': { uid: 'uid_member', email: 'member@org1.com', role: 'user' },
    'users/uid_outsider': { uid: 'uid_outsider', email: 'outsider@org2.com', role: 'user' },
    'organizations/org_1': {
      id: 'org_1',
      name: 'Org One',
      ownerId: 'uid_admin',
      ownerEmail: 'admin@org1.com',
      plan: 'free',
      securitySettings: {
        securityEvents: [
          { id: 'ev_1', event: 'Suspicious Login', severity: 'high', details: 'IP anomaly', status: 'active', timestamp: '2026-12-01T00:00:00.000Z' },
        ],
        apiKeys: [
          { id: 'k_legacy_1', label: 'Legacy Key', key: 'en_live_legacy_secret_9999', role: 'Viewer', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' },
        ],
      },
    },
    'organizations/org_2': {
      id: 'org_2',
      name: 'Org Two',
      ownerId: 'uid_outsider',
      ownerEmail: 'outsider@org2.com',
      plan: 'free',
    },
    'orgMembers/m_admin': { id: 'm_admin', orgId: 'org_1', userId: 'uid_admin', email: 'admin@org1.com', role: 'org_admin', status: 'active' },
    'orgMembers/m_member': { id: 'm_member', orgId: 'org_1', userId: 'uid_member', email: 'member@org1.com', role: 'member', status: 'active' },
    'projects/proj_unlinked': { id: 'proj_unlinked', name: 'Unlinked', userId: 'uid_admin', ownerEmail: 'admin@org1.com' },
    'projects/proj_other_org': { id: 'proj_other_org', name: 'Other Org Proj', userId: 'uid_admin', ownerEmail: 'admin@org1.com', organizationId: 'org_2' },
  });

  const { server, baseUrl } = await startTestServer(db);
  let passed = 0;
  let failed = 0;

  async function check(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err: any) {
      failed++;
      console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
    }
  }

  try {
    await check('1. Unauthorized billing write (member / outsider / unauthenticated) is rejected', async () => {
      const r1 = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/initialize');
      assert.equal(r1.status, 401);

      const r2 = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/initialize', 'tok_member');
      assert.equal(r2.status, 403);

      const r3 = await reqJson(baseUrl, 'PATCH', '/api/organizations/org_1/billing/contact', 'tok_outsider', {
        billingContactName: 'Hacker',
        billingContactEmail: 'h@evil.com',
        billingContactPhone: '000',
      });
      assert.equal(r3.status, 403);
    });

    await check('2. Authorized billing operation succeeds and ignores client-supplied plan/amount', async () => {
      const initRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/initialize', 'tok_admin');
      assert.equal(initRes.status, 200);
      assert.equal(initRes.json.billingSettings.seats, 5);

      const sig = crypto
        .createHmac('sha256', 'test_rzp_secret_123')
        .update('pay_123|sub_123')
        .digest('hex');

      const verifyRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_123',
        razorpay_subscription_id: 'sub_123',
        razorpay_signature: sig,
        // Attempted client tampering:
        plan: 'enterprise',
        amount: 1,
        seats: 9999,
      });
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.json.plan, 'team', 'Must use server-verified Razorpay plan, not client-supplied enterprise');
      assert.equal(verifyRes.json.invoice.amount, 2499, 'Must use server-computed invoice amount');
      assert.equal(verifyRes.json.billingSettings.seats, 25);
    });

    await check('3. Firestore rules strictly forbid client writes to invoices and auditLogs', async () => {
      const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
      assert.match(rules, /match \/invoices\/\{invoiceId\}[\s\S]*?allow write:\s*if false;/);
      assert.match(rules, /match \/auditLogs\/\{logId\}[\s\S]*?allow write:\s*if false;/);
      assert.match(rules, /match \/apiKeys\/\{keyId\}[\s\S]*?allow read,\s*write:\s*if false;/);
    });

    await check('4. Audit log authorization: member can log normal event, cannot forge privileged event', async () => {
      const okRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/audit-logs', 'tok_member', {
        action: 'Project Created',
        actor: 'spoofed-admin@org1.com',
        details: 'Created project Alpha',
      });
      assert.equal(okRes.status, 201);
      assert.equal(okRes.json.auditLog.actorEmail, 'member@org1.com', 'Server must derive actor from verified token');

      const forgeRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/audit-logs', 'tok_member', {
        action: 'Subscription Changed',
        details: 'Forged upgrade event',
      });
      assert.equal(forgeRes.status, 403);

      const adminOnlyRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/audit-logs', 'tok_member', {
        action: 'Role Changed',
        details: 'Forged role change',
      });
      assert.equal(adminOnlyRes.status, 403);
    });

    await check('5. Cross-organization project reassignment is rejected; valid org project link succeeds', async () => {
      const crossRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/projects/link', 'tok_admin', {
        projectIds: ['proj_other_org'],
      });
      assert.equal(crossRes.status, 403);

      const okRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/projects/link', 'tok_admin', {
        projectIds: ['proj_unlinked'],
      });
      assert.equal(okRes.status, 200);
      assert.equal(db._store.get('projects/proj_unlinked').organizationId, 'org_1');
    });

    await check('6. API-key secret is stored server-side only and never exposed to org members or list endpoint', async () => {
      const memberListRes = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/api-keys', 'tok_member');
      assert.equal(memberListRes.status, 403);

      const createRes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/api-keys', 'tok_admin', {
        label: 'CI Deploy',
        role: 'Contributor',
      });
      assert.equal(createRes.status, 201);
      assert.ok(String(createRes.json.plaintextKey).startsWith('en_live_'));

      // Verify organization doc does NOT contain the new key
      const orgDoc = db._store.get('organizations/org_1');
      assert.ok(
        !JSON.stringify(orgDoc).includes(createRes.json.plaintextKey),
        'Plaintext API key must never be written to organizations/{orgId}'
      );

      // Verify GET returns safe metadata only (no plaintext key, no keyHash)
      const listRes = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/api-keys', 'tok_admin');
      assert.equal(listRes.status, 200);
      for (const k of listRes.json.apiKeys) {
        assert.equal(k.key, undefined, 'GET api-keys must never return plaintext key');
        assert.equal(k.keyHash, undefined, 'GET api-keys must never return keyHash');
      }
      assert.ok(!JSON.stringify(listRes.json).includes('en_live_legacy_secret_9999'));
    });

    await check('7. Razorpay verification fails closed on all negative cases & preserves idempotency on valid sub + topup', async () => {
      const subSig = crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_fail_1|sub_123').digest('hex');
      const ordSig = crypto.createHmac('sha256', 'test_rzp_secret_123').update('ord_ok_1|pay_ord_1').digest('hex');

      const subFailModes: Array<[RazorpayTestMode, number]> = [
        ['unavailable', 503],
        ['missing_methods', 503],
        ['sub_not_found', 400],
        ['sub_missing_org', 403],
        ['sub_wrong_org', 403],
        ['cancelled_sub', 400],
        ['payment_not_found', 400],
        ['payment_failed', 400],
        ['payment_wrong_sub', 400],
        ['unknown_plan', 400],
      ];

      for (const [mode, expectedStatus] of subFailModes) {
        mockRazorpayMode = mode;
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: 'pay_fail_1',
          razorpay_subscription_id: 'sub_123',
          razorpay_signature: subSig,
        });
        assert.equal(r.status, expectedStatus, `Subscription mode ${mode} expected ${expectedStatus}, got ${r.status}`);
      }

      const ordFailModes: Array<[RazorpayTestMode, number]> = [
        ['unavailable', 503],
        ['missing_methods', 503],
        ['order_not_found', 400],
        ['order_missing_org', 403],
        ['order_wrong_org', 403],
        ['unpaid_order', 400],
        ['payment_not_found', 400],
        ['order_payment_authorized_only', 400],
        ['order_payment_wrong_order', 400],
        ['order_invalid_minutes', 400],
      ];

      for (const [mode, expectedStatus] of ordFailModes) {
        mockRazorpayMode = mode;
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: 'pay_ord_1',
          razorpay_order_id: 'ord_ok_1',
          razorpay_signature: ordSig,
        });
        assert.equal(r.status, expectedStatus, `Top-up mode ${mode} expected ${expectedStatus}, got ${r.status}`);
      }

      // Positive top-up + idempotency check
      mockRazorpayMode = 'valid';
      const okTopup1 = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_ord_1',
        razorpay_order_id: 'ord_ok_1',
        razorpay_signature: ordSig,
      });
      assert.equal(okTopup1.status, 200);
      assert.equal(okTopup1.json.billingSettings.topUpBalance, 100);

      const okTopupRetry = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_ord_1',
        razorpay_order_id: 'ord_ok_1',
        razorpay_signature: ordSig,
      });
      assert.equal(okTopupRetry.status, 200);
      assert.equal(okTopupRetry.json.alreadyProcessed, true);
      assert.equal(db._store.get('organizations/org_1').billingSettings.topUpBalance, 100, 'Retry must not double-credit');

      // Authorized payment on active subscription is accepted (mandate/initial subscription authorization)
      mockRazorpayMode = 'payment_authorized_sub';
      const authSubSig = crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_auth_sub|sub_123').digest('hex');
      const okAuthSub = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_auth_sub',
        razorpay_subscription_id: 'sub_123',
        razorpay_signature: authSubSig,
      });
      assert.equal(okAuthSub.status, 200);
      mockRazorpayMode = 'valid';
    });

    await check('8. SSO/OAuth secrets stored in server-only securitySecrets & security alert resolution requires org_admin', async () => {
      const memberSecRes = await reqJson(baseUrl, 'PUT', '/api/organizations/org_1/security-settings', 'tok_member', {
        googleClientSecret: 'hacked_secret',
      });
      assert.equal(memberSecRes.status, 403);

      const adminSecRes = await reqJson(baseUrl, 'PUT', '/api/organizations/org_1/security-settings', 'tok_admin', {
        googleAuthEnabled: true,
        googleClientId: 'g_client_123',
        googleClientSecret: 'g_super_secret_val',
        microsoftAuthEnabled: true,
        microsoftClientId: 'ms_client_123',
        microsoftClientSecret: 'ms_super_secret_val',
      });
      assert.equal(adminSecRes.status, 200);
      assert.equal(adminSecRes.json.hasGoogleClientSecret, true);
      assert.equal(adminSecRes.json.hasMicrosoftClientSecret, true);

      const orgDoc = db._store.get('organizations/org_1');
      assert.equal(orgDoc.securitySettings.googleClientSecret, undefined, 'OAuth secret must not be in org doc');
      assert.equal(orgDoc.securitySettings.microsoftClientSecret, undefined, 'OAuth secret must not be in org doc');
      const secretDoc = db._store.get('organizations/org_1/securitySecrets/sso_oauth');
      assert.equal(secretDoc.googleClientSecret, 'g_super_secret_val');
      assert.equal(secretDoc.microsoftClientSecret, 'ms_super_secret_val');

      const memberResolve = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/security-events/ev_1/resolve', 'tok_member');
      assert.equal(memberResolve.status, 403);
      const adminResolve = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/security-events/ev_1/resolve', 'tok_admin');
      assert.equal(adminResolve.status, 200);
    });

    await check('9. API-key auth: valid new key, invalid key, revoked key, role enforcement, org isolation, legacy key', async () => {
      // Create Contributor key + Admin key
      const contribCreate = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/api-keys', 'tok_admin', {
        label: 'Contrib Key',
        role: 'Contributor',
      });
      const contribKey = contribCreate.json.plaintextKey;

      const adminCreate = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/api-keys', 'tok_admin', {
        label: 'Admin Key',
        role: 'Admin',
      });
      const adminKey = adminCreate.json.plaintextKey;
      const adminKeyId = adminCreate.json.apiKey.id;

      // Invalid key -> 401
      const invalidRes = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/api-keys', 'en_live_invalid_0000');
      assert.equal(invalidRes.status, 401);

      // Role enforcement: Contributor key can log member audit event (201), cannot access org_admin route (403)
      const contribAudit = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/audit-logs', contribKey, {
        action: 'Project Created',
        details: 'Created via API key',
      });
      assert.equal(contribAudit.status, 201);

      const contribAdminRoute = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/api-keys', contribKey);
      assert.equal(contribAdminRoute.status, 403);

      // Admin key succeeds on org_1 org_admin route, rejected on org_2 (organization isolation)
      const adminOrg1 = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/api-keys', adminKey);
      assert.equal(adminOrg1.status, 200);

      const adminOrg2 = await reqJson(baseUrl, 'GET', '/api/organizations/org_2/api-keys', adminKey);
      assert.equal(adminOrg2.status, 403);

      // Revoked key -> 401
      const revokeRes = await reqJson(baseUrl, 'POST', `/api/organizations/org_1/api-keys/${adminKeyId}/revoke`, 'tok_admin');
      assert.equal(revokeRes.status, 200);
      const revokedUse = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/api-keys', adminKey);
      assert.equal(revokedUse.status, 401);

      // Legacy key compatibility (Viewer role -> 403 on member route, NOT 401)
      const legacyUse = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/audit-logs', 'en_live_legacy_secret_9999', {
        action: 'Project Created',
        details: 'Legacy key test',
      });
      assert.equal(legacyUse.status, 403, 'Legacy Viewer key must authenticate (not 401) and be enforced as Viewer (403)');
    });

    await check('10. API-key route scope: blocks user-session-only, platform-admin, and out-of-scope routes while preserving Firebase ID tokens', async () => {
      const adminCreate = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/api-keys', 'tok_admin', {
        label: 'Scope Test Key',
        role: 'Admin',
      });
      const adminKey = adminCreate.json.plaintextKey;

      // User-session-only routes -> 403 for API key, 200 for Firebase ID token
      for (const [m, p] of [
        ['POST', '/api/auth/sync-claims'],
        ['POST', '/api/user/close-account'],
        ['POST', '/api/create-subscription'],
      ] as const) {
        const keyRes = await reqJson(baseUrl, m, p, adminKey, {});
        assert.equal(keyRes.status, 403, `API key must be blocked from user-session route ${m} ${p}`);
        const userRes = await reqJson(baseUrl, m, p, 'tok_admin', {});
        assert.equal(userRes.status, 200, `Firebase ID token must still work on ${m} ${p}`);
      }

      // Platform-admin & out-of-scope routes -> 403 for API key
      for (const [m, p] of [
        ['GET', '/api/admin/audit-logs'],
        ['POST', '/api/organizations'],
        ['GET', '/api/projects/proj_1/tasks'],
        ['POST', '/api/organizations/org_1/billing/initialize'],
        ['POST', '/api/organizations/org_1/request-deletion'],
      ] as const) {
        const keyRes = await reqJson(baseUrl, m, p, adminKey, m === 'POST' ? {} : undefined);
        assert.equal(keyRes.status, 403, `API key must be blocked from out-of-scope route ${m} ${p}`);
      }

      // Supported API-key route -> 200
      const allowedInt = await reqJson(baseUrl, 'GET', '/api/organizations/org_1/integrations', adminKey);
      assert.equal(allowedInt.status, 200);
    });

    await check('11. Legacy credential migration dry-run reports legacy items without mutating Firestore', async () => {
      const migReports = await runLegacyCredentialMigration({ db, dryRun: true });
      const org1Report = migReports.find((r) => r.organizationId === 'org_1');
      assert.ok(org1Report, 'Expected dry-run report for org_1');
      assert.equal(org1Report.mode, 'dry-run');
      assert.equal(org1Report.legacyApiKeyCount, 1);
      assert.equal(org1Report.cleanedPlaintextFields, false);
      assert.ok(
        Array.isArray(db._store.get('organizations/org_1').securitySettings.apiKeys),
        'Dry-run must not remove legacy apiKeys'
      );
    });
    await check('12. API-key policy matrix: tests every API_KEY_ALLOWED_ROUTE_POLICIES entry', async () => {
      assert.ok(API_KEY_ALLOWED_ROUTE_POLICIES.length > 0, 'Allowlist must not be empty');

      const samplePathForPolicy = (pattern: RegExp, orgId: string): string => {
        const src = pattern.source
          .replace(/^\^/, '')
          .replace(/\$$/, '')
          .replace(/\\\//g, '/')
          .replace('([^/]+)', orgId)
          .replace(/\[\^\/\]\+/g, 'item_123');
        return src;
      };

      for (const policy of API_KEY_ALLOWED_ROUTE_POLICIES) {
        const validPath = samplePathForPolicy(policy.pattern, 'org_1');
        const wrongOrgPath = samplePathForPolicy(policy.pattern, 'org_other');

        // 1. Correct org + sufficient role -> allowed
        const okRes = evaluateApiKeyRouteScope(policy.method, validPath, {
          orgId: 'org_1',
          orgRole: policy.minRole,
        });
        assert.equal(okRes.allowed, true, `Expected allowed for ${policy.method} ${validPath} with ${policy.minRole}`);

        // 2. Wrong org -> 403
        const wrongOrgRes = evaluateApiKeyRouteScope(policy.method, wrongOrgPath, {
          orgId: 'org_1',
          orgRole: 'org_admin',
        });
        assert.equal(wrongOrgRes.allowed, false);
        assert.equal(wrongOrgRes.status, 403);

        // 3. Insufficient role -> 403
        const insufficientRole = policy.minRole === 'org_admin' ? 'member' : 'viewer';
        const roleRes = evaluateApiKeyRouteScope(policy.method, validPath, {
          orgId: 'org_1',
          orgRole: insufficientRole,
        });
        assert.equal(roleRes.allowed, false, `Expected denied for ${insufficientRole} on ${policy.method} ${validPath}`);
        assert.equal(roleRes.status, 403);

        // 4. Wrong HTTP method -> 403
        const wrongMethod = policy.method === 'DELETE' ? 'GET' : 'DELETE';
        const methodRes = evaluateApiKeyRouteScope(wrongMethod, validPath, {
          orgId: 'org_1',
          orgRole: 'org_admin',
        });
        assert.equal(methodRes.allowed, false);
        assert.equal(methodRes.status, 403);
      }

      // 5. Unknown route -> 403 deny-by-default
      const unknownRes = evaluateApiKeyRouteScope('GET', '/api/organizations/org_1/unknown-secret-endpoint', {
        orgId: 'org_1',
        orgRole: 'org_admin',
      });
      assert.equal(unknownRes.allowed, false);
      assert.equal(unknownRes.status, 403);
    });
  } finally {
    setApiKeyAuthDb(null);
    server.close();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
