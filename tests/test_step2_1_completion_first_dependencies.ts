/**
 * Priority 2, Step 2.1 Follow-up: Completion-First Dependency Notification Suite (Emulator)
 *
 * Exercises live Express server + Auth Emulator + Firestore Emulator to verify:
 * 1. Completion commits first, followed by POST creating dependent task -> exactly 1 notification.
 * 2. Completion commits first, followed by PATCH adding completed prerequisite -> exactly 1 notification.
 * 3. Multiple prerequisites (1 completed, 1 incomplete) -> notification only for completed prerequisite.
 * 4. Repeated PATCH with unchanged prerequisiteTaskIds -> 0 duplicate notifications.
 * 5. Concurrent POST (with prerequisite) + PATCH (completion) -> exactly 1 notification in either serialization order.
 * 6. Meeting sync-execution creating a task referencing a completed prerequisite -> 1 notification.
 * 7. tasks and projectTasks remain consistent.
 * 8. Actor self-notification suppression and unassigned recipient handling -> 0 notifications.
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

async function api(method: string, urlPath: string, token: string, body?: any) {
  const res = await fetch(`http://localhost:3000${urlPath}`, {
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
  console.log('Running Step 2.1 Follow-up — Completion-First Dependencies Suite (Emulator)');
  console.log('================================================================================\n');

  const owner = await getEmulatorToken('cf.owner@echonote.local', 'TestPass!2026', 'CF Owner');
  const member = await getEmulatorToken('cf.member@echonote.local', 'TestPass!2026', 'CF Member');

  const projectId = `proj_cf_${Date.now()}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Completion-First Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'CF Owner' },
      { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', displayName: 'CF Member' },
    ],
    memberIds: [owner.uid, member.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${member.uid}_${projectId}`).set({
    userId: member.uid,
    projectId,
    email: member.email,
    role: 'editor',
    displayName: 'CF Member',
  });

  // 1. Completion commits first, followed by POST creating dependent task
  {
    const p1 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Prereq 1 (Completed First)',
      assigneeEmail: owner.email,
    });
    assert.equal(p1.status, 201);
    const p1Id = p1.data.task.id as string;

    const comp1 = await api('PATCH', `/api/tasks/${p1Id}`, owner.idToken, { status: 'completed' });
    assert.equal(comp1.status, 200);

    const dep1 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Dependent 1 (Created After Completion)',
      assigneeEmail: member.email,
      prerequisiteTaskIds: [p1Id],
    });
    assert.equal(dep1.status, 201);
    const dep1Id = dep1.data.task.id as string;

    const notifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', dep1Id)
      .get();
    assert.equal(notifs.size, 1, 'Expected 1 PREREQUISITE_COMPLETED notification on POST');
    const n = notifs.docs[0].data();
    assert.equal(n.type, 'PREREQUISITE_COMPLETED');
    assert.equal(n.recipientUserId, member.uid);
    assert.equal(n.metadata?.prerequisiteTaskId, p1Id);
    assert.equal(n.metadata?.affectedTaskId, dep1Id);

    const [tDoc, ptDoc] = await Promise.all([
      db.collection('tasks').doc(dep1Id).get(),
      db.collection('projectTasks').doc(dep1Id).get(),
    ]);
    assert.equal(tDoc.exists && ptDoc.exists, true);
    assert.deepEqual(tDoc.data()?.prerequisiteTaskIds, [p1Id]);
    assert.deepEqual(ptDoc.data()?.prerequisiteTaskIds, [p1Id]);
    console.log('✅ Test 1 passed: Completion-first POST generated 1 notification and maintained tasks/projectTasks parity.');
  }

  // 2, 3 & 4. Multiple prerequisites (1 completed, 1 incomplete) + PATCH + repeated PATCH idempotency
  {
    const pDone = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Done Prereq',
      assigneeEmail: owner.email,
    });
    const pOpen = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Open Prereq',
      assigneeEmail: owner.email,
    });
    const existingDep = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Existing Task for PATCH',
      assigneeEmail: member.email,
    });
    const pDoneId = pDone.data.task.id as string;
    const pOpenId = pOpen.data.task.id as string;
    const existingDepId = existingDep.data.task.id as string;

    await api('PATCH', `/api/tasks/${pDoneId}`, owner.idToken, { status: 'completed' });

    // PATCH adding both pDoneId and pOpenId
    const patch1 = await api('PATCH', `/api/tasks/${existingDepId}`, owner.idToken, {
      prerequisiteTaskIds: [pDoneId, pOpenId],
    });
    assert.equal(patch1.status, 200);

    let notifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', existingDepId)
      .get();
    assert.equal(notifs.size, 1, 'Only completed prerequisite generates notification');
    assert.equal(notifs.docs[0].data().metadata?.prerequisiteTaskId, pDoneId);

    // Repeated PATCH with unchanged prerequisiteTaskIds -> 0 duplicates
    const patch2 = await api('PATCH', `/api/tasks/${existingDepId}`, owner.idToken, {
      prerequisiteTaskIds: [pDoneId, pOpenId],
      priority: 'high',
    });
    assert.equal(patch2.status, 200);

    notifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', existingDepId)
      .get();
    assert.equal(notifs.size, 1, 'Repeated PATCH with unchanged prerequisites creates 0 duplicate notifications');
    console.log('✅ Tests 2, 3 & 4 passed: PATCH notified only for completed prerequisite and stayed idempotent on repeat.');
  }

  // 5. Concurrent POST (with prerequisite) + PATCH (completion) -> ALWAYS exactly 1 notification
  {
    const pConc = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Concurrent Prereq',
      assigneeEmail: owner.email,
    });
    const pConcId = pConc.data.task.id as string;

    const [postDepRes, compRes] = await Promise.all([
      api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
        title: 'Concurrent Dependent',
        assigneeEmail: member.email,
        prerequisiteTaskIds: [pConcId],
      }),
      api('PATCH', `/api/tasks/${pConcId}`, owner.idToken, {
        status: 'completed',
      }),
    ]);

    assert.equal(postDepRes.status, 201);
    assert.equal(compRes.status, 200);
    const concDepId = postDepRes.data.task.id as string;

    const notifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', concDepId)
      .get();
    assert.equal(notifs.size, 1, 'Concurrent POST + completion must produce exactly 1 notification in either order');
    assert.equal(notifs.docs[0].data().recipientUserId, member.uid);
    console.log('✅ Test 5 passed: Concurrent POST + completion produced exactly 1 notification.');
  }

  // 6. Meeting sync-execution creating a task referencing an already-completed prerequisite
  {
    const pSync = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Pre-completed Sync Prereq',
      assigneeEmail: owner.email,
    });
    const pSyncId = pSync.data.task.id as string;
    await api('PATCH', `/api/tasks/${pSyncId}`, owner.idToken, { status: 'completed' });

    const meetingId = `rec_sync_${Date.now()}`;
    await db.collection('recordings').doc(meetingId).set({
      id: meetingId,
      userId: owner.uid,
      projectId,
      projectIds: [projectId],
      fileName: 'Sync Completion-First Meeting.mp3',
      unifiedIntelligence: {
        tasks: [
          {
            id: 'act_cf_1',
            title: 'Synced Dependent Action',
            assignee: member.email,
            prerequisiteTaskIds: [pSyncId],
          },
        ],
      },
      createdAt: new Date().toISOString(),
    });

    const syncRes = await api('POST', `/api/projects/${projectId}/meetings/${meetingId}/sync-execution`, owner.idToken, {
      syncDecisions: false,
      syncActionItems: true,
    });
    assert.equal(syncRes.status, 201, `Expected 201, got ${syncRes.status}: ${JSON.stringify(syncRes.data)}`);
    const syncedTaskId = syncRes.data.tasks[0].taskId as string;

    const notifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', syncedTaskId)
      .get();
    assert.equal(notifs.size, 1, 'Meeting sync-execution referencing completed prerequisite must create 1 notification');
    assert.equal(notifs.docs[0].data().recipientUserId, member.uid);
    console.log('✅ Test 6 passed: Meeting sync-execution referencing completed prerequisite generated 1 notification.');
  }

  // 8. Actor self-notification suppression & unassigned recipient handling
  {
    const pSelf = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Self Suppress Prereq',
      assigneeEmail: member.email,
    });
    const pSelfId = pSelf.data.task.id as string;
    await api('PATCH', `/api/tasks/${pSelfId}`, owner.idToken, { status: 'completed' });

    // Owner creates task assigned to Owner (self-notification suppressed)
    const selfDep = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Owner Self Assigned Dependent',
      assigneeEmail: owner.email,
      prerequisiteTaskIds: [pSelfId],
    });
    assert.equal(selfDep.status, 201);

    // Owner creates unassigned task (no recipient -> 0 notifications)
    const unassDep = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Unassigned Dependent',
      prerequisiteTaskIds: [pSelfId],
    });
    assert.equal(unassDep.status, 201);

    const selfNotifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', selfDep.data.task.id)
      .get();
    const unassNotifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', unassDep.data.task.id)
      .get();
    assert.equal(selfNotifs.size, 0, 'Self-notification must be suppressed');
    assert.equal(unassNotifs.size, 0, 'Unassigned task must not create notification');
    console.log('✅ Test 8 passed: Actor self-notification suppression and unassigned handling verified.');
  }

  console.log('\n🎉 ALL COMPLETION-FIRST DEPENDENCY EMULATOR TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ COMPLETION-FIRST TEST FAILED:', err);
  process.exit(1);
});
