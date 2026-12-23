/**
 * tests/test_ws4_emulator_security.ts
 *
 * Phase 1.1: Real Firebase Local Firestore Emulator Verification
 * Executes actual `firestore.rules` against the local Firestore Emulator JAR
 * (127.0.0.1:8088, projectId: demo-echonote-test).
 *
 * Covers:
 * 1. Organization member cannot write billing fields on organizations/{orgId}.
 * 2. Organization member cannot write organizations/{orgId}/invoices/{invoiceId}.
 * 3. Organization member cannot write organizations/{orgId}/auditLogs/{logId}.
 * 4. Organization member cannot read organizations/{orgId}/apiKeys/{keyId}.
 * 5. Ordinary organization member cannot read organizations/{orgId}/securitySecrets/sso_oauth.
 * 6. Client cannot perform privileged project organizationId reassignment.
 * 7. Authorized Admin SDK (Emulator REST owner bypass) operations continue to work.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function docApiPath(docPath: string): string {
  return `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${docPath}`;
}

async function adminSetDoc(docPath: string, fields: Record<string, any>) {
  const res = await httpRequest({
    method: 'PATCH',
    path: docApiPath(docPath),
    token: 'owner',
    body: { fields },
  });
  assert.ok(res.status >= 200 && res.status < 300, `Admin PATCH ${docPath} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

async function clientPatchDoc(docPath: string, fields: Record<string, any>, token: string, updateMask?: string[]) {
  const maskQuery = updateMask && updateMask.length > 0
    ? '?' + updateMask.map((m) => `updateMask.fieldPaths=${encodeURIComponent(m)}`).join('&') + '&currentDocument.exists=true'
    : '';
  return httpRequest({
    method: 'PATCH',
    path: `${docApiPath(docPath)}${maskQuery}`,
    token,
    body: { fields },
  });
}

async function clientGetDoc(docPath: string, token: string) {
  return httpRequest({
    method: 'GET',
    path: docApiPath(docPath),
    token,
  });
}

async function main() {
  console.log('\n================================================================================');
  console.log('🔥 PHASE 1.1: REAL FIREBASE FIRESTORE EMULATOR SECURITY VERIFICATION');
  console.log('================================================================================');

  if (!fs.existsSync(DEFAULT_JAR_PATH)) {
    throw new Error(`Firestore Emulator JAR not found at ${DEFAULT_JAR_PATH}`);
  }

  let emulatorHandle: { process: ChildProcess; logs: string[] } | null = null;
  let passed = 0;
  let failed = 0;

  async function check(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ PASS: ${name}`);
    } catch (err: any) {
      failed++;
      console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
    }
  }

  try {
    console.log(`Starting Firestore Emulator on ${EMULATOR_HOST}:${EMULATOR_PORT} with ${RULES_PATH}...`);
    emulatorHandle = await startLocalEmulator();
    console.log('Emulator ready. Seeding fixtures via Admin bypass...');

    await adminSetDoc('organizations/org_emu_1', {
      id: { stringValue: 'org_emu_1' },
      name: { stringValue: 'Emulator Org' },
      ownerId: { stringValue: 'uid_org_owner' },
      ownerEmail: { stringValue: 'owner@emu.test' },
      plan: { stringValue: 'free' },
    });
    await adminSetDoc('orgMembers/uid_org_member_org_emu_1', {
      orgId: { stringValue: 'org_emu_1' },
      userId: { stringValue: 'uid_org_member' },
      email: { stringValue: 'member@emu.test' },
      role: { stringValue: 'member' },
      status: { stringValue: 'active' },
    });
    await adminSetDoc('orgMembers/uid_org_admin_org_emu_1', {
      orgId: { stringValue: 'org_emu_1' },
      userId: { stringValue: 'uid_org_admin' },
      email: { stringValue: 'admin@emu.test' },
      role: { stringValue: 'org_admin' },
      status: { stringValue: 'active' },
    });
    await adminSetDoc('projects/proj_emu_1', {
      id: { stringValue: 'proj_emu_1' },
      name: { stringValue: 'Emulator Project' },
      userId: { stringValue: 'uid_org_member' },
      ownerEmail: { stringValue: 'member@emu.test' },
      organizationId: { stringValue: 'org_emu_1' },
    });
    await adminSetDoc('organizations/org_emu_1/apiKeys/k_emu_1', {
      id: { stringValue: 'k_emu_1' },
      keyHash: { stringValue: 'hash_abc' },
      status: { stringValue: 'active' },
    });
    await adminSetDoc('organizations/org_emu_1/securitySecrets/sso_oauth', {
      googleClientSecret: { stringValue: 'secret_google_emu' },
      microsoftClientSecret: { stringValue: 'secret_ms_emu' },
    });

    const memberJwt = makeMockJwt({ uid: 'uid_org_member', email: 'member@emu.test', orgId: 'org_emu_1', orgRole: 'member' });
    const adminJwt = makeMockJwt({ uid: 'uid_org_admin', email: 'admin@emu.test', orgId: 'org_emu_1', orgRole: 'org_admin' });

    await check('1. Organization member cannot write billing fields on organizations/{orgId}', async () => {
      const res = await clientPatchDoc(
        'organizations/org_emu_1',
        { plan: { stringValue: 'enterprise' } },
        memberJwt,
        ['plan']
      );
      assert.equal(res.status, 403, `Expected 403, got ${res.status}`);

      const adminRes = await clientPatchDoc(
        'organizations/org_emu_1',
        { plan: { stringValue: 'enterprise' } },
        adminJwt,
        ['plan']
      );
      assert.equal(adminRes.status, 403, `Expected 403 for client plan write by org_admin, got ${adminRes.status}`);
    });

    await check('2. Organization member cannot write invoices', async () => {
      const res = await clientPatchDoc(
        'organizations/org_emu_1/invoices/inv_forged',
        { id: { stringValue: 'inv_forged' }, amount: { integerValue: '0' }, status: { stringValue: 'paid' } },
        memberJwt
      );
      assert.equal(res.status, 403, `Expected 403, got ${res.status}`);
    });

    await check('3. Organization member cannot write audit logs', async () => {
      const res = await clientPatchDoc(
        'organizations/org_emu_1/auditLogs/log_forged',
        { id: { stringValue: 'log_forged' }, action: { stringValue: 'FORGED' } },
        memberJwt
      );
      assert.equal(res.status, 403, `Expected 403, got ${res.status}`);
    });

    await check('4. Organization member cannot read API-key secret records', async () => {
      const res = await clientGetDoc('organizations/org_emu_1/apiKeys/k_emu_1', memberJwt);
      assert.equal(res.status, 403, `Expected 403, got ${res.status}`);
    });

    await check('5. Ordinary organization member cannot read SSO/OAuth secrets', async () => {
      const res = await clientGetDoc('organizations/org_emu_1/securitySecrets/sso_oauth', memberJwt);
      assert.equal(res.status, 403, `Expected 403, got ${res.status}`);
      const adminRes = await clientGetDoc('organizations/org_emu_1/securitySecrets/sso_oauth', adminJwt);
      assert.equal(adminRes.status, 403, `Even org_admin must be blocked from direct client read of securitySecrets`);
    });

    await check('6. Client cannot perform privileged project organizationId reassignment', async () => {
      const res = await clientPatchDoc(
        'projects/proj_emu_1',
        { organizationId: { stringValue: 'org_other_999' } },
        memberJwt,
        ['organizationId']
      );
      assert.equal(res.status, 403, `Expected 403, got ${res.status}`);
    });

    await check('7. Authorized Admin SDK operations continue to work (invoices, auditLogs, apiKeys, securitySecrets)', async () => {
      await adminSetDoc('organizations/org_emu_1/invoices/inv_server_1', {
        id: { stringValue: 'inv_server_1' },
        amount: { integerValue: '2499' },
        status: { stringValue: 'paid' },
      });
      await adminSetDoc('organizations/org_emu_1/auditLogs/log_server_1', {
        id: { stringValue: 'log_server_1' },
        action: { stringValue: 'SUBSCRIPTION_CHANGED' },
      });
      const invRead = await clientGetDoc('organizations/org_emu_1/invoices/inv_server_1', adminJwt);
      assert.equal(invRead.status, 200);
      const auditRead = await clientGetDoc('organizations/org_emu_1/auditLogs/log_server_1', adminJwt);
      assert.equal(auditRead.status, 200);
    });
  } finally {
    if (emulatorHandle?.process) {
      emulatorHandle.process.kill();
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('❌ Emulator test suite failed:', err);
  process.exit(1);
});
