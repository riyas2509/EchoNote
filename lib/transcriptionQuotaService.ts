/**
 * lib/transcriptionQuotaService.ts
 *
 * EchoNote Workstream 2, Step 2.5Q: Hardened Server-Side Transcription Quota Accounting Foundation
 *
 * Remediations & Architectural Invariants:
 * 1. Tenant-Scoped Reservation Document Keys (Fix for F-02):
 *    - All reservation document keys are derived deterministically as `${cleanUserId}_${cleanReservationId}`
 *      via `deriveQuotaReservationKey()`. Cross-user identical reservation IDs produce separate document paths.
 * 2. Complete Safe Lease Lifecycle & In-Flight Recovery (Fix for F-01):
 *    - Explicit states: 'reserved' (pre-inference) -> 'inference_in_flight' -> 'settled' | 'released' | 'recovery_required'.
 *    - Pre-inference reservations maintain a bounded lease (`leaseExpiresAt`). Expired pre-inference records
 *      can be safely reclaimed, restoring user reserved quota.
 *    - In-flight inference maintains lease via token-fenced heartbeats (`heartbeatQuota`).
 *    - If an in-flight lease expires, it transitions to 'recovery_required' with a rotated fencing token.
 *      Reserved quota is PRESERVED (never prematurely released while external Gemini may still be running).
 *    - Stale workers are permanently blocked from settling once recovery takes ownership.
 * 3. Preserved Billing Period Information & Explicit Rollover (Fix for F-03):
 *    - Snapshots `billingPeriodSnapshot` (subscription dates, cycle, plan, limit) upon reservation.
 *    - Settlement detects billing cycle changes explicitly, exposing typed reconciliation metadata.
 * 4. Dual Top-up Compatibility & Safe Fail-Closed Precedence:
 *    - Updates `minuteTopupBalance` and `extraMinutes` in lockstep.
 *    - Conflicts trigger `QuotaConflictError('TOPUP_BALANCE_CONFLICT')`. Never guesses or grants extra minutes.
 * 5. Atomic Firestore Transactions:
 *    - All reads strictly precede all writes inside `runTransaction`.
 *    - All mutations are protected by cryptographically unique `operationId` fencing tokens.
 */

import crypto from 'crypto';
import { getAdminFirestore } from './firebaseAdmin.ts';
import { PLAN_FEATURES } from '../config/planConfig.ts';
import { SubscriptionTier } from '../types.ts';
import {
  resolveAuthoritativeUserEntitlement,
} from './aiRequestQuotaService.ts';

export const QUOTA_RESERVATIONS_COLLECTION = 'transcription_quota_reservations';
export const QUOTA_LATE_EVIDENCE_COLLECTION = 'transcription_quota_late_evidence';
export const QUOTA_INTEGRITY_INCIDENTS_COLLECTION = 'transcription_quota_integrity_incidents';
export const USERS_COLLECTION = 'users';

export const DEFAULT_PRE_INFERENCE_LEASE_MS = 5 * 60 * 1000;   // 5 minutes to start inference
export const DEFAULT_INFERENCE_LEASE_MS = 5 * 60 * 1000;       // 5 minutes initial inference lease
export const DEFAULT_HEARTBEAT_EXTENSION_MS = 2 * 60 * 1000;   // 2 minutes extension per heartbeat
export const MAX_RESERVATION_LIFETIME_MS = 30 * 60 * 1000;     // 30 minutes absolute ceiling

export type QuotaReservationStatus =
  | 'reserved'              // Pre-inference reservation; quota locked
  | 'inference_in_flight'   // Gemini inference active; renewed by heartbeats
  | 'settled'               // Completed successfully; usage billed
  | 'released'              // Cancelled or pre-inference expired; quota returned
  | 'recovery_required'     // Inference lease expired; outcome uncertain; quota held; stale workers blocked
  | 'integrity_hold';       // Accounting invariant failure; frozen pending manual/admin reconciliation

export class QuotaValidationError extends Error {
  constructor(message: string, public readonly code: string = 'INVALID_QUOTA_INPUT') {
    super(`[${code}] ${message}`);
    this.name = 'QuotaValidationError';
  }
}

export class QuotaConflictError extends Error {
  constructor(message: string, public readonly code: string = 'TOPUP_BALANCE_CONFLICT') {
    super(`[${code}] ${message}`);
    this.name = 'QuotaConflictError';
  }
}

export interface BillingPeriodSnapshot {
  plan: SubscriptionTier;
  subscriptionStartDate?: string;
  nextRefreshDate?: string;
  billingCycle?: string;
  monthlyMinuteLimit?: number;
}

export interface TranscriptionQuotaReservationRecord {
  reservationId: string;
  userId: string;
  reservationKey: string;
  operationId: string;
  organizationId?: string;
  inferenceOperationId?: string;
  recoveryGeneration?: number;
  estimatedMinutes: number;
  actualMinutes?: number;
  status: QuotaReservationStatus;
  leaseExpiresAt: number;
  lastHeartbeatAt?: number;
  inferenceStartedAt?: number;
  recoveryRequiredAt?: number;
  integrityHoldAt?: number;
  integrityHoldReason?: string;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
  releasedAt?: string;
  releaseReason?: string;
  billingPeriodSnapshot?: BillingPeriodSnapshot;
}

export interface ReserveQuotaParams {
  userId: string;
  reservationId: string;
  estimatedMinutes: number;
  organizationId?: string | null;
  leaseDurationMs?: number;
  now?: number;
}

export interface ReserveQuotaResult {
  success: boolean;
  reservationId: string;
  reservationKey: string;
  operationId?: string;
  estimatedMinutes?: number;
  alreadyReserved?: boolean;
  leaseExpiresAt?: number;
  availableMinutes?: number;
  error?: string;
  errorCode?: string;
}

export interface StartInferenceParams {
  userId: string;
  reservationId: string;
  operationId: string;
  leaseDurationMs?: number;
  now?: number;
}

export interface StartInferenceResult {
  success: boolean;
  reservationId: string;
  operationId: string;
  inferenceOperationId?: string;
  leaseExpiresAt?: number;
  alreadyStarted?: boolean;
  error?: string;
  errorCode?: string;
}

export interface HeartbeatQuotaParams {
  userId: string;
  reservationId: string;
  operationId: string;
  extensionMs?: number;
  now?: number;
}

export interface HeartbeatQuotaResult {
  success: boolean;
  reservationId: string;
  operationId: string;
  renewed?: boolean;
  leaseExpiresAt?: number;
  error?: string;
  errorCode?: string;
}

export interface SettleQuotaParams {
  userId: string;
  reservationId: string;
  operationId: string;
  actualMinutes: number;
  allowCrossBillingPeriodSettlement?: boolean;
  now?: number;
}

export interface SettleQuotaResult {
  success: boolean;
  reservationId: string;
  operationId: string;
  inferenceOperationId?: string;
  settledMinutes?: number;
  alreadySettled?: boolean;
  monthlyMinutesUsed?: number;
  minuteTopupBalance?: number;
  remainingMinutes?: number;
  billingPeriodRolloverDetected?: boolean;
  billingPeriodReconciliationRequired?: boolean;
  reconciliationMessage?: string;
  error?: string;
  errorCode?: string;
}

export interface ReleaseQuotaParams {
  userId: string;
  reservationId: string;
  operationId: string;
  reason?: string;
  now?: number;
}

export interface ReleaseQuotaResult {
  success: boolean;
  reservationId: string;
  operationId: string;
  inferenceOperationId?: string;
  releasedMinutes?: number;
  alreadyReleased?: boolean;
  error?: string;
  errorCode?: string;
}

export interface QuotaScavengerCursor {
  leaseExpiresAt: number;
  key: string;
}

export function encodeScavengerCursor(cursor: QuotaScavengerCursor): string {
  const payload = JSON.stringify({ l: cursor.leaseExpiresAt, k: cursor.key });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

export function decodeScavengerCursor(token: string): QuotaScavengerCursor | null {
  if (!token || typeof token !== 'string') return null;
  try {
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.l === 'number' && typeof parsed?.k === 'string') {
      return { leaseExpiresAt: parsed.l, key: parsed.k };
    }
    if (typeof parsed?.leaseExpiresAt === 'number' && typeof parsed?.key === 'string') {
      return { leaseExpiresAt: parsed.leaseExpiresAt, key: parsed.key };
    }
    return null;
  } catch {
    return null;
  }
}

export interface ScavengerDiagnostic {
  reservationKey: string;
  userId?: string;
  code:
    | 'MALFORMED_RECORD'
    | 'MALFORMED_TIMESTAMP'
    | 'MISSING_USER_DOCUMENT'
    | 'CONCURRENT_UPDATE_SKIPPED'
    | 'LEASE_EXTENDED_SKIPPED'
    | 'TERMINAL_STATE_SKIPPED'
    | 'TRANSACTION_CONFLICT'
    | 'INTEGRITY_HOLD_TRIGGERED'
    | 'USER_LOCKED_SKIPPED';
  message: string;
  rawRecord?: any;
}

export interface ReapExpiredReservationsParams {
  pageSize?: number;
  startAfterKey?: string;
  pageToken?: string;
  cursor?: string;
  now?: number;
}

export interface ReapedAction {
  reservationKey: string;
  reservationId: string;
  userId: string;
  inferenceOperationId?: string;
  action: 'reclaimed_pre_inference' | 'marked_recovery_required' | 'marked_integrity_hold';
  minutesAffected: number;
  reason: string;
}

export interface ReapExpiredReservationsResult {
  scannedCount: number;
  reclaimedCount: number;
  recoveryRequiredCount: number;
  integrityHoldCount: number;
  skippedCount: number;
  actions: ReapedAction[];
  diagnostics: ScavengerDiagnostic[];
  nextPageToken?: string;
}

export type QuotaIntegrityIncidentType =
  | 'RESERVED_MINUTES_UNDERFLOW'
  | 'NEGATIVE_AGGREGATE'
  | 'NON_FINITE_AGGREGATE'
  | 'INVALID_RESERVATION_ESTIMATE'
  | 'CONFLICTING_LATE_EVIDENCE';

export type QuotaIntegrityOperation =
  | 'settle'
  | 'release'
  | 'reap_pre_inference'
  | 'reconcile_recovery';

export type QuotaIntegrityIncidentStatus =
  | 'open'
  | 'investigating'
  | 'resolved'
  | 'waived';

export interface TranscriptionQuotaIntegrityIncidentRecord {
  schemaVersion: number;
  incidentId: string;
  reservationKey: string;
  reservationId: string;
  userId: string;
  organizationId?: string;
  incidentType: QuotaIntegrityIncidentType;
  operation: QuotaIntegrityOperation;
  expectedDecrement: number | null;
  expectedDecrementDiagnostic?: string;
  observedAggregate: number | null;
  observedAggregateDiagnostic?: string;
  underflowDelta: number | null;
  originalStatus: QuotaReservationStatus;
  operationId: string;
  inferenceOperationId?: string;
  recoveryGeneration?: number;
  firstDetectedAt: string;
  updatedAt: string;
  /**
   * Attempt Count Contract:
   * Counts repeated attempts to mutate or reconcile reserved-minute accounting
   * after an integrity incident (e.g. repeated settlement or release attempts)—not
   * every ordinary lifecycle rejection (such as reserve, startInference, heartbeat,
   * or recordLateCompletionEvidence).
   */
  attemptCount: number;
  incidentStatus: QuotaIntegrityIncidentStatus;
  resolution?: {
    resolvedAt: string;
    resolvedBy: string;
    resolutionType: 'aggregate_corrected' | 'reservation_released' | 'manually_waived';
    notes: string;
  };
}

/**
 * Per-User Administrative Reconciliation Lock
 *
 * Implements a mutual exclusion lease on `users/{userId}` to prevent concurrent
 * worker mutations (reservations, settlements, releases, scavenger reclaims, late evidence)
 * during administrative inspection and aggregate repair.
 *
 * Identity fields are strictly server-derived and must only be supplied by an
 * authenticated administrative executor.
 */
export interface UserReconciliationLock {
  lockId: string;
  lockedAt: number;
  expiresAt: number;
  lockedByHuman: string;
  lockedByService: string;
  fencingToken: number;
  planId?: string;
}

export const DEFAULT_RECONCILIATION_LOCK_LEASE_MS = 120_000; // 2 minutes
export const MAX_RECONCILIATION_LOCK_LEASE_MS = 600_000;     // 10 minutes
export const MIN_RECONCILIATION_LOCK_LEASE_MS = 5_000;       // 5 seconds
export const MAX_RECONCILIATION_SESSION_MS = 3_600_000;      // 1 hour absolute session ceiling

export const MIN_VALID_TIMESTAMP_MS = 1_577_836_800_000;     // 2020-01-01T00:00:00.000Z
export const MAX_VALID_TIMESTAMP_MS = 4_102_444_800_000;     // 2100-01-01T00:00:00.000Z
export const MAX_LOCK_CLOCK_SKEW_MS = 60_000;                 // 60 seconds allowable future clock skew

/**
 * Validates that a value is a safe integer millisecond timestamp within the valid epoch range [2020-01-01, 2100-01-01].
 */
export function isValidReconciliationTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_VALID_TIMESTAMP_MS &&
    value <= MAX_VALID_TIMESTAMP_MS
  );
}

/**
 * Formats a millisecond timestamp safely as an ISO 8601 string.
 * Never throws RangeError or TypeError under any circumstance.
 * If the value is a safe integer within the supported JavaScript Date range [-8.64e15, +8.64e15],
 * returns the ISO string. Otherwise, returns a safe diagnostic string representation.
 */
export function formatTimestampSafe(ms: unknown): string {
  if (
    typeof ms !== 'number' ||
    !Number.isSafeInteger(ms) ||
    ms < -8_640_000_000_000_000 ||
    ms > 8_640_000_000_000_000
  ) {
    return String(ms);
  }
  try {
    return new Date(ms).toISOString();
  } catch (_) {
    return String(ms);
  }
}

export interface ResolveClockResult {
  valid: boolean;
  now?: number;
  error?: string;
}

/**
 * Resolves and validates a caller-supplied clock timestamp.
 * - If omitted (undefined), defaults safely to Date.now().
 * - If explicitly supplied, strictly requires a safe integer within [MIN_VALID_TIMESTAMP_MS, MAX_VALID_TIMESTAMP_MS].
 * - Returns a typed validation failure for any invalid value (NaN, Infinity, negative, zero, fractional, out-of-range).
 */
export function resolveClockTimestamp(suppliedNow: unknown): ResolveClockResult {
  if (suppliedNow === undefined) {
    const defaultNow = Date.now();
    if (!isValidReconciliationTimestamp(defaultNow)) {
      return {
        valid: false,
        error: `System clock Date.now() (${defaultNow}) is outside valid timestamp range [${MIN_VALID_TIMESTAMP_MS}, ${MAX_VALID_TIMESTAMP_MS}].`
      };
    }
    return { valid: true, now: defaultNow };
  }
  if (isValidReconciliationTimestamp(suppliedNow)) {
    return { valid: true, now: suppliedNow };
  }
  return {
    valid: false,
    error: `Invalid caller-supplied timestamp: must be an omitted value or a safe integer millisecond timestamp between ${MIN_VALID_TIMESTAMP_MS} (2020-01-01) and ${MAX_VALID_TIMESTAMP_MS} (2100-01-01).`
  };
}

