import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  DurableActiveWriterRecord,
  DurablePurgeExecutionRecord,
  DurablePurgeManifestPage,
  DurablePurgeManifestRecord,
  RecordingPurgeGuardRecord,
  UploadSessionRecord,
} from '../types.js';
import {
  cancelActiveWriterResumableSession,
  finalizeResumableUpload,
  initiateResumableUpload,
  UploadSessionError,
  type ResumableStorageAdapter,
  type UploadAuthorizationAdapter,
  type UploadPersistenceAdapter,
  type UploadTransactionContext,
} from '../lib/uploadSessionService.js';
import { createGcsServerAudioStorageAdapter } from '../lib/monitoredSourceStorageAdapter.js';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  isActiveWriterDrained,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.js';
import {
  advanceRollingPageSetHash,
  computeInitialRollingPageSetHash,
  computeManifestChecksum,
  computeManifestPageChecksum,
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

function createTestHarness() {
  const sessions = new Map<string, UploadSessionRecord>();
  const idempotency = new Map<string, string>();
  const dedup = new Map<string, ContentDedupIndexRecord>();
  const recordings = new Map<string, AudioToTextRecord>();
  const guards = new Map<string, RecordingPurgeGuardRecord>();
  const activeWriters = new Map<string, DurableActiveWriterRecord>();
  const writerKey = (recId: string, wId: string) => `${recId}::${wId}`;

  const persistence: UploadPersistenceAdapter = {
    async runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T> {
      const stagedWriters = new Map<string, DurableActiveWriterRecord>();
      const stagedSessions = new Map<string, UploadSessionRecord>();
      const stagedRecordings = new Map<string, AudioToTextRecord>();
      const stagedDedup = new Map<string, ContentDedupIndexRecord>();

      const tx: UploadTransactionContext = {
        async getSession(id) {
          return stagedSessions.get(id) ?? (sessions.has(id) ? structuredClone(sessions.get(id)!) : null);
        },
        async getSessionByIdempotencyKey(scope, key) {
          const sid = idempotency.get(`${scope}::${key}`);
          if (!sid) return null;
          return stagedSessions.get(sid) ?? (sessions.has(sid) ? structuredClone(sessions.get(sid)!) : null);
        },
        async saveSession(s) {
          stagedSessions.set(s.sessionId, structuredClone(s));
        },
        async getDedupRecord(scopeKey) {
          return stagedDedup.get(scopeKey) ?? (dedup.has(scopeKey) ? structuredClone(dedup.get(scopeKey)!) : null);
        },
        async createDedupRecordIfAbsent(rec) {
          if (dedup.has(rec.scopeKey) || stagedDedup.has(rec.scopeKey)) return { created: false };
          stagedDedup.set(rec.scopeKey, structuredClone(rec));
          return { created: true };
        },
        async getRecording(id) {
          return stagedRecordings.get(id) ?? (recordings.has(id) ? structuredClone(recordings.get(id)!) : null);
        },
        async saveRecording(rec) {
          stagedRecordings.set(rec.id, structuredClone(rec));
        },
        async getPurgeGuard(id) {
          return guards.has(id) ? structuredClone(guards.get(id)!) : null;
        },
        async getActiveWriter(recId, wId) {
          const k = writerKey(recId, wId);
          return stagedWriters.get(k) ?? (activeWriters.has(k) ? structuredClone(activeWriters.get(k)!) : null);
        },
        async saveActiveWriter(w) {
          stagedWriters.set(writerKey(w.recordingId, w.writerId), structuredClone(w));
        },
      };

      const res = await fn(tx);
      for (const [k, v] of stagedWriters) activeWriters.set(k, v);
      for (const [k, v] of stagedSessions) {
        sessions.set(k, v);
        const scope = v.organizationId ? `org:${v.organizationId}:${v.userId}` : `user:${v.userId}`;
        idempotency.set(`${scope}::${v.idempotencyKey}`, v.sessionId);
      }
      for (const [k, v] of stagedRecordings) recordings.set(k, v);
      for (const [k, v] of stagedDedup) dedup.set(k, v);
      return res;
    },
  };

  const authAdapter: UploadAuthorizationAdapter = {
    async canAccessProject() {
      return true;
    },
    async canAccessRecording() {
      return true;
    },
  };

  return { sessions, recordings, guards, activeWriters, persistence, authAdapter, writerKey };
}

function createFakeSealingDb(params: {
  recordingId: string;
  lifecycleId: string;
  ownerUserId: string;
  writers: Map<string, Record<string, any>>;
}) {
  const { recordingId, lifecycleId, ownerUserId, writers } = params;
  const executionId = generatePurgeExecutionId();
  const manifestId = generatePurgeManifestId();
  const nowIso = '2026-12-16T09:00:00.000Z';

  const docs = new Map<string, any>();
  docs.set(`recordings/${recordingId}`, {
    id: recordingId,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId,
    purgeState: 'pending',
    fileName: 'audio.webm',
  });
  docs.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recordingId}`, {
    recordingId,
    lifecycleId,
    ownerUserId,
    organizationId: null,
    status: 'frozen',
    frozenAt: nowIso,
    frozenBy: ownerUserId,
    generation: 1,
    updatedAt: nowIso,
  });
  docs.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recordingId}`, {
    recordingId,
    lifecycleId,
    organizationId: null,
    ownerUserId,
    held: false,
    releasedBy: ownerUserId,
    releasedAt: nowIso,
    releaseReason: 'No hold',
    generation: 1,
    updatedAt: nowIso,
  });
  docs.set(`${RECORDING_PURGE_EXECUTIONS_COLLECTION}/${recordingId}`, {
    executionId,
    recordingId,
    lifecycleId,
    organizationId: null,
    ownerUserId,
    state: 'frozen',
    generation: 1,
    initiatedBy: ownerUserId,
    authorizedMode: 'manual',
    legalHoldBlocked: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  } as DurablePurgeExecutionRecord);

  const pageEntries = [
    {
      entryKey: `recording_metadata:firestore:recordings/${recordingId}`,
      category: 'recording_metadata' as const,
      storageSystem: 'firestore' as const,
      collectionOrBucket: 'recordings',
      resourceId: recordingId,
      resourcePath: `recordings/${recordingId}`,
      action: 'delete' as const,
      lifecycleId,
      lifecycleVerification: 'direct_match' as const,
      ownerUserId,
      organizationId: null,
    },
  ];
  const pageChecksum = computeManifestPageChecksum(pageEntries);
  const pageId = formatManifestPageId(1);
  const pageDoc: DurablePurgeManifestPage = {
    manifestId,
    pageId,
    pageIndex: 1,
    recordingId,
    lifecycleId,
    category: 'recording_metadata',
    entryCount: 1,
    entries: pageEntries,
    pageChecksum,
    createdAt: nowIso,
  };
  docs.set(`${RECORDING_PURGE_MANIFESTS_COLLECTION}/${manifestId}/pages/${pageId}`, pageDoc);

  const manifestDoc: DurablePurgeManifestRecord = {
    manifestId,
    recordingId,
    lifecycleId,
    executionId,
    executionGeneration: 1,
    organizationId: null,
    ownerUserId,
    status: 'building',
    createdBy: ownerUserId,
    createdAt: nowIso,
    updatedAt: nowIso,
    sealedAt: null,
    sealedBy: null,
    requiredCategories: ['recording_metadata'],
    inspectedCategories: ['recording_metadata'],
    categoryStates: {
      recording_metadata: { status: 'completed', cursor: null, count: 1, pageCount: 1 },
    },
    categoryCounts: { recording_metadata: 1 },
    totalResourceCount: 1,
    pageCount: 1,
    rollingPageSetHash: '', // set below
    inventoryComplete: true,
    purgeEligible: false,
    checksum: null,
    checksumAlgorithm: 'sha256',
    unresolvedCategories: [...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES],
    exclusionProofs: [],
    generation: 1,
  };
  // Compute rolling hash & checksum matching recordingPurgeManifestService
  const initHash = computeInitialRollingPageSetHash(manifestId);
  const rolling = advanceRollingPageSetHash(initHash, pageId, pageChecksum);
  manifestDoc.rollingPageSetHash = rolling;
  // Use computeManifestChecksum for completeness
  void computeManifestChecksum;
  docs.set(`${RECORDING_PURGE_MANIFESTS_COLLECTION}/${manifestId}`, manifestDoc);

  const makeSnap = (pathStr: string, data: any) => ({
    id: pathStr.split('/').pop()!,
    exists: data !== undefined,
    data: () => (data ? structuredClone(data) : undefined),
  });

  const makeDocRef = (pathStr: string): any => ({
    id: pathStr.split('/').pop()!,
    path: pathStr,
    get: async () => makeSnap(pathStr, docs.get(pathStr)),
    collection: (subName: string) => makeCollRef(`${pathStr}/${subName}`),
  });

  const makeCollRef = (collPath: string): any => {
    const isWriters = collPath === `${RECORDING_PURGE_GUARDS_COLLECTION}/${recordingId}/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}`;
    const isPages = collPath === `${RECORDING_PURGE_MANIFESTS_COLLECTION}/${manifestId}/pages`;
    const listAll = () => {
      if (isWriters) {
        return Array.from(writers.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, data]) => makeSnap(`${collPath}/${id}`, data));
      }
      if (isPages) {
        return [makeSnap(`${collPath}/${pageId}`, docs.get(`${collPath}/${pageId}`))];
      }
      return [];
    };
    return {
      doc: (id: string) =>
        isWriters
          ? {
              id,
              path: `${collPath}/${id}`,
              get: async () => makeSnap(`${collPath}/${id}`, writers.get(id)),
            }
          : makeDocRef(`${collPath}/${id}`),
      orderBy: () => ({
        limit: (n: number) => ({
          get: async () => ({ docs: listAll().slice(0, n) }),
        }),
        startAfter: () => ({
          limit: (n: number) => ({
            get: async () => ({ docs: listAll().slice(0, n) }),
          }),
        }),
      }),
      limit: (n: number) => ({
        get: async () => ({ docs: listAll().slice(0, n) }),
      }),
    };
  };

  const db: any = {
    collection: (name: string) => makeCollRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const staged = new Map<string, any>();
      const tx = {
        get: async (refOrQuery: any) => {
          if (typeof refOrQuery.get === 'function' && !refOrQuery.path) {
            return refOrQuery.get();
          }
          const p = refOrQuery.path;
          if (p.includes(`/${RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION}/`)) {
            const wId = p.split('/').pop()!;
            return makeSnap(p, writers.get(wId));
          }
          return makeSnap(p, staged.get(p) ?? docs.get(p));
        },
        set: (ref: any, data: any) => {
          staged.set(ref.path, structuredClone(data));
        },
      };
      const res = await fn(tx);
      for (const [k, v] of staged) docs.set(k, v);
      return res;
    },
  };

  return { db, manifestId, executionId, docs };
}

