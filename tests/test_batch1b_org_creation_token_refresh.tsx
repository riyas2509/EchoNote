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
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  } catch {
    (globalThis as any)[key] = value;
  }
}

defineGlobal('window', dom.window);
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('HTMLInputElement', dom.window.HTMLInputElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal(
  'matchMedia',
  dom.window.matchMedia ||
    (() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }))
);

import React from 'react';
import { type Project, type UserProfile } from '../types';
import { auth } from '../firebase';
import { toast } from 'sonner';

function makeJwtWithClaims(claims: Record<string, any>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

function decodeJwtClaims(token: string): Record<string, any> {
  const parts = token.split('.');
  if (parts.length < 2) return {};
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

async function flushMicrotasks(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function runTests() {
  const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
  const { OrganizationDashboard } = await import('../components/OrganizationDashboard');

  const originalFetch = globalThis.fetch;
  const originalToastError = toast.error;
  const originalToastSuccess = toast.success;
  const originalCurrentUserDesc = Object.getOwnPropertyDescriptor(auth, 'currentUser');

  const setMockCurrentUser = (mockUser: any) => {
    Object.defineProperty(auth, 'currentUser', {
      value: mockUser,
      writable: true,
      configurable: true,
    });
  };

  const baseUserProfile: UserProfile = {
    uid: 'user_org_1',
    email: 'owner@acme.local',
    name: 'Acme Owner',
    displayName: 'Acme Owner',
    plan: 'pro',
  } as any;

  const baseProject: Project = {
    id: 'proj_acme_1',
    name: 'Acme Project',
    userId: 'user_org_1',
    ownerEmail: 'owner@acme.local',
    members: [],
    createdAt: '2026-12-01T00:00:00.000Z',
  };

  try {
    console.log('================================================================================');
    console.log('Running Batch 1B — Organization Creation & ID Token Refresh Regression Tests');
    console.log('================================================================================');

    // 1. Manual Organization Creation: POST /api/organizations -> getIdToken(true) ordering & refreshed claims
    {
      const events: string[] = [];
      let tokenHasOrgClaims = false;
      const staleToken = makeJwtWithClaims({ uid: 'user_org_1', email: 'owner@acme.local' });
      const refreshedToken = makeJwtWithClaims({
        uid: 'user_org_1',
        email: 'owner@acme.local',
        orgId: 'org_acme_1',
        orgRole: 'owner',
        isOwner: true,
      });

      const toastSuccesses: string[] = [];
      const toastErrors: string[] = [];
      (toast as any).success = (msg: string) => {
        toastSuccesses.push(msg);
        events.push(`toast.success:${msg}`);
        return 't1';
      };
      (toast as any).error = (msg: string) => {
        toastErrors.push(msg);
        events.push(`toast.error:${msg}`);
        return 't2';
      };

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/organizations') && init?.method === 'POST') {
          events.push('POST /api/organizations');
          return new Response(
            JSON.stringify({
              success: true,
              organization: { id: 'org_acme_1', name: 'Acme Corp', ownerId: 'user_org_1' },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as any;

      setMockCurrentUser(null);
      const view = render(
        <OrganizationDashboard
          projects={[baseProject]}
          userProfile={baseUserProfile}
          addNotification={() => {}}
          userOrgRole={'member'}
        />
      );

      // Set authenticated user with stale token (no orgId) before triggering org creation
      setMockCurrentUser({
        uid: 'user_org_1',
        email: 'owner@acme.local',
        emailVerified: true,
        getIdToken: async (forceRefresh?: boolean) => {
          events.push(`getIdToken(${Boolean(forceRefresh)})`);
          if (forceRefresh) {
            tokenHasOrgClaims = true;
          }
          return tokenHasOrgClaims ? refreshedToken : staleToken;
        },
      });

      act(() => {
        fireEvent.click(view.getByText('Setup Manually'));
      });
      const orgNameInput = view.container.querySelector('input[type="text"]') as HTMLInputElement;
      assert.ok(orgNameInput, 'Manual org name input must exist');
      act(() => {
        fireEvent.change(orgNameInput, { target: { value: 'Acme Corp' } });
      });

      await act(async () => {
        fireEvent.submit(orgNameInput.closest('form')!);
        await flushMicrotasks();
      });

      const postIdx = events.indexOf('POST /api/organizations');
      const refreshIdx = events.indexOf('getIdToken(true)');
      const successIdx = events.findIndex((e) => e.startsWith('toast.success:'));

      assert.ok(postIdx !== -1, 'POST /api/organizations must be called');
      assert.ok(refreshIdx > postIdx, 'getIdToken(true) must be called strictly AFTER POST /api/organizations succeeds');
      assert.ok(successIdx > refreshIdx, 'Success toast must occur after getIdToken(true) completes');
      assert.equal(toastErrors.length, 0, 'No error toast expected on success');

      // Verify subsequent token carries newly assigned orgId and orgRole
      const currentToken = await auth.currentUser!.getIdToken(false);
      const claims = decodeJwtClaims(currentToken);
      assert.equal(claims.orgId, 'org_acme_1');
      assert.equal(claims.orgRole, 'owner');
      cleanup();
      console.log('  ✅ PASS [1]: Manual org creation invokes getIdToken(true) after POST /api/organizations and activates orgId/orgRole claims');
    }

    // 2. Organization creation failure (HTTP 500) must NOT invoke getIdToken(true)
    {
      const events: string[] = [];
      const toastErrors: string[] = [];
      (toast as any).error = (msg: string) => {
        toastErrors.push(msg);
        return 't_err';
      };

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/organizations') && init?.method === 'POST') {
          events.push('POST /api/organizations:500');
          return new Response(JSON.stringify({ message: 'Org creation failed' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as any;

      setMockCurrentUser(null);
      const view = render(
        <OrganizationDashboard
          projects={[baseProject]}
          userProfile={baseUserProfile}
          addNotification={() => {}}
          userOrgRole={'member'}
        />
      );

      setMockCurrentUser({
        uid: 'user_org_1',
        email: 'owner@acme.local',
        getIdToken: async (forceRefresh?: boolean) => {
          events.push(`getIdToken(${Boolean(forceRefresh)})`);
          return makeJwtWithClaims({ uid: 'user_org_1' });
        },
      });

      act(() => {
        fireEvent.click(view.getByText('Setup Manually'));
      });
      const orgNameInput = view.container.querySelector('input[type="text"]') as HTMLInputElement;
      act(() => {
        fireEvent.change(orgNameInput, { target: { value: 'Fail Corp' } });
      });

      await act(async () => {
        fireEvent.submit(orgNameInput.closest('form')!);
        await flushMicrotasks();
      });

      assert.ok(events.includes('POST /api/organizations:500'));
      assert.equal(events.includes('getIdToken(true)'), false, 'Failed org creation must NOT call getIdToken(true)');
      assert.ok(toastErrors.some((m) => m.includes('Org creation failed')), 'API failure must surface error');
      cleanup();
      console.log('  ✅ PASS [2]: Failed POST /api/organizations does not trigger getIdToken(true)');
    }

    // 3. Token-refresh failure surfaces actionable error and blocks subsequent org-scoped operations
    {
      const events: string[] = [];
      const toastErrors: string[] = [];
      const toastSuccesses: string[] = [];
      (toast as any).error = (msg: string) => {
        toastErrors.push(msg);
        return 't_err';
      };
      (toast as any).success = (msg: string) => {
        toastSuccesses.push(msg);
        return 't_ok';
      };

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/organizations') && init?.method === 'POST') {
          events.push('POST /api/organizations:201');
          return new Response(
            JSON.stringify({
              success: true,
              organization: { id: 'org_blocked_1', name: 'Blocked Corp', ownerId: 'user_org_1' },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/projects/link')) {
          events.push('POST /projects/link');
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as any;

      setMockCurrentUser(null);
      const view = render(
        <OrganizationDashboard
          projects={[baseProject]}
          userProfile={baseUserProfile}
          addNotification={() => {}}
          userOrgRole={'member'}
        />
      );

      setMockCurrentUser({
        uid: 'user_org_1',
        email: 'owner@acme.local',
        getIdToken: async (forceRefresh?: boolean) => {
          events.push(`getIdToken(${Boolean(forceRefresh)})`);
          if (forceRefresh) {
            throw new Error('network-request-failed');
          }
          return makeJwtWithClaims({ uid: 'user_org_1' });
        },
      });

      await act(async () => {
        fireEvent.click(view.getByText('Bootstrap Enterprise Workspace'));
        await flushMicrotasks();
      });

      assert.ok(events.includes('POST /api/organizations:201'));
      assert.ok(events.includes('getIdToken(true)'));
      assert.equal(
        events.includes('POST /projects/link'),
        false,
        'Token-refresh failure must prevent subsequent org-scoped operations (/projects/link)'
      );
      assert.equal(toastSuccesses.length, 0, 'Token-refresh failure must not show success toast');
      assert.ok(
        toastErrors.some((m) => m.includes('refreshing your session permissions failed') && m.includes('network-request-failed')),
        'Token-refresh failure must surface actionable error'
      );
      cleanup();
      console.log('  ✅ PASS [3]: Token-refresh failure surfaces actionable error and blocks subsequent org-scoped operations');
    }

    console.log('\n🎉 ALL ORG CREATION & TOKEN REFRESH REGRESSION TESTS PASSED!\n');
  } finally {
    globalThis.fetch = originalFetch;
    (toast as any).error = originalToastError;
    (toast as any).success = originalToastSuccess;
    if (originalCurrentUserDesc) {
      Object.defineProperty(auth, 'currentUser', originalCurrentUserDesc);
    }
  }
}

runTests().catch((err) => {
  console.error('❌ ORG CREATION & TOKEN REFRESH TEST FAILED:', err);
  process.exit(1);
});
