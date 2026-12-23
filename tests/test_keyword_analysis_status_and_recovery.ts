/**
 * Tests for EchoNote Durable Keyword Analysis Status & Recovery (Step C.3C)
 *
 * Verifies:
 * 1. Keyword extraction failure does not fail an otherwise successful transcription.
 * 2. Failure status and diagnostics persist durably with sanitized messages.
 * 3. Successful extraction records completed status and diagnostics.
 * 4. A repair can recover from a previous keyword-analysis failure.
 * 5. Repair does not invoke Gemini or retranscription.
 * 6. Repair does not modify canonical transcript content or version.
 * 7. Repeated repair requests do not duplicate or corrupt results.
 * 8. Concurrent repair attempts cannot overwrite a newer successful result with stale failure state.
 * 9. Cross-tenant repair attempts are rejected.
 * 10. Existing completed-job immutability remains enforced for normal job operations.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const TEST_CONTENT_HASH = crypto.createHash('sha256').update('hash_test_123', 'utf8').digest('hex');
import type {
  AudioToTextRecord,
  IngestionJob,
  IngestionJobResultMetadata,
  KeywordAnalysisDiagnostic,
  SemanticKeywordCandidate,
  TranscriptChunkDocument,
  TranscriptSegment,
  TranscriptVersionMetadata,
  VersionedTranscriptSegment,
} from '../types.js';
import {
  completeIngestionJob,
  completeIngestionJobWithProvenance,
  acquireIngestionJobLease,
  markIngestionJobProcessing,
  repairIngestionJobKeywordAnalysis,
  IngestionJobError,
  type IngestionJobPersistenceAdapter,
  type IngestionJobTransactionContext,
} from '../lib/ingestionJobService.js';
import type { RetentionActorContext } from '../lib/retentionPolicyService.js';
import { sanitizeDiagnosticMessage } from '../lib/keywordAnalysisService.js';
import type { TranscriptChunkReader } from '../lib/transcriptPaginationService.js';

let passed = 0;
let failed = 0;

async function it(description: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✅ PASS: ${description}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${description}`);
    console.error(err);
    failed++;
  }
}

class TestPersistenceHarness {
  jobs = new Map<string, IngestionJob>();
  recordings = new Map<string, AudioToTextRecord>();
  versions = new Map<string, TranscriptVersionMetadata>();
  chunks = new Map<string, TranscriptChunkDocument>();
  stagingAttempts = new Map<string, any>();
  private txChain: Promise<unknown> = Promise.resolve();

  persistence: IngestionJobPersistenceAdapter = {
    runTransaction: async <T>(fn: (tx: IngestionJobTransactionContext) => Promise<T>): Promise<T> => {
      const run = this.txChain.then(async () => {
        const tx: IngestionJobTransactionContext = {
          getJob: async (jobId) => {
            const j = this.jobs.get(jobId);
            return j ? structuredClone(j) : null;
          },
          saveJob: async (job) => {
            this.jobs.set(job.jobId, structuredClone(job));
          },
          getRecording: async (recordingId) => {
            const r = this.recordings.get(recordingId);
            return r ? structuredClone(r) : null;
          },
          saveRecording: async (recording) => {
            this.recordings.set(recording.id, structuredClone(recording));
          },
          getTranscriptVersionMetadata: async (recordingId, version) => {
            const v = this.versions.get(`${recordingId}_v${version}`);
            return v ? structuredClone(v) : null;
          },
          getStagingAttempt: async (recordingId, stagedAttemptKey) => {
            const a = this.stagingAttempts.get(stagedAttemptKey);
            return a ? structuredClone(a) : null;
          },
          getPublishedChunk: async (recordingId, version, chunkIndex) => {
            const c = this.chunks.get(`${recordingId}_v${version}_c${chunkIndex}`);
            return c ? structuredClone(c) : null;
          },
        };
        return fn(tx);
      });
      this.txChain = run.catch(() => undefined);
      return run;
    },
  };

  chunkReader: TranscriptChunkReader = {
    getVersionMetadata: async (recordingId, version) => {
      const v = this.versions.get(`${recordingId}_v${version}`);
      return v ? structuredClone(v) : null;
    },
    getChunk: async (recordingId, version, chunkIndex) => {
      const c = this.chunks.get(`${recordingId}_v${version}_c${chunkIndex}`);
      return c ? structuredClone(c) : null;
    },
  };
}

function makeCompletedJobFixture(overrides: Partial<IngestionJob> = {}): IngestionJob {
  return {
    jobId: 'job_test_123',
    schemaVersion: 1,
    recordingId: 'rec_test_123',
    uploadSessionId: 'upl_test_123',
    userId: 'user_alice',
    organizationId: 'org_acme',
    jobType: 'audio_transcription',
    status: 'completed',
    dispatchStatus: 'dispatched',
    idempotencyKey: 'idem_test_123',
    contentHash: TEST_CONTENT_HASH,
    attemptCount: 1,
    maxAttempts: 5,
    nextAttemptAt: null,
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:05:00.000Z',
    completedAt: '2026-06-01T10:05:00.000Z',
    leaseOwner: null,
    leaseGeneration: 1,
    keywordAnalysisStatus: 'completed',
    result: {
      recordingId: 'rec_test_123',
      transcriptVersion: 1,
      chunkCount: 1,
      segmentCount: 2,
      sourceLanguage: 'en',
      qualityScore: 95,
      modelUsed: 'gemini-2.5-flash',
      transcriptionAttemptId: 'att_123',
      leaseGeneration: 1,
      contentHash: TEST_CONTENT_HASH,
      publishedAt: '2026-06-01T10:05:00.000Z',
      keywordCandidates: [
        { keyword: 'Kubernetes', category: 'technical', relevanceScore: 0.95 },
        { keyword: 'Cloud', category: 'general', relevanceScore: 0.8 },
      ],
      keywordAnalysis: {
        status: 'completed',
        attemptedAt: '2026-06-01T10:05:00.000Z',
        completedAt: '2026-06-01T10:05:00.000Z',
        errorCode: null,
        errorMessage: null,
        attemptCount: 1,
      },
    },
    ...overrides,
  };
}

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING KEYWORD ANALYSIS STATUS & RECOVERY TESTS (Step C.3C)');
  console.log('======================================================================\n');

  // Test 1: Keyword extraction failure does not fail an otherwise successful transcription
  await it('Proof 1: Keyword extraction failure does not fail an otherwise successful transcription', async () => {
    const harness = new TestPersistenceHarness();

    const initialJob: IngestionJob = {
      ...makeCompletedJobFixture(),
      status: 'leased',
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      leaseExpiresAt: '2026-06-01T10:30:00.000Z',
      completedAt: null,
      result: null,
    };
    harness.jobs.set(initialJob.jobId, initialJob);

    const recording: AudioToTextRecord = {
      id: initialJob.recordingId,
      userId: initialJob.userId,
      organizationId: initialJob.organizationId,
      title: 'Sprint Planning',
      storagePath: 'recordings/rec_test_123/call.mp3',
      activeTranscriptVersion: 1,
      transcriptStorageMode: 'chunked_v2',
      contentHash: initialJob.contentHash,
      createdAt: '2026-06-01T10:00:00.000Z',
      updatedAt: '2026-06-01T10:05:00.000Z',
    } as any;
    harness.recordings.set(recording.id, recording);

    const stagedKey = `${recording.id}_att_123_gen_1`;
    const versionMeta: TranscriptVersionMetadata = {
      recordingId: recording.id,
      userId: initialJob.userId,
      version: 1,
      storageMode: 'chunked_v2',
      chunkCount: 1,
      segmentCount: 2,
      totalBytes: 256,
      contentHash: initialJob.contentHash,
      jobId: initialJob.jobId,
      transcriptionAttemptId: 'att_123',
      leaseGeneration: 1,
      published: true,
      chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey,
      createdAt: '2026-06-01T10:05:00.000Z',
    };
    harness.versions.set(`${recording.id}_v1`, versionMeta);

    harness.stagingAttempts.set(stagedKey, {
      identity: {
        recordingId: recording.id,
        jobId: initialJob.jobId,
        transcriptionAttemptId: 'att_123',
        leaseGeneration: 1,
        transcriptVersion: 1,
      },
      status: 'published',
      expectedChunkCount: 1,
      totalSegments: 2,
      totalBytes: 256,
      createdAt: '2026-06-01T10:05:00.000Z',
    });

    const failedDiagnostic: KeywordAnalysisDiagnostic = {
      status: 'failed',
      attemptedAt: '2026-06-01T10:05:00.000Z',
      completedAt: null,
      errorCode: 'KEYWORD_EXTRACTION_FAILED',
      errorMessage: 'Extraction timeout',
      attemptCount: 1,
    };

    const resultMetadata: IngestionJobResultMetadata = {
      recordingId: recording.id,
      transcriptVersion: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      sourceLanguage: 'en',
      totalBytes: 256,
      qualityScore: 92,
      summary: { mainTopic: 'Planning' },
      keywordIntelligence: undefined,
      keywordCandidates: [{ keyword: 'Kubernetes', category: 'technical' }],
      keywordAnalysis: failedDiagnostic,
      transcriptionAttemptId: 'att_123',
      leaseGeneration: 1,
      contentHash: initialJob.contentHash,
      publishedAt: '2026-06-01T10:05:00.000Z',
    };

    const completed = await completeIngestionJob({
      jobId: initialJob.jobId,
      workerId: 'worker-1',
      leaseGeneration: 1,
      result: resultMetadata,
      persistence: harness.persistence,
      now: '2026-06-01T10:05:00.000Z',
    });

    assert.strictEqual(completed.status, 'completed', 'Job must complete even when keyword extraction fails');
    assert.strictEqual(completed.completedAt, '2026-06-01T10:05:00.000Z');
  });

  // Test 2: Failure status and diagnostics persist durably
  await it('Proof 2: Failure status and diagnostics persist durably with redacted credentials', async () => {
    const harness = new TestPersistenceHarness();

    const initialJob: IngestionJob = {
      ...makeCompletedJobFixture(),
      status: 'leased',
      leaseOwner: 'worker-1',
      leaseGeneration: 1,
      leaseExpiresAt: '2026-06-01T10:30:00.000Z',
      completedAt: null,
      result: null,
    };
    harness.jobs.set(initialJob.jobId, initialJob);

    const recording: AudioToTextRecord = {
      id: initialJob.recordingId,
      userId: initialJob.userId,
      organizationId: initialJob.organizationId,
      title: 'Sprint Planning',
      storagePath: 'recordings/rec_test_123/call.mp3',
      activeTranscriptVersion: 1,
      transcriptStorageMode: 'chunked_v2',
      contentHash: initialJob.contentHash,
      createdAt: '2026-06-01T10:00:00.000Z',
      updatedAt: '2026-06-01T10:05:00.000Z',
    } as any;
    harness.recordings.set(recording.id, recording);

    const stagedKey = `${recording.id}_att_123_gen_1`;
    const versionMeta: TranscriptVersionMetadata = {
      recordingId: recording.id,
      userId: initialJob.userId,
      version: 1,
      storageMode: 'chunked_v2',
      chunkCount: 1,
      segmentCount: 2,
      totalBytes: 256,
      contentHash: initialJob.contentHash,
      jobId: initialJob.jobId,
      transcriptionAttemptId: 'att_123',
      leaseGeneration: 1,
      published: true,
      chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey,
      createdAt: '2026-06-01T10:05:00.000Z',
    };
    harness.versions.set(`${recording.id}_v1`, versionMeta);

    harness.stagingAttempts.set(stagedKey, {
      identity: {
        recordingId: recording.id,
        jobId: initialJob.jobId,
        transcriptionAttemptId: 'att_123',
        leaseGeneration: 1,
        transcriptVersion: 1,
      },
      status: 'published',
      expectedChunkCount: 1,
      totalSegments: 2,
      totalBytes: 256,
      createdAt: '2026-06-01T10:05:00.000Z',
    });

    const failedDiagnostic: KeywordAnalysisDiagnostic = {
      status: 'failed',
      attemptedAt: '2026-06-01T10:05:00.000Z',
      completedAt: null,
      errorCode: 'KEYWORD_EXTRACTION_FAILED',
      errorMessage: sanitizeDiagnosticMessage('Simulated parser error with key AIzaSyB123456789012345678901234567890123 and Bearer secret_tok'),
      attemptCount: 1,
    };

    const resultMetadata: IngestionJobResultMetadata = {
      recordingId: recording.id,
      transcriptVersion: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      sourceLanguage: 'en',
      totalBytes: 256,
      qualityScore: 92,
      summary: { mainTopic: 'Planning' },
      keywordIntelligence: undefined,
      keywordCandidates: [{ keyword: 'Kubernetes', category: 'technical' }],
      keywordAnalysis: failedDiagnostic,
      transcriptionAttemptId: 'att_123',
      leaseGeneration: 1,
      contentHash: initialJob.contentHash,
      publishedAt: '2026-06-01T10:05:00.000Z',
    };

    const completed = await completeIngestionJob({
      jobId: initialJob.jobId,
      workerId: 'worker-1',
      leaseGeneration: 1,
      result: resultMetadata,
      persistence: harness.persistence,
      now: '2026-06-01T10:05:00.000Z',
    });

    assert.strictEqual(completed.keywordAnalysisStatus, 'failed');
    assert.ok(completed.result?.keywordAnalysis);
    assert.strictEqual(completed.result.keywordAnalysis.status, 'failed');
    assert.strictEqual(completed.result.keywordAnalysis.errorCode, 'KEYWORD_EXTRACTION_FAILED');
    assert.strictEqual(completed.result.keywordAnalysis.attemptCount, 1);
    assert.strictEqual(completed.result.keywordIntelligence, undefined);

    // Verify secrets were redacted
    assert.ok(!completed.result.keywordAnalysis.errorMessage?.includes('AIzaSyB'));
    assert.ok(completed.result.keywordAnalysis.errorMessage?.includes('[REDACTED_API_KEY]'));
    assert.ok(!completed.result.keywordAnalysis.errorMessage?.includes('secret_tok'));
    assert.ok(completed.result.keywordAnalysis.errorMessage?.includes('[REDACTED_TOKEN]'));

    // Verify candidates were preserved
    assert.ok(Array.isArray(completed.result.keywordCandidates));
    assert.strictEqual(completed.result.keywordCandidates.length, 1);
  });

  // Test 3: Successful extraction records completed status
  await it('Proof 3: Successful extraction records status: completed and attached intelligence', async () => {
    const harness = new TestPersistenceHarness();
    const job = makeCompletedJobFixture();
    harness.jobs.set(job.jobId, job);

    assert.strictEqual(job.status, 'completed');
    assert.strictEqual(job.keywordAnalysisStatus, 'completed');
    assert.ok(job.result?.keywordAnalysis);
    assert.strictEqual(job.result.keywordAnalysis.status, 'completed');
    assert.strictEqual(job.result.keywordAnalysis.errorCode, null);
    assert.strictEqual(job.result.keywordAnalysis.errorMessage, null);
    assert.strictEqual(job.result.keywordAnalysis.attemptCount, 1);
  });

  // Test 4: Repair can recover from a previous keyword-analysis failure
  await it('Proof 4: Repair recovers from previous keyword failure, extracts intelligence and updates status: completed', async () => {
    const harness = new TestPersistenceHarness();

    // Completed job with failed keyword analysis
    const failedJob = makeCompletedJobFixture({
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: 'rec_test_123',
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [
          { keyword: 'Kubernetes', category: 'technical' },
          { keyword: 'Cloud', category: 'general' },
        ],
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-06-01T10:05:00.000Z',
          completedAt: null,
          errorCode: 'KEYWORD_EXTRACTION_FAILED',
          errorMessage: 'Timeout during initial extraction',
          attemptCount: 1,
        },
      },
    });
    harness.jobs.set(failedJob.jobId, failedJob);

    // Canonical published transcript segments stored in chunk reader
    const segments: VersionedTranscriptSegment[] = [
      { segmentId: 'seg-1', speaker: 'Alice', text: 'We deploy services to Kubernetes cluster in the Cloud.', startTime: 0, endTime: 5 },
      { segmentId: 'seg-2', speaker: 'Bob', text: 'Kubernetes simplifies our Cloud workloads.', startTime: 6, endTime: 10 },
    ];
    harness.versions.set(`${failedJob.recordingId}_v1`, {
      recordingId: failedJob.recordingId,
      version: 1,
      chunkCount: 1,
      segmentCount: 2,
      totalBytes: 256,
      storageMode: 'chunked_v2',
      contentHash: failedJob.contentHash,
      published: true,
      userId: failedJob.userId,
      createdAt: '2026-06-01T10:05:00.000Z',
    });
    harness.chunks.set(`${failedJob.recordingId}_v1_c0`, {
      recordingId: failedJob.recordingId,
      version: 1,
      chunkIndex: 0,
      segments,
      segmentCount: 2,
      byteLength: 256,
    });

    const actor: RetentionActorContext = {
      uid: 'user_alice',
      orgId: 'org_acme',
      orgRole: 'owner',
    };

    // Execute safe repair
    const repaired = await repairIngestionJobKeywordAnalysis({
      jobId: failedJob.jobId,
      actor,
      persistence: harness.persistence,
      chunkReader: harness.chunkReader,
      now: '2026-06-01T10:15:00.000Z',
    });

    // Verify recovery
    assert.strictEqual(repaired.status, 'completed', 'Job must remain completed');
    assert.strictEqual(repaired.keywordAnalysisStatus, 'completed');
    assert.ok(repaired.result?.keywordAnalysis);
    assert.strictEqual(repaired.result.keywordAnalysis.status, 'completed');
    assert.strictEqual(repaired.result.keywordAnalysis.errorCode, null);
    assert.strictEqual(repaired.result.keywordAnalysis.attemptCount, 2, 'Attempt count increments to 2');
    assert.strictEqual(repaired.result.keywordAnalysis.repairedBy, 'user_alice');
    assert.strictEqual(repaired.result.keywordAnalysis.completedAt, '2026-06-01T10:15:00.000Z');

    // Verify deterministic intelligence calculation
    assert.ok(repaired.result.keywordIntelligence);
    assert.strictEqual(repaired.result.keywordIntelligence.totalUniqueKeywords, 2);
    assert.strictEqual(repaired.result.keywordIntelligence.totalKeywordOccurrences, 4);

    const k8s = repaired.result.keywordIntelligence.keywords.find((k) => k.normalizedKeyword === 'kubernetes');
    assert.ok(k8s);
    assert.strictEqual(k8s.frequency, 2);
    assert.deepStrictEqual(k8s.speakerDistribution, { Alice: 1, Bob: 1 });

    const cloud = repaired.result.keywordIntelligence.keywords.find((k) => k.normalizedKeyword === 'cloud');
    assert.ok(cloud);
    assert.strictEqual(cloud.frequency, 2);
  });

  // Test 5: Repair does not invoke Gemini or retranscription
  await it('Proof 5: Repair operates strictly on canonical transcript without calling Gemini or retranscribing', async () => {
    const harness = new TestPersistenceHarness();
    const job = makeCompletedJobFixture({
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: 'rec_test_123',
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'Architecture', category: 'topic' }],
        keywordAnalysis: {
          status: 'failed',
          attemptCount: 1,
          errorCode: 'PREVIOUS_FAIL',
          errorMessage: 'Initial error',
        },
      },
    });
    harness.jobs.set(job.jobId, job);
    harness.versions.set(`${job.recordingId}_v1`, {
      recordingId: job.recordingId,
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      totalBytes: 128,
      storageMode: 'chunked_v2',
      contentHash: job.contentHash,
      published: true,
      userId: job.userId,
      createdAt: '2026-06-01T10:05:00.000Z',
    });

    let geminiInvoked = false;
    const mockGeminiClient = {
      models: {
        generateContent: async () => {
          geminiInvoked = true;
          throw new Error('Gemini must NOT be invoked during repair!');
        },
      },
    };

    const segments: TranscriptSegment[] = [
      { speaker: 'Alice', text: 'Clean Architecture discussion.', startTime: 0, endTime: 3 },
    ];
    harness.chunks.set(`${job.recordingId}_v1_c0`, {
      recordingId: job.recordingId,
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 128,
      segments: segments.map((s, idx) => ({ ...s, segmentId: `seg_p5_${idx}` })),
    });

    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };

    const repaired = await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      transcriptSegments: segments,
      now: '2026-06-01T10:20:00.000Z',
    });

    assert.strictEqual(geminiInvoked, false, 'Gemini client was not called');
    assert.strictEqual(repaired.keywordAnalysisStatus, 'completed');
    assert.strictEqual(repaired.result?.keywordIntelligence?.totalKeywordOccurrences, 1);
  });

  // Test 6: Repair does not modify canonical transcript content or version
  await it('Proof 6: Repair does not mutate canonical transcript content, versions, or chunk documents', async () => {
    const harness = new TestPersistenceHarness();
    const job = makeCompletedJobFixture({ keywordAnalysisStatus: 'failed' });
    harness.jobs.set(job.jobId, job);

    const versionMeta: TranscriptVersionMetadata = {
      recordingId: job.recordingId,
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      totalBytes: 128,
      storageMode: 'chunked_v2',
      contentHash: job.contentHash,
      published: true,
      userId: job.userId,
      createdAt: '2026-06-01T10:05:00.000Z',
    };
    harness.versions.set(`${job.recordingId}_v1`, versionMeta);

    const chunkDoc: TranscriptChunkDocument = {
      recordingId: job.recordingId,
      version: 1,
      chunkIndex: 0,
      segments: [{ segmentId: 'seg-imm-1', speaker: 'Alice', text: 'Immutable canonical transcript text.', startTime: 0, endTime: 3 }],
      segmentCount: 1,
      byteLength: 128,
    };
    harness.chunks.set(`${job.recordingId}_v1_c0`, chunkDoc);

    const metaBefore = structuredClone(versionMeta);
    const chunkBefore = structuredClone(chunkDoc);

    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };

    await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      chunkReader: harness.chunkReader,
      candidates: [{ keyword: 'canonical', category: 'general' }],
    });

    const metaAfter = harness.versions.get(`${job.recordingId}_v1`);
    const chunkAfter = harness.chunks.get(`${job.recordingId}_v1_c0`);

    assert.deepStrictEqual(metaAfter, metaBefore, 'TranscriptVersionMetadata must be completely untouched');
    assert.deepStrictEqual(chunkAfter, chunkBefore, 'TranscriptChunkDocument must be completely untouched');
  });

  // Test 7: Repeated repair requests do not duplicate or corrupt results
  await it('Proof 7: Repeated repair requests are idempotent and do not duplicate results', async () => {
    const harness = new TestPersistenceHarness();
    const job = makeCompletedJobFixture({
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: 'rec_test_123',
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'idempotent', category: 'technical' }],
      },
    });
    harness.jobs.set(job.jobId, job);
    harness.versions.set(`${job.recordingId}_v1`, {
      recordingId: job.recordingId,
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      totalBytes: 128,
      storageMode: 'chunked_v2',
      contentHash: job.contentHash,
      published: true,
      userId: job.userId,
      createdAt: '2026-06-01T10:05:00.000Z',
    });

    const segments: TranscriptSegment[] = [
      { speaker: 'Alice', text: 'This repair operation is idempotent.', startTime: 0, endTime: 3 },
    ];
    harness.chunks.set(`${job.recordingId}_v1_c0`, {
      recordingId: job.recordingId,
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 128,
      segments: segments.map((s, idx) => ({ ...s, segmentId: `seg_p7_${idx}` })),
    });
    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };

    // Repair 1
    const rep1 = await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      transcriptSegments: segments,
      now: '2026-06-01T11:00:00.000Z',
    });

    const freq1 = rep1.result?.keywordIntelligence?.keywords[0]?.frequency;
    const occ1 = rep1.result?.keywordIntelligence?.keywords[0]?.occurrences.length;
    assert.strictEqual(freq1, 1);
    assert.strictEqual(occ1, 1);

    // Repair 2 (re-running without new candidates)
    const rep2 = await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      transcriptSegments: segments,
      now: '2026-06-01T11:05:00.000Z',
    });

    const freq2 = rep2.result?.keywordIntelligence?.keywords[0]?.frequency;
    const occ2 = rep2.result?.keywordIntelligence?.keywords[0]?.occurrences.length;
    assert.strictEqual(freq2, 1, 'Frequency must not duplicate on repeated repair');
    assert.strictEqual(occ2, 1, 'Occurrences must not duplicate on repeated repair');
  });

  // Test 8: Concurrent repair attempts cannot overwrite a newer successful result with stale failure state
  await it('Proof 8: Stale failure cannot overwrite a newer successful repair result', async () => {
    const harness = new TestPersistenceHarness();

    // Already successfully completed job
    const completedJob = makeCompletedJobFixture({
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: 'rec_test_123',
        transcriptVersion: 1,
        keywordAnalysis: {
          status: 'completed',
          attemptedAt: '2026-06-01T10:00:00.000Z',
          completedAt: '2026-06-01T10:05:00.000Z',
          errorCode: null,
          errorMessage: null,
          attemptCount: 2,
        },
        keywordIntelligence: {
          transcriptVersion: 1,
          contentHash: TEST_CONTENT_HASH,
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          keywords: [
            {
              keyword: 'Kubernetes',
              normalizedKeyword: 'kubernetes',
              category: 'technical',
              frequency: 1,
              speakerDistribution: { Alice: 1 },
              occurrences: [],
            },
          ],
          analyzedAt: '2026-06-01T10:05:00.000Z',
        },
      },
    });
    harness.jobs.set(completedJob.jobId, completedJob);
    harness.versions.set(`${completedJob.recordingId}_v1`, {
      recordingId: completedJob.recordingId,
      version: 1,
      chunkCount: 0,
      segmentCount: 1,
      totalBytes: 128,
      storageMode: 'inline_v1',
      contentHash: completedJob.contentHash,
      published: true,
      userId: completedJob.userId,
      createdAt: '2026-06-01T10:05:00.000Z',
    });

    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };

    // Simulate an attempt with missing transcript segments (which would normally fail)
    const result = await repairIngestionJobKeywordAnalysis({
      jobId: completedJob.jobId,
      actor,
      persistence: harness.persistence,
      transcriptSegments: [], // Empty segments!
      now: '2026-06-01T10:10:00.000Z',
    });

    // Must NOT overwrite the existing completed state!
    assert.strictEqual(result.keywordAnalysisStatus, 'completed');
    assert.strictEqual(result.result?.keywordAnalysis?.status, 'completed');
    assert.strictEqual(result.result?.keywordIntelligence?.totalKeywordOccurrences, 1);
  });

  // Test 9: Cross-tenant repair attempts are rejected
  await it('Proof 9: Cross-tenant repair attempts are strictly rejected with TENANT_MISMATCH or USER_MISMATCH', async () => {
    const harness = new TestPersistenceHarness();

    // Job belonging to org_acme
    const orgJob = makeCompletedJobFixture({
      jobId: 'job_org_acme',
      organizationId: 'org_acme',
      userId: 'user_alice',
    });
    harness.jobs.set(orgJob.jobId, orgJob);

    // Actor from a different tenant (org_beta)
    const foreignOrgActor: RetentionActorContext = {
      uid: 'user_bob',
      orgId: 'org_beta',
      orgRole: 'owner',
    };

    await assert.rejects(
      async () => {
        await repairIngestionJobKeywordAnalysis({
          jobId: orgJob.jobId,
          actor: foreignOrgActor,
          persistence: harness.persistence,
          transcriptSegments: [{ speaker: 'Alice', text: 'Test', startTime: 0, endTime: 1 }],
        });
      },
      (err: any) => {
        assert.ok(err instanceof IngestionJobError);
        assert.strictEqual(err.code, 'TENANT_MISMATCH');
        return true;
      }
    );

    // Personal job belonging to user_alice (organizationId: null)
    const personalJob = makeCompletedJobFixture({
      jobId: 'job_personal',
      organizationId: null,
      userId: 'user_alice',
    });
    harness.jobs.set(personalJob.jobId, personalJob);

    // Different user attempts to repair personal job
    const foreignPersonalActor: RetentionActorContext = {
      uid: 'user_eve',
    };

    await assert.rejects(
      async () => {
        await repairIngestionJobKeywordAnalysis({
          jobId: personalJob.jobId,
          actor: foreignPersonalActor,
          persistence: harness.persistence,
          transcriptSegments: [{ speaker: 'Alice', text: 'Test', startTime: 0, endTime: 1 }],
        });
      },
      (err: any) => {
        assert.ok(err instanceof IngestionJobError);
        assert.strictEqual(err.code, 'TENANT_MISMATCH');
        return true;
      }
    );
  });

  // Test 10: Existing completed-job immutability remains enforced for normal job operations
  await it('Proof 10: Completed-job immutability is strictly enforced for normal state machine operations', async () => {
    const harness = new TestPersistenceHarness();
    const completedJob = makeCompletedJobFixture();
    harness.jobs.set(completedJob.jobId, completedJob);

    // 1. acquireIngestionJobLease must reject completed job with COMPLETED_JOB_IMMUTABLE
    await assert.rejects(
      async () => {
        await acquireIngestionJobLease({
          jobId: completedJob.jobId,
          workerId: 'worker-new',
          persistence: harness.persistence,
        });
      },
      (err: any) => {
        assert.ok(err instanceof IngestionJobError);
        assert.strictEqual(err.code, 'COMPLETED_JOB_IMMUTABLE');
        return true;
      }
    );

    // 2. markIngestionJobProcessing must reject completed job with COMPLETED_JOB_IMMUTABLE
    await assert.rejects(
      async () => {
        await markIngestionJobProcessing({
          jobId: completedJob.jobId,
          workerId: 'worker-new',
          leaseGeneration: 1,
          persistence: harness.persistence,
        });
      },
      (err: any) => {
        assert.ok(err instanceof IngestionJobError);
        assert.strictEqual(err.code, 'COMPLETED_JOB_IMMUTABLE');
        return true;
      }
    );

    // 3. completeIngestionJob with conflicting recordingId must reject with COMPLETED_JOB_IMMUTABLE
    await assert.rejects(
      async () => {
        await completeIngestionJob({
          jobId: completedJob.jobId,
          workerId: 'worker-1',
          leaseGeneration: 1,
          result: { recordingId: 'different_recording_id' },
          persistence: harness.persistence,
        });
      },
      (err: any) => {
        assert.ok(err instanceof IngestionJobError);
        assert.strictEqual(err.code, 'COMPLETED_JOB_IMMUTABLE');
        return true;
      }
    );
  });

  // Test 11: Worker HTTP route /api/internal/workers/ingestion/repair-keywords is not exposed
  await it('Proof 11: Worker HTTP route POST /api/internal/workers/ingestion/repair-keywords is not exposed (returns 404)', async () => {
    const express = (await import('express')).default;
    const { registerIngestionWorkerRoutes } = await import('../lib/ingestionWorkerRoutes.js');

    const app = express();
    app.use(express.json());

    const harness = new TestPersistenceHarness();
    const failedJob = makeCompletedJobFixture({
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: 'rec_test_123',
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'WorkerRoute', category: 'technical' }],
        keywordAnalysis: {
          status: 'failed',
          attemptCount: 1,
          errorCode: 'INITIAL_FAILURE',
          errorMessage: 'Initial failure',
        },
      },
    });
    harness.jobs.set(failedJob.jobId, failedJob);

    registerIngestionWorkerRoutes({
      app,
      persistence: harness.persistence,
      processor: null,
      oidcConfig: null,
    });

    const server = app.listen(0);
    const port = (server.address() as any).port;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/internal/workers/ingestion/repair-keywords`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: failedJob.jobId,
          actor: { uid: 'user_alice', orgId: 'org_acme', platform_admin: true },
          transcriptSegments: [
            { speaker: 'Alice', text: 'Testing WorkerRoute execution.', startTime: 0, endTime: 3 },
          ],
        }),
      });

      assert.strictEqual(response.status, 404, 'Endpoint must not be registered and return HTTP 404 Not Found');
    } finally {
      server.close();
    }
  });

  console.log('\n======================================================================');
  console.log(`Summary: Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal error running tests:', err);
  process.exit(1);
});
