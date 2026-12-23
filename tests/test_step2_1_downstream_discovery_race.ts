/**
 * Priority 2, Step 2.1 Final Verification — Downstream Task Discovery Race Suite (Emulator)
 *
 * Exercises concurrent task creation, concurrent dependency assignment, and prerequisite completion
 * against the real Express server + Auth Emulator + Firestore Emulator to verify:
 * 1. Concurrent task creation with prerequisiteTaskIds while prerequisite completes.
 * 2. Concurrent dependency assignment (PATCH prerequisiteTaskIds) while prerequisite completes.
 * 3. Deterministic barrier proving transaction.get(downstreamQuery) catches newly committed dependents.
 * 4. Existing downstream tasks receive PREREQUISITE_COMPLETED notifications.
 * 5. Retrying completion does not duplicate notifications.
 * 6. tasks and projectTasks remain consistent with zero duplicate notifications.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { executeTaskCompletionWithNotifications } from '../lib/prerequisiteCompletionService.ts';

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
  console.log('Running Step 2.1 — Downstream Task Discovery Race Suite (Emulator)');
  console.log('================================================================================\n');

  const owner = await getEmulatorToken('race.owner@echonote.local', 'TestPass!2026', 'Race Owner');
  const member = await getEmulatorToken('race.member@echonote.local', 'TestPass!2026', 'Race Member');

  const projectId = `proj_race_${Date.now()}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Race Verification Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'Race Owner' },
      { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', displayName: 'Race Member' },
    ],
    memberIds: [owner.uid, member.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${member.uid}_${projectId}`).set({
    userId: member.uid,
    projectId,
    email: member.email,
    role: 'editor',
    displayName: 'Race Member',
  });

  // -------------------------------------------------------------------------
  // Test 1: Concurrent task creation with prerequisite while prerequisite completes
  // -------------------------------------------------------------------------
  {
    const prereqRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Race Prereq A',
      assigneeEmail: owner.email,
    });
    assert.equal(prereqRes.status, 201);
    const prereqId = prereqRes.data.task.id as string;

    const [createDownstreamRes, completePrereqRes] = await Promise.all([
      api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
        title: 'Concurrent Created Downstream',
        assigneeEmail: member.email,
        prerequisiteTaskIds: [prereqId],
      }),
      api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, {
        status: 'completed',
      }),
    ]);

    assert.equal(createDownstreamRes.status, 201);
    assert.equal(completePrereqRes.status, 200);
    assert.equal(completePrereqRes.data.task.status, 'completed');
    assert.ok(completePrereqRes.data.task.completedAt);

    const downstreamId = createDownstreamRes.data.task.id as string;
    const [tSnap, ptSnap] = await Promise.all([
      db.collection('tasks').doc(downstreamId).get(),
      db.collection('projectTasks').doc(downstreamId).get(),
    ]);
    assert.equal(tSnap.exists, true);
    assert.equal(ptSnap.exists, true);
    assert.deepEqual(tSnap.data()?.prerequisiteTaskIds, [prereqId]);
    assert.deepEqual(ptSnap.data()?.prerequisiteTaskIds, [prereqId]);
    console.log('✅ Test 1 passed: Concurrent task creation & prerequisite completion serialized cleanly with tasks/projectTasks parity.');
  }

  // -------------------------------------------------------------------------
  // Test 2: Concurrent dependency assignment (PATCH prerequisiteTaskIds) while prerequisite completes
  // -------------------------------------------------------------------------
  {
    const prereqRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Race Prereq B',
      assigneeEmail: owner.email,
    });
    const existingRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Existing Task B',
      assigneeEmail: member.email,
    });
    assert.equal(prereqRes.status, 201);
    assert.equal(existingRes.status, 201);
    const prereqId = prereqRes.data.task.id as string;
    const existingId = existingRes.data.task.id as string;

    const [assignDepRes, completeRes] = await Promise.all([
      api('PATCH', `/api/tasks/${existingId}`, owner.idToken, {
        prerequisiteTaskIds: [prereqId],
      }),
      api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, {
        status: 'completed',
      }),
    ]);

    assert.equal(assignDepRes.status, 200);
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.data.task.status, 'completed');

    const [tSnap, ptSnap] = await Promise.all([
      db.collection('tasks').doc(existingId).get(),
      db.collection('projectTasks').doc(existingId).get(),
    ]);
    assert.deepEqual(tSnap.data()?.prerequisiteTaskIds, [prereqId]);
    assert.deepEqual(ptSnap.data()?.prerequisiteTaskIds, [prereqId]);
    console.log('✅ Test 2 passed: Concurrent dependency assignment & prerequisite completion serialized cleanly.');
  }

  // -------------------------------------------------------------------------
  // Test 3: Deterministic barrier — transaction.get(downstreamQuery) catches dependent
  //         committed during an in-flight completion transaction (via Firestore transaction retry)
  // -------------------------------------------------------------------------
  {
    const prereqRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Barrier Prereq C',
      assigneeEmail: owner.email,
    });
    assert.equal(prereqRes.status, 201);
    const prereqId = prereqRes.data.task.id as string;

    // Create a downstream task without prerequisite first
    const depRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Barrier Dependent C',
      assigneeEmail: member.email,
    });
    assert.equal(depRes.status, 201);
    const depId = depRes.data.task.id as string;

    // Inject a deterministic barrier: intercept the first transaction.get on tasks/{prereqId}
    // by updating depId's prerequisiteTaskIds while executeTaskCompletionWithNotifications is running.
    let barrierTriggered = false;
    const origRunTxn = db.runTransaction.bind(db);
    db.runTransaction = async (fn: any, ...rest: any[]) => {
      return origRunTxn(async (tx: any) => {
        const res = await fn(tx);
        if (!barrierTriggered) {
          barrierTriggered = true;
          // Mutate prereqId? No — mutate depId BEFORE commit so transaction.get(downstreamQuery)
          // would see a stale set unless Firestore retries; even better, mutate prereqId's updatedAt
          // concurrently after depId is updated so the completion transaction MUST retry and re-query!
          await db.collection('tasks').doc(depId).update({ prerequisiteTaskIds: [prereqId] });
          await db.collection('tasks').doc(prereqId).update({ description: 'concurrent touch' });
        }
        return res;
      }, ...rest);
    };

    let completionResult: any;
    try {
      completionResult = await executeTaskCompletionWithNotifications(db, {
        taskId: prereqId,
        projectId,
        taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
        actorUid: owner.uid,
        actorEmail: owner.email,
        actorName: 'Race Owner',
        nowIso: new Date().toISOString(),
      });
    } finally {
      db.runTransaction = origRunTxn;
    }

    assert.equal(completionResult.transitioned, true);
    assert.equal(
      completionResult.notificationsCreated,
      1,
      'Retried completion transaction must discover the concurrently linked dependent task and create 1 notification'
    );

    // Retry completion -> 0 duplicate notifications
    const retryResult = await executeTaskCompletionWithNotifications(db, {
      taskId: prereqId,
      projectId,
      taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
      actorUid: owner.uid,
      actorEmail: owner.email,
      actorName: 'Race Owner',
      nowIso: new Date().toISOString(),
    });
    assert.equal(retryResult.transitioned, false);
    assert.equal(retryResult.notificationsCreated, 0, 'Retry must create 0 duplicate notifications');

    const notifSnap = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', depId)
      .get();
    assert.equal(notifSnap.size, 1, 'Exactly 1 PREREQUISITE_COMPLETED notification persisted for Barrier Dependent C');
    console.log('✅ Test 3 passed: Deterministic transaction-retry barrier discovered concurrently linked dependent task with zero duplicates.');
  }

  // -------------------------------------------------------------------------
  // Test 4: Existing downstream task receives notification + tasks/projectTasks parity
  // -------------------------------------------------------------------------
  {
    const prereqRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Existing Prereq D',
      assigneeEmail: owner.email,
    });
    const prereqId = prereqRes.data.task.id as string;

    const downRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Existing Downstream D',
      assigneeEmail: member.email,
      prerequisiteTaskIds: [prereqId],
    });
    const downId = downRes.data.task.id as string;

    const compRes = await api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, { status: 'completed' });
    assert.equal(compRes.status, 200);
    assert.equal(compRes.data.completionNotifications?.notificationsCreated, 1);

    const [tDoc, ptDoc] = await Promise.all([
      db.collection('tasks').doc(prereqId).get(),
      db.collection('projectTasks').doc(prereqId).get(),
    ]);
    assert.equal(tDoc.data()?.status, 'completed');
    assert.equal(ptDoc.data()?.status, 'completed');
    assert.equal(tDoc.data()?.completedAt, ptDoc.data()?.completedAt);
    assert.equal(tDoc.data()?.completedBy, ptDoc.data()?.completedBy);

    const notifSnap = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', downId)
      .get();
    assert.equal(notifSnap.size, 1);
    console.log('✅ Test 4 passed: Existing downstream task notified and tasks/projectTasks consistent.');
  }

  console.log('\n🎉 ALL DOWNSTREAM TASK DISCOVERY RACE TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ RACE TEST FAILED:', err);
  process.exit(1);
});
