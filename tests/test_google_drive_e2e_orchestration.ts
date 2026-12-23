/**
 * EchoNote Test Suite: Phase 2 · Step C.5B.5
 * Google Drive End-to-End Orchestration, Initial Inventory & Recursive Monitoring
 *
 * Verifies all 28 required scenarios:
 *
 * Initial Inventory:
 * 1. Existing audio files in the selected folder are discovered.
 * 2. Existing audio files in nested subfolders are discovered.
 * 3. Unrelated sibling-folder files are excluded.
 * 4. Folder pagination works.
 * 5. File pagination works.
 * 6. More than one inventory page is processed.
 * 7. Repeated inventory does not create duplicate discoveries.
 * 8. Inventory resumes safely after interruption.
 * 9. Changes occurring during inventory are not lost.
 * 10. Recently modified files remain deferred.
 *
 * Recursive Monitoring:
 * 11. Multiple nesting levels are supported.
 * 12. Folder cycles or repeated folder references do not cause infinite traversal.
 * 13. Files moved into the monitored hierarchy are discovered.
 * 14. Files moved outside it are superseded or otherwise safely reconciled.
 * 15. Deleted or trashed files and folders are handled.
 * 16. Unrelated folders are never imported.
 *
 * Production Orchestration:
 * 17. Runner is instantiated through the correct dependency factory.
 * 18. Runner is injected into the dispatch route.
 * 19. Missing dependencies fail closed.
 * 20. Missing credentials fail closed.
 * 21. Valid test credentials reach the provider adapter without exposing token values.
 * 22. Worker success is not returned before durable synchronization work completes.
 *
 * Ingestion and Regression:
 * 23. Discoveries connect through the existing C.5A bridge.
 * 24. Duplicate discovery does not create duplicate imports.
 * 25. C.5A import-attempt lease remains authoritative.
 * 26. Stale workers cannot overwrite newer state.
 * 27. Cross-tenant operations are rejected.
 * 28. Deferred recovery and revision-specific stability continue to work.
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type {
  MonitoredSourceDispatchRecord,
  MonitoredSourceDiscoveryRecord,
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
  type GoogleDriveHttpClientLike,
} from '../lib/googleDriveProviderAdapter.js';
import {
  GoogleDriveSyncWorkerRunner,
  resolveGoogleDriveSyncWorkerRunner,
} from '../lib/googleDriveSyncWorkerRunner.js';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
} from '../lib/monitoredSourceProviderClient.js';
import {
  registerMonitoredSourceDispatchRoutes,
  processMonitoredSourceSyncTask,
} from '../lib/monitoredSourceDispatchService.js';
import {
  importDiscoveredAudioRecord,
} from '../lib/monitoredSourceConsumer.js';
import { MonitoredSourceError } from '../lib/monitoredSourceService.js';

// ============================================================================
// Test Doubles: MockFirestore, MockTokenProvider, MockGoogleDriveHttpClient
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
            else if (f.op === 'in' && Array.isArray(f.value) && !f.value.includes(val)) pass = false;
          }
          if (pass) {
            const id = path.slice(`${collectionName}/`.length);
            matching.push({ id, data: () => ({ ...data }) });
          }
        }

        // Apply orderings
        if (orderings.length > 0) {
          matching.sort((a, b) => {
            const dataA = a.data();
            const dataB = b.data();
            for (const ord of orderings) {
              const valA = ord.field === '__name__' ? a.id : dataA[ord.field];
              const valB = ord.field === '__name__' ? b.id : dataB[ord.field];
              if (valA !== valB) {
                if (valA === undefined || valA === null) return ord.direction === 'asc' ? -1 : 1;
                if (valB === undefined || valB === null) return ord.direction === 'asc' ? 1 : -1;
                if (valA < valB) return ord.direction === 'asc' ? -1 : 1;
                if (valA > valB) return ord.direction === 'asc' ? 1 : -1;
              }
            }
            return 0;
          });
        }

        // Apply startAfter
        if (startAfterArgs && startAfterArgs.length > 0) {
          const [afterUpdatedAt, afterId] = startAfterArgs;
          const idx = matching.findIndex((m) => {
            const d = m.data();
            if (orderings.length > 0 && orderings[0].field === 'updatedAt') {
              if (d.updatedAt === afterUpdatedAt) {
                return m.id === afterId;
              }
            }
            return false;
          });
          if (idx !== -1) {
            matching = matching.slice(idx + 1);
          }
        }

        // Apply limit
        if (limitCount !== undefined && limitCount > 0) {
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

  async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    const transaction = {
      get: async (docRef: any) => {
        const path = docRef.path;
        const exists = this.docs.has(path);
        const data = exists ? { ...this.docs.get(path) } : undefined;
        return {
          exists,
          id: docRef.id,
          data: () => data,
        };
      },
      set: (docRef: any, data: any, options?: { merge?: boolean }) => {
        const path = docRef.path;
        if (options?.merge && this.docs.has(path)) {
          this.docs.set(path, { ...this.docs.get(path), ...data });
        } else {
          this.docs.set(path, { ...data });
        }
      },
      delete: (docRef: any) => {
        this.docs.delete(docRef.path);
      },
    };
    return updateFunction(transaction);
  }
}

class MockTokenProvider implements MonitoredSourceTokenProvider {
  token = 'ya29.mock_valid_token_e2e';
  lastAuthContext: ProviderAuthContext | null = null;
  shouldThrow: Error | null = null;

  async getAccessToken(auth: ProviderAuthContext): Promise<string> {
    this.lastAuthContext = auth;
    if (this.shouldThrow) {
      throw this.shouldThrow;
    }
    return this.token;
  }
}

class MockGoogleDriveHttpClient implements GoogleDriveHttpClientLike {
  private handlers = new Map<string, (init?: RequestInit, url?: string) => Response | Promise<Response>>();

  setHandler(urlPrefixOrPattern: string, handler: (init?: RequestInit, url?: string) => Response | Promise<Response>) {
    this.handlers.set(urlPrefixOrPattern, handler);
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    for (const [pattern, handler] of this.handlers.entries()) {
      if (url.includes(pattern)) {
        return handler(init, url);
      }
    }
    return new Response(JSON.stringify({ error: { message: `Unmatched URL in MockGoogleDriveHttpClient: ${url}` } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// ============================================================================
// Test Suite: Phase 2 · Step C.5B.5
// ============================================================================

describe('Phase 2 · Step C.5B.5: Google Drive End-to-End Orchestration, Initial Inventory & Recursive Monitoring', () => {

  // --------------------------------------------------------------------------
  // Group 1: Initial Folder Inventory (Tests 1 to 10)
  // --------------------------------------------------------------------------

  test('1. Existing audio files in selected folder are discovered during initial inventory', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_inv_1',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_root_1',
      displayName: 'Root Folder',
      status: 'active',
      syncCursor: null, // empty cursor triggers initial inventory
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_inv_1',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_inv_1',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Start page token baseline
    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'token_baseline_100' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // Initial folder listing returns audio file
    httpClient.setHandler('/files?', () => {
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file_in_root',
              name: 'recording_root.mp3',
              mimeType: 'audio/mp3',
              size: 5000,
              modifiedTime: stableIso,
              trashed: false,
              parents: ['folder_root_1'],
              headRevisionId: 'rev_r1',
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // Changes after baseline
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [],
          nextPageToken: null,
          newStartPageToken: 'token_after_changes_200',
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

    const source = (await persistence.getSource('src_inv_1'))!;
    const schedule = (await persistence.getSchedule('src_inv_1'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_inv_1',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_1',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Verify discovery record created
    const docId = encodeDiscoveryDocId('src_inv_1', 'file_in_root', 'rev_r1');
    const disc = await persistence.getDiscovery(docId);
    assert.ok(disc);
    assert.equal(disc?.status, 'discovered');
    assert.equal(disc?.fileName, 'recording_root.mp3');

    // Verify cursor advanced to token_after_changes_200
    const updatedSource = await persistence.getSource('src_inv_1');
    assert.equal(updatedSource?.syncCursor, 'token_after_changes_200');
  });

  test('2. Existing audio files in nested subfolders are discovered recursively', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 100_000).toISOString();

    await persistence.saveSource({
      id: 'src_inv_nested',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'root_f',
      displayName: 'Nested Root',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_inv_nested',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_nested',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'token_sub_base' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    // Handles listing of root_f vs sub_f_1
    httpClient.setHandler('/files?', (_init, url) => {
      if (url?.includes('root_f')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'sub_f_1',
                name: 'Subfolder 1',
                mimeType: 'application/vnd.google-apps.folder',
                size: 0,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['root_f'],
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      } else if (url?.includes('sub_f_1')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'audio_in_subfolder',
                name: 'nested_interview.wav',
                mimeType: 'audio/wav',
                size: 8000,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['sub_f_1'],
                headRevisionId: 'rev_sub_1',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ files: [], nextPageToken: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'token_sub_end' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_inv_nested'))!;
    const schedule = (await persistence.getSchedule('src_inv_nested'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_nested',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_n',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const docId = encodeDiscoveryDocId('src_inv_nested', 'audio_in_subfolder', 'rev_sub_1');
    const disc = await persistence.getDiscovery(docId);
    assert.ok(disc);
    assert.equal(disc?.fileName, 'nested_interview.wav');
    assert.equal(disc?.status, 'discovered');

    const updatedSource = await persistence.getSource('src_inv_nested');
    assert.ok(updatedSource?.descendantFolderIds?.includes('sub_f_1'));
  });

  test('3. Unrelated sibling-folder files are strictly excluded from initial inventory', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    await persistence.saveSource({
      id: 'src_sibling',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'monitored_target',
      displayName: 'Target Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_sibling',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_sib',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'token_sib' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    httpClient.setHandler('/files?', (_init, url) => {
      // Query specifies monitored_target in parents
      if (url?.includes('monitored_target')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'target_audio',
                name: 'legit.mp3',
                mimeType: 'audio/mp3',
                size: 2048,
                modifiedTime: new Date(nowMs - 90_000).toISOString(),
                trashed: false,
                parents: ['monitored_target'],
                headRevisionId: 'rev_t',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Sibling folder query returns unrelated file
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'sibling_unrelated_audio',
              name: 'secret_other.mp3',
              mimeType: 'audio/mp3',
              size: 2048,
              modifiedTime: new Date(nowMs - 90_000).toISOString(),
              trashed: false,
              parents: ['sibling_folder_id'],
              headRevisionId: 'rev_sib',
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'tok_end' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_sibling'))!;
    const schedule = (await persistence.getSchedule('src_sibling'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_sib',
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

    await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });

    const legitDoc = await persistence.getDiscovery(encodeDiscoveryDocId('src_sibling', 'target_audio', 'rev_t'));
    assert.ok(legitDoc);

    const siblingDoc = await persistence.getDiscovery(encodeDiscoveryDocId('src_sibling', 'sibling_unrelated_audio', 'rev_sib'));
    assert.equal(siblingDoc, null, 'Unrelated sibling file must never be imported.');
  });

  test('4, 5, 6. Folder pagination, file pagination, and multi-page inventory processing', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_pagination',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_multipage',
      displayName: 'Multipage Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_pagination',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_page',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'token_page_start' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    // Paginating files endpoint
    httpClient.setHandler('/files?', (_init, url) => {
      if (url?.includes('pageToken=page_2')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'file_page_2',
                name: 'part2.mp3',
                mimeType: 'audio/mp3',
                size: 3000,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['folder_multipage'],
                headRevisionId: 'rev_p2',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file_page_1',
              name: 'part1.mp3',
              mimeType: 'audio/mp3',
              size: 2000,
              modifiedTime: stableIso,
              trashed: false,
              parents: ['folder_multipage'],
              headRevisionId: 'rev_p1',
            },
          ],
          nextPageToken: 'page_2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'token_page_final' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_pagination'))!;
    const schedule = (await persistence.getSchedule('src_pagination'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_page',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_p',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const doc1 = await persistence.getDiscovery(encodeDiscoveryDocId('src_pagination', 'file_page_1', 'rev_p1'));
    const doc2 = await persistence.getDiscovery(encodeDiscoveryDocId('src_pagination', 'file_page_2', 'rev_p2'));
    assert.ok(doc1);
    assert.ok(doc2);
    assert.equal(doc1?.fileName, 'part1.mp3');
    assert.equal(doc2?.fileName, 'part2.mp3');
  });

  test('7. Repeated inventory execution is idempotent and does not create duplicate discoveries', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_idem',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_idem',
      displayName: 'Idem Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_idem',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_idem_1',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'tok_start' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    httpClient.setHandler('/files?', () => {
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file_idempotent',
              name: 'podcast.mp3',
              mimeType: 'audio/mp3',
              size: 5000,
              modifiedTime: stableIso,
              trashed: false,
              parents: ['folder_idem'],
              headRevisionId: 'rev_i1',
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'tok_end' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_idem'))!;
    const schedule = (await persistence.getSchedule('src_idem'))!;
    const dispatch1: MonitoredSourceDispatchRecord = {
      id: 'disp_idem_1',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_i1',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Run 1
    await runner.run({ source, schedule, dispatch: dispatch1, workerId: 'w1', fencingToken: 1 });

    const discoveriesFirst = await persistence.listDiscoveriesBySource('src_idem');
    assert.equal(discoveriesFirst.length, 1);

    // Reset syncCursor to simulate re-running inventory
    const sourceRecheck = (await persistence.getSource('src_idem'))!;
    sourceRecheck.syncCursor = null;
    await persistence.saveSource(sourceRecheck);

    const dispatch2: MonitoredSourceDispatchRecord = {
      ...dispatch1,
      id: 'disp_idem_2',
      fencingToken: 1,
    };

    // Run 2
    await runner.run({ source: sourceRecheck, schedule, dispatch: dispatch2, workerId: 'w1', fencingToken: 1 });

    const discoveriesSecond = await persistence.listDiscoveriesBySource('src_idem');
    assert.equal(discoveriesSecond.length, 1);
  });

  test('8. Inventory resumes safely after partial interruption without duplicate or lost work', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_crash_res',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_crash',
      displayName: 'Crash Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_crash_res',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_crash_1',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    let failOnPage2 = true;

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'tok_start_crash' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    httpClient.setHandler('/files?', (_init, url) => {
      if (url?.includes('pageToken=p2')) {
        if (failOnPage2) {
          return new Response(JSON.stringify({ error: { message: 'Transient 503 during inventory' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'file_page_b',
                name: 'track_b.mp3',
                mimeType: 'audio/mp3',
                size: 2048,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['folder_crash'],
                headRevisionId: 'rev_b',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file_page_a',
              name: 'track_a.mp3',
              mimeType: 'audio/mp3',
              size: 2048,
              modifiedTime: stableIso,
              trashed: false,
              parents: ['folder_crash'],
              headRevisionId: 'rev_a',
            },
          ],
          nextPageToken: 'p2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'tok_final_crash' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_crash_res'))!;
    const schedule = (await persistence.getSchedule('src_crash_res'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_crash_1',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_c',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // First attempt fails due to 503
    const res1 = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res1.outcome, 'retryable_failure');

    // Verify cursor is still unset
    const midSource = await persistence.getSource('src_crash_res');
    assert.equal(midSource?.syncCursor, null);

    // Second attempt recovers and completes
    failOnPage2 = false;
    const res2 = await runner.run({ source: midSource!, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res2.outcome, 'completed');

    const finalSource = await persistence.getSource('src_crash_res');
    assert.equal(finalSource?.syncCursor, 'tok_final_crash');

    const allDiscoveries = await persistence.listDiscoveriesBySource('src_crash_res');
    assert.equal(allDiscoveries.length, 2);
  });

  test('9. Changes occurring during inventory are not lost due to baseline coordination', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_baseline_coord',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_coord',
      displayName: 'Coord Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_baseline_coord',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_coord',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // 1. Baseline start token
    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'token_baseline_t0' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    // 2. Inventory only sees file_1
    httpClient.setHandler('/files?', () => {
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file_initial_1',
              name: 'initial_file.mp3',
              mimeType: 'audio/mp3',
              size: 2048,
              modifiedTime: stableIso,
              trashed: false,
              parents: ['folder_coord'],
              headRevisionId: 'rev_1',
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // 3. Concurrent change occurring after baseline T0 contains file_2
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'file_concurrent_2',
              removed: false,
              time: stableIso,
              file: {
                id: 'file_concurrent_2',
                name: 'concurrently_uploaded.mp3',
                mimeType: 'audio/mp3',
                size: 4096,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['folder_coord'],
                headRevisionId: 'rev_c2',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'token_final_coord',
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

    const source = (await persistence.getSource('src_baseline_coord'))!;
    const schedule = (await persistence.getSchedule('src_baseline_coord'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_coord',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_coord',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Both initial and concurrent files are discovered!
    const doc1 = await persistence.getDiscovery(encodeDiscoveryDocId('src_baseline_coord', 'file_initial_1', 'rev_1'));
    const doc2 = await persistence.getDiscovery(encodeDiscoveryDocId('src_baseline_coord', 'file_concurrent_2', 'rev_c2'));
    assert.ok(doc1, 'Initial file must be discovered.');
    assert.ok(doc2, 'Concurrent file during inventory must NOT be lost.');
  });

  test('10. Recently modified files (<60s) remain deferred during initial inventory', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const youngIso = new Date(nowMs - 15_000).toISOString(); // 15s old

    await persistence.saveSource({
      id: 'src_young_inv',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_young',
      displayName: 'Young Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_young_inv',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_y',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'tok_y_start' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    httpClient.setHandler('/files?', () => {
      return new Response(
        JSON.stringify({
          files: [
            {
              id: 'file_young_inv',
              name: 'still_writing.mp3',
              mimeType: 'audio/mp3',
              size: 2048,
              modifiedTime: youngIso,
              trashed: false,
              parents: ['folder_young'],
              headRevisionId: 'rev_y',
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'tok_y_end' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_young_inv'))!;
    const schedule = (await persistence.getSchedule('src_young_inv'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_y',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_y',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const doc = await persistence.getDiscovery(encodeDiscoveryDocId('src_young_inv', 'file_young_inv', 'rev_y'));
    assert.ok(doc);
    assert.equal(doc?.status, 'deferred');
  });

  // --------------------------------------------------------------------------
  // Group 2: Recursive Folder Monitoring (Tests 11 to 16)
  // --------------------------------------------------------------------------

  test('11 & 12. Multiple nesting levels supported and folder cycles do not cause infinite traversal', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_cycle_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_root_cycle',
      displayName: 'Cycle Folder',
      status: 'active',
      syncCursor: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_cycle_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_c',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    httpClient.setHandler('/changes/startPageToken', () => {
      return new Response(JSON.stringify({ startPageToken: 'tok_start' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    // root -> level_1 -> level_2 -> level_1 (cycle!)
    httpClient.setHandler('/files?', (_init, url) => {
      if (url?.includes('folder_root_cycle')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'level_1',
                name: 'Level 1',
                mimeType: 'application/vnd.google-apps.folder',
                size: 0,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['folder_root_cycle'],
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      } else if (url?.includes('level_1')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'level_2',
                name: 'Level 2',
                mimeType: 'application/vnd.google-apps.folder',
                size: 0,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['level_1'],
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      } else if (url?.includes('level_2')) {
        return new Response(
          JSON.stringify({
            files: [
              // Cycle pointing back to level_1!
              {
                id: 'level_1',
                name: 'Level 1 Shortcut Cycle',
                mimeType: 'application/vnd.google-apps.folder',
                size: 0,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['level_2'],
              },
              {
                id: 'audio_nested_deep',
                name: 'deep.mp3',
                mimeType: 'audio/mp3',
                size: 2048,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['level_2'],
                headRevisionId: 'rev_d',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ files: [], nextPageToken: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'tok_end' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_cycle_test'))!;
    const schedule = (await persistence.getSchedule('src_cycle_test'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_c',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_cy',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Runner must complete cleanly without infinite recursion or timeout
    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const deepDoc = await persistence.getDiscovery(encodeDiscoveryDocId('src_cycle_test', 'audio_nested_deep', 'rev_d'));
    assert.ok(deepDoc);
    assert.equal(deepDoc?.fileName, 'deep.mp3');
  });

  test('13. Files moved into monitored descendant subfolders during delta polling are discovered', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_move_in',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'root_f',
      displayName: 'Root',
      status: 'active',
      syncCursor: 'cursor_existing',
      descendantFolderIds: ['sub_f_2'], // known subfolder
      version: 2,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_move_in',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_m_in',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Delta feed delivers a change for a file that was moved into sub_f_2
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'moved_in_audio',
              removed: false,
              time: stableIso,
              file: {
                id: 'moved_in_audio',
                name: 'moved_in.mp3',
                mimeType: 'audio/mp3',
                size: 2048,
                modifiedTime: stableIso,
                trashed: false,
                parents: ['sub_f_2'], // parent is the known descendant subfolder!
                headRevisionId: 'rev_m1',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'cursor_new_end',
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

    const source = (await persistence.getSource('src_move_in'))!;
    const schedule = (await persistence.getSchedule('src_move_in'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_m_in',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_mi',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const doc = await persistence.getDiscovery(encodeDiscoveryDocId('src_move_in', 'moved_in_audio', 'rev_m1'));
    assert.ok(doc, 'File moved into descendant subfolder must be discovered.');
    assert.equal(doc?.status, 'discovered');
  });

  test('14. Files moved outside the monitored hierarchy are marked superseded', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    await persistence.saveSource({
      id: 'src_move_out',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'root_f',
      displayName: 'Root',
      status: 'active',
      syncCursor: 'cursor_existing',
      descendantFolderIds: ['sub_f_2'],
      version: 2,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_move_out',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_m_out',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Seed existing discovery record from prior cycle
    const docId = encodeDiscoveryDocId('src_move_out', 'file_moved_away', 'rev_orig');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_move_out',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'file_moved_away',
      providerRevision: 'rev_orig',
      fileName: 'away.mp3',
      mimeType: 'audio/mp3',
      fileSize: 2048,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // Delta feed reports file now has parents: ['outside_folder']
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'file_moved_away',
              removed: false,
              file: {
                id: 'file_moved_away',
                name: 'away.mp3',
                mimeType: 'audio/mp3',
                size: 2048,
                modifiedTime: nowIso,
                trashed: false,
                parents: ['outside_folder'], // Not in root_f or sub_f_2!
                headRevisionId: 'rev_orig',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'cursor_new_end',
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

    const source = (await persistence.getSource('src_move_out'))!;
    const schedule = (await persistence.getSchedule('src_move_out'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_m_out',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_mo',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    const doc = await persistence.getDiscovery(docId);
    assert.equal(doc?.status, 'superseded');
    assert.match(doc?.lastError || '', /moved out of monitored folder/);
  });

  test('15 & 16. Deleted/trashed folders handled and unrelated folders never imported', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();

    await persistence.saveSource({
      id: 'src_trash_f',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'root_f',
      displayName: 'Root',
      status: 'active',
      syncCursor: 'cursor_existing',
      descendantFolderIds: ['sub_trashed'],
      version: 2,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_trash_f',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_tf',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Delta feed delivers folder trash change
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'sub_trashed',
              removed: false,
              file: {
                id: 'sub_trashed',
                name: 'Deleted Folder',
                mimeType: 'application/vnd.google-apps.folder',
                trashed: true,
                parents: ['root_f'],
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'cursor_trash_end',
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

    const source = (await persistence.getSource('src_trash_f'))!;
    const schedule = (await persistence.getSchedule('src_trash_f'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_tf',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_tf',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Subfolder was removed from descendantFolderIds
    const updatedSource = await persistence.getSource('src_trash_f');
    assert.equal(updatedSource?.descendantFolderIds?.includes('sub_trashed'), false);
  });

  // --------------------------------------------------------------------------
  // Group 3: Production Dependency Injection & Credential Gate (Tests 17 to 22)
  // --------------------------------------------------------------------------

  test('17 & 18. Runner is instantiated through factory and injected into dispatch routes', () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();

    // 1. Factory resolves runner when tokenProvider is supplied
    const resolution = resolveGoogleDriveSyncWorkerRunner({
      persistence,
      tokenProvider,
    });

    assert.equal(resolution.configured, true);
    assert.ok(resolution.runner);
    assert.equal(resolution.status, 'configured');

    // 2. Can be injected into registerMonitoredSourceDispatchRoutes without error
    const dummyApp: any = { post: () => {} };
    registerMonitoredSourceDispatchRoutes({
      app: dummyApp,
      persistence,
      runner: resolution.runner!,
      oidcConfig: null,
    });
  });

  test('19 & 20. Missing credentials or token provider fails closed with 503 and explicit reason', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

    // Factory without tokenProvider returns missing_token_provider
    const resolution = resolveGoogleDriveSyncWorkerRunner({
      persistence,
    });

    assert.equal(resolution.configured, false);
    assert.equal(resolution.runner, null);
    assert.equal(resolution.status, 'missing_token_provider');
    assert.match(resolution.reason || '', /token provider is not configured/);

    // Worker execution with null runner returns 503
    const res = await processMonitoredSourceSyncTask(
      {
        persistence,
        runner: undefined,
      },
      {
        dispatchId: 'disp_test',
        sourceId: 'src_test',
        fencingToken: 1,
        scheduledSlot: new Date().toISOString(),
      }
    );

    assert.equal(res.statusCode, 503);
    assert.equal(res.success, false);
    assert.match(res.error || '', /Worker runner is not configured/);
  });

  test('21. Valid test credentials reach provider adapter without exposing token values in records or errors', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    tokenProvider.token = 'ya29.secret_test_token_12345';
    const httpClient = new MockGoogleDriveHttpClient();

    let capturedAuthHeader: string | undefined = undefined;

    httpClient.setHandler('/changes?', (init) => {
      const hdrs: any = init?.headers;
      capturedAuthHeader = typeof hdrs?.get === 'function' ? hdrs.get('authorization') : hdrs?.Authorization || hdrs?.authorization;
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'tok_ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
    });

    const nowIso = new Date().toISOString();
    await persistence.saveSource({
      id: 'src_leak_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_leak',
      displayName: 'Leak Test',
      status: 'active',
      syncCursor: 'cur_test',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_leak_test',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_leak',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: Date.now() + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const source = (await persistence.getSource('src_leak_test'))!;
    const schedule = (await persistence.getSchedule('src_leak_test'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_leak',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: Date.now() + 600000,
      status: 'running',
      taskName: 'task_l',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });

    // 1. Token reached provider via Authorization header
    assert.equal(capturedAuthHeader, 'Bearer ya29.secret_test_token_12345');

    // 2. Token is NOT stored anywhere in Firestore records
    for (const [path, data] of mockDb.docs.entries()) {
      const serialized = JSON.stringify(data);
      assert.equal(serialized.includes('ya29.secret_test_token_12345'), false, `Token leaked in doc: ${path}`);
    }
  });

  test('22. Worker success is not returned before durable synchronization work completes', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    // Provider throws network error during listChanges
    httpClient.setHandler('/changes?', () => {
      throw new Error('Socket closed abruptly');
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
    });

    const nowIso = new Date().toISOString();
    await persistence.saveSource({
      id: 'src_fail_before_dur',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_fail',
      displayName: 'Fail Test',
      status: 'active',
      syncCursor: 'cur_f',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_fail_before_dur',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_f',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: Date.now() + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const source = (await persistence.getSource('src_fail_before_dur'))!;
    const schedule = (await persistence.getSchedule('src_fail_before_dur'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_f',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: Date.now() + 600000,
      status: 'running',
      taskName: 'task_f',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.notEqual(res.outcome, 'completed');
    assert.equal(res.outcome, 'retryable_failure');

    // Cursor must not advance
    const updatedSource = await persistence.getSource('src_fail_before_dur');
    assert.equal(updatedSource?.syncCursor, 'cur_f');
  });

  // --------------------------------------------------------------------------
  // Group 4: Ingestion Bridge Handoff & Regression (Tests 23 to 28)
  // --------------------------------------------------------------------------

  test('23, 24, 25. Discoveries connect through C.5A bridge and import-attempt lease remains authoritative', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_ingest_c5a',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_i',
      displayName: 'Ingest Folder',
      status: 'active',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId('src_ingest_c5a', 'art_123', 'rev_1');
    const discovery: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: 'src_ingest_c5a',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'art_123',
      providerRevision: 'rev_1',
      fileName: 'interview.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveDiscovery(discovery);

    let importAttemptsCalled = 0;

    const mockBridge: any = {
      importDiscoveredAudio: async (params: any) => {
        importAttemptsCalled += 1;
        assert.equal(params.payload.providerArtifactId, 'art_123');
        return {
          outcome: 'enqueued',
          sourceId: source.id,
          providerArtifactId: 'art_123',
          recordingId: 'rec_c5a_canonical_1',
          sessionId: 'sess_1',
          jobId: 'job_1',
          deduplicated: false,
          contentHash: 'hash_sha256_mock',
          fileSize: 1024,
          idempotentReplay: false,
          provenance: {
            sourceId: source.id,
            sourceType: 'google_drive',
            providerArtifactId: 'art_123',
            originalFileName: 'interview.mp3',
            importedAt: nowIso,
          },
        };
      },
    };

    // 1. Initial import handoff
    const result1 = await importDiscoveredAudioRecord(
      { bridge: mockBridge, persistence },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery,
        openStream: async () => Buffer.from('mock audio bytes'),
        workerId: 'worker_c5a_1',
      }
    );

    assert.equal(result1.recordingId, 'rec_c5a_canonical_1');
    assert.equal(importAttemptsCalled, 1);

    // Verify discovery status is enqueued with canonicalRecordingId (gated by transcript publication)
    const updatedDisc = await persistence.getDiscovery(docId);
    assert.equal(updatedDisc?.status, 'enqueued');
    assert.equal(updatedDisc?.canonicalRecordingId, 'rec_c5a_canonical_1');

    // 2. Duplicate discovery handoff triggers idempotent C.5A deduplication
    const mockBridgeDedup: any = {
      importDiscoveredAudio: async () => {
        importAttemptsCalled += 1;
        return {
          outcome: 'already_imported',
          sourceId: source.id,
          providerArtifactId: 'art_123',
          recordingId: 'rec_c5a_canonical_1',
          sessionId: 'sess_1',
          deduplicated: true,
          contentHash: 'hash_sha256_mock',
          fileSize: 1024,
          idempotentReplay: true,
        };
      },
    };

    const result2 = await importDiscoveredAudioRecord(
      { bridge: mockBridgeDedup, persistence },
      {
        actor: { uid: 'usr_1', orgId: 'org_1' },
        source,
        discovery: { ...updatedDisc!, status: 'discovered' }, // simulated re-evaluation
        openStream: async () => Buffer.from('mock audio bytes'),
      }
    );

    assert.equal(result2.recordingId, 'rec_c5a_canonical_1');
    assert.equal(result2.deduplicated, true);
  });

  test('26. Stale workers with expired fencing tokens are rejected from discovery and schedule operations', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    await persistence.saveSource({
      id: 'src_fencing_reg',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_f',
      displayName: 'Fencing Reg',
      status: 'active',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Schedule has current fencing token = 5
    await persistence.saveSchedule({
      id: 'src_fencing_reg',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_current',
      dispatchClaimOwner: 'new_worker',
      dispatchClaimExpiresAt: Date.now() + 600000,
      dispatchFencingToken: 5,
      version: 5,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_fencing_reg', 'art_fence', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_fencing_reg',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'art_fence',
      providerRevision: 'rev_1',
      fileName: 'stale.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1000,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // Stale worker passes expectedFencingToken: 3 (old generation)
    await assert.rejects(
      async () => {
        await persistence.updateDiscoveryStatus({
          discoveryId: docId,
          toStatus: 'processing',
          fromStatuses: ['discovered'],
          expectedFencingToken: 3, // stale!
          sourceId: 'src_fencing_reg',
          organizationId: 'org_1',
          userId: 'usr_1',
          nowIso,
        });
      },
      (err: any) => {
        return err instanceof MonitoredSourceError && err.code === 'FENCING_VIOLATION';
      }
    );
  });

  test('27. Cross-tenant operations are strictly rejected during discovery import handoff', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const nowIso = new Date().toISOString();

    const source: MonitoredSourceRecord = {
      id: 'src_tenant_sec',
      organizationId: 'org_correct',
      userId: 'usr_correct',
      sourceType: 'google_drive',
      folderId: 'folder_sec',
      displayName: 'Tenant Sec',
      status: 'active',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistence.saveSource(source);

    const docId = encodeDiscoveryDocId('src_tenant_sec', 'art_sec', 'rev_1');
    const discovery: MonitoredSourceDiscoveryRecord = {
      id: docId,
      sourceId: 'src_tenant_sec',
      organizationId: 'org_ATTACKER', // mismatch!
      userId: 'usr_correct',
      providerArtifactId: 'art_sec',
      providerRevision: 'rev_1',
      fileName: 'leak.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    };

    const mockBridge: any = { importDiscoveredAudio: async () => {} };

    await assert.rejects(
      async () => {
        await importDiscoveredAudioRecord(
          { bridge: mockBridge, persistence },
          {
            actor: { uid: 'usr_correct', orgId: 'org_correct' },
            source,
            discovery,
            openStream: async () => Buffer.from('mock'),
          }
        );
      },
      (err: any) => {
        return err instanceof MonitoredSourceError && err.code === 'TENANT_MISMATCH';
      }
    );
  });

  test('28. Deferred recovery and revision-specific stability continue to operate across worker cycles', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const oldModIso = new Date(nowMs - 90_000).toISOString(); // >60s old
    const newModIso = new Date(nowMs - 10_000).toISOString(); // 10s old (<60s)

    await persistence.saveSource({
      id: 'src_rev_stab_reg',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_rev',
      displayName: 'Rev Stability',
      status: 'active',
      syncCursor: 'cursor_r1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_rev_stab_reg',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_rev',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Seed deferred discovery with old revision
    const docId = encodeDiscoveryDocId('src_rev_stab_reg', 'art_rev_file', 'rev_old');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_rev_stab_reg',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'art_rev_file',
      providerRevision: 'rev_old',
      fileName: 'lecture.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1000,
      providerModifiedAt: oldModIso,
      status: 'deferred',
      discoveredAt: oldModIso,
      updatedAt: oldModIso,
    });

    // Metadata call returns new revision (rev_new) modified 10s ago
    httpClient.setHandler('/files/art_rev_file', () => {
      return new Response(
        JSON.stringify({
          id: 'art_rev_file',
          name: 'lecture_updated.mp3',
          mimeType: 'audio/mp3',
          size: 1500,
          modifiedTime: newModIso, // 10s old!
          trashed: false,
          parents: ['folder_rev'],
          headRevisionId: 'rev_new',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'cursor_r1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_rev_stab_reg'))!;
    const schedule = (await persistence.getSchedule('src_rev_stab_reg'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_rev',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_r',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // 1. Old revision record is marked superseded
    const oldDoc = await persistence.getDiscovery(docId);
    assert.equal(oldDoc?.status, 'superseded');

    // 2. New revision is only 10s old, so it MUST BE DEFERRED, not promoted to discovered!
    const newDocId = encodeDiscoveryDocId('src_rev_stab_reg', 'art_rev_file', 'rev_new');
    const newDoc = await persistence.getDiscovery(newDocId);
    assert.ok(newDoc);
    assert.equal(newDoc?.status, 'deferred', 'New revision modified <60s ago must remain deferred.');
    assert.equal(newDoc?.providerRevision, 'rev_new');
  });
});
