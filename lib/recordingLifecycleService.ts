import crypto from 'node:crypto';
import { FieldPath } from 'firebase-admin/firestore';
import type {
  AudioToTextRecord,
  DurableActiveWriterRecord,
  DurableActiveWriterState,
  PurgeState,
  RecordingLegalHoldRecord,
  RecordingPurgeCommitLockRecord,
  RecordingPurgeGuardRecord,
  RecordingPurgeGuardStatus,
} from '../types.js';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ISO_TIMESTAMP_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export const RECORDING_PURGE_GUARDS_COLLECTION = 'recordingPurgeGuards';
export const RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION = 'activeWriters';
export const RECORDING_LEGAL_HOLDS_COLLECTION = 'recordingLegalHolds';
export const RECORDING_PURGE_COMMIT_LOCKS_COLLECTION = 'recordingPurgeCommitLocks';

export const VALID_ACTIVE_WRITER_STATES = new Set<DurableActiveWriterState>([
  'creating_session',
  'session_active',
  'writing_in_flight',
  'completed',
  'aborted_confirmed',
  'abandoned_unissued',
  'revoked',
  'completed_unlinked',
]);

const VALID_PURGE_GUARD_STATUSES = new Set<RecordingPurgeGuardStatus>([
  'frozen',
  'purging',
  'purged',
]);

const FROZEN_RECORDING_PURGE_STATES = new Set<PurgeState>([
  'pending',
  'in_progress',
  'purged',
]);

export type RecordingLifecycleErrorCode =
  | 'INVALID_LIFECYCLE_ID'
  | 'INVALID_FREEZE_ACTOR'
  | 'LIFECYCLE_ID_IMMUTABLE'
  | 'LIFECYCLE_ID_MIGRATION_ONLY'
  | 'LIFECYCLE_MISMATCH'
  | 'MALFORMED_LEGAL_HOLD_AUTHORITY'
  | 'MALFORMED_PURGE_COMMIT_LOCK'
  | 'MALFORMED_PURGE_GUARD'
  | 'MISSING_LIFECYCLE_ID'
  | 'MISSING_TRANSACTION_READ'
  | 'RECORDING_ALREADY_EXISTS'
  | 'RECORDING_FROZEN'
  | 'RECORDING_ID_REUSE_BLOCKED'
  | 'RECORDING_NOT_FOUND'
  | 'TENANT_MISMATCH'
  | 'TRANSACTION_UNAVAILABLE';

export class RecordingLifecycleError extends Error {
  public readonly code: RecordingLifecycleErrorCode;

  constructor(code: RecordingLifecycleErrorCode, message: string) {
    super(message);
    this.name = 'RecordingLifecycleError';
    this.code = code;
  }
}

/**
 * Generates a cryptographically secure UUIDv4 recording lifecycle identifier.
 */
export function generateLifecycleId(): string {
  return crypto.randomUUID();
}

/**
 * Validates that a value is a non-empty UUIDv4 lifecycle identifier string.
 */
export function isValidLifecycleId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_REGEX.test(value.trim());
}

/**
 * Asserts that a lifecycle identifier is a valid UUIDv4 string and returns the trimmed value.
 */
export function assertValidLifecycleId(value: unknown, context = 'recording'): string {
  if (!isValidLifecycleId(value)) {
    throw new RecordingLifecycleError(
      'INVALID_LIFECYCLE_ID',
      `Invalid or missing lifecycleId for ${context}: expected a UUIDv4 string.`
    );
  }
  return value.trim();
}

/**
 * Resolves the authoritative lifecycleId for a recording write (creation or update),
 * enforcing immutability on existing recordings and preventing silent overwrite or
 * accidental replacement via object spreads.
 *
 * Rules:
 * - Existing recording with valid lifecycleId:
 *   - Incoming lifecycleId, if provided, MUST match existing.lifecycleId.
 *   - If incoming omits lifecycleId, existing.lifecycleId is preserved.
 * - Existing legacy recording without lifecycleId (undefined or null):
 *   - Ordinary updates must NOT silently fabricate a lifecycleId (returns undefined).
 *   - If incoming explicitly supplies a malformed lifecycleId, rejects with INVALID_LIFECYCLE_ID.
 * - Existing recording with malformed lifecycleId:
 *   - Rejects modification unless repaired via migration/operator remediation.
 * - New recording (!existing):
 *   - Requires allowCreate === true.
 *   - Uses incoming.lifecycleId if valid UUIDv4, rejects if incoming.lifecycleId is malformed,
 *     or generates a fresh UUIDv4 if omitted.
 */
export function resolveRecordingLifecycleForWrite(
  existing: Partial<AudioToTextRecord> | null | undefined,
  incoming: Partial<AudioToTextRecord>,
  options?: { allowCreate?: boolean }
): string | undefined {
  const hasIncomingLifecycle =
    incoming.lifecycleId !== undefined && incoming.lifecycleId !== null;

  if (existing) {
    const existingLifecycle = existing.lifecycleId;

    if (existingLifecycle === undefined || existingLifecycle === null) {
      if (hasIncomingLifecycle) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_ID_MIGRATION_ONLY',
          `Cannot assign lifecycleId to existing legacy recording "${existing.id ?? incoming.id ?? 'unknown'}" through an ordinary write; use legacy migration.`
        );
      }
      // Preserve absence on ordinary updates to legacy recordings; migration assigns it.
      return undefined;
    }

    const validExisting = assertValidLifecycleId(
      existingLifecycle,
      `existing recording "${existing.id ?? incoming.id ?? 'unknown'}"`
    );

    if (hasIncomingLifecycle) {
      const incomingTrimmed = assertValidLifecycleId(
        incoming.lifecycleId,
        `incoming update for "${existing.id ?? incoming.id ?? 'unknown'}"`
      );
      if (incomingTrimmed !== validExisting) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_ID_IMMUTABLE',
          `Cannot change immutable lifecycleId on recording "${existing.id ?? incoming.id ?? 'unknown'}".`
        );
      }
    }

    return validExisting;
  }

  if (!options?.allowCreate) {
    throw new RecordingLifecycleError(
      'RECORDING_NOT_FOUND',
      `Cannot update non-existent recording "${incoming.id ?? 'unknown'}".`
    );
  }

  if (hasIncomingLifecycle) {
    return assertValidLifecycleId(
      incoming.lifecycleId,
      `new recording "${incoming.id ?? 'unknown'}"`
    );
  }

  return generateLifecycleId();
}

