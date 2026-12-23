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
process.env.ECHONOTE_SKIP_AUTO_START = 'true';
const {
  createCreateSubscriptionHandler,
  createCreateOrderHandler,
  createVerifyPaymentHandler,
} = await import('../server.ts');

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
      if (typeof (db as any).onBeforeRunTransaction === 'function') {
        await (db as any).onBeforeRunTransaction();
      }
      const attempt = async () => {
        const snapshot = structuredClone(Array.from(store.entries()));
        const tx = {
          get: (ref: MockDocRef) => ref.get(),
          set: (ref: MockDocRef, data: any) => {
            if (typeof (db as any).onTransactionSet === 'function') {
              (db as any).onTransactionSet(ref.path, data);
            }
            return ref.set(data);
          },
          update: (ref: MockDocRef, patch: any) => ref.update(patch),
        };
        try {
          return await fn(tx);
        } catch (err) {
          store.clear();
          for (const [k, v] of snapshot) store.set(k, v);
          throw err;
        }
      };
      if ((db as any).retryNextTransactionOnce) {
        (db as any).retryNextTransactionOnce = false;
        await attempt();
      }
      return attempt();
    },
    onBeforeRunTransaction: null as null | (() => Promise<void> | void),
    onTransactionSet: null as null | ((path: string, data: any) => void),
    retryNextTransactionOnce: false,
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
  | 'payment_captured_false'
  | 'payment_wrong_currency'
  | 'payment_underpaid'
  | 'payment_overpaid'
  | 'payment_wrong_sub'
  | 'unknown_plan'
  | 'cancelled_sub'
  | 'order_not_found'
  | 'order_missing_org'
  | 'order_wrong_org'
  | 'order_wrong_currency'
  | 'order_amount_mismatch'
  | 'order_payment_amount_mismatch'
  | 'unpaid_order'
  | 'order_payment_authorized_only'
  | 'order_payment_wrong_order'
  | 'order_invalid_minutes';

let mockRazorpayMode: RazorpayTestMode = 'valid';
let mockRazorpayFetchCalls = { subscriptions: 0, payments: 0, orders: 0, subscriptionsCancel: 0 };
let mockLastSubCancelArgs: { subId: string; cancelAtCycleEnd: any } | null = null;
let mockSubFetchOverride: ((subId: string) => Promise<any>) | null = null;
let mockSubCancelOverride: ((subId: string, cancelAtCycleEnd: any) => Promise<any>) | null = null;
function resetMockRazorpayFetchCalls() {
  mockRazorpayFetchCalls = { subscriptions: 0, payments: 0, orders: 0, subscriptionsCancel: 0 };
  mockLastSubCancelArgs = null;
}

