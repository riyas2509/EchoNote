/**
 * Feature 2 Backend Consistency Fixes (Combined Batch)
 * Covers:
 * - Workstream A: lib/followUpRecommendationService.ts completion/terminal semantics (Firestore Emulator)
 * - Workstream B: lib/dependencyGraph.ts & GET /api/projects/:projectId/continuity (unit + live server + Emulator)
 * - Workstream C: Template task organizationId in server.ts & lib/templateProjectRoutes.ts (live server + Emulator)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { buildProjectDependencyGraph } from '../lib/dependencyGraph.ts';
import { applyPersistentRecommendation } from '../lib/followUpRecommendationService.ts';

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

async function api(method: string, urlPath: string, token: string, body?: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Feature 2 Backend Consistency Batch Tests (Workstreams A, B, C)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`batch.owner.${ts}@echonote.local`, 'TestPass!2026', 'Batch Owner');
  const member = await getEmulatorToken(`batch.member.${ts}@echonote.local`, 'TestPass!2026', 'Batch Member');

  for (const u of [owner, member]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid, email: u.email, displayName: u.email.split('@')[0], accountStatus: 'active', disabled: false, createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_batch_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId, name: 'Batch Org', ownerId: owner.uid, ownerEmail: owner.email, createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId, userId: owner.uid, email: owner.email, role: 'owner', status: 'active',
  });
  await db.collection('orgMembers').doc(`${member.uid}_${orgId}`).set({
    orgId, userId: member.uid, email: member.email, role: 'member', status: 'active',
  });

  let passed = 0;

  // =========================================================================
  // Workstream A: followUpRecommendationService.ts (Firestore Emulator)
  // =========================================================================
  console.log('--- Workstream A: followUpRecommendationService.ts ---');
  {
    const projectId = `proj_wsa_${ts}`;
    const projectData = {
      id: projectId, name: 'WSA Project', organizationId: orgId, userId: owner.uid, ownerId: owner.uid, ownerEmail: owner.email,
      members: [
        { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
        { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', status: 'active' },
      ],
    };
    await db.collection('projects').doc(projectId).set(projectData);

    const prereqId = `wsa_prereq_${ts}`;
    await db.collection('tasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'WSA Prereq', status: 'in_progress', assigneeEmail: owner.email, createdBy: owner.uid,
    });

    const dependents = [
      { id: `wsa_dep_comp_${ts}`, status: 'completed' },
      { id: `wsa_dep_done_${ts}`, status: 'done' },
      { id: `wsa_dep_comp_sup_${ts}`, status: 'completed', resolution: { outcome: 'superseded' } },
      { id: `wsa_dep_comp_canc_${ts}`, status: 'completed', resolution: { outcome: 'cancelled' } },
      { id: `wsa_dep_canc_${ts}`, status: 'cancelled' },
      { id: `wsa_dep_canus_${ts}`, status: 'canceled' },
      { id: `wsa_dep_active_${ts}`, status: 'pending' },
    ];
    for (const d of dependents) {
      await db.collection('tasks').doc(d.id).set({
        ...d,
        projectId,
        organizationId: orgId,
        title: d.id,
        prerequisiteTaskIds: [prereqId],
        assigneeId: member.uid,
        assigneeEmail: member.email,
        createdBy: owner.uid,
      });
    }

    const recId = `wsa_rec_${ts}`;
    await db.collection('projects').doc(projectId).collection('followUpRecommendations').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      status: 'approved',
      version: 1,
      targetType: 'task',
      targetId: prereqId,
      sourceTaskId: prereqId,
      linkedTaskId: prereqId,
      supportedApplyActions: ['transition_task_status'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const result = await applyPersistentRecommendation(db, {
      projectId,
      projectData,
      organizationId: orgId,
      recommendationId: recId,
      actor: { uid: owner.uid, email: owner.email, name: 'Batch Owner' },
      payload: { actionType: 'transition_task_status', status: 'completed', expectedVersion: 1 },
    });
    assert.equal(result.updatedTask?.status, 'completed');

    const notifsSnap = await db.collection('notifications').where('projectId', '==', projectId).get();
    assert.equal(notifsSnap.size, 1, `Expected exactly 1 notification (only active dependent), got ${notifsSnap.size}`);
    assert.equal(notifsSnap.docs[0].data().metadata?.affectedTaskId, `wsa_dep_active_${ts}`);

    // Also verify superseded prerequisite blocks transition_task_status -> completed (Option B)
    const supPrereqId = `wsa_sup_prereq_${ts}`;
    await db.collection('tasks').doc(supPrereqId).set({
      id: supPrereqId, projectId, organizationId: orgId, title: 'Sup Prereq', status: 'completed', resolution: { outcome: 'superseded' },
    });
    const blockedTaskId = `wsa_blocked_task_${ts}`;
    await db.collection('tasks').doc(blockedTaskId).set({
      id: blockedTaskId, projectId, organizationId: orgId, title: 'Blocked Task', status: 'pending', prerequisiteTaskIds: [supPrereqId],
    });
    const recBlockedId = `wsa_rec_blocked_${ts}`;
    await db.collection('projects').doc(projectId).collection('followUpRecommendations').doc(recBlockedId).set({
      id: recBlockedId, projectId, organizationId: orgId, status: 'approved', version: 1,
      targetType: 'task', targetId: blockedTaskId, sourceTaskId: blockedTaskId, linkedTaskId: blockedTaskId,
      supportedApplyActions: ['transition_task_status'], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () => applyPersistentRecommendation(db, {
        projectId, projectData, organizationId: orgId, recommendationId: recBlockedId,
        actor: { uid: owner.uid, email: owner.email, name: 'Batch Owner' },
        payload: { actionType: 'transition_task_status', status: 'completed', expectedVersion: 1 },
      }),
      (err: any) => err && err.statusCode === 409 && err.errorCode === 'DEPENDENCY_BLOCKED'
    );

    passed++;
    console.log('  [PASS] Workstream A: followUpRecommendationService notifies only active dependent & enforces Option B on superseded/cancelled');
  }

  // =========================================================================
  // Workstream B: lib/dependencyGraph.ts & Continuity Route
  // =========================================================================
  console.log('\n--- Workstream B: lib/dependencyGraph.ts & Continuity ---');
  {
    const graph = buildProjectDependencyGraph(
      [
        { id: 'g_done', projectId: 'pg', title: 'Legacy Done', status: 'done', assigneeEmail: 'a@b.com', priority: 'medium', createdBy: 'u', createdAt: '2026-01-01' },
        { id: 'g_comp', projectId: 'pg', title: 'Completed', status: 'completed', assigneeEmail: 'a@b.com', priority: 'medium', createdBy: 'u', createdAt: '2026-01-01' },
        { id: 'g_sup', projectId: 'pg', title: 'Superseded', status: 'completed', resolution: { outcome: 'superseded' }, dueDate: '2020-01-01', assigneeEmail: 'a@b.com', priority: 'medium', createdBy: 'u', createdAt: '2026-01-01' },
        { id: 'g_canc', projectId: 'pg', title: 'Cancelled', status: 'cancelled', dueDate: '2020-01-01', assigneeEmail: 'a@b.com', priority: 'medium', createdBy: 'u', createdAt: '2026-01-01' },
        { id: 'g_dep_ok', projectId: 'pg', title: 'Unblocked Dep', status: 'pending', prerequisiteTaskIds: ['g_done', 'g_comp'], assigneeEmail: 'a@b.com', priority: 'medium', createdBy: 'u', createdAt: '2026-01-01' },
        { id: 'g_dep_blocked', projectId: 'pg', title: 'Blocked by Sup/Canc', status: 'pending', prerequisiteTaskIds: ['g_sup', 'g_canc'], assigneeEmail: 'a@b.com', priority: 'medium', createdBy: 'u', createdAt: '2026-01-01' },
      ] as any[],
      { referenceDate: '2026-06-01' }
    );

    const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
    const edgeById = new Map(graph.edges.map(e => [e.id, e]));

    assert.equal(edgeById.get('g_done->g_dep_ok')?.isSatisfied, true);
    assert.equal(edgeById.get('g_done->g_dep_ok')?.isBlocking, false);
    assert.equal(edgeById.get('g_comp->g_dep_ok')?.isSatisfied, true);
    assert.equal(edgeById.get('g_sup->g_dep_blocked')?.isSatisfied, false);
    assert.equal(edgeById.get('g_sup->g_dep_blocked')?.isBlocking, true);
    assert.equal(edgeById.get('g_canc->g_dep_blocked')?.isSatisfied, false);
    assert.equal(edgeById.get('g_canc->g_dep_blocked')?.isBlocking, true);

    assert.equal(nodeById.get('g_done')?.visualStatus, 'completed');
    assert.equal(nodeById.get('g_comp')?.visualStatus, 'completed');
    assert.equal(nodeById.get('g_sup')?.visualStatus, 'terminal');
    assert.equal(nodeById.get('g_canc')?.visualStatus, 'terminal');
    assert.equal(nodeById.get('g_dep_ok')?.visualStatus, 'active');
    assert.equal(nodeById.get('g_dep_blocked')?.visualStatus, 'blocked');
    assert.equal(graph.summary.completedCount, 2);
    assert.equal(graph.summary.activeCount, 1);

    passed++;
    console.log('  [PASS] Workstream B (Graph): dependencyGraph classifies done/completed vs superseded/cancelled per Option B');
  }

  {
    const projectId = `proj_wsb_cont_${ts}`;
    await db.collection('projects').doc(projectId).set({
      id: projectId, name: 'WSB Continuity', organizationId: orgId, userId: owner.uid, ownerId: owner.uid, ownerEmail: owner.email,
      members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' }],
      createdAt: new Date().toISOString(),
    });

    const priorRecId = `rec_wsb_prior_${ts}`;
    await db.collection('recordings').doc(priorRecId).set({
      id: priorRecId, projectId, organizationId: orgId, userId: owner.uid, title: 'Prior Meeting', createdAt: new Date(ts - 100000).toISOString(),
    });

    const seedContTasks = [
      { id: `c_done_${ts}`, title: 'Legacy Done Cont', status: 'done' },
      { id: `c_canc_${ts}`, title: 'Cancelled Cont', status: 'cancelled' },
      { id: `c_canus_${ts}`, title: 'Canceled US Cont', status: 'canceled' },
      { id: `c_sup_${ts}`, title: 'Superseded Cont', status: 'pending', resolution: { outcome: 'superseded' } },
      { id: `c_open_${ts}`, title: 'Open Pending Cont', status: 'pending' },
    ];
    for (const t of seedContTasks) {
      await db.collection('tasks').doc(t.id).set({
        ...t, projectId, organizationId: orgId, sourceRecordingId: priorRecId, createdAt: new Date().toISOString(),
      });
    }

    const res = await api('GET', `/api/projects/${projectId}/continuity`, owner.idToken);
    assert.equal(res.status, 200, `GET continuity failed: ${JSON.stringify(res.data)}`);
    const itemIds = (res.data.continuityItems || []).map((i: any) => i.id || i.taskId);
    assert.deepEqual(itemIds, [`c_open_${ts}`], `Expected only open task in continuity, got: ${JSON.stringify(itemIds)}`);

    passed++;
    console.log('  [PASS] Workstream B (Continuity): GET continuity excludes legacy done, cancelled, canceled, and superseded tasks');
  }

  // =========================================================================
  // Workstream C: Template Task organizationId (server.ts & templateProjectRoutes.ts)
  // =========================================================================
  console.log('\n--- Workstream C: Template Task organizationId ---');
  {
    const projectId = `proj_wsc_apply_${ts}`;
    await db.collection('projects').doc(projectId).set({
      id: projectId, name: 'WSC Apply Project', organizationId: orgId, userId: owner.uid, ownerId: owner.uid, ownerEmail: owner.email,
      members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' }],
      createdAt: new Date().toISOString(),
    });

    const tplId = `tpl_wsc_${ts}`;
    await db.collection('taskTemplates').doc(tplId).set({
      id: tplId,
      name: 'WSC Task Template',
      scope: 'project',
      projectId,
      organizationId: orgId,
      createdBy: owner.uid,
      tasks: [
        { id: 'item_1', title: 'Template Task 1', priority: 'high', startOffsetDays: 0, dueOffsetDays: 2 },
        { id: 'item_2', title: 'Template Task 2', priority: 'medium', startOffsetDays: 1, dueOffsetDays: 4, prerequisiteTemplateItemIds: ['item_1'] },
      ],
      createdAt: new Date().toISOString(),
    });

    // Include forged organizationId in body to ensure authoritative projectOrgId is used
    const applyRes = await api('POST', `/api/projects/${projectId}/task-templates/${tplId}/apply`, owner.idToken, {
      assigneeEmail: member.email,
      organizationId: `forged_org_${ts}`,
    });
    assert.equal(applyRes.status, 201, `Apply template failed: ${JSON.stringify(applyRes.data)}`);
    assert.equal(applyRes.data.tasks.length, 2);

    for (const t of applyRes.data.tasks) {
      assert.equal(t.organizationId, orgId);
      const tDoc = (await db.collection('tasks').doc(t.id).get()).data();
      const ptSnap = await db.collection('projectTasks').doc(t.id).get();
      assert.equal(tDoc?.organizationId, orgId);
      if (ptSnap.exists) {
        assert.equal(ptSnap.data()?.organizationId, orgId);
      }
    }

    // Personal project (no organizationId) -> organizationId: null
    const personalProjId = `proj_wsc_personal_${ts}`;
    await db.collection('projects').doc(personalProjId).set({
      id: personalProjId, name: 'Personal Project', userId: owner.uid, ownerId: owner.uid, ownerEmail: owner.email,
      members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' }],
      createdAt: new Date().toISOString(),
    });
    const personalTplId = `tpl_wsc_pers_${ts}`;
    await db.collection('taskTemplates').doc(personalTplId).set({
      id: personalTplId, name: 'Personal Tpl', scope: 'project', projectId: personalProjId, createdBy: owner.uid,
      tasks: [{ id: 'p_item_1', title: 'Personal Task 1' }],
      createdAt: new Date().toISOString(),
    });
    const applyPersRes = await api('POST', `/api/projects/${personalProjId}/task-templates/${personalTplId}/apply`, owner.idToken, {});
    assert.equal(applyPersRes.status, 201);
    assert.equal(applyPersRes.data.tasks[0].organizationId, null);
    assert.equal((await db.collection('tasks').doc(applyPersRes.data.tasks[0].id).get()).data()?.organizationId, null);
    const persPtSnap = await db.collection('projectTasks').doc(applyPersRes.data.tasks[0].id).get();
    if (persPtSnap.exists) {
      assert.equal(persPtSnap.data()?.organizationId, null);
    }

    // Project template route: POST /api/projects/from-template
    const projTplId = `ptpl_wsc_${ts}`;
    await db.collection('projectTemplates').doc(projTplId).set({
      id: projTplId,
      name: 'WSC Project Template',
      scope: 'organization',
      organizationId: orgId,
      createdBy: owner.uid,
      tasks: [
        { id: 'pt_1', title: 'Proj Tpl Task 1', rolePlaceholder: 'Lead', startOffsetDays: 0, dueOffsetDays: 3 },
      ],
      createdAt: new Date().toISOString(),
    });

    const fromTplRes = await api('POST', '/api/projects/from-template', owner.idToken, {
      templateId: projTplId,
      projectName: `Template Project ${ts}`,
      organizationId: orgId,
      roleMappings: { Lead: member.email },
    });
    assert.equal(fromTplRes.status, 201, `from-template failed: ${JSON.stringify(fromTplRes.data)}`);
    assert.equal(fromTplRes.data.project.organizationId, orgId);
    const createdProjId = fromTplRes.data.project.id;
    const tasksSnap = await db.collection('tasks').where('projectId', '==', createdProjId).get();
    const ptSnap = await db.collection('projectTasks').where('projectId', '==', createdProjId).get();
    assert.equal(tasksSnap.size, 1);
    assert.ok(ptSnap.size === 0 || ptSnap.size === 1);
    assert.equal(tasksSnap.docs[0].data().organizationId, orgId);
    assert.equal(ptSnap.docs[0].data().organizationId, orgId);

    passed++;
    console.log('  [PASS] Workstream C: template task creation populates authoritative organizationId on tasks & projectTasks');
  }

  console.log(`\nPassed ${passed} Feature 2 Backend Consistency Batch assertions (Workstreams A, B, C).`);
}

runTests().catch(err => {
  console.error('Feature 2 Backend Consistency Batch suite failed:', err);
  process.exit(1);
});