export interface LegacyLifecycleMigrationFailure {
  recordingId: string;
  code: string;
  reason: string;
}

export interface LegacyLifecycleMigrationOptions {
  batchSize?: number;
  startAfterId?: string | null;
  dryRun?: boolean;
  now?: Date | string | number;
  collectionName?: string;
}

export interface LegacyLifecycleMigrationResult {
  dryRun: boolean;
  examined: number;
  candidatesObserved: number;
  eligible: number;
  migrated: number;
  skipped: number;
  failed: number;
  hasMore: boolean;
  nextCursor: string | null;
  failures: LegacyLifecycleMigrationFailure[];
}

const DEFAULT_MIGRATION_BATCH_SIZE = 50;
const MAX_MIGRATION_BATCH_SIZE = 200;

/**
 * Bounded, paginated, resumable, and transactionally safe legacy migration that assigns
 * UUIDv4 `lifecycleId` values to recordings lacking one.
 *
 * Guarantees:
 * - Never fabricates timestamp-based IDs; always uses `generateLifecycleId()` (UUIDv4).
 * - Uses a Firestore transaction per eligible document so concurrent migration workers
 *   cannot overwrite each other's assigned `lifecycleId`.
 * - Preserves existing valid `lifecycleId` values unchanged.
 * - Reports malformed `lifecycleId` values as failures without silently overwriting them.
 * - Dry-run performs zero writes.
 */
export async function migrateLegacyRecordingLifecycleIds(
  db: any,
  options: LegacyLifecycleMigrationOptions = {}
): Promise<LegacyLifecycleMigrationResult> {
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new RecordingLifecycleError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required for legacy lifecycle migration.'
    );
  }

  const collectionName = options.collectionName || 'recordings';
  const dryRun = Boolean(options.dryRun);
  const rawBatch = options.batchSize ?? DEFAULT_MIGRATION_BATCH_SIZE;
  const batchSize = Math.max(
    1,
    Math.min(MAX_MIGRATION_BATCH_SIZE, Number.isFinite(rawBatch) ? Math.floor(rawBatch) : DEFAULT_MIGRATION_BATCH_SIZE)
  );
  const nowIso =
    options.now !== undefined
      ? new Date(options.now).toISOString()
      : new Date().toISOString();

  const orderByTarget =
    typeof FieldPath?.documentId === 'function' ? FieldPath.documentId() : '__name__';
  let query: any = db.collection(collectionName).orderBy(orderByTarget);
  if (typeof options.startAfterId === 'string' && options.startAfterId.trim().length > 0) {
    query = query.startAfter(options.startAfterId.trim());
  }
  const snap = await query.limit(batchSize + 1).get();
  const allDocs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
  const hasMore = allDocs.length > batchSize;
  const pageDocs = hasMore ? allDocs.slice(0, batchSize) : allDocs;
  const nextCursor = hasMore && pageDocs.length > 0 ? String(pageDocs[pageDocs.length - 1].id) : null;

  let examined = 0;
  let candidatesObserved = 0;
  let migrated = 0;
  let skipped = 0;
  let failed = 0;
  const failures: LegacyLifecycleMigrationFailure[] = [];

  for (const docSnap of pageDocs) {
    examined++;
    const recordingId = String(docSnap.id);
    const data = (typeof docSnap.data === 'function' ? docSnap.data() : docSnap.data) || {};
    const currentLifecycle = data.lifecycleId;

    if (currentLifecycle !== undefined && currentLifecycle !== null) {
      if (isValidLifecycleId(currentLifecycle)) {
        skipped++;
      } else {
        failed++;
        failures.push({
          recordingId,
          code: 'MALFORMED_LIFECYCLE_ID',
          reason: `Existing lifecycleId is malformed (type=${typeof currentLifecycle}); refusing silent replacement.`,
        });
      }
      continue;
    }

    candidatesObserved++;
    if (dryRun) {
      continue;
    }

    const docRef = db.collection(collectionName).doc(recordingId);
    try {
      const outcome = await db.runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(docRef);
        if (!freshSnap || !freshSnap.exists) {
          return { status: 'skipped' as const };
        }
        const freshData =
          (typeof freshSnap.data === 'function' ? freshSnap.data() : freshSnap.data) || {};
        const freshLifecycle = freshData.lifecycleId;

        if (freshLifecycle !== undefined && freshLifecycle !== null) {
          if (isValidLifecycleId(freshLifecycle)) {
            return { status: 'skipped' as const };
          }
          return {
            status: 'failed' as const,
            code: 'MALFORMED_LIFECYCLE_ID',
            reason: `Concurrent/existing lifecycleId is malformed (type=${typeof freshLifecycle}); refusing silent replacement.`,
          };
        }

        const assignedLifecycleId = generateLifecycleId();
        const patch = {
          lifecycleId: assignedLifecycleId,
          lifecycleMigratedAt: nowIso,
        };
        if (typeof tx.update === 'function') {
          tx.update(docRef, patch);
        } else {
          tx.set(docRef, patch, { merge: true });
        }
        return { status: 'migrated' as const, lifecycleId: assignedLifecycleId };
      });

      if (outcome.status === 'migrated') {
        migrated++;
      } else if (outcome.status === 'skipped') {
        skipped++;
      } else {
        failed++;
        failures.push({
          recordingId,
          code: outcome.code,
          reason: outcome.reason,
        });
      }
    } catch (err: any) {
      failed++;
      failures.push({
        recordingId,
        code: err?.code ? String(err.code) : 'MIGRATION_TX_FAILED',
        reason: err?.message ? String(err.message) : String(err),
      });
    }
  }

  return {
    dryRun,
    examined,
    candidatesObserved,
    eligible: candidatesObserved,
    migrated,
    skipped,
    failed,
    hasMore,
    nextCursor,
    failures,
  };
}

