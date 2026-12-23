/**
 * Workstream 3, Batch 4A Regression Suite (Hermetic / MockFirestore)
 * Recording Keyword Provenance & Stale Intelligence Prevention
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildIngestionJobId,
  completeIngestionJobWithProvenance,
  repairIngestionJobKeywordAnalysis,
} from '../lib/ingestionJobService.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createFirestoreTranscriptStagingAdapter } from '../lib/transcriptStagingFirestoreAdapter.ts';
import {
  createInMemoryTranscriptStagingAdapter,
  prepareStagedChunks,
  publishStagedTranscript,
  stageTranscriptChunks,
} from '../lib/transcriptStagingService.ts';
import { processManualTranscriptionKeywordsAndPersistence } from '../lib/manualTranscriptionService.ts';
import {
  doesKeywordIntelligenceMatchVersionAndHash,
  hasValidRecordingKeywordProvenance,
  isValidSha256Hex,
  normalizeSha256Hex,
} from '../lib/keywordProvenance.ts';
import { resolveEffectiveKeywordPresentation } from '../components/MeetingIntelligenceView.tsx';
import type {
  AudioToTextRecord,
  IngestionJob,
  MeetingKeywordIntelligence,
  TranscriptSegment,
  TranscriptVersionMetadata,
} from '../types.ts';

function sha256(seed: string): string {
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
}

function makeKeywordIntel(version: number, contentHash: string, keyword: string): MeetingKeywordIntelligence {
  return {
    transcriptVersion: version,
    contentHash,
    totalUniqueKeywords: 1,
    totalKeywordOccurrences: 2,
    analyzedAt: '2026-12-14T10:00:00.000Z',
    keywords: [
      {
        keyword,
        normalizedKeyword: keyword.toLowerCase(),
        category: 'technical',
        frequency: 2,
        relevanceScore: 0.9,
        speakerDistribution: { 'Speaker 1': 2 },
        occurrences: [
          {
            segmentIndex: 0,
            startTime: 0,
            endTime: 2,
            speaker: 'Speaker 1',
            matchedText: keyword,
            characterStart: 0,
            characterEnd: keyword.length,
          },
        ],
      },
    ],
  };
}

const DEFAULT_TEST_LIFECYCLE_ID = '11111111-1111-4111-8111-111111111111';

/**
 * Strict MockFirestore that faithfully implements `{ merge: true }` vs full replacement
 * so tests catch stale-field retention under Firestore merge writes.
 */
