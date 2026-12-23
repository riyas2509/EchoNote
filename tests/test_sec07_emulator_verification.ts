/**
 * EchoNote SEC-07 Step 1.3.2 — Firestore Rules Emulator Verification
 *
 * Runs strictly locally against the official Firebase Local Firestore Emulator JAR
 * (127.0.0.1:8088, projectId: demo-echonote-test) loaded with repository `firestore.rules`.
 *
 * Verifies all required SEC-07 scenarios:
 *   A. Existing owner protection (demotion & metadata mutation prevention)
 *   B. Owner self-update (permitted fields vs forbidden role/identity mutation)
 *   C. Non-owner membership management (permitted vs unauthorized operations)
 *   D. Platform administrator override (authoritative platform admin overrides)
 *   E. Owner promotion protection (preventing promotion to owner)
 */

import assert from 'node:assert';
import { ChildProcess } from 'node:child_process';
import {
  DEFAULT_JAR_PATH,
  DEMO_PROJECT_ID,
  EMULATOR_HOST,
  EMULATOR_PORT,
  RULES_PATH,
  makeMockJwt,
  httpRequest,
  startLocalEmulator,
} from './test_firestore_rules_emulator';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${name}${detail ? ` (${detail})` : ''}`);
    failed++;
  }
}

function toFirestoreValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    return { mapValue: { fields: toFirestoreFields(val) } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

async function adminSeedDoc(collectionPath: string, docId: string, data: Record<string, any>): Promise<void> {
  const res = await httpRequest({
    method: 'PATCH',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${collectionPath}/${docId}`,
    token: 'owner',
    body: { fields: toFirestoreFields(data) },
  });
  assert.strictEqual(res.status, 200, `Admin seed failed for ${collectionPath}/${docId}: ${JSON.stringify(res.body)}`);
}

async function clearEmulatorData(): Promise<void> {
  await httpRequest({
    method: 'DELETE',
    path: `/emulator/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents`,
  });
}

async function clientGetDoc(collectionPath: string, docId: string, token?: string) {
  return httpRequest({
    method: 'GET',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${collectionPath}/${docId}`,
    token,
  });
}

async function clientUpdateDoc(
  collectionPath: string,
  docId: string,
  data: Record<string, any>,
  token?: string,
  updateMaskFields?: string[]
) {
  const maskQuery =
    updateMaskFields && updateMaskFields.length > 0
      ? updateMaskFields.map((f) => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&') + '&'
      : '';
  return httpRequest({
    method: 'PATCH',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${collectionPath}/${docId}?${maskQuery}currentDocument.exists=true`,
    token,
    body: { fields: toFirestoreFields(data) },
  });
}