// ============================================================================
// Authoritative Deletion Fence & Writer Guard APIs (Batch 4B.3b.2a)
// ============================================================================

/**
 * Returns true if the recording's purgeState indicates a frozen/purging/purged lifecycle.
 */
export function isRecordingPurgeFrozenState(purgeState: unknown): boolean {
  if (typeof purgeState !== 'string') return false;
  return FROZEN_RECORDING_PURGE_STATES.has(purgeState as PurgeState);
}

/**
 * Validates that a value is a strict ISO-8601 timestamp string without calendar rollover.
 */
export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_REGEX.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(trimmed));
}

/**
 * Validates that a deletion guard document conforms to the authoritative RecordingPurgeGuardRecord schema.
 */
export function isValidPurgeGuardRecord(
  guard: unknown,
  expectedRecordingId?: string
): guard is RecordingPurgeGuardRecord {
  if (!guard || typeof guard !== 'object' || Array.isArray(guard)) {
    return false;
  }
  const g = guard as Record<string, unknown>;
  if (typeof g.recordingId !== 'string' || g.recordingId.trim().length === 0) {
    return false;
  }
  if (expectedRecordingId && g.recordingId !== expectedRecordingId) {
    return false;
  }
  if (!isValidLifecycleId(g.lifecycleId)) {
    return false;
  }
  if (
    g.ownerUserId !== undefined &&
    (typeof g.ownerUserId !== 'string' || g.ownerUserId.trim().length === 0)
  ) {
    return false;
  }
  if (
    g.organizationId !== undefined &&
    g.organizationId !== null &&
    (typeof g.organizationId !== 'string' || g.organizationId.trim().length === 0)
  ) {
    return false;
  }
  if (typeof g.status !== 'string' || !VALID_PURGE_GUARD_STATUSES.has(g.status as RecordingPurgeGuardStatus)) {
    return false;
  }
  if (!isValidIsoTimestamp(g.frozenAt)) {
    return false;
  }
  if (typeof g.frozenBy !== 'string' || g.frozenBy.trim().length === 0) {
    return false;
  }
  if (typeof g.generation !== 'number' || !Number.isInteger(g.generation) || g.generation < 1) {
    return false;
  }
  if (!isValidIsoTimestamp(g.updatedAt)) {
    return false;
  }
  return true;
}

export function isValidActiveWriterState(value: unknown): value is DurableActiveWriterState {
  return typeof value === 'string' && VALID_ACTIVE_WRITER_STATES.has(value as DurableActiveWriterState);
}

/**
 * Validates that a durable active-writer registration record conforms to DurableActiveWriterRecord.
 */
export function isValidActiveWriterRecord(
  record: unknown,
  expectedRecordingId?: string
): record is DurableActiveWriterRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const w = record as Record<string, unknown>;
  if (typeof w.writerId !== 'string' || w.writerId.trim().length === 0) return false;
  if (typeof w.recordingId !== 'string' || w.recordingId.trim().length === 0) return false;
  if (expectedRecordingId && w.recordingId.trim() !== expectedRecordingId) return false;
  if (!isValidLifecycleId(w.lifecycleId)) return false;
  if (typeof w.uploadSessionId !== 'string' || w.uploadSessionId.trim().length === 0) return false;
  if (typeof w.userId !== 'string' || w.userId.trim().length === 0) return false;
  if (w.organizationId !== null && typeof w.organizationId !== 'string') return false;
  if (typeof w.storagePath !== 'string' || w.storagePath.trim().length === 0) return false;
  if (!isValidActiveWriterState(w.state)) return false;
  if (!isValidIsoTimestamp(w.createdAt)) return false;
  if (!isValidIsoTimestamp(w.updatedAt)) return false;
  if (w.state === 'session_active' && (typeof w.resumableSessionUri !== 'string' || w.resumableSessionUri.trim().length === 0)) {
    return false;
  }
  return true;
}

/**
 * Returns true ONLY if the writer record is valid AND in a drained state backed by
 * authoritative evidence. Unknown, malformed, or unresolved states return false.
 * Lease expiry alone NEVER satisfies drain.
 */
export function isActiveWriterDrained(
  record: unknown,
  expectedRecordingId?: string
): boolean {
  if (!isValidActiveWriterRecord(record, expectedRecordingId)) {
    return false;
  }
  switch (record.state) {
    case 'completed':
      return Boolean(record.completedAt && isValidIsoTimestamp(record.completedAt));
    case 'aborted_confirmed':
      return Boolean(
        record.cancellationEvidence &&
          record.cancellationEvidence.httpStatus === 499 &&
          record.cancellationEvidence.objectAbsentVerified === true &&
          isValidIsoTimestamp(record.cancellationEvidence.cancelledAt)
      );
    case 'abandoned_unissued':
      return Boolean(
        record.unissuedEvidence &&
          typeof record.unissuedEvidence.reason === 'string' &&
          record.unissuedEvidence.reason.trim().length > 0 &&
          isValidIsoTimestamp(record.unissuedEvidence.confirmedAt)
      );
    case 'revoked':
      return Boolean(
        record.cancellationEvidence &&
          record.cancellationEvidence.objectAbsentVerified === true &&
          isValidIsoTimestamp(record.cancellationEvidence.cancelledAt)
      );
    case 'creating_session':
    case 'session_active':
    case 'writing_in_flight':
    case 'completed_unlinked':
    default:
      return false;
  }
}

/**
 * Validates that an authoritative durable legal-hold record conforms to RecordingLegalHoldRecord.
 */