function createStrictMockFirestore() {
  const rawStore = new Map<string, Record<string, any>>();
  const store = new Proxy(rawStore, {
    get(target, prop) {
      if (prop === 'set') {
        return (key: string, value: Record<string, any>) => {
          const segments = key.split('/');
          let nextVal = value;
          if (segments.length === 2 && segments[0] === 'recordings' && value && !('lifecycleId' in value)) {
            nextVal = { ...value, lifecycleId: DEFAULT_TEST_LIFECYCLE_ID };
          } else if (
            segments.length === 2 &&
            segments[0] === 'ingestionJobs' &&
            value &&
            !('recordingLifecycleId' in value)
          ) {
            nextVal = { ...value, recordingLifecycleId: DEFAULT_TEST_LIFECYCLE_ID };
          }
          return target.set(key, nextVal);
        };
      }
      const val = Reflect.get(target, prop);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  function clone<T>(val: T): T {
    return val === undefined ? val : structuredClone(val);
  }

  function makeDocRef(docPath: string): any {
    const id = docPath.split('/').pop()!;
    return {
      id,
      path: docPath,
      collection(subName: string) {
        return makeCollectionRef(`${docPath}/${subName}`);
      },
      async get() {
        const data = store.get(docPath);
        return {
          exists: Boolean(data),
          data: () => (data ? clone(data) : undefined),
        };
      },
    };
  }

  function makeCollectionRef(collPath: string): any {
    const prefix = `${collPath}/`;
    return {
      doc(id: string) {
        return makeDocRef(`${collPath}/${id}`);
      },
      async get() {
        const docs: any[] = [];
        for (const [p, data] of store.entries()) {
          if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
            docs.push({
              id: p.slice(prefix.length),
              exists: true,
              data: () => clone(data),
            });
          }
        }
        return { empty: docs.length === 0, docs };
      },
      where() {
        return {
          async get() {
            return { empty: true, docs: [] };
          },
        };
      },
    };
  }

  const db: any = {
    store,
    collection(name: string) {
      return makeCollectionRef(name);
    },
    async runTransaction(fn: (tx: any) => Promise<any>) {
      const writes: Array<() => void> = [];
      const tx = {
        async get(ref: any) {
          const data = store.get(ref.path);
          return {
            exists: Boolean(data),
            data: () => (data ? clone(data) : undefined),
          };
        },
        set(ref: any, data: Record<string, any>, options?: { merge?: boolean }) {
          writes.push(() => {
            if (options?.merge) {
              const existing = store.get(ref.path) ?? {};
              store.set(ref.path, { ...clone(existing), ...clone(data) });
            } else {
              store.set(ref.path, clone(data));
            }
          });
        },
      };
      const result = await fn(tx);
      for (const w of writes) w();
      return result;
    },
  };

  return db;
}

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`✅ PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`❌ FAIL: ${name}`);
    console.error('   ', err?.stack || err);
  }
}

async function run() {
  console.log('======================================================================');
  console.log('🧪 Batch 4A Regression Suite: Stale Keyword Update Prevention');
  console.log('======================================================================');

  // 1. v1 completed -> v2 published -> pending (automated + manual)
  await test('1. v1 completed -> v2 published clears v1 keywordIntelligence and sets pending (staging adapter)', async () => {
    const db = createStrictMockFirestore();
    const stagingAdapter = createFirestoreTranscriptStagingAdapter(db);
    const hashV1 = sha256('audio-v1');
    const hashV2 = sha256('audio-v2');
    const recId = 'rec_b4a_1';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_v2';

    const v1Intel = makeKeywordIntel(1, hashV1, 'AlphaLegacy');
    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 1,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: v1Intel,
      keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T09:00:00.000Z', completedAt: '2026-12-14T09:00:01.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
      title: 'Preserve Me',
      speakerMap: { 'Speaker 1': 'Alice' },
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId,
      recordingId: recId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'processing',
      leaseOwner: 'worker_1',
      leaseGeneration: 2,
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      contentHash: hashV2,
    });

    const identity = {
      recordingId: recId,
      jobId,
      leaseOwner: 'worker_1',
      leaseGeneration: 2,
      transcriptionAttemptId: attemptId,
      transcriptVersion: 2,
    };
    const segments: TranscriptSegment[] = [
      { speaker: 'Speaker 1', text: 'BetaKeyword is discussed here', startTime: 0, endTime: 3 },
    ];
    const prepared = prepareStagedChunks({ identity, rawSegments: segments });
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter: stagingAdapter,
      metadata: {
        totalSegments: prepared.totalSegments,
        totalBytes: prepared.totalBytes,
        storageMode: prepared.storageMode,
        inlineTranscript: prepared.inlineTranscript,
        manifest: prepared.manifest,
      },
    });
    await publishStagedTranscript({
      identity,
      userId,
      contentHash: hashV2,
      targetLanguageStrategy: 'original',
      adapter: stagingAdapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.equal('keywordIntelligence' in rec, false, 'v1 keywordIntelligence must be deleted on v2 publish');
    assert.equal('keywordAnalysis' in rec, false, 'v1 keywordAnalysis must be deleted on v2 publish');
    assert.equal(rec.title, 'Preserve Me');
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Alice' });
  });

  // 2. Manual transcription: v1 completed -> v2 published -> pending window
  await test('2. Manual transcription clears v1 keywordIntelligence during v2 publication before keyword persistence', async () => {
    const db = createStrictMockFirestore();
    const hashV1 = sha256('manual-v1');
    const hashV2 = sha256('manual-v2');
    const recId = 'rec_manual_b4a';

    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId: 'user_1',
      status: 'completed',
      activeTranscriptVersion: 1,
      contentHash: hashV1,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'OldManualKw'),
      keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T09:00:00.000Z', completedAt: '2026-12-14T09:00:01.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
    });

    let midPublishSnapshot: Record<string, any> | undefined;
    const payload = await processManualTranscriptionKeywordsAndPersistence({
      db,
      userId: 'user_1',
      recordingId: recId,
      authoritativeHash: hashV2,
      transcriptionResult: {
        transcript: [{ speaker: 'Speaker 1', text: 'NewManualKw rocks', startTime: 0, endTime: 2 }],
        qualityScore: 95,
        summary: { overview: 'ok', keyPoints: [], actionItems: [], decisions: [] } as any,
        detectedLanguage: 'en',
        keywordCandidates: [{ keyword: 'NewManualKw', category: 'general' }],
        modelUsed: 'gemini-3.5-flash',
        inputTokens: 10,
        outputTokens: 10,
        durationMs: 100,
      },
      beforeCanonicalReadback: async () => {
        midPublishSnapshot = structuredClone(db.store.get(`recordings/${recId}`));
      },
    });

    assert.ok(midPublishSnapshot);
    assert.equal(midPublishSnapshot!.activeTranscriptVersion, 2);
    assert.equal(midPublishSnapshot!.keywordAnalysisStatus, 'pending');
    assert.equal('keywordIntelligence' in midPublishSnapshot!, false, 'v1 keywordIntelligence must be cleared before readback');
    assert.equal(payload.keywordAnalysisStatus, 'completed');
    assert.equal(payload.keywordIntelligence?.transcriptVersion, 2);
  });

  // 3. v1 completed -> v2 published -> v2 keyword analysis failed (completeIngestionJob + isStaleFailure fix)
  await test('3. v1 completed does NOT conceal v2 keyword analysis failure in completeIngestionJob and full-doc saveRecording removes v1 keywordIntelligence', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const stagingAdapter = createFirestoreTranscriptStagingAdapter(db);
    const hashV1 = sha256('audio-v1');
    const hashV2 = sha256('audio-v2');
    const recId = 'rec_b4a_fail_v2';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_fail_v2';

    // Seed v1 completed recording
    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 1,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'StaleV1Keyword'),
      title: 'Meeting Alpha',
      retentionUntil: '2034-12-14T00:00:00.000Z',
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId,
      recordingId: recId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'processing',
      leaseOwner: 'worker_1',
      leaseGeneration: 1,
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      contentHash: hashV2,
    });

    const identity = {
      recordingId: recId,
      jobId,
      leaseOwner: 'worker_1',
      leaseGeneration: 1,
      transcriptionAttemptId: attemptId,
      transcriptVersion: 2,
    };
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'Speaker 1', text: 'v2 text', startTime: 0, endTime: 1 }],
    });
    await stageTranscriptChunks({
      identity,
      chunks: prepared.chunks,
      adapter: stagingAdapter,
      metadata: {
        totalSegments: prepared.totalSegments,
        totalBytes: prepared.totalBytes,
        storageMode: prepared.storageMode,
        inlineTranscript: prepared.inlineTranscript,
        manifest: prepared.manifest,
      },
    });
    await publishStagedTranscript({
      identity,
      userId,
      contentHash: hashV2,
      targetLanguageStrategy: 'original',
      adapter: stagingAdapter,
      expectedChunkCount: prepared.chunks.length,
      totalSegments: prepared.totalSegments,
      totalBytes: prepared.totalBytes,
    });

    // Simulate a legacy/dirty recording state where v1's completed status & keywordIntelligence remained on the doc
    const recBeforeComplete = db.store.get(`recordings/${recId}`)!;
    recBeforeComplete.keywordAnalysisStatus = 'completed';
    recBeforeComplete.keywordIntelligence = makeKeywordIntel(1, hashV1, 'StaleV1Keyword');
    db.store.set(`recordings/${recId}`, recBeforeComplete);

    await completeIngestionJobWithProvenance({
      jobId,
      workerId: 'worker_1',
      leaseGeneration: 1,
      persistence,
      expectedProvenance: {
        recordingId: recId,
        transcriptVersion: 2,
        transcriptionAttemptId: attemptId,
        contentHash: hashV2,
        targetLanguageStrategy: 'original',
        requireProvenance: true,
      },
      result: {
        recordingId: recId,
        transcriptVersion: 2,
        contentHash: hashV2,
        transcriptionAttemptId: attemptId,
        keywordAnalysis: {
          status: 'failed',
          attemptedAt: '2026-12-14T10:00:00.000Z',
          completedAt: null,
          errorCode: 'KEYWORD_EXTRACTION_FAILED',
          errorMessage: 'Simulated failure',
          attemptCount: 1,
        },
      },
    });

    const finalRec = db.store.get(`recordings/${recId}`)!;
    assert.equal(finalRec.keywordAnalysisStatus, 'failed', 'v2 failure must NOT be blocked by v1 completed status');
    assert.equal('keywordIntelligence' in finalRec, false, 'full-doc saveRecording must remove v1 keywordIntelligence');
    assert.equal(finalRec.title, 'Meeting Alpha', 'unrelated metadata must be preserved');
    assert.equal(finalRec.retentionUntil, '2034-12-14T00:00:00.000Z', 'retentionUntil must be preserved');
  });

  // 4. Repair failure after v2 published clears stale keywordIntelligence on both job.result and recording
  await test('4. repairIngestionJobKeywordAnalysis failure clears stale keywordIntelligence from job.result and recording', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV1 = sha256('repair-v1');
    const hashV2 = sha256('repair-v2');
    const recId = 'rec_repair_b4a';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });

    const staleV1Intel = makeKeywordIntel(1, hashV1, 'StaleRepairKw');
    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed', // stale from v1!
      keywordIntelligence: staleV1Intel,
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2,
      recordingId: recId,
      userId,
      storageMode: 'inline_v1',
      segmentCount: 0, // triggers EMPTY_TRANSCRIPT failure during repair
      chunkCount: 0,
      totalBytes: 0,
      createdAt: '2026-12-14T10:00:00.000Z',
      jobId,
      contentHash: hashV2,
      published: true,
    } as TranscriptVersionMetadata);
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId,
      recordingId: recId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'completed',
      leaseOwner: null,
      leaseGeneration: 1,
      contentHash: hashV2,
      keywordAnalysisStatus: 'pending',
      result: {
        recordingId: recId,
        transcriptVersion: 2,
        contentHash: hashV2,
        keywordIntelligence: staleV1Intel, // stale!
      },
    } as IngestionJob);

    const updatedJob = await repairIngestionJobKeywordAnalysis({
      jobId,
      actor: { uid: userId },
      persistence,
    });

    assert.equal(updatedJob.keywordAnalysisStatus, 'failed');
    assert.equal('keywordIntelligence' in (updatedJob.result ?? {}), false, 'job.result.keywordIntelligence must be cleared');
    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'failed');
    assert.equal('keywordIntelligence' in rec, false, 'recording.keywordIntelligence must be cleared');
  });

  // 5. Lower-version publication rejected & exact idempotent retry accepted (Firestore & InMemory adapters)
  await test('5. publishTranscriptVersion rejects stale lower version (v1 when v2 active) and accepts exact idempotent retry', async () => {
    const db = createStrictMockFirestore();
    const fsAdapter = createFirestoreTranscriptStagingAdapter(db);
    const memAdapter = createInMemoryTranscriptStagingAdapter();
    const hashV2 = sha256('v2-hash');
    const recId = 'rec_downgrade';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });

    const seedRec: AudioToTextRecord = {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      fileName: 'a.mp3',
      fileSize: 100,
      createdAt: '2026-12-14T09:00:00.000Z',
      date: '2026-12-14',
      sourceType: 'recorded',
      readStatus: 'read',
      bookmarks: [],
      transcript: [],
      speakers: [],
      speakerMap: {},
      ownerEmail: 'user@example.com',
      collaborators: [],
      group: 'General',
    };
    const seedJob: IngestionJob = {
      jobId,
      recordingId: recId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'processing',
      leaseOwner: 'worker_1',
      leaseGeneration: 3,
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      contentHash: hashV2,
    } as any;

    db.store.set(`recordings/${recId}`, structuredClone(seedRec));
    db.store.set(`ingestionJobs/${jobId}`, structuredClone(seedJob));
    memAdapter.recordings.set(recId, structuredClone(seedRec));
    memAdapter.jobs.set(jobId, structuredClone(seedJob));

    const staleV1Identity = {
      recordingId: recId,
      jobId,
      leaseOwner: 'worker_1',
      leaseGeneration: 3,
      transcriptionAttemptId: 'att_stale_v1',
      transcriptVersion: 1,
    };
    const prep1 = prepareStagedChunks({
      identity: staleV1Identity,
      rawSegments: [{ speaker: 'S1', text: 'old', startTime: 0, endTime: 1 }],
    });

    await stageTranscriptChunks({
      identity: staleV1Identity,
      chunks: prep1.chunks,
      adapter: fsAdapter,
      metadata: {
        totalSegments: prep1.totalSegments,
        totalBytes: prep1.totalBytes,
        storageMode: prep1.storageMode,
        inlineTranscript: prep1.inlineTranscript,
        manifest: prep1.manifest,
      },
    });
    await assert.rejects(
      () => publishStagedTranscript({
        identity: staleV1Identity,
        userId,
        contentHash: hashV2,
        targetLanguageStrategy: 'original',
        adapter: fsAdapter,
        expectedChunkCount: prep1.chunks.length,
        totalSegments: prep1.totalSegments,
        totalBytes: prep1.totalBytes,
      }),
      /ATTEMPT_ALREADY_PUBLISHED|stale transcript version/i
    );
    assert.equal(db.store.get(`recordings/${recId}`)!.activeTranscriptVersion, 2);

    await stageTranscriptChunks({
      identity: staleV1Identity,
      chunks: prep1.chunks,
      adapter: memAdapter,
      metadata: {
        totalSegments: prep1.totalSegments,
        totalBytes: prep1.totalBytes,
        storageMode: prep1.storageMode,
        inlineTranscript: prep1.inlineTranscript,
        manifest: prep1.manifest,
      },
    });
    await assert.rejects(
      () => publishStagedTranscript({
        identity: staleV1Identity,
        userId,
        contentHash: hashV2,
        targetLanguageStrategy: 'original',
        adapter: memAdapter,
        expectedChunkCount: prep1.chunks.length,
        totalSegments: prep1.totalSegments,
        totalBytes: prep1.totalBytes,
      }),
      /ATTEMPT_ALREADY_PUBLISHED|stale transcript version/i
    );
    assert.equal(memAdapter.recordings.get(recId)!.activeTranscriptVersion, 2);

    // Exact idempotent retry for v2
    const v2Identity = {
      recordingId: recId,
      jobId,
      leaseOwner: 'worker_1',
      leaseGeneration: 3,
      transcriptionAttemptId: 'att_exact_v2',
      transcriptVersion: 2,
    };
    db.store.set(`recordings/${recId}`, { ...structuredClone(seedRec), activeTranscriptVersion: 1 });
    const prep2 = prepareStagedChunks({
      identity: v2Identity,
      rawSegments: [{ speaker: 'S1', text: 'v2', startTime: 0, endTime: 1 }],
    });
    await stageTranscriptChunks({
      identity: v2Identity,
      chunks: prep2.chunks,
      adapter: fsAdapter,
      metadata: {
        totalSegments: prep2.totalSegments,
        totalBytes: prep2.totalBytes,
        storageMode: prep2.storageMode,
        inlineTranscript: prep2.inlineTranscript,
        manifest: prep2.manifest,
      },
    });
    const firstPub = await publishStagedTranscript({
      identity: v2Identity,
      userId,
      contentHash: hashV2,
      targetLanguageStrategy: 'original',
      adapter: fsAdapter,
      expectedChunkCount: prep2.chunks.length,
      totalSegments: prep2.totalSegments,
      totalBytes: prep2.totalBytes,
    });
    assert.equal(firstPub.published, true);
    const retryPub = await publishStagedTranscript({
      identity: v2Identity,
      userId,
      contentHash: hashV2,
      targetLanguageStrategy: 'original',
      adapter: fsAdapter,
      expectedChunkCount: prep2.chunks.length,
      totalSegments: prep2.totalSegments,
      totalBytes: prep2.totalBytes,
    });
    assert.equal(retryPub.published, true);
    assert.equal(retryPub.alreadyPublished, true);
  });

  // 6. Provenance helper & MeetingIntelligenceView presentation gating
  await test('6. Provenance helper and resolveEffectiveKeywordPresentation enforce pending, failed, version, hash, same-hash-diff-version, and legacy rules', () => {
    const hashA = sha256('audio-a');
    const hashB = sha256('audio-b');
    const v1Intel = makeKeywordIntel(1, hashA, 'Alpha');
    const v2Intel = makeKeywordIntel(2, hashA, 'Beta');
    const legacyIntel: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 1,
      analyzedAt: '2026-01-01T00:00:00.000Z',
      keywords: v1Intel.keywords,
    };

    // Pending suppresses intelligence
    const pendingPres = resolveEffectiveKeywordPresentation(undefined, v1Intel, 'pending', 2, hashA);
    assert.equal(pendingPres.isPending, true);
    assert.equal(pendingPres.isAvailable, false);
    assert.equal(pendingPres.keywordIntelligence, undefined);
    assert.equal(pendingPres.totalUniqueKeywords, 0);

    // Same audio hash, different transcriptVersion (v1 intel on v2 recording) suppressed
    const sameHashDiffVer = resolveEffectiveKeywordPresentation(undefined, v1Intel, 'completed', 2, hashA);
    assert.equal(sameHashDiffVer.isAvailable, false);
    assert.equal(sameHashDiffVer.keywordIntelligence, undefined);
    assert.equal(sameHashDiffVer.effectiveStatus, 'unprocessed');

    // Hash mismatch suppressed
    const hashMismatch = resolveEffectiveKeywordPresentation(undefined, v2Intel, 'completed', 2, hashB);
    assert.equal(hashMismatch.isAvailable, false);
    assert.equal(hashMismatch.keywordIntelligence, undefined);

    // Missing provenance on versioned recording suppressed
    const missingProv = resolveEffectiveKeywordPresentation(undefined, legacyIntel, 'completed', 2, hashA);
    assert.equal(missingProv.isAvailable, false);

    // Valid v2 intelligence accepted
    const validV2 = resolveEffectiveKeywordPresentation(undefined, v2Intel, 'completed', 2, hashA);
    assert.equal(validV2.isAvailable, true);
    assert.equal(validV2.keywords[0].keyword, 'Beta');

    // Legacy recording (no activeTranscriptVersion) remains readable
    const legacyOk = resolveEffectiveKeywordPresentation(undefined, legacyIntel, undefined);
    assert.equal(legacyOk.isAvailable, true);
    assert.equal(legacyOk.effectiveStatus, 'completed');

    // Legacy pending/failed still suppressed
    assert.equal(hasValidRecordingKeywordProvenance({ keywordIntelligence: legacyIntel, keywordAnalysisStatus: 'pending' }), false);
    assert.equal(hasValidRecordingKeywordProvenance({ keywordIntelligence: legacyIntel, keywordAnalysisStatus: 'failed' }), false);
    assert.equal(doesKeywordIntelligenceMatchVersionAndHash(v2Intel, 2, hashA.toUpperCase()), true);
  });

  // Case A: Missing transcriptVersion on versioned recording at v2
  await test('Case A: Versioned v2 recording with completed intelligence missing transcriptVersion is NOT protected against v2 failure', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-a-v2');
    const recId = 'rec_case_a';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_a';

    const missingVerIntel = {
      ...makeKeywordIntel(2, hashV2, 'MissingVerKw'),
    } as any;
    delete missingVerIntel.transcriptVersion;

    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: missingVerIntel,
      title: 'Case A Title',
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2,
      recordingId: recId,
      userId,
      storageMode: 'staged_attempt' in {} ? 'chunked_v2' : 'chunked_v2',
      chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`,
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z',
      jobId,
      transcriptionAttemptId: attemptId,
      leaseGeneration: 1,
      contentHash: hashV2,
      targetLanguageStrategy: 'original',
      published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'processing', leaseOwner: 'w1', leaseGeneration: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', contentHash: hashV2,
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId, keywordAnalysis: { status: 'failed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: null, errorCode: 'ERR', errorMessage: 'err', attemptCount: 1 } },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'failed');
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.title, 'Case A Title');
  });

  // Case B: Missing contentHash on versioned recording at v2
  await test('Case B: Versioned v2 recording with completed intelligence missing contentHash is NOT protected against v2 failure', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-b-v2');
    const recId = 'rec_case_b';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_b';

    const missingHashIntel = { ...makeKeywordIntel(2, hashV2, 'MissingHashKw') } as any;
    delete missingHashIntel.contentHash;

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed', keywordIntelligence: missingHashIntel,
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'processing', leaseOwner: 'w1', leaseGeneration: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', contentHash: hashV2,
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId, keywordAnalysis: { status: 'failed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: null, errorCode: 'ERR', errorMessage: 'err', attemptCount: 1 } },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'failed');
    assert.equal('keywordIntelligence' in rec, false);
  });

  // Case C: Matching provenance is protected from stale failure
  await test('Case C: Versioned v2 recording with exact matching v2 and valid SHA-256 hash IS protected from stale failure', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-c-v2');
    const recId = 'rec_case_c';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_c';
    const validV2Intel = makeKeywordIntel(2, hashV2, 'ValidV2Kw');

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed', keywordIntelligence: validV2Intel,
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'processing', leaseOwner: 'w1', leaseGeneration: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', contentHash: hashV2,
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId, keywordAnalysis: { status: 'failed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: null, errorCode: 'ERR', errorMessage: 'err', attemptCount: 1 } },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'completed');
    assert.equal(rec.keywordIntelligence?.keywords[0].keyword, 'ValidV2Kw');
  });

  // Case D: Same version (v2), wrong valid SHA-256 hash
  await test('Case D: Versioned v2 recording with v2 intelligence but wrong valid SHA-256 hash is NOT protected against v2 failure', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-d-v2-authoritative');
    const wrongHash = sha256('case-d-wrong-hash');
    const recId = 'rec_case_d';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_d';

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed', keywordIntelligence: makeKeywordIntel(2, wrongHash, 'WrongHashKw'),
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'processing', leaseOwner: 'w1', leaseGeneration: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', contentHash: hashV2,
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId, keywordAnalysis: { status: 'failed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: null, errorCode: 'ERR', errorMessage: 'err', attemptCount: 1 } },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'failed');
    assert.equal('keywordIntelligence' in rec, false);
  });

  // Case E: Step 2 Replay Healing with completed job missing/mismatched provenance clears stale recording intelligence
  await test('Case E: Replay healing clears stale recording intelligence when completed job result has missing/mismatched provenance', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV1 = sha256('case-e-v1');
    const hashV2 = sha256('case-e-v2');
    const recId = 'rec_case_e';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_e';

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'StaleV1ReplayKw'),
      summary: { overview: 'Keep summary' },
      speakerMap: { 'Speaker 1': 'Carol' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    // Completed job whose result claims completed but has v1/mismatched provenance
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(1, hashV1, 'StaleJobKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false, 'stale keywordIntelligence must be cleared on replay');
    assert.equal(rec.keywordAnalysisStatus, 'pending', 'status must be reset to pending when job provenance is unverified');
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Carol' });
    assert.deepEqual(rec.summary, { overview: 'Keep summary' });
  });

  // Case F: Legacy recording without activeTranscriptVersion preserves legacy compatibility
  await test('Case F: Legacy recording without activeTranscriptVersion preserves legacy compatibility in repair and presentation', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashLegacy = sha256('case-f-legacy');
    const recId = 'rec_case_f';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const legacyIntel: MeetingKeywordIntelligence = {
      totalUniqueKeywords: 1,
      totalKeywordOccurrences: 3,
      analyzedAt: '2025-12-01T00:00:00.000Z',
      keywords: makeKeywordIntel(1, hashLegacy, 'LegacyProtectedKw').keywords,
    };

    // Legacy recording: no activeTranscriptVersion
    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', contentHash: hashLegacy,
      keywordAnalysisStatus: 'completed', keywordIntelligence: legacyIntel,
    });
    db.store.set(`recordings/${recId}/transcriptVersions/1`, {
      version: 1, recordingId: recId, userId, storageMode: 'inline_v1',
      segmentCount: 0, chunkCount: 0, totalBytes: 0, createdAt: '2025-12-01T00:00:00.000Z',
      jobId, contentHash: hashLegacy, published: true,
    } as TranscriptVersionMetadata);
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashLegacy,
      keywordAnalysisStatus: 'failed',
      result: { recordingId: recId, transcriptVersion: 1, contentHash: hashLegacy },
    } as IngestionJob);

    await repairIngestionJobKeywordAnalysis({ jobId, actor: { uid: userId }, persistence });
    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'completed', 'legacy recording without activeTranscriptVersion remains protected');
    assert.equal(rec.keywordIntelligence?.keywords[0].keyword, 'LegacyProtectedKw');
  });

  // Case G: Strict SHA-256 hash validation
  await test('Case G: Strict SHA-256 validation accepts 64-hex & sha256:-prefixed digests and rejects synthetic/truncated/arbitrary strings', () => {
    const rawHex = sha256('strict-hash-check');
    const upperHex = rawHex.toUpperCase();
    const prefixed = `sha256:${rawHex}`;
    const upperPrefixed = `SHA256:${upperHex}`;

    assert.equal(isValidSha256Hex(rawHex), true);
    assert.equal(isValidSha256Hex(upperHex), true);
    assert.equal(isValidSha256Hex(prefixed), true);
    assert.equal(isValidSha256Hex(upperPrefixed), true);

    assert.equal(normalizeSha256Hex(upperPrefixed), rawHex);
    assert.equal(normalizeSha256Hex(`  ${prefixed}  `), rawHex);

    // Reject synthetic, truncated, invalid-char, and empty values
    assert.equal(isValidSha256Hex('sha256:hash_test_123'), false);
    assert.equal(isValidSha256Hex('sha256:hash_canonical_001'), false);
    assert.equal(isValidSha256Hex(rawHex.slice(0, 63)), false);
    assert.equal(isValidSha256Hex(`${rawHex}a`), false);
    assert.equal(isValidSha256Hex('g'.repeat(64)), false);
    assert.equal(isValidSha256Hex('arbitrary-text'), false);
    assert.equal(isValidSha256Hex(''), false);
    assert.equal(isValidSha256Hex(null), false);
    assert.equal(isValidSha256Hex(undefined), false);
  });

  // Case H: Missing authoritative metadata in replay healing
  await test('Case H: Missing authoritative transcript-version metadata prevents fallback provenance and clears stale recording intelligence', async () => {
    const db = createStrictMockFirestore();
    const hashV2 = sha256('case-h-v2');
    const recId = 'rec_case_h';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_h';

    // Adapter without getTranscriptVersionMetadata (simulating unavailable metadata lookup)
    const noMetaPersistence: any = {
      async runTransaction(fn: any) {
        return db.runTransaction(async (fsTx: any) => {
          return fn({
            async getJob(id: string) {
              const s = await fsTx.get(db.collection('ingestionJobs').doc(id));
              return s.exists ? s.data() : null;
            },
            async saveJob(j: any) {
              fsTx.set(db.collection('ingestionJobs').doc(j.jobId), j);
            },
            async getRecording(id: string) {
              const s = await fsTx.get(db.collection('recordings').doc(id));
              return s.exists ? s.data() : null;
            },
            async saveRecording(r: any) {
              fsTx.set(db.collection('recordings').doc(r.id), r);
            },
          });
        });
      },
    };

    const apparentlyMatchingIntel = makeKeywordIntel(2, hashV2, 'UnverifiedJobKw');
    const staleRecIntel = makeKeywordIntel(1, sha256('case-h-v1'), 'StaleRecKw');

    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: staleRecIntel,
      transcript: [{ speaker: 'Speaker 1', text: 'Keep transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Keep summary' },
      speakerMap: { 'Speaker 1': 'Eve' },
      title: 'Case H Unrelated Title',
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId,
      recordingId: recId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'completed',
      leaseOwner: null,
      leaseGeneration: 1,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId,
        transcriptVersion: 2,
        contentHash: hashV2,
        transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: apparentlyMatchingIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId,
      workerId: 'w1',
      leaseGeneration: 1,
      persistence: noMetaPersistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false, 'stale recording intelligence must be cleared');
    assert.equal(rec.keywordAnalysisStatus, 'pending', 'must not restore completed status without authoritative metadata');
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Keep transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Keep summary' });
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Eve' });
    assert.equal(rec.title, 'Case H Unrelated Title');
  });

  // Case I: Invalid or unpublished metadata cannot authorize restoration
  await test('Case I: Unpublished metadata or metadata with invalid contentHash cannot authorize keyword restoration on replay', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-i-v2');
    const recId1 = 'rec_case_i_unpub';
    const recId2 = 'rec_case_i_badhash';
    const userId = 'user_1';
    const jobId1 = buildIngestionJobId({ organizationId: null, userId, recordingId: recId1, jobType: 'audio_transcription' });
    const jobId2 = buildIngestionJobId({ organizationId: null, userId, recordingId: recId2, jobType: 'audio_transcription' });
    const attemptId = 'att_case_i';
    const jobIntel = makeKeywordIntel(2, hashV2, 'ShouldNotRestoreKw');

    // Subcase I1: published: false -> replay does NOT restore intelligence and keeps pending
    db.store.set(`recordings/${recId1}`, {
      id: recId1, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'pending',
    });
    db.store.set(`recordings/${recId1}/transcriptVersions/2`, {
      version: 2, recordingId: recId1, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId1}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId: jobId1, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: false,
    });
    db.store.set(`ingestionJobs/${jobId1}`, {
      jobId: jobId1, recordingId: recId1, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId1, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: jobIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId: jobId1, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId1, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId1, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });
    assert.equal('keywordIntelligence' in db.store.get(`recordings/${recId1}`)!, false);
    assert.equal(db.store.get(`recordings/${recId1}`)!.keywordAnalysisStatus, 'pending');

    // Subcase I2: published: true but metadata has invalid synthetic contentHash -> clears stale & does not restore
    db.store.set(`recordings/${recId2}`, {
      id: recId2, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-i-v1'), 'StaleToClear'),
      speakerMap: { 'Speaker 1': 'Frank' },
    });
    db.store.set(`recordings/${recId2}/transcriptVersions/2`, {
      version: 2, recordingId: recId2, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId2}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId: jobId2, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: 'sha256:hash_test_123', targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId2}/stagedAttempts/${recId2}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId2, jobId: jobId2, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId2}`, {
      jobId: jobId2, recordingId: recId2, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId2, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: jobIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId: jobId2, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId2, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId2, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec2 = db.store.get(`recordings/${recId2}`)!;
    assert.equal('keywordIntelligence' in rec2, false);
    assert.equal(rec2.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec2.speakerMap, { 'Speaker 1': 'Frank' });
  });

  // Case J: Exact authoritative match on replay remains completed and is not cleared
  await test('Case J: Exact authoritative published metadata + matching intelligence remains available and is not cleared on replay', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-j-v2');
    const recId = 'rec_case_j';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_j';
    const validIntel = makeKeywordIntel(2, hashV2, 'ExactAuthoritativeKw');

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed', keywordIntelligence: validIntel,
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: validIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'completed');
    assert.equal(rec.keywordIntelligence?.keywords[0].keyword, 'ExactAuthoritativeKw');
  });

  // Case K: Metadata lookup returns null on real Firestore adapter
  await test('Case K: Real Firestore adapter returning null for version metadata clears stale intelligence and commits cleanup', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-k-v2');
    const recId = 'rec_case_k';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_k';

    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-k-v1'), 'StaleCaseKKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case K transcript', startTime: 0, endTime: 2 }],
      summary: { overview: 'Case K summary' },
      speakerMap: { 'Speaker 1': 'Hank' },
    });
    // Intentionally do NOT seed recordings/${recId}/transcriptVersions/2 so getTranscriptVersionMetadata returns null
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseKKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false, 'stale intelligence must be removed');
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case K transcript', startTime: 0, endTime: 2 }]);
    assert.deepEqual(rec.summary, { overview: 'Case K summary' });
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Hank' });
  });

  // Case L: Metadata exists with published: false and stale recording intelligence -> commits cleanup
  await test('Case L: Unpublished version metadata (published: false) clears stale recording intelligence and commits cleanup without throwing', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-l-v2');
    const recId = 'rec_case_l';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_l';

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-l-v1'), 'StaleCaseLKw'),
      speakerMap: { 'Speaker 1': 'Ivy' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: false,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseLKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false, 'stale intelligence must be cleared and committed');
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Ivy' });
  });

  // Case M: Metadata recordingId/version mismatch on replay
  await test('Case M: Metadata with mismatched recordingId or version cannot authorize restoration and clears stale intelligence', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-m-v2');
    const recId = 'rec_case_m';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_m';

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-m-v1'), 'StaleCaseMKw'),
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 99, // mismatched version
      recordingId: 'other_recording', // mismatched recordingId
      userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseMKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
  });

  // Case N: First-time completion remains strict on missing or unpublished metadata
  await test('Case N: First-time completion of non-completed job still fails strictly on missing or unpublished metadata', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-n-v2');
    const userId = 'user_1';

    // N1: Missing metadata
    const recMissing = 'rec_case_n1';
    const jobMissing = buildIngestionJobId({ organizationId: null, userId, recordingId: recMissing, jobType: 'audio_transcription' });
    db.store.set(`recordings/${recMissing}`, {
      id: recMissing, userId, status: 'processing', activeTranscriptVersion: 2, contentHash: hashV2,
    });
    db.store.set(`ingestionJobs/${jobMissing}`, {
      jobId: jobMissing, recordingId: recMissing, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'processing', leaseOwner: 'w1', leaseGeneration: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', contentHash: hashV2,
    });
    await assert.rejects(
      () => completeIngestionJobWithProvenance({
        jobId: jobMissing, workerId: 'w1', leaseGeneration: 1, persistence,
        expectedProvenance: { recordingId: recMissing, transcriptVersion: 2, transcriptionAttemptId: 'att_n1', contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
        result: { recordingId: recMissing, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: 'att_n1' },
      }),
      (err: any) => err?.code === 'TRANSCRIPT_VERSION_NOT_FOUND'
    );

    // N2: Unpublished metadata
    const recUnpub = 'rec_case_n2';
    const jobUnpub = buildIngestionJobId({ organizationId: null, userId, recordingId: recUnpub, jobType: 'audio_transcription' });
    db.store.set(`recordings/${recUnpub}`, {
      id: recUnpub, userId, status: 'processing', activeTranscriptVersion: 2, contentHash: hashV2,
    });
    db.store.set(`recordings/${recUnpub}/transcriptVersions/2`, {
      version: 2, recordingId: recUnpub, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recUnpub}_att_n2_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId: jobUnpub, transcriptionAttemptId: 'att_n2', leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: false,
    });
    db.store.set(`ingestionJobs/${jobUnpub}`, {
      jobId: jobUnpub, recordingId: recUnpub, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'processing', leaseOwner: 'w1', leaseGeneration: 1, leaseExpiresAt: '2099-01-01T00:00:00.000Z', contentHash: hashV2,
    });
    await assert.rejects(
      () => completeIngestionJobWithProvenance({
        jobId: jobUnpub, workerId: 'w1', leaseGeneration: 1, persistence,
        expectedProvenance: { recordingId: recUnpub, transcriptVersion: 2, transcriptionAttemptId: 'att_n2', contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
        result: { recordingId: recUnpub, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: 'att_n2' },
      }),
      (err: any) => err?.code === 'TRANSCRIPT_NOT_PUBLISHED'
    );
  });

  // Case O (Pass 4A): Published version metadata references staged attempt, but staging-attempt record is missing
  await test('Case O: Missing staging-attempt record on staged replay prevents restoration and clears stale intelligence', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-o-v2');
    const recId = 'rec_case_o';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_o';

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-o-v1'), 'StaleCaseOKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case O transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case O summary' },
      speakerMap: { 'Speaker 1': 'Jack' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    // Intentionally do NOT seed stagedAttempts doc
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseOKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false, 'keywordIntelligence must be genuinely absent');
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case O transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case O summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Jack' });
  });

  // Case P (Pass 4B): Staging attempt exists with non-published status -> clears stale & commits
  await test('Case P: Non-published staging attempt on replay clears stale intelligence and commits cleanup without rolling back', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-p-v2');
    const recId = 'rec_case_p';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_p';

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-p-v1'), 'StaleCasePKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case P transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case P summary' },
      speakerMap: { 'Speaker 1': 'Kate' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'staged', // non-published!
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCasePKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false, 'keywordIntelligence must be genuinely absent');
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case P transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case P summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Kate' });
  });

  // Case Q (Pass 4C): Staging attempt with mismatched recordingId, jobId, transcriptVersion, or leaseGeneration
  await test('Case Q: Staging attempt with mismatched identity fields cannot authorize restoration and clears stale intelligence', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-q-v2');
    const userId = 'user_1';
    const attemptId = 'att_case_q';

    const mismatchVariants = [
      { label: 'recordingId', override: { recordingId: 'other_rec' } },
      { label: 'jobId', override: { jobId: 'other_job' } },
      { label: 'transcriptVersion', override: { transcriptVersion: 99 } },
      { label: 'leaseGeneration', override: { leaseGeneration: 99 } },
    ];

    for (const variant of mismatchVariants) {
      const recId = `rec_case_q_${variant.label}`;
      const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
      const stagedKey = `${recId}_att_${attemptId}_gen_1`;

      db.store.set(`recordings/${recId}`, {
        id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
        keywordAnalysisStatus: 'completed',
        keywordIntelligence: makeKeywordIntel(1, sha256('case-q-v1'), 'StaleCaseQKw'),
        transcript: [{ speaker: 'Speaker 1', text: 'Case Q transcript', startTime: 0, endTime: 1 }],
        summary: { overview: 'Case Q summary' },
        speakerMap: { 'Speaker 1': 'Leo' },
      });
      db.store.set(`recordings/${recId}/transcriptVersions/2`, {
        version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
        stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
        createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
        contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
      });
      db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
        status: 'published',
        identity: {
          recordingId: recId,
          jobId,
          leaseOwner: 'w1',
          leaseGeneration: 1,
          transcriptionAttemptId: attemptId,
          transcriptVersion: 2,
          ...variant.override,
        },
        expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
      });
      db.store.set(`ingestionJobs/${jobId}`, {
        jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
        status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
        keywordAnalysisStatus: 'completed',
        result: {
          recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
          keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
          keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseQKw'),
        },
      });

      await completeIngestionJobWithProvenance({
        jobId, workerId: 'w1', leaseGeneration: 1, persistence,
        expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
        result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
      });

      const rec = db.store.get(`recordings/${recId}`)!;
      assert.equal('keywordIntelligence' in rec, false, `[${variant.label}] keywordIntelligence must be genuinely absent`);
      assert.equal(rec.keywordAnalysisStatus, 'pending', `[${variant.label}] status must be reset to pending`);
      assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case Q transcript', startTime: 0, endTime: 1 }]);
      assert.deepEqual(rec.summary, { overview: 'Case Q summary' });
      assert.equal(rec.activeTranscriptVersion, 2);
      assert.equal(rec.contentHash, hashV2);
      assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Leo' });
    }
  });

  // Case R (Pass 4D): Valid staged publication with matching metadata and staging-attempt identity
  await test('Case R: Valid staged publication with matching metadata and staging-attempt identity keeps matching intelligence available', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-r-v2');
    const recId = 'rec_case_r';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_r';
    const validIntel = makeKeywordIntel(2, hashV2, 'ValidStagedKw');

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'pending', // needs heal from job.result
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${recId}_att_${attemptId}_gen_1`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: validIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'completed');
    assert.equal(rec.keywordIntelligence?.keywords[0].keyword, 'ValidStagedKw');
  });

  // Case S (Pass 4E): Valid inline_v1 publication remains unaffected and does not require a staging-attempt record
  await test('Case S: Valid inline_v1 publication does not require a staging-attempt record on replay', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV1 = sha256('case-s-v1');
    const recId = 'rec_case_s';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_s';
    const validIntel = makeKeywordIntel(1, hashV1, 'ValidInlineKw');

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 1, contentHash: hashV1,
      keywordAnalysisStatus: 'pending',
    });
    db.store.set(`recordings/${recId}/transcriptVersions/1`, {
      version: 1, recordingId: recId, userId, storageMode: 'inline_v1', chunkSource: 'direct_chunks',
      segmentCount: 1, chunkCount: 0, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV1, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV1,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 1, contentHash: hashV1, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: validIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 1, transcriptionAttemptId: attemptId, contentHash: hashV1, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 1, contentHash: hashV1, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'completed');
    assert.equal(rec.keywordIntelligence?.keywords[0].keyword, 'ValidInlineKw');
  });

  // Case T (Pass 5A): Staged publication missing transcriptionAttemptId from both metadata and job result
  await test('Case T: Staged publication missing transcriptionAttemptId from metadata and job result clears stale intelligence and commits', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-t-v2');
    const recId = 'rec_case_t';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const stagedKey = `${recId}_att_missing_gen_1`;

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-t-v1'), 'StaleCaseTKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case T transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case T summary' },
      speakerMap: { 'Speaker 1': 'Mia' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
      // transcriptionAttemptId intentionally omitted
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: 'att_self_only', transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2,
        // transcriptionAttemptId intentionally omitted
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseTKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2 },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case T transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case T summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Mia' });
  });

  // Case U (Pass 5B): Staged publication missing authoritative leaseGeneration from metadata and job
  await test('Case U: Staged publication missing authoritative leaseGeneration from metadata and job clears stale intelligence and commits', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-u-v2');
    const recId = 'rec_case_u';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_u';
    const stagedKey = `${recId}_att_${attemptId}_gen_1`;

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-u-v1'), 'StaleCaseUKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case U transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case U summary' },
      speakerMap: { 'Speaker 1': 'Noah' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
      // leaseGeneration intentionally omitted
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null,
      // leaseGeneration intentionally missing/undefined
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseUKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: undefined as any, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case U transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case U summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Noah' });
  });

  // Case V (Pass 5C): Metadata jobId disagrees with current job
  await test('Case V: Metadata jobId disagreeing with current job clears stale intelligence and commits', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-v-v2');
    const recId = 'rec_case_v';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_v';
    const stagedKey = `${recId}_att_${attemptId}_gen_1`;

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-v-v1'), 'StaleCaseVKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case V transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case V summary' },
      speakerMap: { 'Speaker 1': 'Olive' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId: 'job_different_id', transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseVKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case V transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case V summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Olive' });
  });

  // Case W (Pass 5D): Metadata transcriptionAttemptId disagrees with current job result
  await test('Case W: Metadata transcriptionAttemptId disagreeing with current job result clears stale intelligence and commits', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-w-v2');
    const recId = 'rec_case_w';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const metaAttemptId = 'att_meta_w';
    const jobAttemptId = 'att_job_w';
    const stagedKey = `${recId}_att_${metaAttemptId}_gen_1`;

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-w-v1'), 'StaleCaseWKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case W transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case W summary' },
      speakerMap: { 'Speaker 1': 'Paul' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: metaAttemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: metaAttemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: jobAttemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseWKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: jobAttemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: jobAttemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case W transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case W summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Paul' });
  });

  // Case X (Pass 5E): Metadata leaseGeneration disagrees with current job leaseGeneration
  await test('Case X: Metadata leaseGeneration disagreeing with current job leaseGeneration clears stale intelligence and commits', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-x-v2');
    const recId = 'rec_case_x';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_x';
    const stagedKey = `${recId}_att_${attemptId}_gen_1`;

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256('case-x-v1'), 'StaleCaseXKw'),
      transcript: [{ speaker: 'Speaker 1', text: 'Case X transcript', startTime: 0, endTime: 1 }],
      summary: { overview: 'Case X summary' },
      speakerMap: { 'Speaker 1': 'Quinn' },
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 2, // disagrees with metadata leaseGeneration: 1
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreCaseXKw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 2, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal('keywordIntelligence' in rec, false);
    assert.equal(rec.keywordAnalysisStatus, 'pending');
    assert.deepEqual(rec.transcript, [{ speaker: 'Speaker 1', text: 'Case X transcript', startTime: 0, endTime: 1 }]);
    assert.deepEqual(rec.summary, { overview: 'Case X summary' });
    assert.equal(rec.activeTranscriptVersion, 2);
    assert.equal(rec.contentHash, hashV2);
    assert.deepEqual(rec.speakerMap, { 'Speaker 1': 'Quinn' });
  });

  // Case Y (Pass 5F): Valid staged publication with complete, matching identity restores matching keyword intelligence
  await test('Case Y: Valid staged publication with complete matching identity restores matching keyword intelligence on replay', async () => {
    const db = createStrictMockFirestore();
    const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
    const hashV2 = sha256('case-y-v2');
    const recId = 'rec_case_y';
    const userId = 'user_1';
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = 'att_case_y';
    const stagedKey = `${recId}_att_${attemptId}_gen_3`;
    const validIntel = makeKeywordIntel(2, hashV2, 'CompleteStagedKw');

    db.store.set(`recordings/${recId}`, {
      id: recId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'pending',
    });
    db.store.set(`recordings/${recId}/transcriptVersions/2`, {
      version: 2, recordingId: recId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: '2026-12-14T10:00:00.000Z', jobId, transcriptionAttemptId: attemptId, leaseGeneration: 3,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    db.store.set(`recordings/${recId}/stagedAttempts/${stagedKey}`, {
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'w1', leaseGeneration: 3, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    db.store.set(`ingestionJobs/${jobId}`, {
      jobId, recordingId: recId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 3, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: '2026-12-14T10:00:00.000Z', completedAt: '2026-12-14T10:00:00.000Z', errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: validIntel,
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'w1', leaseGeneration: 3, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const rec = db.store.get(`recordings/${recId}`)!;
    assert.equal(rec.keywordAnalysisStatus, 'completed');
    assert.equal(rec.keywordIntelligence?.keywords[0].keyword, 'CompleteStagedKw');
  });

  console.log('\n======================================================================');
  console.log(`📊 BATCH 4A MOCK SUITE: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
