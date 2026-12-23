/**
 * Feature 2 Fix Group 2 — PATCH Reopen Legacy 'done' Tasks Tests (R1-R8)
 * Real Express (live server.ts) + Firebase Auth Emulator + Firestore Emulator
 *
 * Covers:
 * - R1: tasks status 'done' -> 'pending'; reopening recognized & completion metadata cleared
 * - R2: tasks status 'done' -> 'in_progress'; reopening recognized
 * - R3: projectTasks-only legacy task with status 'done'; reopening succeeds & backfills tasks
 * - R4: resolution.outcome === 'resolved' cleared on genuine reopening
 * - R5: legacy resolutionOutcome === 'resolved' cleared on genuine reopening (both mirrors)
 * - R6: unrelated continuityResolutions, revisitedMeetingIds & historical activity preserved
 * - R7: terminal non-fulfilled states ('superseded', 'cancelled') are NOT treated as fulfilled completion
 * - R8: both representations remain consistent after reopening, preserving unrelated mirror fields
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
  console.log("Running PATCH Reopen Legacy 'done' Tasks Suite (Live + Auth/Firestore Emulators)");
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`reopen.owner.${ts}@echonote.local`, 'TestPass!2026', 'Reopen Owner');
  await db.collection('users').doc(owner.uid).set({
    uid: owner.uid,
    email: owner.email,
    displayName: 'Reopen Owner',
    accountStatus: 'active',
    disabled: false,
    createdAt: new Date().toISOString(),
  });

  const orgId = `org_reopen_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId, name: 'Reopen Org', ownerId: owner.uid, ownerEmail: owner.email, createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId, userId: owner.uid, email: owner.email, role: 'owner', status: 'active',
  });

  const projectId = `proj_reopen_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Reopen Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' }],
    createdAt: new Date().toISOString(),
  });

  let passed = 0;

  // R1: tasks status 'done' -> 'pending'; reopening recognized & completion metadata cleared
  {
    const taskId = `task_r1_${ts}`;
    const doc = {
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'R1 Legacy Done',
      status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z',
      completedBy: owner.uid,
      activityHistory: [{ id: 'hist_1', action: 'task_created', performedBy: 'Owner', timestamp: '2026-01-01T00:00:00.000Z', details: 'Created' }],
      createdBy: owner.uid,
    };
    await db.collection('tasks').doc(taskId).set(doc);
    await db.collection('projectTasks').doc(taskId).set(doc);

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(res.status, 200, `R1 failed: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.task.status, 'pending');
    assert.equal(res.data.task.completedAt, undefined);
    assert.equal(res.data.task.completedBy, undefined);

    const [tSnap, ptSnap] = await Promise.all([
      db.collection('tasks').doc(taskId).get(),
      db.collection('projectTasks').doc(taskId).get(),
    ]);
    for (const snap of [tSnap, ptSnap]) {
      const d = snap.data() || {};
      assert.equal(d.status, 'pending');
      assert.equal('completedAt' in d, false, 'completedAt must be deleted');
      assert.equal('completedBy' in d, false, 'completedBy must be deleted');
      assert.equal(d.activityHistory[0].id, 'hist_1');
      assert.equal(d.activityHistory[d.activityHistory.length - 1].action, 'status_reopened');
    }
    passed++;
    console.log("  [PASS] R1: tasks status 'done' -> 'pending' recognized as reopen and cleared completedAt/completedBy");
  }

  // R2: tasks status 'done' -> 'in_progress'; reopening recognized
  {
    const taskId = `task_r2_${ts}`;
    const doc = {
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'R2 Legacy Done',
      status: 'DONE',
      completedAt: '2026-01-01T00:00:00.000Z',
      completedBy: owner.uid,
      activityHistory: [],
      createdBy: owner.uid,
    };
    await db.collection('tasks').doc(taskId).set(doc);
    await db.collection('projectTasks').doc(taskId).set(doc);

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(res.status, 200);
    const tData = (await db.collection('tasks').doc(taskId).get()).data() || {};
    const ptData = (await db.collection('projectTasks').doc(taskId).get()).data() || {};
    assert.equal(tData.status, 'in_progress');
    assert.equal(ptData.status, 'in_progress');
    assert.equal('completedAt' in tData, false);
    assert.equal('completedAt' in ptData, false);
    assert.equal(tData.activityHistory[tData.activityHistory.length - 1].action, 'status_reopened');
    passed++;
    console.log("  [PASS] R2: tasks status 'DONE' -> 'in_progress' recognized as reopen across both collections");
  }

  // R3: projectTasks-only legacy task with status 'done'; reopening succeeds & backfills tasks
  {
    const taskId = `task_r3_${ts}`;
    await db.collection('projectTasks').doc(taskId).set({
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'R3 Legacy PT Only Done',
      status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z',
      completedBy: owner.uid,
      resolution: { outcome: 'resolved', resolvedAt: '2026-01-01T00:00:00.000Z' },
      resolutionOutcome: 'resolved',
      activityHistory: [],
      createdBy: owner.uid,
    });

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(res.status, 200, `R3 failed: ${JSON.stringify(res.data)}`);

    const [tSnap, ptSnap] = await Promise.all([
      db.collection('tasks').doc(taskId).get(),
      db.collection('projectTasks').doc(taskId).get(),
    ]);
    assert.equal(tSnap.exists, true, 'Missing tasks mirror must be backfilled');
    for (const snap of [tSnap, ptSnap]) {
      const d = snap.data() || {};
      assert.equal(d.status, 'pending');
      assert.equal('completedAt' in d, false);
      assert.equal('completedBy' in d, false);
      assert.equal('resolution' in d, false);
      assert.equal('resolutionOutcome' in d, false);
      assert.equal(d.activityHistory[d.activityHistory.length - 1].action, 'status_reopened');
    }
    passed++;
    console.log("  [PASS] R3: projectTasks-only legacy 'done' task reopened & backfilled to tasks without stale metadata");
  }

  // R4, R5, R6, R8: resolution.outcome === 'resolved', legacy resolutionOutcome === 'resolved' (including mirror-only),
  // preservation of continuityResolutions / revisitedMeetingIds / historical activity, and mirror field preservation
  {
    const taskId = `task_r4568_${ts}`;
    const contResId = `${projectId}_task_${taskId}`;
    await db.collection('continuityResolutions').doc(contResId).set({
      id: contResId, projectId, taskId, outcome: 'resolved', resolvedAt: '2026-01-01T00:00:00.000Z',
    });

    await db.collection('tasks').doc(taskId).set({
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'R4/5/6/8 Resolved Done',
      status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z',
      completedBy: owner.uid,
      resolution: { outcome: 'resolved', notes: 'Done in meeting', resolvedAt: '2026-01-01T00:00:00.000Z' },
      revisitedMeetingIds: ['mtg_1', 'mtg_2'],
      activityHistory: [
        { id: 'hist_cont', action: 'continuity_outcome', performedBy: 'Owner', timestamp: '2026-01-01T00:00:00.000Z', details: 'Resolved' },
      ],
      createdBy: owner.uid,
    });
    // Mirror has legacy resolutionOutcome AND an unrelated mirror field that must not be wiped
    await db.collection('projectTasks').doc(taskId).set({
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'R4/5/6/8 Resolved Done',
      status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z',
      completedBy: owner.uid,
      resolution: { outcome: 'resolved', notes: 'Done in meeting', resolvedAt: '2026-01-01T00:00:00.000Z' },
      resolutionOutcome: 'resolved',
      revisitedMeetingIds: ['mtg_1', 'mtg_2'],
      mirrorCustomTag: 'keep-me',
      activityHistory: [
        { id: 'hist_cont', action: 'continuity_outcome', performedBy: 'Owner', timestamp: '2026-01-01T00:00:00.000Z', details: 'Resolved' },
      ],
      createdBy: owner.uid,
    });

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(res.status, 200);

    const [tSnap, ptSnap, contSnap] = await Promise.all([
      db.collection('tasks').doc(taskId).get(),
      db.collection('projectTasks').doc(taskId).get(),
      db.collection('continuityResolutions').doc(contResId).get(),
    ]);
    assert.equal(contSnap.exists, true, 'continuityResolutions historical record must be preserved');

    for (const snap of [tSnap, ptSnap]) {
      const d = snap.data() || {};
      assert.equal(d.status, 'pending');
      assert.equal('completedAt' in d, false);
      assert.equal('completedBy' in d, false);
      assert.equal('resolution' in d, false, 'resolution must be cleared');
      assert.equal('resolutionOutcome' in d, false, 'legacy resolutionOutcome must be cleared even when only on projectTasks');
      assert.deepEqual(d.revisitedMeetingIds, ['mtg_1', 'mtg_2'], 'revisitedMeetingIds must be preserved');
      assert.equal(d.activityHistory[0].id, 'hist_cont', 'historical activity must be preserved');
      assert.equal(d.activityHistory[d.activityHistory.length - 1].action, 'status_reopened');
    }
    assert.equal(ptSnap.data()?.mirrorCustomTag, 'keep-me', 'unrelated divergent mirror field must not be overwritten');
    passed++;
    console.log('  [PASS] R4/R5/R6/R8: resolution & legacy resolutionOutcome cleared in both mirrors; continuityResolutions, revisitedMeetingIds & mirror fields preserved');
  }

  // R7: terminal non-fulfilled states ('superseded' / 'cancelled') are NOT treated as fulfilled completion
  {
    const supId = `task_r7_sup_${ts}`;
    const supDoc = {
      id: supId,
      projectId,
      organizationId: orgId,
      title: 'R7 Superseded',
      status: 'completed',
      resolution: { outcome: 'superseded', supersededByTaskId: 'other_task', resolvedAt: '2026-01-01T00:00:00.000Z' },
      activityHistory: [],
      createdBy: owner.uid,
    };
    await db.collection('tasks').doc(supId).set(supDoc);
    await db.collection('projectTasks').doc(supId).set(supDoc);

    const resSup = await api('PATCH', `/api/tasks/${supId}`, owner.idToken, { status: 'pending' });
    assert.equal(resSup.status, 200);
    const supAfter = (await db.collection('tasks').doc(supId).get()).data() || {};
    assert.equal(supAfter.resolution?.outcome, 'superseded', 'superseded resolution must NOT be cleared as fulfilled reopening');
    assert.equal(supAfter.activityHistory[0]?.action, 'status_pending', 'superseded transition must NOT log status_reopened');

    const cancId = `task_r7_canc_${ts}`;
    const cancDoc = {
      id: cancId,
      projectId,
      organizationId: orgId,
      title: 'R7 Cancelled',
      status: 'cancelled',
      resolution: { outcome: 'cancelled', resolvedAt: '2026-01-01T00:00:00.000Z' },
      activityHistory: [],
      createdBy: owner.uid,
    };
    await db.collection('tasks').doc(cancId).set(cancDoc);
    await db.collection('projectTasks').doc(cancId).set(cancDoc);

    const resCanc = await api('PATCH', `/api/tasks/${cancId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(resCanc.status, 200);
    const cancAfter = (await db.collection('tasks').doc(cancId).get()).data() || {};
    assert.equal(cancAfter.resolution?.outcome, 'cancelled', 'cancelled resolution must NOT be cleared as fulfilled reopening');
    assert.equal(cancAfter.activityHistory[0]?.action, 'status_in_progress');

    passed++;
    console.log('  [PASS] R7: terminal non-fulfilled states (superseded, cancelled) are not treated as fulfilled reopening');
  }

  // =========================================================================
  // Mirror-Consistency Hardening Tests (M1-M8)
  // =========================================================================
  const compPrereqId = `prereq_m_comp_${ts}`;
  const compPrereqDoc = { id: compPrereqId, projectId, organizationId: orgId, title: 'Completed Prereq', status: 'completed', createdBy: owner.uid };
  await db.collection('tasks').doc(compPrereqId).set(compPrereqDoc);
  await db.collection('projectTasks').doc(compPrereqId).set(compPrereqDoc);

  // M1 + M8: Primary pending, mirror done -> 409, byte-for-byte field equivalence, zero activity/notifications
  {
    const taskId = `task_m1_${ts}`;
    const tPre = {
      id: taskId, projectId, organizationId: orgId, title: 'M1', status: 'pending',
      assigneeEmail: owner.email, activityHistory: [], createdBy: owner.uid,
    };
    const ptPre = {
      id: taskId, projectId, organizationId: orgId, title: 'M1', status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z', resolution: { outcome: 'resolved' },
      assigneeEmail: owner.email, activityHistory: [], createdBy: owner.uid,
    };
    await db.collection('tasks').doc(taskId).set(tPre);
    await db.collection('projectTasks').doc(taskId).set(ptPre);

    const notifsBefore = (await db.collection('notifications').where('projectId', '==', projectId).get()).size;
    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, {
      status: 'in_progress',
      prerequisiteTaskIds: [compPrereqId],
    });
    assert.equal(res.status, 409, `M1 expected 409, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.error, 'Conflict');

    const tAfter = (await db.collection('tasks').doc(taskId).get()).data();
    const ptAfter = (await db.collection('projectTasks').doc(taskId).get()).data();
    assert.deepEqual(tAfter, tPre, 'tasks doc must remain identical to pre-request state');
    assert.deepEqual(ptAfter, ptPre, 'projectTasks doc must remain identical to pre-request state');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBefore);
    passed++;
    console.log('  [PASS] M1 & M8: tasks(pending) + projectTasks(done) -> 409 Conflict, zero task/activity/notification writes');
  }

  // M2: Primary done, mirror pending -> 409, zero writes
  {
    const taskId = `task_m2_${ts}`;
    const tPre = {
      id: taskId, projectId, organizationId: orgId, title: 'M2', status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z', resolution: { outcome: 'resolved' },
      activityHistory: [], createdBy: owner.uid,
    };
    const ptPre = {
      id: taskId, projectId, organizationId: orgId, title: 'M2', status: 'pending',
      activityHistory: [], createdBy: owner.uid,
    };
    await db.collection('tasks').doc(taskId).set(tPre);
    await db.collection('projectTasks').doc(taskId).set(ptPre);

    const notifsBefore = (await db.collection('notifications').where('projectId', '==', projectId).get()).size;
    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(res.status, 409, `M2 expected 409, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.deepEqual((await db.collection('tasks').doc(taskId).get()).data(), tPre);
    assert.deepEqual((await db.collection('projectTasks').doc(taskId).get()).data(), ptPre);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBefore);
    passed++;
    console.log('  [PASS] M2: tasks(done) + projectTasks(pending) -> 409 Conflict, zero writes');
  }

  // M3 & M6 & M7: Both fulfilled (tasks=completed, projectTasks=done) + resolutionOutcome in secondary + divergent unrelated fields
  {
    const taskId = `task_m367_${ts}`;
    await db.collection('tasks').doc(taskId).set({
      id: taskId, projectId, organizationId: orgId, title: 'M3/6/7', status: 'completed',
      completedAt: '2026-01-01T00:00:00.000Z', completedBy: owner.uid,
      tasksCustomField: 'keep-primary', activityHistory: [], createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(taskId).set({
      id: taskId, projectId, organizationId: orgId, title: 'M3/6/7', status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z', completedBy: owner.uid,
      resolutionOutcome: 'resolved', mirrorCustomField: 'keep-mirror',
      activityHistory: [], createdBy: owner.uid,
    });

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(res.status, 200, `M3 expected 200, got ${res.status}: ${JSON.stringify(res.data)}`);

    const tAfter = (await db.collection('tasks').doc(taskId).get()).data() || {};
    const ptAfter = (await db.collection('projectTasks').doc(taskId).get()).data() || {};
    for (const d of [tAfter, ptAfter]) {
      assert.equal(d.status, 'pending');
      assert.equal('completedAt' in d, false);
      assert.equal('completedBy' in d, false);
      assert.equal('resolution' in d, false);
      assert.equal('resolutionOutcome' in d, false);
      assert.equal(d.activityHistory[d.activityHistory.length - 1].action, 'status_reopened');
    }
    assert.equal(tAfter.tasksCustomField, 'keep-primary');
    assert.equal(ptAfter.mirrorCustomField, 'keep-mirror');
    passed++;
    console.log('  [PASS] M3/M6/M7: tasks(completed)+projectTasks(done) reopened, resolutionOutcome cleared, divergent custom fields preserved');
  }

  // M4: Both non-fulfilled (both pending) -> not classified as reopening
  {
    const taskId = `task_m4_${ts}`;
    const doc = { id: taskId, projectId, organizationId: orgId, title: 'M4 Pending', status: 'pending', activityHistory: [], createdBy: owner.uid };
    await db.collection('tasks').doc(taskId).set(doc);
    await db.collection('projectTasks').doc(taskId).set(doc);

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(res.status, 200);
    const tAfter = (await db.collection('tasks').doc(taskId).get()).data() || {};
    assert.equal(tAfter.status, 'in_progress');
    assert.equal(tAfter.activityHistory[0]?.action, 'status_in_progress');
    passed++;
    console.log('  [PASS] M4: both non-fulfilled (pending -> in_progress) not classified as reopening');
  }

  // M5: Only tasks exists (tasks-only legacy done) -> complete mirror backfill
  {
    const taskId = `task_m5_${ts}`;
    await db.collection('tasks').doc(taskId).set({
      id: taskId, projectId, organizationId: orgId, title: 'M5 Tasks Only Done', status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z', completedBy: owner.uid,
      priority: 'high', activityHistory: [], createdBy: owner.uid,
    });

    const res = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(res.status, 200);
    const ptAfter = (await db.collection('projectTasks').doc(taskId).get()).data() || {};
    assert.equal(ptAfter.title, 'M5 Tasks Only Done');
    assert.equal(ptAfter.priority, 'high');
    assert.equal(ptAfter.status, 'pending');
    assert.equal('completedAt' in ptAfter, false);
    assert.equal(ptAfter.activityHistory[0]?.action, 'status_reopened');
    passed++;
    console.log('  [PASS] M5: tasks-only legacy done task reopened & backfilled complete mirror to projectTasks');
  }

  console.log(`\nPassed ${passed} PATCH reopen legacy 'done' & mirror-consistency assertions (R1-R8, M1-M8).`);
}

runTests().catch(err => {
  console.error("PATCH reopen legacy 'done' suite failed:", err);
  process.exit(1);
});
