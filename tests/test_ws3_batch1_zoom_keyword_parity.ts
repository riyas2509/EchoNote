/**
 * Workstream 3 — Keyword Intelligence — Batch 1:
 * Zoom Import Canonical Transcript & Keyword Parity Tests (Real Firestore Emulator)
 *
 * Covers all 10 required regression cases:
 *  1. Successful Zoom import publishes a canonical transcript version.
 *  2. Published transcript chunks hydrate and verify correctly.
 *  3. Keyword intelligence is generated and carries matching version/hash provenance.
 *  4. Detected-language metadata is preserved.
 *  5. Previous keyword intelligence is invalidated when a new transcript version is published.
 *  6. Extraction failure does not leave old keyword intelligence visible as current.
 *  7. Retry/idempotent completion does not publish conflicting versions or duplicate keyword results.
 *  8. Legacy transcription readers continue working (`transcriptions/{id}` + `recording.transcriptionId`).
 *  9. Recording freeze, lifecycle mismatch, or purge guard prevents unauthorized publication.
 * 10. Existing Zoom reservation and quota behavior remains intact.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import {
  checkZoomRecordingDuplicate,
  executeTranscriptionHandoff,
  importZoomRecording,
} from '../lib/zoomRecordingImportService.ts';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from '../lib/recordingLifecycleService.ts';
import {
  hydratePublishedTranscriptChunks,
  TranscriptHydrationError,
} from '../lib/transcriptChunkService.ts';
import { hasValidRecordingKeywordProvenance } from '../lib/keywordProvenance.ts';
import {
  deriveReservationKey,
  MemoryTranscriptionReservationStore,
} from '../lib/transcriptionReservationService.ts';
import { LRUCacheRateLimitStore } from '../middleware/runtimeLimiter.ts';
import type { TranscriptChunkDocument, TranscriptVersionMetadata } from '../types.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

async function clearEmulatorCollections(db: any, names: string[]) {
  for (const name of names) {
    const snap = await db.collection(name).get();
    for (const doc of snap.docs) {
      const subCols = await doc.ref.listCollections();
      for (const sub of subCols) {
        const subSnap = await sub.get();
        for (const sDoc of subSnap.docs) {
          const nestedCols = await sDoc.ref.listCollections();
          for (const nested of nestedCols) {
            const nestedSnap = await nested.get();
            for (const nDoc of nestedSnap.docs) {
              await nDoc.ref.delete();
            }
          }
          await sDoc.ref.delete();
        }
      }
      await doc.ref.delete();
    }
  }
}

function createMockStorage() {
  const files = new Map<string, { buffer: Buffer; metadata: Record<string, any> }>();
  return {
    name: 'mock-zoom-parity-bucket',
    file: (filePath: string) => ({
      save: async (buf: Buffer, opts?: { metadata?: Record<string, any> }) => {
        files.set(filePath, { buffer: Buffer.from(buf), metadata: opts?.metadata || {} });
      },
      download: async (): Promise<[Buffer]> => {
        const entry = files.get(filePath);
        if (!entry) throw new Error(`Mock file not found: ${filePath}`);
        return [entry.buffer];
      },
      exists: async (): Promise<[boolean]> => [files.has(filePath)],
      getMetadata: async (): Promise<[any]> => {
        const entry = files.get(filePath);
        if (!entry) throw new Error(`Mock file not found: ${filePath}`);
        return [{
          name: filePath,
          size: String(entry.buffer.length),
          generation: '1001',
          metadata: entry.metadata?.metadata || {},
        }];
      },
      delete: async () => {
        files.delete(filePath);
      },
    }),
  };
}

function createMockQuotaTracker() {
  let reserveCalls = 0;
  let settleCalls = 0;
  let releaseCalls = 0;
  const service = {
    reserveQuota: async (p: any) => {
      reserveCalls++;
      return {
        success: true,
        reservationId: p.reservationId,
        operationId: `op_${crypto.randomUUID()}`,
      };
    },
    startInference: async (p: any) => ({
      success: true,
      operationId: p.operationId,
      inferenceOperationId: p.inferenceOperationId || `inf_${crypto.randomUUID()}`,
    }),
    heartbeatInference: async () => ({ success: true }),
    settleQuota: async () => {
      settleCalls++;
      return { success: true, billedMinutes: 1 };
    },
    releaseQuota: async () => {
      releaseCalls++;
      return { success: true };
    },
    recordLateCompletionEvidence: async () => ({ success: true }),
  };
  return {
    service: service as any,
    getCounts: () => ({ reserveCalls, settleCalls, releaseCalls }),
  };
}

async function runTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Firestore emulator JAR not found at ${DEFAULT_JAR_PATH}`);
  }

  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;
  process.env.GCLOUD_PROJECT = DEMO_PROJECT_ID;
  process.env.GOOGLE_CLOUD_PROJECT = DEMO_PROJECT_ID;

  const emulator = await startLocalEmulator();
  let app: any;
  let passed = 0;

  try {
    app = admin.initializeApp(
      { projectId: DEMO_PROJECT_ID },
      `ws3-zoom-parity-${Date.now()}`
    );
    const db = app.firestore();

    const collectionsToClear = [
      'users',
      'recordings',
      'transcriptions',
      'zoom_import_jobs',
      'meetingSessions',
      'meetingProvenanceManifests',
      RECORDING_PURGE_GUARDS_COLLECTION,
    ];

    const audioBytes = Buffer.from('mock-zoom-audio-bytes-for-canonical-parity-v1');
    const audioHash = crypto.createHash('sha256').update(audioBytes).digest('hex');

    process.env.ZOOM_ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID || 'mock_zoom_account_id';
    process.env.ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID || 'mock_zoom_client_id';
    process.env.ZOOM_CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET || 'mock_zoom_client_secret';

    const mockFetch = async (url: string) => {
      if (String(url).includes('/oauth/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'mock_zoom_access_token', expires_in: 3600 }),
        } as any;
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([
          ['content-type', 'audio/mp4'],
          ['content-length', String(audioBytes.length)],
        ]),
        arrayBuffer: async () =>
          audioBytes.buffer.slice(audioBytes.byteOffset, audioBytes.byteOffset + audioBytes.byteLength),
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () => {
                if (!sent) {
                  sent = true;
                  return { done: false, value: new Uint8Array(audioBytes) };
                }
                return { done: true, value: undefined };
              },
            };
          },
        },
      } as any;
    };

    // =========================================================================
    // Cases 1, 2, 3, 4, 8, 10:
    // Full Zoom import -> canonical transcriptVersions/1 + chunks + keywordIntelligence
    // + detectedLanguage + legacy transcriptions/{id} + reservation & quota intact
    // =========================================================================
    await clearEmulatorCollections(db, collectionsToClear);
    await db.collection('users').doc('user_zoom_parity').set({
      email: 'zoom-parity@echonote.test',
    });

    const storage1 = createMockStorage();
    const reservationStore1 = new MemoryTranscriptionReservationStore();
    const rateLimiter1 = new LRUCacheRateLimitStore();
    const quota1 = createMockQuotaTracker();
    let aiCalls1 = 0;

    const canonicalAiClient = {
      models: {
        generateContent: async () => {
          aiCalls1++;
          return {
            text: JSON.stringify({
              transcript: [
                {
                  speaker: 'Speaker A',
                  text: 'We must finalize the Kubernetes deployment and latency budget today.',
                  startTime: 0,
                  endTime: 6,
                },
                {
                  speaker: 'Speaker B',
                  text: 'Agreed, the Kubernetes deployment needs zero-downtime rollout.',
                  startTime: 6,
                  endTime: 12,
                },
              ],
              qualityScore: 94,
              summary: {
                mainTopic: 'Kubernetes deployment readiness',
                keyPoints: ['Latency budget review', 'Zero-downtime rollout'],
                decisions: ['Proceed with Kubernetes deployment'],
                actionItems: ['Verify latency budget in staging'],
              },
              detectedLanguage: 'English',
              keywordCandidates: [
                { keyword: 'Kubernetes deployment', category: 'technical', relevanceScore: 0.96 },
                { keyword: 'latency budget', category: 'metric', relevanceScore: 0.88 },
                { keyword: 'hallucinated term', category: 'topic', relevanceScore: 0.99 },
              ],
            }),
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
          };
        },
      },
    };

    const importRes = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_parity_1',
        meetingInstanceUuid: 'inst_parity_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_parity_1', downloadUrl: 'https://zoom.us/rec/download/parity1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: mockFetch,
        customStorageBucket: storage1,
        customReservationStore: reservationStore1,
        customRateLimiterStore: rateLimiter1,
        customAiClient: canonicalAiClient,
        audioDurationProber: async () => ({ durationSeconds: 45, source: 'mock' } as any),
        quotaService: quota1.service,
      }
    );

    assert.equal(importRes.status, 'completed');
    assert.ok(importRes.recordingId);
    assert.ok(importRes.transcriptionId);
    assert.equal(aiCalls1, 1);

    const recId = importRes.recordingId!;
    const trnId = importRes.transcriptionId!;

    // 1. Canonical transcript version published
    const recSnap = await db.collection('recordings').doc(recId).get();
    assert.equal(recSnap.exists, true);
    const recData = recSnap.data()!;
    assert.equal(recData.activeTranscriptVersion, 1);
    assert.equal(recData.contentHash, audioHash);
    assert.equal(recData.status, 'completed');

    const versionSnap = await db
      .collection('recordings')
      .doc(recId)
      .collection('transcriptVersions')
      .doc('1')
      .get();
    assert.equal(versionSnap.exists, true);
    const versionMeta = versionSnap.data() as TranscriptVersionMetadata;
    assert.equal(versionMeta.published, true);
    assert.equal(versionMeta.version, 1);
    assert.equal(versionMeta.segmentCount, 2);
    assert.equal(versionMeta.contentHash, audioHash);

    // 2. Published transcript chunks hydrate and verify correctly
    const hydrated = await hydratePublishedTranscriptChunks({
      recordingId: recId,
      versionMetadata: versionMeta,
      expectedVersion: 1,
      allowEmpty: false,
      getChunk: async (rId, ver, idx) => {
        const snap = await db
          .collection('recordings')
          .doc(rId)
          .collection('transcriptVersions')
          .doc(String(ver))
          .collection('chunks')
          .doc(String(idx))
          .get();
        return snap.exists ? (snap.data() as TranscriptChunkDocument) : null;
      },
    });
    assert.equal(hydrated.segments.length, 2);
    assert.equal(hydrated.segments[0].speaker, 'Speaker A');
    assert.ok(hydrated.segments[1].text.includes('Kubernetes deployment'));

    // 3. Keyword intelligence generated with deterministic counts & matching version/hash provenance
    assert.equal(recData.keywordAnalysisStatus, 'completed');
    assert.ok(recData.keywordIntelligence);
    assert.equal(recData.keywordIntelligence.transcriptVersion, 1);
    assert.equal(recData.keywordIntelligence.contentHash, audioHash);
    assert.equal(
      hasValidRecordingKeywordProvenance({
        keywordIntelligence: recData.keywordIntelligence,
        keywordAnalysisStatus: recData.keywordAnalysisStatus,
        activeTranscriptVersion: recData.activeTranscriptVersion,
        contentHash: recData.contentHash,
      }),
      true
    );
    const k8sKw = recData.keywordIntelligence.keywords.find(
      (k: any) => k.normalizedKeyword === 'kubernetes deployment'
    );
    const hallucinatedKw = recData.keywordIntelligence.keywords.find(
      (k: any) => k.normalizedKeyword === 'hallucinated term'
    );
    assert.equal(k8sKw?.frequency, 2);
    assert.equal(hallucinatedKw?.frequency, 0);

    // 4. Detected-language metadata preserved across recording, version, and legacy doc;
    //    keywordIntelligence.language holds validated BCP47 tag or 'und' for human-readable labels
    assert.equal(recData.sourceLanguage, 'English');
    assert.equal(versionMeta.sourceLanguage, 'English');
    assert.equal(recData.keywordIntelligence.language, 'und');

    // 8. Legacy transcription readers continue working
    assert.equal(recData.transcriptionId, trnId);
    const trnSnap = await db.collection('transcriptions').doc(trnId).get();
    assert.equal(trnSnap.exists, true);
    const trnData = trnSnap.data()!;
    assert.equal(trnData.recordingId, recId);
    assert.equal(trnData.detectedLanguage, 'English');
    assert.equal(trnData.segments.length, 2);
    assert.equal(trnData.summary, 'Kubernetes deployment readiness');

    // 10. Reservation and quota behavior intact (single charge, finalized)
    const qCounts = quota1.getCounts();
    assert.equal(qCounts.reserveCalls, 1);
    assert.equal(qCounts.settleCalls, 1);
    assert.equal(qCounts.releaseCalls, 0);
    const resId = deriveReservationKey('user_zoom_parity', audioHash);
    const storedRes = (reservationStore1 as any).records.get(resId);
    assert.equal(storedRes?.status, 'completed');
    assert.equal(storedRes?.metadata?.transcriptionId, trnId);

    console.log('  PASS: Cases 1, 2, 3, 4, 8, 10 (Canonical publication, chunks, provenance, language, legacy dual-write, reservation/quota)');
    passed += 6;

    // =========================================================================
    // Case 7: Retry / idempotent completion does not publish v2 or duplicate keywords
    // =========================================================================
    const replayRes = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_parity_1',
        meetingInstanceUuid: 'inst_parity_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_parity_1', downloadUrl: 'https://zoom.us/rec/download/parity1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: mockFetch,
        customStorageBucket: storage1,
        customReservationStore: reservationStore1,
        customRateLimiterStore: rateLimiter1,
        customAiClient: canonicalAiClient,
        audioDurationProber: async () => ({ durationSeconds: 45, source: 'mock' } as any),
        quotaService: quota1.service,
      }
    );
    assert.equal(replayRes.status, 'completed');
    assert.equal(replayRes.transcriptionId, trnId);
    assert.equal(aiCalls1, 1); // No duplicate AI call
    const recAfterReplay = (await db.collection('recordings').doc(recId).get()).data()!;
    assert.equal(recAfterReplay.activeTranscriptVersion, 1);
    const v2Snap = await db.collection('recordings').doc(recId).collection('transcriptVersions').doc('2').get();
    assert.equal(v2Snap.exists, false);
    console.log('  PASS: Case 7 (Idempotent replay preserves v1 and avoids duplicate AI/keyword writes)');
    passed++;

    // =========================================================================
    // Case 5 & Case 6: New transcript version invalidates old keywords;
    // extraction failure clears old keywordIntelligence instead of retaining stale data
    // =========================================================================
    const v2Audio = Buffer.from('mock-zoom-audio-bytes-v2-replacement');
    const v2Hash = crypto.createHash('sha256').update(v2Audio).digest('hex');

    // Publish v2 with new keywords -> old v1 keywords replaced
    await executeTranscriptionHandoff(
      db,
      v2Audio,
      'audio/mp4',
      recId,
      'user_zoom_parity',
      importRes.sessionId!,
      importRes.manifestId!,
      undefined,
      {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              transcript: [
                {
                  speaker: 'Speaker A',
                  text: 'Terraform state migration is now complete.',
                  startTime: 0,
                  endTime: 5,
                },
              ],
              qualityScore: 92,
              summary: {
                mainTopic: 'Terraform migration',
                keyPoints: [],
                decisions: [],
                actionItems: [],
              },
              detectedLanguage: 'English',
              keywordCandidates: [
                { keyword: 'Terraform state', category: 'technical', relevanceScore: 0.95 },
              ],
            }),
          }),
        },
      },
      { expectedLifecycleId: recData.lifecycleId, contentHash: v2Hash }
    );

    const recV2 = (await db.collection('recordings').doc(recId).get()).data()!;
    assert.equal(recV2.activeTranscriptVersion, 2);
    assert.equal(recV2.contentHash, v2Hash);
    assert.equal(recV2.keywordAnalysisStatus, 'completed');
    assert.equal(recV2.keywordIntelligence.transcriptVersion, 2);
    assert.equal(recV2.keywordIntelligence.contentHash, v2Hash);
    assert.equal(
      recV2.keywordIntelligence.keywords.some((k: any) => k.normalizedKeyword === 'kubernetes deployment'),
      false
    );
    assert.equal(
      recV2.keywordIntelligence.keywords.some((k: any) => k.normalizedKeyword === 'terraform state'),
      true
    );
    console.log('  PASS: Case 5 (Publishing v2 invalidates v1 keywordIntelligence and replaces with v2)');
    passed++;

    // =========================================================================
    // Case 6: Genuine keyword extraction failure on v3 after valid v2
    //   - Canonical transcript v3 is published (non-fatal extraction failure contract)
    //   - Old v2 keywordIntelligence is deleted (not left visible as current)
    //   - keywordAnalysisStatus is 'failed' with sanitized error diagnostic
    // =========================================================================
    const v3Audio = Buffer.from('mock-zoom-audio-bytes-v3-extraction-fail');
    const v3Hash = crypto.createHash('sha256').update(v3Audio).digest('hex');

    await executeTranscriptionHandoff(
      db,
      v3Audio,
      'audio/mp4',
      recId,
      'user_zoom_parity',
      importRes.sessionId!,
      importRes.manifestId!,
      undefined,
      {
        models: {
          generateContent: async () => ({
            data: {
              transcript: [
                {
                  speaker: 'Speaker A',
                  text: 'Canonical v3 transcript segment whose keyword extraction fails.',
                  startTime: 0,
                  endTime: 4,
                },
              ],
              qualityScore: 85,
              summary: { mainTopic: 'v3', keyPoints: [], decisions: [], actionItems: [] },
              detectedLanguage: 'English',
              keywordCandidates: [
                { keyword: 'keyword extraction', category: 'technical', relevanceScore: 0.9 },
              ],
            },
          }),
        },
      },
      {
        expectedLifecycleId: recData.lifecycleId,
        contentHash: v3Hash,
        extractKeywordsFn: () => {
          const err: any = new Error(
            ['Simulated deterministic keyword extraction failure apiKey=', 'AIza', '0'.repeat(35)].join('')
          );
          err.code = 'SIMULATED_EXTRACTION_FAILURE';
          throw err;
        },
      }
    );

    const recV3 = (await db.collection('recordings').doc(recId).get()).data()!;
    assert.equal(recV3.activeTranscriptVersion, 3);
    assert.equal(recV3.contentHash, v3Hash);
    assert.equal(recV3.keywordAnalysisStatus, 'failed');
    assert.equal(recV3.keywordIntelligence, undefined);
    assert.equal(recV3.keywordAnalysis?.status, 'failed');
    assert.equal(recV3.keywordAnalysis?.errorCode, 'SIMULATED_EXTRACTION_FAILURE');
    assert.equal(String(recV3.keywordAnalysis?.errorMessage || '').includes('AIza'), false);
    assert.equal(
      hasValidRecordingKeywordProvenance({
        keywordIntelligence: recV3.keywordIntelligence,
        keywordAnalysisStatus: recV3.keywordAnalysisStatus,
        activeTranscriptVersion: recV3.activeTranscriptVersion,
        contentHash: recV3.contentHash,
      }),
      false
    );
    const v3MetaSnap = await db
      .collection('recordings')
      .doc(recId)
      .collection('transcriptVersions')
      .doc('3')
      .get();
    assert.equal(v3MetaSnap.exists, true);
    assert.equal(v3MetaSnap.data()?.published, true);
    console.log('  PASS: Case 6 (Genuine keyword extraction failure clears v2 keywords and persists failed diagnostic while preserving v3 transcript)');
    passed++;

    // =========================================================================
    // Case 6b: Canonical publication failure does NOT mark recording completed
    //   and does NOT write legacy transcriptions/{id}; retry completes cleanly
    // =========================================================================
    const pubFailAudio = Buffer.from('mock-zoom-audio-bytes-pub-fail-retry-v1');
    const pubFailHash = crypto.createHash('sha256').update(pubFailAudio).digest('hex');
    const pubFailFetch = async (url: string) => {
      if (String(url).includes('/oauth/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'mock_zoom_access_token', expires_in: 3600 }),
        } as any;
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([
          ['content-type', 'audio/mp4'],
          ['content-length', String(pubFailAudio.length)],
        ]),
        arrayBuffer: async () =>
          pubFailAudio.buffer.slice(pubFailAudio.byteOffset, pubFailAudio.byteOffset + pubFailAudio.byteLength),
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () => {
                if (!sent) {
                  sent = true;
                  return { done: false, value: new Uint8Array(pubFailAudio) };
                }
                return { done: true, value: undefined };
              },
            };
          },
        },
      } as any;
    };

    // Wrap db.runTransaction to fail once transiently when publishManualTranscriptVersion
    // attempts to write transcriptVersions/1.
    let failTranscriptVersionWriteOnce = true;
    const transientFailDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'runTransaction') {
          return async (updateFn: (tx: any) => Promise<any>) => {
            return target.runTransaction(async (tx: any) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === 'set') {
                    return (ref: any, data: any, opts?: any) => {
                      if (
                        failTranscriptVersionWriteOnce &&
                        typeof ref?.path === 'string' &&
                        ref.path.includes('/transcriptVersions/')
                      ) {
                        failTranscriptVersionWriteOnce = false;
                        throw new Error('GEMINI_503_SERVICE_UNAVAILABLE: Simulated transient canonical publication failure');
                      }
                      return txTarget.set(ref, data, opts);
                    };
                  }
                  const val = Reflect.get(txTarget, txProp, txReceiver);
                  return typeof val === 'function' ? val.bind(txTarget) : val;
                },
              });
              return updateFn(wrappedTx);
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const pubFailStorage = createMockStorage();
    const pubFailReservation = new MemoryTranscriptionReservationStore();
    const pubFailLimiter = new LRUCacheRateLimitStore();
    const pubFailQuota = createMockQuotaTracker();

    const failAttempt = await importZoomRecording(
      transientFailDb,
      {
        externalMeetingId: 'mtg_pub_fail_1',
        meetingInstanceUuid: 'inst_pub_fail_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_pub_fail_1', downloadUrl: 'https://zoom.us/rec/download/pubfail1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: pubFailFetch,
        customStorageBucket: pubFailStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: pubFailLimiter,
        customAiClient: canonicalAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: pubFailQuota.service,
      }
    );

    assert.equal(failAttempt.status, 'failed');
    assert.equal(failAttempt.isRetryable, true);
    const failedJobSnap = await db.collection('zoom_import_jobs').doc(failAttempt.jobId).get();
    const failedRecId = failedJobSnap.data()!.recordingId as string;
    const failedRecData = (await db.collection('recordings').doc(failedRecId).get()).data()!;
    assert.notEqual(failedRecData.status, 'completed');
    assert.equal(failedRecData.activeTranscriptVersion, undefined);
    assert.equal(failedRecData.transcriptionId, undefined);
    const failedVersions = await db.collection('recordings').doc(failedRecId).collection('transcriptVersions').get();
    assert.equal(failedVersions.empty, true);
    const failedTrans = await db.collection('transcriptions').where('recordingId', '==', failedRecId).get();
    assert.equal(failedTrans.empty, true);

    // Retry the failed Zoom import -> succeeds and publishes exactly 1 canonical version & 1 legacy transcription
    const retryAttempt = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_pub_fail_1',
        meetingInstanceUuid: 'inst_pub_fail_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_pub_fail_1', downloadUrl: 'https://zoom.us/rec/download/pubfail1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: pubFailFetch,
        customStorageBucket: pubFailStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: pubFailLimiter,
        customAiClient: canonicalAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: pubFailQuota.service,
      }
    );

    assert.equal(retryAttempt.status, 'completed');
    assert.ok(retryAttempt.transcriptionId);
    const retriedRecData = (await db.collection('recordings').doc(failedRecId).get()).data()!;
    assert.equal(retriedRecData.status, 'completed');
    assert.equal(retriedRecData.activeTranscriptVersion, 1);
    assert.equal(retriedRecData.contentHash, pubFailHash);
    assert.equal(retriedRecData.keywordAnalysisStatus, 'completed');
    assert.equal(retriedRecData.keywordIntelligence?.transcriptVersion, 1);
    const retriedVersions = await db.collection('recordings').doc(failedRecId).collection('transcriptVersions').get();
    assert.equal(retriedVersions.size, 1);
    const retriedTrans = await db.collection('transcriptions').where('recordingId', '==', failedRecId).get();
    assert.equal(retriedTrans.size, 1);
    console.log('  PASS: Case 6b (Canonical publication failure leaves recording incomplete with 0 transcriptions; retry publishes v1 cleanly)');
    passed++;

    // =========================================================================
    // Case 9: Recording freeze, lifecycle mismatch, and purge guard fail closed
    // =========================================================================
    const frozenRecId = 'rec_zoom_frozen_parity';
    const frozenLifecycleId = generateLifecycleId();
    await db.collection('recordings').doc(frozenRecId).set({
      id: frozenRecId,
      userId: 'user_zoom_parity',
      lifecycleId: frozenLifecycleId,
      status: 'processing',
      fileName: 'frozen.m4a',
      mimeType: 'audio/mp4',
      createdAt: new Date().toISOString(),
    });

    // 9a: Lifecycle mismatch rejected before writing transcriptions or transcriptVersions
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          audioBytes,
          'audio/mp4',
          frozenRecId,
          'user_zoom_parity',
          'sess_frozen',
          'man_frozen',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: generateLifecycleId(), contentHash: audioHash }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_MISMATCH'
    );
    const frozenVersionsAfterMismatch = await db
      .collection('recordings')
      .doc(frozenRecId)
      .collection('transcriptVersions')
      .get();
    assert.equal(frozenVersionsAfterMismatch.empty, true);

    // 9b: Freeze recording via freezeRecordingLifecycleForDeletion -> rejected with RECORDING_FROZEN
    await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: frozenRecId,
      expectedLifecycleId: frozenLifecycleId,
      actorId: 'user_zoom_parity',
      reason: 'test_freeze',
    });

    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          audioBytes,
          'audio/mp4',
          frozenRecId,
          'user_zoom_parity',
          'sess_frozen',
          'man_frozen',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: frozenLifecycleId, contentHash: audioHash }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
    );
    const frozenVersionsAfterFreeze = await db
      .collection('recordings')
      .doc(frozenRecId)
      .collection('transcriptVersions')
      .get();
    assert.equal(frozenVersionsAfterFreeze.empty, true);
    const frozenTransSnap = await db
      .collection('transcriptions')
      .where('recordingId', '==', frozenRecId)
      .get();
    assert.equal(frozenTransSnap.empty, true);

    console.log('  PASS: Case 9 (Lifecycle mismatch and purge freeze fail closed with zero writes)');
    passed++;

    // =========================================================================
    // Case A — Failure AFTER canonical publication, BEFORE legacy transcriptions/{id}
    //   - Retry reuses v1 without calling AI or publishing v2
    //   - Exactly 1 transcriptVersion, 1 chunk set, 1 legacy transcription doc
    // =========================================================================
    const postPubAudio = Buffer.from('mock-zoom-audio-bytes-post-pub-recovery-v1');
    const postPubHash = crypto.createHash('sha256').update(postPubAudio).digest('hex');
    const postPubFetch = async (url: string) => {
      if (String(url).includes('/oauth/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'mock_zoom_access_token', expires_in: 3600 }),
        } as any;
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([
          ['content-type', 'audio/mp4'],
          ['content-length', String(postPubAudio.length)],
        ]),
        arrayBuffer: async () =>
          postPubAudio.buffer.slice(postPubAudio.byteOffset, postPubAudio.byteOffset + postPubAudio.byteLength),
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () => {
                if (!sent) {
                  sent = true;
                  return { done: false, value: new Uint8Array(postPubAudio) };
                }
                return { done: true, value: undefined };
              },
            };
          },
        },
      } as any;
    };

    let postPubAiCalls = 0;
    const postPubAiClient = {
      models: {
        generateContent: async () => {
          postPubAiCalls++;
          return canonicalAiClient.models.generateContent();
        },
      },
    };

    let failLegacyTxOnce = true;
    const legacyFailDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'runTransaction') {
          return async (updateFn: (tx: any) => Promise<any>) => {
            return target.runTransaction(async (tx: any) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === 'set') {
                    return (ref: any, data: any, opts?: any) => {
                      if (
                        failLegacyTxOnce &&
                        typeof ref?.path === 'string' &&
                        ref.path.startsWith('transcriptions/')
                      ) {
                        failLegacyTxOnce = false;
                        throw new Error('GEMINI_503_SERVICE_UNAVAILABLE: Simulated failure in legacy transcription transaction');
                      }
                      return txTarget.set(ref, data, opts);
                    };
                  }
                  const val = Reflect.get(txTarget, txProp, txReceiver);
                  return typeof val === 'function' ? val.bind(txTarget) : val;
                },
              });
              return updateFn(wrappedTx);
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const postPubStorage = createMockStorage();
    const postPubLimiter = new LRUCacheRateLimitStore();
    const postPubQuota = createMockQuotaTracker();

    const postPubFailRes = await importZoomRecording(
      legacyFailDb,
      {
        externalMeetingId: 'mtg_post_pub_1',
        meetingInstanceUuid: 'inst_post_pub_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_post_pub_1', downloadUrl: 'https://zoom.us/rec/download/postpub1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: postPubFetch,
        customStorageBucket: postPubStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: postPubLimiter,
        customAiClient: postPubAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: postPubQuota.service,
      }
    );

    assert.equal(postPubFailRes.status, 'failed');
    assert.equal(postPubFailRes.isRetryable, true);
    assert.equal(postPubAiCalls, 1);

    const postPubJobData = (await db.collection('zoom_import_jobs').doc(postPubFailRes.jobId).get()).data()!;
    const postPubRecId = postPubJobData.recordingId as string;
    const postPubRecAfterFail = (await db.collection('recordings').doc(postPubRecId).get()).data()!;
    assert.equal(postPubRecAfterFail.activeTranscriptVersion, 1);
    assert.equal(postPubRecAfterFail.contentHash, postPubHash);
    assert.equal(postPubRecAfterFail.keywordAnalysisStatus, 'completed');
    assert.equal(postPubRecAfterFail.transcriptionId, undefined);
    const postPubTransAfterFail = await db.collection('transcriptions').where('recordingId', '==', postPubRecId).get();
    assert.equal(postPubTransAfterFail.empty, true);

    // Retry -> must reuse canonical v1 WITHOUT calling AI again or creating v2
    const postPubRetryRes = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_post_pub_1',
        meetingInstanceUuid: 'inst_post_pub_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_post_pub_1', downloadUrl: 'https://zoom.us/rec/download/postpub1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: postPubFetch,
        customStorageBucket: postPubStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: postPubLimiter,
        customAiClient: postPubAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: postPubQuota.service,
      }
    );

    assert.equal(postPubRetryRes.status, 'completed');
    assert.ok(postPubRetryRes.transcriptionId);
    assert.equal(postPubAiCalls, 1); // Zero extra Gemini calls on recovery!

    const postPubRecAfterRetry = (await db.collection('recordings').doc(postPubRecId).get()).data()!;
    assert.equal(postPubRecAfterRetry.activeTranscriptVersion, 1);
    assert.equal(postPubRecAfterRetry.contentHash, postPubHash);
    assert.equal(postPubRecAfterRetry.transcriptionId, postPubRetryRes.transcriptionId);
    assert.equal(postPubRecAfterRetry.keywordAnalysisStatus, 'completed');
    assert.equal(postPubRecAfterRetry.keywordIntelligence?.transcriptVersion, 1);
    assert.equal(postPubRecAfterRetry.keywordIntelligence?.contentHash, postPubHash);
    assert.equal(
      hasValidRecordingKeywordProvenance({
        keywordIntelligence: postPubRecAfterRetry.keywordIntelligence,
        keywordAnalysisStatus: postPubRecAfterRetry.keywordAnalysisStatus,
        activeTranscriptVersion: postPubRecAfterRetry.activeTranscriptVersion,
        contentHash: postPubRecAfterRetry.contentHash,
      }),
      true
    );

    const postPubVersions = await db.collection('recordings').doc(postPubRecId).collection('transcriptVersions').get();
    assert.equal(postPubVersions.size, 1);
    const postPubChunks = await db
      .collection('recordings')
      .doc(postPubRecId)
      .collection('transcriptVersions')
      .doc('1')
      .collection('chunks')
      .get();
    assert.equal(postPubChunks.size, 1);
    const postPubTrans = await db.collection('transcriptions').where('recordingId', '==', postPubRecId).get();
    assert.equal(postPubTrans.size, 1);

    // Repeated retry -> idempotent, still 1 version & 1 legacy transcription
    const postPubSecondRetry = await importZoomRecording(
      db,
      {
        externalMeetingId: 'mtg_post_pub_1',
        meetingInstanceUuid: 'inst_post_pub_1',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_post_pub_1', downloadUrl: 'https://zoom.us/rec/download/postpub1', fileType: 'M4A' },
        ],
      },
      {
        customFetch: postPubFetch,
        customStorageBucket: postPubStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: postPubLimiter,
        customAiClient: postPubAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: postPubQuota.service,
      }
    );
    assert.equal(postPubSecondRetry.status, 'completed');
    assert.equal(postPubSecondRetry.transcriptionId, postPubRetryRes.transcriptionId);
    assert.equal(postPubAiCalls, 1);
    assert.equal((await db.collection('recordings').doc(postPubRecId).collection('transcriptVersions').get()).size, 1);
    assert.equal((await db.collection('transcriptions').where('recordingId', '==', postPubRecId).get()).size, 1);
    console.log('  PASS: Case A (Failure after canonical publication recovers v1 cleanly without v2 or duplicate transcriptions)');
    passed++;

    // =========================================================================
    // Case B — Resumed-job authoritative hash ordering
    //   - Resumed `stored` job with no buffer in memory downloads from storage,
    //     computes SHA-256 before duplicate check, and never uses jobId/fileId
    // =========================================================================
    const resumedAudioBytes = postPubAudio; // matches postPubHash already completed for user_zoom_parity
    const resumedJobId = 'zoom_imp_inst_resumed_b_file_resumed_b';
    const resumedRecId = 'rec_zoom_resumed_b';
    const resumedLifecycleId = generateLifecycleId();
    const resumedStoragePath = `recordings/user_zoom_parity/${resumedRecId}/zoom_mtg_resumed_b_file_resumed_b.m4a`;
    const resumedStorage = createMockStorage();
    await resumedStorage.file(resumedStoragePath).save(resumedAudioBytes, {
      metadata: {
        metadata: {
          writerId: `zoom_writer_${resumedJobId}`,
          recordingId: resumedRecId,
          lifecycleId: resumedLifecycleId,
        },
      },
    });

    await db.collection('recordings').doc(resumedRecId).set({
      id: resumedRecId,
      userId: 'user_zoom_parity',
      lifecycleId: resumedLifecycleId,
      status: 'processing',
      provider: 'zoom',
      fileName: 'zoom_mtg_resumed_b_file_resumed_b.m4a',
      mimeType: 'audio/mp4',
      storagePath: resumedStoragePath,
      createdAt: new Date().toISOString(),
    });
    await db.collection('zoom_import_jobs').doc(resumedJobId).set({
      jobId: resumedJobId,
      id: resumedJobId,
      externalMeetingId: 'mtg_resumed_b',
      meetingInstanceUuid: 'inst_resumed_b',
      recordingFileId: 'file_resumed_b',
      hostEmail: 'zoom-parity@echonote.test',
      userId: 'user_zoom_parity',
      recordingId: resumedRecId,
      recordingLifecycleId: resumedLifecycleId,
      sessionId: 'sess_resumed_b',
      manifestId: 'man_resumed_b',
      storagePath: resumedStoragePath,
      writerId: `zoom_writer_${resumedJobId}`,
      fileName: 'zoom_mtg_resumed_b_file_resumed_b.m4a',
      mimeType: 'audio/mp4',
      fileSizeBytes: resumedAudioBytes.length,
      status: 'stored',
      attempts: 1,
      maxAttempts: 5,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const seenDuplicateQueryHashes: string[] = [];
    const wrapQuery = (q: any): any =>
      new Proxy(q, {
        get(qTarget, qProp) {
          if (qProp === 'where') {
            return (field: string, op: string, val: any) => {
              if (field === 'contentHash') {
                seenDuplicateQueryHashes.push(String(val));
              }
              return wrapQuery(qTarget.where(field, op, val));
            };
          }
          const v = Reflect.get(qTarget, qProp);
          return typeof v === 'function' ? v.bind(qTarget) : v;
        },
      });
    const hashSpyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'collection') {
          return (colName: string) => {
            const col = target.collection(colName);
            return colName === 'recordings' ? wrapQuery(col) : col;
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const resumedRes = await importZoomRecording(
      hashSpyDb,
      {
        externalMeetingId: 'mtg_resumed_b',
        meetingInstanceUuid: 'inst_resumed_b',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_resumed_b', downloadUrl: 'https://zoom.us/rec/download/resumed_b', fileType: 'M4A' },
        ],
      },
      {
        customFetch: async () => {
          throw new Error('UNEXPECTED_DOWNLOAD_ON_RESUMED_STORED_JOB');
        },
        customStorageBucket: resumedStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: postPubLimiter,
        customAiClient: postPubAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: postPubQuota.service,
      }
    );

    assert.equal(resumedRes.status, 'completed');
    assert.equal(resumedRes.transcriptionId, postPubRetryRes.transcriptionId);
    assert.equal(postPubAiCalls, 1); // Duplicate detected using real SHA-256 hash!
    assert.deepEqual(seenDuplicateQueryHashes, [postPubHash]);
    assert.equal(seenDuplicateQueryHashes.includes(resumedJobId), false);
    assert.equal(seenDuplicateQueryHashes.includes('file_resumed_b'), false);
    const resumedRecData = (await db.collection('recordings').doc(resumedRecId).get()).data()!;
    assert.equal(resumedRecData.contentHash, postPubHash);
    assert.notEqual(resumedRecData.contentHash, resumedJobId);
    assert.notEqual(resumedRecData.contentHash, 'file_resumed_b');
    console.log('  PASS: Case B (Resumed stored job hashes downloaded bytes before duplicate detection and persists authoritative SHA-256)');
    passed++;

    // =========================================================================
    // Case C — Recovery safety (lifecycle mismatch, missing chunks, purge freeze)
    // =========================================================================
    const safeRec2Id = 'rec_zoom_recovery_safety_2';
    const safeLifecycle2Id = generateLifecycleId();
    await db.collection('recordings').doc(safeRec2Id).set({
      id: safeRec2Id,
      userId: 'user_zoom_parity',
      lifecycleId: safeLifecycle2Id,
      status: 'processing',
      activeTranscriptVersion: 1,
      contentHash: postPubHash,
      fileName: 'safe2.m4a',
      mimeType: 'audio/mp4',
      createdAt: new Date().toISOString(),
    });
    await db
      .collection('recordings')
      .doc(safeRec2Id)
      .collection('transcriptVersions')
      .doc('1')
      .set({
        version: 1,
        recordingId: safeRec2Id,
        recordingLifecycleId: safeLifecycle2Id,
        userId: 'user_zoom_parity',
        storageMode: 'chunked_v2',
        segmentCount: 2,
        chunkCount: 1,
        totalBytes: 100,
        createdAt: new Date().toISOString(),
        createdBy: 'user_zoom_parity',
        contentHash: postPubHash,
        published: true,
      });
    // Note: chunks/0 is intentionally missing!

    // C1: Missing canonical chunk fails closed with TranscriptHydrationError and writes 0 transcriptions
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          safeRec2Id,
          'user_zoom_parity',
          'sess_safe2',
          'man_safe2',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: safeLifecycle2Id, contentHash: postPubHash }
        ),
      (err: any) => err instanceof TranscriptHydrationError
    );
    assert.equal((await db.collection('transcriptions').where('recordingId', '==', safeRec2Id).get()).empty, true);

    // C2: Mismatched lifecycle fails closed
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          safeRec2Id,
          'user_zoom_parity',
          'sess_safe2',
          'man_safe2',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: generateLifecycleId(), contentHash: postPubHash }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_MISMATCH'
    );

    // C3: Purge freeze blocks recovery and legacy linking
    await freezeRecordingLifecycleForDeletion({
      db,
      recordingId: safeRec2Id,
      expectedLifecycleId: safeLifecycle2Id,
      actorId: 'user_zoom_parity',
      reason: 'case_c_freeze',
    });
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          safeRec2Id,
          'user_zoom_parity',
          'sess_safe2',
          'man_safe2',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: safeLifecycle2Id, contentHash: postPubHash }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'RECORDING_FROZEN'
    );
    assert.equal((await db.collection('transcriptions').where('recordingId', '==', safeRec2Id).get()).empty, true);
    console.log('  PASS: Case C (Missing chunks, lifecycle mismatch, and purge freeze fail closed during recovery)');
    passed++;

    // =========================================================================
    // Case D — Strict recovery metadata
    //   - published: false rejected
    //   - missing userId rejected
    //   - missing recordingLifecycleId rejected
    //   - mismatched identity metadata rejected
    //   - 0 legacy transcriptions written, recording stays incomplete
    // =========================================================================
    const strictRecId = 'rec_zoom_strict_recovery_d';
    const strictLifecycleId = generateLifecycleId();
    await db.collection('recordings').doc(strictRecId).set({
      id: strictRecId,
      userId: 'user_zoom_parity',
      lifecycleId: strictLifecycleId,
      status: 'processing',
      activeTranscriptVersion: 1,
      contentHash: postPubHash,
      fileName: 'strict.m4a',
      mimeType: 'audio/mp4',
      createdAt: new Date().toISOString(),
    });
    const strictVersionRef = db
      .collection('recordings')
      .doc(strictRecId)
      .collection('transcriptVersions')
      .doc('1');
    const validChunkDoc = {
      recordingId: strictRecId,
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 80,
      segments: [
        {
          segmentId: 'seg_strict_1',
          speaker: 'Speaker A',
          text: 'Strict recovery test segment.',
          startTime: 0,
          endTime: 3,
        },
      ],
    };
    await strictVersionRef.collection('chunks').doc('0').set(validChunkDoc);

    // D1: published: false rejected
    await strictVersionRef.set({
      version: 1,
      recordingId: strictRecId,
      recordingLifecycleId: strictLifecycleId,
      userId: 'user_zoom_parity',
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 80,
      createdAt: new Date().toISOString(),
      createdBy: 'user_zoom_parity',
      contentHash: postPubHash,
      published: false,
    });
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          strictRecId,
          'user_zoom_parity',
          'sess_strict',
          'man_strict',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: strictLifecycleId, contentHash: postPubHash }
        ),
      (err: any) => err instanceof TranscriptHydrationError && err.code === 'TRANSCRIPT_NOT_PUBLISHED'
    );

    // D2: missing userId rejected
    await strictVersionRef.set({
      version: 1,
      recordingId: strictRecId,
      recordingLifecycleId: strictLifecycleId,
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 80,
      createdAt: new Date().toISOString(),
      createdBy: 'user_zoom_parity',
      contentHash: postPubHash,
      published: true,
    });
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          strictRecId,
          'user_zoom_parity',
          'sess_strict',
          'man_strict',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: strictLifecycleId, contentHash: postPubHash }
        ),
      /CANONICAL_PUBLICATION_USER_MISMATCH/
    );

    // D3: missing recordingLifecycleId rejected
    await strictVersionRef.set({
      version: 1,
      recordingId: strictRecId,
      userId: 'user_zoom_parity',
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 80,
      createdAt: new Date().toISOString(),
      createdBy: 'user_zoom_parity',
      contentHash: postPubHash,
      published: true,
    });
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          strictRecId,
          'user_zoom_parity',
          'sess_strict',
          'man_strict',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: strictLifecycleId, contentHash: postPubHash }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'MISSING_LIFECYCLE_ID'
    );

    // D4: mismatched identity metadata (wrong userId, wrong recordingLifecycleId) rejected
    await strictVersionRef.set({
      version: 1,
      recordingId: strictRecId,
      recordingLifecycleId: generateLifecycleId(),
      userId: 'user_zoom_parity',
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 80,
      createdAt: new Date().toISOString(),
      createdBy: 'user_zoom_parity',
      contentHash: postPubHash,
      published: true,
    });
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          strictRecId,
          'user_zoom_parity',
          'sess_strict',
          'man_strict',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: strictLifecycleId, contentHash: postPubHash }
        ),
      (err: any) => err instanceof RecordingLifecycleError && err.code === 'LIFECYCLE_MISMATCH'
    );

    await strictVersionRef.set({
      version: 1,
      recordingId: strictRecId,
      recordingLifecycleId: strictLifecycleId,
      userId: 'other_user',
      storageMode: 'chunked_v2',
      segmentCount: 1,
      chunkCount: 1,
      totalBytes: 80,
      createdAt: new Date().toISOString(),
      createdBy: 'other_user',
      contentHash: postPubHash,
      published: true,
    });
    await assert.rejects(
      () =>
        executeTranscriptionHandoff(
          db,
          postPubAudio,
          'audio/mp4',
          strictRecId,
          'user_zoom_parity',
          'sess_strict',
          'man_strict',
          undefined,
          canonicalAiClient,
          { expectedLifecycleId: strictLifecycleId, contentHash: postPubHash }
        ),
      /CANONICAL_PUBLICATION_USER_MISMATCH/
    );

    assert.equal((await db.collection('transcriptions').where('recordingId', '==', strictRecId).get()).empty, true);
    const strictRecAfter = (await db.collection('recordings').doc(strictRecId).get()).data()!;
    assert.notEqual(strictRecAfter.status, 'completed');
    assert.equal(strictRecAfter.transcriptionId, undefined);
    console.log('  PASS: Case D (Strict recovery metadata rejects unpublished/missing/mismatched fields with 0 writes)');
    passed++;

    // =========================================================================
    // Case E — Resumed manifest hash (no fabricated jobId/fileId in manifest)
    // =========================================================================
    const manifestAudio = Buffer.from('mock-zoom-audio-bytes-resumed-manifest-e');
    const manifestHash = crypto.createHash('sha256').update(manifestAudio).digest('hex');
    const manifestJobId = 'zoom_imp_inst_manifest_e_file_manifest_e';
    const manifestRecId = 'rec_zoom_manifest_e';
    const manifestIdE = 'zoom_prov_inst_manifest_e';
    const manifestSessIdE = 'sess_zoom_resumed_e';
    const manifestLifecycleId = generateLifecycleId();
    const manifestStoragePath = `recordings/user_zoom_parity/${manifestRecId}/zoom_mtg_manifest_e_file_manifest_e.m4a`;
    const manifestStorage = createMockStorage();
    await manifestStorage.file(manifestStoragePath).save(manifestAudio, {
      metadata: {
        metadata: {
          writerId: `zoom_writer_${manifestJobId}`,
          recordingId: manifestRecId,
          lifecycleId: manifestLifecycleId,
        },
      },
    });

    await db.collection('recordings').doc(manifestRecId).set({
      id: manifestRecId,
      userId: 'user_zoom_parity',
      lifecycleId: manifestLifecycleId,
      status: 'processing',
      provider: 'zoom',
      fileName: 'zoom_mtg_manifest_e_file_manifest_e.m4a',
      mimeType: 'audio/mp4',
      storagePath: manifestStoragePath,
      createdAt: new Date().toISOString(),
    });
    await db.collection('meetingSessions').doc(manifestSessIdE).set({
      id: manifestSessIdE,
      userId: 'user_zoom_parity',
      recordingId: manifestRecId,
      createdAt: new Date().toISOString(),
    });
    await db.collection('meetingProvenanceManifests').doc(manifestIdE).set({
      id: manifestIdE,
      userId: 'user_zoom_parity',
      meetingSessionId: manifestSessIdE,
      createdAt: new Date().toISOString(),
    });
    await db.collection('zoom_import_jobs').doc(manifestJobId).set({
      jobId: manifestJobId,
      id: manifestJobId,
      externalMeetingId: 'mtg_manifest_e',
      meetingInstanceUuid: 'inst_manifest_e',
      recordingFileId: 'file_manifest_e',
      hostEmail: 'zoom-parity@echonote.test',
      userId: 'user_zoom_parity',
      recordingId: manifestRecId,
      recordingLifecycleId: manifestLifecycleId,
      sessionId: manifestSessIdE,
      manifestId: manifestIdE,
      storagePath: manifestStoragePath,
      writerId: `zoom_writer_${manifestJobId}`,
      fileName: 'zoom_mtg_manifest_e_file_manifest_e.m4a',
      mimeType: 'audio/mp4',
      fileSizeBytes: manifestAudio.length,
      status: 'stored',
      attempts: 1,
      maxAttempts: 5,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Observe every manifest write to guarantee jobId/fileId is NEVER written as contentHash
    const observedManifestHashes: Array<string | undefined> = [];
    const manifestSpyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'runTransaction') {
          return async (updateFn: (tx: any) => Promise<any>) => {
            return target.runTransaction(async (tx: any) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp) {
                  if (txProp === 'set') {
                    return (ref: any, data: any, opts?: any) => {
                      if (
                        typeof ref?.path === 'string' &&
                        ref.path.includes(`meetingProvenanceManifests/${manifestIdE}`) &&
                        data?.importedRecordingArtifact
                      ) {
                        observedManifestHashes.push(data.importedRecordingArtifact.contentHash);
                      }
                      return txTarget.set(ref, data, opts);
                    };
                  }
                  const val = Reflect.get(txTarget, txProp);
                  return typeof val === 'function' ? val.bind(txTarget) : val;
                },
              });
              return updateFn(wrappedTx);
            });
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const manifestRes = await importZoomRecording(
      manifestSpyDb,
      {
        externalMeetingId: 'mtg_manifest_e',
        meetingInstanceUuid: 'inst_manifest_e',
        hostEmail: 'zoom-parity@echonote.test',
        recordingFiles: [
          { id: 'file_manifest_e', downloadUrl: 'https://zoom.us/rec/download/manifest_e', fileType: 'M4A' },
        ],
      },
      {
        customFetch: async () => {
          throw new Error('UNEXPECTED_DOWNLOAD_ON_RESUMED_MANIFEST_JOB');
        },
        customStorageBucket: manifestStorage,
        customReservationStore: new MemoryTranscriptionReservationStore(),
        customRateLimiterStore: postPubLimiter,
        customAiClient: canonicalAiClient,
        audioDurationProber: async () => ({ durationSeconds: 30, source: 'mock' } as any),
        quotaService: postPubQuota.service,
      }
    );

    assert.equal(manifestRes.status, 'completed');
    assert.equal(observedManifestHashes.includes(manifestJobId), false);
    assert.equal(observedManifestHashes.includes('file_manifest_e'), false);
    const finalManifestData = (
      await db.collection('meetingProvenanceManifests').doc(manifestIdE).get()
    ).data()!;
    assert.equal(finalManifestData.importedRecordingArtifact?.contentHash, manifestHash);

    // Verify both duplicate-detection paths reject placeholder hashes and match only valid SHA-256
    const placeholderDup = await checkZoomRecordingDuplicate(db, 'user_zoom_parity', manifestJobId);
    assert.equal(placeholderDup.isDuplicate, false);
    const fileIdDup = await checkZoomRecordingDuplicate(db, 'user_zoom_parity', 'file_manifest_e');
    assert.equal(fileIdDup.isDuplicate, false);
    const validDup = await checkZoomRecordingDuplicate(db, 'user_zoom_parity', manifestHash);
    assert.equal(validDup.isDuplicate, true);
    assert.equal(validDup.existingRecordingId, manifestRecId);
    assert.equal(validDup.existingTranscriptionId, manifestRes.transcriptionId);
    console.log('  PASS: Case E (Resumed manifest never receives jobId/fileId; final manifest hash and duplicate paths use authoritative SHA-256)');
    passed++;

    console.log(`\nALL ${passed} ZOOM KEYWORD PARITY EMULATOR ASSERTION GROUPS PASSED!`);
  } finally {
    if (app) {
      await app.delete().catch(() => {});
    }
    if (emulator?.process && typeof emulator.process.kill === 'function') {
      emulator.process.kill();
    }
  }
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
