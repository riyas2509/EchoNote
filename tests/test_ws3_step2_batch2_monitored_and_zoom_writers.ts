/**
 * WS3 Step 2, Batch 2: Monitored-Source Streaming & Zoom Import Active-Writer Integration Tests
 *
 * Verifies:
 * - Monitored-source streaming writer registration (`writing_in_flight`) before `createWriteStream()`
 * - Zoom import writer registration (`writing_in_flight`) before GCS `.save()`
 * - Shared purge-guard fence enforcement, lifecycle/path/owner mismatch fail-closed behavior
 * - Safe generation-matched partial-object cleanup on monitored-source stream errors
 * - `completed` vs `completed_unlinked` vs unresolved (`writing_in_flight`) transitions
 * - `sealPurgeManifest()` blocking on unresolved writers from both pipelines
 * - Cross-pipeline freeze-vs-registration race orderings, malformed writers, and failed TXs
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import {
  beginMonitoredSourceStreamingWriter,
  finalizeResumableUpload,
  initiateResumableUpload,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService.js';
import {
  createGcsServerAudioStorageAdapter,
  type GcsBucketLike,
  type GcsFileLike,
} from '../lib/monitoredSourceStorageAdapter.js';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from '../lib/recordingLifecycleService.js';
import {
  advanceRollingPageSetHash,
  computeInitialRollingPageSetHash,
  computeManifestPageChecksum,
  DEFAULT_REQUIRED_MANIFEST_CATEGORIES,
  formatManifestPageId,
  generatePurgeManifestId,
  PurgeManifestError,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  sealPurgeManifest,
  UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
} from '../lib/recordingPurgeManifestService.js';
import {
  generatePurgeExecutionId,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
} from '../lib/recordingPurgeExecutionService.js';
import { importZoomRecording } from '../lib/zoomRecordingImportService.js';
import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  DurableActiveWriterRecord,
  RecordingPurgeGuardRecord,
  UploadSessionRecord,
} from '../types.js';

// ============================================================================
// In-Memory Firestore & GCS Test Doubles
// ============================================================================

class InMemoryFirestore {
  private collections = new Map<string, Map<string, any>>();

  private getColMap(path: string): Map<string, any> {
    if (!this.collections.has(path)) {
      this.collections.set(path, new Map());
    }
    return this.collections.get(path)!;
  }

  public seed(path: string, docId: string, data: any): void {
    this.getColMap(path).set(docId, structuredClone(data));
  }

  public getDocSync(path: string, docId: string): any | undefined {
    const val = this.getColMap(path).get(docId);
    return val ? structuredClone(val) : undefined;
  }

  public listDocsSync(path: string): Array<{ id: string; data: any }> {
    const out: Array<{ id: string; data: any }> = [];
    for (const [id, data] of this.getColMap(path).entries()) {
      out.push({ id, data: structuredClone(data) });
    }
    return out;
  }

  private makeDocRef(colPath: string, id: string): any {
    const col = this.getColMap(colPath);
    return {
      id,
      path: `${colPath}/${id}`,
      get: async () => {
        const d = col.get(id);
        return {
          exists: d !== undefined,
          id,
          data: () => (d !== undefined ? structuredClone(d) : undefined),
        };
      },
      set: async (data: any, options?: { merge?: boolean }) => {
        if (options?.merge && col.has(id)) {
          col.set(id, { ...col.get(id), ...structuredClone(data) });
        } else {
          col.set(id, structuredClone(data));
        }
      },
      update: async (data: any) => {
        const existing = col.get(id) ?? {};
        col.set(id, { ...existing, ...structuredClone(data) });
      },
      delete: async () => {
        col.delete(id);
      },
      collection: (subName: string) => this.collection(`${colPath}/${id}/${subName}`),
    };
  }

  public collection(colPath: string): any {
    const col = this.getColMap(colPath);
    const buildQuery = (filters: Array<{ field: string; op: string; val: any }>, maxLimit?: number) => {
      const q: any = {
        where: (field: string, op: string, val: any) =>
          buildQuery([...filters, { field, op, val }], maxLimit),
        orderBy: () => buildQuery(filters, maxLimit),
        startAfter: () => buildQuery(filters, maxLimit),
        limit: (n: number) => buildQuery(filters, n),
        get: async () => {
          const matches: any[] = [];
          for (const [docId, docData] of col.entries()) {
            const ok = filters.every((f) => {
              const v = docData?.[f.field];
              if (f.op === '==') return v === f.val;
              if (f.op === 'in' && Array.isArray(f.val)) return f.val.includes(v);
              return true;
            });
            if (ok) {
              matches.push({
                id: docId,
                exists: true,
                ref: this.makeDocRef(colPath, docId),
                data: () => structuredClone(docData),
              });
            }
          }
          const sliced = maxLimit !== undefined ? matches.slice(0, maxLimit) : matches;
          return {
            empty: sliced.length === 0,
            size: sliced.length,
            docs: sliced,
          };
        },
      };
      return q;
    };

    return {
      doc: (id: string) => this.makeDocRef(colPath, id),
      where: (field: string, op: string, val: any) => buildQuery([{ field, op, val }]),
      orderBy: () => buildQuery([]),
      limit: (n: number) => buildQuery([], n),
      get: async () => buildQuery([]).get(),
    };
  }

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: async (refOrQuery: any) => refOrQuery.get(),
      set: (docRef: any, data: any, options?: { merge?: boolean }) => docRef.set(data, options),
      update: (docRef: any, data: any) => docRef.update(data),
      delete: (docRef: any) => docRef.delete(),
    };
    return fn(tx);
  }
}

function createUploadPersistenceFromDb(
  db: InMemoryFirestore,
  options?: { failOnSaveRecording?: boolean; failTransaction?: boolean }
): UploadPersistenceAdapter {
  return {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      if (options?.failTransaction) {
        throw new Error('SIMULATED_TX_FAILURE');
      }
      return db.runTransaction(async (fsTx) => {
        const tx: UploadTransactionContext = {
          async getSession(sessionId) {
            const snap = await fsTx.get(db.collection('uploadSessions').doc(sessionId));
            return snap.exists ? (snap.data() as UploadSessionRecord) : null;
          },
          async getSessionByIdempotencyKey(actorScopeKey, idempotencyKey) {
            const key = Buffer.from(`${actorScopeKey}:${idempotencyKey}`).toString('base64url');
            const idxSnap = await fsTx.get(db.collection('uploadIdempotencyIndex').doc(key));
            if (!idxSnap.exists) return null;
            const sid = idxSnap.data()?.sessionId;
            if (!sid) return null;
            const sessSnap = await fsTx.get(db.collection('uploadSessions').doc(sid));
            return sessSnap.exists ? (sessSnap.data() as UploadSessionRecord) : null;
          },
          async saveSession(session) {
            fsTx.set(db.collection('uploadSessions').doc(session.sessionId), session, { merge: true });
            if (session.idempotencyKey) {
              const scope = session.organizationId
                ? `org:${session.organizationId}:${session.userId}`
                : `user:${session.userId}`;
              const key = Buffer.from(`${scope}:${session.idempotencyKey}`).toString('base64url');
              fsTx.set(db.collection('uploadIdempotencyIndex').doc(key), { sessionId: session.sessionId });
            }
          },
          async getDedupRecord(scopeKey) {
            const key = Buffer.from(scopeKey).toString('base64url');
            const snap = await fsTx.get(db.collection('contentDedupIndex').doc(key));
            return snap.exists ? (snap.data() as ContentDedupIndexRecord) : null;
          },
          async createDedupRecordIfAbsent(record) {
            const key = Buffer.from(record.scopeKey).toString('base64url');
            const ref = db.collection('contentDedupIndex').doc(key);
            const snap = await fsTx.get(ref);
            if (snap.exists) return { created: false };
            fsTx.set(ref, record);
            return { created: true };
          },
          async getRecording(recordingId) {
            const snap = await fsTx.get(db.collection('recordings').doc(recordingId));
            return snap.exists ? (snap.data() as AudioToTextRecord) : null;
          },
          async saveRecording(recording) {
            if (options?.failOnSaveRecording) {
              throw new Error('SIMULATED_METADATA_PUBLICATION_FAILURE');
            }
            fsTx.set(db.collection('recordings').doc(recording.id), recording, { merge: true });
          },
          async getPurgeGuard(recordingId) {
            const snap = await fsTx.get(db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId));
            return snap.exists ? (snap.data() as RecordingPurgeGuardRecord) : null;
          },
          async getActiveWriter(recordingId, writerId) {
            const snap = await fsTx.get(
              db
                .collection(RECORDING_PURGE_GUARDS_COLLECTION)
                .doc(recordingId)
                .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
                .doc(writerId)
            );
            return snap.exists ? (snap.data() as DurableActiveWriterRecord) : null;
          },
          async saveActiveWriter(writer) {
            fsTx.set(
              db
                .collection(RECORDING_PURGE_GUARDS_COLLECTION)
                .doc(writer.recordingId)
                .collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
                .doc(writer.writerId),
              writer
            );
          },
        };
        return fn(tx);
      });
    },
  };
}

function createSpyGcsBucket(opts?: {
  onBeforeCreateWriteStream?: (path: string) => void;
  failStream?: boolean;
}) {
  const objects = new Map<string, { data: Buffer; metadata: any; generation: string }>();
  let genCounter = 10;
  let createWriteStreamCalls = 0;
  let deleteCalls: Array<{ path: string; options?: any }> = [];

  const bucket: GcsBucketLike = {
    name: 'echonote-test-bucket',
    file(storagePath: string): GcsFileLike {
      return {
        name: storagePath,
        async getMetadata() {
          const obj = objects.get(storagePath);
          if (!obj) {
            const err: any = new Error('No such object');
            err.code = 404;
            throw err;
          }
          return [
            {
              name: storagePath,
              size: obj.data.length,
              contentType: obj.metadata?.contentType ?? 'audio/webm',
              generation: obj.generation,
              metadata: obj.metadata?.metadata ?? {},
            },
          ];
        },
        createWriteStream(streamOpts) {
          createWriteStreamCalls++;
          opts?.onBeforeCreateWriteStream?.(storagePath);
          const pt = new PassThrough();
          const chunks: Buffer[] = [];
          pt.on('data', (c) => {
            if (opts?.failStream) {
              pt.destroy(new Error('SIMULATED_GCS_STREAM_ABORT'));
              return;
            }
            chunks.push(Buffer.from(c));
          });
          pt.on('finish', () => {
            if (opts?.failStream) return;
            genCounter++;
            objects.set(storagePath, {
              data: Buffer.concat(chunks),
              metadata: streamOpts?.metadata ?? { contentType: streamOpts?.contentType },
              generation: String(genCounter),
            });
          });
          return pt;
        },
        async createResumableUpload() {
          return [`https://storage.googleapis.com/upload/resumable/${encodeURIComponent(storagePath)}`];
        },
        async delete(delOpts?: any) {
          deleteCalls.push({ path: storagePath, options: delOpts });
          const obj = objects.get(storagePath);
          if (!obj) return;
          if (
            delOpts?.ifGenerationMatch !== undefined &&
            String(delOpts.ifGenerationMatch) !== String(obj.generation)
          ) {
            const err: any = new Error('PreconditionFailed');
            err.code = 412;
            throw err;
          }
          objects.delete(storagePath);
        },
      };
    },
  };

  return {
    bucket,
    objects,
    getCreateWriteStreamCalls: () => createWriteStreamCalls,
    getDeleteCalls: () => deleteCalls,
  };
}

function createSpyZoomBucket(opts?: {
  onBeforeSave?: (path: string) => void;
  failSave?: boolean;
  overrideMetadataOnGet?: (path: string, current: any) => any;
  fixedGeneration?: string;
}) {
  const objects = new Map<string, { data: Buffer; metadata: any; generation: string }>();
  let genCounter = 100;
  let saveCalls = 0;
  let lastSaveOptions: any = null;

  return {
    objects,
    getSaveCalls: () => saveCalls,
    getLastSaveOptions: () => lastSaveOptions,
    bucket: {
      file(storagePath: string) {
        return {
          async save(buffer: Buffer, saveOpts?: any) {
            saveCalls++;
            lastSaveOptions = saveOpts;
            opts?.onBeforeSave?.(storagePath);
            if (opts?.failSave) {
              throw new Error('SIMULATED_ZOOM_GCS_SAVE_ERROR');
            }
            if (saveOpts?.preconditionOpts?.ifGenerationMatch === 0 && objects.has(storagePath)) {
              const err: any = new Error('PreconditionFailed: object already exists');
              err.code = 412;
              throw err;
            }
            genCounter++;
            objects.set(storagePath, {
              data: Buffer.from(buffer),
              metadata: saveOpts?.metadata ?? {},
              generation: opts?.fixedGeneration ?? String(genCounter),
            });
          },
          async exists(): Promise<[boolean]> {
            return [objects.has(storagePath)];
          },
          async getMetadata() {
            const obj = objects.get(storagePath);
            if (!obj) {
              const err: any = new Error('Not Found');
              err.code = 404;
              throw err;
            }
            const base = {
              name: storagePath,
              size: obj.data.length,
              contentType: obj.metadata?.contentType ?? 'audio/mp4',
              generation: obj.generation,
              metadata: obj.metadata?.metadata ?? {},
            };
            return [opts?.overrideMetadataOnGet ? opts.overrideMetadataOnGet(storagePath, base) : base];
          },
        };
      },
    },
  };
}

async function setupFrozenGuardForManifest(
  db: InMemoryFirestore,
  recordingId: string,
  lifecycleId: string,
  userId: string,
  orgId: string | null = 'org_test'
) {
  const nowIso = '2026-12-16T10:00:00.000Z';
  const manifestId = generatePurgeManifestId();
  const executionId = generatePurgeExecutionId();
  const pageId = formatManifestPageId(1);

  db.seed('recordings', recordingId, {
    id: recordingId,
    userId,
    organizationId: orgId,
    lifecycleId,
    purgeState: 'pending',
    status: 'completed',
    createdAt: '2025-01-01T00:00:00.000Z',
  });
  db.seed(RECORDING_PURGE_GUARDS_COLLECTION, recordingId, {
    recordingId,
    lifecycleId,
    ownerUserId: userId,
    organizationId: orgId,
    status: 'frozen',
    frozenAt: nowIso,
    frozenBy: 'admin_1',
    generation: 1,
    reason: 'Retention purge test',
    updatedAt: nowIso,
  });
  db.seed('recordingLegalHolds', recordingId, {
    recordingId,
    lifecycleId,
    ownerUserId: userId,
    organizationId: orgId,
    held: false,
    releasedBy: 'admin_1',
    releasedAt: nowIso,
    releaseReason: 'No hold',
    generation: 1,
    updatedAt: nowIso,
  });
  db.seed(RECORDING_PURGE_EXECUTIONS_COLLECTION, recordingId, {
    executionId,
    recordingId,
    lifecycleId,
    ownerUserId: userId,
    organizationId: orgId,
    state: 'frozen',
    generation: 1,
    initiatedBy: 'admin_1',
    authorizedMode: 'manual',
    legalHoldBlocked: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const entries: any[] = [
    {
      entryKey: `recording_metadata:firestore:recordings/${recordingId}`,
      category: 'recording_metadata',
      storageSystem: 'firestore',
      collectionOrBucket: 'recordings',
      resourceId: recordingId,
      resourcePath: `recordings/${recordingId}`,
      action: 'delete',
      lifecycleId,
      lifecycleVerification: 'direct_match',
      ownerUserId: userId,
      organizationId: orgId,
    },
  ];
  const pageChecksum = computeManifestPageChecksum(entries);
  db.seed(`${RECORDING_PURGE_MANIFESTS_COLLECTION}/${manifestId}/pages`, pageId, {
    manifestId,
    pageId,
    pageIndex: 1,
    recordingId,
    lifecycleId,
    category: 'recording_metadata',
    entryCount: entries.length,
    entries,
    pageChecksum,
    createdAt: nowIso,
  });

  const categoryStates: Record<string, any> = {};
  const categoryCounts: Record<string, number> = {};
  for (const cat of DEFAULT_REQUIRED_MANIFEST_CATEGORIES) {
    const count = cat === 'recording_metadata' ? 1 : 0;
    categoryStates[cat] = {
      status: 'completed',
      cursor: null,
      count,
      pageCount: count > 0 ? 1 : 0,
    };
    categoryCounts[cat] = count;
  }
  const initHash = computeInitialRollingPageSetHash(manifestId);
  const rollingPageSetHash = advanceRollingPageSetHash(initHash, pageId, pageChecksum);

  db.seed(RECORDING_PURGE_MANIFESTS_COLLECTION, manifestId, {
    manifestId,
    recordingId,
    lifecycleId,
    executionId,
    executionGeneration: 1,
    ownerUserId: userId,
    organizationId: orgId,
    status: 'building',
    createdAt: nowIso,
    createdBy: 'admin_1',
    updatedAt: nowIso,
    sealedAt: null,
    sealedBy: null,
    pageCount: 1,
    totalResourceCount: entries.length,
    rollingPageSetHash,
    inventoryComplete: true,
    purgeEligible: false,
    checksum: null,
    checksumAlgorithm: 'sha256',
    requiredCategories: [...DEFAULT_REQUIRED_MANIFEST_CATEGORIES],
    inspectedCategories: [...DEFAULT_REQUIRED_MANIFEST_CATEGORIES],
    categoryStates,
    categoryCounts,
    unresolvedCategories: [...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES],
    exclusionProofs: [],
    generation: 1,
  });

  return manifestId;
}

// ============================================================================
// Tests
// ============================================================================

async function runTests() {
  console.log('Running WS3 Step 2 Batch 2 Monitored-Source & Zoom Active-Writer Tests...');
  let passed = 0;

  const authAdapter = {
    async canAccessProject() { return true; },
    async canAccessRecording() { return true; },
  };
  const actor = { uid: 'user_1', organizationId: 'org_1', email: 'u1@example.com' };
  const audioBuf = Buffer.from('echonote-monitored-audio-payload');
  const audioSha = crypto.createHash('sha256').update(audioBuf).digest('hex');

  // --------------------------------------------------------------------------
  // 1. Monitored-source: Writer registered BEFORE createWriteStream()
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const persistence = createUploadPersistenceFromDb(db);
    let writerStateAtStreamStart: string | undefined;
    const gcs = createSpyGcsBucket({
      onBeforeCreateWriteStream: () => {
        const writers = db.listDocsSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${session.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`);
        writerStateAtStreamStart = writers[0]?.data?.state;
      },
    });
    const storageAdapter = createGcsServerAudioStorageAdapter(gcs.bucket);
    const { session } = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'meeting.webm',
        mimeType: 'audio/webm',
        fileSize: audioBuf.length,
        sha256: audioSha,
        idempotencyKey: 'ms_key_1',
      },
      authAdapter,
      storageAdapter,
      persistence,
    });

    const writer = await beginMonitoredSourceStreamingWriter({ session, persistence });
    assert.equal(writer.state, 'writing_in_flight');

    const writeRes = await storageAdapter.writeAudioStream({
      storagePath: session.storagePath,
      stream: Readable.from([audioBuf]),
      contentType: 'audio/webm',
      expectedSize: audioBuf.length,
      expectedSha256: audioSha,
      writerId: session.sessionId,
      recordingId: session.recordingId,
      lifecycleId: session.recordingLifecycleId,
    });
    assert.equal(writerStateAtStreamStart, 'writing_in_flight');
    assert.equal(gcs.getCreateWriteStreamCalls(), 1);
    assert.equal(writeRes.sha256, audioSha);

    // Finalize -> completed
    const fin = await finalizeResumableUpload({
      actor,
      sessionId: session.sessionId,
      authAdapter,
      storageAdapter,
      persistence,
    });
    assert.equal(fin.recording.lifecycleId, session.recordingLifecycleId);

    const savedWriter = db.getDocSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${session.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      session.sessionId
    );
    assert.equal(savedWriter.state, 'completed');
    assert.ok(savedWriter.completedAt);
    passed++;
    console.log('  PASS: MS-1. Writer registered in writing_in_flight before createWriteStream() and completes on publish');
  }

  // --------------------------------------------------------------------------
  // 2. Monitored-source: Frozen guard prevents createWriteStream() from starting
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const persistence = createUploadPersistenceFromDb(db);
    const gcs = createSpyGcsBucket();
    const storageAdapter = createGcsServerAudioStorageAdapter(gcs.bucket);

    const { session } = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'frozen.webm',
        mimeType: 'audio/webm',
        fileSize: audioBuf.length,
        sha256: audioSha,
        idempotencyKey: 'ms_key_frozen',
      },
      authAdapter,
      storageAdapter,
      persistence,
    });

    // Freeze guard between initiation and streaming
    db.seed(RECORDING_PURGE_GUARDS_COLLECTION, session.recordingId, {
      recordingId: session.recordingId,
      lifecycleId: session.recordingLifecycleId,
      status: 'frozen',
      frozenAt: '2026-12-16T10:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 1,
      updatedAt: '2026-12-16T10:00:00.000Z',
    });

    await assert.rejects(
      () => beginMonitoredSourceStreamingWriter({ session, persistence }),
      (err: any) => err?.code === 'RECORDING_FROZEN'
    );
    assert.equal(gcs.getCreateWriteStreamCalls(), 0);
    passed++;
    console.log('  PASS: MS-2. Frozen guard prevents stream from starting (0 createWriteStream calls)');
  }

  // --------------------------------------------------------------------------
  // 3. Monitored-source: Lifecycle mismatch prevents stream from starting
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const persistence = createUploadPersistenceFromDb(db);
    const gcs = createSpyGcsBucket();
    const storageAdapter = createGcsServerAudioStorageAdapter(gcs.bucket);

    const { session } = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'mismatch.webm',
        mimeType: 'audio/webm',
        fileSize: audioBuf.length,
        sha256: audioSha,
        idempotencyKey: 'ms_key_mismatch',
      },
      authAdapter,
      storageAdapter,
      persistence,
    });

    const tamperedSession = { ...session, recordingLifecycleId: generateLifecycleId() };
    await assert.rejects(
      () => beginMonitoredSourceStreamingWriter({ session: tamperedSession, persistence }),
      (err: any) => err?.code === 'LIFECYCLE_MISMATCH'
    );
    assert.equal(gcs.getCreateWriteStreamCalls(), 0);
    passed++;
    console.log('  PASS: MS-3. Lifecycle mismatch prevents stream from starting');
  }

  // --------------------------------------------------------------------------
  // 4. Monitored-source: Verified object + metadata failure -> completed_unlinked + blocks sealing
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const okPersistence = createUploadPersistenceFromDb(db);
    const gcs = createSpyGcsBucket();
    const storageAdapter = createGcsServerAudioStorageAdapter(gcs.bucket);

    const { session } = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'unlinked.webm',
        mimeType: 'audio/webm',
        fileSize: audioBuf.length,
        sha256: audioSha,
        idempotencyKey: 'ms_key_unlinked',
      },
      authAdapter,
      storageAdapter,
      persistence: okPersistence,
    });

    await beginMonitoredSourceStreamingWriter({ session, persistence: okPersistence });
    await storageAdapter.writeAudioStream({
      storagePath: session.storagePath,
      stream: Readable.from([audioBuf]),
      contentType: 'audio/webm',
      expectedSize: audioBuf.length,
      expectedSha256: audioSha,
      writerId: session.sessionId,
      recordingId: session.recordingId,
      lifecycleId: session.recordingLifecycleId,
    });

    const failPubPersistence = createUploadPersistenceFromDb(db, { failOnSaveRecording: true });
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor,
          sessionId: session.sessionId,
          authAdapter,
          storageAdapter,
          persistence: failPubPersistence,
        }),
      /SIMULATED_METADATA_PUBLICATION_FAILURE/
    );

    const writer = db.getDocSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${session.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      session.sessionId
    );
    assert.equal(writer.state, 'completed_unlinked');
    assert.ok(writer.verifiedGeneration);

    const manifestId = await setupFrozenGuardForManifest(
      db,
      session.recordingId,
      session.recordingLifecycleId!,
      'user_1',
      'org_1'
    );
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          recordingId: session.recordingId,
          manifestId,
          actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
    );
    passed++;
    console.log('  PASS: MS-4. Metadata publication failure preserves completed_unlinked and blocks manifest sealing');
  }

  // --------------------------------------------------------------------------
  // 5. Monitored-source: Ambiguous stream failure leaves unresolved & protects newer generation
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const persistence = createUploadPersistenceFromDb(db);
    const gcs = createSpyGcsBucket({ failStream: true });
    const storageAdapter = createGcsServerAudioStorageAdapter(gcs.bucket);

    const { session } = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'abort.webm',
        mimeType: 'audio/webm',
        fileSize: audioBuf.length,
        sha256: audioSha,
        idempotencyKey: 'ms_key_abort',
      },
      authAdapter,
      storageAdapter,
      persistence,
    });

    // Seed an object owned by a DIFFERENT/newer writerId to prove cleanup won't delete it
    gcs.objects.set(session.storagePath, {
      data: Buffer.from('newer-writer-data'),
      metadata: { contentType: 'audio/webm', metadata: { writerId: 'other_writer_gen2' } },
      generation: '999',
    });

    await beginMonitoredSourceStreamingWriter({ session, persistence });
    await assert.rejects(() =>
      storageAdapter.writeAudioStream({
        storagePath: session.storagePath,
        stream: Readable.from([audioBuf]),
        contentType: 'audio/webm',
        writerId: session.sessionId,
        recordingId: session.recordingId,
        lifecycleId: session.recordingLifecycleId,
      })
    );

    // Newer writer object must NOT have been deleted
    assert.equal(gcs.objects.has(session.storagePath), true);
    assert.equal(gcs.getDeleteCalls().length, 0);

    // Writer remains unresolved (writing_in_flight) and blocks manifest sealing
    const writer = db.getDocSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${session.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      session.sessionId
    );
    assert.equal(writer.state, 'writing_in_flight');

    // Retry with same session does not create a second writer
    await beginMonitoredSourceStreamingWriter({ session, persistence });
    const allWriters = db.listDocsSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${session.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`
    );
    assert.equal(allWriters.length, 1);

    const manifestId = await setupFrozenGuardForManifest(
      db,
      session.recordingId,
      session.recordingLifecycleId!,
      'user_1',
      'org_1'
    );
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          recordingId: session.recordingId,
          manifestId,
          actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
    );
    passed++;
    console.log('  PASS: MS-5. Ambiguous stream failure stays writing_in_flight, protects newer generation, retry reuses writer, blocks sealing');
  }

  // --------------------------------------------------------------------------
  // 6. Zoom: Writer registered BEFORE GCS write; completes on publish & allows sealing
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const zoomBytes = Buffer.from('zoom-m4a-audio-bytes');
    let writerAtSave: any;
    const zoomGcs = createSpyZoomBucket({
      onBeforeSave: () => {
        const job = db.getDocSync('zoom_import_jobs', 'zoom_imp_mtg_1_file_1');
        writerAtSave = db.getDocSync(
          `${RECORDING_PURGE_GUARDS_COLLECTION}/${job.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
          job.writerId
        );
      },
    });
    const customFetch: any = async (url: string) => {
      if (url.includes('oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mp4']]),
        arrayBuffer: async () => zoomBytes.buffer.slice(zoomBytes.byteOffset, zoomBytes.byteOffset + zoomBytes.byteLength),
      };
    };

    process.env.ZOOM_ACCOUNT_ID = 'acc_1';
    process.env.ZOOM_CLIENT_ID = 'cid_1';
    process.env.ZOOM_CLIENT_SECRET = 'sec_1';

    const res = await importZoomRecording(
      db as any,
      {
        externalMeetingId: 'mtg_1',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileExtension: 'm4a', downloadUrl: 'https://zoom.us/rec/1' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: zoomGcs.bucket as any, customFetch, skipAiTranscription: true }
    );

    assert.equal(res.status, 'completed');
    assert.equal(zoomGcs.getSaveCalls(), 1);
    assert.equal(writerAtSave?.state, 'writing_in_flight');

    const finalWriter = db.getDocSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${res.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      `zoom_writer_${res.jobId}`
    );
    assert.equal(finalWriter.state, 'completed');
    assert.ok(finalWriter.completedAt);
    assert.ok(finalWriter.verifiedGeneration);

    const rec = db.getDocSync('recordings', res.recordingId!);
    const manifestId = await setupFrozenGuardForManifest(db, res.recordingId!, rec.lifecycleId, 'user_zoom_1', 'org_1');
    const sealed = await sealPurgeManifest({
      db,
      recordingId: res.recordingId!,
      manifestId,
      actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
    });
    assert.equal(sealed.manifest.status, 'sealed');
    passed++;
    console.log('  PASS: ZOOM-1. Writer registered before GCS save(), completes on publish, and allows manifest sealing');
  }

  // --------------------------------------------------------------------------
  // 7. Zoom: Frozen guard & lifecycle/owner mismatch fail closed with 0 GCS writes
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const zoomGcs = createSpyZoomBucket();
    const recId = 'rec_zoom_frozen';
    const lcId = generateLifecycleId();
    db.seed('zoom_import_jobs', 'zoom_imp_mtg_frozen_file_1', {
      id: 'zoom_imp_mtg_frozen_file_1',
      meetingSessionId: 'zoom_sess_mtg_frozen',
      externalMeetingId: 'mtg_frozen',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      status: 'pending',
      userId: 'user_zoom_1',
      recordingId: recId,
      recordingLifecycleId: lcId,
      attempts: 0,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    db.seed(RECORDING_PURGE_GUARDS_COLLECTION, recId, {
      recordingId: recId,
      lifecycleId: lcId,
      status: 'frozen',
      frozenAt: '2026-12-16T01:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 1,
      updatedAt: '2026-12-16T01:00:00.000Z',
    });

    await assert.rejects(
      () =>
        importZoomRecording(
          db as any,
          {
            externalMeetingId: 'mtg_frozen',
            recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/f' }],
            userId: 'user_zoom_1',
          },
          { customStorageBucket: zoomGcs.bucket as any }
        ),
      (err: any) => err?.code === 'RECORDING_FROZEN'
    );
    assert.equal(zoomGcs.getSaveCalls(), 0);

    // Owner mismatch
    const db2 = new InMemoryFirestore();
    const recId2 = 'rec_zoom_owner_mismatch';
    const lcId2 = generateLifecycleId();
    db2.seed('recordings', recId2, { id: recId2, userId: 'real_owner', lifecycleId: lcId2 });
    db2.seed('zoom_import_jobs', 'zoom_imp_mtg_own_file_1', {
      id: 'zoom_imp_mtg_own_file_1',
      meetingSessionId: 'zoom_sess_mtg_own',
      externalMeetingId: 'mtg_own',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      status: 'pending',
      userId: 'other_user',
      recordingId: recId2,
      recordingLifecycleId: lcId2,
      attempts: 0,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    await assert.rejects(
      () =>
        importZoomRecording(
          db2 as any,
          {
            externalMeetingId: 'mtg_own',
            recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/o' }],
            userId: 'other_user',
          },
          { customStorageBucket: zoomGcs.bucket as any }
        ),
      (err: any) => err?.code === 'TENANT_MISMATCH'
    );
    assert.equal(zoomGcs.getSaveCalls(), 0);
    passed++;
    console.log('  PASS: ZOOM-2. Frozen guard and owner mismatch fail closed with 0 GCS writes');
  }

  // --------------------------------------------------------------------------
  // 8. Zoom: Ambiguous upload failure leaves writing_in_flight & blocks sealing;
  //          Metadata publication failure preserves completed_unlinked & blocks sealing
  // --------------------------------------------------------------------------
  {
    const db = new InMemoryFirestore();
    const zoomBytes = Buffer.from('zoom-bytes');
    const zoomGcs = createSpyZoomBucket({ failSave: true });
    const customFetch: any = async (url: string) => {
      if (url.includes('oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mp4']]),
        arrayBuffer: async () => zoomBytes.buffer.slice(zoomBytes.byteOffset, zoomBytes.byteOffset + zoomBytes.byteLength),
      };
    };

    const failRes = await importZoomRecording(
      db as any,
      {
        externalMeetingId: 'mtg_ambig',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/a' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: zoomGcs.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(failRes.status, 'failed');

    const job = db.getDocSync('zoom_import_jobs', 'zoom_imp_mtg_ambig_file_1');
    const writer = db.getDocSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${job.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      job.writerId
    );
    assert.equal(writer.state, 'writing_in_flight');

    const manifestId = await setupFrozenGuardForManifest(
      db,
      job.recordingId,
      job.recordingLifecycleId,
      'user_zoom_1',
      'org_1'
    );
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          recordingId: job.recordingId,
          manifestId,
          actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
    );

    // Now test metadata publication failure after verified GCS upload -> completed_unlinked
    const dbUnlinked = new InMemoryFirestore();
    const zoomGcsOk = createSpyZoomBucket();
    const origRunTx = dbUnlinked.runTransaction.bind(dbUnlinked);
    let txCount = 0;
    dbUnlinked.runTransaction = async (fn: any) => {
      txCount++;
      // TX 1: claim job, TX 2: pre-write writer registration, TX 3: metadata publication (fail!)
      if (txCount === 3) {
        throw new Error('SIMULATED_ZOOM_PUBLICATION_FAILURE');
      }
      return origRunTx(fn);
    };

    const unlinkedRes = await importZoomRecording(
      dbUnlinked as any,
      {
        externalMeetingId: 'mtg_unlinked',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/u' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: zoomGcsOk.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(unlinkedRes.status, 'failed');

    const jobU = dbUnlinked.getDocSync('zoom_import_jobs', 'zoom_imp_mtg_unlinked_file_1');
    const writerU = dbUnlinked.getDocSync(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${jobU.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      jobU.writerId
    );
    assert.equal(writerU.state, 'completed_unlinked');
    assert.ok(writerU.verifiedGeneration);
    passed++;
    console.log('  PASS: ZOOM-3. Ambiguous upload stays writing_in_flight & blocks sealing; pub failure preserves completed_unlinked');
  }

  // --------------------------------------------------------------------------
  // 9. Cross-pipeline: Freeze vs registration orderings, malformed writer, failed TX
  // --------------------------------------------------------------------------
  {
    // Ordering A: Register first -> Freeze -> sealPurgeManifest blocks on writing_in_flight
    const db = new InMemoryFirestore();
    const persistence = createUploadPersistenceFromDb(db);
    const gcs = createSpyGcsBucket();
    const storageAdapter = createGcsServerAudioStorageAdapter(gcs.bucket);

    const { session } = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'race.webm',
        mimeType: 'audio/webm',
        fileSize: audioBuf.length,
        sha256: audioSha,
        idempotencyKey: 'cross_race_1',
      },
      authAdapter,
      storageAdapter,
      persistence,
    });
    await beginMonitoredSourceStreamingWriter({ session, persistence });

    const manifestId = await setupFrozenGuardForManifest(
      db,
      session.recordingId,
      session.recordingLifecycleId!,
      'user_1',
      'org_1'
    );
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          recordingId: session.recordingId,
          manifestId,
          actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
    );

    // Failed writer-registration TX -> 0 GCS writes
    const failTxPersistence = createUploadPersistenceFromDb(db, { failTransaction: true });
    await assert.rejects(
      () => beginMonitoredSourceStreamingWriter({ session, persistence: failTxPersistence }),
      /SIMULATED_TX_FAILURE/
    );
    assert.equal(gcs.getCreateWriteStreamCalls(), 0);

    // Malformed writer record -> sealPurgeManifest fails closed
    db.seed(
      `${RECORDING_PURGE_GUARDS_COLLECTION}/${session.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
      session.sessionId,
      { writerId: session.sessionId, state: 'completed' } // missing required fields
    );
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          recordingId: session.recordingId,
          manifestId,
          actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
    );
    passed++;
    console.log('  PASS: CROSS-1. Freeze-vs-registration orderings, failed TX (0 GCS calls), and malformed writer fail closed');
  }

  // --------------------------------------------------------------------------
  // 10. Corrective ZOOM-CORR-1: Completed-writer & in-flight replay safety
  // --------------------------------------------------------------------------
  {
    const zoomBytes = Buffer.from('zoom-replay-bytes');
    const customFetch: any = async (url: string) => {
      if (url.includes('oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mp4']]),
        arrayBuffer: async () => zoomBytes.buffer.slice(zoomBytes.byteOffset, zoomBytes.byteOffset + zoomBytes.byteLength),
      };
    };

    // 10a. Completed writer + verified object -> reuse with 0 .save() calls
    const db1 = new InMemoryFirestore();
    const gcs1 = createSpyZoomBucket({ fixedGeneration: '501' });
    const recId1 = 'rec_zoom_completed_reuse';
    const lcId1 = generateLifecycleId();
    const jobId1 = 'zoom_imp_mtg_comp1_file_1';
    const writerId1 = `zoom_writer_${jobId1}`;
    const path1 = `recordings/user_zoom_1/${recId1}/zoom_mtg_comp1_file_1.m4a`;
    db1.seed('zoom_import_jobs', jobId1, {
      id: jobId1,
      meetingSessionId: 'zoom_sess_mtg_comp1',
      externalMeetingId: 'mtg_comp1',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      fileSize: zoomBytes.length,
      status: 'failed',
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      recordingId: recId1,
      recordingLifecycleId: lcId1,
      storagePath: path1,
      writerId: writerId1,
      attempts: 1,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    db1.seed(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId1}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerId1, {
      writerId: writerId1,
      recordingId: recId1,
      lifecycleId: lcId1,
      uploadSessionId: jobId1,
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      storagePath: path1,
      state: 'completed',
      verifiedGeneration: '501',
      completedAt: '2026-12-16T00:01:00.000Z',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:01:00.000Z',
    });
    gcs1.objects.set(path1, {
      data: zoomBytes,
      generation: '501',
      metadata: {
        contentType: 'audio/mp4',
        metadata: { writerId: writerId1, recordingId: recId1, lifecycleId: lcId1 },
      },
    });
    const resReuse = await importZoomRecording(
      db1 as any,
      {
        externalMeetingId: 'mtg_comp1',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileSize: zoomBytes.length, downloadUrl: 'https://zoom.us/rec/c1' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcs1.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resReuse.status, 'completed');
    assert.equal(gcs1.getSaveCalls(), 0);

    // 10b. Completed writer + object missing -> fail closed, 0 .save() calls, writer stays completed
    gcs1.objects.delete(path1);
    db1.seed('zoom_import_jobs', jobId1, {
      ...db1.getDocSync('zoom_import_jobs', jobId1),
      status: 'failed',
    });
    const resMissing = await importZoomRecording(
      db1 as any,
      {
        externalMeetingId: 'mtg_comp1',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileSize: zoomBytes.length, downloadUrl: 'https://zoom.us/rec/c1' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcs1.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resMissing.status, 'failed');
    assert.equal(gcs1.getSaveCalls(), 0);
    assert.equal(
      db1.getDocSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId1}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerId1).state,
      'completed'
    );

    // 10c. Completed writer + metadata verification failure -> fail closed, 0 .save() calls
    gcs1.objects.set(path1, {
      data: zoomBytes,
      generation: '501',
      metadata: {
        contentType: 'audio/mp4',
        metadata: { writerId: 'wrong_writer', recordingId: recId1, lifecycleId: lcId1 },
      },
    });
    const resBadMeta = await importZoomRecording(
      db1 as any,
      {
        externalMeetingId: 'mtg_comp1',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileSize: zoomBytes.length, downloadUrl: 'https://zoom.us/rec/c1' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcs1.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resBadMeta.status, 'failed');
    assert.equal(gcs1.getSaveCalls(), 0);

    // 10d. Existing writing_in_flight + expired job lease + missing object -> fail closed, 0 .save() calls
    const db2 = new InMemoryFirestore();
    const gcs2 = createSpyZoomBucket();
    const recId2 = 'rec_zoom_inflight_expired';
    const lcId2 = generateLifecycleId();
    const jobId2 = 'zoom_imp_mtg_inf1_file_1';
    const writerId2 = `zoom_writer_${jobId2}`;
    const path2 = `recordings/user_zoom_1/${recId2}/zoom_mtg_inf1_file_1.m4a`;
    db2.seed('zoom_import_jobs', jobId2, {
      id: jobId2,
      meetingSessionId: 'zoom_sess_mtg_inf1',
      externalMeetingId: 'mtg_inf1',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      status: 'downloading',
      leaseExpiresAt: Date.now() - 60_000, // expired
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      recordingId: recId2,
      recordingLifecycleId: lcId2,
      storagePath: path2,
      writerId: writerId2,
      attempts: 1,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    db2.seed(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId2}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerId2, {
      writerId: writerId2,
      recordingId: recId2,
      lifecycleId: lcId2,
      uploadSessionId: jobId2,
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      storagePath: path2,
      state: 'writing_in_flight',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    const resInFlight = await importZoomRecording(
      db2 as any,
      {
        externalMeetingId: 'mtg_inf1',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/i1' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcs2.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resInFlight.status, 'failed');
    assert.equal(gcs2.getSaveCalls(), 0);
    assert.equal(
      db2.getDocSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId2}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerId2).state,
      'writing_in_flight'
    );

    // 10e. Terminal aborted_confirmed writer never transitions backwards
    db2.seed(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId2}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerId2, {
      writerId: writerId2,
      recordingId: recId2,
      lifecycleId: lcId2,
      uploadSessionId: jobId2,
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      storagePath: path2,
      state: 'aborted_confirmed',
      cancellationEvidence: {
        httpStatus: 499,
        objectAbsentVerified: true,
        cancelledAt: '2026-12-16T00:02:00.000Z',
      },
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:02:00.000Z',
    });
    await assert.rejects(
      () =>
        importZoomRecording(
          db2 as any,
          {
            externalMeetingId: 'mtg_inf1',
            recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/i1' }],
            userId: 'user_zoom_1',
            organizationId: 'org_1',
          },
          { customStorageBucket: gcs2.bucket as any, customFetch, skipAiTranscription: true }
        ),
      (err: any) => err?.code === 'ACTIVE_WRITER_INVALID_STATE'
    );
    assert.equal(gcs2.getSaveCalls(), 0);
    assert.equal(
      db2.getDocSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId2}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerId2).state,
      'aborted_confirmed'
    );

    passed++;
    console.log('  PASS: ZOOM-CORR-1. Completed-writer reuse, missing/bad-meta fail-closed, expired-lease in-flight block, and terminal immutability');
  }

  // --------------------------------------------------------------------------
  // 11. Corrective ZOOM-CORR-2: Create-only precondition & exact verification
  // --------------------------------------------------------------------------
  {
    const zoomBytes = Buffer.from('zoom-create-only-bytes');
    const customFetch: any = async (url: string) => {
      if (url.includes('oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mp4']]),
        arrayBuffer: async () => zoomBytes.buffer.slice(zoomBytes.byteOffset, zoomBytes.byteOffset + zoomBytes.byteLength),
      };
    };

    // 11a. Precondition failure if object already exists at destination
    const dbPre = new InMemoryFirestore();
    const gcsPre = createSpyZoomBucket();
    const recIdPre = 'rec_zoom_precond';
    const lcIdPre = generateLifecycleId();
    const jobIdPre = 'zoom_imp_mtg_pre_file_1';
    const pathPre = `recordings/user_zoom_1/${recIdPre}/zoom_mtg_pre_file_1.m4a`;
    dbPre.seed('zoom_import_jobs', jobIdPre, {
      id: jobIdPre,
      meetingSessionId: 'zoom_sess_mtg_pre',
      externalMeetingId: 'mtg_pre',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      status: 'pending',
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      recordingId: recIdPre,
      recordingLifecycleId: lcIdPre,
      attempts: 0,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    gcsPre.objects.set(pathPre, { data: Buffer.from('preexisting'), generation: '11', metadata: {} });
    const preRes = await importZoomRecording(
      dbPre as any,
      {
        externalMeetingId: 'mtg_pre',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/pre' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcsPre.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(preRes.status, 'failed');
    assert.equal(gcsPre.getLastSaveOptions()?.preconditionOpts?.ifGenerationMatch, 0);
    assert.equal(
      dbPre.getDocSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recIdPre}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, `zoom_writer_${jobIdPre}`).state,
      'writing_in_flight'
    );

    // 11b. Verification failures: wrong writerId, recordingId, lifecycleId, size, missing generation
    const badVariants: Array<{ label: string; override: (cur: any) => any }> = [
      { label: 'wrong writerId', override: (c) => ({ ...c, metadata: { ...c.metadata, writerId: 'bad_w' } }) },
      { label: 'wrong recordingId', override: (c) => ({ ...c, metadata: { ...c.metadata, recordingId: 'bad_r' } }) },
      { label: 'wrong lifecycleId', override: (c) => ({ ...c, metadata: { ...c.metadata, lifecycleId: 'bad_lc' } }) },
      { label: 'wrong size', override: (c) => ({ ...c, size: zoomBytes.length + 5 }) },
      { label: 'missing generation', override: (c) => ({ ...c, generation: undefined }) },
    ];
    for (let i = 0; i < badVariants.length; i++) {
      const dbBad = new InMemoryFirestore();
      const gcsBad = createSpyZoomBucket({
        overrideMetadataOnGet: (_p, cur) => badVariants[i].override(cur),
      });
      const r = await importZoomRecording(
        dbBad as any,
        {
          externalMeetingId: `mtg_bad_${i}`,
          recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: `https://zoom.us/rec/b${i}` }],
          userId: 'user_zoom_1',
          organizationId: 'org_1',
        },
        { customStorageBucket: gcsBad.bucket as any, customFetch, skipAiTranscription: true }
      );
      assert.equal(r.status, 'failed', `Expected failure for ${badVariants[i].label}`);
      const j = dbBad.getDocSync('zoom_import_jobs', `zoom_imp_mtg_bad_${i}_file_1`);
      const w = dbBad.getDocSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${j.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, j.writerId);
      assert.equal(w.state, 'writing_in_flight', `Writer must stay unresolved for ${badVariants[i].label}`);
    }

    // 11c. Exact verified generation published to Firestore recording & writer
    const dbExact = new InMemoryFirestore();
    const gcsExact = createSpyZoomBucket({ fixedGeneration: '777' });
    const resExact = await importZoomRecording(
      dbExact as any,
      {
        externalMeetingId: 'mtg_exact_gen',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/ex' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcsExact.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resExact.status, 'completed');
    assert.equal(dbExact.getDocSync('recordings', resExact.recordingId!).storageGeneration, '777');
    assert.equal(
      dbExact.getDocSync(`${RECORDING_PURGE_GUARDS_COLLECTION}/${resExact.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, `zoom_writer_${resExact.jobId}`).verifiedGeneration,
      '777'
    );

    passed++;
    console.log('  PASS: ZOOM-CORR-2. Create-only precondition, metadata/size/generation verification, and exact generation publication');
  }

  // --------------------------------------------------------------------------
  // 12. Corrective MS-CORR-1: Monitored-source ownership-safe cleanup
  // --------------------------------------------------------------------------
  {
    const makeCleanupBucket = (initialMeta: {
      generation?: string | number;
      writerId?: string;
      recordingId?: string;
      lifecycleId?: string;
      bumpGenOnGet?: string;
    }) => {
      const deletes: Array<{ path: string; options?: any }> = [];
      const bucket: GcsBucketLike = {
        name: 'cleanup-test-bucket',
        file(storagePath: string): GcsFileLike {
          const fileObj: any = {
            name: storagePath,
            metadata: initialMeta.generation !== undefined ? { generation: initialMeta.generation } : undefined,
            createWriteStream() {
              const pt = new PassThrough();
              pt.on('data', () => {});
              return pt;
            },
            async getMetadata() {
              return [
                {
                  name: storagePath,
                  size: 10,
                  generation: initialMeta.bumpGenOnGet ?? initialMeta.generation,
                  metadata: {
                    ...(initialMeta.writerId !== undefined ? { writerId: initialMeta.writerId } : {}),
                    ...(initialMeta.recordingId !== undefined ? { recordingId: initialMeta.recordingId } : {}),
                    ...(initialMeta.lifecycleId !== undefined ? { lifecycleId: initialMeta.lifecycleId } : {}),
                  },
                },
              ];
            },
            async delete(opts?: any) {
              deletes.push({ path: storagePath, options: opts });
            },
          };
          return fileObj;
        },
      };
      return { bucket, deletes };
    };

    const lc = generateLifecycleId();
    // 12a. Missing writerId metadata -> 0 deletes
    const c1 = makeCleanupBucket({ generation: '10', recordingId: 'rec_1', lifecycleId: lc });
    const a1 = createGcsServerAudioStorageAdapter(c1.bucket);
    await assert.rejects(() =>
      a1.writeAudioStream({
        storagePath: 'recordings/u1/rec_1/f.webm',
        stream: Readable.from([Buffer.from('abc')]),
        contentType: 'audio/webm',
        expectedSize: 999, // triggers SIZE_MISMATCH cleanup
        writerId: 'w_1',
        recordingId: 'rec_1',
        lifecycleId: lc,
      })
    );
    assert.equal(c1.deletes.length, 0);

    // 12b. Mismatched writerId -> 0 deletes
    const c2 = makeCleanupBucket({ generation: '10', writerId: 'other_w', recordingId: 'rec_1', lifecycleId: lc });
    await assert.rejects(() =>
      createGcsServerAudioStorageAdapter(c2.bucket).writeAudioStream({
        storagePath: 'recordings/u1/rec_1/f.webm',
        stream: Readable.from([Buffer.from('abc')]),
        contentType: 'audio/webm',
        expectedSize: 999,
        writerId: 'w_1',
        recordingId: 'rec_1',
        lifecycleId: lc,
      })
    );
    assert.equal(c2.deletes.length, 0);

    // 12c. Mismatched recordingId / lifecycleId -> 0 deletes
    const c3 = makeCleanupBucket({ generation: '10', writerId: 'w_1', recordingId: 'rec_other', lifecycleId: lc });
    await assert.rejects(() =>
      createGcsServerAudioStorageAdapter(c3.bucket).writeAudioStream({
        storagePath: 'recordings/u1/rec_1/f.webm',
        stream: Readable.from([Buffer.from('abc')]),
        contentType: 'audio/webm',
        expectedSize: 999,
        writerId: 'w_1',
        recordingId: 'rec_1',
        lifecycleId: lc,
      })
    );
    assert.equal(c3.deletes.length, 0);

    // 12d. Missing generation evidence -> 0 deletes
    const c4 = makeCleanupBucket({ writerId: 'w_1', recordingId: 'rec_1', lifecycleId: lc });
    await assert.rejects(() =>
      createGcsServerAudioStorageAdapter(c4.bucket).writeAudioStream({
        storagePath: 'recordings/u1/rec_1/f.webm',
        stream: Readable.from([Buffer.from('abc')]),
        contentType: 'audio/webm',
        expectedSize: 999,
        writerId: 'w_1',
        recordingId: 'rec_1',
        lifecycleId: lc,
      })
    );
    assert.equal(c4.deletes.length, 0);

    // 12e. Newer generation appears before cleanup -> 0 deletes
    const c5 = makeCleanupBucket({ generation: '10', bumpGenOnGet: '11', writerId: 'w_1', recordingId: 'rec_1', lifecycleId: lc });
    await assert.rejects(() =>
      createGcsServerAudioStorageAdapter(c5.bucket).writeAudioStream({
        storagePath: 'recordings/u1/rec_1/f.webm',
        stream: Readable.from([Buffer.from('abc')]),
        contentType: 'audio/webm',
        expectedSize: 999,
        writerId: 'w_1',
        recordingId: 'rec_1',
        lifecycleId: lc,
      })
    );
    assert.equal(c5.deletes.length, 0);

    // 12f. Exact ownership + exact captured generation -> conditional delete with ifGenerationMatch
    const c6 = makeCleanupBucket({ generation: '10', writerId: 'w_1', recordingId: 'rec_1', lifecycleId: lc });
    await assert.rejects(() =>
      createGcsServerAudioStorageAdapter(c6.bucket).writeAudioStream({
        storagePath: 'recordings/u1/rec_1/f.webm',
        stream: Readable.from([Buffer.from('abc')]),
        contentType: 'audio/webm',
        expectedSize: 999,
        writerId: 'w_1',
        recordingId: 'rec_1',
        lifecycleId: lc,
      })
    );
    assert.equal(c6.deletes.length, 1);
    assert.equal(c6.deletes[0].options?.ifGenerationMatch, '10');

    passed++;
    console.log('  PASS: MS-CORR-1. Ownership-safe, generation-matched partial-object cleanup verified');
  }

  // --------------------------------------------------------------------------
  // 13. Corrective ZOOM-CORR-3: meetingSessions & meetingProvenanceManifests failure
  // --------------------------------------------------------------------------
  {
    const zoomBytes = Buffer.from('zoom-pub-fail-bytes');
    const customFetch: any = async (url: string) => {
      if (url.includes('oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mp4']]),
        arrayBuffer: async () => zoomBytes.buffer.slice(zoomBytes.byteOffset, zoomBytes.byteOffset + zoomBytes.byteLength),
      };
    };

    for (const failCollection of ['meetingSessions', 'meetingProvenanceManifests'] as const) {
      const dbFail = new InMemoryFirestore();
      const gcsOk = createSpyZoomBucket({ fixedGeneration: '888' });
      const origRunTx = dbFail.runTransaction.bind(dbFail);
      dbFail.runTransaction = async (fn: any) => {
        return origRunTx(async (tx: any) => {
          const wrappedTx = {
            ...tx,
            set(docRef: any, data: any, options?: any) {
              if (docRef?.path?.startsWith(`${failCollection}/`)) {
                throw new Error(`SIMULATED_${failCollection.toUpperCase()}_FAILURE`);
              }
              return tx.set(docRef, data, options);
            },
          };
          return fn(wrappedTx);
        });
      };

      const res = await importZoomRecording(
        dbFail as any,
        {
          externalMeetingId: `mtg_fail_${failCollection}`,
          recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: `https://zoom.us/rec/${failCollection}` }],
          userId: 'user_zoom_1',
          organizationId: 'org_1',
        },
        { customStorageBucket: gcsOk.bucket as any, customFetch, skipAiTranscription: true }
      );
      assert.equal(res.status, 'failed');

      const job = dbFail.getDocSync('zoom_import_jobs', `zoom_imp_mtg_fail_${failCollection}_file_1`);
      const writer = dbFail.getDocSync(
        `${RECORDING_PURGE_GUARDS_COLLECTION}/${job.recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`,
        job.writerId
      );
      assert.equal(writer.state, 'completed_unlinked');
      assert.equal(writer.verifiedGeneration, '888');

      const manifestId = await setupFrozenGuardForManifest(
        dbFail,
        job.recordingId,
        job.recordingLifecycleId,
        'user_zoom_1',
        'org_1'
      );
      await assert.rejects(
        () =>
          sealPurgeManifest({
            db: dbFail,
            recordingId: job.recordingId,
            manifestId,
            actor: { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' } as any,
            unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
          }),
        (err: any) => err instanceof PurgeManifestError && err.code === 'ACTIVE_WRITERS_UNRESOLVED'
      );
    }

    passed++;
    console.log('  PASS: ZOOM-CORR-3. meetingSessions & meetingProvenanceManifests failures preserve completed_unlinked and block sealing');
  }

  // --------------------------------------------------------------------------
  // 14. Corrective Pass 2 — ZOOM-P2: Stored recovery ownership, path/gen,
  //     completed missing verifiedGeneration, and missing customStorageBucket
  // --------------------------------------------------------------------------
  {
    const zoomBytes = Buffer.from('zoom-p2-bytes');
    const customFetch: any = async (url: string) => {
      if (url.includes('oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mp4']]),
        arrayBuffer: async () => zoomBytes.buffer.slice(zoomBytes.byteOffset, zoomBytes.byteOffset + zoomBytes.byteLength),
      };
    };

    // 14a. Existing stored Zoom object with missing ownership metadata is rejected
    const dbStored = new InMemoryFirestore();
    const gcsStored = createSpyZoomBucket({ fixedGeneration: '301' });
    const recStored = 'rec_zoom_stored_unowned';
    const lcStored = generateLifecycleId();
    const jobStored = 'zoom_imp_mtg_stored_unowned_file_1';
    const pathStored = `recordings/user_zoom_1/${recStored}/zoom_mtg_stored_unowned_file_1.m4a`;
    gcsStored.objects.set(pathStored, {
      data: zoomBytes,
      generation: '301',
      metadata: { contentType: 'audio/mp4', metadata: {} }, // missing writerId/recordingId/lifecycleId
    });
    dbStored.seed('zoom_import_jobs', jobStored, {
      id: jobStored,
      meetingSessionId: 'zoom_sess_mtg_stored_unowned',
      externalMeetingId: 'mtg_stored_unowned',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      fileSize: zoomBytes.length,
      status: 'stored',
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      recordingId: recStored,
      recordingLifecycleId: lcStored,
      storagePath: pathStored,
      writerId: `zoom_writer_${jobStored}`,
      attempts: 1,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    const resUnowned = await importZoomRecording(
      dbStored as any,
      {
        externalMeetingId: 'mtg_stored_unowned',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileSize: zoomBytes.length, downloadUrl: 'https://zoom.us/rec/su' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcsStored.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resUnowned.status, 'failed');
    assert.equal(gcsStored.getSaveCalls(), 0);

    // 14b. Existing Zoom object with wrong path (meta.name) or missing generation is rejected
    const gcsWrongName = createSpyZoomBucket({
      overrideMetadataOnGet: (_p, cur) => ({ ...cur, name: 'recordings/other/wrong.m4a' }),
    });
    gcsWrongName.objects.set(pathStored, {
      data: zoomBytes,
      generation: '301',
      metadata: {
        contentType: 'audio/mp4',
        metadata: { writerId: `zoom_writer_${jobStored}`, recordingId: recStored, lifecycleId: lcStored },
      },
    });
    const resWrongName = await importZoomRecording(
      dbStored as any,
      {
        externalMeetingId: 'mtg_stored_unowned',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileSize: zoomBytes.length, downloadUrl: 'https://zoom.us/rec/su' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcsWrongName.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resWrongName.status, 'failed');
    assert.equal(gcsWrongName.getSaveCalls(), 0);

    // 14c. Completed Zoom writer with missing persisted verifiedGeneration is rejected
    const dbNoGen = new InMemoryFirestore();
    const gcsNoGen = createSpyZoomBucket({ fixedGeneration: '302' });
    const recNoGen = 'rec_zoom_comp_nogen';
    const lcNoGen = generateLifecycleId();
    const jobNoGen = 'zoom_imp_mtg_comp_nogen_file_1';
    const writerNoGen = `zoom_writer_${jobNoGen}`;
    const pathNoGen = `recordings/user_zoom_1/${recNoGen}/zoom_mtg_comp_nogen_file_1.m4a`;
    dbNoGen.seed('zoom_import_jobs', jobNoGen, {
      id: jobNoGen,
      meetingSessionId: 'zoom_sess_mtg_comp_nogen',
      externalMeetingId: 'mtg_comp_nogen',
      fileId: 'file_1',
      fileType: 'M4A',
      fileExtension: 'm4a',
      fileSize: zoomBytes.length,
      status: 'failed',
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      recordingId: recNoGen,
      recordingLifecycleId: lcNoGen,
      storagePath: pathNoGen,
      writerId: writerNoGen,
      attempts: 1,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    dbNoGen.seed(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recNoGen}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`, writerNoGen, {
      writerId: writerNoGen,
      recordingId: recNoGen,
      lifecycleId: lcNoGen,
      uploadSessionId: jobNoGen,
      userId: 'user_zoom_1',
      organizationId: 'org_1',
      storagePath: pathNoGen,
      state: 'completed',
      verifiedGeneration: null, // missing persisted generation
      completedAt: '2026-12-16T00:01:00.000Z',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:01:00.000Z',
    });
    gcsNoGen.objects.set(pathNoGen, {
      data: zoomBytes,
      generation: '302',
      metadata: {
        contentType: 'audio/mp4',
        metadata: { writerId: writerNoGen, recordingId: recNoGen, lifecycleId: lcNoGen },
      },
    });
    const resNoGen = await importZoomRecording(
      dbNoGen as any,
      {
        externalMeetingId: 'mtg_comp_nogen',
        recordingFiles: [{ id: 'file_1', fileType: 'M4A', fileSize: zoomBytes.length, downloadUrl: 'https://zoom.us/rec/ng' }],
        userId: 'user_zoom_1',
        organizationId: 'org_1',
      },
      { customStorageBucket: gcsNoGen.bucket as any, customFetch, skipAiTranscription: true }
    );
    assert.equal(resNoGen.status, 'failed');
    assert.equal(gcsNoGen.getSaveCalls(), 0);

    // 14d. Missing customStorageBucket fails before recording publication
    const dbNoBucket = new InMemoryFirestore();
    await assert.rejects(
      () =>
        importZoomRecording(
          dbNoBucket as any,
          {
            externalMeetingId: 'mtg_no_bucket',
            recordingFiles: [{ id: 'file_1', fileType: 'M4A', downloadUrl: 'https://zoom.us/rec/nb' }],
            userId: 'user_zoom_1',
            organizationId: 'org_1',
          },
          { customFetch, skipAiTranscription: true }
        ),
      /ZOOM_STORAGE_BUCKET_REQUIRED/
    );
    assert.equal(dbNoBucket.listDocsSync('recordings').length, 0);

    passed++;
    console.log('  PASS: ZOOM-P2. Stored recovery ownership, wrong path/gen, missing persisted completed gen, and missing bucket rejected');
  }

  // --------------------------------------------------------------------------
  // 15. Corrective Pass 2 — MS-P2: Create-only precondition, strict post-write
  //     verification, and zero deletes on ambiguous failure without captured gen
  // --------------------------------------------------------------------------
  {
    const lc = generateLifecycleId();
    // 15a. Monitored-source createWriteStream passes preconditionOpts: { ifGenerationMatch: 0 }
    let capturedStreamOpts: any = null;
    const preBucket: GcsBucketLike = {
      name: 'ms-p2-bucket',
      file(storagePath: string): GcsFileLike {
        return {
          name: storagePath,
          createWriteStream(streamOpts) {
            capturedStreamOpts = streamOpts;
            const pt = new PassThrough();
            pt.on('data', () => {});
            return pt;
          },
          async getMetadata() {
            return [{
              name: storagePath,
              size: audioBuf.length,
              generation: '42',
              metadata: {
                writerId: 'w_p2',
                recordingId: 'rec_p2',
                lifecycleId: lc,
              },
            }];
          },
          async delete() {},
        };
      },
    };
    const okRes = await createGcsServerAudioStorageAdapter(preBucket).writeAudioStream({
      storagePath: 'recordings/u1/rec_p2/f.webm',
      stream: Readable.from([audioBuf]),
      contentType: 'audio/webm',
      writerId: 'w_p2',
      recordingId: 'rec_p2',
      lifecycleId: lc,
    });
    assert.equal(capturedStreamOpts?.preconditionOpts?.ifGenerationMatch, 0);
    assert.equal(okRes.generation, '42');

    // 15b. Missing/mismatched name, size, generation, writerId, recordingId, lifecycleId fail verification
    const badMetaCases: Array<{ label: string; meta: any }> = [
      { label: 'wrong name', meta: { name: 'other/path.webm', size: audioBuf.length, generation: '42', metadata: { writerId: 'w_p2', recordingId: 'rec_p2', lifecycleId: lc } } },
      { label: 'wrong size', meta: { name: 'recordings/u1/rec_p2/f.webm', size: audioBuf.length + 1, generation: '42', metadata: { writerId: 'w_p2', recordingId: 'rec_p2', lifecycleId: lc } } },
      { label: 'missing generation', meta: { name: 'recordings/u1/rec_p2/f.webm', size: audioBuf.length, generation: undefined, metadata: { writerId: 'w_p2', recordingId: 'rec_p2', lifecycleId: lc } } },
      { label: 'wrong writerId', meta: { name: 'recordings/u1/rec_p2/f.webm', size: audioBuf.length, generation: '42', metadata: { writerId: 'wrong_w', recordingId: 'rec_p2', lifecycleId: lc } } },
      { label: 'wrong recordingId', meta: { name: 'recordings/u1/rec_p2/f.webm', size: audioBuf.length, generation: '42', metadata: { writerId: 'w_p2', recordingId: 'wrong_r', lifecycleId: lc } } },
      { label: 'wrong lifecycleId', meta: { name: 'recordings/u1/rec_p2/f.webm', size: audioBuf.length, generation: '42', metadata: { writerId: 'w_p2', recordingId: 'rec_p2', lifecycleId: 'wrong_lc' } } },
    ];
    for (const c of badMetaCases) {
      const badBucket: GcsBucketLike = {
        name: 'ms-p2-bad',
        file(storagePath: string): GcsFileLike {
          return {
            name: storagePath,
            createWriteStream() {
              const pt = new PassThrough();
              pt.on('data', () => {});
              return pt;
            },
            async getMetadata() { return [c.meta]; },
            async delete() {},
          };
        },
      };
      await assert.rejects(
        () =>
          createGcsServerAudioStorageAdapter(badBucket).writeAudioStream({
            storagePath: 'recordings/u1/rec_p2/f.webm',
            stream: Readable.from([audioBuf]),
            contentType: 'audio/webm',
            writerId: 'w_p2',
            recordingId: 'rec_p2',
            lifecycleId: lc,
          }),
        undefined,
        `Expected rejection for ${c.label}`
      );
    }

    // 15c. Ambiguous stream/size failure with NO captured generation from current attempt -> 0 delete calls
    // even if getMetadata() returns matching metadata from a prior/external object
    let deleteCount = 0;
    const noCapBucket: GcsBucketLike = {
      name: 'ms-p2-nocap',
      file(storagePath: string): GcsFileLike {
        return {
          name: storagePath,
          createWriteStream() {
            const pt = new PassThrough();
            pt.on('data', () => {});
            return pt;
          },
          async getMetadata() {
            return [{
              name: storagePath,
              size: 10,
              generation: '99',
              metadata: { writerId: 'w_p2', recordingId: 'rec_p2', lifecycleId: lc },
            }];
          },
          async delete() { deleteCount++; },
        };
      },
    };
    await assert.rejects(() =>
      createGcsServerAudioStorageAdapter(noCapBucket).writeAudioStream({
        storagePath: 'recordings/u1/rec_p2/f.webm',
        stream: Readable.from([audioBuf]),
        contentType: 'audio/webm',
        expectedSize: 999,
        writerId: 'w_p2',
        recordingId: 'rec_p2',
        lifecycleId: lc,
      })
    );
    assert.equal(deleteCount, 0);

    passed++;
    console.log('  PASS: MS-P2. Create-only precondition, strict post-write verification, and zero deletes without captured generation');
  }

  // --------------------------------------------------------------------------
  // 16. Final Correction — MS-FINAL: getTrustedObjectMetadata no synthetic gen
  //     & writeAudio() fail-closed without authoritative identity
  // --------------------------------------------------------------------------
  {
    const lc = generateLifecycleId();

    // 16a. Missing or malformed generation in getTrustedObjectMetadata() must throw (never '1')
    for (const badGen of [undefined, null, '', '   ', 0, -5] as any[]) {
      const badGenBucket: GcsBucketLike = {
        name: 'ms-final-badgen',
        file(storagePath: string): GcsFileLike {
          return {
            name: storagePath,
            createWriteStream() { return new PassThrough(); },
            async getMetadata() {
              return [{ name: storagePath, size: 12, contentType: 'audio/webm', generation: badGen }];
            },
            async delete() {},
          };
        },
      };
      const adapter = createGcsServerAudioStorageAdapter(badGenBucket);
      await assert.rejects(
        () => adapter.getTrustedObjectMetadata('recordings/u1/rec_1/f.webm'),
        (err: any) => err?.code === 'UPLOAD_FAILED'
      );
    }

    // 16b. Valid generation is preserved unchanged
    const validGenBucket: GcsBucketLike = {
      name: 'ms-final-validgen',
      file(storagePath: string): GcsFileLike {
        return {
          name: storagePath,
          createWriteStream() { return new PassThrough(); },
          async getMetadata() {
            return [{ name: storagePath, size: 12, contentType: 'audio/webm', generation: '909' }];
          },
          async delete() {},
        };
      },
    };
    const validMeta = await createGcsServerAudioStorageAdapter(validGenBucket).getTrustedObjectMetadata(
      'recordings/u1/rec_1/f.webm'
    );
    assert.equal(validMeta?.generation, '909');
    assert.equal(validMeta?.exists, true);

    // 16c. writeAudio() without identity fails closed with 0 createWriteStream calls and no object created
    let streamCalls = 0;
    const createdObjects = new Set<string>();
    const writeAudioBucket: GcsBucketLike = {
      name: 'ms-final-writeaudio',
      file(storagePath: string): GcsFileLike {
        return {
          name: storagePath,
          createWriteStream() {
            streamCalls++;
            createdObjects.add(storagePath);
            const pt = new PassThrough();
            pt.on('data', () => {});
            return pt;
          },
          async getMetadata() {
            return [{
              name: storagePath,
              size: audioBuf.length,
              contentType: 'audio/webm',
              generation: '333',
              metadata: { writerId: 'w_wa', recordingId: 'rec_wa', lifecycleId: lc },
            }];
          },
          async delete() {},
        };
      },
    };
    const waAdapter = createGcsServerAudioStorageAdapter(writeAudioBucket);
    await assert.rejects(
      () =>
        waAdapter.writeAudio!({
          storagePath: 'recordings/u1/rec_wa/f.webm',
          content: audioBuf,
          contentType: 'audio/webm',
          size: audioBuf.length,
          sha256: audioSha,
        }),
      (err: any) => err?.code === 'UPLOAD_FAILED'
    );
    assert.equal(streamCalls, 0);
    assert.equal(createdObjects.size, 0);

    // 16d. writeAudio() with arbitrary non-empty identity strings also fails closed with 0 GCS calls
    await assert.rejects(
      () =>
        (waAdapter as any).writeAudio({
          storagePath: 'recordings/u1/rec_wa/f.webm',
          content: audioBuf,
          contentType: 'audio/webm',
          size: audioBuf.length,
          sha256: audioSha,
          writerId: 'w_wa',
          recordingId: 'rec_wa',
          lifecycleId: lc,
        }),
      (err: any) => err?.code === 'UPLOAD_FAILED'
    );
    assert.equal(streamCalls, 0);
    assert.equal(createdObjects.size, 0);

    passed++;
    console.log('  PASS: MS-FINAL. No synthetic generation fallback in getTrustedObjectMetadata; retired writeAudio fails closed');
  }

  console.log(`\nAll ${passed} WS3 Step 2 Batch 2 tests passed!`);
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
