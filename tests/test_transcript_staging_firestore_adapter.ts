/**
 * EchoNote Firestore Transcript Staging Adapter Test Suite
 *
 * Phase 2, Step 2.2.4B.1: Verification of concrete Firestore-backed
 * TranscriptStagingPersistenceAdapter implementation.
 *
 * Test Coverage (42 Required Scenarios):
 * 1. Staging attempt initialization and manifest persistence.
 * 2. Identical manifest retry is idempotent.
 * 3. Conflicting manifest retry is rejected (MANIFEST_CONFLICT).
 * 4. Bounded chunk batch persistence.
 * 5. Atomic lease validation and chunk write in same transaction.
 * 6. Lease changes between preliminary check and transaction execution.
 * 7. Expired lease rejected inside transaction (LEASE_EXPIRED).
 * 8. Wrong owner and generation rejected (STALE_WORKER_LEASE).
 * 9. Chunk writes remain isolated across generations.
 * 10. Read-back returns only the requested attempt's chunks.
 * 11. Missing or corrupted chunks fail manifest verification.
 * 12. Publication reads all required documents before writes (read-before-write discipline).
 * 13. Publication writes only bounded metadata documents (3 docs: versionMeta, recording, attempt).
 * 14. Stale lease prevents publication.
 * 15. Incomplete / abandoned attempt cannot be published (ATTEMPT_ABANDONED).
 * 16. Another job's publication cannot be overwritten (ATTEMPT_ALREADY_PUBLISHED).
 * 17. Same publication retry is idempotent (alreadyPublished: true).
 * 18. Cross-generation recovery lookup returns original publication provenance.
 * 19. Attempt abandonment cannot delete or affect another attempt's data.
 * 20. Transaction retry does not duplicate or corrupt chunks.
 * 21. Identical identity & manifest: retry is idempotent.
 * 22. Mismatched jobId: rejected with ATTEMPT_IDENTITY_CONFLICT.
 * 23. Mismatched transcriptVersion: rejected with ATTEMPT_IDENTITY_CONFLICT.
 * 24. Mismatched leaseOwner: rejected with ATTEMPT_IDENTITY_CONFLICT.
 * 25. Mismatched leaseGeneration: rejected with ATTEMPT_IDENTITY_CONFLICT.
 * 26. Mismatched identity cannot be modified by writeStagedChunkBatch.
 * 27. Mismatched identity cannot be published by publishTranscriptVersion.
 * 28. Mismatched identity cannot be abandoned by abandonStagingAttempt.
 * 29. Missing attempt cannot be silently created by writeStagedChunkBatch.
 * 30. Existing valid staging, publication, and retry behavior continues to work.
 * 31. Stored attempt with mismatched jobId cannot be read through readStagedChunks.
 * 32. Stored attempt with mismatched leaseOwner cannot be read through readStagedChunks.
 * 33. Stored attempt with mismatched transcriptVersion cannot be read through readStagedChunks.
 * 34. Mismatched identity cannot obtain a successful verifyStagedAttempt result.
 * 35. Missing attempt cannot return staged chunks through read operation.
 * 36. Existing valid staged reads and verification continue working (direct-read and transaction fallback).
 * 37. writeStagedChunkBatch enforces application transaction payload budget (8 MiB budget for 10 MiB limit).
 * 38. writeStagedChunkBatch accounts for updated attempt record and manifest in request size.
 * 39. writeStagedChunkBatch rejects batch where text bytes are under budget but total estimated request size exceeds budget.
 * 40. writeStagedChunkBatch preserves read-before-write discipline in Firestore transaction.
 * 41. stageTranscriptChunks with Firestore adapter persists multiple batches without omissions.
 * 42. stageTranscriptChunks rejects invalid batch sizes upfront before Firestore operations.
 * 43. writeStagedChunkBatch accounts for server timestamp transforms in request size estimation.
 * 44. writeStagedChunkBatch accepts and persists batches within payload budget.
 * 45. writeStagedChunkBatch submits to tx.set() the exact intended updated attempt payload that was estimated.
 * 46. batch exceeding payload budget after including updated attempt record is rejected before any transaction writes.
 * 47. preflight check rejects oversized chunk payload before opening Firestore transaction.
 */

import assert from 'node:assert/strict';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.js';
import { buildIngestionJobId } from '../lib/ingestionJobService.js';
import type {
  AudioToTextRecord,
  IngestionJob,
  TranscriptSegment,
  TranscriptVersionMetadata,
} from '../types.js';
import {
  buildStagedChunkId,
  buildStagingManifest,
  DEFAULT_STAGING_BATCH_SIZE,
  estimateTransactionRequestBytes,
  MAX_STAGING_BATCH_SIZE,
  MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
  prepareStagedChunks,
  stageTranscriptChunks,
  StagedTranscriptChunkDocument,
  StagingAttemptIdentity,
  StagingAttemptRecord,
  stagingIdentitiesEqual,
  StagingManifest,
  TranscriptStagingError,
  validateBatchSize,
} from '../lib/transcriptStagingService.js';
import {
  buildStagedAttemptKey,
  createFirestoreTranscriptStagingAdapter,
  FirestoreCollectionRefLike,
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreLike,
  FirestoreQuerySnapshotLike,
  FirestoreTransactionLike,
} from '../lib/transcriptStagingFirestoreAdapter.js';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(err);
    failed++;
  }
}

// ============================================================================
// Hermetic Mock Firestore Implementation
// ============================================================================

class MockFirestoreDatabase implements FirestoreLike {
  public docs = new Map<string, Record<string, any>>();
  public getCalls: string[] = [];
  public setCalls: Array<{ path: string; data: Record<string, any> }> = [];
  public txRunCount = 0;
  public txFailCount = 0;
  public lastTxWrites: string[] = [];
  public enforceReadBeforeWrite = true;

  private normalizePath(p: string): string {
    return p.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  }

  collection(collectionPath: string): FirestoreCollectionRefLike {
    return this.createCollectionRef(collectionPath);
  }

