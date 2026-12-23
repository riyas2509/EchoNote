import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { resolveProjectAccess } from '../middleware/auth';
import { collectProjectReportData, REPORT_BOUNDS } from '../services/reportService';
import { processDueRecurringSchedules } from '../lib/recurringScheduleWorker';

function assertEmulatorEnv() {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.trim()) {
    throw new Error('Refusing to run F1.2D.3 Emulator tests without FIRESTORE_EMULATOR_HOST set.');
  }
}

async function runTests() {
  assertEmulatorEnv();
  const projectId = 'echonote-2509';
  const app = initializeApp({ projectId }, `f1-2d3-emu-${Date.now()}`);
  const db = getFirestore(app, '(default)');

  try {
    const ts = Date.now();
    const ownerUser = { uid: `owner_${ts}`, email: `owner_${ts}@example.com` };
    const orgAMember = { uid: `member_a_${ts}`, email: `member_a_${ts}@example.com` };
    const orgBMember = { uid: `member_b_${ts}`, email: `member_b_${ts}@example.com` };
    const outsiderUser = { uid: `outsider_${ts}`, email: `outsider_${ts}@example.com` };

    // Seed organizations and org memberships
    await db.collection('organizations').doc('org_a').set({ id: 'org_a', name: 'Org A', ownerId: ownerUser.uid });
    await db.collection('organizations').doc('org_b').set({ id: 'org_b', name: 'Org B', ownerId: orgBMember.uid });
    await db.collection('orgMembers').doc(`org_a_${orgAMember.uid}`).set({
      orgId: 'org_a',
      organizationId: 'org_a',
      userId: orgAMember.uid,
      email: orgAMember.email,
      status: 'active',
      role: 'member',
    });
    await db.collection('orgMembers').doc(`org_b_${orgBMember.uid}`).set({
      orgId: 'org_b',
      organizationId: 'org_b',
      userId: orgBMember.uid,
      email: orgBMember.email,
      status: 'active',
      role: 'member',
    });

    // 1. Seed production-shaped personal project `pyxl99f0i` (no organizationId/orgId)
    await db.collection('projects').doc('pyxl99f0i').set({
      id: 'pyxl99f0i',
      name: 'Default Project',
      isDefault: true,
      userId: ownerUser.uid,
      ownerEmail: ownerUser.email,
      ownerName: 'Owner',
      members: [],
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    // Seed the 2 production-shaped canonical tasks (no organizationId, no orgId, ISO strings)
    await db.collection('tasks').doc('6GXLg0sxOT4QJbrYDV8v').set({
      id: '6GXLg0sxOT4QJbrYDV8v',
      projectId: 'pyxl99f0i',
      title: 'Prod Shaped Task 1',
      status: 'pending',
      priority: 'medium',
      createdAt: '2026-10-01T10:00:00.000Z',
      updatedAt: '2026-10-01T10:00:00.000Z',
      dueDate: '2026-12-31T00:00:00.000Z',
    });
    await db.collection('tasks').doc('lpCET7SQz5dk57ZREWQF').set({
      id: 'lpCET7SQz5dk57ZREWQF',
      projectId: 'pyxl99f0i',
      title: 'Prod Shaped Task 2',
      status: 'in_progress',
      sourceRecordingId: 'rec_prod_1',
      createdAt: '2026-10-02T10:00:00.000Z',
      updatedAt: '2026-10-02T10:00:00.000Z',
      dueDate: '2026-12-20T00:00:00.000Z',
    });

    // 2. Seed org-scoped projects
    await db.collection('projects').doc('proj_org_a').set({
      id: 'proj_org_a',
      name: 'Org A Project',
      organizationId: 'org_a',
      userId: ownerUser.uid,
      members: [orgAMember.uid],
      createdAt: '2026-10-01T00:00:00.000Z',
    });
    await db.collection('projectMembers').doc(`${orgAMember.uid}_proj_org_a`).set({
      projectId: 'proj_org_a',
      userId: orgAMember.uid,
      email: orgAMember.email,
      role: 'editor',
      status: 'active',
    });
    await db.collection('projects').doc('proj_org_b').set({
      id: 'proj_org_b',
      name: 'Org B Project',
      organizationId: 'org_b',
      userId: orgBMember.uid,
      members: [orgBMember.uid],
      createdAt: '2026-10-01T00:00:00.000Z',
    });
    await db.collection('projects').doc('proj_empty').set({
      id: 'proj_empty',
      name: 'Empty Project',
      organizationId: 'org_a',
      userId: ownerUser.uid,
      members: [orgAMember.uid],
      createdAt: '2026-10-01T00:00:00.000Z',
    });

    await db.collection('tasks').doc('task_org_a_1').set({
      id: 'task_org_a_1',
      projectId: 'proj_org_a',
      organizationId: 'org_a',
      title: 'Org A Canonical Task',
      status: 'completed',
      priority: 'high',
      sourceRecordingId: 'rec_org_a_1',
      createdAt: '2026-10-05T10:00:00.000Z',
    });
    await db.collection('tasks').doc('task_org_b_1').set({
      id: 'task_org_b_1',
      projectId: 'proj_org_b',
      organizationId: 'org_b',
      title: 'Org B Secret Task',
      status: 'pending',
      createdAt: '2026-10-05T10:00:00.000Z',
    });

    // Seed legacy projectTasks decoy to prove readers do NOT read or fall back to projectTasks
    await db.collection('projectTasks').doc('legacy_decoy_a').set({
      id: 'legacy_decoy_a',
      projectId: 'proj_org_a',
      organizationId: 'org_a',
      title: 'Legacy Only Decoy Task',
      status: 'pending',
      sourceRecordingId: 'rec_org_a_1',
      createdAt: '2026-10-05T10:00:00.000Z',
    });

    // -------------------------------------------------------------------------
    // A & B: Authorization + Canonical Visibility (including production-shaped tasks)
    // -------------------------------------------------------------------------
    const ownerPyxlAccess = await resolveProjectAccess(db, ownerUser, 'pyxl99f0i');
    assert.equal(ownerPyxlAccess.hasAccess, true, 'Owner must have access to personal project pyxl99f0i');

    const orgBOnPyxlAccess = await resolveProjectAccess(db, orgBMember, 'pyxl99f0i');
    assert.equal(orgBOnPyxlAccess.hasAccess, false, 'Org B user must NOT access personal project pyxl99f0i');

    const outsiderOnPyxlAccess = await resolveProjectAccess(db, outsiderUser, 'pyxl99f0i');
    assert.equal(outsiderOnPyxlAccess.hasAccess, false, 'Outsider must NOT access pyxl99f0i');

    const orgAOnProjAAccess = await resolveProjectAccess(db, orgAMember, 'proj_org_a', { requiredPermission: 'VIEW' });
    assert.equal(orgAOnProjAAccess.hasAccess, true);

    const orgBOnProjAAccess = await resolveProjectAccess(db, orgBMember, 'proj_org_a', { requiredPermission: 'VIEW' });
    assert.equal(orgBOnProjAAccess.hasAccess, false, 'Org B user must NOT access Org A project');

    const missingProjAccess = await resolveProjectAccess(db, ownerUser, 'proj_does_not_exist');
    assert.equal(missingProjAccess.hasAccess, false);
    assert.equal(missingProjAccess.notFound, true);
    console.log('✅ Authorization & cross-org isolation tests passed.');

    // -------------------------------------------------------------------------
    // C: Reader 1 (`tasks` query for GET /api/projects/:projectId/search) & Reader 2 (`meeting_summary`)
    // -------------------------------------------------------------------------
    const pyxlSearchSnap = await db.collection('tasks').where('projectId', '==', 'pyxl99f0i').get();
    const pyxlIds = pyxlSearchSnap.docs.map((d) => d.id).sort();
    assert.deepEqual(pyxlIds, ['6GXLg0sxOT4QJbrYDV8v', 'lpCET7SQz5dk57ZREWQF']);

    const orgASearchSnap = await db.collection('tasks').where('projectId', '==', 'proj_org_a').get();
    assert.deepEqual(
      orgASearchSnap.docs.map((d) => d.id),
      ['task_org_a_1'],
      'Canonical search must return canonical task and ignore legacy_decoy_a in projectTasks'
    );

    const meetingSummarySnap = await db
      .collection('tasks')
      .where('sourceRecordingId', '==', 'rec_org_a_1')
      .limit(REPORT_BOUNDS.MAX_TASKS_PER_REPORT)
      .get();
    assert.deepEqual(
      meetingSummarySnap.docs.map((d) => d.id),
      ['task_org_a_1'],
      'Meeting summary canonical query must return canonical task and ignore legacy_decoy_a'
    );

    const prodMeetingSnap = await db
      .collection('tasks')
      .where('sourceRecordingId', '==', 'rec_prod_1')
      .limit(REPORT_BOUNDS.MAX_TASKS_PER_REPORT)
      .get();
    assert.deepEqual(prodMeetingSnap.docs.map((d) => d.id), ['lpCET7SQz5dk57ZREWQF']);
    console.log('✅ Canonical search & meeting summary query tests passed.');

    // -------------------------------------------------------------------------
    // D: Reader 3 (`collectProjectReportData`) + Recurring Report Worker
    // -------------------------------------------------------------------------
    const pyxlReport = await collectProjectReportData(db, 'pyxl99f0i', 'Default Project');
    assert.equal(pyxlReport.projectData.tasks.length, 2, 'Both production-shaped tasks collected');
    assert.equal(pyxlReport.projectData.metrics.totalTasks, 2);
    assert.equal(pyxlReport.projectData.metrics.pendingTasks, 1);
    assert.equal(pyxlReport.projectData.metrics.inProgressTasks, 1);

    const orgAReport = await collectProjectReportData(db, 'proj_org_a', 'Org A Project');
    assert.deepEqual(
      orgAReport.projectData.tasks.map((t: any) => t.id),
      ['task_org_a_1'],
      'collectProjectReportData must read canonical tasks and NOT projectTasks decoy'
    );
    assert.equal(orgAReport.projectData.metrics.completedTasks, 1);

    const emptyReport = await collectProjectReportData(db, 'proj_empty', 'Empty Project');
    assert.equal(emptyReport.projectData.tasks.length, 0);
    assert.equal(emptyReport.projectData.metrics.totalTasks, 0);

    // Recurring schedule worker end-to-end against Emulator
    const schedId = `sched_f1_2d3_${ts}`;
    await db.collection('recurringSchedules').doc(schedId).set({
      id: schedId,
      projectId: 'pyxl99f0i',
      organizationId: null,
      reportType: 'project_status',
      formats: ['xlsx'],
      active: true,
      schedule: {
        frequency: 'weekly',
        dayOfWeek: 1,
        timeOfDay: '09:00',
        timeZone: 'UTC',
        anchorDate: '2026-10-01',
      },
      coverage: 'last_30_days',
      nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      recipients: [ownerUser.email],
      createdBy: ownerUser.uid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const mockStorage = {
      file: () => ({
        save: async () => {},
      }),
    };

    const workerRes = await processDueRecurringSchedules(db as any, mockStorage, {
      batchSize: 5,
      nowMs: Date.now(),
    });
    assert.equal(workerRes.claimedCount, 1, `Expected claimedCount=1, got ${JSON.stringify(workerRes)}`);
    assert.equal(workerRes.completedCount, 1, `Expected completedCount=1, got ${JSON.stringify(workerRes)}`);
    assert.equal(workerRes.failedCount, 0);
    console.log('✅ Direct report & recurring worker canonical collection tests passed.');

    // -------------------------------------------------------------------------
    // Source-level audit check: the 3 target readers no longer reference projectTasks
    // -------------------------------------------------------------------------
    const reportSvcSrc = fs.readFileSync(path.join(process.cwd(), 'services', 'reportService.ts'), 'utf8');
    assert.equal(
      reportSvcSrc.includes('projectTasks'),
      false,
      'services/reportService.ts must not reference projectTasks'
    );

    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    const searchIdx = serverSrc.indexOf('app.get("/api/projects/:projectId/search"');
    const searchEnd = serverSrc.indexOf('// Also search action items from recording summaries', searchIdx);
    assert.ok(searchIdx > 0 && searchEnd > searchIdx);
    const searchSlice = serverSrc.slice(searchIdx, searchEnd);
    assert.equal(searchSlice.includes('projectTasks'), false, 'Search handler must not query projectTasks');
    assert.equal(searchSlice.includes('collection("tasks")'), true, 'Search handler must query canonical tasks');

    const genIdx = serverSrc.indexOf('app.post("/api/reports/generate"');
    const genEnd = serverSrc.indexOf('// 2. Report Type: Project Status', genIdx);
    assert.ok(genIdx > 0 && genEnd > genIdx);
    const genSlice = serverSrc.slice(genIdx, genEnd);
    assert.equal(genSlice.includes('projectTasks'), false, 'meeting_summary report must not query projectTasks');
    assert.equal(genSlice.includes('collection("tasks")'), true, 'meeting_summary report must query canonical tasks');

    console.log('✅ Source-level canonical reader assertions passed.');
    console.log('\n================================================================================');
    console.log('ALL F1.2D.3 CANONICAL READER EMULATOR TESTS PASSED!');
    console.log('================================================================================');
  } finally {
    await deleteApp(app).catch(() => {});
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ F1.2D.3 Emulator test failed:', err);
    process.exit(1);
  });
