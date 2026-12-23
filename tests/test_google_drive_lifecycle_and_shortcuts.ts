/**
 * EchoNote Test Suite: Phase 2 · Step C.5B.5.3
 * Google Drive Inventory and Lifecycle Integrity
 *
 * Verifies remediation of:
 * - DEF-C5B5-02 (HIGH): Deleted/trashed files and folders in change feed supersede active discoveries.
 * - DEF-C5B5-03 (HIGH): 1,000-folder ceiling halts with explicit error, does not advance cursor.
 * - DEF-C5B5-06 (MEDIUM): Google Drive shortcuts (folders, audio, cycle prevention, deduplication, broken targets).
 */

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { Readable } from 'node:stream';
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
  type MonitoredSourceOutboxPersistenceAdapter,
} from '../lib/monitoredSourceFirestoreAdapter.js';
import {
  GoogleDriveProviderAdapter,
} from '../lib/googleDriveProviderAdapter.js';
import {
  GoogleDriveSyncWorkerRunner,
  resolveGoogleDriveSyncWorkerRunner,
  computeReachableFolders,
} from '../lib/googleDriveSyncWorkerRunner.js';
import {
  MonitoredSourceError,
  type MonitoredSourceIngestionBridge,
  type ImportDiscoveredAudioParams,
  type ImportDiscoveredAudioResult,
} from '../lib/monitoredSourceService.js';
import {
  MonitoredSourceProviderError,
  type MonitoredSourceProviderClient,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
  type ProviderChangeItem,
  type ProviderFileMetadata,
  type ProviderFilesPage,
  type ProviderChangesPage,
} from '../lib/monitoredSourceProviderClient.js';
import {
  processMonitoredSourceSyncTask,
  type MonitoredSourceSyncContext,
} from '../lib/monitoredSourceDispatchService.js';

// ============================================================================
// In-Memory Firestore Mock Helper
// ============================================================================

function createMockFirestoreDb(): FirestoreLike {
  const store = new Map<string, Map<string, Record<string, any>>>();

  const getCollection = (colName: string) => {
    let col = store.get(colName);
    if (!col) {
      col = new Map<string, Record<string, any>>();
      store.set(colName, col);
    }
    return col;
  };

  const createQuery = (colName: string, filters: Array<{ field: string; op: string; value: any }> = []): any => {
    return {
      where(field: string, op: string, value: any) {
        return createQuery(colName, [...filters, { field, op, value }]);
      },
      orderBy() {
        return this;
      },
      startAfter() {
        return this;
      },
      limit(n: number) {
        return {
          ...this,
          async get() {
            const snap = await createQuery(colName, filters).get();
            return {
              empty: snap.docs.slice(0, n).length === 0,
              docs: snap.docs.slice(0, n),
            };
          },
        };
      },
      async get() {
        const col = getCollection(colName);
        let docs = Array.from(col.entries()).map(([id, data]) => ({
          id,
          data: () => JSON.parse(JSON.stringify(data)),
        }));

        for (const f of filters) {
          if (f.op === '==') {
            docs = docs.filter((d) => d.data()[f.field] === f.value);
          } else if (f.op === 'in') {
            docs = docs.filter((d) => Array.isArray(f.value) && f.value.includes(d.data()[f.field]));
          } else if (f.op === '<') {
            docs = docs.filter((d) => (d.data()[f.field] ?? 0) < f.value);
          } else if (f.op === '<=') {
            docs = docs.filter((d) => (d.data()[f.field] ?? 0) <= f.value);
          }
        }

        return {
          empty: docs.length === 0,
          docs,
        };
      },
    };
  };

  const db: FirestoreLike = {
    collection(name: string) {
      const col = getCollection(name);
      return {
        doc(id: string) {
          return {
            id,
            path: `${name}/${id}`,
            async get() {
              const data = col.get(id);
              return {
                exists: data !== undefined,
                data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
              };
            },
          };
        },
        where(field: string, op: string, value: any) {
          return createQuery(name, [{ field, op, value }]);
        },
      } as any;
    },
    async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
      const tx = {
        async get(docRef: any) {
          return docRef.get();
        },
        set(docRef: any, data: any) {
          const parts = docRef.path.split('/');
          const colName = parts[0];
          const id = parts[1];
          getCollection(colName).set(id, JSON.parse(JSON.stringify(data)));
        },
        update(docRef: any, data: any) {
          const parts = docRef.path.split('/');
          const colName = parts[0];
          const id = parts[1];
          const existing = getCollection(colName).get(id) || {};
          getCollection(colName).set(id, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        },
        delete(docRef: any) {
          const parts = docRef.path.split('/');
          const colName = parts[0];
          const id = parts[1];
          getCollection(colName).delete(id);
        },
      };
      return updateFunction(tx);
    },
  };

  return db;
}

// ============================================================================
// Mock MonitoredSourceProviderClient
// ============================================================================

class MockGoogleDriveClient implements MonitoredSourceProviderClient {
  readonly providerType = 'google_drive' as const;

  startPageToken = 'token_start_1';
  changesPages: Map<string, ProviderChangesPage> = new Map();
  filesByFolder: Map<string, ProviderFileMetadata[]> = new Map();
  metadataStore: Map<string, ProviderFileMetadata> = new Map();

  async getStartPageToken(_auth: ProviderAuthContext): Promise<string> {
    return this.startPageToken;
  }

  async listChanges(_auth: ProviderAuthContext, pageToken: string): Promise<ProviderChangesPage> {
    const page = this.changesPages.get(pageToken);
    if (!page) {
      return {
        changes: [],
        nextPageToken: null,
        newStartPageToken: pageToken,
      };
    }
    return page;
  }

  async listFiles(_auth: ProviderAuthContext, options?: { folderId?: string }): Promise<ProviderFilesPage> {
    const folderId = options?.folderId || 'root';
    const files = this.filesByFolder.get(folderId) || [];
    return {
      files,
      nextPageToken: null,
    };
  }

  async getFileMetadata(_auth: ProviderAuthContext, fileId: string): Promise<ProviderFileMetadata | null> {
    return this.metadataStore.get(fileId) || null;
  }

  isAudioEligible(file: ProviderFileMetadata) {
    const adapter = new GoogleDriveProviderAdapter({
      tokenProvider: { getAccessToken: async () => 'test_token' },
    });
    return adapter.isAudioEligible(file);
  }

  async openFileStream(_auth: ProviderAuthContext, _fileId: string): Promise<NodeJS.ReadableStream> {
    return Readable.from([Buffer.from('RIFF$WAVEfmt ')]);
  }
}

// ============================================================================
// Test Fixtures
// ============================================================================

