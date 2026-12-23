/**
 * Priority 2, Step 2.1: Authoritative Task Update API (PATCH /api/tasks/:taskId) Hardening Suite
 *
 * Exercises the live Express server + Auth Emulator + Firestore Emulator to verify:
 * 1. Normal task completion persists server-derived completedAt and completedBy.
 * 2. Reopening a completed task clears completedAt and completedBy and records status_reopened.
 * 3. Client-supplied completedAt, completedBy, and activityHistory are ignored.
 * 4. Two concurrent PATCH requests appending activityHistory both survive (no lost updates).
 * 5. Unrelated update on an already-completed task preserves existing activityHistory and completion metadata.
 * 6. Completing a prerequisite triggers PREREQUISITE_COMPLETED notification for downstream assignee.
 * 7. Retrying completion does not duplicate PREREQUISITE_COMPLETED notifications.
 * 8. Unauthorized callers (401 unauthenticated, 403 outsider) cannot modify tasks.
 * 9. tasks and projectTasks collections remain consistent across create, complete, reopen, and concurrent updates.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;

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
  return { uid: data.localId as string, idToken: data.idToken as string, email };
}

async function api(method: string, urlPath: string, token?: string, body?: any) {
  const res = await fetch(`http://localhost:3000${urlPath}`, {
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
  console.log('Running Step 2.1 — Authoritative Task Update API Hardening Suite (Emulator)');
  console.log('================================================================================\n');

  const owner = await getEmulatorToken('step21.owner@echonote.local', 'TestPass!2026', 'Step21 Owner');
  const member = await getEmulatorToken('step21.member@echonote.local', 'TestPass!2026', 'Step21 Member');
  const outsider = await getEmulatorToken('step21.outsider@echonote.local', 'TestPass!2026', 'Step21 Outsider');

  const projectId = `proj_step21_${Date.now()}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Step 2.1 Hardening Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'Step21 Owner' },
      { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', displayName: 'Step21 Member' },
    ],
    memberIds: [owner.uid, member.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${member.uid}_${projectId}`).set({
    userId: member.uid,
    projectId,
    email: member.email,
    role: 'editor',
    displayName: 'Step21 Member',
  });

  // Create prerequisite task (assigned to owner) and downstream task (assigned to member)
  const prereqRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Prerequisite Task',
    assigneeEmail: owner.email,
    priority: 'medium',
  });
  assert.equal(prereqRes.status, 201);
  const prereqId = prereqRes.data.task.id as string;

  const downstreamRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Downstream Task',
    assigneeEmail: member.email,
    priority: 'medium',
    prerequisiteTaskIds: [prereqId],
  });
  assert.equal(downstreamRes.status, 201);
  const downstreamId = downstreamRes.data.task.id as string;

  // 1 & 3. Complete task with spoofed client metadata & activityHistory -> server overrides & ignores spoofed fields
  const spoofedTime = '1999-01-01T00:00:00.000Z';
  const completeRes = await api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, {
    status: 'completed',
    completedAt: spoofedTime,
    completedBy: 'spoofed_uid',
    activityHistory: [{ id: 'fake', action: 'fake', performedBy: 'attacker', timestamp: spoofedTime }],
  });
  assert.equal(completeRes.status, 200);
  const completedTask = completeRes.data.task;
  assert.equal(completedTask.status, 'completed');
  assert.ok(completedTask.completedAt && completedTask.completedAt !== spoofedTime, 'completedAt must be server-derived');
  assert.equal(completedTask.completedBy, owner.uid, 'completedBy must be authenticated caller UID');
  assert.equal(
    completedTask.activityHistory.some((a: any) => a.id === 'fake'),
    false,
    'Client-supplied activityHistory must be ignored'
  );
  assert.ok(
    completedTask.activityHistory.some((a: any) => a.action === 'status_completed'),
    'status_completed activity must be recorded'
  );
  console.log('✅ Test 1 & 3 passed: Completion persists server-derived completedAt/completedBy and ignores client spoofing.');

  // 6 & 7. Prerequisite completion triggers notification once; retry does not duplicate
  assert.equal(completeRes.data.completionNotifications?.notificationsCreated, 1, '1 PREREQUISITE_COMPLETED notification created');
  const retryCompleteRes = await api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, {
    status: 'completed',
  });
  assert.equal(retryCompleteRes.status, 200);
  assert.equal(retryCompleteRes.data.completionNotifications?.notificationsCreated, 0, 'Retry must not duplicate notifications');
  assert.equal(retryCompleteRes.data.task.completedAt, completedTask.completedAt, 'Retry preserves original completedAt');
  assert.equal(retryCompleteRes.data.task.completedBy, completedTask.completedBy, 'Retry preserves original completedBy');
  console.log('✅ Test 6 & 7 passed: Prerequisite notification triggered once and retry is idempotent.');

  // 5. Ordinary non-status update on completed task is rejected (409 TERMINAL_TASK_IMMUTABLE) and preserves metadata
  const countBeforeUnrelated = retryCompleteRes.data.task.activityHistory.length;
  const unrelatedRes = await api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, {
    priority: 'urgent',
  });
  assert.equal(unrelatedRes.status, 409);
  assert.equal(unrelatedRes.data.code, 'TERMINAL_TASK_IMMUTABLE');
  const afterBlockedCheck = await api('GET', `/api/tasks/${prereqId}`, owner.idToken);
  assert.equal(afterBlockedCheck.status, 200);
  assert.equal(afterBlockedCheck.data.task.priority, 'medium');
  assert.equal(afterBlockedCheck.data.task.completedAt, completedTask.completedAt, 'Blocked update preserves completedAt');
  assert.equal(afterBlockedCheck.data.task.completedBy, completedTask.completedBy, 'Blocked update preserves completedBy');
  assert.equal(afterBlockedCheck.data.task.activityHistory.length, countBeforeUnrelated, 'Blocked update preserves existing activityHistory');
  console.log('✅ Test 5 passed: Ordinary update on completed task rejected (409) and preserves metadata.');

  // 2. Reopening clears completedAt & completedBy and records status_reopened
  const reopenRes = await api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, {
    status: 'in_progress',
  });
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.data.task.status, 'in_progress');
  assert.equal(reopenRes.data.task.completedAt, undefined, 'Reopening must clear completedAt');
  assert.equal(reopenRes.data.task.completedBy, undefined, 'Reopening must clear completedBy');
  assert.ok(
    reopenRes.data.task.activityHistory.some((a: any) => a.action === 'status_reopened'),
    'Reopening must record status_reopened activity'
  );
  console.log('✅ Test 2 passed: Reopening clears completion metadata and records status_reopened.');

  // 4. Two concurrent PATCH requests appending activityHistory both survive
  const beforeConcurrentCount = reopenRes.data.task.activityHistory.length;
  const [c1, c2] = await Promise.all([
    api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, { startDate: '2026-12-01' }),
    api('PATCH', `/api/tasks/${prereqId}`, member.idToken, { dueDate: '2026-12-15' }),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);

  const afterConcurrent = await api('GET', `/api/tasks/${prereqId}`, owner.idToken);
  assert.equal(afterConcurrent.status, 200);
  const finalHistory = afterConcurrent.data.task.activityHistory;
  assert.equal(
    finalHistory.length,
    beforeConcurrentCount + 2,
    `Both concurrent activity appends must survive (expected ${beforeConcurrentCount + 2}, got ${finalHistory.length})`
  );
  assert.ok(finalHistory.some((a: any) => a.action === 'start_date_set'), 'Concurrent start_date_set survived');
  assert.ok(finalHistory.some((a: any) => a.action === 'due_date_set'), 'Concurrent due_date_set survived');
  console.log('✅ Test 4 passed: Two concurrent activity appends both survived.');

  // 8. Unauthorized callers cannot modify tasks
  const unauthRes = await api('PATCH', `/api/tasks/${prereqId}`, undefined, { priority: 'low' });
  assert.equal(unauthRes.status, 401);
  const outsiderRes = await api('PATCH', `/api/tasks/${prereqId}`, outsider.idToken, { priority: 'low' });
  assert.equal(outsiderRes.status, 403);
  console.log('✅ Test 8 passed: Unauthorized callers rejected with 401/403.');

  // 9. Canonical tasks collection holds authoritative reopened state
  const tasksSnap = await db.collection('tasks').doc(prereqId).get();
  assert.equal(tasksSnap.exists, true);
  const tData = tasksSnap.data()!;
  assert.equal(tData.status, 'in_progress');
  assert.equal(tData.completedAt, undefined);
  assert.equal(tData.completedBy, undefined);
  assert.ok(Array.isArray(tData.activityHistory) && tData.activityHistory.length >= 2);
  console.log('✅ Test 9 passed: Canonical tasks document holds authoritative reopened state.');

  // Cleanup downstream reference
  await api('DELETE', `/api/tasks/${downstreamId}`, owner.idToken);
  await api('DELETE', `/api/tasks/${prereqId}`, owner.idToken);

  console.log('\n🎉 ALL STEP 2.1 TASK UPDATE HARDENING EMULATOR TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 2.1 TEST FAILED:', err);
  process.exit(1);
});
