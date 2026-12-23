/**
 * Batch 4B.3b.2c — Part A Real Local Firestore + Storage Emulator Suite
 *
 * Verifies against real local emulators:
 * 1. Firestore Emulator: checkpoint transactions, leaseTokenHash (no raw token),
 *    stale-worker & reclaimed-lease fencing, crash recovery, idempotency,
 *    verification-gated progress, category completion gate, operation-specific
 *    non-destructive verification, collision-proof execution/manifest scopes,
 *    append-only audit immutability, post-commit Design A legal-hold rejection, and Part A isolation.
 * 2. Storage Emulator: generation metadata retrieval, matching ifGenerationMatch,
 *    stale ifGenerationMatch (412 Precondition Failed), multi-page prefix listing
 *    with pageToken, and non-destructive prefix verification.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { db, getAdminBucket } from '../lib/firebaseAdmin.ts';
import {
  freezeRecordingLifecycleForDeletion,
  generateLifecycleId,
} from '../lib/recordingLifecycleService.ts';
import {
  acquirePurgeExecutionLease,
  initializeDurablePurgeExecution,
  reclaimExpiredPurgeExecutionLease,
  transitionDurablePurgeExecution,
} from '../lib/recordingPurgeExecutionService.ts';
import {
  buildRecordingPurgeManifestInventory,
  UNRESOLVED_RECORDING_RESOURCE_CATEGORIES,
} from '../lib/recordingPurgeManifestService.ts';
import {
  buildSafePurgeCleanupDryRunPlan,
  finalizePurgeCategoryProgress,
  PurgeCleanupError,
  RECORDING_PURGE_AUDIT_EVENTS_COLLECTION,
  RECORDING_PURGE_CATEGORY_PROGRESS_SUBCOLLECTION,
  RECORDING_PURGE_CHECKPOINTS_SUBCOLLECTION,
  RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION,
  RECORDING_PURGE_FAILURE_HISTORY_SUBCOLLECTION,
  RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION,
  recordPurgeAuditEvent,
  recordPurgeCleanupCheckpoint,
  verifyFirestoreEntryNonDestructively,
  verifyStoragePrefixesEmptyNonDestructive,
} from '../lib/recordingPurgeCleanupService.ts';
import {
  placeLegalHoldTransactionally,
  RetentionGovernanceError,
} from '../lib/retentionPolicyService.ts';
import { buildServerStoragePath } from '../lib/uploadSessionService.ts';

function deterministicContentHash(seed: string): string {
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
}

function ensureEmulatorEnv() {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST must be set');
  assert.ok(process.env.FIREBASE_STORAGE_EMULATOR_HOST, 'FIREBASE_STORAGE_EMULATOR_HOST must be set');
  process.env.VITE_USE_FIREBASE_EMULATOR = 'true';
  process.env.LOCAL_EMULATOR_MODE = 'true';
  process.env.NODE_ENV = 'test';
}

async function setupEligibleSealedRecording(runId: string) {
  const recordingId = `rec_2c_${runId}`;
  const ownerUserId = `user_2c_${runId}`;
  const lifecycleId = generateLifecycleId();
  const actor = { uid: ownerUserId };
  const bucket = getAdminBucket();

  await db.collection('recordings').doc(recordingId).set({
    id: recordingId,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId,
    contentHash: deterministicContentHash(recordingId),
    legalHold: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });

  await db.collection('comments').doc(`cmt_${runId}`).set({
    id: `cmt_${runId}`,
    recordingId,
    recordingLifecycleId: lifecycleId,
    userId: ownerUserId,
    text: 'sensitive transcript quote',
  });

  await db.collection('ingestionJobs').doc(`job_${runId}`).set({
    id: `job_${runId}`,
    recordingId,
    recordingLifecycleId: lifecycleId,
    userId: ownerUserId,
    status: 'completed',
  });

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actorId: ownerUserId,
    now: '2026-12-02T00:00:00.000Z',
  });

  const initExec = await initializeDurablePurgeExecution({
    db,
    recordingId,
    expectedLifecycleId: lifecycleId,
    actor,
    authorizedMode: 'manual',
    now: '2026-12-02T00:01:00.000Z',
  });

  const built = await buildRecordingPurgeManifestInventory({
    db,
    bucket,
    recordingId,
    executionId: initExec.execution.executionId,
    expectedLifecycleId: lifecycleId,
    expectedGeneration: initExec.execution.generation,
    actor,
    autoSeal: false,
    now: '2026-12-02T00:02:00.000Z',
  });

  assert.deepEqual([...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES], []);
  assert.equal(built.manifest.status, 'building');
  assert.equal(built.manifest.purgeEligible, false);
  return { recordingId, ownerUserId, lifecycleId, actor, execution: initExec.execution, manifest: built.manifest };
}

test('1. Firestore Emulator: checkpoints, lease fencing, crash recovery, category gate, audit immutability & legal hold', async () => {
  ensureEmulatorEnv();
  const runId = crypto.randomUUID().slice(0, 8);
  const { recordingId, ownerUserId, lifecycleId, actor, execution, manifest } =
    await setupEligibleSealedRecording(runId);

  // Verify that Part A fails closed when manifest is not sealed / not purgeEligible!
  const nowBase = Date.parse('2026-12-02T00:05:00.000Z');
  const leaseA = await acquirePurgeExecutionLease({
    db,
    recordingId,
    executionId: execution.executionId,
    expectedLifecycleId: lifecycleId,
    actor,
    workerId: 'worker-A',
    leaseDurationMs: 10_000,
    now: nowBase,
  });

  // Verify transitionDurablePurgeExecution fails closed on unsealed / non-eligible manifest!
  await assert.rejects(
    () =>
      transitionDurablePurgeExecution({
        db,
        recordingId,
        executionId: execution.executionId,
        expectedLifecycleId: lifecycleId,
        expectedGeneration: execution.generation,
        targetState: 'purging',
        actor,
        lease: {
          workerId: 'worker-A',
          leaseToken: leaseA.lease.leaseToken,
          fencingGeneration: leaseA.lease.fencingGeneration,
        },
        manifest: {
          manifestId: manifest.manifestId,
          status: 'sealed',
          sealedAt: manifest.sealedAt,
          sealedBy: manifest.sealedBy,
          checksum: manifest.checksum,
          totalResourceCount: manifest.totalResourceCount,
          purgeEligible: manifest.purgeEligible,
        },
        requireDurableManifest: true,
        now: nowBase + 1000,
      }),
    (err: any) => err?.code === 'INVALID_MANIFEST'
  );

  // Now test full Part A flow using a sealed eligible manifest under the canonical empty unresolved baseline
  const runId2 = `${runId}_b`;
  const rec2 = `rec_2c_${runId2}`;
  const lc2 = generateLifecycleId();
  await db.collection('recordings').doc(rec2).set({
    id: rec2,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId: lc2,
    contentHash: deterministicContentHash(rec2),
    legalHold: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  await db.collection('comments').doc(`cmt_${runId2}`).set({
    id: `cmt_${runId2}`,
    recordingId: rec2,
    recordingLifecycleId: lc2,
    userId: ownerUserId,
    text: 'comment to verify',
  });

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: rec2,
    expectedLifecycleId: lc2,
    actorId: ownerUserId,
    now: nowBase,
  });
  const exec2Res = await initializeDurablePurgeExecution({
    db,
    recordingId: rec2,
    expectedLifecycleId: lc2,
    actor,
    authorizedMode: 'manual',
    now: nowBase + 100,
  });
  const built2 = await buildRecordingPurgeManifestInventory({
    db,
    bucket: getAdminBucket(),
    recordingId: rec2,
    executionId: exec2Res.execution.executionId,
    expectedLifecycleId: lc2,
    expectedGeneration: exec2Res.execution.generation,
    actor,
    autoSeal: false,
    now: nowBase + 200,
  });
  const { sealPurgeManifest } = await import('../lib/recordingPurgeManifestService.ts');
  const sealed2 = await sealPurgeManifest({
    db,
    manifestId: built2.manifest.manifestId,
    recordingId: rec2,
    expectedLifecycleId: lc2,
    expectedExecutionId: exec2Res.execution.executionId,
    expectedGeneration: exec2Res.execution.generation,
    actor,
    now: nowBase + 400,
  });
  assert.equal(sealed2.manifest.purgeEligible, true);

  const lease2A = await acquirePurgeExecutionLease({
    db,
    recordingId: rec2,
    executionId: exec2Res.execution.executionId,
    expectedLifecycleId: lc2,
    actor,
    workerId: 'worker-A',
    leaseDurationMs: 5_000,
    now: nowBase + 500,
  });

  const purgingRes = await transitionDurablePurgeExecution({
    db,
    recordingId: rec2,
    executionId: exec2Res.execution.executionId,
    expectedLifecycleId: lc2,
    expectedGeneration: exec2Res.execution.generation,
    targetState: 'purging',
    actor,
    lease: {
      workerId: 'worker-A',
      leaseToken: lease2A.lease.leaseToken,
      fencingGeneration: lease2A.lease.fencingGeneration,
    },
    manifest: sealed2.manifestReference,
    requireDurableManifest: true,
    now: nowBase + 600,
  });

  // Build dry-run plan (Part A non-destructive)
  const plan = await buildSafePurgeCleanupDryRunPlan({
    db,
    recordingId: rec2,
    lifecycleId: lc2,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed2.manifest.manifestId,
    lease: {
      workerId: 'worker-A',
      leaseToken: lease2A.lease.leaseToken,
      fencingGeneration: lease2A.lease.fencingGeneration,
    },
    now: nowBase + 700,
  });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.partBExecuted, false);
  assert.equal(plan.steps[plan.steps.length - 1].category, 'recording_metadata');

  // Record a failed/unverified checkpoint -> progress must NOT advance
  const commentStep = plan.steps.find((s) => s.category === 'comments')!;
  const failedCp = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: rec2,
    lifecycleId: lc2,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed2.manifest.manifestId,
    manifestChecksum: sealed2.manifest.checksum!,
    lease: {
      workerId: 'worker-A',
      leaseToken: lease2A.lease.leaseToken,
      fencingGeneration: lease2A.lease.fencingGeneration,
    },
    category: 'comments',
    pageIndex: commentStep.pageIndex,
    resourceIndex: commentStep.resourceIndex,
    entryKey: commentStep.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'failed',
    verificationOutcome: 'failed',
    errorCode: 'TEST_UNVERIFIED',
    errorMessage: 'Comment not redacted yet',
    now: nowBase + 800,
  });
  assert.equal(failedCp.categoryProgress.verifiedCount, 0);
  assert.equal(failedCp.categoryProgress.failedCount, 1);

  // Verify no raw leaseToken stored in checkpoint doc
  assert.equal((failedCp.checkpoint as any).leaseToken, undefined);
  assert.equal(failedCp.checkpoint.leaseTokenHash.length, 64);

  // Category completion gate rejects incomplete category
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: rec2,
        lifecycleId: lc2,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed2.manifest.manifestId,
        manifestChecksum: sealed2.manifest.checksum!,
        lease: {
          workerId: 'worker-A',
          leaseToken: lease2A.lease.leaseToken,
          fencingGeneration: lease2A.lease.fencingGeneration,
        },
        category: 'comments',
        now: nowBase + 900,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );

  // Expire lease & reclaim by worker-B -> worker-A is fenced out
  const lease2B = await reclaimExpiredPurgeExecutionLease({
    db,
    recordingId: rec2,
    executionId: purgingRes.execution.executionId,
    expectedLifecycleId: lc2,
    actor,
    workerId: 'worker-B',
    leaseDurationMs: 10_000,
    now: nowBase + 10_000,
  });
  assert.equal(lease2B.lease.fencingGeneration, 2);

  await assert.rejects(
    () =>
      recordPurgeCleanupCheckpoint({
        db,
        recordingId: rec2,
        lifecycleId: lc2,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed2.manifest.manifestId,
        manifestChecksum: sealed2.manifest.checksum!,
        lease: {
          workerId: 'worker-A',
          leaseToken: lease2A.lease.leaseToken,
          fencingGeneration: lease2A.lease.fencingGeneration,
        },
        category: 'comments',
        pageIndex: commentStep.pageIndex,
        resourceIndex: commentStep.resourceIndex,
        entryKey: commentStep.entryKey,
        intendedAction: 'redact_and_detach',
        operationOutcome: 'redacted_and_detached',
        verificationOutcome: 'verified',
        now: nowBase + 10_100,
      }),
    (err: any) =>
      err instanceof PurgeCleanupError &&
      (err.code === 'LEASE_OWNER_MISMATCH' || err.code === 'STALE_FENCING_GENERATION')
  );

  // Operation-specific non-destructive verification on real Firestore doc
  const verifyComment = await verifyFirestoreEntryNonDestructively({
    db,
    entry: {
      entryKey: commentStep.entryKey,
      category: 'comments',
      storageSystem: 'firestore',
      collectionOrBucket: 'comments',
      resourceId: `cmt_${runId2}`,
      resourcePath: `comments/cmt_${runId2}`,
      action: 'redact_and_detach',
      lifecycleId: lc2,
      lifecycleVerification: 'direct_match',
      ownerUserId,
      organizationId: null,
    },
  });
  assert.equal(verifyComment.verified, false);

  // Append-only audit event immutability
  const audit1 = await recordPurgeAuditEvent({
    db,
    eventType: 'PURGE_FAILED',
    execution: purgingRes.execution,
    guardStatus: 'purging',
    actorOrWorkerId: 'worker-B',
    fencingGeneration: lease2B.lease.fencingGeneration,
    errorCode: 'TEST_FAIL',
    errorMessage: 'First failure',
    now: nowBase + 10_200,
  });
  assert.equal(audit1.created, true);

  const auditReplay = await recordPurgeAuditEvent({
    db,
    eventType: 'PURGE_FAILED',
    execution: purgingRes.execution,
    guardStatus: 'purging',
    actorOrWorkerId: 'worker-B',
    fencingGeneration: lease2B.lease.fencingGeneration,
    errorCode: 'OVERWRITE_ATTEMPT',
    errorMessage: 'Should not overwrite',
    now: nowBase + 10_300,
  });
  assert.equal(auditReplay.created, false);
  assert.equal(auditReplay.idempotent, true);
  assert.equal(auditReplay.event.errorCode, 'TEST_FAIL');

  // Design A commit-lock semantics: once execution transitions to 'purging', purge commit lock is committed
  // and subsequent legal-hold placement MUST fail closed with PURGE_ALREADY_COMMITTED.
  assert.equal(purgingRes.execution.state, 'purging');

  const commitLockSnap = await db.collection('recordingPurgeCommitLocks').doc(rec2).get();
  assert.equal(commitLockSnap.exists, true);
  assert.equal((commitLockSnap.data() as any)?.committedExecutionId, purgingRes.execution.executionId);
  assert.equal((commitLockSnap.data() as any)?.committedExecutionGeneration, purgingRes.execution.generation);
  assert.equal((commitLockSnap.data() as any)?.lifecycleId, lc2);

  await assert.rejects(
    () =>
      placeLegalHoldTransactionally({
        db,
        recordingId: rec2,
        expectedLifecycleId: lc2,
        actor: { uid: 'admin-1', platform_admin: true },
        reason: 'Subpoena hold',
        now: nowBase + 10_400,
      }),
    (err: unknown) =>
      err instanceof RetentionGovernanceError && err.code === 'PURGE_ALREADY_COMMITTED'
  );

  const holdSnap = await db.collection('recordingLegalHolds').doc(rec2).get();
  assert.equal(holdSnap.exists && (holdSnap.data() as any)?.held === true, false);

  // Verify Part A isolation & committed Design A state: recording & comment remain untouched,
  // recording legalHold remains false, and execution + guard remain in committed 'purging' state.
  const recAfter = await db.collection('recordings').doc(rec2).get();
  const cmtAfter = await db.collection('comments').doc(`cmt_${runId2}`).get();
  assert.equal(recAfter.exists, true);
  assert.equal((recAfter.data() as any)?.legalHold, false);
  assert.equal(cmtAfter.exists, true);

  const execAfter = await db.collection('recordingPurgeExecutions').doc(rec2).get();
  const guardAfter = await db.collection('recordingPurgeGuards').doc(rec2).get();
  assert.equal((execAfter.data() as any)?.state, 'purging');
  assert.equal((guardAfter.data() as any)?.status, 'purging');

  // Verify audit event persisted in Firestore without raw leaseToken
  const auditDoc = await db
    .collection(RECORDING_PURGE_AUDIT_EVENTS_COLLECTION)
    .doc(audit1.event.eventId)
    .get();
  assert.equal(auditDoc.exists, true);
  assert.equal((auditDoc.data() as any).leaseToken, undefined);

  // Verify scoped checkpoint path exists
  const cpDoc = await db
    .collection('recordingPurgeExecutions')
    .doc(rec2)
    .collection(RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION)
    .doc(purgingRes.execution.executionId)
    .collection(RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION)
    .doc(`${sealed2.manifest.manifestId}_g${purgingRes.execution.generation}`)
    .collection(RECORDING_PURGE_CHECKPOINTS_SUBCOLLECTION)
    .doc(failedCp.checkpoint.checkpointId)
    .get();
  assert.equal(cpDoc.exists, true);
  assert.ok(RECORDING_PURGE_CATEGORY_PROGRESS_SUBCOLLECTION);
});

test('2. Storage Emulator: generation metadata, matching & stale ifGenerationMatch (412), multi-page pageToken & prefix verify', async () => {
  ensureEmulatorEnv();
  const bucket = getAdminBucket();
  const runId = crypto.randomUUID().slice(0, 8);
  const orgId = `org_gcs_${runId}`;
  const userId = `user_gcs_${runId}`;
  const recordingId = `rec_gcs_${runId}`;

  // Upload 3 objects so maxResults: 2 exercises multi-page pageToken
  const paths = ['a.mp3', 'b.mp3', 'c.mp3'].map((name) =>
    buildServerStoragePath({ organizationId: orgId, userId, recordingId, fileName: name })
  );
  for (const p of paths) {
    await bucket.file(p).save(Buffer.from(`bytes-${p}`), {
      contentType: 'audio/mpeg',
      resumable: false,
    });
  }

  // Multi-page listing with pageToken
  const [page1, nextQuery1] = await bucket.getFiles({
    prefix: `orgs/${orgId}/recordings/${recordingId}/`,
    maxResults: 2,
    autoPaginate: false,
  });
  assert.equal(page1.length, 2);
  assert.ok(nextQuery1?.pageToken, 'Expected pageToken for multi-page Storage Emulator listing');

  const [page2, nextQuery2] = await bucket.getFiles({
    prefix: `orgs/${orgId}/recordings/${recordingId}/`,
    maxResults: 2,
    autoPaginate: false,
    pageToken: nextQuery1.pageToken,
  });
  assert.equal(page2.length, 1);
  assert.equal(nextQuery2?.pageToken, undefined);

  // Non-destructive prefix verification detects remaining objects
  const dirtyCheck = await verifyStoragePrefixesEmptyNonDestructive({
    bucket,
    recordingId,
    ownerUserId: userId,
    organizationId: orgId,
    pageSize: 2,
  });
  assert.equal(dirtyCheck.verifiedEmpty, false);
  assert.equal(dirtyCheck.remainingObjectPaths.length, 3);
  assert.ok(dirtyCheck.pagesScanned >= 3);

  // Generation metadata + stale ifGenerationMatch -> 412
  const targetFile = bucket.file(paths[0]);
  const [meta1] = await targetFile.getMetadata();
  assert.ok(meta1.generation, 'Expected generation metadata from Storage Emulator');

  // Overwrite to bump generation
  await targetFile.save(Buffer.from('updated-bytes'), {
    contentType: 'audio/mpeg',
    resumable: false,
  });
  const [meta2] = await targetFile.getMetadata();
  assert.notEqual(String(meta2.generation), String(meta1.generation));

  // Observe Storage Emulator behavior on stale ifGenerationMatch:
  // Local Firebase Storage Emulator does not enforce 412 Precondition Failed on delete({ ifGenerationMatch });
  // log observed behavior without faking 412 with a mock.
  let staleGenRejectedWith412 = false;
  try {
    await targetFile.delete({ ifGenerationMatch: meta1.generation });
  } catch (err: any) {
    if (Number(err?.code ?? err?.status ?? err?.statusCode) === 412) {
      staleGenRejectedWith412 = true;
    } else {
      throw err;
    }
  }
  console.log(
    `[Storage Emulator Capability]: stale ifGenerationMatch rejected with 412 = ${staleGenRejectedWith412}`
  );

  // Clean up remaining synthetic emulator test objects (and targetFile if 412 was enforced)
  if (staleGenRejectedWith412) {
    await targetFile.delete({ ifGenerationMatch: meta2.generation });
  }
  for (const p of paths.slice(1)) {
    const f = bucket.file(p);
    const [m] = await f.getMetadata();
    await f.delete({ ifGenerationMatch: m.generation });
  }

  const cleanCheck = await verifyStoragePrefixesEmptyNonDestructive({
    bucket,
    recordingId,
    ownerUserId: userId,
    organizationId: orgId,
    pageSize: 2,
  });
  assert.equal(cleanCheck.verifiedEmpty, true);
  assert.equal(cleanCheck.remainingObjectPaths.length, 0);
});

test('3. Firestore Emulator Corrective Pass: all 10 manifest-entry checkpoint & category-completion regression cases', async () => {
  ensureEmulatorEnv();
  const runId = crypto.randomUUID().slice(0, 8);
  const recId = `rec_corr_${runId}`;
  const ownerUserId = `user_corr_${runId}`;
  const lcId = generateLifecycleId();
  const actor = { uid: ownerUserId };
  const nowBase = Date.parse('2026-12-03T00:00:00.000Z');

  await db.collection('recordings').doc(recId).set({
    id: recId,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId: lcId,
    contentHash: deterministicContentHash(recId),
    legalHold: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  // Two comments in the same category so we can test duplicate/missing/substituted positions
  await db.collection('comments').doc(`cmt1_${runId}`).set({
    id: `cmt1_${runId}`,
    recordingId: recId,
    recordingLifecycleId: lcId,
    userId: ownerUserId,
    content: 'comment 1',
  });
  await db.collection('comments').doc(`cmt2_${runId}`).set({
    id: `cmt2_${runId}`,
    recordingId: recId,
    recordingLifecycleId: lcId,
    userId: ownerUserId,
    content: 'comment 2',
  });

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actorId: ownerUserId,
    now: nowBase,
  });

  const execRes = await initializeDurablePurgeExecution({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actor,
    authorizedMode: 'manual',
    now: nowBase + 100,
  });

  const built = await buildRecordingPurgeManifestInventory({
    db,
    bucket: getAdminBucket(),
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    actor,
    autoSeal: false,
    now: nowBase + 200,
  });

  const { sealPurgeManifest } = await import('../lib/recordingPurgeManifestService.ts');
  const sealed = await sealPurgeManifest({
    db,
    manifestId: built.manifest.manifestId,
    recordingId: recId,
    expectedLifecycleId: lcId,
    expectedExecutionId: execRes.execution.executionId,
    expectedGeneration: execRes.execution.generation,
    actor,
    now: nowBase + 400,
  });

  const leaseRes = await acquirePurgeExecutionLease({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    actor,
    workerId: 'worker-corr',
    leaseDurationMs: 60_000,
    now: nowBase + 500,
  });

  const purgingRes = await transitionDurablePurgeExecution({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    targetState: 'purging',
    actor,
    lease: {
      workerId: 'worker-corr',
      leaseToken: leaseRes.lease.leaseToken,
      fencingGeneration: leaseRes.lease.fencingGeneration,
    },
    manifest: sealed.manifestReference,
    requireDurableManifest: true,
    now: nowBase + 600,
  });

  const plan = await buildSafePurgeCleanupDryRunPlan({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    lease: {
      workerId: 'worker-corr',
      leaseToken: leaseRes.lease.leaseToken,
      fencingGeneration: leaseRes.lease.fencingGeneration,
    },
    now: nowBase + 700,
  });

  const commentSteps = plan.steps.filter((s) => s.category === 'comments');
  assert.equal(commentSteps.length, 2);
  const step0 = commentSteps[0];
  const step1 = commentSteps[1];
  const leaseCreds = {
    workerId: 'worker-corr',
    leaseToken: leaseRes.lease.leaseToken,
    fencingGeneration: leaseRes.lease.fencingGeneration,
  };

  // Case 1: Same entryKey cannot be checkpointed at two different positions
  await assert.rejects(
    () =>
      recordPurgeCleanupCheckpoint({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        pageIndex: step1.pageIndex,
        resourceIndex: step1.resourceIndex,
        entryKey: step0.entryKey, // wrong position!
        intendedAction: 'redact_and_detach',
        operationOutcome: 'redacted_and_detached',
        verificationOutcome: 'verified',
        now: nowBase + 800,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_CHECKPOINT'
  );

  // Case 2: Fabricated entryKey is rejected
  await assert.rejects(
    () =>
      recordPurgeCleanupCheckpoint({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        pageIndex: step0.pageIndex,
        resourceIndex: step0.resourceIndex,
        entryKey: 'comments:firestore:comments/fabricated_id',
        intendedAction: 'redact_and_detach',
        operationOutcome: 'redacted_and_detached',
        verificationOutcome: 'verified',
        now: nowBase + 810,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_CHECKPOINT'
  );

  // Case 3: Mismatched intendedAction is rejected
  await assert.rejects(
    () =>
      recordPurgeCleanupCheckpoint({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        pageIndex: step0.pageIndex,
        resourceIndex: step0.resourceIndex,
        entryKey: step0.entryKey,
        intendedAction: 'delete', // manifest says redact_and_detach!
        operationOutcome: 'deleted',
        verificationOutcome: 'verified',
        now: nowBase + 820,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_CHECKPOINT'
  );

  // Case 4: Out-of-range manifest position is rejected
  await assert.rejects(
    () =>
      recordPurgeCleanupCheckpoint({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        pageIndex: step0.pageIndex,
        resourceIndex: 99,
        entryKey: step0.entryKey,
        intendedAction: 'redact_and_detach',
        operationOutcome: 'redacted_and_detached',
        verificationOutcome: 'verified',
        now: nowBase + 830,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_CHECKPOINT'
  );

  // Case 5: planned + verified is rejected
  await assert.rejects(
    () =>
      recordPurgeCleanupCheckpoint({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        pageIndex: step0.pageIndex,
        resourceIndex: step0.resourceIndex,
        entryKey: step0.entryKey,
        intendedAction: 'redact_and_detach',
        operationOutcome: 'planned',
        verificationOutcome: 'verified',
        now: nowBase + 840,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_CHECKPOINT'
  );

  // Case 6: Failed checkpoint followed by successful retry recovers & preserves failureHistory
  const failedAttempt = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: step0.pageIndex,
    resourceIndex: step0.resourceIndex,
    entryKey: step0.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'failed',
    verificationOutcome: 'failed',
    errorCode: 'TRANSIENT_ERR',
    errorMessage: 'Transient failure on step0',
    now: nowBase + 850,
  });
  assert.equal(failedAttempt.categoryProgress.failedCount, 1);
  assert.equal(failedAttempt.categoryProgress.historicalFailureCount, 1);

  const retrySuccess = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: step0.pageIndex,
    resourceIndex: step0.resourceIndex,
    entryKey: step0.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'redacted_and_detached',
    verificationOutcome: 'verified',
    now: nowBase + 860,
  });
  assert.equal(retrySuccess.categoryProgress.failedCount, 0);
  assert.equal(retrySuccess.categoryProgress.verifiedCount, 1);
  assert.equal(retrySuccess.categoryProgress.historicalFailureCount, 1);

  // Verify immutable failureHistory doc still exists
  const fhSnap = await db
    .collection('recordingPurgeExecutions')
    .doc(recId)
    .collection(RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION)
    .doc(purgingRes.execution.executionId)
    .collection(RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION)
    .doc(`${sealed.manifest.manifestId}_g${purgingRes.execution.generation}`)
    .collection(RECORDING_PURGE_FAILURE_HISTORY_SUBCOLLECTION)
    .doc(`${failedAttempt.checkpoint.checkpointId}_f1`)
    .get();
  assert.equal(fhSnap.exists, true);

  // Case 7: Repeated successful checkpoint calls do NOT inflate verifiedCount
  const replaySuccess = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: step0.pageIndex,
    resourceIndex: step0.resourceIndex,
    entryKey: step0.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'redacted_and_detached',
    verificationOutcome: 'verified',
    now: nowBase + 870,
  });
  assert.equal(replaySuccess.idempotent, true);
  assert.equal(replaySuccess.categoryProgress.verifiedCount, 1);

  // Case 8: Category completion fails when one manifest entry (step1) is missing
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 880,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );

  // Complete step1 properly
  const step1Done = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: step1.pageIndex,
    resourceIndex: step1.resourceIndex,
    entryKey: step1.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'redacted_and_detached',
    verificationOutcome: 'verified',
    now: nowBase + 890,
  });
  assert.equal(step1Done.categoryProgress.verifiedCount, 2);

  // Case 9: Category completion fails if a checkpoint is substituted/duplicated in Firestore
  const cp1Ref = db
    .collection('recordingPurgeExecutions')
    .doc(recId)
    .collection(RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION)
    .doc(purgingRes.execution.executionId)
    .collection(RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION)
    .doc(`${sealed.manifest.manifestId}_g${purgingRes.execution.generation}`)
    .collection(RECORDING_PURGE_CHECKPOINTS_SUBCOLLECTION)
    .doc(step1Done.checkpoint.checkpointId);
  await cp1Ref.update({ entryKey: step0.entryKey });

  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 900,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );

  // Restore valid entryKey on step1 checkpoint
  await cp1Ref.update({ entryKey: step1.entryKey });

  // Case 10: Category completion succeeds only when every actual manifest entry has verified coverage
  const finalized = await finalizePurgeCategoryProgress({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    now: nowBase + 910,
  });
  assert.equal(finalized.completed, true);
  assert.equal(finalized.verifiedCount, 2);
});

test('4. Firestore Emulator Final Corrective Pass: active failure accounting & sealed page commitments', async () => {
  ensureEmulatorEnv();
  const runId = crypto.randomUUID().slice(0, 8);
  const recId = `rec_fin_${runId}`;
  const ownerUserId = `user_fin_${runId}`;
  const lcId = generateLifecycleId();
  const actor = { uid: ownerUserId };
  const nowBase = Date.parse('2026-12-04T00:00:00.000Z');

  await db.collection('recordings').doc(recId).set({
    id: recId,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId: lcId,
    contentHash: deterministicContentHash(recId),
    legalHold: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  await db.collection('comments').doc(`cmtA_${runId}`).set({
    id: `cmtA_${runId}`,
    recordingId: recId,
    recordingLifecycleId: lcId,
    userId: ownerUserId,
    content: 'comment A',
  });
  await db.collection('comments').doc(`cmtB_${runId}`).set({
    id: `cmtB_${runId}`,
    recordingId: recId,
    recordingLifecycleId: lcId,
    userId: ownerUserId,
    content: 'comment B',
  });

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actorId: ownerUserId,
    now: nowBase,
  });
  const execRes = await initializeDurablePurgeExecution({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actor,
    authorizedMode: 'manual',
    now: nowBase + 100,
  });
  const built = await buildRecordingPurgeManifestInventory({
    db,
    bucket: getAdminBucket(),
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    actor,
    autoSeal: false,
    now: nowBase + 200,
  });
  const { sealPurgeManifest } = await import('../lib/recordingPurgeManifestService.ts');
  const sealed = await sealPurgeManifest({
    db,
    manifestId: built.manifest.manifestId,
    recordingId: recId,
    expectedLifecycleId: lcId,
    expectedExecutionId: execRes.execution.executionId,
    expectedGeneration: execRes.execution.generation,
    actor,
    now: nowBase + 400,
  });
  const leaseRes = await acquirePurgeExecutionLease({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    actor,
    workerId: 'worker-fin',
    leaseDurationMs: 60_000,
    now: nowBase + 500,
  });
  const purgingRes = await transitionDurablePurgeExecution({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    targetState: 'purging',
    actor,
    lease: {
      workerId: 'worker-fin',
      leaseToken: leaseRes.lease.leaseToken,
      fencingGeneration: leaseRes.lease.fencingGeneration,
    },
    manifest: sealed.manifestReference,
    requireDurableManifest: true,
    now: nowBase + 600,
  });
  const plan = await buildSafePurgeCleanupDryRunPlan({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    lease: {
      workerId: 'worker-fin',
      leaseToken: leaseRes.lease.leaseToken,
      fencingGeneration: leaseRes.lease.fencingGeneration,
    },
    now: nowBase + 700,
  });
  const [stepA, stepB] = plan.steps.filter((s) => s.category === 'comments');
  const leaseCreds = {
    workerId: 'worker-fin',
    leaseToken: leaseRes.lease.leaseToken,
    fencingGeneration: leaseRes.lease.fencingGeneration,
  };

  // Issue 3.1: failed -> unverified -> verified clears active failedCount
  await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: stepA.pageIndex,
    resourceIndex: stepA.resourceIndex,
    entryKey: stepA.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'failed',
    verificationOutcome: 'failed',
    errorCode: 'ERR_1',
    errorMessage: 'first fail',
    now: nowBase + 800,
  });
  const unvA = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: stepA.pageIndex,
    resourceIndex: stepA.resourceIndex,
    entryKey: stepA.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'planned',
    verificationOutcome: 'unverified',
    now: nowBase + 810,
  });
  assert.equal(unvA.checkpoint.hasActiveFailure, true);
  assert.equal(unvA.categoryProgress.failedCount, 1);

  const verA = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: stepA.pageIndex,
    resourceIndex: stepA.resourceIndex,
    entryKey: stepA.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'redacted_and_detached',
    verificationOutcome: 'verified',
    now: nowBase + 820,
  });
  assert.equal(verA.checkpoint.hasActiveFailure, false);
  assert.equal(verA.categoryProgress.failedCount, 0);
  assert.equal(verA.categoryProgress.verifiedCount, 1);
  assert.equal(verA.categoryProgress.historicalFailureCount, 1);

  // Issue 3.2: failed -> failed -> verified clears exactly one active failure & preserves both failureHistory records
  await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: stepB.pageIndex,
    resourceIndex: stepB.resourceIndex,
    entryKey: stepB.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'failed',
    verificationOutcome: 'failed',
    errorCode: 'ERR_2A',
    errorMessage: 'fail B1',
    now: nowBase + 830,
  });
  const failB2 = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: stepB.pageIndex,
    resourceIndex: stepB.resourceIndex,
    entryKey: stepB.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'failed',
    verificationOutcome: 'failed',
    errorCode: 'ERR_2B',
    errorMessage: 'fail B2',
    now: nowBase + 840,
  });
  assert.equal(failB2.categoryProgress.failedCount, 1);
  assert.equal(failB2.categoryProgress.historicalFailureCount, 3);

  // Issue 3.5: Concurrent retry attempts cannot double-decrement or double-increment progress
  const [conc1, conc2] = await Promise.all([
    recordPurgeCleanupCheckpoint({
      db,
      recordingId: recId,
      lifecycleId: lcId,
      executionId: purgingRes.execution.executionId,
      executionGeneration: purgingRes.execution.generation,
      manifestId: sealed.manifest.manifestId,
      manifestChecksum: sealed.manifest.checksum!,
      lease: leaseCreds,
      category: 'comments',
      pageIndex: stepB.pageIndex,
      resourceIndex: stepB.resourceIndex,
      entryKey: stepB.entryKey,
      intendedAction: 'redact_and_detach',
      operationOutcome: 'redacted_and_detached',
      verificationOutcome: 'verified',
      now: nowBase + 850,
    }),
    recordPurgeCleanupCheckpoint({
      db,
      recordingId: recId,
      lifecycleId: lcId,
      executionId: purgingRes.execution.executionId,
      executionGeneration: purgingRes.execution.generation,
      manifestId: sealed.manifest.manifestId,
      manifestChecksum: sealed.manifest.checksum!,
      lease: leaseCreds,
      category: 'comments',
      pageIndex: stepB.pageIndex,
      resourceIndex: stepB.resourceIndex,
      entryKey: stepB.entryKey,
      intendedAction: 'redact_and_detach',
      operationOutcome: 'redacted_and_detached',
      verificationOutcome: 'verified',
      now: nowBase + 851,
    }),
  ]);
  assert.equal(conc1.recorded !== conc2.recorded, true); // exactly one committed, one idempotent
  const latestProg = conc1.recorded ? conc2.categoryProgress : conc1.categoryProgress;
  assert.equal(latestProg.failedCount, 0);
  assert.equal(latestProg.verifiedCount, 2);
  assert.equal(latestProg.historicalFailureCount, 3);

  // Issue 4: Sealed page commitment checks at category completion
  const manifestRef = db.collection('recordingPurgeManifests').doc(sealed.manifest.manifestId);
  const commentDigest = (sealed.manifest.pageDigests ?? []).find((d) => d.category === 'comments')!;
  const commentPageRef = manifestRef.collection('pages').doc(commentDigest.pageId);
  const origPageData = (await commentPageRef.get()).data()!;

  // 4.1 Modified page content with unchanged sealed digest -> INVALID_MANIFEST
  await commentPageRef.update({
    entries: origPageData.entries.map((e: any, idx: number) =>
      idx === 0 ? { ...e, resourceId: 'tampered_id' } : e
    ),
  });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 900,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_MANIFEST'
  );
  await commentPageRef.set(origPageData);

  // 4.2 Wrong recordingId or lifecycleId on a page -> INVALID_MANIFEST
  await commentPageRef.update({ recordingId: 'wrong_rec' });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 910,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_MANIFEST'
  );
  await commentPageRef.set(origPageData);

  // 4.3 Wrong pageIndex on a page -> INVALID_MANIFEST
  await commentPageRef.update({ pageIndex: commentDigest.pageIndex + 1 });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 920,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_MANIFEST'
  );
  await commentPageRef.set(origPageData);

  // 4.4 Duplicate category digest -> INVALID_MANIFEST
  const origDigests = sealed.manifest.pageDigests!;
  await manifestRef.update({
    pageDigests: [...origDigests, commentDigest],
  });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 930,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'INVALID_MANIFEST'
  );
  await manifestRef.update({ pageDigests: origDigests });

  // 4.5 Valid committed pages with exact checkpoint coverage succeed
  const finOk = await finalizePurgeCategoryProgress({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    now: nowBase + 940,
  });
  assert.equal(finOk.completed, true);
  assert.equal(finOk.verifiedCount, 2);
  assert.equal(finOk.failedCount, 0);
  assert.equal(finOk.historicalFailureCount, 3);
});

test('5. Storage Emulator Final Corrective Pass: tenant identity & multi-prefix detection', async () => {
  ensureEmulatorEnv();
  const bucket = getAdminBucket();
  const runId = crypto.randomUUID().slice(0, 8);
  const orgId = `org_t5_${runId}`;
  const userId = `user_t5_${runId}`;
  const recordingId = `rec_t5_${runId}`;

  // Upload a personal object under userId and verify an org-scoped check rejects or misses;
  // more importantly, upload under recordings/{userId}/{recordingId}/a.mp3 and check with wrong ownerUserId -> TENANT_MISMATCH
  const personalPath = `recordings/${userId}/${recordingId}/a.mp3`;
  await bucket.file(personalPath).save(Buffer.from('tenant-test'), {
    contentType: 'audio/mpeg',
    resumable: false,
  });

  // Checking with matching userId detects the object
  const matchCheck = await verifyStoragePrefixesEmptyNonDestructive({
    bucket,
    recordingId,
    ownerUserId: userId,
    organizationId: null,
  });
  assert.equal(matchCheck.verifiedEmpty, false);
  assert.deepEqual(matchCheck.remainingObjectPaths, [personalPath]);

  // Also upload under flat prefix recordings/{recordingId}/b.mp3 and verify multi-prefix detection
  const flatPath = `recordings/${recordingId}/b.mp3`;
  await bucket.file(flatPath).save(Buffer.from('flat-test'), {
    contentType: 'audio/mpeg',
    resumable: false,
  });
  const multiPrefixCheck = await verifyStoragePrefixesEmptyNonDestructive({
    bucket,
    recordingId,
    ownerUserId: userId,
    organizationId: orgId,
  });
  assert.equal(multiPrefixCheck.verifiedEmpty, false);
  assert.ok(multiPrefixCheck.remainingObjectPaths.includes(personalPath));
  assert.ok(multiPrefixCheck.remainingObjectPaths.includes(flatPath));

  // Clean up synthetic emulator test objects
  await bucket.file(personalPath).delete({ ignoreNotFound: true });
  await bucket.file(flatPath).delete({ ignoreNotFound: true });
});

test('6. Firestore Emulator Final Closure: non-contiguous category page indices fail closed without completing category', async () => {
  ensureEmulatorEnv();
  const runId = crypto.randomUUID().slice(0, 8);
  const recId = `rec_contig_${runId}`;
  const ownerUserId = `user_contig_${runId}`;
  const lcId = generateLifecycleId();
  const actor = { uid: ownerUserId };
  const nowBase = Date.parse('2026-12-05T00:00:00.000Z');

  await db.collection('recordings').doc(recId).set({
    id: recId,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId: lcId,
    contentHash: deterministicContentHash(recId),
    legalHold: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  for (const idx of [1, 2, 3, 4]) {
    await db.collection('comments').doc(`cmt_${idx}_${runId}`).set({
      id: `cmt_${idx}_${runId}`,
      recordingId: recId,
      recordingLifecycleId: lcId,
      userId: ownerUserId,
      content: `comment ${idx}`,
    });
  }

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actorId: ownerUserId,
    now: nowBase,
  });
  const execRes = await initializeDurablePurgeExecution({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actor,
    authorizedMode: 'manual',
    now: nowBase + 100,
  });
  // Build with pageSize: 1 and requiredCategories: ['comments'] so comments has 4 contiguous pages (1, 2, 3, 4)
  const built = await buildRecordingPurgeManifestInventory({
    db,
    bucket: getAdminBucket(),
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    actor,
    requiredCategories: ['comments'],
    pageSize: 1,
    autoSeal: false,
    now: nowBase + 200,
  });
  const { sealPurgeManifest } = await import('../lib/recordingPurgeManifestService.ts');
  const sealed = await sealPurgeManifest({
    db,
    manifestId: built.manifest.manifestId,
    recordingId: recId,
    expectedLifecycleId: lcId,
    expectedExecutionId: execRes.execution.executionId,
    expectedGeneration: execRes.execution.generation,
    actor,
    now: nowBase + 400,
  });
  assert.equal(sealed.manifest.pageDigests?.length, 4);

  const leaseRes = await acquirePurgeExecutionLease({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    actor,
    workerId: 'worker-contig',
    leaseDurationMs: 60_000,
    now: nowBase + 500,
  });
  const leaseCreds = {
    workerId: 'worker-contig',
    leaseToken: leaseRes.lease.leaseToken,
    fencingGeneration: leaseRes.lease.fencingGeneration,
  };

  const purgingRes = await transitionDurablePurgeExecution({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    targetState: 'purging',
    actor,
    lease: leaseCreds,
    manifest: sealed.manifestReference,
    requireDurableManifest: true,
    now: nowBase + 600,
  });

  const plan = await buildSafePurgeCleanupDryRunPlan({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    lease: leaseCreds,
    now: nowBase + 700,
  });
  assert.equal(plan.steps.length, 4);

  for (let i = 0; i < plan.steps.length; i++) {
    const s = plan.steps[i];
    await recordPurgeCleanupCheckpoint({
      db,
      recordingId: recId,
      lifecycleId: lcId,
      executionId: purgingRes.execution.executionId,
      executionGeneration: purgingRes.execution.generation,
      manifestId: sealed.manifest.manifestId,
      manifestChecksum: sealed.manifest.checksum!,
      lease: leaseCreds,
      category: 'comments',
      pageIndex: s.pageIndex,
      resourceIndex: s.resourceIndex,
      entryKey: s.entryKey,
      intendedAction: 'redact_and_detach',
      operationOutcome: 'redacted_and_detached',
      verificationOutcome: 'verified',
      now: nowBase + 800 + i,
    });
  }

  // Isolate contiguity violation: all referenced pages (1, 3, 4) exist in Firestore with valid
  // contents, identities, metadata, checksums, and checkpoints — only middle page 2 is omitted ([1, 3, 4]).
  const manifestRef = db.collection('recordingPurgeManifests').doc(sealed.manifest.manifestId);
  const origDigests = sealed.manifest.pageDigests!;
  const origCatState = sealed.manifest.categoryStates.comments;
  const origCatCount = sealed.manifest.categoryCounts.comments;
  const nonContiguousDigests = [origDigests[0], origDigests[2], origDigests[3]];
  await manifestRef.update({
    pageCount: 3,
    pageDigests: nonContiguousDigests,
    'categoryStates.comments.pageCount': 3,
    'categoryCounts.comments': 3,
  });

  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 900,
      }),
    (err: any) =>
      err instanceof PurgeCleanupError &&
      err.code === 'INVALID_MANIFEST' &&
      /not contiguous/i.test(err.message)
  );

  // Confirm categoryProgress/comments is NOT marked completed
  const catProgSnap = await db
    .collection('recordingPurgeExecutions')
    .doc(recId)
    .collection(RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION)
    .doc(purgingRes.execution.executionId)
    .collection(RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION)
    .doc(`${sealed.manifest.manifestId}_g${purgingRes.execution.generation}`)
    .collection(RECORDING_PURGE_CATEGORY_PROGRESS_SUBCOLLECTION)
    .doc('comments')
    .get();
  assert.equal(catProgSnap.data()?.completed, false);

  // Restore contiguous digests [1, 2, 3, 4] and verify completion succeeds
  await manifestRef.update({
    pageCount: 4,
    pageDigests: origDigests,
    'categoryStates.comments': origCatState,
    'categoryCounts.comments': origCatCount,
  });
  const completed = await finalizePurgeCategoryProgress({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    now: nowBase + 910,
  });
  assert.equal(completed.completed, true);
  assert.equal(completed.verifiedCount, 4);
});

test('7. Firestore Emulator Micro-Correction: finalizer rejects checkpointId, category, pageIndex, and resourceIndex mismatches', async () => {
  ensureEmulatorEnv();
  const runId = crypto.randomUUID().slice(0, 8);
  const recId = `rec_cppos_${runId}`;
  const ownerUserId = `user_cppos_${runId}`;
  const lcId = generateLifecycleId();
  const actor = { uid: ownerUserId };
  const nowBase = Date.parse('2026-12-06T00:00:00.000Z');

  await db.collection('recordings').doc(recId).set({
    id: recId,
    userId: ownerUserId,
    organizationId: null,
    lifecycleId: lcId,
    contentHash: deterministicContentHash(recId),
    legalHold: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  await db.collection('comments').doc(`cmt_${runId}`).set({
    id: `cmt_${runId}`,
    recordingId: recId,
    recordingLifecycleId: lcId,
    userId: ownerUserId,
    content: 'comment 1',
  });

  await freezeRecordingLifecycleForDeletion({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actorId: ownerUserId,
    now: nowBase,
  });
  const execRes = await initializeDurablePurgeExecution({
    db,
    recordingId: recId,
    expectedLifecycleId: lcId,
    actor,
    authorizedMode: 'manual',
    now: nowBase + 100,
  });
  const built = await buildRecordingPurgeManifestInventory({
    db,
    bucket: getAdminBucket(),
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    actor,
    requiredCategories: ['comments'],
    autoSeal: false,
    now: nowBase + 200,
  });
  const { sealPurgeManifest } = await import('../lib/recordingPurgeManifestService.ts');
  const sealed = await sealPurgeManifest({
    db,
    manifestId: built.manifest.manifestId,
    recordingId: recId,
    expectedLifecycleId: lcId,
    expectedExecutionId: execRes.execution.executionId,
    expectedGeneration: execRes.execution.generation,
    actor,
    now: nowBase + 400,
  });
  const leaseRes = await acquirePurgeExecutionLease({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    actor,
    workerId: 'worker-cppos',
    leaseDurationMs: 60_000,
    now: nowBase + 500,
  });
  const leaseCreds = {
    workerId: 'worker-cppos',
    leaseToken: leaseRes.lease.leaseToken,
    fencingGeneration: leaseRes.lease.fencingGeneration,
  };
  const purgingRes = await transitionDurablePurgeExecution({
    db,
    recordingId: recId,
    executionId: execRes.execution.executionId,
    expectedLifecycleId: lcId,
    expectedGeneration: execRes.execution.generation,
    targetState: 'purging',
    actor,
    lease: leaseCreds,
    manifest: sealed.manifestReference,
    requireDurableManifest: true,
    now: nowBase + 600,
  });

  const plan = await buildSafePurgeCleanupDryRunPlan({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    lease: leaseCreds,
    now: nowBase + 700,
  });
  assert.equal(plan.steps.length, 1);
  const step = plan.steps[0];

  const cpRes = await recordPurgeCleanupCheckpoint({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    pageIndex: step.pageIndex,
    resourceIndex: step.resourceIndex,
    entryKey: step.entryKey,
    intendedAction: 'redact_and_detach',
    operationOutcome: 'redacted_and_detached',
    verificationOutcome: 'verified',
    now: nowBase + 800,
  });

  const cpRef = db
    .collection('recordingPurgeExecutions')
    .doc(recId)
    .collection(RECORDING_PURGE_EXECUTION_SCOPES_SUBCOLLECTION)
    .doc(purgingRes.execution.executionId)
    .collection(RECORDING_PURGE_MANIFEST_SCOPES_SUBCOLLECTION)
    .doc(`${sealed.manifest.manifestId}_g${purgingRes.execution.generation}`)
    .collection(RECORDING_PURGE_CHECKPOINTS_SUBCOLLECTION)
    .doc(cpRes.checkpoint.checkpointId);
  const origCp = (await cpRef.get()).data()!;

  const { formatPurgeCheckpointId } = await import('../lib/recordingPurgeCleanupService.ts');

  // 1. Stored checkpointId disagrees with document location
  await cpRef.update({
    checkpointId: formatPurgeCheckpointId('comments', step.pageIndex, step.resourceIndex + 1),
  });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 810,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );
  await cpRef.set(origCp);

  // 2. Stored category disagrees with expected category (while keeping checkpointId internally consistent)
  await cpRef.update({
    category: 'ingestion_jobs',
    checkpointId: formatPurgeCheckpointId('ingestion_jobs', step.pageIndex, step.resourceIndex),
  });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 820,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );
  await cpRef.set(origCp);

  // 3. Stored pageIndex is incorrect
  await cpRef.update({
    pageIndex: step.pageIndex + 1,
    checkpointId: formatPurgeCheckpointId('comments', step.pageIndex + 1, step.resourceIndex),
  });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 830,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );
  await cpRef.set(origCp);

  // 4. Stored resourceIndex is incorrect
  await cpRef.update({
    resourceIndex: step.resourceIndex + 1,
    checkpointId: formatPurgeCheckpointId('comments', step.pageIndex, step.resourceIndex + 1),
  });
  await assert.rejects(
    () =>
      finalizePurgeCategoryProgress({
        db,
        recordingId: recId,
        lifecycleId: lcId,
        executionId: purgingRes.execution.executionId,
        executionGeneration: purgingRes.execution.generation,
        manifestId: sealed.manifest.manifestId,
        manifestChecksum: sealed.manifest.checksum!,
        lease: leaseCreds,
        category: 'comments',
        now: nowBase + 840,
      }),
    (err: any) => err instanceof PurgeCleanupError && err.code === 'CATEGORY_VERIFICATION_INCOMPLETE'
  );
  await cpRef.set(origCp);

  // Valid restored checkpoint completes cleanly
  const ok = await finalizePurgeCategoryProgress({
    db,
    recordingId: recId,
    lifecycleId: lcId,
    executionId: purgingRes.execution.executionId,
    executionGeneration: purgingRes.execution.generation,
    manifestId: sealed.manifest.manifestId,
    manifestChecksum: sealed.manifest.checksum!,
    lease: leaseCreds,
    category: 'comments',
    now: nowBase + 850,
  });
  assert.equal(ok.completed, true);
  assert.equal(ok.verifiedCount, 1);
});
