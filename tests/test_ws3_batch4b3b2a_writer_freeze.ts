/**
 * Batch 4B.3b.2a — Writer Freeze, Deletion Fence, Lifecycle Propagation & Failure Injection Tests
 *
 * Covers:
 * A. Unit tests:
 *    - Freeze creation, repeated freeze idempotency, lifecycle mismatch rejection,
 *      existing frozen guard rejection, missing recording rejection, missing lifecycle ID rejection,
 *      malformed guard rejection, recording ID reuse rejection, legacy job without lifecycle ID fails closed.
 * B. Transactional mock tests for every protected writer:
 *    - finalizeResumableUpload (creation + dedup linking + lifecycle propagation)
 *    - createOrEnqueueIngestionJob / acquireIngestionJobLease / completeIngestionJob / repairIngestionJobKeywordAnalysis / retryFailedIngestionJob
 *    - initStagingAttempt / writeStagedChunkBatch / publishTranscriptVersion
 *    - processManualTranscriptionKeywordsAndPersistence
 *    - indexPublishedRecordingIntelligence / rebuildMonitoredSourceIntelligence / completeDiscoveryWithPublicationGate
 *    - importZoomRecording / executeTranscriptionHandoff
 *    - processAudioUploadEvent (functions/index.ts)
 * D. Failure injection:
 *    - Guard document read failure, recording document read failure, transaction abort & retry,
 *      stale lifecycle identity, missing lifecycle identity, malformed guard state, partial worker execution before publication.
 */

import assert from 'node:assert/strict';
import {
  assertPurgeGuardAllowsWrite,
  assertRecordingIdCreatableOrWritable,
  assertRecordingLifecycleWritable,
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';
import { createFirestoreUploadPersistenceAdapter } from '../lib/monitoredSourceFactory.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createFirestoreTranscriptStagingAdapter } from '../lib/transcriptStagingFirestoreAdapter.ts';
import { finalizeResumableUpload } from '../lib/uploadSessionService.ts';
import {
  acquireIngestionJobLease,
  completeIngestionJob,
  createOrEnqueueIngestionJob,
  repairIngestionJobKeywordAnalysis,
  retryFailedIngestionJob,
} from '../lib/ingestionJobService.ts';
import { processManualTranscriptionKeywordsAndPersistence } from '../lib/manualTranscriptionService.ts';
import {
  indexPublishedRecordingIntelligence,
  rebuildMonitoredSourceIntelligence,
} from '../lib/folderIntelligenceService.ts';
import { completeDiscoveryWithPublicationGate } from '../lib/transcriptPublicationGate.ts';
import { executeTranscriptionHandoff } from '../lib/zoomRecordingImportService.ts';
import { createRecordingCommentTransactionally } from '../lib/recordingCommentService.ts';
import { detachRecordingFromDeletedProjectTransactionally } from '../lib/recordingLifecycleService.ts';

process.env.STORAGE_BUCKET = process.env.STORAGE_BUCKET || 'test-bucket';
const { processAudioUploadEvent } = await import('../functions/index.ts');

// ============================================================================
// Transactional In-Memory Firestore Mock (Supports real read-before-write & failure injection)
// ============================================================================

class MockDocSnapshot {
  constructor(
    public readonly id: string,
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
  collection(subPath: string): MockCollectionRef {
    return new MockCollectionRef(this.db, `${this.path}/${subPath}`);
  }
  async get(): Promise<MockDocSnapshot> {
    this.db.maybeThrowReadError(this.path);
    return new MockDocSnapshot(this.id, this.db.store.get(this.path));
  }
  async set(data: Record<string, any>, options?: { merge?: boolean }): Promise<void> {
    if (options?.merge) {
      const existing = this.db.store.get(this.path) || {};
      this.db.store.set(this.path, structuredClone({ ...existing, ...data }));
    } else {
      this.db.store.set(this.path, structuredClone(data));
    }
  }
  async update(data: Record<string, any>): Promise<void> {
    const existing = this.db.store.get(this.path);
    if (!existing) {
      throw new Error(`NOT_FOUND: ${this.path}`);
    }
    this.db.store.set(this.path, structuredClone({ ...existing, ...data }));
  }
}

class MockQuery {
  constructor(
    private readonly db: MockFirestore,
    private readonly basePath: string,
    private readonly filters: Array<{ field: string; op: string; value: any }> = []
  ) {}
  where(field: string, op: string, value: any): MockQuery {
    return new MockQuery(this.db, this.basePath, [...this.filters, { field, op, value }]);
  }
  orderBy(): MockQuery {
    return this;
  }
  limit(): MockQuery {
    return this;
  }
  async get(): Promise<{ empty: boolean; docs: MockDocSnapshot[] }> {
    const prefix = `${this.basePath}/`;
    const docs: MockDocSnapshot[] = [];
    for (const [k, v] of this.db.store.entries()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest.includes('/')) continue;
      let match = true;
      for (const f of this.filters) {
        if (f.op === '==' && v[f.field] !== f.value) match = false;
        if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(v[f.field]))) match = false;
      }
      if (match) {
        docs.push(new MockDocSnapshot(rest, v));
      }
    }
    return { empty: docs.length === 0, docs };
  }
}

