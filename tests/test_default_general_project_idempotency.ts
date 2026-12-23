/**
 * Firebase Emulator Integration Suite: Default "General" Project Idempotency & Concurrency
 *
 * Tests against live server.ts + Firebase Auth & Firestore Emulators:
 * 1. First default General creation (201).
 * 2. Repeated default General creation returns the exact same project ID (200, alreadyExisted: true).
 * 3. Concurrent requests cannot create duplicate default projects (5 parallel POST /api/projects).
 * 4. Existing organization project with canonical `organizationId` is reused.
 * 5. Existing legacy organization project with only `orgId` is reused without rewriting project doc.
 * 6. Personal workspace lookup does not return an organization project (even owned legacy `orgId` / `organizationId`).
 * 7. Existing non-General project with `isDefault: true` (legacy state) is reused.
 * 8. Manual user-created duplicate validation logic still rejects duplicate "General" names.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDefaultProjectLockId, normalizeProjectOrgId } from '../lib/defaultProjectService.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
process.env.VITE_USE_FIREBASE_EMULATOR = 'true';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const PROJECT_ID = process.env.GCLOUD_PROJECT || 'echonote-2509';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

async function createEmulatorUser(email: string, password: string, displayName: string) {
  const userRecord = await admin.auth().createUser({ email, password, displayName });
  const apiKey = process.env.VITE_FIREBASE_API_KEY || 'fake-api-key';
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!;
  const res = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const data = (await res.json()) as any;
  assert.ok(data.idToken, `Failed to sign in emulator user ${email}`);
  return { uid: userRecord.uid as string, email, idToken: data.idToken as string };
}

async function apiPostProject(token: string, body: Record<string, any>) {
  const res = await fetch(`${BASE_URL}/api/projects`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function run() {
  const ts = Date.now();
  const userPersonal = await createEmulatorUser(`defproj.p.${ts}@echonote.local`, 'TestPass!2026', 'Personal Owner');
  const userConc = await createEmulatorUser(`defproj.c.${ts}@echonote.local`, 'TestPass!2026', 'Concurrent Owner');
  const userOrg = await createEmulatorUser(`defproj.o.${ts}@echonote.local`, 'TestPass!2026', 'Org Owner');
  const userLegacyOrg = await createEmulatorUser(`defproj.lo.${ts}@echonote.local`, 'TestPass!2026', 'Legacy Org Owner');
  const userLegacyDefault = await createEmulatorUser(`defproj.ld.${ts}@echonote.local`, 'TestPass!2026', 'Legacy Default Owner');
  const userManualDup = await createEmulatorUser(`defproj.md.${ts}@echonote.local`, 'TestPass!2026', 'Manual Dup Owner');

  const orgIdCanonical = `org_canon_${ts}`;
  const orgIdLegacy = `org_legacy_${ts}`;
  const createdOrgIds = [orgIdCanonical, orgIdLegacy];
  const createdUsers = [userPersonal, userConc, userOrg, userLegacyOrg, userLegacyDefault, userManualDup];

  try {
    // 1. First default General creation
    const first = await apiPostProject(userPersonal.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: null,
    });
    assert.equal(first.status, 201, `Expected 201 on first General creation: ${JSON.stringify(first.data)}`);
    const personalGeneralId = first.data.project.id;
    assert.ok(personalGeneralId);

    // Seed a recording linked to this General project to verify preservation
    const recId = `rec_defproj_${ts}`;
    await db.collection('recordings').doc(recId).set({
      id: recId,
      projectId: personalGeneralId,
      userId: userPersonal.uid,
      title: 'Preserved Recording',
      createdAt: new Date(ts).toISOString(),
    });

    // 2. Repeated default General creation returns the same project ID & preserves data
    const second = await apiPostProject(userPersonal.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: null,
    });
    assert.equal(second.status, 200);
    assert.equal(second.data.alreadyExisted, true);
    assert.equal(second.data.project.id, personalGeneralId);
    const recSnap = await db.collection('recordings').doc(recId).get();
    assert.equal(recSnap.data()?.projectId, personalGeneralId);
    console.log('PASS 1 & 2: First creation + idempotent repeat preserved ID & recordings.');

    // 3. Concurrent requests cannot create duplicate default projects
    const concurrentResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        apiPostProject(userConc.idToken, {
          name: 'General',
          isDefault: true,
          organizationId: null,
        })
      )
    );
    const createdCount = concurrentResponses.filter((r) => r.status === 201).length;
    const reusedCount = concurrentResponses.filter((r) => r.status === 200 && r.data.alreadyExisted === true).length;
    assert.equal(createdCount, 1, `Expected exactly 1 creation among 5 concurrent calls, got ${createdCount}`);
    assert.equal(reusedCount, 4, `Expected 4 idempotent reuses among 5 concurrent calls, got ${reusedCount}`);
    const uniqueIds = new Set(concurrentResponses.map((r) => r.data.project.id));
    assert.equal(uniqueIds.size, 1, 'All 5 concurrent calls must converge on the same project ID');
    const concDocs = await db.collection('projects').where('userId', '==', userConc.uid).get();
    assert.equal(concDocs.size, 1, 'Firestore must contain exactly 1 project doc after concurrent calls');
    console.log('PASS 3: 5 concurrent default General creations converged atomically to 1 project.');

    // 4. Existing organization project with canonical `organizationId`
    const existingOrgProjId = `proj_org_canon_${ts}`;
    await db.collection('organizations').doc(orgIdCanonical).set({
      id: orgIdCanonical,
      name: 'Canon Org',
      ownerId: userOrg.uid,
      ownerEmail: userOrg.email,
    });
    await db.collection('orgMembers').doc(`${userOrg.uid}_${orgIdCanonical}`).set({
      orgId: orgIdCanonical,
      userId: userOrg.uid,
      email: userOrg.email,
      role: 'owner',
      status: 'active',
    });
    await db.collection('projects').doc(existingOrgProjId).set({
      id: existingOrgProjId,
      name: 'General',
      userId: userOrg.uid,
      organizationId: orgIdCanonical,
      isDefault: true,
      createdAt: new Date(ts).toISOString(),
    });
    const orgReuse = await apiPostProject(userOrg.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: orgIdCanonical,
    });
    assert.equal(orgReuse.status, 200);
    assert.equal(orgReuse.data.alreadyExisted, true);
    assert.equal(orgReuse.data.project.id, existingOrgProjId);
    console.log('PASS 4: Existing organization project with canonical organizationId reused.');

    // 5 & 6. Existing legacy organization project with ONLY `orgId` is reused for org,
    //        AND personal workspace lookup for the same owner does NOT return the legacy org project
    const legacyOrgProjId = `proj_org_legacy_${ts}`;
    const originalLegacyCreatedAt = '2025-01-01T00:00:00.000Z';
    await db.collection('organizations').doc(orgIdLegacy).set({
      id: orgIdLegacy,
      name: 'Legacy Org',
      ownerId: userLegacyOrg.uid,
      ownerEmail: userLegacyOrg.email,
    });
    await db.collection('orgMembers').doc(`${userLegacyOrg.uid}_${orgIdLegacy}`).set({
      orgId: orgIdLegacy,
      userId: userLegacyOrg.uid,
      email: userLegacyOrg.email,
      role: 'owner',
      status: 'active',
    });
    await db.collection('projects').doc(legacyOrgProjId).set({
      id: legacyOrgProjId,
      name: 'General',
      userId: userLegacyOrg.uid,
      orgId: orgIdLegacy,
      customLegacyNote: 'preserve-me',
      createdAt: originalLegacyCreatedAt,
    });

    const legacyOrgReuse = await apiPostProject(userLegacyOrg.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: orgIdLegacy,
    });
    assert.equal(legacyOrgReuse.status, 200);
    assert.equal(legacyOrgReuse.data.alreadyExisted, true);
    assert.equal(legacyOrgReuse.data.project.id, legacyOrgProjId);

    // Confirm existing legacy project document was NOT rewritten
    const legacySnapAfter = await db.collection('projects').doc(legacyOrgProjId).get();
    assert.equal(legacySnapAfter.data()?.organizationId, undefined, 'Legacy orgId project doc must not be rewritten');
    assert.equal(legacySnapAfter.data()?.customLegacyNote, 'preserve-me');

    // Personal workspace call by the same owner must NOT return the legacy org project
    const personalSeparate = await apiPostProject(userLegacyOrg.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: null,
    });
    assert.equal(personalSeparate.status, 201);
    assert.notEqual(personalSeparate.data.project.id, legacyOrgProjId, 'Personal workspace must never return legacy orgId project');
    assert.equal(personalSeparate.data.project.organizationId, null);
    console.log('PASS 5 & 6: Legacy orgId reused for org, isolated from personal workspace.');

    // 7. Existing non-General project with `isDefault: true` (legacy state) is reused
    const legacyDefaultId = `proj_legacy_default_${ts}`;
    await db.collection('projects').doc(legacyDefaultId).set({
      id: legacyDefaultId,
      name: 'Inbox',
      userId: userLegacyDefault.uid,
      organizationId: null,
      isDefault: true,
      createdAt: new Date(ts).toISOString(),
    });
    const legacyDefaultRes = await apiPostProject(userLegacyDefault.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: null,
    });
    assert.equal(legacyDefaultRes.status, 200);
    assert.equal(legacyDefaultRes.data.alreadyExisted, true);
    assert.equal(legacyDefaultRes.data.project.id, legacyDefaultId);
    console.log('PASS 7: Existing non-General project with isDefault: true reused.');

    // 8. Live API test: manual non-default duplicate "General" (isDefault: false) is rejected with 409 DUPLICATE_PROJECT_NAME
    const initDefault = await apiPostProject(userManualDup.idToken, {
      name: 'General',
      isDefault: true,
      organizationId: null,
    });
    assert.equal(initDefault.status, 201);
    const manualDefaultId = initDefault.data.project.id;

    const manualDupRes = await apiPostProject(userManualDup.idToken, {
      name: 'General',
      isDefault: false,
      organizationId: null,
    });
    assert.equal(manualDupRes.status, 409, `Expected 409 for manual duplicate General: ${JSON.stringify(manualDupRes.data)}`);
    assert.equal(manualDupRes.data?.code, 'DUPLICATE_PROJECT_NAME');
    assert.ok(String(manualDupRes.data?.message || '').includes('already exists in this workspace'));

    const manualUserDocs = await db.collection('projects').where('userId', '==', userManualDup.uid).get();
    assert.equal(manualUserDocs.size, 1, 'No second project document may be created on rejected manual duplicate');
    assert.equal(manualUserDocs.docs[0].id, manualDefaultId);
    assert.equal(manualUserDocs.docs[0].data()?.isDefault, true);

    assert.equal(normalizeProjectOrgId({ orgId: 'org_x' }), 'org_x');
    assert.equal(normalizeProjectOrgId({ organizationId: 'org_y', orgId: 'org_x' }), 'org_y');
    assert.equal(normalizeProjectOrgId({ organizationId: null }), null);
    console.log('PASS 8: Live API manual duplicate "General" (isDefault: false) rejected with 409 without duplicate doc.');

    console.log('\n🎉 ALL 8 DEFAULT GENERAL PROJECT IDEMPOTENCY & CONCURRENCY TESTS PASSED!');
  } finally {
    const lockIdsToDelete = [
      ...createdUsers.map((u) => buildDefaultProjectLockId(u.uid, null)),
      ...createdOrgIds.map((oid) => buildDefaultProjectLockId('', oid)),
    ];
    for (const lockId of lockIdsToDelete) {
      await db.collection('defaultProjects').doc(lockId).delete().catch(() => {});
    }
    for (const u of createdUsers) {
      const pSnap = await db.collection('projects').where('userId', '==', u.uid).get().catch(() => null);
      if (pSnap) for (const d of pSnap.docs) await d.ref.delete().catch(() => {});
      const mSnap = await db.collection('projectMembers').where('userId', '==', u.uid).get().catch(() => null);
      if (mSnap) for (const d of mSnap.docs) await d.ref.delete().catch(() => {});
      await admin.auth().deleteUser(u.uid).catch(() => {});
    }
    for (const oid of createdOrgIds) {
      await db.collection('organizations').doc(oid).delete().catch(() => {});
      const omSnap = await db.collection('orgMembers').where('orgId', '==', oid).get().catch(() => null);
      if (omSnap) for (const d of omSnap.docs) await d.ref.delete().catch(() => {});
    }
    await db.collection('recordings').doc(`rec_defproj_${ts}`).delete().catch(() => {});
  }
}

run().catch((err) => {
  console.error('❌ Default General project idempotency suite failed:', err);
  process.exit(1);
});
