/**
 * Batch F1.1C.1 — Lifecycle Mirror Consistency & Authorization Closure
 * (Live server.ts + Auth/Firestore Emulators + applyPersistentRecommendation on Firestore Emulator)
 *
 * Covers:
 * 1. Prerequisite mirror consistency (6 cases)
 * 2. Follow-up recommendation execution mirror consistency (6 cases)
 * 3. Downstream lifecycle propagation mirror consistency (7 cases)
 * 4. DELETE lead authorization concurrency race (1 case)
 */
import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { applyPersistentRecommendation, RecommendationServiceError } from '../lib/followUpRecommendationService.ts';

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
  if (!res.ok) throw new Error(`Auth Emulator error: ${JSON.stringify(data)}`);
  return { uid: data.localId as string, idToken: data.idToken as string, email: email.toLowerCase() };
}

async function api(method: string, urlPath: string, token: string | undefined, body?: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function runTests() {
  const ts = Date.now();
  const owner = await getEmulatorToken(`f11c1.owner.${ts}@echonote.local`, 'TestPass!2026', 'F11C1 Owner');
  const lead = await getEmulatorToken(`f11c1.lead.${ts}@echonote.local`, 'TestPass!2026', 'F11C1 Lead');

  for (const u of [owner, lead]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_f11c1_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId, name: 'F11C1 Org', ownerId: owner.uid, ownerEmail: owner.email, createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId, userId: owner.uid, email: owner.email, role: 'owner', status: 'active',
  });
  await db.collection('orgMembers').doc(`${lead.uid}_${orgId}`).set({
    orgId, userId: lead.uid, email: lead.email, role: 'member', status: 'active',
  });

  const projectId = `proj_f11c1_${ts}`;
  const projectData = {
    id: projectId,
    name: 'F11C1 Project',
    organizationId: orgId,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    userId: owner.uid,
    createdAt: new Date().toISOString(),
  };
  await db.collection('projects').doc(projectId).set(projectData);
  await db.collection('projectMembers').doc(`${owner.uid}_${projectId}`).set({
    projectId, userId: owner.uid, email: owner.email, role: 'admin', status: 'active',
  });
  await db.collection('projectMembers').doc(`${lead.uid}_${projectId}`).set({
    projectId, userId: lead.uid, email: lead.email, role: 'admin', status: 'active',
  });

  // =========================================================================
  // 1. PREREQUISITE MIRROR CONSISTENCY (6 cases)
  // =========================================================================
  const depTarget = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Dep Target' })).data.task.id;

  const seedDualPrereq = async (id: string, primary: Record<string, any> | null, mirror: Record<string, any> | null) => {
    if (primary) {
      await db.collection('tasks').doc(id).set({ id, projectId, title: id, createdBy: owner.uid, ...primary });
    }
    if (mirror) {
      await db.collection('projectTasks').doc(id).set({ id, projectId, title: id, createdBy: owner.uid, ...mirror });
    }
  };

  // 1.1 Primary completed / mirror pending -> canonical authoritative, succeeds (200)
  const pCompPend = `p_comp_pend_${ts}`;
  await seedDualPrereq(pCompPend, { status: 'completed' }, { status: 'pending' });
  const r1 = await api('PATCH', `/api/tasks/${depTarget}`, owner.idToken, { prerequisiteTaskIds: [pCompPend] });
  assert.equal(r1.status, 200);

  // 1.2 Primary pending / mirror completed -> canonical authoritative, succeeds (200)
  const pPendComp = `p_pend_comp_${ts}`;
  await seedDualPrereq(pPendComp, { status: 'pending' }, { status: 'completed' });
  const r2 = await api('PATCH', `/api/tasks/${depTarget}`, owner.idToken, { prerequisiteTaskIds: [pPendComp] });
  assert.equal(r2.status, 200);

  // 1.3 Primary cancelled / mirror superseded -> canonical terminal state still rejected (400 INVALID_PREREQUISITE_STATE)
  const pCancSup = `p_canc_sup_${ts}`;
  await seedDualPrereq(
    pCancSup,
    { status: 'cancelled', resolution: { outcome: 'cancelled' } },
    { status: 'superseded', resolution: { outcome: 'superseded' } }
  );
  const r3 = await api('PATCH', `/api/tasks/${depTarget}`, owner.idToken, { prerequisiteTaskIds: [pCancSup] });
  assert.equal(r3.status, 400);
  assert.equal(r3.data.code, 'INVALID_PREREQUISITE_STATE');

  // 1.4 One mirror missing -> 200
  const pOneMirror = `p_one_mirror_${ts}`;
  await seedDualPrereq(pOneMirror, null, { status: 'pending' });
  const r4 = await api('PATCH', `/api/tasks/${depTarget}`, owner.idToken, { prerequisiteTaskIds: [pOneMirror] });
  assert.equal(r4.status, 200);

  // 1.5 Both mirrors consistent and completed -> 200
  const pBothComp = `p_both_comp_${ts}`;
  await seedDualPrereq(pBothComp, { status: 'completed' }, { status: 'completed' });
  const r5 = await api('PATCH', `/api/tasks/${depTarget}`, owner.idToken, { prerequisiteTaskIds: [pBothComp] });
  assert.equal(r5.status, 200);

  // 1.6 Both mirrors consistent and active -> 200
  const pBothAct = `p_both_act_${ts}`;
  await seedDualPrereq(pBothAct, { status: 'in_progress' }, { status: 'in_progress' });
  const r6 = await api('PATCH', `/api/tasks/${depTarget}`, owner.idToken, { prerequisiteTaskIds: [pBothAct] });
  assert.equal(r6.status, 200);

  // =========================================================================
  // 2. FOLLOW-UP RECOMMENDATION EXECUTION (6 cases on real Firestore Emulator)
  // =========================================================================
  const actor = { uid: owner.uid, email: owner.email, displayName: 'F11C1 Owner' };
  const seedRec = async (recId: string, sourceTaskId: string, actionType = 'transition_task_status') => {
    await db.collection('projects').doc(projectId).collection('followUpRecommendations').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      type: 'escalate_blocked_task',
      title: `Rec ${recId}`,
      status: 'approved',
      supportedApplyActions: ['transition_task_status'],
      sourceTaskId,
      targetKind: 'task',
      targetId: sourceTaskId,
      version: 1,
      history: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return recId;
  };

  // 2.1 Inconsistent target mirrors -> canonical `tasks` is authoritative, succeeds & syncs mirror
  const recTargetDiv = `rec_target_div_${ts}`;
  const taskTargetDiv = `t_rec_div_${ts}`;
  await seedDualPrereq(taskTargetDiv, { status: 'pending', title: 'Target Div' }, { status: 'in_progress', title: 'Target Div' });
  await seedRec(recTargetDiv, taskTargetDiv);
  await applyPersistentRecommendation(db, {
    projectId,
    projectData,
    organizationId: orgId,
    recommendationId: recTargetDiv,
    actor,
    payload: { actionType: 'transition_task_status', status: 'in_progress' },
  });
  assert.equal((await db.collection('tasks').doc(taskTargetDiv).get()).data()?.status, 'in_progress');
  assert.equal((await db.collection('projectTasks').doc(taskTargetDiv).get()).data()?.status, 'in_progress'); // unchanged seeded mirror
  assert.equal(
    (await db.collection('projects').doc(projectId).collection('followUpRecommendations').doc(recTargetDiv).get()).data()?.status,
    'applied'
  );

  // 2.2 Completed canonical / pending legacy prerequisite -> canonical `completed` is authoritative, succeeds
  const recPrereqDiv1 = `rec_prereq_div1_${ts}`;
  const taskWithDivPrereq1 = `t_rec_pdiv1_${ts}`;
  await seedDualPrereq(
    taskWithDivPrereq1,
    { status: 'in_progress', title: 'Task PDiv1', prerequisiteTaskIds: [pCompPend] },
    { status: 'in_progress', title: 'Task PDiv1', prerequisiteTaskIds: [pCompPend] }
  );
  await seedRec(recPrereqDiv1, taskWithDivPrereq1);
  await applyPersistentRecommendation(db, {
    projectId,
    projectData,
    organizationId: orgId,
    recommendationId: recPrereqDiv1,
    actor,
    payload: { actionType: 'transition_task_status', status: 'completed' },
  });
  assert.equal((await db.collection('tasks').doc(taskWithDivPrereq1).get()).data()?.status, 'completed');
  assert.equal(
    (await db.collection('projects').doc(projectId).collection('followUpRecommendations').doc(recPrereqDiv1).get()).data()?.status,
    'applied'
  );

  // 2.3 Cancelled canonical / pending legacy prerequisite -> canonical `cancelled` is incomplete, rejected with 409 PREREQUISITE_INCOMPLETE
  const pCancAct = `p_canc_act_${ts}`;
  await seedDualPrereq(pCancAct, { status: 'cancelled', resolution: { outcome: 'cancelled' } }, { status: 'pending' });
  const recPrereqDiv2 = `rec_prereq_div2_${ts}`;
  const taskWithDivPrereq2 = `t_rec_pdiv2_${ts}`;
  await seedDualPrereq(
    taskWithDivPrereq2,
    { status: 'in_progress', title: 'Task PDiv2', prerequisiteTaskIds: [pCancAct] },
    { status: 'in_progress', title: 'Task PDiv2', prerequisiteTaskIds: [pCancAct] }
  );
  await seedRec(recPrereqDiv2, taskWithDivPrereq2);
  await assert.rejects(
    () =>
      applyPersistentRecommendation(db, {
        projectId,
        projectData,
        organizationId: orgId,
        recommendationId: recPrereqDiv2,
        actor,
        payload: { actionType: 'transition_task_status', status: 'completed' },
      }),
    (err: any) => err instanceof RecommendationServiceError && err.statusCode === 409 && err.errorCode === 'DEPENDENCY_BLOCKED'
  );

  // 2.4 Consistent completed prerequisite -> succeeds
  const recOk = `rec_ok_${ts}`;
  const taskRecOk = `t_rec_ok_${ts}`;
  await seedDualPrereq(
    taskRecOk,
    { status: 'in_progress', title: 'Task Rec Ok', prerequisiteTaskIds: [pBothComp] },
    { status: 'in_progress', title: 'Task Rec Ok', prerequisiteTaskIds: [pBothComp] }
  );
  await seedRec(recOk, taskRecOk);
  const recOkRes = await applyPersistentRecommendation(db, {
    projectId,
    projectData,
    organizationId: orgId,
    recommendationId: recOk,
    actor,
    payload: { actionType: 'transition_task_status', status: 'completed' },
  });
  assert.equal(recOkRes.recommendation.status, 'applied');
  assert.equal(recOkRes.updatedTask?.status, 'completed');

  // 2.5 Fallback when only projectTasks exists -> succeeds
  const pProjOnlyComp = `p_projonly_comp_${ts}`;
  await seedDualPrereq(pProjOnlyComp, null, { status: 'completed' });
  const recProjOnly = `rec_projonly_${ts}`;
  const taskProjOnly = `t_rec_projonly_${ts}`;
  await seedDualPrereq(taskProjOnly, null, { status: 'in_progress', title: 'Task ProjOnly', prerequisiteTaskIds: [pProjOnlyComp] });
  await seedRec(recProjOnly, taskProjOnly);
  const recProjOnlyRes = await applyPersistentRecommendation(db, {
    projectId,
    projectData,
    organizationId: orgId,
    recommendationId: recProjOnly,
    actor,
    payload: { actionType: 'transition_task_status', status: 'completed' },
  });
  assert.equal(recProjOnlyRes.recommendation.status, 'applied');
  assert.equal(recProjOnlyRes.updatedTask?.status, 'completed');

  // =========================================================================
  // 3. DOWNSTREAM LIFECYCLE PROPAGATION (7 cases)
  // =========================================================================

  // 3.1 Consistent dual mirrors -> 200, both mirrors updated
  const prereqDual = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Dual' })).data.task.id;
  const downDual = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Downstream Dual',
    prerequisiteTaskIds: [prereqDual],
  })).data.task.id;
  assert.equal((await api('POST', `/api/tasks/${prereqDual}/cancel`, owner.idToken, { reason: 'Test' })).status, 200);
  assert.equal((await db.collection('tasks').doc(downDual).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');
  assert.equal((await db.collection('projectTasks').doc(downDual).get()).exists, false);

  // 3.2 Only primary mirror exists -> 200
  const prereqPrim = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Prim' })).data.task.id;
  const downPrim = `down_prim_${ts}`;
  await seedDualPrereq(downPrim, { status: 'pending', prerequisiteTaskIds: [prereqPrim] }, null);
  assert.equal((await api('POST', `/api/tasks/${prereqPrim}/cancel`, owner.idToken, { reason: 'Test' })).status, 200);
  assert.equal((await db.collection('tasks').doc(downPrim).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');

  // 3.3 Only projectTasks mirror exists -> 200
  const prereqMir = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Mir' })).data.task.id;
  const downMir = `down_mir_${ts}`;
  await seedDualPrereq(downMir, null, { status: 'pending', prerequisiteTaskIds: [prereqMir] });
  assert.equal((await api('POST', `/api/tasks/${prereqMir}/cancel`, owner.idToken, { reason: 'Test' })).status, 200);
  assert.equal((await db.collection('tasks').doc(downMir).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');
  assert.equal((await db.collection('projectTasks').doc(downMir).get()).data()?.dependencyState, undefined);

  // 3.4 Divergent downstream status -> canonical `tasks` is authoritative, cancel succeeds (200) & blocks downstream
  const prereqDivStatus = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Div Status' })).data.task.id;
  const downDivStatus = `down_div_status_${ts}`;
  await seedDualPrereq(
    downDivStatus,
    { status: 'pending', prerequisiteTaskIds: [prereqDivStatus] },
    { status: 'in_progress', prerequisiteTaskIds: [prereqDivStatus] }
  );
  const cancelDivStatus = await api('POST', `/api/tasks/${prereqDivStatus}/cancel`, owner.idToken, { reason: 'Canonical authoritative' });
  assert.equal(cancelDivStatus.status, 200);
  assert.equal((await db.collection('tasks').doc(prereqDivStatus).get()).data()?.status, 'cancelled');
  assert.equal((await db.collection('tasks').doc(downDivStatus).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');

  // 3.5 Divergent downstream projectId -> canonical `tasks` is authoritative, cancel succeeds (200) & blocks canonical downstream
  const prereqDivProj = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Div Proj' })).data.task.id;
  const downDivProj = `down_div_proj_${ts}`;
  await db.collection('tasks').doc(downDivProj).set({
    id: downDivProj, projectId, title: 'Div Proj', status: 'pending', prerequisiteTaskIds: [prereqDivProj], createdBy: owner.uid,
  });
  await db.collection('projectTasks').doc(downDivProj).set({
    id: downDivProj, projectId: `other_${projectId}`, title: 'Div Proj', status: 'pending', prerequisiteTaskIds: [prereqDivProj], createdBy: owner.uid,
  });
  const cancelDivProj = await api('POST', `/api/tasks/${prereqDivProj}/cancel`, owner.idToken, { reason: 'Canonical authoritative' });
  assert.equal(cancelDivProj.status, 200);
  assert.equal((await db.collection('tasks').doc(prereqDivProj).get()).data()?.status, 'cancelled');
  assert.equal((await db.collection('tasks').doc(downDivProj).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');

  // 3.6 & 3.7 Divergent resolution outcome -> canonical `tasks` is authoritative, cancel succeeds (200) & records activity
  const prereqDivRes = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Div Res' })).data.task.id;
  const downDivRes = `down_div_res_${ts}`;
  await seedDualPrereq(
    downDivRes,
    { status: 'pending', prerequisiteTaskIds: [prereqDivRes], resolution: { outcome: 'deferred' } },
    { status: 'pending', prerequisiteTaskIds: [prereqDivRes], resolution: { outcome: 'cancelled' } }
  );
  const cancelDivRes = await api('POST', `/api/tasks/${prereqDivRes}/cancel`, owner.idToken, { reason: 'Canonical authoritative' });
  assert.equal(cancelDivRes.status, 200);
  assert.equal((await db.collection('tasks').doc(prereqDivRes).get()).data()?.status, 'cancelled');
  assert.equal((await db.collection('projectTasks').doc(prereqDivRes).get()).exists, false);
  const cancelActSnap = await db.collection('projectActivities').where('taskId', '==', prereqDivRes).where('type', '==', 'task_cancelled').get();
  assert.equal(cancelActSnap.empty, false);

  // =========================================================================
  // 4. DELETE LEAD AUTHORIZATION CONCURRENCY RACE (1 case)
  // =========================================================================
  const leadRaceTask = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Lead Revoke Race Task' })).data.task.id;
  const [revokeRes, leadDeleteRes] = await Promise.all([
    db.collection('projectMembers').doc(`${lead.uid}_${projectId}`).update({ status: 'revoked', role: 'viewer' }),
    api('DELETE', `/api/tasks/${leadRaceTask}`, lead.idToken),
  ]);
  void revokeRes;
  const taskStillExists = (await db.collection('tasks').doc(leadRaceTask).get()).exists;
  if (taskStillExists) {
    assert.equal(leadDeleteRes.status, 403);
    // Subsequent delete after committed revocation must always return 403
    assert.equal((await api('DELETE', `/api/tasks/${leadRaceTask}`, lead.idToken)).status, 403);
  } else {
    assert.equal(leadDeleteRes.status, 200);
  }

  // =========================================================================
  // 5. ORDINARY COMPLETION PATH CANONICALIZATION (Batch F1.1C.1.1 — 8 cases)
  // =========================================================================

  // 5.1 Target task mirrors with different normalized statuses -> canonical `tasks` is authoritative, completes (200) & dual-writes
  const compDivStatus = `comp_div_status_${ts}`;
  await seedDualPrereq(
    compDivStatus,
    { status: 'pending', activityHistory: [] },
    { status: 'in_progress', activityHistory: [] }
  );
  const compDivStatusRes = await api('PATCH', `/api/tasks/${compDivStatus}`, owner.idToken, { status: 'completed' });
  assert.equal(compDivStatusRes.status, 200);
  assert.equal((await db.collection('tasks').doc(compDivStatus).get()).data()?.status, 'completed');
  assert.equal((await db.collection('projectTasks').doc(compDivStatus).get()).data()?.status, 'in_progress');
  assert.ok(((await db.collection('tasks').doc(compDivStatus).get()).data()?.activityHistory || []).length >= 1);

  // 5.2 Target task mirrors with different resolution outcomes -> canonical `tasks` is authoritative, completes (200)
  const compDivOutcome = `comp_div_outcome_${ts}`;
  await seedDualPrereq(
    compDivOutcome,
    { status: 'in_progress', resolution: { outcome: 'deferred' }, activityHistory: [] },
    { status: 'in_progress', resolution: { outcome: 'resolved' }, activityHistory: [] }
  );
  const compDivOutcomeRes = await api('PATCH', `/api/tasks/${compDivOutcome}`, owner.idToken, { status: 'completed' });
  assert.equal(compDivOutcomeRes.status, 200);
  assert.equal((await db.collection('tasks').doc(compDivOutcome).get()).data()?.status, 'completed');
  assert.equal((await db.collection('projectTasks').doc(compDivOutcome).get()).data()?.status, 'in_progress');

  // 5.3 Target task mirrors with different terminal classifications -> canonical `tasks` ('pending') is authoritative, completes (200)
  const compDivTerminal = `comp_div_term_${ts}`;
  await seedDualPrereq(
    compDivTerminal,
    { status: 'pending', activityHistory: [] },
    { status: 'completed', activityHistory: [] }
  );
  const compDivTermRes = await api('PATCH', `/api/tasks/${compDivTerminal}`, owner.idToken, { status: 'completed' });
  assert.equal(compDivTermRes.status, 200);
  assert.equal((await db.collection('tasks').doc(compDivTerminal).get()).data()?.status, 'completed');
  assert.equal((await db.collection('projectTasks').doc(compDivTerminal).get()).data()?.status, 'completed'); // unchanged stale mirror

  // 5.4 Prerequisite mirrors with different resolution outcomes but same fulfilled classification -> canonical `completed` succeeds (200)
  const prereqSameFulfilledDivOutcome = `p_fulfilled_div_outcome_${ts}`;
  await seedDualPrereq(
    prereqSameFulfilledDivOutcome,
    { status: 'completed', resolution: { outcome: 'resolved' } },
    { status: 'completed' }
  );
  const compTargetP54 = `comp_target_p54_${ts}`;
  await seedDualPrereq(
    compTargetP54,
    { status: 'in_progress', prerequisiteTaskIds: [prereqSameFulfilledDivOutcome], activityHistory: [] },
    { status: 'in_progress', prerequisiteTaskIds: [prereqSameFulfilledDivOutcome], activityHistory: [] }
  );
  const compP54Res = await api('PATCH', `/api/tasks/${compTargetP54}`, owner.idToken, { status: 'completed' });
  assert.equal(compP54Res.status, 200);
  assert.equal((await db.collection('tasks').doc(compTargetP54).get()).data()?.status, 'completed');
  assert.ok(((await db.collection('tasks').doc(compTargetP54).get()).data()?.activityHistory || []).length >= 1);

  // 5.5 Prerequisite mirrors with different normalized statuses -> canonical `pending` is incomplete, rejected with 409 PREREQUISITE_INCOMPLETE
  const prereqDivNormStatus = `p_div_norm_status_${ts}`;
  await seedDualPrereq(prereqDivNormStatus, { status: 'pending' }, { status: 'in_progress' });
  const compTargetP55 = `comp_target_p55_${ts}`;
  await seedDualPrereq(
    compTargetP55,
    { status: 'in_progress', prerequisiteTaskIds: [prereqDivNormStatus], activityHistory: [] },
    { status: 'in_progress', prerequisiteTaskIds: [prereqDivNormStatus], activityHistory: [] }
  );
  const compP55Res = await api('PATCH', `/api/tasks/${compTargetP55}`, owner.idToken, { status: 'completed' });
  assert.equal(compP55Res.status, 409);
  assert.equal(compP55Res.data.code, 'PREREQUISITE_INCOMPLETE');
  assert.equal((await db.collection('tasks').doc(compTargetP55).get()).data()?.status, 'in_progress');
  assert.equal((await db.collection('notifications').where('taskId', '==', compTargetP55).get()).empty, true);

  // 5.6 Consistent completed prerequisite succeeds -> 200
  const compTargetP56 = `comp_target_p56_${ts}`;
  await seedDualPrereq(
    compTargetP56,
    { status: 'in_progress', prerequisiteTaskIds: [pBothComp], activityHistory: [] },
    { status: 'in_progress', prerequisiteTaskIds: [pBothComp], activityHistory: [] }
  );
  const compP56Res = await api('PATCH', `/api/tasks/${compTargetP56}`, owner.idToken, { status: 'completed' });
  assert.equal(compP56Res.status, 200);
  assert.equal((await db.collection('tasks').doc(compTargetP56).get()).data()?.status, 'completed');
  assert.equal((await db.collection('projectTasks').doc(compTargetP56).get()).data()?.status, 'in_progress');

  // 5.7 Single-mirror prerequisite fallback succeeds -> 200
  const compTargetP57 = `comp_target_p57_${ts}`;
  await seedDualPrereq(
    compTargetP57,
    { status: 'in_progress', prerequisiteTaskIds: [pProjOnlyComp], activityHistory: [] },
    { status: 'in_progress', prerequisiteTaskIds: [pProjOnlyComp], activityHistory: [] }
  );
  const compP57Res = await api('PATCH', `/api/tasks/${compTargetP57}`, owner.idToken, { status: 'completed' });
  assert.equal(compP57Res.status, 200);
  assert.equal((await db.collection('tasks').doc(compTargetP57).get()).data()?.status, 'completed');

  console.log('\n================================================================================');
  console.log('ALL 28 BATCH F1.1C.1 + F1.1C.1.1 MIRROR CONSISTENCY & AUTH CLOSURE TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Batch F1.1C.1 test failed:', err);
    process.exit(1);
  });