export async function runSec07EmulatorSuite(): Promise<{ passed: number; failed: number }> {
  passed = 0;
  failed = 0;

  console.log('\n================================================================================');
  console.log('🛡️  SEC-07 STEP 1.3.2: FIRESTORE RULES EMULATOR VERIFICATION');
  console.log('================================================================================');

  // Simulated identities with unsigned emulator JWTs
  const tokOwner = makeMockJwt({ uid: 'usr_owner', email: 'owner@sec07.example.com', email_verified: true });
  const tokAdmin = makeMockJwt({ uid: 'usr_admin', email: 'admin@sec07.example.com', email_verified: true });
  const tokEditor = makeMockJwt({ uid: 'usr_editor', email: 'editor@sec07.example.com', email_verified: true });
  const tokViewer = makeMockJwt({ uid: 'usr_viewer', email: 'viewer@sec07.example.com', email_verified: true });
  const tokPlatAdmin = makeMockJwt({ uid: 'usr_plat_admin', email: 'admin@echonote.example.com', email_verified: true });
  const tokOutsider = makeMockJwt({ uid: 'usr_outsider', email: 'outsider@evil.example.com', email_verified: true });

  await clearEmulatorData();

  // Controlled Admin SDK seed setup
  // 1. Users
  await adminSeedDoc('users', 'usr_owner', { email: 'owner@sec07.example.com', role: 'user', displayName: 'Project Owner' });
  await adminSeedDoc('users', 'usr_admin', { email: 'admin@sec07.example.com', role: 'user', displayName: 'Project Admin' });
  await adminSeedDoc('users', 'usr_editor', { email: 'editor@sec07.example.com', role: 'user', displayName: 'Project Editor' });
  await adminSeedDoc('users', 'usr_viewer', { email: 'viewer@sec07.example.com', role: 'user', displayName: 'Project Viewer' });
  await adminSeedDoc('users', 'usr_outsider', { email: 'outsider@evil.example.com', role: 'user', displayName: 'Outsider' });
  await adminSeedDoc('users', 'usr_plat_admin', {
    email: 'admin@echonote.example.com',
    role: 'admin',
    accountStatus: 'active',
    disabled: false,
  });

  // 2. Organization & Org Members
  await adminSeedDoc('organizations', 'org_sec07', {
    id: 'org_sec07',
    name: 'SEC07 Org',
    ownerId: 'usr_owner',
    ownerEmail: 'owner@sec07.example.com',
  });
  await adminSeedDoc('orgMembers', 'usr_owner_org_sec07', { userId: 'usr_owner', orgId: 'org_sec07', role: 'owner', status: 'active' });
  await adminSeedDoc('orgMembers', 'usr_admin_org_sec07', { userId: 'usr_admin', orgId: 'org_sec07', role: 'member', status: 'active' });
  await adminSeedDoc('orgMembers', 'usr_editor_org_sec07', { userId: 'usr_editor', orgId: 'org_sec07', role: 'member', status: 'active' });
  await adminSeedDoc('orgMembers', 'usr_viewer_org_sec07', { userId: 'usr_viewer', orgId: 'org_sec07', role: 'member', status: 'active' });

  // 3. Project
  await adminSeedDoc('projects', 'proj_sec07', {
    id: 'proj_sec07',
    name: 'SEC07 Project',
    userId: 'usr_owner',
    organizationId: 'org_sec07',
  });

  // 4. Project Members
  // Owner member doc: usr_owner_proj_sec07
  await adminSeedDoc('projectMembers', 'usr_owner_proj_sec07', {
    userId: 'usr_owner',
    projectId: 'proj_sec07',
    role: 'owner',
    displayName: 'Owner Alpha',
    email: 'owner@sec07.example.com',
  });
  // Admin member doc: usr_admin_proj_sec07
  await adminSeedDoc('projectMembers', 'usr_admin_proj_sec07', {
    userId: 'usr_admin',
    projectId: 'proj_sec07',
    role: 'admin',
    displayName: 'Admin User',
    email: 'admin@sec07.example.com',
  });
  // Editor member doc: usr_editor_proj_sec07 (legacy editor has canEditProjectContent -> canManageProjectMembers)
  await adminSeedDoc('projectMembers', 'usr_editor_proj_sec07', {
    userId: 'usr_editor',
    projectId: 'proj_sec07',
    role: 'editor',
    displayName: 'Legacy Editor',
    email: 'editor@sec07.example.com',
  });
  // Viewer member doc: usr_viewer_proj_sec07
  await adminSeedDoc('projectMembers', 'usr_viewer_proj_sec07', {
    userId: 'usr_viewer',
    projectId: 'proj_sec07',
    role: 'viewer',
    displayName: 'Viewer User',
    email: 'viewer@sec07.example.com',
  });

  // =========================================================================
  // SCENARIO GROUP A: Existing Owner Protection
  // =========================================================================
  console.log('\n--- GROUP A: Existing Owner Protection ---');

  // A.1 Project admin attempts to demote an existing project owner to admin: DENIED
  const rA1 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { role: 'admin' }, tokAdmin, ['role']);
  check('A.1 Project admin attempts to demote existing owner to admin: DENIED (403)', rA1.status === 403, `status=${rA1.status}`);

  // A.2 Project admin attempts to demote an existing project owner to viewer: DENIED
  const rA2 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { role: 'viewer' }, tokAdmin, ['role']);
  check('A.2 Project admin attempts to demote existing owner to viewer: DENIED (403)', rA2.status === 403, `status=${rA2.status}`);

  // A.3 Project admin attempts to demote an existing project owner to commenter: DENIED
  const rA3 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { role: 'commenter' }, tokAdmin, ['role']);
  check('A.3 Project admin attempts to demote existing owner to commenter: DENIED (403)', rA3.status === 403, `status=${rA3.status}`);

  // A.4 Legacy editor attempts to demote an existing project owner: DENIED
  const rA4 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { role: 'admin' }, tokEditor, ['role']);
  check('A.4 Legacy editor attempts to demote existing owner: DENIED (403)', rA4.status === 403, `status=${rA4.status}`);

  // A.5 Project admin attempts to modify an existing owner's protected membership metadata through the privileged update branch: DENIED
  const rA5 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { displayName: 'Tampered Name' }, tokAdmin, ['displayName']);
  check('A.5 Project admin attempts to modify existing owner metadata via Case 1: DENIED (403)', rA5.status === 403, `status=${rA5.status}`);

  // =========================================================================
  // SCENARIO GROUP B: Owner Self-Update
  // =========================================================================
  console.log('\n--- GROUP B: Owner Self-Update ---');

  // B.1 Owner updates permitted profile fields such as displayName: ALLOWED
  const rB1 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { displayName: 'Updated Owner Name' }, tokOwner, ['displayName']);
  check('B.1 Owner updates permitted displayName: ALLOWED (200)', rB1.status === 200, `status=${rB1.status}`);

  // B.2 Owner updates permitted profile fields such as email: ALLOWED
  const rB2 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { email: 'owner-updated@sec07.example.com' }, tokOwner, ['email']);
  check('B.2 Owner updates permitted email: ALLOWED (200)', rB2.status === 200, `status=${rB2.status}`);

  // B.3 Owner changes their own role through the self-update branch: DENIED
  const rB3 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { role: 'viewer' }, tokOwner, ['role']);
  check('B.3 Owner changes their own role through self-update branch: DENIED (403)', rB3.status === 403, `status=${rB3.status}`);

  // B.4 Owner changes immutable identity fields (e.g. userId): DENIED
  const rB4 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { userId: 'usr_outsider' }, tokOwner, ['userId']);
  check('B.4 Owner changes immutable identity fields (userId): DENIED (403)', rB4.status === 403, `status=${rB4.status}`);

  // =========================================================================
  // SCENARIO GROUP C: Non-Owner Membership Management
  // =========================================================================
  console.log('\n--- GROUP C: Non-Owner Membership Management ---');

  // C.1 Authorized project admin changes a non-owner member's role: ALLOWED
  const rC1 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { role: 'admin' }, tokAdmin, ['role']);
  check('C.1 Authorized project admin changes non-owner member role (viewer -> admin): ALLOWED (200)', rC1.status === 200, `status=${rC1.status}`);

  // C.2 Authorized project admin updates permitted non-owner membership metadata: ALLOWED
  const rC2 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { displayName: 'Promoted Viewer' }, tokAdmin, ['displayName']);
  check('C.2 Authorized project admin updates permitted non-owner metadata: ALLOWED (200)', rC2.status === 200, `status=${rC2.status}`);

  // C.3 Unauthorized user attempts membership modification: DENIED
  const rC3 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { displayName: 'Attacker Write' }, tokOutsider, ['displayName']);
  check('C.3 Unauthorized user attempts membership modification: DENIED (403)', rC3.status === 403, `status=${rC3.status}`);

  // C.4 Viewer attempts privileged membership modification: DENIED
  // Re-seed viewer to ordinary role
  await adminSeedDoc('projectMembers', 'usr_viewer_proj_sec07', {
    userId: 'usr_viewer',
    projectId: 'proj_sec07',
    role: 'viewer',
    displayName: 'Viewer User',
    email: 'viewer@sec07.example.com',
  });
  const rC4 = await clientUpdateDoc('projectMembers', 'usr_admin_proj_sec07', { role: 'viewer' }, tokViewer, ['role']);
  check('C.4 Viewer attempts privileged membership modification: DENIED (403)', rC4.status === 403, `status=${rC4.status}`);

  // C.5 Unauthenticated user attempts membership modification: DENIED
  const rC5 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { displayName: 'Unauth Edit' }, undefined, ['displayName']);
  check('C.5 Unauthenticated user attempts membership modification: DENIED (403)', rC5.status === 403, `status=${rC5.status}`);

  // =========================================================================
  // SCENARIO GROUP D: Platform Administrator Override
  // =========================================================================
  console.log('\n--- GROUP D: Platform Administrator Override ---');

  // Reset owner member doc back to original owner role
  await adminSeedDoc('projectMembers', 'usr_owner_proj_sec07', {
    userId: 'usr_owner',
    projectId: 'proj_sec07',
    role: 'owner',
    displayName: 'Owner Alpha',
    email: 'owner@sec07.example.com',
  });

  // D.1 Platform administrator demotes an existing project owner: ALLOWED (via isAdmin() override)
  const rD1 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { role: 'admin' }, tokPlatAdmin, ['role']);
  check('D.1 Platform administrator demotes existing project owner: ALLOWED (200)', rD1.status === 200, `status=${rD1.status}`);

  // Reset owner member doc back to owner role
  await adminSeedDoc('projectMembers', 'usr_owner_proj_sec07', {
    userId: 'usr_owner',
    projectId: 'proj_sec07',
    role: 'owner',
    displayName: 'Owner Alpha',
    email: 'owner@sec07.example.com',
  });

  // D.2 Platform administrator updates permitted owner membership metadata: ALLOWED
  const rD2 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { displayName: 'Platform Admin Edited' }, tokPlatAdmin, ['displayName']);
  check('D.2 Platform administrator updates owner membership metadata: ALLOWED (200)', rD2.status === 200, `status=${rD2.status}`);

  // D.2b Verify stored owner document still has role: 'owner' after D.2
  const docAfterD2 = await clientGetDoc('projectMembers', 'usr_owner_proj_sec07', tokPlatAdmin);
  const storedRole = docAfterD2.body?.fields?.role?.stringValue;
  const storedDisplayName = docAfterD2.body?.fields?.displayName?.stringValue;
  check("D.2b Stored owner document preserves role: 'owner' after metadata update", storedRole === 'owner', `role=${storedRole}`);
  check("D.2c Stored owner document successfully updated displayName", storedDisplayName === 'Platform Admin Edited', `displayName=${storedDisplayName}`);

  // D.3 Platform administrator updates permitted metadata on an existing owner while retaining role owner
  const rD3 = await clientUpdateDoc('projectMembers', 'usr_owner_proj_sec07', { displayName: 'Platform Admin D3 Update' }, tokPlatAdmin, ['displayName']);
  check('D.3 Platform administrator updates permitted metadata on existing owner while retaining role owner: ALLOWED (200)', rD3.status === 200, `status=${rD3.status}`);
  const docAfterD3 = await clientGetDoc('projectMembers', 'usr_owner_proj_sec07', tokPlatAdmin);
  const storedRoleD3 = docAfterD3.body?.fields?.role?.stringValue;
  const storedDisplayNameD3 = docAfterD3.body?.fields?.displayName?.stringValue;
  check("D.3 Stored owner document preserves role: 'owner' after metadata update", storedRoleD3 === 'owner', `role=${storedRoleD3}`);
  check("D.3 Stored owner document successfully updated metadata", storedDisplayNameD3 === 'Platform Admin D3 Update', `displayName=${storedDisplayNameD3}`);

  // =========================================================================
  // SCENARIO GROUP E: Owner Promotion Protection
  // =========================================================================
  console.log('\n--- GROUP E: Owner Promotion Protection ---');

  // E.1 Ordinary project admin attempts to promote a member to owner: DENIED
  const rE1 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { role: 'owner' }, tokAdmin, ['role']);
  check('E.1 Ordinary project admin attempts to promote member to owner: DENIED (403)', rE1.status === 403, `status=${rE1.status}`);

  // E.2 Legacy editor attempts to promote a member to owner: DENIED
  const rE2 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { role: 'owner' }, tokEditor, ['role']);
  check('E.2 Legacy editor attempts to promote member to owner: DENIED (403)', rE2.status === 403, `status=${rE2.status}`);

  // E.3 Platform administrator attempts to promote an existing non-owner member to owner: DENIED
  const rE3 = await clientUpdateDoc('projectMembers', 'usr_viewer_proj_sec07', { role: 'owner' }, tokPlatAdmin, ['role']);
  check('E.3 Platform administrator attempts to promote non-owner member to owner: DENIED (403)', rE3.status === 403, `status=${rE3.status}`);

  await clearEmulatorData();

  console.log(`\n================================================================================`);
  console.log(`SEC-07 EMULATOR VERIFICATION SUMMARY: ${passed} passed, ${failed} failed`);
  console.log(`================================================================================\n`);

  return { passed, failed };
}

async function main() {
  console.log('Starting local Firestore Rules Emulator for SEC-07 verification...');
  let emu: { process: ChildProcess; logs: string[] } | null = null;
  let exitCode = 0;

  try {
    emu = await startLocalEmulator();
    console.log('Emulator started successfully on 127.0.0.1:8088.');
    const res = await runSec07EmulatorSuite();
    if (res.failed > 0) exitCode = 1;
  } catch (err: any) {
    console.error('Fatal error during emulator verification:', err?.message || err);
    exitCode = 1;
  } finally {
    if (emu) {
      try {
        await clearEmulatorData();
      } catch {
        // teardown cleanup
      }
      emu.process.kill();
      console.log('Emulator process terminated cleanly.');
    }
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error('Unhandled runner error:', err);
  process.exit(1);
});
