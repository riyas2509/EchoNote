import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  DurablePurgeCategoryProgressRecord,
  DurablePurgeCheckpointRecord,
  DurablePurgeExecutionLeaseRecord,
  DurablePurgeExecutionRecord,
  DurablePurgeManifestPage,
  DurablePurgeManifestRecord,
  PurgeCleanupOperationOutcome,
  PurgeCleanupVerificationOutcome,
  PurgeExecutionAuditEvent,
  PurgeExecutionAuditEventType,
  PurgeFailureClass,
  PurgeManifestEntry,
  PurgeManifestResourceCategory,
  RecordingPurgeGuardRecord,
} from '../types.js';
import { classifyCanonicalStoragePath } from './ingestionProcessorFactory.js';
import {
  isValidIsoTimestamp,
  isValidLegalHoldRecord,
  isValidLifecycleId,
  isValidPurgeGuardRecord,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from './recordingLifecycleService.js';
import {
  isValidPurgeExecutionId,
  isValidPurgeExecutionLeaseRecord,
  isValidPurgeExecutionRecord,
  isValidPurgeLeaseToken,
  PurgeExecutionError,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  RECORDING_PURGE_LEASES_COLLECTION,
  transitionDurablePurgeExecution,
  type PurgeExecutionLeaseCredentials,
} from './recordingPurgeExecutionService.js';
import {
  canonicalizeJson,
  computeManifestPageChecksum,
  computeReservationUnrelatedMetadataDigest,
  extractProjectActivityPreservedFields,
  formatManifestPageId,
  hashEntryKey,
  isValidPreservationEvidence,
  isValidPurgeManifestId,
  isValidPurgeManifestPage,
  isValidPurgeManifestRecord,
  isValidSha256Hex,
  MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT,
  normalizePreservedMeetingParticipants,
  normalizePreservedTimestampValue,
  readAllManifestPages,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  SUPPORTED_MANIFEST_CATEGORIES,
  verifyDurableManifestPagesAndChecksum,
} from './recordingPurgeManifestService.js';
import { isIndependentTtsRecord } from './recordingPurgeService.js';
import type { RetentionActorContext } from './retentionPolicyService.js';
import { stripUndefinedFields } from './transcriptStagingFirestoreAdapter.js';

export const RECORDING_PURGE_AUDIT_EVENTS_COLLECTION = 'recordingPurgeAuditEvents';
export const RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION = 'executions';
export const RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION = 'manifests';
export const RECORDING_PURGE_CHECKPOINTS_SUBCOLLECTION = 'checkpoints';
export const RECORDING_PURGE_ENTRY_CHECKPOINTS_SUBCOLLECTION = 'entryCheckpoints';
export const RECORDING_PURGE_FAILURE_HISTORY_SUBCOLLECTION = 'failureHistory';
export const RECORDING_PURGE_CATEGORY_PROGRESS_SUBCOLLECTION = 'categoryProgress';
export const MAX_TRANSACTIONAL_CATEGORY_VERIFY_READS = 450;

/**
 * Canonical dependency order for future cleanup execution and Part A dry-run planning.
 * Storage first, deepest leaf subcollections before parents, linked/derived before
 * preserved/redacted records, and root recording metadata strictly last.
 */
export const CANONICAL_CLEANUP_CATEGORY_ORDER: readonly PurgeManifestResourceCategory[] = [
  'audio_storage_objects',
  'transcript_version_chunks',
  'transcript_versions',
  'staged_attempt_chunks',
  'staged_attempts',
  'source_intelligence_contributions',
  'ingestion_job_attempts',
  'ingestion_jobs',
  'generated_reports',
  'content_dedup_index',
  'upload_sessions',
  'upload_idempotency_index',
  'transcription_reservations',
  'zoom_import_jobs',
  'tasks_and_mirrors',
  'meeting_sessions',
  'meeting_provenance_manifests',
  'monitored_source_import_attempts',
  'project_activities',
  'transcriptions',
  'comments',
  'decision_history',
  'monitored_source_discoveries',
  'recording_metadata',
] as const;

export type PurgeCleanupErrorCode =
  | 'TRANSACTION_UNAVAILABLE'
  | 'INVALID_RECORDING_ID'
  | 'INVALID_LIFECYCLE_ID'
  | 'INVALID_EXECUTION_ID'
  | 'INVALID_MANIFEST_ID'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_CATEGORY'
  | 'INVALID_CHECKPOINT'
  | 'INVALID_WORKER_ID'
  | 'INVALID_LEASE_TOKEN'
  | 'INVALID_FENCING_GENERATION'
  | 'PURGE_GUARD_NOT_FOUND'
  | 'MALFORMED_PURGE_GUARD'
  | 'EXECUTION_NOT_FOUND'
  | 'MALFORMED_PURGE_EXECUTION'
  | 'EXECUTION_NOT_PURGING'
  | 'GUARD_EXECUTION_STATE_MISMATCH'
  | 'GUARD_EXECUTION_GENERATION_MISMATCH'
  | 'EXECUTION_ID_MISMATCH'
  | 'STALE_EXECUTION_GENERATION'
  | 'LIFECYCLE_MISMATCH'
  | 'TENANT_MISMATCH'
  | 'LEGAL_HOLD_AUTHORITY_MISSING'
  | 'MALFORMED_LEGAL_HOLD_AUTHORITY'
  | 'LEGAL_HOLD_ACTIVE'
  | 'LEASE_NOT_FOUND'
  | 'MALFORMED_PURGE_LEASE'
  | 'LEASE_NOT_ACTIVE'
  | 'LEASE_EXPIRED'
  | 'LEASE_OWNER_MISMATCH'
  | 'STALE_FENCING_GENERATION'
  | 'INVALID_MANIFEST'
  | 'MANIFEST_NOT_SEALED'
  | 'PURGE_NOT_ELIGIBLE'
  | 'CATEGORY_VERIFICATION_INCOMPLETE'
  | 'STORAGE_VERIFICATION_FAILED'
  | 'PART_B_NOT_IMPLEMENTED';

export class PurgeCleanupError extends Error {
  public readonly code: PurgeCleanupErrorCode;

  constructor(code: PurgeCleanupErrorCode, message: string) {
    super(message);
    this.name = 'PurgeCleanupError';
    this.code = code;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveNowStrict(now?: Date | string | number): { nowMs: number; nowIso: string } {
  const date = now !== undefined ? new Date(now) : new Date();
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new PurgeCleanupError('INVALID_TIMESTAMP', 'Invalid timestamp supplied for purge cleanup.');
  }
  return { nowMs: ms, nowIso: date.toISOString() };
}

/**
 * Computes a one-way SHA-256 hash of a lease token so raw lease tokens
 * are never persisted in checkpoint or audit documents.
 */
export function hashPurgeLeaseToken(leaseToken: string): string {
  if (!isValidPurgeLeaseToken(leaseToken)) {
    throw new PurgeCleanupError('INVALID_LEASE_TOKEN', 'Valid leaseToken is required.');
  }
  return crypto.createHash('sha256').update(leaseToken.trim(), 'utf8').digest('hex');
}

export function formatPurgeCheckpointId(
  category: PurgeManifestResourceCategory,
  pageIndex: number,
  resourceIndex: number
): string {
  if (!SUPPORTED_MANIFEST_CATEGORIES.has(category)) {
    throw new PurgeCleanupError('INVALID_CATEGORY', `Unsupported category "${String(category)}".`);
  }
  if (!Number.isInteger(pageIndex) || pageIndex < 1) {
    throw new PurgeCleanupError('INVALID_CHECKPOINT', `Invalid pageIndex ${pageIndex}.`);
  }
  if (!Number.isInteger(resourceIndex) || resourceIndex < 0) {
    throw new PurgeCleanupError('INVALID_CHECKPOINT', `Invalid resourceIndex ${resourceIndex}.`);
  }
  return `${category}_p${String(pageIndex).padStart(6, '0')}_r${String(resourceIndex).padStart(4, '0')}`;
}

export function formatManifestScopeId(manifestId: string, executionGeneration: number): string {
  if (!isValidPurgeManifestId(manifestId)) {
    throw new PurgeCleanupError('INVALID_MANIFEST_ID', 'Valid manifestId is required.');
  }
  if (!Number.isInteger(executionGeneration) || executionGeneration < 1) {
    throw new PurgeCleanupError('INVALID_CHECKPOINT', 'Valid positive integer executionGeneration is required.');
  }
  return `${manifestId.trim()}_g${executionGeneration}`;
}

export function formatPurgeAuditEventId(params: {
  eventType: PurgeExecutionAuditEventType;
  recordingId: string;
  executionId: string;
  executionGeneration: number;
}): string {
  const prefix =
    params.eventType === 'PURGE_INTERRUPTED_LEGAL_HOLD' ? 'purge_hold' : 'purge_failed';
  return `${prefix}_${params.recordingId}_${params.executionId}_g${params.executionGeneration}`;
}

function getScopedProgressCollectionRefs(params: {
  db: any;
  execsColl: string;
  recordingId: string;
  executionId: string;
  manifestId: string;
  executionGeneration: number;
}) {
  const manifestScopeId = formatManifestScopeId(params.manifestId, params.executionGeneration);
  const scopeDoc = params.db
    .collection(params.execsColl)
    .doc(params.recordingId)
    .collection(RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION)
    .doc(params.executionId)
    .collection(RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION)
    .doc(manifestScopeId);

  return {
    checkpointsColl: scopeDoc.collection(RECORDING_PURGE_CHECKPOINTS_SUBCOLLECTION),
    entryCheckpointsColl: scopeDoc.collection(RECORDING_PURGE_ENTRY_CHECKPOINTS_SUBCOLLECTION),
    failureHistoryColl: scopeDoc.collection(RECORDING_PURGE_FAILURE_HISTORY_SUBCOLLECTION),
    categoryProgressColl: scopeDoc.collection(RECORDING_PURGE_CATEGORY_PROGRESS_SUBCOLLECTION),
  };
}

/**
 * Enforces valid combinations of intendedAction, operationOutcome, and verificationOutcome.
 * `planned` or `failed` operations can NEVER have `verificationOutcome === 'verified'`.
 */
export function isValidOutcomeCombination(
  intendedAction: 'delete' | 'redact_and_detach' | 'preserve',
  operationOutcome: PurgeCleanupOperationOutcome,
  verificationOutcome: PurgeCleanupVerificationOutcome
): boolean {
  if (operationOutcome === 'planned') {
    return verificationOutcome === 'unverified';
  }
  if (operationOutcome === 'failed') {
    return verificationOutcome === 'failed' || verificationOutcome === 'unverified';
  }
  if (verificationOutcome === 'verified') {
    if (intendedAction === 'delete') {
      return operationOutcome === 'deleted' || operationOutcome === 'already_absent';
    }
    if (intendedAction === 'redact_and_detach') {
      return operationOutcome === 'redacted_and_detached';
    }
    if (intendedAction === 'preserve') {
      return operationOutcome === 'preserved';
    }
    return false;
  }
  // If operation succeeded in part, verificationOutcome can be 'failed' or 'unverified' (e.g. post-op verify failed)
  if (intendedAction === 'delete') {
    return operationOutcome === 'deleted' || operationOutcome === 'already_absent';
  }
  if (intendedAction === 'redact_and_detach') {
    return operationOutcome === 'redacted_and_detached';
  }
  if (intendedAction === 'preserve') {
    return operationOutcome === 'preserved';
  }
  return false;
}

export function isValidPurgeCheckpointRecord(
  record: unknown,
  expected?: {
    recordingId?: string;
    lifecycleId?: string;
    executionId?: string;
    executionGeneration?: number;
    manifestId?: string;
    manifestChecksum?: string;
  }
): record is DurablePurgeCheckpointRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const r = record as Record<string, unknown>;
  if (!isNonEmptyString(r.checkpointId)) return false;
  if (!isNonEmptyString(r.recordingId)) return false;
  if (expected?.recordingId && r.recordingId !== expected.recordingId) return false;
  if (!isValidLifecycleId(r.lifecycleId)) return false;
  if (expected?.lifecycleId && r.lifecycleId !== expected.lifecycleId) return false;
  if (!isValidPurgeExecutionId(r.executionId)) return false;
  if (expected?.executionId && r.executionId !== expected.executionId) return false;
  if (
    typeof r.executionGeneration !== 'number' ||
    !Number.isInteger(r.executionGeneration) ||
    r.executionGeneration < 1
  ) {
    return false;
  }
  if (expected?.executionGeneration !== undefined && r.executionGeneration !== expected.executionGeneration) {
    return false;
  }
  if (!isValidPurgeManifestId(r.manifestId)) return false;
  if (expected?.manifestId && r.manifestId !== expected.manifestId) return false;
  if (!isValidSha256Hex(r.manifestChecksum)) return false;
  if (expected?.manifestChecksum && r.manifestChecksum !== expected.manifestChecksum) return false;
  if (!isNonEmptyString(r.workerId)) return false;
  if (!isValidSha256Hex(r.leaseTokenHash)) return false;
  if (
    typeof r.fencingGeneration !== 'number' ||
    !Number.isInteger(r.fencingGeneration) ||
    r.fencingGeneration < 1
  ) {
    return false;
  }
  if (
    typeof r.category !== 'string' ||
    !SUPPORTED_MANIFEST_CATEGORIES.has(r.category as PurgeManifestResourceCategory)
  ) {
    return false;
  }
  if (typeof r.pageIndex !== 'number' || !Number.isInteger(r.pageIndex) || r.pageIndex < 1) {
    return false;
  }
  if (typeof r.resourceIndex !== 'number' || !Number.isInteger(r.resourceIndex) || r.resourceIndex < 0) {
    return false;
  }
  if (
    r.checkpointId !==
    formatPurgeCheckpointId(r.category as PurgeManifestResourceCategory, r.pageIndex, r.resourceIndex)
  ) {
    return false;
  }
  if (!isNonEmptyString(r.entryKey)) return false;
  if (
    r.intendedAction !== 'delete' &&
    r.intendedAction !== 'redact_and_detach' &&
    r.intendedAction !== 'preserve'
  ) {
    return false;
  }
  if (
    r.operationOutcome !== 'deleted' &&
    r.operationOutcome !== 'redacted_and_detached' &&
    r.operationOutcome !== 'preserved' &&
    r.operationOutcome !== 'already_absent' &&
    r.operationOutcome !== 'planned' &&
    r.operationOutcome !== 'failed'
  ) {
    return false;
  }
  if (
    r.verificationOutcome !== 'verified' &&
    r.verificationOutcome !== 'unverified' &&
    r.verificationOutcome !== 'failed'
  ) {
    return false;
  }
  if (r.hasActiveFailure !== undefined && typeof r.hasActiveFailure !== 'boolean') {
    return false;
  }
  if (!isValidIsoTimestamp(r.timestamp)) return false;
  return true;
}

function validateContextInTransaction(params: {
  cleanRecordingId: string;
  expectedLifecycleId: string;
  expectedExecutionId: string;
  expectedExecutionGeneration: number;
  manifestId: string;
  manifestChecksum: string;
  leaseCredentials: PurgeExecutionLeaseCredentials;
  nowMs: number;
  recSnap: any;
  guardSnap: any;
  execSnap: any;
  leaseSnap: any;
  holdSnap: any;
  manifestSnap: any;
}): {
  recData: Partial<AudioToTextRecord> | null;
  guardData: RecordingPurgeGuardRecord;
  execData: DurablePurgeExecutionRecord;
  leaseData: DurablePurgeExecutionLeaseRecord;
  manifestData: DurablePurgeManifestRecord;
  leaseTokenHash: string;
} {
  const {
    cleanRecordingId,
    expectedLifecycleId,
    expectedExecutionId,
    expectedExecutionGeneration,
    manifestId,
    manifestChecksum,
    leaseCredentials,
    nowMs,
    recSnap,
    guardSnap,
    execSnap,
    leaseSnap,
    holdSnap,
    manifestSnap,
  } = params;

  if (!guardSnap || !guardSnap.exists) {
    throw new PurgeCleanupError('PURGE_GUARD_NOT_FOUND', `Purge guard for "${cleanRecordingId}" not found.`);
  }
  const guardData = typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
  if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
    throw new PurgeCleanupError('MALFORMED_PURGE_GUARD', `Purge guard for "${cleanRecordingId}" is malformed.`);
  }

  if (!execSnap || !execSnap.exists) {
    throw new PurgeCleanupError('EXECUTION_NOT_FOUND', `Purge execution for "${cleanRecordingId}" not found.`);
  }
  const execData = typeof execSnap.data === 'function' ? execSnap.data() : execSnap.data;
  if (!isValidPurgeExecutionRecord(execData, cleanRecordingId)) {
    throw new PurgeCleanupError('MALFORMED_PURGE_EXECUTION', `Purge execution for "${cleanRecordingId}" is malformed.`);
  }

  if (execData.executionId !== expectedExecutionId) {
    throw new PurgeCleanupError(
      'EXECUTION_ID_MISMATCH',
      `Execution ID "${expectedExecutionId}" does not match authoritative "${execData.executionId}".`
    );
  }
  if (execData.lifecycleId !== expectedLifecycleId || guardData.lifecycleId !== expectedLifecycleId) {
    throw new PurgeCleanupError(
      'LIFECYCLE_MISMATCH',
      `Lifecycle mismatch for "${cleanRecordingId}".`
    );
  }
  if (execData.generation !== expectedExecutionGeneration) {
    throw new PurgeCleanupError(
      'STALE_EXECUTION_GENERATION',
      `Stale execution generation ${expectedExecutionGeneration}; current is ${execData.generation}.`
    );
  }
  if (execData.state !== 'purging') {
    throw new PurgeCleanupError(
      'EXECUTION_NOT_PURGING',
      `Execution "${execData.executionId}" is in state "${execData.state}", not "purging".`
    );
  }
  if (guardData.status !== 'purging') {
    throw new PurgeCleanupError(
      'GUARD_EXECUTION_STATE_MISMATCH',
      `Guard status "${guardData.status}" disagrees with execution state "${execData.state}".`
    );
  }
  if (guardData.generation !== execData.generation) {
    throw new PurgeCleanupError(
      'GUARD_EXECUTION_GENERATION_MISMATCH',
      `Guard generation ${guardData.generation} disagrees with execution generation ${execData.generation}.`
    );
  }

  // Validate lease & fencing
  if (!leaseSnap || !leaseSnap.exists) {
    throw new PurgeCleanupError('LEASE_NOT_FOUND', `Purge lease for "${cleanRecordingId}" not found.`);
  }
  const leaseData = typeof leaseSnap.data === 'function' ? leaseSnap.data() : leaseSnap.data;
  if (!isValidPurgeExecutionLeaseRecord(leaseData, cleanRecordingId)) {
    throw new PurgeCleanupError('MALFORMED_PURGE_LEASE', `Purge lease for "${cleanRecordingId}" is malformed.`);
  }
  if (leaseData.executionId !== execData.executionId) {
    throw new PurgeCleanupError('EXECUTION_ID_MISMATCH', 'Lease executionId disagrees with execution.');
  }
  if (leaseData.lifecycleId !== execData.lifecycleId) {
    throw new PurgeCleanupError('LIFECYCLE_MISMATCH', 'Lease lifecycleId disagrees with execution.');
  }
  if (leaseData.status !== 'active') {
    throw new PurgeCleanupError('LEASE_NOT_ACTIVE', `Lease is not active (status="${leaseData.status}").`);
  }
  if (leaseData.leaseOwnerId !== leaseCredentials.workerId.trim()) {
    throw new PurgeCleanupError(
      'LEASE_OWNER_MISMATCH',
      `Lease owner "${leaseData.leaseOwnerId}" does not match worker "${leaseCredentials.workerId}".`
    );
  }
  if (leaseData.leaseToken !== leaseCredentials.leaseToken.trim()) {
    throw new PurgeCleanupError('INVALID_LEASE_TOKEN', 'Stale or invalid leaseToken.');
  }
  if (leaseData.fencingGeneration !== leaseCredentials.fencingGeneration) {
    throw new PurgeCleanupError(
      'STALE_FENCING_GENERATION',
      `Stale fencing generation ${leaseCredentials.fencingGeneration}; current is ${leaseData.fencingGeneration}.`
    );
  }
  if (Date.parse(leaseData.expiresAt) <= nowMs) {
    throw new PurgeCleanupError('LEASE_EXPIRED', `Lease expired at ${leaseData.expiresAt}.`);
  }

  // Validate authoritative legal hold
  const recData =
    recSnap && recSnap.exists
      ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
      : null;

  if (!holdSnap || !holdSnap.exists) {
    throw new PurgeCleanupError(
      'LEGAL_HOLD_AUTHORITY_MISSING',
      `Authoritative legal-hold record for "${cleanRecordingId}" is missing.`
    );
  }
  const holdData = typeof holdSnap.data === 'function' ? holdSnap.data() : holdSnap.data;
  if (!isValidLegalHoldRecord(holdData, cleanRecordingId)) {
    throw new PurgeCleanupError(
      'MALFORMED_LEGAL_HOLD_AUTHORITY',
      `Authoritative legal-hold record for "${cleanRecordingId}" is malformed.`
    );
  }
  if (holdData.lifecycleId !== execData.lifecycleId) {
    throw new PurgeCleanupError('LIFECYCLE_MISMATCH', 'Legal-hold lifecycleId disagrees with execution.');
  }
  if (holdData.held === true || recData?.legalHold === true) {
    throw new PurgeCleanupError(
      'LEGAL_HOLD_ACTIVE',
      `Active legal hold blocks cleanup progress for "${cleanRecordingId}".`
    );
  }

  // Validate sealed, purge-eligible manifest
  if (!manifestSnap || !manifestSnap.exists) {
    throw new PurgeCleanupError('INVALID_MANIFEST', `Manifest "${manifestId}" not found.`);
  }
  const manifestData = typeof manifestSnap.data === 'function' ? manifestSnap.data() : manifestSnap.data;
  if (!isValidPurgeManifestRecord(manifestData, cleanRecordingId)) {
    throw new PurgeCleanupError('INVALID_MANIFEST', `Manifest "${manifestId}" is malformed.`);
  }
  if (manifestData.status !== 'sealed' || manifestData.inventoryComplete !== true) {
    throw new PurgeCleanupError('MANIFEST_NOT_SEALED', `Manifest "${manifestId}" is not sealed.`);
  }
  if (manifestData.lifecycleId !== execData.lifecycleId || manifestData.executionId !== execData.executionId) {
    throw new PurgeCleanupError('INVALID_MANIFEST', `Manifest "${manifestId}" identity disagrees with execution.`);
  }
  if (manifestData.checksum !== manifestChecksum) {
    throw new PurgeCleanupError('INVALID_MANIFEST', `Manifest "${manifestId}" checksum disagrees.`);
  }
  if (manifestData.pageCount > MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT) {
    throw new PurgeCleanupError(
      'INVALID_MANIFEST',
      `Manifest "${manifestId}" exceeds MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT (${MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT}).`
    );
  }
  if (
    manifestData.purgeEligible !== true ||
    (Array.isArray(manifestData.unresolvedCategories) && manifestData.unresolvedCategories.length > 0)
  ) {
    throw new PurgeCleanupError(
      'PURGE_NOT_ELIGIBLE',
      `Manifest "${manifestId}" is not eligible for purge due to unresolved categories.`
    );
  }

  return {
    recData,
    guardData,
    execData,
    leaseData,
    manifestData,
    leaseTokenHash: hashPurgeLeaseToken(leaseCredentials.leaseToken),
  };
}

