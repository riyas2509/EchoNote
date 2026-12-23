/**
 * EchoNote — Automated Folder Monitoring (Batch 2B + Batch 2B-Correction)
 * Real Firebase Firestore Emulator Transaction & Checkpoint Concurrency Tests
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  encodeDiscoveryDocId,
  encodeDiscoveryDocIdForAppearance,
  encodeShortcutDocId,
} from '../lib/monitoredSourceFirestoreAdapter.ts';
import { GoogleDriveProviderAdapter, type GoogleDriveHttpClientLike } from '../lib/googleDriveProviderAdapter.ts';
import { GoogleDriveSyncWorkerRunner } from '../lib/googleDriveSyncWorkerRunner.ts';
import type { MonitoredSourceTokenProvider } from '../lib/monitoredSourceProviderClient.ts';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const PROJECT_ID = 'echonote-emulator';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

function createBarrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createOverlapDb(
  realDb: any,
  targetDocId: string,
  onFirstRead: { resolve: () => void },
  releaseGate: Promise<void>
) {
  let attempts = 0;
  return {
    collection: (name: string) => realDb.collection(name),
    runTransaction: (fn: (tx: any) => Promise<any>) =>
      realDb.runTransaction(async (realTx: any) => {
        attempts += 1;
        const currentAttempt = attempts;
        const wrappedTx = new Proxy(realTx, {
          get(target, prop) {
            if (prop === 'get') {
              return async (refOrQuery: any) => {
                const snap = await target.get(refOrQuery);
                if (currentAttempt === 1 && refOrQuery?.id === targetDocId) {
                  onFirstRead.resolve();
                  await releaseGate;
                }
                return snap;
              };
            }
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        return fn(wrappedTx);
      }),
  };
}

class MockTokenProvider implements MonitoredSourceTokenProvider {
  async getAccessToken(): Promise<string> {
    return 'mock_emu_token';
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

async function runTests() {
  const nowIso = new Date(1700000000000).toISOString();
  const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);

  // -------------------------------------------------------------------------
  // Test 1: Concurrent supersession vs completion gate under real Firestore tx
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_race_${Date.now()}`;
    const discoveryId = encodeDiscoveryDocId(sourceId, 'file_race', 'rev_1');

    await persistence.saveSource({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      sourceType: 'google_drive',
      folderId: 'folder_emu',
      displayName: 'Emulator Folder',
      status: 'active',
      syncCursor: 'cur_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_emu',
      dispatchClaimOwner: 'worker_emu',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    await db.collection('monitoredSourceDiscoveries').doc(discoveryId).set({
      id: discoveryId,
      sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      providerArtifactId: 'file_race',
      providerRevision: 'rev_1',
      fileName: 'race.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'processing',
      discoveredAt: nowIso,
      updatedAt: nowIso,
      lastFencingToken: 1,
    });

    await db.collection('meetings').doc('mtg_emu_race').set({
      id: 'mtg_emu_race',
      organizationId: 'org_emu',
      userId: 'usr_emu',
      title: 'Race Meeting',
      transcript: 'Hello world',
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const firstRead = createBarrier();
    const release = createBarrier();
    const overlapDb = createOverlapDb(db, discoveryId, firstRead, release.promise);
    const overlapPersistence = createFirestoreMonitoredSourcePersistenceAdapter(overlapDb as any);

    const supersedePromise = overlapPersistence
      .updateDiscoveryStatus({
        discoveryId,
        toStatus: 'superseded',
        fromStatuses: ['discovered', 'deferred', 'ready', 'enqueued', 'processing', 'failed'],
        expectedFencingToken: 1,
        sourceId,
        organizationId: 'org_emu',
        userId: 'usr_emu',
        lastError: 'Trashed during processing',
        nowIso,
      })
      .then(
        () => ({ ok: true as const }),
        (err: any) => ({ ok: false as const, err })
      );

    await firstRead.promise;

    const completePromise = completeDiscoveryWithPublicationGate({
      discoveryId,
      persistence,
      db,
      expectedRecordingId: 'mtg_emu_race',
      expectedFencingToken: 1,
      workerId: 'worker_emu',
      nowIso,
    }).then(
      (res) => ({ ok: res.success, res }),
      (err: any) => ({ ok: false as const, err })
    );

    await new Promise((r) => setTimeout(r, 150));
    release.resolve();

    const [supRes, compRes] = await Promise.all([supersedePromise, completePromise]);
    assert.equal(
      Number(supRes.ok) + Number(compRes.ok),
      1,
      'Exactly one of concurrent supersede vs complete must succeed in real Firestore transaction'
    );

    const finalSnap = await db.collection('monitoredSourceDiscoveries').doc(discoveryId).get();
    const finalStatus = finalSnap.data()?.status;
    assert.ok(finalStatus === 'superseded' || finalStatus === 'completed');
    console.log(`PASS: Concurrent supersede vs complete settled deterministically (${finalStatus})`);
  }

  // -------------------------------------------------------------------------
  // Test 2: Stale upsertDiscoveryBatch cannot overwrite immutable superseded
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_imm_${Date.now()}`;
    const discoveryId = encodeDiscoveryDocId(sourceId, 'file_imm', 'rev_1');

    await db.collection('monitoredSourceDiscoveries').doc(discoveryId).set({
      id: discoveryId,
      sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      providerArtifactId: 'file_imm',
      providerRevision: 'rev_1',
      fileName: 'imm.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'superseded',
      lastError: 'Already superseded',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    await persistence.upsertDiscoveryBatch(
      [
        {
          id: discoveryId,
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          providerArtifactId: 'file_imm',
          providerRevision: 'rev_1',
          fileName: 'imm.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: nowIso,
          status: 'discovered',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      { sourceId, organizationId: 'org_emu', userId: 'usr_emu' }
    );

    const finalSnap = await db.collection('monitoredSourceDiscoveries').doc(discoveryId).get();
    assert.equal(finalSnap.data()?.status, 'superseded');
    console.log('PASS: Stale upsertDiscoveryBatch preserves immutable superseded doc in Firestore');
  }

  // -------------------------------------------------------------------------
  // Test 3: Concurrent appearance allocation in real Firestore transactions
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_app_${Date.now()}`;
    const rev0Id = encodeDiscoveryDocId(sourceId, 'file_conc', 'rev_1');
    await db.collection('monitoredSourceDiscoveries').doc(rev0Id).set({
      id: rev0Id,
      sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      providerArtifactId: 'file_conc',
      providerRevision: 'rev_1',
      fileName: 'conc.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 1024,
      providerModifiedAt: nowIso,
      status: 'superseded',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });

    const firstRead = createBarrier();
    const release = createBarrier();
    const counterDocId = encodeDiscoveryDocId(sourceId, 'file_conc', 'rev_1');
    const overlapDb = createOverlapDb(db, counterDocId, firstRead, release.promise);
    const overlapPersistence = createFirestoreMonitoredSourcePersistenceAdapter(overlapDb as any);

    const alloc1Promise = overlapPersistence.allocateAppearanceDiscoveryId!({
      sourceId,
      providerArtifactId: 'file_conc',
      providerRevision: 'rev_1',
      nowIso,
    });

    await firstRead.promise;

    const alloc2Promise = persistence.allocateAppearanceDiscoveryId!({
      sourceId,
      providerArtifactId: 'file_conc',
      providerRevision: 'rev_1',
      nowIso,
    });

    await new Promise((r) => setTimeout(r, 150));
    release.resolve();

    const [id1, id2] = await Promise.all([alloc1Promise, alloc2Promise]);
    const expectedApp1 = encodeDiscoveryDocIdForAppearance(sourceId, 'file_conc', 'rev_1', 1);
    assert.equal(id1, expectedApp1);
    assert.equal(id2, expectedApp1);
    console.log('PASS: Concurrent appearance allocation converged deterministically without conflict');
  }

  // -------------------------------------------------------------------------
  // Test 4: Moved-subtree checkpoint persistence & recovery in real Firestore
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_sub_${Date.now()}`;
    const nowMs = 1700000000000;
    const stableIso = new Date(nowMs - 120_000).toISOString();
    await persistence.saveSource({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      sourceType: 'google_drive',
      folderId: 'root_emu',
      displayName: 'Subtree Emu',
      status: 'active',
      syncCursor: 'c_emu_1',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_sub',
      dispatchClaimOwner: 'worker_sub',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    const httpClient = new MockGoogleDriveHttpClient();
    httpClient.setHandler('/changes?', () =>
      new Response(
        JSON.stringify({
          newStartPageToken: 'c_emu_2',
          changes: [
            {
              fileId: 'emu_moved',
              removed: false,
              file: {
                id: 'emu_moved',
                name: 'Emu Moved',
                mimeType: 'application/vnd.google-apps.folder',
                parents: ['root_emu'],
                modifiedTime: stableIso,
                trashed: false,
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    httpClient.setHandler(/\/files\?.*emu_moved/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'emu_child',
              name: 'Emu Child',
              mimeType: 'application/vnd.google-apps.folder',
              parents: ['emu_moved'],
              modifiedTime: stableIso,
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    httpClient.setHandler(/\/files\?.*emu_child/, () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'emu_audio',
              name: 'emu.mp3',
              mimeType: 'audio/mpeg',
              size: '512',
              modifiedTime: stableIso,
              headRevisionId: 'r1',
              parents: ['emu_child'],
              trashed: false,
            },
          ],
          nextPageToken: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: new MockTokenProvider(),
      httpClient,
    });
    const runner = new GoogleDriveSyncWorkerRunner({
      persistence,
      clientFactory: async () => adapter,
      nowProvider: () => nowMs,
      maxInventoryFolders: 1,
    });

    const dispatch = {
      id: 'disp_sub',
      sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      fencingToken: 1,
      claimOwner: 'worker_sub',
      claimExpiresAt: 1700000600000,
      status: 'running' as const,
      taskName: 't_sub',
      retryCount: 0,
      maxRetries: 3,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const res1 = await runner.run({
      source: (await persistence.getSource(sourceId))!,
      schedule: {} as any,
      dispatch,
      workerId: 'worker_sub',
      fencingToken: 1,
    });
    assert.equal(res1.outcome, 'incomplete');
    const midSrc = await persistence.getSource(sourceId);
    assert.equal(midSrc?.syncCursor, 'c_emu_1');
    assert.equal(midSrc?.movedSubtreeCheckpoint?.status, 'in_progress');

    const res2 = await runner.run({
      source: midSrc!,
      schedule: {} as any,
      dispatch,
      workerId: 'worker_sub_2',
      fencingToken: 1,
    });
    assert.equal(res2.outcome, 'completed');
    const doneSrc = await persistence.getSource(sourceId);
    assert.equal(doneSrc?.syncCursor, 'c_emu_2');
    assert.equal(doneSrc?.movedSubtreeCheckpoint?.status, 'completed');
    const audioDocs = await persistence.listDiscoveriesByArtifact(sourceId, 'emu_audio');
    assert.equal(audioDocs[0]?.status, 'discovered');
    console.log('PASS: Moved-subtree checkpoint persisted and resumed to completion in real Firestore');
  }

  // -------------------------------------------------------------------------
  // Test 5: Concurrent shortcut removal vs reconciliation in real Firestore
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_sc_${Date.now()}`;
    const targetDocId = encodeDiscoveryDocId(sourceId, 'emu_target', 'rev_1');
    await persistence.saveSource({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      sourceType: 'google_drive',
      folderId: 'root_emu',
      displayName: 'Shortcut Emu',
      status: 'active',
      syncCursor: 'c_1',
      descendantFolderIds: ['sub_1', 'sub_2'],
      folderHierarchy: { sub_1: ['root_emu'], sub_2: ['root_emu'] },
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      status: 'active',
      nextSyncAt: nowIso,
      activeDispatchId: 'disp_sc',
      dispatchClaimOwner: 'worker_sc',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: nowIso,
    });

    await persistence.upsertDiscoveryBatch(
      [
        {
          id: targetDocId,
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          providerArtifactId: 'emu_target',
          providerRevision: 'rev_1',
          parentFolderIds: ['sub_1', 'sub_2'],
          fileName: 'emu_target.mp3',
          mimeType: 'audio/mpeg',
          fileSize: 1024,
          providerModifiedAt: nowIso,
          status: 'discovered',
          discoveredAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      { sourceId, organizationId: 'org_emu', userId: 'usr_emu', expectedFencingToken: 1 }
    );

    await persistence.upsertShortcutRelationships!(
      [
        {
          id: encodeShortcutDocId(sourceId, 'sc_emu_1'),
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          shortcutId: 'sc_emu_1',
          targetId: 'emu_target',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: encodeShortcutDocId(sourceId, 'sc_emu_2'),
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          shortcutId: 'sc_emu_2',
          targetId: 'emu_target',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_2'],
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      { sourceId, organizationId: 'org_emu', userId: 'usr_emu', expectedFencingToken: 1 }
    );

    const sc1DocId = encodeShortcutDocId(sourceId, 'sc_emu_1');
    const firstRead = createBarrier();
    const release = createBarrier();
    const overlapDb = createOverlapDb(db, sc1DocId, firstRead, release.promise);
    const overlapPersistence = createFirestoreMonitoredSourcePersistenceAdapter(overlapDb as any);

    const remove1 = overlapPersistence.markShortcutRelationshipRemoved!({
      sourceId,
      shortcutId: 'sc_emu_1',
      organizationId: 'org_emu',
      userId: 'usr_emu',
      expectedFencingToken: 1,
      nowIso,
    });
    await firstRead.promise;
    const reconcile = persistence.reconcileDiscoveryParentFolderIds!({
      discoveryId: targetDocId,
      parentFolderIds: ['sub_2'],
      sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      nowIso,
    });
    await new Promise((r) => setTimeout(r, 150));
    release.resolve();

    const [removedRel] = await Promise.all([remove1, reconcile]);
    assert.equal(removedRel?.targetId, 'emu_target');
    const sc1After = await persistence.getShortcutRelationship!(sourceId, 'sc_emu_1', {
      organizationId: 'org_emu',
      userId: 'usr_emu',
    });
    assert.equal(sc1After?.status, 'removed');
    const targetAfter = await persistence.getDiscovery(targetDocId);
    assert.deepEqual(targetAfter?.parentFolderIds, ['sub_2']);
    console.log('PASS: Transactional shortcut removal and parent reconciliation succeeded in real Firestore');
  }

  // -------------------------------------------------------------------------
  // Test 6: Concurrent shortcut removal vs stale upsert & confirmed reappearance
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_react_${Date.now()}`;
    const tCreated = new Date(1700000000000).toISOString();
    const tRemoved = new Date(1700000010000).toISOString();
    const tReappeared = new Date(1700000020000).toISOString();
    const scId = 'sc_emu_react';
    const scDocId = encodeShortcutDocId(sourceId, scId);

    await persistence.saveSource({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      sourceType: 'google_drive',
      folderId: 'root_emu',
      displayName: 'Reactivation Emu',
      status: 'active',
      syncCursor: 'c_1',
      version: 1,
      createdAt: tCreated,
      updatedAt: tCreated,
    });
    await persistence.saveSchedule({
      id: sourceId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      status: 'active',
      nextSyncAt: tCreated,
      activeDispatchId: 'disp_react',
      dispatchClaimOwner: 'worker_react',
      dispatchClaimExpiresAt: 1700000600000,
      dispatchFencingToken: 1,
      version: 1,
      updatedAt: tCreated,
    });

    await persistence.upsertShortcutRelationships!(
      [
        {
          id: scDocId,
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          shortcutId: scId,
          targetId: 'emu_react_target',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: tCreated,
          updatedAt: tCreated,
        },
      ],
      {
        sourceId,
        organizationId: 'org_emu',
        userId: 'usr_emu',
        expectedFencingToken: 1,
        allowReactivation: true,
        observedAt: tCreated,
      }
    );

    const firstRead = createBarrier();
    const release = createBarrier();
    const overlapDb = createOverlapDb(db, scDocId, firstRead, release.promise);
    const overlapPersistence = createFirestoreMonitoredSourcePersistenceAdapter(overlapDb as any);

    // Start stale upsert (without allowReactivation) paused on scDocId
    const staleUpsertPromise = overlapPersistence.upsertShortcutRelationships!(
      [
        {
          id: scDocId,
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          shortcutId: scId,
          targetId: 'emu_react_target',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_1'],
          status: 'active',
          createdAt: tReappeared,
          updatedAt: tReappeared,
        },
      ],
      {
        sourceId,
        organizationId: 'org_emu',
        userId: 'usr_emu',
        expectedFencingToken: 1,
      }
    );
    await firstRead.promise;

    // Concurrent removal starts while stale upsert holds read lock; both settle once gate releases
    const removePromise = persistence.markShortcutRelationshipRemoved!({
      sourceId,
      shortcutId: scId,
      organizationId: 'org_emu',
      userId: 'usr_emu',
      expectedFencingToken: 1,
      nowIso: tRemoved,
    });

    await new Promise((r) => setTimeout(r, 150));
    release.resolve();
    await Promise.all([staleUpsertPromise, removePromise]);

    const afterStale = await persistence.getShortcutRelationship!(sourceId, scId, {
      organizationId: 'org_emu',
      userId: 'usr_emu',
    });
    assert.equal(afterStale?.status, 'removed');
    assert.equal(afterStale?.createdAt, tCreated);

    // Confirmed fresher reappearance reactivates cleanly
    await persistence.upsertShortcutRelationships!(
      [
        {
          id: scDocId,
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          shortcutId: scId,
          targetId: 'emu_react_target',
          targetMimeType: 'audio/mpeg',
          parentFolderIds: ['sub_2'],
          status: 'active',
          createdAt: tReappeared,
          updatedAt: tReappeared,
        },
      ],
      {
        sourceId,
        organizationId: 'org_emu',
        userId: 'usr_emu',
        expectedFencingToken: 1,
        allowReactivation: true,
        observedAt: tReappeared,
      }
    );

    const afterReappear = await persistence.getShortcutRelationship!(sourceId, scId, {
      organizationId: 'org_emu',
      userId: 'usr_emu',
    });
    assert.equal(afterReappear?.status, 'active');
    assert.equal(afterReappear?.createdAt, tCreated);
    assert.deepEqual(afterReappear?.parentFolderIds, ['sub_2']);
    console.log('PASS: Concurrent shortcut removal vs stale upsert & confirmed reappearance succeeded in real Firestore');
  }

  // -------------------------------------------------------------------------
  // Test 7: Missing schedule fails closed on shortcut upsert & removal in Firestore
  // -------------------------------------------------------------------------
  {
    const sourceId = `src_emu_nosched_${Date.now()}`;
    const tCreated = new Date(1700000000000).toISOString();
    const scDocId = encodeShortcutDocId(sourceId, 'sc_nosched');

    await assert.rejects(
      persistence.upsertShortcutRelationships!(
        [
          {
            id: scDocId,
            sourceId,
            organizationId: 'org_emu',
            userId: 'usr_emu',
            shortcutId: 'sc_nosched',
            targetId: 't_nosched',
            targetMimeType: 'audio/mpeg',
            parentFolderIds: ['sub_1'],
            status: 'active',
            createdAt: tCreated,
            updatedAt: tCreated,
          },
        ],
        {
          sourceId,
          organizationId: 'org_emu',
          userId: 'usr_emu',
          expectedFencingToken: 1,
          allowReactivation: true,
          observedAt: tCreated,
        }
      ),
      /FENCING_VIOLATION|does not exist/i
    );

    const missingDoc = await persistence.getShortcutRelationship!(sourceId, 'sc_nosched', {
      organizationId: 'org_emu',
      userId: 'usr_emu',
    });
    assert.equal(missingDoc, null);

    await assert.rejects(
      persistence.markShortcutRelationshipRemoved!({
        sourceId,
        shortcutId: 'sc_nosched',
        organizationId: 'org_emu',
        userId: 'usr_emu',
        expectedFencingToken: 1,
        nowIso: tCreated,
      }),
      /FENCING_VIOLATION|does not exist/i
    );
    console.log('PASS: Missing schedule rejected shortcut upsert & removal fail-closed in real Firestore');
  }
}

runTests()
  .then(() => {
    console.log('ALL BATCH 2B FIRESTORE EMULATOR CONCURRENCY & CHECKPOINT TESTS PASSED');
    process.exit(0);
  })
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
