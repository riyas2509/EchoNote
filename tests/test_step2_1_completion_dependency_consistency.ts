/**
 * Priority 2, Step 2.1 Final Consistency Hardening:
 * Completion + Prerequisite PATCH Consistency Suite (Emulator)
 *
 * Exercises live Express server + Auth Emulator + Firestore Emulator to verify:
 * 1. PATCH completes a task while adding a valid prerequisite -> tasks & projectTasks have dependency + completion metadata, 0 completion-first notifs for self.
 * 2. PATCH completes a task while adding a missing prerequisite -> rejected (400), no partial update.
 * 3. PATCH completes a task while adding a cross-project prerequisite -> rejected (400), no partial update.
 * 4. PATCH completes a task while adding itself as a prerequisite -> rejected (400), no partial update.
 * 5. PATCH completes a task while introducing a dependency cycle -> rejected (400), no partial update.
 * 6. Concurrent prerequisite modification/cycle + completion -> transaction retries or rejects safely without invalid state.
 * 7. Downstream notification behaviour remains unchanged when completing task also adds a valid prerequisite.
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

async function assertUnchangedTask(taskId: string, expectedStatus: string, expectedPrereqs: string[]) {
  const [tDoc, ptDoc] = await Promise.all([
    db.collection('tasks').doc(taskId).get(),
    db.collection('projectTasks').doc(taskId).get(),
  ]);
  assert.equal(tDoc.exists && ptDoc.exists, true, 'Both tasks and projectTasks must exist');
  assert.equal(tDoc.data()?.status, expectedStatus, 'tasks.status must remain unchanged');
  assert.equal(ptDoc.data()?.status, expectedStatus, 'projectTasks.status must remain unchanged');
  assert.deepEqual(tDoc.data()?.prerequisiteTaskIds || [], expectedPrereqs, 'tasks.prerequisiteTaskIds must remain unchanged');
  assert.deepEqual(ptDoc.data()?.prerequisiteTaskIds || [], expectedPrereqs, 'projectTasks.prerequisiteTaskIds must remain unchanged');
  assert.equal(tDoc.data()?.completedAt, undefined, 'tasks.completedAt must not be set');
  assert.equal(ptDoc.data()?.completedAt, undefined, 'projectTasks.completedAt must not be set');
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 2.1 Final Hardening — Completion + Dependency Consistency (Emulator)');
  console.log('================================================================================\n');

  const owner = await getEmulatorToken('cdc.owner@echonote.local', 'TestPass!2026', 'CDC Owner');
  const member = await getEmulatorToken('cdc.member@echonote.local', 'TestPass!2026', 'CDC Member');

  const projectId = `proj_cdc_${Date.now()}`;
  const otherProjectId = `proj_cdc_other_${Date.now()}`;

  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'CDC Main Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'CDC Owner' },
      { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', displayName: 'CDC Member' },
    ],
    memberIds: [owner.uid, member.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId,
    name: 'CDC Other Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'CDC Owner' }],
    memberIds: [owner.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${member.uid}_${projectId}`).set({
    userId: member.uid,
    projectId,
    email: member.email,
    role: 'editor',
    displayName: 'CDC Member',
  });

  // 1 & 7. PATCH completes task while adding a valid completed prerequisite + downstream task exists
  {
    const upstream = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Upstream Completed Prereq',
      assigneeEmail: owner.email,
    });
    const upstreamId = upstream.data.task.id as string;
    await api('PATCH', `/api/tasks/${upstreamId}`, owner.idToken, { status: 'completed' });

    const middle = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Middle Task',
      assigneeEmail: member.email,
    });
    const middleId = middle.data.task.id as string;

    const downstream = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Downstream Task',
      assigneeEmail: member.email,
      prerequisiteTaskIds: [middleId],
    });
    const downstreamId = downstream.data.task.id as string;

    const res = await api('PATCH', `/api/tasks/${middleId}`, owner.idToken, {
      status: 'completed',
      prerequisiteTaskIds: [upstreamId],
    });
    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.data)}`);

    const [tDoc, ptDoc] = await Promise.all([
      db.collection('tasks').doc(middleId).get(),
      db.collection('projectTasks').doc(middleId).get(),
    ]);
    assert.equal(tDoc.data()?.status, 'completed');
    assert.equal(ptDoc.data()?.status, 'completed');
    assert.deepEqual(tDoc.data()?.prerequisiteTaskIds, [upstreamId]);
    assert.deepEqual(ptDoc.data()?.prerequisiteTaskIds, [upstreamId]);
    assert.ok(tDoc.data()?.completedAt && ptDoc.data()?.completedAt, 'completedAt must be persisted in both collections');
    assert.equal(tDoc.data()?.completedBy, owner.uid);
    assert.equal(ptDoc.data()?.completedBy, owner.uid);

    // No completion-first notification for middleId itself (since it is being completed)
    const selfNotifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', middleId)
      .get();
    assert.equal(selfNotifs.size, 0, 'Completed task must not receive completion-first notification');

    // Downstream task MUST still receive PREREQUISITE_COMPLETED notification
    const downNotifs = await db.collection('notifications')
      .where('projectId', '==', projectId)
      .where('taskId', '==', downstreamId)
      .get();
    assert.equal(downNotifs.size, 1, 'Downstream task must still receive PREREQUISITE_COMPLETED notification');
    console.log('✅ Test 1 & 7 passed: Valid prerequisite + completion persisted in both collections, downstream notified, self not notified.');
  }

  // 2. PATCH completes task while adding a missing prerequisite -> 400, no partial update
  {
    const t = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Task Missing Prereq',
      assigneeEmail: owner.email,
    });
    const tId = t.data.task.id as string;

    const res = await api('PATCH', `/api/tasks/${tId}`, owner.idToken, {
      status: 'completed',
      prerequisiteTaskIds: ['nonexistent_prereq_999'],
    });
    assert.equal(res.status, 400);
    await assertUnchangedTask(tId, 'pending', []);
    console.log('✅ Test 2 passed: Missing prerequisite + completion rejected (400) with zero partial update.');
  }

  // 3. PATCH completes task while adding a cross-project prerequisite -> 400, no partial update
  {
    const otherTask = await api('POST', `/api/projects/${otherProjectId}/tasks`, owner.idToken, {
      title: 'Other Project Task',
      assigneeEmail: owner.email,
    });
    const otherTaskId = otherTask.data.task.id as string;

    const t = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Task Cross Project Prereq',
      assigneeEmail: owner.email,
    });
    const tId = t.data.task.id as string;

    const res = await api('PATCH', `/api/tasks/${tId}`, owner.idToken, {
      status: 'completed',
      prerequisiteTaskIds: [otherTaskId],
    });
    assert.equal(res.status, 400);
    await assertUnchangedTask(tId, 'pending', []);
    console.log('✅ Test 3 passed: Cross-project prerequisite + completion rejected (400) with zero partial update.');
  }

  // 4. PATCH completes task while adding itself as a prerequisite -> 400, no partial update
  {
    const t = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Task Self Prereq',
      assigneeEmail: owner.email,
    });
    const tId = t.data.task.id as string;

    const res = await api('PATCH', `/api/tasks/${tId}`, owner.idToken, {
      status: 'completed',
      prerequisiteTaskIds: [tId],
    });
    assert.equal(res.status, 400);
    await assertUnchangedTask(tId, 'pending', []);
    console.log('✅ Test 4 passed: Self-prerequisite + completion rejected (400) with zero partial update.');
  }

  // 5. PATCH completes task while introducing a dependency cycle -> 400, no partial update
  {
    const a = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Cycle Node A',
      assigneeEmail: owner.email,
    });
    const aId = a.data.task.id as string;

    const b = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Cycle Node B',
      assigneeEmail: owner.email,
      prerequisiteTaskIds: [aId],
    });
    const bId = b.data.task.id as string;

    // A -> B exists; now try to complete A while adding B as prerequisite of A (A <-> B cycle)
    const res = await api('PATCH', `/api/tasks/${aId}`, owner.idToken, {
      status: 'completed',
      prerequisiteTaskIds: [bId],
    });
    assert.equal(res.status, 400);
    await assertUnchangedTask(aId, 'pending', []);
    console.log('✅ Test 5 passed: Cycle-introducing prerequisite + completion rejected (400) with zero partial update.');
  }

  // 6. Concurrent prerequisite modification (reverse dependency added concurrently) + completion
  {
    const x = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Concurrent X',
      assigneeEmail: owner.email,
    });
    const y = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Concurrent Y',
      assigneeEmail: owner.email,
    });
    const xId = x.data.task.id as string;
    const yId = y.data.task.id as string;

    // Concurrently: (1) Y adds X as prerequisite, (2) X completes while adding Y as prerequisite
    const [r1, r2] = await Promise.all([
      api('PATCH', `/api/tasks/${yId}`, owner.idToken, { prerequisiteTaskIds: [xId] }),
      api('PATCH', `/api/tasks/${xId}`, owner.idToken, { status: 'completed', prerequisiteTaskIds: [yId] }),
    ]);

    // At most one can succeed; never both (no cycle committed!)
    assert.ok(!(r1.ok && r2.ok), 'Concurrent cycle introduction must not allow both updates to commit');

    const [xDoc, yDoc] = await Promise.all([
      db.collection('tasks').doc(xId).get(),
      db.collection('tasks').doc(yId).get(),
    ]);
    const xPrereqs = xDoc.data()?.prerequisiteTaskIds || [];
    const yPrereqs = yDoc.data()?.prerequisiteTaskIds || [];
    assert.ok(!(xPrereqs.includes(yId) && yPrereqs.includes(xId)), 'Persisted graph must never contain an X <-> Y cycle');

    // Direct service-level transactional check: if Y is deleted, executeTaskCompletionWithNotifications rejects cleanly
    const z = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Direct Service Z',
      assigneeEmail: owner.email,
    });
    const zId = z.data.task.id as string;
    await assert.rejects(
      () =>
        executeTaskCompletionWithNotifications(db, {
          taskId: zId,
          projectId,
          taskUpdates: { status: 'completed', prerequisiteTaskIds: ['deleted_in_tx_999'] },
          actorUid: owner.uid,
          actorEmail: owner.email,
          actorName: 'CDC Owner',
          nowIso: new Date().toISOString(),
        }),
      (err: any) => err?.statusCode === 400
    );
    await assertUnchangedTask(zId, 'pending', []);
    console.log('✅ Test 6 passed: Concurrent cycle / missing prerequisite inside completion transaction serialized or rejected safely.');
  }

  console.log('\n🎉 ALL STEP 2.1 COMPLETION-DEPENDENCY CONSISTENCY EMULATOR TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ COMPLETION-DEPENDENCY CONSISTENCY TEST FAILED:', err);
  process.exit(1);
});
