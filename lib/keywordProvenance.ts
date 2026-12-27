import type { KeywordAnalysisStatus, MeetingKeywordIntelligence } from '../types';

/**
 * Validates that a string is a 64-character hexadecimal SHA-256 digest
 * (with optional `sha256:` prefix), case-insensitive.
 * Rejects synthetic non-hex identifiers, truncated digests, and arbitrary strings.
 * Browser- and Node-compatible (no Node or Firebase SDK imports).
 */
export function isValidSha256Hex(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw) return false;
  return /^(?:sha256:)?[a-f0-9]{64}$/i.test(raw);
}

/**
 * Normalizes a SHA-256 hex digest to trimmed lowercase (stripping optional `sha256:` prefix).
 */
export function normalizeSha256Hex(value: string): string {
  return value.trim().replace(/^sha256:/i, '').toLowerCase();
}

export interface KeywordProvenanceCheckInput {
  keywordIntelligence?: MeetingKeywordIntelligence | null;
  keywordAnalysisStatus?: KeywordAnalysisStatus | null;
  activeTranscriptVersion?: number | null;
  contentHash?: string | null;
}

/**
 * Validates whether `keywordIntelligence` is authoritative and safe to expose
 * for a recording:
 * - Always suppresses intelligence when `keywordAnalysisStatus` is `'pending'` or `'failed'`.
 * - For versioned recordings (`activeTranscriptVersion >= 1`), requires:
 *   1. `keywordAnalysisStatus === 'completed'`
 *   2. `keywordIntelligence.transcriptVersion === activeTranscriptVersion`
 *   3. Both `contentHash` and `keywordIntelligence.contentHash` are valid SHA-256 hashes and match.
 * - For legacy recordings (`activeTranscriptVersion` absent or `< 1`), allows reading
 *   existing `keywordIntelligence` as long as status is not `'pending'` or `'failed'`.
 */
export type KeywordProvenanceIssue =
  | 'missing_intelligence'
  | 'pending'
  | 'failed'
  | 'status_incomplete'
  | 'transcript_version_mismatch'
  | 'invalid_content_hash'
  | 'content_hash_mismatch';

/**
 * Returns a non-sensitive reason when keyword intelligence is not safe to expose.
 * Legacy recordings without an active transcript version retain their existing
 * compatibility behavior, but explicit pending/failed states still fail closed.
 */
export function getRecordingKeywordProvenanceIssue(
  input: KeywordProvenanceCheckInput
): KeywordProvenanceIssue | null {
  const {
    keywordIntelligence,
    keywordAnalysisStatus,
    activeTranscriptVersion,
    contentHash,
  } = input;

  if (!keywordIntelligence || typeof keywordIntelligence !== 'object') {
    return 'missing_intelligence';
  }
  if (keywordAnalysisStatus === 'pending') return 'pending';
  if (keywordAnalysisStatus === 'failed') return 'failed';

  const isVersioned =
    typeof activeTranscriptVersion === 'number' &&
    Number.isInteger(activeTranscriptVersion) &&
    activeTranscriptVersion >= 1;

  if (!isVersioned) return null;
  if (keywordAnalysisStatus !== 'completed') return 'status_incomplete';
  if (keywordIntelligence.transcriptVersion !== activeTranscriptVersion) {
    return 'transcript_version_mismatch';
  }
  if (!isValidSha256Hex(contentHash) || !isValidSha256Hex(keywordIntelligence.contentHash)) {
    return 'invalid_content_hash';
  }
  if (
    normalizeSha256Hex(keywordIntelligence.contentHash) !==
    normalizeSha256Hex(contentHash)
  ) {
    return 'content_hash_mismatch';
  }
  return null;
}

export function hasValidRecordingKeywordProvenance(
  input: KeywordProvenanceCheckInput
): boolean {
  return getRecordingKeywordProvenanceIssue(input) === null;
}

/**
 * Checks whether a `keywordIntelligence` payload matches an exact target
 * `(transcriptVersion, contentHash)` pair. Used by transactional completion and
 * repair guards to distinguish same-version completion from prior-version stale state.
 */
export function doesKeywordIntelligenceMatchVersionAndHash(
  keywordIntelligence: MeetingKeywordIntelligence | null | undefined,
  expectedVersion: number | null | undefined,
  expectedContentHash: string | null | undefined
): boolean {
  if (!keywordIntelligence || typeof keywordIntelligence !== 'object') {
    return false;
  }
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    return false;
  }
  if (keywordIntelligence.transcriptVersion !== expectedVersion) {
    return false;
  }
  if (!isValidSha256Hex(expectedContentHash) || !isValidSha256Hex(keywordIntelligence.contentHash)) {
    return false;
  }
  return (
    normalizeSha256Hex(keywordIntelligence.contentHash) ===
    normalizeSha256Hex(expectedContentHash)
  );
}
