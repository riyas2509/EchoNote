import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { getRecordingKeywordProvenanceIssue, hasValidRecordingKeywordProvenance } from '../lib/keywordProvenance';
import type {
  AudioToTextRecord,
  IngestionJob,
  MeetingKeywordIntelligence,
  MonitoredSourceRecord,
  TranscriptChunkDocument,
  TranscriptVersionMetadata,
  VersionedTranscriptSegment,
} from '../types';
import {
  createTranscriptionIngestionProcessor,
  type AudioLoaderStorageAdapter,
  type CanonicalEntityLookupAdapter,
} from '../lib/transcriptionIngestionProcessor';
import {
  createInMemoryTranscriptStagingAdapter,
  type StagingAttemptRecord,
} from '../lib/transcriptStagingService';
import {
  buildIngestionJobId,
  completeIngestionJob,
  repairIngestionJobKeywordAnalysis,
  type IngestionJobPersistenceAdapter,
  type IngestionJobTransactionContext,
} from '../lib/ingestionJobService';
import { indexPublishedRecordingIntelligence } from '../lib/folderIntelligenceService';
import { seedPublishedRecordingFixture } from './fixture_folder_intelligence';
import type { RetentionActorContext } from '../lib/retentionPolicyService';

function createFakeWavBuffer(): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf;
}

class InMemoryKeywordProvenanceStore {
  jobs = new Map<string, IngestionJob>();
  recordings = new Map<string, AudioToTextRecord>();
  versions = new Map<string, TranscriptVersionMetadata>();
  chunks = new Map<string, TranscriptChunkDocument>();
  stagingAttempts = new Map<string, StagingAttemptRecord>();

  persistence: IngestionJobPersistenceAdapter = {
    runTransaction: async <T>(fn: (tx: IngestionJobTransactionContext) => Promise<T>): Promise<T> => {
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
        getStagingAttempt: async (_recordingId, stagedAttemptKey) => {
          const a = this.stagingAttempts.get(stagedAttemptKey);
          return a ? structuredClone(a) : null;
        },
        getPublishedChunk: async (recordingId, version, chunkIndex) => {
          const c = this.chunks.get(`${recordingId}_v${version}_c${chunkIndex}`);
          return c ? structuredClone(c) : null;
        },
      };
      return fn(tx);
    },
  };
}

class MinimalFolderMockDb {
  docs = new Map<string, Record<string, unknown>>();

  collection(name: string) {
    return {
      doc: (id: string) => this.createDocRef(`${name}/${id}`),
      where: (_f: string, _op: string, _v: unknown) => ({
        get: async () => ({ docs: [] }),
      }),
      get: async () => ({ docs: [] }),
    };
  }

