/**
 * EchoNote Published Chunk Visibility & Reader Compatibility Test Suite
 *
 * Phase 2, Step 2.2.4B.1A: Verifies that normal transcript readers
 * (createFirestoreTranscriptChunkReader, getPaginatedTranscript) seamlessly
 * resolve chunks published via the Firestore staging adapter's immutable pointer design.
 *
 * Test Scenarios:
 * 1. A published multi-chunk transcript can be retrieved through the existing reader.
 * 2. All published segments are returned in the correct order.
 * 3. Unicode content is preserved across chunks and pages.
 * 4. Pagination returns complete, non-duplicated results across pages.
 * 5. The published version resolves the correct authoritative chunk source pointer.
 * 6. A different attempt's chunks cannot be returned.
 * 7. An unpublished attempt remains invisible.
 * 8. An abandoned attempt remains invisible.
 * 9. A previous published version remains readable after a newer version is published.
 * 10. Legacy inline transcript reading still works.
 * 11. dual_v1_v2 reading remains compatible.
 * 12. Missing published chunks fail closed rather than returning a misleading partial transcript.
 */

import assert from 'node:assert/strict';
import type {
  AudioToTextRecord,
  IngestionJob,
  TranscriptSegment,
} from '../types.js';
import {
  prepareStagedChunks,
  StagingAttemptIdentity,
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
import {
  createFirestoreTranscriptChunkReader,
} from '../lib/transcriptPaginationRoutes.js';
import {
  getPaginatedTranscript,
  TranscriptPaginationError,
} from '../lib/transcriptPaginationService.js';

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
    const pendingWrites = new Map<string, Record<string, any>>();
    let hasWritten = false;

    const tx: FirestoreTransactionLike = {
      get: async (docRef: FirestoreDocRefLike) => {
        if (hasWritten) {
          throw new Error('Firestore transactions require all reads before writes');
        }
        const norm = this.normalizePath(docRef.path);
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
        pendingWrites.set(norm, structuredClone(data));
      },
    };

    const result = await fn(tx);
    for (const [p, d] of pendingWrites.entries()) {
      this.docs.set(p, d);
    }
    return result;
  }
}

// ============================================================================
// Fixtures
// ============================================================================

const TEST_SECRET = 'test-cursor-fixture-'.padEnd(36, 'a');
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
    fileName: 'conference_call.mp3',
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

function createMultilingualSegments(count: number): Array<Omit<TranscriptSegment, 'segmentId'>> {
  const samples = [
    { speaker: 'Alice', text: 'Welcome everyone to the global quarterly sync! 🚀' },
    { speaker: 'Björn', text: 'Guten Tag! Die Architekturüberprüfung ist abgeschlossen.' },
    { speaker: 'Takeshi', text: 'こんにちは。データベースのレイテンシは大幅に改善されました。' },
    { speaker: 'Priya', text: 'नमस्ते, नई सुविधा का परीक्षण सफलतापूर्वक संपन्न हुआ।' },
    { speaker: 'Zaid', text: 'مرحبا بالجميع، مؤشرات الأداء ممتازة جدا.' },
    { speaker: 'Alice', text: 'Fantastic metrics and Unicode fidelity! ✨' },
  ];

  const segments: Array<Omit<TranscriptSegment, 'segmentId'>> = [];
  for (let i = 0; i < count; i++) {
    const s = samples[i % samples.length];
    segments.push({
      speaker: s.speaker,
      text: `[Seq ${i}] ${s.text}`,
      startTime: i * 10,
      endTime: (i + 1) * 10,
    });
  }
  return segments;
}

// ============================================================================
// Test Suite Execution
// ============================================================================