class MockCollectionRef {
  constructor(
    public readonly db: MockFirestore,
    public readonly path: string
  ) {}
  doc(id?: string): MockDocRef {
    const docId = id ?? `auto_${++this.db.autoId}`;
    return new MockDocRef(this.db, `${this.path}/${docId}`);
  }
  where(field: string, op: string, value: any): MockQuery {
    return new MockQuery(this.db, this.path, [{ field, op, value }]);
  }
  async get(): Promise<{ empty: boolean; docs: MockDocSnapshot[] }> {
    return new MockQuery(this.db, this.path).get();
  }
}

class MockFirestore {
  public store = new Map<string, Record<string, any>>();
  public autoId = 0;
  public readFailures = new Map<string, Error>();
  public abortFirstTxOnce = false;
  public onBeforeTxCommit: (() => void) | null = null;
  public txAttempts = 0;

  maybeThrowReadError(path: string): void {
    for (const [pattern, err] of this.readFailures.entries()) {
      if (path.startsWith(pattern) || path === pattern) {
        throw err;
      }
    }
  }

  collection(name: string): MockCollectionRef {
    return new MockCollectionRef(this, name);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      this.txAttempts++;
      const stagedSets = new Map<string, { data: Record<string, any>; merge?: boolean }>();
      const stagedDeletes = new Set<string>();
      let wrote = false;

      const tx = {
        get: async (docRef: MockDocRef): Promise<MockDocSnapshot> => {
          if (wrote) {
            throw new Error('FIRESTORE_TX_VIOLATION: Reads must occur before writes in a transaction.');
          }
          this.maybeThrowReadError(docRef.path);
          return new MockDocSnapshot(docRef.id, this.store.get(docRef.path));
        },
        set: (docRef: MockDocRef, data: Record<string, any>, options?: { merge?: boolean }) => {
          wrote = true;
          stagedSets.set(docRef.path, { data: structuredClone(data), merge: options?.merge });
          stagedDeletes.delete(docRef.path);
        },
        update: (docRef: MockDocRef, data: Record<string, any>) => {
          wrote = true;
          const base = stagedSets.get(docRef.path)?.data ?? this.store.get(docRef.path);
          if (!base) {
            throw new Error(`NOT_FOUND: ${docRef.path}`);
          }
          stagedSets.set(docRef.path, { data: structuredClone({ ...base, ...data }), merge: true });
        },
        delete: (docRef: MockDocRef) => {
          wrote = true;
          stagedDeletes.add(docRef.path);
          stagedSets.delete(docRef.path);
        },
      };

      const result = await fn(tx);

      if (this.onBeforeTxCommit) {
        const hook = this.onBeforeTxCommit;
        this.onBeforeTxCommit = null;
        hook();
      }

      if (this.abortFirstTxOnce) {
        this.abortFirstTxOnce = false;
        continue; // Simulate Firestore transaction abort & retry
      }

      for (const [path, entry] of stagedSets.entries()) {
        if (entry.merge) {
          const existing = this.store.get(path) || {};
          this.store.set(path, structuredClone({ ...existing, ...entry.data }));
        } else {
          this.store.set(path, structuredClone(entry.data));
        }
      }
      for (const path of stagedDeletes) {
        this.store.delete(path);
      }
      return result;
    }
    throw new Error('ABORTED: Transaction exceeded max retries.');
  }
}

