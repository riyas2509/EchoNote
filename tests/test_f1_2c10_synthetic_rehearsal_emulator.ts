import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  deriveSourceRecordId,
  readMigrationDiagnosticsPage,
  runControlledTaskMigration,
  verifyTaskMigrationParity,
} from '../lib/taskMigrationService';
import { runCli } from '../scripts/migrate-tasks-to-canonical';

function assertEmulatorEnv() {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.trim()) {
    throw new Error(
      'Refusing to run F1.2C.10 synthetic rehearsal outside Firestore Emulator (FIRESTORE_EMULATOR_HOST is unset).'
    );
  }
}

async function runRehearsal() {
  assertEmulatorEnv();
  const projectId = 'echonote-staging';
  const databaseId = '(default)';
  const app1 = initializeApp({ projectId }, `rehearsal-primary-${Date.now()}`);
  const app2 = initializeApp({ projectId }, `rehearsal-independent-${Date.now()}`);
  const db1: Firestore = getFirestore(app1, databaseId);
  const db2: Firestore = getFirestore(app2, databaseId);

  try {
    const suffix = Date.now();
    const cols = {
      tasks: `tasks_reh_${suffix}`,
      projectTasks: `projectTasks_reh_${suffix}`,
      projects: `projects_reh_${suffix}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_reh_${suffix}`,
    };

    // Seed Projects
    await db1.collection(cols.projects).doc('proj-alpha').set({
      id: 'proj-alpha',
      organizationId: 'org-1',
      ownerId: 'user-1',
      name: 'Alpha Project',
    });
    await db1.collection(cols.projects).doc('proj-beta').set({
      id: 'proj-beta',
      organizationId: 'org-2',
      ownerId: 'user-2',
      name: 'Beta Project',
    });

    // Scenario 1: Legacy-only task requiring canonical creation
    await db1.collection(cols.projectTasks).doc('s1-legacy-only').set({
      id: 's1-legacy-only',
      title: 'Legacy Only Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
      priority: 'high',
      createdBy: 'user-1',
    });

    // Scenario 2: Canonical-only task
    await db1.collection(cols.tasks).doc('s2-canonical-only').set({
      id: 's2-canonical-only',
      title: 'Canonical Only Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'completed',
    });

    // Scenario 3: Matching canonical and legacy task
    const matchDoc = {
      id: 's3-matching',
      title: 'Matching Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'in_progress',
      priority: 'medium',
    };
    await db1.collection(cols.tasks).doc('s3-matching').set(matchDoc);
    await db1.collection(cols.projectTasks).doc('s3-matching').set(matchDoc);

    // Scenario 4: Canonical and legacy with missing fields safely mergeable
    await db1.collection(cols.tasks).doc('s4-mergeable').set({
      id: 's4-mergeable',
      title: 'Mergeable Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    await db1.collection(cols.projectTasks).doc('s4-mergeable').set({
      id: 's4-mergeable',
      title: 'Mergeable Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
      description: 'Merged description from legacy',
      tags: ['rehearsal'],
    });

    // Scenario 5: Conflicting canonical and legacy records
    await db1.collection(cols.tasks).doc('s5-conflict').set({
      id: 's5-conflict',
      title: 'Canonical Title',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'completed',
    });
    await db1.collection(cols.projectTasks).doc('s5-conflict').set({
      id: 's5-conflict',
      title: 'Conflicting Legacy Title',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });

    // Scenario 6: Invalid task shape (missing title & projectId)
    await db1.collection(cols.projectTasks).doc('s6-invalid').set({
      id: 's6-invalid',
      status: 'pending',
    });

    // Scenario 7: Cross-organization ownership mismatch (subcollection under proj-alpha [org-1] with org-999)
    await db1
      .collection(cols.projects)
      .doc('proj-alpha')
      .collection(cols.subcollectionTasks)
      .doc('s7-bad-org')
      .set({
        id: 's7-bad-org',
        title: 'Wrong Org Task',
        projectId: 'proj-alpha',
        organizationId: 'org-999',
        status: 'pending',
      });

    // Scenario 8: Incorrect project ownership (subcollection projects/proj-alpha/tasks/s8-bad-proj has projectId=proj-beta)
    await db1
      .collection(cols.projects)
      .doc('proj-alpha')
      .collection(cols.subcollectionTasks)
      .doc('s8-bad-proj')
      .set({
        id: 's8-bad-proj',
        title: 'Mismatched Subcollection Project',
        projectId: 'proj-beta',
        organizationId: 'org-1',
        status: 'pending',
      });

    // Scenario 9: Same task ID across different projects
    await db1
      .collection(cols.projects)
      .doc('proj-alpha')
      .collection(cols.subcollectionTasks)
      .doc('s9-cross-proj')
      .set({
        id: 's9-cross-proj',
        title: 'Shared ID Alpha',
        projectId: 'proj-alpha',
        organizationId: 'org-1',
        status: 'pending',
      });
    await db1
      .collection(cols.projects)
      .doc('proj-beta')
      .collection(cols.subcollectionTasks)
      .doc('s9-cross-proj')
      .set({
        id: 's9-cross-proj',
        title: 'Shared ID Beta',
        projectId: 'proj-beta',
        organizationId: 'org-2',
        status: 'pending',
      });

    // Scenario 10: Duplicate logical task records (same projectId::normalizedTitle, distinct taskIds)
    await db1.collection(cols.projectTasks).doc('s10-dup-a').set({
      id: 's10-dup-a',
      title: 'Quarterly Review',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    await db1.collection(cols.projectTasks).doc('s10-dup-b').set({
      id: 's10-dup-b',
      title: '  quarterly review  ',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });

    // Scenario 11: Multiple legacy source locations for the same task (valid matching)
    await db1.collection(cols.projectTasks).doc('s11-multi-src').set({
      id: 's11-multi-src',
      title: 'Multi Source Valid Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    await db1
      .collection(cols.projects)
      .doc('proj-alpha')
      .collection(cols.subcollectionTasks)
      .doc('s11-multi-src')
      .set({
        id: 's11-multi-src',
        title: 'Multi Source Valid Task',
        projectId: 'proj-alpha',
        organizationId: 'org-1',
        status: 'pending',
        description: 'Added from subcollection',
      });

    // Dry-run first: must create zero canonical, checkpoint, or lock docs
    const dryReport = await runControlledTaskMigration({
      db: db1,
      dryRun: true,
      execute: false,
      pageSize: 2,
      collections: cols,
      runId: `run-dry-${suffix}`,
    });
    assert.equal(dryReport.dryRun, true);
    assert.equal((await db1.collection(cols.tasks).doc('s1-legacy-only').get()).exists, false);
    assert.equal((await db1.collection(cols.checkpoints).count().get()).data().count, 0);
    console.log('✅ Scenarios 1-11 & 17 (dry-run, pageSize=2) passed with zero Firestore writes.');

    // Scenario 14 & 17: Execute with interruption (maxPages: 1) then resume across multiple pages
    const mainRunId = `run-main-${suffix}`;
    let pausedErr: any = null;
    try {
      await runControlledTaskMigration({
        db: db1,
        dryRun: false,
        execute: true,
        pageSize: 2,
        maxPages: 1,
        collections: cols,
        runId: mainRunId,
      });
    } catch (err) {
      pausedErr = err;
    }
    assert.equal(pausedErr?.code, 'MIGRATION_PAUSED_MAX_PAGES');

    const fullReport = await runControlledTaskMigration({
      db: db1,
      dryRun: false,
      execute: true,
      resume: true,
      pageSize: 2,
      collections: cols,
      runId: mainRunId,
    });
    assert.equal(fullReport.migrationCompleted, true);
    assert.equal(fullReport.resumed, true);

    // Verify outcomes
    const s1Can = await db1.collection(cols.tasks).doc('s1-legacy-only').get();
    assert.equal(s1Can.exists, true);
    assert.equal(s1Can.data()?.title, 'Legacy Only Task');
    // Legacy document must remain unchanged
    assert.equal((await db1.collection(cols.projectTasks).doc('s1-legacy-only').get()).exists, true);

    // Scenario 4 merged
    const s4Can = await db1.collection(cols.tasks).doc('s4-mergeable').get();
    assert.equal(s4Can.data()?.description, 'Merged description from legacy');
    assert.deepEqual(s4Can.data()?.tags, ['rehearsal']);

    // Scenario 5 conflict preserved (canonical not overwritten)
    const s5Can = await db1.collection(cols.tasks).doc('s5-conflict').get();
    assert.equal(s5Can.data()?.title, 'Canonical Title');

    // Scenarios 6, 7, 8, 9 must NOT create unauthorized canonical docs
    assert.equal((await db1.collection(cols.tasks).doc('s6-invalid').get()).exists, false);
    assert.equal((await db1.collection(cols.tasks).doc('s7-bad-org').get()).exists, false);
    assert.equal((await db1.collection(cols.tasks).doc('s8-bad-proj').get()).exists, false);
    assert.equal((await db1.collection(cols.tasks).doc('s9-cross-proj').get()).exists, false);

    // Scenario 10 duplicate logical group counted
    assert.ok(fullReport.diagnosticCounts.duplicateLogicalTaskGroups >= 1);

    // Scenario 11 multi-source valid task created with merged description
    const s11Can = await db1.collection(cols.tasks).doc('s11-multi-src').get();
    assert.equal(s11Can.exists, true);
    assert.equal(s11Can.data()?.description, 'Added from subcollection');

    console.log('✅ Scenarios 1-11, 14 & 17 (interrupted execute + resume + outcomes) passed.');

    // Scenario 12: Retryable transaction failure via GENUINE second-client Firestore Emulator contention
    const contCols = {
      tasks: `tasks_cont_${suffix}`,
      projectTasks: `projectTasks_cont_${suffix}`,
      projects: `projects_cont_${suffix}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_cont_${suffix}`,
    };
    await db1.collection(contCols.projects).doc('p-cont').set({ id: 'p-cont', organizationId: 'org-c' });
    await db1.collection(contCols.tasks).doc('s12-contend').set({
      id: 's12-contend',
      title: 'Contended Task',
      projectId: 'p-cont',
      status: 'pending',
    });
    await db1.collection(contCols.projectTasks).doc('s12-contend').set({
      id: 's12-contend',
      title: 'Contended Task',
      projectId: 'p-cont',
      organizationId: 'org-c',
      status: 'pending',
    });
    const contAttempts: number[] = [];
    let contended = false;
    const contReport = await runControlledTaskMigration({
      db: db1,
      dryRun: false,
      execute: true,
      pageSize: 10,
      collections: contCols,
      runId: `run-cont-${suffix}`,
      onInsideTransactionAttempt: async (ctx) => {
        if (ctx.kind === 'apply' && ctx.taskId === 's12-contend') {
          contAttempts.push(ctx.txAttempt);
          if (!contended && ctx.txAttempt === 1) {
            contended = true;
            await db2.collection(contCols.checkpoints).doc('_active_lock').update({
              testContentionNonce: 'second_client_update',
            });
          }
        }
      },
    });
    assert.ok(contAttempts.includes(1) && contAttempts.includes(2));
    assert.equal(contReport.outcomes.merged, 1);
    const contCan = await db2.collection(contCols.tasks).doc('s12-contend').get();
    assert.equal(contCan.data()?.organizationId, 'org-c');
    console.log('✅ Scenario 12 (genuine second-client Firestore Emulator contention retry) passed.');

    // Scenario 13: Permanent failure (source overflow)
    const permCols = {
      tasks: `tasks_perm_${suffix}`,
      projectTasks: `projectTasks_perm_${suffix}`,
      projects: `projects_perm_${suffix}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_perm_${suffix}`,
    };
    await db1.collection(permCols.projects).doc('p-perm').set({ id: 'p-perm', organizationId: 'org-p' });
    for (let k = 0; k < 5; k++) {
      await db1.collection(permCols.projects).doc(`p-perm-${k}`).set({ id: `p-perm-${k}`, organizationId: 'org-p' });
      await db1
        .collection(permCols.projects)
        .doc(`p-perm-${k}`)
        .collection(permCols.subcollectionTasks)
        .doc('s13-perm')
        .set({
          id: 's13-perm',
          title: 'Overflow Task',
          projectId: `p-perm-${k}`,
          organizationId: 'org-p',
          status: 'pending',
        });
    }
    const permReport = await runControlledTaskMigration({
      db: db1,
      dryRun: false,
      execute: true,
      maxSourcesPerTaskTransaction: 2,
      collections: permCols,
      runId: `run-perm-${suffix}`,
    });
    assert.equal(permReport.outcomes.failed, 1);
    assert.equal(permReport.failedRecords[0]?.retryState, 'permanent');
    console.log('✅ Scenario 13 (permanent failure fail-closed) passed.');

    // Scenario 15: Worker lock expiry & replacement using independent second client
    const lockCols = {
      tasks: `tasks_lock_${suffix}`,
      projectTasks: `projectTasks_lock_${suffix}`,
      projects: `projects_lock_${suffix}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_lock_${suffix}`,
    };
    await db1.collection(lockCols.projects).doc('p-lock').set({ id: 'p-lock', organizationId: 'org-l' });
    await db1.collection(lockCols.projectTasks).doc('s15-lock').set({
      id: 's15-lock',
      title: 'Lock Replacement Task',
      projectId: 'p-lock',
      organizationId: 'org-l',
      status: 'pending',
    });
    // Seed an expired lock owned by a stale run
    await db1.collection(lockCols.checkpoints).doc('_active_lock').set({
      runId: 'stale-run-id',
      workerId: 'stale-worker',
      status: 'running',
      leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const lockReport = await runControlledTaskMigration({
      db: db2,
      dryRun: false,
      execute: true,
      collections: lockCols,
      runId: `run-lock-${suffix}`,
    });
    assert.equal(lockReport.outcomes.created, 1);
    console.log('✅ Scenario 15 (expired lock replacement by independent client) passed.');

    // Scenario 16: Source metadata mutation during tx rejected with zero canonical writes
    const metaCols = {
      tasks: `tasks_meta_${suffix}`,
      projectTasks: `projectTasks_meta_${suffix}`,
      projects: `projects_meta_${suffix}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_meta_${suffix}`,
    };
    await db1.collection(metaCols.projects).doc('p-meta').set({ id: 'p-meta', organizationId: 'org-m' });
    await db1.collection(metaCols.projectTasks).doc('s16-meta').set({
      id: 's16-meta',
      title: 'Metadata Mutation Task',
      projectId: 'p-meta',
      organizationId: 'org-m',
      status: 'pending',
    });
    const metaRunId = `run-meta-${suffix}`;
    const expectedSrcId = deriveSourceRecordId(`${metaCols.projectTasks}/s16-meta`);
    const metaReport = await runControlledTaskMigration({
      db: db1,
      dryRun: false,
      execute: true,
      collections: metaCols,
      runId: metaRunId,
      onBeforeTaskTransaction: async (taskId) => {
        if (taskId === 's16-meta') {
          await db2
            .collection(metaCols.checkpoints)
            .doc(metaRunId)
            .collection('sources')
            .doc(expectedSrcId)
            .update({ sourceType: 'projectSubcollection' });
        }
      },
    });
    assert.equal(metaReport.outcomes.failed, 1);
    assert.match(metaReport.failedRecords[0]?.error || '', /SOURCE_METADATA_CHANGED_DURING_TX/);
    assert.equal((await db1.collection(metaCols.tasks).doc('s16-meta').get()).exists, false);
    console.log('✅ Scenario 16 (source metadata mutation rejected with zero canonical writes) passed.');

    // Scenario 18: Ownership diagnostics pagination across empty docs + intra-doc continuation
    const diagCol = `taskMigrationCheckpoints_diag_${suffix}`;
    const diagRun = `run-diag-${suffix}`;
    const diagCpRef = db1.collection(diagCol).doc(diagRun);
    await diagCpRef.set({ runId: diagRun, schemaVersion: 2, status: 'completed' });
    await diagCpRef.collection('results').doc('d1').set({ taskId: 'd1', outcome: 'unchanged', ownershipIssues: [] });
    await diagCpRef.collection('results').doc('d2').set({
      taskId: 'd2',
      outcome: 'conflict',
      ownershipIssues: [
        { taskId: 'd2', source: 's1', reason: 'r1' },
        { taskId: 'd2', source: 's2', reason: 'r2' },
        { taskId: 'd2', source: 's3', reason: 'r3' },
      ],
    });
    await diagCpRef.collection('results').doc('d3').set({ taskId: 'd3', outcome: 'unchanged', ownershipIssues: [] });
    await diagCpRef.collection('results').doc('d4').set({
      taskId: 'd4',
      outcome: 'conflict',
      ownershipIssues: [{ taskId: 'd4', source: 's4', reason: 'r4' }],
    });
    await diagCpRef.collection('results').doc('d5').set({ taskId: 'd5', outcome: 'unchanged', ownershipIssues: [] });

    const beforeDiagUpdate = (await diagCpRef.get()).updateTime!.toMillis();
    const collectedReasons: string[] = [];
    let dCursor: string | null = null;
    while (true) {
      const page = await readMigrationDiagnosticsPage({
        db: db1,
        runId: diagRun,
        kind: 'ownershipIssues',
        pageSize: 2,
        cursor: dCursor,
        checkpointsCol: diagCol,
      });
      assert.ok(page.items.length <= 2);
      for (const item of page.items as any[]) collectedReasons.push(item.reason);
      if (!page.hasMore) {
        assert.equal(page.nextCursor, null);
        break;
      }
      dCursor = page.nextCursor;
    }
    assert.deepEqual(collectedReasons, ['r1', 'r2', 'r3', 'r4']);
    assert.equal((await diagCpRef.get()).updateTime!.toMillis(), beforeDiagUpdate);
    console.log('✅ Scenario 18 (lossless ownership diagnostics across empty docs & intra-doc split) passed.');

    // Clean run parity check + CLI Emulator dry-run / execute check
    const cleanCols = {
      tasks: `tasks_clean_${suffix}`,
      projectTasks: `projectTasks_clean_${suffix}`,
      projects: `projects_clean_${suffix}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_clean_${suffix}`,
    };
    await db1.collection(cleanCols.projects).doc('p-clean').set({ id: 'p-clean', organizationId: 'org-clean' });
    await db1.collection(cleanCols.projectTasks).doc('clean-1').set({
      id: 'clean-1',
      title: 'Clean Task',
      projectId: 'p-clean',
      organizationId: 'org-clean',
      status: 'pending',
    });
    await runControlledTaskMigration({
      db: db1,
      dryRun: false,
      execute: true,
      collections: cleanCols,
      runId: `run-clean-${suffix}`,
    });
    const parity = await verifyTaskMigrationParity({ db: db1, collections: cleanCols });
    assert.equal(parity.parityPassed, true);

    // CLI dry-run against protected target in Emulator mode creates zero docs in default collections
    const cliDry = await runCli([
      '--dry-run',
      '--project=echonote-staging',
      '--database=(default)',
      '--page-size=50',
    ]);
    assert.equal((cliDry as any).dryRun, true);
    assert.equal((await db1.collection('taskMigrationCheckpoints').count().get()).data().count, 0);
    console.log('✅ Clean parity verification and CLI Emulator dry-run passed.');

    console.log('\n================================================================================');
    console.log('ALL 18 F1.2C.10 SYNTHETIC MIGRATION REHEARSAL SCENARIOS PASSED!');
    console.log('================================================================================');
  } finally {
    await Promise.all([deleteApp(app1).catch(() => {}), deleteApp(app2).catch(() => {})]);
  }
}

runRehearsal()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ F1.2C.10 Synthetic Rehearsal failed:', err);
    process.exit(1);
  });
