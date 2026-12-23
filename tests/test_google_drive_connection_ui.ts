/**
 * tests/test_google_drive_connection_ui.ts
 *
 * Test Suite: Milestone 2C.1 — Google Drive Frontend API Client Extension
 *
 * Verifies all 15 required client specifications:
 * 1. Status request without organization ID (`GET /api/integrations/google-drive/status`)
 * 2. Status request with organization ID (`?organizationId=org-123`)
 * 3. Trimming organization ID whitespace
 * 4. Omitting whitespace-only organization ID
 * 5. Successful status response parsing (`connected: true`, credential metadata)
 * 6. Multiple credentials in a status response
 * 7. Status endpoint error propagation (e.g. 403 FORBIDDEN, 500)
 * 8. Disconnect request method and URL (`DELETE /api/integrations/google-drive/credentials/:id`)
 * 9. Credential ID URL encoding (e.g. `cred/special:1` encoded)
 * 10. Disconnect with organization ID query parameter
 * 11. Disconnect without organization ID query parameter
 * 12. Invalid, empty, or whitespace-only credential ID rejected locally without fetch
 * 13. Successful disconnect response parsing (`success: true, status: 'revoked'`)
 * 14. Backend 403, 404, and 503 error propagation
 * 15. Zero sensitive credentials, codes, or tokens emitted to console logs
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// Ensure browser-like globals exist in Node before importing frontend client
if (typeof (globalThis as any).window === 'undefined') {
  (globalThis as any).window = {
    location: {
      origin: 'http://localhost:3000',
      hostname: 'localhost',
      pathname: '/app',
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
  getConnectionStatus,
  disconnectCredential,
  GoogleDriveConnectionStatusResponse,
  GoogleDriveDisconnectResponse,
} from '../services/googleDriveClient.ts';

describe('Milestone 2C.1: Google Drive Frontend API Client Extension', () => {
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
  // Section 1: getConnectionStatus Tests (Items 1 - 7)
  // ==========================================================================

  it('1. formats status request without organization ID', async () => {
    mockFetchHandler = async (url, init) => {
      assert.equal(init?.method, 'GET');
      assert(url.endsWith('/api/integrations/google-drive/status'));
      assert(!url.includes('organizationId'));
      return new Response(
        JSON.stringify({
          connected: false,
          provider: 'google_drive',
          organizationId: null,
          credentials: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus();
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.connected, false);
    assert.equal(res.data?.organizationId, null);
    assert.deepEqual(res.data?.credentials, []);
  });

  it('2. formats status request with organization ID', async () => {
    mockFetchHandler = async (url, init) => {
      assert.equal(init?.method, 'GET');
      assert(url.includes('/api/integrations/google-drive/status?organizationId=org_corps_456'));
      return new Response(
        JSON.stringify({
          connected: true,
          provider: 'google_drive',
          organizationId: 'org_corps_456',
          credentials: [
            {
              id: 'cred_1',
              provider: 'google_drive',
              connectedAccountEmail: 'lead@corp.com',
              status: 'active',
              createdAt: '2026-11-24T12:00:00Z',
              lastRefreshedAt: null,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus('org_corps_456');
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.connected, true);
    assert.equal(res.data?.organizationId, 'org_corps_456');
    assert.equal(res.data?.credentials.length, 1);
  });

  it('3. trims organization ID before appending to query', async () => {
    mockFetchHandler = async (url) => {
      assert(url.includes('organizationId=org_padded'));
      assert(!url.includes(' '));
      return new Response(
        JSON.stringify({
          connected: false,
          provider: 'google_drive',
          organizationId: 'org_padded',
          credentials: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus('   org_padded   ');
    assert.equal(res.ok, true);
  });

  it('4. omits whitespace-only organization ID from status request', async () => {
    mockFetchHandler = async (url) => {
      assert(!url.includes('organizationId'));
      assert(url.endsWith('/api/integrations/google-drive/status'));
      return new Response(
        JSON.stringify({
          connected: false,
          provider: 'google_drive',
          organizationId: null,
          credentials: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus('      ');
    assert.equal(res.ok, true);
    assert(!lastFetchUrl?.includes('organizationId'));
  });

  it('5. successfully parses status response with single connected credential', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          connected: true,
          provider: 'google_drive',
          organizationId: 'org_123',
          credentials: [
            {
              id: 'cred_primary',
              provider: 'google_drive',
              connectedAccountEmail: 'user@workspace.com',
              status: 'active',
              createdAt: '2026-11-20T10:00:00.000Z',
              lastRefreshedAt: '2026-11-24T08:00:00.000Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus('org_123');
    assert.equal(res.ok, true);
    assert.equal(res.data?.connected, true);
    assert.equal(res.data?.credentials[0].id, 'cred_primary');
    assert.equal(res.data?.credentials[0].connectedAccountEmail, 'user@workspace.com');
    assert.equal(res.data?.credentials[0].status, 'active');
    assert.equal(res.data?.credentials[0].lastRefreshedAt, '2026-11-24T08:00:00.000Z');
  });

  it('6. successfully parses status response with multiple credentials', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          connected: true,
          provider: 'google_drive',
          organizationId: 'org_multi',
          credentials: [
            {
              id: 'cred_1',
              provider: 'google_drive',
              connectedAccountEmail: 'first@corp.com',
              status: 'active',
              createdAt: '2026-11-01T10:00:00.000Z',
              lastRefreshedAt: null,
            },
            {
              id: 'cred_2',
              provider: 'google_drive',
              connectedAccountEmail: 'second@corp.com',
              status: 'active',
              createdAt: '2026-11-15T12:00:00.000Z',
              lastRefreshedAt: '2026-11-24T00:00:00.000Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus('org_multi');
    assert.equal(res.ok, true);
    assert.equal(res.data?.connected, true);
    assert.equal(res.data?.credentials.length, 2);
    assert.equal(res.data?.credentials[0].connectedAccountEmail, 'first@corp.com');
    assert.equal(res.data?.credentials[1].connectedAccountEmail, 'second@corp.com');
  });

  it('7. propagates status endpoint errors and preserves error codes and messages', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'FORBIDDEN',
          message: 'Active organization membership is required.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await getConnectionStatus('org_suspended');
    assert.equal(res.ok, false);
    assert.equal(res.status, 403);
    assert.equal(res.code, 'FORBIDDEN');
    assert.equal(res.error, 'Active organization membership is required.');
  });

  // ==========================================================================
  // Section 2: disconnectCredential Tests (Items 8 - 14)
  // ==========================================================================

  it('8. formats disconnect request with DELETE method and correct path', async () => {
    mockFetchHandler = async (url, init) => {
      assert.equal(init?.method, 'DELETE');
      assert(url.endsWith('/api/integrations/google-drive/credentials/cred_abc123'));
      return new Response(
        JSON.stringify({
          success: true,
          status: 'revoked',
          credentialId: 'cred_abc123',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await disconnectCredential('cred_abc123');
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.success, true);
    assert.equal(res.data?.status, 'revoked');
    assert.equal(res.data?.credentialId, 'cred_abc123');
  });

  it('9. properly URL-encodes credential ID in disconnect path', async () => {
    mockFetchHandler = async (url, init) => {
      assert.equal(init?.method, 'DELETE');
      assert(url.includes('/credentials/cred%2Fspecial%3A1'));
      return new Response(
        JSON.stringify({
          success: true,
          status: 'revoked',
          credentialId: 'cred/special:1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await disconnectCredential('cred/special:1');
    assert.equal(res.ok, true);
    assert(lastFetchUrl?.includes('/credentials/cred%2Fspecial%3A1'));
  });

  it('10. includes organization ID query parameter on disconnect', async () => {
    mockFetchHandler = async (url, init) => {
      assert.equal(init?.method, 'DELETE');
      assert(url.includes('/credentials/cred_99?organizationId=org_target_88'));
      return new Response(
        JSON.stringify({
          success: true,
          status: 'revoked',
          credentialId: 'cred_99',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await disconnectCredential('cred_99', '  org_target_88  ');
    assert.equal(res.ok, true);
    assert(lastFetchUrl?.includes('organizationId=org_target_88'));
  });

  it('11. omits organization ID on disconnect when null or whitespace-only', async () => {
    mockFetchHandler = async (url) => {
      assert(!url.includes('organizationId'));
      return new Response(
        JSON.stringify({
          success: true,
          status: 'revoked',
          credentialId: 'cred_personal',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res1 = await disconnectCredential('cred_personal', null);
    assert.equal(res1.ok, true);
    assert(!lastFetchUrl?.includes('organizationId'));

    const res2 = await disconnectCredential('cred_personal', '   ');
    assert.equal(res2.ok, true);
    assert(!lastFetchUrl?.includes('organizationId'));
  });

  it('12. rejects empty or whitespace-only credential ID locally without network fetch', async () => {
    let fetchCalled = false;
    mockFetchHandler = async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };

    const res1 = await disconnectCredential('');
    assert.equal(res1.ok, false);
    assert.equal(res1.status, 400);
    assert.equal(res1.code, 'INVALID_CREDENTIAL_ID');
    assert.equal(res1.error, 'Credential ID is required.');
    assert.equal(fetchCalled, false);

    const res2 = await disconnectCredential('    ');
    assert.equal(res2.ok, false);
    assert.equal(res2.status, 400);
    assert.equal(res2.code, 'INVALID_CREDENTIAL_ID');
    assert.equal(fetchCalled, false);
  });

  it('13. parses successful disconnect response', async () => {
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          success: true,
          status: 'revoked',
          credentialId: 'cred_target',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await disconnectCredential('cred_target', 'org_1');
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.success, true);
    assert.equal(res.data?.status, 'revoked');
    assert.equal(res.data?.credentialId, 'cred_target');
  });

  it('14. propagates backend 403, 404, and 503 errors on disconnect', async () => {
    // 403 FORBIDDEN (Permission check failed)
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'FORBIDDEN',
          message: 'You do not have permission to disconnect this credential.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res403 = await disconnectCredential('cred_forbidden', 'org_1');
    assert.equal(res403.ok, false);
    assert.equal(res403.status, 403);
    assert.equal(res403.code, 'FORBIDDEN');
    assert.equal(res403.error, 'You do not have permission to disconnect this credential.');

    // 404 NOT_FOUND (Foreign tenant existence masking)
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'NOT_FOUND',
          message: 'Credential not found.',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res404 = await disconnectCredential('cred_foreign', 'org_1');
    assert.equal(res404.ok, false);
    assert.equal(res404.status, 404);
    assert.equal(res404.code, 'NOT_FOUND');

    // 503 GOOGLE_DRIVE_OAUTH_UNCONFIGURED
    mockFetchHandler = async () => {
      return new Response(
        JSON.stringify({
          error: 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED',
          message: 'Google Drive OAuth integration is not configured on this server.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res503 = await disconnectCredential('cred_unconf');
    assert.equal(res503.ok, false);
    assert.equal(res503.status, 503);
    assert.equal(res503.code, 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED');
  });

  // ==========================================================================
  // Section 3: Logging Invariants (Item 15)
  // ==========================================================================

  it('15. verifies zero sensitive tokens or credentials are leaked to console logs', async () => {
    const sensitiveCredId = 'secret_credential_token_value_777';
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
            status: 'revoked',
            credentialId: sensitiveCredId,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      await disconnectCredential(sensitiveCredId, 'org_test');
      await getConnectionStatus('org_test');

      for (const msg of loggedMessages) {
        assert(!msg.includes(sensitiveCredId), `Sensitive credential ID leaked in logs: ${msg}`);
      }
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }
  });
});
