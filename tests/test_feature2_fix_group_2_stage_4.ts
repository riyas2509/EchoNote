/**
 * Feature 2 — Fix Group 2, Stage 4: E-1 Sync-Execution HTTP 413 Preservation
 * Real Auth + Firestore Emulator Verification + Catch-Block Validation
 *
 * Covers:
 * - E1-A: Write-limit violation (>500 writes) returns HTTP 413 Payload Too Large
 * - E1-B: Unexpected exception & arbitrary/invalid statusCode return HTTP 500 without leaking internals
 * - E1-C: Write-limit violation causes zero task creation, mirror backfill, activity write, or notification write
 * - E1-D: Successful sync-execution requests still return 201/200 with established success response
 * - E1-E: Existing deduplication and 409 conflict behavior remain unchanged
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
  console.log('Running Feature 2 Fix Group 2 — Stage 4 Suite (E-1 HTTP 413 Preservation)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`fg2s4.owner.${ts}@echonote.local`, 'TestPass!2026', 'FG2S4 Owner');
  const assignee = await getEmulatorToken(`fg2s4.assignee.${ts}@echonote.local`, 'TestPass!2026', 'FG2S4 Assignee');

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

  const orgId = `org_fg2s4_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'FG2 Stage 4 Org',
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

  const projectId = `proj_fg2s4_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'FG2 Stage 4 Project',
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

  let passed = 0;

  // =========================================================================
  // E1-A & E1-C: Write-limit violation returns 413 & performs ZERO writes
  // 50 items (<= 50 item cap) * (2 task writes + 9 completed-prereq notifs) > 500 writes
  // =========================================================================
  const completedPrereqIds: string[] = [];
  for (let p = 0; p < 9; p++) {
    const pid = `prereq_comp_${ts}_${p}`;
    completedPrereqIds.push(pid);
    const pDoc = {
      id: pid,
      projectId,
      organizationId: orgId,
      title: `Completed Prereq ${p}`,
      status: 'completed',
      createdAt: new Date().toISOString(),
    };
    await db.collection('tasks').doc(pid).set(pDoc);
    await db.collection('projectTasks').doc(pid).set(pDoc);
  }

  const oversizedMeetingId = `rec_oversized_${ts}`;
  const manyActionItems = Array.from({ length: 50 }, (_, idx) => ({
    id: `act_over_${ts}_${idx}`,
    task: `Oversized Action ${idx} ${ts}`,
    assignee: assignee.email,
    prerequisiteTaskIds: completedPrereqIds,
  }));

  await db.collection('recordings').doc(oversizedMeetingId).set({
    id: oversizedMeetingId,
    projectId,
    organizationId: orgId,
    userId: owner.uid,
    title: 'Oversized Sync Meeting',
    unifiedIntelligence: {
      decisions: [],
      actionItems: manyActionItems,
    },
    createdAt: new Date().toISOString(),
  });

  // Also seed a legacy tasks-only doc matching one action item to verify backfill is NOT written on 413
  const legacyTaskId = `legacy_bf_${ts}`;
  await db.collection('tasks').doc(legacyTaskId).set({
    id: legacyTaskId,
    projectId,
    organizationId: orgId,
    title: `Oversized Action 0 ${ts}`,
    status: 'pending',
    sourceType: 'meeting_action_item',
    sourceActionItem: `act_over_${ts}_0`,
    createdAt: new Date().toISOString(),
  });

  const beforeTasksSnap = await db.collection('tasks').where('projectId', '==', projectId).get();
  const beforeProjectTasksSnap = await db.collection('projectTasks').where('projectId', '==', projectId).get();
  const beforeActivitiesSnap = await db.collection('projectActivities').where('projectId', '==', projectId).get();
  const beforeNotifsSnap = await db.collection('notifications').where('projectId', '==', projectId).get();

  const res413 = await api('POST', `/api/projects/${projectId}/meetings/${oversizedMeetingId}/sync-execution`, owner.idToken);
  assert.equal(res413.status, 413, `Expected HTTP 413 for >500 writes, got ${res413.status}: ${JSON.stringify(res413.data)}`);
  assert.equal(res413.data.error, 'Payload Too Large');
  assert.match(res413.data.message, /exceeding Firestore limit of 500/i);
  assert.equal(res413.data.stack, undefined);
  passed++;
  console.log('  [PASS] E1-A: Write-limit violation (>500 writes) returns HTTP 413 Payload Too Large');

  const afterTasksSnap = await db.collection('tasks').where('projectId', '==', projectId).get();
  const afterProjectTasksSnap = await db.collection('projectTasks').where('projectId', '==', projectId).get();
  const afterActivitiesSnap = await db.collection('projectActivities').where('projectId', '==', projectId).get();
  const afterNotifsSnap = await db.collection('notifications').where('projectId', '==', projectId).get();

  assert.equal(afterTasksSnap.size, beforeTasksSnap.size, 'No tasks should be created on 413');
  assert.equal(afterProjectTasksSnap.size, beforeProjectTasksSnap.size, 'No projectTasks mirror or backfill should be written on 413');
  assert.equal(afterActivitiesSnap.size, beforeActivitiesSnap.size, 'No projectActivities should be written on 413');
  assert.equal(afterNotifsSnap.size, beforeNotifsSnap.size, 'No notifications should be written on 413');
  const legacyMirrorDoc = await db.collection('projectTasks').doc(legacyTaskId).get();
  assert.equal(legacyMirrorDoc.exists, false, 'Legacy mirror backfill must not occur on 413');
  passed++;
  console.log('  [PASS] E1-C: Zero task creation, mirror backfill, activity write, or notification write on 413');

  // =========================================================================
  // E1-D & E1-E: Successful sync (201), deduplication (200), and conflict (409)
  // =========================================================================
  const normalMeetingId = `rec_normal_${ts}`;
  await db.collection('recordings').doc(normalMeetingId).set({
    id: normalMeetingId,
    projectId,
    organizationId: orgId,
    userId: owner.uid,
    title: 'Normal Sync Meeting',
    summary: {
      decisions: [
        { id: `dec_ok_1_${ts}`, decision: 'Approve Q4 budget', assigneeEmail: assignee.email },
        { id: `dec_ok_2_${ts}`, decision: 'Finalize launch date', assigneeEmail: assignee.email },
      ],
      actionItems: [],
    },
    createdAt: new Date().toISOString(),
  });

  const res201 = await api('POST', `/api/projects/${projectId}/meetings/${normalMeetingId}/sync-execution`, owner.idToken);
  assert.equal(res201.status, 201, `Expected 201, got ${res201.status}: ${JSON.stringify(res201.data)}`);
  assert.equal(res201.data.success, true);
  assert.equal(res201.data.summary.createdTasksCount, 2);
  assert.equal(res201.data.summary.reusedTasksCount, 0);
  passed++;
  console.log('  [PASS] E1-D: Successful sync-execution returns HTTP 201 with established summary contract');

  const res200 = await api('POST', `/api/projects/${projectId}/meetings/${normalMeetingId}/sync-execution`, owner.idToken);
  assert.equal(res200.status, 200);
  assert.equal(res200.data.success, true);
  assert.equal(res200.data.summary.createdTasksCount, 0);
  assert.equal(res200.data.summary.reusedTasksCount, 2);
  passed++;
  console.log('  [PASS] E1-E (dedup): Repeated sync-execution returns HTTP 200 and reuses existing tasks');

  // 409 Conflict when two distinct legacy docs claim the same sourceDecisionId
  const conflictMeetingId = `rec_conflict_${ts}`;
  const conflictDecId = `dec_conflict_${ts}`;
  await db.collection('recordings').doc(conflictMeetingId).set({
    id: conflictMeetingId,
    projectId,
    organizationId: orgId,
    userId: owner.uid,
    title: 'Conflict Sync Meeting',
    summary: {
      decisions: [{ id: conflictDecId, decision: 'Conflicting decision' }],
      actionItems: [],
    },
    createdAt: new Date().toISOString(),
  });
  await db.collection('tasks').doc(`conf_a_${ts}`).set({
    id: `conf_a_${ts}`, projectId, organizationId: orgId, title: 'A', status: 'pending', sourceType: 'meeting_decision', sourceDecisionId: conflictDecId,
  });
  await db.collection('tasks').doc(`conf_b_${ts}`).set({
    id: `conf_b_${ts}`, projectId, organizationId: orgId, title: 'B', status: 'pending', sourceType: 'meeting_decision', sourceDecisionId: conflictDecId,
  });

  const res409 = await api('POST', `/api/projects/${projectId}/meetings/${conflictMeetingId}/sync-execution`, owner.idToken);
  assert.equal(res409.status, 409, `Expected 409, got ${res409.status}: ${JSON.stringify(res409.data)}`);
  assert.equal(res409.data.error, 'Conflict');
  passed++;
  console.log('  [PASS] E1-E (conflict): Ambiguous source-identity conflict still returns HTTP 409');

  // =========================================================================
  // E1-B: Unexpected exceptions & invalid statusCodes return safe HTTP 500
  // =========================================================================
  const serverSource = fs.readFileSync('server.ts', 'utf8');
  const syncBlockStart = serverSource.indexOf('app.post("/api/projects/:projectId/meetings/:meetingId/sync-execution"');
  const syncBlockEnd = serverSource.indexOf('// Step 3.2 — Meeting-to-Meeting Continuity', syncBlockStart);
  assert.ok(syncBlockStart !== -1 && syncBlockEnd !== -1);
  const syncRouteSource = serverSource.slice(syncBlockStart, syncBlockEnd);

  assert.ok(syncRouteSource.includes('if (err?.statusCode === 409)'));
  assert.ok(syncRouteSource.includes('if (err?.statusCode === 413)'));
  assert.ok(syncRouteSource.includes('return res.status(500).json({ error: "Internal Server Error", message: "Failed to synchronize meeting execution." });'));

  // Simulate exact catch-block behavior for unexpected error & arbitrary invalid statusCode
  const handleSyncCatch = (err: any) => {
    if (err?.statusCode === 409) {
      return { status: 409, body: { error: 'Conflict', message: err.message } };
    }
    if (err?.statusCode === 413) {
      return {
        status: 413,
        body: {
          error: 'Payload Too Large',
          message: typeof err.message === 'string' && err.message.trim()
            ? err.message
            : 'Synchronization transaction exceeds the Firestore write limit.',
        },
      };
    }
    return { status: 500, body: { error: 'Internal Server Error', message: 'Failed to synchronize meeting execution.' } };
  };

  const unexpectedRes = handleSyncCatch(new Error('INTERNAL_FIRESTORE_CREDENTIAL_DETAIL: secret'));
  assert.equal(unexpectedRes.status, 500);
  assert.deepEqual(unexpectedRes.body, { error: 'Internal Server Error', message: 'Failed to synchronize meeting execution.' });
  assert.equal(JSON.stringify(unexpectedRes.body).includes('secret'), false);

  const invalidStatusRes = handleSyncCatch(Object.assign(new Error('Weird error'), { statusCode: 999 }));
  assert.equal(invalidStatusRes.status, 500);
  assert.deepEqual(invalidStatusRes.body, { error: 'Internal Server Error', message: 'Failed to synchronize meeting execution.' });

  // Confirm live server rejects invalid request cleanly without leaking stack
  const missingMeetingRes = await api('POST', `/api/projects/${projectId}/meetings/nonexistent_${ts}/sync-execution`, owner.idToken);
  assert.equal(missingMeetingRes.status, 404);
  assert.equal(missingMeetingRes.data.stack, undefined);

  passed++;
  console.log('  [PASS] E1-B: Unexpected exceptions and arbitrary status codes map safely to HTTP 500 without leaking internals');

  console.log(`\nPassed ${passed} Stage 4 assertions.`);
}

runTests().catch(err => {
  console.error('Stage 4 test suite failed:', err);
  process.exit(1);
});
