/**
 * Feature 2 — Fix Group 2, Stage 3: Unified Task Status Semantics (D-1 to D-5)
 * Real Auth + Firestore Emulator Verification + Execution Signal Integration Tests
 *
 * Covers:
 * - D-1: GET /api/projects/:projectId/tasks (Option B prerequisite fulfillment & dependencyStatus)
 * - D-2: evaluateProjectTasksRisk via GET /api/projects/:projectId/tracking/insights
 * - D-3: POST /api/internal/tracking/sweep active-task filtering & deduplication
 * - D-4: lib/executionSignals.ts primary, fallback blockingPrerequisites, milestone & decision normalization
 * - D-5: lib/prerequisiteCompletionService.ts real Firestore Emulator coverage (10 scenarios)
 * - Scheduling caller consistency: handleDeadlinePropagationPreview passes resolution metadata
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { evaluateFactualExecutionSignals } from '../lib/executionSignals.ts';
import {
  executeTaskCompletionWithNotifications,
  findDownstreamCandidates,
  prepareCompletedPrerequisiteNotificationsForDependent,
} from '../lib/prerequisiteCompletionService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'echonote-2509' });
}
const db = admin.firestore();

async function getEmulatorToken(email: string, password: string, displayName: string) {
  let res = await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
  });
  let data: any = await res.json();
  if (!res.ok && data?.error?.message === 'EMAIL_EXISTS') {
    res = await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    data = await res.json();
  }
  if (!res.ok) throw new Error(`Auth Emulator error for ${email}: ${JSON.stringify(data)}`);
  return { uid: data.localId as string, idToken: data.idToken as string, email: email.toLowerCase() };
}

async function api(method: string, urlPath: string, token?: string, body?: any, extraHeaders?: Record<string, string>) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(extraHeaders || {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

function isoDaysFromNow(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Feature 2 Fix Group 2 — Stage 3 Suite (Real Auth + Firestore Emulators)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`fg2s3.owner.${ts}@echonote.local`, 'TestPass!2026', 'FG2S3 Owner');
  const assignee = await getEmulatorToken(`fg2s3.assignee.${ts}@echonote.local`, 'TestPass!2026', 'FG2S3 Assignee');

  for (const u of [owner, assignee]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_fg2s3_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'FG2 Stage 3 Org',
    ownerId: owner.uid,
    createdAt: new Date().toISOString(),
  });
  await db.collection('organizationMembers').doc(`${orgId}_${owner.uid}`).set({
    organizationId: orgId,
    userId: owner.uid,
    email: owner.email,
    role: 'owner',
    status: 'active',
  });
  await db.collection('organizationMembers').doc(`${orgId}_${assignee.uid}`).set({
    organizationId: orgId,
    userId: assignee.uid,
    email: assignee.email,
    role: 'member',
    status: 'active',
  });

  const projectId = `proj_fg2s3_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'FG2 Stage 3 Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: assignee.uid, userId: assignee.uid, email: assignee.email, role: 'editor', status: 'active' },
    ],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${assignee.uid}_${projectId}`).set({
    userId: assignee.uid,
    projectId,
    email: assignee.email,
    role: 'editor',
    status: 'active',
  });

  let passed = 0;
  const check = (name: string, fn: () => void) => {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  };
  const checkAsync = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  };

  // =========================================================================
  // D-1 & D-2: GET /api/projects/:projectId/tasks & tracking/insights
  // =========================================================================
  console.log('--- D-1 & D-2: GET tasks + evaluateProjectTasksRisk ---');

  const pastDue = isoDaysFromNow(-3);
  const soonStart = isoDaysFromNow(1);
  const soonDue = isoDaysFromNow(2);
  const futureDue = isoDaysFromNow(10);

  const seedTasks = [
    { id: `t_pending_${ts}`, title: 'Pending Prereq', status: 'pending', dueDate: futureDue },
    { id: `t_inprog_${ts}`, title: 'In Progress Prereq', status: 'in_progress', dueDate: futureDue },
    { id: `t_completed_${ts}`, title: 'Completed Prereq', status: 'completed', dueDate: pastDue },
    { id: `t_done_${ts}`, title: 'Legacy Done Prereq', status: 'done', dueDate: pastDue },
    { id: `t_upper_comp_${ts}`, title: 'Upper Completed Prereq', status: ' Completed ', dueDate: pastDue },
    { id: `t_upper_pend_${ts}`, title: 'Upper Pending Starting Soon', status: '  PENDING  ', startDate: soonStart, dueDate: futureDue },
    { id: `t_cancelled_${ts}`, title: 'Cancelled Prereq', status: 'cancelled', dueDate: pastDue },
    { id: `t_canceled_${ts}`, title: 'Canceled US Prereq', status: 'canceled', dueDate: futureDue },
    {
      id: `t_superseded_res_${ts}`,
      title: 'Superseded Resolution Prereq',
      status: 'pending',
      resolution: { outcome: 'superseded', resolvedAt: new Date().toISOString() },
      dueDate: pastDue,
    },
    {
      id: `t_cancelled_res_${ts}`,
      title: 'Cancelled Resolution Prereq',
      status: 'in_progress',
      resolution: { outcome: 'cancelled', resolvedAt: new Date().toISOString() },
      dueDate: futureDue,
    },
    {
      id: `t_resolved_comp_${ts}`,
      title: 'Resolved + Completed Prereq',
      status: 'completed',
      resolution: { outcome: 'resolved', resolvedAt: new Date().toISOString() },
      dueDate: pastDue,
    },
    {
      id: `t_reopen_target_${ts}`,
      title: 'Resolved Task To Reopen',
      status: 'completed',
      resolution: { outcome: 'resolved', resolvedAt: new Date().toISOString() },
      completedAt: new Date().toISOString(),
      completedBy: owner.uid,
      dueDate: futureDue,
    },
    // Dependents
    {
      id: `t_dep_fulfilled_${ts}`,
      title: 'Dependent on Fulfilled Only',
      status: 'pending',
      prerequisiteTaskIds: [`t_completed_${ts}`, `t_done_${ts}`, `t_upper_comp_${ts}`, `t_resolved_comp_${ts}`],
      dueDate: futureDue,
    },
    {
      id: `t_dep_cancelled_${ts}`,
      title: 'Dependent on Cancelled (Overdue)',
      status: 'pending',
      prerequisiteTaskIds: [`t_cancelled_${ts}`],
      dueDate: soonDue,
    },
    {
      id: `t_dep_superseded_${ts}`,
      title: 'Dependent on Superseded (Overdue)',
      status: 'pending',
      prerequisiteTaskIds: [`t_superseded_res_${ts}`],
      dueDate: futureDue,
    },
    {
      id: `t_dep_canceled_res_${ts}`,
      title: 'Dependent on Cancelled Resolution',
      status: 'pending',
      prerequisiteTaskIds: [`t_cancelled_res_${ts}`, `t_canceled_${ts}`],
      dueDate: futureDue,
    },
    {
      id: `t_dep_reopen_${ts}`,
      title: 'Dependent on Reopened Task',
      status: 'pending',
      prerequisiteTaskIds: [`t_reopen_target_${ts}`],
      dueDate: futureDue,
    },
  ];

  for (const t of seedTasks) {
    const doc = {
      ...t,
      projectId,
      organizationId: orgId,
      assigneeId: assignee.uid,
      assigneeEmail: assignee.email,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await db.collection('tasks').doc(t.id).set(doc);
    await db.collection('projectTasks').doc(t.id).set(doc);
  }

  await checkAsync('D-1: GET tasks classifies fulfilled vs cancelled/superseded prerequisites per Option B', async () => {
    const res = await api('GET', `/api/projects/${projectId}/tasks`, owner.idToken);
    assert.equal(res.status, 200, `GET tasks failed: ${JSON.stringify(res.data)}`);
    const byId = new Map<string, any>(res.data.tasks.map((t: any) => [t.id, t]));

    // Fulfilled prerequisites unblock dependent
    assert.equal(byId.get(`t_dep_fulfilled_${ts}`).dependencyStatus, 'ready');
    assert.equal(byId.get(`t_dep_fulfilled_${ts}`).blockingPrerequisites.length, 0);

    // Cancelled / canceled / superseded prerequisites remain blockers
    assert.equal(byId.get(`t_dep_cancelled_${ts}`).dependencyStatus, 'blocked');
    assert.deepEqual(
      byId.get(`t_dep_cancelled_${ts}`).blockingPrerequisites.map((b: any) => b.id),
      [`t_cancelled_${ts}`]
    );

    assert.equal(byId.get(`t_dep_superseded_${ts}`).dependencyStatus, 'blocked');
    assert.deepEqual(
      byId.get(`t_dep_superseded_${ts}`).blockingPrerequisites.map((b: any) => b.id),
      [`t_superseded_res_${ts}`]
    );

    assert.equal(byId.get(`t_dep_canceled_res_${ts}`).dependencyStatus, 'blocked');
    assert.equal(byId.get(`t_dep_canceled_res_${ts}`).blockingPrerequisites.length, 2);

    // Cancelled/superseded tasks themselves are NEVER labeled dependencyStatus === 'completed'
    assert.notEqual(byId.get(`t_cancelled_${ts}`).dependencyStatus, 'completed');
    assert.notEqual(byId.get(`t_canceled_${ts}`).dependencyStatus, 'completed');
    assert.notEqual(byId.get(`t_superseded_res_${ts}`).dependencyStatus, 'completed');
    assert.notEqual(byId.get(`t_cancelled_res_${ts}`).dependencyStatus, 'completed');

    // Fulfilled tasks (completed, done, uppercase, resolved+completed) have dependencyStatus === 'completed'
    assert.equal(byId.get(`t_completed_${ts}`).dependencyStatus, 'completed');
    assert.equal(byId.get(`t_done_${ts}`).dependencyStatus, 'completed');
    assert.equal(byId.get(`t_upper_comp_${ts}`).dependencyStatus, 'completed');
    assert.equal(byId.get(`t_resolved_comp_${ts}`).dependencyStatus, 'completed');

    // Before reopen: t_dep_reopen is ready
    assert.equal(byId.get(`t_dep_reopen_${ts}`).dependencyStatus, 'ready');
  });

  await checkAsync('D-1 + Stage 2 B-3: Reopening resolved task clears resolution and re-blocks dependent', async () => {
    const patchRes = await api('PATCH', `/api/tasks/t_reopen_target_${ts}`, owner.idToken, { status: 'pending' });
    assert.equal(patchRes.status, 200, `Reopen failed: ${JSON.stringify(patchRes.data)}`);

    const res = await api('GET', `/api/projects/${projectId}/tasks`, owner.idToken);
    assert.equal(res.status, 200);
    const byId = new Map<string, any>(res.data.tasks.map((t: any) => [t.id, t]));
    assert.equal(byId.get(`t_reopen_target_${ts}`).resolution, undefined);
    assert.equal(byId.get(`t_dep_reopen_${ts}`).dependencyStatus, 'blocked');
    assert.deepEqual(
      byId.get(`t_dep_reopen_${ts}`).blockingPrerequisites.map((b: any) => b.id),
      [`t_reopen_target_${ts}`]
    );
  });

  await checkAsync('D-2: evaluateProjectTasksRisk classifies normalized pending, fulfilled, and blocked-by-cancelled/superseded consistently', async () => {
    const res = await api('GET', `/api/projects/${projectId}/tracking/insights`, owner.idToken);
    assert.equal(res.status, 200, `tracking/insights failed: ${JSON.stringify(res.data)}`);
    const risks: any[] = res.data.risks || [];

    // Uppercase/whitespace '  PENDING  ' triggers starting_soon
    const startSoon = risks.filter(r => r.taskId === `t_upper_pend_${ts}` && r.category === 'starting_soon');
    assert.equal(startSoon.length, 1, 'Expected starting_soon for normalized pending task');

    // Fulfilled-only dependent has NO blocked_by_prerequisite or blocked_by_overdue_prerequisite
    const fulfilledBlocked = risks.filter(
      r => r.taskId === `t_dep_fulfilled_${ts}` && (r.category === 'blocked_by_prerequisite' || r.category === 'blocked_by_overdue_prerequisite')
    );
    assert.equal(fulfilledBlocked.length, 0);

    // Dependent on overdue cancelled prereq with soonDue gets blocked_by_overdue_prerequisite (not duplicate blocked_by_prerequisite) + downstream_deadline_at_risk
    const cancelledDepRisks = risks.filter(r => r.taskId === `t_dep_cancelled_${ts}`);
    assert.equal(cancelledDepRisks.filter(r => r.category === 'blocked_by_overdue_prerequisite').length, 1);
    assert.equal(cancelledDepRisks.filter(r => r.category === 'blocked_by_prerequisite').length, 0);
    assert.equal(cancelledDepRisks.filter(r => r.category === 'downstream_deadline_at_risk').length, 1);

    // Dependent on overdue superseded prereq gets blocked_by_overdue_prerequisite
    const supDepRisks = risks.filter(r => r.taskId === `t_dep_superseded_${ts}`);
    assert.equal(supDepRisks.filter(r => r.category === 'blocked_by_overdue_prerequisite').length, 1);
    assert.equal(supDepRisks.filter(r => r.category === 'blocked_by_prerequisite').length, 0);

    // Dependent on non-overdue cancelled prereqs gets blocked_by_prerequisite
    const canceledResDepRisks = risks.filter(r => r.taskId === `t_dep_canceled_res_${ts}`);
    assert.equal(canceledResDepRisks.filter(r => r.category === 'blocked_by_prerequisite').length, 1);
  });

  // =========================================================================
  // Scheduling caller consistency: handleDeadlinePropagationPreview
  // =========================================================================
  await checkAsync('Scheduling caller consistency: preview sees resolution.outcome=superseded and returns conflict', async () => {
    const prevRes = await api(
      'POST',
      `/api/projects/${projectId}/tasks/t_superseded_res_${ts}/propagate/preview`,
      owner.idToken,
      { newDueDate: isoDaysFromNow(5) }
    );
    assert.equal(prevRes.status, 200, `Preview failed: ${JSON.stringify(prevRes.data)}`);
    assert.equal(prevRes.data.preview.hasConflicts, true, 'Superseded task preview must report conflict just like execute');
  });

  // =========================================================================
  // D-3: POST /api/internal/tracking/sweep
  // =========================================================================
  console.log('\n--- D-3: POST /api/internal/tracking/sweep ---');
  const cronSecret = (process.env.CRON_SECRET || '').trim();
  const workerSecret = (process.env.INTERNAL_WORKER_SECRET || '').trim();
  let sweepHeaders: Record<string, string> = {};
  let sweepToken: string | undefined;
  if (cronSecret) {
    sweepHeaders = { 'x-cron-key': cronSecret };
  } else if (workerSecret) {
    sweepToken = workerSecret;
  } else {
    const workerAdmin = await getEmulatorToken(`fg2s3.admin.${ts}@echonote.local`, 'TestPass!2026', 'FG2S3 Admin');
    await db.collection('users').doc(workerAdmin.uid).set({
      uid: workerAdmin.uid,
      email: workerAdmin.email,
      displayName: 'FG2S3 Admin',
      role: 'admin',
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
    sweepToken = workerAdmin.idToken;
  }

  const pActivePend = `proj_sw_pend_${ts}`;
  const pActiveInProg = `proj_sw_inprog_${ts}`;
  const pSupersededPend = `proj_sw_sup_${ts}`;
  const pCancelledInProg = `proj_sw_canc_res_${ts}`;
  const pTerminal = `proj_sw_term_${ts}`;

  const sweepSeeds = [
    { id: `sw_1_${ts}`, projectId: pActivePend, status: 'pending' },
    { id: `sw_2_${ts}`, projectId: pActiveInProg, status: 'in_progress' },
    { id: `sw_3_${ts}`, projectId: pSupersededPend, status: 'pending', resolution: { outcome: 'superseded' } },
    { id: `sw_4_${ts}`, projectId: pCancelledInProg, status: 'in_progress', resolution: { outcome: 'cancelled' } },
    { id: `sw_5_${ts}`, projectId: pTerminal, status: 'completed' },
    { id: `sw_6_${ts}`, projectId: pTerminal, status: 'cancelled' },
  ];
  for (const s of sweepSeeds) {
    await db.collection('tasks').doc(s.id).set({
      ...s,
      organizationId: orgId,
      title: s.id,
      createdAt: new Date().toISOString(),
    });
  }

  await checkAsync('D-3: Tracking sweep includes active pending/in_progress projects and excludes terminal-resolution & completed/cancelled projects', async () => {
    const res1 = await api('POST', '/api/internal/tracking/sweep', sweepToken, { limit: 100 }, sweepHeaders);
    assert.equal(res1.status, 200, `Sweep failed: ${JSON.stringify(res1.data)}`);

    const lockPend = await db.collection('trackingActiveProjectLocks').doc(pActivePend).get();
    const lockInProg = await db.collection('trackingActiveProjectLocks').doc(pActiveInProg).get();
    const lockSup = await db.collection('trackingActiveProjectLocks').doc(pSupersededPend).get();
    const lockCanc = await db.collection('trackingActiveProjectLocks').doc(pCancelledInProg).get();
    const lockTerm = await db.collection('trackingActiveProjectLocks').doc(pTerminal).get();

    assert.equal(lockPend.exists, true, 'Active pending project should be enqueued');
    assert.equal(lockInProg.exists, true, 'Active in_progress project should be enqueued');
    assert.equal(lockSup.exists, false, 'Pending task with superseded resolution must be excluded');
    assert.equal(lockCanc.exists, false, 'In-progress task with cancelled resolution must be excluded');
    assert.equal(lockTerm.exists, false, 'Completed/cancelled project must be excluded');

    // Deduplication on second sweep
    const res2 = await api('POST', '/api/internal/tracking/sweep', sweepToken, { limit: 100 }, sweepHeaders);
    assert.equal(res2.status, 200);
    const jobsSnap = await db.collection('trackingMonitoringJobs').where('projectId', '==', pActivePend).get();
    assert.equal(jobsSnap.size, 1, 'Second sweep must not create duplicate monitoring job');
  });

  // =========================================================================
  // D-4: lib/executionSignals.ts
  // =========================================================================
  console.log('\n--- D-4: lib/executionSignals.ts ---');

  check('D-4: Primary, fallback blockingPrerequisites, done, case/whitespace, superseded, milestones, and decisions', () => {
    const report = evaluateFactualExecutionSignals(
      {
        projectId: 'p_sig',
        tasks: [
          { id: 'p_done', projectId: 'p_sig', title: 'Done Prereq', status: 'done' },
          { id: 'p_upper', projectId: 'p_sig', title: 'Upper Done', status: ' Completed ' },
          { id: 'p_canc', projectId: 'p_sig', title: 'Cancelled Prereq', status: 'cancelled' },
          {
            id: 'p_comp_sup',
            projectId: 'p_sig',
            title: 'Completed+Superseded',
            status: 'completed',
            resolution: { outcome: 'superseded' },
          },
          {
            id: 't_primary_ok',
            projectId: 'p_sig',
            title: 'Primary Unblocked',
            status: 'pending',
            prerequisiteTaskIds: ['p_done', 'p_upper'],
          },
          {
            id: 't_primary_blocked',
            projectId: 'p_sig',
            title: 'Primary Blocked by Canc/Sup',
            status: 'pending',
            prerequisiteTaskIds: ['p_canc', 'p_comp_sup'],
          },
          {
            id: 't_fallback_done',
            projectId: 'p_sig',
            title: 'Fallback Done & Upper',
            status: 'in_progress',
            prerequisiteTaskIds: ['missing_done', 'missing_upper'],
            blockingPrerequisites: [
              { id: 'missing_done', title: 'Missing Done', status: 'done' },
              { id: 'missing_upper', title: 'Missing Upper', status: ' COMPLETED ' },
            ],
          },
          {
            id: 't_fallback_sup',
            projectId: 'p_sig',
            title: 'Fallback Superseded & Cancelled',
            status: 'pending',
            prerequisiteTaskIds: ['missing_sup', 'missing_canc'],
            blockingPrerequisites: [
              { id: 'missing_sup', title: 'Missing Sup', status: 'completed', resolution: { outcome: 'superseded' } },
              { id: 'missing_canc', title: 'Missing Canc', status: 'CANCELLED' },
            ],
          },
        ],
        milestones: [
          { id: 'ms_done', projectId: 'p_sig', title: 'MS Done', status: ' Done ', dueDate: '2026-06-01' },
          { id: 'ms_sup', projectId: 'p_sig', title: 'MS Sup', status: 'Superseded', dueDate: '2026-06-01' },
          { id: 'ms_canc', projectId: 'p_sig', title: 'MS Canc', status: 'CANCELED', dueDate: '2026-06-01' },
          { id: 'ms_open', projectId: 'p_sig', title: 'MS Open', status: 'PENDING', dueDate: '2026-06-01' },
        ],
        decisions: [
          { id: 'dec_done', projectId: 'p_sig', title: 'Dec Done', status: ' DONE ', targetDate: '2026-06-01' },
          { id: 'dec_res', projectId: 'p_sig', title: 'Dec Res', status: ' Resolved ', targetDate: '2026-06-01' },
          { id: 'dec_canc', projectId: 'p_sig', title: 'Dec Canc', status: 'CANCELED', targetDate: '2026-06-01' },
          { id: 'dec_open', projectId: 'p_sig', title: 'Dec Open', status: 'OPEN', targetDate: '2026-06-01' },
        ],
        options: { referenceDate: '2026-06-15' },
      }
    );

    const blockedIds = report.signals.filter(s => s.signalType === 'blocked_dependency').map(s => s.sourceTaskId);
    assert.ok(!blockedIds.includes('t_primary_ok'));
    assert.ok(blockedIds.includes('t_primary_blocked'));
    assert.ok(!blockedIds.includes('t_fallback_done'));
    assert.ok(blockedIds.includes('t_fallback_sup'));

    const missedMs = report.signals.filter(s => s.signalType === 'missed_milestone');
    assert.deepEqual(missedMs.map(s => s.sourceMilestoneId || s.sourceDecisionId).sort(), ['dec_open', 'ms_open']);
  });

  // =========================================================================
  // D-5: lib/prerequisiteCompletionService.ts — Real Firestore Emulator (10 cases)
  // =========================================================================
  console.log('\n--- D-5: lib/prerequisiteCompletionService.ts (Firestore Emulator) ---');

  const d5Proj = `proj_d5_${ts}`;
  const d5OtherProj = `proj_d5_other_${ts}`;
  await db.collection('projects').doc(d5Proj).set({
    id: d5Proj,
    name: 'D5 Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: assignee.uid, userId: assignee.uid, email: assignee.email, role: 'editor', status: 'active' },
    ],
    createdAt: new Date().toISOString(),
  });

  await checkAsync('D-5 #1: Cancelled prerequisite produces zero PREREQUISITE_COMPLETED notifications', async () => {
    const pId = `d5_canc_p_${ts}`;
    const dId = `d5_canc_d_${ts}`;
    await db.collection('tasks').doc(pId).set({ id: pId, projectId: d5Proj, title: 'P Canc', status: 'pending' });
    await db.collection('tasks').doc(dId).set({
      id: dId, projectId: d5Proj, title: 'D Canc', status: 'pending', prerequisiteTaskIds: [pId], assigneeId: assignee.uid, assigneeEmail: assignee.email,
    });
    const r = await executeTaskCompletionWithNotifications(db, {
      taskId: pId, projectId: d5Proj, taskUpdates: { status: 'cancelled' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r.transitioned, false);
    assert.equal(r.notificationsCreated, 0);
  });

  await checkAsync('D-5 #2: Superseded prerequisite produces zero PREREQUISITE_COMPLETED notifications', async () => {
    const pId = `d5_sup_p_${ts}`;
    const dId = `d5_sup_d_${ts}`;
    await db.collection('tasks').doc(pId).set({ id: pId, projectId: d5Proj, title: 'P Sup', status: 'pending' });
    await db.collection('tasks').doc(dId).set({
      id: dId, projectId: d5Proj, title: 'D Sup', status: 'pending', prerequisiteTaskIds: [pId], assigneeId: assignee.uid, assigneeEmail: assignee.email,
    });
    const r = await executeTaskCompletionWithNotifications(db, {
      taskId: pId, projectId: d5Proj, taskUpdates: { status: 'completed', resolution: { outcome: 'superseded' } }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r.transitioned, false);
    assert.equal(r.notificationsCreated, 0);
  });

  await checkAsync('D-5 #3 & #9: Legacy done prerequisite fulfills, notifies active dependent, and deduplicates on retry', async () => {
    const pId = `d5_done_p_${ts}`;
    const dId = `d5_done_d_${ts}`;
    await db.collection('tasks').doc(pId).set({ id: pId, projectId: d5Proj, title: 'P Done', status: 'pending' });
    await db.collection('tasks').doc(dId).set({
      id: dId, projectId: d5Proj, title: 'D Done', status: 'pending', prerequisiteTaskIds: [pId], assigneeId: assignee.uid, assigneeEmail: assignee.email,
    });
    const r1 = await executeTaskCompletionWithNotifications(db, {
      taskId: pId, projectId: d5Proj, taskUpdates: { status: 'done' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r1.transitioned, true);
    assert.equal(r1.notificationsCreated, 1);

    const r2 = await executeTaskCompletionWithNotifications(db, {
      taskId: pId, projectId: d5Proj, taskUpdates: { status: 'done' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r2.transitioned, false);
    assert.equal(r2.notificationsCreated, 0);
  });

  await checkAsync('D-5 #4 & #5: Completed prerequisite notifies active dependent and skips terminal dependents (completed/cancelled/superseded)', async () => {
    const pId = `d5_comp_p_${ts}`;
    const dAct = `d5_comp_act_${ts}`;
    const dCanc = `d5_comp_canc_${ts}`;
    const dSup = `d5_comp_sup_${ts}`;
    await db.collection('tasks').doc(pId).set({ id: pId, projectId: d5Proj, title: 'P Comp', status: 'pending' });
    await db.collection('tasks').doc(dAct).set({ id: dAct, projectId: d5Proj, title: 'D Active', status: 'in_progress', prerequisiteTaskIds: [pId], assigneeId: assignee.uid });
    await db.collection('tasks').doc(dCanc).set({ id: dCanc, projectId: d5Proj, title: 'D Canc', status: 'cancelled', prerequisiteTaskIds: [pId], assigneeId: assignee.uid });
    await db.collection('tasks').doc(dSup).set({ id: dSup, projectId: d5Proj, title: 'D Sup', status: 'pending', resolution: { outcome: 'superseded' }, prerequisiteTaskIds: [pId], assigneeId: assignee.uid });

    const cands = findDownstreamCandidates(pId, d5Proj, [
      { id: dAct, projectId: d5Proj, title: 'D Active', status: 'in_progress', prerequisiteTaskIds: [pId], assigneeId: assignee.uid },
      { id: dCanc, projectId: d5Proj, title: 'D Canc', status: 'cancelled', prerequisiteTaskIds: [pId], assigneeId: assignee.uid },
      { id: dSup, projectId: d5Proj, title: 'D Sup', status: 'pending', resolution: { outcome: 'superseded' }, prerequisiteTaskIds: [pId], assigneeId: assignee.uid },
    ], owner.uid, owner.email);
    assert.deepEqual(cands.map(c => c.taskId), [dAct]);

    const r = await executeTaskCompletionWithNotifications(db, {
      taskId: pId, projectId: d5Proj, taskUpdates: { status: 'completed' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r.transitioned, true);
    assert.equal(r.notificationsCreated, 1);
    assert.equal(r.details[0].downstreamTaskId, dAct);
  });

  await checkAsync('D-5 #6: Reopened task becomes eligible again after resolution cleanup', async () => {
    const pId = `d5_reopen_p_${ts}`;
    const dId = `d5_reopen_d_${ts}`;
    const init = { id: pId, projectId: d5Proj, title: 'P Reopen', status: 'completed', resolution: { outcome: 'resolved' } };
    await db.collection('tasks').doc(pId).set(init);
    await db.collection('projectTasks').doc(pId).set(init);
    await db.collection('tasks').doc(dId).set({ id: dId, projectId: d5Proj, title: 'D Reopen', status: 'pending', prerequisiteTaskIds: [pId], assigneeId: assignee.uid });

    const patchRes = await api('PATCH', `/api/tasks/${pId}`, owner.idToken, { status: 'pending' });
    assert.equal(patchRes.status, 200);

    const r = await executeTaskCompletionWithNotifications(db, {
      taskId: pId, projectId: d5Proj, taskUpdates: { status: 'completed' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r.transitioned, true);
    assert.equal(r.notificationsCreated, 1);
  });

  await checkAsync('D-5 #7 & #8: Legacy projectTasks-only and mirrored tasks/projectTasks records both work', async () => {
    const pLegacy = `d5_leg_p_${ts}`;
    const dLegacy = `d5_leg_d_${ts}`;
    await db.collection('projectTasks').doc(pLegacy).set({ id: pLegacy, projectId: d5Proj, title: 'P Legacy', status: 'pending' });
    await db.collection('projectTasks').doc(dLegacy).set({ id: dLegacy, projectId: d5Proj, title: 'D Legacy', status: 'pending', prerequisiteTaskIds: [pLegacy], assigneeId: assignee.uid });

    const r = await executeTaskCompletionWithNotifications(db, {
      taskId: pLegacy, projectId: d5Proj, taskUpdates: { status: 'completed' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
    });
    assert.equal(r.transitioned, true);
    assert.equal(r.notificationsCreated, 1);

    const mirroredTask = await db.collection('tasks').doc(pLegacy).get();
    assert.equal(mirroredTask.exists, true);
    assert.equal(mirroredTask.data()?.status, 'completed');
  });

  await checkAsync('D-5 #10: Cross-project records cannot influence prerequisite completion', async () => {
    const pCross = `d5_cross_p_${ts}`;
    const dCross = `d5_cross_d_${ts}`;
    await db.collection('tasks').doc(pCross).set({ id: pCross, projectId: d5OtherProj, title: 'P Other', status: 'pending' });
    await db.collection('tasks').doc(dCross).set({ id: dCross, projectId: d5Proj, title: 'D Cross', status: 'pending', prerequisiteTaskIds: [pCross], assigneeId: assignee.uid });

    await assert.rejects(
      () => executeTaskCompletionWithNotifications(db, {
        taskId: pCross, projectId: d5Proj, taskUpdates: { status: 'completed' }, actorUid: owner.uid, actorEmail: owner.email, actorName: 'Owner', nowIso: new Date().toISOString(),
      }),
      (err: any) => err && err.statusCode === 403
    );

    const notifs = await db.runTransaction(async tx =>
      prepareCompletedPrerequisiteNotificationsForDependent(db, tx, {
        projectId: d5Proj,
        dependentTask: { id: dCross, title: 'D Cross', status: 'pending', assigneeId: assignee.uid },
        newlyAddedPrereqIds: [pCross],
        prereqDocsById: new Map([[pCross, { id: pCross, projectId: d5OtherProj, status: 'completed' }]]),
        actorUid: owner.uid,
        actorEmail: owner.email,
        actorName: 'Owner',
        nowIso: new Date().toISOString(),
      })
    );
    assert.equal(notifs.length, 0);
  });

  console.log(`\nPassed ${passed} Stage 3 assertions.`);
}

runTests().catch(err => {
  console.error('Stage 3 test suite failed:', err);
  process.exit(1);
});
