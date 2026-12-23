/**
 * tests/test_app_navigation_integration.tsx
 *
 * Production <App /> integration tests using createMemoryRouter + RouterProvider
 * and FirebaseContext.Provider.
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
const { describe, it, before, beforeEach, afterEach, after } = await import('node:test');
import assert from 'node:assert/strict';
const { auth } = await import('../firebase.ts');
const { signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut } = await import('firebase/auth');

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
defineGlobal('HTMLInputElement', (dom.window as any).HTMLInputElement);
defineGlobal('HTMLButtonElement', (dom.window as any).HTMLButtonElement);
defineGlobal('HTMLSelectElement', (dom.window as any).HTMLSelectElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('MutationObserver', dom.window.MutationObserver);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('KeyboardEvent', dom.window.KeyboardEvent);
defineGlobal('MouseEvent', dom.window.MouseEvent);
defineGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0) as any);
defineGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal('IS_REACT_ACT_ENVIRONMENT', true);
defineGlobal('scrollTo', () => {});
(dom.window as any).scrollTo = () => {};

if (!(dom.window as any).matchMedia) {
  (dom.window as any).matchMedia = () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}
defineGlobal('matchMedia', (dom.window as any).matchMedia);

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
defineGlobal('ResizeObserver', MockResizeObserver);

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
defineGlobal('IntersectionObserver', MockIntersectionObserver);

// Stub fetch so background org/usage/analytics calls inside App do not hit network
defineGlobal('fetch', async () =>
  new Response(JSON.stringify({}), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
);

// Stub MediaRecorder & getUserMedia for recording navigation guard test
class MockMediaRecorder {
  state = 'inactive';
  ondataavailable: ((e: any) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.onstop?.();
  }
}
defineGlobal('MediaRecorder', MockMediaRecorder);
Object.defineProperty(dom.window.navigator, 'mediaDevices', {
  value: {
    getUserMedia: async () => ({
      getTracks: () => [{ stop: () => {} }],
    }),
  },
  configurable: true,
});

// DecisionHistory.tsx throws a formatted JSON error from handleFirestoreError when
// the test harness has no live Firebase Auth token for the emulator.
process.on('unhandledRejection', (reason: any) => {
  if (typeof reason?.message === 'string' && reason.message.includes('"path":"decisionHistory"')) {
    return;
  }
  throw reason;
});

const React = (await import('react')).default;
const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react');
const { createMemoryRouter, RouterProvider } = await import('react-router-dom');

const App = (await import('../App.tsx')).default;
const { FirebaseContext } = await import('../components/FirebaseProvider.tsx');
const { DemoWorkspaceProvider } = await import('../lib/demoStateManager.tsx');
import type { UserProfile } from '../types.ts';

const adminProfile: UserProfile = {
  uid: 'u-admin-1',
  email: 'admin@echonote.test',
  displayName: 'Admin User',
  role: 'admin',
  plan: 'enterprise',
} as UserProfile;

const memberProfile: UserProfile = {
  uid: 'u-member-1',
  email: 'member@echonote.test',
  displayName: 'Member User',
  role: 'user',
  plan: 'pro',
} as UserProfile;

function mountRealApp(
  initialEntries: string[],
  options: {
    user: any;
    profile: UserProfile | null;
    isGuest?: boolean;
  }
) {
  if (options.isGuest) {
    localStorage.setItem('guest', 'true');
    localStorage.removeItem('remembered_user');
  } else if (options.profile) {
    localStorage.removeItem('guest');
    localStorage.setItem('remembered_user', JSON.stringify(options.profile));
  } else {
    localStorage.removeItem('guest');
    localStorage.removeItem('remembered_user');
  }

  const firebaseValue = {
    user: options.user,
    profile: options.profile,
    customClaims: options.profile?.role === 'admin' ? { platform_admin: true } : null,
    isAuthReady: true,
    refreshClaims: async () => null,
  };

  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: (
          <FirebaseContext.Provider value={firebaseValue}>
            <DemoWorkspaceProvider>
              <App />
            </DemoWorkspaceProvider>
          </FirebaseContext.Provider>
        ),
      },
    ],
    { initialEntries }
  );

  const rendered = render(<RouterProvider router={router} />);
  return { router, ...rendered };
}

function getSidebarActiveItems(container: HTMLElement): HTMLElement[] {
  const sidebarNav = container.querySelector('nav:not([aria-label="Mobile Bottom Navigation"])');
  if (!sidebarNav) return [];
  return Array.from(sidebarNav.querySelectorAll('[aria-current="page"]')) as HTMLElement[];
}

let emulatorUid = 'u-admin-1';

describe('Production App.tsx Bidirectional Navigation Integration', () => {
  before(async () => {
    if (auth) {
      const email = 'nav-integration@echonote.test';
      const pass = 'TestPass123!';
      try {
        const cred = await signInWithEmailAndPassword(auth, email, pass);
        emulatorUid = cred.user.uid;
      } catch {
        const cred = await createUserWithEmailAndPassword(auth, email, pass);
        emulatorUid = cred.user.uid;
      }
      adminProfile.uid = emulatorUid;
      memberProfile.uid = emulatorUid;
    }
  });

  beforeEach(() => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  after(() => {
    setTimeout(() => process.exit(0), 50);
  });

  it('1. Admin user: every visible sidebar destination updates URL, renders actual page, and highlights only that item', async () => {
    const { container, router } = mountRealApp(['/app'], {
      user: { uid: adminProfile.uid, email: adminProfile.email, emailVerified: true },
      profile: adminProfile,
    });

    const destinations: Array<{ ariaLabel: string; expectedPath: string }> = [
      { ariaLabel: 'Open Transcription Studio', expectedPath: '/app/audio-to-text' },
      { ariaLabel: 'Open Speech Synthesis', expectedPath: '/app/text-to-audio' },
      { ariaLabel: 'Navigate to Projects Overview', expectedPath: '/app/projects' },
      { ariaLabel: 'Search Intelligence Archive', expectedPath: '/app/history' },
      { ariaLabel: 'View Decision History', expectedPath: '/app/decision-history' },
      { ariaLabel: 'Open Strategic Analysis', expectedPath: '/app/decision-intelligence' },
      { ariaLabel: 'View Google Drive Ingestion Dashboard', expectedPath: '/app/google-drive-intelligence' },
      { ariaLabel: 'Manage Organization', expectedPath: '/app/organization-dashboard' },
      { ariaLabel: 'View Admin Cost Tracker', expectedPath: '/app/admin-tracker' },
      { ariaLabel: 'View Product Telemetry', expectedPath: '/app/product-analytics' },
      { ariaLabel: 'Navigate to Workspace Home', expectedPath: '/app' },
    ];

    for (const dest of destinations) {
      const btn = screen.getByLabelText(dest.ariaLabel);
      await act(async () => {
        fireEvent.click(btn);
      });
      assert.equal(router.state.location.pathname, dest.expectedPath);
      const active = getSidebarActiveItems(container);
      assert.equal(active.length, 1, `Expected 1 active sidebar item for ${dest.ariaLabel}`);
      assert.equal(active[0], btn);
    }

    // General project shortcut
    const generalBtn = screen.getByRole('button', { name: /General/i });
    await act(async () => {
      fireEvent.click(generalBtn);
    });
    assert.equal(router.state.location.pathname, '/app/projects/general');
    assert.equal(getSidebarActiveItems(container).length, 1);

    // Open Profile Settings from sidebar, verify active highlight moves exclusively to Profile Settings, then close
    const settingsBtn = screen.getByLabelText('Open Profile Settings');
    await act(async () => {
      fireEvent.click(settingsBtn);
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/projects/general?settings=profile');
    assert.equal(getSidebarActiveItems(container).length, 1);
    assert.equal(getSidebarActiveItems(container)[0], settingsBtn);

    // Close settings modal
    const closeSettingsBtn = screen.getByRole('button', { name: /Close \(Esc\)/i });
    await act(async () => {
      fireEvent.click(closeSettingsBtn);
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/projects/general');
  });

  it('2. Member user: Back/Forward, admin direct-route blocking, malformed URLs, archive sync, and recording guard', async () => {
    const { container, router } = mountRealApp(['/app'], {
      user: { uid: memberProfile.uid, email: memberProfile.email, emailVerified: true },
      profile: memberProfile,
    });

    // A. Browser Back/Forward updates actual App content and active sidebar state
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Open Transcription Studio'));
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Search Intelligence Archive'));
    });
    assert.equal(router.state.location.pathname, '/app/history');
    assert.equal(getSidebarActiveItems(container)[0], screen.getByLabelText('Search Intelligence Archive'));

    await act(async () => {
      await router.navigate(-1);
    });
    assert.equal(router.state.location.pathname, '/app/audio-to-text');
    assert.equal(getSidebarActiveItems(container)[0], screen.getByLabelText('Open Transcription Studio'));

    await act(async () => {
      await router.navigate(1);
    });
    assert.equal(router.state.location.pathname, '/app/history');
    assert.equal(getSidebarActiveItems(container)[0], screen.getByLabelText('Search Intelligence Archive'));

    // B. Non-admin direct URL access to admin-only routes is blocked
    await act(async () => {
      await router.navigate('/app/admin-tracker');
    });
    assert.ok(screen.getByText('Access Denied'));
    assert.equal(screen.queryByLabelText('View Admin Cost Tracker'), null);

    await act(async () => {
      await router.navigate('/app/product-analytics');
    });
    assert.ok(screen.getByText('Access Denied'));
    assert.equal(screen.queryByLabelText('View Product Telemetry'), null);

    // C. Malformed URLs render safe Page Not Found inside App without crashing
    await act(async () => {
      await router.navigate('/app/%E0%A4%A');
    });
    assert.ok(screen.getByText('Page Not Found'));
    assert.equal(getSidebarActiveItems(container).length, 0);

    await act(async () => {
      await router.navigate('/app/projects/%ZZ');
    });
    assert.ok(screen.getByText('Page Not Found'));

    // D. Archive selection synchronization clears stale recordId across navigation and Back/Forward
    await act(async () => {
      await router.navigate('/app/history?recordId=record-a');
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/history?recordId=record-a');

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Search Intelligence Archive'));
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/history');

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Open Transcription Studio'));
    });
    assert.equal(router.state.location.pathname, '/app/audio-to-text');

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Search Intelligence Archive'));
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/history');

    await act(async () => {
      await router.navigate(-3);
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/history?recordId=record-a');

    await act(async () => {
      await router.navigate(1);
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/history');

    // E. Recording navigation protection (navigation-guard-modal) blocks and proceeds cleanly
    await act(async () => {
      await router.navigate('/app/audio-to-text');
    });
    const liveStudioBtn = screen.getByRole('button', { name: /Live Recording Studio/i });
    await act(async () => {
      fireEvent.click(liveStudioBtn);
    });
    const startRecBtn = screen.getByRole('button', { name: /Initialize Module/i });
    await act(async () => {
      fireEvent.click(startRecBtn);
    });

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Search Intelligence Archive'));
    });
    assert.ok(screen.getByTestId('navigation-guard-modal'));
    assert.equal(router.state.location.pathname, '/app/audio-to-text');

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-guard-stay-button'));
    });
    assert.equal(screen.queryByTestId('navigation-guard-modal'), null);
    assert.equal(router.state.location.pathname, '/app/audio-to-text');

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Search Intelligence Archive'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-guard-leave-button'));
    });
    assert.equal(router.state.location.pathname, '/app/history');
  });

  it('3. Guest restrictions remain enforced on direct URL access', async () => {
    if (auth?.currentUser) {
      await signOut(auth);
    }
    const { router } = mountRealApp(['/app/decision-history'], {
      user: null,
      profile: null,
      isGuest: true,
    });
    assert.ok(screen.getByText('Advanced Intelligence Restricted'));

    await act(async () => {
      await router.navigate('/app/organization-dashboard');
    });
    assert.ok(screen.getByText('Advanced Intelligence Restricted'));
  });
});
