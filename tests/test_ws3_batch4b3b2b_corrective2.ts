/**
 * Batch 4B.3b.2b — Corrective Pass 2: Legal-Hold Terminal-State & Commit-Lock Alignment Tests
 *
 * Verifies:
 * 1. placeLegalHoldTransactionally rejects when guard.status === 'purged' with RECORDING_ALREADY_PURGED.
 * 2. Zero writes occur on rejection (no hold doc, no recording mutation, no commit-lock doc, no audit event).
 * 3. placeLegalHoldTransactionally fails closed with UNRESOLVED_PURGE_COMMIT_STATE when guard.status === 'purging' without a committed purge lock.
 * 4. releaseLegalHoldTransactionally rejects when guard.status === 'purged' with RECORDING_ALREADY_PURGED and zero writes.
 * 5. Post-recording-deletion placement and release succeed when guard is frozen (non-purged).
 * 6. releaseLegalHoldTransactionally preserves committedExecutionId, committedExecutionGeneration, and committedAt on a valid committed lock while advancing generation and lockVersion.
 */

import assert from 'node:assert/strict';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from '../lib/recordingLifecycleService.ts';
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

  console.log('Running Batch 4B.3b.2b Corrective Pass 2 Tests...');

  await test('1. Placement against a purged guard rejects with RECORDING_ALREADY_PURGED and performs zero writes', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_purged_place', {
      id: 'rec_purged_place',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_purged_place`, {
      recordingId: 'rec_purged_place',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purged',
      frozenAt: '2026-12-14T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 3,
      updatedAt: '2026-12-15T00:00:00.000Z',
    });

    const beforeRec = structuredClone(db.store.get('recordings/rec_purged_place'));

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: 'rec_purged_place',
          expectedLifecycleId: lc,
          actor: orgAdmin,
          reason: 'Too late legal hold',
          now: '2026-12-15T01:00:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'RECORDING_ALREADY_PURGED'
    );

    // Verify zero writes: no hold doc, no recording mutation, no audit event
    assert.equal(db.store.has(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_purged_place`), false);
    assert.deepEqual(db.store.get('recordings/rec_purged_place'), beforeRec);
    assert.equal(countAuditEvents(db), 0);
  });

  await test('2. Legacy purging guard without commit lock fails closed with UNRESOLVED_PURGE_COMMIT_STATE and zero writes', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_purging_place';
    const initialRec = {
      id: recId,
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    };
    db.store.set(`recordings/${recId}`, initialRec);
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purging',
      frozenAt: '2026-12-14T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 2,
      updatedAt: '2026-12-15T00:00:00.000Z',
    });

    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          reason: 'Emergency hold during unresolved purging guard',
          now: '2026-12-15T01:00:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'UNRESOLVED_PURGE_COMMIT_STATE'
    );

    assert.equal(db.store.has(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`), false);
    assert.equal(db.store.has(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`), false);
    assert.deepEqual(db.store.get(`recordings/${recId}`), initialRec);
    assert.equal(countAuditEvents(db), 0);
  });

  await test('3. Release against a purged guard rejects with RECORDING_ALREADY_PURGED and performs zero writes', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const existingHold = {
      recordingId: 'rec_purged_rel',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      held: true,
      reason: 'Stale hold',
      setBy: 'admin_1',
      setAt: '2026-12-14T00:00:00.000Z',
      releasedBy: null,
      releasedAt: null,
      releaseReason: null,
      generation: 1,
      updatedAt: '2026-12-14T00:00:00.000Z',
    };
    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_purged_rel`, existingHold);
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_purged_rel`, {
      recordingId: 'rec_purged_rel',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purged',
      frozenAt: '2026-12-14T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 3,
      updatedAt: '2026-12-15T00:00:00.000Z',
    });

    await assert.rejects(
      () =>
        releaseLegalHoldTransactionally({
          db,
          recordingId: 'rec_purged_rel',
          expectedLifecycleId: lc,
          actor: orgAdmin,
          releaseReason: 'Attempt release on purged guard',
          now: '2026-12-15T02:00:00.000Z',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'RECORDING_ALREADY_PURGED'
    );

    // Zero writes: hold unchanged, no audit event written
    assert.deepEqual(db.store.get(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_purged_rel`), existingHold);
    assert.equal(countAuditEvents(db), 0);
  });

  await test('4. Post-recording-deletion placement and release succeed when guard is frozen (non-purged)', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_frozen_del', {
      id: 'rec_frozen_del',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_frozen_del', actorId: 'admin_1' });
    db.store.delete('recordings/rec_frozen_del');

    const placed = await placeLegalHoldTransactionally({
      db,
      recordingId: 'rec_frozen_del',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      reason: 'Post-deletion hold on frozen guard',
      now: '2026-12-15T03:00:00.000Z',
    });
    assert.equal(placed.legalHold.held, true);

    const released = await releaseLegalHoldTransactionally({
      db,
      recordingId: 'rec_frozen_del',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Post-deletion release on frozen guard',
      now: '2026-12-15T04:00:00.000Z',
    });
    assert.equal(released.legalHold.held, false);
    assert.equal(countAuditEvents(db), 2);
  });

  await test('5. Release against committed purge lock preserves committed fields and advances generation and lockVersion', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const recId = 'rec_committed_rel';
    const committedExecutionId = `purge_${generateLifecycleId()}`;
    const committedAt = '2026-12-15T00:30:00.000Z';

    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'frozen',
      frozenAt: '2026-12-14T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 1,
      updatedAt: '2026-12-14T00:00:00.000Z',
    });
    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      held: true,
      reason: 'Pre-existing hold',
      setBy: 'admin_1',
      setAt: '2026-12-14T00:00:00.000Z',
      releasedBy: null,
      releasedAt: null,
      releaseReason: null,
      generation: 1,
      updatedAt: '2026-12-14T00:00:00.000Z',
    });
    db.store.set(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`, {
      recordingId: recId,
      lifecycleId: lc,
      lastHoldGeneration: 1,
      committedExecutionId,
      committedExecutionGeneration: 2,
      committedAt,
      lockVersion: 1,
      updatedAt: committedAt,
    });

    const released = await releaseLegalHoldTransactionally({
      db,
      recordingId: recId,
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Hold cleared after commitment',
      now: '2026-12-15T05:00:00.000Z',
    });

    assert.equal(released.legalHold.held, false);
    assert.equal(released.legalHold.generation, 2);
    assert.equal(released.legalHold.releasedBy, orgAdmin.uid);
    assert.equal(released.legalHold.releasedAt, '2026-12-15T05:00:00.000Z');
    assert.equal(released.legalHold.releaseReason, 'Hold cleared after commitment');
    assert.equal(released.auditEvent.action, 'LEGAL_HOLD_RELEASED');
    assert.equal(released.auditEvent.reason, 'Hold cleared after commitment');
    assert.equal(countAuditEvents(db), 1);

    const updatedLock = db.store.get(`${RECORDING_PURGE_COMMIT_LOCKS_COLLECTION}/${recId}`);
    assert.equal(updatedLock?.committedExecutionId, committedExecutionId);
    assert.equal(updatedLock?.committedExecutionGeneration, 2);
    assert.equal(updatedLock?.committedAt, committedAt);
    assert.equal(updatedLock?.lastHoldGeneration, 2);
    assert.equal(updatedLock?.lockVersion, 2);
  });

  console.log(`\nAll ${passed} Batch 4B.3b.2b Corrective Pass 2 tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 4B.3b.2b Corrective Pass 2 tests failed:', err);
  process.exit(1);
});
