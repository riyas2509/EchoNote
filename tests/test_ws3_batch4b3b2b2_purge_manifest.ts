/**
 * Batch 4B.3b.2b (Sub-batch 2b.2, Corrective Pass 2) — Durable Purge Manifest Unit & Regression Tests
 */

import assert from 'node:assert/strict';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
} from '../lib/recordingLifecycleService.ts';
import {
  acquirePurgeExecutionLease,
  initializeDurablePurgeExecution,
  PurgeExecutionError,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  appendManifestInventoryPage,
  buildRecordingPurgeManifestInventory,
  computeInitialRollingPageSetHash,
  generatePurgeManifestId,
  initializePurgeManifest,
  isValidPurgeManifestRecord,
  PROBEABLE_UNRESOLVED_CATEGORIES,
  PurgeManifestError,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  sealPurgeManifest,
  UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
  verifyAndRecordUnresolvedCategoryExclusion,
  verifyPersistedExclusionProofs,
} from '../lib/recordingPurgeManifestService.ts';
import {
  placeLegalHoldTransactionally,
  releaseLegalHoldTransactionally,
  type RetentionActorContext,
} from '../lib/retentionPolicyService.ts';

class MockDocSnapshot {
  constructor(
    public readonly id: string,
    public readonly ref: MockDocRef,
    private readonly _data: Record<string, any> | undefined
  ) {}
  get exists(): boolean {
    return this._data !== undefined;
  }
  data(): Record<string, any> | undefined {
    return this._data ? structuredClone(this._data) : undefined;
  }
}

class MockDocRef {
  constructor(
    public readonly db: MockFirestore,
    public readonly path: string
  ) {}
  get id(): string {
    const parts = this.path.split('/');
    return parts[parts.length - 1];
  }
  collection(subName: string): MockCollectionRef {
    return new MockCollectionRef(this.db, `${this.path}/${subName}`);
  }
  async get(): Promise<MockDocSnapshot> {
    return new MockDocSnapshot(this.id, this, this.db.store.get(this.path));
  }
}

class MockQuery {
  constructor(
    private readonly db: MockFirestore,
    private readonly collectionPath: string,
    private readonly filters: Array<{ field: string; value: unknown }> = [],
    private readonly limitCount: number | null = null,
    private readonly startAfterKey: string | null = null,
    private readonly isCollectionGroup = false
  ) {}
  where(field: string, op: string, value: unknown): MockQuery {
    assert.equal(op, '==');
    return new MockQuery(
      this.db,
      this.collectionPath,
      [...this.filters, { field, value }],
      this.limitCount,
      this.startAfterKey,
      this.isCollectionGroup
    );
  }
  orderBy(_field: unknown, _dir?: string): MockQuery {
    return this;
  }
  startAfter(docOrId: any): MockQuery {
    const key =
      typeof docOrId === 'string'
        ? docOrId
        : this.isCollectionGroup
          ? docOrId?.ref?.path
          : docOrId?.id;
    return new MockQuery(
      this.db,
      this.collectionPath,
      this.filters,
      this.limitCount,
      key ?? null,
      this.isCollectionGroup
    );
  }
  limit(n: number): MockQuery {
    return new MockQuery(
      this.db,
      this.collectionPath,
      this.filters,
      n,
      this.startAfterKey,
      this.isCollectionGroup
    );
  }
  async get(): Promise<{ docs: MockDocSnapshot[]; empty: boolean }> {
    const matched: MockDocSnapshot[] = [];
    if (this.isCollectionGroup) {
      for (const [path, data] of this.db.store.entries()) {
        const parts = path.split('/');
        if (parts.length < 2 || parts[parts.length - 2] !== this.collectionPath) continue;
        const id = parts[parts.length - 1];
        if (!this.filters.every((f) => data[f.field] === f.value)) continue;
        matched.push(new MockDocSnapshot(id, new MockDocRef(this.db, path), data));
      }
      matched.sort((a, b) => a.ref.path.localeCompare(b.ref.path));
    } else {
      const prefix = `${this.collectionPath}/`;
      for (const [path, data] of this.db.store.entries()) {
        if (!path.startsWith(prefix)) continue;
        const remainder = path.slice(prefix.length);
        if (remainder.includes('/')) continue;
        if (!this.filters.every((f) => data[f.field] === f.value)) continue;
        matched.push(new MockDocSnapshot(remainder, new MockDocRef(this.db, path), data));
      }
      matched.sort((a, b) => a.id.localeCompare(b.id));
    }
    let sliced = matched;
    if (this.startAfterKey !== null) {
      const idx = sliced.findIndex((d) =>
        (this.isCollectionGroup ? d.ref.path : d.id) > this.startAfterKey!
      );
      sliced = idx === -1 ? [] : sliced.slice(idx);
    }
    if (this.limitCount !== null) {
      sliced = sliced.slice(0, this.limitCount);
    }
    return { docs: sliced, empty: sliced.length === 0 };
  }
}

