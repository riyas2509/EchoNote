import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  DurablePurgeExecutionLeaseRecord,
  DurablePurgeExecutionLeaseStatus,
  DurablePurgeExecutionRecord,
  DurablePurgeExecutionState,
  PurgeFailureClass,
  PurgeManifestReference,
  RecordingPurgeCommitLockRecord,
  RecordingPurgeGuardRecord,
  RecordingPurgeGuardStatus,
} from '../types.js';
import {
  assertValidLifecycleId,
  isValidIsoTimestamp,
  isValidLegalHoldRecord,
  isValidLifecycleId,
  isValidPurgeCommitLockRecord,
  isValidPurgeGuardRecord,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from './recordingLifecycleService.js';
import {
  canAdministerRetentionOrLegalHold,
  isPlatformAdminActor,
  resolveActorOrgId,
  resolveRecordOrgId,
  type RetentionActorContext,
} from './retentionPolicyService.js';
import { stripUndefinedFields } from './transcriptStagingFirestoreAdapter.js';
import {
  formatManifestPageId,
  isValidPurgeManifestId,
  isValidPurgeManifestRecord,
  isValidSha256Hex,
  MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT,
  RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION,
  RECORDING_PURGE_MANIFESTS_COLLECTION,
  revalidateExclusionProofs,
  verifyDurableManifestPagesAndChecksum,
} from './recordingPurgeManifestService.js';

export const RECORDING_PURGE_EXECUTIONS_COLLECTION = 'recordingPurgeExecutions';
export const RECORDING_PURGE_LEASES_COLLECTION = 'recordingPurgeLeases';

export const DEFAULT_PURGE_LEASE_DURATION_MS = 60_000;
export const MIN_PURGE_LEASE_DURATION_MS = 1_000;
export const MAX_PURGE_LEASE_DURATION_MS = 3_600_000;

const EXECUTION_ID_REGEX = /^purge_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LEASE_TOKEN_REGEX = /^lease_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const VALID_LEASE_STATUSES = new Set<DurablePurgeExecutionLeaseStatus>(['active', 'released']);

const LEASE_REQUIRED_TRANSITIONS = new Set<string>([
  'frozen->purging',
  'failed->purging',
  'purging->failed',
  'purging->purged',
]);

const VALID_FAILURE_CLASSES = new Set<PurgeFailureClass>([
  'transient_infrastructure',
  'lease_ownership_loss',
  'transaction_contention',
  'invalid_identity',
  'malformed_state',
  'legal_hold_blocked',
  'invalid_manifest',
  'terminal_state',
]);

const VALID_EXECUTION_STATES = new Set<DurablePurgeExecutionState>([
  'frozen',
  'purging',
  'purged',
  'failed',
  'blocked_by_legal_hold',
]);

export const TERMINAL_PURGE_EXECUTION_STATES = new Set<DurablePurgeExecutionState>(['purged']);

export const ALLOWED_PURGE_EXECUTION_TRANSITIONS: Record<
  DurablePurgeExecutionState,
  ReadonlySet<DurablePurgeExecutionState>
> = {
  frozen: new Set(['purging', 'failed', 'blocked_by_legal_hold']),
  purging: new Set(['purged', 'failed', 'blocked_by_legal_hold']),
  failed: new Set(['purging', 'blocked_by_legal_hold']),
  blocked_by_legal_hold: new Set(['frozen']),
  purged: new Set(), // Terminal
};

export type PurgeExecutionErrorCode =
  | 'TRANSACTION_UNAVAILABLE'
  | 'UNAUTHORIZED'
  | 'TENANT_MISMATCH'
  | 'MISSING_AUTHORITATIVE_IDENTITY'
  | 'INVALID_RECORDING_ID'
  | 'INVALID_LIFECYCLE_ID'
  | 'INVALID_EXECUTION_ID'
  | 'INVALID_TIMESTAMP'
  | 'PURGE_GUARD_NOT_FOUND'
  | 'MALFORMED_PURGE_GUARD'
  | 'INCONSISTENT_GUARD_STATE'
  | 'LEGAL_HOLD_AUTHORITY_MISSING'
  | 'MALFORMED_LEGAL_HOLD_AUTHORITY'
  | 'MALFORMED_PURGE_COMMIT_LOCK'
  | 'COMMIT_LOCK_CONFLICT'
  | 'HOLD_GENERATION_MISMATCH'
  | 'EXECUTION_NOT_FOUND'
  | 'MALFORMED_PURGE_EXECUTION'
  | 'GUARD_EXECUTION_STATE_MISMATCH'
  | 'GUARD_EXECUTION_GENERATION_MISMATCH'
  | 'EXECUTION_ID_MISMATCH'
  | 'LIFECYCLE_MISMATCH'
  | 'STALE_EXECUTION_GENERATION'
  | 'INVALID_STATE_TRANSITION'
  | 'TERMINAL_EXECUTION_STATE'
  | 'INVALID_MANIFEST'
  | 'MANIFEST_NOT_SEALED'
  | 'MANIFEST_IMMUTABLE'
  | 'LEGAL_HOLD_ACTIVE'
  | 'INVALID_WORKER_ID'
  | 'INVALID_LEASE_TOKEN'
  | 'INVALID_LEASE_DURATION'
  | 'INVALID_FENCING_GENERATION'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'LEASE_NOT_FOUND'
  | 'MISSING_LEASE_STATE'
  | 'MALFORMED_PURGE_LEASE'
  | 'LEASE_ALREADY_ACTIVE'
  | 'LEASE_NOT_ACTIVE'
  | 'LEASE_EXPIRED'
  | 'LEASE_OWNER_MISMATCH'
  | 'STALE_FENCING_GENERATION'
  | 'LEASE_REQUIRED'
  | 'TRANSIENT_INFRASTRUCTURE_FAILURE';

export class PurgeExecutionError extends Error {
  public readonly code: PurgeExecutionErrorCode;

  constructor(code: PurgeExecutionErrorCode, message: string) {
    super(message);
    this.name = 'PurgeExecutionError';
    this.code = code;
  }
}

export function generatePurgeExecutionId(): string {
  return `purge_${crypto.randomUUID()}`;
}

export function isValidPurgeExecutionId(value: unknown): value is string {
  return typeof value === 'string' && EXECUTION_ID_REGEX.test(value.trim());
}

export function generatePurgeLeaseToken(): string {
  return `lease_${crypto.randomUUID()}`;
}

export function isValidPurgeLeaseToken(value: unknown): value is string {
  return typeof value === 'string' && LEASE_TOKEN_REGEX.test(value.trim());
}

const VALID_MANIFEST_STATUSES = new Set(['none', 'draft', 'sealed']);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveNowStrict(now: Date | string | number | undefined): { nowMs: number; nowIso: string } {
  const date = now !== undefined ? new Date(now) : new Date();
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new PurgeExecutionError('INVALID_TIMESTAMP', 'Invalid timestamp supplied for purge execution.');
  }
  return { nowMs: ms, nowIso: date.toISOString() };
}

function resolveNowIso(now: Date | string | number | undefined): string {
  return resolveNowStrict(now).nowIso;
}

function resolveLeaseDurationMs(leaseDurationMs: number | undefined): number {
  if (leaseDurationMs === undefined) {
    return DEFAULT_PURGE_LEASE_DURATION_MS;
  }
  if (
    typeof leaseDurationMs !== 'number' ||
    !Number.isFinite(leaseDurationMs) ||
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < MIN_PURGE_LEASE_DURATION_MS ||
    leaseDurationMs > MAX_PURGE_LEASE_DURATION_MS
  ) {
    throw new PurgeExecutionError(
      'INVALID_LEASE_DURATION',
      `Invalid leaseDurationMs: must be an integer between ${MIN_PURGE_LEASE_DURATION_MS} and ${MAX_PURGE_LEASE_DURATION_MS}.`
    );
  }
  return leaseDurationMs;
}

function resolveCleanWorkerId(workerId: unknown): string {
  if (!isNonEmptyString(workerId)) {
    throw new PurgeExecutionError('INVALID_WORKER_ID', 'Valid non-empty workerId is required for lease operations.');
  }
  return workerId.trim();
}

function resolveCleanIdempotencyKey(idempotencyKey: unknown): string | null {
  if (idempotencyKey === undefined || idempotencyKey === null) {
    return null;
  }
  if (!isNonEmptyString(idempotencyKey)) {
    throw new PurgeExecutionError('INVALID_IDEMPOTENCY_KEY', 'If provided, idempotencyKey must be a non-empty string.');
  }
  return idempotencyKey.trim();
}

export function isSealedManifestReference(
  manifest: unknown
): manifest is PurgeManifestReference {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return false;
  }
  const m = manifest as Record<string, unknown>;
  if (!isNonEmptyString(m.manifestId)) return false;
  if (m.status !== 'sealed') return false;
  if (!isValidIsoTimestamp(m.sealedAt)) return false;
  if (!isNonEmptyString(m.sealedBy)) return false;
  if (m.checksum !== undefined && m.checksum !== null && !isValidSha256Hex(m.checksum)) {
    return false;
  }
  if (
    m.totalResourceCount !== undefined &&
    m.totalResourceCount !== null &&
    (typeof m.totalResourceCount !== 'number' || !Number.isInteger(m.totalResourceCount) || m.totalResourceCount < 0)
  ) {
    return false;
  }
  return true;
}

export function isValidManifestReferenceStructure(
  manifest: unknown
): manifest is PurgeManifestReference {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return false;
  }
  const m = manifest as Record<string, unknown>;
  if (!isNonEmptyString(m.manifestId)) return false;
  if (typeof m.status !== 'string' || !VALID_MANIFEST_STATUSES.has(m.status)) return false;
  if (m.status === 'sealed') {
    return isSealedManifestReference(m);
  }
  if (m.sealedAt !== undefined && m.sealedAt !== null && !isValidIsoTimestamp(m.sealedAt)) {
    return false;
  }
  if (m.sealedBy !== undefined && m.sealedBy !== null && !isNonEmptyString(m.sealedBy)) {
    return false;
  }
  if (m.checksum !== undefined && m.checksum !== null && !isValidSha256Hex(m.checksum)) {
    return false;
  }
  if (
    m.totalResourceCount !== undefined &&
    m.totalResourceCount !== null &&
    (typeof m.totalResourceCount !== 'number' || !Number.isInteger(m.totalResourceCount) || m.totalResourceCount < 0)
  ) {
    return false;
  }
  return true;
}

function manifestsMatch(a: PurgeManifestReference, b: PurgeManifestReference): boolean {
  return (
    a.manifestId.trim() === b.manifestId.trim() &&
    a.status === b.status &&
    (a.sealedAt ?? null) === (b.sealedAt ?? null) &&
    (a.sealedBy ?? null) === (b.sealedBy ?? null) &&
    (a.checksum ?? null) === (b.checksum ?? null) &&
    (a.totalResourceCount ?? null) === (b.totalResourceCount ?? null) &&
    (a.purgeEligible ?? null) === (b.purgeEligible ?? null)
  );
}

export function isValidPurgeExecutionRecord(
  record: unknown,
  expectedRecordingId?: string
): record is DurablePurgeExecutionRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const r = record as Record<string, unknown>;
  if (!isValidPurgeExecutionId(r.executionId)) return false;
  if (!isNonEmptyString(r.recordingId)) return false;
  if (expectedRecordingId && r.recordingId !== expectedRecordingId) return false;
  if (!isValidLifecycleId(r.lifecycleId)) return false;
  if (!isNonEmptyString(r.ownerUserId)) return false;
  if (r.organizationId !== null && !isNonEmptyString(r.organizationId)) return false;
  if (typeof r.state !== 'string' || !VALID_EXECUTION_STATES.has(r.state as DurablePurgeExecutionState)) {
    return false;
  }
  if (typeof r.generation !== 'number' || !Number.isInteger(r.generation) || r.generation < 1) {
    return false;
  }
  if (!isNonEmptyString(r.initiatedBy)) return false;
  if (r.authorizedMode !== 'manual' && r.authorizedMode !== 'automatic_retention') return false;
  if (typeof r.legalHoldBlocked !== 'boolean') return false;

  if (!isValidIsoTimestamp(r.createdAt)) return false;
  if (!isValidIsoTimestamp(r.updatedAt)) return false;
  if (Date.parse(r.updatedAt) < Date.parse(r.createdAt)) return false;

  // Legal-hold consistency
  if (r.state === 'blocked_by_legal_hold') {
    if (r.legalHoldBlocked !== true) return false;
    if (!isNonEmptyString(r.legalHoldReason)) return false;
    if (!isValidIsoTimestamp(r.legalHoldObservedAt)) return false;
  } else {
    if (r.legalHoldBlocked !== false) return false;
  }

  // Manifest structure & state invariants
  if (r.manifest !== undefined && r.manifest !== null) {
    if (!isValidManifestReferenceStructure(r.manifest)) return false;
  }
  if (r.state === 'purging' || r.state === 'purged') {
    if (!isSealedManifestReference(r.manifest)) return false;
  }

  // State-dependent timestamps
  if (r.purgingStartedAt !== undefined && r.purgingStartedAt !== null) {
    if (!isValidIsoTimestamp(r.purgingStartedAt)) return false;
  }
  if (r.state === 'purging' && !isValidIsoTimestamp(r.purgingStartedAt)) {
    return false;
  }

  if (r.completedAt !== undefined && r.completedAt !== null) {
    if (!isValidIsoTimestamp(r.completedAt)) return false;
    if (r.state !== 'purged') return false;
  }
  if (r.state === 'purged' && !isValidIsoTimestamp(r.completedAt)) {
    return false;
  }

  // Failure diagnostics
  if (r.lastErrorCode !== undefined && r.lastErrorCode !== null && !isNonEmptyString(r.lastErrorCode)) {
    return false;
  }
  if (r.lastErrorMessage !== undefined && r.lastErrorMessage !== null && !isNonEmptyString(r.lastErrorMessage)) {
    return false;
  }
  if (
    r.lastFailureClass !== undefined &&
    r.lastFailureClass !== null &&
    (typeof r.lastFailureClass !== 'string' || !VALID_FAILURE_CLASSES.has(r.lastFailureClass as PurgeFailureClass))
  ) {
    return false;
  }
  if (
    r.lastFailureRetryable !== undefined &&
    r.lastFailureRetryable !== null &&
    typeof r.lastFailureRetryable !== 'boolean'
  ) {
    return false;
  }
  if (r.state === 'failed') {
    if (!isNonEmptyString(r.lastErrorCode) || !isNonEmptyString(r.lastErrorMessage)) {
      return false;
    }
  }

  return true;
}

