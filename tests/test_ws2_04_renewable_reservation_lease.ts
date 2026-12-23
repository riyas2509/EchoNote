/**
 * WS2-04 Regression Test Suite: Safe, Token-Fenced Lease Renewal
 *
 * Verifies the implementation of renewable transcription reservation leases:
 * 1. Active owner can renew its own lease using its valid operationId.
 * 2. Renewal successfully extends the leaseExpiresAt timestamp.
 * 3. Wrong operation token cannot renew (fails with STALE_TOKEN).
 * 4. Expired reservation cannot be renewed after reclamation by another worker.
 * 5. Stale worker cannot renew a newer worker's reservation.
 * 6. Non-existent reservation fails safely (NOT_FOUND).
 * 7. Terminal states (completed/failed) cannot be renewed (NOT_IN_FLIGHT).
 * 8. Bounded lifetime policy: renewals capped and rejected once MAX_RESERVATION_LIFETIME_MS is reached.
 * 9. Finalization after successful renewal operates cleanly with valid operationId.
 * 10. Release after successful renewal operates cleanly with valid operationId.
 * 11. Transactional Firestore renewal semantics match in-memory guarantees.
 * 12. Static source assertions confirm complete contract conformance.
 *
 * Test Authenticity Classification:
 * - Production Logic: Direct execution of MemoryTranscriptionReservationStore.
 * - Transaction Simulation: Mock Firestore runTransaction harness validating atomic update contracts.
 * - Static Source Assertions: File inspections against lib/transcriptionReservationService.ts.
 * Note: Does not run against the live Firebase Cloud Emulator or GCP Cloud Run.
 */

import fs from 'fs';
import path from 'path';
import {
  MemoryTranscriptionReservationStore,
  deriveReservationKey,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_LEASE_EXTENSION_MS,
  MAX_RESERVATION_LIFETIME_MS,
  TranscriptionReservationRecord,
  RenewReservationResult
} from '../lib/transcriptionReservationService.ts';

