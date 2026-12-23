import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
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
  hydratePublishedTranscriptChunks,
  TranscriptHydrationError,
} from '../lib/transcriptChunkService';
import {
  buildIngestionJobId,
  IngestionJobError,
  repairIngestionJobKeywordAnalysis,
  type IngestionJobPersistenceAdapter,
  type IngestionJobTransactionContext,
} from '../lib/ingestionJobService';
import {
  extractDeterministicKeywordCandidatesFromSegments,
  extractDeterministicKeywordIntelligence,
} from '../lib/keywordAnalysisService';
import { indexPublishedRecordingIntelligence } from '../lib/folderIntelligenceService';
import { seedPublishedRecordingFixture } from './fixture_folder_intelligence';
import type { RetentionActorContext } from '../lib/retentionPolicyService';

function makeSha256(seed: string): string {
  return crypto.createHash('sha256').update(seed).digest('hex');
}

function makeVersionMeta(
  overrides: Partial<TranscriptVersionMetadata> = {}
): TranscriptVersionMetadata {
  return {
    recordingId: 'rec_batch2_1',
    version: 1,
    userId: 'user_alice',
    storageMode: 'chunked_v2',
    segmentCount: 3,
    chunkCount: 3,
    totalBytes: 300,
    createdAt: '2026-07-10T10:00:00.000Z',
    jobId: 'job_batch2_1',
    contentHash: makeSha256('batch2-audio'),
    published: true,
    ...overrides,
  };
}

function makeChunk(
  chunkIndex: number,
  segments: VersionedTranscriptSegment[],
  overrides: Partial<TranscriptChunkDocument> = {}
): TranscriptChunkDocument {
  return {
    recordingId: 'rec_batch2_1',
    version: 1,
    chunkIndex,
    segmentCount: segments.length,
    byteLength: 100,
    segments,
    ...overrides,
  };
}

