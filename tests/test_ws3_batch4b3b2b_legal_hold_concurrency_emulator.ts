/**
 * Batch 4B.3b.2b Corrective Pass 3 — Real Firestore Emulator Legal-Hold vs Purge-Transition Concurrency Test
 *
 * Exercises concurrent `placeLegalHoldTransactionally` and `transitionDurablePurgeExecution`
 * against the actual local Firebase Firestore Emulator (127.0.0.1:8088, projectId: demo-echonote-test).
 *
 * Scenarios:
 * A. Concurrent legal-hold placement vs `frozen -> purging` transition.
 * B. Concurrent legal-hold placement vs `purging -> purged` transition.
 * C. Post-recording-deletion concurrent legal-hold placement vs `frozen -> purging` transition.
 *
 * Verifies both valid Firestore serialization outcomes and reads back committed documents
 * (`recordingLegalHolds`, `recordingPurgeExecutions`, `recordingPurgeGuards`) directly from Firestore.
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
  isValidPurgeExecutionRecord,
  PurgeExecutionError,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
  RECORDING_PURGE_LEASES_COLLECTION,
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
  uid: 'emu_conc_admin',
  orgId: 'emu_conc_org',
  orgRole: 'org_admin',
};

const VALID_SEALED_MANIFEST = {
  manifestId: 'emu_conc_man_1',
  status: 'sealed' as const,
  sealedAt: '2026-12-15T00:00:00.000Z',
  sealedBy: 'emu_conc_admin',
};

async function clearEmulatorDb() {
  await httpRequest({
    method: 'DELETE',
    path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
  });
}

/**
 * Wraps the real Firestore Admin DB handle to count transaction callback attempts
 * (retries) without altering real Firestore transaction isolation or locking.
 */
function instrumentDbForConcurrency(realDb: any, label: string) {
  const stats = {
    attempts: 0,
    startedAtMs: 0,
    finishedAtMs: 0,
  };
  const wrapped = {
    collection(name: string) {
      return realDb.collection(name);
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      stats.startedAtMs = Date.now();
      try {
        return await realDb.runTransaction(async (tx: any) => {
          stats.attempts++;
          return fn(tx);
        });
      } finally {
        stats.finishedAtMs = Date.now();
        console.log(
          `    [tx:${label}] attempts=${stats.attempts} durationMs=${stats.finishedAtMs - stats.startedAtMs}`
        );
      }
    },
  };
  return { db: wrapped, stats };
}

async function cleanupRecordingDocs(db: any, recordingId: string) {
  await Promise.all([
    db.collection('recordings').doc(recordingId).delete().catch(() => {}),
    db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recordingId).delete().catch(() => {}),
    db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recordingId).delete().catch(() => {}),
    db.collection(RECORDING_PURGE_LEASES_COLLECTION).doc(recordingId).delete().catch(() => {}),
    db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recordingId).delete().catch(() => {}),
    db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recordingId).delete().catch(() => {}),
  ]);
}