// ============================================================================
// 1. Durable Checkpoint & Category Progress Persistence (Part A)
// ============================================================================

export interface RecordPurgeCleanupCheckpointParams {
  db: any;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  manifestChecksum: string;
  lease: PurgeExecutionLeaseCredentials;
  category: PurgeManifestResourceCategory;
  pageIndex: number;
  resourceIndex: number;
  entryKey: string;
  intendedAction: 'delete' | 'redact_and_detach' | 'preserve';
  operationOutcome: PurgeCleanupOperationOutcome;
  verificationOutcome: PurgeCleanupVerificationOutcome;
  errorCode?: string | null;
  errorMessage?: string | null;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  purgeLeasesCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

export interface RecordPurgeCleanupCheckpointResult {
  recorded: boolean;
  idempotent: boolean;
  checkpoint: DurablePurgeCheckpointRecord;
  categoryProgress: DurablePurgeCategoryProgressRecord;
}

/**
 * Transactionally records a durable, collision-proof cleanup checkpoint scoped to
 * `executionId`, `manifestId`, and `executionGeneration`.
 *
 * Guarantees:
 * - All Firestore reads occur before any writes.
 * - Never persists raw lease tokens (stores SHA-256 `leaseTokenHash`).
 * - Rejects stale workers, reclaimed leases, expired leases, legal holds, and unsealed/ineligible manifests.
 * - Progress (`verifiedCount`, `lastCompletedPageIndex`) never advances when verification fails or is unverified.
 */
export async function recordPurgeCleanupCheckpoint(
  params: RecordPurgeCleanupCheckpointParams
): Promise<RecordPurgeCleanupCheckpointResult> {
  const { db } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeCleanupError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }

