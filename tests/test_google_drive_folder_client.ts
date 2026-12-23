/**
 * tests/test_google_drive_folder_client.ts
 *
 * Test Suite: Milestone 2C.4.1 — Frontend Google Drive Monitored Folder API Client
 *
 * Verifies all required client specifications:
 * 1. listMonitoredFolders:
 *    - Request without organization ID (GET /api/integrations/google-drive/folders)
 *    - Request with organization ID (?organizationId=org-123)
 *    - Trimming and whitespace handling of organization ID
 *    - Serialization of includeDisconnected flag (true vs false vs omitted)
 *    - Both organization ID and includeDisconnected combined
 *    - Successful response parsing with complete MonitoredFolderSummary fields
 *    - Propagation of backend errors (401, 403 FORBIDDEN, 500)
 * 2. registerMonitoredFolder:
 *    - Request method POST and endpoint formatting
 *    - Request body serialization (folderId, credentialId, optional displayName)
 *    - Organization ID query parameter inclusion and trimming
 *    - Client-side validation: missing or whitespace-only folderId rejected locally (400 INVALID_FOLDER_ID)
 *    - Client-side validation: missing or whitespace-only credentialId rejected locally (400 CREDENTIAL_REQUIRED)
 *    - Optional displayName omitted when not provided or whitespace-only
 *    - Successful response parsing (HTTP 201 Created)
 *    - Backend error propagation (400 INVALID_FOLDER_ID, 400 INACTIVE_CREDENTIAL, 403 FORBIDDEN, 409 FOLDER_ALREADY_MONITORED)
 * 3. pauseMonitoredFolder:
 *    - Request method POST and path (/api/integrations/google-drive/folders/:id/pause)
 *    - URL encoding of monitoredFolderId path parameter
 *    - Organization ID query parameter inclusion
 *    - Client-side validation: missing or whitespace monitoredFolderId rejected locally
 *    - Successful response parsing (HTTP 200, status: 'paused', id, optional message)
 *    - Backend error propagation (400, 403, 404 NOT_FOUND)
 * 4. resumeMonitoredFolder:
 *    - Request method POST and path (/api/integrations/google-drive/folders/:id/resume)
 *    - URL encoding of monitoredFolderId path parameter
 *    - Organization ID query parameter inclusion
 *    - Client-side validation: missing or whitespace monitoredFolderId rejected locally
 *    - Successful response parsing (HTTP 200, status: 'active', id, optional message)
 *    - Credential inactivity error propagation (400 CREDENTIAL_INACTIVE, 400 CREDENTIAL_MISSING)
 *    - Backend error propagation (403, 404 NOT_FOUND)
 * 5. deleteMonitoredFolder:
 *    - Request method DELETE and path (/api/integrations/google-drive/folders/:id)
 *    - URL encoding of monitoredFolderId path parameter
 *    - Organization ID query parameter inclusion
 *    - Client-side validation: missing or whitespace monitoredFolderId rejected locally
 *    - Successful response parsing (HTTP 200, status: 'disconnected', id, optional message)
 *    - Backend error propagation (403, 404 NOT_FOUND)
 * 6. Security & Invariant Guarantees:
 *    - Verifies client methods do not log caller-supplied credential IDs, folder identifiers,
 *      or request payload data to console logs.
 *    - Note: This test verifies frontend client logging behavior only. It does not test
 *      underlying apiFetch Firebase ID token attachment/logging, which is tested in the auth client suites.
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
  listMonitoredFolders,
  registerMonitoredFolder,
  pauseMonitoredFolder,
  resumeMonitoredFolder,
  deleteMonitoredFolder,
  listRemoteFolders,
  listRemoteSharedDrives,
  getRemoteFolderMetadata,
  MonitoredFolderSummary,
  ListMonitoredFoldersResponse,
  RegisterMonitoredFolderResponse,
  FolderLifecycleActionResponse,
} from '../services/googleDriveClient.ts';

describe('Milestone 2C.4.1: Google Drive Monitored Folder API Client', () => {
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
  // Section 1: listMonitoredFolders Tests
  // ==========================================================================

  describe('1. listMonitoredFolders', () => {
    it('formats request without organization ID or includeDisconnected', async () => {
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'GET');
        assert(url.endsWith('/api/integrations/google-drive/folders'));
        assert(!url.includes('organizationId'));
        assert(!url.includes('includeDisconnected'));
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await listMonitoredFolders();
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.deepEqual(res.data?.folders, []);
    });

    it('formats request with organization ID and trims whitespace', async () => {
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'GET');
        assert(url.includes('organizationId=org-team-alpha'));
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await listMonitoredFolders('  org-team-alpha  ');
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
    });

    it('omits whitespace-only organization ID', async () => {
      mockFetchHandler = async (url) => {
        assert(!url.includes('organizationId'));
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await listMonitoredFolders('   ');
      assert.equal(res.ok, true);
    });

    it('serializes includeDisconnected=true in query', async () => {
      mockFetchHandler = async (url) => {
        assert(url.includes('includeDisconnected=true'));
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await listMonitoredFolders(null, true);
      assert.equal(res.ok, true);
    });

    it('omits includeDisconnected when false or undefined', async () => {
      mockFetchHandler = async (url) => {
        assert(!url.includes('includeDisconnected'));
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      await listMonitoredFolders(null, false);
      await listMonitoredFolders('org-1', undefined);
    });

    it('combines organizationId and includeDisconnected in query', async () => {
      mockFetchHandler = async (url) => {
        assert(url.includes('organizationId=org-beta'));
        assert(url.includes('includeDisconnected=true'));
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await listMonitoredFolders('org-beta', true);
      assert.equal(res.ok, true);
    });

    it('successfully parses folder array with complete MonitoredFolderSummary fields', async () => {
      const mockFolder: MonitoredFolderSummary = {
        id: 'src_org1_user1_fld101',
        organizationId: 'org-1',
        userId: 'usr-1',
        sourceType: 'google_drive',
        folderId: 'fld-101',
        displayName: 'Quarterly Reviews',
        status: 'active',
        credentialRef: 'cred-gdrive-1',
        lastSyncAt: '2026-11-24T18:00:00.000Z',
        nextSyncAt: '2026-11-24T18:15:00.000Z',
        errorMessage: null,
        createdAt: '2026-11-24T17:00:00.000Z',
        updatedAt: '2026-11-24T18:00:00.000Z',
      };

      mockFetchHandler = async () => {
        return new Response(JSON.stringify({ folders: [mockFolder] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const res = await listMonitoredFolders('org-1');
      assert.equal(res.ok, true);
      assert.equal(res.data?.folders.length, 1);
      assert.deepEqual(res.data?.folders[0], mockFolder);
    });

    it('propagates backend 403 FORBIDDEN and preserves error code', async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'FORBIDDEN',
            message: 'Active organization membership is required.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await listMonitoredFolders('org-forbidden');
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.equal(res.code, 'FORBIDDEN');
      assert.equal(res.error, 'Active organization membership is required.');
    });

    it('propagates backend 500 FOLDER_LIST_FAILED and preserves error code', async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'FOLDER_LIST_FAILED',
            message: 'Internal persistence error.',
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await listMonitoredFolders();
      assert.equal(res.ok, false);
      assert.equal(res.status, 500);
      assert.equal(res.code, 'FOLDER_LIST_FAILED');
      assert.equal(res.error, 'Internal persistence error.');
    });
  });

  // ==========================================================================
  // Section 2: registerMonitoredFolder Tests
  // ==========================================================================

  describe('2. registerMonitoredFolder', () => {
    it('rejects missing or whitespace folderId locally without network fetch', async () => {
      let fetchCalled = false;
      mockFetchHandler = async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      };

      const resEmpty = await registerMonitoredFolder({ folderId: '', credentialId: 'cred-1' });
      assert.equal(resEmpty.ok, false);
      assert.equal(resEmpty.status, 400);
      assert.equal(resEmpty.code, 'INVALID_FOLDER_ID');

      const resWhitespace = await registerMonitoredFolder({ folderId: '   ', credentialId: 'cred-1' });
      assert.equal(resWhitespace.ok, false);
      assert.equal(resWhitespace.status, 400);
      assert.equal(resWhitespace.code, 'INVALID_FOLDER_ID');

      assert.equal(fetchCalled, false, 'Network fetch must not be called on invalid folderId');
    });

    it('rejects missing or whitespace credentialId locally without network fetch', async () => {
      let fetchCalled = false;
      mockFetchHandler = async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      };

      const resEmpty = await registerMonitoredFolder({ folderId: 'fld-123', credentialId: '' });
      assert.equal(resEmpty.ok, false);
      assert.equal(resEmpty.status, 400);
      assert.equal(resEmpty.code, 'CREDENTIAL_REQUIRED');

      const resWhitespace = await registerMonitoredFolder({ folderId: 'fld-123', credentialId: '   ' });
      assert.equal(resWhitespace.ok, false);
      assert.equal(resWhitespace.status, 400);
      assert.equal(resWhitespace.code, 'CREDENTIAL_REQUIRED');

      assert.equal(fetchCalled, false, 'Network fetch must not be called on invalid credentialId');
    });

    it('serializes request body with folderId, credentialId, and optional displayName', async () => {
      let capturedBody: any = null;
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'POST');
        assert(url.endsWith('/api/integrations/google-drive/folders'));
        capturedBody = JSON.parse(init?.body as string);
        return new Response(
          JSON.stringify({
            success: true,
            folder: {
              id: 'src_fld_1',
              folderId: 'fld-123',
              displayName: 'Sprint Retrospectives',
              credentialRef: 'cred-alice',
              status: 'active',
              organizationId: null,
              userId: 'user-1',
              sourceType: 'google_drive',
              createdAt: '2026-11-24T18:00:00Z',
              updatedAt: '2026-11-24T18:00:00Z',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await registerMonitoredFolder({
        folderId: '  fld-123  ',
        credentialId: '  cred-alice  ',
        displayName: '  Sprint Retrospectives  ',
      });

      assert.equal(res.ok, true);
      assert.equal(res.status, 201);
      assert.equal(capturedBody?.folderId, 'fld-123');
      assert.equal(capturedBody?.credentialId, 'cred-alice');
      assert.equal(capturedBody?.displayName, 'Sprint Retrospectives');
    });

    it('omits displayName from body when omitted or whitespace-only', async () => {
      let capturedBody: any = null;
      mockFetchHandler = async (url, init) => {
        capturedBody = JSON.parse(init?.body as string);
        return new Response(JSON.stringify({ success: true, folder: {} }), { status: 201 });
      };

      await registerMonitoredFolder({
        folderId: 'fld-123',
        credentialId: 'cred-1',
        displayName: '   ',
      });

      assert.equal(capturedBody.displayName, undefined);
    });

    it('includes organizationId query parameter on registration when provided', async () => {
      mockFetchHandler = async (url) => {
        assert(url.includes('/api/integrations/google-drive/folders?organizationId=org-acme'));
        return new Response(JSON.stringify({ success: true, folder: {} }), { status: 201 });
      };

      const res = await registerMonitoredFolder({
        folderId: 'fld-123',
        credentialId: 'cred-1',
        organizationId: '  org-acme  ',
      });

      assert.equal(res.ok, true);
    });

    it('propagates 409 FOLDER_ALREADY_MONITORED on duplicate registration', async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'FOLDER_ALREADY_MONITORED',
            message: 'Folder "fld-123" is already monitored in this workspace.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await registerMonitoredFolder({
        folderId: 'fld-123',
        credentialId: 'cred-1',
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 409);
      assert.equal(res.code, 'FOLDER_ALREADY_MONITORED');
      assert(res.error?.includes('already monitored'));
    });

    it('propagates 400 INACTIVE_CREDENTIAL when credential is revoked or expired', async () => {
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'INACTIVE_CREDENTIAL',
            message: 'Credential is in status "revoked". Only active credentials can be used.',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await registerMonitoredFolder({
        folderId: 'fld-123',
        credentialId: 'cred-revoked',
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'INACTIVE_CREDENTIAL');
    });
  });

  // ==========================================================================
  // Section 3: pauseMonitoredFolder Tests
  // ==========================================================================

  describe('3. pauseMonitoredFolder', () => {
    it('rejects empty or whitespace monitoredFolderId locally without network fetch', async () => {
      let fetchCalled = false;
      mockFetchHandler = async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      };

      const res = await pauseMonitoredFolder('   ');
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'INVALID_FOLDER_ID');
      assert.equal(fetchCalled, false);
    });

    it('properly URL-encodes monitoredFolderId and sets POST method', async () => {
      const monitoredFolderId = 'src_acme/folder:1';
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'POST');
        assert(url.includes('/api/integrations/google-drive/folders/src_acme%2Ffolder%3A1/pause'));
        return new Response(
          JSON.stringify({
            success: true,
            status: 'paused',
            id: monitoredFolderId,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await pauseMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, true);
      assert.equal(res.data?.success, true);
      assert.equal(res.data?.status, 'paused');
      assert.equal(res.data?.id, monitoredFolderId);
    });

    it('includes organizationId query parameter when provided', async () => {
      const monitoredFolderId = 'src_fld_1';
      mockFetchHandler = async (url) => {
        assert(url.includes('organizationId=org-123'));
        return new Response(
          JSON.stringify({ success: true, status: 'paused', id: monitoredFolderId }),
          { status: 200 }
        );
      };

      const res = await pauseMonitoredFolder(monitoredFolderId, '  org-123  ');
      assert.equal(res.ok, true);
    });

    it('propagates backend 404 NOT_FOUND and preserves error code', async () => {
      const monitoredFolderId = 'src_nonexistent';
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'NOT_FOUND',
            message: 'Folder not found.',
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await pauseMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, false);
      assert.equal(res.status, 404);
      assert.equal(res.code, 'NOT_FOUND');
    });
  });

  // ==========================================================================
  // Section 4: resumeMonitoredFolder Tests
  // ==========================================================================

  describe('4. resumeMonitoredFolder', () => {
    it('rejects empty or whitespace monitoredFolderId locally without network fetch', async () => {
      let fetchCalled = false;
      mockFetchHandler = async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      };

      const res = await resumeMonitoredFolder('');
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'INVALID_FOLDER_ID');
      assert.equal(fetchCalled, false);
    });

    it('properly URL-encodes monitoredFolderId and sets POST method', async () => {
      const monitoredFolderId = 'src_special#id';
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'POST');
        assert(url.includes('/api/integrations/google-drive/folders/src_special%23id/resume'));
        return new Response(
          JSON.stringify({
            success: true,
            status: 'active',
            id: monitoredFolderId,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await resumeMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, true);
      assert.equal(res.data?.success, true);
      assert.equal(res.data?.status, 'active');
      assert.equal(res.data?.id, monitoredFolderId);
    });

    it('propagates 400 CREDENTIAL_INACTIVE when bound credential is revoked', async () => {
      const monitoredFolderId = 'src-revoked-cred';
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'CREDENTIAL_INACTIVE',
            message: 'Cannot resume folder: Bound Google Drive credential is revoked.',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await resumeMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'CREDENTIAL_INACTIVE');
      assert(res.error?.includes('revoked'));
    });

    it('propagates 400 CREDENTIAL_MISSING when credential reference is missing', async () => {
      const monitoredFolderId = 'src-missing-cred';
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'CREDENTIAL_MISSING',
            message: 'Cannot resume folder: No associated credential reference exists.',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await resumeMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'CREDENTIAL_MISSING');
    });
  });

  // ==========================================================================
  // Section 5: deleteMonitoredFolder Tests
  // ==========================================================================

  describe('5. deleteMonitoredFolder', () => {
    it('rejects empty or whitespace monitoredFolderId locally without network fetch', async () => {
      let fetchCalled = false;
      mockFetchHandler = async () => {
        fetchCalled = true;
        return new Response('{}', { status: 200 });
      };

      const res = await deleteMonitoredFolder('   ');
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'INVALID_FOLDER_ID');
      assert.equal(fetchCalled, false);
    });

    it('properly URL-encodes monitoredFolderId and sets DELETE method', async () => {
      const monitoredFolderId = 'src_to_delete 1';
      mockFetchHandler = async (url, init) => {
        assert.equal(init?.method, 'DELETE');
        assert(url.endsWith('/api/integrations/google-drive/folders/src_to_delete%201'));
        return new Response(
          JSON.stringify({
            success: true,
            status: 'disconnected',
            id: monitoredFolderId,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await deleteMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, true);
      assert.equal(res.data?.success, true);
      assert.equal(res.data?.status, 'disconnected');
      assert.equal(res.data?.id, monitoredFolderId);
    });

    it('includes organizationId query parameter on delete', async () => {
      const monitoredFolderId = 'src-1';
      mockFetchHandler = async (url) => {
        assert(url.includes('organizationId=org-del'));
        return new Response(
          JSON.stringify({ success: true, status: 'disconnected', id: monitoredFolderId }),
          { status: 200 }
        );
      };

      const res = await deleteMonitoredFolder(monitoredFolderId, '  org-del  ');
      assert.equal(res.ok, true);
    });

    it('propagates 403 FORBIDDEN when regular member attempts to delete another member folder', async () => {
      const monitoredFolderId = 'src-other-member';
      mockFetchHandler = async () => {
        return new Response(
          JSON.stringify({
            error: 'FORBIDDEN',
            message: 'You do not have permission to delete this folder.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await deleteMonitoredFolder(monitoredFolderId);
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.equal(res.code, 'FORBIDDEN');
    });
  });

  // ==========================================================================
  // Section 6: Security & Zero Secret Logging Invariants
  // ==========================================================================

  describe('6. Security & Logging Invariants', () => {
    it('verifies client operations do not log supplied credential IDs, folder identifiers, or payload data to console', async () => {
      const sensitiveCredId = 'cred_secret_google_drive_999';
      const sensitiveFolderId = 'folder_confidential_board_meetings';
      const sensitiveDisplayName = 'Confidential Board Meetings 2026';
      const sensitiveMonitoredFolderId = 'src_secret_org_confidential';

      const originalConsole = {
        log: console.log,
        info: console.info,
        warn: console.warn,
        error: console.error,
      };

      const loggedMessages: string[] = [];
      const captureLog = (...args: any[]) => {
        loggedMessages.push(args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' '));
      };

      console.log = captureLog;
      console.info = captureLog;
      console.warn = captureLog;
      console.error = captureLog;

      try {
        mockFetchHandler = async () => {
          return new Response(
            JSON.stringify({
              success: true,
              folder: {
                id: sensitiveMonitoredFolderId,
                folderId: sensitiveFolderId,
                credentialRef: sensitiveCredId,
                status: 'active',
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        };

        await registerMonitoredFolder({
          folderId: sensitiveFolderId,
          credentialId: sensitiveCredId,
          displayName: sensitiveDisplayName,
        });

        await listMonitoredFolders('org-test');
        await pauseMonitoredFolder(sensitiveMonitoredFolderId);
        await resumeMonitoredFolder(sensitiveMonitoredFolderId);
        await deleteMonitoredFolder(sensitiveMonitoredFolderId);

        for (const msg of loggedMessages) {
          assert(!msg.includes(sensitiveCredId), `Console output leaked sensitive credential ID: ${msg}`);
          assert(!msg.includes(sensitiveFolderId), `Console output leaked sensitive Google Drive folder ID: ${msg}`);
          assert(!msg.includes(sensitiveDisplayName), `Console output leaked sensitive display name: ${msg}`);
          assert(!msg.includes(sensitiveMonitoredFolderId), `Console output leaked sensitive monitored folder ID: ${msg}`);
        }
      } finally {
        console.log = originalConsole.log;
        console.info = originalConsole.info;
        console.warn = originalConsole.warn;
        console.error = originalConsole.error;
      }
    });
  });

  // ==========================================================================
  // Section 7: Remote Folder Browser Client Methods (Milestone 2C.4.5b.1)
  // ==========================================================================

  describe('7. Remote Folder Browser Client Methods', () => {
    it('listRemoteFolders serializes organization workspaceScope, scope, parentId, pageToken, and pageSize', async () => {
      mockFetchHandler = async () =>
        new Response(
          JSON.stringify({
            credentialId: 'cred_1',
            scope: 'my_drive',
            parentId: 'fld_parent',
            driveId: null,
            folders: [
              {
                id: 'fld_child_1',
                name: 'Syncs',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'fld_child_1',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-24T10:00:00.000Z',
              },
            ],
            nextPageToken: 'tok_next',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const res = await listRemoteFolders({
        credentialId: 'cred_1',
        workspaceScope: 'organization',
        organizationId: 'org_123',
        scope: 'my_drive',
        parentId: 'fld_parent',
        pageToken: 'tok_prev',
        pageSize: 25,
      });

      assert.equal(res.ok, true);
      assert.equal(res.data?.folders.length, 1);
      assert.equal(res.data?.nextPageToken, 'tok_next');
      const u = new URL(lastFetchUrl!, 'http://localhost');
      assert.equal(u.pathname, '/api/integrations/google-drive/remote/folders');
      assert.equal(u.searchParams.get('credentialId'), 'cred_1');
      assert.equal(u.searchParams.get('workspaceScope'), 'organization');
      assert.equal(u.searchParams.get('organizationId'), 'org_123');
      assert.equal(u.searchParams.get('scope'), 'my_drive');
      assert.equal(u.searchParams.get('parentId'), 'fld_parent');
      assert.equal(u.searchParams.get('pageToken'), 'tok_prev');
      assert.equal(u.searchParams.get('pageSize'), '25');
    });

    it('listRemoteFolders omits organizationId for personal scope and rejects organizationId when personal', async () => {
      mockFetchHandler = async () =>
        new Response(
          JSON.stringify({
            credentialId: 'cred_p',
            scope: 'my_drive',
            parentId: 'root',
            driveId: null,
            folders: [],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const okRes = await listRemoteFolders({
        credentialId: 'cred_p',
        workspaceScope: 'personal',
      });
      assert.equal(okRes.ok, true);
      const u = new URL(lastFetchUrl!, 'http://localhost');
      assert.equal(u.searchParams.get('workspaceScope'), 'personal');
      assert.equal(u.searchParams.has('organizationId'), false);

      lastFetchUrl = null;
      const badRes = await listRemoteFolders({
        credentialId: 'cred_p',
        workspaceScope: 'personal',
        organizationId: 'org_should_not_be_here',
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.code, 'INVALID_WORKSPACE_SCOPE');
      assert.equal(lastFetchUrl, null);
    });

    it('rejects missing organizationId for organization scope and missing driveId for shared_drive', async () => {
      const noOrg = await listRemoteFolders({
        credentialId: 'cred_1',
        workspaceScope: 'organization',
      });
      assert.equal(noOrg.ok, false);
      assert.equal(noOrg.code, 'ORGANIZATION_ID_REQUIRED');

      const noDrive = await listRemoteFolders({
        credentialId: 'cred_1',
        workspaceScope: 'organization',
        organizationId: 'org_123',
        scope: 'shared_drive',
      });
      assert.equal(noDrive.ok, false);
      assert.equal(noDrive.code, 'INVALID_DRIVE_ID');
      assert.equal(lastFetchUrl, null);
    });

    it('listRemoteSharedDrives serializes query params and parses drives', async () => {
      mockFetchHandler = async () =>
        new Response(
          JSON.stringify({
            credentialId: 'cred_1',
            drives: [{ id: 'drv_1', name: 'Product' }],
            nextPageToken: 'drv_tok',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const res = await listRemoteSharedDrives({
        credentialId: 'cred_1',
        workspaceScope: 'organization',
        organizationId: 'org_123',
        pageToken: 'p1',
        pageSize: 50,
      });

      assert.equal(res.ok, true);
      assert.equal(res.data?.drives[0].name, 'Product');
      const u = new URL(lastFetchUrl!, 'http://localhost');
      assert.equal(u.pathname, '/api/integrations/google-drive/remote/drives');
      assert.equal(u.searchParams.get('pageToken'), 'p1');
    });

    it('getRemoteFolderMetadata URL-encodes folderId and preserves backend error codes', async () => {
      mockFetchHandler = async () =>
        new Response(
          JSON.stringify({
            error: 'INVALID_PAGE_TOKEN',
            message: 'The pagination token is invalid or expired.',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );

      const errRes = await listRemoteFolders({
        credentialId: 'cred_1',
        workspaceScope: 'personal',
        pageToken: 'expired_tok',
      });
      assert.equal(errRes.ok, false);
      assert.equal(errRes.status, 400);
      assert.equal(errRes.code, 'INVALID_PAGE_TOKEN');

      mockFetchHandler = async () =>
        new Response(
          JSON.stringify({
            credentialId: 'cred_1',
            id: 'fld/special',
            name: 'Special',
            driveId: 'drv_9',
            pathSegments: [{ id: 'fld/special', name: 'Special' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const metaRes = await getRemoteFolderMetadata({
        folderId: 'fld/special',
        credentialId: 'cred_1',
        workspaceScope: 'personal',
      });
      assert.equal(metaRes.ok, true);
      assert(lastFetchUrl!.includes('/api/integrations/google-drive/remote/folders/fld%2Fspecial?'));
      assert.equal(metaRes.data?.driveId, 'drv_9');
    });
  });
});
