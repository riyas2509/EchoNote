/**
 * EchoNote Manual Transcription Keyword & Canonical Persistence Service
 *
 * Workstream 3, Batch 3: Brings manual transcription (`POST /api/ai/transcribe-audio`)
 * into parity with the automated ingestion pipeline for canonical transcript versioning
 * and deterministic keyword intelligence.
 */

import type {
  AudioToTextRecord,
  KeywordAnalysisDiagnostic,
  KeywordAnalysisStatus,
  MeetingKeywordIntelligence,
  TranscriptChunkDocument,
  TranscriptVersionMetadata,
  VersionedTranscriptSegment,
} from '../types.js';
import type { GeminiTranscriptionResult } from './geminiTranscriptionService.js';
import {
  extractDeterministicKeywordIntelligence,
  sanitizeDiagnosticMessage,
} from './keywordAnalysisService.js';
import {
  buildLegacyInlineProjection,
  createInitialVersionedSegments,
  splitSegmentsIntoChunks,
} from './transcriptChunkService.js';
import { isValidSha256, normalizeSha256 } from './transcriptPublicationGate.js';
import { stripUndefinedFields } from './transcriptStagingFirestoreAdapter.js';
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
  RecordingLifecycleError,
} from './recordingLifecycleService.js';

export interface ManualTranscriptionProcessParams {
  db?: any;
  userId: string;
  recordingId?: string | null;
  expectedLifecycleId?: string;
  targetLanguage?: string;
  authoritativeHash: string;
  transcriptionResult: GeminiTranscriptionResult;
  nowProvider?: () => number;
  extractKeywordsFn?: typeof extractDeterministicKeywordIntelligence;
  /**
   * Optional hook for testing concurrent version drift between transcript
   * publication and keyword persistence.
   */
  beforeKeywordPersistence?: (publishedVersion: number) => Promise<void>;
  /**
   * Optional hook for testing canonical chunk readback/verification failures
   * immediately after transcript publication.
   */
  beforeCanonicalReadback?: (publishedVersion: number) => Promise<void>;
}

export type ManualTranscriptionPersistenceStatus = 'persisted' | 'persistence_failed' | 'adhoc';

export interface ManualTranscriptionResponsePayload {
  transcript: GeminiTranscriptionResult['transcript'];
  qualityScore: number;
  summary: GeminiTranscriptionResult['summary'];
  detectedLanguage?: string;
  keywordIntelligence?: MeetingKeywordIntelligence;
  keywordAnalysisStatus: KeywordAnalysisStatus;
  keywordAnalysis: KeywordAnalysisDiagnostic;
  persistenceStatus: ManualTranscriptionPersistenceStatus;
  contentHash: string;
  transcriptVersion?: number;
}

interface PublishedManualTranscript {
  version: number;
  segments: VersionedTranscriptSegment[];
  recordingLifecycleId?: string;
}

class CanonicalReadbackError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CanonicalReadbackError';
    this.code = code;
  }
}