  const cleanRecordingId = isNonEmptyString(params.recordingId) ? params.recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeCleanupError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }
  if (!isValidLifecycleId(params.lifecycleId)) {
    throw new PurgeCleanupError('INVALID_LIFECYCLE_ID', 'Valid lifecycleId is required.');
  }
  if (!isValidPurgeExecutionId(params.executionId)) {
    throw new PurgeCleanupError('INVALID_EXECUTION_ID', 'Valid executionId is required.');
  }
  if (!Number.isInteger(params.executionGeneration) || params.executionGeneration < 1) {
    throw new PurgeCleanupError('INVALID_CHECKPOINT', 'Valid positive integer executionGeneration is required.');
  }
  if (!isValidPurgeManifestId(params.manifestId)) {
    throw new PurgeCleanupError('INVALID_MANIFEST_ID', 'Valid manifestId is required.');
  }
  if (!isValidSha256Hex(params.manifestChecksum)) {
    throw new PurgeCleanupError('INVALID_MANIFEST', 'Valid manifestChecksum is required.');
  }
  if (!isNonEmptyString(params.lease?.workerId)) {
    throw new PurgeCleanupError('INVALID_WORKER_ID', 'Valid workerId is required.');
  }
  if (!isValidPurgeLeaseToken(params.lease?.leaseToken)) {
    throw new PurgeCleanupError('INVALID_LEASE_TOKEN', 'Valid leaseToken is required.');
  }
  if (!Number.isInteger(params.lease?.fencingGeneration) || params.lease.fencingGeneration < 1) {
    throw new PurgeCleanupError('INVALID_FENCING_GENERATION', 'Valid fencingGeneration is required.');
  }
  if (!isNonEmptyString(params.entryKey)) {
    throw new PurgeCleanupError('INVALID_CHECKPOINT', 'Valid entryKey is required.');
  }

  if (
    !isValidOutcomeCombination(
      params.intendedAction,
      params.operationOutcome,
      params.verificationOutcome
    )
  ) {
    throw new PurgeCleanupError(
      'INVALID_CHECKPOINT',
      `Invalid outcome combination: intendedAction="${params.intendedAction}", operationOutcome="${params.operationOutcome}", verificationOutcome="${params.verificationOutcome}".`
    );
  }

  const checkpointId = formatPurgeCheckpointId(
    params.category,
    params.pageIndex,
    params.resourceIndex
  );
  const { nowMs, nowIso } = resolveNowStrict(params.now);

  const recColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const execsColl = params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION;
  const leasesColl = params.purgeLeasesCollectionName || RECORDING_PURGE_LEASES_COLLECTION;
  const holdsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;
  const manifestsColl = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;

  const recRef = db.collection(recColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const execRef = db.collection(execsColl).doc(cleanRecordingId);
  const leaseRef = db.collection(leasesColl).doc(cleanRecordingId);
  const holdRef = db.collection(holdsColl).doc(cleanRecordingId);
  const manifestRef = db.collection(manifestsColl).doc(params.manifestId.trim());
  const manifestPageRef = manifestRef
    .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION)
    .doc(formatManifestPageId(params.pageIndex));

  const {
    checkpointsColl,
    entryCheckpointsColl,
    failureHistoryColl,
    categoryProgressColl,
  } = getScopedProgressCollectionRefs({
    db,
    execsColl,
    recordingId: cleanRecordingId,
    executionId: params.executionId.trim(),
    manifestId: params.manifestId.trim(),
    executionGeneration: params.executionGeneration,
  });
  const checkpointRef = checkpointsColl.doc(checkpointId);
  const entryCheckpointRef = entryCheckpointsColl.doc(hashEntryKey(params.entryKey));
  const catProgressRef = categoryProgressColl.doc(params.category);

  return db.runTransaction(async (tx: any) => {
    const [
      recSnap,
      guardSnap,
      execSnap,
      leaseSnap,
      holdSnap,
      manifestSnap,
      manifestPageSnap,
      checkpointSnap,
      entryCheckpointSnap,
      catProgressSnap,
    ] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(execRef),
      tx.get(leaseRef),
      tx.get(holdRef),
      tx.get(manifestRef),
      tx.get(manifestPageRef),
      tx.get(checkpointRef),
      tx.get(entryCheckpointRef),
      tx.get(catProgressRef),
    ]);

    const ctx = validateContextInTransaction({
      cleanRecordingId,
      expectedLifecycleId: params.lifecycleId.trim(),
      expectedExecutionId: params.executionId.trim(),
      expectedExecutionGeneration: params.executionGeneration,
      manifestId: params.manifestId.trim(),
      manifestChecksum: params.manifestChecksum,
      leaseCredentials: params.lease,
      nowMs,
      recSnap,
      guardSnap,
      execSnap,
      leaseSnap,
      holdSnap,
      manifestSnap,
    });

    // Authoritative manifest-entry binding validation
    if (!manifestPageSnap || !manifestPageSnap.exists) {
      throw new PurgeCleanupError(
        'INVALID_CHECKPOINT',
        `Manifest page "${formatManifestPageId(params.pageIndex)}" does not exist in manifest "${ctx.manifestData.manifestId}".`
      );
    }
    const pageData =
      typeof manifestPageSnap.data === 'function' ? manifestPageSnap.data() : manifestPageSnap.data;
    if (!isValidPurgeManifestPage(pageData, ctx.manifestData.manifestId)) {
      throw new PurgeCleanupError(
        'INVALID_MANIFEST',
        `Manifest page "${formatManifestPageId(params.pageIndex)}" is malformed.`
      );
    }
    if (
      pageData.recordingId !== cleanRecordingId ||
      pageData.lifecycleId !== ctx.execData.lifecycleId ||
      pageData.category !== params.category ||
      pageData.pageIndex !== params.pageIndex
    ) {
      throw new PurgeCleanupError(
        'INVALID_CHECKPOINT',
        `Manifest page "${pageData.pageId}" category/identity does not match checkpoint category "${params.category}".`
      );
    }
    if (params.resourceIndex < 0 || params.resourceIndex >= pageData.entries.length) {
      throw new PurgeCleanupError(
        'INVALID_CHECKPOINT',
        `resourceIndex ${params.resourceIndex} is out of range for page "${pageData.pageId}" (entryCount=${pageData.entries.length}).`
      );
    }
    const authoritativeEntry = pageData.entries[params.resourceIndex];
    if (
      !authoritativeEntry ||
      authoritativeEntry.entryKey !== params.entryKey ||
      authoritativeEntry.action !== params.intendedAction ||
      authoritativeEntry.category !== params.category
    ) {
      throw new PurgeCleanupError(
        'INVALID_CHECKPOINT',
        `Checkpoint does not match authoritative manifest entry at (${params.pageIndex}, ${params.resourceIndex}): expected entryKey="${authoritativeEntry?.entryKey}", action="${authoritativeEntry?.action}".`
      );
    }

    // Reject duplicate entryKey across different positions
    if (entryCheckpointSnap && entryCheckpointSnap.exists) {
      const lockData =
        typeof entryCheckpointSnap.data === 'function'
          ? entryCheckpointSnap.data()
          : entryCheckpointSnap.data;
      if (lockData?.checkpointId !== checkpointId) {
        throw new PurgeCleanupError(
          'INVALID_CHECKPOINT',
          `entryKey "${params.entryKey}" is already bound to checkpoint "${lockData?.checkpointId}", not "${checkpointId}".`
        );
      }
    }

    const expectedResourceCount = ctx.manifestData.categoryCounts[params.category] ?? 0;
    const expectedPageCount = ctx.manifestData.categoryStates[params.category]?.pageCount ?? 0;

    const existingProgress: DurablePurgeCategoryProgressRecord =
      catProgressSnap && catProgressSnap.exists
        ? ((typeof catProgressSnap.data === 'function'
            ? catProgressSnap.data()
            : catProgressSnap.data) as DurablePurgeCategoryProgressRecord)
        : {
            recordingId: cleanRecordingId,
            lifecycleId: ctx.execData.lifecycleId,
            executionId: ctx.execData.executionId,
            executionGeneration: ctx.execData.generation,
            manifestId: ctx.manifestData.manifestId,
            manifestChecksum: ctx.manifestData.checksum!,
            category: params.category,
            expectedResourceCount,
            expectedPageCount,
            lastCompletedPageIndex: 0,
            verifiedCount: 0,
            failedCount: 0,
            historicalFailureCount: 0,
            completed: false,
            updatedAt: nowIso,
          };

    let existingCp: DurablePurgeCheckpointRecord | null = null;
    if (checkpointSnap && checkpointSnap.exists) {
      const rawCp =
        typeof checkpointSnap.data === 'function' ? checkpointSnap.data() : checkpointSnap.data;
      if (
        isValidPurgeCheckpointRecord(rawCp, {
          recordingId: cleanRecordingId,
          lifecycleId: ctx.execData.lifecycleId,
          executionId: ctx.execData.executionId,
          executionGeneration: ctx.execData.generation,
          manifestId: ctx.manifestData.manifestId,
          manifestChecksum: ctx.manifestData.checksum!,
        })
      ) {
        existingCp = rawCp;
        if (rawCp.entryKey === params.entryKey && rawCp.verificationOutcome === 'verified') {
          return {
            recorded: false,
            idempotent: true,
            checkpoint: rawCp,
            categoryProgress: existingProgress,
          };
        }
      }
    }

    // Retryable failure accounting independent of the latest outcome:
    // - `hasActiveFailure` tracks whether this checkpoint currently contributes an active failure.
    // - `failed -> unverified -> verified` preserves `hasActiveFailure: true` until `verified`, then clears it once.
    // - `failed -> failed -> verified` increments active failedCount only on the first failure, records every
    //   failure in immutable `failureHistory`, and clears exactly one active failure on `verified`.
    const hadActiveFailure = existingCp
      ? existingCp.hasActiveFailure === true || existingCp.verificationOutcome === 'failed'
      : false;
    const isNowVerified = params.verificationOutcome === 'verified';
    const isNowFailed = params.verificationOutcome === 'failed';
    const nextHasActiveFailure = isNowVerified ? false : isNowFailed ? true : hadActiveFailure;

    const nextCheckpoint: DurablePurgeCheckpointRecord = stripUndefinedFields({
      checkpointId,
      recordingId: cleanRecordingId,
      lifecycleId: ctx.execData.lifecycleId,
      executionId: ctx.execData.executionId,
      executionGeneration: ctx.execData.generation,
      manifestId: ctx.manifestData.manifestId,
      manifestChecksum: ctx.manifestData.checksum!,
      workerId: params.lease.workerId.trim(),
      leaseTokenHash: ctx.leaseTokenHash,
      fencingGeneration: params.lease.fencingGeneration,
      category: params.category,
      pageIndex: params.pageIndex,
      resourceIndex: params.resourceIndex,
      entryKey: params.entryKey,
      intendedAction: params.intendedAction,
      operationOutcome: params.operationOutcome,
      verificationOutcome: params.verificationOutcome,
      hasActiveFailure: nextHasActiveFailure,
      ...(params.errorCode ? { errorCode: params.errorCode } : {}),
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
      timestamp: nowIso,
    });

    if (!isValidPurgeCheckpointRecord(nextCheckpoint)) {
      throw new PurgeCleanupError('INVALID_CHECKPOINT', 'Constructed checkpoint failed validation.');
    }

    let nextVerifiedCount = existingProgress.verifiedCount;
    let nextFailedCount = existingProgress.failedCount;
    let nextHistoricalFailureCount = existingProgress.historicalFailureCount ?? 0;

    if (isNowVerified) {
      nextVerifiedCount += 1;
      if (hadActiveFailure && nextFailedCount > 0) {
        nextFailedCount -= 1;
      }
    } else if (isNowFailed) {
      if (!hadActiveFailure) {
        nextFailedCount += 1;
      }
      nextHistoricalFailureCount += 1;
      const failureHistoryId = `${checkpointId}_f${nextHistoricalFailureCount}`;
      const failureHistoryRef = failureHistoryColl.doc(failureHistoryId);
      tx.set(failureHistoryRef, {
        failureHistoryId,
        checkpointId,
        recordingId: cleanRecordingId,
        lifecycleId: ctx.execData.lifecycleId,
        executionId: ctx.execData.executionId,
        executionGeneration: ctx.execData.generation,
        manifestId: ctx.manifestData.manifestId,
        manifestChecksum: ctx.manifestData.checksum!,
        workerId: params.lease.workerId.trim(),
        fencingGeneration: params.lease.fencingGeneration,
        category: params.category,
        pageIndex: params.pageIndex,
        resourceIndex: params.resourceIndex,
        entryKey: params.entryKey,
        operationOutcome: params.operationOutcome,
        verificationOutcome: params.verificationOutcome,
        errorCode: params.errorCode ?? null,
        errorMessage: params.errorMessage ?? null,
        timestamp: nowIso,
      });
    }

    const nextProgress: DurablePurgeCategoryProgressRecord = {
      ...existingProgress,
      verifiedCount: nextVerifiedCount,
      failedCount: nextFailedCount,
      historicalFailureCount: nextHistoricalFailureCount,
      lastCompletedPageIndex: isNowVerified
        ? Math.max(existingProgress.lastCompletedPageIndex, params.pageIndex)
        : existingProgress.lastCompletedPageIndex,
      completed: false,
      updatedAt: nowIso,
    };

    tx.set(checkpointRef, nextCheckpoint);
    tx.set(entryCheckpointRef, {
      entryKey: params.entryKey,
      checkpointId,
      pageIndex: params.pageIndex,
      resourceIndex: params.resourceIndex,
      category: params.category,
      updatedAt: nowIso,
    });
    tx.set(catProgressRef, nextProgress);

    return {
      recorded: true,
      idempotent: false,
      checkpoint: nextCheckpoint,
      categoryProgress: nextProgress,
    };
  });
}

