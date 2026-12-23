/**
 * Batch 4B.3b.2b.3 — Real Firestore Emulator Lease, Fencing, Recovery & Legal-Hold Concurrency Tests
 *
 * Exercises concurrent lease acquisition, expired-lease reclamation vs old worker transition,
 * lease renewal vs legal-hold placement, and full crash-recovery persistence against the
 * actual local Firebase Firestore Emulator (127.0.0.1:8088, projectId: demo-echonote-test).
 *
 * Uses deterministic barriers and injected clocks (no timing sleeps).
 * Reads back persisted documents (`recordingPurgeLeases`, `recordingPurgeExecutions`,
 * `recordingPurgeGuards`, `recordingLegalHolds`) after every race.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  httpRequest,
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
  initializeDurablePurgeExecution,
  isValidPurgeExecutionLeaseRecord,
  isValidPurgeExecutionRecord,
  PurgeExecutionError,
  reclaimExpiredPurgeExecutionLease,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  RECORDING_PURGE_LEASES_COLLECTION,
  recoverPurgeExecution,
  renewPurgeExecutionLease,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  placeLegalHoldTransactionally,
  RetentionGovernanceError,
  type RetentionActorContext,
} from '../lib/retentionPolicyService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

const orgAdmin: RetentionActorContext = {
  uid: 'emu_lease_admin',
  orgId: 'emu_lease_org',
  orgRole: 'org_admin',
};

const SEALED_MANIFEST = {
  manifestId: 'emu_lease_man_1',
  status: 'sealed' as const,
  sealedAt: '2026-12-16T00:00:00.000Z',
  sealedBy: 'emu_lease_admin',
};

async function clearEmulatorDb() {
  await httpRequest({
    method: 'DELETE',
    path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
  });
}

function createBarrier(expectedCount: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    async wait() {
      arrived++;
      if (arrived >= expectedCount) {
        release();
      }
      await gate;
    },
  };
}

async function seedFrozenExecution(db: any, recId: string, nowIso = '2026-12-16T00:00:00.000Z') {
  const lc = generateLifecycleId();
  await db.collection('recordings').doc(recId).set({
    id: recId,
    userId: 'emu_owner_1',
    organizationId: 'emu_lease_org',
    lifecycleId: lc,
    legalHold: false,
  });
  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: recId,
    expectedLifecycleId: lc,
    actorId: orgAdmin.uid,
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

async function runLeaseEmulatorTests() {
  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Firestore Emulator jar not found at ${DEFAULT_JAR_PATH}`);
  }

  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.FIRESTORE_EMULATOR_HOST = `${EMULATOR_HOST}:${EMULATOR_PORT}`;

  console.log(`Starting local Firestore Emulator on ${EMULATOR_HOST}:${EMULATOR_PORT}...`);
  const emu = await startLocalEmulator();

  try {
    const existingApp = admin.apps.find((a: any) => a?.name === 'batch4b3b2b3-lease-emu');
    const emuApp =
      existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, 'batch4b3b2b3-lease-emu');
    const db = admin.firestore(emuApp);
    await clearEmulatorDb();

    let passed = 0;
    const test = async (name: string, fn: () => Promise<void>) => {
      await fn();
      passed++;
      console.log(`  PASS: ${name}`);
    };

    // 24. Two workers concurrently attempting lease acquisition
    await test('24. Concurrent lease acquisition: exactly one worker succeeds, single active lease persisted', async () => {
      const recId = 'emu_rec_conc_acq';
      const t0 = '2026-12-16T01:00:00.000Z';
      const { lc, execution } = await seedFrozenExecution(db, recId, t0);

      const barrier = createBarrier(2);
      const [resA, resB] = await Promise.allSettled([
        (async () => {
          await barrier.wait();
          return acquirePurgeExecutionLease({
            db,
            recordingId: recId,
            executionId: execution.executionId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            workerId: 'emu_worker_a',
            leaseDurationMs: 30_000,
            now: t0,
          });
        })(),
        (async () => {
          await barrier.wait();
          return acquirePurgeExecutionLease({
            db,
            recordingId: recId,
            executionId: execution.executionId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            workerId: 'emu_worker_b',
            leaseDurationMs: 30_000,
            now: t0,
          });
        })(),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
      const rejected = [resA, resB].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

      assert.equal(fulfilled.length, 1, 'Exactly one worker must acquire the lease');
      assert.equal(rejected.length, 1, 'Second concurrent worker must be rejected');
      assert.ok(rejected[0].reason instanceof PurgeExecutionError);
      assert.equal(rejected[0].reason.code, 'LEASE_ALREADY_ACTIVE');

      const [leaseSnap, execSnap, guardSnap] = await Promise.all([
        db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
      ]);
      assert.equal(leaseSnap.exists, true);
      const leaseData = leaseSnap.data();
      const execData = execSnap.data();
      const guardData = guardSnap.data();
      assert.equal(isValidPurgeExecutionLeaseRecord(leaseData, recId), true);
      assert.equal(leaseData.status, 'active');
      assert.equal(leaseData.fencingGeneration, 1);
      assert.equal(leaseData.leaseOwnerId, fulfilled[0].value.lease.leaseOwnerId);
      assert.equal(execData.generation, guardData.generation);
    });

    // 25. Old worker racing with expired-lease reclamation
    await test('25. Old worker racing with expired-lease reclamation is fenced out; persisted state consistent', async () => {
      const recId = 'emu_rec_reclaim_race';
      const t0 = '2026-12-16T02:00:00.000Z';
      const { lc, execution } = await seedFrozenExecution(db, recId, t0);

      const acqA = await acquirePurgeExecutionLease({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_old_worker',
        leaseDurationMs: 10_000,
        now: t0,
      });

      const toPurging = await transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId: execution.executionId,
        expectedLifecycleId: lc,
        expectedGeneration: execution.generation,
        targetState: 'purging',
        actor: orgAdmin,
        manifest: SEALED_MANIFEST,
        lease: {
          workerId: 'emu_old_worker',
          leaseToken: acqA.lease.leaseToken,
          fencingGeneration: 1,
        },
        now: t0,
      });

      const tExp = '2026-12-16T02:00:15.000Z';
      const barrier = createBarrier(2);
      const [oldRes, reclaimRes] = await Promise.allSettled([
        (async () => {
          await barrier.wait();
          return transitionDurablePurgeExecution({
            db,
            recordingId: recId,
            executionId: execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: toPurging.execution.generation,
            targetState: 'purged',
            actor: orgAdmin,
            lease: {
              workerId: 'emu_old_worker',
              leaseToken: acqA.lease.leaseToken,
              fencingGeneration: 1,
            },
            now: tExp,
          });
        })(),
        (async () => {
          await barrier.wait();
          return reclaimExpiredPurgeExecutionLease({
            db,
            recordingId: recId,
            executionId: execution.executionId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            workerId: 'emu_new_worker',
            expectedFencingGeneration: 1,
            leaseDurationMs: 30_000,
            now: tExp,
          });
        })(),
      ]);

      assert.equal(reclaimRes.status, 'fulfilled');
      assert.equal(oldRes.status, 'rejected');
      assert.ok(oldRes.reason instanceof PurgeExecutionError);
      assert.ok(
        oldRes.reason.code === 'LEASE_EXPIRED' ||
          oldRes.reason.code === 'LEASE_OWNER_MISMATCH' ||
          oldRes.reason.code === 'INVALID_LEASE_TOKEN',
        `Unexpected error code for old worker: ${oldRes.reason.code}`
      );

      const [leaseSnap, execSnap, guardSnap] = await Promise.all([
        db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
      ]);
      const leaseData = leaseSnap.data();
      const execData = execSnap.data();
      const guardData = guardSnap.data();
      assert.equal(leaseData.leaseOwnerId, 'emu_new_worker');
      assert.equal(leaseData.fencingGeneration, 2);
      assert.equal(execData.state, 'purging');
      assert.equal(guardData.status, 'purging');
      assert.equal(execData.generation, guardData.generation);
    });

    // 26. Lease renewal racing with legal-hold placement
    await test('26. Lease renewal racing with legal-hold placement blocks execution and revokes lease', async () => {
      const recId = 'emu_rec_renew_lh_race';
      const t0 = '2026-12-16T03:00:00.000Z';
      const { lc, execution } = await seedFrozenExecution(db, recId, t0);

      const acq = await acquirePurgeExecutionLease({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_worker_lh',
        leaseDurationMs: 60_000,
        now: t0,
      });

      const tRace = '2026-12-16T03:00:10.000Z';
      const barrier = createBarrier(2);
      const [renewRes, holdRes] = await Promise.all([
        (async () => {
          await barrier.wait();
          return renewPurgeExecutionLease({
            db,
            recordingId: recId,
            executionId: execution.executionId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            workerId: 'emu_worker_lh',
            leaseToken: acq.lease.leaseToken,
            expectedFencingGeneration: 1,
            leaseDurationMs: 60_000,
            now: tRace,
          });
        })(),
        (async () => {
          await barrier.wait();
          return placeLegalHoldTransactionally({
            db,
            recordingId: recId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            reason: 'Emulator concurrent legal hold',
            now: tRace,
          });
        })(),
      ]);

      assert.equal(holdRes.legalHold.held, true);
      if (renewRes.renewed) {
        // Renewal committed before hold; subsequent renewal/transition must observe hold and block
        const followUp = await renewPurgeExecutionLease({
          db,
          recordingId: recId,
          executionId: execution.executionId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          workerId: 'emu_worker_lh',
          leaseToken: acq.lease.leaseToken,
          expectedFencingGeneration: 1,
          now: '2026-12-16T03:00:11.000Z',
        });
        assert.equal(followUp.renewed, false);
        assert.equal(followUp.blockedByLegalHold, true);
      } else {
        assert.equal(renewRes.blockedByLegalHold, true);
      }

      const [holdSnap, execSnap, guardSnap, leaseSnap] = await Promise.all([
        db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recId).get(),
      ]);
      const holdData = holdSnap.data();
      const execData = execSnap.data();
      const guardData = guardSnap.data();
      const leaseData = leaseSnap.data();

      assert.equal(isValidLegalHoldRecord(holdData, recId), true);
      assert.equal(isValidPurgeExecutionRecord(execData, recId), true);
      assert.equal(isValidPurgeGuardRecord(guardData, recId), true);
      assert.equal(isValidPurgeExecutionLeaseRecord(leaseData, recId), true);
      assert.equal(holdData.held, true);
      assert.equal(execData.state, 'blocked_by_legal_hold');
      assert.equal(guardData.status, 'frozen');
      assert.equal(execData.generation, guardData.generation);
      assert.equal(leaseData.status, 'released');
    });

    // 27-28. End-to-end persistence & crash recovery on Emulator
    await test('27-28. Real Emulator persistence: crash recovery, purging -> purged completion, and terminal state', async () => {
      const recId = 'emu_rec_e2e_recovery';
      const t0 = '2026-12-16T04:00:00.000Z';
      const { lc, execution } = await seedFrozenExecution(db, recId, t0);

      const acq1 = await acquirePurgeExecutionLease({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_w1',
        leaseDurationMs: 10_000,
        now: t0,
      });
      const purging = await transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId: execution.executionId,
        expectedLifecycleId: lc,
        expectedGeneration: execution.generation,
        targetState: 'purging',
        actor: orgAdmin,
        manifest: SEALED_MANIFEST,
        lease: {
          workerId: 'emu_w1',
          leaseToken: acq1.lease.leaseToken,
          fencingGeneration: 1,
        },
        now: t0,
      });

      const tRec = '2026-12-16T04:00:20.000Z';
      const rec = await recoverPurgeExecution({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_w2',
        leaseDurationMs: 30_000,
        now: tRec,
      });
      assert.equal(rec.recovered, true);
      assert.equal(rec.lease!.fencingGeneration, 2);
      assert.equal(rec.execution.executionId, execution.executionId);
      assert.equal(rec.execution.lifecycleId, lc);

      const purged = await transitionDurablePurgeExecution({
        db,
        recordingId: recId,
        executionId: execution.executionId,
        expectedLifecycleId: lc,
        expectedGeneration: purging.execution.generation,
        targetState: 'purged',
        actor: orgAdmin,
        lease: {
          workerId: 'emu_w2',
          leaseToken: rec.lease!.leaseToken,
          fencingGeneration: 2,
        },
        now: '2026-12-16T04:00:25.000Z',
      });
      assert.equal(purged.execution.state, 'purged');

      const [execSnap, guardSnap, leaseSnap] = await Promise.all([
        db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recId).get(),
      ]);
      assert.equal(execSnap.data().state, 'purged');
      assert.equal(guardSnap.data().status, 'purged');
      assert.equal(execSnap.data().generation, guardSnap.data().generation);
      assert.equal(leaseSnap.data().status, 'released');
    });

    // 29. Legal-hold placement racing with a lease-authorized worker transition
    await test('29. Legal-hold placement racing with lease-authorized worker transition frozen -> purging preserves hold & revokes lease', async () => {
      const recId = 'emu_rec_trans_lh_race';
      const t0 = '2026-12-16T05:00:00.000Z';
      const { lc, execution } = await seedFrozenExecution(db, recId, t0);

      const acq = await acquirePurgeExecutionLease({
        db,
        recordingId: recId,
        actor: orgAdmin,
        workerId: 'emu_worker_trans_lh',
        leaseDurationMs: 60_000,
        now: t0,
      });

      const tRace = '2026-12-16T05:00:10.000Z';
      const barrier = createBarrier(2);
      const [transSettled, holdSettled] = await Promise.allSettled([
        (async () => {
          await barrier.wait();
          return transitionDurablePurgeExecution({
            db,
            recordingId: recId,
            executionId: execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: execution.generation,
            targetState: 'purging',
            actor: orgAdmin,
            manifest: SEALED_MANIFEST,
            lease: {
              workerId: 'emu_worker_trans_lh',
              leaseToken: acq.lease.leaseToken,
              fencingGeneration: 1,
            },
            now: tRace,
          });
        })(),
        (async () => {
          await barrier.wait();
          return placeLegalHoldTransactionally({
            db,
            recordingId: recId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            reason: 'Emulator transition vs legal hold race',
            now: tRace,
          });
        })(),
      ]);

      const [recSnap, holdSnap, execSnap, guardSnap, commitLockSnap, leaseSnap] = await Promise.all([
        db.collection('recordings').doc(recId).get(),
        db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId).get(),
        db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recId).get(),
      ]);
      const recData = recSnap.data();
      const holdData = holdSnap.exists ? holdSnap.data() : null;
      const execData = execSnap.data();
      const guardData = guardSnap.data();
      const commitLockData = commitLockSnap.data();
      const leaseData = leaseSnap.data();

      assert.equal(recSnap.exists, true);
      assert.equal(isValidPurgeExecutionRecord(execData, recId), true);
      assert.equal(isValidPurgeGuardRecord(guardData, recId), true);
      assert.equal(commitLockSnap.exists, true);
      assert.equal(isValidPurgeCommitLockRecord(commitLockData, recId), true);
      assert.equal(isValidPurgeExecutionLeaseRecord(leaseData, recId), true);
      assert.equal(execData.lifecycleId, lc);
      assert.equal(guardData.lifecycleId, lc);
      assert.equal(commitLockData.lifecycleId, lc);
      assert.equal(execData.generation, guardData.generation);

      if (holdSettled.status === 'fulfilled') {
        // Outcome A: Legal hold committed first -> transition blocked and lease atomically revoked
        assert.equal(holdSettled.value.legalHold.held, true);
        assert.equal(transSettled.status, 'fulfilled');
        assert.equal(transSettled.value.transitioned, false);
        assert.equal(transSettled.value.blockedByLegalHold, true);

        assert.equal(holdSnap.exists, true);
        assert.equal(isValidLegalHoldRecord(holdData, recId), true);
        assert.equal(holdData.held, true);
        assert.equal(recData.legalHold, true);
        assert.equal(execData.state, 'blocked_by_legal_hold');
        assert.equal(guardData.status, 'frozen');
        assert.equal(commitLockData.committedExecutionId, null);
        assert.equal(commitLockData.lastHoldGeneration, holdData.generation);
        assert.equal(leaseData.status, 'released');
      } else {
        // Outcome B: Purge commitment won first -> legal hold fails closed with PURGE_ALREADY_COMMITTED
        assert.equal(transSettled.status, 'fulfilled');
        assert.equal(transSettled.value.transitioned, true);
        assert.equal(execData.state, 'purging');
        assert.equal(guardData.status, 'purging');
        assert.equal(commitLockData.committedExecutionId, execution.executionId);
        assert.equal(commitLockData.committedExecutionGeneration, execData.generation);

        assert.equal(holdSettled.status, 'rejected');
        assert.ok(
          holdSettled.reason instanceof RetentionGovernanceError &&
            holdSettled.reason.code === 'PURGE_ALREADY_COMMITTED',
          `Expected RetentionGovernanceError(PURGE_ALREADY_COMMITTED), got: ${holdSettled.reason}`
        );
        assert.equal(!holdData || holdData.held === false, true);
        assert.equal(recData.legalHold, false);
        assert.equal(leaseData.status, 'active');
        assert.equal(leaseData.leaseOwnerId, 'emu_worker_trans_lh');
        assert.equal(leaseData.fencingGeneration, 1);
      }
    });

    console.log(`\nAll ${passed} Batch 4B.3b.2b.3 Emulator Concurrency tests passed!`);
  } finally {
    await clearEmulatorDb().catch(() => {});
    emu.process.kill();
  }
  process.exit(0);
}

runLeaseEmulatorTests().catch((err) => {
  console.error('Batch 4B.3b.2b.3 Emulator Concurrency suite failed:', err);
  process.exit(1);
});
