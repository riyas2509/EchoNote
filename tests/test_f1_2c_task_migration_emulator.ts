import assert from 'node:assert/strict';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  deriveSourceRecordId,
  readMigrationDiagnosticsPage,
  runControlledTaskMigration,
  verifyTaskMigrationParity,
} from '../lib/taskMigrationService';

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('FIRESTORE_EMULATOR_HOST must be set for test_f1_2c_task_migration_emulator.ts');
}

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT || 'echonote-2509';
const appName = 'f12c-migration-emulator-test';
const app = getApps().find((a) => a.name === appName) || initializeApp({ projectId: PROJECT_ID }, appName);
const db = getFirestore(app);

async function runTests() {
  const ts = Date.now();
  // Use isolated collection names per run so Emulator state from other suites never interferes
  const cols = {
    tasks: `tasks_f12c_${ts}`,
    projectTasks: `projectTasks_f12c_${ts}`,
    projects: `projects_f12c_${ts}`,
    subcollectionTasks: 'tasks',
    checkpoints: `taskMigrationCheckpoints_f12c_${ts}`,
  };

  const projA = `projA_${ts}`;
  const projB = `projB_${ts}`;
  const orgA = `orgA_${ts}`;
  const orgB = `orgB_${ts}`;

  await db.collection(cols.projects).doc(projA).set({ id: projA, organizationId: orgA, name: 'Project A' });
  await db.collection(cols.projects).doc(projB).set({ id: projB, organizationId: orgB, name: 'Project B' });

  // 1. Task present only in projectTasks
  const tOnlyPt = `t1_only_pt_${ts}`;
  await db.collection(cols.projectTasks).doc(tOnlyPt).set({
    id: tOnlyPt,
    projectId: projA,
    organizationId: orgA,
    title: 'Only in projectTasks',
    status: 'pending',
    priority: 'medium',
    assigneeEmail: 'alice@example.com',
    createdBy: 'u1',
    createdAt: '2026-01-01T00:00:00.000Z',
    phase: 'legacy-phase-1',
  });

  // 2. Task present only in projects/{projectId}/tasks
  const tOnlySub = `t2_only_sub_${ts}`;
  await db.collection(cols.projects).doc(projA).collection(cols.subcollectionTasks).doc(tOnlySub).set({
    id: tOnlySub,
    projectId: projA,
    orgId: orgA, // legacy orgId field
    title: 'Only in subcollection',
    status: 'in_progress',
    priority: 'high',
    assigneeEmail: 'bob@example.com',
    createdBy: 'u2',
    createdAt: '2026-01-02T00:00:00.000Z',
  });

  // 3. Task present in BOTH legacy sources (with overlapping activityHistory), absent from tasks
  const tBothLegacy = `t3_both_legacy_${ts}`;
  await db.collection(cols.projects).doc(projA).collection(cols.subcollectionTasks).doc(tBothLegacy).set({
    id: tBothLegacy,
    projectId: projA,
    organizationId: orgA,
    title: 'Both legacy sources',
    status: 'pending',
    priority: 'low',
    assigneeEmail: 'carol@example.com',
    createdBy: 'u3',
    createdAt: '2026-01-03T00:00:00.000Z',
    acceptanceCriteria: 'Must keep legacy field',
    activityHistory: [
      { id: 'act_1', action: 'created', performedBy: 'u3', timestamp: '2026-01-03T00:00:00.000Z' },
      { id: 'act_sub', action: 'legacy_note', performedBy: 'u3', timestamp: '2026-01-03T01:00:00.000Z' },
    ],
  });
  await db.collection(cols.projectTasks).doc(tBothLegacy).set({
    id: tBothLegacy,
    projectId: projA,
    organizationId: orgA,
    title: 'Both legacy sources',
    status: 'pending',
    priority: 'low',
    assigneeEmail: 'carol@example.com',
    createdBy: 'u3',
    createdAt: '2026-01-03T00:00:00.000Z',
    activityHistory: [
      { id: 'act_1', action: 'created', performedBy: 'u3', timestamp: '2026-01-03T00:00:00.000Z' },
      { id: 'act_pt', action: 'mirror_note', performedBy: 'u3', timestamp: '2026-01-03T02:00:00.000Z' },
    ],
  });

  // 4. Task already present and matching in tasks
  const tMatching = `t4_matching_${ts}`;
  const matchingPayload = {
    id: tMatching,
    projectId: projA,
    organizationId: orgA,
    title: 'Already matching',
    status: 'completed',
    priority: 'medium',
    assigneeEmail: 'dave@example.com',
    createdBy: 'u4',
    createdAt: '2026-01-04T00:00:00.000Z',
    activityHistory: [{ id: 'act_m1', action: 'completed', performedBy: 'u4', timestamp: '2026-01-04T01:00:00.000Z' }],
  };
  await db.collection(cols.tasks).doc(tMatching).set(matchingPayload);
  await db.collection(cols.projectTasks).doc(tMatching).set(matchingPayload);

  // 5. Existing canonical task with conflicting fields (status & title differ)
  const tConflictFields = `t5_conflict_fields_${ts}`;
  await db.collection(cols.tasks).doc(tConflictFields).set({
    id: tConflictFields,
    projectId: projA,
    organizationId: orgA,
    title: 'Canonical Title',
    status: 'completed',
    createdBy: 'u5',
  });
  await db.collection(cols.projectTasks).doc(tConflictFields).set({
    id: tConflictFields,
    projectId: projA,
    organizationId: orgA,
    title: 'Legacy Divergent Title',
    status: 'pending',
    createdBy: 'u5',
  });

  // 6. Conflicting project / organization ownership
  const tConflictOwnership = `t6_conflict_own_${ts}`;
  await db.collection(cols.tasks).doc(tConflictOwnership).set({
    id: tConflictOwnership,
    projectId: projA,
    organizationId: orgA,
    title: 'Ownership task',
    status: 'pending',
    createdBy: 'u6',
  });
  await db.collection(cols.projectTasks).doc(tConflictOwnership).set({
    id: tConflictOwnership,
    projectId: projB,
    organizationId: orgB,
    title: 'Ownership task',
    status: 'pending',
    createdBy: 'u6',
  });

  // 7. Existing canonical task needing additive backfill + duplicate activity-history deduplication
  const tMergeDedup = `t7_merge_dedup_${ts}`;
  await db.collection(cols.tasks).doc(tMergeDedup).set({
    id: tMergeDedup,
    projectId: projA,
    title: 'Merge and dedup',
    status: 'pending',
    createdBy: 'u7',
    activityHistory: [
      { id: 'act_shared', action: 'created', performedBy: 'u7', timestamp: '2026-01-05T00:00:00.000Z' },
    ],
  });
  await db.collection(cols.projectTasks).doc(tMergeDedup).set({
    id: tMergeDedup,
    projectId: projA,
    organizationId: orgA,
    title: 'Merge and dedup',
    status: 'pending',
    description: 'Backfilled from legacy',
    createdBy: 'u7',
    activityHistory: [
      { id: 'act_shared', action: 'created', performedBy: 'u7', timestamp: '2026-01-05T00:00:00.000Z' },
      { id: 'act_new', action: 'assigned', performedBy: 'u7', timestamp: '2026-01-05T01:00:00.000Z' },
    ],
  });

  // 8. Missing or malformed required fields
  const tInvalid = `t8_invalid_${ts}`;
  await db.collection(cols.projectTasks).doc(tInvalid).set({
    id: tInvalid,
    projectId: projA,
    title: '   ', // empty title
    status: 'unknown_bogus_status',
  });

  // -------------------------------------------------------------------------
  // Test 13: Dry-run produces ZERO database writes (and no checkpoints)
  // -------------------------------------------------------------------------
  const dryReport = await runControlledTaskMigration({
    db,
    dryRun: true,
    pageSize: 2,
    collections: cols,
  });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.migrationCompleted, true);
  assert.equal(dryReport.outcomes.created, 3); // t1, t2, t3
  assert.equal(dryReport.outcomes.already_matching, 1); // t4
  assert.equal(dryReport.outcomes.merged, 1); // t7
  assert.equal(dryReport.outcomes.conflict, 2); // t5, t6
  assert.equal(dryReport.outcomes.invalid, 1); // t8
  assert.equal((await db.collection(cols.tasks).doc(tOnlyPt).get()).exists, false);
  assert.equal((await db.collection(cols.tasks).doc(tOnlySub).get()).exists, false);
  assert.equal((await db.collection(cols.tasks).doc(tBothLegacy).get()).exists, false);
  assert.equal((await db.collection(cols.checkpoints).get()).empty, true);
  console.log('✅ Test 13 passed: Dry-run produced accurate counts and zero database writes.');

  // -------------------------------------------------------------------------
  // Test 12 (pre-migration): Verification detects missing records & field divergence
  // -------------------------------------------------------------------------
  const preVerify = await verifyTaskMigrationParity({ db, pageSize: 2, collections: cols });
  assert.equal(preVerify.parityPassed, false);
  assert.equal(preVerify.missingInCanonical.length, 4); // t1, t3 (projectTasks) + t2, t3 (subcollection)
  assert.equal(new Set(preVerify.missingInCanonical.map((m) => m.taskId)).size, 3);
  assert.equal(preVerify.fieldDivergences.length, 2);
  assert.equal(preVerify.ownershipMismatches.length, 1);
  assert.equal(preVerify.invalidSourceRecords.length, 1);
  console.log('✅ Test 12 (pre-migration) passed: Verification detected missing records, divergences, and invalid source.');

  // -------------------------------------------------------------------------
  // Test 9 & 11: Interrupted migration, concurrent lock conflict, and resume
  // -------------------------------------------------------------------------
  const resumeRunId = `run_resume_${ts}`;
  let pausedErr: any = null;
  try {
    await runControlledTaskMigration({
      db,
      runId: resumeRunId,
      execute: true,
      dryRun: false,
      pageSize: 2,
      maxPages: 1,
      collections: cols,
    });
  } catch (err) {
    pausedErr = err;
  }
  assert.equal(pausedErr?.code, 'MIGRATION_PAUSED_MAX_PAGES');
  const cpAfterPause = (await db.collection(cols.checkpoints).doc(resumeRunId).get()).data()!;
  assert.equal(cpAfterPause.status, 'interrupted');
  assert.equal(cpAfterPause.pagesProcessed, 1);

  // Test 11: Concurrent/overlapping run while lock is active -> fails closed
  // Simulate active running lock from another run
  await db.collection(cols.checkpoints).doc('_active_lock').set({
    runId: 'other_active_run',
    status: 'running',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  let conflictErr: any = null;
  try {
    await runControlledTaskMigration({
      db,
      runId: `overlapping_run_${ts}`,
      execute: true,
      dryRun: false,
      pageSize: 2,
      collections: cols,
    });
  } catch (err) {
    conflictErr = err;
  }
  assert.equal(conflictErr?.code, 'CONCURRENT_MIGRATION_CONFLICT');
  // Clear simulated other lock so resumeRunId can resume
  await db.collection(cols.checkpoints).doc('_active_lock').set({
    runId: resumeRunId,
    status: 'interrupted',
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  console.log('✅ Test 11 passed: Concurrent/overlapping migration blocked by active run lock.');

  // Resume interrupted run to completion
  const resumedReport = await runControlledTaskMigration({
    db,
    runId: resumeRunId,
    execute: true,
    dryRun: false,
    resume: true,
    pageSize: 2,
    collections: cols,
  });
  assert.equal(resumedReport.migrationCompleted, true);
  assert.equal(resumedReport.resumed, true);
  assert.equal(resumedReport.checkpoint.status, 'completed');
  assert.equal(resumedReport.outcomes.created, 3);
  assert.equal(resumedReport.outcomes.already_matching, 1);
  assert.equal(resumedReport.outcomes.merged, 1);
  assert.equal(resumedReport.outcomes.conflict, 2);
  assert.equal(resumedReport.outcomes.invalid, 1);
  assert.equal(resumedReport.conflicts.length, 2);
  assert.equal(resumedReport.invalidRecords.length, 1);
  console.log('✅ Test 9 & 14 passed: Interrupted migration resumed and preserved cumulative outcomes across restart.');

  // -------------------------------------------------------------------------
  // Verify exact persistence outcomes (Tests 1-8)
  // -------------------------------------------------------------------------
  const d1 = (await db.collection(cols.tasks).doc(tOnlyPt).get()).data()!;
  assert.equal(d1.title, 'Only in projectTasks');
  assert.equal(d1.phase, 'legacy-phase-1');
  assert.equal(d1.organizationId, orgA);

  const d2 = (await db.collection(cols.tasks).doc(tOnlySub).get()).data()!;
  assert.equal(d2.title, 'Only in subcollection');
  assert.equal(d2.organizationId, orgA);

  const d3 = (await db.collection(cols.tasks).doc(tBothLegacy).get()).data()!;
  assert.equal(d3.acceptanceCriteria, 'Must keep legacy field');
  assert.equal(d3.activityHistory.length, 3); // act_1 deduplicated + act_sub + act_pt

  const d5 = (await db.collection(cols.tasks).doc(tConflictFields).get()).data()!;
  assert.equal(d5.title, 'Canonical Title'); // NOT overwritten blindly
  assert.equal(d5.status, 'completed');

  const d6 = (await db.collection(cols.tasks).doc(tConflictOwnership).get()).data()!;
  assert.equal(d6.projectId, projA); // NOT overwritten

  const d7 = (await db.collection(cols.tasks).doc(tMergeDedup).get()).data()!;
  assert.equal(d7.organizationId, orgA);
  assert.equal(d7.description, 'Backfilled from legacy');
  assert.equal(d7.activityHistory.length, 2); // act_shared deduplicated + act_new

  assert.equal((await db.collection(cols.tasks).doc(tInvalid).get()).exists, false);
  console.log('✅ Tests 1-8 passed: Canonical creations, additive merges, dedup, conflict preservation, and invalid skipping verified.');

  // -------------------------------------------------------------------------
  // Test 10: Re-running migration produces zero duplicate writes
  // -------------------------------------------------------------------------
  const rerunReport = await runControlledTaskMigration({
    db,
    execute: true,
    dryRun: false,
    pageSize: 2,
    collections: cols,
  });
  assert.equal(rerunReport.outcomes.created, 0);
  assert.equal(rerunReport.outcomes.merged, 0);
  assert.equal(rerunReport.outcomes.already_matching, 5); // t1, t2, t3, t4, t7
  assert.equal(rerunReport.outcomes.conflict, 2); // t5, t6
  assert.equal(rerunReport.outcomes.invalid, 1); // t8
  assert.equal((await db.collection(cols.tasks).doc(tMergeDedup).get()).data()!.activityHistory.length, 2);
  console.log('✅ Test 10 passed: Re-running migration is idempotent with zero duplicate writes.');

  // -------------------------------------------------------------------------
  // Test 12 (post-migration): Verification still flags remaining t5/t6 conflicts, zero missing
  // -------------------------------------------------------------------------
  const postVerify = await verifyTaskMigrationParity({ db, pageSize: 2, collections: cols });
  assert.equal(postVerify.missingInCanonical.length, 0);
  assert.equal(postVerify.fieldDivergences.length, 2); // t5, t6 unresolved manual conflicts
  assert.equal(postVerify.invalidSourceRecords.length, 1); // t8 unaccounted invalid
  assert.equal(postVerify.parityPassed, false);
  console.log('✅ Test 12 (post-migration) passed: Zero missing records; unresolved conflicts & invalid record still fail parity.');

  // -------------------------------------------------------------------------
  // Test 15 (F1.2C.1): Cumulative report across pause/resume including duplicate logical candidates
  // -------------------------------------------------------------------------
  {
    const cCols = {
      tasks: `tasks_cum_${ts}`,
      projectTasks: `projectTasks_cum_${ts}`,
      projects: `projects_cum_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_cum_${ts}`,
    };
    const p1 = `proj_cum_${ts}`;
    await db.collection(cCols.projects).doc(p1).set({ id: p1, organizationId: orgA });
    // Page 1: a_dup1 (same title as c_dup2), b_conflict
    await db.collection(cCols.projectTasks).doc(`a_dup1_${ts}`).set({
      id: `a_dup1_${ts}`, projectId: p1, organizationId: orgA, title: 'Shared Logical Title', status: 'pending',
    });
    await db.collection(cCols.tasks).doc(`b_conf_${ts}`).set({
      id: `b_conf_${ts}`, projectId: p1, organizationId: orgA, title: 'Canonical', status: 'completed',
    });
    await db.collection(cCols.projectTasks).doc(`b_conf_${ts}`).set({
      id: `b_conf_${ts}`, projectId: p1, organizationId: orgA, title: 'Divergent', status: 'pending',
    });
    // Page 2: c_dup2 (same title as a_dup1), d_invalid
    await db.collection(cCols.projectTasks).doc(`c_dup2_${ts}`).set({
      id: `c_dup2_${ts}`, projectId: p1, organizationId: orgA, title: 'Shared Logical Title', status: 'in_progress',
    });
    await db.collection(cCols.projectTasks).doc(`d_inv_${ts}`).set({
      id: `d_inv_${ts}`, projectId: p1, title: '', status: 'bad',
    });

    const cumRunId = `run_cum_${ts}`;
    let err: any = null;
    try {
      await runControlledTaskMigration({ db, runId: cumRunId, execute: true, dryRun: false, pageSize: 2, maxPages: 1, collections: cCols });
    } catch (e) { err = e; }
    assert.equal(err?.code, 'MIGRATION_PAUSED_MAX_PAGES');

    const fullCum = await runControlledTaskMigration({ db, runId: cumRunId, execute: true, dryRun: false, resume: true, pageSize: 2, collections: cCols });
    assert.equal(fullCum.outcomes.created, 2);
    assert.equal(fullCum.outcomes.conflict, 1);
    assert.equal(fullCum.outcomes.invalid, 1);
    assert.equal(fullCum.conflicts.length, 1);
    assert.equal(fullCum.invalidRecords.length, 1);
    assert.equal(fullCum.duplicateLogicalTaskCandidates.length, 1);
    assert.deepEqual(fullCum.duplicateLogicalTaskCandidates[0].taskIds, [`a_dup1_${ts}`, `c_dup2_${ts}`]);
    console.log('✅ Test 15 passed: Cumulative resume report preserves all outcomes, conflicts, invalids, and cross-page duplicate candidates.');
  }

  // -------------------------------------------------------------------------
  // Test 16 (F1.2C.1): Transactional lock fencing (lease expiry & lock replacement)
  // -------------------------------------------------------------------------
  {
    const fCols = {
      tasks: `tasks_fence_${ts}`,
      projectTasks: `projectTasks_fence_${ts}`,
      projects: `projects_fence_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_fence_${ts}`,
    };
    const tExp = `t_exp_${ts}`;
    const tRep = `t_rep_${ts}`;
    await db.collection(fCols.projectTasks).doc(tExp).set({
      id: tExp, projectId: projA, organizationId: orgA, title: 'Lease Expiry Guard', status: 'pending',
    });
    await db.collection(fCols.projectTasks).doc(tRep).set({
      id: tRep, projectId: projA, organizationId: orgA, title: 'Lock Replacement Guard', status: 'pending',
    });

    // 16a: Lease expires before canonical write transaction
    let expErr: any = null;
    try {
      await runControlledTaskMigration({
        db,
        runId: `run_exp_${ts}`,
        execute: true,
        dryRun: false,
        pageSize: 10,
        collections: fCols,
        onBeforeTaskTransaction: async () => {
          await db.collection(fCols.checkpoints).doc('_active_lock').update({
            leaseExpiresAt: new Date(Date.now() - 5000).toISOString(),
          });
        },
      });
    } catch (e) { expErr = e; }
    assert.equal(expErr?.code, 'MIGRATION_LOCK_FENCING_ERROR');
    assert.equal((await db.collection(fCols.tasks).doc(tExp).get()).exists, false);

    // 16b: Lock replaced by newer run before stale run writes
    let repErr: any = null;
    try {
      await runControlledTaskMigration({
        db,
        runId: `run_stale_${ts}`,
        execute: true,
        dryRun: false,
        pageSize: 10,
        collections: fCols,
        onBeforeTaskTransaction: async () => {
          await db.collection(fCols.checkpoints).doc('_active_lock').set({
            runId: `run_newer_${ts}`,
            status: 'running',
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        },
      });
    } catch (e) { repErr = e; }
    assert.equal(repErr?.code, 'MIGRATION_LOCK_FENCING_ERROR');
    assert.equal((await db.collection(fCols.tasks).doc(tExp).get()).exists, false);
    assert.equal((await db.collection(fCols.tasks).doc(tRep).get()).exists, false);
    console.log('✅ Test 16 passed: Transactional lock fencing aborts expired and replaced runs with zero writes.');
  }

  // -------------------------------------------------------------------------
  // Test 17 (F1.2C.1): Fresh source revalidation inside mutation transaction
  // -------------------------------------------------------------------------
  {
    const sCols = {
      tasks: `tasks_stale_${ts}`,
      projectTasks: `projectTasks_stale_${ts}`,
      projects: `projects_stale_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_stale_${ts}`,
    };
    const tFreshCreate = `t_fresh_create_${ts}`;
    const tFreshConflict = `t_fresh_conflict_${ts}`;
    await db.collection(sCols.projectTasks).doc(tFreshCreate).set({
      id: tFreshCreate, projectId: projA, organizationId: orgA, title: 'Stale Pagination Title', status: 'pending',
    });
    await db.collection(sCols.tasks).doc(tFreshConflict).set({
      id: tFreshConflict, projectId: projA, organizationId: orgA, title: 'Canonical Safe Title', status: 'completed',
    });
    await db.collection(sCols.projectTasks).doc(tFreshConflict).set({
      id: tFreshConflict, projectId: projA, organizationId: orgA, title: 'Canonical Safe Title', status: 'completed',
    });

    const freshReport = await runControlledTaskMigration({
      db,
      execute: true,
      dryRun: false,
      pageSize: 10,
      collections: sCols,
      onBeforeTaskTransaction: async (taskId) => {
        if (taskId === tFreshCreate) {
          await db.collection(sCols.projectTasks).doc(tFreshCreate).update({
            title: 'Fresh Post-Pagination Title',
          });
        } else if (taskId === tFreshConflict) {
          await db.collection(sCols.projectTasks).doc(tFreshConflict).update({
            status: 'pending',
          });
        }
      },
    });
    assert.equal((await db.collection(sCols.tasks).doc(tFreshCreate).get()).data()!.title, 'Fresh Post-Pagination Title');
    assert.equal(freshReport.outcomes.conflict, 1);
    assert.equal((await db.collection(sCols.tasks).doc(tFreshConflict).get()).data()!.status, 'completed');
    console.log('✅ Test 17 passed: Mutation transaction reads fresh legacy state and detects post-pagination conflicts.');
  }

  // -------------------------------------------------------------------------
  // Test 18 (F1.2C.1): Parity fails on unaccounted invalid records unless explicitly quarantined
  // -------------------------------------------------------------------------
  {
    const qCols = {
      tasks: `tasks_quar_${ts}`,
      projectTasks: `projectTasks_quar_${ts}`,
      projects: `projects_quar_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_quar_${ts}`,
    };
    const tValid = `t_qvalid_${ts}`;
    const tBad = `t_qbad_${ts}`;
    await db.collection(qCols.tasks).doc(tValid).set({
      id: tValid, projectId: projA, organizationId: orgA, title: 'Valid Task', status: 'pending',
    });
    await db.collection(qCols.projectTasks).doc(tValid).set({
      id: tValid, projectId: projA, organizationId: orgA, title: 'Valid Task', status: 'pending',
    });
    await db.collection(qCols.projectTasks).doc(tBad).set({
      id: tBad, projectId: projA, title: '   ', status: 'invalid_state',
    });

    const unapprovedParity = await verifyTaskMigrationParity({ db, pageSize: 10, collections: qCols });
    assert.equal(unapprovedParity.parityPassed, false);
    assert.equal(unapprovedParity.invalidSourceRecords.length, 1);
    assert.equal(unapprovedParity.quarantinedRecords.length, 0);

    const quarantinedParity = await verifyTaskMigrationParity({
      db,
      pageSize: 10,
      collections: qCols,
      quarantinePolicy: {
        approvedTaskIds: [tBad],
        reason: 'Approved legacy malformed quarantine',
      },
    });
    assert.equal(quarantinedParity.parityPassed, true);
    assert.equal(quarantinedParity.invalidSourceRecords.length, 0);
    assert.equal(quarantinedParity.quarantinedRecords.length, 1);
    assert.equal(quarantinedParity.quarantinePolicyApplied.approvedCount, 1);
    console.log('✅ Test 18 passed: Unaccounted invalid records fail parity; explicit quarantinePolicy accounts for them.');
  }

  // -------------------------------------------------------------------------
  // Test 19 (F1.2C.2): Source-aware task identity across subcollections & projectTasks
  // -------------------------------------------------------------------------
  {
    const idCols = {
      tasks: `tasks_srcid_${ts}`,
      projectTasks: `projectTasks_srcid_${ts}`,
      projects: `projects_srcid_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_srcid_${ts}`,
    };
    const p1 = `p1_src_${ts}`;
    const p2 = `p2_src_${ts}`;
    await db.collection(idCols.projects).doc(p1).set({ id: p1, organizationId: orgA });
    await db.collection(idCols.projects).doc(p2).set({ id: p2, organizationId: orgB });

    // 19a: Same taskId under two different project subcollections with different project ownership
    const tTwoSubsDiff = `t_twosubs_diff_${ts}`;
    await db.collection(idCols.projects).doc(p1).collection('tasks').doc(tTwoSubsDiff).set({
      id: tTwoSubsDiff, projectId: p1, organizationId: orgA, title: 'Sub1 Task', status: 'pending',
    });
    await db.collection(idCols.projects).doc(p2).collection('tasks').doc(tTwoSubsDiff).set({
      id: tTwoSubsDiff, projectId: p2, organizationId: orgB, title: 'Sub2 Task', status: 'pending',
    });

    // 19b: Same taskId in projectTasks and a subcollection with inconsistent ownership
    const tPtVsSub = `t_pt_vs_sub_${ts}`;
    await db.collection(idCols.projectTasks).doc(tPtVsSub).set({
      id: tPtVsSub, projectId: p1, organizationId: orgA, title: 'PT Task', status: 'pending',
    });
    await db.collection(idCols.projects).doc(p2).collection('tasks').doc(tPtVsSub).set({
      id: tPtVsSub, projectId: p2, organizationId: orgB, title: 'PT Task', status: 'pending',
    });

    // 19c: Same taskId under two subcollections both claiming p1/orgA (matching metadata, distinct parent subcollections)
    const tTwoSubsMatch = `t_twosubs_match_${ts}`;
    await db.collection(idCols.projects).doc(p1).collection('tasks').doc(tTwoSubsMatch).set({
      id: tTwoSubsMatch, projectId: p1, organizationId: orgA, title: 'Shared Sub Task', status: 'pending',
    });
    await db.collection(idCols.projects).doc(p2).collection('tasks').doc(tTwoSubsMatch).set({
      id: tTwoSubsMatch, projectId: p1, organizationId: orgA, title: 'Shared Sub Task', status: 'pending',
    });

    // Interrupt mid-discovery (maxPages: 1) then resume so multi-source aggregation spans pause/resume
    const srcRunId = `run_srcid_${ts}`;
    let pauseErr: any = null;
    try {
      await runControlledTaskMigration({
        db,
        runId: srcRunId,
        execute: true,
        dryRun: false,
        pageSize: 2,
        maxPages: 1,
        collections: idCols,
      });
    } catch (e) { pauseErr = e; }
    assert.equal(pauseErr?.code, 'MIGRATION_PAUSED_MAX_PAGES');

    const srcResumed = await runControlledTaskMigration({
      db,
      runId: srcRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 2,
      collections: idCols,
    });
    assert.equal(srcResumed.outcomes.created, 0);
    assert.equal(srcResumed.outcomes.conflict, 2); // tTwoSubsDiff, tPtVsSub
    assert.equal(srcResumed.outcomes.invalid, 1); // tTwoSubsMatch (subcollection parent mismatch on p2)
    const srcResCol = db.collection(idCols.checkpoints).doc(srcRunId).collection('results');
    assert.equal((await srcResCol.doc(tTwoSubsDiff).get()).data()!.sourceCount, 2);
    assert.equal((await srcResCol.doc(tPtVsSub).get()).data()!.sourceCount, 2);
    assert.equal((await srcResCol.doc(tTwoSubsMatch).get()).data()!.sourceCount, 2);
    assert.equal((await db.collection(idCols.tasks).doc(tTwoSubsDiff).get()).exists, false);
    assert.equal((await db.collection(idCols.tasks).doc(tPtVsSub).get()).exists, false);
    assert.equal((await db.collection(idCols.tasks).doc(tTwoSubsMatch).get()).exists, false);
    console.log('✅ Test 19 passed: Source-aware identity tracks all paths, detects cross-source conflicts across resume, and prevents conflicting writes.');
  }

  // -------------------------------------------------------------------------
  // Test 20 (F1.2C.2): Retry-safe resume — transient failure -> successful resume without double-counting
  // -------------------------------------------------------------------------
  {
    const rCols = {
      tasks: `tasks_retryok_${ts}`,
      projectTasks: `projectTasks_retryok_${ts}`,
      projects: `projects_retryok_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_retryok_${ts}`,
    };
    const tRetryOk = `t_retry_ok_${ts}`;
    await db.collection(rCols.projectTasks).doc(tRetryOk).set({
      id: tRetryOk, projectId: projA, organizationId: orgA, title: 'Retryable Task', status: 'pending',
    });

    const retryRunId = `run_retryok_${ts}`;
    const run1 = await runControlledTaskMigration({
      db,
      runId: retryRunId,
      execute: true,
      dryRun: false,
      pageSize: 10,
      maxTaskRetries: 3,
      retryBackoffMs: 5,
      collections: rCols,
      onBeforeTaskTransaction: async (taskId, attempt) => {
        if (taskId === tRetryOk && attempt === 1) {
          throw Object.assign(new Error('ABORTED: transient contention'), { code: 10 });
        }
      },
    });
    assert.equal(run1.outcomes.failed, 1);
    assert.equal(run1.outcomes.created, 0);
    assert.equal(run1.failedRecords[0].retryable, true);
    assert.equal(run1.failedRecords[0].retryState, 'retry_pending');
    assert.equal(run1.failedRecords[0].attemptCount, 1);
    assert.equal((await db.collection(rCols.tasks).doc(tRetryOk).get()).exists, false);

    // Resume: attempt 2 succeeds and replaces retry_pending failure without double-counting
    const run2 = await runControlledTaskMigration({
      db,
      runId: retryRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 10,
      maxTaskRetries: 3,
      retryBackoffMs: 5,
      collections: rCols,
    });
    assert.equal(run2.outcomes.failed, 0);
    assert.equal(run2.outcomes.created, 1);
    assert.equal(run2.failedRecords.length, 0);
    const retryResDoc = (await db.collection(rCols.checkpoints).doc(retryRunId).collection('results').doc(tRetryOk).get()).data()!;
    assert.equal(retryResDoc.attemptCount, 2);
    assert.equal(retryResDoc.retryState, 'succeeded_after_retry');
    assert.equal((await db.collection(rCols.tasks).doc(tRetryOk).get()).data()!.title, 'Retryable Task');
    console.log('✅ Test 20 passed: Transient failure retried on resume and replaced failure outcome without double-counting.');
  }

  // -------------------------------------------------------------------------
  // Test 21 & 22 (F1.2C.2): Retry limit exhaustion, permanent outcomes not retried, & interruption during retry
  // -------------------------------------------------------------------------
  {
    const exCols = {
      tasks: `tasks_ex_${ts}`,
      projectTasks: `projectTasks_ex_${ts}`,
      projects: `projects_ex_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_ex_${ts}`,
    };
    const tExhaust = `t_exhaust_${ts}`;
    const tPermInvalid = `t_perm_inv_${ts}`;
    const tPermConflict = `t_perm_conf_${ts}`;
    const tIntRetry = `t_int_retry_${ts}`;

    await db.collection(exCols.projectTasks).doc(tExhaust).set({
      id: tExhaust, projectId: projA, organizationId: orgA, title: 'Exhaust Task', status: 'pending',
    });
    await db.collection(exCols.projectTasks).doc(tPermInvalid).set({
      id: tPermInvalid, projectId: projA, title: '', status: 'bad',
    });
    await db.collection(exCols.tasks).doc(tPermConflict).set({
      id: tPermConflict, projectId: projA, organizationId: orgA, title: 'Canonical', status: 'completed',
    });
    await db.collection(exCols.projectTasks).doc(tPermConflict).set({
      id: tPermConflict, projectId: projA, organizationId: orgA, title: 'Legacy', status: 'pending',
    });
    await db.collection(exCols.projectTasks).doc(tIntRetry).set({
      id: tIntRetry, projectId: projA, organizationId: orgA, title: 'Interrupt During Retry', status: 'pending',
    });

    const exRunId = `run_ex_${ts}`;
    const seenAttempts: Record<string, number[]> = {};
    const recordAttempt = (tid: string, att: number) => {
      seenAttempts[tid] = seenAttempts[tid] ?? [];
      seenAttempts[tid].push(att);
    };

    // Pass 1: tExhaust & tIntRetry fail transiently (attempt 1); tPermInvalid & tPermConflict are permanent
    const pass1 = await runControlledTaskMigration({
      db,
      runId: exRunId,
      execute: true,
      dryRun: false,
      pageSize: 10,
      maxTaskRetries: 2,
      retryBackoffMs: 5,
      collections: exCols,
      onBeforeTaskTransaction: async (tid, att) => {
        recordAttempt(tid, att);
        if (tid === tExhaust || tid === tIntRetry) {
          throw Object.assign(new Error('UNAVAILABLE: transient outage'), { code: 14 });
        }
      },
    });
    assert.equal(pass1.outcomes.failed, 2);
    assert.equal(pass1.outcomes.invalid, 1);
    assert.equal(pass1.outcomes.conflict, 1);

    // Pass 2 (resume): interrupt after 1st retry page (maxPages: 1 with pageSize: 1) so tExhaust exhausts while tIntRetry stays retry_pending
    let pauseErr: any = null;
    try {
      await runControlledTaskMigration({
        db,
        runId: exRunId,
        execute: true,
        dryRun: false,
        resume: true,
        pageSize: 1,
        maxPages: 1,
        maxTaskRetries: 2,
        retryBackoffMs: 5,
        collections: exCols,
        onBeforeTaskTransaction: async (tid, att) => {
          recordAttempt(tid, att);
          if (tid === tExhaust) {
            throw Object.assign(new Error('UNAVAILABLE: still down'), { code: 14 });
          }
        },
      });
    } catch (e) { pauseErr = e; }
    assert.equal(pauseErr?.code, 'MIGRATION_PAUSED_MAX_PAGES');

    // Pass 3 (resume again): tIntRetry succeeds on attempt 2; tExhaust, tPermInvalid, tPermConflict are NOT retried
    const pass3 = await runControlledTaskMigration({
      db,
      runId: exRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 10,
      maxTaskRetries: 2,
      retryBackoffMs: 5,
      collections: exCols,
      onBeforeTaskTransaction: async (tid, att) => {
        recordAttempt(tid, att);
      },
    });

    assert.deepEqual(seenAttempts[tPermInvalid], [1]);
    assert.deepEqual(seenAttempts[tPermConflict], [1]);
    assert.deepEqual(seenAttempts[tExhaust], [1, 2]);
    assert.deepEqual(seenAttempts[tIntRetry], [1, 2]);
    assert.equal(pass3.outcomes.created, 1); // tIntRetry
    assert.equal(pass3.outcomes.failed, 1); // tExhaust (exhausted)
    assert.equal(pass3.outcomes.invalid, 1); // tPermInvalid
    assert.equal(pass3.outcomes.conflict, 1); // tPermConflict
    const exResCol = db.collection(exCols.checkpoints).doc(exRunId).collection('results');
    assert.equal((await exResCol.doc(tExhaust).get()).data()!.retryState, 'exhausted');
    assert.equal((await exResCol.doc(tIntRetry).get()).data()!.retryState, 'succeeded_after_retry');
    assert.equal((await db.collection(exCols.tasks).doc(tIntRetry).get()).exists, true);
    assert.equal((await db.collection(exCols.tasks).doc(tExhaust).get()).exists, false);
    console.log('✅ Tests 21 & 22 passed: Retry limits exhausted cleanly, permanent outcomes not retried, and interruption during retry resumes accurately.');
  }

  // -------------------------------------------------------------------------
  // Test 23 (F1.2C.3): Bounded checkpoint size & multi-page scale test (120 tasks across 5+ pages)
  // -------------------------------------------------------------------------
  {
    const scaleCols = {
      tasks: `tasks_scale_${ts}`,
      projectTasks: `projectTasks_scale_${ts}`,
      projects: `projects_scale_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_scale_${ts}`,
    };
    const scaleCount = 120;
    const batch = db.batch();
    for (let i = 0; i < scaleCount; i++) {
      const tid = `t_scale_${String(i).padStart(4, '0')}_${ts}`;
      batch.set(db.collection(scaleCols.projectTasks).doc(tid), {
        id: tid,
        projectId: projA,
        organizationId: orgA,
        title: `Scale Task ${i}`,
        status: 'pending',
        createdBy: 'scale_user',
      });
    }
    await batch.commit();

    const scaleRunId = `run_scale_${ts}`;
    const scaleReport = await runControlledTaskMigration({
      db,
      runId: scaleRunId,
      execute: true,
      dryRun: false,
      pageSize: 25,
      collections: scaleCols,
    });
    assert.equal(scaleReport.outcomes.created, scaleCount);
    assert.equal(scaleReport.scanned.projectTasks, scaleCount);

    const cpSnap = await db.collection(scaleCols.checkpoints).doc(scaleRunId).get();
    const cpData = cpSnap.data() as Record<string, any>;
    assert.equal(cpData.schemaVersion, 2);
    assert.equal('sourceRecordsByPath' in cpData, false);
    assert.equal('taskResultsById' in cpData, false);
    const serializedBytes = Buffer.byteLength(JSON.stringify(cpData), 'utf8');
    assert.ok(serializedBytes < 10 * 1024, `Expected compact checkpoint < 10 KiB, got ${serializedBytes} bytes`);

    const sourcesCount = (await cpSnap.ref.collection('sources').count().get()).data().count;
    const resultsCount = (await cpSnap.ref.collection('results').count().get()).data().count;
    assert.equal(sourcesCount, scaleCount);
    assert.equal(resultsCount, scaleCount);
    console.log(`✅ Test 23 passed: ${scaleCount} tasks migrated across multi-page batches; main checkpoint is ${serializedBytes} bytes (< 10 KiB).`);
  }

  // -------------------------------------------------------------------------
  // Test 24 (F1.2C.3): Discovery atomicity & lock fencing on discovery + failure recording
  // -------------------------------------------------------------------------
  {
    const daCols = {
      tasks: `tasks_da_${ts}`,
      projectTasks: `projectTasks_da_${ts}`,
      projects: `projects_da_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_da_${ts}`,
    };
    for (let i = 1; i <= 4; i++) {
      const tid = `t_da_${i}_${ts}`;
      await db.collection(daCols.projectTasks).doc(tid).set({
        id: tid, projectId: projA, organizationId: orgA, title: `DA Task ${i}`, status: 'pending',
      });
    }

    // 24a: Crash right before discovery page 1 commits -> cursor must stay null and zero sources committed
    const daRunId = `run_da_${ts}`;
    await assert.rejects(
      () =>
        runControlledTaskMigration({
          db,
          runId: daRunId,
          execute: true,
          dryRun: false,
          pageSize: 2,
          collections: daCols,
          onBeforeDiscoveryPageCommit: async (_phase, pageIdx) => {
            if (pageIdx === 0) throw new Error('Simulated discovery crash');
          },
        }),
      /Simulated discovery crash/
    );
    const cpBefore = (await db.collection(daCols.checkpoints).doc(daRunId).get()).data()!;
    assert.equal(cpBefore.lastProjectTasksDocId, null);
    assert.equal((await db.collection(daCols.checkpoints).doc(daRunId).collection('sources').get()).empty, true);

    // Clear lock & resume -> all 4 tasks discovered & migrated cleanly
    await db.collection(daCols.checkpoints).doc('_active_lock').update({ status: 'interrupted' });
    const daResumed = await runControlledTaskMigration({
      db,
      runId: daRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 2,
      collections: daCols,
    });
    assert.equal(daResumed.outcomes.created, 4);

    // 24b: Stale worker cannot advance discovery cursors or persist failure outcomes after lock replacement
    const staleRunId = `run_stale_disc_${ts}`;
    let staleDiscErr: any = null;
    try {
      await runControlledTaskMigration({
        db,
        runId: staleRunId,
        execute: true,
        dryRun: false,
        pageSize: 2,
        collections: daCols,
        onBeforeDiscoveryPageCommit: async () => {
          await db.collection(daCols.checkpoints).doc('_active_lock').set({
            runId: `run_replacement_${ts}`,
            status: 'running',
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        },
      });
    } catch (e) { staleDiscErr = e; }
    assert.equal(staleDiscErr?.code, 'MIGRATION_LOCK_FENCING_ERROR');
    assert.equal((await db.collection(daCols.checkpoints).doc(staleRunId).collection('sources').get()).empty, true);
    console.log('✅ Test 24 passed: Discovery atomicity and lock fencing on discovery/failure persistence verified.');
  }

  // -------------------------------------------------------------------------
  // Test 25 (F1.2C.4): >100 sources per task (paginated aggregation, conflict at #105, & overflow fail-closed)
  // -------------------------------------------------------------------------
  {
    const mCols = {
      tasks: `tasks_105_${ts}`,
      projectTasks: `projectTasks_105_${ts}`,
      projects: `projects_105_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_105_${ts}`,
    };
    const tMany = `t_many_105_${ts}`;
    const mRunId = `run_105_${ts}`;
    const cpRef = db.collection(mCols.checkpoints).doc(mRunId);

    // Seed pre-discovered 105 sources for tMany (1 in projectTasks + 104 in subcollections, with conflict on #105)
    await db.collection(mCols.projectTasks).doc(tMany).set({
      id: tMany, projectId: projA, organizationId: orgA, title: 'Many Sources Task', status: 'pending',
    });
    const p105 = `proj_105_${ts}`;
    await db.collection(mCols.projects).doc(p105).set({ id: p105, organizationId: orgB });
    await db.collection(mCols.projects).doc(p105).collection('tasks').doc(tMany).set({
      id: tMany, projectId: p105, organizationId: orgB, title: 'Conflicting 105th Source', status: 'pending',
    });

    // Populate 105 valid source records in run-scoped sources subcollection + checkpoint ready for apply_tasks
    const srcBatch = db.batch();
    for (let i = 0; i < 104; i++) {
      const pExtraId = `p_extra_${String(i).padStart(3, '0')}_${ts}`;
      const srcPath = i === 0 ? `${mCols.projectTasks}/${tMany}` : `${mCols.projects}/${pExtraId}/tasks/${tMany}`;
      const srcId = deriveSourceRecordId(srcPath);
      srcBatch.set(cpRef.collection('sources').doc(srcId), {
        sourceRecordId: srcId,
        sourcePath: srcPath,
        taskId: tMany,
        sourceType: i === 0 ? 'projectTasks' : 'projectSubcollection',
        ...(i === 0 ? {} : { expectedProjectId: pExtraId }),
        discoveredAt: new Date().toISOString(),
      });
    }
    const p105Path = `${mCols.projects}/${p105}/tasks/${tMany}`;
    const p105SrcId = deriveSourceRecordId(p105Path);
    srcBatch.set(cpRef.collection('sources').doc(p105SrcId), {
      sourceRecordId: p105SrcId,
      sourcePath: p105Path,
      taskId: tMany,
      sourceType: 'projectSubcollection',
      expectedProjectId: p105,
      discoveredAt: new Date().toISOString(),
    });
    srcBatch.set(cpRef.collection('results').doc(tMany), {
      taskId: tMany,
      sourceCount: 0,
      sourcePathsSample: [],
      sourcePathsTruncated: false,
      outcome: 'pending_apply',
      examinedCanonical: false,
      attemptCount: 0,
      retryState: 'none',
      updatedAt: new Date().toISOString(),
    });
    srcBatch.set(cpRef, {
      schemaVersion: 2,
      runId: mRunId,
      status: 'interrupted',
      dryRun: false,
      phase: 'apply_tasks',
      lastProjectTasksDocId: null,
      lastSubcollectionProjectId: null,
      lastSubcollectionTaskDocId: null,
      lastAppliedTaskId: null,
      pagesProcessed: 1,
      config: { pageSize: 25, maxTaskRetries: 3, retryBackoffMs: 5 },
      scanned: { projectTasks: 1, projectSubcollections: 104, canonicalExamined: 0 },
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await srcBatch.commit();

    // 25a: With maxSourcesPerTaskTransaction=200 and pageSize=25, all 105 sources are paginated & conflict at #105 is caught
    const rep105 = await runControlledTaskMigration({
      db,
      runId: mRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 25,
      maxSourcesPerTaskTransaction: 200,
      collections: mCols,
    });
    assert.equal(rep105.outcomes.conflict, 1);
    assert.equal((await db.collection(mCols.tasks).doc(tMany).get()).exists, false);
    const res105 = (await cpRef.collection('results').doc(tMany).get()).data()!;
    assert.equal(res105.sourceCount, 105);
    assert.equal(res105.sourcePathsTruncated, true);
    assert.equal(res105.sourcePathsSample.length, 20);

    // 25b: Overflow guard fails closed when sourceCount > maxSourcesPerTaskTransaction
    const ovRunId = `run_ov_${ts}`;
    await cpRef.collection('results').doc(tMany).update({ outcome: 'pending_apply', attemptCount: 0, retryState: 'none' });
    const ovCpRef = db.collection(mCols.checkpoints).doc(ovRunId);
    const ovBatch = db.batch();
    const srcSnapAll = await cpRef.collection('sources').get();
    for (const d of srcSnapAll.docs) ovBatch.set(ovCpRef.collection('sources').doc(d.id), d.data());
    ovBatch.set(ovCpRef.collection('results').doc(tMany), {
      taskId: tMany, sourceCount: 0, sourcePathsSample: [], sourcePathsTruncated: false,
      outcome: 'pending_apply', examinedCanonical: false, attemptCount: 0, retryState: 'none', updatedAt: new Date().toISOString(),
    });
    ovBatch.set(ovCpRef, {
      schemaVersion: 2, runId: ovRunId, status: 'interrupted', dryRun: false, phase: 'apply_tasks',
      lastProjectTasksDocId: null, lastSubcollectionProjectId: null, lastSubcollectionTaskDocId: null, lastAppliedTaskId: null,
      pagesProcessed: 1, config: { pageSize: 25, maxTaskRetries: 3, retryBackoffMs: 5 },
      scanned: { projectTasks: 1, projectSubcollections: 104, canonicalExamined: 0 },
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await ovBatch.commit();

    const repOverflow = await runControlledTaskMigration({
      db,
      runId: ovRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 25,
      maxSourcesPerTaskTransaction: 100,
      collections: mCols,
    });
    assert.equal(repOverflow.outcomes.failed, 1);
    assert.equal(repOverflow.failedRecords[0].retryable, false);
    assert.equal(repOverflow.failedRecords[0].retryState, 'permanent');
    assert.match(repOverflow.failedRecords[0].error, /SOURCE_SET_EXCEEDS_TRANSACTION_LIMIT/);
    assert.equal((await db.collection(mCols.tasks).doc(tMany).get()).exists, false);
    console.log('✅ Test 25 passed: >100 sources paginated cleanly, conflict at #105 detected, and overflow fails closed.');
  }

  // -------------------------------------------------------------------------
  // Test 26 (F1.2C.4 — Synthetic Callback-Abort Test): Injected ABORTED inside tx does NOT double-count
  // (Distinguished from Test 30's genuine second-client Firestore Emulator contention test)
  // -------------------------------------------------------------------------
  {
    const txCols = {
      tasks: `tasks_txretry_${ts}`,
      projectTasks: `projectTasks_txretry_${ts}`,
      projects: `projects_txretry_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_txretry_${ts}`,
    };
    const tR1 = `t_txr_1_${ts}`;
    const tR2 = `t_txr_2_${ts}`;
    await db.collection(txCols.tasks).doc(tR1).set({
      id: tR1, projectId: projA, organizationId: orgA, title: 'Existing R1', status: 'pending',
    });
    await db.collection(txCols.projectTasks).doc(tR1).set({
      id: tR1, projectId: projA, organizationId: orgA, title: 'Existing R1', status: 'pending',
    });
    await db.collection(txCols.projectTasks).doc(tR2).set({
      id: tR2, projectId: projA, organizationId: orgA, title: 'New R2', status: 'pending',
    });

    const txRunId = `run_txretry_${ts}`;
    const discoveryAttempts: number[] = [];
    const applyAttempts: Record<string, number[]> = {};
    let discoveryBumped = false;
    let applyBumped = false;

    const txReport = await runControlledTaskMigration({
      db,
      runId: txRunId,
      execute: true,
      dryRun: false,
      pageSize: 10,
      collections: txCols,
      onInsideTransactionAttempt: async (ctx) => {
        if (ctx.kind === 'discovery') {
          discoveryAttempts.push(ctx.txAttempt);
          if (!discoveryBumped && ctx.txAttempt === 1) {
            discoveryBumped = true;
            // Throw Firestore ABORTED (code 10) inside db.runTransaction so the real SDK retries the callback
            throw Object.assign(new Error('ABORTED: simulated discovery contention'), { code: 10 });
          }
        } else if (ctx.kind === 'apply' && ctx.taskId) {
          applyAttempts[ctx.taskId] = applyAttempts[ctx.taskId] ?? [];
          applyAttempts[ctx.taskId].push(ctx.txAttempt);
          if (!applyBumped && ctx.taskId === tR1 && ctx.txAttempt === 1) {
            applyBumped = true;
            throw Object.assign(new Error('ABORTED: simulated apply contention'), { code: 10 });
          }
        }
      },
    });

    assert.ok(discoveryAttempts.includes(1) && discoveryAttempts.includes(2), `Expected real discovery tx retry, got ${JSON.stringify(discoveryAttempts)}`);
    assert.ok(applyAttempts[tR1].includes(1) && applyAttempts[tR1].includes(2), `Expected real apply tx retry, got ${JSON.stringify(applyAttempts[tR1])}`);
    // Counters must reflect exact records, NOT inflated by retries!
    assert.equal(txReport.scanned.projectTasks, 2);
    assert.equal(txReport.scanned.canonicalExamined, 1); // Only tR1 existed in canonical
    assert.equal(txReport.outcomes.already_matching, 1);
    assert.equal(txReport.outcomes.created, 1);
    console.log('✅ Test 26 passed: Synthetic callback-abort tx retries did not inflate scanned, canonicalExamined, or page counters.');
  }

  // -------------------------------------------------------------------------
  // Test 27 & 28 (F1.2C.4): Canonical/result atomicity on mid-tx abort & source-set consistency check
  // -------------------------------------------------------------------------
  {
    const aCols = {
      tasks: `tasks_atom_${ts}`,
      projectTasks: `projectTasks_atom_${ts}`,
      projects: `projects_atom_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_atom_${ts}`,
    };
    const tAtom = `t_atom_${ts}`;
    await db.collection(aCols.projectTasks).doc(tAtom).set({
      id: tAtom, projectId: projA, organizationId: orgA, title: 'Atomicity Task', status: 'pending',
    });

    const aRunId = `run_atom_${ts}`;
    // 27: Abort inside apply transaction AFTER staging canonicalRef + resultRef writes -> neither half commits
    const rFail = await runControlledTaskMigration({
      db,
      runId: aRunId,
      execute: true,
      dryRun: false,
      pageSize: 10,
      maxTaskRetries: 3,
      retryBackoffMs: 5,
      collections: aCols,
      onInsideTransactionAttempt: async (ctx) => {
        if (ctx.kind === 'apply' && ctx.taskId === tAtom) {
          throw Object.assign(new Error('ABORTED: simulated mid-commit failure'), { code: 10 });
        }
      },
    });
    assert.equal(rFail.outcomes.failed, 1);
    assert.equal((await db.collection(aCols.tasks).doc(tAtom).get()).exists, false);
    const resMid = (await db.collection(aCols.checkpoints).doc(aRunId).collection('results').doc(tAtom).get()).data()!;
    assert.equal(resMid.outcome, 'failed');
    assert.equal(resMid.retryState, 'retry_pending');

    // 28: Inject an extra source doc between aggregation and mutation -> SOURCE_SET_CHANGED_DURING_TX fails retryably without partial write
    const rChanged = await runControlledTaskMigration({
      db,
      runId: aRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 10,
      maxTaskRetries: 3,
      retryBackoffMs: 5,
      collections: aCols,
      onBeforeTaskTransaction: async (tid, att) => {
        if (tid === tAtom && att === 2) {
          await db.collection(aCols.checkpoints).doc(aRunId).collection('sources').doc('src_late_injected').set({
            sourceRecordId: 'src_late_injected',
            sourcePath: `${aCols.projects}/late_proj/tasks/${tAtom}`,
            taskId: tAtom,
            sourceType: 'projectSubcollection',
            expectedProjectId: 'late_proj',
            discoveredAt: new Date().toISOString(),
          });
        }
      },
    });
    assert.equal(rChanged.outcomes.failed, 1);
    assert.match(rChanged.failedRecords[0].error, /SOURCE_SET_CHANGED_DURING_TX/);
    assert.equal((await db.collection(aCols.tasks).doc(tAtom).get()).exists, false);
    console.log('✅ Tests 27 & 28 passed: Canonical/result atomicity on tx abort and source-set consistency guard verified.');
  }

  // -------------------------------------------------------------------------
  // Test 29 (F1.2C.5): Same-run concurrent worker rejection & workerId lock fencing
  // -------------------------------------------------------------------------
  {
    const srCols = {
      tasks: `tasks_samerun_${ts}`,
      projectTasks: `projectTasks_samerun_${ts}`,
      projects: `projects_samerun_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_samerun_${ts}`,
    };
    const tSr = `t_samerun_${ts}`;
    await db.collection(srCols.projectTasks).doc(tSr).set({
      id: tSr, projectId: projA, organizationId: orgA, title: 'Same Run Guard', status: 'pending',
    });

    const sharedRunId = `run_shared_${ts}`;
    let secondWorkerErr: any = null;

    await runControlledTaskMigration({
      db,
      runId: sharedRunId,
      execute: true,
      dryRun: false,
      pageSize: 10,
      collections: srCols,
      onBeforeTaskTransaction: async () => {
        // Attempt a second concurrent worker with the EXACT SAME runId while Worker 1 is active
        try {
          await runControlledTaskMigration({
            db,
            runId: sharedRunId,
            execute: true,
            dryRun: false,
            resume: true,
            pageSize: 10,
            collections: srCols,
          });
        } catch (e) {
          secondWorkerErr = e;
        }
      },
    });
    assert.equal(secondWorkerErr?.code, 'CONCURRENT_MIGRATION_CONFLICT');
    assert.match(secondWorkerErr?.message || '', /Concurrent worker/);

    // Also verify workerId fencing even when runId matches
    const tSr2 = `t_samerun_fence_${ts}`;
    await db.collection(srCols.projectTasks).doc(tSr2).set({
      id: tSr2, projectId: projA, organizationId: orgA, title: 'WorkerId Fence', status: 'pending',
    });
    let workerFenceErr: any = null;
    try {
      await runControlledTaskMigration({
        db,
        runId: `run_wfence_${ts}`,
        execute: true,
        dryRun: false,
        pageSize: 10,
        collections: srCols,
        onBeforeTaskTransaction: async () => {
          await db.collection(srCols.checkpoints).doc('_active_lock').update({
            workerId: 'different_worker_id',
          });
        },
      });
    } catch (e) {
      workerFenceErr = e;
    }
    assert.equal(workerFenceErr?.code, 'MIGRATION_LOCK_FENCING_ERROR');
    assert.equal((await db.collection(srCols.tasks).doc(tSr2).get()).exists, false);
    console.log('✅ Test 29 passed: Same-run concurrent worker rejected and workerId fencing aborted stale worker.');
  }

  // -------------------------------------------------------------------------
  // Test 30 (F1.2C.5 — Genuine Second-Client Firestore Emulator Contention & Retry)
  // -------------------------------------------------------------------------
  {
    const secondAppName = `f12c5-second-client-${ts}`;
    const secondApp = getApps().find((a) => a.name === secondAppName) || initializeApp({ projectId: PROJECT_ID }, secondAppName);
    const secondDb = getFirestore(secondApp);

    const rcCols = {
      tasks: `tasks_realcontend_${ts}`,
      projectTasks: `projectTasks_realcontend_${ts}`,
      projects: `projects_realcontend_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_realcontend_${ts}`,
    };
    const tReal = `t_real_contend_${ts}`;
    await db.collection(rcCols.tasks).doc(tReal).set({
      id: tReal, projectId: projA, title: 'Real Contention Task', status: 'pending',
    });
    await db.collection(rcCols.projectTasks).doc(tReal).set({
      id: tReal, projectId: projA, organizationId: orgA, title: 'Real Contention Task', status: 'pending',
    });

    const realAttempts: number[] = [];
    let contendedOnce = false;
    const realReport = await runControlledTaskMigration({
      db,
      runId: `run_realcontend_${ts}`,
      execute: true,
      dryRun: false,
      pageSize: 10,
      collections: rcCols,
      onInsideTransactionAttempt: async (ctx) => {
        if (ctx.kind === 'apply' && ctx.taskId === tReal) {
          realAttempts.push(ctx.txAttempt);
          if (!contendedOnce && ctx.txAttempt === 1) {
            contendedOnce = true;
            // Second independent Firestore client mutates _active_lock (read by tx.get(lockRef))
            // triggering genuine Firestore Emulator contention & SDK retry
            await secondDb.collection(rcCols.checkpoints).doc('_active_lock').update({
              testContentionNonce: 'second_client_update',
            });
          }
        }
      },
    });

    assert.ok(
      realAttempts.includes(1) && realAttempts.includes(2),
      `Expected genuine Firestore Emulator contention retry [1, 2], got ${JSON.stringify(realAttempts)}`
    );
    assert.equal(realReport.scanned.canonicalExamined, 1);
    assert.equal(realReport.outcomes.merged, 1);
    const mergedTask = (await secondDb.collection(rcCols.tasks).doc(tReal).get()).data()!;
    const mergedRes = (await secondDb.collection(rcCols.checkpoints).doc(`run_realcontend_${ts}`).collection('results').doc(tReal).get()).data()!;
    assert.equal(mergedTask.organizationId, orgA);
    assert.equal(mergedRes.outcome, 'merged');
    console.log(`✅ Test 30 passed: Genuine second-client Firestore Emulator contention retried (${JSON.stringify(realAttempts)}) with atomic merge & exact counters.`);
  }

  // -------------------------------------------------------------------------
  // Tests 31-36 (F1.2C.6 Tests A-F): Full source metadata revalidation inside mutation tx
  // -------------------------------------------------------------------------
  {
    const mdCols = {
      tasks: `tasks_md_${ts}`,
      projectTasks: `projectTasks_md_${ts}`,
      projects: `projects_md_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_md_${ts}`,
    };
    await db.collection(mdCols.projects).doc(projA).set({ id: projA, organizationId: orgA });

    const runMetaCase = async (params: {
      label: string;
      taskId: string;
      isSubcollection?: boolean;
      mutateField: Record<string, any>;
      expectedFieldInError: string;
      testResumeAfterFix?: boolean;
    }) => {
      const subRunId = `run_md_${params.label}_${ts}`;
      const srcPath = params.isSubcollection
        ? `${mdCols.projects}/${projA}/tasks/${params.taskId}`
        : `${mdCols.projectTasks}/${params.taskId}`;

      if (params.isSubcollection) {
        await db.collection(mdCols.projects).doc(projA).collection('tasks').doc(params.taskId).set({
          id: params.taskId, projectId: projA, organizationId: orgA, title: `Meta ${params.label}`, status: 'pending',
        });
      } else {
        await db.collection(mdCols.projectTasks).doc(params.taskId).set({
          id: params.taskId, projectId: projA, organizationId: orgA, title: `Meta ${params.label}`, status: 'pending',
        });
      }

      const srcDocId = deriveSourceRecordId(srcPath);
      let mutated = false;
      const rep = await runControlledTaskMigration({
        db,
        runId: subRunId,
        execute: true,
        dryRun: false,
        pageSize: 10,
        maxTaskRetries: 3,
        retryBackoffMs: 5,
        collections: mdCols,
        onBeforeTaskTransaction: async (tid, att) => {
          if (tid === params.taskId && att === 1 && !mutated) {
            mutated = true;
            await db.collection(mdCols.checkpoints).doc(subRunId).collection('sources').doc(srcDocId).update(params.mutateField);
          }
        },
      });

      assert.equal(rep.outcomes.failed, 1, `${params.label}: expected failed=1`);
      assert.match(rep.failedRecords[0].error, /SOURCE_METADATA_CHANGED_DURING_TX/);
      assert.ok(
        rep.failedRecords[0].error.includes(params.expectedFieldInError),
        `${params.label}: expected '${params.expectedFieldInError}' in '${rep.failedRecords[0].error}'`
      );
      assert.equal((await db.collection(mdCols.tasks).doc(params.taskId).get()).exists, false);
      const resSnap = (await db.collection(mdCols.checkpoints).doc(subRunId).collection('results').doc(params.taskId).get()).data()!;
      assert.equal(resSnap.outcome, 'failed');
      assert.equal(resSnap.retryState, 'retry_pending');

      if (params.testResumeAfterFix) {
        // Test F: Restore valid sourcePath and resume the same run
        await db.collection(mdCols.checkpoints).doc(subRunId).collection('sources').doc(srcDocId).update({
          sourcePath: srcPath,
        });
        const resumed = await runControlledTaskMigration({
          db,
          runId: subRunId,
          execute: true,
          dryRun: false,
          resume: true,
          pageSize: 10,
          maxTaskRetries: 3,
          retryBackoffMs: 5,
          collections: mdCols,
        });
        assert.equal(resumed.outcomes.failed, 0);
        assert.equal(resumed.outcomes.created, 1);
        assert.equal((await db.collection(mdCols.tasks).doc(params.taskId).get()).data()!.title, `Meta ${params.label}`);
        const resAfter = (await db.collection(mdCols.checkpoints).doc(subRunId).collection('results').doc(params.taskId).get()).data()!;
        assert.equal(resAfter.outcome, 'created');
        assert.equal(resAfter.retryState, 'succeeded_after_retry');
        assert.equal(resAfter.attemptCount, 2);
      }

      // Clean up task from mdCols so each sub-case runs independently
      await db.collection(mdCols.projectTasks).doc(params.taskId).delete().catch(() => {});
      await db.collection(mdCols.projects).doc(projA).collection('tasks').doc(params.taskId).delete().catch(() => {});
    };

    // Test 31 (Test A) + Test 36 (Test F): sourcePath mutation + resume after correction
    await runMetaCase({
      label: 'A_sourcePath',
      taskId: `t_md_a_${ts}`,
      mutateField: { sourcePath: `${mdCols.projectTasks}/wrong_path_${ts}` },
      expectedFieldInError: 'sourcePath',
      testResumeAfterFix: true,
    });
    console.log('✅ Tests 31 & 36 (Tests A & F) passed: sourcePath mutation rejected with zero canonical writes, then resume after correction succeeded.');

    // Test 32 (Test B): expectedProjectId mutation
    await runMetaCase({
      label: 'B_expectedProjectId',
      taskId: `t_md_b_${ts}`,
      isSubcollection: true,
      mutateField: { expectedProjectId: projB },
      expectedFieldInError: 'expectedProjectId',
    });
    console.log('✅ Test 32 (Test B) passed: expectedProjectId mutation rejected before canonical mutation.');

    // Test 33 (Test C): sourceType mutation
    await runMetaCase({
      label: 'C_sourceType',
      taskId: `t_md_c_${ts}`,
      mutateField: { sourceType: 'projectSubcollection' },
      expectedFieldInError: 'sourceType',
    });
    console.log('✅ Test 33 (Test C) passed: sourceType mutation rejected before canonical mutation.');

    // Test 34 (Test D): sourceRecordId mismatch
    await runMetaCase({
      label: 'D_sourceRecordId',
      taskId: `t_md_d_${ts}`,
      mutateField: { sourceRecordId: 'src_tampered_id' },
      expectedFieldInError: 'sourceRecordId',
    });
    console.log('✅ Test 34 (Test D) passed: sourceRecordId mismatch rejected before canonical mutation.');

    // Test 35 (Test E): Valid unchanged metadata migrates cleanly
    const tMdValid = `t_md_e_valid_${ts}`;
    await db.collection(mdCols.projectTasks).doc(tMdValid).set({
      id: tMdValid, projectId: projA, organizationId: orgA, title: 'Valid Unchanged Metadata', status: 'pending',
    });
    const validRunId = `run_md_E_${ts}`;
    const validRep = await runControlledTaskMigration({
      db,
      runId: validRunId,
      execute: true,
      dryRun: false,
      pageSize: 10,
      collections: mdCols,
    });
    assert.equal(validRep.outcomes.created, 1);
    assert.equal((await db.collection(mdCols.tasks).doc(tMdValid).get()).data()!.title, 'Valid Unchanged Metadata');
    assert.equal((await db.collection(mdCols.checkpoints).doc(validRunId).collection('results').doc(tMdValid).get()).data()!.outcome, 'created');
    console.log('✅ Test 35 (Test E) passed: Valid unchanged metadata migrated cleanly.');
  }

  // -------------------------------------------------------------------------
  // Test 37 (F1.2C.7 Cases A-H): Independent pre-aggregation source metadata validation
  // -------------------------------------------------------------------------
  {
    const ivCols = {
      tasks: `tasks_ivmeta_${ts}`,
      projectTasks: `projectTasks_ivmeta_${ts}`,
      projects: `projects_ivmeta_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_ivmeta_${ts}`,
    };

    const cases = [
      {
        name: 'A_tampered_sourceRecordId',
        taskId: `t_iv_a_${ts}`,
        srcDoc: {
          sourceRecordId: 'src_wrong_hash',
          sourcePath: `${ivCols.projectTasks}/t_iv_a_${ts}`,
          taskId: `t_iv_a_${ts}`,
          sourceType: 'projectTasks',
        },
      },
      {
        name: 'B_tampered_arbitrary_sourcePath',
        taskId: `t_iv_b_${ts}`,
        srcDoc: {
          sourceRecordId: deriveSourceRecordId(`otherCollection/t_iv_b_${ts}`),
          sourcePath: `otherCollection/t_iv_b_${ts}`,
          taskId: `t_iv_b_${ts}`,
          sourceType: 'projectTasks',
        },
      },
      {
        name: 'C_inconsistent_sourceType',
        taskId: `t_iv_c_${ts}`,
        srcDoc: {
          sourceRecordId: deriveSourceRecordId(`${ivCols.projectTasks}/t_iv_c_${ts}`),
          sourcePath: `${ivCols.projectTasks}/t_iv_c_${ts}`,
          taskId: `t_iv_c_${ts}`,
          sourceType: 'projectSubcollection',
          expectedProjectId: projA,
        },
      },
      {
        name: 'D_inconsistent_taskId_vs_path',
        taskId: `t_iv_d_${ts}`,
        srcDoc: {
          sourceRecordId: deriveSourceRecordId(`${ivCols.projectTasks}/t_other_${ts}`),
          sourcePath: `${ivCols.projectTasks}/t_other_${ts}`,
          taskId: `t_iv_d_${ts}`,
          sourceType: 'projectTasks',
        },
      },
      {
        name: 'E_inconsistent_expectedProjectId',
        taskId: `t_iv_e_${ts}`,
        srcDoc: {
          sourceRecordId: deriveSourceRecordId(`${ivCols.projects}/${projA}/tasks/t_iv_e_${ts}`),
          sourcePath: `${ivCols.projects}/${projA}/tasks/t_iv_e_${ts}`,
          taskId: `t_iv_e_${ts}`,
          sourceType: 'projectSubcollection',
          expectedProjectId: projB,
        },
      },
    ];

    const ivRunId = `run_ivmeta_${ts}`;
    const ivCpRef = db.collection(ivCols.checkpoints).doc(ivRunId);
    const ivBatch = db.batch();
    for (const c of cases) {
      ivBatch.set(ivCpRef.collection('sources').doc(deriveSourceRecordId(`${ivCols.projectTasks}/${c.taskId}`)), c.srcDoc);
      ivBatch.set(ivCpRef.collection('results').doc(c.taskId), {
        taskId: c.taskId,
        sourceCount: 0,
        sourcePathsSample: [],
        sourcePathsTruncated: false,
        outcome: 'pending_apply',
        examinedCanonical: false,
        attemptCount: 0,
        retryState: 'none',
        updatedAt: new Date().toISOString(),
      });
    }
    ivBatch.set(ivCpRef, {
      schemaVersion: 2,
      runId: ivRunId,
      status: 'interrupted',
      dryRun: false,
      phase: 'apply_tasks',
      lastProjectTasksDocId: null,
      lastSubcollectionProjectId: null,
      lastSubcollectionTaskDocId: null,
      lastAppliedTaskId: null,
      pagesProcessed: 1,
      config: { pageSize: 20, maxTaskRetries: 3, retryBackoffMs: 5 },
      scanned: { projectTasks: cases.length, projectSubcollections: 0, canonicalExamined: 0 },
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await ivBatch.commit();

    const ivRep = await runControlledTaskMigration({
      db,
      runId: ivRunId,
      execute: true,
      dryRun: false,
      resume: true,
      pageSize: 20,
      collections: ivCols,
    });
    assert.equal(ivRep.outcomes.failed, cases.length);
    assert.equal(ivRep.outcomes.created, 0);
    for (const c of cases) {
      assert.equal((await db.collection(ivCols.tasks).doc(c.taskId).get()).exists, false);
      const rData = (await ivCpRef.collection('results').doc(c.taskId).get()).data()!;
      assert.equal(rData.outcome, 'failed');
      assert.equal(rData.retryState, 'permanent');
      assert.match(rData.lastError, /INVALID_SOURCE_METADATA/);
    }
    console.log('✅ Test 37 passed: All 5 pre-aggregation invalid metadata cases failed closed with zero canonical writes.');
  }

  // -------------------------------------------------------------------------
  // Test 38 (F1.2C.7 Cases I-K): Bounded reporting, paginated diagnostic retrieval & read-only check
  // -------------------------------------------------------------------------
  {
    const brCols = {
      tasks: `tasks_br_${ts}`,
      projectTasks: `projectTasks_br_${ts}`,
      projects: `projects_br_${ts}`,
      subcollectionTasks: 'tasks',
      checkpoints: `cp_br_${ts}`,
    };
    const conflictCount = 60;
    const invalidCount = 15;
    const dupCount = 4; // 4 tasks sharing 2 logical keys

    const seedBatch = db.batch();
    for (let i = 0; i < conflictCount; i++) {
      const tid = `t_br_conf_${String(i).padStart(3, '0')}_${ts}`;
      seedBatch.set(db.collection(brCols.tasks).doc(tid), {
        id: tid, projectId: projA, organizationId: orgA, title: `Canonical ${i}`, status: 'completed',
      });
      seedBatch.set(db.collection(brCols.projectTasks).doc(tid), {
        id: tid, projectId: projA, organizationId: orgA, title: `Legacy ${i}`, status: 'pending',
      });
    }
    for (let i = 0; i < invalidCount; i++) {
      const tid = `t_br_inv_${String(i).padStart(3, '0')}_${ts}`;
      seedBatch.set(db.collection(brCols.projectTasks).doc(tid), {
        id: tid, projectId: projA, title: '', status: 'bad',
      });
    }
    for (let i = 0; i < dupCount; i++) {
      const tid = `t_br_dup_${String(i).padStart(3, '0')}_${ts}`;
      seedBatch.set(db.collection(brCols.projectTasks).doc(tid), {
        id: tid, projectId: projA, organizationId: orgA, title: i < 2 ? 'Dup Title One' : 'Dup Title Two', status: 'pending',
      });
    }
    await seedBatch.commit();

    const brRunId = `run_br_${ts}`;
    const brRep = await runControlledTaskMigration({
      db,
      runId: brRunId,
      execute: true,
      dryRun: false,
      pageSize: 25,
      diagnosticSampleLimit: 10,
      collections: brCols,
    });

    assert.equal(brRep.reportVersion, 2);
    assert.equal(brRep.outcomes.conflict, conflictCount);
    assert.equal(brRep.outcomes.invalid, invalidCount);
    assert.equal(brRep.outcomes.created, dupCount);
    assert.equal(brRep.diagnosticCounts.conflicts, conflictCount);
    assert.equal(brRep.diagnosticCounts.invalidRecords, invalidCount);
    assert.equal(brRep.diagnosticCounts.duplicateLogicalTaskGroups, 2);
    assert.equal(brRep.conflicts.length, 10);
    assert.equal(brRep.invalidRecords.length, 10);
    assert.equal(brRep.diagnosticsTruncated.conflicts, true);
    assert.equal(brRep.diagnosticsTruncated.invalidRecords, true);
    assert.equal(brRep.diagnosticsTruncated.duplicateLogicalTaskCandidates, false);

    // Record updateTime before paginated diagnostic reads (Case K: read-only check)
    const cpBeforeDiag = (await db.collection(brCols.checkpoints).doc(brRunId).get()).updateTime!.toMillis();

    // Paginate all conflicts (Case J: no omissions or duplicates)
    const collectedConflicts: string[] = [];
    let cCursor: string | null = null;
    while (true) {
      const p = await readMigrationDiagnosticsPage({
        db,
        runId: brRunId,
        kind: 'conflicts',
        pageSize: 15,
        cursor: cCursor,
        checkpointsCol: brCols.checkpoints,
      });
      for (const item of p.items as any[]) collectedConflicts.push(item.taskId);
      if (!p.hasMore) break;
      cCursor = p.nextCursor;
    }
    assert.equal(collectedConflicts.length, conflictCount);
    assert.equal(new Set(collectedConflicts).size, conflictCount);

    // Paginate all invalid records
    const collectedInvalids: string[] = [];
    let iCursor: string | null = null;
    while (true) {
      const p = await readMigrationDiagnosticsPage({
        db,
        runId: brRunId,
        kind: 'invalid',
        pageSize: 7,
        cursor: iCursor,
        checkpointsCol: brCols.checkpoints,
      });
      for (const item of p.items as any[]) collectedInvalids.push(item.taskId);
      if (!p.hasMore) break;
      iCursor = p.nextCursor;
    }
    assert.equal(collectedInvalids.length, invalidCount);
    assert.equal(new Set(collectedInvalids).size, invalidCount);

    const cpAfterDiag = (await db.collection(brCols.checkpoints).doc(brRunId).get()).updateTime!.toMillis();
    assert.equal(cpAfterDiag, cpBeforeDiag, 'Diagnostic retrieval and report generation must be read-only');
    console.log('✅ Test 38 passed: Bounded report counts, O(1) duplicate-group counting, full paginated diagnostics, and read-only guarantees verified.');
  }

  // ============================================================================
  // TEST 39 (F1.2C.7.1): Lossless ownershipIssues Diagnostics Pagination
  // ============================================================================
  {
    const ownRunId = `run-f1-2c71-ownership-${Date.now()}`;
    const ownCols = {
      tasks: `tasks_own_${Date.now()}`,
      projectTasks: `projectTasks_own_${Date.now()}`,
      projects: `projects_own_${Date.now()}`,
      checkpoints: `taskMigrationCheckpoints_own_${Date.now()}`,
      locks: `taskMigrationLocks_own_${Date.now()}`,
    };

    const makeIssues = (taskId: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        taskId,
        source: `projects/p-${idx}/tasks/${taskId}`,
        reason: `ownership_mismatch_${taskId}_${idx}`,
      }));

    const doc1Issues = makeIssues('own-task-01', 7); // > pageSize(3)
    const doc2Issues = makeIssues('own-task-02', 0); // empty doc in middle
    const doc3Issues = makeIssues('own-task-03', 5); // spans across page boundary
    const doc4Issues = makeIssues('own-task-04', 2); // final doc

    const expectedAll = [...doc1Issues, ...doc3Issues, ...doc4Issues].map((x) => x.reason);

    const cpRef = db.collection(ownCols.checkpoints).doc(ownRunId);
    await cpRef.set({
      runId: ownRunId,
      schemaVersion: 2,
      status: 'completed',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const seedResult = async (taskId: string, ownershipIssues: Array<{ taskId: string; source: string; reason: string }>) => {
      await cpRef.collection('results').doc(taskId).set({
        taskId,
        outcome: ownershipIssues.length > 0 ? 'conflict' : 'unchanged',
        retryable: false,
        attempts: 1,
        retryState: 'none',
        ownershipIssues,
        updatedAt: new Date().toISOString(),
      });
    };

    await seedResult('own-task-01', doc1Issues);
    await seedResult('own-task-02', doc2Issues);
    await seedResult('own-task-03', doc3Issues);
    await seedResult('own-task-04', doc4Issues);

    const cpBeforeOwn = (await cpRef.get()).updateTime!.toMillis();
    const res1Before = (await cpRef.collection('results').doc('own-task-01').get()).updateTime!.toMillis();

    // Paginate with pageSize = 3 across all docs (14 issues total -> 3, 3, 3, 3, 2)
    const collectedPageSize3: string[] = [];
    const pageSizesSeen: number[] = [];
    let oCursor: string | null = null;
    let lastPage: Awaited<ReturnType<typeof readMigrationDiagnosticsPage>> | null = null;

    while (true) {
      const p = await readMigrationDiagnosticsPage({
        db,
        runId: ownRunId,
        kind: 'ownershipIssues',
        pageSize: 3,
        cursor: oCursor,
        checkpointsCol: ownCols.checkpoints,
      });
      assert.ok(p.items.length <= 3, `Page exceeded requested pageSize=3 (got ${p.items.length})`);
      pageSizesSeen.push(p.items.length);
      for (const item of p.items as any[]) {
        collectedPageSize3.push(item.reason);
      }
      lastPage = p;
      if (!p.hasMore) {
        assert.equal(p.nextCursor, null, 'Final page must have nextCursor === null');
        break;
      }
      assert.ok(p.nextCursor !== null && p.nextCursor.startsWith('v2:ownership:'), 'Expected v2:ownership cursor');
      oCursor = p.nextCursor;
    }

    assert.ok(lastPage !== null && lastPage.hasMore === false && lastPage.nextCursor === null);
    assert.deepEqual(pageSizesSeen, [3, 3, 3, 3, 2]);
    assert.deepEqual(collectedPageSize3, expectedAll);
    assert.equal(new Set(collectedPageSize3).size, expectedAll.length);

    // Also verify pageSize = 1 (strictest intra-doc and inter-doc boundary)
    const collectedPageSize1: string[] = [];
    let c1: string | null = null;
    while (true) {
      const p = await readMigrationDiagnosticsPage({
        db,
        runId: ownRunId,
        kind: 'ownershipIssues',
        pageSize: 1,
        cursor: c1,
        checkpointsCol: ownCols.checkpoints,
      });
      assert.ok(p.items.length <= 1);
      for (const item of p.items as any[]) collectedPageSize1.push(item.reason);
      if (!p.hasMore) {
        assert.equal(p.nextCursor, null);
        break;
      }
      c1 = p.nextCursor;
    }
    assert.deepEqual(collectedPageSize1, expectedAll);

    // Verify legacy plain docId cursor compatibility (startAfter('own-task-02') -> own-task-03 + own-task-04)
    const legacyPage = await readMigrationDiagnosticsPage({
      db,
      runId: ownRunId,
      kind: 'ownershipIssues',
      pageSize: 10,
      cursor: 'own-task-02',
      checkpointsCol: ownCols.checkpoints,
    });
    assert.deepEqual(
      (legacyPage.items as any[]).map((x) => x.reason),
      [...doc3Issues, ...doc4Issues].map((x) => x.reason)
    );
    assert.equal(legacyPage.hasMore, false);
    assert.equal(legacyPage.nextCursor, null);

    // Verify stale / incompatible / malformed cursor rejection
    const firstPage = await readMigrationDiagnosticsPage({
      db,
      runId: ownRunId,
      kind: 'ownershipIssues',
      pageSize: 3,
      checkpointsCol: ownCols.checkpoints,
    });
    await assert.rejects(
      () =>
        readMigrationDiagnosticsPage({
          db,
          runId: ownRunId,
          kind: 'conflicts',
          pageSize: 3,
          cursor: firstPage.nextCursor,
          checkpointsCol: ownCols.checkpoints,
        }),
      /Incompatible diagnostics cursor/i
    );
    await assert.rejects(
      () =>
        readMigrationDiagnosticsPage({
          db,
          runId: ownRunId,
          kind: 'ownershipIssues',
          pageSize: 3,
          cursor: 'v2:ownership:invalid!!!',
          checkpointsCol: ownCols.checkpoints,
        }),
      /Malformed ownershipIssues cursor/i
    );

    // Stale cursor pointing to missing doc or out-of-bounds issueIndex
    const staleMissingDocCursor = `v2:ownership:${Buffer.from(
      JSON.stringify({
        v: 2,
        kind: 'ownershipIssues',
        docId: 'own-task-missing',
        mode: 'at',
        issueIndex: 2,
      }),
      'utf8'
    ).toString('base64url')}`;
    await assert.rejects(
      () =>
        readMigrationDiagnosticsPage({
          db,
          runId: ownRunId,
          kind: 'ownershipIssues',
          pageSize: 3,
          cursor: staleMissingDocCursor,
          checkpointsCol: ownCols.checkpoints,
        }),
      /Stale ownershipIssues cursor/i
    );

    const staleOobCursor = `v2:ownership:${Buffer.from(
      JSON.stringify({
        v: 2,
        kind: 'ownershipIssues',
        docId: 'own-task-01',
        mode: 'at',
        issueIndex: 99,
      }),
      'utf8'
    ).toString('base64url')}`;
    await assert.rejects(
      () =>
        readMigrationDiagnosticsPage({
          db,
          runId: ownRunId,
          kind: 'ownershipIssues',
          pageSize: 3,
          cursor: staleOobCursor,
          checkpointsCol: ownCols.checkpoints,
        }),
      /Stale ownershipIssues cursor/i
    );

    // Verify read-only (no mutations to checkpoint or result documents)
    const cpAfterOwn = (await cpRef.get()).updateTime!.toMillis();
    const res1After = (await cpRef.collection('results').doc('own-task-01').get()).updateTime!.toMillis();
    assert.equal(cpAfterOwn, cpBeforeOwn, 'Checkpoint must not be mutated by diagnostics pagination');
    assert.equal(res1After, res1Before, 'Result documents must not be mutated by diagnostics pagination');

    console.log('✅ Test 39 passed: Lossless ownershipIssues pagination, intra-doc & cross-doc continuation, cursor validation, and read-only guarantees verified.');
  }

  // ============================================================================
  // TEST 40 (F1.2C.7.1.1): Ownership Pagination Across Empty Result Documents
  // ============================================================================
  {
    const colName = `taskMigrationCheckpoints_empty_${Date.now()}`;

    const collectAll = async (runId: string, pageSize: number) => {
      const collected: string[] = [];
      let cursor: string | null = null;
      let lastPage: Awaited<ReturnType<typeof readMigrationDiagnosticsPage>> | null = null;
      let pages = 0;
      while (true) {
        const p = await readMigrationDiagnosticsPage({
          db,
          runId,
          kind: 'ownershipIssues',
          pageSize,
          cursor,
          checkpointsCol: colName,
        });
        pages++;
        assert.ok(p.items.length <= p.pageSize, `Page exceeded clamped pageSize=${p.pageSize}`);
        for (const item of p.items as any[]) {
          collected.push(item.reason);
        }
        lastPage = p;
        if (!p.hasMore) {
          assert.equal(p.nextCursor, null, 'Final page must have nextCursor === null');
          break;
        }
        assert.ok(p.nextCursor !== null, 'Non-final page must return a non-null nextCursor');
        cursor = p.nextCursor;
        assert.ok(pages < 100, 'Pagination loop guard exceeded');
      }
      assert.ok(lastPage !== null && lastPage.hasMore === false && lastPage.nextCursor === null);
      return collected;
    };

    const seedDoc = async (runId: string, docId: string, reasons: string[]) => {
      await db
        .collection(colName)
        .doc(runId)
        .collection('results')
        .doc(docId)
        .set({
          taskId: docId,
          outcome: reasons.length > 0 ? 'conflict' : 'unchanged',
          retryable: false,
          attempts: 1,
          retryState: 'none',
          ownershipIssues: reasons.map((reason, idx) => ({
            taskId: docId,
            source: `projects/p-${idx}/tasks/${docId}`,
            reason,
          })),
          updatedAt: new Date().toISOString(),
        });
    };

    // Scenario A: Confirmed failure case (pageSize: 1, task-01: [], task-02: [A], task-03: [B])
    const runA = `run-empty-a-${Date.now()}`;
    await db.collection(colName).doc(runA).set({ runId: runA, schemaVersion: 2, status: 'completed' });
    await seedDoc(runA, 'task-01', []);
    await seedDoc(runA, 'task-02', ['issue-A']);
    await seedDoc(runA, 'task-03', ['issue-B']);
    const resA = await collectAll(runA, 1);
    assert.deepEqual(resA, ['issue-A', 'issue-B']);

    // Scenario B: pageSize: 1 with >=2 empty docs before first issue, another non-empty doc, and trailing empty doc
    const runB = `run-empty-b-${Date.now()}`;
    await db.collection(colName).doc(runB).set({ runId: runB, schemaVersion: 2, status: 'completed' });
    await seedDoc(runB, 'task-01', []);
    await seedDoc(runB, 'task-02', []);
    await seedDoc(runB, 'task-03', ['issue-B1']);
    await seedDoc(runB, 'task-04', ['issue-B2']);
    await seedDoc(runB, 'task-05', []);
    const resB = await collectAll(runB, 1);
    assert.deepEqual(resB, ['issue-B1', 'issue-B2']);

    // Scenario C: pageSize: 3 where page fills on final doc of initial query window (fetchLimit=4),
    // followed by empty docs, an intra-doc split, another empty doc, a non-empty doc, and trailing empty doc
    const runC = `run-empty-c-${Date.now()}`;
    const cpRefC = db.collection(colName).doc(runC);
    await cpRefC.set({ runId: runC, schemaVersion: 2, status: 'completed' });
    await seedDoc(runC, 'task-01', []);
    await seedDoc(runC, 'task-02', ['A1', 'A2']);
    await seedDoc(runC, 'task-03', []);
    await seedDoc(runC, 'task-04', ['B1']); // fills page 1 at index 3 of 4-doc window
    await seedDoc(runC, 'task-05', []);
    await seedDoc(runC, 'task-06', ['C1', 'C2', 'C3', 'C4']); // fills page 2 partway (C1,C2,C3), continues with C4
    await seedDoc(runC, 'task-07', []);
    await seedDoc(runC, 'task-08', ['D1']);
    await seedDoc(runC, 'task-09', []);

    const cpBeforeC = (await cpRefC.get()).updateTime!.toMillis();
    const doc4BeforeC = (await cpRefC.collection('results').doc('task-04').get()).updateTime!.toMillis();

    const expectedC = ['A1', 'A2', 'B1', 'C1', 'C2', 'C3', 'C4', 'D1'];
    const resC = await collectAll(runC, 3);
    assert.deepEqual(resC, expectedC);
    assert.equal(new Set(resC).size, expectedC.length);

    // Also verify pageSize: 1 across Scenario C
    const resC1 = await collectAll(runC, 1);
    assert.deepEqual(resC1, expectedC);

    const cpAfterC = (await cpRefC.get()).updateTime!.toMillis();
    const doc4AfterC = (await cpRefC.collection('results').doc('task-04').get()).updateTime!.toMillis();
    assert.equal(cpAfterC, cpBeforeC, 'Checkpoint updateTime must remain unchanged');
    assert.equal(doc4AfterC, doc4BeforeC, 'Result document updateTime must remain unchanged');

    console.log('✅ Test 40 passed: Lossless ownershipIssues pagination across empty result documents verified.');
  }

  console.log('\n================================================================================');
  console.log('ALL 40 F1.2C + F1.2C.1-7.1.1 EMULATOR TASK MIGRATION TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ F1.2C Emulator test failed:', err);
    process.exit(1);
  });
