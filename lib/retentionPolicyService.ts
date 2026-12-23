import {
  normalizeOrgRole,
  type AudioToTextRecord,
  type LegalHoldAuditEvent,
  type OrganizationRetentionPolicy,
  type OrgRole,
  type RecordingLegalHoldRecord,
  type RecordingPurgeCommitLockRecord,
  type RetentionEvaluationResult,
  type RetentionRemediationAuditEvent,
} from '../types';
import {
  assertValidLifecycleId,
  isValidLegalHoldRecord,
  isValidLifecycleId,
  isValidPurgeCommitLockRecord,
  isValidPurgeGuardRecord,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from './recordingLifecycleService';

export interface RetentionActorContext {
  uid: string;
  orgId?: string | null;
  orgRole?: string | null;
  platform_admin?: boolean;
  claims?: {
    orgId?: string;
    orgRole?: string;
    platform_admin?: boolean;
  };
}

export class RetentionGovernanceError extends Error {
  readonly code:
    | 'UNAUTHORIZED'
    | 'TENANT_MISMATCH'
    | 'INVALID_POLICY'
    | 'POLICY_SHORTENING_FORBIDDEN'
    | 'INVALID_LEGAL_HOLD'
    | 'LEGAL_HOLD_NOT_ACTIVE'
    | 'LEGAL_HOLD_ACTIVE'
    | 'TRANSACTION_UNAVAILABLE'
    | 'RECORDING_NOT_FOUND'
    | 'MISSING_LIFECYCLE_ID'
    | 'LIFECYCLE_MISMATCH'
    | 'MALFORMED_LEGAL_HOLD_AUTHORITY'
    | 'MALFORMED_PURGE_COMMIT_LOCK'
    | 'MALFORMED_PURGE_GUARD'
    | 'MISSING_AUTHORITATIVE_IDENTITY'
    | 'PURGE_ALREADY_COMMITTED'
    | 'RECORDING_ALREADY_PURGED'
    | 'UNRESOLVED_PURGE_COMMIT_STATE';

  constructor(code: RetentionGovernanceError['code'], message: string) {
    super(message);
    this.name = 'RetentionGovernanceError';
    this.code = code;
  }
}

export interface RetentionRecordContext {
  id: string;
  userId?: string;
  organizationId?: string | null;
  orgId?: string | null;
  createdAt?: string | null;
  date?: string | null;
  retentionPolicyId?: string | null;
  retentionPolicyVersion?: number | null;
  retentionUntil?: string | null;
  legalHold?: boolean | null;
  legalHoldReason?: string | null;
  legalHoldSetBy?: string | null;
  legalHoldSetAt?: string | null;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function parseIsoTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveNowMs(now?: Date | string | number): number | null {
  if (now === undefined) {
    return Date.now();
  }
  if (now instanceof Date) {
    const ms = now.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof now === 'number') {
    return Number.isFinite(now) ? now : null;
  }
  return parseIsoTimestampMs(now);
}

export function isPlatformAdminActor(actor?: RetentionActorContext | null): boolean {
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    return false;
  }
  return actor.platform_admin === true || actor.claims?.platform_admin === true;
}

export function resolveActorOrgRole(actor?: RetentionActorContext | null): OrgRole {
  const rawRole = actor?.orgRole ?? actor?.claims?.orgRole;
  return normalizeOrgRole(rawRole);
}

export function resolveActorOrgId(actor?: RetentionActorContext | null): string | null {
  const orgId = actor?.orgId ?? actor?.claims?.orgId;
  return typeof orgId === 'string' && orgId.trim().length > 0 ? orgId.trim() : null;
}

export function resolveRecordOrgId(
  record?: RetentionRecordContext | AudioToTextRecord | null
): string | null {
  const ctx = record as RetentionRecordContext | null | undefined;
  const orgId = ctx?.organizationId ?? ctx?.orgId;
  return typeof orgId === 'string' && orgId.trim().length > 0 ? orgId.trim() : null;
}

/**
 * Verifies whether an actor is authorized to administer retention policies or legal holds
 * for a given organization.
 *
 * Authorized roles (matching existing types.ts AuthoritativeOrgRole & Platform Admin claims):
 * - Platform Admin (`platform_admin === true`)
 * - Organization `owner` or `org_admin` within the same organization
 */
export function canAdministerRetentionOrLegalHold(
  actor: RetentionActorContext | null | undefined,
  targetOrgId?: string | null
): boolean {
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    return false;
  }
  if (isPlatformAdminActor(actor)) {
    return true;
  }

  const role = resolveActorOrgRole(actor);
  if (role !== 'owner' && role !== 'org_admin') {
    return false;
  }

  const actorOrgId = resolveActorOrgId(actor);
  if (!actorOrgId || !targetOrgId || actorOrgId !== targetOrgId) {
    return false;
  }
  return true;
}

export function assertRetentionOrLegalHoldAuthorized(
  actor: RetentionActorContext | null | undefined,
  targetOrgId?: string | null
): void {
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new RetentionGovernanceError('UNAUTHORIZED', 'Authenticated actor is required.');
  }

  if (isPlatformAdminActor(actor)) {
    return;
  }

  const actorOrgId = resolveActorOrgId(actor);
  if (targetOrgId && actorOrgId && actorOrgId !== targetOrgId) {
    throw new RetentionGovernanceError(
      'TENANT_MISMATCH',
      `Actor organization "${actorOrgId}" cannot administer resources in organization "${targetOrgId}".`
    );
  }

  if (!canAdministerRetentionOrLegalHold(actor, targetOrgId)) {
    throw new RetentionGovernanceError(
      'UNAUTHORIZED',
      'Only organization owner, org_admin, or platform_admin may administer retention policies or legal holds.'
    );
  }
}

export function validateRetentionPolicy(
  policy: Partial<OrganizationRetentionPolicy> | null | undefined
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!policy || typeof policy !== 'object') {
    return { valid: false, errors: ['Retention policy object is required.'] };
  }
  if (typeof policy.policyId !== 'string' || policy.policyId.trim().length === 0) {
    errors.push('policyId must be a non-empty string.');
  }
  if (typeof policy.organizationId !== 'string' || policy.organizationId.trim().length === 0) {
    errors.push('organizationId must be a non-empty string.');
  }
  if (
    typeof policy.version !== 'number' ||
    !Number.isInteger(policy.version) ||
    policy.version < 1
  ) {
    errors.push('version must be a positive integer.');
  }
  if (
    typeof policy.retentionDays !== 'number' ||
    !Number.isInteger(policy.retentionDays) ||
    policy.retentionDays < 1
  ) {
    errors.push('retentionDays must be a positive integer (>= 1).');
  }
  if (parseIsoTimestampMs(policy.effectiveFrom) === null) {
    errors.push('effectiveFrom must be a valid ISO-8601 timestamp.');
  }
  if (typeof policy.enabled !== 'boolean') {
    errors.push('enabled must be a boolean.');
  }
  return { valid: errors.length === 0, errors };
}

