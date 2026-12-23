import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import { db } from '../lib/firebaseAdmin';
import { processDueRecurringSchedules } from '../lib/recurringScheduleWorker';

const SERVER_PORT = 3199;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

function assertEmulatorsReady() {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.trim()) {
    throw new Error('FIRESTORE_EMULATOR_HOST must be set.');
  }
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()) {
    throw new Error('FIREBASE_AUTH_EMULATOR_HOST must be set.');
  }
}

function isZipOfficeFile(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

async function getEmulatorToken(apiKey: string, email: string, password: string, displayName: string) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!.trim();
  let res = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
  });
  let data: any = await res.json();
  if (!res.ok && data?.error?.message === 'EMAIL_EXISTS') {
    res = await fetch(
      `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    data = await res.json();
  }
  if (!res.ok) {
    throw new Error(`Auth Emulator error for ${email}: ${JSON.stringify(data)}`);
  }
  return { uid: data.localId as string, idToken: data.idToken as string, email };
}

async function waitForServerHealth(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for Express server at ${BASE_URL}/api/health`);
}

async function extractWorkbookText(buffer: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const parts: string[] = [];
  wb.eachSheet((ws) => {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.value !== null && cell.value !== undefined) {
          parts.push(String(cell.value));
        }
      });
    });
  });
  return parts.join('\n');
}