class MockCollectionRef {
  constructor(
    public readonly db: MockFirestore,
    public readonly path: string
  ) {}
  doc(id?: string): MockDocRef {
    const resolvedId = id ?? `auto_${++this.db.autoSeq}`;
    return new MockDocRef(this.db, `${this.path}/${resolvedId}`);
  }
  where(field: string, op: string, value: unknown): MockQuery {
    return new MockQuery(this.db, this.path).where(field, op, value);
  }
  orderBy(field: unknown, dir?: string): MockQuery {
    return new MockQuery(this.db, this.path).orderBy(field, dir);
  }
  limit(n: number): MockQuery {
    return new MockQuery(this.db, this.path).limit(n);
  }
  async get(): Promise<{ docs: MockDocSnapshot[]; empty: boolean }> {
    return new MockQuery(this.db, this.path).get();
  }
}

class MockFirestore {
  public store = new Map<string, Record<string, any>>();
  public autoSeq = 0;
  public failCollectionGroup = false;

  collection(name: string): MockCollectionRef {
    return new MockCollectionRef(this, name);
  }

  doc(path: string): MockDocRef {
    return new MockDocRef(this, path);
  }

  collectionGroup(name: string): MockQuery {
    if (this.failCollectionGroup) {
      return {
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              get: async () => {
                throw new Error('FAILED_PRECONDITION: collectionGroup index missing');
              },
            }),
          }),
          limit: () => ({
            get: async () => {
              throw new Error('FAILED_PRECONDITION: collectionGroup index missing');
            },
          }),
        }),
      } as any;
    }
    return new MockQuery(this, name, [], null, null, true);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const stagedSets = new Map<string, { data: Record<string, any>; merge?: boolean }>();
    let wrote = false;
    const tx = {
      get: async (target: MockDocRef | MockCollectionRef | MockQuery) => {
        if (wrote) {
          throw new Error('FIRESTORE_TX_VIOLATION: Reads must occur before writes.');
        }
        if (target instanceof MockDocRef) {
          return new MockDocSnapshot(target.id, target, this.store.get(target.path));
        }
        return target.get();
      },
      set: (docRef: MockDocRef, data: Record<string, any>, options?: { merge?: boolean }) => {
        wrote = true;
        stagedSets.set(docRef.path, { data: structuredClone(data), merge: options?.merge });
      },
      update: (docRef: MockDocRef, data: Record<string, any>) => {
        wrote = true;
        const base = stagedSets.get(docRef.path)?.data ?? this.store.get(docRef.path);
        if (!base) throw new Error(`NOT_FOUND: ${docRef.path}`);
        stagedSets.set(docRef.path, { data: structuredClone({ ...base, ...data }), merge: true });
      },
    };
    const res = await fn(tx);
    for (const [path, entry] of stagedSets.entries()) {
      if (entry.merge) {
        const existing = this.store.get(path) ?? {};
        this.store.set(path, { ...existing, ...entry.data });
      } else {
        this.store.set(path, entry.data);
      }
    }
    return res;
  }
}

