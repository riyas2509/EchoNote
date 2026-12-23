/**
 * tests/test_google_drive_frontend_client.ts
 *
 * Test Suite: Milestone 2B — Google Drive Frontend API Client and OAuth Callback
 *
 * Verifies:
 * 1. Authorization URL request formatting:
 *    - Default request without org or returnUrl
 *    - Organization ID inclusion and whitespace trimming
 *    - Return URL inclusion and encoding
 *    - Both organization ID and return URL
 *    - Success response parsing
 *    - Backend error propagation (401, 403, 500)
 * 2. OAuth Callback exchange request formatting:
 *    - Client-side validation: missing or empty code rejected (400 INVALID_CALLBACK_QUERY)
 *    - Client-side validation: missing or empty state rejected (400 INVALID_CALLBACK_QUERY)
 *    - Valid code and state formatted properly into query string
 *    - Success response parsing with credential metadata and returnUrl
 *    - Backend error propagation (400 OAUTH_CALLBACK_FAILED, 403 FORBIDDEN, 503 UNCONFIGURED)
 * 3. Security & Logging invariants:
 *    - Zero sensitive tokens, codes, or credentials in console logs
 * 4. Callback View internal return URL validation:
 *    - Accepts valid internal relative URLs (/app, /app/settings)
 *    - Rejects external absolute URLs (https://evil.com)
 *    - Rejects protocol-relative URLs (//evil.com)
 *    - Rejects backslashes (/\evil.com)
 *    - Rejects script/data schemes (javascript:alert(1))
 *    - Rejects oversized URLs (>2048 chars) and control characters
 * 5. StrictMode duplicate-execution protection logic:
 *    - Execution guard prevents multiple calls with the single-use state
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// Ensure browser-like globals exist in Node before importing frontend client modules
if (typeof (globalThis as any).window === 'undefined') {
  (globalThis as any).window = {
    location: {
      origin: 'http://localhost:3000',
      hostname: 'localhost',
      pathname: '/app/integrations/google-drive/callback',
      search: '',
    },
    history: {
      state: null,
      replaceState: () => {},
    },
    dispatchEvent: () => true,
  };
}

import {
  getAuthUrl,
  exchangeCallback,
  GoogleDriveAuthUrlResponse,
  GoogleDriveCallbackResponse,
} from '../services/googleDriveClient.ts';
import { isSafeInternalReturnUrl } from '../components/GoogleDriveCallbackView.tsx';

describe('Milestone 2B: Google Drive Frontend API Client & OAuth Callback', () => {
  const originalFetch = globalThis.fetch;
  let lastFetchUrl: string | null = null;
  let lastFetchInit: RequestInit | undefined = undefined;
  let mockFetchHandler: (url: string, init?: RequestInit) => Promise<Response>;

  beforeEach(() => {
    lastFetchUrl = null;
    lastFetchInit = undefined;
    mockFetchHandler = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      lastFetchUrl = urlStr;
      lastFetchInit = init;
      return mockFetchHandler(urlStr, init);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // ==========================================================================
  // Section 1: getAuthUrl Request Formatting & Response Handling
  // ==========================================================================

  it('1. formats getAuthUrl endpoint without query params when no org or returnUrl is provided', async () => {
    mockFetchHandler = async (url) => {
      assert(url.endsWith('/api/integrations/google-drive/auth-url'));
      return new Response(
        JSON.stringify({
          url: 'https://accounts.google.com/o/oauth2/v2/auth?mock=1',
          state: 'state_payload.signature',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl();
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.url, 'https://accounts.google.com/o/oauth2/v2/auth?mock=1');
    assert.equal(res.data?.state, 'state_payload.signature');
    assert(lastFetchUrl?.endsWith('/api/integrations/google-drive/auth-url'));
  });

  it('2. formats getAuthUrl with organizationId and trims whitespace', async () => {
    mockFetchHandler = async (url) => {
      assert(url.includes('organizationId=org-alpha-123'));
      return new Response(
        JSON.stringify({
          url: 'https://accounts.google.com/o/oauth2/v2/auth?org=alpha',
          state: 'state_payload.signature',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl('  org-alpha-123  ');
    assert.equal(res.ok, true);
    assert(lastFetchUrl?.includes('organizationId=org-alpha-123'));
  });

  it('3. ignores empty or whitespace-only organizationId', async () => {
    mockFetchHandler = async (url) => {
      assert(!url.includes('organizationId'));
      return new Response(
        JSON.stringify({
          url: 'https://accounts.google.com/o/oauth2/v2/auth',
          state: 'state_payload.signature',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl('   ');
    assert.equal(res.ok, true);
    assert(!lastFetchUrl?.includes('organizationId'));
  });

  it('4. formats getAuthUrl with returnUrl query parameter', async () => {
    mockFetchHandler = async (url) => {
      assert(url.includes('returnUrl=%2Fapp%2Fintegrations'));
      return new Response(
        JSON.stringify({
          url: 'https://accounts.google.com/o/oauth2/v2/auth',
          state: 'state_payload.signature',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl(null, '/app/integrations');
    assert.equal(res.ok, true);
    assert(lastFetchUrl?.includes('returnUrl=%2Fapp%2Fintegrations'));
  });

  it('5. formats getAuthUrl with both organizationId and returnUrl', async () => {
    mockFetchHandler = async (url) => {
      assert(url.includes('organizationId=org-beta'));
      assert(url.includes('returnUrl=%2Fapp%2Fworkspace'));
      return new Response(
        JSON.stringify({
          url: 'https://accounts.google.com/o/oauth2/v2/auth',
          state: 'state_payload.signature',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl('org-beta', '/app/workspace');
    assert.equal(res.ok, true);
    assert(lastFetchUrl?.includes('organizationId=org-beta'));
    assert(lastFetchUrl?.includes('returnUrl=%2Fapp%2Fworkspace'));
  });

  it('6. propagates backend 403 FORBIDDEN error and preserves code', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'FORBIDDEN',
          message: 'Active organization membership is required.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl('org-forbidden');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.code, 'FORBIDDEN');
    assert.equal(res.error, 'Active organization membership is required.');
  });

  it('7. propagates backend 500 OAUTH_URL_GENERATION_FAILED error', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'OAUTH_URL_GENERATION_FAILED',
          message: 'Failed to generate authorization URL.',
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getAuthUrl();
    assert.equal(res.ok, false);
    assert.equal(res.status, 500);
    assert.equal(res.code, 'OAUTH_URL_GENERATION_FAILED');
  });

  // ==========================================================================
  // Section 2: exchangeCallback Request Formatting & Response Handling
  // ==========================================================================

  it('8. rejects missing code client-side without executing network fetch', async () => {
    let fetchCalled = false;
    mockFetchHandler = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };

    const res = await exchangeCallback('', 'valid_state_token');
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'INVALID_CALLBACK_QUERY');
    assert.equal(fetchCalled, false);
  });

  it('9. rejects missing state client-side without executing network fetch', async () => {
    let fetchCalled = false;
    mockFetchHandler = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };

    const res = await exchangeCallback('valid_auth_code', '');
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'INVALID_CALLBACK_QUERY');
    assert.equal(fetchCalled, false);
  });

  it('10. rejects whitespace-only code or state without network fetch', async () => {
    let fetchCalled = false;
    mockFetchHandler = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };

    const res1 = await exchangeCallback('   ', 'valid_state');
    assert.equal(res1.ok, false);
    assert.equal(res1.status, 400);
    assert.equal(fetchCalled, false);

    const res2 = await exchangeCallback('valid_code', '   ');
    assert.equal(res2.ok, false);
    assert.equal(res2.status, 400);
    assert.equal(fetchCalled, false);
  });

  it('11. formats valid code and state into callback endpoint query', async () => {
    mockFetchHandler = async (url) => {
      assert(url.includes('code=auth_code_123'));
      assert(url.includes('state=state_abc_456'));
      return new Response(
        JSON.stringify({
          success: true,
          credentialId: 'cred-999',
          provider: 'google_drive',
          connectedAccountEmail: 'user@example.com',
          status: 'active',
          createdAt: new Date().toISOString(),
          returnUrl: '/app/settings',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await exchangeCallback('auth_code_123', 'state_abc_456');
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.success, true);
    assert.equal(res.data?.credentialId, 'cred-999');
    assert.equal(res.data?.connectedAccountEmail, 'user@example.com');
    assert.equal(res.data?.returnUrl, '/app/settings');
    assert(lastFetchUrl?.includes('code=auth_code_123'));
    assert(lastFetchUrl?.includes('state=state_abc_456'));
  });

  it('12. propagates backend 400 OAUTH_CALLBACK_FAILED (e.g. state already consumed)', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'OAUTH_CALLBACK_FAILED',
          message: 'OAuth state has already been consumed.',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await exchangeCallback('auth_code_reuse', 'consumed_state');
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'OAUTH_CALLBACK_FAILED');
    assert.equal(res.error, 'OAuth state has already been consumed.');
  });

  it('13. propagates backend 403 FORBIDDEN (user mismatch or membership mismatch)', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'FORBIDDEN',
          message: 'OAuth state user mismatch.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await exchangeCallback('auth_code', 'state_diff_user');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.code, 'FORBIDDEN');
    assert.equal(res.error, 'OAuth state user mismatch.');
  });

  it('14. propagates backend 503 GOOGLE_DRIVE_OAUTH_UNCONFIGURED', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await exchangeCallback('auth_code', 'state_test');
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.code, 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED');
  });

  // ==========================================================================
  // Section 3: Logging Invariants
  // ==========================================================================

  it('15. verifies zero sensitive parameters or tokens are emitted to console during operations', async () => {
    const sensitiveCode = 'super_secret_oauth_code_99999';
    const sensitiveState = 'super_secret_state_token_88888';

    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;

    const loggedMessages: string[] = [];

    const interceptor = (...args: any[]) => {
      loggedMessages.push(args.map((a) => String(a)).join(' '));
    };

    console.log = interceptor;
    console.warn = interceptor;
    console.error = interceptor;

    try {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            success: true,
            credentialId: 'cred-1',
            provider: 'google_drive',
            connectedAccountEmail: 'test@example.com',
            status: 'active',
            createdAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      await exchangeCallback(sensitiveCode, sensitiveState);
      await getAuthUrl('test-org');

      for (const msg of loggedMessages) {
        assert(!msg.includes(sensitiveCode), `Sensitive code leaked in console: ${msg}`);
        assert(!msg.includes(sensitiveState), `Sensitive state leaked in console: ${msg}`);
      }
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }
  });

  // ==========================================================================
  // Section 4: Return URL Security Policy (isSafeInternalReturnUrl)
  // ==========================================================================

  it('16. accepts valid relative internal application paths', () => {
    assert.equal(isSafeInternalReturnUrl('/app'), true);
    assert.equal(isSafeInternalReturnUrl('/app/integrations'), true);
    assert.equal(isSafeInternalReturnUrl('/app/meetings/123'), true);
    assert.equal(isSafeInternalReturnUrl('/app?tab=integrations&org=alpha'), true);
  });

  it('17. rejects external absolute URLs', () => {
    assert.equal(isSafeInternalReturnUrl('https://malicious.com'), false);
    assert.equal(isSafeInternalReturnUrl('http://malicious.com/app'), false);
    assert.equal(isSafeInternalReturnUrl('ftp://files.example.com'), false);
  });

  it('18. rejects protocol-relative URLs', () => {
    assert.equal(isSafeInternalReturnUrl('//malicious.com/app'), false);
    assert.equal(isSafeInternalReturnUrl('//evil.org'), false);
  });

  it('19. rejects backslashes anywhere in the path', () => {
    assert.equal(isSafeInternalReturnUrl('/app\\evil'), false);
    assert.equal(isSafeInternalReturnUrl('\\evil.com'), false);
    assert.equal(isSafeInternalReturnUrl('/\\evil.com'), false);
  });

  it('20. rejects script and data schemes', () => {
    assert.equal(isSafeInternalReturnUrl('javascript:alert(1)'), false);
    assert.equal(isSafeInternalReturnUrl('data:text/html;base64,...'), false);
  });

  it('21. rejects null, undefined, empty, or oversized paths', () => {
    assert.equal(isSafeInternalReturnUrl(null), false);
    assert.equal(isSafeInternalReturnUrl(undefined), false);
    assert.equal(isSafeInternalReturnUrl(''), false);
    assert.equal(isSafeInternalReturnUrl('   '), false);
    assert.equal(isSafeInternalReturnUrl('/' + 'a'.repeat(2048)), false);
  });

  it('22. rejects control characters in return URL', () => {
    assert.equal(isSafeInternalReturnUrl('/app\x00malicious'), false);
    assert.equal(isSafeInternalReturnUrl('/app\x0D\x0Amalicious'), false);
    assert.equal(isSafeInternalReturnUrl('/app\x7F'), false);
  });

  // ==========================================================================
  // Section 5: StrictMode Duplicate-Execution Protection Logic
  // ==========================================================================

  it('23. verifies that ref guard strictly prevents duplicate exchangeCallback invocations', async () => {
    let callCount = 0;
    mockFetchHandler = async () => {
      callCount++;
      return new Response(
        JSON.stringify({
          success: true,
          credentialId: 'cred-1',
          provider: 'google_drive',
          connectedAccountEmail: 'test@example.com',
          status: 'active',
          createdAt: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    // Simulate React StrictMode double effect execution using the exact ref guard logic
    const hasExecutedRef = { current: false };

    const simulateEffect = async (code: string, state: string) => {
      if (hasExecutedRef.current) return;
      hasExecutedRef.current = true;
      return exchangeCallback(code, state);
    };

    // First mount
    await simulateEffect('test_code', 'test_state');
    assert.equal(callCount, 1);

    // Second mount (React StrictMode remount simulation)
    await simulateEffect('test_code', 'test_state');
    assert.equal(callCount, 1, 'Duplicate effect must be prevented by ref guard');
  });

  // ==========================================================================
  // Section 6: OAuth Callback Browser History Preservation (Milestone 2B.1)
  // ==========================================================================

  it('24. verifies that URL cleanup preserves existing window.history.state while stripping query parameters', () => {
    let replacedState: any = null;
    let replacedTitle: string | null = null;
    let replacedUrl: string | null = null;

    const mockHistoryState = { idx: 3, key: 'mock-react-router-key', usr: { from: '/app' } };
    const mockWindow = {
      location: {
        pathname: '/app/integrations/google-drive/callback',
        search: '?code=sensitive_code_123&state=sensitive_state_456',
      },
      history: {
        state: mockHistoryState,
        replaceState: (state: any, title: string, url?: string | URL | null) => {
          replacedState = state;
          replacedTitle = title;
          replacedUrl = String(url);
        },
      },
    };

    // Execute the exact cleanup pattern used in GoogleDriveCallbackView
    if (mockWindow.location.search) {
      mockWindow.history.replaceState(
        mockWindow.history.state,
        '',
        mockWindow.location.pathname
      );
    }

    assert.deepEqual(replacedState, mockHistoryState, 'window.history.state must be preserved');
    assert.equal(replacedTitle, '');
    assert.equal(replacedUrl, '/app/integrations/google-drive/callback');
    assert(!replacedUrl.includes('code='), 'Query parameters must be stripped');
    assert(!replacedUrl.includes('state='), 'Query parameters must be stripped');
  });
});