async function runTests() {
  assertEmulatorsReady();
  const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const apiKey: string = cfg.apiKey;

  const ts = Date.now();
  const createdDocRefs: Array<FirebaseFirestore.DocumentReference> = [];
  const track = (ref: FirebaseFirestore.DocumentReference) => {
    createdDocRefs.push(ref);
    return ref;
  };

  let serverProc: ChildProcess | null = null;

  try {
    // 1. Start actual Express server (`server.ts`) against Auth & Firestore Emulators
    const tsxBin = process.platform === 'win32' ? '.\\node_modules\\.bin\\tsx.cmd' : './node_modules/.bin/tsx';
    serverProc = spawn(tsxBin, ['server.ts'], {
      env: {
        ...process.env,
        PORT: String(SERVER_PORT),
        NODE_ENV: 'development',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });

    let serverLogs = '';
    serverProc.stdout?.on('data', (d) => {
      serverLogs += d.toString();
    });
    serverProc.stderr?.on('data', (d) => {
      serverLogs += d.toString();
    });

    await waitForServerHealth(30_000);
    console.log(`✅ Express server booted on ${BASE_URL}`);

    // 2. Create real Auth Emulator users
    const ownerUser = await getEmulatorToken(apiKey, `owner_http_${ts}@example.com`, 'Pass1234!', 'Owner HTTP');
    const orgBUser = await getEmulatorToken(apiKey, `orgb_http_${ts}@example.com`, 'Pass1234!', 'OrgB HTTP');
    const outsiderUser = await getEmulatorToken(apiKey, `outsider_http_${ts}@example.com`, 'Pass1234!', 'Outsider HTTP');

    // 3. Seed isolated Firestore Emulator data
    const pyxlProjectId = 'pyxl99f0i';
    const otherProjectId = `proj_other_http_${ts}`;
    const recId = `rec_http_${ts}`;

    await track(db.collection('projects').doc(pyxlProjectId)).set({
      id: pyxlProjectId,
      name: 'Personal Default Project',
      isDefault: true,
      userId: ownerUser.uid,
      ownerEmail: ownerUser.email,
      ownerName: 'Owner HTTP',
      members: [],
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    await track(db.collection('organizations').doc(`org_b_http_${ts}`)).set({
      id: `org_b_http_${ts}`,
      name: 'Org B',
      ownerId: orgBUser.uid,
    });
    await track(db.collection('projects').doc(otherProjectId)).set({
      id: otherProjectId,
      name: 'Org B Project',
      organizationId: `org_b_http_${ts}`,
      userId: orgBUser.uid,
      members: [],
      createdAt: '2026-10-01T00:00:00.000Z',
    });

    // Two production-shaped canonical tasks (no organizationId / orgId)
    await track(db.collection('tasks').doc('6GXLg0sxOT4QJbrYDV8v')).set({
      id: '6GXLg0sxOT4QJbrYDV8v',
      projectId: pyxlProjectId,
      title: 'Canonical Alpha Task',
      status: 'pending',
      priority: 'high',
      createdAt: '2026-10-01T10:00:00.000Z',
      updatedAt: '2026-10-01T10:00:00.000Z',
      dueDate: '2026-12-31T00:00:00.000Z',
    });
    await track(db.collection('tasks').doc('lpCET7SQz5dk57ZREWQF')).set({
      id: 'lpCET7SQz5dk57ZREWQF',
      projectId: pyxlProjectId,
      title: 'Canonical Beta Linked Task',
      status: 'in_progress',
      priority: 'medium',
      sourceRecordingId: recId,
      createdAt: '2026-10-02T10:00:00.000Z',
      updatedAt: '2026-10-02T10:00:00.000Z',
      dueDate: '2026-12-20T00:00:00.000Z',
    });

    // Task in another project (must not leak)
    await track(db.collection('tasks').doc(`task_other_${ts}`)).set({
      id: `task_other_${ts}`,
      projectId: otherProjectId,
      organizationId: `org_b_http_${ts}`,
      title: 'Canonical Other Project Task',
      status: 'pending',
      createdAt: '2026-10-03T10:00:00.000Z',
    });

    // Legacy projectTasks decoys (must NOT be returned by any migrated reader)
    await track(db.collection('projectTasks').doc(`decoy_search_${ts}`)).set({
      id: `decoy_search_${ts}`,
      projectId: pyxlProjectId,
      title: 'Legacy Decoy Search Task',
      status: 'pending',
      createdAt: '2026-10-01T10:00:00.000Z',
    });
    await track(db.collection('projectTasks').doc(`decoy_meeting_${ts}`)).set({
      id: `decoy_meeting_${ts}`,
      projectId: pyxlProjectId,
      title: 'Legacy Decoy Meeting Task',
      status: 'pending',
      sourceRecordingId: recId,
      createdAt: '2026-10-02T10:00:00.000Z',
    });

    // Recording for meeting_summary
    await track(db.collection('recordings').doc(recId)).set({
      id: recId,
      userId: ownerUser.uid,
      ownerEmail: ownerUser.email,
      projectId: pyxlProjectId,
      fileName: 'Q4CanonicalSync.mp3',
      date: '2026-10-02',
      summary: {
        mainTopic: 'Canonical Cutover',
        decisions: ['Use canonical tasks'],
        actionItems: [],
      },
      createdAt: '2026-10-02T09:00:00.000Z',
    });

    // =========================================================================
    // 1. GET /api/projects/:projectId/search
    // =========================================================================
    const searchAuthRes = await fetch(
      `${BASE_URL}/api/projects/${pyxlProjectId}/search?type=task&q=Canonical`,
      { headers: { Authorization: `Bearer ${ownerUser.idToken}` } }
    );
    if (searchAuthRes.status !== 200) {
      const body = await searchAuthRes.text();
      throw new Error(`Expected 200, got ${searchAuthRes.status}: ${body}\n--- SERVER LOGS ---\n${serverLogs}`);
    }
    assert.equal(searchAuthRes.status, 200);
    const searchJson: any = await searchAuthRes.json();
    assert.equal(searchJson.success, true);
    assert.equal(searchJson.countsByType.task, 2);
    const returnedIds = (searchJson.results as any[]).map((r) => r.id).sort();
    assert.deepEqual(returnedIds, ['6GXLg0sxOT4QJbrYDV8v', 'lpCET7SQz5dk57ZREWQF']);

    // Pagination check (limit=1 across 2 canonical tasks)
    const page1Res = await fetch(
      `${BASE_URL}/api/projects/${pyxlProjectId}/search?type=task&page=1&limit=1`,
      { headers: { Authorization: `Bearer ${ownerUser.idToken}` } }
    );
    const page1Json: any = await page1Res.json();
    assert.equal(page1Res.status, 200);
    assert.equal(page1Json.totalMatches, 2);
    assert.equal(page1Json.results.length, 1);
    assert.equal(page1Json.hasMore, true);

    const page2Res = await fetch(
      `${BASE_URL}/api/projects/${pyxlProjectId}/search?type=task&page=2&limit=1`,
      { headers: { Authorization: `Bearer ${ownerUser.idToken}` } }
    );
    const page2Json: any = await page2Res.json();
    assert.equal(page2Res.status, 200);
    assert.equal(page2Json.results.length, 1);
    assert.equal(page2Json.hasMore, false);
    assert.notEqual(page1Json.results[0].id, page2Json.results[0].id);

    // Unauthorized -> 403, Missing -> 404
    const searchUnauth = await fetch(
      `${BASE_URL}/api/projects/${pyxlProjectId}/search?type=task`,
      { headers: { Authorization: `Bearer ${orgBUser.idToken}` } }
    );
    assert.equal(searchUnauth.status, 403);

    const searchMissing = await fetch(
      `${BASE_URL}/api/projects/proj_missing_${ts}/search?type=task`,
      { headers: { Authorization: `Bearer ${ownerUser.idToken}` } }
    );
    assert.equal(searchMissing.status, 404);
    console.log('✅ HTTP GET /api/projects/:projectId/search tests passed.');

    // =========================================================================
    // 2. POST /api/reports/generate (meeting_summary)
    // =========================================================================
    const meetXlsxRes = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'meeting_summary', format: 'xlsx', meetingId: recId }),
    });
    assert.equal(meetXlsxRes.status, 200);
    const meetXlsxBuf = Buffer.from(await meetXlsxRes.arrayBuffer());
    assert.equal(isZipOfficeFile(meetXlsxBuf), true, 'meeting_summary XLSX must have valid OpenXML ZIP header');
    const meetXlsxText = await extractWorkbookText(meetXlsxBuf);
    assert.equal(meetXlsxText.includes('Canonical Beta Linked Task'), true, 'Canonical task must appear in meeting XLSX');
    assert.equal(meetXlsxText.includes('Legacy Decoy Meeting Task'), false, 'Legacy decoy must NOT appear in meeting XLSX');

    const meetPptxRes = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'meeting_summary', format: 'pptx', meetingId: recId }),
    });
    assert.equal(meetPptxRes.status, 200);
    const meetPptxBuf = Buffer.from(await meetPptxRes.arrayBuffer());
    assert.equal(isZipOfficeFile(meetPptxBuf), true, 'meeting_summary PPTX must have valid OpenXML ZIP header');

    // Unauthorized -> 403, Missing recording -> 404
    const meetUnauth = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${outsiderUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'meeting_summary', format: 'xlsx', meetingId: recId }),
    });
    assert.equal(meetUnauth.status, 403);

    const meetMissing = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'meeting_summary', format: 'xlsx', meetingId: `rec_missing_${ts}` }),
    });
    assert.equal(meetMissing.status, 404);
    console.log('✅ HTTP POST /api/reports/generate (meeting_summary) tests passed.');

    // =========================================================================
    // 3. POST /api/reports/generate (project_status) + Recurring Schedule Worker
    // =========================================================================
    const projXlsxRes = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'project_status', format: 'xlsx', projectId: pyxlProjectId }),
    });
    assert.equal(projXlsxRes.status, 200);
    const projXlsxBuf = Buffer.from(await projXlsxRes.arrayBuffer());
    assert.equal(isZipOfficeFile(projXlsxBuf), true);
    const projXlsxText = await extractWorkbookText(projXlsxBuf);
    assert.equal(projXlsxText.includes('Canonical Alpha Task'), true);
    assert.equal(projXlsxText.includes('Canonical Beta Linked Task'), true);
    assert.equal(projXlsxText.includes('Legacy Decoy Search Task'), false);

    const projPptxRes = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'project_status', format: 'pptx', projectId: pyxlProjectId }),
    });
    assert.equal(projPptxRes.status, 200);
    assert.equal(isZipOfficeFile(Buffer.from(await projPptxRes.arrayBuffer())), true);

    const projUnauth = await fetch(`${BASE_URL}/api/reports/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${orgBUser.idToken}`,
      },
      body: JSON.stringify({ reportType: 'project_status', format: 'xlsx', projectId: pyxlProjectId }),
    });
    assert.equal(projUnauth.status, 403);

    // Recurring worker
    const schedId = `sched_http_${ts}`;
    await track(db.collection('recurringSchedules').doc(schedId)).set({
      id: schedId,
      projectId: pyxlProjectId,
      organizationId: null,
      reportType: 'project_status',
      formats: ['xlsx'],
      active: true,
      schedule: {
        frequency: 'weekly',
        dayOfWeek: 1,
        timeOfDay: '09:00',
        timeZone: 'UTC',
        anchorDate: '2026-10-01',
      },
      coverage: 'last_30_days',
      nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      recipients: [ownerUser.email],
      createdBy: ownerUser.uid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const workerRes = await processDueRecurringSchedules(
      db as any,
      { file: () => ({ save: async () => {} }) },
      { batchSize: 5, nowMs: Date.now() }
    );
    assert.equal(workerRes.claimedCount, 1);
    assert.equal(workerRes.completedCount, 1);
    assert.equal(workerRes.failedCount, 0);
    console.log('✅ HTTP POST /api/reports/generate (project_status) & recurring worker tests passed.');

    console.log('\n================================================================================');
    console.log('ALL F1.2D.3.1 CANONICAL READER HTTP INTEGRATION TESTS PASSED!');
    console.log('================================================================================');
  } finally {
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    for (const ref of createdDocRefs) {
      await ref.delete().catch(() => {});
    }
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ F1.2D.3.1 HTTP integration test failed:', err);
    process.exit(1);
  });
