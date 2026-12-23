/**
 * Workstream A Regression Suite — Task Lifecycle, Continuity, Mixed Mirrors, Filters & Stats
 * Runs against Firebase Auth + Firestore Emulators and live Express server.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.VITE_USE_FIREBASE_EMULATOR = 'true';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const PROJECT_ID = process.env.GCLOUD_PROJECT || 'echonote-2509';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

async function createTestUser(uid: string, email: string) {
  try { await admin.auth().deleteUser(uid); } catch {}
  await admin.auth().createUser({ uid, email, password: 'Password123!' });
  const customToken = await admin.auth().createCustomToken(uid);
  const res = await fetch(
    `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data: any = await res.json();
  return { uid, email, idToken: data.idToken as string };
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
  let data: any = {};
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function runTests() {
  const ts = Date.now();
  const owner = await createTestUser(`wsa_owner_${ts}`, `wsa-owner-${ts}@example.com`);
  const member = await createTestUser(`wsa_member_${ts}`, `wsa-member-${ts}@example.com`);
  const projId = `proj_wsa_${ts}`;

  await db.collection('projects').doc(projId).set({
    id: projId,
    name: 'Workstream A Verification Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', status: 'active' },
    ],
    createdAt: new Date(ts - 500000).toISOString(),
  });

  // Seed prior meeting + current meeting
  const m1Id = `rec_m1_${ts}`;
  const m2Id = `rec_m2_${ts}`;
  await db.collection('recordings').doc(m1Id).set({
    id: m1Id, projectId: projId, userId: owner.uid, title: 'Kickoff Meeting', createdAt: new Date(ts - 200000).toISOString(),
  });
  await db.collection('recordings').doc(m2Id).set({
    id: m2Id, projectId: projId, userId: owner.uid, title: 'Follow-up Meeting', createdAt: new Date(ts - 100000).toISOString(),
  });

  // Seed mixed canonical + legacy-only tasks + duplicated mirror with newer canonical status
  await db.collection('tasks').doc(`t_canon_${ts}`).set({
    id: `t_canon_${ts}`,
    projectId: projId,
    title: 'Canonical High Task',
    status: 'pending',
    priority: 'high',
    assigneeId: member.uid,
    assigneeEmail: member.email,
    sourceRecordingId: m1Id,
    createdBy: owner.uid,
    createdAt: new Date(ts - 30000).toISOString(),
  });
  await db.collection('projectTasks').doc(`t_canon_${ts}`).set({
    id: `t_canon_${ts}`,
    projectId: projId,
    title: 'Stale Mirror Title',
    status: 'pending',
    priority: 'low',
    createdBy: owner.uid,
    createdAt: new Date(ts - 30000).toISOString(),
  });
  await db.collection('projectTasks').doc(`t_legacy_${ts}`).set({
    id: `t_legacy_${ts}`,
    projectId: projId,
    title: 'Legacy Only Urgent Task',
    status: 'in_progress',
    priority: 'urgent',
    assigneeId: owner.uid,
    assigneeEmail: owner.email,
    sourceRecordingId: m1Id,
    createdBy: owner.uid,
    createdAt: new Date(ts - 10000).toISOString(),
  });
  await db.collection('tasks').doc(`t_done_${ts}`).set({
    id: `t_done_${ts}`,
    projectId: projId,
    title: 'Completed Task',
    status: 'completed',
    priority: 'low',
    assigneeId: owner.uid,
    assigneeEmail: owner.email,
    createdBy: owner.uid,
    createdAt: new Date(ts - 50000).toISOString(),
    completedAt: new Date(ts - 40000).toISOString(),
  });

  // 1. Mixed mirror merge + assigneeId filter + priority sort + unfiltered executionStats
  const filteredRes = await api(
    'GET',
    `/api/projects/${projId}/tasks?assigneeId=${encodeURIComponent(member.uid)}&sortBy=priority&sortOrder=desc`,
    owner.idToken
  );
  assert.equal(filteredRes.status, 200);
  assert.equal(filteredRes.data.tasks.length, 1);
  assert.equal(filteredRes.data.tasks[0].id, `t_canon_${ts}`);
  assert.equal(filteredRes.data.tasks[0].title, 'Canonical High Task', 'Canonical tasks doc must win over stale projectTasks mirror');
  assert.equal(filteredRes.data.executionStats.totalTasks, 3, 'executionStats must be computed across ALL 3 project tasks before filtering');

  const allSortedRes = await api(
    'GET',
    `/api/projects/${projId}/tasks?sortBy=priority&sortOrder=desc`,
    owner.idToken
  );
  assert.equal(allSortedRes.status, 200);
  assert.equal(allSortedRes.data.tasks.length, 3, 'Merged tasks + legacy-only projectTasks without duplicates');
  assert.equal(allSortedRes.data.tasks[0].id, `t_legacy_${ts}`, 'Urgent task sorts first');

  // 2. Lifecycle routes: reopen, supersede, cancel
  const reopenRes = await api('POST', `/api/tasks/t_done_${ts}/reopen`, owner.idToken, {
    targetStatus: 'in_progress',
    reason: 'Needs follow-up',
  });
  assert.equal(reopenRes.status, 200, `Reopen failed: ${JSON.stringify(reopenRes.data)}`);
  assert.equal(reopenRes.data.task.status, 'in_progress');

  const supersedeRes = await api('POST', `/api/tasks/t_canon_${ts}/supersede`, owner.idToken, {
    replacementTaskId: `t_legacy_${ts}`,
    reason: 'Merged scope',
  });
  assert.equal(supersedeRes.status, 200, `Supersede failed: ${JSON.stringify(supersedeRes.data)}`);
  assert.equal(supersedeRes.data.task.resolution.outcome, 'superseded');

  const cancelRes = await api('POST', `/api/tasks/t_done_${ts}/cancel`, owner.idToken, {
    reason: 'No longer needed',
  });
  assert.equal(cancelRes.status, 200, `Cancel failed: ${JSON.stringify(cancelRes.data)}`);
  assert.equal(cancelRes.data.task.status, 'cancelled');

  // 3. Continuity routes: meeting continuity & resolve
  const contRes = await api('GET', `/api/projects/${projId}/meetings/${m2Id}/continuity`, owner.idToken);
  assert.equal(contRes.status, 200, `Meeting continuity failed: ${JSON.stringify(contRes.data)}`);
  assert.equal(contRes.data.targetMeetingId, m2Id);
  assert.equal(contRes.data.priorMeetingsCount, 1);
  assert.equal(contRes.data.items.length, 1);
  assert.equal(contRes.data.items[0].id, `t_legacy_${ts}`);

  const resolveContRes = await api('POST', `/api/projects/${projId}/meetings/${m2Id}/continuity/resolve`, owner.idToken, {
    itemId: `t_legacy_${ts}`,
    taskId: `t_legacy_${ts}`,
    outcome: 'deferred',
    notes: 'Deferred to next sprint',
  });
  assert.equal(resolveContRes.status, 200, `Resolve continuity failed: ${JSON.stringify(resolveContRes.data)}`);
  assert.equal(resolveContRes.data.item.resolution.outcome, 'deferred');

  console.log('✅ All Workstream A regression checks passed!');
}

runTests().catch((err) => {
  console.error('❌ Workstream A regression failed:', err);
  process.exit(1);
});