async function runConcurrencyEmulatorTests() {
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

  let passed = 0;
  const test = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  PASS [Emulator]: ${name}`);
  };

  try {
    const existingApp = admin.apps.find((a: any) => a?.name === 'batch4b3b2b-conc-emu');
    const emuApp =
      existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, 'batch4b3b2b-conc-emu');
    const db = admin.firestore(emuApp);

    console.log('Running Batch 4B.3b.2b Corrective Pass 3 Real Firestore Concurrency Suite...');
    await clearEmulatorDb();

    // ============================================================================
    // Scenario A: Concurrent placeLegalHoldTransactionally vs frozen -> purging
    // ============================================================================
    await test('A. Concurrent legal hold vs frozen -> purging preserves hold & guard/execution consistency', async () => {
      const recId = `emu_race_a_${Date.now()}`;
      const lc = generateLifecycleId();
      try {
        await db.collection('recordings').doc(recId).set({
          id: recId,
          userId: 'emu_owner_a',
          organizationId: 'emu_conc_org',
          lifecycleId: lc,
          legalHold: false,
          status: 'completed',
        });

        await freezeRecordingLifecycleForDeletion({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actorId: orgAdmin.uid,
        });

        const init = await initializeDurablePurgeExecution({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          authorizedMode: 'manual',
        });
        assert.equal(init.execution.state, 'frozen');
        const acqA = await acquirePurgeExecutionLease({
          db,
          recordingId: recId,
          actor: orgAdmin,
          workerId: 'emu_conc_worker_a',
        });
        const leaseA = {
          workerId: 'emu_conc_worker_a',
          leaseToken: acqA.lease.leaseToken,
          fencingGeneration: acqA.lease.fencingGeneration,
        };

        const holdSpy = instrumentDbForConcurrency(db, 'A:placeHold');
        const transSpy = instrumentDbForConcurrency(db, 'A:toPurging');

        const [holdSettled, transSettled] = await Promise.allSettled([
          placeLegalHoldTransactionally({
            db: holdSpy.db,
            recordingId: recId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            reason: 'Concurrent hold during frozen->purging',
          }),
          transitionDurablePurgeExecution({
            db: transSpy.db,
            recordingId: recId,
            executionId: init.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: 1,
            targetState: 'purging',
            actor: orgAdmin,
            lease: leaseA,
            manifest: VALID_SEALED_MANIFEST,
          }),
        ]);

        // Read back actual persisted Firestore documents
        const [recSnap, holdSnap, execSnap, guardSnap, commitLockSnap] = await Promise.all([
          db.collection('recordings').doc(recId).get(),
          db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId).get(),
        ]);

        assert.equal(recSnap.exists, true);
        assert.equal(execSnap.exists, true);
        assert.equal(guardSnap.exists, true);
        assert.equal(commitLockSnap.exists, true);

        const recData = recSnap.data();
        const holdData = holdSnap.exists ? holdSnap.data() : null;
        const execData = execSnap.data();
        const guardData = guardSnap.data();
        const commitLockData = commitLockSnap.data();

        assert.equal(isValidPurgeExecutionRecord(execData, recId), true);
        assert.equal(isValidPurgeGuardRecord(guardData, recId), true);
        assert.equal(isValidPurgeCommitLockRecord(commitLockData, recId), true);
        assert.equal(execData.lifecycleId, lc);
        assert.equal(guardData.lifecycleId, lc);
        assert.equal(commitLockData.lifecycleId, lc);
        assert.equal(execData.generation, guardData.generation);
        assert.notEqual(execData.state, 'purged');

        if (holdSettled.status === 'fulfilled') {
          // Outcome A: Legal hold won before purge commitment lock
          console.log('    [Scenario A] Outcome A observed: Legal hold committed first -> execution blocked_by_legal_hold');
          assert.equal(transSettled.status, 'fulfilled');
          assert.equal(transSettled.value.transitioned, false);
          assert.equal(transSettled.value.blockedByLegalHold, true);

          assert.equal(holdSnap.exists, true);
          assert.equal(isValidLegalHoldRecord(holdData, recId), true);
          assert.equal(holdData.held, true);
          assert.equal(holdData.lifecycleId, lc);
          assert.equal(holdData.ownerUserId, 'emu_owner_a');
          assert.equal(holdData.organizationId, 'emu_conc_org');
          assert.equal(recData.legalHold, true);

          assert.equal(execData.state, 'blocked_by_legal_hold');
          assert.equal(guardData.status, 'frozen');
          assert.equal(commitLockData.committedExecutionId, null);
          assert.equal(commitLockData.lastHoldGeneration, holdData.generation);

          await assert.rejects(
            () =>
              transitionDurablePurgeExecution({
                db,
                recordingId: recId,
                executionId: init.execution.executionId,
                expectedLifecycleId: lc,
                expectedGeneration: execData.generation,
                targetState: 'purged',
                actor: orgAdmin,
                manifest: VALID_SEALED_MANIFEST,
              }),
            (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_ACTIVE'
          );
        } else {
          // Outcome B: Purge commitment lock won first -> legal hold must fail closed with PURGE_ALREADY_COMMITTED
          console.log('    [Scenario A] Outcome B observed: frozen->purging committed first -> hold rejected with PURGE_ALREADY_COMMITTED');
          assert.equal(transSettled.status, 'fulfilled');
          assert.equal(transSettled.value.transitioned, true);
          assert.equal(execData.state, 'purging');
          assert.equal(guardData.status, 'purging');
          assert.equal(commitLockData.committedExecutionId, init.execution.executionId);
          assert.equal(commitLockData.committedExecutionGeneration, execData.generation);

          assert.equal(holdSettled.status, 'rejected');
          assert.ok(
            holdSettled.reason instanceof RetentionGovernanceError &&
              holdSettled.reason.code === 'PURGE_ALREADY_COMMITTED',
            `Expected RetentionGovernanceError(PURGE_ALREADY_COMMITTED), got: ${holdSettled.reason}`
          );
          assert.equal(!holdData || holdData.held === false, true);
          assert.equal(recData.legalHold, false);
        }
      } finally {
        await cleanupRecordingDocs(db, recId);
      }
    });

    // ============================================================================
    // Scenario B: Concurrent placeLegalHoldTransactionally vs purging -> purged
    // ============================================================================
    await test('B. Concurrent legal hold vs purging -> purged enforces serializability & terminal integrity', async () => {
      const recId = `emu_race_b_${Date.now()}`;
      const lc = generateLifecycleId();
      try {
        await db.collection('recordings').doc(recId).set({
          id: recId,
          userId: 'emu_owner_b',
          organizationId: 'emu_conc_org',
          lifecycleId: lc,
          legalHold: false,
          status: 'completed',
        });

        await freezeRecordingLifecycleForDeletion({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actorId: orgAdmin.uid,
        });

        const init = await initializeDurablePurgeExecution({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          authorizedMode: 'manual',
        });
        const acqB = await acquirePurgeExecutionLease({
          db,
          recordingId: recId,
          actor: orgAdmin,
          workerId: 'emu_conc_worker_b',
        });
        const leaseB = {
          workerId: 'emu_conc_worker_b',
          leaseToken: acqB.lease.leaseToken,
          fencingGeneration: acqB.lease.fencingGeneration,
        };

        const purging = await transitionDurablePurgeExecution({
          db,
          recordingId: recId,
          executionId: init.execution.executionId,
          expectedLifecycleId: lc,
          expectedGeneration: 1,
          targetState: 'purging',
          actor: orgAdmin,
          lease: leaseB,
          manifest: VALID_SEALED_MANIFEST,
        });
        assert.equal(purging.execution.state, 'purging');

        const preRaceLockSnap = await db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId).get();
        assert.equal(preRaceLockSnap.exists, true);
        const preRaceLock = preRaceLockSnap.data();
        assert.equal(isValidPurgeCommitLockRecord(preRaceLock, recId), true);
        assert.equal(preRaceLock.committedExecutionId, init.execution.executionId);
        assert.equal(preRaceLock.committedExecutionGeneration, purging.execution.generation);
        assert.equal(preRaceLock.lifecycleId, lc);

        const holdSpy = instrumentDbForConcurrency(db, 'B:placeHold');
        const purgedSpy = instrumentDbForConcurrency(db, 'B:toPurged');

        const [holdSettled, purgedSettled] = await Promise.allSettled([
          placeLegalHoldTransactionally({
            db: holdSpy.db,
            recordingId: recId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            reason: 'Concurrent hold during purging->purged',
          }),
          transitionDurablePurgeExecution({
            db: purgedSpy.db,
            recordingId: recId,
            executionId: init.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: purging.execution.generation,
            targetState: 'purged',
            actor: orgAdmin,
            lease: leaseB,
            manifest: VALID_SEALED_MANIFEST,
          }),
        ]);

        const [recSnap, holdSnap, execSnap, guardSnap, commitLockSnap] = await Promise.all([
          db.collection('recordings').doc(recId).get(),
          db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId).get(),
        ]);

        assert.equal(recSnap.exists, true);
        assert.equal(execSnap.exists, true);
        assert.equal(guardSnap.exists, true);
        assert.equal(commitLockSnap.exists, true);

        const recData = recSnap.data();
        const holdData = holdSnap.exists ? holdSnap.data() : null;
        const execData = execSnap.data();
        const guardData = guardSnap.data();
        const commitLockData = commitLockSnap.data();

        assert.equal(isValidPurgeExecutionRecord(execData, recId), true);
        assert.equal(isValidPurgeGuardRecord(guardData, recId), true);
        assert.equal(isValidPurgeCommitLockRecord(commitLockData, recId), true);
        assert.equal(execData.lifecycleId, lc);
        assert.equal(guardData.lifecycleId, lc);
        assert.equal(commitLockData.lifecycleId, lc);
        assert.equal(execData.generation, guardData.generation);

        console.log(
          `    [Scenario B] Purge commitment remained authoritative (${execData.state}) -> hold rejected with ${holdSettled.status === 'rejected' ? holdSettled.reason?.code : 'N/A'}`
        );
        assert.equal(purgedSettled.status, 'fulfilled');
        assert.equal(purgedSettled.value.transitioned, true);
        assert.equal(execData.state, 'purged');
        assert.equal(guardData.status, 'purged');
        assert.equal(commitLockData.committedExecutionId, init.execution.executionId);
        assert.equal(commitLockData.committedExecutionGeneration, purging.execution.generation);

        assert.equal(holdSettled.status, 'rejected');
        assert.ok(
          holdSettled.reason instanceof RetentionGovernanceError &&
            (holdSettled.reason.code === 'PURGE_ALREADY_COMMITTED' ||
              holdSettled.reason.code === 'RECORDING_ALREADY_PURGED'),
          `Expected RetentionGovernanceError(PURGE_ALREADY_COMMITTED | RECORDING_ALREADY_PURGED), got: ${holdSettled.reason}`
        );
        if (holdSnap.exists) {
          assert.equal(isValidLegalHoldRecord(holdData, recId), true);
          assert.equal(holdData.held, false);
        } else {
          assert.equal(holdSnap.exists, false);
        }
        assert.equal(recData.legalHold, false);
      } finally {
        await cleanupRecordingDocs(db, recId);
      }
    });

    // ============================================================================
    // Scenario C: Post-recording-deletion concurrent hold vs frozen -> purging
    // ============================================================================
    await test('C. Post-recording-deletion concurrent legal hold vs frozen -> purging succeeds without recording doc', async () => {
      const recId = `emu_race_c_${Date.now()}`;
      const lc = generateLifecycleId();
      try {
        await db.collection('recordings').doc(recId).set({
          id: recId,
          userId: 'emu_owner_c',
          organizationId: 'emu_conc_org',
          lifecycleId: lc,
          legalHold: false,
          status: 'completed',
        });

        await freezeRecordingLifecycleForDeletion({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actorId: orgAdmin.uid,
        });

        const init = await initializeDurablePurgeExecution({
          db,
          recordingId: recId,
          expectedLifecycleId: lc,
          actor: orgAdmin,
          authorizedMode: 'manual',
        });

        // Remove recordings/{recId} before concurrent race
        await db.collection('recordings').doc(recId).delete();
        const acqC = await acquirePurgeExecutionLease({
          db,
          recordingId: recId,
          actor: orgAdmin,
          workerId: 'emu_conc_worker_c',
        });
        const leaseC = {
          workerId: 'emu_conc_worker_c',
          leaseToken: acqC.lease.leaseToken,
          fencingGeneration: acqC.lease.fencingGeneration,
        };

        const holdSpy = instrumentDbForConcurrency(db, 'C:placeHold');
        const transSpy = instrumentDbForConcurrency(db, 'C:toPurging');

        const [holdSettled, transSettled] = await Promise.allSettled([
          placeLegalHoldTransactionally({
            db: holdSpy.db,
            recordingId: recId,
            expectedLifecycleId: lc,
            actor: orgAdmin,
            reason: 'Post-deletion concurrent hold',
          }),
          transitionDurablePurgeExecution({
            db: transSpy.db,
            recordingId: recId,
            executionId: init.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: 1,
            targetState: 'purging',
            actor: orgAdmin,
            lease: leaseC,
            manifest: VALID_SEALED_MANIFEST,
          }),
        ]);

        const [recSnap, holdSnap, execSnap, guardSnap, commitLockSnap] = await Promise.all([
          db.collection('recordings').doc(recId).get(),
          db.collection(RECORDING_LEGAL_HOLDS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc(recId).get(),
          db.collection(RECORDING_PURGE_COMMIT_LOCKS_COLLECTION).doc(recId).get(),
        ]);

        assert.equal(recSnap.exists, false);
        assert.equal(execSnap.exists, true);
        assert.equal(guardSnap.exists, true);
        assert.equal(commitLockSnap.exists, true);

        const holdData = holdSnap.exists ? holdSnap.data() : null;
        const execData = execSnap.data();
        const guardData = guardSnap.data();
        const commitLockData = commitLockSnap.data();

        assert.equal(isValidPurgeExecutionRecord(execData, recId), true);
        assert.equal(isValidPurgeGuardRecord(guardData, recId), true);
        assert.equal(isValidPurgeCommitLockRecord(commitLockData, recId), true);
        assert.equal(execData.lifecycleId, lc);
        assert.equal(guardData.lifecycleId, lc);
        assert.equal(commitLockData.lifecycleId, lc);
        assert.equal(execData.ownerUserId, 'emu_owner_c');
        assert.equal(execData.organizationId, 'emu_conc_org');
        assert.equal(execData.generation, guardData.generation);
        assert.notEqual(execData.state, 'purged');

        if (holdSettled.status === 'fulfilled') {
          console.log('    [Scenario C] Outcome A observed: Post-deletion hold committed first -> execution blocked_by_legal_hold');
          assert.equal(transSettled.status, 'fulfilled');
          assert.equal(transSettled.value.transitioned, false);
          assert.equal(transSettled.value.blockedByLegalHold, true);

          assert.equal(holdSnap.exists, true);
          assert.equal(isValidLegalHoldRecord(holdData, recId), true);
          assert.equal(holdData.held, true);
          assert.equal(holdData.lifecycleId, lc);
          assert.equal(holdData.ownerUserId, 'emu_owner_c');
          assert.equal(holdData.organizationId, 'emu_conc_org');

          assert.equal(execData.state, 'blocked_by_legal_hold');
          assert.equal(guardData.status, 'frozen');
          assert.equal(commitLockData.committedExecutionId, null);
          assert.equal(commitLockData.lastHoldGeneration, holdData.generation);

          await assert.rejects(
            () =>
              transitionDurablePurgeExecution({
                db,
                recordingId: recId,
                executionId: init.execution.executionId,
                expectedLifecycleId: lc,
                expectedGeneration: execData.generation,
                targetState: 'purged',
                actor: orgAdmin,
                manifest: VALID_SEALED_MANIFEST,
              }),
            (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_ACTIVE'
          );
        } else {
          console.log('    [Scenario C] Outcome B observed: Post-deletion frozen->purging committed first -> hold rejected with PURGE_ALREADY_COMMITTED');
          assert.equal(transSettled.status, 'fulfilled');
          assert.equal(transSettled.value.transitioned, true);
          assert.equal(execData.state, 'purging');
          assert.equal(guardData.status, 'purging');
          assert.equal(commitLockData.committedExecutionId, init.execution.executionId);
          assert.equal(commitLockData.committedExecutionGeneration, execData.generation);

          assert.equal(holdSettled.status, 'rejected');
          assert.ok(
            holdSettled.reason instanceof RetentionGovernanceError &&
              holdSettled.reason.code === 'PURGE_ALREADY_COMMITTED',
            `Expected RetentionGovernanceError(PURGE_ALREADY_COMMITTED), got: ${holdSettled.reason}`
          );
          assert.equal(!holdData || holdData.held === false, true);
        }
      } finally {
        await cleanupRecordingDocs(db, recId);
      }
    });

    console.log(`\nAll ${passed} Batch 4B.3b.2b Corrective Pass 3 Emulator Concurrency tests passed!`);
  } finally {
    await clearEmulatorDb().catch(() => {});
    emu.process.kill();
  }
  process.exit(0);
}

runConcurrencyEmulatorTests().catch((err) => {
  console.error('Batch 4B.3b.2b Corrective Pass 3 Emulator Concurrency suite failed:', err);
  process.exit(1);
});
