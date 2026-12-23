/**
 * EchoNote WS4 Step 4.5C — Local Firestore Emulator Rules & Index Verification Suite
 *
 * Executes actual HTTP/REST requests against the isolated Firebase Local Firestore Emulator
 * (127.0.0.1:8088, projectId: demo-echonote-test) with repository `firestore.rules`.
 *
 * - Strictly local & offline: zero network access to live Firebase / GCP.
 * - Uses `Bearer owner` ONLY for controlled emulator privileged-owner REST test-data setup & index queries.
 * - Uses unsigned emulator JWTs (`alg: "none"`) for all authenticated client rule assertions.
 * - Keeps emulator tests separate from `scripts/run-all-tests.ts`.
 */

import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const EMULATOR_HOST = '127.0.0.1';
export const EMULATOR_PORT = 8088;
export const DEMO_PROJECT_ID = 'demo-echonote-test';
export const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
export const INDEXES_PATH = path.resolve(process.cwd(), 'firestore.indexes.json');
function resolveFirestoreEmulatorJarPath(): string {
  if (process.env.FIRESTORE_EMULATOR_JAR && fs.existsSync(process.env.FIRESTORE_EMULATOR_JAR)) {
    return process.env.FIRESTORE_EMULATOR_JAR;
  }
  const cacheDir = path.join(process.env.USERPROFILE || '', '.cache', 'firebase', 'emulators');
  const preferred = path.join(cacheDir, 'cloud-firestore-emulator-v1.21.0.jar');
  if (fs.existsSync(preferred)) return preferred;
  if (fs.existsSync(cacheDir)) {
    const jars = fs
      .readdirSync(cacheDir)
      .filter((name) => /^cloud-firestore-emulator-.*\.jar$/i.test(name))
      .sort()
      .reverse();
    if (jars.length > 0) {
      return path.join(cacheDir, jars[0]);
    }
  }
  return preferred;
}

export const DEFAULT_JAR_PATH = resolveFirestoreEmulatorJarPath();

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    console.log(`  PASS: ${name}`);
    passed++;
  } else {
    console.error(`  FAIL: ${name}${detail ? ` (${detail})` : ''}`);
    failed++;
  }
}

export function makeMockJwt(claims: { uid: string; email?: string; email_verified?: boolean; [key: string]: any }): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: `https://securetoken.google.com/${DEMO_PROJECT_ID}`,
      aud: DEMO_PROJECT_ID,
      auth_time: nowSec,
      user_id: claims.uid,
      sub: claims.uid,
      iat: nowSec,
      exp: nowSec + 3600,
      email: claims.email ?? `${claims.uid}@alpha.example.com`,
      email_verified: claims.email_verified ?? true,
      firebase: { identities: {}, sign_in_provider: 'custom' },
      ...claims,
    })
  ).toString('base64url');
  return `${header}.${payload}.`;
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

