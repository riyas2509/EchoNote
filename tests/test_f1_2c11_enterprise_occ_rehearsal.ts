import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { FieldPath, getFirestore, type CollectionReference, type Firestore } from 'firebase-admin/firestore';
import {
  deriveSourceRecordId,
  readMigrationDiagnosticsPage,
  runControlledTaskMigration,
  verifyTaskMigrationParity,
} from '../lib/taskMigrationService';
import { isTrustedFirestoreEmulatorHost } from '../scripts/migrate-tasks-to-canonical';
import {
  assertIsolatedEnterpriseTestEnv,
  createIsolatedEnterpriseTestClients,
} from './helpers/enterpriseOccTestConfig';

const APPROVED_PREFIXES = [
  'tasks_mig_reh_',
  'projectTasks_mig_reh_',
  'projects_mig_reh_',
  'taskMigrationCheckpoints_mig_reh_',
];

const DEFAULT_COLLECTIONS = new Set([
  'tasks',
  'projectTasks',
  'projects',
  'taskMigrationCheckpoints',
  'taskMigrationLocks',
]);

async function deleteCollectionBounded(
  db: Firestore,
  colRef: CollectionReference,
  runId: string
): Promise<number> {
  const rootColName = colRef.path.split('/')[0];
  if (
    DEFAULT_COLLECTIONS.has(rootColName) ||
    !rootColName.includes(runId) ||
    !APPROVED_PREFIXES.some((p) => rootColName.startsWith(p))
  ) {
    throw new Error(`Refusing unsafe cleanup on collection '${colRef.path}' for runId '${runId}'.`);
  }

  let deleted = 0;
  while (true) {
    const snap = await colRef.orderBy(FieldPath.documentId()).limit(100).get();
    if (snap.empty) break;

    for (const docSnap of snap.docs) {
      const subCols = await docSnap.ref.listCollections();
      for (const subCol of subCols) {
        deleted += await deleteCollectionBounded(db, subCol, runId);
      }
    }

    const batch = db.batch();
    for (const docSnap of snap.docs) {
      batch.delete(docSnap.ref);
      deleted++;
    }
    await batch.commit();
    if (snap.size < 100) break;
  }
  return deleted;
}

async function verifyCollectionEmpty(colRef: CollectionReference, remainingPaths: string[]): Promise<void> {
  const snap = await colRef.limit(1).get();
  if (!snap.empty) {
    remainingPaths.push(snap.docs[0].ref.path);
  }
  const docRefs = await colRef.listDocuments();
  for (const docRef of docRefs) {
    const subCols = await docRef.listCollections();
    for (const subCol of subCols) {
      await verifyCollectionEmpty(subCol, remainingPaths);
    }
    if (snap.empty) {
      // Check if phantom parent doc still has nested subcollections
      const subSnap = subCols.length > 0 ? await subCols[0].limit(1).get() : null;
      if (subSnap && !subSnap.empty) {
        remainingPaths.push(subSnap.docs[0].ref.path);
      }
    }
  }
}