  private createDocRef(path: string) {
    const id = path.split('/').pop() || '';
    return {
      id,
      path,
      get: async () => {
        const data = this.docs.get(path);
        return {
          id,
          path,
          exists: Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        if (opts?.merge && this.docs.has(path)) {
          this.docs.set(path, structuredClone({ ...this.docs.get(path), ...data }));
        } else {
          this.docs.set(path, structuredClone(data));
        }
      },
      update: async (data: Record<string, unknown>) => {
        const existing = this.docs.get(path) || {};
        this.docs.set(path, structuredClone({ ...existing, ...data }));
      },
      delete: async () => {
        this.docs.delete(path);
      },
      collection: (subName: string) => this.collection(`${path}/${subName}`),
    };
  }
}

describe('Workstream 3, Batch 1: Keyword Intelligence Provenance Foundation', () => {
  it('1-3. Automatic ingestion persists transcriptVersion and matching contentHash from published transcript version', async () => {
    const audioBuf = createFakeWavBuffer();
    const contentHash = crypto.createHash('sha256').update(audioBuf).digest('hex');
    const nowIso = '2026-07-01T10:00:00.000Z';

    const jobId = buildIngestionJobId({
      organizationId: 'org_ws3',
      userId: 'user_alice',
      recordingId: 'rec_ws3_auto_1',
      jobType: 'audio_transcription',
    });

    const job: IngestionJob = {
      jobId,
      schemaVersion: 1,
      recordingId: 'rec_ws3_auto_1',
      uploadSessionId: 'upl_ws3_1',
      userId: 'user_alice',
      organizationId: 'org_ws3',
      jobType: 'audio_transcription',
      status: 'leased',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_ws3_1',
      contentHash,
      attemptCount: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      leaseOwner: 'worker-ws3',
      leaseGeneration: 1,
      leaseExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    };

    const recording: AudioToTextRecord = {
      id: 'rec_ws3_auto_1',
      userId: 'user_alice',
      organizationId: 'org_ws3',
      date: '2026-07-01',
      fileName: 'sprint_sync.wav',
      sourceType: 'recorded',
      status: 'processing',
      storagePath: 'recordings/rec_ws3_auto_1/audio.wav',
      storageGeneration: 1001,
      fileSize: audioBuf.length,
      mimeType: 'audio/wav',
      contentHash,
      readStatus: 'not-read',
      bookmarks: [],
      ownerEmail: 'alice@acme.com',
      speakerMap: {},
      collaborators: [],
      group: 'General',
      transcript: [],
    };

    const stagingAdapter = createInMemoryTranscriptStagingAdapter({
      jobs: new Map([[job.jobId, job]]),
      recordings: new Map([[recording.id, recording]]),
    });

    const entityLookup: CanonicalEntityLookupAdapter = {
      async getJob(id) {
        return stagingAdapter.jobs.get(id) ?? null;
      },
      async getRecording(id) {
        return stagingAdapter.recordings.get(id) ?? null;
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
          sha256: contentHash,
        };
      },
    };

    const geminiClient: NonNullable<Parameters<typeof createTranscriptionIngestionProcessor>[0]['geminiClient']> = {
      models: {
        async generateContent() {
          return {
            text: JSON.stringify({
              transcript: [
                { speaker: 'Alice', text: 'Kubernetes rollout and provenance verification.', startTime: 0, endTime: 4 },
                { speaker: 'Bob', text: 'Kubernetes metrics look healthy.', startTime: 5, endTime: 9 },
              ],
              detectedLanguage: 'en',
              qualityScore: 96,
              summary: {
                mainTopic: 'Kubernetes rollout sync.',
                keyPoints: ['Provenance verification'],
                decisions: [],
                actionItems: [],
              },
              keywordCandidates: [{ keyword: 'Kubernetes', category: 'technical' }],
            }),
          };
        },
      },
    };

    const processor = createTranscriptionIngestionProcessor({
      entityLookup,
      audioLoader,
      stagingAdapter,
      geminiClient,
      nowProvider: () => new Date(nowIso).getTime(),
    });

    const outcome = await processor.process({
      job,
      workerId: 'worker-ws3',
      leaseGeneration: 1,
    });

    assert.strictEqual(
      outcome.outcome,
      'completed',
      `${outcome.errorCode ?? ''}: ${outcome.errorMessage ?? ''}`
    );
    assert.ok(outcome.result);
    assert.ok(outcome.result.keywordIntelligence);
    assert.strictEqual(outcome.result.keywordIntelligence.transcriptVersion, 1);
    assert.strictEqual(outcome.result.keywordIntelligence.contentHash, contentHash);

    const publishedMeta = await stagingAdapter.getPublishedVersionMetadata(recording.id, 1);
    assert.ok(publishedMeta);
    assert.strictEqual(outcome.result.keywordIntelligence.transcriptVersion, publishedMeta.version);
    assert.strictEqual(outcome.result.keywordIntelligence.contentHash, publishedMeta.contentHash);

    const store = new InMemoryKeywordProvenanceStore();
    store.jobs.set(job.jobId, structuredClone(stagingAdapter.jobs.get(job.jobId)!));
    store.recordings.set(recording.id, structuredClone(stagingAdapter.recordings.get(recording.id)!));
    const firstAttemptKey = Array.from(stagingAdapter.stagedAttempts.keys())[0];
    for (const [k, v] of stagingAdapter.publishedVersions.entries()) {
      store.versions.set(k, {
        ...structuredClone(v),
        chunkSource: v.chunkSource ?? 'staged_attempt',
        stagedAttemptKey: v.stagedAttemptKey ?? firstAttemptKey,
      });
    }
    for (const [k, v] of stagingAdapter.stagedAttempts.entries()) {
      store.stagingAttempts.set(k, structuredClone(v));
    }

    const completedJob = await completeIngestionJob({
      jobId: job.jobId,
      workerId: 'worker-ws3',
      leaseGeneration: 1,
      result: outcome.result,
      persistence: store.persistence,
      now: nowIso,
    });

    const persistedRecording = store.recordings.get(recording.id);
    assert.ok(persistedRecording?.keywordIntelligence);
    assert.strictEqual(persistedRecording.keywordIntelligence.transcriptVersion, publishedMeta.version);
    assert.strictEqual(persistedRecording.keywordIntelligence.contentHash, publishedMeta.contentHash);
    assert.strictEqual(completedJob.result?.keywordIntelligence?.transcriptVersion, publishedMeta.version);
    assert.strictEqual(completedJob.result?.keywordIntelligence?.contentHash, publishedMeta.contentHash);
  });

  it('4. Keyword repair persists matching transcriptVersion and contentHash provenance', async () => {
    const store = new InMemoryKeywordProvenanceStore();
    const contentHash = 'a'.repeat(64);
    const jobId = buildIngestionJobId({
      organizationId: 'org_ws3',
      userId: 'user_alice',
      recordingId: 'rec_ws3_repair_1',
      jobType: 'audio_transcription',
    });

    const job: IngestionJob = {
      jobId,
      schemaVersion: 1,
      recordingId: 'rec_ws3_repair_1',
      uploadSessionId: 'upl_ws3_2',
      userId: 'user_alice',
      organizationId: 'org_ws3',
      jobType: 'audio_transcription',
      status: 'completed',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_ws3_2',
      contentHash,
      attemptCount: 1,
      leaseGeneration: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: '2026-07-01T10:00:00.000Z',
      updatedAt: '2026-07-01T10:05:00.000Z',
      completedAt: '2026-07-01T10:05:00.000Z',
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: 'rec_ws3_repair_1',
        transcriptVersion: 2,
        sourceLanguage: 'en',
        keywordCandidates: [{ keyword: 'Terraform', category: 'technical' }],
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-07-01T10:05:00.000Z',
          completedAt: null,
          errorCode: 'KEYWORD_EXTRACTION_FAILED',
          errorMessage: 'Initial extraction failed',
          attemptCount: 1,
        },
      },
    };

    const recording: AudioToTextRecord = {
      id: 'rec_ws3_repair_1',
      userId: 'user_alice',
      organizationId: 'org_ws3',
      date: '2026-07-01',
      fileName: 'infra.mp3',
      sourceType: 'recorded',
      status: 'completed',
      activeTranscriptVersion: 2,
      transcriptStorageMode: 'chunked_v2',
      contentHash,
      keywordAnalysisStatus: 'failed',
      readStatus: 'not-read',
      bookmarks: [],
      ownerEmail: 'alice@acme.com',
      speakerMap: {},
      collaborators: [],
      group: 'General',
      transcript: [],
    };

    const segments: VersionedTranscriptSegment[] = [
      { segmentId: 's1', speaker: 'Alice', text: 'Terraform manages our cloud state.', startTime: 0, endTime: 4 },
    ];

    store.jobs.set(job.jobId, job);
    store.recordings.set(recording.id, recording);
    store.versions.set('rec_ws3_repair_1_v2', {
      version: 2,
      recordingId: recording.id,
      userId: 'user_alice',
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 128,
      createdAt: '2026-07-01T10:05:00.000Z',
      jobId: job.jobId,
      contentHash,
      published: true,
    });
    store.chunks.set('rec_ws3_repair_1_v2_c0', {
      recordingId: recording.id,
      version: 2,
      chunkIndex: 0,
      segments,
      segmentCount: 1,
      byteLength: 128,
    });

    const actor: RetentionActorContext = {
      uid: 'user_alice',
      orgId: 'org_ws3',
      orgRole: 'owner',
    };

    const repaired = await repairIngestionJobKeywordAnalysis({
      jobId: job.jobId,
      actor,
      persistence: store.persistence,
      now: '2026-07-01T10:15:00.000Z',
    });

    assert.strictEqual(repaired.keywordAnalysisStatus, 'completed');
    assert.strictEqual(repaired.result?.keywordIntelligence?.transcriptVersion, 2);
    assert.strictEqual(repaired.result?.keywordIntelligence?.contentHash, contentHash);

    const updatedRec = store.recordings.get(recording.id);
    assert.strictEqual(updatedRec?.keywordIntelligence?.transcriptVersion, 2);
    assert.strictEqual(updatedRec?.keywordIntelligence?.contentHash, contentHash);
  });

  it('5. Stale ingestion or repair cannot attach old provenance to a newer transcript version', async () => {
    const store = new InMemoryKeywordProvenanceStore();
    const oldHash = 'b'.repeat(64);
    const newHash = 'c'.repeat(64);

    const staleJobId = buildIngestionJobId({
      organizationId: 'org_ws3',
      userId: 'user_alice',
      recordingId: 'rec_ws3_stale',
      jobType: 'audio_transcription',
    });

    const staleJob: IngestionJob = {
      jobId: staleJobId,
      schemaVersion: 1,
      recordingId: 'rec_ws3_stale',
      uploadSessionId: 'upl_ws3_stale',
      userId: 'user_alice',
      organizationId: 'org_ws3',
      jobType: 'audio_transcription',
      status: 'completed',
      dispatchStatus: 'dispatched',
      idempotencyKey: 'idem_ws3_stale',
      contentHash: oldHash,
      attemptCount: 1,
      leaseGeneration: 1,
      maxAttempts: 3,
      nextAttemptAt: null,
      createdAt: '2026-07-01T10:00:00.000Z',
      updatedAt: '2026-07-01T10:05:00.000Z',
      completedAt: '2026-07-01T10:05:00.000Z',
      keywordAnalysisStatus: 'failed',
      result: {
        recordingId: 'rec_ws3_stale',
        transcriptVersion: 1,
        contentHash: oldHash,
        keywordCandidates: [{ keyword: 'LegacyTopic', category: 'general' }],
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-07-01T10:05:00.000Z',
          completedAt: null,
          errorCode: 'KEYWORD_EXTRACTION_FAILED',
          errorMessage: 'Failed on v1',
          attemptCount: 1,
        },
      },
    };

    const newerIntelligence: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 1,
      keywords: [
        {
          keyword: 'CurrentTopic',
          normalizedKeyword: 'currenttopic',
          category: 'general',
          frequency: 1,
          speakerDistribution: { Alice: 1 },
          occurrences: [],
        },
      ],
      analyzedAt: '2026-07-01T11:00:00.000Z',
      transcriptVersion: 2,
      contentHash: newHash,
    };

    const recordingOnV2: AudioToTextRecord = {
      id: 'rec_ws3_stale',
      userId: 'user_alice',
      organizationId: 'org_ws3',
      date: '2026-07-01',
      fileName: 'updated.mp3',
      sourceType: 'recorded',
      status: 'completed',
      activeTranscriptVersion: 2,
      transcriptStorageMode: 'chunked_v2',
      contentHash: newHash,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: newerIntelligence,
      readStatus: 'not-read',
      bookmarks: [],
      ownerEmail: 'alice@acme.com',
      speakerMap: {},
      collaborators: [],
      group: 'General',
      transcript: [],
    };

    store.jobs.set(staleJob.jobId, staleJob);
    store.recordings.set(recordingOnV2.id, recordingOnV2);

    const actor: RetentionActorContext = {
      uid: 'user_alice',
      orgId: 'org_ws3',
      orgRole: 'owner',
    };

    await assert.rejects(
      () =>
        repairIngestionJobKeywordAnalysis({
          jobId: staleJob.jobId,
          actor,
          persistence: store.persistence,
          now: '2026-07-01T11:05:00.000Z',
        }),
      (err: unknown) => (err as { code?: string })?.code === 'PROVENANCE_MISMATCH'
    );

    const afterRec = store.recordings.get(recordingOnV2.id);
    assert.strictEqual(afterRec?.keywordIntelligence?.transcriptVersion, 2);
    assert.strictEqual(afterRec?.keywordIntelligence?.contentHash, newHash);

    // Also verify completeIngestionJob rejects mismatched keyword provenance
    const activeJobId = 'job_active_v2';
    const activeJob: IngestionJob = {
      ...staleJob,
      jobId: activeJobId,
      status: 'leased',
      leaseOwner: 'worker-2',
      leaseGeneration: 2,
      leaseExpiresAt: '2026-07-01T12:00:00.000Z',
      contentHash: newHash,
      result: undefined,
    };
    store.jobs.set(activeJobId, activeJob);
    const stagedAttemptKey = `att_v2`;
    store.versions.set('rec_ws3_stale_v2', {
      version: 2,
      recordingId: recordingOnV2.id,
      userId: 'user_alice',
      storageMode: 'chunked_v2',
      chunkSource: 'staged_attempt',
      stagedAttemptKey,
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 128,
      createdAt: '2026-07-01T11:00:00.000Z',
      jobId: activeJobId,
      transcriptionAttemptId: 'att_v2',
      leaseGeneration: 2,
      targetLanguageStrategy: 'original',
      contentHash: newHash,
      published: true,
    });
    store.stagingAttempts.set(stagedAttemptKey, {
      identity: {
        recordingId: recordingOnV2.id,
        jobId: activeJobId,
        leaseOwner: 'worker-2',
        leaseGeneration: 2,
        transcriptionAttemptId: 'att_v2',
        transcriptVersion: 2,
      },
      status: 'published',
      expectedChunkCount: 1,
      persistedChunkCount: 1,
      storageMode: 'chunked_v2',
      totalSegments: 1,
      totalBytes: 128,
      createdAt: '2026-07-01T11:00:00.000Z',
      updatedAt: '2026-07-01T11:00:00.000Z',
    });

    await assert.rejects(
      () =>
        completeIngestionJob({
          jobId: activeJobId,
          workerId: 'worker-2',
          leaseGeneration: 2,
          persistence: store.persistence,
          now: '2026-07-01T11:05:00.000Z',
          result: {
            recordingId: recordingOnV2.id,
            transcriptVersion: 2,
            transcriptionAttemptId: 'att_v2',
            contentHash: newHash,
            keywordIntelligence: {
              ...newerIntelligence,
              transcriptVersion: 1,
              contentHash: oldHash,
            },
          },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'PROVENANCE_MISMATCH'
    );
  });

  it('6. Legacy keyword intelligence without provenance remains readable', () => {
    const legacyIntelligence: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 2,
      language: 'en',
      keywords: [
        {
          keyword: 'Roadmap',
          normalizedKeyword: 'roadmap',
          category: 'topic',
          frequency: 2,
          speakerDistribution: { Alice: 2 },
          occurrences: [],
        },
      ],
      analyzedAt: '2026-01-15T08:00:00.000Z',
    };

    const legacyRecord: AudioToTextRecord = {
      id: 'rec_legacy_kw',
      userId: 'user_alice',
      date: '2026-01-15',
      fileName: 'legacy.mp3',
      sourceType: 'recorded',
      status: 'completed',
      readStatus: 'read',
      bookmarks: [],
      ownerEmail: 'alice@acme.com',
      speakerMap: {},
      collaborators: [],
      group: 'General',
      transcript: [],
      keywordIntelligence: legacyIntelligence,
    };

    assert.strictEqual(legacyRecord.keywordIntelligence?.totalUniqueKeywords, 1);
    assert.strictEqual(legacyRecord.keywordIntelligence?.transcriptVersion, undefined);
    assert.strictEqual(legacyRecord.keywordIntelligence?.contentHash, undefined);
  });

  it('7. Folder intelligence recognizes valid provenance without recomputing keywords', async () => {
    const db = new MinimalFolderMockDb();
    const contentHash = 'd'.repeat(64);
    const sourceId = 'src_ws3_1';
    const recordingId = 'rec_ws3_folder_1';

    const source: MonitoredSourceRecord = {
      id: sourceId,
      organizationId: 'org_ws3',
      userId: 'user_alice',
      sourceType: 'google_drive',
      folderId: 'drive_folder_1',
      displayName: 'Engineering',
      version: 1,
      status: 'active',
      createdAt: '2026-07-01T09:00:00.000Z',
      updatedAt: '2026-07-01T09:00:00.000Z',
    };

    const precomputedKw: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 3,
      language: 'en',
      keywords: [
        {
          keyword: 'PrecomputedProvenanceToken',
          normalizedKeyword: 'precomputedprovenancetoken',
          category: 'technical',
          frequency: 3,
          speakerDistribution: { Alice: 3 },
          occurrences: [
            {
              segmentIndex: 0,
              startTime: 0,
              endTime: 2,
              speaker: 'Alice',
              matchedText: 'PrecomputedProvenanceToken',
            },
          ],
        },
      ],
      analyzedAt: '2026-07-01T10:00:00.000Z',
      transcriptVersion: 1,
      contentHash,
    };

    await db.collection('monitoredSources').doc(sourceId).set(source as unknown as Record<string, unknown>);
    seedPublishedRecordingFixture(db, {
      recordingId,
      sourceId,
      organizationId: 'org_ws3',
      userId: 'user_alice',
      version: 1,
      fileName: 'folder_check.mp3',
      contentHash,
      transcript: [
        {
          speaker: 'Alice',
          text: 'RecomputationFallbackMarker should not replace valid provenance keywords.',
          startTime: 0,
          endTime: 5,
        },
      ],
      keywordIntelligence: precomputedKw,
    });

    const result = await indexPublishedRecordingIntelligence({
      sourceId,
      recordingId,
      db,
      expectedContentHash: contentHash,
    });

    assert.strictEqual(result.success, true);
    assert.ok(result.contribution);
    assert.strictEqual(result.contribution.keywords.length, 1);
    assert.strictEqual(result.contribution.keywords[0].keyword, 'PrecomputedProvenanceToken');
  });

  describe('8. Fail-closed keyword repair provenance rejections (no state mutation)', () => {
    const validHash = 'e'.repeat(64);
    const otherHash = 'f'.repeat(64);
    const actor: RetentionActorContext = {
      uid: 'user_alice',
      orgId: 'org_ws3',
      orgRole: 'owner',
    };

    async function assertRepairRejectedWithoutMutation(options: {
      caseName: string;
      expectedCode: string;
      jobContentHash?: string;
      recordingContentHash?: string;
      versionMeta?: Partial<TranscriptVersionMetadata> | null;
    }) {
      const store = new InMemoryKeywordProvenanceStore();
      const recordingId = 'rec_ws3_neg';
      const jobId = buildIngestionJobId({
        organizationId: 'org_ws3',
        userId: 'user_alice',
        recordingId,
        jobType: 'audio_transcription',
      });

      const job: IngestionJob = {
        jobId,
        schemaVersion: 1,
        recordingId,
        uploadSessionId: 'upl_ws3_neg',
        userId: 'user_alice',
        organizationId: 'org_ws3',
        jobType: 'audio_transcription',
        status: 'completed',
        dispatchStatus: 'dispatched',
        idempotencyKey: 'idem_ws3_neg',
        contentHash: options.jobContentHash ?? validHash,
        attemptCount: 1,
        leaseGeneration: 1,
        maxAttempts: 3,
        nextAttemptAt: null,
        createdAt: '2026-07-01T10:00:00.000Z',
        updatedAt: '2026-07-01T10:05:00.000Z',
        completedAt: '2026-07-01T10:05:00.000Z',
        keywordAnalysisStatus: 'failed',
        result: {
          recordingId,
          transcriptVersion: 1,
          sourceLanguage: 'en',
          keywordCandidates: [{ keyword: 'Provenance', category: 'technical' }],
          keywordAnalysis: {
            status: 'failed',
            attemptedAt: '2026-07-01T10:05:00.000Z',
            completedAt: null,
            errorCode: 'KEYWORD_EXTRACTION_FAILED',
            errorMessage: 'Initial extraction failed',
            attemptCount: 1,
          },
        },
      };

      const recording: AudioToTextRecord = {
        id: recordingId,
        userId: 'user_alice',
        organizationId: 'org_ws3',
        date: '2026-07-01',
        fileName: 'neg_test.mp3',
        sourceType: 'recorded',
        status: 'completed',
        activeTranscriptVersion: 1,
        transcriptStorageMode: 'chunked_v2',
        contentHash: options.recordingContentHash ?? validHash,
        keywordAnalysisStatus: 'failed',
        readStatus: 'not-read',
        bookmarks: [],
        ownerEmail: 'alice@acme.com',
        speakerMap: {},
        collaborators: [],
        group: 'General',
        transcript: [],
      };

      store.jobs.set(jobId, structuredClone(job));
      store.recordings.set(recordingId, structuredClone(recording));

      if (options.versionMeta !== null) {
        const meta: TranscriptVersionMetadata = {
          version: 1,
          recordingId,
          userId: 'user_alice',
          storageMode: 'chunked_v2',
          segmentCount: 1,
          chunkCount: 1,
          totalBytes: 128,
          createdAt: '2026-07-01T10:05:00.000Z',
          jobId,
          contentHash: validHash,
          published: true,
          ...options.versionMeta,
        };
        store.versions.set(`${recordingId}_v1`, meta);
      }

      store.chunks.set(`${recordingId}_v1_c0`, {
        recordingId,
        version: 1,
        chunkIndex: 0,
        segments: [
          {
            segmentId: 'seg_1',
            speaker: 'Alice',
            text: 'Provenance must be verified.',
            startTime: 0,
            endTime: 3,
          },
        ],
        segmentCount: 1,
        byteLength: 128,
      });

      await assert.rejects(
        () =>
          repairIngestionJobKeywordAnalysis({
            jobId,
            actor,
            persistence: store.persistence,
            now: '2026-07-01T10:20:00.000Z',
          }),
        (err: unknown) => (err as { code?: string })?.code === options.expectedCode,
        `${options.caseName}: expected error code ${options.expectedCode}`
      );

      // Verify zero mutation to job or recording
      assert.deepStrictEqual(store.jobs.get(jobId), job, `${options.caseName}: job must not mutate`);
      assert.deepStrictEqual(
        store.recordings.get(recordingId),
        recording,
        `${options.caseName}: recording must not mutate`
      );
      assert.strictEqual(store.recordings.get(recordingId)?.keywordIntelligence, undefined);
    }

    it('rejects missing version metadata', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'missing version metadata',
        expectedCode: 'TRANSCRIPT_VERSION_NOT_FOUND',
        versionMeta: null,
      });
    });

    it('rejects version metadata with published: undefined', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'published undefined',
        expectedCode: 'TRANSCRIPT_NOT_PUBLISHED',
        versionMeta: { published: undefined },
      });
    });

    it('rejects version metadata with published: false', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'published false',
        expectedCode: 'TRANSCRIPT_NOT_PUBLISHED',
        versionMeta: { published: false },
      });
    });

    it('rejects version metadata with wrong recordingId', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'wrong recordingId',
        expectedCode: 'RECORDING_MISMATCH',
        versionMeta: { recordingId: 'rec_wrong_id' },
      });
    });

    it('rejects version metadata with wrong transcript version', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'wrong transcript version',
        expectedCode: 'PROVENANCE_MISMATCH',
        versionMeta: { version: 99 },
      });
    });

    it('rejects version metadata with missing contentHash', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'missing contentHash',
        expectedCode: 'CONTENT_HASH_MISMATCH',
        versionMeta: { contentHash: undefined },
      });
    });

    it('rejects version metadata with invalid contentHash', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'invalid contentHash',
        expectedCode: 'CONTENT_HASH_MISMATCH',
        versionMeta: { contentHash: 'not-a-valid-sha256' },
      });
    });

    it('rejects version metadata when contentHash disagrees with job.contentHash', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'hash disagreement with job',
        expectedCode: 'CONTENT_HASH_MISMATCH',
        jobContentHash: otherHash,
        recordingContentHash: validHash,
        versionMeta: { contentHash: validHash },
      });
    });

    it('rejects version metadata when contentHash disagrees with recording.contentHash', async () => {
      await assertRepairRejectedWithoutMutation({
        caseName: 'hash disagreement with recording',
        expectedCode: 'CONTENT_HASH_MISMATCH',
        jobContentHash: validHash,
        recordingContentHash: otherHash,
        versionMeta: { contentHash: validHash },
      });
    });
  });
});


