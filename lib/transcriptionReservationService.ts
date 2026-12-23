/**
 * lib/transcriptionReservationService.ts
 *
 * EchoNote Step 4K-S: Fenced, Account-Scoped Distributed Transcription Reservation Store
 *
 * Remediations (Step 4K-S):
 * 1. Unique Cryptographic Fencing Tokens: Every acquired lease receives a unique `operationId`.
 *    Finalization and release operations verify `operationId` equality inside atomic transactions
 *    to prevent stale/expired operations from corrupting reclaimed reservations.
 * 2. In-Flight Concurrency Protection for `allowDuplicate`: When `allowDuplicate: true` is passed,
 *    competing in-flight requests for the same account/hash are still strictly blocked.
 * 3. Decoupling Inference from Saved-Record Persistence: In-flight reservations protect active
 *    Gemini processing. Upon completion, in-flight leases are lifted so unsaved files (e.g. dropped
 *    connections, canceled module selection) are not blocked from subsequent user retries.
 * 4. Account Isolation: Reservation keys are derived server-side as `{userId}_{contentHash}`.
 */

import crypto from 'crypto';
import admin from 'firebase-admin';
import { getAdminFirestore } from './firebaseAdmin.ts';
import {
  assertPurgeGuardAllowsWrite,
  assertRecordingLifecycleWritable,
  isRecordingPurgeFrozenState,
  RecordingLifecycleError,
} from './recordingLifecycleService.ts';

export type ReservationStatus = 'in_flight' | 'completed' | 'failed';
export type ReservationExecutionPhase = 'pre_provider' | 'provider_invoked';

export type MarkProviderInvokedCode =
  | 'NOT_FOUND'
  | 'STALE_TOKEN'
  | 'STALE_GENERATION'
  | 'NOT_IN_FLIGHT'
  | 'LEGACY_PHASE_AMBIGUOUS'
  | 'ALREADY_INVOKED';

export class ReservationBarrierError extends Error {
  readonly code: MarkProviderInvokedCode;
  readonly definitiveNonExecution = true;

  constructor(code: MarkProviderInvokedCode, message: string) {
    super(message);
    this.name = 'ReservationBarrierError';
    this.code = code;
    Object.setPrototypeOf(this, ReservationBarrierError.prototype);
  }
}

export interface MarkProviderInvokedOptions {
  recordingContext?: ReservationRecordingContext;
}

export interface MarkProviderInvokedResult {
  invoked: true;
  providerInvokedAt: number;
  recoveryGeneration: number;
}

export interface TranscriptionReservationRecord {
  reservationId: string;
  operationId: string;
  userId: string;
  contentHash: string;
  status: ReservationStatus;
  executionPhase?: ReservationExecutionPhase;
  providerInvokedAt?: number | null;
  recoveryGeneration?: number;
  createdAt: number;
  leaseExpiresAt: number;
  completedAt?: number;
  failedAt?: number;
  errorMessage?: string;
  metadata?: any;
}

export interface ReservationRecordingContext {
  recordingId: string;
  expectedLifecycleId?: string | null;
  db?: any;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
}

export interface AcquireReservationOptions {
  allowDuplicate?: boolean;
  leaseDurationMs?: number;
  recordingContext?: ReservationRecordingContext;
}

export interface FinalizeReservationOptions {
  recordingContext?: ReservationRecordingContext;
}

export interface AcquireReservationResult {
  acquired: boolean;
  status: 'acquired' | 'in_progress';
  reservationId?: string;
  operationId?: string;
  recoveryGeneration?: number;
  error?: string;
}

export interface RenewReservationOptions {
  extensionMs?: number;
  recordingContext?: ReservationRecordingContext;
}

export type RenewReservationCode =
  | 'RENEWED'
  | 'NOT_FOUND'
  | 'NOT_IN_FLIGHT'
  | 'STALE_TOKEN'
  | 'MAX_LIFETIME_EXCEEDED'
  | 'RECORDING_FROZEN';

export interface RenewReservationResult {
  renewed: boolean;
  code: RenewReservationCode;
  leaseExpiresAt?: number;
  error?: string;
}

export interface TranscriptionReservationStore {
  acquireReservation(
    userId: string,
    contentHash: string,
    options?: AcquireReservationOptions
  ): Promise<AcquireReservationResult>;

  finalize(
    reservationId: string,
    operationId: string,
    metadata?: any,
    options?: FinalizeReservationOptions
  ): Promise<boolean>;

