import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import ExcelJS from 'exceljs';

const EMULATOR_PROJECT_ID = 'echonote-2509';
const STORAGE_PROBE_TIMEOUT_MS = 1500;

function parseHostPort(rawHost: string, envName: string): { host: string; port: number } {
  const cleaned = rawHost.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const bracketMatch = /^\[([^\]]+)\]:(\d+)$/.exec(cleaned);
  let host: string;
  let portStr: string;
  if (bracketMatch) {
    host = bracketMatch[1];
    portStr = bracketMatch[2];
  } else {
    const lastColon = cleaned.lastIndexOf(':');
    if (lastColon <= 0 || lastColon === cleaned.length - 1) {
      throw new Error(`Invalid ${envName} "${rawHost}": expected host:port.`);
    }
    host = cleaned.slice(0, lastColon);
    portStr = cleaned.slice(lastColon + 1);
  }
  const port = Number(portStr);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${envName} "${rawHost}": expected valid host and TCP port (1-65535).`);
  }
  return { host, port };
}

interface TcpProbeTimers {
  setTimer: typeof setTimeout;
  clearTimer: typeof clearTimeout;
}

function verifyTcpReachable(
  host: string,
  port: number,
  timeoutMs: number,
  label: string,
  createSocket: (opts: { host: string; port: number }) => net.Socket = (opts) => net.createConnection(opts),
  timers: TcpProbeTimers = { setTimer: setTimeout, clearTimer: clearTimeout }
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | null = null;
    let socket: net.Socket | null = null;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== null) {
        timers.clearTimer(deadlineTimer);
        deadlineTimer = null;
      }
      if (socket) {
        socket.removeAllListeners();
        socket.destroy();
      }
      if (err) reject(err);
      else resolve();
    };

    deadlineTimer = timers.setTimer(() => {
      finish(new Error(`Storage Emulator unreachable at ${label} (TCP connection deadline of ${timeoutMs}ms expired).`));
    }, timeoutMs);

    try {
      socket = createSocket({ host, port });
    } catch (err: any) {
      finish(new Error(`Storage Emulator unreachable at ${label} (${err?.message || err}).`));
      return;
    }

    socket.once('connect', () => finish());
    socket.once('error', (err) => {
      finish(new Error(`Storage Emulator unreachable at ${label} (${err.message}).`));
    });
  });
}

async function verifyTcpReachableUnitChecks(): Promise<void> {
  const makeTimerSpy = () => {
    const state = { scheduled: 0, cleared: 0 };
    const timers: TcpProbeTimers = {
      setTimer: ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
        state.scheduled++;
        return setTimeout(fn, ms, ...args);
      }) as typeof setTimeout,
      clearTimer: ((id: NodeJS.Timeout) => {
        state.cleared++;
        return clearTimeout(id);
      }) as typeof clearTimeout,
    };
    return { state, timers };
  };

  // 1. Successful real local TCP connection -> resolves and clears deadline timer
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const openPort = (srv.address() as net.AddressInfo).port;
  const connectSpy = makeTimerSpy();
  try {
    await verifyTcpReachable(
      '127.0.0.1',
      openPort,
      STORAGE_PROBE_TIMEOUT_MS,
      `127.0.0.1:${openPort}`,
      undefined,
      connectSpy.timers
    );
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  assert.equal(connectSpy.state.scheduled, 1, 'Successful connect must schedule 1 deadline timer');
  assert.equal(connectSpy.state.cleared, 1, 'Successful connect must clear the deadline timer');

  // 2. Immediately refused real local TCP connection -> rejects and clears deadline timer
  const refusedSpy = makeTimerSpy();
  await assert.rejects(
    () =>
      verifyTcpReachable(
        '127.0.0.1',
        openPort,
        STORAGE_PROBE_TIMEOUT_MS,
        `127.0.0.1:${openPort}`,
        undefined,
        refusedSpy.timers
      ),
    (err: any) => err instanceof Error && err.message.includes(`Storage Emulator unreachable at 127.0.0.1:${openPort}`)
  );
  assert.equal(refusedSpy.state.scheduled, 1, 'Socket error must schedule 1 deadline timer');
  assert.equal(refusedSpy.state.cleared, 1, 'Immediate socket error must clear the deadline timer');

  // 3 & 4. Stalled connection (deterministic injected socket) -> rejected by independent deadline, socket destroyed, late events ignored
  let mockSock: (EventEmitter & { destroyed: boolean; destroy: () => void }) | null = null;
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      verifyTcpReachable('127.0.0.1', 59998, 50, '127.0.0.1:59998', () => {
        const em = new EventEmitter() as EventEmitter & { destroyed: boolean; destroy: () => void };
        em.destroyed = false;
        em.destroy = () => {
          em.destroyed = true;
        };
        mockSock = em;
        return em as unknown as net.Socket;
      }),
    (err: any) =>
      err instanceof Error &&
      err.message.includes('Storage Emulator unreachable at 127.0.0.1:59998') &&
      err.message.includes('TCP connection deadline of 50ms expired')
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1000, `Expected bounded deadline completion, took ${elapsed}ms`);
  assert.equal(mockSock!.destroyed, true, 'Socket must be destroyed on deadline expiration');
  assert.equal(mockSock!.listenerCount('connect'), 0, 'connect listeners must be removed after settlement');
  assert.equal(mockSock!.listenerCount('error'), 0, 'error listeners must be removed after settlement');
  // Late connect event after settlement must be safely ignored (error listener was already removed)
  mockSock!.emit('connect');
  console.log('PASS B1-PROBE: verifyTcpReachable (connect, ECONNREFUSED, hard deadline, cleanup)');
}

async function assertEmulatorsReady() {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.trim()) {
    throw new Error('FIRESTORE_EMULATOR_HOST is required (run via firebase emulators:exec --only auth,firestore,storage).');
  }
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()) {
    throw new Error('FIREBASE_AUTH_EMULATOR_HOST is required (run via firebase emulators:exec --only auth,firestore,storage).');
  }
  const rawStorageHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST?.trim();
  if (!rawStorageHost) {
    throw new Error('FIREBASE_STORAGE_EMULATOR_HOST is required (start Storage Emulator with --only auth,firestore,storage).');
  }
  const { host, port } = parseHostPort(rawStorageHost, 'FIREBASE_STORAGE_EMULATOR_HOST');
  await verifyTcpReachable(host, port, STORAGE_PROBE_TIMEOUT_MS, rawStorageHost);
}

// Validate emulator hosts & Storage reachability, then align project ID BEFORE importing Firebase Admin modules.
await assertEmulatorsReady();
process.env.GCLOUD_PROJECT = EMULATOR_PROJECT_ID;
process.env.GOOGLE_CLOUD_PROJECT = EMULATOR_PROJECT_ID;

const { getAuth } = await import('firebase-admin/auth');
const { appAdmin, db } = await import('../lib/firebaseAdmin');

const SERVER_PORT = 3206;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

async function getEmulatorToken(apiKey: string, email: string, password: string, displayName: string, onCreated: (uid: string) => void) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!.trim();
  const res = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`Auth Emulator signUp failed for ${email}: ${JSON.stringify(data)}`);
  onCreated(data.localId as string);
  return { uid: data.localId as string, idToken: data.idToken as string, email };
}

async function waitForHealth(timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Server health check timed out');
}

async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    const cleanupTimers = () => {
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve();
    };
    proc.once('exit', onExit);
    if (proc.exitCode !== null || proc.signalCode !== null) {
      proc.removeListener('exit', onExit);
      onExit();
      return;
    }
    killTimer = setTimeout(() => {
      if (settled) return;
      try { proc.kill('SIGKILL'); } catch {}
      hardTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.removeListener('exit', onExit);
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
        } else {
          reject(new Error(`Test server process pid=${proc.pid} failed to exit after SIGTERM and SIGKILL`));
        }
      }, 5_000);
    }, 5_000);
    try {
      proc.kill('SIGTERM');
    } catch {
      try { proc.kill(); } catch {}
    }
  });
}

async function postReport(token: string, body: any) {
  const res = await fetch(`${BASE_URL}/api/reports/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  if (res.headers.get('content-type')?.includes('application/json')) {
    try { json = JSON.parse(buf.toString('utf8')); } catch {}
  }
  return {
    status: res.status,
    headers: res.headers,
    buf,
    json,
  };
}

