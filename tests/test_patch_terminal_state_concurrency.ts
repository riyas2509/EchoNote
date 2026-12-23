/**
 * Focused Regression Suite: Backend Terminal-State Concurrency Hardening (PATCH /api/tasks/:taskId)
 * Real Express (live server.ts) + Firebase Auth Emulator + Firestore Emulator
 *
 * Covers:
 * 1. Active task can be updated (pending -> in_progress -> completed).
 * 2. Legacy 'done' task can be reopened (done -> pending), clearing completion metadata across both mirrors.
 * 3. Superseded task is rejected (400) without mutating tasks or projectTasks.
 * 4. Cancelled task ('cancelled', 'canceled', and resolution.outcome: 'cancelled') is rejected (400).
 * 5. Concurrent cancellation cannot be overwritten by a status update (real Promise.all race + transactional retry check).
 * 6. Transaction retry / conflict behavior preserves mirror parity and rejects post-terminal-commit updates.
 * 7. Existing completion notification behavior (PREREQUISITE_COMPLETED) remains intact.
 * 8. Both storage paths (tasks-primary and projectTasks-only) behave consistently.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { executeTaskCompletionWithNotifications } from '../lib/prerequisiteCompletionService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'echonote-emulator' });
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
  console.log('Running Backend Terminal-State Concurrency Hardening Suite (Live + Emulators)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`term.owner.${ts}@echonote.local`, 'TestPass!2026', 'Term Owner');
  const member = await getEmulatorToken(`term.member.${ts}@echonote.local`, 'TestPass!2026', 'Term Member');

  for (const u of [owner, member]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u === owner ? 'Term Owner' : 'Term Member',
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_term_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'Term Org',
    ownerId: owner.uid,
    ownerEmail: owner.email,
    createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId, userId: owner.uid, email: owner.email, role: 'owner', status: 'active',
  });
  await db.collection('orgMembers').doc(`${member.uid}_${orgId}`).set({
    orgId, userId: member.uid, email: member.email, role: 'member', status: 'active',
  });

  const projectId = `proj_term_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Term Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: member.uid, userId: member.uid, email: member.email, role: 'editor', status: 'active' },
    ],
    createdAt: new Date().toISOString(),
  });

  // 1. Active task can be updated (pending -> in_progress -> completed)
  {
    const taskId = `t_active_${ts}`;
    const baseDoc = {
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'Active Task',
      status: 'pending',
      assigneeEmail: owner.email,
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    };
    await db.collection('tasks').doc(taskId).set(baseDoc);
    await db.collection('projectTasks').doc(taskId).set(baseDoc);

    const r1 = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(r1.status, 200, `Expected 200 for pending->in_progress, got ${JSON.stringify(r1.data)}`);
    assert.equal(r1.data.task.status, 'in_progress');

    const r2 = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'completed' });
    assert.equal(r2.status, 200, `Expected 200 for in_progress->completed, got ${JSON.stringify(r2.data)}`);
    assert.equal(r2.data.task.status, 'completed');
    assert.equal((await db.collection('tasks').doc(taskId).get()).data()?.status, 'completed');
    assert.equal((await db.collection('projectTasks').doc(taskId).get()).data()?.status, 'completed');
    console.log('  [PASS] 1. Active task updated cleanly across tasks & projectTasks');
  }

  // 2. Legacy 'done' task can be reopened (done -> pending)
  {
    const taskId = `t_done_${ts}`;
    const doneDoc = {
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'Legacy Done Task',
      status: 'done',
      completedAt: '2026-01-01T00:00:00.000Z',
      completedBy: owner.uid,
      resolution: { outcome: 'resolved', resolvedAt: '2026-01-01T00:00:00.000Z' },
      createdBy: owner.uid,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await db.collection('tasks').doc(taskId).set(doneDoc);
    await db.collection('projectTasks').doc(taskId).set(doneDoc);

    const r = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(r.status, 200, `Expected 200 reopening legacy done, got ${JSON.stringify(r.data)}`);
    assert.equal(r.data.task.status, 'pending');

    const tSnap = (await db.collection('tasks').doc(taskId).get()).data()!;
    const ptSnap = (await db.collection('projectTasks').doc(taskId).get()).data()!;
    assert.equal(tSnap.status, 'pending');
    assert.equal(ptSnap.status, 'pending');
    assert.equal(tSnap.completedAt, undefined);
    assert.equal(ptSnap.completedAt, undefined);
    assert.equal(tSnap.resolution, undefined);
    assert.equal(ptSnap.resolution, undefined);
    assert.equal(tSnap.activityHistory.some((a: any) => a.action === 'status_reopened'), true);
    console.log('  [PASS] 2. Legacy done task reopened & metadata cleared on both mirrors');
  }

  // 3. Superseded task is rejected (400)
  {
    const taskId = `t_sup_${ts}`;
    const supDoc = {
      id: taskId,
      projectId,
      organizationId: orgId,
      title: 'Superseded Task',
      status: 'completed',
      resolution: { outcome: 'superseded', resolvedAt: '2026-01-02T00:00:00.000Z' },
      createdBy: owner.uid,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await db.collection('tasks').doc(taskId).set(supDoc);
    await db.collection('projectTasks').doc(taskId).set(supDoc);

    const rPending = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'pending' });
    assert.equal(rPending.status, 400);
    const rComp = await api('PATCH', `/api/tasks/${taskId}`, owner.idToken, { status: 'completed' });
    assert.equal(rComp.status, 400);
    assert.equal((await db.collection('tasks').doc(taskId).get()).data()?.resolution?.outcome, 'superseded');
    assert.equal((await db.collection('projectTasks').doc(taskId).get()).data()?.resolution?.outcome, 'superseded');
    console.log('  [PASS] 3. Superseded task rejected (400) without mutating mirrors');
  }

  // 4. Cancelled task ('cancelled', 'canceled', and resolution.outcome: 'cancelled') is rejected (400)
  {
    const cases = [
      { id: `t_canc1_${ts}`, doc: { status: 'cancelled' } },
      { id: `t_canc2_${ts}`, doc: { status: 'canceled' } },
      { id: `t_canc3_${ts}`, doc: { status: 'pending', resolution: { outcome: 'cancelled' } } },
    ];
    for (const c of cases) {
      const full = {
        id: c.id,
        projectId,
        organizationId: orgId,
        title: `Cancelled ${c.id}`,
        createdBy: owner.uid,
        createdAt: new Date().toISOString(),
        ...c.doc,
      };
      await db.collection('tasks').doc(c.id).set(full);
      await db.collection('projectTasks').doc(c.id).set(full);

      const r = await api('PATCH', `/api/tasks/${c.id}`, owner.idToken, { status: 'in_progress' });
      assert.equal(r.status, 400, `Expected 400 for ${c.id}, got ${r.status}`);
      assert.equal((await db.collection('tasks').doc(c.id).get()).data()?.status, c.doc.status);
    }
    console.log('  [PASS] 4. Cancelled/canceled tasks rejected (400)');
  }

  // 5 & 6. Concurrent cancellation race & transactional retry/conflict behavior
  {
    const meetingId = `mtg_race_${ts}`;
    await db.collection('audioToText').doc(meetingId).set({
      id: meetingId,
      projectId,
      organizationId: orgId,
      fileName: 'Race Meeting',
      status: 'completed',
      userId: owner.uid,
      createdAt: new Date().toISOString(),
    });

    // Run 5 real concurrent races: continuity/resolve (cancelled) vs PATCH (pending/completed)
    for (let i = 0; i < 5; i++) {
      const raceId = `t_race_${ts}_${i}`;
      const raceDoc = {
        id: raceId,
        projectId,
        organizationId: orgId,
        title: `Race Task ${i}`,
        status: 'pending',
        sourceRecordingId: meetingId,
        createdBy: owner.uid,
        createdAt: new Date().toISOString(),
      };
      await db.collection('tasks').doc(raceId).set(raceDoc);
      await db.collection('projectTasks').doc(raceId).set(raceDoc);

      const [cancelOk, patchRes] = await Promise.all([
        db.runTransaction(async (tx: any) => {
          const tRef = db.collection('tasks').doc(raceId);
          const ptRef = db.collection('projectTasks').doc(raceId);
          await Promise.all([tx.get(tRef), tx.get(ptRef)]);
          tx.set(tRef, { status: 'cancelled', resolution: { outcome: 'cancelled', notes: 'Cancelled concurrently' } }, { merge: true });
          tx.set(ptRef, { status: 'cancelled', resolution: { outcome: 'cancelled', notes: 'Cancelled concurrently' } }, { merge: true });
          return true;
        }),
        api('PATCH', `/api/tasks/${raceId}`, owner.idToken, {
          status: i % 2 === 0 ? 'completed' : 'in_progress',
        }),
      ]);

      // Require cancellation to succeed in every race iteration
      assert.equal(cancelOk, true, `Cancellation must succeed in race ${i}`);

      const finalTask = (await db.collection('tasks').doc(raceId).get()).data()!;
      const finalProjectTask = (await db.collection('projectTasks').doc(raceId).get()).data()!;

      // Mirrors must always agree on status & resolution
      assert.equal(finalTask.status, finalProjectTask.status, 'Mirrors diverged on status in race');
      assert.equal(finalTask.resolution?.outcome, finalProjectTask.resolution?.outcome, 'Mirrors diverged on resolution in race');
      assert.equal(finalTask.status, 'cancelled', 'Final status must remain cancelled for every race outcome');
      assert.equal(finalTask.resolution?.outcome, 'cancelled', 'Final resolution must be cancelled for every race outcome');

      if (!patchRes.ok) {
        // Cancellation won: PATCH must have been rejected with 400 and not overwritten cancellation
        assert.equal(patchRes.status, 400);
      } else {
        // PATCH committed first, then cancellation transaction retried and committed on top
        assert.equal(patchRes.status, 200);
      }
    }

    // Deterministic transaction retry/conflict test on executeTaskCompletionWithNotifications:
    // Uses explicit synchronization in onTransactionReadForTest so:
    // 1. Attempt 1 reads active 'pending' state inside the Firestore transaction,
    // 2. Competing cancellation commits while Attempt 1's transaction is open,
    // 3. Firestore detects the conflict and retries Attempt 2, which re-reads 'cancelled' and throws 400.
    const retryTaskId = `t_retry_${ts}`;
    const retryDoc = {
      id: retryTaskId,
      projectId,
      organizationId: orgId,
      title: 'Retry Conflict Task',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    };
    await db.collection('tasks').doc(retryTaskId).set(retryDoc);
    await db.collection('projectTasks').doc(retryTaskId).set(retryDoc);

    const observedAttempts: Array<{ attempt: number; status: string }> = [];
    let cancellationCommitted = false;

    const compRes = await executeTaskCompletionWithNotifications(db, {
      taskId: retryTaskId,
      projectId,
      taskUpdates: { status: 'completed', updatedAt: new Date().toISOString() },
      actorUid: owner.uid,
      actorEmail: owner.email,
      actorName: 'Term Owner',
      nowIso: new Date().toISOString(),
      onTransactionReadForTest: async (attempt, currentTask) => {
        observedAttempts.push({ attempt, status: currentTask.status });
        if (attempt === 1 && !cancellationCommitted) {
          await Promise.all([
            db.collection('tasks').doc(retryTaskId).set({ status: 'cancelled', resolution: { outcome: 'cancelled' } }, { merge: true }),
            db.collection('projectTasks').doc(retryTaskId).set({ status: 'cancelled', resolution: { outcome: 'cancelled' } }, { merge: true }),
          ]);
          cancellationCommitted = true;
        }
      },
    }).then(
      () => ({ ok: true as const }),
      (err: any) => ({ ok: false as const, statusCode: err?.statusCode, message: err?.message })
    );

    assert.equal(observedAttempts.length >= 2, true, `Expected Firestore transaction retry (>=2 attempts), got ${JSON.stringify(observedAttempts)}`);
    assert.equal(observedAttempts[0].status, 'pending', 'Attempt 1 must have read active pending task before cancellation');
    assert.equal(observedAttempts[observedAttempts.length - 1].status, 'cancelled', 'Retried attempt must observe committed cancellation');
    assert.equal(compRes.ok, false, 'Retried completion must fail after cancellation commits');
    assert.equal(compRes.statusCode, 400);
    assert.equal((await db.collection('tasks').doc(retryTaskId).get()).data()?.status, 'cancelled');
    assert.equal((await db.collection('projectTasks').doc(retryTaskId).get()).data()?.status, 'cancelled');

    console.log('  [PASS] 5 & 6. Concurrent cancellation race & deterministic transaction retry preserve terminal state');
  }

  // 7. Existing completion notification behavior (PREREQUISITE_COMPLETED) remains intact
  {
    const prereqId = `t_prereq_${ts}`;
    const depId = `t_dep_${ts}`;
    const prereqDoc = {
      id: prereqId,
      projectId,
      organizationId: orgId,
      title: 'Prereq Task',
      status: 'pending',
      assigneeEmail: owner.email,
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    };
    const depDoc = {
      id: depId,
      projectId,
      organizationId: orgId,
      title: 'Dependent Task',
      status: 'pending',
      assigneeEmail: member.email,
      assigneeId: member.uid,
      prerequisiteTaskIds: [prereqId],
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    };
    await db.collection('tasks').doc(prereqId).set(prereqDoc);
    await db.collection('projectTasks').doc(prereqId).set(prereqDoc);
    await db.collection('tasks').doc(depId).set(depDoc);
    await db.collection('projectTasks').doc(depId).set(depDoc);

    const r = await api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, { status: 'completed' });
    assert.equal(r.status, 200);
    assert.equal(r.data.completionNotifications?.notificationsCreated, 1, 'Expected 1 PREREQUISITE_COMPLETED notification');
    console.log('  [PASS] 7. Completion notification (PREREQUISITE_COMPLETED) intact');
  }

  // 8. Both storage paths (tasks-only and projectTasks-only) behave consistently
  {
    // 8a. projectTasks-only terminal task rejected (400)
    const ptOnlyTermId = `t_pt_term_${ts}`;
    await db.collection('projectTasks').doc(ptOnlyTermId).set({
      id: ptOnlyTermId,
      projectId,
      organizationId: orgId,
      title: 'ProjectTasks-only Cancelled',
      status: 'cancelled',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });
    const rTerm = await api('PATCH', `/api/tasks/${ptOnlyTermId}`, owner.idToken, { status: 'pending' });
    assert.equal(rTerm.status, 400);
    assert.equal((await db.collection('tasks').doc(ptOnlyTermId).get()).exists, false);

    // 8b. projectTasks-only active task updated & backfilled to tasks
    const ptOnlyActId = `t_pt_act_${ts}`;
    await db.collection('projectTasks').doc(ptOnlyActId).set({
      id: ptOnlyActId,
      projectId,
      organizationId: orgId,
      title: 'ProjectTasks-only Active',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });
    const rAct = await api('PATCH', `/api/tasks/${ptOnlyActId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rAct.status, 200);
    assert.equal((await db.collection('tasks').doc(ptOnlyActId).get()).data()?.status, 'in_progress');
    assert.equal((await db.collection('projectTasks').doc(ptOnlyActId).get()).data()?.status, 'in_progress');

    // 8c. tasks-only active task updated & backfilled to projectTasks
    const tasksOnlyActId = `t_tasks_act_${ts}`;
    await db.collection('tasks').doc(tasksOnlyActId).set({
      id: tasksOnlyActId,
      projectId,
      organizationId: orgId,
      title: 'Tasks-only Active',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });
    const rTasksAct = await api('PATCH', `/api/tasks/${tasksOnlyActId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rTasksAct.status, 200);
    assert.equal((await db.collection('tasks').doc(tasksOnlyActId).get()).data()?.status, 'in_progress');
    assert.equal((await db.collection('projectTasks').doc(tasksOnlyActId).get()).data()?.status, 'in_progress');

    console.log('  [PASS] 8. Both storage paths (tasks-only & projectTasks-only) behave consistently');
  }

  // 9. Fail-closed project-boundary validation across every existing mirror
  {
    const mismatchId = `t_proj_mismatch_${ts}`;
    await db.collection('tasks').doc(mismatchId).set({
      id: mismatchId,
      projectId,
      organizationId: orgId,
      title: 'Primary Valid Project',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });
    await db.collection('projectTasks').doc(mismatchId).set({
      id: mismatchId,
      projectId: `other_proj_${ts}`,
      organizationId: orgId,
      title: 'Mirror Mismatched Project',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });

    const assertBothMirrorsUnchanged = async (
      taskId: string,
      beforeTasks: Record<string, any>,
      beforeProjectTasks: Record<string, any>,
      label: string
    ) => {
      const afterTasks = (await db.collection('tasks').doc(taskId).get()).data();
      const afterProjectTasks = (await db.collection('projectTasks').doc(taskId).get()).data();
      assert.deepEqual(afterTasks, beforeTasks, `${label}: tasks/${taskId} must remain completely unchanged`);
      assert.deepEqual(afterProjectTasks, beforeProjectTasks, `${label}: projectTasks/${taskId} must remain completely unchanged`);
      assert.equal(afterTasks?.projectId, beforeTasks.projectId, `${label}: tasks.projectId changed`);
      assert.equal(afterProjectTasks?.projectId, beforeProjectTasks.projectId, `${label}: projectTasks.projectId changed`);
      assert.equal(afterTasks?.status, beforeTasks.status, `${label}: tasks.status changed`);
      assert.equal(afterProjectTasks?.status, beforeProjectTasks.status, `${label}: projectTasks.status changed`);
      assert.deepEqual(afterTasks?.resolution, beforeTasks.resolution, `${label}: tasks.resolution changed`);
      assert.deepEqual(afterProjectTasks?.resolution, beforeProjectTasks.resolution, `${label}: projectTasks.resolution changed`);
    };

    const beforeMismatchTasks = (await db.collection('tasks').doc(mismatchId).get()).data()!;
    const beforeMismatchProjectTasks = (await db.collection('projectTasks').doc(mismatchId).get()).data()!;

    const rNonComp = await api('PATCH', `/api/tasks/${mismatchId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rNonComp.status, 403, `Expected 403 for mismatched mirror projectId on non-completion PATCH, got ${rNonComp.status}`);
    await assertBothMirrorsUnchanged(mismatchId, beforeMismatchTasks, beforeMismatchProjectTasks, 'mismatched mirror non-completion PATCH');

    const rComp = await api('PATCH', `/api/tasks/${mismatchId}`, owner.idToken, { status: 'completed' });
    assert.equal(rComp.status, 403, `Expected 403 for mismatched mirror projectId on completion PATCH, got ${rComp.status}`);
    await assertBothMirrorsUnchanged(mismatchId, beforeMismatchTasks, beforeMismatchProjectTasks, 'mismatched mirror completion PATCH');

    const missingMirrorProjId = `t_proj_missing_${ts}`;
    await db.collection('tasks').doc(missingMirrorProjId).set({
      id: missingMirrorProjId,
      projectId,
      organizationId: orgId,
      title: 'Primary Valid Project',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });
    await db.collection('projectTasks').doc(missingMirrorProjId).set({
      id: missingMirrorProjId,
      organizationId: orgId,
      title: 'Mirror Missing Project',
      status: 'pending',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
    });

    const beforeMissingTasks = (await db.collection('tasks').doc(missingMirrorProjId).get()).data()!;
    const beforeMissingProjectTasks = (await db.collection('projectTasks').doc(missingMirrorProjId).get()).data()!;

    const rMissingNonComp = await api('PATCH', `/api/tasks/${missingMirrorProjId}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rMissingNonComp.status, 400, `Expected 400 for missing mirror projectId, got ${rMissingNonComp.status}`);
    await assertBothMirrorsUnchanged(missingMirrorProjId, beforeMissingTasks, beforeMissingProjectTasks, 'missing mirror projectId non-completion PATCH');

    const rMissingComp = await api('PATCH', `/api/tasks/${missingMirrorProjId}`, owner.idToken, { status: 'completed' });
    assert.equal(rMissingComp.status, 400, `Expected 400 for missing mirror projectId on completion, got ${rMissingComp.status}`);
    await assertBothMirrorsUnchanged(missingMirrorProjId, beforeMissingTasks, beforeMissingProjectTasks, 'missing mirror projectId completion PATCH');

    console.log('  [PASS] 9. Fail-closed project-boundary validation enforced across every existing mirror');
  }

  console.log('\n🎉 All Backend Terminal-State Concurrency Hardening tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Backend Terminal-State Concurrency suite failed:', err);
  process.exit(1);
});