export interface UserReconciliationLockCheckResult {
  locked: boolean;
  malformed?: boolean;
  lock?: UserReconciliationLock;
  reason?: string;
}

export interface AcquireQuotaReconciliationLockParams {
  userId: string;
  lockedByHuman: string;
  lockedByService: string;
  planId?: string;
  leaseDurationMs?: number;
  now?: number;
}

export interface AcquireQuotaReconciliationLockResult {
  success: boolean;
  userId: string;
  lockId?: string;
  fencingToken?: number;
  expiresAt?: number;
  error?: string;
  errorCode?: string;
}

export interface RenewQuotaReconciliationLockParams {
  userId: string;
  lockId: string;
  fencingToken: number;
  extensionMs?: number;
  now?: number;
}

export interface RenewQuotaReconciliationLockResult {
  success: boolean;
  userId: string;
  lockId: string;
  fencingToken: number;
  expiresAt?: number;
  error?: string;
  errorCode?: string;
}

export interface ReleaseQuotaReconciliationLockParams {
  userId: string;
  lockId: string;
  fencingToken: number;
  now?: number;
}

export interface ReleaseQuotaReconciliationLockResult {
  success: boolean;
  userId: string;
  lockId: string;
  fencingToken: number;
  error?: string;
  errorCode?: string;
}

export interface UserQuotaStatusResult {
  userId: string;
  plan: SubscriptionTier;
  monthlyLimit: number;
  monthlyUsed: number;
  topupBalance: number;
  reservedMinutes: number;
  availableMinutes: number;
}

export interface GeminiTokenUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

export interface TranscriptionLateCompletionEvidenceRecord {
  schemaVersion: number;
  evidenceKey: string;
  reservationKey: string;
  reservationId: string;
  userId: string;
  organizationId?: string;
  inferenceOperationId: string;
  audioDurationSeconds: number;
  billableMinutes: number;
  tokenUsage?: GeminiTokenUsageMetadata;
  finishReason?: string;
  recordedAt: string;
  updatedAt: string;
}

export interface RecordLateCompletionEvidenceParams {
  userId: string;
  reservationId: string;
  reservationKey?: string;
  organizationId?: string | null;
  inferenceOperationId: string;
  audioDurationSeconds: number;
  billableMinutes?: number;
  tokenUsage?: GeminiTokenUsageMetadata;
  finishReason?: string;
  now?: number;
}

export interface RecordLateCompletionEvidenceResult {
  success: boolean;
  reservationId: string;
  reservationKey: string;
  evidenceKey: string;
  inferenceOperationId: string;
  alreadyRecorded?: boolean;
  evidence?: TranscriptionLateCompletionEvidenceRecord;
  error?: string;
  errorCode?: string;
}

export interface ReconcileRecoveryReservationParams {
  userId: string;
  reservationId: string;
  outcome: 'settled' | 'released';
  inferenceOperationId?: string;
  expectedRecoveryGeneration?: number;
  expectedOperationId?: string;
  organizationId?: string | null;
  actualMinutes?: number;
  verifiedNonExecution?: boolean;
  reason?: string;
  allowCrossBillingPeriodSettlement?: boolean;
  reconciliationLockCredentials?: {
    lockId: string;
    fencingToken: number;
  };
  now?: number;
}

export interface ReconcileRecoveryReservationResult {
  success: boolean;
  reservationId: string;
  reservationKey: string;
  outcome?: 'settled' | 'released';
  inferenceOperationId?: string;
  recoveryGeneration?: number;
  settledMinutes?: number;
  releasedMinutes?: number;
  alreadyReconciled?: boolean;
  monthlyMinutesUsed?: number;
  minuteTopupBalance?: number;
  remainingMinutes?: number;
  billingPeriodRolloverDetected?: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Validates minute duration inputs.
 * Must be a positive, finite, integer value >= 1.
 */
export function validateDurationMinutes(minutes: unknown, paramName: string = 'minutes'): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) {
    throw new QuotaValidationError(
      `Invalid ${paramName}: must be a finite number. Received: ${minutes}`,
      'INVALID_MINUTE_VALUE'
    );
  }
  if (!Number.isInteger(minutes)) {
    throw new QuotaValidationError(
      `Invalid ${paramName}: must be an integer (billable duration rounds up to full minutes). Received: ${minutes}`,
      'NON_INTEGER_MINUTE_VALUE'
    );
  }
  if (minutes < 1) {
    throw new QuotaValidationError(
      `Invalid ${paramName}: must be at least 1 minute (minimum billing increment). Received: ${minutes}`,
      'MINIMUM_MINUTE_VIOLATION'
    );
  }
  return minutes;
}

/**
 * Validates non-empty string identifiers.
 */
export function validateIdentifier(id: unknown, paramName: string): string {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new QuotaValidationError(
      `Invalid ${paramName}: must be a non-empty string.`,
      'INVALID_IDENTIFIER'
    );
  }
  return id.trim();
}

/**
 * Validates an immutable inference operation identifier.
 * Fails closed without guessing or fabricating identities for missing or malformed inputs.
 */
export function validateInferenceOperationId(identity: unknown): string {
  if (typeof identity !== 'string' || identity.trim().length === 0 || identity.length > 128) {
    throw new QuotaValidationError(
      'Inference operation ID must be a non-empty string of at most 128 characters.',
      'INVALID_INFERENCE_IDENTITY'
    );
  }
  return identity.trim();
}

/**
 * Deterministically derives a tenant-isolated document key for quota reservations.
 * Scopes reservation document IDs to the authenticated user account.
 */
export function deriveQuotaReservationKey(userId: string, reservationId: string): string {
  const cleanUserId = validateIdentifier(userId, 'userId');
  const cleanReservationId = validateIdentifier(reservationId, 'reservationId');
  return `${cleanUserId}_${cleanReservationId}`;
}

/**
 * Deterministically derives a document key for late completion evidence.
 * Maps 1:1 to the canonical reservation key.
 */
export function deriveLateEvidenceKey(userId: string, reservationId: string): string {
  return deriveQuotaReservationKey(userId, reservationId);
}

/**
 * Deterministically derives an incident document key.
 * Scoped to the authenticated user and reservation to avoid cross-tenant collisions.
 */
export function deriveIntegrityIncidentKey(userId: string, reservationId: string): string {
  return deriveQuotaReservationKey(userId, reservationId);
}

export interface AggregateVerificationResult {
  valid: boolean;
  incidentType?: QuotaIntegrityIncidentType;
  observedAggregate: number | null;
  observedDiagnostic?: string;
  underflowDelta: number | null;
  reason?: string;
}

/**
 * Validates the observed user reservation aggregate against the expected decrement.
 * Enforces transaction-level invariants:
 * - Aggregate must be a finite, non-negative number.
 * - Aggregate must be >= expectedDecrement.
 * - Fails closed with typed diagnostics when invalid.
 */
export function verifyReservedAggregate(
  rawAggregate: unknown,
  expectedDecrement: number
): AggregateVerificationResult {
  if (typeof rawAggregate !== 'number' || !Number.isFinite(rawAggregate)) {
    return {
      valid: false,
      incidentType: 'NON_FINITE_AGGREGATE',
      observedAggregate: null,
      observedDiagnostic: String(rawAggregate),
      underflowDelta: null,
      reason: `Observed transcriptionReservedMinutes is non-finite or non-numeric: ${String(rawAggregate)}`
    };
  }

  if (rawAggregate < 0) {
    return {
      valid: false,
      incidentType: 'NEGATIVE_AGGREGATE',
      observedAggregate: rawAggregate,
      underflowDelta: expectedDecrement - rawAggregate,
      reason: `Observed transcriptionReservedMinutes is negative: ${rawAggregate}`
    };
  }

  if (rawAggregate < expectedDecrement) {
    return {
      valid: false,
      incidentType: 'RESERVED_MINUTES_UNDERFLOW',
      observedAggregate: rawAggregate,
      underflowDelta: expectedDecrement - rawAggregate,
      reason: `Observed transcriptionReservedMinutes (${rawAggregate}) is less than expected decrement (${expectedDecrement})`
    };
  }

  return {
    valid: true,
    observedAggregate: rawAggregate,
    underflowDelta: 0
  };
}

export interface ReservationEstimateVerificationResult {
  valid: boolean;
  expectedDecrement: number | null;
  expectedDecrementDiagnostic?: string;
  reason?: string;
}

/**
 * Validates the reservation estimate (estimatedMinutes) on disk.
 *
 * Rules:
 * - Must be a finite number.
 * - Must be an integer (billable duration rounds up to full minutes).
 * - Must be at least 1 minute (minimum billing increment).
 *
 * On invalid inputs (e.g. negative, zero, fractional, string, null, undefined, NaN, Infinity):
 * Returns valid: false, expectedDecrement: null, and a safe string representation in expectedDecrementDiagnostic.
 * Never throws or allows invalid types to enter numeric incident or billing calculations.
 */
export function verifyReservationEstimate(rawEstimate: unknown): ReservationEstimateVerificationResult {
  if (typeof rawEstimate !== 'number' || !Number.isFinite(rawEstimate)) {
    let diagnostic: string;
    if (typeof rawEstimate === 'number') {
      if (Number.isNaN(rawEstimate)) {
        diagnostic = 'NaN';
      } else if (rawEstimate === Infinity) {
        diagnostic = 'Infinity';
      } else if (rawEstimate === -Infinity) {
        diagnostic = '-Infinity';
      } else {
        diagnostic = String(rawEstimate);
      }
    } else if (rawEstimate === null) {
      diagnostic = 'null';
    } else if (rawEstimate === undefined) {
      diagnostic = 'undefined';
    } else if (typeof rawEstimate === 'object') {
      try {
        diagnostic = JSON.stringify(rawEstimate);
      } catch {
        diagnostic = '[object]';
      }
    } else {
      diagnostic = String(rawEstimate);
    }

    return {
      valid: false,
      expectedDecrement: null,
      expectedDecrementDiagnostic: diagnostic,
      reason: `Reservation estimatedMinutes is non-finite or non-numeric: ${diagnostic}`
    };
  }

  if (!Number.isInteger(rawEstimate)) {
    return {
      valid: false,
      expectedDecrement: null,
      expectedDecrementDiagnostic: String(rawEstimate),
      reason: `Reservation estimatedMinutes must be an integer: ${rawEstimate}`
    };
  }

  if (rawEstimate < 1) {
    return {
      valid: false,
      expectedDecrement: null,
      expectedDecrementDiagnostic: String(rawEstimate),
      reason: `Reservation estimatedMinutes must be at least 1: ${rawEstimate}`
    };
  }

  return {
    valid: true,
    expectedDecrement: rawEstimate
  };
}

/**
 * Validates whether a user account is currently under an active reconciliation lock.
 *
 * Rules:
 * - Absent or explicitly null/undefined `reconciliationLock`: unlocked ({ locked: false }).
 * - If present, MUST be a non-null, non-array object.
 * - Required identity and timing fields MUST be valid:
 *   - non-empty string `lockId`
 *   - positive safe integer `fencingToken` (>= 1)
 *   - safe integer `lockedAt` within [MIN_VALID_TIMESTAMP_MS, MAX_VALID_TIMESTAMP_MS]
 *   - safe integer `expiresAt` within [MIN_VALID_TIMESTAMP_MS, MAX_VALID_TIMESTAMP_MS]
 *   - timeline ordering: `expiresAt > lockedAt`
 *   - future acquisition protection: `lockedAt <= now + MAX_LOCK_CLOCK_SKEW_MS`
 * - Present but malformed records FAIL CLOSED ({ locked: true, malformed: true }).
 *   They are NEVER treated as expired or unlocked.
 * - Structurally valid records:
 *   - `expiresAt <= now`: expired and unlocked ({ locked: false, lock }).
 *   - `expiresAt > now`: active and locked ({ locked: true, malformed: false, lock, reason }).
 */
export function isUserReconciliationLocked(
  userData: Record<string, any> | undefined | null,
  now: number
): UserReconciliationLockCheckResult {
  if (!userData || userData.reconciliationLock === undefined || userData.reconciliationLock === null) {
    return { locked: false };
  }

  const rawLock = userData.reconciliationLock;
  if (typeof rawLock !== 'object' || rawLock === null || Array.isArray(rawLock)) {
    return {
      locked: true,
      malformed: true,
      reason: 'Malformed reconciliationLock: must be a non-null, non-array object.'
    };
  }

  if (typeof rawLock.lockId !== 'string' || rawLock.lockId.trim().length === 0) {
    return {
      locked: true,
      malformed: true,
      reason: 'Malformed reconciliationLock: missing or invalid lockId (must be a non-empty string).'
    };
  }

  if (typeof rawLock.fencingToken !== 'number' || !Number.isSafeInteger(rawLock.fencingToken) || rawLock.fencingToken < 1) {
    return {
      locked: true,
      malformed: true,
      reason: 'Malformed reconciliationLock: missing or invalid fencingToken (must be a positive safe integer).'
    };
  }

  if (!isValidReconciliationTimestamp(rawLock.lockedAt)) {
    return {
      locked: true,
      malformed: true,
      reason: `Malformed reconciliationLock: missing or invalid lockedAt (${String(rawLock.lockedAt)}; must be a safe integer millisecond timestamp within valid epoch range [${MIN_VALID_TIMESTAMP_MS}, ${MAX_VALID_TIMESTAMP_MS}]).`
    };
  }

  if (!isValidReconciliationTimestamp(rawLock.expiresAt)) {
    return {
      locked: true,
      malformed: true,
      reason: `Malformed reconciliationLock: missing or invalid expiresAt (${String(rawLock.expiresAt)}; must be a safe integer millisecond timestamp within valid epoch range [${MIN_VALID_TIMESTAMP_MS}, ${MAX_VALID_TIMESTAMP_MS}]).`
    };
  }

  if (rawLock.expiresAt <= rawLock.lockedAt) {
    return {
      locked: true,
      malformed: true,
      reason: `Malformed reconciliationLock: inverted timeline (expiresAt ${rawLock.expiresAt} must be strictly later than lockedAt ${rawLock.lockedAt}).`
    };
  }

  if (!isValidReconciliationTimestamp(now)) {
    return {
      locked: true,
      malformed: true,
      reason: `Evaluation clock 'now' is invalid (${String(now)}; must be a safe integer millisecond timestamp within valid epoch range).`
    };
  }

  if (rawLock.lockedAt > now + MAX_LOCK_CLOCK_SKEW_MS) {
    return {
      locked: true,
      malformed: true,
      reason: `Malformed reconciliationLock: future-dated acquisition (lockedAt ${rawLock.lockedAt} exceeds now ${now} by more than allowable skew of ${MAX_LOCK_CLOCK_SKEW_MS}ms).`
    };
  }

  if (rawLock.expiresAt <= now) {
    return {
      locked: false,
      lock: rawLock as UserReconciliationLock
    };
  }

  return {
    locked: true,
    malformed: false,
    lock: rawLock as UserReconciliationLock,
    reason: `User account is locked for administrative reconciliation by '${String(rawLock.lockedByHuman || 'operator')}' until ${formatTimestampSafe(rawLock.expiresAt)}`
  };
}

/**
 * Validates verified audio duration in seconds.
 * Must be a finite number greater than zero and within the 24-hour ceiling (86,400s).
 */
