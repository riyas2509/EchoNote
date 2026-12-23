/**
 * Feature 2 — Fix Group 2, Stage 2: Real Auth + Firestore Emulator Verification
 *
 * Covers:
 * - A-2: POST /api/projects/:projectId/tasks transactional & legacy deduplication
 * - A-4: POST .../sync-execution fallback deduplication across tasks & projectTasks
 * - B-3: PATCH /api/tasks/:taskId reopening clears resolution state while preserving continuity history
 * - C-2: DELETE /api/tasks/:taskId transactional dependency checks across both collections & concurrency safety
 * - C-3: DELETE /api/tasks/:taskId dismisses active taskExceptions ('Parent task deleted') & deletes guards while preserving continuityResolutions
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';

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

function getGuardId(taskId: string, type: string): string {
  const hash = crypto.createHash('sha256').update(`${taskId}:${type}`).digest('hex').slice(0, 32);
  return `exguard_${hash}`;
}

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

async function api(method: string, urlPath: string, token?: string, body?: any) {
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
  console.log('================================================================================');
  console.log('Running Feature 2 Fix Group 2 — Stage 2 Suite (Real Auth + Firestore Emulators)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`fg2s2.owner.${ts}@echonote.local`, 'TestPass!2026', 'FG2S2 Owner');
  const editor = await getEmulatorToken(`fg2s2.editor.${ts}@echonote.local`, 'TestPass!2026', 'FG2S2 Editor');
  const outsider = await getEmulatorToken(`fg2s2.outsider.${ts}@echonote.local`, 'TestPass!2026', 'FG2S2 Outsider');

  for (const u of [owner, editor, outsider]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const projectId = `proj_fg2s2_${ts}`;
  const otherProjectId = `proj_fg2s2_other_${ts}`;
  for (const pid of [projectId, otherProjectId]) {
    await db.collection('projects').doc(pid).set({
      id: pid,
      name: `Project ${pid}`,
      userId: owner.uid,
      ownerId: owner.uid,
      ownerEmail: owner.email,
      members: [
        { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
        { uid: editor.uid, userId: editor.uid, email: editor.email, role: 'editor', status: 'active' },
      ],
      createdAt: new Date().toISOString(),
    });
    await db.collection('projectMembers').doc(`${editor.uid}_${pid}`).set({
      userId: editor.uid,
      projectId: pid,
      email: editor.email,
      role: 'editor',
      status: 'active',
    });
  }

  // =========================================================================
  // 1. A-2: POST /api/projects/:projectId/tasks deduplication
  // =========================================================================
  const decId = `dec_a2_${ts}`;
  const firstDec = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Decision Task 1',
    sourceType: 'meeting_decision',
    sourceDecisionId: decId,
  });
  assert.equal(firstDec.status, 201);
  const dupDec = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Decision Task 1 Duplicate',
    sourceType: 'meeting_decision',
    sourceDecisionId: decId,
  });
  assert.equal(dupDec.status, 200);
  assert.equal(dupDec.data.isDuplicateReused, true);
  assert.equal(dupDec.data.task.id, firstDec.data.task.id);

  // Cross-project same sourceDecisionId must NOT be blocked
  const otherProjDec = await api('POST', `/api/projects/${otherProjectId}/tasks`, owner.idToken, {
    title: 'Other Project Decision Task',
    sourceType: 'meeting_decision',
    sourceDecisionId: decId,
  });
  assert.equal(otherProjDec.status, 201);
  assert.notEqual(otherProjDec.data.task.id, firstDec.data.task.id);

  // Legacy sourceDecisionId in projectTasks ONLY
  const legacyDecId = `dec_legacy_a2_${ts}`;
  const legacyDecTaskId = `task_legacy_dec_${ts}`;
  await db.collection('projectTasks').doc(legacyDecTaskId).set({
    id: legacyDecTaskId,
    projectId,
    title: 'Legacy ProjectTasks Decision',
    status: 'pending',
    sourceType: 'meeting_decision',
    sourceDecisionId: legacyDecId,
    createdBy: owner.uid,
  });
  const dupLegacyDec = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Duplicate of Legacy ProjectTasks Decision',
    sourceType: 'meeting_decision',
    sourceDecisionId: legacyDecId,
  });
  assert.equal(dupLegacyDec.status, 200);
  assert.equal(dupLegacyDec.data.isDuplicateReused, true);
  assert.equal(dupLegacyDec.data.task.id, legacyDecTaskId);
  assert.equal((await db.collection('tasks').doc(legacyDecTaskId).get()).exists, true, 'Legacy-only task backfilled into tasks');

  // Legacy sourceActionItem in tasks and in projectTasks only
  const actIdTasks = `act_tasks_${ts}`;
  const actTasksRes = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Action Task',
    sourceType: 'meeting_action_item',
    sourceActionItem: actIdTasks,
  });
  assert.equal(actTasksRes.status, 201);
  const dupActTasks = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Action Task Dup',
    sourceType: 'meeting_action_item',
    sourceActionItem: actIdTasks,
  });
  assert.equal(dupActTasks.status, 200);
  assert.equal(dupActTasks.data.isDuplicateReused, true);

  const legacyActId = `act_legacy_${ts}`;
  const legacyActTaskId = `task_legacy_act_${ts}`;
  await db.collection('projectTasks').doc(legacyActTaskId).set({
    id: legacyActTaskId,
    projectId,
    title: 'Legacy Action Item',
    status: 'pending',
    sourceType: 'meeting_action_item',
    sourceActionItem: legacyActId,
    createdBy: owner.uid,
  });
  const dupLegacyAct = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Dup Legacy Action Item',
    sourceType: 'meeting_action_item',
    sourceActionItem: legacyActId,
  });
  assert.equal(dupLegacyAct.status, 200);
  assert.equal(dupLegacyAct.data.isDuplicateReused, true);
  assert.equal(dupLegacyAct.data.task.id, legacyActTaskId);

  // Concurrent POST requests with same sourceDecisionId -> 1 logical task
  const concDecId = `dec_conc_${ts}`;
  const [conc1, conc2] = await Promise.all([
    api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
      title: 'Concurrent Task',
      sourceType: 'meeting_decision',
      sourceDecisionId: concDecId,
    }),
    api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Concurrent Task',
      sourceType: 'meeting_decision',
      sourceDecisionId: concDecId,
    }),
  ]);
  const statuses = [conc1.status, conc2.status].sort();
  assert.deepEqual(statuses, [200, 201], `Expected one 201 and one 200, got ${JSON.stringify(statuses)}`);
  assert.equal(conc1.data.task.id, conc2.data.task.id, 'Concurrent POSTs must converge on 1 logical task ID');
  const concTasksSnap = await db.collection('tasks').where('projectId', '==', projectId).where('sourceDecisionId', '==', concDecId).get();
  const concProjSnap = await db.collection('projectTasks').where('projectId', '==', projectId).where('sourceDecisionId', '==', concDecId).get();
  assert.equal(concTasksSnap.size, 1);
  assert.equal(concProjSnap.size, 1);

  // Requests without source identifiers (or whitespace-only source identifiers) continue to create distinct tasks
  const noSrc1 = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Plain Task 1',
    sourceDecisionId: '   ',
    sourceActionItem: '\t  ',
  });
  const noSrc2 = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Plain Task 2',
    sourceDecisionId: '   ',
    sourceActionItem: ' ',
  });
  assert.equal(noSrc1.status, 201);
  assert.equal(noSrc2.status, 201);
  assert.notEqual(noSrc1.data.task.id, noSrc2.data.task.id);
  assert.equal(noSrc1.data.task.sourceDecisionId, undefined);
  assert.equal(noSrc1.data.task.sourceActionItem, undefined);

  // Both identifiers supplied: existing task matches ONLY sourceDecisionId
  const bothDecOnly = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Both Supplied Matching Decision Only',
    sourceType: 'meeting_decision',
    sourceDecisionId: decId,
    sourceActionItem: `act_unseen_${ts}`,
  });
  assert.equal(bothDecOnly.status, 200);
  assert.equal(bothDecOnly.data.isDuplicateReused, true);
  assert.equal(bothDecOnly.data.task.id, firstDec.data.task.id);

  // Both identifiers supplied: existing task matches ONLY sourceActionItem
  const bothActOnly = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Both Supplied Matching Action Only',
    sourceType: 'meeting_action_item',
    sourceDecisionId: `dec_unseen_${ts}`,
    sourceActionItem: actIdTasks,
  });
  assert.equal(bothActOnly.status, 200);
  assert.equal(bothActOnly.data.isDuplicateReused, true);
  assert.equal(bothActOnly.data.task.id, actTasksRes.data.task.id);

  // Both identifiers supplied: identifiers resolve to DIFFERENT existing tasks -> 409 Conflict
  const conflictBoth = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Conflicting Both Identifiers',
    sourceType: 'meeting_decision',
    sourceDecisionId: decId,
    sourceActionItem: actIdTasks,
  });
  assert.equal(conflictBoth.status, 409, `Expected 409 Conflict, got ${conflictBoth.status}`);

  // Concurrent requests with the same combined (sourceDecisionId + sourceActionItem) identity converge on 1 task
  const concBothDecId = `dec_conc_both_${ts}`;
  const concBothActId = `act_conc_both_${ts}`;
  const [cb1, cb2] = await Promise.all([
    api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
      title: 'Concurrent Combined Task',
      sourceType: 'meeting_decision',
      sourceDecisionId: concBothDecId,
      sourceActionItem: concBothActId,
    }),
    api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Concurrent Combined Task',
      sourceType: 'meeting_decision',
      sourceDecisionId: concBothDecId,
      sourceActionItem: concBothActId,
    }),
  ]);
  assert.deepEqual([cb1.status, cb2.status].sort(), [200, 201]);
  assert.equal(cb1.data.task.id, cb2.data.task.id);
  const cbTaskDoc = await db.collection('tasks').doc(cb1.data.task.id).get();
  const cbProjDoc = await db.collection('projectTasks').doc(cb1.data.task.id).get();
  assert.equal(cbTaskDoc.exists, true);
  assert.equal(cbProjDoc.exists, true);
  assert.equal(cbTaskDoc.data()?.sourceDecisionId, concBothDecId);
  assert.equal(cbProjDoc.data()?.sourceActionItem, concBothActId);

  // Persist second source identity on reuse: D1 -> (D1 + A1) -> A1-only -> conflict (D1 + A_other)
  const d1 = `dec_assoc_${ts}`;
  const a1 = `act_assoc_${ts}`;
  const createD1 = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'D1 Only Task',
    sourceType: 'meeting_decision',
    sourceDecisionId: d1,
  });
  assert.equal(createD1.status, 201);
  const d1TaskId = createD1.data.task.id;

  const reuseWithA1 = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'D1 + A1 Reuse',
    sourceType: 'meeting_decision',
    sourceDecisionId: d1,
    sourceActionItem: a1,
  });
  assert.equal(reuseWithA1.status, 200);
  assert.equal(reuseWithA1.data.isDuplicateReused, true);
  assert.equal(reuseWithA1.data.task.id, d1TaskId);
  assert.equal((await db.collection('tasks').doc(d1TaskId).get()).data()?.sourceDecisionId, d1);
  assert.equal((await db.collection('tasks').doc(d1TaskId).get()).data()?.sourceActionItem, a1);
  assert.equal((await db.collection('projectTasks').doc(d1TaskId).get()).data()?.sourceDecisionId, d1);
  assert.equal((await db.collection('projectTasks').doc(d1TaskId).get()).data()?.sourceActionItem, a1);

  const reuseByA1Only = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'A1 Only Lookup',
    sourceType: 'meeting_action_item',
    sourceActionItem: a1,
  });
  assert.equal(reuseByA1Only.status, 200);
  assert.equal(reuseByA1Only.data.isDuplicateReused, true);
  assert.equal(reuseByA1Only.data.task.id, d1TaskId);

  const conflictD1OtherA = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Conflicting A',
    sourceType: 'meeting_decision',
    sourceDecisionId: d1,
    sourceActionItem: `act_wrong_${ts}`,
  });
  assert.equal(conflictD1OtherA.status, 409);

  // Inverse scenario: A2 -> (D2 + A2) -> D2-only -> conflict (D_other + A2)
  const d2 = `dec_inv_${ts}`;
  const a2 = `act_inv_${ts}`;
  const createA2 = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'A2 Only Task',
    sourceType: 'meeting_action_item',
    sourceActionItem: a2,
  });
  assert.equal(createA2.status, 201);
  const a2TaskId = createA2.data.task.id;

  const reuseWithD2 = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'D2 + A2 Reuse',
    sourceType: 'meeting_action_item',
    sourceDecisionId: d2,
    sourceActionItem: a2,
  });
  assert.equal(reuseWithD2.status, 200);
  assert.equal(reuseWithD2.data.isDuplicateReused, true);
  assert.equal(reuseWithD2.data.task.id, a2TaskId);
  assert.equal((await db.collection('tasks').doc(a2TaskId).get()).data()?.sourceDecisionId, d2);
  assert.equal((await db.collection('projectTasks').doc(a2TaskId).get()).data()?.sourceDecisionId, d2);

  const reuseByD2Only = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'D2 Only Lookup',
    sourceType: 'meeting_decision',
    sourceDecisionId: d2,
  });
  assert.equal(reuseByD2Only.status, 200);
  assert.equal(reuseByD2Only.data.isDuplicateReused, true);
  assert.equal(reuseByD2Only.data.task.id, a2TaskId);

  const conflictA2OtherD = await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, {
    title: 'Conflicting D',
    sourceType: 'meeting_action_item',
    sourceDecisionId: `dec_wrong_${ts}`,
    sourceActionItem: a2,
  });
  assert.equal(conflictA2OtherD.status, 409);

  console.log('✅ Test 1 passed: A-2 POST transactional & legacy-compatible deduplication verified.');

  // =========================================================================
  // 2. A-4: sync-execution fallback deduplication across tasks & projectTasks
  // =========================================================================
  const syncTasksDecId = `dec_sync_tasks_${ts}`;
  const syncLegacyDecId = `dec_sync_legacy_${ts}`;
  const syncTasksActId = `act_sync_tasks_${ts}`;
  const syncLegacyActId = `act_sync_legacy_${ts}`;
  const syncNewDecId = `dec_sync_new_${ts}`;

  await db.collection('tasks').doc(`legacy_t_${ts}`).set({
    id: `legacy_t_${ts}`,
    projectId,
    title: 'Existing Tasks Decision',
    customRichField: 'preserve-me-fallback',
    status: 'pending',
    sourceDecisionId: syncTasksDecId,
  });
  // Deterministic tasks-only match (mirror missing) -> must backfill into projectTasks
  const detSyncDecId = `dec_sync_det_${ts}`;
  const detSyncHash = crypto.createHash('sha256').update(`${projectId}:meeting_decision:${detSyncDecId}`).digest('hex').slice(0, 24);
  const detSyncTaskId = `task_sync_${detSyncHash}`;
  await db.collection('tasks').doc(detSyncTaskId).set({
    id: detSyncTaskId,
    projectId,
    title: 'Existing Deterministic Tasks-Only Decision',
    customRichField: 'preserve-me-deterministic',
    status: 'pending',
    sourceType: 'meeting_decision',
    sourceDecisionId: detSyncDecId,
  });
  await db.collection('projectTasks').doc(`legacy_pt_${ts}`).set({
    id: `legacy_pt_${ts}`,
    projectId,
    title: 'Existing ProjectTasks-Only Decision',
    status: 'pending',
    sourceDecisionId: syncLegacyDecId,
  });
  await db.collection('tasks').doc(`legacy_at_${ts}`).set({
    id: `legacy_at_${ts}`,
    projectId,
    title: 'Existing Tasks Action',
    status: 'pending',
    sourceActionItem: syncTasksActId,
  });
  await db.collection('projectTasks').doc(`legacy_apt_${ts}`).set({
    id: `legacy_apt_${ts}`,
    projectId,
    title: 'Existing ProjectTasks-Only Action',
    status: 'pending',
    sourceActionItem: syncLegacyActId,
  });
  // Cross-project item with syncNewDecId must NOT suppress current project creation
  await db.collection('projectTasks').doc(`other_proj_sync_${ts}`).set({
    id: `other_proj_sync_${ts}`,
    projectId: otherProjectId,
    title: 'Other Project Sync Decision',
    status: 'pending',
    sourceDecisionId: syncNewDecId,
  });

  const recId = `rec_a4_${ts}`;
  await db.collection('recordings').doc(recId).set({
    id: recId,
    projectId,
    userId: owner.uid,
    title: 'Stage 2 Sync Meeting',
    summary: {
      decisions: [
        { id: syncTasksDecId, decision: 'Existing Tasks Decision' },
        { id: detSyncDecId, decision: 'Existing Deterministic Tasks-Only Decision' },
        { id: syncLegacyDecId, decision: 'Existing ProjectTasks-Only Decision' },
        { id: syncNewDecId, decision: 'Brand New Sync Decision' },
      ],
      actionItems: [
        { id: syncTasksActId, task: 'Existing Tasks Action' },
        { id: syncLegacyActId, task: 'Existing ProjectTasks-Only Action' },
      ],
    },
    createdAt: new Date(ts - 60000).toISOString(),
  });

  const syncRes1 = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
    syncDecisions: true,
    syncActionItems: true,
  });
  assert.equal(syncRes1.status, 201);
  assert.equal(syncRes1.data.summary.createdTasksCount, 1, 'Only the 1 brand-new decision should be created');
  assert.equal(syncRes1.data.summary.reusedTasksCount, 5, 'All 5 existing tasks/projectTasks items must be reused');
  assert.equal((await db.collection('tasks').doc(`legacy_pt_${ts}`).get()).exists, true, 'projectTasks-only decision backfilled');
  assert.equal((await db.collection('tasks').doc(`legacy_apt_${ts}`).get()).exists, true, 'projectTasks-only action backfilled');
  const backfilledDetProj = (await db.collection('projectTasks').doc(detSyncTaskId).get()).data();
  assert.equal(backfilledDetProj?.customRichField, 'preserve-me-deterministic', 'tasks-only deterministic match must backfill to projectTasks');
  const backfilledFallbackProj = (await db.collection('projectTasks').doc(`legacy_t_${ts}`).get()).data();
  assert.equal(backfilledFallbackProj?.customRichField, 'preserve-me-fallback', 'tasks-only fallback match must backfill to projectTasks');

  const syncRes2 = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
    syncDecisions: true,
    syncActionItems: true,
  });
  assert.equal(syncRes2.status, 200);
  assert.equal(syncRes2.data.summary.createdTasksCount, 0);
  assert.equal(syncRes2.data.summary.reusedTasksCount, 6);

  // Conflicting fallback IDs across tasks and projectTasks for a decision identity -> 409, zero writes
  const conflictDecId = `dec_conflict_a4_${ts}`;
  const conflictSiblingDecId = `dec_conflict_sibling_${ts}`;
  const cDecTasksId = `c_dec_tasks_${ts}`;
  const cDecProjId = `c_dec_proj_${ts}`;
  await db.collection('tasks').doc(cDecTasksId).set({
    id: cDecTasksId,
    projectId,
    title: 'Conflict Decision in Tasks',
    status: 'pending',
    sourceDecisionId: conflictDecId,
  });
  await db.collection('projectTasks').doc(cDecProjId).set({
    id: cDecProjId,
    projectId,
    title: 'Conflict Decision in ProjectTasks',
    status: 'pending',
    sourceDecisionId: conflictDecId,
  });
  const recConflictDec = `rec_conflict_dec_${ts}`;
  await db.collection('recordings').doc(recConflictDec).set({
    id: recConflictDec,
    projectId,
    userId: owner.uid,
    title: 'Conflict Decision Sync Meeting',
    summary: {
      decisions: [
        { id: conflictDecId, decision: 'Conflicting Decision' },
        { id: conflictSiblingDecId, decision: 'Clean Sibling Decision' },
      ],
      actionItems: [],
    },
    createdAt: new Date(ts - 50000).toISOString(),
  });
  const conflictDecRes = await api('POST', `/api/projects/${projectId}/meetings/${recConflictDec}/sync-execution`, owner.idToken, {
    syncDecisions: true,
    syncActionItems: false,
  });
  assert.equal(conflictDecRes.status, 409, `Expected 409 Conflict, got ${conflictDecRes.status}`);
  assert.equal((await db.collection('projectTasks').doc(cDecTasksId).get()).exists, false, 'Conflict must not backfill tasks doc');
  assert.equal((await db.collection('tasks').doc(cDecProjId).get()).exists, false, 'Conflict must not backfill projectTasks doc');
  const siblingSnap = await db.collection('tasks').where('projectId', '==', projectId).where('sourceDecisionId', '==', conflictSiblingDecId).get();
  assert.equal(siblingSnap.empty, true, 'Aborted sync transaction must not create sibling task');

  // Conflicting fallback IDs across tasks and projectTasks for an action-item identity -> 409, zero writes
  const conflictActId = `act_conflict_a4_${ts}`;
  const cActTasksId = `c_act_tasks_${ts}`;
  const cActProjId = `c_act_proj_${ts}`;
  await db.collection('tasks').doc(cActTasksId).set({
    id: cActTasksId,
    projectId,
    title: 'Conflict Action in Tasks',
    status: 'pending',
    sourceActionItem: conflictActId,
  });
  await db.collection('projectTasks').doc(cActProjId).set({
    id: cActProjId,
    projectId,
    title: 'Conflict Action in ProjectTasks',
    status: 'pending',
    sourceActionItem: conflictActId,
  });
  const recConflictAct = `rec_conflict_act_${ts}`;
  await db.collection('recordings').doc(recConflictAct).set({
    id: recConflictAct,
    projectId,
    userId: owner.uid,
    title: 'Conflict Action Sync Meeting',
    summary: {
      decisions: [],
      actionItems: [{ id: conflictActId, task: 'Conflicting Action' }],
    },
    createdAt: new Date(ts - 40000).toISOString(),
  });
  const conflictActRes = await api('POST', `/api/projects/${projectId}/meetings/${recConflictAct}/sync-execution`, owner.idToken, {
    syncDecisions: false,
    syncActionItems: true,
  });
  assert.equal(conflictActRes.status, 409, `Expected 409 Conflict, got ${conflictActRes.status}`);
  assert.equal((await db.collection('projectTasks').doc(cActTasksId).get()).exists, false);
  assert.equal((await db.collection('tasks').doc(cActProjId).get()).exists, false);

  // Deterministic tasks doc exists, but a DIFFERENT projectTasks doc has the same sourceDecisionId -> 409, zero writes
  const detVsLegacyDecId = `dec_det_vs_legacy_${ts}`;
  const detVsLegacySiblingId = `dec_det_vs_legacy_sib_${ts}`;
  const detVsLegacyHash = crypto.createHash('sha256').update(`${projectId}:meeting_decision:${detVsLegacyDecId}`).digest('hex').slice(0, 24);
  const detVsLegacyTaskId = `task_sync_${detVsLegacyHash}`;
  const legacyDiffProjTaskId = `legacy_diff_proj_${ts}`;
  await db.collection('tasks').doc(detVsLegacyTaskId).set({
    id: detVsLegacyTaskId,
    projectId,
    title: 'Deterministic Tasks Doc',
    status: 'pending',
    sourceDecisionId: detVsLegacyDecId,
  });
  await db.collection('projectTasks').doc(legacyDiffProjTaskId).set({
    id: legacyDiffProjTaskId,
    projectId,
    title: 'Conflicting Legacy ProjectTasks Doc',
    status: 'pending',
    sourceDecisionId: detVsLegacyDecId,
  });
  const recDetVsLegacyDec = `rec_det_vs_legacy_dec_${ts}`;
  await db.collection('recordings').doc(recDetVsLegacyDec).set({
    id: recDetVsLegacyDec,
    projectId,
    userId: owner.uid,
    title: 'Deterministic vs Legacy Decision Meeting',
    summary: {
      decisions: [
        { id: detVsLegacyDecId, decision: 'Deterministic Tasks Doc' },
        { id: detVsLegacySiblingId, decision: 'Clean Sibling After Det Conflict' },
      ],
      actionItems: [],
    },
    createdAt: new Date(ts - 35000).toISOString(),
  });
  const detVsLegacyDecRes = await api('POST', `/api/projects/${projectId}/meetings/${recDetVsLegacyDec}/sync-execution`, owner.idToken, {
    syncDecisions: true,
    syncActionItems: false,
  });
  assert.equal(detVsLegacyDecRes.status, 409, `Expected 409 Conflict, got ${detVsLegacyDecRes.status}`);
  assert.equal((await db.collection('projectTasks').doc(detVsLegacyTaskId).get()).exists, false, 'Must not backfill projectTasks on conflict');
  assert.equal((await db.collection('tasks').doc(legacyDiffProjTaskId).get()).exists, false, 'Must not backfill tasks on conflict');
  assert.equal((await db.collection('tasks').doc(detVsLegacyTaskId).get()).data()?.title, 'Deterministic Tasks Doc');
  assert.equal((await db.collection('projectTasks').doc(legacyDiffProjTaskId).get()).data()?.title, 'Conflicting Legacy ProjectTasks Doc');
  assert.equal(
    (await db.collection('tasks').where('projectId', '==', projectId).where('sourceDecisionId', '==', detVsLegacySiblingId).get()).empty,
    true,
    'Aborted transaction must not create sibling task'
  );

  // Deterministic projectTasks doc exists, but a DIFFERENT tasks doc has the same sourceActionItem -> 409, zero writes
  const detVsLegacyActId = `act_det_vs_legacy_${ts}`;
  const detVsLegacyActSiblingId = `act_det_vs_legacy_sib_${ts}`;
  const detVsLegacyActHash = crypto.createHash('sha256').update(`${projectId}:meeting_action_item:${detVsLegacyActId}`).digest('hex').slice(0, 24);
  const detVsLegacyActTaskId = `task_sync_${detVsLegacyActHash}`;
  const legacyDiffTasksId = `legacy_diff_tasks_${ts}`;
  await db.collection('projectTasks').doc(detVsLegacyActTaskId).set({
    id: detVsLegacyActTaskId,
    projectId,
    title: 'Deterministic ProjectTasks Doc',
    status: 'pending',
    sourceActionItem: detVsLegacyActId,
  });
  await db.collection('tasks').doc(legacyDiffTasksId).set({
    id: legacyDiffTasksId,
    projectId,
    title: 'Conflicting Legacy Tasks Doc',
    status: 'pending',
    sourceActionItem: detVsLegacyActId,
  });
  const recDetVsLegacyAct = `rec_det_vs_legacy_act_${ts}`;
  await db.collection('recordings').doc(recDetVsLegacyAct).set({
    id: recDetVsLegacyAct,
    projectId,
    userId: owner.uid,
    title: 'Deterministic vs Legacy Action Meeting',
    summary: {
      decisions: [],
      actionItems: [
        { id: detVsLegacyActId, task: 'Deterministic ProjectTasks Doc' },
        { id: detVsLegacyActSiblingId, task: 'Clean Sibling Action After Det Conflict' },
      ],
    },
    createdAt: new Date(ts - 30000).toISOString(),
  });
  const detVsLegacyActRes = await api('POST', `/api/projects/${projectId}/meetings/${recDetVsLegacyAct}/sync-execution`, owner.idToken, {
    syncDecisions: false,
    syncActionItems: true,
  });
  assert.equal(detVsLegacyActRes.status, 409, `Expected 409 Conflict, got ${detVsLegacyActRes.status}`);
  assert.equal((await db.collection('tasks').doc(detVsLegacyActTaskId).get()).exists, false, 'Must not backfill tasks on conflict');
  assert.equal((await db.collection('projectTasks').doc(legacyDiffTasksId).get()).exists, false, 'Must not backfill projectTasks on conflict');
  assert.equal((await db.collection('projectTasks').doc(detVsLegacyActTaskId).get()).data()?.title, 'Deterministic ProjectTasks Doc');
  assert.equal((await db.collection('tasks').doc(legacyDiffTasksId).get()).data()?.title, 'Conflicting Legacy Tasks Doc');
  assert.equal(
    (await db.collection('tasks').where('projectId', '==', projectId).where('sourceActionItem', '==', detVsLegacyActSiblingId).get()).empty,
    true,
    'Aborted transaction must not create sibling action task'
  );

  console.log('✅ Test 2 passed: A-4 sync-execution fallback deduplication across tasks & projectTasks verified.');

  // =========================================================================
  // 3. B-3: Reopening completed/resolved tasks clears resolution while preserving continuity history
  // =========================================================================
  const reopenPendingRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Task To Resolve And Reopen To Pending',
    sourceRecordingId: recId,
  });
  assert.equal(reopenPendingRes.status, 201);
  const tPendingId = reopenPendingRes.data.task.id;

  const reopenInProgRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Task To Resolve And Reopen To InProgress',
    sourceRecordingId: recId,
  });
  assert.equal(reopenInProgRes.status, 201);
  const tInProgId = reopenInProgRes.data.task.id;

  const currentMeetingId = `rec_current_${ts}`;
  await db.collection('recordings').doc(currentMeetingId).set({
    id: currentMeetingId,
    projectId,
    userId: owner.uid,
    title: 'Follow-up Review Meeting',
    createdAt: new Date(ts).toISOString(),
  });

  // Resolve both via continuity/resolve
  for (const tid of [tPendingId, tInProgId]) {
    const resResolve = await api('POST', `/api/projects/${projectId}/meetings/${currentMeetingId}/continuity/resolve`, owner.idToken, {
      itemType: 'task',
      taskId: tid,
      outcome: 'resolved',
      notes: 'Done in review',
    });
    assert.equal(resResolve.status, 200, `continuity/resolve failed: ${JSON.stringify(resResolve.data)}`);
  }

  // Ordinary update on completed/resolved task must NOT erase resolution or completion metadata
  const ordinaryUpdate = await api('PATCH', `/api/tasks/${tPendingId}`, owner.idToken, {
    description: 'Post-completion comment',
  });
  assert.equal(ordinaryUpdate.status, 200);
  const afterOrdinary = (await db.collection('tasks').doc(tPendingId).get()).data();
  assert.equal(afterOrdinary?.status, 'completed');
  assert.equal(afterOrdinary?.resolution?.outcome, 'resolved');

  // Reopen first to 'pending', second to 'in_progress'
  const reopen1 = await api('PATCH', `/api/tasks/${tPendingId}`, owner.idToken, { status: 'pending' });
  assert.equal(reopen1.status, 200);
  const reopen2 = await api('PATCH', `/api/tasks/${tInProgId}`, owner.idToken, { status: 'in_progress' });
  assert.equal(reopen2.status, 200);

  for (const [tid, expectedStatus] of [
    [tPendingId, 'pending'],
    [tInProgId, 'in_progress'],
  ] as const) {
    const tDoc = (await db.collection('tasks').doc(tid).get()).data();
    const ptDoc = (await db.collection('projectTasks').doc(tid).get()).data();
    assert.equal(tDoc?.status, expectedStatus);
    assert.equal(ptDoc?.status, expectedStatus);
    assert.equal(tDoc?.resolution, undefined, 'tasks.resolution must be cleared on reopen');
    assert.equal(ptDoc?.resolution, undefined, 'projectTasks.resolution must be cleared on reopen');
    assert.equal(tDoc?.completedAt, undefined);
    assert.equal(tDoc?.completedBy, undefined);
    assert.ok(Array.isArray(tDoc?.activityHistory) && tDoc.activityHistory.some((a: any) => a.action === 'continuity_outcome'));
    assert.ok(tDoc.activityHistory.some((a: any) => a.action === 'status_reopened'));
    const contResSnap = await db.collection('continuityResolutions').doc(`${projectId}_task_${tid}`).get();
    assert.equal(contResSnap.exists, true, 'Historical continuityResolutions record must be preserved');
  }

  // Reopened tasks must appear in GET continuity again and be re-resolvable
  const contGet = await api('GET', `/api/projects/${projectId}/continuity?meetingId=${currentMeetingId}`, owner.idToken);
  assert.equal(contGet.status, 200);
  const returnedTaskIds = (contGet.data.items || []).map((i: any) => i.taskId || i.id);
  assert.ok(returnedTaskIds.includes(tPendingId), 'Reopened pending task must re-enter continuity');
  assert.ok(returnedTaskIds.includes(tInProgId), 'Reopened in_progress task must re-enter continuity');

  const reResolve = await api('POST', `/api/projects/${projectId}/meetings/${currentMeetingId}/continuity/resolve`, owner.idToken, {
    itemType: 'task',
    taskId: tPendingId,
    outcome: 'resolved',
    notes: 'Re-resolved after rework',
  });
  assert.equal(reResolve.status, 200);
  console.log('✅ Test 3 passed: B-3 reopening clears resolution state & restores continuity eligibility while preserving history.');

  // =========================================================================
  // 4. C-2 & C-3: Transactional deletion, dependency integrity, & exception/guard cleanup
  // =========================================================================
  // 4a. Dependent in tasks -> 400
  const prereqA = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq A' })).data.task.id;
  const depB = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Dependent B',
    prerequisiteTaskIds: [prereqA],
  })).data.task.id;
  assert.equal((await api('DELETE', `/api/tasks/${prereqA}`, owner.idToken)).status, 400);
  assert.equal((await db.collection('tasks').doc(prereqA).get()).exists, true);

  // 4b. Dependent in projectTasks ONLY (while tasks collection is non-empty for the project!) -> 400
  const prereqLegacyDep = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq Legacy Dep' })).data.task.id;
  const legacyOnlyDepId = `task_legacy_dep_only_${ts}`;
  await db.collection('projectTasks').doc(legacyOnlyDepId).set({
    id: legacyOnlyDepId,
    projectId,
    title: 'Legacy-Only Dependent',
    status: 'pending',
    prerequisiteTaskIds: [prereqLegacyDep],
    createdBy: owner.uid,
  });
  // Add an active exception + guard on prereqLegacyDep to prove failed delete does NOT dismiss exceptions
  const failDelExId = `ex_fail_del_${ts}`;
  const failDelGuardId = getGuardId(prereqLegacyDep, 'blocked');
  await db.collection('taskExceptions').doc(failDelExId).set({
    id: failDelExId,
    projectId,
    taskId: prereqLegacyDep,
    type: 'blocked',
    status: 'open',
    history: [],
  });
  await db.collection('taskExceptionActiveGuards').doc(failDelGuardId).set({
    id: failDelGuardId,
    taskId: prereqLegacyDep,
    type: 'blocked',
    activeExceptionId: failDelExId,
  });

  assert.equal((await api('DELETE', `/api/tasks/${prereqLegacyDep}`, owner.idToken)).status, 400);
  assert.equal((await db.collection('tasks').doc(prereqLegacyDep).get()).exists, true);
  assert.equal((await db.collection('taskExceptions').doc(failDelExId).get()).data()?.status, 'open', 'Failed delete must not dismiss exception');
  assert.equal((await db.collection('taskExceptionActiveGuards').doc(failDelGuardId).get()).exists, true, 'Failed delete must not remove guard');

  // 4b-2. Cross-project dependent referencing target task MUST also reject deletion without exception cleanup
  const crossProjTargetId = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Cross-Proj Referenced Target' })).data.task.id;
  const crossProjDepId = `task_cross_dep_${ts}`;
  await db.collection('tasks').doc(crossProjDepId).set({
    id: crossProjDepId,
    projectId: otherProjectId,
    title: 'Cross-Project Dependent Task',
    status: 'pending',
    prerequisiteTaskIds: [crossProjTargetId],
    createdBy: owner.uid,
  });
  const crossExId = `ex_cross_${ts}`;
  const crossGuardId = getGuardId(crossProjTargetId, 'blocked');
  await db.collection('taskExceptions').doc(crossExId).set({
    id: crossExId,
    projectId,
    taskId: crossProjTargetId,
    type: 'blocked',
    status: 'open',
    history: [],
  });
  await db.collection('taskExceptionActiveGuards').doc(crossGuardId).set({
    id: crossGuardId,
    taskId: crossProjTargetId,
    type: 'blocked',
    activeExceptionId: crossExId,
  });

  const crossDelRes = await api('DELETE', `/api/tasks/${crossProjTargetId}`, owner.idToken);
  assert.equal(crossDelRes.status, 400, 'Cross-project dependent reference must reject deletion');
  assert.equal(crossDelRes.data.dependentTasks?.[0]?.id, crossProjDepId);
  assert.equal(crossDelRes.data.dependentTasks?.[0]?.projectId, otherProjectId);
  assert.equal((await db.collection('tasks').doc(crossProjTargetId).get()).exists, true);
  assert.equal((await db.collection('taskExceptions').doc(crossExId).get()).data()?.status, 'open');
  assert.equal((await db.collection('taskExceptionActiveGuards').doc(crossGuardId).get()).exists, true);

  // 4c. Concurrent PATCH (adding prereq) + DELETE race -> never leaves broken prerequisite reference
  const raceTargetId = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Race Target' })).data.task.id;
  const raceWatcherId = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Race Watcher' })).data.task.id;
  const [racePatchRes, raceDeleteRes] = await Promise.all([
    api('PATCH', `/api/tasks/${raceWatcherId}`, owner.idToken, { prerequisiteTaskIds: [raceTargetId] }),
    api('DELETE', `/api/tasks/${raceTargetId}`, owner.idToken),
  ]);
  const targetExistsAfter = (await db.collection('tasks').doc(raceTargetId).get()).exists;
  const watcherPrereqsAfter = (await db.collection('tasks').doc(raceWatcherId).get()).data()?.prerequisiteTaskIds || [];
  if (!targetExistsAfter) {
    assert.equal(raceDeleteRes.status, 200);
    assert.equal(watcherPrereqsAfter.includes(raceTargetId), false, 'Deleted task must NEVER be referenced as a prerequisite');
  } else {
    assert.equal(racePatchRes.status, 200);
    assert.equal(raceDeleteRes.status, 400);
    assert.equal(watcherPrereqsAfter.includes(raceTargetId), true);
  }

  // 4d. C-3 Cleanup on successful deletion: active exception dismissed, guard deleted, continuityResolutions preserved,
  //     already-dismissed exception untouched, other task's exception & guard untouched
  const delTaskId = (await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, { title: 'Task With Exceptions' })).data.task.id;
  const unrelatedTaskId = (await api('POST', `/api/projects/${projectId}/tasks`, editor.idToken, { title: 'Unrelated Task' })).data.task.id;

  const activeExId = `ex_active_${ts}`;
  const activeGuardId = getGuardId(delTaskId, 'overdue');
  const alreadyDismissedExId = `ex_already_dismissed_${ts}`;
  const unrelatedExId = `ex_unrelated_${ts}`;
  const unrelatedGuardId = getGuardId(unrelatedTaskId, 'overdue');

  await db.collection('taskExceptions').doc(activeExId).set({
    id: activeExId,
    projectId,
    taskId: delTaskId,
    type: 'overdue',
    status: 'open',
    history: [{ id: 'h1', action: 'created' }],
  });
  await db.collection('taskExceptionActiveGuards').doc(activeGuardId).set({
    id: activeGuardId,
    taskId: delTaskId,
    type: 'overdue',
    activeExceptionId: activeExId,
  });
  await db.collection('taskExceptions').doc(alreadyDismissedExId).set({
    id: alreadyDismissedExId,
    projectId,
    taskId: delTaskId,
    type: 'at_risk',
    status: 'dismissed',
    dismissalReason: 'Old manual reason',
    history: [{ id: 'h_old', action: 'dismissed' }],
  });
  await db.collection('continuityResolutions').doc(`${projectId}_task_${delTaskId}`).set({
    id: `${projectId}_task_${delTaskId}`,
    projectId,
    taskId: delTaskId,
    outcome: 'deferred',
  });
  await db.collection('taskExceptions').doc(unrelatedExId).set({
    id: unrelatedExId,
    projectId,
    taskId: unrelatedTaskId,
    type: 'overdue',
    status: 'open',
    history: [],
  });
  await db.collection('taskExceptionActiveGuards').doc(unrelatedGuardId).set({
    id: unrelatedGuardId,
    taskId: unrelatedTaskId,
    type: 'overdue',
    activeExceptionId: unrelatedExId,
  });

  // Outsider still blocked (403)
  assert.equal((await api('DELETE', `/api/tasks/${delTaskId}`, outsider.idToken)).status, 403);

  // Creator deletes task -> 200
  const delOk = await api('DELETE', `/api/tasks/${delTaskId}`, editor.idToken);
  assert.equal(delOk.status, 200);
  assert.equal((await db.collection('tasks').doc(delTaskId).get()).exists, false);
  assert.equal((await db.collection('projectTasks').doc(delTaskId).get()).exists, false);

  const dismissedEx = (await db.collection('taskExceptions').doc(activeExId).get()).data();
  assert.equal(dismissedEx?.status, 'dismissed');
  assert.equal(dismissedEx?.dismissalReason, 'Parent task deleted');
  assert.equal((await db.collection('taskExceptionActiveGuards').doc(activeGuardId).get()).exists, false);

  const untouchedOldEx = (await db.collection('taskExceptions').doc(alreadyDismissedExId).get()).data();
  assert.equal(untouchedOldEx?.dismissalReason, 'Old manual reason');

  assert.equal((await db.collection('continuityResolutions').doc(`${projectId}_task_${delTaskId}`).get()).exists, true, 'continuityResolutions must be preserved');

  assert.equal((await db.collection('taskExceptions').doc(unrelatedExId).get()).data()?.status, 'open');
  assert.equal((await db.collection('taskExceptionActiveGuards').doc(unrelatedGuardId).get()).exists, true);

  // Clean up depB before finishing
  assert.equal((await api('DELETE', `/api/tasks/${depB}`, owner.idToken)).status, 200);
  console.log('✅ Test 4 passed: C-2 transactional deletion & C-3 exception/guard cleanup verified.');

  console.log('\n================================================================================');
  console.log('ALL FEATURE 2 FIX GROUP 2 STAGE 2 TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Stage 2 test failed:', err);
    process.exit(1);
  });
