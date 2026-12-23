/**
 * Batch 4B.3b.2b.3 — Durable Purge Execution Lease, Fencing, Recovery & Failure Classification Unit Tests
 *
 * Covers Section 9 scenarios 1-23 + Section 8 failure classification using deterministic
 * injected clocks and transactional in-memory Firestore mocks (no timing sleeps).
 */

import assert from 'node:assert/strict';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from '../lib/recordingLifecycleService.ts';
import {
  acquirePurgeExecutionLease,
  classifyPurgeExecutionError,
  initializeDurablePurgeExecution,
  isValidPurgeExecutionLeaseRecord,
  isValidPurgeExecutionRecord,
  PurgeExecutionError,
  reclaimExpiredPurgeExecutionLease,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  RECORDING_PURGE_LEASES_COLLECTION,
  recoverPurgeExecution,
  releasePurgeExecutionLease,
  renewPurgeExecutionLease,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  placeLegalHoldTransactionally,
  releaseLegalHoldTransactionally,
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

class MockFirestore {
  public store = new Map<string, Record<string, any>>();
  collection(name: string): MockCollectionRef {
    return new MockCollectionRef(this, name);
  }
  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const stagedSets = new Map<string, { data: Record<string, any>; merge?: boolean }>();
    let wrote = false;
    const tx = {
      get: async (docRef: MockDocRef) => {
        if (wrote) {
          throw new Error('FIRESTORE_TX_VIOLATION: Reads must occur before writes.');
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
        stagedSets.set(docRef.path, { data: structuredClone({ ...base, ...data }), merge: true });
      },
    };
    const res = await fn(tx);
    for (const [path, entry] of stagedSets.entries()) {
      if (entry.merge) {
        this.store.set(path, structuredClone({ ...(this.store.get(path) || {}), ...entry.data }));
      } else {
        this.store.set(path, structuredClone(entry.data));
      }
    }
    return res;
  }
}

const orgAdmin: RetentionActorContext = { uid: 'admin_1', orgId: 'org_1', orgRole: 'org_admin' };
const SEALED_MANIFEST = {
  manifestId: 'man_lease_1',
  status: 'sealed' as const,
  sealedAt: '2026-12-16T00:00:00.000Z',
  sealedBy: 'admin_1',
};

async function setupFrozenExecution(db: MockFirestore, recId: string, nowIso = '2026-12-16T00:00:00.000Z') {
  const lc = generateLifecycleId();
  db.store.set(`recordings/${recId}`, {
    id: recId,
    userId: 'member_1',
    organizationId: 'org_1',
    lifecycleId: lc,
    legalHold: false,
  });
  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: recId,
    expectedLifecycleId: lc,
    actorId: 'admin_1',
    now: nowIso,
  });
  const init = await initializeDurablePurgeExecution({
    db,
    recordingId: recId,
    expectedLifecycleId: lc,
    actor: orgAdmin,
    authorizedMode: 'manual',
    now: nowIso,
  });
  return { lc, execution: init.execution };
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running Batch 4B.3b.2b.3 Durable Purge Lease & Recovery Unit Tests...');

  // 1-2: Initial lease acquisition & duplicate acquisition
  await test('1-2. Initial lease acquisition, duplicate rejection, and idempotent replay', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T01:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_1', t0);

    const acq1 = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_1',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 30_000,
      idempotencyKey: 'acq-key-1',
      now: t0,
    });
    assert.equal(acq1.acquired, true);
    assert.equal(acq1.idempotent, false);
    assert.equal(acq1.lease.fencingGeneration, 1);
    assert.equal(acq1.lease.leaseOwnerId, 'worker_a');
    assert.equal(acq1.lease.status, 'active');
    assert.equal(acq1.lease.executionId, execution.executionId);
    assert.equal(acq1.lease.lifecycleId, lc);
    assert.equal(acq1.lease.expiresAt, '2026-12-16T01:00:30.000Z');
    assert.equal(isValidPurgeExecutionLeaseRecord(acq1.lease, 'rec_1'), true);

    // Idempotent replay with same workerId and idempotencyKey does NOT reset expiry or increment generation
    const replay = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_1',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 60_000,
      idempotencyKey: 'acq-key-1',
      now: '2026-12-16T01:00:10.000Z',
    });
    assert.equal(replay.acquired, false);
    assert.equal(replay.idempotent, true);
    assert.equal(replay.lease.leaseToken, acq1.lease.leaseToken);
    assert.equal(replay.lease.fencingGeneration, 1);
    assert.equal(replay.lease.expiresAt, '2026-12-16T01:00:30.000Z');

    // Second worker cannot acquire unexpired lease
    await assert.rejects(
      () =>
        acquirePurgeExecutionLease({
          db,
          recordingId: 'rec_1',
          actor: orgAdmin,
          workerId: 'worker_b',
          now: '2026-12-16T01:00:10.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_ALREADY_ACTIVE'
    );
  });

  // 3-4: Renewal by current owner vs different owner
  await test('3-4. Renewal by current owner extends expiry; different owner rejected', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T01:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_2', t0);
    const acq = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_2',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 30_000,
      now: t0,
    });

    const t1 = '2026-12-16T01:00:20.000Z';
    const renewed = await renewPurgeExecutionLease({
      db,
      recordingId: 'rec_2',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseToken: acq.lease.leaseToken,
      expectedFencingGeneration: 1,
      leaseDurationMs: 30_000,
      now: t1,
    });
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.blockedByLegalHold, false);
    assert.equal(renewed.lease.fencingGeneration, 1);
    assert.equal(renewed.lease.leaseToken, acq.lease.leaseToken);
    assert.equal(renewed.lease.lastHeartbeatAt, t1);
    assert.equal(renewed.lease.expiresAt, '2026-12-16T01:00:50.000Z');

    await assert.rejects(
      () =>
        renewPurgeExecutionLease({
          db,
          recordingId: 'rec_2',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          workerId: 'worker_b',
          leaseToken: acq.lease.leaseToken,
          expectedFencingGeneration: 1,
          now: t1,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_OWNER_MISMATCH'
    );
  });

  // 5-9: Expiry, reclamation, fencing increment, and stale worker rejections
  await test('5-9. Expired lease reclamation increments fencing and fences stale worker out of renew, release, and transitions', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T01:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_3', t0);
    const acqA = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_3',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 10_000,
      now: t0,
    });

    // At expiry boundary (t0 + 10s), worker_a cannot renew expired lease
    const tExp = '2026-12-16T01:00:10.000Z';
    await assert.rejects(
      () =>
        renewPurgeExecutionLease({
          db,
          recordingId: 'rec_3',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          workerId: 'worker_a',
          leaseToken: acqA.lease.leaseToken,
          expectedFencingGeneration: 1,
          now: tExp,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_EXPIRED'
    );

    // worker_b reclaims expired lease -> fencingGeneration becomes 2
    const reclaimB = await reclaimExpiredPurgeExecutionLease({
      db,
      recordingId: 'rec_3',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      workerId: 'worker_b',
      expectedFencingGeneration: 1,
      leaseDurationMs: 20_000,
      now: tExp,
    });
    assert.equal(reclaimB.reclaimed, true);
    assert.equal(reclaimB.lease.fencingGeneration, 2);
    assert.equal(reclaimB.lease.leaseOwnerId, 'worker_b');
    assert.notEqual(reclaimB.lease.leaseToken, acqA.lease.leaseToken);

    // Stale worker_a cannot renew, release, or transition after ownership changed
    const tActiveB = '2026-12-16T01:00:15.000Z';
    await assert.rejects(
      () =>
        renewPurgeExecutionLease({
          db,
          recordingId: 'rec_3',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          workerId: 'worker_a',
          leaseToken: acqA.lease.leaseToken,
          expectedFencingGeneration: 1,
          now: tActiveB,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_OWNER_MISMATCH'
    );

    await assert.rejects(
      () =>
        releasePurgeExecutionLease({
          db,
          recordingId: 'rec_3',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          workerId: 'worker_a',
          leaseToken: acqA.lease.leaseToken,
          expectedFencingGeneration: 1,
          now: tActiveB,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_OWNER_MISMATCH'
    );

    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_3',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          manifest: SEALED_MANIFEST,
          lease: {
            workerId: 'worker_a',
            leaseToken: acqA.lease.leaseToken,
            fencingGeneration: 1,
          },
          now: tActiveB,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_OWNER_MISMATCH'
    );

    // Unleased transition while active lease exists also rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_3',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          manifest: SEALED_MANIFEST,
          now: tActiveB,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_REQUIRED'
    );

    // worker_b with valid lease transitions frozen -> purging
    const toPurging = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_3',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      manifest: SEALED_MANIFEST,
      lease: {
        workerId: 'worker_b',
        leaseToken: reclaimB.lease.leaseToken,
        fencingGeneration: 2,
      },
      now: tActiveB,
    });
    assert.equal(toPurging.transitioned, true);
    assert.equal(toPurging.execution.state, 'purging');

    // worker_b releases lease idempotently, then re-acquires -> fencingGeneration=3
    const rel1 = await releasePurgeExecutionLease({
      db,
      recordingId: 'rec_3',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      workerId: 'worker_b',
      leaseToken: reclaimB.lease.leaseToken,
      expectedFencingGeneration: 2,
      now: tActiveB,
    });
    assert.equal(rel1.released, true);
    assert.equal(rel1.lease.status, 'released');

    const rel2 = await releasePurgeExecutionLease({
      db,
      recordingId: 'rec_3',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      workerId: 'worker_b',
      leaseToken: reclaimB.lease.leaseToken,
      expectedFencingGeneration: 2,
      now: tActiveB,
    });
    assert.equal(rel2.released, false);
    assert.equal(rel2.idempotent, true);

    const acq3 = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_3',
      actor: orgAdmin,
      workerId: 'worker_c',
      now: tActiveB,
    });
    assert.equal(acq3.lease.fencingGeneration, 3);
  });

  // 10: Missing or malformed lease state
  await test('10. Missing lease on purging execution and malformed lease state fail closed', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T01:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_4', t0);

    // Malformed lease doc must not be treated as available
    db.store.set(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_4`, {
      recordingId: 'rec_4',
      corrupt: true,
    });

    await assert.rejects(
      () =>
        acquirePurgeExecutionLease({
          db,
          recordingId: 'rec_4',
          actor: orgAdmin,
          workerId: 'worker_a',
          now: t0,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MALFORMED_PURGE_LEASE'
    );

    await assert.rejects(
      () =>
        recoverPurgeExecution({
          db,
          recordingId: 'rec_4',
          actor: orgAdmin,
          workerId: 'worker_a',
          now: t0,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MALFORMED_PURGE_LEASE'
    );

    // Missing lease doc while execution is in 'purging' must fail closed
    db.store.delete(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_4`);

    // Unleased transition into 'purging' must be rejected unconditionally
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_4',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          manifest: SEALED_MANIFEST,
          now: t0,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_REQUIRED'
    );

    // Create already-purging fixture ONLY via valid lease acquisition + lease-authorized transition
    const acq4 = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_4',
      actor: orgAdmin,
      workerId: 'worker_a',
      now: t0,
    });
    await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_4',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      manifest: SEALED_MANIFEST,
      lease: {
        workerId: 'worker_a',
        leaseToken: acq4.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: t0,
    });

    // Remove lease document to simulate missing lease on an already-purging execution
    db.store.delete(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_4`);

    await assert.rejects(
      () =>
        recoverPurgeExecution({
          db,
          recordingId: 'rec_4',
          actor: orgAdmin,
          workerId: 'worker_a',
          now: t0,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MISSING_LEASE_STATE'
    );
  });

  // 11-18: Recovery scenarios
  await test('11-18. Recovery after crash/expiry, repeated idempotency, active-lease conflict, guard mismatch, failed resumption, and terminal protection', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T02:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_5', t0);

    // Worker A acquires and enters purging, then crashes
    const acqA = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_5',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 15_000,
      now: t0,
    });
    const purgingExec = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_5',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      manifest: SEALED_MANIFEST,
      lease: {
        workerId: 'worker_a',
        leaseToken: acqA.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: t0,
    });

    // Recovery while lease is still active rejects
    await assert.rejects(
      () =>
        recoverPurgeExecution({
          db,
          recordingId: 'rec_5',
          actor: orgAdmin,
          workerId: 'worker_b',
          now: '2026-12-16T02:00:05.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_ALREADY_ACTIVE'
    );

    // After expiry, worker_b recovers with idempotencyKey
    const tRec = '2026-12-16T02:00:20.000Z';
    const rec1 = await recoverPurgeExecution({
      db,
      recordingId: 'rec_5',
      actor: orgAdmin,
      workerId: 'worker_b',
      leaseDurationMs: 30_000,
      idempotencyKey: 'rec-key-1',
      now: tRec,
    });
    assert.equal(rec1.recovered, true);
    assert.equal(rec1.idempotent, false);
    assert.equal(rec1.execution.executionId, execution.executionId);
    assert.equal(rec1.execution.lifecycleId, lc);
    assert.equal(rec1.lease!.fencingGeneration, 2);

    // Repeated recovery with same idempotencyKey is idempotent
    const recRepeat = await recoverPurgeExecution({
      db,
      recordingId: 'rec_5',
      actor: orgAdmin,
      workerId: 'worker_b',
      leaseDurationMs: 60_000,
      idempotencyKey: 'rec-key-1',
      now: '2026-12-16T02:00:25.000Z',
    });
    assert.equal(recRepeat.recovered, false);
    assert.equal(recRepeat.idempotent, true);
    assert.equal(recRepeat.lease!.fencingGeneration, 2);
    assert.equal(recRepeat.lease!.leaseToken, rec1.lease!.leaseToken);
    assert.equal(recRepeat.lease!.expiresAt, '2026-12-16T02:00:50.000Z');

    // worker_b transitions purging -> failed
    const failedRes = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_5',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: purgingExec.execution.generation,
      targetState: 'failed',
      actor: orgAdmin,
      errorCode: 'TRANSIENT_TIMEOUT',
      errorMessage: 'Network timeout',
      failureClass: 'transient_infrastructure',
      failureRetryable: true,
      lease: {
        workerId: 'worker_b',
        leaseToken: rec1.lease!.leaseToken,
        fencingGeneration: 2,
      },
      now: '2026-12-16T02:00:30.000Z',
    });
    assert.equal(failedRes.execution.state, 'failed');
    assert.equal(failedRes.execution.lastFailureClass, 'transient_infrastructure');
    assert.equal(failedRes.execution.lastFailureRetryable, true);

    // Guard/execution generation mismatch blocks recovery
    const guardPath = `${RECORDING_PURGE_GUARDS_COLLECTION}/rec_5`;
    const savedGuard = db.store.get(guardPath)!;
    db.store.set(guardPath, { ...savedGuard, generation: savedGuard.generation + 99 });
    await assert.rejects(
      () =>
        recoverPurgeExecution({
          db,
          recordingId: 'rec_5',
          actor: orgAdmin,
          workerId: 'worker_c',
          now: '2026-12-16T02:01:00.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'GUARD_EXECUTION_GENERATION_MISMATCH'
    );
    db.store.set(guardPath, savedGuard);

    // Failed execution resumption after expiry preserves executionId, lifecycleId, and sealed manifest
    const resumed = await recoverPurgeExecution({
      db,
      recordingId: 'rec_5',
      actor: orgAdmin,
      workerId: 'worker_c',
      resumeToPurging: true,
      leaseDurationMs: 30_000,
      now: '2026-12-16T02:01:00.000Z',
    });
    assert.equal(resumed.recovered, true);
    assert.equal(resumed.resumedToPurging, true);
    assert.equal(resumed.execution.state, 'purging');
    assert.equal(resumed.execution.executionId, execution.executionId);
    assert.equal(resumed.execution.lifecycleId, lc);
    assert.equal(resumed.execution.manifest?.manifestId, SEALED_MANIFEST.manifestId);
    assert.equal(resumed.lease!.fencingGeneration, 3);

    // Complete purging -> purged; lease is auto-released and terminal state rejects recovery
    const purgedRes = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_5',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: resumed.execution.generation,
      targetState: 'purged',
      actor: orgAdmin,
      lease: {
        workerId: 'worker_c',
        leaseToken: resumed.lease!.leaseToken,
        fencingGeneration: 3,
      },
      now: '2026-12-16T02:01:10.000Z',
    });
    assert.equal(purgedRes.execution.state, 'purged');
    assert.equal(db.store.get(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_5`)?.status, 'released');

    await assert.rejects(
      () =>
        recoverPurgeExecution({
          db,
          recordingId: 'rec_5',
          actor: orgAdmin,
          workerId: 'worker_d',
          now: '2026-12-16T02:02:00.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'TERMINAL_EXECUTION_STATE'
    );
  });

  // 19-23: Legal hold interactions with lease & recovery
  await test('19-23. Legal hold prevents acquisition, blocks renewal & revokes lease, blocks stale workers, and release restores resumability', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T03:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_6', t0);

    // Place legal hold before acquisition
    await placeLegalHoldTransactionally({
      db,
      recordingId: 'rec_6',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      reason: 'Audit hold',
      now: t0,
    });

    await assert.rejects(
      () =>
        acquirePurgeExecutionLease({
          db,
          recordingId: 'rec_6',
          actor: orgAdmin,
          workerId: 'worker_a',
          now: t0,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_ACTIVE'
    );

    // Release hold, acquire lease, then introduce hold during active lease
    await releaseLegalHoldTransactionally({
      db,
      recordingId: 'rec_6',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Audit cleared',
      now: '2026-12-16T03:00:05.000Z',
    });

    const acq = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_6',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 60_000,
      now: '2026-12-16T03:00:10.000Z',
    });

    await placeLegalHoldTransactionally({
      db,
      recordingId: 'rec_6',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      reason: 'Litigation hold',
      now: '2026-12-16T03:00:20.000Z',
    });

    // Renewal observes hold -> durably blocks execution, syncs guard, and revokes lease
    const renewBlocked = await renewPurgeExecutionLease({
      db,
      recordingId: 'rec_6',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseToken: acq.lease.leaseToken,
      expectedFencingGeneration: 1,
      now: '2026-12-16T03:00:25.000Z',
    });
    assert.equal(renewBlocked.renewed, false);
    assert.equal(renewBlocked.blockedByLegalHold, true);
    assert.equal(renewBlocked.execution.state, 'blocked_by_legal_hold');
    assert.equal(renewBlocked.lease.status, 'released');
    assert.equal(db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_6`)?.status, 'frozen');

    // Stale worker cannot transition after legal-hold blocking
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_6',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: renewBlocked.execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          manifest: SEALED_MANIFEST,
          lease: {
            workerId: 'worker_a',
            leaseToken: acq.lease.leaseToken,
            fencingGeneration: 1,
          },
          now: '2026-12-16T03:00:30.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_NOT_ACTIVE'
    );

    // Release legal hold -> unblock blocked_by_legal_hold -> frozen -> re-acquire lease
    await releaseLegalHoldTransactionally({
      db,
      recordingId: 'rec_6',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Hold lifted',
      now: '2026-12-16T03:00:35.000Z',
    });
    const holdDoc = db.store.get(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_6`);
    assert.equal(holdDoc?.held, false);

    const unblocked = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_6',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: renewBlocked.execution.generation,
      targetState: 'frozen',
      actor: orgAdmin,
      now: '2026-12-16T03:00:40.000Z',
    });
    assert.equal(unblocked.execution.state, 'frozen');

    const acqAfter = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_6',
      actor: orgAdmin,
      workerId: 'worker_b',
      now: '2026-12-16T03:00:45.000Z',
    });
    assert.equal(acqAfter.lease.fencingGeneration, 2);
    assert.equal(isValidPurgeExecutionRecord(db.store.get(`${RECORDING_PURGE_EXECUTIONS_COLLECTION}/rec_6`), 'rec_6'), true);
  });

  // Failure classification
  await test('24. Failure classification distinguishes retryable vs non-retryable failures', async () => {
    assert.deepEqual(
      classifyPurgeExecutionError(new PurgeExecutionError('UNAUTHORIZED', 'no')),
      { failureClass: 'invalid_identity', retryable: false, code: 'UNAUTHORIZED' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError(new PurgeExecutionError('LEGAL_HOLD_ACTIVE', 'held')),
      { failureClass: 'legal_hold_blocked', retryable: false, code: 'LEGAL_HOLD_ACTIVE' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError(new PurgeExecutionError('MALFORMED_PURGE_LEASE', 'bad')),
      { failureClass: 'malformed_state', retryable: false, code: 'MALFORMED_PURGE_LEASE' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError(new PurgeExecutionError('LEASE_EXPIRED', 'exp')),
      { failureClass: 'lease_ownership_loss', retryable: false, code: 'LEASE_EXPIRED' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError(new PurgeExecutionError('MANIFEST_NOT_SEALED', 'unsealed')),
      { failureClass: 'invalid_manifest', retryable: false, code: 'MANIFEST_NOT_SEALED' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError(new PurgeExecutionError('TERMINAL_EXECUTION_STATE', 'done')),
      { failureClass: 'terminal_state', retryable: false, code: 'TERMINAL_EXECUTION_STATE' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError({ code: 'ABORTED', message: 'tx contention' }),
      { failureClass: 'transaction_contention', retryable: true, code: 'ABORTED' }
    );
    assert.deepEqual(
      classifyPurgeExecutionError({ code: 'UNAVAILABLE', message: 'backend down' }),
      { failureClass: 'transient_infrastructure', retryable: true, code: 'UNAVAILABLE' }
    );
  });

  // 25: Mandatory lease enforcement across all worker-driven transitions
  await test('25. Unleased, expired, stale-fencing, missing, and malformed lease transitions are rejected; valid lease transitions succeed', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T04:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_7', t0);

    // 1. Unleased frozen -> purging rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          manifest: SEALED_MANIFEST,
          now: t0,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_REQUIRED'
    );

    // Acquire lease and test missing/malformed/expired/stale-fencing
    const acq = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_7',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 10_000,
      now: t0,
    });

    // Expired lease rejected on transition
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          manifest: SEALED_MANIFEST,
          lease: {
            workerId: 'worker_a',
            leaseToken: acq.lease.leaseToken,
            fencingGeneration: 1,
          },
          now: '2026-12-16T04:00:10.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_EXPIRED'
    );

    // Valid lease frozen -> purging succeeds
    const purging1 = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_7',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      manifest: SEALED_MANIFEST,
      lease: {
        workerId: 'worker_a',
        leaseToken: acq.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: '2026-12-16T04:00:05.000Z',
    });
    assert.equal(purging1.execution.state, 'purging');

    // 2. Unleased purging -> failed rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: purging1.execution.generation,
          targetState: 'failed',
          actor: orgAdmin,
          now: '2026-12-16T04:00:06.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_REQUIRED'
    );

    // 3. Unleased purging -> purged rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: purging1.execution.generation,
          targetState: 'purged',
          actor: orgAdmin,
          now: '2026-12-16T04:00:06.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_REQUIRED'
    );

    // Stale fencing generation rejected (even with valid token/owner)
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: purging1.execution.generation,
          targetState: 'failed',
          actor: orgAdmin,
          lease: {
            workerId: 'worker_a',
            leaseToken: acq.lease.leaseToken,
            fencingGeneration: 99,
          },
          now: '2026-12-16T04:00:06.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'STALE_FENCING_GENERATION'
    );

    // Valid lease purging -> failed succeeds
    const failed1 = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_7',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: purging1.execution.generation,
      targetState: 'failed',
      actor: orgAdmin,
      errorCode: 'STEP_ERR',
      errorMessage: 'Step failed',
      lease: {
        workerId: 'worker_a',
        leaseToken: acq.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: '2026-12-16T04:00:06.000Z',
    });
    assert.equal(failed1.execution.state, 'failed');

    // 4. Unleased failed -> purging rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: failed1.execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          now: '2026-12-16T04:00:07.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_REQUIRED'
    );

    // Malformed lease rejected on transition
    const savedLease = db.store.get(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_7`)!;
    db.store.set(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_7`, { recordingId: 'rec_7', corrupt: true });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: failed1.execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          lease: {
            workerId: 'worker_a',
            leaseToken: acq.lease.leaseToken,
            fencingGeneration: 1,
          },
          now: '2026-12-16T04:00:07.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MALFORMED_PURGE_LEASE'
    );

    // Missing lease rejected on transition
    db.store.delete(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_7`);
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_7',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: failed1.execution.generation,
          targetState: 'purging',
          actor: orgAdmin,
          lease: {
            workerId: 'worker_a',
            leaseToken: acq.lease.leaseToken,
            fencingGeneration: 1,
          },
          now: '2026-12-16T04:00:07.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_NOT_FOUND'
    );

    // Restore valid lease -> failed -> purging -> purged succeed
    db.store.set(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_7`, savedLease);
    const purging2 = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_7',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: failed1.execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease: {
        workerId: 'worker_a',
        leaseToken: acq.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: '2026-12-16T04:00:07.000Z',
    });
    assert.equal(purging2.execution.state, 'purging');

    const purged = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_7',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: purging2.execution.generation,
      targetState: 'purged',
      actor: orgAdmin,
      lease: {
        workerId: 'worker_a',
        leaseToken: acq.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: '2026-12-16T04:00:08.000Z',
    });
    assert.equal(purged.execution.state, 'purged');
  });

  // 26: Administrative unblock (blocked_by_legal_hold -> frozen) requires absent or released lease
  await test('26. Administrative unblock fails closed on active or malformed lease and succeeds with released lease', async () => {
    const db = new MockFirestore();
    const t0 = '2026-12-16T05:00:00.000Z';
    const { lc, execution } = await setupFrozenExecution(db, 'rec_8', t0);

    const acq = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_8',
      actor: orgAdmin,
      workerId: 'worker_a',
      leaseDurationMs: 60_000,
      now: t0,
    });

    await placeLegalHoldTransactionally({
      db,
      recordingId: 'rec_8',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      reason: 'Hold for unblock test',
      now: '2026-12-16T05:00:05.000Z',
    });

    const blocked = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_8',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      manifest: SEALED_MANIFEST,
      lease: {
        workerId: 'worker_a',
        leaseToken: acq.lease.leaseToken,
        fencingGeneration: 1,
      },
      now: '2026-12-16T05:00:10.000Z',
    });
    assert.equal(blocked.execution.state, 'blocked_by_legal_hold');
    const releasedLease = db.store.get(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_8`)!;
    assert.equal(releasedLease.status, 'released');

    await releaseLegalHoldTransactionally({
      db,
      recordingId: 'rec_8',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Hold cleared',
      now: '2026-12-16T05:00:15.000Z',
    });

    // Inject an active lease while execution is blocked_by_legal_hold -> unblock must fail closed
    db.store.set(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_8`, {
      ...releasedLease,
      status: 'active',
      releasedAt: null,
      updatedAt: '2026-12-16T05:00:16.000Z',
    });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_8',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: blocked.execution.generation,
          targetState: 'frozen',
          actor: orgAdmin,
          now: '2026-12-16T05:00:20.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEASE_ALREADY_ACTIVE'
    );

    // Malformed lease -> unblock must fail closed
    db.store.set(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_8`, {
      recordingId: 'rec_8',
      corrupt: true,
    });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_8',
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: blocked.execution.generation,
          targetState: 'frozen',
          actor: orgAdmin,
          now: '2026-12-16T05:00:20.000Z',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MALFORMED_PURGE_LEASE'
    );

    // Restore released lease -> unblock succeeds
    db.store.set(`${RECORDING_PURGE_LEASES_COLLECTION}/rec_8`, releasedLease);
    const unblocked = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_8',
      executionId: execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: blocked.execution.generation,
      targetState: 'frozen',
      actor: orgAdmin,
      now: '2026-12-16T05:00:25.000Z',
    });
    assert.equal(unblocked.transitioned, true);
    assert.equal(unblocked.execution.state, 'frozen');
  });

  console.log(`\nAll ${passed} Batch 4B.3b.2b.3 Durable Purge Lease & Recovery Unit Tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 4B.3b.2b.3 unit tests failed:', err);
  process.exit(1);
});