export interface FinalizePurgeCategoryProgressParams {
  db: any;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  manifestChecksum: string;
  lease: PurgeExecutionLeaseCredentials;
  category: PurgeManifestResourceCategory;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  purgeLeasesCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

/**
 * Marks a category complete only after every expected manifest resource has been verified
 * with zero failures.
 */
export async function finalizePurgeCategoryProgress(
  params: FinalizePurgeCategoryProgressParams
): Promise<DurablePurgeCategoryProgressRecord> {
  const { db } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeCleanupError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }
  if (!SUPPORTED_MANIFEST_CATEGORIES.has(params.category)) {
    throw new PurgeCleanupError('INVALID_CATEGORY', `Unsupported category "${String(params.category)}".`);
  }

  const cleanRecordingId = params.recordingId.trim();
  const { nowMs, nowIso } = resolveNowStrict(params.now);

  const recColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const execsColl = params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION;
  const leasesColl = params.purgeLeasesCollectionName || RECORDING_PURGE_LEASES_COLLECTION;
  const holdsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;
  const manifestsColl = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;

  const { checkpointsColl, categoryProgressColl } = getScopedProgressCollectionRefs({
    db,
    execsColl,
    recordingId: cleanRecordingId,
    executionId: params.executionId.trim(),
    manifestId: params.manifestId.trim(),
    executionGeneration: params.executionGeneration,
  });
  const catProgressRef = categoryProgressColl.doc(params.category);
  const manifestRef = db.collection(manifestsColl).doc(params.manifestId.trim());