async function readAndVerifyPublishedVersionSegments(
  db: any,
  recordingId: string,
  version: number,
  authoritativeHash: string
): Promise<VersionedTranscriptSegment[]> {
  if (!db || typeof db.collection !== 'function') {
    throw new CanonicalReadbackError(
      'PERSISTENCE_ADAPTER_UNAVAILABLE',
      'Database adapter is unavailable for canonical chunk readback.'
    );
  }

  const versionRef = db
    .collection('recordings')
    .doc(recordingId)
    .collection('transcriptVersions')
    .doc(String(version));

  if (typeof versionRef.get !== 'function') {
    throw new CanonicalReadbackError(
      'CANONICAL_READBACK_UNSUPPORTED',
      'Database adapter does not support reading transcript version metadata.'
    );
  }

  const versionSnap = await versionRef.get();
  if (!versionSnap || !versionSnap.exists) {
    throw new CanonicalReadbackError(
      'VERSION_METADATA_NOT_FOUND',
      `Published transcript version metadata for version ${version} not found.`
    );
  }

  const versionMeta = (
    typeof versionSnap.data === 'function' ? versionSnap.data() : versionSnap.data
  ) as TranscriptVersionMetadata;

  if (versionMeta.published !== true) {
    throw new CanonicalReadbackError(
      'TRANSCRIPT_NOT_PUBLISHED',
      `Transcript version ${version} is not marked published.`
    );
  }
  if (versionMeta.recordingId !== recordingId) {
    throw new CanonicalReadbackError(
      'RECORDING_IDENTITY_MISMATCH',
      `Transcript version metadata recordingId "${String(versionMeta.recordingId)}" does not match "${recordingId}".`
    );
  }
  if (versionMeta.version !== version) {
    throw new CanonicalReadbackError(
      'VERSION_IDENTITY_MISMATCH',
      `Transcript version metadata version (${String(versionMeta.version)}) does not match expected (${version}).`
    );
  }
  if (typeof versionMeta.contentHash !== 'string' || versionMeta.contentHash.trim().length === 0) {
    throw new CanonicalReadbackError(
      'MISSING_CONTENT_HASH',
      `Transcript version metadata for version ${version} is missing contentHash.`
    );
  }
  if (!isValidSha256(versionMeta.contentHash)) {
    throw new CanonicalReadbackError(
      'INVALID_CONTENT_HASH',
      `Transcript version metadata for version ${version} has invalid contentHash format.`
    );
  }
  if (!isValidSha256(authoritativeHash) || normalizeSha256(versionMeta.contentHash) !== normalizeSha256(authoritativeHash)) {
    throw new CanonicalReadbackError(
      'CONTENT_HASH_MISMATCH',
      `Transcript version ${version} contentHash does not match authoritative audio hash.`
    );
  }
  if (typeof versionMeta.chunkCount !== 'number' || !Number.isInteger(versionMeta.chunkCount) || versionMeta.chunkCount < 0) {
    throw new CanonicalReadbackError(
      'INVALID_VERSION_CHUNK_COUNT',
      `Transcript version metadata has invalid chunkCount (${String(versionMeta.chunkCount)}).`
    );
  }
  if (typeof versionMeta.segmentCount !== 'number' || !Number.isInteger(versionMeta.segmentCount) || versionMeta.segmentCount < 0) {
    throw new CanonicalReadbackError(
      'INVALID_VERSION_SEGMENT_COUNT',
      `Transcript version metadata has invalid segmentCount (${String(versionMeta.segmentCount)}).`
    );
  }

  const expectedChunkCount = versionMeta.chunkCount;
  if (versionMeta.segmentCount > 0 && expectedChunkCount === 0) {
    throw new CanonicalReadbackError(
      'CHUNK_COUNT_MISMATCH',
      `Transcript version ${version} declares ${versionMeta.segmentCount} segments but chunkCount is 0.`
    );
  }
  const chunksCol = versionRef.collection('chunks');
  const docs: TranscriptChunkDocument[] = [];

  if (typeof chunksCol.get === 'function') {
    const snap = await chunksCol.get();
    if (snap && Array.isArray(snap.docs)) {
      for (const d of snap.docs) {
        const data = typeof d.data === 'function' ? d.data() : d.data;
        if (data) {
          docs.push(data as TranscriptChunkDocument);
        }
      }
    }
  } else if (typeof chunksCol.doc === 'function') {
    for (let i = 0; i < expectedChunkCount; i++) {
      const docRef = chunksCol.doc(String(i));
      if (typeof docRef.get === 'function') {
        const snap = await docRef.get();
        if (snap && snap.exists) {
          const data = typeof snap.data === 'function' ? snap.data() : snap.data;
          if (data) {
            docs.push(data as TranscriptChunkDocument);
          }
        }
      }
    }
  } else {
    throw new CanonicalReadbackError(
      'CANONICAL_READBACK_UNSUPPORTED',
      'Database adapter does not support reading canonical transcript chunks.'
    );
  }

  if (docs.length !== expectedChunkCount) {
    throw new CanonicalReadbackError(
      'CHUNK_COUNT_MISMATCH',
      `Expected ${expectedChunkCount} canonical chunks for version ${version}, but read ${docs.length}.`
    );
  }

  const sorted = [...docs].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const reconstructedSegments: VersionedTranscriptSegment[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i];
    if (typeof chunk.chunkIndex !== 'number' || !Number.isInteger(chunk.chunkIndex) || chunk.chunkIndex !== i) {
      throw new CanonicalReadbackError(
        'INVALID_CHUNK_INDEX',
        `Expected canonical chunkIndex ${i}, but found ${String(chunk.chunkIndex)}.`
      );
    }
    if (chunk.recordingId !== recordingId) {
      throw new CanonicalReadbackError(
        'CHUNK_RECORDING_MISMATCH',
        `Chunk ${i} recordingId "${String(chunk.recordingId)}" does not match "${recordingId}".`
      );
    }
    if (chunk.version !== version) {
      throw new CanonicalReadbackError(
        'CHUNK_VERSION_MISMATCH',
        `Chunk ${i} version (${String(chunk.version)}) does not match expected (${version}).`
      );
    }
    if (!Array.isArray(chunk.segments)) {
      throw new CanonicalReadbackError(
        'MALFORMED_CHUNK_SEGMENTS',
        `Chunk ${i} segments is not an array.`
      );
    }
    if (typeof chunk.segmentCount !== 'number' || chunk.segmentCount !== chunk.segments.length) {
      throw new CanonicalReadbackError(
        'CHUNK_SEGMENT_COUNT_MISMATCH',
        `Chunk ${i} segmentCount (${String(chunk.segmentCount)}) does not match actual segments length (${chunk.segments.length}).`
      );
    }
    reconstructedSegments.push(...chunk.segments);
  }

  if (reconstructedSegments.length !== versionMeta.segmentCount) {
    throw new CanonicalReadbackError(
      'RECONSTRUCTED_SEGMENT_COUNT_MISMATCH',
      `Reconstructed ${reconstructedSegments.length} segments, expected ${versionMeta.segmentCount} from version metadata.`
    );
  }

  return reconstructedSegments;
}

