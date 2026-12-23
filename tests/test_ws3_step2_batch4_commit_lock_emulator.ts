/**
 * EchoNote — Workstream 3, Step 2, Batch 4: Real Firestore Emulator Verification
 *
 * Verifies legal-hold vs purge-commit serialization, transaction retries, and persisted-state
 * integrity against the actual local Firebase Firestore Emulator (127.0.0.1:8088, demo-echonote-test).
 *
 * Exercises production transaction functions directly:
 * - placeLegalHoldTransactionally
 * - releaseLegalHoldTransactionally
 * - transitionDurablePurgeExecution
 * - freezeRecordingLifecycleForDeletion / initializeDurablePurgeExecution / acquirePurgeExecutionLease
 *
 * Strictly isolated to local Firestore Emulator; zero production/staging/GCS/destructive operations.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  startLocalEmulator,
} from './test_firestore_rules_emulator.ts';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
  isValidLegalHoldRecord,
  isValidPurgeCommitLockRecord,
  isValidPurgeGuardRecord,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from '../lib/recordingLifecycleService.ts';
import {
  acquirePurgeExecutionLease,
  generatePurgeExecutionId,
  initializeDurablePurgeExecution,
  isValidPurgeExecutionRecord,
  PurgeExecutionError,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  RECORDING_PURGE_LEASES_COLLECTION,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  LEGAL_HOLD_AUDIT_EVENTS_COLLECTION,
  placeLegalHoldTransactionally,
  releaseLegalHoldTransactionally,
  RetentionGovernanceError,
  type RetentionActorContext,
} from '../lib/retentionPolicyService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const ORG_ID = 'emu_ws3_b4_org';
const OWNER_ID = 'emu_ws3_b4_owner';
const orgAdmin: RetentionActorContext = {
  uid: 'emu_ws3_b4_admin',
  orgId: ORG_ID,
  orgRole: 'org_admin',
};

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms waiting for: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface PersistedSnapshot {
  recording: Record<string, any> | null;
  guard: Record<string, any> | null;
  hold: Record<string, any> | null;
  commitLock: Record<string, any> | null;
  execution: Record<string, any> | null;
  lease: Record<string, any> | null;
  auditEvents: Array<Record<string, any>>;
}

async function readPersistedState(db: any, recordingId: string): Promise<PersistedSnapshot> {
  const [recSnap, guardSnap, holdSnap, lockSnap, execSnap, leaseSnap, auditQuerySnap] = await Promise.all([
    db.collection('recordings').doc(recordingId).get(),
    db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId).get(),
    db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recordingId).get(),
    db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recordingId).get(),
    db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recordingId).get(),
    db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recordingId).get(),
    db.collection(LEGAL_HOLD_AUDIT_EVENTS_COLLECTION).where('recordingId', '==', recordingId).get(),
  ]);

  return {
    recording: recSnap.exists ? recSnap.data() : null,
    guard: guardSnap.exists ? guardSnap.data() : null,
    hold: holdSnap.exists ? holdSnap.data() : null,
    commitLock: lockSnap.exists ? lockSnap.data() : null,
    execution: execSnap.exists ? execSnap.data() : null,
    lease: leaseSnap.exists ? leaseSnap.data() : null,
    auditEvents: auditQuerySnap.docs.map((d: any) => d.data()),
  };
}

export async function cleanupRecordingDocs(
  db: any,
  recordingIds: Iterable<string>
): Promise<{ cleanedRecordings: number; deletedDocs: number; failures: string[] }> {
  const ids = Array.from(recordingIds);
  const failures: string[] = [];
  let deletedDocs = 0;

  for (const recordingId of ids) {
    const targets: Array<{ label: string; promise: Promise<any> }> = [];

    try {
      const auditSnap = await db
        .collection(LEGAL_HOLD_AUDIT_EVENTS_COLLECTION)
        .where('recordingId', '==', recordingId)
        .get();
      for (const doc of auditSnap.docs) {
        targets.push({
          label: `${LEGAL_HOLD_AUDIT_EVENTS_COLLECTION}/${doc.id}`,
          promise: doc.ref.delete(),
        });
      }
    } catch (err: any) {
      failures.push(
        `${LEGAL_HOLD_AUDIT_EVENTS_COLLECTION} query for ${recordingId}: ${err?.message || String(err)}`
      );
    }

    for (const coll of [
      'recordings',
      RECORDING_PURGE_GUARDS_COLLECTION,
      RECORDING_LEGAL_HOLDS_COLLECTION,
      RECORDING_PURGE_COMMIT_LOCKS_COLLECTION,
      RECORDING_PURGE_EXECUTIONS_COLLECTION,
      RECORDING_PURGE_LEASES_COLLECTION,
    ]) {
      targets.push({
        label: `${coll}/${recordingId}`,
        promise: db.collection(coll).doc(recordingId).delete(),
      });
    }

    const results = await Promise.allSettled(targets.map((t) => t.promise));
    results.forEach((res, idx) => {
      if (res.status === 'fulfilled') {
        deletedDocs++;
      } else {
        const reason = res.reason as any;
        failures.push(`${targets[idx].label}: ${reason?.message || String(reason)}`);
      }
    });
  }

  if (failures.length > 0) {
    throw new Error(
      `Cleanup failed for ${failures.length} operation(s) across ${ids.length} recording(s):\n  - ${failures.join('\n  - ')}`
    );
  }

  return { cleanedRecordings: ids.length, deletedDocs, failures };
}

async function seedFrozenExecutionWithLease(params: {
  db: any;
  recordingId: string;
  workerId: string;
}) {
  const { db, recordingId, workerId } = params;
  const lifecycleId = generateLifecycleId();

  await db.collection('recordings').doc(recordingId).set({
    id: recordingId,
    userId: OWNER_ID,
    organizationId: ORG_ID,
    lifecycleId,
    legalHold: false,
    status: 'completed',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
  });

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actorId: orgAdmin.uid,
  });

  const init = await initializeDurablePurgeExecution({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actor: orgAdmin,
    authorizedMode: 'manual',
  });

  const acq = await acquirePurgeExecutionLease({
    db,
    recordingId,
    actor: orgAdmin,
    workerId,
  });

  return {
    lifecycleId,
    executionId: init.execution.executionId,
    lease: {
      workerId,
      leaseToken: acq.lease.leaseToken,
      fencingGeneration: acq.lease.fencingGeneration,
    },
  };
}

function makeTestManifest(manifestId: string) {
  return {
    manifestId,
    status: 'sealed' as const,
    sealedAt: '2026-12-16T00:00:00.000Z',
    sealedBy: orgAdmin.uid,
  };
}

function assertCommonIdentityConsistency(snap: PersistedSnapshot, recordingId: string, lifecycleId: string) {
  if (snap.recording) {
    assert.equal(snap.recording.id, recordingId);
    assert.equal(snap.recording.lifecycleId, lifecycleId);
    assert.equal(snap.recording.userId, OWNER_ID);
    assert.equal(snap.recording.organizationId, ORG_ID);
  }
  if (snap.guard) {
    assert.ok(isValidPurgeGuardRecord(snap.guard, recordingId));
    assert.equal(snap.guard.lifecycleId, lifecycleId);
    assert.equal(snap.guard.ownerUserId, OWNER_ID);
    assert.equal(snap.guard.organizationId, ORG_ID);
  }
  if (snap.hold) {
    assert.ok(isValidLegalHoldRecord(snap.hold, recordingId));
    assert.equal(snap.hold.lifecycleId, lifecycleId);
    assert.equal(snap.hold.ownerUserId, OWNER_ID);
    assert.equal(snap.hold.organizationId, ORG_ID);
  }
  if (snap.commitLock) {
    assert.ok(isValidPurgeCommitLockRecord(snap.commitLock, recordingId));
    assert.equal(snap.commitLock.lifecycleId, lifecycleId);
    if (snap.hold) {
      assert.equal(snap.commitLock.lastHoldGeneration, snap.hold.generation);
    }
  }
  if (snap.execution) {
    assert.ok(isValidPurgeExecutionRecord(snap.execution, recordingId));
    assert.equal(snap.execution.lifecycleId, lifecycleId);
    assert.equal(snap.execution.ownerUserId, OWNER_ID);
    assert.equal(snap.execution.organizationId, ORG_ID);
  }
}

async function runBatch4EmulatorSuite() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Missing cached Firestore Emulator JAR at ${DEFAULT_JAR_PATH}`);
  }

  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;

  const emu = await startLocalEmulator();
  const createdRecordingIds = new Set<string>();
  const trackRec = (id: string) => {
    createdRecordingIds.add(id);
    return id;
  };

  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS [Batch4-Emulator]: ${name}`);
  };

  let db: any;
  let cleanupError: unknown = null;
  try {
    const appName = 'ws3-step2-batch4-emu';
    const existingApp = admin.apps.find((a: any) => a?.name === appName);
    const emuApp = existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, appName);

    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, `${EMULATOR_HOST}:${EMULATOR_PORT}`);
    assert.equal(emuApp.options.projectId, DEMO_PROJECT_ID);

    db = admin.firestore(emuApp);
    console.log(
      `Connected to local Firestore Emulator (${EMULATOR_HOST}:${EMULATOR_PORT}, projectId=${DEMO_PROJECT_ID}).`
    );

    // Scenario A — Legal hold wins before purge commitment
    await test('Scenario A: Legal hold commits first; concurrent purge transition retries and blocks durably', async () => {
      const recId = trackRec(`b4_scen_a_${Date.now()}`);
      const { lifecycleId, executionId, lease } = await seedFrozenExecutionWithLease({
        db,
        recordingId: recId,
        workerId: 'worker_scen_a',
      });

      let holdHookCalls = 0;
      const holdPromise = placeLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: orgAdmin,
        reason: 'Scenario A concurrent hold',
        onAfterReadsBeforeCommit: async () => {
          holdHookCalls++;
        },
      });

      let purgeHookCalls = 0;
      const purgePromise = transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId,
        expectedLifecycleId: lifecycleId,
        expectedGeneration: 1,
        targetState: 'purging',
        actor: orgAdmin,
        lease,
        manifest: makeTestManifest('man_scen_a'),
        onAfterReadsBeforeTransitionCommit: async () => {
          purgeHookCalls++;
        },
      });

      const [holdRes, purgeRes] = await Promise.allSettled([holdPromise, purgePromise]);
      const snap = await readPersistedState(db, recId);
      assertCommonIdentityConsistency(snap, recId, lifecycleId);

      if (holdRes.status === 'fulfilled') {
        // Legal hold committed first -> purge must observe hold and block durably
        assert.equal(
          purgeRes.status,
          'fulfilled',
          `Purge should settle as blocked_by_legal_hold: ${purgeRes.status === 'rejected' ? (purgeRes.reason?.stack || purgeRes.reason) : ''}`
        );
        assert.equal(purgeRes.value.transitioned, false);
        assert.equal(purgeRes.value.blockedByLegalHold, true);
        assert.equal(purgeRes.value.execution.state, 'blocked_by_legal_hold');

        assert.ok(snap.hold);
        assert.equal(snap.hold.held, true);
        assert.equal(snap.hold.generation, 2);

        assert.ok(snap.commitLock);
        assert.equal(snap.commitLock.lastHoldGeneration, 2);
        assert.equal(snap.commitLock.committedExecutionId, null);
        assert.equal(snap.commitLock.committedExecutionGeneration, null);
        assert.equal(snap.commitLock.committedAt, null);
        assert.equal(snap.commitLock.lockVersion, 1);

        assert.ok(snap.execution);
        assert.equal(snap.execution.state, 'blocked_by_legal_hold');
        assert.equal(snap.execution.legalHoldBlocked, true);
        assert.ok(snap.guard);
        assert.equal(snap.guard.status, 'frozen');
        assert.ok(snap.lease);
        assert.equal(snap.lease.status, 'released');
        assert.equal(snap.auditEvents.length, 1);
        assert.equal(snap.auditEvents[0].action, 'LEGAL_HOLD_PLACED');

        console.log(
          `    [Obs A] FirstCommit=LegalHold, holdAttempts=${holdHookCalls}, purgeHookCalls=${purgeHookCalls}, execState=${snap.execution.state}`
        );
      } else {
        // Valid Firestore serialization: purge committed first -> hold must reject PURGE_ALREADY_COMMITTED
        assert.equal(
          purgeRes.status,
          'fulfilled',
          `If hold rejected, purge must have committed: ${purgeRes.status === 'rejected' ? (purgeRes.reason?.stack || purgeRes.reason) : ''}`
        );
        assert.ok(
          holdRes.reason instanceof RetentionGovernanceError &&
            holdRes.reason.code === 'PURGE_ALREADY_COMMITTED',
          `Expected PURGE_ALREADY_COMMITTED, got: ${holdRes.reason}`
        );
        assert.equal(snap.execution?.state, 'purging');
        assert.equal(snap.guard?.status, 'purging');
        assert.equal(snap.commitLock?.committedExecutionId, executionId);
        assert.equal(snap.commitLock?.lastHoldGeneration, 1);
        assert.equal(snap.hold?.held, false);
        assert.equal(snap.hold?.generation, 1);
        assert.equal(snap.auditEvents.length, 0);

        console.log(
          `    [Obs A] FirstCommit=PurgeCommitment (valid serialization), holdAttempts=${holdHookCalls}, purgeHookCalls=${purgeHookCalls}, holdError=${holdRes.reason.code}`
        );
      }
    });

    // Scenario B — Purge commitment wins before legal hold
    await test('Scenario B: Purge commitment commits first; concurrent legal hold retries and rejects PURGE_ALREADY_COMMITTED', async () => {
      const recId = trackRec(`b4_scen_b_${Date.now()}`);
      const { lifecycleId, executionId, lease } = await seedFrozenExecutionWithLease({
        db,
        recordingId: recId,
        workerId: 'worker_scen_b',
      });

      let purgeHookCalls = 0;
      const purgePromise = transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId,
        expectedLifecycleId: lifecycleId,
        expectedGeneration: 1,
        targetState: 'purging',
        actor: orgAdmin,
        lease,
        manifest: makeTestManifest('man_scen_b'),
        onAfterReadsBeforeTransitionCommit: async () => {
          purgeHookCalls++;
        },
      });

      let holdAttempts = 0;
      const holdPromise = placeLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: orgAdmin,
        reason: 'Scenario B concurrent hold',
        onAfterReadsBeforeCommit: async () => {
          holdAttempts++;
        },
      });

      const [purgeRes, holdRes] = await Promise.allSettled([purgePromise, holdPromise]);
      const snap = await readPersistedState(db, recId);
      assertCommonIdentityConsistency(snap, recId, lifecycleId);

      assert.equal(
        purgeRes.status,
        'fulfilled',
        `Purge should settle cleanly: ${purgeRes.status === 'rejected' ? (purgeRes.reason?.stack || purgeRes.reason) : ''}`
      );

      if (holdRes.status === 'rejected') {
        // Purge commitment won first -> hold rejected PURGE_ALREADY_COMMITTED
        assert.ok(
          holdRes.reason instanceof RetentionGovernanceError &&
            holdRes.reason.code === 'PURGE_ALREADY_COMMITTED',
          `Expected PURGE_ALREADY_COMMITTED, got: ${holdRes.reason}`
        );

        assert.ok(snap.execution);
        assert.equal(snap.execution.state, 'purging');
        assert.ok(snap.guard);
        assert.equal(snap.guard.status, 'purging');

        assert.ok(snap.commitLock);
        assert.equal(snap.commitLock.committedExecutionId, executionId);
        assert.equal(snap.commitLock.committedExecutionGeneration, 2);
        assert.ok(snap.commitLock.committedAt);
        assert.equal(snap.commitLock.lastHoldGeneration, 1);
        assert.equal(snap.commitLock.lockVersion, 1);

        assert.equal(snap.hold?.held, false);
        assert.equal(snap.hold?.generation, 1);
        assert.equal(snap.auditEvents.length, 0);
        assert.equal(snap.recording?.legalHold, false);

        console.log(
          `    [Obs B] FirstCommit=PurgeCommitment, purgeHookCalls=${purgeHookCalls}, holdAttempts=${holdAttempts}, holdError=${holdRes.reason.code}`
        );
      } else {
        // Valid Firestore serialization: hold committed first -> purge blocked durably
        assert.equal(purgeRes.value.transitioned, false);
        assert.equal(purgeRes.value.blockedByLegalHold, true);
        assert.equal(snap.execution?.state, 'blocked_by_legal_hold');
        assert.equal(snap.guard?.status, 'frozen');
        assert.equal(snap.commitLock?.committedExecutionId, null);
        assert.equal(snap.hold?.held, true);
        assert.equal(snap.auditEvents.length, 1);

        console.log(
          `    [Obs B] FirstCommit=LegalHold (valid serialization), purgeHookCalls=${purgeHookCalls}, holdAttempts=${holdAttempts}, execState=${snap.execution?.state}`
        );
      }
    });

    // Scenario C — Hold placement after commitment, before completion
    await test('Scenario C: Hold placement after purge commitment rejects PURGE_ALREADY_COMMITTED with zero mutations', async () => {
      const recId = trackRec(`b4_scen_c_${Date.now()}`);
      const { lifecycleId, executionId, lease } = await seedFrozenExecutionWithLease({
        db,
        recordingId: recId,
        workerId: 'worker_scen_c',
      });

      // Place and release a prior hold first so we can also verify generation does not increment
      await placeLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: orgAdmin,
        reason: 'Prior hold before commitment',
      });
      await releaseLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: orgAdmin,
        releaseReason: 'Cleared before commitment',
      });

      await transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId,
        expectedLifecycleId: lifecycleId,
        expectedGeneration: 1,
        targetState: 'purging',
        actor: orgAdmin,
        lease,
        manifest: makeTestManifest('man_scen_c'),
      });

      const beforeSnap = await readPersistedState(db, recId);
      assert.equal(beforeSnap.hold?.generation, 3);
      assert.equal(beforeSnap.commitLock?.lockVersion, 3);
      assert.equal(beforeSnap.commitLock?.committedExecutionId, executionId);
      assert.equal(beforeSnap.auditEvents.length, 2);

      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recId,
            expectedLifecycleId: lifecycleId,
            actor: orgAdmin,
            reason: 'Late hold after commitment',
          }),
        (err: any) => err instanceof RetentionGovernanceError && err.code === 'PURGE_ALREADY_COMMITTED'
      );

      const afterSnap = await readPersistedState(db, recId);
      assertCommonIdentityConsistency(afterSnap, recId, lifecycleId);
      assert.deepEqual(afterSnap.hold, beforeSnap.hold);
      assert.deepEqual(afterSnap.commitLock, beforeSnap.commitLock);
      assert.deepEqual(afterSnap.guard, beforeSnap.guard);
      assert.deepEqual(afterSnap.execution, beforeSnap.execution);
      assert.equal(afterSnap.auditEvents.length, 2);
    });

    // Scenario D — Active hold blocks subsequent purge completion
    await test('Scenario D: Active hold blocks subsequent transition to purged and keeps guard/execution consistent', async () => {
      const recId = trackRec(`b4_scen_d_${Date.now()}`);
      const { lifecycleId, executionId, lease } = await seedFrozenExecutionWithLease({
        db,
        recordingId: recId,
        workerId: 'worker_scen_d',
      });

      await placeLegalHoldTransactionally({
        db,
        recordingId: recId,
        expectedLifecycleId: lifecycleId,
        actor: orgAdmin,
        reason: 'Scenario D active hold',
      });

      const attempt1 = await transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId,
        expectedLifecycleId: lifecycleId,
        expectedGeneration: 1,
        targetState: 'purged',
        actor: orgAdmin,
        lease,
        manifest: makeTestManifest('man_scen_d'),
      });

      assert.equal(attempt1.transitioned, false);
      assert.equal(attempt1.blockedByLegalHold, true);
      assert.equal(attempt1.execution.state, 'blocked_by_legal_hold');

      // Second attempt while blocked_by_legal_hold rejects with LEGAL_HOLD_ACTIVE
      await assert.rejects(
        () =>
          transitionDurablePurgeExecution({
            db,
            recordingId: recId,
            executionId,
            expectedLifecycleId: lifecycleId,
            expectedGeneration: 2,
            targetState: 'purged',
            actor: orgAdmin,
          }),
        (err: any) => err instanceof PurgeExecutionError && err.code === 'LEGAL_HOLD_ACTIVE'
      );

      const snap = await readPersistedState(db, recId);
      assertCommonIdentityConsistency(snap, recId, lifecycleId);
      assert.equal(snap.execution?.state, 'blocked_by_legal_hold');
      assert.equal(snap.execution?.completedAt ?? null, null);
      assert.equal(snap.guard?.status, 'frozen');
      assert.equal(snap.commitLock?.committedExecutionId, null);
      assert.equal(snap.lease?.status, 'released');
    });

    // Scenario E — Legal-hold release and generation consistency
    await test('Scenario E: Release advances generation/lockVersion monotonically and preserves historical/committed fields', async () => {
      // E1: Uncommitted lock
      const recId1 = trackRec(`b4_scen_e1_${Date.now()}`);
      const lc1 = generateLifecycleId();
      await db.collection('recordings').doc(recId1).set({
        id: recId1,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        lifecycleId: lc1,
        legalHold: false,
        status: 'completed',
      });
      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: recId1,
        expectedLifecycleId: lc1,
        actorId: orgAdmin.uid,
      });
      await db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId1).set({
        recordingId: recId1,
        lifecycleId: lc1,
        lastHoldGeneration: 0,
        committedExecutionId: null,
        committedExecutionGeneration: null,
        committedAt: null,
        lockVersion: 1,
        updatedAt: '2026-12-16T00:00:00.000Z',
      });

      const placed = await placeLegalHoldTransactionally({
        db,
        recordingId: recId1,
        expectedLifecycleId: lc1,
        actor: orgAdmin,
        reason: 'E1 litigation hold',
      });
      assert.equal(placed.legalHold.generation, 2);

      const released = await releaseLegalHoldTransactionally({
        db,
        recordingId: recId1,
        expectedLifecycleId: lc1,
        actor: orgAdmin,
        releaseReason: 'E1 litigation resolved',
      });
      assert.equal(released.legalHold.generation, 3);

      const snap1 = await readPersistedState(db, recId1);
      assertCommonIdentityConsistency(snap1, recId1, lc1);
      assert.equal(snap1.hold?.held, false);
      assert.equal(snap1.hold?.generation, 3);
      assert.equal(snap1.hold?.reason, 'E1 litigation hold');
      assert.equal(snap1.hold?.setBy, orgAdmin.uid);
      assert.ok(snap1.hold?.setAt);
      assert.equal(snap1.hold?.releasedBy, orgAdmin.uid);
      assert.equal(snap1.hold?.releaseReason, 'E1 litigation resolved');
      assert.ok(snap1.hold?.releasedAt);
      assert.equal(snap1.commitLock?.lastHoldGeneration, 3);
      assert.equal(snap1.commitLock?.lockVersion, 3);
      assert.equal(snap1.commitLock?.committedExecutionId, null);
      assert.equal(snap1.commitLock?.committedExecutionGeneration, null);
      assert.equal(snap1.commitLock?.committedAt, null);
      assert.equal(snap1.auditEvents.length, 2);

      // E2: Committed lock preserved on release
      const recId2 = trackRec(`b4_scen_e2_${Date.now()}`);
      const lc2 = generateLifecycleId();
      const execId2 = generatePurgeExecutionId();
      const committedAt2 = '2026-12-16T01:00:00.000Z';

      await db.collection('recordings').doc(recId2).set({
        id: recId2,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        lifecycleId: lc2,
        legalHold: true,
        legalHoldReason: 'E2 legacy hold',
      });
      await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId2).set({
        recordingId: recId2,
        lifecycleId: lc2,
        ownerUserId: OWNER_ID,
        organizationId: ORG_ID,
        status: 'purging',
        frozenAt: '2026-12-16T00:00:00.000Z',
        frozenBy: orgAdmin.uid,
        generation: 2,
        updatedAt: '2026-12-16T01:00:00.000Z',
      });
      await db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recId2).set({
        recordingId: recId2,
        lifecycleId: lc2,
        organizationId: ORG_ID,
        ownerUserId: OWNER_ID,
        held: true,
        reason: 'E2 legacy hold',
        setBy: orgAdmin.uid,
        setAt: '2026-12-16T00:10:00.000Z',
        releasedBy: null,
        releasedAt: null,
        releaseReason: null,
        generation: 1,
        updatedAt: '2026-12-16T00:10:00.000Z',
      });
      await db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId2).set({
        recordingId: recId2,
        lifecycleId: lc2,
        lastHoldGeneration: 1,
        committedExecutionId: execId2,
        committedExecutionGeneration: 2,
        committedAt: committedAt2,
        lockVersion: 2,
        updatedAt: committedAt2,
      });

      await releaseLegalHoldTransactionally({
        db,
        recordingId: recId2,
        expectedLifecycleId: lc2,
        actor: orgAdmin,
        releaseReason: 'E2 release with committed lock',
      });

      const snap2 = await readPersistedState(db, recId2);
      assertCommonIdentityConsistency(snap2, recId2, lc2);
      assert.equal(snap2.hold?.held, false);
      assert.equal(snap2.hold?.generation, 2);
      assert.equal(snap2.commitLock?.lastHoldGeneration, 2);
      assert.equal(snap2.commitLock?.lockVersion, 3);
      assert.equal(snap2.commitLock?.committedExecutionId, execId2);
      assert.equal(snap2.commitLock?.committedExecutionGeneration, 2);
      assert.equal(snap2.commitLock?.committedAt, committedAt2);
    });

    // Scenario F — Legacy and malformed states
    await test('Scenario F: Legacy and malformed states fail closed with zero mutations', async () => {
      // F1: purging guard with no commit lock
      const recF1 = trackRec(`b4_scen_f1_${Date.now()}`);
      const lcF1 = generateLifecycleId();
      await db.collection('recordings').doc(recF1).set({
        id: recF1,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        lifecycleId: lcF1,
        legalHold: false,
      });
      await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recF1).set({
        recordingId: recF1,
        lifecycleId: lcF1,
        ownerUserId: OWNER_ID,
        organizationId: ORG_ID,
        status: 'purging',
        frozenAt: '2026-12-16T00:00:00.000Z',
        frozenBy: orgAdmin.uid,
        generation: 2,
        updatedAt: '2026-12-16T00:00:00.000Z',
      });
      const beforeF1 = await readPersistedState(db, recF1);
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recF1,
            expectedLifecycleId: lcF1,
            actor: orgAdmin,
            reason: 'F1',
          }),
        (e: any) => e instanceof RetentionGovernanceError && e.code === 'UNRESOLVED_PURGE_COMMIT_STATE'
      );
      assert.deepEqual(await readPersistedState(db, recF1), beforeF1);

      // F2: purging guard with valid uncommitted lock
      const recF2 = trackRec(`b4_scen_f2_${Date.now()}`);
      const lcF2 = generateLifecycleId();
      await db.collection('recordings').doc(recF2).set({
        id: recF2,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        lifecycleId: lcF2,
        legalHold: false,
      });
      await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recF2).set({
        recordingId: recF2,
        lifecycleId: lcF2,
        ownerUserId: OWNER_ID,
        organizationId: ORG_ID,
        status: 'purging',
        frozenAt: '2026-12-16T00:00:00.000Z',
        frozenBy: orgAdmin.uid,
        generation: 2,
        updatedAt: '2026-12-16T00:00:00.000Z',
      });
      await db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recF2).set({
        recordingId: recF2,
        lifecycleId: lcF2,
        lastHoldGeneration: 0,
        committedExecutionId: null,
        committedExecutionGeneration: null,
        committedAt: null,
        lockVersion: 1,
        updatedAt: '2026-12-16T00:00:00.000Z',
      });
      const beforeF2 = await readPersistedState(db, recF2);
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recF2,
            expectedLifecycleId: lcF2,
            actor: orgAdmin,
            reason: 'F2',
          }),
        (e: any) => e instanceof RetentionGovernanceError && e.code === 'UNRESOLVED_PURGE_COMMIT_STATE'
      );
      assert.deepEqual(await readPersistedState(db, recF2), beforeF2);

      // F3: malformed commit lock
      const recF3 = trackRec(`b4_scen_f3_${Date.now()}`);
      const lcF3 = generateLifecycleId();
      await db.collection('recordings').doc(recF3).set({
        id: recF3,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        lifecycleId: lcF3,
        legalHold: false,
      });
      await db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recF3).set({
        recordingId: recF3,
        lifecycleId: lcF3,
        lastHoldGeneration: -5,
        lockVersion: 0,
      });
      const beforeF3 = await readPersistedState(db, recF3);
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recF3,
            expectedLifecycleId: lcF3,
            actor: orgAdmin,
            reason: 'F3',
          }),
        (e: any) => e instanceof RetentionGovernanceError && e.code === 'MALFORMED_PURGE_COMMIT_LOCK'
      );
      assert.deepEqual(await readPersistedState(db, recF3), beforeF3);

      // F4: lifecycle mismatch between guard/execution and lock
      const recF4 = trackRec(`b4_scen_f4_${Date.now()}`);
      const { lifecycleId: lcF4, executionId: execF4, lease: leaseF4 } =
        await seedFrozenExecutionWithLease({
          db,
          recordingId: recF4,
          workerId: 'worker_scen_f4',
        });
      const wrongLc = generateLifecycleId();
      await db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recF4).set({
        recordingId: recF4,
        lifecycleId: wrongLc,
        lastHoldGeneration: 0,
        committedExecutionId: null,
        committedExecutionGeneration: null,
        committedAt: null,
        lockVersion: 1,
        updatedAt: '2026-12-16T00:00:00.000Z',
      });
      const beforeF4 = await readPersistedState(db, recF4);
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recF4,
            expectedLifecycleId: lcF4,
            actor: orgAdmin,
            reason: 'F4',
          }),
        (e: any) => e instanceof RetentionGovernanceError && e.code === 'LIFECYCLE_MISMATCH'
      );
      await assert.rejects(
        () =>
          transitionDurablePurgeExecution({
            db,
            recordingId: recF4,
            executionId: execF4,
            expectedLifecycleId: lcF4,
            expectedGeneration: 1,
            targetState: 'purging',
            actor: orgAdmin,
            lease: leaseF4,
            manifest: makeTestManifest('man_scen_f4'),
          }),
        (e: any) => e instanceof PurgeExecutionError && e.code === 'LIFECYCLE_MISMATCH'
      );
      assert.deepEqual(await readPersistedState(db, recF4), beforeF4);

      // F5: purged terminal guard
      const recF5 = trackRec(`b4_scen_f5_${Date.now()}`);
      const lcF5 = generateLifecycleId();
      await db.collection('recordings').doc(recF5).set({
        id: recF5,
        userId: OWNER_ID,
        organizationId: ORG_ID,
        lifecycleId: lcF5,
        legalHold: false,
      });
      await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recF5).set({
        recordingId: recF5,
        lifecycleId: lcF5,
        ownerUserId: OWNER_ID,
        organizationId: ORG_ID,
        status: 'purged',
        frozenAt: '2026-12-16T00:00:00.000Z',
        frozenBy: orgAdmin.uid,
        generation: 3,
        updatedAt: '2026-12-16T00:00:00.000Z',
      });
      const beforeF5 = await readPersistedState(db, recF5);
      await assert.rejects(
        () =>
          placeLegalHoldTransactionally({
            db,
            recordingId: recF5,
            expectedLifecycleId: lcF5,
            actor: orgAdmin,
            reason: 'F5 place',
          }),
        (e: any) => e instanceof RetentionGovernanceError && e.code === 'RECORDING_ALREADY_PURGED'
      );
      await assert.rejects(
        () =>
          releaseLegalHoldTransactionally({
            db,
            recordingId: recF5,
            expectedLifecycleId: lcF5,
            actor: orgAdmin,
            releaseReason: 'F5 release',
          }),
        (e: any) => e instanceof RetentionGovernanceError && e.code === 'RECORDING_ALREADY_PURGED'
      );
      assert.deepEqual(await readPersistedState(db, recF5), beforeF5);
    });

    // Scenario G — Transaction retry and contention
    await test('Scenario G: Contention serialization and re-read integrity in real Firestore Emulator', async () => {
      // G1: placeLegalHoldTransactionally vs transitionDurablePurgeExecution (to purging)
      // Uses a bounded 2-party read barrier (1500ms) so if Firestore allows concurrent reads, both
      // enter write/commit together and one retries; if Firestore queues pessimistic read locks,
      // the barrier times out cleanly and the second transaction still reads the committed state.
      const recG1 = trackRec(`b4_scen_g1_${Date.now()}`);
      const { lifecycleId: lcG1, executionId: execG1, lease: leaseG1 } =
        await seedFrozenExecutionWithLease({
          db,
          recordingId: recG1,
          workerId: 'worker_scen_g1',
        });

      const g1BothRead = createDeferred<void>();
      let g1ReadCount = 0;
      let g1HoldAttempts = 0;
      let g1PurgeHookCalls = 0;
      let g1BarrierTimedOut = false;

      const onG1Read = async () => {
        g1ReadCount++;
        if (g1ReadCount >= 2) {
          g1BothRead.resolve();
          return;
        }
        try {
          await withTimeout(g1BothRead.promise, 1500, 'g1BothRead');
        } catch {
          g1BarrierTimedOut = true;
        }
      };

      const g1HoldPromise = placeLegalHoldTransactionally({
        db,
        recordingId: recG1,
        expectedLifecycleId: lcG1,
        actor: orgAdmin,
        reason: 'G1 contention check',
        onAfterReadsBeforeCommit: async () => {
          g1HoldAttempts++;
          if (g1HoldAttempts === 1) await onG1Read();
        },
      });

      const g1PurgePromise = transitionDurablePurgeExecution({
        db,
        recordingId: recG1,
        executionId: execG1,
        expectedLifecycleId: lcG1,
        expectedGeneration: 1,
        targetState: 'purging',
        actor: orgAdmin,
        lease: leaseG1,
        manifest: makeTestManifest('man_scen_g1'),
        onAfterReadsBeforeTransitionCommit: async () => {
          g1PurgeHookCalls++;
          if (g1PurgeHookCalls === 1) await onG1Read();
        },
      });

      const [g1HoldRes, g1PurgeRes] = await Promise.allSettled([g1HoldPromise, g1PurgePromise]);
      const snapG1 = await readPersistedState(db, recG1);
      assertCommonIdentityConsistency(snapG1, recG1, lcG1);

      let g1FirstWinner: string;
      if (g1HoldRes.status === 'fulfilled') {
        g1FirstWinner = 'LegalHold';
        assert.equal(g1PurgeRes.status, 'fulfilled');
        assert.equal(g1PurgeRes.value.blockedByLegalHold, true);
        assert.equal(snapG1.execution?.state, 'blocked_by_legal_hold');
        assert.equal(snapG1.commitLock?.committedExecutionId, null);
      } else {
        g1FirstWinner = 'PurgeCommitment';
        assert.equal(g1PurgeRes.status, 'fulfilled');
        assert.ok(
          g1HoldRes.reason instanceof RetentionGovernanceError &&
            g1HoldRes.reason.code === 'PURGE_ALREADY_COMMITTED'
        );
        assert.equal(snapG1.execution?.state, 'purging');
        assert.equal(snapG1.commitLock?.committedExecutionId, execG1);
        assert.equal(snapG1.hold?.held, false);
        assert.equal(snapG1.hold?.generation, 1);
      }

      // G2: Concurrent placeLegalHoldTransactionally (reason update) vs releaseLegalHoldTransactionally
      const recG2 = trackRec(`b4_scen_g2_${Date.now()}`);
      const { lifecycleId: lcG2 } = await seedFrozenExecutionWithLease({
        db,
        recordingId: recG2,
        workerId: 'worker_scen_g2',
      });
      await placeLegalHoldTransactionally({
        db,
        recordingId: recG2,
        expectedLifecycleId: lcG2,
        actor: orgAdmin,
        reason: 'G2 initial hold',
      });

      let g2PlaceAttempts = 0;
      let g2ReleaseAttempts = 0;

      const g2PlacePromise = placeLegalHoldTransactionally({
        db,
        recordingId: recG2,
        expectedLifecycleId: lcG2,
        actor: orgAdmin,
        reason: 'G2 updated hold reason',
        onAfterReadsBeforeCommit: async () => {
          g2PlaceAttempts++;
        },
      });

      const g2ReleasePromise = releaseLegalHoldTransactionally({
        db,
        recordingId: recG2,
        expectedLifecycleId: lcG2,
        actor: orgAdmin,
        releaseReason: 'G2 release under contention',
        onAfterReadsBeforeCommit: async () => {
          g2ReleaseAttempts++;
        },
      });

      const [g2PlaceRes, g2ReleaseRes] = await Promise.allSettled([g2PlacePromise, g2ReleasePromise]);
      assert.equal(g2PlaceRes.status, 'fulfilled', 'Concurrent place should succeed');
      assert.equal(g2ReleaseRes.status, 'fulfilled', 'Concurrent release should succeed');

      const snapG2 = await readPersistedState(db, recG2);
      assertCommonIdentityConsistency(snapG2, recG2, lcG2);
      assert.equal(snapG2.hold?.generation, 4);
      assert.equal(snapG2.commitLock?.lastHoldGeneration, 4);
      assert.equal(snapG2.commitLock?.lockVersion, 3);

      console.log(
        `    [Obs G] G1: firstWinner=${g1FirstWinner}, holdAttempts=${g1HoldAttempts}, purgeHookCalls=${g1PurgeHookCalls}, barrierTimedOut=${g1BarrierTimedOut} | G2: placeAttempts=${g2PlaceAttempts}, releaseAttempts=${g2ReleaseAttempts}, finalHeld=${snapG2.hold?.held}, finalGen=${snapG2.hold?.generation}`
      );
    });

    console.log(`\nAll ${passed} Batch 4 Real Firestore Emulator tests passed!`);
  } finally {
    try {
      if (db) {
        const summary = await cleanupRecordingDocs(db, createdRecordingIds);
        console.log(
          `Cleanup completed for ${summary.cleanedRecordings} tracked recording(s) (${summary.deletedDocs} doc delete operations).`
        );
        // Verify Scenario E (E1 & E2) and all tracked recordings have zero remaining documents
        for (const recId of createdRecordingIds) {
          const postClean = await readPersistedState(db, recId);
          assert.equal(postClean.recording, null, `Post-cleanup recording still exists for ${recId}`);
          assert.equal(postClean.guard, null, `Post-cleanup guard still exists for ${recId}`);
          assert.equal(postClean.hold, null, `Post-cleanup hold still exists for ${recId}`);
          assert.equal(postClean.commitLock, null, `Post-cleanup commitLock still exists for ${recId}`);
          assert.equal(postClean.execution, null, `Post-cleanup execution still exists for ${recId}`);
          assert.equal(postClean.lease, null, `Post-cleanup lease still exists for ${recId}`);
          assert.equal(postClean.auditEvents.length, 0, `Post-cleanup auditEvents still exist for ${recId}`);
        }
      }
    } catch (err) {
      cleanupError = err;
      console.error('Cleanup verification failed:', err);
    } finally {
      emu.process.kill();
    }
  }
  if (cleanupError) {
    throw cleanupError;
  }
  process.exit(0);
}

const isDirectMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectMain) {
  runBatch4EmulatorSuite().catch((err) => {
    console.error('Batch 4 Real Firestore Emulator suite failed:', err);
    process.exit(1);
  });
}