export function createOrganizationRetentionPolicy(params: {
  policyId: string;
  organizationId: string;
  retentionDays: number;
  effectiveFrom: string;
  enabled?: boolean;
  actor: RetentionActorContext;
  now?: Date | string | number;
}): OrganizationRetentionPolicy {
  assertRetentionOrLegalHoldAuthorized(params.actor, params.organizationId);

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new RetentionGovernanceError('INVALID_POLICY', 'Invalid current timestamp.');
  }
  const nowIso = new Date(nowMs).toISOString();

  const candidate: OrganizationRetentionPolicy = {
    policyId: params.policyId?.trim(),
    organizationId: params.organizationId?.trim(),
    version: 1,
    retentionDays: params.retentionDays,
    effectiveFrom: params.effectiveFrom,
    enabled: params.enabled ?? true,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: params.actor.uid,
    updatedBy: params.actor.uid,
  };

  const validation = validateRetentionPolicy(candidate);
  if (!validation.valid) {
    throw new RetentionGovernanceError('INVALID_POLICY', validation.errors.join(' '));
  }

  return candidate;
}

export function updateOrganizationRetentionPolicy(params: {
  existing: OrganizationRetentionPolicy;
  actor: RetentionActorContext;
  retentionDays?: number;
  effectiveFrom?: string;
  enabled?: boolean;
  allowShorterForNewRecordingsOnly?: boolean;
  now?: Date | string | number;
}): OrganizationRetentionPolicy {
  assertRetentionOrLegalHoldAuthorized(params.actor, params.existing.organizationId);

  const existingValidation = validateRetentionPolicy(params.existing);
  if (!existingValidation.valid) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      `Existing policy is malformed: ${existingValidation.errors.join(' ')}`
    );
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new RetentionGovernanceError('INVALID_POLICY', 'Invalid current timestamp.');
  }

  const nextRetentionDays = params.retentionDays ?? params.existing.retentionDays;
  if (
    nextRetentionDays < params.existing.retentionDays &&
    params.allowShorterForNewRecordingsOnly !== true
  ) {
    throw new RetentionGovernanceError(
      'POLICY_SHORTENING_FORBIDDEN',
      `Cannot silently shorten retentionDays from ${params.existing.retentionDays} to ${nextRetentionDays} for existing recordings.`
    );
  }

  const updated: OrganizationRetentionPolicy = {
    ...params.existing,
    version: params.existing.version + 1,
    retentionDays: nextRetentionDays,
    effectiveFrom: params.effectiveFrom ?? params.existing.effectiveFrom,
    enabled: params.enabled ?? params.existing.enabled,
    updatedAt: new Date(nowMs).toISOString(),
    updatedBy: params.actor.uid,
  };

  const validation = validateRetentionPolicy(updated);
  if (!validation.valid) {
    throw new RetentionGovernanceError('INVALID_POLICY', validation.errors.join(' '));
  }

  return updated;
}

export interface HistoricalRetentionDecision {
  retentionPolicyId: string;
  retentionPolicyVersion: number;
  retentionUntil: string;
}

function hasCompleteHistoricalDecision(
  recording: RetentionRecordContext | AudioToTextRecord
): boolean {
  const ctx = recording as RetentionRecordContext;
  return (
    typeof ctx.retentionPolicyId === 'string' &&
    ctx.retentionPolicyId.trim().length > 0 &&
    typeof ctx.retentionPolicyVersion === 'number' &&
    Number.isInteger(ctx.retentionPolicyVersion) &&
    ctx.retentionPolicyVersion >= 1 &&
    parseIsoTimestampMs(ctx.retentionUntil) !== null
  );
}

function hasAnyGovernanceClaim(
  recording: RetentionRecordContext | AudioToTextRecord
): boolean {
  const ctx = recording as RetentionRecordContext;
  return (
    (ctx.retentionPolicyId !== undefined && ctx.retentionPolicyId !== null) ||
    (ctx.retentionPolicyVersion !== undefined && ctx.retentionPolicyVersion !== null) ||
    (ctx.retentionUntil !== undefined && ctx.retentionUntil !== null)
  );
}

/**
 * Computes and returns an immutable historical retention decision when a recording
 * becomes governed by an active organization retention policy.
 * If the recording already has a complete historical decision, preserves it unchanged.
 */
export function applyRetentionPolicyToRecording(params: {
  recording: RetentionRecordContext | AudioToTextRecord;
  policy: OrganizationRetentionPolicy;
}): HistoricalRetentionDecision {
  const { recording, policy } = params;
  const ctx = recording as RetentionRecordContext;

  if (hasCompleteHistoricalDecision(recording)) {
    return {
      retentionPolicyId: ctx.retentionPolicyId!.trim(),
      retentionPolicyVersion: ctx.retentionPolicyVersion!,
      retentionUntil: ctx.retentionUntil!,
    };
  }

  if (hasAnyGovernanceClaim(recording)) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      `Recording "${recording.id}" has an incomplete historical retention decision; explicit remediation is required.`
    );
  }

  const policyValidation = validateRetentionPolicy(policy);
  if (!policyValidation.valid || !policy.enabled) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      policyValidation.valid
        ? 'Cannot apply a disabled retention policy.'
        : `Malformed retention policy: ${policyValidation.errors.join(' ')}`
    );
  }

  const recordOrgId = resolveRecordOrgId(recording);
  if (recordOrgId && recordOrgId !== policy.organizationId) {
    throw new RetentionGovernanceError(
      'TENANT_MISMATCH',
      `Recording organization "${recordOrgId}" does not match policy organization "${policy.organizationId}".`
    );
  }

  const createdAtRaw = ctx.createdAt ?? recording.date;
  const createdAtMs = parseIsoTimestampMs(createdAtRaw);
  const effectiveFromMs = parseIsoTimestampMs(policy.effectiveFrom);
  if (createdAtMs === null || effectiveFromMs === null) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      'Recording creation timestamp or policy effectiveFrom is invalid.'
    );
  }
  if (createdAtMs < effectiveFromMs) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      'Recording created before policy effectiveFrom cannot be retroactively governed without explicit remediation.'
    );
  }

  return {
    retentionPolicyId: policy.policyId,
    retentionPolicyVersion: policy.version,
    retentionUntil: new Date(createdAtMs + policy.retentionDays * MS_PER_DAY).toISOString(),
  };
}

/**
 * Explicit, auditable remediation for a recording with an incomplete historical retention decision.
 */
