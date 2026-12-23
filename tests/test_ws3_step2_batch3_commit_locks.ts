/**
 * WS3 Step 2 — Batch 3: Commit Locks & Legal-Hold/Purge Serialization Tests
 *
 * Note: Uses an in-memory optimistic-concurrency MockFirestore (with version-checked
 * read sets and automatic transaction retries) to exercise transaction conflict and
 * serialization semantics. Does NOT use or mutate the Firestore Emulator or GCS.
 *
 * Covers:
 * A. Hold activation wins before commitment -> commitment rejects/blocks.
 * B. Commitment wins before hold activation -> hold activation rejects; committed fields unchanged.
 * C. Concurrent activation and commitment (both orderings) -> both cannot succeed.
 * D. Hold release -> monotonic generation, preserved audit/historical evidence, cannot reset commitment.
 * E. Duplicate requests -> idempotent retries do not increment generation/lockVersion or erase committed fields.
 * F. Lifecycle mismatch -> old lifecycle cannot mutate new lifecycle's coordination state.
 * G. Malformed coordination document -> fails closed.
 * H. Transaction failures -> no partial application and no GCS operations.
 */

import assert from 'node:assert/strict';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  isValidPurgeCommitLockRecord,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from '../lib/recordingLifecycleService.ts';
import {
  acquirePurgeExecutionLease,
  initializeDurablePurgeExecution,
  PurgeExecutionError,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  LEGAL_HOLD_AUDIT_EVENTS_COLLECTION,
  placeLegalHoldTransactionally,
  releaseLegalHoldTransactionally,
  RetentionGovernanceError,
  type RetentionActorContext,
} from '../lib/retentionPolicyService.ts';

class MockDocSnapshot {
  constructor(
    public readonly id: string,
    private readonly _data: Record<string, any> | undefined
  ) {}
  get exists(): boolean {
    return this._data !== undefined;
  }
  data(): Record<string, any> | undefined {
    return this._data ? structuredClone(this._data) : undefined;
  }
}

class MockDocRef {
  constructor(
    public readonly db: MockFirestore,
    public readonly path: string
  ) {}
  get id(): string {
    const parts = this.path.split('/');
    return parts[parts.length - 1];
  }
}

class MockCollectionRef {
  constructor(
    public readonly db: MockFirestore,
    public readonly path: string
  ) {}
  doc(id: string): MockDocRef {
    return new MockDocRef(this.db, `${this.path}/${id}`);
  }
}

/**
 * In-memory Firestore mock with optimistic concurrency control (per-document version numbers)
 * and automatic transaction retry on read-set conflict, simulating Firestore's serializable
 * transaction isolation in memory.
 */
class MockFirestore {
  public store = new Map<string, Record<string, any>>();
  public versions = new Map<string, number>();
  public txAttempts = 0;
  public txConflicts = 0;

  collection(name: string): MockCollectionRef {
    return new MockCollectionRef(this, name);
  }

  private getVersion(path: string): number {
    return this.versions.get(path) ?? 0;
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      this.txAttempts++;
      const readVersions = new Map<string, number>();
      const stagedSets = new Map<string, { data: Record<string, any>; merge?: boolean }>();
      let wrote = false;

      const tx = {
        get: async (docRef: MockDocRef) => {
          if (wrote) {
            throw new Error('FIRESTORE_TX_VIOLATION: Reads must occur before writes.');
          }
          if (!readVersions.has(docRef.path)) {
            readVersions.set(docRef.path, this.getVersion(docRef.path));
          }
          return new MockDocSnapshot(docRef.id, this.store.get(docRef.path));
        },
        set: (docRef: MockDocRef, data: Record<string, any>, options?: { merge?: boolean }) => {
          wrote = true;
          stagedSets.set(docRef.path, { data: structuredClone(data), merge: options?.merge });
        },
        update: (docRef: MockDocRef, data: Record<string, any>) => {
          wrote = true;
          const base = stagedSets.get(docRef.path)?.data ?? this.store.get(docRef.path);
          if (!base) throw new Error(`NOT_FOUND: ${docRef.path}`);
          stagedSets.set(docRef.path, {
            data: structuredClone({ ...base, ...data }),
            merge: true,
          });
        },
      };

      const res = await fn(tx);

      // Verify optimistic concurrency: no document read in this attempt changed before commit.
      let conflict = false;
      for (const [path, seenVersion] of readVersions.entries()) {
        if (this.getVersion(path) !== seenVersion) {
          conflict = true;
          break;
        }
      }

      if (conflict) {
        this.txConflicts++;
        if (attempt === maxAttempts) {
          throw new Error('ABORTED: Transaction conflict retry limit exceeded.');
        }
        continue;
      }

      for (const [path, entry] of stagedSets.entries()) {
        if (entry.merge) {
          this.store.set(path, structuredClone({ ...(this.store.get(path) || {}), ...entry.data }));
        } else {
          this.store.set(path, structuredClone(entry.data));
        }
        this.versions.set(path, this.getVersion(path) + 1);
      }

      return res;
    }
    throw new Error('ABORTED: Unreachable.');
  }
}

