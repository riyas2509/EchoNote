/**
 * Priority 2, Step 2.4: Integrated Task & Execution Workflow Regression (Emulator)
 *
 * Validates combined behaviour of Steps 2.1, 2.2, and 2.3 across:
 * A. Task creation & visibility (manual, decision conversion, action-item conversion, dual-collection parity, projectActivities)
 * B. Task updates (explicit persistence & realtime assertions for startDate, dueDate, description, subTasks,
 *    priority, assigneeEmail, status, completion metadata; activityHistory lifecycle & concurrent append safety)
 * C. Completion & prerequisite enforcement (incomplete-prerequisite completion policy, server-derived completedAt/completedBy,
 *    downstream & completion-first notifications, delete-blocker 400)
 * D. Dependency integrity (valid, cycle rejection, deterministic transaction-retry barrier for concurrent cycles, zero partial writes)
 * E. Duplicate meeting conversion (decision & action item -> HTTP 200 + isDuplicateReused: true)
 * F. Realtime consistency & listener cleanup (onSnapshot create/update/complete/delete + unsub)
 * G. Authentication & account isolation (User A vs User B 403/401)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { validateTaskPrerequisitesInTransaction } from '../lib/prerequisiteCompletionService.ts';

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

async function api(method: string, urlPath: string, token: string | null, body?: any) {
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(predicate(), 'Timed out waiting for realtime snapshot condition');
}

async function assertDualCollectionParity(taskId: string) {
  const [tDoc, ptDoc] = await Promise.all([
    db.collection('tasks').doc(taskId).get(),
    db.collection('projectTasks').doc(taskId).get(),
  ]);
  assert.equal(tDoc.exists, true, `tasks/${taskId} must exist`);
  assert.equal(ptDoc.exists, true, `projectTasks/${taskId} must exist`);
  const t = tDoc.data() || {};
  const pt = ptDoc.data() || {};
  const fields = [
    'projectId',
    'title',
    'description',
    'assigneeEmail',
    'assigneeId',
    'status',
    'priority',
    'startDate',
    'dueDate',
    'subTasks',
    'prerequisiteTaskIds',
    'completedAt',
    'completedBy',
    'activityHistory',
  ];
  for (const field of fields) {
    assert.deepEqual(pt[field], t[field], `Field "${field}" mismatch between tasks and projectTasks for ${taskId}`);
  }
  return t;
}

async function assertTaskDeletedFromBoth(taskId: string) {
  const [tDoc, ptDoc] = await Promise.all([
    db.collection('tasks').doc(taskId).get(),
    db.collection('projectTasks').doc(taskId).get(),
  ]);
  assert.equal(tDoc.exists, false, `tasks/${taskId} must be deleted`);
  assert.equal(ptDoc.exists, false, `projectTasks/${taskId} must be deleted`);
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 2.4 — Integrated Task & Execution Workflow Regression (Emulator)');
  console.log('================================================================================\n');

  const userA = await getEmulatorToken('s24.usera@echonote.local', 'TestPass!2026', 'User A');
  const memberA = await getEmulatorToken('s24.membera@echonote.local', 'TestPass!2026', 'Member A');
  const userB = await getEmulatorToken('s24.userb@echonote.local', 'TestPass!2026', 'User B');

  const projectId = `proj_s24_${Date.now()}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Step 2.4 Integrated Project',
    userId: userA.uid,
    ownerId: userA.uid,
    ownerEmail: userA.email,
    members: [
      { uid: userA.uid, userId: userA.uid, email: userA.email, role: 'owner', displayName: 'User A' },
      { uid: memberA.uid, userId: memberA.uid, email: memberA.email, role: 'editor', displayName: 'Member A' },
    ],
    memberIds: [userA.uid, memberA.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${memberA.uid}_${projectId}`).set({
    userId: memberA.uid,
    projectId,
    email: memberA.email,
    role: 'editor',
    displayName: 'Member A',
  });

  // Realtime listener (Scenario F)
  const liveTasks = new Map<string, any>();
  let snapshotCount = 0;
  let unsub = db.collection('tasks').where('projectId', '==', projectId).onSnapshot((snap: any) => {
    snapshotCount++;
    liveTasks.clear();
    for (const d of snap.docs) {
      liveTasks.set(d.id, { id: d.id, ...d.data() });
    }
  });

  try {
    // A. Task creation & visibility (manual + decision + action item)
    const manualRes = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
      title: 'Manual Prerequisite Task',
      description: 'Created via CollaborationDashboard workflow',
      assigneeEmail: userA.email,
      priority: 'high',
    });
    assert.equal(manualRes.status, 201);
    const manualId = manualRes.data.task.id as string;

    const decRes = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
      title: 'Decision Task',
      description: 'Generated from meeting "Sync" (Decision)',
      priority: 'medium',
      status: 'pending',
      sourceType: 'meeting_decision',
      sourceMeetingSessionId: 'rec_s24_1',
      sourceRecordingId: 'rec_s24_1',
      sourceDecisionId: 'dec_s24_0',
      isAiSuggested: true,
      createdBy: userA.email,
    });
    assert.equal(decRes.status, 201);
    const decId = decRes.data.task.id as string;

    const actRes = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
      title: 'Action Item Task',
      description: 'Generated from meeting "Sync" (Action Item)',
      priority: 'medium',
      status: 'pending',
      sourceType: 'meeting_action_item',
      sourceMeetingSessionId: 'rec_s24_1',
      sourceRecordingId: 'rec_s24_1',
      sourceActionItem: 'ai_s24_0',
      isAiSuggested: true,
      createdBy: userA.email,
    });
    assert.equal(actRes.status, 201);
    const actId = actRes.data.task.id as string;

    await waitFor(() => liveTasks.has(manualId) && liveTasks.has(decId) && liveTasks.has(actId));
    for (const tid of [manualId, decId, actId]) {
      const persisted = await assertDualCollectionParity(tid);
      assert.equal(persisted.activityHistory?.[0]?.action, 'task_created', `task_created activity required for ${tid}`);
    }

    // Verify projectActivities records creation separately from task.activityHistory
    const projActivitiesSnap = await db.collection('projectActivities').where('projectId', '==', projectId).get();
    const createdProjActivityIds = projActivitiesSnap.docs
      .filter((d: any) => d.data()?.actionType === 'task_created')
      .map((d: any) => d.data()?.taskId);
    assert.ok(createdProjActivityIds.includes(manualId) && createdProjActivityIds.includes(decId) && createdProjActivityIds.includes(actId));
    console.log('✅ Scenario A passed: Manual, decision, and action-item tasks created with full field parity, activityHistory, projectActivities, and realtime visibility.');

    // E. Duplicate meeting conversion
    const decDup = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
      title: 'Decision Task',
      sourceType: 'meeting_decision',
      sourceDecisionId: 'dec_s24_0',
    });
    assert.equal(decDup.status, 200);
    assert.equal(decDup.data.isDuplicateReused, true);
    assert.equal(decDup.data.task.id, decId);

    const actDup = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
      title: 'Action Item Task',
      sourceType: 'meeting_action_item',
      sourceActionItem: 'ai_s24_0',
    });
    assert.equal(actDup.status, 200);
    assert.equal(actDup.data.isDuplicateReused, true);
    assert.equal(actDup.data.task.id, actId);
    console.log('✅ Scenario E passed: Duplicate decision and action-item conversions returned HTTP 200 with isDuplicateReused: true.');

    // B. Task updates: explicit persistence & realtime assertions for all 8 fields + activityHistory + concurrent appends
    const u1 = await api('PATCH', `/api/tasks/${decId}`, userA.idToken, {
      assigneeEmail: memberA.email,
      priority: 'urgent',
      startDate: '2027-04-01',
      dueDate: '2027-04-10',
      description: 'Updated description via Step 2.4',
      subTasks: [{ id: 'st1', title: 'Review doc', completed: true }],
    });
    assert.equal(u1.status, 200);

    await waitFor(() => {
      const live = liveTasks.get(decId);
      return (
        live?.assigneeEmail === memberA.email &&
        live?.priority === 'urgent' &&
        String(live?.startDate || '').startsWith('2027-04-01') &&
        String(live?.dueDate || '').startsWith('2027-04-10') &&
        live?.description === 'Updated description via Step 2.4' &&
        Array.isArray(live?.subTasks) &&
        live.subTasks.length === 1 &&
        live.subTasks[0].completed === true
      );
    });
    await assertDualCollectionParity(decId);

    // Concurrent activityHistory appends must both survive without overwriting each other
    const [concDue, concStart] = await Promise.all([
      api('PATCH', `/api/tasks/${decId}`, userA.idToken, { dueDate: '2027-04-15' }),
      api('PATCH', `/api/tasks/${decId}`, userA.idToken, { startDate: '2027-04-02' }),
    ]);
    assert.equal(concDue.status, 200);
    assert.equal(concStart.status, 200);

    const uComp = await api('PATCH', `/api/tasks/${decId}`, userA.idToken, { status: 'completed' });
    assert.equal(uComp.status, 200);
    await waitFor(() => {
      const live = liveTasks.get(decId);
      return live?.status === 'completed' && Boolean(live?.completedAt) && live?.completedBy === userA.uid;
    });
    await assertDualCollectionParity(decId);

    const uReopen = await api('PATCH', `/api/tasks/${decId}`, userA.idToken, { status: 'pending' });
    assert.equal(uReopen.status, 200);
    await waitFor(() => {
      const live = liveTasks.get(decId);
      return live?.status === 'pending' && !live?.completedAt && !live?.completedBy;
    });
    const decAfterReopen = await assertDualCollectionParity(decId);
    const decActions = (decAfterReopen.activityHistory || []).map((a: any) => a.action);
    for (const expectedAction of [
      'task_created',
      'reassigned',
      'start_date_set',
      'due_date_set',
      'status_completed',
      'status_reopened',
    ]) {
      assert.ok(decActions.includes(expectedAction), `Expected activityHistory action "${expectedAction}"`);
    }
    assert.ok(decActions.filter((a: string) => a === 'due_date_set').length >= 2, 'Concurrent due_date_set survived');
    assert.ok(decActions.filter((a: string) => a === 'start_date_set').length >= 2, 'Concurrent start_date_set survived');
    console.log('✅ Scenario B passed: All 8 fields, dual-collection parity, activityHistory lifecycle, and concurrent appends verified.');

    // C1. Incomplete-prerequisite completion policy:
    // Backend intentionally permits completing a dependent task even when its prerequisite is incomplete
    // (blocking is advisory in UI; 0 PREREQUISITE_COMPLETED notifications are created for incomplete prereq).
    {
      const incPrereq = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
        title: 'Incomplete Prereq',
        assigneeEmail: userA.email,
      });
      assert.equal(incPrereq.status, 201);
      const incPrereqId = incPrereq.data.task.id as string;

      const depOnInc = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
        title: 'Dependent on Incomplete Prereq',
        assigneeEmail: memberA.email,
        prerequisiteTaskIds: [incPrereqId],
      });
      assert.equal(depOnInc.status, 201);
      const depOnIncId = depOnInc.data.task.id as string;

      const compDepOnInc = await api('PATCH', `/api/tasks/${depOnIncId}`, userA.idToken, { status: 'completed' });
      assert.equal(compDepOnInc.status, 200, 'Completing task with incomplete prerequisite is permitted by design');
      const depPersisted = await assertDualCollectionParity(depOnIncId);
      assert.equal(depPersisted.status, 'completed');
      assert.ok(depPersisted.completedAt && depPersisted.completedBy === userA.uid);
      assert.ok((depPersisted.activityHistory || []).some((a: any) => a.action === 'status_completed'));

      const incNotifs = await db.collection('notifications').where('projectId', '==', projectId).where('taskId', '==', depOnIncId).get();
      assert.equal(incNotifs.size, 0, '0 PREREQUISITE_COMPLETED notifications when prerequisite is incomplete');
      console.log('✅ Scenario C1 passed: Incomplete-prerequisite completion policy verified with parity and 0 spurious notifications.');
    }

    // C2 & D. Prerequisite completion, dependency integrity, and deterministic concurrent cycle barrier
    const linkRes = await api('PATCH', `/api/tasks/${decId}`, userA.idToken, { prerequisiteTaskIds: [manualId] });
    assert.equal(linkRes.status, 200);
    await assertDualCollectionParity(decId);

    // Cycle rejection (manualId -> decId while decId -> manualId)
    const cycleRes = await api('PATCH', `/api/tasks/${manualId}`, userA.idToken, { prerequisiteTaskIds: [decId] });
    assert.equal(cycleRes.status, 400);
    const manualSnap = await assertDualCollectionParity(manualId);
    assert.deepEqual(manualSnap.prerequisiteTaskIds || [], [], 'Rejected cycle leaves zero partial writes');

    // Deterministic transaction-retry barrier for concurrent dependency cycle
    {
      const concA = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
        title: 'Concurrent Barrier A',
        assigneeEmail: userA.email,
      });
      const concB = await api('POST', `/api/projects/${projectId}/tasks`, userA.idToken, {
        title: 'Concurrent Barrier B',
        assigneeEmail: userA.email,
      });
      const concAId = concA.data.task.id as string;
      const concBId = concB.data.task.id as string;

      let barrierFired = false;
      let txAttempts = 0;
      await assert.rejects(
        () =>
          db.runTransaction(async (tx: any) => {
            txAttempts++;
            await tx.get(db.collection('tasks').doc(concAId));
            const validated = await validateTaskPrerequisitesInTransaction(db, tx, {
              taskId: concAId,
              projectId,
              prerequisiteTaskIds: [concBId],
            });
            if (!barrierFired) {
              barrierFired = true;
              await Promise.all([
                db.collection('tasks').doc(concBId).update({ prerequisiteTaskIds: [concAId] }),
                db.collection('projectTasks').doc(concBId).update({ prerequisiteTaskIds: [concAId] }),
              ]);
            }
            tx.set(db.collection('tasks').doc(concAId), { prerequisiteTaskIds: validated.normalizedPrereqIds }, { merge: true });
            tx.set(db.collection('projectTasks').doc(concAId), { prerequisiteTaskIds: validated.normalizedPrereqIds }, { merge: true });
          }),
        (err: any) => err?.statusCode === 400 && /cycle/i.test(err?.message || '')
      );
      assert.ok(txAttempts >= 2, `Expected Firestore transaction retry (attempts=${txAttempts})`);
      const concAPersisted = await assertDualCollectionParity(concAId);
      assert.deepEqual(concAPersisted.prerequisiteTaskIds || [], [], 'Rejected barrier transaction leaves zero partial writes');
    }

    // Delete blocker: cannot delete manualId while decId depends on it
    const delBlocked = await api('DELETE', `/api/tasks/${manualId}`, userA.idToken);
    assert.equal(delBlocked.status, 400);

    // Complete manualId -> downstream decId receives 1 PREREQUISITE_COMPLETED notification + server-derived metadata
    const compManual = await api('PATCH', `/api/tasks/${manualId}`, userA.idToken, {
      status: 'completed',
      completedAt: '1999-01-01T00:00:00.000Z',
      completedBy: 'spoofed_uid',
    });
    assert.equal(compManual.status, 200);
    assert.equal(compManual.data.task.completedBy, userA.uid);
    assert.notEqual(compManual.data.task.completedAt, '1999-01-01T00:00:00.000Z');
    await assertDualCollectionParity(manualId);

    // Completion-first: link actId (assigned to memberA) to already-completed manualId -> 1 notification
    await api('PATCH', `/api/tasks/${actId}`, userA.idToken, { assigneeEmail: memberA.email });
    const cfPatch = await api('PATCH', `/api/tasks/${actId}`, userA.idToken, { prerequisiteTaskIds: [manualId] });
    assert.equal(cfPatch.status, 200);
    await assertDualCollectionParity(actId);

    const [decNotifs, actNotifs] = await Promise.all([
      db.collection('notifications').where('projectId', '==', projectId).where('taskId', '==', decId).get(),
      db.collection('notifications').where('projectId', '==', projectId).where('taskId', '==', actId).get(),
    ]);
    assert.equal(decNotifs.size, 1, 'Downstream decId receives 1 PREREQUISITE_COMPLETED notification');
    assert.equal(actNotifs.size, 1, 'Completion-first actId receives 1 PREREQUISITE_COMPLETED notification');
    console.log('✅ Scenarios C2 & D passed: Server-derived metadata, cycle rejection, deterministic barrier, delete blocker (400), and both-ordering notifications verified.');

    // G. Authentication & account isolation
    const unauth = await api('GET', `/api/projects/${projectId}/tasks`, null);
    assert.equal(unauth.status, 401);

    const bGet = await api('GET', `/api/projects/${projectId}/tasks`, userB.idToken);
    assert.equal(bGet.status, 403);
    const bPost = await api('POST', `/api/projects/${projectId}/tasks`, userB.idToken, { title: 'Intruder' });
    assert.equal(bPost.status, 403);
    const bPatch = await api('PATCH', `/api/tasks/${decId}`, userB.idToken, { title: 'Hijacked' });
    assert.equal(bPatch.status, 403);
    const bDel = await api('DELETE', `/api/tasks/${actId}`, userB.idToken);
    assert.equal(bDel.status, 403);
    console.log('✅ Scenario G passed: Unauthenticated (401) and unauthorized User B (403) requests rejected.');

    // F. Listener cleanup + deletion parity across both collections
    const delAct = await api('DELETE', `/api/tasks/${actId}`, userA.idToken);
    assert.equal(delAct.status, 200);
    await waitFor(() => !liveTasks.has(actId));
    await assertTaskDeletedFromBoth(actId);

    const countBeforeUnsub = snapshotCount;
    unsub();
    unsub = () => {};
    await api('PATCH', `/api/tasks/${decId}`, userA.idToken, { description: 'After unsubscribe' });
    const snapCountAfter = snapshotCount;
    assert.equal(snapCountAfter, countBeforeUnsub, 'Unsubscribed listener must not receive further snapshots');
    console.log('✅ Scenario F passed: Realtime deletion propagated across both collections and unsubscribed listener stopped receiving events.');
  } finally {
    unsub();
  }

  console.log('\n🎉 ALL STEP 2.4 INTEGRATED TASK & EXECUTION WORKFLOW REGRESSION TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 2.4 INTEGRATED REGRESSION FAILED:', err);
  process.exit(1);
});
