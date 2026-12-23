/**
 * EchoNote Folder-Wide Intelligence Service
 *
 * Feature Delivery Step 1: Cross-Meeting Keyword Database, Speaker Database,
 * and Folder-Wide Intelligence Analytics.
 *
 * Architecture & Guarantees:
 * 1. Durable, Queryable Contributions:
 *    - Every successfully processed and published recording associated with a monitored folder
 *      produces a deterministic intelligence contribution document.
 *    - Document ID is deterministically `${sourceId}_${recordingId}`.
 *    - Re-indexing or worker retries overwrite the contribution idempotently.
 *    - Multiple discoveries in the same folder pointing to the same canonical recording (e.g. duplicate files)
 *      are deduplicated by recording identity and do NOT double-count keywords or occurrences.
 * 2. Deterministic Keyword Database:
 *    - Inverted keyword index aggregated across all published contributions in the folder.
 *    - Traceable to source recording, file, timestamps, speaker distribution, and transcript segment context.
 *    - Normalized using canonical Unicode NFC lowercase via `normalizeKeywordText`.
 *    - Deterministic ranking: occurrences descending, with normalized keyword ascending as tie-breaker.
 * 3. Meeting-Local Speaker Database:
 *    - Critical identity guarantee: "Speaker 1" in Meeting A is NOT "Speaker 1" in Meeting B.
 *    - Preserves meeting-local diarization keys and custom display names.
 *    - Distinct meeting speakers are never conflated without explicit stable identity linkages.
 * 4. Publication Eligibility:
 *    - Only recordings with a valid, published transcript version contribute to completed intelligence.
 *    - Fail-closed handling for unverified or unpublished transcripts.
 * 5. Folder-Wide Analytics:
 *    - Full-folder lifecycle metrics (total, completed, pending, enqueued, processing, failed, deferred, superseded)
 *      aggregated across all discoveries, not limited to the currently paged UI view.
 */

import type {
  AggregatedFolderKeyword,
  AggregatedFolderSpeaker,
  AudioToTextRecord,
  CallSummary,
  KeywordRecordingReference,
  MeetingKeywordIntelligence,
  MeetingKeywordRecord,
  MonitoredSourceAnalytics,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceRecord,
  RecordingIntelligenceContribution,
  SpeakerIntelligenceEntry,
  TranscriptSegment,
  TranscriptVersionMetadata,
} from '../types.js';
import crypto from 'node:crypto';
import {
  extractDeterministicKeywordCandidatesFromSegments,
  extractDeterministicKeywordIntelligence,
  normalizeKeywordText,
} from './keywordAnalysisService.js';
import { normalizeBcp47LanguageTag } from './languageUtils.js';
import {
  hydratePublishedTranscriptChunks,
  TranscriptHydrationError,
} from './transcriptChunkService.js';
import {
  isAuthorizedDiscoveryCompletionTransaction,
  isValidSha256,
  normalizeSha256,
  verifyTranscriptPublicationGate,
} from './transcriptPublicationGate.js';
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from './recordingLifecycleService.js';

// ============================================================================
// Types and Interfaces
// ============================================================================

export class FolderIntelligenceError extends Error {
  code: string;
  statusCode: number;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'FolderIntelligenceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface IndexRecordingIntelligenceParams {
  sourceId: string;
  recordingId: string;
  discoveryId?: string;
  db: any;
  tx?: any;
  nowIso?: string;
  expectedTenant?: { organizationId?: string | null; userId?: string | null };
  expectedJobId?: string;
  expectedTranscriptionAttemptId?: string;
  expectedContentHash?: string;
}

export interface IndexRecordingIntelligenceResult {
  success: boolean;
  status:
    | 'indexed'
    | 'not_eligible'
    | 'recording_not_found'
    | 'source_not_found'
    | 'source_inactive'
    | 'tenant_mismatch'
    | 'user_mismatch'
    | 'unrelated_source'
    | 'stale_version'
    | 'provenance_conflict'
    | 'inconsistent_contribution'
    | 'failed';
  reason?: string;
  contribution?: RecordingIntelligenceContribution;
  error?: string;
}

export interface KeywordAnalyticsOptions {
  search?: string;
  sortBy?: 'occurrences' | 'recordings' | 'alphabetical';
  sortDir?: 'asc' | 'desc';
  minOccurrences?: number;
  limit?: number;
  cursor?: string;
  recordingId?: string;
}

export interface PaginatedKeywordAnalyticsResult {
  sourceId: string;
  keywords: AggregatedFolderKeyword[];
  pagination: {
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

export interface SpeakerAnalyticsOptions {
  search?: string;
  recordingId?: string;
  limit?: number;
  cursor?: string;
}

export interface PaginatedSpeakerAnalyticsResult {
  sourceId: string;
  speakers: AggregatedFolderSpeaker[];
  pagination: {
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

export interface SourceAnalyticsOptions {
  includeRosterSummary?: boolean;
  topKeywordLimit?: number;
}

export interface RebuildSourceIntelligenceResult {
  sourceId: string;
  totalScanned: number;
  indexedCount: number;
  staleRemovedCount: number;
  failedCount: number;
  errors: string[];
}

// ============================================================================
// Cursor Management & Security (Phase D & Step 1 Correction)
// ============================================================================

const CURSOR_MAX_LENGTH = 1024;
let testCursorSecret: string | null = null;

export function setFolderIntelligenceCursorSecretForTesting(secret: string | null): void {
  testCursorSecret = secret;
}

export function getCursorSecret(explicitSecret?: string): string {
  const candidate =
    explicitSecret ||
    testCursorSecret ||
    process.env.FOLDER_INTELLIGENCE_CURSOR_SECRET;

  if (!candidate || typeof candidate !== 'string' || candidate.trim().length < 32) {
    throw new FolderIntelligenceError(
      'INVALID_CURSOR_CONFIG',
      'Folder intelligence cursor signing secret is missing or insufficiently strong (minimum 32 characters required in FOLDER_INTELLIGENCE_CURSOR_SECRET).',
      500
    );
  }

  return candidate.trim();
}

interface KeywordCursorPayloadV1 {
  v: 1;
  type: 'keyword';
  src: string;
  sortBy: string;
  sortDir: string;
  search: string;
  min: number;
  rec: string;
  offset: number;
  sig: string;
}

export function createKeywordAnalyticsCursor(params: {
  sourceId: string;
  sortBy?: string;
  sortDir?: string;
  search?: string;
  minOccurrences?: number;
  recordingId?: string;
  offset: number;
}): string {
  const v = 1 as const;
  const type = 'keyword' as const;
  const src = params.sourceId;
  const sortBy = params.sortBy || 'occurrences';
  const sortDir = params.sortDir || 'desc';
  const search = params.search || '';
  const min = typeof params.minOccurrences === 'number' ? params.minOccurrences : 0;
  const rec = params.recordingId || '';
  const offset = params.offset;

  const payloadToSign = `${v}|${type}|${src}|${sortBy}|${sortDir}|${search}|${min}|${rec}|${offset}`;
  const sig = crypto.createHmac('sha256', getCursorSecret()).update(payloadToSign).digest('hex');

  const obj: KeywordCursorPayloadV1 = {
    v,
    type,
    src,
    sortBy,
    sortDir,
    search,
    min,
    rec,
    offset,
    sig,
  };

  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

export function verifyAndParseKeywordAnalyticsCursor(params: {
  rawCursor: string;
  expectedSourceId: string;
  expectedSortBy?: string;
  expectedSortDir?: string;
  expectedSearch?: string;
  expectedMinOccurrences?: number;
  expectedRecordingId?: string;
}): { valid: boolean; offset: number; error?: string } {
  const { rawCursor, expectedSourceId } = params;
  if (typeof rawCursor !== 'string') {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor must be a string.' };
  }

  if (rawCursor.length < 10 || rawCursor.length > CURSOR_MAX_LENGTH) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor length is invalid or oversized.' };
  }

  if (!/^[A-Za-z0-9_-]+$/.test(rawCursor)) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor is not valid base64url format.' };
  }

  let parsed: any;
  try {
    const jsonStr = Buffer.from(rawCursor, 'base64url').toString('utf8');
    parsed = JSON.parse(jsonStr);
  } catch {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Malformed base64url or JSON in cursor.' };
  }

  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || parsed.type !== 'keyword') {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Unsupported or missing cursor version/type.' };
  }

  if (parsed.src !== expectedSourceId) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor is bound to a different source.' };
  }

  const expectedSortBy = params.expectedSortBy || 'occurrences';
  if (parsed.sortBy !== expectedSortBy) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor sortBy mismatch.' };
  }

  const expectedSortDir = params.expectedSortDir || 'desc';
  if (parsed.sortDir !== expectedSortDir) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor sortDir mismatch.' };
  }

  const expectedSearch = params.expectedSearch || '';
  if (parsed.search !== expectedSearch) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor search filter mismatch.' };
  }

  const expectedMin = typeof params.expectedMinOccurrences === 'number' ? params.expectedMinOccurrences : 0;
  if (parsed.min !== expectedMin) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor minOccurrences filter mismatch.' };
  }

  const expectedRec = params.expectedRecordingId || '';
  if (parsed.rec !== expectedRec) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor recordingId filter mismatch.' };
  }

  if (typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor offset is invalid.' };
  }

  const payloadToSign = `${parsed.v}|${parsed.type}|${parsed.src}|${parsed.sortBy}|${parsed.sortDir}|${parsed.search}|${parsed.min}|${parsed.rec}|${parsed.offset}`;
  const expectedSig = crypto.createHmac('sha256', getCursorSecret()).update(payloadToSign).digest('hex');

  const sigBuf = Buffer.from(parsed.sig || '', 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor signature verification failed.' };
  }

  return { valid: true, offset: parsed.offset };
}

interface SpeakerCursorPayloadV1 {
  v: 1;
  type: 'speaker';
  src: string;
  search: string;
  rec: string;
  offset: number;
  sig: string;
}

export function createSpeakerAnalyticsCursor(params: {
  sourceId: string;
  search?: string;
  recordingId?: string;
  offset: number;
}): string {
  const v = 1 as const;
  const type = 'speaker' as const;
  const src = params.sourceId;
  const search = params.search || '';
  const rec = params.recordingId || '';
  const offset = params.offset;

  const payloadToSign = `${v}|${type}|${src}|${search}|${rec}|${offset}`;
  const sig = crypto.createHmac('sha256', getCursorSecret()).update(payloadToSign).digest('hex');

  const obj: SpeakerCursorPayloadV1 = {
    v,
    type,
    src,
    search,
    rec,
    offset,
    sig,
  };

  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

export function verifyAndParseSpeakerAnalyticsCursor(params: {
  rawCursor: string;
  expectedSourceId: string;
  expectedSearch?: string;
  expectedRecordingId?: string;
}): { valid: boolean; offset: number; error?: string } {
  const { rawCursor, expectedSourceId } = params;
  if (typeof rawCursor !== 'string') {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor must be a string.' };
  }

  if (rawCursor.length < 10 || rawCursor.length > CURSOR_MAX_LENGTH) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor length is invalid or oversized.' };
  }

  if (!/^[A-Za-z0-9_-]+$/.test(rawCursor)) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor is not valid base64url format.' };
  }

  let parsed: any;
  try {
    const jsonStr = Buffer.from(rawCursor, 'base64url').toString('utf8');
    parsed = JSON.parse(jsonStr);
  } catch {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Malformed base64url or JSON in cursor.' };
  }

  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || parsed.type !== 'speaker') {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Unsupported or missing cursor version/type.' };
  }

  if (parsed.src !== expectedSourceId) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor is bound to a different source.' };
  }

  const expectedSearch = params.expectedSearch || '';
  if (parsed.search !== expectedSearch) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor search filter mismatch.' };
  }

  const expectedRec = params.expectedRecordingId || '';
  if (parsed.rec !== expectedRec) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor recordingId filter mismatch.' };
  }

  if (typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor offset is invalid.' };
  }

  const payloadToSign = `${parsed.v}|${parsed.type}|${parsed.src}|${parsed.search}|${parsed.rec}|${parsed.offset}`;
  const expectedSig = crypto.createHmac('sha256', getCursorSecret()).update(payloadToSign).digest('hex');

  const sigBuf = Buffer.from(parsed.sig || '', 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, offset: 0, error: 'INVALID_CURSOR: Cursor signature verification failed.' };
  }

  return { valid: true, offset: parsed.offset };
}