  createDocRef(docPath: string): FirestoreDocRefLike {
    const normalized = this.normalizePath(docPath);
    const parts = normalized.split('/');
    const docId = parts[parts.length - 1];

    return {
      id: docId,
      path: normalized,
      collection: (subPath: string) => {
        return this.createCollectionRef(`${normalized}/${subPath}`);
      },
      get: async (): Promise<FirestoreDocSnapshotLike> => {
        this.getCalls.push(normalized);
        const data = this.docs.get(normalized);
        return {
          exists: data !== undefined,
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
    };
  }

  createCollectionRef(collPath: string): FirestoreCollectionRefLike {
    const normalizedColl = this.normalizePath(collPath);
    return {
      doc: (docId: string) => {
        return this.createDocRef(`${normalizedColl}/${docId}`);
      },
      get: async (): Promise<FirestoreQuerySnapshotLike> => {
        const prefix = `${normalizedColl}/`;
        const matchedDocs: Array<{ id: string; data(): Record<string, any> }> = [];
        for (const [key, val] of this.docs.entries()) {
          if (key.startsWith(prefix)) {
            const sub = key.slice(prefix.length);
            if (!sub.includes('/')) {
              matchedDocs.push({
                id: sub,
                data: () => structuredClone(val),
              });
            }
          }
        }
        return { docs: matchedDocs };
      },
    };
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const maxAttempts = 5;
    let attempt = 0;

    while (attempt < maxAttempts) {
      attempt++;
      this.txRunCount++;

      // Transient failure simulation for test 20
      if (this.txFailCount > 0) {
        this.txFailCount--;
        // simulate contention / abort and retry with fresh transaction
        continue;
      }

      const pendingWrites = new Map<string, Record<string, any>>();
      let hasWritten = false;
      const txGets: string[] = [];
      const txSets: string[] = [];

      const tx: FirestoreTransactionLike = {
        get: async (docRef: FirestoreDocRefLike) => {
          if (this.enforceReadBeforeWrite && hasWritten) {
            throw new Error(
              `Firestore transactions require all reads to be executed before all writes. Attempted to read "${docRef.path}" after write.`
            );
          }
          const norm = this.normalizePath(docRef.path);
          txGets.push(norm);
          this.getCalls.push(norm);
          const data = this.docs.get(norm);
          return {
            exists: data !== undefined,
            data: () => (data ? structuredClone(data) : undefined),
          };
        },
        set: (docRef: FirestoreDocRefLike, data: Record<string, any>) => {
          hasWritten = true;
          const norm = this.normalizePath(docRef.path);
          txSets.push(norm);
          pendingWrites.set(norm, structuredClone(data));
        },
      };

      try {
        const result = await fn(tx);
        // Commit pending writes
        this.lastTxWrites = [...txSets];
        for (const [p, d] of pendingWrites.entries()) {
          this.docs.set(p, d);
          this.setCalls.push({ path: p, data: d });
        }
        return result;
      } catch (err) {
        // Rollback uncommitted writes
        throw err;
      }
    }

    throw new Error('Transaction failed: max retry attempts exceeded');
  }
}

// ============================================================================
// Test Fixtures
// ============================================================================

const FIXED_NOW = new Date('2026-06-01T12:00:00.000Z').getTime();

function createTestJob(overrides?: Partial<IngestionJob>): IngestionJob {
  return {
    schemaVersion: 1,
    jobId: 'job_rec_1_transcription',
    recordingId: 'rec_1',
    uploadSessionId: 'upl_1',
    organizationId: 'org_1',
    userId: 'user_1',
    jobType: 'audio_transcription',
    status: 'processing',
    dispatchStatus: 'dispatched',
    idempotencyKey: 'idemp-1',
    contentHash: 'hash-1234',
    attemptCount: 1,
    maxAttempts: 5,
    leaseOwner: 'worker-pod-1',
    leaseGeneration: 1,
    leaseExpiresAt: new Date(FIXED_NOW + 300_000).toISOString(),
    createdAt: new Date(FIXED_NOW - 10_000).toISOString(),
    updatedAt: new Date(FIXED_NOW - 10_000).toISOString(),
    completedAt: null,
    nextAttemptAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    result: null,
    ...overrides,
  };
}

function createTestRecording(overrides?: Partial<AudioToTextRecord>): AudioToTextRecord {
  return {
    id: 'rec_1',
    userId: 'user_1',
    projectId: 'proj_1',
    fileName: 'meeting.mp3',
    date: new Date(FIXED_NOW - 20_000).toISOString(),
    sourceType: 'recorded',
    transcript: [],
    status: 'processing',
    readStatus: 'not-read',
    bookmarks: [],
    ownerEmail: 'user@example.com',
    speakerMap: {},
    collaborators: [],
    group: 'default',
    ...overrides,
  };
}

function createSampleRawSegments(count: number): Array<Omit<TranscriptSegment, 'segmentId'>> {
  const segments: Array<Omit<TranscriptSegment, 'segmentId'>> = [];
  for (let i = 0; i < count; i++) {
    segments.push({
      speaker: i % 2 === 0 ? 'Speaker 1' : 'Speaker 2',
      text: `This is spoken segment number ${i} discussing project architecture.`,
      startTime: i * 5,
      endTime: (i + 1) * 5,
    });
  }
  return segments;
}

// ============================================================================
// Test Suite Execution
// ============================================================================

async function runTestSuite() {
  console.log('======================================================================');
  console.log('🧪 FIRESTORE TRANSCRIPT STAGING ADAPTER TESTS (Step 2.2.4B.1)');
  console.log('======================================================================\n');

  const baseIdentity: StagingAttemptIdentity = {
    recordingId: 'rec_1',
    jobId: 'job_rec_1_transcription',
    leaseOwner: 'worker-pod-1',
    leaseGeneration: 1,
    transcriptionAttemptId: 'att_001',
    transcriptVersion: 1,
  };

  // --------------------------------------------------------------------------
  // Test 1: Staging attempt initialization and manifest persistence
  // --------------------------------------------------------------------------
  await test('1. Staging attempt initialization and manifest persistence', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(5),
    });

    const attempt = await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
      manifest: prepared.manifest,
    });

    assert.equal(attempt.status, 'staging');
    assert.equal(attempt.expectedChunkCount, prepared.chunks.length);
    assert.equal(attempt.persistedChunkCount, 0);
    assert.equal(attempt.totalSegments, 5);
    assert.ok(attempt.manifest);

    // Verify stored document path in Firestore
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const expectedPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}`;
    const stored = db.docs.get(expectedPath);
    assert.ok(stored, `Document at ${expectedPath} must exist`);
    assert.equal(stored.status, 'staging');
    assert.equal(stored.manifest.transcriptChecksum, prepared.manifest.transcriptChecksum);
  });

  // --------------------------------------------------------------------------
  // Test 2: Identical manifest retry is idempotent
  // --------------------------------------------------------------------------
  await test('2. Identical manifest retry is idempotent', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(5),
    });

    const first = await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
      manifest: prepared.manifest,
    });

    const second = await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
      manifest: prepared.manifest,
    });

    assert.equal(first.identity.transcriptionAttemptId, second.identity.transcriptionAttemptId);
    assert.equal(first.createdAt, second.createdAt);
  });

  // --------------------------------------------------------------------------
  // Test 3: Conflicting manifest retry is rejected (MANIFEST_CONFLICT)
  // --------------------------------------------------------------------------
  await test('3. Conflicting manifest retry is rejected (MANIFEST_CONFLICT)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep1 = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(5),
    });

    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep1.chunks.length,
      totalSegments: prep1.totalSegments,
      totalBytes: prep1.totalBytes,
      storageMode: prep1.storageMode,
      manifest: prep1.manifest,
    });

    // Attempt second init with different segment count & manifest
    const prep2 = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(8),
    });

    await assert.rejects(
      async () => {
        await adapter.initStagingAttempt(baseIdentity, {
          expectedChunkCount: prep2.chunks.length,
          totalSegments: prep2.totalSegments,
          totalBytes: prep2.totalBytes,
          storageMode: prep2.storageMode,
          manifest: prep2.manifest,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'MANIFEST_CONFLICT');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 4: Bounded chunk batch persistence
  // --------------------------------------------------------------------------
  await test('4. Bounded chunk batch persistence', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Populate active job in Firestore
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(10),
    });

    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
      manifest: prepared.manifest,
    });

    await adapter.writeStagedChunkBatch(baseIdentity, prepared.chunks);

    // Verify chunk document exists under attempt subcollection
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const chunk0Id = prepared.chunks[0].stagedChunkId;
    const chunkPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}/chunks/${chunk0Id}`;
    const chunkDoc = db.docs.get(chunkPath);
    assert.ok(chunkDoc, `Chunk document at ${chunkPath} must exist`);
    assert.equal(chunkDoc.stagedChunkId, chunk0Id);
    assert.equal(chunkDoc.chunkIndex, 0);

    // Verify attempt persistedChunkCount was incremented
    const attemptDoc = db.docs.get(`recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}`);
    assert.equal(attemptDoc?.persistedChunkCount, prepared.chunks.length);
  });

  // --------------------------------------------------------------------------
  // Test 5: Atomic lease validation and chunk write in same transaction
  // --------------------------------------------------------------------------
  await test('5. Atomic lease validation and chunk write in same transaction', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(2),
    });

    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
      manifest: prepared.manifest,
    });

    db.getCalls = [];
    await adapter.writeStagedChunkBatch(baseIdentity, prepared.chunks);

    // Verify job document was read during the transaction
    assert.ok(
      db.getCalls.includes('ingestionJobs/job_rec_1_transcription'),
      'Must read ingestionJobs document in transaction before writing chunks'
    );
  });

  // --------------------------------------------------------------------------
  // Test 6: Lease changes between preliminary check and transaction execution
  // --------------------------------------------------------------------------
  await test('6. Lease changes between preliminary check and transaction execution', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Job initially valid for preliminary check
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    const initialValid = await adapter.validateWorkerLease(
      baseIdentity.jobId,
      baseIdentity.leaseOwner,
      baseIdentity.leaseGeneration
    );
    assert.equal(initialValid, true);

    // External lease change: generation incremented by orchestrator/another worker
    db.docs.set(
      'ingestionJobs/job_rec_1_transcription',
      createTestJob({ leaseGeneration: 2, leaseOwner: 'worker-pod-2' })
    );

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(2),
    });

    // Write should be atomically rejected by transaction
    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, prepared.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );

    // Ensure no chunks were persisted
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const chunkPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}/chunks/${prepared.chunks[0].stagedChunkId}`;
    assert.equal(db.docs.has(chunkPath), false);
  });

  // --------------------------------------------------------------------------
  // Test 7: Expired lease rejected inside transaction (LEASE_EXPIRED)
  // --------------------------------------------------------------------------
  await test('7. Expired lease rejected inside transaction (LEASE_EXPIRED)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Job lease expired 10 seconds ago
    db.docs.set(
      'ingestionJobs/job_rec_1_transcription',
      createTestJob({ leaseExpiresAt: new Date(FIXED_NOW - 10_000).toISOString() })
    );

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(2),
    });

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, prepared.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'LEASE_EXPIRED');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 8: Wrong owner and generation rejected (STALE_WORKER_LEASE)
  // --------------------------------------------------------------------------
  await test('8. Wrong owner and generation rejected (STALE_WORKER_LEASE)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Different owner
    db.docs.set(
      'ingestionJobs/job_rec_1_transcription',
      createTestJob({ leaseOwner: 'worker-pod-99' })
    );

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(2),
    });

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, prepared.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 9: Chunk writes remain isolated across generations
  // --------------------------------------------------------------------------
  await test('9. Chunk writes remain isolated across generations', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    const identityGen1: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptionAttemptId: 'att_001',
      leaseGeneration: 1,
      leaseOwner: 'worker-1',
    };

    const identityGen2: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptionAttemptId: 'att_002',
      leaseGeneration: 2,
      leaseOwner: 'worker-2',
    };

    // Gen 1 writes
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 1, leaseOwner: 'worker-1' }));
    const prep1 = prepareStagedChunks({ identity: identityGen1, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(identityGen1, {
      expectedChunkCount: prep1.chunks.length,
      totalSegments: prep1.totalSegments,
      totalBytes: prep1.totalBytes,
      storageMode: prep1.storageMode,
      manifest: prep1.manifest,
    });
    await adapter.writeStagedChunkBatch(identityGen1, prep1.chunks);

    // Gen 2 writes
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 2, leaseOwner: 'worker-2' }));
    const prep2 = prepareStagedChunks({ identity: identityGen2, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(identityGen2, {
      expectedChunkCount: prep2.chunks.length,
      totalSegments: prep2.totalSegments,
      totalBytes: prep2.totalBytes,
      storageMode: prep2.storageMode,
      manifest: prep2.manifest,
    });
    await adapter.writeStagedChunkBatch(identityGen2, prep2.chunks);

    // Verify paths are completely disjoint
    const key1 = buildStagedAttemptKey(identityGen1);
    const key2 = buildStagedAttemptKey(identityGen2);
    assert.notEqual(key1, key2);

    const path1 = `recordings/${baseIdentity.recordingId}/stagedAttempts/${key1}/chunks/${prep1.chunks[0].stagedChunkId}`;
    const path2 = `recordings/${baseIdentity.recordingId}/stagedAttempts/${key2}/chunks/${prep2.chunks[0].stagedChunkId}`;
    assert.ok(db.docs.has(path1));
    assert.ok(db.docs.has(path2));
    assert.notEqual(path1, path2);
  });

  // --------------------------------------------------------------------------
  // Test 10: Read-back returns only the requested attempt's chunks
  // --------------------------------------------------------------------------
  await test("10. Read-back returns only the requested attempt's chunks", async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    const identity1: StagingAttemptIdentity = { ...baseIdentity, transcriptionAttemptId: 'att_1', leaseGeneration: 1 };
    const identity2: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptionAttemptId: 'att_2',
      leaseGeneration: 2,
      leaseOwner: 'worker-2',
    };

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 1 }));
    const prep1 = prepareStagedChunks({ identity: identity1, rawSegments: createSampleRawSegments(3) });
    await adapter.initStagingAttempt(identity1, {
      expectedChunkCount: prep1.chunks.length,
      totalSegments: prep1.totalSegments,
      totalBytes: prep1.totalBytes,
      storageMode: prep1.storageMode,
      manifest: prep1.manifest,
    });
    await adapter.writeStagedChunkBatch(identity1, prep1.chunks);

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 2, leaseOwner: 'worker-2' }));
    const prep2 = prepareStagedChunks({ identity: identity2, rawSegments: createSampleRawSegments(4) });
    await adapter.initStagingAttempt(identity2, {
      expectedChunkCount: prep2.chunks.length,
      totalSegments: prep2.totalSegments,
      totalBytes: prep2.totalBytes,
      storageMode: prep2.storageMode,
      manifest: prep2.manifest,
    });
    await adapter.writeStagedChunkBatch(identity2, prep2.chunks);

    // Read back attempt 1
    const read1 = await adapter.readStagedChunks(identity1);
    assert.equal(read1.length, prep1.chunks.length);
    assert.equal(read1[0].transcriptionAttemptId, 'att_1');

    // Read back attempt 2
    const read2 = await adapter.readStagedChunks(identity2);
    assert.equal(read2.length, prep2.chunks.length);
    assert.equal(read2[0].transcriptionAttemptId, 'att_2');
  });

  // --------------------------------------------------------------------------
  // Test 11: Missing or corrupted chunks fail manifest verification
  // --------------------------------------------------------------------------
  await test('11. Missing or corrupted chunks fail manifest verification', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    // Prepare 2 chunks by using a small maxSegmentsPerChunk
    const prep = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(4),
      maxSegmentsPerChunk: 2,
    });
    assert.equal(prep.chunks.length, 2);

    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // Write only chunk 0 (chunk 1 missing)
    await adapter.writeStagedChunkBatch(baseIdentity, [prep.chunks[0]]);

    const verifyMissing = await adapter.verifyStagedAttempt(baseIdentity);
    assert.equal(verifyMissing.valid, false);
    assert.ok(verifyMissing.errors.some((e) => e.includes('Chunk count mismatch') || e.includes('Missing chunk')));

    // Now write chunk 1, but corrupt its segments so checksum fails
    const corruptedChunk: StagedTranscriptChunkDocument = {
      ...prep.chunks[1],
      segments: [{ ...prep.chunks[1].segments[0], text: 'Corrupted text' }],
    };
    await adapter.writeStagedChunkBatch(baseIdentity, [corruptedChunk]);

    const verifyCorrupt = await adapter.verifyStagedAttempt(baseIdentity);
    assert.equal(verifyCorrupt.valid, false);
    assert.ok(
      verifyCorrupt.errors.some((e) => e.toLowerCase().includes('checksum mismatch')),
      `Expected checksum mismatch error, got: ${JSON.stringify(verifyCorrupt.errors)}`
    );
  });

  // --------------------------------------------------------------------------
  // Test 12: Publication reads all required documents before writes
  // --------------------------------------------------------------------------
  await test('12. Publication reads all required documents before writes (read-before-write discipline)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    // Execute publication with enforceReadBeforeWrite enabled in mock
    db.enforceReadBeforeWrite = true;
    const pubResult = await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-1234',
      targetLanguageStrategy: 'original_transcript',
    });

    assert.equal(pubResult.published, true);
    assert.equal(pubResult.version, 1);
  });

  // --------------------------------------------------------------------------
  // Test 13: Publication writes only bounded metadata documents (3 docs)
  // --------------------------------------------------------------------------
  await test('13. Publication writes only bounded metadata documents (3 docs: versionMeta, recording, attempt)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-1234',
      targetLanguageStrategy: 'original_transcript',
    });

    // Exactly 3 documents must be written in the publication transaction:
    // 1. recordings/rec_1/transcriptVersions/1
    // 2. recordings/rec_1
    // 3. recordings/rec_1/stagedAttempts/rec_1_att_att_001_gen_1
    assert.equal(db.lastTxWrites.length, 3, `Expected 3 writes, got: ${JSON.stringify(db.lastTxWrites)}`);
    assert.ok(db.lastTxWrites.some((w) => w.includes('transcriptVersions/1')));
    assert.ok(db.lastTxWrites.some((w) => w === 'recordings/rec_1'));
    assert.ok(db.lastTxWrites.some((w) => w.includes('stagedAttempts')));
  });

  // --------------------------------------------------------------------------
  // Test 14: Stale lease prevents publication
  // --------------------------------------------------------------------------
  await test('14. Stale lease prevents publication', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Job holds generation 1 during initStagingAttempt, then advances to generation 2 before publish
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 1 }));
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 2 }));

    await assert.rejects(
      async () => {
        await adapter.publishTranscriptVersion({
          identity: baseIdentity,
          userId: 'user_1',
          contentHash: 'hash-1234',
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 15: Incomplete / abandoned attempt cannot be published (ATTEMPT_ABANDONED)
  // --------------------------------------------------------------------------
  await test('15. Incomplete / abandoned attempt cannot be published (ATTEMPT_ABANDONED)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // Abandon attempt
    await adapter.abandonStagingAttempt(baseIdentity, 'Fatal processing failure');

    await assert.rejects(
      async () => {
        await adapter.publishTranscriptVersion({
          identity: baseIdentity,
          userId: 'user_1',
          contentHash: 'hash-1234',
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_ABANDONED');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 16: Another job's publication cannot be overwritten (ATTEMPT_ALREADY_PUBLISHED)
  // --------------------------------------------------------------------------
  await test("16. Another job's publication cannot be overwritten (ATTEMPT_ALREADY_PUBLISHED)", async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    // Recording already has activeTranscriptVersion = 1, but published by a different attempt
    db.docs.set(
      'recordings/rec_1',
      createTestRecording({
        activeTranscriptVersion: 1,
        lastPublishedAttemptId: 'different_attempt_999',
      } as any)
    );

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    await assert.rejects(
      async () => {
        await adapter.publishTranscriptVersion({
          identity: baseIdentity,
          userId: 'user_1',
          contentHash: 'hash-1234',
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_ALREADY_PUBLISHED');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 17: Same publication retry is idempotent (alreadyPublished: true)
  // --------------------------------------------------------------------------
  await test('17. Same publication retry is idempotent (alreadyPublished: true)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const firstPub = await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-1234',
    });
    assert.equal(firstPub.published, true);
    assert.equal(firstPub.alreadyPublished, undefined);

    // Exact same attempt identity retries publish
    const retryPub = await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-1234',
    });
    assert.equal(retryPub.published, true);
    assert.equal(retryPub.alreadyPublished, true);
    assert.equal(retryPub.version, 1);
  });

  // --------------------------------------------------------------------------
  // Test 18: Cross-generation recovery lookup returns original publication provenance
  // --------------------------------------------------------------------------
  await test('18. Cross-generation recovery lookup returns original publication provenance', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-provenance-xyz',
      targetLanguageStrategy: 'original_transcript',
    });

    // Inspect published version metadata from Firestore
    const meta = await adapter.getPublishedVersionMetadata(baseIdentity.recordingId, 1);
    assert.ok(meta);
    assert.equal(meta.jobId, baseIdentity.jobId);
    assert.equal(meta.transcriptionAttemptId, baseIdentity.transcriptionAttemptId);
    assert.equal(meta.leaseGeneration, baseIdentity.leaseGeneration);
    assert.equal(meta.contentHash, 'hash-provenance-xyz');
    assert.equal(meta.targetLanguageStrategy, 'original_transcript');
    assert.equal(meta.published, true);
    assert.equal(meta.stagedAttemptKey, buildStagedAttemptKey(baseIdentity));
    assert.equal(meta.chunkSource, 'staged_attempt');

    // Verify adapter.getPublishedChunk resolves the chunk via pointer
    const chunk0 = await adapter.getPublishedChunk(baseIdentity.recordingId, 1, 0);
    assert.ok(chunk0);
    assert.equal(chunk0.chunkIndex, 0);
    assert.equal(chunk0.recordingId, baseIdentity.recordingId);
    assert.equal(chunk0.segments.length, prep.chunks[0].segments.length);
  });

  // --------------------------------------------------------------------------
  // Test 19: Attempt abandonment cannot delete or affect another attempt's data
  // --------------------------------------------------------------------------
  await test("19. Attempt abandonment cannot delete or affect another attempt's data", async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    const identity1: StagingAttemptIdentity = { ...baseIdentity, transcriptionAttemptId: 'att_1', leaseGeneration: 1 };
    const identity2: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptionAttemptId: 'att_2',
      leaseGeneration: 2,
      leaseOwner: 'worker-2',
    };

    const prep1 = prepareStagedChunks({ identity: identity1, rawSegments: createSampleRawSegments(2) });
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 1 }));
    await adapter.initStagingAttempt(identity1, {
      expectedChunkCount: prep1.chunks.length,
      totalSegments: prep1.totalSegments,
      totalBytes: prep1.totalBytes,
      storageMode: prep1.storageMode,
      manifest: prep1.manifest,
    });

    const prep2 = prepareStagedChunks({ identity: identity2, rawSegments: createSampleRawSegments(2) });
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 2, leaseOwner: 'worker-2' }));
    await adapter.initStagingAttempt(identity2, {
      expectedChunkCount: prep2.chunks.length,
      totalSegments: prep2.totalSegments,
      totalBytes: prep2.totalBytes,
      storageMode: prep2.storageMode,
      manifest: prep2.manifest,
    });

    // Abandon attempt 1
    await adapter.abandonStagingAttempt(identity1, 'Worker timed out');

    const att1 = await adapter.getStagingAttempt(identity1);
    const att2 = await adapter.getStagingAttempt(identity2);

    assert.equal(att1?.status, 'abandoned');
    assert.equal(att1?.abandonReason, 'Worker timed out');
    assert.equal(att2?.status, 'staging');
    assert.equal(att2?.abandonReason, undefined);
  });

  // --------------------------------------------------------------------------
  // Test 20: Transaction retry does not duplicate or corrupt chunks
  // --------------------------------------------------------------------------
  await test('20. Transaction retry does not duplicate or corrupt chunks', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // Configure 1 transient transaction failure (forces retry)
    db.txRunCount = 0;
    db.txFailCount = 1;

    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    // Verify transaction ran twice (1 failure + 1 success)
    assert.equal(db.txRunCount, 2);

    // Verify chunk is accurately written without duplication
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const chunkPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}/chunks/${prep.chunks[0].stagedChunkId}`;
    assert.ok(db.docs.has(chunkPath));

    const attemptDoc = db.docs.get(`recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}`);
    // persistedChunkCount must reflect exact chunks count (not doubled)
    assert.equal(attemptDoc?.persistedChunkCount, prep.chunks.length);
  });

  // ==========================================================================
  // Step 1 Regression Tests: Staging Attempt Identity Integrity
  // ==========================================================================

  // --------------------------------------------------------------------------
  // Test 21: Identical identity & manifest: retry is idempotent
  // --------------------------------------------------------------------------
  await test('21. Identical identity & manifest: retry is idempotent', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(3) });
    const firstInit = await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    assert.ok(firstInit);
    assert.equal(firstInit.status, 'staging');

    // Re-initialize with exact same identity and manifest
    const retryInit = await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    assert.deepEqual(retryInit, firstInit);

    // Verify getStagingAttempt returns matching record
    const retrieved = await adapter.getStagingAttempt(baseIdentity);
    assert.ok(retrieved);
    assert.ok(stagingIdentitiesEqual(retrieved.identity, baseIdentity));
  });

  // --------------------------------------------------------------------------
  // Test 22: Mismatched jobId: rejected with ATTEMPT_IDENTITY_CONFLICT
  // --------------------------------------------------------------------------
  await test('22. Mismatched jobId: rejected with ATTEMPT_IDENTITY_CONFLICT', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    const conflictingIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      jobId: 'job_rec_1_different_worker_run',
    };

    await assert.rejects(
      async () => {
        await adapter.initStagingAttempt(conflictingIdentity, {
          expectedChunkCount: prep.chunks.length,
          totalSegments: prep.totalSegments,
          totalBytes: prep.totalBytes,
          storageMode: prep.storageMode,
          manifest: prep.manifest,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    // getStagingAttempt with conflicting jobId returns null
    const retrieved = await adapter.getStagingAttempt(conflictingIdentity);
    assert.equal(retrieved, null);
  });

  // --------------------------------------------------------------------------
  // Test 23: Mismatched transcriptVersion: rejected with ATTEMPT_IDENTITY_CONFLICT
  // --------------------------------------------------------------------------
  await test('23. Mismatched transcriptVersion: rejected with ATTEMPT_IDENTITY_CONFLICT', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    const conflictingIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptVersion: 2,
    };

    await assert.rejects(
      async () => {
        await adapter.initStagingAttempt(conflictingIdentity, {
          expectedChunkCount: prep.chunks.length,
          totalSegments: prep.totalSegments,
          totalBytes: prep.totalBytes,
          storageMode: prep.storageMode,
          manifest: prep.manifest,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    const retrieved = await adapter.getStagingAttempt(conflictingIdentity);
    assert.equal(retrieved, null);
  });

  // --------------------------------------------------------------------------
  // Test 24: Mismatched leaseOwner: rejected with ATTEMPT_IDENTITY_CONFLICT
  // --------------------------------------------------------------------------
  await test('24. Mismatched leaseOwner: rejected with ATTEMPT_IDENTITY_CONFLICT', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    const conflictingIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      leaseOwner: 'worker-pod-adversary',
    };

    await assert.rejects(
      async () => {
        await adapter.initStagingAttempt(conflictingIdentity, {
          expectedChunkCount: prep.chunks.length,
          totalSegments: prep.totalSegments,
          totalBytes: prep.totalBytes,
          storageMode: prep.storageMode,
          manifest: prep.manifest,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    const retrieved = await adapter.getStagingAttempt(conflictingIdentity);
    assert.equal(retrieved, null);
  });

  // --------------------------------------------------------------------------
  // Test 25: Mismatched leaseGeneration: rejected with ATTEMPT_IDENTITY_CONFLICT
  // --------------------------------------------------------------------------
  await test('25. Mismatched leaseGeneration: rejected with ATTEMPT_IDENTITY_CONFLICT', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // Directly simulate a collision scenario where the doc has a different stored leaseGeneration
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const docPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}`;
    const storedDoc = db.docs.get(docPath);
    assert.ok(storedDoc);

    // Stored doc has leaseGeneration = 999
    storedDoc.identity = { ...storedDoc.identity, leaseGeneration: 999 };

    await assert.rejects(
      async () => {
        await adapter.initStagingAttempt(baseIdentity, {
          expectedChunkCount: prep.chunks.length,
          totalSegments: prep.totalSegments,
          totalBytes: prep.totalBytes,
          storageMode: prep.storageMode,
          manifest: prep.manifest,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    const retrieved = await adapter.getStagingAttempt(baseIdentity);
    assert.equal(retrieved, null);
  });

  // --------------------------------------------------------------------------
  // Test 26: Mismatched identity cannot be modified by writeStagedChunkBatch
  // --------------------------------------------------------------------------
  await test('26. Mismatched identity cannot be modified by writeStagedChunkBatch', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // Job matches leaseOwner and leaseGeneration, but identity has mismatched transcriptVersion
    const mismatchedIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptVersion: 2,
    };

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(mismatchedIdentity, prep.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    // Verify no chunks were written
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const attemptDoc = db.docs.get(`recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}`);
    assert.equal(attemptDoc?.persistedChunkCount, 0);
  });

  // --------------------------------------------------------------------------
  // Test 27: Mismatched identity cannot be published by publishTranscriptVersion
  // --------------------------------------------------------------------------
  await test('27. Mismatched identity cannot be published by publishTranscriptVersion', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const mismatchedIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptVersion: 2,
    };

    await assert.rejects(
      async () => {
        await adapter.publishTranscriptVersion({
          identity: mismatchedIdentity,
          userId: 'user_1',
          contentHash: 'hash-1234',
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    // Verify recording remains unpublished
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;
    assert.equal(recDoc.activeTranscriptVersion, undefined);

    // Verify version 2 metadata was not written
    const metaDoc = db.docs.get('recordings/rec_1/transcriptVersions/2');
    assert.equal(metaDoc, undefined);
  });

  // --------------------------------------------------------------------------
  // Test 28: Mismatched identity cannot be abandoned by abandonStagingAttempt
  // --------------------------------------------------------------------------
  await test('28. Mismatched identity cannot be abandoned by abandonStagingAttempt', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    const mismatchedIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptVersion: 2,
    };

    await assert.rejects(
      async () => {
        await adapter.abandonStagingAttempt(mismatchedIdentity, 'Attempted rogue abandon');
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    // Verify original attempt remains in staging status
    const attempt = await adapter.getStagingAttempt(baseIdentity);
    assert.ok(attempt);
    assert.equal(attempt.status, 'staging');
    assert.equal(attempt.abandonReason, undefined);
  });

  // --------------------------------------------------------------------------
  // Test 29: Missing attempt cannot be silently created by writeStagedChunkBatch
  // --------------------------------------------------------------------------
  await test('29. Missing attempt cannot be silently created by writeStagedChunkBatch', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    // Intentionally omit initStagingAttempt!

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_NOT_FOUND');
        assert.match(err.message, /not found/);
        return true;
      }
    );

    // Verify attempt doc was NOT created
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const attemptDoc = db.docs.get(`recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}`);
    assert.equal(attemptDoc, undefined);

    // Verify no chunk documents exist
    const chunkPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}/chunks/${prep.chunks[0].stagedChunkId}`;
    assert.equal(db.docs.has(chunkPath), false);
  });

  // --------------------------------------------------------------------------
  // Test 30: Existing valid staging, publication, and retry behavior continues to work
  // --------------------------------------------------------------------------
  await test('30. Existing valid staging, publication, and retry behavior continues to work', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(4) });

    // 1. Init staging attempt
    const initRes = await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    assert.equal(initRes.status, 'staging');

    // 2. Write chunks
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    // 3. Verify staged attempt
    const verification = await adapter.verifyStagedAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
    });
    assert.equal(verification.valid, true);

    // 4. Publish transcript version
    const pubRes = await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-e2e-valid',
      targetLanguageStrategy: 'original_transcript',
    });
    assert.equal(pubRes.published, true);
    assert.equal(pubRes.version, 1);

    // 5. Idempotent publish retry
    const retryPub = await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      contentHash: 'hash-e2e-valid',
    });
    assert.equal(retryPub.published, true);
    assert.equal(retryPub.alreadyPublished, true);

    // 6. Read back published chunks
    const chunk0 = await adapter.getPublishedChunk(baseIdentity.recordingId, 1, 0);
    assert.ok(chunk0);
    assert.equal(chunk0.recordingId, baseIdentity.recordingId);
    assert.equal(chunk0.version, 1);
    assert.equal(chunk0.chunkIndex, 0);
  });

  // ==========================================================================
  // Step 1A Regression Tests: Staged-Read Identity Validation Gap
  // ==========================================================================

  // --------------------------------------------------------------------------
  // Test 31: Stored attempt with mismatched jobId cannot be read through readStagedChunks
  // --------------------------------------------------------------------------
  await test('31. Stored attempt with mismatched jobId cannot be read through readStagedChunks', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    // Snapshot database state before the attempt
    const docsSnapshotBefore = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );

    const conflictingIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      jobId: 'job_rec_1_other_worker_attempt',
    };

    await assert.rejects(
      async () => {
        await adapter.readStagedChunks(conflictingIdentity);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    // Assert that no stored documents were modified
    const docsSnapshotAfter = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );
    assert.equal(docsSnapshotAfter.size, docsSnapshotBefore.size);
    for (const [k, v] of docsSnapshotBefore) {
      assert.equal(docsSnapshotAfter.get(k), v, `Document at ${k} must not be modified`);
    }
  });

  // --------------------------------------------------------------------------
  // Test 32: Stored attempt with mismatched leaseOwner cannot be read through readStagedChunks
  // --------------------------------------------------------------------------
  await test('32. Stored attempt with mismatched leaseOwner cannot be read through readStagedChunks', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const docsSnapshotBefore = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );

    const conflictingIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      leaseOwner: 'worker-pod-adversary',
    };

    await assert.rejects(
      async () => {
        await adapter.readStagedChunks(conflictingIdentity);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    const docsSnapshotAfter = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );
    assert.equal(docsSnapshotAfter.size, docsSnapshotBefore.size);
    for (const [k, v] of docsSnapshotBefore) {
      assert.equal(docsSnapshotAfter.get(k), v, `Document at ${k} must not be modified`);
    }
  });

  // --------------------------------------------------------------------------
  // Test 33: Stored attempt with mismatched transcriptVersion cannot be read through readStagedChunks
  // --------------------------------------------------------------------------
  await test('33. Stored attempt with mismatched transcriptVersion cannot be read through readStagedChunks', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const docsSnapshotBefore = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );

    const conflictingIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      transcriptVersion: 2,
    };

    await assert.rejects(
      async () => {
        await adapter.readStagedChunks(conflictingIdentity);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        assert.match(err.message, /Conflicting attempt identity/);
        return true;
      }
    );

    const docsSnapshotAfter = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );
    assert.equal(docsSnapshotAfter.size, docsSnapshotBefore.size);
    for (const [k, v] of docsSnapshotBefore) {
      assert.equal(docsSnapshotAfter.get(k), v, `Document at ${k} must not be modified`);
    }
  });

  // --------------------------------------------------------------------------
  // Test 34: Mismatched identity cannot obtain a successful verifyStagedAttempt result
  // --------------------------------------------------------------------------
  await test('34. Mismatched identity cannot obtain a successful verifyStagedAttempt result', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const docsSnapshotBefore = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );

    const mismatchedIdentity: StagingAttemptIdentity = {
      ...baseIdentity,
      jobId: 'different_job_id',
    };

    // Attempt verification with mismatched identity
    const verification = await adapter.verifyStagedAttempt(mismatchedIdentity);
    assert.equal(verification.valid, false, 'Verification result must not be successful for mismatched identity');
    assert.ok(
      verification.errors.length > 0,
      'Verification result must report errors explaining why verification failed'
    );

    // Confirm no documents were modified during verification
    const docsSnapshotAfter = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );
    assert.equal(docsSnapshotAfter.size, docsSnapshotBefore.size);
    for (const [k, v] of docsSnapshotBefore) {
      assert.equal(docsSnapshotAfter.get(k), v, `Document at ${k} must not be modified`);
    }
  });

  // --------------------------------------------------------------------------
  // Test 35: Missing attempt cannot return staged chunks through read operation
  // --------------------------------------------------------------------------
  await test('35. Missing attempt cannot return staged chunks through read operation', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Intentionally do NOT initialize any staging attempt document!
    // Even if orphan chunk docs existed in the collection, missing attempt must return []
    const attemptKey = buildStagedAttemptKey(baseIdentity);
    const orphanChunkPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${attemptKey}/chunks/orphan_chk`;
    db.docs.set(orphanChunkPath, {
      recordingId: baseIdentity.recordingId,
      transcriptionAttemptId: baseIdentity.transcriptionAttemptId,
      leaseGeneration: baseIdentity.leaseGeneration,
      version: baseIdentity.transcriptVersion,
      chunkIndex: 0,
      stagedChunkId: 'orphan_chk',
      segments: [],
    });

    const docsSnapshotBefore = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );

    const chunks = await adapter.readStagedChunks(baseIdentity);
    assert.deepEqual(chunks, [], 'Missing attempt must return empty chunk array');

    // Confirm no documents were created or modified
    const docsSnapshotAfter = new Map(
      Array.from(db.docs.entries()).map(([k, v]) => [k, JSON.stringify(v)])
    );
    assert.equal(docsSnapshotAfter.size, docsSnapshotBefore.size);
    for (const [k, v] of docsSnapshotBefore) {
      assert.equal(docsSnapshotAfter.get(k), v, `Document at ${k} must not be modified`);
    }
  });

  // --------------------------------------------------------------------------
  // Test 36: Existing valid staged reads and verification continue working (direct-read and transaction fallback)
  // --------------------------------------------------------------------------
  await test('36. Existing valid staged reads and verification continue working (direct-read and transaction fallback)', async () => {
    // Part A: Direct-read path
    const dbDirect = new MockFirestoreDatabase();
    const adapterDirect = createFirestoreTranscriptStagingAdapter(dbDirect, {
      nowProvider: () => FIXED_NOW,
    });

    dbDirect.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(3) });
    await adapterDirect.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapterDirect.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const directChunks = await adapterDirect.readStagedChunks(baseIdentity);
    assert.equal(directChunks.length, prep.chunks.length);
    assert.equal(directChunks[0].chunkIndex, 0);

    const directVerification = await adapterDirect.verifyStagedAttempt(baseIdentity);
    assert.equal(directVerification.valid, true);

    // Part B: Transaction-fallback path (where attemptDoc.get is undefined)
    class MockFirestoreNoStandaloneGet extends MockFirestoreDatabase {
      override createDocRef(docPath: string): FirestoreDocRefLike {
        const ref = super.createDocRef(docPath);
        delete (ref as any).get;
        return ref;
      }
    }

    const dbTxFallback = new MockFirestoreNoStandaloneGet();
    const adapterTxFallback = createFirestoreTranscriptStagingAdapter(dbTxFallback, {
      nowProvider: () => FIXED_NOW,
    });

    dbTxFallback.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    await adapterTxFallback.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapterTxFallback.writeStagedChunkBatch(baseIdentity, prep.chunks);

    // Valid read on transaction-fallback path succeeds
    const txFallbackChunks = await adapterTxFallback.readStagedChunks(baseIdentity);
    assert.equal(txFallbackChunks.length, prep.chunks.length);
    assert.equal(txFallbackChunks[0].chunkIndex, 0);

    // Mismatched read on transaction-fallback path also rejects with ATTEMPT_IDENTITY_CONFLICT
    await assert.rejects(
      async () => {
        await adapterTxFallback.readStagedChunks({
          ...baseIdentity,
          jobId: 'conflicting_job_id_fallback',
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'ATTEMPT_IDENTITY_CONFLICT');
        return true;
      }
    );
  });

  // ==========================================================================
  // Phase 2, Step 2A: Firestore Adapter Batch Bounds & Payload Budget Tests
  // ==========================================================================

  // --------------------------------------------------------------------------
  // Test 37: writeStagedChunkBatch enforces application transaction payload budget (8 MiB)
  // --------------------------------------------------------------------------
  await test('37. writeStagedChunkBatch enforces application transaction payload budget (8 MiB budget for 10 MiB limit)', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: 10,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // 9 chunks of 1 MiB each = 9 MiB (exceeds 8 MiB application budget)
    const bigText = 'x'.repeat(1024 * 1024);
    const oversizedPayloadChunks: StagedTranscriptChunkDocument[] = Array.from({ length: 9 }, (_, i) => ({
      recordingId: baseIdentity.recordingId,
      jobId: baseIdentity.jobId,
      transcriptionAttemptId: baseIdentity.transcriptionAttemptId,
      leaseGeneration: baseIdentity.leaseGeneration,
      version: baseIdentity.transcriptVersion,
      chunkIndex: i,
      stagedChunkId: `chk_over_${i}`,
      byteLength: bigText.length,
      segmentCount: 1,
      checksum: 'chksum',
      segments: [{ segmentId: `seg_${i}`, speaker: 'A', text: bigText, startTime: 0, endTime: 1 }],
      createdAt: new Date(FIXED_NOW).toISOString(),
      updatedAt: new Date(FIXED_NOW).toISOString(),
    }));

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, oversizedPayloadChunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /exceeds application payload budget of 8388608 bytes/);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 38: writeStagedChunkBatch accounts for updated attempt record and manifest in request size
  // --------------------------------------------------------------------------
  await test('38. writeStagedChunkBatch accounts for updated attempt record and manifest in request size', async () => {
    const identity = { ...baseIdentity, transcriptionAttemptId: 'att_est_accounting' };
    const rawSegments = Array.from({ length: 30 }, (_, i) => ({
      speaker: 'SPEAKER_00',
      text: `Text segment index ${i} with moderate text length for manifest test.`,
      startTime: i,
      endTime: i + 0.9,
    }));

    const prep = prepareStagedChunks({ identity, rawSegments, maxSegmentsPerChunk: 2 });
    assert.equal(prep.chunks.length, 15);

    const initialAttemptRecord: StagingAttemptRecord = {
      identity,
      status: 'staging' as const,
      expectedChunkCount: 15,
      persistedChunkCount: 0,
      totalSegments: 30,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const updatedAttemptPayload: Record<string, any> = {
      ...initialAttemptRecord,
      persistedChunkCount: 3, // incremented count
      updatedAt: new Date(FIXED_NOW).toISOString(), // updated timestamp
      serverUpdatedAt: { _methodName: 'serverTimestamp' }, // transform
    };

    const initialEstimate = estimateTransactionRequestBytes(prep.chunks.slice(0, 3), initialAttemptRecord, {
      recordingId: identity.recordingId,
      hasServerTimestamp: false,
    });

    const updatedEstimate = estimateTransactionRequestBytes(prep.chunks.slice(0, 3), updatedAttemptPayload, {
      recordingId: identity.recordingId,
      hasServerTimestamp: true,
    });

    assert.ok(initialEstimate.chunkPayloadBytes > 0, 'Chunk payload bytes must be greater than 0');
    assert.ok(initialEstimate.attemptRecordBytes > 500, 'Attempt record bytes must reflect manifest size');
    assert.ok(
      updatedEstimate.attemptRecordBytes > initialEstimate.attemptRecordBytes,
      'Updated attempt payload must account for incremented chunk count, updated timestamp, and transform'
    );
    assert.ok(updatedEstimate.pathOverheadBytes > 0, 'Path overhead bytes must reflect doc paths');
    assert.ok(
      updatedEstimate.framingOverheadBytes >= 4 * (256 + 128),
      'Framing must account for 3 chunks + 1 attempt doc plus transform allowance'
    );
    assert.equal(updatedEstimate.isWithinBudget, true);
  });

  // --------------------------------------------------------------------------
  // Test 39: writeStagedChunkBatch rejects batch where text bytes are under budget but total estimated request size exceeds budget
  // --------------------------------------------------------------------------
  await test('39. writeStagedChunkBatch rejects batch where text bytes are under budget but total estimated request size exceeds budget', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: 86,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // 86 chunks of 95 KiB text each = 8,366,080 bytes text (strictly under 8 MiB = 8,388,608 bytes)
    // But segment metadata, chunk attributes, and framing push estimated request size over 8.4 MiB (> 8 MiB)
    const text95k = 'a'.repeat(95 * 1024);
    const oversizedRequestChunks: StagedTranscriptChunkDocument[] = Array.from({ length: 86 }, (_, i) => ({
      recordingId: baseIdentity.recordingId,
      jobId: baseIdentity.jobId,
      transcriptionAttemptId: baseIdentity.transcriptionAttemptId,
      leaseGeneration: baseIdentity.leaseGeneration,
      version: baseIdentity.transcriptVersion,
      chunkIndex: i,
      stagedChunkId: `chk_overflow_${i}`,
      byteLength: text95k.length,
      segmentCount: 1,
      checksum: 'chksum_metadata_rich',
      segments: [
        {
          segmentId: `seg_${i}_extensive_uuid_key_identifier_with_padding_1234567890`,
          speaker: 'SPEAKER_LONG_DETAILED_IDENTIFIER_NAME',
          text: text95k,
          startTime: i * 10,
          endTime: i * 10 + 9,
        },
      ],
      createdAt: new Date(FIXED_NOW).toISOString(),
      updatedAt: new Date(FIXED_NOW).toISOString(),
    }));

    const rawTextSum = oversizedRequestChunks.reduce((acc, c) => acc + c.byteLength, 0);
    assert.ok(
      rawTextSum < MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
      `Raw text sum (${rawTextSum}) should be strictly under 8 MiB (${MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES})`
    );

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, oversizedRequestChunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /exceeds application payload budget/);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 40: writeStagedChunkBatch preserves read-before-write discipline in Firestore transaction
  // --------------------------------------------------------------------------
  await test('40. writeStagedChunkBatch preserves read-before-write discipline in Firestore transaction', async () => {
    const db = new MockFirestoreDatabase();
    db.enforceReadBeforeWrite = true;
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    // writeStagedChunkBatch executes transaction with enforceReadBeforeWrite active
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const attempt = await adapter.getStagingAttempt(baseIdentity);
    assert.equal(attempt?.persistedChunkCount, prep.chunks.length);
  });

  // --------------------------------------------------------------------------
  // Test 41: stageTranscriptChunks with Firestore adapter persists multiple batches without omissions
  // --------------------------------------------------------------------------
  await test('41. stageTranscriptChunks with Firestore adapter persists multiple batches without omissions', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    // 400 segments -> 2 chunks
    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(400) });
    assert.equal(prep.chunks.length, 2);

    const staged = await stageTranscriptChunks({
      identity: baseIdentity,
      chunks: prep.chunks,
      adapter,
      metadata: prep,
      batchSize: 1, // 2 separate batches of 1 chunk each
    });

    assert.equal(staged.status, 'staging');
    assert.equal(staged.expectedChunkCount, 2);

    const readChunks = await adapter.readStagedChunks(baseIdentity);
    assert.equal(readChunks.length, 2);
    assert.equal(readChunks[0].chunkIndex, 0);
    assert.equal(readChunks[1].chunkIndex, 1);
  });

  // --------------------------------------------------------------------------
  // Test 42: stageTranscriptChunks rejects invalid batch sizes upfront before Firestore operations
  // --------------------------------------------------------------------------
  await test('42. stageTranscriptChunks rejects invalid batch sizes upfront before Firestore operations', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Intentionally do NOT populate job document!
    // If batchSize validation happens upfront, it will throw INVALID_STAGING_BATCH_SIZE
    // rather than JOB_NOT_FOUND or attempting any database writes.
    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(2) });

    for (const invalid of [0, -1, 1.5, NaN, Infinity, 101]) {
      await assert.rejects(
        async () => {
          await stageTranscriptChunks({
            identity: baseIdentity,
            chunks: prep.chunks,
            adapter,
            metadata: prep,
            batchSize: invalid,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptStagingError);
          assert.equal(err.code, 'INVALID_STAGING_BATCH_SIZE');
          return true;
        }
      );
    }

    // Confirm that zero documents exist in database
    assert.equal(db.docs.size, 0);
  });

  // --------------------------------------------------------------------------
  // Test 43: writeStagedChunkBatch accounts for server timestamp transforms in request size estimation
  // --------------------------------------------------------------------------
  await test('43. writeStagedChunkBatch accounts for server timestamp transforms in request size estimation', async () => {
    const identity = { ...baseIdentity, transcriptionAttemptId: 'att_timestamp_est' };
    const prep = prepareStagedChunks({ identity, rawSegments: createSampleRawSegments(2) });

    const withoutTs = estimateTransactionRequestBytes(prep.chunks, null, {
      recordingId: identity.recordingId,
      hasServerTimestamp: false,
    });

    const withTs = estimateTransactionRequestBytes(prep.chunks, null, {
      recordingId: identity.recordingId,
      hasServerTimestamp: true,
    });

    assert.ok(
      withTs.framingOverheadBytes > withoutTs.framingOverheadBytes,
      'Framing overhead with server timestamp must exceed framing overhead without server timestamp'
    );
    assert.ok(
      withTs.estimatedBytes > withoutTs.estimatedBytes,
      'Estimated bytes with server timestamp must exceed without server timestamp'
    );
  });

  // --------------------------------------------------------------------------
  // Test 44: writeStagedChunkBatch accepts and persists batches within payload budget
  // --------------------------------------------------------------------------
  await test('44. writeStagedChunkBatch accepts and persists batches within payload budget', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
      serverTimestampProvider: () => ({ _methodName: 'serverTimestamp' }),
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(10) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const attempt = await adapter.getStagingAttempt(baseIdentity);
    assert.equal(attempt?.persistedChunkCount, prep.chunks.length);
    assert.ok(db.docs.has(`recordings/rec_1/stagedAttempts/${buildStagedAttemptKey(baseIdentity)}/chunks/${prep.chunks[0].stagedChunkId}`));
  });

  // --------------------------------------------------------------------------
  // Test 45: writeStagedChunkBatch submits to tx.set() the exact intended updated attempt payload that was estimated
  // --------------------------------------------------------------------------
  await test('45. writeStagedChunkBatch submits to tx.set() the exact intended updated attempt payload that was estimated', async () => {
    const db = new MockFirestoreDatabase();
    const serverTimestampSentinel = { _methodName: 'serverTimestamp' };
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
      serverTimestampProvider: () => serverTimestampSentinel,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    const prep = prepareStagedChunks({ identity: baseIdentity, rawSegments: createSampleRawSegments(4) });
    await adapter.initStagingAttempt(baseIdentity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    const expectedNowIso = new Date(FIXED_NOW).toISOString();
    db.setCalls = []; // Clear set calls from initStagingAttempt to inspect writeStagedChunkBatch writes specifically
    await adapter.writeStagedChunkBatch(baseIdentity, prep.chunks);

    const attemptPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${buildStagedAttemptKey(baseIdentity)}`;
    const attemptSetCall = db.setCalls.find((c) => c.path === attemptPath);
    assert.ok(attemptSetCall, 'Attempt document must be written via tx.set()');

    // Verify all updated attempt payload fields submitted to tx.set()
    assert.equal(attemptSetCall.data.persistedChunkCount, prep.chunks.length);
    assert.equal(attemptSetCall.data.updatedAt, expectedNowIso);
    assert.deepEqual(attemptSetCall.data.serverUpdatedAt, serverTimestampSentinel);
    assert.deepEqual(attemptSetCall.data.manifest, prep.manifest);
    assert.equal(attemptSetCall.data.expectedChunkCount, prep.chunks.length);

    // Verify stored state in database matches the submitted payload
    const stored = db.docs.get(attemptPath);
    assert.deepEqual(stored, attemptSetCall.data);
  });

  // --------------------------------------------------------------------------
  // Test 46: batch exceeding payload budget after including updated attempt record is rejected before any transaction writes
  // --------------------------------------------------------------------------
  await test('46. batch exceeding payload budget after including updated attempt record is rejected before any transaction writes', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());

    // Construct a large manifest with 1,000 entries (approx 95 KiB serialized)
    const largeManifestEntries = Array.from({ length: 1000 }, (_, i) => ({
      chunkIndex: i,
      segmentCount: 5,
      byteLength: 500,
      checksum: `chk_${i}_sha256_mock_digest_value_for_testing`,
    }));

    const attemptPath = `recordings/${baseIdentity.recordingId}/stagedAttempts/${buildStagedAttemptKey(baseIdentity)}`;
    db.docs.set(attemptPath, {
      identity: baseIdentity,
      status: 'staging',
      expectedChunkCount: 1000,
      persistedChunkCount: 0,
      totalSegments: 5000,
      totalBytes: 500000,
      storageMode: 'chunked_v2',
      manifest: {
        identity: baseIdentity,
        expectedChunkCount: 1000,
        totalSegments: 5000,
        totalBytes: 500000,
        orderedChunkIndexes: Array.from({ length: 1000 }, (_, i) => i),
        chunkManifest: largeManifestEntries,
        transcriptChecksum: 'fake-large-checksum',
        storageMode: 'chunked_v2',
        createdAt: new Date(FIXED_NOW).toISOString(),
      },
      createdAt: new Date(FIXED_NOW).toISOString(),
      updatedAt: new Date(FIXED_NOW).toISOString(),
    });

    // Construct 80 chunks of 103.5 KiB text each (~8.28 MiB text).
    // Preflight check uses baseline attempt record (2 KiB) -> ~8.33 MiB (< 8.388 MiB budget) -> Preflight PASSES.
    // Inside transaction, actual updated attempt payload with 1,000-entry manifest is ~95 KiB -> ~8.43 MiB (> 8.388 MiB) -> Transaction FAILS.
    const text103k = 'y'.repeat(103500);
    const borderChunks: StagedTranscriptChunkDocument[] = Array.from({ length: 80 }, (_, i) => ({
      recordingId: baseIdentity.recordingId,
      jobId: baseIdentity.jobId,
      transcriptionAttemptId: baseIdentity.transcriptionAttemptId,
      leaseGeneration: baseIdentity.leaseGeneration,
      version: baseIdentity.transcriptVersion,
      chunkIndex: i,
      stagedChunkId: `chk_border_${i}`,
      byteLength: text103k.length,
      segmentCount: 1,
      checksum: 'chksum_border',
      segments: [{ segmentId: `seg_${i}`, speaker: 'A', text: text103k, startTime: 0, endTime: 1 }],
      createdAt: new Date(FIXED_NOW).toISOString(),
      updatedAt: new Date(FIXED_NOW).toISOString(),
    }));

    const preflight = estimateTransactionRequestBytes(borderChunks, null, {
      recordingId: baseIdentity.recordingId,
    });
    assert.equal(preflight.isWithinBudget, true, 'Preflight estimate must pass with baseline attempt record');

    // Clear setCalls before running
    db.setCalls = [];

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, borderChunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /including updated attempt payload of/);
        assert.match(err.message, /exceeds application payload budget/);
        return true;
      }
    );

    // Verify zero writes were issued in the transaction
    assert.equal(db.setCalls.length, 0, 'No writes should be committed when rejected inside transaction');
    assert.equal(db.lastTxWrites.length, 0, 'No writes should be registered in lastTxWrites');
  });

  // --------------------------------------------------------------------------
  // Test 47: preflight check rejects oversized chunk payload before opening Firestore transaction
  // --------------------------------------------------------------------------
  await test('47. preflight check rejects oversized chunk payload before opening Firestore transaction', async () => {
    const db = new MockFirestoreDatabase();
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    // Intentionally do NOT populate job document or attempt document!
    // Construct 9 chunks of 1 MiB each = 9 MiB (> 8 MiB budget)
    const bigString = 'z'.repeat(1024 * 1024);
    const oversizedChunks: StagedTranscriptChunkDocument[] = Array.from({ length: 9 }, (_, i) => ({
      recordingId: baseIdentity.recordingId,
      jobId: baseIdentity.jobId,
      transcriptionAttemptId: baseIdentity.transcriptionAttemptId,
      leaseGeneration: baseIdentity.leaseGeneration,
      version: baseIdentity.transcriptVersion,
      chunkIndex: i,
      stagedChunkId: `chk_preflight_${i}`,
      byteLength: bigString.length,
      segmentCount: 1,
      checksum: 'chksum',
      segments: [{ segmentId: `seg_${i}`, speaker: 'A', text: bigString, startTime: 0, endTime: 1 }],
      createdAt: new Date(FIXED_NOW).toISOString(),
      updatedAt: new Date(FIXED_NOW).toISOString(),
    }));

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(baseIdentity, oversizedChunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.equal(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /exceeds application payload budget of 8388608 bytes/);
        return true;
      }
    );

    // Zero database operations performed: transaction was never opened
    assert.equal(db.txRunCount, 0, 'Firestore transaction must not be opened on preflight rejection');
    assert.equal(db.getCalls.length, 0, 'Zero get calls should occur on preflight rejection');
    assert.equal(db.setCalls.length, 0, 'Zero set calls should occur on preflight rejection');
  });

  // --------------------------------------------------------------------------
  // Test 48: Strict Firestore set() succeeds when optional staging/publication fields are undefined
  // --------------------------------------------------------------------------
  await test('48. Strict Firestore set() succeeds when sourceLanguage and optional fields are undefined', async () => {
    class ServerTimestampSentinel {
      readonly _sentinel = 'SERVER_TIMESTAMP';
    }

    function assertNoUndefinedValues(val: unknown, pathSoFar = 'root'): void {
      if (val === undefined) {
        throw new Error(`Value for argument "data" is not a valid Firestore document. Cannot use "undefined" as a Firestore value (found in field "${pathSoFar}").`);
      }
      if (val === null || typeof val !== 'object') return;
      if (val instanceof ServerTimestampSentinel) return;
      if (Array.isArray(val)) {
        val.forEach((item, idx) => assertNoUndefinedValues(item, `${pathSoFar}[${idx}]`));
        return;
      }
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        assertNoUndefinedValues(v, `${pathSoFar}.${k}`);
      }
    }

    const innerDb = new MockFirestoreDatabase();
    const capturedStrictSets = new Map<string, any>();
    const strictDb: FirestoreLike = {
      collection(name: string) {
        return innerDb.collection(name);
      },
      async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
        return innerDb.runTransaction(async (innerTx) => {
          const strictTx: FirestoreTransactionLike = {
            get: (ref) => innerTx.get(ref),
            set: (ref, data) => {
              assertNoUndefinedValues(data);
              capturedStrictSets.set(ref.path, data);
              innerTx.set(ref, data);
            },
          };
          return fn(strictTx);
        });
      },
    };

    const adapter = createFirestoreTranscriptStagingAdapter(strictDb, {
      nowProvider: () => FIXED_NOW,
      serverTimestampProvider: () => new ServerTimestampSentinel(),
    });

    innerDb.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    innerDb.docs.set('recordings/rec_1', createTestRecording());

    const prepared = prepareStagedChunks({
      identity: baseIdentity,
      rawSegments: createSampleRawSegments(2),
    });

    await stageTranscriptChunks({
      identity: baseIdentity,
      chunks: prepared.chunks,
      adapter,
      metadata: {
        totalSegments: prepared.totalSegments,
        totalBytes: prepared.totalBytes,
        storageMode: prepared.storageMode,
        sourceLanguage: undefined,
        inlineTranscript: undefined,
        manifest: prepared.manifest,
      },
    });

    const pub = await adapter.publishTranscriptVersion({
      identity: baseIdentity,
      userId: 'user_1',
      sourceLanguage: undefined,
      contentHash: undefined,
      targetLanguageStrategy: undefined,
    });

    assert.equal(pub.published, true);
    const versionDoc = capturedStrictSets.get('recordings/rec_1/transcriptVersions/1');
    assert.ok(versionDoc, 'Published version metadata must exist');
    assert.ok(!('sourceLanguage' in versionDoc), 'Undefined sourceLanguage must be omitted');
    assert.ok(versionDoc.serverUpdatedAt instanceof ServerTimestampSentinel, 'ServerTimestamp sentinel must be preserved');
  });

  // --------------------------------------------------------------------------
  // Test 49: IngestionJobFirestoreAdapter strips undefined fields in saveJob and saveRecording
  // --------------------------------------------------------------------------
  await test('49. IngestionJobFirestoreAdapter strips undefined fields while preserving sentinels', async () => {
    class ServerTimestampSentinel {
      readonly _sentinel = 'SERVER_TIMESTAMP';
    }

    function assertNoUndefinedValues(val: unknown, pathSoFar = 'root'): void {
      if (val === undefined) {
        throw new Error(`Cannot use "undefined" as a Firestore value (found in field "${pathSoFar}").`);
      }
      if (val === null || typeof val !== 'object') return;
      if (val instanceof ServerTimestampSentinel) return;
      if (Array.isArray(val)) {
        val.forEach((item, idx) => assertNoUndefinedValues(item, `${pathSoFar}[${idx}]`));
        return;
      }
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        assertNoUndefinedValues(v, `${pathSoFar}.${k}`);
      }
    }

    const stored = new Map<string, any>();
    const mockFs: any = {
      collection(collName: string) {
        return {
          doc(id: string) {
            return { id, path: `${collName}/${id}` };
          },
        };
      },
      async runTransaction(fn: any) {
        const tx = {
          async get(ref: any) {
            const val = stored.get(ref.path);
            return { exists: Boolean(val), data: () => val };
          },
          set(ref: any, data: any) {
            assertNoUndefinedValues(data);
            stored.set(ref.path, data);
          },
        };
        return fn(tx);
      },
    };

    const persistence = createFirestoreIngestionJobPersistenceAdapter(mockFs, {
      serverTimestampProvider: () => new ServerTimestampSentinel(),
    });

    const jobId = buildIngestionJobId({
      organizationId: 'org_1',
      userId: 'user_1',
      recordingId: 'rec_1',
      jobType: 'audio_transcription',
    });

    const job: IngestionJob = {
      ...createTestJob(),
      jobId,
      status: 'completed',
      result: {
        recordingId: 'rec_1',
        transcriptVersion: 1,
        sourceLanguage: undefined,
        summary: undefined,
        qualityScore: undefined,
      },
    };

    const rec: AudioToTextRecord = {
      ...createTestRecording(),
      projectId: undefined,
    };

    await persistence.runTransaction(async (tx) => {
      await tx.getRecording!(rec.id);
      await tx.saveJob(job);
      await tx.saveRecording!(rec);
    });

    const savedJob = stored.get(`ingestionJobs/${jobId}`);
    assert.ok(savedJob, 'Saved job must exist');
    assert.ok(!('sourceLanguage' in savedJob.result), 'Undefined result.sourceLanguage must be omitted');
    assert.ok(savedJob.serverUpdatedAt instanceof ServerTimestampSentinel, 'Sentinel must be preserved');
  });

  console.log('\n======================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
