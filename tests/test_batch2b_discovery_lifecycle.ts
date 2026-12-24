/**
 * EchoNote — Automated Folder Monitoring (Batch 2B)
 * Google Drive Discovery Lifecycle, Recovery, and Folder Delete Cleanup Tests
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import test, { describe } from 'node:test';
import express from 'express';
import type {
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDispatchRecord,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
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
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.js';
import { registerGoogleDriveOAuthRoutes } from '../lib/googleDriveOAuthRoutes.js';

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
    return 'mock_oauth_token_not_logged';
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

function makeSource(overrides: Partial<MonitoredSourceRecord> = {}): MonitoredSourceRecord {
  const nowIso = new Date(1700000000000).toISOString();
  return {
    id: 'src_b2b',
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
}

async function saveSourceAndSchedule(
  persistence: ReturnType<typeof createFirestoreMonitoredSourcePersistenceAdapter>,
  source: MonitoredSourceRecord,
  nowIso: string
) {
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
}

function makeDispatch(source: MonitoredSourceRecord, nowMs = 1700000000000): MonitoredSourceDispatchRecord {
  const nowIso = new Date(nowMs).toISOString();
  return {
    id: 'disp_1',
    sourceId: source.id,
    organizationId: source.organizationId,
    userId: source.userId,
    fencingToken: 1,
    claimOwner: 'worker_1',
    claimExpiresAt: nowMs + 600_000,
    status: 'running',
    taskName: 'task_1',
    retryCount: 0,
    maxRetries: 3,
    lastError: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

describe('Batch 2B: Google Drive Discovery Lifecycle & Recovery', () => {
  test('1. Reappearing/restored file with same revision gets appearance-suffixed ID while preserving immutable superseded doc & idempotency', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider() as any,
      httpClient,
    });

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const source = makeSource();
    await saveSourceAndSchedule(persistence, source, nowIso);

    const oldDocId = encodeDiscoveryDocId(source.id, 'file_restored', 'rev_1');
    await persistence.upsertDiscoveryBatch(
      [
        {
          id: oldDocId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'file_restored',
          providerRevision: 'rev_1',
          fileName: 'meeting.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: new Date(nowMs - 120_000).toISOString(),
          status: 'superseded',
          lastError: 'Previously trashed',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'file_restored',
              removed: false,
              file: {
                id: 'file_restored',
                name: 'meeting.mp3',
                mimeType: 'audio/mpeg',
                size: '1024',
                modifiedTime: new Date(nowMs - 120_000).toISOString(),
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

    const res1 = await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source, nowMs),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res1.outcome, 'completed', res1.error);

    const docsAfterRestore = await persistence.listDiscoveriesByArtifact(source.id, 'file_restored');
    assert.equal(docsAfterRestore.length, 2);
    const oldDoc = docsAfterRestore.find((d) => d.id === oldDocId);
    const newDoc = docsAfterRestore.find((d) => d.id !== oldDocId);
    assert.equal(oldDoc?.status, 'superseded');
    assert.equal(newDoc?.id, encodeDiscoveryDocIdForAppearance(source.id, 'file_restored', 'rev_1', 1));
    assert.equal(newDoc?.status, 'discovered');
    assert.equal(decodeDiscoveryDocId(newDoc!.id).providerRevision, 'rev_1');

    // Mark newDoc completed and re-deliver same file+revision: must remain idempotent (no 3rd doc)
    await persistence.updateDiscoveryStatus({
      discoveryId: newDoc!.id,
      toStatus: 'ready',
      fromStatuses: ['discovered'],
      expectedFencingToken: 1,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      nowIso,
    });
    await persistence.updateDiscoveryStatus({
      discoveryId: newDoc!.id,
      toStatus: 'completed',
      fromStatuses: ['ready'],
      expectedFencingToken: 1,
      sourceId: source.id,
      organizationId: source.organizationId,
      userId: source.userId,
      nowIso,
    });

    await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source, nowMs + 1000),
      workerId: 'worker_1',
      fencingToken: 1,
    });

    const docsAfterRepeat = await persistence.listDiscoveriesByArtifact(source.id, 'file_restored');
    assert.equal(docsAfterRepeat.length, 2);
    assert.equal(docsAfterRepeat.find((d) => d.id === newDoc!.id)?.status, 'completed');
  });

  test('2. Populated subfolder move-in scans only moved subtree recursively without rescanning root', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider() as any,
      httpClient,
    });

    const nowMs = 1700000000000;
    const source = makeSource();
    await saveSourceAndSchedule(persistence, source, new Date(nowMs).toISOString());

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'moved_sub',
              removed: false,
              file: {
                id: 'moved_sub',
                name: 'Moved Subfolder',
                mimeType: 'application/vnd.google-apps.folder',
                parents: ['root_folder'],
                modifiedTime: new Date(nowMs - 120_000).toISOString(),
                trashed: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*moved_sub/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'nested_sub',
              name: 'Nested Subfolder',
              mimeType: 'application/vnd.google-apps.folder',
              parents: ['moved_sub'],
              modifiedTime: new Date(nowMs - 120_000).toISOString(),
              trashed: false,
            },
            {
              id: 'audio_in_moved',
              name: 'top.mp3',
              mimeType: 'audio/mpeg',
              size: '2048',
              modifiedTime: new Date(nowMs - 120_000).toISOString(),
              revisionId: 'rev_a1',
              parents: ['moved_sub'],
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    httpClient.setHandler(/\/files\?.*nested_sub/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'audio_in_nested',
              name: 'deep.wav',
              mimeType: 'audio/wav',
              size: '4096',
              modifiedTime: new Date(nowMs - 120_000).toISOString(),
              revisionId: 'rev_a2',
              parents: ['nested_sub'],
              trashed: false,
            },
          ],
          nextPageToken: null,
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
      dispatch: makeDispatch(source, nowMs),
      workerId: 'worker_1',
      fencingToken: 1,
    });
    assert.equal(res.outcome, 'completed', res.error);

    // Root folder was NOT rescanned
    assert.equal(httpClient.requestedUrls.some((u) => u.includes("'root_folder'")), false);

    const d1 = await persistence.listDiscoveriesByArtifact(source.id, 'audio_in_moved');
    const d2 = await persistence.listDiscoveriesByArtifact(source.id, 'audio_in_nested');
    assert.equal(d1[0]?.status, 'discovered');
    assert.equal(d2[0]?.status, 'discovered');

    const updatedSource = await persistence.getSource(source.id);
    assert.ok(updatedSource?.descendantFolderIds?.includes('moved_sub'));
    assert.ok(updatedSource?.descendantFolderIds?.includes('nested_sub'));
  });

  test('3. Supersedes enqueued and processing discoveries on trash/newer revision and blocks stale completion', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider() as any,
      httpClient,
    });

    const nowMs = 1700000000000;
    const nowIso = new Date(nowMs).toISOString();
    const source = makeSource();
    await saveSourceAndSchedule(persistence, source, nowIso);

    const enqId = encodeDiscoveryDocId(source.id, 'file_enq', 'rev_1');
    const procId = encodeDiscoveryDocId(source.id, 'file_proc', 'rev_1');
    await persistence.upsertDiscoveryBatch(
      [
        {
          id: enqId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'file_enq',
          providerRevision: 'rev_1',
          fileName: 'enq.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1000,
          providerModifiedAt: nowIso,
          status: 'enqueued',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: procId,
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          providerArtifactId: 'file_proc',
          providerRevision: 'rev_1',
          fileName: 'proc.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1000,
          providerModifiedAt: nowIso,
          status: 'processing',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      { sourceId: source.id, organizationId: source.organizationId, userId: source.userId }
    );

    // file_enq is trashed; file_proc receives rev_2
    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'cursor_2',
          changes: [
            {
              fileId: 'file_enq',
              removed: false,
              file: {
                id: 'file_enq',
                name: 'enq.mp3',
                mimeType: 'audio/mpeg',
                trashed: true,
                modifiedTime: nowIso,
              },
            },
            {
              fileId: 'file_proc',
              removed: false,
              file: {
                id: 'file_proc',
                name: 'proc.mp3',
                mimeType: 'audio/mpeg',
                size: '1200',
                modifiedTime: new Date(nowMs - 120_000).toISOString(),
                headRevisionId: 'rev_2',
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

    await runner.run({
      source: (await persistence.getSource(source.id))!,
      schedule: {} as any,
      dispatch: makeDispatch(source, nowMs),
      workerId: 'worker_1',
      fencingToken: 1,
    });

    const enqDocs = await persistence.listDiscoveriesByArtifact(source.id, 'file_enq');
    assert.equal(enqDocs[0]?.status, 'superseded');

    const procDocs = await persistence.listDiscoveriesByArtifact(source.id, 'file_proc');
    assert.equal(procDocs.find((d) => d.id === procId)?.status, 'superseded');
    assert.equal(procDocs.find((d) => d.providerRevision === 'rev_2')?.status, 'discovered');

    // Stale publication gate attempt on superseded procId must be rejected
    const gateRes = await completeDiscoveryWithPublicationGate({
      discoveryId: procId,
      persistence,
      db: db as any,
      expectedRecordingId: 'mtg_stale',
      expectedFencingToken: 1,
      workerId: 'worker_1',
      nowIso,
    });
    assert.equal(gateRes.success, false);
    assert.equal(gateRes.status, 'superseded');
  });

  test('4. Non-expired auth errors preserve syncCursor and do not reset inventory', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const httpClient = new MockGoogleDriveHttpClient();
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider() as any,
      httpClient,
    });

    const nowMs = 1700000000000;
    const source = makeSource({ syncCursor: 'valid_cursor_keep' });
    await saveSourceAndSchedule(persistence, source, new Date(nowMs).toISOString());

    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          error: { message: 'Invalid Credentials' },
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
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
      dispatch: makeDispatch(source, nowMs),
      workerId: 'worker_1',
      fencingToken: 1,
    });

    assert.equal(res.outcome, 'permanent_failure');
    const updatedSource = await persistence.getSource(source.id);
    assert.equal(updatedSource?.status, 'reauth_required');
    assert.equal(updatedSource?.syncCursor, 'valid_cursor_keep');
  });

  test('5. DELETE /api/integrations/google-drive/folders/:id clears schedule claims and increments fencing token', async () => {
    const db = new MockFirestore();
    const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db as any);
    const nowIso = new Date(1700000000000).toISOString();

    const source = makeSource({ id: 'src_del_1', organizationId: null, userId: 'usr_1' });
    await persistence.saveSource(source);
    const schedule: SourceSyncScheduleRecord = {
      id: source.id,
      organizationId: null,
      userId: 'usr_1',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_inflight',
      dispatchClaimOwner: 'worker_old',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 7,
      version: 3,
      updatedAt: nowIso,
    };
    await persistence.saveSchedule(schedule);

    const app = express();
    app.use(express.json());
    registerGoogleDriveOAuthRoutes({
      assertPaidIntegration: async () => ({ allowed: true }),
      app,
      connectionService: {
        getCredentialStatus: async () => null,
      } as any,
      credentialStore: {} as any,
      tokenProvider: new MockTokenProvider() as any,
      driveClient: {} as any,
      requireAuth: (req: any, _res: any, next: any) => {
        req.user = { uid: 'usr_1', email: 'usr1@example.com' };
        next();
      },
      db: db as any,
      persistence,
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/integrations/google-drive/folders/src_del_1`, {
        method: 'DELETE',
      });
      const body = (await res.json()) as any;
      assert.equal(res.status, 200);
      assert.equal(body.status, 'disconnected');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }

    const updatedSchedule = await persistence.getSchedule('src_del_1');
    assert.equal(updatedSchedule?.status, 'disabled');
    assert.equal(updatedSchedule?.activeDispatchId, null);
    assert.equal(updatedSchedule?.dispatchClaimOwner, null);
    assert.equal(updatedSchedule?.dispatchClaimExpiresAt, null);
    assert.equal(updatedSchedule?.dispatchFencingToken, 8);
  });
});