export function isValidLegalHoldRecord(
  record: unknown,
  expectedRecordingId?: string
): record is RecordingLegalHoldRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const r = record as Record<string, unknown>;
  if (typeof r.recordingId !== 'string' || r.recordingId.trim().length === 0) {
    return false;
  }
  if (expectedRecordingId && r.recordingId !== expectedRecordingId) {
    return false;
  }
  if (!isValidLifecycleId(r.lifecycleId)) {
    return false;
  }
  if (typeof r.ownerUserId !== 'string' || r.ownerUserId.trim().length === 0) {
    return false;
  }
  if (
    r.organizationId !== null &&
    (typeof r.organizationId !== 'string' || r.organizationId.trim().length === 0)
  ) {
    return false;
  }
  if (typeof r.held !== 'boolean') {
    return false;
  }
  if (typeof r.generation !== 'number' || !Number.isInteger(r.generation) || r.generation < 1) {
    return false;
  }
  if (!isValidIsoTimestamp(r.updatedAt)) {
    return false;
  }
  if (r.held === true) {
    if (typeof r.reason !== 'string' || r.reason.trim().length === 0) return false;
    if (typeof r.setBy !== 'string' || r.setBy.trim().length === 0) return false;
    if (!isValidIsoTimestamp(r.setAt)) return false;
  } else {
    if (typeof r.releasedBy !== 'string' || r.releasedBy.trim().length === 0) return false;
    if (!isValidIsoTimestamp(r.releasedAt)) return false;
    if (typeof r.releaseReason !== 'string' || r.releaseReason.trim().length === 0) return false;
  }
  return true;
}

const COMMIT_LOCK_EXECUTION_ID_REGEX =
  /^purge_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validates that a shared purge commit-lock coordination record conforms to RecordingPurgeCommitLockRecord.
 * Enforces all-or-nothing consistency for committed execution fields and monotonic generation/version bounds.
 */
export function isValidPurgeCommitLockRecord(
  record: unknown,
  expectedRecordingId?: string
): record is RecordingPurgeCommitLockRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const r = record as Record<string, unknown>;
  if (typeof r.recordingId !== 'string' || r.recordingId.trim().length === 0) {
    return false;
  }
  if (expectedRecordingId && r.recordingId !== expectedRecordingId) {
    return false;
  }
  if (!isValidLifecycleId(r.lifecycleId)) {
    return false;
  }
  if (
    typeof r.lastHoldGeneration !== 'number' ||
    !Number.isInteger(r.lastHoldGeneration) ||
    r.lastHoldGeneration < 0
  ) {
    return false;
  }
  if (
    typeof r.lockVersion !== 'number' ||
    !Number.isInteger(r.lockVersion) ||
    r.lockVersion < 1
  ) {
    return false;
  }
  if (!isValidIsoTimestamp(r.updatedAt)) {
    return false;
  }

  const isUncommitted =
    r.committedExecutionId === null &&
    r.committedExecutionGeneration === null &&
    r.committedAt === null;

  if (isUncommitted) {
    return true;
  }

  if (
    typeof r.committedExecutionId !== 'string' ||
    !COMMIT_LOCK_EXECUTION_ID_REGEX.test(r.committedExecutionId)
  ) {
    return false;
  }
  if (
    typeof r.committedExecutionGeneration !== 'number' ||
    !Number.isInteger(r.committedExecutionGeneration) ||
    r.committedExecutionGeneration < 1
  ) {
    return false;
  }
  if (!isValidIsoTimestamp(r.committedAt)) {
    return false;
  }
  return true;
}

/**
 * Evaluates a read deletion guard record (if present) and fails closed if frozen,
 * malformed, or referencing a different lifecycle.
 */
export function assertPurgeGuardAllowsWrite(
  guard: unknown,
  recordingId: string,
  expectedLifecycleId?: string
): void {
  if (guard === null || guard === undefined) {
    return;
  }
  if (!isValidPurgeGuardRecord(guard, recordingId)) {
    throw new RecordingLifecycleError(
      'MALFORMED_PURGE_GUARD',
      `Deletion guard for recording "${recordingId}" is malformed or inconsistent; failing closed.`
    );
  }
  if (expectedLifecycleId && guard.lifecycleId !== expectedLifecycleId.trim()) {
    throw new RecordingLifecycleError(
      'LIFECYCLE_MISMATCH',
      `Deletion guard for recording "${recordingId}" belongs to lifecycle "${guard.lifecycleId}", not "${expectedLifecycleId.trim()}".`
    );
  }
  throw new RecordingLifecycleError(
    'RECORDING_FROZEN',
    `Recording "${recordingId}" (lifecycle "${guard.lifecycleId}") is frozen for deletion (status="${guard.status}").`
  );
}

export interface FreezeRecordingLifecycleParams {
  db: any;
  recordingId: string;
  expectedLifecycleId?: string;
  actorId: string;
  reason?: string;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeCommitLocksCollectionName?: string;
}

export interface FreezeRecordingLifecycleResult {
  frozen: boolean;
  alreadyFrozen: boolean;
  recordingId: string;
  lifecycleId: string;
  guard: RecordingPurgeGuardRecord;
}

/**
 * Atomically freezes a recording lifecycle for permanent deletion by creating/verifying
 * the durable deletion fence `recordingPurgeGuards/{recordingId}` and marking
 * `recordings/{recordingId}.purgeState = 'pending'` in the same Firestore transaction.
 *
 * Guarantees:
 * - All reads occur before writes.
 * - Fails closed if recording is missing, lacks a valid lifecycleId, or mismatches expectedLifecycleId.
 * - Fails closed if an existing guard is malformed or belongs to a different lifecycle.
 * - Idempotent for repeated freeze requests on the same lifecycle.
 * - Does not delete any data or initiate purge cleanup.
 */