export function validateAudioDurationSeconds(duration: unknown): number {
  if (typeof duration !== 'number' || !Number.isFinite(duration)) {
    throw new QuotaValidationError('Audio duration must be a finite number.', 'INVALID_AUDIO_DURATION');
  }
  if (duration <= 0) {
    throw new QuotaValidationError('Audio duration must be greater than zero seconds.', 'INVALID_AUDIO_DURATION');
  }
  if (duration > 86400) {
    throw new QuotaValidationError('Audio duration exceeds maximum allowable ceiling of 24 hours (86,400s).', 'EXCESSIVE_AUDIO_DURATION');
  }
  return duration;
}

/**
 * Reconciles `minuteTopupBalance` and `extraMinutes`.
 *
 * Rules:
 * - If both fields are defined and non-null, they MUST match.
 * - If they conflict, FAILS CLOSED: throws QuotaConflictError. Never grants extra minutes.
 * - If only one field is defined, uses that field.
 * - If neither field is defined, defaults to 0.
 */
export function resolveTopupBalance(userData: Record<string, any>): { balance: number } {
  const hasMinuteTopup = userData.minuteTopupBalance !== undefined && userData.minuteTopupBalance !== null;
  const hasExtraMinutes = userData.extraMinutes !== undefined && userData.extraMinutes !== null;

  if (hasMinuteTopup && hasExtraMinutes) {
    const topup = Number(userData.minuteTopupBalance);
    const extra = Number(userData.extraMinutes);

    if (!Number.isFinite(topup) || !Number.isFinite(extra)) {
      throw new QuotaConflictError(
        'Top-up balance validation failed: non-numeric value in minuteTopupBalance or extraMinutes.',
        'INVALID_TOPUP_DATA'
      );
    }

    if (topup !== extra) {
      throw new QuotaConflictError(
        `Top-up balance conflict detected: minuteTopupBalance (${topup}) does not match extraMinutes (${extra}). Reconciliation required before quota can be reserved.`,
        'TOPUP_BALANCE_CONFLICT'
      );
    }
    return { balance: Math.max(0, topup) };
  }

  if (hasMinuteTopup) {
    const topup = Number(userData.minuteTopupBalance);
    if (!Number.isFinite(topup)) {
      throw new QuotaConflictError('Non-numeric minuteTopupBalance detected.', 'INVALID_TOPUP_DATA');
    }
    return { balance: Math.max(0, topup) };
  }

  if (hasExtraMinutes) {
    const extra = Number(userData.extraMinutes);
    if (!Number.isFinite(extra)) {
      throw new QuotaConflictError('Non-numeric extraMinutes detected.', 'INVALID_TOPUP_DATA');
    }
    return { balance: Math.max(0, extra) };
  }

  return { balance: 0 };
}

/**
 * Computes available quota and limits from a user profile document data object.
 */
async function resolveTranscriptionEntitlementWithReader(
  userId: string,
  userSnap: any,
  readDoc: (collectionName: string, docId: string) => Promise<any>,
  nowMs: number = Date.now()
): Promise<
  | { ok: true; effectivePlan?: SubscriptionTier }
  | { ok: false; errorCode: string; error: string }
> {
  const userData = userSnap.data() || {};
  const subId = typeof userData.subscriptionId === 'string' ? userData.subscriptionId.trim() : '';
  if (!subId) {
    // Legacy compatibility: users without subscriptionId preserve calculateUserAvailableQuota behavior.
    return { ok: true, effectivePlan: undefined };
  }

  const dbAdapter = {
    collection(collectionName: string) {
      return {
        doc(docId: string) {
          return {
            async get() {
              if (collectionName === USERS_COLLECTION && docId === userId) {
                return userSnap;
              }
              return await readDoc(collectionName, docId);
            }
          };
        }
      };
    }
  };

  const entRes = await resolveAuthoritativeUserEntitlement(dbAdapter, userId, nowMs);
  if (entRes.ok === false) {
    const failure = entRes as Extract<typeof entRes, { ok: false }>;
    return {
      ok: false,
      errorCode: failure.code,
      error: failure.message,
    };
  }

  return {
    ok: true,
    effectivePlan: entRes.entitlement.effectivePlan,
  };
}

function resolveSettlementEntitlementFromSnapshot(
  snapshot: unknown
): { effectivePlan?: SubscriptionTier; monthlyMinuteLimitOverride?: number } {
  if (!snapshot || typeof snapshot !== 'object') {
    return {};
  }
  const snap = snapshot as Record<string, unknown>;
  const rawPlan = typeof snap.plan === 'string' ? snap.plan.trim().toLowerCase() : '';
  if (!Object.prototype.hasOwnProperty.call(PLAN_FEATURES, rawPlan)) {
    return {};
  }
  const snapPlan = rawPlan as SubscriptionTier;
  const rawLimit = snap.monthlyMinuteLimit;
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit < 0) {
    return {};
  }
  return {
    effectivePlan: snapPlan,
    monthlyMinuteLimitOverride: snapPlan === 'free'
      ? Math.min(rawLimit, PLAN_FEATURES.free.totalMinutesLimit)
      : rawLimit,
  };
}

export function calculateUserAvailableQuota(
  userData: Record<string, any>,
  options?: { effectivePlan?: SubscriptionTier; monthlyMinuteLimitOverride?: number }
): {
  plan: SubscriptionTier;
  baseLimit: number;
  monthlyUsed: number;
  topupBalance: number;
  reservedMinutes: number;
  availableMonthly: number;
  totalAvailable: number;
} {
  const rawPlan = String(userData.plan || 'free').toLowerCase();
  const storedPlan: SubscriptionTier = (
    rawPlan in PLAN_FEATURES ? rawPlan : 'free'
  ) as SubscriptionTier;
  const plan: SubscriptionTier = options?.effectivePlan ?? storedPlan;

  const features = PLAN_FEATURES[plan] || PLAN_FEATURES.free;
  const rawLimit =
    typeof options?.monthlyMinuteLimitOverride === 'number' &&
    Number.isFinite(options.monthlyMinuteLimitOverride) &&
    options.monthlyMinuteLimitOverride >= 0
      ? options.monthlyMinuteLimitOverride
      : typeof userData.monthlyMinuteLimit === 'number' && Number.isFinite(userData.monthlyMinuteLimit)
        ? userData.monthlyMinuteLimit
        : features.totalMinutesLimit;

  const freeCap = PLAN_FEATURES.free.totalMinutesLimit;
  const baseLimit = plan === 'free'
    ? Math.min(rawLimit, freeCap)
    : rawLimit;

  const monthlyUsed = typeof userData.monthlyMinutesUsed === 'number' && Number.isFinite(userData.monthlyMinutesUsed)
    ? userData.monthlyMinutesUsed
    : 0;

  const reservedMinutes = typeof userData.transcriptionReservedMinutes === 'number' && Number.isFinite(userData.transcriptionReservedMinutes)
    ? userData.transcriptionReservedMinutes
    : 0;

  const { balance: topupBalance } = resolveTopupBalance(userData);
  const availableMonthly = Math.max(0, baseLimit - monthlyUsed);
  const totalAvailable = availableMonthly + topupBalance - reservedMinutes;

  return {
    plan,
    baseLimit,
    monthlyUsed,
    topupBalance,
    reservedMinutes,
    availableMonthly,
    totalAvailable
  };
}

/**
 * Server-Authoritative Transcription Quota Service
 */
export class TranscriptionQuotaService {
  private db: any;

  constructor(customDb?: any) {
    this.db = customDb;
  }

  public getDb(): any {
    if (!this.db) {
      this.db = getAdminFirestore();
    }
    return this.db;
  }

  /**
   * Transactionally records or updates an integrity incident document.
   *
   * Attempt Count Contract:
   * Counts repeated attempts to mutate or reconcile reserved-minute accounting
   * after an integrity incident (e.g. repeated settlement or release attempts)—not
   * every ordinary lifecycle rejection (such as reserve, startInference, heartbeat,
   * or recordLateCompletionEvidence).
   *
   * Preserves first-detection evidence and immutable fields while incrementing attemptCount and updating timestamp.
   */
  private async recordOrUpdateIncident(
    txn: any,
    params: {
      operation: QuotaIntegrityOperation;
      resData: TranscriptionQuotaReservationRecord;
      userData?: Record<string, any>;
      derivedReservationKey: string;
      now: number;
      incidentType?: QuotaIntegrityIncidentType;
      expectedDecrement?: number | null;
      expectedDecrementDiagnostic?: string;
      observedAggregate?: number | null;
      observedDiagnostic?: string;
      underflowDelta?: number | null;
      reason?: string;
    }
  ): Promise<void> {
    const db = this.getDb();
    const incidentKey = deriveIntegrityIncidentKey(params.resData.userId, params.resData.reservationId);
    const incidentRef = db.collection(QUOTA_INTEGRITY_INCIDENTS_COLLECTION).doc(incidentKey);
    const incidentSnap = await txn.get(incidentRef);

    const nowIso = new Date(params.now).toISOString();

    if (incidentSnap.exists) {
      const existing = incidentSnap.data() as TranscriptionQuotaIntegrityIncidentRecord;
      txn.update(incidentRef, {
        attemptCount: (typeof existing.attemptCount === 'number' ? existing.attemptCount : 1) + 1,
        updatedAt: nowIso
      });
    } else {
      // Safely validate and resolve expectedDecrement to ensure invalid types/values are never stored in numeric fields
      let expectedDecrement: number | null = null;
      let expectedDecrementDiagnostic: string | undefined = params.expectedDecrementDiagnostic;

      if (params.expectedDecrement !== undefined) {
        expectedDecrement = params.expectedDecrement;
      } else {
        const estCheck = verifyReservationEstimate(params.resData.estimatedMinutes);
        if (estCheck.valid) {
          expectedDecrement = estCheck.expectedDecrement;
        } else {
          expectedDecrement = null;
          if (!expectedDecrementDiagnostic) {
            expectedDecrementDiagnostic = estCheck.expectedDecrementDiagnostic;
          }
        }
      }

      const incidentRecord: TranscriptionQuotaIntegrityIncidentRecord = {
        schemaVersion: 1,
        incidentId: incidentKey,
        reservationKey: params.derivedReservationKey,
        reservationId: params.resData.reservationId,
        userId: params.resData.userId,
        ...(params.resData.organizationId ? { organizationId: params.resData.organizationId } : {}),
        incidentType: params.incidentType || 'RESERVED_MINUTES_UNDERFLOW',
        operation: params.operation,
        expectedDecrement,
        ...(expectedDecrementDiagnostic ? { expectedDecrementDiagnostic } : {}),
        observedAggregate: params.observedAggregate !== undefined ? params.observedAggregate : null,
        ...(params.observedDiagnostic ? { observedAggregateDiagnostic: params.observedDiagnostic } : {}),
        underflowDelta: params.underflowDelta !== undefined ? params.underflowDelta : null,
        originalStatus: params.resData.status,
        operationId: params.resData.operationId,
        ...(params.resData.inferenceOperationId ? { inferenceOperationId: params.resData.inferenceOperationId } : {}),
        ...(typeof params.resData.recoveryGeneration === 'number' ? { recoveryGeneration: params.resData.recoveryGeneration } : {}),
        firstDetectedAt: nowIso,
        updatedAt: nowIso,
        attemptCount: 1,
        incidentStatus: 'open'
      };
      txn.set(incidentRef, incidentRecord);
    }
  }

  /**
   * Acquires a transactional reconciliation lock on a user's account.
   *
   * Enforces:
   * 1. Monotonically increments persisted reconciliationFencingToken.
   * 2. Rejects if user does not exist (USER_NOT_FOUND).
   * 3. Rejects if user is already locked by an unexpired lock (USER_ALREADY_LOCKED).
   * 4. Bounded lease expiry [MIN_RECONCILIATION_LOCK_LEASE_MS, MAX_RECONCILIATION_LOCK_LEASE_MS].
   */
  async acquireQuotaReconciliationLock(
    params: AcquireQuotaReconciliationLockParams
  ): Promise<AcquireQuotaReconciliationLockResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const lockedByHuman = validateIdentifier(params.lockedByHuman, 'lockedByHuman');
    const lockedByService = validateIdentifier(params.lockedByService, 'lockedByService');
    const planId = params.planId ? validateIdentifier(params.planId, 'planId') : undefined;

    const clockResolution = resolveClockTimestamp(params.now);
    if (!clockResolution.valid) {
      return {
        success: false,
        userId,
        error: clockResolution.error,
        errorCode: 'INVALID_TIMESTAMP'
      };
    }
    const now = clockResolution.now!;

    const rawLease = typeof params.leaseDurationMs === 'number' && params.leaseDurationMs > 0
      ? params.leaseDurationMs
      : DEFAULT_RECONCILIATION_LOCK_LEASE_MS;
    const leaseDuration = Math.min(Math.max(rawLease, MIN_RECONCILIATION_LOCK_LEASE_MS), MAX_RECONCILIATION_LOCK_LEASE_MS);
    const expiresAt = now + leaseDuration;

    if (!isValidReconciliationTimestamp(expiresAt)) {
      return {
        success: false,
        userId,
        error: `Generated reconciliation lock expiry timestamp (${expiresAt}) is outside valid timestamp range [${MIN_VALID_TIMESTAMP_MS}, ${MAX_VALID_TIMESTAMP_MS}].`,
        errorCode: 'EXPIRY_TIMESTAMP_OUT_OF_RANGE'
      };
    }

    const maxSessionCeiling = now + MAX_RECONCILIATION_SESSION_MS;
    if (!Number.isSafeInteger(maxSessionCeiling) || maxSessionCeiling > MAX_VALID_TIMESTAMP_MS) {
      return {
        success: false,
        userId,
        error: `Proposed lock acquisition session ceiling (${maxSessionCeiling}) exceeds maximum supported timestamp (${MAX_VALID_TIMESTAMP_MS}). Initial acquisition timestamp (${now}) cannot support full session policy within valid range.`,
        errorCode: 'EXPIRY_TIMESTAMP_OUT_OF_RANGE'
      };
    }

    const db = this.getDb();
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const userSnap = await txn.get(userRef);
      if (!userSnap.exists) {
        return {
          success: false,
          userId,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND'
        };
      }

      const userData = userSnap.data() || {};
      const activeLockCheck = isUserReconciliationLocked(userData, now);
      if (activeLockCheck.malformed) {
        return {
          success: false,
          userId,
          error: `User account '${userId}' has a corrupted reconciliation lock state (${activeLockCheck.reason}). Automatic acquisition rejected.`,
          errorCode: 'CORRUPTED_LOCK_STATE'
        };
      }
      if (activeLockCheck.locked) {
        return {
          success: false,
          userId,
          error: `User account '${userId}' is already locked for reconciliation by '${activeLockCheck.lock?.lockedByHuman || 'operator'}' until ${formatTimestampSafe(activeLockCheck.lock?.expiresAt)}.`,
          errorCode: 'USER_ALREADY_LOCKED'
        };
      }

      const rawCounter = userData.reconciliationFencingToken;
      let currentToken = 0;
      if (rawCounter !== undefined && rawCounter !== null) {
        if (typeof rawCounter !== 'number' || !Number.isSafeInteger(rawCounter) || rawCounter < 0) {
          return {
            success: false,
            userId,
            error: `User account '${userId}' has an invalid or corrupted reconciliation fencing token (${String(rawCounter)}).`,
            errorCode: 'CORRUPTED_FENCING_TOKEN'
          };
        }
        currentToken = rawCounter;
      }

