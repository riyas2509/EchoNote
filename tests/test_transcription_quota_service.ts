/**
 * tests/test_transcription_quota_service.ts
 *
 * EchoNote Workstream 2, Step 2.5Q: Hardened Transcription Quota Service Tests
 *
 * Test Authenticity Classification:
 * - Test Level: Unit & In-Memory Concurrency Simulation Test Suite
 * - Transactional Mock: `MockFirestoreDb` enforcing strict Firestore contracts:
 *   1. All reads strictly precede all writes.
 *   2. Atomic commit / rollback on error.
 *   3. Optimistic concurrency version-stamped conflict detection with automatic retry loop.
 *   4. Fencing token verification and tenant-scoped composite document keys.
 * - Note: This suite uses an in-memory transactional mock and does not run against a live
 *   Firebase Cloud Emulator or GCP Cloud Run. Distributed multi-process verification requires
 *   the live emulator in a staging pipeline.
 *
 * Test Matrix:
 * Core Coverage (TC-01 to TC-20):
 * - TC-01: Reservation within monthly allowance succeeds.
 * - TC-02: Reservation using monthly allowance plus top-up capacity.
 * - TC-03: Rejection when allowance is insufficient.
 * - TC-04: Genuine concurrent reservations competing for final minutes via Promise.all.
 * - TC-05: Repeated reservation with the same ID is idempotent.
 * - TC-06: Two distinct reservation IDs for the same user coexist.
 * - TC-07: Cross-user identical reservation IDs produce distinct isolated records (derived key).
 * - TC-08: Base allowance consumed before top-ups.
 * - TC-09: Both top-up compatibility fields updated consistently.
 * - TC-10: Conflicting top-up balances fail safely with QuotaConflictError.
 * - TC-11: Successful settlement transitions status and updates usage.
 * - TC-12: Repeated settlement does not double-debit.
 * - TC-13: Release returns reserved capacity without debit.
 * - TC-14: Repeated release is harmless and idempotent.
 * - TC-15: Stale operation ID is rejected for settlement and release.
 * - TC-16: Actual usage exceeds estimate but remaining quota covers delta.
 * - TC-17: Actual usage exceeds available quota and fails safely.
 * - TC-18: Invalid minute values are rejected with QuotaValidationError.
 * - TC-19: Atomic rollback preserves consistency on aborted transaction.
 * - TC-20: Genuine concurrent settlements cannot charge same reservation twice via Promise.all.
 *
 * Extended Lease, Recovery & Scavenger Coverage (TC-21 to TC-32):
 * - TC-21: Expired reservation before inference is safely reclaimed by scavenger.
 * - TC-22: Active inference heartbeat extends the lease.
 * - TC-23: Expired inference lease transitions to recovery-required without releasing quota.
 * - TC-24: Repeated recovery scans do not release uncertain reservations.
 * - TC-25: Old worker cannot heartbeat after fencing changes in recovery.
 * - TC-26: Old worker cannot settle after fencing changes in recovery.
 * - TC-27: Recovery of one user's reservation cannot affect another user's aggregate.
 * - TC-28: Repeated pre-inference reclamation does not decrement twice.
 * - TC-29: Billing-period snapshot is preserved upon reservation.
 * - TC-30: Settlement across a billing-period change returns documented reconciliation outcome.
 * - TC-31: Paginated recovery scan handles more than one page with startAfterKey.
 * - TC-32: Invalid or malformed identifiers and lease parameters fail safely.
 *
 * Scavenger Query & Pagination Coverage (TC-33 to TC-42):
 * - TC-33: Scavenger processes more than two pages of mixed terminal and expired records.
 * - TC-34: Terminal records do not consume the eligible result limit.
 * - TC-35: Stable ordering when lease timestamps match across multiple documents.
 * - TC-36: Cursor-based pagination does not repeat or skip eligible records.
 * - TC-37: A lease renewed after candidate retrieval is not reclaimed.
 * - TC-38: A reservation settled after candidate retrieval is not reclaimed.
 * - TC-39: A malformed lease timestamp does not halt or corrupt other users' quota.
 * - TC-40: Missing user documents are reported safely without crashing or corrupting quota.
 * - TC-41: Multiple scavenger instances process overlapping pages without double-release.
 * - TC-42: Query page size remains bounded between minimum and maximum constraints.
 *
 * Immutable Inference Identity & Fencing Coverage (TC-43 to TC-51):
 * - TC-43: startInference() creates and persists an immutable inference identity.
 * - TC-44: Repeated startInference() calls return the same inferenceOperationId without replacement.
 * - TC-45: Scavenger lease rotation changes operationId but preserves inferenceOperationId.
 * - TC-46: Multiple recovery rotations preserve inferenceOperationId and increment recoveryGeneration.
 * - TC-47: Stale worker token cannot settle or release after scavenger rotation.
 * - TC-48: Stale worker token cannot heartbeat after scavenger rotation.
 * - TC-49: Settled and released records retain inferenceOperationId.
 * - TC-50: Pre-inference reservations remain compatible without inferenceOperationId.
 * - TC-51: Missing or malformed identity is safely rejected by validator without guessing a replacement.
 *
 * Fenced Late Completion Evidence Recording Coverage (TC-52 to TC-66):
 * - TC-52: Late evidence accepted while status is inference_in_flight.
 * - TC-53: Late evidence accepted after transition to recovery_required.
 * - TC-54: Immutable inference identity mismatch rejected.
 * - TC-55: User/reservation linkage mismatch rejected.
 * - TC-56: Organization mismatch rejected where applicable.
 * - TC-57: reserved state rejected.
 * - TC-58: settled state rejected.
 * - TC-59: released state rejected.
 * - TC-60: Identical duplicate is idempotent.
 * - TC-61: Conflicting duration is rejected.
 * - TC-62: Conflicting token metadata or other authoritative evidence fields are rejected.
 * - TC-63: Invalid, negative, non-finite, or excessive duration is rejected.
 * - TC-64: Evidence recording does not mutate user quota aggregates.
 * - TC-65: Evidence recording does not mutate reservation status, active token, or recovery generation.
 * - TC-66: Normal settlement racing with evidence creation cannot create an invalid terminal-state result.
 *
 * Reserved-Minute Integrity Holds & Attempt-Count Hardening (TC-67 to TC-80):
 * - TC-67: Settlement underflow creates an integrity hold and incident, preserving every user quota field.
 * - TC-68: Release underflow creates a hold and leaves the user aggregate untouched.
 * - TC-69: Scavenger underflow creates a hold and does not repeatedly starve later eligible reservations.
 * - TC-70: Repeated mutations against a held reservation return the typed hold error and increment attempt count.
 * - TC-71: Negative, non-finite, or malformed aggregate values fail closed and produce safe incident evidence.
 * - TC-72: Healthy settlement still decrements the aggregate accurately and bills the correct usage.
 * - TC-73: Missing-user settlement/release and pre-inference orphan scavenging retain distinct behaviors.
 * - TC-74: Invalid, negative, or non-finite reservation estimates on disk fail closed.
 * - TC-75: Concurrent settle/release attempts cannot double-decrement or overwrite incident identity.
 * - TC-76: Comprehensive runtime estimate verification across all malformed inputs.
 * - TC-77: Invalid estimate incidents retain first-detection evidence on repeated attempts.
 * - TC-78: Attempt-count contract: lifecycle rejections do not increment attemptCount.
 * - TC-79: Scavenger pre-inference reclamation on invalid reservation estimate.
 * - TC-80: Absent incident document on held settlement or release recreates incident safely.
 *
 * Per-User Reconciliation Lock & Lifecycle Enforcement (TC-81 to TC-87):
 * - TC-81: Reconciliation lock acquisition, missing user, and active lock rejections.
 * - TC-82: Lock renewal with matching credentials extends expiry; stale/expired fail closed.
 * - TC-83: Lock release clears lock while strictly preserving monotonic fencing generation.
 * - TC-84: Lock expiry permits reacquisition with higher token; stale operator cannot clear.
 * - TC-85: All 7 lifecycle paths blocked while reconciliation lock is active.
 * - TC-86: Zero document writes occur on blocked lifecycle operations.
 * - TC-87: Normal lifecycle operations resume cleanly after valid lock release.
 *
 * Reconciliation Lock Integrity Hardening (TC-88 to TC-93):
 * - TC-88: Malformed-lock validation matrix and fail-closed evaluation across all invalid variants.
 * - TC-89: Malformed lock blocks all 7 lifecycle mutation paths and rejects acquisition with CORRUPTED_LOCK_STATE.
 * - TC-90: Fencing-counter validation and overflow protection on acquisition.
 * - TC-91: Absolute session ceiling enforcement (MAX_RECONCILIATION_SESSION_MS) during renewal.
 * - TC-92: Concurrent acquisition race (Promise.all) guarantees exactly one winner.
 * - TC-93: Multi-page scavenger cursor progression with interleaved locked and reclaimable candidates.
 *
 * Strict Timestamp Validation and Exception Safety (TC-94 to TC-97):
 * - TC-94: Strict timestamp range, exception-safe formatting, and malformed lock preservation.
 * - TC-95: Future-dated lock acquisition protection and clock-skew bounds.
 * - TC-96: Exact renewal ceiling boundary and session arithmetic safety.
 * - TC-97: Caller-supplied clock validation and exception isolation.
 *
 * Generated Expiry Boundary Validation (TC-98 to TC-99):
 * - TC-98: Acquisition expiry range validation and boundary rejection.
 * - TC-99: Renewal expiry range validation and session ceiling boundary.
 *
 * Acquisition Ceiling and Renewal Lease Integrity (TC-100 to TC-101):
 * - TC-100: Acquisition full-session ceiling validation and boundary handling.
 * - TC-101: Renewal lease non-shortening enforcement and ceiling invariants.
 */

import assert from 'assert';
import {
  TranscriptionQuotaService,
  QuotaValidationError,
  QuotaConflictError,
  QUOTA_RESERVATIONS_COLLECTION,
  QUOTA_LATE_EVIDENCE_COLLECTION,
  QUOTA_INTEGRITY_INCIDENTS_COLLECTION,
  USERS_COLLECTION,
  deriveQuotaReservationKey,
  deriveLateEvidenceKey,
  deriveIntegrityIncidentKey,
  validateDurationMinutes,
  validateIdentifier,
  resolveTopupBalance,
  calculateUserAvailableQuota,
  encodeScavengerCursor,
  decodeScavengerCursor,
  validateInferenceOperationId,
  validateAudioDurationSeconds,
  verifyReservedAggregate,
  verifyReservationEstimate,
  isUserReconciliationLocked,
  DEFAULT_RECONCILIATION_LOCK_LEASE_MS,
  MAX_RECONCILIATION_LOCK_LEASE_MS,
  MIN_RECONCILIATION_LOCK_LEASE_MS,
  MAX_RECONCILIATION_SESSION_MS,
  MIN_VALID_TIMESTAMP_MS,
  MAX_VALID_TIMESTAMP_MS,
  MAX_LOCK_CLOCK_SKEW_MS,
  isValidReconciliationTimestamp,
  formatTimestampSafe,
  resolveClockTimestamp,
  UserReconciliationLockCheckResult
} from '../lib/transcriptionQuotaService.ts';

// ============================================================================
// In-Memory Transactional Firestore Mock
// ============================================================================

interface StoredDoc {
  data: Record<string, any>;
  version: number;
}

export class MockFirestoreQuery {
  protected filters: Array<{ field: string; op: string; value: any }> = [];
  protected orderBys: Array<{ field: string; direction: 'asc' | 'desc' }> = [];
  protected startAfterValues: any[] | null = null;
  protected limitCount: number | null = null;

  constructor(
    protected collectionName: string,
    protected getDocs: () => Array<{ id: string; data: Record<string, any> }>
  ) {}

  where(field: string, op: string, value: any): MockFirestoreQuery {
    const q = this.clone();
    q.filters.push({ field, op, value });
    return q;
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): MockFirestoreQuery {
    const q = this.clone();
    q.orderBys.push({ field, direction });
    return q;
  }

  startAfter(...values: any[]): MockFirestoreQuery {
    const q = this.clone();
    q.startAfterValues = values;
    return q;
  }

  limit(count: number): MockFirestoreQuery {
    const q = this.clone();
    q.limitCount = count;
    return q;
  }

  protected clone(): MockFirestoreQuery {
    const q = new MockFirestoreQuery(this.collectionName, this.getDocs);
    q.filters = [...this.filters];
    q.orderBys = [...this.orderBys];
    q.startAfterValues = this.startAfterValues ? [...this.startAfterValues] : null;
    q.limitCount = this.limitCount;
    return q;
  }

  async get(): Promise<{
    empty: boolean;
    size: number;
    docs: Array<{ id: string; ref: { id: string }; data: () => Record<string, any>; exists: boolean }>;
  }> {
    let items = this.getDocs();

    // 1. Filter
    for (const f of this.filters) {
      items = items.filter(item => {
        const val = item.data[f.field];
        if (f.op === 'in') {
          return Array.isArray(f.value) && f.value.includes(val);
        }
        if (f.op === '==') {
          return val === f.value;
        }
        if (f.op === '<=') {
          // If val is missing/null/corrupt, allow it through in mock to test scavenger candidate validation
          if (val === null || val === undefined || typeof val !== 'number' || Number.isNaN(val)) {
            return true;
          }
          return typeof val === 'number' && Number.isFinite(val) && val <= f.value;
        }
        if (f.op === '>=') {
          return typeof val === 'number' && Number.isFinite(val) && val >= f.value;
        }
        if (f.op === '<') {
          return typeof val === 'number' && Number.isFinite(val) && val < f.value;
        }
        if (f.op === '>') {
          return typeof val === 'number' && Number.isFinite(val) && val > f.value;
        }
        return false;
      });
    }

    // 2. Sort
    items.sort((a, b) => {
      for (const ob of this.orderBys) {
        let fieldA = ob.field === '__name__' ? a.id : a.data[ob.field];
        let fieldB = ob.field === '__name__' ? b.id : b.data[ob.field];

        if (typeof fieldA === 'string' && typeof fieldB === 'string') {
          const cmp = fieldA.localeCompare(fieldB);
          if (cmp !== 0) return ob.direction === 'asc' ? cmp : -cmp;
        } else if (typeof fieldA === 'number' && typeof fieldB === 'number') {
          const cmp = fieldA - fieldB;
          if (cmp !== 0) return ob.direction === 'asc' ? cmp : -cmp;
        } else if (fieldA !== fieldB) {
          const cmp = (fieldA ?? '') < (fieldB ?? '') ? -1 : 1;
          return ob.direction === 'asc' ? cmp : -cmp;
        }
      }
      return a.id.localeCompare(b.id);
    });

    // 3. StartAfter
    if (this.startAfterValues && this.startAfterValues.length > 0) {
      if (this.startAfterValues.length === 1 && typeof this.startAfterValues[0] === 'string') {
        const targetId = this.startAfterValues[0];
        const idx = items.findIndex(it => it.id === targetId);
        if (idx !== -1) {
          items = items.slice(idx + 1);
        }
      } else {
        const [targetLease, targetId] = this.startAfterValues;
        items = items.filter(it => {
          const itemLease = it.data.leaseExpiresAt;
          if (typeof targetLease === 'number' && typeof itemLease === 'number') {
            if (itemLease > targetLease) return true;
            if (itemLease < targetLease) return false;
            if (typeof targetId === 'string') {
              return it.id.localeCompare(targetId) > 0;
            }
          } else if (typeof targetId === 'string') {
            return it.id.localeCompare(targetId) > 0;
          }
          return false;
        });
      }
    }

    // 4. Limit
    if (this.limitCount !== null && this.limitCount >= 0) {
      items = items.slice(0, this.limitCount);
    }

    return {
      empty: items.length === 0,
      size: items.length,
      docs: items.map(it => ({
        id: it.id,
        ref: { id: it.id },
        data: () => JSON.parse(JSON.stringify(it.data)),
        exists: true
      }))
    };
  }
}

export class MockFirestoreDb {
  private collections: Map<string, Map<string, StoredDoc>> = new Map();

  collection(name: string) {
    if (!this.collections.has(name)) {
      this.collections.set(name, new Map());
    }
    const colMap = this.collections.get(name)!;

    const getDocs = () => {
      return Array.from(colMap.entries()).map(([id, doc]) => ({
        id,
        data: JSON.parse(JSON.stringify(doc.data))
      }));
    };

    const query = new MockFirestoreQuery(name, getDocs);

    return Object.assign(query, {
      name,
      doc: (id: string) => ({
        collectionName: name,
        id,
        get: async () => {
          const doc = colMap.get(id);
          return {
            id,
            exists: Boolean(doc),
            data: () => (doc ? JSON.parse(JSON.stringify(doc.data)) : undefined)
          };
        }
      })
    });
  }

  setDocDirect(collection: string, id: string, data: Record<string, any>) {
    if (!this.collections.has(collection)) {
      this.collections.set(collection, new Map());
    }
    this.collections.get(collection)!.set(id, {
      data: JSON.parse(JSON.stringify(data)),
      version: 1
    });
  }

  getDocDirect(collection: string, id: string): Record<string, any> | undefined {
    const doc = this.collections.get(collection)?.get(id);
    return doc ? JSON.parse(JSON.stringify(doc.data)) : undefined;
  }

  getCollectionRecords(collection: string): Record<string, any>[] {
    const colMap = this.collections.get(collection);
    if (!colMap) return [];
    return Array.from(colMap.values()).map(d => JSON.parse(JSON.stringify(d.data)));
  }

  public onBeforeTransaction?: () => void;

  async runTransaction<T>(
    updateFunction: (transaction: MockFirestoreTransaction) => Promise<T>,
    options?: { maxAttempts?: number }
  ): Promise<T> {
    const maxAttempts = options?.maxAttempts || 8;
    let attempts = 0;

    while (true) {
      attempts++;
      if (this.onBeforeTransaction) {
        const hook = this.onBeforeTransaction;
        this.onBeforeTransaction = undefined;
        hook();
      }
      const txn = new MockFirestoreTransaction(this.collections);
      try {
        const result = await updateFunction(txn);
        txn.commit();
        return result;
      } catch (err: any) {
        if (err.isConcurrencyConflict && attempts < maxAttempts) {
          await new Promise(r => setTimeout(r, Math.random() * 25 + 5));
          continue;
        }
        throw err;
      }
    }
  }
}

export class MockFirestoreTransaction {
  private hasWritten = false;
  private readVersions: Map<string, number> = new Map();
  private stagedWrites: Map<string, { type: 'set' | 'update'; col: string; id: string; data: Record<string, any> }> = new Map();

  constructor(private collections: Map<string, Map<string, StoredDoc>>) {}

  private docKey(col: string, id: string): string {
    return `${col}/${id}`;
  }

  async get(docRef: { collectionName: string; id: string }) {
    if (this.hasWritten) {
      throw new Error(
        'Firestore transactions require all reads to be executed before all writes. Read requested after write has occurred.'
      );
    }
    const key = this.docKey(docRef.collectionName, docRef.id);
    const colMap = this.collections.get(docRef.collectionName);
    const stored = colMap?.get(docRef.id);

    const version = stored ? stored.version : 0;
    this.readVersions.set(key, version);

    return {
      id: docRef.id,
      exists: Boolean(stored),
      data: () => (stored ? JSON.parse(JSON.stringify(stored.data)) : undefined)
    };
  }

  set(docRef: { collectionName: string; id: string }, data: Record<string, any>) {
    this.hasWritten = true;
    const key = this.docKey(docRef.collectionName, docRef.id);
    this.stagedWrites.set(key, {
      type: 'set',
      col: docRef.collectionName,
      id: docRef.id,
      data: JSON.parse(JSON.stringify(data))
    });
  }

  update(docRef: { collectionName: string; id: string }, data: Record<string, any>) {
    this.hasWritten = true;
    const key = this.docKey(docRef.collectionName, docRef.id);
    this.stagedWrites.set(key, {
      type: 'update',
      col: docRef.collectionName,
      id: docRef.id,
      data: JSON.parse(JSON.stringify(data))
    });
  }

  commit() {
    for (const [key, readVersion] of this.readVersions.entries()) {
      const [col, id] = key.split('/');
      const currentStored = this.collections.get(col)?.get(id);
      const currentVersion = currentStored ? currentStored.version : 0;
      if (currentVersion !== readVersion) {
        const conflictErr = new Error(`Optimistic concurrency conflict on document '${key}'. Expected version ${readVersion}, found ${currentVersion}.`);
        (conflictErr as any).isConcurrencyConflict = true;
        throw conflictErr;
      }
    }

    for (const [, write] of this.stagedWrites.entries()) {
      if (!this.collections.has(write.col)) {
        this.collections.set(write.col, new Map());
      }
      const colMap = this.collections.get(write.col)!;
      const existing = colMap.get(write.id);

      if (write.type === 'set') {
        colMap.set(write.id, {
          data: write.data,
          version: (existing?.version || 0) + 1
        });
      } else if (write.type === 'update') {
        if (!existing) {
          throw new Error(`Cannot update non-existent document '${write.col}/${write.id}'.`);
        }
        colMap.set(write.id, {
          data: { ...existing.data, ...write.data },
          version: existing.version + 1
        });
      }
    }
  }
}

// ============================================================================
// Test Suite Runner
// ============================================================================