async function runTestSuite() {
  console.log('======================================================================');
  console.log('🧪 PUBLISHED CHUNK VISIBILITY & READER COMPATIBILITY (Step 2.2.4B.1A)');
  console.log('======================================================================\n');

  const identityV1: StagingAttemptIdentity = {
    recordingId: 'rec_1',
    jobId: 'job_rec_1_transcription',
    leaseOwner: 'worker-pod-1',
    leaseGeneration: 1,
    transcriptionAttemptId: 'att_v1_001',
    transcriptVersion: 1,
  };

  // Helper to setup a published version using the real staging adapter
  async function stageAndPublishVersion(
    db: MockFirestoreDatabase,
    identity: StagingAttemptIdentity,
    segments: Array<Omit<TranscriptSegment, 'segmentId'>>,
    maxSegmentsPerChunk = 3
  ) {
    const adapter = createFirestoreTranscriptStagingAdapter(db, {
      nowProvider: () => FIXED_NOW,
    });

    const prep = prepareStagedChunks({
      identity,
      rawSegments: segments,
      maxSegmentsPerChunk,
    });

    await adapter.initStagingAttempt(identity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      inlineTranscript: prep.inlineTranscript,
      manifest: prep.manifest,
    });

    await adapter.writeStagedChunkBatch(identity, prep.chunks);

    const pubResult = await adapter.publishTranscriptVersion({
      identity,
      userId: 'user_1',
      contentHash: 'hash-content-v1',
      targetLanguageStrategy: 'original_transcript',
    });

    return { adapter, prep, pubResult };
  }

  // --------------------------------------------------------------------------
  // Test 1: A published multi-chunk transcript can be retrieved through the existing reader
  // --------------------------------------------------------------------------
  await test('1. A published multi-chunk transcript can be retrieved through the existing reader', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const { prep } = await stageAndPublishVersion(db, identityV1, createMultilingualSegments(9), 3);
    assert.equal(prep.chunks.length, 3);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    const response = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      pageSize: 50,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(response.version, 1);
    assert.equal(response.source, 'versioned_chunks');
    assert.equal(response.segments.length, 9);
    assert.equal(response.hasMore, false);
  });

  // --------------------------------------------------------------------------
  // Test 2: All published segments are returned in the correct order
  // --------------------------------------------------------------------------
  await test('2. All published segments are returned in the correct order', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const raw = createMultilingualSegments(12);
    await stageAndPublishVersion(db, identityV1, raw, 4);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    const response = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      pageSize: 100,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(response.segments.length, 12);
    for (let i = 0; i < 12; i++) {
      assert.equal(response.segments[i].text, raw[i].text);
      assert.equal(response.segments[i].startTime, i * 10);
      assert.equal(response.segments[i].endTime, (i + 1) * 10);
    }
  });

  // --------------------------------------------------------------------------
  // Test 3: Unicode content is preserved across chunks and pages
  // --------------------------------------------------------------------------
  await test('3. Unicode content is preserved across chunks and pages', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const raw = createMultilingualSegments(6);
    await stageAndPublishVersion(db, identityV1, raw, 2);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    const page1 = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      pageSize: 3,
      cursorSecret: TEST_SECRET,
    });

    assert.ok(page1.nextCursor);
    assert.equal(page1.segments[0].text.includes('🚀'), true);
    assert.equal(page1.segments[1].text.includes('Guten Tag!'), true);
    assert.equal(page1.segments[2].text.includes('こんにちは'), true);

    const page2 = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      cursor: page1.nextCursor,
      pageSize: 3,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(page2.segments[0].text.includes('नमस्ते'), true);
    assert.equal(page2.segments[1].text.includes('مرحبا بالجميع'), true);
    assert.equal(page2.segments[2].text.includes('✨'), true);
  });

  // --------------------------------------------------------------------------
  // Test 4: Pagination returns complete, non-duplicated results across pages
  // --------------------------------------------------------------------------
  await test('4. Pagination returns complete, non-duplicated results across pages', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const raw = createMultilingualSegments(11);
    await stageAndPublishVersion(db, identityV1, raw, 3); // 4 chunks: 3, 3, 3, 2

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    const allRetrieved: string[] = [];
    let currentCursor: string | undefined = undefined;
    let pageCount = 0;

    do {
      const page = await getPaginatedTranscript({
        recording: {
          id: recDoc.id,
          activeTranscriptVersion: recDoc.activeTranscriptVersion,
          transcriptStorageMode: recDoc.transcriptStorageMode,
          transcript: recDoc.transcript,
        },
        chunkReader,
        pageSize: 4,
        cursor: currentCursor,
        cursorSecret: TEST_SECRET,
      });

      pageCount++;
      for (const seg of page.segments) {
        allRetrieved.push(seg.segmentId);
      }
      currentCursor = page.nextCursor ?? undefined;
    } while (currentCursor);

    assert.equal(allRetrieved.length, 11);
    assert.equal(pageCount, 3); // 4 + 4 + 3 = 11

    // Check no duplicate IDs
    const uniqueIds = new Set(allRetrieved);
    assert.equal(uniqueIds.size, 11);
  });

  // --------------------------------------------------------------------------
  // Test 5: The published version resolves the correct authoritative chunk source pointer
  // --------------------------------------------------------------------------
  await test('5. The published version resolves the correct authoritative chunk source pointer', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    await stageAndPublishVersion(db, identityV1, createMultilingualSegments(4), 2);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const versionMeta = await chunkReader.getVersionMetadata('rec_1', 1);

    assert.ok(versionMeta);
    assert.equal(versionMeta.published, true);
    assert.equal(versionMeta.chunkSource, 'staged_attempt');
    assert.equal(versionMeta.stagedAttemptKey, buildStagedAttemptKey(identityV1));
    assert.ok(versionMeta.chunkPathPattern?.includes('stagedAttempts'));

    // Check that getChunk returns the chunk through this pointer
    const chunk0 = await chunkReader.getChunk('rec_1', 1, 0);
    assert.ok(chunk0);
    assert.equal(chunk0.recordingId, 'rec_1');
    assert.equal(chunk0.version, 1);
    assert.equal(chunk0.chunkIndex, 0);
    assert.equal(chunk0.segments.length, 2);
  });

  // --------------------------------------------------------------------------
  // Test 6: A different attempt's chunks cannot be returned
  // --------------------------------------------------------------------------
  await test("6. A different attempt's chunks cannot be returned", async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    // Publish Version 1 via Attempt 1
    await stageAndPublishVersion(db, identityV1, [
      { speaker: 'S1', text: 'Version 1 text', startTime: 0, endTime: 5 },
    ]);

    // Stage an orphaned Attempt 2 in gen 2 with different text, NOT published
    const identityGen2: StagingAttemptIdentity = {
      ...identityV1,
      leaseGeneration: 2,
      transcriptionAttemptId: 'att_v1_orphaned_002',
    };
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 2 }));
    const adapter = createFirestoreTranscriptStagingAdapter(db, { nowProvider: () => FIXED_NOW });
    const prep2 = prepareStagedChunks({
      identity: identityGen2,
      rawSegments: [{ speaker: 'S2', text: 'ORPHANED ATTEMPT TEXT', startTime: 0, endTime: 5 }],
    });
    await adapter.initStagingAttempt(identityGen2, {
      expectedChunkCount: prep2.chunks.length,
      totalSegments: prep2.totalSegments,
      totalBytes: prep2.totalBytes,
      storageMode: prep2.storageMode,
      manifest: prep2.manifest,
    });
    await adapter.writeStagedChunkBatch(identityGen2, prep2.chunks);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    const response = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: 1,
        transcriptStorageMode: 'chunked_v2',
        transcript: [],
      },
      chunkReader,
      pageSize: 50,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(response.segments.length, 1);
    assert.equal(response.segments[0].text, 'Version 1 text');
    assert.equal(response.segments[0].text.includes('ORPHANED'), false);
  });

  // --------------------------------------------------------------------------
  // Test 7: An unpublished attempt remains invisible
  // --------------------------------------------------------------------------
  await test('7. An unpublished attempt remains invisible', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    // Stage attempt but do NOT publish
    const adapter = createFirestoreTranscriptStagingAdapter(db, { nowProvider: () => FIXED_NOW });
    const prep = prepareStagedChunks({
      identity: identityV1,
      rawSegments: createMultilingualSegments(3),
    });
    await adapter.initStagingAttempt(identityV1, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(identityV1, prep.chunks);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);

    // Reader getVersionMetadata returns null
    const meta = await chunkReader.getVersionMetadata('rec_1', 1);
    assert.equal(meta, null);

    // Reader getChunk returns null
    const chunk = await chunkReader.getChunk('rec_1', 1, 0);
    assert.equal(chunk, null);

    // Paginated transcript fails with VERSION_NOT_FOUND (404)
    await assert.rejects(
      async () => {
        await getPaginatedTranscript({
          recording: {
            id: 'rec_1',
            activeTranscriptVersion: 1,
            transcriptStorageMode: 'chunked_v2',
            transcript: [],
          },
          chunkReader,
          cursorSecret: TEST_SECRET,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptPaginationError);
        assert.equal(err.code, 'VERSION_NOT_FOUND');
        assert.equal(err.status, 404);
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 8: An abandoned attempt remains invisible
  // --------------------------------------------------------------------------
  await test('8. An abandoned attempt remains invisible', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const adapter = createFirestoreTranscriptStagingAdapter(db, { nowProvider: () => FIXED_NOW });
    const prep = prepareStagedChunks({
      identity: identityV1,
      rawSegments: createMultilingualSegments(3),
    });
    await adapter.initStagingAttempt(identityV1, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });
    await adapter.writeStagedChunkBatch(identityV1, prep.chunks);
    await adapter.abandonStagingAttempt(identityV1, 'Worker timed out');

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const chunk = await chunkReader.getChunk('rec_1', 1, 0);
    assert.equal(chunk, null);

    await assert.rejects(
      async () => {
        await getPaginatedTranscript({
          recording: {
            id: 'rec_1',
            activeTranscriptVersion: 1,
            transcriptStorageMode: 'chunked_v2',
            transcript: [],
          },
          chunkReader,
          cursorSecret: TEST_SECRET,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptPaginationError);
        assert.equal(err.code, 'VERSION_NOT_FOUND');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // Test 9: A previous published version remains readable after a newer version is published
  // --------------------------------------------------------------------------
  await test('9. A previous published version remains readable after a newer version is published', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 1 }));
    db.docs.set('recordings/rec_1', createTestRecording());

    // Publish Version 1
    await stageAndPublishVersion(db, identityV1, [
      { speaker: 'S1', text: 'Original v1 text line 1', startTime: 0, endTime: 5 },
      { speaker: 'S2', text: 'Original v1 text line 2', startTime: 5, endTime: 10 },
    ]);

    // Publish Version 2
    const identityV2: StagingAttemptIdentity = {
      recordingId: 'rec_1',
      jobId: 'job_rec_1_transcription',
      leaseOwner: 'worker-pod-2',
      leaseGeneration: 2,
      transcriptionAttemptId: 'att_v2_002',
      transcriptVersion: 2,
    };
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob({ leaseGeneration: 2, leaseOwner: 'worker-pod-2' }));
    await stageAndPublishVersion(db, identityV2, [
      { speaker: 'S1', text: 'Re-transcribed v2 text line 1', startTime: 0, endTime: 5 },
      { speaker: 'S2', text: 'Re-transcribed v2 text line 2', startTime: 5, endTime: 10 },
      { speaker: 'S3', text: 'Re-transcribed v2 text line 3', startTime: 10, endTime: 15 },
    ]);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    // Active version should now be 2
    assert.equal(recDoc.activeTranscriptVersion, 2);

    // Reading without requestedVersion yields v2
    const readActive = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      cursorSecret: TEST_SECRET,
    });
    assert.equal(readActive.version, 2);
    assert.equal(readActive.segments.length, 3);
    assert.equal(readActive.segments[0].text, 'Re-transcribed v2 text line 1');

    // Explicitly reading version 1 yields v1
    const readV1 = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      requestedVersion: 1,
      cursorSecret: TEST_SECRET,
    });
    assert.equal(readV1.version, 1);
    assert.equal(readV1.segments.length, 2);
    assert.equal(readV1.segments[0].text, 'Original v1 text line 1');
  });

  // --------------------------------------------------------------------------
  // Test 10: Legacy inline transcript reading still works
  // --------------------------------------------------------------------------
  await test('10. Legacy inline transcript reading still works', async () => {
    const db = new MockFirestoreDatabase();
    const legacyRecording = createTestRecording({
      transcriptStorageMode: 'inline_v1',
      activeTranscriptVersion: undefined,
      transcript: [
        { speaker: 'LegacySpeaker', text: 'Legacy inline spoken segment', startTime: 0, endTime: 4 },
      ],
    });
    db.docs.set('recordings/rec_1', legacyRecording);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const response = await getPaginatedTranscript({
      recording: {
        id: legacyRecording.id,
        activeTranscriptVersion: legacyRecording.activeTranscriptVersion,
        transcriptStorageMode: legacyRecording.transcriptStorageMode,
        transcript: legacyRecording.transcript,
      },
      chunkReader,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(response.source, 'legacy_inline');
    assert.equal(response.segments.length, 1);
    assert.equal(response.segments[0].speaker, 'LegacySpeaker');
    assert.ok(response.segments[0].segmentId); // Synthesized deterministic ID
  });

  // --------------------------------------------------------------------------
  // Test 11: dual_v1_v2 reading remains compatible
  // --------------------------------------------------------------------------
  await test('11. dual_v1_v2 reading remains compatible', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const { prep } = await stageAndPublishVersion(db, identityV1, createMultilingualSegments(4), 2);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    // In dual_v1_v2 mode, recording has activeTranscriptVersion = 1 AND inline transcript projection
    assert.equal(recDoc.activeTranscriptVersion, 1);
    assert.equal(recDoc.transcriptStorageMode, 'dual_v1_v2');
    assert.ok(Array.isArray(recDoc.transcript));
    assert.equal(recDoc.transcript.length, 4);

    // Normal chunk reader retrieves versioned chunks
    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const paginated = await getPaginatedTranscript({
      recording: {
        id: recDoc.id,
        activeTranscriptVersion: recDoc.activeTranscriptVersion,
        transcriptStorageMode: recDoc.transcriptStorageMode,
        transcript: recDoc.transcript,
      },
      chunkReader,
      cursorSecret: TEST_SECRET,
    });

    assert.equal(paginated.source, 'versioned_chunks');
    assert.equal(paginated.storageMode, 'dual_v1_v2');
    assert.equal(paginated.segments.length, 4);

    // Legacy reader inspecting raw recording doc still finds inline transcript
    assert.equal(recDoc.transcript[0].text, prep.chunks[0].segments[0].text);
  });

  // --------------------------------------------------------------------------
  // Test 12: Missing published chunks fail closed rather than returning a misleading complete transcript
  // --------------------------------------------------------------------------
  await test('12. Missing published chunks fail closed rather than returning a misleading complete transcript', async () => {
    const db = new MockFirestoreDatabase();
    db.docs.set('ingestionJobs/job_rec_1_transcription', createTestJob());
    db.docs.set('recordings/rec_1', createTestRecording());

    const { prep } = await stageAndPublishVersion(db, identityV1, createMultilingualSegments(6), 2);
    assert.equal(prep.chunks.length, 3);

    // Simulate storage corruption: delete chunk 1 from Firestore
    const attemptKey = buildStagedAttemptKey(identityV1);
    const chunk1Id = prep.chunks[1].stagedChunkId;
    const chunk1Path = `recordings/rec_1/stagedAttempts/${attemptKey}/chunks/${chunk1Id}`;
    assert.ok(db.docs.has(chunk1Path));
    db.docs.delete(chunk1Path);

    const chunkReader = createFirestoreTranscriptChunkReader(db as any);
    const recDoc = db.docs.get('recordings/rec_1') as AudioToTextRecord;

    await assert.rejects(
      async () => {
        await getPaginatedTranscript({
          recording: {
            id: recDoc.id,
            activeTranscriptVersion: recDoc.activeTranscriptVersion,
            transcriptStorageMode: recDoc.transcriptStorageMode,
            transcript: recDoc.transcript,
          },
          chunkReader,
          pageSize: 50,
          cursorSecret: TEST_SECRET,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptPaginationError);
        assert.equal(err.code, 'MISSING_CHUNK');
        assert.equal(err.status, 500);
        return true;
      }
    );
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
