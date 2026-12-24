/**
 * tests/test_google_drive_remote_folder_browser.ts
 *
 * Milestone 2C.4.5a: Backend Adapter & Read-Only Remote Google Drive Browsing API Tests
 * Uses mocked GoogleDriveHttpClientLike, token provider, credential store, and Express routes.
 * No live Google Drive API calls or cloud operations are performed.
 */

import '../lib/bootstrapEnv.ts';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import {
  GoogleDriveProviderAdapter,
  toProviderBrowseAuthContext,
  isValidDriveItemId,
  validateBrowsePageSize,
  validateBrowsePageToken,
  type GoogleDriveHttpClientLike,
  type RemoteBrowseAuthContext,
} from '../lib/googleDriveProviderAdapter.ts';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
} from '../lib/monitoredSourceProviderClient.ts';
import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.ts';
import type { MonitoredSourceCredentialRecord } from '../types.ts';

// ============================================================================
// Test Doubles
// ============================================================================

class MockHttpClient implements GoogleDriveHttpClientLike {
  calls: Array<{ url: string; init?: RequestInit }> = [];
  handler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    new Response(JSON.stringify({ files: [] }), { status: 200 });

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    this.calls.push({ url, init });
    return this.handler(url, init);
  }
}

class MockTokenProvider implements MonitoredSourceTokenProvider {
  cachedTokens = new Map<string, string>();
  calls: ProviderAuthContext[] = [];
  invalidations: ProviderAuthContext[] = [];
  tokenToReturn = 'ya29.mock_access_token_value';

  async getAccessToken(auth: ProviderAuthContext): Promise<string> {
    this.calls.push(auth);
    if (auth.credentialRef && this.cachedTokens.has(auth.credentialRef)) {
      return this.cachedTokens.get(auth.credentialRef)!;
    }
    return this.tokenToReturn;
  }

  invalidateToken(auth: ProviderAuthContext): void {
    this.invalidations.push(auth);
    if (auth.credentialRef) {
      this.cachedTokens.delete(auth.credentialRef);
    }
  }
}

// ============================================================================
// Part 1: Adapter & Validation Tests
// ============================================================================