  release(
    reservationId: string,
    operationId: string,
    errorReason?: string
  ): Promise<boolean>;

  renew(
    reservationId: string,
    operationId: string,
    options?: RenewReservationOptions
  ): Promise<RenewReservationResult>;

  markProviderInvoked(
    reservationId: string,
    operationId: string,
    expectedRecoveryGeneration: number,
    options?: MarkProviderInvokedOptions
  ): Promise<MarkProviderInvokedResult>;
}

export const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000; // 5 minutes initial lease
export const DEFAULT_LEASE_EXTENSION_MS = 2 * 60 * 1000; // 2 minutes per extension
export const MAX_RESERVATION_LIFETIME_MS = 30 * 60 * 1000; // 30 minutes bounded maximum lifetime

export function deriveReservationKey(userId: string, contentHash: string): string {
  const cleanUid = (userId || '').trim();
  const cleanHash = (contentHash || '').trim().toLowerCase();
  return `${cleanUid}_${cleanHash}`;
}

/**
 * Evaluates whether an existing reservation record may be released to `failed`.
 * Enforces operationId fencing, in_flight status, valid phase/generation metadata,
 * and the pre_provider barrier (provider_invoked and ambiguous legacy states fail closed).
 */
function canReleaseInFlightReservation(
  record: TranscriptionReservationRecord,
  operationId: string,
  storeLabel: string,
  reservationId: string
): boolean {
  // Fencing token check: Stale operations cannot release reclaimed leases
  if (record.operationId !== operationId) {
    console.warn(`[${storeLabel}] Stale release ignored. Current operationId: ${record.operationId}, Caller: ${operationId}`);
    return false;
  }

  // Terminal-state guard: Only in_flight reservations can transition to failed
  if (record.status !== 'in_flight') {
    return false;
  }

  // Phase & generation validation: ambiguous or legacy state must fail closed
  if (
    (record.executionPhase !== 'pre_provider' && record.executionPhase !== 'provider_invoked') ||
    typeof record.recoveryGeneration !== 'number' ||
    !Number.isFinite(record.recoveryGeneration) ||
    !Number.isInteger(record.recoveryGeneration) ||
    record.recoveryGeneration < 1
  ) {
    console.warn(
      `[${storeLabel}] Ambiguous or legacy reservation state on release; failing closed. reservationId=${reservationId}`
    );
    return false;
  }

  // Provider-invocation barrier: once provider has been invoked, local catch/timeout must not release
  if (record.executionPhase !== 'pre_provider') {
    console.warn(
      `[${storeLabel}] Blocked release after provider invocation (executionPhase=${record.executionPhase}). reservationId=${reservationId}`
    );
    return false;
  }

  return true;
}

/**
 * In-Memory reservation store implementation for testing, isolated environments,
 * and offline local development.
 */
export class MemoryTranscriptionReservationStore implements TranscriptionReservationStore {
  private records: Map<string, TranscriptionReservationRecord> = new Map();

  async acquireReservation(
    userId: string,
    contentHash: string,
    options: AcquireReservationOptions = {}
  ): Promise<AcquireReservationResult> {
    const key = deriveReservationKey(userId, contentHash);
    const now = Date.now();
    const leaseDuration = options.leaseDurationMs || DEFAULT_LEASE_DURATION_MS;
    const existing = this.records.get(key);

    if (existing) {
      // 1. In-flight check: Any existing in_flight reservation blocks acquisition
      // regardless of leaseExpiresAt, MAX_RESERVATION_LIFETIME_MS, or allowDuplicate.
      if (existing.status === 'in_flight') {
        return {
          acquired: false,
          status: 'in_progress',
          reservationId: key,
          operationId: existing.operationId,
          ...(typeof existing.recoveryGeneration === 'number'
            ? { recoveryGeneration: existing.recoveryGeneration }
            : {}),
          error: 'Transcription for this audio is currently in progress.'
        };
      }
    }

    const prevGeneration =
      existing &&
      typeof existing.recoveryGeneration === 'number' &&
      Number.isFinite(existing.recoveryGeneration) &&
      existing.recoveryGeneration >= 0
        ? existing.recoveryGeneration
        : 0;
    const recoveryGeneration = prevGeneration + 1;

    // 2. Claim new reservation with cryptographically unique operation fencing token
    const operationId = crypto.randomUUID();
    const newRecord: TranscriptionReservationRecord = {
      reservationId: key,
      operationId,
      userId,
      contentHash,
      status: 'in_flight',
      executionPhase: 'pre_provider',
      providerInvokedAt: null,
      recoveryGeneration,
      createdAt: now,
      leaseExpiresAt: now + leaseDuration
    };
    this.records.set(key, newRecord);

    return {
      acquired: true,
      status: 'acquired',
      reservationId: key,
      operationId,
      recoveryGeneration
    };
  }

