/**
 * EchoNote — Automated Folder Monitoring (Batch 2B-Correction)
 * Regression tests for:
 * 1. Subtree descendant supersession on delete, trash, move-out, and shortcut removal
 * 2. Resumable moved-subtree enumeration across folder/page limits, restarts, cycles, and provider errors
 * 3. Fail-closed supersession error handling (fencing, tenant mismatch, transient & unexpected errors)
 * 4. Pagination-safe (>50 historical records) and backward-compatible appearance-ID allocation
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type {
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDiscoveryStatus,
  MonitoredSourceDispatchRecord,
  MonitoredSourceRecord,
} from '../types.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  decodeDiscoveryDocId,
  encodeDiscoveryDocId,
  encodeDiscoveryDocIdForAppearance,
  type FirestoreLike,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import { GoogleDriveProviderAdapter, type GoogleDriveHttpClientLike } from '../lib/googleDriveProviderAdapter.js';
import { GoogleDriveSyncWorkerRunner } from '../lib/googleDriveSyncWorkerRunner.js';
import type { MonitoredSourceTokenProvider } from '../lib/monitoredSourceProviderClient.js';
import { MonitoredSourceError } from '../lib/monitoredSourceService.js';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.js';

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
            else if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(val))) pass = false;
            else if (f.op === '<=' && !(val <= f.value)) pass = false;
          }
          if (pass) {
            const id = path.slice(collectionName.length + 1);
            matching.push({ id, data: () => ({ ...data }) });
          }
        }
        if (orderings.length > 0) {
          matching.sort((a, b) => {
            for (const o of orderings) {
              const av = o.field === '__name__' ? a.id : a.data()[o.field];
              const bv = o.field === '__name__' ? b.id : b.data()[o.field];
              if (av < bv) return o.direction === 'asc' ? -1 : 1;
              if (av > bv) return o.direction === 'asc' ? 1 : -1;
            }
            return 0;
          });
        }
        if (startAfterArgs && startAfterArgs.length > 0 && orderings.length > 0) {
          matching = matching.filter((doc) => {
            for (let i = 0; i < Math.min(orderings.length, startAfterArgs!.length); i++) {
              const o = orderings[i];
              const dv = o.field === '__name__' ? doc.id : doc.data()[o.field];
              const cv = startAfterArgs![i];
              if (dv === cv) continue;
              return o.direction === 'asc' ? dv > cv : dv < cv;
            }
            return false;
          });
        }
        if (typeof limitCount === 'number') {
          matching = matching.slice(0, limitCount);
        }
        return {
          empty: matching.length === 0,
          size: matching.length,
          docs: matching,
        };
      },
    };
    return queryObj;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const stagedWrites = new Map<string, { type: 'set' | 'update' | 'delete'; data?: any; merge?: boolean }>();
    const tx = {
      get: async (refOrQuery: any) => {
        if (typeof refOrQuery.get === 'function') {
          return refOrQuery.get();
        }
        const existing = this.docs.get(refOrQuery.path);
        return {
          exists: existing !== undefined,
          id: refOrQuery.id,
          data: () => (existing ? { ...existing } : undefined),
        };
      },
      set: (ref: any, data: any, options?: { merge?: boolean }) => {
        stagedWrites.set(ref.path, { type: 'set', data: { ...data }, merge: options?.merge });
      },
      update: (ref: any, data: any) => {
        stagedWrites.set(ref.path, { type: 'update', data: { ...data } });
      },
      delete: (ref: any) => {
        stagedWrites.set(ref.path, { type: 'delete' });
      },
    };

    const result = await fn(tx);
    for (const [path, op] of stagedWrites.entries()) {
      if (op.type === 'delete') {
        this.docs.delete(path);
      } else if (op.type === 'set') {
        const prev = op.merge ? this.docs.get(path) || {} : {};
        this.docs.set(path, { ...prev, ...op.data });
      } else if (op.type === 'update') {
        const prev = this.docs.get(path) || {};
        this.docs.set(path, { ...prev, ...op.data });
      }
    }
    return result;
  }
}

class MockTokenProvider implements MonitoredSourceTokenProvider {
  async getAccessToken(): Promise<string> {
    return 'mock_token_secret_never_logged';
  }
}

class MockGoogleDriveHttpClient implements GoogleDriveHttpClientLike {
  private handlers: Array<{ match: string | RegExp; fn: (url: string) => Response }> = [];
  public requestedUrls: string[] = [];

  setHandler(match: string | RegExp, fn: (url: string) => Response) {
    this.handlers.unshift({ match, fn });
  }

  async fetch(url: string): Promise<Response> {
    this.requestedUrls.push(url);
    for (const h of this.handlers) {
      if (typeof h.match === 'string' ? url.includes(h.match) : h.match.test(url)) {
        return h.fn(url);
      }
    }
    throw new Error(`Unhandled mock URL: ${url}`);
  }
}

async function setupSource(
  persistence: ReturnType<typeof createFirestoreMonitoredSourcePersistenceAdapter>,
  overrides: Partial<MonitoredSourceRecord> = {}
) {
  const nowIso = new Date(1700000000000).toISOString();
  const source: MonitoredSourceRecord = {
    id: 'src_corr',
    organizationId: 'org_1',
    userId: 'usr_1',
    sourceType: 'google_drive',
    folderId: 'root_folder',
    displayName: 'Monitored Root',
    status: 'active',
    syncCursor: 'cursor_1',
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
  await persistence.saveSource(source);
  await persistence.saveSchedule({
    id: source.id,
    organizationId: source.organizationId,
    userId: source.userId,
    status: 'active',
    nextSyncAt: nowIso,
    activeDispatchId: 'disp_1',
    dispatchClaimOwner: 'worker_1',
    dispatchClaimExpiresAt: 1700000600000,
    dispatchFencingToken: 1,
    version: 1,
    updatedAt: nowIso,
  });
  return source;
}

function makeDispatch(source: MonitoredSourceRecord, fencingToken = 1): MonitoredSourceDispatchRecord {
  const nowIso = new Date(1700000000000).toISOString();
  return {
    id: 'disp_1',
    sourceId: source.id,
    organizationId: source.organizationId,
    userId: source.userId,
    fencingToken,
    claimOwner: 'worker_1',
    claimExpiresAt: 1700000600000,
    status: 'running',
    taskName: 'task_1',
    retryCount: 0,
    maxRetries: 3,
    lastError: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function makeDiscovery(
  source: MonitoredSourceRecord,
  artifactId: string,
  status: MonitoredSourceDiscoveryStatus,
  parentFolderIds: string[],
  rev = 'rev_1'
): MonitoredSourceDiscoveryRecord {
  const nowIso = new Date(1700000000000).toISOString();
  return {
    id: encodeDiscoveryDocId(source.id, artifactId, rev),
    sourceId: source.id,
    organizationId: source.organizationId,
    userId: source.userId,
    providerArtifactId: artifactId,
    providerRevision: rev,
    parentFolderIds,
    fileName: `${artifactId}.mp3`,
    mimeType: 'audio/mpeg',
    fileSize: 1024,
    providerModifiedAt: nowIso,
    status,
    discoveredAt: nowIso,
    updatedAt: nowIso,
  };
}

describe('Batch 2B-Correction', () => {
  // -------------------------------------------------------------------------
  // 1. Subtree descendant supersession
  // -------------------------------------------------------------------------
  test('1A. Delete, trash, and move-out of nested folder subtree supersede all non-terminal descendant audio files, preserve completed/unrelated, and block stale publication', async () => {
    for (const mode of ['deleted', 'trashed', 'moved_out'] as const) {
      const db = new MockFirestore();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
      const httpClient = new MockGoogleDriveHttpClient();
      const adapter = new GoogleDriveProviderAdapter({
        tokenProvider: new MockTokenProvider(),
        httpClient,
      });

      const source = await setupSource(persistence, {
        descendantFolderIds: ['sub_a', 'sub_nested', 'sub_keep'],
        folderHierarchy: {
          sub_a: ['root_folder'],
          sub_nested: ['sub_a'],
          sub_keep: ['root_folder'],
        },
      });

      const nowIso = new Date(1700000000000).toISOString();
      const statuses: MonitoredSourceDiscoveryStatus[] = [
        'discovered',
        'deferred',
        'ready',
        'enqueued',
        'processing',
        'failed',
      ];
      const seed: MonitoredSourceDiscoveryRecord[] = statuses.map((st, idx) =>
        makeDiscovery(source, `audio_${st}_${idx}`, st, idx % 2 === 0 ? ['sub_a'] : ['sub_nested'])
      );
      seed.push(makeDiscovery(source, 'audio_completed', 'completed', ['sub_nested']));
      seed.push(makeDiscovery(source, 'audio_unrelated', 'processing', ['sub_keep']));

      await persistence.upsertDiscoveryBatch(seed, {
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
      });

      httpClient.setHandler('/changes?', () =>
        new Response(
          JSON.stringify({
            newStartPageToken: 'cursor_2',
            changes: [
              mode === 'deleted'
                ? { fileId: 'sub_a', removed: true }
                : mode === 'trashed'
                  ? {
                      fileId: 'sub_a',
                      removed: false,
                      file: {
                        id: 'sub_a',
                        name: 'Sub A',
                        mimeType: 'application/vnd.google-apps.folder',
                        parents: ['root_folder'],
                        modifiedTime: nowIso,
                        trashed: true,
                      },
                    }
                  : {
                      fileId: 'sub_a',
                      removed: false,
                      file: {
                        id: 'sub_a',
                        name: 'Sub A',
                        mimeType: 'application/vnd.google-apps.folder',
                        parents: ['outside_folder'],
                        modifiedTime: nowIso,
                        trashed: false,
                      },
                    },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => adapter,
        nowProvider: () => 1700000000000,
      });

      const res = await runner.run({
        source: (await persistence.getSource(source.id))!,
        schedule: {} as any,
        dispatch: makeDispatch(source),
        workerId: 'worker_1',
        fencingToken: 1,
      });
      assert.equal(res.outcome, 'completed', res.error);

      for (let idx = 0; idx < statuses.length; idx++) {
        const docs = await persistence.listDiscoveriesByArtifact(source.id, `audio_${statuses[idx]}_${idx}`);
        assert.equal(docs[0]?.status, 'superseded', `${mode}: expected ${statuses[idx]} to become superseded`);
      }

      const completedDocs = await persistence.listDiscoveriesByArtifact(source.id, 'audio_completed');
      assert.equal(completedDocs[0]?.status, 'completed');

      const unrelatedDocs = await persistence.listDiscoveriesByArtifact(source.id, 'audio_unrelated');
      assert.equal(unrelatedDocs[0]?.status, 'processing');

      const enqId = encodeDiscoveryDocId(source.id, 'audio_enqueued_3', 'rev_1');
      const gateRes = await completeDiscoveryWithPublicationGate({
        discoveryId: enqId,
        persistence,
        db: db as any,
        expectedRecordingId: 'mtg_1',
        expectedFencingToken: 1,
        workerId: 'worker_1',
        nowIso,
      });
      assert.equal(gateRes.success, false);
      assert.equal(gateRes.status, 'superseded');
    }
  });

  test('1B. Shortcut removal does not supersede a target folder that remains independently reachable in monitored tree', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const source = await setupSource(persistence, {
      descendantFolderIds: ['sub_a', 'sub_b', 'shared_target'],
      folderHierarchy: {
        sub_a: ['root_folder'],
        sub_b: ['root_folder'],
        shared_target: ['sub_a', 'sub_b'],
      },
    });

    await persistence.upsertDiscoveryBatch(
      [makeDiscovery(source, 'audio_shared', 'processing', ['shared_target'])],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );

    const nowIso = new Date(1700000000000).toISOString();
    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'shortcut_in_sub_a',
              removed: false,
              file: {
                id: 'shortcut_in_sub_a',
                name: 'Shortcut to shared_target',
                mimeType: 'application/vnd.google-apps.shortcut',
                parents: ['sub_a'],
                modifiedTime: nowIso,
                trashed: true,
                shortcutDetails: {
                  targetId: 'shared_target',
                  targetMimeType: 'application/vnd.google-apps.folder',
                },
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => 1700000000000,
    });

    const res = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res.outcome, 'completed', res.error);

    const sharedDocs = await persistence.listDiscoveriesByArtifact(source.id, 'audio_shared');
    assert.equal(sharedDocs[0]?.status, 'processing');
    const updatedSource = await persistence.getSource(source.id);
    assert.ok(updatedSource?.descendantFolderIds?.includes('shared_target'));
  });

  // -------------------------------------------------------------------------
  // 2. Resumable moved-subtree enumeration
  // -------------------------------------------------------------------------
  test('2A. Moved subtree exceeding maxInventoryFolders returns incomplete without advancing cursor, resumes across worker restarts without duplicates, and prevents cycles', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const nowMs = 1700000000000;
    const stableIso = new Date(nowMs - 120_000).toISOString();
    const source = await setupSource(persistence, { syncCursor: 'cursor_1' });

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'moved_root',
              removed: false,
              file: {
                id: 'moved_root',
                name: 'Moved Root',
                mimeType: 'application/vnd.google-apps.folder',
                parents: ['root_folder'],
                modifiedTime: stableIso,
                trashed: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*moved_root/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'child_1',
              name: 'Child 1',
              mimeType: 'application/vnd.google-apps.folder',
              parents: ['moved_root'],
              modifiedTime: stableIso,
              trashed: false,
            },
            {
              id: 'child_2',
              name: 'Child 2',
              mimeType: 'application/vnd.google-apps.folder',
              parents: ['moved_root'],
              modifiedTime: stableIso,
              trashed: false,
            },
            {
              id: 'a_root',
              name: 'root.mp3',
              mimeType: 'audio/mpeg',
              size: '100',
              modifiedTime: stableIso,
              headRevisionId: 'r1',
              parents: ['moved_root'],
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*child_1/, () =>
      new Response(
        JSON.stringify({
          files: [
            // Cycle back to moved_root & child_2 duplicate shortcut
            {
              id: 'moved_root',
              name: 'Cycle Back',
              mimeType: 'application/vnd.google-apps.folder',
              parents: ['child_1'],
              modifiedTime: stableIso,
              trashed: false,
            },
            {
              id: 'sc_cycle',
              name: 'Shortcut Child 2',
              mimeType: 'application/vnd.google-apps.shortcut',
              parents: ['child_1'],
              modifiedTime: stableIso,
              trashed: false,
              shortcutDetails: {
                targetId: 'child_2',
                targetMimeType: 'application/vnd.google-apps.folder',
              },
            },
            {
              id: 'a_c1',
              name: 'c1.mp3',
              mimeType: 'audio/mpeg',
              size: '100',
              modifiedTime: stableIso,
              headRevisionId: 'r1',
              parents: ['child_1'],
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*child_2/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'a_c2',
              name: 'c2.mp3',
              mimeType: 'audio/mpeg',
              size: '100',
              modifiedTime: stableIso,
              headRevisionId: 'r1',
              parents: ['child_2'],
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    // Dispatch 1 with maxInventoryFolders = 1: scans moved_root only, returns incomplete, cursor unchanged
    const runner1 = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      maxInventoryFolders: 1,
    });

    const res1 = await runner1.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res1.outcome, 'incomplete');
    let srcAfter1 = await persistence.getSource(source.id);
    assert.equal(srcAfter1?.syncCursor, 'cursor_1');
    assert.equal(srcAfter1?.movedSubtreeCheckpoint?.status, 'in_progress');
    assert.equal(srcAfter1?.movedSubtreeCheckpoint?.pendingFolders.length, 2);

    // Dispatch 2 (simulating worker restart with fresh runner2, limit = 1): scans child_1 only
    const runner2 = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs + 1000,
      maxInventoryFolders: 1,
    });
    const res2 = await runner2.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_2',
      fencingToken: 1,
    });
    assert.equal(res2.outcome, 'incomplete');
    let srcAfter2 = await persistence.getSource(source.id);
    assert.equal(srcAfter2?.syncCursor, 'cursor_1');
    assert.deepEqual(
      srcAfter2?.movedSubtreeCheckpoint?.pendingFolders.map((p) => p.folderId),
      ['child_2']
    );

    // Dispatch 3 (worker restart): scans child_2, completes checkpoint, THEN finishes delta sync & advances cursor
    const runner3 = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs + 2000,
      maxInventoryFolders: 1,
    });
    const res3 = await runner3.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_3',
      fencingToken: 1,
    });
    assert.equal(res3.outcome, 'completed', res3.error);
    const srcAfter3 = await persistence.getSource(source.id);
    assert.equal(srcAfter3?.syncCursor, 'cursor_2');
    assert.equal(srcAfter3?.movedSubtreeCheckpoint?.status, 'completed');

    // No duplicate discovery docs
    assert.equal((await persistence.listDiscoveriesByArtifact(source.id, 'a_root')).length, 1);
    assert.equal((await persistence.listDiscoveriesByArtifact(source.id, 'a_c1')).length, 1);
    assert.equal((await persistence.listDiscoveriesByArtifact(source.id, 'a_c2')).length, 1);
  });

  test('2B. Provider failure mid-subtree preserves resumable checkpoint without losing scanned progress', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const nowMs = 1700000000000;
    const stableIso = new Date(nowMs - 120_000).toISOString();
    const source = await setupSource(persistence, { syncCursor: 'cursor_1' });

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'moved_err_root',
              removed: false,
              file: {
                id: 'moved_err_root',
                name: 'Moved Err Root',
                mimeType: 'application/vnd.google-apps.folder',
                parents: ['root_folder'],
                modifiedTime: stableIso,
                trashed: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*moved_err_root/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'sub_ok',
              name: 'Sub OK',
              mimeType: 'application/vnd.google-apps.folder',
              parents: ['moved_err_root'],
              modifiedTime: stableIso,
              trashed: false,
            },
            {
              id: 'a_ok',
              name: 'ok.mp3',
              mimeType: 'audio/mpeg',
              size: '100',
              modifiedTime: stableIso,
              headRevisionId: 'r1',
              parents: ['moved_err_root'],
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let failSubOk = true;
    httpClient.setHandler(/\/files\?.*sub_ok/, () => {
      if (failSubOk) {
        return new Response(JSON.stringify({ error: { message: 'Temporary 503' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ files: [], nextPageToken: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      maxInventoryFolders: 10,
    });

    const res1 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res1.outcome, 'retryable_failure');

    const srcMid = await persistence.getSource(source.id);
    assert.equal(srcMid?.syncCursor, 'cursor_1');
    assert.equal(srcMid?.movedSubtreeCheckpoint?.status, 'in_progress');
    assert.deepEqual(
      srcMid?.movedSubtreeCheckpoint?.pendingFolders.map((p) => p.folderId),
      ['sub_ok']
    );
    assert.equal((await persistence.listDiscoveriesByArtifact(source.id, 'a_ok')).length, 1);

    failSubOk = false;
    const res2 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res2.outcome, 'completed', res2.error);
    assert.equal((await persistence.getSource(source.id))?.syncCursor, 'cursor_2');
  });

  // -------------------------------------------------------------------------
  // 3. Fail-closed supersession
  // -------------------------------------------------------------------------
  test('3. Supersession propagates fencing, tenant mismatch, transient, and unexpected failures while keeping syncCursor unchanged and allowing retry', async () => {
    const db = new MockFirestore();
    const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const source = await setupSource(basePersistence, { syncCursor: 'cursor_keep' });
    await basePersistence.upsertDiscoveryBatch(
      [makeDiscovery(source, 'file_x', 'enqueued', ['root_folder'])],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_next',
          changes: [{ fileId: 'file_x', removed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    // Test INVALID_STATE -> safe idempotent completion
    const invalidStatePersistence = {
      ...basePersistence,
      updateDiscoveryStatus: async () => {
        throw new MonitoredSourceError('INVALID_STATE', 'Already completed concurrently.');
      },
    };
    const runnerInvalid = new GoogleDriveSyncWorkerRunner({
      persistence: invalidStatePersistence,
      clientFactory: async () => adapter,
      nowProvider: () => 1700000000000,
    });
    const resOk = await runnerInvalid.run({
      source: (await basePersistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(resOk.outcome, 'completed');

    // Reset cursor to cursor_keep for fail-closed tests
    const sReset = (await basePersistence.getSource(source.id))!;
    sReset.syncCursor = 'cursor_keep';
    await basePersistence.saveSource(sReset);

    for (const errCase of [
      {
        name: 'FENCING_VIOLATION',
        err: new MonitoredSourceError('FENCING_VIOLATION', 'Stale fencing token'),
        expectedOutcome: 'permanent_failure',
      },
      {
        name: 'TENANT_MISMATCH',
        err: new MonitoredSourceError('TENANT_MISMATCH', 'Tenant mismatch'),
        expectedOutcome: 'permanent_failure',
      },
      {
        name: 'TRANSIENT_FIRESTORE',
        err: Object.assign(new Error('14 UNAVAILABLE: transient failure'), { code: 14 }),
        expectedOutcome: 'retryable_failure',
      },
      {
        name: 'UNEXPECTED_PERSISTENCE',
        err: new Error('Unexpected write failure'),
        expectedOutcome: 'retryable_failure',
      },
    ]) {
      const failingPersistence = {
        ...basePersistence,
        updateDiscoveryStatus: async () => {
          throw errCase.err;
        },
      };
      const runnerFail = new GoogleDriveSyncWorkerRunner({
        persistence: failingPersistence,
        clientFactory: async () => adapter,
        nowProvider: () => 1700000000000,
      });
      const resFail = await runnerFail.run({
        source: (await basePersistence.getSource(source.id))!,
        schedule: {} as any,
        dispatch: makeDispatch(source),
        workerId: 'w1',
        fencingToken: 1,
      });
      assert.equal(resFail.outcome, errCase.expectedOutcome, `Failed case: ${errCase.name}`);
      assert.equal((await basePersistence.getSource(source.id))?.syncCursor, 'cursor_keep');
    }

    // Retry with healthy persistence completes supersession and advances cursor
    const runnerRetry = new GoogleDriveSyncWorkerRunner({
      persistence: basePersistence,
      clientFactory: async () => adapter,
      nowProvider: () => 1700000000000,
    });
    const resRetry = await runnerRetry.run({
      source: (await basePersistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(resRetry.outcome, 'completed');
    assert.equal((await basePersistence.getSource(source.id))?.syncCursor, 'cursor_next');
    const docs = await basePersistence.listDiscoveriesByArtifact(source.id, 'file_x');
    assert.equal(docs[0]?.status, 'superseded');
  });

  // -------------------------------------------------------------------------
  // 4. Appearance-ID allocation beyond 50 historical records
  // -------------------------------------------------------------------------
  test('4. Allocates unique appearance ID after >50 superseded appearances, preserves all 55 prior docs, reuses active/completed idempotently, and decodes legacy & suffixed IDs', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const stableIso = new Date(nowMs - 120_000).toISOString();
    const source = await setupSource(persistence);

    // Seed 55 historical superseded appearances for ('file_many', 'rev_1')
    const historical: MonitoredSourceDiscoveryRecord[] = [];
    for (let epoch = 0; epoch < 55; epoch++) {
      historical.push({
        id: encodeDiscoveryDocIdForAppearance(source.id, 'file_many', 'rev_1', epoch),
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_many',
        providerRevision: 'rev_1',
        parentFolderIds: ['root_folder'],
        fileName: 'many.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: stableIso,
        status: 'superseded',
        lastError: `Superseded epoch ${epoch}`,
        discoveredAt: nowIso,
        updatedAt: nowIso,
      });
    }
    await persistence.upsertDiscoveryBatch(historical, {
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
    });

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'file_many',
              removed: false,
              file: {
                id: 'file_many',
                name: 'many.mp3',
                mimeType: 'audio/mpeg',
                size: '1024',
                modifiedTime: stableIso,
                headRevisionId: 'rev_1',
                parents: ['root_folder'],
                trashed: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const res = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res.outcome, 'completed');

    const expectedApp55Id = encodeDiscoveryDocIdForAppearance(source.id, 'file_many', 'rev_1', 55);
    const activeDoc = await persistence.getDiscovery(expectedApp55Id);
    assert.equal(activeDoc?.status, 'discovered');

    // Repeated delivery reuses app55 without creating app56
    await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    const unexpectedApp56 = await persistence.getDiscovery(
      encodeDiscoveryDocIdForAppearance(source.id, 'file_many', 'rev_1', 56)
    );
    assert.equal(unexpectedApp56, null);

    // Verify all 55 earlier superseded docs remain untouched
    for (let epoch = 0; epoch < 55; epoch++) {
      const id = encodeDiscoveryDocIdForAppearance(source.id, 'file_many', 'rev_1', epoch);
      const doc = await persistence.getDiscovery(id);
      assert.equal(doc?.status, 'superseded');
    }

    // Legacy & suffixed decoding compatibility
    const legacyId = encodeDiscoveryDocId(source.id, 'file_many', '2026-12-08T10:00:00Z');
    assert.deepEqual(decodeDiscoveryDocId(legacyId), {
      sourceId: source.id,
      providerArtifactId: 'file_many',
      providerRevision: '2026-12-08T10:00:00Z',
    });
    assert.deepEqual(decodeDiscoveryDocId(expectedApp55Id), {
      sourceId: source.id,
      providerArtifactId: 'file_many',
      providerRevision: 'rev_1',
    });
  });

  // -------------------------------------------------------------------------
  // 5. Deferred revision recovery preserves parent-folder provenance
  // -------------------------------------------------------------------------
  test('5. Deferred revision recovery preserves parentFolderIds (excluding external parents) and subsequent folder removal supersedes replacement', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const nowMs = 1700000000000;
    const oldStableEnoughToRevalidateIso = new Date(nowMs - 90_000).toISOString();
    const source = await setupSource(persistence, {
      syncCursor: 'cursor_1',
      descendantFolderIds: ['sub_def'],
      folderHierarchy: { sub_def: ['root_folder'] },
    });

    const rev1Doc: MonitoredSourceDiscoveryRecord = {
      id: encodeDiscoveryDocId(source.id, 'file_def', 'rev_1'),
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      providerArtifactId: 'file_def',
      providerRevision: 'rev_1',
      parentFolderIds: ['sub_def'],
      fileName: 'def.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 2048,
      providerModifiedAt: oldStableEnoughToRevalidateIso,
      status: 'deferred',
      discoveredAt: oldStableEnoughToRevalidateIso,
      updatedAt: oldStableEnoughToRevalidateIso,
    };
    await persistence.upsertDiscoveryBatch([rev1Doc], {
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
    });

    // Authoritative metadata returns newer rev_2 + both monitored 'sub_def' and external 'ext_outside'
    httpClient.setHandler(/\/files\/file_def\?/, () =>
      new Response(
        JSON.stringify({
          id: 'file_def',
          name: 'def.mp3',
          mimeType: 'audio/mpeg',
          size: '4096',
          modifiedTime: new Date(nowMs - 120_000).toISOString(),
          headRevisionId: 'rev_2',
          parents: ['sub_def', 'ext_outside'],
          trashed: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let syncRound = 1;
    httpClient.setHandler('/changes?', () => {
      if (syncRound === 1) {
        return new Response(
          JSON.stringify({ newStartPageToken: 'cursor_2', changes: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_3',
          changes: [{ fileId: 'sub_def', removed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const res1 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res1.outcome, 'completed', res1.error);

    const rev1After = await persistence.getDiscovery(rev1Doc.id);
    assert.equal(rev1After?.status, 'superseded');

    const rev2Id = encodeDiscoveryDocId(source.id, 'file_def', 'rev_2');
    const rev2Doc = await persistence.getDiscovery(rev2Id);
    assert.equal(rev2Doc?.status, 'discovered');
    assert.deepEqual(rev2Doc?.parentFolderIds, ['sub_def']);

    // Now remove sub_def and verify rev_2 becomes superseded
    syncRound = 2;
    const res2 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res2.outcome, 'completed', res2.error);

    const rev2AfterRemove = await persistence.getDiscovery(rev2Id);
    assert.equal(rev2AfterRemove?.status, 'superseded');
  });

  // -------------------------------------------------------------------------
  // 6. Multiple monitored paths for same artifact via shortcuts + terminal protection
  // -------------------------------------------------------------------------
  test('6. Retains union of monitored parentFolderIds across multiple shortcuts, survives removing one path, supersedes when final path removed, and never regresses completed records', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const nowMs = 1700000000000;
    const stableIso = new Date(nowMs - 120_000).toISOString();
    const source = await setupSource(persistence, {
      syncCursor: 'cursor_1',
      descendantFolderIds: ['sub_path_1', 'sub_path_2'],
      folderHierarchy: {
        sub_path_1: ['root_folder'],
        sub_path_2: ['root_folder'],
      },
    });

    httpClient.setHandler(/\/files\/shared_audio\?/, () =>
      new Response(
        JSON.stringify({
          id: 'shared_audio',
          name: 'shared.mp3',
          mimeType: 'audio/mpeg',
          size: '2048',
          modifiedTime: stableIso,
          headRevisionId: 'rev_1',
          parents: ['external_drive_folder'],
          trashed: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let round = 1;
    httpClient.setHandler('/changes?', () => {
      if (round === 1) {
        // Discovered via shortcuts in both sub_path_1 and sub_path_2
        return new Response(
          JSON.stringify({
            newStartPageToken: 'cursor_2',
            changes: [
              {
                fileId: 'sc_1',
                removed: false,
                file: {
                  id: 'sc_1',
                  name: 'shared-via-1.mp3',
                  mimeType: 'application/vnd.google-apps.shortcut',
                  parents: ['sub_path_1'],
                  modifiedTime: stableIso,
                  trashed: false,
                  shortcutDetails: {
                    targetId: 'shared_audio',
                    targetMimeType: 'audio/mpeg',
                  },
                },
              },
              {
                fileId: 'sc_2',
                removed: false,
                file: {
                  id: 'sc_2',
                  name: 'shared-via-2.mp3',
                  mimeType: 'application/vnd.google-apps.shortcut',
                  parents: ['sub_path_2'],
                  modifiedTime: stableIso,
                  trashed: false,
                  shortcutDetails: {
                    targetId: 'shared_audio',
                    targetMimeType: 'audio/mpeg',
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (round === 2) {
        // Trash shortcut sc_1 in sub_path_1; sc_2 in sub_path_2 remains active
        return new Response(
          JSON.stringify({
            newStartPageToken: 'cursor_3',
            changes: [
              {
                fileId: 'sc_1',
                removed: false,
                file: {
                  id: 'sc_1',
                  name: 'shared-via-1.mp3',
                  mimeType: 'application/vnd.google-apps.shortcut',
                  parents: ['sub_path_1'],
                  modifiedTime: stableIso,
                  trashed: true,
                  shortcutDetails: {
                    targetId: 'shared_audio',
                    targetMimeType: 'audio/mpeg',
                  },
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Trash final shortcut sc_2 in sub_path_2
      return new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_4',
          changes: [
            {
              fileId: 'sc_2',
              removed: false,
              file: {
                id: 'sc_2',
                name: 'shared-via-2.mp3',
                mimeType: 'application/vnd.google-apps.shortcut',
                parents: ['sub_path_2'],
                modifiedTime: stableIso,
                trashed: true,
                shortcutDetails: {
                  targetId: 'shared_audio',
                  targetMimeType: 'audio/mpeg',
                },
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    // Round 1: both paths discovered -> union of ['sub_path_1', 'sub_path_2']
    const res1 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res1.outcome, 'completed', res1.error);

    const targetId = encodeDiscoveryDocId(source.id, 'shared_audio', 'rev_1');
    const docAfter1 = await persistence.getDiscovery(targetId);
    assert.equal(docAfter1?.status, 'discovered');
    assert.deepEqual(docAfter1?.parentFolderIds?.slice().sort(), ['sub_path_1', 'sub_path_2']);

    // Round 2: remove shortcut 1 -> target stays active with ['sub_path_2']
    round = 2;
    const res2 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res2.outcome, 'completed', res2.error);

    const docAfter2 = await persistence.getDiscovery(targetId);
    assert.equal(docAfter2?.status, 'discovered');
    assert.deepEqual(docAfter2?.parentFolderIds, ['sub_path_2']);

    // Round 3: remove final shortcut 2 -> target becomes superseded
    round = 3;
    const res3 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res3.outcome, 'completed', res3.error);

    const docAfter3 = await persistence.getDiscovery(targetId);
    assert.equal(docAfter3?.status, 'superseded');

    // Terminal/completed discovery is never regressed on additional upsert
    const completedId = encodeDiscoveryDocId(source.id, 'done_audio', 'rev_1');
    await persistence.upsertDiscoveryBatch(
      [makeDiscovery(source, 'done_audio', 'completed', ['sub_path_1'])],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );
    await persistence.upsertDiscoveryBatch(
      [makeDiscovery(source, 'done_audio', 'discovered', ['sub_path_2'])],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );
    const doneAfter = await persistence.getDiscovery(completedId);
    assert.equal(doneAfter?.status, 'completed');
  });
});