function makeSha256(fill: string): string {
  return fill.repeat(64);
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running Batch 4B.3b.2a Unit, Transactional Mock & Failure-Injection Tests...');

  // ============================================================================
  // A. UNIT TESTS: Authoritative Deletion Fence & Guard APIs
  // ============================================================================

  await test('A1. Freeze creation creates recordingPurgeGuards/{recordingId} and marks purgeState=pending', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    db.store.set('recordings/rec_a1', {
      id: 'rec_a1',
      userId: 'u1',
      lifecycleId: lcA,
      status: 'completed',
    });

    const res = await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: 'rec_a1',
      expectedLifecycleId: lcA,
      actorId: 'admin_1',
      reason: 'user_requested_delete',
      now: '2026-12-14T15:00:00.000Z',
    });

    assert.equal(res.frozen, true);
    assert.equal(res.alreadyFrozen, false);
    assert.equal(res.lifecycleId, lcA);
    assert.equal(res.guard.status, 'frozen');
    assert.equal(res.guard.generation, 1);
    assert.equal(res.guard.frozenBy, 'admin_1');
    assert.equal(db.store.get('recordings/rec_a1')?.purgeState, 'pending');
    assert.equal(db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_a1`)?.lifecycleId, lcA);
  });

  await test('A2. Repeated freeze is idempotent for the same lifecycle', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    db.store.set('recordings/rec_a2', {
      id: 'rec_a2',
      userId: 'u1',
      lifecycleId: lcA,
      status: 'completed',
    });

    const first = await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: 'rec_a2',
      actorId: 'admin_1',
      now: '2026-12-14T15:00:00.000Z',
    });
    const second = await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: 'rec_a2',
      expectedLifecycleId: lcA,
      actorId: 'admin_2',
      now: '2026-12-14T15:05:00.000Z',
    });

    assert.equal(first.alreadyFrozen, false);
    assert.equal(second.frozen, true);
    assert.equal(second.alreadyFrozen, true);
    assert.equal(second.guard.frozenBy, 'admin_1');
    assert.equal(second.guard.generation, 1);
  });

  await test('A3. Freeze rejects lifecycle mismatch, missing recording, missing lifecycleId, and malformed guard', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    const lcB = generateLifecycleId();

    await assert.rejects(
      () => freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_missing', actorId: 'u1' }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_NOT_FOUND'
    );

    db.store.set('recordings/rec_no_lc', { id: 'rec_no_lc', userId: 'u1' });
    await assert.rejects(
      () => freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_no_lc', actorId: 'u1' }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'MISSING_LIFECYCLE_ID'
    );

    db.store.set('recordings/rec_lc_a', { id: 'rec_lc_a', userId: 'u1', lifecycleId: lcA });
    await assert.rejects(
      () =>
        freezeRecordingLifecycleForDeletion({
          db,
          recordingId: 'rec_lc_a',
          expectedLifecycleId: lcB,
          actorId: 'u1',
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'LIFECYCLE_MISMATCH'
    );

    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_lc_a`, {
      recordingId: 'rec_lc_a',
      lifecycleId: lcA,
      status: 'bogus_status',
    });
    await assert.rejects(
      () => freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_lc_a', actorId: 'u1' }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'MALFORMED_PURGE_GUARD'
    );
  });

  await test('A4. Guard read APIs fail closed on frozen, mismatched, missing, malformed, and recording ID reuse', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    const lcB = generateLifecycleId();

    db.store.set('recordings/rec_guard', { id: 'rec_guard', userId: 'u1', lifecycleId: lcA });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_guard', actorId: 'u1' });

    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          assertRecordingLifecycleWritable(tx, db, 'rec_guard', lcA)
        ),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );

    // Simulate recording document deletion while guard remains
    db.store.delete('recordings/rec_guard');
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          assertRecordingIdCreatableOrWritable(tx, db, 'rec_guard', lcB, { allowCreate: true })
        ),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_ID_REUSE_BLOCKED'
    );

    assert.throws(
      () => assertPurgeGuardAllowsWrite({ recordingId: 'rec_guard', lifecycleId: 'not-uuid' }, 'rec_guard'),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'MALFORMED_PURGE_GUARD'
    );
  });

  // ============================================================================
  // B. TRANSACTIONAL MOCK TESTS FOR PROTECTED WRITERS
  // ============================================================================

  await test('B1. Upload finalization + dedup linking propagate recordingLifecycleId and block frozen/reused recordings', async () => {
    const db = new MockFirestore();
    const uploadPersistence = createFirestoreUploadPersistenceAdapter(db as any);
    const nowIso = '2026-12-14T15:10:00.000Z';
    const sha = makeSha256('a');

    db.store.set('uploadSessions/sess_1', {
      sessionId: 'sess_1',
      recordingId: 'rec_up_1',
      userId: 'u1',
      organizationId: null,
      projectId: null,
      expectedFileName: 'call.webm',
      expectedMimeType: 'audio/webm',
      expectedFileSize: 1024,
      expectedSha256: sha,
      storagePath: 'recordings/u1/rec_up_1/call.webm',
      idempotencyKey: 'k1',
      state: 'initiated',
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: '2026-12-14T18:00:00.000Z',
    });

    const res = await finalizeResumableUpload({
      actor: { uid: 'u1', email: 'u1@example.com' } as any,
      sessionId: 'sess_1',
      now: nowIso,
      authAdapter: {
        canAccessProject: async () => true,
        canAccessRecording: async () => true,
      },
      storageAdapter: {
        getTrustedObjectMetadata: async () => ({
          exists: true,
          storagePath: 'recordings/u1/rec_up_1/call.webm',
          size: 1024,
          contentType: 'audio/webm',
          generation: '1',
          sha256: sha,
        }),
      } as any,
      persistence: uploadPersistence,
    });

    const lcA = res.recording.lifecycleId!;
    assert.ok(lcA);
    assert.equal(res.session.recordingLifecycleId, lcA);

    // Freeze rec_up_1
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_up_1', actorId: 'admin_1' });

    // Dedup upload linking to frozen canonical recording must fail closed
    db.store.set('uploadSessions/sess_2', {
      sessionId: 'sess_2',
      recordingId: 'rec_up_2',
      userId: 'u1',
      organizationId: null,
      projectId: null,
      expectedFileName: 'call2.webm',
      expectedMimeType: 'audio/webm',
      expectedFileSize: 1024,
      expectedSha256: sha,
      storagePath: 'recordings/u1/rec_up_2/call2.webm',
      idempotencyKey: 'k2',
      state: 'initiated',
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: '2026-12-14T18:00:00.000Z',
    });

    await assert.rejects(
      () =>
        finalizeResumableUpload({
          actor: { uid: 'u1', email: 'u1@example.com' } as any,
          sessionId: 'sess_2',
          now: nowIso,
          authAdapter: {
            canAccessProject: async () => true,
            canAccessRecording: async () => true,
          },
          storageAdapter: {
            getTrustedObjectMetadata: async () => ({
              exists: true,
              storagePath: 'recordings/u1/rec_up_2/call2.webm',
              size: 1024,
              contentType: 'audio/webm',
              generation: '1',
              sha256: sha,
            }),
          } as any,
          persistence: uploadPersistence,
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );
    assert.equal(db.store.has('recordings/rec_up_2'), false);
  });

  await test('B2. Ingestion job, staging, publication, legacy-job fail-closed, and keyword repair enforcement', async () => {
    const db = new MockFirestore();
    const ingPersistence = createFirestoreIngestionJobPersistenceAdapter(db as any);
    const stagingAdapter = createFirestoreTranscriptStagingAdapter(db as any, {
      nowProvider: () => Date.parse('2026-12-14T15:20:00.000Z'),
    });
    const lcA = generateLifecycleId();
    const sha = makeSha256('b');
    const nowIso = '2026-12-14T15:20:00.000Z';

    db.store.set('recordings/rec_ing_1', {
      id: 'rec_ing_1',
      userId: 'u1',
      organizationId: null,
      lifecycleId: lcA,
      contentHash: sha,
      status: 'pending',
    });

    const uploadSession: any = {
      sessionId: 'sess_ing_1',
      recordingId: 'rec_ing_1',
      recordingLifecycleId: lcA,
      userId: 'u1',
      organizationId: null,
      state: 'verified',
      verifiedSha256: sha,
      expectedSha256: sha,
    };

    const { job } = await createOrEnqueueIngestionJob({
      actor: { uid: 'u1', email: 'u1@example.com' } as any,
      uploadSession,
      persistence: ingPersistence,
      queueAdapter: {
        provider: 'in_memory_mock',
        enqueueTask: async () => ({ taskName: 't1', verifiedLogicalTask: true }),
      },
      now: nowIso,
    });
    assert.equal(job.recordingLifecycleId, lcA);

    const leased = await acquireIngestionJobLease({
      jobId: job.jobId,
      workerId: 'w1',
      persistence: ingPersistence,
      now: nowIso,
    });

    const identity = {
      recordingId: 'rec_ing_1',
      jobId: job.jobId,
      leaseOwner: 'w1',
      leaseGeneration: leased.leaseGeneration,
      transcriptionAttemptId: 'att_1',
      transcriptVersion: 1,
    };

    const attempt = await stagingAdapter.initStagingAttempt(identity, {
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: 50,
      storageMode: 'chunked_v2',
    });
    assert.equal(attempt.recordingLifecycleId, lcA);

    await stagingAdapter.writeStagedChunkBatch(
      identity,
      [
        {
          stagedChunkId: 'rec_ing_1_att_att_1_gen_1_v1_chk_0',
          recordingId: 'rec_ing_1',
          version: 1,
          chunkIndex: 0,
          segmentCount: 1,
          byteLength: 50,
          segments: [{ segmentId: 's1', speaker: 'A', text: 'Budget approved', startTime: 0, endTime: 1 }],
          transcriptionAttemptId: 'att_1',
          jobId: job.jobId,
          leaseGeneration: leased.leaseGeneration,
          checksum: 'chk0',
          createdAt: nowIso,
        },
      ],
      nowIso
    );

    // Legacy job without recordingLifecycleId must fail closed at publishTranscriptVersion & completeIngestionJob
    const legacyJobId = job.jobId;
    const savedJob = db.store.get(`ingestionJobs/${legacyJobId}`)!;
    const savedAttempt = db.store.get(
      `recordings/rec_ing_1/stagedAttempts/rec_ing_1_att_att_1_gen_${leased.leaseGeneration}`
    )!;
    db.store.set(`ingestionJobs/${legacyJobId}`, { ...savedJob, recordingLifecycleId: undefined });
    db.store.set(
      `recordings/rec_ing_1/stagedAttempts/rec_ing_1_att_att_1_gen_${leased.leaseGeneration}`,
      { ...savedAttempt, recordingLifecycleId: undefined }
    );

    await assert.rejects(
      () =>
        stagingAdapter.publishTranscriptVersion({
          identity,
          userId: 'u1',
          contentHash: sha,
          now: nowIso,
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'MISSING_LIFECYCLE_ID'
    );

    // Restore lifecycleId on job & attempt, then freeze recording BEFORE publication
    db.store.set(`ingestionJobs/${legacyJobId}`, savedJob);
    db.store.set(
      `recordings/rec_ing_1/stagedAttempts/rec_ing_1_att_att_1_gen_${leased.leaseGeneration}`,
      savedAttempt
    );
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_ing_1', actorId: 'admin_1' });

    // Valid lease worker cannot publish, complete, retry, or repair after freeze
    await assert.rejects(
      () =>
        stagingAdapter.publishTranscriptVersion({
          identity,
          userId: 'u1',
          contentHash: sha,
          now: nowIso,
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );
    assert.equal(db.store.has('recordings/rec_ing_1/transcriptVersions/1'), false);

    await assert.rejects(
      () =>
        completeIngestionJob({
          jobId: job.jobId,
          workerId: 'w1',
          leaseGeneration: leased.leaseGeneration,
          result: { recordingId: 'rec_ing_1', transcriptVersion: 1, transcriptionAttemptId: 'att_1' },
          persistence: ingPersistence,
          now: nowIso,
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );

    // Mark job failed in store to verify retryFailedIngestionJob also rejects frozen recording
    db.store.set(`ingestionJobs/${job.jobId}`, { ...savedJob, status: 'failed' });
    await assert.rejects(
      () =>
        retryFailedIngestionJob({
          jobId: job.jobId,
          actor: { uid: 'u1', email: 'u1@example.com' } as any,
          persistence: ingPersistence,
          queueAdapter: {
            provider: 'in_memory_mock',
            enqueueTask: async () => ({ taskName: 't2', verifiedLogicalTask: true }),
          },
          now: nowIso,
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );

    // Mark job completed in store to verify repairIngestionJobKeywordAnalysis rejects frozen recording
    db.store.set(`ingestionJobs/${job.jobId}`, { ...savedJob, status: 'completed' });
    await assert.rejects(
      () =>
        repairIngestionJobKeywordAnalysis({
          jobId: job.jobId,
          actor: { uid: 'u1', email: 'u1@example.com' } as any,
          persistence: ingPersistence,
          now: nowIso,
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );
  });

  await test('B3. Manual transcription cannot publish or persist keywords after freeze', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    const sha = makeSha256('c');
    db.store.set('recordings/rec_man_1', {
      id: 'rec_man_1',
      userId: 'u1',
      lifecycleId: lcA,
      contentHash: sha,
      status: 'pending',
    });

    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_man_1', actorId: 'admin_1' });

    const out = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'u1',
      recordingId: 'rec_man_1',
      expectedLifecycleId: lcA,
      authoritativeHash: sha,
      transcriptionResult: {
        transcript: [{ speaker: 'Speaker A', text: 'Quarterly review', startTime: 0, endTime: 2 }],
        qualityScore: 95,
        summary: { overview: 'Review', keyPoints: [], actionItems: [] } as any,
        detectedLanguage: 'en',
        inputTokens: 10,
        outputTokens: 10,
        durationMs: 100,
        modelUsed: 'gemini-2.5-flash',
      },
    });

    assert.equal(out.persistenceStatus, 'persistence_failed');
    assert.equal(out.keywordAnalysis.errorCode, 'RECORDING_FROZEN');
    assert.equal(db.store.has('recordings/rec_man_1/transcriptVersions/1'), false);
  });

  await test('B4. Folder intelligence indexing, rebuild, and publication gate reject frozen recordings', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    const sha = makeSha256('d');
    const nowIso = '2026-12-14T15:30:00.000Z';

    db.store.set('monitoredSources/src_1', {
      id: 'src_1',
      userId: 'u1',
      organizationId: null,
      status: 'active',
      sourceType: 'google_drive',
      folderId: 'fld_1',
    });
    db.store.set('sourceSyncSchedules/src_1', {
      sourceId: 'src_1',
      dispatchFencingToken: 1,
      dispatchClaimOwner: 'worker_1',
      dispatchClaimExpiresAt: Date.now() + 60_000,
    });
    db.store.set('monitoredSourceDiscoveries/disc_1', {
      id: 'disc_1',
      sourceId: 'src_1',
      userId: 'u1',
      organizationId: null,
      providerArtifactId: 'art_1',
      providerRevision: 'rev_1',
      fileName: 'sync.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 100,
      providerModifiedAt: nowIso,
      status: 'completed',
      canonicalRecordingId: 'rec_fi_1',
      discoveredAt: nowIso,
      updatedAt: nowIso,
    });
    db.store.set('recordings/rec_fi_1', {
      id: 'rec_fi_1',
      userId: 'u1',
      organizationId: null,
      lifecycleId: lcA,
      fileName: 'sync.mp3',
      contentHash: sha,
      status: 'completed',
      activeTranscriptVersion: 1,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: {
        transcriptVersion: 1,
        contentHash: sha,
        keywords: [{ keyword: 'roadmap', normalizedKeyword: 'roadmap', occurrences: 1, speakerDistribution: { A: 1 } }],
      },
      sourceProvenance: { sourceId: 'src_1', providerArtifactId: 'art_1' },
    });
    db.store.set('recordings/rec_fi_1/transcriptVersions/1', {
      version: 1,
      recordingId: 'rec_fi_1',
      recordingLifecycleId: lcA,
      userId: 'u1',
      published: true,
      contentHash: sha,
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 20,
      storageMode: 'chunked_v2',
      createdAt: nowIso,
    });
    db.store.set('recordings/rec_fi_1/transcriptVersions/1/chunks/0', {
      recordingId: 'rec_fi_1',
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 20,
      segments: [{ segmentId: 's1', speaker: 'A', text: 'roadmap', startTime: 0, endTime: 1 }],
    });

    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_fi_1', actorId: 'admin_1' });

    const idxRes = await indexPublishedRecordingIntelligence({
      sourceId: 'src_1',
      recordingId: 'rec_fi_1',
      discoveryId: 'disc_1',
      db,
      nowIso,
    });
    assert.equal(idxRes.success, false);
    assert.equal(idxRes.reason, 'RECORDING_FROZEN');
    assert.equal(db.store.has('monitoredSources/src_1/contributions/rec_fi_1'), false);
    assert.equal(db.store.has('sourceIntelligenceContributions/src_1_rec_fi_1'), false);

    const rebuildRes = await rebuildMonitoredSourceIntelligence('src_1', db);
    assert.equal(rebuildRes.indexedCount, 0);
    assert.equal(db.store.has('monitoredSources/src_1/contributions/rec_fi_1'), false);

    const gateRes = await completeDiscoveryWithPublicationGate({
      discoveryId: 'disc_1',
      persistence: { runTransaction: (fn: any) => db.runTransaction(fn) } as any,
      db,
      expectedFencingToken: 1,
      workerId: 'worker_1',
      nowIso,
    });
    assert.equal(gateRes.success, false);
  });

  await test('B5. Zoom import and Cloud Function onAudioUpload reject frozen recordings with zero writes', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    db.store.set('recordings/rec_zoom_1', {
      id: 'rec_zoom_1',
      userId: 'u1',
      lifecycleId: lcA,
      status: 'pending',
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_zoom_1', actorId: 'admin_1' });

    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db as any,
          Buffer.from('audio'),
          'audio/mp4',
          'rec_zoom_1',
          'u1',
          'sess_z',
          'man_z',
          undefined,
          {
            models: {
              generateContent: async () => ({
                text: JSON.stringify({ summary: 's', actionItems: [], segments: [] }),
              }),
            },
          }
        ),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );

    // Ensure no transcription doc was written
    const trnKeys = Array.from(db.store.keys()).filter((k) => k.startsWith('transcriptions/'));
    assert.equal(trnKeys.length, 0);

    // onAudioUpload rejects frozen recording without calling AI or creating transcription
    let aiCalled = false;
    const fnRes = await processAudioUploadEvent({
      dbInstance: db,
      storageBucket: 'test-bucket',
      object: {
        bucket: 'test-bucket',
        name: 'recordings/u1/rec_zoom_1/audio.mp3',
        contentType: 'audio/mpeg',
        size: 512,
      },
      downloadAudioBytes: async () => Buffer.from('bytes'),
      transcribeAudio: async () => {
        aiCalled = true;
        return { summary: 's', actionItems: [], segments: [] };
      },
    });
    assert.equal(fnRes.processed, false);
    assert.equal(fnRes.reason, 'RECORDING_FROZEN');
    assert.equal(aiCalled, false);
    assert.equal(db.store.get('recordings/rec_zoom_1')?.status, 'pending');
  });

  await test('B6. onAudioUpload rejects legacy recording without lifecycleId and rejects lifecycle drift between phases', async () => {
    const db = new MockFirestore();
    db.store.set('recordings/rec_legacy_fn', {
      id: 'rec_legacy_fn',
      userId: 'u1',
      status: 'pending',
    });

    let aiCalled = false;
    const legacyRes = await processAudioUploadEvent({
      dbInstance: db,
      storageBucket: 'test-bucket',
      object: {
        bucket: 'test-bucket',
        name: 'recordings/u1/rec_legacy_fn/audio.mp3',
        contentType: 'audio/mpeg',
        size: 512,
      },
      downloadAudioBytes: async () => Buffer.from('bytes'),
      transcribeAudio: async () => {
        aiCalled = true;
        return { summary: 's', actionItems: [], segments: [] };
      },
    });
    assert.equal(legacyRes.processed, false);
    assert.equal(legacyRes.reason, 'MISSING_LIFECYCLE_ID');
    assert.equal(aiCalled, false);
    assert.equal(db.store.get('recordings/rec_legacy_fn')?.status, 'pending');
    assert.equal(Array.from(db.store.keys()).filter((k) => k.startsWith('transcriptions/')).length, 0);

    // Lifecycle mismatch between initial processing and final publication
    const lc1 = generateLifecycleId();
    const lc2 = generateLifecycleId();
    db.store.set('recordings/rec_drift_fn', {
      id: 'rec_drift_fn',
      userId: 'u1',
      lifecycleId: lc1,
      status: 'pending',
    });
    const driftRes = await processAudioUploadEvent({
      dbInstance: db,
      storageBucket: 'test-bucket',
      object: {
        bucket: 'test-bucket',
        name: 'recordings/u1/rec_drift_fn/audio.mp3',
        contentType: 'audio/mpeg',
        size: 512,
      },
      downloadAudioBytes: async () => Buffer.from('bytes'),
      transcribeAudio: async () => {
        // Mutate recording lifecycleId while AI is running
        const rec = db.store.get('recordings/rec_drift_fn')!;
        db.store.set('recordings/rec_drift_fn', { ...rec, lifecycleId: lc2 });
        return { summary: 's', actionItems: [], segments: [] };
      },
    });
    assert.equal(driftRes.processed, false);
    assert.equal(driftRes.reason, 'LIFECYCLE_MISMATCH');
    assert.equal(Array.from(db.store.keys()).filter((k) => k.startsWith('transcriptions/')).length, 0);
  });

  await test('B7. Comments writer enforces lifecycleId, deletion fence, and concurrent freeze rejection', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    db.store.set('recordings/rec_cmt_1', {
      id: 'rec_cmt_1',
      userId: 'u1',
      projectId: 'proj_1',
      lifecycleId: lcA,
      status: 'completed',
    });

    // 1. Active recording permits comment creation and persists recordingLifecycleId
    const ok = await createRecordingCommentTransactionally({
      db,
      recordingId: 'rec_cmt_1',
      commentId: 'cmt_1',
      commentData: { content: 'Great meeting', userId: 'u1', projectId: 'proj_1' },
    });
    assert.equal(ok.recordingLifecycleId, lcA);
    assert.equal(db.store.get('comments/cmt_1')?.recordingLifecycleId, lcA);

    // 2. Missing recording rejects
    await assert.rejects(
      () =>
        createRecordingCommentTransactionally({
          db,
          recordingId: 'rec_cmt_missing',
          commentId: 'cmt_missing',
          commentData: { content: 'Nope', userId: 'u1', projectId: 'proj_1' },
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_NOT_FOUND'
    );

    // 3. Missing or malformed lifecycleId rejects
    db.store.set('recordings/rec_cmt_nolc', { id: 'rec_cmt_nolc', userId: 'u1' });
    await assert.rejects(
      () =>
        createRecordingCommentTransactionally({
          db,
          recordingId: 'rec_cmt_nolc',
          commentId: 'cmt_nolc',
          commentData: { content: 'Nope', userId: 'u1', projectId: 'proj_1' },
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'MISSING_LIFECYCLE_ID'
    );

    db.store.set('recordings/rec_cmt_badlc', {
      id: 'rec_cmt_badlc',
      userId: 'u1',
      lifecycleId: 'not-a-uuid',
    });
    await assert.rejects(
      () =>
        createRecordingCommentTransactionally({
          db,
          recordingId: 'rec_cmt_badlc',
          commentId: 'cmt_badlc',
          commentData: { content: 'Nope', userId: 'u1', projectId: 'proj_1' },
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'INVALID_LIFECYCLE_ID'
    );

    // 4. Concurrent comment creation and freeze (abort + retry) cannot commit after freeze
    db.abortFirstTxOnce = true;
    db.onBeforeTxCommit = () => {
      db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_cmt_1`, {
        recordingId: 'rec_cmt_1',
        lifecycleId: lcA,
        status: 'frozen',
        frozenAt: '2026-12-14T16:00:00.000Z',
        frozenBy: 'admin_race',
        generation: 1,
        updatedAt: '2026-12-14T16:00:00.000Z',
      });
    };

    await assert.rejects(
      () =>
        createRecordingCommentTransactionally({
          db,
          recordingId: 'rec_cmt_1',
          commentId: 'cmt_race',
          commentData: { content: 'Race comment', userId: 'u1', projectId: 'proj_1' },
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );
    assert.equal(db.store.has('comments/cmt_race'), false);
  });

  await test('B8. Project-deletion recording detach enforces lifecycleId, deletion fence, and shared-project preservation', async () => {
    const db = new MockFirestore();
    const lcShared = generateLifecycleId();
    const lcExcl = generateLifecycleId();
    const lcFrozen = generateLifecycleId();

    db.store.set('projects/proj_b', { id: 'proj_b', name: 'Project Beta' });
    db.store.set('recordings/rec_shared', {
      id: 'rec_shared',
      userId: 'u1',
      lifecycleId: lcShared,
      projectId: 'proj_a',
      projectIds: ['proj_a', 'proj_b'],
      group: 'Project Alpha',
      fileName: 'shared.webm',
    });
    db.store.set('transcriptions/rec_shared', {
      id: 'rec_shared',
      projectId: 'proj_a',
      projectIds: ['proj_a', 'proj_b'],
      group: 'Project Alpha',
    });

    // 1. Shared recording detach promotes proj_b and updates both recordings and transcriptions
    const sharedRes = await detachRecordingFromDeletedProjectTransactionally({
      db,
      recordingId: 'rec_shared',
      deletedProjectId: 'proj_a',
      expectedLifecycleId: lcShared,
    });
    assert.equal(sharedRes.detached, true);
    assert.deepEqual(sharedRes.remainingProjectIds, ['proj_b']);
    assert.equal(sharedRes.promotedProjectId, 'proj_b');
    assert.equal(sharedRes.transcriptionUpdated, true);
    assert.equal(db.store.get('recordings/rec_shared')?.projectId, 'proj_b');
    assert.equal(db.store.get('recordings/rec_shared')?.group, 'Project Beta');
    assert.equal(db.store.get('recordings/rec_shared')?.fileName, 'shared.webm');
    assert.equal(db.store.get('transcriptions/rec_shared')?.projectId, 'proj_b');

    // 2. Exclusive recording detach resets to General
    db.store.set('recordings/rec_excl', {
      id: 'rec_excl',
      userId: 'u1',
      lifecycleId: lcExcl,
      projectId: 'proj_a',
      projectIds: ['proj_a'],
      group: 'Project Alpha',
    });
    const exclRes = await detachRecordingFromDeletedProjectTransactionally({
      db,
      recordingId: 'rec_excl',
      deletedProjectId: 'proj_a',
      expectedLifecycleId: lcExcl,
    });
    assert.equal(exclRes.detached, true);
    assert.deepEqual(exclRes.remainingProjectIds, []);
    assert.equal(db.store.get('recordings/rec_excl')?.group, 'General');

    // 3. Frozen recording rejects detach with zero mutation
    db.store.set('recordings/rec_frz_det', {
      id: 'rec_frz_det',
      userId: 'u1',
      lifecycleId: lcFrozen,
      projectId: 'proj_a',
      projectIds: ['proj_a'],
      group: 'Project Alpha',
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_frz_det', actorId: 'admin_1' });
    await assert.rejects(
      () =>
        detachRecordingFromDeletedProjectTransactionally({
          db,
          recordingId: 'rec_frz_det',
          deletedProjectId: 'proj_a',
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );
    assert.equal(db.store.get('recordings/rec_frz_det')?.projectId, 'proj_a');

    // 4. Missing or malformed lifecycleId rejects detach
    db.store.set('recordings/rec_nolc_det', {
      id: 'rec_nolc_det',
      userId: 'u1',
      projectId: 'proj_a',
    });
    await assert.rejects(
      () =>
        detachRecordingFromDeletedProjectTransactionally({
          db,
          recordingId: 'rec_nolc_det',
          deletedProjectId: 'proj_a',
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'MISSING_LIFECYCLE_ID'
    );
  });

  // ============================================================================
  // D. FAILURE INJECTION
  // ============================================================================

  await test('D1. Guard read failure, recording read failure, and transaction abort+retry preserve fail-closed behavior', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    db.store.set('recordings/rec_fail_1', {
      id: 'rec_fail_1',
      userId: 'u1',
      lifecycleId: lcA,
      status: 'pending',
    });

    // 1. Guard read failure
    db.readFailures.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_fail_1`, new Error('GUARD_READ_IO_ERROR'));
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          assertRecordingLifecycleWritable(tx, db, 'rec_fail_1', lcA)
        ),
      /GUARD_READ_IO_ERROR/
    );
    db.readFailures.delete(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_fail_1`);

    // 2. Recording read failure
    db.readFailures.set('recordings/rec_fail_1', new Error('RECORDING_READ_IO_ERROR'));
    await assert.rejects(
      () =>
        db.runTransaction((tx) =>
          assertRecordingLifecycleWritable(tx, db, 'rec_fail_1', lcA)
        ),
      /RECORDING_READ_IO_ERROR/
    );
    db.readFailures.delete('recordings/rec_fail_1');

    // 3. Transaction abort & retry where freeze commits between attempt 1 and retry
    db.abortFirstTxOnce = true;
    db.onBeforeTxCommit = () => {
      db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_fail_1`, {
        recordingId: 'rec_fail_1',
        lifecycleId: lcA,
        status: 'frozen',
        frozenAt: '2026-12-14T16:00:00.000Z',
        frozenBy: 'admin_race',
        generation: 1,
        updatedAt: '2026-12-14T16:00:00.000Z',
      });
    };

    await assert.rejects(
      () =>
        db.runTransaction(async (tx) => {
          await assertRecordingLifecycleWritable(tx, db, 'rec_fail_1', lcA);
          tx.set(db.collection('recordings').doc('rec_fail_1'), { status: 'completed' }, { merge: true });
        }),
      (e: any) => e instanceof RecordingLifecycleError && e.code === 'RECORDING_FROZEN'
    );
    assert.equal(db.store.get('recordings/rec_fail_1')?.status, 'pending');
  });

  console.log(`\nAll ${passed} Batch 4B.3b.2a unit, transactional mock & failure-injection tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 4B.3b.2a unit test suite failed:', err);
  process.exit(1);
});