async function publishManualTranscriptVersion(params: {
  db: any;
  recordingId: string;
  expectedLifecycleId?: string;
  userId: string;
  targetLanguage?: string;
  authoritativeHash: string;
  transcriptionResult: GeminiTranscriptionResult;
  nowIso: string;
}): Promise<PublishedManualTranscript | null> {
  const {
    db,
    recordingId,
    expectedLifecycleId,
    userId,
    targetLanguage,
    authoritativeHash,
    transcriptionResult,
    nowIso,
  } = params;

  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    return null;
  }

  const recRef = db.collection('recordings').doc(recordingId);
  const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);

  const txResult = await db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);
    const guardData =
      guardSnap && guardSnap.exists
        ? typeof guardSnap.data === 'function'
          ? guardSnap.data()
          : guardSnap.data
        : null;

    if (!recSnap || !recSnap.exists) {
      assertPurgeGuardAllowsWrite(guardData, recordingId, expectedLifecycleId);
      return null;
    }

    const rec = (typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as AudioToTextRecord;
    assertPurgeGuardAllowsWrite(guardData, recordingId, expectedLifecycleId ?? rec.lifecycleId);
    if (isRecordingPurgeFrozenState(rec.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Recording "${recordingId}" is frozen for deletion (purgeState="${rec.purgeState}").`
      );
    }
    if (expectedLifecycleId !== undefined) {
      if (!isValidLifecycleId(rec.lifecycleId)) {
        throw new RecordingLifecycleError(
          'MISSING_LIFECYCLE_ID',
          `Recording "${recordingId}" is missing authoritative lifecycleId.`
        );
      }
      if (rec.lifecycleId !== expectedLifecycleId.trim()) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Recording "${recordingId}" lifecycleId "${rec.lifecycleId}" does not match expected "${expectedLifecycleId}".`
        );
      }
    }
    const currentVersion =
      typeof rec.activeTranscriptVersion === 'number' &&
      Number.isInteger(rec.activeTranscriptVersion) &&
      rec.activeTranscriptVersion > 0
        ? rec.activeTranscriptVersion
        : 0;
    const nextVersion = currentVersion + 1;

    const versionedSegments = createInitialVersionedSegments(transcriptionResult.transcript);
    const chunks = splitSegmentsIntoChunks(recordingId, nextVersion, versionedSegments);
    const projection = buildLegacyInlineProjection(versionedSegments);
    const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);

    const versionRef = recRef.collection('transcriptVersions').doc(String(nextVersion));
    for (const chunk of chunks) {
      const chunkRef = versionRef.collection('chunks').doc(String(chunk.chunkIndex));
      tx.set(chunkRef, stripUndefinedFields(chunk));
    }

    const versionMeta: TranscriptVersionMetadata = {
      version: nextVersion,
      recordingId,
      ...(isValidLifecycleId(rec.lifecycleId) ? { recordingLifecycleId: rec.lifecycleId } : {}),
      userId: rec.userId || userId,
      ...(transcriptionResult.detectedLanguage
        ? { sourceLanguage: transcriptionResult.detectedLanguage }
        : {}),
      storageMode: projection.storageMode,
      segmentCount: versionedSegments.length,
      chunkCount: chunks.length,
      totalBytes,
      createdAt: nowIso,
      createdBy: userId,
      contentHash: authoritativeHash,
      targetLanguageStrategy: targetLanguage === 'english' ? 'english' : 'original',
      published: true,
      chunkSource: 'direct_chunks',
      chunkPathPattern: `recordings/${recordingId}/transcriptVersions/${nextVersion}/chunks/{chunkIndex}`,
    };
    tx.set(versionRef, stripUndefinedFields(versionMeta));

    const updatedRec: AudioToTextRecord = {
      ...rec,
      status: 'completed',
      activeTranscriptVersion: nextVersion,
      transcriptStorageMode: projection.storageMode,
      ...(projection.storageMode === 'dual_v1_v2' && projection.inlineTranscript
        ? { transcript: projection.inlineTranscript }
        : {}),
      qualityScore: transcriptionResult.qualityScore,
      summary: transcriptionResult.summary,
      contentHash: authoritativeHash,
      ...(transcriptionResult.detectedLanguage
        ? { sourceLanguage: transcriptionResult.detectedLanguage }
        : {}),
      keywordAnalysisStatus: 'pending',
    };
    delete (updatedRec as any).keywordIntelligence;
    delete (updatedRec as any).keywordAnalysis;
    (updatedRec as any).updatedAt = nowIso;
    tx.set(recRef, stripUndefinedFields(updatedRec));

    return {
      version: nextVersion,
      segments: versionedSegments,
      chunkCount: chunks.length,
      recordingLifecycleId: rec.lifecycleId,
    };
  });

  if (!txResult) {
    return null;
  }

  return {
    version: txResult.version,
    segments: txResult.segments,
    recordingLifecycleId: txResult.recordingLifecycleId,
  };
}