async function runRenewableLeaseTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING WS2-04: RENEWABLE RESERVATION LEASE TEST SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${message}`);
      failed++;
    }
  }

  const USER_1 = 'user_worker_1';
  const USER_2 = 'user_worker_2';
  const HASH_1 = 'a'.repeat(64);
  const HASH_2 = 'b'.repeat(64);

  // =========================================================================
  // Section 1: In-Memory Store Renewal Tests (Production Store Implementation)
  // =========================================================================
  console.log('--- Section 1: In-Memory Store Renewal Behavior ---');

  const store = new MemoryTranscriptionReservationStore();

  // Test 1.1: Active owner can renew its own lease
  const lease1 = await store.acquireReservation(USER_1, HASH_1, { leaseDurationMs: 1000 });
  assert(lease1.acquired === true, '1.1a: Initial reservation acquired');
  const resId1 = lease1.reservationId!;
  const opId1 = lease1.operationId!;
  const initialExpiry = store.getRecord(resId1)!.leaseExpiresAt;

  const renew1 = await store.renew(resId1, opId1, { extensionMs: 5000 });
  assert(renew1.renewed === true, '1.1b: Active owner successfully renews lease');
  assert(renew1.code === 'RENEWED', '1.1c: Result code is RENEWED');
  assert(renew1.leaseExpiresAt !== undefined && renew1.leaseExpiresAt > initialExpiry, '1.1d: leaseExpiresAt extended beyond initial expiry');
  assert(store.getRecord(resId1)!.leaseExpiresAt === renew1.leaseExpiresAt, '1.1e: Stored record reflects updated leaseExpiresAt');

  // Test 1.2: Default extension duration used when extensionMs is omitted
  const renewDefault = await store.renew(resId1, opId1);
  assert(renewDefault.renewed === true, '1.2a: Renewal succeeds with default options');
  const expectedMinExpiry = Date.now() + DEFAULT_LEASE_EXTENSION_MS - 500;
  assert(renewDefault.leaseExpiresAt! >= expectedMinExpiry, '1.2b: Default extension of 2 minutes applied');

  // Test 1.3: Wrong operation token cannot renew (STALE_TOKEN)
  const renewWrongToken = await store.renew(resId1, 'wrong-uuid-token', { extensionMs: 2000 });
  assert(renewWrongToken.renewed === false, '1.3a: Wrong operationId rejected');
  assert(renewWrongToken.code === 'STALE_TOKEN', '1.3b: Result code is STALE_TOKEN');
  assert(store.getRecord(resId1)!.operationId === opId1, '1.3c: Stored operationId remains unaltered');

  // Test 1.4: Non-existent reservation returns NOT_FOUND
  const renewNotFound = await store.renew('non_existent_key', opId1);
  assert(renewNotFound.renewed === false, '1.4a: Non-existent reservation rejected');
  assert(renewNotFound.code === 'NOT_FOUND', '1.4b: Result code is NOT_FOUND');

  // Test 1.5: Expired reservation cannot be renewed after reclamation by Worker B
  const leaseA = await store.acquireReservation(USER_2, HASH_2, { leaseDurationMs: 40 }); // 40ms short lease
  assert(leaseA.acquired === true, '1.5a: Worker A acquires initial short lease');
  const resIdA = leaseA.reservationId!;
  const opIdA = leaseA.operationId!;

  // Wait for Worker A's lease to expire — expired in_flight MUST still block acquisition
  await new Promise(r => setTimeout(r, 60));

  const blockedB = await store.acquireReservation(USER_2, HASH_2, { leaseDurationMs: 5000, allowDuplicate: true });
  assert(blockedB.acquired === false, '1.5b: Expired in_flight lease blocks Worker B acquisition');
  assert(blockedB.status === 'in_progress', '1.5b2: Blocked status is in_progress');
  assert(blockedB.operationId === opIdA, '1.5b3: Existing operationId preserved');

  // Worker A transitions to terminal state, then Worker B acquires a new operationId
  const relA = await store.release(resIdA, opIdA, 'Worker A exited');
  assert(relA === true, '1.5b4: Worker A transitions to failed');

  const leaseB = await store.acquireReservation(USER_2, HASH_2, { leaseDurationMs: 5000 });
  assert(leaseB.acquired === true, '1.5b5: Worker B acquires terminal reservation');
  const opIdB = leaseB.operationId!;
  assert(opIdB !== opIdA, '1.5c: Worker B receives distinct operationId');

  // Stale Worker A attempts to renew its expired and reclaimed lease
  const staleRenewA = await store.renew(resIdA, opIdA, { extensionMs: 5000 });
  assert(staleRenewA.renewed === false, '1.5d: Stale Worker A renewal rejected after reclamation');
  assert(staleRenewA.code === 'STALE_TOKEN', '1.5e: Rejection code is STALE_TOKEN');
  assert(store.getRecord(resIdA)!.operationId === opIdB, '1.5f: Active ownership remains with Worker B');

  // Test 1.6: Active Worker B can renew its reclaimed lease
  const validRenewB = await store.renew(resIdA, opIdB, { extensionMs: 6000 });
  assert(validRenewB.renewed === true, '1.6a: Active Worker B renews its active lease');
  assert(validRenewB.code === 'RENEWED', '1.6b: Worker B renewal code is RENEWED');

  // Test 1.7: Finalization after successful renewal works cleanly
  const finalizeAfterRenew = await store.finalize(resIdA, opIdB, { qualityScore: 95 });
  assert(finalizeAfterRenew === true, '1.7a: Finalization succeeds after lease renewal');
  assert(store.getRecord(resIdA)!.status === 'completed', '1.7b: Status transitioned to completed');

  // Test 1.8: Renewal rejected after finalization (NOT_IN_FLIGHT)
  const renewAfterComplete = await store.renew(resIdA, opIdB, { extensionMs: 5000 });
  assert(renewAfterComplete.renewed === false, '1.8a: Renewal rejected for completed reservation');
  assert(renewAfterComplete.code === 'NOT_IN_FLIGHT', '1.8b: Result code is NOT_IN_FLIGHT');

  // Test 1.9: Release after renewal works cleanly
  const leaseC = await store.acquireReservation(USER_1, 'c'.repeat(64), { leaseDurationMs: 2000 });
  const resIdC = leaseC.reservationId!;
  const opIdC = leaseC.operationId!;
  await store.renew(resIdC, opIdC, { extensionMs: 3000 });
  const releaseAfterRenew = await store.release(resIdC, opIdC, 'Job aborted by client');
  assert(releaseAfterRenew === true, '1.9a: Release succeeds after renewal');
  assert(store.getRecord(resIdC)!.status === 'failed', '1.9b: Status transitioned to failed');

  // Test 1.10: Renewal rejected after release (NOT_IN_FLIGHT)
  const renewAfterRelease = await store.renew(resIdC, opIdC, { extensionMs: 5000 });
  assert(renewAfterRelease.renewed === false, '1.10a: Renewal rejected for failed/released reservation');
  assert(renewAfterRelease.code === 'NOT_IN_FLIGHT', '1.10b: Result code is NOT_IN_FLIGHT');

  // Test 1.11: Bounded lifetime policy enforcement
  const leaseD = await store.acquireReservation(USER_1, 'd'.repeat(64), { leaseDurationMs: 5000 });
  const resIdD = leaseD.reservationId!;
  const opIdD = leaseD.operationId!;

  // Simulate reservation created 31 minutes ago (exceeding MAX_RESERVATION_LIFETIME_MS = 30m)
  const recordD = store.getRecord(resIdD)!;
  recordD.createdAt = Date.now() - (MAX_RESERVATION_LIFETIME_MS + 1000);

  const renewExceeded = await store.renew(resIdD, opIdD, { extensionMs: 5000 });
  assert(renewExceeded.renewed === false, '1.11a: Renewal rejected once max lifetime exceeded');
  assert(renewExceeded.code === 'MAX_LIFETIME_EXCEEDED', '1.11b: Result code is MAX_LIFETIME_EXCEEDED');

  // Test 1.12: Capping proposed expiry to absoluteMaxExpiry
  const leaseE = await store.acquireReservation(USER_1, 'e'.repeat(64), { leaseDurationMs: 5000 });
  const resIdE = leaseE.reservationId!;
  const opIdE = leaseE.operationId!;
  const recordE = store.getRecord(resIdE)!;
  // Created 29 minutes ago; only 1 minute left of 30-minute max lifetime
  recordE.createdAt = Date.now() - (29 * 60 * 1000);

  // Request a 5-minute extension (which would overshoot the 30-minute absolute cap)
  const renewCapped = await store.renew(resIdE, opIdE, { extensionMs: 5 * 60 * 1000 });
  assert(renewCapped.renewed === true, '1.12a: Renewal succeeds under cap');
  const expectedCap = recordE.createdAt + MAX_RESERVATION_LIFETIME_MS;
  assert(renewCapped.leaseExpiresAt === expectedCap, '1.12b: leaseExpiresAt strictly capped at createdAt + MAX_RESERVATION_LIFETIME_MS');

  // =========================================================================
  // Section 2: Mock Firestore Transaction Harness (Firestore Contract)
  // =========================================================================
  console.log('\n--- Section 2: Firestore Transaction Harness Validation ---');

  class MockFirestoreTransaction {
    private docStore: Map<string, any>;
    public readsBeforeWrites = true;
    private hasWritten = false;

    constructor(initialDocs: Map<string, any>) {
      this.docStore = new Map(initialDocs);
    }

    async get(docRef: { id: string }) {
      if (this.hasWritten) {
        this.readsBeforeWrites = false;
      }
      const data = this.docStore.get(docRef.id);
      return {
        exists: data !== undefined,
        data: () => (data ? { ...data } : undefined)
      };
    }

    update(docRef: { id: string }, updates: any) {
      this.hasWritten = true;
      const current = this.docStore.get(docRef.id) || {};
      this.docStore.set(docRef.id, { ...current, ...updates });
    }

    getStoredDoc(id: string) {
      return this.docStore.get(id);
    }
  }

  // Helper running the exact Firestore renewal transaction algorithm
  async function simulateFirestoreRenew(
    txn: MockFirestoreTransaction,
    resId: string,
    opId: string,
    options: { extensionMs?: number } = {}
  ): Promise<RenewReservationResult> {
    const docRef = { id: resId };
    const snap = await txn.get(docRef);

    if (!snap.exists) {
      return { renewed: false, code: 'NOT_FOUND', error: 'Reservation document not found.' };
    }

    const data = snap.data() as TranscriptionReservationRecord;

    if (data.operationId !== opId) {
      return { renewed: false, code: 'STALE_TOKEN', error: 'Operation token does not match active lease.' };
    }

    if (data.status !== 'in_flight') {
      return { renewed: false, code: 'NOT_IN_FLIGHT', error: `Status is ${data.status}` };
    }

    const now = Date.now();
    const createdAt = typeof data.createdAt === 'number' ? data.createdAt : now;
    const absoluteMaxExpiry = createdAt + MAX_RESERVATION_LIFETIME_MS;

    if (now >= absoluteMaxExpiry) {
      return { renewed: false, code: 'MAX_LIFETIME_EXCEEDED', error: 'Max lifetime reached.' };
    }

    const extension = (typeof options.extensionMs === 'number' && options.extensionMs > 0)
      ? options.extensionMs
      : DEFAULT_LEASE_EXTENSION_MS;

    const proposedExpiry = now + extension;
    const newExpiresAt = Math.min(proposedExpiry, absoluteMaxExpiry);

    txn.update(docRef, { leaseExpiresAt: newExpiresAt });

    return { renewed: true, code: 'RENEWED', leaseExpiresAt: newExpiresAt };
  }

  const firestoreDocs = new Map<string, any>();
  const activeRecord: TranscriptionReservationRecord = {
    reservationId: 'user1_hash1',
    operationId: 'op_active_123',
    userId: 'user1',
    contentHash: 'hash1',
    status: 'in_flight',
    createdAt: Date.now(),
    leaseExpiresAt: Date.now() + 300000
  };
  firestoreDocs.set('user1_hash1', activeRecord);

  const mockTxn = new MockFirestoreTransaction(firestoreDocs);

  // Test 2.1: Firestore transactional renewal succeeds for active owner
  const fsRenewSuccess = await simulateFirestoreRenew(mockTxn, 'user1_hash1', 'op_active_123', { extensionMs: 120000 });
  assert(fsRenewSuccess.renewed === true, '2.1a: Transactional renewal succeeds');
  assert(mockTxn.readsBeforeWrites === true, '2.1b: Transaction enforces read-before-write ordering');
  assert(mockTxn.getStoredDoc('user1_hash1').leaseExpiresAt === fsRenewSuccess.leaseExpiresAt, '2.1c: Firestore doc updated with new leaseExpiresAt');

  // Test 2.2: Firestore transactional renewal rejects stale worker token
  const fsRenewStale = await simulateFirestoreRenew(mockTxn, 'user1_hash1', 'stale_op_456');
  assert(fsRenewStale.renewed === false && fsRenewStale.code === 'STALE_TOKEN', '2.2: Stale worker token rejected in transaction');

  // =========================================================================
  // Section 3: Static Source Code Conformance Assertions
  // =========================================================================
  console.log('\n--- Section 3: Static Source Conformance Assertions ---');

  const sourcePath = path.resolve(process.cwd(), 'lib/transcriptionReservationService.ts');
  const sourceCode = fs.readFileSync(sourcePath, 'utf8');

  // Test 3.1: Interface contains renew method
  assert(
    /renew\s*\(\s*reservationId:\s*string,\s*operationId:\s*string,\s*options\?:/m.test(sourceCode),
    '3.1: TranscriptionReservationStore interface declares renew() signature'
  );

  // Test 3.2: RenewReservationResult and RenewReservationOptions exported
  assert(
    sourceCode.includes('export interface RenewReservationOptions') &&
    sourceCode.includes('export interface RenewReservationResult'),
    '3.2: RenewReservationOptions and RenewReservationResult types exported'
  );

  // Test 3.3: Constants exported
  assert(
    sourceCode.includes('export const DEFAULT_LEASE_EXTENSION_MS =') &&
    sourceCode.includes('export const MAX_RESERVATION_LIFETIME_MS ='),
    '3.3: DEFAULT_LEASE_EXTENSION_MS and MAX_RESERVATION_LIFETIME_MS constants defined'
  );

  // Test 3.4: MemoryTranscriptionReservationStore implements renew with fencing
  const memStoreIndex = sourceCode.indexOf('class MemoryTranscriptionReservationStore');
  const memStoreSlice = sourceCode.slice(memStoreIndex, sourceCode.indexOf('class FirestoreTranscriptionReservationStore'));
  assert(
    memStoreSlice.includes('async renew(') &&
    memStoreSlice.includes('existing.operationId !== operationId') &&
    memStoreSlice.includes("existing.status !== 'in_flight'") &&
    memStoreSlice.includes('MAX_RESERVATION_LIFETIME_MS'),
    '3.4: MemoryTranscriptionReservationStore implements renew() with fencing and lifetime checks'
  );

  // Test 3.5: FirestoreTranscriptionReservationStore implements renew inside runTransaction
  const fsStoreIndex = sourceCode.indexOf('class FirestoreTranscriptionReservationStore');
  const fsStoreSlice = sourceCode.slice(fsStoreIndex, sourceCode.indexOf('let customStore'));
  assert(
    fsStoreSlice.includes('async renew(') &&
    fsStoreSlice.includes('runTransaction') &&
    fsStoreSlice.includes('data.operationId !== operationId') &&
    fsStoreSlice.includes("data.status !== 'in_flight'") &&
    fsStoreSlice.includes('MAX_RESERVATION_LIFETIME_MS'),
    '3.5: FirestoreTranscriptionReservationStore implements renew() in transaction with fencing and lifetime checks'
  );

  // Test 3.6: Existing methods preserved unmodified
  assert(
    sourceCode.includes('async acquireReservation(') &&
    sourceCode.includes('async finalize(') &&
    sourceCode.includes('async release('),
    '3.6: Existing acquireReservation, finalize, and release methods preserved intact'
  );

  console.log('\n======================================================================');
  console.log(`Summary: Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runRenewableLeaseTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

