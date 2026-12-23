/**
 * Workstream 3, Batch 4A Regression Suite (Firebase Firestore Emulator)
 * Verifies real Firestore transaction & full-document replacement semantics.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  buildIngestionJobId,
  completeIngestionJobWithProvenance,
  repairIngestionJobKeywordAnalysis,
} from '../lib/ingestionJobService.ts';
import { createFirestoreIngestionJobPersistenceAdapter } from '../lib/ingestionJobFirestoreAdapter.ts';
import { createFirestoreTranscriptStagingAdapter } from '../lib/transcriptStagingFirestoreAdapter.ts';
import {
  prepareStagedChunks,
  publishStagedTranscript,
  stageTranscriptChunks,
} from '../lib/transcriptStagingService.ts';
import { generateLifecycleId } from '../lib/recordingLifecycleService.ts';
import type { MeetingKeywordIntelligence, TranscriptSegment } from '../types.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'echonote-emulator' });
}
const db = admin.firestore();

function sha256(seed: string): string {
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
}

function makeKeywordIntel(version: number, contentHash: string, keyword: string): MeetingKeywordIntelligence {
  return {
    transcriptVersion: version,
    contentHash,
    totalUniqueKeywords: 1,
    totalKeywordOccurrences: 1,
    analyzedAt: new Date().toISOString(),
    keywords: [
      {
        keyword,
        normalizedKeyword: keyword.toLowerCase(),
        category: 'technical',
        frequency: 1,
        relevanceScore: 0.9,
        speakerDistribution: { 'Speaker 1': 1 },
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

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>) {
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
  console.log('🔥 Batch 4A Firestore Emulator Suite');
  console.log('======================================================================');

  const persistence = createFirestoreIngestionJobPersistenceAdapter(db);
  const stagingAdapter = createFirestoreTranscriptStagingAdapter(db);
  const ts = Date.now();

  // Emulator Test 1: v1 completed -> v2 published clears v1 keywordIntelligence in real Firestore
  await test('Emulator 1: publishTranscriptVersion clears v1 keywordIntelligence and sets pending in Firestore', async () => {
    const recId = `rec_emu_b4a_1_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV1 = sha256(`emu-v1-${ts}`);
    const hashV2 = sha256(`emu-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = `att_emu_v2_${ts}`;
    const lifecycleId = generateLifecycleId();

    await db.collection('recordings').doc(recId).set({
      id: recId,
      lifecycleId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 1,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'LegacyEmulatorKw'),
      title: 'Emulator Meeting',
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId,
      recordingId: recId,
      recordingLifecycleId: lifecycleId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'processing',
      leaseOwner: 'worker_emu',
      leaseGeneration: 1,
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      contentHash: hashV2,
    });

    const identity = {
      recordingId: recId,
      jobId,
      leaseOwner: 'worker_emu',
      leaseGeneration: 1,
      transcriptionAttemptId: attemptId,
      transcriptVersion: 2,
    };
    const segments: TranscriptSegment[] = [
      { speaker: 'Speaker 1', text: 'FreshV2Keyword in emulator', startTime: 0, endTime: 2 },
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

    const snap = await db.collection('recordings').doc(recId).get();
    const data = snap.data()!;
    assert.equal(data.activeTranscriptVersion, 2);
    assert.equal(data.keywordAnalysisStatus, 'pending');
    assert.equal(data.keywordIntelligence, undefined, 'Firestore doc must not retain v1 keywordIntelligence');
    assert.equal(data.title, 'Emulator Meeting');
  });

  // Emulator Test 2: saveRecording full-document replacement deletes stale keywordIntelligence on failure
  await test('Emulator 2: saveRecording removes stale keywordIntelligence in Firestore on v2 keyword failure without losing metadata', async () => {
    const recId = `rec_emu_b4a_2_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV1 = sha256(`emu2-v1-${ts}`);
    const hashV2 = sha256(`emu2-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = `att_emu2_v2_${ts}`;
    const lifecycleId = generateLifecycleId();

    await db.collection('recordings').doc(recId).set({
      id: recId,
      lifecycleId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 1,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'StaleEmulatorKw'),
      title: 'Keep Title',
      speakerMap: { 'Speaker 1': 'Bob' },
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId,
      recordingId: recId,
      recordingLifecycleId: lifecycleId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'processing',
      leaseOwner: 'worker_emu',
      leaseGeneration: 1,
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      contentHash: hashV2,
    });

    const identity = {
      recordingId: recId,
      jobId,
      leaseOwner: 'worker_emu',
      leaseGeneration: 1,
      transcriptionAttemptId: attemptId,
      transcriptVersion: 2,
    };
    const prepared = prepareStagedChunks({
      identity,
      rawSegments: [{ speaker: 'Speaker 1', text: 'v2 emulator text', startTime: 0, endTime: 2 }],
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

    // Re-inject stale v1 keywordIntelligence & completed status to test completeIngestionJob + saveRecording full replacement
    await db.collection('recordings').doc(recId).update({
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'StaleEmulatorKw'),
    });

    await completeIngestionJobWithProvenance({
      jobId,
      workerId: 'worker_emu',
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
          attemptedAt: new Date().toISOString(),
          completedAt: null,
          errorCode: 'KEYWORD_EXTRACTION_FAILED',
          errorMessage: 'Simulated emulator failure',
          attemptCount: 1,
        },
      },
    });

    const snap = await db.collection('recordings').doc(recId).get();
    const data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'failed');
    assert.equal(data.keywordIntelligence, undefined, 'Firestore full-doc saveRecording must delete stale keywordIntelligence');
    assert.equal(data.title, 'Keep Title');
    assert.deepEqual(data.speakerMap, { 'Speaker 1': 'Bob' });

    // Also verify repairIngestionJobKeywordAnalysis failure preserves cleared state
    const repaired = await repairIngestionJobKeywordAnalysis({
      jobId,
      actor: { uid: userId },
      persistence,
      candidates: [],
      transcriptSegments: [],
    });
    assert.equal(repaired.keywordAnalysisStatus, 'failed');
  });

  // Emulator Test 3: Missing-provenance failure scenario + Replay healing clearing in real Firestore
  await test('Emulator 3: Missing-provenance keywordIntelligence is cleared on v2 failure and replay healing clears stale intelligence in Firestore', async () => {
    const recId = `rec_emu_b4a_3_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV1 = sha256(`emu3-v1-${ts}`);
    const hashV2 = sha256(`emu3-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = `att_emu3_v2_${ts}`;
    const lifecycleId = generateLifecycleId();

    const missingProvIntel: any = makeKeywordIntel(2, hashV2, 'MissingHashEmuKw');
    delete missingProvIntel.contentHash;

    await db.collection('recordings').doc(recId).set({
      id: recId,
      lifecycleId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: missingProvIntel,
      title: 'Emulator Case 3',
      speakerMap: { 'Speaker 1': 'Dana' },
    });
    await db.collection('recordings').doc(recId).collection('transcriptVersions').doc('2').set({
      version: 2,
      recordingId: recId,
      recordingLifecycleId: lifecycleId,
      userId,
      storageMode: 'chunked_v2',
      chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`,
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 50,
      createdAt: new Date().toISOString(),
      jobId,
      transcriptionAttemptId: attemptId,
      leaseGeneration: 1,
      contentHash: hashV2,
      targetLanguageStrategy: 'original',
      published: true,
    });
    await db.collection('recordings').doc(recId).collection('stagedAttempts').doc(`${recId}_att_${attemptId}_gen_1`).set({
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'worker_emu', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: 50,
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId,
      recordingId: recId,
      recordingLifecycleId: lifecycleId,
      userId,
      organizationId: null,
      jobType: 'audio_transcription',
      status: 'processing',
      leaseOwner: 'worker_emu',
      leaseGeneration: 1,
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      contentHash: hashV2,
    });

    // 1. Missing-provenance failure must clear stale intelligence
    await completeIngestionJobWithProvenance({
      jobId,
      workerId: 'worker_emu',
      leaseGeneration: 1,
      persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId, keywordAnalysis: { status: 'failed', attemptedAt: new Date().toISOString(), completedAt: null, errorCode: 'ERR', errorMessage: 'err', attemptCount: 1 } },
    });

    let snap = await db.collection('recordings').doc(recId).get();
    let data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'failed');
    assert.equal(data.keywordIntelligence, undefined, 'Firestore doc must have keywordIntelligence removed');
    assert.equal(data.title, 'Emulator Case 3');

    // 2. Replay healing with completed job having mismatched v1 provenance must clear stale intelligence on recording
    await db.collection('recordings').doc(recId).update({
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, hashV1, 'StaleReplayEmuKw'),
    });
    await db.collection('ingestionJobs').doc(jobId).update({
      keywordAnalysisStatus: 'completed',
      'result.keywordIntelligence': makeKeywordIntel(1, hashV1, 'StaleJobReplayKw'),
      'result.keywordAnalysis': { status: 'completed', attemptedAt: new Date().toISOString(), completedAt: new Date().toISOString(), errorCode: null, errorMessage: null, attemptCount: 1 },
    });

    await completeIngestionJobWithProvenance({
      jobId,
      workerId: 'worker_emu',
      leaseGeneration: 1,
      persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    snap = await db.collection('recordings').doc(recId).get();
    data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'pending');
    assert.equal(data.keywordIntelligence, undefined, 'Firestore doc must clear stale keywordIntelligence on replay healing');
    assert.deepEqual(data.speakerMap, { 'Speaker 1': 'Dana' });
  });

  // Emulator Test 4: Invalid synthetic contentHash on published metadata cannot authorize restoration on replay
  await test('Emulator 4: Replay healing with invalid contentHash on published version metadata clears stale intelligence in Firestore', async () => {
    const recId = `rec_emu_b4a_4_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV2 = sha256(`emu4-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = `att_emu4_v2_${ts}`;
    const lifecycleId = generateLifecycleId();

    await db.collection('recordings').doc(recId).set({
      id: recId,
      lifecycleId,
      userId,
      status: 'completed',
      activeTranscriptVersion: 2,
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256(`emu4-v1-${ts}`), 'StaleEmu4Kw'),
      speakerMap: { 'Speaker 1': 'Grace' },
    });
    await db.collection('recordings').doc(recId).collection('transcriptVersions').doc('2').set({
      version: 2,
      recordingId: recId,
      recordingLifecycleId: lifecycleId,
      userId,
      storageMode: 'chunked_v2',
      chunkSource: 'staged_attempt',
      stagedAttemptKey: `${recId}_att_${attemptId}_gen_1`,
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 50,
      createdAt: new Date().toISOString(),
      jobId,
      transcriptionAttemptId: attemptId,
      leaseGeneration: 1,
      contentHash: 'sha256:hash_test_123',
      targetLanguageStrategy: 'original',
      published: true,
    });
    await db.collection('recordings').doc(recId).collection('stagedAttempts').doc(`${recId}_att_${attemptId}_gen_1`).set({
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'worker_emu', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1,
      totalSegments: 1,
      totalBytes: 50,
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId,
      recordingId: recId,
      recordingLifecycleId: lifecycleId,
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
        keywordAnalysis: { status: 'completed', attemptedAt: new Date().toISOString(), completedAt: new Date().toISOString(), errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreEmu4Kw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId,
      workerId: 'worker_emu',
      leaseGeneration: 1,
      persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const snap = await db.collection('recordings').doc(recId).get();
    const data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'pending');
    assert.equal(data.keywordIntelligence, undefined, 'Firestore doc must not restore intelligence when versionMeta contentHash is invalid');
    assert.deepEqual(data.speakerMap, { 'Speaker 1': 'Grace' });
  });

  // Emulator Test 5: Missing required staged identity evidence causes committed cleanup in Firestore
  await test('Emulator 5: Missing required staged identity evidence (transcriptionAttemptId) clears stale intelligence and commits in Firestore', async () => {
    const recId = `rec_emu_b4a_5_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV2 = sha256(`emu5-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const stagedKey = `${recId}_att_missing_gen_1`;
    const lifecycleId = generateLifecycleId();

    await db.collection('recordings').doc(recId).set({
      id: recId, lifecycleId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256(`emu5-v1-${ts}`), 'StaleEmu5Kw'),
      speakerMap: { 'Speaker 1': 'Harry' },
    });
    await db.collection('recordings').doc(recId).collection('transcriptVersions').doc('2').set({
      version: 2, recordingId: recId, recordingLifecycleId: lifecycleId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: new Date().toISOString(), jobId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    await db.collection('recordings').doc(recId).collection('stagedAttempts').doc(stagedKey).set({
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'worker_emu', leaseGeneration: 1, transcriptionAttemptId: 'att_self_only', transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId, recordingId: recId, recordingLifecycleId: lifecycleId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 1, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2,
        keywordAnalysis: { status: 'completed', attemptedAt: new Date().toISOString(), completedAt: new Date().toISOString(), errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreEmu5Kw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'worker_emu', leaseGeneration: 1, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2 },
    });

    const snap = await db.collection('recordings').doc(recId).get();
    const data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'pending');
    assert.equal(data.keywordIntelligence, undefined);
    assert.deepEqual(data.speakerMap, { 'Speaker 1': 'Harry' });
  });

  // Emulator Test 6: Metadata/job identity disagreement causes committed cleanup in Firestore
  await test('Emulator 6: Metadata/job identity disagreement (leaseGeneration) clears stale intelligence and commits in Firestore', async () => {
    const recId = `rec_emu_b4a_6_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV2 = sha256(`emu6-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = `att_emu6_${ts}`;
    const stagedKey = `${recId}_att_${attemptId}_gen_1`;
    const lifecycleId = generateLifecycleId();

    await db.collection('recordings').doc(recId).set({
      id: recId, lifecycleId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      keywordIntelligence: makeKeywordIntel(1, sha256(`emu6-v1-${ts}`), 'StaleEmu6Kw'),
      speakerMap: { 'Speaker 1': 'Iris' },
    });
    await db.collection('recordings').doc(recId).collection('transcriptVersions').doc('2').set({
      version: 2, recordingId: recId, recordingLifecycleId: lifecycleId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: new Date().toISOString(), jobId, transcriptionAttemptId: attemptId, leaseGeneration: 1,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    await db.collection('recordings').doc(recId).collection('stagedAttempts').doc(stagedKey).set({
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'worker_emu', leaseGeneration: 1, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId, recordingId: recId, recordingLifecycleId: lifecycleId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 2, // disagrees with metadata leaseGeneration: 1
      contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: new Date().toISOString(), completedAt: new Date().toISOString(), errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'ShouldNotRestoreEmu6Kw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'worker_emu', leaseGeneration: 2, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const snap = await db.collection('recordings').doc(recId).get();
    const data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'pending');
    assert.equal(data.keywordIntelligence, undefined);
    assert.deepEqual(data.speakerMap, { 'Speaker 1': 'Iris' });
  });

  // Emulator Test 7: Valid complete staged identity permits legitimate replay restoration in Firestore
  await test('Emulator 7: Valid complete staged identity permits legitimate replay restoration in Firestore', async () => {
    const recId = `rec_emu_b4a_7_${ts}`;
    const userId = `user_emu_${ts}`;
    const hashV2 = sha256(`emu7-v2-${ts}`);
    const jobId = buildIngestionJobId({ organizationId: null, userId, recordingId: recId, jobType: 'audio_transcription' });
    const attemptId = `att_emu7_${ts}`;
    const stagedKey = `${recId}_att_${attemptId}_gen_2`;
    const lifecycleId = generateLifecycleId();

    await db.collection('recordings').doc(recId).set({
      id: recId, lifecycleId, userId, status: 'completed', activeTranscriptVersion: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'pending',
    });
    await db.collection('recordings').doc(recId).collection('transcriptVersions').doc('2').set({
      version: 2, recordingId: recId, recordingLifecycleId: lifecycleId, userId, storageMode: 'chunked_v2', chunkSource: 'staged_attempt',
      stagedAttemptKey: stagedKey, segmentCount: 1, chunkCount: 1, totalBytes: 50,
      createdAt: new Date().toISOString(), jobId, transcriptionAttemptId: attemptId, leaseGeneration: 2,
      contentHash: hashV2, targetLanguageStrategy: 'original', published: true,
    });
    await db.collection('recordings').doc(recId).collection('stagedAttempts').doc(stagedKey).set({
      status: 'published',
      identity: { recordingId: recId, jobId, leaseOwner: 'worker_emu', leaseGeneration: 2, transcriptionAttemptId: attemptId, transcriptVersion: 2 },
      expectedChunkCount: 1, totalSegments: 1, totalBytes: 50,
    });
    await db.collection('ingestionJobs').doc(jobId).set({
      jobId, recordingId: recId, recordingLifecycleId: lifecycleId, userId, organizationId: null, jobType: 'audio_transcription',
      status: 'completed', leaseOwner: null, leaseGeneration: 2, contentHash: hashV2,
      keywordAnalysisStatus: 'completed',
      result: {
        recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId,
        keywordAnalysis: { status: 'completed', attemptedAt: new Date().toISOString(), completedAt: new Date().toISOString(), errorCode: null, errorMessage: null, attemptCount: 1 },
        keywordIntelligence: makeKeywordIntel(2, hashV2, 'RestoredEmu7Kw'),
      },
    });

    await completeIngestionJobWithProvenance({
      jobId, workerId: 'worker_emu', leaseGeneration: 2, persistence,
      expectedProvenance: { recordingId: recId, transcriptVersion: 2, transcriptionAttemptId: attemptId, contentHash: hashV2, targetLanguageStrategy: 'original', requireProvenance: true },
      result: { recordingId: recId, transcriptVersion: 2, contentHash: hashV2, transcriptionAttemptId: attemptId },
    });

    const snap = await db.collection('recordings').doc(recId).get();
    const data = snap.data()!;
    assert.equal(data.keywordAnalysisStatus, 'completed');
    assert.equal(data.keywordIntelligence?.keywords[0].keyword, 'RestoredEmu7Kw');
  });

  console.log('\n======================================================================');
  console.log(`📊 BATCH 4A EMULATOR SUITE: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