describe('Keyword intelligence feed provenance diagnostics', () => {
  const validHash = 'a'.repeat(64);
  const base = {
    keywordIntelligence: {
      transcriptVersion: 3,
      contentHash: validHash,
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 1,
      keywords: [],
      analyzedAt: '2026-12-27T00:00:00.000Z',
    } as MeetingKeywordIntelligence,
    keywordAnalysisStatus: 'completed' as const,
    activeTranscriptVersion: 3,
    contentHash: validHash,
  };

  it('accepts matching published transcript provenance', () => {
    assert.equal(getRecordingKeywordProvenanceIssue(base), null);
    assert.equal(hasValidRecordingKeywordProvenance(base), true);
  });

  it('reports missing, pending and failed keyword analysis distinctly', () => {
    assert.equal(getRecordingKeywordProvenanceIssue({ ...base, keywordIntelligence: null }), 'missing_intelligence');
    assert.equal(getRecordingKeywordProvenanceIssue({ ...base, keywordAnalysisStatus: 'pending' }), 'pending');
    assert.equal(getRecordingKeywordProvenanceIssue({ ...base, keywordAnalysisStatus: 'failed' }), 'failed');
  });

  it('reports transcript-version and content-hash mismatches without accepting stale data', () => {
    assert.equal(getRecordingKeywordProvenanceIssue({
      ...base,
      keywordIntelligence: { ...base.keywordIntelligence, transcriptVersion: 2 },
    }), 'transcript_version_mismatch');
    assert.equal(getRecordingKeywordProvenanceIssue({
      ...base,
      keywordIntelligence: { ...base.keywordIntelligence, contentHash: 'not-a-hash' },
    }), 'invalid_content_hash');
    assert.equal(getRecordingKeywordProvenanceIssue({
      ...base,
      keywordIntelligence: { ...base.keywordIntelligence, contentHash: 'b'.repeat(64) },
    }), 'content_hash_mismatch');
  });

  it('preserves legacy compatibility when no active transcript version exists', () => {
    assert.equal(getRecordingKeywordProvenanceIssue({
      keywordIntelligence: base.keywordIntelligence,
      activeTranscriptVersion: null,
      keywordAnalysisStatus: undefined,
    }), null);
  });
});