export function isValidPurgeExecutionLeaseRecord(
  record: unknown,
  expectedRecordingId?: string
): record is DurablePurgeExecutionLeaseRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const r = record as Record<string, unknown>;
  if (!isNonEmptyString(r.recordingId)) return false;
  if (expectedRecordingId && r.recordingId !== expectedRecordingId) return false;
  if (!isValidPurgeExecutionId(r.executionId)) return false;
  if (!isValidLifecycleId(r.lifecycleId)) return false;
  if (!isNonEmptyString(r.ownerUserId)) return false;
  if (r.organizationId !== null && !isNonEmptyString(r.organizationId)) return false;
  if (!isNonEmptyString(r.leaseOwnerId)) return false;
  if (!isValidPurgeLeaseToken(r.leaseToken)) return false;
  if (
    typeof r.fencingGeneration !== 'number' ||
    !Number.isInteger(r.fencingGeneration) ||
    r.fencingGeneration < 1
  ) {
    return false;
  }
  if (typeof r.status !== 'string' || !VALID_LEASE_STATUSES.has(r.status as DurablePurgeExecutionLeaseStatus)) {
    return false;
  }
  if (!isValidIsoTimestamp(r.acquiredAt)) return false;
  if (!isValidIsoTimestamp(r.lastHeartbeatAt)) return false;
  if (!isValidIsoTimestamp(r.expiresAt)) return false;
  if (!isValidIsoTimestamp(r.updatedAt)) return false;

  const acquiredMs = Date.parse(r.acquiredAt);
  const heartbeatMs = Date.parse(r.lastHeartbeatAt);
  const expiresMs = Date.parse(r.expiresAt);
  const updatedMs = Date.parse(r.updatedAt);

  if (heartbeatMs < acquiredMs) return false;
  if (expiresMs <= acquiredMs) return false;
  if (expiresMs < heartbeatMs) return false;
  if (updatedMs < acquiredMs) return false;

  if (r.status === 'released') {
    if (!isValidIsoTimestamp(r.releasedAt)) return false;
    if (Date.parse(r.releasedAt) < acquiredMs) return false;
  } else {
    if (r.releasedAt !== undefined && r.releasedAt !== null) return false;
  }

  if (
    r.lastIdempotencyKey !== undefined &&
    r.lastIdempotencyKey !== null &&
    !isNonEmptyString(r.lastIdempotencyKey)
  ) {
    return false;
  }

  return true;
}

export interface ClassifiedPurgeFailure {
  failureClass: PurgeFailureClass;
  retryable: boolean;
  code: string;
}

const LEASE_OWNERSHIP_LOSS_CODES = new Set<string>([
  'LEASE_EXPIRED',
  'LEASE_ALREADY_ACTIVE',
  'LEASE_NOT_ACTIVE',
  'INVALID_LEASE_TOKEN',
  'LEASE_OWNER_MISMATCH',
  'STALE_FENCING_GENERATION',
  'LEASE_REQUIRED',
  'LEASE_NOT_FOUND',
  'MISSING_LEASE_STATE',
]);

const INVALID_IDENTITY_CODES = new Set<string>([
  'UNAUTHORIZED',
  'TENANT_MISMATCH',
  'MISSING_AUTHORITATIVE_IDENTITY',
  'INVALID_RECORDING_ID',
  'INVALID_LIFECYCLE_ID',
  'INVALID_EXECUTION_ID',
  'EXECUTION_ID_MISMATCH',
  'LIFECYCLE_MISMATCH',
  'INVALID_WORKER_ID',
  'INVALID_FENCING_GENERATION',
  'INVALID_LEASE_DURATION',
  'INVALID_IDEMPOTENCY_KEY',
  'INVALID_TIMESTAMP',
]);

const MALFORMED_STATE_CODES = new Set<string>([
  'PURGE_GUARD_NOT_FOUND',
  'MALFORMED_PURGE_GUARD',
  'INCONSISTENT_GUARD_STATE',
  'LEGAL_HOLD_AUTHORITY_MISSING',
  'MALFORMED_LEGAL_HOLD_AUTHORITY',
  'EXECUTION_NOT_FOUND',
  'MALFORMED_PURGE_EXECUTION',
  'MALFORMED_PURGE_LEASE',
  'GUARD_EXECUTION_STATE_MISMATCH',
  'GUARD_EXECUTION_GENERATION_MISMATCH',
]);

const INVALID_MANIFEST_CODES = new Set<string>([
  'INVALID_MANIFEST',
  'MANIFEST_NOT_SEALED',
  'MANIFEST_IMMUTABLE',
]);

const TERMINAL_OR_STATE_CODES = new Set<string>([
  'TERMINAL_EXECUTION_STATE',
  'INVALID_STATE_TRANSITION',
  'STALE_EXECUTION_GENERATION',
]);

const CONTENTION_ERROR_CODES = new Set<string>([
  'ABORTED',
  'FAILED_PRECONDITION',
  'TRANSACTION_CONTENTION',
]);

const TRANSIENT_INFRA_CODES = new Set<string>([
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
  'RESOURCE_EXHAUSTED',
  'INTERNAL',
  'TRANSIENT_INFRASTRUCTURE_FAILURE',
  'TRANSACTION_UNAVAILABLE',
]);

/**
 * Classifies a purge execution error into a deterministic failure class and retryability.
 * Never converts authorization, identity, malformed-state, manifest, or legal-hold failures into retryable failures.
 */
export function classifyPurgeExecutionError(error: unknown): ClassifiedPurgeFailure {
  if (error instanceof PurgeExecutionError) {
    const code = error.code;
    if (code === 'LEGAL_HOLD_ACTIVE') {
      return { failureClass: 'legal_hold_blocked', retryable: false, code };
    }
    if (LEASE_OWNERSHIP_LOSS_CODES.has(code)) {
      return { failureClass: 'lease_ownership_loss', retryable: false, code };
    }
    if (INVALID_IDENTITY_CODES.has(code)) {
      return { failureClass: 'invalid_identity', retryable: false, code };
    }
    if (MALFORMED_STATE_CODES.has(code)) {
      return { failureClass: 'malformed_state', retryable: false, code };
    }
    if (INVALID_MANIFEST_CODES.has(code)) {
      return { failureClass: 'invalid_manifest', retryable: false, code };
    }
    if (TERMINAL_OR_STATE_CODES.has(code)) {
      return { failureClass: 'terminal_state', retryable: false, code };
    }
    if (code === 'TRANSIENT_INFRASTRUCTURE_FAILURE' || code === 'TRANSACTION_UNAVAILABLE') {
      return { failureClass: 'transient_infrastructure', retryable: true, code };
    }
    return { failureClass: 'malformed_state', retryable: false, code };
  }

  const rawCode =
    error && typeof error === 'object' && 'code' in error && (error as any).code !== undefined
      ? String((error as any).code).toUpperCase()
      : 'UNKNOWN_ERROR';

  if (CONTENTION_ERROR_CODES.has(rawCode) || rawCode === '10') {
    return { failureClass: 'transaction_contention', retryable: true, code: rawCode };
  }
  if (TRANSIENT_INFRA_CODES.has(rawCode) || rawCode === '14' || rawCode === '4') {
    return { failureClass: 'transient_infrastructure', retryable: true, code: rawCode };
  }
  return { failureClass: 'transient_infrastructure', retryable: true, code: rawCode };
}

function assertPurgeActorAuthorized(params: {
  actor: RetentionActorContext | null | undefined;
  organizationId: string | null;
  ownerUserId: string;
  authorizedMode: 'manual' | 'automatic_retention';
}): void {
  const { actor, organizationId, ownerUserId, authorizedMode } = params;
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new PurgeExecutionError('UNAUTHORIZED', 'Authenticated actor is required for purge execution.');
  }

  if (isPlatformAdminActor(actor)) {
    return;
  }

  const actorOrgId = resolveActorOrgId(actor);
  if (organizationId && actorOrgId !== organizationId) {
    throw new PurgeExecutionError(
      'TENANT_MISMATCH',
      `Actor organization "${actorOrgId ?? 'none'}" does not match recording organization "${organizationId}".`
    );
  }

  if (authorizedMode === 'automatic_retention') {
    if (!canAdministerRetentionOrLegalHold(actor, organizationId)) {
      throw new PurgeExecutionError(
        'UNAUTHORIZED',
        'Automatic retention purge execution requires organization owner, org_admin, or platform_admin.'
      );
    }
    return;
  }

  const isGovernanceAdmin = canAdministerRetentionOrLegalHold(actor, organizationId);
  const isPersonalOwner = !organizationId && actor.uid === ownerUserId;
  if (!isGovernanceAdmin && !isPersonalOwner) {
    throw new PurgeExecutionError(
      'UNAUTHORIZED',
      'Actor is not authorized to execute or manage purge for this recording.'
    );
  }
}

function mapExecutionStateToGuardStatus(state: DurablePurgeExecutionState): RecordingPurgeGuardStatus {
  if (state === 'purging') return 'purging';
  if (state === 'purged') return 'purged';
  return 'frozen';
}

export interface InitializeDurablePurgeExecutionParams {
  db: any;
  recordingId: string;
  expectedLifecycleId?: string;
  actor: RetentionActorContext;
  authorizedMode: 'manual' | 'automatic_retention';
  /** @deprecated Untrusted hint only; rejected if it disagrees with authoritative persisted identity. */
  ownerUserId?: string;
  /** @deprecated Untrusted hint only; rejected if it disagrees with authoritative persisted identity. */
  organizationId?: string | null;
  manifest?: PurgeManifestReference | null;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
  requireDurableManifest?: boolean;
  onAfterReadsBeforeTransitionCommit?: () => Promise<void>;
  /** @internal Test-only baseline override, ignored unless ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE=1 */
  unresolvedBaselineOverrideForTest?: readonly string[];
}

export interface InitializeDurablePurgeExecutionResult {
  created: boolean;
  idempotent: boolean;
  execution: DurablePurgeExecutionRecord;
}

function resolveAuthoritativeExecutionIdentity(params: {
  cleanRecordingId: string;
  guardData: RecordingPurgeGuardRecord;
  recData: Partial<AudioToTextRecord> | null;
  holdData: any;
  existingExec: DurablePurgeExecutionRecord | null;
}): { ownerUserId: string; organizationId: string | null } {
  const { cleanRecordingId, guardData, recData, holdData, existingExec } = params;

  const ownerCandidates: string[] = [];
  if (isNonEmptyString(guardData.ownerUserId)) {
    ownerCandidates.push(guardData.ownerUserId.trim());
  }
  if (holdData && isNonEmptyString(holdData.ownerUserId)) {
    ownerCandidates.push(holdData.ownerUserId.trim());
  }
  if (recData && isNonEmptyString(recData.userId)) {
    ownerCandidates.push(recData.userId.trim());
  }
  if (existingExec && isNonEmptyString(existingExec.ownerUserId)) {
    ownerCandidates.push(existingExec.ownerUserId.trim());
  }

  if (ownerCandidates.length === 0) {
    throw new PurgeExecutionError(
      'MISSING_AUTHORITATIVE_IDENTITY',
      `Cannot resolve authoritative ownerUserId for "${cleanRecordingId}" (do not infer from frozenBy).`
    );
  }
  const ownerUserId = ownerCandidates[0];
  if (ownerCandidates.some((o) => o !== ownerUserId)) {
    throw new PurgeExecutionError(
      'TENANT_MISMATCH',
      `Conflicting ownerUserId across durable records for "${cleanRecordingId}".`
    );
  }

  const orgCandidates: (string | null)[] = [];
  if (guardData.organizationId !== undefined) {
    orgCandidates.push(guardData.organizationId ?? null);
  }
  if (holdData && holdData.organizationId !== undefined) {
    orgCandidates.push(holdData.organizationId ?? null);
  }
  if (recData) {
    orgCandidates.push(
      resolveRecordOrgId({
        id: cleanRecordingId,
        organizationId: recData.organizationId,
        orgId: (recData as any).orgId,
      })
    );
  }
  if (existingExec) {
    orgCandidates.push(existingExec.organizationId ?? null);
  }

  if (orgCandidates.length === 0) {
    throw new PurgeExecutionError(
      'MISSING_AUTHORITATIVE_IDENTITY',
      `Cannot resolve authoritative organizationId for "${cleanRecordingId}".`
    );
  }
  const organizationId = orgCandidates[0];
  if (orgCandidates.some((o) => o !== organizationId)) {
    throw new PurgeExecutionError(
      'TENANT_MISMATCH',
      `Conflicting organizationId across durable records for "${cleanRecordingId}".`
    );
  }

  return { ownerUserId, organizationId };
}