async function runTests() {
  await assertEmulatorsReady();
  await verifyTcpReachableUnitChecks();
  const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const apiKey: string = cfg.apiKey;
  const ts = Date.now();
  const createdRefs: FirebaseFirestore.DocumentReference[] = [];
  const createdUids: string[] = [];
  const track = (ref: FirebaseFirestore.DocumentReference) => { createdRefs.push(ref); return ref; };

  let serverProc: ChildProcess | null = null;
  try {
    const require = createRequire(import.meta.url);
    const tsxCli = require.resolve('tsx/cli');
    let serverErr = '';
    serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
      env: {
        ...process.env,
        PORT: String(SERVER_PORT),
        NODE_ENV: 'development',
        GCLOUD_PROJECT: EMULATOR_PROJECT_ID,
        GOOGLE_CLOUD_PROJECT: EMULATOR_PROJECT_ID,
        FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST!.trim(),
        FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST!.trim(),
        FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST!.trim(),
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        all_proxy: '',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    serverProc.stderr?.on('data', (d) => { serverErr += d.toString(); if (serverErr.length > 4000) serverErr = serverErr.slice(-4000); });
    await waitForHealth();

    const owner = await getEmulatorToken(apiKey, `b1_owner_${ts}@example.com`, 'Pass1234!', 'B1 Owner', (u) => createdUids.push(u));
    const outsider = await getEmulatorToken(apiKey, `b1_out_${ts}@example.com`, 'Pass1234!', 'B1 Outsider', (u) => createdUids.push(u));
    const emptyUser = await getEmulatorToken(apiKey, `b1_empty_${ts}@example.com`, 'Pass1234!', 'B1 Empty', (u) => createdUids.push(u));

    // 1. User with 0 authorized projects -> management_review portfolio returns 404 (not fabricated metrics)
    const emptyPortfolio = await postReport(emptyUser.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(emptyPortfolio.status, 404, `Expected 404 for 0-project portfolio, got ${emptyPortfolio.status} body=${JSON.stringify(emptyPortfolio.json)} stderr=${serverErr}`);
    console.log('PASS B1-HTTP.1: 0-project management_review portfolio returns 404');

    // Seed authorized project (projA) & unauthorized project (projB)
    const orgId = `org_b1_${ts}`;
    const projA = `proj_b1_a_${ts}`;
    const projB = `proj_b1_b_${ts}`;
    await track(db.collection('organizations').doc(orgId)).set({ id: orgId, name: 'B1 Org', ownerId: owner.uid });
    await track(db.collection('orgMembers').doc(`${orgId}_${owner.uid}`)).set({
      orgId, organizationId: orgId, userId: owner.uid, email: owner.email, status: 'active', role: 'owner',
    });
    await track(db.collection('projects').doc(projA)).set({
      id: projA, name: 'Authorized Alpha', organizationId: orgId, userId: owner.uid, members: [], createdAt: new Date().toISOString(),
    });
    await track(db.collection('projects').doc(projB)).set({
      id: projB, name: 'Secret Beta', userId: outsider.uid, members: [], createdAt: new Date().toISOString(),
    });

    const pastIso = '2026-01-15';
    // Active overdue + blocked task in projA -> MUST appear
    await track(db.collection('tasks').doc(`t_active_risk_${ts}`)).set({
      id: `t_active_risk_${ts}`,
      projectId: projA,
      userId: owner.uid,
      title: 'ACTIVE_ALPHA_RISK',
      assigneeEmail: owner.email,
      status: 'in_progress',
      priority: 'urgent',
      dueDate: pastIso,
      dependencyStatus: 'blocked',
      blockingPrerequisitesCount: 1,
      createdAt: new Date().toISOString(),
    });
    // Completed task with past due date & blocked flag -> MUST NOT appear in Risks & Overdue Work
    await track(db.collection('tasks').doc(`t_done_old_${ts}`)).set({
      id: `t_done_old_${ts}`,
      projectId: projA,
      userId: owner.uid,
      title: 'COMPLETED_SHOULD_NOT_BE_RISK',
      assigneeEmail: owner.email,
      status: 'completed',
      priority: 'high',
      dueDate: pastIso,
      dependencyStatus: 'blocked',
      createdAt: new Date().toISOString(),
    });
    // Cancelled/superseded task with past due date -> MUST NOT appear in Risks & Overdue Work
    await track(db.collection('tasks').doc(`t_cancelled_old_${ts}`)).set({
      id: `t_cancelled_old_${ts}`,
      projectId: projA,
      userId: owner.uid,
      title: 'CANCELLED_SHOULD_NOT_BE_RISK',
      assigneeEmail: owner.email,
      status: 'cancelled',
      resolution: { outcome: 'superseded' },
      priority: 'high',
      dueDate: pastIso,
      dependencyStatus: 'blocked',
      createdAt: new Date().toISOString(),
    });
    // Unauthorized project task -> MUST NOT leak into owner's portfolio report
    await track(db.collection('tasks').doc(`t_secret_b_${ts}`)).set({
      id: `t_secret_b_${ts}`,
      projectId: projB,
      userId: outsider.uid,
      title: 'SECRET_BETA_SHOULD_NOT_LEAK',
      assigneeEmail: outsider.email,
      status: 'in_progress',
      priority: 'urgent',
      dueDate: pastIso,
      dependencyStatus: 'blocked',
      createdAt: new Date().toISOString(),
    });

    // 2. Authorized portfolio management_review -> aggregates projA only, excludes completed/cancelled blockers
    const portfolioRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
    });
    assert.equal(portfolioRes.status, 200, `Expected 200 for portfolio report, got ${portfolioRes.status}`);
    const wbPortfolio = new ExcelJS.Workbook();
    await wbPortfolio.xlsx.load(portfolioRes.buf as any);
    const risksSheet = wbPortfolio.getWorksheet('Risks & Overdue Work')!;
    const riskTexts: string[] = [];
    risksSheet.eachRow(row => {
      const vals = Array.isArray(row.values) ? row.values : Object.values((row.values as Record<string, any>) || {});
      riskTexts.push(vals.map((v: any) => String(v ?? '')).join(' '));
    });
    const combinedRisks = riskTexts.join('\n');
    assert.ok(combinedRisks.includes('ACTIVE_ALPHA_RISK'), 'Active overdue/blocked task from authorized project must appear');
    assert.ok(!combinedRisks.includes('COMPLETED_SHOULD_NOT_BE_RISK'), 'Completed task must be excluded from blockers/overdue');
    assert.ok(!combinedRisks.includes('CANCELLED_SHOULD_NOT_BE_RISK'), 'Cancelled/superseded task must be excluded from blockers/overdue');
    assert.ok(!combinedRisks.includes('SECRET_BETA_SHOULD_NOT_LEAK'), 'Unauthorized project task must never leak into portfolio');
    console.log('PASS B1-HTTP.2: management_review portfolio aggregates authorized projects & excludes terminal blockers');

    // 2b. Period-boundary regression coverage (completed historical, ending today, future endDate, invalid ordering)
    const nowUtc = new Date();
    const utcTodayStr = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate())).toISOString().split('T')[0];
    const histStartStr = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() - 60)).toISOString().split('T')[0];
    const histEndStr = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() - 10)).toISOString().split('T')[0];
    const futureEndStr = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + 30)).toISOString().split('T')[0];
    const futureStartStr = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + 5)).toISOString().split('T')[0];

    // Completed historical period -> 200 without future-period capping warning
    const histPortRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
      startDate: histStartStr,
      endDate: histEndStr,
    });
    assert.equal(histPortRes.status, 200, `Expected 200 for historical portfolio management_review, got ${histPortRes.status}`);
    assert.ok(
      !(histPortRes.headers.get('x-report-warnings') || '').includes('extends beyond the current UTC evaluation date'),
      'Historical period must not emit future-period capping warning'
    );

    // Period ending today -> 200 without future-period capping warning
    const todayPortRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
      startDate: histStartStr,
      endDate: utcTodayStr,
    });
    assert.equal(todayPortRes.status, 200, `Expected 200 for today-ending portfolio management_review, got ${todayPortRes.status}`);
    assert.ok(
      !(todayPortRes.headers.get('x-report-warnings') || '').includes('extends beyond the current UTC evaluation date'),
      'Today-ending period must not emit future-period capping warning'
    );

    // Future endDate on portfolio management_review -> 200 + explicit capping warning in header & Disclosures sheet
    const futurePortRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
      startDate: histStartStr,
      endDate: futureEndStr,
    });
    assert.equal(futurePortRes.status, 200, `Expected 200 for future-endDate portfolio management_review, got ${futurePortRes.status}`);
    const futurePortWarn = futurePortRes.headers.get('x-report-warnings') || '';
    assert.ok(
      futurePortWarn.includes('extends beyond the current UTC evaluation date') && futurePortWarn.includes(utcTodayStr),
      `Expected future-period capping warning in X-Report-Warnings, got: ${futurePortWarn}`
    );
    const wbFuturePort = new ExcelJS.Workbook();
    await wbFuturePort.xlsx.load(futurePortRes.buf as any);
    const discSheet = wbFuturePort.getWorksheet('Limitations & Disclosures')!;
    const discRows: string[] = [];
    discSheet.eachRow(row => {
      const vals = Array.isArray(row.values) ? row.values : Object.values((row.values as Record<string, any>) || {});
      discRows.push(vals.map((v: any) => String(v ?? '')).join(' '));
    });
    assert.ok(
      discRows.join('\n').includes('extends beyond the current UTC evaluation date'),
      'Disclosures sheet must disclose capped future reporting period'
    );

    // Future endDate on single-project management_review -> 200 + capping warning
    const futureSingleMgmtRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projA,
      startDate: histStartStr,
      endDate: futureEndStr,
    });
    assert.equal(futureSingleMgmtRes.status, 200, `Expected 200 for future-endDate single-project management_review, got ${futureSingleMgmtRes.status}`);
    assert.ok(
      (futureSingleMgmtRes.headers.get('x-report-warnings') || '').includes('extends beyond the current UTC evaluation date'),
      'Single-project management_review must disclose capped future reporting period'
    );

    // Future endDate on project_status -> 200 + capping warning
    const futureProjStatusRes = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'xlsx',
      projectId: projA,
      startDate: histStartStr,
      endDate: futureEndStr,
    });
    assert.equal(futureProjStatusRes.status, 200, `Expected 200 for future-endDate project_status, got ${futureProjStatusRes.status}`);
    assert.ok(
      (futureProjStatusRes.headers.get('x-report-warnings') || '').includes('extends beyond the current UTC evaluation date'),
      'project_status must disclose capped future reporting period'
    );

    // Invalid date ordering (startDate > endDate) & not-yet-started future startDate -> 400
    const reversedDatesRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
      startDate: utcTodayStr,
      endDate: histStartStr,
    });
    assert.equal(reversedDatesRes.status, 400, `Expected 400 for startDate > endDate, got ${reversedDatesRes.status}`);

    const futureRangeRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
      startDate: futureStartStr,
      endDate: futureEndStr,
    });
    assert.equal(futureRangeRes.status, 400, `Expected 400 for not-yet-started future startDate, got ${futureRangeRes.status}`);
    console.log('PASS B1-HTTP.2b: Historical, today, future-capped, and invalid period boundaries verified');

    // 3. meeting_summary includes resolutionOutcome on linked tasks
    const recId = `rec_b1_${ts}`;
    await track(db.collection('recordings').doc(recId)).set({
      id: recId,
      userId: owner.uid,
      ownerId: owner.uid,
      projectId: projA,
      group: 'Authorized Alpha',
      title: 'B1 Meeting With Superseded Task',
      createdAt: new Date().toISOString(),
      summary: {
        mainTopic: 'Resolution propagation check',
        keyPoints: ['Point 1'],
        decisions: ['Decision 1'],
        actionItems: ['Action 1'],
      },
    });
    await track(db.collection('tasks').doc(`t_mtg_sup_${ts}`)).set({
      id: `t_mtg_sup_${ts}`,
      projectId: projA,
      sourceRecordingId: recId,
      userId: owner.uid,
      title: 'SUPERSEDED_MEETING_TASK',
      assigneeEmail: owner.email,
      status: 'cancelled',
      resolution: { outcome: 'superseded', reason: 'Replaced by new plan' },
      priority: 'medium',
      createdAt: new Date().toISOString(),
    });
    const mtgRes = await postReport(owner.idToken, {
      reportType: 'meeting_summary',
      format: 'xlsx',
      meetingId: recId,
    });
    assert.equal(mtgRes.status, 200, `Expected 200 for meeting_summary, got ${mtgRes.status}`);
    const wbMtg = new ExcelJS.Workbook();
    await wbMtg.xlsx.load(mtgRes.buf as any);
    const mtgDetail = wbMtg.getWorksheet('Decisions & Action Items')!;
    let foundSuperseded = false;
    mtgDetail.eachRow(row => {
      const vals = Array.isArray(row.values) ? row.values : Object.values((row.values as Record<string, any>) || {});
      const line = vals.map((v: any) => String(v ?? '')).join(' ');
      if (line.includes('SUPERSEDED_MEETING_TASK') && line.toLowerCase().includes('superseded')) {
        foundSuperseded = true;
      }
    });
    assert.ok(foundSuperseded, 'meeting_summary must propagate resolution outcome on linked tasks');
    console.log('PASS B1-HTTP.3: meeting_summary includes linked task resolution outcome');

    // 4. Truncation headers X-Report-Truncated / X-Report-Warnings (> 500 tasks in project_status)
    const projTrunc = `proj_b1_trunc_${ts}`;
    await track(db.collection('projects').doc(projTrunc)).set({
      id: projTrunc, name: 'Large Truncated Project', organizationId: orgId, userId: owner.uid, members: [], createdAt: new Date().toISOString(),
    });
    // Batch-write 505 tasks (2 batches of <=500)
    for (let start = 0; start < 505; start += 250) {
      const batch = db.batch();
      const end = Math.min(505, start + 250);
      for (let i = start; i < end; i++) {
        const ref = track(db.collection('tasks').doc(`t_trunc_${ts}_${i}`));
        batch.set(ref, {
          id: `t_trunc_${ts}_${i}`,
          projectId: projTrunc,
          userId: owner.uid,
          title: `Bulk Task ${i}`,
          assigneeEmail: owner.email,
          status: 'pending',
          priority: 'low',
          createdAt: new Date().toISOString(),
        });
      }
      await batch.commit();
    }
    const truncRes = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'xlsx',
      projectId: projTrunc,
    });
    assert.equal(truncRes.status, 200, `Expected 200 for truncated project_status, got ${truncRes.status}`);
    assert.equal(truncRes.headers.get('x-report-truncated'), 'true', 'X-Report-Truncated header must be true');
    const warningsHeader = truncRes.headers.get('x-report-warnings') || '';
    assert.ok(warningsHeader.length > 0, 'X-Report-Warnings header must be non-empty when truncated');
    console.log(`PASS B1-HTTP.4: X-Report-Truncated=true & X-Report-Warnings="${warningsHeader}"`);

    // 5. Portfolio > 25 candidate projects -> sets X-Report-Truncated=true with 25-project limit warning & excludes unauthorized
    const portfolioOwner = await getEmulatorToken(apiKey, `b1_port26_${ts}@example.com`, 'Pass1234!', 'Portfolio 26 Owner', (u) => createdUids.push(u));
    for (let i = 0; i < 26; i++) {
      const pid = `proj_b1_p26_${ts}_${i}`;
      await track(db.collection('projects').doc(pid)).set({
        id: pid,
        name: `Portfolio Proj ${i}`,
        userId: portfolioOwner.uid,
        members: [],
        createdAt: new Date().toISOString(),
      });
    }
    const unauthPid = `proj_b1_p26_unauth_${ts}`;
    await track(db.collection('projects').doc(unauthPid)).set({
      id: unauthPid,
      name: 'Unauthorized Portfolio Proj',
      userId: outsider.uid,
      members: [],
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('tasks').doc(`t_p26_unauth_${ts}`)).set({
      id: `t_p26_unauth_${ts}`,
      projectId: unauthPid,
      userId: outsider.uid,
      title: 'UNAUTH_PORTFOLIO_SECRET_TASK',
      assigneeEmail: outsider.email,
      status: 'in_progress',
      priority: 'urgent',
      dueDate: pastIso,
      dependencyStatus: 'blocked',
      createdAt: new Date().toISOString(),
    });

    const p26Res = await postReport(portfolioOwner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(p26Res.status, 200, `Expected 200 for >25 portfolio projects, got ${p26Res.status}`);
    assert.equal(p26Res.headers.get('x-report-truncated'), 'true', 'Portfolio >25 projects must set X-Report-Truncated=true');
    const p26Warnings = p26Res.headers.get('x-report-warnings') || '';
    assert.ok(p26Warnings.includes('25'), `Portfolio truncation warning must mention 25-project limit, got: "${p26Warnings}"`);
    const wbP26 = new ExcelJS.Workbook();
    await wbP26.xlsx.load(p26Res.buf as any);
    const p26Risks = wbP26.getWorksheet('Risks & Overdue Work')!;
    const p26RiskTexts: string[] = [];
    p26Risks.eachRow(row => {
      const vals = Array.isArray(row.values) ? row.values : Object.values((row.values as Record<string, any>) || {});
      p26RiskTexts.push(vals.map((v: any) => String(v ?? '')).join(' '));
    });
    assert.ok(!p26RiskTexts.join('\n').includes('UNAUTH_PORTFOLIO_SECRET_TASK'), 'Unauthorized project must be excluded from >25 portfolio');
    console.log(`PASS B1-HTTP.5: >25 portfolio projects marked truncated with warning "${p26Warnings}" and unauthorized excluded`);

    console.log('=== ALL BATCH B1 HTTP EMULATOR TESTS PASSED ===');
  } finally {
    await stopProcess(serverProc);
    for (let i = 0; i < createdRefs.length; i += 250) {
      const batch = db.batch();
      for (const ref of createdRefs.slice(i, i + 250)) {
        batch.delete(ref);
      }
      await batch.commit().catch(() => {});
    }
    const auth = getAuth(appAdmin);
    for (const uid of createdUids) {
      await auth.deleteUser(uid).catch(() => {});
    }
  }
}

runTests().catch(err => {
  console.error('FAILED:', err);
  process.exit(1);
});
