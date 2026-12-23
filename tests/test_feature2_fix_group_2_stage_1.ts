/**
 * Feature 2 — Fix Group 2, Stage 1: Real Firestore Emulator & Express Route Verification
 *
 * Covers:
 * - C-1: DELETE /api/tasks/:taskId authorization (creator, lead, removed creator 403, MFA-blocked org admin 403, outsider 403)
 * - A-1: Atomic POST /api/projects/:projectId/tasks dual-write across tasks & projectTasks (without prereqs)
 * - A-3: Authoritative organizationId populated on tasks & projectTasks in POST /tasks and POST .../sync-execution
 * - B-1: Legacy projectTasks-only task completion & projectTasks-only downstream discovery
 * - B-2: Full-document backfill preventing sparse skeletons in tasks & projectTasks on PATCH/completion
 * - B-4: PATCH /api/tasks/:taskId title validation (valid, empty, whitespace, number, null, >300, ==300, omitted)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { executeTaskCompletionWithNotifications } from '../lib/prerequisiteCompletionService.ts';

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
  console.log('Running Feature 2 Fix Group 2 — Stage 1 Suite (Real Auth + Firestore Emulators)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`fg2s1.owner.${ts}@echonote.local`, 'TestPass!2026', 'FG2S1 Owner');
  const creator = await getEmulatorToken(`fg2s1.creator.${ts}@echonote.local`, 'TestPass!2026', 'FG2S1 Creator');
  const removedCreator = await getEmulatorToken(`fg2s1.removed.${ts}@echonote.local`, 'TestPass!2026', 'FG2S1 Removed');
  const orgAdmin = await getEmulatorToken(`fg2s1.orgadmin.${ts}@echonote.local`, 'TestPass!2026', 'FG2S1 OrgAdmin');
  const outsider = await getEmulatorToken(`fg2s1.outsider.${ts}@echonote.local`, 'TestPass!2026', 'FG2S1 Outsider');

  // Seed user docs so fail-closed account checks pass
  for (const u of [owner, creator, removedCreator, orgAdmin, outsider]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  // Seed an organization with strict MFA enforcement (for testing MFA-blocked org admin on DELETE)
  const orgId = `org_fg2s1_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'FG2S1 MFA Org',
    ownerId: owner.uid,
    ownerEmail: owner.email,
    securitySettings: {
      mfaRequired: true,
      requireMfaForAdmins: true,
      enforceMfa: true,
    },
    createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    userId: owner.uid,
    orgId,
    email: owner.email,
    role: 'owner',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${orgAdmin.uid}_${orgId}`).set({
    userId: orgAdmin.uid,
    orgId,
    email: orgAdmin.email,
    role: 'org_admin',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${creator.uid}_${orgId}`).set({
    userId: creator.uid,
    orgId,
    email: creator.email,
    role: 'member',
    status: 'active',
  });

  // Org-backed project (note: org requires MFA, and non-MFA orgAdmin should be blocked!)
  // For org-backed project without MFA blocking owner/creator, also create a non-MFA org:
  const orgOpenId = `org_fg2s1_open_${ts}`;
  await db.collection('organizations').doc(orgOpenId).set({
    id: orgOpenId,
    name: 'FG2S1 Open Org',
    ownerId: owner.uid,
    ownerEmail: owner.email,
    createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgOpenId}`).set({
    userId: owner.uid,
    orgId: orgOpenId,
    email: owner.email,
    role: 'owner',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${creator.uid}_${orgOpenId}`).set({
    userId: creator.uid,
    orgId: orgOpenId,
    email: creator.email,
    role: 'member',
    status: 'active',
  });

  const orgProjectId = `proj_fg2s1_org_${ts}`;
  await db.collection('projects').doc(orgProjectId).set({
    id: orgProjectId,
    name: 'FG2S1 Org Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    organizationId: orgOpenId,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: creator.uid, userId: creator.uid, email: creator.email, role: 'editor', status: 'active' },
    ],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${creator.uid}_${orgProjectId}`).set({
    userId: creator.uid,
    projectId: orgProjectId,
    email: creator.email,
    role: 'editor',
    status: 'active',
  });

  // Personal project (no organization)
  const personalProjectId = `proj_fg2s1_personal_${ts}`;
  await db.collection('projects').doc(personalProjectId).set({
    id: personalProjectId,
    name: 'FG2S1 Personal Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: creator.uid, userId: creator.uid, email: creator.email, role: 'editor', status: 'active' },
    ],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${creator.uid}_${personalProjectId}`).set({
    userId: creator.uid,
    projectId: personalProjectId,
    email: creator.email,
    role: 'editor',
    status: 'active',
  });

  // MFA-enforced org project (orgAdmin has org_admin role in org, NO MFA in emulator token -> hasAccess: false)
  const mfaProjectId = `proj_fg2s1_mfa_${ts}`;
  await db.collection('projects').doc(mfaProjectId).set({
    id: mfaProjectId,
    name: 'FG2S1 MFA Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    organizationId: orgId,
    createdAt: new Date().toISOString(),
  });

  // =========================================================================
  // 1. A-1 & A-3: Atomic POST /tasks & organizationId in both collections
  // =========================================================================
  const createOrgRes = await api('POST', `/api/projects/${orgProjectId}/tasks`, creator.idToken, {
    title: 'Org Task Without Prereqs',
    description: 'Testing atomic dual write and orgId',
    organizationId: 'untrusted_spoofed_org',
  });
  assert.equal(createOrgRes.status, 201, `Expected 201, got ${createOrgRes.status}: ${JSON.stringify(createOrgRes.data)}`);
  const orgTaskId = createOrgRes.data.task.id;
  const orgTasksDoc = (await db.collection('tasks').doc(orgTaskId).get()).data();
  const orgProjectTasksDoc = (await db.collection('projectTasks').doc(orgTaskId).get()).data();
  assert.ok(orgTasksDoc, 'tasks doc must exist');
  assert.ok(orgProjectTasksDoc, 'projectTasks doc must exist');
  assert.equal(orgTasksDoc.organizationId, orgOpenId, 'tasks.organizationId must come from authoritative project');
  assert.equal(orgProjectTasksDoc.organizationId, orgOpenId, 'projectTasks.organizationId must match tasks');

  const createPersonalRes = await api('POST', `/api/projects/${personalProjectId}/tasks`, owner.idToken, {
    title: 'Personal Task Without Prereqs',
  });
  assert.equal(createPersonalRes.status, 201);
  const personalTaskId = createPersonalRes.data.task.id;
  const pTasksDoc = (await db.collection('tasks').doc(personalTaskId).get()).data();
  const pProjectTasksDoc = (await db.collection('projectTasks').doc(personalTaskId).get()).data();
  assert.equal(pTasksDoc?.organizationId, null, 'Personal project tasks.organizationId must be null');
  assert.equal(pProjectTasksDoc?.organizationId, null, 'Personal project projectTasks.organizationId must be null');

  // Test sync-execution organizationId
  const recOrgId = `rec_fg2s1_org_${ts}`;
  await db.collection('recordings').doc(recOrgId).set({
    id: recOrgId,
    projectId: orgProjectId,
    userId: owner.uid,
    title: 'Org Sync Meeting',
    summary: {
      decisions: [{ id: `dec_${ts}`, decision: 'Ship Stage 1' }],
      actionItems: [],
    },
    createdAt: new Date().toISOString(),
  });
  const syncOrgRes = await api('POST', `/api/projects/${orgProjectId}/meetings/${recOrgId}/sync-execution`, owner.idToken, {
    syncDecisions: true,
    syncActionItems: false,
  });
  assert.equal(syncOrgRes.status, 201, `sync-execution failed: ${JSON.stringify(syncOrgRes.data)}`);
  const syncedTaskId = syncOrgRes.data.tasks[0].taskId;
  assert.equal((await db.collection('tasks').doc(syncedTaskId).get()).data()?.organizationId, orgOpenId);
  assert.equal((await db.collection('projectTasks').doc(syncedTaskId).get()).data()?.organizationId, orgOpenId);

  const recPersonalId = `rec_fg2s1_personal_${ts}`;
  await db.collection('recordings').doc(recPersonalId).set({
    id: recPersonalId,
    projectId: personalProjectId,
    userId: owner.uid,
    title: 'Personal Sync Meeting',
    summary: {
      decisions: [{ id: `dec_p_${ts}`, decision: 'Ship Personal' }],
      actionItems: [],
    },
    createdAt: new Date().toISOString(),
  });
  const syncPersonalRes = await api('POST', `/api/projects/${personalProjectId}/meetings/${recPersonalId}/sync-execution`, owner.idToken, {
    syncDecisions: true,
    syncActionItems: false,
  });
  assert.equal(syncPersonalRes.status, 201);
  const syncedPersonalId = syncPersonalRes.data.tasks[0].taskId;
  assert.equal((await db.collection('tasks').doc(syncedPersonalId).get()).data()?.organizationId, null);
  assert.equal((await db.collection('projectTasks').doc(syncedPersonalId).get()).data()?.organizationId, null);
  console.log('✅ Test 1 passed: A-1 atomic POST dual-write & A-3 authoritative organizationId verified.');

  // =========================================================================
  // 2. B-4: PATCH /api/tasks/:taskId title validation
  // =========================================================================
  const exact300 = 'x'.repeat(300);
  const over300 = 'x'.repeat(301);

  assert.equal((await api('PATCH', `/api/tasks/${orgTaskId}`, creator.idToken, { title: '  Updated Title  ' })).status, 200);
  assert.equal((await db.collection('tasks').doc(orgTaskId).get()).data()?.title, 'Updated Title');

  assert.equal((await api('PATCH', `/api/tasks/${orgTaskId}`, creator.idToken, { title: exact300 })).status, 200);
  assert.equal((await db.collection('tasks').doc(orgTaskId).get()).data()?.title, exact300);

  for (const invalidTitle of ['', '   ', 123, null, over300]) {
    const badRes = await api('PATCH', `/api/tasks/${orgTaskId}`, creator.idToken, { title: invalidTitle });
    assert.equal(badRes.status, 400, `Expected 400 for title=${JSON.stringify(invalidTitle)}, got ${badRes.status}`);
  }

  // Omitted title preserves existing title
  const omitRes = await api('PATCH', `/api/tasks/${orgTaskId}`, creator.idToken, { description: 'Updated desc only' });
  assert.equal(omitRes.status, 200);
  assert.equal((await db.collection('tasks').doc(orgTaskId).get()).data()?.title, exact300);
  console.log('✅ Test 2 passed: B-4 PATCH title validation verified.');

  // =========================================================================
  // 3. B-1 & B-2: Legacy projectTasks-only, tasks-only, and dual-collection PATCH/completion
  // =========================================================================
  // 3a. Task exists only in tasks -> non-completion PATCH backfills complete projectTasks
  const tasksOnlyId = `task_only_${ts}`;
  await db.collection('tasks').doc(tasksOnlyId).set({
    id: tasksOnlyId,
    projectId: orgProjectId,
    organizationId: orgOpenId,
    title: 'Tasks Only Title',
    description: 'Original desc',
    status: 'pending',
    priority: 'high',
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  });
  const patchTasksOnly = await api('PATCH', `/api/tasks/${tasksOnlyId}`, owner.idToken, { description: 'Edited desc' });
  assert.equal(patchTasksOnly.status, 200);
  const backfilledMirror = (await db.collection('projectTasks').doc(tasksOnlyId).get()).data();
  assert.equal(backfilledMirror?.title, 'Tasks Only Title', 'projectTasks backfill must not be a sparse skeleton');
  assert.equal(backfilledMirror?.projectId, orgProjectId);
  assert.equal(backfilledMirror?.organizationId, orgOpenId);
  assert.equal(backfilledMirror?.description, 'Edited desc');

  // 3b. Task exists only in projectTasks -> non-completion PATCH backfills complete tasks
  const legacyOnlyId = `task_legacy_only_${ts}`;
  await db.collection('projectTasks').doc(legacyOnlyId).set({
    id: legacyOnlyId,
    projectId: orgProjectId,
    organizationId: orgOpenId,
    title: 'Legacy Only Task',
    description: 'Legacy description',
    status: 'pending',
    priority: 'medium',
    dueDate: '2026-06-01',
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  });
  const patchLegacy = await api('PATCH', `/api/tasks/${legacyOnlyId}`, owner.idToken, { status: 'in_progress' });
  assert.equal(patchLegacy.status, 200);
  const backfilledCanonical = (await db.collection('tasks').doc(legacyOnlyId).get()).data();
  assert.equal(backfilledCanonical?.title, 'Legacy Only Task', 'tasks backfill must preserve title');
  assert.equal(backfilledCanonical?.projectId, orgProjectId);
  assert.equal(backfilledCanonical?.organizationId, orgOpenId);
  assert.equal(backfilledCanonical?.dueDate, '2026-06-01');
  assert.equal(backfilledCanonical?.status, 'in_progress');

  // 3c. Task exists only in projectTasks -> completion via executeTaskCompletionWithNotifications + PATCH
  const legacyCompleteId = `task_legacy_complete_${ts}`;
  const legacyDownstreamId = `task_legacy_downstream_${ts}`;
  await db.collection('projectTasks').doc(legacyCompleteId).set({
    id: legacyCompleteId,
    projectId: orgProjectId,
    organizationId: orgOpenId,
    title: 'Legacy Prereq Task',
    status: 'pending',
    priority: 'high',
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectTasks').doc(legacyDownstreamId).set({
    id: legacyDownstreamId,
    projectId: orgProjectId,
    organizationId: orgOpenId,
    title: 'Legacy Downstream Task',
    status: 'pending',
    assigneeId: creator.uid,
    assigneeEmail: creator.email,
    prerequisiteTaskIds: [legacyCompleteId],
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  });

  const completeLegacyRes = await api('PATCH', `/api/tasks/${legacyCompleteId}`, owner.idToken, { status: 'completed' });
  assert.equal(completeLegacyRes.status, 200, `Completing legacy-only task failed: ${JSON.stringify(completeLegacyRes.data)}`);
  const completedCanonical = (await db.collection('tasks').doc(legacyCompleteId).get()).data();
  const completedMirror = (await db.collection('projectTasks').doc(legacyCompleteId).get()).data();
  assert.equal(completedCanonical?.title, 'Legacy Prereq Task');
  assert.equal(completedCanonical?.status, 'completed');
  assert.equal(completedMirror?.status, 'completed');
  assert.ok(completedCanonical?.completedAt);
  assert.equal(completeLegacyRes.data.completionNotifications?.notificationsCreated, 1, 'projectTasks-only downstream task must be notified');

  // Direct service test on tasks-only completion -> backfills projectTasks without sparse skeleton
  const directTasksOnlyId = `task_direct_only_${ts}`;
  await db.collection('tasks').doc(directTasksOnlyId).set({
    id: directTasksOnlyId,
    projectId: orgProjectId,
    organizationId: orgOpenId,
    title: 'Direct Service Tasks-Only',
    status: 'pending',
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  });
  await executeTaskCompletionWithNotifications(db, {
    taskId: directTasksOnlyId,
    projectId: orgProjectId,
    taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
    newActivities: [],
    actorUid: owner.uid,
    actorEmail: owner.email,
    actorName: 'Owner',
    nowIso: new Date().toISOString(),
  });
  const directMirror = (await db.collection('projectTasks').doc(directTasksOnlyId).get()).data();
  assert.equal(directMirror?.title, 'Direct Service Tasks-Only');
  assert.equal(directMirror?.status, 'completed');

  // 3d. Strict B-1 project isolation in executeTaskCompletionWithNotifications
  // Prerequisite in projectTasks with no projectId -> fails closed
  const noProjPrereqId = `task_no_proj_${ts}`;
  await db.collection('projectTasks').doc(noProjPrereqId).set({
    id: noProjPrereqId,
    title: 'Missing ProjectId Prereq',
    status: 'pending',
    createdBy: owner.uid,
  });
  await assert.rejects(
    async () =>
      executeTaskCompletionWithNotifications(db, {
        taskId: noProjPrereqId,
        projectId: orgProjectId,
        taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
        newActivities: [],
        actorUid: owner.uid,
        actorEmail: owner.email,
        actorName: 'Owner',
        nowIso: new Date().toISOString(),
      }),
    (err: any) => err?.statusCode === 400
  );
  assert.equal((await db.collection('projectTasks').doc(noProjPrereqId).get()).data()?.status, 'pending');
  assert.equal((await db.collection('tasks').doc(noProjPrereqId).get()).exists, false);

  // Prerequisite in projectTasks belonging to another project -> fails closed (403)
  const otherProjPrereqId = `task_other_proj_${ts}`;
  await db.collection('projectTasks').doc(otherProjPrereqId).set({
    id: otherProjPrereqId,
    projectId: personalProjectId,
    title: 'Other Project Prereq',
    status: 'pending',
    createdBy: owner.uid,
  });
  await assert.rejects(
    async () =>
      executeTaskCompletionWithNotifications(db, {
        taskId: otherProjPrereqId,
        projectId: orgProjectId,
        taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
        newActivities: [],
        actorUid: owner.uid,
        actorEmail: owner.email,
        actorName: 'Owner',
        nowIso: new Date().toISOString(),
      }),
    (err: any) => err?.statusCode === 403
  );
  assert.equal((await db.collection('projectTasks').doc(otherProjPrereqId).get()).data()?.status, 'pending');

  // Valid legacy-only prereq with: (1) downstream missing projectId, (2) downstream in another project, (3) valid same-project legacy downstream
  const isolatedPrereqId = `task_iso_prereq_${ts}`;
  const downstreamNoProjId = `task_iso_down_noproj_${ts}`;
  const downstreamOtherProjId = `task_iso_down_other_${ts}`;
  const downstreamValidId = `task_iso_down_valid_${ts}`;
  await db.collection('projectTasks').doc(isolatedPrereqId).set({
    id: isolatedPrereqId,
    projectId: orgProjectId,
    title: 'Isolated Legacy Prereq',
    status: 'pending',
    createdBy: owner.uid,
  });
  await db.collection('projectTasks').doc(downstreamNoProjId).set({
    id: downstreamNoProjId,
    title: 'Downstream No Project',
    status: 'pending',
    assigneeId: creator.uid,
    assigneeEmail: creator.email,
    prerequisiteTaskIds: [isolatedPrereqId],
  });
  await db.collection('projectTasks').doc(downstreamOtherProjId).set({
    id: downstreamOtherProjId,
    projectId: personalProjectId,
    title: 'Downstream Other Project',
    status: 'pending',
    assigneeId: creator.uid,
    assigneeEmail: creator.email,
    prerequisiteTaskIds: [isolatedPrereqId],
  });
  await db.collection('projectTasks').doc(downstreamValidId).set({
    id: downstreamValidId,
    projectId: orgProjectId,
    title: 'Downstream Same Project',
    status: 'pending',
    assigneeId: creator.uid,
    assigneeEmail: creator.email,
    prerequisiteTaskIds: [isolatedPrereqId],
  });

  const isoResult = await executeTaskCompletionWithNotifications(db, {
    taskId: isolatedPrereqId,
    projectId: orgProjectId,
    taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
    newActivities: [],
    actorUid: owner.uid,
    actorEmail: owner.email,
    actorName: 'Owner',
    nowIso: new Date().toISOString(),
  });
  assert.equal(isoResult.notificationsCreated, 1, 'Only valid same-project downstream task may be notified');
  assert.equal(isoResult.details.length, 1);
  assert.equal(isoResult.details[0].downstreamTaskId, downstreamValidId);

  console.log('✅ Test 3 passed: B-1 legacy-only completion, strict project isolation, & B-2 full-document backfill verified.');

  // =========================================================================
  // 4. C-1: DELETE /api/tasks/:taskId authorization
  // =========================================================================
  // 4a. Authorized creator can delete own task
  const delCreatorTaskId = `task_del_creator_${ts}`;
  await db.collection('tasks').doc(delCreatorTaskId).set({
    id: delCreatorTaskId,
    projectId: orgProjectId,
    title: 'Creator Task',
    status: 'pending',
    createdBy: creator.uid,
  });
  assert.equal((await api('DELETE', `/api/tasks/${delCreatorTaskId}`, creator.idToken)).status, 200);

  // 4b. Authorized lead (owner) can delete task created by someone else
  const delLeadTaskId = `task_del_lead_${ts}`;
  await db.collection('tasks').doc(delLeadTaskId).set({
    id: delLeadTaskId,
    projectId: orgProjectId,
    title: 'Creator Task For Lead Delete',
    status: 'pending',
    createdBy: creator.uid,
  });
  assert.equal((await api('DELETE', `/api/tasks/${delLeadTaskId}`, owner.idToken)).status, 200);

  // 4c. Unauthorized removed creator (createdBy == uid, but no active project membership) -> 403
  const delRemovedTaskId = `task_del_removed_${ts}`;
  await db.collection('tasks').doc(delRemovedTaskId).set({
    id: delRemovedTaskId,
    projectId: personalProjectId,
    title: 'Removed Creator Task',
    status: 'pending',
    createdBy: removedCreator.uid,
  });
  assert.equal((await api('DELETE', `/api/tasks/${delRemovedTaskId}`, removedCreator.idToken)).status, 403);

  // 4d. MFA-blocked organization admin (hasAccess: false, isOrgAdmin: true) -> 403
  const delMfaTaskId = `task_del_mfa_${ts}`;
  await db.collection('tasks').doc(delMfaTaskId).set({
    id: delMfaTaskId,
    projectId: mfaProjectId,
    title: 'MFA Blocked Task',
    status: 'pending',
    createdBy: owner.uid,
  });
  assert.equal((await api('DELETE', `/api/tasks/${delMfaTaskId}`, orgAdmin.idToken)).status, 403);

  // 4e. Other unauthorized user (outsider) -> 403
  assert.equal((await api('DELETE', `/api/tasks/${delMfaTaskId}`, outsider.idToken)).status, 403);
  console.log('✅ Test 4 passed: C-1 DELETE authorization (creator, lead, removed creator, MFA-blocked org admin, outsider) verified.');

  console.log('\n================================================================================');
  console.log('ALL FEATURE 2 FIX GROUP 2 STAGE 1 TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Stage 1 test failed:', err);
    process.exit(1);
  });