  async finalize(
    reservationId: string,
    operationId: string,
    metadata?: any,
    _options?: FinalizeReservationOptions
  ): Promise<boolean> {
    const now = Date.now();
    const existing = this.records.get(reservationId);
    if (!existing) return false;

    // Fencing token check: Stale operations cannot finalize reclaimed leases
    if (existing.operationId !== operationId) {
      console.warn(`[ReservationStore] Stale finalize ignored. Current operationId: ${existing.operationId}, Caller: ${operationId}`);
      return false;
    }

    // Terminal-state guard: Only in_flight reservations can transition to completed
    if (existing.status !== 'in_flight') {
      return false;
    }

    existing.status = 'completed';
    existing.completedAt = now;
    // Decouple inference completion from persistence: in-flight lease expires immediately
    existing.leaseExpiresAt = now;
    existing.metadata = metadata;
    return true;
  }

  async release(reservationId: string, operationId: string, errorReason?: string): Promise<boolean> {
    const existing = this.records.get(reservationId);
    if (!existing) return false;

    if (!canReleaseInFlightReservation(existing, operationId, 'ReservationStore', reservationId)) {
      return false;
    }

    existing.status = 'failed';
    existing.failedAt = Date.now();
    existing.errorMessage = errorReason;
    existing.leaseExpiresAt = 0; // Immediately released
    return true;
  }

  async renew(
    reservationId: string,
    operationId: string,
    options: RenewReservationOptions = {}
  ): Promise<RenewReservationResult> {
    const existing = this.records.get(reservationId);
    if (!existing) {
      return {
        renewed: false,
        code: 'NOT_FOUND',
        error: 'Reservation record not found.'
      };
    }

    // Fencing token check: Stale operations cannot renew reclaimed leases
    if (existing.operationId !== operationId) {
      console.warn(`[ReservationStore] Stale renew ignored. Current operationId: ${existing.operationId}, Caller: ${operationId}`);
      return {
        renewed: false,
        code: 'STALE_TOKEN',
        error: 'Operation token does not match active reservation lease.'
      };
    }

    // Status check: Only in_flight reservations can be renewed
    if (existing.status !== 'in_flight') {
      return {
        renewed: false,
        code: 'NOT_IN_FLIGHT',
        error: `Cannot renew reservation with status '${existing.status}'.`
      };
    }

    // Bounded lifetime policy check
    const now = Date.now();
    const createdAt = typeof existing.createdAt === 'number' ? existing.createdAt : now;
    const absoluteMaxExpiry = createdAt + MAX_RESERVATION_LIFETIME_MS;

    if (now >= absoluteMaxExpiry) {
      return {
        renewed: false,
        code: 'MAX_LIFETIME_EXCEEDED',
        error: 'Reservation has reached its maximum allowable lifetime limit.'
      };
    }

    const extension = (typeof options.extensionMs === 'number' && options.extensionMs > 0)
      ? options.extensionMs
      : DEFAULT_LEASE_EXTENSION_MS;

    const proposedExpiry = now + extension;
    const newExpiresAt = Math.min(proposedExpiry, absoluteMaxExpiry);

    existing.leaseExpiresAt = newExpiresAt;

    return {
      renewed: true,
      code: 'RENEWED',
      leaseExpiresAt: newExpiresAt
    };
  }

