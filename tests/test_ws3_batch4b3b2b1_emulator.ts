/**
 * Batch 4B.3b.2b (Sub-batch 2b.1) — Real Local Firestore Emulator Suite
 *
 * Verifies durable purge execution persistence, guard synchronization, legal-hold blocking,
 * and survival after recording document deletion against 127.0.0.1:8088 (demo-echonote-test).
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

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

async function clearEmulatorDb() {
  await httpRequest({
    method: 'DELETE',
    path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
  });
}

const orgAdmin: RetentionActorContext = { uid: 'emu_admin', orgId: 'emu_org', orgRole: 'org_admin' };

async function runEmulatorTests() {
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
    const existingApp = admin.apps.find((a: any) => a?.name === 'batch4b3b2b1-emu');
    const emuApp =
      existingApp || admin.initializeApp({ projectId: DEMO_PROJECT_ID }, 'batch4b3b2b1-emu');
    const db = admin.firestore(emuApp);

    console.log('Running Batch 4B.3b.2b (2b.1) Real Firestore Emulator Suite...');

    await clearEmulatorDb();
    await test('1. Durable execution record survives recording deletion and transitions frozen -> purging -> purged', async () => {
      const lc = generateLifecycleId();
      await db.collection('recordings').doc('emu_rec_2b1').set({
        id: 'emu_rec_2b1',
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
        status: 'completed',
      });

      await freezeRecordingLifecycleForDeletion({
        db,
        recordingId: 'emu_rec_2b1',
        expectedLifecycleId: lc,
        actorId: 'emu_admin',
      });

      const init = await initializeDurablePurgeExecution({
        db,
        recordingId: 'emu_rec_2b1',
        expectedLifecycleId: lc,
        actor: orgAdmin,
        authorizedMode: 'manual',
      });
      assert.equal(init.created, true);
      assert.equal(init.execution.state, 'frozen');

      // Simulate recording document deletion in isolated emulator DB
      await db.collection('recordings').doc('emu_rec_2b1').delete();

      // Execution record & guard survive and can transition cleanly
      const execSnap = await db.collection(RECORDING_PURGE_EXECUTIONS_COLLECTION).doc('emu_rec_2b1').get();
      assert.equal(execSnap.exists, true);
      assert.equal(execSnap.data()?.lifecycleId, lc);

      const acq1 = await acquirePurgeExecutionLease({
        db,
        recordingId: 'emu_rec_2b1',
        actor: orgAdmin,
        workerId: 'emu_worker_2b1',
      });
      const lease1 = {
        workerId: 'emu_worker_2b1',
        leaseToken: acq1.lease.leaseToken,
        fencingGeneration: acq1.lease.fencingGeneration,
      };

      const purging = await transitionDurablePurgeExecution({
        db,
        recordingId: 'emu_rec_2b1',
        executionId: init.execution.executionId,
        expectedLifecycleId: lc,
        expectedGeneration: 1,
        targetState: 'purging',
        actor: orgAdmin,
        lease: lease1,
        manifest: {
          manifestId: 'emu_man_1',
          status: 'sealed',
          sealedAt: '2026-12-15T00:00:00.000Z',
          sealedBy: 'emu_admin',
        },
      });
      assert.equal(purging.execution.state, 'purging');
      assert.equal((await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc('emu_rec_2b1').get()).data()?.status, 'purging');

      const purged = await transitionDurablePurgeExecution({
        db,
        recordingId: 'emu_rec_2b1',
        executionId: init.execution.executionId,
        expectedLifecycleId: lc,
        expectedGeneration: 2,
        targetState: 'purged',
        actor: orgAdmin,
        lease: lease1,
      });
      assert.equal(purged.execution.state, 'purged');
      assert.equal((await db.collection(RECORDING_PURGE_GUARDS_COLLECTION).doc('emu_rec_2b1').get()).data()?.status, 'purged');
    });

    await test('2. Legal hold introduced after initialization blocks transition in real Firestore Emulator', async () => {
      const lc = generateLifecycleId();
      await db.collection('recordings').doc('emu_rec_lh').set({
        id: 'emu_rec_lh',
        userId: 'emu_user',
        organizationId: 'emu_org',
        lifecycleId: lc,
        legalHold: false,
      });
      await freezeRecordingLifecycleForDeletion({ db, recordingId: 'emu_rec_lh', actorId: 'emu_admin' });
      const init = await initializeDurablePurgeExecution({
        db,
        recordingId: 'emu_rec_lh',
        actor: orgAdmin,
        authorizedMode: 'manual',
      });
      const acqLh = await acquirePurgeExecutionLease({
        db,
        recordingId: 'emu_rec_lh',
        actor: orgAdmin,
        workerId: 'emu_worker_lh',
      });

      await db.collection('recordings').doc('emu_rec_lh').update({
        legalHold: true,
        legalHoldReason: 'Audit freeze',
      });

      const blocked = await transitionDurablePurgeExecution({
        db,
        recordingId: 'emu_rec_lh',
        executionId: init.execution.executionId,
        expectedLifecycleId: lc,
        expectedGeneration: 1,
        targetState: 'purging',
        actor: orgAdmin,
        lease: {
          workerId: 'emu_worker_lh',
          leaseToken: acqLh.lease.leaseToken,
          fencingGeneration: acqLh.lease.fencingGeneration,
        },
        manifest: { manifestId: 'emu_man_lh', status: 'sealed', sealedAt: '2026-12-15T00:00:00.000Z', sealedBy: 'emu_admin' },
      });
      assert.equal(blocked.blockedByLegalHold, true);
      assert.equal(blocked.execution.state, 'blocked_by_legal_hold');

      await assert.rejects(
        () =>
          transitionDurablePurgeExecution({
            db,
            recordingId: 'emu_rec_lh',
            executionId: init.execution.executionId,
            expectedLifecycleId: lc,
            expectedGeneration: 2,
            targetState: 'purging',
            actor: orgAdmin,
          }),
        (e: any) => e instanceof PurgeExecutionError && e.code === 'LEGAL_HOLD_ACTIVE'
      );
    });

    console.log(`\nAll ${passed} Batch 4B.3b.2b (2b.1) Emulator tests passed!`);
  } finally {
    await clearEmulatorDb().catch(() => {});
    emu.process.kill();
  }
  process.exit(0);
}

runEmulatorTests().catch((err) => {
  console.error('Batch 4B.3b.2b (2b.1) Emulator suite failed:', err);
  process.exit(1);
});
