/**
 * tests/test_ws4_firebase_hydration.tsx
 *
 * Workstream 4 Regression Tests: Firebase Authentication Hydration & Guest Session
 * - Successful hydration
 * - Failed usage-reset write (preserves existing profile, reaches isAuthReady=true)
 * - Failed plan-expiry write (preserves existing profile, reaches isAuthReady=true)
 * - Offline Firestore (reaches isAuthReady=true without infinite loading)
 * - Logout while hydration is pending (no stale profile restoration)
 * - Account switch while hydration is pending (no cross-account leakage)
 * - Guest refresh behaviour consistency
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost:3000/app',
  pretendToBeVisual: true,
});

function defineGlobal(key: string, value: any) {
  try {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    });
  } catch {
    (globalThis as any)[key] = value;
  }
}

defineGlobal('window', dom.window);
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal('sessionStorage', dom.window.sessionStorage);

const React = req('react');
const { render, act, cleanup } = req('@testing-library/react');
const Module = req('module');

// Controllable Firebase mock state
type AuthCallback = (user: any) => void | Promise<void>;
type SnapshotNext = (snap: { exists: () => boolean; data: () => any }) => void | Promise<void>;
type SnapshotErr = (err: any) => void;

let authCallback: AuthCallback | null = null;
let snapshotNext: SnapshotNext | null = null;
let snapshotErr: SnapshotErr | null = null;
let getDocImpl: (ref: any) => Promise<any> = async () => ({ exists: () => false, data: () => null });
let setDocImpl: (ref: any, data: any) => Promise<void> = async () => {};
let updateDocImpl: (ref: any, data: any) => Promise<void> = async () => {};
let bootstrapFetchImpl: (url: string) => Promise<Response> = async () =>
  new Response(
    JSON.stringify({ success: true, status: 'ready', action: 'existing', profile: { uid: mockAuth.currentUser?.uid || 'u', plan: 'free', role: 'user' } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
const mockAuth: any = { currentUser: null };

const originalLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === '../firebase' || request.endsWith('/firebase') || request.endsWith('\\firebase')) {
    return {
      auth: mockAuth,
      db: { __mockDb: true },
      doc: (_db: any, col: string, id: string) => ({ col, id }),
      onAuthStateChanged: (_auth: any, cb: AuthCallback) => {
        authCallback = cb;
        return () => {
          if (authCallback === cb) authCallback = null;
        };
      },
      getRedirectResult: async () => null,
      getDoc: (ref: any) => getDocImpl(ref),
      setDoc: (ref: any, data: any) => setDocImpl(ref, data),
      updateDoc: (ref: any, data: any) => updateDocImpl(ref, data),
      onSnapshot: (_ref: any, optsOrNext: any, nextOrErr?: any, maybeErr?: any) => {
        const onNext: SnapshotNext = typeof optsOrNext === 'function' ? optsOrNext : nextOrErr;
        const onError: SnapshotErr = typeof optsOrNext === 'function' ? nextOrErr : maybeErr;
        snapshotNext = onNext;
        snapshotErr = onError;
        return () => {
          if (snapshotNext === onNext) snapshotNext = null;
          if (snapshotErr === onError) snapshotErr = null;
        };
      },
    };
  }
  if (request === '../lib/apiClient' || request.endsWith('/lib/apiClient') || request.endsWith('\\lib/apiClient')) {
    const actual = originalLoad.apply(this, arguments);
    return {
      ...actual,
      apiFetch: async (url: string) => {
        if (typeof url === 'string' && url.includes('/api/auth/bootstrap-profile')) {
          return bootstrapFetchImpl(url);
        }
        return actual.apiFetch(url);
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

const { FirebaseProvider, useFirebase } = req('../components/FirebaseProvider.tsx');

let latestCtx: any = null;
function Probe() {
  latestCtx = useFirebase();
  return React.createElement('div', { 'data-testid': 'probe' }, String(latestCtx.isAuthReady));
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

function resetMocks() {
  cleanup();
  latestCtx = null;
  authCallback = null;
  snapshotNext = null;
  snapshotErr = null;
  mockAuth.currentUser = null;
  getDocImpl = async () => ({ exists: () => false, data: () => null });
  setDocImpl = async () => {};
  updateDocImpl = async () => {};
  bootstrapFetchImpl = async () =>
    new Response(
      JSON.stringify({ success: true, status: 'ready', action: 'existing', profile: { uid: mockAuth.currentUser?.uid || 'u', plan: 'free', role: 'user' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
}

function makeMockUser(uid: string, email: string) {
  return {
    uid,
    email,
    displayName: email.split('@')[0],
    getIdTokenResult: async () => ({ claims: {} }),
    getIdToken: async () => `token_${uid}`,
  };
}

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>) {
  resetMocks();
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
  }
}

async function main() {
  console.log('\n================================================================================');
  console.log('🔐 WORKSTREAM 4: FIREBASE AUTH HYDRATION & GUEST SESSION TESTS');
  console.log('================================================================================');

  await runTest('1. Successful hydration sets profile and isAuthReady=true', async () => {
    const profileData = {
      uid: 'u_ok',
      email: 'ok@example.com',
      plan: 'pro',
      minutesUsed: 12,
      thinkingUsed: 2,
      subscriptionStartDate: '2026-12-01T00:00:00.000Z',
      nextRefreshDate: '2099-01-01T00:00:00.000Z',
      billingCycle: 'monthly',
      lastUsageResetDate: '2026-12-01T00:00:00.000Z',
      monthlyMinuteLimit: 1200,
    };
    getDocImpl = async () => ({ exists: () => true, data: () => profileData });

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const user = makeMockUser('u_ok', 'ok@example.com');
    mockAuth.currentUser = user;
    await act(async () => {
      await authCallback!(user);
    });
    await flush();

    assert.ok(snapshotNext, 'onSnapshot listener should be attached');
    await act(async () => {
      await snapshotNext!({ exists: () => true, data: () => profileData });
    });

    assert.equal(latestCtx.isAuthReady, true);
    assert.equal(latestCtx.profile?.uid, 'u_ok');
    assert.equal(latestCtx.profile?.minutesUsed, 12);
  });

  await runTest('2. Failed usage-reset write preserves existing profile and reaches isAuthReady=true', async () => {
    const expiredRefreshProfile = {
      uid: 'u_reset_fail',
      email: 'reset@example.com',
      plan: 'pro',
      minutesUsed: 45,
      thinkingUsed: 5,
      monthlyMinutesUsed: 45,
      monthlyThinkingUsed: 5,
      subscriptionStartDate: '2025-01-01T00:00:00.000Z',
      nextRefreshDate: '2025-02-01T00:00:00.000Z', // triggers shouldResetUsage
      billingCycle: 'monthly',
      lastUsageResetDate: '2025-01-01T00:00:00.000Z',
      monthlyMinuteLimit: 1200,
    };
    getDocImpl = async () => ({ exists: () => true, data: () => expiredRefreshProfile });
    updateDocImpl = async () => {
      const err: any = new Error('Missing or insufficient permissions');
      err.code = 'permission-denied';
      throw err;
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const user = makeMockUser('u_reset_fail', 'reset@example.com');
    mockAuth.currentUser = user;
    await act(async () => {
      await authCallback!(user);
    });
    await flush();

    assert.ok(snapshotNext, 'onSnapshot listener should be attached');
    await act(async () => {
      await snapshotNext!({ exists: () => true, data: () => expiredRefreshProfile });
    });

    assert.equal(latestCtx.isAuthReady, true, 'isAuthReady must be true even if usage reset updateDoc fails');
    assert.equal(latestCtx.profile?.uid, 'u_reset_fail');
    assert.equal(latestCtx.profile?.minutesUsed, 45, 'Existing minutesUsed must be preserved when reset write fails');
    assert.equal(latestCtx.profile?.nextRefreshDate, '2025-02-01T00:00:00.000Z', 'Existing nextRefreshDate must not be marked updated');
  });

  await runTest('3. Failed plan-expiry write preserves existing profile and reaches isAuthReady=true', async () => {
    const expiredPlanProfile = {
      uid: 'u_exp_fail',
      email: 'exp@example.com',
      plan: 'pro',
      planExpiresAt: '2025-01-01T00:00:00.000Z', // expired
      minutesUsed: 30,
      subscriptionStartDate: '2024-12-01T00:00:00.000Z',
      nextRefreshDate: '2099-01-01T00:00:00.000Z',
      billingCycle: 'monthly',
      lastUsageResetDate: '2024-12-01T00:00:00.000Z',
      monthlyMinuteLimit: 1200,
    };
    getDocImpl = async () => ({ exists: () => true, data: () => expiredPlanProfile });
    updateDocImpl = async () => {
      throw new Error('permission-denied');
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const user = makeMockUser('u_exp_fail', 'exp@example.com');
    mockAuth.currentUser = user;
    await act(async () => {
      await authCallback!(user);
    });
    await flush();

    await act(async () => {
      await snapshotNext!({ exists: () => true, data: () => expiredPlanProfile });
    });

    assert.equal(latestCtx.isAuthReady, true);
    assert.equal(latestCtx.profile?.plan, 'pro');
    assert.equal(latestCtx.profile?.planExpiresAt, '2025-01-01T00:00:00.000Z');
  });

  await runTest('4. Offline Firestore reaches isAuthReady=true without infinite loading', async () => {
    getDocImpl = async () => {
      const err: any = new Error('Failed to get document because the client is offline.');
      err.code = 'unavailable';
      throw err;
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const user = makeMockUser('u_offline', 'offline@example.com');
    mockAuth.currentUser = user;
    await act(async () => {
      await authCallback!(user);
    });
    await flush();

    assert.ok(snapshotErr, 'onSnapshot error handler should be registered');
    await act(async () => {
      snapshotErr!({ code: 'unavailable', message: 'Client is offline' });
    });

    assert.equal(latestCtx.isAuthReady, true, 'Offline listener error must still mark isAuthReady=true');
  });

  await runTest('5. Logout while hydration is pending prevents stale profile restoration', async () => {
    let resolveBootstrap!: (val: Response) => void;
    bootstrapFetchImpl = () =>
      new Promise((resolve) => {
        resolveBootstrap = resolve;
      });

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const userA = makeMockUser('u_a', 'a@example.com');
    mockAuth.currentUser = userA;
    await act(async () => {
      await authCallback!(userA);
    });
    await flush();

    // Logout before bootstrap resolves
    mockAuth.currentUser = null;
    await act(async () => {
      await authCallback!(null);
    });

    // Now stale bootstrap resolves for user A
    await act(async () => {
      resolveBootstrap(
        new Response(
          JSON.stringify({ success: true, status: 'ready', action: 'existing', profile: { uid: 'u_a', email: 'a@example.com', plan: 'pro', role: 'user' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    });
    await flush();

    assert.equal(latestCtx.user, null);
    assert.equal(latestCtx.profile, null);
    assert.equal(latestCtx.isAuthReady, true);
  });

  await runTest('6. Account switch while hydration is pending prevents stale session overwrite', async () => {
    let resolveResetA!: () => void;
    const profileA = {
      uid: 'u_switch_a',
      email: 'a@example.com',
      displayName: 'a',
      billingStartDate: '2025-01-01T00:00:00.000Z',
      plan: 'pro',
      subscriptionStartDate: '2025-01-01T00:00:00.000Z',
      nextRefreshDate: '2025-02-01T00:00:00.000Z',
      billingCycle: 'monthly',
      lastUsageResetDate: '2025-01-01T00:00:00.000Z',
      monthlyMinuteLimit: 1200,
    };
    const profileB = {
      uid: 'u_switch_b',
      email: 'b@example.com',
      plan: 'free',
      subscriptionStartDate: '2026-12-01T00:00:00.000Z',
      nextRefreshDate: '2099-01-01T00:00:00.000Z',
      billingCycle: 'monthly',
      lastUsageResetDate: '2026-12-01T00:00:00.000Z',
      monthlyMinuteLimit: 60,
    };

    getDocImpl = async (ref: any) => {
      if (ref.id === 'u_switch_a') return { exists: () => true, data: () => profileA };
      return { exists: () => true, data: () => profileB };
    };
    let updateCallCount = 0;
    updateDocImpl = (ref: any) => {
      if (ref.id === 'u_switch_a') {
        updateCallCount++;
        if (updateCallCount >= 2) {
          return new Promise<void>((resolve) => {
            resolveResetA = resolve;
          });
        }
      }
      return Promise.resolve();
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const userA = makeMockUser('u_switch_a', 'a@example.com');
    mockAuth.currentUser = userA;
    await act(async () => {
      await authCallback!(userA);
    });
    await flush();

    // Switch to user B while user A's snapshot updateDoc is pending
    const snapA = snapshotNext!;
    const pendingSnapA = snapA({ exists: () => true, data: () => profileA });

    const userB = makeMockUser('u_switch_b', 'b@example.com');
    mockAuth.currentUser = userB;
    await act(async () => {
      await authCallback!(userB);
    });
    await flush();

    await act(async () => {
      await snapshotNext!({ exists: () => true, data: () => profileB });
    });

    // Resolve user A's stale updateDoc
    await act(async () => {
      if (resolveResetA) resolveResetA();
      await pendingSnapA;
    });

    assert.equal(latestCtx.user?.uid, 'u_switch_b');
    assert.equal(latestCtx.profile?.uid, 'u_switch_b', 'Stale user A snapshot must not overwrite user B profile');
  });

  await runTest('7. Guest refresh contract in App.tsx reads localStorage("guest") and avoids unwritten echonote_remember_me', async () => {
    const appSrc = fs.readFileSync(path.resolve('App.tsx'), 'utf8');
    assert.ok(
      appSrc.includes("localStorage.getItem('guest') === 'true' ? AuthStatus.GUEST : AuthStatus.UNAUTHENTICATED"),
      'App.tsx must initialize authStatus from localStorage("guest") when no remembered_user'
    );
    assert.ok(
      !appSrc.includes("localStorage.getItem('echonote_remember_me')"),
      'App.tsx must not rely on unwritten echonote_remember_me key'
    );
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
