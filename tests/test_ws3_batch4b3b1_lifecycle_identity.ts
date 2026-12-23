import assert from 'node:assert/strict';
import {
  assertValidLifecycleId,
  generateLifecycleId,
  isValidLifecycleId,
  migrateLegacyRecordingLifecycleIds,
  RecordingLifecycleError,
  resolveRecordingLifecycleForWrite,
} from '../lib/recordingLifecycleService.ts';
import { finalizeResumableUpload } from '../lib/uploadSessionService.ts';
import { createFirestoreUploadPersistenceAdapter } from '../lib/monitoredSourceFactory.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';

function createMockFirestore(initialDocs: Record<string, any> = {}, options?: {
  onBeforeTxGet?: (docId: string, docs: Map<string, any>) => void;
  failTxOnDocId?: string;
}) {
  const docs = new Map<string, any>(
    Object.entries(initialDocs).map(([k, v]) => [k, structuredClone(v)])
  );
  let writeCount = 0;

  const makeSnap = (id: string, data: any | undefined) => ({
    id,
    exists: data !== undefined,
    data: () => (data !== undefined ? structuredClone(data) : undefined),
  });

  const makeDocRef = (coll: string, id: string): any => {
    const path = `${coll}/${id}`;
    return {
      id,
      path,
      collection: (sub: string) => makeCollectionRef(`${path}/${sub}`),
      get: async () => makeSnap(id, docs.get(path)),
    };
  };

  const makeCollectionRef = (coll: string): any => ({
    doc: (id: string) => makeDocRef(coll, id),
    orderBy: (_field: string) => {
      let cursorId: string | null = null;
      let limitCount = Infinity;
      const queryObj: any = {
        startAfter: (id: string) => {
          cursorId = id;
          return queryObj;
        },
        limit: (n: number) => {
          limitCount = n;
          return queryObj;
        },
        get: async () => {
          const prefix = `${coll}/`;
          const entries = Array.from(docs.entries())
            .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
            .map(([k, v]) => ({ id: k.slice(prefix.length), data: v }))
            .sort((a, b) => a.id.localeCompare(b.id));
          const filtered = cursorId ? entries.filter((e) => e.id > cursorId!) : entries;
          const sliced = filtered.slice(0, limitCount);
          return {
            docs: sliced.map((e) => makeSnap(e.id, e.data)),
          };
        },
      };
      return queryObj;
    },
  });

  const db: any = {
    docs,
    getWriteCount: () => writeCount,
    collection: (coll: string) => makeCollectionRef(coll),
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const stagedWrites: Array<{ path: string; data: any; merge: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          if (options?.onBeforeTxGet) {
            options.onBeforeTxGet(ref.id, docs);
          }
          if (options?.failTxOnDocId && ref.id === options.failTxOnDocId) {
            throw new Error(`Simulated transaction failure for ${ref.id}`);
          }
          return makeSnap(ref.id, docs.get(ref.path));
        },
        set: (ref: any, data: any, opts?: { merge?: boolean }) => {
          stagedWrites.push({ path: ref.path, data: structuredClone(data), merge: Boolean(opts?.merge) });
        },
        update: (ref: any, data: any) => {
          stagedWrites.push({ path: ref.path, data: structuredClone(data), merge: true });
        },
      };
      const result = await fn(tx);
      for (const w of stagedWrites) {
        writeCount++;
        if (w.merge) {
          const existing = docs.get(w.path) || {};
          docs.set(w.path, { ...existing, ...w.data });
        } else {
          docs.set(w.path, w.data);
        }
      }
      return result;
    },
  };
  return db;
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running Batch 4B.3b.1 Recording Lifecycle Identity & Migration Tests...');

  // 1. New recording receives a UUIDv4 lifecycle ID via finalizeResumableUpload
  await test('1. New recording receives a UUIDv4 lifecycleId', async () => {
    const nowIso = '2026-12-14T10:00:00.000Z';
    const db = createMockFirestore();
    const uploadAdapter = createFirestoreUploadPersistenceAdapter(db);
    const session: any = {
      sessionId: 'sess_1',
      recordingId: 'rec_new_1',
      userId: 'u1',
      organizationId: null,
      expectedFileName: 'audio.webm',
      expectedMimeType: 'audio/webm',
      expectedFileSize: 1024,
      expectedSha256: 'a'.repeat(64),
      storagePath: 'recordings/u1/rec_new_1/audio.webm',
      state: 'initiated',
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: '2026-12-14T12:00:00.000Z',
    };
    db.docs.set('uploadSessions/sess_1', session);

    const res = await finalizeResumableUpload({
      actor: { uid: 'u1', email: 'u1@example.com' } as any,
      sessionId: 'sess_1',
      now: nowIso,
      authAdapter: {
        canAccessProject: async () => true,
        canAccessRecording: async () => true,
        resolveAuthoritativeOrgId: async () => null,
      } as any,
      storageAdapter: {
        getTrustedObjectMetadata: async () => ({
          exists: true,
          storagePath: session.storagePath,
          size: 1024,
          contentType: 'audio/webm',
          generation: '1',
          sha256: 'a'.repeat(64),
        }),
      } as any,
      persistence: uploadAdapter,
    });

    assert.equal(isValidLifecycleId(res.recording.lifecycleId), true);
    const stored = db.docs.get('recordings/rec_new_1');
    assert.equal(stored.lifecycleId, res.recording.lifecycleId);
  });

  // 2. Caller-supplied recording ID does not cause an existing lifecycle to be overwritten
  await test('2. Caller-supplied recordingId cannot overwrite an existing lifecycle', async () => {
    const existingLifecycle = generateLifecycleId();
    const nowIso = '2026-12-14T10:00:00.000Z';
    const db = createMockFirestore({
      'recordings/rec_existing': {
        id: 'rec_existing',
        userId: 'u1',
        lifecycleId: existingLifecycle,
        fileName: 'original.webm',
      },
      'uploadSessions/sess_collide': {
        sessionId: 'sess_collide',
        recordingId: 'rec_existing',
        userId: 'u1',
        organizationId: null,
        expectedFileName: 'overwrite.webm',
        expectedMimeType: 'audio/webm',
        expectedFileSize: 2048,
        expectedSha256: 'b'.repeat(64),
        storagePath: 'recordings/u1/rec_existing/overwrite.webm',
        state: 'initiated',
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt: '2026-12-14T12:00:00.000Z',
      },
    });
    const uploadAdapter = createFirestoreUploadPersistenceAdapter(db);

    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: { uid: 'u1', email: 'u1@example.com' } as any,
          sessionId: 'sess_collide',
          now: nowIso,
          authAdapter: {
            canAccessProject: async () => true,
            canAccessRecording: async () => true,
            resolveAuthoritativeOrgId: async () => null,
          } as any,
          storageAdapter: {
            getTrustedObjectMetadata: async () => ({
              exists: true,
              storagePath: 'recordings/u1/rec_existing/overwrite.webm',
              size: 2048,
              contentType: 'audio/webm',
              generation: '2',
              sha256: 'b'.repeat(64),
            }),
          } as any,
          persistence: uploadAdapter,
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_ALREADY_EXISTS'
    );
    assert.equal(db.docs.get('recordings/rec_existing').lifecycleId, existingLifecycle);
  });

  // 3. Recreated recording ID receives a different lifecycle ID
  await test('3. Recreated recordingId receives a distinct lifecycleId', () => {
    const firstLifecycle = resolveRecordingLifecycleForWrite(null, { id: 'rec_reused' }, { allowCreate: true });
    assert.equal(isValidLifecycleId(firstLifecycle), true);
    // Simulate deletion (!existing) and recreation with same recordingId
    const secondLifecycle = resolveRecordingLifecycleForWrite(null, { id: 'rec_reused' }, { allowCreate: true });
    assert.equal(isValidLifecycleId(secondLifecycle), true);
    assert.notEqual(secondLifecycle, firstLifecycle);
  });

  // 4. Ordinary recording updates preserve lifecycle identity
  await test('4. Ordinary recording updates preserve lifecycleId across adapters', async () => {
    const originalLifecycle = generateLifecycleId();
    const db = createMockFirestore({
      'recordings/rec_upd': {
        id: 'rec_upd',
        userId: 'u1',
        lifecycleId: originalLifecycle,
        status: 'processing',
        createdAt: '2026-12-14T00:00:00.000Z',
      },
    });

    const ingAdapter = createFirestoreIngestionJobPersistenceAdapter(db);
    await ingAdapter.runTransaction(async (tx) => {
      const rec = await tx.getRecording('rec_upd');
      assert.ok(rec);
      // Even if an update omits lifecycleId via partial object, adapter preserves it
      const partialWithoutLifecycle: any = { ...rec, status: 'completed' };
      delete partialWithoutLifecycle.lifecycleId;
      await tx.saveRecording(partialWithoutLifecycle);
    });
    assert.equal(db.docs.get('recordings/rec_upd').lifecycleId, originalLifecycle);
    assert.equal(db.docs.get('recordings/rec_upd').status, 'completed');
  });

  // 5. Object spreads and partial updates cannot replace an existing lifecycle ID
  await test('5. Object spreads cannot replace an existing lifecycleId', async () => {
    const originalLifecycle = generateLifecycleId();
    const forgedLifecycle = generateLifecycleId();
    const db = createMockFirestore({
      'recordings/rec_imm': {
        id: 'rec_imm',
        userId: 'u1',
        lifecycleId: originalLifecycle,
        createdAt: '2026-12-14T00:00:00.000Z',
      },
    });
    const uploadAdapter = createFirestoreUploadPersistenceAdapter(db);

    await assert.rejects(
      () =>
        uploadAdapter.runTransaction(async (tx) => {
          const rec = await tx.getRecording('rec_imm');
          assert.ok(rec);
          await tx.saveRecording({ ...rec, lifecycleId: forgedLifecycle });
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_ID_IMMUTABLE'
    );
    assert.equal(db.docs.get('recordings/rec_imm').lifecycleId, originalLifecycle);

    // Ordinary update to a legacy recording without lifecycleId must NOT fabricate one
    const legacyResolved = resolveRecordingLifecycleForWrite(
      { id: 'rec_legacy_upd', status: 'pending' },
      { id: 'rec_legacy_upd', status: 'completed' },
      { allowCreate: false }
    );
    assert.equal(legacyResolved, undefined);

    // Ordinary update attempting to assign a UUIDv4 to a legacy recording must be rejected
    assert.throws(
      () =>
        resolveRecordingLifecycleForWrite(
          { id: 'rec_legacy_upd', status: 'pending' },
          { id: 'rec_legacy_upd', status: 'completed', lifecycleId: forgedLifecycle },
          { allowCreate: false }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_ID_MIGRATION_ONLY'
    );

    assert.throws(
      () => assertValidLifecycleId('not-a-uuid'),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'INVALID_LIFECYCLE_ID'
    );
  });

  // 5b. Missing transaction-local getRecording() read & legacy assignment rejected in both adapters
  await test('5b. Missing tx-local read and legacy lifecycleId assignment rejected in both adapters', async () => {
    const forgedLifecycle = generateLifecycleId();
    const db = createMockFirestore({
      'recordings/rec_legacy_adapter': {
        id: 'rec_legacy_adapter',
        userId: 'u1',
        status: 'processing',
        createdAt: '2026-12-14T00:00:00.000Z',
      },
    });
    const uploadAdapter = createFirestoreUploadPersistenceAdapter(db);
    const ingAdapter = createFirestoreIngestionJobPersistenceAdapter(db);

    // Missing tx-local getRecording() read fails closed in upload adapter
    await assert.rejects(
      () =>
        uploadAdapter.runTransaction(async (tx) => {
          await tx.saveRecording({ id: 'rec_no_read_1', userId: 'u1' } as any);
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'MISSING_TRANSACTION_READ'
    );

    // Missing tx-local getRecording() read fails closed in ingestion adapter
    await assert.rejects(
      () =>
        ingAdapter.runTransaction(async (tx) => {
          await tx.saveRecording({ id: 'rec_no_read_2', userId: 'u1' } as any);
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'MISSING_TRANSACTION_READ'
    );

    // Assigning UUIDv4 to existing legacy recording via upload adapter fails closed
    await assert.rejects(
      () =>
        uploadAdapter.runTransaction(async (tx) => {
          const rec = await tx.getRecording('rec_legacy_adapter');
          assert.ok(rec);
          await tx.saveRecording({ ...rec, lifecycleId: forgedLifecycle });
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_ID_MIGRATION_ONLY'
    );

    // Assigning UUIDv4 to existing legacy recording via ingestion adapter fails closed
    await assert.rejects(
      () =>
        ingAdapter.runTransaction(async (tx) => {
          const rec = await tx.getRecording('rec_legacy_adapter');
          assert.ok(rec);
          await tx.saveRecording({ ...rec, lifecycleId: forgedLifecycle });
        }),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_ID_MIGRATION_ONLY'
    );
    assert.equal(db.docs.get('recordings/rec_legacy_adapter').lifecycleId, undefined);
  });

  // 6 & 7. Migration: missing lifecycleId receives UUIDv4; existing valid remains unchanged
  await test('6 & 7. Migration assigns UUIDv4 to missing and preserves existing valid lifecycleId', async () => {
    const validExisting = generateLifecycleId();
    const db = createMockFirestore({
      'recordings/rec_a': { id: 'rec_a', fileName: 'legacy.mp3', userId: 'u1' },
      'recordings/rec_b': { id: 'rec_b', fileName: 'current.mp3', userId: 'u1', lifecycleId: validExisting },
    });

    const res = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
    assert.equal(res.examined, 2);
    assert.equal(res.eligible, 1);
    assert.equal(res.migrated, 1);
    assert.equal(res.skipped, 1);
    assert.equal(res.failed, 0);
    assert.equal(isValidLifecycleId(db.docs.get('recordings/rec_a').lifecycleId), true);
    assert.equal(db.docs.get('recordings/rec_b').lifecycleId, validExisting);
  });

  // 8. Concurrent migration attempts cannot overwrite each other
  await test('8. Concurrent migration attempts cannot overwrite each other', async () => {
    const winnerLifecycle = generateLifecycleId();
    const db = createMockFirestore(
      {
        'recordings/rec_race': { id: 'rec_race', userId: 'u1' },
      },
      {
        onBeforeTxGet: (docId, map) => {
          if (docId === 'rec_race') {
            const cur = map.get('recordings/rec_race');
            if (cur && !cur.lifecycleId) {
              // Simulate another concurrent worker winning the transaction first
              map.set('recordings/rec_race', { ...cur, lifecycleId: winnerLifecycle });
            }
          }
        },
      }
    );

    const res = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
    assert.equal(res.examined, 1);
    assert.equal(res.eligible, 1);
    assert.equal(res.migrated, 0);
    assert.equal(res.skipped, 1);
    assert.equal(db.docs.get('recordings/rec_race').lifecycleId, winnerLifecycle);
  });

  // 9. Retry after interruption is idempotent
  await test('9. Retry after interruption is idempotent', async () => {
    const db = createMockFirestore({
      'recordings/rec_1': { id: 'rec_1', userId: 'u1' },
      'recordings/rec_2': { id: 'rec_2', userId: 'u1' },
    });

    const firstRun = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
    assert.equal(firstRun.migrated, 2);
    const lc1 = db.docs.get('recordings/rec_1').lifecycleId;
    const lc2 = db.docs.get('recordings/rec_2').lifecycleId;

    const retryRun = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
    assert.equal(retryRun.migrated, 0);
    assert.equal(retryRun.skipped, 2);
    assert.equal(db.docs.get('recordings/rec_1').lifecycleId, lc1);
    assert.equal(db.docs.get('recordings/rec_2').lifecycleId, lc2);
  });

  // 10. Pagination handles bounded processing
  await test('10. Pagination handles bounded processing', async () => {
    const db = createMockFirestore({
      'recordings/rec_01': { id: 'rec_01' },
      'recordings/rec_02': { id: 'rec_02' },
      'recordings/rec_03': { id: 'rec_03' },
    });

    const page1 = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 2 });
    assert.equal(page1.examined, 2);
    assert.equal(page1.migrated, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, 'rec_02');
    assert.equal(db.docs.get('recordings/rec_03').lifecycleId, undefined);

    const page2 = await migrateLegacyRecordingLifecycleIds(db, {
      batchSize: 2,
      startAfterId: page1.nextCursor,
    });
    assert.equal(page2.examined, 1);
    assert.equal(page2.migrated, 1);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, null);
    assert.equal(isValidLifecycleId(db.docs.get('recordings/rec_03').lifecycleId), true);
  });

  // 11. Dry-run makes no writes
  await test('11. Dry-run makes no writes', async () => {
    const db = createMockFirestore({
      'recordings/rec_dry': { id: 'rec_dry', fileName: 'secret-meeting.mp3' },
    });

    const res = await migrateLegacyRecordingLifecycleIds(db, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.eligible, 1);
    assert.equal(res.migrated, 0);
    assert.equal(db.getWriteCount(), 0);
    assert.equal(db.docs.get('recordings/rec_dry').lifecycleId, undefined);
  });

  // 12 & 13. Malformed identity is reported rather than silently replaced; failed migration does not corrupt fields
  await test('12 & 13. Malformed identity reported and failed tx preserves unrelated fields', async () => {
    const db = createMockFirestore(
      {
        'recordings/rec_bad': { id: 'rec_bad', lifecycleId: 'not-a-uuid', fileName: 'keep.mp3', userId: 'u1' },
        'recordings/rec_txfail': { id: 'rec_txfail', fileName: 'sensitive-title.mp3', transcript: [{ text: 'secret' }], userId: 'u1' },
      },
      { failTxOnDocId: 'rec_txfail' }
    );

    const res = await migrateLegacyRecordingLifecycleIds(db, { batchSize: 10 });
    assert.equal(res.failed, 2);
    assert.equal(res.migrated, 0);
    assert.equal(res.failures[0].code, 'MALFORMED_LIFECYCLE_ID');
    assert.equal(res.failures[1].code, 'MIGRATION_TX_FAILED');
    // Unrelated fields preserved and no sensitive transcript content leaked in diagnostics
    assert.equal(db.docs.get('recordings/rec_bad').lifecycleId, 'not-a-uuid');
    assert.equal(db.docs.get('recordings/rec_bad').fileName, 'keep.mp3');
    assert.equal(db.docs.get('recordings/rec_txfail').fileName, 'sensitive-title.mp3');
    assert.equal(JSON.stringify(res.failures).includes('secret'), false);
  });

  console.log(`\nAll ${passed} Batch 4B.3b.1 tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 4B.3b.1 test failed:', err);
  process.exit(1);
});