async function runTests() {
  console.log('==================================================================');
  console.log('EchoNote Workstream 2, Step 2.5Q: Hardened Transcription Quota Tests');
  console.log('Test Authenticity: Unit & Transactional Simulation (In-Memory Mock)');
  console.log('==================================================================\n');

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      if (err.stack) {
        console.error(`     ${err.stack.split('\n').slice(1, 4).join('\n     ')}`);
      }
      failed++;
    }
  }

  function setupUser(db: MockFirestoreDb, userId: string, overrides: Record<string, any> = {}) {
    db.setDocDirect(USERS_COLLECTION, userId, {
      plan: 'free',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      minuteTopupBalance: 0,
      extraMinutes: 0,
      transcriptionReservedMinutes: 0,
      minutesUsed: 0,
      subscriptionStartDate: '2026-11-01T00:00:00.000Z',
      nextRefreshDate: '2026-12-01T00:00:00.000Z',
      billingCycle: 'monthly',
      ...overrides
    });
  }

  // --------------------------------------------------------------------------
  // TC-01: Reservation within monthly allowance
  // --------------------------------------------------------------------------
  await test('TC-01: Reservation within monthly allowance succeeds', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-1', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 10 });

    const res = await service.reserveQuota({
      userId: 'user-1',
      reservationId: 'res-1',
      estimatedMinutes: 15
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.reservationId, 'res-1');
    assert.strictEqual(res.reservationKey, 'user-1_res-1');
    assert.ok(res.operationId);
    assert.strictEqual(res.estimatedMinutes, 15);
    assert.strictEqual(res.alreadyReserved, false);
    assert.ok(res.leaseExpiresAt && res.leaseExpiresAt > Date.now());

    const user = db.getDocDirect(USERS_COLLECTION, 'user-1');
    assert.strictEqual(user?.transcriptionReservedMinutes, 15);

    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-1_res-1');
    assert.strictEqual(record?.status, 'reserved');
    assert.strictEqual(record?.estimatedMinutes, 15);
    assert.strictEqual(record?.userId, 'user-1');
    assert.strictEqual(record?.billingPeriodSnapshot?.monthlyMinuteLimit, 60);
  });

  // --------------------------------------------------------------------------
  // TC-02: Reservation using monthly allowance plus top-up capacity
  // --------------------------------------------------------------------------
  await test('TC-02: Reservation using monthly allowance plus top-up capacity', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-2', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 50,
      minuteTopupBalance: 20,
      extraMinutes: 20
    });

    const res = await service.reserveQuota({
      userId: 'user-2',
      reservationId: 'res-2',
      estimatedMinutes: 25
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(res.estimatedMinutes, 25);
    const user = db.getDocDirect(USERS_COLLECTION, 'user-2');
    assert.strictEqual(user?.transcriptionReservedMinutes, 25);
  });

  // --------------------------------------------------------------------------
  // TC-03: Rejection when allowance is insufficient
  // --------------------------------------------------------------------------
  await test('TC-03: Rejection when allowance is insufficient', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-3', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 55,
      minuteTopupBalance: 0,
      extraMinutes: 0
    });

    const res = await service.reserveQuota({
      userId: 'user-3',
      reservationId: 'res-3',
      estimatedMinutes: 10
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'INSUFFICIENT_QUOTA');
    assert.strictEqual(res.availableMinutes, 5);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-3');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);

    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-3_res-3');
    assert.strictEqual(record, undefined);
  });

  // --------------------------------------------------------------------------
  // TC-04: Genuine concurrent reservations competing for final minutes via Promise.all
  // --------------------------------------------------------------------------
  await test('TC-04: Genuine concurrent reservations competing for final minutes via Promise.all', async () => {
    const db = new MockFirestoreDb();
    const serviceA = new TranscriptionQuotaService(db);
    const serviceB = new TranscriptionQuotaService(db);
    setupUser(db, 'user-4', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 50,
      minuteTopupBalance: 0,
      extraMinutes: 0
    });

    const [res1, res2] = await Promise.all([
      serviceA.reserveQuota({ userId: 'user-4', reservationId: 'res-4a', estimatedMinutes: 10 }),
      serviceB.reserveQuota({ userId: 'user-4', reservationId: 'res-4b', estimatedMinutes: 10 })
    ]);

    const successes = [res1, res2].filter(r => r.success);
    const failures = [res1, res2].filter(r => !r.success);

    assert.strictEqual(successes.length, 1, 'Exactly one concurrent request must succeed');
    assert.strictEqual(failures.length, 1, 'Exactly one concurrent request must be rejected');
    assert.strictEqual(failures[0].errorCode, 'INSUFFICIENT_QUOTA');

    const user = db.getDocDirect(USERS_COLLECTION, 'user-4');
    assert.strictEqual(user?.transcriptionReservedMinutes, 10, 'Must not overspend beyond 10');
  });

  // --------------------------------------------------------------------------
  // TC-05: Repeated reservation with the same ID (idempotency)
  // --------------------------------------------------------------------------
  await test('TC-05: Repeated reservation with the same ID is idempotent', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-5', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

    const first = await service.reserveQuota({
      userId: 'user-5',
      reservationId: 'res-5',
      estimatedMinutes: 15
    });
    assert.strictEqual(first.success, true);
    assert.strictEqual(first.alreadyReserved, false);

    const second = await service.reserveQuota({
      userId: 'user-5',
      reservationId: 'res-5',
      estimatedMinutes: 15
    });
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.alreadyReserved, true);
    assert.strictEqual(second.operationId, first.operationId);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-5');
    assert.strictEqual(user?.transcriptionReservedMinutes, 15, 'Must not double-increment');
  });

  // --------------------------------------------------------------------------
  // TC-06: Two distinct reservation IDs for the same user coexist
  // --------------------------------------------------------------------------
  await test('TC-06: Two distinct reservation IDs for the same user coexist', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-6', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

    const res1 = await service.reserveQuota({
      userId: 'user-6',
      reservationId: 'res-6a',
      estimatedMinutes: 10
    });
    const res2 = await service.reserveQuota({
      userId: 'user-6',
      reservationId: 'res-6b',
      estimatedMinutes: 20
    });

    assert.strictEqual(res1.success, true);
    assert.strictEqual(res2.success, true);
    assert.notStrictEqual(res1.operationId, res2.operationId);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-6');
    assert.strictEqual(user?.transcriptionReservedMinutes, 30);
  });

  // --------------------------------------------------------------------------
  // TC-07: Cross-user identical reservation IDs produce distinct isolated records
  // --------------------------------------------------------------------------
  await test('TC-07: Cross-user identical reservation IDs produce distinct isolated records', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-alice', { monthlyMinuteLimit: 60 });
    setupUser(db, 'user-bob', { monthlyMinuteLimit: 60 });

    const aliceRes = await service.reserveQuota({
      userId: 'user-alice',
      reservationId: 'common-job-id',
      estimatedMinutes: 10
    });
    const bobRes = await service.reserveQuota({
      userId: 'user-bob',
      reservationId: 'common-job-id',
      estimatedMinutes: 15
    });

    assert.strictEqual(aliceRes.success, true);
    assert.strictEqual(bobRes.success, true);
    assert.strictEqual(aliceRes.reservationKey, 'user-alice_common-job-id');
    assert.strictEqual(bobRes.reservationKey, 'user-bob_common-job-id');

    const aliceDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-alice_common-job-id');
    const bobDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-bob_common-job-id');

    assert.ok(aliceDoc);
    assert.ok(bobDoc);
    assert.strictEqual(aliceDoc.estimatedMinutes, 10);
    assert.strictEqual(bobDoc.estimatedMinutes, 15);
  });

  // --------------------------------------------------------------------------
  // TC-08: Base allowance consumed before top-ups
  // --------------------------------------------------------------------------
  await test('TC-08: Base allowance consumed before top-ups', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-8', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 50,
      minuteTopupBalance: 30,
      extraMinutes: 30
    });

    const res = await service.reserveQuota({
      userId: 'user-8',
      reservationId: 'res-8',
      estimatedMinutes: 25
    });

    const settle = await service.settleQuota({
      userId: 'user-8',
      reservationId: 'res-8',
      operationId: res.operationId!,
      actualMinutes: 25
    });

    assert.strictEqual(settle.success, true);
    assert.strictEqual(settle.monthlyMinutesUsed, 60);
    assert.strictEqual(settle.minuteTopupBalance, 15);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-8');
    assert.strictEqual(user?.monthlyMinutesUsed, 60);
    assert.strictEqual(user?.minuteTopupBalance, 15);
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-09: Both top-up compatibility fields updated consistently
  // --------------------------------------------------------------------------
  await test('TC-09: Both top-up compatibility fields updated consistently', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-9', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 60,
      minuteTopupBalance: 40,
      extraMinutes: 40
    });

    const res = await service.reserveQuota({
      userId: 'user-9',
      reservationId: 'res-9',
      estimatedMinutes: 15
    });

    await service.settleQuota({
      userId: 'user-9',
      reservationId: 'res-9',
      operationId: res.operationId!,
      actualMinutes: 15
    });

    const user = db.getDocDirect(USERS_COLLECTION, 'user-9');
    assert.strictEqual(user?.minuteTopupBalance, 25);
    assert.strictEqual(user?.extraMinutes, 25);
  });

  // --------------------------------------------------------------------------
  // TC-10: Conflicting top-up balances fail safely
  // --------------------------------------------------------------------------
  await test('TC-10: Conflicting top-up balances fail safely with QuotaConflictError', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-10', {
      minuteTopupBalance: 50,
      extraMinutes: 20
    });

    await assert.rejects(
      async () => {
        await service.reserveQuota({
          userId: 'user-10',
          reservationId: 'res-10',
          estimatedMinutes: 10
        });
      },
      (err: any) => {
        assert.ok(err instanceof QuotaConflictError);
        assert.strictEqual(err.code, 'TOPUP_BALANCE_CONFLICT');
        return true;
      }
    );
  });

  // --------------------------------------------------------------------------
  // TC-11: Successful settlement
  // --------------------------------------------------------------------------
  await test('TC-11: Successful settlement transitions status and updates usage', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-11', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0, minutesUsed: 100 });

    const res = await service.reserveQuota({
      userId: 'user-11',
      reservationId: 'res-11',
      estimatedMinutes: 12
    });

    const settle = await service.settleQuota({
      userId: 'user-11',
      reservationId: 'res-11',
      operationId: res.operationId!,
      actualMinutes: 12
    });

    assert.strictEqual(settle.success, true);
    assert.strictEqual(settle.settledMinutes, 12);
    assert.strictEqual(settle.monthlyMinutesUsed, 12);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-11');
    assert.strictEqual(user?.monthlyMinutesUsed, 12);
    assert.strictEqual(user?.minutesUsed, 112);
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);

    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-11_res-11');
    assert.strictEqual(record?.status, 'settled');
    assert.strictEqual(record?.actualMinutes, 12);
  });

  // --------------------------------------------------------------------------
  // TC-12: Repeated settlement does not double-debit
  // --------------------------------------------------------------------------
  await test('TC-12: Repeated settlement does not double-debit', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-12', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

    const res = await service.reserveQuota({
      userId: 'user-12',
      reservationId: 'res-12',
      estimatedMinutes: 10
    });

    const first = await service.settleQuota({
      userId: 'user-12',
      reservationId: 'res-12',
      operationId: res.operationId!,
      actualMinutes: 10
    });
    const second = await service.settleQuota({
      userId: 'user-12',
      reservationId: 'res-12',
      operationId: res.operationId!,
      actualMinutes: 10
    });

    assert.strictEqual(first.success, true);
    assert.strictEqual(first.alreadySettled, false);
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.alreadySettled, true);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-12');
    assert.strictEqual(user?.monthlyMinutesUsed, 10);
  });

  // --------------------------------------------------------------------------
  // TC-13: Release returns reserved capacity
  // --------------------------------------------------------------------------
  await test('TC-13: Release returns reserved capacity without debit', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-13', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 5 });

    const res = await service.reserveQuota({
      userId: 'user-13',
      reservationId: 'res-13',
      estimatedMinutes: 20
    });

    const release = await service.releaseQuota({
      userId: 'user-13',
      reservationId: 'res-13',
      operationId: res.operationId!,
      reason: 'User cancelled'
    });

    assert.strictEqual(release.success, true);
    assert.strictEqual(release.releasedMinutes, 20);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-13');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
    assert.strictEqual(user?.monthlyMinutesUsed, 5);

    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-13_res-13');
    assert.strictEqual(record?.status, 'released');
    assert.strictEqual(record?.releaseReason, 'User cancelled');
  });

  // --------------------------------------------------------------------------
  // TC-14: Repeated release is harmless
  // --------------------------------------------------------------------------
  await test('TC-14: Repeated release is harmless and idempotent', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-14', { monthlyMinuteLimit: 60 });

    const res = await service.reserveQuota({
      userId: 'user-14',
      reservationId: 'res-14',
      estimatedMinutes: 10
    });

    const first = await service.releaseQuota({
      userId: 'user-14',
      reservationId: 'res-14',
      operationId: res.operationId!
    });
    const second = await service.releaseQuota({
      userId: 'user-14',
      reservationId: 'res-14',
      operationId: res.operationId!
    });

    assert.strictEqual(first.success, true);
    assert.strictEqual(first.alreadyReleased, false);
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.alreadyReleased, true);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-14');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-15: Stale operation ID is rejected
  // --------------------------------------------------------------------------
  await test('TC-15: Stale operation ID is rejected for settlement and release', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-15', { monthlyMinuteLimit: 60 });

    await service.reserveQuota({
      userId: 'user-15',
      reservationId: 'res-15',
      estimatedMinutes: 10
    });

    const badSettle = await service.settleQuota({
      userId: 'user-15',
      reservationId: 'res-15',
      operationId: 'stale-token',
      actualMinutes: 10
    });
    assert.strictEqual(badSettle.success, false);
    assert.strictEqual(badSettle.errorCode, 'STALE_OPERATION_ID');

    const badRelease = await service.releaseQuota({
      userId: 'user-15',
      reservationId: 'res-15',
      operationId: 'stale-token'
    });
    assert.strictEqual(badRelease.success, false);
    assert.strictEqual(badRelease.errorCode, 'STALE_OPERATION_ID');
  });

  // --------------------------------------------------------------------------
  // TC-16: Actual usage exceeds estimate but remaining quota covers delta
  // --------------------------------------------------------------------------
  await test('TC-16: Actual usage exceeds estimate but remaining quota covers delta', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-16', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

    const res = await service.reserveQuota({
      userId: 'user-16',
      reservationId: 'res-16',
      estimatedMinutes: 5
    });

    const settle = await service.settleQuota({
      userId: 'user-16',
      reservationId: 'res-16',
      operationId: res.operationId!,
      actualMinutes: 8
    });

    assert.strictEqual(settle.success, true);
    assert.strictEqual(settle.settledMinutes, 8);
    assert.strictEqual(settle.monthlyMinutesUsed, 8);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-16');
    assert.strictEqual(user?.monthlyMinutesUsed, 8);
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-17: Actual usage exceeds available quota and fails safely
  // --------------------------------------------------------------------------
  await test('TC-17: Actual usage exceeds available quota and fails safely', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-17', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 55,
      minuteTopupBalance: 0,
      extraMinutes: 0
    });

    const res = await service.reserveQuota({
      userId: 'user-17',
      reservationId: 'res-17',
      estimatedMinutes: 5
    });

    const settle = await service.settleQuota({
      userId: 'user-17',
      reservationId: 'res-17',
      operationId: res.operationId!,
      actualMinutes: 10
    });

    assert.strictEqual(settle.success, false);
    assert.strictEqual(settle.errorCode, 'INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE');

    const user = db.getDocDirect(USERS_COLLECTION, 'user-17');
    assert.strictEqual(user?.monthlyMinutesUsed, 55);
    assert.strictEqual(user?.transcriptionReservedMinutes, 5);
  });

  // --------------------------------------------------------------------------
  // TC-18: Invalid minute values are rejected
  // --------------------------------------------------------------------------
  await test('TC-18: Invalid minute values are rejected with QuotaValidationError', async () => {
    const invalidValues = [0, -5, 3.14, NaN, Infinity, -Infinity, '10' as any, null as any, undefined as any];

    for (const val of invalidValues) {
      assert.throws(
        () => validateDurationMinutes(val, 'testParam'),
        (err: any) => err instanceof QuotaValidationError,
        `Expected QuotaValidationError for input: ${val}`
      );
    }
  });

  // --------------------------------------------------------------------------
  // TC-19: Atomic rollback preserves consistency on aborted transaction
  // --------------------------------------------------------------------------
  await test('TC-19: Atomic rollback preserves consistency on aborted transaction', async () => {
    const db = new MockFirestoreDb();
    setupUser(db, 'user-19', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 0 });

    const failingService = new TranscriptionQuotaService({
      collection: (col: string) => db.collection(col),
      runTransaction: async (fn: any) => {
        const txn = new MockFirestoreTransaction((db as any).collections);
        await fn(txn);
        throw new Error('Simulated network disconnect during transaction commit');
      }
    });

    await assert.rejects(
      async () => {
        await failingService.reserveQuota({
          userId: 'user-19',
          reservationId: 'res-19-fail',
          estimatedMinutes: 10
        });
      },
      /Simulated network disconnect/
    );

    const user = db.getDocDirect(USERS_COLLECTION, 'user-19');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-20: Genuine concurrent settlements cannot charge same reservation twice via Promise.all
  // --------------------------------------------------------------------------
  await test('TC-20: Genuine concurrent settlements cannot charge same reservation twice via Promise.all', async () => {
    const db = new MockFirestoreDb();
    const serviceA = new TranscriptionQuotaService(db);
    const serviceB = new TranscriptionQuotaService(db);
    setupUser(db, 'user-20', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });

    const res = await serviceA.reserveQuota({
      userId: 'user-20',
      reservationId: 'res-20',
      estimatedMinutes: 10
    });

    const [settle1, settle2] = await Promise.all([
      serviceA.settleQuota({
        userId: 'user-20',
        reservationId: 'res-20',
        operationId: res.operationId!,
        actualMinutes: 10
      }),
      serviceB.settleQuota({
        userId: 'user-20',
        reservationId: 'res-20',
        operationId: res.operationId!,
        actualMinutes: 10
      })
    ]);

    assert.strictEqual(settle1.success, true);
    assert.strictEqual(settle2.success, true);

    const alreadySettledFlags = [settle1.alreadySettled, settle2.alreadySettled];
    assert.ok(alreadySettledFlags.includes(false), 'One settlement must be the initial commit');
    assert.ok(alreadySettledFlags.includes(true), 'One settlement must detect already-settled state');

    const user = db.getDocDirect(USERS_COLLECTION, 'user-20');
    assert.strictEqual(user?.monthlyMinutesUsed, 10, 'Must charge exactly once (10m)');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-21: Expired reservation before inference is safely reclaimed by scavenger
  // --------------------------------------------------------------------------
  await test('TC-21: Expired reservation before inference is safely reclaimed by scavenger', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-21', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 0 });

    const now = Date.now();
    await service.reserveQuota({
      userId: 'user-21',
      reservationId: 'res-21',
      estimatedMinutes: 15,
      leaseDurationMs: 1000,
      now
    });

    const userBefore = db.getDocDirect(USERS_COLLECTION, 'user-21');
    assert.strictEqual(userBefore?.transcriptionReservedMinutes, 15);

    const reapResult = await service.reapExpiredReservations({
      now: now + 5000
    });

    assert.strictEqual(reapResult.reclaimedCount, 1);
    assert.strictEqual(reapResult.recoveryRequiredCount, 0);

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-21');
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 0, 'Reserved minutes cleanly restored');

    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-21_res-21');
    assert.strictEqual(record?.status, 'released');
    assert.strictEqual(record?.releaseReason, 'PRE_INFERENCE_LEASE_EXPIRED');
  });

  // --------------------------------------------------------------------------
  // TC-22: Active inference heartbeat extends the lease
  // --------------------------------------------------------------------------
  await test('TC-22: Active inference heartbeat extends the lease', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-22', { monthlyMinuteLimit: 60 });

    const now = Date.now();
    const res = await service.reserveQuota({
      userId: 'user-22',
      reservationId: 'res-22',
      estimatedMinutes: 10,
      now
    });

    const start = await service.startInference({
      userId: 'user-22',
      reservationId: 'res-22',
      operationId: res.operationId!,
      leaseDurationMs: 60000,
      now
    });

    const initialExpiry = start.leaseExpiresAt!;

    const hb = await service.heartbeatQuota({
      userId: 'user-22',
      reservationId: 'res-22',
      operationId: res.operationId!,
      extensionMs: 120000,
      now: now + 10000
    });

    assert.strictEqual(hb.success, true);
    assert.strictEqual(hb.renewed, true);
    assert.ok(hb.leaseExpiresAt! > initialExpiry);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-22');
    assert.strictEqual(user?.monthlyMinutesUsed, 0);
  });

  // --------------------------------------------------------------------------
  // TC-23: Expired inference lease transitions to recovery-required without releasing quota
  // --------------------------------------------------------------------------
  await test('TC-23: Expired inference lease transitions to recovery-required without releasing quota', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-23', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 0 });

    const now = Date.now();
    const res = await service.reserveQuota({
      userId: 'user-23',
      reservationId: 'res-23',
      estimatedMinutes: 20,
      now
    });

    await service.startInference({
      userId: 'user-23',
      reservationId: 'res-23',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now
    });

    const reapResult = await service.reapExpiredReservations({
      now: now + 5000
    });

    assert.strictEqual(reapResult.reclaimedCount, 0, 'Must NOT release in-flight quota');
    assert.strictEqual(reapResult.recoveryRequiredCount, 1, 'Must mark recovery required');

    const user = db.getDocDirect(USERS_COLLECTION, 'user-23');
    assert.strictEqual(user?.transcriptionReservedMinutes, 20, 'Reserved quota must remain locked');

    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-23_res-23');
    assert.strictEqual(record?.status, 'recovery_required');
    assert.notStrictEqual(record?.operationId, res.operationId, 'OperationId must be rotated');
  });

  // --------------------------------------------------------------------------
  // TC-24: Repeated recovery scans do not release uncertain reservations
  // --------------------------------------------------------------------------
  await test('TC-24: Repeated recovery scans do not release uncertain reservations', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-24', { monthlyMinuteLimit: 60 });

    const now = Date.now();
    const res = await service.reserveQuota({
      userId: 'user-24',
      reservationId: 'res-24',
      estimatedMinutes: 10,
      now
    });
    await service.startInference({
      userId: 'user-24',
      reservationId: 'res-24',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now
    });

    await service.reapExpiredReservations({ now: now + 5000 });

    const scan2 = await service.reapExpiredReservations({ now: now + 10000 });
    assert.strictEqual(scan2.reclaimedCount, 0);
    assert.strictEqual(scan2.recoveryRequiredCount, 0);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-24');
    assert.strictEqual(user?.transcriptionReservedMinutes, 10, 'Still safely held');
  });

  // --------------------------------------------------------------------------
  // TC-25: Old worker cannot heartbeat after fencing changes in recovery
  // --------------------------------------------------------------------------
  await test('TC-25: Old worker cannot heartbeat after fencing changes in recovery', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-25', { monthlyMinuteLimit: 60 });

    const now = Date.now();
    const res = await service.reserveQuota({
      userId: 'user-25',
      reservationId: 'res-25',
      estimatedMinutes: 10,
      now
    });
    await service.startInference({
      userId: 'user-25',
      reservationId: 'res-25',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now
    });

    await service.reapExpiredReservations({ now: now + 5000 });

    const badHb = await service.heartbeatQuota({
      userId: 'user-25',
      reservationId: 'res-25',
      operationId: res.operationId!,
      now: now + 6000
    });

    assert.strictEqual(badHb.success, false);
    assert.strictEqual(badHb.errorCode, 'STALE_OPERATION_ID');
  });

  // --------------------------------------------------------------------------
  // TC-26: Old worker cannot settle after fencing changes in recovery
  // --------------------------------------------------------------------------
  await test('TC-26: Old worker cannot settle after fencing changes in recovery', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-26', { monthlyMinuteLimit: 60 });

    const now = Date.now();
    const res = await service.reserveQuota({
      userId: 'user-26',
      reservationId: 'res-26',
      estimatedMinutes: 10,
      now
    });
    await service.startInference({
      userId: 'user-26',
      reservationId: 'res-26',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now
    });

    await service.reapExpiredReservations({ now: now + 5000 });

    const badSettle = await service.settleQuota({
      userId: 'user-26',
      reservationId: 'res-26',
      operationId: res.operationId!,
      actualMinutes: 10,
      now: now + 6000
    });

    assert.strictEqual(badSettle.success, false);
    assert.strictEqual(badSettle.errorCode, 'RESERVATION_IN_RECOVERY');

    const user = db.getDocDirect(USERS_COLLECTION, 'user-26');
    assert.strictEqual(user?.monthlyMinutesUsed, 0, 'No debit committed');
  });

  // --------------------------------------------------------------------------
  // TC-27: Recovery of one user reservation cannot affect another user aggregate
  // --------------------------------------------------------------------------
  await test('TC-27: Recovery of one user reservation cannot affect another user aggregate', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-27a', { monthlyMinuteLimit: 60 });
    setupUser(db, 'user-27b', { monthlyMinuteLimit: 60 });

    const now = Date.now();
    await service.reserveQuota({
      userId: 'user-27a',
      reservationId: 'res-shared-name',
      estimatedMinutes: 15,
      leaseDurationMs: 1000,
      now
    });

    await service.reserveQuota({
      userId: 'user-27b',
      reservationId: 'res-shared-name',
      estimatedMinutes: 20,
      leaseDurationMs: 600000,
      now
    });

    const reap = await service.reapExpiredReservations({ now: now + 5000 });
    assert.strictEqual(reap.reclaimedCount, 1);

    const userA = db.getDocDirect(USERS_COLLECTION, 'user-27a');
    const userB = db.getDocDirect(USERS_COLLECTION, 'user-27b');

    assert.strictEqual(userA?.transcriptionReservedMinutes, 0, 'User A aggregate restored');
    assert.strictEqual(userB?.transcriptionReservedMinutes, 20, 'User B aggregate untouched');
  });

  // --------------------------------------------------------------------------
  // TC-28: Repeated pre-inference reclamation does not decrement twice
  // --------------------------------------------------------------------------
  await test('TC-28: Repeated pre-inference reclamation does not decrement twice', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-28', { monthlyMinuteLimit: 60 });

    const now = Date.now();
    await service.reserveQuota({
      userId: 'user-28',
      reservationId: 'res-28',
      estimatedMinutes: 10,
      leaseDurationMs: 1000,
      now
    });

    const reap1 = await service.reapExpiredReservations({ now: now + 5000 });
    const reap2 = await service.reapExpiredReservations({ now: now + 6000 });

    assert.strictEqual(reap1.reclaimedCount, 1);
    assert.strictEqual(reap2.reclaimedCount, 0);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-28');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0, 'Cannot become negative');
  });

  // --------------------------------------------------------------------------
  // TC-29: Billing-period snapshot is preserved upon reservation
  // --------------------------------------------------------------------------
  await test('TC-29: Billing-period snapshot is preserved upon reservation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-29', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      subscriptionStartDate: '2026-11-05T10:00:00.000Z',
      nextRefreshDate: '2026-12-05T10:00:00.000Z',
      billingCycle: 'yearly'
    });

    const res = await service.reserveQuota({
      userId: 'user-29',
      reservationId: 'res-29',
      estimatedMinutes: 30
    });

    assert.strictEqual(res.success, true);
    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, res.reservationKey);

    assert.ok(record?.billingPeriodSnapshot);
    assert.strictEqual(record.billingPeriodSnapshot.plan, 'pro');
    assert.strictEqual(record.billingPeriodSnapshot.subscriptionStartDate, '2026-11-05T10:00:00.000Z');
    assert.strictEqual(record.billingPeriodSnapshot.nextRefreshDate, '2026-12-05T10:00:00.000Z');
    assert.strictEqual(record.billingPeriodSnapshot.billingCycle, 'yearly');
    assert.strictEqual(record.billingPeriodSnapshot.monthlyMinuteLimit, 1200);
  });

  // --------------------------------------------------------------------------
  // TC-30: Settlement across a billing-period change returns documented outcome
  // --------------------------------------------------------------------------
  await test('TC-30: Settlement across a billing-period change returns documented outcome', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-30', {
      monthlyMinuteLimit: 60,
      subscriptionStartDate: '2026-10-01T00:00:00.000Z',
      nextRefreshDate: '2026-11-01T00:00:00.000Z'
    });

    const res = await service.reserveQuota({
      userId: 'user-30',
      reservationId: 'res-30',
      estimatedMinutes: 10
    });

    setupUser(db, 'user-30', {
      monthlyMinutesUsed: 0,
      subscriptionStartDate: '2026-11-01T00:00:00.000Z',
      nextRefreshDate: '2026-12-01T00:00:00.000Z',
      transcriptionReservedMinutes: 10
    });

    const strictSettle = await service.settleQuota({
      userId: 'user-30',
      reservationId: 'res-30',
      operationId: res.operationId!,
      actualMinutes: 10,
      allowCrossBillingPeriodSettlement: false
    });

    assert.strictEqual(strictSettle.success, false);
    assert.strictEqual(strictSettle.errorCode, 'BILLING_PERIOD_CHANGED');
    assert.strictEqual(strictSettle.billingPeriodReconciliationRequired, true);

    const normalSettle = await service.settleQuota({
      userId: 'user-30',
      reservationId: 'res-30',
      operationId: res.operationId!,
      actualMinutes: 10
    });

    assert.strictEqual(normalSettle.success, true);
    assert.strictEqual(normalSettle.billingPeriodRolloverDetected, true);
    assert.ok(normalSettle.reconciliationMessage);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-30');
    assert.strictEqual(user?.monthlyMinutesUsed, 10);
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-31: Paginated recovery scan handles more than one page
  // --------------------------------------------------------------------------
  await test('TC-31: Paginated recovery scan handles more than one page', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);

    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      const uid = `page-user-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      await service.reserveQuota({
        userId: uid,
        reservationId: `job-${i}`,
        estimatedMinutes: 5,
        leaseDurationMs: 1000,
        now
      });
    }

    const page1 = await service.reapExpiredReservations({
      pageSize: 2,
      now: now + 5000
    });

    assert.strictEqual(page1.scannedCount, 2);
    assert.strictEqual(page1.reclaimedCount, 2);
    assert.ok(page1.nextPageToken);

    const page2 = await service.reapExpiredReservations({
      pageSize: 2,
      startAfterKey: page1.nextPageToken,
      now: now + 5000
    });

    assert.strictEqual(page2.scannedCount, 2);
    assert.strictEqual(page2.reclaimedCount, 2);
    assert.ok(page2.nextPageToken);

    const page3 = await service.reapExpiredReservations({
      pageSize: 2,
      startAfterKey: page2.nextPageToken,
      now: now + 5000
    });

    assert.strictEqual(page3.scannedCount, 1);
    assert.strictEqual(page3.reclaimedCount, 1);
    assert.strictEqual(page3.nextPageToken, undefined);
  });

  // --------------------------------------------------------------------------
  // TC-32: Invalid or malformed identifiers and lease parameters fail safely
  // --------------------------------------------------------------------------
  await test('TC-32: Invalid or malformed identifiers and lease parameters fail safely', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);

    assert.throws(() => validateIdentifier('', 'userId'), (err: any) => err.code === 'INVALID_IDENTIFIER');
    assert.throws(() => validateIdentifier('   ', 'reservationId'), (err: any) => err.code === 'INVALID_IDENTIFIER');
    assert.throws(() => deriveQuotaReservationKey(' ', 'res-1'), (err: any) => err.code === 'INVALID_IDENTIFIER');

    await assert.rejects(
      async () => {
        await service.reserveQuota({
          userId: '',
          reservationId: 'res',
          estimatedMinutes: 10
        });
      },
      (err: any) => err.code === 'INVALID_IDENTIFIER'
    );
  });

  // --------------------------------------------------------------------------
  // TC-33: More than two pages of mixed terminal and expired records
  // --------------------------------------------------------------------------
  await test('TC-33: More than two pages of mixed terminal and expired records', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    // 7 expired records
    for (let i = 1; i <= 7; i++) {
      const uid = `mix-user-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      await service.reserveQuota({
        userId: uid,
        reservationId: `active-job-${i}`,
        estimatedMinutes: 5,
        leaseDurationMs: 1000,
        now: now - 5000
      });
    }

    // 10 terminal records (5 settled, 5 released)
    for (let i = 1; i <= 5; i++) {
      const uid = `term-settled-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      const res = await service.reserveQuota({
        userId: uid,
        reservationId: `settled-job-${i}`,
        estimatedMinutes: 5,
        leaseDurationMs: 1000,
        now: now - 5000
      });
      await service.startInference({
        userId: uid,
        reservationId: `settled-job-${i}`,
        operationId: res.operationId!,
        now: now - 4000
      });
      await service.settleQuota({
        userId: uid,
        reservationId: `settled-job-${i}`,
        operationId: res.operationId!,
        actualMinutes: 5,
        now: now - 3000
      });
    }

    for (let i = 1; i <= 5; i++) {
      const uid = `term-released-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      const res = await service.reserveQuota({
        userId: uid,
        reservationId: `released-job-${i}`,
        estimatedMinutes: 5,
        leaseDurationMs: 1000,
        now: now - 5000
      });
      await service.releaseQuota({
        userId: uid,
        reservationId: `released-job-${i}`,
        operationId: res.operationId!,
        now: now - 4000
      });
    }

    // Scavenge with pageSize = 3
    const p1 = await service.reapExpiredReservations({ pageSize: 3, now });
    assert.strictEqual(p1.scannedCount, 3);
    assert.strictEqual(p1.reclaimedCount, 3);
    assert.ok(p1.nextPageToken);

    const p2 = await service.reapExpiredReservations({ pageSize: 3, pageToken: p1.nextPageToken, now });
    assert.strictEqual(p2.scannedCount, 3);
    assert.strictEqual(p2.reclaimedCount, 3);
    assert.ok(p2.nextPageToken);

    const p3 = await service.reapExpiredReservations({ pageSize: 3, pageToken: p2.nextPageToken, now });
    assert.strictEqual(p3.scannedCount, 1);
    assert.strictEqual(p3.reclaimedCount, 1);
    assert.strictEqual(p3.nextPageToken, undefined);

    const totalReaped = p1.reclaimedCount + p2.reclaimedCount + p3.reclaimedCount;
    assert.strictEqual(totalReaped, 7);
  });

  // --------------------------------------------------------------------------
  // TC-34: Terminal records do not consume the eligible result limit
  // --------------------------------------------------------------------------
  await test('TC-34: Terminal records do not consume the eligible result limit', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    // 15 terminal records inserted first
    for (let i = 1; i <= 15; i++) {
      const uid = `term-user-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      const res = await service.reserveQuota({
        userId: uid,
        reservationId: `term-${i}`,
        estimatedMinutes: 2,
        leaseDurationMs: 1000,
        now: now - 10000
      });
      await service.releaseQuota({
        userId: uid,
        reservationId: `term-${i}`,
        operationId: res.operationId!,
        now: now - 9000
      });
    }

    // 5 expired active records
    for (let i = 1; i <= 5; i++) {
      const uid = `active-user-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      await service.reserveQuota({
        userId: uid,
        reservationId: `active-${i}`,
        estimatedMinutes: 4,
        leaseDurationMs: 1000,
        now: now - 5000
      });
    }

    // Request pageSize: 5. Server-side filter on status must bypass terminal records entirely
    const res = await service.reapExpiredReservations({ pageSize: 5, now });
    assert.strictEqual(res.scannedCount, 5);
    assert.strictEqual(res.reclaimedCount, 5);

    // Follow-up request with cursor proves no more active records exist
    const res2 = await service.reapExpiredReservations({ pageSize: 5, pageToken: res.nextPageToken, now });
    assert.strictEqual(res2.scannedCount, 0);
    assert.strictEqual(res2.nextPageToken, undefined);
  });

  // --------------------------------------------------------------------------
  // TC-35: Stable ordering when lease timestamps match
  // --------------------------------------------------------------------------
  await test('TC-35: Stable ordering when lease timestamps match', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const fixedLeaseExpiresAt = 1700000000000;
    const now = fixedLeaseExpiresAt + 10000;

    // Create 4 records with identical leaseExpiresAt
    const jobNames = ['job-delta', 'job-bravo', 'job-alpha', 'job-charlie'];
    for (const name of jobNames) {
      const uid = 'stable-user';
      if (!db.getDocDirect(USERS_COLLECTION, uid)) {
        setupUser(db, uid, { monthlyMinuteLimit: 100, transcriptionReservedMinutes: 20 });
      }
      const key = deriveQuotaReservationKey(uid, name);
      db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
        reservationKey: key,
        reservationId: name,
        userId: uid,
        estimatedMinutes: 5,
        status: 'reserved',
        leaseExpiresAt: fixedLeaseExpiresAt,
        operationId: 'op-' + name,
        createdAt: new Date().toISOString()
      });
    }

    const res = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(res.scannedCount, 4);
    assert.strictEqual(res.reclaimedCount, 4);

    // Verify ordering by __name__ (alphabetical tie-breaker)
    const processedKeys = res.actions.map(a => a.reservationKey);
    const sortedKeys = [...processedKeys].sort((a, b) => a.localeCompare(b));
    assert.deepStrictEqual(processedKeys, sortedKeys);
  });

  // --------------------------------------------------------------------------
  // TC-36: Cursor pagination does not repeat or skip eligible records
  // --------------------------------------------------------------------------
  await test('TC-36: Cursor pagination does not repeat or skip eligible records', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const fixedLeaseExpiresAt = 1700000000000;
    const now = fixedLeaseExpiresAt + 10000;

    setupUser(db, 'paged-user', { monthlyMinuteLimit: 100, transcriptionReservedMinutes: 30 });
    const keys: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const resId = `item-${i.toString().padStart(2, '0')}`;
      const key = deriveQuotaReservationKey('paged-user', resId);
      keys.push(key);
      db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
        reservationKey: key,
        reservationId: resId,
        userId: 'paged-user',
        estimatedMinutes: 5,
        status: 'reserved',
        leaseExpiresAt: fixedLeaseExpiresAt,
        operationId: 'op-' + resId,
        createdAt: new Date().toISOString()
      });
    }

    const seenKeys: string[] = [];
    let token: string | undefined = undefined;

    for (let page = 1; page <= 3; page++) {
      const result = await service.reapExpiredReservations({
        pageSize: 2,
        pageToken: token,
        now
      });
      assert.strictEqual(result.scannedCount, 2);
      for (const a of result.actions) {
        seenKeys.push(a.reservationKey);
      }
      token = result.nextPageToken;
    }

    assert.strictEqual(seenKeys.length, 6);
    // Ensure all 6 distinct keys were processed with zero duplicates
    assert.deepStrictEqual(seenKeys.sort(), keys.sort());

    // 4th page confirms exhausted
    const page4 = await service.reapExpiredReservations({ pageSize: 2, pageToken: token, now });
    assert.strictEqual(page4.scannedCount, 0);
    assert.strictEqual(page4.nextPageToken, undefined);
  });

  // --------------------------------------------------------------------------
  // TC-37: A lease renewed after candidate retrieval is not reclaimed
  // --------------------------------------------------------------------------
  await test('TC-37: A lease renewed after candidate retrieval is not reclaimed', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'renew-user', { monthlyMinuteLimit: 60 });
    await service.reserveQuota({
      userId: 'renew-user',
      reservationId: 'renew-res',
      estimatedMinutes: 10,
      leaseDurationMs: 1000,
      now: now - 2000
    });

    const userBefore = db.getDocDirect(USERS_COLLECTION, 'renew-user');
    assert.strictEqual(userBefore?.transcriptionReservedMinutes, 10);

    // Simulate concurrent worker extending lease right before transaction re-check
    db.onBeforeTransaction = () => {
      const resKey = deriveQuotaReservationKey('renew-user', 'renew-res');
      const doc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey);
      if (doc) {
        doc.leaseExpiresAt = now + 60000; // Renewed!
        db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey, doc);
      }
    };

    const reapResult = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(reapResult.reclaimedCount, 0);
    assert.strictEqual(reapResult.skippedCount, 1);
    assert.ok(reapResult.diagnostics.some(d => d.code === 'LEASE_EXTENDED_SKIPPED'));

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'renew-user');
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 10); // Quota preserved
  });

  // --------------------------------------------------------------------------
  // TC-38: A reservation settled after candidate retrieval is not reclaimed
  // --------------------------------------------------------------------------
  await test('TC-38: A reservation settled after candidate retrieval is not reclaimed', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'settle-race-user', { monthlyMinuteLimit: 60 });
    await service.reserveQuota({
      userId: 'settle-race-user',
      reservationId: 'settle-res',
      estimatedMinutes: 10,
      leaseDurationMs: 1000,
      now: now - 3000
    });

    // Simulate worker settling reservation concurrently right before transaction re-check
    db.onBeforeTransaction = () => {
      const resKey = deriveQuotaReservationKey('settle-race-user', 'settle-res');
      const doc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey);
      if (doc) {
        doc.status = 'settled';
        doc.settledMinutes = 10;
        db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey, doc);
      }
      const userDoc = db.getDocDirect(USERS_COLLECTION, 'settle-race-user');
      if (userDoc) {
        userDoc.monthlyMinutesUsed = 10;
        userDoc.transcriptionReservedMinutes = 0;
        db.setDocDirect(USERS_COLLECTION, 'settle-race-user', userDoc);
      }
    };

    const reapResult = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(reapResult.reclaimedCount, 0);
    assert.strictEqual(reapResult.skippedCount, 1);
    assert.ok(reapResult.diagnostics.some(d => d.code === 'TERMINAL_STATE_SKIPPED'));

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'settle-race-user');
    assert.strictEqual(userAfter?.monthlyMinutesUsed, 10);
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-39: A malformed lease timestamp does not corrupt other users quota
  // --------------------------------------------------------------------------
  await test('TC-39: A malformed lease timestamp does not corrupt other users quota', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'valid-user-39', { monthlyMinuteLimit: 60 });
    await service.reserveQuota({
      userId: 'valid-user-39',
      reservationId: 'valid-res',
      estimatedMinutes: 8,
      leaseDurationMs: 1000,
      now: now - 5000
    });

    // Malformed reservation record with null timestamp
    const corruptKey = deriveQuotaReservationKey('corrupt-user', 'corrupt-res');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, corruptKey, {
      reservationKey: corruptKey,
      reservationId: 'corrupt-res',
      userId: 'corrupt-user',
      estimatedMinutes: 10,
      status: 'reserved',
      leaseExpiresAt: null, // Malformed!
      operationId: 'op-corrupt',
      createdAt: new Date().toISOString()
    });

    const result = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(result.reclaimedCount, 1); // Valid record reaped
    assert.strictEqual(result.skippedCount, 1); // Corrupt record skipped
    assert.ok(result.diagnostics.some(d => d.code === 'MALFORMED_TIMESTAMP'));

    const validUser = db.getDocDirect(USERS_COLLECTION, 'valid-user-39');
    assert.strictEqual(validUser?.transcriptionReservedMinutes, 0); // Correctly decremented
  });

  // --------------------------------------------------------------------------
  // TC-40: Missing user documents are reported safely
  // --------------------------------------------------------------------------
  await test('TC-40: Missing user documents are reported safely', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    // Create orphaned reservation without corresponding users document
    const orphanKey = deriveQuotaReservationKey('ghost-user', 'orphan-res');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, orphanKey, {
      reservationKey: orphanKey,
      reservationId: 'orphan-res',
      userId: 'ghost-user',
      estimatedMinutes: 5,
      status: 'reserved',
      leaseExpiresAt: now - 5000,
      operationId: 'op-ghost',
      createdAt: new Date().toISOString()
    });

    const result = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(result.reclaimedCount, 1);
    assert.ok(result.diagnostics.some(d => d.code === 'MISSING_USER_DOCUMENT'));

    const orphanRes = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, orphanKey);
    assert.strictEqual(orphanRes?.status, 'released');
    assert.strictEqual(orphanRes?.releaseReason, 'PRE_INFERENCE_LEASE_EXPIRED_ORPHAN');
  });

  // --------------------------------------------------------------------------
  // TC-41: Multiple scavenger instances process overlapping pages without double release
  // --------------------------------------------------------------------------
  await test('TC-41: Multiple scavenger instances process overlapping pages without double release', async () => {
    const db = new MockFirestoreDb();
    const service1 = new TranscriptionQuotaService(db);
    const service2 = new TranscriptionQuotaService(db);
    const now = Date.now();

    for (let i = 1; i <= 5; i++) {
      const uid = `overlap-user-${i}`;
      setupUser(db, uid, { monthlyMinuteLimit: 60 });
      await service1.reserveQuota({
        userId: uid,
        reservationId: `overlap-job-${i}`,
        estimatedMinutes: 10,
        leaseDurationMs: 1000,
        now: now - 3000
      });
    }

    // Run two scavenger instances concurrently over the exact same page
    const [res1, res2] = await Promise.all([
      service1.reapExpiredReservations({ pageSize: 10, now }),
      service2.reapExpiredReservations({ pageSize: 10, now })
    ]);

    const totalReclaimed = res1.reclaimedCount + res2.reclaimedCount;
    assert.strictEqual(totalReclaimed, 5);

    // Verify all 5 users have exactly 0 reserved minutes (no double-decrement or negative balances)
    for (let i = 1; i <= 5; i++) {
      const u = db.getDocDirect(USERS_COLLECTION, `overlap-user-${i}`);
      assert.strictEqual(u?.transcriptionReservedMinutes, 0);
    }
  });

  // --------------------------------------------------------------------------
  // TC-42: Query page size remains bounded
  // --------------------------------------------------------------------------
  await test('TC-42: Query page size remains bounded', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'bound-user', { monthlyMinuteLimit: 100 });
    for (let i = 1; i <= 3; i++) {
      await service.reserveQuota({
        userId: 'bound-user',
        reservationId: `bound-job-${i}`,
        estimatedMinutes: 5,
        leaseDurationMs: 1000,
        now: now - 3000
      });
    }

    // PageSize -10 should be clamped to 1
    const pNegative = await service.reapExpiredReservations({ pageSize: -10, now });
    assert.strictEqual(pNegative.scannedCount, 1);

    // PageSize 0 should be clamped to 1
    const pZero = await service.reapExpiredReservations({ pageSize: 0, now });
    assert.strictEqual(pZero.scannedCount, 1);
  });

  // ==========================================================================
  // Step 2.5Y Tests: Immutable Inference Identity & Fencing Foundation
  // (TC-43 to TC-51)
  // ==========================================================================

  // --------------------------------------------------------------------------
  // TC-43: startInference() creates and persists an inference identity
  // --------------------------------------------------------------------------
  await test('TC-43: startInference() creates and persists an inference identity', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-43', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const reserveRes = await service.reserveQuota({
      userId: 'user-43',
      reservationId: 'res-43',
      estimatedMinutes: 10,
      now
    });
    assert.strictEqual(reserveRes.success, true);

    const startRes = await service.startInference({
      userId: 'user-43',
      reservationId: 'res-43',
      operationId: reserveRes.operationId!,
      now
    });

    assert.strictEqual(startRes.success, true);
    assert.strictEqual(startRes.alreadyStarted, false);
    assert.ok(startRes.inferenceOperationId, 'startInference returns inferenceOperationId');
    assert.strictEqual(typeof startRes.inferenceOperationId, 'string');
    assert.ok(startRes.inferenceOperationId.length > 0);

    const docKey = deriveQuotaReservationKey('user-43', 'res-43');
    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.strictEqual(record?.status, 'inference_in_flight');
    assert.strictEqual(record?.inferenceOperationId, startRes.inferenceOperationId);
    assert.strictEqual(record?.operationId, reserveRes.operationId);
  });

  // --------------------------------------------------------------------------
  // TC-44: Repeated startInference() calls return the same inferenceOperationId without replacement
  // --------------------------------------------------------------------------
  await test('TC-44: Repeated startInference() calls return the same inferenceOperationId without replacement', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-44', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const reserveRes = await service.reserveQuota({
      userId: 'user-44',
      reservationId: 'res-44',
      estimatedMinutes: 10,
      now
    });

    const startRes1 = await service.startInference({
      userId: 'user-44',
      reservationId: 'res-44',
      operationId: reserveRes.operationId!,
      now
    });
    assert.strictEqual(startRes1.success, true);
    const originalInfId = startRes1.inferenceOperationId;
    assert.ok(originalInfId);

    // Call startInference again with the same operation token
    const startRes2 = await service.startInference({
      userId: 'user-44',
      reservationId: 'res-44',
      operationId: reserveRes.operationId!,
      now: now + 1000
    });

    assert.strictEqual(startRes2.success, true);
    assert.strictEqual(startRes2.alreadyStarted, true);
    assert.strictEqual(startRes2.inferenceOperationId, originalInfId, 'Identity must match original');

    const docKey = deriveQuotaReservationKey('user-44', 'res-44');
    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.strictEqual(record?.inferenceOperationId, originalInfId, 'Persisted identity must remain intact');
  });

  // --------------------------------------------------------------------------
  // TC-45: Scavenger lease rotation changes operationId but preserves inferenceOperationId
  // --------------------------------------------------------------------------
  await test('TC-45: Scavenger lease rotation changes operationId but preserves inferenceOperationId', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-45', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const reserveRes = await service.reserveQuota({
      userId: 'user-45',
      reservationId: 'res-45',
      estimatedMinutes: 10,
      now
    });

    const startRes = await service.startInference({
      userId: 'user-45',
      reservationId: 'res-45',
      operationId: reserveRes.operationId!,
      leaseDurationMs: 2000,
      now
    });
    const originalInfId = startRes.inferenceOperationId;
    assert.ok(originalInfId);

    // Reap expired in-flight reservation
    const reapRes = await service.reapExpiredReservations({ now: now + 5000 });
    assert.strictEqual(reapRes.recoveryRequiredCount, 1);
    assert.strictEqual(reapRes.actions.length, 1);
    assert.strictEqual(reapRes.actions[0].action, 'marked_recovery_required');
    assert.strictEqual(reapRes.actions[0].inferenceOperationId, originalInfId, 'Receipt action includes inferenceOperationId');

    const docKey = deriveQuotaReservationKey('user-45', 'res-45');
    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.strictEqual(record?.status, 'recovery_required');
    assert.notStrictEqual(record?.operationId, reserveRes.operationId, 'operationId must be rotated');
    assert.strictEqual(record?.inferenceOperationId, originalInfId, 'inferenceOperationId must be preserved');
    assert.strictEqual(record?.recoveryGeneration, 1, 'First recovery generation is 1');
  });

  // --------------------------------------------------------------------------
  // TC-46: Multiple recovery rotations preserve inferenceOperationId and increment recoveryGeneration
  // --------------------------------------------------------------------------
  await test('TC-46: Multiple recovery rotations preserve inferenceOperationId and increment recoveryGeneration', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-46', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const reserveRes = await service.reserveQuota({
      userId: 'user-46',
      reservationId: 'res-46',
      estimatedMinutes: 10,
      now
    });

    const startRes = await service.startInference({
      userId: 'user-46',
      reservationId: 'res-46',
      operationId: reserveRes.operationId!,
      leaseDurationMs: 1000,
      now
    });
    const originalInfId = startRes.inferenceOperationId;
    assert.ok(originalInfId);

    // First recovery rotation
    const reap1 = await service.reapExpiredReservations({ now: now + 3000 });
    assert.strictEqual(reap1.recoveryRequiredCount, 1);

    const docKey = deriveQuotaReservationKey('user-46', 'res-46');
    const doc1 = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    const token1 = doc1?.operationId;
    assert.strictEqual(doc1?.recoveryGeneration, 1);
    assert.strictEqual(doc1?.inferenceOperationId, originalInfId);

    // Simulate reservation returning to inference_in_flight under recovery supervision with an expired lease
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey, {
      ...doc1,
      status: 'inference_in_flight',
      leaseExpiresAt: now + 4000
    });

    // Second recovery rotation
    const reap2 = await service.reapExpiredReservations({ now: now + 6000 });
    assert.strictEqual(reap2.recoveryRequiredCount, 1);

    const doc2 = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    const token2 = doc2?.operationId;
    assert.notStrictEqual(token2, token1, 'Token must rotate on each recovery transition');
    assert.strictEqual(doc2?.recoveryGeneration, 2, 'Generation increments to 2');
    assert.strictEqual(doc2?.inferenceOperationId, originalInfId, 'Identity still preserved');

    // Simulate a third rotation
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey, {
      ...doc2,
      status: 'inference_in_flight',
      leaseExpiresAt: now + 7000
    });

    const reap3 = await service.reapExpiredReservations({ now: now + 9000 });
    assert.strictEqual(reap3.recoveryRequiredCount, 1);

    const doc3 = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.notStrictEqual(doc3?.operationId, token2);
    assert.strictEqual(doc3?.recoveryGeneration, 3, 'Generation increments to 3');
    assert.strictEqual(doc3?.inferenceOperationId, originalInfId, 'Identity immutable across generations');
  });

  // --------------------------------------------------------------------------
  // TC-47: Stale worker token cannot settle or release after scavenger rotation
  // --------------------------------------------------------------------------
  await test('TC-47: Stale worker token cannot settle or release after scavenger rotation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-47', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const reserveRes = await service.reserveQuota({
      userId: 'user-47',
      reservationId: 'res-47',
      estimatedMinutes: 10,
      now
    });
    const staleWorkerToken = reserveRes.operationId!;

    await service.startInference({
      userId: 'user-47',
      reservationId: 'res-47',
      operationId: staleWorkerToken,
      leaseDurationMs: 1000,
      now
    });

    // Scavenger expires and rotates fencing token
    await service.reapExpiredReservations({ now: now + 3000 });

    // Stale worker attempts settlement
    const badSettle = await service.settleQuota({
      userId: 'user-47',
      reservationId: 'res-47',
      operationId: staleWorkerToken,
      actualMinutes: 10,
      now: now + 4000
    });
    assert.strictEqual(badSettle.success, false);
    assert.strictEqual(badSettle.errorCode, 'RESERVATION_IN_RECOVERY');

    // Stale worker attempts release
    const badRelease = await service.releaseQuota({
      userId: 'user-47',
      reservationId: 'res-47',
      operationId: staleWorkerToken,
      now: now + 4000
    });
    assert.strictEqual(badRelease.success, false);
    assert.strictEqual(badRelease.errorCode, 'STALE_OPERATION_ID');

    // Confirm user quota and reservation state were not modified by stale attempts
    const user = db.getDocDirect(USERS_COLLECTION, 'user-47');
    assert.strictEqual(user?.monthlyMinutesUsed, 0);
    assert.strictEqual(user?.transcriptionReservedMinutes, 10, 'Quota safely held in recovery');

    const docKey = deriveQuotaReservationKey('user-47', 'res-47');
    const record = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.strictEqual(record?.status, 'recovery_required');
  });

  // --------------------------------------------------------------------------
  // TC-48: Stale worker token cannot heartbeat after scavenger rotation
  // --------------------------------------------------------------------------
  await test('TC-48: Stale worker token cannot heartbeat after scavenger rotation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-48', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const reserveRes = await service.reserveQuota({
      userId: 'user-48',
      reservationId: 'res-48',
      estimatedMinutes: 10,
      now
    });
    const staleToken = reserveRes.operationId!;

    await service.startInference({
      userId: 'user-48',
      reservationId: 'res-48',
      operationId: staleToken,
      leaseDurationMs: 1000,
      now
    });

    await service.reapExpiredReservations({ now: now + 3000 });

    const badHb = await service.heartbeatQuota({
      userId: 'user-48',
      reservationId: 'res-48',
      operationId: staleToken,
      now: now + 4000
    });
    assert.strictEqual(badHb.success, false);
    assert.strictEqual(badHb.errorCode, 'STALE_OPERATION_ID');
  });

  // --------------------------------------------------------------------------
  // TC-49: Settled and released records retain inferenceOperationId
  // --------------------------------------------------------------------------
  await test('TC-49: Settled and released records retain inferenceOperationId', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-49', { monthlyMinuteLimit: 120 });
    const now = Date.now();

    // Part A: Settled path retains inferenceOperationId
    const resA = await service.reserveQuota({
      userId: 'user-49',
      reservationId: 'res-49-settle',
      estimatedMinutes: 10,
      now
    });
    const startA = await service.startInference({
      userId: 'user-49',
      reservationId: 'res-49-settle',
      operationId: resA.operationId!,
      now
    });
    const infIdA = startA.inferenceOperationId;
    assert.ok(infIdA);

    const settleRes = await service.settleQuota({
      userId: 'user-49',
      reservationId: 'res-49-settle',
      operationId: resA.operationId!,
      actualMinutes: 10,
      now
    });
    assert.strictEqual(settleRes.success, true);
    assert.strictEqual(settleRes.inferenceOperationId, infIdA, 'Settlement result includes inferenceOperationId');

    const keyA = deriveQuotaReservationKey('user-49', 'res-49-settle');
    const docA = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA);
    assert.strictEqual(docA?.status, 'settled');
    assert.strictEqual(docA?.inferenceOperationId, infIdA, 'Settled doc retains inferenceOperationId');

    // Idempotent settlement also returns inferenceOperationId
    const idempotentSettle = await service.settleQuota({
      userId: 'user-49',
      reservationId: 'res-49-settle',
      operationId: resA.operationId!,
      actualMinutes: 10,
      now
    });
    assert.strictEqual(idempotentSettle.success, true);
    assert.strictEqual(idempotentSettle.alreadySettled, true);
    assert.strictEqual(idempotentSettle.inferenceOperationId, infIdA);

    // Part B: Released path retains inferenceOperationId
    const resB = await service.reserveQuota({
      userId: 'user-49',
      reservationId: 'res-49-release',
      estimatedMinutes: 10,
      now
    });
    const startB = await service.startInference({
      userId: 'user-49',
      reservationId: 'res-49-release',
      operationId: resB.operationId!,
      now
    });
    const infIdB = startB.inferenceOperationId;
    assert.ok(infIdB);

    const releaseRes = await service.releaseQuota({
      userId: 'user-49',
      reservationId: 'res-49-release',
      operationId: resB.operationId!,
      now
    });
    assert.strictEqual(releaseRes.success, true);
    assert.strictEqual(releaseRes.inferenceOperationId, infIdB, 'Release result includes inferenceOperationId');

    const keyB = deriveQuotaReservationKey('user-49', 'res-49-release');
    const docB = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB);
    assert.strictEqual(docB?.status, 'released');
    assert.strictEqual(docB?.inferenceOperationId, infIdB, 'Released doc retains inferenceOperationId');

    // Idempotent release also returns inferenceOperationId
    const idempotentRelease = await service.releaseQuota({
      userId: 'user-49',
      reservationId: 'res-49-release',
      operationId: resB.operationId!,
      now
    });
    assert.strictEqual(idempotentRelease.success, true);
    assert.strictEqual(idempotentRelease.alreadyReleased, true);
    assert.strictEqual(idempotentRelease.inferenceOperationId, infIdB);
  });

  // --------------------------------------------------------------------------
  // TC-50: Pre-inference reservations remain compatible without inferenceOperationId
  // --------------------------------------------------------------------------
  await test('TC-50: Pre-inference reservations remain compatible without inferenceOperationId', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-50', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    // Reservation in pre-inference state
    const res = await service.reserveQuota({
      userId: 'user-50',
      reservationId: 'res-50',
      estimatedMinutes: 10,
      leaseDurationMs: 1000,
      now
    });
    assert.strictEqual(res.success, true);

    const docKey = deriveQuotaReservationKey('user-50', 'res-50');
    const preDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.strictEqual(preDoc?.status, 'reserved');
    assert.strictEqual(preDoc?.inferenceOperationId, undefined, 'Pre-inference record has no inferenceOperationId');
    assert.strictEqual(preDoc?.recoveryGeneration, undefined, 'Pre-inference record has no recoveryGeneration');

    // Pre-inference release before start
    const relRes = await service.releaseQuota({
      userId: 'user-50',
      reservationId: 'res-50',
      operationId: res.operationId!,
      now
    });
    assert.strictEqual(relRes.success, true);
    assert.strictEqual(relRes.inferenceOperationId, undefined);

    // Second reservation expired before inference and reclaimed by scavenger
    const resExpired = await service.reserveQuota({
      userId: 'user-50',
      reservationId: 'res-50-expired',
      estimatedMinutes: 15,
      leaseDurationMs: 1000,
      now
    });
    assert.strictEqual(resExpired.success, true);

    const reap = await service.reapExpiredReservations({ now: now + 5000 });
    assert.strictEqual(reap.reclaimedCount, 1);
    assert.strictEqual(reap.actions.length, 1);
    assert.strictEqual(reap.actions[0].action, 'reclaimed_pre_inference');
    assert.strictEqual(reap.actions[0].inferenceOperationId, undefined);

    const expiredDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey('user-50', 'res-50-expired'));
    assert.strictEqual(expiredDoc?.status, 'released');
    assert.strictEqual(expiredDoc?.inferenceOperationId, undefined);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-50');
    assert.strictEqual(user?.transcriptionReservedMinutes, 0, 'User quota fully restored');
  });

  // --------------------------------------------------------------------------
  // TC-51: Missing or malformed identity is safely rejected by validator without guessing a replacement
  // --------------------------------------------------------------------------
  await test('TC-51: Missing or malformed identity is safely rejected by validator without guessing a replacement', async () => {
    // Non-string values
    assert.throws(() => validateInferenceOperationId(null), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });
    assert.throws(() => validateInferenceOperationId(undefined), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });
    assert.throws(() => validateInferenceOperationId(12345), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });
    assert.throws(() => validateInferenceOperationId({}), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });

    // Empty or whitespace strings
    assert.throws(() => validateInferenceOperationId(''), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });
    assert.throws(() => validateInferenceOperationId('   '), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });

    // Length exceeded (>128 chars)
    const longString = 'a'.repeat(129);
    assert.throws(() => validateInferenceOperationId(longString), (err: any) => {
      return err instanceof QuotaValidationError && err.code === 'INVALID_INFERENCE_IDENTITY';
    });

    // Valid identifiers pass and are trimmed
    const validId = '44fc2099-89c2-4afc-a6d0-0762d5054988';
    assert.strictEqual(validateInferenceOperationId(validId), validId);
    assert.strictEqual(validateInferenceOperationId(`  ${validId}  `), validId);
  });

  // ==========================================================================
  // Step 2.5Z Tests: Fenced Late Completion Evidence Recording
  // (TC-52 to TC-66)
  // Authenticity: Unit & Transactional Simulation (In-Memory Mock)
  // ==========================================================================

  // --------------------------------------------------------------------------
  // TC-52: Late evidence accepted while status is inference_in_flight
  // --------------------------------------------------------------------------
  await test('TC-52: Late evidence accepted while status is inference_in_flight', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-52', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-52',
      reservationId: 'res-52',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-52',
      reservationId: 'res-52',
      operationId: res.operationId!,
      now
    });
    const infId = startRes.inferenceOperationId!;
    assert.ok(infId);

    const recordRes = await service.recordLateCompletionEvidence({
      userId: 'user-52',
      reservationId: 'res-52',
      inferenceOperationId: infId,
      audioDurationSeconds: 125.4,
      tokenUsage: { promptTokenCount: 150, candidatesTokenCount: 300, totalTokenCount: 450 },
      finishReason: 'STOP',
      now
    });

    assert.strictEqual(recordRes.success, true);
    assert.strictEqual(recordRes.alreadyRecorded, false);
    assert.strictEqual(recordRes.reservationId, 'res-52');
    assert.strictEqual(recordRes.inferenceOperationId, infId);
    assert.ok(recordRes.evidence);
    assert.strictEqual(recordRes.evidence?.billableMinutes, 3); // ceil(125.4 / 60) = 3
    assert.strictEqual(recordRes.evidence?.audioDurationSeconds, 125.4);
    assert.strictEqual(recordRes.evidence?.tokenUsage?.totalTokenCount, 450);
    assert.strictEqual(recordRes.evidence?.finishReason, 'STOP');

    const evidenceKey = deriveLateEvidenceKey('user-52', 'res-52');
    const storedEvidence = db.getDocDirect(QUOTA_LATE_EVIDENCE_COLLECTION, evidenceKey);
    assert.ok(storedEvidence);
    assert.strictEqual(storedEvidence?.schemaVersion, 1);
    assert.strictEqual(storedEvidence?.inferenceOperationId, infId);
    assert.strictEqual(storedEvidence?.billableMinutes, 3);
  });

  // --------------------------------------------------------------------------
  // TC-53: Late evidence accepted after transition to recovery_required
  // --------------------------------------------------------------------------
  await test('TC-53: Late evidence accepted after transition to recovery_required', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-53', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-53',
      reservationId: 'res-53',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-53',
      reservationId: 'res-53',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now
    });
    const infId = startRes.inferenceOperationId!;

    // Lease expires, scavenger marks recovery_required and rotates operationId
    await service.reapExpiredReservations({ now: now + 3000 });

    const reservationDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, deriveQuotaReservationKey('user-53', 'res-53'));
    assert.strictEqual(reservationDoc?.status, 'recovery_required');
    assert.notStrictEqual(reservationDoc?.operationId, res.operationId);

    // Stale worker submits late completion evidence using its immutable inferenceOperationId
    const recordRes = await service.recordLateCompletionEvidence({
      userId: 'user-53',
      reservationId: 'res-53',
      inferenceOperationId: infId,
      audioDurationSeconds: 180,
      now: now + 4000
    });

    assert.strictEqual(recordRes.success, true);
    assert.strictEqual(recordRes.alreadyRecorded, false);
    assert.strictEqual(recordRes.evidence?.billableMinutes, 3);

    const storedEvidence = db.getDocDirect(QUOTA_LATE_EVIDENCE_COLLECTION, deriveLateEvidenceKey('user-53', 'res-53'));
    assert.ok(storedEvidence);
    assert.strictEqual(storedEvidence?.inferenceOperationId, infId);
  });

  // --------------------------------------------------------------------------
  // TC-54: Immutable inference identity mismatch rejected
  // --------------------------------------------------------------------------
  await test('TC-54: Immutable inference identity mismatch rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-54', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-54',
      reservationId: 'res-54',
      estimatedMinutes: 10,
      now
    });
    await service.startInference({
      userId: 'user-54',
      reservationId: 'res-54',
      operationId: res.operationId!,
      now
    });

    // Attempt evidence submission with forged / different inferenceOperationId
    const badRes = await service.recordLateCompletionEvidence({
      userId: 'user-54',
      reservationId: 'res-54',
      inferenceOperationId: 'wrong-uuid-12345',
      audioDurationSeconds: 60,
      now
    });

    assert.strictEqual(badRes.success, false);
    assert.strictEqual(badRes.errorCode, 'INFERENCE_IDENTITY_MISMATCH');

    const stored = db.getDocDirect(QUOTA_LATE_EVIDENCE_COLLECTION, deriveLateEvidenceKey('user-54', 'res-54'));
    assert.strictEqual(stored, undefined, 'No evidence document created on mismatch');
  });

  // --------------------------------------------------------------------------
  // TC-55: User/reservation linkage mismatch rejected
  // --------------------------------------------------------------------------
  await test('TC-55: User/reservation linkage mismatch rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-55a', { monthlyMinuteLimit: 60 });
    setupUser(db, 'user-55b', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-55a',
      reservationId: 'res-55',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-55a',
      reservationId: 'res-55',
      operationId: res.operationId!,
      now
    });

    // Attacker submits with different user trying to claim user-55a's reservation ID
    const badRes = await service.recordLateCompletionEvidence({
      userId: 'user-55b',
      reservationId: 'res-55',
      inferenceOperationId: startRes.inferenceOperationId!,
      audioDurationSeconds: 60,
      now
    });
    assert.strictEqual(badRes.success, false);
    assert.strictEqual(badRes.errorCode, 'RESERVATION_NOT_FOUND');

    // Attacker supplies mismatched explicit reservationKey
    await assert.rejects(
      async () => {
        await service.recordLateCompletionEvidence({
          userId: 'user-55a',
          reservationId: 'res-55',
          reservationKey: 'user-55b_res-55',
          inferenceOperationId: startRes.inferenceOperationId!,
          audioDurationSeconds: 60,
          now
        });
      },
      (err: any) => err.code === 'INVALID_RESERVATION_KEY'
    );
  });

  // --------------------------------------------------------------------------
  // TC-56: Organization mismatch rejected where applicable
  // --------------------------------------------------------------------------
  await test('TC-56: Organization mismatch rejected where applicable', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-56', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-56',
      reservationId: 'res-56',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-56',
      reservationId: 'res-56',
      operationId: res.operationId!,
      now
    });

    // Inject authoritative organizationId on reservation
    const docKey = deriveQuotaReservationKey('user-56', 'res-56');
    const existingDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey, {
      ...existingDoc,
      organizationId: 'org-engineering'
    });

    // Submission with mismatched organizationId
    const badOrgRes = await service.recordLateCompletionEvidence({
      userId: 'user-56',
      reservationId: 'res-56',
      organizationId: 'org-marketing',
      inferenceOperationId: startRes.inferenceOperationId!,
      audioDurationSeconds: 60,
      now
    });
    assert.strictEqual(badOrgRes.success, false);
    assert.strictEqual(badOrgRes.errorCode, 'ORGANIZATION_MISMATCH');

    // Submission with matching organizationId succeeds
    const goodOrgRes = await service.recordLateCompletionEvidence({
      userId: 'user-56',
      reservationId: 'res-56',
      organizationId: 'org-engineering',
      inferenceOperationId: startRes.inferenceOperationId!,
      audioDurationSeconds: 60,
      now
    });
    assert.strictEqual(goodOrgRes.success, true);
    assert.strictEqual(goodOrgRes.evidence?.organizationId, 'org-engineering');
  });

  // --------------------------------------------------------------------------
  // TC-57: reserved state rejected
  // --------------------------------------------------------------------------
  await test('TC-57: reserved state rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-57', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    await service.reserveQuota({
      userId: 'user-57',
      reservationId: 'res-57',
      estimatedMinutes: 10,
      now
    });

    const res = await service.recordLateCompletionEvidence({
      userId: 'user-57',
      reservationId: 'res-57',
      inferenceOperationId: 'some-dummy-op-id',
      audioDurationSeconds: 60,
      now
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'INFERENCE_IDENTITY_MISMATCH'); // Pre-inference has undefined inferenceOperationId
  });

  // --------------------------------------------------------------------------
  // TC-58: settled state rejected
  // --------------------------------------------------------------------------
  await test('TC-58: settled state rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-58', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-58',
      reservationId: 'res-58',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-58',
      reservationId: 'res-58',
      operationId: res.operationId!,
      now
    });

    await service.settleQuota({
      userId: 'user-58',
      reservationId: 'res-58',
      operationId: res.operationId!,
      actualMinutes: 10,
      now
    });

    const lateRes = await service.recordLateCompletionEvidence({
      userId: 'user-58',
      reservationId: 'res-58',
      inferenceOperationId: startRes.inferenceOperationId!,
      audioDurationSeconds: 600,
      now: now + 1000
    });

    assert.strictEqual(lateRes.success, false);
    assert.strictEqual(lateRes.errorCode, 'RESERVATION_ALREADY_SETTLED');
  });

  // --------------------------------------------------------------------------
  // TC-59: released state rejected
  // --------------------------------------------------------------------------
  await test('TC-59: released state rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-59', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-59',
      reservationId: 'res-59',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-59',
      reservationId: 'res-59',
      operationId: res.operationId!,
      now
    });

    await service.releaseQuota({
      userId: 'user-59',
      reservationId: 'res-59',
      operationId: res.operationId!,
      now
    });

    const lateRes = await service.recordLateCompletionEvidence({
      userId: 'user-59',
      reservationId: 'res-59',
      inferenceOperationId: startRes.inferenceOperationId!,
      audioDurationSeconds: 600,
      now: now + 1000
    });

    assert.strictEqual(lateRes.success, false);
    assert.strictEqual(lateRes.errorCode, 'RESERVATION_ALREADY_RELEASED');
  });

  // --------------------------------------------------------------------------
  // TC-60: Identical duplicate is idempotent
  // --------------------------------------------------------------------------
  await test('TC-60: Identical duplicate is idempotent', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-60', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-60',
      reservationId: 'res-60',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-60',
      reservationId: 'res-60',
      operationId: res.operationId!,
      now
    });
    const infId = startRes.inferenceOperationId!;

    const first = await service.recordLateCompletionEvidence({
      userId: 'user-60',
      reservationId: 'res-60',
      inferenceOperationId: infId,
      audioDurationSeconds: 90.0,
      tokenUsage: { promptTokenCount: 100, candidatesTokenCount: 200, totalTokenCount: 300 },
      finishReason: 'STOP',
      now
    });
    assert.strictEqual(first.success, true);
    assert.strictEqual(first.alreadyRecorded, false);

    // Identical duplicate submission
    const second = await service.recordLateCompletionEvidence({
      userId: 'user-60',
      reservationId: 'res-60',
      inferenceOperationId: infId,
      audioDurationSeconds: 90.0,
      tokenUsage: { promptTokenCount: 100, candidatesTokenCount: 200, totalTokenCount: 300 },
      finishReason: 'STOP',
      now: now + 2000
    });
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.alreadyRecorded, true);
    assert.strictEqual(second.evidence?.recordedAt, first.evidence?.recordedAt, 'Timestamp preserved');
  });

  // --------------------------------------------------------------------------
  // TC-61: Conflicting duration is rejected
  // --------------------------------------------------------------------------
  await test('TC-61: Conflicting duration is rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-61', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-61',
      reservationId: 'res-61',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-61',
      reservationId: 'res-61',
      operationId: res.operationId!,
      now
    });
    const infId = startRes.inferenceOperationId!;

    await service.recordLateCompletionEvidence({
      userId: 'user-61',
      reservationId: 'res-61',
      inferenceOperationId: infId,
      audioDurationSeconds: 120.0,
      now
    });

    // Conflicting duration
    const conflict = await service.recordLateCompletionEvidence({
      userId: 'user-61',
      reservationId: 'res-61',
      inferenceOperationId: infId,
      audioDurationSeconds: 240.0,
      now: now + 1000
    });

    assert.strictEqual(conflict.success, false);
    assert.strictEqual(conflict.errorCode, 'CONFLICTING_LATE_EVIDENCE');
  });

  // --------------------------------------------------------------------------
  // TC-62: Conflicting token metadata or other authoritative evidence fields are rejected
  // --------------------------------------------------------------------------
  await test('TC-62: Conflicting token metadata or other authoritative evidence fields are rejected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-62', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-62',
      reservationId: 'res-62',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-62',
      reservationId: 'res-62',
      operationId: res.operationId!,
      now
    });
    const infId = startRes.inferenceOperationId!;

    await service.recordLateCompletionEvidence({
      userId: 'user-62',
      reservationId: 'res-62',
      inferenceOperationId: infId,
      audioDurationSeconds: 120.0,
      tokenUsage: { totalTokenCount: 500 },
      finishReason: 'STOP',
      now
    });

    // Conflicting token count
    const conflictTokens = await service.recordLateCompletionEvidence({
      userId: 'user-62',
      reservationId: 'res-62',
      inferenceOperationId: infId,
      audioDurationSeconds: 120.0,
      tokenUsage: { totalTokenCount: 999 },
      finishReason: 'STOP',
      now: now + 1000
    });
    assert.strictEqual(conflictTokens.success, false);
    assert.strictEqual(conflictTokens.errorCode, 'CONFLICTING_LATE_EVIDENCE');

    // Conflicting finish reason
    const conflictFinish = await service.recordLateCompletionEvidence({
      userId: 'user-62',
      reservationId: 'res-62',
      inferenceOperationId: infId,
      audioDurationSeconds: 120.0,
      tokenUsage: { totalTokenCount: 500 },
      finishReason: 'MAX_TOKENS',
      now: now + 2000
    });
    assert.strictEqual(conflictFinish.success, false);
    assert.strictEqual(conflictFinish.errorCode, 'CONFLICTING_LATE_EVIDENCE');
  });

  // --------------------------------------------------------------------------
  // TC-63: Invalid, negative, non-finite, or excessive duration is rejected
  // --------------------------------------------------------------------------
  await test('TC-63: Invalid, negative, non-finite, or excessive duration is rejected', async () => {
    // Validator tests
    assert.throws(() => validateAudioDurationSeconds(0), (err: any) => err.code === 'INVALID_AUDIO_DURATION');
    assert.throws(() => validateAudioDurationSeconds(-10), (err: any) => err.code === 'INVALID_AUDIO_DURATION');
    assert.throws(() => validateAudioDurationSeconds(NaN), (err: any) => err.code === 'INVALID_AUDIO_DURATION');
    assert.throws(() => validateAudioDurationSeconds(Infinity), (err: any) => err.code === 'INVALID_AUDIO_DURATION');
    assert.throws(() => validateAudioDurationSeconds('120'), (err: any) => err.code === 'INVALID_AUDIO_DURATION');
    assert.throws(() => validateAudioDurationSeconds(86401), (err: any) => err.code === 'EXCESSIVE_AUDIO_DURATION');
    assert.strictEqual(validateAudioDurationSeconds(125.4), 125.4);

    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-63', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-63',
      reservationId: 'res-63',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-63',
      reservationId: 'res-63',
      operationId: res.operationId!,
      now
    });

    await assert.rejects(
      async () => {
        await service.recordLateCompletionEvidence({
          userId: 'user-63',
          reservationId: 'res-63',
          inferenceOperationId: startRes.inferenceOperationId!,
          audioDurationSeconds: -50,
          now
        });
      },
      (err: any) => err.code === 'INVALID_AUDIO_DURATION'
    );
  });

  // --------------------------------------------------------------------------
  // TC-64: Evidence recording does not mutate user quota aggregates
  // --------------------------------------------------------------------------
  await test('TC-64: Evidence recording does not mutate user quota aggregates', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-64', {
      monthlyMinuteLimit: 120,
      monthlyMinutesUsed: 25,
      transcriptionReservedMinutes: 10,
      minuteTopupBalance: 15,
      extraMinutes: 15
    });
    const now = Date.now();

    // Manually create an in-flight reservation
    const docKey = deriveQuotaReservationKey('user-64', 'res-64');
    const infId = 'inf-uuid-64';
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey, {
      reservationId: 'res-64',
      userId: 'user-64',
      reservationKey: docKey,
      operationId: 'op-token-64',
      inferenceOperationId: infId,
      estimatedMinutes: 10,
      status: 'inference_in_flight',
      leaseExpiresAt: now + 50000,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString()
    });

    const recordRes = await service.recordLateCompletionEvidence({
      userId: 'user-64',
      reservationId: 'res-64',
      inferenceOperationId: infId,
      audioDurationSeconds: 300,
      now
    });
    assert.strictEqual(recordRes.success, true);

    // Verify user document in database is completely untouched
    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-64');
    assert.strictEqual(userDoc?.monthlyMinutesUsed, 25, 'monthlyMinutesUsed untouched');
    assert.strictEqual(userDoc?.transcriptionReservedMinutes, 10, 'transcriptionReservedMinutes untouched');
    assert.strictEqual(userDoc?.minuteTopupBalance, 15, 'topup untouched');
  });

  // --------------------------------------------------------------------------
  // TC-65: Evidence recording does not mutate reservation status, active token, or recovery generation
  // --------------------------------------------------------------------------
  await test('TC-65: Evidence recording does not mutate reservation status, active token, or recovery generation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-65', { monthlyMinuteLimit: 60 });
    const now = Date.now();

    const docKey = deriveQuotaReservationKey('user-65', 'res-65');
    const infId = 'inf-uuid-65';
    const activeToken = 'scavenger-rotated-token-65';
    const originalLease = now + 10000;

    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey, {
      reservationId: 'res-65',
      userId: 'user-65',
      reservationKey: docKey,
      operationId: activeToken,
      inferenceOperationId: infId,
      recoveryGeneration: 2,
      estimatedMinutes: 10,
      status: 'recovery_required',
      leaseExpiresAt: originalLease,
      createdAt: new Date(now - 20000).toISOString(),
      updatedAt: new Date(now - 10000).toISOString()
    });

    const recordRes = await service.recordLateCompletionEvidence({
      userId: 'user-65',
      reservationId: 'res-65',
      inferenceOperationId: infId,
      audioDurationSeconds: 240,
      now
    });
    assert.strictEqual(recordRes.success, true);

    const reservationAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, docKey);
    assert.strictEqual(reservationAfter?.status, 'recovery_required', 'status untouched');
    assert.strictEqual(reservationAfter?.operationId, activeToken, 'operationId untouched');
    assert.strictEqual(reservationAfter?.recoveryGeneration, 2, 'recoveryGeneration untouched');
    assert.strictEqual(reservationAfter?.leaseExpiresAt, originalLease, 'lease untouched');
    assert.strictEqual(reservationAfter?.inferenceOperationId, infId, 'inferenceOperationId untouched');
  });

  // --------------------------------------------------------------------------
  // TC-66: Normal settlement racing with evidence creation cannot create an invalid terminal-state result
  // (Mock Concurrency Simulation: Does not assert Firestore Cloud Emulator verification)
  // --------------------------------------------------------------------------
  await test('TC-66: Normal settlement racing with evidence creation cannot create an invalid terminal-state result (Mock Concurrency)', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-66', { monthlyMinuteLimit: 120 });
    const now = Date.now();

    const res = await service.reserveQuota({
      userId: 'user-66',
      reservationId: 'res-66',
      estimatedMinutes: 10,
      now
    });
    const startRes = await service.startInference({
      userId: 'user-66',
      reservationId: 'res-66',
      operationId: res.operationId!,
      now
    });
    const infId = startRes.inferenceOperationId!;

    // Scenario A: Evidence recorded first; normal worker settles immediately after
    const evidenceRes = await service.recordLateCompletionEvidence({
      userId: 'user-66',
      reservationId: 'res-66',
      inferenceOperationId: infId,
      audioDurationSeconds: 360, // 6 billable minutes
      now
    });
    assert.strictEqual(evidenceRes.success, true);

    // Normal worker settlement succeeds because evidence did not mutate reservation status or quota
    const settleRes = await service.settleQuota({
      userId: 'user-66',
      reservationId: 'res-66',
      operationId: res.operationId!,
      actualMinutes: 6,
      now: now + 1000
    });
    assert.strictEqual(settleRes.success, true);
    assert.strictEqual(settleRes.settledMinutes, 6);

    const user = db.getDocDirect(USERS_COLLECTION, 'user-66');
    assert.strictEqual(user?.monthlyMinutesUsed, 6);
    assert.strictEqual(user?.transcriptionReservedMinutes, 0);

    // Scenario B: Attempting to record evidence AFTER settlement commits fails safely
    const lateArrival = await service.recordLateCompletionEvidence({
      userId: 'user-66',
      reservationId: 'res-66',
      inferenceOperationId: infId,
      audioDurationSeconds: 360,
      now: now + 2000
    });
    assert.strictEqual(lateArrival.success, false);
    assert.strictEqual(lateArrival.errorCode, 'RESERVATION_ALREADY_SETTLED');
  });

  // ==========================================================================
  // Step 2.5AB Tests: Reserved-Minute Integrity Holds
  // (TC-67 to TC-75)
  // Authenticity: Unit & Transactional Simulation (In-Memory Mock)
  // ==========================================================================

  // --------------------------------------------------------------------------
  // TC-67: Settlement underflow creates an integrity hold and incident, preserving every user quota field
  // --------------------------------------------------------------------------
  await test('TC-67: Settlement underflow creates an integrity hold and incident, preserving every user quota field', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    // User has only 2 reserved minutes in aggregate, but reservation estimate is 10 minutes
    setupUser(db, 'user-67', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 15,
      minuteTopupBalance: 10,
      extraMinutes: 10,
      transcriptionReservedMinutes: 2
    });

    const resKey = deriveQuotaReservationKey('user-67', 'res-67');
    const opToken = 'op-token-67';
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey, {
      reservationKey: resKey,
      reservationId: 'res-67',
      userId: 'user-67',
      estimatedMinutes: 10,
      status: 'inference_in_flight',
      operationId: opToken,
      leaseExpiresAt: now + 60000,
      createdAt: new Date(now).toISOString()
    });

    const settleRes = await service.settleQuota({
      userId: 'user-67',
      reservationId: 'res-67',
      operationId: opToken,
      actualMinutes: 10,
      now
    });

    assert.strictEqual(settleRes.success, false);
    assert.strictEqual(settleRes.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    // Confirm every user quota field is completely unchanged (no deductions, no clamping)
    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-67');
    assert.strictEqual(userDoc?.monthlyMinutesUsed, 15, 'monthlyMinutesUsed untouched');
    assert.strictEqual(userDoc?.transcriptionReservedMinutes, 2, 'transcriptionReservedMinutes untouched');
    assert.strictEqual(userDoc?.minuteTopupBalance, 10, 'minuteTopupBalance untouched');
    assert.strictEqual(userDoc?.extraMinutes, 10, 'extraMinutes untouched');

    // Confirm reservation transitioned to integrity_hold
    const resDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey);
    assert.strictEqual(resDoc?.status, 'integrity_hold');
    assert.ok(resDoc?.integrityHoldAt);
    assert.ok(resDoc?.integrityHoldReason);

    // Confirm deterministic incident record was created
    const incidentKey = deriveIntegrityIncidentKey('user-67', 'res-67');
    const incidentDoc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKey);
    assert.ok(incidentDoc);
    assert.strictEqual(incidentDoc?.schemaVersion, 1);
    assert.strictEqual(incidentDoc?.incidentType, 'RESERVED_MINUTES_UNDERFLOW');
    assert.strictEqual(incidentDoc?.operation, 'settle');
    assert.strictEqual(incidentDoc?.expectedDecrement, 10);
    assert.strictEqual(incidentDoc?.observedAggregate, 2);
    assert.strictEqual(incidentDoc?.underflowDelta, 8);
    assert.strictEqual(incidentDoc?.originalStatus, 'inference_in_flight');
    assert.strictEqual(incidentDoc?.incidentStatus, 'open');
    assert.strictEqual(incidentDoc?.attemptCount, 1);
  });

  // --------------------------------------------------------------------------
  // TC-68: Release underflow creates a hold and leaves the user aggregate untouched
  // --------------------------------------------------------------------------
  await test('TC-68: Release underflow creates a hold and leaves the user aggregate untouched', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-68', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      transcriptionReservedMinutes: 3
    });

    const resKey = deriveQuotaReservationKey('user-68', 'res-68');
    const opToken = 'op-token-68';
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey, {
      reservationKey: resKey,
      reservationId: 'res-68',
      userId: 'user-68',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: opToken,
      leaseExpiresAt: now + 60000,
      createdAt: new Date(now).toISOString()
    });

    const releaseRes = await service.releaseQuota({
      userId: 'user-68',
      reservationId: 'res-68',
      operationId: opToken,
      now
    });

    assert.strictEqual(releaseRes.success, false);
    assert.strictEqual(releaseRes.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-68');
    assert.strictEqual(userDoc?.transcriptionReservedMinutes, 3, 'Aggregate preserved without clamping');

    const resDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey);
    assert.strictEqual(resDoc?.status, 'integrity_hold');

    const incidentKey = deriveIntegrityIncidentKey('user-68', 'res-68');
    const incidentDoc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKey);
    assert.ok(incidentDoc);
    assert.strictEqual(incidentDoc?.operation, 'release');
    assert.strictEqual(incidentDoc?.underflowDelta, 7);
  });

  // --------------------------------------------------------------------------
  // TC-69: Scavenger underflow creates a hold and does not repeatedly starve later eligible reservations
  // --------------------------------------------------------------------------
  await test('TC-69: Scavenger underflow creates a hold and does not repeatedly starve later eligible reservations', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const fixedLease = 1700000000000;
    const now = fixedLease + 10000;

    // Bad reservation that underflows
    setupUser(db, 'starve-user', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 1 });
    const badKey = deriveQuotaReservationKey('starve-user', 'res-bad');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, badKey, {
      reservationKey: badKey,
      reservationId: 'res-bad',
      userId: 'starve-user',
      estimatedMinutes: 10,
      status: 'reserved',
      leaseExpiresAt: fixedLease,
      operationId: 'op-bad',
      createdAt: new Date().toISOString()
    });

    // Good reservation that should be reclaimed
    setupUser(db, 'healthy-user', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 5 });
    const goodKey = deriveQuotaReservationKey('healthy-user', 'res-good');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, goodKey, {
      reservationKey: goodKey,
      reservationId: 'res-good',
      userId: 'healthy-user',
      estimatedMinutes: 5,
      status: 'reserved',
      leaseExpiresAt: fixedLease + 1000,
      operationId: 'op-good',
      createdAt: new Date().toISOString()
    });

    // Run scavenger with pageSize = 1. First run encounters res-bad and triggers integrity_hold
    const p1 = await service.reapExpiredReservations({ pageSize: 1, now });
    assert.strictEqual(p1.scannedCount, 1);
    assert.strictEqual(p1.reclaimedCount, 0);
    assert.strictEqual(p1.integrityHoldCount, 1);
    assert.strictEqual(p1.actions[0].action, 'marked_integrity_hold');

    const badDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, badKey);
    assert.strictEqual(badDoc?.status, 'integrity_hold');

    // Second run: Because res-bad is now 'integrity_hold', it is EXCLUDED by status filter!
    // The scavenger cleanly progresses to res-good and reclaims it without starvation!
    const p2 = await service.reapExpiredReservations({ pageSize: 1, now });
    assert.strictEqual(p2.scannedCount, 1);
    assert.strictEqual(p2.reclaimedCount, 1);
    assert.strictEqual(p2.actions[0].action, 'reclaimed_pre_inference');

    const goodDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, goodKey);
    assert.strictEqual(goodDoc?.status, 'released');
    const healthyUser = db.getDocDirect(USERS_COLLECTION, 'healthy-user');
    assert.strictEqual(healthyUser?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-70: Repeated mutations against a held reservation return the typed hold error and increment attempt count
  // --------------------------------------------------------------------------
  await test('TC-70: Repeated mutations against a held reservation return the typed hold error and increment attempt count', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-70', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 2 });
    const resKey = deriveQuotaReservationKey('user-70', 'res-70');
    const opToken = 'op-token-70';
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey, {
      reservationKey: resKey,
      reservationId: 'res-70',
      userId: 'user-70',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: opToken,
      leaseExpiresAt: now + 60000,
      createdAt: new Date(now).toISOString()
    });

    // Trigger integrity hold via release underflow
    const firstAttempt = await service.releaseQuota({
      userId: 'user-70',
      reservationId: 'res-70',
      operationId: opToken,
      now
    });
    assert.strictEqual(firstAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incidentKey = deriveIntegrityIncidentKey('user-70', 'res-70');
    const inc1 = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKey);
    assert.strictEqual(inc1?.attemptCount, 1);
    const firstDetectedAt = inc1?.firstDetectedAt;

    // Retry 1: settle attempt against held reservation
    const retrySettle = await service.settleQuota({
      userId: 'user-70',
      reservationId: 'res-70',
      operationId: opToken,
      actualMinutes: 10,
      now: now + 1000
    });
    assert.strictEqual(retrySettle.success, false);
    assert.strictEqual(retrySettle.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const inc2 = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKey);
    assert.strictEqual(inc2?.attemptCount, 2);
    assert.strictEqual(inc2?.firstDetectedAt, firstDetectedAt, 'firstDetectedAt must remain immutable');

    // Retry 2: release attempt against held reservation
    const retryRelease = await service.releaseQuota({
      userId: 'user-70',
      reservationId: 'res-70',
      operationId: opToken,
      now: now + 2000
    });
    assert.strictEqual(retryRelease.success, false);
    assert.strictEqual(retryRelease.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const inc3 = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKey);
    assert.strictEqual(inc3?.attemptCount, 3);

    // Other operations also reject held reservation
    const retryStart = await service.startInference({
      userId: 'user-70',
      reservationId: 'res-70',
      operationId: opToken,
      now: now + 3000
    });
    assert.strictEqual(retryStart.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const retryHb = await service.heartbeatQuota({
      userId: 'user-70',
      reservationId: 'res-70',
      operationId: opToken,
      now: now + 4000
    });
    assert.strictEqual(retryHb.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const retryReserve = await service.reserveQuota({
      userId: 'user-70',
      reservationId: 'res-70',
      estimatedMinutes: 5,
      now: now + 5000
    });
    assert.strictEqual(retryReserve.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
  });

  // --------------------------------------------------------------------------
  // TC-71: Negative, non-finite, or malformed aggregate values fail closed and produce safe incident evidence
  // --------------------------------------------------------------------------
  await test('TC-71: Negative, non-finite, or malformed aggregate values fail closed and produce safe incident evidence', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    // Subtest A: Negative aggregate
    setupUser(db, 'user-71a', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: -5 });
    const keyA = deriveQuotaReservationKey('user-71a', 'res-71a');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA, {
      reservationKey: keyA,
      reservationId: 'res-71a',
      userId: 'user-71a',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: 'op-71a',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const resA = await service.releaseQuota({
      userId: 'user-71a',
      reservationId: 'res-71a',
      operationId: 'op-71a',
      now
    });
    assert.strictEqual(resA.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incA = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-71a', 'res-71a'));
    assert.strictEqual(incA?.incidentType, 'NEGATIVE_AGGREGATE');
    assert.strictEqual(incA?.observedAggregate, -5);
    assert.strictEqual(incA?.underflowDelta, 15);

    // Subtest B: Non-finite aggregate (corrupt string)
    setupUser(db, 'user-71b', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 'corrupt_string' });
    const keyB = deriveQuotaReservationKey('user-71b', 'res-71b');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB, {
      reservationKey: keyB,
      reservationId: 'res-71b',
      userId: 'user-71b',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: 'op-71b',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const resB = await service.releaseQuota({
      userId: 'user-71b',
      reservationId: 'res-71b',
      operationId: 'op-71b',
      now
    });
    assert.strictEqual(resB.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incB = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-71b', 'res-71b'));
    assert.strictEqual(incB?.incidentType, 'NON_FINITE_AGGREGATE');
    assert.strictEqual(incB?.observedAggregate, null, 'Safe null representation for non-finite aggregate');
    assert.strictEqual(incB?.underflowDelta, null);
    assert.strictEqual(incB?.observedAggregateDiagnostic, 'corrupt_string');

    // Subtest C: Unit check of verifyReservedAggregate directly with NaN and Infinity
    const nanCheck = verifyReservedAggregate(NaN, 10);
    assert.strictEqual(nanCheck.valid, false);
    assert.strictEqual(nanCheck.incidentType, 'NON_FINITE_AGGREGATE');
    assert.strictEqual(nanCheck.observedAggregate, null);
    assert.strictEqual(nanCheck.observedDiagnostic, 'NaN');

    const infCheck = verifyReservedAggregate(Infinity, 10);
    assert.strictEqual(infCheck.valid, false);
    assert.strictEqual(infCheck.incidentType, 'NON_FINITE_AGGREGATE');
    assert.strictEqual(infCheck.observedAggregate, null);
    assert.strictEqual(infCheck.observedDiagnostic, 'Infinity');
  });

  // --------------------------------------------------------------------------
  // TC-72: Healthy settlement still decrements the aggregate accurately and bills the correct usage
  // --------------------------------------------------------------------------
  await test('TC-72: Healthy settlement still decrements the aggregate accurately and bills the correct usage', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-72', {
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 10,
      transcriptionReservedMinutes: 20
    });

    const reserveRes = await service.reserveQuota({
      userId: 'user-72',
      reservationId: 'res-72',
      estimatedMinutes: 15,
      now
    });
    assert.strictEqual(reserveRes.success, true);

    const userAfterReserve = db.getDocDirect(USERS_COLLECTION, 'user-72');
    assert.strictEqual(userAfterReserve?.transcriptionReservedMinutes, 35); // 20 + 15

    await service.startInference({
      userId: 'user-72',
      reservationId: 'res-72',
      operationId: reserveRes.operationId!,
      now
    });

    const settleRes = await service.settleQuota({
      userId: 'user-72',
      reservationId: 'res-72',
      operationId: reserveRes.operationId!,
      actualMinutes: 15,
      now
    });

    assert.strictEqual(settleRes.success, true);
    assert.strictEqual(settleRes.settledMinutes, 15);

    const userAfterSettle = db.getDocDirect(USERS_COLLECTION, 'user-72');
    assert.strictEqual(userAfterSettle?.monthlyMinutesUsed, 25); // 10 + 15
    assert.strictEqual(userAfterSettle?.transcriptionReservedMinutes, 20); // 35 - 15 = 20

    const incidentDoc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-72', 'res-72'));
    assert.strictEqual(incidentDoc, undefined, 'No incident created for healthy settlement');
  });

  // --------------------------------------------------------------------------
  // TC-73: Missing-user settlement/release and pre-inference orphan scavenging retain distinct behaviors
  // --------------------------------------------------------------------------
  await test('TC-73: Missing-user settlement/release and pre-inference orphan scavenging retain distinct behaviors', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    // Settle with missing user doc fails closed without mutating reservation
    const keySettle = deriveQuotaReservationKey('ghost-user', 'res-settle-orphan');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keySettle, {
      reservationKey: keySettle,
      reservationId: 'res-settle-orphan',
      userId: 'ghost-user',
      estimatedMinutes: 10,
      status: 'inference_in_flight',
      operationId: 'op-orphan-1',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const settleOrphan = await service.settleQuota({
      userId: 'ghost-user',
      reservationId: 'res-settle-orphan',
      operationId: 'op-orphan-1',
      actualMinutes: 10,
      now
    });
    assert.strictEqual(settleOrphan.success, false);
    assert.strictEqual(settleOrphan.errorCode, 'USER_NOT_FOUND');
    const docSettleAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keySettle);
    assert.strictEqual(docSettleAfter?.status, 'inference_in_flight', 'Reservation not mutated');

    // Release with missing user doc fails closed without mutating reservation
    const keyRelease = deriveQuotaReservationKey('ghost-user', 'res-release-orphan');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyRelease, {
      reservationKey: keyRelease,
      reservationId: 'res-release-orphan',
      userId: 'ghost-user',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: 'op-orphan-2',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const releaseOrphan = await service.releaseQuota({
      userId: 'ghost-user',
      reservationId: 'res-release-orphan',
      operationId: 'op-orphan-2',
      now
    });
    assert.strictEqual(releaseOrphan.success, false);
    assert.strictEqual(releaseOrphan.errorCode, 'USER_NOT_FOUND');
    const docReleaseAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyRelease);
    assert.strictEqual(docReleaseAfter?.status, 'reserved', 'Reservation not mutated');

    // Pre-inference scavenger orphan: marks reservation released without writing to nonexistent user doc
    const keyScav = deriveQuotaReservationKey('ghost-user', 'res-scav-orphan');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyScav, {
      reservationKey: keyScav,
      reservationId: 'res-scav-orphan',
      userId: 'ghost-user',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: 'op-orphan-3',
      leaseExpiresAt: now - 5000,
      createdAt: new Date().toISOString()
    });

    const reapOrphan = await service.reapExpiredReservations({ pageSize: 5, now });
    assert.strictEqual(reapOrphan.reclaimedCount, 1);
    const docScavAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyScav);
    assert.strictEqual(docScavAfter?.status, 'released');
    assert.strictEqual(docScavAfter?.releaseReason, 'PRE_INFERENCE_LEASE_EXPIRED_ORPHAN');
  });

  // --------------------------------------------------------------------------
  // TC-74: Invalid, negative, or non-finite reservation estimates on disk fail closed
  // --------------------------------------------------------------------------
  await test('TC-74: Invalid, negative, or non-finite reservation estimates on disk fail closed', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-74', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 20 });
    const key = deriveQuotaReservationKey('user-74', 'res-74');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
      reservationKey: key,
      reservationId: 'res-74',
      userId: 'user-74',
      estimatedMinutes: -10, // Corrupted negative estimate on disk
      status: 'reserved',
      operationId: 'op-74',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const res = await service.releaseQuota({
      userId: 'user-74',
      reservationId: 'res-74',
      operationId: 'op-74',
      now
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const resDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, key);
    assert.strictEqual(resDoc?.status, 'integrity_hold');

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-74');
    assert.strictEqual(userDoc?.transcriptionReservedMinutes, 20, 'User quota preserved untouched');

    const incDoc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-74', 'res-74'));
    assert.ok(incDoc);
    assert.strictEqual(incDoc?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(incDoc?.expectedDecrement, null);
    assert.strictEqual(incDoc?.expectedDecrementDiagnostic, '-10');
    assert.strictEqual(incDoc?.underflowDelta, null);
  });

  // --------------------------------------------------------------------------
  // TC-75: Concurrent settle/release attempts cannot double-decrement or overwrite incident identity (Mock Concurrency)
  // --------------------------------------------------------------------------
  await test('TC-75: Concurrent settle/release attempts cannot double-decrement or overwrite incident identity (Mock Concurrency)', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-75', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 2 });
    const key = deriveQuotaReservationKey('user-75', 'res-75');
    const opToken = 'op-token-75';
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
      reservationKey: key,
      reservationId: 'res-75',
      userId: 'user-75',
      estimatedMinutes: 10,
      status: 'inference_in_flight',
      operationId: opToken,
      leaseExpiresAt: now + 60000,
      createdAt: new Date(now).toISOString()
    });

    // Run settle and release concurrently on underflowed reservation
    const [settleRes, releaseRes] = await Promise.all([
      service.settleQuota({
        userId: 'user-75',
        reservationId: 'res-75',
        operationId: opToken,
        actualMinutes: 10,
        now
      }),
      service.releaseQuota({
        userId: 'user-75',
        reservationId: 'res-75',
        operationId: opToken,
        now
      })
    ]);

    assert.strictEqual(settleRes.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(releaseRes.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-75');
    assert.strictEqual(userDoc?.transcriptionReservedMinutes, 2, 'Aggregate strictly preserved');

    const inc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-75', 'res-75'));
    assert.ok(inc);
    assert.strictEqual(inc?.attemptCount, 2);
  });

  // ==========================================================================
  // Step 2.5AD Tests: Integrity Incident Evidence Hardening & Attempt-Count Contract
  // (TC-76 to TC-80)
  // Authenticity: Unit & Transactional Simulation (In-Memory Mock)
  // ==========================================================================

  // --------------------------------------------------------------------------
  // TC-76: Comprehensive runtime estimate verification across all malformed inputs
  // --------------------------------------------------------------------------
  await test('TC-76: Comprehensive runtime estimate verification across all malformed inputs', async () => {
    // Subtest A: Unit verification of verifyReservationEstimate
    const checkNegative = verifyReservationEstimate(-5);
    assert.strictEqual(checkNegative.valid, false);
    assert.strictEqual(checkNegative.expectedDecrement, null);
    assert.strictEqual(checkNegative.expectedDecrementDiagnostic, '-5');

    const checkZero = verifyReservationEstimate(0);
    assert.strictEqual(checkZero.valid, false);
    assert.strictEqual(checkZero.expectedDecrement, null);
    assert.strictEqual(checkZero.expectedDecrementDiagnostic, '0');

    const checkFractional = verifyReservationEstimate(2.5);
    assert.strictEqual(checkFractional.valid, false);
    assert.strictEqual(checkFractional.expectedDecrement, null);
    assert.strictEqual(checkFractional.expectedDecrementDiagnostic, '2.5');

    const checkStringWord = verifyReservationEstimate('ten');
    assert.strictEqual(checkStringWord.valid, false);
    assert.strictEqual(checkStringWord.expectedDecrement, null);
    assert.strictEqual(checkStringWord.expectedDecrementDiagnostic, 'ten');

    const checkStringNum = verifyReservationEstimate('10');
    assert.strictEqual(checkStringNum.valid, false);
    assert.strictEqual(checkStringNum.expectedDecrement, null);
    assert.strictEqual(checkStringNum.expectedDecrementDiagnostic, '10');

    const checkNull = verifyReservationEstimate(null);
    assert.strictEqual(checkNull.valid, false);
    assert.strictEqual(checkNull.expectedDecrement, null);
    assert.strictEqual(checkNull.expectedDecrementDiagnostic, 'null');

    const checkUndefined = verifyReservationEstimate(undefined);
    assert.strictEqual(checkUndefined.valid, false);
    assert.strictEqual(checkUndefined.expectedDecrement, null);
    assert.strictEqual(checkUndefined.expectedDecrementDiagnostic, 'undefined');

    const checkNaN = verifyReservationEstimate(NaN);
    assert.strictEqual(checkNaN.valid, false);
    assert.strictEqual(checkNaN.expectedDecrement, null);
    assert.strictEqual(checkNaN.expectedDecrementDiagnostic, 'NaN');

    const checkInfinity = verifyReservationEstimate(Infinity);
    assert.strictEqual(checkInfinity.valid, false);
    assert.strictEqual(checkInfinity.expectedDecrement, null);
    assert.strictEqual(checkInfinity.expectedDecrementDiagnostic, 'Infinity');

    const checkNegInfinity = verifyReservationEstimate(-Infinity);
    assert.strictEqual(checkNegInfinity.valid, false);
    assert.strictEqual(checkNegInfinity.expectedDecrement, null);
    assert.strictEqual(checkNegInfinity.expectedDecrementDiagnostic, '-Infinity');

    const checkValidOne = verifyReservationEstimate(1);
    assert.strictEqual(checkValidOne.valid, true);
    assert.strictEqual(checkValidOne.expectedDecrement, 1);
    assert.strictEqual(checkValidOne.expectedDecrementDiagnostic, undefined);

    const checkValidLarge = verifyReservationEstimate(15);
    assert.strictEqual(checkValidLarge.valid, true);
    assert.strictEqual(checkValidLarge.expectedDecrement, 15);

    // Subtest B: Transactional settlement on disk with zero estimate
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-76', { monthlyMinuteLimit: 60, monthlyMinutesUsed: 0, transcriptionReservedMinutes: 20 });
    const keyZero = deriveQuotaReservationKey('user-76', 'res-zero');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyZero, {
      reservationKey: keyZero,
      reservationId: 'res-zero',
      userId: 'user-76',
      estimatedMinutes: 0,
      status: 'inference_in_flight',
      operationId: 'op-76-zero',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const settleZero = await service.settleQuota({
      userId: 'user-76',
      reservationId: 'res-zero',
      operationId: 'op-76-zero',
      actualMinutes: 5,
      now
    });

    assert.strictEqual(settleZero.success, false);
    assert.strictEqual(settleZero.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incZero = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-76', 'res-zero'));
    assert.ok(incZero);
    assert.strictEqual(incZero?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(incZero?.expectedDecrement, null);
    assert.strictEqual(incZero?.expectedDecrementDiagnostic, '0');
    assert.strictEqual(incZero?.underflowDelta, null);

    const user76After = db.getDocDirect(USERS_COLLECTION, 'user-76');
    assert.strictEqual(user76After?.monthlyMinutesUsed, 0, 'No billing debit');
    assert.strictEqual(user76After?.transcriptionReservedMinutes, 20, 'Aggregate untouched');

    // Subtest C: Transactional release on disk with fractional estimate
    const keyFrac = deriveQuotaReservationKey('user-76', 'res-frac');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyFrac, {
      reservationKey: keyFrac,
      reservationId: 'res-frac',
      userId: 'user-76',
      estimatedMinutes: 2.5,
      status: 'reserved',
      operationId: 'op-76-frac',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const releaseFrac = await service.releaseQuota({
      userId: 'user-76',
      reservationId: 'res-frac',
      operationId: 'op-76-frac',
      now
    });

    assert.strictEqual(releaseFrac.success, false);
    assert.strictEqual(releaseFrac.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incFrac = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-76', 'res-frac'));
    assert.ok(incFrac);
    assert.strictEqual(incFrac?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(incFrac?.expectedDecrement, null);
    assert.strictEqual(incFrac?.expectedDecrementDiagnostic, '2.5');

    // Subtest D: Transactional release on disk with string estimate
    const keyStr = deriveQuotaReservationKey('user-76', 'res-str');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyStr, {
      reservationKey: keyStr,
      reservationId: 'res-str',
      userId: 'user-76',
      estimatedMinutes: 'corrupt_ten',
      status: 'reserved',
      operationId: 'op-76-str',
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const releaseStr = await service.releaseQuota({
      userId: 'user-76',
      reservationId: 'res-str',
      operationId: 'op-76-str',
      now
    });

    assert.strictEqual(releaseStr.success, false);
    assert.strictEqual(releaseStr.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incStr = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-76', 'res-str'));
    assert.ok(incStr);
    assert.strictEqual(incStr?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(incStr?.expectedDecrement, null);
    assert.strictEqual(incStr?.expectedDecrementDiagnostic, 'corrupt_ten');
  });

  // --------------------------------------------------------------------------
  // TC-77: Invalid estimate incidents retain first-detection evidence on repeated attempts
  // --------------------------------------------------------------------------
  await test('TC-77: Invalid estimate incidents retain first-detection evidence on repeated attempts', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-77', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 20 });
    const key = deriveQuotaReservationKey('user-77', 'res-77');
    const opToken = 'op-77';

    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
      reservationKey: key,
      reservationId: 'res-77',
      userId: 'user-77',
      estimatedMinutes: -5,
      status: 'reserved',
      operationId: opToken,
      leaseExpiresAt: now + 60000,
      createdAt: new Date(now).toISOString()
    });

    // Attempt 1: Release triggers hold and creates incident
    const att1 = await service.releaseQuota({
      userId: 'user-77',
      reservationId: 'res-77',
      operationId: opToken,
      now
    });
    assert.strictEqual(att1.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incKey = deriveIntegrityIncidentKey('user-77', 'res-77');
    const inc1 = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey);
    assert.ok(inc1);
    assert.strictEqual(inc1?.attemptCount, 1);
    assert.strictEqual(inc1?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(inc1?.expectedDecrement, null);
    assert.strictEqual(inc1?.expectedDecrementDiagnostic, '-5');
    const firstDetectedAt = inc1?.firstDetectedAt;

    // Attempt 2: Settlement retry against held reservation
    const att2 = await service.settleQuota({
      userId: 'user-77',
      reservationId: 'res-77',
      operationId: opToken,
      actualMinutes: 5,
      now: now + 5000
    });
    assert.strictEqual(att2.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const inc2 = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey);
    assert.strictEqual(inc2?.attemptCount, 2);
    assert.strictEqual(inc2?.firstDetectedAt, firstDetectedAt, 'firstDetectedAt is immutable');
    assert.strictEqual(inc2?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(inc2?.expectedDecrement, null);
    assert.strictEqual(inc2?.expectedDecrementDiagnostic, '-5');

    // Attempt 3: Release retry
    const att3 = await service.releaseQuota({
      userId: 'user-77',
      reservationId: 'res-77',
      operationId: opToken,
      now: now + 10000
    });
    assert.strictEqual(att3.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const inc3 = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey);
    assert.strictEqual(inc3?.attemptCount, 3);
    assert.strictEqual(inc3?.firstDetectedAt, firstDetectedAt);
  });

  // --------------------------------------------------------------------------
  // TC-78: Attempt-count contract: lifecycle rejections do not increment attemptCount
  // --------------------------------------------------------------------------
  await test('TC-78: Attempt-count contract: lifecycle rejections do not increment attemptCount', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-78', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 2 });
    const key = deriveQuotaReservationKey('user-78', 'res-78');
    const opToken = 'op-78';

    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
      reservationKey: key,
      reservationId: 'res-78',
      userId: 'user-78',
      estimatedMinutes: 10,
      status: 'reserved',
      operationId: opToken,
      inferenceOperationId: 'inf-78',
      leaseExpiresAt: now + 60000,
      createdAt: new Date(now).toISOString()
    });

    // Trigger integrity hold via underflow release
    const triggerRes = await service.releaseQuota({
      userId: 'user-78',
      reservationId: 'res-78',
      operationId: opToken,
      now
    });
    assert.strictEqual(triggerRes.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    const incKey = deriveIntegrityIncidentKey('user-78', 'res-78');
    const incAfterTrigger = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey);
    assert.strictEqual(incAfterTrigger?.attemptCount, 1);

    // Lifecycle operation 1: reserveQuota (does not increment attemptCount)
    const reserveAttempt = await service.reserveQuota({
      userId: 'user-78',
      reservationId: 'res-78',
      estimatedMinutes: 5,
      now: now + 1000
    });
    assert.strictEqual(reserveAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey)?.attemptCount, 1);

    // Lifecycle operation 2: startInference (does not increment attemptCount)
    const startAttempt = await service.startInference({
      userId: 'user-78',
      reservationId: 'res-78',
      operationId: opToken,
      now: now + 2000
    });
    assert.strictEqual(startAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey)?.attemptCount, 1);

    // Lifecycle operation 3: heartbeatQuota (does not increment attemptCount)
    const hbAttempt = await service.heartbeatQuota({
      userId: 'user-78',
      reservationId: 'res-78',
      operationId: opToken,
      now: now + 3000
    });
    assert.strictEqual(hbAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey)?.attemptCount, 1);

    // Lifecycle operation 4: recordLateCompletionEvidence (does not increment attemptCount)
    const lateAttempt = await service.recordLateCompletionEvidence({
      userId: 'user-78',
      reservationId: 'res-78',
      inferenceOperationId: 'inf-78',
      audioDurationSeconds: 120,
      now: now + 4000
    });
    assert.strictEqual(lateAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey)?.attemptCount, 1);

    // Accounting operation 1: settleQuota (DOES increment attemptCount to 2)
    const settleAttempt = await service.settleQuota({
      userId: 'user-78',
      reservationId: 'res-78',
      operationId: opToken,
      actualMinutes: 5,
      now: now + 5000
    });
    assert.strictEqual(settleAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey)?.attemptCount, 2);

    // Accounting operation 2: releaseQuota (DOES increment attemptCount to 3)
    const releaseAttempt = await service.releaseQuota({
      userId: 'user-78',
      reservationId: 'res-78',
      operationId: opToken,
      now: now + 6000
    });
    assert.strictEqual(releaseAttempt.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey)?.attemptCount, 3);
  });

  // --------------------------------------------------------------------------
  // TC-79: Scavenger pre-inference reclamation on invalid reservation estimate
  // --------------------------------------------------------------------------
  await test('TC-79: Scavenger pre-inference reclamation on invalid reservation estimate', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const fixedLease = 1700000000000;
    const now = fixedLease + 10000;

    setupUser(db, 'user-79', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 20 });
    const key = deriveQuotaReservationKey('user-79', 'res-79-inv');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
      reservationKey: key,
      reservationId: 'res-79-inv',
      userId: 'user-79',
      estimatedMinutes: 0, // Corrupted zero estimate
      status: 'reserved',
      operationId: 'op-79',
      leaseExpiresAt: fixedLease,
      createdAt: new Date().toISOString()
    });

    const reapRes = await service.reapExpiredReservations({ pageSize: 5, now });
    assert.strictEqual(reapRes.integrityHoldCount, 1);
    assert.strictEqual(reapRes.reclaimedCount, 0);
    assert.strictEqual(reapRes.actions[0].action, 'marked_integrity_hold');
    assert.strictEqual(reapRes.diagnostics[0].code, 'INTEGRITY_HOLD_TRIGGERED');

    const resAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, key);
    assert.strictEqual(resAfter?.status, 'integrity_hold');

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-79');
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 20, 'User aggregate not touched');

    const inc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-79', 'res-79-inv'));
    assert.ok(inc);
    assert.strictEqual(inc?.operation, 'reap_pre_inference');
    assert.strictEqual(inc?.incidentType, 'INVALID_RESERVATION_ESTIMATE');
    assert.strictEqual(inc?.expectedDecrement, null);
    assert.strictEqual(inc?.expectedDecrementDiagnostic, '0');

    // Subsequent scavenger run cleanly excludes the held reservation
    const reapNext = await service.reapExpiredReservations({ pageSize: 5, now });
    assert.strictEqual(reapNext.scannedCount, 0);
    assert.strictEqual(reapNext.integrityHoldCount, 0);
  });

  // --------------------------------------------------------------------------
  // TC-80: Absent incident document on held settlement or release recreates incident safely
  // --------------------------------------------------------------------------
  await test('TC-80: Absent incident document on held settlement or release recreates incident safely', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    setupUser(db, 'user-80', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 10 });
    const key = deriveQuotaReservationKey('user-80', 'res-80');
    const opToken = 'op-80';

    // Reservation is already in integrity_hold, but incident document is missing (e.g. deleted by admin)
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key, {
      reservationKey: key,
      reservationId: 'res-80',
      userId: 'user-80',
      estimatedMinutes: 5,
      status: 'integrity_hold',
      integrityHoldAt: now - 10000,
      integrityHoldReason: 'Pre-existing hold',
      operationId: opToken,
      leaseExpiresAt: now + 60000,
      createdAt: new Date().toISOString()
    });

    const incKey = deriveIntegrityIncidentKey('user-80', 'res-80');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey), undefined);

    // Call settleQuota on this held reservation with missing incident doc
    const res = await service.settleQuota({
      userId: 'user-80',
      reservationId: 'res-80',
      operationId: opToken,
      actualMinutes: 5,
      now
    });

    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');

    // Verify reservation status was NOT cleared
    const resDoc = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, key);
    assert.strictEqual(resDoc?.status, 'integrity_hold');

    // Verify user quota was NOT mutated
    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-80');
    assert.strictEqual(userDoc?.transcriptionReservedMinutes, 10);
    assert.strictEqual(userDoc?.monthlyMinutesUsed, 0);

    // Verify incident document was recreated safely with attemptCount: 1
    const recreatedInc = db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incKey);
    assert.ok(recreatedInc);
    assert.strictEqual(recreatedInc?.attemptCount, 1);
    assert.strictEqual(recreatedInc?.incidentStatus, 'open');
    assert.strictEqual(recreatedInc?.expectedDecrement, 5);
  });

  // --------------------------------------------------------------------------
  // TC-81: Reconciliation lock acquisition, missing user, and active lock rejections
  // --------------------------------------------------------------------------
  await test('TC-81: Reconciliation lock acquisition, missing user, and active lock rejections', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    // 1. Rejection on missing user
    const missingRes = await service.acquireQuotaReconciliationLock({
      userId: 'missing-user',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'reconciliation-worker',
      now
    });
    assert.strictEqual(missingRes.success, false);
    assert.strictEqual(missingRes.errorCode, 'USER_NOT_FOUND');

    // 2. Successful acquisition
    setupUser(db, 'user-81', { monthlyMinuteLimit: 60 });
    const acqRes = await service.acquireQuotaReconciliationLock({
      userId: 'user-81',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'reconciliation-worker',
      planId: 'plan-xyz',
      leaseDurationMs: 60_000,
      now
    });

    assert.strictEqual(acqRes.success, true);
    assert.ok(acqRes.lockId);
    assert.strictEqual(acqRes.fencingToken, 1);
    assert.strictEqual(acqRes.expiresAt, now + 60_000);

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-81');
    assert.strictEqual(userDoc?.reconciliationFencingToken, 1);
    assert.strictEqual(userDoc?.reconciliationLock?.lockId, acqRes.lockId);
    assert.strictEqual(userDoc?.reconciliationLock?.fencingToken, 1);
    assert.strictEqual(userDoc?.reconciliationLock?.lockedByHuman, 'admin@echonote.internal');
    assert.strictEqual(userDoc?.reconciliationLock?.lockedByService, 'reconciliation-worker');
    assert.strictEqual(userDoc?.reconciliationLock?.planId, 'plan-xyz');
    assert.strictEqual(userDoc?.reconciliationLock?.expiresAt, now + 60_000);

    // 3. Rejection when already locked
    const conflictRes = await service.acquireQuotaReconciliationLock({
      userId: 'user-81',
      lockedByHuman: 'other-admin@echonote.internal',
      lockedByService: 'reconciliation-worker-2',
      now: now + 10_000
    });
    assert.strictEqual(conflictRes.success, false);
    assert.strictEqual(conflictRes.errorCode, 'USER_ALREADY_LOCKED');

    // 4. Parameter validation checks
    await assert.rejects(
      async () => {
        await service.acquireQuotaReconciliationLock({
          userId: '   ',
          lockedByHuman: 'admin',
          lockedByService: 'service'
        });
      },
      (err: any) => err instanceof QuotaValidationError && err.code === 'INVALID_IDENTIFIER'
    );
  });

  // --------------------------------------------------------------------------
  // TC-82: Lock renewal with matching credentials extends expiry; stale/expired fail closed
  // --------------------------------------------------------------------------
  await test('TC-82: Lock renewal with matching credentials extends expiry; stale/expired fail closed', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-82', { monthlyMinuteLimit: 60 });
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-82',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'reconciliation-worker',
      leaseDurationMs: 30_000,
      now
    });
    const lockId = acq.lockId!;
    const fencingToken = acq.fencingToken!;

    // 1. Successful renewal extends lease
    const renewRes = await service.renewQuotaReconciliationLock({
      userId: 'user-82',
      lockId,
      fencingToken,
      extensionMs: 50_000,
      now: now + 10_000
    });
    assert.strictEqual(renewRes.success, true);
    assert.strictEqual(renewRes.expiresAt, now + 10_000 + 50_000);

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-82');
    assert.strictEqual(userDoc?.reconciliationLock?.expiresAt, now + 10_000 + 50_000);
    assert.strictEqual(userDoc?.reconciliationFencingToken, 1);

    // 2. Renewal with stale lockId fails closed
    const staleLockRes = await service.renewQuotaReconciliationLock({
      userId: 'user-82',
      lockId: 'wrong-lock-id',
      fencingToken,
      now: now + 15_000
    });
    assert.strictEqual(staleLockRes.success, false);
    assert.strictEqual(staleLockRes.errorCode, 'STALE_LOCK_TOKEN');

    // 3. Renewal with stale fencingToken fails closed
    const staleTokenRes = await service.renewQuotaReconciliationLock({
      userId: 'user-82',
      lockId,
      fencingToken: 999,
      now: now + 15_000
    });
    assert.strictEqual(staleTokenRes.success, false);
    assert.strictEqual(staleTokenRes.errorCode, 'STALE_LOCK_TOKEN');

    // 4. Renewal on expired lock fails closed (cannot revive)
    const expiredRes = await service.renewQuotaReconciliationLock({
      userId: 'user-82',
      lockId,
      fencingToken,
      now: now + 100_000 // Past new expiry (now + 60_000)
    });
    assert.strictEqual(expiredRes.success, false);
    assert.strictEqual(expiredRes.errorCode, 'LOCK_EXPIRED');

    // 5. Renewal on missing user
    const missingRes = await service.renewQuotaReconciliationLock({
      userId: 'missing-user',
      lockId,
      fencingToken,
      now: now + 15_000
    });
    assert.strictEqual(missingRes.success, false);
    assert.strictEqual(missingRes.errorCode, 'USER_NOT_FOUND');
  });

  // --------------------------------------------------------------------------
  // TC-83: Lock release clears lock while strictly preserving monotonic fencing generation
  // --------------------------------------------------------------------------
  await test('TC-83: Lock release clears lock while strictly preserving monotonic fencing generation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-83', { monthlyMinuteLimit: 60 });
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-83',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'reconciliation-worker',
      now
    });
    const lockId = acq.lockId!;
    const fencingToken = acq.fencingToken!;

    // 1. Release with stale fencing token fails
    const staleRel = await service.releaseQuotaReconciliationLock({
      userId: 'user-83',
      lockId,
      fencingToken: 999,
      now: now + 1000
    });
    assert.strictEqual(staleRel.success, false);
    assert.strictEqual(staleRel.errorCode, 'STALE_LOCK_TOKEN');

    // 2. Release with wrong lockId fails
    const wrongIdRel = await service.releaseQuotaReconciliationLock({
      userId: 'user-83',
      lockId: 'wrong-lock-id',
      fencingToken,
      now: now + 1000
    });
    assert.strictEqual(wrongIdRel.success, false);
    assert.strictEqual(wrongIdRel.errorCode, 'STALE_LOCK_TOKEN');

    // 3. Valid release clears lock but preserves monotonic token
    const validRel = await service.releaseQuotaReconciliationLock({
      userId: 'user-83',
      lockId,
      fencingToken,
      now: now + 2000
    });
    assert.strictEqual(validRel.success, true);

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-83');
    assert.strictEqual(userDoc?.reconciliationLock, null, 'reconciliationLock cleared to null');
    assert.strictEqual(userDoc?.reconciliationFencingToken, 1, 'fencing token generation strictly preserved');

    // 4. Repeated release returns NO_ACTIVE_LOCK
    const repeatRel = await service.releaseQuotaReconciliationLock({
      userId: 'user-83',
      lockId,
      fencingToken,
      now: now + 3000
    });
    assert.strictEqual(repeatRel.success, false);
    assert.strictEqual(repeatRel.errorCode, 'NO_ACTIVE_LOCK');
  });

  // --------------------------------------------------------------------------
  // TC-84: Lock expiry permits reacquisition with higher token; stale operator cannot clear
  // --------------------------------------------------------------------------
  await test('TC-84: Lock expiry permits reacquisition with higher token; stale operator cannot clear', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-84', { monthlyMinuteLimit: 60 });

    // 1. Operator 1 acquires lock
    const op1 = await service.acquireQuotaReconciliationLock({
      userId: 'user-84',
      lockedByHuman: 'operator1@echonote.internal',
      lockedByService: 'worker-1',
      leaseDurationMs: 10_000,
      now
    });
    assert.strictEqual(op1.success, true);
    assert.strictEqual(op1.fencingToken, 1);

    // 2. Time advances past lease expiry
    const expiredTime = now + 15_000;

    // 3. Operator 2 reacquires lock
    const op2 = await service.acquireQuotaReconciliationLock({
      userId: 'user-84',
      lockedByHuman: 'operator2@echonote.internal',
      lockedByService: 'worker-2',
      leaseDurationMs: 30_000,
      now: expiredTime
    });
    assert.strictEqual(op2.success, true);
    assert.strictEqual(op2.fencingToken, 2, 'Monotonically incremented to generation 2');
    assert.notStrictEqual(op2.lockId, op1.lockId);

    // 4. Stale Operator 1 tries to release with old token/lockId -> fails closed
    const staleRel = await service.releaseQuotaReconciliationLock({
      userId: 'user-84',
      lockId: op1.lockId!,
      fencingToken: op1.fencingToken!,
      now: expiredTime + 1000
    });
    assert.strictEqual(staleRel.success, false);
    assert.strictEqual(staleRel.errorCode, 'STALE_LOCK_TOKEN');

    // Verify Operator 2's lock is still completely intact
    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-84');
    assert.strictEqual(userDoc?.reconciliationLock?.lockId, op2.lockId);
    assert.strictEqual(userDoc?.reconciliationLock?.fencingToken, 2);

    // 5. Operator 2 releases cleanly
    const op2Rel = await service.releaseQuotaReconciliationLock({
      userId: 'user-84',
      lockId: op2.lockId!,
      fencingToken: op2.fencingToken!,
      now: expiredTime + 2000
    });
    assert.strictEqual(op2Rel.success, true);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-84')?.reconciliationFencingToken, 2);
  });

  // --------------------------------------------------------------------------
  // TC-85: All 7 lifecycle paths blocked while reconciliation lock is active
  // --------------------------------------------------------------------------
  await test('TC-85: All 7 lifecycle paths blocked while reconciliation lock is active', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-85', { monthlyMinuteLimit: 120, transcriptionReservedMinutes: 20 });

    // Setup active reservations before acquiring the lock:
    // res-a: status 'reserved'
    const keyA = deriveQuotaReservationKey('user-85', 'res-85-a');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA, {
      reservationKey: keyA,
      reservationId: 'res-85-a',
      userId: 'user-85',
      status: 'reserved',
      operationId: 'op-85-a',
      estimatedMinutes: 10,
      leaseExpiresAt: now + 60_000,
      createdAt: new Date(now).toISOString()
    });

    // res-b: status 'inference_in_flight'
    const keyB = deriveQuotaReservationKey('user-85', 'res-85-b');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB, {
      reservationKey: keyB,
      reservationId: 'res-85-b',
      userId: 'user-85',
      status: 'inference_in_flight',
      operationId: 'op-85-b',
      inferenceOperationId: 'inf-85-b',
      estimatedMinutes: 10,
      leaseExpiresAt: now + 60_000,
      inferenceStartedAt: now - 5000,
      lastHeartbeatAt: now - 5000,
      createdAt: new Date(now).toISOString()
    });

    // res-c: status 'inference_in_flight' with expired lease (candidate for scavenger)
    const keyC = deriveQuotaReservationKey('user-85', 'res-85-c');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyC, {
      reservationKey: keyC,
      reservationId: 'res-85-c',
      userId: 'user-85',
      status: 'inference_in_flight',
      operationId: 'op-85-c',
      inferenceOperationId: 'inf-85-c',
      estimatedMinutes: 10,
      leaseExpiresAt: now - 1000, // expired
      inferenceStartedAt: now - 30_000,
      lastHeartbeatAt: now - 30_000,
      createdAt: new Date(now).toISOString()
    });

    // Acquire reconciliation lock on user-85
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-85',
      lockedByHuman: 'auditor@echonote.internal',
      lockedByService: 'reconciliation-service',
      leaseDurationMs: 60_000,
      now
    });
    assert.strictEqual(acq.success, true);

    // Path 1: reserveQuota fails closed
    const reserveRes = await service.reserveQuota({
      userId: 'user-85',
      reservationId: 'res-85-new',
      estimatedMinutes: 10,
      now
    });
    assert.strictEqual(reserveRes.success, false);
    assert.strictEqual(reserveRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 2: startInference fails closed
    const startRes = await service.startInference({
      userId: 'user-85',
      reservationId: 'res-85-a',
      operationId: 'op-85-a',
      now
    });
    assert.strictEqual(startRes.success, false);
    assert.strictEqual(startRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 3: heartbeatQuota fails closed
    const heartbeatRes = await service.heartbeatQuota({
      userId: 'user-85',
      reservationId: 'res-85-b',
      operationId: 'op-85-b',
      now
    });
    assert.strictEqual(heartbeatRes.success, false);
    assert.strictEqual(heartbeatRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 4: settleQuota fails closed
    const settleRes = await service.settleQuota({
      userId: 'user-85',
      reservationId: 'res-85-b',
      operationId: 'op-85-b',
      actualMinutes: 8,
      now
    });
    assert.strictEqual(settleRes.success, false);
    assert.strictEqual(settleRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 5: releaseQuota fails closed
    const releaseRes = await service.releaseQuota({
      userId: 'user-85',
      reservationId: 'res-85-a',
      operationId: 'op-85-a',
      now
    });
    assert.strictEqual(releaseRes.success, false);
    assert.strictEqual(releaseRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 6: reapExpiredReservations skips candidate without mutating
    const reapRes = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(reapRes.skippedCount, 1);
    assert.strictEqual(reapRes.reclaimedCount, 0);
    assert.strictEqual(reapRes.recoveryRequiredCount, 0);
    assert.strictEqual(reapRes.diagnostics[0]?.code, 'USER_LOCKED_SKIPPED');

    // Path 7: recordLateCompletionEvidence fails closed
    const evidenceRes = await service.recordLateCompletionEvidence({
      userId: 'user-85',
      reservationId: 'res-85-b',
      inferenceOperationId: 'inf-85-b',
      audioDurationSeconds: 480,
      now
    });
    assert.strictEqual(evidenceRes.success, false);
    assert.strictEqual(evidenceRes.errorCode, 'USER_UNDER_RECONCILIATION');
  });

  // --------------------------------------------------------------------------
  // TC-86: Zero document writes occur on blocked lifecycle operations
  // --------------------------------------------------------------------------
  await test('TC-86: Zero document writes occur on blocked lifecycle operations', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-86', {
      monthlyMinuteLimit: 120,
      transcriptionReservedMinutes: 20,
      monthlyMinutesUsed: 10,
      minuteTopupBalance: 5
    });

    const keyA = deriveQuotaReservationKey('user-86', 'res-86-a');
    const resADoc = {
      reservationKey: keyA,
      reservationId: 'res-86-a',
      userId: 'user-86',
      status: 'reserved',
      operationId: 'op-86-a',
      estimatedMinutes: 10,
      leaseExpiresAt: now + 60_000,
      createdAt: new Date(now).toISOString()
    };
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA, resADoc);

    const keyB = deriveQuotaReservationKey('user-86', 'res-86-b');
    const resBDoc = {
      reservationKey: keyB,
      reservationId: 'res-86-b',
      userId: 'user-86',
      status: 'inference_in_flight',
      operationId: 'op-86-b',
      inferenceOperationId: 'inf-86-b',
      estimatedMinutes: 10,
      leaseExpiresAt: now + 60_000,
      inferenceStartedAt: now - 5000,
      lastHeartbeatAt: now - 5000,
      createdAt: new Date(now).toISOString()
    };
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB, resBDoc);

    // Acquire lock
    await service.acquireQuotaReconciliationLock({
      userId: 'user-86',
      lockedByHuman: 'auditor@echonote.internal',
      lockedByService: 'reconciliation-service',
      leaseDurationMs: 60_000,
      now
    });

    // Capture baseline user snapshot immediately after lock acquisition
    const userBaseline = JSON.parse(JSON.stringify(db.getDocDirect(USERS_COLLECTION, 'user-86')));

    // Attempt all blocked mutating calls
    await service.reserveQuota({ userId: 'user-86', reservationId: 'res-86-new', estimatedMinutes: 10, now });
    await service.startInference({ userId: 'user-86', reservationId: 'res-86-a', operationId: 'op-86-a', now });
    await service.heartbeatQuota({ userId: 'user-86', reservationId: 'res-86-b', operationId: 'op-86-b', now });
    await service.settleQuota({ userId: 'user-86', reservationId: 'res-86-b', operationId: 'op-86-b', actualMinutes: 8, now });
    await service.releaseQuota({ userId: 'user-86', reservationId: 'res-86-a', operationId: 'op-86-a', now });
    await service.reapExpiredReservations({ pageSize: 10, now });
    await service.recordLateCompletionEvidence({
      userId: 'user-86',
      reservationId: 'res-86-b',
      inferenceOperationId: 'inf-86-b',
      audioDurationSeconds: 480,
      now
    });

    // Verify user document has 0 modifications beyond the initial lock
    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-86');
    assert.deepStrictEqual(userAfter, userBaseline, 'User document must not be mutated');

    // Verify reservations are completely untouched
    const resAAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA);
    assert.deepStrictEqual(resAAfter, resADoc, 'Reservation A must not be mutated');

    const resBAfter = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB);
    assert.deepStrictEqual(resBAfter, resBDoc, 'Reservation B must not be mutated');

    // Verify 0 evidence documents created
    const evidenceKey = deriveLateEvidenceKey('user-86', 'res-86-b');
    assert.strictEqual(db.getDocDirect(QUOTA_LATE_EVIDENCE_COLLECTION, evidenceKey), undefined);

    // Verify 0 incident documents created
    const incidentKeyA = deriveIntegrityIncidentKey('user-86', 'res-86-a');
    const incidentKeyB = deriveIntegrityIncidentKey('user-86', 'res-86-b');
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKeyA), undefined);
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, incidentKeyB), undefined);
  });

  // --------------------------------------------------------------------------
  // TC-87: Normal lifecycle operations resume cleanly after valid lock release
  // --------------------------------------------------------------------------
  await test('TC-87: Normal lifecycle operations resume cleanly after valid lock release', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-87', {
      monthlyMinuteLimit: 120,
      transcriptionReservedMinutes: 0,
      monthlyMinutesUsed: 0
    });

    // 1. Acquire and release lock
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-87',
      lockedByHuman: 'auditor@echonote.internal',
      lockedByService: 'reconciliation-service',
      now
    });
    await service.releaseQuotaReconciliationLock({
      userId: 'user-87',
      lockId: acq.lockId!,
      fencingToken: acq.fencingToken!,
      now: now + 1000
    });

    // 2. Normal lifecycle operations execute cleanly
    // A. reserveQuota
    const resRes = await service.reserveQuota({
      userId: 'user-87',
      reservationId: 'res-87-run',
      estimatedMinutes: 15,
      now: now + 2000
    });
    assert.strictEqual(resRes.success, true);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-87')?.transcriptionReservedMinutes, 15);

    // B. startInference
    const startRes = await service.startInference({
      userId: 'user-87',
      reservationId: 'res-87-run',
      operationId: resRes.operationId!,
      now: now + 3000
    });
    assert.strictEqual(startRes.success, true);
    assert.ok(startRes.inferenceOperationId);

    // C. heartbeatQuota
    const hbRes = await service.heartbeatQuota({
      userId: 'user-87',
      reservationId: 'res-87-run',
      operationId: resRes.operationId!,
      now: now + 4000
    });
    assert.strictEqual(hbRes.success, true);

    // D. settleQuota
    const settleRes = await service.settleQuota({
      userId: 'user-87',
      reservationId: 'res-87-run',
      operationId: resRes.operationId!,
      actualMinutes: 12,
      now: now + 5000
    });
    assert.strictEqual(settleRes.success, true);
    assert.strictEqual(settleRes.settledMinutes, 12);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-87')?.monthlyMinutesUsed, 12);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-87')?.transcriptionReservedMinutes, 0);

    // E. New reservation and releaseQuota
    const res2 = await service.reserveQuota({
      userId: 'user-87',
      reservationId: 'res-87-rel',
      estimatedMinutes: 10,
      now: now + 6000
    });
    assert.strictEqual(res2.success, true);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-87')?.transcriptionReservedMinutes, 10);

    const relRes = await service.releaseQuota({
      userId: 'user-87',
      reservationId: 'res-87-rel',
      operationId: res2.operationId!,
      now: now + 7000
    });
    assert.strictEqual(relRes.success, true);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-87')?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-88: Malformed-lock validation matrix and fail-closed evaluation across all invalid variants
  // --------------------------------------------------------------------------
  await test('TC-88: Malformed-lock validation matrix and fail-closed evaluation across all invalid variants', async () => {
    const now = 1700000000000;

    // 1. Absent or null lock -> unlocked
    assert.strictEqual(isUserReconciliationLocked(null, now).locked, false);
    assert.strictEqual(isUserReconciliationLocked(undefined, now).locked, false);
    assert.strictEqual(isUserReconciliationLocked({}, now).locked, false);
    assert.strictEqual(isUserReconciliationLocked({ reconciliationLock: null }, now).locked, false);
    assert.strictEqual(isUserReconciliationLocked({ reconciliationLock: undefined }, now).locked, false);

    // 2. Non-object or array values -> malformed & locked
    const arrayLock = isUserReconciliationLocked({ reconciliationLock: [1, 2] }, now);
    assert.strictEqual(arrayLock.locked, true);
    assert.strictEqual(arrayLock.malformed, true);

    const stringLock = isUserReconciliationLocked({ reconciliationLock: "locked" }, now);
    assert.strictEqual(stringLock.locked, true);
    assert.strictEqual(stringLock.malformed, true);

    const numLock = isUserReconciliationLocked({ reconciliationLock: 12345 }, now);
    assert.strictEqual(numLock.locked, true);
    assert.strictEqual(numLock.malformed, true);

    // 3. Empty object -> malformed & locked
    const emptyLock = isUserReconciliationLocked({ reconciliationLock: {} }, now);
    assert.strictEqual(emptyLock.locked, true);
    assert.strictEqual(emptyLock.malformed, true);

    // 4. Missing or blank lockId -> malformed & locked
    const noId = isUserReconciliationLocked({
      reconciliationLock: { lockedAt: now - 1000, expiresAt: now + 60000, fencingToken: 1 }
    }, now);
    assert.strictEqual(noId.locked, true);
    assert.strictEqual(noId.malformed, true);

    const blankId = isUserReconciliationLocked({
      reconciliationLock: { lockId: "   ", lockedAt: now - 1000, expiresAt: now + 60000, fencingToken: 1 }
    }, now);
    assert.strictEqual(blankId.locked, true);
    assert.strictEqual(blankId.malformed, true);

    // 5. Missing, string, null, NaN, infinite, zero, negative expiresAt -> malformed & locked
    const noExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, fencingToken: 1 }
    }, now);
    assert.strictEqual(noExpiry.locked, true);
    assert.strictEqual(noExpiry.malformed, true);

    const strExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: "2026-12-01", fencingToken: 1 }
    }, now);
    assert.strictEqual(strExpiry.locked, true);
    assert.strictEqual(strExpiry.malformed, true);

    const nullExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: null, fencingToken: 1 }
    }, now);
    assert.strictEqual(nullExpiry.locked, true);
    assert.strictEqual(nullExpiry.malformed, true);

    const nanExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: NaN, fencingToken: 1 }
    }, now);
    assert.strictEqual(nanExpiry.locked, true);
    assert.strictEqual(nanExpiry.malformed, true);

    const infExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: Infinity, fencingToken: 1 }
    }, now);
    assert.strictEqual(infExpiry.locked, true);
    assert.strictEqual(infExpiry.malformed, true);

    const zeroExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: 0, fencingToken: 1 }
    }, now);
    assert.strictEqual(zeroExpiry.locked, true);
    assert.strictEqual(zeroExpiry.malformed, true);

    const negExpiry = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: -500, fencingToken: 1 }
    }, now);
    assert.strictEqual(negExpiry.locked, true);
    assert.strictEqual(negExpiry.malformed, true);

    // 6. Missing or invalid lockedAt -> malformed & locked
    const noLockedAt = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", expiresAt: now + 60000, fencingToken: 1 }
    }, now);
    assert.strictEqual(noLockedAt.locked, true);
    assert.strictEqual(noLockedAt.malformed, true);

    const negLockedAt = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: -100, expiresAt: now + 60000, fencingToken: 1 }
    }, now);
    assert.strictEqual(negLockedAt.locked, true);
    assert.strictEqual(negLockedAt.malformed, true);

    // 7. Inverted acquisition/expiry timeline -> malformed & locked
    const inverted = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now + 60000, expiresAt: now + 10000, fencingToken: 1 }
    }, now);
    assert.strictEqual(inverted.locked, true);
    assert.strictEqual(inverted.malformed, true);

    const equalTimeline = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now + 10000, expiresAt: now + 10000, fencingToken: 1 }
    }, now);
    assert.strictEqual(equalTimeline.locked, true);
    assert.strictEqual(equalTimeline.malformed, true);

    // 8. Missing, negative, fractional, or invalid fencing token -> malformed & locked
    const noToken = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: now + 60000 }
    }, now);
    assert.strictEqual(noToken.locked, true);
    assert.strictEqual(noToken.malformed, true);

    const negToken = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: now + 60000, fencingToken: -1 }
    }, now);
    assert.strictEqual(negToken.locked, true);
    assert.strictEqual(negToken.malformed, true);

    const zeroToken = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: now + 60000, fencingToken: 0 }
    }, now);
    assert.strictEqual(zeroToken.locked, true);
    assert.strictEqual(zeroToken.malformed, true);

    const fracToken = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: now + 60000, fencingToken: 2.5 }
    }, now);
    assert.strictEqual(fracToken.locked, true);
    assert.strictEqual(fracToken.malformed, true);

    // 9. Valid expired lock remains replaceable (locked: false, not malformed)
    const validExpired = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 60000, expiresAt: now - 1000, fencingToken: 1 }
    }, now);
    assert.strictEqual(validExpired.locked, false);
    assert.strictEqual(validExpired.malformed, undefined);
    assert.ok(validExpired.lock);

    // 10. Valid active lock remains blocking (locked: true, malformed: false)
    const validActive = isUserReconciliationLocked({
      reconciliationLock: { lockId: "id-1", lockedAt: now - 1000, expiresAt: now + 60000, fencingToken: 1 }
    }, now);
    assert.strictEqual(validActive.locked, true);
    assert.strictEqual(validActive.malformed, false);
    assert.ok(validActive.lock);
  });

  // --------------------------------------------------------------------------
  // TC-89: Malformed lock blocks all 7 lifecycle mutation paths and rejects acquisition with CORRUPTED_LOCK_STATE
  // --------------------------------------------------------------------------
  await test('TC-89: Malformed lock blocks all 7 lifecycle mutation paths and rejects acquisition with CORRUPTED_LOCK_STATE', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    // Set up user with a malformed lock record (corrupt ISO string expiresAt)
    setupUser(db, 'user-89', {
      monthlyMinuteLimit: 120,
      transcriptionReservedMinutes: 20,
      reconciliationLock: {
        lockId: 'corrupt-lock',
        lockedAt: now - 1000,
        expiresAt: '2026-12-01T00:00:00Z', // string is invalid
        fencingToken: 1
      }
    });

    // 1. acquireQuotaReconciliationLock MUST reject with CORRUPTED_LOCK_STATE and not overwrite
    const acqRes = await service.acquireQuotaReconciliationLock({
      userId: 'user-89',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'reconciliation-worker',
      now
    });
    assert.strictEqual(acqRes.success, false);
    assert.strictEqual(acqRes.errorCode, 'CORRUPTED_LOCK_STATE');

    const userDocAfterAcq = db.getDocDirect(USERS_COLLECTION, 'user-89');
    assert.strictEqual(userDocAfterAcq?.reconciliationLock?.lockId, 'corrupt-lock', 'Corrupt lock not overwritten');

    // 2. Set up candidate reservations for the 7 lifecycle paths
    const keyA = deriveQuotaReservationKey('user-89', 'res-89-a');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA, {
      reservationKey: keyA,
      reservationId: 'res-89-a',
      userId: 'user-89',
      status: 'reserved',
      operationId: 'op-89-a',
      estimatedMinutes: 10,
      leaseExpiresAt: now + 60_000,
      createdAt: new Date(now).toISOString()
    });

    const keyB = deriveQuotaReservationKey('user-89', 'res-89-b');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB, {
      reservationKey: keyB,
      reservationId: 'res-89-b',
      userId: 'user-89',
      status: 'inference_in_flight',
      operationId: 'op-89-b',
      inferenceOperationId: 'inf-89-b',
      estimatedMinutes: 10,
      leaseExpiresAt: now + 60_000,
      inferenceStartedAt: now - 5000,
      lastHeartbeatAt: now - 5000,
      createdAt: new Date(now).toISOString()
    });

    const keyC = deriveQuotaReservationKey('user-89', 'res-89-c');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyC, {
      reservationKey: keyC,
      reservationId: 'res-89-c',
      userId: 'user-89',
      status: 'inference_in_flight',
      operationId: 'op-89-c',
      inferenceOperationId: 'inf-89-c',
      estimatedMinutes: 10,
      leaseExpiresAt: now - 1000, // expired for scavenger
      inferenceStartedAt: now - 30_000,
      lastHeartbeatAt: now - 30_000,
      createdAt: new Date(now).toISOString()
    });

    // 3. Test all 7 lifecycle paths: all fail closed with zero document writes
    // Path 1: reserveQuota
    const resRes = await service.reserveQuota({ userId: 'user-89', reservationId: 'res-89-new', estimatedMinutes: 10, now });
    assert.strictEqual(resRes.success, false);
    assert.strictEqual(resRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 2: startInference
    const startRes = await service.startInference({ userId: 'user-89', reservationId: 'res-89-a', operationId: 'op-89-a', now });
    assert.strictEqual(startRes.success, false);
    assert.strictEqual(startRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 3: heartbeatQuota
    const hbRes = await service.heartbeatQuota({ userId: 'user-89', reservationId: 'res-89-b', operationId: 'op-89-b', now });
    assert.strictEqual(hbRes.success, false);
    assert.strictEqual(hbRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 4: settleQuota
    const settleRes = await service.settleQuota({ userId: 'user-89', reservationId: 'res-89-b', operationId: 'op-89-b', actualMinutes: 8, now });
    assert.strictEqual(settleRes.success, false);
    assert.strictEqual(settleRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 5: releaseQuota
    const releaseRes = await service.releaseQuota({ userId: 'user-89', reservationId: 'res-89-a', operationId: 'op-89-a', now });
    assert.strictEqual(releaseRes.success, false);
    assert.strictEqual(releaseRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // Path 6: reapExpiredReservations skips candidate without mutating
    const reapRes = await service.reapExpiredReservations({ pageSize: 10, now });
    assert.strictEqual(reapRes.skippedCount, 1);
    assert.strictEqual(reapRes.reclaimedCount, 0);
    assert.strictEqual(reapRes.recoveryRequiredCount, 0);
    assert.strictEqual(reapRes.diagnostics[0]?.code, 'USER_LOCKED_SKIPPED');

    // Path 7: recordLateCompletionEvidence
    const evidenceRes = await service.recordLateCompletionEvidence({
      userId: 'user-89',
      reservationId: 'res-89-b',
      inferenceOperationId: 'inf-89-b',
      audioDurationSeconds: 480,
      now
    });
    assert.strictEqual(evidenceRes.success, false);
    assert.strictEqual(evidenceRes.errorCode, 'USER_UNDER_RECONCILIATION');

    // 4. Verify zero writes occurred
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-89')?.transcriptionReservedMinutes, 20);
    assert.strictEqual(db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyA)?.status, 'reserved');
    assert.strictEqual(db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyB)?.status, 'inference_in_flight');
    assert.strictEqual(db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, keyC)?.status, 'inference_in_flight');
    assert.strictEqual(db.getDocDirect(QUOTA_LATE_EVIDENCE_COLLECTION, deriveLateEvidenceKey('user-89', 'res-89-b')), undefined);
    assert.strictEqual(db.getDocDirect(QUOTA_INTEGRITY_INCIDENTS_COLLECTION, deriveIntegrityIncidentKey('user-89', 'res-89-b')), undefined);
  });

  // --------------------------------------------------------------------------
  // TC-90: Fencing-counter validation and overflow protection on acquisition
  // --------------------------------------------------------------------------
  await test('TC-90: Fencing-counter validation and overflow protection on acquisition', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    // 1. Clean account with missing counter initializes to 1
    setupUser(db, 'user-90-clean', { monthlyMinuteLimit: 60 });
    const acq1 = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-clean',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acq1.success, true);
    assert.strictEqual(acq1.fencingToken, 1);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-90-clean')?.reconciliationFencingToken, 1);

    // 2. Counter explicitly null initializes to 1
    setupUser(db, 'user-90-null', { monthlyMinuteLimit: 60, reconciliationFencingToken: null });
    const acq2 = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-null',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acq2.success, true);
    assert.strictEqual(acq2.fencingToken, 1);

    // 3. Counter 0 increments to 1
    setupUser(db, 'user-90-zero', { monthlyMinuteLimit: 60, reconciliationFencingToken: 0 });
    const acq3 = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-zero',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acq3.success, true);
    assert.strictEqual(acq3.fencingToken, 1);

    // 4. Valid counter 5 increments to 6
    setupUser(db, 'user-90-five', { monthlyMinuteLimit: 60, reconciliationFencingToken: 5 });
    const acq4 = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-five',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acq4.success, true);
    assert.strictEqual(acq4.fencingToken, 6);

    // 5. Corrupt string counter is rejected with CORRUPTED_FENCING_TOKEN and not overwritten
    setupUser(db, 'user-90-str', { monthlyMinuteLimit: 60, reconciliationFencingToken: "five" });
    const acqStr = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-str',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acqStr.success, false);
    assert.strictEqual(acqStr.errorCode, 'CORRUPTED_FENCING_TOKEN');
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-90-str')?.reconciliationFencingToken, "five");

    // 6. Corrupt negative counter is rejected
    setupUser(db, 'user-90-neg', { monthlyMinuteLimit: 60, reconciliationFencingToken: -1 });
    const acqNeg = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-neg',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acqNeg.success, false);
    assert.strictEqual(acqNeg.errorCode, 'CORRUPTED_FENCING_TOKEN');

    // 7. Corrupt fractional counter is rejected
    setupUser(db, 'user-90-frac', { monthlyMinuteLimit: 60, reconciliationFencingToken: 3.14 });
    const acqFrac = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-frac',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acqFrac.success, false);
    assert.strictEqual(acqFrac.errorCode, 'CORRUPTED_FENCING_TOKEN');

    // 8. Corrupt non-numeric strings representing NaN and Infinity are rejected
    setupUser(db, 'user-90-nan', { monthlyMinuteLimit: 60, reconciliationFencingToken: "NaN" });
    const acqNan = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-nan',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acqNan.success, false);
    assert.strictEqual(acqNan.errorCode, 'CORRUPTED_FENCING_TOKEN');

    setupUser(db, 'user-90-inf', { monthlyMinuteLimit: 60, reconciliationFencingToken: "Infinity" });
    const acqInf = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-inf',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acqInf.success, false);
    assert.strictEqual(acqInf.errorCode, 'CORRUPTED_FENCING_TOKEN');

    // 9. Counter overflow rejected with FENCING_TOKEN_OVERFLOW
    setupUser(db, 'user-90-ovf', { monthlyMinuteLimit: 60, reconciliationFencingToken: Number.MAX_SAFE_INTEGER });
    const acqOvf = await service.acquireQuotaReconciliationLock({
      userId: 'user-90-ovf',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });
    assert.strictEqual(acqOvf.success, false);
    assert.strictEqual(acqOvf.errorCode, 'FENCING_TOKEN_OVERFLOW');
  });

  // --------------------------------------------------------------------------
  // TC-91: Absolute session ceiling enforcement (MAX_RECONCILIATION_SESSION_MS) during renewal
  // --------------------------------------------------------------------------
  await test('TC-91: Absolute session ceiling enforcement (MAX_RECONCILIATION_SESSION_MS) during renewal', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = 1700000000000;

    setupUser(db, 'user-91', { monthlyMinuteLimit: 60 });

    // 1. Acquire initial lock at t0 with 10 min lease (t0 + 600_000)
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-91',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      leaseDurationMs: 600_000,
      now: t0
    });
    assert.strictEqual(acq.success, true);
    const lockId = acq.lockId!;
    const fencingToken = acq.fencingToken!;

    // 2. Renewal sequence before each lease expires
    // At 8 min (t0 + 500_000, before t0 + 600_000): renew for 10 min -> expires at t0 + 1_100_000 (18.3 min)
    const renew1 = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 500_000
    });
    assert.strictEqual(renew1.success, true);
    assert.strictEqual(renew1.expiresAt, t0 + 500_000 + 600_000);

    // At 16 min (t0 + 1_000_000, before t0 + 1_100_000): renew for 10 min -> expires at t0 + 1_600_000 (26.6 min)
    const renew2 = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 1_000_000
    });
    assert.strictEqual(renew2.success, true);
    assert.strictEqual(renew2.expiresAt, t0 + 1_000_000 + 600_000);

    // At 25 min (t0 + 1_500_000): renew for 10 min -> expires at t0 + 2_100_000 (35 min)
    const renew3 = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 1_500_000
    });
    assert.strictEqual(renew3.success, true);

    // At 33 min (t0 + 2_000_000): renew for 10 min -> expires at t0 + 2_600_000 (43.3 min)
    const renew4 = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 2_000_000
    });
    assert.strictEqual(renew4.success, true);

    // At 41 min (t0 + 2_500_000): renew for 10 min -> expires at t0 + 3_100_000 (51.6 min)
    const renew5 = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 2_500_000
    });
    assert.strictEqual(renew5.success, true);

    // At 50 min (t0 + 3_000_000): renew for 5 min (300_000) -> expires at t0 + 3_300_000 (55 min)
    const renew6 = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 300_000,
      now: t0 + 3_000_000
    });
    assert.strictEqual(renew6.success, true);
    assert.strictEqual(renew6.expiresAt, t0 + 3_300_000);

    // 3. At 52 min (t0 + 3_120_000, before t0 + 3_300_000):
    // Requesting a 10 min extension (600_000ms) would result in:
    // t0 + 3_120_000 + 600_000 = t0 + 3_720_000 (62 minutes), which exceeds MAX_RECONCILIATION_SESSION_MS (3_600_000ms = 60 min).
    // MUST be rejected with SESSION_LIFETIME_EXCEEDED without silently shortening!
    const renewExceeded = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 3_120_000
    });
    assert.strictEqual(renewExceeded.success, false);
    assert.strictEqual(renewExceeded.errorCode, 'SESSION_LIFETIME_EXCEEDED');

    // Verify expiry was not modified by the failed renewal attempt
    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-91');
    assert.strictEqual(userDoc?.reconciliationLock?.expiresAt, t0 + 3_300_000);
    assert.strictEqual(userDoc?.reconciliationLock?.lockedAt, t0, 'lockedAt strictly preserved');

    // 4. Renewal that fits within the remaining ceiling (e.g. 5 minutes = 300_000ms -> t0 + 3_120_000 + 300_000 = t0 + 3_420_000 = 57 min <= 60 min) succeeds
    const renewFitting = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 300_000,
      now: t0 + 3_120_000
    });
    assert.strictEqual(renewFitting.success, true);
    assert.strictEqual(renewFitting.expiresAt, t0 + 3_120_000 + 300_000);

    // 5. Expired lock cannot be revived
    const renewExpired = await service.renewQuotaReconciliationLock({
      userId: 'user-91',
      lockId,
      fencingToken,
      extensionMs: 300_000,
      now: t0 + 3_420_001 // After expiry
    });
    assert.strictEqual(renewExpired.success, false);
    assert.strictEqual(renewExpired.errorCode, 'LOCK_EXPIRED');
  });

  // --------------------------------------------------------------------------
  // TC-92: Concurrent acquisition race (Promise.all) guarantees exactly one winner
  // --------------------------------------------------------------------------
  await test('TC-92: Concurrent acquisition race (Promise.all) guarantees exactly one winner', async () => {
    const db = new MockFirestoreDb();
    const service1 = new TranscriptionQuotaService(db);
    const service2 = new TranscriptionQuotaService(db);
    const now = 1700000000000;

    setupUser(db, 'user-92-race', { monthlyMinuteLimit: 60 });

    // Both instances race simultaneously to acquire lock on the same user account
    const results = await Promise.all([
      service1.acquireQuotaReconciliationLock({
        userId: 'user-92-race',
        lockedByHuman: 'operator-1@echonote.internal',
        lockedByService: 'worker-1',
        now
      }),
      service2.acquireQuotaReconciliationLock({
        userId: 'user-92-race',
        lockedByHuman: 'operator-2@echonote.internal',
        lockedByService: 'worker-2',
        now
      })
    ]);

    const successes = results.filter(r => r.success);
    const failures = results.filter(r => !r.success);

    assert.strictEqual(successes.length, 1, 'Exactly one concurrent acquisition must succeed');
    assert.strictEqual(failures.length, 1, 'Exactly one concurrent acquisition must fail');
    assert.strictEqual(failures[0].errorCode, 'USER_ALREADY_LOCKED');
    assert.strictEqual(successes[0].fencingToken, 1);

    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-92-race');
    assert.strictEqual(userDoc?.reconciliationFencingToken, 1);
    assert.strictEqual(userDoc?.reconciliationLock?.lockId, successes[0].lockId);
  });

  // --------------------------------------------------------------------------
  // TC-93: Multi-page scavenger cursor progression with interleaved locked and reclaimable candidates
  // --------------------------------------------------------------------------
  await test('TC-93: Multi-page scavenger cursor progression with interleaved locked and reclaimable candidates', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const fixedLease = 1700000000000;
    const now = fixedLease + 10000;

    // Set up users:
    // user-locked-1: locked account
    setupUser(db, 'user-l1', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 10 });
    await service.acquireQuotaReconciliationLock({
      userId: 'user-l1',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });

    // user-free-1: unlocked
    setupUser(db, 'user-f1', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 10 });

    // user-free-2: unlocked
    setupUser(db, 'user-f2', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 10 });

    // user-locked-2: locked account
    setupUser(db, 'user-l2', { monthlyMinuteLimit: 60, transcriptionReservedMinutes: 10 });
    await service.acquireQuotaReconciliationLock({
      userId: 'user-l2',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'service',
      now
    });

    // Candidate 1 (user-l1, lease t0 + 100): locked
    const key1 = deriveQuotaReservationKey('user-l1', 'res-1');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key1, {
      reservationKey: key1,
      reservationId: 'res-1',
      userId: 'user-l1',
      estimatedMinutes: 5,
      status: 'reserved',
      operationId: 'op-1',
      leaseExpiresAt: fixedLease + 100,
      createdAt: new Date(fixedLease).toISOString()
    });

    // Candidate 2 (user-f1, lease t0 + 200): reclaimable
    const key2 = deriveQuotaReservationKey('user-f1', 'res-2');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key2, {
      reservationKey: key2,
      reservationId: 'res-2',
      userId: 'user-f1',
      estimatedMinutes: 5,
      status: 'reserved',
      operationId: 'op-2',
      leaseExpiresAt: fixedLease + 200,
      createdAt: new Date(fixedLease).toISOString()
    });

    // Candidate 3 (user-f2, lease t0 + 300): reclaimable
    const key3 = deriveQuotaReservationKey('user-f2', 'res-3');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key3, {
      reservationKey: key3,
      reservationId: 'res-3',
      userId: 'user-f2',
      estimatedMinutes: 5,
      status: 'reserved',
      operationId: 'op-3',
      leaseExpiresAt: fixedLease + 300,
      createdAt: new Date(fixedLease).toISOString()
    });

    // Candidate 4 (user-l2, lease t0 + 400): locked
    const key4 = deriveQuotaReservationKey('user-l2', 'res-4');
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, key4, {
      reservationKey: key4,
      reservationId: 'res-4',
      userId: 'user-l2',
      estimatedMinutes: 5,
      status: 'reserved',
      operationId: 'op-4',
      leaseExpiresAt: fixedLease + 400,
      createdAt: new Date(fixedLease).toISOString()
    });

    // Page 1: pageSize = 2
    const page1 = await service.reapExpiredReservations({ pageSize: 2, now });
    assert.strictEqual(page1.scannedCount, 2);
    assert.strictEqual(page1.reclaimedCount, 1, 'Candidate 2 (user-f1) reclaimed');
    assert.strictEqual(page1.skippedCount, 1, 'Candidate 1 (user-l1) skipped');
    assert.strictEqual(page1.diagnostics[0]?.code, 'USER_LOCKED_SKIPPED');
    assert.ok(page1.nextPageToken, 'Page 1 returned continuation cursor');

    // Page 2: continue with startAfterKey
    const page2 = await service.reapExpiredReservations({ pageSize: 2, startAfterKey: page1.nextPageToken, now });
    assert.strictEqual(page2.scannedCount, 2);
    assert.strictEqual(page2.reclaimedCount, 1, 'Candidate 3 (user-f2) reclaimed');
    assert.strictEqual(page2.skippedCount, 1, 'Candidate 4 (user-l2) skipped');
    assert.strictEqual(page2.diagnostics[0]?.code, 'USER_LOCKED_SKIPPED');

    // Verify user aggregates
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-l1')?.transcriptionReservedMinutes, 10, 'Locked user 1 aggregate untouched');
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-f1')?.transcriptionReservedMinutes, 5, 'Free user 1 aggregate decremented');
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-f2')?.transcriptionReservedMinutes, 5, 'Free user 2 aggregate decremented');
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-l2')?.transcriptionReservedMinutes, 10, 'Locked user 2 aggregate untouched');
  });

  // --------------------------------------------------------------------------
  // TC-94: Strict timestamp range, exception-safe formatting, and malformed lock preservation
  // --------------------------------------------------------------------------
  await test('TC-94: Strict timestamp range, exception-safe formatting, and malformed lock preservation', async () => {
    const now = 1700000000000;

    // 1. formatTimestampSafe exception safety: never throws for extreme or malformed values
    assert.strictEqual(formatTimestampSafe(now), '2023-11-14T22:13:20.000Z');
    assert.strictEqual(formatTimestampSafe(Number.MAX_SAFE_INTEGER), '9007199254740991');
    assert.strictEqual(formatTimestampSafe(1e16), '10000000000000000');
    assert.strictEqual(formatTimestampSafe(8_640_000_000_000_001), '8640000000000001');
    assert.strictEqual(formatTimestampSafe(-8_640_000_000_000_001), '-8640000000000001');
    assert.strictEqual(formatTimestampSafe(NaN), 'NaN');
    assert.strictEqual(formatTimestampSafe(Infinity), 'Infinity');
    assert.strictEqual(formatTimestampSafe(-Infinity), '-Infinity');
    assert.strictEqual(formatTimestampSafe(1700000000000.5), '1700000000000.5');
    assert.strictEqual(formatTimestampSafe('not-a-number'), 'not-a-number');
    assert.strictEqual(formatTimestampSafe(null), 'null');
    assert.strictEqual(formatTimestampSafe(undefined), 'undefined');

    // 2. Out-of-range and invalid timestamps in isUserReconciliationLocked
    // Number.MAX_SAFE_INTEGER
    const maxSafeLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: now - 1000, expiresAt: Number.MAX_SAFE_INTEGER }
    }, now);
    assert.strictEqual(maxSafeLock.locked, true);
    assert.strictEqual(maxSafeLock.malformed, true);

    // Value beyond MAX_VALID_TIMESTAMP_MS (4_102_444_800_000)
    const beyondMaxLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: now - 1000, expiresAt: MAX_VALID_TIMESTAMP_MS + 1 }
    }, now);
    assert.strictEqual(beyondMaxLock.locked, true);
    assert.strictEqual(beyondMaxLock.malformed, true);

    // Value before MIN_VALID_TIMESTAMP_MS (1_577_836_800_000)
    const beforeMinLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: MIN_VALID_TIMESTAMP_MS - 1, expiresAt: now + 60_000 }
    }, now);
    assert.strictEqual(beforeMinLock.locked, true);
    assert.strictEqual(beforeMinLock.malformed, true);

    // Negative and zero values
    const zeroLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: 0, expiresAt: now + 60_000 }
    }, now);
    assert.strictEqual(zeroLock.locked, true);
    assert.strictEqual(zeroLock.malformed, true);

    const negLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: -100, expiresAt: now + 60_000 }
    }, now);
    assert.strictEqual(negLock.locked, true);
    assert.strictEqual(negLock.malformed, true);

    // Fractional milliseconds
    const fracLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: now - 1000.5, expiresAt: now + 60_000 }
    }, now);
    assert.strictEqual(fracLock.locked, true);
    assert.strictEqual(fracLock.malformed, true);

    const fracExpiryLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: now - 1000, expiresAt: now + 60_000.25 }
    }, now);
    assert.strictEqual(fracExpiryLock.locked, true);
    assert.strictEqual(fracExpiryLock.malformed, true);

    // NaN and Infinities
    const nanLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: NaN, expiresAt: now + 60_000 }
    }, now);
    assert.strictEqual(nanLock.locked, true);
    assert.strictEqual(nanLock.malformed, true);

    const infLock = isUserReconciliationLocked({
      reconciliationLock: { lockId: 'l1', fencingToken: 1, lockedAt: now - 1000, expiresAt: Infinity }
    }, now);
    assert.strictEqual(infLock.locked, true);
    assert.strictEqual(infLock.malformed, true);

    // 3. Malformed persisted locks remain blocked and are NOT overwritten
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-tc94', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'bad-lock-1',
        fencingToken: 1,
        lockedAt: now - 1000,
        expiresAt: Number.MAX_SAFE_INTEGER
      }
    });

    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc94',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      now
    });
    assert.strictEqual(acq.success, false);
    assert.strictEqual(acq.errorCode, 'CORRUPTED_LOCK_STATE');

    // Verify persisted lock was untouched
    const userDoc = db.getDocDirect(USERS_COLLECTION, 'user-tc94');
    assert.strictEqual(userDoc?.reconciliationLock?.expiresAt, Number.MAX_SAFE_INTEGER);
    assert.strictEqual(userDoc?.reconciliationLock?.lockId, 'bad-lock-1');

    // Verify lifecycle mutations remain blocked
    const res = await service.reserveQuota({
      userId: 'user-tc94',
      reservationId: 'res-94',
      estimatedMinutes: 5,
      now
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'USER_UNDER_RECONCILIATION');
  });

  // --------------------------------------------------------------------------
  // TC-95: Future-dated lock acquisition protection and clock-skew bounds
  // --------------------------------------------------------------------------
  await test('TC-95: Future-dated lock acquisition protection and clock-skew bounds', async () => {
    const now = 1700000000000;

    // 1. lockedAt within the 60-second allowance succeeds
    const withinAllowance = isUserReconciliationLocked({
      reconciliationLock: {
        lockId: 'l-skew-1',
        fencingToken: 1,
        lockedAt: now + 30_000,
        expiresAt: now + 90_000
      }
    }, now);
    assert.strictEqual(withinAllowance.locked, true);
    assert.strictEqual(withinAllowance.malformed, false);

    // 2. lockedAt exactly at the 60-second boundary succeeds
    const exactBoundary = isUserReconciliationLocked({
      reconciliationLock: {
        lockId: 'l-skew-2',
        fencingToken: 1,
        lockedAt: now + MAX_LOCK_CLOCK_SKEW_MS,
        expiresAt: now + MAX_LOCK_CLOCK_SKEW_MS + 60_000
      }
    }, now);
    assert.strictEqual(exactBoundary.locked, true);
    assert.strictEqual(exactBoundary.malformed, false);

    // 3. lockedAt 1ms beyond the 60-second boundary is rejected as malformed
    const beyondBoundary = isUserReconciliationLocked({
      reconciliationLock: {
        lockId: 'l-skew-3',
        fencingToken: 1,
        lockedAt: now + MAX_LOCK_CLOCK_SKEW_MS + 1,
        expiresAt: now + MAX_LOCK_CLOCK_SKEW_MS + 60_000
      }
    }, now);
    assert.strictEqual(beyondBoundary.locked, true);
    assert.strictEqual(beyondBoundary.malformed, true);
    assert.ok(beyondBoundary.reason?.includes('future-dated acquisition'));

    // 4. Verify invalid future-dated lock cannot extend the session ceiling
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-tc95', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'l-future',
        fencingToken: 1,
        lockedAt: now + 120_000, // 2 minutes in future
        expiresAt: now + 240_000
      }
    });

    const renew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc95',
      lockId: 'l-future',
      fencingToken: 1,
      extensionMs: 60_000,
      now
    });
    assert.strictEqual(renew.success, false);
    assert.strictEqual(renew.errorCode, 'CORRUPTED_LOCK_STATE');

    // 5. Verify blocked lifecycle paths produce zero writes
    const preUser = JSON.stringify(db.getDocDirect(USERS_COLLECTION, 'user-tc95'));
    const preDocs = db.getCollectionRecords(QUOTA_RESERVATIONS_COLLECTION).length;

    const res = await service.reserveQuota({
      userId: 'user-tc95',
      reservationId: 'res-95',
      estimatedMinutes: 5,
      now
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'USER_UNDER_RECONCILIATION');

    const postUser = JSON.stringify(db.getDocDirect(USERS_COLLECTION, 'user-tc95'));
    const postDocs = db.getCollectionRecords(QUOTA_RESERVATIONS_COLLECTION).length;

    assert.strictEqual(preUser, postUser, 'User document strictly unchanged');
    assert.strictEqual(preDocs, postDocs, 'Zero reservation documents written');
  });

  // --------------------------------------------------------------------------
  // TC-96: Exact renewal ceiling boundary and session arithmetic safety
  // --------------------------------------------------------------------------
  await test('TC-96: Exact renewal ceiling boundary and session arithmetic safety', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = 1700000000000;

    setupUser(db, 'user-tc96', { monthlyMinuteLimit: 60 });

    // Acquire initial lock at t0 with 10 min lease (t0 + 600_000)
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc96',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 600_000,
      now: t0
    });
    assert.strictEqual(acq.success, true);
    const lockId = acq.lockId!;
    const fencingToken = acq.fencingToken!;

    // Perform continuous renewals at 8, 16, 25, 33, 41 minutes before leases expire
    await service.renewQuotaReconciliationLock({ userId: 'user-tc96', lockId, fencingToken, extensionMs: 600_000, now: t0 + 500_000 });
    await service.renewQuotaReconciliationLock({ userId: 'user-tc96', lockId, fencingToken, extensionMs: 600_000, now: t0 + 1_000_000 });
    await service.renewQuotaReconciliationLock({ userId: 'user-tc96', lockId, fencingToken, extensionMs: 600_000, now: t0 + 1_500_000 });
    await service.renewQuotaReconciliationLock({ userId: 'user-tc96', lockId, fencingToken, extensionMs: 600_000, now: t0 + 2_000_000 });
    await service.renewQuotaReconciliationLock({ userId: 'user-tc96', lockId, fencingToken, extensionMs: 600_000, now: t0 + 2_500_000 });
    // At t0 + 2_500_000, current lock expires at t0 + 3_100_000.

    // 1. Renewal whose proposed expiry exactly equals the one-hour ceiling succeeds
    // At t0 + 3_000_000 (50 min), renew with 600_000ms extension -> newExpiresAt = t0 + 3_600_000 (exactly 60 min ceiling):
    const renewExact = await service.renewQuotaReconciliationLock({
      userId: 'user-tc96',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 3_000_000
    });
    assert.strictEqual(renewExact.success, true);
    assert.strictEqual(renewExact.expiresAt, t0 + 3_600_000);

    // 2. Renewal 1ms beyond the ceiling fails with SESSION_LIFETIME_EXCEEDED
    setupUser(db, 'user-tc96-over', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'lock-over',
        fencingToken: 1,
        lockedAt: t0,
        expiresAt: t0 + 3_100_000,
        lockedByHuman: 'admin@echonote.internal',
        lockedByService: 'test'
      }
    });

    // At t0 + 3_000_001 (50 min + 1ms), requesting 600_000ms extension -> newExpiresAt = t0 + 3_600_001 (exceeds t0 + 3_600_000 by 1ms)
    const renewOver = await service.renewQuotaReconciliationLock({
      userId: 'user-tc96-over',
      lockId: 'lock-over',
      fencingToken: 1,
      extensionMs: 600_000,
      now: t0 + 3_000_001
    });
    assert.strictEqual(renewOver.success, false);
    assert.strictEqual(renewOver.errorCode, 'SESSION_LIFETIME_EXCEEDED');

    // Expiry in Firestore was untouched
    const userDocOver = db.getDocDirect(USERS_COLLECTION, 'user-tc96-over');
    assert.strictEqual(userDocOver?.reconciliationLock?.expiresAt, t0 + 3_100_000);

    // 3. Repeated renewals cannot exceed original ceiling
    // On user-tc96 whose lock expires at t0 + 3_600_000:
    const renewFinal = await service.renewQuotaReconciliationLock({
      userId: 'user-tc96',
      lockId,
      fencingToken,
      extensionMs: MIN_RECONCILIATION_LOCK_LEASE_MS, // 5000ms
      now: t0 + 3_596_000 // would expire at t0 + 3_601_000
    });
    assert.strictEqual(renewFinal.success, false);
    assert.strictEqual(renewFinal.errorCode, 'SESSION_LIFETIME_EXCEEDED');
  });

  // --------------------------------------------------------------------------
  // TC-97: Caller-supplied clock validation and exception isolation
  // --------------------------------------------------------------------------
  await test('TC-97: Caller-supplied clock validation and exception isolation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-tc97', { monthlyMinuteLimit: 60 });

    // 1. Omitted now uses documented default behavior (Date.now())
    const acqDefault = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc97',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test'
    });
    assert.strictEqual(acqDefault.success, true);
    assert.ok(typeof acqDefault.expiresAt === 'number');
    const lockId = acqDefault.lockId!;
    const fencingToken = acqDefault.fencingToken!;

    // 2. Invalid supplied values return INVALID_TIMESTAMP across acquire, renew, release
    const invalidClocks = [
      NaN,
      Infinity,
      -Infinity,
      -500,
      0,
      1700000000000.5,
      MIN_VALID_TIMESTAMP_MS - 1,
      MAX_VALID_TIMESTAMP_MS + 1,
      Number.MAX_SAFE_INTEGER
    ];

    for (const badClock of invalidClocks) {
      // Test acquire
      const badAcq = await service.acquireQuotaReconciliationLock({
        userId: 'user-tc97',
        lockedByHuman: 'admin@echonote.internal',
        lockedByService: 'test',
        now: badClock as any
      });
      assert.strictEqual(badAcq.success, false);
      assert.strictEqual(badAcq.errorCode, 'INVALID_TIMESTAMP');

      // Test renew
      const badRenew = await service.renewQuotaReconciliationLock({
        userId: 'user-tc97',
        lockId,
        fencingToken,
        now: badClock as any
      });
      assert.strictEqual(badRenew.success, false);
      assert.strictEqual(badRenew.errorCode, 'INVALID_TIMESTAMP');

      // Test release
      const badRelease = await service.releaseQuotaReconciliationLock({
        userId: 'user-tc97',
        lockId,
        fencingToken,
        now: badClock as any
      });
      assert.strictEqual(badRelease.success, false);
      assert.strictEqual(badRelease.errorCode, 'INVALID_TIMESTAMP');
    }

    // 3. Invalid clock values do not mutate documents
    const doc = db.getDocDirect(USERS_COLLECTION, 'user-tc97');
    assert.strictEqual(doc?.reconciliationLock?.lockId, lockId);
    assert.strictEqual(doc?.reconciliationFencingToken, fencingToken);

    // 4. Valid deterministic timestamps continue to work
    setupUser(db, 'user-tc97-b', { monthlyMinuteLimit: 60 });
    const acqValid = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc97-b',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 60_000,
      now: 1700000000000
    });
    assert.strictEqual(acqValid.success, true);
    assert.strictEqual(acqValid.fencingToken, 1);

    const renewValid = await service.renewQuotaReconciliationLock({
      userId: 'user-tc97-b',
      lockId: acqValid.lockId!,
      fencingToken: acqValid.fencingToken!,
      extensionMs: 60_000,
      now: 1700000000000 + 30_000
    });
    assert.strictEqual(renewValid.success, true);
    assert.strictEqual(renewValid.expiresAt, 1700000000000 + 30_000 + 60_000);
  });

  // --------------------------------------------------------------------------
  // TC-98: Acquisition expiry range validation and boundary rejection
  // --------------------------------------------------------------------------
  await test('TC-98: Acquisition expiry range validation and boundary rejection', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const normalNow = 1700000000000;

    setupUser(db, 'user-tc98', { monthlyMinuteLimit: 60 });

    // 1. Normal acquisition produces a valid expiry
    const normalAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc98',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 120_000,
      now: normalNow
    });
    assert.strictEqual(normalAcq.success, true);
    assert.strictEqual(normalAcq.expiresAt, normalNow + 120_000);
    assert.ok(isValidReconciliationTimestamp(normalAcq.expiresAt!));

    // Release lock to test boundary acquisitions
    await service.releaseQuotaReconciliationLock({
      userId: 'user-tc98',
      lockId: normalAcq.lockId!,
      fencingToken: normalAcq.fencingToken!,
      now: normalNow + 10_000
    });

    // 2. Acquisition near upper boundary where generated expiry exceeds MAX_VALID_TIMESTAMP_MS
    // If now = MAX_VALID_TIMESTAMP_MS - 50_000, and lease is 120_000ms:
    // expiresAt = MAX_VALID_TIMESTAMP_MS + 70_000 > MAX_VALID_TIMESTAMP_MS
    const boundaryNow = MAX_VALID_TIMESTAMP_MS - 50_000;

    const outOfRangeAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc98',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 120_000,
      now: boundaryNow
    });
    assert.strictEqual(outOfRangeAcq.success, false);
    assert.strictEqual(outOfRangeAcq.errorCode, 'EXPIRY_TIMESTAMP_OUT_OF_RANGE');

    // 3. Rejection causes zero writes; no invalid lock is persisted
    const userDocAfter = db.getDocDirect(USERS_COLLECTION, 'user-tc98');
    assert.strictEqual(userDocAfter?.reconciliationLock, null, 'reconciliationLock remains cleared');
    assert.strictEqual(userDocAfter?.reconciliationFencingToken, normalAcq.fencingToken, 'Fencing token not incremented');

    // 4. Acquisition at the upper boundary where full session ceiling fits (now = MAX_VALID_TIMESTAMP_MS - MAX_RECONCILIATION_SESSION_MS) succeeds
    const exactMaxNow = MAX_VALID_TIMESTAMP_MS - MAX_RECONCILIATION_SESSION_MS;
    const exactMaxAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc98',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 5_000,
      now: exactMaxNow
    });
    assert.strictEqual(exactMaxAcq.success, true);
    assert.strictEqual(exactMaxAcq.expiresAt, exactMaxNow + 5_000);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc98')?.reconciliationLock?.expiresAt, exactMaxNow + 5_000);

    // 5. Existing lease-clamping behavior preserved (requests below min clamped to 5_000ms; above max clamped to 600_000ms)
    await service.releaseQuotaReconciliationLock({
      userId: 'user-tc98',
      lockId: exactMaxAcq.lockId!,
      fencingToken: exactMaxAcq.fencingToken!,
      now: exactMaxNow + 1_000
    });

    const clampedAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc98',
      lockedByHuman: 'admin',
      lockedByService: 'test',
      leaseDurationMs: 1_000, // below 5_000ms min
      now: normalNow
    });
    assert.strictEqual(clampedAcq.success, true);
    assert.strictEqual(clampedAcq.expiresAt, normalNow + 5_000, 'Clamped to MIN_RECONCILIATION_LOCK_LEASE_MS');
  });

  // --------------------------------------------------------------------------
  // TC-99: Renewal expiry range validation and session ceiling boundary
  // --------------------------------------------------------------------------
  await test('TC-99: Renewal expiry range validation and session ceiling boundary', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const normalNow = 1700000000000;

    setupUser(db, 'user-tc99', { monthlyMinuteLimit: 60 });

    // 1. Normal renewal produces a valid expiry
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc99',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 60_000,
      now: normalNow
    });
    assert.strictEqual(acq.success, true);
    const lockId = acq.lockId!;
    const fencingToken = acq.fencingToken!;

    const normalRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc99',
      lockId,
      fencingToken,
      extensionMs: 60_000,
      now: normalNow + 30_000
    });
    assert.strictEqual(normalRenew.success, true);
    assert.strictEqual(normalRenew.expiresAt, normalNow + 30_000 + 60_000);
    assert.ok(isValidReconciliationTimestamp(normalRenew.expiresAt!));

    // 2. Renewal near upper timestamp boundary rejects out-of-range proposed expiry
    setupUser(db, 'user-tc99-near-max', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'lock-near-max',
        fencingToken: 1,
        lockedAt: MAX_VALID_TIMESTAMP_MS - 200_000,
        expiresAt: MAX_VALID_TIMESTAMP_MS - 100_000,
        lockedByHuman: 'admin',
        lockedByService: 'test'
      }
    });

    // Request extension that would push newExpiresAt beyond MAX_VALID_TIMESTAMP_MS
    // now = MAX_VALID_TIMESTAMP_MS - 150_000, extension = 200_000 -> newExpiresAt = MAX_VALID_TIMESTAMP_MS + 50_000
    const outOfRangeRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc99-near-max',
      lockId: 'lock-near-max',
      fencingToken: 1,
      extensionMs: 200_000,
      now: MAX_VALID_TIMESTAMP_MS - 150_000
    });
    assert.strictEqual(outOfRangeRenew.success, false);
    assert.strictEqual(outOfRangeRenew.errorCode, 'EXPIRY_TIMESTAMP_OUT_OF_RANGE');

    // Verify zero writes occurred
    const docAfter = db.getDocDirect(USERS_COLLECTION, 'user-tc99-near-max');
    assert.strictEqual(docAfter?.reconciliationLock?.expiresAt, MAX_VALID_TIMESTAMP_MS - 100_000);

    // 3. Session ceiling equality remains allowed when result is within supported range
    const t0 = normalNow;
    setupUser(db, 'user-tc99-ceil', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'lock-ceil',
        fencingToken: 1,
        lockedAt: t0,
        expiresAt: t0 + 3_100_000,
        lockedByHuman: 'admin',
        lockedByService: 'test'
      }
    });

    // Ceiling is t0 + 3_600_000. At t0 + 3_000_000, extension of 600_000ms produces exactly t0 + 3_600_000
    const exactCeilRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc99-ceil',
      lockId: 'lock-ceil',
      fencingToken: 1,
      extensionMs: 600_000,
      now: t0 + 3_000_000
    });
    assert.strictEqual(exactCeilRenew.success, true);
    assert.strictEqual(exactCeilRenew.expiresAt, t0 + 3_600_000);

    // 4. One millisecond beyond session ceiling remains rejected
    setupUser(db, 'user-tc99-over', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'lock-over',
        fencingToken: 1,
        lockedAt: t0,
        expiresAt: t0 + 3_100_000,
        lockedByHuman: 'admin',
        lockedByService: 'test'
      }
    });

    // At t0 + 3_000_001, extension of 600_000ms produces t0 + 3_600_001
    const overCeilRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc99-over',
      lockId: 'lock-over',
      fencingToken: 1,
      extensionMs: 600_000,
      now: t0 + 3_000_001
    });
    assert.strictEqual(overCeilRenew.success, false);
    assert.strictEqual(overCeilRenew.errorCode, 'SESSION_LIFETIME_EXCEEDED');

    // 5. Initial lock acquisition too close to MAX_VALID_TIMESTAMP_MS to support full session policy
    setupUser(db, 'user-tc99-overflow-ceil', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'lock-overflow',
        fencingToken: 1,
        lockedAt: MAX_VALID_TIMESTAMP_MS - 1_000_000, // 1000s before max (less than 3600s session)
        expiresAt: MAX_VALID_TIMESTAMP_MS - 500_000,
        lockedByHuman: 'admin',
        lockedByService: 'test'
      }
    });

    const overflowCeilRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc99-overflow-ceil',
      lockId: 'lock-overflow',
      fencingToken: 1,
      extensionMs: 5_000,
      now: MAX_VALID_TIMESTAMP_MS - 600_000
    });
    assert.strictEqual(overflowCeilRenew.success, false);
    assert.strictEqual(overflowCeilRenew.errorCode, 'EXPIRY_TIMESTAMP_OUT_OF_RANGE');

    // Zero writes
    assert.strictEqual(
      db.getDocDirect(USERS_COLLECTION, 'user-tc99-overflow-ceil')?.reconciliationLock?.expiresAt,
      MAX_VALID_TIMESTAMP_MS - 500_000
    );
  });

  // --------------------------------------------------------------------------
  // TC-100: Acquisition full-session ceiling validation and boundary handling
  // --------------------------------------------------------------------------
  await test('TC-100: Acquisition full-session ceiling validation and boundary handling', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const normalNow = 1700000000000;

    setupUser(db, 'user-tc100', { monthlyMinuteLimit: 60 });

    // 1. Normal acquisition with sufficient timestamp headroom succeeds
    const normalAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc100',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 60_000,
      now: normalNow
    });
    assert.strictEqual(normalAcq.success, true);
    assert.strictEqual(normalAcq.expiresAt, normalNow + 60_000);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc100')?.reconciliationLock?.expiresAt, normalNow + 60_000);

    // Release to test boundaries
    await service.releaseQuotaReconciliationLock({
      userId: 'user-tc100',
      lockId: normalAcq.lockId!,
      fencingToken: normalAcq.fencingToken!,
      now: normalNow + 1_000
    });

    const baselineDoc = db.getDocDirect(USERS_COLLECTION, 'user-tc100');
    assert.strictEqual(baselineDoc?.reconciliationLock, null);
    const baselineToken = baselineDoc?.reconciliationFencingToken;

    // 2. Acquisition near upper boundary where initial lease fits but full 1-hour session ceiling does not
    // now = MAX_VALID_TIMESTAMP_MS - 100_000 (100 seconds before max timestamp)
    // lease = 50_000ms -> expiresAt = MAX_VALID_TIMESTAMP_MS - 50_000 <= MAX_VALID_TIMESTAMP_MS (fits!)
    // maxSessionCeiling = now + 3_600_000 = MAX_VALID_TIMESTAMP_MS + 3_500_000 > MAX_VALID_TIMESTAMP_MS (does NOT fit!)
    const nearMaxNow = MAX_VALID_TIMESTAMP_MS - 100_000;
    const ceilingExceededAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc100',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 50_000,
      now: nearMaxNow
    });
    assert.strictEqual(ceilingExceededAcq.success, false);
    assert.strictEqual(ceilingExceededAcq.errorCode, 'EXPIRY_TIMESTAMP_OUT_OF_RANGE');
    assert.ok(ceilingExceededAcq.error?.includes('session ceiling'));

    // Zero writes assertion: document is unmodified, lock is null, fencing token unchanged
    const docAfterCeilingReject = db.getDocDirect(USERS_COLLECTION, 'user-tc100');
    assert.strictEqual(docAfterCeilingReject?.reconciliationLock, null);
    assert.strictEqual(docAfterCeilingReject?.reconciliationFencingToken, baselineToken);

    // 3. Exact boundary where now + MAX_RECONCILIATION_SESSION_MS === MAX_VALID_TIMESTAMP_MS succeeds
    const exactCeilNow = MAX_VALID_TIMESTAMP_MS - MAX_RECONCILIATION_SESSION_MS;
    const exactCeilAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc100',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 5_000,
      now: exactCeilNow
    });
    assert.strictEqual(exactCeilAcq.success, true);
    assert.strictEqual(exactCeilAcq.expiresAt, exactCeilNow + 5_000);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc100')?.reconciliationLock?.expiresAt, exactCeilNow + 5_000);

    // Release exact ceiling lock
    await service.releaseQuotaReconciliationLock({
      userId: 'user-tc100',
      lockId: exactCeilAcq.lockId!,
      fencingToken: exactCeilAcq.fencingToken!,
      now: exactCeilNow + 1_000
    });

    const baselineToken2 = db.getDocDirect(USERS_COLLECTION, 'user-tc100')?.reconciliationFencingToken;

    // 4. One millisecond beyond exact boundary (now = exactCeilNow + 1) fails with EXPIRY_TIMESTAMP_OUT_OF_RANGE
    const overCeilNow = exactCeilNow + 1;
    const overCeilAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc100',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 5_000,
      now: overCeilNow
    });
    assert.strictEqual(overCeilAcq.success, false);
    assert.strictEqual(overCeilAcq.errorCode, 'EXPIRY_TIMESTAMP_OUT_OF_RANGE');
    assert.ok(overCeilAcq.error?.includes('session ceiling'));

    // Zero writes assertion
    const docAfterOverCeil = db.getDocDirect(USERS_COLLECTION, 'user-tc100');
    assert.strictEqual(docAfterOverCeil?.reconciliationLock, null);
    assert.strictEqual(docAfterOverCeil?.reconciliationFencingToken, baselineToken2);

    // 5. Existing lease clamping remains unchanged
    const clampedAcq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc100',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 1_000, // below 5_000ms minimum -> clamped to 5_000ms
      now: normalNow + 10_000
    });
    assert.strictEqual(clampedAcq.success, true);
    assert.strictEqual(clampedAcq.expiresAt, normalNow + 10_000 + 5_000);
  });

  // --------------------------------------------------------------------------
  // TC-101: Renewal cannot shorten an active lease
  // --------------------------------------------------------------------------
  await test('TC-101: Renewal cannot shorten an active lease', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = 1700000000000;

    setupUser(db, 'user-tc101', { monthlyMinuteLimit: 60 });

    // Acquire initial lock with 300,000ms (5 min) lease: expiresAt = t0 + 300,000
    const acq = await service.acquireQuotaReconciliationLock({
      userId: 'user-tc101',
      lockedByHuman: 'admin@echonote.internal',
      lockedByService: 'test',
      leaseDurationMs: 300_000,
      now: t0
    });
    assert.strictEqual(acq.success, true);
    const lockId = acq.lockId!;
    const fencingToken = acq.fencingToken!;
    const initialExpiresAt = t0 + 300_000;
    assert.strictEqual(acq.expiresAt, initialExpiresAt);

    // 1. Renewal earlier than current expiry: caller renews early with a small extension
    // At now = t0 + 10_000, extensionMs = 50_000 -> newExpiresAt = t0 + 60_000 < initialExpiresAt (300,000)
    // This would shorten the active lease by 240 seconds.
    const shortenRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 50_000,
      now: t0 + 10_000
    });
    assert.strictEqual(shortenRenew.success, false);
    assert.strictEqual(shortenRenew.errorCode, 'INVALID_LEASE_EXTENSION');
    assert.ok(shortenRenew.error?.includes('must be strictly later than current lock expiry'));

    // Zero writes assertion: document is unmodified, expiresAt remains initialExpiresAt
    const docAfterShorten = db.getDocDirect(USERS_COLLECTION, 'user-tc101');
    assert.strictEqual(docAfterShorten?.reconciliationLock?.expiresAt, initialExpiresAt);
    assert.strictEqual(docAfterShorten?.reconciliationLock?.lockId, lockId);
    assert.strictEqual(docAfterShorten?.reconciliationLock?.fencingToken, fencingToken);
    assert.strictEqual(docAfterShorten?.reconciliationLock?.lockedAt, t0);

    // 2. Renewal equal to current expiry: extension lands exactly on current expiresAt
    // At now = t0 + 200_000, extensionMs = 100_000 -> newExpiresAt = t0 + 300_000 == initialExpiresAt
    // This provides zero extension and must be rejected.
    const equalRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 100_000,
      now: t0 + 200_000
    });
    assert.strictEqual(equalRenew.success, false);
    assert.strictEqual(equalRenew.errorCode, 'INVALID_LEASE_EXTENSION');
    assert.ok(equalRenew.error?.includes('must be strictly later than current lock expiry'));

    // Zero writes assertion
    const docAfterEqual = db.getDocDirect(USERS_COLLECTION, 'user-tc101');
    assert.strictEqual(docAfterEqual?.reconciliationLock?.expiresAt, initialExpiresAt);

    // 3. Renewal strictly extending expiry succeeds
    // At now = t0 + 200_000, extensionMs = 200_000 -> newExpiresAt = t0 + 400_000 > initialExpiresAt (300,000)
    const validRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 200_000,
      now: t0 + 200_000
    });
    assert.strictEqual(validRenew.success, true);
    assert.strictEqual(validRenew.expiresAt, t0 + 400_000);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc101')?.reconciliationLock?.expiresAt, t0 + 400_000);
    // Verify lockedAt remained immutable
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc101')?.reconciliationLock?.lockedAt, t0);

    // 4. Renewal reaching exact 1-hour session ceiling succeeds
    // Session ceiling is t0 + 3_600_000. Step renewals up to near 3_000_000
    const stepRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 350_000 // newExpiresAt = t0 + 950_000
    });
    assert.strictEqual(stepRenew.success, true);

    const stepRenew2 = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 900_000 // newExpiresAt = t0 + 1_500_000
    });
    assert.strictEqual(stepRenew2.success, true);

    const stepRenew3 = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 1_450_000 // newExpiresAt = t0 + 2_050_000
    });
    assert.strictEqual(stepRenew3.success, true);

    const stepRenew4 = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 2_000_000 // newExpiresAt = t0 + 2_600_000
    });
    assert.strictEqual(stepRenew4.success, true);

    const stepRenew5 = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 2_550_000 // newExpiresAt = t0 + 3_150_000
    });
    assert.strictEqual(stepRenew5.success, true);

    // Now at now = t0 + 3_000_000, lock expires at t0 + 3_150_000 (active).
    // Extension of 600_000ms gives exactly t0 + 3_600_000 (exact session ceiling).
    const exactCeilRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 3_000_000
    });
    assert.strictEqual(exactCeilRenew.success, true);
    assert.strictEqual(exactCeilRenew.expiresAt, t0 + 3_600_000);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc101')?.reconciliationLock?.expiresAt, t0 + 3_600_000);

    // 5. Renewal beyond session ceiling continues to reject with SESSION_LIFETIME_EXCEEDED
    // At now = t0 + 3_000_001, extension of 600_000ms -> t0 + 3_600_001 > t0 + 3_600_000
    const overCeilRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101',
      lockId,
      fencingToken,
      extensionMs: 600_000,
      now: t0 + 3_000_001
    });
    assert.strictEqual(overCeilRenew.success, false);
    assert.strictEqual(overCeilRenew.errorCode, 'SESSION_LIFETIME_EXCEEDED');

    // Zero writes assertion: document is unmodified, expiresAt remains exact ceiling
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-tc101')?.reconciliationLock?.expiresAt, t0 + 3_600_000);

    // 6. Renewal beyond supported timestamp range continues to reject with EXPIRY_TIMESTAMP_OUT_OF_RANGE
    setupUser(db, 'user-tc101-near-max', {
      monthlyMinuteLimit: 60,
      reconciliationLock: {
        lockId: 'lock-near-max',
        fencingToken: 1,
        lockedAt: MAX_VALID_TIMESTAMP_MS - 200_000,
        expiresAt: MAX_VALID_TIMESTAMP_MS - 100_000,
        lockedByHuman: 'admin',
        lockedByService: 'test'
      }
    });

    // Request extension that pushes newExpiresAt beyond MAX_VALID_TIMESTAMP_MS
    const outOfRangeRenew = await service.renewQuotaReconciliationLock({
      userId: 'user-tc101-near-max',
      lockId: 'lock-near-max',
      fencingToken: 1,
      extensionMs: 200_000,
      now: MAX_VALID_TIMESTAMP_MS - 150_000
    });
    assert.strictEqual(outOfRangeRenew.success, false);
    assert.strictEqual(outOfRangeRenew.errorCode, 'EXPIRY_TIMESTAMP_OUT_OF_RANGE');

    // Zero writes assertion
    assert.strictEqual(
      db.getDocDirect(USERS_COLLECTION, 'user-tc101-near-max')?.reconciliationLock?.expiresAt,
      MAX_VALID_TIMESTAMP_MS - 100_000
    );
  });

  // ==========================================================================
  // Group 8: Recovery Reconciliation (reconcileRecoveryReservation)
  // ==========================================================================

  await test('TC-102: Recovery settlement with valid late completion evidence settles once and debits accurately', async () => {
    const db = new MockFirestoreDb();
    setupUser(db, 'user-rec-102', { plan: 'pro', monthlyMinuteLimit: 60, monthlyMinutesUsed: 10 });
    const service = new TranscriptionQuotaService(db);
    const now = 1_750_000_000_000;

    const r = await service.reserveQuota({ userId: 'user-rec-102', reservationId: 'res-102', estimatedMinutes: 3, leaseDurationMs: 5000, now });
    assert.strictEqual(r.success, true);
    const s = await service.startInference({ userId: 'user-rec-102', reservationId: 'res-102', operationId: r.operationId!, leaseDurationMs: 5000, now });
    assert.strictEqual(s.success, true);

    // Scavenger moves to recovery_required
    const reap = await service.reapExpiredReservations({ now: now + 10_000 });
    assert.strictEqual(reap.recoveryRequiredCount, 1);

    // Stale worker submits late completion evidence (250s => 5 billable minutes)
    const ev = await service.recordLateCompletionEvidence({
      userId: 'user-rec-102',
      reservationId: 'res-102',
      inferenceOperationId: s.inferenceOperationId!,
      audioDurationSeconds: 250,
      now: now + 12_000
    });
    assert.strictEqual(ev.success, true);

    // Authorized reconciliation settles using late evidence
    const rec = await service.reconcileRecoveryReservation({
      userId: 'user-rec-102',
      reservationId: 'res-102',
      outcome: 'settled',
      inferenceOperationId: s.inferenceOperationId!,
      expectedRecoveryGeneration: 1,
      now: now + 15_000
    });
    assert.strictEqual(rec.success, true);
    assert.strictEqual(rec.outcome, 'settled');
    assert.strictEqual(rec.settledMinutes, 5);
    assert.strictEqual(rec.alreadyReconciled, false);

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-rec-102');
    assert.strictEqual(userAfter.monthlyMinutesUsed, 15);
    assert.strictEqual(userAfter.transcriptionReservedMinutes, 0);

    // Duplicate reconciliation is idempotent and does not double-debit
    const dup = await service.reconcileRecoveryReservation({
      userId: 'user-rec-102',
      reservationId: 'res-102',
      outcome: 'settled',
      inferenceOperationId: s.inferenceOperationId!,
      now: now + 16_000
    });
    assert.strictEqual(dup.success, true);
    assert.strictEqual(dup.alreadyReconciled, true);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-rec-102').monthlyMinutesUsed, 15);
  });

  await test('TC-103: Recovery release requires verifiedNonExecution=true and rejects if late evidence exists', async () => {
    const db = new MockFirestoreDb();
    setupUser(db, 'user-rec-103', { plan: 'pro', monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });
    const service = new TranscriptionQuotaService(db);
    const now = 1_750_000_000_000;

    const r = await service.reserveQuota({ userId: 'user-rec-103', reservationId: 'res-103a', estimatedMinutes: 4, now });
    const s = await service.startInference({ userId: 'user-rec-103', reservationId: 'res-103a', operationId: r.operationId!, leaseDurationMs: 1000, now });
    await service.reapExpiredReservations({ now: now + 5000 });

    // Without verifiedNonExecution=true -> rejected
    const noProof = await service.reconcileRecoveryReservation({
      userId: 'user-rec-103',
      reservationId: 'res-103a',
      outcome: 'released',
      now: now + 6000
    });
    assert.strictEqual(noProof.success, false);
    assert.strictEqual(noProof.errorCode, 'NON_EXECUTION_PROOF_REQUIRED');

    // With verifiedNonExecution=true and no late evidence -> releases
    const rel = await service.reconcileRecoveryReservation({
      userId: 'user-rec-103',
      reservationId: 'res-103a',
      outcome: 'released',
      verifiedNonExecution: true,
      inferenceOperationId: s.inferenceOperationId!,
      now: now + 7000
    });
    assert.strictEqual(rel.success, true);
    assert.strictEqual(rel.outcome, 'released');
    assert.strictEqual(rel.releasedMinutes, 4);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-rec-103').transcriptionReservedMinutes, 0);

    // Duplicate release reconciliation is idempotent
    const relDup = await service.reconcileRecoveryReservation({
      userId: 'user-rec-103',
      reservationId: 'res-103a',
      outcome: 'released',
      verifiedNonExecution: true,
      now: now + 8000
    });
    assert.strictEqual(relDup.success, true);
    assert.strictEqual(relDup.alreadyReconciled, true);

    // Reservation with late evidence cannot be released (triggers integrity hold)
    const r2 = await service.reserveQuota({ userId: 'user-rec-103', reservationId: 'res-103b', estimatedMinutes: 2, now });
    const s2 = await service.startInference({ userId: 'user-rec-103', reservationId: 'res-103b', operationId: r2.operationId!, leaseDurationMs: 1000, now });
    await service.reapExpiredReservations({ now: now + 5000 });
    await service.recordLateCompletionEvidence({
      userId: 'user-rec-103',
      reservationId: 'res-103b',
      inferenceOperationId: s2.inferenceOperationId!,
      audioDurationSeconds: 90,
      now: now + 6000
    });
    const badRel = await service.reconcileRecoveryReservation({
      userId: 'user-rec-103',
      reservationId: 'res-103b',
      outcome: 'released',
      verifiedNonExecution: true,
      now: now + 7000
    });
    assert.strictEqual(badRel.success, false);
    assert.strictEqual(badRel.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
  });

  await test('TC-104: Recovery reconciliation enforces fencing, lock credentials, and conflicting evidence holds', async () => {
    const db = new MockFirestoreDb();
    setupUser(db, 'user-rec-104', { plan: 'pro', monthlyMinuteLimit: 60, monthlyMinutesUsed: 0 });
    const service = new TranscriptionQuotaService(db);
    const now = 1_750_000_000_000;

    const r = await service.reserveQuota({ userId: 'user-rec-104', reservationId: 'res-104', estimatedMinutes: 2, now });
    const s = await service.startInference({ userId: 'user-rec-104', reservationId: 'res-104', operationId: r.operationId!, leaseDurationMs: 1000, now });
    await service.reapExpiredReservations({ now: now + 5000 });
    await service.recordLateCompletionEvidence({
      userId: 'user-rec-104',
      reservationId: 'res-104',
      inferenceOperationId: s.inferenceOperationId!,
      audioDurationSeconds: 120,
      now: now + 6000
    });

    // Acquire reconciliation lock
    const lock = await service.acquireQuotaReconciliationLock({
      userId: 'user-rec-104',
      lockedByHuman: 'admin',
      lockedByService: 'reconciler',
      leaseDurationMs: 60_000,
      now: now + 7000
    });
    assert.strictEqual(lock.success, true);

    // Without lock credentials -> blocked
    const blocked = await service.reconcileRecoveryReservation({
      userId: 'user-rec-104',
      reservationId: 'res-104',
      outcome: 'settled',
      now: now + 8000
    });
    assert.strictEqual(blocked.success, false);
    assert.strictEqual(blocked.errorCode, 'USER_UNDER_RECONCILIATION');

    // Stale recovery generation -> blocked
    const staleGen = await service.reconcileRecoveryReservation({
      userId: 'user-rec-104',
      reservationId: 'res-104',
      outcome: 'settled',
      expectedRecoveryGeneration: 99,
      reconciliationLockCredentials: { lockId: lock.lockId!, fencingToken: lock.fencingToken! },
      now: now + 8500
    });
    assert.strictEqual(staleGen.success, false);
    assert.strictEqual(staleGen.errorCode, 'STALE_RECOVERY_GENERATION');

    // Stale inferenceOperationId -> blocked
    const staleInf = await service.reconcileRecoveryReservation({
      userId: 'user-rec-104',
      reservationId: 'res-104',
      outcome: 'settled',
      inferenceOperationId: '00000000-0000-4000-8000-000000000000',
      reconciliationLockCredentials: { lockId: lock.lockId!, fencingToken: lock.fencingToken! },
      now: now + 8600
    });
    assert.strictEqual(staleInf.success, false);
    assert.strictEqual(staleInf.errorCode, 'INFERENCE_IDENTITY_MISMATCH');

    // Conflicting explicit actualMinutes vs late evidence -> integrity_hold
    const conflict = await service.reconcileRecoveryReservation({
      userId: 'user-rec-104',
      reservationId: 'res-104',
      outcome: 'settled',
      actualMinutes: 10,
      reconciliationLockCredentials: { lockId: lock.lockId!, fencingToken: lock.fencingToken! },
      now: now + 9000
    });
    assert.strictEqual(conflict.success, false);
    assert.strictEqual(conflict.errorCode, 'RESERVATION_IN_INTEGRITY_HOLD');
  });

  // --------------------------------------------------------------------------
  // TC-105 to TC-116: Workstream 4B Batch 5 — Authoritative Entitlement Alignment
  // --------------------------------------------------------------------------
  await test('TC-105: Active Pro subscription with future expiry grants paid monthly quota', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();
    setupUser(db, 'user-ent-105', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      subscriptionId: 'sub-ent-105',
    });
    db.setDocDirect('subscriptions', 'sub-ent-105', {
      subscriptionId: 'sub-ent-105',
      userId: 'user-ent-105',
      status: 'active',
      currentPeriodEnd: new Date(now + 86400_000).toISOString(),
    });

    const status = await service.getUserQuotaStatus('user-ent-105');
    assert.strictEqual(status.plan, 'pro');
    assert.strictEqual(status.monthlyLimit, 1200);
    assert.strictEqual(status.availableMinutes, 1200);

    const res = await service.reserveQuota({
      userId: 'user-ent-105',
      reservationId: 'res-ent-105',
      estimatedMinutes: 500,
      now,
    });
    assert.strictEqual(res.success, true);
    const rec = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-ent-105_res-ent-105');
    assert.strictEqual(rec?.billingPeriodSnapshot?.plan, 'pro');
    assert.strictEqual(rec?.billingPeriodSnapshot?.monthlyMinuteLimit, 1200);
  });

  await test('TC-106: Expired Pro subscription caps monthly base entitlement at 60 despite stored 1200', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1_760_000_000_000;
    setupUser(db, 'user-ent-106', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      subscriptionId: 'sub-ent-106',
    });
    db.setDocDirect('subscriptions', 'sub-ent-106', {
      subscriptionId: 'sub-ent-106',
      userId: 'user-ent-106',
      status: 'active',
      currentPeriodEnd: new Date(now - 1000).toISOString(),
    });

    const status = await service.getUserQuotaStatus('user-ent-106');
    assert.strictEqual(status.plan, 'free');
    assert.strictEqual(status.monthlyLimit, 60);
    assert.strictEqual(status.availableMinutes, 60);

    const resDenied = await service.reserveQuota({
      userId: 'user-ent-106',
      reservationId: 'res-ent-106-over',
      estimatedMinutes: 75,
      now,
    });
    assert.strictEqual(resDenied.success, false);
    assert.strictEqual(resDenied.errorCode, 'INSUFFICIENT_QUOTA');

    const resAllowed = await service.reserveQuota({
      userId: 'user-ent-106',
      reservationId: 'res-ent-106-ok',
      estimatedMinutes: 50,
      now,
    });
    assert.strictEqual(resAllowed.success, true);
    const rec = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-ent-106_res-ent-106-ok');
    assert.strictEqual(rec?.billingPeriodSnapshot?.plan, 'free');
    assert.strictEqual(rec?.billingPeriodSnapshot?.monthlyMinuteLimit, 60);
  });

  await test('TC-107: Terminal statuses (cancelled, expired, halted) resolve to Free entitlement', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = Date.now();

    for (const termStatus of ['cancelled', 'expired', 'halted']) {
      const uid = `user-ent-107-${termStatus}`;
      const subId = `sub-ent-107-${termStatus}`;
      setupUser(db, uid, {
        plan: 'team',
        monthlyMinuteLimit: 5000,
        monthlyMinutesUsed: 0,
        subscriptionId: subId,
      });
      db.setDocDirect('subscriptions', subId, {
        subscriptionId: subId,
        userId: uid,
        status: termStatus,
        currentPeriodEnd: new Date(now + 86400_000).toISOString(),
      });

      const status = await service.getUserQuotaStatus(uid);
      assert.strictEqual(status.plan, 'free');
      assert.strictEqual(status.monthlyLimit, 60);

      const res = await service.reserveQuota({
        userId: uid,
        reservationId: `res-${termStatus}`,
        estimatedMinutes: 100,
        now,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.errorCode, 'INSUFFICIENT_QUOTA');
    }
  });

  await test('TC-108: Top-up balances remain available after subscription expiry or terminal downgrade', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const now = 1_760_000_000_000;
    setupUser(db, 'user-ent-108', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 60,
      minuteTopupBalance: 200,
      extraMinutes: 200,
      subscriptionId: 'sub-ent-108',
    });
    db.setDocDirect('subscriptions', 'sub-ent-108', {
      subscriptionId: 'sub-ent-108',
      userId: 'user-ent-108',
      status: 'cancelled',
      currentPeriodEnd: new Date(now - 5000).toISOString(),
    });

    const status = await service.getUserQuotaStatus('user-ent-108');
    assert.strictEqual(status.plan, 'free');
    assert.strictEqual(status.monthlyLimit, 60);
    assert.strictEqual(status.topupBalance, 200);
    assert.strictEqual(status.availableMinutes, 200);

    const res = await service.reserveQuota({
      userId: 'user-ent-108',
      reservationId: 'res-ent-108',
      estimatedMinutes: 150,
      now,
    });
    assert.strictEqual(res.success, true);
  });

  await test('TC-109: Missing referenced subscription document fails closed without reservation or balance mutation', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-ent-109', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      subscriptionId: 'sub-missing-109',
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-109',
      reservationId: 'res-ent-109',
      estimatedMinutes: 10,
    });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.errorCode, 'SUBSCRIPTION_NOT_FOUND');
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-ent-109')?.transcriptionReservedMinutes, 0);
    assert.strictEqual(db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-ent-109_res-ent-109'), undefined);

    await assert.rejects(
      () => service.getUserQuotaStatus('user-ent-109'),
      /SUBSCRIPTION_NOT_FOUND/
    );
  });

  await test('TC-110: Invalid subscription status or malformed expiry fails closed', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);

    setupUser(db, 'user-ent-110a', { plan: 'pro', monthlyMinuteLimit: 1200, subscriptionId: 'sub-ent-110a' });
    db.setDocDirect('subscriptions', 'sub-ent-110a', {
      subscriptionId: 'sub-ent-110a',
      userId: 'user-ent-110a',
      status: 'bogus_status',
      currentPeriodEnd: '2099-01-01T00:00:00.000Z',
    });
    const resStatus = await service.reserveQuota({ userId: 'user-ent-110a', reservationId: 'r1', estimatedMinutes: 10 });
    assert.strictEqual(resStatus.success, false);
    assert.strictEqual(resStatus.errorCode, 'SUBSCRIPTION_STATUS_INVALID');
    await assert.rejects(() => service.getUserQuotaStatus('user-ent-110a'), /SUBSCRIPTION_STATUS_INVALID/);

    setupUser(db, 'user-ent-110b', { plan: 'pro', monthlyMinuteLimit: 1200, subscriptionId: 'sub-ent-110b' });
    db.setDocDirect('subscriptions', 'sub-ent-110b', {
      subscriptionId: 'sub-ent-110b',
      userId: 'user-ent-110b',
      status: 'active',
      currentPeriodEnd: 'not-a-valid-date',
    });
    const resExp = await service.reserveQuota({ userId: 'user-ent-110b', reservationId: 'r2', estimatedMinutes: 10 });
    assert.strictEqual(resExp.success, false);
    assert.strictEqual(resExp.errorCode, 'SUBSCRIPTION_EXPIRY_INVALID');
    await assert.rejects(() => service.getUserQuotaStatus('user-ent-110b'), /SUBSCRIPTION_EXPIRY_INVALID/);
  });

  await test('TC-111: Stored Free plan with stale monthlyMinuteLimit 5000 is capped at 60', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-ent-111', {
      plan: 'free',
      monthlyMinuteLimit: 5000,
      monthlyMinutesUsed: 0,
    });

    const status = await service.getUserQuotaStatus('user-ent-111');
    assert.strictEqual(status.plan, 'free');
    assert.strictEqual(status.monthlyLimit, 60);
    assert.strictEqual(status.availableMinutes, 60);

    const resOver = await service.reserveQuota({
      userId: 'user-ent-111',
      reservationId: 'res-ent-111',
      estimatedMinutes: 61,
    });
    assert.strictEqual(resOver.success, false);
    assert.strictEqual(resOver.errorCode, 'INSUFFICIENT_QUOTA');
  });

  await test('TC-112: Lower Free monthly limits (including zero) remain respected', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);

    setupUser(db, 'user-ent-112a', { plan: 'free', monthlyMinuteLimit: 0, monthlyMinutesUsed: 0 });
    const statusZero = await service.getUserQuotaStatus('user-ent-112a');
    assert.strictEqual(statusZero.monthlyLimit, 0);
    assert.strictEqual(statusZero.availableMinutes, 0);

    setupUser(db, 'user-ent-112b', { plan: 'free', monthlyMinuteLimit: 25, monthlyMinutesUsed: 0 });
    const status25 = await service.getUserQuotaStatus('user-ent-112b');
    assert.strictEqual(status25.monthlyLimit, 25);
    assert.strictEqual(status25.availableMinutes, 25);
  });

  await test('TC-113: Legacy Pro user without subscriptionId retains existing behavior', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    setupUser(db, 'user-ent-113', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 100,
    });

    const status = await service.getUserQuotaStatus('user-ent-113');
    assert.strictEqual(status.plan, 'pro');
    assert.strictEqual(status.monthlyLimit, 1200);
    assert.strictEqual(status.availableMinutes, 1100);

    const res = await service.reserveQuota({
      userId: 'user-ent-113',
      reservationId: 'res-ent-113',
      estimatedMinutes: 200,
    });
    assert.strictEqual(res.success, true);
  });

  await test('TC-114: Existing reservation created before expiry can still be committed successfully', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = 1_760_000_000_000;
    const expiryMs = t0 + 60_000;

    setupUser(db, 'user-ent-114', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      subscriptionId: 'sub-ent-114',
    });
    db.setDocDirect('subscriptions', 'sub-ent-114', {
      subscriptionId: 'sub-ent-114',
      userId: 'user-ent-114',
      status: 'active',
      currentPeriodEnd: new Date(expiryMs).toISOString(),
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-114',
      reservationId: 'res-ent-114',
      estimatedMinutes: 100,
      now: t0,
    });
    assert.strictEqual(res.success, true);

    // Subscription expires after reservation was created
    const settleRes = await service.settleQuota({
      userId: 'user-ent-114',
      reservationId: 'res-ent-114',
      operationId: res.operationId!,
      actualMinutes: 80,
      now: expiryMs + 10_000,
    });
    assert.strictEqual(settleRes.success, true);
    assert.strictEqual(settleRes.monthlyMinutesUsed, 80);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-ent-114')?.transcriptionReservedMinutes, 0);
  });

  // --------------------------------------------------------------------------
  // TC-115 to TC-118: Batch 5 Corrective Pass 1 — Snapshot Entitlement Preservation
  // --------------------------------------------------------------------------
  await test('TC-115: Ordinary settlement after profile downgrade uses recorded snapshot entitlement', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now();

    setupUser(db, 'user-ent-115', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 50,
      minuteTopupBalance: 100,
      extraMinutes: 100,
      subscriptionId: 'sub-ent-115',
    });
    db.setDocDirect('subscriptions', 'sub-ent-115', {
      subscriptionId: 'sub-ent-115',
      userId: 'user-ent-115',
      status: 'active',
      currentPeriodEnd: new Date(t0 + 86400_000).toISOString(),
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-115',
      reservationId: 'res-ent-115',
      estimatedMinutes: 100,
      now: t0,
    });
    assert.strictEqual(res.success, true);

    // Simulate completed immediate downgrade while inference is running
    db.setDocDirect(USERS_COLLECTION, 'user-ent-115', {
      ...db.getDocDirect(USERS_COLLECTION, 'user-ent-115'),
      plan: 'free',
      monthlyMinuteLimit: 60,
      subscriptionId: null,
    });

    // Actual duration 120m exceeds estimate (100m) and Free limit (60m),
    // but fits within recorded Pro snapshot (1200m - 50m used = 1150m available monthly)
    const settleRes = await service.settleQuota({
      userId: 'user-ent-115',
      reservationId: 'res-ent-115',
      operationId: res.operationId!,
      actualMinutes: 120,
      now: t0 + 5000,
    });
    assert.strictEqual(settleRes.success, true);
    assert.strictEqual(settleRes.monthlyMinutesUsed, 170);
    assert.strictEqual(settleRes.minuteTopupBalance, 100);

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-ent-115');
    assert.strictEqual(userAfter?.plan, 'free');
    assert.strictEqual(userAfter?.monthlyMinuteLimit, 60);
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 0);
    assert.strictEqual(userAfter?.minuteTopupBalance, 100);
  });

  await test('TC-116: Recovery settlement after profile downgrade uses recorded snapshot entitlement', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now() - 20_000;

    setupUser(db, 'user-ent-116', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 50,
      minuteTopupBalance: 100,
      extraMinutes: 100,
      subscriptionId: 'sub-ent-116',
    });
    db.setDocDirect('subscriptions', 'sub-ent-116', {
      subscriptionId: 'sub-ent-116',
      userId: 'user-ent-116',
      status: 'active',
      currentPeriodEnd: new Date(t0 + 86400_000).toISOString(),
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-116',
      reservationId: 'res-ent-116',
      estimatedMinutes: 100,
      leaseDurationMs: 1000,
      now: t0,
    });
    assert.strictEqual(res.success, true);

    const infRes = await service.startInference({
      userId: 'user-ent-116',
      reservationId: 'res-ent-116',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now: t0 + 100,
    });
    assert.strictEqual(infRes.success, true);

    // Transition to recovery_required via reaper after lease expires
    await service.reapExpiredReservations({ now: t0 + 5000 });
    const recMid = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-ent-116_res-ent-116');
    assert.strictEqual(recMid?.status, 'recovery_required');

    // Simulate completed downgrade to Free
    db.setDocDirect(USERS_COLLECTION, 'user-ent-116', {
      ...db.getDocDirect(USERS_COLLECTION, 'user-ent-116'),
      plan: 'free',
      monthlyMinuteLimit: 60,
      subscriptionId: null,
    });

    // Record verified late completion evidence (120m = 7200s) before acquiring reconciliation lock
    const evRes = await service.recordLateCompletionEvidence({
      userId: 'user-ent-116',
      reservationId: 'res-ent-116',
      inferenceOperationId: infRes.inferenceOperationId!,
      audioDurationSeconds: 120 * 60,
      now: t0 + 5500,
    });
    assert.strictEqual(evRes.success, true, `evRes failed: ${JSON.stringify(evRes)}`);

    const lock = await service.acquireQuotaReconciliationLock({
      userId: 'user-ent-116',
      lockedByHuman: 'admin',
      lockedByService: 'reconciler',
      leaseDurationMs: 60_000,
      now: t0 + 6000,
    });
    assert.strictEqual(lock.success, true, `lock failed: ${JSON.stringify(lock)}`);

    const recSettle = await service.reconcileRecoveryReservation({
      userId: 'user-ent-116',
      reservationId: 'res-ent-116',
      outcome: 'settled',
      expectedRecoveryGeneration: recMid!.recoveryGeneration!,
      inferenceOperationId: infRes.inferenceOperationId!,
      reconciliationLockCredentials: { lockId: lock.lockId!, fencingToken: lock.fencingToken! },
      now: t0 + 6200,
    });
    assert.strictEqual(recSettle.success, true, `recSettle failed: ${JSON.stringify(recSettle)}`);
    assert.strictEqual(recSettle.monthlyMinutesUsed, 170);
    assert.strictEqual(recSettle.minuteTopupBalance, 100);

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-ent-116');
    assert.strictEqual(userAfter?.plan, 'free');
    assert.strictEqual(userAfter?.monthlyMinuteLimit, 60);
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 0);
  });

  await test('TC-117: New reservation after downgrade cannot reuse old paid reservation snapshot', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now();

    setupUser(db, 'user-ent-117', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      subscriptionId: 'sub-ent-117',
    });
    db.setDocDirect('subscriptions', 'sub-ent-117', {
      subscriptionId: 'sub-ent-117',
      userId: 'user-ent-117',
      status: 'active',
      currentPeriodEnd: new Date(t0 + 86400_000).toISOString(),
    });

    const oldRes = await service.reserveQuota({
      userId: 'user-ent-117',
      reservationId: 'res-ent-117-old',
      estimatedMinutes: 10,
      now: t0,
    });
    assert.strictEqual(oldRes.success, true);

    // Downgrade subscription & user to Free
    db.setDocDirect('subscriptions', 'sub-ent-117', {
      subscriptionId: 'sub-ent-117',
      userId: 'user-ent-117',
      status: 'cancelled',
      currentPeriodEnd: new Date(t0 - 1000).toISOString(),
    });
    db.setDocDirect(USERS_COLLECTION, 'user-ent-117', {
      ...db.getDocDirect(USERS_COLLECTION, 'user-ent-117'),
      plan: 'free',
      monthlyMinuteLimit: 60,
    });

    const newRes = await service.reserveQuota({
      userId: 'user-ent-117',
      reservationId: 'res-ent-117-new',
      estimatedMinutes: 100,
      now: t0 + 1000,
    });
    assert.strictEqual(newRes.success, false);
    assert.strictEqual(newRes.errorCode, 'INSUFFICIENT_QUOTA');
  });

  await test('TC-118: Legacy or malformed reservation snapshot falls back safely without inventing paid entitlement', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now();

    setupUser(db, 'user-ent-118', {
      plan: 'free',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      transcriptionReservedMinutes: 20,
    });
    // Legacy reservation without billingPeriodSnapshot
    db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-ent-118_res-legacy', {
      reservationId: 'res-legacy',
      userId: 'user-ent-118',
      reservationKey: 'user-ent-118_res-legacy',
      operationId: 'op-legacy-118',
      estimatedMinutes: 20,
      status: 'reserved',
      leaseExpiresAt: t0 + 60_000,
      createdAt: new Date(t0).toISOString(),
      updatedAt: new Date(t0).toISOString(),
    });

    // Excess usage above Free 60m limit must be rejected (cannot invent paid entitlement)
    const overSettle = await service.settleQuota({
      userId: 'user-ent-118',
      reservationId: 'res-legacy',
      operationId: 'op-legacy-118',
      actualMinutes: 80,
      now: t0 + 1000,
    });
    assert.strictEqual(overSettle.success, false);
    assert.strictEqual(overSettle.errorCode, 'INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE');

    // Within Free 60m limit settles cleanly
    const okSettle = await service.settleQuota({
      userId: 'user-ent-118',
      reservationId: 'res-legacy',
      operationId: 'op-legacy-118',
      actualMinutes: 20,
      now: t0 + 2000,
    });
    assert.strictEqual(okSettle.success, true);
    assert.strictEqual(okSettle.monthlyMinutesUsed, 20);
  });

  // --------------------------------------------------------------------------
  // TC-119 to TC-125: Batch 5 Corrective Pass 2 — Cross-Period & Malformed Snapshots
  // --------------------------------------------------------------------------
  await test('TC-119: Cross-period ordinary settlement with allowCrossPeriod=false rejects BILLING_PERIOD_CHANGED', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now() - 10_000;

    setupUser(db, 'user-ent-119', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      subscriptionId: 'sub-ent-119',
      subscriptionStartDate: '2026-10-01T00:00:00.000Z',
      nextRefreshDate: '2026-11-01T00:00:00.000Z',
    });
    db.setDocDirect('subscriptions', 'sub-ent-119', {
      subscriptionId: 'sub-ent-119',
      userId: 'user-ent-119',
      status: 'active',
      currentPeriodEnd: new Date(t0 + 86400_000).toISOString(),
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-119',
      reservationId: 'res-ent-119',
      estimatedMinutes: 40,
      now: t0,
    });
    assert.strictEqual(res.success, true);

    // Rollover to a new billing period where user is Free
    setupUser(db, 'user-ent-119', {
      plan: 'free',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      transcriptionReservedMinutes: 40,
      subscriptionId: null,
      subscriptionStartDate: '2026-11-01T00:00:00.000Z',
      nextRefreshDate: '2026-12-01T00:00:00.000Z',
    });

    const strictSettle = await service.settleQuota({
      userId: 'user-ent-119',
      reservationId: 'res-ent-119',
      operationId: res.operationId!,
      actualMinutes: 40,
      allowCrossBillingPeriodSettlement: false,
      now: t0 + 5000,
    });
    assert.strictEqual(strictSettle.success, false);
    assert.strictEqual(strictSettle.errorCode, 'BILLING_PERIOD_CHANGED');
    assert.strictEqual(strictSettle.billingPeriodReconciliationRequired, true);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-ent-119')?.transcriptionReservedMinutes, 40);
    assert.strictEqual(db.getDocDirect(USERS_COLLECTION, 'user-ent-119')?.monthlyMinutesUsed, 0);
  });

  await test('TC-120: Cross-period ordinary settlement with allowCrossPeriod=true uses current-period Free entitlement, not old Pro snapshot', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now() - 10_000;

    setupUser(db, 'user-ent-120', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      minuteTopupBalance: 30,
      extraMinutes: 30,
      subscriptionId: 'sub-ent-120',
      subscriptionStartDate: '2026-10-01T00:00:00.000Z',
      nextRefreshDate: '2026-11-01T00:00:00.000Z',
    });
    db.setDocDirect('subscriptions', 'sub-ent-120', {
      subscriptionId: 'sub-ent-120',
      userId: 'user-ent-120',
      status: 'active',
      currentPeriodEnd: new Date(t0 + 86400_000).toISOString(),
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-120',
      reservationId: 'res-ent-120',
      estimatedMinutes: 50,
      now: t0,
    });
    assert.strictEqual(res.success, true);

    // Rollover to new billing period on Free (60m monthly + 30m top-up = 90m total)
    setupUser(db, 'user-ent-120', {
      plan: 'free',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      minuteTopupBalance: 30,
      extraMinutes: 30,
      transcriptionReservedMinutes: 50,
      subscriptionId: null,
      subscriptionStartDate: '2026-11-01T00:00:00.000Z',
      nextRefreshDate: '2026-12-01T00:00:00.000Z',
    });

    // 120m would fit in old Pro snapshot (1200m), but must be rejected under new-period Free (60m + 30m = 90m)
    const overSettle = await service.settleQuota({
      userId: 'user-ent-120',
      reservationId: 'res-ent-120',
      operationId: res.operationId!,
      actualMinutes: 120,
      allowCrossBillingPeriodSettlement: true,
      now: t0 + 4000,
    });
    assert.strictEqual(overSettle.success, false);
    assert.strictEqual(overSettle.errorCode, 'INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE');

    // 80m uses 60m monthly + 20m top-up (leaving 10m top-up)
    const okSettle = await service.settleQuota({
      userId: 'user-ent-120',
      reservationId: 'res-ent-120',
      operationId: res.operationId!,
      actualMinutes: 80,
      allowCrossBillingPeriodSettlement: true,
      now: t0 + 5000,
    });
    assert.strictEqual(okSettle.success, true);
    assert.strictEqual(okSettle.billingPeriodRolloverDetected, true);
    assert.strictEqual(okSettle.monthlyMinutesUsed, 60);
    assert.strictEqual(okSettle.minuteTopupBalance, 10);

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-ent-120');
    assert.strictEqual(userAfter?.plan, 'free');
    assert.strictEqual(userAfter?.monthlyMinuteLimit, 60);
    assert.strictEqual(userAfter?.monthlyMinutesUsed, 60);
    assert.strictEqual(userAfter?.minuteTopupBalance, 10);
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 0);
  });

  await test('TC-121: Cross-period recovery settlement uses current-period Free entitlement, not old Pro snapshot', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now() - 20_000;

    setupUser(db, 'user-ent-121', {
      plan: 'pro',
      monthlyMinuteLimit: 1200,
      monthlyMinutesUsed: 0,
      minuteTopupBalance: 30,
      extraMinutes: 30,
      subscriptionId: 'sub-ent-121',
      subscriptionStartDate: '2026-10-01T00:00:00.000Z',
      nextRefreshDate: '2026-11-01T00:00:00.000Z',
    });
    db.setDocDirect('subscriptions', 'sub-ent-121', {
      subscriptionId: 'sub-ent-121',
      userId: 'user-ent-121',
      status: 'active',
      currentPeriodEnd: new Date(t0 + 86400_000).toISOString(),
    });

    const res = await service.reserveQuota({
      userId: 'user-ent-121',
      reservationId: 'res-ent-121',
      estimatedMinutes: 50,
      leaseDurationMs: 1000,
      now: t0,
    });
    const infRes = await service.startInference({
      userId: 'user-ent-121',
      reservationId: 'res-ent-121',
      operationId: res.operationId!,
      leaseDurationMs: 1000,
      now: t0 + 100,
    });
    await service.reapExpiredReservations({ now: t0 + 5000 });
    const recMid = db.getDocDirect(QUOTA_RESERVATIONS_COLLECTION, 'user-ent-121_res-ent-121');

    // Record 80m late completion evidence (4800s) before acquiring lock
    const evRes = await service.recordLateCompletionEvidence({
      userId: 'user-ent-121',
      reservationId: 'res-ent-121',
      inferenceOperationId: infRes.inferenceOperationId!,
      audioDurationSeconds: 80 * 60,
      now: t0 + 5500,
    });
    assert.strictEqual(evRes.success, true);

    // Rollover to new billing period on Free (60m monthly + 30m top-up)
    setupUser(db, 'user-ent-121', {
      plan: 'free',
      monthlyMinuteLimit: 60,
      monthlyMinutesUsed: 0,
      minuteTopupBalance: 30,
      extraMinutes: 30,
      transcriptionReservedMinutes: 50,
      subscriptionId: null,
      subscriptionStartDate: '2026-11-01T00:00:00.000Z',
      nextRefreshDate: '2026-12-01T00:00:00.000Z',
    });

    const lock = await service.acquireQuotaReconciliationLock({
      userId: 'user-ent-121',
      lockedByHuman: 'admin',
      lockedByService: 'reconciler',
      leaseDurationMs: 60_000,
      now: t0 + 6000,
    });
    assert.strictEqual(lock.success, true);

    const recSettle = await service.reconcileRecoveryReservation({
      userId: 'user-ent-121',
      reservationId: 'res-ent-121',
      outcome: 'settled',
      expectedRecoveryGeneration: recMid!.recoveryGeneration!,
      inferenceOperationId: infRes.inferenceOperationId!,
      reconciliationLockCredentials: { lockId: lock.lockId!, fencingToken: lock.fencingToken! },
      allowCrossBillingPeriodSettlement: true,
      now: t0 + 6200,
    });
    assert.strictEqual(recSettle.success, true);
    assert.strictEqual(recSettle.billingPeriodRolloverDetected, true);
    assert.strictEqual(recSettle.monthlyMinutesUsed, 60);
    assert.strictEqual(recSettle.minuteTopupBalance, 10);

    const userAfter = db.getDocDirect(USERS_COLLECTION, 'user-ent-121');
    assert.strictEqual(userAfter?.plan, 'free');
    assert.strictEqual(userAfter?.monthlyMinuteLimit, 60);
    assert.strictEqual(userAfter?.transcriptionReservedMinutes, 0);
  });

  await test('TC-122 to TC-125: Malformed billingPeriodSnapshot variants grant no paid entitlement', async () => {
    const db = new MockFirestoreDb();
    const service = new TranscriptionQuotaService(db);
    const t0 = Date.now();

    const malformedSnapshots: Array<{ label: string; snapshot: any }> = [
      { label: 'TC-122 unsupported plan', snapshot: { plan: 'platinum', monthlyMinuteLimit: 99999 } },
      { label: 'TC-123 missing monthlyMinuteLimit', snapshot: { plan: 'pro' } },
      { label: 'TC-124 negative monthlyMinuteLimit', snapshot: { plan: 'pro', monthlyMinuteLimit: -100 } },
      { label: 'TC-125a NaN monthlyMinuteLimit', snapshot: { plan: 'pro', monthlyMinuteLimit: Number.NaN } },
      { label: 'TC-125b Infinity monthlyMinuteLimit', snapshot: { plan: 'pro', monthlyMinuteLimit: Number.POSITIVE_INFINITY } },
      { label: 'TC-125c inherited constructor plan', snapshot: { plan: 'constructor', monthlyMinuteLimit: 99999 } },
      { label: 'TC-125d inherited toString plan', snapshot: { plan: 'toString', monthlyMinuteLimit: 99999 } },
      { label: 'TC-125e inherited __proto__ plan', snapshot: { plan: '__proto__', monthlyMinuteLimit: 99999 } },
    ];

    for (let i = 0; i < malformedSnapshots.length; i++) {
      const { label, snapshot } = malformedSnapshots[i];
      const uid = `user-mal-${i}`;
      const resId = `res-mal-${i}`;
      const resKey = `${uid}_${resId}`;

      setupUser(db, uid, {
        plan: 'free',
        monthlyMinuteLimit: 60,
        monthlyMinutesUsed: 0,
        minuteTopupBalance: 0,
        extraMinutes: 0,
        transcriptionReservedMinutes: 20,
      });
      db.setDocDirect(QUOTA_RESERVATIONS_COLLECTION, resKey, {
        reservationId: resId,
        userId: uid,
        reservationKey: resKey,
        operationId: `op-mal-${i}`,
        estimatedMinutes: 20,
        status: 'reserved',
        leaseExpiresAt: t0 + 60_000,
        createdAt: new Date(t0).toISOString(),
        updatedAt: new Date(t0).toISOString(),
        billingPeriodSnapshot: snapshot,
      });

      // 80m exceeds Free 60m limit -> must be rejected (malformed snapshot cannot grant paid quota)
      const over = await service.settleQuota({
        userId: uid,
        reservationId: resId,
        operationId: `op-mal-${i}`,
        actualMinutes: 80,
        now: t0 + 1000,
      });
      assert.strictEqual(over.success, false, `${label}: expected rejection`);
      assert.strictEqual(over.errorCode, 'INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE', `${label}: expected INSUFFICIENT_QUOTA_FOR_EXCESS_USAGE`);

      const userUnchanged = db.getDocDirect(USERS_COLLECTION, uid);
      assert.strictEqual(userUnchanged?.plan, 'free');
      assert.strictEqual(userUnchanged?.monthlyMinutesUsed, 0);
      assert.strictEqual(userUnchanged?.minuteTopupBalance, 0);
      assert.strictEqual(userUnchanged?.extraMinutes, 0);
      assert.strictEqual(userUnchanged?.transcriptionReservedMinutes, 20);
    }
  });

  // ==========================================================================
  // Summary
  // ==========================================================================
  console.log('\n==================================================================');
  console.log(`Test Execution Complete: ${passed} passed, ${failed} failed (Total: ${passed + failed})`);
  console.log('==================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((e) => {
  console.error('Fatal test runner error:', e);
  process.exit(1);
});