export async function freezeRecordingLifecycleForDeletion(
  params: FreezeRecordingLifecycleParams
): Promise<FreezeRecordingLifecycleResult> {
  const { db, recordingId, expectedLifecycleId, actorId, reason } = params;

  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new RecordingLifecycleError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required to freeze a recording lifecycle.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new RecordingLifecycleError(
      'RECORDING_NOT_FOUND',
      'Valid non-empty recordingId is required to freeze a recording lifecycle.'
    );
  }

  const cleanActorId = typeof actorId === 'string' ? actorId.trim() : '';
  if (!cleanActorId) {
    throw new RecordingLifecycleError(
      'INVALID_FREEZE_ACTOR',
      'Valid non-empty actorId is required to freeze a recording lifecycle.'
    );
  }

  let cleanExpectedLifecycleId: string | undefined;
  if (expectedLifecycleId !== undefined) {
    cleanExpectedLifecycleId = assertValidLifecycleId(
      expectedLifecycleId,
      `freeze expectedLifecycleId for "${cleanRecordingId}"`
    );
  }

  const nowIso =
    params.now !== undefined
      ? new Date(params.now).toISOString()
      : new Date().toISOString();

  const recordingsColl = params.recordingsCollectionName || 'recordings';
  const guardsColl = params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;
  const legalHoldsColl = params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION;
  const commitLocksColl =
    params.purgeCommitLocksCollectionName || RECORDING_PURGE_COMMIT_LOCKS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);
  const holdRef = db.collection(legalHoldsColl).doc(cleanRecordingId);
  const commitLockRef = db.collection(commitLocksColl).doc(cleanRecordingId);

  return db.runTransaction(async (tx: any) => {
    if (!tx || typeof tx.get !== 'function' || typeof tx.set !== 'function') {
      throw new RecordingLifecycleError(
        'TRANSACTION_UNAVAILABLE',
        'Valid Firestore transaction handle with get() and set() is required.'
      );
    }

    // 1. All Firestore reads before writes
    const [recSnap, guardSnap, holdSnap, commitLockSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(holdRef),
      tx.get(commitLockRef),
    ]);

    if (!recSnap || !recSnap.exists) {
      if (guardSnap && guardSnap.exists) {
        const guardData =
          typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
        if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
          throw new RecordingLifecycleError(
            'MALFORMED_PURGE_GUARD',
            `Recording "${cleanRecordingId}" is missing and its deletion guard is malformed.`
          );
        }
        if (cleanExpectedLifecycleId && guardData.lifecycleId !== cleanExpectedLifecycleId) {
          throw new RecordingLifecycleError(
            'LIFECYCLE_MISMATCH',
            `Recording "${cleanRecordingId}" is missing and deletion guard belongs to lifecycle "${guardData.lifecycleId}", not "${cleanExpectedLifecycleId}".`
          );
        }
      }
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        `Cannot freeze missing recording "${cleanRecordingId}".`
      );
    }

    const recData =
      ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) || {}) as Partial<AudioToTextRecord>;

    if (recData.lifecycleId === undefined || recData.lifecycleId === null) {
      throw new RecordingLifecycleError(
        'MISSING_LIFECYCLE_ID',
        `Cannot freeze recording "${cleanRecordingId}": recording is missing authoritative lifecycleId.`
      );
    }

    const authoritativeLifecycleId = assertValidLifecycleId(
      recData.lifecycleId,
      `recording "${cleanRecordingId}"`
    );

    if (cleanExpectedLifecycleId && authoritativeLifecycleId !== cleanExpectedLifecycleId) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Recording "${cleanRecordingId}" has lifecycleId "${authoritativeLifecycleId}", expected "${cleanExpectedLifecycleId}".`
      );
    }

    const resolvedOwnerUserId =
      typeof recData.userId === 'string' && recData.userId.trim().length > 0
        ? recData.userId.trim()
        : undefined;
    const rawOrg =
      recData.organizationId !== undefined
        ? recData.organizationId
        : (recData as any).orgId;
    const resolvedOrgId: string | null =
      typeof rawOrg === 'string' && rawOrg.trim().length > 0 ? rawOrg.trim() : null;

    if (holdSnap && holdSnap.exists) {
      const existingHold =
        typeof holdSnap.data === 'function' ? holdSnap.data() : holdSnap.data;
      if (!isValidLegalHoldRecord(existingHold, cleanRecordingId)) {
        throw new RecordingLifecycleError(
          'MALFORMED_LEGAL_HOLD_AUTHORITY',
          `Authoritative legal-hold record for recording "${cleanRecordingId}" is malformed; failing closed.`
        );
      }
      if (existingHold.lifecycleId !== authoritativeLifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Authoritative legal-hold record for "${cleanRecordingId}" belongs to lifecycle "${existingHold.lifecycleId}", not "${authoritativeLifecycleId}".`
        );
      }
      if (
        (resolvedOwnerUserId && existingHold.ownerUserId !== resolvedOwnerUserId) ||
        (existingHold.organizationId ?? null) !== resolvedOrgId
      ) {
        throw new RecordingLifecycleError(
          'TENANT_MISMATCH',
          `Authoritative legal-hold identity for "${cleanRecordingId}" disagrees with recording identity.`
        );
      }
    }

    if (commitLockSnap && commitLockSnap.exists) {
      const existingLock =
        typeof commitLockSnap.data === 'function' ? commitLockSnap.data() : commitLockSnap.data;
      if (!isValidPurgeCommitLockRecord(existingLock, cleanRecordingId)) {
        throw new RecordingLifecycleError(
          'MALFORMED_PURGE_COMMIT_LOCK',
          `Purge commit lock for recording "${cleanRecordingId}" is malformed; failing closed.`
        );
      }
      if (existingLock.lifecycleId !== authoritativeLifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Purge commit lock for "${cleanRecordingId}" belongs to lifecycle "${existingLock.lifecycleId}", not "${authoritativeLifecycleId}".`
        );
      }
    }

    const seedLegalHoldIfMissing = () => {
      if (holdSnap && holdSnap.exists) return;
      if (!resolvedOwnerUserId) return;
      const hasHold = recData.legalHold === true;
      const seededHold: RecordingLegalHoldRecord = hasHold
        ? {
            recordingId: cleanRecordingId,
            lifecycleId: authoritativeLifecycleId,
            organizationId: resolvedOrgId,
            ownerUserId: resolvedOwnerUserId,
            held: true,
            reason:
              typeof recData.legalHoldReason === 'string' && recData.legalHoldReason.trim().length > 0
                ? recData.legalHoldReason.trim()
                : 'Active legal hold on recording.',
            setBy:
              typeof recData.legalHoldSetBy === 'string' && recData.legalHoldSetBy.trim().length > 0
                ? recData.legalHoldSetBy.trim()
                : cleanActorId,
            setAt: isValidIsoTimestamp(recData.legalHoldSetAt) ? recData.legalHoldSetAt : nowIso,
            releasedBy: null,
            releasedAt: null,
            releaseReason: null,
            generation: 1,
            updatedAt: nowIso,
          }
        : {
            recordingId: cleanRecordingId,
            lifecycleId: authoritativeLifecycleId,
            organizationId: resolvedOrgId,
            ownerUserId: resolvedOwnerUserId,
            held: false,
            reason: null,
            setBy: null,
            setAt: null,
            releasedBy: 'system_freeze',
            releasedAt: nowIso,
            releaseReason: 'No legal hold active at lifecycle freeze.',
            generation: 1,
            updatedAt: nowIso,
          };
      tx.set(holdRef, seededHold);
    };

    if (guardSnap && guardSnap.exists) {
      const existingGuardRaw =
        typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
      if (!isValidPurgeGuardRecord(existingGuardRaw, cleanRecordingId)) {
        throw new RecordingLifecycleError(
          'MALFORMED_PURGE_GUARD',
          `Existing deletion guard for recording "${cleanRecordingId}" is malformed; failing closed.`
        );
      }
      if (existingGuardRaw.lifecycleId !== authoritativeLifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Cannot freeze recording "${cleanRecordingId}" lifecycle "${authoritativeLifecycleId}": deletion guard is already bound to lifecycle "${existingGuardRaw.lifecycleId}".`
        );
      }
      if (
        existingGuardRaw.ownerUserId !== undefined &&
        resolvedOwnerUserId &&
        existingGuardRaw.ownerUserId !== resolvedOwnerUserId
      ) {
        throw new RecordingLifecycleError(
          'TENANT_MISMATCH',
          `Existing deletion guard ownerUserId "${existingGuardRaw.ownerUserId}" disagrees with recording userId "${resolvedOwnerUserId}".`
        );
      }
      if (
        existingGuardRaw.organizationId !== undefined &&
        (existingGuardRaw.organizationId ?? null) !== resolvedOrgId
      ) {
        throw new RecordingLifecycleError(
          'TENANT_MISMATCH',
          `Existing deletion guard organizationId "${existingGuardRaw.organizationId ?? 'null'}" disagrees with recording organizationId "${resolvedOrgId ?? 'null'}".`
        );
      }

      let returnedGuard = existingGuardRaw;
      const guardPatch: Record<string, any> = {};
      if (existingGuardRaw.ownerUserId === undefined && resolvedOwnerUserId) {
        guardPatch.ownerUserId = resolvedOwnerUserId;
      }
      if (existingGuardRaw.organizationId === undefined) {
        guardPatch.organizationId = resolvedOrgId;
      }
      if (Object.keys(guardPatch).length > 0) {
        guardPatch.updatedAt = nowIso;
        returnedGuard = { ...existingGuardRaw, ...guardPatch };
        if (typeof tx.update === 'function') {
          tx.update(guardRef, guardPatch);
        } else {
          tx.set(guardRef, guardPatch, { merge: true });
        }
      }

      seedLegalHoldIfMissing();

      // Idempotent freeze for same lifecycle; ensure recording purgeState is marked if unset/none
      if (!isRecordingPurgeFrozenState(recData.purgeState)) {
        const recPatch = { purgeState: 'pending' as const, updatedAt: nowIso };
        if (typeof tx.update === 'function') {
          tx.update(recRef, recPatch);
        } else {
          tx.set(recRef, recPatch, { merge: true });
        }
      }

      return {
        frozen: true,
        alreadyFrozen: true,
        recordingId: cleanRecordingId,
        lifecycleId: authoritativeLifecycleId,
        guard: returnedGuard,
      };
    }

    // 2. Atomic writes: create guard, seed legal-hold authority if missing, and mark recording purgeState = 'pending'
    const cleanReason = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : undefined;
    const newGuard: RecordingPurgeGuardRecord = {
      recordingId: cleanRecordingId,
      lifecycleId: authoritativeLifecycleId,
      ...(resolvedOwnerUserId ? { ownerUserId: resolvedOwnerUserId } : {}),
      organizationId: resolvedOrgId,
      status: 'frozen',
      frozenAt: nowIso,
      frozenBy: cleanActorId,
      generation: 1,
      ...(cleanReason ? { reason: cleanReason } : {}),
      updatedAt: nowIso,
    };

    tx.set(guardRef, newGuard);
    seedLegalHoldIfMissing();

    const recPatch = {
      purgeState: (isRecordingPurgeFrozenState(recData.purgeState)
        ? recData.purgeState
        : 'pending') as PurgeState,
      updatedAt: nowIso,
    };
    if (typeof tx.update === 'function') {
      tx.update(recRef, recPatch);
    } else {
      tx.set(recRef, recPatch, { merge: true });
    }

    return {
      frozen: true,
      alreadyFrozen: false,
      recordingId: cleanRecordingId,
      lifecycleId: authoritativeLifecycleId,
      guard: newGuard,
    };
  });
}