async function persistManualKeywordOutcome(params: {
  db: any;
  recordingId: string;
  publishedVersion: number;
  publishedLifecycleId?: string;
  authoritativeHash: string;
  keywordIntelligence?: MeetingKeywordIntelligence;
  keywordAnalysisStatus: KeywordAnalysisStatus;
  keywordAnalysis: KeywordAnalysisDiagnostic;
  nowIso: string;
}): Promise<{ persisted: boolean; errorCode?: string; errorMessage?: string }> {
  const {
    db,
    recordingId,
    publishedVersion,
    publishedLifecycleId,
    authoritativeHash,
    keywordIntelligence,
    keywordAnalysisStatus,
    keywordAnalysis,
    nowIso,
  } = params;

  const recRef = db.collection('recordings').doc(recordingId);
  const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId);
  const versionRef = recRef.collection('transcriptVersions').doc(String(publishedVersion));

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, versionSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(versionRef),
    ]);

    const guardData =
      guardSnap && guardSnap.exists
        ? typeof guardSnap.data === 'function'
          ? guardSnap.data()
          : guardSnap.data
        : null;

    assertPurgeGuardAllowsWrite(guardData, recordingId, publishedLifecycleId);

    if (!recSnap || !recSnap.exists) {
      return {
        persisted: false,
        errorCode: 'RECORDING_NOT_FOUND',
        errorMessage: `Recording ${recordingId} not found during keyword persistence.`,
      };
    }

    const rec = (typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as AudioToTextRecord;
    if (isRecordingPurgeFrozenState(rec.purgeState)) {
      return {
        persisted: false,
        errorCode: 'RECORDING_FROZEN',
        errorMessage: `Recording ${recordingId} is frozen for deletion (purgeState="${rec.purgeState}").`,
      };
    }
    if (publishedLifecycleId && rec.lifecycleId !== publishedLifecycleId) {
      return {
        persisted: false,
        errorCode: 'LIFECYCLE_MISMATCH',
        errorMessage: `Recording ${recordingId} lifecycleId "${String(rec.lifecycleId)}" does not match published lifecycle "${publishedLifecycleId}".`,
      };
    }
    if (rec.activeTranscriptVersion !== publishedVersion) {
      return {
        persisted: false,
        errorCode: 'TRANSCRIPT_VERSION_MISMATCH',
        errorMessage: `Recording activeTranscriptVersion (${String(rec.activeTranscriptVersion)}) does not match calculated version (${publishedVersion}).`,
      };
    }

    if (keywordAnalysisStatus !== 'completed') {
      // Extraction or canonical readback failed: preserve existing completed transcript data,
      // remove any stale keywordIntelligence from prior versions, and persist failed diagnostics.
      const failedRec: AudioToTextRecord = {
        ...rec,
        keywordAnalysisStatus: 'failed',
        keywordAnalysis,
      };
      delete (failedRec as any).keywordIntelligence;
      (failedRec as any).updatedAt = nowIso;
      tx.set(recRef, stripUndefinedFields(failedRec));
      return { persisted: true };
    }

    if (!versionSnap || !versionSnap.exists) {
      return {
        persisted: false,
        errorCode: 'VERSION_METADATA_NOT_FOUND',
        errorMessage: `Transcript version ${publishedVersion} metadata not found for recording ${recordingId}.`,
      };
    }

    const versionMeta = (
      typeof versionSnap.data === 'function' ? versionSnap.data() : versionSnap.data
    ) as TranscriptVersionMetadata;

    if (versionMeta.published !== true) {
      return {
        persisted: false,
        errorCode: 'TRANSCRIPT_NOT_PUBLISHED',
        errorMessage: `Transcript version ${publishedVersion} is not published.`,
      };
    }

    if (
      !versionMeta.contentHash ||
      normalizeSha256(versionMeta.contentHash) !== normalizeSha256(authoritativeHash)
    ) {
      return {
        persisted: false,
        errorCode: 'CONTENT_HASH_MISMATCH',
        errorMessage: `Transcript version ${publishedVersion} contentHash does not match authoritative audio hash.`,
      };
    }

    if (
      !keywordIntelligence ||
      keywordIntelligence.transcriptVersion !== publishedVersion ||
      !keywordIntelligence.contentHash ||
      normalizeSha256(keywordIntelligence.contentHash) !== normalizeSha256(authoritativeHash)
    ) {
      return {
        persisted: false,
        errorCode: 'KEYWORD_PROVENANCE_MISMATCH',
        errorMessage: 'Keyword intelligence provenance does not match published transcript version or hash.',
      };
    }

    const updatedRec: AudioToTextRecord = {
      ...rec,
      keywordIntelligence,
      keywordAnalysisStatus: 'completed',
      keywordAnalysis,
    };
    (updatedRec as any).updatedAt = nowIso;
    tx.set(recRef, stripUndefinedFields(updatedRec));
    return { persisted: true };
  });
}