async function runEnterpriseRehearsal() {
  const isEmulatorMode = process.argv.includes('--emulator');
  let projectId: string;
  let databaseId: string;
  let primaryApp: App;
  let independentApp: App;
  let primaryDb: Firestore;
  let independentDb: Firestore;

  if (isEmulatorMode) {
    const emuHost = process.env.FIRESTORE_EMULATOR_HOST;
    if (!isTrustedFirestoreEmulatorHost(emuHost)) {
      throw new Error(
        `Refusing --emulator rehearsal without a trusted loopback FIRESTORE_EMULATOR_HOST (got '${emuHost ?? ''}').`
      );
    }
    projectId = 'echonote-staging';
    databaseId = '(default)';
    primaryApp = initializeApp({ projectId }, `rehearsal-emu-primary-${Date.now()}`);
    independentApp = initializeApp({ projectId }, `rehearsal-emu-independent-${Date.now()}`);
    primaryDb = getFirestore(primaryApp, databaseId);
    independentDb = getFirestore(independentApp, databaseId);
  } else {
    ({ projectId, databaseId } = assertIsolatedEnterpriseTestEnv());
    ({ primaryApp, independentApp, primaryDb, independentDb } = createIsolatedEnterpriseTestClients());
  }

  const runId = `f1_2c11_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const createdRootCollections: string[] = [];

  const registerCols = (tag: string) => {
    const cols = {
      tasks: `tasks_mig_reh_${runId}_${tag}`,
      projectTasks: `projectTasks_mig_reh_${runId}_${tag}`,
      projects: `projects_mig_reh_${runId}_${tag}`,
      subcollectionTasks: 'tasks',
      checkpoints: `taskMigrationCheckpoints_mig_reh_${runId}_${tag}`,
    };
    createdRootCollections.push(cols.tasks, cols.projectTasks, cols.projects, cols.checkpoints);
    return cols;
  };

  console.log(`=== F1.2C.11 Enterprise/Optimistic Rehearsal Starting ===`);
  console.log(JSON.stringify({ projectId, databaseId, runId }));

  let mainError: unknown = null;
  try {
    // -------------------------------------------------------------------------
    // Part 1: Scenarios 1-11, 14, 17 (Main Matrix + Interrupted Resume + Multi-page)
    // -------------------------------------------------------------------------
    const cols = registerCols('main');

    await primaryDb.collection(cols.projects).doc('proj-alpha').set({
      id: 'proj-alpha',
      organizationId: 'org-1',
      ownerId: 'user-1',
    });
    await primaryDb.collection(cols.projects).doc('proj-beta').set({
      id: 'proj-beta',
      organizationId: 'org-2',
      ownerId: 'user-2',
    });

    // 1. Legacy-only
    await primaryDb.collection(cols.projectTasks).doc('s1-legacy-only').set({
      id: 's1-legacy-only',
      title: 'Legacy Only Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    // 2. Canonical-only
    await primaryDb.collection(cols.tasks).doc('s2-canonical-only').set({
      id: 's2-canonical-only',
      title: 'Canonical Only Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'completed',
    });
    // 3. Matching
    const matchDoc = {
      id: 's3-matching',
      title: 'Matching Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'in_progress',
    };
    await primaryDb.collection(cols.tasks).doc('s3-matching').set(matchDoc);
    await primaryDb.collection(cols.projectTasks).doc('s3-matching').set(matchDoc);
    // 4. Safe additive merge
    await primaryDb.collection(cols.tasks).doc('s4-mergeable').set({
      id: 's4-mergeable',
      title: 'Mergeable Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    await primaryDb.collection(cols.projectTasks).doc('s4-mergeable').set({
      id: 's4-mergeable',
      title: 'Mergeable Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
      description: 'Merged from legacy in Enterprise DB',
      tags: ['enterprise-occ'],
    });
    // 5. Conflict
    await primaryDb.collection(cols.tasks).doc('s5-conflict').set({
      id: 's5-conflict',
      title: 'Canonical Title',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'completed',
    });
    await primaryDb.collection(cols.projectTasks).doc('s5-conflict').set({
      id: 's5-conflict',
      title: 'Conflicting Legacy Title',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    // 6. Invalid
    await primaryDb.collection(cols.projectTasks).doc('s6-invalid').set({
      id: 's6-invalid',
      status: 'pending',
    });
    // 7. Organization ownership mismatch
    await primaryDb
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
    // 8. Incorrect project ownership
    await primaryDb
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
    // 9. Identical task ID across projects
    await primaryDb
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
    await primaryDb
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
    // 10. Duplicate logical tasks
    await primaryDb.collection(cols.projectTasks).doc('s10-dup-a').set({
      id: 's10-dup-a',
      title: 'Quarterly Review',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    await primaryDb.collection(cols.projectTasks).doc('s10-dup-b').set({
      id: 's10-dup-b',
      title: '  quarterly review  ',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    // 11. Multiple valid legacy source locations
    await primaryDb.collection(cols.projectTasks).doc('s11-multi-src').set({
      id: 's11-multi-src',
      title: 'Multi Source Valid Task',
      projectId: 'proj-alpha',
      organizationId: 'org-1',
      status: 'pending',
    });
    await primaryDb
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

    // Interrupt after 1 page then resume
    const mainMigRunId = `run_main_${runId}`;
    let pausedErr: any = null;
    try {
      await runControlledTaskMigration({
        db: primaryDb,
        dryRun: false,
        execute: true,
        pageSize: 2,
        maxPages: 1,
        collections: cols,
        runId: mainMigRunId,
      });
    } catch (err) {
      pausedErr = err;
    }
    assert.equal(pausedErr?.code, 'MIGRATION_PAUSED_MAX_PAGES');

    const mainReport = await runControlledTaskMigration({
      db: primaryDb,
      dryRun: false,
      execute: true,
      resume: true,
      pageSize: 2,
      collections: cols,
      runId: mainMigRunId,
    });
    assert.equal(mainReport.migrationCompleted, true);
    assert.equal(mainReport.resumed, true);
    assert.equal((await primaryDb.collection(cols.tasks).doc('s1-legacy-only').get()).exists, true);
    assert.equal(
      (await primaryDb.collection(cols.tasks).doc('s4-mergeable').get()).data()?.description,
      'Merged from legacy in Enterprise DB'
    );
    assert.equal((await primaryDb.collection(cols.tasks).doc('s5-conflict').get()).data()?.title, 'Canonical Title');
    assert.equal((await primaryDb.collection(cols.tasks).doc('s6-invalid').get()).exists, false);
    assert.equal((await primaryDb.collection(cols.tasks).doc('s7-bad-org').get()).exists, false);
    assert.equal((await primaryDb.collection(cols.tasks).doc('s8-bad-proj').get()).exists, false);
    assert.equal((await primaryDb.collection(cols.tasks).doc('s9-cross-proj').get()).exists, false);
    assert.ok(mainReport.diagnosticCounts.duplicateLogicalTaskGroups >= 1);
    assert.equal(
      (await primaryDb.collection(cols.tasks).doc('s11-multi-src').get()).data()?.description,
      'Added from subcollection'
    );
    console.log('✅ Scenarios 1-11, 14, 17 passed on Enterprise/Optimistic DB.');
    console.log('MAIN_REPORT_SUMMARY:', JSON.stringify({
      outcomes: mainReport.outcomes,
      diagnosticCounts: mainReport.diagnosticCounts,
      scanned: mainReport.scanned,
    }));

    // -------------------------------------------------------------------------
    // Part 2: Scenario 12 — Genuine Enterprise OCC Transaction Contention
    // -------------------------------------------------------------------------
    const contCols = registerCols('cont');
    await primaryDb.collection(contCols.projects).doc('p-cont').set({ id: 'p-cont', organizationId: 'org-c' });
    const contDocRef = primaryDb.collection(contCols.tasks).doc('s12-contend');
    await contDocRef.set({
      id: 's12-contend',
      title: 'Enterprise OCC Task',
      projectId: 'p-cont',
      status: 'pending',
    });
    await primaryDb.collection(contCols.projectTasks).doc('s12-contend').set({
      id: 's12-contend',
      title: 'Enterprise OCC Task',
      projectId: 'p-cont',
      organizationId: 'org-c',
      status: 'pending',
    });

    const contAttempts: number[] = [];
    let contendedOnce = false;
    const contRunId = `run_cont_${runId}`;
    const contReport = await runControlledTaskMigration({
      db: primaryDb,
      dryRun: false,
      execute: true,
      pageSize: 10,
      collections: contCols,
      runId: contRunId,
      onInsideTransactionAttempt: async (ctx) => {
        if (ctx.kind === 'apply' && ctx.taskId === 's12-contend') {
          contAttempts.push(ctx.txAttempt);
          if (!contendedOnce && ctx.txAttempt === 1) {
            contendedOnce = true;
            if (isEmulatorMode) {
              await independentDb
                .collection(contCols.tasks)
                .doc('s12-contend')
                .update({ description: 'Concurrent OCC write by independentDb' });
            } else {
              await independentDb.runTransaction(async (tx2) => {
                const ref2 = independentDb.collection(contCols.tasks).doc('s12-contend');
                await tx2.get(ref2);
                tx2.update(ref2, { description: 'Concurrent OCC write by independentDb' });
              });
            }
          }
        }
      },
    });

    assert.equal(contendedOnce, true, 'Expected independentDb to contend once on attempt 1');
    assert.deepEqual(
      contAttempts,
      [1, 2],
      `Expected exact OCC retry attempt sequence [1, 2], got ${JSON.stringify(contAttempts)}`
    );
    const contFinalSnap = await independentDb.collection(contCols.tasks).doc('s12-contend').get();
    const contResultSnap = await independentDb
      .collection(contCols.checkpoints)
      .doc(contRunId)
      .collection('results')
      .doc('s12-contend')
      .get();
    assert.equal(contResultSnap.data()?.outcome, 'merged');
    assert.equal(contFinalSnap.data()?.description, 'Concurrent OCC write by independentDb');
    assert.equal(contFinalSnap.data()?.organizationId, 'org-c');
    assert.equal(contReport.outcomes.merged, 1);
    assert.equal(contReport.scanned.canonicalExamined, 1);

    console.log('✅ Scenario 12 (Genuine Enterprise OCC Contention) passed.');
    console.log('OCC_EVIDENCE:', JSON.stringify({
      attempts: contAttempts,
      contendedDocumentPath: contDocRef.path,
      independentWriteAtAttempt: 1,
      retried: contAttempts.length > 1,
      finalCanonicalData: contFinalSnap.data(),
      resultOutcome: contResultSnap.data()?.outcome,
      checkpointScanned: contReport.scanned,
    }));

    // -------------------------------------------------------------------------
    // Part 3: Scenario 13 (Permanent Failure)
    // -------------------------------------------------------------------------
    const permCols = registerCols('perm');
    for (let k = 0; k < 4; k++) {
      await primaryDb.collection(permCols.projects).doc(`p-perm-${k}`).set({ id: `p-perm-${k}`, organizationId: 'org-p' });
      await primaryDb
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
      db: primaryDb,
      dryRun: false,
      execute: true,
      maxSourcesPerTaskTransaction: 2,
      collections: permCols,
      runId: `run_perm_${runId}`,
    });
    assert.equal(permReport.outcomes.failed, 1);
    assert.equal(permReport.failedRecords[0]?.retryState, 'permanent');
    console.log('✅ Scenario 13 (Permanent overflow failure) passed.');

    // -------------------------------------------------------------------------
    // Part 4: Scenario 15 (Expired Lock Replacement)
    // -------------------------------------------------------------------------
    const lockCols = registerCols('lock');
    await primaryDb.collection(lockCols.projects).doc('p-lock').set({ id: 'p-lock', organizationId: 'org-l' });
    await primaryDb.collection(lockCols.projectTasks).doc('s15-lock').set({
      id: 's15-lock',
      title: 'Lock Replacement Task',
      projectId: 'p-lock',
      organizationId: 'org-l',
      status: 'pending',
    });
    await primaryDb.collection(lockCols.checkpoints).doc('_active_lock').set({
      runId: 'stale-run-id',
      workerId: 'stale-worker',
      status: 'running',
      leaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const lockReport = await runControlledTaskMigration({
      db: independentDb,
      dryRun: false,
      execute: true,
      collections: lockCols,
      runId: `run_lock_${runId}`,
    });
    assert.equal(lockReport.outcomes.created, 1);
    console.log('✅ Scenario 15 (Expired lock replacement) passed.');

    // -------------------------------------------------------------------------
    // Part 5: Scenario 16 (Source Metadata Mutation During Transaction)
    // -------------------------------------------------------------------------
    const metaCols = registerCols('meta');
    await primaryDb.collection(metaCols.projects).doc('p-meta').set({ id: 'p-meta', organizationId: 'org-m' });
    await primaryDb.collection(metaCols.projectTasks).doc('s16-meta').set({
      id: 's16-meta',
      title: 'Metadata Mutation Task',
      projectId: 'p-meta',
      organizationId: 'org-m',
      status: 'pending',
    });
    const metaRunId = `run_meta_${runId}`;
    const expectedSrcId = deriveSourceRecordId(`${metaCols.projectTasks}/s16-meta`);
    const metaReport = await runControlledTaskMigration({
      db: primaryDb,
      dryRun: false,
      execute: true,
      collections: metaCols,
      runId: metaRunId,
      onBeforeTaskTransaction: async (taskId) => {
        if (taskId === 's16-meta') {
          await independentDb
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
    assert.equal((await primaryDb.collection(metaCols.tasks).doc('s16-meta').get()).exists, false);
    console.log('✅ Scenario 16 (Source metadata mutation rejected) passed.');

    // -------------------------------------------------------------------------
    // Part 6: Scenario 18 (Lossless Ownership Diagnostics Pagination)
    // -------------------------------------------------------------------------
    const diagCols = registerCols('diag');
    const diagRun = `run_diag_${runId}`;
    const diagCpRef = primaryDb.collection(diagCols.checkpoints).doc(diagRun);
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
        db: primaryDb,
        runId: diagRun,
        kind: 'ownershipIssues',
        pageSize: 2,
        cursor: dCursor,
        checkpointsCol: diagCols.checkpoints,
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
    console.log('✅ Scenario 18 (Lossless ownership diagnostics pagination) passed.');

    // -------------------------------------------------------------------------
    // Part 7: Clean Parity Verification
    // -------------------------------------------------------------------------
    const cleanCols = registerCols('clean');
    await primaryDb.collection(cleanCols.projects).doc('p-clean').set({ id: 'p-clean', organizationId: 'org-clean' });
    await primaryDb.collection(cleanCols.projectTasks).doc('clean-1').set({
      id: 'clean-1',
      title: 'Clean Enterprise Task',
      projectId: 'p-clean',
      organizationId: 'org-clean',
      status: 'pending',
    });
    const cleanReport = await runControlledTaskMigration({
      db: primaryDb,
      dryRun: false,
      execute: true,
      collections: cleanCols,
      runId: `run_clean_${runId}`,
    });
    const cleanParity = await verifyTaskMigrationParity({ db: primaryDb, collections: cleanCols });
    assert.equal(cleanParity.parityPassed, true);
    console.log('✅ Clean parity verification passed.');
    console.log('CLEAN_PARITY:', JSON.stringify({ cleanOutcomes: cleanReport.outcomes, parityPassed: cleanParity.parityPassed }));

    console.log('\n================================================================================');
    console.log('ALL 18 F1.2C.11 REAL ENTERPRISE/OPTIMISTIC REHEARSAL SCENARIOS PASSED!');
    console.log('================================================================================');
  } catch (err) {
    mainError = err;
    throw err;
  } finally {
    const cleanupErrors: Error[] = [];
    try {
      let totalDeleted = 0;
      const cleanupDetails: Record<string, number> = {};
      const remainingPaths: string[] = [];

      for (const colName of createdRootCollections) {
        const colRef = primaryDb.collection(colName);
        const count = await deleteCollectionBounded(primaryDb, colRef, runId);
        cleanupDetails[colName] = count;
        totalDeleted += count;
        await verifyCollectionEmpty(colRef, remainingPaths);
      }

      if (remainingPaths.length > 0) {
        throw new Error(
          `Cleanup verification failed; remaining document/subcollection paths: ${remainingPaths.join(', ')}`
        );
      }

      console.log(
        'CLEANUP_SUMMARY:',
        JSON.stringify({
          runId,
          totalDeleted,
          collectionsCleaned: Object.keys(cleanupDetails).length,
          verifiedEmpty: true,
        })
      );
    } catch (cleanupErr) {
      const errObj = cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr));
      cleanupErrors.push(errObj);
      console.error('❌ Rehearsal document cleanup/verification failed:', errObj);
    } finally {
      const appResults = await Promise.allSettled([deleteApp(primaryApp), deleteApp(independentApp)]);
      for (const res of appResults) {
        if (res.status === 'rejected') {
          const appErr = res.reason instanceof Error ? res.reason : new Error(String(res.reason));
          cleanupErrors.push(appErr);
          console.error('❌ Firebase app cleanup failed:', appErr);
        }
      }
    }

    if (mainError === null && cleanupErrors.length > 0) {
      throw cleanupErrors[0];
    }
  }
}

runEnterpriseRehearsal()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ F1.2C.11 Enterprise Rehearsal failed:', err);
    process.exit(1);
  });
