/**
 * Batch 4B.3b.2b Corrective Pass 1 — Durable Purge Execution Foundation Tests
 *
 * Covers:
 * 1. Authoritative immutable tenant & ownership identity (surviving recording deletion, no fallback to params/frozenBy).
 * 2. Initialization from existing guard states (frozen, purging, purged) with agreeing & disagreeing executions.
 * 3. Durable legal-hold authority independent of recording documents (before/after init, after deletion, release, missing/malformed, lifecycle mismatch).
 * 4. Sealed-manifest validation (negative tests for every missing/malformed field) and immutability.
 * 5. Guard/execution consistency (state, lifecycle, generation, missing execution with advanced guard).
 * 6. Runtime record validation (isValidPurgeExecutionRecord invariants).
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
  generatePurgeExecutionId,
  initializeDurablePurgeExecution,
  isSealedManifestReference,
  isValidPurgeExecutionRecord,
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
const personalOwner: RetentionActorContext = { uid: 'owner_personal', orgId: null, orgRole: null };
const otherPersonalUser: RetentionActorContext = { uid: 'other_personal', orgId: null, orgRole: null };

const VALID_SEALED_MANIFEST = {
  manifestId: 'man_valid_1',
  status: 'sealed' as const,
  sealedAt: '2026-12-15T00:00:00.000Z',
  sealedBy: 'admin_1',
};

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  };

  console.log('Running Batch 4B.3b.2b Corrective Pass 1 Tests...');

  // ============================================================================
  // 1. Authoritative immutable tenant & ownership identity
  // ============================================================================
  await test('1.1 Missing recording, valid authoritative organization identity succeeds without request params', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_id_1', {
      id: 'rec_id_1',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_id_1', actorId: 'admin_1' });
    db.store.delete('recordings/rec_id_1');

    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_id_1',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    assert.equal(init.created, true);
    assert.equal(init.execution.ownerUserId, 'member_1');
    assert.equal(init.execution.organizationId, 'org_1');
  });

  await test('1.2 Missing recording, caller supplies a different organization -> fails closed TENANT_MISMATCH', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_id_2', {
      id: 'rec_id_2',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_id_2', actorId: 'admin_1' });
    db.store.delete('recordings/rec_id_2');

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_id_2',
          actor: orgAdmin,
          authorizedMode: 'manual',
          organizationId: 'org_2',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'TENANT_MISMATCH'
    );
  });

  await test('1.3 Missing recording, caller supplies a different owner -> fails closed TENANT_MISMATCH', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_id_3', {
      id: 'rec_id_3',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_id_3', actorId: 'admin_1' });
    db.store.delete('recordings/rec_id_3');

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_id_3',
          actor: orgAdmin,
          authorizedMode: 'manual',
          ownerUserId: 'spoofed_owner',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'TENANT_MISMATCH'
    );
  });

  await test('1.4 Cross-tenant organization administrator -> fails closed TENANT_MISMATCH', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_id_4', {
      id: 'rec_id_4',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_id_4', actorId: 'admin_1' });
    db.store.delete('recordings/rec_id_4');

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_id_4',
          actor: otherOrgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'TENANT_MISMATCH'
    );
  });

  await test('1.5 Personal recording owner succeeds after recording deletion; other personal user fails', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_id_5', {
      id: 'rec_id_5',
      userId: 'owner_personal',
      organizationId: null,
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_id_5', actorId: 'owner_personal' });
    db.store.delete('recordings/rec_id_5');

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_id_5',
          actor: otherPersonalUser,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'UNAUTHORIZED'
    );

    const ok = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_id_5',
      actor: personalOwner,
      authorizedMode: 'manual',
    });
    assert.equal(ok.created, true);
    assert.equal(ok.execution.ownerUserId, 'owner_personal');
    assert.equal(ok.execution.organizationId, null);
  });

  await test('1.6 Missing authoritative identity on legacy guard fails closed (never infers from frozenBy)', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_legacy`, {
      recordingId: 'rec_legacy',
      lifecycleId: lc,
      status: 'frozen',
      frozenAt: '2026-12-14T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 1,
      updatedAt: '2026-12-14T00:00:00.000Z',
    });

    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_legacy',
          actor: orgAdmin,
          authorizedMode: 'manual',
          ownerUserId: 'admin_1',
          organizationId: 'org_1',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MISSING_AUTHORITATIVE_IDENTITY'
    );
  });

  // ============================================================================
  // 2. Initialization from existing guard states (frozen, purging, purged)
  // ============================================================================
  await test('2.1 Guard purging/purged without execution fails closed (never manufactures manifest/completedAt or resets)', async () => {
    const db = new MockFirestore();
    const lc1 = generateLifecycleId();
    const lc2 = generateLifecycleId();

    for (const [recId, lc, status] of [
      ['rec_adv_purging', lc1, 'purging'],
      ['rec_adv_purged', lc2, 'purged'],
    ] as const) {
      db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`, {
        recordingId: recId,
        lifecycleId: lc,
        ownerUserId: 'member_1',
        organizationId: 'org_1',
        status,
        frozenAt: '2026-12-14T00:00:00.000Z',
        frozenBy: 'admin_1',
        generation: 2,
        updatedAt: '2026-12-14T00:00:00.000Z',
      });
      db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/${recId}`, {
        recordingId: recId,
        lifecycleId: lc,
        ownerUserId: 'member_1',
        organizationId: 'org_1',
        held: false,
        releasedBy: 'system_freeze',
        releasedAt: '2026-12-14T00:00:00.000Z',
        releaseReason: 'No legal hold',
        generation: 1,
        updatedAt: '2026-12-14T00:00:00.000Z',
      });

      await assert.rejects(
        () =>
          initializeDurablePurgeExecution({
            db,
            recordingId: recId,
            actor: orgAdmin,
            authorizedMode: 'manual',
          }),
        (e: any) => e instanceof PurgeExecutionError && e.code === 'INCONSISTENT_GUARD_STATE'
      );
      assert.equal(db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/${recId}`)?.status, status);
      assert.equal(db.store.has(`${RECORDING_PURGE_EXECUTIONS_COLLECTION}/${recId}`), false);
    }
  });

  await test('2.2 Guard purging/purged with agreeing execution is idempotent; disagreeing execution fails closed', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const execId = generatePurgeExecutionId();

    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_agree`, {
      recordingId: 'rec_agree',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      held: false,
      releasedBy: 'system_freeze',
      releasedAt: '2026-12-14T00:00:00.000Z',
      releaseReason: 'No legal hold',
      generation: 1,
      updatedAt: '2026-12-14T00:00:00.000Z',
    });
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_agree`, {
      recordingId: 'rec_agree',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      status: 'purged',
      frozenAt: '2026-12-14T00:00:00.000Z',
      frozenBy: 'admin_1',
      generation: 3,
      updatedAt: '2026-12-15T00:00:00.000Z',
    });
    db.store.set(`${RECORDING_PURGE_EXECUTIONS_COLLECTION}/rec_agree`, {
      executionId: execId,
      recordingId: 'rec_agree',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      state: 'purged',
      generation: 3,
      initiatedBy: 'admin_1',
      authorizedMode: 'manual',
      legalHoldBlocked: false,
      manifest: VALID_SEALED_MANIFEST,
      purgingStartedAt: '2026-12-14T12:00:00.000Z',
      completedAt: '2026-12-15T00:00:00.000Z',
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    });

    const idem = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_agree',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    assert.equal(idem.idempotent, true);
    assert.equal(idem.execution.state, 'purged');

    // Now corrupt guard to 'frozen' while execution is 'purged' -> fails closed
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_agree`, {
      ...db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_agree`)!,
      status: 'frozen',
    });
    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_agree',
          actor: orgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'GUARD_EXECUTION_STATE_MISMATCH'
    );
  });

  // ============================================================================
  // 3. Durable legal-hold authority independent of recording documents
  // ============================================================================
  await test('3.1 Hold before initialization & after initialization block destructive progression', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_lh_1', {
      id: 'rec_lh_1',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });

    // Place hold BEFORE freeze/init
    const placed = await placeLegalHoldTransactionally({
      db,
      recordingId: 'rec_lh_1',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      reason: 'Pre-freeze litigation hold',
      now: '2026-12-15T01:00:00.000Z',
    });
    assert.equal(placed.legalHold.held, true);
    assert.equal(placed.auditEvent.action, 'LEGAL_HOLD_PLACED');
    assert.ok(db.store.has(`${LEGAL_HOLD_AUDIT_EVENTS_COLLECTION}/${placed.auditEvent.eventId}`));

    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_lh_1', actorId: 'admin_1' });
    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_lh_1',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    assert.equal(init.execution.state, 'blocked_by_legal_hold');
    assert.equal(init.execution.legalHoldBlocked, true);
  });

  await test('3.2 Hold and release AFTER recording document deletion survive & preserve audit trail', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_lh_del', {
      id: 'rec_lh_del',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
      legalHold: false,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_lh_del', actorId: 'admin_1' });
    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_lh_del',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    const acqDel = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_lh_del',
      actor: orgAdmin,
      workerId: 'test_worker_lh_del',
    });

    // Delete recording document
    db.store.delete('recordings/rec_lh_del');

    // Place hold AFTER recording deletion
    const placed = await placeLegalHoldTransactionally({
      db,
      recordingId: 'rec_lh_del',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      reason: 'Post-deletion hold',
      now: '2026-12-15T02:00:00.000Z',
    });
    assert.equal(placed.legalHold.held, true);

    // Transition to purging must block durably
    const blocked = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_lh_del',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 1,
      targetState: 'purging',
      actor: orgAdmin,
      lease: {
        workerId: 'test_worker_lh_del',
        leaseToken: acqDel.lease.leaseToken,
        fencingGeneration: acqDel.lease.fencingGeneration,
      },
      manifest: VALID_SEALED_MANIFEST,
    });
    assert.equal(blocked.blockedByLegalHold, true);
    assert.equal(blocked.execution.state, 'blocked_by_legal_hold');

    // Release hold AFTER recording deletion
    const released = await releaseLegalHoldTransactionally({
      db,
      recordingId: 'rec_lh_del',
      expectedLifecycleId: lc,
      actor: orgAdmin,
      releaseReason: 'Hold lifted after review',
      now: '2026-12-15T03:00:00.000Z',
    });
    assert.equal(released.legalHold.held, false);
    assert.equal(released.auditEvent.action, 'LEGAL_HOLD_RELEASED');
    assert.ok(db.store.has(`${LEGAL_HOLD_AUDIT_EVENTS_COLLECTION}/${released.auditEvent.eventId}`));

    // Now unblock blocked_by_legal_hold -> frozen
    const unblocked = await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_lh_del',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 2,
      targetState: 'frozen',
      actor: orgAdmin,
    });
    assert.equal(unblocked.execution.state, 'frozen');
  });

  await test('3.3 Missing or malformed legal-hold authority & lifecycle mismatch fail closed', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    const otherLc = generateLifecycleId();
    db.store.set('recordings/rec_lh_bad', {
      id: 'rec_lh_bad',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_lh_bad', actorId: 'admin_1' });

    // Missing legal-hold authority
    db.store.delete(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_lh_bad`);
    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_lh_bad',
          actor: orgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_AUTHORITY_MISSING'
    );

    // Malformed legal-hold authority
    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_lh_bad`, {
      recordingId: 'rec_lh_bad',
      lifecycleId: lc,
      held: 'yes',
    });
    await assert.rejects(
      () =>
        initializeDurablePurgeExecution({
          db,
          recordingId: 'rec_lh_bad',
          actor: orgAdmin,
          authorizedMode: 'manual',
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MALFORMED_LEGAL_HOLD_AUTHORITY'
    );

    // Lifecycle mismatch on legal-hold placement
    db.store.set(`${RECORDING_LEGAL_HOLDS_COLLECTION}/rec_lh_bad`, {
      recordingId: 'rec_lh_bad',
      lifecycleId: lc,
      ownerUserId: 'member_1',
      organizationId: 'org_1',
      held: true,
      reason: 'Hold',
      setBy: 'admin_1',
      setAt: '2026-12-15T00:00:00.000Z',
      generation: 1,
      updatedAt: '2026-12-15T00:00:00.000Z',
    });
    await assert.rejects(
      () =>
        placeLegalHoldTransactionally({
          db,
          recordingId: 'rec_lh_bad',
          expectedLifecycleId: otherLc,
          actor: orgAdmin,
          reason: 'Rebind attempt',
        }),
      (e: any) => e instanceof RetentionGovernanceError && e.code === 'LIFECYCLE_MISMATCH'
    );
  });

  // ============================================================================
  // 4. Sealed-manifest validation & immutability
  // ============================================================================
  await test('4.1 isSealedManifestReference rejects every missing or malformed field & protects immutability', async () => {
    assert.equal(isSealedManifestReference(null), false);
    assert.equal(isSealedManifestReference(undefined), false);
    assert.equal(isSealedManifestReference([]), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, manifestId: '' }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, status: 'draft' }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, status: 'none' }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, sealedAt: undefined }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, sealedAt: '2026-02-30T00:00:00.000Z' }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, sealedAt: 'not-a-date' }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, sealedBy: '' }), false);
    assert.equal(isSealedManifestReference({ ...VALID_SEALED_MANIFEST, sealedBy: null }), false);
    assert.equal(isSealedManifestReference(VALID_SEALED_MANIFEST), true);

    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_man', {
      id: 'rec_man',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_man', actorId: 'admin_1' });
    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_man',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    const acqMan = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_man',
      actor: orgAdmin,
      workerId: 'test_worker_man',
    });
    const leaseMan = {
      workerId: 'test_worker_man',
      leaseToken: acqMan.lease.leaseToken,
      fencingGeneration: acqMan.lease.fencingGeneration,
    };

    await transitionDurablePurgeExecution({
      db,
      recordingId: 'rec_man',
      executionId: init.execution.executionId,
      expectedLifecycleId: lc,
      expectedGeneration: 1,
      targetState: 'purging',
      actor: orgAdmin,
      lease: leaseMan,
      manifest: VALID_SEALED_MANIFEST,
    });

    // Attempting to replace sealed manifest on purging -> purged fails with MANIFEST_IMMUTABLE
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_man',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 2,
          targetState: 'purged',
          actor: orgAdmin,
          lease: leaseMan,
          manifest: { ...VALID_SEALED_MANIFEST, manifestId: 'man_replaced' },
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'MANIFEST_IMMUTABLE'
    );
  });

  // ============================================================================
  // 5. Guard / execution consistency
  // ============================================================================
  await test('5.1 Guard/execution state, lifecycle, and generation mismatches fail closed', async () => {
    const db = new MockFirestore();
    const lc = generateLifecycleId();
    db.store.set('recordings/rec_cons', {
      id: 'rec_cons',
      userId: 'member_1',
      organizationId: 'org_1',
      lifecycleId: lc,
    });
    await freezeRecordingLifecycleForDeletion({ db, recordingId: 'rec_cons', actorId: 'admin_1' });
    const init = await initializeDurablePurgeExecution({
      db,
      recordingId: 'rec_cons',
      actor: orgAdmin,
      authorizedMode: 'manual',
    });
    const acqCons = await acquirePurgeExecutionLease({
      db,
      recordingId: 'rec_cons',
      actor: orgAdmin,
      workerId: 'test_worker_cons',
    });
    const leaseCons = {
      workerId: 'test_worker_cons',
      leaseToken: acqCons.lease.leaseToken,
      fencingGeneration: acqCons.lease.fencingGeneration,
    };

    // Guard purging / execution frozen
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_cons`, {
      ...db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_cons`)!,
      status: 'purging',
    });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_cons',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 1,
          targetState: 'purging',
          actor: orgAdmin,
          lease: leaseCons,
          manifest: VALID_SEALED_MANIFEST,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'GUARD_EXECUTION_STATE_MISMATCH'
    );

    // Generation mismatch
    db.store.set(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_cons`, {
      ...db.store.get(`${RECORDING_PURGE_GUARDS_COLLECTION}/rec_cons`)!,
      status: 'frozen',
      generation: 99,
    });
    await assert.rejects(
      () =>
        transitionDurablePurgeExecution({
          db,
          recordingId: 'rec_cons',
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 1,
          targetState: 'purging',
          actor: orgAdmin,
          lease: leaseCons,
          manifest: VALID_SEALED_MANIFEST,
        }),
      (e: any) => e instanceof PurgeExecutionError && e.code === 'GUARD_EXECUTION_GENERATION_MISMATCH'
    );
  });

  // ============================================================================
  // 6. Runtime record validation (isValidPurgeExecutionRecord)
  // ============================================================================
  await test('6.1 isValidPurgeExecutionRecord enforces all runtime & state-dependent invariants', async () => {
    const base = {
      executionId: generatePurgeExecutionId(),
      recordingId: 'rec_val',
      lifecycleId: generateLifecycleId(),
      ownerUserId: 'user_1',
      organizationId: 'org_1',
      state: 'frozen' as const,
      generation: 1,
      initiatedBy: 'admin_1',
      authorizedMode: 'manual' as const,
      legalHoldBlocked: false,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };
    assert.equal(isValidPurgeExecutionRecord(base), true);
    assert.equal(isValidPurgeExecutionRecord({ ...base, organizationId: undefined }), false);
    assert.equal(isValidPurgeExecutionRecord({ ...base, organizationId: null }), true);
    assert.equal(isValidPurgeExecutionRecord({ ...base, updatedAt: '2026-12-14T00:00:00.000Z' }), false);
    assert.equal(isValidPurgeExecutionRecord({ ...base, state: 'purging', manifest: VALID_SEALED_MANIFEST }), false); // missing purgingStartedAt
    assert.equal(
      isValidPurgeExecutionRecord({
        ...base,
        state: 'purging',
        manifest: VALID_SEALED_MANIFEST,
        purgingStartedAt: '2026-12-15T00:01:00.000Z',
      }),
      true
    );
    assert.equal(isValidPurgeExecutionRecord({ ...base, state: 'purged', manifest: VALID_SEALED_MANIFEST }), false); // missing completedAt
    assert.equal(
      isValidPurgeExecutionRecord({
        ...base,
        state: 'purged',
        manifest: VALID_SEALED_MANIFEST,
        completedAt: '2026-12-15T00:02:00.000Z',
      }),
      true
    );
    assert.equal(isValidPurgeExecutionRecord({ ...base, state: 'failed' }), false); // missing error diagnostics
    assert.equal(
      isValidPurgeExecutionRecord({
        ...base,
        state: 'failed',
        lastErrorCode: 'ERR',
        lastErrorMessage: 'msg',
      }),
      true
    );
    assert.equal(isValidPurgeExecutionRecord({ ...base, state: 'blocked_by_legal_hold', legalHoldBlocked: false }), false);
  });

  console.log(`\nAll ${passed} Batch 4B.3b.2b Corrective Pass 1 tests passed!`);
}

runTests().catch((err) => {
  console.error('Batch 4B.3b.2b Corrective Pass 1 tests failed:', err);
  process.exit(1);
});
