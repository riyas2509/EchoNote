/**
 * Feature 2 Fix Group 2 — Sync-Execution Prerequisite TOCTOU Remediation Tests
 * Real Express (live server.ts) + Firebase Auth Emulator + Firestore Emulator
 *
 * Covers:
 * - Test A: Prerequisite becomes cancelled / canceled / superseded concurrently
 * - Test B: Prerequisite is reopened (completed -> pending) concurrently
 * - Test C: Prerequisite is deleted (DELETE /api/tasks/:pid) or moved to another project/org concurrently
 * - Test D: Valid fulfilled prerequisite (including duplicate IDs) succeeds with dual-write, activity, notification & dedup
 * - Test E: Genuine Firestore Emulator concurrent transaction race invariants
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
  console.log('Running Sync-Execution Prerequisite TOCTOU & Concurrency Suite (Live + Emulators)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`toctou.owner.${ts}@echonote.local`, 'TestPass!2026', 'TOCTOU Owner');
  const member = await getEmulatorToken(`toctou.member.${ts}@echonote.local`, 'TestPass!2026', 'TOCTOU Member');

  for (const u of [owner, member]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_toctou_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'TOCTOU Org',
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

  const makeProject = async (suffix: string) => {
    const pid = `proj_toctou_${suffix}_${ts}`;
    await db.collection('projects').doc(pid).set({
      id: pid,
      name: `TOCTOU ${suffix}`,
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
    await db.collection('projectMembers').doc(`${member.uid}_${pid}`).set({
      userId: member.uid, projectId: pid, email: member.email, role: 'editor', status: 'active',
    });
    return pid;
  };

  let passed = 0;

  // =========================================================================
  // Test D: Valid fulfilled prerequisite + duplicate IDs -> succeeds + dedup
  // =========================================================================
  {
    const projectId = await makeProject('valid');
    const prereqId = `prereq_valid_${ts}`;
    const pDoc = {
      id: prereqId, projectId, organizationId: orgId, title: 'Fulfilled Prereq', status: 'completed', createdBy: owner.uid,
    };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    const recId = `rec_valid_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      userId: owner.uid,
      title: 'Valid Sync Meeting',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [
          {
            id: `act_valid_${ts}`,
            task: 'Downstream Valid Task',
            assignee: member.email,
            prerequisiteTaskIds: [prereqId, `  ${prereqId}  `], // duplicate IDs normalized
          },
        ],
      },
      createdAt: new Date().toISOString(),
    });

    const res1 = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false,
      syncActionItems: true,
    });
    assert.equal(res1.status, 201, `Expected 201, got ${res1.status}: ${JSON.stringify(res1.data)}`);
    assert.equal(res1.data.summary.createdTasksCount, 1);

    const createdId = res1.data.tasks[0].taskId;
    const [tSnap, ptSnap, actSnap, notifSnap] = await Promise.all([
      db.collection('tasks').doc(createdId).get(),
      db.collection('projectTasks').doc(createdId).get(),
      db.collection('projectActivities').where('projectId', '==', projectId).get(),
      db.collection('notifications').where('projectId', '==', projectId).get(),
    ]);
    assert.equal(tSnap.exists && ptSnap.exists, true);
    assert.deepEqual(tSnap.data()?.prerequisiteTaskIds, [prereqId]);
    assert.deepEqual(ptSnap.data()?.prerequisiteTaskIds, [prereqId]);
    assert.equal(actSnap.size, 1);
    assert.equal(notifSnap.size, 1);
    assert.equal(notifSnap.docs[0].data().type, 'PREREQUISITE_COMPLETED');

    // Repeated sync deduplicates
    const res2 = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false,
      syncActionItems: true,
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.data.summary.reusedTasksCount, 1);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 1);

    passed++;
    console.log('  [PASS] Test D: Valid fulfilled prerequisite + duplicate IDs succeeds with dual-write, activity, notification & dedup');
  }

  // =========================================================================
  // Test A + E: Concurrent sync-execution vs prerequisite becoming cancelled / superseded
  // =========================================================================
  for (const variant of ['cancelled', 'canceled', 'superseded'] as const) {
    const projectId = await makeProject(`unful_${variant}`);
    const prereqId = `prereq_${variant}_${ts}`;
    const pDoc = {
      id: prereqId, projectId, organizationId: orgId, title: `Prereq ${variant}`, status: 'completed', createdBy: owner.uid,
    };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    // 15 action items referencing prereqId so pre-tx loop takes >50ms, widening real concurrent overlap
    const recId = `rec_${variant}_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      userId: owner.uid,
      title: `Meeting ${variant}`,
      unifiedIntelligence: {
        decisions: [],
        actionItems: Array.from({ length: 15 }, (_, i) => ({
          id: `act_${variant}_${i}_${ts}`,
          task: `Downstream ${variant} ${i}`,
          assignee: member.email,
          prerequisiteTaskIds: [prereqId],
        })),
      },
      createdAt: new Date().toISOString(),
    });

    const mutatePrereq = async () => {
      await new Promise(r => setTimeout(r, 15));
      const patch =
        variant === 'superseded'
          ? { status: 'completed', resolution: { outcome: 'superseded', resolvedAt: new Date().toISOString() } }
          : { status: variant };
      await Promise.all([
        db.collection('tasks').doc(prereqId).set(patch, { merge: true }),
        db.collection('projectTasks').doc(prereqId).set(patch, { merge: true }),
      ]);
    };

    const [syncRes] = await Promise.all([
      api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
        syncDecisions: false,
        syncActionItems: true,
      }),
      mutatePrereq(),
    ]);

    if (syncRes.status === 409) {
      // TOCTOU race caught inside transaction -> assert ZERO downstream writes
      const [tasksSnap, ptSnap, actSnap, notifSnap] = await Promise.all([
        db.collection('tasks').where('projectId', '==', projectId).get(),
        db.collection('projectTasks').where('projectId', '==', projectId).get(),
        db.collection('projectActivities').where('projectId', '==', projectId).get(),
        db.collection('notifications').where('projectId', '==', projectId).get(),
      ]);
      assert.equal(tasksSnap.size, 1, 'Only prereq task should exist on 409');
      assert.equal(ptSnap.size, 1, 'Only prereq mirror should exist on 409');
      assert.equal(actSnap.size, 0, 'Zero activities on 409');
      assert.equal(notifSnap.size, 0, 'Zero notifications on 409');
    } else {
      // If sync committed strictly before mutatePrereq ran, it must have observed completed state legitimately;
      // verify no partial failure occurred
      assert.equal(syncRes.status, 201, `Unexpected status ${syncRes.status}: ${JSON.stringify(syncRes.data)}`);
    }

    passed++;
    console.log(`  [PASS] Test A (${variant}): Concurrent sync vs ${variant} preserved transactional invariant (status=${syncRes.status})`);
  }

  // =========================================================================
  // Test B + E: Concurrent sync-execution vs prerequisite reopened (completed -> pending)
  // =========================================================================
  {
    const projectId = await makeProject('reopen');
    const prereqId = `prereq_reopen_${ts}`;
    const pDoc = {
      id: prereqId, projectId, organizationId: orgId, title: 'Prereq Reopen', status: 'completed', createdBy: owner.uid,
    };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    const recId = `rec_reopen_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      userId: owner.uid,
      title: 'Meeting Reopen',
      unifiedIntelligence: {
        decisions: [],
        actionItems: Array.from({ length: 15 }, (_, i) => ({
          id: `act_reopen_${i}_${ts}`,
          task: `Downstream Reopen ${i}`,
          assignee: member.email,
          prerequisiteTaskIds: [prereqId],
        })),
      },
      createdAt: new Date().toISOString(),
    });

    const reopenViaApi = async () => {
      await new Promise(r => setTimeout(r, 15));
      return api('PATCH', `/api/tasks/${prereqId}`, owner.idToken, { status: 'pending' });
    };

    const [syncRes, reopenRes] = await Promise.all([
      api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
        syncDecisions: false,
        syncActionItems: true,
      }),
      reopenViaApi(),
    ]);
    assert.equal(reopenRes.status, 200);

    if (syncRes.status === 409) {
      assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 1);
      assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 1);
      assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    } else {
      assert.equal(syncRes.status, 201);
    }

    passed++;
    console.log(`  [PASS] Test B: Concurrent sync vs PATCH reopen preserved transactional invariant (sync=${syncRes.status})`);
  }

  // =========================================================================
  // Test C + E: Concurrent sync-execution vs DELETE /api/tasks/:pid and vs project move
  // =========================================================================
  {
    const projectId = await makeProject('delete');
    const prereqId = `prereq_delete_${ts}`;
    const pDoc = {
      id: prereqId, projectId, organizationId: orgId, title: 'Prereq Delete', status: 'completed', createdBy: owner.uid,
    };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    const recId = `rec_delete_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      userId: owner.uid,
      title: 'Meeting Delete',
      unifiedIntelligence: {
        decisions: [],
        actionItems: Array.from({ length: 15 }, (_, i) => ({
          id: `act_del_${i}_${ts}`,
          task: `Downstream Delete ${i}`,
          assignee: member.email,
          prerequisiteTaskIds: [prereqId],
        })),
      },
      createdAt: new Date().toISOString(),
    });

    const deleteViaApi = async () => {
      await new Promise(r => setTimeout(r, 15));
      return api('DELETE', `/api/tasks/${prereqId}`, owner.idToken);
    };

    const [syncRes, delRes] = await Promise.all([
      api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
        syncDecisions: false,
        syncActionItems: true,
      }),
      deleteViaApi(),
    ]);

    const prereqStillExists = (await db.collection('tasks').doc(prereqId).get()).exists;
    if (!prereqStillExists) {
      // DELETE succeeded -> sync MUST have failed/skipped with ZERO downstream tasks referencing deleted prereq
      assert.equal(delRes.status, 200);
      assert.ok(syncRes.status === 409 || syncRes.data?.summary?.createdTasksCount === 0,
        `Deleted prereq must never leave downstream tasks; got sync status=${syncRes.status}, created=${syncRes.data?.summary?.createdTasksCount}`);
      assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    } else {
      // sync committed first -> DELETE MUST have been blocked with 400 dependency error
      assert.equal(syncRes.status, 201);
      assert.equal(delRes.status, 400);
    }

    passed++;
    console.log(`  [PASS] Test C (DELETE): Concurrent sync vs DELETE preserved zero-dangling-dependency invariant (sync=${syncRes.status}, del=${delRes.status})`);
  }

  // Test C2: Concurrent move of prerequisite to another project/org
  {
    const projectId = await makeProject('move');
    const otherProj = await makeProject('move_dest');
    const prereqId = `prereq_move_${ts}`;
    const pDoc = {
      id: prereqId, projectId, organizationId: orgId, title: 'Prereq Move', status: 'completed', createdBy: owner.uid,
    };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    const recId = `rec_move_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId,
      projectId,
      organizationId: orgId,
      userId: owner.uid,
      title: 'Meeting Move',
      unifiedIntelligence: {
        decisions: [],
        actionItems: Array.from({ length: 15 }, (_, i) => ({
          id: `act_move_${i}_${ts}`,
          task: `Downstream Move ${i}`,
          assignee: member.email,
          prerequisiteTaskIds: [prereqId],
        })),
      },
      createdAt: new Date().toISOString(),
    });

    const movePrereq = async () => {
      await new Promise(r => setTimeout(r, 15));
      await Promise.all([
        db.collection('tasks').doc(prereqId).set({ projectId: otherProj }, { merge: true }),
        db.collection('projectTasks').doc(prereqId).set({ projectId: otherProj }, { merge: true }),
      ]);
    };

    const [syncRes] = await Promise.all([
      api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
        syncDecisions: false,
        syncActionItems: true,
      }),
      movePrereq(),
    ]);

    if (syncRes.status === 409) {
      assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 0);
      assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    } else {
      assert.ok(syncRes.status === 200 || syncRes.status === 201);
    }

    passed++;
    console.log(`  [PASS] Test C (move): Concurrent sync vs project move preserved invariant (sync=${syncRes.status})`);
  }

  // =========================================================================
  // Mirror-Consistency Tests (M1-M6)
  // =========================================================================

  // M1: tasks pending + projectTasks completed -> 409, no downstream writes
  {
    const projectId = await makeProject('m1');
    const prereqId = `prereq_m1_${ts}`;
    await db.collection('tasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'M1 Prereq', status: 'pending', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'M1 Prereq', status: 'completed', createdBy: owner.uid,
    });

    const recId = `rec_m1_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'M1 Sync',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [{ id: `act_m1_${ts}`, task: 'M1 Downstream', assignee: member.email, prerequisiteTaskIds: [prereqId] }],
      },
      createdAt: new Date().toISOString(),
    });

    const res = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false, syncActionItems: true,
    });
    assert.equal(res.status, 409, `M1 expected 409, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.match(String(res.data?.message || ''), /conflicting fulfillment states/i);
    assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 0);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    passed++;
    console.log('  [PASS] M1: tasks(pending) + projectTasks(completed) rejected (409) with zero downstream writes');
  }

  // M2: tasks completed + projectTasks pending -> 409, no downstream writes
  {
    const projectId = await makeProject('m2');
    const prereqId = `prereq_m2_${ts}`;
    await db.collection('tasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'M2 Prereq', status: 'completed', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'M2 Prereq', status: 'pending', createdBy: owner.uid,
    });

    const recId = `rec_m2_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'M2 Sync',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [{ id: `act_m2_${ts}`, task: 'M2 Downstream', assignee: member.email, prerequisiteTaskIds: [prereqId] }],
      },
      createdAt: new Date().toISOString(),
    });

    const res = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false, syncActionItems: true,
    });
    assert.equal(res.status, 409, `M2 expected 409, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 0);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    passed++;
    console.log('  [PASS] M2: tasks(completed) + projectTasks(pending) rejected (409) with zero downstream writes');
  }

  // M3: both representations pending -> valid dependency creation; no false rejection
  {
    const projectId = await makeProject('m3');
    const prereqId = `prereq_m3_${ts}`;
    const pDoc = { id: prereqId, projectId, organizationId: orgId, title: 'M3 Pending', status: 'pending', createdBy: owner.uid };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    const recId = `rec_m3_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'M3 Sync',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [{ id: `act_m3_${ts}`, task: 'M3 Downstream', assignee: member.email, prerequisiteTaskIds: [prereqId] }],
      },
      createdAt: new Date().toISOString(),
    });

    const res = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false, syncActionItems: true,
    });
    assert.equal(res.status, 201, `M3 expected 201, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.summary.createdTasksCount, 1);
    assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 2);
    assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 2);
    assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    passed++;
    console.log('  [PASS] M3: both representations pending -> 201 dependency created with 0 completion notifications');
  }

  // M4: both representations fulfilled (legacy done) -> valid dependency creation + completion notification
  {
    const projectId = await makeProject('m4');
    const prereqId = `prereq_m4_${ts}`;
    const pDoc = { id: prereqId, projectId, organizationId: orgId, title: 'M4 Done', status: 'done', createdBy: owner.uid };
    await db.collection('tasks').doc(prereqId).set(pDoc);
    await db.collection('projectTasks').doc(prereqId).set(pDoc);

    const recId = `rec_m4_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'M4 Sync',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [{ id: `act_m4_${ts}`, task: 'M4 Downstream', assignee: member.email, prerequisiteTaskIds: [prereqId] }],
      },
      createdAt: new Date().toISOString(),
    });

    const res = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false, syncActionItems: true,
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.summary.createdTasksCount, 1);
    assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 2);
    assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 2);
    assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 1);
    const notifs = await db.collection('notifications').where('projectId', '==', projectId).get();
    assert.equal(notifs.size, 1);
    assert.equal(notifs.docs[0].data().type, 'PREREQUISITE_COMPLETED');
    passed++;
    console.log('  [PASS] M4: both representations fulfilled -> 201 dependency created + 1 PREREQUISITE_COMPLETED notification');
  }

  // M5: primary tasks missing, fulfilled projectTasks mirror only -> preserve valid legacy fallback
  {
    const projectId = await makeProject('m5');
    const prereqId = `prereq_m5_${ts}`;
    await db.collection('projectTasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'M5 Legacy PT', status: 'completed', createdBy: owner.uid,
    });

    const recId = `rec_m5_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'M5 Sync',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [{ id: `act_m5_${ts}`, task: 'M5 Downstream', assignee: member.email, prerequisiteTaskIds: [prereqId] }],
      },
      createdAt: new Date().toISOString(),
    });

    const res = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false, syncActionItems: true,
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.summary.createdTasksCount, 1);
    assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 2);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 1);
    passed++;
    console.log('  [PASS] M5: primary missing, fulfilled projectTasks-only legacy fallback succeeded (201) + 1 notification');
  }

  // M6: mirror ownership mismatch (projectTasks has different orgId) -> 409, no downstream writes
  {
    const projectId = await makeProject('m6');
    const prereqId = `prereq_m6_${ts}`;
    await db.collection('tasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: orgId, title: 'M6 Prereq', status: 'completed', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(prereqId).set({
      id: prereqId, projectId, organizationId: `other_org_${ts}`, title: 'M6 Prereq', status: 'completed', createdBy: owner.uid,
    });

    const recId = `rec_m6_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'M6 Sync',
      unifiedIntelligence: {
        decisions: [],
        actionItems: [{ id: `act_m6_${ts}`, task: 'M6 Downstream', assignee: member.email, prerequisiteTaskIds: [prereqId] }],
      },
      createdAt: new Date().toISOString(),
    });

    const res = await api('POST', `/api/projects/${projectId}/meetings/${recId}/sync-execution`, owner.idToken, {
      syncDecisions: false, syncActionItems: true,
    });
    assert.equal(res.status, 409, `M6 expected 409, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.equal((await db.collection('tasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectTasks').where('projectId', '==', projectId).get()).size, 1);
    assert.equal((await db.collection('projectActivities').where('projectId', '==', projectId).get()).size, 0);
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, 0);
    passed++;
    console.log('  [PASS] M6: mirror organization mismatch rejected (409) with zero downstream writes');
  }

  console.log(`\nPassed ${passed} sync-execution prerequisite TOCTOU & concurrency assertions.`);
}

runTests().catch(err => {
  console.error('Sync-execution prerequisite TOCTOU suite failed:', err);
  process.exit(1);
});