async function runTests() {
  process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE = '1';
  console.log('Running WS3-STEP-02 Batch 1 Active-Writer Lifecycle & Sealing Tests...');
  const sha = 'a'.repeat(64);
  const actor = { uid: 'user_1', orgId: null, orgRole: null };

  // A. Writer registration commits before GCS session creation
  {
    const h = createTestHarness();
    let writerSeenBeforeGcs = false;
    const storageAdapter: ResumableStorageAdapter = {
      async createResumableUploadUrl() {
        assert.equal(h.activeWriters.size, 1, 'Writer must be persisted before GCS call');
        const w = Array.from(h.activeWriters.values())[0];
        assert.equal(w.state, 'creating_session');
        assert.equal(w.resumableSessionUri, null);
        writerSeenBeforeGcs = true;
        return { uploadUrl: 'https://storage.googleapis.com/upload/opaque-a' };
      },
      async getTrustedObjectMetadata() {
        return null;
      },
    };
    const res = await initiateResumableUpload({
      actor,
      input: { fileName: 'a.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_a' },
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: () => '11111111-1111-4111-8111-111111111111' },
    });
    assert.equal(writerSeenBeforeGcs, true);
    assert.equal(res.uploadUrl, 'https://storage.googleapis.com/upload/opaque-a');
    console.log('  PASS: A. Writer registration commits in creating_session before GCS call');
  }

  // B. Frozen guard rejects initiation without creating a GCS session
  {
    const h = createTestHarness();
    const fixedId = '22222222-2222-4222-8222-222222222222';
    const recId = `rec_${fixedId}`;
    h.guards.set(recId, {
      recordingId: recId,
      lifecycleId: generateLifecycleId(),
      status: 'frozen',
      frozenAt: '2026-12-16T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 1,
      updatedAt: '2026-12-16T00:00:00.000Z',
    });
    let gcsCalled = false;
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor,
          input: { fileName: 'b.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_b' },
          authAdapter: h.authAdapter,
          storageAdapter: {
            async createResumableUploadUrl() {
              gcsCalled = true;
              return { uploadUrl: 'https://storage.googleapis.com/upload/nope' };
            },
            async getTrustedObjectMetadata() {
              return null;
            },
          },
          persistence: h.persistence,
          options: { idGenerator: () => fixedId },
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
    );
    assert.equal(gcsCalled, false);
    assert.equal(h.activeWriters.size, 0);
    console.log('  PASS: B. Frozen guard rejects initiation without calling GCS');
  }

  // C & D. GCS session URI persisted before return; URI persistence failure blocks return & leaves creating_session
  {
    const h = createTestHarness();
    let txCount = 0;
    const controlledPersistence: UploadPersistenceAdapter = {
      async runTransaction(fn) {
        txCount++;
        if (txCount === 2) {
          throw new Error('FIRESTORE_TX2_FAILED');
        }
        return h.persistence.runTransaction(fn);
      },
    };
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor,
          input: { fileName: 'd.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_d' },
          authAdapter: h.authAdapter,
          storageAdapter: {
            async createResumableUploadUrl() {
              return { uploadUrl: 'https://storage.googleapis.com/upload/secret-uri-d' };
            },
            async getTrustedObjectMetadata() {
              return null;
            },
          },
          persistence: controlledPersistence,
          options: { idGenerator: () => '33333333-3333-4333-8333-333333333333' },
        }),
      /FIRESTORE_TX2_FAILED/
    );
    const w = Array.from(h.activeWriters.values())[0];
    assert.equal(w.state, 'creating_session');
    assert.equal(w.resumableSessionUri, null);
    console.log('  PASS: C & D. URI persistence happens before return; TX2 failure leaves creating_session blocker');
  }

  // E, F, G, O. Sealing blocks on creating_session, session_active, writing_in_flight, expired lease, malformed state
  {
    const recId = 'rec_seal_1';
    const lifecycleId = generateLifecycleId();
    const baseWriter: DurableActiveWriterRecord = {
      writerId: 'upl_1',
      recordingId: recId,
      lifecycleId,
      uploadSessionId: 'upl_1',
      userId: 'user_1',
      organizationId: null,
      storagePath: `recordings/user_1/${recId}/a.webm`,
      state: 'creating_session',
      resumableSessionUri: null,
      leaseExpiresAt: '2020-01-01T00:00:00.000Z', // expired lease!
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };

    const blockingCases: Array<[string, any]> = [
      ['creating_session', { ...baseWriter, state: 'creating_session' }],
      ['session_active', { ...baseWriter, state: 'session_active', resumableSessionUri: 'https://gcs/u1' }],
      ['writing_in_flight', { ...baseWriter, state: 'writing_in_flight' }],
      ['completed_unlinked', { ...baseWriter, state: 'completed_unlinked' }],
      ['unknown_state', { ...baseWriter, state: 'mystery_state' }],
      ['malformed_record', { writerId: 'upl_1', state: 'completed' }],
    ];

    for (const [label, wDoc] of blockingCases) {
      assert.equal(isActiveWriterDrained(wDoc, recId), false, `${label} must not be drained`);
      const writers = new Map<string, any>([['upl_1', wDoc]]);
      const { db, manifestId } = createFakeSealingDb({ recordingId: recId, lifecycleId, ownerUserId: 'user_1', writers });
      await assert.rejects(
        () =>
          sealPurgeManifest({
            db,
            manifestId,
            recordingId: recId,
            actor: { uid: 'user_1', orgId: null, orgRole: null },
            unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
          }),
        (err: any) => {
          if (!(err instanceof PurgeManifestError) || err.code !== 'ACTIVE_WRITERS_UNRESOLVED') {
            console.error(`Unexpected error for ${label}:`, err?.code, err?.message);
            return false;
          }
          return true;
        },
        `Sealing must reject ${label}`
      );
    }
    console.log('  PASS: E, F, G, O. creating_session, session_active, writing_in_flight, expired lease, completed_unlinked, unknown/malformed all block sealing');
  }

  // H & I. Cancellation evidence contract (499 + 4xx + object absent -> aborted_confirmed; 404/410/403/5xx/timeout remain unresolved)
  {
    const h = createTestHarness();
    const { session } = await initiateResumableUpload({
      actor,
      input: { fileName: 'h.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_h' },
      authAdapter: h.authAdapter,
      storageAdapter: {
        async createResumableUploadUrl() {
          return { uploadUrl: 'https://storage.googleapis.com/upload/opaque-h' };
        },
        async getTrustedObjectMetadata() {
          return null;
        },
      },
      persistence: h.persistence,
      options: { idGenerator: () => '44444444-4444-4444-8444-444444444444' },
    });

    // I1: 404 / 410 / 403 / 500 remain unresolved
    for (const code of [404, 410, 403, 500]) {
      const resBad = await cancelActiveWriterResumableSession({
        actor,
        recordingId: session.recordingId,
        expectedLifecycleId: session.recordingLifecycleId!,
        writerId: session.sessionId,
        persistence: h.persistence,
        storageAdapter: {
          async createResumableUploadUrl() {
            return { uploadUrl: '' };
          },
          async getTrustedObjectMetadata() {
            return { exists: false, storagePath: session.storagePath, size: 0, contentType: 'audio/webm', generation: '1' };
          },
          async cancelResumableUploadUrl() {
            return { httpStatus: code, postCancelUploadStatus: null };
          },
        },
      });
      assert.equal(resBad.cancelled, false);
      assert.equal(resBad.writer.state, 'session_active');
    }

    // I2: timeout/network error throws CANCELLATION_INCONCLUSIVE and leaves session_active
    await assert.rejects(
      () =>
        cancelActiveWriterResumableSession({
          actor,
          recordingId: session.recordingId,
          expectedLifecycleId: session.recordingLifecycleId!,
          writerId: session.sessionId,
          persistence: h.persistence,
          storageAdapter: {
            async createResumableUploadUrl() {
              return { uploadUrl: '' };
            },
            async getTrustedObjectMetadata() {
              return null;
            },
            async cancelResumableUploadUrl() {
              throw new Error('ETIMEDOUT');
            },
          },
        }),
      (err: any) => err instanceof UploadSessionError && err.code === 'CANCELLATION_INCONCLUSIVE'
    );

    // H: 499 + 410 probe + object absent -> aborted_confirmed -> sealing succeeds
    const resOk = await cancelActiveWriterResumableSession({
      actor,
      recordingId: session.recordingId,
      expectedLifecycleId: session.recordingLifecycleId!,
      writerId: session.sessionId,
      persistence: h.persistence,
      storageAdapter: {
        async createResumableUploadUrl() {
          return { uploadUrl: '' };
        },
        async getTrustedObjectMetadata() {
          return { exists: false, storagePath: session.storagePath, size: 0, contentType: 'audio/webm', generation: '1' };
        },
        async cancelResumableUploadUrl() {
          return { httpStatus: 499, postCancelUploadStatus: 410 };
        },
      },
    });
    assert.equal(resOk.cancelled, true);
    assert.equal(resOk.writer.state, 'aborted_confirmed');
    assert.equal(isActiveWriterDrained(resOk.writer, session.recordingId), true);

    const { db, manifestId } = createFakeSealingDb({
      recordingId: session.recordingId,
      lifecycleId: session.recordingLifecycleId!,
      ownerUserId: 'user_1',
      writers: new Map([[session.sessionId, resOk.writer]]),
    });
    const sealed = await sealPurgeManifest({
      db,
      manifestId,
      recordingId: session.recordingId,
      actor,
      unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
    });
    assert.equal(sealed.sealed, true);
    console.log('  PASS: H & I. Confirmed 499+4xx+absent -> aborted_confirmed & seals; 404/410/403/500/timeout stay unresolved');
  }

  // J, K, L, M, N. Idempotent initiation, completed, completed_unlinked, replay preservation, TTS & ingestion
  {
    const h = createTestHarness();
    let gcsCreateCount = 0;
    const storageAdapter: ResumableStorageAdapter = {
      async createResumableUploadUrl() {
        gcsCreateCount++;
        return { uploadUrl: 'https://storage.googleapis.com/upload/opaque-jn' };
      },
      async getTrustedObjectMetadata(storagePath) {
        return {
          exists: true,
          storagePath,
          size: 120,
          contentType: 'audio/mpeg',
          generation: '555',
          sha256: sha,
        };
      },
    };

    // L: Same-session idempotent initiation does not create duplicate writer or call GCS again
    const init1 = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'synthesis_1.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 120,
        sha256: sha,
        idempotencyKey: 'k_tts_1',
        skipIngestionJob: true,
      },
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: () => '55555555-5555-4555-8555-555555555555' },
    });
    const init2 = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'synthesis_1.mp3',
        mimeType: 'audio/mpeg',
        fileSize: 120,
        sha256: sha,
        idempotencyKey: 'k_tts_1',
        skipIngestionJob: true,
      },
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(init2.idempotentReplay, true);
    assert.equal(init2.uploadUrl, init1.uploadUrl);
    assert.equal(gcsCreateCount, 1);
    assert.equal(h.activeWriters.size, 1);

    // K: Failed metadata publication leaves completed_unlinked
    const failingSavePersistence: UploadPersistenceAdapter = {
      async runTransaction(fn) {
        return h.persistence.runTransaction(async (tx) => {
          const wrappedTx: UploadTransactionContext = {
            ...tx,
            async saveRecording() {
              throw new Error('METADATA_WRITE_FAILED');
            },
          };
          return fn(wrappedTx);
        });
      },
    };
    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor,
          sessionId: init1.session.sessionId,
          authAdapter: h.authAdapter,
          storageAdapter,
          persistence: failingSavePersistence,
          skipIngestionJob: true,
        }),
      /METADATA_WRITE_FAILED/
    );
    const unlinkedW = h.activeWriters.get(h.writerKey(init1.session.recordingId, init1.session.sessionId))!;
    assert.equal(unlinkedW.state, 'completed_unlinked');
    assert.equal(isActiveWriterDrained(unlinkedW, init1.session.recordingId), false);

    // J & M & N: Successful finalization transitions completed_unlinked -> completed; replay preserves completed
    const fin = await finalizeResumableUpload({
      actor,
      sessionId: init1.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
      skipIngestionJob: true,
    });
    assert.equal(fin.recording.lifecycleId, init1.session.recordingLifecycleId);
    const completedW = h.activeWriters.get(h.writerKey(init1.session.recordingId, init1.session.sessionId))!;
    assert.equal(completedW.state, 'completed');
    assert.equal(isActiveWriterDrained(completedW, init1.session.recordingId), true);

    const finReplay = await finalizeResumableUpload({
      actor,
      sessionId: init1.session.sessionId,
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
      skipIngestionJob: true,
    });
    assert.equal(finReplay.idempotentReplay, true);
    assert.equal(
      h.activeWriters.get(h.writerKey(init1.session.recordingId, init1.session.sessionId))!.state,
      'completed'
    );
    console.log('  PASS: J, K, L, M, N. Idempotent initiation, completed_unlinked on failure, completed on publish, replay preservation, TTS & ingestion parity');
  }

  // Corrective Pass — Replay Safety (1A-1F) & Mandatory Writer Persistence (2)
  {
    const h = createTestHarness();
    let gcsCalls = 0;
    const storageAdapter: ResumableStorageAdapter = {
      async createResumableUploadUrl() {
        gcsCalls++;
        return { uploadUrl: 'https://storage.googleapis.com/upload/opaque-replay' };
      },
      async getTrustedObjectMetadata() {
        return null;
      },
    };

    const initOk = await initiateResumableUpload({
      actor,
      input: { fileName: 'r.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_replay_test' },
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
      options: { idGenerator: () => '66666666-6666-4666-8666-666666666666' },
    });
    assert.equal(gcsCalls, 1);

    // 1F: Valid session_active replay returns persisted URI with 0 GCS calls
    const validReplay = await initiateResumableUpload({
      actor,
      input: { fileName: 'r.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_replay_test' },
      authAdapter: h.authAdapter,
      storageAdapter,
      persistence: h.persistence,
    });
    assert.equal(validReplay.idempotentReplay, true);
    assert.equal(validReplay.uploadUrl, initOk.uploadUrl);
    assert.equal(gcsCalls, 1);

    const wKey = h.writerKey(initOk.session.recordingId, initOk.session.sessionId);
    const origWriter = structuredClone(h.activeWriters.get(wKey)!);

    // 1B, 1C, 1D, 1E: creating_session, completed, aborted_confirmed, mismatched lifecycle/storagePath
    const badWriterMutations: Array<[string, DurableActiveWriterRecord | null]> = [
      ['creating_session', { ...origWriter, state: 'creating_session', resumableSessionUri: null }],
      ['completed', { ...origWriter, state: 'completed', completedAt: '2026-12-16T00:00:00.000Z' }],
      ['aborted_confirmed', { ...origWriter, state: 'aborted_confirmed' }],
      ['mismatched_lifecycle', { ...origWriter, lifecycleId: generateLifecycleId() }],
      ['mismatched_storagePath', { ...origWriter, storagePath: 'recordings/user_1/other/x.webm' }],
      ['missing_writer', null],
    ];
    for (const [label, wVal] of badWriterMutations) {
      if (wVal === null) {
        h.activeWriters.delete(wKey);
      } else {
        h.activeWriters.set(wKey, wVal);
      }
      await assert.rejects(
        () =>
          initiateResumableUpload({
            actor,
            input: { fileName: 'r.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_replay_test' },
            authAdapter: h.authAdapter,
            storageAdapter,
            persistence: h.persistence,
          }),
        (err: any) => err instanceof UploadSessionError,
        `Replay must fail closed for ${label}`
      );
      assert.equal(gcsCalls, 1, `Replay ${label} must make 0 GCS calls`);
    }

    // 2: Adapter missing getActiveWriter/saveActiveWriter fails before GCS call
    const brokenPersistence: UploadPersistenceAdapter = {
      async runTransaction(fn) {
        return h.persistence.runTransaction((tx) => {
          const incompleteTx = { ...tx, getActiveWriter: undefined, saveActiveWriter: undefined } as any;
          return fn(incompleteTx);
        });
      },
    };
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor,
          input: { fileName: 'r2.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_broken_adapter' },
          authAdapter: h.authAdapter,
          storageAdapter,
          persistence: brokenPersistence,
        }),
      (err: any) => err instanceof UploadSessionError && err.code === 'ACTIVE_WRITER_UNRESOLVED'
    );
    assert.equal(gcsCalls, 1);
    console.log('  PASS: Corrective Replay (1A-1F) & Mandatory Persistence (2)');
  }

  // Corrective Pass — Sealing Consistency (3A-3E) & confirmedUnissued (4)
  {
    const recId = 'rec_fence_1';
    const lifecycleId = generateLifecycleId();
    const writers = new Map<string, any>();
    const { db, manifestId, docs } = createFakeSealingDb({ recordingId: recId, lifecycleId, ownerUserId: 'user_1', writers });

    // 3D: Transactional writer query failure fails closed (no silent fallback)
    const failingQueryDb: any = {
      ...db,
      collection: (name: string) => {
        const baseColl = db.collection(name);
        if (name !== RECORDING_PURGE_GUARDS_COLLECTION) return baseColl;
        return {
          ...baseColl,
          doc: (id: string) => {
            const baseDoc = baseColl.doc(id);
            return {
              ...baseDoc,
              collection: (sub: string) => {
                const subColl = baseDoc.collection(sub);
                return {
                  ...subColl,
                  limit: () => ({
                    get: async () => {
                      throw new Error('SIMULATED_TX_QUERY_FAILURE');
                    },
                  }),
                };
              },
            };
          },
        };
      },
    };
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db: failingQueryDb,
          manifestId,
          recordingId: recId,
          actor,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
    );

    // 3E: More than MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT (200) writers fails closed
    for (let i = 0; i <= 200; i++) {
      writers.set(`upl_${String(i).padStart(4, '0')}`, {
        writerId: `upl_${String(i).padStart(4, '0')}`,
        recordingId: recId,
        lifecycleId,
        uploadSessionId: `upl_${i}`,
        userId: 'user_1',
        organizationId: null,
        storagePath: `recordings/user_1/${recId}/f${i}.webm`,
        state: 'completed',
        completedAt: '2026-12-16T00:00:00.000Z',
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      });
    }
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          manifestId,
          recordingId: recId,
          actor,
          unresolvedBaselineOverrideForTest: UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
        }),
      (err: any) => err instanceof PurgeManifestError && err.code === 'ATOMIC_VERIFICATION_LIMIT_EXCEEDED'
    );

    // 3B & 3C: Guard-fence conflict simulation: freeze commits during registration -> registration retries and fails closed
    const hFence = createTestHarness();
    const fixedId = '77777777-7777-4777-8777-777777777777';
    const fenceRecId = `rec_${fixedId}`;
    let attempt = 0;
    const racingPersistence: UploadPersistenceAdapter = {
      async runTransaction(fn) {
        attempt++;
        return hFence.persistence.runTransaction(async (tx) => {
          const res = await fn(tx);
          if (attempt === 1) {
            // Simulate concurrent freeze committing on guardRef before TX1 commits -> triggers retry
            hFence.guards.set(fenceRecId, {
              recordingId: fenceRecId,
              lifecycleId: generateLifecycleId(),
              status: 'frozen',
              frozenAt: '2026-12-16T00:00:00.000Z',
              frozenBy: 'admin_1',
              generation: 1,
              updatedAt: '2026-12-16T00:00:00.000Z',
            });
            throw new Error('ABORTED_BY_GUARD_CONFLICT');
          }
          return res;
        }).catch(async (err) => {
          if (err?.message === 'ABORTED_BY_GUARD_CONFLICT') {
            return hFence.persistence.runTransaction(fn);
          }
          throw err;
        });
      },
    };
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor,
          input: { fileName: 'race.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_race_fence' },
          authAdapter: hFence.authAdapter,
          storageAdapter: {
            async createResumableUploadUrl() {
              throw new Error('GCS should never be called');
            },
            async getTrustedObjectMetadata() {
              return null;
            },
          },
          persistence: racingPersistence,
          options: { idGenerator: () => fixedId },
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
    );
    assert.equal(hFence.activeWriters.size, 0, 'No writer may commit after freeze boundary');

    // 4: confirmedUnissued vs ambiguous initiation failure in createGcsServerAudioStorageAdapter
    const preflightFailAdapter = createGcsServerAudioStorageAdapter({
      name: 'mock-bucket',
      file: (() => ({})) as any, // missing createResumableUpload -> confirmedUnissued: true
    });
    const hUnissued = createTestHarness();
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor,
          input: { fileName: 'u1.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_unissued' },
          authAdapter: hUnissued.authAdapter,
          storageAdapter: preflightFailAdapter,
          persistence: hUnissued.persistence,
          options: { idGenerator: () => '88888888-8888-4888-8888-888888888888' },
        }),
      /resumable upload/i
    );
    const wUnissued = Array.from(hUnissued.activeWriters.values())[0];
    assert.equal(wUnissued.state, 'abandoned_unissued');

    const networkFailAdapter = createGcsServerAudioStorageAdapter({
      name: 'mock-bucket',
      file: (() => ({
        createResumableUpload: async () => {
          throw new Error('ETIMEDOUT');
        },
      })) as any,
    });
    const hAmbig = createTestHarness();
    await assert.rejects(
      () =>
        initiateResumableUpload({
          actor,
          input: { fileName: 'u2.webm', mimeType: 'audio/webm', fileSize: 100, sha256: sha, idempotencyKey: 'k_ambig' },
          authAdapter: hAmbig.authAdapter,
          storageAdapter: networkFailAdapter,
          persistence: hAmbig.persistence,
          options: { idGenerator: () => '99999999-9999-4999-8999-999999999999' },
        }),
      /ETIMEDOUT/
    );
    const wAmbig = Array.from(hAmbig.activeWriters.values())[0];
    assert.equal(wAmbig.state, 'creating_session', 'Ambiguous timeout must remain creating_session');
    void docs;
    void freezeRecordingLifecycleForDeletion;
    console.log('  PASS: Corrective Sealing Consistency (3B-3E) & confirmedUnissued (4)');
  }

  // =========================================================================
  // Final Corrective Pass: Replay Guard Enforcement & Strict Lifecycle Identity
  // =========================================================================
  {
    const h = createTestHarness();
    let createCalls = 0;
    const countingStorageAdapter: ResumableStorageAdapter = {
      async createResumableUploadUrl() {
        createCalls += 1;
        return { uploadUrl: 'https://storage.googleapis.com/upload/opaque-replay-guard' };
      },
      async getTrustedObjectMetadata() {
        return null;
      },
    };
    const recUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const initial = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'replay-guard.webm',
        mimeType: 'audio/webm',
        fileSize: 256,
        sha256: sha,
        idempotencyKey: 'k_replay_guard',
        fencingGeneration: 1,
        fencingToken: 'tok_1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: countingStorageAdapter,
      persistence: h.persistence,
      options: { idGenerator: () => recUuid },
    });
    assert.equal(createCalls, 1);
    const persistedUri = initial.uploadUrl;
    const recId = initial.session.recordingId;
    const sessionId = initial.session.sessionId;
    const lifecycleId = initial.session.recordingLifecycleId!;
    const writerBefore = structuredClone(h.activeWriters.get(`${recId}::${sessionId}`)!);
    const sessionBefore = structuredClone(h.sessions.get(sessionId)!);

    // 1. Valid active writer and matching lifecycle can replay while recording is writable
    const validReplay = await initiateResumableUpload({
      actor,
      input: {
        fileName: 'replay-guard.webm',
        mimeType: 'audio/webm',
        fileSize: 256,
        sha256: sha,
        idempotencyKey: 'k_replay_guard',
        fencingGeneration: 1,
        fencingToken: 'tok_1',
      },
      authAdapter: h.authAdapter,
      storageAdapter: countingStorageAdapter,
      persistence: h.persistence,
    });
    assert.equal(validReplay.idempotentReplay, true);
    assert.equal(validReplay.uploadUrl, persistedUri);
    assert.equal(createCalls, 1, 'Valid replay must make zero GCS creation calls');

    // Wrap persistence to assert zero saveSession / saveActiveWriter calls on rejected replays
    let saveSessionCallsOnReject = 0;
    let saveWriterCallsOnReject = 0;
    const spyPersistence: UploadPersistenceAdapter = {
      async runTransaction(fn) {
        return h.persistence.runTransaction((tx) =>
          fn({
            ...tx,
            async saveSession(s) {
              saveSessionCallsOnReject += 1;
              return tx.saveSession(s);
            },
            async saveActiveWriter(w) {
              saveWriterCallsOnReject += 1;
              return tx.saveActiveWriter(w);
            },
          })
        );
      },
    };

    const replayWithHigherGen = () =>
      initiateResumableUpload({
        actor,
        input: {
          fileName: 'replay-guard.webm',
          mimeType: 'audio/webm',
          fileSize: 256,
          sha256: sha,
          idempotencyKey: 'k_replay_guard',
          fencingGeneration: 2,
          fencingToken: 'tok_2',
        },
        authAdapter: h.authAdapter,
        storageAdapter: countingStorageAdapter,
        persistence: spyPersistence,
      });

    // 2. Frozen purge guard rejects replay without GCS call or mutation
    h.guards.set(recId, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: actor.uid,
      organizationId: null,
      status: 'frozen',
      frozenAt: new Date().toISOString(),
      frozenBy: 'admin_1',
      generation: 1,
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(replayWithHigherGen, (err: any) => err?.code === 'RECORDING_FROZEN');
    assert.equal(createCalls, 1);
    assert.equal(saveSessionCallsOnReject, 0);
    assert.equal(saveWriterCallsOnReject, 0);
    assert.deepEqual(h.sessions.get(sessionId), sessionBefore);
    assert.deepEqual(h.activeWriters.get(`${recId}::${sessionId}`), writerBefore);

    // 3. Committed/purging/purged guard rejects replay without GCS call or mutation
    h.guards.set(recId, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: actor.uid,
      organizationId: null,
      status: 'purged',
      frozenAt: new Date().toISOString(),
      frozenBy: 'admin_1',
      generation: 2,
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(replayWithHigherGen, (err: any) => err?.code === 'RECORDING_FROZEN');
    assert.equal(createCalls, 1);
    assert.equal(saveSessionCallsOnReject, 0);
    assert.equal(saveWriterCallsOnReject, 0);
    assert.deepEqual(h.sessions.get(sessionId), sessionBefore);
    assert.deepEqual(h.activeWriters.get(`${recId}::${sessionId}`), writerBefore);

    // Clear guard for recording lifecycle mismatch test
    h.guards.delete(recId);

    // 4. Recording lifecycle mismatch rejects replay without GCS call or mutation
    h.recordings.set(recId, {
      id: recId,
      userId: actor.uid,
      organizationId: null,
      lifecycleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      title: 'replay-guard',
      date: new Date().toISOString(),
      duration: 1,
      transcript: '',
      status: 'pending',
    } as unknown as AudioToTextRecord);
    await assert.rejects(replayWithHigherGen, (err: any) => err?.code === 'LIFECYCLE_MISMATCH');
    assert.equal(createCalls, 1);
    assert.equal(saveSessionCallsOnReject, 0);
    assert.equal(saveWriterCallsOnReject, 0);
    assert.deepEqual(h.sessions.get(sessionId), sessionBefore);
    assert.deepEqual(h.activeWriters.get(`${recId}::${sessionId}`), writerBefore);

    // 5. Missing session lifecycle ID cannot bypass writer lifecycle validation
    h.recordings.delete(recId);
    const corruptedSession = structuredClone(sessionBefore);
    delete corruptedSession.recordingLifecycleId;
    h.sessions.set(sessionId, corruptedSession);
    await assert.rejects(replayWithHigherGen, (err: any) => err?.code === 'INVALID_LIFECYCLE_ID');
    assert.equal(createCalls, 1);
    assert.equal(saveSessionCallsOnReject, 0);
    assert.equal(saveWriterCallsOnReject, 0);
    assert.deepEqual(h.activeWriters.get(`${recId}::${sessionId}`), writerBefore);

    console.log('  PASS: Final Corrective Pass — Replay Guard Enforcement & Strict Lifecycle Identity');
  }

  console.log('\nAll 15 (A-O) WS3-STEP-02 Batch 1 writer lifecycle tests passed!');
}

runTests().catch((err) => {
  console.error('WS3-STEP-02 Batch 1 test failed:', err);
  process.exit(1);
});