export function remediateIncompleteRetentionRecord(params: {
  recording: RetentionRecordContext | AudioToTextRecord;
  policy: OrganizationRetentionPolicy;
  actor: RetentionActorContext;
  reason: string;
  eventId?: string;
  now?: Date | string | number;
}): {
  retentionUpdate: HistoricalRetentionDecision;
  auditEvent: RetentionRemediationAuditEvent;
} {
  const recordOrgId = resolveRecordOrgId(params.recording);
  assertRetentionOrLegalHoldAuthorized(params.actor, recordOrgId ?? params.policy.organizationId);

  const trimmedReason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (trimmedReason.length === 0) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      'An explicit non-empty audit reason is required to remediate an incomplete retention decision.'
    );
  }

  const policyValidation = validateRetentionPolicy(params.policy);
  if (!policyValidation.valid) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      `Malformed retention policy: ${policyValidation.errors.join(' ')}`
    );
  }

  const ctx = params.recording as RetentionRecordContext;
  const createdAtMs = parseIsoTimestampMs(ctx.createdAt ?? params.recording.date);
  const nowMs = resolveNowMs(params.now);
  if (createdAtMs === null || nowMs === null) {
    throw new RetentionGovernanceError(
      'INVALID_POLICY',
      'Valid recording creation timestamp and evaluation timestamp are required for remediation.'
    );
  }

  const retentionUntil = new Date(
    createdAtMs + params.policy.retentionDays * MS_PER_DAY
  ).toISOString();
  const timestamp = new Date(nowMs).toISOString();

  return {
    retentionUpdate: {
      retentionPolicyId: params.policy.policyId,
      retentionPolicyVersion: params.policy.version,
      retentionUntil,
    },
    auditEvent: {
      eventId: params.eventId ?? `ret_rem_${params.recording.id}_${nowMs}`,
      recordingId: params.recording.id,
      organizationId: recordOrgId ?? params.policy.organizationId,
      action: 'RETENTION_DECISION_REMEDIATED',
      actorUserId: params.actor.uid,
      actorRole: isPlatformAdminActor(params.actor)
        ? 'platform_admin'
        : resolveActorOrgRole(params.actor),
      reason: trimmedReason,
      appliedPolicyId: params.policy.policyId,
      appliedPolicyVersion: params.policy.version,
      retentionUntil,
      timestamp,
    },
  };
}

/**
 * Evaluates whether a recording is eligible for automatic retention purge.
 *
 * Fail-closed guarantees:
 * - No policy -> unmanaged, automatic purge disabled.
 * - Disabled policy -> automatic purge disabled.
 * - Legal hold active -> blocked.
 * - Missing/malformed timestamps or policy -> fail closed (ineligible).
 * - Recordings with incomplete governance metadata (e.g. retentionPolicyId without
 *   retentionUntil or retentionPolicyVersion) -> fail closed; never guess from current policy.
 * - Existing governed recordings retain their persisted historical retentionUntil
 *   unchanged even when the organization's current policy is extended or shortened.
 * - Recordings created before policy.effectiveFrom without governance metadata -> unmanaged.
 */
export function evaluateRecordingRetention(params: {
  recording: RetentionRecordContext | AudioToTextRecord;
  policy?: OrganizationRetentionPolicy | null;
  now?: Date | string | number;
}): RetentionEvaluationResult {
  const { recording, policy } = params;
  const ctx = recording as RetentionRecordContext;
  const nowMs = resolveNowMs(params.now);
  const evaluatedAt = nowMs !== null ? new Date(nowMs).toISOString() : new Date().toISOString();

  if (recording.legalHold === true) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: true,
      status: 'blocked_by_legal_hold',
      reason: 'Recording is under an active legal hold.',
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  if (nowMs === null) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'fail_closed_invalid_data',
      reason: 'Evaluation timestamp is invalid; failing closed.',
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  if (!policy) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'unmanaged_no_policy',
      reason: 'Organization has no retention policy configured; retention is unmanaged.',
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  const policyValidation = validateRetentionPolicy(policy);
  if (!policyValidation.valid) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'fail_closed_invalid_data',
      reason: `Malformed retention policy: ${policyValidation.errors.join(' ')}`,
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  const recordOrgId = resolveRecordOrgId(recording);
  if (recordOrgId && recordOrgId !== policy.organizationId) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'fail_closed_invalid_data',
      reason: `Tenant mismatch between recording organization "${recordOrgId}" and policy organization "${policy.organizationId}".`,
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  if (!policy.enabled) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'policy_disabled',
      reason: 'Organization retention policy is disabled.',
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  const createdAtRaw = ctx.createdAt ?? recording.date;
  const createdAtMs = parseIsoTimestampMs(createdAtRaw);
  if (createdAtMs === null) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'fail_closed_invalid_data',
      reason: 'Recording is missing a valid creation timestamp; failing closed.',
      effectiveRetentionUntil: recording.retentionUntil ?? null,
      evaluatedAt,
    };
  }

  let effectiveDeadlineMs: number;
  if (hasAnyGovernanceClaim(recording)) {
    if (!hasCompleteHistoricalDecision(recording)) {
      return {
        eligibleForAutoPurge: false,
        blockedByLegalHold: false,
        status: 'fail_closed_invalid_data',
        reason:
          'Recording has incomplete historical retention decision (missing retentionPolicyId, retentionPolicyVersion, or valid retentionUntil); failing closed and requiring explicit auditable remediation.',
        effectiveRetentionUntil: null,
        evaluatedAt,
      };
    }
    // Preserve the immutable historical retentionUntil unchanged by later policy updates.
    effectiveDeadlineMs = parseIsoTimestampMs(ctx.retentionUntil)!;
  } else {
    const effectiveFromMs = parseIsoTimestampMs(policy.effectiveFrom)!;
    if (createdAtMs < effectiveFromMs) {
      return {
        eligibleForAutoPurge: false,
        blockedByLegalHold: false,
        status: 'pre_effective_date_unmanaged',
        reason:
          'Existing recording created before policy effectiveFrom without a policy assignment remains unmanaged.',
        effectiveRetentionUntil: null,
        evaluatedAt,
      };
    }
    effectiveDeadlineMs = createdAtMs + policy.retentionDays * MS_PER_DAY;
  }

  const effectiveRetentionUntil = new Date(effectiveDeadlineMs).toISOString();

  if (nowMs < effectiveDeadlineMs) {
    return {
      eligibleForAutoPurge: false,
      blockedByLegalHold: false,
      status: 'retained',
      reason: `Recording is within retention period until ${effectiveRetentionUntil}.`,
      effectiveRetentionUntil,
      evaluatedAt,
    };
  }

  return {
    eligibleForAutoPurge: true,
    blockedByLegalHold: false,
    status: 'eligible_for_purge',
    reason: `Retention deadline ${effectiveRetentionUntil} reached or passed.`,
    effectiveRetentionUntil,
    evaluatedAt,
  };
}

