/**
 * Focused Hermetic Verification Suite: Automatic Firebase ID Token Refresh & Safe API Retry (Step A.2)
 *
 * Verifies all 15 required specifications:
 * 1. Normal successful API request does not force-refresh the token.
 * 2. Expired-token 401 triggers getIdToken(true).
 * 3. Successful refresh retries exactly once.
 * 4. Refreshed Authorization header replaces the old token.
 * 5. Original request method and JSON body are preserved.
 * 6. Original custom headers are preserved.
 * 7. Non-token-related 401 does not trigger refresh.
 * 8. 403 does not trigger refresh.
 * 9. 500 does not trigger refresh.
 * 10. Failed token refresh does not retry.
 * 11. Retry returning 401 does not trigger a second refresh.
 * 12. No authenticated user means no refresh.
 * 13. Account switching during refresh does not retry using the wrong account.
 * 14. Non-replayable request bodies are not consumed or duplicated.
 * 15. Concurrent expired-token requests do not cause uncontrolled refresh loops.
 */

import '../lib/bootstrapEnv.ts';
import { strict as assert } from 'node:assert';

// Ensure browser-like globals exist in Node before importing lib/apiClient
if (typeof (globalThis as any).window === 'undefined') {
  (globalThis as any).window = {
    location: {
      origin: 'http://localhost:3000',
      hostname: 'localhost',
    },
    dispatchEvent: () => true,
  };
}
if (typeof (globalThis as any).CustomEvent === 'undefined') {
  (globalThis as any).CustomEvent = class MockCustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
}

import { auth } from '../firebase';
import {
  apiFetch,
  isFirebaseTokenAuthError,
  isReplayableRequestBody,
  _resetInFlightTokenRefreshForTesting,
} from '../lib/apiClient';

function createMockUser(uid: string, getIdTokenFn: (force?: boolean) => Promise<string | null>) {
  return {
    uid,
    getIdToken: getIdTokenFn,
    stsTokenManager: {
      accessToken: 'mock-access-token',
    },
    _stopProactiveRefresh: () => {},
    _startProactiveRefresh: () => {},
  } as any;
}

function createMockResponse(status: number, ok: boolean, data: any, headersInit: Record<string, string> = {}) {
  const jsonStr = typeof data === 'string' ? data : JSON.stringify(data);
  const headers = new Headers({ 'content-type': 'application/json', ...headersInit });
  return {
    status,
    ok,
    text: async () => jsonStr,
    json: async () => (typeof data === 'string' ? JSON.parse(data) : data),
    clone: function () {
      return createMockResponse(status, ok, data, headersInit);
    },
    headers,
  } as any;
}