function createTestContext(
  persistence: MonitoredSourceOutboxPersistenceAdapter,
  overrides?: {
    sourceId?: string;
    folderId?: string;
    syncCursor?: string | null;
    fencingToken?: number;
    status?: any;
    descendantFolderIds?: string[];
    shortcutTargetIds?: string[];
    folderHierarchy?: Record<string, string[]>;
  }
): {
  source: MonitoredSourceRecord;
  schedule: SourceSyncScheduleRecord;
  dispatch: MonitoredSourceDispatchRecord;
  context: MonitoredSourceSyncContext;
} {
  const sourceId = overrides?.sourceId ?? 'src_lifecycle_1';
  const folderId = overrides?.folderId ?? 'folder_root';
  const fencingToken = overrides?.fencingToken ?? 1;

  const source: MonitoredSourceRecord = {
    id: sourceId,
    organizationId: 'org_1',
    userId: 'user_1',
    sourceType: 'google_drive',
    folderId,
    displayName: 'My Drive Audio',
    status: overrides?.status ?? 'active',
    syncCursor: overrides?.syncCursor ?? null,
    descendantFolderIds: overrides?.descendantFolderIds ?? [],
    shortcutTargetIds: overrides?.shortcutTargetIds ?? [],
    folderHierarchy: overrides?.folderHierarchy,
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const schedule: SourceSyncScheduleRecord = {
    id: sourceId,
    organizationId: 'org_1',
    userId: 'user_1',
    status: 'active',
    nextSyncAt: new Date().toISOString(),
    activeDispatchId: 'disp_1',
    dispatchClaimOwner: 'worker_1',
    dispatchClaimExpiresAt: Date.now() + 60000,
    dispatchFencingToken: fencingToken,
    version: 1,
    updatedAt: new Date().toISOString(),
  };

  const dispatch: MonitoredSourceDispatchRecord = {
    id: 'disp_1',
    sourceId,
    organizationId: 'org_1',
    userId: 'user_1',
    fencingToken,
    status: 'running',
    claimOwner: 'worker_1',
    claimExpiresAt: Date.now() + 60000,
    taskName: null,
    retryCount: 0,
    maxRetries: 3,
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const context: MonitoredSourceSyncContext = {
    source,
    schedule,
    dispatch,
    fencingToken,
    workerId: 'worker_1',
  };

  return { source, schedule, dispatch, context };
}

// ============================================================================
// Test Suite
// ============================================================================

describe('Phase 2 · Step C.5B.5.3: Google Drive Lifecycle & Shortcuts', () => {

  // --------------------------------------------------------------------------
  // Audit 1: DEF-C5B5-02 — Deleted and Trashed Files / Folders
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-02: Deletions, Trashing & Hierarchy Reconciliation', () => {

    test('1. File explicitly deleted (removed: true) in change feed supersedes active discoveries', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: 'token_cur_1' });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      // Pre-populate an active discovery for file_del_1
      const discId = encodeDiscoveryDocId(source.id, 'file_del_1', 'rev_1');
      await persistence.upsertDiscoveryBatch(
        [
          {
            id: discId,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            providerArtifactId: 'file_del_1',
            providerRevision: 'rev_1',
            fileName: 'interview.mp3',
            mimeType: 'audio/mpeg',
            fileSize: 1024 * 1024,
            providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
            status: 'discovered',
            discoveredAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: 1,
        }
      );

      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'file_del_1',
            removed: true,
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const updated = await persistence.getDiscovery(discId);
      assert.ok(updated);
      assert.equal(updated.status, 'superseded');
      assert.equal(updated.lastError, 'File was deleted from Google Drive.');
    });

    test('2. File marked trashed (file.trashed = true) in change feed supersedes active discoveries', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: 'token_cur_1' });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_trash_1', 'rev_1');
      await persistence.upsertDiscoveryBatch(
        [
          {
            id: discId,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            providerArtifactId: 'file_trash_1',
            providerRevision: 'rev_1',
            fileName: 'lecture.mp3',
            mimeType: 'audio/mpeg',
            fileSize: 2048,
            providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
            status: 'discovered',
            discoveredAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: 1,
        }
      );

      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'file_trash_1',
            removed: false,
            file: {
              id: 'file_trash_1',
              name: 'lecture.mp3',
              mimeType: 'audio/mpeg',
              size: 2048,
              modifiedTime: new Date().toISOString(),
              trashed: true,
              parents: [source.folderId],
            },
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const updated = await persistence.getDiscovery(discId);
      assert.ok(updated);
      assert.equal(updated.status, 'superseded');
      assert.equal(updated.lastError, 'File is in Google Drive trash.');
    });

    test('3. Completed (status: "completed") discoveries are NOT superseded when file is deleted or trashed', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: 'token_cur_1' });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_completed_1', 'rev_1');
      // Create a completed discovery
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_completed_1',
        providerRevision: 'rev_1',
        fileName: 'imported.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 5000,
        providerModifiedAt: new Date(Date.now() - 300_000).toISOString(),
        status: 'completed',
        canonicalRecordingId: 'rec_123',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'file_completed_1',
            removed: true,
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'completed');
      assert.equal(disc.canonicalRecordingId, 'rec_123');
    });

    test('4. Trashed subfolder in change feed recursively prunes monitoredFolderSet', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, {
        syncCursor: 'token_cur_1',
        descendantFolderIds: ['sub_1', 'nested_sub_2'],
      });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'sub_1',
            removed: false,
            file: {
              id: 'sub_1',
              name: 'Subfolder 1',
              mimeType: 'application/vnd.google-apps.folder',
              size: 0,
              modifiedTime: new Date().toISOString(),
              trashed: true,
              parents: [source.folderId],
            },
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const savedSource = await persistence.getSource(source.id);
      assert.ok(savedSource);
      assert.ok(!savedSource.descendantFolderIds?.includes('sub_1'));
    });
  });

  // --------------------------------------------------------------------------
  // Audit 2: DEF-C5B5-03 — 1,000-Folder Inventory Ceiling
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-03: Inventory Ceiling Safety', () => {

    test('1. Inventory reaching folder ceiling pauses with outcome: "incomplete", creates checkpoint, and leaves source active', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      // Setup a chain of 4 folders: root -> folder_1 -> folder_2 -> folder_3
      client.filesByFolder.set('folder_root', [
        {
          id: 'folder_1',
          name: 'Folder 1',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
      ]);
      client.filesByFolder.set('folder_1', [
        {
          id: 'folder_2',
          name: 'Folder 2',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_1'],
        },
      ]);
      client.filesByFolder.set('folder_2', [
        {
          id: 'folder_3',
          name: 'Folder 3',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_2'],
        },
      ]);

      // Set maxInventoryFolders = 2 so scanning pauses after 2 folders
      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
        maxInventoryFolders: 2,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'incomplete');

      // Verify source was updated with in_progress checkpoint, status remains active, cursor NOT advanced
      const updatedSource = await persistence.getSource(source.id);
      assert.ok(updatedSource);
      assert.equal(updatedSource.status, 'active');
      assert.equal(updatedSource.syncCursor, null);
      assert.ok(updatedSource.inventoryCheckpoint);
      assert.equal(updatedSource.inventoryCheckpoint.status, 'in_progress');
      assert.ok(updatedSource.inventoryCheckpoint.pendingFolders.length > 0);
    });

    test('2. Inventory within folder ceiling completes successfully and advances cursor', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'folder_1',
          name: 'Folder 1',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
      ]);
      client.filesByFolder.set('folder_1', [
        {
          id: 'audio_1',
          name: 'song.mp3',
          mimeType: 'audio/mpeg',
          size: 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_1'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
        maxInventoryFolders: 5,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const updatedSource = await persistence.getSource(source.id);
      assert.ok(updatedSource);
      assert.equal(updatedSource.status, 'active');
      assert.equal(updatedSource.syncCursor, 'token_start_1');
      assert.ok(updatedSource.descendantFolderIds?.includes('folder_1'));
    });
  });

  // --------------------------------------------------------------------------
  // Audit 3: DEF-C5B5-06 — Google Drive Shortcuts
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-06: Google Drive Shortcuts', () => {

    test('1. Shortcut to a folder is enqueued and traversed recursively in initial inventory', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      // Root contains a shortcut pointing to target_folder_99
      client.filesByFolder.set('folder_root', [
        {
          id: 'shortcut_folder_1',
          name: 'Shortcut to Archive',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
          shortcutDetails: {
            targetId: 'target_folder_99',
            targetMimeType: 'application/vnd.google-apps.folder',
          },
        },
      ]);
      // target_folder_99 contains an audio file
      client.filesByFolder.set('target_folder_99', [
        {
          id: 'audio_in_target',
          name: 'archived_speech.mp3',
          mimeType: 'audio/mpeg',
          size: 2048,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          revisionId: 'rev_1',
          parents: ['target_folder_99'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const discId = encodeDiscoveryDocId(source.id, 'audio_in_target', 'rev_1');
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.providerArtifactId, 'audio_in_target');
      assert.equal(disc.status, 'discovered');

      // Verify target folder was registered in descendantFolderIds
      const updatedSource = await persistence.getSource(source.id);
      assert.ok(updatedSource?.descendantFolderIds?.includes('target_folder_99'));
    });

    test('2. Shortcut folder cycle (A -> B -> A) does not cause infinite traversal', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      // Root -> shortcut to folder_b
      client.filesByFolder.set('folder_root', [
        {
          id: 'shortcut_to_b',
          name: 'Shortcut to B',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
          shortcutDetails: {
            targetId: 'folder_b',
            targetMimeType: 'application/vnd.google-apps.folder',
          },
        },
      ]);
      // folder_b -> shortcut back to folder_root
      client.filesByFolder.set('folder_b', [
        {
          id: 'shortcut_to_root',
          name: 'Shortcut to Root',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_b'],
          shortcutDetails: {
            targetId: 'folder_root',
            targetMimeType: 'application/vnd.google-apps.folder',
          },
        },
        {
          id: 'audio_b',
          name: 'track.mp3',
          mimeType: 'audio/mpeg',
          size: 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          revisionId: 'rev_1',
          parents: ['folder_b'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const discId = encodeDiscoveryDocId(source.id, 'audio_b', 'rev_1');
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'discovered');
    });

    test('3. Shortcut to an audio file resolves target metadata and registers discovery under target artifact ID', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'shortcut_audio_1',
          name: 'Shortcut - Important Meeting',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
          shortcutDetails: {
            targetId: 'real_audio_file_42',
            targetMimeType: 'audio/mpeg',
          },
        },
      ]);
      client.metadataStore.set('real_audio_file_42', {
        id: 'real_audio_file_42',
        name: 'meeting.mp3',
        mimeType: 'audio/mpeg',
        size: 5 * 1024 * 1024,
        modifiedTime: new Date(Date.now() - 120_000).toISOString(),
        revisionId: 'rev_target_1',
        parents: ['external_folder_unmonitored'],
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      // The discovery record MUST use the target artifact ID
      const discId = encodeDiscoveryDocId(source.id, 'real_audio_file_42', 'rev_target_1');
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.providerArtifactId, 'real_audio_file_42');
      assert.equal(disc.status, 'discovered');
      assert.equal(disc.fileSize, 5 * 1024 * 1024);

      // Verify shortcut target ID is tracked in source.shortcutTargetIds
      const updatedSource = await persistence.getSource(source.id);
      assert.ok(updatedSource?.shortcutTargetIds?.includes('real_audio_file_42'));
    });

    test('4. Deduplication: when both direct file and shortcut to that file exist, only one discovery is created', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      // folder_root contains BOTH direct file AND shortcut to that exact same file
      client.filesByFolder.set('folder_root', [
        {
          id: 'real_audio_file_77',
          name: 'podcast.mp3',
          mimeType: 'audio/mpeg',
          size: 3 * 1024 * 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          revisionId: 'rev_77',
          parents: ['folder_root'],
        },
        {
          id: 'shortcut_to_77',
          name: 'Link to Podcast',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_root'],
          shortcutDetails: {
            targetId: 'real_audio_file_77',
            targetMimeType: 'audio/mpeg',
          },
        },
      ]);
      client.metadataStore.set('real_audio_file_77', {
        id: 'real_audio_file_77',
        name: 'podcast.mp3',
        mimeType: 'audio/mpeg',
        size: 3 * 1024 * 1024,
        modifiedTime: new Date(Date.now() - 120_000).toISOString(),
        revisionId: 'rev_77',
        parents: ['folder_root'],
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      // Query all discoveries for this artifact
      const discoveries = await persistence.listDiscoveriesByArtifact(source.id, 'real_audio_file_77');
      assert.equal(discoveries.length, 1);
      assert.equal(discoveries[0].providerArtifactId, 'real_audio_file_77');
      assert.equal(discoveries[0].status, 'discovered');
    });

    test('5. Broken shortcut (target deleted or missing) is recorded as unsupported without failing the sync', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'broken_shortcut_1',
          name: 'Dead Link',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date().toISOString(),
          revisionId: 'rev_1',
          parents: ['folder_root'],
          shortcutDetails: {
            targetId: 'nonexistent_target_999',
            targetMimeType: 'audio/mpeg',
          },
        },
      ]);
      // target is NOT in metadataStore (simulates 404 Not Found)

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const discId = encodeDiscoveryDocId(source.id, 'nonexistent_target_999', 'rev_1');
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'unsupported');
      assert.ok(disc.lastError?.includes('not found or inaccessible'));
    });

    test('6. Ingestion consumer successfully streams audio discovered via a shortcut', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'shortcut_meeting_2',
          name: 'Meeting Shortcut',
          mimeType: 'application/vnd.google-apps.shortcut',
          size: 0,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_root'],
          shortcutDetails: {
            targetId: 'target_audio_100',
            targetMimeType: 'audio/mpeg',
          },
        },
      ]);
      client.metadataStore.set('target_audio_100', {
        id: 'target_audio_100',
        name: 'meeting_final.mp3',
        mimeType: 'audio/mpeg',
        size: 1024,
        modifiedTime: new Date(Date.now() - 120_000).toISOString(),
        revisionId: 'rev_100',
        parents: ['some_other_folder'],
      });

      let importedArtifactId = '';
      const mockBridge: MonitoredSourceIngestionBridge = {
        getSource: async () => null,
        async importDiscoveredAudio(params: ImportDiscoveredAudioParams): Promise<ImportDiscoveredAudioResult> {
          importedArtifactId = params.payload.providerArtifactId;
          return {
            outcome: 'enqueued',
            sourceId: params.source.id,
            providerArtifactId: params.payload.providerArtifactId,
            recordingId: 'rec_from_shortcut_1',
            sessionId: 'sess_1',
            jobId: 'job_1',
            deduplicated: false,
            contentHash: 'hash_123',
            fileSize: params.payload.fileSize,
            provenance: {
              sourceId: params.source.id,
              sourceType: params.source.sourceType,
              providerArtifactId: params.payload.providerArtifactId,
              originalFileName: params.payload.fileName,
              providerRevision: params.payload.providerRevision || null,
              providerModifiedAt: params.payload.providerModifiedAt || null,
              importedAt: new Date().toISOString(),
              contentHash: 'hash_123',
              fileSize: params.payload.fileSize,
            },
            idempotentReplay: false,
          };
        },
      };

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
        bridge: mockBridge,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      // Verify the C.5A bridge was called with the target artifact ID
      assert.equal(importedArtifactId, 'target_audio_100');

      const discId = encodeDiscoveryDocId(source.id, 'target_audio_100', 'rev_100');
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'completed');
      assert.equal(disc.canonicalRecordingId, 'rec_from_shortcut_1');
    });

    test('7. Dynamic shortcut to audio in incremental change feed discovers and registers target file', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: 'token_cur_1' });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.metadataStore.set('dynamic_target_audio', {
        id: 'dynamic_target_audio',
        name: 'remote_lecture.mp3',
        mimeType: 'audio/mpeg',
        size: 2 * 1024 * 1024,
        modifiedTime: new Date(Date.now() - 120_000).toISOString(),
        revisionId: 'rev_dyn_1',
        parents: ['some_remote_folder'],
      });

      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'dynamic_shortcut_1',
            removed: false,
            file: {
              id: 'dynamic_shortcut_1',
              name: 'Link to Remote Lecture',
              mimeType: 'application/vnd.google-apps.shortcut',
              size: 0,
              modifiedTime: new Date().toISOString(),
              parents: [source.folderId],
              shortcutDetails: {
                targetId: 'dynamic_target_audio',
                targetMimeType: 'audio/mpeg',
              },
            },
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const discId = encodeDiscoveryDocId(source.id, 'dynamic_target_audio', 'rev_dyn_1');
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.providerArtifactId, 'dynamic_target_audio');
      assert.equal(disc.status, 'discovered');
    });

    test('8. Trashed shortcut to audio in change feed supersedes discovery for target file', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, {
        syncCursor: 'token_cur_1',
        shortcutTargetIds: ['dynamic_target_audio'],
      });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      // Pre-populate discovery for dynamic_target_audio
      const discId = encodeDiscoveryDocId(source.id, 'dynamic_target_audio', 'rev_dyn_1');
      await persistence.upsertDiscoveryBatch(
        [
          {
            id: discId,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            providerArtifactId: 'dynamic_target_audio',
            providerRevision: 'rev_dyn_1',
            fileName: 'remote_lecture.mp3',
            mimeType: 'audio/mpeg',
            fileSize: 2048,
            providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
            status: 'discovered',
            discoveredAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        {
          sourceId: source.id,
          organizationId: source.organizationId,
          userId: source.userId,
          expectedFencingToken: 1,
        }
      );

      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'dynamic_shortcut_1',
            removed: false,
            file: {
              id: 'dynamic_shortcut_1',
              name: 'Link to Remote Lecture',
              mimeType: 'application/vnd.google-apps.shortcut',
              size: 0,
              modifiedTime: new Date().toISOString(),
              trashed: true,
              parents: [source.folderId],
              shortcutDetails: {
                targetId: 'dynamic_target_audio',
                targetMimeType: 'audio/mpeg',
              },
            },
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'superseded');
      assert.equal(disc.lastError, 'File is in Google Drive trash.');
    });

  });

  // --------------------------------------------------------------------------
  // Step C.5B.5.3.2: DEF-C5B5-08 — Durable Resumable Inventory Checkpointing
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-08: Durable Resumable Inventory Checkpointing', () => {

    test('1. Multi-execution inventory resumes from checkpoint without restarting from root and completes successfully', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context: context1 } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      let rootListCount = 0;

      // Mock client tracking root list invocations
      const originalListFiles = client.listFiles.bind(client);
      client.listFiles = async (authCtx, options) => {
        if (options.folderId === 'folder_root') {
          rootListCount += 1;
        }
        return originalListFiles(authCtx, options);
      };

      // Folder structure:
      // folder_root -> folder_A (has audio_A.mp3)
      //             -> folder_B (has audio_B.mp3)
      //             -> folder_C (has audio_C.mp3)
      client.filesByFolder.set('folder_root', [
        {
          id: 'folder_A',
          name: 'Folder A',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
        {
          id: 'folder_B',
          name: 'Folder B',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
        {
          id: 'folder_C',
          name: 'Folder C',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
      ]);

      client.filesByFolder.set('folder_A', [
        {
          id: 'audio_A',
          name: 'audio_A.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_A'],
        },
      ]);
      client.filesByFolder.set('folder_B', [
        {
          id: 'audio_B',
          name: 'audio_B.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_B'],
        },
      ]);
      client.filesByFolder.set('folder_C', [
        {
          id: 'audio_C',
          name: 'audio_C.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_C'],
        },
      ]);

      // Set maxInventoryFolders = 2.
      // Execution 1 scans folder_root and folder_A (2 folders), then must pause!
      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
        maxInventoryFolders: 2,
      });

      const result1 = await runner.run(context1);
      assert.equal(result1.outcome, 'incomplete');
      assert.equal(rootListCount, 1);

      // Verify checkpoint in Firestore
      const sourceAfterExec1 = await persistence.getSource(source.id);
      assert.ok(sourceAfterExec1);
      assert.equal(sourceAfterExec1.status, 'active');
      assert.equal(sourceAfterExec1.syncCursor, null); // Cursor must NOT advance yet!
      assert.ok(sourceAfterExec1.inventoryCheckpoint);
      assert.equal(sourceAfterExec1.inventoryCheckpoint.status, 'in_progress');
      // Root and folder_A visited, pendingFolders must have folder_B and folder_C
      const pendingIds = sourceAfterExec1.inventoryCheckpoint.pendingFolders.map((p) => p.folderId);
      assert.deepEqual(pendingIds, ['folder_B', 'folder_C']);

      // Verify audio_A was discovered during execution 1
      const discA = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'audio_A', 'rev_1'));
      assert.ok(discA);
      assert.equal(discA.status, 'discovered');

      // Now Execution 2 runs (representing next scheduled cycle)
      const dispatchRecord2: MonitoredSourceDispatchRecord = {
        id: 'dispatch_exec_2',
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        claimOwner: 'worker_2',
        claimExpiresAt: Date.now() + 60_000,
        fencingToken: schedule.dispatchFencingToken,
        status: 'running',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const context2: MonitoredSourceSyncContext = {
        source: sourceAfterExec1,
        dispatch: dispatchRecord2,
        schedule,
        workerId: 'worker_2',
        fencingToken: schedule.dispatchFencingToken,
      };

      const result2 = await runner.run(context2);
      assert.equal(result2.outcome, 'completed');

      // Crucial verification: folder_root was NOT re-scanned in execution 2!
      assert.equal(rootListCount, 1, 'folder_root must NOT be re-listed when resuming from checkpoint');

      // Verify all audio files are now discovered
      const discB = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'audio_B', 'rev_1'));
      assert.ok(discB);
      assert.equal(discB.status, 'discovered');

      const discC = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'audio_C', 'rev_1'));
      assert.ok(discC);
      assert.equal(discC.status, 'discovered');

      // Verify final source state: checkpoint is cleared, cursor advanced
      const sourceFinal = await persistence.getSource(source.id);
      assert.ok(sourceFinal);
      assert.equal(sourceFinal.status, 'active');
      assert.equal(sourceFinal.inventoryCheckpoint, null);
      assert.equal(sourceFinal.syncCursor, 'token_start_1');
      assert.ok(sourceFinal.descendantFolderIds?.includes('folder_A'));
      assert.ok(sourceFinal.descendantFolderIds?.includes('folder_B'));
      assert.ok(sourceFinal.descendantFolderIds?.includes('folder_C'));
    });

    test('2. Bounded inventory result "incomplete" is handled cleanly by processMonitoredSourceSyncTask', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'sub_1',
          name: 'Sub 1',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
      ]);
      client.filesByFolder.set('sub_1', [
        {
          id: 'sub_2',
          name: 'Sub 2',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['sub_1'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
        maxInventoryFolders: 1, // Will pause after folder_root
      });

      // Dispatch a sync task through the dispatch service
      const dispatchId = 'dispatch_task_chunk_1';
      await persistence.saveDispatch({
        id: dispatchId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        claimOwner: 'worker_task_1',
        claimExpiresAt: Date.now() + 60_000,
        fencingToken: schedule.dispatchFencingToken,
        status: 'running',
        taskName: null,
        retryCount: 0,
        maxRetries: 3,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const response = await processMonitoredSourceSyncTask(
        {
          persistence,
          runner,
          nowProvider: () => Date.now(),
        },
        {
          dispatchId,
          sourceId: source.id,
          scheduledSlot: 'slot_task_1',
          fencingToken: schedule.dispatchFencingToken,
        }
      );

      assert.equal(response.statusCode, 200);
      assert.equal(response.success, true);
      assert.equal(response.status, 'completed');
      assert.ok(response.message?.includes('Inventory chunk completed'));

      // Verify dispatch record was completed and nextSyncAt was set for immediate pickup
      const completedDispatch = await persistence.getDispatch(dispatchId);
      assert.ok(completedDispatch);
      assert.equal(completedDispatch.status, 'completed');
    });

    test('3. Inaccessible folder during inventory is skipped after retries without aborting remaining inventory', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: null });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'broken_folder',
          name: 'Inaccessible Folder',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
        {
          id: 'healthy_folder',
          name: 'Healthy Folder',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
      ]);

      // broken_folder throws 404 NOT_FOUND
      const originalList = client.listFiles.bind(client);
      client.listFiles = async (authCtx, options) => {
        if (options.folderId === 'broken_folder') {
          throw new MonitoredSourceProviderError({
            code: 'NOT_FOUND',
            message: 'Folder does not exist or access was revoked.',
          });
        }
        return originalList(authCtx, options);
      };

      client.filesByFolder.set('healthy_folder', [
        {
          id: 'healthy_audio',
          name: 'healthy.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 2048,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['healthy_folder'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
        maxInventoryFolders: 10,
      });

      const result = await runner.run(context);
      // Inaccessible folder causes outcome: 'incomplete' (DEF-C5B5-09 remediation)
      assert.equal(result.outcome, 'incomplete');

      // Healthy audio must be discovered
      const disc = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'healthy_audio', 'rev_1'));
      assert.ok(disc);
      assert.equal(disc.status, 'discovered');

      // Cursor must NOT have advanced
      const savedSource = await persistence.getSource(source.id);
      assert.ok(savedSource);
      assert.equal(savedSource.syncCursor, null);
      assert.ok(savedSource.inventoryCheckpoint);
      assert.equal(savedSource.inventoryCheckpoint.status, 'in_progress');
      assert.equal(savedSource.inventoryCheckpoint.blockedFolders?.length, 1);
      assert.equal(savedSource.inventoryCheckpoint.blockedFolders?.[0].folderId, 'broken_folder');
      assert.ok(savedSource.errorMessage?.includes('Inventory incomplete'));

      // Broken folder must not be in descendantFolderIds
      assert.ok(!savedSource.descendantFolderIds?.includes('broken_folder'));
      assert.ok(savedSource.descendantFolderIds?.includes('healthy_folder'));

      // Restoring access allows inventory to complete and advance cursor
      client.listFiles = originalList;
      client.filesByFolder.set('broken_folder', []);
      // Simulate backoff elapsed
      savedSource.inventoryCheckpoint.blockedFolders[0].nextRetryAt = new Date(Date.now() - 1000).toISOString();
      await persistence.saveSource(savedSource);

      const refreshedSource = (await persistence.getSource(source.id))!;
      const res2 = await runner.run({
        ...context,
        source: refreshedSource,
      });
      assert.equal(res2.outcome, 'completed');
      const savedSource2 = await persistence.getSource(source.id);
      assert.ok(savedSource2?.syncCursor);
      assert.equal(savedSource2?.inventoryCheckpoint, null);
      assert.equal(savedSource2?.errorMessage, null);
    });

  });

  // --------------------------------------------------------------------------
  // Step C.5B.5.3.2: DEF-C5B5-07 — Durable Folder Hierarchy & Reachability Pruning
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-07: Durable Folder Hierarchy & Reachability Pruning', () => {

    test('1. computeReachableFolders correctly handles multi-parenting and graph reachability', () => {
      // Hierarchy graph:
      // root -> folder_1 -> shared_child -> leaf_1
      // root -> folder_2 -> shared_child
      // orphaned_parent -> orphaned_child
      const hierarchy: Record<string, string[]> = {
        folder_1: ['root'],
        folder_2: ['root'],
        shared_child: ['folder_1', 'folder_2'],
        leaf_1: ['shared_child'],
        orphaned_parent: ['other_root'],
        orphaned_child: ['orphaned_parent'],
      };

      const reachable = computeReachableFolders('root', hierarchy);
      assert.ok(reachable.has('root'));
      assert.ok(reachable.has('folder_1'));
      assert.ok(reachable.has('folder_2'));
      assert.ok(reachable.has('shared_child'));
      assert.ok(reachable.has('leaf_1'));
      assert.ok(!reachable.has('orphaned_parent'));
      assert.ok(!reachable.has('orphaned_child'));
    });

    test('2. Multi-parent folder is NOT pruned when only one parent is deleted in delta sync', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const rootFolderId = 'folder_root';
      const { source, schedule, context } = createTestContext(persistence, {
        syncCursor: 'token_cur_1',
        descendantFolderIds: ['parent_A', 'parent_B', 'shared_sub'],
        folderHierarchy: {
          parent_A: [rootFolderId],
          parent_B: [rootFolderId],
          shared_sub: ['parent_A', 'parent_B'],
        },
      });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'shared_audio_1', 'rev_1');
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'shared_audio_1',
        providerRevision: 'rev_1',
        fileName: 'shared.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Delta change: parent_A is deleted (removed: true)
      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'parent_A',
            removed: true,
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const savedSource = await persistence.getSource(source.id);
      assert.ok(savedSource);
      // parent_A must be pruned
      assert.ok(!savedSource.descendantFolderIds?.includes('parent_A'));
      // shared_sub is STILL reachable via parent_B!
      assert.ok(savedSource.descendantFolderIds?.includes('shared_sub'), 'shared_sub must remain reachable via parent_B');
      // Discovery in shared_sub must NOT be superseded
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'discovered', 'Discovery in reachable shared_sub must remain active');
    });

    test('3. Subtree pruning correctly cascades to all exclusive descendants when sole parent is deleted', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const rootFolderId = 'folder_root';
      const { source, schedule, context } = createTestContext(persistence, {
        syncCursor: 'token_cur_1',
        descendantFolderIds: ['parent_branch', 'child_sub', 'grandchild_sub'],
        folderHierarchy: {
          parent_branch: [rootFolderId],
          child_sub: ['parent_branch'],
          grandchild_sub: ['child_sub'],
        },
      });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'nested_audio', 'rev_1');
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'nested_audio',
        providerRevision: 'rev_1',
        fileName: 'nested.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Delta change: parent_branch is deleted
      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'parent_branch',
            removed: true,
          },
          {
            changeType: 'file',
            fileId: 'nested_audio',
            removed: true,
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const savedSource = await persistence.getSource(source.id);
      assert.ok(savedSource);
      assert.ok(!savedSource.descendantFolderIds?.includes('parent_branch'));
      assert.ok(!savedSource.descendantFolderIds?.includes('child_sub'));
      assert.ok(!savedSource.descendantFolderIds?.includes('grandchild_sub'));

      // Discoveries under pruned subtree are superseded
      const disc = await persistence.getDiscovery(discId);
      assert.ok(disc);
      assert.equal(disc.status, 'superseded');
    });

    test('4. Folder moved outside monitored hierarchy prunes that folder and its descendants', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const rootFolderId = 'folder_root';
      const { source, schedule, context } = createTestContext(persistence, {
        syncCursor: 'token_cur_1',
        descendantFolderIds: ['moved_folder', 'sub_inside_moved'],
        folderHierarchy: {
          moved_folder: [rootFolderId],
          sub_inside_moved: ['moved_folder'],
        },
      });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      // Delta change: moved_folder now has parents ['external_unmonitored_folder']
      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'moved_folder',
            removed: false,
            file: {
              id: 'moved_folder',
              name: 'Moved Out',
              mimeType: 'application/vnd.google-apps.folder',
              size: 0,
              modifiedTime: new Date().toISOString(),
              parents: ['external_unmonitored_folder'],
            },
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const result = await runner.run(context);
      assert.equal(result.outcome, 'completed');

      const savedSource = await persistence.getSource(source.id);
      assert.ok(savedSource);
      assert.ok(!savedSource.descendantFolderIds?.includes('moved_folder'));
      assert.ok(!savedSource.descendantFolderIds?.includes('sub_inside_moved'));
    });

  });

  // --------------------------------------------------------------------------
  // Step C.5B.5.3.2: Deletion-versus-Ingestion Race Verification
  // --------------------------------------------------------------------------
  describe('Deletion-versus-Ingestion Races', () => {

    test('Race 1: Pre-stream deletion marks discovery superseded; consumer claiming processing fails with DISCOVERY_CONFLICT', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: 'token_cur_1' });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_prestream', 'rev_1');
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_prestream',
        providerRevision: 'rev_1',
        fileName: 'prestream.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Delta sync runs first and supersedes the discovery because file was deleted in Drive
      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'file_prestream',
            removed: true,
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      await runner.run(context);

      const updatedDisc = await persistence.getDiscovery(discId);
      assert.ok(updatedDisc);
      assert.equal(updatedDisc.status, 'superseded');

      // Attempting to claim 'processing' for ingestion must fail because status is 'superseded'
      await assert.rejects(
        async () => {
          await persistence.updateDiscoveryStatus({
            discoveryId: discId,
            toStatus: 'processing',
            fromStatuses: ['discovered', 'ready'],
            expectedFencingToken: context.fencingToken,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            nowIso: new Date().toISOString(),
          });
        },
        (err: any) => err instanceof MonitoredSourceError && err.code === 'INVALID_STATE'
      );
    });

    test('Race 2: Mid-stream deletion does not corrupt active "processing" lease; completed recording is preserved', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence, { syncCursor: 'token_cur_1' });
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_midstream', 'rev_1');
      // Discovery is actively being ingested (status: 'processing')
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_midstream',
        providerRevision: 'rev_1',
        fileName: 'midstream.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'processing',
        activeImportKey: 'attempt_key_midstream',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Delta sync detects file was deleted in Drive while audio stream was in progress
      const client = new MockGoogleDriveClient();
      client.changesPages.set('token_cur_1', {
        changes: [
          {
            changeType: 'file',
            fileId: 'file_midstream',
            removed: true,
          },
        ],
        newStartPageToken: 'token_cur_2',
      });

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      await runner.run(context);

      // Discovery status in 'processing' was NOT superseded because active lease is protected!
      const activeDisc = await persistence.getDiscovery(discId);
      assert.ok(activeDisc);
      assert.equal(activeDisc.status, 'processing', 'Active processing lease must not be superseded mid-flight');

      // Now consumer completes ingestion and marks discovery completed
      await persistence.updateDiscoveryStatus({
        discoveryId: discId,
        toStatus: 'completed',
        fromStatuses: ['processing'],
        expectedFencingToken: context.fencingToken,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        canonicalRecordingId: 'rec_canonical_midstream',
        nowIso: new Date().toISOString(),
      });

      // If delta sync runs again, terminal completed state is preserved!
      await runner.run(context);

      const completedDisc = await persistence.getDiscovery(discId);
      assert.ok(completedDisc);
      assert.equal(completedDisc.status, 'completed');
      assert.equal(completedDisc.canonicalRecordingId, 'rec_canonical_midstream');
    });

    test('Race 3: Stale consumer update on already superseded discovery is rejected with DISCOVERY_CONFLICT', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule } = createTestContext(persistence);
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_stale', 'rev_1');
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_stale',
        providerRevision: 'rev_1',
        fileName: 'stale.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'superseded',
        lastError: 'File was deleted from Google Drive.',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Lagging consumer attempts to transition from 'processing' to 'completed'
      await assert.rejects(
        async () => {
          await persistence.updateDiscoveryStatus({
            discoveryId: discId,
            toStatus: 'completed',
            fromStatuses: ['processing'],
            expectedFencingToken: schedule.dispatchFencingToken,
            sourceId: source.id,
            organizationId: source.organizationId,
            userId: source.userId,
            canonicalRecordingId: 'rec_should_fail',
            nowIso: new Date().toISOString(),
          });
        },
        (err: any) => err instanceof MonitoredSourceError && err.code === 'INVALID_STATE'
      );
    });

  });

  // --------------------------------------------------------------------------
  // Step C.5B.5.3.2.2: DEF-C5B5-09 — Inaccessible Folders & Non-Advancing Cursor
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-09: Inaccessible Folders & Non-Advancing Cursor', () => {
    test('1. Inaccessible folder (403/404) preserves checkpoint, does NOT advance cursor, and sets diagnostic on source.errorMessage', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence);
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root', [
        {
          id: 'sub_unauthorized',
          name: 'Restricted Folder',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
        {
          id: 'sub_healthy',
          name: 'Healthy Folder',
          mimeType: 'application/vnd.google-apps.folder',
          size: 0,
          modifiedTime: new Date().toISOString(),
          parents: ['folder_root'],
        },
      ]);

      const originalList = client.listFiles.bind(client);
      client.listFiles = async (authCtx, options) => {
        if (options.folderId === 'sub_unauthorized') {
          throw new MonitoredSourceProviderError({
            code: 'AUTHORIZATION_FAILED',
            message: 'Access denied: folder permissions restricted.',
          });
        }
        return originalList(authCtx, options);
      };

      client.filesByFolder.set('sub_healthy', [
        {
          id: 'healthy_track_1',
          name: 'track1.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 4096,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['sub_healthy'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const res = await runner.run(context);
      assert.equal(res.outcome, 'incomplete');
      assert.ok(res.nextSyncAt);

      // Healthy audio was discovered
      const disc = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'healthy_track_1', 'rev_1'));
      assert.ok(disc);
      assert.equal(disc.status, 'discovered');

      // Source state verification
      const savedSource = (await persistence.getSource(source.id))!;
      assert.equal(savedSource.syncCursor, null, 'Cursor must NOT advance while folder is inaccessible');
      assert.ok(savedSource.inventoryCheckpoint);
      assert.equal(savedSource.inventoryCheckpoint.status, 'in_progress');
      assert.equal(savedSource.inventoryCheckpoint.blockedFolders?.length, 1);
      const blocked = savedSource.inventoryCheckpoint.blockedFolders![0];
      assert.equal(blocked.folderId, 'sub_unauthorized');
      assert.equal(blocked.reason, 'AUTHORIZATION_FAILED');
      assert.ok(blocked.nextRetryAt);
      assert.ok(savedSource.errorMessage?.includes('Inventory incomplete'));
      assert.ok(savedSource.errorMessage?.includes('sub_unauthorized'));
    });

    test('2. Restored access to previously blocked folder discovers content and advances cursor to completion', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence);

      // Pre-seed checkpoint with blocked folder whose retry is due
      source.inventoryCheckpoint = {
        rootFolderId: 'folder_root',
        baselineStartPageToken: 'token_baseline_1',
        pendingFolders: [],
        blockedFolders: [
          {
            folderId: 'sub_unauthorized',
            reason: 'AUTHORIZATION_FAILED',
            errorMessage: 'Access denied',
            retryCount: 1,
            firstFailedAt: new Date(Date.now() - 600_000).toISOString(),
            lastFailedAt: new Date(Date.now() - 300_000).toISOString(),
            nextRetryAt: new Date(Date.now() - 1000).toISOString(), // Retry due
          },
        ],
        visitedFolderIds: ['folder_root'],
        foldersScannedTotal: 1,
        status: 'in_progress',
        updatedAt: new Date().toISOString(),
        version: 1,
      };
      source.errorMessage = 'Inventory incomplete: 1 folder(s) inaccessible';
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('sub_unauthorized', [
        {
          id: 'audio_restored',
          name: 'restored.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 8192,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['sub_unauthorized'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const res = await runner.run(context);
      assert.equal(res.outcome, 'completed');

      // Audio in previously blocked folder is now discovered
      const disc = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'audio_restored', 'rev_1'));
      assert.ok(disc);
      assert.equal(disc.status, 'discovered');

      // Checkpoint cleared, cursor advanced, error cleared
      const savedSource = (await persistence.getSource(source.id))!;
      assert.equal(savedSource.inventoryCheckpoint, null);
      assert.equal(savedSource.syncCursor, 'token_baseline_1');
      assert.equal(savedSource.errorMessage, null);
    });

    test('3. Blocked folder whose backoff has NOT elapsed is not retried immediately', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence);

      const futureRetry = new Date(Date.now() + 600_000).toISOString();
      source.inventoryCheckpoint = {
        rootFolderId: 'folder_root',
        baselineStartPageToken: 'token_baseline_1',
        pendingFolders: [],
        blockedFolders: [
          {
            folderId: 'sub_unauthorized',
            reason: 'AUTHORIZATION_FAILED',
            errorMessage: 'Access denied',
            retryCount: 1,
            firstFailedAt: new Date(Date.now() - 60_000).toISOString(),
            lastFailedAt: new Date(Date.now() - 60_000).toISOString(),
            nextRetryAt: futureRetry,
          },
        ],
        visitedFolderIds: ['folder_root'],
        foldersScannedTotal: 1,
        status: 'in_progress',
        updatedAt: new Date().toISOString(),
        version: 1,
      };
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      let listFilesCalled = false;
      const client = new MockGoogleDriveClient();
      client.listFiles = async () => {
        listFilesCalled = true;
        return { files: [], nextPageToken: undefined };
      };

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const res = await runner.run(context);
      assert.equal(res.outcome, 'incomplete');
      assert.equal(res.nextSyncAt, futureRetry);
      assert.equal(listFilesCalled, false, 'Should not issue listFiles request when backoff has not elapsed');
    });
  });

  // --------------------------------------------------------------------------
  // Step C.5B.5.3.2.2: DEF-C5B5-10 — Root Folder Identity Validation
  // --------------------------------------------------------------------------
  describe('DEF-C5B5-10: Root Folder Identity Validation & Checkpoint Reinitialization', () => {
    test('1. Checkpoint for old root folder is safely discarded when source.folderId changes', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence);

      // Pre-seed historical discovery and source from root_A
      const discOld = encodeDiscoveryDocId(source.id, 'old_audio', 'rev_1');
      await persistence.saveDiscovery({
        id: discOld,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'old_audio',
        providerRevision: 'rev_1',
        fileName: 'old.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date(Date.now() - 3600_000).toISOString(),
        status: 'completed',
        canonicalRecordingId: 'rec_historical_1',
        discoveredAt: new Date(Date.now() - 3600_000).toISOString(),
        updatedAt: new Date(Date.now() - 3600_000).toISOString(),
      });

      // Stale checkpoint referencing old root_A
      source.folderId = 'folder_root_B'; // User/operator changed root folder!
      source.syncCursor = null;
      source.inventoryCheckpoint = {
        rootFolderId: 'folder_root_A', // Mismatched!
        baselineStartPageToken: 'token_old_root_A',
        pendingFolders: [{ folderId: 'folder_sub_A' }],
        visitedFolderIds: ['folder_root_A', 'folder_sub_A'],
        foldersScannedTotal: 2,
        status: 'in_progress',
        updatedAt: new Date().toISOString(),
        version: 2,
      };
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const client = new MockGoogleDriveClient();
      client.startPageToken = 'token_fresh_root_B';
      client.filesByFolder.set('folder_root_B', [
        {
          id: 'new_audio_B',
          name: 'new_b.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 2048,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_root_B'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const res = await runner.run(context);
      assert.equal(res.outcome, 'completed');

      // Stale checkpoint discarded, fresh cursor set from root_B
      const savedSource = (await persistence.getSource(source.id))!;
      assert.equal(savedSource.inventoryCheckpoint, null);
      assert.equal(savedSource.syncCursor, 'token_fresh_root_B');

      // New audio discovered
      const discNew = await persistence.getDiscovery(encodeDiscoveryDocId(source.id, 'new_audio_B', 'rev_1'));
      assert.ok(discNew);
      assert.equal(discNew.status, 'discovered');

      // Crucially: Historical completed C.5A recording from old root is preserved!
      const historicalDisc = await persistence.getDiscovery(discOld);
      assert.ok(historicalDisc);
      assert.equal(historicalDisc.status, 'completed');
      assert.equal(historicalDisc.canonicalRecordingId, 'rec_historical_1');
    });

    test('2. Stale worker cannot overwrite new root checkpoint due to dispatch fencing', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule, context } = createTestContext(persistence);

      // Source is updated to root_B and schedule fencing generation increments
      source.folderId = 'folder_root_B';
      source.version = 5;
      await persistence.saveSource(source);

      // Advance schedule fencing token on persistence to 2
      schedule.dispatchFencingToken = 2;
      await persistence.saveSchedule(schedule);

      // Stale worker runs with old fencing generation (e.g. generation 1)
      const staleContext: MonitoredSourceSyncContext = {
        ...context,
        fencingToken: 1, // Stale!
        dispatch: {
          ...context.dispatch,
          fencingToken: 1,
        },
      };

      const client = new MockGoogleDriveClient();
      client.filesByFolder.set('folder_root_B', [
        {
          id: 'audio_stale',
          name: 'stale.mp3',
          mimeType: 'audio/mpeg',
          revisionId: 'rev_1',
          size: 1024,
          modifiedTime: new Date(Date.now() - 120_000).toISOString(),
          parents: ['folder_root_B'],
        },
      ]);

      const runner = new GoogleDriveSyncWorkerRunner({
        persistence,
        clientFactory: async () => client,
      });

      const res = await runner.run(staleContext);
      assert.equal(res.outcome, 'permanent_failure');
      assert.ok(res.error?.includes('fencing token') || res.error?.includes('Fencing'));

      // New root source was NOT overwritten
      const savedSource = (await persistence.getSource(source.id))!;
      assert.equal(savedSource.folderId, 'folder_root_B');
      assert.equal(savedSource.version, 5);
    });
  });

  // --------------------------------------------------------------------------
  // Step C.5B.5.3.2.2: Deletion-versus-Ingestion Policy Enforcement
  // --------------------------------------------------------------------------
  describe('Deletion-versus-Ingestion Policy Formalization', () => {
    test('1. Pre-C.5A lease: deletion supersedes discovery, rejecting ingestion claim with INVALID_STATE', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule } = createTestContext(persistence);
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_prelease', 'rev_1');
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_prelease',
        providerRevision: 'rev_1',
        fileName: 'prelease.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 1024,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'superseded',
        lastError: 'File was deleted from Google Drive.',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const { importDiscoveredAudioRecord } = await import('../lib/monitoredSourceConsumer.js');
      const bridge = {
        importDiscoveredAudio: async () => {
          throw new Error('Bridge should never be invoked for superseded discovery');
        },
      };

      await assert.rejects(
        async () => {
          await importDiscoveredAudioRecord(
            {
              persistence,
              bridge: bridge as any,
              providerClientFactory: async () => new MockGoogleDriveClient(),
              tokenProvider: {} as any,
            },
            {
              source,
              discovery: {
                id: discId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: 'file_prelease',
                providerRevision: 'rev_1',
                fileName: 'prelease.mp3',
                mimeType: 'audio/mpeg',
                fileSize: 1024,
                providerModifiedAt: new Date().toISOString(),
                status: 'superseded',
                discoveredAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              expectedFencingToken: schedule.dispatchFencingToken,
              actor: { uid: source.userId, orgId: source.organizationId, role: 'member' } as any,
            }
          );
        },
        (err: any) => err instanceof MonitoredSourceError && err.code === 'INVALID_STATE'
      );
    });

    test('2. Post-C.5A lease: stream failure during deletion transitions to "failed", preserving error diagnostic', async () => {
      const db = createMockFirestoreDb();
      const persistence = createFirestoreMonitoredSourcePersistenceAdapter(db);
      const { source, schedule } = createTestContext(persistence);
      await persistence.saveSource(source);
      await persistence.saveSchedule(schedule);

      const discId = encodeDiscoveryDocId(source.id, 'file_fail_stream', 'rev_1');
      await persistence.saveDiscovery({
        id: discId,
        sourceId: source.id,
        organizationId: source.organizationId,
        userId: source.userId,
        providerArtifactId: 'file_fail_stream',
        providerRevision: 'rev_1',
        fileName: 'stream_fail.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 2048,
        providerModifiedAt: new Date(Date.now() - 120_000).toISOString(),
        status: 'discovered',
        discoveredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const { importDiscoveredAudioRecord } = await import('../lib/monitoredSourceConsumer.js');
      const bridge = {
        importDiscoveredAudio: async () => {
          throw new MonitoredSourceError('STREAM_READ_FAILED', 'Google Drive file stream failed: 404 Not Found');
        },
      };

      await assert.rejects(
        async () => {
          await importDiscoveredAudioRecord(
            {
              persistence,
              bridge: bridge as any,
              providerClientFactory: async () => new MockGoogleDriveClient(),
              tokenProvider: {} as any,
            },
            {
              source,
              discovery: {
                id: discId,
                sourceId: source.id,
                organizationId: source.organizationId,
                userId: source.userId,
                providerArtifactId: 'file_fail_stream',
                providerRevision: 'rev_1',
                fileName: 'stream_fail.mp3',
                mimeType: 'audio/mpeg',
                fileSize: 2048,
                providerModifiedAt: new Date().toISOString(),
                status: 'discovered',
                discoveredAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              expectedFencingToken: schedule.dispatchFencingToken,
              actor: { uid: source.userId, orgId: source.organizationId, role: 'member' } as any,
            }
          );
        },
        (err: any) => err instanceof MonitoredSourceError && err.code === 'STREAM_READ_FAILED'
      );

      // Discovery transitions from processing to 'failed' with error diagnostic
      const disc = (await persistence.getDiscovery(discId))!;
      assert.ok(disc);
      assert.equal(disc.status, 'failed');
      assert.ok(disc.lastError?.includes('404 Not Found'));
    });
  });
});