export function placeLegalHold(params: {
  recording: RetentionRecordContext | AudioToTextRecord;
  actor: RetentionActorContext;
  reason: string;
  eventId?: string;
  now?: Date | string | number;
}): {
  legalHoldUpdate: {
    legalHold: true;
    legalHoldReason: string;
    legalHoldSetBy: string;
    legalHoldSetAt: string;
  };
  auditEvent: LegalHoldAuditEvent;
} {
  const recordOrgId = resolveRecordOrgId(params.recording);
  assertRetentionOrLegalHoldAuthorized(params.actor, recordOrgId);

  const trimmedReason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (trimmedReason.length === 0) {
    throw new RetentionGovernanceError(
      'INVALID_LEGAL_HOLD',
      'A non-empty reason is required to place a legal hold.'
    );
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new RetentionGovernanceError('INVALID_LEGAL_HOLD', 'Invalid legal hold timestamp.');
  }
  const timestamp = new Date(nowMs).toISOString();

  return {
    legalHoldUpdate: {
      legalHold: true,
      legalHoldReason: trimmedReason,
      legalHoldSetBy: params.actor.uid,
      legalHoldSetAt: timestamp,
    },
    auditEvent: {
      eventId: params.eventId ?? `lh_place_${params.recording.id}_${nowMs}`,
      recordingId: params.recording.id,
      organizationId: recordOrgId,
      action: 'LEGAL_HOLD_PLACED',
      actorUserId: params.actor.uid,
      actorRole: isPlatformAdminActor(params.actor)
        ? 'platform_admin'
        : resolveActorOrgRole(params.actor),
      reason: trimmedReason,
      previousReason: params.recording.legalHoldReason ?? null,
      timestamp,
    },
  };
}

export function releaseLegalHold(params: {
  recording: RetentionRecordContext | AudioToTextRecord;
  actor: RetentionActorContext;
  releaseReason: string;
  eventId?: string;
  now?: Date | string | number;
}): {
  legalHoldUpdate: {
    legalHold: false;
    legalHoldReason: null;
    legalHoldSetBy: null;
    legalHoldSetAt: null;
  };
  auditEvent: LegalHoldAuditEvent;
} {
  const recordOrgId = resolveRecordOrgId(params.recording);
  assertRetentionOrLegalHoldAuthorized(params.actor, recordOrgId);

  if (params.recording.legalHold !== true) {
    throw new RetentionGovernanceError(
      'LEGAL_HOLD_NOT_ACTIVE',
      `Recording "${params.recording.id}" does not have an active legal hold.`
    );
  }

  const trimmedReason =
    typeof params.releaseReason === 'string' ? params.releaseReason.trim() : '';
  if (trimmedReason.length === 0) {
    throw new RetentionGovernanceError(
      'INVALID_LEGAL_HOLD',
      'A non-empty releaseReason is required to release a legal hold.'
    );
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new RetentionGovernanceError('INVALID_LEGAL_HOLD', 'Invalid release timestamp.');
  }
  const timestamp = new Date(nowMs).toISOString();

  return {
    legalHoldUpdate: {
      legalHold: false,
      legalHoldReason: null,
      legalHoldSetBy: null,
      legalHoldSetAt: null,
    },
    auditEvent: {
      eventId: params.eventId ?? `lh_release_${params.recording.id}_${nowMs}`,
      recordingId: params.recording.id,
      organizationId: recordOrgId,
      action: 'LEGAL_HOLD_RELEASED',
      actorUserId: params.actor.uid,
      actorRole: isPlatformAdminActor(params.actor)
        ? 'platform_admin'
        : resolveActorOrgRole(params.actor),
      reason: trimmedReason,
      previousReason: params.recording.legalHoldReason ?? null,
      timestamp,
    },
  };
}

/**
 * Ensures recording edits, moves, or project reassignments never silently clear an active legal hold.
 */
export function preserveLegalHoldOnRecordingEdit<T extends Record<string, any>>(
  existing: RetentionRecordContext,
  patch: T
): T & {
  legalHold?: boolean | null;
  legalHoldReason?: string | null;
  legalHoldSetBy?: string | null;
  legalHoldSetAt?: string | null;
} {
  if (existing.legalHold !== true) {
    return patch;
  }
  return {
    ...patch,
    legalHold: true,
    legalHoldReason: existing.legalHoldReason ?? null,
    legalHoldSetBy: existing.legalHoldSetBy ?? null,
    legalHoldSetAt: existing.legalHoldSetAt ?? null,
  };
}

export const AUTHORITATIVE_RETENTION_YEARS = 8;
export const AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS = 2922;

/**
 * Computes the authoritative 8-year retentionUntil ISO-8601 timestamp
 * from a retention-start timestamp (UTC year + 8, clamping Feb 29 to Feb 28).
 */
export function computeAuthoritativeRetentionUntil(
  startTimestamp?: Date | string | number | null
): string {
  const startMs = resolveNowMs(startTimestamp ?? undefined) ?? Date.now();
  const d = new Date(startMs);
  const startMonth = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + AUTHORITATIVE_RETENTION_YEARS);
  if (d.getUTCMonth() !== startMonth) {
    d.setUTCDate(0);
  }
  return d.toISOString();
}

/**
 * Produces authoritative retention metadata to persist on newly created or imported recordings.
 * Preserves any existing longer retentionUntil deadline and any inherited legal hold.
 */
export function computeAuthoritativeRetentionMetadata(params?: {
  createdAt?: string | null;
  date?: string | null;
  retentionUntil?: string | null;
  legalHold?: boolean | null;
  legalHoldReason?: string | null;
  now?: Date | string | number;
}): {
  retentionUntil: string;
  legalHold: boolean;
  legalHoldReason?: string;
} {
  const startRaw = params?.createdAt ?? params?.date ?? params?.now;
  const computedIso = computeAuthoritativeRetentionUntil(startRaw);
  const computedMs = Date.parse(computedIso);
  const existingMs = parseIsoTimestampMs(params?.retentionUntil);
  const retentionUntil =
    existingMs !== null && existingMs > computedMs
      ? new Date(existingMs).toISOString()
      : computedIso;

  return {
    retentionUntil,
    legalHold: params?.legalHold === true,
    ...(params?.legalHold === true && params?.legalHoldReason
      ? { legalHoldReason: params.legalHoldReason }
      : {}),
  };
}

export interface AuthoritativePurgeEligibilityResult {
  allowed: boolean;
  statusCode: 200 | 400 | 409;
  code:
    | 'ELIGIBLE'
    | 'LEGAL_HOLD_ACTIVE'
    | 'RETENTION_PERIOD_ACTIVE'
    | 'RETENTION_METADATA_MISSING'
    | 'RETENTION_METADATA_INVALID'
    | 'INVALID_TIMESTAMP';
  reason: string;
  effectiveRetentionUntil: string | null;
  effectiveRetentionDays: number;
}

/**
 * Centralized permanent deletion / retention purge eligibility gate.
 * Enforces:
 * 1. legalHold === true always blocks purge/deletion.
 * 2. Authoritative 8-year retentionUntil (or safe migration derivation from createdAt/date) must have expired.
 * 3. Missing or invalid retention metadata fails closed.
 * 4. Arbitrary caller retentionDays cannot shorten the 8-year policy.
 */
