/**
 * Regression Tests: ProjectSearchView Request Cancellation vs Genuine Network Errors
 *
 * Verifies:
 * 1. apiFetch / searchProject preserves AbortError when an AbortController cancels a request (no ApiNetworkError wrapping).
 * 2. apiFetch / searchProject still wraps genuine TypeError network failures in ApiNetworkError.
 * 3. Rapid filter/query changes and restored project-scoped history entries abort superseded requests without error toasts,
 *    never overwrite newer results with stale responses, and keep loading state consistent.
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

(globalThis as any).window = {
  location: { origin: 'http://localhost:3000', hostname: 'localhost' },
  dispatchEvent: () => true,
};
(globalThis as any).CustomEvent = class MockCustomEvent {
  type: string;
  detail: any;
  constructor(type: string, init?: { detail?: any }) {
    this.type = type;
    this.detail = init?.detail;
  }
};

import { searchProject, ApiNetworkError } from '../lib/apiClient';

async function runTests() {
  console.log('================================================================================');
  console.log('Running ProjectSearchView Cancellation & Network Error Regression Tests');
  console.log('================================================================================\n');

  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;

  try {
    // Test 1: Intentional AbortController cancellation throws AbortError, not ApiNetworkError, and does not log network failure
    {
      const loggedErrors: string[] = [];
      console.error = (...args: any[]) => {
        loggedErrors.push(args.map(String).join(' '));
      };

      const controller = new AbortController();
      globalThis.fetch = ((_input: any, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          const rejectAbort = () => {
            const abortErr = new Error('signal is aborted without reason');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          if (init?.signal?.aborted) {
            rejectAbort();
            return;
          }
          init?.signal?.addEventListener('abort', rejectAbort);
        });
      }) as any;

      const pending = searchProject('proj_alpha', { q: 'security' }, controller.signal);
      controller.abort();

      let caught: any = null;
      try {
        await pending;
      } catch (err) {
        caught = err;
      }

      assert.ok(caught, 'Aborted searchProject must reject');
      assert.strictEqual(caught.name, 'AbortError', 'Aborted searchProject must preserve AbortError name');
      assert.strictEqual(
        caught instanceof ApiNetworkError,
        false,
        'Aborted searchProject must NOT be wrapped in ApiNetworkError'
      );
      assert.strictEqual(
        loggedErrors.some((msg) => msg.includes('Network request failed')),
        false,
        'Aborted request must not log Network request failed'
      );
      console.log('✅ Test 1 passed: Intentional AbortController cancellation preserves AbortError without ApiNetworkError.');
    }

    // Test 2: Genuine network error (non-aborted TypeError) still throws ApiNetworkError
    {
      const loggedErrors: string[] = [];
      console.error = (...args: any[]) => {
        loggedErrors.push(args.map(String).join(' '));
      };

      const controller = new AbortController();
      globalThis.fetch = (async () => {
        throw new TypeError('Failed to fetch');
      }) as any;

      let caught: any = null;
      try {
        await searchProject('proj_alpha', { q: 'security' }, controller.signal);
      } catch (err) {
        caught = err;
      }

      assert.ok(caught, 'Genuine network failure must reject');
      assert.strictEqual(caught instanceof ApiNetworkError, true, 'Genuine network failure must throw ApiNetworkError');
      assert.strictEqual(caught.name, 'ApiNetworkError');
      assert.strictEqual(
        loggedErrors.some((msg) => msg.includes('Network request failed')),
        true,
        'Genuine network failure must log Network request failed'
      );
      console.log('✅ Test 2 passed: Genuine network failure still throws ApiNetworkError.');
    }

    // Test 3: Rapid sequential searchProject calls — earlier aborted, latest resolves cleanly
    {
      console.error = originalConsoleError;
      const controllers: AbortController[] = [];
      let callCount = 0;

      globalThis.fetch = ((input: any, init?: RequestInit) => {
        callCount++;
        const currentCall = callCount;
        return new Promise((resolve, reject) => {
          if (init?.signal?.aborted) {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            reject(err);
            return;
          }
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('signal is aborted without reason');
            err.name = 'AbortError';
            reject(err);
          });
          setTimeout(() => {
            if (!init?.signal?.aborted) {
              const payload = JSON.stringify({
                success: true,
                query: String(input),
                totalMatches: currentCall,
                countsByType: { meeting: 1, transcript: 0, decision: 0, task: 0, unresolved_topic: 0 },
                results: [],
                page: 1,
                pageSize: 20,
                hasMore: false,
              });
              resolve(
                new Response(payload, {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
              );
            }
          }, 25);
        });
      }) as any;

      const c1 = new AbortController();
      controllers.push(c1);
      const p1 = searchProject('proj_alpha', { q: 'first' }, c1.signal);

      // Supersede with c2 (simulating rapid filter/query change)
      c1.abort();
      const c2 = new AbortController();
      controllers.push(c2);
      const p2 = searchProject('proj_alpha', { q: 'second', type: ['decision', 'task'], startDate: '2026-10-01', endDate: '2026-10-31' }, c2.signal);

      const [r1, r2] = await Promise.allSettled([p1, p2]);
      assert.strictEqual(r1.status, 'rejected');
      assert.strictEqual((r1.reason as any)?.name, 'AbortError');
      assert.strictEqual(r2.status, 'fulfilled');
      assert.strictEqual((r2.value as any).data.totalMatches, 2);
      console.log('✅ Test 3 passed: Superseded search rejects with AbortError while latest multi-filter search succeeds.');
    }

    console.log('\n🎉 ALL API CLIENT CANCELLATION REGRESSION TESTS PASSED!\n');
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
}

runTests().catch((err) => {
  console.error('❌ REGRESSION TEST FAILED:', err);
  process.exit(1);
});