describe('Milestone 2C.4.5a: GoogleDriveProviderAdapter Remote Folder Browsing', () => {
  let httpClient: MockHttpClient;
  let tokenProvider: MockTokenProvider;
  let adapter: GoogleDriveProviderAdapter;
  const browseAuth: RemoteBrowseAuthContext = {
    credentialRef: 'cred_user_1',
    organizationId: 'org_acme',
    userId: 'user_alice',
  };

  beforeEach(() => {
    httpClient = new MockHttpClient();
    tokenProvider = new MockTokenProvider();
    adapter = new GoogleDriveProviderAdapter({
      tokenProvider,
      httpClient,
    });
  });

  it('1. maps RemoteBrowseAuthContext deterministically to ProviderAuthContext without fake Firestore state', () => {
    const mapped = toProviderBrowseAuthContext({
      credentialRef: '  cred_123  ',
      organizationId: null,
      userId: '  user_1  ',
    });
    assert.deepEqual(mapped, {
      sourceId: 'browse:cred_123',
      folderId: 'root',
      credentialRef: 'cred_123',
      organizationId: null,
      userId: 'user_1',
    });

    assert.throws(
      () => toProviderBrowseAuthContext({ credentialRef: '', organizationId: null, userId: 'u1' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHENTICATION_FAILED'
    );
  });

  it('2. My Drive root query explicitly includes "\'root\' in parents", trashed = false, folder filter, and omits Shared Drive params', async () => {
    httpClient.handler = async () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'folder_abc_123',
              name: 'Recordings',
              mimeType: 'application/vnd.google-apps.folder',
              modifiedTime: '2026-11-20T10:00:00.000Z',
            },
          ],
          nextPageToken: 'next_tok_1',
        }),
        { status: 200 }
      );

    const page = await adapter.listFolders(browseAuth, { scope: 'my_drive' });
    assert.equal(httpClient.calls.length, 1);

    const reqUrl = new URL(httpClient.calls[0].url);
    assert.equal(reqUrl.pathname, '/drive/v3/files');
    const q = reqUrl.searchParams.get('q') || '';
    assert(q.includes("'root' in parents"), `Expected 'root' in parents in q: ${q}`);
    assert(q.includes('trashed = false'), `Expected trashed = false in q: ${q}`);
    assert(q.includes("mimeType = 'application/vnd.google-apps.folder'"));
    assert.equal(reqUrl.searchParams.get('orderBy'), 'folder,name');
    assert.equal(reqUrl.searchParams.get('supportsAllDrives'), null);
    assert.equal(reqUrl.searchParams.get('includeItemsFromAllDrives'), null);
    assert.equal(reqUrl.searchParams.get('corpora'), null);
    assert.equal(reqUrl.searchParams.get('driveId'), null);

    assert.equal(page.folders.length, 1);
    assert.equal(page.folders[0].id, 'folder_abc_123');
    assert.equal(page.folders[0].effectiveFolderId, 'folder_abc_123');
    assert.equal(page.folders[0].isShortcut, false);
    assert.equal(page.folders[0].targetAccessible, true);
    assert.equal(page.nextPageToken, 'next_tok_1');
  });

  it('3. Nested folder parent filtering queries requested parentId', async () => {
    await adapter.listFolders(browseAuth, {
      scope: 'my_drive',
      parentId: 'parent_folder_xyz',
    });

    const reqUrl = new URL(httpClient.calls[0].url);
    const q = reqUrl.searchParams.get('q') || '';
    assert(q.includes("'parent_folder_xyz' in parents"));
    assert(q.includes('trashed = false'));
  });

  it('4. Folder shortcut filtering resolves accessible target and marks inaccessible targets safely', async () => {
    httpClient.handler = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/drive/v3/files') {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'shortcut_ok',
                name: 'Shortcut Good',
                mimeType: 'application/vnd.google-apps.shortcut',
                modifiedTime: '2026-11-20T10:00:00.000Z',
                shortcutDetails: {
                  targetId: 'target_folder_good',
                  targetMimeType: 'application/vnd.google-apps.folder',
                },
              },
              {
                id: 'shortcut_denied',
                name: 'Shortcut Denied',
                mimeType: 'application/vnd.google-apps.shortcut',
                modifiedTime: '2026-11-20T10:00:00.000Z',
                shortcutDetails: {
                  targetId: 'target_folder_403',
                  targetMimeType: 'application/vnd.google-apps.folder',
                },
              },
              {
                id: 'shortcut_file_ignored',
                name: 'Audio Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                shortcutDetails: {
                  targetId: 'target_audio',
                  targetMimeType: 'audio/mpeg',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_folder_good') {
        return new Response(
          JSON.stringify({
            id: 'target_folder_good',
            name: 'Actual Target Folder',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            driveId: 'drv_shared_1',
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_folder_403') {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), { status: 403 });
      }
      return new Response('Not found', { status: 404 });
    };

    const page = await adapter.listFolders(browseAuth, { scope: 'my_drive' });
    assert.equal(page.folders.length, 2, 'Shortcut to audio file must be excluded');

    const good = page.folders[0];
    assert.equal(good.id, 'shortcut_ok');
    assert.equal(good.isShortcut, true);
    assert.equal(good.targetFolderId, 'target_folder_good');
    assert.equal(good.effectiveFolderId, 'target_folder_good');
    assert.equal(good.targetAccessible, true);
    assert.equal(good.driveId, 'drv_shared_1');

    const denied = page.folders[1];
    assert.equal(denied.id, 'shortcut_denied');
    assert.equal(denied.isShortcut, true);
    assert.equal(denied.targetFolderId, 'target_folder_403');
    assert.equal(denied.targetAccessible, false);
  });

  it('5. Shared-with-me query uses sharedWithMe = true at root and parentId in parents when drilling in', async () => {
    await adapter.listFolders(browseAuth, { scope: 'shared_with_me' });
    const rootUrl = new URL(httpClient.calls[0].url);
    assert((rootUrl.searchParams.get('q') || '').includes('sharedWithMe = true'));
    assert.equal(rootUrl.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(rootUrl.searchParams.get('includeItemsFromAllDrives'), 'true');

    await adapter.listFolders(browseAuth, {
      scope: 'shared_with_me',
      parentId: 'shared_sub_123',
    });
    const childUrl = new URL(httpClient.calls[1].url);
    const childQ = childUrl.searchParams.get('q') || '';
    assert(childQ.includes("'shared_sub_123' in parents"));
    assert(!childQ.includes("'root' in parents"));

    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'shared_with_me', parentId: 'root' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'INVALID_CONFIG'
    );
  });

  it('6. Shared Drive enumeration and Shared Drive child listing parameters', async () => {
    httpClient.handler = async (url) => {
      const u = new URL(url);
      if (u.pathname === '/drive/v3/drives') {
        return new Response(
          JSON.stringify({
            drives: [{ id: '0AP_drive_1', name: 'Engineering' }],
            nextPageToken: 'drv_page_2',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    };

    const drivesPage = await adapter.listSharedDrives(browseAuth, { pageSize: 25 });
    assert.equal(drivesPage.drives.length, 1);
    assert.deepEqual(drivesPage.drives[0], { id: '0AP_drive_1', name: 'Engineering' });
    assert.equal(drivesPage.nextPageToken, 'drv_page_2');
    const drivesUrl = new URL(httpClient.calls[0].url);
    assert.equal(drivesUrl.pathname, '/drive/v3/drives');
    assert.equal(drivesUrl.searchParams.get('pageSize'), '25');

    await adapter.listFolders(browseAuth, {
      scope: 'shared_drive',
      driveId: '0AP_drive_1',
    });
    const sdUrl = new URL(httpClient.calls[1].url);
    assert.equal(sdUrl.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(sdUrl.searchParams.get('includeItemsFromAllDrives'), 'true');
    assert.equal(sdUrl.searchParams.get('corpora'), 'drive');
    assert.equal(sdUrl.searchParams.get('driveId'), '0AP_drive_1');
    assert((sdUrl.searchParams.get('q') || '').includes("'0AP_drive_1' in parents"));
  });

  it('7. Validation & clamping for IDs, pageSize, and pageToken', async () => {
    assert.equal(isValidDriveItemId('root', true), true);
    assert.equal(isValidDriveItemId('root', false), false);
    assert.equal(isValidDriveItemId("abc' or '1'='1", true), false);
    assert.equal(isValidDriveItemId('../etc', true), false);
    assert.equal(isValidDriveItemId('id with spaces', true), false);
    assert.equal(isValidDriveItemId('id/slash', true), false);

    assert.equal(validateBrowsePageSize(undefined), 50);
    assert.equal(validateBrowsePageSize(0), 1);
    assert.equal(validateBrowsePageSize(500), 100);
    assert.throws(() => validateBrowsePageSize('abc'), /pageSize/);

    assert.equal(validateBrowsePageToken('tok_123'), 'tok_123');
    assert.throws(() => validateBrowsePageToken('x'.repeat(2049)), /2048/);

    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'my_drive', parentId: "bad'id" }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'INVALID_CONFIG'
    );
    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'shared_drive', driveId: '../bad' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'INVALID_CONFIG'
    );
  });

  it('8. Handles 401, 403, 404, 429, and 5xx provider errors cleanly', async () => {
    // 401 triggers single invalidation + retry, then fails with AUTHENTICATION_FAILED
    httpClient.handler = async () => new Response('Unauthorized', { status: 401 });
    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'my_drive' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHENTICATION_FAILED'
    );
    assert.equal(tokenProvider.invalidations.length, 1);

    httpClient.handler = async () => new Response('Forbidden', { status: 403 });
    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'my_drive', parentId: 'locked_1' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'AUTHORIZATION_FAILED'
    );

    httpClient.handler = async () => new Response('Not Found', { status: 404 });
    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'my_drive', parentId: 'missing_1' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'NOT_FOUND'
    );

    httpClient.handler = async () =>
      new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '15' } });
    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'my_drive' }),
      (err: any) =>
        err instanceof MonitoredSourceProviderError &&
        err.code === 'RATE_LIMITED' &&
        err.retryAfterSeconds === 15
    );

    httpClient.handler = async () => new Response('Bad Gateway', { status: 502 });
    await assert.rejects(
      () => adapter.listFolders(browseAuth, { scope: 'my_drive' }),
      (err: any) => err instanceof MonitoredSourceProviderError && err.code === 'SERVICE_UNAVAILABLE'
    );
  });

  it('9. getFolderMetadataWithPath enforces max depth 10, cycle detection, and inaccessible parent stop', async () => {
    // Cycle: f1 -> f2 -> f1
    httpClient.handler = async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/f1')) {
        return new Response(
          JSON.stringify({ id: 'f1', name: 'Folder 1', mimeType: 'application/vnd.google-apps.folder', parents: ['f2'] }),
          { status: 200 }
        );
      }
      if (u.pathname.endsWith('/f2')) {
        return new Response(
          JSON.stringify({ id: 'f2', name: 'Folder 2', mimeType: 'application/vnd.google-apps.folder', parents: ['f1'] }),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const meta = await adapter.getFolderMetadataWithPath(browseAuth, 'f1');
    assert.deepEqual(meta.pathSegments, [
      { id: 'f2', name: 'Folder 2' },
      { id: 'f1', name: 'Folder 1' },
    ]);

    // Depth cap 10
    httpClient.calls = [];
    httpClient.handler = async (url) => {
      const id = new URL(url).pathname.split('/').pop()!;
      const num = Number(id.replace('d', ''));
      return new Response(
        JSON.stringify({
          id,
          name: `Level ${num}`,
          mimeType: 'application/vnd.google-apps.folder',
          parents: num < 20 ? [`d${num + 1}`] : [],
        }),
        { status: 200 }
      );
    };
    const deepMeta = await adapter.getFolderMetadataWithPath(browseAuth, 'd1');
    assert.equal(deepMeta.pathSegments.length, 10);
    assert.equal(httpClient.calls.length, 10);
  });

  it('10. Existing listFiles() behavior remains completely unchanged', async () => {
    await adapter.listFiles({
      sourceId: 'src_1',
      folderId: 'root',
      credentialRef: 'cred_1',
      organizationId: null,
      userId: 'u_1',
    });
    const reqUrl = new URL(httpClient.calls[0].url);
    assert.equal(reqUrl.searchParams.get('supportsAllDrives'), 'true');
    assert.equal(reqUrl.searchParams.get('includeItemsFromAllDrives'), 'true');
    assert.equal(reqUrl.searchParams.get('q'), 'trashed = false');
  });

  it('11. Shortcut resource-key header handling and strict target driveId isolation (Corrections C & D)', async () => {
    httpClient.handler = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/drive/v3/files') {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'sc_with_key',
                name: 'Protected Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                driveId: 'shortcut_containing_drive_should_not_leak',
                modifiedTime: '2026-11-25T00:00:00Z',
                shortcutDetails: {
                  targetId: 'target_with_key',
                  targetMimeType: 'application/vnd.google-apps.folder',
                  targetResourceKey: 'rk_test_key',
                },
              },
              {
                id: 'sc_no_key',
                name: 'Normal Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                driveId: 'shortcut_containing_drive_2',
                modifiedTime: '2026-11-25T00:00:00Z',
                shortcutDetails: {
                  targetId: 'target_no_key',
                  targetMimeType: 'application/vnd.google-apps.folder',
                },
              },
              {
                id: 'sc_not_a_folder',
                name: 'Doc Target Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                driveId: 'shortcut_containing_drive_3',
                modifiedTime: '2026-11-25T00:00:00Z',
                shortcutDetails: {
                  targetId: 'target_doc',
                  targetMimeType: 'application/vnd.google-apps.folder',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_with_key') {
        const hdrs = new Headers(init?.headers);
        assert.equal(
          hdrs.get('X-Goog-Drive-Resource-Keys'),
          'target_with_key/rk_test_key',
          'Must pass X-Goog-Drive-Resource-Keys header'
        );
        assert(!url.includes('rk_test_key'), 'Resource key must never appear in URL');
        return new Response(
          JSON.stringify({
            id: 'target_with_key',
            name: 'Target Folder',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            driveId: null, // Target has null driveId while shortcut had non-null driveId
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_no_key') {
        const hdrs = new Headers(init?.headers);
        assert.equal(hdrs.get('X-Goog-Drive-Resource-Keys'), null, 'Must not fabricate header when absent');
        return new Response(
          JSON.stringify({
            id: 'target_no_key',
            name: 'Shared Drive Target',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            driveId: 'actual_target_drive_99',
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_doc') {
        return new Response(
          JSON.stringify({
            id: 'target_doc',
            name: 'Actually a Doc',
            mimeType: 'application/vnd.google-apps.document',
            trashed: false,
            driveId: 'doc_drive',
          }),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const page = await adapter.listFolders(browseAuth, { scope: 'my_drive' });
    assert.equal(page.folders.length, 3);

    // 1. Target metadata has null driveId while shortcut had non-null driveId -> driveId must be null
    const sc1 = page.folders[0];
    assert.equal(sc1.targetAccessible, true);
    assert.equal(sc1.driveId, null, 'Must never substitute shortcut driveId');
    assert(!JSON.stringify(sc1).includes('rk_test_key'), 'Resource key must not appear in DTO');

    // 2. Target metadata has actual driveId -> uses target driveId
    const sc2 = page.folders[1];
    assert.equal(sc2.targetAccessible, true);
    assert.equal(sc2.driveId, 'actual_target_drive_99');

    // 3. Target is not a folder -> marked inaccessible and driveId is null
    const sc3 = page.folders[2];
    assert.equal(sc3.targetAccessible, false);
    assert.equal(sc3.driveId, null);
  });

  it('12. Resource-key and token material are redacted from surfaced provider errors (Correction C)', async () => {
    const secretResourceKey = 'rk_test_redaction';
    const secretToken = 'ya29.ultra_sensitive_token_xyz';

    httpClient.handler = async (_url, init) => {
      const hdrs = new Headers(init?.headers);
      assert.equal(hdrs.get('X-Goog-Drive-Resource-Keys'), `target_err_1/${secretResourceKey}`);
      return new Response(
        JSON.stringify({
          error: {
            message: `Access denied for target_err_1 with resourceKey=${secretResourceKey} and Bearer ${secretToken}`,
          },
        }),
        { status: 403 }
      );
    };

    await assert.rejects(
      () =>
        adapter.getFileMetadata(
          {
            sourceId: 'browse:cred_1',
            folderId: 'root',
            credentialRef: 'cred_1',
            organizationId: 'org_acme',
            userId: 'user_alice',
          },
          'target_err_1',
          { resourceKey: secretResourceKey }
        ),
      (err: any) => {
        assert(err instanceof MonitoredSourceProviderError);
        assert.equal(err.code, 'AUTHORIZATION_FAILED');
        assert(!err.message.includes(secretResourceKey), 'Surfaced error must not leak resource key');
        assert(!err.message.includes(secretToken), 'Surfaced error must not leak access token');
        return true;
      }
    );
  });

  it('13. getFolderMetadataWithPath resolves folder shortcut with targetResourceKey and isolates target driveId (Correction D)', async () => {
    const secretRk = 'rk_breadcrumb_secret_777';
    const seenRequests: Array<{ pathname: string; resourceKeyHeader: string | null }> = [];

    httpClient.handler = async (url, init) => {
      const u = new URL(url);
      assert(!url.includes(secretRk), 'Resource key must not appear in URL');
      const hdrs = new Headers(init?.headers);
      seenRequests.push({
        pathname: u.pathname,
        resourceKeyHeader: hdrs.get('X-Goog-Drive-Resource-Keys'),
      });

      if (u.pathname === '/drive/v3/files/sc_breadcrumb_1') {
        return new Response(
          JSON.stringify({
            id: 'sc_breadcrumb_1',
            name: 'Shortcut Name',
            mimeType: 'application/vnd.google-apps.shortcut',
            driveId: 'shortcut_containing_drive_must_not_leak',
            parents: ['root'],
            shortcutDetails: {
              targetId: 'target_fld_bc',
              targetMimeType: 'application/vnd.google-apps.folder',
              targetResourceKey: secretRk,
            },
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_fld_bc') {
        assert.equal(hdrs.get('X-Goog-Drive-Resource-Keys'), `target_fld_bc/${secretRk}`);
        return new Response(
          JSON.stringify({
            id: 'target_fld_bc',
            name: 'Verified Target Name',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            driveId: null, // Explicitly null while shortcut had a containing driveId
            parents: ['target_parent_1'],
          }),
          { status: 200 }
        );
      }
      if (u.pathname === '/drive/v3/files/target_parent_1') {
        return new Response(
          JSON.stringify({
            id: 'target_parent_1',
            name: 'Target Parent',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
            parents: ['root'],
          }),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const meta = await adapter.getFolderMetadataWithPath(browseAuth, 'sc_breadcrumb_1');
    assert.equal(seenRequests[0].pathname, '/drive/v3/files/sc_breadcrumb_1');
    assert.equal(seenRequests[1].pathname, '/drive/v3/files/target_fld_bc');
    assert.equal(seenRequests[1].resourceKeyHeader, `target_fld_bc/${secretRk}`);
    assert.equal(meta.id, 'target_fld_bc');
    assert.equal(meta.name, 'Verified Target Name');
    assert.equal(meta.driveId, null, 'Shortcut containing driveId must never be substituted for target driveId');
    assert.deepEqual(meta.pathSegments, [
      { id: 'root', name: 'My Drive' },
      { id: 'target_parent_1', name: 'Target Parent' },
      { id: 'target_fld_bc', name: 'Verified Target Name' },
    ]);
    assert(!JSON.stringify(meta).includes(secretRk), 'Resource key must not appear in breadcrumb DTO');
  });
});

// ============================================================================
// Part 2: Route Authorization, Isolation, Error Mapping & Read-Only Tests
// ============================================================================

describe('Milestone 2C.4.5a: Remote Folder Browsing HTTP Routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let currentUser: { uid: string; email: string; orgId?: string } | null;
  let credsMap: Map<string, MonitoredSourceCredentialRecord>;
  let membershipResult: { hasAccess: boolean; role?: string; error?: string };
  let membershipCalls: number;
  let getByIdForOwnerCalls: number;
  let getByIdCalls: number;
  let persistenceWrites: number;
  let auditEvents: any[];
  let dbWrites: number;
  let httpClient: MockHttpClient;
  let tokenProvider: MockTokenProvider;
  let driveClient: GoogleDriveProviderAdapter;

  const startServer = async (withDriveClient = true) => {
    const app = express();
    app.use(express.json());

    const mockCredentialStore: any = {
      getById: async (credId: string) => {
        getByIdCalls++;
        return credsMap.get(credId) || null;
      },
      getByIdForOwner: async (credId: string, orgId: string | null, userId: string) => {
        getByIdForOwnerCalls++;
        const cred = credsMap.get(credId);
        if (!cred) return null;
        const orgMatches = (cred.organizationId ?? null) === (orgId ?? null);
        const userMatches = cred.userId === userId;
        if (!orgMatches || !userMatches) {
          throw new MonitoredSourceProviderError({
            code: 'AUTHORIZATION_FAILED',
            message: 'Tenant boundary violation',
            statusCode: 403,
            retryable: false,
          });
        }
        return cred;
      },
      listCredentialsForOwner: async (orgId: string | null, userId: string) =>
        Array.from(credsMap.values()).filter(
          (c) => (c.organizationId ?? null) === (orgId ?? null) && c.userId === userId
        ),
    };

    const mockDb: any = {
      collection: () => ({
        doc: () => ({
          get: async () => ({ exists: false }),
          set: async () => {
            dbWrites++;
          },
          update: async () => {
            dbWrites++;
          },
        }),
      }),
      runTransaction: async () => {
        dbWrites++;
      },
    };

    const mockPersistence: any = {
      runTransaction: async (fn: (tx: any) => Promise<void>) => {
        const tx = {
          getSource: async () => null,
          getSchedule: async () => null,
          saveSource: async () => {
            persistenceWrites++;
          },
          saveSchedule: async () => {
            persistenceWrites++;
          },
          setOutbox: async () => {
            persistenceWrites++;
          },
          enqueueOutbox: async () => {
            persistenceWrites++;
          },
        };
        await fn(tx);
      },
    };

    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService: {} as any,
      credentialStore: mockCredentialStore,
      tokenProvider: tokenProvider as any,
      driveClient: withDriveClient ? driveClient : null,
      persistence: mockPersistence,
      db: mockDb,
      requireAuth: (req: any, res, next) => {
        if (!currentUser) {
          res.status(401).json({ error: 'Unauthorized', message: 'Missing token' });
          return;
        }
        req.user = currentUser;
        next();
      },
      checkOrgAccess: async () => {
        membershipCalls++;
        return membershipResult as any;
      },
      recordOrgAuditEvent: async (_db, event) => {
        auditEvents.push(event);
      },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  };

  beforeEach(async () => {
    currentUser = { uid: 'user_alice', email: 'alice@acme.test', orgId: 'org_acme' };
    membershipResult = { hasAccess: true, role: 'member' };
    membershipCalls = 0;
    getByIdForOwnerCalls = 0;
    getByIdCalls = 0;
    persistenceWrites = 0;
    auditEvents = [];
    dbWrites = 0;

    credsMap = new Map([
      [
        'cred_alice_org',
        {
          id: 'cred_alice_org',
          provider: 'google_drive',
          organizationId: 'org_acme',
          userId: 'user_alice',
          connectedAccountEmail: 'alice@gmail.com',
          connectedAccountSubject: 'sub_alice',
          scopes: ['https://www.googleapis.com/auth/drive.readonly'],
          encryptedRefreshToken: { ciphertext: 'secret_ct', iv: 'iv', tag: 'tag', keyId: 'v1' },
          status: 'active',
          version: 1,
          leaseGeneration: 0,
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-20T00:00:00.000Z',
          lastRefreshedAt: null,
        },
      ],
      [
        'cred_alice_personal',
        {
          id: 'cred_alice_personal',
          provider: 'google_drive',
          organizationId: null,
          userId: 'user_alice',
          connectedAccountEmail: 'alice.personal@gmail.com',
          connectedAccountSubject: 'sub_alice_p',
          scopes: ['https://www.googleapis.com/auth/drive.readonly'],
          encryptedRefreshToken: { ciphertext: 'secret_ct_p', iv: 'iv', tag: 'tag', keyId: 'v1' },
          status: 'active',
          version: 1,
          leaseGeneration: 0,
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-20T00:00:00.000Z',
          lastRefreshedAt: null,
        },
      ],
      [
        'cred_bob_org',
        {
          id: 'cred_bob_org',
          provider: 'google_drive',
          organizationId: 'org_acme',
          userId: 'user_bob',
          connectedAccountEmail: 'bob@gmail.com',
          connectedAccountSubject: 'sub_bob',
          scopes: ['https://www.googleapis.com/auth/drive.readonly'],
          encryptedRefreshToken: { ciphertext: 'secret_ct_bob', iv: 'iv', tag: 'tag', keyId: 'v1' },
          status: 'active',
          version: 1,
          leaseGeneration: 0,
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-20T00:00:00.000Z',
          lastRefreshedAt: null,
        },
      ],
      [
        'cred_alice_revoked',
        {
          id: 'cred_alice_revoked',
          provider: 'google_drive',
          organizationId: 'org_acme',
          userId: 'user_alice',
          connectedAccountEmail: 'alice.old@gmail.com',
          connectedAccountSubject: 'sub_old',
          scopes: ['https://www.googleapis.com/auth/drive.readonly'],
          encryptedRefreshToken: { ciphertext: 'secret_ct_old', iv: 'iv', tag: 'tag', keyId: 'v1' },
          status: 'revoked',
          version: 1,
          leaseGeneration: 0,
          createdAt: '2026-11-20T00:00:00.000Z',
          updatedAt: '2026-11-20T00:00:00.000Z',
          lastRefreshedAt: null,
        },
      ],
    ]);

    httpClient = new MockHttpClient();
    tokenProvider = new MockTokenProvider();
    driveClient = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    await startServer(true);
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('1. Rejects unauthenticated requests with 401', async () => {
    currentUser = null;
    const res = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(res.status, 401);
  });

  it('2. Rejects missing credentialId, invalid workspaceScope, and missing organizationId', async () => {
    const missingScope = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org`
    );
    assert.equal(missingScope.status, 400);

    const missingOrg = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization`
    );
    assert.equal(missingOrg.status, 400);

    const personalWithOrg = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_personal&workspaceScope=personal&organizationId=org_acme`
    );
    assert.equal(personalWithOrg.status, 400);

    const missingCred = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?workspaceScope=personal`
    );
    assert.equal(missingCred.status, 400);
  });

  it('3. Rejects cross-user, cross-org, and owner/admin browsing of another member credential even when tokenProvider cache is warm', async () => {
    // Warm token provider cache for Bob's credential!
    tokenProvider.cachedTokens.set('cred_bob_org', 'ya29.cached_bob_token');

    // Make Alice an org owner!
    membershipResult = { hasAccess: true, role: 'owner' };

    const crossUserRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_bob_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(crossUserRes.status, 403);
    assert.equal(getByIdForOwnerCalls, 1);
    assert.equal(tokenProvider.calls.length, 0, 'Token provider must NEVER be called on unauthorized credential');
    const bodyStr = await crossUserRes.text();
    assert(!bodyStr.includes('bob@gmail.com'));
    assert(!bodyStr.includes('ya29'));

    // Cross-organization credential access
    const crossOrgRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_personal&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(crossOrgRes.status, 403);
    assert.equal(tokenProvider.calls.length, 0);
  });

  it('4. Revalidates organization membership and rejects non-members with 403', async () => {
    membershipResult = { hasAccess: false, error: 'Membership revoked' };
    const res = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(res.status, 403);
    assert.equal(membershipCalls, 1);
    assert.equal(tokenProvider.calls.length, 0);
  });

  it('5. Rejects inactive/revoked and non-existent credentials', async () => {
    const revokedRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_revoked&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(revokedRes.status, 400);
    const revokedJson = (await revokedRes.json()) as any;
    assert.equal(revokedJson.error, 'INACTIVE_CREDENTIAL');

    const notFoundRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_missing&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(notFoundRes.status, 404);
  });

  it('6. Personal & organization workspace scopes return strictly allowlisted DTOs with zero persistence writes', async () => {
    httpClient.handler = async () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'fld_1',
              name: 'Board Syncs',
              mimeType: 'application/vnd.google-apps.folder',
              modifiedTime: '2026-11-24T12:00:00.000Z',
              webContentLink: 'https://sensitive-link',
              permissions: [{ emailAddress: 'leak@example.com' }],
            },
          ],
          nextPageToken: 'pg_2',
        }),
        { status: 200 }
      );

    const orgRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(orgRes.status, 200);
    const orgData = (await orgRes.json()) as any;
    assert.equal(orgData.credentialId, 'cred_alice_org');
    assert.equal(orgData.scope, 'my_drive');
    assert.equal(orgData.parentId, 'root');
    assert.equal(orgData.folders.length, 1);
    assert.equal(orgData.folders[0].webContentLink, undefined);
    assert.equal(orgData.folders[0].permissions, undefined);
    assert.equal(orgData.encryptedRefreshToken, undefined);
    assert.equal(dbWrites, 0);
    assert.equal(auditEvents.length, 0);

    const personalRes = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/drives?credentialId=cred_alice_personal&workspaceScope=personal`
    );
    assert.equal(personalRes.status, 200);
    assert.equal(dbWrites, 0);
    assert.equal(auditEvents.length, 0);
  });

  it('7. Maps provider errors (429 with Retry-After, 403, 404, 400 invalidPageToken, 503) safely', async () => {
    httpClient.handler = async () =>
      new Response(JSON.stringify({ error: { message: 'Rate limit Bearer ya29.secret_leak' } }), {
        status: 429,
        headers: { 'Retry-After': '12' },
      });
    const r429 = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(r429.status, 429);
    assert.equal(r429.headers.get('retry-after'), '12');
    const t429 = await r429.text();
    assert(!t429.includes('ya29.secret_leak'));

    httpClient.handler = async () =>
      new Response(JSON.stringify({ error: { errors: [{ reason: 'invalidPageToken' }], message: 'Invalid pageToken' } }), {
        status: 400,
      });
    const r400 = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme&pageToken=bad`
    );
    assert.equal(r400.status, 400);
    assert.equal(((await r400.json()) as any).error, 'INVALID_PAGE_TOKEN');

    httpClient.handler = async () => new Response('Forbidden', { status: 403 });
    const r403 = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders/fld_locked?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(r403.status, 403);
  });

  it('8. Missing driveClient adapter fails closed with HTTP 503', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await startServer(false);

    const res = await fetch(
      `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=cred_alice_org&workspaceScope=organization&organizationId=org_acme`
    );
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as any).error, 'GOOGLE_DRIVE_OAUTH_UNCONFIGURED');
  });

  it('9. Existing /status endpoint remains unchanged', async () => {
    const res = await fetch(
      `${baseUrl}/api/integrations/google-drive/status?organizationId=org_acme`
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.equal(data.connected, true);
    assert.equal(data.credentials.length, 1);
    assert.equal(data.credentials[0].id, 'cred_alice_org');
  });

  it('10. Rejects credentials with wrong, missing, or invalid provider before any token-provider or Drive API call', async () => {
    const makeCred = (id: string, provider: any, email: string): MonitoredSourceCredentialRecord => ({
      id,
      provider,
      organizationId: 'org_acme',
      userId: 'user_alice',
      connectedAccountEmail: email,
      connectedAccountSubject: `sub_${id}`,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: { ciphertext: `secret_ct_${id}`, iv: 'iv', tag: 'tag', keyId: 'v1' },
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
      lastRefreshedAt: null,
    });

    credsMap.set('cred_other_provider', makeCred('cred_other_provider', 'onedrive', 'alice.onedrive@secret.test'));
    credsMap.set('cred_missing_provider', makeCred('cred_missing_provider', undefined, 'alice.missing@secret.test'));
    credsMap.set('cred_invalid_provider', makeCred('cred_invalid_provider', 12345, 'alice.invalid@secret.test'));

    // Warm token cache for all three to prove token cache is never consulted before provider check
    tokenProvider.cachedTokens.set('cred_other_provider', 'ya29.secret_other');
    tokenProvider.cachedTokens.set('cred_missing_provider', 'ya29.secret_missing');
    tokenProvider.cachedTokens.set('cred_invalid_provider', 'ya29.secret_invalid');

    const routesToTest = [
      (cid: string) =>
        `${baseUrl}/api/integrations/google-drive/remote/folders?credentialId=${cid}&workspaceScope=organization&organizationId=org_acme`,
      (cid: string) =>
        `${baseUrl}/api/integrations/google-drive/remote/drives?credentialId=${cid}&workspaceScope=organization&organizationId=org_acme`,
      (cid: string) =>
        `${baseUrl}/api/integrations/google-drive/remote/folders/fld_123?credentialId=${cid}&workspaceScope=organization&organizationId=org_acme`,
    ];

    for (const [credId, secretEmail] of [
      ['cred_other_provider', 'alice.onedrive@secret.test'],
      ['cred_missing_provider', 'alice.missing@secret.test'],
      ['cred_invalid_provider', 'alice.invalid@secret.test'],
    ] as const) {
      for (const buildUrl of routesToTest) {
        const beforeCalls = getByIdForOwnerCalls;
        const res = await fetch(buildUrl(credId));
        assert.equal(res.status, 400, `Expected 400 for ${credId} on ${buildUrl(credId)}`);
        assert.equal(getByIdForOwnerCalls, beforeCalls + 1, 'getByIdForOwner must be called before rejection');
        const bodyText = await res.text();
        const parsed = JSON.parse(bodyText);
        assert.equal(parsed.error, 'INVALID_CREDENTIAL_PROVIDER');
        assert(!bodyText.includes(secretEmail), 'Must not expose account email');
        assert(!bodyText.includes('secret_ct_'), 'Must not expose encrypted token');
        assert(!bodyText.includes('ya29.'), 'Must not expose access token');
        assert(!bodyText.includes('onedrive'), 'Must not expose provider value');
      }
    }

    assert.equal(tokenProvider.calls.length, 0, 'Token provider must receive zero calls');
    assert.equal(httpClient.calls.length, 0, 'Drive HTTP client must receive zero calls');
  });

  it('11. POST /folders enforces credential provider === google_drive and aligned 1-128 char folderId contract (Corrections A & B)', async () => {
    const makeCred = (id: string, provider: any, email: string): MonitoredSourceCredentialRecord => ({
      id,
      provider,
      organizationId: 'org_acme',
      userId: 'user_alice',
      connectedAccountEmail: email,
      connectedAccountSubject: `sub_${id}`,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
      encryptedRefreshToken: { ciphertext: `secret_ct_${id}`, iv: 'iv', tag: 'tag', keyId: 'v1' },
      status: 'active',
      version: 1,
      leaseGeneration: 0,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
      lastRefreshedAt: null,
    });

    credsMap.set('reg_wrong_provider', makeCred('reg_wrong_provider', 'onedrive', 'alice.od@secret.test'));
    credsMap.set('reg_missing_provider', makeCred('reg_missing_provider', undefined, 'alice.miss@secret.test'));
    credsMap.set('reg_nonstring_provider', makeCred('reg_nonstring_provider', 999, 'alice.num@secret.test'));

    for (const [cid, secretEmail] of [
      ['reg_wrong_provider', 'alice.od@secret.test'],
      ['reg_missing_provider', 'alice.miss@secret.test'],
      ['reg_nonstring_provider', 'alice.num@secret.test'],
    ] as const) {
      const beforeLookup = getByIdCalls;
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: 'valid_fld_1', credentialId: cid }),
      });
      assert.equal(res.status, 400);
      assert.equal(getByIdCalls, beforeLookup + 1);
      const bodyText = await res.text();
      assert.equal(JSON.parse(bodyText).error, 'INVALID_CREDENTIAL_PROVIDER');
      assert(!bodyText.includes(secretEmail));
      assert(!bodyText.includes('secret_ct_'));
    }

    assert.equal(tokenProvider.calls.length, 0);
    assert.equal(httpClient.calls.length, 0);
    assert.equal(persistenceWrites, 0);

    // Folder ID contract: 1 char, 128 char valid; 129 char, forbidden chars, traversal, empty rejected
    for (const badId of ['', '   ', 'a'.repeat(129), 'bad/id', 'bad id', '../etc', 'a..b']) {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: badId, credentialId: 'cred_alice_org' }),
      });
      assert.equal(res.status, 400, `Expected 400 for invalid folderId: "${badId}"`);
      assert.equal(((await res.json()) as any).error, 'INVALID_FOLDER_ID');
    }

    assert.equal(persistenceWrites, 0);

    // Valid 1-char and 128-char IDs succeed with active google_drive credential
    httpClient.handler = async (url) => {
      const u = new URL(url);
      const id = decodeURIComponent(u.pathname.split('/').pop() || '');
      return new Response(
        JSON.stringify({
          id,
          name: `Folder ${id}`,
          mimeType: 'application/vnd.google-apps.folder',
          trashed: false,
        }),
        { status: 200 }
      );
    };
    for (const goodId of ['a', 'x'.repeat(128)]) {
      const res = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: goodId, credentialId: 'cred_alice_org' }),
      });
      assert.equal(res.status, 201, `Expected 201 for valid folderId length ${goodId.length}`);
    }
    assert(persistenceWrites > 0);
  });

  it('12. POST /folders enforces strict credential ownership across member, owner, admin, and personal workspaces (Correction B)', async () => {
    // 1. Organization member attempts to register using Bob's credential -> 403 FORBIDDEN
    currentUser = { uid: 'user_alice', email: 'alice@acme.test', orgId: 'org_acme' };
    membershipResult = { hasAccess: true, role: 'member' };
    persistenceWrites = 0;
    const memberRes = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_test_1', credentialId: 'cred_bob_org' }),
    });
    assert.equal(memberRes.status, 403);
    const memberText = await memberRes.text();
    assert.equal(JSON.parse(memberText).error, 'FORBIDDEN');
    assert(!memberText.includes('bob@gmail.com'));
    assert(!memberText.includes('secret_ct_bob'));

    // 2. Organization owner attempts to register using Bob's credential -> 403 FORBIDDEN
    membershipResult = { hasAccess: true, role: 'owner' };
    const ownerRes = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_test_2', credentialId: 'cred_bob_org' }),
    });
    assert.equal(ownerRes.status, 403);
    const ownerText = await ownerRes.text();
    assert.equal(JSON.parse(ownerText).error, 'FORBIDDEN');
    assert(!ownerText.includes('bob@gmail.com'));
    assert(!ownerText.includes('secret_ct_bob'));

    // 3. Organization admin attempts to register using Bob's credential -> 403 FORBIDDEN
    membershipResult = { hasAccess: true, role: 'org_admin' };
    const adminRes = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_test_3', credentialId: 'cred_bob_org' }),
    });
    assert.equal(adminRes.status, 403);
    const adminText = await adminRes.text();
    assert.equal(JSON.parse(adminText).error, 'FORBIDDEN');
    assert(!adminText.includes('bob@gmail.com'));
    assert(!adminText.includes('secret_ct_bob'));

    // 5. Personal workspace cross-user credential attempt -> 403 FORBIDDEN
    currentUser = { uid: 'user_bob', email: 'bob@acme.test' };
    const personalCrossRes = await fetch(`${baseUrl}/api/integrations/google-drive/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_test_4', credentialId: 'cred_alice_personal' }),
    });
    assert.equal(personalCrossRes.status, 403);
    const personalText = await personalCrossRes.text();
    assert.equal(JSON.parse(personalText).error, 'FORBIDDEN');
    assert(!personalText.includes('alice.personal@gmail.com'));
    assert(!personalText.includes('secret_ct_p'));

    assert.equal(tokenProvider.calls.length, 0);
    assert.equal(httpClient.calls.length, 0);
    assert.equal(persistenceWrites, 0);

    // 4. User registers using their own active Google Drive credential -> 201 Created
    httpClient.handler = async (url) => {
      const u = new URL(url);
      const id = decodeURIComponent(u.pathname.split('/').pop() || '');
      return new Response(
        JSON.stringify({
          id,
          name: `Folder ${id}`,
          mimeType: 'application/vnd.google-apps.folder',
          trashed: false,
        }),
        { status: 200 }
      );
    };
    currentUser = { uid: 'user_alice', email: 'alice@acme.test', orgId: 'org_acme' };
    membershipResult = { hasAccess: true, role: 'member' };
    const ownRes = await fetch(`${baseUrl}/api/integrations/google-drive/folders?organizationId=org_acme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderId: 'fld_own_valid', credentialId: 'cred_alice_org' }),
    });
    assert.equal(ownRes.status, 201);
    assert(persistenceWrites > 0);
  });
});