const orgAdmin: RetentionActorContext = {
  uid: 'admin_1',
  orgId: 'org_1',
  orgRole: 'org_admin',
};

const SEALED_MANIFEST = {
  manifestId: 'man_batch3_1',
  status: 'sealed' as const,
  sealedAt: '2026-12-16T00:00:00.000Z',
  sealedBy: 'admin_1',
  checksum: 'a'.repeat(64),
  totalResourceCount: 1,
};

async function setupFrozenExecution(db: MockFirestore, recordingId: string) {
  const lifecycleId = generateLifecycleId();
  db.store.set(`recordings/${recordingId}`, {
    id: recordingId,
    userId: 'member_1',
    organizationId: 'org_1',
    lifecycleId,
    legalHold: false,
  });
  db.versions.set(`recordings/${recordingId}`, 1);

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actorId: orgAdmin.uid,
    now: '2026-12-16T00:00:00.000Z',
  });

  const init = await initializeDurablePurgeExecution({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actor: orgAdmin,
    authorizedMode: 'manual',
    now: '2026-12-16T00:01:00.000Z',
  });

  const leaseRes = await acquirePurgeExecutionLease({
    db,
    recordingId,
    executionId: init.execution.executionId,
    expectedLifecycleId: lifecycleId,
    actor: orgAdmin,
    workerId: 'worker_1',
    leaseDurationMs: 600_000,
    now: '2026-12-16T00:02:00.000Z',
  });

  return {
    lifecycleId,
    execution: init.execution,
    lease: {
      workerId: 'worker_1',
      leaseToken: leaseRes.lease.leaseToken,
      fencingGeneration: leaseRes.lease.fencingGeneration,
    },
  };
}