export function evaluateAuthoritativeRetentionEligibility(params: {
  recording: RetentionRecordContext | AudioToTextRecord | Record<string, any>;
  mode: 'direct_delete' | 'admin_purge';
  requestedRetentionDays?: number;
  now?: Date | string | number;
}): AuthoritativePurgeEligibilityResult {
  const { recording, requestedRetentionDays } = params;
  const effectiveRetentionDays =
    typeof requestedRetentionDays === 'number' && Number.isFinite(requestedRetentionDays)
      ? Math.max(requestedRetentionDays, AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS)
      : AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS;

  if (!recording || typeof recording !== 'object') {
    return {
      allowed: false,
      statusCode: 409,
      code: 'RETENTION_METADATA_MISSING',
      reason: 'Recording metadata is missing; failing closed.',
      effectiveRetentionUntil: null,
      effectiveRetentionDays,
    };
  }

  if (recording.legalHold === true) {
    return {
      allowed: false,
      statusCode: 409,
      code: 'LEGAL_HOLD_ACTIVE',
      reason: 'Recording is under an active legal hold and cannot be permanently deleted.',
      effectiveRetentionUntil:
        typeof recording.retentionUntil === 'string' ? recording.retentionUntil : null,
      effectiveRetentionDays,
    };
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    return {
      allowed: false,
      statusCode: 400,
      code: 'INVALID_TIMESTAMP',
      reason: 'Evaluation timestamp is invalid; failing closed.',
      effectiveRetentionUntil:
        typeof recording.retentionUntil === 'string' ? recording.retentionUntil : null,
      effectiveRetentionDays,
    };
  }

  let effectiveRetentionUntil: string | null = null;
  let effectiveRetentionUntilMs: number | null = null;

  if (recording.retentionUntil !== undefined && recording.retentionUntil !== null && recording.retentionUntil !== '') {
    if (typeof recording.retentionUntil !== 'string') {
      return {
        allowed: false,
        statusCode: 409,
        code: 'RETENTION_METADATA_INVALID',
        reason: 'Recording has invalid non-string retentionUntil metadata; failing closed.',
        effectiveRetentionUntil: null,
        effectiveRetentionDays,
      };
    }
    const parsedUntilMs = parseIsoTimestampMs(recording.retentionUntil);
    if (parsedUntilMs === null) {
      return {
        allowed: false,
        statusCode: 409,
        code: 'RETENTION_METADATA_INVALID',
        reason: 'Recording has unparseable retentionUntil metadata; failing closed.',
        effectiveRetentionUntil: recording.retentionUntil,
        effectiveRetentionDays,
      };
    }
    effectiveRetentionUntilMs = parsedUntilMs;
    effectiveRetentionUntil = new Date(parsedUntilMs).toISOString();
  } else {
    // Documented safe migration rule: derive 8-year retentionUntil from createdAt/date if valid
    const startRaw = (recording as any).createdAt ?? (recording as any).date;
    const startMs = parseIsoTimestampMs(startRaw);
    if (startMs === null) {
      return {
        allowed: false,
        statusCode: 409,
        code: 'RETENTION_METADATA_MISSING',
        reason: 'Recording is missing authoritative retentionUntil and creation timestamp metadata; failing closed.',
        effectiveRetentionUntil: null,
        effectiveRetentionDays,
      };
    }
    effectiveRetentionUntil = computeAuthoritativeRetentionUntil(startMs);
    effectiveRetentionUntilMs = Date.parse(effectiveRetentionUntil);
  }

  if (effectiveRetentionUntilMs > nowMs) {
    return {
      allowed: false,
      statusCode: 409,
      code: 'RETENTION_PERIOD_ACTIVE',
      reason: `Recording is protected by the 8-year retention policy until ${effectiveRetentionUntil}.`,
      effectiveRetentionUntil,
      effectiveRetentionDays,
    };
  }

  if (params.mode === 'admin_purge') {
    const deletedAtRaw = (recording as any).deletedAt;
    if (typeof deletedAtRaw === 'string' && deletedAtRaw.trim().length > 0) {
      const deletedMs = parseIsoTimestampMs(deletedAtRaw);
      if (deletedMs === null) {
        return {
          allowed: false,
          statusCode: 409,
          code: 'RETENTION_METADATA_INVALID',
          reason: 'Recording has invalid deletedAt timestamp; failing closed.',
          effectiveRetentionUntil,
          effectiveRetentionDays,
        };
      }
      // Also verify that if a longer requestedRetentionDays (> 8 years) was given, deletedAt satisfies it
      if (effectiveRetentionDays > AUTHORITATIVE_EIGHT_YEAR_RETENTION_DAYS) {
        const thresholdMs = nowMs - effectiveRetentionDays * MS_PER_DAY;
        if (deletedMs > thresholdMs) {
          return {
            allowed: false,
            statusCode: 409,
            code: 'RETENTION_PERIOD_ACTIVE',
            reason: `Recording deletedAt does not satisfy requested ${effectiveRetentionDays}-day retention threshold.`,
            effectiveRetentionUntil,
            effectiveRetentionDays,
          };
        }
      }
    }
  }

  return {
    allowed: true,
    statusCode: 200,
    code: 'ELIGIBLE',
    reason: 'Retention period has expired and no legal hold is active.',
    effectiveRetentionUntil,
    effectiveRetentionDays,
  };
}

export const LEGAL_HOLD_AUDIT_EVENTS_COLLECTION = 'legalHoldAuditEvents';

export interface TransactionalLegalHoldBaseParams {
  db: any;
  recordingId: string;
  expectedLifecycleId?: string;
  actor: RetentionActorContext;
  eventId?: string;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeCommitLocksCollectionName?: string;
  auditEventsCollectionName?: string;
  onAfterReadsBeforeCommit?: () => Promise<void>;
}

