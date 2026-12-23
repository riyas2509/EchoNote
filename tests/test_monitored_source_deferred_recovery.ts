/**
 * EchoNote Test Suite: Phase 2 · Step C.5B.4.2
 * Durable Deferred Discovery Recovery (Remediating DEF-C5B4-01)
 *
 * Verifies:
 * 1. File modified at T0; worker runs at T0+15s; record becomes deferred.
 * 2. Cursor advances after deferred record is durably persisted.
 * 3. No further Google Drive modification occurs.
 * 4. Worker runs after T0+60s and promotes the record to an importable discovery.
 * 5. A deferred file that remains under 60 seconds is not promoted.
 * 6. More than 100 deferred records are eventually processed across pages.
 * 7. Pagination does not skip records when statuses change during processing.
 * 8. A stale fencing token cannot promote a deferred record.
 * 9. A different tenant cannot read or promote another tenant's deferred record.
 * 10. Concurrent workers cannot perform conflicting promotions.
 * 11. A deleted or removed file is not promoted.
 * 12. A moved file outside the monitored folder is not promoted.
 * 13. A changed revision is handled without importing stale metadata.
 * 14. A retryable metadata lookup failure preserves recoverability.
 * 15. A permanent metadata error is represented explicitly.
 * 16. Repeated worker execution is idempotent.
 * 17. Deferred recovery failure does not advance or regress the provider cursor incorrectly.
 * 18. Existing C.5B.3 dispatch and C.5B.2 persistence behavior remains compatible.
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
import { GoogleDriveSyncWorkerRunner } from '../lib/googleDriveSyncWorkerRunner.js';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
  type ProviderFileMetadata,
} from '../lib/monitoredSourceProviderClient.js';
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
  handlers = new Map<string, (init?: RequestInit, url?: string) => Response | Promise<Response>>();
  calls: Array<{ url: string; init?: RequestInit }> = [];

  setHandler(urlPrefixOrPattern: string, handler: (init?: RequestInit, url?: string) => Response | Promise<Response>) {
    this.handlers.set(urlPrefixOrPattern, handler);
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    this.calls.push({ url, init });
    for (const [pattern, handler] of this.handlers.entries()) {
      if (url.includes(pattern)) {
        return handler(init, url);
      }
    }
    return new Response(JSON.stringify({ error: { message: `No mock handler for ${url}` } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

// ============================================================================
// Test Suite: Step C.5B.4.2 Durable Deferred Discovery Recovery
// ============================================================================

describe('Phase 2 · Step C.5B.4.2: Durable Deferred Discovery Recovery', () => {

  test('1 & 2. File modified at T0; worker runs at T0+15s; record becomes deferred; cursor advances after durable persistence', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const t0Ms = 1700000000000;
    const t0Iso = new Date(t0Ms).toISOString();
    const runMs = t0Ms + 15_000; // T0 + 15 seconds (< 60s stability window)
    const runIso = new Date(runMs).toISOString();

    await persistence.saveSource({
      id: 'src_def_1',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_def_1',
      displayName: 'Deferred Folder',
      status: 'active',
      syncCursor: 'cursor_t0',
      version: 1,
      createdAt: t0Iso,
      updatedAt: t0Iso,
    });

    await persistence.saveSchedule({
      id: 'src_def_1',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: runIso,
      activeDispatchId: 'disp_def_1',
      dispatchClaimOwner: 'worker_1',
      dispatchClaimExpiresAt: runMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: runIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [
            {
              changeType: 'file',
              fileId: 'f_young',
              removed: false,
              time: t0Iso,
              file: {
                id: 'f_young',
                name: 'meeting_young.mp3',
                mimeType: 'audio/mp3',
                size: '2048',
                modifiedTime: t0Iso,
                trashed: false,
                parents: ['folder_def_1'],
                headRevisionId: 'rev_y_1',
              },
            },
          ],
          nextPageToken: null,
          newStartPageToken: 'cursor_t1_advanced',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => runMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_def_1'))!;
    const schedule = (await persistence.getSchedule('src_def_1'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_def_1',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'worker_1',
      claimExpiresAt: runMs + 600000,
      status: 'running',
      taskName: 'task_def_1',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: runIso,
      updatedAt: runIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'worker_1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // 1. Verify record is deferred
    const docId = encodeDiscoveryDocId(source.id, 'f_young', 'rev_y_1');
    const discovery = await persistence.getDiscovery(docId);
    assert.ok(discovery);
    assert.equal(discovery?.status, 'deferred');
    assert.equal(discovery?.providerArtifactId, 'f_young');

    // 2. Verify cursor advanced after durable persistence
    const updatedSource = await persistence.getSource('src_def_1');
    assert.equal(updatedSource?.syncCursor, 'cursor_t1_advanced');
  });

  test('3 & 4. No further Drive modification; worker runs after T0+60s and promotes record to discovered', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const t0Ms = 1700000000000;
    const t0Iso = new Date(t0Ms).toISOString();
    const secondRunMs = t0Ms + 75_000; // T0 + 75 seconds (>= 60s stability window)
    const secondRunIso = new Date(secondRunMs).toISOString();

    await persistence.saveSource({
      id: 'src_def_promote',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_p',
      displayName: 'Promote Folder',
      status: 'active',
      syncCursor: 'cursor_t1_advanced',
      version: 2,
      createdAt: t0Iso,
      updatedAt: t0Iso,
    });

    await persistence.saveSchedule({
      id: 'src_def_promote',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: secondRunIso,
      activeDispatchId: 'disp_p_2',
      dispatchClaimOwner: 'worker_2',
      dispatchClaimExpiresAt: secondRunMs + 600000,
      dispatchFencingToken: 2,
      version: 2,
      updatedAt: secondRunIso,
    });

    // Seed the deferred record from prior cycle
    const docId = encodeDiscoveryDocId('src_def_promote', 'f_young', 'rev_y_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_def_promote',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_young',
      providerRevision: 'rev_y_1',
      fileName: 'meeting_young.mp3',
      mimeType: 'audio/mp3',
      fileSize: 2048,
      providerModifiedAt: t0Iso,
      status: 'deferred',
      discoveredAt: t0Iso,
      updatedAt: t0Iso,
    });

    // 3. No further changes emitted by Changes API
    httpClient.setHandler('/changes?', () => {
      return new Response(
        JSON.stringify({
          changes: [],
          nextPageToken: null,
          newStartPageToken: 'cursor_t1_advanced',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // Mock getFileMetadata for authoritative provider revalidation
    httpClient.setHandler('/files/f_young', () => {
      return new Response(
        JSON.stringify({
          id: 'f_young',
          name: 'meeting_young.mp3',
          mimeType: 'audio/mp3',
          size: '2048',
          modifiedTime: t0Iso,
          trashed: false,
          parents: ['folder_p'],
          headRevisionId: 'rev_y_1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => secondRunMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_def_promote'))!;
    const schedule = (await persistence.getSchedule('src_def_promote'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_p_2',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 2,
      claimOwner: 'worker_2',
      claimExpiresAt: secondRunMs + 600000,
      status: 'running',
      taskName: 'task_p_2',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: secondRunIso,
      updatedAt: secondRunIso,
    };

    // 4. Run worker
    const res = await runner.run({ source, schedule, dispatch, workerId: 'worker_2', fencingToken: 2 });
    assert.equal(res.outcome, 'completed');

    // Verify record was promoted to 'discovered'
    const promoted = await persistence.getDiscovery(docId);
    assert.ok(promoted);
    assert.equal(promoted?.status, 'discovered');
    assert.equal(promoted?.providerArtifactId, 'f_young');

    // Cursor remains intact
    const finalSource = await persistence.getSource('src_def_promote');
    assert.equal(finalSource?.syncCursor, 'cursor_t1_advanced');
  });

  test('5. A deferred file that remains under 60 seconds is not promoted', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const t0Ms = 1700000000000;
    const t0Iso = new Date(t0Ms).toISOString();
    const checkMs = t0Ms + 35_000; // 35 seconds (< 60s)
    const checkIso = new Date(checkMs).toISOString();

    await persistence.saveSource({
      id: 'src_def_unstable',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_u',
      displayName: 'Unstable Folder',
      status: 'active',
      syncCursor: 'c_u_1',
      version: 1,
      createdAt: t0Iso,
      updatedAt: t0Iso,
    });

    await persistence.saveSchedule({
      id: 'src_def_unstable',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: checkIso,
      activeDispatchId: 'disp_u',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: checkMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: checkIso,
    });

    const docId = encodeDiscoveryDocId('src_def_unstable', 'f_still_young', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_def_unstable',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_still_young',
      providerRevision: 'rev_1',
      fileName: 'uploading.wav',
      mimeType: 'audio/wav',
      fileSize: 4096,
      providerModifiedAt: t0Iso,
      status: 'deferred',
      discoveredAt: t0Iso,
      updatedAt: t0Iso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_u_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => checkMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_def_unstable'))!;
    const schedule = (await persistence.getSchedule('src_def_unstable'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_u',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: checkMs + 600000,
      status: 'running',
      taskName: 'task_u',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: checkIso,
      updatedAt: checkIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Must NOT be promoted
    const record = await persistence.getDiscovery(docId);
    assert.equal(record?.status, 'deferred');
  });

  test('6. More than 100 deferred records are eventually processed across pages', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString(); // 90s stable

    await persistence.saveSource({
      id: 'src_many_def',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_many',
      displayName: 'Many Folder',
      status: 'active',
      syncCursor: 'cursor_many_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_many_def',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_many',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // Seed 120 deferred records (exceeds single page limit of 50 or 100)
    for (let i = 0; i < 120; i++) {
      const docId = encodeDiscoveryDocId('src_many_def', `f_${i}`, `rev_${i}`);
      await persistence.saveDiscovery({
        id: docId,
        sourceId: 'src_many_def',
        organizationId: 'org_1',
        userId: 'usr_1',
        providerArtifactId: `f_${i}`,
        providerRevision: `rev_${i}`,
        fileName: `meeting_${i}.mp3`,
        mimeType: 'audio/mp3',
        fileSize: 1024,
        providerModifiedAt: stableIso,
        status: 'deferred',
        discoveredAt: stableIso,
        updatedAt: new Date(nowMs - 90_000 + i * 10).toISOString(),
      });
    }

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'cursor_many_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    httpClient.setHandler('/files/', (_init, url) => {
      const match = url?.match(/\/files\/([^?]+)/);
      const fileId = match ? decodeURIComponent(match[1]) : 'f_0';
      const idx = fileId.replace('f_', '');
      return new Response(
        JSON.stringify({
          id: fileId,
          name: `meeting_${idx}.mp3`,
          mimeType: 'audio/mp3',
          size: '1024',
          modifiedTime: stableIso,
          trashed: false,
          parents: ['folder_many'],
          headRevisionId: `rev_${idx}`,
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

    const source = (await persistence.getSource('src_many_def'))!;
    const schedule = (await persistence.getSchedule('src_many_def'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_many',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_many',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Verify all 120 are now discovered
    const remainingDeferred = await persistence.listDiscoveriesBySource('src_many_def', { status: 'deferred' });
    assert.equal(remainingDeferred.length, 0);

    const discovered = await persistence.listDiscoveriesBySource('src_many_def', { status: 'discovered', limit: 200 });
    assert.equal(discovered.length, 120);
  });

  test('7. Pagination does not skip records when statuses change during processing', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();
    const unstableIso = new Date(nowMs - 20_000).toISOString();

    await persistence.saveSource({
      id: 'src_mixed_pages',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_mixed',
      displayName: 'Mixed Folder',
      status: 'active',
      syncCursor: 'c_mixed_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_mixed_pages',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_mixed',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    // 60 stable records and 60 unstable records (total 120)
    for (let i = 0; i < 120; i++) {
      const isStable = i % 2 === 0;
      const modTime = isStable ? stableIso : unstableIso;
      const docId = encodeDiscoveryDocId('src_mixed_pages', `f_mix_${i}`, `rev_${i}`);
      await persistence.saveDiscovery({
        id: docId,
        sourceId: 'src_mixed_pages',
        organizationId: 'org_1',
        userId: 'usr_1',
        providerArtifactId: `f_mix_${i}`,
        providerRevision: `rev_${i}`,
        fileName: `mix_${i}.mp3`,
        mimeType: 'audio/mp3',
        fileSize: 1024,
        providerModifiedAt: modTime,
        status: 'deferred',
        discoveredAt: modTime,
        updatedAt: new Date(nowMs - 100_000 + i * 10).toISOString(),
      });
    }

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_mixed_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    httpClient.setHandler('/files/', (_init, url) => {
      const match = url?.match(/\/files\/([^?]+)/);
      const fileId = match ? decodeURIComponent(match[1]) : 'f_mix_0';
      const idx = fileId.replace('f_mix_', '');
      const isStable = Number(idx) % 2 === 0;
      return new Response(
        JSON.stringify({
          id: fileId,
          name: `mix_${idx}.mp3`,
          mimeType: 'audio/mp3',
          size: '1024',
          modifiedTime: isStable ? stableIso : unstableIso,
          trashed: false,
          parents: ['folder_mixed'],
          headRevisionId: `rev_${idx}`,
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

    const source = (await persistence.getSource('src_mixed_pages'))!;
    const schedule = (await persistence.getSchedule('src_mixed_pages'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_mixed',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_mixed',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Exactly 60 should be discovered, exactly 60 should remain deferred
    const deferredList = await persistence.listDiscoveriesBySource('src_mixed_pages', { status: 'deferred', limit: 200 });
    assert.equal(deferredList.length, 60);

    const discoveredList = await persistence.listDiscoveriesBySource('src_mixed_pages', { status: 'discovered', limit: 200 });
    assert.equal(discoveredList.length, 60);
  });

  test('8. A stale fencing token cannot promote a deferred record', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_fencing_stale',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_f',
      displayName: 'Fencing Folder',
      status: 'active',
      syncCursor: 'c_f_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Schedule has generation 5
    await persistence.saveSchedule({
      id: 'src_fencing_stale',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_f_newer',
      dispatchClaimOwner: 'w_newer',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 5,
      version: 5,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_fencing_stale', 'f_stale_1', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_fencing_stale',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_stale_1',
      providerRevision: 'rev_1',
      fileName: 'stale.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'deferred',
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    httpClient.setHandler('/files/', () => {
      return new Response(
        JSON.stringify({
          id: 'f_stale_1',
          name: 'stale.mp3',
          mimeType: 'audio/mp3',
          size: '1024',
          modifiedTime: stableIso,
          trashed: false,
          parents: ['folder_f'],
          headRevisionId: 'rev_1',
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

    const source = (await persistence.getSource('src_fencing_stale'))!;
    const schedule = (await persistence.getSchedule('src_fencing_stale'))!;
    // Stale dispatch with fencingToken 4 (schedule is already at 5)
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_f_stale',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 4,
      claimOwner: 'w_stale',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_f_stale',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w_stale', fencingToken: 4 });
    assert.equal(res.outcome, 'permanent_failure');

    // Document must remain deferred, untouched by the stale worker
    const doc = await persistence.getDiscovery(docId);
    assert.equal(doc?.status, 'deferred');
  });

  test('9. A different tenant cannot read or promote another tenants deferred record', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

    const nowIso = new Date().toISOString();
    const docId = encodeDiscoveryDocId('src_tenant_a', 'f_secret', 'rev_1');

    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_tenant_a',
      organizationId: 'org_victim',
      userId: 'usr_victim',
      providerArtifactId: 'f_secret',
      providerRevision: 'rev_1',
      fileName: 'secret.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'deferred',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // 1. Querying with attacker tenant returns 0 results
    const results = await persistence.listDiscoveriesBySource('src_tenant_a', {
      organizationId: 'org_attacker',
      userId: 'usr_attacker',
      status: 'deferred',
    });
    assert.equal(results.length, 0);

    // 2. Direct update attempt with attacker tenant throws TENANT_MISMATCH
    await assert.rejects(
      async () => {
        await persistence.updateDiscoveryStatus({
          discoveryId: docId,
          toStatus: 'discovered',
          organizationId: 'org_attacker',
          userId: 'usr_attacker',
        });
      },
      (err: any) => {
        assert.equal(err?.code, 'TENANT_MISMATCH');
        return true;
      }
    );
  });

  test('10. Concurrent workers cannot perform conflicting promotions', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

    const nowIso = new Date().toISOString();
    const docId = encodeDiscoveryDocId('src_race', 'f_race_1', 'rev_1');

    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_race',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_race_1',
      providerRevision: 'rev_1',
      fileName: 'race.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'deferred',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // Worker 1 promotes
    const p1 = await persistence.updateDiscoveryStatus({
      discoveryId: docId,
      toStatus: 'discovered',
      fromStatuses: ['deferred'],
    });
    assert.equal(p1.status, 'discovered');

    // Worker 2 attempts promotion with fromStatuses: ['deferred'] -> fails with INVALID_STATE
    await assert.rejects(
      async () => {
        await persistence.updateDiscoveryStatus({
          discoveryId: docId,
          toStatus: 'discovered',
          fromStatuses: ['deferred'],
        });
      },
      (err: any) => {
        assert.equal(err?.code, 'INVALID_STATE');
        return true;
      }
    );
  });

  test('11. A deleted or removed file is not promoted (marked superseded)', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_del',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_del',
      displayName: 'Deleted Folder',
      status: 'active',
      syncCursor: 'c_del_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_del',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_del',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_del', 'f_deleted', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_del',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_deleted',
      providerRevision: 'rev_1',
      fileName: 'deleted.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'deferred',
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_del_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // 404 NOT FOUND from Google Drive
    httpClient.setHandler('/files/f_deleted', () => {
      return new Response(JSON.stringify({ error: { code: 404, message: 'File not found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_del'))!;
    const schedule = (await persistence.getSchedule('src_del'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_del',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_del',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Record is marked superseded, NOT discovered
    const doc = await persistence.getDiscovery(docId);
    assert.equal(doc?.status, 'superseded');
    assert.match(doc?.lastError || '', /deleted/i);
  });

  test('12. A moved file outside the monitored folder is not promoted (marked superseded)', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_moved',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_target',
      displayName: 'Target Folder',
      status: 'active',
      syncCursor: 'c_m_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_moved',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_m',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_moved', 'f_moved', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_moved',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_moved',
      providerRevision: 'rev_1',
      fileName: 'moved.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'deferred',
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_m_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // File parents now points to 'some_other_folder'
    httpClient.setHandler('/files/f_moved', () => {
      return new Response(
        JSON.stringify({
          id: 'f_moved',
          name: 'moved.mp3',
          mimeType: 'audio/mp3',
          size: '1024',
          modifiedTime: stableIso,
          trashed: false,
          parents: ['some_other_folder'],
          headRevisionId: 'rev_1',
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

    const source = (await persistence.getSource('src_moved'))!;
    const schedule = (await persistence.getSchedule('src_moved'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_m',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_m',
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
    assert.match(doc?.lastError || '', /moved/i);
  });

  test('13. A changed revision is handled without importing stale metadata', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const oldModIso = new Date(nowMs - 90_000).toISOString();
    const newModIso = new Date(nowMs - 80_000).toISOString(); // also stable

    await persistence.saveSource({
      id: 'src_rev_change',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_rev',
      displayName: 'Rev Folder',
      status: 'active',
      syncCursor: 'c_r_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_rev_change',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_r',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_rev_change', 'f_rev', 'rev_old');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_rev_change',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_rev',
      providerRevision: 'rev_old',
      fileName: 'recording_v1.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1000,
      providerModifiedAt: oldModIso,
      status: 'deferred',
      discoveredAt: oldModIso,
      updatedAt: oldModIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_r_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // Updated revision in Drive
    httpClient.setHandler('/files/f_rev', () => {
      return new Response(
        JSON.stringify({
          id: 'f_rev',
          name: 'recording_v2_updated.mp3',
          mimeType: 'audio/mp3',
          size: '3500',
          modifiedTime: newModIso,
          trashed: false,
          parents: ['folder_rev'],
          headRevisionId: 'rev_new_2',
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

    const source = (await persistence.getSource('src_rev_change'))!;
    const schedule = (await persistence.getSchedule('src_rev_change'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_r',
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

    // 1. Old revision record is marked superseded so stale metadata is never imported
    const oldDoc = await persistence.getDiscovery(docId);
    assert.equal(oldDoc?.status, 'superseded');
    assert.match(oldDoc?.lastError || '', /rev_new_2/);

    // 2. New revision record is created and promoted with the updated metadata
    const newDocId = encodeDiscoveryDocId('src_rev_change', 'f_rev', 'rev_new_2');
    const newDoc = await persistence.getDiscovery(newDocId);
    assert.ok(newDoc);
    assert.equal(newDoc?.status, 'discovered');
    assert.equal(newDoc?.providerRevision, 'rev_new_2');
    assert.equal(newDoc?.fileName, 'recording_v2_updated.mp3');
    assert.equal(newDoc?.fileSize, 3500);
  });

  test('14. A retryable metadata lookup failure preserves recoverability', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_retryable_lookup',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_rl',
      displayName: 'Retryable Folder',
      status: 'active',
      syncCursor: 'c_rl_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_retryable_lookup',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_rl',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_retryable_lookup', 'f_retry', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_retryable_lookup',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_retry',
      providerRevision: 'rev_1',
      fileName: 'retry.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'deferred',
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_rl_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // 503 Service Unavailable from Google Drive (retryable)
    httpClient.setHandler('/files/f_retry', () => {
      return new Response(JSON.stringify({ error: { code: 503, message: 'Drive backend temporary unavailable' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_retryable_lookup'))!;
    const schedule = (await persistence.getSchedule('src_retryable_lookup'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_rl',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_rl',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Document remains deferred (recoverable on next cycle)
    const doc = await persistence.getDiscovery(docId);
    assert.equal(doc?.status, 'deferred');
  });

  test('15. A permanent metadata error is represented explicitly', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_perm_err',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_pe',
      displayName: 'Perm Error Folder',
      status: 'active',
      syncCursor: 'c_pe_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: 'src_perm_err',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_pe',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_perm_err', 'f_perm', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_perm_err',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_perm',
      providerRevision: 'rev_1',
      fileName: 'perm.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'deferred',
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_pe_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    // 403 Forbidden (permanent failure)
    httpClient.setHandler('/files/f_perm', () => {
      return new Response(JSON.stringify({ error: { code: 403, message: 'Permission denied on file' } }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_perm_err'))!;
    const schedule = (await persistence.getSchedule('src_perm_err'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_pe',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_pe',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res.outcome, 'completed');

    // Document is marked 'failed' explicitly
    const doc = await persistence.getDiscovery(docId);
    assert.equal(doc?.status, 'failed');
    assert.match(doc?.lastError || '', /permission denied/i);
  });

  test('16. Repeated worker execution is idempotent', async () => {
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
      syncCursor: 'c_idem_1',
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
      activeDispatchId: 'disp_idem',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_idem', 'f_idem', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_idem',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_idem',
      providerRevision: 'rev_1',
      fileName: 'idem.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'discovered', // already discovered
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    httpClient.setHandler('/changes?', () => {
      return new Response(JSON.stringify({ changes: [], nextPageToken: null, newStartPageToken: 'c_idem_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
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
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_idem',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_idem',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res1 = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res1.outcome, 'completed');

    const res2 = await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });
    assert.equal(res2.outcome, 'completed');

    const doc = await persistence.getDiscovery(docId);
    assert.equal(doc?.status, 'discovered');
  });

  test('17. Deferred recovery failure does not advance or regress the provider cursor incorrectly', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);
    const tokenProvider = new MockTokenProvider();
    const httpClient = new MockGoogleDriveHttpClient();

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 90_000).toISOString();

    await persistence.saveSource({
      id: 'src_cursor_guard',
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'folder_cg',
      displayName: 'Guard Folder',
      status: 'active',
      syncCursor: 'cursor_must_remain_unchanged',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Schedule has generation 1
    await persistence.saveSchedule({
      id: 'src_cursor_guard',
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_cg',
      dispatchClaimOwner: 'w1',
      dispatchClaimExpiresAt: nowMs + 600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const docId = encodeDiscoveryDocId('src_cursor_guard', 'f_cg', 'rev_1');
    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_cursor_guard',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_cg',
      providerRevision: 'rev_1',
      fileName: 'cg.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: stableIso,
      status: 'deferred',
      discoveredAt: stableIso,
      updatedAt: stableIso,
    });

    // Simulated fatal failure in getFileMetadata
    httpClient.setHandler('/files/f_cg', () => {
      throw new Error('Fatal unexpected error during metadata lookup');
    });

    const adapter = new GoogleDriveProviderAdapter({ tokenProvider, httpClient });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      stabilityWindowMs: 60_000,
    });

    const source = (await persistence.getSource('src_cursor_guard'))!;
    const schedule = (await persistence.getSchedule('src_cursor_guard'))!;
    const dispatch: MonitoredSourceDispatchRecord = {
      id: 'disp_cg',
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      fencingToken: 1,
      claimOwner: 'w1',
      claimExpiresAt: nowMs + 600000,
      status: 'running',
      taskName: 'task_cg',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Runner handles the error; record stays deferred; cursor NEVER regresses or changes
    await runner.run({ source, schedule, dispatch, workerId: 'w1', fencingToken: 1 });

    const finalSource = await persistence.getSource('src_cursor_guard');
    assert.equal(finalSource?.syncCursor, 'cursor_must_remain_unchanged');
  });

  test('18. Existing C.5B.3 dispatch and C.5B.2 persistence behavior remains compatible', async () => {
    const mockDb = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(mockDb as any);

    const nowIso = new Date().toISOString();
    const docId = encodeDiscoveryDocId('src_compat', 'f_compat', 'rev_1');

    await persistence.saveDiscovery({
      id: docId,
      sourceId: 'src_compat',
      organizationId: 'org_1',
      userId: 'usr_1',
      providerArtifactId: 'f_compat',
      providerRevision: 'rev_1',
      fileName: 'compat.mp3',
      mimeType: 'audio/mp3',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'discovered',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    // Calling updateDiscoveryStatus without any new optional parameters works identically
    const updated = await persistence.updateDiscoveryStatus({
      discoveryId: docId,
      toStatus: 'ready',
      fromStatuses: ['discovered'],
      activeImportKey: 'import_compat_key',
    });
    assert.equal(updated.status, 'ready');
    assert.equal(updated.activeImportKey, 'import_compat_key');

    // Calling listDiscoveriesBySource without new optional parameters works identically
    const list = await persistence.listDiscoveriesBySource('src_compat', { status: 'ready' });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, docId);
  });
});
