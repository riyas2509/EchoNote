/**
 * Tests for EchoNote Staged Transcript Persistence Foundation
 *
 * Phase 2, Step 2.2.3C: Verification of attempt-isolated staging, bounded writes,
 * lease fencing, verification, and atomic publication.
 */

import assert from 'node:assert';
import type { AudioToTextRecord, IngestionJob, TranscriptSegment } from '../types';
import {
  buildStagedChunkId,
  buildStagingManifest,
  computeChunkChecksum,
  computeTranscriptChecksum,
  createInMemoryTranscriptStagingAdapter,
  DEFAULT_STAGING_BATCH_SIZE,
  estimateTransactionRequestBytes,
  FIRESTORE_MAX_REQUEST_BYTES,
  MAX_STAGING_BATCH_SIZE,
  MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
  prepareStagedChunks,
  publishStagedTranscript,
  stageTranscriptChunks,
  StagingAttemptIdentity,
  TranscriptStagingError,
  validateBatchSize,
  verifyStagedTranscript,
} from '../lib/transcriptStagingService.js';
import { MAX_CHUNK_BYTES, MAX_SEGMENTS_PER_CHUNK } from '../lib/transcriptChunkService.js';

let passed = 0;
let failed = 0;

function it(description: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ✅ PASS: ${description}`);
      passed++;
    })
    .catch((err) => {
      console.error(`  ❌ FAIL: ${description}`);
      console.error(err);
      failed++;
    });
}

function createTestJob(overrides?: Partial<IngestionJob>): IngestionJob {
  return {
    schemaVersion: 1,
    jobId: 'job_rec_1_transcription',
    recordingId: 'rec_1',
    uploadSessionId: 'upload_session_1',
    organizationId: 'org_1',
    userId: 'user_1',
    jobType: 'audio_transcription',
    status: 'processing',
    dispatchStatus: 'dispatched',
    idempotencyKey: 'idemp-key-1',
    contentHash: 'hash-1',
    attemptCount: 1,
    maxAttempts: 5,
    leaseOwner: 'worker-pod-1',
    leaseGeneration: 1,
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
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
    fileName: 'meeting.wav',
    date: new Date().toISOString(),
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

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING TRANSCRIPT STAGING SERVICE TEST SUITE (Step 2.2.3C)');
  console.log('======================================================================\n');

  // Test 1: Multi-chunk staging
  await it('Case 1: Splits and stages multi-chunk transcript in bounded batches', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'attempt_001',
      transcriptVersion: 1,
    };

    // 450 segments -> 3 chunks (200, 200, 50)
    const rawSegments: TranscriptSegment[] = Array.from({ length: 450 }, (_, i) => ({
      speaker: `Speaker ${i % 3}`,
      text: `Statement number ${i} discussing project milestones.`,
      startTime: i * 2.0,
      endTime: i * 2.0 + 1.8,
    }));

    const prepared = prepareStagedChunks({ identity, rawSegments });
    assert.strictEqual(prepared.chunks.length, 3);
    assert.strictEqual(prepared.chunks[0].segmentCount, 200);
    assert.strictEqual(prepared.chunks[1].segmentCount, 200);
    assert.strictEqual(prepared.chunks[2].segmentCount, 50);

    const stagedRecord = await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
      batchSize: 2, // Bounded batches (batch 1: 2 chunks, batch 2: 1 chunk)
    });

    assert.strictEqual(stagedRecord.status, 'staging');
    assert.strictEqual(stagedRecord.expectedChunkCount, 3);

    const stagedInStore = await adapter.readStagedChunks(identity);
    assert.strictEqual(stagedInStore.length, 3);
  });

  // Test 2: Chunk size and segment count boundaries & oversize rejection
  await it('Case 2: Enforces chunk limits and rejects oversized single segment without silent truncation', async () => {
    const identity: StagingAttemptIdentity = {
      recordingId: 'rec_oversize',
      jobId: 'job_oversize',
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'attempt_oversize',
      transcriptVersion: 1,
    };

    // Segment with huge text > 256 KiB
    const hugeText = 'X'.repeat(MAX_CHUNK_BYTES + 1024);
    const oversizedSegments: TranscriptSegment[] = [
      { speaker: 'Alice', text: hugeText, startTime: 0, endTime: 10 },
    ];

    await assert.rejects(
      async () => {
        prepareStagedChunks({ identity, rawSegments: oversizedSegments });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'SEGMENT_TOO_LARGE');
        return true;
      }
    );
  });

  // Test 3: Stable segment IDs preservation
  await it('Case 3: Preserves existing stable segmentIds and assigns UUIDs to missing ones', async () => {
    const identity: StagingAttemptIdentity = {
      recordingId: 'rec_ids',
      jobId: 'job_ids',
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'attempt_ids',
      transcriptVersion: 1,
    };

    const segments = [
      { segmentId: 'pre-existing-id-1', speaker: 'A', text: 'First', startTime: 0, endTime: 1 },
      { speaker: 'B', text: 'Second without ID', startTime: 1, endTime: 2 },
    ];

    const prepared = prepareStagedChunks({ identity, rawSegments: segments });
    assert.strictEqual(prepared.versionedSegments[0].segmentId, 'pre-existing-id-1');
    assert.ok(prepared.versionedSegments[1].segmentId.length > 10);
    assert.notStrictEqual(prepared.versionedSegments[1].segmentId, 'pre-existing-id-1');
  });

  // Test 4: Attempt isolation across lease generations
  await it('Case 4: Retains attempt-isolated namespaces across different lease generations', async () => {
    const job = createTestJob({ leaseOwner: 'worker-gen-1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identityGen1: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-gen-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'attempt_gen_1',
      transcriptVersion: 1,
    };

    const identityGen2: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-gen-2',
      leaseGeneration: 2,
      transcriptionAttemptId: 'attempt_gen_2',
      transcriptVersion: 1,
    };

    const segsGen1 = [{ speaker: 'A', text: 'Worker 1 text', startTime: 0, endTime: 1 }];
    const segsGen2 = [{ speaker: 'A', text: 'Worker 2 completely different', startTime: 0, endTime: 1 }];

    const prep1 = prepareStagedChunks({ identity: identityGen1, rawSegments: segsGen1 });
    const prep2 = prepareStagedChunks({ identity: identityGen2, rawSegments: segsGen2 });

    // Stage Gen 1
    await stageTranscriptChunks({ identity: identityGen1, chunks: prep1.chunks, adapter, metadata: prep1 });

    // Update job lease to Gen 2
    job.leaseOwner = 'worker-gen-2';
    job.leaseGeneration = 2;

    // Stage Gen 2
    await stageTranscriptChunks({ identity: identityGen2, chunks: prep2.chunks, adapter, metadata: prep2 });

    // Verify both attempts exist independently in staging without overwriting
    const staged1 = await adapter.readStagedChunks(identityGen1);
    const staged2 = await adapter.readStagedChunks(identityGen2);

    assert.strictEqual(staged1.length, 1);
    assert.strictEqual(staged2.length, 1);
    assert.strictEqual(staged1[0].segments[0].text, 'Worker 1 text');
    assert.strictEqual(staged2[0].segments[0].text, 'Worker 2 completely different');
    assert.notStrictEqual(staged1[0].stagedChunkId, staged2[0].stagedChunkId);
  });

  // Test 5: Idempotent chunk writes
  await it('Case 5: Idempotently handles duplicate chunk batch writes for the same attempt', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_idemp',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
    });

    await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });
    // Write same batch again
    await adapter.writeStagedChunkBatch(identity, prepared.chunks);

    const staged = await adapter.readStagedChunks(identity);
    assert.strictEqual(staged.length, 1); // Not duplicated
  });

  // Test 6: Lease validation before each write
  await it('Case 6: Fails staging immediately if worker does not own active lease', async () => {
    const job = createTestJob({ leaseOwner: 'another-worker', leaseGeneration: 5 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'stale-worker',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_stale',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hi', startTime: 0, endTime: 1 }],
    });

    await assert.rejects(
      async () => {
        await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );
  });

  // Test 7: Lease loss during multi-batch write
  await it('Case 7: Aborts multi-batch staging immediately when lease is lost between batches', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_lease_loss',
      transcriptVersion: 1,
    };

    // 400 segments -> 2 chunks
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 400 }, (_, i) => ({
        speaker: 'A',
        text: `Segment ${i}`,
        startTime: i,
        endTime: i + 0.9,
      })),
    });

    // Hook adapter to invalidate job lease after first batch write
    const originalWriteBatch = adapter.writeStagedChunkBatch.bind(adapter);
    adapter.writeStagedChunkBatch = async (id, batch) => {
      await originalWriteBatch(id, batch);
      // Invalidate lease right after first batch write
      job.leaseGeneration = 2;
      job.leaseOwner = 'new-worker';
    };

    await assert.rejects(
      async () => {
        await stageTranscriptChunks({
          identity,
          chunks: prepared.chunks,
          adapter,
          metadata: prepared,
          batchSize: 1, // 2 batches
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );

    // Only batch 1 was persisted, batch 2 was aborted
    const staged = await adapter.readStagedChunks(identity);
    assert.strictEqual(staged.length, 1);
  });

  // Test 8: Partial-write recovery
  await it('Case 8: Rejects incomplete staging and recovers on full retry', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_recovery',
      transcriptVersion: 1,
    };

    // 2 chunks expected
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 300 }, (_, i) => ({
        speaker: 'A',
        text: `Seg ${i}`,
        startTime: i,
        endTime: i + 0.8,
      })),
    });

    await adapter.initStagingAttempt(identity, {
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
    });

    // Write only chunk 0 (simulate crash before chunk 1)
    await adapter.writeStagedChunkBatch(identity, [prepared.chunks[0]]);

    // Verification fails
    const verifyFail = await verifyStagedTranscript({
      identity,
      adapter,
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prepared.totalBytes,
    });
    assert.strictEqual(verifyFail.valid, false);

    // Retry: write remaining chunk 1
    await adapter.writeStagedChunkBatch(identity, [prepared.chunks[1]]);

    // Verification succeeds
    const verifySuccess = await verifyStagedTranscript({
      identity,
      adapter,
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prepared.totalBytes,
    });
    assert.strictEqual(verifySuccess.valid, true);
  });

  // Test 9: Missing and corrupted chunk detection
  await it('Case 9: Detects missing chunk and corrupted segment checksum', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_corrupt',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 300 }, (_, i) => ({
        speaker: 'A',
        text: `Seg ${i}`,
        startTime: i,
        endTime: i + 0.8,
      })),
    });

    await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });

    // Tamper with chunk 0 text to cause checksum corruption
    const stagedChunk0 = adapter.stagedChunks.get(prepared.chunks[0].stagedChunkId)!;
    stagedChunk0.segments[0].text = 'TAMPERED TEXT CONTENT';

    const verifyResult = await verifyStagedTranscript({
      identity,
      adapter,
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prepared.totalBytes,
    });

    assert.strictEqual(verifyResult.valid, false);
    assert.ok(verifyResult.errors.some((e) => e.includes('checksum mismatch')));
  });

  // Test 10: Verification before publication
  await it('Case 10: Rejects publication if verification fails', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_pub_fail',
      transcriptVersion: 1,
    };

    await assert.rejects(
      async () => {
        await publishStagedTranscript({
          identity,
          userId: 'user_1',
          adapter,
          expectedChunkCount: 2, // No chunks staged yet
          totalSegments: 100,
          totalBytes: 500,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'VERIFICATION_FAILED');
        return true;
      }
    );
  });

  // Test 11: Publication transaction remains bounded (O(1) doc writes)
  await it('Case 11: Keeps publication transaction strictly bounded (O(1) doc writes, not all chunks)', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_bounded_tx',
      transcriptVersion: 1,
    };

    // 600 segments -> 3 chunks
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 600 }, (_, i) => ({
        speaker: 'A',
        text: `Segment ${i}`,
        startTime: i,
        endTime: i + 0.9,
      })),
    });

    await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });

    const pubResult = await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });

    assert.strictEqual(pubResult.published, true);
    // Crucial requirement: The atomic transaction must remain small (3 doc writes: versionMeta, recording, stagingAttempt)
    assert.ok(
      adapter.publicationTxDocWrites <= 3,
      `Expected publication transaction doc writes <= 3, got ${adapter.publicationTxDocWrites}`
    );
  });

  // Test 12 & 13: Stale worker publication rejected inside atomic boundary
  await it('Case 12 & 13: Re-checks lease inside atomic boundary and rejects stale worker', async () => {
    const job = createTestJob({ leaseOwner: 'worker-old', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-old',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_fenced',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Test', startTime: 0, endTime: 1 }],
    });

    await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });

    // Job lease changes to generation 2 before publication
    job.leaseGeneration = 2;
    job.leaseOwner = 'worker-new';

    await assert.rejects(
      async () => {
        await publishStagedTranscript({
          identity,
          userId: 'user_1',
          adapter,
          expectedChunkCount: prepared.chunks.length,
          totalSegments: prepared.totalSegments,
          totalBytes: prepared.totalBytes,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );

    // Recording's active version must NOT have changed
    assert.strictEqual(recording.activeTranscriptVersion, undefined);
  });

  // Test 14: Duplicate publication behaviour
  await it('Case 14: Idempotently returns success on repeated publish call for same attempt', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_idemp_pub',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Test', startTime: 0, endTime: 1 }],
    });

    await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });

    const first = await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });
    assert.strictEqual(first.published, true);

    const second = await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });
    assert.strictEqual(second.published, true);
    assert.strictEqual(second.alreadyPublished, true);
  });

  // Test 15: Unicode preservation
  await it('Case 15: Preserves multilingual Unicode and emojis throughout staging and publication', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_unicode',
      transcriptVersion: 1,
    };

    const unicodeSegments = [
      { speaker: 'वक्ता १', text: 'नमस्ते दुनिया 🙏 — हिंदी परीक्षण', startTime: 0, endTime: 2 },
      { speaker: '話者 2', text: 'こんにちは世界 🚀 — 日本語', startTime: 2, endTime: 4 },
      { speaker: 'متحدث', text: 'مرحبا بالجميع — اختبار اللغة العربية', startTime: 4, endTime: 6 },
    ];

    const prepared = prepareStagedChunks({ identity, rawSegments: unicodeSegments });
    await stageTranscriptChunks({ identity, chunks: prepared.chunks, adapter, metadata: prepared });

    await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });

    const pubChunk = await adapter.getPublishedChunk(recording.id, 1, 0);
    assert.ok(pubChunk);
    assert.strictEqual(pubChunk.segments[0].speaker, 'वक्ता १');
    assert.strictEqual(pubChunk.segments[0].text, 'नमस्ते दुनिया 🙏 — हिंदी परीक्षण');
    assert.strictEqual(pubChunk.segments[1].text, 'こんにちは世界 🚀 — 日本語');
    assert.strictEqual(pubChunk.segments[2].text, 'مرحبا بالجميع — اختبار اللغة العربية');
  });

  // Test 16: Incomplete versions remain invisible to normal readers
  await it('Case 16: Keeps incomplete versions invisible to normal readers until publication commits', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1' });
    const recording = createTestRecording({ activeTranscriptVersion: 1 });
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identityV2: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_v2_staging',
      transcriptVersion: 2, // Next version
    };

    const prepared = prepareStagedChunks({
      identity: identityV2,
      rawSegments: [{ speaker: 'A', text: 'Version 2 content in progress', startTime: 0, endTime: 1 }],
    });

    // Stage version 2 chunks
    await stageTranscriptChunks({ identity: identityV2, chunks: prepared.chunks, adapter, metadata: prepared });

    // Active version on recording must still be 1 (readers cannot see V2)
    assert.strictEqual(recording.activeTranscriptVersion, 1);
    const pubMetaV2 = await adapter.getPublishedVersionMetadata(recording.id, 2);
    assert.strictEqual(pubMetaV2, null);

    // Now publish V2
    await publishStagedTranscript({
      identity: identityV2,
      userId: 'user_1',
      adapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });

    // Now active version is 2
    assert.strictEqual(recording.activeTranscriptVersion, 2);
    const publishedMeta = await adapter.getPublishedVersionMetadata(recording.id, 2);
    assert.ok(publishedMeta);
    assert.strictEqual(publishedMeta.version, 2);
  });

  // ============================================================================
  // Step 2.2.3C.1 Targeted Corrections: Atomic Write Fencing & Tightened Idempotency
  // ============================================================================

  // Test C1-1: Lease ownership changes between preliminary validation and atomic write
  await it('Case C1-1: Rejects atomic chunk write when lease owner changes after preliminary validation', async () => {
    const job = createTestJob({ leaseOwner: 'worker-A', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-A',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_race_owner',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Race test', startTime: 0, endTime: 1 }],
    });

    // Preliminary validation passes
    const preCheck = await adapter.validateWorkerLease(job.jobId, 'worker-A', 1);
    assert.strictEqual(preCheck, true);

    // Ownership changes atomically right before the write
    job.leaseOwner = 'worker-B';

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(identity, prep.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'STALE_WORKER_LEASE');
        assert.ok(err.message.includes('not current lease owner'));
        return true;
      }
    );
  });

  // Test C1-2: Expired lease rejected atomically during chunk write
  await it('Case C1-2: Rejects atomic chunk write when lease has expired', async () => {
    const pastTime = new Date(Date.now() - 10_000).toISOString();
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1, leaseExpiresAt: pastTime });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_expired_write',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Expired test', startTime: 0, endTime: 1 }],
    });

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(identity, prep.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'LEASE_EXPIRED');
        return true;
      }
    );
  });

  // Test C1-3: Wrong lease owner rejected atomically
  await it('Case C1-3: Rejects atomic chunk write with wrong lease owner', async () => {
    const job = createTestJob({ leaseOwner: 'authoritative-worker', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'imposter-worker',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_wrong_owner',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Imposter test', startTime: 0, endTime: 1 }],
    });

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(identity, prep.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'STALE_WORKER_LEASE');
        return true;
      }
    );
  });

  // Test C1-4: Wrong lease generation rejected atomically
  await it('Case C1-4: Rejects atomic chunk write with wrong lease generation', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 5 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 4, // Stale generation
      transcriptionAttemptId: 'att_stale_gen',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Stale gen test', startTime: 0, endTime: 1 }],
    });

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(identity, prep.chunks);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'STALE_WORKER_LEASE');
        assert.ok(err.message.includes('fenced out'));
        return true;
      }
    );
  });

  // Test C1-5: Reusing same transcriptionAttemptId across generations produces different keys and isolated data
  await it('Case C1-5: Same transcriptionAttemptId reused across generations produces distinct keys and isolated namespaces', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const sharedAttemptId = 'reused_attempt_id';

    const identityGen1: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: sharedAttemptId,
      transcriptVersion: 1,
    };

    const identityGen2: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 2, // New generation reusing same attempt ID
      transcriptionAttemptId: sharedAttemptId,
      transcriptVersion: 1,
    };

    const prep1 = prepareStagedChunks({
      identity: identityGen1,
      rawSegments: [{ speaker: 'A', text: 'Generation 1 content', startTime: 0, endTime: 1 }],
    });
    const prep2 = prepareStagedChunks({
      identity: identityGen2,
      rawSegments: [{ speaker: 'A', text: 'Generation 2 distinct content', startTime: 0, endTime: 1 }],
    });

    // Chunk keys must be strictly different
    assert.notStrictEqual(prep1.chunks[0].stagedChunkId, prep2.chunks[0].stagedChunkId);
    assert.ok(prep1.chunks[0].stagedChunkId.includes('gen_1'));
    assert.ok(prep2.chunks[0].stagedChunkId.includes('gen_2'));

    // Stage Generation 1
    await stageTranscriptChunks({ identity: identityGen1, chunks: prep1.chunks, adapter, metadata: prep1 });

    // Job advances to generation 2
    job.leaseGeneration = 2;

    // Stage Generation 2
    await stageTranscriptChunks({ identity: identityGen2, chunks: prep2.chunks, adapter, metadata: prep2 });

    // Verify both generation chunks coexist without overwriting each other
    const stagedGen1 = await adapter.readStagedChunks(identityGen1);
    const stagedGen2 = await adapter.readStagedChunks(identityGen2);

    assert.strictEqual(stagedGen1.length, 1);
    assert.strictEqual(stagedGen2.length, 1);
    assert.strictEqual(stagedGen1[0].segments[0].text, 'Generation 1 content');
    assert.strictEqual(stagedGen2[0].segments[0].text, 'Generation 2 distinct content');
  });

  // Test C1-6: Same-generation retry remains idempotent
  await it('Case C1-6: Same-generation retry remains strictly idempotent', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_retry_idemp',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Idempotency test', startTime: 0, endTime: 1 }],
    });

    // First write
    await adapter.writeStagedChunkBatch(identity, prep.chunks);
    // Retry write
    await adapter.writeStagedChunkBatch(identity, prep.chunks);

    const staged = await adapter.readStagedChunks(identity);
    assert.strictEqual(staged.length, 1);
    assert.strictEqual(staged[0].segments[0].text, 'Idempotency test');
  });

  // Test C1-7: Another attempt's active version cannot be mistaken for this attempt's publication
  await it('Case C1-7: Rejects publication when another attempt has already published the target version', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1 });
    const recording = createTestRecording({ activeTranscriptVersion: 1 });
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Existing published metadata belongs to attempt 'att_prior'
    adapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: recording.id,
      userId: 'user_1',
      storageMode: 'dual_v1_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 100,
      createdAt: new Date().toISOString(),
      createdBy: 'worker-1',
      ...({ transcriptionAttemptId: 'att_prior', leaseGeneration: 1 } as any),
    });

    // New attempt 'att_imposter' tries to publish version 1
    const imposterIdentity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_imposter',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity: imposterIdentity,
      rawSegments: [{ speaker: 'A', text: 'Imposter text', startTime: 0, endTime: 1 }],
    });

    await adapter.initStagingAttempt(imposterIdentity, {
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
    });
    await adapter.writeStagedChunkBatch(imposterIdentity, prep.chunks);

    await assert.rejects(
      async () => {
        await adapter.publishTranscriptVersion({
          identity: imposterIdentity,
          userId: 'user_1',
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'ATTEMPT_ALREADY_PUBLISHED');
        assert.ok(err.message.includes('already published by another attempt'));
        return true;
      }
    );
  });

  // Test C1-8: Matching publication retry returns alreadyPublished: true
  await it('Case C1-8: Matching publication retry with identical attempt provenance returns alreadyPublished: true', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_matching_retry',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Matching retry', startTime: 0, endTime: 1 }],
    });

    await stageTranscriptChunks({ identity, chunks: prep.chunks, adapter, metadata: prep });

    const first = await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: prep.totalBytes,
    });
    assert.strictEqual(first.published, true);
    assert.strictEqual(first.alreadyPublished, undefined);

    // Second matching publish call
    const second = await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: prep.totalBytes,
    });
    assert.strictEqual(second.published, true);
    assert.strictEqual(second.alreadyPublished, true);
  });

  // Test C1-9: Expired lease rejected during publication transaction
  await it('Case C1-9: Rejects publication transaction if lease expires before atomic publication boundary', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_expired_pub',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Text', startTime: 0, endTime: 1 }],
    });

    await stageTranscriptChunks({ identity, chunks: prep.chunks, adapter, metadata: prep });

    // Expire lease right before publication
    job.leaseExpiresAt = new Date(Date.now() - 5_000).toISOString();

    await assert.rejects(
      async () => {
        await publishStagedTranscript({
          identity,
          userId: 'user_1',
          adapter,
          expectedChunkCount: 1,
          totalSegments: 1,
          totalBytes: prep.totalBytes,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'LEASE_EXPIRED');
        assert.ok(err.message.includes('lease expired'));
        return true;
      }
    );
  });

  // Test C1-10: Inconsistent staged set (missing, duplicate, or mismatched identity) rejected during verification
  await it('Case C1-10: Rejects inconsistent staged set with duplicate chunk index, missing index, or mismatched attempt identity', async () => {
    const job = createTestJob({ leaseOwner: 'worker-1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_inconsistent',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 300 }, (_, i) => ({
        speaker: 'A',
        text: `Seg ${i}`,
        startTime: i,
        endTime: i + 0.9,
      })),
    });

    await adapter.initStagingAttempt(identity, {
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
    });

    // Sub-case A: Mismatched attempt identity chunk (e.g. injected from another job/recording)
    const badChunk = {
      ...prep.chunks[0],
      jobId: 'mismatched_job_id', // Mismatch
    };
    await adapter.writeStagedChunkBatch(identity, [badChunk, prep.chunks[1]]);

    const verifyMismatched = await verifyStagedTranscript({
      identity,
      adapter,
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prep.totalBytes,
    });
    assert.strictEqual(verifyMismatched.valid, false);
    assert.ok(verifyMismatched.errors.some((e) => e.includes('Chunk jobId mismatch')));

    // Sub-case B: Missing index in sequence (e.g. only chunk 1 present, chunk 0 missing)
    const adapterMissing = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });
    await adapterMissing.initStagingAttempt(identity, {
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
    });
    await adapterMissing.writeStagedChunkBatch(identity, [prep.chunks[1]]); // Only chunk 1

    const verifyMissing = await verifyStagedTranscript({
      identity,
      adapter: adapterMissing,
      expectedChunkCount: 2,
      totalSegments: 300,
      totalBytes: prep.totalBytes,
    });
    assert.strictEqual(verifyMissing.valid, false);
    assert.ok(verifyMissing.errors.some((e) => e.includes('Chunk count mismatch') || e.includes('Missing chunk')));
  });

  // ============================================================================
  // Step 2.2.3C.2 Targeted Corrections: Independent Manifest Integrity Verification
  // ============================================================================

  // Test C2-1: Missing segment despite internally consistent remaining chunks rejected by manifest comparison
  await it('Case C2-1: Rejects missing segment despite internally consistent remaining chunks', async () => {
    const job = createTestJob({ leaseOwner: 'worker-m1', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-m1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_missing_seg',
      transcriptVersion: 1,
    };

    // Prepare 20 segments (fits in 1 chunk)
    const rawSegments: TranscriptSegment[] = Array.from({ length: 20 }, (_, i) => ({
      speaker: 'Speaker 1',
      text: `Original segment statement ${i}`,
      startTime: i * 2,
      endTime: i * 2 + 1.8,
    }));

    const prepared = prepareStagedChunks({ identity, rawSegments });
    // Independent manifest records 20 segments, prepared.totalBytes, etc.
    assert.strictEqual(prepared.manifest.totalSegments, 20);

    // Stage with independent manifest
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
    });

    // Tamper by removing 1 segment from the persisted chunk, but internally updating chunk.segmentCount and chunk.byteLength
    const chunk = adapter.stagedChunks.get(prepared.chunks[0].stagedChunkId)!;
    chunk.segments.splice(10, 1); // Remove segment 10 (now 19 segments)
    chunk.segmentCount = chunk.segments.length; // Internally consistent with its own length
    chunk.byteLength = JSON.stringify(chunk.segments).length;
    chunk.checksum = computeChunkChecksum(chunk.segments); // Recomputed internally so chunk matches its own checksum

    // Staged verification against the independently established manifest must catch the missing segment!
    const result = await verifyStagedTranscript({
      identity,
      adapter,
    });

    assert.strictEqual(result.valid, false);
    assert.ok(
      result.errors.some((e) => e.includes('Total segment count mismatch') || e.includes('Chunk segment count mismatch against manifest')),
      `Expected segment count mismatch error, got: ${result.errors.join('; ')}`
    );
  });

  // Test C2-2: Extra segment rejected by manifest comparison
  await it('Case C2-2: Rejects extra segment added to chunk', async () => {
    const job = createTestJob({ leaseOwner: 'worker-m2', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-m2',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_extra_seg',
      transcriptVersion: 1,
    };

    const rawSegments: TranscriptSegment[] = Array.from({ length: 10 }, (_, i) => ({
      speaker: 'Speaker 1',
      text: `Original segment ${i}`,
      startTime: i,
      endTime: i + 0.9,
    }));

    const prepared = prepareStagedChunks({ identity, rawSegments });
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
    });

    // Add an extra segment into chunk 0
    const chunk = adapter.stagedChunks.get(prepared.chunks[0].stagedChunkId)!;
    chunk.segments.push({
      segmentId: 'injected-extra-segment',
      speaker: 'Infiltrator',
      text: 'Unauthorized extra statement',
      startTime: 99,
      endTime: 100,
    });
    chunk.segmentCount = chunk.segments.length;
    chunk.byteLength = JSON.stringify(chunk.segments).length;
    chunk.checksum = computeChunkChecksum(chunk.segments);

    const result = await verifyStagedTranscript({
      identity,
      adapter,
    });

    assert.strictEqual(result.valid, false);
    assert.ok(
      result.errors.some((e) => e.includes('Total segment count mismatch') || e.includes('Chunk segment count mismatch against manifest')),
      `Expected segment count mismatch against manifest, got: ${result.errors.join('; ')}`
    );
  });

  // Test C2-3: Mismatch between expected and actual serialized bytes rejected
  await it('Case C2-3: Rejects mismatch between expected and actual serialized bytes', async () => {
    const job = createTestJob({ leaseOwner: 'worker-m3', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-m3',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_byte_mismatch',
      transcriptVersion: 1,
    };

    const rawSegments: TranscriptSegment[] = [
      { speaker: 'Speaker 1', text: 'Sentence A', startTime: 0, endTime: 1 },
      { speaker: 'Speaker 2', text: 'Sentence B', startTime: 1, endTime: 2 },
    ];

    const prepared = prepareStagedChunks({ identity, rawSegments });
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
    });

    // Change byteLength on chunk (e.g. truncated buffer or modified byte report)
    const chunk = adapter.stagedChunks.get(prepared.chunks[0].stagedChunkId)!;
    chunk.byteLength = chunk.byteLength + 42; // Alter reported byteLength

    const result = await verifyStagedTranscript({
      identity,
      adapter,
    });

    assert.strictEqual(result.valid, false);
    assert.ok(
      result.errors.some((e) => e.includes('Total serialized byte length mismatch') || e.includes('Chunk byte length mismatch against manifest')),
      `Expected byte length mismatch against manifest, got: ${result.errors.join('; ')}`
    );
  });

  // Test C2-4: Modified chunk with updated local metadata but manifest checksum mismatch rejected
  await it('Case C2-4: Rejects modified chunk with updated local metadata but manifest checksum mismatch', async () => {
    const job = createTestJob({ leaseOwner: 'worker-m4', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-m4',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_tampered_metadata',
      transcriptVersion: 1,
    };

    const rawSegments: TranscriptSegment[] = [
      { speaker: 'Alice', text: 'Original verified text', startTime: 0, endTime: 1 },
    ];

    const prepared = prepareStagedChunks({ identity, rawSegments });
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
    });

    // Subtly modify text, keeping byteLength identical if padded, and update chunk.checksum so chunk passes isolated check!
    const chunk = adapter.stagedChunks.get(prepared.chunks[0].stagedChunkId)!;
    chunk.segments[0].text = 'Tampered altered text'; // Modified content!
    chunk.checksum = computeChunkChecksum(chunk.segments); // Recompute local checksum so chunk is locally self-consistent
    chunk.byteLength = prepared.chunks[0].byteLength; // Keep byte length equal to isolate checksum test

    // However, the independently established manifest has the original expected checksum for chunk 0!
    const result = await verifyStagedTranscript({
      identity,
      adapter,
    });

    assert.strictEqual(result.valid, false);
    assert.ok(
      result.errors.some((e) => e.includes('Chunk checksum mismatch against manifest') || e.includes('Transcript checksum mismatch against manifest')),
      `Expected manifest checksum mismatch, got: ${result.errors.join('; ')}`
    );
  });

  // Test C2-5: Retry using the same attempt identity but different transcript content explicitly rejected
  await it('Case C2-5: Rejects retry using the same attempt identity but different transcript content', async () => {
    const job = createTestJob({ leaseOwner: 'worker-m5', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-m5',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_retry_conflict',
      transcriptVersion: 1,
    };

    // First attempt run
    const prep1 = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Original run text', startTime: 0, endTime: 1 }],
    });
    await stageTranscriptChunks({
      identity,
      chunks: prep1.chunks,
      adapter,
      metadata: prep1,
    });

    // Second run using identical attempt identity but DIFFERENT content
    const prep2 = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Completely different content in conflicting retry', startTime: 0, endTime: 2 }],
    });

    // Calling stageTranscriptChunks with different content under the same attempt identity must throw MANIFEST_CONFLICT
    await assert.rejects(
      async () => {
        await stageTranscriptChunks({
          identity,
          chunks: prep2.chunks,
          adapter,
          metadata: prep2,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'MANIFEST_CONFLICT');
        assert.ok(err.message.includes('Conflicting retry for attempt'));
        return true;
      }
    );
  });

  // Test C2-6: Valid complete transcript matching its independently prepared manifest succeeds
  await it('Case C2-6: Valid complete transcript matching its independently prepared manifest succeeds', async () => {
    const job = createTestJob({ leaseOwner: 'worker-m6', leaseGeneration: 1 });
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-m6',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_manifest_success',
      transcriptVersion: 1,
    };

    const rawSegments: TranscriptSegment[] = Array.from({ length: 250 }, (_, i) => ({
      speaker: `Speaker ${i % 2}`,
      text: `Valid transcript statement sequence index ${i}`,
      startTime: i * 1.5,
      endTime: i * 1.5 + 1.2,
    }));

    const prepared = prepareStagedChunks({ identity, rawSegments });
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
    });

    const verification = await verifyStagedTranscript({
      identity,
      adapter,
    });

    assert.strictEqual(verification.valid, true);
    assert.strictEqual(verification.errors.length, 0);
    assert.strictEqual(verification.chunkCount, prepared.chunks.length);
    assert.strictEqual(verification.totalSegments, prepared.totalSegments);
    assert.strictEqual(verification.totalBytes, prepared.totalBytes);

    // Publication also succeeds cleanly
    const pubResult = await publishStagedTranscript({
      identity,
      userId: 'user_1',
      adapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });

    assert.strictEqual(pubResult.published, true);
    assert.strictEqual(recording.activeTranscriptVersion, 1);
  });

  // ==========================================================================
  // Phase 2, Step 2: Staging Batch Bounds and Write Safety Tests
  // ==========================================================================

  // Case B-1: Default batch size remains valid (DEFAULT_STAGING_BATCH_SIZE = 10)
  await it('Case B-1: Default batch size remains valid and stages all chunks', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_default',
      transcriptVersion: 1,
    };

    assert.strictEqual(DEFAULT_STAGING_BATCH_SIZE, 10);
    assert.strictEqual(validateBatchSize(undefined), 10);

    // 25 segments split into chunks; stage without explicit batchSize
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 25 }, (_, i) => ({
        speaker: 'Speaker',
        text: `Word ${i}`,
        startTime: i,
        endTime: i + 1,
      })),
    });

    const staged = await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
      // batchSize intentionally omitted to test default
    });

    assert.strictEqual(staged.status, 'staging');
    assert.strictEqual(staged.expectedChunkCount, prepared.chunks.length);
    const readBack = await adapter.readStagedChunks(identity);
    assert.strictEqual(readBack.length, prepared.chunks.length);
  });

  // Case B-2: Explicit positive integer batch size stages all chunks without omissions
  await it('Case B-2: Explicit positive integer batch size stages all chunks across multiple batches', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_explicit',
      transcriptVersion: 1,
    };

    // 600 segments -> 3 chunks (200 + 200 + 200)
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: Array.from({ length: 600 }, (_, i) => ({
        speaker: 'Speaker',
        text: `Segment ${i}`,
        startTime: i,
        endTime: i + 1,
      })),
    });

    assert.strictEqual(prepared.chunks.length, 3);

    // Explicit batch size of 2 (first batch: 2 chunks, second batch: 1 chunk)
    const staged = await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter,
      metadata: prepared,
      batchSize: 2,
    });

    assert.strictEqual(staged.status, 'staging');
    const readBack = await adapter.readStagedChunks(identity);
    assert.strictEqual(readBack.length, 3);
    assert.strictEqual(readBack[0].chunkIndex, 0);
    assert.strictEqual(readBack[1].chunkIndex, 1);
    assert.strictEqual(readBack[2].chunkIndex, 2);
  });

  // Case B-3: Zero batch size is rejected before initialization or writes
  await it('Case B-3: Zero batch size is rejected before attempt initialization or writes', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_zero',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
    });

    await assert.rejects(
      async () => {
        await stageTranscriptChunks({
          identity,
          chunks: prepared.chunks,
          adapter,
          metadata: prepared,
          batchSize: 0,
        });
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /positive integer/);
        return true;
      }
    );

    // Confirm that attempt was NEVER initialized and no chunks were written
    const attempt = await adapter.getStagingAttempt(identity);
    assert.strictEqual(attempt, null);
    const chunks = await adapter.readStagedChunks(identity);
    assert.strictEqual(chunks.length, 0);
  });

  // Case B-4: Negative batch size is rejected before initialization or writes
  await it('Case B-4: Negative batch size is rejected before attempt initialization or writes', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_negative',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
    });

    for (const invalidSize of [-1, -10, -500]) {
      await assert.rejects(
        async () => {
          await stageTranscriptChunks({
            identity,
            chunks: prepared.chunks,
            adapter,
            metadata: prepared,
            batchSize: invalidSize,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptStagingError);
          assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
          return true;
        }
      );
    }

    assert.strictEqual(await adapter.getStagingAttempt(identity), null);
    assert.strictEqual((await adapter.readStagedChunks(identity)).length, 0);
  });

  // Case B-5: Fractional batch size is rejected before initialization or writes
  await it('Case B-5: Fractional batch size is rejected before attempt initialization or writes', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_fractional',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
    });

    for (const invalidSize of [0.5, 1.5, 2.7, 3.14159]) {
      await assert.rejects(
        async () => {
          await stageTranscriptChunks({
            identity,
            chunks: prepared.chunks,
            adapter,
            metadata: prepared,
            batchSize: invalidSize,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptStagingError);
          assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
          return true;
        }
      );
    }

    assert.strictEqual(await adapter.getStagingAttempt(identity), null);
    assert.strictEqual((await adapter.readStagedChunks(identity)).length, 0);
  });

  // Case B-6: NaN and positive/negative infinity are rejected before initialization or writes
  await it('Case B-6: NaN and positive/negative infinity are rejected before attempt initialization or writes', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_nan_inf',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
    });

    for (const invalidSize of [NaN, Infinity, -Infinity]) {
      await assert.rejects(
        async () => {
          await stageTranscriptChunks({
            identity,
            chunks: prepared.chunks,
            adapter,
            metadata: prepared,
            batchSize: invalidSize,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptStagingError);
          assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
          return true;
        }
      );
    }

    assert.strictEqual(await adapter.getStagingAttempt(identity), null);
    assert.strictEqual((await adapter.readStagedChunks(identity)).length, 0);
  });

  // Case B-7: Oversized batch size is rejected before initialization or writes
  await it('Case B-7: Oversized batch size exceeding MAX_STAGING_BATCH_SIZE (100) is rejected upfront', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_batch_oversized',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
    });

    // 100 is allowed; 101, 150, 500, 1000 exceed application-level ceiling
    for (const oversized of [101, 150, 500, 1000]) {
      await assert.rejects(
        async () => {
          await stageTranscriptChunks({
            identity,
            chunks: prepared.chunks,
            adapter,
            metadata: prepared,
            batchSize: oversized,
          });
        },
        (err: any) => {
          assert.ok(err instanceof TranscriptStagingError);
          assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
          assert.match(err.message, /exceeds application-level batch size ceiling of 100/);
          return true;
        }
      );
    }

    assert.strictEqual(await adapter.getStagingAttempt(identity), null);
    assert.strictEqual((await adapter.readStagedChunks(identity)).length, 0);
  });

  // Case B-8: Request-size estimation includes chunk metadata beyond raw segment text
  await it('Case B-8: Request-size estimation accounts for chunk metadata, IDs, timestamps, and segment fields', async () => {
    const identity: StagingAttemptIdentity = {
      recordingId: 'rec_meta_test',
      jobId: 'job_meta_test',
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_meta_test',
      transcriptVersion: 1,
    };

    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [
        { speaker: 'SPEAKER_00', text: 'Short text', startTime: 0, endTime: 1.5 },
      ],
    });

    assert.strictEqual(prepared.chunks.length, 1);
    const chunk = prepared.chunks[0];
    const rawTextBytes = chunk.byteLength; // Only UTF-8 bytes of text

    const estimate = estimateTransactionRequestBytes(prepared.chunks, null, {
      recordingId: identity.recordingId,
    });

    // Full chunk payload must exceed raw text bytes significantly because of IDs, segment fields, checksum, etc.
    assert.ok(
      estimate.chunkPayloadBytes > rawTextBytes,
      `chunkPayloadBytes (${estimate.chunkPayloadBytes}) should be greater than raw text bytes (${rawTextBytes})`
    );
    assert.ok(
      estimate.estimatedBytes > estimate.chunkPayloadBytes,
      `estimatedBytes (${estimate.estimatedBytes}) should include attempt record, paths, and framing`
    );
    assert.strictEqual(estimate.isWithinBudget, true);
  });

  // Case B-9: Request-size estimation accounts for updated staging attempt document, manifest array, and updated fields
  await it('Case B-9: Request-size estimation accounts for updated staging attempt document, manifest array, and updated fields', async () => {
    const identity: StagingAttemptIdentity = {
      recordingId: 'rec_manifest_est',
      jobId: 'job_manifest_est',
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_manifest_est',
      transcriptVersion: 1,
    };

    // Prepare 20 chunks
    const rawSegments = Array.from({ length: 40 }, (_, i) => ({
      speaker: 'SPEAKER_01',
      text: `Sentence number ${i} with substantial length for multi-chunk split.`,
      startTime: i * 2,
      endTime: i * 2 + 1.8,
    }));

    const prepared = prepareStagedChunks({
      identity,
      rawSegments,
      maxSegmentsPerChunk: 2,
    });

    assert.strictEqual(prepared.chunks.length, 20);

    const initialAttemptRecord = {
      identity,
      status: 'staging' as const,
      expectedChunkCount: 20,
      persistedChunkCount: 0,
      totalSegments: 40,
      totalBytes: prepared.totalBytes,
      storageMode: prepared.storageMode,
      manifest: prepared.manifest,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const updatedAttemptPayload = {
      ...initialAttemptRecord,
      persistedChunkCount: 5,
      updatedAt: '2026-01-01T00:01:00.000Z',
      serverUpdatedAt: { _methodName: 'serverTimestamp' },
    };

    const initialEstimate = estimateTransactionRequestBytes(
      prepared.chunks.slice(0, 5),
      initialAttemptRecord,
      { recordingId: identity.recordingId }
    );

    const updatedEstimate = estimateTransactionRequestBytes(
      prepared.chunks.slice(0, 5),
      updatedAttemptPayload,
      { recordingId: identity.recordingId, hasServerTimestamp: true }
    );

    // 1. Must account for complete manifest with 20 entries
    assert.ok(
      initialEstimate.attemptRecordBytes > 1000,
      `attemptRecordBytes (${initialEstimate.attemptRecordBytes}) should account for manifest with 20 entries`
    );

    // 2. Updated attempt payload must reflect the updated fields (persistedChunkCount, updatedAt, serverUpdatedAt)
    assert.ok(
      updatedEstimate.attemptRecordBytes > initialEstimate.attemptRecordBytes,
      `Updated attempt payload with server timestamp transform (${updatedEstimate.attemptRecordBytes}) should be larger than initial (${initialEstimate.attemptRecordBytes})`
    );

    // 3. Document paths and framing
    assert.ok(
      updatedEstimate.pathOverheadBytes > 0,
      'pathOverheadBytes should account for all chunk and attempt document paths'
    );
    assert.ok(
      updatedEstimate.framingOverheadBytes >= 6 * (256 + 128),
      'framingOverheadBytes should account for 5 chunks + 1 attempt doc plus transform allowance'
    );
  });

  // Case B-10: In-memory adapter enforces application payload budget (8 MiB)
  await it('Case B-10: In-memory adapter enforces application payload budget (8 MiB) and rejects oversized batch', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_payload_budget',
      transcriptVersion: 1,
    };

    // Construct a chunk batch that exceeds 8 MiB (e.g. 9 MiB total)
    // 9 chunks of 1 MiB each
    const bigString = 'x'.repeat(1024 * 1024);
    const oversizedChunkBatch = Array.from({ length: 9 }, (_, i) => ({
      recordingId: identity.recordingId,
      jobId: identity.jobId,
      transcriptionAttemptId: identity.transcriptionAttemptId,
      leaseGeneration: identity.leaseGeneration,
      version: identity.transcriptVersion,
      chunkIndex: i,
      stagedChunkId: `chk_${i}`,
      byteLength: bigString.length,
      segmentCount: 1,
      checksum: 'fake-checksum',
      segments: [{ segmentId: `seg_${i}`, speaker: 'A', text: bigString, startTime: 0, endTime: 1 }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(identity, oversizedChunkBatch);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /exceeds application payload budget of 8388608 bytes/);
        return true;
      }
    );
  });

  // Case B-11: Batch whose text byteLength is under budget but whose total estimated request size exceeds budget is rejected
  await it('Case B-11: Batch whose text byteLength is under budget but total estimated request size exceeds budget is rejected', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_metadata_overflow',
      transcriptVersion: 1,
    };

    // Construct 86 chunks where each chunk's text is 95 KiB (total text = 8,366,080 bytes, under 8 MiB = 8,388,608 bytes)
    // But segment metadata, chunk attributes, and framing push estimated request size over 8.4 MiB (> 8 MiB)
    const text95k = 'a'.repeat(95 * 1024);
    const chunksUnderTextBudget = Array.from({ length: 86 }, (_, i) => ({
      recordingId: identity.recordingId,
      jobId: identity.jobId,
      transcriptionAttemptId: identity.transcriptionAttemptId,
      leaseGeneration: identity.leaseGeneration,
      version: identity.transcriptVersion,
      chunkIndex: i,
      stagedChunkId: `chk_under_${i}`,
      byteLength: text95k.length, // 95 KiB text
      segmentCount: 1,
      checksum: 'fake-checksum',
      segments: [
        {
          segmentId: `seg_${i}_abcdefghijklmnopqrstuvwxyz_0123456789`,
          speaker: 'SPEAKER_LONG_METADATA_LABEL_IDENTIFIER',
          text: text95k,
          startTime: 0,
          endTime: 10,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const textSum = chunksUnderTextBudget.reduce((sum, c) => sum + c.byteLength, 0);
    assert.ok(
      textSum < MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
      `Raw text sum (${textSum}) must be under 8 MiB (${MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES})`
    );

    const estimate = estimateTransactionRequestBytes(chunksUnderTextBudget, null, {
      recordingId: identity.recordingId,
    });
    assert.ok(
      estimate.estimatedBytes > MAX_TRANSACTION_PAYLOAD_BUDGET_BYTES,
      `Estimated request size (${estimate.estimatedBytes}) must exceed 8 MiB budget`
    );

    await assert.rejects(
      async () => {
        await adapter.writeStagedChunkBatch(identity, chunksUnderTextBudget);
      },
      (err: any) => {
        assert.ok(err instanceof TranscriptStagingError);
        assert.strictEqual(err.code, 'INVALID_STAGING_BATCH_SIZE');
        assert.match(err.message, /exceeds application payload budget/);
        return true;
      }
    );
  });

  // Case B-12: Valid batch within budget is accepted and persisted by in-memory adapter
  await it('Case B-12: Valid batch within budget is accepted and persisted by in-memory adapter', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const adapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const identity: StagingAttemptIdentity = {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker-pod-1',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_valid_persisted',
      transcriptVersion: 1,
    };

    const prep = prepareStagedChunks({
      identity,
      rawSegments: [
        { speaker: 'Speaker 1', text: 'Hello world', startTime: 0, endTime: 2 },
        { speaker: 'Speaker 2', text: 'Response here', startTime: 2, endTime: 4 },
      ],
    });

    await adapter.initStagingAttempt(identity, {
      expectedChunkCount: prep.chunks.length,
      totalSegments: prep.totalSegments,
      totalBytes: prep.totalBytes,
      storageMode: prep.storageMode,
      manifest: prep.manifest,
    });

    await adapter.writeStagedChunkBatch(identity, prep.chunks);

    const attempt = await adapter.getStagingAttempt(identity);
    assert.strictEqual(attempt?.persistedChunkCount, prep.chunks.length);
    const readBack = await adapter.readStagedChunks(identity);
    assert.strictEqual(readBack.length, prep.chunks.length);
    assert.strictEqual(readBack[0].chunkIndex, 0);
  });

  console.log('\n======================================================================');
  console.log(`Summary: Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal error during test run:', err);
  process.exit(1);
});