function resolveAuthoritativeHoldContext(params: {
  cleanRecordingId: string;
  expectedLifecycleId?: string;
  recData: Partial<AudioToTextRecord> | null;
  guardData: any;
  existingHold: RecordingLegalHoldRecord | null;
}): {
  lifecycleId: string;
  ownerUserId: string;
  organizationId: string | null;
} {
  const { cleanRecordingId, expectedLifecycleId, recData, guardData, existingHold } = params;

  let cleanExpectedLifecycleId: string | undefined;
  if (expectedLifecycleId !== undefined) {
    if (!isValidLifecycleId(expectedLifecycleId)) {
      throw new RetentionGovernanceError(
        'LIFECYCLE_MISMATCH',
        `Invalid expectedLifecycleId "${String(expectedLifecycleId)}".`
      );
    }
    cleanExpectedLifecycleId = expectedLifecycleId.trim();
  }

  let lifecycleId: string | undefined;
  if (recData?.lifecycleId !== undefined && recData.lifecycleId !== null) {
    if (!isValidLifecycleId(recData.lifecycleId)) {
      throw new RetentionGovernanceError(
        'MISSING_LIFECYCLE_ID',
        `Recording "${cleanRecordingId}" has malformed lifecycleId.`
      );
    }
    lifecycleId = recData.lifecycleId.trim();
  }

  if (guardData) {
    if (lifecycleId && guardData.lifecycleId !== lifecycleId) {
      throw new RetentionGovernanceError(
        'LIFECYCLE_MISMATCH',
        `Guard lifecycleId "${guardData.lifecycleId}" disagrees with recording lifecycleId "${lifecycleId}".`
      );
    }
    lifecycleId = lifecycleId ?? guardData.lifecycleId;
  }

  if (existingHold) {
    if (lifecycleId && existingHold.lifecycleId !== lifecycleId) {
      throw new RetentionGovernanceError(
        'LIFECYCLE_MISMATCH',
        `Legal hold for "${cleanRecordingId}" is bound to lifecycle "${existingHold.lifecycleId}" and cannot be rebound to "${lifecycleId}".`
      );
    }
    lifecycleId = lifecycleId ?? existingHold.lifecycleId;
  }

  if (!lifecycleId) {
    throw new RetentionGovernanceError(
      recData ? 'MISSING_LIFECYCLE_ID' : 'RECORDING_NOT_FOUND',
      `Cannot resolve authoritative lifecycleId for recording "${cleanRecordingId}".`
    );
  }

  if (cleanExpectedLifecycleId && cleanExpectedLifecycleId !== lifecycleId) {
    throw new RetentionGovernanceError(
      'LIFECYCLE_MISMATCH',
      `Expected lifecycleId "${cleanExpectedLifecycleId}" does not match authoritative "${lifecycleId}".`
    );
  }

  const recOwner =
    typeof recData?.userId === 'string' && recData.userId.trim().length > 0
      ? recData.userId.trim()
      : undefined;
  const guardOwner =
    typeof guardData?.ownerUserId === 'string' && guardData.ownerUserId.trim().length > 0
      ? guardData.ownerUserId.trim()
      : undefined;
  const holdOwner = existingHold?.ownerUserId;

  const ownerCandidates = [recOwner, guardOwner, holdOwner].filter(Boolean) as string[];
  if (ownerCandidates.length === 0) {
    throw new RetentionGovernanceError(
      'MISSING_AUTHORITATIVE_IDENTITY',
      `Cannot resolve authoritative ownerUserId for recording "${cleanRecordingId}".`
    );
  }
  const ownerUserId = ownerCandidates[0];
  if (ownerCandidates.some((o) => o !== ownerUserId)) {
    throw new RetentionGovernanceError(
      'TENANT_MISMATCH',
      `Conflicting ownerUserId across durable records for recording "${cleanRecordingId}".`
    );
  }

  const orgCandidates: (string | null)[] = [];
  if (recData) {
    orgCandidates.push(
      resolveRecordOrgId({
        id: cleanRecordingId,
        organizationId: recData.organizationId,
        orgId: (recData as any).orgId,
      })
    );
  }
  if (guardData && guardData.organizationId !== undefined) {
    orgCandidates.push(guardData.organizationId ?? null);
  }
  if (existingHold) {
    orgCandidates.push(existingHold.organizationId ?? null);
  }
  if (orgCandidates.length === 0) {
    throw new RetentionGovernanceError(
      'MISSING_AUTHORITATIVE_IDENTITY',
      `Cannot resolve authoritative organizationId for recording "${cleanRecordingId}".`
    );
  }
  const organizationId = orgCandidates[0];
  if (orgCandidates.some((o) => o !== organizationId)) {
    throw new RetentionGovernanceError(
      'TENANT_MISMATCH',
      `Conflicting organizationId across durable records for recording "${cleanRecordingId}".`
    );
  }

  return { lifecycleId, ownerUserId, organizationId };
}

/**
 * Transactionally places an authoritative durable legal hold bound to recordingId and lifecycleId.
 * Survives recording document deletion and records a durable LegalHoldAuditEvent.
 */