// ============================================================================
// Helper Utilities
// ============================================================================

/**
 * Extracts distinct speakers and speaker metadata from canonical transcript segments
 * and recording speakerMap. When `canonicalSegments` is provided, it is used exclusively
 * (never falling back to unvalidated `recording.transcript`).
 */
export function extractSpeakerIntelligenceEntries(
  recording: AudioToTextRecord,
  canonicalSegments?: TranscriptSegment[]
): SpeakerIntelligenceEntry[] {
  const speakerMap = recording.speakerMap || {};
  const segments: TranscriptSegment[] =
    canonicalSegments !== undefined
      ? canonicalSegments
      : Array.isArray(recording.transcript)
        ? recording.transcript
        : [];

  const diarizationStats = new Map<
    string,
    {
      count: number;
      indices: number[];
      firstSpokeTime: number;
      lastSpokeTime: number;
    }
  >();

  // 1. Gather stats from segments
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    const key = (seg.speaker || 'Unknown Speaker').trim();
    if (!key) continue;

    const existing = diarizationStats.get(key) || {
      count: 0,
      indices: [],
      firstSpokeTime: typeof seg.startTime === 'number' ? seg.startTime : 0,
      lastSpokeTime: typeof seg.endTime === 'number' ? seg.endTime : 0,
    };

    existing.count++;
    existing.indices.push(idx);
    if (typeof seg.startTime === 'number') {
      existing.firstSpokeTime = Math.min(existing.firstSpokeTime, seg.startTime);
    }
    if (typeof seg.endTime === 'number') {
      existing.lastSpokeTime = Math.max(existing.lastSpokeTime, seg.endTime);
    }

    diarizationStats.set(key, existing);
  }

  // 2. Also incorporate any speaker keys explicitly present in recording.speakers or speakerMap
  const knownKeys = new Set<string>([
    ...diarizationStats.keys(),
    ...(Array.isArray(recording.speakers) ? recording.speakers : []),
    ...Object.keys(speakerMap),
  ]);

  const entries: SpeakerIntelligenceEntry[] = [];

  for (const diarizationKey of knownKeys) {
    if (!diarizationKey || typeof diarizationKey !== 'string') continue;
    const cleanKey = diarizationKey.trim();
    if (!cleanKey) continue;

    const customName = speakerMap[cleanKey];
    const isCustomName = Boolean(
      typeof customName === 'string' &&
        customName.trim().length > 0 &&
        customName.trim() !== cleanKey
    );
    const displayName = isCustomName && customName ? customName.trim() : cleanKey;
    const stats = diarizationStats.get(cleanKey);

    entries.push({
      diarizationKey: cleanKey,
      displayName,
      isCustomName,
      occurrenceCount: stats ? stats.count : 0,
      segmentIndices: stats ? stats.indices : [],
      firstSpokeTime: stats ? stats.firstSpokeTime : 0,
      lastSpokeTime: stats ? stats.lastSpokeTime : 0,
      linkedIdentityId: null, // Cross-meeting identity requires explicit link
    });
  }

  // Sort deterministically by diarizationKey
  entries.sort((a, b) => a.diarizationKey.localeCompare(b.diarizationKey));
  return entries;
}

/**
 * Validates whether a recording meets publication eligibility requirements for folder intelligence.
 * Reuses the authoritative publication gate from `lib/transcriptPublicationGate.ts`.
 */
export async function checkRecordingPublicationEligibility(
  recording: AudioToTextRecord,
  db: any,
  options?: {
    sourceId?: string;
    expectedTenant?: { organizationId?: string | null; userId?: string | null };
    expectedJobId?: string;
    expectedTranscriptionAttemptId?: string;
    expectedContentHash?: string;
    tx?: any;
  }
): Promise<{
  eligible: boolean;
  reason?: string;
  error?: string;
  versionMetadata?: TranscriptVersionMetadata;
}> {
  if (!recording) {
    return {
      eligible: false,
      reason: 'RECORDING_NOT_FOUND',
      error: 'Recording document is missing.',
    };
  }

  if (recording.deletedAt) {
    return {
      eligible: false,
      reason: 'RECORDING_SOFT_DELETED',
      error: `Recording "${recording.id}" is soft-deleted (deletedAt: ${String(recording.deletedAt)}).`,
    };
  }

  const recordingStatus: string | undefined = recording.status;
  if (recordingStatus === 'deleted') {
    return {
      eligible: false,
      reason: 'RECORDING_DELETED',
      error: `Recording "${recording.id}" has status "deleted".`,
    };
  }

  if (recording.status !== 'completed') {
    return {
      eligible: false,
      reason: 'RECORDING_NOT_COMPLETED',
      error: `Recording status is "${recording?.status}", expected "completed".`,
    };
  }

  const activeVer = recording.activeTranscriptVersion;
  if (typeof activeVer !== 'number' || !Number.isInteger(activeVer) || activeVer < 1) {
    return {
      eligible: false,
      reason: 'NO_ACTIVE_TRANSCRIPT_VERSION',
      error: `Recording activeTranscriptVersion is missing or invalid: ${String(activeVer)}.`,
    };
  }

  if (!db) {
    return {
      eligible: false,
      reason: 'DATABASE_UNAVAILABLE',
      error: 'Database handle is required for publication verification.',
    };
  }

  try {
    // Resolve published version metadata document
    let vMeta: any = null;
    if (options?.tx && typeof options.tx.getTranscriptVersion === 'function') {
      vMeta = await options.tx.getTranscriptVersion(recording.id, activeVer);
    } else if (db) {
      if (typeof db.getTranscriptVersionMetadata === 'function') {
        vMeta = await db.getTranscriptVersionMetadata(recording.id, activeVer);
      } else if (options?.tx?.firestoreTransaction && typeof db.collection === 'function') {
        const snap = await options.tx.firestoreTransaction.get(
          db.collection('recordings').doc(recording.id).collection('transcriptVersions').doc(String(activeVer))
        );
        if (snap && snap.exists) vMeta = typeof snap.data === 'function' ? snap.data() : snap;
      } else if (typeof db.collection === 'function') {
        const snap = await db
          .collection('recordings')
          .doc(recording.id)
          .collection('transcriptVersions')
          .doc(String(activeVer))
          .get();
        if (snap && snap.exists) vMeta = typeof snap.data === 'function' ? snap.data() : snap;
      }
      if (!vMeta && db.docs instanceof Map) {
        vMeta =
          db.docs.get(`recordings/${recording.id}/transcriptVersions/${activeVer}`) ||
          db.docs.get(`transcriptVersions/${recording.id}_v${activeVer}`) ||
          null;
      }
    }

    if (!vMeta) {
      return {
        eligible: false,
        reason: 'VERSION_METADATA_NOT_FOUND',
        error: `Published transcript version metadata for version ${activeVer} not found on recording "${recording.id}".`,
      };
    }

    if (vMeta.published !== true) {
      return {
        eligible: false,
        reason: 'TRANSCRIPT_NOT_PUBLISHED',
        error: `Transcript version ${activeVer} is not marked published.`,
      };
    }

    const jobId =
      options?.expectedJobId ||
      (recording as any).jobId ||
      (recording as any).sourceProvenance?.jobId ||
      vMeta.jobId;
    const attemptId =
      options?.expectedTranscriptionAttemptId ||
      (recording as any).transcriptionAttemptId ||
      (recording as any).sourceProvenance?.transcriptionAttemptId ||
      vMeta.transcriptionAttemptId;
    const contentHash =
      options?.expectedContentHash ||
      recording.contentHash ||
      vMeta.contentHash ||
      (recording as any).sourceProvenance?.contentHash;

    const gateRes = await verifyTranscriptPublicationGate({
      recordingId: recording.id,
      expectedTenant: options?.expectedTenant ?? {
        organizationId: recording.organizationId,
        userId: recording.userId,
      },
      expectedSourceId: options?.sourceId,
      expectedVersion: activeVer,
      expectedJobId: jobId,
      expectedTranscriptionAttemptId: attemptId,
      expectedContentHash: contentHash,
      db,
      tx: options?.tx,
    });

    if (!gateRes.satisfied) {
      return {
        eligible: false,
        reason: gateRes.reason || 'PUBLICATION_GATE_FAILED',
        error: gateRes.error || `Publication gate check failed: ${gateRes.reason}`,
      };
    }

    return {
      eligible: true,
      versionMetadata: gateRes.versionMetadata ?? vMeta,
    };
  } catch (err: any) {
    return {
      eligible: false,
      reason: 'VERIFICATION_ERROR',
      error: `Publication verification failed: ${err?.message || err}`,
    };
  }
}

// ============================================================================
// Core Folder Intelligence Functions
// ============================================================================

/**
 * Indexes a published recording's keyword intelligence and speaker metadata into the
 * folder intelligence contribution store.
 *
 * Guaranteed Properties:
 * 1. Idempotent: Uses deterministic document ID `${sourceId}_${recordingId}`.
 * 2. Atomic Replacement: Replaces previous version contributions completely.
 * 3. Publication Gate: Rejects unpublished or in-progress recordings.
 * 4. Ownership Boundaries: Enforces source active status, tenant isolation, and source association.
 * 5. Deduplication: One contribution per recording per source.
 */
