/**
 * EchoNote — Automated Folder Monitoring (Batch 2B-Correction Follow-up 2)
 * Hard-Deleted Shortcut Lifecycle Regression Tests
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type {
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDispatchRecord,
  MonitoredSourceRecord,
} from '../types.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  encodeDiscoveryDocId,
  encodeShortcutDocId,
  type FirestoreLike,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import { GoogleDriveProviderAdapter, type GoogleDriveHttpClientLike } from '../lib/googleDriveProviderAdapter.js';
import { GoogleDriveSyncWorkerRunner } from '../lib/googleDriveSyncWorkerRunner.js';
import type { MonitoredSourceTokenProvider } from '../lib/monitoredSourceProviderClient.js';
import { MonitoredSourceError } from '../lib/monitoredSourceService.js';

class MockFirestore implements FirestoreLike {
  docs = new Map<string, Record<string, any>>();

  collection(name: string) {
    return {
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
        get: async () => {
          const existing = this.docs.get(`${name}/${id}`);
          return {
            exists: existing !== undefined,
            id,
            data: () => (existing ? { ...existing } : undefined),
          };
        },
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
    return 'mock_token_secret';
  }
}

class MockGoogleDriveHttpClient implements GoogleDriveHttpClientLike {
  private handlers: Array<{ match: string | RegExp; fn: (url: string) => Response }> = [];
  setHandler(match: string | RegExp, fn: (url: string) => Response) {
    this.handlers.unshift({ match, fn });
  }
  async fetch(url: string): Promise<Response> {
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
    id: 'src_hd',
    organizationId: 'org_1',
    userId: 'usr_1',
    sourceType: 'google_drive',
    folderId: 'root_folder',
    displayName: 'Hard Delete Root',
    status: 'active',
    syncCursor: 'cursor_1',
    descendantFolderIds: ['sub_1', 'sub_2'],
    folderHierarchy: { sub_1: ['root_folder'], sub_2: ['root_folder'] },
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

describe('Batch 2B-Correction Follow-up 2: Hard-Deleted Shortcut Lifecycle', () => {
  test('1. Permanently deleting one shortcut keeps target active via second shortcut after worker restart, duplicate removal is idempotent, and deleting final shortcut supersedes target while preserving completed & unrelated direct files', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const nowMs = 1700000000000;
    const stableIso = new Date(nowMs - 120_000).toISOString();
    const source = await setupSource(persistence);

    // Seed an unrelated direct audio file in sub_1 and a completed shortcut target
    const directId = encodeDiscoveryDocId(source.id, 'direct_audio', 'rev_1');
    const completedTargetId = encodeDiscoveryDocId(source.id, 'completed_target', 'rev_1');
    await persistence.upsertDiscoveryBatch(
      [
        {
          id: directId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'direct_audio',
          providerRevision: 'rev_1',
          parentFolderIds: ['sub_1'],
          fileName: 'direct.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: stableIso,
          status: 'discovered',
          discoveredAt: stableIso,
          updatedAt: stableIso,
        },
        {
          id: completedTargetId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'completed_target',
          providerRevision: 'rev_1',
          parentFolderIds: ['sub_1'],
          fileName: 'done.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: stableIso,
          status: 'completed',
          discoveredAt: stableIso,
          updatedAt: stableIso,
        },
      ],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );
    await persistence.upsertShortcutRelationships!(
      [
        {
          id: encodeShortcutDocId(source.id, 'sc_completed'),
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_completed',
          targetId: 'completed_target',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: stableIso,
          updatedAt: stableIso,
        },
      ],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId, expectedFencingToken: 1 }
    );

    httpClient.setHandler(/\/files\/shared_audio\?/, () =>
      new Response(
        JSON.stringify({
          id: 'shared_audio',
          name: 'shared.mp3',
          mimeType: 'audio/mpeg',
          size: '2048',
          modifiedTime: stableIso,
          headRevisionId: 'rev_1',
          parents: ['external_folder'],
          trashed: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let round = 1;
    httpClient.setHandler('/changes?', () => {
      if (round === 1) {
        return new Response(
          JSON.stringify({
            newStartPageToken: 'cursor_2',
            changes: [
              {
                fileId: 'sc_1',
                removed: false,
                file: {
                  id: 'sc_1',
                  name: 'sc1.mp3',
                  mimeType: 'application/vnd.google-apps.shortcut',
                  parents: ['sub_1'],
                  modifiedTime: stableIso,
                  trashed: false,
                  shortcutDetails: { targetId: 'shared_audio', targetMimeType: 'audio/mpeg' },
                },
              },
              {
                fileId: 'sc_2',
                removed: false,
                file: {
                  id: 'sc_2',
                  name: 'sc2.mp3',
                  mimeType: 'application/vnd.google-apps.shortcut',
                  parents: ['sub_2'],
                  modifiedTime: stableIso,
                  trashed: false,
                  shortcutDetails: { targetId: 'shared_audio', targetMimeType: 'audio/mpeg' },
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (round === 2 || round === 3) {
        // Hard deletion (removed: true, no file metadata) of sc_1 & sc_completed (+ duplicate delivery on round 3)
        return new Response(
          JSON.stringify({
            newStartPageToken: round === 2 ? 'cursor_3' : 'cursor_4',
            changes: [
              { fileId: 'sc_1', removed: true },
              { fileId: 'sc_completed', removed: true },
              { fileId: 'unknown_missing_id', removed: true },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      // Round 4: hard deletion of final shortcut sc_2
      return new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_5',
          changes: [{ fileId: 'sc_2', removed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    // Round 1: discover both shortcuts
    const runner1 = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });
    const r1 = await runner1.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(r1.outcome, 'completed', r1.error);

    const sc1Rel = await persistence.getShortcutRelationship!(source.id, 'sc_1', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.equal(sc1Rel?.status, 'active');
    assert.equal(sc1Rel?.targetId, 'shared_audio');
    assert.deepEqual(sc1Rel?.parentFolderIds, ['sub_1']);

    // Round 2 (fresh runner after worker restart): hard-delete sc_1, sc_completed, and unknown_missing_id
    round = 2;
    const runner2 = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs + 1000,
    });
    const r2 = await runner2.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w2',
      fencingToken: 1,
    });
    assert.equal(r2.outcome, 'completed', r2.error);

    const targetId = encodeDiscoveryDocId(source.id, 'shared_audio', 'rev_1');
    const afterDelete1 = await persistence.getDiscovery(targetId);
    assert.equal(afterDelete1?.status, 'discovered');
    assert.deepEqual(afterDelete1?.parentFolderIds, ['sub_2']);

    const sc1After = await persistence.getShortcutRelationship!(source.id, 'sc_1', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.equal(sc1After?.status, 'removed');

    // Completed target remains completed; unrelated direct audio remains discovered
    assert.equal((await persistence.getDiscovery(completedTargetId))?.status, 'completed');
    assert.equal((await persistence.getDiscovery(directId))?.status, 'discovered');

    // Round 3: duplicate delivery of sc_1 removal event -> idempotent, sc_2 path still intact
    round = 3;
    const r3 = await runner2.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w2',
      fencingToken: 1,
    });
    assert.equal(r3.outcome, 'completed', r3.error);
    assert.equal((await persistence.getDiscovery(targetId))?.status, 'discovered');
    assert.deepEqual((await persistence.getDiscovery(targetId))?.parentFolderIds, ['sub_2']);

    // Round 4: hard-delete final shortcut sc_2 -> target becomes superseded
    round = 4;
    const r4 = await runner2.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w3',
      fencingToken: 1,
    });
    assert.equal(r4.outcome, 'completed', r4.error);
    assert.equal((await persistence.getDiscovery(targetId))?.status, 'superseded');
    assert.equal((await persistence.getDiscovery(directId))?.status, 'discovered');
  });

  test('2. Tenant mismatch and Firestore persistence failure during hard-deleted shortcut cleanup propagate and keep syncCursor unchanged', async () => {
    const db = new MockFirestore();
    const basePersistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });

    const source = await setupSource(basePersistence, { syncCursor: 'cursor_keep' });
    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_next',
          changes: [{ fileId: 'sc_fail', removed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    for (const errCase of [
      {
        name: 'TENANT_MISMATCH',
        err: new MonitoredSourceError('TENANT_MISMATCH', 'Tenant mismatch on shortcut'),
        expectedOutcome: 'permanent_failure',
      },
      {
        name: 'TRANSIENT_ERROR',
        err: Object.assign(new Error('14 UNAVAILABLE'), { code: 14 }),
        expectedOutcome: 'retryable_failure',
      },
    ]) {
      const failingPersistence = {
        ...basePersistence,
        markShortcutRelationshipRemoved: async () => {
          throw errCase.err;
        },
      };
      const runner = new GoogleDriveSyncWorkerRunner({
        persistence: failingPersistence,
        clientFactory: async () => adapter,
        nowProvider: () => 1700000000000,
      });
      const res = await runner.run({
        source: (await basePersistence.getSource(source.id))!,
        schedule: {} as any,
        dispatch: makeDispatch(source),
        workerId: 'w1',
        fencingToken: 1,
      });
      assert.equal(res.outcome, errCase.expectedOutcome, errCase.name);
      assert.equal((await basePersistence.getSource(source.id))?.syncCursor, 'cursor_keep');
    }
  });

  test('3. Folder-shortcut hard-deletion keeps shared folder and descendants active via second shortcut, is idempotent on duplicate removal, and supersedes only unreachable descendants on final shortcut removal', async () => {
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
      descendantFolderIds: ['parent_1', 'parent_2', 'unrelated_sub', 'shared_sub', 'nested_sub'],
      folderHierarchy: {
        parent_1: ['root_folder'],
        parent_2: ['root_folder'],
        unrelated_sub: ['root_folder'],
        shared_sub: ['parent_1', 'parent_2'],
        nested_sub: ['shared_sub'],
      },
    });

    const aSubId = encodeDiscoveryDocId(source.id, 'a_sub', 'r1');
    const aNestedId = encodeDiscoveryDocId(source.id, 'a_nested', 'r1');
    const aDoneId = encodeDiscoveryDocId(source.id, 'a_done', 'r1');
    const aUnrelatedId = encodeDiscoveryDocId(source.id, 'a_unrelated', 'r1');
    await persistence.upsertDiscoveryBatch(
      [
        {
          id: aSubId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'a_sub',
          providerRevision: 'r1',
          parentFolderIds: ['shared_sub'],
          fileName: 'sub.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: stableIso,
          status: 'discovered',
          discoveredAt: stableIso,
          updatedAt: stableIso,
        },
        {
          id: aNestedId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'a_nested',
          providerRevision: 'r1',
          parentFolderIds: ['nested_sub'],
          fileName: 'nested.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: stableIso,
          status: 'enqueued',
          discoveredAt: stableIso,
          updatedAt: stableIso,
        },
        {
          id: aDoneId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'a_done',
          providerRevision: 'r1',
          parentFolderIds: ['nested_sub'],
          fileName: 'done.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: stableIso,
          status: 'completed',
          discoveredAt: stableIso,
          updatedAt: stableIso,
        },
        {
          id: aUnrelatedId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'a_unrelated',
          providerRevision: 'r1',
          parentFolderIds: ['unrelated_sub'],
          fileName: 'unrelated.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: stableIso,
          status: 'discovered',
          discoveredAt: stableIso,
          updatedAt: stableIso,
        },
      ],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );

    await persistence.upsertShortcutRelationships!(
      [
        {
          id: encodeShortcutDocId(source.id, 'sc_f1'),
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_f1',
          targetId: 'shared_sub',
          targetMimeType: 'application/vnd.google-apps.folder',
          parentFolderIds: ['parent_1'],
          status: 'active',
          createdAt: stableIso,
          updatedAt: stableIso,
        },
        {
          id: encodeShortcutDocId(source.id, 'sc_f2'),
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_f2',
          targetId: 'shared_sub',
          targetMimeType: 'application/vnd.google-apps.folder',
          parentFolderIds: ['parent_2'],
          status: 'active',
          createdAt: stableIso,
          updatedAt: stableIso,
        },
      ],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId, expectedFencingToken: 1 }
    );

    let round = 1;
    httpClient.setHandler('/changes?', () => {
      if (round === 1 || round === 2) {
        return new Response(
          JSON.stringify({
            newStartPageToken: round === 1 ? 'cursor_2' : 'cursor_3',
            changes: [{ fileId: 'sc_f1', removed: true }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_4',
          changes: [{ fileId: 'sc_f2', removed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    // Round 1: hard-delete sc_f1 -> shared_sub and nested_sub remain reachable via sc_f2
    const r1 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(r1.outcome, 'completed', r1.error);
    assert.ok((await persistence.getSource(source.id))?.descendantFolderIds?.includes('shared_sub'));
    assert.ok((await persistence.getSource(source.id))?.descendantFolderIds?.includes('nested_sub'));
    assert.equal((await persistence.getDiscovery(aSubId))?.status, 'discovered');
    assert.equal((await persistence.getDiscovery(aNestedId))?.status, 'enqueued');

    // Round 2: duplicate removal of sc_f1 -> idempotent
    round = 2;
    const r2 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(r2.outcome, 'completed', r2.error);
    assert.equal((await persistence.getDiscovery(aSubId))?.status, 'discovered');
    assert.equal((await persistence.getDiscovery(aNestedId))?.status, 'enqueued');

    // Round 3: hard-delete final sc_f2 -> shared_sub & nested_sub pruned, non-terminal descendants superseded, completed & unrelated preserved
    round = 3;
    const r3 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(r3.outcome, 'completed', r3.error);
    const finalSrc = await persistence.getSource(source.id);
    assert.equal(finalSrc?.descendantFolderIds?.includes('shared_sub'), false);
    assert.equal(finalSrc?.descendantFolderIds?.includes('nested_sub'), false);
    assert.equal((await persistence.getDiscovery(aSubId))?.status, 'superseded');
    assert.equal((await persistence.getDiscovery(aNestedId))?.status, 'superseded');
    assert.equal((await persistence.getDiscovery(aDoneId))?.status, 'completed');
    assert.equal((await persistence.getDiscovery(aUnrelatedId))?.status, 'discovered');
  });

  test('4. Moved-subtree audio shortcut preserves all authoritative monitored parents on discovery and relationship, and survives removing first path before final path', async () => {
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
      descendantFolderIds: ['other_monitored'],
      folderHierarchy: { other_monitored: ['root_folder'] },
    });

    httpClient.setHandler(/\/files\/audio_multi\?/, () =>
      new Response(
        JSON.stringify({
          id: 'audio_multi',
          name: 'multi.mp3',
          mimeType: 'audio/mpeg',
          size: '2048',
          modifiedTime: stableIso,
          headRevisionId: 'r1',
          parents: ['external_dir'],
          trashed: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*moved_sub/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'sc_multi',
              name: 'sc_multi.mp3',
              mimeType: 'application/vnd.google-apps.shortcut',
              parents: ['moved_sub', 'other_monitored', 'external_dir'],
              modifiedTime: stableIso,
              trashed: false,
              shortcutDetails: { targetId: 'audio_multi', targetMimeType: 'audio/mpeg' },
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    let round = 1;
    httpClient.setHandler('/changes?', () => {
      if (round === 1) {
        return new Response(
          JSON.stringify({
            newStartPageToken: 'cursor_2',
            changes: [
              {
                fileId: 'moved_sub',
                removed: false,
                file: {
                  id: 'moved_sub',
                  name: 'Moved Sub',
                  mimeType: 'application/vnd.google-apps.folder',
                  parents: ['root_folder'],
                  modifiedTime: stableIso,
                  trashed: false,
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (round === 2) {
        return new Response(
          JSON.stringify({
            newStartPageToken: 'cursor_3',
            changes: [{ fileId: 'moved_sub', removed: true }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_4',
          changes: [{ fileId: 'other_monitored', removed: true }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
    });

    const r1 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal(r1.outcome, 'completed', r1.error);

    const discId = encodeDiscoveryDocId(source.id, 'audio_multi', 'r1');
    const disc = await persistence.getDiscovery(discId);
    assert.deepEqual(disc?.parentFolderIds?.slice().sort(), ['moved_sub', 'other_monitored']);

    const scRel = await persistence.getShortcutRelationship!(source.id, 'sc_multi', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.deepEqual(scRel?.parentFolderIds?.slice().sort(), ['moved_sub', 'other_monitored']);

    // Remove moved_sub -> audio_multi remains active via other_monitored
    round = 2;
    await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal((await persistence.getDiscovery(discId))?.status, 'discovered');

    // Remove other_monitored -> audio_multi becomes superseded
    round = 3;
    await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source),
      workerId: 'w1',
      fencingToken: 1,
    });
    assert.equal((await persistence.getDiscovery(discId))?.status, 'superseded');
  });

  test('5. Shortcut relationship reactivation rejects stale upserts, tenant mismatch, and stale fencing while allowing confirmed fresher reappearance and preserving createdAt', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const source = await setupSource(persistence);

    const tCreated = new Date(1700000000000).toISOString();
    const tRemoved = new Date(1700000010000).toISOString();
    const tStale = new Date(1700000005000).toISOString();
    const tReappeared = new Date(1700000020000).toISOString();
    const docId = encodeShortcutDocId(source.id, 'sc_react');

    await persistence.upsertShortcutRelationships!(
      [
        {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_react',
          targetId: 'target_react',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: tCreated,
          updatedAt: tCreated,
        },
      ],
      {
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        expectedFencingToken: 1,
        allowReactivation: true,
        observedAt: tCreated,
      }
    );

    // Mark removed at tRemoved
    await persistence.markShortcutRelationshipRemoved!({
      sourceId: source.id,
      shortcutId: 'sc_react',
      organizationId: source.organizationId,
      userId: source.userId,
      expectedFencingToken: 1,
      nowIso: tRemoved,
    });

    // 1. Stale upsert without allowReactivation must NOT reactivate
    await persistence.upsertShortcutRelationships!(
      [
        {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_react',
          targetId: 'target_react',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: tReappeared,
          updatedAt: tReappeared,
        },
      ],
      {
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        expectedFencingToken: 1,
      }
    );
    let rel = await persistence.getShortcutRelationship!(source.id, 'sc_react', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.equal(rel?.status, 'removed');
    assert.equal(rel?.updatedAt, tRemoved);
    assert.equal(rel?.createdAt, tCreated);

    // 2. Stale timestamp with allowReactivation: true (observedAt < removedAt) must NOT reactivate
    await persistence.upsertShortcutRelationships!(
      [
        {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_react',
          targetId: 'target_react',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: tStale,
          updatedAt: tStale,
        },
      ],
      {
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        expectedFencingToken: 1,
        allowReactivation: true,
        observedAt: tStale,
      }
    );
    rel = await persistence.getShortcutRelationship!(source.id, 'sc_react', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.equal(rel?.status, 'removed');

    // 3. Stale fencing token and tenant mismatch rejected
    await assert.rejects(
      persistence.upsertShortcutRelationships!(
        [
          {
            id: docId,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            shortcutId: 'sc_react',
            targetId: 'target_react',
            targetMimeType: 'audio/mpeg',
            parentFolderIds: ['sub_1'],
            status: 'active',
            createdAt: tReappeared,
            updatedAt: tReappeared,
          },
        ],
        {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: 999,
          allowReactivation: true,
          observedAt: tReappeared,
        }
      ),
      /FENCING_VIOLATION|fencing/i
    );
    await assert.rejects(
      persistence.upsertShortcutRelationships!(
        [
          {
            id: docId,
            sourceId: source.id,
            organizationId: 'other_org',
            userId: source.userId,
            shortcutId: 'sc_react',
            targetId: 'target_react',
            targetMimeType: 'audio/mpeg',
            parentFolderIds: ['sub_1'],
            status: 'active',
            createdAt: tReappeared,
            updatedAt: tReappeared,
          },
        ],
        {
          sourceId: source.id,
          organizationId: 'other_org',
          userId: source.userId,
          expectedFencingToken: 1,
          allowReactivation: true,
          observedAt: tReappeared,
        }
      ),
      /TENANT_MISMATCH|tenant/i
    );

    // 4. Confirmed fresher reappearance reactivates cleanly while preserving original createdAt
    await persistence.upsertShortcutRelationships!(
      [
        {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_react',
          targetId: 'target_react',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_2'],
          status: 'active',
          createdAt: tReappeared,
          updatedAt: tReappeared,
        },
      ],
      {
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        expectedFencingToken: 1,
        allowReactivation: true,
        observedAt: tReappeared,
      }
    );
    rel = await persistence.getShortcutRelationship!(source.id, 'sc_react', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.equal(rel?.status, 'active');
    assert.equal(rel?.createdAt, tCreated);
    assert.equal(rel?.updatedAt, tReappeared);
    assert.deepEqual(rel?.parentFolderIds, ['sub_2']);

    // 5. Duplicate inventory processing stays active and preserves createdAt
    const tDup = new Date(1700000030000).toISOString();
    await persistence.upsertShortcutRelationships!(
      [
        {
          id: docId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          shortcutId: 'sc_react',
          targetId: 'target_react',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_2'],
          status: 'active',
          createdAt: tDup,
          updatedAt: tDup,
        },
      ],
      {
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        expectedFencingToken: 1,
        allowReactivation: true,
        observedAt: tDup,
      }
    );
    rel = await persistence.getShortcutRelationship!(source.id, 'sc_react', {
      organizationId: source.organizationId,
      userId: source.userId,
    });
    assert.equal(rel?.status, 'active');
    assert.equal(rel?.createdAt, tCreated);
  });

  test('6. Missing schedule rejects shortcut reactivation and removal with FENCING_VIOLATION while preserving relationship state, and matching token succeeds', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);

    const tCreated = new Date(1700000000000).toISOString();
    const tRemoved = new Date(1700000010000).toISOString();
    const tReappeared = new Date(1700000020000).toISOString();
    const sourceId = 'src_missing_sched';
    const docId = encodeShortcutDocId(sourceId, 'sc_fenced');

    // Seed source + schedule first to create and remove shortcut with matching token
    await persistence.saveSource({
      id: sourceId,
      organizationId: 'org_1',
      userId: 'usr_1',
      sourceType: 'google_drive',
      folderId: 'root_f',
      displayName: 'Fenced Root',
      status: 'active',
      syncCursor: 'c_1',
      version: 1,
      createdAt: tCreated,
      updatedAt: tCreated,
    });
    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: tCreated,
      activeDispatchId: 'd_1',
      dispatchClaimOwner: 'w_1',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 3,
      version: 1,
      updatedAt: tCreated,
    });

    await persistence.upsertShortcutRelationships!(
      [
        {
          id: docId,
          sourceId,
          organizationId: 'org_1',
          userId: 'usr_1',
          shortcutId: 'sc_fenced',
          targetId: 't_fenced',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: tCreated,
          updatedAt: tCreated,
        },
      ],
      {
        sourceId,
        organizationId: 'org_1',
        userId: 'usr_1',
        expectedFencingToken: 3,
        allowReactivation: true,
        observedAt: tCreated,
      }
    );

    // Delete schedule -> both removal and reactivation must fail closed with FENCING_VIOLATION
    db.docs.delete(`sourceSyncSchedules/${sourceId}`);

    await assert.rejects(
      persistence.markShortcutRelationshipRemoved!({
        sourceId,
        shortcutId: 'sc_fenced',
        organizationId: 'org_1',
        userId: 'usr_1',
        expectedFencingToken: 3,
        nowIso: tRemoved,
      }),
      /FENCING_VIOLATION|does not exist/i
    );
    let current = await persistence.getShortcutRelationship!(sourceId, 'sc_fenced', {
      organizationId: 'org_1',
      userId: 'usr_1',
    });
    assert.equal(current?.status, 'active');
    assert.equal(current?.updatedAt, tCreated);
    assert.deepEqual(current?.parentFolderIds, ['sub_1']);

    // Restore schedule and mark removed with matching token 3, then delete schedule and test reactivation fails closed
    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: tCreated,
      activeDispatchId: 'd_1',
      dispatchClaimOwner: 'w_1',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 3,
      version: 2,
      updatedAt: tRemoved,
    });
    await persistence.markShortcutRelationshipRemoved!({
      sourceId,
      shortcutId: 'sc_fenced',
      organizationId: 'org_1',
      userId: 'usr_1',
      expectedFencingToken: 3,
      nowIso: tRemoved,
    });
    // Idempotent duplicate removal with matching token succeeds
    const dupRemoved = await persistence.markShortcutRelationshipRemoved!({
      sourceId,
      shortcutId: 'sc_fenced',
      organizationId: 'org_1',
      userId: 'usr_1',
      expectedFencingToken: 3,
      nowIso: tReappeared,
    });
    assert.equal(dupRemoved?.status, 'removed');

    db.docs.delete(`sourceSyncSchedules/${sourceId}`);
    await assert.rejects(
      persistence.upsertShortcutRelationships!(
        [
          {
            id: docId,
            sourceId,
            organizationId: 'org_1',
            userId: 'usr_1',
            shortcutId: 'sc_fenced',
            targetId: 't_fenced',
            targetMimeType: 'audio/mpeg',
            parentFolderIds: ['sub_2'],
            status: 'active',
            createdAt: tReappeared,
            updatedAt: tReappeared,
          },
        ],
        {
          sourceId,
          organizationId: 'org_1',
          userId: 'usr_1',
          expectedFencingToken: 3,
          allowReactivation: true,
          observedAt: tReappeared,
        }
      ),
      /FENCING_VIOLATION|does not exist/i
    );
    current = await persistence.getShortcutRelationship!(sourceId, 'sc_fenced', {
      organizationId: 'org_1',
      userId: 'usr_1',
    });
    assert.equal(current?.status, 'removed');
    assert.equal(current?.updatedAt, tRemoved);
    assert.deepEqual(current?.parentFolderIds, ['sub_1']);

    // Stale token on existing schedule also rejects removal without mutating state
    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_1',
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: tCreated,
      activeDispatchId: 'd_2',
      dispatchClaimOwner: 'w_2',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 4,
      version: 3,
      updatedAt: tReappeared,
    });
    await assert.rejects(
      persistence.markShortcutRelationshipRemoved!({
        sourceId,
        shortcutId: 'sc_fenced',
        organizationId: 'org_1',
        userId: 'usr_1',
        expectedFencingToken: 3,
        nowIso: tReappeared,
      }),
      /FENCING_VIOLATION|Stale fencing/i
    );
  });
});