  async markProviderInvoked(
    reservationId: string,
    operationId: string,
    expectedRecoveryGeneration: number,
    _options: MarkProviderInvokedOptions = {}
  ): Promise<MarkProviderInvokedResult> {
    const existing = this.records.get(reservationId);
    if (!existing) {
      throw new ReservationBarrierError('NOT_FOUND', 'Reservation record not found.');
    }
    if (existing.status !== 'in_flight') {
      throw new ReservationBarrierError(
        'NOT_IN_FLIGHT',
        `Cannot mark provider invoked on reservation with status '${existing.status}'.`
      );
    }
    if (existing.operationId !== operationId) {
      throw new ReservationBarrierError(
        'STALE_TOKEN',
        'Operation token does not match active reservation lease.'
      );
    }
    if (
      (existing.executionPhase !== 'pre_provider' && existing.executionPhase !== 'provider_invoked') ||
      typeof existing.recoveryGeneration !== 'number' ||
      !Number.isFinite(existing.recoveryGeneration)
    ) {
      throw new ReservationBarrierError(
        'LEGACY_PHASE_AMBIGUOUS',
        'Reservation is missing executionPhase or recoveryGeneration; failing closed.'
      );
    }
    if (existing.recoveryGeneration !== expectedRecoveryGeneration) {
      throw new ReservationBarrierError(
        'STALE_GENERATION',
        `Expected recoveryGeneration ${expectedRecoveryGeneration}, observed ${existing.recoveryGeneration}.`
      );
    }
    if (existing.executionPhase === 'provider_invoked') {
      throw new ReservationBarrierError(
        'ALREADY_INVOKED',
        'Provider invocation barrier has already been crossed for this operation.'
      );
    }
    const now = Date.now();
    existing.executionPhase = 'provider_invoked';
    existing.providerInvokedAt = now;
    return {
      invoked: true,
      providerInvokedAt: now,
      recoveryGeneration: existing.recoveryGeneration,
    };
  }

  getRecord(reservationId: string): TranscriptionReservationRecord | undefined {
    return this.records.get(reservationId);
  }

  clear(): void {
    this.records.clear();
  }
}

/**
 * Production & Staging Firestore-backed distributed reservation store.
 * Uses atomic Firestore transactions across multi-instance Cloud Run containers.
 * Collection: transcription_reservations
 */
export class FirestoreTranscriptionReservationStore implements TranscriptionReservationStore {
  private async assertRecordingContextWritableInTx(
    txn: any,
    recordingContext?: ReservationRecordingContext
  ): Promise<void> {
    if (!recordingContext) return;
    const cleanRecordingId =
      typeof recordingContext.recordingId === 'string' ? recordingContext.recordingId.trim() : '';
    if (!cleanRecordingId) {
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        'Valid recordingId is required in reservation recordingContext.'
      );
    }
    const targetDb = recordingContext.db || getAdminFirestore();
    const recordingsColl = recordingContext.recordingsCollectionName || 'recordings';
    const guardsColl = recordingContext.purgeGuardsCollectionName || 'recordingPurgeGuards';

    if (recordingContext.expectedLifecycleId) {
      await assertRecordingLifecycleWritable(
        txn,
        targetDb,
        cleanRecordingId,
        recordingContext.expectedLifecycleId,
        {
          recordingsCollectionName: recordingsColl,
          purgeGuardsCollectionName: guardsColl,
        }
      );
      return;
    }

    const recRef = targetDb.collection(recordingsColl).doc(cleanRecordingId);
    const guardRef = targetDb.collection(guardsColl).doc(cleanRecordingId);
    const [recSnap, guardSnap] = await Promise.all([txn.get(recRef), txn.get(guardRef)]);
    const guardData =
      guardSnap && guardSnap.exists
        ? (typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data)
        : null;
    const recData =
      recSnap && recSnap.exists
        ? (typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data)
        : null;