  return db.runTransaction(async (tx: any) => {
    const [
      recSnap,
      guardSnap,
      execSnap,
      leaseSnap,
      holdSnap,
      manifestSnap,
      catProgressSnap,
    ] = await Promise.all([
      tx.get(db.collection(recColl).doc(cleanRecordingId)),
      tx.get(db.collection(guardsColl).doc(cleanRecordingId)),
      tx.get(db.collection(execsColl).doc(cleanRecordingId)),
      tx.get(db.collection(leasesColl).doc(cleanRecordingId)),
      tx.get(db.collection(holdsColl).doc(cleanRecordingId)),
      tx.get(manifestRef),
      tx.get(catProgressRef),
    ]);

    const ctx = validateContextInTransaction({
      cleanRecordingId,
      expectedLifecycleId: params.lifecycleId.trim(),
      expectedExecutionId: params.executionId.trim(),
      expectedExecutionGeneration: params.executionGeneration,
      manifestId: params.manifestId.trim(),
      manifestChecksum: params.manifestChecksum,
      leaseCredentials: params.lease,
      nowMs,
      recSnap,
      guardSnap,
      execSnap,
      leaseSnap,
      holdSnap,
      manifestSnap,
    });

    const expectedResourceCount = ctx.manifestData.categoryCounts[params.category] ?? 0;
    const expectedPageCount = ctx.manifestData.categoryStates[params.category]?.pageCount ?? 0;

    // Validate completeness, uniqueness, and strict contiguity of sealed manifest pageDigests
    const allDigests = ctx.manifestData.pageDigests ?? [];
    for (let globalIdx = 0; globalIdx < allDigests.length; globalIdx++) {
      const d = allDigests[globalIdx];
      if (!d || d.pageIndex !== globalIdx + 1 || d.pageId !== formatManifestPageId(globalIdx + 1)) {
        throw new PurgeCleanupError(
          'INVALID_MANIFEST',
          `Manifest "${ctx.manifestData.manifestId}" pageDigests are not contiguous starting at 1 (expected pageIndex=${globalIdx + 1}, got ${d?.pageIndex}).`
        );
      }
    }

    const categoryDigests = allDigests.filter(
      (d) => d.category === params.category
    );
    if (categoryDigests.length !== expectedPageCount) {
      throw new PurgeCleanupError(
        'INVALID_MANIFEST',
        `Manifest "${ctx.manifestData.manifestId}" pageDigests count (${categoryDigests.length}) disagrees with category pageCount (${expectedPageCount}).`
      );
    }

    // Validate completeness, uniqueness, and strict contiguity of category pageDigests
    const seenDigestPageIds = new Set<string>();
    const seenDigestPageIndices = new Set<number>();
    const categoryStartPageIndex = categoryDigests.length > 0 ? categoryDigests[0].pageIndex : 1;
    if (allDigests.length === categoryDigests.length && categoryDigests.length > 0 && categoryStartPageIndex !== 1) {
      throw new PurgeCleanupError(
        'INVALID_MANIFEST',
        `Manifest "${ctx.manifestData.manifestId}" single-category pageDigests must begin at pageIndex 1.`
      );
    }
    for (let index = 0; index < categoryDigests.length; index++) {
      const digest = categoryDigests[index];
      const expectedCategoryPageIndex = categoryStartPageIndex + index;
      if (
        !digest ||
        typeof digest.pageIndex !== 'number' ||
        !Number.isInteger(digest.pageIndex) ||
        digest.pageIndex < 1 ||
        digest.pageIndex !== expectedCategoryPageIndex ||
        digest.pageId !== formatManifestPageId(digest.pageIndex) ||
        seenDigestPageIds.has(digest.pageId) ||
        seenDigestPageIndices.has(digest.pageIndex) ||
        !isValidSha256Hex(digest.pageChecksum)
      ) {
        throw new PurgeCleanupError(
          'INVALID_MANIFEST',
          `Manifest "${ctx.manifestData.manifestId}" has non-contiguous, duplicate, or malformed pageDigest for category "${params.category}" (expected pageIndex=${expectedCategoryPageIndex}, got ${digest?.pageIndex}).`
        );
      }
      seenDigestPageIds.add(digest.pageId);
      seenDigestPageIndices.add(digest.pageIndex);
    }

    const totalTxReads = 7 + categoryDigests.length + expectedResourceCount;
    if (totalTxReads > MAX_TRANSACTIONAL_CATEGORY_VERIFY_READS) {
      throw new PurgeCleanupError(
        'CATEGORY_VERIFICATION_INCOMPLETE',
        `Category "${params.category}" requires ${totalTxReads} transactional reads (> ${MAX_TRANSACTIONAL_CATEGORY_VERIFY_READS} max); failing closed without bypassing Firestore transaction limits.`
      );
    }

    // Read every manifest page for this category and every expected checkpoint inside the transaction
    const pagesCollRef = manifestRef.collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION);
    const pageSnaps = await Promise.all(
      categoryDigests.map((d) => tx.get(pagesCollRef.doc(d.pageId)))
    );

    const expectedEntries: Array<{
      pageIndex: number;
      resourceIndex: number;
      entry: PurgeManifestEntry;
      checkpointId: string;
    }> = [];

    for (let i = 0; i < pageSnaps.length; i++) {
      const digest = categoryDigests[i];
      const pSnap = pageSnaps[i];
      if (!pSnap || !pSnap.exists) {
        throw new PurgeCleanupError(
          'INVALID_MANIFEST',
          `Manifest page "${digest.pageId}" is missing.`
        );
      }
      const pData = typeof pSnap.data === 'function' ? pSnap.data() : pSnap.data;
      if (!isValidPurgeManifestPage(pData, ctx.manifestData.manifestId)) {
        throw new PurgeCleanupError(
          'INVALID_MANIFEST',
          `Manifest page "${digest.pageId}" is malformed.`
        );
      }
      if (
        pData.recordingId !== cleanRecordingId ||
        pData.lifecycleId !== ctx.execData.lifecycleId ||
        pData.category !== params.category ||
        pData.pageId !== digest.pageId ||
        pData.pageIndex !== digest.pageIndex ||
        pData.entryCount !== digest.entryCount
      ) {
        throw new PurgeCleanupError(
          'INVALID_MANIFEST',
          `Manifest page "${pData.pageId}" identity/metadata disagrees with sealed manifest commitment.`
        );
      }
      const computedPageChecksum = computeManifestPageChecksum(pData.entries);
      if (
        computedPageChecksum !== pData.pageChecksum ||
        pData.pageChecksum !== digest.pageChecksum
      ) {
        throw new PurgeCleanupError(
          'INVALID_MANIFEST',
          `Manifest page "${pData.pageId}" checksum disagrees with sealed pageDigests commitment.`
        );
      }
      for (let rIdx = 0; rIdx < pData.entries.length; rIdx++) {
        expectedEntries.push({
          pageIndex: pData.pageIndex,
          resourceIndex: rIdx,
          entry: pData.entries[rIdx],
          checkpointId: formatPurgeCheckpointId(params.category, pData.pageIndex, rIdx),
        });
      }
    }

    if (expectedEntries.length !== expectedResourceCount) {
      throw new PurgeCleanupError(
        'INVALID_MANIFEST',
        `Manifest "${ctx.manifestData.manifestId}" category "${params.category}" aggregated entries (${expectedEntries.length}) disagree with categoryCounts (${expectedResourceCount}).`
      );
    }

    const cpSnaps = await Promise.all(
      expectedEntries.map((item) => tx.get(checkpointsColl.doc(item.checkpointId)))
    );

    const seenEntryKeys = new Set<string>();
    let verifiedEntries = 0;
    let maxPageIndex = 0;

    for (let i = 0; i < expectedEntries.length; i++) {
      const item = expectedEntries[i];
      const cpSnap = cpSnaps[i];
      if (!cpSnap || !cpSnap.exists) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Missing checkpoint "${item.checkpointId}" for manifest entry "${item.entry.entryKey}".`
        );
      }
      const cpData = typeof cpSnap.data === 'function' ? cpSnap.data() : cpSnap.data;
      if (
        !isValidPurgeCheckpointRecord(cpData, {
          recordingId: cleanRecordingId,
          lifecycleId: ctx.execData.lifecycleId,
          executionId: ctx.execData.executionId,
          executionGeneration: ctx.execData.generation,
          manifestId: ctx.manifestData.manifestId,
          manifestChecksum: ctx.manifestData.checksum!,
        })
      ) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" is malformed or bound to a different execution/manifest.`
        );
      }
      if (cpData.checkpointId !== item.checkpointId) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" stored checkpointId "${cpData.checkpointId}" disagrees with expected "${item.checkpointId}".`
        );
      }
      if (cpData.category !== params.category) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" stored category "${cpData.category}" disagrees with expected "${params.category}".`
        );
      }
      if (cpData.pageIndex !== item.pageIndex) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" stored pageIndex ${cpData.pageIndex} disagrees with expected ${item.pageIndex}.`
        );
      }
      if (cpData.resourceIndex !== item.resourceIndex) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" stored resourceIndex ${cpData.resourceIndex} disagrees with expected ${item.resourceIndex}.`
        );
      }
      if (cpData.entryKey !== item.entry.entryKey) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" entryKey "${cpData.entryKey}" disagrees with manifest entry "${item.entry.entryKey}".`
        );
      }
      if (cpData.intendedAction !== item.entry.action) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" action "${cpData.intendedAction}" disagrees with manifest action "${item.entry.action}".`
        );
      }
      if (cpData.verificationOutcome !== 'verified') {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" is not verified (verificationOutcome="${cpData.verificationOutcome}").`
        );
      }
      if (
        !isValidOutcomeCombination(
          cpData.intendedAction,
          cpData.operationOutcome,
          cpData.verificationOutcome
        )
      ) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Checkpoint "${item.checkpointId}" has invalid outcome combination.`
        );
      }
      if (seenEntryKeys.has(cpData.entryKey)) {
        throw new PurgeCleanupError(
          'CATEGORY_VERIFICATION_INCOMPLETE',
          `Duplicate checkpoint entryKey "${cpData.entryKey}" detected in category "${params.category}".`
        );
      }
      seenEntryKeys.add(cpData.entryKey);
      verifiedEntries++;
      if (item.pageIndex > maxPageIndex) {
        maxPageIndex = item.pageIndex;
      }
    }

    const currentProgress: DurablePurgeCategoryProgressRecord =
      catProgressSnap && catProgressSnap.exists
        ? ((typeof catProgressSnap.data === 'function'
            ? catProgressSnap.data()
            : catProgressSnap.data) as DurablePurgeCategoryProgressRecord)
        : {
            recordingId: cleanRecordingId,
            lifecycleId: ctx.execData.lifecycleId,
            executionId: ctx.execData.executionId,
            executionGeneration: ctx.execData.generation,
            manifestId: ctx.manifestData.manifestId,
            manifestChecksum: ctx.manifestData.checksum!,
            category: params.category,
            expectedResourceCount,
            expectedPageCount,
            lastCompletedPageIndex: 0,
            verifiedCount: 0,
            failedCount: 0,
            historicalFailureCount: 0,
            completed: false,
            updatedAt: nowIso,
          };

    if (currentProgress.failedCount > 0) {
      throw new PurgeCleanupError(
        'CATEGORY_VERIFICATION_INCOMPLETE',
        `Cannot complete category "${params.category}": unresolved failedCount=${currentProgress.failedCount}.`
      );
    }

    const completedProgress: DurablePurgeCategoryProgressRecord = {
      ...currentProgress,
      verifiedCount: verifiedEntries,
      lastCompletedPageIndex: Math.max(currentProgress.lastCompletedPageIndex, maxPageIndex),
      completed: true,
      updatedAt: nowIso,
    };

    tx.set(catProgressRef, completedProgress);
    return completedProgress;
  });
}

// ============================================================================
// 2. Operation-Specific Recovery & Verification Contracts (Non-Destructive)
// ============================================================================

export type RecoveryOperationKind =
  | 'deletion'
  | 'redaction'
  | 'detachment'
  | 'preservation'
  | 'storage_object';

export interface ResourceRecoveryVerificationResult {
  operationKind: RecoveryOperationKind;
  verified: boolean;
  reason: string;
  observedExists: boolean;
}

/**
 * Evaluates whether a resource's observed state satisfies the operation-specific
 * recovery contract. Never treats an absent document as proof of redaction,
 * detachment, or preservation.
 */
export function evaluateOperationRecoveryContract(params: {
  entry: PurgeManifestEntry;
  exists: boolean;
  data?: Record<string, any> | null;
}): ResourceRecoveryVerificationResult {
  const { entry, exists, data } = params;

  if (entry.storageSystem === 'gcs') {
    return exists
      ? {
          operationKind: 'storage_object',
          verified: false,
          reason: `Storage object "${entry.resourcePath}" still exists.`,
          observedExists: true,
        }
      : {
          operationKind: 'storage_object',
          verified: true,
          reason: 'Storage object is absent.',
          observedExists: false,
        };
  }

  if (entry.action === 'delete') {
    return exists
      ? {
          operationKind: 'deletion',
          verified: false,
          reason: `Document "${entry.resourcePath}" still exists.`,
          observedExists: true,
        }
      : {
          operationKind: 'deletion',
          verified: true,
          reason: 'Document is absent.',
          observedExists: false,
        };
  }

  if (entry.action === 'preserve') {
    if (!exists || !data) {
      return {
        operationKind: 'preservation',
        verified: false,
        reason: `Preserved resource "${entry.resourcePath}" is missing; absent document cannot satisfy preservation.`,
        observedExists: false,
      };
    }
    if (entry.category === 'transcriptions') {
      if (!isIndependentTtsRecord({ id: entry.resourceId, ...data })) {
        return {
          operationKind: 'preservation',
          verified: false,
          reason: `Preserved transcription "${entry.resourcePath}" is not an independent TTS record.`,
          observedExists: true,
        };
      }
      const hasTtsPayload =
        (typeof data.audioUrl === 'string' && data.audioUrl.trim().length > 0) ||
        (typeof data.fullText === 'string' && data.fullText.trim().length > 0);
      if (!hasTtsPayload) {
        return {
          operationKind: 'preservation',
          verified: false,
          reason: `Preserved TTS transcription "${entry.resourcePath}" is missing required audioUrl/fullText payload.`,
          observedExists: true,
        };
      }
    }
    return {
      operationKind: 'preservation',
      verified: true,
      reason: 'Preserved record exists and remains intact.',
      observedExists: true,
    };
  }

  // entry.action === 'redact_and_detach'
  if (!exists || !data) {
    const kind: RecoveryOperationKind =
      entry.category === 'monitored_source_discoveries' ? 'detachment' : 'redaction';
    return {
      operationKind: kind,
      verified: false,
      reason: `Business/provenance record "${entry.resourcePath}" is missing; absent document is NOT proof of redaction or detachment.`,
      observedExists: false,
    };
  }

  if (entry.category === 'monitored_source_discoveries') {
    const isDetachedStatus = data.status === 'purged_recording';
    const hasLink = Boolean(
      data.canonicalRecordingId ||
        data.recordingId ||
        data.recordingLifecycleId ||
        data.activeImportKey
    );
    const hasProvenance =
      typeof data.sourceId === 'string' &&
      data.sourceId.trim().length > 0 &&
      typeof data.providerArtifactId === 'string' &&
      data.providerArtifactId.trim().length > 0;
    if (!isDetachedStatus || hasLink || !hasProvenance) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Discovery "${entry.resourcePath}" must have status="purged_recording", cleared recording/import links, and preserved sourceId/providerArtifactId.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'detachment',
      verified: true,
      reason: 'Discovery preserved with status="purged_recording", detached links, and intact provenance.',
      observedExists: true,
    };
  }

  if (entry.category === 'comments') {
    const hasLink = Boolean(data.recordingId || data.recordingLifecycleId);
    const contentRedacted =
      data.content === undefined ||
      data.content === null ||
      data.content === '' ||
      data.content === '[REDACTED]';
    const isMarkedRedacted = data.recordingPurged === true || data.redacted === true;
    if (hasLink || !contentRedacted || !isMarkedRedacted) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Comment "${entry.resourcePath}" is not completely redacted and detached (hasLink=${hasLink}, contentRedacted=${contentRedacted}, marked=${isMarkedRedacted}).`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'redaction',
      verified: true,
      reason: 'Comment exists with redacted content, detached recording links, and purge marker.',
      observedExists: true,
    };
  }

  if (entry.category === 'decision_history') {
    const hasLink = Boolean(data.recordingId || data.recordingLifecycleId);
    const inputTextRedacted =
      data.inputText === undefined ||
      data.inputText === null ||
      data.inputText === '' ||
      data.inputText === '[REDACTED]';
    const hasBusinessOutput = data.output !== undefined && data.output !== null && typeof data.output === 'object';
    const isMarkedRedacted = data.recordingPurged === true || data.redacted === true;
    if (hasLink || !inputTextRedacted || !hasBusinessOutput || !isMarkedRedacted) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Decision history "${entry.resourcePath}" must have detached recording links, redacted inputText, preserved output, and purge marker.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'redaction',
      verified: true,
      reason: 'Decision history preserved with redacted inputText, intact output, and detached recording links.',
      observedExists: true,
    };
  }

  const detachMode = entry.metadata?.detachMode;

  if (entry.category === 'upload_sessions') {
    if (detachMode !== 'duplicate_linked_session_detach') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for upload_sessions.`,
        observedExists: true,
      };
    }
    const hasLinkedCanonical = Boolean(data.linkedCanonicalRecordingId);
    const hasRecordingLink = Boolean(data.recordingId);
    const hasTombstone = data.recordingPurged === true || data.duplicateCanonicalDetached === true;
    const hasIdentity =
      typeof data.userId === 'string' &&
      data.userId.trim().length > 0 &&
      typeof data.status === 'string' &&
      data.status.trim().length > 0;
    if (hasLinkedCanonical || hasRecordingLink || !hasTombstone || !hasIdentity) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Upload session "${entry.resourcePath}" failed duplicate_linked_session_detach verification.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'detachment',
      verified: true,
      reason: 'Upload session duplicate canonical link detached with valid tombstone and preserved session identity.',
      observedExists: true,
    };
  }

  if (entry.category === 'upload_idempotency_index') {
    if (detachMode !== 'idempotency_tombstone') {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for upload_idempotency_index.`,
        observedExists: true,
      };
    }
    const validTombstone = data.tombstoneState === 'purged_recording';
    const hasPurgedRec =
      typeof data.purgedRecordingId === 'string' && data.purgedRecordingId.trim().length > 0;
    const clearedLinks =
      (data.sessionId === null || data.sessionId === undefined) &&
      (data.recordingId === null || data.recordingId === undefined) &&
      (data.linkedCanonicalRecordingId === null || data.linkedCanonicalRecordingId === undefined);
    const hasScope =
      typeof data.actorScopeKey === 'string' &&
      data.actorScopeKey.trim().length > 0 &&
      typeof data.idempotencyKey === 'string' &&
      data.idempotencyKey.trim().length > 0;
    if (!validTombstone || !hasPurgedRec || !clearedLinks || !hasScope) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Upload idempotency index "${entry.resourcePath}" failed idempotency_tombstone verification.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'redaction',
      verified: true,
      reason: 'Upload idempotency index preserved as purged_recording tombstone with cleared session/recording links.',
      observedExists: true,
    };
  }

  if (entry.category === 'zoom_import_jobs') {
    if (detachMode !== 'zoom_job_tombstone') {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for zoom_import_jobs.`,
        observedExists: true,
      };
    }
    if (!isValidPreservationEvidence(entry.preservationEvidence, 'zoom_import_jobs') || entry.preservationEvidence.kind !== 'zoom_import_job') {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Zoom import job "${entry.resourcePath}" is missing valid immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    const ev = entry.preservationEvidence;
    const isEmptyRef = (val: unknown): boolean =>
      val === undefined || val === null || (typeof val === 'string' && val.trim().length === 0);
    const validStatus = data.status === 'completed' && data.recordingPurged === true;
    const refsCleared =
      isEmptyRef(data.recordingId) && isEmptyRef(data.storagePath) && isEmptyRef(data.downloadUrl);
    const identityMatches =
      (data.id === undefined || data.id === entry.resourceId) &&
      data.externalMeetingId === ev.externalMeetingId &&
      data.fileId === ev.fileId &&
      (ev.meetingSessionId === null || data.meetingSessionId === ev.meetingSessionId) &&
      (ev.userId === null || data.userId === ev.userId) &&
      (ev.organizationId === null || (data.organizationId ?? null) === ev.organizationId);
    const observedMeta =
      data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
        ? data.metadata
        : null;
    const hostIdentityMatches =
      (observedMeta?.hostEmail ?? null) === ev.hostEmail &&
      (observedMeta?.hostId ?? null) === ev.hostId;
    if (!validStatus || !refsCleared || !identityMatches || !hostIdentityMatches) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Zoom import job "${entry.resourcePath}" failed zoom_job_tombstone verification against immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'redaction',
      verified: true,
      reason: 'Zoom import job preserved as completed tombstone with redacted recordingId, storagePath, and downloadUrl and exact preserved host identity.',
      observedExists: true,
    };
  }

  if (entry.category === 'tasks_and_mirrors') {
    if (detachMode !== 'task_recording_refs') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for tasks_and_mirrors.`,
        observedExists: true,
      };
    }
    const recRefsCleared =
      (data.sourceRecordingId === null || data.sourceRecordingId === undefined) &&
      (data.recordingId === null || data.recordingId === undefined);
    const mustDetachDecision = entry.metadata?.detachDecision === true;
    const decisionCleared =
      !mustDetachDecision || data.sourceDecisionId === null || data.sourceDecisionId === undefined;
    const hasTaskContent =
      (typeof data.title === 'string' && data.title.trim().length > 0) ||
      (typeof data.text === 'string' && data.text.trim().length > 0);
    if (!recRefsCleared || !decisionCleared || data.recordingPurged !== true || !hasTaskContent) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Task "${entry.resourcePath}" failed task_recording_refs verification.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'detachment',
      verified: true,
      reason: 'Task preserved with detached recording references and intact task content.',
      observedExists: true,
    };
  }

  if (entry.category === 'meeting_sessions') {
    if (detachMode !== 'meeting_session_recording_refs') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for meeting_sessions.`,
        observedExists: true,
      };
    }
    if (!isValidPreservationEvidence(entry.preservationEvidence, 'meeting_sessions') || entry.preservationEvidence.kind !== 'meeting_session') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Meeting session "${entry.resourcePath}" is missing valid immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    const ev = entry.preservationEvidence;
    const targetRecordingId =
      typeof entry.metadata?.targetRecordingId === 'string' &&
      entry.metadata.targetRecordingId.trim().length > 0
        ? entry.metadata.targetRecordingId.trim()
        : null;
    const sourceRefCleared =
      targetRecordingId !== null ? data.sourceRecordingId !== targetRecordingId : true;
    const refsCleared =
      (data.recordingId === null || data.recordingId === undefined) &&
      sourceRefCleared &&
      (data.recordingStoragePath === null || data.recordingStoragePath === undefined) &&
      (data.transcriptId === null || data.transcriptId === undefined);
    const identityMatches =
      (data.id === undefined || data.id === entry.resourceId) &&
      data.provider === ev.provider &&
      data.externalMeetingId === ev.externalMeetingId &&
      data.title === ev.title &&
      (ev.userId === null || data.userId === ev.userId) &&
      (ev.organizationId === null || (data.organizationId ?? null) === ev.organizationId) &&
      (ev.provenanceManifestId === null || (data.provenanceManifestId ?? null) === ev.provenanceManifestId);

    let participantsMatch = false;
    try {
      const hasRequiredParticipantsArray = ev.participants.length === 0 || Array.isArray(data.participants);
      if (hasRequiredParticipantsArray) {
        const observedParticipants = normalizePreservedMeetingParticipants(data.participants, entry.resourcePath);
        participantsMatch = canonicalizeJson(observedParticipants) === canonicalizeJson(ev.participants);
      }
    } catch {
      participantsMatch = false;
    }

    const emailsMatch =
      ev.participantEmails === null
        ? data.participantEmails === undefined || data.participantEmails === null
        : Array.isArray(data.participantEmails) &&
          canonicalizeJson(data.participantEmails) === canonicalizeJson(ev.participantEmails);

    if (!refsCleared || data.recordingPurged !== true || !identityMatches || !participantsMatch || !emailsMatch) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Meeting session "${entry.resourcePath}" failed meeting_session_recording_refs verification against immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'detachment',
      verified: true,
      reason: 'Meeting session preserved with detached recordingId/storagePath/transcriptId and exact preserved meeting/participant PII.',
      observedExists: true,
    };
  }

  if (entry.category === 'meeting_provenance_manifests') {
    if (detachMode !== 'provenance_tombstone') {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for meeting_provenance_manifests.`,
        observedExists: true,
      };
    }
    if (
      !isValidPreservationEvidence(entry.preservationEvidence, 'meeting_provenance_manifests') ||
      entry.preservationEvidence.kind !== 'meeting_provenance_manifest'
    ) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Meeting provenance manifest "${entry.resourcePath}" is missing valid immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    const ev = entry.preservationEvidence;
    const linksCleared =
      (data.recordingId === null || data.recordingId === undefined) &&
      (data.recordingLifecycleId === null || data.recordingLifecycleId === undefined);
    const isRedactedUri = (uri: unknown): boolean =>
      uri === null || uri === undefined || uri === '' || uri === '[REDACTED]';
    const rawArtifactsRedacted =
      !Array.isArray(data.rawArtifacts) ||
      data.rawArtifacts.every((a: any) => {
        if (!a || typeof a !== 'object') return false;
        if (a.type === 'recording' || a.type === 'trimmed_recording') {
          return isRedactedUri(a.uri);
        }
        return true;
      });
    const importedArtifact = data.importedRecordingArtifact;
    const importedArtifactRedacted =
      importedArtifact === undefined ||
      importedArtifact === null ||
      (typeof importedArtifact === 'object' &&
        !Array.isArray(importedArtifact) &&
        ((importedArtifact.type !== 'recording' &&
          importedArtifact.type !== 'trimmed_recording' &&
          importedArtifact.type !== undefined) ||
          isRedactedUri(importedArtifact.uri)));
    const artifactsRedacted = rawArtifactsRedacted && importedArtifactRedacted;
    const identityMatches =
      (data.id === undefined || data.id === entry.resourceId) &&
      data.meetingSessionId === ev.meetingSessionId &&
      data.externalMeetingId === ev.externalMeetingId &&
      (ev.manifestId === null || data.manifestId === ev.manifestId) &&
      (ev.provider === null || data.provider === ev.provider);

    let participantsMatch = false;
    try {
      const hasRequiredParticipantsArray = ev.participants.length === 0 || Array.isArray(data.participants);
      if (hasRequiredParticipantsArray) {
        const observedParticipants = normalizePreservedMeetingParticipants(data.participants, entry.resourcePath);
        participantsMatch = canonicalizeJson(observedParticipants) === canonicalizeJson(ev.participants);
      }
    } catch {
      participantsMatch = false;
    }

    const emailsMatch =
      ev.participantEmails === null
        ? data.participantEmails === undefined || data.participantEmails === null
        : Array.isArray(data.participantEmails) &&
          canonicalizeJson(data.participantEmails) === canonicalizeJson(ev.participantEmails);

    if (!linksCleared || !artifactsRedacted || data.recordingPurged !== true || !identityMatches || !participantsMatch || !emailsMatch) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Meeting provenance manifest "${entry.resourcePath}" failed provenance_tombstone verification against immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'redaction',
      verified: true,
      reason: 'Meeting provenance manifest preserved as tombstone with redacted recording URIs and exact preserved participant/provenance metadata.',
      observedExists: true,
    };
  }

  if (entry.category === 'monitored_source_import_attempts') {
    if (detachMode !== 'import_tombstone') {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for monitored_source_import_attempts.`,
        observedExists: true,
      };
    }
    const linksCleared =
      (data.canonicalRecordingId === null || data.canonicalRecordingId === undefined) &&
      (data.recordingId === null || data.recordingId === undefined) &&
      (data.storagePath === null || data.storagePath === undefined);
    const errorRedacted =
      data.errorMessage === undefined ||
      data.errorMessage === null ||
      data.errorMessage === '' ||
      data.errorMessage === '[REDACTED]';
    const hasTombstone = data.recordingPurged === true || data.tombstoneState === 'purged_recording';
    const hasImportIdentity =
      typeof data.sourceId === 'string' &&
      data.sourceId.trim().length > 0 &&
      typeof data.providerArtifactId === 'string' &&
      data.providerArtifactId.trim().length > 0;
    if (!linksCleared || !errorRedacted || !hasTombstone || !hasImportIdentity) {
      return {
        operationKind: 'redaction',
        verified: false,
        reason: `Monitored source import attempt "${entry.resourcePath}" failed import_tombstone verification.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'redaction',
      verified: true,
      reason: 'Monitored source import attempt preserved as tombstone with redacted storage/error details.',
      observedExists: true,
    };
  }

  if (entry.category === 'project_activities') {
    if (detachMode !== 'project_activity_recording_ref_detach') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for project_activities.`,
        observedExists: true,
      };
    }
    if (
      !isValidPreservationEvidence(entry.preservationEvidence, 'project_activities') ||
      entry.preservationEvidence.kind !== 'project_activity'
    ) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Project activity "${entry.resourcePath}" is missing valid immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    const ev = entry.preservationEvidence;
    let createdAtMatches = false;
    let allPreservedFieldsMatch = false;
    try {
      createdAtMatches = normalizePreservedTimestampValue(data.createdAt) === ev.createdAt;
      const observedPreservedFields = extractProjectActivityPreservedFields(data, entry.resourcePath);
      allPreservedFieldsMatch =
        canonicalizeJson(observedPreservedFields) === canonicalizeJson(ev.preservedFields);
    } catch {
      createdAtMatches = false;
      allPreservedFieldsMatch = false;
    }
    const preservedFieldsMatch =
      ev.resourcePath === entry.resourcePath &&
      (data.id === undefined || data.id === entry.resourceId) &&
      data.projectId === ev.projectId &&
      data.userId === ev.userId &&
      data.actionType === ev.actionType &&
      data.description === ev.description &&
      (data.commentId ?? null) === ev.commentId &&
      createdAtMatches &&
      (data.userEmail ?? null) === ev.userEmail &&
      (data.userName ?? null) === ev.userName &&
      (data.organizationId ?? null) === ev.organizationId &&
      allPreservedFieldsMatch;
    if (data.recordingId !== null || data.recordingPurged !== true || !preservedFieldsMatch) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Project activity "${entry.resourcePath}" failed project_activity_recording_ref_detach verification against immutable preservationEvidence.`,
        observedExists: true,
      };
    }
    return {
      operationKind: 'detachment',
      verified: true,
      reason: 'Project activity preserved with recordingId===null, recordingPurged===true, and exact immutable description/commentId/audit fields.',
      observedExists: true,
    };
  }

  if (entry.category === 'transcription_reservations') {
    if (detachMode !== 'reservation_recording_ref_detach') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Unsupported detachMode "${String(detachMode ?? null)}" for transcription_reservations.`,
        observedExists: true,
      };
    }
    const expectedStatus = entry.metadata?.expectedStatus;
    if (expectedStatus !== 'completed' && expectedStatus !== 'failed') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" manifest entry is missing valid expectedStatus ("completed" | "failed").`,
        observedExists: true,
      };
    }
    if (data.status === 'in_flight') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" is in_flight and remains unresolved.`,
        observedExists: true,
      };
    }
    if (data.status !== 'completed' && data.status !== 'failed') {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" has invalid status "${String(data.status)}".`,
        observedExists: true,
      };
    }
    if (data.status !== expectedStatus) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" status "${data.status}" does not match expectedStatus "${expectedStatus}".`,
        observedExists: true,
      };
    }
    const expectedOperationId =
      typeof entry.metadata?.expectedOperationId === 'string' &&
      entry.metadata.expectedOperationId.trim().length > 0
        ? entry.metadata.expectedOperationId.trim()
        : null;
    if (
      expectedOperationId === null ||
      typeof data.operationId !== 'string' ||
      data.operationId.trim().length === 0 ||
      data.operationId.trim() !== expectedOperationId
    ) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" operationId is missing or changed from expected token.`,
        observedExists: true,
      };
    }
    if (data.metadata !== undefined && data.metadata !== null) {
      if (typeof data.metadata !== 'object' || Array.isArray(data.metadata)) {
        return {
          operationKind: 'detachment',
          verified: false,
          reason: `Reservation "${entry.resourcePath}" has malformed metadata.`,
          observedExists: true,
        };
      }
      const targetRecordingId =
        typeof entry.metadata?.targetRecordingId === 'string' &&
        entry.metadata.targetRecordingId.trim().length > 0
          ? entry.metadata.targetRecordingId.trim()
          : null;
      const observedRecordingId = data.metadata.recordingId;
      if (observedRecordingId !== undefined && observedRecordingId !== null && observedRecordingId !== '') {
        if (targetRecordingId !== null && observedRecordingId === targetRecordingId) {
          return {
            operationKind: 'detachment',
            verified: false,
            reason: `Reservation "${entry.resourcePath}" still retains target metadata.recordingId "${targetRecordingId}".`,
            observedExists: true,
          };
        }
        return {
          operationKind: 'detachment',
          verified: false,
          reason: `Reservation "${entry.resourcePath}" references a different recording "${String(observedRecordingId)}"; target detach was not performed by this operation.`,
          observedExists: true,
        };
      }
      const observedTranscriptionId = data.metadata.transcriptionId;
      if (
        observedTranscriptionId !== undefined &&
        observedTranscriptionId !== null &&
        observedTranscriptionId !== ''
      ) {
        return {
          operationKind: 'detachment',
          verified: false,
          reason: `Reservation "${entry.resourcePath}" still retains metadata.transcriptionId.`,
          observedExists: true,
        };
      }
    }

    const expectedDigest = entry.metadata?.unrelatedMetadataDigest;
    if (!isValidSha256Hex(expectedDigest)) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" manifest entry is missing valid unrelatedMetadataDigest.`,
        observedExists: true,
      };
    }
    const hadUnrelatedMetadata = entry.metadata?.hadUnrelatedMetadata === true;
    if (hadUnrelatedMetadata && (data.metadata === undefined || data.metadata === null)) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" lost its unrelated metadata (metadata is null/absent).`,
        observedExists: true,
      };
    }

    let observedDigest: string;
    let observedHasUnrelated: boolean;
    try {
      const res = computeReservationUnrelatedMetadataDigest(data.metadata);
      observedDigest = res.digest;
      observedHasUnrelated = res.hasUnrelatedFields;
    } catch {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" metadata cannot be canonicalized for digest verification.`,
        observedExists: true,
      };
    }

    if (hadUnrelatedMetadata && !observedHasUnrelated) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" lost its unrelated metadata fields.`,
        observedExists: true,
      };
    }
    if (observedDigest !== expectedDigest) {
      return {
        operationKind: 'detachment',
        verified: false,
        reason: `Reservation "${entry.resourcePath}" unrelated metadata digest mismatch.`,
        observedExists: true,
      };
    }

    return {
      operationKind: 'detachment',
      verified: true,
      reason: 'Terminal reservation verified with recordingId and transcriptionId detached, matching status/operationId, and intact unrelated metadata.',
      observedExists: true,
    };
  }

  return {
    operationKind: 'redaction',
    verified: false,
    reason: `Unsupported redact_and_detach category "${entry.category}" (detachMode="${String(detachMode ?? null)}"); failing closed.`,
    observedExists: true,
  };
}