export async function httpRequest(options: {
  method: string;
  path: string;
  token?: string;
  body?: any;
}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
    const data = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    if (data !== undefined) headers['Content-Length'] = Buffer.byteLength(data).toString();

    const req = http.request(
      {
        hostname: EMULATOR_HOST,
        port: EMULATOR_PORT,
        path: options.path,
        method: options.method,
        headers,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed: any = raw;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            // Leave raw string if non-JSON
          }
          resolve({ status: res.statusCode || 500, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function emulatorOwnerSeedDoc(collectionPath: string, docId: string, data: Record<string, any>): Promise<void> {
  const res = await httpRequest({
    method: 'PATCH',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${collectionPath}/${docId}`,
    token: 'owner',
    body: { fields: toFirestoreFields(data) },
  });
  assert.strictEqual(res.status, 200, `Emulator privileged-owner seed failed for ${collectionPath}/${docId}: ${JSON.stringify(res.body)}`);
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

async function clientCreateDoc(collectionPath: string, docId: string, data: Record<string, any>, token?: string) {
  return httpRequest({
    method: 'POST',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${collectionPath}?documentId=${encodeURIComponent(docId)}`,
    token,
    body: { fields: toFirestoreFields(data) },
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

async function clientDeleteDoc(collectionPath: string, docId: string, token?: string) {
  return httpRequest({
    method: 'DELETE',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/${collectionPath}/${docId}`,
    token,
  });
}

async function runQuery(
  parentPath: string,
  structuredQuery: Record<string, any>,
  token?: string
): Promise<{ status: number; docs: any[]; raw: any }> {
  const base = `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents${parentPath ? `/${parentPath}` : ''}:runQuery`;
  const res = await httpRequest({
    method: 'POST',
    path: base,
    token,
    body: { structuredQuery },
  });
  const docs = Array.isArray(res.body) ? res.body.filter((row: any) => row && row.document) : [];
  return { status: res.status, docs, raw: res.body };
}

export async function startLocalEmulator(): Promise<{ process: ChildProcess; logs: string[] }> {
  assert.ok(fs.existsSync(DEFAULT_JAR_PATH), `Firestore Emulator JAR not found: ${DEFAULT_JAR_PATH}`);
  assert.ok(fs.existsSync(RULES_PATH), `firestore.rules not found: ${RULES_PATH}`);

  const logs: string[] = [];
  const child = spawn(
    'java',
    [
      '-jar',
      DEFAULT_JAR_PATH,
      '--host',
      EMULATOR_HOST,
      '--port',
      String(EMULATOR_PORT),
      '--rules',
      RULES_PATH,
      '--project_id',
      DEMO_PROJECT_ID,
      '--single_project_mode',
      '--single_project_mode_error',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  child.stdout?.on('data', (d) => logs.push(d.toString()));
  child.stderr?.on('data', (d) => logs.push(d.toString()));

  let ready = false;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      const res = await httpRequest({ method: 'GET', path: '/' });
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // Wait for socket bind
    }
  }

  if (!ready) {
    child.kill();
    throw new Error(`Firestore Emulator failed to bind ${EMULATOR_HOST}:${EMULATOR_PORT}. Logs:\n${logs.join('')}`);
  }

  return { process: child, logs };
}

export async function runEmulatorVerificationSuite(): Promise<{ passed: number; failed: number }> {
  passed = 0;
  failed = 0;

  // Deterministic test identities
  const tokOwnerAlpha = makeMockJwt({ uid: 'owner_alpha', email: 'owner@alpha.example.com' });
  const tokEditorAlpha = makeMockJwt({ uid: 'editor_alpha', email: 'editor@alpha.example.com' });
  const tokViewerAlpha = makeMockJwt({ uid: 'viewer_alpha', email: 'viewer@alpha.example.com' });
  const tokAssigneeAlpha = makeMockJwt({ uid: 'assignee_alpha', email: 'assignee@alpha.example.com' });
  const tokPendingAlpha = makeMockJwt({ uid: 'pending_alpha', email: 'pending.user@alpha.example.com' });
  const tokViewerBeta = makeMockJwt({ uid: 'viewer_beta', email: 'viewer@beta.example.com' });
  const tokViewerGamma = makeMockJwt({ uid: 'viewer_gamma', email: 'viewer@gamma.example.com' });
  const tokOutsider = makeMockJwt({ uid: 'outsider_1', email: 'outsider@evil.example.com' });
  const tokOrgAdminAlpha = makeMockJwt({ uid: 'org_admin_alpha', email: 'orgadmin@alpha.example.com' });
  const tokPlatformAdmin = makeMockJwt({ uid: 'plat_admin', email: 'admin@echonote.example.com', email_verified: true });

  await clearEmulatorData();

  // Controlled emulator privileged-owner REST seed setup
  await emulatorOwnerSeedDoc('users', 'owner_alpha', { email: 'owner@alpha.example.com', role: 'user', displayName: 'Owner Alpha' });
  await emulatorOwnerSeedDoc('users', 'editor_alpha', { email: 'editor@alpha.example.com', role: 'user', displayName: 'Editor Alpha' });
  await emulatorOwnerSeedDoc('users', 'viewer_alpha', { email: 'viewer@alpha.example.com', role: 'user', displayName: 'Viewer Alpha' });
  await emulatorOwnerSeedDoc('users', 'assignee_alpha', { email: 'assignee@alpha.example.com', role: 'user', displayName: 'Assignee Alpha' });
  await emulatorOwnerSeedDoc('users', 'viewer_beta', { email: 'viewer@beta.example.com', role: 'user', displayName: 'Viewer Beta' });
  await emulatorOwnerSeedDoc('users', 'viewer_gamma', { email: 'viewer@gamma.example.com', role: 'user', displayName: 'Viewer Gamma' });
  await emulatorOwnerSeedDoc('users', 'outsider_1', { email: 'outsider@evil.example.com', role: 'user', displayName: 'Outsider' });
  await emulatorOwnerSeedDoc('users', 'plat_admin', { email: 'admin@echonote.example.com', role: 'admin', accountStatus: 'active', disabled: false });

  await emulatorOwnerSeedDoc('organizations', 'org_alpha', { id: 'org_alpha', name: 'Alpha Org', ownerId: 'owner_alpha', ownerEmail: 'owner@alpha.example.com' });
  await emulatorOwnerSeedDoc('organizations', 'org_beta', { id: 'org_beta', name: 'Beta Org', ownerId: 'viewer_beta', ownerEmail: 'viewer@beta.example.com' });
  await emulatorOwnerSeedDoc('orgMembers', 'owner_alpha_org_alpha', { userId: 'owner_alpha', orgId: 'org_alpha', role: 'owner', status: 'active' });
  await emulatorOwnerSeedDoc('orgMembers', 'org_admin_alpha_org_alpha', { userId: 'org_admin_alpha', orgId: 'org_alpha', role: 'org_admin', status: 'active' });
  await emulatorOwnerSeedDoc('orgMembers', 'editor_alpha_org_alpha', { userId: 'editor_alpha', orgId: 'org_alpha', role: 'member', status: 'active' });
  await emulatorOwnerSeedDoc('orgMembers', 'viewer_alpha_org_alpha', { userId: 'viewer_alpha', orgId: 'org_alpha', role: 'member', status: 'active' });
  await emulatorOwnerSeedDoc('orgMembers', 'assignee_alpha_org_alpha', { userId: 'assignee_alpha', orgId: 'org_alpha', role: 'member', status: 'active' });
  await emulatorOwnerSeedDoc('orgMembers', 'viewer_beta_org_beta', { userId: 'viewer_beta', orgId: 'org_beta', role: 'owner', status: 'active' });

  await emulatorOwnerSeedDoc('projects', 'proj_alpha', { id: 'proj_alpha', name: 'Alpha Project', userId: 'owner_alpha', organizationId: 'org_alpha' });
  await emulatorOwnerSeedDoc('projects', 'proj_beta', { id: 'proj_beta', name: 'Beta Project', userId: 'viewer_beta', organizationId: 'org_beta' });
  await emulatorOwnerSeedDoc('projects', 'proj_gamma', { id: 'proj_gamma', name: 'Gamma Project', userId: 'viewer_gamma' });

  await emulatorOwnerSeedDoc('projectMembers', 'editor_alpha_proj_alpha', { userId: 'editor_alpha', projectId: 'proj_alpha', role: 'editor' });
  await emulatorOwnerSeedDoc('projectMembers', 'viewer_alpha_proj_alpha', { userId: 'viewer_alpha', projectId: 'proj_alpha', role: 'viewer' });
  await emulatorOwnerSeedDoc('projectMembers', 'assignee_alpha_proj_alpha', { userId: 'assignee_alpha', projectId: 'proj_alpha', role: 'viewer' });
  await emulatorOwnerSeedDoc('projectMembers', 'viewer_beta_proj_beta', { userId: 'viewer_beta', projectId: 'proj_beta', role: 'viewer' });
  await emulatorOwnerSeedDoc('projectMembers', 'viewer_gamma_proj_gamma', { userId: 'viewer_gamma', projectId: 'proj_gamma', role: 'viewer' });

  await emulatorOwnerSeedDoc('tasks', 'task_uid_assigned', {
    id: 'task_uid_assigned',
    projectId: 'proj_alpha',
    title: 'UID Assigned Task',
    assigneeId: 'assignee_alpha',
    assigneeEmail: 'Assignee@alpha.example.com',
    status: 'pending',
    createdBy: 'owner_alpha',
  });
  await emulatorOwnerSeedDoc('tasks', 'task_email_only', {
    id: 'task_email_only',
    projectId: 'proj_alpha',
    title: 'Email-Only Assigned Task',
    assigneeId: '',
    assigneeEmail: 'Pending.User@alpha.example.com',
    status: 'pending',
    createdBy: 'owner_alpha',
  });
  await emulatorOwnerSeedDoc('trackingMonitoringJobs', 'job_alpha_1', {
    id: 'job_alpha_1',
    projectId: 'proj_alpha',
    status: 'queued',
  });

  // =========================================================================
  // 4A. Authentication and Tenant Isolation
  // =========================================================================
  console.log('\n--- Section 4A: Authentication & Tenant Isolation ---');
  check('4A.1 Unauthenticated project read denied (403)', (await clientGetDoc('projects', 'proj_alpha')).status === 403);
  check(
    '4A.2 Unauthenticated project create denied (403)',
    (await clientCreateDoc('projects', 'proj_unauth', { name: 'NoAuth', userId: 'x' })).status === 403
  );
  check('4A.3 Authorized project viewer read succeeds (200)', (await clientGetDoc('projects', 'proj_alpha', tokViewerAlpha)).status === 200);
  check('4A.4 Cross-user profile read denied (403)', (await clientGetDoc('users', 'owner_alpha', tokOutsider)).status === 403);
  check('4A.5 Cross-tenant project read denied (403)', (await clientGetDoc('projects', 'proj_alpha', tokViewerBeta)).status === 403);
  check(
    '4A.6 Cross-tenant task create denied (403)',
    (await clientCreateDoc('tasks', 'task_cross', { projectId: 'proj_alpha', title: 'Hijack' }, tokViewerBeta)).status === 403
  );
  check('4A.7 Project viewer can read task (200)', (await clientGetDoc('tasks', 'task_uid_assigned', tokViewerAlpha)).status === 200);
  check(
    '4A.8 Project viewer cannot create task (403)',
    (await clientCreateDoc('tasks', 'task_viewer_bad', { projectId: 'proj_alpha', title: 'Viewer Task' }, tokViewerAlpha)).status === 403
  );
  check(
    '4A.9 Project editor cannot create task directly via client SDK (403)',
    (
      await clientCreateDoc(
        'tasks',
        'task_editor_bad',
        { projectId: 'proj_alpha', title: 'Editor Task', createdBy: 'editor_alpha', status: 'pending' },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4A.10 Project editor cannot update task directly via client SDK (403)',
    (
      await clientUpdateDoc(
        'tasks',
        'task_uid_assigned',
        { status: 'completed', title: 'Direct Client Update' },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4A.11 Project owner cannot delete task directly via client SDK (403)',
    (await clientDeleteDoc('tasks', 'task_uid_assigned', tokOwnerAlpha)).status === 403
  );
  check(
    '4A.12 Project editor cannot create trackingMonitoringJobs directly via client SDK (403)',
    (
      await clientCreateDoc(
        'trackingMonitoringJobs',
        'job_client_bad',
        { projectId: 'proj_alpha', status: 'queued' },
        tokEditorAlpha
      )
    ).status === 403
  );
  const taskListQuery = await runQuery(
    '',
    {
      from: [{ collectionId: 'tasks' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'projectId' },
          op: 'EQUAL',
          value: { stringValue: 'proj_alpha' },
        },
      },
    },
    tokViewerAlpha
  );
  check('4A.12b Authorized project viewer can list project tasks (200)', taskListQuery.status === 200 && taskListQuery.docs.length >= 2);
  check('4A.12c Authorized project viewer can read trackingMonitoringJobs doc (200)', (await clientGetDoc('trackingMonitoringJobs', 'job_alpha_1', tokViewerAlpha)).status === 200);
  const trackingJobsListQuery = await runQuery(
    '',
    {
      from: [{ collectionId: 'trackingMonitoringJobs' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'projectId' },
          op: 'EQUAL',
          value: { stringValue: 'proj_alpha' },
        },
      },
    },
    tokViewerAlpha
  );
  check('4A.12d Authorized project viewer can list trackingMonitoringJobs (200)', trackingJobsListQuery.status === 200 && trackingJobsListQuery.docs.length >= 1);
  check(
    '4A.12e Project editor cannot update trackingMonitoringJobs directly via client SDK (403)',
    (await clientUpdateDoc('trackingMonitoringJobs', 'job_alpha_1', { status: 'completed' }, tokEditorAlpha, ['status'])).status === 403
  );
  check(
    '4A.12f Project owner cannot delete trackingMonitoringJobs directly via client SDK (403)',
    (await clientDeleteDoc('trackingMonitoringJobs', 'job_alpha_1', tokOwnerAlpha)).status === 403
  );

  // =========================================================================
  // 4B. Notifications
  // =========================================================================
  console.log('\n--- Section 4B: Notifications ---');
  check(
    '4B.1 Valid UID task-assignee notification succeeds (200)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_uid_ok',
        {
          projectId: 'proj_alpha',
          taskId: 'task_uid_assigned',
          userId: 'assignee_alpha',
          userEmail: 'assignee@alpha.example.com',
          title: 'Task Assigned',
          message: 'Please review',
          type: 'info',
          isRead: false,
        },
        tokEditorAlpha
      )
    ).status === 200
  );
  check(
    '4B.2 Valid email-only task-assignee notification succeeds case-insensitively (200)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_email_only_ok',
        {
          projectId: 'proj_alpha',
          taskId: 'task_email_only',
          userId: '',
          userEmail: 'pending.user@alpha.example.com',
          title: 'Task Assigned',
          message: 'Pending user invited',
          type: 'info',
          isRead: false,
        },
        tokEditorAlpha
      )
    ).status === 200
  );
  check(
    '4B.3 Valid project owner/member notification without userEmail field succeeds (200)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_no_email_ok',
        {
          projectId: 'proj_alpha',
          taskId: 'task_uid_assigned',
          userId: 'owner_alpha',
          title: 'Owner Notification',
          message: 'Project owner notified',
          type: 'info',
          isRead: false,
        },
        tokEditorAlpha
      )
    ).status === 200
  );
  check(
    '4B.4 Email-only notification to unrelated external email rejected (403)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_ext_email_bad',
        {
          projectId: 'proj_alpha',
          taskId: 'task_email_only',
          userId: '',
          userEmail: 'attacker@evil.example.com',
          title: 'Phish',
          message: 'Spoofed recipient',
          type: 'info',
          isRead: false,
        },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4B.5 Mismatched external email accompanying valid UID rejected (403)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_uid_mismatch_email_bad',
        {
          projectId: 'proj_alpha',
          taskId: 'task_uid_assigned',
          userId: 'assignee_alpha',
          userEmail: 'attacker@evil.example.com',
          title: 'Spoof',
          message: 'UID + wrong email',
          type: 'info',
          isRead: false,
        },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4B.6 Personal notification targeting another user rejected (403)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_personal_cross_bad',
        {
          userId: 'owner_alpha',
          title: 'Cross User',
          message: 'Should fail',
          type: 'info',
          isRead: false,
        },
        tokViewerAlpha
      )
    ).status === 403
  );
  check(
    '4B.7 Unauthorized project viewer cannot create project notification (403)',
    (
      await clientCreateDoc(
        'notifications',
        'notif_viewer_bad',
        {
          projectId: 'proj_alpha',
          taskId: 'task_uid_assigned',
          userId: 'assignee_alpha',
          userEmail: 'assignee@alpha.example.com',
          title: 'Viewer Attempt',
          message: 'Should fail',
          type: 'info',
          isRead: false,
        },
        tokViewerAlpha
      )
    ).status === 403
  );
  check('4B.8 Recipient UID can read notification (200)', (await clientGetDoc('notifications', 'notif_uid_ok', tokAssigneeAlpha)).status === 200);
  check('4B.9 Email-only verified recipient can read notification (200)', (await clientGetDoc('notifications', 'notif_email_only_ok', tokPendingAlpha)).status === 200);
  check('4B.10 Unrelated user cannot read notification (403)', (await clientGetDoc('notifications', 'notif_uid_ok', tokOutsider)).status === 403);
  check(
    '4B.11 Recipient can update isRead only (200)',
    (await clientUpdateDoc('notifications', 'notif_uid_ok', { isRead: true }, tokAssigneeAlpha, ['isRead'])).status === 200
  );
  check(
    '4B.12 Recipient cannot mutate notification message/title (403)',
    (await clientUpdateDoc('notifications', 'notif_uid_ok', { title: 'Tampered' }, tokAssigneeAlpha, ['title'])).status === 403
  );

  // =========================================================================
  // 4C. Search History (Server-Only)
  // =========================================================================
  console.log('\n--- Section 4C: Search History ---');
  await emulatorOwnerSeedDoc('searchHistory', 'sh_alpha_1', {
    id: 'sh_alpha_1',
    userId: 'owner_alpha',
    scope: 'global',
    projectId: null,
    query: 'roadmap',
    lastUsedAt: '2026-11-12T10:00:00.000Z',
  });
  check('4C.1 Direct Client SDK read on searchHistory denied (403)', (await clientGetDoc('searchHistory', 'sh_alpha_1', tokOwnerAlpha)).status === 403);
  check(
    '4C.2 Direct Client SDK create on searchHistory denied (403)',
    (await clientCreateDoc('searchHistory', 'sh_new', { userId: 'owner_alpha', query: 'x', scope: 'global' }, tokOwnerAlpha)).status === 403
  );
  check(
    '4C.3 Direct Client SDK update on searchHistory denied (403)',
    (await clientUpdateDoc('searchHistory', 'sh_alpha_1', { query: 'edited' }, tokOwnerAlpha, ['query'])).status === 403
  );
  check('4C.4 Direct Client SDK delete on searchHistory denied (403)', (await clientDeleteDoc('searchHistory', 'sh_alpha_1', tokOwnerAlpha)).status === 403);

  // =========================================================================
  // 4D. Decision History
  // =========================================================================
  console.log('\n--- Section 4D: Decision History ---');
  await emulatorOwnerSeedDoc('decisionHistory', 'dec_personal_1', {
    id: 'dec_personal_1',
    userId: 'owner_alpha',
    projectId: null,
    title: 'Personal Decision',
    inputType: 'transcript',
    inputText: 'Private notes',
    output: { summary: 'Ok' },
    createdAt: '2026-11-12T09:00:00.000Z',
  });
  await emulatorOwnerSeedDoc('decisionHistory', 'dec_project_1', {
    id: 'dec_project_1',
    userId: 'owner_alpha',
    projectId: 'proj_alpha',
    title: 'Alpha Decision',
    inputType: 'summary',
    inputText: 'Team summary',
    output: { summary: 'Approved' },
    createdAt: '2026-11-12T10:00:00.000Z',
  });
  check('4D.1 Owner reads personal decision (200)', (await clientGetDoc('decisionHistory', 'dec_personal_1', tokOwnerAlpha)).status === 200);
  check('4D.2 Teammate cannot read personal decision without projectId (403)', (await clientGetDoc('decisionHistory', 'dec_personal_1', tokViewerAlpha)).status === 403);
  check('4D.3 Authorized project viewer reads project decision (200)', (await clientGetDoc('decisionHistory', 'dec_project_1', tokViewerAlpha)).status === 200);
  check('4D.4 Outsider cannot read project decision (403)', (await clientGetDoc('decisionHistory', 'dec_project_1', tokOutsider)).status === 403);
  check(
    '4D.5 Unauthorized viewer cannot create project decision (403)',
    (
      await clientCreateDoc(
        'decisionHistory',
        'dec_bad_create',
        { userId: 'viewer_alpha', projectId: 'proj_alpha', title: 'X', inputType: 'summary', inputText: 'Y', output: {} },
        tokViewerAlpha
      )
    ).status === 403
  );
  check(
    '4D.6 Owner update on decisionHistory denied (immutable, 403)',
    (await clientUpdateDoc('decisionHistory', 'dec_personal_1', { title: 'Edited' }, tokOwnerAlpha, ['title'])).status === 403
  );

  // =========================================================================
  // 4E. Recordings & Meeting Sessions
  // =========================================================================
  console.log('\n--- Section 4E: Recordings & Meeting Sessions ---');
  await emulatorOwnerSeedDoc('recordings', 'rec_personal_1', {
    id: 'rec_personal_1',
    userId: 'owner_alpha',
    projectId: null,
    title: 'Personal Recording',
    createdAt: '2026-11-12T08:00:00.000Z',
  });
  await emulatorOwnerSeedDoc('recordings', 'rec_shared_1', {
    id: 'rec_shared_1',
    userId: 'owner_alpha',
    projectId: 'proj_alpha',
    projectIds: ['proj_alpha', 'proj_beta', 'proj_gamma'],
    organizationId: 'org_alpha',
    title: 'Shared Alpha Recording',
    createdAt: '2026-11-12T09:00:00.000Z',
  });
  await emulatorOwnerSeedDoc('meetingSessions', 'sess_shared_1', {
    id: 'sess_shared_1',
    userId: 'owner_alpha',
    projectId: 'proj_alpha',
    projectIds: ['proj_alpha', 'proj_beta', 'proj_gamma'],
    organizationId: 'org_alpha',
    title: 'Shared Session',
  });

  check('4E.1 Owner reads personal recording (200)', (await clientGetDoc('recordings', 'rec_personal_1', tokOwnerAlpha)).status === 200);
  check('4E.2 Primary-project viewer reads recording (200)', (await clientGetDoc('recordings', 'rec_shared_1', tokViewerAlpha)).status === 200);
  const r4e3 = await clientGetDoc('recordings', 'rec_shared_1', tokViewerBeta);
  check('4E.3 Secondary-project ([1]) viewer reads shared recording (200)', r4e3.status === 200, JSON.stringify(r4e3.body));
  const r4e4 = await clientGetDoc('meetingSessions', 'sess_shared_1', tokViewerBeta);
  check('4E.4 Secondary-project ([1]) viewer reads shared meetingSession (200)', r4e4.status === 200, JSON.stringify(r4e4.body));
  check('4E.5 Project beyond [0..1] ([2]=proj_gamma) fails closed on recording (403)', (await clientGetDoc('recordings', 'rec_shared_1', tokViewerGamma)).status === 403);
  check('4E.6 Project beyond [0..1] ([2]=proj_gamma) fails closed on meetingSession (403)', (await clientGetDoc('meetingSessions', 'sess_shared_1', tokViewerGamma)).status === 403);
  check('4E.7 Unauthorized outsider denied on shared recording (403)', (await clientGetDoc('recordings', 'rec_shared_1', tokOutsider)).status === 403);
  check(
    '4E.8 Client create cannot inject arbitrary multi-project projectIds (403)',
    (
      await clientCreateDoc(
        'recordings',
        'rec_multi_create_bad',
        { userId: 'editor_alpha', projectId: 'proj_alpha', projectIds: ['proj_alpha', 'proj_beta'], title: 'Inject' },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4E.9 Client update cannot mutate projectIds on recording (403)',
    (await clientUpdateDoc('recordings', 'rec_shared_1', { projectIds: ['proj_alpha', 'proj_outsider'] }, tokOwnerAlpha, ['projectIds'])).status === 403
  );
  check(
    '4E.10 Client update cannot mutate projectId/userId on meetingSession (403)',
    (await clientUpdateDoc('meetingSessions', 'sess_shared_1', { projectId: 'proj_beta' }, tokOwnerAlpha, ['projectId'])).status === 403
  );
  check(
    '4E.11 Client owner cannot directly update recording title (server-authoritative, 403)',
    (await clientUpdateDoc('recordings', 'rec_personal_1', { title: 'Updated Personal Title' }, tokOwnerAlpha, ['title'])).status === 403
  );
  const recArrayContainsQuery = await runQuery(
    '',
    {
      from: [{ collectionId: 'recordings' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'projectIds' },
          op: 'ARRAY_CONTAINS',
          value: { stringValue: 'proj_beta' },
        },
      },
    },
    tokViewerBeta
  );
  check('4E.12 Client list query using projectIds array-contains fails closed (403)', recArrayContainsQuery.status === 403);
  const recOwnerListQuery = await runQuery(
    '',
    {
      from: [{ collectionId: 'recordings' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'userId' },
          op: 'EQUAL',
          value: { stringValue: 'owner_alpha' },
        },
      },
    },
    tokOwnerAlpha
  );
  check('4E.13 Owner list query where userId == uid succeeds (200)', recOwnerListQuery.status === 200 && recOwnerListQuery.docs.length === 2);

  // =========================================================================
  // 4F. Onboarding Fields
  // =========================================================================
  console.log('\n--- Section 4F: Onboarding Fields ---');
  check(
    '4F.1 User can update permitted displayName field (200)',
    (await clientUpdateDoc('users', 'viewer_alpha', { displayName: 'Viewer Updated' }, tokViewerAlpha, ['displayName'])).status === 200
  );
  check(
    '4F.2 User cannot set onboardingCompleted on profile create (403)',
    (
      await clientCreateDoc(
        'users',
        'pending_alpha',
        { email: 'pending.user@alpha.example.com', onboardingCompleted: true },
        tokPendingAlpha
      )
    ).status === 403
  );
  check(
    '4F.3 User cannot modify onboardingCompleted on profile update (403)',
    (await clientUpdateDoc('users', 'viewer_alpha', { onboardingCompleted: true }, tokViewerAlpha, ['onboardingCompleted'])).status === 403
  );
  check(
    '4F.4 User cannot modify onboardingCompletedAt on profile update (403)',
    (
      await clientUpdateDoc(
        'users',
        'viewer_alpha',
        { onboardingCompletedAt: '2026-11-12T10:00:00.000Z' },
        tokViewerAlpha,
        ['onboardingCompletedAt']
      )
    ).status === 403
  );

  // =========================================================================
  // 4G. Demo-Data Restrictions (including departments.projectIds lengths)
  // =========================================================================
  console.log('\n--- Section 4G: Demo-Data Restrictions ---');
  check(
    '4G.1 demo-* document ID rejected (403)',
    (await clientCreateDoc('projects', 'demo-proj-1', { name: 'Demo', userId: 'owner_alpha' }, tokOwnerAlpha)).status === 403
  );
  check(
    '4G.2 demo_* document ID rejected (403)',
    (await clientCreateDoc('tasks', 'demo_task_1', { projectId: 'proj_alpha', title: 'Demo Task' }, tokEditorAlpha)).status === 403
  );
  check(
    '4G.3 isDemo: true rejected on legitimate ID (403)',
    (await clientCreateDoc('projects', 'proj_real_1', { name: 'Real', userId: 'owner_alpha', isDemo: true }, tokOwnerAlpha)).status === 403
  );
  check(
    '4G.4 Legitimate ID proj_alpha_1 succeeds (200)',
    (await clientCreateDoc('projects', 'proj_alpha_1', { name: 'Alpha One', userId: 'owner_alpha', organizationId: 'org_alpha' }, tokOwnerAlpha)).status === 200
  );
  check(
    '4G.5 Legitimate ID test-demo succeeds (200)',
    (await clientCreateDoc('projects', 'test-demo', { name: 'Test Demo Suffix', userId: 'owner_alpha', organizationId: 'org_alpha' }, tokOwnerAlpha)).status === 200
  );
  check(
    '4G.6 Task with demo-* sourceDecisionId rejected (403)',
    (
      await clientCreateDoc(
        'tasks',
        'task_bad_src',
        { projectId: 'proj_alpha', title: 'Bad Source', sourceDecisionId: 'demo-dec-1', createdBy: 'editor_alpha' },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4G.7 Task create with non-empty prerequisiteTaskIds rejected (403)',
    (
      await clientCreateDoc(
        'tasks',
        'task_bad_prereq',
        { projectId: 'proj_alpha', title: 'Bad Prereq', prerequisiteTaskIds: ['task_uid_assigned'], createdBy: 'editor_alpha' },
        tokEditorAlpha
      )
    ).status === 403
  );
  check(
    '4G.8 Task update modifying prerequisiteTaskIds rejected (403)',
    (
      await clientUpdateDoc('tasks', 'task_uid_assigned', { prerequisiteTaskIds: ['task_email_only'] }, tokEditorAlpha, ['prerequisiteTaskIds'])
    ).status === 403
  );

  // departments.projectIds lengths: 0, 1, 2, 19, 20 allowed; 20 with demo-* or length 21 rejected
  for (const len of [0, 1, 2, 19, 20]) {
    const projectIds = Array.from({ length: len }, (_, i) => `proj_${i}`);
    const res = await clientCreateDoc(
      'departments',
      `dept_len_${len}`,
      { id: `dept_len_${len}`, orgId: 'org_alpha', name: `Dept ${len}`, projectIds },
      tokOrgAdminAlpha
    );
    check(`4G.9.${len} departments.projectIds length ${len} succeeds (200)`, res.status === 200, `status=${res.status} body=${JSON.stringify(res.body)}`);
  }
  const lateDemo = [...Array.from({ length: 19 }, (_, i) => `proj_${i}`), 'demo-late'];
  check(
    '4G.10 departments.projectIds length 20 with demo-* at index 19 rejected (403)',
    (
      await clientCreateDoc(
        'departments',
        'dept_late_demo',
        { id: 'dept_late_demo', orgId: 'org_alpha', name: 'Bad Dept', projectIds: lateDemo },
        tokOrgAdminAlpha
      )
    ).status === 403
  );
  const len21 = Array.from({ length: 21 }, (_, i) => `proj_${i}`);
  check(
    '4G.11 departments.projectIds length 21 rejected fail-closed (403)',
    (
      await clientCreateDoc(
        'departments',
        'dept_len_21',
        { id: 'dept_len_21', orgId: 'org_alpha', name: 'Too Many', projectIds: len21 },
        tokOrgAdminAlpha
      )
    ).status === 403
  );

  // =========================================================================
  // 4H & 4I. Server-Only Collections, Legacy Collections & Overlapping Rules
  // =========================================================================
  console.log('\n--- Section 4H & 4I: Server-Only, Legacy & Overlapping Rule Behavior ---');
  const serverOnlyPaths = [
    { col: 'continuityResolutions', id: 'cr_1' },
    { col: 'meetingSnapshots', id: 'ms_1' },
    { col: 'projects/proj_alpha/meetingSnapshots', id: 'pms_1' },
    { col: 'projects/proj_alpha/followUpRecommendations', id: 'rec_1' },
    { col: 'projects/proj_alpha/notificationOutcomes', id: 'no_1' },
    { col: 'recurringSchedules', id: 'rs_1' },
    { col: 'recurringScheduleOccurrences', id: 'rso_1' },
    { col: 'generatedReports', id: 'gr_1' },
    { col: 'reportDeliveries', id: 'rd_1' },
    { col: 'taskNotifications', id: 'tn_1' },
    { col: 'trackingActiveProjectLocks', id: 'lock_1' },
    { col: 'transcription_quota_reservations', id: 'tqr_1' },
    { col: 'transcription_reservations', id: 'tr_1' },
    { col: 'zoom_import_jobs', id: 'zoom_1' },
    { col: 'projectTasks', id: 'pt_1' },
    { col: 'projects/proj_alpha/tasks', id: 'subtask_1' },
  ];

  for (const target of serverOnlyPaths) {
    await emulatorOwnerSeedDoc(target.col, target.id, {
      id: target.id,
      userId: 'owner_alpha',
      projectId: 'proj_alpha',
      organizationId: 'org_alpha',
    });

    const rOwnerGet = await clientGetDoc(target.col, target.id, tokOwnerAlpha);
    const rAdminGet = await clientGetDoc(target.col, target.id, tokPlatformAdmin);
    const rCreate = await clientCreateDoc(target.col, `${target.id}_c`, { userId: 'owner_alpha', projectId: 'proj_alpha' }, tokOwnerAlpha);
    const rUpdate = await clientUpdateDoc(target.col, target.id, { userId: 'owner_alpha' }, tokOwnerAlpha, ['userId']);
    const rDelete = await clientDeleteDoc(target.col, target.id, tokPlatformAdmin);

    const allDenied =
      rOwnerGet.status === 403 &&
      rAdminGet.status === 403 &&
      rCreate.status === 403 &&
      rUpdate.status === 403 &&
      rDelete.status === 403;
    check(
      `4H/I Server-only ${target.col} denies owner & platform-admin client CRUD (all 403)`,
      allDenied,
      `statuses=[${rOwnerGet.status},${rAdminGet.status},${rCreate.status},${rUpdate.status},${rDelete.status}]`
    );
  }

  // =========================================================================
  // 5. Actual Firestore Query & Index Verification
  // =========================================================================
  console.log('\n--- Section 5: Index Query Execution Verification ---');
  await emulatorOwnerSeedDoc('searchHistory', 'sh_idx_1', {
    id: 'sh_idx_1',
    userId: 'owner_alpha',
    scope: 'project',
    projectId: 'proj_alpha',
    query: 'q1',
    lastUsedAt: '2026-11-12T10:05:00.000Z',
  });
  await emulatorOwnerSeedDoc('searchHistory', 'sh_idx_2', {
    id: 'sh_idx_2',
    userId: 'owner_alpha',
    scope: 'global',
    projectId: null,
    query: 'q2',
    lastUsedAt: '2026-11-12T10:10:00.000Z',
  });
  await emulatorOwnerSeedDoc('recurringSchedules', 'rs_due_1', {
    id: 'rs_due_1',
    active: true,
    nextRunAt: '2026-11-12T09:00:00.000Z',
  });
  await emulatorOwnerSeedDoc('transactions', 'tx_1', {
    id: 'tx_1',
    userId: 'owner_alpha',
    amount: 1900,
    createdAt: '2026-11-12T10:00:00.000Z',
    status: 'paid',
  });

  // 5.1 searchHistory: userId ==, orderBy lastUsedAt DESC (emulator privileged-owner REST query)
  const qSh1 = await runQuery(
    '',
    {
      from: [{ collectionId: 'searchHistory' }],
      where: { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
      orderBy: [{ field: { fieldPath: 'lastUsedAt' }, direction: 'DESCENDING' }],
    },
    'owner'
  );
  check('5.1 searchHistory (userId ASC, lastUsedAt DESC) executes cleanly', qSh1.status === 200 && qSh1.docs.length >= 2);

  // 5.2 searchHistory: userId ==, scope ==, orderBy lastUsedAt DESC
  const qSh2 = await runQuery(
    '',
    {
      from: [{ collectionId: 'searchHistory' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
            { fieldFilter: { field: { fieldPath: 'scope' }, op: 'EQUAL', value: { stringValue: 'project' } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: 'lastUsedAt' }, direction: 'DESCENDING' }],
    },
    'owner'
  );
  check('5.2 searchHistory (userId ASC, scope ASC, lastUsedAt DESC) executes cleanly', qSh2.status === 200 && qSh2.docs.length === 1);

  // 5.3 searchHistory: userId ==, scope ==, projectId ==, orderBy lastUsedAt DESC
  const qSh3 = await runQuery(
    '',
    {
      from: [{ collectionId: 'searchHistory' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
            { fieldFilter: { field: { fieldPath: 'scope' }, op: 'EQUAL', value: { stringValue: 'project' } } },
            { fieldFilter: { field: { fieldPath: 'projectId' }, op: 'EQUAL', value: { stringValue: 'proj_alpha' } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: 'lastUsedAt' }, direction: 'DESCENDING' }],
    },
    'owner'
  );
  check('5.3 searchHistory (userId ASC, scope ASC, projectId ASC, lastUsedAt DESC) executes cleanly', qSh3.status === 200 && qSh3.docs.length === 1);

  // 5.4 searchHistory: userId ==, projectId ==, orderBy lastUsedAt DESC
  const qSh4 = await runQuery(
    '',
    {
      from: [{ collectionId: 'searchHistory' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
            { fieldFilter: { field: { fieldPath: 'projectId' }, op: 'EQUAL', value: { stringValue: 'proj_alpha' } } },
          ],
        },
      },
      orderBy: [{ field: { fieldPath: 'lastUsedAt' }, direction: 'DESCENDING' }],
    },
    'owner'
  );
  check('5.4 searchHistory (userId ASC, projectId ASC, lastUsedAt DESC) executes cleanly', qSh4.status === 200 && qSh4.docs.length === 1);

  // 5.5 decisionHistory (Client SDK): userId ==, orderBy createdAt DESC
  const qDecDesc = await runQuery(
    '',
    {
      from: [{ collectionId: 'decisionHistory' }],
      where: { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
    },
    tokOwnerAlpha
  );
  check('5.5 decisionHistory client query (userId ASC, createdAt DESC) succeeds', qDecDesc.status === 200 && qDecDesc.docs.length === 2);

  // 5.6 decisionHistory (Client SDK): userId ==, orderBy createdAt ASC
  const qDecAsc = await runQuery(
    '',
    {
      from: [{ collectionId: 'decisionHistory' }],
      where: { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'ASCENDING' }],
    },
    tokOwnerAlpha
  );
  check('5.6 decisionHistory client query (userId ASC, createdAt ASC) succeeds', qDecAsc.status === 200 && qDecAsc.docs.length === 2);

  // 5.7 recurringSchedules: active == true, nextRunAt <= nowIso
  const qRecSched = await runQuery(
    '',
    {
      from: [{ collectionId: 'recurringSchedules' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'active' }, op: 'EQUAL', value: { booleanValue: true } } },
            { fieldFilter: { field: { fieldPath: 'nextRunAt' }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: '2026-11-12T12:00:00.000Z' } } },
          ],
        },
      },
    },
    'owner'
  );
  check('5.7 recurringSchedules (active ASC, nextRunAt ASC) executes cleanly', qRecSched.status === 200 && qRecSched.docs.length === 1);

  // 5.8 transactions (Client SDK): userId ==, orderBy createdAt DESC
  const qTx = await runQuery(
    '',
    {
      from: [{ collectionId: 'transactions' }],
      where: { fieldFilter: { field: { fieldPath: 'userId' }, op: 'EQUAL', value: { stringValue: 'owner_alpha' } } },
      orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
    },
    tokOwnerAlpha
  );
  check('5.8 transactions client query (userId ASC, createdAt DESC) succeeds', qTx.status === 200 && qTx.docs.length === 1);

  // -------------------------------------------------------------------------
  // Section 6: Project Scheduling Rules (Step 3.2)
  // -------------------------------------------------------------------------
  console.log('\n[Section 6] Verifying Step 3.2 Project Scheduling Security Rules...');
  const patchProjStart = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { startDate: '2026-06-01' },
    tokOwnerAlpha,
    ['startDate']
  );
  check('6.1 Authorized owner cannot directly set/change project startDate (403)', patchProjStart.status === 403);

  const patchProjEnd = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { endDate: '2026-06-30' },
    tokOwnerAlpha,
    ['endDate']
  );
  check('6.2 Authorized owner cannot directly set/change project endDate (403)', patchProjEnd.status === 403);

  const patchProjDesc = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { description: 'Updated unrelated project description' },
    tokOwnerAlpha,
    ['description']
  );
  check('6.3 Authorized owner can still update unrelated project fields on legacy project without dates (200)', patchProjDesc.status === 200);

  const patchProjOutsider = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { description: 'Outsider hijack' },
    tokOutsider,
    ['description']
  );
  check('6.4 Unauthorized user remains denied on project update (403)', patchProjOutsider.status === 403);

  const patchProjDescAndStart = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { description: 'Combined desc + start', startDate: '2026-06-01' },
    tokOwnerAlpha,
    ['description', 'startDate']
  );
  check('6.5 Owner updating description and startDate together is denied (403)', patchProjDescAndStart.status === 403);

  const patchProjDescAndEnd = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { description: 'Combined desc + end', endDate: '2026-06-30' },
    tokOwnerAlpha,
    ['description', 'endDate']
  );
  check('6.6 Owner updating description and endDate together is denied (403)', patchProjDescAndEnd.status === 403);

  const patchProjEditorStart = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { startDate: '2026-06-01' },
    tokEditorAlpha,
    ['startDate']
  );
  check('6.7 Authorized editor attempting direct startDate change is denied (403)', patchProjEditorStart.status === 403);

  const patchProjEditorEnd = await clientUpdateDoc(
    'projects',
    'proj_alpha',
    { endDate: '2026-06-30' },
    tokEditorAlpha,
    ['endDate']
  );
  check('6.8 Authorized editor attempting direct endDate change is denied (403)', patchProjEditorEnd.status === 403);

  // -------------------------------------------------------------------------
  // Section 7: Workstream 4 Batch 2 — Team Plan & Email-less Profile Rules
  // -------------------------------------------------------------------------
  console.log('\n[Section 7] Verifying WS4 Batch 2 User Profile Rules (Team Plan & Email-less)...');

  // Scenario A: Team profile
  const tokTeamUser = makeMockJwt({ uid: 'user_team_1', email: 'team1@alpha.example.com' });
  await emulatorOwnerSeedDoc('users', 'user_team_1', {
    uid: 'user_team_1',
    email: 'team1@alpha.example.com',
    role: 'user',
    plan: 'team',
    displayName: 'Team User',
  });

  const teamAuxRes = await clientUpdateDoc(
    'users',
    'user_team_1',
    { photoURL: 'https://example.com/team1.png' },
    tokTeamUser,
    ['photoURL']
  );
  check('7.1 (Scenario A) Team profile updating photoURL succeeds (200)', teamAuxRes.status === 200);

  const teamNameRes = await clientUpdateDoc(
    'users',
    'user_team_1',
    { displayName: 'Team User Updated' },
    tokTeamUser,
    ['displayName']
  );
  check('7.2 (Scenario A) Team profile updating displayName succeeds (200)', teamNameRes.status === 200);

  const teamPlanEsc = await clientUpdateDoc(
    'users',
    'user_team_1',
    { plan: 'enterprise' },
    tokTeamUser,
    ['plan']
  );
  check('7.3 (Scenario A) Team profile updating plan is denied (403)', teamPlanEsc.status === 403);

  const teamRoleEsc = await clientUpdateDoc(
    'users',
    'user_team_1',
    { role: 'admin' },
    tokTeamUser,
    ['role']
  );
  check('7.4 (Scenario A) Team profile updating role is denied (403)', teamRoleEsc.status === 403);

  // Scenario B: Absent email
  const tokNoEmail = makeMockJwt({ uid: 'user_no_email', email: '', email_verified: false });
  await emulatorOwnerSeedDoc('users', 'user_no_email', {
    uid: 'user_no_email',
    role: 'user',
    plan: 'free',
    displayName: 'No Email User',
  });

  const noEmailAuxRes = await clientUpdateDoc(
    'users',
    'user_no_email',
    { photoURL: 'https://example.com/noemail.png' },
    tokNoEmail,
    ['photoURL']
  );
  check('7.5 (Scenario B) Absent-email profile updating photoURL succeeds (200)', noEmailAuxRes.status === 200);

  const noEmailNameRes = await clientUpdateDoc(
    'users',
    'user_no_email',
    { displayName: 'No Email Updated' },
    tokNoEmail,
    ['displayName']
  );
  check('7.6 (Scenario B) Absent-email profile updating displayName succeeds (200)', noEmailNameRes.status === 200);

  const noEmailAddEmailAndPlanEsc = await clientUpdateDoc(
    'users',
    'user_no_email',
    { email: 'added@alpha.example.com', plan: 'pro' },
    tokNoEmail,
    ['email', 'plan']
  );
  check('7.7 (Scenario B) Absent-email adding email + escalating plan is denied (403)', noEmailAddEmailAndPlanEsc.status === 403);

  const noEmailAddValidEmail = await clientUpdateDoc(
    'users',
    'user_no_email',
    { email: 'added@alpha.example.com' },
    tokNoEmail,
    ['email']
  );
  check('7.8 (Scenario B) Absent-email adding an email is denied (403)', noEmailAddValidEmail.status === 403);

  const teamChangeEmail = await clientUpdateDoc(
    'users',
    'user_team_1',
    { email: 'other@alpha.example.com' },
    tokTeamUser,
    ['email']
  );
  check('7.8b Changing existing email to another address is denied (403)', teamChangeEmail.status === 403);

  const teamRemoveEmail = await clientUpdateDoc(
    'users',
    'user_team_1',
    {},
    tokTeamUser,
    ['email']
  );
  check('7.8c Removing existing email is denied (403)', teamRemoveEmail.status === 403);

  const teamEmptyEmail = await clientUpdateDoc(
    'users',
    'user_team_1',
    { email: '' },
    tokTeamUser,
    ['email']
  );
  check('7.8d Replacing existing email with empty string is denied (403)', teamEmptyEmail.status === 403);

  const noEmailPlanEsc = await clientUpdateDoc(
    'users',
    'user_no_email',
    { plan: 'pro' },
    tokNoEmail,
    ['plan']
  );
  check('7.9 (Scenario B) Absent-email updating plan is denied (403)', noEmailPlanEsc.status === 403);

  const noEmailRoleEsc = await clientUpdateDoc(
    'users',
    'user_no_email',
    { role: 'admin' },
    tokNoEmail,
    ['role']
  );
  check('7.10 (Scenario B) Absent-email updating role is denied (403)', noEmailRoleEsc.status === 403);

  // Scenario C: Empty email
  const tokEmptyEmail = makeMockJwt({ uid: 'user_empty_email', email: '', email_verified: false });
  await emulatorOwnerSeedDoc('users', 'user_empty_email', {
    uid: 'user_empty_email',
    email: '',
    role: 'user',
    plan: 'free',
    displayName: 'Empty Email User',
  });

  const emptyEmailAuxRes = await clientUpdateDoc(
    'users',
    'user_empty_email',
    { photoURL: 'https://example.com/emptyemail.png' },
    tokEmptyEmail,
    ['photoURL']
  );
  check('7.11 (Scenario C) Empty-email profile updating photoURL succeeds (200)', emptyEmailAuxRes.status === 200);

  const emptyEmailNameRes = await clientUpdateDoc(
    'users',
    'user_empty_email',
    { displayName: 'Empty Email Updated' },
    tokEmptyEmail,
    ['displayName']
  );
  check('7.12 (Scenario C) Empty-email profile updating displayName succeeds (200)', emptyEmailNameRes.status === 200);

  const emptyEmailPlanEsc = await clientUpdateDoc(
    'users',
    'user_empty_email',
    { plan: 'pro' },
    tokEmptyEmail,
    ['plan']
  );
  check('7.13 (Scenario C) Empty-email updating plan is denied (403)', emptyEmailPlanEsc.status === 403);

  const emptyEmailRoleEsc = await clientUpdateDoc(
    'users',
    'user_empty_email',
    { role: 'admin' },
    tokEmptyEmail,
    ['role']
  );
  check('7.14 (Scenario C) Empty-email updating role is denied (403)', emptyEmailRoleEsc.status === 403);

  // Scenario D: Client-side creation contract remains unchanged
  const tokCreateNoEmail = makeMockJwt({ uid: 'user_create_no_email', email: '', email_verified: false });
  const createNoEmailRes = await clientCreateDoc(
    'users',
    'user_create_no_email',
    { uid: 'user_create_no_email', role: 'user', plan: 'free' },
    tokCreateNoEmail
  );
  check('7.15 (Scenario D) Client-side create without email remains denied (403)', createNoEmailRes.status === 403);

  const tokCreateEmptyEmail = makeMockJwt({ uid: 'user_create_empty_email', email: '', email_verified: false });
  const createEmptyEmailRes = await clientCreateDoc(
    'users',
    'user_create_empty_email',
    { uid: 'user_create_empty_email', email: '', role: 'user', plan: 'free' },
    tokCreateEmptyEmail
  );
  check('7.16 (Scenario D) Client-side create with empty email remains denied (403)', createEmptyEmailRes.status === 403);

  const tokCreatePaid = makeMockJwt({ uid: 'user_create_paid', email: 'paidcreate@alpha.example.com' });
  const createPaidRes = await clientCreateDoc(
    'users',
    'user_create_paid',
    { uid: 'user_create_paid', email: 'paidcreate@alpha.example.com', role: 'user', plan: 'team' },
    tokCreatePaid
  );
  check('7.17 (Scenario D) Client-side create with non-free plan (team) remains denied (403)', createPaidRes.status === 403);

  // Scenario E: Cross-user isolation
  const crossReadTeam = await clientGetDoc('users', 'user_team_1', tokOutsider);
  check('7.18 (Scenario E) Cross-user read of user_team_1 is denied (403)', crossReadTeam.status === 403);

  const crossUpdateTeam = await clientUpdateDoc(
    'users',
    'user_team_1',
    { displayName: 'Hijacked' },
    tokOutsider,
    ['displayName']
  );
  check('7.19 (Scenario E) Cross-user update of user_team_1 is denied (403)', crossUpdateTeam.status === 403);

  // -------------------------------------------------------------------------
  // Section 8: Workstream 4B Batch 1 — Firestore Billing Security Remediation
  // -------------------------------------------------------------------------
  console.log('\n[Section 8] Verifying WS4B Batch 1 Billing Security Rules...');

  const tokBillingUser = makeMockJwt({ uid: 'billing_user_1', email: 'billing1@alpha.example.com' });
  await emulatorOwnerSeedDoc('users', 'billing_user_1', {
    uid: 'billing_user_1',
    email: 'billing1@alpha.example.com',
    role: 'user',
    plan: 'free',
    displayName: 'Billing User',
    monthlyMinuteLimit: 60,
    monthlyThinkingLimit: 10,
    minuteTopupBalance: 15,
    extraMinutes: 15,
    thinkingTopupBalance: 5,
    monthlyMinutesUsed: 42,
    minutesUsed: 42,
    monthlyThinkingUsed: 7,
    thinkingUsed: 7,
    aiRequestReservedCount: 2,
    aiTopupReservedCount: 1,
    transcriptionReservedMinutes: 5,
    billingCycle: 'monthly',
    nextRefreshDate: '2026-12-01T00:00:00.000Z',
    planExpiresAt: '2026-12-01T00:00:00.000Z',
    subscriptionStartDate: '2026-11-01T00:00:00.000Z',
    billingStartDate: '2026-11-01T00:00:00.000Z',
  });

  // 8.1-8.3: Top-up balance tampering
  check(
    '8.1 User cannot increase minuteTopupBalance (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { minuteTopupBalance: 9999 }, tokBillingUser, ['minuteTopupBalance'])).status === 403
  );
  check(
    '8.2 User cannot increase extraMinutes (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { extraMinutes: 9999 }, tokBillingUser, ['extraMinutes'])).status === 403
  );
  check(
    '8.3 User cannot increase thinkingTopupBalance (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { thinkingTopupBalance: 5000 }, tokBillingUser, ['thinkingTopupBalance'])).status === 403
  );

  // 8.4-8.7: Usage counter reset tampering
  check(
    '8.4 User cannot reset monthlyMinutesUsed (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { monthlyMinutesUsed: 0 }, tokBillingUser, ['monthlyMinutesUsed'])).status === 403
  );
  check(
    '8.5 User cannot reset minutesUsed (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { minutesUsed: 0 }, tokBillingUser, ['minutesUsed'])).status === 403
  );
  check(
    '8.6 User cannot reset monthlyThinkingUsed (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { monthlyThinkingUsed: 0 }, tokBillingUser, ['monthlyThinkingUsed'])).status === 403
  );
  check(
    '8.7 User cannot reset thinkingUsed (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { thinkingUsed: 0 }, tokBillingUser, ['thinkingUsed'])).status === 403
  );

  // 8.8-8.10: Reservation counter tampering
  check(
    '8.8 User cannot modify aiRequestReservedCount (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { aiRequestReservedCount: 0 }, tokBillingUser, ['aiRequestReservedCount'])).status === 403
  );
  check(
    '8.9 User cannot modify aiTopupReservedCount (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { aiTopupReservedCount: 0 }, tokBillingUser, ['aiTopupReservedCount'])).status === 403
  );
  check(
    '8.10 User cannot modify transcriptionReservedMinutes (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { transcriptionReservedMinutes: 0 }, tokBillingUser, ['transcriptionReservedMinutes'])).status === 403
  );

  // 8.11-8.15: Billing-cycle & expiry tampering
  check(
    '8.11 User cannot modify billingCycle (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { billingCycle: 'yearly' }, tokBillingUser, ['billingCycle'])).status === 403
  );
  check(
    '8.12 User cannot modify nextRefreshDate (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { nextRefreshDate: '2099-01-01T00:00:00.000Z' }, tokBillingUser, ['nextRefreshDate'])).status === 403
  );
  check(
    '8.13 User cannot modify planExpiresAt (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { planExpiresAt: '2099-01-01T00:00:00.000Z' }, tokBillingUser, ['planExpiresAt'])).status === 403
  );
  check(
    '8.14 User cannot modify subscriptionStartDate (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { subscriptionStartDate: '2020-01-01T00:00:00.000Z' }, tokBillingUser, ['subscriptionStartDate'])).status === 403
  );
  check(
    '8.15 User cannot modify billingStartDate (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { billingStartDate: '2020-01-01T00:00:00.000Z' }, tokBillingUser, ['billingStartDate'])).status === 403
  );

  // 8.16-8.18: Existing restrictions preserved
  check(
    '8.16 User cannot modify plan (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { plan: 'enterprise' }, tokBillingUser, ['plan'])).status === 403
  );
  check(
    '8.17 User cannot modify subscriptionId (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { subscriptionId: 'sub_fake_123' }, tokBillingUser, ['subscriptionId'])).status === 403
  );
  check(
    '8.18 User cannot modify monthlyMinuteLimit or monthlyThinkingLimit (403)',
    (await clientUpdateDoc('users', 'billing_user_1', { monthlyMinuteLimit: 99999, monthlyThinkingLimit: 99999 }, tokBillingUser, ['monthlyMinuteLimit', 'monthlyThinkingLimit'])).status === 403
  );

  // 8.19-8.22: User document creation billing protection & legitimate registration
  const tokNewCreateTopup = makeMockJwt({ uid: 'new_create_topup', email: 'newtopup@alpha.example.com' });
  check(
    '8.19 User cannot set minuteTopupBalance during profile creation (403)',
    (await clientCreateDoc('users', 'new_create_topup', { email: 'newtopup@alpha.example.com', role: 'user', plan: 'free', minuteTopupBalance: 500 }, tokNewCreateTopup)).status === 403
  );
  const tokNewCreateUsage = makeMockJwt({ uid: 'new_create_usage', email: 'newusage@alpha.example.com' });
  check(
    '8.20 User cannot set usage/reservation counters during profile creation (403)',
    (await clientCreateDoc('users', 'new_create_usage', { email: 'newusage@alpha.example.com', role: 'user', plan: 'free', monthlyMinutesUsed: 0, aiRequestReservedCount: 0 }, tokNewCreateUsage)).status === 403
  );
  const tokNewCreateCycle = makeMockJwt({ uid: 'new_create_cycle', email: 'newcycle@alpha.example.com' });
  check(
    '8.21 User cannot set billingCycle or planExpiresAt during profile creation (403)',
    (await clientCreateDoc('users', 'new_create_cycle', { email: 'newcycle@alpha.example.com', role: 'user', plan: 'free', billingCycle: 'yearly', planExpiresAt: '2099-01-01T00:00:00.000Z' }, tokNewCreateCycle)).status === 403
  );
  const tokNewCreateLegit = makeMockJwt({ uid: 'new_create_legit', email: 'newlegit@alpha.example.com' });
  check(
    '8.22 Legitimate user registration document creation succeeds (200)',
    (await clientCreateDoc('users', 'new_create_legit', { email: 'newlegit@alpha.example.com', displayName: 'New Legit User', role: 'user', plan: 'free' }, tokNewCreateLegit)).status === 200
  );

  // 8.23: Legitimate user profile update
  check(
    '8.23 Legitimate user profile update (displayName, photoURL) succeeds (200)',
    (await clientUpdateDoc('users', 'billing_user_1', { displayName: 'Billing User Updated', photoURL: 'https://example.com/avatar.png' }, tokBillingUser, ['displayName', 'photoURL'])).status === 200
  );

  // 8.24-8.28: Organization billingSettings protection & legitimate org admin
  await emulatorOwnerSeedDoc('organizations', 'org_alpha', {
    id: 'org_alpha',
    name: 'Alpha Org',
    ownerId: 'owner_alpha',
    ownerEmail: 'owner@alpha.example.com',
    billingSettings: {
      seats: 5,
      minutesIncluded: 60,
      thinkingRequestsIncluded: 10,
      topUpBalance: 0,
      billingContactName: 'Finance Admin',
      billingContactEmail: 'finance@alpha.example.com',
    },
  });

  check(
    '8.24 Org admin cannot replace billingSettings map (403)',
    (await clientUpdateDoc('organizations', 'org_alpha', { billingSettings: { topUpBalance: 9999, seats: 500 } }, tokOrgAdminAlpha, ['billingSettings'])).status === 403
  );
  check(
    '8.25 Org admin cannot update nested billingSettings.topUpBalance (403)',
    (await clientUpdateDoc('organizations', 'org_alpha', { billingSettings: { topUpBalance: 9999 } }, tokOrgAdminAlpha, ['billingSettings.topUpBalance'])).status === 403
  );
  check(
    '8.26 Org admin cannot update nested billingSettings.minutesIncluded (403)',
    (await clientUpdateDoc('organizations', 'org_alpha', { billingSettings: { minutesIncluded: 50000 } }, tokOrgAdminAlpha, ['billingSettings.minutesIncluded'])).status === 403
  );
  check(
    '8.27 Org admin cannot create organization with billingSettings (403)',
    (await clientCreateDoc('organizations', 'org_bad_bs', { id: 'org_bad_bs', name: 'Bad Org', ownerId: 'owner_alpha', ownerEmail: 'owner@alpha.example.com', billingSettings: { topUpBalance: 5000 } }, tokOwnerAlpha)).status === 403
  );
  check(
    '8.28 Legitimate org admin profile update (name) succeeds (200)',
    (await clientUpdateDoc('organizations', 'org_alpha', { name: 'Alpha Org Renamed' }, tokOrgAdminAlpha, ['name'])).status === 200
  );

  // 8.29-8.30: Firestore Emulator privileged owner bypass (`Bearer owner`)
  // Note: REST requests with `Authorization: Bearer owner` exercise the Firestore Emulator's
  // privileged owner bypass rather than the Firebase Admin SDK directly.
  const ownerBypassUserUpdateRes = await httpRequest({
    method: 'PATCH',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/users/billing_user_1?updateMask.fieldPaths=minuteTopupBalance&updateMask.fieldPaths=monthlyMinutesUsed`,
    token: 'owner',
    body: { fields: toFirestoreFields({ minuteTopupBalance: 100, monthlyMinutesUsed: 0 }) },
  });
  check('8.29 Emulator privileged owner bypass (Bearer owner) can update user billing fields (200)', ownerBypassUserUpdateRes.status === 200);

  const ownerBypassOrgUpdateRes = await httpRequest({
    method: 'PATCH',
    path: `/v1/projects/${DEMO_PROJECT_ID}/databases/(default)/documents/organizations/org_alpha?updateMask.fieldPaths=billingSettings.topUpBalance`,
    token: 'owner',
    body: { fields: toFirestoreFields({ billingSettings: { topUpBalance: 250 } }) },
  });
  check('8.30 Emulator privileged owner bypass (Bearer owner) can update org billingSettings (200)', ownerBypassOrgUpdateRes.status === 200);

  await clearEmulatorData();

  console.log(`\n=== Emulator Verification Summary: ${passed} passed, ${failed} failed ===`);
  return { passed, failed };
}

async function main() {
  if (process.env.EMULATOR_MANAGED_EXTERNALLY === '1') {
    const res = await runEmulatorVerificationSuite();
    if (res.failed > 0) process.exit(1);
    return;
  }

  let emu: { process: ChildProcess; logs: string[] } | null = null;
  try {
    emu = await startLocalEmulator();
    const res = await runEmulatorVerificationSuite();
    if (res.failed > 0) process.exit(1);
  } finally {
    if (emu) {
      try {
        await clearEmulatorData();
      } catch {
        // Ignore cleanup errors during teardown
      }
      emu.process.kill();
    }
  }
}

import { fileURLToPath } from 'node:url';

const currentFilePath = fileURLToPath(import.meta.url);
const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath);
if (isDirectExecution) {
  main().catch((err) => {
    console.error('Fatal emulator verification error:', err);
    process.exit(1);
  });
}

