/**
 * Component-Level Regression Tests: ProjectSearchView Cancellation & Stale-Response Protection
 *
 * Verifies against the actual rendered <ProjectSearchView /> component:
 * 1. Intentional cancellation produces no error toast.
 * 2. Genuine network failures still produce an error toast.
 * 3. A stale response cannot overwrite the latest response.
 * 4. Loading state is cleared by the latest active request only.
 * 5. Unmounting aborts an active request without triggering subsequent state updates.
 */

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
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('matchMedia', dom.window.matchMedia || (() => ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false })));

import React from 'react';
import { render, cleanup, act, fireEvent } from '@testing-library/react';
import { Toaster } from 'sonner';
import { ProjectSearchView } from '../components/ProjectSearchView';

const mockProject: any = {
  id: 'proj_alpha',
  name: 'Alpha Security',
  description: 'Test project',
  ownerId: 'u1',
  members: [{ userId: 'u1', email: 'u1@example.com', role: 'owner' }],
};

const mockUser: any = {
  uid: 'u1',
  email: 'u1@example.com',
  name: 'User One',
  plan: 'pro',
};

function makeSearchResponse(title: string) {
  return new Response(
    JSON.stringify({
      success: true,
      query: title,
      totalMatches: 1,
      countsByType: { meeting: 1, transcript: 0, decision: 0, task: 0, unresolved_topic: 0 },
      results: [
        {
          id: `res_${title}`,
          type: 'meeting',
          title,
          snippet: `Snippet for ${title}`,
          metadata: {},
          createdAt: '2026-10-15T12:00:00.000Z',
        },
      ],
      page: 1,
      pageSize: 20,
      hasMore: false,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

const flushMicrotasks = () => act(async () => { await new Promise((r) => setTimeout(r, 25)); });

async function runTests() {
  console.log('================================================================================');
  console.log('Running Component-Level ProjectSearchView Cancellation Tests');
  console.log('================================================================================\n');

  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;

  try {
    // -------------------------------------------------------------------------
    // Test 1 & Test 4: Intentional cancellation produces no error toast & loading stays true until latest request finishes
    // -------------------------------------------------------------------------
    {
      const consoleErrors: string[] = [];
      console.error = (...args: any[]) => consoleErrors.push(args.map(String).join(' '));

      const searchCalls: Array<{
        signal?: AbortSignal;
        resolve: (res: Response) => void;
        reject: (err: any) => void;
      }> = [];

      globalThis.fetch = ((input: any, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/search-history')) {
          return Promise.resolve(
            new Response(JSON.stringify({ success: true, entries: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        return new Promise<Response>((resolve, reject) => {
          const entry = { signal: init?.signal, resolve, reject };
          searchCalls.push(entry);
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as any;

      const { rerender } = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Toaster, null),
          React.createElement(ProjectSearchView, {
            project: mockProject,
            userProfile: mockUser,
            userRole: 'owner' as any,
          })
        )
      );

      await flushMicrotasks();
      assert.strictEqual(searchCalls.length, 1, 'Initial mount triggers 1 search request');
      assert.ok(document.body.textContent?.includes('Searching project knowledge...'), 'Loading indicator shown for initial request');

      // Supersede with restoredSearch -> aborts call 1, starts call 2
      await act(async () => {
        rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster, null),
            React.createElement(ProjectSearchView, {
              project: mockProject,
              userProfile: mockUser,
              userRole: 'owner' as any,
              restoredSearch: {
                nonce: 101,
                entry: {
                  id: 'sh_1',
                  userId: 'u1',
                  query: 'audit',
                  scope: 'project',
                  projectId: 'proj_alpha',
                  filters: { selectedTypes: ['decision'], startDate: '2026-10-01', endDate: '2026-10-31' },
                  createdAt: '2026-10-15T12:00:00Z',
                  lastUsedAt: '2026-10-15T12:00:00Z',
                },
              },
            })
          )
        );
      });

      await flushMicrotasks();
      assert.strictEqual(searchCalls.length, 2, 'Restored search triggers 2nd search request');
      assert.strictEqual(searchCalls[0].signal?.aborted, true, '1st request signal must be aborted');
      assert.strictEqual(searchCalls[1].signal?.aborted, false, '2nd (latest) request signal must remain active');
      assert.ok(
        document.body.textContent?.includes('Searching project knowledge...'),
        'Loading state must remain true after 1st request aborts while 2nd request is still pending'
      );

      // Resolve 2nd request
      await act(async () => {
        searchCalls[1].resolve(makeSearchResponse('Latest Audit Result'));
      });
      await flushMicrotasks();

      assert.ok(!document.body.textContent?.includes('Searching project knowledge...'), 'Loading cleared after latest request completes');
      assert.ok(document.body.textContent?.includes('Latest Audit Result'), 'Latest search result displayed');
      assert.ok(!document.body.textContent?.includes('Unable to reach EchoNote API'), 'No error toast on intentional cancellation');
      assert.strictEqual(
        consoleErrors.some((e) => e.includes('Project search error') || e.includes('Network request failed')),
        false,
        'No console error logged for intentional cancellation'
      );

      cleanup();
      console.log('✅ Test 1 & 4 passed: Intentional cancellation produces no error toast and loading clears only on latest request.');
    }

    // -------------------------------------------------------------------------
    // Test 2: Genuine network failure still produces an error toast
    // -------------------------------------------------------------------------
    {
      const consoleErrors: string[] = [];
      console.error = (...args: any[]) => consoleErrors.push(args.map(String).join(' '));

      globalThis.fetch = ((input: any) => {
        const url = String(input);
        if (url.includes('/api/search-history')) {
          return Promise.resolve(
            new Response(JSON.stringify({ success: true, entries: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        return Promise.reject(new TypeError('Failed to fetch'));
      }) as any;

      render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Toaster, null),
          React.createElement(ProjectSearchView, {
            project: mockProject,
            userProfile: mockUser,
            userRole: 'owner' as any,
          })
        )
      );

      await flushMicrotasks();
      assert.ok(
        document.body.textContent?.includes('Unable to reach EchoNote API'),
        'Genuine network failure must surface error toast'
      );
      assert.ok(
        consoleErrors.some((e) => e.includes('Project search error')),
        'Genuine network failure must log Project search error'
      );

      cleanup();
      console.log('✅ Test 2 passed: Genuine network failure still produces an error toast.');
    }

    // -------------------------------------------------------------------------
    // Test 3: Stale response cannot overwrite latest response
    // -------------------------------------------------------------------------
    {
      console.error = originalConsoleError;
      const searchCalls: Array<{ resolve: (res: Response) => void }> = [];

      globalThis.fetch = ((input: any) => {
        const url = String(input);
        if (url.includes('/api/search-history')) {
          return Promise.resolve(
            new Response(JSON.stringify({ success: true, entries: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        // Intentionally ignore abort to simulate an in-flight response arriving out of order
        return new Promise<Response>((resolve) => {
          searchCalls.push({ resolve });
        });
      }) as any;

      const { rerender } = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Toaster, null),
          React.createElement(ProjectSearchView, {
            project: mockProject,
            userProfile: mockUser,
            userRole: 'owner' as any,
          })
        )
      );

      await flushMicrotasks();
      assert.strictEqual(searchCalls.length, 1);

      // Trigger 2nd search
      await act(async () => {
        rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster, null),
            React.createElement(ProjectSearchView, {
              project: mockProject,
              userProfile: mockUser,
              userRole: 'owner' as any,
              restoredSearch: {
                nonce: 202,
                entry: {
                  id: 'sh_2',
                  userId: 'u1',
                  query: 'newer',
                  scope: 'project',
                  projectId: 'proj_alpha',
                  createdAt: '2026-10-15T12:00:00Z',
                  lastUsedAt: '2026-10-15T12:00:00Z',
                },
              },
            })
          )
        );
      });
      await flushMicrotasks();
      assert.strictEqual(searchCalls.length, 2);

      // Resolve 2nd (latest) first
      await act(async () => {
        searchCalls[1].resolve(makeSearchResponse('Latest Winner'));
      });
      await flushMicrotasks();
      assert.ok(document.body.textContent?.includes('Latest Winner'), 'Latest response rendered');

      // Now resolve 1st (stale) out-of-order
      await act(async () => {
        searchCalls[0].resolve(makeSearchResponse('Stale Loser'));
      });
      await flushMicrotasks();

      assert.ok(document.body.textContent?.includes('Latest Winner'), 'Latest response must remain visible');
      assert.ok(!document.body.textContent?.includes('Stale Loser'), 'Stale response must NOT overwrite latest response');

      cleanup();
      console.log('✅ Test 3 passed: Stale out-of-order response cannot overwrite latest response.');
    }

    // -------------------------------------------------------------------------
    // Test 5: Unmounting aborts active request without subsequent state updates
    // -------------------------------------------------------------------------
    {
      const consoleErrors: string[] = [];
      console.error = (...args: any[]) => consoleErrors.push(args.map(String).join(' '));
      let capturedSignal: AbortSignal | undefined;

      globalThis.fetch = ((input: any, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/search-history')) {
          return Promise.resolve(
            new Response(JSON.stringify({ success: true, entries: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        capturedSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as any;

      const { unmount } = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Toaster, null),
          React.createElement(ProjectSearchView, {
            project: mockProject,
            userProfile: mockUser,
            userRole: 'owner' as any,
          })
        )
      );

      await flushMicrotasks();
      assert.ok(capturedSignal && !capturedSignal.aborted, 'Active search request in flight before unmount');

      act(() => {
        unmount();
      });
      await flushMicrotasks();

      assert.strictEqual(capturedSignal?.aborted, true, 'Unmounting must abort active search request');
      assert.strictEqual(
        consoleErrors.some((e) => e.includes('unmounted') || e.includes('Project search error')),
        false,
        'Unmounting must not trigger post-unmount state update warnings or error logs'
      );

      cleanup();
      console.log('✅ Test 5 passed: Unmounting aborts active request without subsequent state updates.');
    }

    console.log('\n🎉 ALL COMPONENT-LEVEL PROJECT SEARCH CANCELLATION TESTS PASSED!\n');
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
}

runTests().catch((err) => {
  console.error('❌ COMPONENT CANCELLATION TEST FAILED:', err);
  process.exit(1);
});