/**
 * Non-destructively verifies that a Firestore manifest entry satisfies its intended
 * final state by reading the target document directly. Never mutates or deletes.
 */
export async function verifyFirestoreEntryNonDestructively(params: {
  db: any;
  entry: PurgeManifestEntry;
}): Promise<ResourceRecoveryVerificationResult> {
  const { db, entry } = params;
  if (entry.storageSystem !== 'firestore') {
    throw new PurgeCleanupError('INVALID_CHECKPOINT', 'Expected a Firestore manifest entry.');
  }
  const snap = await db.doc(entry.resourcePath).get();
  const exists = Boolean(snap && snap.exists);
  const data = exists ? (typeof snap.data === 'function' ? snap.data() : snap.data) : null;
  return evaluateOperationRecoveryContract({ entry, exists, data });
}

export interface StoragePrefixVerificationResult {
  verifiedEmpty: boolean;
  prefixesChecked: string[];
  remainingObjectPaths: string[];
  pagesScanned: number;
}

/**
 * Non-destructively verifies all 3 canonical GCS prefixes for a recording are empty
 * using bounded `autoPaginate: false` + `pageToken` pagination. Fails closed on
 * listing errors, empty page with `pageToken`, or invalid storage layouts.
 */
export async function verifyStoragePrefixesEmptyNonDestructive(params: {
  bucket: any;
  recordingId: string;
  ownerUserId: string;
  organizationId: string | null;
  pageSize?: number;
}): Promise<StoragePrefixVerificationResult> {
  const { bucket, recordingId, ownerUserId, organizationId } = params;
  if (!bucket || typeof bucket.getFiles !== 'function') {
    throw new PurgeCleanupError(
      'STORAGE_VERIFICATION_FAILED',
      'Storage bucket with getFiles() is required for prefix verification.'
    );
  }
  const pageSize = Math.max(1, Math.min(200, params.pageSize ?? 100));
  const prefixes: string[] = [];
  if (organizationId) {
    prefixes.push(`orgs/${organizationId}/recordings/${recordingId}/`);
  }
  prefixes.push(`recordings/${ownerUserId}/${recordingId}/`);
  prefixes.push(`recordings/${recordingId}/`);

  const remainingObjectPaths: string[] = [];
  let pagesScanned = 0;

  for (const prefix of prefixes) {
    let pageToken: string | undefined = undefined;
    while (true) {
      let res: any;
      try {
        res = await bucket.getFiles({
          prefix,
          maxResults: pageSize,
          autoPaginate: false,
          ...(pageToken ? { pageToken } : {}),
        });
      } catch (err: any) {
        throw new PurgeCleanupError(
          'STORAGE_VERIFICATION_FAILED',
          `Storage prefix listing failed for "${prefix}": ${err?.message || String(err)}`
        );
      }
      pagesScanned++;
      const files: any[] = Array.isArray(res?.[0]) ? res[0] : [];
      const nextQuery = res?.[1];

      for (const f of files) {
        const objPath = f?.name || f?.path;
        if (!isNonEmptyString(objPath)) {
          throw new PurgeCleanupError(
            'STORAGE_VERIFICATION_FAILED',
            `Storage listing for prefix "${prefix}" returned an unidentifiable/malformed object without a valid name or path.`
          );
        }
        const classified = classifyCanonicalStoragePath(objPath);
        if (!classified) {
          throw new PurgeCleanupError(
            'STORAGE_VERIFICATION_FAILED',
            `Storage object "${objPath}" under prefix "${prefix}" does not match any canonical EchoNote storage layout.`
          );
        }
        if (classified.recordingId !== recordingId) {
          throw new PurgeCleanupError(
            'TENANT_MISMATCH',
            `Unexpected storage object "${objPath}" belongs to recording "${classified.recordingId}", not "${recordingId}".`
          );
        }
        if (classified.type === 'organization' && classified.organizationId !== organizationId) {
          throw new PurgeCleanupError(
            'TENANT_MISMATCH',
            `Storage object "${objPath}" belongs to organization "${classified.organizationId}", not "${organizationId ?? 'null'}".`
          );
        }
        if (classified.type === 'user' && classified.userId !== ownerUserId) {
          throw new PurgeCleanupError(
            'TENANT_MISMATCH',
            `Storage object "${objPath}" belongs to user "${classified.userId}", not "${ownerUserId}".`
          );
        }
        remainingObjectPaths.push(objPath);
      }

      if (nextQuery?.pageToken) {
        if (files.length === 0) {
          throw new PurgeCleanupError(
            'STORAGE_VERIFICATION_FAILED',
            `Incomplete storage pagination: pageToken returned with 0 files for prefix "${prefix}".`
          );
        }
        pageToken = nextQuery.pageToken;
      } else {
        break;
      }
    }
  }

  return {
    verifiedEmpty: remainingObjectPaths.length === 0,
    prefixesChecked: prefixes,
    remainingObjectPaths,
    pagesScanned,
  };
}

