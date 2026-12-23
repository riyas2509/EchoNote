/**
 * Priority 3, Step 3.3C: Standard & Organization Project Creation Scheduling Tests
 *
 * Exercises live backend POST /api/projects, Firestore Emulator, Firebase Auth Emulator,
 * Firestore Security Rules, and apiClient.createProject().
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createProject } from '../lib/apiClient.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;
const PROJECT_ID = 'echonote-2509';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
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

async function firestoreClientCreateProject(
  idToken: string,
  docId: string,
  fields: Record<string, any>
) {
  const url = `http://127.0.0.1:8080/v1/projects/${PROJECT_ID}/databases/(default)/documents/projects?documentId=${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ fields }),
  });
  return { status: res.status, ok: res.ok, data: await res.json().catch(() => ({})) };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.3C — Standard & Org Project Creation Scheduling Tests');
  console.log('================================================================================\n');

  // 1. apiClient.createProject() unit contract test
  {
    const origFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedBody: any = null;
    globalThis.fetch = (async (input: any, init?: any) => {
      capturedUrl = String(input);
      capturedMethod = init?.method || 'GET';
      capturedBody = init?.body ? JSON.parse(init.body) : null;
      return new Response(
        JSON.stringify({
          success: true,
          message: 'Project created successfully.',
          project: {
            id: 'proj_mock_1',
            name: capturedBody.name,
            userId: 'u_1',
            ownerEmail: 'u@example.com',
            members: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            startDate: capturedBody.startDate,
            endDate: capturedBody.endDate,
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    try {
      const res = await createProject({
        name: 'API Wrapper Project',
        organizationId: 'org_123',
        startDate: '2026-07-01',
        endDate: '2026-07-31',
      });
      assert.equal(capturedUrl, '/api/projects');
      assert.equal(capturedMethod, 'POST');
      assert.deepEqual(capturedBody, {
        name: 'API Wrapper Project',
        organizationId: 'org_123',
        startDate: '2026-07-01',
        endDate: '2026-07-31',
      });
      assert.equal(res.project.id, 'proj_mock_1');
      assert.equal(res.project.startDate, '2026-07-01');
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 1 passed: apiClient.createProject() contract verified.');
  }

  // 2. Live Emulator Standard & Organization Project Creation
  const ts = Date.now();
  const owner = await getEmulatorToken(`s33c_owner_${ts}@example.com`, 'Pass1234!', 'Owner User');
  const orgMember = await getEmulatorToken(`s33c_member_${ts}@example.com`, 'Pass1234!', 'Org Member');
  const orgViewer = await getEmulatorToken(`s33c_viewer_${ts}@example.com`, 'Pass1234!', 'Org Viewer');
  const outsider = await getEmulatorToken(`s33c_outsider_${ts}@example.com`, 'Pass1234!', 'Outsider User');

  // Seed user docs + org + org memberships
  await db.collection('users').doc(owner.uid).set({ uid: owner.uid, email: owner.email, displayName: 'Owner User', status: 'active' });
  await db.collection('users').doc(orgMember.uid).set({ uid: orgMember.uid, email: orgMember.email, displayName: 'Org Member', status: 'active' });
  await db.collection('users').doc(orgViewer.uid).set({ uid: orgViewer.uid, email: orgViewer.email, displayName: 'Org Viewer', status: 'active' });
  await db.collection('users').doc(outsider.uid).set({ uid: outsider.uid, email: outsider.email, displayName: 'Outsider User', status: 'active' });

  const orgId = `org_s33c_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'Step 3.3C Test Org',
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, email: owner.email, role: 'owner' },
      { uid: orgMember.uid, email: orgMember.email, role: 'member' },
      { uid: orgViewer.uid, email: orgViewer.email, role: 'viewer' },
    ],
    createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    id: `${owner.uid}_${orgId}`,
    orgId,
    organizationId: orgId,
    userId: owner.uid,
    email: owner.email,
    role: 'owner',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${orgMember.uid}_${orgId}`).set({
    id: `${orgMember.uid}_${orgId}`,
    orgId,
    organizationId: orgId,
    userId: orgMember.uid,
    email: orgMember.email,
    role: 'member',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${orgViewer.uid}_${orgId}`).set({
    id: `${orgViewer.uid}_${orgId}`,
    orgId,
    organizationId: orgId,
    userId: orgViewer.uid,
    email: orgViewer.email,
    role: 'viewer',
    status: 'active',
  });

  // 2a. Unauthenticated -> 401
  {
    const unauth = await api('POST', '/api/projects', null, { name: 'Unauth Project' });
    assert.equal(unauth.status, 401, 'Unauthenticated project creation must return 401');
  }

  // 2b. Standard project without dates
  {
    const res = await api('POST', '/api/projects', owner.idToken, { name: `Std No Dates ${ts}` });
    assert.equal(res.status, 201, `Expected 201, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.project.startDate, undefined);
    assert.equal(res.data.project.endDate, undefined);
    assert.equal(res.data.project.organizationId, null);
    assert.equal(res.data.project.userId, owner.uid);

    const docSnap = await db.collection('projects').doc(res.data.project.id).get();
    assert.equal(docSnap.exists, true);
    const data = docSnap.data()!;
    assert.equal('startDate' in data, false, 'startDate must not be written when omitted');
    assert.equal('endDate' in data, false, 'endDate must not be written when omitted');

    const memSnap = await db.collection('projectMembers').doc(`${owner.uid}_${res.data.project.id}`).get();
    assert.equal(memSnap.exists, true, 'Owner projectMembers record created');
    assert.equal(memSnap.data()?.role, 'admin');
    console.log('✅ Test 2 passed: Standard project created without dates + projectMembers initialized.');
  }

  // 2c. Standard project with both dates
  {
    const res = await api('POST', '/api/projects', owner.idToken, {
      name: `Std Both Dates ${ts}`,
      startDate: '2026-09-01',
      endDate: '2026-09-30',
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.project.startDate, '2026-09-01');
    assert.equal(res.data.project.endDate, '2026-09-30');

    const docData = (await db.collection('projects').doc(res.data.project.id).get()).data()!;
    assert.equal(docData.startDate, '2026-09-01');
    assert.equal(docData.endDate, '2026-09-30');
    console.log('✅ Test 3 passed: Standard project created with both startDate and endDate.');
  }

  // 2d. Standard project with only startDate / only endDate
  {
    const startOnly = await api('POST', '/api/projects', owner.idToken, {
      name: `Std Start Only ${ts}`,
      startDate: '2026-10-01',
    });
    assert.equal(startOnly.status, 201);
    assert.equal(startOnly.data.project.startDate, '2026-10-01');
    assert.equal(startOnly.data.project.endDate, undefined);

    const endOnly = await api('POST', '/api/projects', owner.idToken, {
      name: `Std End Only ${ts}`,
      endDate: '2026-10-31',
    });
    assert.equal(endOnly.status, 201);
    assert.equal(endOnly.data.project.startDate, undefined);
    assert.equal(endOnly.data.project.endDate, '2026-10-31');
    console.log('✅ Test 4 passed: Standard project created with single startDate or endDate.');
  }

  // 2e. Reject invalid dates & reversed ranges -> 400
  {
    assert.equal((await api('POST', '/api/projects', owner.idToken, { name: 'Bad Date 1', startDate: '2026-02-30' })).status, 400);
    assert.equal((await api('POST', '/api/projects', owner.idToken, { name: 'Bad Date 2', startDate: '2026-06-01T00:00:00Z' })).status, 400);
    assert.equal((await api('POST', '/api/projects', owner.idToken, { name: 'Bad Date 3', endDate: '2026-6-1' })).status, 400);
    assert.equal((await api('POST', '/api/projects', owner.idToken, { name: 'Reversed Range', startDate: '2026-09-15', endDate: '2026-09-01' })).status, 400);
    assert.equal((await api('POST', '/api/projects', owner.idToken, { name: '   ' })).status, 400);
    console.log('✅ Test 5 passed: Invalid dates, timestamps, malformed dates, reversed ranges, and empty names rejected (400).');
  }

  // 3. Organization project creation & authorization
  {
    // Authorized org member creates org project with optional dates
    const orgProjRes = await api('POST', '/api/projects', orgMember.idToken, {
      name: `Org Scheduled ${ts}`,
      organizationId: orgId,
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    assert.equal(orgProjRes.status, 201, `Expected 201 for org member, got ${orgProjRes.status}: ${JSON.stringify(orgProjRes.data)}`);
    assert.equal(orgProjRes.data.project.organizationId, orgId);
    assert.equal(orgProjRes.data.project.userId, orgMember.uid);
    assert.equal(orgProjRes.data.project.startDate, '2026-11-01');
    assert.equal(orgProjRes.data.project.endDate, '2026-11-30');

    const memSnap = await db.collection('projectMembers').doc(`${orgMember.uid}_${orgProjRes.data.project.id}`).get();
    assert.equal(memSnap.exists, true);
    assert.equal(memSnap.data()?.role, 'admin');

    // Authorized org member creates org project without dates
    const orgNoDatesRes = await api('POST', '/api/projects', orgMember.idToken, {
      name: `Org No Dates ${ts}`,
      organizationId: orgId,
    });
    assert.equal(orgNoDatesRes.status, 201);
    assert.equal(orgNoDatesRes.data.project.organizationId, orgId);
    assert.equal(orgNoDatesRes.data.project.startDate, undefined);

    // Org viewer & non-member outsider rejected (403)
    const viewerRes = await api('POST', '/api/projects', orgViewer.idToken, {
      name: `Org Viewer Attempt ${ts}`,
      organizationId: orgId,
      startDate: '2026-11-01',
    });
    assert.equal(viewerRes.status, 403, 'Org viewer must be denied project creation');

    const outsiderRes = await api('POST', '/api/projects', outsider.idToken, {
      name: `Outsider Attempt ${ts}`,
      organizationId: orgId,
      startDate: '2026-11-01',
    });
    assert.equal(outsiderRes.status, 403, 'Non-member outsider must be denied org project creation');

    // Non-existent org -> 404
    const missingOrgRes = await api('POST', '/api/projects', owner.idToken, {
      name: `Missing Org ${ts}`,
      organizationId: `org_missing_${ts}`,
    });
    assert.equal(missingOrgRes.status, 404);
    console.log('✅ Test 6 passed: Org project creation enforces membership, ownership, and optional dates.');
  }

  // 4. Firestore Security Rules: direct client write with startDate/endDate or foreign orgId denied (403)
  {
    const directScheduled = await firestoreClientCreateProject(owner.idToken, `direct_sched_${ts}`, {
      id: { stringValue: `direct_sched_${ts}` },
      name: { stringValue: 'Direct Scheduled Bypass Attempt' },
      userId: { stringValue: owner.uid },
      startDate: { stringValue: '2026-12-01' },
    });
    assert.equal(directScheduled.status, 403, 'Direct Firestore create with startDate must be denied (403)');

    const directForeignOrg = await firestoreClientCreateProject(outsider.idToken, `direct_foreign_${ts}`, {
      id: { stringValue: `direct_foreign_${ts}` },
      name: { stringValue: 'Direct Foreign Org Attempt' },
      userId: { stringValue: outsider.uid },
      organizationId: { stringValue: orgId },
    });
    assert.equal(directForeignOrg.status, 403, 'Direct Firestore create into foreign org must be denied (403)');
    console.log('✅ Test 7 passed: Firestore security rules block direct client scheduling & foreign org creation.');
  }

  console.log('\n🎉 ALL STEP 3.3C PROJECT CREATION SCHEDULING TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 3.3C TEST FAILED:', err);
  process.exit(1);
});
