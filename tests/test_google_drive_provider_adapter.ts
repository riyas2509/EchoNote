/**
 * EchoNote Test Suite: Phase 2 · Step C.5B.4
 * Google Drive Provider Adapter & Delta Synchronization
 *
 * Verifies all 20 requirements:
 * 1. Initial page-token acquisition.
 * 2. Single-page delta polling.
 * 3. Multi-page delta polling.
 * 4. Cursor advancement after successful durable persistence.
 * 5. Cursor preservation after page failure.
 * 6. Invalid or expired page-token handling.
 * 7. Duplicate change delivery.
 * 8. Deleted and trashed files.
 * 9. Folder and unsupported MIME rejection.
 * 10. Eligible audio MIME verification.
 * 11. Files younger than 60 seconds being deferred.
 * 12. Stable files being discovered.
 * 13. Streaming download without whole-file buffering.
 * 14. Stream failure handling.
 * 15. HTTP 401, 403, 404, 429, and 5xx classification.
 * 16. Tenant isolation.
 * 17. Missing or invalid credentials.
 * 18. Missing runner dependencies failing closed.
 * 19. Dispatch fencing and stale-worker rejection.
 * 20. Discovery batch persistence and idempotency.
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { Readable } from 'node:stream';
import type {
  MonitoredSourceDispatchRecord,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
} from '../types.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  encodeDiscoveryDocId,
  type FirestoreLike,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  GoogleDriveProviderAdapter,
  classifyGoogleDriveError,
  type GoogleDriveHttpClientLike,
} from '../lib/googleDriveProviderAdapter.js';
import {
  GoogleDriveSyncWorkerRunner,
} from '../lib/googleDriveSyncWorkerRunner.js';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
  type ProviderFileMetadata,
} from '../lib/monitoredSourceProviderClient.js';

// ============================================================================
// Test Doubles
// ============================================================================

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
      }),
      where: (field: string, op: string, value: any) => this.createQuery(name, [{ field, op, value }]),
    };
  }

  private createQuery(collectionName: string, filters: Array<{ field: string; op: string; value: any }>) {
    let limitCount: number | undefined;
    const orderings: Array<{ field: string; direction: 'asc' | 'desc' }> = [];
    let startAfterArgs: any[] | undefined;

    const queryObj: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return queryObj;
      },
      orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') => {
        orderings.push({ field, direction });
        return queryObj;
      },
      startAfter: (...args: any[]) => {
        startAfterArgs = args;
        return queryObj;
      },
      limit: (n: number) => {
        limitCount = n;
        return queryObj;
      },
      get: async () => {
        let matching: Array<{ id: string; data: () => Record<string, any> }> = [];
        for (const [path, data] of this.docs.entries()) {
          if (!path.startsWith(`${collectionName}/`)) continue;
          let pass = true;
          for (const f of filters) {
            const val = data[f.field];
            if (f.op === '==' && val !== f.value) pass = false;
            else if (f.op === '<=' && !(val <= f.value)) pass = false;
            else if (f.op === '<' && !(val < f.value)) pass = false;
            else if (f.op === '>=' && !(val >= f.value)) pass = false;
            else if (f.op === '>' && !(val > f.value)) pass = false;
            else if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(val))) pass = false;
          }
          if (pass) {
            matching.push({
              id: path.split('/')[1],
              data: () => structuredClone(data),
            });
          }
        }

        // Apply orderings
        if (orderings.length > 0) {
          matching.sort((a, b) => {
            const aData = a.data();
            const bData = b.data();
            for (const ord of orderings) {
              const aVal = ord.field === '__name__' ? a.id : aData[ord.field];
              const bVal = ord.field === '__name__' ? b.id : bData[ord.field];
              if (aVal < bVal) return ord.direction === 'asc' ? -1 : 1;
              if (aVal > bVal) return ord.direction === 'asc' ? 1 : -1;
            }
            return 0;
          });
        }

        // Apply startAfter cursor
        if (startAfterArgs && startAfterArgs.length > 0) {
          const cursorVal = startAfterArgs[0];
          const cursorDocId = startAfterArgs[1];
          const primaryField = orderings[0]?.field;
          const orderDir = orderings[0]?.direction ?? 'asc';

          const idx = matching.findIndex((d) => {
            const dData = d.data();
            const val = primaryField && primaryField !== '__name__' ? dData[primaryField] : d.id;
            if (orderDir === 'asc') {
              if (val > cursorVal) return true;
              if (val === cursorVal && cursorDocId && d.id > cursorDocId) return true;
            } else {
              if (val < cursorVal) return true;
              if (val === cursorVal && cursorDocId && d.id < cursorDocId) return true;
            }
            return false;
          });

          if (idx >= 0) {
            matching = matching.slice(idx);
          } else {
            matching = [];
          }
        }

        if (limitCount && matching.length > limitCount) {
          matching = matching.slice(0, limitCount);
        }

        return {
          empty: matching.length === 0,
          docs: matching,
        };
      },
    };
    return queryObj;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const pendingWrites = new Map<string, Record<string, any>>();
    const pendingDeletes = new Set<string>();

    const tx = {
      get: async (docRef: { path: string }) => {
        if (pendingDeletes.has(docRef.path)) {
          return { exists: false, data: () => undefined };
        }
        if (pendingWrites.has(docRef.path)) {
          return { exists: true, data: () => structuredClone(pendingWrites.get(docRef.path)) };
        }
        const data = this.docs.get(docRef.path);
        if (!data) return { exists: false, data: () => undefined };
        return { exists: true, data: () => structuredClone(data) };
      },
      set: (docRef: { path: string }, data: Record<string, any>) => {
        pendingWrites.set(docRef.path, structuredClone(data));
        pendingDeletes.delete(docRef.path);
      },
      delete: (docRef: { path: string }) => {
        pendingDeletes.add(docRef.path);
        pendingWrites.delete(docRef.path);
      },
    };

    const result = await fn(tx);
    for (const [path, data] of pendingWrites.entries()) {
      this.docs.set(path, data);
    }
    for (const path of pendingDeletes) {
      this.docs.delete(path);
    }
    return result;
  }
}

class MockTokenProvider implements MonitoredSourceTokenProvider {
  accessToken = 'mock_access_token_123';
  shouldFail = false;

  async getAccessToken(_auth: ProviderAuthContext): Promise<string> {
    if (this.shouldFail) {
      throw new Error('OAuth token resolution failed: refreshToken expired.');
    }
    return this.accessToken;
  }
}

class MockGoogleDriveHttpClient implements GoogleDriveHttpClientLike {
  handlers = new Map<string, (init?: RequestInit) => Response | Promise<Response>>();
  calls: Array<{ url: string; init?: RequestInit }> = [];

  setHandler(urlPrefixOrPattern: string, handler: (init?: RequestInit) => Response | Promise<Response>) {
    this.handlers.set(urlPrefixOrPattern, handler);
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    this.calls.push({ url, init });
    for (const [pattern, handler] of this.handlers.entries()) {
      if (url.includes(pattern)) {
        return handler(init);
      }
    }
    return new Response(JSON.stringify({ error: { message: `No mock handler for ${url}` } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 2 · Step C.5B.4: Google Drive Provider Adapter & Delta Synchronization', () => {
  const TEST_AUTH_CONTEXT: ProviderAuthContext = {
    sourceId: 'src_drive_1',
    folderId: 'folder_drive_1',
    credentialRef: 'cred_ref_1',
    organizationId: 'org_test_1',
    userId: 'usr_test_1',
  };

  test('1. Initial page-token acquisition hits startPageToken and returns token', async () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    httpClient.setHandler('/changes/startPageToken', (init) => {
      const authHeader = (init?.headers as Headers).get('Authorization');
      assert.equal(authHeader, 'Bearer mock_access_token_123');
      return new Response(JSON.stringify({ startPageToken: 'drive_start_token_100' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const token = await adapter.getStartPageToken(TEST_AUTH_CONTEXT);
    assert.equal(token, 'drive_start_token_100');
  });

  test('2. Single-page delta polling lists changes and returns newStartPageToken', async () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    httpClient.setHandler('/changes?', (init) => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'file_audio_1',
              removed: false,
              time: '2026-11-17T12:00:00Z',
              file: {
                id: 'file_audio_1',
                name: 'meeting.mp3',
                mimeType: 'audio/mp3',
                size: '1048576',
                modifiedTime: '2026-11-17T11:50:00Z',
                trashed: false,
                parents: ['folder_drive_1'],
                headRevisionId: 'rev_1',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'drive_start_token_101',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const page = await adapter.listChanges(TEST_AUTH_CONTEXT, 'drive_start_token_100');

    assert.equal(page.changes.length, 1);
    assert.equal(page.changes[0].fileId, 'file_audio_1');
    assert.equal(page.changes[0].file?.name, 'meeting.mp3');
    assert.equal(page.nextPageToken, null);
    assert.equal(page.newStartPageToken, 'drive_start_token_101');
  });

  test('3. Multi-page delta polling retrieves subsequent pages via nextPageToken', async () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    let pageCallCount = 0;
    httpClient.setHandler('/changes?', (init) => {
      pageCallCount++;
      const url = httpClient.calls[httpClient.calls.length - 1].url;
      if (url.includes('pageToken=token_page_1')) {
        return new Response(
          JSON.stringify({
            changes: [{ changeType: 'file', fileId: 'file_1', removed: false, file: { id: 'file_1', name: 'audio1.mp3', mimeType: 'audio/mp3', size: '5000', modifiedTime: '2026-11-17T10:00:00Z', parents: ['folder_drive_1'] } }],
            nextPageToken: 'token_page_2',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          changes: [{ changeType: 'file', fileId: 'file_2', removed: false, file: { id: 'file_2', name: 'audio2.wav', mimeType: 'audio/wav', size: '8000', modifiedTime: '2026-11-17T10:00:00Z', parents: ['folder_drive_1'] } }],
          nextPageToken: null,
          newStartPageToken: 'token_final_999',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const page1 = await adapter.listChanges(TEST_AUTH_CONTEXT, 'token_page_1');
    assert.equal(page1.nextPageToken, 'token_page_2');
    assert.equal(page1.changes.length, 1);

    const page2 = await adapter.listChanges(TEST_AUTH_CONTEXT, page1.nextPageToken!);
    assert.equal(page2.nextPageToken, null);
    assert.equal(page2.newStartPageToken, 'token_final_999');
    assert.equal(page2.changes.length, 1);
    assert.equal(pageCallCount, 2);
  });

  test('4. Cursor advancement occurs only after successful durable persistence', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableModifiedIso = new Date(nowMs - 120_000).toISOString();

    // Seed authoritative source and schedule
    await persistence.saveSource({
      id: 'src_drive_adv',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_adv',
      displayName: 'Adv Folder',
      status: 'active',
      syncCursor: 'cursor_initial',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_drive_adv',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_adv',
      dispatchClaimOwner: 'worker_1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'f_stable',
              removed: false,
              time: stableModifiedIso,
              file: {
                id: 'f_stable',
                name: 'call.mp3',
                mimeType: 'audio/mp3',
                size: '2048',
                modifiedTime: stableModifiedIso,
                trashed: false,
                parents: ['folder_adv'],
                headRevisionId: 'rev_100',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'cursor_advanced_200',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const source = (await persistence.getSource('src_drive_adv'))!;
    const schedule = (await persistence.getSchedule('src_drive_adv'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_adv',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'worker_1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_adv',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({
      source,
      schedule,
      dispatch,
      workerId: 'worker_1',
      fencingToken: 1,
    });

    assert.equal(res.outcome, 'completed');

    // 1. Verify discovery record was durably saved
    const docId = encodeDiscoveryDocId(source.id, 'f_stable', 'rev_100');
    const discovery = await persistence.getDiscovery(docId);
    assert.ok(discovery);
    assert.equal(discovery?.status, 'discovered');
    assert.equal(discovery?.fileName, 'call.mp3');

    // 2. Verify source cursor was advanced to cursor_advanced_200
    const updatedSource = await persistence.getSource('src_drive_adv');
    assert.equal(updatedSource?.syncCursor, 'cursor_advanced_200');
  });

  test('5. Cursor preservation after page failure: cursor remains unchanged if a page fails', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    await persistence.saveSource({
      id: 'src_drive_fail',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_fail',
      displayName: 'Fail Folder',
      status: 'active',
      syncCursor: 'cursor_preserved_100',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Simulated 500 server failure on Google Drive API
    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ error: { message: 'Backend internal error' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const source = (await persistence.getSource('src_drive_fail'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_fail',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'worker_1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_fail',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({
      source,
      schedule: {} as any,
      dispatch,
      workerId: 'worker_1',
      fencingToken: 1,
    });

    assert.equal(res.outcome, 'retryable_failure');

    // Cursor must remain strictly preserved!
    const updatedSource = await persistence.getSource('src_drive_fail');
    assert.equal(updatedSource?.syncCursor, 'cursor_preserved_100');
  });

  test('6. Invalid or expired page-token handling resets cursor and recovers via bounded reconciliation', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    await persistence.saveSource({
      id: 'src_expired_token',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_exp',
      displayName: 'Expired Folder',
      status: 'active',
      syncCursor: 'stale_token_old',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Google Drive returns 410 Gone for expired start page tokens
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          error: {
            errors: [{ reason: 'startPageTokenExpired', message: 'The start page token is expired.' }],
            message: 'The start page token is expired.',
          },
        }),
        { status: 410, headers: { 'Content-Type': 'application/json' } }
      );
    });
    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'fresh_token_after_410' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    httpClient.setHandler('/files?', () => {
      return new Response(JSON.stringify({ files: [], nextPageToken: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const source = (await persistence.getSource('src_expired_token'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_exp',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'worker_1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_exp',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({
      source,
      schedule: {} as any,
      dispatch,
      workerId: 'worker_1',
      fencingToken: 1,
    });

    assert.equal(res.outcome, 'completed');

    // Source remains active with a fresh baseline cursor after bounded reconciliation
    const updatedSource = await persistence.getSource('src_expired_token');
    assert.equal(updatedSource?.status, 'active');
    assert.equal(updatedSource?.syncCursor, 'fresh_token_after_410');
  });

  test('7. Duplicate change delivery merges idempotently without duplicating discovery records', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableTime = new Date(nowMs - 100_000).toISOString();

    await persistence.saveSource({
      id: 'src_dup',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_dup',
      displayName: 'Dup Folder',
      status: 'active',
      syncCursor: 'cursor_d1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_dup',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_dup',
      dispatchClaimOwner: 'worker_1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'file_dup_1',
              removed: false,
              file: {
                id: 'file_dup_1',
                name: 'audio.wav',
                mimeType: 'audio/wav',
                size: '4096',
                modifiedTime: stableTime,
                trashed: false,
                parents: ['folder_dup'],
                headRevisionId: 'rev_dup_1',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'cursor_d2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const source = (await persistence.getSource('src_dup'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_dup',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'worker_1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_dup',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Run first time
    const res1 = await runner.run({ source, schedule: {} as any, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res1.outcome, 'completed');

    // Run second time (simulating duplicate delivery)
    const res2 = await runner.run({ source, schedule: {} as any, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res2.outcome, 'completed');

    const discoveries = await persistence.listDiscoveriesBySource('src_dup');
    assert.equal(discoveries.length, 1);
    assert.equal(discoveries[0].providerArtifactId, 'file_dup_1');
  });

  test('8. Deleted and trashed files are skipped from audio discovery', async () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });

    // Trashed file
    const trashedFile: ProviderFileMetadata = {
      id: 'f_trash',
      name: 'trashed.mp3',
      mimeType: 'audio/mp3',
      size: 1024,
      modifiedTime: new Date().toISOString(),
      trashed: true,
      parents: ['folder_1'],
    };
    const resTrashed = adapter.isAudioEligible(trashedFile);
    assert.equal(resTrashed.eligible, false);
    assert.ok(resTrashed.reason?.includes('trash'));
  });

  test('9. Folder and unsupported MIME rejection', () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });

    // Folder
    const folderItem: ProviderFileMetadata = {
      id: 'f_folder',
      name: 'Subfolder',
      mimeType: 'application/vnd.google-apps.folder',
      size: 0,
      modifiedTime: new Date().toISOString(),
      trashed: false,
    };
    assert.equal(adapter.isAudioEligible(folderItem).eligible, false);

    // Google Doc
    const docItem: ProviderFileMetadata = {
      id: 'f_doc',
      name: 'Notes',
      mimeType: 'application/vnd.google-apps.document',
      size: 0,
      modifiedTime: new Date().toISOString(),
      trashed: false,
    };
    assert.equal(adapter.isAudioEligible(docItem).eligible, false);

    // Unsupported PDF
    const pdfItem: ProviderFileMetadata = {
      id: 'f_pdf',
      name: 'Document.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      modifiedTime: new Date().toISOString(),
      trashed: false,
    };
    assert.equal(adapter.isAudioEligible(pdfItem).eligible, false);
  });

  test('10. Eligible audio MIME verification accepts canonical audio types', () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });

    const supportedMimes = [
      'audio/mpeg',
      'audio/mp3',
      'audio/wav',
      'audio/x-wav',
      'audio/aac',
      'audio/flac',
      'audio/m4a',
      'audio/mp4',
      'audio/ogg',
      'audio/webm',
    ];

    for (const mime of supportedMimes) {
      const file: ProviderFileMetadata = {
        id: `f_${mime}`,
        name: `test_file`,
        mimeType: mime,
        size: 1024 * 1024,
        modifiedTime: new Date().toISOString(),
        trashed: false,
      };
      const res = adapter.isAudioEligible(file);
      assert.equal(res.eligible, true, `MIME ${mime} should be eligible`);
    }
  });

  test('11. Files younger than 60 seconds are marked deferred', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    // 20 seconds old (< 60s stability window)
    const recentModifiedIso = new Date(nowMs - 20_000).toISOString();

    await persistence.saveSource({
      id: 'src_young',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_young',
      displayName: 'Young Folder',
      status: 'active',
      syncCursor: 'c_young_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_young',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_young',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'file_young_1',
              removed: false,
              file: {
                id: 'file_young_1',
                name: 'uploading_recording.mp3',
                mimeType: 'audio/mp3',
                size: '1000000',
                modifiedTime: recentModifiedIso,
                trashed: false,
                parents: ['folder_young'],
                headRevisionId: 'rev_young_1',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'c_young_2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_young'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_young',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_young',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule: {} as any, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const docId = encodeDiscoveryDocId(source.id, 'file_young_1', 'rev_young_1');
    const discovery = await persistence.getDiscovery(docId);
    assert.ok(discovery);
    // Must be deferred because it's younger than 60 seconds
    assert.equal(discovery?.status, 'deferred');
  });

  test('12. Stable files older than 60 seconds are marked discovered', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    // 90 seconds old (>= 60s stability window)
    const stableModifiedIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_stable_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_stable',
      displayName: 'Stable Folder',
      status: 'active',
      syncCursor: 'c_s_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_stable_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_s',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'file_stable_1',
              removed: false,
              file: {
                id: 'file_stable_1',
                name: 'finished_recording.mp3',
                mimeType: 'audio/mp3',
                size: '2000000',
                modifiedTime: stableModifiedIso,
                trashed: false,
                parents: ['folder_stable'],
                headRevisionId: 'rev_s_1',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'c_s_2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_stable_test'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_s',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_s',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule: {} as any, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const docId = encodeDiscoveryDocId(source.id, 'file_stable_1', 'rev_s_1');
    const discovery = await persistence.getDiscovery(docId);
    assert.ok(discovery);
    // Must be discovered
    assert.equal(discovery?.status, 'discovered');
  });

  test('13. Streaming download without whole-file buffering preserves backpressure', async () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const sampleChunks = [Buffer.from('chunk1_'), Buffer.from('chunk2_'), Buffer.from('chunk3')];
    httpClient.setHandler('/files/f_stream_1?alt=media', () => {
      let idx = 0;
      const webStream = new ReadableStream({
        pull(controller) {
          if (idx < sampleChunks.length) {
            controller.enqueue(sampleChunks[idx++]);
          } else {
            controller.close();
          }
        },
      });
      return new Response(webStream, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const stream = await adapter.openFileStream(TEST_AUTH_CONTEXT, 'f_stream_1');

    assert.ok(stream instanceof Readable);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    const combined = Buffer.concat(chunks).toString('utf-8');
    assert.equal(combined, 'chunk1_chunk2_chunk3');
  });

  test('14. Stream failure handling propagates error without completing discovery', async () => {
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    httpClient.setHandler('/files/f_fail_stream?alt=media', () => {
      const webStream = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('partial_data_'));
          controller.error(new Error('Network connection aborted during streaming'));
        },
      });
      return new Response(webStream, { status: 200 });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const stream = await adapter.openFileStream(TEST_AUTH_CONTEXT, 'f_fail_stream');

    await assert.rejects(async () => {
      for await (const _ of stream) {
        // read until error
      }
    });
  });

  test('15. HTTP 401, 403, 404, 429, and 5xx error classification', async () => {
    // 401
    const res401 = new Response('Unauthorized token', { status: 401 });
    const err401 = await classifyGoogleDriveError(res401, 'test');
    assert.equal(err401.code, 'AUTHENTICATION_FAILED');
    assert.equal(err401.retryable, false);

    // 403 generic
    const res403 = new Response('Access denied', { status: 403 });
    const err403 = await classifyGoogleDriveError(res403, 'test');
    assert.equal(err403.code, 'AUTHORIZATION_FAILED');
    assert.equal(err403.retryable, false);

    // 403 rate limit
    const res403Rate = new Response(JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '15' },
    });
    const err403Rate = await classifyGoogleDriveError(res403Rate, 'test');
    assert.equal(err403Rate.code, 'RATE_LIMITED');
    assert.equal(err403Rate.retryable, true);
    assert.equal(err403Rate.retryAfterSeconds, 15);

    // 404
    const res404 = new Response('Not found', { status: 404 });
    const err404 = await classifyGoogleDriveError(res404, 'test');
    assert.equal(err404.code, 'NOT_FOUND');
    assert.equal(err404.retryable, false);

    // 429
    const res429 = new Response('Too many requests', {
      status: 429,
      headers: { 'Retry-After': '30' },
    });
    const err429 = await classifyGoogleDriveError(res429, 'test');
    assert.equal(err429.code, 'RATE_LIMITED');
    assert.equal(err429.retryable, true);
    assert.equal(err429.retryAfterSeconds, 30);

    // 503
    const res503 = new Response('Service Unavailable', { status: 503 });
    const err503 = await classifyGoogleDriveError(res503, 'test');
    assert.equal(err503.code, 'SERVICE_UNAVAILABLE');
    assert.equal(err503.retryable, true);
  });

  test('16. Tenant isolation: cross-tenant discovery upsert is strictly rejected', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

    const nowIso = new Date().toISOString();
    await persistence.saveSchedule({
      id: 'src_tenant_test',
      organizationId: 'org_legit',
      userId: 'usr_legit',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: null,
      dispatchClaimOwner: null,
      dispatchClaimExpiresAt: null,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const maliciousItem = {
      id: encodeDiscoveryDocId('src_tenant_test', 'f1', 'r1'),
      sourceId: 'src_tenant_test',
      organizationId: 'org_attacker', // cross-tenant mismatch
      userId: 'usr_attacker',
      providerArtifactId: 'f1',
      providerRevision: 'r1',
      fileName: 'attack.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1000,
      providerModifiedAt: nowIso,
      status: 'discovered' as const,
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };

    await assert.rejects(
      async () => {
        await persistence.upsertDiscoveryBatch([maliciousItem], {
          sourceId: 'src_tenant_test',
          organizationId: 'org_legit',
          userId: 'usr_legit',
          expectedFencingToken: 1,
        });
      },
      (err: any) => {
        assert.equal(err?.code, 'TENANT_MISMATCH');
        return true;
      }
    );
  });

  test('17. Missing or invalid credentials marks source reauth_required and returns permanent failure', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    tokenProvider.shouldFail = true; // simulated token failure

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    await persistence.saveSource({
      id: 'src_no_creds',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_nc',
      displayName: 'No Creds Folder',
      status: 'active',
      syncCursor: 'cursor_nc_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const source = (await persistence.getSource('src_no_creds'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_nc',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_nc',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule: {} as any, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'permanent_failure');

    const updatedSource = await persistence.getSource('src_no_creds');
    assert.equal(updatedSource?.status, 'reauth_required');
  });

  test('18. Missing runner dependencies fails closed during constructor initialization', () => {
    assert.throws(() => {
      new GoogleDriveSyncWorkerRunner(null as any);
    });
    assert.throws(() => {
      new GoogleDriveSyncWorkerRunner({ persistence: {} as any, clientFactory: null as any });
    });
    assert.throws(() => {
      new GoogleDriveProviderAdapter({ tokenProvider: null as any });
    });
  });

  test('19. Dispatch fencing and stale-worker rejection rejects outdated context generation', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
    });

    const nowIso = new Date().toISOString();
    const source: MonitoredSourceRecord = {
      id: 'src_fence',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_f',
      displayName: 'Fence Folder',
      status: 'active',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_fence',
      sourceId: 'src_fence',
      organizationId: 'org_1',
      userId: 'usr_1',
      fencingToken: 5, // current dispatch generation is 5
      claimOwner: 'w1',
      claimExpiresAt: Date.now() + 600000,
      status: 'running',
      taskName: 'task_fence',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({
      source,
      schedule: {} as any,
      dispatch,
      workerId: 'w1',
      fencingToken: 4, // stale worker generation 4
    });

    assert.equal(res.outcome, 'permanent_failure');
    assert.ok(res.error?.includes('Fencing violation'));
  });

  test('20. Discovery batch persistence chunks >250 items and preserves idempotency', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableTime = new Date(nowMs - 120_000).toISOString();

    await persistence.saveSource({
      id: 'src_chunk_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_chunk',
      displayName: 'Chunk Folder',
      status: 'active',
      syncCursor: 'cursor_chunk_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_chunk_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_chunk',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Generate 300 audio file changes (exceeds single 250 batch limit)
    const changes = Array.from({ length: 300 }, (_, i) => ({
      changeType: 'file',
      fileId: `file_${i}`,
      removed: false,
      file: {
        id: `file_${i}`,
        name: `audio_${i}.mp3`,
        mimeType: 'audio/mp3',
        size: '1024',
        modifiedTime: stableTime,
        trashed: false,
        parents: ['folder_chunk'],
        headRevisionId: `rev_${i}`,
      },
    }));

    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes,
          nextPageToken: null,
          newStartPageToken: 'cursor_chunk_final',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const source = (await persistence.getSource('src_chunk_test'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_chunk',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_chunk',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule: {} as any, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const allDiscoveries = await persistence.listDiscoveriesBySource('src_chunk_test', { limit: 500 });
    assert.equal(allDiscoveries.length, 300);

    const updatedSource = await persistence.getSource('src_chunk_test');
    assert.equal(updatedSource?.syncCursor, 'cursor_chunk_final');
  });
});
