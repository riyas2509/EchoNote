/**
 * EchoNote Audio Duplicate Detection Utility
 *
 * Implements account-scoped duplicate detection rules across upload and recording workflows.
 */

import { AudioToTextRecord, AuthStatus } from '../types.ts';

export type DuplicateMatchType = 'exact' | 'legacy_filename' | 'none';
export type DuplicateSourceContext = 'history' | 'queue_pending' | 'queue_processing' | 'batch_selection';

export interface DuplicateDetectionResult {
  isDuplicate: boolean;
  matchType: DuplicateMatchType;
  matchingRecord?: AudioToTextRecord;
  message?: string;
  sourceContext?: DuplicateSourceContext;
}

/**
 * Normalizes a filename for advisory comparisons.
 * Trims leading/trailing whitespace and lowercases string.
 */
export function normalizeAudioFileName(fileName: string): string {
  if (!fileName) return '';
  return fileName.trim().toLowerCase();
}

/**
 * Evaluates whether an incoming audio file or recording is a duplicate of an existing record.
 *
 * Rules:
 * 1. Self Exclusion: If candidate has an ID, an existing record with the exact same ID is ignored.
 * 2. Exact SHA-256 Match: If contentHash is non-empty and matches an existing record
 *    scoped to the same user -> Exact Duplicate (even if renamed).
 * 3. Hash Discrepancy: If contentHash differs from an existing record's hash, even with identical
 *    filename -> NOT a duplicate (different audio content).
 * 4. Legacy Advisory Match: If contentHash does not match any record, but normalized fileName matches
 *    an older record that has NO contentHash -> Legacy Advisory Match (cannot verify bytes).
 * 5. User Isolation: Records belonging to another userId are NEVER matched.
 * 6. Invalid/Empty Hashes: Empty or missing hashes never match other empty/missing hashes.
 *
 * @param candidate - The new candidate file properties { id, contentHash, fileName, fileSize }
 * @param existingRecords - Existing audio history records
 * @param currentUserId - The authenticated user UID (or 'guest' in guest mode)
 * @param authStatus - AuthStatus enum (LOGGED_IN, GUEST, etc.)
 * @param activeQueueRecords - Optional list of currently pending or processing queue items
 */
export function checkAudioDuplicate(
  candidate: { id?: string; contentHash?: string; fileName: string; fileSize?: number },
  existingRecords: AudioToTextRecord[],
  currentUserId?: string | null,
  authStatus?: AuthStatus,
  activeQueueRecords?: AudioToTextRecord[]
): DuplicateDetectionResult {
  const combinedRecords = [
    ...(existingRecords || []),
    ...(activeQueueRecords || [])
  ];

  if (combinedRecords.length === 0) {
    return { isDuplicate: false, matchType: 'none' };
  }

  const effectiveUserId = (authStatus === AuthStatus.GUEST || !currentUserId)
    ? 'guest'
    : currentUserId;

  // Filter records strictly scoped to the active account (or guest session)
  // Also filter out records moved to trash and exclude candidate itself
  const scopedRecords = combinedRecords.filter(record => {
    if (candidate.id && record.id === candidate.id) return false;
    if (record.deletedAt) return false;
    if (authStatus === AuthStatus.GUEST) {
      // In guest mode, matches only against guest-owned records
      return record.userId === 'guest' || !record.userId;
    }
    return record.userId === effectiveUserId;
  });

  const candidateHash = candidate.contentHash?.trim().toLowerCase();
  const normalizedCandidateName = normalizeAudioFileName(candidate.fileName);

  // Helper to determine source context of matched record
  const determineContext = (matched: AudioToTextRecord): DuplicateSourceContext => {
    if (activeQueueRecords && activeQueueRecords.some(q => q.id === matched.id)) {
      if (matched.status === 'processing') return 'queue_processing';
      return 'queue_pending';
    }
    return 'history';
  };

  // 1. Primary Rule: Check for exact content-hash match
  if (candidateHash && candidateHash.length === 64) {
    const exactMatch = scopedRecords.find(record => {
      const recordHash = record.contentHash?.trim().toLowerCase();
      return recordHash && recordHash === candidateHash;
    });

    if (exactMatch) {
      const sourceContext = determineContext(exactMatch);
      let contextDesc = 'in your History';
      if (sourceContext === 'queue_processing') contextDesc = 'currently being processed';
      else if (sourceContext === 'queue_pending') contextDesc = 'currently queued';

      return {
        isDuplicate: true,
        matchType: 'exact',
        matchingRecord: exactMatch,
        sourceContext,
        message: `This exact audio is ${contextDesc} as "${exactMatch.fileName}" (${exactMatch.date || 'earlier session'}).`
      };
    }
  }

  // 2. Secondary Rule: Legacy Filename Advisory
  // If the hash did NOT match, check if there is an existing record with identical filename
  // that LACKS a contentHash (legacy historical recording)
  if (normalizedCandidateName) {
    const legacyNameMatch = scopedRecords.find(record => {
      const hasRecordHash = Boolean(record.contentHash && record.contentHash.trim().length === 64);
      // Only trigger advisory if the existing record lacks a contentHash
      if (hasRecordHash) return false;
      return normalizeAudioFileName(record.fileName) === normalizedCandidateName;
    });

    if (legacyNameMatch) {
      return {
        isDuplicate: true,
        matchType: 'legacy_filename',
        matchingRecord: legacyNameMatch,
        sourceContext: 'history',
        message: `A recording named "${legacyNameMatch.fileName}" was saved on ${legacyNameMatch.date || 'a previous session'}. Because it lacks content hash metadata, EchoNote cannot confirm whether the audio bytes are identical.`
      };
    }
  }

  return { isDuplicate: false, matchType: 'none' };
}