// ============================================================================
// 3. Non-Destructive Dry-Run Planning (Part A Only)
// ============================================================================

export interface SafePurgeCleanupPlanStep {
  order: number;
  category: PurgeManifestResourceCategory;
  pageIndex: number;
  resourceIndex: number;
  entryKey: string;
  storageSystem: 'firestore' | 'gcs';
  resourcePath: string;
  intendedAction: 'delete' | 'redact_and_detach' | 'preserve';
}

export interface SafePurgeCleanupDryRunPlan {
  dryRun: true;
  partBExecuted: false;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  manifestChecksum: string;
  totalPlannedSteps: number;
  steps: SafePurgeCleanupPlanStep[];
}

/**
 * Validates execution, guard, lease, legal-hold, and sealed eligible manifest,
 * then builds a deterministic, dependency-ordered dry-run plan without performing
 * any destructive mutations.
 */
export async function buildSafePurgeCleanupDryRunPlan(params: {
  db: any;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  lease: PurgeExecutionLeaseCredentials;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  purgeLeasesCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
  expectedBaselineOverride?: readonly string[];
}): Promise<SafePurgeCleanupDryRunPlan> {
  const { db } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeCleanupError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }

  const cleanRecordingId = params.recordingId.trim();
  const manifestsColl = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;
  const { nowMs } = resolveNowStrict(params.now);

  const manifestSnapPre = await db.collection(manifestsColl).doc(params.manifestId.trim()).get();
  if (!manifestSnapPre || !manifestSnapPre.exists) {
    throw new PurgeCleanupError('INVALID_MANIFEST', `Manifest "${params.manifestId}" not found.`);
  }
  const manifestPre =
    typeof manifestSnapPre.data === 'function' ? manifestSnapPre.data() : manifestSnapPre.data;
  if (!isValidPurgeManifestRecord(manifestPre, cleanRecordingId) || !manifestPre.checksum) {
    throw new PurgeCleanupError('INVALID_MANIFEST', `Manifest "${params.manifestId}" is malformed or unsealed.`);
  }

  await db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, leaseSnap, holdSnap, manifestSnap] = await Promise.all([
      tx.get(db.collection(params.recordingsCollectionName || 'recordings').doc(cleanRecordingId)),
      tx.get(db.collection(params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId)),
      tx.get(db.collection(params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(cleanRecordingId)),
      tx.get(db.collection(params.purgeLeasesCollectionName || RECORDING_PURGE_LEASES_COLLECTION).doc(cleanRecordingId)),
      tx.get(db.collection(params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION).doc(cleanRecordingId)),
      tx.get(db.collection(manifestsColl).doc(params.manifestId.trim())),
    ]);

    validateContextInTransaction({
      cleanRecordingId,
      expectedLifecycleId: params.lifecycleId.trim(),
      expectedExecutionId: params.executionId.trim(),
      expectedExecutionGeneration: params.executionGeneration,
      manifestId: manifestPre.manifestId,
      manifestChecksum: manifestPre.checksum!,
      leaseCredentials: params.lease,
      nowMs,
      recSnap,
      guardSnap,
      execSnap,
      leaseSnap,
      holdSnap,
      manifestSnap,
    });
  });

  await verifyDurableManifestPagesAndChecksum({
    db,
    manifest: manifestPre,
    expectedBaselineOverride: params.expectedBaselineOverride,
    purgeManifestsCollectionName: manifestsColl,
  });

  const pages: DurablePurgeManifestPage[] = await readAllManifestPages(
    db,
    manifestsColl,
    manifestPre.manifestId
  );

  const pagesByCategory = new Map<PurgeManifestResourceCategory, DurablePurgeManifestPage[]>();
  for (const page of pages) {
    const list = pagesByCategory.get(page.category) ?? [];
    list.push(page);
    pagesByCategory.set(page.category, list);
  }

  const steps: SafePurgeCleanupPlanStep[] = [];
  let order = 1;
  for (const category of CANONICAL_CLEANUP_CATEGORY_ORDER) {
    const catPages = (pagesByCategory.get(category) ?? []).sort((a, b) => a.pageIndex - b.pageIndex);
    for (const p of catPages) {
      for (let idx = 0; idx < p.entries.length; idx++) {
        const entry = p.entries[idx];
        steps.push({
          order: order++,
          category,
          pageIndex: p.pageIndex,
          resourceIndex: idx,
          entryKey: entry.entryKey,
          storageSystem: entry.storageSystem,
          resourcePath: entry.resourcePath,
          intendedAction: entry.action,
        });
      }
    }
  }

  return {
    dryRun: true,
    partBExecuted: false,
    recordingId: cleanRecordingId,
    lifecycleId: manifestPre.lifecycleId,
    executionId: manifestPre.executionId,
    executionGeneration: manifestPre.executionGeneration,
    manifestId: manifestPre.manifestId,
    manifestChecksum: manifestPre.checksum!,
    totalPlannedSteps: steps.length,
    steps,
  };
}