export async function indexPublishedRecordingIntelligence(
  params: IndexRecordingIntelligenceParams
): Promise<IndexRecordingIntelligenceResult> {
  const { sourceId, recordingId, discoveryId, db, tx } = params;
  const nowIso = params.nowIso || new Date().toISOString();

  if (!sourceId || typeof sourceId !== 'string') {
    return { success: false, status: 'failed', error: 'sourceId is required.' };
  }
  if (!recordingId || typeof recordingId !== 'string') {
    return { success: false, status: 'failed', error: 'recordingId is required.' };
  }
  if (!db) {
    return { success: false, status: 'failed', error: 'Database handle is required.' };
  }

  const normalizeHash = (h?: string | null): string =>
    typeof h === 'string' && h.trim().length > 0 ? normalizeSha256(h) : '';

  const runIndexingInTx = async (
    activeTx: any
  ): Promise<IndexRecordingIntelligenceResult> => {
    const effectiveFsTx =
      activeTx?.firestoreTransaction &&
      typeof activeTx.firestoreTransaction.get === 'function' &&
      typeof activeTx.firestoreTransaction.set === 'function'
        ? activeTx.firestoreTransaction
        : activeTx && typeof activeTx.get === 'function' && typeof activeTx.set === 'function'
          ? activeTx
          : null;

    // 1. Load Monitored Source and verify active status (Phase B)
    let source: MonitoredSourceRecord | null = null;
    if (activeTx && typeof activeTx.getSource === 'function') {
      source = await activeTx.getSource(sourceId);
    } else if (effectiveFsTx && typeof db.collection === 'function') {
      const sSnap = await effectiveFsTx.get(db.collection('monitoredSources').doc(sourceId));
      if (sSnap && sSnap.exists) {
        source = typeof sSnap.data === 'function' ? sSnap.data() : sSnap;
      }
    } else if (db.docs instanceof Map) {
      source = db.docs.get(`monitoredSources/${sourceId}`) || null;
    } else if (typeof db.collection === 'function') {
      const sSnap = await db.collection('monitoredSources').doc(sourceId).get();
      if (sSnap && sSnap.exists) {
        source = typeof sSnap.data === 'function' ? sSnap.data() : sSnap;
      }
    }

    if (!source) {
      return {
        success: false,
        status: 'source_not_found',
        error: `Monitored source "${sourceId}" not found.`,
      };
    }

    if (source.status !== 'active') {
      return {
        success: false,
        status: 'source_inactive',
        error: `Monitored source "${sourceId}" is not active (status: "${source.status}").`,
      };
    }

    // 2. Load Recording
    let recording: AudioToTextRecord | null = null;
    if (activeTx && typeof activeTx.getRecording === 'function') {
      recording = await activeTx.getRecording(recordingId);
    } else if (effectiveFsTx && typeof db.collection === 'function') {
      const rSnap = await effectiveFsTx.get(db.collection('recordings').doc(recordingId));
      if (rSnap && rSnap.exists) {
        const data = typeof rSnap.data === 'function' ? rSnap.data() : rSnap;
        recording = { ...data, id: data?.id || recordingId };
      }
    } else if (db.docs instanceof Map) {
      recording = db.docs.get(`recordings/${recordingId}`) || null;
    } else if (typeof db.collection === 'function') {
      const rSnap = await db.collection('recordings').doc(recordingId).get();
      if (rSnap && rSnap.exists) {
        const data = typeof rSnap.data === 'function' ? rSnap.data() : rSnap;
        recording = { ...data, id: data?.id || recordingId };
      }
    }

    if (!recording) {
      return {
        success: false,
        status: 'recording_not_found',
        error: `Recording "${recordingId}" not found.`,
      };
    }

    // 2B. Authoritative Deletion Fence & PurgeState Check Inside Transaction
    let purgeGuard: any = null;
    if (activeTx && typeof activeTx.getPurgeGuard === 'function') {
      purgeGuard = await activeTx.getPurgeGuard(recordingId);
    } else if (effectiveFsTx && typeof db.collection === 'function') {
      const gSnap = await effectiveFsTx.get(
        db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId)
      );
      if (gSnap && gSnap.exists) {
        purgeGuard = typeof gSnap.data === 'function' ? gSnap.data() : gSnap;
      }
    } else if (db.docs instanceof Map) {
      purgeGuard = db.docs.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recordingId}`) || null;
    } else if (typeof db.collection === 'function') {
      const gSnap = await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId).get();
      if (gSnap && gSnap.exists) {
        purgeGuard = typeof gSnap.data === 'function' ? gSnap.data() : gSnap;
      }
    }

    try {
      assertPurgeGuardAllowsWrite(purgeGuard, recordingId, recording.lifecycleId);
    } catch (guardErr: any) {
      return {
        success: false,
        status: 'failed',
        reason: guardErr?.code || 'RECORDING_FROZEN',
        error: guardErr?.message || `Recording "${recordingId}" is frozen for deletion.`,
      };
    }

    if (isRecordingPurgeFrozenState(recording.purgeState)) {
      return {
        success: false,
        status: 'failed',
        reason: 'RECORDING_FROZEN',
        error: `Recording "${recordingId}" is frozen for deletion (purgeState="${recording.purgeState}").`,
      };
    }

    // 3. Enforce Tenant and User Ownership Boundaries (Phase B)
    if (source.organizationId) {
      const recOrg = recording.organizationId ?? null;
      if (recOrg !== source.organizationId) {
        return {
          success: false,
          status: 'tenant_mismatch',
          error: `Recording organization "${recOrg}" does not match source organization "${source.organizationId}".`,
        };
      }
    } else {
      if (recording.userId !== source.userId) {
        return {
          success: false,
          status: 'user_mismatch',
          error: `Recording owner "${recording.userId}" does not match personal source owner "${source.userId}".`,
        };
      }
    }

    // 4. Enforce Authoritative Transaction-Bound Source Membership (Batch 4B.1)
    // Immutable recording.sourceProvenance / sourceAssociations alone are NOT sufficient
    // if all discoveries in monitoredSourceDiscoveries for this source have been superseded or removed.
    const VALID_IN_FLIGHT_DISCOVERY_STATUSES = new Set([
      'completed',
      'enqueued',
      'processing',
      'ready',
      'discovered',
    ]);
    const NON_AUTHORIZING_IN_FLIGHT_STATUSES = new Set([
      'discovered',
      'deferred',
      'ready',
      'enqueued',
      'processing',
      'discovering',
    ]);
    const isDiscoveryTenantMatch = (d: any): boolean =>
      isDiscoveryTenantMatchForSource(d, source!);
    const isAuthorizedCompletionForDiscovery = (discId: string): boolean =>
      isAuthorizedDiscoveryCompletionTransaction(activeTx, {
        sourceId,
        recordingId: recording.id,
        discoveryId: discId,
      });
    const isDiscoveryMatch = (d: any, expectedDiscId?: string): boolean => {
      if (!d || typeof d !== 'object') return false;
      const dId = d.id || expectedDiscId;
      if (!dId) return false;
      if (expectedDiscId && dId !== expectedDiscId) return false;
      if (d.sourceId !== sourceId) return false;
      if (d.canonicalRecordingId !== recording.id && d.recordingId !== recording.id) return false;
      return isDiscoveryTenantMatch(d);
    };

    let hasIndexingMembership = false;
    let hasInFlightAssociation = false;
    let inFlightDiscoveryStatus: string | undefined = undefined;
    let resolvedDiscoveryId: string | undefined = undefined;

    if (discoveryId) {
      let discDoc: any = null;
      try {
        if (activeTx && typeof activeTx.getDiscovery === 'function') {
          const raw = await activeTx.getDiscovery(discoveryId);
          discDoc = raw ? { ...raw, id: raw.id || discoveryId } : null;
        } else if (effectiveFsTx && typeof db.collection === 'function') {
          const snap = await effectiveFsTx.get(db.collection('monitoredSourceDiscoveries').doc(discoveryId));
          if (snap && snap.exists) {
            const raw = typeof snap.data === 'function' ? snap.data() : snap;
            discDoc = { ...raw, id: raw?.id || snap.id || discoveryId };
          }
        } else if (db.docs instanceof Map) {
          const raw = db.docs.get(`monitoredSourceDiscoveries/${discoveryId}`) || null;
          discDoc = raw ? { ...raw, id: raw.id || discoveryId } : null;
        } else if (!activeTx && typeof db.collection === 'function') {
          const snap = await db.collection('monitoredSourceDiscoveries').doc(discoveryId).get();
          if (snap && snap.exists) {
            const raw = typeof snap.data === 'function' ? snap.data() : snap;
            discDoc = { ...raw, id: raw?.id || snap.id || discoveryId };
          }
        }
      } catch (discErr: any) {
        return {
          success: false,
          status: 'failed',
          error: `Discovery association lookup failed: ${discErr?.message || String(discErr)}`,
        };
      }

      if (discDoc) {
        const d = typeof discDoc.data === 'function' ? discDoc.data() : discDoc;
        const resolvedId = d.id || discoveryId;
        if (isDiscoveryMatch(d, discoveryId)) {
          const isAuthorizedCompletion = isAuthorizedCompletionForDiscovery(resolvedId);
          const isAuthorizing = isAuthorizedCompletion
            ? VALID_IN_FLIGHT_DISCOVERY_STATUSES.has(d.status)
            : d.status === 'completed';
          if (isAuthorizing) {
            hasIndexingMembership = true;
            resolvedDiscoveryId = resolvedId;
          } else if (NON_AUTHORIZING_IN_FLIGHT_STATUSES.has(d.status)) {
            hasInFlightAssociation = true;
            inFlightDiscoveryStatus = d.status;
          }
        }
      }
    }

    // Check if any valid completed discovery (or non-authorizing in-flight association outside completion tx)
    // references this canonical/legacy recording. Always prefers an indexing-authorizing discovery.
    if (!hasIndexingMembership) {
      try {
        const authorizingCandidates: Array<{ id: string; doc: any }> = [];
        const inFlightCandidates: Array<{ id: string; doc: any }> = [];
        const recordCandidate = (normalized: any) => {
          if (!isDiscoveryMatch(normalized)) return;
          if (normalized.status === 'completed') {
            authorizingCandidates.push({ id: normalized.id, doc: normalized });
          } else if (NON_AUTHORIZING_IN_FLIGHT_STATUSES.has(normalized.status)) {
            inFlightCandidates.push({ id: normalized.id, doc: normalized });
          }
        };
        const collectFromSnap = (dSnap: any) => {
          if (!dSnap || !dSnap.docs) return;
          for (const doc of dSnap.docs) {
            const raw = typeof doc.data === 'function' ? doc.data() : doc;
            if (!raw) continue;
            const docId = raw.id || doc.id;
            const normalized = docId ? { ...raw, id: docId } : raw;
            recordCandidate(normalized);
          }
        };

        if (db.docs instanceof Map) {
          for (const [path, doc] of db.docs.entries()) {
            if (path.startsWith('monitoredSourceDiscoveries/')) {
              const raw = doc as any;
              if (!raw) continue;
              const docId = raw.id || path.slice('monitoredSourceDiscoveries/'.length);
              recordCandidate({ ...raw, id: docId });
            }
          }
        } else if (effectiveFsTx && typeof db.collection === 'function') {
          const qCanonical = db
            .collection('monitoredSourceDiscoveries')
            .where('sourceId', '==', sourceId)
            .where('canonicalRecordingId', '==', recording.id);
          collectFromSnap(await effectiveFsTx.get(qCanonical));

          if (authorizingCandidates.length === 0) {
            const qLegacy = db
              .collection('monitoredSourceDiscoveries')
              .where('sourceId', '==', sourceId)
              .where('recordingId', '==', recording.id);
            collectFromSnap(await effectiveFsTx.get(qLegacy));
          }
        } else if (!activeTx && typeof db.collection === 'function') {
          const qCanonical = db
            .collection('monitoredSourceDiscoveries')
            .where('sourceId', '==', sourceId)
            .where('canonicalRecordingId', '==', recording.id);
          collectFromSnap(await qCanonical.get());

          if (authorizingCandidates.length === 0) {
            const qLegacy = db
              .collection('monitoredSourceDiscoveries')
              .where('sourceId', '==', sourceId)
              .where('recordingId', '==', recording.id);
            collectFromSnap(await qLegacy.get());
          }
        }

        if (authorizingCandidates.length > 0) {
          authorizingCandidates.sort((a, b) => a.id.localeCompare(b.id));
          hasIndexingMembership = true;
          resolvedDiscoveryId = authorizingCandidates[0].id;
        } else if (inFlightCandidates.length > 0 && !hasInFlightAssociation) {
          inFlightCandidates.sort((a, b) => a.id.localeCompare(b.id));
          hasInFlightAssociation = true;
          inFlightDiscoveryStatus = inFlightCandidates[0].doc.status;
        }
      } catch (queryErr: any) {
        return {
          success: false,
          status: 'failed',
          error: `Discovery association query failed: ${queryErr?.message || String(queryErr)}`,
        };
      }
    }

    if (!hasIndexingMembership && !hasInFlightAssociation) {
      return {
        success: false,
        status: 'unrelated_source',
        error: `Recording "${recordingId}" has no active source membership in monitored source "${sourceId}".`,
      };
    }

    // 5. Authoritative Publication Eligibility Check (Phase A + Batch 4B.1 soft-delete gate)
    const eligibility = await checkRecordingPublicationEligibility(recording, db, {
      sourceId,
      expectedTenant: {
        organizationId: source.organizationId,
        userId: source.userId,
      },
      expectedJobId: params.expectedJobId,
      expectedTranscriptionAttemptId: params.expectedTranscriptionAttemptId,
      expectedContentHash: params.expectedContentHash,
      tx: activeTx,
    });

    if (!eligibility.eligible) {
      return {
        success: false,
        status: 'not_eligible',
        reason: eligibility.reason,
        error: eligibility.error || `Recording is not eligible for folder intelligence: ${eligibility.reason}`,
      };
    }

    // In-flight discoveries outside a completion transaction establish source association
    // (preserving not_eligible over unrelated_source) but never authorize indexing.
    if (!hasIndexingMembership) {
      return {
        success: false,
        status: 'not_eligible',
        reason: 'DISCOVERY_NOT_COMPLETED',
        error: `Discovery for recording "${recordingId}" in monitored source "${sourceId}" is not completed (status: "${inFlightDiscoveryStatus}").`,
      };
    }

    // 6. Canonical Transcript Hydration & Keyword Provenance
    const activeVer = recording.activeTranscriptVersion || 1;
    const canonicalHash = recording.contentHash;
    const versionMeta = eligibility.versionMetadata;

    if (!versionMeta) {
      return {
        success: false,
        status: 'not_eligible',
        reason: 'VERSION_METADATA_NOT_FOUND',
        error: `Published transcript version metadata for version ${activeVer} not found on recording "${recording.id}".`,
      };
    }

    const canonicalStorageMode =
      versionMeta.storageMode ?? recording.transcriptStorageMode ?? 'chunked_v2';

    let canonicalTranscriptSegments: TranscriptSegment[] = [];

    if (canonicalStorageMode === 'inline_v1') {
      if (!Array.isArray(recording.transcript) || recording.transcript.length === 0) {
        return {
          success: false,
          status: 'failed',
          reason: 'EMPTY_TRANSCRIPT',
          error: `Inline transcript version ${activeVer} for recording "${recording.id}" is empty.`,
        };
      }
      canonicalTranscriptSegments = recording.transcript;
    } else {
      const hasTxChunkGetter = Boolean(activeTx && typeof activeTx.getTranscriptChunk === 'function');
      const hasDbPublishedGetter = Boolean(db && typeof db.getPublishedChunk === 'function');
      const hasDbDocsMap = Boolean(db && db.docs instanceof Map);
      const hasDbCollection = Boolean(db && typeof db.collection === 'function');

      if (!hasTxChunkGetter && !hasDbPublishedGetter && !hasDbDocsMap && !hasDbCollection) {
        return {
          success: false,
          status: 'failed',
          reason: 'CHUNK_READER_UNAVAILABLE',
          error: `Cannot hydrate chunked transcript for recording "${recording.id}": no chunk reader or database adapter is available.`,
        };
      }

      const resolvePublishedChunk = async (
        recId: string,
        ver: number,
        idx: number
      ) => {
        if (activeTx && typeof activeTx.getTranscriptChunk === 'function') {
          return activeTx.getTranscriptChunk(recId, ver, idx, versionMeta.stagedAttemptKey);
        }
        if (typeof db.getPublishedChunk === 'function') {
          return db.getPublishedChunk(recId, ver, idx);
        }
        if (db.docs instanceof Map) {
          return (
            db.docs.get(`recordings/${recId}/transcriptVersions/${ver}/chunks/${idx}`) ||
            db.docs.get(`chunks/${recId}_v${ver}_c${idx}`) ||
            null
          );
        }
        if (typeof db.collection === 'function') {
          const docRef = db
            .collection('recordings')
            .doc(recId)
            .collection('transcriptVersions')
            .doc(String(ver))
            .collection('chunks')
            .doc(String(idx));
          const snap = effectiveFsTx
            ? await effectiveFsTx.get(docRef)
            : await docRef.get();
          if (snap && snap.exists) {
            return typeof snap.data === 'function' ? snap.data() : snap;
          }
          return null;
        }
        return null;
      };

      try {
        const hydrated = await hydratePublishedTranscriptChunks({
          recordingId: recording.id,
          versionMetadata: versionMeta,
          expectedVersion: activeVer,
          allowEmpty: false,
          getChunk: resolvePublishedChunk,
        });
        canonicalTranscriptSegments = hydrated.segments;
      } catch (err: unknown) {
        if (err instanceof TranscriptHydrationError) {
          return {
            success: false,
            status: 'failed',
            reason: err.code,
            error: err.message,
          };
        }
        return {
          success: false,
          status: 'failed',
          reason: 'CHUNK_HYDRATION_FAILED',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    let keywordIntelligence: MeetingKeywordIntelligence | null = null;
    const existingKw = recording.keywordIntelligence;
    let hasValidKeywordProvenance = false;

    if (
      existingKw &&
      Array.isArray(existingKw.keywords) &&
      existingKw.keywords.length > 0
    ) {
      const kwVersion = existingKw.transcriptVersion ?? (existingKw as { version?: number }).version;
      const kwHash = existingKw.contentHash;

      const versionMatches = typeof kwVersion === 'number' && kwVersion === activeVer;
      const hashMatches =
        typeof kwHash === 'string' &&
        kwHash.trim().length > 0 &&
        typeof canonicalHash === 'string' &&
        canonicalHash.trim().length > 0 &&
        normalizeSha256(kwHash) === normalizeSha256(canonicalHash);

      if (versionMatches && hashMatches) {
        hasValidKeywordProvenance = true;
        keywordIntelligence = existingKw;
      }
    }

    if (!hasValidKeywordProvenance) {
      const normalizedSourceLanguage = normalizeBcp47LanguageTag(recording.sourceLanguage);
      const fallbackCandidates = extractDeterministicKeywordCandidatesFromSegments(
        canonicalTranscriptSegments,
        { language: normalizedSourceLanguage }
      );

      keywordIntelligence = extractDeterministicKeywordIntelligence(
        canonicalTranscriptSegments,
        fallbackCandidates,
        {
          language: normalizedSourceLanguage,
          filterZeroOccurrences: true,
        }
      );
      keywordIntelligence.transcriptVersion = activeVer;
      if (canonicalHash) {
        keywordIntelligence.contentHash = canonicalHash;
      }
    }

    // Sanitize and normalize keyword records
    const sanitizedKeywords: MeetingKeywordRecord[] = (keywordIntelligence.keywords || [])
      .filter((k) => k && typeof k.keyword === 'string' && k.keyword.trim().length > 0 && k.frequency > 0)
      .map((k) => ({
        keyword: k.keyword.trim(),
        normalizedKeyword: k.normalizedKeyword || normalizeKeywordText(k.keyword),
        category: k.category || 'general',
        frequency: k.frequency,
        relevanceScore: k.relevanceScore,
        speakerDistribution: k.speakerDistribution || {},
        occurrences: Array.isArray(k.occurrences)
          ? k.occurrences.map((occ) => ({
              segmentIndex: occ.segmentIndex,
              startTime: occ.startTime,
              endTime: occ.endTime,
              speaker: occ.speaker || 'Unknown Speaker',
              matchedText: occ.matchedText || k.keyword,
              characterStart: occ.characterStart,
              characterEnd: occ.characterEnd,
            }))
          : [],
      }));

    // 7. Extract Speaker Intelligence from canonical validated segments
    const speakerEntries = extractSpeakerIntelligenceEntries(recording, canonicalTranscriptSegments);

    // 8. Build Deterministic Contribution Document (strip nested undefined fields for Firestore compatibility)
    const stripUndefinedDeep = <T>(val: T): T => {
      if (Array.isArray(val)) {
        return val.map((item) => stripUndefinedDeep(item)) as unknown as T;
      }
      if (val && typeof val === 'object' && Object.getPrototypeOf(val) === Object.prototype) {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (v !== undefined) {
            cleaned[k] = stripUndefinedDeep(v);
          }
        }
        return cleaned as T;
      }
      return val;
    };

    const docId = `${sourceId}_${recordingId}`;
    const subPath = `monitoredSources/${sourceId}/contributions/${recordingId}`;
    const rootPath = `sourceIntelligenceContributions/${docId}`;

    const contribution: RecordingIntelligenceContribution = stripUndefinedDeep({
      id: docId,
      sourceId,
      monitoredSourceId: sourceId,
      organizationId: source.organizationId || recording.organizationId || null,
      userId: source.userId || recording.userId,
      discoveryId: resolvedDiscoveryId || (recording as any).discoveryId || (recording as any).sourceProvenance?.discoveryId,
      providerArtifactId:
        (recording as any).providerArtifactId ||
        (recording as any).sourceProvenance?.providerArtifactId,
      recordingId,
      ...(isValidLifecycleId(recording.lifecycleId)
        ? { recordingLifecycleId: recording.lifecycleId }
        : {}),
      fileName: recording.fileName || 'meeting_recording.mp3',
      contentHash: recording.contentHash || '',
      transcriptVersion: activeVer,
      status: 'completed',
      indexedAt: nowIso,
      keywords: sanitizedKeywords,
      speakers: speakerEntries,
      provenance: (recording as any).sourceProvenance,
      summary: recording.summary,
    });

    // 9. Read Existing Contribution Documents Inside Transaction Before Any Writes (Read-Before-Write + Monotonicity)
    const subRef =
      typeof db.collection === 'function'
        ? db.collection('monitoredSources').doc(sourceId).collection('contributions').doc(recordingId)
        : null;
    const rootRef =
      typeof db.collection === 'function'
        ? db.collection('sourceIntelligenceContributions').doc(docId)
        : null;

    let existingSub: RecordingIntelligenceContribution | null = null;
    let existingRoot: RecordingIntelligenceContribution | null = null;

    if (effectiveFsTx && subRef && rootRef) {
      const [subSnap, rootSnap] = await Promise.all([
        effectiveFsTx.get(subRef),
        effectiveFsTx.get(rootRef),
      ]);
      existingSub = subSnap && subSnap.exists ? (typeof subSnap.data === 'function' ? subSnap.data() : subSnap) : null;
      existingRoot = rootSnap && rootSnap.exists ? (typeof rootSnap.data === 'function' ? rootSnap.data() : rootSnap) : null;
    } else if (db.docs instanceof Map) {
      existingSub = (db.docs.get(subPath) as RecordingIntelligenceContribution) || null;
      existingRoot = (db.docs.get(rootPath) as RecordingIntelligenceContribution) || null;
    }

    const incomingVer = activeVer;
    const incomingHash = normalizeHash(contribution.contentHash);

    if (existingSub && existingRoot) {
      const subVer = Number(existingSub.transcriptVersion || 0);
      const rootVer = Number(existingRoot.transcriptVersion || 0);
      const subHash = normalizeHash(existingSub.contentHash);
      const rootHash = normalizeHash(existingRoot.contentHash);

      // Rule E: Existing subcollection and root documents disagree
      if (subVer !== rootVer) {
        return {
          success: false,
          status: 'inconsistent_contribution',
          reason: 'CONTRIBUTION_VERSION_MISMATCH',
          error: `Subcollection contribution version (${subVer}) disagrees with root contribution version (${rootVer}) for recording "${recordingId}".`,
        };
      }
      if (
        isValidLifecycleId(recording.lifecycleId) &&
        ((existingSub.recordingLifecycleId && existingSub.recordingLifecycleId !== recording.lifecycleId) ||
          (existingRoot.recordingLifecycleId && existingRoot.recordingLifecycleId !== recording.lifecycleId))
      ) {
        return {
          success: false,
          status: 'inconsistent_contribution',
          reason: 'LIFECYCLE_MISMATCH',
          error: `Existing contribution lifecycle disagrees with recording "${recordingId}" lifecycle "${recording.lifecycleId}".`,
        };
      }
      if (subHash !== rootHash) {
        return {
          success: false,
          status: 'inconsistent_contribution',
          reason: 'CONTRIBUTION_HASH_MISMATCH',
          error: `Subcollection contribution contentHash disagrees with root contribution contentHash for recording "${recordingId}".`,
        };
      }

      // Rule A: Lower transcript version cannot overwrite higher version
      if (incomingVer < subVer) {
        return {
          success: false,
          status: 'stale_version',
          reason: 'STALE_TRANSCRIPT_VERSION',
          error: `Incoming transcript version (${incomingVer}) is older than existing indexed version (${subVer}) for recording "${recordingId}".`,
        };
      }

      // Rule B & C: Same version
      if (incomingVer === subVer) {
        if (incomingHash === subHash) {
          return {
            success: true,
            status: 'indexed',
            reason: 'IDEMPOTENT_NO_OP',
            contribution: existingSub,
          };
        }
        return {
          success: false,
          status: 'provenance_conflict',
          reason: 'PROVENANCE_HASH_CONFLICT',
          error: `Provenance conflict at transcript version ${incomingVer} for recording "${recordingId}": incoming contentHash differs from existing contribution.`,
        };
      }
    } else if (existingSub || existingRoot) {
      // Rule E: Partial existence (only one of the two contribution docs exists)
      const sole = (existingSub || existingRoot)!;
      const soleVer = Number(sole.transcriptVersion || 0);
      const soleHash = normalizeHash(sole.contentHash);

      if (incomingVer < soleVer) {
        return {
          success: false,
          status: 'stale_version',
          reason: 'STALE_TRANSCRIPT_VERSION',
          error: `Incoming transcript version (${incomingVer}) is older than existing partial contribution version (${soleVer}) for recording "${recordingId}".`,
        };
      }
      if (incomingVer === soleVer && incomingHash !== soleHash) {
        return {
          success: false,
          status: 'provenance_conflict',
          reason: 'PROVENANCE_HASH_CONFLICT',
          error: `Provenance conflict against partial contribution at version ${incomingVer} for recording "${recordingId}".`,
        };
      }
      // If incomingVer > soleVer, or (incomingVer === soleVer && incomingHash === soleHash),
      // authoritative published metadata establishes the valid contribution and repairs both docs atomically.
    }

    // 10. Atomic Full-Document Replacement in Both Locations (NO { merge: true })
    if (effectiveFsTx && subRef && rootRef) {
      effectiveFsTx.set(subRef, contribution);
      effectiveFsTx.set(rootRef, contribution);
    } else if (db.docs instanceof Map) {
      if ((db as any).failContributionWrites) {
        throw new Error('Simulated contribution persistence write failure');
      }
      db.docs.set(subPath, structuredClone(contribution));
      db.docs.set(rootPath, structuredClone(contribution));
    } else {
      return {
        success: false,
        status: 'failed',
        error: 'Transactional write capability is unavailable for contribution persistence.',
      };
    }

    return {
      success: true,
      status: 'indexed',
      contribution,
    };
  };

  try {
    if (tx) {
      return await runIndexingInTx(tx);
    }
    if (typeof db.runTransaction === 'function') {
      return await db.runTransaction(async (fsTx: any) => {
        const wrappedTx =
          fsTx && (fsTx.firestoreTransaction || typeof fsTx.getSource === 'function')
            ? fsTx
            : {
                firestoreTransaction: fsTx,
                get: typeof fsTx?.get === 'function' ? fsTx.get.bind(fsTx) : undefined,
                set: typeof fsTx?.set === 'function' ? fsTx.set.bind(fsTx) : undefined,
                delete: typeof fsTx?.delete === 'function' ? fsTx.delete.bind(fsTx) : undefined,
              };
        return runIndexingInTx(wrappedTx);
      });
    }
    if (db.docs instanceof Map) {
      return await runIndexingInTx(undefined);
    }
    return {
      success: false,
      status: 'failed',
      error: 'Database handle does not support Firestore transactions.',
    };
  } catch (persistErr: any) {
    return {
      success: false,
      status: 'failed',
      error: `Failed to persist intelligence contribution: ${persistErr?.message || String(persistErr)}`,
    };
  }
}

/**
 * Removes an intelligence contribution when a recording is deleted, unlinked, or superseded.
 */
export async function removeRecordingIntelligenceContribution(
  sourceId: string,
  recordingId: string,
  db: any
): Promise<boolean> {
  if (!sourceId || typeof sourceId !== 'string' || !sourceId.trim()) {
    throw new FolderIntelligenceError('INVALID_ARGUMENT', 'sourceId is required for contribution removal.', 400);
  }
  if (!recordingId || typeof recordingId !== 'string' || !recordingId.trim()) {
    throw new FolderIntelligenceError('INVALID_ARGUMENT', 'recordingId is required for contribution removal.', 400);
  }
  if (!db) {
    throw new FolderIntelligenceError('TRANSACTION_UNAVAILABLE', 'Database handle is required for contribution removal.', 500);
  }

  const docId = `${sourceId}_${recordingId}`;
  const subPath = `monitoredSources/${sourceId}/contributions/${recordingId}`;
  const rootPath = `sourceIntelligenceContributions/${docId}`;

  if (typeof db.runTransaction === 'function' && typeof db.collection === 'function') {
    const subRef = db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('contributions')
      .doc(recordingId);
    const rootRef = db.collection('sourceIntelligenceContributions').doc(docId);

    return await db.runTransaction(async (fsTx: any) => {
      if (!fsTx || typeof fsTx.get !== 'function' || typeof fsTx.delete !== 'function') {
        throw new FolderIntelligenceError(
          'TRANSACTION_UNSUPPORTED',
          'Firestore transaction must support get and delete for atomic paired contribution removal.',
          500
        );
      }

      // Read both representations inside the transaction before performing any writes
      const [subSnap, rootSnap] = await Promise.all([fsTx.get(subRef), fsTx.get(rootRef)]);
      const subExists = Boolean(subSnap && subSnap.exists);
      const rootExists = Boolean(rootSnap && rootSnap.exists);

      if (!subExists && !rootExists) {
        return true;
      }

      if (subExists) {
        fsTx.delete(subRef);
      }
      if (rootExists) {
        fsTx.delete(rootRef);
      }
      return true;
    });
  }

  if (db.docs instanceof Map) {
    const hadSub = db.docs.has(subPath);
    const hadRoot = db.docs.has(rootPath);
    const prevSub = hadSub ? db.docs.get(subPath) : undefined;
    const prevRoot = hadRoot ? db.docs.get(rootPath) : undefined;

    try {
      if ((db as any).failContributionWrites) {
        throw new Error('Simulated contribution persistence delete failure');
      }
      if (hadSub) db.docs.delete(subPath);
      if (hadRoot) db.docs.delete(rootPath);
      return true;
    } catch (err) {
      if (hadSub) db.docs.set(subPath, prevSub);
      if (hadRoot) db.docs.set(rootPath, prevRoot);
      throw err;
    }
  }

  throw new FolderIntelligenceError(
    'TRANSACTION_UNSUPPORTED',
    'Database handle does not support Firestore transactions for atomic paired contribution removal.',
    500
  );
}

const RECONCILE_ROOT_ORPHAN_BATCH_LIMIT = 500;

/**
 * Loads all active intelligence contributions for a monitored source from the
 * canonical subcollection `monitoredSources/{sourceId}/contributions`.
 *
 * Secondary root-index documents (`sourceIntelligenceContributions`) are never
 * automatically resurrected here when the canonical subcollection is empty or
 * when a read fails.
 */
export async function loadMonitoredSourceContributions(
  sourceId: string,
  db: any,
  options?: { includeDeleted?: boolean }
): Promise<RecordingIntelligenceContribution[]> {
  if (!sourceId || typeof sourceId !== 'string' || !sourceId.trim()) {
    throw new FolderIntelligenceError('INVALID_ARGUMENT', 'sourceId is required to load contributions.', 400);
  }
  if (!db) {
    throw new FolderIntelligenceError('INVALID_DATABASE', 'Database handle is required to load contributions.', 500);
  }

  const contributions: RecordingIntelligenceContribution[] = [];
  const seenRecordingIds = new Set<string>();

  const pushCanonicalItem = (item: RecordingIntelligenceContribution | null | undefined) => {
    if (!item || !item.recordingId) return;
    if (item.sourceId && item.sourceId !== sourceId) return;
    if (item.monitoredSourceId && item.monitoredSourceId !== sourceId) return;
    if (seenRecordingIds.has(item.recordingId)) return;
    seenRecordingIds.add(item.recordingId);
    contributions.push(item);
  };

  if (typeof db.collection === 'function') {
    const snap = await db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('contributions')
      .get();

    if (snap && snap.docs) {
      for (const doc of snap.docs) {
        const data = typeof doc.data === 'function' ? doc.data() : doc;
        pushCanonicalItem(data as RecordingIntelligenceContribution);
      }
    }
  } else if (db.docs instanceof Map) {
    const subPrefix = `monitoredSources/${sourceId}/contributions/`;
    for (const [path, data] of db.docs.entries()) {
      if (path.startsWith(subPrefix)) {
        pushCanonicalItem(data as RecordingIntelligenceContribution);
      }
    }
  } else {
    throw new FolderIntelligenceError(
      'INVALID_DATABASE',
      'Database handle does not support querying canonical contributions.',
      500
    );
  }

  // Filter out contributions whose parent recording is deleted or purged (unless includeDeleted is requested)
  if (options?.includeDeleted) {
    return contributions;
  }

  const activeContributions: RecordingIntelligenceContribution[] = [];
  for (const c of contributions) {
    let rec: any = null;
    if (typeof db.collection === 'function') {
      try {
        const snap = await db.collection('recordings').doc(c.recordingId).get();
        if (snap && snap.exists) {
          rec = typeof snap.data === 'function' ? snap.data() : snap;
        }
      } catch (lookupErr: any) {
        throw new FolderIntelligenceError(
          'RECORDING_LOOKUP_FAILED',
          `Failed to read recording "${c.recordingId}" while loading contributions for source "${sourceId}": ${lookupErr?.message || String(lookupErr)}`,
          500
        );
      }
    } else if (db.docs instanceof Map) {
      if ((db as any).failRecordingReads) {
        throw new FolderIntelligenceError(
          'RECORDING_LOOKUP_FAILED',
          `Failed to read recording "${c.recordingId}" while loading contributions for source "${sourceId}": Simulated recording read error`,
          500
        );
      }
      rec = db.docs.get(`recordings/${c.recordingId}`) || null;
    }

    // Missing recording document: do not expose as active analytics data
    if (!rec) {
      continue;
    }
    if (rec.deletedAt || rec.status === 'deleted') {
      continue;
    }
    activeContributions.push(c);
  }

  return activeContributions;
}

type RootReconcilePhase = 'sourceId' | 'monitoredSourceId';

interface RootReconcileCursorState {
  phase: RootReconcilePhase;
  lastDocId: string | null;
}

interface BoundedRootContributionsPage {
  items: RecordingIntelligenceContribution[];
  rawCount: number;
  lastDocId: string | null;
}

function isRootContributionForSource(
  item: RecordingIntelligenceContribution | null | undefined,
  sourceId: string
): boolean {
  if (!item || !item.recordingId) return false;
  // Reject conflicting source identifiers
  if (item.sourceId && item.sourceId !== sourceId) return false;
  if (item.monitoredSourceId && item.monitoredSourceId !== sourceId) return false;
  return item.sourceId === sourceId || item.monitoredSourceId === sourceId;
}

function parseRootReconcileCursorData(data: any): RootReconcileCursorState {
  const phase: RootReconcilePhase =
    data?.phase === 'monitoredSourceId' ? 'monitoredSourceId' : 'sourceId';
  const lastDocId =
    typeof data?.lastDocId === 'string' && data.lastDocId.length > 0 ? data.lastDocId : null;
  return { phase, lastDocId };
}

function cursorStatesEqual(a: RootReconcileCursorState, b: RootReconcileCursorState): boolean {
  return a.phase === b.phase && a.lastDocId === b.lastDocId;
}

async function readRootReconcileCursor(sourceId: string, db: any): Promise<RootReconcileCursorState> {
  if (typeof db.collection === 'function') {
    const snap = await db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('reconciliationState')
      .doc('rootContributions')
      .get();
    if (!snap || !snap.exists) return { phase: 'sourceId', lastDocId: null };
    const data = typeof snap.data === 'function' ? snap.data() : snap;
    return parseRootReconcileCursorData(data);
  }
  if (db.docs instanceof Map) {
    const data = db.docs.get(`monitoredSources/${sourceId}/reconciliationState/rootContributions`);
    return data ? parseRootReconcileCursorData(data) : { phase: 'sourceId', lastDocId: null };
  }
  return { phase: 'sourceId', lastDocId: null };
}

/**
 * Concurrency-safe compare-and-set update for the per-source root reconciliation cursor.
 * Returns true if the cursor matched `expectedState` and was updated to `nextState`,
 * or false if another worker already advanced/modified the cursor.
 */
export async function compareAndSetRootReconcileCursor(
  sourceId: string,
  db: any,
  expectedState: RootReconcileCursorState,
  nextState: RootReconcileCursorState
): Promise<boolean> {
  if (typeof db.runTransaction === 'function' && typeof db.collection === 'function') {
    const cursorRef = db
      .collection('monitoredSources')
      .doc(sourceId)
      .collection('reconciliationState')
      .doc('rootContributions');

    return await db.runTransaction(async (fsTx: any) => {
      if (!fsTx || typeof fsTx.get !== 'function' || typeof fsTx.set !== 'function') {
        throw new FolderIntelligenceError(
          'TRANSACTION_UNSUPPORTED',
          'Firestore transaction must support get and set for concurrency-safe cursor updates.',
          500
        );
      }

      const snap = await fsTx.get(cursorRef);
      const currentState: RootReconcileCursorState =
        snap && snap.exists
          ? parseRootReconcileCursorData(typeof snap.data === 'function' ? snap.data() : snap)
          : { phase: 'sourceId', lastDocId: null };

      if (!cursorStatesEqual(currentState, expectedState)) {
        return false;
      }

      fsTx.set(
        cursorRef,
        {
          sourceId,
          phase: nextState.phase,
          lastDocId: nextState.lastDocId,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return true;
    });
  }

  if (db.docs instanceof Map) {
    const key = `monitoredSources/${sourceId}/reconciliationState/rootContributions`;
    const existing = db.docs.get(key);
    const currentState: RootReconcileCursorState = existing
      ? parseRootReconcileCursorData(existing)
      : { phase: 'sourceId', lastDocId: null };

    if (!cursorStatesEqual(currentState, expectedState)) {
      return false;
    }

    db.docs.set(key, {
      sourceId,
      phase: nextState.phase,
      lastDocId: nextState.lastDocId,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  throw new FolderIntelligenceError(
    'TRANSACTION_UNSUPPORTED',
    'Database handle does not support Firestore transactions for concurrency-safe cursor updates.',
    500
  );
}

function computeNextRootReconcileCursor(
  current: RootReconcileCursorState,
  page: BoundedRootContributionsPage,
  limit = RECONCILE_ROOT_ORPHAN_BATCH_LIMIT
): RootReconcileCursorState {
  if (page.rawCount >= limit && page.lastDocId) {
    return { phase: current.phase, lastDocId: page.lastDocId };
  }
  // Current population exhausted; advance to the other population (or wrap back to 'sourceId')
  return {
    phase: current.phase === 'sourceId' ? 'monitoredSourceId' : 'sourceId',
    lastDocId: null,
  };
}

/**
 * Bounded, cursor-paginated lookup of secondary root-index contribution documents
 * for a source, used exclusively by explicit reconciliation during rebuild.
 *
 * Uses a single unified cursor cycling deterministically between `sourceId` and
 * `monitoredSourceId` populations, ordered by ascending document ID (`__name__`)
 * with `startAfter(afterDocId)` so deleting earlier documents never skips later ones.
 */
async function loadBoundedRootContributionsForSource(
  sourceId: string,
  db: any,
  cursor: RootReconcileCursorState = { phase: 'sourceId', lastDocId: null },
  limit = RECONCILE_ROOT_ORPHAN_BATCH_LIMIT
): Promise<BoundedRootContributionsPage> {
  const results: RecordingIntelligenceContribution[] = [];
  const seenRecordingIds = new Set<string>();
  let rawCount = 0;
  let lastDocId: string | null = null;
  const queryField = cursor.phase === 'monitoredSourceId' ? 'monitoredSourceId' : 'sourceId';
  const afterDocId = cursor.lastDocId;

  const pushRootItem = (docId: string, item: RecordingIntelligenceContribution | null | undefined) => {
    rawCount++;
    lastDocId = docId;
    if (!isRootContributionForSource(item, sourceId)) return;
    if (seenRecordingIds.has(item!.recordingId)) return;
    seenRecordingIds.add(item!.recordingId);
    results.push(item!);
  };

  if (typeof db.collection === 'function') {
    const baseQuery = db
      .collection('sourceIntelligenceContributions')
      .where(queryField, '==', sourceId);

    if (typeof baseQuery.orderBy === 'function' && typeof baseQuery.limit === 'function') {
      let q = baseQuery.orderBy('__name__', 'asc');
      if (afterDocId && typeof q.startAfter === 'function') {
        q = q.startAfter(afterDocId);
      }
      const rootSnap = await q.limit(limit).get();
      if (rootSnap && rootSnap.docs) {
        for (const doc of rootSnap.docs) {
          if (rawCount >= limit) break;
          const data = typeof doc.data === 'function' ? doc.data() : doc;
          const docId = doc.id || data?.id || `${sourceId}_${data?.recordingId || ''}`;
          pushRootItem(docId, data as RecordingIntelligenceContribution);
        }
      }
    } else {
      // Fallback for minimal mock queries lacking orderBy/startAfter
      const rootSnap = await baseQuery.get();
      const entries: Array<{ docId: string; data: RecordingIntelligenceContribution }> = [];
      if (rootSnap && rootSnap.docs) {
        for (const doc of rootSnap.docs) {
          const data = typeof doc.data === 'function' ? doc.data() : doc;
          const docId = doc.id || data?.id || `${sourceId}_${data?.recordingId || ''}`;
          entries.push({ docId, data: data as RecordingIntelligenceContribution });
        }
      }
      entries.sort((a, b) => (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
      const filtered = afterDocId ? entries.filter((e) => e.docId > afterDocId) : entries;
      for (const entry of filtered.slice(0, limit)) {
        pushRootItem(entry.docId, entry.data);
      }
    }
  } else if (db.docs instanceof Map) {
    const entries: Array<{ docId: string; data: RecordingIntelligenceContribution }> = [];
    for (const [path, data] of db.docs.entries()) {
      if (path.startsWith('sourceIntelligenceContributions/')) {
        const docId = path.slice('sourceIntelligenceContributions/'.length);
        const item = data as RecordingIntelligenceContribution;
        if (item && (item as any)[queryField] === sourceId) {
          entries.push({ docId, data: item });
        }
      }
    }
    entries.sort((a, b) => (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    const filtered = afterDocId ? entries.filter((e) => e.docId > afterDocId) : entries;
    for (const entry of filtered.slice(0, limit)) {
      pushRootItem(entry.docId, entry.data);
    }
  }

  return { items: results, rawCount, lastDocId };
}

function isDiscoveryTenantMatchForSource(
  d: any,
  source: Pick<MonitoredSourceRecord, 'organizationId' | 'userId'>
): boolean {
  if (!d || typeof d !== 'object') return false;
  if (source.organizationId) {
    return (
      typeof d.organizationId === 'string' &&
      d.organizationId.trim().length > 0 &&
      d.organizationId === source.organizationId
    );
  }
  if (
    'organizationId' in d &&
    d.organizationId !== null &&
    d.organizationId !== undefined &&
    d.organizationId !== ''
  ) {
    return false;
  }
  return (
    typeof d.userId === 'string' &&
    d.userId.trim().length > 0 &&
    d.userId === source.userId
  );
}

function isCompletedDiscoveryMemberForSource(
  d: any,
  source: MonitoredSourceRecord,
  sourceId: string,
  recordingId: string
): boolean {
  if (!d || typeof d !== 'object') return false;
  if (d.status !== 'completed') return false;
  if (d.sourceId !== sourceId) return false;
  if (d.canonicalRecordingId !== recordingId && d.recordingId !== recordingId) return false;
  return isDiscoveryTenantMatchForSource(d, source);
}

/**
 * Rebuilds the intelligence database for a monitored source by scanning all completed discoveries,
 * evaluating publication eligibility, and updating contributions.
 */
export async function rebuildMonitoredSourceIntelligence(
  sourceId: string,
  db: any
): Promise<RebuildSourceIntelligenceResult> {
  const result: RebuildSourceIntelligenceResult = {
    sourceId,
    totalScanned: 0,
    indexedCount: 0,
    staleRemovedCount: 0,
    failedCount: 0,
    errors: [],
  };

  // Find all discoveries for sourceId
  const candidateDiscoveries: MonitoredSourceDiscoveryRecord[] = [];

  if (db.docs instanceof Map) {
    for (const [path, data] of db.docs.entries()) {
      if (path.startsWith('monitoredSourceDiscoveries/')) {
        const d = data as MonitoredSourceDiscoveryRecord;
        if (d && d.sourceId === sourceId) {
          candidateDiscoveries.push(d);
        }
      }
    }
  } else if (typeof db.collection === 'function') {
    const snap = await db
      .collection('monitoredSourceDiscoveries')
      .where('sourceId', '==', sourceId)
      .get();
    if (snap && snap.docs) {
      for (const doc of snap.docs) {
        candidateDiscoveries.push(typeof doc.data === 'function' ? doc.data() : doc);
      }
    }
  }

  result.totalScanned = candidateDiscoveries.length;
  const processedRecordingIds = new Set<string>();
  const validRecordingIds = new Set<string>();
  const failedIndexingRecordingIds = new Set<string>();

  for (const disc of candidateDiscoveries) {
    const recId = disc.canonicalRecordingId || (disc as any).recordingId;
    if (!recId || disc.status !== 'completed') continue;
    if (processedRecordingIds.has(recId)) continue;
    processedRecordingIds.add(recId);

    try {
      const idxRes = await indexPublishedRecordingIntelligence({
        sourceId,
        recordingId: recId,
        discoveryId: disc.id,
        db,
      });

      if (idxRes.success) {
        result.indexedCount++;
        validRecordingIds.add(recId);
        failedIndexingRecordingIds.delete(recId);
        try {
          const updateData = {
            intelligenceIndexStatus: 'indexed',
            intelligenceIndexedAt: new Date().toISOString(),
            intelligenceLastError: null,
            updatedAt: new Date().toISOString(),
          };
          if (db.docs instanceof Map) {
            const existing = db.docs.get(`monitoredSourceDiscoveries/${disc.id}`) || {};
            db.docs.set(`monitoredSourceDiscoveries/${disc.id}`, { ...existing, ...updateData });
          } else if (typeof db.collection === 'function') {
            await db.collection('monitoredSourceDiscoveries').doc(disc.id).set(updateData, { merge: true });
          }
        } catch {}
      } else {
        result.failedCount++;
        failedIndexingRecordingIds.add(recId);
        if (idxRes.error) result.errors.push(idxRes.error);
        try {
          const updateData = {
            intelligenceIndexStatus: 'failed',
            intelligenceFailedAt: new Date().toISOString(),
            intelligenceLastError: idxRes.error || idxRes.reason || 'Indexing failed during rebuild',
            updatedAt: new Date().toISOString(),
          };
          if (db.docs instanceof Map) {
            const existing = db.docs.get(`monitoredSourceDiscoveries/${disc.id}`) || {};
            db.docs.set(`monitoredSourceDiscoveries/${disc.id}`, { ...existing, ...updateData });
          } else if (typeof db.collection === 'function') {
            await db.collection('monitoredSourceDiscoveries').doc(disc.id).set(updateData, { merge: true });
          }
        } catch {}
      }
    } catch (err: any) {
      result.failedCount++;
      failedIndexingRecordingIds.add(recId);
      result.errors.push(err?.message || String(err));
    }
  }

  // Phase C: Reconcile and purge stale contributions (canonical + bounded root-only orphan reconciliation)
  let existingContributions: RecordingIntelligenceContribution[] = [];
  let canonicalReadFailed = false;
  try {
    existingContributions = await loadMonitoredSourceContributions(sourceId, db, { includeDeleted: true });
  } catch (canonErr: any) {
    canonicalReadFailed = true;
    result.failedCount++;
    result.errors.push(
      `Failed to load canonical contributions for "${sourceId}" during rebuild reconciliation: ${canonErr?.message || String(canonErr)}`
    );
  }

  if (canonicalReadFailed) {
    return result;
  }

  let rootCursorState: RootReconcileCursorState = { phase: 'sourceId', lastDocId: null };
  let rootReadFailed = false;
  let rootPage: BoundedRootContributionsPage = { items: [], rawCount: 0, lastDocId: null };

  try {
    rootCursorState = await readRootReconcileCursor(sourceId, db);
    rootPage = await loadBoundedRootContributionsForSource(sourceId, db, rootCursorState);
  } catch (rootErr: any) {
    rootReadFailed = true;
    result.failedCount++;
    result.errors.push(
      `Failed to load root-index contributions for "${sourceId}" during rebuild reconciliation: ${rootErr?.message || String(rootErr)}`
    );
  }

  const canonicalRecordingIds = new Set(existingContributions.map((c) => c.recordingId));
  const rootOnlyOrphans = rootReadFailed
    ? []
    : rootPage.items.filter((c) => !canonicalRecordingIds.has(c.recordingId));

  if (existingContributions.length === 0 && rootOnlyOrphans.length === 0) {
    if (!rootReadFailed) {
      const nextCursor = computeNextRootReconcileCursor(rootCursorState, rootPage);
      if (
        nextCursor.phase !== rootCursorState.phase ||
        nextCursor.lastDocId !== rootCursorState.lastDocId
      ) {
        try {
          await compareAndSetRootReconcileCursor(sourceId, db, rootCursorState, nextCursor);
        } catch (cursorErr: any) {
          result.failedCount++;
          result.errors.push(
            `Failed to update root reconciliation cursor for "${sourceId}": ${cursorErr?.message || String(cursorErr)}`
          );
        }
      }
    }
    return result;
  }

  // Load authoritative monitored source for strict tenant-aware membership reconciliation
  let source: MonitoredSourceRecord | null = null;
  let sourceReadFailed = false;
  if (db.docs instanceof Map) {
    if ((db as any).failSourceReads) {
      sourceReadFailed = true;
      result.failedCount++;
      result.errors.push(`Failed to read monitored source "${sourceId}" during rebuild reconciliation: Simulated read error`);
    } else {
      source = db.docs.get(`monitoredSources/${sourceId}`) || null;
    }
  } else if (typeof db.collection === 'function') {
    try {
      const sSnap = await db.collection('monitoredSources').doc(sourceId).get();
      source = sSnap && sSnap.exists ? (typeof sSnap.data === 'function' ? sSnap.data() : sSnap) : null;
    } catch (srcErr: any) {
      sourceReadFailed = true;
      result.failedCount++;
      result.errors.push(
        `Failed to read monitored source "${sourceId}" during rebuild reconciliation: ${srcErr?.message || String(srcErr)}`
      );
    }
  }

  if (sourceReadFailed) {
    return result;
  }
  if (!source) {
    result.failedCount++;
    result.errors.push(
      `Monitored source "${sourceId}" could not be authoritatively loaded during rebuild reconciliation.`
    );
    return result;
  }

  for (const contrib of existingContributions) {
    const cRecId = contrib.recordingId;
    if (validRecordingIds.has(cRecId)) {
      continue;
    }

    // A transient indexing failure or read error during rebuild must NOT cause an existing contribution to be deleted!
    // Distinguish a successful Firestore read returning a nonexistent recording from a failed Firestore read.
    // A failed recording read must never be interpreted as authoritative deletion.
    let shouldRemove = false;
    let recDoc: any = null;
    let recReadFailed = false;

    if (db.docs instanceof Map) {
      if ((db as any).failRecordingReads) {
        recReadFailed = true;
        const errMsg = `Failed to read recording "${cRecId}" during rebuild reconciliation: Simulated read error`;
        result.failedCount++;
        result.errors.push(errMsg);
      } else {
        recDoc = db.docs.get(`recordings/${cRecId}`) || null;
      }
    } else if (typeof db.collection === 'function') {
      try {
        const snap = await db.collection('recordings').doc(cRecId).get();
        recDoc = snap && snap.exists ? (typeof snap.data === 'function' ? snap.data() : snap) : null;
      } catch (readErr: any) {
        recReadFailed = true;
        const errMsg = `Failed to read recording "${cRecId}" during rebuild reconciliation: ${readErr?.message || String(readErr)}`;
        result.failedCount++;
        result.errors.push(errMsg);
      }
    }

    if (recReadFailed) {
      // Preservation guarantee: On read failure, do not delete or mark as stale.
      continue;
    }

    if (!recDoc) {
      // Recording authoritatively deleted / missing from recordings collection
      shouldRemove = true;
    } else if (recDoc.deletedAt || recDoc.status === 'deleted') {
      // Recording is marked as deleted
      shouldRemove = true;
    } else {
      // Check if recording has authoritative tenant-valid completed discovery membership for this source
      const hasCompletedDisc = candidateDiscoveries.some((d) =>
        isCompletedDiscoveryMemberForSource(d, source!, sourceId, cRecId)
      );

      if (!hasCompletedDisc) {
        shouldRemove = true; // Unlinked or lacking valid tenant-matched completed discovery
      } else if (
        recDoc.activeTranscriptVersion &&
        contrib.transcriptVersion &&
        recDoc.activeTranscriptVersion !== contrib.transcriptVersion
      ) {
        // Superseded transcript version: preserve the existing valid contribution if replacement
        // indexing failed during this rebuild while the recording remains valid and source-associated.
        if (!failedIndexingRecordingIds.has(cRecId)) {
          shouldRemove = true;
        }
      }
    }

    if (shouldRemove) {
      try {
        const removed = await removeRecordingIntelligenceContribution(sourceId, cRecId, db);
        if (removed) {
          result.staleRemovedCount++;
        } else {
          result.failedCount++;
          result.errors.push(`Failed to remove stale contribution "${cRecId}": removal returned false`);
        }
      } catch (remErr: any) {
        result.failedCount++;
        result.errors.push(`Failed to remove stale contribution "${cRecId}": ${remErr?.message || String(remErr)}`);
      }
    }
  }

  // Reconcile root-only orphan documents (present in sourceIntelligenceContributions without a canonical subcollection doc)
  for (const orphan of rootOnlyOrphans) {
    const cRecId = orphan.recordingId;
    if (validRecordingIds.has(cRecId)) {
      continue;
    }

    let shouldRemoveOrphan = false;
    let recDoc: any = null;
    let recReadFailed = false;

    if (db.docs instanceof Map) {
      if ((db as any).failRecordingReads) {
        recReadFailed = true;
        result.failedCount++;
        result.errors.push(`Failed to read recording "${cRecId}" during root-orphan reconciliation: Simulated read error`);
      } else {
        recDoc = db.docs.get(`recordings/${cRecId}`) || null;
      }
    } else if (typeof db.collection === 'function') {
      try {
        const snap = await db.collection('recordings').doc(cRecId).get();
        recDoc = snap && snap.exists ? (typeof snap.data === 'function' ? snap.data() : snap) : null;
      } catch (readErr: any) {
        recReadFailed = true;
        result.failedCount++;
        result.errors.push(
          `Failed to read recording "${cRecId}" during root-orphan reconciliation: ${readErr?.message || String(readErr)}`
        );
      }
    }

    if (recReadFailed) {
      // Preservation guarantee: On read failure, do not delete root-only doc.
      continue;
    }

    if (!recDoc || recDoc.deletedAt || recDoc.status === 'deleted') {
      shouldRemoveOrphan = true;
    } else {
      const hasCompletedDisc = candidateDiscoveries.some((d) =>
        isCompletedDiscoveryMemberForSource(d, source!, sourceId, cRecId)
      );
      if (!hasCompletedDisc || !failedIndexingRecordingIds.has(cRecId)) {
        shouldRemoveOrphan = true;
      }
    }

    if (shouldRemoveOrphan) {
      try {
        const removed = await removeRecordingIntelligenceContribution(sourceId, cRecId, db);
        if (removed) {
          result.staleRemovedCount++;
        } else {
          result.failedCount++;
          result.errors.push(`Failed to remove root-only orphan contribution "${cRecId}": removal returned false`);
        }
      } catch (remErr: any) {
        result.failedCount++;
        result.errors.push(
          `Failed to remove root-only orphan contribution "${cRecId}": ${remErr?.message || String(remErr)}`
        );
      }
    }
  }

  // Advance or wrap the unified root reconciliation cursor only when the root page query succeeded
  if (!rootReadFailed) {
    const nextCursor = computeNextRootReconcileCursor(rootCursorState, rootPage);
    if (
      nextCursor.phase !== rootCursorState.phase ||
      nextCursor.lastDocId !== rootCursorState.lastDocId
    ) {
      try {
        await compareAndSetRootReconcileCursor(sourceId, db, rootCursorState, nextCursor);
      } catch (cursorErr: any) {
        result.failedCount++;
        result.errors.push(
          `Failed to persist root reconciliation cursor for "${sourceId}": ${cursorErr?.message || String(cursorErr)}`
        );
      }
    }
  }

  return result;
}

// ============================================================================
// Query & Analytics Endpoints Implementation
// ============================================================================

/**
 * Retrieves the aggregated keyword database for a monitored folder.
 *
 * Answers:
 * - Which keywords occur most frequently across the folder?
 * - How many times was a particular keyword used?
 * - In how many different meetings was it used?
 * - Which recordings contain it and in what transcript context?
 */
export async function getMonitoredSourceKeywordAnalytics(
  sourceId: string,
  db: any,
  options: KeywordAnalyticsOptions = {}
): Promise<PaginatedKeywordAnalyticsResult> {
  const limit = Math.max(1, Math.min(100, options.limit || 50));
  const minOccurrences = Math.max(1, options.minOccurrences || 1);
  const sortBy = options.sortBy || 'occurrences';
  const sortDir = options.sortDir || 'desc';
  const searchQuery = (options.search || '').trim().toLowerCase();
  const targetRecordingId = (options.recordingId || '').trim();

  // 1. Load all contributions for the source
  let contributions = await loadMonitoredSourceContributions(sourceId, db);

  // If contributions are empty, attempt on-demand rebuild from completed discoveries
  if (contributions.length === 0) {
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    contributions = await loadMonitoredSourceContributions(sourceId, db);
  }

  // Filter contributions by recordingId if specified
  if (targetRecordingId) {
    contributions = contributions.filter((c) => c.recordingId === targetRecordingId);
  }

  // 2. Aggregate keywords across contributions (strictly deduplicated by canonical recordingId)
  const keywordMap = new Map<
    string,
    {
      displayKeyword: string;
      normalizedKeyword: string;
      category?: string;
      totalOccurrences: number;
      recordingsMap: Map<string, KeywordRecordingReference>;
    }
  >();

  for (const contrib of contributions) {
    if (contrib.status !== 'completed' || !Array.isArray(contrib.keywords)) continue;

    for (const kw of contrib.keywords) {
      if (!kw || typeof kw.keyword !== 'string' || kw.frequency <= 0) continue;

      const norm = kw.normalizedKeyword || normalizeKeywordText(kw.keyword);
      if (!norm) continue;

      let entry = keywordMap.get(norm);
      if (!entry) {
        entry = {
          displayKeyword: kw.keyword,
          normalizedKeyword: norm,
          category: kw.category,
          totalOccurrences: 0,
          recordingsMap: new Map(),
        };
        keywordMap.set(norm, entry);
      } else {
        // Preserve most informative display casing (e.g. uppercase acronyms or initial caps)
        if (
          kw.keyword !== kw.keyword.toLowerCase() &&
          entry.displayKeyword === entry.displayKeyword.toLowerCase()
        ) {
          entry.displayKeyword = kw.keyword;
        }
      }

      // Add to total folder occurrences
      entry.totalOccurrences += kw.frequency;

      // Add recording reference
      const recRef: KeywordRecordingReference = {
        recordingId: contrib.recordingId,
        fileName: contrib.fileName,
        occurrences: kw.frequency,
        speakerDistribution: kw.speakerDistribution || {},
        firstObservedAt: contrib.indexedAt,
        lastObservedAt: contrib.indexedAt,
        sampleContexts: Array.isArray(kw.occurrences)
          ? kw.occurrences.slice(0, 5).map((occ) => ({
              segmentIndex: occ.segmentIndex,
              speaker: occ.speaker,
              startTime: occ.startTime,
              endTime: occ.endTime,
              matchedText: occ.matchedText,
            }))
          : [],
      };

      entry.recordingsMap.set(contrib.recordingId, recRef);
    }
  }

  // 3. Convert to array and filter
  let items: AggregatedFolderKeyword[] = [];
  for (const entry of keywordMap.values()) {
    if (entry.totalOccurrences < minOccurrences) continue;

    if (
      searchQuery &&
      !entry.normalizedKeyword.includes(searchQuery) &&
      !entry.displayKeyword.toLowerCase().includes(searchQuery)
    ) {
      continue;
    }

    items.push({
      keyword: entry.displayKeyword,
      normalizedKeyword: entry.normalizedKeyword,
      totalOccurrences: entry.totalOccurrences,
      recordingCount: entry.recordingsMap.size,
      category: entry.category,
      recordings: Array.from(entry.recordingsMap.values()),
    });
  }

  // 4. Deterministic Ranking & Tie-breaking
  items.sort((a, b) => {
    if (sortBy === 'recordings') {
      if (b.recordingCount !== a.recordingCount) {
        return sortDir === 'asc'
          ? a.recordingCount - b.recordingCount
          : b.recordingCount - a.recordingCount;
      }
      if (b.totalOccurrences !== a.totalOccurrences) {
        return b.totalOccurrences - a.totalOccurrences;
      }
      return a.normalizedKeyword.localeCompare(b.normalizedKeyword);
    }

    if (sortBy === 'alphabetical') {
      const cmp = a.normalizedKeyword.localeCompare(b.normalizedKeyword);
      return sortDir === 'asc' ? cmp : -cmp;
    }

    // Default: 'occurrences'
    if (b.totalOccurrences !== a.totalOccurrences) {
      return sortDir === 'asc'
        ? a.totalOccurrences - b.totalOccurrences
        : b.totalOccurrences - a.totalOccurrences;
    }
    if (b.recordingCount !== a.recordingCount) {
      return b.recordingCount - a.recordingCount;
    }
    return a.normalizedKeyword.localeCompare(b.normalizedKeyword);
  });

  const total = items.length;

  // 5. Pagination & Secure Cursor Handling (Phase D)
  let startIndex = 0;
  if (options.cursor !== undefined && options.cursor !== null) {
    const rawCursor = String(options.cursor).trim();
    if (!rawCursor) {
      throw new FolderIntelligenceError('INVALID_CURSOR', 'Pagination cursor cannot be empty.');
    }

    const cursorResult = verifyAndParseKeywordAnalyticsCursor({
      rawCursor,
      expectedSourceId: sourceId,
      expectedSortBy: sortBy,
      expectedSortDir: sortDir,
      expectedSearch: searchQuery,
      expectedMinOccurrences: minOccurrences,
      expectedRecordingId: targetRecordingId,
    });

    if (!cursorResult.valid) {
      throw new FolderIntelligenceError('INVALID_CURSOR', cursorResult.error || 'Invalid cursor.');
    }
    startIndex = cursorResult.offset;
  }

  const pagedItems = items.slice(startIndex, startIndex + limit);
  const nextIndex = startIndex + limit;
  const hasMore = nextIndex < total;
  const nextCursor = hasMore
    ? createKeywordAnalyticsCursor({
        sourceId,
        sortBy,
        sortDir,
        search: searchQuery,
        minOccurrences,
        recordingId: targetRecordingId,
        offset: nextIndex,
      })
    : null;

  return {
    sourceId,
    keywords: pagedItems,
    pagination: {
      total,
      hasMore,
      nextCursor,
      limit,
    },
  };
}

/**
 * Retrieves the speaker database for a monitored folder.
 *
 * Guarantees:
 * - Every speaker entry is tied to its specific recording and diarization key.
 * - "Speaker 1" in Meeting A is NOT merged with "Speaker 1" in Meeting B.
 * - Preserves meeting-local display names and customization flags.
 */
export async function getMonitoredSourceSpeakerAnalytics(
  sourceId: string,
  db: any,
  options: SpeakerAnalyticsOptions = {}
): Promise<PaginatedSpeakerAnalyticsResult> {
  const limit = Math.max(1, Math.min(100, options.limit || 50));
  const searchQuery = (options.search || '').trim().toLowerCase();
  const targetRecordingId = (options.recordingId || '').trim();

  // 1. Load all contributions
  let contributions = await loadMonitoredSourceContributions(sourceId, db);
  if (contributions.length === 0) {
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    contributions = await loadMonitoredSourceContributions(sourceId, db);
  }

  if (targetRecordingId) {
    contributions = contributions.filter((c) => c.recordingId === targetRecordingId);
  }

  // 2. Collect meeting-specific speaker entries
  const items: AggregatedFolderSpeaker[] = [];

  for (const contrib of contributions) {
    if (contrib.status !== 'completed' || !Array.isArray(contrib.speakers)) continue;

    for (const spk of contrib.speakers) {
      if (!spk || typeof spk.diarizationKey !== 'string') continue;

      if (
        searchQuery &&
        !spk.displayName.toLowerCase().includes(searchQuery) &&
        !spk.diarizationKey.toLowerCase().includes(searchQuery)
      ) {
        continue;
      }

      items.push({
        speakerId: `${contrib.recordingId}:${spk.diarizationKey}`,
        recordingId: contrib.recordingId,
        fileName: contrib.fileName,
        diarizationKey: spk.diarizationKey,
        displayName: spk.displayName,
        isCustomName: spk.isCustomName,
        occurrenceCount: spk.occurrenceCount || 0,
        firstSpokeTime: spk.firstSpokeTime,
        lastSpokeTime: spk.lastSpokeTime,
        linkedIdentityId: spk.linkedIdentityId || null,
      });
    }
  }

  // 3. Sort deterministically: displayName asc, then recordingId asc, then diarizationKey asc
  items.sort((a, b) => {
    const nameCmp = a.displayName.localeCompare(b.displayName);
    if (nameCmp !== 0) return nameCmp;
    const recCmp = a.recordingId.localeCompare(b.recordingId);
    if (recCmp !== 0) return recCmp;
    return a.diarizationKey.localeCompare(b.diarizationKey);
  });

  const total = items.length;

  // 4. Pagination & Secure Cursor Handling (Phase D)
  let startIndex = 0;
  if (options.cursor !== undefined && options.cursor !== null) {
    const rawCursor = String(options.cursor).trim();
    if (!rawCursor) {
      throw new FolderIntelligenceError('INVALID_CURSOR', 'Pagination cursor cannot be empty.');
    }

    const cursorResult = verifyAndParseSpeakerAnalyticsCursor({
      rawCursor,
      expectedSourceId: sourceId,
      expectedSearch: searchQuery,
      expectedRecordingId: targetRecordingId,
    });

    if (!cursorResult.valid) {
      throw new FolderIntelligenceError('INVALID_CURSOR', cursorResult.error || 'Invalid cursor.');
    }
    startIndex = cursorResult.offset;
  }

  const pagedItems = items.slice(startIndex, startIndex + limit);
  const nextIndex = startIndex + limit;
  const hasMore = nextIndex < total;
  const nextCursor = hasMore
    ? createSpeakerAnalyticsCursor({
        sourceId,
        search: searchQuery,
        recordingId: targetRecordingId,
        offset: nextIndex,
      })
    : null;

  return {
    sourceId,
    speakers: pagedItems,
    pagination: {
      total,
      hasMore,
      nextCursor,
      limit,
    },
  };
}

/**
 * Computes comprehensive folder-wide analytics across all discoveries and contributions.
 *
 * Guarantees:
 * - Metrics reflect the ENTIRE monitored folder, not just a paged subset.
 * - Accurate file status counts (discovered, completed, pending, enqueued, processing, failed, deferred, superseded).
 * - Overall unique keyword count, total occurrences, top 20 keywords, and speaker roster summary.
 */
export async function getMonitoredSourceAnalytics(
  sourceId: string,
  db: any,
  options: SourceAnalyticsOptions = {}
): Promise<MonitoredSourceAnalytics> {
  const nowIso = new Date().toISOString();
  const topLimit = Math.max(1, Math.min(50, options.topKeywordLimit || 20));

  // 1. Load Monitored Source record
  let source: MonitoredSourceRecord | null = null;
  if (db.docs instanceof Map) {
    source = db.docs.get(`monitoredSources/${sourceId}`) || null;
  } else if (typeof db.collection === 'function') {
    const snap = await db.collection('monitoredSources').doc(sourceId).get();
    if (snap && snap.exists) {
      source = typeof snap.data === 'function' ? snap.data() : snap;
    }
  }

  const folderName = source?.displayName || 'Monitored Folder';
  const monitoringStatus = source?.status || 'active';
  const lastSuccessfulSyncAt = (source as any)?.lastSuccessfulSyncAt || source?.updatedAt || null;

  // 2. Query ALL discoveries for sourceId across all pages to build folder-wide status counts
  const discoveries: MonitoredSourceDiscoveryRecord[] = [];
  if (db.docs instanceof Map) {
    for (const [path, data] of db.docs.entries()) {
      if (path.startsWith('monitoredSourceDiscoveries/')) {
        const d = data as MonitoredSourceDiscoveryRecord;
        if (d && d.sourceId === sourceId) {
          discoveries.push(d);
        }
      }
    }
  } else if (typeof db.collection === 'function') {
    const dSnap = await db
      .collection('monitoredSourceDiscoveries')
      .where('sourceId', '==', sourceId)
      .get();
    if (dSnap && dSnap.docs) {
      for (const doc of dSnap.docs) {
        discoveries.push(typeof doc.data === 'function' ? doc.data() : doc);
      }
    }
  }

  let totalDiscoveredFiles = discoveries.length;
  let completedFiles = 0;
  let pendingFiles = 0;
  let enqueuedFiles = 0;
  let processingFiles = 0;
  let failedFiles = 0;
  let deferredFiles = 0;
  let supersededFiles = 0;

  for (const d of discoveries) {
    switch (d.status) {
      case 'completed':
        completedFiles++;
        break;
      case 'enqueued':
        enqueuedFiles++;
        break;
      case 'processing':
        processingFiles++;
        break;
      case 'failed':
        failedFiles++;
        break;
      case 'deferred':
        deferredFiles++;
        break;
      case 'superseded':
      case 'purged_recording':
        supersededFiles++;
        break;
      case 'discovered':
      case 'ready':
      default:
        pendingFiles++;
        break;
    }
  }

  // 3. Load contributions
  let contributions = await loadMonitoredSourceContributions(sourceId, db);
  if (contributions.length === 0 && completedFiles > 0) {
    await rebuildMonitoredSourceIntelligence(sourceId, db);
    contributions = await loadMonitoredSourceContributions(sourceId, db);
  }

  // 4. Aggregate keywords
  const keywordTotals = new Map<
    string,
    { keyword: string; normalizedKeyword: string; count: number; recCount: number }
  >();

  for (const contrib of contributions) {
    if (contrib.status !== 'completed' || !Array.isArray(contrib.keywords)) continue;
    for (const kw of contrib.keywords) {
      if (!kw || typeof kw.keyword !== 'string' || kw.frequency <= 0) continue;
      const norm = kw.normalizedKeyword || normalizeKeywordText(kw.keyword);
      if (!norm) continue;

      const existing = keywordTotals.get(norm);
      if (!existing) {
        keywordTotals.set(norm, {
          keyword: kw.keyword,
          normalizedKeyword: norm,
          count: kw.frequency,
          recCount: 1,
        });
      } else {
        existing.count += kw.frequency;
        existing.recCount++;
      }
    }
  }

  const allKeywords = Array.from(keywordTotals.values());
  allKeywords.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.normalizedKeyword.localeCompare(b.normalizedKeyword);
  });

  const totalUniqueKeywords = allKeywords.length;
  const totalKeywordOccurrences = allKeywords.reduce((sum, k) => sum + k.count, 0);
  const topKeywords = allKeywords.slice(0, topLimit).map((k) => ({
    keyword: k.keyword,
    normalizedKeyword: k.normalizedKeyword,
    totalOccurrences: k.count,
    recordingCount: k.recCount,
  }));

  // 5. Aggregate speaker roster summary
  const speakerRosterMap = new Map<
    string,
    {
      displayName: string;
      recordings: Array<{
        recordingId: string;
        fileName: string;
        diarizationKey: string;
        isCustomName: boolean;
      }>;
    }
  >();

  let totalSpeakerEntries = 0;

  for (const contrib of contributions) {
    if (contrib.status !== 'completed' || !Array.isArray(contrib.speakers)) continue;
    for (const spk of contrib.speakers) {
      if (!spk || typeof spk.diarizationKey !== 'string') continue;
      totalSpeakerEntries++;

      const key = spk.displayName;
      let rosterItem = speakerRosterMap.get(key);
      if (!rosterItem) {
        rosterItem = {
          displayName: spk.displayName,
          recordings: [],
        };
        speakerRosterMap.set(key, rosterItem);
      }

      rosterItem.recordings.push({
        recordingId: contrib.recordingId,
        fileName: contrib.fileName,
        diarizationKey: spk.diarizationKey,
        isCustomName: spk.isCustomName,
      });
    }
  }

  const speakerRosterSummary = Array.from(speakerRosterMap.values()).map((r) => ({
    displayName: r.displayName,
    recordingCount: new Set(r.recordings.map((rec) => rec.recordingId)).size,
    recordings: r.recordings,
  }));

  speakerRosterSummary.sort((a, b) => b.recordingCount - a.recordingCount);

  return {
    sourceId,
    folderName,
    monitoringStatus,
    lastSuccessfulSyncAt,
    totalDiscoveredFiles,
    completedFiles,
    pendingFiles,
    enqueuedFiles,
    processingFiles,
    failedFiles,
    deferredFiles,
    supersededFiles,
    totalUniqueIndexedRecordings: contributions.length,
    totalUniqueKeywords,
    totalKeywordOccurrences,
    topKeywords,
    speakerCount: totalSpeakerEntries,
    speakerRosterSummary,
    indexingFreshness: 'up_to_date',
    lastAnalyticsUpdate: nowIso,
  };
}