    assertPurgeGuardAllowsWrite(guardData, cleanRecordingId, recData?.lifecycleId);
    if (!recSnap || !recSnap.exists) {
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        `Recording "${cleanRecordingId}" does not exist.`
      );
    }
    if (isRecordingPurgeFrozenState(recData?.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Recording "${cleanRecordingId}" is frozen for deletion (purgeState="${recData.purgeState}").`
      );
    }
  }

  private getCollection(dbOverride?: any): admin.firestore.CollectionReference {
    const firestore = dbOverride || getAdminFirestore();
    return firestore.collection('transcription_reservations');
  }

  async acquireReservation(
    userId: string,
    contentHash: string,
    options: AcquireReservationOptions = {}
  ): Promise<AcquireReservationResult> {
    const key = deriveReservationKey(userId, contentHash);
    const firestore = options.recordingContext?.db || getAdminFirestore();
    const collection = this.getCollection(firestore);
    const docRef = collection.doc(key);
    const leaseDuration = options.leaseDurationMs || DEFAULT_LEASE_DURATION_MS;

    return await firestore.runTransaction(async (txn: any) => {
      const snap = await txn.get(docRef);
      await this.assertRecordingContextWritableInTx(txn, options.recordingContext);
      const now = Date.now();

      let prevGeneration = 0;
      if (snap.exists) {
        const data = snap.data() as TranscriptionReservationRecord;

        // In-flight concurrency lock: Any existing in_flight reservation blocks acquisition
        // regardless of leaseExpiresAt, MAX_RESERVATION_LIFETIME_MS, or allowDuplicate.
        if (data.status === 'in_flight') {
          return {
            acquired: false,
            status: 'in_progress',
            reservationId: key,
            operationId: data.operationId,
            ...(typeof data.recoveryGeneration === 'number'
              ? { recoveryGeneration: data.recoveryGeneration }
              : {}),
            error: 'Transcription for this audio is currently in progress.'
          };
        }
        if (
          typeof data.recoveryGeneration === 'number' &&
          Number.isFinite(data.recoveryGeneration) &&
          data.recoveryGeneration >= 0
        ) {
          prevGeneration = data.recoveryGeneration;
        }
      }

      const recoveryGeneration = prevGeneration + 1;

      // Claim new reservation with cryptographically unique operation fencing token
      const operationId = crypto.randomUUID();
      const newRecord: TranscriptionReservationRecord = {
        reservationId: key,
        operationId,
        userId,
        contentHash,
        status: 'in_flight',
        executionPhase: 'pre_provider',
        providerInvokedAt: null,
        recoveryGeneration,
        createdAt: now,
        leaseExpiresAt: now + leaseDuration
      };

      txn.set(docRef, newRecord);

      return {
        acquired: true,
        status: 'acquired',
        reservationId: key,
        operationId,
        recoveryGeneration
      };
    });
  }

  async finalize(
    reservationId: string,
    operationId: string,
    metadata?: any,
    options: FinalizeReservationOptions = {}
  ): Promise<boolean> {
    const firestore = options.recordingContext?.db || getAdminFirestore();
    const docRef = this.getCollection(firestore).doc(reservationId);

    return await firestore.runTransaction(async (txn: any) => {
      const snap = await txn.get(docRef);
      if (!snap.exists) return false;

      const data = snap.data() as TranscriptionReservationRecord;
      // Fencing token check: Stale operations cannot finalize reclaimed leases
      if (data.operationId !== operationId) {
        console.warn(`[FirestoreReservationStore] Stale finalize ignored. Stored opId: ${data.operationId}, Caller: ${operationId}`);
        return false;
      }

      // Terminal-state guard: Only in_flight reservations can transition to completed
      if (data.status !== 'in_flight') {
        return false;
      }

      // Revalidate recording lifecycle writability inside the same transaction
      await this.assertRecordingContextWritableInTx(txn, options.recordingContext);

      const now = Date.now();
      txn.update(docRef, {
        status: 'completed',
        completedAt: now,
        leaseExpiresAt: now, // In-flight lease lifted upon completion
        metadata: metadata || null
      });

      return true;
    });
  }

  async release(reservationId: string, operationId: string, errorReason?: string): Promise<boolean> {
    const docRef = this.getCollection().doc(reservationId);
    const firestore = getAdminFirestore();

    return await firestore.runTransaction(async (txn) => {
      const snap = await txn.get(docRef);
      if (!snap.exists) return false;

      const data = snap.data() as TranscriptionReservationRecord;
      if (!canReleaseInFlightReservation(data, operationId, 'FirestoreReservationStore', reservationId)) {
        return false;
      }

      txn.update(docRef, {
        status: 'failed',
        failedAt: Date.now(),
        errorMessage: errorReason || 'Failed',
        leaseExpiresAt: 0
      });

      return true;
    });
  }

  async renew(
    reservationId: string,
    operationId: string,
    options: RenewReservationOptions = {}
  ): Promise<RenewReservationResult> {
    const firestore = options.recordingContext?.db || getAdminFirestore();
    const docRef = this.getCollection(firestore).doc(reservationId);

    return await firestore.runTransaction(async (txn: any) => {
      const snap = await txn.get(docRef);
      if (!snap.exists) {
        return {
          renewed: false,
          code: 'NOT_FOUND',
          error: 'Reservation document not found.'
        };
      }

      const data = snap.data() as TranscriptionReservationRecord;

      // Fencing token check: Stale operations cannot renew reclaimed leases
      if (data.operationId !== operationId) {
        console.warn(`[FirestoreReservationStore] Stale renew ignored. Stored opId: ${data.operationId}, Caller: ${operationId}`);
        return {
          renewed: false,
          code: 'STALE_TOKEN',
          error: 'Operation token does not match active reservation lease.'
        };
      }

      // Status check: Only in_flight reservations can be renewed
      if (data.status !== 'in_flight') {
        return {
          renewed: false,
          code: 'NOT_IN_FLIGHT',
          error: `Cannot renew reservation with status '${data.status}'.`
        };
      }

      if (options.recordingContext) {
        try {
          await this.assertRecordingContextWritableInTx(txn, options.recordingContext);
        } catch (err: any) {
          return {
            renewed: false,
            code: 'RECORDING_FROZEN',
            error: err?.message || 'Recording lifecycle is frozen or not writable.'
          };
        }
      }

      // Bounded lifetime policy check
      const now = Date.now();
      const createdAt = typeof data.createdAt === 'number' ? data.createdAt : now;
      const absoluteMaxExpiry = createdAt + MAX_RESERVATION_LIFETIME_MS;

      if (now >= absoluteMaxExpiry) {
        return {
          renewed: false,
          code: 'MAX_LIFETIME_EXCEEDED',
          error: 'Reservation has reached its maximum allowable lifetime limit.'
        };
      }

      const extension = (typeof options.extensionMs === 'number' && options.extensionMs > 0)
        ? options.extensionMs
        : DEFAULT_LEASE_EXTENSION_MS;

      const proposedExpiry = now + extension;
      const newExpiresAt = Math.min(proposedExpiry, absoluteMaxExpiry);

      txn.update(docRef, {
        leaseExpiresAt: newExpiresAt
      });

      return {
        renewed: true,
        code: 'RENEWED',
        leaseExpiresAt: newExpiresAt
      };
    });
  }

  async markProviderInvoked(
    reservationId: string,
    operationId: string,
    expectedRecoveryGeneration: number,
    options: MarkProviderInvokedOptions = {}
  ): Promise<MarkProviderInvokedResult> {
    const firestore = options.recordingContext?.db || getAdminFirestore();
    const docRef = this.getCollection(firestore).doc(reservationId);

    return await firestore.runTransaction(async (txn: any) => {
      const snap = await txn.get(docRef);
      if (!snap.exists) {
        throw new ReservationBarrierError('NOT_FOUND', 'Reservation document not found.');
      }

      const data = snap.data() as TranscriptionReservationRecord;

      if (data.status !== 'in_flight') {
        throw new ReservationBarrierError(
          'NOT_IN_FLIGHT',
          `Cannot mark provider invoked on reservation with status '${data.status}'.`
        );
      }

      if (data.operationId !== operationId) {
        throw new ReservationBarrierError(
          'STALE_TOKEN',
          'Operation token does not match active reservation lease.'
        );
      }

      if (
        (data.executionPhase !== 'pre_provider' && data.executionPhase !== 'provider_invoked') ||
        typeof data.recoveryGeneration !== 'number' ||
        !Number.isFinite(data.recoveryGeneration)
      ) {
        throw new ReservationBarrierError(
          'LEGACY_PHASE_AMBIGUOUS',
          'Reservation is missing executionPhase or recoveryGeneration; failing closed.'
        );
      }

      if (data.recoveryGeneration !== expectedRecoveryGeneration) {
        throw new ReservationBarrierError(
          'STALE_GENERATION',
          `Expected recoveryGeneration ${expectedRecoveryGeneration}, observed ${data.recoveryGeneration}.`
        );
      }

      if (data.executionPhase === 'provider_invoked') {
        throw new ReservationBarrierError(
          'ALREADY_INVOKED',
          'Provider invocation barrier has already been crossed for this operation.'
        );
      }

      try {
        await this.assertRecordingContextWritableInTx(txn, options.recordingContext);
      } catch (err: any) {
        if (err && typeof err === 'object') {
          err.definitiveNonExecution = true;
        }
        throw err;
      }

      const now = Date.now();
      txn.update(docRef, {
        executionPhase: 'provider_invoked',
        providerInvokedAt: now,
      });

      return {
        invoked: true,
        providerInvokedAt: now,
        recoveryGeneration: data.recoveryGeneration,
      };
    });
  }
}

let customStore: TranscriptionReservationStore | null = null;

export function setCustomReservationStore(store: TranscriptionReservationStore | null): void {
  customStore = store;
}

export function resetCustomReservationStore(): void {
  customStore = null;
}

export function getTranscriptionReservationStore(): TranscriptionReservationStore {
  if (customStore) {
    return customStore;
  }

  try {
    return new FirestoreTranscriptionReservationStore();
  } catch (err) {
    console.warn('[TranscriptionReservationStore] Falling back to memory store:', err);
    return new MemoryTranscriptionReservationStore();
  }
}