/**
 * Publishes canonical transcript version (when `recordingId` is persisted),
 * runs deterministic keyword extraction on the canonical segments, and persists
 * keyword intelligence + diagnostics with strict version/hash provenance.
 */
export async function processManualTranscriptionKeywordsAndPersistence(
  params: ManualTranscriptionProcessParams
): Promise<ManualTranscriptionResponsePayload> {
  const {
    db,
    userId,
    recordingId,
    targetLanguage,
    authoritativeHash,
    transcriptionResult,
    nowProvider = () => Date.now(),
    extractKeywordsFn = extractDeterministicKeywordIntelligence,
    beforeKeywordPersistence,
    beforeCanonicalReadback,
  } = params;

  const nowIso = new Date(nowProvider()).toISOString();
  const trimmedRecordingId =
    typeof recordingId === 'string' && recordingId.trim().length > 0
      ? recordingId.trim()
      : undefined;

  let publishedVersion: number | undefined = undefined;
  let publishedLifecycleId: string | undefined = params.expectedLifecycleId;
  let canonicalSegments: VersionedTranscriptSegment[] | typeof transcriptionResult.transcript | null = null;
  let preExtractionError: { code: string; message: string } | null = null;

  if (trimmedRecordingId) {
    if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
      preExtractionError = {
        code: 'PERSISTENCE_ADAPTER_UNAVAILABLE',
        message: 'Database adapter is unavailable for persisted recording publication.',
      };
    } else {
      let published: PublishedManualTranscript | null = null;
      try {
        published = await publishManualTranscriptVersion({
          db,
          recordingId: trimmedRecordingId,
          expectedLifecycleId: params.expectedLifecycleId,
          userId,
          targetLanguage,
          authoritativeHash,
          transcriptionResult,
          nowIso,
        });
      } catch (pubErr: any) {
        preExtractionError = {
          code: pubErr?.code || 'TRANSCRIPT_PUBLICATION_FAILED',
          message: sanitizeDiagnosticMessage(
            pubErr?.message || 'Failed to publish canonical transcript version.'
          ),
        };
      }

      if (!preExtractionError && !published) {
        preExtractionError = {
          code: 'RECORDING_NOT_FOUND',
          message: `Recording ${trimmedRecordingId} was not found; cannot persist manual transcription.`,
        };
      }

      if (!preExtractionError && published) {
        publishedVersion = published.version;
        publishedLifecycleId = published.recordingLifecycleId ?? publishedLifecycleId;
        if (beforeCanonicalReadback) {
          await beforeCanonicalReadback(publishedVersion);
        }
        try {
          canonicalSegments = await readAndVerifyPublishedVersionSegments(
            db,
            trimmedRecordingId,
            publishedVersion,
            authoritativeHash
          );
        } catch (readErr: any) {
          preExtractionError = {
            code: readErr?.code || 'CANONICAL_CHUNK_VERIFICATION_FAILED',
            message: sanitizeDiagnosticMessage(
              readErr?.message || 'Failed to verify canonical published transcript chunks.'
            ),
          };
        }
      }
    }
  } else {
    // Genuinely ad-hoc transcription without a recordingId
    canonicalSegments = transcriptionResult.transcript;
  }

  let keywordIntelligence: MeetingKeywordIntelligence | undefined = undefined;
  let keywordAnalysisStatus: KeywordAnalysisStatus;
  let keywordAnalysis: KeywordAnalysisDiagnostic;

  if (preExtractionError) {
    keywordIntelligence = undefined;
    keywordAnalysisStatus = 'failed';
    keywordAnalysis = {
      status: 'failed',
      attemptedAt: nowIso,
      completedAt: null,
      errorCode: preExtractionError.code,
      errorMessage: preExtractionError.message,
      attemptCount: 1,
    };
  } else {
    try {
      const extracted = extractKeywordsFn(
        canonicalSegments!,
        transcriptionResult.keywordCandidates,
        { language: transcriptionResult.detectedLanguage }
      );

      keywordIntelligence = {
        ...extracted,
        ...(publishedVersion !== undefined ? { transcriptVersion: publishedVersion } : {}),
        contentHash: authoritativeHash,
      };
      keywordAnalysisStatus = 'completed';
      keywordAnalysis = {
        status: 'completed',
        attemptedAt: nowIso,
        completedAt: nowIso,
        errorCode: null,
        errorMessage: null,
        attemptCount: 1,
      };
    } catch (kwErr: any) {
      const sanitizedMsg = sanitizeDiagnosticMessage(
        kwErr?.message || 'Keyword intelligence extraction failed.'
      );
      keywordIntelligence = undefined;
      keywordAnalysisStatus = 'failed';
      keywordAnalysis = {
        status: 'failed',
        attemptedAt: nowIso,
        completedAt: null,
        errorCode: kwErr?.code || 'KEYWORD_EXTRACTION_FAILED',
        errorMessage: sanitizedMsg,
        attemptCount: 1,
      };
      console.warn('[ManualTranscription]: Keyword intelligence extraction failed:', sanitizedMsg);
    }
  }

  if (trimmedRecordingId && publishedVersion !== undefined && db) {
    if (beforeKeywordPersistence) {
      await beforeKeywordPersistence(publishedVersion);
    }

    try {
      const outcome = await persistManualKeywordOutcome({
        db,
        recordingId: trimmedRecordingId,
        publishedVersion,
        publishedLifecycleId,
        authoritativeHash,
        keywordIntelligence,
        keywordAnalysisStatus,
        keywordAnalysis,
        nowIso,
      });

      if (!outcome.persisted) {
        keywordIntelligence = undefined;
        keywordAnalysisStatus = 'failed';
        keywordAnalysis = {
          status: 'failed',
          attemptedAt: nowIso,
          completedAt: null,
          errorCode: outcome.errorCode || 'KEYWORD_PERSISTENCE_REJECTED',
          errorMessage: sanitizeDiagnosticMessage(
            outcome.errorMessage || 'Keyword intelligence persistence was rejected.'
          ),
          attemptCount: 1,
        };
      }
    } catch (persistErr: any) {
      const sanitizedMsg = sanitizeDiagnosticMessage(
        persistErr?.message || 'Failed to persist keyword intelligence.'
      );
      keywordIntelligence = undefined;
      keywordAnalysisStatus = 'failed';
      keywordAnalysis = {
        status: 'failed',
        attemptedAt: nowIso,
        completedAt: null,
        errorCode: persistErr?.code || 'KEYWORD_PERSISTENCE_FAILED',
        errorMessage: sanitizedMsg,
        attemptCount: 1,
      };
      console.warn('[ManualTranscription]: Keyword intelligence persistence failed:', sanitizedMsg);
    }
  }

  const persistenceStatus: ManualTranscriptionPersistenceStatus = !trimmedRecordingId
    ? 'adhoc'
    : publishedVersion !== undefined
      ? 'persisted'
      : 'persistence_failed';

  return {
    transcript: transcriptionResult.transcript,
    qualityScore: transcriptionResult.qualityScore,
    summary: transcriptionResult.summary,
    ...(transcriptionResult.detectedLanguage
      ? { detectedLanguage: transcriptionResult.detectedLanguage }
      : {}),
    ...(keywordIntelligence ? { keywordIntelligence } : {}),
    keywordAnalysisStatus,
    keywordAnalysis,
    persistenceStatus,
    contentHash: authoritativeHash,
    ...(publishedVersion !== undefined ? { transcriptVersion: publishedVersion } : {}),
  };
}