      const nextFencingToken = currentToken + 1;
      if (!Number.isSafeInteger(nextFencingToken)) {
        return {
          success: false,
          userId,
          error: `Fencing token counter overflow on user account '${userId}'. Cannot safely increment counter.`,
          errorCode: 'FENCING_TOKEN_OVERFLOW'
        };
      }
      const lockId = crypto.randomUUID();
      const nowIso = formatTimestampSafe(now);

      const newLock: UserReconciliationLock = {
        lockId,
        lockedAt: now,
        expiresAt,
        lockedByHuman,
        lockedByService,
        fencingToken: nextFencingToken,
        ...(planId ? { planId } : {})
      };

      txn.update(userRef, {
        reconciliationLock: newLock,
        reconciliationFencingToken: nextFencingToken,
        updatedAt: nowIso
      });

      return {
        success: true,
        userId,
        lockId,
        fencingToken: nextFencingToken,
        expiresAt
      };
    });
  }

  /**
   * Renews an active reconciliation lock lease for an existing lock holder.
   *
   * Enforces:
   * 1. Requires exact lockId and fencingToken match.
   * 2. Rejects if user does not exist (USER_NOT_FOUND).
   * 3. Rejects if no lock exists (NO_ACTIVE_LOCK).
   * 4. Rejects if lock has expired (LOCK_EXPIRED; expired locks cannot be revived, must reacquire).
   * 5. Rejects if superseded (STALE_LOCK_TOKEN).
   * 6. Extends lease within bounded limits.
   */
  async renewQuotaReconciliationLock(
    params: RenewQuotaReconciliationLockParams
  ): Promise<RenewQuotaReconciliationLockResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const lockId = validateIdentifier(params.lockId, 'lockId');
    const fencingToken = params.fencingToken;
    if (typeof fencingToken !== 'number' || !Number.isSafeInteger(fencingToken) || fencingToken < 1) {
      throw new QuotaValidationError('Invalid fencingToken: must be a positive safe integer.', 'INVALID_FENCING_TOKEN');
    }

    const clockResolution = resolveClockTimestamp(params.now);
    if (!clockResolution.valid) {
      return {
        success: false,
        userId,
        lockId,
        fencingToken,
        error: clockResolution.error,
        errorCode: 'INVALID_TIMESTAMP'
      };
    }
    const now = clockResolution.now!;

    const rawExtension = typeof params.extensionMs === 'number' && params.extensionMs > 0
      ? params.extensionMs
      : DEFAULT_RECONCILIATION_LOCK_LEASE_MS;
    const extension = Math.min(Math.max(rawExtension, MIN_RECONCILIATION_LOCK_LEASE_MS), MAX_RECONCILIATION_LOCK_LEASE_MS);
    const newExpiresAt = now + extension;

    if (!isValidReconciliationTimestamp(newExpiresAt)) {
      return {
        success: false,
        userId,
        lockId,
        fencingToken,
        error: `Generated reconciliation lock renewal expiry timestamp (${newExpiresAt}) is outside valid timestamp range [${MIN_VALID_TIMESTAMP_MS}, ${MAX_VALID_TIMESTAMP_MS}].`,
        errorCode: 'EXPIRY_TIMESTAMP_OUT_OF_RANGE'
      };
    }

    const db = this.getDb();
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const userSnap = await txn.get(userRef);
      if (!userSnap.exists) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND'
        };
      }

      const userData = userSnap.data() || {};
      if (userData.reconciliationLock === undefined || userData.reconciliationLock === null) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: 'No active reconciliation lock on user document.',
          errorCode: 'NO_ACTIVE_LOCK'
        };
      }

      const lockCheck = isUserReconciliationLocked(userData, now);
      if (lockCheck.malformed) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `User document '${userId}' has a corrupted reconciliation lock record (${lockCheck.reason}).`,
          errorCode: 'CORRUPTED_LOCK_STATE'
        };
      }

      const currentLock = userData.reconciliationLock as UserReconciliationLock;

      if (currentLock.lockId !== lockId || currentLock.fencingToken !== fencingToken) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: 'Stale or mismatched lock credentials. Lock may have been superseded.',
          errorCode: 'STALE_LOCK_TOKEN'
        };
      }

      if (currentLock.expiresAt <= now) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: 'Reconciliation lock has already expired. Expired locks cannot be revived; acquire a new lock.',
          errorCode: 'LOCK_EXPIRED'
        };
      }

      // Validate lockedAt operand and guard against arithmetic overflow
      if (!isValidReconciliationTimestamp(currentLock.lockedAt)) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `Corrupted lockedAt on active lock (${String(currentLock.lockedAt)}).`,
          errorCode: 'CORRUPTED_LOCK_STATE'
        };
      }

      const maxSessionExpiry = currentLock.lockedAt + MAX_RECONCILIATION_SESSION_MS;
      if (!Number.isSafeInteger(maxSessionExpiry)) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `Session ceiling arithmetic overflow on initial lock acquisition timestamp (${currentLock.lockedAt}).`,
          errorCode: 'SESSION_ARITHMETIC_OVERFLOW'
        };
      }

      if (maxSessionExpiry > MAX_VALID_TIMESTAMP_MS) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `Reconciliation session ceiling (${maxSessionExpiry}) exceeds maximum supported timestamp (${MAX_VALID_TIMESTAMP_MS}). Initial acquisition timestamp (${currentLock.lockedAt}) cannot support full session policy within valid range.`,
          errorCode: 'EXPIRY_TIMESTAMP_OUT_OF_RANGE'
        };
      }

      if (newExpiresAt <= currentLock.expiresAt) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `Proposed renewal expiry (${formatTimestampSafe(newExpiresAt)}) must be strictly later than current lock expiry (${formatTimestampSafe(currentLock.expiresAt)}). Renewal cannot shorten or match an active lease.`,
          errorCode: 'INVALID_LEASE_EXTENSION'
        };
      }

      if (newExpiresAt > maxSessionExpiry) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `Proposed lock renewal expires at ${formatTimestampSafe(newExpiresAt)}, which exceeds the absolute session lifetime ceiling of ${MAX_RECONCILIATION_SESSION_MS}ms from initial lock acquisition (${formatTimestampSafe(maxSessionExpiry)}).`,
          errorCode: 'SESSION_LIFETIME_EXCEEDED'
        };
      }

      const nowIso = formatTimestampSafe(now);
      const updatedLock: UserReconciliationLock = {
        ...currentLock,
        expiresAt: newExpiresAt
      };

      txn.update(userRef, {
        reconciliationLock: updatedLock,
        updatedAt: nowIso
      });

      return {
        success: true,
        userId,
        lockId,
        fencingToken,
        expiresAt: newExpiresAt
      };
    });
  }

  /**
   * Releases an active reconciliation lock on a user's account.
   *
   * Enforces:
   * 1. Requires exact lockId and fencingToken match.
   * 2. Rejects if user does not exist (USER_NOT_FOUND).
   * 3. Rejects if no lock exists (NO_ACTIVE_LOCK).
   * 4. Rejects if superseded (STALE_LOCK_TOKEN).
   * 5. Clears reconciliationLock while strictly preserving the monotonic reconciliationFencingToken.
   */
  async releaseQuotaReconciliationLock(
    params: ReleaseQuotaReconciliationLockParams
  ): Promise<ReleaseQuotaReconciliationLockResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const lockId = validateIdentifier(params.lockId, 'lockId');
    const fencingToken = params.fencingToken;
    if (typeof fencingToken !== 'number' || !Number.isSafeInteger(fencingToken) || fencingToken < 1) {
      throw new QuotaValidationError('Invalid fencingToken: must be a positive safe integer.', 'INVALID_FENCING_TOKEN');
    }

    const clockResolution = resolveClockTimestamp(params.now);
    if (!clockResolution.valid) {
      return {
        success: false,
        userId,
        lockId,
        fencingToken,
        error: clockResolution.error,
        errorCode: 'INVALID_TIMESTAMP'
      };
    }
    const now = clockResolution.now!;

    const db = this.getDb();
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const userSnap = await txn.get(userRef);
      if (!userSnap.exists) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND'
        };
      }

      const userData = userSnap.data() || {};
      if (userData.reconciliationLock === undefined || userData.reconciliationLock === null) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: 'No active reconciliation lock on user document to release.',
          errorCode: 'NO_ACTIVE_LOCK'
        };
      }

      const lockCheck = isUserReconciliationLocked(userData, now);
      if (lockCheck.malformed) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: `User document '${userId}' has a corrupted reconciliation lock record (${lockCheck.reason}).`,
          errorCode: 'CORRUPTED_LOCK_STATE'
        };
      }

      const currentLock = userData.reconciliationLock as UserReconciliationLock;

      if (currentLock.lockId !== lockId || currentLock.fencingToken !== fencingToken) {
        return {
          success: false,
          userId,
          lockId,
          fencingToken,
          error: 'Stale or mismatched lock credentials. Cannot release a lock that has been superseded.',
          errorCode: 'STALE_LOCK_TOKEN'
        };
      }

      const nowIso = formatTimestampSafe(now);

      txn.update(userRef, {
        reconciliationLock: null,
        updatedAt: nowIso
      });

      return {
        success: true,
        userId,
        lockId,
        fencingToken
      };
    });
  }

  /**
   * Phase A: Atomically reserves estimated minutes before external inference.
   */
  async reserveQuota(params: ReserveQuotaParams): Promise<ReserveQuotaResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    const estimatedMinutes = validateDurationMinutes(params.estimatedMinutes, 'estimatedMinutes');
    const now = typeof params.now === 'number' ? params.now : Date.now();
    const leaseDuration = (typeof params.leaseDurationMs === 'number' && params.leaseDurationMs > 0)
      ? params.leaseDurationMs
      : DEFAULT_PRE_INFERENCE_LEASE_MS;
    let normalizedOrgId: string | undefined;
    if (params.organizationId !== undefined && params.organizationId !== null) {
      if (typeof params.organizationId !== 'string' || !params.organizationId.trim() || params.organizationId.length > 128) {
        throw new QuotaValidationError('organizationId must be a non-empty string of at most 128 characters.', 'INVALID_ORGANIZATION_ID');
      }
      normalizedOrgId = params.organizationId.trim();
    }

    const reservationKey = deriveQuotaReservationKey(userId, reservationId);
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(reservationKey);
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const resSnap = await txn.get(resRef);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
        if (lockCheck.locked) {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'User account is under administrative reconciliation. Quota reservation rejected.',
            errorCode: 'USER_UNDER_RECONCILIATION'
          };
        }
      }

      if (resSnap.exists) {
        const resData = resSnap.data() as TranscriptionQuotaReservationRecord;

        if (resData.userId !== userId) {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'Forbidden: reservation belongs to a different user account.',
            errorCode: 'CROSS_USER_RESERVATION_CONFLICT'
          };
        }

        if ((resData.organizationId ?? null) !== (normalizedOrgId ?? null)) {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: `Organization ID '${normalizedOrgId ?? 'null'}' does not match existing reservation organization '${resData.organizationId ?? 'null'}'.`,
            errorCode: 'ORGANIZATION_MISMATCH'
          };
        }

        if (resData.status === 'reserved' || resData.status === 'inference_in_flight') {
          return {
            success: true,
            reservationId,
            reservationKey,
            operationId: resData.operationId,
            estimatedMinutes: resData.estimatedMinutes,
            leaseExpiresAt: resData.leaseExpiresAt,
            alreadyReserved: true
          };
        }

        if (resData.status === 'settled') {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'Reservation has already been settled.',
            errorCode: 'RESERVATION_ALREADY_SETTLED'
          };
        }

        if (resData.status === 'released') {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'Reservation has already been released.',
            errorCode: 'RESERVATION_ALREADY_RELEASED'
          };
        }

        if (resData.status === 'recovery_required') {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'Reservation has expired and is flagged for recovery.',
            errorCode: 'RESERVATION_IN_RECOVERY'
          };
        }

        if (resData.status === 'integrity_hold') {
          // Attempt Count Contract: ordinary lifecycle rejections (reserve, startInference,
          // heartbeat, recordLateCompletionEvidence) do not increment incident attemptCount
          // because they do not attempt to mutate or reconcile reserved-minute accounting.
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'Reservation is in integrity hold due to an accounting invariant failure.',
            errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
          };
        }
      }

      if (!userSnap.exists) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND'
        };
      }

      const userData = userSnap.data() || {};
      const entRes = await resolveTranscriptionEntitlementWithReader(
        userId,
        userSnap,
        (col, docId) => txn.get(db.collection(col).doc(docId)),
        now
      );
      if (!entRes.ok) {
        const failure = entRes as Extract<typeof entRes, { ok: false }>;
        return {
          success: false,
          reservationId,
          reservationKey,
          error: failure.error,
          errorCode: failure.errorCode
        };
      }

      const {
        plan,
        baseLimit,
        monthlyUsed,
        topupBalance,
        reservedMinutes,
        totalAvailable
      } = calculateUserAvailableQuota(userData, { effectivePlan: entRes.effectivePlan });

      if (totalAvailable < estimatedMinutes) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Insufficient transcription quota available. Requested: ${estimatedMinutes}m, Available: ${Math.max(0, totalAvailable)}m.`,
          errorCode: 'INSUFFICIENT_QUOTA',
          availableMinutes: Math.max(0, totalAvailable),
          estimatedMinutes
        };
      }

      const billingPeriodSnapshot: BillingPeriodSnapshot = {
        plan,
        ...(userData.subscriptionStartDate !== undefined ? { subscriptionStartDate: userData.subscriptionStartDate } : {}),
        ...(userData.nextRefreshDate !== undefined ? { nextRefreshDate: userData.nextRefreshDate } : {}),
        ...(userData.billingCycle !== undefined ? { billingCycle: userData.billingCycle } : {}),
        monthlyMinuteLimit: baseLimit
      };

      const operationId = crypto.randomUUID();
      const nowIso = new Date(now).toISOString();
      const leaseExpiresAt = now + leaseDuration;
      const newReservedAggregate = reservedMinutes + estimatedMinutes;

      const newReservation: TranscriptionQuotaReservationRecord = {
        reservationId,
        userId,
        reservationKey,
        operationId,
        ...(normalizedOrgId ? { organizationId: normalizedOrgId } : {}),
        estimatedMinutes,
        status: 'reserved',
        leaseExpiresAt,
        createdAt: nowIso,
        updatedAt: nowIso,
        billingPeriodSnapshot
      };

      txn.set(resRef, newReservation);

      txn.update(userRef, {
        transcriptionReservedMinutes: newReservedAggregate,
        updatedAt: nowIso
      });

      return {
        success: true,
        reservationId,
        reservationKey,
        operationId,
        estimatedMinutes,
        leaseExpiresAt,
        alreadyReserved: false
      };
    });
  }

  /**
   * Phase B: Marks inference as actively running and transitions status to 'inference_in_flight'.
   */
  async startInference(params: StartInferenceParams): Promise<StartInferenceResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    const operationId = validateIdentifier(params.operationId, 'operationId');
    const now = typeof params.now === 'number' ? params.now : Date.now();
    const leaseDuration = (typeof params.leaseDurationMs === 'number' && params.leaseDurationMs > 0)
      ? params.leaseDurationMs
      : DEFAULT_INFERENCE_LEASE_MS;

    const reservationKey = deriveQuotaReservationKey(userId, reservationId);
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(reservationKey);
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const resSnap = await txn.get(resRef);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
        if (lockCheck.locked) {
          return {
            success: false,
            reservationId,
            operationId,
            error: 'User account is under administrative reconciliation. Operation rejected.',
            errorCode: 'USER_UNDER_RECONCILIATION'
          };
        }
      }

      if (!resSnap.exists) {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Reservation '${reservationId}' not found.`,
          errorCode: 'RESERVATION_NOT_FOUND'
        };
      }

      const resData = resSnap.data() as TranscriptionQuotaReservationRecord;

      if (resData.operationId !== operationId) {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Stale operation token: does not match active reservation lease.',
          errorCode: 'STALE_OPERATION_ID'
        };
      }

      if (resData.status === 'integrity_hold') {
        // Attempt Count Contract: ordinary lifecycle rejections do not increment incident attemptCount.
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Reservation is in integrity hold due to an accounting invariant failure.',
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      if (resData.status === 'inference_in_flight') {
        return {
          success: true,
          reservationId,
          operationId,
          inferenceOperationId: resData.inferenceOperationId,
          leaseExpiresAt: resData.leaseExpiresAt,
          alreadyStarted: true
        };
      }

      if (resData.status !== 'reserved') {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Cannot start inference from status '${resData.status}'.`,
          errorCode: 'INVALID_RESERVATION_STATUS'
        };
      }

      if (resData.leaseExpiresAt <= now) {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Pre-inference reservation lease has expired.',
          errorCode: 'LEASE_EXPIRED'
        };
      }

      const leaseExpiresAt = now + leaseDuration;
      const nowIso = new Date(now).toISOString();
      const inferenceOperationId = crypto.randomUUID();

      txn.update(resRef, {
        status: 'inference_in_flight',
        inferenceOperationId,
        inferenceStartedAt: now,
        lastHeartbeatAt: now,
        leaseExpiresAt,
        updatedAt: nowIso
      });

      return {
        success: true,
        reservationId,
        operationId,
        inferenceOperationId,
        leaseExpiresAt,
        alreadyStarted: false
      };
    });
  }

  /**
   * Phase B: Heartbeat renewal for in-flight inference lease.
   */
  async heartbeatQuota(params: HeartbeatQuotaParams): Promise<HeartbeatQuotaResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    const operationId = validateIdentifier(params.operationId, 'operationId');
    const now = typeof params.now === 'number' ? params.now : Date.now();
    const extension = (typeof params.extensionMs === 'number' && params.extensionMs > 0)
      ? params.extensionMs
      : DEFAULT_HEARTBEAT_EXTENSION_MS;

    const reservationKey = deriveQuotaReservationKey(userId, reservationId);
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(reservationKey);
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const resSnap = await txn.get(resRef);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
        if (lockCheck.locked) {
          return {
            success: false,
            reservationId,
            operationId,
            error: 'User account is under administrative reconciliation. Operation rejected.',
            errorCode: 'USER_UNDER_RECONCILIATION'
          };
        }
      }

      if (!resSnap.exists) {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Reservation '${reservationId}' not found.`,
          errorCode: 'RESERVATION_NOT_FOUND'
        };
      }

      const resData = resSnap.data() as TranscriptionQuotaReservationRecord;

      if (resData.operationId !== operationId) {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Stale operation token: does not match active reservation lease.',
          errorCode: 'STALE_OPERATION_ID'
        };
      }

      if (resData.status === 'integrity_hold') {
        // Attempt Count Contract: ordinary lifecycle rejections do not increment incident attemptCount.
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Reservation is in integrity hold due to an accounting invariant failure.',
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      if (resData.status !== 'inference_in_flight') {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Cannot heartbeat reservation with status '${resData.status}'.`,
          errorCode: 'INVALID_RESERVATION_STATUS'
        };
      }

      const startedAt = resData.inferenceStartedAt || resData.leaseExpiresAt - DEFAULT_INFERENCE_LEASE_MS;
      const absoluteMaxExpiry = startedAt + MAX_RESERVATION_LIFETIME_MS;

      if (now >= absoluteMaxExpiry) {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Reservation has reached its maximum allowable lifetime limit.',
          errorCode: 'MAX_LIFETIME_EXCEEDED'
        };
      }

      const proposedExpiry = now + extension;
      const newExpiresAt = Math.min(proposedExpiry, absoluteMaxExpiry);
      const nowIso = new Date(now).toISOString();

      txn.update(resRef, {
        leaseExpiresAt: newExpiresAt,
        lastHeartbeatAt: now,
        updatedAt: nowIso
      });

      return {
        success: true,
        reservationId,
        operationId,
        renewed: true,
        leaseExpiresAt: newExpiresAt
      };
    });
  }

  /**
   * Phase C: Atomically settles billable usage after successful inference.
   */
  async settleQuota(params: SettleQuotaParams): Promise<SettleQuotaResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    const operationId = validateIdentifier(params.operationId, 'operationId');
    const actualMinutes = validateDurationMinutes(params.actualMinutes, 'actualMinutes');
    const now = typeof params.now === 'number' ? params.now : Date.now();
    const allowCrossPeriod = params.allowCrossBillingPeriodSettlement !== false;

    const reservationKey = deriveQuotaReservationKey(userId, reservationId);
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(reservationKey);

    return await db.runTransaction(async (txn: any) => {
      const resSnap = await txn.get(resRef);
      if (!resSnap.exists) {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Reservation document '${reservationId}' not found.`,
          errorCode: 'RESERVATION_NOT_FOUND'
        };
      }

      const resData = resSnap.data() as TranscriptionQuotaReservationRecord;
      const userRef = db.collection(USERS_COLLECTION).doc(userId);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
        if (lockCheck.locked) {
          return {
            success: false,
            reservationId,
            operationId,
            error: 'User account is under administrative reconciliation. Settlement rejected.',
            errorCode: 'USER_UNDER_RECONCILIATION'
          };
        }
      }

      if (resData.status === 'settled') {
        if (resData.operationId === operationId) {
          return {
            success: true,
            reservationId,
            operationId,
            inferenceOperationId: resData.inferenceOperationId,
            settledMinutes: resData.actualMinutes,
            alreadySettled: true
          };
        }
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Stale operation token for settled reservation.',
          errorCode: 'STALE_OPERATION_ID'
        };
      }

      if (resData.status === 'released') {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Cannot settle an already released reservation.',
          errorCode: 'CANNOT_SETTLE_RELEASED_RESERVATION'
        };
      }

      if (resData.status === 'recovery_required') {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Reservation has expired and is flagged for recovery. Stale worker settlement rejected.',
          errorCode: 'RESERVATION_IN_RECOVERY'
        };
      }

      if (resData.status === 'integrity_hold') {
        // Attempt Count Contract: settlement attempts against a held reservation represent
        // active attempts to mutate/settle quota accounting, so we record or increment attemptCount.
        await this.recordOrUpdateIncident(txn, {
          operation: 'settle',
          resData,
          userData: userSnap.exists ? userSnap.data() : undefined,
          derivedReservationKey: reservationKey,
          now
        });
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Reservation is in integrity hold due to an accounting invariant failure. Settlement rejected.',
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      if (resData.status !== 'reserved' && resData.status !== 'inference_in_flight') {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Invalid reservation status for settlement: '${resData.status}'.`,
          errorCode: 'INVALID_RESERVATION_STATUS'
        };
      }

      if (resData.operationId !== operationId) {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Stale operation token: does not match active reservation lease.',
          errorCode: 'STALE_OPERATION_ID'
        };
      }

      if (!userSnap.exists) {
        return {
          success: false,
          reservationId,
          operationId,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND'
        };
      }

      // Invariant check: estimatedMinutes on reservation record must be valid
      const estCheck = verifyReservationEstimate(resData.estimatedMinutes);
      if (!estCheck.valid) {
        const reason = estCheck.reason || `Invalid or malformed estimatedMinutes in reservation document: ${String(resData.estimatedMinutes)}`;
        await this.recordOrUpdateIncident(txn, {
          operation: 'settle',
          resData,
          userData: userSnap.data() || {},
          derivedReservationKey: reservationKey,
          now,
          incidentType: 'INVALID_RESERVATION_ESTIMATE',
          expectedDecrement: estCheck.expectedDecrement,
          expectedDecrementDiagnostic: estCheck.expectedDecrementDiagnostic,
          observedAggregate: typeof userSnap.data()?.transcriptionReservedMinutes === 'number' && Number.isFinite(userSnap.data()?.transcriptionReservedMinutes)
            ? userSnap.data()?.transcriptionReservedMinutes
            : null,
          observedDiagnostic: typeof userSnap.data()?.transcriptionReservedMinutes !== 'number' || !Number.isFinite(userSnap.data()?.transcriptionReservedMinutes)
            ? String(userSnap.data()?.transcriptionReservedMinutes)
            : undefined,
          underflowDelta: null,
          reason
        });

        const nowIso = new Date(now).toISOString();
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: reason,
          updatedAt: nowIso
        });

        return {
          success: false,
          reservationId,
          operationId,
          error: `Reservation estimate invariant failure: ${reason}`,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      // Invariant check: user transcriptionReservedMinutes must be valid and >= estimatedMinutes
      const userData = userSnap.data() || {};
      const rawReserved = userData.transcriptionReservedMinutes;
      const aggCheck = verifyReservedAggregate(rawReserved, resData.estimatedMinutes);

      if (!aggCheck.valid) {
        await this.recordOrUpdateIncident(txn, {
          operation: 'settle',
          resData,
          userData,
          derivedReservationKey: reservationKey,
          now,
          incidentType: aggCheck.incidentType,
          observedAggregate: aggCheck.observedAggregate,
          observedDiagnostic: aggCheck.observedDiagnostic,
          underflowDelta: aggCheck.underflowDelta,
          reason: aggCheck.reason
        });

        const nowIso = new Date(now).toISOString();
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: aggCheck.reason,
          updatedAt: nowIso
        });

        return {
          success: false,
          reservationId,
          operationId,
          error: `Quota integrity hold triggered during settlement: ${aggCheck.reason}`,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      let billingPeriodRolloverDetected = false;
      let reconciliationMessage: string | undefined;

      if (resData.billingPeriodSnapshot) {
        const snap = resData.billingPeriodSnapshot;
        const currentStart = userData.subscriptionStartDate;
        const currentRefresh = userData.nextRefreshDate;

        if ((snap.subscriptionStartDate && currentStart !== snap.subscriptionStartDate) ||
            (snap.nextRefreshDate && currentRefresh !== snap.nextRefreshDate)) {
          billingPeriodRolloverDetected = true;
          reconciliationMessage = 'Billing cycle changed during inference. Minutes debited against currently active billing period.';

          if (!allowCrossPeriod) {
            return {
              success: false,
              reservationId,
              operationId,
              error: 'Billing period has changed since reservation was created. Cross-period settlement rejected.',
              errorCode: 'BILLING_PERIOD_CHANGED',
              billingPeriodRolloverDetected: true,
              billingPeriodReconciliationRequired: true,
              reconciliationMessage: 'Inference began in prior billing period; cross-period settlement is disabled.'
            };
          }
        }
      }

      let settlementEntitlement: { effectivePlan?: SubscriptionTier; monthlyMinuteLimitOverride?: number };
      if (billingPeriodRolloverDetected) {
        const crossPeriodEnt = await resolveTranscriptionEntitlementWithReader(
          userId,
          userSnap,
          (col, docId) => txn.get(db.collection(col).doc(docId)),
          now
        );
        settlementEntitlement = crossPeriodEnt.ok
          ? { effectivePlan: crossPeriodEnt.effectivePlan }
          : { effectivePlan: 'free' };
      } else {
        settlementEntitlement = resolveSettlementEntitlementFromSnapshot(resData.billingPeriodSnapshot);
      }

      const {
        baseLimit,
        monthlyUsed,
        topupBalance,
        reservedMinutes
      } = calculateUserAvailableQuota(userData, settlementEntitlement);

      const delta = actualMinutes - resData.estimatedMinutes;
      if (delta > 0) {
        const availableMonthly = Math.max(0, baseLimit - monthlyUsed);
        const unreservedPool = availableMonthly + topupBalance - reservedMinutes;
        if (unreservedPool < delta) {
          return {
            success: false,
            reservationId,
            operationId,
            error: `Actual duration (${actualMinutes}m) exceeds estimated reservation (${resData.estimatedMinutes}m) and user has insufficient remaining quota to cover the difference (${delta}m needed, ${Math.max(0, unreservedPool)}m available).`,
            errorCode: 'INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE'
          };
        }
      }

      const availMonthly = Math.max(0, baseLimit - monthlyUsed);
      const deductFromMonthly = Math.min(actualMinutes, availMonthly);
      const remainder = actualMinutes - deductFromMonthly;

      const newMonthlyMinutesUsed = monthlyUsed + deductFromMonthly;
      const newTopupBalance = Math.max(0, topupBalance - remainder);
      const newExtraMinutes = newTopupBalance;
      const newLifetimeMinutesUsed = (typeof userData.minutesUsed === 'number' ? userData.minutesUsed : 0) + actualMinutes;
      const newReservedAggregate = (rawReserved as number) - resData.estimatedMinutes;

      const nowIso = new Date(now).toISOString();

      txn.update(userRef, {
        monthlyMinutesUsed: newMonthlyMinutesUsed,
        minuteTopupBalance: newTopupBalance,
        extraMinutes: newExtraMinutes,
        minutesUsed: newLifetimeMinutesUsed,
        transcriptionReservedMinutes: newReservedAggregate,
        lastUsedDate: nowIso,
        updatedAt: nowIso
      });

      txn.update(resRef, {
        status: 'settled',
        actualMinutes,
        settledAt: nowIso,
        updatedAt: nowIso
      });

      const remainingQuota = Math.max(0, baseLimit - newMonthlyMinutesUsed) + newTopupBalance - newReservedAggregate;

      return {
        success: true,
        reservationId,
        operationId,
        inferenceOperationId: resData.inferenceOperationId,
        settledMinutes: actualMinutes,
        monthlyMinutesUsed: newMonthlyMinutesUsed,
        minuteTopupBalance: newTopupBalance,
        remainingMinutes: remainingQuota,
        billingPeriodRolloverDetected,
        billingPeriodReconciliationRequired: false,
        reconciliationMessage,
        alreadySettled: false
      };
    });
  }

  /**
   * Phase D: Explicit release of an unfulfilled or failed reservation.
   */
  async releaseQuota(params: ReleaseQuotaParams): Promise<ReleaseQuotaResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    const operationId = validateIdentifier(params.operationId, 'operationId');
    const now = typeof params.now === 'number' ? params.now : Date.now();

    const reservationKey = deriveQuotaReservationKey(userId, reservationId);
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(reservationKey);

    return await db.runTransaction(async (txn: any) => {
      const resSnap = await txn.get(resRef);
      if (!resSnap.exists) {
        return {
          success: false,
          reservationId,
          operationId,
          error: `Reservation document '${reservationId}' not found.`,
          errorCode: 'RESERVATION_NOT_FOUND'
        };
      }

      const resData = resSnap.data() as TranscriptionQuotaReservationRecord;
      const userRef = db.collection(USERS_COLLECTION).doc(userId);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
        if (lockCheck.locked) {
          return {
            success: false,
            reservationId,
            operationId,
            error: 'User account is under administrative reconciliation. Release rejected.',
            errorCode: 'USER_UNDER_RECONCILIATION'
          };
        }
      }

      if (resData.status === 'released') {
        if (resData.operationId === operationId) {
          return {
            success: true,
            reservationId,
            operationId,
            inferenceOperationId: resData.inferenceOperationId,
            releasedMinutes: resData.estimatedMinutes,
            alreadyReleased: true
          };
        }
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Stale operation token for released reservation.',
          errorCode: 'STALE_OPERATION_ID'
        };
      }

      if (resData.status === 'settled') {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Cannot release an already settled reservation.',
          errorCode: 'CANNOT_RELEASE_SETTLED_RESERVATION'
        };
      }

      if (resData.status === 'integrity_hold') {
        // Attempt Count Contract: release attempts against a held reservation represent
        // active attempts to release/reconcile quota accounting, so we record or increment attemptCount.
        await this.recordOrUpdateIncident(txn, {
          operation: 'release',
          resData,
          userData: userSnap.exists ? userSnap.data() : undefined,
          derivedReservationKey: reservationKey,
          now
        });
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Reservation is in integrity hold due to an accounting invariant failure. Release rejected.',
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      if (resData.operationId !== operationId) {
        return {
          success: false,
          reservationId,
          operationId,
          error: 'Stale operation token: does not match active reservation lease.',
          errorCode: 'STALE_OPERATION_ID'
        };
      }

      if (!userSnap.exists) {
        return {
          success: false,
          reservationId,
          operationId,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND'
        };
      }

      // Invariant check: estimatedMinutes on reservation record must be valid
      const estCheck = verifyReservationEstimate(resData.estimatedMinutes);
      if (!estCheck.valid) {
        const reason = estCheck.reason || `Invalid or malformed estimatedMinutes in reservation document: ${String(resData.estimatedMinutes)}`;
        await this.recordOrUpdateIncident(txn, {
          operation: 'release',
          resData,
          userData: userSnap.data() || {},
          derivedReservationKey: reservationKey,
          now,
          incidentType: 'INVALID_RESERVATION_ESTIMATE',
          expectedDecrement: estCheck.expectedDecrement,
          expectedDecrementDiagnostic: estCheck.expectedDecrementDiagnostic,
          observedAggregate: typeof userSnap.data()?.transcriptionReservedMinutes === 'number' && Number.isFinite(userSnap.data()?.transcriptionReservedMinutes)
            ? userSnap.data()?.transcriptionReservedMinutes
            : null,
          observedDiagnostic: typeof userSnap.data()?.transcriptionReservedMinutes !== 'number' || !Number.isFinite(userSnap.data()?.transcriptionReservedMinutes)
            ? String(userSnap.data()?.transcriptionReservedMinutes)
            : undefined,
          underflowDelta: null,
          reason
        });

        const nowIso = new Date(now).toISOString();
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: reason,
          updatedAt: nowIso
        });

        return {
          success: false,
          reservationId,
          operationId,
          error: `Reservation estimate invariant failure: ${reason}`,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      const userData = userSnap.data() || {};
      const rawReserved = userData.transcriptionReservedMinutes;
      const aggCheck = verifyReservedAggregate(rawReserved, resData.estimatedMinutes);

      if (!aggCheck.valid) {
        await this.recordOrUpdateIncident(txn, {
          operation: 'release',
          resData,
          userData,
          derivedReservationKey: reservationKey,
          now,
          incidentType: aggCheck.incidentType,
          observedAggregate: aggCheck.observedAggregate,
          observedDiagnostic: aggCheck.observedDiagnostic,
          underflowDelta: aggCheck.underflowDelta,
          reason: aggCheck.reason
        });

        const nowIso = new Date(now).toISOString();
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: aggCheck.reason,
          updatedAt: nowIso
        });

        return {
          success: false,
          reservationId,
          operationId,
          error: `Quota integrity hold triggered during release: ${aggCheck.reason}`,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      const newReservedAggregate = (rawReserved as number) - resData.estimatedMinutes;
      const nowIso = new Date(now).toISOString();

      txn.update(userRef, {
        transcriptionReservedMinutes: newReservedAggregate,
        updatedAt: nowIso
      });

      txn.update(resRef, {
        status: 'released',
        releaseReason: params.reason || 'Explicit release',
        releasedAt: nowIso,
        updatedAt: nowIso
      });

      return {
        success: true,
        reservationId,
        operationId,
        inferenceOperationId: resData.inferenceOperationId,
        releasedMinutes: resData.estimatedMinutes,
        alreadyReleased: false
      };
    });
  }

  /**
   * Phase D: Bounded, paginated scavenger for expired leases.
   *
   * Queries only eligible active statuses ('reserved', 'inference_in_flight') with
   * leaseExpiresAt <= now, ordered by leaseExpiresAt ASC and __name__ ASC with
   * cursor-based pagination (startAfter).
   */
  async reapExpiredReservations(params: ReapExpiredReservationsParams = {}): Promise<ReapExpiredReservationsResult> {
    const rawPageSize = (typeof params.pageSize === 'number' && Number.isFinite(params.pageSize)) ? params.pageSize : 50;
    const pageSize = Math.max(1, Math.min(rawPageSize, 500));
    const now = typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : Date.now();
    const db = this.getDb();

    // 1. Resolve pagination cursor
    const rawToken = params.pageToken || params.cursor || params.startAfterKey;
    let cursor: QuotaScavengerCursor | null = null;
    if (rawToken && typeof rawToken === 'string') {
      cursor = decodeScavengerCursor(rawToken);
      if (!cursor) {
        // Fallback for legacy raw document keys
        try {
          const snap = await db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(rawToken).get();
          if (snap.exists) {
            const d = snap.data() || {};
            cursor = {
              leaseExpiresAt: typeof d.leaseExpiresAt === 'number' ? d.leaseExpiresAt : 0,
              key: rawToken
            };
          } else {
            cursor = { leaseExpiresAt: 0, key: rawToken };
          }
        } catch {
          cursor = { leaseExpiresAt: 0, key: rawToken };
        }
      }
    }

    // 2. Build bounded, server-side filtered Firestore query
    let query = db.collection(QUOTA_RESERVATIONS_COLLECTION)
      .where('status', 'in', ['reserved', 'inference_in_flight'])
      .where('leaseExpiresAt', '<=', now)
      .orderBy('leaseExpiresAt', 'asc')
      .orderBy('__name__', 'asc');

    if (cursor) {
      query = query.startAfter(cursor.leaseExpiresAt, cursor.key);
    }

    query = query.limit(pageSize);

    const querySnap = await query.get();
    const docs: any[] = querySnap.docs || [];

    const actions: ReapedAction[] = [];
    const diagnostics: ScavengerDiagnostic[] = [];
    let reclaimedCount = 0;
    let recoveryRequiredCount = 0;
    let integrityHoldCount = 0;
    let skippedCount = 0;

    for (const docSnap of docs) {
      const docId: string = docSnap.id || (typeof docSnap.data === 'function' ? docSnap.data()?.reservationKey : docSnap.reservationKey);
      const candidate = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;

      // Validate candidate record structure before entering transaction
      if (!candidate || typeof candidate !== 'object') {
        diagnostics.push({
          reservationKey: docId || 'unknown',
          code: 'MALFORMED_RECORD',
          message: `Encountered empty or non-object candidate record at key '${docId}'.`,
          rawRecord: candidate
        });
        skippedCount++;
        continue;
      }

      if (typeof candidate.leaseExpiresAt !== 'number' || !Number.isFinite(candidate.leaseExpiresAt) || candidate.leaseExpiresAt <= 0) {
        diagnostics.push({
          reservationKey: docId,
          userId: candidate.userId,
          code: 'MALFORMED_TIMESTAMP',
          message: `Reservation '${docId}' has invalid or non-numeric leaseExpiresAt: ${candidate.leaseExpiresAt}`,
          rawRecord: candidate
        });
        skippedCount++;
        continue;
      }

      if (typeof candidate.userId !== 'string' || !candidate.userId.trim()) {
        diagnostics.push({
          reservationKey: docId,
          userId: candidate.userId,
          code: 'MALFORMED_RECORD',
          message: `Reservation '${docId}' is malformed (missing required fields or invalid types).`,
          rawRecord: candidate
        });
        skippedCount++;
        continue;
      }

      const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(docId);
      const userRef = db.collection(USERS_COLLECTION).doc(candidate.userId.trim());

      try {
        const txnResult = await db.runTransaction(async (txn: any) => {
          // Re-read inside transaction for strict atomicity and conflict detection
          const resSnap = await txn.get(resRef);
          const userSnap = await txn.get(userRef);

          if (!resSnap.exists) {
            return {
              diagnostic: {
                reservationKey: docId,
                userId: candidate.userId,
                code: 'CONCURRENT_UPDATE_SKIPPED' as const,
                message: `Reservation '${docId}' was deleted before transaction.`
              },
              skipped: 1
            };
          }

          const currentRes = resSnap.data() as TranscriptionQuotaReservationRecord;

          if (userSnap.exists) {
            const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
            if (lockCheck.locked) {
              return {
                diagnostic: {
                  reservationKey: docId,
                  userId: currentRes.userId,
                  code: 'USER_LOCKED_SKIPPED' as const,
                  message: `User account '${currentRes.userId}' is under active reconciliation lock. Candidate skipped without mutation.`
                },
                skipped: 1
              };
            }
          }

          // Re-validate status
          if (currentRes.status !== 'reserved' && currentRes.status !== 'inference_in_flight') {
            return {
              diagnostic: {
                reservationKey: docId,
                userId: currentRes.userId,
                code: 'TERMINAL_STATE_SKIPPED' as const,
                message: `Reservation '${docId}' is already in terminal/non-scavengeable state: '${currentRes.status}'.`
              },
              skipped: 1
            };
          }

          // Re-validate lease expiration timestamp
          if (typeof currentRes.leaseExpiresAt !== 'number' || currentRes.leaseExpiresAt > now) {
            return {
              diagnostic: {
                reservationKey: docId,
                userId: currentRes.userId,
                code: 'LEASE_EXTENDED_SKIPPED' as const,
                message: `Reservation '${docId}' lease was extended or renewed (leaseExpiresAt: ${currentRes.leaseExpiresAt}, now: ${now}).`
              },
              skipped: 1
            };
          }

          const nowIso = new Date(now).toISOString();

          if (currentRes.status === 'reserved') {
            if (!userSnap.exists) {
              txn.update(resRef, {
                status: 'released',
                releaseReason: 'PRE_INFERENCE_LEASE_EXPIRED_ORPHAN',
                releasedAt: nowIso,
                updatedAt: nowIso
              });
              return {
                diagnostic: {
                  reservationKey: docId,
                  userId: currentRes.userId,
                  code: 'MISSING_USER_DOCUMENT' as const,
                  message: `User document '${currentRes.userId}' not found; reservation marked released without aggregate mutation.`
                },
                action: {
                  reservationKey: currentRes.reservationKey,
                  reservationId: currentRes.reservationId,
                  userId: currentRes.userId,
                  inferenceOperationId: currentRes.inferenceOperationId,
                  action: 'reclaimed_pre_inference' as const,
                  minutesAffected: 0,
                  reason: 'User document missing; reservation marked released without user aggregate mutation.'
                },
                reclaimed: 1
              };
            }

            const userData = userSnap.data() || {};
            const rawReserved = userData.transcriptionReservedMinutes;

            // Invariant check: estimatedMinutes on reservation record must be valid
            const estCheck = verifyReservationEstimate(currentRes.estimatedMinutes);
            if (!estCheck.valid) {
              const reason = estCheck.reason || `Invalid or malformed estimatedMinutes in reservation document: ${String(currentRes.estimatedMinutes)}`;
              await this.recordOrUpdateIncident(txn, {
                operation: 'reap_pre_inference',
                resData: currentRes,
                userData,
                derivedReservationKey: docId,
                now,
                incidentType: 'INVALID_RESERVATION_ESTIMATE',
                expectedDecrement: estCheck.expectedDecrement,
                expectedDecrementDiagnostic: estCheck.expectedDecrementDiagnostic,
                observedAggregate: typeof rawReserved === 'number' && Number.isFinite(rawReserved) ? rawReserved : null,
                observedDiagnostic: typeof rawReserved !== 'number' || !Number.isFinite(rawReserved) ? String(rawReserved) : undefined,
                underflowDelta: null,
                reason
              });

              txn.update(resRef, {
                status: 'integrity_hold',
                integrityHoldAt: now,
                integrityHoldReason: reason,
                updatedAt: nowIso
              });

              return {
                diagnostic: {
                  reservationKey: docId,
                  userId: currentRes.userId,
                  code: 'INTEGRITY_HOLD_TRIGGERED' as const,
                  message: `Pre-inference reclamation triggered integrity hold: ${reason}`
                },
                action: {
                  reservationKey: currentRes.reservationKey,
                  reservationId: currentRes.reservationId,
                  userId: currentRes.userId,
                  inferenceOperationId: currentRes.inferenceOperationId,
                  action: 'marked_integrity_hold' as const,
                  minutesAffected: 0,
                  reason
                },
                integrityHold: 1
              };
            }

            const aggCheck = verifyReservedAggregate(rawReserved, currentRes.estimatedMinutes);

            if (!aggCheck.valid) {
              await this.recordOrUpdateIncident(txn, {
                operation: 'reap_pre_inference',
                resData: currentRes,
                userData,
                derivedReservationKey: docId,
                now,
                incidentType: aggCheck.incidentType,
                observedAggregate: aggCheck.observedAggregate,
                observedDiagnostic: aggCheck.observedDiagnostic,
                underflowDelta: aggCheck.underflowDelta,
                reason: aggCheck.reason
              });

              txn.update(resRef, {
                status: 'integrity_hold',
                integrityHoldAt: now,
                integrityHoldReason: aggCheck.reason,
                updatedAt: nowIso
              });

              return {
                diagnostic: {
                  reservationKey: docId,
                  userId: currentRes.userId,
                  code: 'INTEGRITY_HOLD_TRIGGERED' as const,
                  message: `Pre-inference reclamation triggered integrity hold: ${aggCheck.reason}`
                },
                action: {
                  reservationKey: currentRes.reservationKey,
                  reservationId: currentRes.reservationId,
                  userId: currentRes.userId,
                  inferenceOperationId: currentRes.inferenceOperationId,
                  action: 'marked_integrity_hold' as const,
                  minutesAffected: 0,
                  reason: aggCheck.reason || 'Underflow invariant violation'
                },
                integrityHold: 1
              };
            }

            const newReserved = (rawReserved as number) - currentRes.estimatedMinutes;

            txn.update(userRef, {
              transcriptionReservedMinutes: newReserved,
              updatedAt: nowIso
            });

            txn.update(resRef, {
              status: 'released',
              releaseReason: 'PRE_INFERENCE_LEASE_EXPIRED',
              releasedAt: nowIso,
              updatedAt: nowIso
            });

            return {
              action: {
                reservationKey: currentRes.reservationKey,
                reservationId: currentRes.reservationId,
                userId: currentRes.userId,
                inferenceOperationId: currentRes.inferenceOperationId,
                action: 'reclaimed_pre_inference' as const,
                minutesAffected: currentRes.estimatedMinutes,
                reason: 'Pre-inference lease expired without starting inference.'
              },
              reclaimed: 1
            };
          } else if (currentRes.status === 'inference_in_flight') {
            const rotatedOperationId = crypto.randomUUID();
            const nextGen = (typeof currentRes.recoveryGeneration === 'number' && Number.isFinite(currentRes.recoveryGeneration))
              ? currentRes.recoveryGeneration + 1
              : 1;

            txn.update(resRef, {
              status: 'recovery_required',
              recoveryRequiredAt: now,
              operationId: rotatedOperationId,
              recoveryGeneration: nextGen,
              updatedAt: nowIso
            });

            return {
              action: {
                reservationKey: currentRes.reservationKey,
                reservationId: currentRes.reservationId,
                userId: currentRes.userId,
                inferenceOperationId: currentRes.inferenceOperationId,
                action: 'marked_recovery_required' as const,
                minutesAffected: currentRes.estimatedMinutes,
                reason: 'In-flight inference lease expired. Quota preserved pending reconciliation.'
              },
              recoveryRequired: 1
            };
          }
        });

        if (txnResult?.action) {
          actions.push(txnResult.action);
        }
        if (txnResult?.diagnostic) {
          diagnostics.push(txnResult.diagnostic);
        }
        if (txnResult?.reclaimed) {
          reclaimedCount += txnResult.reclaimed;
        }
        if (txnResult?.recoveryRequired) {
          recoveryRequiredCount += txnResult.recoveryRequired;
        }
        if (txnResult?.integrityHold) {
          integrityHoldCount += txnResult.integrityHold;
        }
        if (txnResult?.skipped) {
          skippedCount += txnResult.skipped;
        }
      } catch (err: any) {
        diagnostics.push({
          reservationKey: docId,
          userId: candidate.userId,
          code: 'TRANSACTION_CONFLICT',
          message: `Transaction failed for reservation '${docId}': ${err?.message || String(err)}`
        });
        skippedCount++;
      }
    }

    let nextPageToken: string | undefined = undefined;
    if (docs.length === pageSize) {
      const lastDoc = docs[docs.length - 1];
      const lastData = typeof lastDoc.data === 'function' ? lastDoc.data() : (lastDoc.data || lastDoc);
      const lastLeaseExpiresAt = typeof lastData.leaseExpiresAt === 'number' ? lastData.leaseExpiresAt : 0;
      const lastKey = lastDoc.id || lastData.reservationKey;
      if (lastKey) {
        nextPageToken = encodeScavengerCursor({ leaseExpiresAt: lastLeaseExpiresAt, key: lastKey });
      }
    }

    return {
      scannedCount: docs.length,
      reclaimedCount,
      recoveryRequiredCount,
      integrityHoldCount,
      skippedCount,
      actions,
      diagnostics,
      nextPageToken
    };
  }

  /**
   * Records server-authoritative evidence of late inference completion.
   *
   * Invariants:
   * 1. Strictly informational: NEVER mutates user quota aggregates or reservation status.
   * 2. Authoritative linkage: verified against reservation document and immutable inferenceOperationId.
   * 3. Deterministic idempotent storage: keyed by derived reservation key; duplicate submissions are idempotent.
   * 4. Conflict detection: conflicting evidence for the same reservation fails closed with CONFLICTING_LATE_EVIDENCE.
   * 5. State restrictions: allowed ONLY for 'inference_in_flight' or 'recovery_required'.
   */
  async recordLateCompletionEvidence(params: RecordLateCompletionEvidenceParams): Promise<RecordLateCompletionEvidenceResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    const inferenceOperationId = validateInferenceOperationId(params.inferenceOperationId);
    const audioDurationSeconds = validateAudioDurationSeconds(params.audioDurationSeconds);

    const computedBillableMinutes = Math.max(1, Math.ceil(audioDurationSeconds / 60));
    if (params.billableMinutes !== undefined) {
      if (typeof params.billableMinutes !== 'number' || !Number.isInteger(params.billableMinutes) || params.billableMinutes < 1) {
        throw new QuotaValidationError('Billable minutes must be a positive integer >= 1.', 'INVALID_BILLABLE_MINUTES');
      }
      if (params.billableMinutes !== computedBillableMinutes) {
        throw new QuotaValidationError(
          `Supplied billableMinutes (${params.billableMinutes}) does not match duration ceiling (${computedBillableMinutes}).`,
          'INVALID_BILLABLE_MINUTES'
        );
      }
    }

    const derivedReservationKey = deriveQuotaReservationKey(userId, reservationId);
    if (params.reservationKey && params.reservationKey.trim() !== derivedReservationKey) {
      throw new QuotaValidationError(
        `Supplied reservationKey '${params.reservationKey}' does not match derived key '${derivedReservationKey}'.`,
        'INVALID_RESERVATION_KEY'
      );
    }

    if (params.tokenUsage !== undefined && params.tokenUsage !== null) {
      if (typeof params.tokenUsage !== 'object') {
        throw new QuotaValidationError('tokenUsage must be an object if provided.', 'INVALID_TOKEN_METADATA');
      }
      for (const [key, val] of Object.entries(params.tokenUsage)) {
        if (val !== undefined && val !== null) {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
            throw new QuotaValidationError(`tokenUsage.${key} must be a non-negative integer.`, 'INVALID_TOKEN_METADATA');
          }
        }
      }
    }

    if (params.finishReason !== undefined && params.finishReason !== null) {
      if (typeof params.finishReason !== 'string' || params.finishReason.length > 64) {
        throw new QuotaValidationError('finishReason must be a string of at most 64 characters.', 'INVALID_FINISH_REASON');
      }
    }

    if (params.organizationId !== undefined && params.organizationId !== null) {
      if (typeof params.organizationId !== 'string' || !params.organizationId.trim() || params.organizationId.length > 128) {
        throw new QuotaValidationError('organizationId must be a non-empty string of at most 128 characters.', 'INVALID_ORGANIZATION_ID');
      }
    }

    const evidenceKey = deriveLateEvidenceKey(userId, reservationId);
    const now = typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : Date.now();
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(derivedReservationKey);
    const evidenceRef = db.collection(QUOTA_LATE_EVIDENCE_COLLECTION).doc(evidenceKey);

    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      // All reads strictly precede all writes
      const resSnap = await txn.get(resRef);
      const evidenceSnap = await txn.get(evidenceRef);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const lockCheck = isUserReconciliationLocked(userSnap.data(), now);
        if (lockCheck.locked) {
          return {
            success: false,
            reservationId,
            reservationKey: derivedReservationKey,
            evidenceKey,
            inferenceOperationId,
            error: 'User account is under administrative reconciliation. Operation rejected.',
            errorCode: 'USER_UNDER_RECONCILIATION'
          };
        }
      }

      if (!resSnap.exists) {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: `Reservation document '${reservationId}' not found.`,
          errorCode: 'RESERVATION_NOT_FOUND'
        };
      }

      const resData = resSnap.data() as TranscriptionQuotaReservationRecord;

      if (resData.userId !== userId) {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'User ID does not match reservation owner.',
          errorCode: 'TENANT_MISMATCH'
        };
      }

      if (resData.reservationKey && resData.reservationKey !== derivedReservationKey) {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'Reservation key mismatch.',
          errorCode: 'RESERVATION_KEY_MISMATCH'
        };
      }

      // Enforce exact organization-context equality (omitted/null/mismatched all rejected for org reservations)
      const normalizedParamOrg = params.organizationId ? params.organizationId.trim() : null;
      if ((resData.organizationId ?? null) !== normalizedParamOrg) {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: `Organization ID '${normalizedParamOrg ?? 'null'}' does not match reservation organization '${resData.organizationId ?? 'null'}'.`,
          errorCode: 'ORGANIZATION_MISMATCH'
        };
      }

      // Verify immutable inferenceOperationId
      if (!resData.inferenceOperationId || resData.inferenceOperationId !== inferenceOperationId) {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'Inference operation ID does not match the reservation attempt.',
          errorCode: 'INFERENCE_IDENTITY_MISMATCH'
        };
      }

      // Check reservation status
      if (resData.status === 'reserved') {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'Cannot record late completion evidence for a reservation that has not started inference.',
          errorCode: 'RESERVATION_NOT_STARTED'
        };
      }

      if (resData.status === 'settled') {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'Cannot record late completion evidence for an already settled reservation.',
          errorCode: 'RESERVATION_ALREADY_SETTLED'
        };
      }

      if (resData.status === 'released') {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'Cannot record late completion evidence for an already released reservation.',
          errorCode: 'RESERVATION_ALREADY_RELEASED'
        };
      }

      if (resData.status === 'integrity_hold') {
        // Attempt Count Contract: late evidence recording rejects without incrementing attemptCount
        // because it does not mutate or settle quota aggregates.
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: 'Cannot record late completion evidence for a reservation in integrity hold.',
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD'
        };
      }

      if (resData.status !== 'inference_in_flight' && resData.status !== 'recovery_required') {
        return {
          success: false,
          reservationId,
          reservationKey: derivedReservationKey,
          evidenceKey,
          inferenceOperationId,
          error: `Invalid reservation status for late evidence: '${resData.status}'.`,
          errorCode: 'INVALID_RESERVATION_STATUS'
        };
      }

      // Check existing evidence
      if (evidenceSnap.exists) {
        const existing = evidenceSnap.data() as TranscriptionLateCompletionEvidenceRecord;

        const durationMatches = Math.abs(existing.audioDurationSeconds - audioDurationSeconds) < 0.001;
        const billableMatches = existing.billableMinutes === computedBillableMinutes;
        const identityMatches = existing.inferenceOperationId === inferenceOperationId;
        const userMatches = existing.userId === userId;
        const resIdMatches = existing.reservationId === reservationId;

        let tokenMatches = true;
        const existingTokens = existing.tokenUsage;
        const newTokens = params.tokenUsage;
        if (existingTokens || newTokens) {
          tokenMatches =
            (existingTokens?.promptTokenCount ?? undefined) === (newTokens?.promptTokenCount ?? undefined) &&
            (existingTokens?.candidatesTokenCount ?? undefined) === (newTokens?.candidatesTokenCount ?? undefined) &&
            (existingTokens?.totalTokenCount ?? undefined) === (newTokens?.totalTokenCount ?? undefined);
        }

        let finishMatches = true;
        if (existing.finishReason !== undefined || params.finishReason !== undefined) {
          finishMatches = (existing.finishReason || undefined) === (params.finishReason || undefined);
        }

        let orgMatches = true;
        const effectiveOrg = resData.organizationId || params.organizationId;
        if (existing.organizationId !== undefined || effectiveOrg !== undefined) {
          orgMatches = (existing.organizationId || undefined) === (effectiveOrg || undefined);
        }

        if (durationMatches && billableMatches && identityMatches && userMatches && resIdMatches && tokenMatches && finishMatches && orgMatches) {
          return {
            success: true,
            reservationId,
            reservationKey: derivedReservationKey,
            evidenceKey,
            inferenceOperationId,
            alreadyRecorded: true,
            evidence: existing
          };
        } else {
          return {
            success: false,
            reservationId,
            reservationKey: derivedReservationKey,
            evidenceKey,
            inferenceOperationId,
            error: 'Conflicting late completion evidence already exists for this reservation.',
            errorCode: 'CONFLICTING_LATE_EVIDENCE'
          };
        }
      }

      const nowIso = new Date(now).toISOString();
      const effectiveOrgId = resData.organizationId || params.organizationId;

      const newEvidence: TranscriptionLateCompletionEvidenceRecord = {
        schemaVersion: 1,
        evidenceKey,
        reservationKey: derivedReservationKey,
        reservationId,
        userId,
        ...(effectiveOrgId ? { organizationId: effectiveOrgId } : {}),
        inferenceOperationId,
        audioDurationSeconds,
        billableMinutes: computedBillableMinutes,
        ...(params.tokenUsage ? { tokenUsage: params.tokenUsage } : {}),
        ...(params.finishReason ? { finishReason: params.finishReason } : {}),
        recordedAt: nowIso,
        updatedAt: nowIso
      };

      txn.set(evidenceRef, newEvidence);

      return {
        success: true,
        reservationId,
        reservationKey: derivedReservationKey,
        evidenceKey,
        inferenceOperationId,
        alreadyRecorded: false,
        evidence: newEvidence
      };
    });
  }

  /**
   * Transactional recovery reconciliation for reservations in 'recovery_required'.
   *
   * Enforces:
   * - Reconciliation-lock ownership (blocks if locked unless matching lock credentials supplied)
   * - Reservation ownership, organization consistency, immutable inferenceOperationId, and recoveryGeneration fencing
   * - Late-completion evidence verification (settlement uses verified evidence; release requires verifiedNonExecution and absence of late evidence)
   * - Integrity hold + incident creation on conflicting evidence or aggregate underflow
   * - Idempotent duplicate reconciliation
   */
  async reconcileRecoveryReservation(
    params: ReconcileRecoveryReservationParams
  ): Promise<ReconcileRecoveryReservationResult> {
    const userId = validateIdentifier(params.userId, 'userId');
    const reservationId = validateIdentifier(params.reservationId, 'reservationId');
    if (params.outcome !== 'settled' && params.outcome !== 'released') {
      throw new QuotaValidationError(
        `Invalid reconciliation outcome '${String(params.outcome)}'. Must be 'settled' or 'released'.`,
        'INVALID_RECONCILIATION_OUTCOME'
      );
    }

    const expectedInferenceOpId =
      params.inferenceOperationId !== undefined
        ? validateInferenceOperationId(params.inferenceOperationId)
        : undefined;
    const explicitActualMinutes =
      params.actualMinutes !== undefined
        ? validateDurationMinutes(params.actualMinutes, 'actualMinutes')
        : undefined;
    const now = typeof params.now === 'number' && Number.isFinite(params.now) ? params.now : Date.now();
    const allowCrossPeriod = params.allowCrossBillingPeriodSettlement !== false;

    const reservationKey = deriveQuotaReservationKey(userId, reservationId);
    const evidenceKey = deriveLateEvidenceKey(userId, reservationId);
    const db = this.getDb();
    const resRef = db.collection(QUOTA_RESERVATIONS_COLLECTION).doc(reservationKey);
    const evidenceRef = db.collection(QUOTA_LATE_EVIDENCE_COLLECTION).doc(evidenceKey);
    const userRef = db.collection(USERS_COLLECTION).doc(userId);

    return await db.runTransaction(async (txn: any) => {
      const resSnap = await txn.get(resRef);
      const evidenceSnap = await txn.get(evidenceRef);
      const userSnap = await txn.get(userRef);

      if (userSnap.exists) {
        const userDataForLock = userSnap.data() || {};
        const lockCheck = isUserReconciliationLocked(userDataForLock, now);
        if (lockCheck.locked) {
          const creds = params.reconciliationLockCredentials;
          const activeLock = lockCheck.lock;
          const matchesCreds =
            Boolean(creds) &&
            Boolean(activeLock) &&
            activeLock!.lockId === creds!.lockId &&
            activeLock!.fencingToken === creds!.fencingToken;

          if (!matchesCreds) {
            return {
              success: false,
              reservationId,
              reservationKey,
              error: 'User account is under administrative reconciliation. Matching lock credentials required.',
              errorCode: 'USER_UNDER_RECONCILIATION',
            };
          }
        }
      }

      if (!resSnap.exists) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Reservation document '${reservationId}' not found.`,
          errorCode: 'RESERVATION_NOT_FOUND',
        };
      }

      const resData = resSnap.data() as TranscriptionQuotaReservationRecord;

      if (resData.userId !== userId) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Forbidden: reservation belongs to a different user account.',
          errorCode: 'TENANT_MISMATCH',
        };
      }

      // Enforce exact organization-context equality (omitted/null/mismatched all rejected for org reservations)
      const normalizedParamOrg = params.organizationId ? params.organizationId.trim() : null;
      if ((resData.organizationId ?? null) !== normalizedParamOrg) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Organization ID '${normalizedParamOrg ?? 'null'}' does not match reservation organization '${resData.organizationId ?? 'null'}'.`,
          errorCode: 'ORGANIZATION_MISMATCH',
        };
      }

      if (expectedInferenceOpId && resData.inferenceOperationId !== expectedInferenceOpId) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Inference operation ID does not match reservation.',
          errorCode: 'INFERENCE_IDENTITY_MISMATCH',
        };
      }

      if (
        params.expectedOperationId !== undefined &&
        resData.operationId !== params.expectedOperationId
      ) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Operation ID does not match current reservation fencing token.',
          errorCode: 'STALE_OPERATION_ID',
        };
      }

      if (
        params.expectedRecoveryGeneration !== undefined &&
        resData.recoveryGeneration !== params.expectedRecoveryGeneration
      ) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Recovery generation mismatch: expected ${params.expectedRecoveryGeneration}, found ${String(resData.recoveryGeneration)}.`,
          errorCode: 'STALE_RECOVERY_GENERATION',
        };
      }

      // Idempotency for already reconciled terminal states
      if (resData.status === 'settled') {
        if (params.outcome === 'settled') {
          return {
            success: true,
            reservationId,
            reservationKey,
            outcome: 'settled',
            inferenceOperationId: resData.inferenceOperationId,
            recoveryGeneration: resData.recoveryGeneration,
            settledMinutes: resData.actualMinutes,
            alreadyReconciled: true,
          };
        }
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Cannot release an already settled reservation.',
          errorCode: 'CANNOT_RELEASE_SETTLED_RESERVATION',
        };
      }

      if (resData.status === 'released') {
        if (params.outcome === 'released') {
          return {
            success: true,
            reservationId,
            reservationKey,
            outcome: 'released',
            inferenceOperationId: resData.inferenceOperationId,
            recoveryGeneration: resData.recoveryGeneration,
            releasedMinutes: resData.estimatedMinutes,
            alreadyReconciled: true,
          };
        }
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Cannot settle an already released reservation.',
          errorCode: 'CANNOT_SETTLE_RELEASED_RESERVATION',
        };
      }

      if (resData.status === 'integrity_hold') {
        await this.recordOrUpdateIncident(txn, {
          operation: 'reconcile_recovery',
          resData,
          userData: userSnap.exists ? userSnap.data() : undefined,
          derivedReservationKey: reservationKey,
          now,
        });
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Reservation is in integrity hold due to an accounting invariant failure.',
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD',
        };
      }

      if (resData.status !== 'recovery_required') {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Only 'recovery_required' reservations can be reconciled (current status: '${resData.status}').`,
          errorCode: 'INVALID_RESERVATION_STATUS',
        };
      }

      if (!userSnap.exists) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `User document '${userId}' not found.`,
          errorCode: 'USER_NOT_FOUND',
        };
      }

      const estCheck = verifyReservationEstimate(resData.estimatedMinutes);
      if (!estCheck.valid) {
        const reason = estCheck.reason || `Invalid estimatedMinutes: ${String(resData.estimatedMinutes)}`;
        await this.recordOrUpdateIncident(txn, {
          operation: 'reconcile_recovery',
          resData,
          userData: userSnap.data() || {},
          derivedReservationKey: reservationKey,
          now,
          incidentType: 'INVALID_RESERVATION_ESTIMATE',
          expectedDecrement: estCheck.expectedDecrement,
          expectedDecrementDiagnostic: estCheck.expectedDecrementDiagnostic,
          observedAggregate:
            typeof userSnap.data()?.transcriptionReservedMinutes === 'number' &&
            Number.isFinite(userSnap.data()?.transcriptionReservedMinutes)
              ? userSnap.data()?.transcriptionReservedMinutes
              : null,
          underflowDelta: null,
          reason,
        });
        const nowIso = new Date(now).toISOString();
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: reason,
          updatedAt: nowIso,
        });
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Reservation estimate invariant failure: ${reason}`,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD',
        };
      }

      const userData = userSnap.data() || {};
      const rawReserved = userData.transcriptionReservedMinutes;
      const aggCheck = verifyReservedAggregate(rawReserved, resData.estimatedMinutes);
      if (!aggCheck.valid) {
        await this.recordOrUpdateIncident(txn, {
          operation: 'reconcile_recovery',
          resData,
          userData,
          derivedReservationKey: reservationKey,
          now,
          incidentType: aggCheck.incidentType,
          observedAggregate: aggCheck.observedAggregate,
          observedDiagnostic: aggCheck.observedDiagnostic,
          underflowDelta: aggCheck.underflowDelta,
          reason: aggCheck.reason,
        });
        const nowIso = new Date(now).toISOString();
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: aggCheck.reason,
          updatedAt: nowIso,
        });
        return {
          success: false,
          reservationId,
          reservationKey,
          error: `Quota integrity hold triggered during reconciliation: ${aggCheck.reason}`,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD',
        };
      }

      const evidence = evidenceSnap.exists
        ? (evidenceSnap.data() as TranscriptionLateCompletionEvidenceRecord)
        : null;

      if (evidence) {
        const evOpMismatch =
          !resData.inferenceOperationId ||
          evidence.inferenceOperationId !== resData.inferenceOperationId;
        const evUserMismatch = evidence.userId !== userId;
        const evResMismatch = evidence.reservationId !== reservationId;
        if (evOpMismatch || evUserMismatch || evResMismatch) {
          const reason = 'Late completion evidence identity conflicts with reservation record.';
          await this.recordOrUpdateIncident(txn, {
            operation: 'reconcile_recovery',
            resData,
            userData,
            derivedReservationKey: reservationKey,
            now,
            incidentType: 'CONFLICTING_LATE_EVIDENCE',
            observedAggregate: rawReserved as number,
            underflowDelta: null,
            reason,
          });
          const nowIso = new Date(now).toISOString();
          txn.update(resRef, {
            status: 'integrity_hold',
            integrityHoldAt: now,
            integrityHoldReason: reason,
            updatedAt: nowIso,
          });
          return {
            success: false,
            reservationId,
            reservationKey,
            error: reason,
            errorCode: 'RESERVATION_IN_INTEGRITY_HOLD',
          };
        }
      }

      const nowIso = new Date(now).toISOString();
      const newReservedAggregate = (rawReserved as number) - resData.estimatedMinutes;

      if (params.outcome === 'released') {
        if (evidence) {
          const reason = 'Cannot release reservation because verified late completion evidence exists.';
          await this.recordOrUpdateIncident(txn, {
            operation: 'reconcile_recovery',
            resData,
            userData,
            derivedReservationKey: reservationKey,
            now,
            incidentType: 'CONFLICTING_LATE_EVIDENCE',
            observedAggregate: rawReserved as number,
            underflowDelta: null,
            reason,
          });
          txn.update(resRef, {
            status: 'integrity_hold',
            integrityHoldAt: now,
            integrityHoldReason: reason,
            updatedAt: nowIso,
          });
          return {
            success: false,
            reservationId,
            reservationKey,
            error: reason,
            errorCode: 'RESERVATION_IN_INTEGRITY_HOLD',
          };
        }

        if (params.verifiedNonExecution !== true) {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: 'Release of a recovery_required reservation requires explicit verifiedNonExecution=true.',
            errorCode: 'NON_EXECUTION_PROOF_REQUIRED',
          };
        }

        txn.update(userRef, {
          transcriptionReservedMinutes: newReservedAggregate,
          updatedAt: nowIso,
        });
        txn.update(resRef, {
          status: 'released',
          releaseReason: params.reason || 'RECOVERY_VERIFIED_NON_EXECUTION',
          releasedAt: nowIso,
          updatedAt: nowIso,
        });

        return {
          success: true,
          reservationId,
          reservationKey,
          outcome: 'released',
          inferenceOperationId: resData.inferenceOperationId,
          recoveryGeneration: resData.recoveryGeneration,
          releasedMinutes: resData.estimatedMinutes,
          alreadyReconciled: false,
        };
      }

      // outcome === 'settled'
      if (evidence && explicitActualMinutes !== undefined && explicitActualMinutes !== evidence.billableMinutes) {
        const reason = `Supplied actualMinutes (${explicitActualMinutes}) conflicts with late completion evidence (${evidence.billableMinutes}).`;
        await this.recordOrUpdateIncident(txn, {
          operation: 'reconcile_recovery',
          resData,
          userData,
          derivedReservationKey: reservationKey,
          now,
          incidentType: 'CONFLICTING_LATE_EVIDENCE',
          observedAggregate: rawReserved as number,
          underflowDelta: null,
          reason,
        });
        txn.update(resRef, {
          status: 'integrity_hold',
          integrityHoldAt: now,
          integrityHoldReason: reason,
          updatedAt: nowIso,
        });
        return {
          success: false,
          reservationId,
          reservationKey,
          error: reason,
          errorCode: 'RESERVATION_IN_INTEGRITY_HOLD',
        };
      }

      const actualMinutes = evidence?.billableMinutes ?? explicitActualMinutes;
      if (actualMinutes === undefined) {
        return {
          success: false,
          reservationId,
          reservationKey,
          error: 'Settlement requires verified late completion evidence or explicit actualMinutes.',
          errorCode: 'EVIDENCE_OR_DURATION_REQUIRED',
        };
      }

      let billingPeriodRolloverDetected = false;
      if (resData.billingPeriodSnapshot) {
        const snap = resData.billingPeriodSnapshot;
        if (
          (snap.subscriptionStartDate && userData.subscriptionStartDate !== snap.subscriptionStartDate) ||
          (snap.nextRefreshDate && userData.nextRefreshDate !== snap.nextRefreshDate)
        ) {
          billingPeriodRolloverDetected = true;
          if (!allowCrossPeriod) {
            return {
              success: false,
              reservationId,
              reservationKey,
              error: 'Billing period changed since reservation was created.',
              errorCode: 'BILLING_PERIOD_CHANGED',
              billingPeriodRolloverDetected: true,
            };
          }
        }
      }

      let recoverySettlementEntitlement: { effectivePlan?: SubscriptionTier; monthlyMinuteLimitOverride?: number };
      if (billingPeriodRolloverDetected) {
        const crossPeriodEnt = await resolveTranscriptionEntitlementWithReader(
          userId,
          userSnap,
          (col, docId) => txn.get(db.collection(col).doc(docId)),
          now
        );
        recoverySettlementEntitlement = crossPeriodEnt.ok
          ? { effectivePlan: crossPeriodEnt.effectivePlan }
          : { effectivePlan: 'free' };
      } else {
        recoverySettlementEntitlement = resolveSettlementEntitlementFromSnapshot(resData.billingPeriodSnapshot);
      }

      const {
        baseLimit,
        monthlyUsed,
        topupBalance,
        reservedMinutes,
      } = calculateUserAvailableQuota(userData, recoverySettlementEntitlement);

      const delta = actualMinutes - resData.estimatedMinutes;
      if (delta > 0) {
        const availableMonthly = Math.max(0, baseLimit - monthlyUsed);
        const unreservedPool = availableMonthly + topupBalance - reservedMinutes;
        if (unreservedPool < delta) {
          return {
            success: false,
            reservationId,
            reservationKey,
            error: `Actual duration (${actualMinutes}m) exceeds estimated reservation (${resData.estimatedMinutes}m) and user has insufficient remaining quota.`,
            errorCode: 'INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE',
          };
        }
      }

      const availMonthly = Math.max(0, baseLimit - monthlyUsed);
      const deductFromMonthly = Math.min(actualMinutes, availMonthly);
      const remainder = actualMinutes - deductFromMonthly;

      const newMonthlyMinutesUsed = monthlyUsed + deductFromMonthly;
      const newTopupBalance = Math.max(0, topupBalance - remainder);
      const newLifetimeMinutesUsed = (typeof userData.minutesUsed === 'number' ? userData.minutesUsed : 0) + actualMinutes;

      txn.update(userRef, {
        monthlyMinutesUsed: newMonthlyMinutesUsed,
        minuteTopupBalance: newTopupBalance,
        extraMinutes: newTopupBalance,
        minutesUsed: newLifetimeMinutesUsed,
        transcriptionReservedMinutes: newReservedAggregate,
        lastUsedDate: nowIso,
        updatedAt: nowIso,
      });

      txn.update(resRef, {
        status: 'settled',
        actualMinutes,
        settledAt: nowIso,
        updatedAt: nowIso,
      });

      const remainingMinutes = Math.max(0, baseLimit - newMonthlyMinutesUsed) + newTopupBalance - newReservedAggregate;

      return {
        success: true,
        reservationId,
        reservationKey,
        outcome: 'settled',
        inferenceOperationId: resData.inferenceOperationId,
        recoveryGeneration: resData.recoveryGeneration,
        settledMinutes: actualMinutes,
        alreadyReconciled: false,
        monthlyMinutesUsed: newMonthlyMinutesUsed,
        minuteTopupBalance: newTopupBalance,
        remainingMinutes,
        billingPeriodRolloverDetected,
      };
    });
  }

  /**
   * Read-only helper: inspects current quota and availability status for a user.
   */
  async getUserQuotaStatus(userId: string): Promise<UserQuotaStatusResult> {
    const validUserId = validateIdentifier(userId, 'userId');
    const db = this.getDb();
    const userDoc = await db.collection(USERS_COLLECTION).doc(validUserId).get();

    if (!userDoc.exists) {
      throw new Error(`User document '${validUserId}' not found.`);
    }

    const userData = userDoc.data() || {};
    const entRes = await resolveTranscriptionEntitlementWithReader(
      validUserId,
      userDoc,
      (col, docId) => db.collection(col).doc(docId).get(),
      Date.now()
    );
    if (!entRes.ok) {
      const failure = entRes as Extract<typeof entRes, { ok: false }>;
      throw new Error(`[${failure.errorCode}] ${failure.error}`);
    }

    const {
      plan,
      baseLimit,
      monthlyUsed,
      topupBalance,
      reservedMinutes,
      totalAvailable
    } = calculateUserAvailableQuota(userData, { effectivePlan: entRes.effectivePlan });

    return {
      userId: validUserId,
      plan,
      monthlyLimit: baseLimit,
      monthlyUsed,
      topupBalance,
      reservedMinutes,
      availableMinutes: Math.max(0, totalAvailable)
    };
  }
}

// Global singleton instance for server runtime
let defaultServiceInstance: TranscriptionQuotaService | null = null;

export function getTranscriptionQuotaService(customDb?: any): TranscriptionQuotaService {
  if (customDb) {
    return new TranscriptionQuotaService(customDb);
  }
  if (!defaultServiceInstance) {
    defaultServiceInstance = new TranscriptionQuotaService();
  }
  return defaultServiceInstance;
}
