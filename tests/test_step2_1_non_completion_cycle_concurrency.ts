/**
 * Priority 2, Step 2.1 Final Correction:
 * Transactional Cycle Validation for Non-Completion Task PATCH (Emulator)
 *
 * Exercises live Express server + Auth Emulator + Firestore Emulator to verify:
 * - Test A: Normal non-completion dependency update succeeds with tasks/projectTasks parity.
 * - Test B: Cycle rejection via non-completion PATCH returns HTTP 400 with no partial writes.
 * - Test C: Concurrent cycle introduction (both Promise.all HTTP race AND deterministic
 *           Firestore transaction-retry barrier) cannot commit a cycle and leaves no partial writes.
 * - Test D: Concurrent unrelated metadata update + prerequisite update preserves metadata,
 *           activityHistory entries, and tasks/projectTasks consistency.
 * - Test E: Missing or cross-project prerequisite via non-completion PATCH returns HTTP 400
 *           with no partial update.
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
  console.log('Running Step 2.1 Final Correction — Non-Completion Cycle Concurrency (Emulator)');
  console.log('================================================================================\n');

  const owner = await getEmulatorToken('ncc.owner@echonote.local', 'TestPass!2026', 'NCC Owner');
  const projectId = `proj_ncc_${Date.now()}`;
  const otherProjectId = `proj_ncc_other_${Date.now()}`;

  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'NCC Main Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'NCC Owner' }],
    memberIds: [owner.uid],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId,
    name: 'NCC Other Project',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'NCC Owner' }],
    memberIds: [owner.uid],
    createdAt: new Date().toISOString(),
  });

  // Test A — Normal non-completion dependency update
  {
    const t1 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test A Prereq',
      assigneeEmail: owner.email,
    });
    const t2 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test A Dependent',
      assigneeEmail: owner.email,
    });
    const t1Id = t1.data.task.id as string;
    const t2Id = t2.data.task.id as string;

    const patchRes = await api('PATCH', `/api/tasks/${t2Id}`, owner.idToken, {
      prerequisiteTaskIds: [t1Id],
    });
    assert.equal(patchRes.status, 200);

    const [tDoc, ptDoc] = await Promise.all([
      db.collection('tasks').doc(t2Id).get(),
      db.collection('projectTasks').doc(t2Id).get(),
    ]);
    assert.deepEqual(tDoc.data()?.prerequisiteTaskIds, [t1Id]);
    assert.deepEqual(ptDoc.data()?.prerequisiteTaskIds, [t1Id]);
    assert.equal(tDoc.data()?.status, 'pending');
    console.log('✅ Test A passed: Normal non-completion dependency update persisted in both collections.');
  }

  // Test B — Cycle rejection
  {
    const a = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test B Task A',
      assigneeEmail: owner.email,
    });
    const aId = a.data.task.id as string;
    const b = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test B Task B',
      assigneeEmail: owner.email,
      prerequisiteTaskIds: [aId],
    });
    const bId = b.data.task.id as string;

    const cycleRes = await api('PATCH', `/api/tasks/${aId}`, owner.idToken, {
      prerequisiteTaskIds: [bId],
    });
    assert.equal(cycleRes.status, 400);

    const [aDoc, aPtDoc] = await Promise.all([
      db.collection('tasks').doc(aId).get(),
      db.collection('projectTasks').doc(aId).get(),
    ]);
    assert.deepEqual(aDoc.data()?.prerequisiteTaskIds || [], []);
    assert.deepEqual(aPtDoc.data()?.prerequisiteTaskIds || [], []);
    console.log('✅ Test B passed: Cycle rejected (400) with zero partial writes in tasks or projectTasks.');
  }

  // Test C — Concurrent cycle introduction (HTTP race + deterministic transaction barrier)
  {
    // C1: HTTP Promise.all race between A->B and B->A
    const a = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test C1 Task A',
      assigneeEmail: owner.email,
    });
    const b = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test C1 Task B',
      assigneeEmail: owner.email,
    });
    const aId = a.data.task.id as string;
    const bId = b.data.task.id as string;

    const [rA, rB] = await Promise.all([
      api('PATCH', `/api/tasks/${aId}`, owner.idToken, { prerequisiteTaskIds: [bId] }),
      api('PATCH', `/api/tasks/${bId}`, owner.idToken, { prerequisiteTaskIds: [aId] }),
    ]);

    assert.ok(!(rA.ok && rB.ok), 'Both concurrent cycle-introducing PATCHes must not succeed');

    const [aDoc, aPtDoc, bDoc, bPtDoc] = await Promise.all([
      db.collection('tasks').doc(aId).get(),
      db.collection('projectTasks').doc(aId).get(),
      db.collection('tasks').doc(bId).get(),
      db.collection('projectTasks').doc(bId).get(),
    ]);
    const aPrereqs = aDoc.data()?.prerequisiteTaskIds || [];
    const bPrereqs = bDoc.data()?.prerequisiteTaskIds || [];
    assert.ok(!(aPrereqs.includes(bId) && bPrereqs.includes(aId)), 'Final tasks graph must be acyclic');
    assert.deepEqual(aPtDoc.data()?.prerequisiteTaskIds || [], aPrereqs, 'tasks and projectTasks parity for A');
    assert.deepEqual(bPtDoc.data()?.prerequisiteTaskIds || [], bPrereqs, 'tasks and projectTasks parity for B');

    // C2: Deterministic transaction-retry barrier
    const x = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test C2 Barrier X',
      assigneeEmail: owner.email,
    });
    const y = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test C2 Barrier Y',
      assigneeEmail: owner.email,
    });
    const xId = x.data.task.id as string;
    const yId = y.data.task.id as string;

    let injected = false;
    let attempts = 0;

    await assert.rejects(
      () =>
        db.runTransaction(async (tx: any) => {
          attempts++;
          await tx.get(db.collection('tasks').doc(xId));
          const validated = await validateTaskPrerequisitesInTransaction(db, tx, {
            taskId: xId,
            projectId,
            prerequisiteTaskIds: [yId],
          });

          if (!injected) {
            injected = true;
            // Concurrently commit Y -> X outside tx before tx commits, forcing Firestore retry
            await Promise.all([
              db.collection('tasks').doc(yId).update({ prerequisiteTaskIds: [xId] }),
              db.collection('projectTasks').doc(yId).update({ prerequisiteTaskIds: [xId] }),
            ]);
          }

          tx.set(db.collection('tasks').doc(xId), { prerequisiteTaskIds: validated.normalizedPrereqIds }, { merge: true });
          tx.set(db.collection('projectTasks').doc(xId), { prerequisiteTaskIds: validated.normalizedPrereqIds }, { merge: true });
        }),
      (err: any) => err?.statusCode === 400 && /cycle/i.test(err?.message || '')
    );

    assert.ok(attempts >= 2, `Expected Firestore transaction retry (attempts=${attempts})`);
    const [xDoc, xPtDoc] = await Promise.all([
      db.collection('tasks').doc(xId).get(),
      db.collection('projectTasks').doc(xId).get(),
    ]);
    assert.deepEqual(xDoc.data()?.prerequisiteTaskIds || [], [], 'Rejected barrier tx must leave X tasks unchanged');
    assert.deepEqual(xPtDoc.data()?.prerequisiteTaskIds || [], [], 'Rejected barrier tx must leave X projectTasks unchanged');
    console.log('✅ Test C passed: Concurrent cycle introduction (HTTP race & deterministic barrier) prevented.');
  }

  // Test D — Concurrent unrelated task update + prerequisite update
  {
    const p = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test D Prereq',
      assigneeEmail: owner.email,
    });
    const t = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test D Target',
      assigneeEmail: owner.email,
      priority: 'low',
    });
    const pId = p.data.task.id as string;
    const tId = t.data.task.id as string;

    const [rMeta, rDep] = await Promise.all([
      api('PATCH', `/api/tasks/${tId}`, owner.idToken, { priority: 'high', dueDate: '2027-01-15' }),
      api('PATCH', `/api/tasks/${tId}`, owner.idToken, { prerequisiteTaskIds: [pId] }),
    ]);
    assert.equal(rMeta.status, 200);
    assert.equal(rDep.status, 200);

    const [tDoc, ptDoc] = await Promise.all([
      db.collection('tasks').doc(tId).get(),
      db.collection('projectTasks').doc(tId).get(),
    ]);
    assert.equal(tDoc.data()?.priority, 'high', 'Metadata update must not be lost');
    assert.equal(ptDoc.data()?.priority, 'high');
    assert.ok(String(tDoc.data()?.dueDate || '').startsWith('2027-01-15'), 'dueDate update must not be lost');
    assert.deepEqual(tDoc.data()?.prerequisiteTaskIds, [pId], 'Prerequisite update must not be lost');
    assert.deepEqual(ptDoc.data()?.prerequisiteTaskIds, [pId]);

    const actions = (tDoc.data()?.activityHistory || []).map((a: any) => a.action);
    assert.ok(actions.includes('due_date_set'), 'due_date_set activity must be preserved');
    assert.ok(actions.includes('dependencies_updated'), 'dependencies_updated activity must be preserved');
    console.log('✅ Test D passed: Concurrent metadata & prerequisite updates both survived with activityHistory & parity.');
  }

  // Test E — Invalid prerequisite (missing & cross-project)
  {
    const otherTask = await api('POST', `/api/projects/${otherProjectId}/tasks`, owner.idToken, {
      title: 'Other Project Task',
      assigneeEmail: owner.email,
    });
    const otherTaskId = otherTask.data.task.id as string;

    const target = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Test E Target',
      assigneeEmail: owner.email,
    });
    const targetId = target.data.task.id as string;

    const missingRes = await api('PATCH', `/api/tasks/${targetId}`, owner.idToken, {
      prerequisiteTaskIds: ['missing_task_id_999'],
    });
    assert.equal(missingRes.status, 400);

    const crossRes = await api('PATCH', `/api/tasks/${targetId}`, owner.idToken, {
      prerequisiteTaskIds: [otherTaskId],
    });
    assert.equal(crossRes.status, 400);

    const [tDoc, ptDoc] = await Promise.all([
      db.collection('tasks').doc(targetId).get(),
      db.collection('projectTasks').doc(targetId).get(),
    ]);
    assert.deepEqual(tDoc.data()?.prerequisiteTaskIds || [], []);
    assert.deepEqual(ptDoc.data()?.prerequisiteTaskIds || [], []);
    console.log('✅ Test E passed: Missing & cross-project prerequisites rejected (400) with zero partial update.');
  }

  console.log('\n🎉 ALL STEP 2.1 NON-COMPLETION CYCLE CONCURRENCY TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ NON-COMPLETION CYCLE CONCURRENCY TEST FAILED:', err);
  process.exit(1);
});