function createMockBucket(paths: string[], opts?: { bucketName?: string; simulateBadPagination?: boolean }) {
  const sorted = [...paths].sort();
  return {
    name: opts?.bucketName ?? 'test-bucket',
    file: (p: string) => ({
      exists: async () => [sorted.includes(p)],
      getMetadata: async () => [{ generation: '1001' }],
    }),
    getFiles: async (qOpts: { prefix: string; maxResults?: number; pageToken?: string }) => {
      if (opts?.simulateBadPagination) {
        return [[], { pageToken: 'broken_token' }];
      }
      const matching = sorted.filter((p) => p.startsWith(qOpts.prefix));
      const startIdx = qOpts.pageToken ? Number(qOpts.pageToken) : 0;
      const max = qOpts.maxResults ?? 100;
      const slice = matching.slice(startIdx, startIdx + max).map((name) => ({
        name,
        metadata: { generation: '1001' },
      }));
      const nextIdx = startIdx + slice.length;
      const nextQuery = nextIdx < matching.length ? { pageToken: String(nextIdx) } : undefined;
      return [slice, nextQuery];
    },
  };
}

const orgAdmin: RetentionActorContext = {
  uid: 'admin_1',
  orgId: 'org_1',
  orgRole: 'org_admin',
};

async function setupFrozenExecution(
  db: MockFirestore,
  recId: string,
  lc: string,
  opts?: { orgId?: string | null; owner?: string; sourceAssociations?: any[] }
) {
  const owner = opts?.owner ?? 'member_1';
  const orgId = opts?.orgId !== undefined ? opts.orgId : 'org_1';
  db.store.set(`recordings/${recId}`, {
    id: recId,
    userId: owner,
    organizationId: orgId,
    lifecycleId: lc,
    legalHold: false,
    storagePath: orgId
      ? `orgs/${orgId}/recordings/${recId}/primary.webm`
      : `recordings/${owner}/${recId}/primary.webm`,
    sourceProvenance: { sourceId: 'src_1' },
    ...(opts?.sourceAssociations ? { sourceAssociations: opts.sourceAssociations } : {}),
  });
  await freezeRecordingLifecycleForDeletion({ db, recordingId: recId, expectedLifecycleId: lc, actorId: 'admin_1' });
  const initExec = await initializeDurablePurgeExecution({
    db,
    recordingId: recId,
    expectedLifecycleId: lc,
    actor: orgId ? orgAdmin : { uid: owner },
    authorizedMode: 'manual',
  });
  return initExec.execution;
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running Batch 4B.3b.2b (Sub-batch 2b.2 Corrective Pass 2) Unit & Regression Tests...');

  await test('1. Schema & exclusion proof security: fabricated proofs rejected, verifiable probes bound to manifest', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_ex_proof';
    await setupFrozenExecution(db, recId, lc);

    // Caller-supplied exclusionProofs rejected immediately
    await assert.rejects(
      () =>
        initializePurgeManifest({
          db,
          recordingId: recId,
          actor: orgAdmin,
          exclusionProofs: [{ category: 'upload_sessions_and_zoom_import_jobs' }],
        }),
      (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
    );

    const init = await initializePurgeManifest({
      db,
      recordingId: recId,
      actor: orgAdmin,
      requiredCategories: ['recording_metadata'],
    });

    // Previously unresolved categories are now resolved in DEFAULT_REQUIRED_MANIFEST_CATEGORIES
    assert.deepEqual([...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES], []);
    assert.equal(PROBEABLE_UNRESOLVED_CATEGORIES.size, 0);
    for (const resolvedCategory of [
      'project_activities_unindexed_recording_refs',
      'upload_sessions_and_zoom_import_jobs',
    ]) {
      await assert.rejects(
        () =>
          verifyAndRecordUnresolvedCategoryExclusion({
            db,
            manifestId: init.manifest.manifestId,
            recordingId: recId,
            category: resolvedCategory,
            actor: orgAdmin,
          }),
        (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
      );
    }

    // Tampering with persisted exclusionProofs fails sealPurgeManifest
    const mPath = `${RECORDING_PURGE_MANIFESTS_COLLECTION}/${init.manifest.manifestId}`;
    const origM = db.store.get(mPath)!;
    db.store.set(mPath, {
      ...origM,
      exclusionProofs: [{ category: 'upload_sessions_and_zoom_import_jobs', recordingId: 'other_rec' }],
    });
    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          manifestId: init.manifest.manifestId,
          recordingId: recId,
          actor: orgAdmin,
        }),
      (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
    );
  });

  await test('2. Bounded pagination across collectionGroup(contributions), nested parent/chunks, and compact O(1) cursors', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_bounded';
    await setupFrozenExecution(db, recId, lc);

    // 3 transcriptVersions each with 3 chunks (tests streaming 1 parent at a time without materializing parentIds)
    for (let v = 1; v <= 3; v++) {
      db.store.set(`recordings/${recId}/transcriptVersions/v${v}`, {
        version: v,
        recordingId: recId,
        recordingLifecycleId: lc,
      });
      for (let c = 1; c <= 3; c++) {
        db.store.set(`recordings/${recId}/transcriptVersions/v${v}/chunks/c${c}`, {
          index: c,
          recordingLifecycleId: lc,
        });
      }
    }

    // 5 canonical contributions across different monitoredSources (tests paginated collectionGroup('contributions'))
    for (let s = 1; s <= 5; s++) {
      db.store.set(`monitoredSources/src_cg_${s}/contributions/${recId}`, {
        id: `src_cg_${s}_${recId}`,
        sourceId: `src_cg_${s}`,
        recordingId: recId,
        organizationId: 'org_1',
        recordingLifecycleId: lc,
      });
    }

    const cursorLengths: number[] = [];
    const res = await buildRecordingPurgeManifestInventory({
      db,
      recordingId: recId,
      actor: orgAdmin,
      requiredCategories: ['transcript_version_chunks', 'source_intelligence_contributions'],
      pageSize: 2,
      onAfterPageAppended: async (manifest) => {
        for (const st of Object.values(manifest.categoryStates)) {
          if (st.cursor) {
            cursorLengths.push(st.cursor.length);
            assert.equal(st.cursor.includes('seenIds'), false);
            assert.equal(st.cursor.includes('parentIds'), false);
            assert.equal(st.cursor.includes('sourceIds'), false);
          }
        }
      },
    });

    assert.equal(res.sealed, true);
    assert.equal(res.manifest.categoryCounts.transcript_version_chunks, 9);
    assert.equal(res.manifest.categoryCounts.source_intelligence_contributions, 5);
    assert.ok(cursorLengths.length > 0);
    assert.ok(Math.max(...cursorLengths) < 200);
  });

  await test('3. Missing collectionGroup index fails closed & retryable failures preserve resumable state', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_cg_fail';
    await setupFrozenExecution(db, recId, lc);

    db.failCollectionGroup = true;
    await assert.rejects(
      () =>
        buildRecordingPurgeManifestInventory({
          db,
          recordingId: recId,
          actor: orgAdmin,
          requiredCategories: ['source_intelligence_contributions', 'audio_storage_objects'],
        }),
      (e: any) => e instanceof PurgeManifestError && e.code === 'RESOURCE_CATEGORY_INACCESSIBLE'
    );

    db.failCollectionGroup = false;
    const goodBucket = createMockBucket([`orgs/org_1/recordings/${recId}/primary.webm`]);
    const res = await buildRecordingPurgeManifestInventory({
      db,
      bucket: goodBucket,
      recordingId: recId,
      actor: orgAdmin,
      requiredCategories: ['source_intelligence_contributions', 'audio_storage_objects'],
    });
    assert.equal(res.sealed, true);
    assert.equal(res.manifest.categoryCounts.audio_storage_objects, 1);
  });

  await test('4. Atomic page-set commitment (rollingPageSetHash) & transition page tampering detection', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_commit';
    const exec = await setupFrozenExecution(db, recId, lc);

    const built = await buildRecordingPurgeManifestInventory({
      db,
      recordingId: recId,
      actor: orgAdmin,
      requiredCategories: ['recording_metadata'],
    });
    assert.equal(built.sealed, true);
    assert.notEqual(built.manifest.rollingPageSetHash, computeInitialRollingPageSetHash(built.manifest.manifestId));

    // Tamper with page_000001 AFTER sealing -> transitionDurablePurgeExecution reads page inside tx & rejects!
    const acqCommit = await acquirePurgeExecutionLease({
      db,
      recordingId: recId,
      actor: orgAdmin,
      workerId: 'test_worker_commit',
    });
    const leaseCommit = {
      workerId: 'test_worker_commit',
      leaseToken: acqCommit.lease.leaseToken,
      fencingGeneration: acqCommit.lease.fencingGeneration,
    };
    const p1Path = `${RECORDING_PURGE_MANIFESTS_COLLECTION}/${built.manifest.manifestId}/${RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION}/page_000001`;
    const origPage = db.store.get(p1Path)!;
    db.store.set(p1Path, { ...origPage, entries: [], entryCount: 0 });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: recId,
          executionId: exec.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: exec.generation,
          targetState: 'purging',
          actor: orgAdmin,
          lease: leaseCommit,
          manifest: built.manifestReference,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'INVALID_MANIFEST'
    );
    db.store.set(p1Path, origPage);

    // Even with untampered pages, a manifest marked purgeEligible=false / unresolvedCategories non-empty blocks transition
    const mPath = `${RECORDING_PURGE_MANIFESTS_COLLECTION}/${built.manifest.manifestId}`;
    const origManifest = db.store.get(mPath)!;
    db.store.set(mPath, {
      ...origManifest,
      purgeEligible: false,
      unresolvedCategories: ['project_activities_unindexed_recording_refs'],
    });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: recId,
          executionId: exec.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: exec.generation,
          targetState: 'purging',
          actor: orgAdmin,
          lease: leaseCommit,
          manifest: built.manifestReference,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'INVALID_MANIFEST'
    );
    db.store.set(mPath, origManifest);
  });

  await test('5. Race-safe sealing fence blocks concurrent append & legal hold during sealing releases fence cleanly', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_fence';
    await setupFrozenExecution(db, recId, lc);

    const built = await buildRecordingPurgeManifestInventory({
      db,
      recordingId: recId,
      actor: orgAdmin,
      requiredCategories: ['recording_metadata'],
      autoSeal: false,
    });

    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          manifestId: built.manifest.manifestId,
          recordingId: recId,
          actor: orgAdmin,
          onBeforeFinalSealCommit: async () => {
            await appendManifestInventoryPage({
              db,
              manifestId: built.manifest.manifestId,
              recordingId: recId,
              category: 'recording_metadata',
              pageId: 'page_000002',
              pageIndex: 2,
              entries: [],
              categoryCompleted: true,
              actor: orgAdmin,
            });
          },
        }),
      (e: any) => e instanceof PurgeManifestError && e.code === 'MANIFEST_SEALING_IN_PROGRESS'
    );

    await assert.rejects(
      () =>
        sealPurgeManifest({
          db,
          manifestId: built.manifest.manifestId,
          recordingId: recId,
          actor: orgAdmin,
          onBeforeFinalSealCommit: async () => {
            await placeLegalHoldTransactionally({
              db,
              recordingId: recId,
              expectedLifecycleId: lc,
              actor: orgAdmin,
              reason: 'Hold during seal',
            });
          },
        }),
      (e: any) => e instanceof PurgeManifestError && e.code === 'LEGAL_HOLD_ACTIVE'
    );

    await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Hold cleared',
    });
    const sealed = await sealPurgeManifest({
      db,
      manifestId: built.manifest.manifestId,
      recordingId: recId,
      actor: orgAdmin,
    });
    assert.equal(sealed.sealed, true);
    assert.equal(isValidPurgeManifestRecord(sealed.manifest, recId), true);
  });

  await test('6. Test-only unresolvedBaselineOverrideForTest cannot be activated in production or staging', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_prod_iso';
    await setupFrozenExecution(db, recId, lc);

    const built = await buildRecordingPurgeManifestInventory({
      db,
      recordingId: recId,
      actor: orgAdmin,
      requiredCategories: ['recording_metadata'],
      autoSeal: false,
    });

    const prevNodeEnv = process.env.NODE_ENV;
    const prevStaging = process.env.STAGING_ISOLATION_REQUIRED;
    const prevKService = process.env.K_SERVICE;
    const prevEmu = process.env.FIRESTORE_EMULATOR_HOST;
    const prevOverride = process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE;

    try {
      // Production mode with ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE=1 must still enforce the authoritative baseline
      process.env.NODE_ENV = 'production';
      process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE = '1';
      delete process.env.FIRESTORE_EMULATOR_HOST;

      await assert.rejects(
        () =>
          verifyAndRecordUnresolvedCategoryExclusion({
            db,
            manifestId: built.manifest.manifestId,
            recordingId: recId,
            category: 'upload_sessions_and_zoom_import_jobs',
            actor: orgAdmin,
            unresolvedBaselineOverrideForTest: ['upload_sessions_and_zoom_import_jobs'],
          }),
        (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
      );

      const sealed = await sealPurgeManifest({
        db,
        manifestId: built.manifest.manifestId,
        recordingId: recId,
        actor: orgAdmin,
        unresolvedBaselineOverrideForTest: ['upload_sessions_and_zoom_import_jobs'],
      });
      assert.deepEqual(sealed.manifest.unresolvedCategories, []);
      assert.equal(sealed.manifest.purgeEligible, true);

      // Staging mode also cannot activate override (disagreeing unresolvedCategories fails closed)
      process.env.NODE_ENV = 'test';
      process.env.STAGING_ISOLATION_REQUIRED = 'true';
      process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8088';
      assert.throws(
        () =>
          verifyPersistedExclusionProofs(
            { ...sealed.manifest, unresolvedCategories: ['upload_sessions_and_zoom_import_jobs'] },
            ['upload_sessions_and_zoom_import_jobs']
          ),
        (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
      );

      // Cloud Run (K_SERVICE) runtime also cannot activate override
      delete process.env.STAGING_ISOLATION_REQUIRED;
      process.env.K_SERVICE = 'echonote-api';
      assert.throws(
        () =>
          verifyPersistedExclusionProofs(
            { ...sealed.manifest, unresolvedCategories: ['upload_sessions_and_zoom_import_jobs'] },
            ['upload_sessions_and_zoom_import_jobs']
          ),
        (e: any) => e instanceof PurgeManifestError && e.code === 'INVALID_EXCLUSION_PROOF'
      );
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevStaging === undefined) delete process.env.STAGING_ISOLATION_REQUIRED;
      else process.env.STAGING_ISOLATION_REQUIRED = prevStaging;
      if (prevKService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevKService;
      if (prevEmu === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
      else process.env.FIRESTORE_EMULATOR_HOST = prevEmu;
      if (prevOverride === undefined) delete process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE;
      else process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE = prevOverride;
    }
  });

  console.log(`\nAll ${passed} Batch 4B.3b.2b (Sub-batch 2b.2 Corrective Pass 2) unit tests passed!`);
}

runTests().catch((err) => {
  console.error('Unit test suite failed:', err);
  process.exit(1);
});