export async function placeLegalHoldTransactionally(
  params: TransactionalLegalHoldBaseParams & { reason: string }
): Promise<{
  legalHold: RecordingLegalHoldRecord;
  auditEvent: LegalHoldAuditEvent;
  idempotent?: boolean;
}> {
  const { db, recordingId, expectedLifecycleId, actor, reason } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new RetentionGovernanceError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new RetentionGovernanceError('RECORDING_NOT_FOUND', 'Valid recordingId is required.');
  }

  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmedReason) {
    throw new RetentionGovernanceError(
      'INVALID_LEGAL_HOLD',
      'A non-empty reason is required to place a legal hold.'
    );
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new RetentionGovernanceError('INVALID_LEGAL_HOLD', 'Invalid legal hold timestamp.');
  }
  const timestamp = new Date(nowMs).toISOString();

  const recordingsColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const holdsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;
  const commitLocksColl =
    params.purgeCommitLocksCollectionName || RECORDING_PURGE_COMMIT_LOCKS_COLLECTION;
  const auditColl = params.auditEventsCollectionName || LEGAL_HOLD_AUDIT_EVENTS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const holdRef = db.collection(holdsColl).doc(cleanRecordingId);
  const commitLockRef = db.collection(commitLocksColl).doc(cleanRecordingId);
  const explicitAuditRef = params.eventId ? db.collection(auditColl).doc(params.eventId) : null;

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, holdSnap, commitLockSnap, explicitAuditSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(holdRef),
      tx.get(commitLockRef),
      explicitAuditRef ? tx.get(explicitAuditRef) : Promise.resolve(null),
    ]);

    if (params.onAfterReadsBeforeCommit) {
      await params.onAfterReadsBeforeCommit();
    }

    const recData =
      recSnap && recSnap.exists
        ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
        : null;

    let guardData: any = null;
    if (guardSnap && guardSnap.exists) {
      guardData = typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
      if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
        throw new RetentionGovernanceError(
          'MALFORMED_PURGE_GUARD',
          `Deletion guard for "${cleanRecordingId}" is malformed.`
        );
      }
    }

    let existingHold: RecordingLegalHoldRecord | null = null;
    if (holdSnap && holdSnap.exists) {
      const rawHold = typeof holdSnap.data === 'function' ? holdSnap.data() : holdSnap.data;
      if (!isValidLegalHoldRecord(rawHold, cleanRecordingId)) {
        throw new RetentionGovernanceError(
          'MALFORMED_LEGAL_HOLD_AUTHORITY',
          `Authoritative legal-hold record for "${cleanRecordingId}" is malformed.`
        );
      }
      existingHold = rawHold;
    }

    let existingLock: RecordingPurgeCommitLockRecord | null = null;
    if (commitLockSnap && commitLockSnap.exists) {
      const rawLock =
        typeof commitLockSnap.data === 'function' ? commitLockSnap.data() : commitLockSnap.data;
      if (!isValidPurgeCommitLockRecord(rawLock, cleanRecordingId)) {
        throw new RetentionGovernanceError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Purge commit lock for "${cleanRecordingId}" is malformed.`
        );
      }
      existingLock = rawLock;
    }

    const { lifecycleId, ownerUserId, organizationId } = resolveAuthoritativeHoldContext({
      cleanRecordingId,
      expectedLifecycleId,
      recData,
      guardData,
      existingHold,
    });

    if (existingLock) {
      if (existingLock.lifecycleId !== lifecycleId) {
        throw new RetentionGovernanceError(
          'LIFECYCLE_MISMATCH',
          `Purge commit lock for "${cleanRecordingId}" is bound to lifecycle "${existingLock.lifecycleId}", not "${lifecycleId}".`
        );
      }
      if (existingHold && existingLock.lastHoldGeneration > existingHold.generation) {
        throw new RetentionGovernanceError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Purge commit lock hold generation (${existingLock.lastHoldGeneration}) exceeds authoritative legal-hold generation (${existingHold.generation}) for "${cleanRecordingId}".`
        );
      }
    }

    assertRetentionOrLegalHoldAuthorized(actor, organizationId);

    if (guardData?.status === 'purged') {
      throw new RetentionGovernanceError(
        'RECORDING_ALREADY_PURGED',
        `Cannot place legal hold on recording "${cleanRecordingId}" (lifecycle "${lifecycleId}"): purge guard is in terminal "purged" state.`
      );
    }

    if (
      guardData?.status === 'purging' &&
      (!existingLock || existingLock.committedExecutionId === null)
    ) {
      throw new RetentionGovernanceError(
        'UNRESOLVED_PURGE_COMMIT_STATE',
        `Cannot place legal hold on recording "${cleanRecordingId}" (lifecycle "${lifecycleId}"): purge guard is in "purging" state without an authoritative committed purge lock.`
      );
    }

    if (existingLock && existingLock.committedExecutionId !== null) {
      throw new RetentionGovernanceError(
        'PURGE_ALREADY_COMMITTED',
        `Cannot place legal hold on recording "${cleanRecordingId}" (lifecycle "${lifecycleId}"): purge execution "${existingLock.committedExecutionId}" has already committed.`
      );
    }

    const isSameActiveHold =
      existingHold !== null &&
      existingHold.held === true &&
      existingHold.reason === trimmedReason &&
      existingHold.setBy === actor.uid &&
      (!recData || recData.legalHold === true);

    const lockAlreadySynced =
      existingLock !== null &&
      existingHold !== null &&
      existingLock.lastHoldGeneration === existingHold.generation &&
      existingLock.committedExecutionId === null;

    if (isSameActiveHold && lockAlreadySynced) {
      const existingAudit =
        explicitAuditSnap && explicitAuditSnap.exists
          ? ((typeof explicitAuditSnap.data === 'function'
              ? explicitAuditSnap.data()
              : explicitAuditSnap.data) as LegalHoldAuditEvent)
          : {
              eventId:
                params.eventId ??
                `lh_place_${cleanRecordingId}_g${existingHold.generation}_${nowMs}`,
              recordingId: cleanRecordingId,
              organizationId,
              action: 'LEGAL_HOLD_PLACED' as const,
              actorUserId: actor.uid,
              actorRole: isPlatformAdminActor(actor)
                ? ('platform_admin' as const)
                : resolveActorOrgRole(actor),
              reason: trimmedReason,
              previousReason: existingHold.reason ?? null,
              timestamp: existingHold.setAt ?? timestamp,
            };
      return { legalHold: existingHold, auditEvent: existingAudit, idempotent: true };
    }

    const nextGeneration =
      Math.max(existingHold?.generation ?? 0, existingLock?.lastHoldGeneration ?? 0) + 1;
    const nextHold: RecordingLegalHoldRecord = {
      recordingId: cleanRecordingId,
      lifecycleId,
      organizationId,
      ownerUserId,
      held: true,
      reason: trimmedReason,
      setBy: actor.uid,
      setAt: timestamp,
      releasedBy: null,
      releasedAt: null,
      releaseReason: null,
      generation: nextGeneration,
      updatedAt: timestamp,
    };

    const nextLock: RecordingPurgeCommitLockRecord = {
      recordingId: cleanRecordingId,
      lifecycleId,
      lastHoldGeneration: nextGeneration,
      committedExecutionId: null,
      committedExecutionGeneration: null,
      committedAt: null,
      lockVersion: (existingLock?.lockVersion ?? 0) + 1,
      updatedAt: timestamp,
    };

    const eventId = params.eventId ?? `lh_place_${cleanRecordingId}_g${nextGeneration}_${nowMs}`;
    const auditEvent: LegalHoldAuditEvent = {
      eventId,
      recordingId: cleanRecordingId,
      organizationId,
      action: 'LEGAL_HOLD_PLACED',
      actorUserId: actor.uid,
      actorRole: isPlatformAdminActor(actor) ? 'platform_admin' : resolveActorOrgRole(actor),
      reason: trimmedReason,
      previousReason: existingHold?.reason ?? recData?.legalHoldReason ?? null,
      timestamp,
    };

    tx.set(holdRef, nextHold);
    tx.set(commitLockRef, nextLock);
    tx.set(db.collection(auditColl).doc(eventId), auditEvent);

    if (recSnap && recSnap.exists) {
      const recPatch = {
        legalHold: true,
        legalHoldReason: trimmedReason,
        legalHoldSetBy: actor.uid,
        legalHoldSetAt: timestamp,
        updatedAt: timestamp,
      };
      if (typeof tx.update === 'function') {
        tx.update(recRef, recPatch);
      } else {
        tx.set(recRef, recPatch, { merge: true });
      }
    }

    return { legalHold: nextHold, auditEvent };
  });
}

/**
 * Transactionally releases an authoritative durable legal hold bound to recordingId and lifecycleId.
 * Supports release after recording document deletion when authoritative identity & hold exist.
 */
