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

export type ReservationStatus = 'in_flight' | 'completed' | 'failed';

export interface TranscriptionReservationRecord {
  reservationId: string;
  operationId: string;
  userId: string;
  contentHash: string;
  status: ReservationStatus;
  createdAt: number;
  leaseExpiresAt: number;
  completedAt?: number;
  failedAt?: number;
  errorMessage?: string;
  metadata?: any;
}

export interface AcquireReservationOptions {
  allowDuplicate?: boolean;
  leaseDurationMs?: number;
}

export interface AcquireReservationResult {
  acquired: boolean;
  status: 'acquired' | 'in_progress';
  reservationId?: string;
  operationId?: string;
  error?: string;
}

export interface RenewReservationOptions {
  extensionMs?: number;
}

export type RenewReservationCode =
  | 'RENEWED'
  | 'NOT_FOUND'
  | 'NOT_IN_FLIGHT'
  | 'STALE_TOKEN'
  | 'MAX_LIFETIME_EXCEEDED';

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
    metadata?: any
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
      // 1. In-flight check: If another request for this account & hash is actively running
      // and its lease has not expired -> strictly reject competing request, even if allowDuplicate=true!
      if (existing.status === 'in_flight' && existing.leaseExpiresAt > now) {
        return {
          acquired: false,
          status: 'in_progress',
          reservationId: key,
          operationId: existing.operationId,
          error: 'Transcription for this audio is currently in progress.'
        };
      }
    }

    // 2. Claim new reservation with cryptographically unique operation fencing token
    const operationId = crypto.randomUUID();
    const newRecord: TranscriptionReservationRecord = {
      reservationId: key,
      operationId,
      userId,
      contentHash,
      status: 'in_flight',
      createdAt: now,
      leaseExpiresAt: now + leaseDuration
    };
    this.records.set(key, newRecord);

    return {
      acquired: true,
      status: 'acquired',
      reservationId: key,
      operationId
    };
  }

  async finalize(reservationId: string, operationId: string, metadata?: any): Promise<boolean> {
    const now = Date.now();
    const existing = this.records.get(reservationId);
    if (!existing) return false;

    // Fencing token check: Stale operations cannot finalize reclaimed leases
    if (existing.operationId !== operationId) {
      console.warn(`[ReservationStore] Stale finalize ignored. Current operationId: ${existing.operationId}, Caller: ${operationId}`);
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

    // Fencing token check: Stale operations cannot release reclaimed leases
    if (existing.operationId !== operationId) {
      console.warn(`[ReservationStore] Stale release ignored. Current operationId: ${existing.operationId}, Caller: ${operationId}`);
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
  private getCollection() {
    const firestore = getAdminFirestore();
    return firestore.collection('transcription_reservations');
  }

  async acquireReservation(
    userId: string,
    contentHash: string,
    options: AcquireReservationOptions = {}
  ): Promise<AcquireReservationResult> {
    const key = deriveReservationKey(userId, contentHash);
    const collection = this.getCollection();
    const docRef = collection.doc(key);
    const firestore = getAdminFirestore();
    const leaseDuration = options.leaseDurationMs || DEFAULT_LEASE_DURATION_MS;

    return await firestore.runTransaction(async (txn) => {
      const snap = await txn.get(docRef);
      const now = Date.now();

      if (snap.exists) {
        const data = snap.data() as TranscriptionReservationRecord;

        // In-flight concurrency lock: Strictly reject competing in-flight requests,
        // even if allowDuplicate=true
        if (data.status === 'in_flight' && data.leaseExpiresAt > now) {
          return {
            acquired: false,
            status: 'in_progress',
            reservationId: key,
            operationId: data.operationId,
            error: 'Transcription for this audio is currently in progress.'
          };
        }
      }

      // Claim new reservation with cryptographically unique operation fencing token
      const operationId = crypto.randomUUID();
      const newRecord: TranscriptionReservationRecord = {
        reservationId: key,
        operationId,
        userId,
        contentHash,
        status: 'in_flight',
        createdAt: now,
        leaseExpiresAt: now + leaseDuration
      };

      txn.set(docRef, newRecord);

      return {
        acquired: true,
        status: 'acquired',
        reservationId: key,
        operationId
      };
    });
  }

  async finalize(reservationId: string, operationId: string, metadata?: any): Promise<boolean> {
    const docRef = this.getCollection().doc(reservationId);
    const firestore = getAdminFirestore();

    return await firestore.runTransaction(async (txn) => {
      const snap = await txn.get(docRef);
      if (!snap.exists) return false;

      const data = snap.data() as TranscriptionReservationRecord;
      // Fencing token check: Stale operations cannot finalize reclaimed leases
      if (data.operationId !== operationId) {
        console.warn(`[FirestoreReservationStore] Stale finalize ignored. Stored opId: ${data.operationId}, Caller: ${operationId}`);
        return false;
      }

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
      // Fencing token check: Stale operations cannot release reclaimed leases
      if (data.operationId !== operationId) {
        console.warn(`[FirestoreReservationStore] Stale release ignored. Stored opId: ${data.operationId}, Caller: ${operationId}`);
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
    const docRef = this.getCollection().doc(reservationId);
    const firestore = getAdminFirestore();

    return await firestore.runTransaction(async (txn) => {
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
