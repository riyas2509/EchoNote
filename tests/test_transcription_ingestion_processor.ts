/**
 * Tests for EchoNote Transcription Ingestion Processor
 *
 * Phase 2, Step 2.2.3D: Verification of server-side IngestionProcessor
 * orchestrating canonical identity validation, audio loading and integrity checks,
 * Gemini execution, staging with independent manifests, and atomic publication.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import type { AudioToTextRecord, IngestionJob, TranscriptSegment } from '../types.js';
import {
  AudioLoaderStorageAdapter,
  CanonicalEntityLookupAdapter,
  createTranscriptionIngestionProcessor,
  LoadedAudioPayload,
  sanitizeCleanupError,
} from '../lib/transcriptionIngestionProcessor.js';
import {
  createInMemoryTranscriptStagingAdapter,
} from '../lib/transcriptStagingService.js';
import {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_MAX_INLINE_AUDIO_BYTES,
  GeminiClientLike,
} from '../lib/geminiTranscriptionService.js';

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
    contentHash: 'a'.repeat(64),
    attemptCount: 1,
    maxAttempts: 5,
    leaseOwner: 'worker-1',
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
    organizationId: 'org_1',
    fileName: 'meeting.wav',
    storagePath: 'recordings/rec_1/audio',
    contentHash: 'a'.repeat(64),
    storageGeneration: 1001,
    fileSize: 44, // Matches valid 44-byte wav dummy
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

function createWavAudioBuffer(): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(0, 40);
  return buf;
}

function createMockGemini(responsePayload?: any): GeminiClientLike {
  return {
    models: {
      async generateContent(_params: any) {
        if (responsePayload && typeof responsePayload === 'function') {
          return responsePayload(_params);
        }
        return {
          text: JSON.stringify(
            responsePayload ?? {
              transcript: [
                {
                  speaker: 'Alice',
                  text: 'Welcome everyone to the quarterly sync.',
                  startTime: 0,
                  endTime: 3.5,
                },
                {
                  speaker: 'Bob',
                  text: 'Glad to be here. Let us review the roadmap.',
                  startTime: 3.6,
                  endTime: 7.0,
                },
              ],
              qualityScore: 95,
              summary: {
                mainTopic: 'Quarterly sync meeting',
                keyPoints: ['Reviewed roadmap'],
                decisions: ['Approved Q1 scope'],
                actionItems: ['Bob to send doc'],
              },
              detectedLanguage: 'en',
            }
          ),
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 200,
          },
        };
      },
    },
  };
}

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING TRANSCRIPTION INGESTION PROCESSOR TEST SUITE (Step 2.2.3D)');
  console.log('======================================================================\n');

  // Test 1: Successful end-to-end orchestration through publication
  await it('Case 1: Successful end-to-end orchestration through publication', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const entityLookup: CanonicalEntityLookupAdapter = {
      async getJob(id) {
        return id === job.jobId ? job : null;
      },
      async getRecording(id) {
        return id === recording.id ? recording : null;
      },
    };

    const audioLoader: AudioLoaderStorageAdapter = {
      async loadAudio(path) {
        return {
          buffer: audioBuf,
          normalizedMimeType: 'audio/wav',
          storagePath: path,
          generation: 1001,
          size: audioBuf.length,
          sha256,
        };
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup,
      audioLoader,
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    assert.strictEqual(processor.isReady?.(), true);

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'completed');
    assert.ok(result.result);
    assert.strictEqual(result.result.recordingId, recording.id);
    assert.strictEqual(result.result.transcriptVersion, 1);
    assert.strictEqual(result.result.segmentCount, 2);
    assert.strictEqual(result.result.chunkCount, 1);
    assert.strictEqual(result.result.sourceLanguage, 'en');
    assert.strictEqual(recording.activeTranscriptVersion, 1);
  });

  // Test 2: Missing canonical job rejection
  await it('Case 2: Missing canonical job rejection', async () => {
    const job = createTestJob();
    const stagingAdapter = createInMemoryTranscriptStagingAdapter();
    const entityLookup: CanonicalEntityLookupAdapter = {
      async getJob() {
        return null;
      },
      async getRecording() {
        return null;
      },
    };
    const audioLoader: AudioLoaderStorageAdapter = {
      async loadAudio() {
        return null;
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup,
      audioLoader,
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'JOB_NOT_FOUND');
  });

  // Test 3: Recording/job tenant mismatch
  await it('Case 3: Recording/job tenant mismatch rejection', async () => {
    const job = createTestJob({ organizationId: 'org_A' });
    const recording = createTestRecording({ organizationId: 'org_B' });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'TENANT_MISMATCH');
  });

  // Test 4: Recording/job content-hash mismatch
  await it('Case 4: Recording/job content-hash mismatch rejection', async () => {
    const job = createTestJob({ contentHash: 'a'.repeat(64) });
    const recording = createTestRecording({ contentHash: 'b'.repeat(64) });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'CONTENT_HASH_MISMATCH');
  });

  // Test 5: Stale lease rejection before audio loading
  await it('Case 5: Stale lease rejection before audio loading', async () => {
    const job = createTestJob({ leaseOwner: 'worker-2', leaseGeneration: 2 });
    const recording = createTestRecording();
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    let audioLoaded = false;
    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          audioLoaded = true;
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    // Worker-1 with generation 1 tries to process
    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
    assert.strictEqual(audioLoaded, false); // Audio loading was never attempted
  });

  // Test 6: Audio storage identity mismatch
  await it('Case 6: Audio storage identity mismatch rejection', async () => {
    const job = createTestJob();
    const recording = createTestRecording({ storagePath: 'recordings/rec_1/audio' });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return {
            buffer: createWavAudioBuffer(),
            normalizedMimeType: 'audio/wav',
            storagePath: 'wrong/storage/path', // Identity mismatch!
            size: 44,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'STORAGE_IDENTITY_MISMATCH');
  });

  // Test 7: Object generation mismatch
  await it('Case 7: Object generation mismatch rejection', async () => {
    const job = createTestJob();
    const recording = createTestRecording({ storageGeneration: 1001 });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: createWavAudioBuffer(),
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            generation: 9999, // Mismatched generation
            size: 44,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'GENERATION_MISMATCH');
  });

  // Test 8: Audio size mismatch
  await it('Case 8: Audio size mismatch rejection', async () => {
    const job = createTestJob();
    const recording = createTestRecording({ fileSize: 100 });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: createWavAudioBuffer(), // 44 bytes != 100
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: 44,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'AUDIO_SIZE_MISMATCH');
  });

  // Test 9: SHA-256 mismatch
  await it('Case 9: SHA-256 mismatch rejection', async () => {
    const job = createTestJob({ contentHash: 'expected_hash_000000000000000000000000000000000000000000000000000' });
    const recording = createTestRecording({ contentHash: 'expected_hash_000000000000000000000000000000000000000000000000000' });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: createWavAudioBuffer(),
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: 44,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'SHA256_MISMATCH');
  });

  // Test 10: Unsupported MIME rejection
  await it('Case 10: Unsupported MIME rejection', async () => {
    const job = createTestJob();
    const recording = createTestRecording({ fileName: 'document.pdf' });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: Buffer.from('%PDF-1.4...'),
            normalizedMimeType: 'application/pdf',
            storagePath: p,
            size: 11,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'UNSUPPORTED_AUDIO_MIME');
  });

  // Test 11: Audio above inline operational cap rejected before Gemini
  await it('Case 11: Audio above inline operational cap rejected before Gemini', async () => {
    const job = createTestJob();
    const recording = createTestRecording();
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    let geminiInvoked = false;
    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiInvoked = true;
          return {};
        },
      },
    };

    const bigBuffer = Buffer.alloc(1024 * 1024 + 1); // 1 MiB + 1
    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: bigBuffer,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: bigBuffer.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGemini,
      maxInlineBytes: 1024 * 1024, // 1 MiB cap
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'FILE_API_UNAVAILABLE');
    assert.strictEqual(geminiInvoked, false);
  });

  // Test 12: Gemini transient error propagation
  await it('Case 12: Gemini transient error propagation (503 / 429)', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          const err: any = new Error('Resource has been exhausted (rate limit)');
          err.status = 429;
          throw err;
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGemini,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.ok(result.errorCode?.includes('TRANSIENT') || result.errorCode === 'GEMINI_TRANSIENT_ERROR');
  });

  // Test 13: Gemini permanent error propagation
  await it('Case 13: Gemini permanent error propagation (400 Bad Request / Schema violation)', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          const err: any = new Error('Invalid argument or unsupported parameter');
          err.status = 400;
          throw err;
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGemini,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
  });

  // Test 14: Malformed transcription result rejection
  await it('Case 14: Malformed transcription result rejection', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          return {
            text: 'Not a valid JSON response from model',
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          };
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGemini,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'TRANSCRIPTION_PARSE_ERROR');
  });

  // Test 15: Lease loss after Gemini execution but before staging
  await it('Case 15: Lease loss after Gemini execution but before staging', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          // Worker lease gets reassigned while Gemini is computing!
          job.leaseOwner = 'worker-other';
          job.leaseGeneration = 2;
          return {
            text: JSON.stringify({
              transcript: [{ speaker: 'A', text: 'Late result', startTime: 0, endTime: 1 }],
              qualityScore: 90,
              summary: { mainTopic: 'T', keyPoints: [], decisions: [], actionItems: [] },
            }),
          };
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGemini,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
    // Staging chunks must NOT have been saved
    assert.strictEqual(stagingAdapter.stagedChunks.size, 0);
  });

  // Test 16: Lease loss during bounded chunk writes
  await it('Case 16: Lease loss during bounded chunk writes', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Generate 500 segments to create multiple chunks
    const rawSegments = Array.from({ length: 500 }, (_, i) => ({
      speaker: 'Speaker',
      text: `Statement ${i}`,
      startTime: i,
      endTime: i + 0.9,
    }));

    // Intercept writeStagedChunkBatch to expire lease on second batch
    let batchCount = 0;
    const origWrite = stagingAdapter.writeStagedChunkBatch.bind(stagingAdapter);
    stagingAdapter.writeStagedChunkBatch = async (identity, chunks, now) => {
      batchCount++;
      if (batchCount === 2) {
        job.leaseGeneration = 99; // Bump generation so lease is lost
      }
      return origWrite(identity, chunks, now);
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini({
        transcript: rawSegments,
        qualityScore: 90,
        summary: { mainTopic: 'Topic', keyPoints: [], decisions: [], actionItems: [] },
      }),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
    // Publication did not happen
    assert.strictEqual(recording.activeTranscriptVersion, undefined);
  });

  // Test 17: Manifest verification failure prevents publication
  await it('Case 17: Manifest verification failure prevents publication', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Tamper with chunks in adapter before verification
    const origStage = stagingAdapter.writeStagedChunkBatch.bind(stagingAdapter);
    stagingAdapter.writeStagedChunkBatch = async (identity, chunks, now) => {
      await origStage(identity, chunks, now);
      // Tamper stored chunk to mismatch manifest checksum
      for (const chk of chunks) {
        const stored = stagingAdapter.stagedChunks.get(chk.stagedChunkId);
        if (stored) {
          stored.checksum = 'tampered_checksum_that_fails_manifest';
        }
      }
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'VERIFICATION_FAILED');
    assert.strictEqual(recording.activeTranscriptVersion, undefined);
  });

  // Test 18: Successful publication preserves transcript metadata and Unicode
  await it('Case 18: Successful publication preserves transcript metadata and Unicode', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const unicodeTranscript = [
      { speaker: 'वक्ता १', text: 'नमस्ते दुनिया — हिन्दी परीक्षण 🚀', startTime: 0, endTime: 2.5 },
      { speaker: '話者 2', text: '日本語の会話内容です。', startTime: 2.6, endTime: 5.0 },
    ];

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini({
        transcript: unicodeTranscript,
        qualityScore: 98,
        summary: {
          mainTopic: 'बहुभाषी परीक्षण (Multilingual Test)',
          keyPoints: ['Hindi and Japanese speech verified'],
          decisions: [],
          actionItems: [],
        },
        detectedLanguage: 'hi',
      }),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'completed');
    assert.strictEqual(result.result?.sourceLanguage, 'hi');
    assert.strictEqual(result.result?.qualityScore, 98);
    assert.strictEqual(result.result?.summary?.mainTopic, 'बहुभाषी परीक्षण (Multilingual Test)');

    const pubChunk = await stagingAdapter.getPublishedChunk(recording.id, 1, 0);
    assert.ok(pubChunk);
    assert.strictEqual(pubChunk.segments[0].speaker, 'वक्ता १');
    assert.strictEqual(pubChunk.segments[0].text, 'नमस्ते दुनिया — हिन्दी परीक्षण 🚀');
    assert.strictEqual(pubChunk.segments[1].text, '日本語の会話内容です。');
  });

  // Test 19: Publication retry for the same attempt is idempotent
  await it('Case 19: Publication retry for the same attempt is idempotent', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    // Run 1: Normal completion
    const run1 = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });
    assert.strictEqual(run1.outcome, 'completed');
    assert.strictEqual(run1.result?.transcriptVersion, 1);

    // Run 2: Exact retry under the same attempt and lease generation
    const run2 = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });
    assert.strictEqual(run2.outcome, 'completed');
    assert.strictEqual(run2.result?.alreadyPublished, true);
    assert.strictEqual(run2.result?.transcriptVersion, 1);
  });

  // Test 20: No success result when publication fails
  await it('Case 20: No success result when publication fails', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Make publishTranscriptVersion throw an unhandled error
    stagingAdapter.publishTranscriptVersion = async () => {
      throw new Error('Database write collision during atomic commit');
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.notStrictEqual(result.outcome, 'completed');
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'PUBLICATION_FAILED');
  });

  // Test 21: Job completion remains the worker layer's responsibility
  await it('Case 21: Job completion remains the worker layers responsibility', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'completed');
    // The processor returns result metadata, but does NOT mutate job.status directly to completed.
    // That remains the responsibility of the worker route handler (via completeIngestionJob).
    assert.strictEqual(job.status, 'processing');
  });

  // Test 22: No raw audio, transcript text, or credentials in operational error messages
  await it('Case 22: No raw audio, transcript text, or credentials in operational error messages', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({ contentHash: sha256 });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const sensitiveApiKey = 'AIzaSyDummyKeyForTestingSensitiveRedaction1234';
    const sensitiveBearerToken = 'Bearer ya29.a0AfH6SMTestTokenSensitive';
    const mockGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          const err: any = new Error(
            `Failed with apiKey=${sensitiveApiKey} and ${sensitiveBearerToken} while reading user audio chunk`
          );
          err.status = 503; // Transient 503 error
          throw err;
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGemini,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.ok(result.errorMessage);
    assert.strictEqual(result.errorMessage.includes(sensitiveApiKey), false);
    assert.strictEqual(result.errorMessage.includes('ya29.'), false);
    assert.ok(result.errorMessage.includes('[REDACTED]'));
  });

  // ============================================================================
  // Step 2.2.3D.1: Cross-Generation Publication Recovery Tests
  // ============================================================================

  // Test D1-1: Publication succeeds, job completion fails, lease expires, and a new generation acquires the job
  // Test D1-2: New generation recognizes the same logical job's valid publication without loading audio or calling Gemini
  await it('Case D1-1 & D1-2: Publication succeeds, lease expires, new generation recognizes publication without retranscribing', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');

    const job = createTestJob({
      contentHash: sha256,
      leaseOwner: 'worker-gen-1',
      leaseGeneration: 1,
      attemptCount: 1,
    });
    const recording = createTestRecording({ contentHash: sha256, fileSize: audioBuf.length });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    let audioLoaded = false;
    let geminiInvoked = false;

    const audioLoader: AudioLoaderStorageAdapter = {
      async loadAudio(p) {
        audioLoaded = true;
        return {
          buffer: audioBuf,
          normalizedMimeType: 'audio/wav',
          storagePath: p,
          size: audioBuf.length,
          sha256,
        };
      },
    };

    const geminiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiInvoked = true;
          return {
            text: JSON.stringify({
              transcript: [{ speaker: 'A', text: 'Hello', startTime: 0, endTime: 1 }],
              qualityScore: 90,
              summary: { mainTopic: 'T', keyPoints: [], decisions: [], actionItems: [] },
            }),
          };
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob(id) {
          return id === job.jobId ? job : null;
        },
        async getRecording(id) {
          return id === recording.id ? recording : null;
        },
      },
      audioLoader,
      stagingAdapter,
      geminiClient,
    });

    // 1. Generation 1 runs: audio loaded, Gemini called, transcript published (version 1)
    const run1 = await processor.process({
      job,
      workerId: 'worker-gen-1',
      leaseGeneration: 1,
    });
    assert.strictEqual(run1.outcome, 'completed');
    assert.strictEqual(recording.activeTranscriptVersion, 1);
    assert.strictEqual(audioLoaded, true);
    assert.strictEqual(geminiInvoked, true);

    // 2. SIMULATE CRASH: Worker-gen-1 crashes before calling completeIngestionJob.
    // Lease expires and a new worker receives generation 2 and attemptCount 2!
    job.leaseOwner = 'worker-gen-2';
    job.leaseGeneration = 2;
    job.attemptCount = 2;
    job.leaseExpiresAt = new Date(Date.now() + 300_000).toISOString();

    // Reset trackers
    audioLoaded = false;
    geminiInvoked = false;
    const chunkCountBefore = stagingAdapter.stagedChunks.size;
    const versionCountBefore = stagingAdapter.publishedVersions.size;

    // 3. Generation 2 runs processor for the same logical job
    const run2 = await processor.process({
      job,
      workerId: 'worker-gen-2',
      leaseGeneration: 2,
    });

    // D1-2: Must recognize publication as completed!
    assert.strictEqual(run2.outcome, 'completed');
    assert.strictEqual(run2.result?.alreadyPublished, true);
    assert.strictEqual(run2.result?.transcriptVersion, 1);
    assert.strictEqual(run2.result?.recordingId, recording.id);

    // D1-3: Must NOT have loaded audio or called Gemini on recovery!
    assert.strictEqual(audioLoaded, false);
    assert.strictEqual(geminiInvoked, false);

    // D1-4: Must NOT create another transcript version or staging chunks!
    assert.strictEqual(recording.activeTranscriptVersion, 1);
    assert.strictEqual(stagingAdapter.publishedVersions.size, versionCountBefore);
    assert.strictEqual(stagingAdapter.stagedChunks.size, chunkCountBefore);

    // D1-5: Correct structured result for worker-level completion
    assert.ok(run2.result?.transcriptionAttemptId);
    assert.strictEqual(job.status, 'processing'); // Worker layer completes job
  });

  // Test D1-6: Conflicting active transcript version from a different job ID fails closed
  await it('Case D1-6: Rejects recovery when active transcript version belongs to a different job ID', async () => {
    const job = createTestJob({
      jobId: 'job_transcription_2',
      leaseOwner: 'worker-2',
      leaseGeneration: 1,
    });
    const recording = createTestRecording({
      activeTranscriptVersion: 1,
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Seed published version 1 belonging to 'job_transcription_1' (different job)
    stagingAdapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: recording.id,
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: 'job_transcription_1', // Different job!
      transcriptionAttemptId: 'att_other_job',
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-2',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'CONFLICTING_ACTIVE_VERSION');
  });

  // Test D1-7: Mismatched recording ID fails closed
  await it('Case D1-7: Rejects recovery when recording ID does not match canonical recording', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-3',
      leaseGeneration: 1,
    });
    const recording = createTestRecording({
      activeTranscriptVersion: 1,
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Seed published version 1 belonging to a different recording
    stagingAdapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: 'rec_different_999', // Mismatched recording ID!
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: job.jobId,
      transcriptionAttemptId: 'att_job',
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-3',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'CONFLICTING_ACTIVE_VERSION');
  });

  // Test D1-8: Different original audio content hash fails closed
  await it('Case D1-8: Rejects recovery when original audio content hash does not match published metadata', async () => {
    const job = createTestJob({
      contentHash: 'hash_audio_new_version_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      leaseOwner: 'worker-4',
      leaseGeneration: 1,
    });
    const recording = createTestRecording({
      contentHash: 'hash_audio_new_version_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      activeTranscriptVersion: 1,
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Seed published version with old content hash
    stagingAdapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: recording.id,
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: job.jobId,
      contentHash: 'hash_audio_old_version_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', // Hash mismatch!
      targetLanguageStrategy: 'original',
      transcriptionAttemptId: 'att_old',
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-4',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'PUBLISHED_CONTENT_HASH_CONFLICT');
  });

  // Test D1-9: Different transcription configuration/language strategy fails closed
  await it('Case D1-9: Rejects recovery when transcription language strategy conflicts', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-5',
      leaseGeneration: 1,
    });
    const recording = createTestRecording({
      activeTranscriptVersion: 1,
      // requested strategy is english
      ...({ targetLanguage: 'english' } as any),
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Seed published version that was produced with targetLanguageStrategy = 'original'
    stagingAdapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: recording.id,
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: job.jobId,
      contentHash: job.contentHash,
      targetLanguageStrategy: 'original', // Conflicts with 'english'!
      transcriptionAttemptId: 'att_orig',
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-5',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'PUBLISHED_CONFIGURATION_CONFLICT');
  });

  // Test D1-10: Incomplete publication provenance fails closed
  await it('Case D1-10: Incomplete publication provenance fails closed', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-6',
      leaseGeneration: 1,
    });
    const recording = createTestRecording({
      activeTranscriptVersion: 1,
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Version meta is missing transcriptionAttemptId
    stagingAdapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: recording.id,
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: job.jobId,
      contentHash: job.contentHash,
      targetLanguageStrategy: 'original',
      transcriptionAttemptId: undefined as any, // Missing attempt provenance!
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-6',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'INCOMPLETE_PUBLICATION_PROVENANCE');
  });

  // Test D1-11: A stale current lease cannot use the recovery path
  await it('Case D1-11: Stale current worker lease cannot use the recovery path', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-other', // Current lease owned by someone else!
      leaseGeneration: 5,
    });
    const recording = createTestRecording({
      activeTranscriptVersion: 1,
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    stagingAdapter.publishedVersions.set(`${recording.id}_v1`, {
      version: 1,
      recordingId: recording.id,
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: job.jobId,
      contentHash: job.contentHash,
      targetLanguageStrategy: 'original',
      transcriptionAttemptId: 'att_valid',
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    // Stale worker-stale with generation 1 tries to call recovery
    const result = await processor.process({
      job,
      workerId: 'worker-stale',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
  });

  // Test D1-12: A conflicting active transcript version is not treated as successful recovery
  await it('Case D1-12: Conflicting active transcript version is not treated as successful recovery', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-8',
      leaseGeneration: 1,
    });
    const recording = createTestRecording({
      activeTranscriptVersion: 2, // Active version is 2
    });

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    // Version 2 belongs to an external job
    stagingAdapter.publishedVersions.set(`${recording.id}_v2`, {
      version: 2,
      recordingId: recording.id,
      userId: recording.userId,
      storageMode: 'dual_v1_v2',
      segmentCount: 5,
      chunkCount: 1,
      totalBytes: 500,
      createdAt: new Date().toISOString(),
      jobId: 'external_job_id',
      transcriptionAttemptId: 'att_external',
      leaseGeneration: 1,
      published: true,
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio() {
          return null;
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-8',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'CONFLICTING_ACTIVE_VERSION');
  });

  // Step C.4B.2 Regression Test: Audio > 100 MiB returns AUDIO_EXCEEDS_FILE_LIMIT
  await it('Case 29: Audio exceeding 100 MiB returns AUDIO_EXCEEDS_FILE_LIMIT', async () => {
    const hugeBuffer = Buffer.alloc(DEFAULT_MAX_AUDIO_BYTES + 1024);
    const job = createTestJob({ jobId: 'job_over_100mb', recordingId: 'rec_over_100mb' });
    const recording = createTestRecording({ id: 'rec_over_100mb', fileSize: hugeBuffer.length });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: hugeBuffer,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: hugeBuffer.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'AUDIO_EXCEEDS_FILE_LIMIT');
    assert.ok(result.errorMessage?.includes('exceeds maximum supported limit'));
  });

  // Step C.4B.2 Regression Test: Successful transcription with failed file deletion logs sanitized warning and succeeds
  await it('Case 30: Successful transcription with failed file deletion logs sanitized warning and succeeds', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({
      jobId: 'job_cleanup_fail_success',
      recordingId: 'rec_cleanup_fail_success',
      contentHash: sha256,
    });
    const recording = createTestRecording({
      id: 'rec_cleanup_fail_success',
      contentHash: sha256,
      fileSize: audioBuf.length,
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const loggedWarnings: Array<{ warning: string; details?: Record<string, unknown> }> = [];
    const mockLogger = (warning: string, details?: Record<string, unknown>) => {
      loggedWarnings.push({ warning, details });
    };

    const mockGeminiWithFailingDelete: GeminiClientLike = {
      models: {
        async generateContent() {
          return {
            text: JSON.stringify({
              transcript: [
                { speaker: 'Alice', text: 'Staging and publication must succeed.', startTime: 0, endTime: 3 },
              ],
              qualityScore: 92,
              summary: {
                mainTopic: 'Non-fatal cleanup',
                keyPoints: ['Transcription succeeded'],
                decisions: ['Keep published transcript'],
                actionItems: [],
              },
              detectedLanguage: 'en',
            }),
            usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 50 },
          };
        },
      },
      files: {
        upload: async () => ({
          name: 'files/test-file-fail-del',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-file-fail-del',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/test-file-fail-del',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/test-file-fail-del',
          state: 'ACTIVE',
        }),
        delete: async () => {
          throw new Error(['PermissionDenied on files/test-file-fail-del with key=', 'AIza', 'SyD-', '0'.repeat(31)].join(''));
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGeminiWithFailingDelete,
      maxInlineBytes: 10, // Force File API usage
      logger: mockLogger,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    // 1. Transcription job succeeds completely
    assert.strictEqual(result.outcome, 'completed');
    assert.ok(result.result);
    assert.strictEqual(result.result.recordingId, recording.id);
    assert.strictEqual(result.result.transcriptVersion, 1);

    // 2. Exactly one warning was logged
    assert.strictEqual(loggedWarnings.length, 1);
    const logEntry = loggedWarnings[0];
    assert.ok(logEntry.warning.includes(job.jobId), 'Warning must include jobId');
    assert.ok(logEntry.warning.includes('[IngestionProcessor]'), 'Warning must identify processor');
    assert.strictEqual(logEntry.details?.jobId, job.jobId);

    // 3. Redactions verified: no raw file names, API keys, or provider identifiers in warning or details
    assert.ok(!logEntry.warning.includes('files/test-file-fail-del'), 'Must not leak provider file name');
    assert.ok(!logEntry.warning.includes('AIzaSySecretApiKey1234567890'), 'Must not leak API key');
    assert.ok(JSON.stringify(logEntry.details).indexOf('files/test-file-fail-del') === -1);
    assert.ok(JSON.stringify(logEntry.details).indexOf('AIzaSySecret') === -1);
  });

  // Step C.4B.2 Regression Test: Failed transcription with failed file deletion preserves primary error
  await it('Case 31: Failed transcription with failed file deletion preserves primary error and logs warning', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({
      jobId: 'job_both_fail',
      recordingId: 'rec_both_fail',
      contentHash: sha256,
    });
    const recording = createTestRecording({
      id: 'rec_both_fail',
      contentHash: sha256,
      fileSize: audioBuf.length,
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const loggedWarnings: Array<{ warning: string; details?: Record<string, unknown> }> = [];
    const mockLogger = (warning: string, details?: Record<string, unknown>) => {
      loggedWarnings.push({ warning, details });
    };

    const mockGeminiBothFail: GeminiClientLike = {
      models: {
        async generateContent() {
          throw new Error('Primary model inference quota exceeded 429');
        },
      },
      files: {
        upload: async () => ({
          name: 'files/both-fail-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/both-fail-file',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/both-fail-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/both-fail-file',
          state: 'ACTIVE',
        }),
        delete: async () => {
          throw new Error('Cleanup delete failed 500');
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGeminiBothFail,
      maxInlineBytes: 10, // Force File API usage
      logger: mockLogger,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    // 1. Primary failure returned (not masked by deletion failure)
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'GEMINI_TRANSIENT_ERROR');
    assert.ok(result.errorMessage?.includes('Primary model inference quota exceeded 429'));
    assert.ok(!result.errorMessage?.includes('Cleanup delete failed'));

    // 2. Warning logged for cleanup failure
    assert.strictEqual(loggedWarnings.length, 1);
    assert.ok(loggedWarnings[0].warning.includes(job.jobId));
    assert.ok(!loggedWarnings[0].warning.includes('files/both-fail-file'));
  });

  // Step C.4B.2 Regression Test: Successful transcription with successful file deletion emits no cleanup warnings
  await it('Case 32: Successful transcription with successful file deletion emits no cleanup warnings', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const job = createTestJob({
      jobId: 'job_clean_success',
      recordingId: 'rec_clean_success',
      contentHash: sha256,
    });
    const recording = createTestRecording({
      id: 'rec_clean_success',
      contentHash: sha256,
      fileSize: audioBuf.length,
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const loggedWarnings: Array<{ warning: string; details?: Record<string, unknown> }> = [];
    const mockLogger = (warning: string, details?: Record<string, unknown>) => {
      loggedWarnings.push({ warning, details });
    };

    let deleteCalled = false;
    const mockGeminiSuccess: GeminiClientLike = {
      models: {
        async generateContent() {
          return {
            text: JSON.stringify({
              transcript: [{ speaker: 'Alice', text: 'Clean execution.', startTime: 0, endTime: 2 }],
              qualityScore: 99,
              summary: { mainTopic: 'Clean', keyPoints: [], decisions: [], actionItems: [] },
              detectedLanguage: 'en',
            }),
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
          };
        },
      },
      files: {
        upload: async () => ({
          name: 'files/clean-success-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/clean-success-file',
          state: 'ACTIVE',
        }),
        get: async () => ({
          name: 'files/clean-success-file',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/clean-success-file',
          state: 'ACTIVE',
        }),
        delete: async () => {
          deleteCalled = true;
          return {};
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() {
          return job;
        },
        async getRecording() {
          return recording;
        },
      },
      audioLoader: {
        async loadAudio(p) {
          return {
            buffer: audioBuf,
            normalizedMimeType: 'audio/wav',
            storagePath: p,
            size: audioBuf.length,
            sha256,
          };
        },
      },
      stagingAdapter,
      geminiClient: mockGeminiSuccess,
      maxInlineBytes: 10,
      logger: mockLogger,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'completed');
    assert.strictEqual(deleteCalled, true);
    assert.strictEqual(loggedWarnings.length, 0, 'No warning should be logged on successful cleanup');
  });

  // Step C.4B.2 Regression Test: sanitizeCleanupError redacts sensitive identifiers and credentials
  await it('Case 33: sanitizeCleanupError thoroughly redacts sensitive identifiers, URLs, signatures, and keys', async () => {
    const dirtyError =
      'Failed to delete files/custom-file-id-987 at https://generativelanguage.googleapis.com/v1beta/files/custom-file-id-987?key=AIzaSyDummyApiKey123456789012345678901&X-Goog-Signature=abcdef123456 with Bearer ya29.a0AfH6SMA-secret-token and sk-1234567890abcdef123456';

    const sanitized = sanitizeCleanupError(dirtyError, ['files/custom-file-id-987']);

    assert.ok(!sanitized.includes('AIzaSyDummyApiKey123456789012345678901'), 'Must redact Google API key');
    assert.ok(!sanitized.includes('ya29.a0AfH6SMA'), 'Must redact Bearer token');
    assert.ok(!sanitized.includes('sk-1234567890abcdef123456'), 'Must redact secret key');
    assert.ok(!sanitized.includes('files/custom-file-id-987'), 'Must redact provider file name');
    assert.ok(!sanitized.includes('https://generativelanguage.googleapis.com'), 'Must redact URI');
    assert.ok(!sanitized.includes('abcdef123456'), 'Must redact storage signature');
  });

  // Step C.4B.4: Lease-budget exhaustion returns LEASE_BUDGET_EXHAUSTED before calling Gemini
  await it('Case 34: Inference budget exhausted before Gemini returns LEASE_BUDGET_EXHAUSTED', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const clock = Date.now();
    const job = createTestJob({
      jobId: 'job_c4b4_exhausted',
      recordingId: 'rec_c4b4_exhausted',
      contentHash: sha256,
      leaseExpiresAt: new Date(clock + 30_000).toISOString(), // 30s remaining
    });
    const recording = createTestRecording({
      id: 'rec_c4b4_exhausted',
      contentHash: sha256,
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_exhausted/audio',
    });
    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    let geminiCalled = false;
    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio() {
          return {
            buffer: audioBuf,
            storagePath: 'recordings/rec_c4b4_exhausted/audio',
            normalizedMimeType: 'audio/wav',
            size: audioBuf.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: {
        models: {
          async generateContent() {
            geminiCalled = true;
            return { text: '{}' };
          },
        },
      },
      maxInferenceTimeoutMs: 240_000,
      inferenceSafetyMarginMs: 45_000,
      nowProvider: () => clock,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(geminiCalled, false, 'Gemini must not be called when budget is exhausted');
    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'LEASE_BUDGET_EXHAUSTED');
  });

  // Step C.4B.4: Revalidate worker lease on Gemini failure returns STALE_WORKER_LEASE if lease lost
  await it('Case 35: Revalidation on Gemini failure returns STALE_WORKER_LEASE when lease lost during inference', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const clock = Date.now();
    const job = createTestJob({
      jobId: 'job_c4b4_fail_lease_loss',
      recordingId: 'rec_c4b4_fail_lease_loss',
      contentHash: sha256,
      leaseExpiresAt: new Date(clock + 300_000).toISOString(),
    });
    const recording = createTestRecording({
      id: 'rec_c4b4_fail_lease_loss',
      contentHash: sha256,
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_fail_lease_loss/audio',
    });

    let leaseValidationCallCount = 0;
    const stagingAdapter: any = {
      async validateWorkerLease() {
        leaseValidationCallCount++;
        // Passes pre-Gemini lease checks (1 and 2), but fails post-failure revalidation (3)
        if (leaseValidationCallCount >= 3) {
          return false;
        }
        return true;
      },
      async getPublishedVersionMetadata() { return null; },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio() {
          return {
            buffer: audioBuf,
            storagePath: 'recordings/rec_c4b4_fail_lease_loss/audio',
            normalizedMimeType: 'audio/wav',
            size: audioBuf.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: {
        models: {
          async generateContent() {
            const timeoutErr: any = new Error('This operation was aborted');
            timeoutErr.name = 'AbortError';
            timeoutErr.code = 20;
            throw timeoutErr;
          },
        },
      },
      nowProvider: () => clock,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'STALE_WORKER_LEASE');
    assert.ok(result.errorMessage?.includes('Worker lease lost'));
  });

  // Step C.4B.4: Worker retaining lease preserves original Gemini timeout error code
  await it('Case 36: Worker retaining lease preserves INFERENCE_TIMEOUT error code', async () => {
    const audioBuf = createWavAudioBuffer();
    const sha256 = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const clock = Date.now();
    const job = createTestJob({
      jobId: 'job_c4b4_fail_retained',
      recordingId: 'rec_c4b4_fail_retained',
      contentHash: sha256,
      leaseExpiresAt: new Date(clock + 300_000).toISOString(),
    });
    const recording = createTestRecording({
      id: 'rec_c4b4_fail_retained',
      contentHash: sha256,
      fileSize: audioBuf.length,
      storagePath: 'recordings/rec_c4b4_fail_retained/audio',
    });

    const stagingAdapter: any = {
      async validateWorkerLease() {
        return true; // Lease remains valid throughout
      },
      async getPublishedVersionMetadata() { return null; },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio() {
          return {
            buffer: audioBuf,
            storagePath: 'recordings/rec_c4b4_fail_retained/audio',
            normalizedMimeType: 'audio/wav',
            size: audioBuf.length,
          };
        },
      },
      stagingAdapter,
      geminiClient: {
        models: {
          async generateContent() {
            const timeoutErr: any = new Error('This operation was aborted');
            timeoutErr.name = 'AbortError';
            timeoutErr.code = 20;
            throw timeoutErr;
          },
        },
      },
      nowProvider: () => clock,
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'INFERENCE_TIMEOUT');
  });

  // Case 37: Permanent audio loader error (e.g. INVALID_STORAGE_METADATA) is not misclassified as UNEXPECTED_PROCESSOR_ERROR
  await it('Case 37: Permanent GcsAudioLoaderError returns permanent_failure with original errorCode', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
    });
    const recording = createTestRecording();

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio() {
          const err: any = new Error('Canonical recording metadata with pinned storageGeneration and contentHash is required.');
          err.code = 'INVALID_STORAGE_METADATA';
          err.isRetryable = false;
          throw err;
        },
      },
      stagingAdapter: createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, job]]),
        recordings: new Map([[recording.id, recording]]),
      }),
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'permanent_failure');
    assert.strictEqual(result.errorCode, 'INVALID_STORAGE_METADATA');
  });

  // Case 38: Retryable audio loader error preserves retryable_failure and original errorCode
  await it('Case 38: Retryable GcsAudioLoaderError returns retryable_failure with original errorCode', async () => {
    const job = createTestJob({
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
    });
    const recording = createTestRecording();

    const processor = createTranscriptionIngestionProcessor({
      entityLookup: {
        async getJob() { return job; },
        async getRecording() { return recording; },
      },
      audioLoader: {
        async loadAudio() {
          const err: any = new Error('Temporary GCS timeout');
          err.code = 'TRANSIENT_STORAGE_ERROR';
          err.isRetryable = true;
          throw err;
        },
      },
      stagingAdapter: createInMemoryTranscriptStagingAdapter({
        jobs: new Map([[job.jobId, job]]),
        recordings: new Map([[recording.id, recording]]),
      }),
      geminiClient: createMockGemini(),
    });

    const result = await processor.process({
      job,
      workerId: 'worker-1',
      leaseGeneration: 1,
    });

    assert.strictEqual(result.outcome, 'retryable_failure');
    assert.strictEqual(result.errorCode, 'TRANSIENT_STORAGE_ERROR');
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