function resolveAuthoritativeLegalHoldState(params: {
  cleanRecordingId: string;
  authoritativeLifecycleId: string;
  authoritativeOwnerUserId: string;
  authoritativeOrgId: string | null;
  holdSnap: any;
  recData: Partial<AudioToTextRecord> | null;
}): { active: boolean; reason: string | null; generation: number } {
  const {
    cleanRecordingId,
    authoritativeLifecycleId,
    authoritativeOwnerUserId,
    authoritativeOrgId,
    holdSnap,
    recData,
  } = params;

  if (!holdSnap || !holdSnap.exists) {
    throw new PurgeExecutionError(
      'LEGAL_HOLD_AUTHORITY_MISSING',
      `Authoritative durable legal-hold record for "${cleanRecordingId}" is missing; failing closed.`
    );
  }

  const holdData = typeof holdSnap.data === 'function' ? holdSnap.data() : holdSnap.data;
  if (!isValidLegalHoldRecord(holdData, cleanRecordingId)) {
    throw new PurgeExecutionError(
      'MALFORMED_LEGAL_HOLD_AUTHORITY',
      `Authoritative durable legal-hold record for "${cleanRecordingId}" is malformed; failing closed.`
    );
  }
  if (holdData.lifecycleId !== authoritativeLifecycleId) {
    throw new PurgeExecutionError(
      'LIFECYCLE_MISMATCH',
      `Legal-hold record for "${cleanRecordingId}" is bound to lifecycle "${holdData.lifecycleId}", not "${authoritativeLifecycleId}".`
    );
  }
  if (
    holdData.ownerUserId !== authoritativeOwnerUserId ||
    (holdData.organizationId ?? null) !== authoritativeOrgId
  ) {
    throw new PurgeExecutionError(
      'TENANT_MISMATCH',
      `Legal-hold record identity for "${cleanRecordingId}" disagrees with authoritative recording identity.`
    );
  }

  const active = holdData.held === true || recData?.legalHold === true;
  const reason =
    (holdData.held ? holdData.reason ?? null : null) ??
    (recData?.legalHold === true ? recData?.legalHoldReason ?? null : null);

  return { active, reason, generation: holdData.generation };
}

function assertGuardAndExecutionConsistent(
  guard: RecordingPurgeGuardRecord,
  exec: DurablePurgeExecutionRecord
): void {
  if (guard.lifecycleId !== exec.lifecycleId) {
    throw new PurgeExecutionError(
      'LIFECYCLE_MISMATCH',
      `Guard lifecycleId "${guard.lifecycleId}" disagrees with execution lifecycleId "${exec.lifecycleId}".`
    );
  }
  if (guard.ownerUserId !== undefined && guard.ownerUserId !== exec.ownerUserId) {
    throw new PurgeExecutionError(
      'TENANT_MISMATCH',
      `Guard ownerUserId "${guard.ownerUserId}" disagrees with execution ownerUserId "${exec.ownerUserId}".`
    );
  }
  if (
    guard.organizationId !== undefined &&
    (guard.organizationId ?? null) !== (exec.organizationId ?? null)
  ) {
    throw new PurgeExecutionError(
      'TENANT_MISMATCH',
      `Guard organizationId "${guard.organizationId ?? 'null'}" disagrees with execution organizationId "${exec.organizationId ?? 'null'}".`
    );
  }

  const expectedGuardStatus = mapExecutionStateToGuardStatus(exec.state);
  if (guard.status !== expectedGuardStatus) {
    throw new PurgeExecutionError(
      'GUARD_EXECUTION_STATE_MISMATCH',
      `Contradictory guard/execution state for "${exec.recordingId}": guard.status="${guard.status}", execution.state="${exec.state}".`
    );
  }

  if (guard.generation !== exec.generation) {
    throw new PurgeExecutionError(
      'GUARD_EXECUTION_GENERATION_MISMATCH',
      `Guard generation ${guard.generation} disagrees with execution generation ${exec.generation} for "${exec.recordingId}".`
    );
  }
}

/**
 * Transactionally initializes a durable purge execution record bound to an existing
 * `recordingPurgeGuards/{recordingId}`, `recordingLegalHolds/{recordingId}`, and immutable `lifecycleId`.
 */
export async function initializeDurablePurgeExecution(
  params: InitializeDurablePurgeExecutionParams
): Promise<InitializeDurablePurgeExecutionResult> {
  const { db, recordingId, expectedLifecycleId, actor, authorizedMode } = params;

  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeExecutionError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeExecutionError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }

  let cleanExpectedLifecycleId: string | undefined;
  if (expectedLifecycleId !== undefined) {
    if (!isValidLifecycleId(expectedLifecycleId)) {
      throw new PurgeExecutionError(
        'INVALID_LIFECYCLE_ID',
        `Invalid expectedLifecycleId "${String(expectedLifecycleId)}".`
      );
    }
    cleanExpectedLifecycleId = expectedLifecycleId.trim();
  }

  if (params.manifest !== undefined && params.manifest !== null) {
    if (!isValidManifestReferenceStructure(params.manifest)) {
      throw new PurgeExecutionError('INVALID_MANIFEST', 'Provided manifest reference is malformed.');
    }
  }

  const nowIso = resolveNowIso(params.now);

  const recordingsColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const execsColl = params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION;
  const holdsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const execRef = db.collection(execsColl).doc(cleanRecordingId);
  const holdRef = db.collection(holdsColl).doc(cleanRecordingId);

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, holdSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(execRef),
      tx.get(holdRef),
    ]);

    if (!guardSnap || !guardSnap.exists) {
      throw new PurgeExecutionError(
        'PURGE_GUARD_NOT_FOUND',
        `Cannot initialize purge execution for "${cleanRecordingId}": durable deletion guard does not exist.`
      );
    }

    const guardData =
      typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
    if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_GUARD',
        `Deletion guard for "${cleanRecordingId}" is malformed.`
      );
    }

    const authoritativeLifecycleId = assertValidLifecycleId(
      guardData.lifecycleId,
      `purge guard "${cleanRecordingId}"`
    );

    if (cleanExpectedLifecycleId && cleanExpectedLifecycleId !== authoritativeLifecycleId) {
      throw new PurgeExecutionError(
        'LIFECYCLE_MISMATCH',
        `Expected lifecycleId "${cleanExpectedLifecycleId}" does not match guard lifecycleId "${authoritativeLifecycleId}".`
      );
    }

    const recData =
      recSnap && recSnap.exists
        ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
        : null;

    if (recData?.lifecycleId && recData.lifecycleId !== authoritativeLifecycleId) {
      throw new PurgeExecutionError(
        'LIFECYCLE_MISMATCH',
        `Recording "${cleanRecordingId}" lifecycleId "${recData.lifecycleId}" disagrees with guard "${authoritativeLifecycleId}".`
      );
    }

    let existingExec: DurablePurgeExecutionRecord | null = null;
    if (execSnap && execSnap.exists) {
      const existingRaw =
        typeof execSnap.data === 'function' ? execSnap.data() : execSnap.data;
      if (!isValidPurgeExecutionRecord(existingRaw, cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_EXECUTION',
          `Existing purge execution record for "${cleanRecordingId}" is malformed.`
        );
      }
      if (existingRaw.lifecycleId !== authoritativeLifecycleId) {
        throw new PurgeExecutionError(
          'LIFECYCLE_MISMATCH',
          `Existing purge execution for "${cleanRecordingId}" is bound to lifecycle "${existingRaw.lifecycleId}", not "${authoritativeLifecycleId}".`
        );
      }
      existingExec = existingRaw;
    }

    const holdRaw =
      holdSnap && holdSnap.exists
        ? typeof holdSnap.data === 'function'
          ? holdSnap.data()
          : holdSnap.data
        : null;

    const { ownerUserId: authoritativeOwnerUserId, organizationId: authoritativeOrgId } =
      resolveAuthoritativeExecutionIdentity({
        cleanRecordingId,
        guardData,
        recData,
        holdData: holdRaw && isValidLegalHoldRecord(holdRaw, cleanRecordingId) ? holdRaw : null,
        existingExec,
      });

    // Never accept caller-supplied ownerUserId or organizationId as authoritative;
    // reject explicit conflicting parameters.
    if (
      params.ownerUserId !== undefined &&
      params.ownerUserId.trim() !== authoritativeOwnerUserId
    ) {
      throw new PurgeExecutionError(
        'TENANT_MISMATCH',
        `Caller-supplied ownerUserId "${params.ownerUserId}" does not match authoritative ownerUserId "${authoritativeOwnerUserId}".`
      );
    }
    if (
      params.organizationId !== undefined &&
      (params.organizationId ?? null) !== authoritativeOrgId
    ) {
      throw new PurgeExecutionError(
        'TENANT_MISMATCH',
        `Caller-supplied organizationId "${params.organizationId ?? 'null'}" does not match authoritative organizationId "${authoritativeOrgId ?? 'null'}".`
      );
    }

    assertPurgeActorAuthorized({
      actor,
      organizationId: authoritativeOrgId,
      ownerUserId: authoritativeOwnerUserId,
      authorizedMode,
    });

    const legalHoldState = resolveAuthoritativeLegalHoldState({
      cleanRecordingId,
      authoritativeLifecycleId,
      authoritativeOwnerUserId,
      authoritativeOrgId,
      holdSnap,
      recData,
    });

    if (existingExec) {
      assertGuardAndExecutionConsistent(guardData, existingExec);
      return {
        created: false,
        idempotent: true,
        execution: existingExec,
      };
    }

    // Never initialize 'purging' or 'purged' from guard status alone without authoritative execution evidence.
    if (guardData.status === 'purging' || guardData.status === 'purged') {
      throw new PurgeExecutionError(
        'INCONSISTENT_GUARD_STATE',
        `Cannot initialize purge execution for "${cleanRecordingId}": guard is in "${guardData.status}" state without an authoritative execution record.`
      );
    }

    const initialState: DurablePurgeExecutionState = legalHoldState.active
      ? 'blocked_by_legal_hold'
      : 'frozen';

    const newExec: DurablePurgeExecutionRecord = stripUndefinedFields({
      executionId: generatePurgeExecutionId(),
      recordingId: cleanRecordingId,
      lifecycleId: authoritativeLifecycleId,
      organizationId: authoritativeOrgId,
      ownerUserId: authoritativeOwnerUserId,
      state: initialState,
      generation: 1,
      initiatedBy: actor.uid.trim(),
      authorizedMode,
      legalHoldBlocked: legalHoldState.active,
      ...(legalHoldState.active
        ? {
            legalHoldReason: legalHoldState.reason ?? 'Active legal hold on recording.',
            legalHoldObservedAt: nowIso,
          }
        : {}),
      ...(params.manifest ? { manifest: params.manifest } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    if (!isValidPurgeExecutionRecord(newExec, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_EXECUTION',
        `Constructed purge execution record for "${cleanRecordingId}" failed runtime validation.`
      );
    }

    tx.set(execRef, newExec);

    return {
      created: true,
      idempotent: false,
      execution: newExec,
    };
  });
}

export interface PurgeExecutionLeaseCredentials {
  workerId: string;
  leaseToken: string;
  fencingGeneration: number;
}

export interface TransitionDurablePurgeExecutionParams {
  db: any;
  recordingId: string;
  executionId: string;
  expectedLifecycleId: string;
  expectedGeneration: number;
  expectedHoldGeneration?: number;
  targetState: DurablePurgeExecutionState;
  actor: RetentionActorContext;
  lease?: PurgeExecutionLeaseCredentials;
  requireLease?: boolean;
  manifest?: PurgeManifestReference | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  failureClass?: PurgeFailureClass | null;
  failureRetryable?: boolean | null;
  legalHoldReason?: string | null;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  purgeLeasesCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeCommitLocksCollectionName?: string;
  purgeManifestsCollectionName?: string;
  requireDurableManifest?: boolean;
  onAfterReadsBeforeTransitionCommit?: () => Promise<void>;
  /** @internal Test-only baseline override, ignored unless ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE=1 */
  unresolvedBaselineOverrideForTest?: readonly string[];
}