export async function releaseLegalHoldTransactionally(
  params: TransactionalLegalHoldBaseParams & { releaseReason: string }
): Promise<{
  legalHold: RecordingLegalHoldRecord;
  auditEvent: LegalHoldAuditEvent;
  idempotent?: boolean;
}> {
  const { db, recordingId, expectedLifecycleId, actor, releaseReason } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new RetentionGovernanceError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new RetentionGovernanceError('RECORDING_NOT_FOUND', 'Valid recordingId is required.');
  }

  const trimmedReason = typeof releaseReason === 'string' ? releaseReason.trim() : '';
  if (!trimmedReason) {
    throw new RetentionGovernanceError(
      'INVALID_LEGAL_HOLD',
      'A non-empty releaseReason is required to release a legal hold.'
    );
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new RetentionGovernanceError('INVALID_LEGAL_HOLD', 'Invalid release timestamp.');
  }
  const timestamp = new Date(nowMs).toISOString();

  const recordingsColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const holdsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;
  const commitLocksColl =
    params.purgeCommitLocksCollectionName || RECORDING_PURGE_COMMIT_LOCKS_COLLECTION;
  const auditColl = params.auditEventsCollectionName || LEGAL_HOLD_AUDIT_EVENTS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const holdRef = db.collection(holdsColl).doc(cleanRecordingId);
  const commitLockRef = db.collection(commitLocksColl).doc(cleanRecordingId);
  const explicitAuditRef = params.eventId ? db.collection(auditColl).doc(params.eventId) : null;

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, holdSnap, commitLockSnap, explicitAuditSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(holdRef),
      tx.get(commitLockRef),
      explicitAuditRef ? tx.get(explicitAuditRef) : Promise.resolve(null),
    ]);

    if (params.onAfterReadsBeforeCommit) {
      await params.onAfterReadsBeforeCommit();
    }

    const recData =
      recSnap && recSnap.exists
        ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
        : null;

    let guardData: any = null;
    if (guardSnap && guardSnap.exists) {
      guardData = typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
      if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
        throw new RetentionGovernanceError(
          'MALFORMED_PURGE_GUARD',
          `Deletion guard for "${cleanRecordingId}" is malformed.`
        );
      }
    }

    let existingHold: RecordingLegalHoldRecord | null = null;
    if (holdSnap && holdSnap.exists) {
      const rawHold = typeof holdSnap.data === 'function' ? holdSnap.data() : holdSnap.data;
      if (!isValidLegalHoldRecord(rawHold, cleanRecordingId)) {
        throw new RetentionGovernanceError(
          'MALFORMED_LEGAL_HOLD_AUTHORITY',
          `Authoritative legal-hold record for "${cleanRecordingId}" is malformed.`
        );
      }
      existingHold = rawHold;
    }

    let existingLock: RecordingPurgeCommitLockRecord | null = null;
    if (commitLockSnap && commitLockSnap.exists) {
      const rawLock =
        typeof commitLockSnap.data === 'function' ? commitLockSnap.data() : commitLockSnap.data;
      if (!isValidPurgeCommitLockRecord(rawLock, cleanRecordingId)) {
        throw new RetentionGovernanceError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Purge commit lock for "${cleanRecordingId}" is malformed.`
        );
      }
      existingLock = rawLock;
    }

    const { lifecycleId, ownerUserId, organizationId } = resolveAuthoritativeHoldContext({
      cleanRecordingId,
      expectedLifecycleId,
      recData,
      guardData,
      existingHold,
    });

    if (existingLock) {
      if (existingLock.lifecycleId !== lifecycleId) {
        throw new RetentionGovernanceError(
          'LIFECYCLE_MISMATCH',
          `Purge commit lock for "${cleanRecordingId}" is bound to lifecycle "${existingLock.lifecycleId}", not "${lifecycleId}".`
        );
      }
      if (existingHold && existingLock.lastHoldGeneration > existingHold.generation) {
        throw new RetentionGovernanceError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Purge commit lock hold generation (${existingLock.lastHoldGeneration}) exceeds authoritative legal-hold generation (${existingHold.generation}) for "${cleanRecordingId}".`
        );
      }
    }

    assertRetentionOrLegalHoldAuthorized(actor, organizationId);

    if (guardData?.status === 'purged') {
      throw new RetentionGovernanceError(
        'RECORDING_ALREADY_PURGED',
        `Cannot release legal hold on recording "${cleanRecordingId}" (lifecycle "${lifecycleId}"): purge guard is in terminal "purged" state.`
      );
    }

    if (
      guardData?.status === 'purging' &&
      (!existingLock || existingLock.committedExecutionId === null)
    ) {
      throw new RetentionGovernanceError(
        'UNRESOLVED_PURGE_COMMIT_STATE',
        `Cannot release legal hold on recording "${cleanRecordingId}" (lifecycle "${lifecycleId}"): purge guard is in "purging" state without an authoritative committed purge lock.`
      );
    }

    if (
      params.eventId &&
      explicitAuditSnap &&
      explicitAuditSnap.exists &&
      existingHold &&
      existingHold.held === false &&
      existingHold.releaseReason === trimmedReason &&
      existingHold.releasedBy === actor.uid &&
      (!existingLock || existingLock.lastHoldGeneration === existingHold.generation)
    ) {
      const existingAudit = (
        typeof explicitAuditSnap.data === 'function'
          ? explicitAuditSnap.data()
          : explicitAuditSnap.data
      ) as LegalHoldAuditEvent;
      return { legalHold: existingHold, auditEvent: existingAudit, idempotent: true };
    }

    if (existingHold) {
      if (existingHold.held !== true) {
        throw new RetentionGovernanceError(
          'LEGAL_HOLD_NOT_ACTIVE',
          `Recording "${cleanRecordingId}" does not have an active legal hold.`
        );
      }
    } else if (recData?.legalHold !== true) {
      throw new RetentionGovernanceError(
        'LEGAL_HOLD_NOT_ACTIVE',
        `Recording "${cleanRecordingId}" does not have an active legal hold (or authoritative hold record is missing).`
      );
    }

    const nextGeneration =
      Math.max(existingHold?.generation ?? 0, existingLock?.lastHoldGeneration ?? 0) + 1;
    const nextHold: RecordingLegalHoldRecord = {
      recordingId: cleanRecordingId,
      lifecycleId,
      organizationId,
      ownerUserId,
      held: false,
      reason: existingHold?.reason ?? recData?.legalHoldReason ?? null,
      setBy: existingHold?.setBy ?? recData?.legalHoldSetBy ?? null,
      setAt: existingHold?.setAt ?? recData?.legalHoldSetAt ?? null,
      releasedBy: actor.uid,
      releasedAt: timestamp,
      releaseReason: trimmedReason,
      generation: nextGeneration,
      updatedAt: timestamp,
    };

    // Preserve committed execution fields if commitment has already occurred; release never clears or resets them.
    const nextLock: RecordingPurgeCommitLockRecord = {
      recordingId: cleanRecordingId,
      lifecycleId,
      lastHoldGeneration: nextGeneration,
      committedExecutionId: existingLock?.committedExecutionId ?? null,
      committedExecutionGeneration: existingLock?.committedExecutionGeneration ?? null,
      committedAt: existingLock?.committedAt ?? null,
      lockVersion: (existingLock?.lockVersion ?? 0) + 1,
      updatedAt: timestamp,
    };

    const eventId = params.eventId ?? `lh_release_${cleanRecordingId}_g${nextGeneration}_${nowMs}`;
    const auditEvent: LegalHoldAuditEvent = {
      eventId,
      recordingId: cleanRecordingId,
      organizationId,
      action: 'LEGAL_HOLD_RELEASED',
      actorUserId: actor.uid,
      actorRole: isPlatformAdminActor(actor) ? 'platform_admin' : resolveActorOrgRole(actor),
      reason: trimmedReason,
      previousReason: existingHold?.reason ?? recData?.legalHoldReason ?? null,
      timestamp,
    };

    tx.set(holdRef, nextHold);
    tx.set(commitLockRef, nextLock);
    tx.set(db.collection(auditColl).doc(eventId), auditEvent);

    if (recSnap && recSnap.exists) {
      const recPatch = {
        legalHold: false,
        legalHoldReason: null,
        legalHoldSetBy: null,
        legalHoldSetAt: null,
        updatedAt: timestamp,
      };
      if (typeof tx.update === 'function') {
        tx.update(recRef, recPatch);
      } else {
        tx.set(recRef, recPatch, { merge: true });
      }
    }

    return { legalHold: nextHold, auditEvent };
  });
}