export interface AssertLifecycleWritableOptions {
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
}

export interface AssertLifecycleWritableResult {
  recording: AudioToTextRecord;
  lifecycleId: string;
}

/**
 * Transaction-bound guard check for writers mutating an existing recording or publishing
 * recording-associated child documents for a specific lifecycle.
 *
 * Must be called inside the same Firestore transaction as the associated write, before any writes.
 * Fails closed if:
 * - Transaction or DB handle is unavailable.
 * - Recording is missing.
 * - Expected lifecycleId is missing or malformed.
 * - Recording lifecycleId is missing, malformed, or does not match expectedLifecycleId.
 * - Recording purgeState is frozen ('pending' | 'in_progress' | 'purged').
 * - Durable deletion guard exists (frozen/purging/purged), references another lifecycle, or is malformed.
 */
export async function assertRecordingLifecycleWritable(
  tx: any,
  db: any,
  recordingId: string,
  expectedLifecycleId: unknown,
  options?: AssertLifecycleWritableOptions
): Promise<AssertLifecycleWritableResult> {
  if (!tx || typeof tx.get !== 'function' || !db || typeof db.collection !== 'function') {
    throw new RecordingLifecycleError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore transaction with get() and database handle with collection() are required to verify recording writability.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new RecordingLifecycleError(
      'RECORDING_NOT_FOUND',
      'Valid recordingId is required to verify recording writability.'
    );
  }

  if (expectedLifecycleId === undefined || expectedLifecycleId === null || expectedLifecycleId === '') {
    throw new RecordingLifecycleError(
      'MISSING_LIFECYCLE_ID',
      `Expected recordingLifecycleId is missing for recording "${cleanRecordingId}"; failing closed.`
    );
  }
  const cleanExpectedLifecycleId = assertValidLifecycleId(
    expectedLifecycleId,
    `expectedLifecycleId for "${cleanRecordingId}"`
  );

  const recordingsColl = options?.recordingsCollectionName || 'recordings';
  const guardsColl = options?.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);

  const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);

  if (guardSnap && guardSnap.exists) {
    const guardData =
      typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
    assertPurgeGuardAllowsWrite(guardData, cleanRecordingId, cleanExpectedLifecycleId);
  }

  if (!recSnap || !recSnap.exists) {
    throw new RecordingLifecycleError(
      'RECORDING_NOT_FOUND',
      `Recording "${cleanRecordingId}" does not exist.`
    );
  }

  const recData =
    ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) || {}) as AudioToTextRecord;

  if (recData.lifecycleId === undefined || recData.lifecycleId === null) {
    throw new RecordingLifecycleError(
      'MISSING_LIFECYCLE_ID',
      `Recording "${cleanRecordingId}" is missing authoritative lifecycleId.`
    );
  }

  const authoritativeLifecycleId = assertValidLifecycleId(
    recData.lifecycleId,
    `recording "${cleanRecordingId}"`
  );

  if (authoritativeLifecycleId !== cleanExpectedLifecycleId) {
    throw new RecordingLifecycleError(
      'LIFECYCLE_MISMATCH',
      `Recording "${cleanRecordingId}" lifecycleId "${authoritativeLifecycleId}" does not match expected "${cleanExpectedLifecycleId}".`
    );
  }

  if (isRecordingPurgeFrozenState(recData.purgeState)) {
    throw new RecordingLifecycleError(
      'RECORDING_FROZEN',
      `Recording "${cleanRecordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
    );
  }

  return {
    recording: { ...recData, id: recData.id || cleanRecordingId },
    lifecycleId: authoritativeLifecycleId,
  };
}

/**
 * Transaction-bound guard check for creation or update paths (where the recording may or may not
 * exist yet). Blocks any creation/reuse of a recordingId that has a committed deletion guard.
 */
export async function assertRecordingIdCreatableOrWritable(
  tx: any,
  db: any,
  recordingId: string,
  incomingLifecycleId?: unknown,
  options?: AssertLifecycleWritableOptions & { allowCreate?: boolean }
): Promise<{
  recording: AudioToTextRecord | null;
  guard: null;
}> {
  if (!tx || typeof tx.get !== 'function' || !db || typeof db.collection !== 'function') {
    throw new RecordingLifecycleError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore transaction with get() and database handle with collection() are required.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new RecordingLifecycleError(
      'RECORDING_NOT_FOUND',
      'Valid recordingId is required.'
    );
  }

  const recordingsColl = options?.recordingsCollectionName || 'recordings';
  const guardsColl = options?.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION;

  const recRef = db.collection(recordingsColl).doc(cleanRecordingId);
  const guardRef = db.collection(guardsColl).doc(cleanRecordingId);

  const [recSnap, guardSnap] = await Promise.all([tx.get(recRef), tx.get(guardRef)]);

  if (guardSnap && guardSnap.exists) {
    const guardData =
      typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
    if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
      throw new RecordingLifecycleError(
        'MALFORMED_PURGE_GUARD',
        `Deletion guard for recording "${cleanRecordingId}" is malformed; failing closed.`
      );
    }
    if (!recSnap || !recSnap.exists) {
      throw new RecordingLifecycleError(
        'RECORDING_ID_REUSE_BLOCKED',
        `Cannot create or reuse recordingId "${cleanRecordingId}": permanent deletion guard exists for lifecycle "${guardData.lifecycleId}".`
      );
    }
    throw new RecordingLifecycleError(
      'RECORDING_FROZEN',
      `Recording "${cleanRecordingId}" (lifecycle "${guardData.lifecycleId}") is frozen for deletion (status="${guardData.status}").`
    );
  }

  if (!recSnap || !recSnap.exists) {
    if (!options?.allowCreate) {
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        `Recording "${cleanRecordingId}" does not exist.`
      );
    }
    if (incomingLifecycleId !== undefined && incomingLifecycleId !== null) {
      assertValidLifecycleId(incomingLifecycleId, `new recording "${cleanRecordingId}"`);
    }
    return { recording: null, guard: null };
  }

  const recData =
    ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) || {}) as AudioToTextRecord;

  if (isRecordingPurgeFrozenState(recData.purgeState)) {
    throw new RecordingLifecycleError(
      'RECORDING_FROZEN',
      `Recording "${cleanRecordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
    );
  }

  if (incomingLifecycleId !== undefined && incomingLifecycleId !== null) {
    const cleanIncoming = assertValidLifecycleId(
      incomingLifecycleId,
      `incoming update for "${cleanRecordingId}"`
    );
    if (recData.lifecycleId === undefined || recData.lifecycleId === null) {
      throw new RecordingLifecycleError(
        'MISSING_LIFECYCLE_ID',
        `Existing recording "${cleanRecordingId}" lacks lifecycleId; cannot validate incoming lifecycleId.`
      );
    }
    const authoritative = assertValidLifecycleId(
      recData.lifecycleId,
      `recording "${cleanRecordingId}"`
    );
    if (cleanIncoming !== authoritative) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Recording "${cleanRecordingId}" lifecycleId "${authoritative}" does not match incoming "${cleanIncoming}".`
      );
    }
  }

  return {
    recording: { ...recData, id: recData.id || cleanRecordingId },
    guard: null,
  };
}

export interface DetachRecordingFromDeletedProjectParams {
  db: any;
  recordingId: string;
  deletedProjectId: string;
  expectedLifecycleId?: string;
  now?: Date | string | number;
  deleteProjectIdSentinel?: unknown;
  serverTimestampSentinel?: unknown;
  onAfterReadsBeforeWrite?: (attempt: number, guardExists: boolean) => Promise<void>;
}

export interface DetachRecordingFromDeletedProjectResult {
  detached: boolean;
  recordingId: string;
  lifecycleId: string;
  remainingProjectIds: string[];
  promotedProjectId: string | null;
  transcriptionUpdated: boolean;
}

/**
 * Transactionally detaches a recording (and its mirrored `transcriptions/{recordingId}` doc,
 * if present) from a deleted project after verifying `recordings/{recordingId}` and
 * `recordingPurgeGuards/{recordingId}` in the same Firestore transaction.
 */
export async function detachRecordingFromDeletedProjectTransactionally(
  params: DetachRecordingFromDeletedProjectParams
): Promise<DetachRecordingFromDeletedProjectResult> {
  const {
    db,
    recordingId,
    deletedProjectId,
    expectedLifecycleId,
    deleteProjectIdSentinel,
    serverTimestampSentinel,
    onAfterReadsBeforeWrite,
  } = params;

  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new RecordingLifecycleError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required to detach recording.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  const cleanDeletedProjectId = typeof deletedProjectId === 'string' ? deletedProjectId.trim() : '';
  if (!cleanRecordingId) {
    throw new RecordingLifecycleError('RECORDING_NOT_FOUND', 'Valid recordingId is required.');
  }

  const nowIso =
    params.now !== undefined ? new Date(params.now).toISOString() : new Date().toISOString();
  const updatedAtValue = serverTimestampSentinel ?? nowIso;

  const recRef = db.collection('recordings').doc(cleanRecordingId);
  const guardRef = db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId);
  const trnRef = db.collection('transcriptions').doc(cleanRecordingId);

  let attempt = 0;

  return db.runTransaction(async (tx: any) => {
    attempt++;
    const [recSnap, guardSnap, trnSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(trnRef),
    ]);

    const guardData = guardSnap?.exists
      ? typeof guardSnap.data === 'function'
        ? guardSnap.data()
        : guardSnap.data
      : null;
    const recData = recSnap?.exists
      ? typeof recSnap.data === 'function'
        ? recSnap.data()
        : recSnap.data
      : null;

    if (onAfterReadsBeforeWrite) {
      await onAfterReadsBeforeWrite(attempt, Boolean(guardData));
    }

    assertPurgeGuardAllowsWrite(
      guardData,
      cleanRecordingId,
      expectedLifecycleId ?? recData?.lifecycleId
    );

    if (!recSnap?.exists || !recData) {
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        `Recording "${cleanRecordingId}" does not exist.`
      );
    }

    if (recData.lifecycleId === undefined || recData.lifecycleId === null || recData.lifecycleId === '') {
      throw new RecordingLifecycleError(
        'MISSING_LIFECYCLE_ID',
        `Recording "${cleanRecordingId}" is missing authoritative lifecycleId; refusing project detach.`
      );
    }

    const authoritativeLifecycleId = assertValidLifecycleId(
      recData.lifecycleId,
      `recording "${cleanRecordingId}"`
    );

    if (expectedLifecycleId !== undefined) {
      const cleanExpected = assertValidLifecycleId(
        expectedLifecycleId,
        `expectedLifecycleId for "${cleanRecordingId}"`
      );
      if (cleanExpected !== authoritativeLifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Recording "${cleanRecordingId}" lifecycleId "${authoritativeLifecycleId}" does not match expected "${cleanExpected}".`
        );
      }
    }

    if (isRecordingPurgeFrozenState(recData.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Recording "${cleanRecordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
      );
    }

    const currentProjectIds: string[] = [];
    if (typeof recData.projectId === 'string' && recData.projectId.trim()) {
      currentProjectIds.push(recData.projectId.trim());
    }
    if (Array.isArray(recData.projectIds)) {
      for (const pid of recData.projectIds) {
        if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
          currentProjectIds.push(pid.trim());
        }
      }
    }

    const remainingProjectIds = currentProjectIds.filter((pid) => pid !== cleanDeletedProjectId);
    let promotedProjectId: string | null = null;
    let updatePayload: Record<string, any>;

    if (remainingProjectIds.length > 0) {
      updatePayload = {
        projectIds: remainingProjectIds,
        updatedAt: updatedAtValue,
      };
      if (recData.projectId === cleanDeletedProjectId || !recData.projectId) {
        promotedProjectId = remainingProjectIds[0];
        updatePayload.projectId = promotedProjectId;
        const nextProjRef = db.collection('projects').doc(promotedProjectId);
        const nextProjSnap = await tx.get(nextProjRef);
        if (nextProjSnap?.exists) {
          const projData =
            typeof nextProjSnap.data === 'function' ? nextProjSnap.data() : nextProjSnap.data;
          updatePayload.group = projData?.name || 'General';
        }
      }
    } else {
      updatePayload = {
        projectIds: [],
        projectId: deleteProjectIdSentinel !== undefined ? deleteProjectIdSentinel : null,
        group: 'General',
        updatedAt: updatedAtValue,
      };
    }

    if (typeof tx.update === 'function') {
      tx.update(recRef, updatePayload);
    } else {
      tx.set(recRef, updatePayload, { merge: true });
    }

    const transcriptionUpdated = Boolean(trnSnap?.exists);
    if (transcriptionUpdated) {
      if (typeof tx.update === 'function') {
        tx.update(trnRef, updatePayload);
      } else {
        tx.set(trnRef, updatePayload, { merge: true });
      }
    }

    return {
      detached: true,
      recordingId: cleanRecordingId,
      lifecycleId: authoritativeLifecycleId,
      remainingProjectIds,
      promotedProjectId,
      transcriptionUpdated,
    };
  });
}