export interface TransitionDurablePurgeExecutionResult {
  transitioned: boolean;
  blockedByLegalHold: boolean;
  execution: DurablePurgeExecutionRecord;
}

/**
 * Atomically transitions a durable purge execution record and synchronizes
 * `recordingPurgeGuards/{recordingId}` in the same Firestore transaction.
 *
 * Enforces:
 * - Actor authorization.
 * - Exact `recordingId`, `executionId`, `lifecycleId`, and `expectedGeneration` match.
 * - Explicit state machine transition rules (`purged` is terminal; `failed` is resumable).
 * - Sealed manifest requirement for `purging` and `purged`.
 * - Fail-closed legal-hold enforcement (persists `blocked_by_legal_hold` when hold is newly observed
 *   during transition to `purging`/`purged`, and rejects subsequent destructive transitions).
 */
export async function transitionDurablePurgeExecution(
  params: TransitionDurablePurgeExecutionParams
): Promise<TransitionDurablePurgeExecutionResult> {
  const {
    db,
    recordingId,
    executionId,
    expectedLifecycleId,
    expectedGeneration,
    targetState,
    actor,
  } = params;

  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeExecutionError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeExecutionError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }
  if (!isValidPurgeExecutionId(executionId)) {
    throw new PurgeExecutionError('INVALID_EXECUTION_ID', 'Valid purge executionId is required.');
  }
  if (!isValidLifecycleId(expectedLifecycleId)) {
    throw new PurgeExecutionError('INVALID_LIFECYCLE_ID', 'Valid UUIDv4 expectedLifecycleId is required.');
  }
  if (!VALID_EXECUTION_STATES.has(targetState)) {
    throw new PurgeExecutionError(
      'INVALID_STATE_TRANSITION',
      `Invalid target purge execution state "${String(targetState)}".`
    );
  }

  if (params.manifest !== undefined && params.manifest !== null) {
    if (!isValidManifestReferenceStructure(params.manifest)) {
      throw new PurgeExecutionError('INVALID_MANIFEST', 'Provided manifest reference is malformed.');
    }
  }

  const { nowMs, nowIso } = resolveNowStrict(params.now);

  let leaseCredentials: { workerId: string; leaseToken: string; fencingGeneration: number } | null = null;
  if (params.lease !== undefined) {
    const cleanWorker = resolveCleanWorkerId(params.lease.workerId);
    if (!isValidPurgeLeaseToken(params.lease.leaseToken)) {
      throw new PurgeExecutionError('INVALID_LEASE_TOKEN', 'Valid leaseToken is required.');
    }
    if (
      typeof params.lease.fencingGeneration !== 'number' ||
      !Number.isInteger(params.lease.fencingGeneration) ||
      params.lease.fencingGeneration < 1
    ) {
      throw new PurgeExecutionError(
        'INVALID_FENCING_GENERATION',
        'Valid positive integer fencingGeneration is required.'
      );
    }
    leaseCredentials = {
      workerId: cleanWorker,
      leaseToken: params.lease.leaseToken.trim(),
      fencingGeneration: params.lease.fencingGeneration,
    };
  } else if (params.requireLease === true) {
    throw new PurgeExecutionError(
      'LEASE_REQUIRED',
      'Active lease credentials are required for this purge execution transition.'
    );
  }

  const recordingsColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const execsColl = params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION;
  const leasesColl = params.purgeLeasesCollectionName || RECORDING_PURGE_LEASES_COLLECTION;
  const holdsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;
  const commitLocksColl =
    params.purgeCommitLocksCollectionName || RECORDING_PURGE_COMMIT_LOCKS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const execRef = db.collection(execsColl).doc(cleanRecordingId);
  const leaseRef = db.collection(leasesColl).doc(cleanRecordingId);
  const holdRef = db.collection(holdsColl).doc(cleanRecordingId);
  const commitLockRef = db.collection(commitLocksColl).doc(cleanRecordingId);

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, holdSnap, leaseSnap, commitLockSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(execRef),
      tx.get(holdRef),
      tx.get(leaseRef),
      tx.get(commitLockRef),
    ]);

    if (!guardSnap || !guardSnap.exists) {
      throw new PurgeExecutionError(
        'PURGE_GUARD_NOT_FOUND',
        `Durable deletion guard for "${cleanRecordingId}" not found.`
      );
    }
    const guardData =
      typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
    if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_GUARD',
        `Deletion guard for "${cleanRecordingId}" is malformed.`
      );
    }

    if (!execSnap || !execSnap.exists) {
      throw new PurgeExecutionError(
        'EXECUTION_NOT_FOUND',
        `Durable purge execution record for "${cleanRecordingId}" not found.`
      );
    }
    const execData =
      typeof execSnap.data === 'function' ? execSnap.data() : execSnap.data;
    if (!isValidPurgeExecutionRecord(execData, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_EXECUTION',
        `Durable purge execution record for "${cleanRecordingId}" is malformed.`
      );
    }

    if (execData.executionId !== executionId.trim()) {
      throw new PurgeExecutionError(
        'EXECUTION_ID_MISMATCH',
        `Execution ID "${executionId}" does not match authoritative "${execData.executionId}".`
      );
    }
    if (
      execData.lifecycleId !== expectedLifecycleId.trim() ||
      guardData.lifecycleId !== expectedLifecycleId.trim()
    ) {
      throw new PurgeExecutionError(
        'LIFECYCLE_MISMATCH',
        `Lifecycle mismatch for "${cleanRecordingId}": expected "${expectedLifecycleId.trim()}", execution="${execData.lifecycleId}", guard="${guardData.lifecycleId}".`
      );
    }
    if (execData.generation !== expectedGeneration) {
      throw new PurgeExecutionError(
        'STALE_EXECUTION_GENERATION',
        `Stale purge execution generation ${expectedGeneration}; current generation is ${execData.generation}.`
      );
    }

    assertGuardAndExecutionConsistent(guardData, execData);

    assertPurgeActorAuthorized({
      actor,
      organizationId: execData.organizationId,
      ownerUserId: execData.ownerUserId,
      authorizedMode: execData.authorizedMode,
    });

    if (TERMINAL_PURGE_EXECUTION_STATES.has(execData.state)) {
      throw new PurgeExecutionError(
        'TERMINAL_EXECUTION_STATE',
        `Purge execution "${execData.executionId}" is in terminal state "${execData.state}" and cannot transition.`
      );
    }

    let existingLease: DurablePurgeExecutionLeaseRecord | null = null;
    if (leaseSnap && leaseSnap.exists) {
      const leaseRaw = typeof leaseSnap.data === 'function' ? leaseSnap.data() : leaseSnap.data;
      if (!isValidPurgeExecutionLeaseRecord(leaseRaw, cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_LEASE',
          `Durable purge lease record for "${cleanRecordingId}" is malformed.`
        );
      }
      if (leaseRaw.executionId !== execData.executionId) {
        throw new PurgeExecutionError(
          'EXECUTION_ID_MISMATCH',
          `Lease executionId "${leaseRaw.executionId}" does not match authoritative "${execData.executionId}".`
        );
      }
      if (leaseRaw.lifecycleId !== execData.lifecycleId) {
        throw new PurgeExecutionError(
          'LIFECYCLE_MISMATCH',
          `Lease lifecycleId "${leaseRaw.lifecycleId}" does not match authoritative "${execData.lifecycleId}".`
        );
      }
      existingLease = leaseRaw;
    }

    const transitionKey = `${execData.state}->${targetState}`;
    const isWorkerLeaseRequiredTransition = LEASE_REQUIRED_TRANSITIONS.has(transitionKey);

    if (isWorkerLeaseRequiredTransition && !leaseCredentials) {
      throw new PurgeExecutionError(
        'LEASE_REQUIRED',
        `Transition "${transitionKey}" for "${execData.executionId}" unconditionally requires valid active lease credentials.`
      );
    }

    if (leaseCredentials) {
      if (!existingLease) {
        throw new PurgeExecutionError(
          'LEASE_NOT_FOUND',
          `Cannot transition "${cleanRecordingId}" with lease credentials: durable lease does not exist.`
        );
      }
      if (existingLease.status !== 'active') {
        throw new PurgeExecutionError(
          'LEASE_NOT_ACTIVE',
          `Lease "${existingLease.leaseToken}" for "${cleanRecordingId}" is not active (status="${existingLease.status}").`
        );
      }
      if (existingLease.leaseOwnerId !== leaseCredentials.workerId) {
        throw new PurgeExecutionError(
          'LEASE_OWNER_MISMATCH',
          `Lease owner "${existingLease.leaseOwnerId}" does not match worker "${leaseCredentials.workerId}".`
        );
      }
      if (existingLease.leaseToken !== leaseCredentials.leaseToken) {
        throw new PurgeExecutionError(
          'INVALID_LEASE_TOKEN',
          `Stale or invalid leaseToken for "${cleanRecordingId}".`
        );
      }
      if (existingLease.fencingGeneration !== leaseCredentials.fencingGeneration) {
        throw new PurgeExecutionError(
          'STALE_FENCING_GENERATION',
          `Stale fencing generation ${leaseCredentials.fencingGeneration}; current fencing generation is ${existingLease.fencingGeneration}.`
        );
      }
      if (Date.parse(existingLease.expiresAt) <= nowMs) {
        throw new PurgeExecutionError(
          'LEASE_EXPIRED',
          `Lease "${existingLease.leaseToken}" for "${cleanRecordingId}" expired at ${existingLease.expiresAt}.`
        );
      }
    } else if (
      existingLease &&
      existingLease.status === 'active' &&
      targetState !== 'blocked_by_legal_hold' &&
      execData.state !== 'blocked_by_legal_hold'
    ) {
      throw new PurgeExecutionError(
        'LEASE_REQUIRED',
        `Purge execution "${execData.executionId}" has an active lease owned by "${existingLease.leaseOwnerId}"; valid lease credentials are required.`
      );
    }

    const recData =
      recSnap && recSnap.exists
        ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
        : null;

    if (recData?.lifecycleId && recData.lifecycleId !== execData.lifecycleId) {
      throw new PurgeExecutionError(
        'LIFECYCLE_MISMATCH',
        `Recording "${cleanRecordingId}" lifecycleId "${recData.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
      );
    }

    const legalHoldState = resolveAuthoritativeLegalHoldState({
      cleanRecordingId,
      authoritativeLifecycleId: execData.lifecycleId,
      authoritativeOwnerUserId: execData.ownerUserId,
      authoritativeOrgId: execData.organizationId,
      holdSnap,
      recData,
    });

    let existingLock: RecordingPurgeCommitLockRecord | null = null;
    if (commitLockSnap && commitLockSnap.exists) {
      const lockRaw =
        typeof commitLockSnap.data === 'function' ? commitLockSnap.data() : commitLockSnap.data;
      if (!isValidPurgeCommitLockRecord(lockRaw, cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Purge commit lock for "${cleanRecordingId}" is malformed.`
        );
      }
      if (lockRaw.lifecycleId !== execData.lifecycleId) {
        throw new PurgeExecutionError(
          'LIFECYCLE_MISMATCH',
          `Purge commit lock lifecycleId "${lockRaw.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
        );
      }
      if (lockRaw.lastHoldGeneration !== legalHoldState.generation) {
        throw new PurgeExecutionError(
          'HOLD_GENERATION_MISMATCH',
          `Purge commit lock hold generation (${lockRaw.lastHoldGeneration}) disagrees with authoritative legal-hold generation (${legalHoldState.generation}) for "${cleanRecordingId}".`
        );
      }
      if (
        lockRaw.committedExecutionId !== null &&
        lockRaw.committedExecutionId !== execData.executionId
      ) {
        throw new PurgeExecutionError(
          'COMMIT_LOCK_CONFLICT',
          `Purge commit lock for "${cleanRecordingId}" is already committed to execution "${lockRaw.committedExecutionId}", not "${execData.executionId}".`
        );
      }
      existingLock = lockRaw;
    }

    if (
      params.expectedHoldGeneration !== undefined &&
      legalHoldState.generation !== params.expectedHoldGeneration
    ) {
      throw new PurgeExecutionError(
        'HOLD_GENERATION_MISMATCH',
        `Expected legal-hold generation ${params.expectedHoldGeneration}, but authoritative generation is ${legalHoldState.generation}.`
      );
    }

    // Sealed manifest immutability: once sealed, manifest cannot be replaced or mutated.
    if (isSealedManifestReference(execData.manifest) && params.manifest !== undefined && params.manifest !== null) {
      if (!isSealedManifestReference(params.manifest) || !manifestsMatch(execData.manifest, params.manifest)) {
        throw new PurgeExecutionError(
          'MANIFEST_IMMUTABLE',
          `Sealed manifest "${execData.manifest.manifestId}" on purge execution "${execData.executionId}" cannot be replaced or mutated.`
        );
      }
    }

    const legalHoldCurrentlyActive = legalHoldState.active;

    // If already blocked_by_legal_hold and attempting destructive transition or hold still active
    if (execData.state === 'blocked_by_legal_hold') {
      if (targetState === 'frozen' && !legalHoldCurrentlyActive) {
        // Explicit release from legal-hold block back to frozen only after authoritative hold is cleared
        // and persisted lease is absent or released (never active or malformed).
        if (existingLease && existingLease.status !== 'released') {
          throw new PurgeExecutionError(
            'LEASE_ALREADY_ACTIVE',
            `Cannot unblock "${execData.executionId}" from blocked_by_legal_hold while an active lease (owner="${existingLease.leaseOwnerId}") exists.`
          );
        }
      } else {
        throw new PurgeExecutionError(
          'LEGAL_HOLD_ACTIVE',
          `Purge execution "${execData.executionId}" is blocked by legal hold and cannot transition to "${targetState}".`
        );
      }
    }

    // Legal hold introduced before/during destructive transition -> durably persist blocked_by_legal_hold
    if (legalHoldCurrentlyActive && (targetState === 'purging' || targetState === 'purged')) {
      const blockedExec: DurablePurgeExecutionRecord = stripUndefinedFields({
        ...execData,
        state: 'blocked_by_legal_hold',
        generation: execData.generation + 1,
        legalHoldBlocked: true,
        legalHoldReason:
          params.legalHoldReason ??
          legalHoldState.reason ??
          execData.legalHoldReason ??
          'Active legal hold blocks purge execution.',
        legalHoldObservedAt: nowIso,
        updatedAt: nowIso,
      });
      if (!isValidPurgeExecutionRecord(blockedExec, cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_EXECUTION',
          `Constructed blocked execution record for "${cleanRecordingId}" failed runtime validation.`
        );
      }
      const syncedGuard: RecordingPurgeGuardRecord = {
        ...guardData,
        status: 'frozen',
        generation: guardData.generation + 1,
        updatedAt: nowIso,
      };
      tx.set(execRef, blockedExec);
      tx.set(guardRef, syncedGuard);
      if (existingLease && existingLease.status === 'active') {
        const revokedLease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
          ...existingLease,
          status: 'released',
          releasedAt: nowIso,
          updatedAt: nowIso,
        });
        tx.set(leaseRef, revokedLease);
      }
      return {
        transitioned: false,
        blockedByLegalHold: true,
        execution: blockedExec,
      };
    }

    const allowedTargets = ALLOWED_PURGE_EXECUTION_TRANSITIONS[execData.state];
    if (!allowedTargets.has(targetState)) {
      throw new PurgeExecutionError(
        'INVALID_STATE_TRANSITION',
        `Invalid purge execution transition from "${execData.state}" to "${targetState}".`
      );
    }

    const effectiveManifest = params.manifest ?? execData.manifest ?? null;
    if ((targetState === 'purging' || targetState === 'purged') && !isSealedManifestReference(effectiveManifest)) {
      throw new PurgeExecutionError(
        'MANIFEST_NOT_SEALED',
        `Cannot transition purge execution "${execData.executionId}" to "${targetState}" without a valid sealed manifest.`
      );
    }

    let transitionHookCalled = false;
    // Verify durable manifest document in recordingPurgeManifests when present or when manifestId uses durable format
    if (
      (targetState === 'purging' || targetState === 'purged') &&
      effectiveManifest &&
      isSealedManifestReference(effectiveManifest)
    ) {
      const manifestsCollName =
        params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;
      const manifestRef = db.collection(manifestsCollName).doc(effectiveManifest.manifestId.trim());
      const manifestSnap = await tx.get(manifestRef);
      const mustVerifyDurableDoc =
        params.requireDurableManifest === true ||
        isValidPurgeManifestId(effectiveManifest.manifestId) ||
        Boolean(manifestSnap && manifestSnap.exists);

      if (mustVerifyDurableDoc) {
        if (!manifestSnap || !manifestSnap.exists) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" does not exist.`
          );
        }
        const manifestDoc =
          typeof manifestSnap.data === 'function' ? manifestSnap.data() : manifestSnap.data;
        if (!isValidPurgeManifestRecord(manifestDoc, cleanRecordingId)) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" is malformed.`
          );
        }
        if (manifestDoc.status !== 'sealed' || manifestDoc.inventoryComplete !== true) {
          throw new PurgeExecutionError(
            'MANIFEST_NOT_SEALED',
            `Durable purge manifest "${effectiveManifest.manifestId}" is not sealed and complete.`
          );
        }
        if (manifestDoc.lifecycleId !== execData.lifecycleId) {
          throw new PurgeExecutionError(
            'LIFECYCLE_MISMATCH',
            `Durable purge manifest "${effectiveManifest.manifestId}" lifecycleId "${manifestDoc.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
          );
        }
        if (manifestDoc.executionId !== execData.executionId) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" executionId "${manifestDoc.executionId}" disagrees with "${execData.executionId}".`
          );
        }
        if (
          manifestDoc.ownerUserId !== execData.ownerUserId ||
          (manifestDoc.organizationId ?? null) !== (execData.organizationId ?? null)
        ) {
          throw new PurgeExecutionError(
            'TENANT_MISMATCH',
            `Durable purge manifest "${effectiveManifest.manifestId}" tenant identity disagrees with execution.`
          );
        }
        if (execData.state === 'frozen' || execData.state === 'failed') {
          if (manifestDoc.executionGeneration !== execData.generation) {
            throw new PurgeExecutionError(
              'STALE_EXECUTION_GENERATION',
              `Durable purge manifest "${effectiveManifest.manifestId}" was built for generation ${manifestDoc.executionGeneration}, not current generation ${execData.generation}.`
            );
          }
        } else if (execData.state === 'purging') {
          if (manifestDoc.executionGeneration > execData.generation) {
            throw new PurgeExecutionError(
              'STALE_EXECUTION_GENERATION',
              `Durable purge manifest "${effectiveManifest.manifestId}" generation ${manifestDoc.executionGeneration} exceeds execution generation ${execData.generation}.`
            );
          }
        }
        if (
          manifestDoc.sealedAt !== effectiveManifest.sealedAt ||
          manifestDoc.sealedBy !== effectiveManifest.sealedBy
        ) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" sealing metadata disagrees with provided reference.`
          );
        }
        if (
          effectiveManifest.checksum !== undefined &&
          effectiveManifest.checksum !== null &&
          manifestDoc.checksum !== effectiveManifest.checksum
        ) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" checksum disagrees with provided reference.`
          );
        }
        if (
          effectiveManifest.totalResourceCount !== undefined &&
          effectiveManifest.totalResourceCount !== null &&
          manifestDoc.totalResourceCount !== effectiveManifest.totalResourceCount
        ) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" totalResourceCount disagrees with provided reference.`
          );
        }
        // Verify durable pages & checksum (atomically inside tx when pageCount <= MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT)
        try {
          let preloadedPages: any[] | undefined;
          if (
            manifestDoc.pageCount <= MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT &&
            typeof manifestRef.collection === 'function'
          ) {
            const pagesCollRef = manifestRef.collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION);
            const pageRefs = [];
            for (let idx = 1; idx <= manifestDoc.pageCount; idx++) {
              pageRefs.push(pagesCollRef.doc(formatManifestPageId(idx)));
            }
            const pageSnaps = await Promise.all(pageRefs.map((ref) => tx.get(ref)));
            preloadedPages = pageSnaps
              .filter((s: any) => s && s.exists)
              .map((s: any) => (typeof s.data === 'function' ? s.data() : s.data));
          }
          await verifyDurableManifestPagesAndChecksum({
            db,
            manifest: manifestDoc,
            preloadedPages,
            expectedBaselineOverride: params.unresolvedBaselineOverrideForTest,
            purgeManifestsCollectionName: manifestsCollName,
          });
          await revalidateExclusionProofs({
            db,
            tx,
            manifest: manifestDoc,
            recData,
            expectedBaselineOverride: params.unresolvedBaselineOverrideForTest,
          });
        } catch (verifyErr: any) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" failed page/checksum/exclusion verification: ${verifyErr?.message || String(verifyErr)}`
          );
        }
        if (manifestDoc.pageCount > MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" has ${manifestDoc.pageCount} pages (> ${MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT} max for atomic Firestore transaction verification); failing closed.`
          );
        }
        if (params.onAfterReadsBeforeTransitionCommit) {
          transitionHookCalled = true;
          await params.onAfterReadsBeforeTransitionCommit();
        }
        if (
          manifestDoc.purgeEligible !== true ||
          (Array.isArray(manifestDoc.unresolvedCategories) && manifestDoc.unresolvedCategories.length > 0)
        ) {
          throw new PurgeExecutionError(
            'INVALID_MANIFEST',
            `Durable purge manifest "${effectiveManifest.manifestId}" is not eligible for destructive purge due to unresolved resource categories.`
          );
        }
      }
    }

    if (!transitionHookCalled && params.onAfterReadsBeforeTransitionCommit) {
      await params.onAfterReadsBeforeTransitionCommit();
    }

    const resolvedErrorCode =
      typeof params.errorCode === 'string' && params.errorCode.trim().length > 0
        ? params.errorCode.trim()
        : 'PURGE_STEP_FAILED';
    const resolvedErrorMessage =
      typeof params.errorMessage === 'string' && params.errorMessage.trim().length > 0
        ? params.errorMessage.trim()
        : 'Purge execution failed.';

    const nextExec: DurablePurgeExecutionRecord = stripUndefinedFields({
      ...execData,
      state: targetState,
      generation: execData.generation + 1,
      legalHoldBlocked: targetState === 'blocked_by_legal_hold',
      ...(targetState === 'blocked_by_legal_hold'
        ? {
            legalHoldReason:
              params.legalHoldReason ??
              legalHoldState.reason ??
              'Active legal hold blocks purge execution.',
            legalHoldObservedAt: nowIso,
          }
        : {}),
      ...(effectiveManifest ? { manifest: effectiveManifest } : {}),
      ...(targetState === 'failed'
        ? {
            lastErrorCode: resolvedErrorCode,
            lastErrorMessage: resolvedErrorMessage,
            ...(params.failureClass ? { lastFailureClass: params.failureClass } : {}),
            ...(typeof params.failureRetryable === 'boolean'
              ? { lastFailureRetryable: params.failureRetryable }
              : {}),
          }
        : {}),
      ...(targetState === 'purging' && !execData.purgingStartedAt ? { purgingStartedAt: nowIso } : {}),
      ...(targetState === 'purged' ? { completedAt: nowIso } : {}),
      updatedAt: nowIso,
    });

    if (!isValidPurgeExecutionRecord(nextExec, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_EXECUTION',
        `Constructed purge execution record for "${cleanRecordingId}" failed runtime validation.`
      );
    }

    const nextGuardStatus = mapExecutionStateToGuardStatus(targetState);
    const nextGuard: RecordingPurgeGuardRecord = {
      ...guardData,
      status: nextGuardStatus,
      generation: guardData.generation + 1,
      updatedAt: nowIso,
    };

    if (targetState === 'purging' || targetState === 'purged') {
      if (targetState === 'purged' && existingLock && existingLock.committedExecutionId === null) {
        throw new PurgeExecutionError(
          'COMMIT_LOCK_CONFLICT',
          `Cannot complete purge for "${cleanRecordingId}": commit lock has not recorded a committed execution.`
        );
      }
      const nextLock: RecordingPurgeCommitLockRecord =
        existingLock && existingLock.committedExecutionId !== null
          ? {
              ...existingLock,
              lastHoldGeneration: legalHoldState.generation,
              lockVersion: existingLock.lockVersion + 1,
              updatedAt: nowIso,
            }
          : {
              recordingId: cleanRecordingId,
              lifecycleId: execData.lifecycleId,
              lastHoldGeneration: legalHoldState.generation,
              committedExecutionId: execData.executionId,
              // committedExecutionGeneration is the resulting execution generation after the commitment transition.
              committedExecutionGeneration: nextExec.generation,
              committedAt: nowIso,
              lockVersion: (existingLock?.lockVersion ?? 0) + 1,
              updatedAt: nowIso,
            };
      if (!isValidPurgeCommitLockRecord(nextLock, cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Constructed purge commit lock for "${cleanRecordingId}" failed runtime validation.`
        );
      }
      tx.set(commitLockRef, nextLock);
    }

    tx.set(execRef, nextExec);
    tx.set(guardRef, nextGuard);
    if (
      (targetState === 'purged' || targetState === 'blocked_by_legal_hold') &&
      existingLease &&
      existingLease.status === 'active'
    ) {
      const revokedLease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
        ...existingLease,
        status: 'released',
        releasedAt: nowIso,
        updatedAt: nowIso,
      });
      tx.set(leaseRef, revokedLease);
    }

    return {
      transitioned: true,
      blockedByLegalHold: targetState === 'blocked_by_legal_hold',
      execution: nextExec,
    };
  });
}

// ============================================================================
// Batch 4B.3b.2b.3: Durable Purge Execution Leases, Fencing & Recovery
// ============================================================================

export interface PurgeLeaseOperationBaseParams {
  db: any;
  recordingId: string;
  executionId?: string;
  expectedLifecycleId?: string;
  actor: RetentionActorContext;
  workerId: string;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  purgeLeasesCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeCommitLocksCollectionName?: string;
}

export interface AcquirePurgeExecutionLeaseParams extends PurgeLeaseOperationBaseParams {
  leaseDurationMs?: number;
  idempotencyKey?: string;
}

export interface AcquirePurgeExecutionLeaseResult {
  acquired: boolean;
  idempotent: boolean;
  lease: DurablePurgeExecutionLeaseRecord;
  execution: DurablePurgeExecutionRecord;
}

export interface RenewPurgeExecutionLeaseParams extends PurgeLeaseOperationBaseParams {
  executionId: string;
  expectedLifecycleId: string;
  leaseToken: string;
  expectedFencingGeneration: number;
  leaseDurationMs?: number;
}

export interface RenewPurgeExecutionLeaseResult {
  renewed: boolean;
  blockedByLegalHold: boolean;
  lease: DurablePurgeExecutionLeaseRecord;
  execution: DurablePurgeExecutionRecord;
}

export interface ReleasePurgeExecutionLeaseParams extends PurgeLeaseOperationBaseParams {
  executionId: string;
  expectedLifecycleId: string;
  leaseToken: string;
  expectedFencingGeneration: number;
  idempotencyKey?: string;
}

export interface ReleasePurgeExecutionLeaseResult {
  released: boolean;
  idempotent: boolean;
  lease: DurablePurgeExecutionLeaseRecord;
}

export interface ReclaimExpiredPurgeExecutionLeaseParams extends PurgeLeaseOperationBaseParams {
  expectedFencingGeneration?: number;
  leaseDurationMs?: number;
  idempotencyKey?: string;
}

export interface ReclaimExpiredPurgeExecutionLeaseResult {
  reclaimed: boolean;
  idempotent: boolean;
  lease: DurablePurgeExecutionLeaseRecord;
  execution: DurablePurgeExecutionRecord;
}

export interface RecoverPurgeExecutionParams extends PurgeLeaseOperationBaseParams {
  leaseDurationMs?: number;
  idempotencyKey?: string;
  resumeToPurging?: boolean;
}

export interface RecoverPurgeExecutionResult {
  recovered: boolean;
  idempotent: boolean;
  blockedByLegalHold: boolean;
  resumedToPurging: boolean;
  execution: DurablePurgeExecutionRecord;
  lease: DurablePurgeExecutionLeaseRecord | null;
}

function assertDbHandle(db: any): void {
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeExecutionError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required.'
    );
  }
}

async function loadAndValidatePurgeContextForLease(params: {
  tx: any;
  db: any;
  cleanRecordingId: string;
  expectedExecutionId?: string;
  expectedLifecycleId?: string;
  actor: RetentionActorContext;
  recordingsColl: string;
  guardsColl: string;
  execsColl: string;
  leasesColl: string;
  holdsColl: string;
  commitLocksColl?: string;
}) {
  const {
    tx,
    db,
    cleanRecordingId,
    expectedExecutionId,
    expectedLifecycleId,
    actor,
    recordingsColl,
    guardsColl,
    execsColl,
    leasesColl,
    holdsColl,
    commitLocksColl = RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  } = params;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const execRef = db.collection(execsColl).doc(cleanRecordingId);
  const leaseRef = db.collection(leasesColl).doc(cleanRecordingId);
  const holdRef = db.collection(holdsColl).doc(cleanRecordingId);
  const commitLockRef = db.collection(commitLocksColl).doc(cleanRecordingId);

  const [recSnap, guardSnap, execSnap, holdSnap, leaseSnap, commitLockSnap] = await Promise.all([
    tx.get(recRef),
    tx.get(guardRef),
    tx.get(execRef),
    tx.get(holdRef),
    tx.get(leaseRef),
    tx.get(commitLockRef),
  ]);

  if (!guardSnap || !guardSnap.exists) {
    throw new PurgeExecutionError(
      'PURGE_GUARD_NOT_FOUND',
      `Durable deletion guard for "${cleanRecordingId}" not found.`
    );
  }
  const guardData = typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
  if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
    throw new PurgeExecutionError(
      'MALFORMED_PURGE_GUARD',
      `Deletion guard for "${cleanRecordingId}" is malformed.`
    );
  }

  if (!execSnap || !execSnap.exists) {
    throw new PurgeExecutionError(
      'EXECUTION_NOT_FOUND',
      `Durable purge execution record for "${cleanRecordingId}" not found.`
    );
  }
  const execData = typeof execSnap.data === 'function' ? execSnap.data() : execSnap.data;
  if (!isValidPurgeExecutionRecord(execData, cleanRecordingId)) {
    throw new PurgeExecutionError(
      'MALFORMED_PURGE_EXECUTION',
      `Durable purge execution record for "${cleanRecordingId}" is malformed.`
    );
  }

  if (expectedExecutionId && execData.executionId !== expectedExecutionId) {
    throw new PurgeExecutionError(
      'EXECUTION_ID_MISMATCH',
      `Execution ID "${expectedExecutionId}" does not match authoritative "${execData.executionId}".`
    );
  }
  if (
    expectedLifecycleId &&
    (execData.lifecycleId !== expectedLifecycleId || guardData.lifecycleId !== expectedLifecycleId)
  ) {
    throw new PurgeExecutionError(
      'LIFECYCLE_MISMATCH',
      `Lifecycle mismatch for "${cleanRecordingId}": expected "${expectedLifecycleId}", execution="${execData.lifecycleId}", guard="${guardData.lifecycleId}".`
    );
  }

  assertGuardAndExecutionConsistent(guardData, execData);

  assertPurgeActorAuthorized({
    actor,
    organizationId: execData.organizationId,
    ownerUserId: execData.ownerUserId,
    authorizedMode: execData.authorizedMode,
  });

  const recData =
    recSnap && recSnap.exists
      ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
      : null;

  if (recData?.lifecycleId && recData.lifecycleId !== execData.lifecycleId) {
    throw new PurgeExecutionError(
      'LIFECYCLE_MISMATCH',
      `Recording "${cleanRecordingId}" lifecycleId "${recData.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
    );
  }

  const legalHoldState = resolveAuthoritativeLegalHoldState({
    cleanRecordingId,
    authoritativeLifecycleId: execData.lifecycleId,
    authoritativeOwnerUserId: execData.ownerUserId,
    authoritativeOrgId: execData.organizationId,
    holdSnap,
    recData,
  });

  let existingLease: DurablePurgeExecutionLeaseRecord | null = null;
  if (leaseSnap && leaseSnap.exists) {
    const leaseRaw = typeof leaseSnap.data === 'function' ? leaseSnap.data() : leaseSnap.data;
    if (!isValidPurgeExecutionLeaseRecord(leaseRaw, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_LEASE',
        `Durable purge lease record for "${cleanRecordingId}" is malformed.`
      );
    }
    if (leaseRaw.executionId !== execData.executionId) {
      throw new PurgeExecutionError(
        'EXECUTION_ID_MISMATCH',
        `Lease executionId "${leaseRaw.executionId}" does not match authoritative "${execData.executionId}".`
      );
    }
    if (leaseRaw.lifecycleId !== execData.lifecycleId) {
      throw new PurgeExecutionError(
        'LIFECYCLE_MISMATCH',
        `Lease lifecycleId "${leaseRaw.lifecycleId}" does not match authoritative "${execData.lifecycleId}".`
      );
    }
    existingLease = leaseRaw;
  }

  let existingLock: RecordingPurgeCommitLockRecord | null = null;
  if (commitLockSnap && commitLockSnap.exists) {
    const lockRaw =
      typeof commitLockSnap.data === 'function' ? commitLockSnap.data() : commitLockSnap.data;
    if (!isValidPurgeCommitLockRecord(lockRaw, cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_COMMIT_LOCK',
        `Purge commit lock for "${cleanRecordingId}" is malformed.`
      );
    }
    if (lockRaw.lifecycleId !== execData.lifecycleId) {
      throw new PurgeExecutionError(
        'LIFECYCLE_MISMATCH',
        `Purge commit lock lifecycleId "${lockRaw.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
      );
    }
    if (lockRaw.lastHoldGeneration !== legalHoldState.generation) {
      throw new PurgeExecutionError(
        'HOLD_GENERATION_MISMATCH',
        `Purge commit lock hold generation (${lockRaw.lastHoldGeneration}) disagrees with authoritative legal-hold generation (${legalHoldState.generation}) for "${cleanRecordingId}".`
      );
    }
    if (lockRaw.committedExecutionId !== null && lockRaw.committedExecutionId !== execData.executionId) {
      throw new PurgeExecutionError(
        'COMMIT_LOCK_CONFLICT',
        `Purge commit lock for "${cleanRecordingId}" is already committed to execution "${lockRaw.committedExecutionId}", not "${execData.executionId}".`
      );
    }
    existingLock = lockRaw;
  }

  return {
    guardRef,
    execRef,
    leaseRef,
    commitLockRef,
    guardData,
    execData,
    legalHoldState,
    existingLease,
    existingLock,
  };
}

function buildNewLeaseRecord(params: {
  execData: DurablePurgeExecutionRecord;
  workerId: string;
  fencingGeneration: number;
  nowMs: number;
  nowIso: string;
  leaseDurationMs: number;
  idempotencyKey: string | null;
}): DurablePurgeExecutionLeaseRecord {
  const { execData, workerId, fencingGeneration, nowMs, nowIso, leaseDurationMs, idempotencyKey } = params;
  const expiresIso = new Date(nowMs + leaseDurationMs).toISOString();
  const lease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
    recordingId: execData.recordingId,
    executionId: execData.executionId,
    lifecycleId: execData.lifecycleId,
    organizationId: execData.organizationId,
    ownerUserId: execData.ownerUserId,
    leaseOwnerId: workerId,
    leaseToken: generatePurgeLeaseToken(),
    fencingGeneration,
    status: 'active',
    acquiredAt: nowIso,
    lastHeartbeatAt: nowIso,
    expiresAt: expiresIso,
    releasedAt: null,
    ...(idempotencyKey ? { lastIdempotencyKey: idempotencyKey } : {}),
    updatedAt: nowIso,
  });
  if (!isValidPurgeExecutionLeaseRecord(lease, execData.recordingId)) {
    throw new PurgeExecutionError(
      'MALFORMED_PURGE_LEASE',
      `Constructed purge lease record for "${execData.recordingId}" failed runtime validation.`
    );
  }
  return lease;
}

function buildBlockedByLegalHoldState(params: {
  execData: DurablePurgeExecutionRecord;
  guardData: RecordingPurgeGuardRecord;
  legalHoldReason: string | null;
  nowIso: string;
}): { blockedExec: DurablePurgeExecutionRecord; syncedGuard: RecordingPurgeGuardRecord } {
  const { execData, guardData, legalHoldReason, nowIso } = params;
  const blockedExec: DurablePurgeExecutionRecord = stripUndefinedFields({
    ...execData,
    state: 'blocked_by_legal_hold',
    generation: execData.generation + 1,
    legalHoldBlocked: true,
    legalHoldReason: legalHoldReason ?? execData.legalHoldReason ?? 'Active legal hold blocks purge execution.',
    legalHoldObservedAt: nowIso,
    updatedAt: nowIso,
  });
  if (!isValidPurgeExecutionRecord(blockedExec, execData.recordingId)) {
    throw new PurgeExecutionError(
      'MALFORMED_PURGE_EXECUTION',
      `Constructed blocked execution record for "${execData.recordingId}" failed runtime validation.`
    );
  }
  const syncedGuard: RecordingPurgeGuardRecord = {
    ...guardData,
    status: 'frozen',
    generation: guardData.generation + 1,
    updatedAt: nowIso,
  };
  return { blockedExec, syncedGuard };
}

function parseLeaseBaseInputs(params: PurgeLeaseOperationBaseParams) {
  assertDbHandle(params.db);
  const cleanRecordingId = typeof params.recordingId === 'string' ? params.recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeExecutionError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }
  const cleanWorkerId = resolveCleanWorkerId(params.workerId);
  let cleanExecutionId: string | undefined;
  if (params.executionId !== undefined) {
    if (!isValidPurgeExecutionId(params.executionId)) {
      throw new PurgeExecutionError('INVALID_EXECUTION_ID', 'Valid purge executionId is required.');
    }
    cleanExecutionId = params.executionId.trim();
  }
  let cleanLifecycleId: string | undefined;
  if (params.expectedLifecycleId !== undefined) {
    if (!isValidLifecycleId(params.expectedLifecycleId)) {
      throw new PurgeExecutionError('INVALID_LIFECYCLE_ID', 'Valid UUIDv4 expectedLifecycleId is required.');
    }
    cleanLifecycleId = params.expectedLifecycleId.trim();
  }
  const { nowMs, nowIso } = resolveNowStrict(params.now);
  return {
    cleanRecordingId,
    cleanWorkerId,
    cleanExecutionId,
    cleanLifecycleId,
    nowMs,
    nowIso,
    recordingsColl: params.recordingsCollectionName || 'recordings',
    guardsColl: params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION,
    execsColl: params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION,
    leasesColl: params.purgeLeasesCollectionName || RECORDING_PURGE_LEASES_COLLECTION,
    holdsColl: params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION,
    commitLocksColl:
      params.purgeCommitLocksCollectionName || RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  };
}

/**
 * Transactionally acquires a durable purge execution lease bound to `recordingId`,
 * `executionId`, and `lifecycleId`. Rejects active unexpired leases, expired un-reclaimed
 * leases, missing lease state on `purging` executions, malformed lease state, and active legal holds.
 */
export async function acquirePurgeExecutionLease(
  params: AcquirePurgeExecutionLeaseParams
): Promise<AcquirePurgeExecutionLeaseResult> {
  const base = parseLeaseBaseInputs(params);
  const leaseDurationMs = resolveLeaseDurationMs(params.leaseDurationMs);
  const idempotencyKey = resolveCleanIdempotencyKey(params.idempotencyKey);

  return params.db.runTransaction(async (tx: any) => {
    const ctx = await loadAndValidatePurgeContextForLease({
      tx,
      db: params.db,
      cleanRecordingId: base.cleanRecordingId,
      expectedExecutionId: base.cleanExecutionId,
      expectedLifecycleId: base.cleanLifecycleId,
      actor: params.actor,
      recordingsColl: base.recordingsColl,
      guardsColl: base.guardsColl,
      execsColl: base.execsColl,
      leasesColl: base.leasesColl,
      holdsColl: base.holdsColl,
      commitLocksColl: base.commitLocksColl,
    });

    if (TERMINAL_PURGE_EXECUTION_STATES.has(ctx.execData.state)) {
      throw new PurgeExecutionError(
        'TERMINAL_EXECUTION_STATE',
        `Cannot acquire lease for "${base.cleanRecordingId}": execution is in terminal state "${ctx.execData.state}".`
      );
    }

    if (ctx.execData.state === 'blocked_by_legal_hold' || ctx.legalHoldState.active) {
      throw new PurgeExecutionError(
        'LEGAL_HOLD_ACTIVE',
        `Cannot acquire purge lease for "${base.cleanRecordingId}": active legal hold blocks execution.`
      );
    }

    if (ctx.existingLease) {
      if (ctx.existingLease.status === 'active') {
        const expiresMs = Date.parse(ctx.existingLease.expiresAt);
        if (expiresMs > base.nowMs) {
          if (
            idempotencyKey &&
            ctx.existingLease.leaseOwnerId === base.cleanWorkerId &&
            ctx.existingLease.lastIdempotencyKey === idempotencyKey
          ) {
            return {
              acquired: false,
              idempotent: true,
              lease: ctx.existingLease,
              execution: ctx.execData,
            };
          }
          throw new PurgeExecutionError(
            'LEASE_ALREADY_ACTIVE',
            `Purge execution "${ctx.execData.executionId}" already has an active lease owned by "${ctx.existingLease.leaseOwnerId}" until ${ctx.existingLease.expiresAt}.`
          );
        }
        throw new PurgeExecutionError(
          'LEASE_EXPIRED',
          `Purge execution "${ctx.execData.executionId}" has an expired active lease (${ctx.existingLease.expiresAt}); explicit reclamation is required.`
        );
      }

      const nextLease = buildNewLeaseRecord({
        execData: ctx.execData,
        workerId: base.cleanWorkerId,
        fencingGeneration: ctx.existingLease.fencingGeneration + 1,
        nowMs: base.nowMs,
        nowIso: base.nowIso,
        leaseDurationMs,
        idempotencyKey,
      });
      tx.set(ctx.leaseRef, nextLease);
      return {
        acquired: true,
        idempotent: false,
        lease: nextLease,
        execution: ctx.execData,
      };
    }

    if (ctx.execData.state === 'purging') {
      throw new PurgeExecutionError(
        'MISSING_LEASE_STATE',
        `Cannot acquire lease for "${base.cleanRecordingId}": execution is in "purging" state but durable lease state is missing.`
      );
    }

    const initialLease = buildNewLeaseRecord({
      execData: ctx.execData,
      workerId: base.cleanWorkerId,
      fencingGeneration: 1,
      nowMs: base.nowMs,
      nowIso: base.nowIso,
      leaseDurationMs,
      idempotencyKey,
    });
    tx.set(ctx.leaseRef, initialLease);
    return {
      acquired: true,
      idempotent: false,
      lease: initialLease,
      execution: ctx.execData,
    };
  });
}

/**
 * Transactionally renews an active, unexpired lease owned by the caller's exact
 * `workerId`, `leaseToken`, and `expectedFencingGeneration`.
 * If an authoritative legal hold is active, durably blocks the execution, syncs the guard,
 * and revokes the lease in the same transaction.
 */
export async function renewPurgeExecutionLease(
  params: RenewPurgeExecutionLeaseParams
): Promise<RenewPurgeExecutionLeaseResult> {
  const base = parseLeaseBaseInputs(params);
  if (!base.cleanExecutionId || !base.cleanLifecycleId) {
    throw new PurgeExecutionError(
      'INVALID_EXECUTION_ID',
      'executionId and expectedLifecycleId are required to renew a lease.'
    );
  }
  if (!isValidPurgeLeaseToken(params.leaseToken)) {
    throw new PurgeExecutionError('INVALID_LEASE_TOKEN', 'Valid leaseToken is required.');
  }
  if (
    typeof params.expectedFencingGeneration !== 'number' ||
    !Number.isInteger(params.expectedFencingGeneration) ||
    params.expectedFencingGeneration < 1
  ) {
    throw new PurgeExecutionError(
      'INVALID_FENCING_GENERATION',
      'Valid positive integer expectedFencingGeneration is required.'
    );
  }
  const leaseDurationMs = resolveLeaseDurationMs(params.leaseDurationMs);
  const cleanLeaseToken = params.leaseToken.trim();

  return params.db.runTransaction(async (tx: any) => {
    const ctx = await loadAndValidatePurgeContextForLease({
      tx,
      db: params.db,
      cleanRecordingId: base.cleanRecordingId,
      expectedExecutionId: base.cleanExecutionId,
      expectedLifecycleId: base.cleanLifecycleId,
      actor: params.actor,
      recordingsColl: base.recordingsColl,
      guardsColl: base.guardsColl,
      execsColl: base.execsColl,
      leasesColl: base.leasesColl,
      holdsColl: base.holdsColl,
      commitLocksColl: base.commitLocksColl,
    });

    if (TERMINAL_PURGE_EXECUTION_STATES.has(ctx.execData.state)) {
      throw new PurgeExecutionError(
        'TERMINAL_EXECUTION_STATE',
        `Cannot renew lease for "${base.cleanRecordingId}": execution is in terminal state "${ctx.execData.state}".`
      );
    }

    if (!ctx.existingLease) {
      throw new PurgeExecutionError(
        'LEASE_NOT_FOUND',
        `Durable purge lease for "${base.cleanRecordingId}" does not exist.`
      );
    }
    if (ctx.existingLease.status !== 'active') {
      throw new PurgeExecutionError(
        'LEASE_NOT_ACTIVE',
        `Lease "${ctx.existingLease.leaseToken}" for "${base.cleanRecordingId}" is not active.`
      );
    }
    if (ctx.existingLease.leaseOwnerId !== base.cleanWorkerId) {
      throw new PurgeExecutionError(
        'LEASE_OWNER_MISMATCH',
        `Lease is owned by "${ctx.existingLease.leaseOwnerId}", not "${base.cleanWorkerId}".`
      );
    }
    if (ctx.existingLease.leaseToken !== cleanLeaseToken) {
      throw new PurgeExecutionError(
        'INVALID_LEASE_TOKEN',
        `Stale or invalid leaseToken for "${base.cleanRecordingId}".`
      );
    }
    if (ctx.existingLease.fencingGeneration !== params.expectedFencingGeneration) {
      throw new PurgeExecutionError(
        'STALE_FENCING_GENERATION',
        `Stale fencing generation ${params.expectedFencingGeneration}; current is ${ctx.existingLease.fencingGeneration}.`
      );
    }
    if (Date.parse(ctx.existingLease.expiresAt) <= base.nowMs) {
      throw new PurgeExecutionError(
        'LEASE_EXPIRED',
        `Lease "${ctx.existingLease.leaseToken}" expired at ${ctx.existingLease.expiresAt} and cannot be renewed.`
      );
    }

    if (ctx.execData.state === 'blocked_by_legal_hold') {
      throw new PurgeExecutionError(
        'LEGAL_HOLD_ACTIVE',
        `Purge execution "${ctx.execData.executionId}" is already blocked by legal hold.`
      );
    }

    if (ctx.legalHoldState.active) {
      const { blockedExec, syncedGuard } = buildBlockedByLegalHoldState({
        execData: ctx.execData,
        guardData: ctx.guardData,
        legalHoldReason: ctx.legalHoldState.reason,
        nowIso: base.nowIso,
      });
      const revokedLease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
        ...ctx.existingLease,
        status: 'released',
        releasedAt: base.nowIso,
        updatedAt: base.nowIso,
      });
      tx.set(ctx.execRef, blockedExec);
      tx.set(ctx.guardRef, syncedGuard);
      tx.set(ctx.leaseRef, revokedLease);
      return {
        renewed: false,
        blockedByLegalHold: true,
        lease: revokedLease,
        execution: blockedExec,
      };
    }

    const renewedLease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
      ...ctx.existingLease,
      lastHeartbeatAt: base.nowIso,
      expiresAt: new Date(base.nowMs + leaseDurationMs).toISOString(),
      updatedAt: base.nowIso,
    });
    if (!isValidPurgeExecutionLeaseRecord(renewedLease, base.cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_LEASE',
        `Constructed renewed lease for "${base.cleanRecordingId}" failed runtime validation.`
      );
    }
    tx.set(ctx.leaseRef, renewedLease);
    return {
      renewed: true,
      blockedByLegalHold: false,
      lease: renewedLease,
      execution: ctx.execData,
    };
  });
}

/**
 * Transactionally releases an active lease owned by the caller's exact `workerId`,
 * `leaseToken`, and `expectedFencingGeneration`. Idempotent on repeated release of the
 * same lease token and fencing generation.
 */
export async function releasePurgeExecutionLease(
  params: ReleasePurgeExecutionLeaseParams
): Promise<ReleasePurgeExecutionLeaseResult> {
  const base = parseLeaseBaseInputs(params);
  if (!base.cleanExecutionId || !base.cleanLifecycleId) {
    throw new PurgeExecutionError(
      'INVALID_EXECUTION_ID',
      'executionId and expectedLifecycleId are required to release a lease.'
    );
  }
  if (!isValidPurgeLeaseToken(params.leaseToken)) {
    throw new PurgeExecutionError('INVALID_LEASE_TOKEN', 'Valid leaseToken is required.');
  }
  if (
    typeof params.expectedFencingGeneration !== 'number' ||
    !Number.isInteger(params.expectedFencingGeneration) ||
    params.expectedFencingGeneration < 1
  ) {
    throw new PurgeExecutionError(
      'INVALID_FENCING_GENERATION',
      'Valid positive integer expectedFencingGeneration is required.'
    );
  }
  const cleanLeaseToken = params.leaseToken.trim();
  const idempotencyKey = resolveCleanIdempotencyKey(params.idempotencyKey);

  return params.db.runTransaction(async (tx: any) => {
    const ctx = await loadAndValidatePurgeContextForLease({
      tx,
      db: params.db,
      cleanRecordingId: base.cleanRecordingId,
      expectedExecutionId: base.cleanExecutionId,
      expectedLifecycleId: base.cleanLifecycleId,
      actor: params.actor,
      recordingsColl: base.recordingsColl,
      guardsColl: base.guardsColl,
      execsColl: base.execsColl,
      leasesColl: base.leasesColl,
      holdsColl: base.holdsColl,
      commitLocksColl: base.commitLocksColl,
    });

    if (!ctx.existingLease) {
      throw new PurgeExecutionError(
        'LEASE_NOT_FOUND',
        `Durable purge lease for "${base.cleanRecordingId}" does not exist.`
      );
    }
    if (ctx.existingLease.leaseOwnerId !== base.cleanWorkerId) {
      throw new PurgeExecutionError(
        'LEASE_OWNER_MISMATCH',
        `Lease is owned by "${ctx.existingLease.leaseOwnerId}", not "${base.cleanWorkerId}".`
      );
    }
    if (ctx.existingLease.leaseToken !== cleanLeaseToken) {
      throw new PurgeExecutionError(
        'INVALID_LEASE_TOKEN',
        `Stale or invalid leaseToken for "${base.cleanRecordingId}".`
      );
    }
    if (ctx.existingLease.fencingGeneration !== params.expectedFencingGeneration) {
      throw new PurgeExecutionError(
        'STALE_FENCING_GENERATION',
        `Stale fencing generation ${params.expectedFencingGeneration}; current is ${ctx.existingLease.fencingGeneration}.`
      );
    }

    if (ctx.existingLease.status === 'released') {
      return {
        released: false,
        idempotent: true,
        lease: ctx.existingLease,
      };
    }

    const releasedLease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
      ...ctx.existingLease,
      status: 'released',
      releasedAt: base.nowIso,
      ...(idempotencyKey ? { lastIdempotencyKey: idempotencyKey } : {}),
      updatedAt: base.nowIso,
    });
    if (!isValidPurgeExecutionLeaseRecord(releasedLease, base.cleanRecordingId)) {
      throw new PurgeExecutionError(
        'MALFORMED_PURGE_LEASE',
        `Constructed released lease for "${base.cleanRecordingId}" failed runtime validation.`
      );
    }
    tx.set(ctx.leaseRef, releasedLease);
    return {
      released: true,
      idempotent: false,
      lease: releasedLease,
    };
  });
}

/**
 * Transactionally reclaims an expired (or released) lease, incrementing `fencingGeneration`
 * and issuing a fresh `leaseToken` so any previous worker is fenced out.
 */
export async function reclaimExpiredPurgeExecutionLease(
  params: ReclaimExpiredPurgeExecutionLeaseParams
): Promise<ReclaimExpiredPurgeExecutionLeaseResult> {
  const base = parseLeaseBaseInputs(params);
  const leaseDurationMs = resolveLeaseDurationMs(params.leaseDurationMs);
  const idempotencyKey = resolveCleanIdempotencyKey(params.idempotencyKey);

  if (
    params.expectedFencingGeneration !== undefined &&
    (typeof params.expectedFencingGeneration !== 'number' ||
      !Number.isInteger(params.expectedFencingGeneration) ||
      params.expectedFencingGeneration < 1)
  ) {
    throw new PurgeExecutionError(
      'INVALID_FENCING_GENERATION',
      'If provided, expectedFencingGeneration must be a positive integer.'
    );
  }

  return params.db.runTransaction(async (tx: any) => {
    const ctx = await loadAndValidatePurgeContextForLease({
      tx,
      db: params.db,
      cleanRecordingId: base.cleanRecordingId,
      expectedExecutionId: base.cleanExecutionId,
      expectedLifecycleId: base.cleanLifecycleId,
      actor: params.actor,
      recordingsColl: base.recordingsColl,
      guardsColl: base.guardsColl,
      execsColl: base.execsColl,
      leasesColl: base.leasesColl,
      holdsColl: base.holdsColl,
      commitLocksColl: base.commitLocksColl,
    });

    if (TERMINAL_PURGE_EXECUTION_STATES.has(ctx.execData.state)) {
      throw new PurgeExecutionError(
        'TERMINAL_EXECUTION_STATE',
        `Cannot reclaim lease for "${base.cleanRecordingId}": execution is in terminal state "${ctx.execData.state}".`
      );
    }

    if (!ctx.existingLease) {
      throw new PurgeExecutionError(
        'MISSING_LEASE_STATE',
        `Cannot reclaim lease for "${base.cleanRecordingId}": durable lease state is missing.`
      );
    }

    if (
      idempotencyKey &&
      ctx.existingLease.status === 'active' &&
      ctx.existingLease.leaseOwnerId === base.cleanWorkerId &&
      ctx.existingLease.lastIdempotencyKey === idempotencyKey &&
      Date.parse(ctx.existingLease.expiresAt) > base.nowMs
    ) {
      return {
        reclaimed: false,
        idempotent: true,
        lease: ctx.existingLease,
        execution: ctx.execData,
      };
    }

    if (
      params.expectedFencingGeneration !== undefined &&
      ctx.existingLease.fencingGeneration !== params.expectedFencingGeneration
    ) {
      throw new PurgeExecutionError(
        'STALE_FENCING_GENERATION',
        `Stale fencing generation ${params.expectedFencingGeneration}; current is ${ctx.existingLease.fencingGeneration}.`
      );
    }

    if (ctx.existingLease.status === 'active' && Date.parse(ctx.existingLease.expiresAt) > base.nowMs) {
      throw new PurgeExecutionError(
        'LEASE_ALREADY_ACTIVE',
        `Cannot reclaim lease for "${base.cleanRecordingId}": active lease owned by "${ctx.existingLease.leaseOwnerId}" has not expired (expiresAt=${ctx.existingLease.expiresAt}).`
      );
    }

    if (ctx.execData.state === 'blocked_by_legal_hold' || ctx.legalHoldState.active) {
      throw new PurgeExecutionError(
        'LEGAL_HOLD_ACTIVE',
        `Cannot reclaim purge lease for "${base.cleanRecordingId}": active legal hold blocks execution.`
      );
    }

    const reclaimedLease = buildNewLeaseRecord({
      execData: ctx.execData,
      workerId: base.cleanWorkerId,
      fencingGeneration: ctx.existingLease.fencingGeneration + 1,
      nowMs: base.nowMs,
      nowIso: base.nowIso,
      leaseDurationMs,
      idempotencyKey,
    });
    tx.set(ctx.leaseRef, reclaimedLease);
    return {
      reclaimed: true,
      idempotent: false,
      lease: reclaimedLease,
      execution: ctx.execData,
    };
  });
}

/**
 * Transactionally recovers an interrupted or failed durable purge execution without
 * creating a new executionId, altering lifecycleId, or resetting terminal `purged` state.
 */
export async function recoverPurgeExecution(
  params: RecoverPurgeExecutionParams
): Promise<RecoverPurgeExecutionResult> {
  const base = parseLeaseBaseInputs(params);
  const leaseDurationMs = resolveLeaseDurationMs(params.leaseDurationMs);
  const idempotencyKey = resolveCleanIdempotencyKey(params.idempotencyKey);

  return params.db.runTransaction(async (tx: any) => {
    const ctx = await loadAndValidatePurgeContextForLease({
      tx,
      db: params.db,
      cleanRecordingId: base.cleanRecordingId,
      expectedExecutionId: base.cleanExecutionId,
      expectedLifecycleId: base.cleanLifecycleId,
      actor: params.actor,
      recordingsColl: base.recordingsColl,
      guardsColl: base.guardsColl,
      execsColl: base.execsColl,
      leasesColl: base.leasesColl,
      holdsColl: base.holdsColl,
      commitLocksColl: base.commitLocksColl,
    });

    if (TERMINAL_PURGE_EXECUTION_STATES.has(ctx.execData.state)) {
      throw new PurgeExecutionError(
        'TERMINAL_EXECUTION_STATE',
        `Cannot recover "${base.cleanRecordingId}": execution "${ctx.execData.executionId}" is in terminal state "${ctx.execData.state}".`
      );
    }

    if (ctx.execData.state === 'blocked_by_legal_hold') {
      throw new PurgeExecutionError(
        'LEGAL_HOLD_ACTIVE',
        `Cannot recover "${base.cleanRecordingId}": execution is blocked by legal hold.`
      );
    }

    if (ctx.legalHoldState.active) {
      const { blockedExec, syncedGuard } = buildBlockedByLegalHoldState({
        execData: ctx.execData,
        guardData: ctx.guardData,
        legalHoldReason: ctx.legalHoldState.reason,
        nowIso: base.nowIso,
      });
      tx.set(ctx.execRef, blockedExec);
      tx.set(ctx.guardRef, syncedGuard);
      let resultingLease = ctx.existingLease;
      if (ctx.existingLease && ctx.existingLease.status === 'active') {
        const revokedLease: DurablePurgeExecutionLeaseRecord = stripUndefinedFields({
          ...ctx.existingLease,
          status: 'released',
          releasedAt: base.nowIso,
          updatedAt: base.nowIso,
        });
        tx.set(ctx.leaseRef, revokedLease);
        resultingLease = revokedLease;
      }
      return {
        recovered: false,
        idempotent: false,
        blockedByLegalHold: true,
        resumedToPurging: false,
        execution: blockedExec,
        lease: resultingLease,
      };
    }

    let nextLease: DurablePurgeExecutionLeaseRecord;
    if (ctx.existingLease) {
      if (
        idempotencyKey &&
        ctx.existingLease.status === 'active' &&
        ctx.existingLease.leaseOwnerId === base.cleanWorkerId &&
        ctx.existingLease.lastIdempotencyKey === idempotencyKey &&
        Date.parse(ctx.existingLease.expiresAt) > base.nowMs
      ) {
        return {
          recovered: false,
          idempotent: true,
          blockedByLegalHold: false,
          resumedToPurging: false,
          execution: ctx.execData,
          lease: ctx.existingLease,
        };
      }
      if (ctx.existingLease.status === 'active' && Date.parse(ctx.existingLease.expiresAt) > base.nowMs) {
        throw new PurgeExecutionError(
          'LEASE_ALREADY_ACTIVE',
          `Cannot recover "${base.cleanRecordingId}": active lease owned by "${ctx.existingLease.leaseOwnerId}" is still valid until ${ctx.existingLease.expiresAt}.`
        );
      }
      nextLease = buildNewLeaseRecord({
        execData: ctx.execData,
        workerId: base.cleanWorkerId,
        fencingGeneration: ctx.existingLease.fencingGeneration + 1,
        nowMs: base.nowMs,
        nowIso: base.nowIso,
        leaseDurationMs,
        idempotencyKey,
      });
    } else {
      if (ctx.execData.state === 'purging') {
        throw new PurgeExecutionError(
          'MISSING_LEASE_STATE',
          `Cannot recover "${base.cleanRecordingId}": execution is in "purging" state but durable lease state is missing.`
        );
      }
      nextLease = buildNewLeaseRecord({
        execData: ctx.execData,
        workerId: base.cleanWorkerId,
        fencingGeneration: 1,
        nowMs: base.nowMs,
        nowIso: base.nowIso,
        leaseDurationMs,
        idempotencyKey,
      });
    }

    let finalExec = ctx.execData;
    let resumedToPurging = false;
    if (params.resumeToPurging === true && ctx.execData.state === 'failed') {
      if (!isSealedManifestReference(ctx.execData.manifest)) {
        throw new PurgeExecutionError(
          'MANIFEST_NOT_SEALED',
          `Cannot resume failed execution "${ctx.execData.executionId}" to "purging" without a valid sealed manifest.`
        );
      }
      const resumedExec: DurablePurgeExecutionRecord = stripUndefinedFields({
        ...ctx.execData,
        state: 'purging',
        generation: ctx.execData.generation + 1,
        legalHoldBlocked: false,
        purgingStartedAt: ctx.execData.purgingStartedAt ?? base.nowIso,
        updatedAt: base.nowIso,
      });
      if (!isValidPurgeExecutionRecord(resumedExec, base.cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_EXECUTION',
          `Constructed resumed execution record for "${base.cleanRecordingId}" failed runtime validation.`
        );
      }
      const resumedGuard: RecordingPurgeGuardRecord = {
        ...ctx.guardData,
        status: 'purging',
        generation: ctx.guardData.generation + 1,
        updatedAt: base.nowIso,
      };
      const nextLock: RecordingPurgeCommitLockRecord =
        ctx.existingLock && ctx.existingLock.committedExecutionId !== null
          ? {
              ...ctx.existingLock,
              lastHoldGeneration: ctx.legalHoldState.generation,
              lockVersion: ctx.existingLock.lockVersion + 1,
              updatedAt: base.nowIso,
            }
          : {
              recordingId: base.cleanRecordingId,
              lifecycleId: ctx.execData.lifecycleId,
              lastHoldGeneration: ctx.legalHoldState.generation,
              committedExecutionId: ctx.execData.executionId,
              committedExecutionGeneration: resumedExec.generation,
              committedAt: base.nowIso,
              lockVersion: (ctx.existingLock?.lockVersion ?? 0) + 1,
              updatedAt: base.nowIso,
            };
      if (!isValidPurgeCommitLockRecord(nextLock, base.cleanRecordingId)) {
        throw new PurgeExecutionError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Constructed purge commit lock for "${base.cleanRecordingId}" failed runtime validation.`
        );
      }
      tx.set(ctx.execRef, resumedExec);
      tx.set(ctx.guardRef, resumedGuard);
      tx.set(ctx.commitLockRef, nextLock);
      finalExec = resumedExec;
      resumedToPurging = true;
    }

    tx.set(ctx.leaseRef, nextLease);
    return {
      recovered: true,
      idempotent: false,
      blockedByLegalHold: false,
      resumedToPurging,
      execution: finalExec,
      lease: nextLease,
    };
  });
}
