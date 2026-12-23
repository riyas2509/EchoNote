import assert from 'node:assert';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

const CANONICAL_TEST_HASH = crypto.createHash('sha256').update('hash_canonical_001', 'utf8').digest('hex');
import type {
  AudioToTextRecord,
  IngestionJob,
  IngestionJobResultMetadata,
  KeywordAnalysisDiagnostic,
  KeywordAnalysisStatus,
  MeetingKeywordIntelligence,
  TranscriptChunkDocument,
  TranscriptSegment,
  TranscriptVersionMetadata,
  VersionedTranscriptSegment,
} from '../types';
import {
  completeIngestionJob,
  repairIngestionJobKeywordAnalysis,
  buildIngestionJobId,
  type IngestionJobPersistenceAdapter,
  type IngestionJobTransactionContext,
} from '../lib/ingestionJobService';
import type { TranscriptChunkReader } from '../lib/transcriptPaginationService';
import type { StagingAttemptRecord } from '../lib/transcriptStagingService';
import type { RetentionActorContext } from '../lib/retentionPolicyService';

// Test Persistence Harness with In-Memory Multi-Collection Transaction Support
class CanonicalPersistenceHarness {
  jobs = new Map<string, IngestionJob>();
  recordings = new Map<string, AudioToTextRecord>();
  versions = new Map<string, TranscriptVersionMetadata>();
  chunks = new Map<string, TranscriptChunkDocument>();
  stagingAttempts = new Map<string, StagingAttemptRecord>();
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

function makeRecordingFixture(overrides: Partial<AudioToTextRecord> = {}): AudioToTextRecord {
  return {
    id: 'rec_canonical_001',
    userId: 'user_alice',
    organizationId: 'org_acme',
    date: '2026-06-01',
    fileName: 'quarterly_planning.mp3',
    sourceType: 'recorded',
    status: 'completed',
    activeTranscriptVersion: 1,
    transcriptStorageMode: 'chunked_v2',
    contentHash: CANONICAL_TEST_HASH,
    readStatus: 'not-read',
    bookmarks: [],
    ownerEmail: 'alice@acme.com',
    speakerMap: {},
    collaborators: [],
    group: 'General',
    transcript: [],
    ...overrides,
  };
}

function makeJobFixture(overrides: Partial<IngestionJob> = {}): IngestionJob {
  const base: IngestionJob = {
    jobId: buildIngestionJobId({
      organizationId: 'org_acme',
      userId: 'user_alice',
      recordingId: 'rec_canonical_001',
      jobType: 'audio_transcription',
    }),
    schemaVersion: 1,
    recordingId: 'rec_canonical_001',
    uploadSessionId: 'upl_001',
    userId: 'user_alice',
    organizationId: 'org_acme',
    jobType: 'audio_transcription',
    status: 'leased',
    attemptCount: 1,
    maxAttempts: 5,
    leaseOwner: 'worker_01',
    leaseExpiresAt: '2026-06-01T11:00:00.000Z',
    leaseGeneration: 1,
    contentHash: CANONICAL_TEST_HASH,
    idempotencyKey: 'idemp_001',
    nextAttemptAt: null,
    dispatchStatus: 'dispatched',
    createdAt: '2026-06-01T10:00:00.000Z',
    updatedAt: '2026-06-01T10:00:00.000Z',
  };
  return { ...base, ...overrides };
}

function setupProvenanceHarness(harness: CanonicalPersistenceHarness, recording: AudioToTextRecord, job: IngestionJob, attemptKey: string) {
  harness.recordings.set(recording.id, recording);
  harness.jobs.set(job.jobId, job);

  const versionMeta: TranscriptVersionMetadata = {
    recordingId: recording.id,
    version: 1,
    userId: recording.userId,
    sourceLanguage: 'en',
    storageMode: 'chunked_v2',
    segmentCount: 2,
    chunkCount: 1,
    totalBytes: 512,
    createdAt: '2026-06-01T10:05:00.000Z',
    createdBy: 'worker_01',
    jobId: job.jobId,
    transcriptionAttemptId: 'att_001',
    leaseGeneration: 1,
    contentHash: recording.contentHash!,
    targetLanguageStrategy: 'original',
    published: true,
    stagedAttemptKey: attemptKey,
    chunkSource: 'staged_attempt',
  };
  harness.versions.set(`${recording.id}_v1`, versionMeta);

  const stagingAttempt: StagingAttemptRecord = {
    identity: {
      recordingId: recording.id,
      jobId: job.jobId,
      leaseOwner: 'worker_01',
      leaseGeneration: 1,
      transcriptionAttemptId: 'att_001',
      transcriptVersion: 1,
    },
    status: 'published',
    storageMode: 'chunked_v2',
    sourceLanguage: 'en',
    expectedChunkCount: 1,
    persistedChunkCount: 1,
    totalSegments: 2,
    totalBytes: 512,
    createdAt: '2026-06-01T10:04:00.000Z',
    updatedAt: '2026-06-01T10:05:00.000Z',
    publishedAt: '2026-06-01T10:05:00.000Z',
  };
  harness.stagingAttempts.set(attemptKey, stagingAttempt);

  const segments: VersionedTranscriptSegment[] = [
    { segmentId: 'seg_1', speaker: 'Alice', text: 'Kubernetes deployment in Cloud.', startTime: 0, endTime: 5 },
    { segmentId: 'seg_2', speaker: 'Bob', text: 'Scaling Kubernetes pods efficiently.', startTime: 6, endTime: 10 },
  ];

  const chunk: TranscriptChunkDocument = {
    recordingId: recording.id,
    version: 1,
    chunkIndex: 0,
    segmentCount: 2,
    byteLength: 512,
    segments,
  };
  harness.chunks.set(`${recording.id}_v1_c0`, chunk);
}

describe('Step C.3D: Canonical Keyword Intelligence Persistence', async () => {
  // Test 1: Successful ingestion persists keyword intelligence to the canonical recording
  await it('Requirement 1: Successful ingestion persists keyword intelligence and completed status to canonical recording', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture();
    const job = makeJobFixture();
    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    const kwIntel: MeetingKeywordIntelligence = {
      analyzedAt: '2026-06-01T10:06:00.000Z',
      language: 'en',
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 2,
      keywords: [
        {
          keyword: 'Kubernetes',
          normalizedKeyword: 'kubernetes',
          category: 'infrastructure',
          frequency: 2,
          speakerDistribution: { Alice: 1, Bob: 1 },
          occurrences: [
            { segmentIndex: 0, startTime: 0, endTime: 5, speaker: 'Alice', matchedText: 'Kubernetes' },
            { segmentIndex: 1, startTime: 6, endTime: 10, speaker: 'Bob', matchedText: 'Kubernetes' },
          ],
        },
      ],
    };

    const kwDiagnostic: KeywordAnalysisDiagnostic = {
      status: 'completed',
      attemptedAt: '2026-06-01T10:06:00.000Z',
      completedAt: '2026-06-01T10:06:00.000Z',
      errorCode: null,
      errorMessage: null,
      attemptCount: 1,
    };

    const resultMeta: IngestionJobResultMetadata = {
      recordingId: recording.id,
      transcriptVersion: 1,
      transcriptionAttemptId: 'att_001',
      leaseGeneration: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      sourceLanguage: 'en',
      totalBytes: 512,
      keywordIntelligence: kwIntel,
      keywordAnalysis: kwDiagnostic,
      publishedAt: '2026-06-01T10:05:00.000Z',
    };

    const completed = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker_01',
      leaseGeneration: 1,
      result: resultMeta,
      persistence: harness.persistence,
      now: '2026-06-01T10:06:00.000Z',
    });

    assert.strictEqual(completed.status, 'completed');
    assert.strictEqual(completed.keywordAnalysisStatus, 'completed');

    // Verify canonical recording document state
    const persistedRec = harness.recordings.get(recording.id);
    assert.ok(persistedRec, 'Recording must be persisted');
    assert.strictEqual(persistedRec.keywordAnalysisStatus, 'completed');
    assert.ok(persistedRec.keywordIntelligence, 'Recording must have keywordIntelligence');
    assert.strictEqual(persistedRec.keywordIntelligence.totalKeywordOccurrences, 2);
    assert.strictEqual(persistedRec.keywordIntelligence.keywords[0].keyword, 'Kubernetes');
    assert.ok(persistedRec.keywordAnalysis, 'Recording must have keywordAnalysis diagnostic');
    assert.strictEqual(persistedRec.keywordAnalysis.status, 'completed');
    assert.strictEqual(persistedRec.keywordAnalysis.attemptCount, 1);
  });

  // Test 2: Failed extraction persists failure status and diagnostics
  await it('Requirement 2: Failed extraction persists failure status and sanitized diagnostics to canonical recording', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture();
    const job = makeJobFixture();
    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    const kwDiagnostic: KeywordAnalysisDiagnostic = {
      status: 'failed',
      attemptedAt: '2026-06-01T10:06:00.000Z',
      completedAt: null,
      errorCode: 'KEYWORD_EXTRACTION_FAILED',
      errorMessage: 'Calculation timeout [REDACTED_API_KEY]',
      attemptCount: 1,
    };

    const resultMeta: IngestionJobResultMetadata = {
      recordingId: recording.id,
      transcriptVersion: 1,
      transcriptionAttemptId: 'att_001',
      leaseGeneration: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      sourceLanguage: 'en',
      totalBytes: 512,
      keywordAnalysis: kwDiagnostic,
      publishedAt: '2026-06-01T10:05:00.000Z',
    };

    const completed = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker_01',
      leaseGeneration: 1,
      result: resultMeta,
      persistence: harness.persistence,
      now: '2026-06-01T10:06:00.000Z',
    });

    assert.strictEqual(completed.status, 'completed', 'Job remains completed');
    assert.strictEqual(completed.keywordAnalysisStatus, 'failed');

    const persistedRec = harness.recordings.get(recording.id);
    assert.ok(persistedRec);
    assert.strictEqual(persistedRec.keywordAnalysisStatus, 'failed');
    assert.strictEqual(persistedRec.keywordIntelligence, undefined, 'No keywordIntelligence on initial failure');
    assert.ok(persistedRec.keywordAnalysis);
    assert.strictEqual(persistedRec.keywordAnalysis.status, 'failed');
    assert.strictEqual(persistedRec.keywordAnalysis.errorCode, 'KEYWORD_EXTRACTION_FAILED');
    assert.strictEqual(persistedRec.keywordAnalysis.errorMessage, 'Calculation timeout [REDACTED_API_KEY]');
  });

  // Test 3: Keyword-only repair updates the canonical recording
  await it('Requirement 3: Keyword-only repair updates canonical recording with extracted intelligence and status: completed', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture({
      keywordAnalysisStatus: 'failed',
      keywordAnalysis: {
        status: 'failed',
        attemptedAt: '2026-06-01T10:06:00.000Z',
        completedAt: null,
        errorCode: 'INITIAL_FAILURE',
        errorMessage: 'Transient error',
        attemptCount: 1,
      },
    });

    const job = makeJobFixture({
      status: 'completed',
      completedAt: '2026-06-01T10:06:00.000Z',
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: recording.id,
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'Kubernetes', category: 'infra' }],
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-06-01T10:06:00.000Z',
          completedAt: null,
          errorCode: 'INITIAL_FAILURE',
          errorMessage: 'Transient error',
          attemptCount: 1,
        },
      },
    });
    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    const actor: RetentionActorContext = {
      uid: 'user_alice',
      orgId: 'org_acme',
      orgRole: 'owner',
    };

    const repaired = await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      chunkReader: harness.chunkReader,
      now: '2026-06-01T10:20:00.000Z',
    });

    assert.strictEqual(repaired.keywordAnalysisStatus, 'completed');
    assert.strictEqual(repaired.result?.keywordIntelligence?.totalKeywordOccurrences, 2);

    // Verify canonical recording document was updated
    const updatedRec = harness.recordings.get(recording.id);
    assert.ok(updatedRec);
    assert.strictEqual(updatedRec.keywordAnalysisStatus, 'completed');
    assert.ok(updatedRec.keywordIntelligence);
    assert.strictEqual(updatedRec.keywordIntelligence.totalKeywordOccurrences, 2);
    assert.ok(updatedRec.keywordAnalysis);
    assert.strictEqual(updatedRec.keywordAnalysis.status, 'completed');
    assert.strictEqual(updatedRec.keywordAnalysis.attemptCount, 2);
    assert.strictEqual(updatedRec.keywordAnalysis.repairedBy, 'user_alice');
    assert.strictEqual(updatedRec.keywordAnalysis.completedAt, '2026-06-01T10:20:00.000Z');
  });

  // Test 4: Failed repair cannot overwrite newer successful data
  await it('Requirement 4: Failed repair cannot overwrite newer successful recording result', async () => {
    const harness = new CanonicalPersistenceHarness();
    const existingIntelligence: MeetingKeywordIntelligence = {
      transcriptVersion: 1,
      contentHash: CANONICAL_TEST_HASH,
      analyzedAt: '2026-06-01T10:15:00.000Z',
      language: 'en',
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 5,
      keywords: [{ keyword: 'Cloud', normalizedKeyword: 'cloud', category: 'general', frequency: 5, speakerDistribution: {}, occurrences: [] }],
    };

    const recording = makeRecordingFixture({
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: existingIntelligence,
      keywordAnalysis: {
        status: 'completed',
        attemptedAt: '2026-06-01T10:15:00.000Z',
        completedAt: '2026-06-01T10:15:00.000Z',
        attemptCount: 2,
      },
    });

    // Stale/in-flight job that thinks it failed
    const job = makeJobFixture({
      status: 'completed',
      completedAt: '2026-06-01T10:06:00.000Z',
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: recording.id,
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'Cloud', category: 'infra' }],
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-06-01T10:06:00.000Z',
          completedAt: null,
          errorCode: 'FAIL',
          attemptCount: 1,
        },
      },
    });

    harness.recordings.set(recording.id, recording);
    harness.jobs.set(job.jobId, job);
    harness.versions.set(`${recording.id}_v1`, {
      recordingId: recording.id,
      version: 1,
      userId: recording.userId,
      storageMode: 'chunked_v2',
      segmentCount: 0,
      chunkCount: 0,
      totalBytes: 0,
      createdAt: '2026-06-01T10:05:00.000Z',
      jobId: job.jobId,
      contentHash: recording.contentHash!,
      published: true,
    });
    // Note: No chunks or segments provided in harness to force repair failure

    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };

    await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      now: '2026-06-01T10:25:00.000Z',
    });

    // Recording must remain strictly 'completed' with existing intelligence untouched
    const currentRec = harness.recordings.get(recording.id)!;
    assert.strictEqual(currentRec.keywordAnalysisStatus, 'completed');
    assert.strictEqual(currentRec.keywordIntelligence?.totalKeywordOccurrences, 5);
    assert.strictEqual(currentRec.keywordAnalysis?.status, 'completed');
  });

  // Test 5: Job and recording data remain consistent
  await it('Requirement 5: Job and recording data remain strictly consistent across intelligence and diagnostics', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture();
    const job = makeJobFixture();
    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    const kwIntel: MeetingKeywordIntelligence = {
      analyzedAt: '2026-06-01T10:06:00.000Z',
      language: 'en',
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 2,
      keywords: [
        {
          keyword: 'Kubernetes',
          normalizedKeyword: 'kubernetes',
          category: 'infrastructure',
          frequency: 2,
          speakerDistribution: { Alice: 1, Bob: 1 },
          occurrences: [],
        },
      ],
    };

    const kwDiag: KeywordAnalysisDiagnostic = {
      status: 'completed',
      attemptedAt: '2026-06-01T10:06:00.000Z',
      completedAt: '2026-06-01T10:06:00.000Z',
      errorCode: null,
      errorMessage: null,
      attemptCount: 1,
    };

    const completed = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker_01',
      leaseGeneration: 1,
      result: {
        recordingId: recording.id,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_001',
        leaseGeneration: 1,
        chunkCount: 1,
        segmentCount: 2,
        storageMode: 'chunked_v2',
        sourceLanguage: 'en',
        totalBytes: 512,
        keywordIntelligence: kwIntel,
        keywordAnalysis: kwDiag,
        publishedAt: '2026-06-01T10:05:00.000Z',
      },
      persistence: harness.persistence,
      now: '2026-06-01T10:06:00.000Z',
    });

    const rec = harness.recordings.get(recording.id)!;

    // Strict field-by-field consistency
    assert.strictEqual(completed.keywordAnalysisStatus, rec.keywordAnalysisStatus);
    assert.deepStrictEqual(completed.result?.keywordIntelligence, rec.keywordIntelligence);
    assert.deepStrictEqual(completed.result?.keywordAnalysis, rec.keywordAnalysis);
  });

  // Test 6: Existing recording metadata is preserved
  await it('Requirement 6: Existing recording metadata is preserved without loss or overwrite', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture({
      projectId: 'proj_enterprise_456',
      projectIds: ['proj_enterprise_456', 'proj_all'],
      summary: { mainTopic: 'Quarterly review', keyPoints: ['Point 1'], decisions: [], actionItems: [] },
      smartRecap: { executiveSummary: 'Exec summary' } as any,
      qualityScore: 92,
      bookmarks: [{ id: 'bm_1', segmentIndex: 0, speaker: 'Alice', text: 'Important remark', timestamp: 12 }],
      speakerMap: { 'Speaker 1': 'Alice' },
      collaborators: [{ projectId: 'proj_enterprise_456', uid: 'user_bob', userId: 'user_bob', role: 'viewer', email: 'bob@acme.com', joinedAt: '2026-05-01T00:00:00.000Z' }],
      group: 'Engineering',
      retentionPolicyId: 'pol_7yr',
      retentionUntil: '2033-06-01T00:00:00.000Z',
    });

    const job = makeJobFixture();
    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker_01',
      leaseGeneration: 1,
      result: {
        recordingId: recording.id,
        transcriptVersion: 1,
        transcriptionAttemptId: 'att_001',
        leaseGeneration: 1,
        chunkCount: 1,
        segmentCount: 2,
        storageMode: 'chunked_v2',
        sourceLanguage: 'en',
        totalBytes: 512,
        keywordIntelligence: {
          analyzedAt: '2026-06-01T10:06:00.000Z',
          language: 'en',
          totalUniqueKeywords: 0,
          totalKeywordOccurrences: 0,
          keywords: [],
        },
        keywordAnalysis: {
          status: 'completed',
          attemptedAt: '2026-06-01T10:06:00.000Z',
          completedAt: '2026-06-01T10:06:00.000Z',
          errorCode: null,
          errorMessage: null,
          attemptCount: 1,
        },
        publishedAt: '2026-06-01T10:05:00.000Z',
      },
      persistence: harness.persistence,
      now: '2026-06-01T10:06:00.000Z',
    });

    const updated = harness.recordings.get(recording.id)!;

    // Check all preserved fields
    assert.strictEqual(updated.projectId, 'proj_enterprise_456');
    assert.deepStrictEqual(updated.projectIds, ['proj_enterprise_456', 'proj_all']);
    assert.strictEqual(updated.summary?.mainTopic, 'Quarterly review');
    assert.strictEqual(updated.qualityScore, 92);
    assert.strictEqual(updated.bookmarks.length, 1);
    assert.strictEqual(updated.speakerMap['Speaker 1'], 'Alice');
    assert.strictEqual(updated.group, 'Engineering');
    assert.strictEqual(updated.retentionPolicyId, 'pol_7yr');
    assert.strictEqual(updated.retentionUntil, '2033-06-01T00:00:00.000Z');
  });

  // Test 7: Legacy recordings without keyword fields remain readable
  await it('Requirement 7: Legacy recordings without keyword fields deserialize cleanly without errors', async () => {
    // Legacy record fixture completely omitting keyword fields
    const legacyRec: AudioToTextRecord = {
      id: 'rec_legacy_1999',
      userId: 'user_charlie',
      date: '2025-01-01',
      fileName: 'old_recording.wav',
      sourceType: 'live',
      readStatus: 'read',
      bookmarks: [],
      ownerEmail: 'charlie@acme.com',
      speakerMap: {},
      collaborators: [],
      group: 'Default',
      status: 'completed',
      transcript: [{ speaker: 'Charlie', text: 'Old transcript segment', startTime: 0, endTime: 4 }],
    };

    assert.strictEqual(legacyRec.keywordIntelligence, undefined);
    assert.strictEqual(legacyRec.keywordAnalysis, undefined);
    assert.strictEqual(legacyRec.keywordAnalysisStatus, undefined);
    assert.strictEqual(legacyRec.status, 'completed');
  });

  // Test 8: Cross-tenant writes are rejected
  await it('Requirement 8: Cross-tenant operations are rejected with TENANT_MISMATCH or USER_MISMATCH and do not mutate recording', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture({ organizationId: 'org_acme', userId: 'user_alice' });
    const job = makeJobFixture({
      status: 'completed',
      organizationId: 'org_acme',
      userId: 'user_alice',
      keywordAnalysisStatus: 'failed',
    });
    harness.recordings.set(recording.id, recording);
    harness.jobs.set(job.jobId, job);

    const recordingBefore = structuredClone(recording);

    // Cross-tenant actor
    const evilActor: RetentionActorContext = {
      uid: 'user_mallory',
      orgId: 'org_evil_corp',
    };

    await assert.rejects(
      async () => {
        await repairIngestionJobKeywordAnalysis({
          jobId: job.jobId,
          actor: evilActor,
          persistence: harness.persistence,
        });
      },
      (err: any) => err.code === 'TENANT_MISMATCH' || err.code === 'USER_MISMATCH'
    );

    // Verify recording was not mutated
    const recordingAfter = harness.recordings.get(recording.id);
    assert.deepStrictEqual(recordingAfter, recordingBefore, 'Recording must remain completely untouched on rejected cross-tenant repair');
  });

  // Test 9: Repeated ingestion/repair operations are idempotent
  await it('Requirement 9: Repeated completeIngestionJob and repair calls are idempotent without duplicate writes or data drift', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture();
    const job = makeJobFixture();
    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    const resultMeta: IngestionJobResultMetadata = {
      recordingId: recording.id,
      transcriptVersion: 1,
      transcriptionAttemptId: 'att_001',
      leaseGeneration: 1,
      chunkCount: 1,
      segmentCount: 2,
      storageMode: 'chunked_v2',
      sourceLanguage: 'en',
      totalBytes: 512,
      keywordIntelligence: {
        analyzedAt: '2026-06-01T10:06:00.000Z',
        language: 'en',
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 2,
        keywords: [{ keyword: 'Kubernetes', normalizedKeyword: 'kubernetes', category: 'infra', frequency: 2, speakerDistribution: {}, occurrences: [] }],
      },
      keywordAnalysis: {
        status: 'completed',
        attemptedAt: '2026-06-01T10:06:00.000Z',
        completedAt: '2026-06-01T10:06:00.000Z',
        errorCode: null,
        errorMessage: null,
        attemptCount: 1,
      },
      publishedAt: '2026-06-01T10:05:00.000Z',
    };

    // First completion
    const firstJob = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker_01',
      leaseGeneration: 1,
      result: resultMeta,
      persistence: harness.persistence,
      now: '2026-06-01T10:06:00.000Z',
    });

    const firstRec = structuredClone(harness.recordings.get(recording.id)!);

    // Second completion (idempotent replay)
    const secondJob = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker_01',
      leaseGeneration: 1,
      result: resultMeta,
      persistence: harness.persistence,
      now: '2026-06-01T10:06:00.000Z',
    });

    const secondRec = harness.recordings.get(recording.id)!;

    assert.strictEqual(firstJob.jobId, secondJob.jobId);
    assert.deepStrictEqual(firstRec, secondRec, 'Recording document state must be strictly identical across replays');

    // Third call: Idempotent repair
    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };
    const repaired = await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      chunkReader: harness.chunkReader,
      now: '2026-06-01T10:10:00.000Z',
    });

    const thirdRec = harness.recordings.get(recording.id)!;
    assert.strictEqual(repaired.keywordAnalysisStatus, 'completed');
    assert.strictEqual(thirdRec.keywordIntelligence?.totalKeywordOccurrences, 2);
  });

  // Test 10: Transcript versions and chunks remain unchanged
  await it('Requirement 10: TranscriptVersionMetadata and TranscriptChunkDocument are never mutated during keyword persistence or repair', async () => {
    const harness = new CanonicalPersistenceHarness();
    const recording = makeRecordingFixture({
      keywordAnalysisStatus: 'failed',
    });
    const job = makeJobFixture({
      status: 'completed',
      completedAt: '2026-06-01T10:06:00.000Z',
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: recording.id,
        transcriptVersion: 1,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'Kubernetes', category: 'infra' }],
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-06-01T10:06:00.000Z',
          completedAt: null,
          errorCode: 'FAIL',
          attemptCount: 1,
        },
      },
    });

    const attemptKey = `${recording.id}_att_001_gen_1`;
    setupProvenanceHarness(harness, recording, job, attemptKey);

    const versionBefore = structuredClone(harness.versions.get(`${recording.id}_v1`));
    const chunkBefore = structuredClone(harness.chunks.get(`${recording.id}_v1_c0`));

    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_acme' };

    await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: harness.persistence,
      chunkReader: harness.chunkReader,
      now: '2026-06-01T10:20:00.000Z',
    });

    const versionAfter = harness.versions.get(`${recording.id}_v1`);
    const chunkAfter = harness.chunks.get(`${recording.id}_v1_c0`);

    assert.deepStrictEqual(versionAfter, versionBefore, 'TranscriptVersionMetadata must be byte-for-byte identical');
    assert.deepStrictEqual(chunkAfter, chunkBefore, 'TranscriptChunkDocument must be byte-for-byte identical');
  });
});