async function startTestServer(db: any) {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_key_123';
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
            mockRazorpayFetchCalls.subscriptions += 1;
            if (mockSubFetchOverride) return mockSubFetchOverride(_subId);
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
          cancel: async (subId: string, cancelAtCycleEnd: any) => {
            mockRazorpayFetchCalls.subscriptionsCancel += 1;
            mockLastSubCancelArgs = { subId, cancelAtCycleEnd };
            if (mockSubCancelOverride) return mockSubCancelOverride(subId, cancelAtCycleEnd);
            return {
              id: subId,
              status: 'active',
              current_end: Math.floor(Date.now() / 1000) + 15 * 24 * 60 * 60,
            };
          },
        },
        payments: {
          fetch: async (payId: string) => {
            mockRazorpayFetchCalls.payments += 1;
            if (mockRazorpayMode === 'payment_not_found') return null;
            let status = 'captured';
            let captured = true;
            if (mockRazorpayMode === 'unpaid_order' || mockRazorpayMode === 'payment_failed') {
              status = 'failed';
              captured = false;
            }
            if (mockRazorpayMode === 'order_payment_authorized_only' || mockRazorpayMode === 'payment_authorized_sub') {
              status = 'authorized';
              captured = false;
            }
            if (mockRazorpayMode === 'payment_captured_false') {
              status = 'captured';
              captured = false;
            }
            const isOrderFlow = payId.startsWith('pay_ord');
            let amount = isOrderFlow ? 9900 : 249900;
            if (mockRazorpayMode === 'payment_underpaid') amount = 100;
            if (mockRazorpayMode === 'payment_overpaid') amount = 999900;
            if (mockRazorpayMode === 'order_payment_amount_mismatch') amount = 29900;
            return {
              id: payId,
              status,
              captured,
              currency: mockRazorpayMode === 'payment_wrong_currency' ? 'USD' : 'INR',
              amount,
              subscription_id: mockRazorpayMode === 'payment_wrong_sub' ? 'sub_wrong' : 'sub_123',
              order_id: mockRazorpayMode === 'order_payment_wrong_order' ? 'ord_wrong' : 'ord_ok_1',
            };
          },
        },
        orders: {
          fetch: async (orderId: string) => {
            mockRazorpayFetchCalls.orders += 1;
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
              currency: mockRazorpayMode === 'order_wrong_currency' ? 'USD' : 'INR',
              amount: mockRazorpayMode === 'order_amount_mismatch' ? 29900 : 9900,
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
    'users/uid_admin': { uid: 'uid_admin', email: 'admin@org1.com', role: 'user', plan: 'free', minuteTopupBalance: 0 },
    'users/uid_member': { uid: 'uid_member', email: 'member@org1.com', role: 'user', plan: 'free', minuteTopupBalance: 0 },
    'users/uid_outsider': { uid: 'uid_outsider', email: 'outsider@org2.com', role: 'user', plan: 'free', minuteTopupBalance: 0 },
    'subscriptions/sub_123': {
      subscriptionId: 'sub_123',
      userId: 'uid_admin',
      billingOwnerType: 'organization',
      organizationId: 'org_1',
      planId: 'team',
      billingCycle: 'monthly',
      razorpayPlanId: 'plan_team_monthly_test',
      status: 'created',
    },
    'orders/ord_ok_1': {
      orderId: 'ord_ok_1',
      userId: 'uid_admin',
      billingOwnerType: 'organization',
      organizationId: 'org_1',
      amount: 9900,
      amountInPaise: 9900,
      currency: 'INR',
      type: 'minutes',
      minutes: 100,
      status: 'created',
    },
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

      // Authorized-only payment on active subscription must be rejected (captured-only policy)
      mockRazorpayMode = 'payment_authorized_sub';
      const authSubSig = crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_auth_sub|sub_123').digest('hex');
      const okAuthSub = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_auth_sub',
        razorpay_subscription_id: 'sub_123',
        razorpay_signature: authSubSig,
      });
      assert.equal(okAuthSub.status, 400);
      assert.equal(okAuthSub.json.code, 'PAYMENT_NOT_CAPTURED');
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
      assert.equal(adminResolve.json.status, 'resolved');
      const missingResolve = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/security-events/does_not_exist/resolve', 'tok_admin');
      assert.equal(missingResolve.status, 404);
      assert.equal(missingResolve.json.code, 'SECURITY_EVENT_NOT_FOUND');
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

    // -----------------------------------------------------------------------
    // Batch 6A: Organization Checkout Ownership & Authoritative Verification
    // -----------------------------------------------------------------------
    await check('13. Batch 6A: Shared checkout ownership (/api/create-subscription & /api/create-order)', async () => {
      const mockRzpCreate = {
        subscriptions: {
          create: async (params: any) => ({ id: `sub_created_${params.notes.organizationId || 'pers'}`, ...params }),
        },
        orders: {
          create: async (params: any) => ({ id: `ord_created_${params.notes.organizationId || 'pers'}`, currency: 'INR', ...params }),
        },
      };
      const createSubHandler = createCreateSubscriptionHandler({ db, getRazorpayClient: () => mockRzpCreate });
      const createOrdHandler = createCreateOrderHandler({ db, getRazorpayClient: () => mockRzpCreate });

      const invokeHandler = async (handler: any, user: any, body: any) => {
        let status = 200;
        let jsonBody: any = null;
        const req: any = { user, body, params: {} };
        const res: any = {
          status(c: number) { status = c; return this; },
          json(b: any) { jsonBody = b; return this; },
          send(b: any) { jsonBody = b; return this; },
        };
        await handler(req, res);
        return { status, json: jsonBody };
      };

      // 13.1 Org admin creates org subscription -> durable org ownership persisted
      const rAdminSub = await invokeHandler(createSubHandler, TOKENS.tok_admin, {
        planId: 'team',
        billingCycle: 'monthly',
        organizationId: 'org_1',
      });
      assert.equal(rAdminSub.status, 200);
      assert.equal(rAdminSub.json.organizationId, 'org_1');
      assert.equal(rAdminSub.json.billingOwnerType, 'organization');
      const persistedOrgSub = db._store.get(`subscriptions/${rAdminSub.json.subscriptionId}`);
      assert.equal(persistedOrgSub.organizationId, 'org_1');
      assert.equal(persistedOrgSub.billingOwnerType, 'organization');

      // 13.2 Non-admin member & outsider cannot create org subscription
      const rMemberSub = await invokeHandler(createSubHandler, TOKENS.tok_member, {
        planId: 'team',
        billingCycle: 'monthly',
        organizationId: 'org_1',
      });
      assert.equal(rMemberSub.status, 403);
      const rOutsiderSub = await invokeHandler(createSubHandler, TOKENS.tok_outsider, {
        planId: 'team',
        billingCycle: 'monthly',
        organizationId: 'org_1',
      });
      assert.equal(rOutsiderSub.status, 403);

      // 13.3 Personal subscription remains compatible
      const rPersSub = await invokeHandler(createSubHandler, TOKENS.tok_member, {
        planId: 'team',
        billingCycle: 'monthly',
      });
      assert.equal(rPersSub.status, 200);
      const persistedPersSub = db._store.get(`subscriptions/${rPersSub.json.subscriptionId}`);
      assert.equal(persistedPersSub.billingOwnerType, 'personal');
      assert.equal(persistedPersSub.organizationId, null);

      // 13.4 Org admin creates org top-up order -> server amount 9900, client price ignored
      const rAdminOrd = await invokeHandler(createOrdHandler, TOKENS.tok_admin, {
        type: 'topup',
        minutes: 100,
        amount: 1,
        price: 1,
        organizationId: 'org_1',
      });
      assert.equal(rAdminOrd.status, 200);
      assert.equal(rAdminOrd.json.amount, 9900);
      assert.equal(rAdminOrd.json.organizationId, 'org_1');
      const persistedOrgOrd = db._store.get(`orders/${rAdminOrd.json.id}`);
      assert.equal(persistedOrgOrd.organizationId, 'org_1');
      assert.equal(persistedOrgOrd.billingOwnerType, 'organization');
      assert.equal(persistedOrgOrd.amount, 9900);

      // 13.5 Unauthorized member cannot create org top-up order
      const rMemberOrd = await invokeHandler(createOrdHandler, TOKENS.tok_member, {
        type: 'topup',
        minutes: 100,
        organizationId: 'org_1',
      });
      assert.equal(rMemberOrd.status, 403);

      // 13.6 Personal order remains compatible
      const rPersOrd = await invokeHandler(createOrdHandler, TOKENS.tok_member, {
        type: 'topup',
        minutes: 100,
      });
      assert.equal(rPersOrd.status, 200);
      const persistedPersOrd = db._store.get(`orders/${rPersOrd.json.id}`);
      assert.equal(persistedPersOrd.billingOwnerType, 'personal');
      assert.equal(persistedPersOrd.organizationId, null);
    });

    await check('14. Batch 6A: Org verify-payment amount/currency/captured & Firestore ownership isolation', async () => {
      // Negative subscription modes added in Batch 6A
      const newSubNegModes: Array<[RazorpayTestMode, number, string]> = [
        ['payment_captured_false', 400, 'PAYMENT_NOT_CAPTURED'],
        ['payment_wrong_currency', 400, 'INVALID_PAYMENT_CURRENCY'],
        ['payment_underpaid', 400, 'SUBSCRIPTION_AMOUNT_MISMATCH'],
        ['payment_overpaid', 400, 'SUBSCRIPTION_AMOUNT_MISMATCH'],
      ];
      for (const [mode, expectedStatus, expectedCode] of newSubNegModes) {
        mockRazorpayMode = mode;
        const sig = crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_b6a_neg|sub_123').digest('hex');
        const orgPlanBefore = db._store.get('organizations/org_1').plan;
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: 'pay_b6a_neg',
          razorpay_subscription_id: 'sub_123',
          razorpay_signature: sig,
        });
        assert.equal(r.status, expectedStatus, `Mode ${mode} expected ${expectedStatus}, got ${r.status}`);
        assert.equal(r.json.code, expectedCode);
        assert.equal(db._store.get('organizations/org_1').plan, orgPlanBefore);
      }

      // Negative top-up modes added in Batch 6A
      const newOrdNegModes: Array<[RazorpayTestMode, number, string]> = [
        ['payment_captured_false', 400, 'PAYMENT_NOT_CAPTURED'],
        ['payment_wrong_currency', 400, 'INVALID_PAYMENT_CURRENCY'],
        ['order_wrong_currency', 400, 'INVALID_ORDER_CURRENCY'],
        ['order_amount_mismatch', 400, 'ORDER_AMOUNT_MISMATCH'],
        ['order_payment_amount_mismatch', 400, 'ORDER_PAYMENT_AMOUNT_MISMATCH'],
      ];
      for (const [mode, expectedStatus, expectedCode] of newOrdNegModes) {
        mockRazorpayMode = mode;
        const sig = crypto.createHmac('sha256', 'test_rzp_secret_123').update('ord_ok_1|pay_ord_b6a_neg').digest('hex');
        const balBefore = db._store.get('organizations/org_1').billingSettings.topUpBalance;
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: 'pay_ord_b6a_neg',
          razorpay_order_id: 'ord_ok_1',
          razorpay_signature: sig,
        });
        assert.equal(r.status, expectedStatus, `Order mode ${mode} expected ${expectedStatus}, got ${r.status}`);
        assert.equal(r.json.code, expectedCode);
        assert.equal(db._store.get('organizations/org_1').billingSettings.topUpBalance, balBefore);
      }
      mockRazorpayMode = 'valid';

      // Missing/personal Firestore ownership fails closed on org verify-payment
      await db.collection('subscriptions').doc('sub_personal_only').set({
        subscriptionId: 'sub_personal_only',
        userId: 'uid_admin',
        billingOwnerType: 'personal',
        organizationId: null,
        planId: 'team',
        billingCycle: 'monthly',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'created',
      });
      const rPersSubOnOrg = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_pers_on_org',
        razorpay_subscription_id: 'sub_personal_only',
        razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_pers_on_org|sub_personal_only').digest('hex'),
      });
      assert.equal(rPersSubOnOrg.status, 403);

      const rMissingSubOnOrg = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: 'pay_missing_sub',
        razorpay_subscription_id: 'sub_nonexistent_b6a',
        razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_missing_sub|sub_nonexistent_b6a').digest('hex'),
      });
      assert.equal(rMissingSubOnOrg.status, 404);

      // Personal billing isolation: org payments did NOT modify admin's personal plan or personal topUpBalance
      const adminPersonal = db._store.get('users/uid_admin');
      assert.equal(adminPersonal.plan, 'free');
      assert.equal(adminPersonal.minuteTopupBalance, 0);

      // Organization subscription/order cannot be fulfilled through personal verify-payment
      let persSubFetchCalls = 0;
      let persPayFetchCalls = 0;
      let persOrdFetchCalls = 0;
      const persVerifyHandler = createVerifyPaymentHandler({
        db,
        getRazorpayClient: () => ({
          subscriptions: { fetch: async (id: string) => { persSubFetchCalls += 1; return { id, plan_id: 'plan_team_monthly_test', status: 'active' }; } },
          payments: { fetch: async (id: string) => { persPayFetchCalls += 1; return { id, subscription_id: 'sub_123', status: 'captured', captured: true, amount: 249900, currency: 'INR' }; } },
          orders: { fetch: async (id: string) => { persOrdFetchCalls += 1; return { id, status: 'paid', amount: 9900, currency: 'INR' }; } },
        }),
      });
      let pStatus = 200;
      let pBody: any = null;
      await persVerifyHandler(
        {
          user: { uid: 'uid_admin' },
          body: {
            razorpay_payment_id: 'pay_cross_pers',
            razorpay_subscription_id: 'sub_123',
            razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_cross_pers|sub_123').digest('hex'),
          },
        } as any,
        { status(c: number) { pStatus = c; return this; }, json(b: any) { pBody = b; return this; } } as any
      );
      assert.equal(pStatus, 403, `Expected 403 for org sub on personal verify-payment, got ${pStatus}`);
      assert.equal(pBody?.code, 'ORGANIZATION_BILLING_REQUIRED');
      assert.equal(persSubFetchCalls, 0);
      assert.equal(persPayFetchCalls, 0);
      assert.equal(persOrdFetchCalls, 0);
      assert.equal(db._store.get('users/uid_admin').plan, 'free');
      assert.equal(db._store.get('users/uid_admin').minuteTopupBalance, 0);

      let pOrdStatus = 200;
      let pOrdBody: any = null;
      await persVerifyHandler(
        {
          user: { uid: 'uid_admin' },
          body: {
            razorpay_payment_id: 'pay_cross_pers_ord',
            razorpay_order_id: 'ord_ok_1',
            razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update('ord_ok_1|pay_cross_pers_ord').digest('hex'),
          },
        } as any,
        { status(c: number) { pOrdStatus = c; return this; }, json(b: any) { pOrdBody = b; return this; } } as any
      );
      assert.equal(pOrdStatus, 403, `Expected 403 for org order on personal verify-payment, got ${pOrdStatus}`);
      assert.equal(pOrdBody?.code, 'ORGANIZATION_BILLING_REQUIRED');
      assert.equal(persSubFetchCalls, 0);
      assert.equal(persPayFetchCalls, 0);
      assert.equal(persOrdFetchCalls, 0);
      assert.equal(db._store.get('users/uid_admin').minuteTopupBalance, 0);
    });

    await check('15. Batch 6A Pass 2: Strict durable ownership preflight matrix (subscription & top-up, zero Razorpay calls)', async () => {
      const countInvoices = (orgId: string) =>
        Array.from(db._store.keys()).filter((k) => String(k).startsWith(`organizations/${orgId}/invoices/`)).length;

      const invalidSubCases: Array<{ name: string; doc: Record<string, any> | null; expectedStatus: number }> = [
        { name: 'personal_owner', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: 'personal', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'missing_owner_type', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'null_owner_type', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: null, organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'empty_owner_type', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: '', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'unknown_owner_type', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: 'partner_unknown', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'missing_org_id', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: 'organization', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'empty_org_id', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: '', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'different_org_id', doc: { subscriptionId: 'sub_mat_1', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_2', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 403 },
        { name: 'missing_stored_sub_id', doc: { userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 400 },
        { name: 'empty_stored_sub_id', doc: { subscriptionId: '', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 400 },
        { name: 'mismatched_stored_sub_id', doc: { subscriptionId: 'sub_other_999', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_1', planId: 'team', billingCycle: 'monthly', razorpayPlanId: 'plan_team_monthly_test', status: 'created' }, expectedStatus: 400 },
        { name: 'missing_record', doc: null, expectedStatus: 404 },
      ];

      for (const tc of invalidSubCases) {
        const subId = `sub_mat_${tc.name}`;
        const payId = `pay_mat_${tc.name}`;
        if (tc.doc) {
          const seeded = structuredClone(tc.doc);
          if (seeded.subscriptionId === 'sub_mat_1') seeded.subscriptionId = subId;
          await db.collection('subscriptions').doc(subId).set(seeded);
        } else {
          db._store.delete(`subscriptions/${subId}`);
        }
        const orgBefore = structuredClone(db._store.get('organizations/org_1'));
        const userBefore = structuredClone(db._store.get('users/uid_admin'));
        const invCountBefore = countInvoices('org_1');
        const subBefore = structuredClone(db._store.get(`subscriptions/${subId}`));

        resetMockRazorpayFetchCalls();
        mockRazorpayMode = 'valid';
        const sig = crypto.createHmac('sha256', 'test_rzp_secret_123').update(`${payId}|${subId}`).digest('hex');
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: payId,
          razorpay_subscription_id: subId,
          razorpay_signature: sig,
        });
        assert.equal(r.status, tc.expectedStatus, `Sub matrix [${tc.name}] expected ${tc.expectedStatus}, got ${r.status}`);
        assert.deepEqual(mockRazorpayFetchCalls, { subscriptions: 0, payments: 0, orders: 0, subscriptionsCancel: 0 }, `Sub matrix [${tc.name}] must not call Razorpay`);
        assert.equal(db._store.get('organizations/org_1').plan, orgBefore.plan);
        assert.equal(db._store.get('organizations/org_1').subscriptionId, orgBefore.subscriptionId);
        assert.equal(db._store.get('organizations/org_1').billingStatus, orgBefore.billingStatus);
        assert.equal(db._store.get('organizations/org_1').billingSettings.topUpBalance, orgBefore.billingSettings.topUpBalance);
        assert.equal(countInvoices('org_1'), invCountBefore);
        assert.deepEqual(db._store.get(`subscriptions/${subId}`), subBefore);
        assert.equal(db._store.get('users/uid_admin').plan, userBefore.plan);
        assert.equal(db._store.get('users/uid_admin').minuteTopupBalance, userBefore.minuteTopupBalance);
      }

      // Valid organization owner & matching organizationId succeeds cleanly
      const validSubId = 'sub_mat_valid_org';
      const validSubPayId = 'pay_mat_valid_org';
      await db.collection('subscriptions').doc(validSubId).set({
        subscriptionId: validSubId,
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        billingCycle: 'monthly',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'created',
      });
      // Adjust mock payment subscription_id check: payment_wrong_sub only triggers for 'payment_wrong_sub', default returns 'sub_123',
      // so test valid subscription verification using a fresh payment ID on sub_123 after resetting sub_123 state cleanly:
      await db.collection('subscriptions').doc('sub_123').set({
        subscriptionId: 'sub_123',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        billingCycle: 'monthly',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'created',
      });
      resetMockRazorpayFetchCalls();
      const rValidSub = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: validSubPayId,
        razorpay_subscription_id: 'sub_123',
        razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update(`${validSubPayId}|sub_123`).digest('hex'),
      });
      assert.equal(rValidSub.status, 200, `Valid org subscription expected 200, got ${rValidSub.status}`);
      assert.equal(mockRazorpayFetchCalls.subscriptions, 1);
      assert.equal(mockRazorpayFetchCalls.payments, 1);

      const invalidOrdCases: Array<{ name: string; doc: Record<string, any> | null; expectedStatus: number }> = [
        { name: 'personal_owner', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: 'personal', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'missing_owner_type', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'null_owner_type', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: null, organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'empty_owner_type', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: '', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'unknown_owner_type', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: 'partner_unknown', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'missing_org_id', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: 'organization', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'empty_org_id', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: '', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'different_org_id', doc: { orderId: 'ord_mat_1', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_2', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 403 },
        { name: 'missing_stored_order_id', doc: { userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 400 },
        { name: 'empty_stored_order_id', doc: { orderId: '', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 400 },
        { name: 'mismatched_stored_order_id', doc: { orderId: 'ord_other_999', userId: 'uid_admin', billingOwnerType: 'organization', organizationId: 'org_1', minutes: 100, amount: 9900, status: 'created' }, expectedStatus: 400 },
        { name: 'missing_record', doc: null, expectedStatus: 404 },
      ];

      for (const tc of invalidOrdCases) {
        const ordId = `ord_mat_${tc.name}`;
        const payId = `pay_ord_mat_${tc.name}`;
        if (tc.doc) {
          const seeded = structuredClone(tc.doc);
          if (seeded.orderId === 'ord_mat_1') seeded.orderId = ordId;
          await db.collection('orders').doc(ordId).set(seeded);
        } else {
          db._store.delete(`orders/${ordId}`);
        }
        const orgBefore = structuredClone(db._store.get('organizations/org_1'));
        const userBefore = structuredClone(db._store.get('users/uid_admin'));
        const invCountBefore = countInvoices('org_1');
        const ordBefore = structuredClone(db._store.get(`orders/${ordId}`));

        resetMockRazorpayFetchCalls();
        mockRazorpayMode = 'valid';
        const sig = crypto.createHmac('sha256', 'test_rzp_secret_123').update(`${ordId}|${payId}`).digest('hex');
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: payId,
          razorpay_order_id: ordId,
          razorpay_signature: sig,
        });
        assert.equal(r.status, tc.expectedStatus, `Ord matrix [${tc.name}] expected ${tc.expectedStatus}, got ${r.status}`);
        assert.deepEqual(mockRazorpayFetchCalls, { subscriptions: 0, payments: 0, orders: 0, subscriptionsCancel: 0 }, `Ord matrix [${tc.name}] must not call Razorpay`);
        assert.equal(db._store.get('organizations/org_1').plan, orgBefore.plan);
        assert.equal(db._store.get('organizations/org_1').subscriptionId, orgBefore.subscriptionId);
        assert.equal(db._store.get('organizations/org_1').billingStatus, orgBefore.billingStatus);
        assert.equal(db._store.get('organizations/org_1').billingSettings.topUpBalance, orgBefore.billingSettings.topUpBalance);
        assert.equal(countInvoices('org_1'), invCountBefore);
        assert.deepEqual(db._store.get(`orders/${ordId}`), ordBefore);
        assert.equal(db._store.get('users/uid_admin').plan, userBefore.plan);
        assert.equal(db._store.get('users/uid_admin').minuteTopupBalance, userBefore.minuteTopupBalance);
      }

      // Valid organization top-up order succeeds cleanly
      await db.collection('orders').doc('ord_ok_1').set({
        orderId: 'ord_ok_1',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        minutes: 100,
        amount: 9900,
        currency: 'INR',
        status: 'created',
      });
      const balBeforeValid = db._store.get('organizations/org_1').billingSettings.topUpBalance;
      resetMockRazorpayFetchCalls();
      const validOrdPayId = 'pay_ord_mat_valid';
      const rValidOrd = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
        razorpay_payment_id: validOrdPayId,
        razorpay_order_id: 'ord_ok_1',
        razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update(`ord_ok_1|${validOrdPayId}`).digest('hex'),
      });
      assert.equal(rValidOrd.status, 200, `Valid org top-up expected 200, got ${rValidOrd.status}`);
      assert.equal(rValidOrd.json.billingSettings.topUpBalance, balBeforeValid + 100);
      assert.equal(mockRazorpayFetchCalls.orders, 1);
      assert.equal(mockRazorpayFetchCalls.payments, 1);
    });

    await check('16. Batch 6A Pass 2: Transaction-time ownership revalidation fails closed if record mutates after preflight', async () => {
      const countInvoices = (orgId: string) =>
        Array.from(db._store.keys()).filter((k) => String(k).startsWith(`organizations/${orgId}/invoices/`)).length;

      // 16A: Subscription ownership changes between preflight and transaction
      await db.collection('subscriptions').doc('sub_123').set({
        subscriptionId: 'sub_123',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        billingCycle: 'monthly',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'created',
      });
      await db.collection('organizations').doc('org_1').update({ plan: 'free', subscriptionId: null, billingStatus: 'free' });
      const orgBeforeSubTx = structuredClone(db._store.get('organizations/org_1'));
      const invBeforeSubTx = countInvoices('org_1');

      db.onBeforeRunTransaction = async () => {
        const cur = db._store.get('subscriptions/sub_123');
        db._store.set('subscriptions/sub_123', { ...cur, billingOwnerType: 'personal', organizationId: 'org_2' });
      };
      try {
        const rSubTxFail = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: 'pay_tx_race_sub',
          razorpay_subscription_id: 'sub_123',
          razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update('pay_tx_race_sub|sub_123').digest('hex'),
        });
        assert.equal(rSubTxFail.status, 403, `Expected 403 when sub ownership mutates before tx, got ${rSubTxFail.status}`);
        assert.equal(rSubTxFail.json.code, 'FORBIDDEN');
        assert.equal(db._store.get('organizations/org_1').plan, orgBeforeSubTx.plan);
        assert.equal(db._store.get('organizations/org_1').subscriptionId, orgBeforeSubTx.subscriptionId);
        assert.equal(countInvoices('org_1'), invBeforeSubTx);
        assert.equal(db._store.get('subscriptions/sub_123').status, 'created');
        assert.equal(db._store.get('users/uid_admin').plan, 'free');
      } finally {
        db.onBeforeRunTransaction = null;
      }

      // 16B: Top-up order ownership changes between preflight and transaction
      await db.collection('orders').doc('ord_ok_1').set({
        orderId: 'ord_ok_1',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        minutes: 100,
        amount: 9900,
        currency: 'INR',
        status: 'created',
      });
      const balBeforeOrdTx = db._store.get('organizations/org_1').billingSettings.topUpBalance;
      const invBeforeOrdTx = countInvoices('org_1');

      db.onBeforeRunTransaction = async () => {
        const cur = db._store.get('orders/ord_ok_1');
        db._store.set('orders/ord_ok_1', { ...cur, billingOwnerType: 'personal', organizationId: 'org_2' });
      };
      try {
        const rOrdTxFail = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/verify-payment', 'tok_admin', {
          razorpay_payment_id: 'pay_ord_tx_race',
          razorpay_order_id: 'ord_ok_1',
          razorpay_signature: crypto.createHmac('sha256', 'test_rzp_secret_123').update('ord_ok_1|pay_ord_tx_race').digest('hex'),
        });
        assert.equal(rOrdTxFail.status, 403, `Expected 403 when order ownership mutates before tx, got ${rOrdTxFail.status}`);
        assert.equal(rOrdTxFail.json.code, 'FORBIDDEN');
        assert.equal(db._store.get('organizations/org_1').billingSettings.topUpBalance, balBeforeOrdTx);
        assert.equal(countInvoices('org_1'), invBeforeOrdTx);
        assert.equal(db._store.get('orders/ord_ok_1').status, 'created');
        assert.equal(db._store.get('users/uid_admin').minuteTopupBalance, 0);
      } finally {
        db.onBeforeRunTransaction = null;
      }
    });

    await check('17. Batch 6B: Cycle-end downgrade intent, cancel(subId, true), preserved entitlements, & current_end authority', async () => {
      const countInvoices = (orgId: string) =>
        Array.from(db._store.keys()).filter((k) => String(k).startsWith(`organizations/${orgId}/invoices/`)).length;

      const futureEndSec = Math.floor(Date.now() / 1000) + 20 * 24 * 60 * 60;
      const expectedEffectiveIso = new Date(futureEndSec * 1000).toISOString();

      await db.collection('organizations').doc('org_1').update({
        plan: 'team',
        subscriptionId: 'sub_6b_1',
        billingStatus: 'active',
        pendingDowngrade: null,
        billingSettings: {
          renewalDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
          seats: 25,
          minutesIncluded: 5000,
          thinkingRequestsIncluded: 1500,
          topUpBalance: 250,
          billingContactName: 'Finance Admin',
          billingContactEmail: 'admin@org1.com',
          billingContactPhone: '+91 99999 99999',
        },
      });
      await db.collection('subscriptions').doc('sub_6b_1').set({
        subscriptionId: 'sub_6b_1',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        billingCycle: 'monthly',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      const invBefore = countInvoices('org_1');
      const userBefore = structuredClone(db._store.get('users/uid_admin'));

      let sawPhase1LockBeforeCancel = false;
      let capturedOpId = '';
      let capturedReqAtMs = 0;
      resetMockRazorpayFetchCalls();
      mockSubFetchOverride = async (id) => ({
        id,
        status: 'active',
        plan_id: 'plan_team_monthly_test',
        current_end: futureEndSec,
        notes: { organizationId: 'org_1' },
      });
      mockSubCancelOverride = async (id, cancelAtCycleEnd) => {
        const subDuringCancel = db._store.get(`subscriptions/${id}`);
        sawPhase1LockBeforeCancel = subDuringCancel?.downgradeInProgress === true && typeof subDuringCancel?.downgradeOperationId === 'string';
        capturedOpId = subDuringCancel?.downgradeOperationId || '';
        capturedReqAtMs = subDuringCancel?.downgradeRequestedAtMs || 0;
        return {
          id,
          status: 'active',
          plan_id: 'plan_team_monthly_test',
          current_end: futureEndSec,
          has_scheduled_changes: true,
          change_scheduled_at: futureEndSec,
        };
      };

      try {
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(r.status, 200, `Expected 200 for team->free schedule, got ${r.status}: ${JSON.stringify(r.json)}`);
        assert.equal(sawPhase1LockBeforeCancel, true, 'Phase 1 durable lock must exist before Razorpay cancel');
        assert.ok(capturedOpId.length > 0 && capturedReqAtMs > 0);
        assert.equal(mockRazorpayFetchCalls.subscriptions, 1);
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 1);
        assert.deepEqual(mockLastSubCancelArgs, { subId: 'sub_6b_1', cancelAtCycleEnd: true });

        const orgAfter = db._store.get('organizations/org_1');
        assert.equal(orgAfter.plan, 'team', 'Paid plan must be preserved until cycle end');
        assert.equal(orgAfter.subscriptionId, 'sub_6b_1', 'subscriptionId must be preserved');
        assert.equal(orgAfter.billingStatus, 'cancel_scheduled');
        assert.equal(orgAfter.billingSettings.seats, 25);
        assert.equal(orgAfter.billingSettings.minutesIncluded, 5000);
        assert.equal(orgAfter.billingSettings.thinkingRequestsIncluded, 1500);
        assert.equal(orgAfter.billingSettings.topUpBalance, 250);
        assert.equal(orgAfter.pendingDowngrade.targetPlanId, 'free');
        assert.equal(orgAfter.pendingDowngrade.effectiveAt, expectedEffectiveIso);
        assert.equal(orgAfter.pendingDowngrade.subscriptionId, 'sub_6b_1');
        assert.equal(orgAfter.pendingDowngrade.requestedBy, 'uid_admin');
        assert.equal(countInvoices('org_1'), invBefore, 'No synthetic $0 invoice may be created');

        const subAfter = db._store.get('subscriptions/sub_6b_1');
        assert.equal(subAfter.cancelAtCycleEndRequested, true);
        assert.equal(subAfter.pendingDowngradeTargetPlan, 'free');
        assert.equal(subAfter.currentPeriodEnd, expectedEffectiveIso);
        assert.equal(subAfter.downgradeInProgress, false);
        assert.equal(subAfter.downgradeOperationId, capturedOpId);
        assert.equal(subAfter.downgradeRequestedAtMs, capturedReqAtMs);

        const userAfter = db._store.get('users/uid_admin');
        assert.deepEqual(userAfter, userBefore, 'Personal user billing state must remain unchanged');

        // Duplicate same-target request reconciles via provider fetch with documented cancellation evidence without calling cancel again
        resetMockRazorpayFetchCalls();
        mockSubFetchOverride = async (id) => ({
          id,
          status: 'active',
          plan_id: 'plan_team_monthly_test',
          current_end: futureEndSec,
          ended_at: futureEndSec,
          notes: { organizationId: 'org_1' },
        });
        const rDup = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rDup.status, 200);
        assert.equal(rDup.json.alreadyRequested, true);
        assert.equal(mockRazorpayFetchCalls.subscriptions, 1);
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 0);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }
    });

    await check('18. Batch 6B: Rejected transitions, ownership mismatches, missing subId, and conflicting/pending states', async () => {
      // Invalid targets: team -> pro, enterprise, unknown
      for (const badTarget of ['pro', 'team', 'enterprise', 'invalid_plan']) {
        resetMockRazorpayFetchCalls();
        const rBad = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: badTarget });
        assert.equal(rBad.status, 400, `Target ${badTarget} expected 400, got ${rBad.status}`);
        assert.equal(rBad.json.code, 'DOWNGRADE_TO_FREE_ONLY');
        assert.equal(mockRazorpayFetchCalls.subscriptions, 0);
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 0);
      }

      // Free -> free rejected
      await db.collection('organizations').doc('org_1').update({ plan: 'free', subscriptionId: null, billingStatus: 'free', pendingDowngrade: null });
      const rFree = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
      assert.equal(rFree.status, 400);
      assert.equal(rFree.json.code, 'ALREADY_ON_TARGET_PLAN');

      // Paid org without subscriptionId fails closed
      await db.collection('organizations').doc('org_1').update({ plan: 'pro', subscriptionId: null, billingStatus: 'active', pendingDowngrade: null });
      const rNoSub = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
      assert.equal(rNoSub.status, 400);
      assert.equal(rNoSub.json.code, 'MISSING_SUBSCRIPTION_ID');

      // Ownership mismatches rejected before provider calls
      const badOwnerSubs = [
        { name: 'wrong_owner_type', doc: { subscriptionId: 'sub_own_bad', billingOwnerType: 'personal', organizationId: 'org_1' }, status: 403 },
        { name: 'wrong_org_id', doc: { subscriptionId: 'sub_own_bad', billingOwnerType: 'organization', organizationId: 'org_2' }, status: 403 },
        { name: 'mismatched_sub_id', doc: { subscriptionId: 'sub_other', billingOwnerType: 'organization', organizationId: 'org_1' }, status: 400 },
      ];
      for (const tc of badOwnerSubs) {
        await db.collection('organizations').doc('org_1').update({ plan: 'pro', subscriptionId: 'sub_own_bad', billingStatus: 'active', pendingDowngrade: null });
        await db.collection('subscriptions').doc('sub_own_bad').set(tc.doc);
        resetMockRazorpayFetchCalls();
        const rOwn = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rOwn.status, tc.status, `Ownership case ${tc.name} expected ${tc.status}, got ${rOwn.status}`);
        assert.equal(mockRazorpayFetchCalls.subscriptions, 0);
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 0);
      }

      // Existing inconsistent pendingDowngrade (e.g. non-free target) cannot be overwritten
      await db.collection('organizations').doc('org_1').update({
        plan: 'team',
        subscriptionId: 'sub_6b_1',
        billingStatus: 'cancel_scheduled',
        pendingDowngrade: { targetPlanId: 'pro', effectiveAt: new Date(Date.now() + 86400000).toISOString() },
      });
      await db.collection('subscriptions').doc('sub_6b_1').set({
        subscriptionId: 'sub_6b_1',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      const rConflictPending = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
      assert.equal(rConflictPending.status, 409);
      assert.equal(rConflictPending.json.code, 'PENDING_DOWNGRADE_EXISTS');

      // Same-target pending downgrade where provider is NOT cancelled returns 409 and preserves existing state
      const existingEndSec = Math.floor(Date.now() / 1000) + 10 * 86400;
      const existingEffective = new Date(existingEndSec * 1000).toISOString();
      await db.collection('organizations').doc('org_1').update({
        pendingDowngrade: { targetPlanId: 'free', effectiveAt: existingEffective, subscriptionId: 'sub_6b_1' },
      });
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: existingEndSec, notes: { organizationId: 'org_1' } });
      try {
        const rUnconfirmedPending = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rUnconfirmedPending.status, 409);
        assert.equal(rUnconfirmedPending.json.code, 'PENDING_DOWNGRADE_EXISTS');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade.effectiveAt, existingEffective);
      } finally {
        mockSubFetchOverride = null;
      }

      // Live lock conflict (<= 60s)
      await db.collection('organizations').doc('org_1').update({ pendingDowngrade: null, billingStatus: 'active' });
      await db.collection('subscriptions').doc('sub_6b_1').set({
        subscriptionId: 'sub_6b_1',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        downgradeInProgress: true,
        downgradeTargetPlan: 'free',
        downgradeOperationId: 'op_live_1',
        downgradeRequestedAtMs: Date.now() - 5000,
      });
      const rLiveLock = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
      assert.equal(rLiveLock.status, 409);
      assert.equal(rLiveLock.json.code, 'DOWNGRADE_IN_PROGRESS');
    });

    await check('19. Batch 6B: Stale lock takeover, operation ID fencing, provider failures, ambiguous timeout, & Phase 3 recovery', async () => {
      const futureEndSec = Math.floor(Date.now() / 1000) + 12 * 24 * 60 * 60;

      // 19A: Stale lock (> 60s) takeover with new operation ID
      await db.collection('organizations').doc('org_1').update({
        plan: 'pro',
        subscriptionId: 'sub_6b_stale',
        billingStatus: 'active',
        pendingDowngrade: null,
        billingSettings: { seats: 10, minutesIncluded: 1200, thinkingRequestsIncluded: 250, topUpBalance: 50, renewalDate: new Date().toISOString() },
      });
      await db.collection('subscriptions').doc('sub_6b_stale').set({
        subscriptionId: 'sub_6b_stale',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'pro',
        razorpayPlanId: 'plan_team_monthly_test',
        downgradeInProgress: true,
        downgradeTargetPlan: 'free',
        downgradeOperationId: 'op_stale_old',
        downgradeRequestedAtMs: Date.now() - 120_000,
      });
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, has_scheduled_changes: true });
      try {
        const rTakeover = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rTakeover.status, 200);
        const subTakeover = db._store.get('subscriptions/sub_6b_stale');
        assert.notEqual(subTakeover.downgradeOperationId, 'op_stale_old');
        assert.equal(subTakeover.downgradeInProgress, false);
        assert.equal(db._store.get('organizations/org_1').plan, 'pro');
        assert.equal(db._store.get('organizations/org_1').billingStatus, 'cancel_scheduled');
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 19B: Older operation cannot clear or overwrite newer operation in Phase 3
      await db.collection('organizations').doc('org_1').update({ plan: 'team', subscriptionId: 'sub_6b_fence', billingStatus: 'active', pendingDowngrade: null });
      await db.collection('subscriptions').doc('sub_6b_fence').set({
        subscriptionId: 'sub_6b_fence',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => {
        // Simulate a newer operation taking over the lock while this request was in Phase 2
        const cur = db._store.get(`subscriptions/${id}`);
        db._store.set(`subscriptions/${id}`, { ...cur, downgradeOperationId: 'op_newer_winner', downgradeInProgress: true });
        return { id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, has_scheduled_changes: true };
      };
      try {
        const rSuperseded = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rSuperseded.status, 409);
        assert.equal(rSuperseded.json.code, 'OPERATION_SUPERSEDED');
        assert.equal(db._store.get('subscriptions/sub_6b_fence').downgradeOperationId, 'op_newer_winner');
        assert.equal(db._store.get('subscriptions/sub_6b_fence').downgradeInProgress, true);
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 19C: Provider cancel failure preserves paid entitlements & releases own lock
      await db.collection('subscriptions').doc('sub_6b_fence').set({
        subscriptionId: 'sub_6b_fence',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async () => { throw new Error('Razorpay 504 Gateway Timeout'); };
      try {
        const rCancelFail = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rCancelFail.status, 502);
        assert.equal(rCancelFail.json.code, 'RAZORPAY_CANCEL_FAILED');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('subscriptions/sub_6b_fence').downgradeInProgress, false);
        assert.notEqual(db._store.get('subscriptions/sub_6b_fence').cancelAtCycleEndRequested, true);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 19D: Ambiguous timeout where provider actually transitioned to cancelled -> re-fetch reconciles cleanly
      let fetchCalls = 0;
      mockSubFetchOverride = async (id) => {
        fetchCalls += 1;
        return {
          id,
          status: fetchCalls === 1 ? 'active' : 'cancelled',
          plan_id: 'plan_team_monthly_test',
          current_end: futureEndSec,
          notes: { organizationId: 'org_1' },
        };
      };
      mockSubCancelOverride = async () => { throw new Error('ETIMEDOUT'); };
      try {
        const rAmbiguousReconciled = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rAmbiguousReconciled.status, 200);
        assert.equal(db._store.get('subscriptions/sub_6b_fence').cancelAtCycleEndRequested, true);
        assert.equal(db._store.get('organizations/org_1').billingStatus, 'cancel_scheduled');
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 19E: Phase 3 Firestore failure after provider cancel, followed by recoverable retry
      await db.collection('organizations').doc('org_1').update({ plan: 'team', subscriptionId: 'sub_6b_p3', billingStatus: 'active', pendingDowngrade: null });
      await db.collection('subscriptions').doc('sub_6b_p3').set({
        subscriptionId: 'sub_6b_p3',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      let txCount = 0;
      db.onBeforeRunTransaction = async () => {
        txCount += 1;
        // Tx 1 = Phase 1 lock; Tx 2 = Phase 3 finalization (simulate failure); Tx 3 = releaseLockIfOwned or retry
        if (txCount === 2) throw new Error('Simulated Firestore Phase 3 outage');
      };
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, has_scheduled_changes: true });
      try {
        const rP3Fail = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rP3Fail.status, 500);
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        db.onBeforeRunTransaction = null;
      }
      // Retry after Phase 3 outage (simulating stale lock > 60s from crashed Phase 3)
      const stuckSub = db._store.get('subscriptions/sub_6b_p3');
      db._store.set('subscriptions/sub_6b_p3', { ...stuckSub, downgradeRequestedAtMs: Date.now() - 90_000 });
      mockSubFetchOverride = async (id) => ({ id, status: 'cancelled', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      try {
        resetMockRazorpayFetchCalls();
        const rRetry = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rRetry.status, 200);
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 0, 'Terminal provider state on retry must not re-cancel');
        assert.equal(db._store.get('organizations/org_1').billingStatus, 'cancel_scheduled');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }
    });

    await check('20. Batch 6B: Invalid paid-through timestamp fails closed; terminal states preserve paid plan for Batch 6C', async () => {
      // Missing/invalid current_end fails closed
      await db.collection('organizations').doc('org_1').update({ plan: 'team', subscriptionId: 'sub_6b_notime', billingStatus: 'active', pendingDowngrade: null });
      await db.collection('subscriptions').doc('sub_6b_notime').set({
        subscriptionId: 'sub_6b_notime',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: null, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: null, has_scheduled_changes: true });
      try {
        const rNoTime = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rNoTime.status, 400);
        assert.equal(rNoTime.json.code, 'MISSING_CURRENT_PERIOD_END');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').billingStatus, 'active');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // Already-terminal provider subscription (cancelled) with past current_end remains pending (alreadyDueForReconciliation) for Batch 6C
      const pastEndSec = Math.floor(Date.now() / 1000) - 3600;
      await db.collection('organizations').doc('org_1').update({ plan: 'pro', subscriptionId: 'sub_6b_due', billingStatus: 'active', pendingDowngrade: null });
      await db.collection('subscriptions').doc('sub_6b_due').set({
        subscriptionId: 'sub_6b_due',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'pro',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      mockSubFetchOverride = async (id) => ({ id, status: 'cancelled', plan_id: 'plan_team_monthly_test', current_end: pastEndSec, notes: { organizationId: 'org_1' } });
      try {
        resetMockRazorpayFetchCalls();
        const rDue = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rDue.status, 200);
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 0);
        const orgDue = db._store.get('organizations/org_1');
        assert.equal(orgDue.plan, 'pro', 'Batch 6B must not independently finalize terminal org to free');
        assert.equal(orgDue.billingStatus, 'cancel_scheduled');
        assert.equal(orgDue.pendingDowngrade.alreadyDueForReconciliation, true);
        assert.equal(orgDue.pendingDowngrade.effectiveAt, new Date(pastEndSec * 1000).toISOString());
      } finally {
        mockSubFetchOverride = null;
      }
    });

    await check('21. Batch 6B Corrective Pass: Halted status, strict pending reconciliation, provider identity, & cancellation response validation', async () => {
      const futureEndSec = Math.floor(Date.now() / 1000) + 14 * 24 * 60 * 60;
      const futureIso = new Date(futureEndSec * 1000).toISOString();
      const userBefore = structuredClone(db._store.get('users/uid_admin'));

      // 21A: halted does not prove cancellation (initial downgrade)
      await db.collection('organizations').doc('org_1').update({
        plan: 'team',
        subscriptionId: 'sub_6b_corr',
        billingStatus: 'active',
        pendingDowngrade: null,
        billingSettings: { seats: 25, minutesIncluded: 5000, thinkingRequestsIncluded: 1500, topUpBalance: 100, renewalDate: futureIso },
      });
      await db.collection('subscriptions').doc('sub_6b_corr').set({
        subscriptionId: 'sub_6b_corr',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        billingCycle: 'monthly',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      mockSubFetchOverride = async (id) => ({
        id,
        status: 'halted',
        plan_id: 'plan_team_monthly_test',
        current_end: futureEndSec,
        notes: { organizationId: 'org_1' },
      });
      try {
        resetMockRazorpayFetchCalls();
        const rHalted = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rHalted.status, 409);
        assert.equal(rHalted.json.code, 'SUBSCRIPTION_HALTED_REQUIRES_RECONCILIATION');
        assert.equal(mockRazorpayFetchCalls.subscriptionsCancel, 0);
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
        assert.equal(db._store.get('subscriptions/sub_6b_corr').downgradeInProgress, false);
      } finally {
        mockSubFetchOverride = null;
      }

      // 21B: Pending downgrade with mismatched subscriptionId, invalid effectiveAt, or inconsistent current_end fails closed
      const badPendingCases: Array<{ name: string; pending: any; code: string }> = [
        { name: 'mismatched_sub', pending: { targetPlanId: 'free', subscriptionId: 'sub_other', effectiveAt: futureIso }, code: 'INVALID_PENDING_DOWNGRADE' },
        { name: 'invalid_effective_at', pending: { targetPlanId: 'free', subscriptionId: 'sub_6b_corr', effectiveAt: 'not-a-date' }, code: 'INVALID_PENDING_DOWNGRADE' },
        { name: 'period_mismatch', pending: { targetPlanId: 'free', subscriptionId: 'sub_6b_corr', effectiveAt: new Date(Date.now() + 30 * 86400000).toISOString() }, code: 'PENDING_DOWNGRADE_PERIOD_MISMATCH' },
      ];
      mockSubFetchOverride = async (id) => ({
        id,
        status: 'cancelled',
        plan_id: 'plan_team_monthly_test',
        current_end: futureEndSec,
        notes: { organizationId: 'org_1' },
      });
      try {
        for (const tc of badPendingCases) {
          await db.collection('organizations').doc('org_1').update({
            billingStatus: 'cancel_scheduled',
            pendingDowngrade: tc.pending,
          });
          const rBadPend = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
          assert.equal(rBadPend.status, 409, `Pending case ${tc.name} expected 409, got ${rBadPend.status}`);
          assert.equal(rBadPend.json.code, tc.code);
          assert.equal(db._store.get('organizations/org_1').plan, 'team');
        }
      } finally {
        mockSubFetchOverride = null;
      }

      // 21C: Missing mandatory provider notes.organizationId and mismatched plan_id fail closed
      await db.collection('organizations').doc('org_1').update({ billingStatus: 'active', pendingDowngrade: null });
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: {} });
      try {
        const rNoNotes = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rNoNotes.status, 403);
        assert.equal(rNoNotes.json.code, 'FORBIDDEN');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
      } finally {
        mockSubFetchOverride = null;
      }

      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_wrong_999', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      try {
        const rBadPlan = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rBadPlan.status, 400);
        assert.equal(rBadPlan.json.code, 'PROVIDER_PLAN_MISMATCH');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
      } finally {
        mockSubFetchOverride = null;
      }

      // 21D: Cancellation response with mismatched id is rejected; missing id or unconfirmed response triggers refetch
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async () => ({ id: 'sub_wrong_999', status: 'active', has_scheduled_changes: true });
      try {
        const rMismatchId = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rMismatchId.status, 502);
        assert.equal(rMismatchId.json.code, 'RAZORPAY_CANCEL_MISMATCH');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // Missing id on cancel response without confirmation on refetch fails closed and preserves paid entitlements
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async () => ({ status: 'active' }); // missing id & no scheduled-change evidence
      try {
        resetMockRazorpayFetchCalls();
        const rMissingIdNoConfirm = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rMissingIdNoConfirm.status, 502);
        assert.equal(rMissingIdNoConfirm.json.code, 'RAZORPAY_CANCEL_FAILED');
        assert.equal(mockRazorpayFetchCalls.subscriptions, 2, 'Must refetch after ambiguous cancel response');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // Ambiguous cancel response followed by documented cancellation-specific confirmation on refetch succeeds
      let fetchN = 0;
      mockSubFetchOverride = async (id) => {
        fetchN += 1;
        return {
          id,
          status: fetchN >= 2 ? 'cancelled' : 'active',
          plan_id: 'plan_team_monthly_test',
          current_end: futureEndSec,
          ended_at: fetchN >= 2 ? futureEndSec : null,
          notes: { organizationId: 'org_1' },
        };
      };
      mockSubCancelOverride = async () => ({ status: 'active' }); // missing id -> triggers refetch
      try {
        const rRefetchOk = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rRefetchOk.status, 200);
        assert.equal(db._store.get('organizations/org_1').billingStatus, 'cancel_scheduled');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade.effectiveAt, futureIso);

        // Existing valid pending downgrade remains idempotent
        const rValidIdemp = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rValidIdemp.status, 200);
        assert.equal(rValidIdemp.json.alreadyRequested, true);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      assert.deepEqual(db._store.get('users/uid_admin'), userBefore, 'Personal billing must remain unchanged');
    });

    await check('22. Batch 6B Final Integrity: Cancellation-specific evidence, local flag limits, refetch identity, & mandatory razorpayPlanId', async () => {
      const futureEndSec = Math.floor(Date.now() / 1000) + 18 * 24 * 60 * 60;
      const futureIso = new Date(futureEndSec * 1000).toISOString();
      const userBefore = structuredClone(db._store.get('users/uid_admin'));

      // 22A: Missing durable razorpayPlanId fails closed before provider calls
      await db.collection('organizations').doc('org_1').update({
        plan: 'team',
        subscriptionId: 'sub_6b_no_rzp_plan',
        billingStatus: 'active',
        pendingDowngrade: null,
        billingSettings: { seats: 25, minutesIncluded: 5000, thinkingRequestsIncluded: 1500, topUpBalance: 100, renewalDate: futureIso },
      });
      await db.collection('subscriptions').doc('sub_6b_no_rzp_plan').set({
        subscriptionId: 'sub_6b_no_rzp_plan',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        status: 'active',
      });
      resetMockRazorpayFetchCalls();
      const rMissingRzpPlan = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
      assert.equal(rMissingRzpPlan.status, 400);
      assert.equal(rMissingRzpPlan.json.code, 'INVALID_SUBSCRIPTION_METADATA');
      assert.equal(mockRazorpayFetchCalls.subscriptions, 0);
      assert.equal(db._store.get('organizations/org_1').plan, 'team');

      // Setup valid org/sub with local pendingDowngrade & cancelAtCycleEndRequested=true
      await db.collection('organizations').doc('org_1').update({
        plan: 'team',
        subscriptionId: 'sub_6b_final',
        billingStatus: 'cancel_scheduled',
        pendingDowngrade: { targetPlanId: 'free', effectiveAt: futureIso, subscriptionId: 'sub_6b_final' },
      });
      await db.collection('subscriptions').doc('sub_6b_final').set({
        subscriptionId: 'sub_6b_final',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        cancelAtCycleEndRequested: true,
        currentPeriodEnd: futureIso,
        status: 'active',
      });

      // 22B: Generic has_scheduled_changes=true with active status & no cancellation evidence must NOT prove cancellation
      mockSubFetchOverride = async (id) => ({
        id,
        status: 'active',
        plan_id: 'plan_team_monthly_test',
        current_end: futureEndSec,
        has_scheduled_changes: true,
        change_scheduled_at: futureEndSec,
        notes: { organizationId: 'org_1' },
      });
      try {
        const rGenericSched = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rGenericSched.status, 409);
        assert.equal(rGenericSched.json.code, 'PENDING_DOWNGRADE_EXISTS');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
      } finally {
        mockSubFetchOverride = null;
      }

      // 22C: Local cancelAtCycleEndRequested=true with active or authenticated & no cancellation evidence must NOT return alreadyRequested
      for (const st of ['active', 'authenticated']) {
        mockSubFetchOverride = async (id) => ({
          id,
          status: st,
          plan_id: 'plan_team_monthly_test',
          current_end: futureEndSec,
          notes: { organizationId: 'org_1' },
        });
        try {
          const rNoEvidence = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
          assert.equal(rNoEvidence.status, 409, `Local flag with ${st} and no evidence must return 409`);
          assert.equal(rNoEvidence.json.code, 'PENDING_DOWNGRADE_EXISTS');
          assert.equal(db._store.get('organizations/org_1').plan, 'team');
        } finally {
          mockSubFetchOverride = null;
        }
      }

      // 22D: Local flag=true with halted provider state remains reconciliation-required (409)
      mockSubFetchOverride = async (id) => ({
        id,
        status: 'halted',
        plan_id: 'plan_team_monthly_test',
        current_end: futureEndSec,
        notes: { organizationId: 'org_1' },
      });
      try {
        const rHaltedPending = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rHaltedPending.status, 409);
        assert.equal(rHaltedPending.json.code, 'SUBSCRIPTION_HALTED_REQUIRES_RECONCILIATION');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
      } finally {
        mockSubFetchOverride = null;
      }

      // 22E: Local flag=true with cancelled provider state & valid period end reconciles idempotently
      mockSubFetchOverride = async (id) => ({
        id,
        status: 'cancelled',
        plan_id: 'plan_team_monthly_test',
        current_end: futureEndSec,
        ended_at: futureEndSec,
        notes: { organizationId: 'org_1' },
      });
      try {
        const rDocCancelled = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rDocCancelled.status, 200);
        assert.equal(rDocCancelled.json.alreadyRequested, true);
      } finally {
        mockSubFetchOverride = null;
      }

      // 22F: Refetched provider plan mismatch fails closed after ambiguous cancel response
      await db.collection('organizations').doc('org_1').update({ billingStatus: 'active', pendingDowngrade: null });
      await db.collection('subscriptions').doc('sub_6b_final').set({
        subscriptionId: 'sub_6b_final',
        userId: 'uid_admin',
        billingOwnerType: 'organization',
        organizationId: 'org_1',
        planId: 'team',
        razorpayPlanId: 'plan_team_monthly_test',
        status: 'active',
      });
      let nPlan = 0;
      mockSubFetchOverride = async (id) => {
        nPlan += 1;
        return {
          id,
          status: nPlan >= 2 ? 'cancelled' : 'active',
          plan_id: nPlan >= 2 ? 'plan_wrong_refetch' : 'plan_team_monthly_test',
          current_end: futureEndSec,
          notes: { organizationId: 'org_1' },
        };
      };
      mockSubCancelOverride = async () => ({ status: 'active' }); // ambiguous -> triggers refetch
      try {
        const rRefetchPlanBad = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rRefetchPlanBad.status, 400);
        assert.equal(rRefetchPlanBad.json.code, 'PROVIDER_PLAN_MISMATCH');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 22G: Refetched provider organization mismatch fails closed after ambiguous cancel response
      let nOrg = 0;
      mockSubFetchOverride = async (id) => {
        nOrg += 1;
        return {
          id,
          status: nOrg >= 2 ? 'cancelled' : 'active',
          plan_id: 'plan_team_monthly_test',
          current_end: futureEndSec,
          notes: { organizationId: nOrg >= 2 ? 'org_other' : 'org_1' },
        };
      };
      mockSubCancelOverride = async () => ({ status: 'active' });
      try {
        const rRefetchOrgBad = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rRefetchOrgBad.status, 403);
        assert.equal(rRefetchOrgBad.json.code, 'FORBIDDEN');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      assert.deepEqual(db._store.get('users/uid_admin'), userBefore, 'Personal billing must remain unchanged');
    });

    await check('23. Batch 6B Final Pass 2: Phase 3 metadata revalidation & atomic/idempotent audit commit consistency', async () => {
      const futureEndSec = Math.floor(Date.now() / 1000) + 21 * 24 * 60 * 60;
      const countAuditLogs = (orgId: string) =>
        Array.from(db._store.keys()).filter((k) => String(k).startsWith(`organizations/${orgId}/auditLogs/`)).length;

      const setupBase = async (subId: string) => {
        await db.collection('organizations').doc('org_1').update({
          plan: 'team',
          subscriptionId: subId,
          billingStatus: 'active',
          pendingDowngrade: null,
          billingSettings: { seats: 25, minutesIncluded: 5000, thinkingRequestsIncluded: 1500, topUpBalance: 100, renewalDate: new Date().toISOString() },
        });
        await db.collection('subscriptions').doc(subId).set({
          subscriptionId: subId,
          userId: 'uid_admin',
          billingOwnerType: 'organization',
          organizationId: 'org_1',
          planId: 'team',
          razorpayPlanId: 'plan_team_monthly_test',
          status: 'active',
        });
      };

      // 23A: razorpayPlanId mutates between Phase 1 and Phase 3 -> 409 SUBSCRIPTION_METADATA_CHANGED
      await setupBase('sub_6b_p3_rzpplan');
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => {
        const cur = db._store.get(`subscriptions/${id}`);
        db._store.set(`subscriptions/${id}`, { ...cur, razorpayPlanId: 'plan_mutated_999' });
        return { id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec };
      };
      try {
        const auditBefore = countAuditLogs('org_1');
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(r.status, 409);
        assert.equal(r.json.code, 'SUBSCRIPTION_METADATA_CHANGED');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
        assert.equal(db._store.get('subscriptions/sub_6b_p3_rzpplan').downgradeInProgress, false);
        assert.equal(countAuditLogs('org_1'), auditBefore);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 23B: durable planId mutates between Phase 1 and Phase 3 -> 409 SUBSCRIPTION_METADATA_CHANGED
      await setupBase('sub_6b_p3_planid');
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => {
        const cur = db._store.get(`subscriptions/${id}`);
        db._store.set(`subscriptions/${id}`, { ...cur, planId: 'pro' });
        return { id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec };
      };
      try {
        const auditBefore = countAuditLogs('org_1');
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(r.status, 409);
        assert.equal(r.json.code, 'SUBSCRIPTION_METADATA_CHANGED');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
        assert.equal(db._store.get('subscriptions/sub_6b_p3_planid').downgradeInProgress, false);
        assert.equal(countAuditLogs('org_1'), auditBefore);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 23C: organization subscriptionId mutates between Phase 1 and Phase 3 -> 403 FORBIDDEN
      await setupBase('sub_6b_p3_orgsub');
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => {
        const orgCur = db._store.get('organizations/org_1');
        db._store.set('organizations/org_1', { ...orgCur, subscriptionId: 'sub_other_org_999' });
        return { id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec };
      };
      try {
        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(r.status, 403);
        assert.equal(r.json.code, 'FORBIDDEN');
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
      } finally {
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 23D: Audit persistence failure rolls back Phase 3 billing transaction and returns 500
      await setupBase('sub_6b_p3_auditfail');
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec });
      db.onTransactionSet = (docPath: string) => {
        if (docPath.includes('/auditLogs/')) {
          throw new Error('Simulated audit log write failure');
        }
      };
      try {
        const auditBefore = countAuditLogs('org_1');
        const rAuditFail = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rAuditFail.status, 500);
        assert.equal(db._store.get('organizations/org_1').plan, 'team');
        assert.equal(db._store.get('organizations/org_1').billingStatus, 'active');
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
        assert.equal(countAuditLogs('org_1'), auditBefore);
      } finally {
        db.onTransactionSet = null;
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }

      // 23E: Successful downgrade + Phase 3 transaction retry writes exactly ONE deterministic audit event
      await setupBase('sub_6b_p3_auditok');
      mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec, notes: { organizationId: 'org_1' } });
      mockSubCancelOverride = async (id) => {
        db.retryNextTransactionOnce = true; // Force Phase 3 transaction to execute twice
        return { id, status: 'active', plan_id: 'plan_team_monthly_test', current_end: futureEndSec };
      };
      try {
        const auditBefore = countAuditLogs('org_1');
        const rOk = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(rOk.status, 200);
        assert.equal(countAuditLogs('org_1'), auditBefore + 1, 'Transaction retry must produce exactly 1 audit document');
        const opId = db._store.get('subscriptions/sub_6b_p3_auditok').downgradeOperationId;
        const auditDoc = db._store.get(`organizations/org_1/auditLogs/audit_downgrade_${opId}`);
        assert.ok(auditDoc, 'Deterministic audit document must exist');
        assert.equal(auditDoc.action, 'SUBSCRIPTION_CHANGED');
        assert.equal(auditDoc.metadata.operationId, opId);
        assert.equal(auditDoc.metadata.subscriptionId, 'sub_6b_p3_auditok');
      } finally {
        db.retryNextTransactionOnce = false;
        mockSubFetchOverride = null;
        mockSubCancelOverride = null;
      }
    });

    await check('24. Batch 6B Final Pass 3: Phase 1 durable planId validation & org/subscription plan consistency', async () => {
      const futureEndSec = Math.floor(Date.now() / 1000) + 25 * 24 * 60 * 60;
      const countAuditLogs = (orgId: string) =>
        Array.from(db._store.keys()).filter((k) => String(k).startsWith(`organizations/${orgId}/auditLogs/`)).length;

      const badPlanCases: Array<{ name: string; orgPlan: string; subPlanId: any; expectedStatus: number; expectedCode: string }> = [
        { name: 'missing_plan_id', orgPlan: 'team', subPlanId: undefined, expectedStatus: 400, expectedCode: 'INVALID_SUBSCRIPTION_METADATA' },
        { name: 'empty_plan_id', orgPlan: 'team', subPlanId: '', expectedStatus: 400, expectedCode: 'INVALID_SUBSCRIPTION_METADATA' },
        { name: 'unsupported_enterprise', orgPlan: 'team', subPlanId: 'enterprise', expectedStatus: 400, expectedCode: 'INVALID_SUBSCRIPTION_METADATA' },
        { name: 'unsupported_free', orgPlan: 'team', subPlanId: 'free', expectedStatus: 400, expectedCode: 'INVALID_SUBSCRIPTION_METADATA' },
        { name: 'unsupported_unknown', orgPlan: 'pro', subPlanId: 'starter_plus', expectedStatus: 400, expectedCode: 'INVALID_SUBSCRIPTION_METADATA' },
        { name: 'mismatch_team_org_pro_sub', orgPlan: 'team', subPlanId: 'pro', expectedStatus: 409, expectedCode: 'SUBSCRIPTION_PLAN_MISMATCH' },
        { name: 'mismatch_pro_org_team_sub', orgPlan: 'pro', subPlanId: 'team', expectedStatus: 409, expectedCode: 'SUBSCRIPTION_PLAN_MISMATCH' },
      ];

      for (const tc of badPlanCases) {
        const subId = `sub_6b_p1_${tc.name}`;
        await db.collection('organizations').doc('org_1').update({
          plan: tc.orgPlan,
          subscriptionId: subId,
          billingStatus: 'active',
          pendingDowngrade: null,
          billingSettings: { seats: 25, minutesIncluded: 5000, thinkingRequestsIncluded: 1500, topUpBalance: 100, renewalDate: new Date().toISOString() },
        });
        const subDoc: Record<string, any> = {
          subscriptionId: subId,
          userId: 'uid_admin',
          billingOwnerType: 'organization',
          organizationId: 'org_1',
          razorpayPlanId: 'plan_team_monthly_test',
          status: 'active',
        };
        if (tc.subPlanId !== undefined) subDoc.planId = tc.subPlanId;
        await db.collection('subscriptions').doc(subId).set(subDoc);

        const orgBefore = structuredClone(db._store.get('organizations/org_1'));
        const auditBefore = countAuditLogs('org_1');
        resetMockRazorpayFetchCalls();

        const r = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
        assert.equal(r.status, tc.expectedStatus, `Case ${tc.name} expected ${tc.expectedStatus}, got ${r.status}`);
        assert.equal(r.json.code, tc.expectedCode);
        assert.deepEqual(mockRazorpayFetchCalls, { subscriptions: 0, payments: 0, orders: 0, subscriptionsCancel: 0 }, `Case ${tc.name} must not call Razorpay`);
        assert.equal(db._store.get('organizations/org_1').pendingDowngrade, null);
        assert.deepEqual(db._store.get('organizations/org_1'), orgBefore);
        assert.deepEqual(db._store.get(`subscriptions/${subId}`), subDoc);
        assert.equal(countAuditLogs('org_1'), auditBefore);
      }

      // Valid team/team and pro/pro combinations succeed
      for (const pair of [
        { plan: 'team', rzpPlanId: 'plan_team_monthly_test', subId: 'sub_6b_ok_team' },
        { plan: 'pro', rzpPlanId: 'plan_pro_monthly_test', subId: 'sub_6b_ok_pro' },
      ]) {
        await db.collection('organizations').doc('org_1').update({
          plan: pair.plan,
          subscriptionId: pair.subId,
          billingStatus: 'active',
          pendingDowngrade: null,
        });
        await db.collection('subscriptions').doc(pair.subId).set({
          subscriptionId: pair.subId,
          userId: 'uid_admin',
          billingOwnerType: 'organization',
          organizationId: 'org_1',
          planId: pair.plan,
          razorpayPlanId: pair.rzpPlanId,
          status: 'active',
        });
        mockSubFetchOverride = async (id) => ({ id, status: 'active', plan_id: pair.rzpPlanId, current_end: futureEndSec, notes: { organizationId: 'org_1' } });
        mockSubCancelOverride = async (id) => ({ id, status: 'active', plan_id: pair.rzpPlanId, current_end: futureEndSec });
        try {
          const rOk = await reqJson(baseUrl, 'POST', '/api/organizations/org_1/billing/downgrade', 'tok_admin', { targetPlanId: 'free' });
          assert.equal(rOk.status, 200, `Valid ${pair.plan}/${pair.plan} expected 200, got ${rOk.status}`);
          assert.equal(db._store.get('organizations/org_1').billingStatus, 'cancel_scheduled');
          assert.equal(db._store.get('organizations/org_1').plan, pair.plan);
        } finally {
          mockSubFetchOverride = null;
          mockSubCancelOverride = null;
        }
      }
    });
  } finally {
    setApiKeyAuthDb(null);
    server.close();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
