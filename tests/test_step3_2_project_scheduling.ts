/**
 * Priority 3, Step 3.2: Project-Level Scheduling Schema & Authoritative API Tests
 *
 * Covers:
 * 1. Strict calendar-date validator unit tests (valid YYYY-MM-DD, leap years, impossible dates,
 *    timestamps, malformed strings, clearing via null/"", reversed ranges, single-boundary effective range).
 * 2. apiClient.updateProject() contract test (URI-encoding, PATCH, payload, error propagation).
 * 3. Live Emulator PATCH /api/projects/:projectId tests:
 *    - Valid date creation/update, single-boundary updates preserving omitted fields
 *    - Clearing either or both dates (null / "")
 *    - Reversed range, impossible date, timestamp, unknown fields -> 400
 *    - Unauthorized user (viewer / outsider) -> 403, unauthenticated -> 401
 *    - Activity logging in projectActivities (records actual schedule changes only, 0 logs on unchanged/failed)
 * 4. Live Emulator Template-based project creation (POST /api/templates/:templateId/create-project):
 *    - Persists optional startDate & endDate
 *    - Invalid/reversed dates fail with 400 before any writes
 *    - Existing no-date callers remain compatible
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { validateStrictProjectCalendarDate, validateProjectScheduleDates } from '../lib/projectScheduling.ts';
import { updateProject } from '../lib/apiClient.ts';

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

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.2 — Project-Level Scheduling Schema & Authoritative API Suite');
  console.log('================================================================================\n');

  // 1. Unit tests for strict calendar-date validation
  {
    assert.deepEqual(validateStrictProjectCalendarDate('2026-03-15', 'startDate'), { valid: true, value: '2026-03-15' });
    assert.deepEqual(validateStrictProjectCalendarDate('2024-02-29', 'startDate'), { valid: true, value: '2024-02-29' });
    assert.equal(validateStrictProjectCalendarDate('2025-02-29', 'startDate').valid, false, 'Non-leap Feb 29 rejected');
    assert.equal(validateStrictProjectCalendarDate('2026-02-30', 'startDate').valid, false, 'Impossible Feb 30 rejected');
    assert.equal(validateStrictProjectCalendarDate('2026-03-01T00:00:00Z', 'startDate').valid, false, 'Timestamp rejected');
    assert.equal(validateStrictProjectCalendarDate('2026-03-01T10:00:00+05:30', 'endDate').valid, false, 'Timezone timestamp rejected');
    assert.equal(validateStrictProjectCalendarDate('2026-3-1', 'startDate').valid, false, 'Malformed date rejected');
    assert.equal(validateStrictProjectCalendarDate(12345 as any, 'startDate').valid, false, 'Non-string rejected');
    assert.deepEqual(validateStrictProjectCalendarDate(null, 'startDate'), { valid: true, value: null });
    assert.deepEqual(validateStrictProjectCalendarDate('', 'endDate'), { valid: true, value: null });

    assert.equal(
      validateProjectScheduleDates({ startDate: '2026-05-10', endDate: '2026-05-01' }).valid,
      false,
      'Reversed range rejected'
    );
    assert.equal(
      validateProjectScheduleDates({ startDate: '2026-05-10', existingEndDate: '2026-05-05' }).valid,
      false,
      'Single-boundary update violating existing endDate rejected'
    );
    assert.equal(
      validateProjectScheduleDates({ startDate: '2026-05-01', endDate: '2026-05-01' }).valid,
      true,
      'Same-day start and end allowed'
    );
    console.log('✅ Unit tests passed: Strict YYYY-MM-DD, leap years, impossible dates, timestamps, clearing, and range checks verified.');
  }

  // 2. apiClient.updateProject() contract test
  {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      calls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.includes('proj_err')) {
        return new Response(JSON.stringify({ error: 'Bad Request', message: 'startDate cannot be after endDate' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          message: 'Project updated successfully.',
          project: { id: 'proj/1', name: 'Renamed', startDate: '2026-06-01' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    try {
      const res = await updateProject('proj/1', { name: 'Renamed', startDate: '2026-06-01' });
      assert.equal(calls[0].method, 'PATCH');
      assert.ok(calls[0].url.endsWith('/api/projects/proj%2F1'));
      assert.equal(res.project.startDate, '2026-06-01');
      await assert.rejects(() => updateProject('proj_err', { startDate: '2026-06-10', endDate: '2026-06-01' }), /startDate cannot be after endDate/);
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Contract tests passed: apiClient.updateProject() encoding, PATCH, and error propagation verified.');
  }

  // 3. Live Emulator PATCH /api/projects/:projectId tests
  const owner = await getEmulatorToken('ps.owner@echonote.local', 'TestPass!2026', 'PS Owner');
  const editor = await getEmulatorToken('ps.editor@echonote.local', 'TestPass!2026', 'PS Editor');
  const orgAdmin = await getEmulatorToken('ps.orgadmin@echonote.local', 'TestPass!2026', 'PS OrgAdmin');
  const commenter = await getEmulatorToken('ps.commenter@echonote.local', 'TestPass!2026', 'PS Commenter');
  const viewer = await getEmulatorToken('ps.viewer@echonote.local', 'TestPass!2026', 'PS Viewer');
  const outsider = await getEmulatorToken('ps.outsider@echonote.local', 'TestPass!2026', 'PS Outsider');

  const orgId = `org_ps_${Date.now()}`;
  const projectId = `proj_ps_${Date.now()}`;
  const initialUpdatedAt = '2026-01-01T00:00:00.000Z';

  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'PS Test Org',
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, email: owner.email, role: 'owner' },
      { uid: orgAdmin.uid, email: orgAdmin.email, role: 'org_admin' },
      { uid: editor.uid, email: editor.email, role: 'member' },
      { uid: commenter.uid, email: commenter.email, role: 'member' },
      { uid: viewer.uid, email: viewer.email, role: 'member' },
    ],
  });

  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Initial Project Name',
    description: 'Initial Description',
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    organizationId: orgId,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'PS Owner' },
      { uid: editor.uid, userId: editor.uid, email: editor.email, role: 'editor', displayName: 'PS Editor' },
      { uid: commenter.uid, userId: commenter.uid, email: commenter.email, role: 'commenter', displayName: 'PS Commenter' },
      { uid: viewer.uid, userId: viewer.uid, email: viewer.email, role: 'viewer', displayName: 'PS Viewer' },
    ],
    memberIds: [owner.uid, editor.uid, commenter.uid, viewer.uid],
    createdAt: initialUpdatedAt,
    updatedAt: initialUpdatedAt,
  });
  await Promise.all([
    db.collection('projectMembers').doc(`${editor.uid}_${projectId}`).set({
      userId: editor.uid,
      projectId,
      email: editor.email,
      role: 'editor',
      displayName: 'PS Editor',
    }),
    db.collection('projectMembers').doc(`${commenter.uid}_${projectId}`).set({
      userId: commenter.uid,
      projectId,
      email: commenter.email,
      role: 'commenter',
      displayName: 'PS Commenter',
    }),
    db.collection('projectMembers').doc(`${viewer.uid}_${projectId}`).set({
      userId: viewer.uid,
      projectId,
      email: viewer.email,
      role: 'viewer',
      displayName: 'PS Viewer',
    }),
    db.collection('orgMembers').doc(`${orgAdmin.uid}_${orgId}`).set({
      orgId,
      userId: orgAdmin.uid,
      email: orgAdmin.email,
      role: 'org_admin',
      status: 'active',
    }),
    db.collection('orgMembers').doc(`${editor.uid}_${orgId}`).set({
      orgId,
      userId: editor.uid,
      email: editor.email,
      role: 'member',
      status: 'active',
    }),
    db.collection('orgMembers').doc(`${commenter.uid}_${orgId}`).set({
      orgId,
      userId: commenter.uid,
      email: commenter.email,
      role: 'member',
      status: 'active',
    }),
    db.collection('orgMembers').doc(`${viewer.uid}_${orgId}`).set({
      orgId,
      userId: viewer.uid,
      email: viewer.email,
      role: 'member',
      status: 'active',
    }),
  ]);

  {
    // Unauthenticated & unauthorized rejections (viewer, commenter, outsider)
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, null, { startDate: '2026-06-01' })).status, 401);
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, viewer.idToken, { startDate: '2026-06-01' })).status, 403);
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, commenter.idToken, { startDate: '2026-06-01' })).status, 403);
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, outsider.idToken, { startDate: '2026-06-01' })).status, 403);

    // Empty PATCH body -> 400, updatedAt unchanged, 0 projectActivities
    const emptyRes = await api('PATCH', `/api/projects/${projectId}`, owner.idToken, {});
    assert.equal(emptyRes.status, 400);
    const docAfterEmpty = (await db.collection('projects').doc(projectId).get()).data() || {};
    assert.equal(docAfterEmpty.updatedAt, initialUpdatedAt, 'Empty PATCH must not modify updatedAt');

    // Invalid inputs -> 400 & 0 projectActivities
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, owner.idToken, { startDate: '2026-02-30' })).status, 400);
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, owner.idToken, { startDate: '2026-06-01T00:00:00Z' })).status, 400);
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, owner.idToken, { startDate: '2026-06-15', endDate: '2026-06-01' })).status, 400);
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, owner.idToken, { unexpectedField: 'bad' })).status, 400);

    let actSnap = await db.collection('projectActivities').where('projectId', '==', projectId).get();
    assert.equal(actSnap.size, 0, 'Empty or failed updates must create 0 projectActivities');

    // Authorized project editor (EDIT_CONTENT, not owner/admin) can update schedule
    const rEditor = await api('PATCH', `/api/projects/${projectId}`, editor.idToken, {
      startDate: '2026-06-02',
    });
    assert.equal(rEditor.status, 200, `Expected 200 for editor, got ${rEditor.status}: ${JSON.stringify(rEditor.data)}`);
    assert.equal(rEditor.data.project.startDate, '2026-06-02');

    // Organization admin (supervisory access) can update schedule
    const rOrgAdmin = await api('PATCH', `/api/projects/${projectId}`, orgAdmin.idToken, {
      endDate: '2026-06-28',
    });
    assert.equal(rOrgAdmin.status, 200, `Expected 200 for org_admin, got ${rOrgAdmin.status}: ${JSON.stringify(rOrgAdmin.data)}`);
    assert.equal(rOrgAdmin.data.project.startDate, '2026-06-02');
    assert.equal(rOrgAdmin.data.project.endDate, '2026-06-28');

    // Owner valid startDate + endDate update
    const r1 = await api('PATCH', `/api/projects/${projectId}`, owner.idToken, {
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.project.name, 'Initial Project Name', 'Omitted name preserved');
    assert.equal(r1.data.project.description, 'Initial Description', 'Omitted description preserved');
    assert.equal(r1.data.project.startDate, '2026-06-01');
    assert.equal(r1.data.project.endDate, '2026-06-30');

    // Updating only startDate past existing endDate -> 400
    assert.equal((await api('PATCH', `/api/projects/${projectId}`, owner.idToken, { startDate: '2026-07-05' })).status, 400);

    // Updating only endDate -> valid, preserves startDate
    const r2 = await api('PATCH', `/api/projects/${projectId}`, owner.idToken, { endDate: '2026-07-15' });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.project.startDate, '2026-06-01');
    assert.equal(r2.data.project.endDate, '2026-07-15');

    // Unchanged schedule update -> 0 new projectActivities
    const countBeforeUnchanged = (await db.collection('projectActivities').where('projectId', '==', projectId).get()).size;
    const rUnchanged = await api('PATCH', `/api/projects/${projectId}`, owner.idToken, {
      startDate: '2026-06-01',
      name: 'Renamed Project',
    });
    assert.equal(rUnchanged.status, 200);
    assert.equal(rUnchanged.data.project.name, 'Renamed Project');
    const countAfterUnchanged = (await db.collection('projectActivities').where('projectId', '==', projectId).get()).size;
    assert.equal(countAfterUnchanged, countBeforeUnchanged, 'Unchanged schedule must not log duplicate schedule activity');

    // Clear startDate (null) and endDate ("")
    const rClear = await api('PATCH', `/api/projects/${projectId}`, owner.idToken, {
      startDate: null,
      endDate: '',
    });
    assert.equal(rClear.status, 200);
    assert.equal(rClear.data.project.startDate, undefined);
    assert.equal(rClear.data.project.endDate, undefined);

    const persisted = (await db.collection('projects').doc(projectId).get()).data() || {};
    assert.equal('startDate' in persisted, false, 'Cleared startDate removed from Firestore doc');
    assert.equal('endDate' in persisted, false, 'Cleared endDate removed from Firestore doc');

    actSnap = await db.collection('projectActivities').where('projectId', '==', projectId).get();
    assert.equal(actSnap.size, 5, 'Expected 5 schedule activity logs (editor, orgAdmin, set both, update endDate, clear both)');
    console.log('✅ Live Emulator PATCH /api/projects/:projectId tests passed.');
  }

  // 4. Template-based project creation with optional startDate / endDate
  {
    // Invalid dates fail before writes
    const badTpl = await api('POST', '/api/templates/starter_meeting_followup/create-project', owner.idToken, {
      projectName: 'Bad Schedule Project',
      startDate: '2026-08-20',
      endDate: '2026-08-01',
    });
    assert.equal(badTpl.status, 400);

    // Valid dates persisted
    const goodTpl = await api('POST', '/api/templates/starter_meeting_followup/create-project', owner.idToken, {
      projectName: 'Scheduled Template Project',
      anchorDate: '2026-08-01',
      startDate: '2026-08-01',
      endDate: '2026-08-31',
    });
    assert.equal(goodTpl.status, 201, `Expected 201, got ${goodTpl.status}: ${JSON.stringify(goodTpl.data)}`);
    assert.equal(goodTpl.data.project.startDate, '2026-08-01');
    assert.equal(goodTpl.data.project.endDate, '2026-08-31');

    const tplProjDoc = (await db.collection('projects').doc(goodTpl.data.project.id).get()).data() || {};
    assert.equal(tplProjDoc.startDate, '2026-08-01');
    assert.equal(tplProjDoc.endDate, '2026-08-31');

    // Existing no-date caller still works
    const noDateTpl = await api('POST', '/api/templates/starter_meeting_followup/create-project', owner.idToken, {
      projectName: 'No-Date Template Project',
    });
    assert.equal(noDateTpl.status, 201);
    assert.equal(noDateTpl.data.project.startDate, undefined);
    assert.equal(noDateTpl.data.project.endDate, undefined);
    console.log('✅ Template-based project creation with optional startDate/endDate verified.');
  }

  console.log('\n🎉 ALL STEP 3.2 PROJECT SCHEDULING TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 3.2 TEST FAILED:', err);
  process.exit(1);
});