class InMemoryRepairStore {
  jobs = new Map<string, IngestionJob>();
  recordings = new Map<string, AudioToTextRecord>();
  versions = new Map<string, TranscriptVersionMetadata>();
  chunks = new Map<string, TranscriptChunkDocument>();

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
      where: () => ({
        limit: () => ({ get: async () => ({ empty: true, docs: [] }) }),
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

describe('Workstream 3, Batch 2: Chunked Transcript Integrity & Multilingual Keyword Extraction', () => {
  describe('A. Chunked Transcript Hydration Integrity', () => {
    const seg0: VersionedTranscriptSegment = {
      segmentId: 'seg_0',
      speaker: 'Alice',
      text: 'Opening remarks about architecture.',
      startTime: 0,
      endTime: 4,
    };
    const seg1: VersionedTranscriptSegment = {
      segmentId: 'seg_1',
      speaker: 'Bob',
      text: 'Database sharding and reliability.',
      startTime: 5,
      endTime: 9,
    };
    const seg2: VersionedTranscriptSegment = {
      segmentId: 'seg_2',
      speaker: 'Alice',
      text: 'Deployment checklist complete.',
      startTime: 10,
      endTime: 14,
    };

    it('hydrates a complete valid multi-chunk transcript in exact order', async () => {
      const meta = makeVersionMeta({ chunkCount: 3, segmentCount: 3, totalBytes: 300 });
      const chunks = new Map<number, TranscriptChunkDocument>([
        [0, makeChunk(0, [seg0])],
        [1, makeChunk(1, [seg1])],
        [2, makeChunk(2, [seg2])],
      ]);

      const result = await hydratePublishedTranscriptChunks({
        recordingId: 'rec_batch2_1',
        versionMetadata: meta,
        expectedVersion: 1,
        getChunk: async (_recId, _ver, idx) => chunks.get(idx) ?? null,
      });

      assert.equal(result.chunkCount, 3);
      assert.equal(result.segmentCount, 3);
      assert.deepEqual(
        result.segments.map((s) => s.segmentId),
        ['seg_0', 'seg_1', 'seg_2']
      );
    });

    it('fails closed when first, middle, or final chunk is missing', async () => {
      const meta = makeVersionMeta({ chunkCount: 3, segmentCount: 3, totalBytes: 300 });

      for (const missingIdx of [0, 1, 2]) {
        const chunks = new Map<number, TranscriptChunkDocument>([
          [0, makeChunk(0, [seg0])],
          [1, makeChunk(1, [seg1])],
          [2, makeChunk(2, [seg2])],
        ]);
        chunks.delete(missingIdx);

        await assert.rejects(
          () =>
            hydratePublishedTranscriptChunks({
              recordingId: 'rec_batch2_1',
              versionMetadata: meta,
              getChunk: async (_recId, _ver, idx) => chunks.get(idx) ?? null,
            }),
          (err: unknown) =>
            err instanceof TranscriptHydrationError &&
            err.code === 'MISSING_CHUNK' &&
            err.chunkIndex === missingIdx
        );
      }
    });

    it('fails closed on duplicate chunk index', async () => {
      const meta = makeVersionMeta({ chunkCount: 2, segmentCount: 2, totalBytes: 200 });
      const chunks = new Map<number, TranscriptChunkDocument>([
        [0, makeChunk(0, [seg0])],
        [1, makeChunk(0, [seg1])], // duplicate chunkIndex 0
      ]);

      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async (_recId, _ver, idx) => chunks.get(idx) ?? null,
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'DUPLICATE_CHUNK'
      );
    });

    it('fails closed on invalid chunk index', async () => {
      const meta = makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 100 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async () => makeChunk(-1, [seg0]),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'INVALID_CHUNK_INDEX'
      );
    });

    it('fails closed on out-of-order chunk index', async () => {
      const meta = makeVersionMeta({ chunkCount: 2, segmentCount: 2, totalBytes: 200 });
      const chunks = new Map<number, TranscriptChunkDocument>([
        [0, makeChunk(1, [seg1])],
        [1, makeChunk(0, [seg0])],
      ]);

      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async (_recId, _ver, idx) => chunks.get(idx) ?? null,
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'CHUNK_OUT_OF_ORDER'
      );
    });

    it('fails closed on chunk recordingId mismatch', async () => {
      const meta = makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 100 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async () => makeChunk(0, [seg0], { recordingId: 'rec_other' }),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'RECORDING_MISMATCH'
      );
    });

    it('fails closed on chunk transcript-version mismatch', async () => {
      const meta = makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 100 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async () => makeChunk(0, [seg0], { version: 9 }),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'VERSION_MISMATCH'
      );
    });

    it('fails closed on manifest/count mismatch and totalBytes mismatch', async () => {
      // chunkCount 0 with segmentCount 2
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: makeVersionMeta({ chunkCount: 0, segmentCount: 2 }),
            getChunk: async () => null,
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'MANIFEST_MISMATCH'
      );

      // totalBytes disagrees with sum of chunk byteLengths
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 999 }),
            getChunk: async () => makeChunk(0, [seg0], { byteLength: 100 }),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'MANIFEST_MISMATCH'
      );
    });

    it('fails closed on segment-count mismatch (chunk-level and total-level)', async () => {
      const meta = makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 100 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async () => makeChunk(0, [seg0], { segmentCount: 5 }),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'SEGMENT_COUNT_MISMATCH'
      );

      const metaTotalMismatch = makeVersionMeta({ chunkCount: 1, segmentCount: 3, totalBytes: 100 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: metaTotalMismatch,
            getChunk: async () => makeChunk(0, [seg0], { segmentCount: 1 }),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'SEGMENT_COUNT_MISMATCH'
      );
    });

    it('fails closed on malformed chunk or malformed segment', async () => {
      const meta = makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 100 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async () =>
              ({
                recordingId: 'rec_batch2_1',
                version: 1,
                chunkIndex: 0,
                segmentCount: 1,
                byteLength: 100,
                segments: 'not-an-array',
              }) as unknown as TranscriptChunkDocument,
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'MALFORMED_CHUNK'
      );

      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async () =>
              makeChunk(0, [{ ...seg0, startTime: 10, endTime: 2 }]), // invalid timestamps
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'MALFORMED_CHUNK'
      );
    });

    it('fails closed on chunk read error', async () => {
      const meta = makeVersionMeta({ chunkCount: 2, segmentCount: 2, totalBytes: 200 });
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async (_recId, _ver, idx) => {
              if (idx === 0) return makeChunk(0, [seg0]);
              throw new Error('Firestore transient read failure');
            },
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError &&
          err.code === 'CHUNK_READ_FAILED' &&
          err.chunkIndex === 1
      );
    });

    it('fails closed on empty transcript when content is expected', async () => {
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: makeVersionMeta({ chunkCount: 0, segmentCount: 0, totalBytes: 0 }),
            getChunk: async () => null,
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'EMPTY_TRANSCRIPT'
      );

      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: makeVersionMeta({ chunkCount: 1, segmentCount: 1, totalBytes: 100 }),
            getChunk: async () => makeChunk(0, [], { segmentCount: 0 }),
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'EMPTY_CHUNK'
      );
    });

    it('fails closed on partial hydration followed by failure without returning partial segments', async () => {
      const meta = makeVersionMeta({ chunkCount: 3, segmentCount: 3, totalBytes: 300 });
      let readCount = 0;
      await assert.rejects(
        () =>
          hydratePublishedTranscriptChunks({
            recordingId: 'rec_batch2_1',
            versionMetadata: meta,
            getChunk: async (_recId, _ver, idx) => {
              readCount += 1;
              if (idx === 0) return makeChunk(0, [seg0]);
              if (idx === 1) return makeChunk(1, [seg1]);
              return null; // final chunk missing after 2 successful chunk reads
            },
          }),
        (err: unknown) =>
          err instanceof TranscriptHydrationError && err.code === 'MISSING_CHUNK'
      );
      assert.equal(readCount, 3);
    });
  });

  describe('B. Fail-Closed Repair & Idempotency Guards', () => {
    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_ws3', orgRole: 'owner' };

    function seedRepairScenario(store: InMemoryRepairStore, opts?: { withValidPriorRec?: boolean }) {
      const contentHash = makeSha256('fail-closed-audio');
      const recordingId = 'rec_fc_1';
      const jobId = buildIngestionJobId({
        organizationId: 'org_ws3',
        userId: 'user_alice',
        recordingId,
        jobType: 'audio_transcription',
      });

      const priorIntel: MeetingKeywordIntelligence | undefined = opts?.withValidPriorRec
        ? {
            totalUniqueKeywords: 1,
            totalKeywordOccurrences: 2,
            language: 'en',
            transcriptVersion: 1,
            contentHash,
            analyzedAt: '2026-07-01T09:00:00.000Z',
            keywords: [
              {
                keyword: 'Terraform',
                normalizedKeyword: 'terraform',
                category: 'technical',
                frequency: 2,
                speakerDistribution: { Alice: 2 },
                occurrences: [],
              },
            ],
          }
        : undefined;

      const job: IngestionJob = {
        jobId,
        schemaVersion: 1,
        recordingId,
        uploadSessionId: 'upl_fc_1',
        userId: 'user_alice',
        organizationId: 'org_ws3',
        jobType: 'audio_transcription',
        status: 'completed',
        dispatchStatus: 'dispatched',
        idempotencyKey: 'idem_fc_1',
        contentHash,
        attemptCount: 1,
        maxAttempts: 3,
        leaseGeneration: 1,
        nextAttemptAt: null,
        createdAt: '2026-07-01T10:00:00.000Z',
        updatedAt: '2026-07-01T10:05:00.000Z',
        completedAt: '2026-07-01T10:05:00.000Z',
        keywordAnalysisStatus: 'failed',
        result: {
          recordingId,
          transcriptVersion: 1,
          contentHash,
          chunkCount: 2,
          segmentCount: 2,
          storageMode: 'chunked_v2',
          keywordCandidates: [{ keyword: 'Kubernetes', category: 'technical' }],
          keywordAnalysis: {
            status: 'failed',
            attemptedAt: '2026-07-01T10:05:00.000Z',
            completedAt: null,
            errorCode: 'INITIAL_ERROR',
            errorMessage: 'Initial failure',
            attemptCount: 1,
          },
        },
      };

      const recording: AudioToTextRecord = {
        id: recordingId,
        userId: 'user_alice',
        organizationId: 'org_ws3',
        date: '2026-07-01',
        fileName: 'sync.wav',
        sourceType: 'recorded',
        status: 'completed',
        storagePath: `recordings/${recordingId}/audio.wav`,
        storageGeneration: 1001,
        fileSize: 1024,
        mimeType: 'audio/wav',
        contentHash,
        activeTranscriptVersion: 1,
        keywordAnalysisStatus: opts?.withValidPriorRec ? 'completed' : 'failed',
        ...(priorIntel ? { keywordIntelligence: priorIntel } : {}),
        ...(opts?.withValidPriorRec
          ? {
              keywordAnalysis: {
                status: 'completed',
                attemptedAt: '2026-07-01T09:00:00.000Z',
                completedAt: '2026-07-01T09:00:00.000Z',
                errorCode: null,
                errorMessage: null,
                attemptCount: 1,
              },
            }
          : {}),
        readStatus: 'not-read',
        bookmarks: [],
        ownerEmail: 'alice@acme.com',
        speakerMap: {},
        collaborators: [],
        group: 'General',
        transcript: [],
      };

      store.jobs.set(jobId, job);
      store.recordings.set(recordingId, recording);
      store.versions.set(`${recordingId}_v1`, {
        recordingId,
        version: 1,
        userId: 'user_alice',
        storageMode: 'chunked_v2',
        segmentCount: 2,
        chunkCount: 2,
        totalBytes: 200,
        createdAt: '2026-07-01T10:05:00.000Z',
        jobId,
        contentHash,
        published: true,
      });

      // Only chunk 0 is present; chunk 1 is missing (partial hydration!)
      store.chunks.set(`${recordingId}_v1_c0`, {
        recordingId,
        version: 1,
        chunkIndex: 0,
        segmentCount: 1,
        byteLength: 100,
        segments: [
          {
            segmentId: 'seg_0',
            speaker: 'Alice',
            text: 'Kubernetes rollout in chunk zero.',
            startTime: 0,
            endTime: 4,
          },
        ],
      });

      return { jobId, recordingId, contentHash, priorIntel };
    }

    it('does not extract, persist, or mark completed after incomplete chunk hydration', async () => {
      const store = new InMemoryRepairStore();
      const { jobId, recordingId } = seedRepairScenario(store);

      const updated = await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: store.persistence,
        now: '2026-07-01T10:20:00.000Z',
      });

      assert.equal(updated.keywordAnalysisStatus, 'failed');
      assert.equal(updated.result?.keywordAnalysis?.status, 'failed');
      assert.equal(updated.result?.keywordAnalysis?.errorCode, 'MISSING_CHUNK');
      assert.equal(updated.result?.keywordAnalysis?.attemptCount, 2);
      assert.equal(updated.result?.keywordIntelligence, undefined);

      const savedRec = store.recordings.get(recordingId)!;
      assert.equal(savedRec.keywordAnalysisStatus, 'failed');
      assert.equal(savedRec.keywordIntelligence, undefined);
    });

    it('preserves previously valid keyword intelligence on incomplete hydration failure', async () => {
      const store = new InMemoryRepairStore();
      const { jobId, recordingId, priorIntel } = seedRepairScenario(store, {
        withValidPriorRec: true,
      });

      await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: store.persistence,
        now: '2026-07-01T10:25:00.000Z',
      });

      const savedRec = store.recordings.get(recordingId)!;
      assert.equal(savedRec.keywordAnalysisStatus, 'completed');
      assert.deepEqual(savedRec.keywordIntelligence, priorIntel);
    });

    it('prevents idempotency shortcut from concealing missing or corrupt chunks', async () => {
      const store = new InMemoryRepairStore();
      const { jobId, recordingId, contentHash } = seedRepairScenario(store);

      // Simulate a job that was previously marked completed even though chunk 1 is missing
      const job = store.jobs.get(jobId)!;
      job.keywordAnalysisStatus = 'completed';
      job.result!.keywordAnalysis = {
        status: 'completed',
        attemptedAt: '2026-07-01T10:05:00.000Z',
        completedAt: '2026-07-01T10:05:00.000Z',
        errorCode: null,
        errorMessage: null,
        attemptCount: 1,
      };
      job.result!.keywordIntelligence = {
        totalUniqueKeywords: 1,
        totalKeywordOccurrences: 1,
        transcriptVersion: 1,
        contentHash,
        analyzedAt: '2026-07-01T10:05:00.000Z',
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
      };
      store.jobs.set(jobId, job);

      await assert.rejects(
        () =>
          repairIngestionJobKeywordAnalysis({
            jobId,
            actor,
            persistence: store.persistence,
            now: '2026-07-01T10:30:00.000Z',
          }),
        (err: unknown) =>
          err instanceof IngestionJobError && err.code === 'INVALID_CHUNK_SOURCE'
      );

      // Recording must not have been mutated
      assert.equal(store.recordings.get(recordingId)!.keywordAnalysisStatus, 'failed');
    });
  });

  describe('C. Multilingual & Unicode Deterministic Keyword Extraction', () => {
    it('preserves existing English extraction while filtering short words and stopwords', () => {
      const segments = [
        {
          speaker: 'Alice',
          text: 'The Kubernetes cluster is in the cloud and will scale.',
          startTime: 0,
          endTime: 5,
        },
      ];
      const candidates = extractDeterministicKeywordCandidatesFromSegments(segments, {
        language: 'en',
      });
      const lower = candidates.map((c) => c.toLowerCase());

      assert.ok(lower.includes('kubernetes'));
      assert.ok(lower.includes('cluster'));
      assert.ok(lower.includes('cloud'));
      assert.ok(lower.includes('scale'));
      assert.ok(!lower.includes('the'));
      assert.ok(!lower.includes('is'));
      assert.ok(!lower.includes('in'));
      assert.ok(!lower.includes('and'));
    });

    it('extracts Hindi (Devanagari) keywords with matras and conjuncts', () => {
      const segments = [
        {
          speaker: 'Aarav',
          text: 'परियोजना समीक्षा बैठक में तकनीकी प्रगति पर चर्चा हुई।',
          startTime: 0,
          endTime: 6,
        },
      ];
      const candidates = extractDeterministicKeywordCandidatesFromSegments(segments, {
        language: 'hi',
      });
      const intel = extractDeterministicKeywordIntelligence(segments, candidates, {
        language: 'hi',
        filterZeroOccurrences: true,
      });

      const found = intel.keywords.map((k) => k.keyword);
      assert.ok(found.includes('परियोजना'));
      assert.ok(found.includes('समीक्षा'));
      assert.ok(found.includes('तकनीकी'));
      assert.ok(found.includes('प्रगति'));
      assert.ok(intel.totalKeywordOccurrences >= 4);
    });

    it('extracts Gujarati keywords preserving combining vowel signs and conjuncts', () => {
      const segments = [
        {
          speaker: 'Diya',
          text: 'પ્રોજેક્ટ સમીક્ષા બેઠકમાં ટેકનિકલ પ્રગતિ અંગે ચર્ચા થઈ।',
          startTime: 0,
          endTime: 6,
        },
      ];
      const candidates = extractDeterministicKeywordCandidatesFromSegments(segments, {
        language: 'gu',
      });
      const intel = extractDeterministicKeywordIntelligence(segments, candidates, {
        language: 'gu',
        filterZeroOccurrences: true,
      });

      const found = intel.keywords.map((k) => k.keyword);
      assert.ok(found.includes('પ્રોજેક્ટ'));
      assert.ok(found.includes('સમીક્ષા'));
      assert.ok(found.includes('ટેકનિકલ'));
      assert.ok(found.includes('પ્રગતિ'));
    });

    it('extracts Cyrillic and Japanese non-Latin keywords', () => {
      const cyrillicSegments = [
        {
          speaker: 'Ivan',
          text: 'Архитектура микросервисов и масштабирование системы.',
          startTime: 0,
          endTime: 5,
        },
      ];
      const cyrillicCandidates = extractDeterministicKeywordCandidatesFromSegments(cyrillicSegments, {
        language: 'ru',
      });
      assert.ok(cyrillicCandidates.includes('Архитектура'));
      assert.ok(cyrillicCandidates.includes('микросервисов'));
      assert.ok(cyrillicCandidates.includes('масштабирование'));

      const jpSegments = [
        {
          speaker: 'Kenji',
          text: '会議でクラウド移行を議論しました。',
          startTime: 0,
          endTime: 5,
        },
      ];
      const jpCandidates = extractDeterministicKeywordCandidatesFromSegments(jpSegments, {
        language: 'ja',
      });
      assert.ok(jpCandidates.some((c) => c.includes('会議') || c.includes('クラウド')));
    });

    it('handles mixed-language transcripts and Unicode punctuation', () => {
      const segments = [
        {
          speaker: 'Maya',
          text: '“Kubernetes” क्लस्टर और ગુજરાતી દસ્તાવેજ — deployment ready।',
          startTime: 0,
          endTime: 6,
        },
      ];
      const candidates = extractDeterministicKeywordCandidatesFromSegments(segments);
      const intel = extractDeterministicKeywordIntelligence(segments, candidates, {
        filterZeroOccurrences: true,
      });

      const found = intel.keywords.map((k) => k.keyword);
      assert.ok(found.includes('Kubernetes'));
      assert.ok(found.includes('क्लस्टर'));
      assert.ok(found.includes('ગુજરાતી'));
      assert.ok(found.includes('દસ્તાવેજ'));
      assert.ok(found.includes('deployment'));
    });

    it('normalizes NFD combining characters to NFC and deduplicates canonical forms', () => {
      const nfdCafe = 'Cafe\u0301'; // NFD decomposed
      const nfcCafe = 'Café'; // NFC precomposed
      const segments = [
        { speaker: 'Claire', text: `${nfdCafe} and ${nfcCafe} architecture.`, startTime: 0, endTime: 4 },
      ];

      const candidates = extractDeterministicKeywordCandidatesFromSegments(segments, {
        language: 'fr',
      });
      const cafeMatches = candidates.filter((c) => c.toLowerCase() === nfcCafe.toLowerCase());
      assert.equal(cafeMatches.length, 1, 'NFD and NFC forms must deduplicate to a single candidate');

      const intel = extractDeterministicKeywordIntelligence(segments, candidates, {
        language: 'fr',
        filterZeroOccurrences: true,
      });
      const cafeRecord = intel.keywords.find((k) => k.normalizedKeyword === 'café');
      assert.ok(cafeRecord);
      assert.equal(cafeRecord!.frequency, 2);
    });

    it('folderIntelligenceService fallback indexes multilingual transcripts without ASCII-only loss', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_multi_1';
      const source: MonitoredSourceRecord = {
        id: sourceId,
        organizationId: 'org_test',
        userId: 'user_test',
        sourceType: 'google_drive',
        folderId: 'folder_multi',
        displayName: 'Multilingual Meetings',
        status: 'active',
        version: 1,
        createdAt: '2026-07-01T10:00:00.000Z',
        updatedAt: '2026-07-01T10:00:00.000Z',
      };
      db.docs.set(`monitoredSources/${sourceId}`, source as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_multi_folder_1',
        sourceId,
        transcript: [
          {
            speaker: 'Speaker 1',
            text: 'Kubernetes परियोजना समीक्षा અને ગુજરાતી પ્રગતિ',
            startTime: 0,
            endTime: 5,
          },
        ],
      });

      const res = await indexPublishedRecordingIntelligence({
        sourceId,
        recordingId: 'rec_multi_folder_1',
        db,
      });

      assert.equal(res.success, true);
      const indexedKeywords = (res.contribution?.keywords ?? []).map((k) => k.keyword);
      assert.ok(indexedKeywords.includes('Kubernetes'));
      assert.ok(indexedKeywords.includes('परियोजना'));
      assert.ok(indexedKeywords.includes('ગુજરાતી'));
    });
  });

  describe('D. Folder Intelligence Mandatory Canonical Chunk Hydration', () => {
    function makeSource(sourceId: string): MonitoredSourceRecord {
      return {
        id: sourceId,
        organizationId: 'org_test',
        userId: 'user_test',
        sourceType: 'google_drive',
        folderId: 'folder_d',
        displayName: 'Folder D',
        status: 'active',
        version: 1,
        createdAt: '2026-07-01T10:00:00.000Z',
        updatedAt: '2026-07-01T10:00:00.000Z',
      };
    }

    it('1. rejects chunked_v2 with non-empty inline transcript when canonical chunks are missing', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d1';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d1',
        sourceId,
        skipChunks: true,
        transcript: [{ speaker: 'Speaker 1', text: 'Inline Kubernetes transcript.', startTime: 0, endTime: 4 }],
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d1', db });
      assert.equal(res.success, false);
      assert.equal(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d1`), undefined);
    });

    it('2. rejects chunked_v2 with valid existing keyword intelligence when canonical chunks are missing', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d2';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d2',
        sourceId,
        skipChunks: true,
        keywordIntelligence: {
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
          analyzedAt: '2026-07-01T10:00:00.000Z',
        },
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d2', db });
      assert.equal(res.success, false);
      assert.equal(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d2`), undefined);
    });

    it('3. rejects chunked_v2 with missing version metadata', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d3';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d3',
        sourceId,
        skipVersionMeta: true,
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d3', db });
      assert.equal(res.success, false);
      assert.equal(res.status, 'not_eligible');
    });

    it('4. rejects chunked_v2 with zero chunks and zero segments', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d4';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d4',
        sourceId,
        chunkCount: 0,
        segmentCount: 0,
        skipChunks: true,
      });

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d4', db });
      assert.equal(res.success, false);
      assert.equal(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d4`), undefined);
    });

    it('5. rejects chunked_v2 when no chunk reader is available', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d5';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);
      seedPublishedRecordingFixture(db, { recordingId: 'rec_d5', sourceId });

      // Remove chunks from db and provide a db wrapper with collection() returning empty docs (no chunk access)
      db.docs.delete('recordings/rec_d5/transcriptVersions/1/chunks/0');
      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d5', db });
      assert.equal(res.success, false);
      assert.equal(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d5`), undefined);
    });

    it('6. hydrates complete valid canonical chunks when recording.transcript is empty', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d6';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d6',
        sourceId,
        transcript: [
          { speaker: 'Speaker 1', text: 'Canonical Terraform deployment.', startTime: 0, endTime: 4 },
        ],
      });
      // Clear inline recording.transcript to verify chunk hydration is used
      const rec = db.docs.get('recordings/rec_d6') as Record<string, unknown>;
      rec.transcript = [];
      rec.transcriptStorageMode = 'chunked_v2';
      db.docs.set('recordings/rec_d6', rec);

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d6', db });
      assert.equal(res.success, true);
      const kws = (res.contribution?.keywords ?? []).map((k) => k.keyword);
      assert.ok(kws.includes('Terraform'));
      assert.ok(kws.includes('deployment'));
    });

    it('7. preserves legacy inline_v1 transcript behavior', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d7';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d7',
        sourceId,
        transcript: [
          { speaker: 'Speaker 1', text: 'Legacy inline Prometheus metrics.', startTime: 0, endTime: 4 },
        ],
      });
      const vMeta = db.docs.get('recordings/rec_d7/transcriptVersions/1') as Record<string, unknown>;
      vMeta.storageMode = 'inline_v1';
      db.docs.set('recordings/rec_d7/transcriptVersions/1', vMeta);

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d7', db });
      assert.equal(res.success, true);
      const kws = (res.contribution?.keywords ?? []).map((k) => k.keyword);
      assert.ok(kws.includes('Prometheus'));
    });

    it('8. failed hydration does not overwrite an existing valid contribution', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d8';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d8',
        sourceId,
        transcript: [{ speaker: 'Speaker 1', text: 'Initial valid Grafana dashboard.', startTime: 0, endTime: 4 }],
      });

      const first = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d8', db });
      assert.equal(first.success, true);
      const priorSub = structuredClone(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d8`));
      const priorRoot = structuredClone(db.docs.get(`sourceIntelligenceContributions/${sourceId}_rec_d8`));

      // Delete chunk 0 so subsequent indexing fails hydration
      db.docs.delete('recordings/rec_d8/transcriptVersions/1/chunks/0');
      const second = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d8', db });
      assert.equal(second.success, false);
      assert.deepEqual(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d8`), priorSub);
      assert.deepEqual(db.docs.get(`sourceIntelligenceContributions/${sourceId}_rec_d8`), priorRoot);
    });

    it('9. rejects chunked_v2 when chunk segmentCount is missing or mismatched without overwriting prior contribution', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d9';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d9',
        sourceId,
        transcript: [{ speaker: 'Speaker 1', text: 'Valid initial contribution.', startTime: 0, endTime: 4 }],
      });

      const first = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d9', db });
      assert.equal(first.success, true);
      const priorSub = structuredClone(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d9`));

      // Remove segmentCount from chunk 0
      const chunk0 = db.docs.get('recordings/rec_d9/transcriptVersions/1/chunks/0') as Record<string, unknown>;
      delete chunk0.segmentCount;
      db.docs.set('recordings/rec_d9/transcriptVersions/1/chunks/0', chunk0);

      const missingRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d9', db });
      assert.equal(missingRes.success, false);
      assert.equal(missingRes.reason, 'SEGMENT_COUNT_MISMATCH');
      assert.deepEqual(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d9`), priorSub);

      // Mismatch segmentCount on chunk 0
      chunk0.segmentCount = 99;
      db.docs.set('recordings/rec_d9/transcriptVersions/1/chunks/0', chunk0);
      const mismatchRes = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d9', db });
      assert.equal(mismatchRes.success, false);
      assert.equal(mismatchRes.reason, 'SEGMENT_COUNT_MISMATCH');
      assert.deepEqual(db.docs.get(`monitoredSources/${sourceId}/contributions/rec_d9`), priorSub);
    });

    it('10. chunked recording with empty inline transcript derives accurate speaker statistics from published chunks', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d10';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d10',
        sourceId,
        speakers: ['Speaker 1', 'Speaker 2'],
        speakerMap: { 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' },
        transcript: [
          { speaker: 'Speaker 1', text: 'Opening Terraform agenda.', startTime: 2, endTime: 7 },
          { speaker: 'Speaker 2', text: 'Reviewing Kubernetes metrics.', startTime: 8, endTime: 14 },
          { speaker: 'Speaker 1', text: 'Closing remarks.', startTime: 15, endTime: 22 },
        ],
      });

      const rec = db.docs.get('recordings/rec_d10') as Record<string, unknown>;
      rec.transcript = [];
      rec.transcriptStorageMode = 'chunked_v2';
      db.docs.set('recordings/rec_d10', rec);

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d10', db });
      assert.equal(res.success, true);

      const s1 = res.contribution?.speakers.find((s) => s.diarizationKey === 'Speaker 1');
      const s2 = res.contribution?.speakers.find((s) => s.diarizationKey === 'Speaker 2');
      assert.ok(s1);
      assert.ok(s2);
      assert.equal(s1!.displayName, 'Alice');
      assert.equal(s1!.isCustomName, true);
      assert.equal(s1!.occurrenceCount, 2);
      assert.deepEqual(s1!.segmentIndices, [0, 2]);
      assert.equal(s1!.firstSpokeTime, 2);
      assert.equal(s1!.lastSpokeTime, 22);

      assert.equal(s2!.displayName, 'Bob');
      assert.equal(s2!.isCustomName, true);
      assert.equal(s2!.occurrenceCount, 1);
      assert.deepEqual(s2!.segmentIndices, [1]);
      assert.equal(s2!.firstSpokeTime, 8);
      assert.equal(s2!.lastSpokeTime, 14);
    });

    it('11. differing inline transcript data cannot contaminate speaker statistics in chunked_v2', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d11';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d11',
        sourceId,
        speakers: ['Speaker 1'],
        speakerMap: { 'Speaker 1': 'Alice' },
        transcript: [
          { speaker: 'Speaker 1', text: 'Canonical chunk segment.', startTime: 10, endTime: 15 },
        ],
      });

      // Pollute inline recording.transcript with a different speaker and timestamps
      const rec = db.docs.get('recordings/rec_d11') as Record<string, unknown>;
      rec.transcript = [
        { speaker: 'Mallory', text: 'Unvalidated inline segment.', startTime: 0, endTime: 99 },
        { speaker: 'Mallory', text: 'Another unvalidated segment.', startTime: 100, endTime: 150 },
      ];
      rec.transcriptStorageMode = 'chunked_v2';
      db.docs.set('recordings/rec_d11', rec);

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d11', db });
      assert.equal(res.success, true);

      const speakers = res.contribution?.speakers ?? [];
      assert.equal(speakers.find((s) => s.diarizationKey === 'Mallory'), undefined);
      const s1 = speakers.find((s) => s.diarizationKey === 'Speaker 1');
      assert.ok(s1);
      assert.equal(s1!.occurrenceCount, 1);
      assert.deepEqual(s1!.segmentIndices, [0]);
      assert.equal(s1!.firstSpokeTime, 10);
      assert.equal(s1!.lastSpokeTime, 15);
    });

    it('12. inline_v1 legacy recordings continue to produce accurate speaker statistics and custom names', async () => {
      const db = new MinimalFolderMockDb();
      const sourceId = 'src_d12';
      db.docs.set(`monitoredSources/${sourceId}`, makeSource(sourceId) as unknown as Record<string, unknown>);

      seedPublishedRecordingFixture(db, {
        recordingId: 'rec_d12',
        sourceId,
        speakers: ['Speaker 1', 'Speaker 2'],
        speakerMap: { 'Speaker 1': 'Priya', 'Speaker 2': 'Speaker 2' },
        transcript: [
          { speaker: 'Speaker 1', text: 'Inline legacy agenda.', startTime: 1, endTime: 5 },
          { speaker: 'Speaker 2', text: 'Inline legacy follow-up.', startTime: 6, endTime: 11 },
        ],
      });
      const vMeta = db.docs.get('recordings/rec_d12/transcriptVersions/1') as Record<string, unknown>;
      vMeta.storageMode = 'inline_v1';
      db.docs.set('recordings/rec_d12/transcriptVersions/1', vMeta);

      const res = await indexPublishedRecordingIntelligence({ sourceId, recordingId: 'rec_d12', db });
      assert.equal(res.success, true);

      const s1 = res.contribution?.speakers.find((s) => s.diarizationKey === 'Speaker 1');
      const s2 = res.contribution?.speakers.find((s) => s.diarizationKey === 'Speaker 2');
      assert.ok(s1);
      assert.ok(s2);
      assert.equal(s1!.displayName, 'Priya');
      assert.equal(s1!.isCustomName, true);
      assert.equal(s1!.occurrenceCount, 1);
      assert.equal(s1!.firstSpokeTime, 1);
      assert.equal(s1!.lastSpokeTime, 5);

      assert.equal(s2!.displayName, 'Speaker 2');
      assert.equal(s2!.isCustomName, false);
      assert.equal(s2!.occurrenceCount, 1);
      assert.equal(s2!.firstSpokeTime, 6);
      assert.equal(s2!.lastSpokeTime, 11);
    });
  });

  describe('E. Repair Bypass Closure (Explicit Segments, Missing Reader, Zero Manifest, Inline)', () => {
    const actor: RetentionActorContext = { uid: 'user_alice', orgId: 'org_ws3', orgRole: 'owner' };

    function seedJobAndRec(
      store: InMemoryRepairStore,
      opts: {
        recordingId: string;
        storageMode: 'chunked_v2' | 'inline_v1';
        chunkCount: number;
        segmentCount: number;
        totalBytes: number;
        inlineTranscript?: VersionedTranscriptSegment[];
        completedKw?: MeetingKeywordIntelligence;
      }
    ) {
      const contentHash = makeSha256(`repair-${opts.recordingId}`);
      const jobId = buildIngestionJobId({
        organizationId: 'org_ws3',
        userId: 'user_alice',
        recordingId: opts.recordingId,
        jobType: 'audio_transcription',
      });

      store.jobs.set(jobId, {
        jobId,
        schemaVersion: 1,
        recordingId: opts.recordingId,
        uploadSessionId: `upl_${opts.recordingId}`,
        userId: 'user_alice',
        organizationId: 'org_ws3',
        jobType: 'audio_transcription',
        status: 'completed',
        dispatchStatus: 'dispatched',
        idempotencyKey: `idem_${opts.recordingId}`,
        contentHash,
        attemptCount: 1,
        maxAttempts: 3,
        leaseGeneration: 1,
        nextAttemptAt: null,
        createdAt: '2026-07-01T10:00:00.000Z',
        updatedAt: '2026-07-01T10:05:00.000Z',
        completedAt: '2026-07-01T10:05:00.000Z',
        keywordAnalysisStatus: opts.completedKw ? 'completed' : 'failed',
        result: {
          recordingId: opts.recordingId,
          transcriptVersion: 1,
          contentHash,
          chunkCount: opts.chunkCount,
          segmentCount: opts.segmentCount,
          storageMode: opts.storageMode,
          keywordCandidates: [{ keyword: 'Kubernetes', category: 'technical' }],
          ...(opts.completedKw
            ? {
                keywordIntelligence: opts.completedKw,
                keywordAnalysis: {
                  status: 'completed',
                  attemptedAt: '2026-07-01T10:05:00.000Z',
                  completedAt: '2026-07-01T10:05:00.000Z',
                  errorCode: null,
                  errorMessage: null,
                  attemptCount: 1,
                },
              }
            : {
                keywordAnalysis: {
                  status: 'failed',
                  attemptedAt: '2026-07-01T10:05:00.000Z',
                  completedAt: null,
                  errorCode: 'INITIAL_FAIL',
                  errorMessage: 'Initial failure',
                  attemptCount: 1,
                },
              }),
        },
      });

      store.recordings.set(opts.recordingId, {
        id: opts.recordingId,
        userId: 'user_alice',
        organizationId: 'org_ws3',
        date: '2026-07-01',
        fileName: 'sync.wav',
        sourceType: 'recorded',
        status: 'completed',
        storagePath: `recordings/${opts.recordingId}/audio.wav`,
        storageGeneration: 1001,
        fileSize: 1024,
        mimeType: 'audio/wav',
        contentHash,
        activeTranscriptVersion: 1,
        keywordAnalysisStatus: opts.completedKw ? 'completed' : 'failed',
        readStatus: 'not-read',
        bookmarks: [],
        ownerEmail: 'alice@acme.com',
        speakerMap: {},
        collaborators: [],
        group: 'General',
        transcript: opts.inlineTranscript ?? [],
      });

      store.versions.set(`${opts.recordingId}_v1`, {
        recordingId: opts.recordingId,
        version: 1,
        userId: 'user_alice',
        storageMode: opts.storageMode,
        segmentCount: opts.segmentCount,
        chunkCount: opts.chunkCount,
        totalBytes: opts.totalBytes,
        createdAt: '2026-07-01T10:05:00.000Z',
        jobId,
        contentHash,
        published: true,
      });

      return { jobId, contentHash };
    }

    it('1. explicit transcriptSegments cannot bypass missing canonical chunk in chunked_v2', async () => {
      const store = new InMemoryRepairStore();
      const { jobId } = seedJobAndRec(store, {
        recordingId: 'rec_e1',
        storageMode: 'chunked_v2',
        chunkCount: 1,
        segmentCount: 1,
        totalBytes: 100,
      });

      const updated = await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: store.persistence,
        transcriptSegments: [{ speaker: 'Alice', text: 'Kubernetes bypass attempt.', startTime: 0, endTime: 3 }],
        now: '2026-07-01T10:15:00.000Z',
      });

      assert.equal(updated.keywordAnalysisStatus, 'failed');
      assert.equal(updated.result?.keywordAnalysis?.errorCode, 'MISSING_CHUNK');
      assert.equal(updated.result?.keywordIntelligence, undefined);
    });

    it('2. explicit transcriptSegments succeeds when canonical chunks are valid and uses canonical chunks', async () => {
      const store = new InMemoryRepairStore();
      const { jobId } = seedJobAndRec(store, {
        recordingId: 'rec_e2',
        storageMode: 'chunked_v2',
        chunkCount: 1,
        segmentCount: 1,
        totalBytes: 100,
      });
      store.chunks.set('rec_e2_v1_c0', {
        recordingId: 'rec_e2',
        version: 1,
        chunkIndex: 0,
        segmentCount: 1,
        byteLength: 100,
        segments: [
          {
            segmentId: 'seg_e2_0',
            speaker: 'Alice',
            text: 'Canonical Kubernetes deployment.',
            startTime: 0,
            endTime: 4,
          },
        ],
      });

      const updated = await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: store.persistence,
        transcriptSegments: [{ speaker: 'Mallory', text: 'Unrelated text without keyword.', startTime: 0, endTime: 2 }],
        now: '2026-07-01T10:15:00.000Z',
      });

      assert.equal(updated.keywordAnalysisStatus, 'completed');
      assert.equal(updated.result?.keywordIntelligence?.totalKeywordOccurrences, 1);
    });

    it('3. chunked_v2 with no available chunk reader fails closed even when explicit segments are supplied', async () => {
      const store = new InMemoryRepairStore();
      const { jobId } = seedJobAndRec(store, {
        recordingId: 'rec_e3',
        storageMode: 'chunked_v2',
        chunkCount: 1,
        segmentCount: 1,
        totalBytes: 100,
        inlineTranscript: [
          { segmentId: 'seg_e3', speaker: 'Alice', text: 'Kubernetes inline fallback.', startTime: 0, endTime: 3 },
        ],
      });

      // Persistence adapter without getPublishedChunk and no chunkReader
      const noChunkPersistence: IngestionJobPersistenceAdapter = {
        runTransaction: async <T>(fn: (tx: IngestionJobTransactionContext) => Promise<T>): Promise<T> =>
          store.persistence.runTransaction(async (tx) => {
            const { getPublishedChunk: _omit, ...txWithoutChunks } = tx;
            return fn(txWithoutChunks);
          }),
      };

      const updated = await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: noChunkPersistence,
        transcriptSegments: [{ speaker: 'Alice', text: 'Kubernetes explicit.', startTime: 0, endTime: 3 }],
        now: '2026-07-01T10:15:00.000Z',
      });

      assert.equal(updated.keywordAnalysisStatus, 'failed');
      assert.equal(updated.result?.keywordAnalysis?.errorCode, 'CHUNK_READER_UNAVAILABLE');
      assert.equal(updated.result?.keywordIntelligence, undefined);
    });

    it('4. zero-chunk/zero-segment published metadata fails closed even when explicit segments are supplied', async () => {
      const store = new InMemoryRepairStore();
      const { jobId } = seedJobAndRec(store, {
        recordingId: 'rec_e4',
        storageMode: 'chunked_v2',
        chunkCount: 0,
        segmentCount: 0,
        totalBytes: 0,
      });

      const updated = await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: store.persistence,
        transcriptSegments: [{ speaker: 'Alice', text: 'Kubernetes in empty version.', startTime: 0, endTime: 3 }],
        now: '2026-07-01T10:15:00.000Z',
      });

      assert.equal(updated.keywordAnalysisStatus, 'failed');
      assert.equal(updated.result?.keywordAnalysis?.errorCode, 'EMPTY_TRANSCRIPT');
      assert.equal(updated.result?.keywordIntelligence, undefined);
    });

    it('5. inline_v1 legacy storage with valid segments succeeds', async () => {
      const store = new InMemoryRepairStore();
      const { jobId } = seedJobAndRec(store, {
        recordingId: 'rec_e5',
        storageMode: 'inline_v1',
        chunkCount: 0,
        segmentCount: 1,
        totalBytes: 100,
        inlineTranscript: [
          { segmentId: 'seg_e5', speaker: 'Alice', text: 'Inline Kubernetes legacy.', startTime: 0, endTime: 3 },
        ],
      });

      const updated = await repairIngestionJobKeywordAnalysis({
        jobId,
        actor,
        persistence: store.persistence,
        now: '2026-07-01T10:15:00.000Z',
      });

      assert.equal(updated.keywordAnalysisStatus, 'completed');
      assert.equal(updated.result?.keywordIntelligence?.totalKeywordOccurrences, 1);
    });

    it('6. idempotency cannot bypass invalid canonical chunks even with matching existing keywordIntelligence and explicit segments', async () => {
      const store = new InMemoryRepairStore();
      const contentHash = makeSha256('repair-rec_e6');
      const { jobId } = seedJobAndRec(store, {
        recordingId: 'rec_e6',
        storageMode: 'chunked_v2',
        chunkCount: 1,
        segmentCount: 1,
        totalBytes: 100,
        completedKw: {
          totalUniqueKeywords: 1,
          totalKeywordOccurrences: 1,
          transcriptVersion: 1,
          contentHash,
          analyzedAt: '2026-07-01T10:05:00.000Z',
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
        },
      });

      await assert.rejects(
        () =>
          repairIngestionJobKeywordAnalysis({
            jobId,
            actor,
            persistence: store.persistence,
            transcriptSegments: [{ speaker: 'Alice', text: 'Kubernetes bypass.', startTime: 0, endTime: 3 }],
            now: '2026-07-01T10:20:00.000Z',
          }),
        (err: unknown) => err instanceof IngestionJobError && err.code === 'INVALID_CHUNK_SOURCE'
      );
    });
  });
});