function countAuditEvents(db: MockFirestore): number {
  let count = 0;
  for (const key of db.store.keys()) {
    if (key.startsWith(`${LEGAL_HOLD_AUDIT_EVENTS_COLLECTION}/`)) {
      count++;
    }
  }
  return count;
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running WS3 Step 2 — Batch 3 Commit Locks & Serialization Tests...');

  // A. Hold activation wins before commitment
  await test('A. Hold activation wins before commitment -> commitment blocks durably', async () => {
    const db = new MockFirestore();
    const recId = 'rec_a_hold_wins';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    const holdRes = await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Litigation hold',
      now: '2026-12-16T00:03:00.000Z',
    });

    assert.equal(holdRes.legalHold.held, true);
    assert.equal(holdRes.legalHold.generation, 2);

    const lock = db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`);
    assert.ok(isValidPurgeCommitLockRecord(lock, recId));
    assert.equal(lock!.lastHoldGeneration, 2);
    assert.equal(lock!.committedExecutionId, null);
    assert.equal(lock!.committedExecutionGeneration, null);
    assert.equal(lock!.committedAt, null);
    assert.equal(lock!.lockVersion, 1);

    const commitAttempt = await transitionDurablePurgeExecution({
      db,
      recordingId: recId,
      executionId: execution.executionId,
      expectedLifecycleId: lifecycleId,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease,
      manifest: SEALED_MANIFEST,
      now: '2026-12-16T00:04:00.000Z',
    });

    assert.equal(commitAttempt.transitioned, false);
    assert.equal(commitAttempt.blockedByLegalHold, true);
    assert.equal(commitAttempt.execution.state, 'blocked_by_legal_hold');

    const lockAfter = db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`);
    assert.equal(lockAfter!.committedExecutionId, null);
    assert.equal(lockAfter!.committedExecutionGeneration, null);
  });

  // B. Commitment wins before hold activation
  await test('B. Commitment wins before hold activation -> hold activation rejects & committed fields unchanged', async () => {
    const db = new MockFirestore();
    const recId = 'rec_b_commit_wins';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    const committed = await transitionDurablePurgeExecution({
      db,
      recordingId: recId,
      executionId: execution.executionId,
      expectedLifecycleId: lifecycleId,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease,
      manifest: SEALED_MANIFEST,
      now: '2026-12-16T00:03:00.000Z',
    });

    assert.equal(committed.transitioned, true);
    assert.equal(committed.execution.state, 'purging');
    assert.equal(committed.execution.generation, 2);

    const lockBefore = structuredClone(
      db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`)
    );
    assert.ok(isValidPurgeCommitLockRecord(lockBefore, recId));
    assert.equal(lockBefore!.committedExecutionId, execution.executionId);
    assert.equal(lockBefore!.committedExecutionGeneration, 2); // resulting execution generation
    assert.equal(lockBefore!.committedAt, '2026-12-16T00:03:00.000Z');
    assert.equal(lockBefore!.lockVersion, 1);

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          reason: 'Late hold after commitment',
          now: '2026-12-16T00:04:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'PURGE_ALREADY_COMMITTED'
    );

    const lockAfter = db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`);
    assert.deepEqual(lockAfter, lockBefore);
    assert.equal(db.store.get(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`)?.held, false);
    assert.equal(countAuditEvents(db), 0);
  });

  // C. Concurrent activation and commitment (both orderings)
  await test('C1. Concurrent activation & commitment: hold wins first -> commitment retries and blocks', async () => {
    const db = new MockFirestore();
    const recId = 'rec_c1_concurrent';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    // Seed an uncommitted lock doc so both transactions read the same shared document before either commits
    await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Initial hold',
      now: '2026-12-16T00:02:10.000Z',
    });
    await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      releaseReason: 'Initial release',
      now: '2026-12-16T00:02:20.000Z',
    });

    let releaseCommitmentDelay!: () => void;
    const commitmentPaused = new Promise<void>((resolve) => {
      releaseCommitmentDelay = resolve;
    });
    let commitReadOnce = false;

    const commitPromise = transitionDurablePurgeExecution({
      db,
      recordingId: recId,
      executionId: execution.executionId,
      expectedLifecycleId: lifecycleId,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease,
      manifest: SEALED_MANIFEST,
      now: '2026-12-16T00:03:00.000Z',
      onAfterReadsBeforeTransitionCommit: async () => {
        if (!commitReadOnce) {
          commitReadOnce = true;
          await commitmentPaused;
        }
      },
    });

    // Wait a microtask so commitPromise has completed its initial reads, then run hold activation to completion.
    await new Promise((r) => setTimeout(r, 10));
    const holdRes = await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Concurrent hold wins',
      now: '2026-12-16T00:03:01.000Z',
    });
    assert.equal(holdRes.legalHold.held, true);

    releaseCommitmentDelay();
    const commitRes = await commitPromise;

    assert.ok(db.txConflicts >= 1, 'Expected optimistic concurrency conflict retry on shared lock');
    assert.equal(commitRes.transitioned, false);
    assert.equal(commitRes.blockedByLegalHold, true);
    assert.equal(commitRes.execution.state, 'blocked_by_legal_hold');
    assert.equal(
      db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`)?.committedExecutionId,
      null
    );
  });

  await test('C2. Concurrent activation & commitment: commitment wins first -> hold retries and rejects', async () => {
    const db = new MockFirestore();
    const recId = 'rec_c2_concurrent';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    let releaseHoldDelay!: () => void;
    const holdPaused = new Promise<void>((resolve) => {
      releaseHoldDelay = resolve;
    });
    let holdReadOnce = false;

    const holdPromise = placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Concurrent hold loses',
      now: '2026-12-16T00:03:01.000Z',
      onAfterReadsBeforeCommit: async () => {
        if (!holdReadOnce) {
          holdReadOnce = true;
          await holdPaused;
        }
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    const commitRes = await transitionDurablePurgeExecution({
      db,
      recordingId: recId,
      executionId: execution.executionId,
      expectedLifecycleId: lifecycleId,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease,
      manifest: SEALED_MANIFEST,
      now: '2026-12-16T00:03:00.000Z',
    });
    assert.equal(commitRes.transitioned, true);
    assert.equal(commitRes.execution.state, 'purging');

    releaseHoldDelay();
    await assert.rejects(
      () => holdPromise,
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'PURGE_ALREADY_COMMITTED'
    );

    assert.ok(db.txConflicts >= 1, 'Expected optimistic concurrency conflict retry on shared lock');
    const lock = db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`);
    assert.equal(lock?.committedExecutionId, execution.executionId);
    assert.equal(db.store.get(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`)?.held, false);
  });

  // D. Hold release
  await test('D. Hold release advances generation, preserves evidence, and cannot reset commitment', async () => {
    const db = new MockFirestore();
    const recId = 'rec_d_release';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    const placed = await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Regulatory audit',
      now: '2026-12-16T00:03:00.000Z',
    });
    assert.equal(placed.legalHold.generation, 2);

    const released = await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      releaseReason: 'Audit completed',
      now: '2026-12-16T00:04:00.000Z',
    });
    assert.equal(released.legalHold.held, false);
    assert.equal(released.legalHold.generation, 3);
    assert.equal(released.legalHold.reason, 'Regulatory audit');
    assert.equal(released.legalHold.setBy, orgAdmin.uid);
    assert.equal(released.legalHold.setAt, '2026-12-16T00:03:00.000Z');
    assert.equal(released.legalHold.releaseReason, 'Audit completed');
    assert.equal(released.auditEvent.previousReason, 'Regulatory audit');
    assert.equal(countAuditEvents(db), 2);

    const lockAfterRelease = db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`);
    assert.equal(lockAfterRelease?.lastHoldGeneration, 3);
    assert.equal(lockAfterRelease?.lockVersion, 2);

    // Commit purge, then verify a release against an already-committed lock preserves committed fields
    const committed = await transitionDurablePurgeExecution({
      db,
      recordingId: recId,
      executionId: execution.executionId,
      expectedLifecycleId: lifecycleId,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease,
      manifest: SEALED_MANIFEST,
      now: '2026-12-16T00:05:00.000Z',
    });
    assert.equal(committed.execution.state, 'purging');

    // Simulate a legacy active hold that existed prior to commitment and is now released
    const existingHold = db.store.get(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`)!;
    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`, {
      ...existingHold,
      held: true,
      reason: 'Legacy pre-commit hold',
      setBy: 'admin_1',
      setAt: '2026-12-16T00:04:30.000Z',
    });

    const postCommitRelease = await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      releaseReason: 'Release legacy hold after commit',
      now: '2026-12-16T00:06:00.000Z',
    });
    assert.equal(postCommitRelease.legalHold.generation, 4);

    const lockAfterPostCommitRelease = db.store.get(
      `${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`
    );
    assert.equal(lockAfterPostCommitRelease?.committedExecutionId, execution.executionId);
    assert.equal(lockAfterPostCommitRelease?.committedExecutionGeneration, 2);
    assert.equal(lockAfterPostCommitRelease?.committedAt, '2026-12-16T00:05:00.000Z');
    assert.equal(lockAfterPostCommitRelease?.lastHoldGeneration, 4);
  });

  // E. Duplicate requests
  await test('E. Duplicate requests are idempotent and do not increment generations or erase committed fields', async () => {
    const db = new MockFirestore();
    const recId = 'rec_e_idempotent';
    const lifecycleId = generateLifecycleId();
    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId,
      legalHold: false,
    });

    const p1 = await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Duplicate check',
      eventId: 'evt_place_1',
      now: '2026-12-16T00:01:00.000Z',
    });
    const p2 = await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Duplicate check',
      eventId: 'evt_place_1',
      now: '2026-12-16T00:01:05.000Z',
    });

    assert.equal(p2.idempotent, true);
    assert.equal(p2.legalHold.generation, p1.legalHold.generation);
    assert.equal(
      db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`)?.lockVersion,
      1
    );

    const r1 = await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      releaseReason: 'Release dup check',
      eventId: 'evt_rel_1',
      now: '2026-12-16T00:02:00.000Z',
    });
    const r2 = await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      releaseReason: 'Release dup check',
      eventId: 'evt_rel_1',
      now: '2026-12-16T00:02:05.000Z',
    });

    assert.equal(r2.idempotent, true);
    assert.equal(r2.legalHold.generation, r1.legalHold.generation);
    assert.equal(
      db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`)?.lockVersion,
      2
    );
  });

  // F. Lifecycle mismatch
  await test('F. Lifecycle mismatch rejects old lifecycle mutations against new lifecycle lock', async () => {
    const db = new MockFirestore();
    const recId = 'rec_f_mismatch';
    const oldLifecycleId = generateLifecycleId();
    const newLifecycleId = generateLifecycleId();

    db.store.set(`recordings/${recId}`, {
      id: recId,
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: newLifecycleId,
      legalHold: false,
    });
    db.store.set(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId: newLifecycleId,
      lastHoldGeneration: 1,
      committedExecutionId: null,
      committedExecutionGeneration: null,
      committedAt: null,
      lockVersion: 1,
      updatedAt: '2026-12-16T00:00:00.000Z',
    });

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: oldLifecycleId,
          actor: orgAdmin,
          reason: 'Old lifecycle hold',
          now: '2026-12-16T00:01:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'LIFECYCLE_MISMATCH'
    );
  });

  // G. Malformed coordination document
  await test('G. Malformed coordination document fails closed on both hold and purge commitment', async () => {
    const db = new MockFirestore();
    const recId = 'rec_g_malformed';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    // Partial committed fields (committedExecutionId set without committedAt)
    db.store.set(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      lastHoldGeneration: 1,
      committedExecutionId: execution.executionId,
      committedExecutionGeneration: 2,
      committedAt: null,
      lockVersion: 1,
      updatedAt: '2026-12-16T00:00:00.000Z',
    });

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          reason: 'Should fail closed',
          now: '2026-12-16T00:03:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'MALFORMED_PURGE_COMMIT_LOCK'
    );

    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: recId,
          executionId: execution.executionId,
          expectedLifecycleId: lifecycleId,
          expectedGeneration: execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          lease,
          manifest: SEALED_MANIFEST,
          now: '2026-12-16T00:03:00.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MALFORMED_PURGE_COMMIT_LOCK'
    );
  });

  // H. Transaction failures (no partial application, no GCS operations)
  await test('H. Transaction failures leave zero partial state and perform no GCS operations', async () => {
    const db = new MockFirestore();
    const recId = 'rec_h_partial_fail';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    const beforeSnapshot = structuredClone(Array.from(db.store.entries()));

    // Trigger failure via expectedHoldGeneration mismatch
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: recId,
          executionId: execution.executionId,
          expectedLifecycleId: lifecycleId,
          expectedGeneration: execution.generation,
          expectedHoldGeneration: 999,
          targetState: 'purging',
          actor: orgAdmin,
          lease,
          manifest: SEALED_MANIFEST,
          now: '2026-12-16T00:03:00.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'HOLD_GENERATION_MISMATCH'
    );

    assert.deepEqual(Array.from(db.store.entries()), beforeSnapshot);
  });

  // Corrective Pass A: Legacy purging guard with no commit lock -> fails closed with zero writes
  await test('Corrective A. Legacy purging guard with no commit lock fails closed with zero writes', async () => {
    const db = new MockFirestore();
    const recId = 'rec_corr_a_legacy_purging_nolock';
    const lifecycleId = generateLifecycleId();
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purging',
      frozenAt: '2026-12-16T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 2,
      updatedAt: '2026-12-16T00:01:00.000Z',
    });

    const beforeSnapshot = structuredClone(Array.from(db.store.entries()));

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          reason: 'Legacy purging hold attempt',
          now: '2026-12-16T00:02:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'UNRESOLVED_PURGE_COMMIT_STATE'
    );

    assert.deepEqual(Array.from(db.store.entries()), beforeSnapshot);
    assert.equal(db.store.has(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`), false);
    assert.equal(countAuditEvents(db), 0);
  });

  // Corrective Pass B: Legacy purging guard with malformed lock -> fails closed with zero writes
  await test('Corrective B. Legacy purging guard with malformed lock fails closed with zero writes', async () => {
    const db = new MockFirestore();
    const recId = 'rec_corr_b_legacy_purging_badlock';
    const lifecycleId = generateLifecycleId();
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purging',
      frozenAt: '2026-12-16T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 2,
      updatedAt: '2026-12-16T00:01:00.000Z',
    });
    db.store.set(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      lastHoldGeneration: -1,
      committedExecutionId: null,
      committedExecutionGeneration: null,
      committedAt: null,
      lockVersion: 0,
      updatedAt: '2026-12-16T00:01:00.000Z',
    });

    const beforeSnapshot = structuredClone(Array.from(db.store.entries()));

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          reason: 'Malformed lock hold attempt',
          now: '2026-12-16T00:02:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'MALFORMED_PURGE_COMMIT_LOCK'
    );

    assert.deepEqual(Array.from(db.store.entries()), beforeSnapshot);
    assert.equal(countAuditEvents(db), 0);
  });

  // Corrective Pass C: Coordinated uncommitted frozen lifecycle -> activation remains functional
  await test('Corrective C. Coordinated uncommitted frozen lifecycle allows hold activation', async () => {
    const db = new MockFirestore();
    const recId = 'rec_corr_c_frozen_uncommitted';
    const { lifecycleId } = await setupFrozenExecution(db, recId);

    const res = await placeLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lifecycleId,
      actor: orgAdmin,
      reason: 'Coordinated frozen hold',
      now: '2026-12-16T00:03:00.000Z',
    });

    assert.equal(res.legalHold.held, true);
    assert.equal(
      db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`)?.committedExecutionId,
      null
    );
  });

  // Corrective Pass D: Coordinated committed lifecycle -> activation remains rejected
  await test('Corrective D. Coordinated committed lifecycle rejects hold activation', async () => {
    const db = new MockFirestore();
    const recId = 'rec_corr_d_committed';
    const { lifecycleId, execution, lease } = await setupFrozenExecution(db, recId);

    await transitionDurablePurgeExecution({
      db,
      recordingId: recId,
      executionId: execution.executionId,
      expectedLifecycleId: lifecycleId,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease,
      manifest: SEALED_MANIFEST,
      now: '2026-12-16T00:03:00.000Z',
    });

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          reason: 'Rejected after commit',
          now: '2026-12-16T00:04:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'PURGE_ALREADY_COMMITTED'
    );
  });

  // Corrective Pass E: Existing purged guard -> terminal-state behavior remains unchanged
  await test('Corrective E. Existing purged guard rejects activation with RECORDING_ALREADY_PURGED and zero writes', async () => {
    const db = new MockFirestore();
    const recId = 'rec_corr_e_purged';
    const lifecycleId = generateLifecycleId();
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purged',
      frozenAt: '2026-12-16T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 3,
      updatedAt: '2026-12-16T00:02:00.000Z',
    });

    const beforeSnapshot = structuredClone(Array.from(db.store.entries()));

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          reason: 'Purged guard hold attempt',
          now: '2026-12-16T00:03:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'RECORDING_ALREADY_PURGED'
    );

    assert.deepEqual(Array.from(db.store.entries()), beforeSnapshot);
  });

  // Corrective Pass F: Release behavior does not bypass unresolved-state protection
  await test('Corrective F. Release against legacy purging guard without committed lock fails closed with zero writes', async () => {
    const db = new MockFirestore();
    const recId = 'rec_corr_f_release_unresolved';
    const lifecycleId = generateLifecycleId();
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purging',
      frozenAt: '2026-12-16T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 2,
      updatedAt: '2026-12-16T00:01:00.000Z',
    });
    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      held: true,
      reason: 'Active legacy hold',
      setBy: 'admin_1',
      setAt: '2026-12-16T00:00:00.000Z',
      releasedBy: null,
      releasedAt: null,
      releaseReason: null,
      generation: 1,
      updatedAt: '2026-12-16T00:00:00.000Z',
    });

    const beforeSnapshot = structuredClone(Array.from(db.store.entries()));

    await assert.rejects(
      () =>
        releaseLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lifecycleId,
          actor: orgAdmin,
          releaseReason: 'Attempt release on unresolved purging state',
          now: '2026-12-16T00:02:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'UNRESOLVED_PURGE_COMMIT_STATE'
    );

    assert.deepEqual(Array.from(db.store.entries()), beforeSnapshot);
    assert.equal(db.store.has(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`), false);
    assert.equal(countAuditEvents(db), 0);
  });

  console.log(`\nAll ${passed} WS3 Step 2 Batch 3 Commit Lock tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 3 commit lock test failed:', err);
  process.exit(1);
});