// ============================================================================
// 4. Append-Only Failure & Legal-Hold Interruption Audit Events (No PURGE_COMPLETED)
// ============================================================================

export interface RecordPurgeAuditEventParams {
  db: any;
  eventType: PurgeExecutionAuditEventType;
  execution: DurablePurgeExecutionRecord;
  guardStatus: RecordingPurgeGuardRecord['status'];
  actorOrWorkerId: string;
  fencingGeneration: number | null;
  categoryCompletionCounts?: Record<string, number>;
  verifiedResourceCount?: number;
  storageVerificationResult?: PurgeExecutionAuditEvent['storageVerificationResult'];
  errorCode?: string | null;
  errorMessage?: string | null;
  failureClass?: PurgeFailureClass | null;
  now?: Date | string | number;
  auditEventsCollectionName?: string;
}

/**
 * Persists an append-only `PURGE_FAILED` or `PURGE_INTERRUPTED_LEGAL_HOLD` audit event.
 * Never overwrites existing events and never stores raw lease tokens.
 */
export async function recordPurgeAuditEvent(
  params: RecordPurgeAuditEventParams
): Promise<{ created: boolean; idempotent: boolean; event: PurgeExecutionAuditEvent }> {
  const { db, eventType, execution } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeCleanupError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }
  if (eventType !== 'PURGE_FAILED' && eventType !== 'PURGE_INTERRUPTED_LEGAL_HOLD') {
    throw new PurgeCleanupError(
      'PART_B_NOT_IMPLEMENTED',
      `Audit event type "${String(eventType)}" is not permitted in Part A.`
    );
  }
  if (!isNonEmptyString(params.actorOrWorkerId)) {
    throw new PurgeCleanupError('INVALID_WORKER_ID', 'Valid actorOrWorkerId is required for audit event.');
  }

  const { nowIso } = resolveNowStrict(params.now);
  const eventId = formatPurgeAuditEventId({
    eventType,
    recordingId: execution.recordingId,
    executionId: execution.executionId,
    executionGeneration: execution.generation,
  });

  const auditColl = params.auditEventsCollectionName || RECORDING_PURGE_AUDIT_EVENTS_COLLECTION;
  const auditRef = db.collection(auditColl).doc(eventId);

  return db.runTransaction(async (tx: any) => {
    const existingSnap = await tx.get(auditRef);
    if (existingSnap && existingSnap.exists) {
      const existingData =
        typeof existingSnap.data === 'function' ? existingSnap.data() : existingSnap.data;
      return {
        created: false,
        idempotent: true,
        event: existingData as PurgeExecutionAuditEvent,
      };
    }

    const event: PurgeExecutionAuditEvent = stripUndefinedFields({
      eventId,
      eventType,
      recordingId: execution.recordingId,
      lifecycleId: execution.lifecycleId,
      executionId: execution.executionId,
      executionGeneration: execution.generation,
      manifestId: execution.manifest?.manifestId ?? null,
      manifestChecksum: execution.manifest?.checksum ?? null,
      organizationId: execution.organizationId,
      ownerUserId: execution.ownerUserId,
      authorizedMode: execution.authorizedMode,
      actorOrWorkerId: params.actorOrWorkerId.trim(),
      fencingGeneration: params.fencingGeneration,
      categoryCompletionCounts: params.categoryCompletionCounts ?? {},
      verifiedResourceCount: params.verifiedResourceCount ?? 0,
      storageVerificationResult: params.storageVerificationResult ?? 'not_reached',
      finalGuardStatus: params.guardStatus,
      finalExecutionState: execution.state,
      ...(params.errorCode ? { errorCode: params.errorCode } : {}),
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
      ...(params.failureClass ? { failureClass: params.failureClass } : {}),
      timestamp: nowIso,
    });

    if (typeof tx.create === 'function') {
      tx.create(auditRef, event);
    } else {
      tx.set(auditRef, event);
    }

    return {
      created: true,
      idempotent: false,
      event,
    };
  });
}

/**
 * Transitions an active execution to `blocked_by_legal_hold` when a legal hold is observed
 * and records an immutable `PURGE_INTERRUPTED_LEGAL_HOLD` audit event.
 */
export async function handleCleanupLegalHoldInterruption(params: {
  db: any;
  recordingId: string;
  executionId: string;
  expectedLifecycleId: string;
  expectedGeneration: number;
  actor: RetentionActorContext;
  lease: PurgeExecutionLeaseCredentials;
  verifiedResourceCount?: number;
  categoryCompletionCounts?: Record<string, number>;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  purgeLeasesCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
  auditEventsCollectionName?: string;
}): Promise<{
  blockedByLegalHold: boolean;
  execution: DurablePurgeExecutionRecord;
  auditEvent: PurgeExecutionAuditEvent | null;
}> {
  let transitionResult: Awaited<ReturnType<typeof transitionDurablePurgeExecution>>;
  try {
    transitionResult = await transitionDurablePurgeExecution({
      db: params.db,
      recordingId: params.recordingId,
      executionId: params.executionId,
      expectedLifecycleId: params.expectedLifecycleId,
      expectedGeneration: params.expectedGeneration,
      targetState: 'blocked_by_legal_hold',
      actor: params.actor,
      lease: params.lease,
      requireLease: true,
      now: params.now,
      recordingsCollectionName: params.recordingsCollectionName,
      purgeGuardsCollectionName: params.purgeGuardsCollectionName,
      purgeExecutionsCollectionName: params.purgeExecutionsCollectionName,
      purgeLeasesCollectionName: params.purgeLeasesCollectionName,
      legalHoldsCollectionName: params.legalHoldsCollectionName,
      purgeManifestsCollectionName: params.purgeManifestsCollectionName,
    });
  } catch (err: any) {
    if (err instanceof PurgeExecutionError && err.code === 'LEGAL_HOLD_ACTIVE') {
      const execSnap = await params.db
        .collection(params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION)
        .doc(params.recordingId.trim())
        .get();
      const execData =
        (typeof execSnap?.data === 'function' ? execSnap.data() : execSnap?.data) as DurablePurgeExecutionRecord;
      const auditRes = await recordPurgeAuditEvent({
        db: params.db,
        eventType: 'PURGE_INTERRUPTED_LEGAL_HOLD',
        execution: execData,
        guardStatus: 'frozen',
        actorOrWorkerId: params.lease.workerId,
        fencingGeneration: params.lease.fencingGeneration,
        categoryCompletionCounts: params.categoryCompletionCounts,
        verifiedResourceCount: params.verifiedResourceCount,
        storageVerificationResult: 'not_reached',
        errorCode: 'LEGAL_HOLD_ACTIVE',
        errorMessage: err.message,
        failureClass: 'legal_hold_blocked',
        now: params.now,
        auditEventsCollectionName: params.auditEventsCollectionName,
      });
      return {
        blockedByLegalHold: true,
        execution: execData,
        auditEvent: auditRes.event,
      };
    }
    throw err;
  }

  const auditRes = await recordPurgeAuditEvent({
    db: params.db,
    eventType: 'PURGE_INTERRUPTED_LEGAL_HOLD',
    execution: transitionResult.execution,
    guardStatus: 'frozen',
    actorOrWorkerId: params.lease.workerId,
    fencingGeneration: params.lease.fencingGeneration,
    categoryCompletionCounts: params.categoryCompletionCounts,
    verifiedResourceCount: params.verifiedResourceCount,
    storageVerificationResult: 'not_reached',
    errorCode: 'LEGAL_HOLD_ACTIVE',
    errorMessage: transitionResult.execution.legalHoldReason ?? 'Active legal hold interrupted cleanup.',
    failureClass: 'legal_hold_blocked',
    now: params.now,
    auditEventsCollectionName: params.auditEventsCollectionName,
  });

  return {
    blockedByLegalHold: true,
    execution: transitionResult.execution,
    auditEvent: auditRes.event,
  };
}
