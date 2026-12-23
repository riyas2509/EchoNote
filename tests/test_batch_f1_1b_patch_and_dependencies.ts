/**
 * Batch F1.1B — Dependency Enforcement & PATCH Integrity (Live server.ts + Auth/Firestore Emulators)
 *
 * Covers all 25 required regression cases for Workstream A (Prerequisite Completion Enforcement)
 * and Workstream B (PATCH Integrity: terminal tasks, calendar dates, assignee UID, title/subTasks, TOCTOU).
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
  if (!res.ok) throw new Error(`Auth Emulator error: ${JSON.stringify(data)}`);
  return { uid: data.localId as string, idToken: data.idToken as string, email: email.toLowerCase() };
}

async function api(method: string, urlPath: string, token: string | undefined, body?: any) {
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
  const ts = Date.now();
  const owner = await getEmulatorToken(`f11b.owner.${ts}@echonote.local`, 'TestPass!2026', 'F11B Owner');
  const member = await getEmulatorToken(`f11b.member.${ts}@echonote.local`, 'TestPass!2026', 'F11B Member');
  const orgOnlyMember = await getEmulatorToken(`f11b.orgonly.${ts}@echonote.local`, 'TestPass!2026', 'F11B OrgOnly');
  const outsider = await getEmulatorToken(`f11b.outsider.${ts}@echonote.local`, 'TestPass!2026', 'F11B Outsider');

  for (const u of [owner, member, orgOnlyMember, outsider]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_f11b_${ts}`;
  const otherOrgId = `org_other_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId, name: 'F11B Org', ownerId: owner.uid, ownerEmail: owner.email, createdAt: new Date().toISOString(),
  });
  await db.collection('organizations').doc(otherOrgId).set({
    id: otherOrgId, name: 'Other Org', ownerId: outsider.uid, ownerEmail: outsider.email, createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId, userId: owner.uid, email: owner.email, role: 'owner', status: 'active',
  });
  await db.collection('orgMembers').doc(`${member.uid}_${orgId}`).set({
    orgId, userId: member.uid, email: member.email, role: 'member', status: 'active',
  });
  await db.collection('orgMembers').doc(`${orgOnlyMember.uid}_${orgId}`).set({
    orgId, userId: orgOnlyMember.uid, email: orgOnlyMember.email, displayName: 'Org Only User', role: 'member', status: 'active',
  });
  await db.collection('orgMembers').doc(`${outsider.uid}_${otherOrgId}`).set({
    orgId: otherOrgId, userId: outsider.uid, email: outsider.email, role: 'owner', status: 'active',
  });

  const projectId = `proj_f11b_${ts}`;
  const otherProjectId = `proj_other_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'F11B Project',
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
  await db.collection('projectMembers').doc(`${member.uid}_${projectId}`).set({
    userId: member.uid, projectId, email: member.email, role: 'editor', status: 'active',
  });
  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId,
    name: 'Other Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' }],
    createdAt: new Date().toISOString(),
  });

  // Helper to seed a task directly in both collections
  async function seedTask(id: string, overrides: Record<string, any>) {
    const doc = {
      id,
      projectId,
      organizationId: orgId,
      title: `Task ${id}`,
      status: 'pending',
      priority: 'medium',
      createdBy: owner.uid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    };
    await Promise.all([
      db.collection('tasks').doc(id).set(doc),
      db.collection('projectTasks').doc(id).set(doc),
    ]);
    return doc;
  }

  // =========================================================================
  // Workstream A — Dependency completion enforcement (Cases 1–10)
  // =========================================================================
  await seedTask(`p_done_${ts}`, { status: 'done' });
  await seedTask(`p_pending_${ts}`, { status: 'pending' });
  await seedTask(`p_inprog_${ts}`, { status: 'in_progress' });
  await seedTask(`p_cancel_${ts}`, { status: 'cancelled' });
  await seedTask(`p_super_${ts}`, { status: 'completed', resolution: { outcome: 'superseded' } });
  await seedTask(`p_otherproj_${ts}`, { projectId: otherProjectId, status: 'completed' });

  // 1 & 10. Complete with fulfilled legacy 'done' prerequisite + idempotent retry
  const tOk = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Can Complete',
    prerequisiteTaskIds: [`p_done_${ts}`],
  });
  assert.equal(tOk.status, 201);
  const tOkId = tOk.data.task.id as string;
  const cOk = await api('PATCH', `/api/tasks/${tOkId}`, owner.idToken, { status: 'completed' });
  assert.equal(cOk.status, 200);
  assert.equal(cOk.data.task.status, 'completed');
  const cRetry = await api('PATCH', `/api/tasks/${tOkId}`, owner.idToken, { status: 'completed' });
  assert.equal(cRetry.status, 200);
  assert.equal(cRetry.data.task.completedAt, cOk.data.task.completedAt);

  // 2. Pending prerequisite blocks completion (409 PREREQUISITE_INCOMPLETE)
  const tPend = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Blocked Pending',
    prerequisiteTaskIds: [`p_pending_${ts}`],
  });
  assert.equal(tPend.status, 201);
  const cPend = await api('PATCH', `/api/tasks/${tPend.data.task.id}`, owner.idToken, { status: 'completed' });
  assert.equal(cPend.status, 409);
  assert.equal(cPend.data.code, 'PREREQUISITE_INCOMPLETE');

  // 3. In-progress prerequisite blocks completion
  const tInProg = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Blocked InProgress',
    prerequisiteTaskIds: [`p_inprog_${ts}`],
  });
  const cInProg = await api('PATCH', `/api/tasks/${tInProg.data.task.id}`, owner.idToken, { status: 'completed' });
  assert.equal(cInProg.status, 409);
  assert.equal(cInProg.data.code, 'PREREQUISITE_INCOMPLETE');

  // 4. Cancelled prerequisite blocks completion
  const tCancelId = `t_blocked_cancel_${ts}`;
  await seedTask(tCancelId, { prerequisiteTaskIds: [`p_cancel_${ts}`] });
  const cCancel = await api('PATCH', `/api/tasks/${tCancelId}`, owner.idToken, { status: 'completed' });
  assert.equal(cCancel.status, 409);
  assert.equal(cCancel.data.code, 'PREREQUISITE_INCOMPLETE');

  // 5. Superseded prerequisite blocks completion
  const tSuperId = `t_blocked_super_${ts}`;
  await seedTask(tSuperId, { prerequisiteTaskIds: [`p_super_${ts}`] });
  const cSuper = await api('PATCH', `/api/tasks/${tSuperId}`, owner.idToken, { status: 'completed' });
  assert.equal(cSuper.status, 409);
  assert.equal(cSuper.data.code, 'PREREQUISITE_INCOMPLETE');

  // 6. Missing prerequisite blocks completion (409 PREREQUISITE_MISSING)
  await seedTask(`t_missing_prereq_${ts}`, { prerequisiteTaskIds: [`nonexistent_${ts}`] });
  const cMissing = await api('PATCH', `/api/tasks/t_missing_prereq_${ts}`, owner.idToken, { status: 'completed' });
  assert.equal(cMissing.status, 409);
  assert.equal(cMissing.data.code, 'PREREQUISITE_MISSING');

  // 7. Cross-project prerequisite blocks completion (409 PREREQUISITE_PROJECT_MISMATCH)
  await seedTask(`t_cross_prereq_${ts}`, { prerequisiteTaskIds: [`p_otherproj_${ts}`] });
  const cCross = await api('PATCH', `/api/tasks/t_cross_prereq_${ts}`, owner.idToken, { status: 'completed' });
  assert.equal(cCross.status, 409);
  assert.equal(cCross.data.code, 'PREREQUISITE_PROJECT_MISMATCH');

  // 8. Concurrent prerequisite reopen during completion (Firestore transaction safety)
  await seedTask(`p_race_${ts}`, { status: 'completed' });
  await seedTask(`t_race_${ts}`, { prerequisiteTaskIds: [`p_race_${ts}`] });
  const [rComp, rReopen] = await Promise.all([
    api('PATCH', `/api/tasks/t_race_${ts}`, owner.idToken, { status: 'completed' }),
    api('PATCH', `/api/tasks/p_race_${ts}`, owner.idToken, { status: 'pending' }),
  ]);
  assert.equal(rReopen.status, 200);
  if (rComp.status === 200) {
    // If completion committed first, that is valid; verify p_race ended pending
    const pFinal = (await db.collection('tasks').doc(`p_race_${ts}`).get()).data();
    assert.equal(pFinal?.status, 'pending');
  } else {
    assert.equal(rComp.status, 409);
    const tFinal = (await db.collection('tasks').doc(`t_race_${ts}`).get()).data();
    assert.equal(tFinal?.status, 'pending');
  }

  // =========================================================================
  // Workstream B — PATCH integrity (Cases 11–25)
  // =========================================================================
  // 11, 12, 13. Modify terminal tasks (cancelled, superseded, completed) without status / title / dates -> 409
  for (const termId of [`p_cancel_${ts}`, `p_super_${ts}`, tOkId]) {
    const mNoStatus = await api('PATCH', `/api/tasks/${termId}`, owner.idToken, { priority: 'low' });
    assert.equal(mNoStatus.status, 409);
    assert.equal(mNoStatus.data.code, 'TERMINAL_TASK_IMMUTABLE');

    const mTitle = await api('PATCH', `/api/tasks/${termId}`, owner.idToken, { title: 'Mutated Title' });
    assert.equal(mTitle.status, 409);

    const mDate = await api('PATCH', `/api/tasks/${termId}`, owner.idToken, { dueDate: '2026-12-30' });
    assert.equal(mDate.status, 409);
  }

  // Create active task for date, assignee, title, subtask, and TOCTOU tests
  const activeRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
    title: 'Active Editable',
    startDate: '2026-12-10',
    dueDate: '2026-12-20',
  });
  assert.equal(activeRes.status, 201);
  const activeId = activeRes.data.task.id as string;

  // 14 & 15. Invalid and impossible calendar dates -> 400
  const badDate1 = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { dueDate: 'not-a-date' });
  assert.equal(badDate1.status, 400);
  const badDate2 = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { dueDate: '2026-02-30' });
  assert.equal(badDate2.status, 400);
  const badDate3 = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { startDate: '2026-04-31' });
  assert.equal(badDate3.status, 400);

  // 16 & 17. Partial date update violating existing paired date -> 400
  const badStartOnly = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { startDate: '2026-12-25' });
  assert.equal(badStartOnly.status, 400);
  const badDueOnly = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { dueDate: '2026-12-05' });
  assert.equal(badDueOnly.status, 400);

  // 18 & 19 & 20. Assignee validation: unauthorized / cross-tenant rejected (400), org fallback preserves UID
  const unauthAssignee = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: 'nobody@example.com' });
  assert.equal(unauthAssignee.status, 400);
  const crossTenantAssignee = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: outsider.email });
  assert.equal(crossTenantAssignee.status, 400);
  const orgFallbackAssignee = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: orgOnlyMember.email });
  assert.equal(orgFallbackAssignee.status, 200);
  assert.equal(orgFallbackAssignee.data.task.assigneeId, orgOnlyMember.uid);

  // 21. Empty and oversized titles -> 400
  const emptyTitle = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { title: '   ' });
  assert.equal(emptyTitle.status, 400);
  const longTitle = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { title: 'a'.repeat(301) });
  assert.equal(longTitle.status, 400);

  // 22. Malformed, duplicate-ID, and excessive (>50) subtasks -> 400
  const badSub1 = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { subTasks: 'not-array' });
  assert.equal(badSub1.status, 400);
  const badSub2 = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, {
    subTasks: [{ id: 's1', title: 'ok', completed: 'yes' }],
  });
  assert.equal(badSub2.status, 400);
  const badSubDup = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, {
    subTasks: [
      { id: 's1', title: 'one', completed: false },
      { id: 's1', title: 'two', completed: false },
    ],
  });
  assert.equal(badSubDup.status, 400);
  const badSubExcess = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, {
    subTasks: Array.from({ length: 51 }, (_, i) => ({ id: `s_${i}`, title: `Item ${i}`, completed: false })),
  });
  assert.equal(badSubExcess.status, 400);

  // 23. Attempt to overwrite protected server-owned fields -> ignored
  const spoofPatch = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, {
    title: 'Safe Title',
    projectId: otherProjectId,
    organizationId: otherOrgId,
    completedBy: 'attacker_uid',
    completedAt: '1999-01-01T00:00:00.000Z',
  });
  assert.equal(spoofPatch.status, 200);
  assert.equal(spoofPatch.data.task.projectId, projectId);
  assert.notEqual(spoofPatch.data.task.organizationId, otherOrgId);
  assert.equal(spoofPatch.data.task.organizationId, activeRes.data.task.organizationId);
  assert.equal(spoofPatch.data.task.completedBy, undefined);

  // 24. Concurrent PATCH requests updating startDate and dueDate to incompatible values -> one succeeds, one fails 400 (never startDate > dueDate)
  await seedTask(`t_date_race_${ts}`, { startDate: '2026-12-10', dueDate: '2026-12-20' });
  const [dr1, dr2] = await Promise.all([
    api('PATCH', `/api/tasks/t_date_race_${ts}`, owner.idToken, { startDate: '2026-12-18' }),
    api('PATCH', `/api/tasks/t_date_race_${ts}`, member.idToken, { dueDate: '2026-12-12' }),
  ]);
  const statuses = [dr1.status, dr2.status].sort();
  assert.deepEqual(statuses, [200, 400], `Expected one 200 and one 400, got ${JSON.stringify(statuses)}`);
  const finalRaceDoc = (await db.collection('tasks').doc(`t_date_race_${ts}`).get()).data()!;
  assert.ok(finalRaceDoc.startDate <= finalRaceDoc.dueDate, 'startDate must never exceed dueDate after concurrent PATCH');

  // 25. Missing task -> 404, outsider -> 403
  assert.equal((await api('PATCH', `/api/tasks/does_not_exist_${ts}`, owner.idToken, { title: 'x' })).status, 404);
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, outsider.idToken, { title: 'x' })).status, 403);

  // =========================================================================
  // Batch F1.1B.1 — Transactional Organization Assignee Authorization & Description Limit
  // =========================================================================
  const inactiveOrgUser = await getEmulatorToken(`f11b1.inactive.${ts}@echonote.local`, 'TestPass!2026', 'Inactive Org');
  const revokedOrgUser = await getEmulatorToken(`f11b1.revoked.${ts}@echonote.local`, 'TestPass!2026', 'Revoked Org');
  const viewerOrgUser = await getEmulatorToken(`f11b1.viewer.${ts}@echonote.local`, 'TestPass!2026', 'Viewer Org');
  const usersOnlyUser = await getEmulatorToken(`f11b1.usersonly.${ts}@echonote.local`, 'TestPass!2026', 'Users Only');
  const raceOrgUser = await getEmulatorToken(`f11b1.race.${ts}@echonote.local`, 'TestPass!2026', 'Race Org');

  for (const u of [inactiveOrgUser, revokedOrgUser, viewerOrgUser, usersOnlyUser, raceOrgUser]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  await db.collection('orgMembers').doc(`${inactiveOrgUser.uid}_${orgId}`).set({
    orgId, userId: inactiveOrgUser.uid, email: inactiveOrgUser.email, role: 'member', status: 'inactive',
  });
  await db.collection('orgMembers').doc(`${revokedOrgUser.uid}_${orgId}`).set({
    orgId, userId: revokedOrgUser.uid, email: revokedOrgUser.email, role: 'member', status: 'revoked',
  });
  await db.collection('orgMembers').doc(`${viewerOrgUser.uid}_${orgId}`).set({
    orgId, userId: viewerOrgUser.uid, email: viewerOrgUser.email, role: 'viewer', status: 'active',
  });
  const raceOrgMemberDocId = `${raceOrgUser.uid}_${orgId}`;
  await db.collection('orgMembers').doc(raceOrgMemberDocId).set({
    orgId, userId: raceOrgUser.uid, email: raceOrgUser.email, displayName: 'Race Org User', role: 'member', status: 'active',
  });
  // usersOnlyUser has a users/{uid} doc but NO orgMembers doc

  // 1 & 2. Active org-only member can be assigned and UID is preserved from orgMembers
  const orgAssignOk = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: orgOnlyMember.email });
  assert.equal(orgAssignOk.status, 200);
  assert.equal(orgAssignOk.data.task.assigneeId, orgOnlyMember.uid);

  // 3. Inactive org member rejected (400)
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: inactiveOrgUser.email })).status, 400);

  // 4. Revoked org member rejected (400)
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: revokedOrgUser.email })).status, 400);

  // 5. Different org membership rejected (400)
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: outsider.email })).status, 400);

  // 6. Role outside eligible-role policy (viewer) rejected (400)
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: viewerOrgUser.email })).status, 400);

  // 7. Missing org membership cannot be rescued by users/{uid} document (400)
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: usersOnlyUser.email })).status, 400);

  // 8. Concurrent membership revocation vs assignment
  const [raceAssignRes] = await Promise.all([
    api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: raceOrgUser.email }),
    db.collection('orgMembers').doc(raceOrgMemberDocId).update({ status: 'revoked' }),
  ]);
  assert.ok(raceAssignRes.status === 200 || raceAssignRes.status === 400, `Expected 200 or 400, got ${raceAssignRes.status}`);
  // After revocation is committed, any subsequent assignment must fail 400 (no stale state)
  assert.equal((await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: raceOrgUser.email })).status, 400);

  // 9. Existing project-member assignment continues to work
  const projMemberAssign = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: member.email });
  assert.equal(projMemberAssign.status, 200);
  assert.equal(projMemberAssign.data.task.assigneeId, member.uid);

  // 10. Existing owner assignment continues to work
  const ownerAssign = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { assigneeEmail: owner.email });
  assert.equal(ownerAssign.status, 200);
  assert.equal(ownerAssign.data.task.assigneeId, owner.uid);

  // 11. PATCH rejects description exceeding 5,000 characters
  const longDescRes = await api('PATCH', `/api/tasks/${activeId}`, owner.idToken, { description: 'd'.repeat(5001) });
  assert.equal(longDescRes.status, 400);

  console.log('🎉 ALL BATCH F1.1B & F1.1B.1 DEPENDENCY ENFORCEMENT & PATCH INTEGRITY EMULATOR TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ BATCH F1.1B TEST FAILED:', err);
  process.exit(1);
});
