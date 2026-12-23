process.env.ECHONOTE_SKIP_AUTO_START = 'true';
process.env.NODE_ENV = 'test';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

const { registerUserProfileBootstrapRoute } = await import('../server');

function createInMemoryUsersDb(options?: { failNextTransaction?: boolean }) {
  const users = new Map<string, Record<string, any>>();
  let failNext = options?.failNextTransaction ?? false;
  let writeCount = 0;

  const makeDocRef = (id: string) => ({
    id,
    path: `users/${id}`,
  });

  return {
    users,
    getWriteCount: () => writeCount,
    setFailNextTransaction: (v: boolean) => {
      failNext = v;
    },
    collection(name: string) {
      assert.equal(name, 'users', 'Only users collection should be accessed');
      return {
        doc: (id: string) => makeDocRef(id),
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      if (failNext) {
        failNext = false;
        throw new Error('Simulated transient Firestore transaction failure (ABORTED)');
      }
      const stagedWrites = new Map<string, Record<string, any>>();
      const tx = {
        async get(docRef: { id: string }) {
          const data = users.get(docRef.id);
          return {
            exists: data !== undefined,
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set(docRef: { id: string }, data: Record<string, any>, opts?: { merge?: boolean }) {
          if (opts?.merge) {
            const prev = users.get(docRef.id) ?? {};
            stagedWrites.set(docRef.id, structuredClone({ ...prev, ...data }));
          } else {
            stagedWrites.set(docRef.id, structuredClone(data));
          }
        },
      };
      const res = await fn(tx);
      for (const [id, val] of stagedWrites.entries()) {
        users.set(id, val);
        writeCount++;
      }
      return res;
    },
  };
}

async function withBootstrapServer(
  db: any,
  resolveUser: (req: express.Request) => Record<string, any> | null,
  fn: (baseUrl: string) => Promise<void>
) {
  const app = express();
  app.use(express.json());
  const requireAuth: express.RequestHandler = (req: any, res, next) => {
    const u = resolveUser(req);
    if (!u) {
      res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHENTICATED' });
      return;
    }
    req.user = u;
    next();
  };
  registerUserProfileBootstrapRoute({ app, requireAuth, db, logger: () => {} });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = server.address() as { port: number };
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('POST /api/auth/bootstrap-profile', () => {
  it('1. missing profile with valid email creates defaults (201)', async () => {
    const db = createInMemoryUsersDb();
    await withBootstrapServer(
      db,
      () => ({ uid: 'u_new_1', email: 'Alice@Example.com', name: 'Alice' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: 'enterprise', role: 'admin', organizationId: 'org_evil' }),
        });
        assert.equal(resp.status, 201);
        const body = (await resp.json()) as any;
        assert.equal(body.success, true);
        assert.equal(body.status, 'ready');
        assert.equal(body.action, 'created');
        assert.equal(body.profile.uid, 'u_new_1');
        assert.equal(body.profile.email, 'alice@example.com');
        assert.equal(body.profile.displayName, 'Alice');
        assert.equal(body.profile.plan, 'free');
        assert.equal(body.profile.role, 'user');

        const stored = db.users.get('u_new_1')!;
        assert.equal(stored.plan, 'free');
        assert.equal(stored.role, 'user');
        assert.equal(stored.monthlyMinuteLimit, 60);
        assert.equal(stored.monthlyMinutesUsed, 0);
        assert.equal(stored.transcriptionReservedMinutes, 0);
        assert.equal(stored.minuteTopupBalance, 0);
        assert.equal(stored.organizationId, undefined);
        assert.ok(!Number.isNaN(Date.parse(stored.createdAt)));
      }
    );
  });

  it('2. missing profile without email creates a profile without a synthetic email', async () => {
    const db = createInMemoryUsersDb();
    await withBootstrapServer(
      db,
      () => ({ uid: 'u_no_email' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 201);
        const body = (await resp.json()) as any;
        assert.equal(body.action, 'created');
        assert.equal('email' in body.profile, false);
        const stored = db.users.get('u_no_email')!;
        assert.equal('email' in stored, false);
        assert.equal(stored.plan, 'free');
      }
    );
  });

  it('3. API-key identity is rejected with 403 API_KEY_NOT_ALLOWED', async () => {
    const db = createInMemoryUsersDb();
    await withBootstrapServer(
      db,
      () => ({ uid: 'api_key:k1', isApiKey: true, orgId: 'org_1' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 403);
        const body = (await resp.json()) as any;
        assert.equal(body.code, 'API_KEY_NOT_ALLOWED');
        assert.equal(db.users.size, 0);
      }
    );
  });

  it('4-6. existing paid profile, organization membership, quota usage, and reservations are preserved with zero writes', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_paid', {
      uid: 'u_paid',
      email: 'paid@example.com',
      displayName: 'Paid User',
      name: 'Paid User',
      plan: 'pro',
      role: 'user',
      organizationId: 'org_123',
      subscriptionId: 'sub_abc',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 42,
      transcriptionReservedMinutes: 5,
      minuteTopupBalance: 100,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_paid', email: 'paid@example.com' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as any;
        assert.equal(body.action, 'existing');
        assert.equal(body.profile.plan, 'pro');
        assert.equal(db.getWriteCount(), 0);

        const stored = db.users.get('u_paid')!;
        assert.equal(stored.organizationId, 'org_123');
        assert.equal(stored.subscriptionId, 'sub_abc');
        assert.equal(stored.monthlyMinuteLimit, 1200);
        assert.equal(stored.monthlyMinutesUsed, 42);
        assert.equal(stored.transcriptionReservedMinutes, 5);
        assert.equal(stored.minuteTopupBalance, 100);
      }
    );
  });

  it('7. safely repairable profile receives only approved missing fields without overwriting plan/quota', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_partial', {
      plan: 'team',
      subscriptionId: 'sub_team_1',
      monthlyMinuteLimit: 5000,
      monthlyMinutesUsed: 10,
    });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_partial', email: 'team@example.com', name: 'Team Member' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as any;
        assert.equal(body.action, 'backfilled');
        assert.equal(body.profile.uid, 'u_partial');
        assert.equal(body.profile.email, 'team@example.com');
        assert.equal(body.profile.plan, 'team');

        const stored = db.users.get('u_partial')!;
        assert.equal(stored.uid, 'u_partial');
        assert.equal(stored.email, 'team@example.com');
        assert.equal(stored.displayName, 'Team Member');
        assert.equal('createdAt' in stored, false, 'createdAt must not be fabricated from request time');
        assert.equal(stored.plan, 'team');
        assert.equal(stored.subscriptionId, 'sub_team_1');
        assert.equal(stored.monthlyMinuteLimit, 5000);
        assert.equal(stored.monthlyMinutesUsed, 10);
      }
    );
  });

  it('7b. explicit uid: null returns 409 PROFILE_INCONSISTENT with zero writes', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_null_uid', {
      uid: null,
      email: 'null-uid@example.com',
      plan: 'free',
    });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_null_uid', email: 'null-uid@example.com' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 409);
        const body = (await resp.json()) as any;
        assert.equal(body.code, 'PROFILE_INCONSISTENT');
        assert.equal(body.status, undefined);
        assert.equal(db.getWriteCount(), 0);
        assert.equal(db.users.get('u_null_uid')?.uid, null);
      }
    );
  });

  it('8. explicit null fields are not silently overwritten', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_nulls', {
      uid: 'u_nulls',
      email: null,
      displayName: null,
      name: '',
      plan: 'free',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_nulls', email: 'should-not-overwrite@example.com', name: 'Should Not Overwrite' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as any;
        assert.equal(body.action, 'existing');
        assert.equal(db.getWriteCount(), 0);

        const stored = db.users.get('u_nulls')!;
        assert.equal(stored.email, null);
        assert.equal(stored.displayName, null);
        assert.equal(stored.name, '');
      }
    );
  });

  it('9. missing plan returns 409 PROFILE_REQUIRES_ADMIN_REPAIR', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_no_plan', { uid: 'u_no_plan', email: 'x@example.com' });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_no_plan', email: 'x@example.com' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 409);
        const body = (await resp.json()) as any;
        assert.equal(body.code, 'PROFILE_REQUIRES_ADMIN_REPAIR');
      }
    );
  });

  it('10. UID mismatch returns 409 PROFILE_INCONSISTENT', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_real', { uid: 'u_other', plan: 'free' });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_real' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 409);
        const body = (await resp.json()) as any;
        assert.equal(body.code, 'PROFILE_INCONSISTENT');
      }
    );
  });

  it('11. invalid plan returns 409 PROFILE_INCONSISTENT', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_bad_plan', { uid: 'u_bad_plan', plan: 'super_vip' });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_bad_plan' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 409);
        const body = (await resp.json()) as any;
        assert.equal(body.code, 'PROFILE_INCONSISTENT');
      }
    );
  });

  it('12-13. closed and disabled accounts are rejected with 403', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_closed', { uid: 'u_closed', plan: 'free', accountStatus: 'closed' });
    db.users.set('u_disabled', { uid: 'u_disabled', plan: 'free', disabled: true });

    await withBootstrapServer(
      db,
      (req) => ({ uid: String(req.headers['x-test-uid']) }),
      async (base) => {
        const r1 = await fetch(`${base}/api/auth/bootstrap-profile`, {
          method: 'POST',
          headers: { 'x-test-uid': 'u_closed' },
        });
        assert.equal(r1.status, 403);
        assert.equal(((await r1.json()) as any).code, 'ACCOUNT_CLOSED');

        const r2 = await fetch(`${base}/api/auth/bootstrap-profile`, {
          method: 'POST',
          headers: { 'x-test-uid': 'u_disabled' },
        });
        assert.equal(r2.status, 403);
        assert.equal(((await r2.json()) as any).code, 'ACCOUNT_DISABLED');
      }
    );
  });

  it('14. concurrent-request behavior under the in-memory adapter (real Firestore contention unverified)', async () => {
    const db = createInMemoryUsersDb();
    await withBootstrapServer(
      db,
      () => ({ uid: 'u_conc', email: 'conc@example.com' }),
      async (base) => {
        const [r1, r2] = await Promise.all([
          fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' }),
          fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' }),
        ]);
        const b1 = (await r1.json()) as any;
        const b2 = (await r2.json()) as any;
        assert.equal(b1.status, 'ready');
        assert.equal(b2.status, 'ready');
        assert.equal(db.users.size, 1);
        const finalRecord = db.users.get('u_conc')!;
        assert.equal(finalRecord.uid, 'u_conc');
        assert.equal(finalRecord.email, 'conc@example.com');
        assert.equal(finalRecord.plan, 'free');
      }
    );
  });

  it('15. response omits privileged fields (claims, MFA, billing, org, reservations)', async () => {
    const db = createInMemoryUsersDb();
    db.users.set('u_priv', {
      uid: 'u_priv',
      email: 'priv@example.com',
      plan: 'enterprise',
      role: 'user',
      claims: { orgId: 'org_1' },
      mfaEnabled: true,
      mfaEnrolledAt: '2026-01-01T00:00:00.000Z',
      customerId: 'cus_secret',
      subscriptionId: 'sub_secret',
      organizationId: 'org_1',
      transcriptionReservedMinutes: 15,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await withBootstrapServer(
      db,
      () => ({ uid: 'u_priv', email: 'priv@example.com' }),
      async (base) => {
        const resp = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as any;
        const forbidden = [
          'claims',
          'mfaEnabled',
          'mfaEnrolledAt',
          'customerId',
          'subscriptionId',
          'organizationId',
          'transcriptionReservedMinutes',
        ];
        for (const k of forbidden) {
          assert.equal(k in body.profile, false, `Response must omit ${k}`);
        }
      }
    );
  });

  it('16. transient transaction failure returns retryable 503 error', async () => {
    const db = createInMemoryUsersDb({ failNextTransaction: true });
    await withBootstrapServer(
      db,
      () => ({ uid: 'u_err', email: 'err@example.com' }),
      async (base) => {
        const r1 = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(r1.status, 503);
        const b1 = (await r1.json()) as any;
        assert.equal(b1.code, 'PROFILE_BOOTSTRAP_UNAVAILABLE');
        assert.equal(b1.retryable, true);

        // Retry succeeds cleanly
        const r2 = await fetch(`${base}/api/auth/bootstrap-profile`, { method: 'POST' });
        assert.equal(r2.status, 201);
      }
    );
  });
});
