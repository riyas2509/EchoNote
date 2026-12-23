/**
 * Batch 4B.3b.2b (Sub-batch 2b.1) — Durable Purge Execution Foundation Unit & Transactional Mock Tests
 */

import assert from 'node:assert/strict';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from '../lib/recordingLifecycleService.ts';
import {
  acquirePurgeExecutionLease,
  initializeDurablePurgeExecution,
  PurgeExecutionError,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import type { RetentionActorContext } from '../lib/retentionPolicyService.ts';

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
const otherOrgAdmin: RetentionActorContext = { uid: 'admin_2', orgId: 'org_2', orgRole: 'org_admin' };
const orgMember: RetentionActorContext = { uid: 'member_1', orgId: 'org_1', orgRole: 'member' };

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running Batch 4B.3b.2b (Sub-batch 2b.1) Durable Purge Execution Foundation Tests...');

  await test('1. Duplicate execution initialization is idempotent and preserves server-generated executionId', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_1', {
      id: 'rec_1',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_1', expectedLifecycleId: lc, actorId: 'admin_1' });

    const first = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_1',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    assert.equal(first.created, true);
    assert.equal(first.idempotent, false);
    assert.equal(first.execution.state, 'frozen');
    assert.equal(first.execution.lifecycleId, lc);
    assert.equal(first.execution.generation, 1);

    const second = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_1',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    assert.equal(second.created, false);
    assert.equal(second.idempotent, true);
    assert.equal(second.execution.executionId, first.execution.executionId);
  });

  await test('2. Conflicting lifecycle IDs, missing guard, and unauthorized actors fail closed', async () => {
    const db = new MockFirestore();
    const lcA = generateLifecycleId();
    const lcB = generateLifecycleId();

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_no_guard',
          actor: orgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'PURGE_GUARD_NOT_FOUND'
    );

    db.store.set('recordings/rec_2', {
      id: 'rec_2',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lcA,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_2', actorId: 'admin_1' });

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_2',
          expectedLifecycleId: lcB,
          actor: orgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LIFECYCLE_MISMATCH'
    );

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_2',
          expectedLifecycleId: lcA,
          actor: otherOrgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'TENANT_MISMATCH'
    );

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_2',
          expectedLifecycleId: lcA,
          actor: orgMember,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'UNAUTHORIZED'
    );
  });

  await test('3. Freeze-to-purging requires sealed manifest, syncs guard, rejects stale generation, and enforces terminal purged state', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_3', {
      id: 'rec_3',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_3', actorId: 'admin_1' });

    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_3',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    const acq3 = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_3',
      actor: orgAdmin,
      workerId: 'test_worker_3',
    });
    const lease3 = {
      workerId: 'test_worker_3',
      leaseToken: acq3.lease.leaseToken,
      fencingGeneration: acq3.lease.fencingGeneration,
    };

    // Unsealed manifest cannot transition to purging
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_3',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 1,
          targetState: 'purging',
          actor: orgAdmin,
          lease: lease3,
          manifest: { manifestId: 'man_1', status: 'draft' },
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MANIFEST_NOT_SEALED'
    );

    // Invalid direct skip frozen -> purged rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_3',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 1,
          targetState: 'purged',
          actor: orgAdmin,
          lease: lease3,
          manifest: { manifestId: 'man_1', status: 'sealed', sealedAt: '2026-12-15T00:00:00.000Z', sealedBy: 'admin_1' },
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'INVALID_STATE_TRANSITION'
    );

    // Valid transition frozen -> purging with sealed manifest
    const purgingRes = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_3',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 1,
      targetState: 'purging',
      actor: orgAdmin,
      lease: lease3,
      manifest: { manifestId: 'man_1', status: 'sealed', sealedAt: '2026-12-15T00:00:00.000Z', sealedBy: 'admin_1' },
    });
    assert.equal(purgingRes.transitioned, true);
    assert.equal(purgingRes.execution.state, 'purging');
    assert.equal(purgingRes.execution.generation, 2);
    assert.equal(db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_3`)?.status, 'purging');

    // Stale generation (1) rejected
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_3',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 1,
          targetState: 'purged',
          actor: orgAdmin,
          lease: lease3,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'STALE_EXECUTION_GENERATION'
    );

    // Valid transition purging -> purged
    const purgedRes = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_3',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 2,
      targetState: 'purged',
      actor: orgAdmin,
      lease: lease3,
    });
    assert.equal(purgedRes.execution.state, 'purged');
    assert.equal(purgedRes.execution.generation, 3);
    assert.equal(db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_3`)?.status, 'purged');

    // Terminal purged state rejects further transitions
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_3',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 3,
          targetState: 'failed',
          actor: orgAdmin,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'TERMINAL_EXECUTION_STATE'
    );
  });

  await test('4. Legal hold before transition & introduced after initialization block execution durably', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_lh', {
      id: 'rec_lh',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_lh', actorId: 'admin_1' });

    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_lh',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    assert.equal(init.execution.state, 'frozen');
    const acqLh = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_lh',
      actor: orgAdmin,
      workerId: 'test_worker_lh',
    });

    // Legal hold introduced after initialization
    const rec = db.store.get('recordings/rec_lh')!;
    db.store.set('recordings/rec_lh', { ...rec, legalHold: true, legalHoldReason: 'Litigation hold' });

    // Transition to purging detects legal hold and durably transitions to blocked_by_legal_hold
    const blockedRes = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_lh',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 1,
      targetState: 'purging',
      actor: orgAdmin,
      lease: {
        workerId: 'test_worker_lh',
        leaseToken: acqLh.lease.leaseToken,
        fencingGeneration: acqLh.lease.fencingGeneration,
      },
      manifest: { manifestId: 'man_lh', status: 'sealed', sealedAt: '2026-12-15T00:00:00.000Z', sealedBy: 'admin_1' },
    });
    assert.equal(blockedRes.transitioned, false);
    assert.equal(blockedRes.blockedByLegalHold, true);
    assert.equal(blockedRes.execution.state, 'blocked_by_legal_hold');
    assert.equal(blockedRes.execution.legalHoldBlocked, true);
    assert.equal(db.store.get(`${RECORDING_PURGE_EXECUTIONS_COLLECTION}/rec_lh`)?.state, 'blocked_by_legal_hold');

    // Subsequent execution attempt is rejected with LEGAL_HOLD_ACTIVE
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_lh',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 2,
          targetState: 'purging',
          actor: orgAdmin,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_ACTIVE'
    );

    // Cannot unblock back to frozen while legalHold is still true
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_lh',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 2,
          targetState: 'frozen',
          actor: orgAdmin,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_ACTIVE'
    );

    // After legal hold is explicitly released, blocked_by_legal_hold -> frozen succeeds
    db.store.set('recordings/rec_lh', { ...rec, legalHold: false, legalHoldReason: null });
    const unblocked = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_lh',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 2,
      targetState: 'frozen',
      actor: orgAdmin,
    });
    assert.equal(unblocked.transitioned, true);
    assert.equal(unblocked.execution.state, 'frozen');
  });

  await test('5. Failed execution preserves lifecycleId & executionId, supports safe resumption, and survives missing recording doc', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_fail', {
      id: 'rec_fail',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_fail', actorId: 'admin_1' });

    // Simulate recording document already removed while guard survives
    db.store.delete('recordings/rec_fail');

    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_fail',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      authorizedMode: 'manual',
      ownerUserId: 'member_1',
      organizationId: 'org_1',
    });
    assert.equal(init.execution.state, 'frozen');
    const acqFail = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_fail',
      actor: orgAdmin,
      workerId: 'test_worker_fail',
    });
    const leaseFail = {
      workerId: 'test_worker_fail',
      leaseToken: acqFail.lease.leaseToken,
      fencingGeneration: acqFail.lease.fencingGeneration,
    };

    const purging = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_fail',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 1,
      targetState: 'purging',
      actor: orgAdmin,
      lease: leaseFail,
      manifest: { manifestId: 'man_f', status: 'sealed', sealedAt: '2026-12-15T00:00:00.000Z', sealedBy: 'admin_1' },
    });

    const failed = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_fail',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: purging.execution.generation,
      targetState: 'failed',
      actor: orgAdmin,
      lease: leaseFail,
      errorCode: 'STORAGE_TIMEOUT',
      errorMessage: 'Transient error',
    });
    assert.equal(failed.execution.state, 'failed');
    assert.equal(db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_fail`)?.status, 'frozen');

    // Resume failed -> purging preserves executionId and lifecycleId
    const resumed = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_fail',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: failed.execution.generation,
      targetState: 'purging',
      actor: orgAdmin,
      lease: leaseFail,
    });
    assert.equal(resumed.execution.state, 'purging');
    assert.equal(resumed.execution.executionId, init.execution.executionId);
    assert.equal(resumed.execution.lifecycleId, lc);
  });

  console.log(`\nAll ${passed} Batch 4B.3b.2b (Sub-batch 2b.1) unit tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 4B.3b.2b (2b.1) unit tests failed:', err);
  process.exit(1);
});