export async function runTokenRefreshTests() {
  console.log('================================================================================');
  console.log('Running Step A.2 — Automatic Firebase ID Token Refresh & Safe API Retry Tests');
  console.log('================================================================================\n');

  const originalFetch = globalThis.fetch;
  const originalCurrentUser = (auth as any).currentUser;

  try {
    // --------------------------------------------------------------------------
    // Test 1: Normal successful API request does not force-refresh the token
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let forceRefreshCallCount = 0;
      (auth as any).currentUser = createMockUser('user_test_1', async (force) => {
        if (force) forceRefreshCallCount++;
        return 'initial-token-1';
      });

      let fetchCallCount = 0;
      globalThis.fetch = (async (input: any, init: any) => {
        fetchCallCount++;
        const headers = new Headers(init.headers);
        assert.equal(headers.get('Authorization'), 'Bearer initial-token-1');
        return createMockResponse(200, true, { status: 'ok' });
      }) as any;

      const res = await apiFetch('/api/test-1');
      assert.equal(res.status, 200);
      assert.equal(fetchCallCount, 1, 'Expected exactly 1 fetch call');
      assert.equal(forceRefreshCallCount, 0, 'Must not force-refresh token on successful 200 request');
      console.log('✅ Test 1 passed: Normal successful request does not force-refresh token.');
    }

    // --------------------------------------------------------------------------
    // Test 2: Expired-token 401 triggers getIdToken(true)
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      const forceFlags: boolean[] = [];
      (auth as any).currentUser = createMockUser('user_test_2', async (force) => {
        forceFlags.push(Boolean(force));
        return force ? 'refreshed-token-2' : 'expired-token-2';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        if (fetchCount === 1) {
          return createMockResponse(401, false, {
            error: 'Unauthorized',
            code: 'auth/id-token-expired',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { status: 'refreshed_ok' });
      }) as any;

      const res = await apiFetch('/api/test-2');
      assert.equal(res.status, 200);
      assert.equal(forceFlags.includes(true), true, 'getIdToken(true) must be called upon expired-token 401');
      console.log('✅ Test 2 passed: Expired-token 401 triggers getIdToken(true).');
    }

    // --------------------------------------------------------------------------
    // Test 3: Successful refresh retries exactly once
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_test_3', async (force) =>
        force ? 'token-refreshed-3' : 'token-old-3'
      );

      let fetchCallCount = 0;
      globalThis.fetch = (async () => {
        fetchCallCount++;
        if (fetchCallCount === 1) {
          return createMockResponse(401, false, {
            error: 'Unauthorized',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { attempt: fetchCallCount });
      }) as any;

      const res = await apiFetch('/api/test-3');
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.attempt, 2, 'Response must be returned from retry attempt');
      assert.equal(fetchCallCount, 2, 'Must retry exactly once (1 initial + 1 retry)');
      console.log('✅ Test 3 passed: Successful refresh retries exactly once.');
    }

    // --------------------------------------------------------------------------
    // Test 4: Refreshed Authorization header replaces the old token
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_test_4', async (force) =>
        force ? 'brand-new-bearer-token' : 'stale-bearer-token'
      );

      const capturedAuthHeaders: string[] = [];
      globalThis.fetch = (async (_input: any, init: any) => {
        const headers = new Headers(init.headers);
        capturedAuthHeaders.push(headers.get('Authorization') || '');
        if (capturedAuthHeaders.length === 1) {
          return createMockResponse(401, false, {
            code: 'auth/invalid-token',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { success: true });
      }) as any;

      const res = await apiFetch('/api/test-4');
      assert.equal(res.status, 200);
      assert.equal(capturedAuthHeaders.length, 2);
      assert.equal(capturedAuthHeaders[0], 'Bearer stale-bearer-token');
      assert.equal(capturedAuthHeaders[1], 'Bearer brand-new-bearer-token');
      console.log('✅ Test 4 passed: Refreshed Authorization header replaces old token on retry.');
    }

    // --------------------------------------------------------------------------
    // Test 5: Original request method and JSON body are preserved
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_test_5', async (force) =>
        force ? 'token-5-new' : 'token-5-old'
      );

      const capturedRequests: Array<{ method: string; body: any }> = [];
      globalThis.fetch = (async (_input: any, init: any) => {
        capturedRequests.push({ method: init.method, body: init.body });
        if (capturedRequests.length === 1) {
          return createMockResponse(401, false, {
            code: 'auth/id-token-expired',
            message: 'Firebase ID token has expired.',
          });
        }
        return createMockResponse(200, true, { status: 'created' });
      }) as any;

      const payload = JSON.stringify({ item: 'recording', tags: ['work', 'planning'] });
      const res = await apiFetch('/api/test-5', {
        method: 'POST',
        body: payload,
      });

      assert.equal(res.status, 200);
      assert.equal(capturedRequests.length, 2);
      assert.equal(capturedRequests[1].method, 'POST', 'Retry must preserve POST method');
      assert.equal(capturedRequests[1].body, payload, 'Retry must preserve exact request body');
      console.log('✅ Test 5 passed: Original request method and JSON body are preserved.');
    }

    // --------------------------------------------------------------------------
    // Test 6: Original custom headers are preserved
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_test_6', async (force) =>
        force ? 'token-6-new' : 'token-6-old'
      );

      const capturedCustomHeaders: string[] = [];
      globalThis.fetch = (async (_input: any, init: any) => {
        const headers = new Headers(init.headers);
        capturedCustomHeaders.push(headers.get('x-client-trace-id') || '');
        if (capturedCustomHeaders.length === 1) {
          return createMockResponse(401, false, {
            code: 'auth/id-token-expired',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { ok: true });
      }) as any;

      const res = await apiFetch('/api/test-6', {
        headers: {
          'x-client-trace-id': 'trace-xyz-987',
        },
      });

      assert.equal(res.status, 200);
      assert.equal(capturedCustomHeaders.length, 2);
      assert.equal(capturedCustomHeaders[1], 'trace-xyz-987', 'Custom header must be preserved on retry');
      console.log('✅ Test 6 passed: Original custom headers are preserved.');
    }

    // --------------------------------------------------------------------------
    // Test 7: Non-token-related 401 does not trigger refresh
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let forceCallCount = 0;
      (auth as any).currentUser = createMockUser('user_test_7', async (force) => {
        if (force) forceCallCount++;
        return 'token-7';
      });

      let fetchCallCount = 0;
      globalThis.fetch = (async () => {
        fetchCallCount++;
        return createMockResponse(401, false, {
          error: 'Unauthorized',
          code: 'SESSION_TIMEOUT',
          message: 'Enterprise authentication session has expired (exceeded 24 hours). Please sign in again.',
        });
      }) as any;

      const res = await apiFetch('/api/test-7');
      assert.equal(res.status, 401);
      assert.equal(fetchCallCount, 1, 'Non-token 401 must not trigger retry');
      assert.equal(forceCallCount, 0, 'Non-token 401 must not force-refresh token');
      const errJson = await res.json();
      assert.equal(errJson.code, 'SESSION_TIMEOUT');
      console.log('✅ Test 7 passed: Non-token-related 401 does not trigger refresh.');
    }

    // --------------------------------------------------------------------------
    // Test 8: 403 does not trigger refresh
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let forceCallCount = 0;
      (auth as any).currentUser = createMockUser('user_test_8', async (force) => {
        if (force) forceCallCount++;
        return 'token-8';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(403, false, {
          error: 'Forbidden',
          message: 'Access denied: insufficient project permissions.',
        });
      }) as any;

      const res = await apiFetch('/api/test-8');
      assert.equal(res.status, 403);
      assert.equal(fetchCount, 1, '403 must not retry');
      assert.equal(forceCallCount, 0, '403 must not trigger token refresh');
      console.log('✅ Test 8 passed: 403 Forbidden does not trigger refresh.');
    }

    // --------------------------------------------------------------------------
    // Test 9: 500 does not trigger refresh
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let forceCallCount = 0;
      (auth as any).currentUser = createMockUser('user_test_9', async (force) => {
        if (force) forceCallCount++;
        return 'token-9';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(500, false, {
          error: 'Internal Server Error',
          message: 'Database connection failed.',
        });
      }) as any;

      const res = await apiFetch('/api/test-9');
      assert.equal(res.status, 500);
      assert.equal(fetchCount, 1, '500 must not retry');
      assert.equal(forceCallCount, 0, '500 must not trigger token refresh');
      console.log('✅ Test 9 passed: 500 Internal Server Error does not trigger refresh.');
    }

    // --------------------------------------------------------------------------
    // Test 10: Failed token refresh does not retry
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_test_10', async (force) => {
        if (force) {
          throw new Error('Network error during token refresh');
        }
        return 'token-10-expired';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/id-token-expired',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const res = await apiFetch('/api/test-10');
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'Failed refresh must not execute retry request');
      console.log('✅ Test 10 passed: Failed token refresh preserves original 401 without retry.');
    }

    // --------------------------------------------------------------------------
    // Test 11: Retry returning 401 does not trigger a second refresh
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let forceCallCount = 0;
      (auth as any).currentUser = createMockUser('user_test_11', async (force) => {
        if (force) forceCallCount++;
        return 'token-11';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        // Both initial and retry return 401
        return createMockResponse(401, false, {
          code: 'auth/invalid-token',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const res = await apiFetch('/api/test-11');
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 2, 'Must stop after exactly 1 retry');
      assert.equal(forceCallCount, 1, 'Must not force-refresh token a second time');
      console.log('✅ Test 11 passed: Retry returning 401 terminates without loop.');
    }

    // --------------------------------------------------------------------------
    // Test 12: No authenticated user means no refresh
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = null;

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/invalid-token',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const res = await apiFetch('/api/test-12');
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'Unauthenticated 401 must not trigger refresh or retry');
      console.log('✅ Test 12 passed: No authenticated user means no refresh.');
    }

    // --------------------------------------------------------------------------
    // Test 13: Account switching during refresh does not retry using wrong account
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_alice', async (force) => {
        if (force) {
          // Simulate account switch occurring during async refresh operation
          (auth as any).currentUser = createMockUser('user_bob', async () => 'bobs-token');
          return 'alices-refreshed-token';
        }
        return 'alices-initial-token';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/id-token-expired',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const res = await apiFetch('/api/test-13');
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'Cross-account replay must be aborted');
      console.log('✅ Test 13 passed: Account switching during refresh prevents replay under wrong identity.');
    }

    // --------------------------------------------------------------------------
    // Test 14: Non-replayable request bodies are not consumed or duplicated
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_test_14', async (force) =>
        force ? 'token-14-new' : 'token-14-old'
      );

      // Mock non-replayable streaming body
      const streamingBody = {
        getReader: () => ({ read: async () => ({ done: true, value: undefined }) }),
      };

      assert.equal(isReplayableRequestBody(streamingBody, '/api/stream'), false);

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/id-token-expired',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const res = await apiFetch('/api/test-14', {
        method: 'POST',
        body: streamingBody as any,
      });

      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'Non-replayable streaming body must fail safe without retry');
      console.log('✅ Test 14 passed: Non-replayable request bodies fail safely without consumption.');
    }

    // --------------------------------------------------------------------------
    // Test 15: Concurrent expired-token requests do not cause uncontrolled refresh loops
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let sharedForcedRefreshCount = 0;
      (auth as any).currentUser = createMockUser('user_concurrent', async (force) => {
        if (force) {
          sharedForcedRefreshCount++;
          // Simulate 30ms latency for token endpoint
          await new Promise((resolve) => setTimeout(resolve, 30));
          return 'shared-refreshed-token';
        }
        return 'stale-token';
      });

      let totalFetchCalls = 0;
      globalThis.fetch = (async (_input: any, init: any) => {
        totalFetchCalls++;
        const headers = new Headers(init.headers);
        if (headers.get('Authorization') === 'Bearer stale-token') {
          return createMockResponse(401, false, {
            code: 'auth/id-token-expired',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { success: true, auth: headers.get('Authorization') });
      }) as any;

      // Launch 3 concurrent requests that all get 401 on their initial call
      const [res1, res2, res3] = await Promise.all([
        apiFetch('/api/concurrent-1'),
        apiFetch('/api/concurrent-2'),
        apiFetch('/api/concurrent-3'),
      ]);

      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      assert.equal(res3.status, 200);

      // Verify coalescing: exactly 1 forced refresh occurred across all 3 concurrent requests
      assert.equal(sharedForcedRefreshCount, 1, 'Concurrent requests must coalesce into a single forced refresh');
      // Total fetch calls: 3 initial + 3 retried = 6
      assert.equal(totalFetchCalls, 6, 'Total fetch calls must be 3 initial + 3 retries');
      console.log('✅ Test 15 passed: Concurrent expired-token requests coalesce into 1 shared refresh.');
    }

    // --------------------------------------------------------------------------
    // Supplementary Unit Checks: isFirebaseTokenAuthError allowlist
    // --------------------------------------------------------------------------
    {
      assert.equal(isFirebaseTokenAuthError({ code: 'auth/id-token-expired' }), true);
      assert.equal(isFirebaseTokenAuthError({ code: 'auth/id-token-revoked' }), true);
      assert.equal(isFirebaseTokenAuthError({ code: 'auth/invalid-token' }), true);
      assert.equal(isFirebaseTokenAuthError({ code: 'auth/user-token-revoked' }), true);
      assert.equal(isFirebaseTokenAuthError({ message: 'Invalid, expired, or revoked authentication token.' }), true);
      assert.equal(isFirebaseTokenAuthError({ message: 'Firebase ID token has expired.' }), true);

      // Must reject non-token errors & overly broad codes
      assert.equal(isFirebaseTokenAuthError({ code: 'auth/argument-error' }), false);
      assert.equal(isFirebaseTokenAuthError({ code: 'SESSION_TIMEOUT' }), false);
      assert.equal(isFirebaseTokenAuthError({ message: 'User not authenticated' }), false);
      assert.equal(isFirebaseTokenAuthError({ message: 'Missing or invalid Authorization header' }), false);
      assert.equal(isFirebaseTokenAuthError(null), false);
      assert.equal(isFirebaseTokenAuthError('error string'), false);
      console.log('✅ Unit check passed: isFirebaseTokenAuthError allowlist correctly partitioned.');
    }

    // ==========================================================================
    // STEP A.2A: Targeted Hardening Verification
    // ==========================================================================

    // --------------------------------------------------------------------------
    // Step A.2A Test 1: auth/argument-error does not refresh or retry
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      let forceCallCount = 0;
      (auth as any).currentUser = createMockUser('user_arg_err', async (force) => {
        if (force) forceCallCount++;
        return 'token-arg-err';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/argument-error',
          message: 'Firebase ID token has invalid formatting.',
        });
      }) as any;

      const res = await apiFetch('/api/test-arg-err');
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'auth/argument-error must not trigger retry');
      assert.equal(forceCallCount, 0, 'auth/argument-error must not trigger token refresh');
      console.log('✅ Step A.2A Test 1 passed: auth/argument-error does not refresh or retry.');
    }

    // --------------------------------------------------------------------------
    // Step A.2A Test 2: Request with existing Authorization header receives refreshed token
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_req_auth', async (force) =>
        force ? 'refreshed-token-req' : 'stale-token-req'
      );

      const capturedAuth: string[] = [];
      globalThis.fetch = (async (input: any, init: any) => {
        const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : {}));
        capturedAuth.push(headers.get('Authorization') || '');
        if (capturedAuth.length === 1) {
          return createMockResponse(401, false, {
            code: 'auth/id-token-expired',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { success: true });
      }) as any;

      const req = new Request('http://localhost:3000/api/req-auth-test', {
        headers: { Authorization: 'Bearer stale-token-req' },
      });

      const res = await apiFetch(req);
      assert.equal(res.status, 200);
      assert.equal(capturedAuth.length, 2);
      assert.equal(capturedAuth[0], 'Bearer stale-token-req');
      assert.equal(capturedAuth[1], 'Bearer refreshed-token-req');
      console.log('✅ Step A.2A Test 2 passed: Request input receives refreshed Authorization token on retry.');
    }

    // --------------------------------------------------------------------------
    // Step A.2A Test 3: Original custom headers survive retry when supplied through Request
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_req_headers', async (force) =>
        force ? 'refreshed-token-h' : 'stale-token-h'
      );

      const capturedTraceIds: string[] = [];
      globalThis.fetch = (async (input: any, init: any) => {
        const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : {}));
        capturedTraceIds.push(headers.get('x-request-trace-id') || '');
        if (capturedTraceIds.length === 1) {
          return createMockResponse(401, false, {
            code: 'auth/id-token-expired',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { success: true });
      }) as any;

      const req = new Request('http://localhost:3000/api/req-custom-headers', {
        headers: {
          'x-request-trace-id': 'trace-req-555',
        },
      });

      const res = await apiFetch(req);
      assert.equal(res.status, 200);
      assert.equal(capturedTraceIds.length, 2);
      assert.equal(capturedTraceIds[0], 'trace-req-555');
      assert.equal(capturedTraceIds[1], 'trace-req-555', 'Custom header on Request must survive retry');
      console.log('✅ Step A.2A Test 3 passed: Custom headers on Request input survive retry.');
    }

    // --------------------------------------------------------------------------
    // Step A.2A Test 4: Request method and replayable body are preserved
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_req_post', async (force) =>
        force ? 'refreshed-token-post' : 'stale-token-post'
      );

      const capturedMethods: string[] = [];
      const capturedBodies: string[] = [];
      globalThis.fetch = (async (input: any, init: any) => {
        capturedMethods.push(init?.method || (input instanceof Request ? input.method : 'GET'));
        let bodyText = init?.body || '';
        if (!bodyText && input instanceof Request) {
          bodyText = await input.text();
        }
        capturedBodies.push(bodyText);
        if (capturedMethods.length === 1) {
          return createMockResponse(401, false, {
            code: 'auth/id-token-expired',
            message: 'Invalid, expired, or revoked authentication token.',
          });
        }
        return createMockResponse(200, true, { created: true });
      }) as any;

      const postBody = JSON.stringify({ item: 'recording_clip', durationSeconds: 42 });
      const req = new Request('http://localhost:3000/api/req-body-test', {
        method: 'POST',
        body: postBody,
        headers: { 'Content-Type': 'application/json' },
      });

      const res = await apiFetch(req);
      assert.equal(res.status, 200);
      assert.equal(capturedMethods.length, 2);
      assert.equal(capturedMethods[0], 'POST');
      assert.equal(capturedMethods[1], 'POST', 'POST method must be preserved on retry');
      assert.equal(capturedBodies[0], postBody);
      assert.equal(capturedBodies[1], postBody, 'Replayable Request body must be preserved on retry');
      console.log('✅ Step A.2A Test 4 passed: Request method and replayable body are preserved.');
    }

    // --------------------------------------------------------------------------
    // Step A.2A Test 5: Consumed or non-replayable Request is not retried
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_consumed_req', async (force) =>
        force ? 'refreshed-token-c' : 'stale-token-c'
      );

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/id-token-expired',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const req = new Request('http://localhost:3000/api/req-consumed', {
        method: 'POST',
        body: 'already consumed payload',
      });
      // Consume body before calling apiFetch
      await req.text();
      assert.equal(req.bodyUsed, true);

      const res = await apiFetch(req);
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'Consumed Request must not be retried');
      console.log('✅ Step A.2A Test 5 passed: Consumed or non-replayable Request is not retried.');
    }

    // --------------------------------------------------------------------------
    // Step A.2A Test 6: Account switching still prevents replay on Request inputs
    // --------------------------------------------------------------------------
    {
      _resetInFlightTokenRefreshForTesting();
      (auth as any).currentUser = createMockUser('user_req_alice', async (force) => {
        if (force) {
          (auth as any).currentUser = createMockUser('user_req_bob', async () => 'bobs-token');
          return 'alices-refreshed-token';
        }
        return 'alices-stale-token';
      });

      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount++;
        return createMockResponse(401, false, {
          code: 'auth/id-token-expired',
          message: 'Invalid, expired, or revoked authentication token.',
        });
      }) as any;

      const req = new Request('http://localhost:3000/api/req-account-switch');
      const res = await apiFetch(req);
      assert.equal(res.status, 401);
      assert.equal(fetchCount, 1, 'Account switch during refresh must abort retry on Request input');
      console.log('✅ Step A.2A Test 6 passed: Account switching prevents replay on Request inputs.');
    }

    console.log('\n🎉 ALL Step A.2 and Step A.2A SPECIFICATIONS PASSED (21/21)!');
  } finally {
    globalThis.fetch = originalFetch;
    (auth as any).currentUser = originalCurrentUser;
    _resetInFlightTokenRefreshForTesting();
  }
}

// Run when executed directly
runTokenRefreshTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Token refresh test failed:', err);
    process.exit(1);
  });
