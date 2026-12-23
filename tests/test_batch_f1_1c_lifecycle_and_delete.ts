/**
 * Batch F1.1C — Task Lifecycle & DELETE Integrity (Live server.ts + Auth/Firestore Emulators)
 *
 * Covers all 24 required regression cases across:
 * - DELETE authorization, transactionality, mirror consistency, and reference integrity (1-10)
 * - Explicit lifecycle transitions: cancel, supersede, reopen, and PATCH spoofing guards (11-18)
 * - Downstream dependency blocking, history retention, replacement validation, and concurrency (19-24)
 */
import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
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
  const owner = await getEmulatorToken(`f11c.owner.${ts}@echonote.local`, 'TestPass!2026', 'F11C Owner');
  const member = await getEmulatorToken(`f11c.member.${ts}@echonote.local`, 'TestPass!2026', 'F11C Member');
  const commenter = await getEmulatorToken(`f11c.commenter.${ts}@echonote.local`, 'TestPass!2026', 'F11C Commenter');
  const removedCreator = await getEmulatorToken(`f11c.removed.${ts}@echonote.local`, 'TestPass!2026', 'F11C Removed');
  const outsider = await getEmulatorToken(`f11c.outsider.${ts}@echonote.local`, 'TestPass!2026', 'F11C Outsider');

  for (const u of [owner, member, commenter, removedCreator, outsider]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_f11c_${ts}`;
  const otherOrgId = `org_f11c_other_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId, name: 'F11C Org', ownerId: owner.uid, ownerEmail: owner.email, createdAt: new Date().toISOString(),
  });
  await db.collection('organizations').doc(otherOrgId).set({
    id: otherOrgId, name: 'F11C Other Org', ownerId: outsider.uid, ownerEmail: outsider.email, createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId, userId: owner.uid, email: owner.email, role: 'owner', status: 'active',
  });
  await db.collection('orgMembers').doc(`${member.uid}_${orgId}`).set({
    orgId, userId: member.uid, email: member.email, role: 'member', status: 'active',
  });
  await db.collection('orgMembers').doc(`${commenter.uid}_${orgId}`).set({
    orgId, userId: commenter.uid, email: commenter.email, role: 'member', status: 'active',
  });
  await db.collection('orgMembers').doc(`${outsider.uid}_${otherOrgId}`).set({
    orgId: otherOrgId, userId: outsider.uid, email: outsider.email, role: 'owner', status: 'active',
  });

  const projectId = `proj_f11c_${ts}`;
  const otherProjectId = `proj_f11c_other_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'F11C Project',
    organizationId: orgId,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    userId: owner.uid,
    createdAt: new Date().toISOString(),
  });
  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId,
    name: 'F11C Other Project',
    organizationId: otherOrgId,
    ownerId: outsider.uid,
    ownerEmail: outsider.email,
    userId: outsider.uid,
    createdAt: new Date().toISOString(),
  });

  await db.collection('projectMembers').doc(`${owner.uid}_${projectId}`).set({
    projectId, userId: owner.uid, email: owner.email, role: 'admin', status: 'active',
  });
  await db.collection('projectMembers').doc(`${member.uid}_${projectId}`).set({
    projectId, userId: member.uid, email: member.email, role: 'editor', status: 'active',
  });
  await db.collection('projectMembers').doc(`${commenter.uid}_${projectId}`).set({
    projectId, userId: commenter.uid, email: commenter.email, role: 'commenter', status: 'active',
  });
  await db.collection('projectMembers').doc(`${outsider.uid}_${otherProjectId}`).set({
    projectId: otherProjectId, userId: outsider.uid, email: outsider.email, role: 'admin', status: 'active',
  });

  // =========================================================================
  // DELETE TESTS (1-10)
  // =========================================================================

  // 1. Unauthenticated deletion returns 401
  const t1 = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'F11C Delete Target 1' })).data.task.id;
  assert.equal((await api('DELETE', `/api/tasks/${t1}`, undefined)).status, 401);

  // 2. Unauthorized caller (outsider & removed creator) cannot delete
  assert.equal((await api('DELETE', `/api/tasks/${t1}`, outsider.idToken)).status, 403);
  const removedCreatorTask = `task_removed_creator_${ts}`;
  await db.collection('tasks').doc(removedCreatorTask).set({
    id: removedCreatorTask,
    projectId,
    title: 'Removed Creator Task',
    status: 'pending',
    createdBy: removedCreator.uid,
  });
  assert.equal((await api('DELETE', `/api/tasks/${removedCreatorTask}`, removedCreator.idToken)).status, 403);
  // Also commenter without EDIT_CONTENT cannot delete
  assert.equal((await api('DELETE', `/api/tasks/${t1}`, commenter.idToken)).status, 403);

  // 3. Cross-project deletion is rejected without exposing existence
  const otherTask = (await api('POST', `/api/projects/${otherProjectId}/tasks`, outsider.idToken, { title: 'Other Project Task' })).data.task.id;
  assert.equal((await api('DELETE', `/api/tasks/${otherTask}`, owner.idToken)).status, 403);
  assert.equal((await api('DELETE', `/api/tasks/${otherTask}?projectId=${projectId}`, owner.idToken)).status, 404);

  // 4. Missing project is handled consistently (404)
  const orphanProjTask = `task_missing_proj_${ts}`;
  await db.collection('tasks').doc(orphanProjTask).set({
    id: orphanProjTask,
    projectId: `nonexistent_proj_${ts}`,
    title: 'Missing Project Task',
    status: 'pending',
    createdBy: owner.uid,
  });
  assert.equal((await api('DELETE', `/api/tasks/${orphanProjTask}`, owner.idToken)).status, 404);

  // 5. Missing task returns 404
  assert.equal((await api('DELETE', `/api/tasks/nonexistent_task_${ts}`, owner.idToken)).status, 404);

  // 6. Canonical creation writes tasks only; deletion removes canonical tasks
  const tDual = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Dual Mirror Delete' })).data.task.id;
  assert.equal((await db.collection('tasks').doc(tDual).get()).exists, true);
  assert.equal((await db.collection('projectTasks').doc(tDual).get()).exists, false);
  assert.equal((await api('DELETE', `/api/tasks/${tDual}`, owner.idToken)).status, 200);
  assert.equal((await db.collection('tasks').doc(tDual).get()).exists, false);
  assert.equal((await db.collection('projectTasks').doc(tDual).get()).exists, false);

  // 7. Divergent legacy mirror does not block canonical deletion (200) and deletes both mirrors
  const tInconsistent = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Inconsistent Mirror Task' })).data.task.id;
  await db.collection('projectTasks').doc(tInconsistent).set({ status: 'completed' }, { merge: true });
  const incDel = await api('DELETE', `/api/tasks/${tInconsistent}`, owner.idToken);
  assert.equal(incDel.status, 200);
  assert.equal((await db.collection('tasks').doc(tInconsistent).get()).exists, false);
  assert.equal((await db.collection('projectTasks').doc(tInconsistent).get()).exists, false);

  // 8. Active dependent tasks trigger documented policy (400 TASK_HAS_DEPENDENTS)
  const tDepChild = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Dependent Child',
    prerequisiteTaskIds: [t1],
  })).data.task.id;
  const depBlockDel = await api('DELETE', `/api/tasks/${t1}`, owner.idToken);
  assert.equal(depBlockDel.status, 400);
  assert.equal(depBlockDel.data.code, 'TASK_HAS_DEPENDENTS');
  assert.equal((await db.collection('tasks').doc(t1).get()).exists, true);

  // 9. Historical activity and notifications are preserved while active exceptions/guards/pending dispatch are cleaned up
  const tHist = (await api('POST', `/api/projects/${projectId}/tasks`, member.idToken, { title: 'History Retention Task' })).data.task.id;
  const exOpenId = `ex_open_${ts}`;
  const guardId = `${tHist}_overdue`;
  const contResId = `${projectId}_task_${tHist}`;
  const inAppNotifId = `notif_inapp_${ts}`;
  const pendingTaskNotifId = `tn_pending_${ts}`;
  const sentTaskNotifId = `tn_sent_${ts}`;
  await db.collection('taskExceptions').doc(exOpenId).set({
    id: exOpenId, projectId, taskId: tHist, type: 'overdue', status: 'open', history: [],
  });
  await db.collection('taskExceptionActiveGuards').doc(guardId).set({
    id: guardId, taskId: tHist, type: 'overdue', activeExceptionId: exOpenId,
  });
  await db.collection('continuityResolutions').doc(contResId).set({
    id: contResId, projectId, taskId: tHist, outcome: 'deferred',
  });
  await db.collection('notifications').doc(inAppNotifId).set({
    id: inAppNotifId, projectId, taskId: tHist, type: 'TASK_ASSIGNED', isRead: false,
  });
  await db.collection('taskNotifications').doc(pendingTaskNotifId).set({
    id: pendingTaskNotifId, projectId, taskId: tHist, status: 'pending',
  });
  await db.collection('taskNotifications').doc(sentTaskNotifId).set({
    id: sentTaskNotifId, projectId, taskId: tHist, status: 'sent',
  });

  assert.equal((await api('DELETE', `/api/tasks/${tHist}`, member.idToken)).status, 200);
  assert.equal((await db.collection('taskExceptions').doc(exOpenId).get()).data()?.status, 'dismissed');
  assert.equal((await db.collection('taskExceptionActiveGuards').doc(guardId).get()).exists, false);
  assert.equal((await db.collection('continuityResolutions').doc(contResId).get()).exists, true);
  assert.equal((await db.collection('notifications').doc(inAppNotifId).get()).exists, true);
  assert.equal((await db.collection('taskNotifications').doc(pendingTaskNotifId).get()).data()?.status, 'cancelled');
  assert.equal((await db.collection('taskNotifications').doc(sentTaskNotifId).get()).data()?.status, 'sent');
  const delActSnap = await db.collection('taskAuditLogs').where('taskId', '==', tHist).where('type', '==', 'task_deleted').get();
  assert.equal(delActSnap.empty, false);

  // 10. Concurrent task modification (PATCH adding prereq) cannot bypass deletion validation
  const raceTarget = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Race Delete Target' })).data.task.id;
  const raceWatcher = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Race Delete Watcher' })).data.task.id;
  const [racePatch, raceDel] = await Promise.all([
    api('PATCH', `/api/tasks/${raceWatcher}`, owner.idToken, { prerequisiteTaskIds: [raceTarget] }),
    api('DELETE', `/api/tasks/${raceTarget}`, owner.idToken),
  ]);
  const targetExists = (await db.collection('tasks').doc(raceTarget).get()).exists;
  const watcherPrereqs = (await db.collection('tasks').doc(raceWatcher).get()).data()?.prerequisiteTaskIds || [];
  if (!targetExists) {
    assert.equal(raceDel.status, 200);
    assert.equal(watcherPrereqs.includes(raceTarget), false);
  } else {
    assert.equal(racePatch.status, 200);
    assert.equal(raceDel.status, 400);
    assert.equal(watcherPrereqs.includes(raceTarget), true);
  }

  // =========================================================================
  // LIFECYCLE TESTS (11-18)
  // =========================================================================

  // 11. Valid cancellation succeeds
  const tCancel = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Cancelable Task' })).data.task.id;
  const cancelRes = await api('POST', `/api/tasks/${tCancel}/cancel`, member.idToken, { reason: 'Scope dropped' });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.task.status, 'cancelled');
  assert.equal(cancelRes.data.task.resolution?.outcome, 'cancelled');
  assert.equal(cancelRes.data.task.resolution?.reason, 'Scope dropped');
  assert.equal(cancelRes.data.task.cancelledBy, member.uid);
  assert.equal(Boolean(cancelRes.data.task.cancelledAt), true);
  assert.equal(cancelRes.data.task.completedAt, undefined);
  assert.equal(cancelRes.data.task.completedBy, undefined);
  const cancelMirrorSnap = await db.collection('projectTasks').doc(tCancel).get();
  assert.equal(cancelMirrorSnap.exists, false);

  // 12. Invalid cancellation transition is rejected (already cancelled & already completed)
  assert.equal((await api('POST', `/api/tasks/${tCancel}/cancel`, owner.idToken, { reason: 'Again' })).status, 409);
  const tCompleted = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Completed Task' })).data.task.id;
  assert.equal((await api('PATCH', `/api/tasks/${tCompleted}`, owner.idToken, { status: 'completed' })).status, 200);
  assert.equal((await api('POST', `/api/tasks/${tCompleted}/cancel`, owner.idToken, { reason: 'Cancel completed' })).status, 409);

  // 13 & 14. Valid superseding succeeds and records source/replacement task
  const tOld = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Old Task' })).data.task.id;
  const tRep = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Replacement Task' })).data.task.id;
  const supRes = await api('POST', `/api/tasks/${tOld}/supersede`, owner.idToken, {
    replacementTaskId: tRep,
    reason: 'Replaced by revised deliverable',
  });
  assert.equal(supRes.status, 200);
  assert.equal(supRes.data.task.status, 'superseded');
  assert.equal(supRes.data.task.resolution?.outcome, 'superseded');
  assert.equal(supRes.data.task.supersededByTaskId, tRep);
  assert.equal(supRes.data.task.completedAt, undefined);
  assert.equal(supRes.data.replacementTask.supersedesTaskIds.includes(tOld), true);
  const supMirrorSnap = await db.collection('projectTasks').doc(tOld).get();
  assert.equal(supMirrorSnap.exists, false);

  // 15 & 16. Reopening follows documented transition policy & completion metadata remains correct
  // Cannot reopen pending, cancelled, or superseded
  const tPending = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Pending Task' })).data.task.id;
  assert.equal((await api('POST', `/api/tasks/${tPending}/reopen`, owner.idToken, { targetStatus: 'in_progress' })).status, 409);
  assert.equal((await api('POST', `/api/tasks/${tCancel}/reopen`, owner.idToken, { targetStatus: 'pending' })).status, 409);
  assert.equal((await api('POST', `/api/tasks/${tOld}/reopen`, owner.idToken, { targetStatus: 'pending' })).status, 409);

  // Can reopen fulfilled completed task and clears completedAt/completedBy
  const reopenRes = await api('POST', `/api/tasks/${tCompleted}/reopen`, member.idToken, {
    targetStatus: 'in_progress',
    reason: 'Needs follow-up verification',
  });
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.data.task.status, 'in_progress');
  assert.equal(reopenRes.data.task.completedAt, undefined);
  assert.equal(reopenRes.data.task.completedBy, undefined);
  assert.equal(reopenRes.data.task.reopenedBy, member.uid);
  const reopenedMirrorSnap = await db.collection('projectTasks').doc(tCompleted).get();
  assert.equal(reopenedMirrorSnap.exists, false);

  // 17. Ordinary PATCH cannot spoof lifecycle metadata
  const spoof1 = await api('PATCH', `/api/tasks/${tPending}`, owner.idToken, {
    resolution: { outcome: 'cancelled' },
  });
  assert.equal(spoof1.status, 400);
  assert.equal(spoof1.data.code, 'LIFECYCLE_METADATA_FORBIDDEN');
  const spoof2 = await api('PATCH', `/api/tasks/${tPending}`, owner.idToken, {
    cancelledAt: new Date().toISOString(),
  });
  assert.equal(spoof2.status, 400);
  assert.equal(spoof2.data.code, 'LIFECYCLE_METADATA_FORBIDDEN');
  const spoofIgnored = await api('PATCH', `/api/tasks/${tPending}`, owner.idToken, {
    completedAt: '1999-01-01T00:00:00.000Z',
    completedBy: 'attacker_uid',
  });
  assert.equal(spoofIgnored.status, 200);
  assert.equal(spoofIgnored.data.task.completedAt, undefined);
  assert.equal(spoofIgnored.data.task.completedBy, undefined);
  const spoof3 = await api('PATCH', `/api/tasks/${tPending}`, owner.idToken, {
    status: 'cancelled',
  });
  assert.equal(spoof3.status, 400);

  // 18. Terminal tasks cannot be modified through unrelated routes
  assert.equal((await api('PATCH', `/api/tasks/${tCancel}`, owner.idToken, { title: 'Mutated' })).status, 409);
  assert.equal((await api('PATCH', `/api/tasks/${tOld}`, owner.idToken, { status: 'completed' })).status, 409);
  assert.equal((await api('POST', `/api/tasks/${tOld}/supersede`, owner.idToken, { replacementTaskId: tRep })).status, 409);
  const propPreview = await api('POST', `/api/projects/${projectId}/tasks/${tCancel}/propagate/preview`, owner.idToken, {
    newDueDate: '2030-01-10',
  });
  assert.equal(propPreview.status, 200);
  assert.equal(propPreview.data.preview?.hasConflicts, true);
  assert.equal(propPreview.data.preview?.affectedTasks?.length || 0, 0);

  // =========================================================================
  // DEPENDENCY TESTS (19-24)
  // =========================================================================

  // 19. Cancelled prerequisite blocks downstream completion
  const prereqCan = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq To Cancel' })).data.task.id;
  const downCan = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Downstream Of Cancelled',
    prerequisiteTaskIds: [prereqCan],
  })).data.task.id;
  assert.equal((await api('POST', `/api/tasks/${prereqCan}/cancel`, owner.idToken, { reason: 'Dropped' })).status, 200);
  const compBlockedCan = await api('PATCH', `/api/tasks/${downCan}`, owner.idToken, { status: 'completed' });
  assert.equal(compBlockedCan.status, 409);
  assert.equal(compBlockedCan.data.code, 'PREREQUISITE_INCOMPLETE');

  // 20. Superseded prerequisite blocks downstream completion
  const prereqSup = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Prereq To Supersede' })).data.task.id;
  const prereqSupRep = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Replacement Prereq' })).data.task.id;
  const downSup = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Downstream Of Superseded',
    prerequisiteTaskIds: [prereqSup],
  })).data.task.id;
  assert.equal((await api('POST', `/api/tasks/${prereqSup}/supersede`, owner.idToken, { replacementTaskId: prereqSupRep })).status, 200);
  const compBlockedSup = await api('PATCH', `/api/tasks/${downSup}`, owner.idToken, { status: 'completed' });
  assert.equal(compBlockedSup.status, 409);
  assert.equal(compBlockedSup.data.code, 'PREREQUISITE_INCOMPLETE');

  // 21. Downstream dependency history is retained (prerequisiteTaskIds & dependencyState preserved)
  const downCanDoc = (await db.collection('tasks').doc(downCan).get()).data();
  assert.equal(downCanDoc?.prerequisiteTaskIds.includes(prereqCan), true);
  assert.equal(downCanDoc?.dependencyState, 'blocked_by_terminal_prerequisite');
  const downSupDoc = (await db.collection('tasks').doc(downSup).get()).data();
  assert.equal(downSupDoc?.prerequisiteTaskIds.includes(prereqSup), true);
  assert.equal(downSupDoc?.dependencyState, 'blocked_by_terminal_prerequisite');
  assert.equal(
    downSupDoc?.blockedByTerminalPrerequisites?.some(
      (b: any) => b.prerequisiteTaskId === prereqSup && b.suggestedReplacementTaskId === prereqSupRep
    ),
    true
  );

  // 22. Missing or invalid replacement prerequisite is rejected (400)
  assert.equal((await api('POST', `/api/tasks/${tPending}/supersede`, owner.idToken, { replacementTaskId: `missing_${ts}` })).status, 400);
  assert.equal((await api('POST', `/api/tasks/${tPending}/supersede`, owner.idToken, { replacementTaskId: tCancel })).status, 400);
  assert.equal((await api('POST', `/api/tasks/${tPending}/supersede`, owner.idToken, { replacementTaskId: tPending })).status, 400);
  // Also PATCH cannot replace prerequisite with cancelled/superseded/missing task
  assert.equal((await api('PATCH', `/api/tasks/${downSup}`, owner.idToken, { prerequisiteTaskIds: [tCancel] })).status, 400);
  assert.equal((await api('PATCH', `/api/tasks/${downSup}`, owner.idToken, { prerequisiteTaskIds: [tOld] })).status, 400);
  assert.equal((await api('PATCH', `/api/tasks/${downSup}`, owner.idToken, { prerequisiteTaskIds: [`missing_${ts}`] })).status, 400);
  // Replacing with valid completed replacement unblocks and allows completion
  assert.equal((await api('PATCH', `/api/tasks/${prereqSupRep}`, owner.idToken, { status: 'completed' })).status, 200);
  assert.equal((await api('PATCH', `/api/tasks/${downSup}`, owner.idToken, { prerequisiteTaskIds: [prereqSupRep] })).status, 200);
  assert.equal((await api('PATCH', `/api/tasks/${downSup}`, owner.idToken, { status: 'completed' })).status, 200);

  // 23. Concurrent prerequisite cancellation vs downstream completion cannot produce invalid completion
  const concPrereq = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Concurrent Prereq' })).data.task.id;
  const concDown = (await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Concurrent Downstream',
    prerequisiteTaskIds: [concPrereq],
  })).data.task.id;
  const [concCancelRes, concCompleteRes] = await Promise.all([
    api('POST', `/api/tasks/${concPrereq}/cancel`, owner.idToken, { reason: 'Concurrent cancel' }),
    api('PATCH', `/api/tasks/${concDown}`, owner.idToken, { status: 'completed' }),
  ]);
  assert.equal(concCancelRes.status, 200);
  assert.equal(concCompleteRes.status, 409);
  assert.equal((await db.collection('tasks').doc(concDown).get()).data()?.status, 'pending');

  // 24. Cross-project dependency manipulation is rejected
  assert.equal((await api('PATCH', `/api/tasks/${tPending}`, owner.idToken, { prerequisiteTaskIds: [otherTask] })).status, 400);
  assert.equal((await api('POST', `/api/tasks/${tPending}/supersede`, owner.idToken, { replacementTaskId: otherTask })).status, 400);

  console.log('\n================================================================================');
  console.log('ALL 24 BATCH F1.1C LIFECYCLE & DELETE TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Batch F1.1C test failed:', err);
    process.exit(1);
  });
