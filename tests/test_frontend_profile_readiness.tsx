import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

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
dom.window.scrollTo = () => {};
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal('sessionStorage', dom.window.sessionStorage);

const React = req('react');
const { render, act, cleanup } = req('@testing-library/react');
const { createMemoryRouter, RouterProvider } = req('react-router-dom');
const Module = req('module');

type AuthCallback = (user: any) => void | Promise<void>;
type SnapshotNext = (snap: { exists: () => boolean; data: () => any; metadata?: { fromCache: boolean } }) => void | Promise<void>;
type SnapshotErr = (err: any) => void;

const authCallbacks = new Set<AuthCallback>();
const snapshotHandlers = new Map<string, { onNext: SnapshotNext; onError: SnapshotErr }>();
let updateDocImpl: (ref: any, data: any) => Promise<void> = async () => {};
const mockAuth: any = {
  currentUser: null,
  signOut: async () => {
    mockAuth.currentUser = null;
    for (const cb of Array.from(authCallbacks)) {
      await cb(null);
    }
  },
};

let apiFetchImpl: (url: string, init?: any) => Promise<Response> = async () =>
  new Response(JSON.stringify({ success: true, status: 'ready', action: 'existing', profile: { uid: 'u1', plan: 'free', role: 'user' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const originalLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === '../firebase' || request.endsWith('/firebase') || request.endsWith('\\firebase')) {
    return {
      auth: mockAuth,
      db: { __mockDb: true },
      doc: (_db: any, col: string, id: string) => ({ col, id }),
      collection: (_db: any, col: string) => ({ col }),
      query: (...args: any[]) => ({ args }),
      where: (...args: any[]) => ({ args }),
      orderBy: (...args: any[]) => ({ args }),
      limit: (...args: any[]) => ({ args }),
      serverTimestamp: () => 'SERVER_TS',
      getDocs: async () => ({ docs: [] }),
      getDoc: async () => ({ exists: () => false, data: () => null }),
      setDoc: async () => {},
      updateDoc: (ref: any, data: any) => updateDocImpl(ref, data),
      deleteDoc: async () => {},
      onAuthStateChanged: (_auth: any, cb: AuthCallback) => {
        authCallbacks.add(cb);
        return () => {
          authCallbacks.delete(cb);
        };
      },
      getRedirectResult: async () => null,
      onSnapshot: (ref: any, optsOrNext: any, nextOrErr?: any, maybeErr?: any) => {
        const onNext: SnapshotNext = typeof optsOrNext === 'function' ? optsOrNext : nextOrErr;
        const onError: SnapshotErr = typeof optsOrNext === 'function' ? nextOrErr : maybeErr;
        const key = `${ref?.col || 'col'}/${ref?.id || 'id'}`;
        snapshotHandlers.set(key, { onNext, onError });
        return () => {
          const cur = snapshotHandlers.get(key);
          if (cur && cur.onNext === onNext) {
            snapshotHandlers.delete(key);
          }
        };
      },
    };
  }
  if (request === '../lib/apiClient' || request.endsWith('/lib/apiClient') || request.endsWith('\\lib/apiClient')) {
    const actual = originalLoad.apply(this, arguments);
    return {
      ...actual,
      apiFetch: (url: string, init?: any) => apiFetchImpl(url, init),
    };
  }
  return originalLoad.apply(this, arguments);
};

const { FirebaseProvider, useFirebase } = req('../components/FirebaseProvider.tsx');
const App = req('../App.tsx').default;

let latestCtx: any = null;
function Probe() {
  latestCtx = useFirebase();
  return React.createElement('div', { 'data-testid': 'probe' }, latestCtx.profileStatus);
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

function makeMockUser(uid: string, email = `${uid}@example.com`) {
  return {
    uid,
    email,
    emailVerified: true,
    displayName: uid,
    getIdTokenResult: async () => ({ claims: {} }),
    getIdToken: async () => `token_${uid}`,
  };
}

function makeValidProfile(uid: string, overrides: Record<string, any> = {}) {
  const future = new Date(Date.now() + 86400_000 * 30).toISOString();
  return {
    uid,
    email: `${uid}@example.com`,
    displayName: uid,
    name: uid,
    role: 'user',
    plan: 'pro',
    minutesUsed: 5,
    thinkingUsed: 1,
    monthlyMinuteLimit: 1200,
    monthlyMinutesUsed: 5,
    minuteTopupBalance: 0,
    monthlyThinkingLimit: 250,
    monthlyThinkingUsed: 1,
    thinkingTopupBalance: 0,
    billingCycle: 'monthly',
    createdAt: '2026-01-01T00:00:00.000Z',
    subscriptionStartDate: '2026-01-01T00:00:00.000Z',
    lastUsageResetDate: '2026-01-01T00:00:00.000Z',
    nextRefreshDate: future,
    planExpiresAt: future,
    ...overrides,
  };
}

async function emitAuth(u: any) {
  mockAuth.currentUser = u;
  for (const cb of Array.from(authCallbacks)) {
    await cb(u);
  }
}

function resetAll() {
  cleanup();
  latestCtx = null;
  authCallbacks.clear();
  snapshotHandlers.clear();
  mockAuth.currentUser = null;
  updateDocImpl = async () => {};
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  apiFetchImpl = async () =>
    new Response(JSON.stringify({ success: true, status: 'ready', action: 'existing', profile: { uid: 'u1', plan: 'free', role: 'user' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
}

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>) {
  resetAll();
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  FAIL: ${name}:`, err?.stack || err);
  }
}

async function main() {
  console.log('Running C4.16 Frontend Profile-Readiness Tests...');

  await runTest('1-2. 201/200 bootstrap + valid Firestore snapshot sets ready from Firestore doc', async () => {
    let seenAuthHeader = '';
    apiFetchImpl = async (_url, init) => {
      seenAuthHeader = init?.headers?.Authorization || '';
      return new Response(
        JSON.stringify({ success: true, status: 'ready', action: 'created', profile: { uid: 'u1', plan: 'free', role: 'user' } }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u1'));
    });
    await flush();

    assert.equal(seenAuthHeader, 'Bearer token_u1');
    assert.equal(latestCtx.profileStatus, 'loading');
    assert.equal(latestCtx.profile, null);

    await act(async () => {
      await snapshotHandlers.get('users/u1')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u1', { plan: 'pro', monthlyMinuteLimit: 1200 }),
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.isAuthReady, true);
    assert.equal(latestCtx.profile?.plan, 'pro');
    assert.equal(latestCtx.profile?.monthlyMinuteLimit, 1200);
  });

  await runTest('3. missing Firestore document after successful bootstrap sets blocked', async () => {
    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_missing'));
    });
    await flush();

    await act(async () => {
      await snapshotHandlers.get('users/u_missing')!.onNext({
        exists: () => false,
        data: () => null,
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'blocked');
    assert.equal(latestCtx.profileError?.code, 'PROFILE_NOT_FOUND');
    assert.equal(latestCtx.profile, null);
    assert.equal(latestCtx.isAuthReady, true);
  });

  await runTest('4. UID mismatch in Firestore snapshot sets blocked', async () => {
    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_a'));
    });
    await flush();

    await act(async () => {
      await snapshotHandlers.get('users/u_a')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u_other'),
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'blocked');
    assert.equal(latestCtx.profileError?.code, 'PROFILE_INCONSISTENT');
    assert.equal(latestCtx.profile, null);
  });

  await runTest('5. 503 retryable_error recovers on manual retryProfileSetup without sign-out', async () => {
    let attempt = 0;
    apiFetchImpl = async () => {
      attempt++;
      if (attempt === 1) {
        return new Response(JSON.stringify({ code: 'PROFILE_BOOTSTRAP_UNAVAILABLE', retryable: true }), { status: 503 });
      }
      return new Response(JSON.stringify({ success: true, status: 'ready', action: 'existing', profile: { uid: 'u_r', plan: 'free', role: 'user' } }), { status: 200 });
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_r'));
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'retryable_error');
    assert.equal(latestCtx.profileError?.retryable, true);
    assert.ok(latestCtx.user);

    await act(async () => {
      await latestCtx.retryProfileSetup();
    });
    await flush();

    await act(async () => {
      await snapshotHandlers.get('users/u_r')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u_r'),
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.profile?.uid, 'u_r');
  });

  await runTest('6. 403 and 409 responses transition to blocked', async () => {
    apiFetchImpl = async () =>
      new Response(JSON.stringify({ code: 'ACCOUNT_CLOSED', message: 'Closed' }), { status: 403 });

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_closed'));
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'blocked');
    assert.equal(latestCtx.profileError?.code, 'ACCOUNT_CLOSED');

    apiFetchImpl = async () =>
      new Response(JSON.stringify({ code: 'PROFILE_REQUIRES_ADMIN_REPAIR', message: 'Repair' }), { status: 409 });

    await act(async () => {
      await emitAuth(makeMockUser('u_repair'));
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'blocked');
    assert.equal(latestCtx.profileError?.code, 'PROFILE_REQUIRES_ADMIN_REPAIR');
  });

  await runTest('7. sign-out while bootstrap is in flight ignores stale response', async () => {
    let resolveFetch!: (r: Response) => void;
    apiFetchImpl = () =>
      new Promise((res) => {
        resolveFetch = res;
      });

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_so'));
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'loading');

    await act(async () => {
      await emitAuth(null);
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'unauthenticated');

    await act(async () => {
      resolveFetch(new Response(JSON.stringify({ success: true }), { status: 200 }));
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'unauthenticated');
    assert.equal(latestCtx.profile, null);
  });

  await runTest('8-9. account A -> B switch discards A bootstrap and stale snapshot', async () => {
    let resolveA!: (r: Response) => void;
    apiFetchImpl = ( _url, init ) => {
      if (init?.headers?.Authorization === 'Bearer token_uA') {
        return new Promise((res) => {
          resolveA = res;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('uA'));
    });
    await flush();

    // Switch to uB while uA bootstrap is pending
    await act(async () => {
      await emitAuth(makeMockUser('uB'));
    });
    await flush();

    await act(async () => {
      resolveA(new Response(JSON.stringify({ success: true }), { status: 200 }));
    });
    await flush();

    assert.equal(snapshotHandlers.has('users/uA'), false);
    assert.equal(snapshotHandlers.has('users/uB'), true);

    await act(async () => {
      await snapshotHandlers.get('users/uB')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('uB'),
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.profile?.uid, 'uB');
  });

  await runTest('10. same-UID auth event while bootstrap is in flight does not invalidate setup', async () => {
    let bootstrapCalls = 0;
    let resolveBootstrap!: (r: Response) => void;
    apiFetchImpl = () => {
      bootstrapCalls++;
      return new Promise((res) => {
        resolveBootstrap = res;
      });
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_same'));
    });
    await flush();

    // Same UID event (e.g., token refresh)
    await act(async () => {
      await emitAuth(makeMockUser('u_same'));
    });
    await flush();

    assert.equal(bootstrapCalls, 1);

    await act(async () => {
      resolveBootstrap(new Response(JSON.stringify({ success: true }), { status: 200 }));
    });
    await flush();

    await act(async () => {
      await snapshotHandlers.get('users/u_same')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u_same'),
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'ready');
  });

  await runTest('11-14. App gates /app and upload surfaces against remembered_user and unready profiles, while preserving guest access', async () => {
    dom.window.localStorage.setItem('remembered_user', JSON.stringify(makeValidProfile('u_stale')));
    const router1 = createMemoryRouter(
      [{ path: '*', element: React.createElement(FirebaseProvider, null, React.createElement(App)) }],
      { initialEntries: ['/app?tab=audio'] }
    );
    const { container } = render(React.createElement(RouterProvider, { router: router1 }));

    // No Firebase user -> remembered_user must NOT unlock /app (redirects to /auth)
    await act(async () => {
      await emitAuth(null);
    });
    await flush();
    assert.equal(router1.state.location.pathname, '/auth');

    // Authenticated user with 503 retryable_error -> blocked from /app dashboard, shows Retry
    apiFetchImpl = async () =>
      new Response(JSON.stringify({ code: 'PROFILE_BOOTSTRAP_UNAVAILABLE', retryable: true }), { status: 503 });
    await act(async () => {
      await router1.navigate('/app?tab=audio');
      await emitAuth(makeMockUser('u_gate'));
    });
    await flush();
    await flush();
    assert.equal(
      container.textContent?.includes('Retry Profile Setup'),
      true,
      `Expected Retry Profile Setup in: ${container.textContent}`
    );
    assert.equal(container.textContent?.includes('Initializing intelligence module'), false);

    // Guest access remains functional when unauthenticated with guest flag
    await act(async () => {
      await emitAuth(null);
    });
    dom.window.localStorage.setItem('guest', 'true');
    cleanup();
    const router2 = createMemoryRouter(
      [{ path: '*', element: React.createElement(FirebaseProvider, null, React.createElement(App)) }],
      { initialEntries: ['/app'] }
    );
    const guestRender = render(React.createElement(RouterProvider, { router: router2 }));
    await act(async () => {
      await emitAuth(null);
    });
    await flush();
    assert.equal(router2.state.location.pathname, '/app');
    assert.equal(guestRender.container.textContent?.includes('Account Setup Interrupted'), false);
  });

  await runTest('15. cache-backed missing/invalid snapshots stay loading until server-backed snapshot arrives', async () => {
    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_cache'));
    });
    await flush();

    // Cache-backed miss -> must stay loading
    await act(async () => {
      await snapshotHandlers.get('users/u_cache')!.onNext({
        exists: () => false,
        data: () => null,
        metadata: { fromCache: true },
      });
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'loading');
    assert.equal(latestCtx.isAuthReady, false);

    // Cache-backed invalid -> must stay loading
    await act(async () => {
      await snapshotHandlers.get('users/u_cache')!.onNext({
        exists: () => true,
        data: () => ({ uid: 'u_cache', plan: 'growth' }),
        metadata: { fromCache: true },
      });
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'loading');

    // Server-backed valid -> ready
    await act(async () => {
      await snapshotHandlers.get('users/u_cache')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u_cache', { plan: 'free' }),
        metadata: { fromCache: false },
      });
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.isAuthReady, true);
  });

  await runTest('16. plan validation: supported plans pass, growth/unlimited/guest fail closed, missing email & invalid numeric rejected/preserved', async () => {
    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));

    for (const plan of ['free', 'pro', 'team', 'enterprise']) {
      await act(async () => {
        await emitAuth(makeMockUser(`u_${plan}`));
      });
      await flush();
      await act(async () => {
        await snapshotHandlers.get(`users/u_${plan}`)!.onNext({
          exists: () => true,
          data: () => makeValidProfile(`u_${plan}`, { plan }),
          metadata: { fromCache: false },
        });
      });
      await flush();
      assert.equal(latestCtx.profileStatus, 'ready', `Plan ${plan} must be ready`);
    }

    for (const badPlan of ['growth', 'unlimited', 'guest']) {
      await act(async () => {
        await emitAuth(makeMockUser(`u_bad_${badPlan}`));
      });
      await flush();
      await act(async () => {
        await snapshotHandlers.get(`users/u_bad_${badPlan}`)!.onNext({
          exists: () => true,
          data: () => makeValidProfile(`u_bad_${badPlan}`, { plan: badPlan }),
          metadata: { fromCache: false },
        });
      });
      await flush();
      assert.equal(latestCtx.profileStatus, 'blocked', `Plan ${badPlan} must be blocked`);
      assert.equal(latestCtx.profileError?.code, 'UNSUPPORTED_PLAN');
    }

    // Missing email on server-backed valid profile is preserved without fabrication
    await act(async () => {
      await emitAuth(makeMockUser('u_no_email'));
    });
    await flush();
    await act(async () => {
      const p = makeValidProfile('u_no_email');
      delete (p as any).email;
      await snapshotHandlers.get('users/u_no_email')!.onNext({
        exists: () => true,
        data: () => p,
        metadata: { fromCache: false },
      });
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.profile?.email, '');

    // Invalid numeric usage value -> blocked
    await act(async () => {
      await emitAuth(makeMockUser('u_bad_num'));
    });
    await flush();
    await act(async () => {
      await snapshotHandlers.get('users/u_bad_num')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u_bad_num', { monthlyMinutesUsed: -5 }),
        metadata: { fromCache: false },
      });
    });
    await flush();
    assert.equal(latestCtx.profileStatus, 'blocked');
    assert.equal(latestCtx.profileError?.code, 'PROFILE_INCONSISTENT');
  });

  await runTest('17. strict identity guard invalidates when auth.currentUser becomes null or unmounts', async () => {
    let bootstrapCalled = false;
    apiFetchImpl = async () => {
      bootstrapCalled = true;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    const { unmount } = render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const u = makeMockUser('u_null_cur');
    mockAuth.currentUser = null; // currentUser missing!
    for (const cb of Array.from(authCallbacks)) {
      await act(async () => {
        await cb(u);
      });
    }
    await flush();
    assert.equal(bootstrapCalled, false, 'Must not call bootstrap when auth.currentUser is null');

    // Unmount during pending bootstrap
    let resolvePending!: (r: Response) => void;
    apiFetchImpl = () => new Promise((res) => { resolvePending = res; });
    await act(async () => {
      await emitAuth(makeMockUser('u_unmount'));
    });
    await flush();
    unmount();
    await act(async () => {
      resolvePending(new Response(JSON.stringify({ success: true }), { status: 200 }));
    });
    await flush();
    assert.equal(snapshotHandlers.has('users/u_unmount'), false);
  });

  await runTest('18. restored billingStartDate, displayName, and photoURL sync without overwriting existing values', async () => {
    const updates: any[] = [];
    updateDocImpl = async (_ref, data) => {
      updates.push(data);
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const u = { ...makeMockUser('u_sync'), displayName: 'Auth Name', photoURL: 'https://img.local/a.png' };
    await act(async () => {
      await emitAuth(u);
    });
    await flush();

    await act(async () => {
      const p = makeValidProfile('u_sync');
      delete (p as any).displayName;
      delete (p as any).name;
      await snapshotHandlers.get('users/u_sync')!.onNext({
        exists: () => true,
        data: () => p,
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(updates.length, 1);
    assert.ok(updates[0].billingStartDate);
    assert.equal(updates[0].displayName, 'Auth Name');
    assert.equal(updates[0].photoURL, 'https://img.local/a.png');
    assert.equal(latestCtx.profile?.billingStartDate, updates[0].billingStartDate);
    assert.equal(latestCtx.profile?.displayName, 'Auth Name');
    assert.equal(latestCtx.profileStatus, 'ready');
  });

  await runTest('19. TextToAudioView (/app?tab=tts) and AudioToTextView/FirstValueActivation (/app?tab=audio) cannot mount before readiness', async () => {
    apiFetchImpl = async () =>
      new Response(JSON.stringify({ code: 'PROFILE_INCONSISTENT' }), { status: 409 });

    const router = createMemoryRouter(
      [{ path: '*', element: React.createElement(FirebaseProvider, null, React.createElement(App)) }],
      { initialEntries: ['/app?tab=tts'] }
    );
    const { container } = render(React.createElement(RouterProvider, { router }));
    await act(async () => {
      await emitAuth(makeMockUser('u_tts_gate'));
    });
    await flush();
    assert.equal(container.textContent?.includes('Account Profile Blocked'), true);
    assert.equal(container.textContent?.includes('Synthesize'), false);

    await act(async () => {
      await router.navigate('/app?tab=audio');
    });
    await flush();
    assert.equal(container.textContent?.includes('Account Profile Blocked'), true);
    assert.equal(container.textContent?.includes('First-Value'), false);
  });

  await runTest('20. valid cache-backed snapshot stays loading with zero updateDoc writes until server-backed snapshot arrives', async () => {
    const updates: any[] = [];
    updateDocImpl = async (_ref, data) => {
      updates.push(data);
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const u = { ...makeMockUser('u_valid_cache'), displayName: 'Cache Auth Name', photoURL: 'https://img.local/cache.png' };
    await act(async () => {
      await emitAuth(u);
    });
    await flush();

    // Valid profile from cache that would otherwise trigger aux sync, usage reset, or migration
    const cachedProfile = makeValidProfile('u_valid_cache', {
      plan: 'pro',
      nextRefreshDate: '2024-01-01T00:00:00.000Z',
    });
    delete (cachedProfile as any).displayName;

    await act(async () => {
      await snapshotHandlers.get('users/u_valid_cache')!.onNext({
        exists: () => true,
        data: () => cachedProfile,
        metadata: { fromCache: true },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'loading');
    assert.equal(latestCtx.isAuthReady, false);
    assert.equal(latestCtx.profile, null);
    assert.equal(updates.length, 0, 'Cache-backed valid snapshot must not trigger any updateDoc mutation');

    // Now deliver authoritative server-backed snapshot
    const serverProfile = makeValidProfile('u_valid_cache', { plan: 'pro' });
    await act(async () => {
      await snapshotHandlers.get('users/u_valid_cache')!.onNext({
        exists: () => true,
        data: () => serverProfile,
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.isAuthReady, true);
    assert.equal(latestCtx.profile?.uid, 'u_valid_cache');
    assert.equal(latestCtx.profile?.plan, 'pro');
    assert.equal(updates.length, 1, 'Normal authorized initialization sync occurs only after server snapshot');
  });

  await runTest('21. stale cached plan/state cannot influence readiness or trigger mutations before server confirmation', async () => {
    const updates: any[] = [];
    updateDocImpl = async (_ref, data) => {
      updates.push(data);
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    await act(async () => {
      await emitAuth(makeMockUser('u_stale_cache'));
    });
    await flush();

    // Stale cached enterprise profile with expired cycle
    const staleCached = makeValidProfile('u_stale_cache', {
      plan: 'enterprise',
      nextRefreshDate: '2024-01-01T00:00:00.000Z',
    });
    await act(async () => {
      await snapshotHandlers.get('users/u_stale_cache')!.onNext({
        exists: () => true,
        data: () => staleCached,
        metadata: { fromCache: true },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'loading');
    assert.equal(latestCtx.isAuthReady, false);
    assert.equal(latestCtx.profile, null);
    assert.equal(updates.length, 0);

    // Server confirms downgraded/actual free plan
    await act(async () => {
      await snapshotHandlers.get('users/u_stale_cache')!.onNext({
        exists: () => true,
        data: () => makeValidProfile('u_stale_cache', { plan: 'free', monthlyMinuteLimit: 60 }),
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.isAuthReady, true);
    assert.equal(latestCtx.profile?.plan, 'free');
    assert.equal(latestCtx.profile?.monthlyMinuteLimit, 60);
  });

  await runTest('22. existing billingStartDate, displayName, name, photoURL, and avatarUrl are preserved when Auth differs', async () => {
    const updates: any[] = [];
    updateDocImpl = async (_ref, data) => {
      updates.push(data);
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const u = {
      ...makeMockUser('u_preserve'),
      displayName: 'Different Auth Name',
      photoURL: 'https://img.local/new-auth-photo.png',
    };
    await act(async () => {
      await emitAuth(u);
    });
    await flush();

    const existingDoc = makeValidProfile('u_preserve', {
      billingStartDate: '2025-05-01T00:00:00.000Z',
      displayName: 'Existing Firestore Name',
      name: 'Existing Firestore Name',
      photoURL: 'https://img.local/existing-photo.png',
      avatarUrl: 'https://img.local/existing-photo.png',
    });

    await act(async () => {
      await snapshotHandlers.get('users/u_preserve')!.onNext({
        exists: () => true,
        data: () => existingDoc,
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(updates.length, 0, 'Must not overwrite already-populated auxiliary fields');
    assert.equal(latestCtx.profile?.billingStartDate, '2025-05-01T00:00:00.000Z');
    assert.equal(latestCtx.profile?.displayName, 'Existing Firestore Name');
    assert.equal(latestCtx.profile?.name, 'Existing Firestore Name');
    assert.equal(latestCtx.profile?.photoURL, 'https://img.local/existing-photo.png');
    assert.equal(latestCtx.profile?.avatarUrl, 'https://img.local/existing-photo.png');
    assert.equal(latestCtx.profileStatus, 'ready');
  });

  await runTest('23. auxiliary synchronization updateDoc failure preserves existing profile and reaches ready', async () => {
    let updateAttempts = 0;
    updateDocImpl = async () => {
      updateAttempts++;
      const err: any = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    };

    render(React.createElement(FirebaseProvider, null, React.createElement(Probe)));
    const u = { ...makeMockUser('u_aux_fail'), displayName: 'Auth Display Name', photoURL: 'https://img.local/p.png' };
    await act(async () => {
      await emitAuth(u);
    });
    await flush();

    const p = makeValidProfile('u_aux_fail', { plan: 'pro', monthlyMinuteLimit: 1200 });
    delete (p as any).displayName;
    delete (p as any).name;
    delete (p as any).billingStartDate;

    await act(async () => {
      await snapshotHandlers.get('users/u_aux_fail')!.onNext({
        exists: () => true,
        data: () => p,
        metadata: { fromCache: false },
      });
    });
    await flush();

    assert.equal(updateAttempts, 1);
    assert.equal(latestCtx.profileStatus, 'ready');
    assert.equal(latestCtx.isAuthReady, true);
    assert.equal(latestCtx.profileError, null);
    assert.equal(latestCtx.profile?.uid, 'u_aux_fail');
    assert.equal(latestCtx.profile?.plan, 'pro');
    assert.equal(latestCtx.profile?.displayName, undefined);
    assert.equal(latestCtx.profile?.billingStartDate, undefined);
  });

  console.log(`\nSummary: passed=${passed}, failed=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
