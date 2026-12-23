/**
 * Workstream 2, Phase 2 — Real server.ts + Firebase Emulator HTTP Integration Test
 *
 * Exercises the actual POST /api/reports/generate route in server.ts against
 * live Firebase Auth and Firestore emulators.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import net from 'node:net';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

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
  console.log('PASS WS2-PROBE: verifyTcpReachable (connect, ECONNREFUSED, hard deadline, cleanup)');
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

// Validate emulator hosts & Storage reachability, then align project ID BEFORE importing Firebase Admin or reportService modules.
await assertEmulatorsReady();
process.env.GCLOUD_PROJECT = EMULATOR_PROJECT_ID;
process.env.GOOGLE_CLOUD_PROJECT = EMULATOR_PROJECT_ID;

const { getAuth } = await import('firebase-admin/auth');
const { db } = await import('../lib/firebaseAdmin.ts');
const { collectProjectReportData } = await import('../services/reportService.ts');
const {
  buildProjectReportProvenance,
  buildManagementReviewProvenance,
  validateReportProvenance,
} = await import('../lib/reportEvidence.ts');

const SERVER_PORT = 3220;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

async function getEmulatorToken(
  apiKey: string,
  email: string,
  password: string,
  displayName: string,
  onCreated: (uid: string) => void
) {
  const authHost = (process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099').trim();
  const res = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
    }
  );
  const data: any = await res.json();
  if (!res.ok) throw new Error(`Auth Emulator signUp failed: ${JSON.stringify(data)}`);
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
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      try {
        proc.kill();
      } catch {}
    }
    setTimeout(() => {
      if (!settled) {
        try {
          proc.kill('SIGKILL');
        } catch {}
        finish();
      }
    }, 3000).unref();
  });
}

async function postReport(token: string | null, body: any, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}/api/reports/generate`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: any = null;
  if (res.headers.get('content-type')?.includes('application/json')) {
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {}
  }
  return { status: res.status, headers: res.headers, buf, json };
}

async function run(): Promise<void> {
  await assertEmulatorsReady();
  await verifyTcpReachableUnitChecks();
  console.log('=== RUNNING WS2 PHASE 2: REAL SERVER.TS + EMULATOR HTTP TESTS ===');

  const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const apiKey: string = cfg.apiKey;
  const ts = Date.now();
  const createdRefs: FirebaseFirestore.DocumentReference[] = [];
  const createdUids: string[] = [];
  const track = (ref: FirebaseFirestore.DocumentReference) => {
    createdRefs.push(ref);
    return ref;
  };

  let serverProc: ChildProcess | null = null;
  const captureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echonote-prov-capture-'));
  try {
    const require = createRequire(import.meta.url);
    const tsxCli = require.resolve('tsx/cli');
    let serverErr = '';
    serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
      env: {
        ...process.env,
        PORT: String(SERVER_PORT),
        NODE_ENV: 'test',
        LOCAL_EMULATOR_MODE: 'true',
        GCLOUD_PROJECT: EMULATOR_PROJECT_ID,
        GOOGLE_CLOUD_PROJECT: EMULATOR_PROJECT_ID,
        FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST!.trim(),
        FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST!.trim(),
        FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST!.trim(),
        PLAYBACK_SECRET: 'ws2-phase2-emulator-playback-secret',
        ECHONOTE_INTERNAL_PROVENANCE_CAPTURE_DIR: captureDir,
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        NO_PROXY: '127.0.0.1,localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stderr?.on('data', (d) => {
      serverErr += d.toString();
      if (serverErr.length > 4000) serverErr = serverErr.slice(-4000);
    });

    await waitForHealth();
    console.log(`PASS: Real server.ts booted on ${BASE_URL}`);

    const owner = await getEmulatorToken(
      apiKey,
      `ws2_p2_owner_${ts}@example.com`,
      'Pass1234!',
      'WS2 Owner',
      (u) => createdUids.push(u)
    );
    const outsider = await getEmulatorToken(
      apiKey,
      `ws2_p2_out_${ts}@example.com`,
      'Pass1234!',
      'WS2 Outsider',
      (u) => createdUids.push(u)
    );

    // Seed chunked_v2 recording
    const recChunkedId = `ws2_p2_chunked_${ts}`;
    await track(db.collection('recordings').doc(recChunkedId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Emulator Chunked Sync.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      speakerMap: { S1: 'Mapped Alice' },
      summary: { mainTopic: 'Chunked Sync', keyPoints: ['KP1'], decisions: ['Dec1'], actionItems: [] },
      smartRecap: {
        executiveSummary: ['Exec bullet from emulator'],
        strategicTakeaway: 'Lock down v1 deprecation timeline before Q4.',
      },
    });
    await track(db.collection('recordings').doc(recChunkedId).collection('transcriptVersions').doc('1')).set({
      recordingId: recChunkedId,
      version: 1,
      chunkCount: 2,
      segmentCount: 2,
      totalBytes: 120,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: new Date().toISOString(),
    });
    await track(
      db.collection('recordings').doc(recChunkedId).collection('transcriptVersions').doc('1').collection('chunks').doc('0')
    ).set({
      recordingId: recChunkedId,
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 60,
      segments: [{ segmentId: 's0', speaker: 'S1', text: 'Emulator chunk 0 excerpt.', startTime: 0, endTime: 5 }],
    });
    await track(
      db.collection('recordings').doc(recChunkedId).collection('transcriptVersions').doc('1').collection('chunks').doc('1')
    ).set({
      recordingId: recChunkedId,
      version: 1,
      chunkIndex: 1,
      segmentCount: 1,
      byteLength: 60,
      segments: [{ segmentId: 's1', speaker: 'S2', text: 'Emulator chunk 1 excerpt.', startTime: 6, endTime: 12 }],
    });

    // Seed dual_v1_v2 recording with stale legacy inline transcript
    const recDualId = `ws2_p2_dual_${ts}`;
    await track(db.collection('recordings').doc(recDualId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Emulator Dual Sync.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'dual_v1_v2',
      activeTranscriptVersion: 1,
      transcript: [{ speaker: 'Legacy', text: 'STALE_LEGACY_INLINE_DO_NOT_USE' }],
      summary: { mainTopic: 'Dual Sync', keyPoints: ['KP1'], decisions: [], actionItems: [] },
    });
    await track(db.collection('recordings').doc(recDualId).collection('transcriptVersions').doc('1')).set({
      recordingId: recDualId,
      version: 1,
      chunkCount: 1,
      segmentCount: 1,
      totalBytes: 70,
      storageMode: 'dual_v1_v2',
      published: true,
      createdAt: new Date().toISOString(),
    });
    await track(
      db.collection('recordings').doc(recDualId).collection('transcriptVersions').doc('1').collection('chunks').doc('0')
    ).set({
      recordingId: recDualId,
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 70,
      segments: [{ segmentId: 'd0', speaker: 'S1', text: 'Authoritative dual chunk excerpt.', startTime: 1, endTime: 4 }],
    });

    // Seed corrupt chunked_v2 recording (aggregate segmentCount mismatch)
    const recCorruptId = `ws2_p2_corrupt_${ts}`;
    await track(db.collection('recordings').doc(recCorruptId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Emulator Corrupt Sync.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'chunked_v2',
      activeTranscriptVersion: 1,
      summary: { mainTopic: 'Corrupt', keyPoints: [], decisions: [], actionItems: [] },
    });
    await track(db.collection('recordings').doc(recCorruptId).collection('transcriptVersions').doc('1')).set({
      recordingId: recCorruptId,
      version: 1,
      chunkCount: 1,
      segmentCount: 99,
      totalBytes: 50,
      storageMode: 'chunked_v2',
      published: true,
      createdAt: new Date().toISOString(),
    });
    await track(
      db.collection('recordings').doc(recCorruptId).collection('transcriptVersions').doc('1').collection('chunks').doc('0')
    ).set({
      recordingId: recCorruptId,
      version: 1,
      chunkIndex: 0,
      segmentCount: 1,
      byteLength: 50,
      segments: [{ segmentId: 'c0', speaker: 'S1', text: 'Partial' }],
    });

    // 1. Unauthenticated -> 401
    const unauth = await postReport(null, { reportType: 'meeting_summary', format: 'xlsx', meetingId: recChunkedId });
    assert.equal(unauth.status, 401, `Expected 401, got ${unauth.status} ${serverErr}`);
    console.log('PASS 1: Unauthenticated POST /api/reports/generate rejected (401)');

    // 2. Unauthorized outsider -> 403
    const forbidden = await postReport(outsider.idToken, { reportType: 'meeting_summary', format: 'xlsx', meetingId: recChunkedId });
    assert.equal(forbidden.status, 403, `Expected 403, got ${forbidden.status}`);
    console.log('PASS 2: Caller without recording VIEW permission rejected (403)');

    // 3. Authorized owner -> chunked_v2 XLSX contains both chunks + mapped speaker
    const xlsxRes = await postReport(owner.idToken, { reportType: 'meeting_summary', format: 'xlsx', meetingId: recChunkedId });
    assert.equal(xlsxRes.status, 200, `Expected 200, got ${xlsxRes.status} body=${JSON.stringify(xlsxRes.json)}`);
    assert.equal(
      xlsxRes.headers.get('content-type'),
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    assert.ok((xlsxRes.headers.get('content-disposition') || '').includes('.xlsx'));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.buf as any);
    const sheet = wb.getWorksheet('Transcript Excerpts');
    assert.ok(sheet, 'XLSX must contain Transcript Excerpts sheet');
    assert.equal(sheet!.getCell('B2').value, 'Mapped Alice');
    assert.equal(sheet!.getCell('C2').value, 'Emulator chunk 0 excerpt.');
    assert.equal(sheet!.getCell('C3').value, 'Emulator chunk 1 excerpt.');
    const overviewSheet = wb.getWorksheet('Meeting Overview')!;
    let foundTakeawayInXlsx = false;
    overviewSheet.eachRow((row) => {
      if (
        String(row.getCell(1).value ?? '') === 'Strategic Takeaway 1' &&
        String(row.getCell(2).value ?? '') === 'Lock down v1 deprecation timeline before Q4.'
      ) {
        foundTakeawayInXlsx = true;
      }
    });
    assert.ok(foundTakeawayInXlsx, 'XLSX Meeting Overview must include smartRecap.strategicTakeaway');
    console.log('PASS 3: Authorized owner received 200 XLSX with chunked_v2 excerpts and strategicTakeaway');

    // 4. Authorized owner -> dual_v1_v2 PPTX excludes stale inline transcript
    const pptxRes = await postReport(owner.idToken, { reportType: 'meeting_summary', format: 'pptx', meetingId: recDualId });
    assert.equal(pptxRes.status, 200, `Expected 200, got ${pptxRes.status}`);
    assert.equal(
      pptxRes.headers.get('content-type'),
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    );
    const zip = await JSZip.loadAsync(pptxRes.buf);
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => zip.file(f)!.async('string'))
    );
    const joined = slideXmls.join('\n');
    assert.ok(joined.includes('Authoritative dual chunk excerpt.'), 'PPTX must include authoritative dual_v1_v2 excerpt');
    assert.ok(!joined.includes('STALE_LEGACY_INLINE_DO_NOT_USE'), 'PPTX must not include stale legacy inline transcript');
    console.log('PASS 4: dual_v1_v2 PPTX uses authoritative chunk and excludes stale inline transcript');

    // 5. Corrupt chunk metadata -> 500 INCONSISTENT_CHUNK without partial report
    const corruptRes = await postReport(owner.idToken, { reportType: 'meeting_summary', format: 'xlsx', meetingId: recCorruptId });
    assert.equal(corruptRes.status, 500, `Expected 500, got ${corruptRes.status}`);
    assert.equal(corruptRes.json?.error, 'INCONSISTENT_CHUNK');
    console.log('PASS 5: Corrupt chunk metadata fails closed with 500 INCONSISTENT_CHUNK');

    // 6. Bounded meeting_summary (>25 segments) emits X-Report-Truncated and X-Report-Warnings
    const recTruncId = `ws2_p2_trunc_${ts}`;
    await track(db.collection('recordings').doc(recTruncId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Emulator Truncated Sync.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'inline_v1',
      transcript: Array.from({ length: 30 }, (_, i) => ({
        speaker: 'S1',
        text: `Segment ${i + 1}`,
        startTime: i * 5,
        endTime: i * 5 + 3,
      })),
      summary: { mainTopic: 'Bounded', keyPoints: [], decisions: [], actionItems: [] },
    });
    const truncRes = await postReport(owner.idToken, { reportType: 'meeting_summary', format: 'xlsx', meetingId: recTruncId });
    assert.equal(truncRes.status, 200);
    assert.equal(truncRes.headers.get('x-report-truncated'), 'true');
    assert.ok(
      (truncRes.headers.get('x-report-warnings') || '').includes('bounded to 25 of 30'),
      `Expected X-Report-Warnings to disclose 25 of 30 bound, got: ${truncRes.headers.get('x-report-warnings')}`
    );
    console.log('PASS 6: Bounded meeting_summary emits X-Report-Truncated and X-Report-Warnings');

    // 7. management_review portfolio with multiple warnings (>25 projects & >500 tasks)
    const mgmtOwner = await getEmulatorToken(
      apiKey,
      `ws2_p4b_mgmt_${ts}@example.com`,
      'Pass1234!',
      'WS2 Mgmt Owner',
      (u) => createdUids.push(u)
    );

    const projBatch = db.batch();
    const firstProjectId = `ws2_p4b_proj_${ts}_00`;
    for (let i = 0; i < 26; i++) {
      const pid = `ws2_p4b_proj_${ts}_${String(i).padStart(2, '0')}`;
      const pRef = track(db.collection('projects').doc(pid));
      projBatch.set(pRef, {
        name: `Portfolio Proj ${i}`,
        userId: mgmtOwner.uid,
        createdAt: new Date().toISOString(),
      });
    }
    await projBatch.commit();

    // Seed 501 tasks on firstProjectId in 2 batches (500 + 1) to trigger task-limit warning too
    for (let offset = 0; offset < 501; offset += 500) {
      const tBatch = db.batch();
      const end = Math.min(501, offset + 500);
      for (let j = offset; j < end; j++) {
        const tRef = track(db.collection('tasks').doc(`ws2_p4b_task_${ts}_${j}`));
        tBatch.set(tRef, {
          projectId: firstProjectId,
          title: `Task ${j}`,
          status: 'pending',
          priority: 'medium',
          createdAt: new Date().toISOString(),
        });
      }
      await tBatch.commit();
    }

    const mgmtRes = await postReport(mgmtOwner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(mgmtRes.status, 200, `Expected 200 for management_review, got ${mgmtRes.status}`);
    assert.equal(mgmtRes.headers.get('x-report-truncated'), 'true');
    const rawWarnHeader = mgmtRes.headers.get('x-report-warnings') || '';
    const parsedWarnings = rawWarnHeader
      .split(/[;|]/)
      .map((w) => w.trim())
      .filter(Boolean);
    assert.ok(
      parsedWarnings.length >= 2,
      `Expected >=2 independently recoverable warnings, got ${parsedWarnings.length}: ${rawWarnHeader}`
    );
    assert.ok(
      parsedWarnings.some((w) => w.includes('25 projects')),
      `Expected portfolio limit warning, got: ${JSON.stringify(parsedWarnings)}`
    );
    assert.ok(
      parsedWarnings.some((w) => w.includes('500')),
      `Expected task limit warning, got: ${JSON.stringify(parsedWarnings)}`
    );
    console.log(`PASS 7: management_review emitted ${parsedWarnings.length} independently recoverable warnings`);

    // 8. Phase 4C: meeting_summary with exactly 500 linked tasks -> NO truncation warning
    const rec500Id = `ws2_p4c_tasks500_${ts}`;
    await track(db.collection('recordings').doc(rec500Id)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Emulator 500 Tasks.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'inline_v1',
      transcript: [{ speaker: 'S1', text: 'Single segment.', startTime: 0, endTime: 3 }],
      summary: { mainTopic: '500 Tasks', keyPoints: [], decisions: [], actionItems: [] },
    });
    const batch500 = db.batch();
    for (let i = 0; i < 500; i++) {
      const ref = track(db.collection('tasks').doc(`ws2_p4c_t500_${ts}_${i}`));
      batch500.set(ref, {
        sourceRecordingId: rec500Id,
        title: `Linked Task ${i + 1}`,
        status: 'pending',
        priority: 'medium',
      });
    }
    await batch500.commit();

    const res500 = await postReport(owner.idToken, {
      reportType: 'meeting_summary',
      format: 'xlsx',
      meetingId: rec500Id,
    });
    assert.equal(res500.status, 200, `Expected 200 for 500 tasks, got ${res500.status}`);
    assert.equal(res500.headers.get('x-report-truncated'), null, 'Exactly 500 tasks must NOT emit X-Report-Truncated');
    assert.equal(res500.headers.get('x-report-warnings'), null, 'Exactly 500 tasks must NOT emit X-Report-Warnings');
    console.log('PASS 8: meeting_summary with exactly 500 linked tasks emitted no truncation warning');

    // 9. Phase 4C: meeting_summary with 501 linked tasks -> truncated=true, warning, and 500 rows
    const rec501Id = `ws2_p4c_tasks501_${ts}`;
    await track(db.collection('recordings').doc(rec501Id)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Emulator 501 Tasks.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'inline_v1',
      transcript: [{ speaker: 'S1', text: 'Single segment.', startTime: 0, endTime: 3 }],
      summary: { mainTopic: '501 Tasks', keyPoints: [], decisions: [], actionItems: [] },
    });
    for (let offset = 0; offset < 501; offset += 500) {
      const b = db.batch();
      const end = Math.min(501, offset + 500);
      for (let i = offset; i < end; i++) {
        const ref = track(db.collection('tasks').doc(`ws2_p4c_t501_${ts}_${i}`));
        b.set(ref, {
          sourceRecordingId: rec501Id,
          title: `Linked Task 501-${i + 1}`,
          status: 'pending',
          priority: 'medium',
        });
      }
      await b.commit();
    }

    const res501 = await postReport(owner.idToken, {
      reportType: 'meeting_summary',
      format: 'xlsx',
      meetingId: rec501Id,
    });
    assert.equal(res501.status, 200, `Expected 200 for 501 tasks, got ${res501.status}`);
    assert.equal(res501.headers.get('x-report-truncated'), 'true');
    const warn501 = res501.headers.get('x-report-warnings') || '';
    assert.ok(warn501.includes('500'), `Expected linked-task 500 limit warning, got: ${warn501}`);
    const wb501 = new ExcelJS.Workbook();
    await wb501.xlsx.load(res501.buf as any);
    const actionsSheet501 = wb501.getWorksheet('Decisions & Action Items')!;
    let actionRows501 = 0;
    actionsSheet501.eachRow((r) => {
      if (String(r.getCell(1).value ?? '') === 'Action Item') actionRows501++;
    });
    assert.equal(actionRows501, 500, `Expected exactly 500 Action Item rows, got ${actionRows501}`);
    console.log('PASS 9: meeting_summary with 501 linked tasks emitted truncation warning and bounded output to 500');

    // 10. Phase 5B.1: Authorized project_status (200) & cross-tenant project_status rejection (403)
    const projAId = `ws2_p5b1_projA_${ts}`;
    const projBId = `ws2_p5b1_projB_${ts}`;
    await track(db.collection('projects').doc(projAId)).set({
      name: 'Tenant A Project',
      userId: owner.uid,
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('projects').doc(projBId)).set({
      name: 'Tenant B Secret Project',
      userId: outsider.uid,
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('tasks').doc(`ws2_p5b1_tA_${ts}`)).set({
      projectId: projAId,
      title: 'Tenant A Task',
      status: 'completed',
      priority: 'medium',
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('tasks').doc(`ws2_p5b1_tB_${ts}`)).set({
      projectId: projBId,
      title: 'Tenant B Secret Task',
      status: 'pending',
      priority: 'high',
      createdAt: new Date().toISOString(),
    });
    const recProjAId = `ws2_p5b4_recA_${ts}`;
    const recProjBId = `ws2_p5b4_recB_${ts}`;
    await track(db.collection('recordings').doc(recProjAId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      projectId: projAId,
      fileName: 'Security Budget Review.mp3',
      date: '2026-12-10',
      summary: {
        mainTopic: 'Q4 Security Budget',
        decisions: ['Approve Q4 security budget'],
        actionItems: [],
      },
    });
    await track(db.collection('recordings').doc(recProjBId)).set({
      userId: outsider.uid,
      ownerEmail: outsider.email,
      projectId: projBId,
      fileName: 'Tenant B Secret Sync.mp3',
      date: '2026-12-10',
      summary: {
        mainTopic: 'Secret',
        decisions: ['Tenant B Secret Decision'],
        actionItems: [],
      },
    });

    const projStatusOk = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(projStatusOk.status, 200, `Expected 200 for authorized project_status XLSX, got ${projStatusOk.status}`);

    const projStatusPptxOk = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'pptx',
      projectId: projAId,
    });
    assert.equal(projStatusPptxOk.status, 200, `Expected 200 for authorized project_status PPTX, got ${projStatusPptxOk.status}`);
    assert.ok(projStatusPptxOk.buf.subarray(0, 2).toString('utf8') === 'PK', 'Expected valid PPTX ZIP header');

    const projStatusCrossTenant = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'xlsx',
      projectId: projBId,
    });
    assert.equal(projStatusCrossTenant.status, 403, `Expected 403 for cross-tenant project_status, got ${projStatusCrossTenant.status}`);
    console.log('PASS 10: Authorized project_status XLSX & PPTX succeeded (200) and cross-tenant rejected (403)');

    // 11. Phase 5B.1/5B.2: Individual management_review XLSX & PPTX (200) & cross-tenant rejection (403)
    const indivMgmtOk = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(indivMgmtOk.status, 200, `Expected 200 for authorized individual management_review XLSX, got ${indivMgmtOk.status}`);

    const indivMgmtPptxOk = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'pptx',
      projectId: projAId,
    });
    assert.equal(indivMgmtPptxOk.status, 200, `Expected 200 for authorized individual management_review PPTX, got ${indivMgmtPptxOk.status}`);
    assert.ok(indivMgmtPptxOk.buf.subarray(0, 2).toString('utf8') === 'PK', 'Expected valid PPTX ZIP header');

    const indivMgmtCross = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projBId,
    });
    assert.equal(indivMgmtCross.status, 403, `Expected 403 for cross-tenant individual management_review, got ${indivMgmtCross.status}`);
    console.log('PASS 11: Individual management_review XLSX & PPTX succeeded (200) and cross-tenant rejected (403)');

    // 12. Phase 5B.1/5B.2: Portfolio management_review XLSX & PPTX + Meeting Summary PPTX + exact provenance population
    const meetingPptxOk = await postReport(owner.idToken, {
      reportType: 'meeting_summary',
      format: 'pptx',
      meetingId: recChunkedId,
    });
    assert.equal(meetingPptxOk.status, 200, `Expected 200 for meeting_summary PPTX, got ${meetingPptxOk.status}`);
    assert.ok(meetingPptxOk.buf.subarray(0, 2).toString('utf8') === 'PK', 'Expected valid PPTX ZIP header');

    const ownerPortfolioRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(ownerPortfolioRes.status, 200, `Expected 200 for owner portfolio management_review XLSX, got ${ownerPortfolioRes.status}`);
    const ownerPortfolioPptxRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'pptx',
      projectId: 'portfolio',
    });
    assert.equal(ownerPortfolioPptxRes.status, 200, `Expected 200 for owner portfolio management_review PPTX, got ${ownerPortfolioPptxRes.status}`);

    const wbOwnerPort = new ExcelJS.Workbook();
    await wbOwnerPort.xlsx.load(ownerPortfolioRes.buf as any);
    let portText = '';
    wbOwnerPort.eachSheet((ws) => {
      ws.eachRow((r) => {
        r.eachCell((c) => {
          portText += ` ${String(c.value ?? '')}`;
        });
      });
    });
    assert.ok(!portText.includes('Tenant B Secret'), 'Portfolio management_review leaked cross-tenant project/task');

    // Verify internal provenance captured from the live server.ts route validation stage
    const capturedFiles = fs.readdirSync(captureDir).map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));
    const capturedProj = capturedFiles.find((c) => c.reportType === 'project_status' && c.projectId === projAId);
    assert.ok(capturedProj, 'Expected captured provenance for live project_status route');
    assert.equal(capturedProj.validation.status, 'valid_with_limitations');
    const capturedProjComp = capturedProj.provenance.evidenceItems.find((i: any) => i.category === 'execution_progress');
    assert.deepEqual(capturedProjComp.sourcePopulation.evaluatedTaskIds, [`ws2_p5b1_tA_${ts}`]);
    assert.deepEqual(capturedProjComp.sourcePopulation.matchingTaskIds, [`ws2_p5b1_tA_${ts}`]);
    assert.equal(capturedProjComp.sourcePopulation.taskToProjectMap[`ws2_p5b1_tA_${ts}`], projAId);

    const capturedPort = [...capturedFiles].reverse().find((c) => c.reportType === 'management_review' && c.projectId === 'portfolio' && c.validation.status === 'valid_with_limitations');
    assert.ok(capturedPort, 'Expected captured provenance for live portfolio management_review route');
    const capturedPortMetric = capturedPort.provenance.evidenceItems.find((i: any) => i.category === 'portfolio_execution');
    assert.ok(capturedPortMetric.sourcePopulation.sourceProjectIds.includes(projAId));
    assert.ok(!capturedPortMetric.sourcePopulation.sourceProjectIds.includes(projBId), 'Portfolio provenance must not include Tenant B project');
    assert.equal(new Set(capturedPortMetric.sourcePopulation.evaluatedTaskIds).size, capturedPortMetric.sourcePopulation.evaluatedTaskIds.length, 'Portfolio evaluatedTaskIds must have no duplicates');
    assert.equal(capturedPortMetric.sourcePopulation.taskToProjectMap[`ws2_p5b1_tA_${ts}`], projAId);

    const capturedPortOverdue = capturedPort.provenance.evidenceItems.find((i: any) => i.category === 'overdue_commitments');
    assert.ok(capturedPortOverdue, 'Expected overdue_commitments finding in portfolio provenance');
    assert.deepEqual(capturedPortOverdue.sourcePopulation.matchingTaskIds, [], 'Expected empty matchingTaskIds when no tasks are overdue');

    const capturedMeeting = capturedFiles.find((c) => c.reportType === 'meeting_summary' && c.meetingId === recChunkedId);
    assert.ok(capturedMeeting, 'Expected captured provenance for live meeting_summary route');
    const capturedExcerpt = capturedMeeting.provenance.evidenceItems.find((i: any) => i.category === 'transcript_evidence');
    assert.equal(capturedExcerpt.classification, 'recorded_statement');

    // Phase 5B.4: Live route-level decision verification on individual & portfolio management_review
    const capturedIndivMgmt = capturedFiles.find((c) => c.reportType === 'management_review' && c.projectId === projAId);
    assert.ok(capturedIndivMgmt, 'Expected captured provenance for individual management_review');
    const verifiedDecisionItem = capturedIndivMgmt.provenance.evidenceItems.find(
      (i: any) => i.category === 'key_decision' && i.statement === 'Approve Q4 security budget'
    );
    assert.ok(verifiedDecisionItem, 'Expected verified key_decision in individual management_review provenance');
    assert.equal(verifiedDecisionItem.classification, 'previously_generated_ai_content');
    assert.equal(verifiedDecisionItem.locators[0]?.sourceType, 'recording');
    assert.equal(verifiedDecisionItem.locators[0]?.sourceRecordId, recProjAId);
    assert.equal(verifiedDecisionItem.locators[0]?.sourceFieldPath, 'summary.decisions');
    assert.ok(
      !capturedPort.provenance.evidenceItems.some((i: any) => String(i.statement).includes('Tenant B Secret Decision')),
      'Portfolio provenance must not include cross-tenant decisions'
    );

    // Phase 5C.2: Live route-level deterministic execution signals assertions
    const projSignals = capturedProj.deterministicIntelligence?.executionSignals;
    assert.ok(projSignals, 'Expected deterministicIntelligence.executionSignals for project_status');
    assert.equal(projSignals.status, 'complete');
    assert.equal(projSignals.period?.observationMode, 'current_state_snapshot');
    assert.ok(
      projSignals.evaluatedPopulation?.excludedTaskIds?.includes(`ws2_p5b1_tA_${ts}`),
      'Expected completed task to be in executionSignals.evaluatedPopulation.excludedTaskIds for project_status'
    );

    const indivMgmtSignals = capturedIndivMgmt.deterministicIntelligence?.executionSignals;
    assert.ok(indivMgmtSignals, 'Expected deterministicIntelligence.executionSignals for individual management_review');
    assert.equal(indivMgmtSignals.status, 'complete');
    assert.equal(indivMgmtSignals.period?.observationMode, 'period_bounded_evaluation');
    assert.equal(indivMgmtSignals.period?.historicalComparisonSupported, false);

    const portSignals = capturedPort.deterministicIntelligence?.executionSignals;
    assert.ok(portSignals, 'Expected deterministicIntelligence.executionSignals for portfolio management_review');
    assert.ok(
      portSignals.evaluatedPopulation?.sourceProjectIds?.includes(projAId),
      'Portfolio executionSignals must include authorized project A'
    );
    assert.ok(
      !portSignals.evaluatedPopulation?.sourceProjectIds?.includes(projBId),
      'Portfolio executionSignals must not include Tenant B project'
    );
    assert.ok(
      !portSignals.evaluatedPopulation?.evaluatedTaskIds?.includes(`ws2_p5b1_tB_${ts}`) &&
        !portSignals.evaluatedPopulation?.excludedTaskIds?.includes(`ws2_p5b1_tB_${ts}`),
      'Portfolio executionSignals must not include Tenant B tasks'
    );

    assert.equal(
      capturedMeeting.deterministicIntelligence,
      undefined,
      'Meeting summary must not populate deterministicIntelligence in Phase 5C.2'
    );

    // Phase 5B.5: Actual HTTP route-level forged-decision, unauthorized-recording, & unavailable-map tests
    const forgedHttpRes = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Decision-Scenario': 'forged_decision' }
    );
    assert.equal(forgedHttpRes.status, 200);

    const unauthRecHttpRes = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Decision-Scenario': 'unauthorized_recording_decision' }
    );
    assert.equal(unauthRecHttpRes.status, 200);

    const unavailMapHttpRes = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Decision-Scenario': 'unavailable_verification_map' }
    );
    assert.equal(unavailMapHttpRes.status, 200);

    const postScenarioCaptures = fs
      .readdirSync(captureDir)
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));

    const forgedCapture = postScenarioCaptures.find((c) => c.testDecisionScenario === 'forged_decision');
    assert.ok(forgedCapture, 'Expected captured provenance for forged_decision HTTP request');
    const forgedItem = forgedCapture.provenance.evidenceItems.find(
      (i: any) => i.category === 'key_decision' && i.statement === 'Forged Unverified Decision'
    );
    assert.ok(forgedItem, 'Expected Forged Unverified Decision in captured provenance');
    assert.equal(forgedItem.classification, 'static_template', 'Forged decision must never be classified as previously_generated_ai_content');
    assert.deepEqual(forgedItem.locators, []);

    const unauthRecCapture = postScenarioCaptures.find((c) => c.testDecisionScenario === 'unauthorized_recording_decision');
    assert.ok(unauthRecCapture, 'Expected captured provenance for unauthorized_recording_decision HTTP request');
    const unauthRecItem = unauthRecCapture.provenance.evidenceItems.find(
      (i: any) => i.category === 'key_decision' && i.statement === 'Cross-Tenant Forged Decision'
    );
    assert.ok(unauthRecItem, 'Expected Cross-Tenant Forged Decision in captured provenance');
    assert.equal(unauthRecItem.classification, 'static_template', 'Unauthorized recording decision must downgrade to static_template');
    assert.deepEqual(unauthRecItem.locators, []);

    const unavailMapCapture = postScenarioCaptures.find((c) => c.testDecisionScenario === 'unavailable_verification_map');
    assert.ok(unavailMapCapture, 'Expected captured provenance for unavailable_verification_map HTTP request');
    const unavailItem = unavailMapCapture.provenance.evidenceItems.find(
      (i: any) => i.category === 'key_decision' && i.statement === 'Approve Q4 security budget'
    );
    assert.ok(unavailItem, 'Expected key_decision item when verification map is unavailable');
    assert.equal(unavailItem.classification, 'static_template', 'Decision without verification map must downgrade to static_template');
    assert.deepEqual(unavailItem.locators, []);

    console.log('PASS 12: All 8 report paths, portfolio isolation, and live route decision forgery protections verified');

    // 13. Phase 5B.1: Malformed evidence locator (inverted transcript offsets) fails closed before export
    const recBadLocId = `ws2_p5b1_badloc_${ts}`;
    await track(db.collection('recordings').doc(recBadLocId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      fileName: 'Bad Locator Recording.mp3',
      date: '2026-12-10',
      transcriptStorageMode: 'inline_v1',
      transcript: [{ speaker: 'Alice', text: 'Inverted offsets', startTime: 25, endTime: 5 }],
      summary: { mainTopic: 'Bad Loc', keyPoints: [], decisions: [], actionItems: [] },
    });
    const badLocRes = await postReport(owner.idToken, {
      reportType: 'meeting_summary',
      format: 'xlsx',
      meetingId: recBadLocId,
    });
    assert.equal(badLocRes.status, 500, `Expected 500 fail-closed for malformed evidence locator, got ${badLocRes.status}`);
    assert.equal(badLocRes.json?.error, 'PROVENANCE_VALIDATION_FAILED');
    console.log('PASS 13: Malformed evidence locator failed closed with 500 PROVENANCE_VALIDATION_FAILED before export');

    // 14. Phase 5C.2.1: Management Review reporting-period consistency (default 30d vs explicit period, individual & portfolio)
    const nowMs = Date.now();
    const isoDateOffset = (daysOffset: number): string => {
      const d = new Date(nowMs + daysOffset * 86400000);
      return d.toISOString().split('T')[0];
    };
    const todayUtcMs = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    const expectedDefaultStart = new Date(todayUtcMs - 30 * 86400000).toISOString().split('T')[0];
    const expectedDefaultEnd = new Date(todayUtcMs).toISOString().split('T')[0];
    const oldStart = isoDateOffset(-65);
    const oldEnd = isoDateOffset(-55);
    const oldCreatedIso = `${isoDateOffset(-60)}T12:00:00.000Z`;
    const recentCreatedIso = new Date(nowMs).toISOString();

    const projA2Id = `ws2_p5c21_projA2_${ts}`;
    await track(db.collection('projects').doc(projA2Id)).set({
      name: 'Tenant A Second Project',
      userId: owner.uid,
      createdAt: recentCreatedIso,
    });

    const tActiveInPeriodId = `ws2_p5c21_tIn_${ts}`;
    const tOldOutOfPeriodId = `ws2_p5c21_tOld_${ts}`;
    const tProjA2InPeriodId = `ws2_p5c21_tA2In_${ts}`;
    const tProjA2OldId = `ws2_p5c21_tA2Old_${ts}`;

    await track(db.collection('tasks').doc(tActiveInPeriodId)).set({
      projectId: projAId,
      title: 'In-Period Overdue Task',
      status: 'in_progress',
      priority: 'high',
      dueDate: isoDateOffset(-5),
      assigneeEmail: 'alice@acme.com',
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tOldOutOfPeriodId)).set({
      projectId: projAId,
      title: 'Out-of-Period Historical Task',
      status: 'in_progress',
      priority: 'urgent',
      dueDate: isoDateOffset(-45),
      assigneeEmail: 'alice@acme.com',
      createdAt: oldCreatedIso,
    });
    await track(db.collection('tasks').doc(tProjA2InPeriodId)).set({
      projectId: projA2Id,
      title: 'Project A2 In-Period Unassigned Task',
      status: 'pending',
      priority: 'medium',
      dueDate: isoDateOffset(5),
      assigneeEmail: 'Unassigned',
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tProjA2OldId)).set({
      projectId: projA2Id,
      title: 'Project A2 Old Task',
      status: 'in_progress',
      priority: 'high',
      dueDate: isoDateOffset(-45),
      assigneeEmail: 'bob@acme.com',
      createdAt: oldCreatedIso,
    });

    const beforeP5c21Files = new Set(fs.readdirSync(captureDir));

    // 14a. Individual Management Review WITHOUT explicit dates -> default 30-day period filters collection & signals
    const indivDefaultRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(indivDefaultRes.status, 200, `Expected 200 for individual management_review default period, got ${indivDefaultRes.status}`);

    // 14b. Individual Management Review WITH explicit historical dates -> explicit period filters collection & signals
    const indivExplicitRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projAId,
      startDate: oldStart,
      endDate: oldEnd,
    });
    assert.equal(indivExplicitRes.status, 200, `Expected 200 for individual management_review explicit period, got ${indivExplicitRes.status}`);

    // 14c. Portfolio Management Review WITHOUT explicit dates -> default 30-day period applied to every authorized project
    const portDefaultRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(portDefaultRes.status, 200, `Expected 200 for portfolio management_review default period, got ${portDefaultRes.status}`);

    const p5c21Captures = fs
      .readdirSync(captureDir)
      .filter((f) => !beforeP5c21Files.has(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));

    const capIndivDefault = p5c21Captures.find(
      (c) => c.reportType === 'management_review' && c.projectId === projAId && c.deterministicIntelligence?.executionSignals?.period?.startDate === expectedDefaultStart
    );
    assert.ok(capIndivDefault, 'Expected captured individual management_review with default 30-day period');
    const sigIndivDefault = capIndivDefault.deterministicIntelligence.executionSignals;
    assert.equal(sigIndivDefault.period.startDate, expectedDefaultStart);
    assert.equal(sigIndivDefault.period.endDate, expectedDefaultEnd);
    assert.ok(sigIndivDefault.evaluatedPopulation.evaluatedTaskIds.includes(tActiveInPeriodId), 'Default period must include in-period active task');
    assert.ok(!sigIndivDefault.evaluatedPopulation.evaluatedTaskIds.includes(tOldOutOfPeriodId), 'Default period must exclude out-of-period task');
    assert.ok(!sigIndivDefault.evaluatedPopulation.excludedTaskIds.includes(tOldOutOfPeriodId), 'Out-of-period task must not enter collected population');
    assert.ok(
      sigIndivDefault.signals.some((s: any) => s.signalType === 'overdue_task' && s.sourceTaskId === tActiveInPeriodId),
      'Live HTTP route must produce overdue_task signal for seeded in-period active task'
    );
    assert.ok(
      !sigIndivDefault.signals.some((s: any) => s.sourceTaskId === tOldOutOfPeriodId),
      'Out-of-period task must not produce execution signals'
    );
    const indivDefaultMetric = capIndivDefault.provenance.evidenceItems.find((i: any) => i.category === 'portfolio_execution');
    assert.ok(indivDefaultMetric.sourcePopulation.evaluatedTaskIds.includes(tActiveInPeriodId));
    assert.ok(!indivDefaultMetric.sourcePopulation.evaluatedTaskIds.includes(tOldOutOfPeriodId));

    const capIndivExplicit = p5c21Captures.find(
      (c) => c.reportType === 'management_review' && c.projectId === projAId && c.deterministicIntelligence?.executionSignals?.period?.startDate === oldStart
    );
    assert.ok(capIndivExplicit, 'Expected captured individual management_review with explicit historical period');
    const sigIndivExplicit = capIndivExplicit.deterministicIntelligence.executionSignals;
    assert.equal(sigIndivExplicit.period.startDate, oldStart);
    assert.equal(sigIndivExplicit.period.endDate, oldEnd);
    assert.ok(sigIndivExplicit.evaluatedPopulation.evaluatedTaskIds.includes(tOldOutOfPeriodId), 'Explicit period must include historical task');
    assert.ok(!sigIndivExplicit.evaluatedPopulation.evaluatedTaskIds.includes(tActiveInPeriodId), 'Explicit historical period must exclude recent task');
    assert.ok(
      sigIndivExplicit.signals.some((s: any) => s.signalType === 'overdue_task' && s.sourceTaskId === tOldOutOfPeriodId),
      'Explicit historical period must produce overdue_task signal for historical task'
    );
    assert.ok(
      !sigIndivExplicit.signals.some((s: any) => s.sourceTaskId === tActiveInPeriodId),
      'Recent task outside explicit historical period must not produce signals'
    );

    const capPortDefault = p5c21Captures.find(
      (c) => c.reportType === 'management_review' && c.projectId === 'portfolio'
    );
    assert.ok(capPortDefault, 'Expected captured portfolio management_review with default 30-day period');
    const sigPortDefault = capPortDefault.deterministicIntelligence.executionSignals;
    assert.equal(sigPortDefault.period.startDate, expectedDefaultStart);
    assert.equal(sigPortDefault.period.endDate, expectedDefaultEnd);
    assert.ok(sigPortDefault.evaluatedPopulation.sourceProjectIds.includes(projAId));
    assert.ok(sigPortDefault.evaluatedPopulation.sourceProjectIds.includes(projA2Id));
    assert.ok(!sigPortDefault.evaluatedPopulation.sourceProjectIds.includes(projBId));
    assert.ok(sigPortDefault.evaluatedPopulation.evaluatedTaskIds.includes(tActiveInPeriodId));
    assert.ok(sigPortDefault.evaluatedPopulation.evaluatedTaskIds.includes(tProjA2InPeriodId));
    assert.ok(!sigPortDefault.evaluatedPopulation.evaluatedTaskIds.includes(tOldOutOfPeriodId));
    assert.ok(!sigPortDefault.evaluatedPopulation.evaluatedTaskIds.includes(tProjA2OldId));
    assert.ok(
      sigPortDefault.signals.some((s: any) => s.signalType === 'overdue_task' && s.sourceTaskId === tActiveInPeriodId),
      'Portfolio route must emit overdue_task signal for projA in-period task'
    );
    assert.ok(
      sigPortDefault.signals.some((s: any) => s.signalType === 'unassigned_active_commitment' && s.sourceTaskId === tProjA2InPeriodId),
      'Portfolio route must emit unassigned_active_commitment signal for projA2 in-period task'
    );
    assert.ok(
      !sigPortDefault.signals.some((s: any) => s.sourceTaskId === tOldOutOfPeriodId || s.sourceTaskId === tProjA2OldId),
      'Portfolio route must not emit signals for out-of-period tasks across any project'
    );
    console.log('PASS 14: Management Review reporting-period consistency (default 30d, explicit dates, portfolio, live signals) verified');

    // 15. Phase 5C.3: Deterministic execution risk evaluation across Project Status, Individual & Portfolio Management Review
    const tRiskRootId = `ws2_p5c3_root_${ts}`;
    const tRiskDown1Id = `ws2_p5c3_d1_${ts}`;
    const tRiskDown2Id = `ws2_p5c3_d2_${ts}`;
    const tRiskA2Id = `ws2_p5c3_a2_${ts}`;
    const created20dIso = `${isoDateOffset(-20)}T10:00:00.000Z`;
    const created10dIso = `${isoDateOffset(-10)}T10:00:00.000Z`;

    await track(db.collection('tasks').doc(tRiskRootId)).set({
      projectId: projAId,
      title: 'Root Auth Bottleneck Task',
      status: 'in_progress',
      priority: 'high',
      dueDate: isoDateOffset(10),
      assigneeEmail: 'alice@acme.com',
      createdAt: created20dIso,
      activityHistory: [
        {
          action: 'due_date_set',
          timestamp: `${isoDateOffset(-12)}T10:00:00.000Z`,
          previousDueDate: isoDateOffset(-5),
          newDueDate: isoDateOffset(2),
        },
        {
          action: 'due_date_set',
          timestamp: `${isoDateOffset(-4)}T10:00:00.000Z`,
          previousDueDate: isoDateOffset(2),
          newDueDate: isoDateOffset(10),
        },
      ],
    });
    await track(db.collection('tasks').doc(tRiskDown1Id)).set({
      projectId: projAId,
      title: 'Downstream Task 1',
      status: 'pending',
      priority: 'medium',
      dueDate: isoDateOffset(12),
      assigneeEmail: 'bob@acme.com',
      prerequisiteTaskIds: [tRiskRootId],
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tRiskDown2Id)).set({
      projectId: projAId,
      title: 'Downstream Task 2',
      status: 'pending',
      priority: 'medium',
      dueDate: isoDateOffset(14),
      assigneeEmail: 'carol@acme.com',
      prerequisiteTaskIds: [tRiskRootId],
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tRiskA2Id)).set({
      projectId: projA2Id,
      title: 'Proj A2 Aged Task',
      status: 'in_progress',
      priority: 'medium',
      dueDate: isoDateOffset(8),
      assigneeEmail: 'dave@acme.com',
      createdAt: created10dIso,
    });

    const beforeP5c3Files = new Set(fs.readdirSync(captureDir));

    const p5c3ProjRes = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(p5c3ProjRes.status, 200, `Expected 200 for project_status with risks, got ${p5c3ProjRes.status}`);

    const p5c3IndivMgmtRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(p5c3IndivMgmtRes.status, 200, `Expected 200 for individual management_review with risks, got ${p5c3IndivMgmtRes.status}`);

    const p5c3PortMgmtRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(p5c3PortMgmtRes.status, 200, `Expected 200 for portfolio management_review with risks, got ${p5c3PortMgmtRes.status}`);

    const p5c3Captures = fs
      .readdirSync(captureDir)
      .filter((f) => !beforeP5c3Files.has(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));

    const capP5c3Proj = p5c3Captures.find((c) => c.reportType === 'project_status' && c.projectId === projAId);
    assert.ok(capP5c3Proj, 'Expected captured provenance for Phase 5C.3 project_status');
    const riskProj = capP5c3Proj.deterministicIntelligence?.riskEvaluation;
    assert.ok(riskProj, 'Expected deterministicIntelligence.riskEvaluation on project_status');
    assert.equal(riskProj.status, 'complete');
    assert.ok(riskProj.risks.some((r: any) => r.riskType === 'age_tier_escalation' && r.sourceTaskId === tRiskRootId));
    const projBottleneck = riskProj.risks.find((r: any) => r.riskType === 'dependency_bottleneck' && r.sourceTaskId === tRiskRootId);
    assert.ok(projBottleneck, 'Expected dependency_bottleneck risk on project_status');
    assert.ok(projBottleneck.supportingTaskIds.includes(tRiskDown1Id));
    assert.ok(projBottleneck.supportingTaskIds.includes(tRiskDown2Id));
    assert.ok(projBottleneck.signalIds.includes(`blocked_dependency::task::${tRiskDown1Id}`));
    assert.ok(riskProj.risks.some((r: any) => r.riskType === 'repeated_deadline_slippage' && r.sourceTaskId === tRiskRootId));
    assert.ok(riskProj.historicalDataLimitations.length >= 1, 'Expected historicalDataLimitations on project_status');

    const capP5c3Indiv = p5c3Captures.find((c) => c.reportType === 'management_review' && c.projectId === projAId);
    assert.ok(capP5c3Indiv, 'Expected captured provenance for Phase 5C.3 individual management_review');
    const riskIndiv = capP5c3Indiv.deterministicIntelligence?.riskEvaluation;
    assert.ok(riskIndiv, 'Expected deterministicIntelligence.riskEvaluation on individual management_review');
    assert.equal(riskIndiv.period.observationMode, 'period_bounded_evaluation');
    assert.ok(riskIndiv.risks.some((r: any) => r.riskType === 'dependency_bottleneck' && r.sourceTaskId === tRiskRootId));
    assert.ok(
      !riskIndiv.risks.some((r: any) => r.sourceTaskId === tOldOutOfPeriodId),
      'Out-of-period task must not generate risk findings in default 30-day management_review'
    );

    const capP5c3Port = p5c3Captures.find((c) => c.reportType === 'management_review' && c.projectId === 'portfolio');
    assert.ok(capP5c3Port, 'Expected captured provenance for Phase 5C.3 portfolio management_review');
    const riskPort = capP5c3Port.deterministicIntelligence?.riskEvaluation;
    assert.ok(riskPort, 'Expected deterministicIntelligence.riskEvaluation on portfolio management_review');
    assert.ok(riskPort.risks.some((r: any) => r.projectId === projAId && r.sourceTaskId === tRiskRootId));
    assert.ok(riskPort.risks.some((r: any) => r.projectId === projA2Id && r.sourceTaskId === tRiskA2Id));
    assert.ok(!riskPort.risks.some((r: any) => r.projectId === projBId), 'Cross-tenant project must not contribute risk findings');
    assert.ok(!riskPort.risks.some((r: any) => r.sourceTaskId === tOldOutOfPeriodId), 'Out-of-period task must not contribute portfolio risks');
    console.log('PASS 15: Phase 5C.3 deterministic execution risk evaluation across Project Status, Individual & Portfolio Management Review verified');

    // 16. Phase 5C.4: Continuity intelligence across Individual & Portfolio Management Review (and unchanged Project Status / Meeting Summary)
    const recContProjAId = `ws2_p5c4_recA_${ts}`;
    const tContRecId = `ws2_p5c4_tRec_${ts}`;
    const tContCrId = `ws2_p5c4_tCr_${ts}`;
    const tContFuId = `ws2_p5c4_tFu_${ts}`;
    const tContUnvId = `ws2_p5c4_tUnv_${ts}`;
    const crContId = `ws2_p5c4_cr_${ts}`;
    const fmContId = `ws2_p5c4_fm_${ts}`;

    await track(db.collection('recordings').doc(recContProjAId)).set({
      userId: owner.uid,
      ownerEmail: owner.email,
      projectId: projAId,
      fileName: 'Continuity Planning Sync.mp3',
      date: isoDateOffset(-3),
      unifiedIntelligence: {
        unresolvedTopics: [
          { id: `topic_p5c4_${ts}`, topic: 'Disaster Recovery Drill Cadence', reasonUnresolved: 'Pending ops sign-off' },
        ],
      },
      summary: { mainTopic: 'Continuity', decisions: [], actionItems: [] },
    });
    await track(db.collection('tasks').doc(tContRecId)).set({
      projectId: projAId,
      title: 'Recording-Linked Continuity Task',
      status: 'in_progress',
      priority: 'high',
      dueDate: isoDateOffset(-2),
      sourceRecordingId: recContProjAId,
      assigneeEmail: 'alice@acme.com',
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tContCrId)).set({
      projectId: projAId,
      title: 'Resolution-Linked Continuity Task',
      status: 'pending',
      priority: 'high',
      dueDate: isoDateOffset(-1),
      assigneeEmail: 'bob@acme.com',
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tContFuId)).set({
      projectId: projAId,
      title: 'Follow-Up Linked Continuity Task',
      status: 'pending',
      priority: 'medium',
      dueDate: isoDateOffset(-1),
      assigneeEmail: 'carol@acme.com',
      createdAt: recentCreatedIso,
    });
    await track(db.collection('tasks').doc(tContUnvId)).set({
      projectId: projAId,
      title: 'Unverified Continuity Task',
      status: 'pending',
      priority: 'low',
      dueDate: isoDateOffset(-1),
      assigneeEmail: 'Unassigned',
      createdAt: recentCreatedIso,
    });
    await track(db.collection('continuityResolutions').doc(crContId)).set({
      id: crContId,
      projectId: projAId,
      taskId: tContCrId,
      itemId: `topic_p5c4_${ts}`,
      outcome: 'deferred',
      deferralCount: 2,
      resolvedAt: recentCreatedIso,
    });
    await track(db.collection('followUpMeetings').doc(fmContId)).set({
      id: fmContId,
      projectId: projAId,
      relatedTaskIds: [tContFuId],
      relatedExceptionIds: [],
      title: 'Continuity Follow-up',
      status: 'proposed',
      createdAt: recentCreatedIso,
    });

    const beforeP5c4Files = new Set(fs.readdirSync(captureDir));

    const p5c4IndivMgmtRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(p5c4IndivMgmtRes.status, 200, `Expected 200 for Phase 5C.4 individual management_review, got ${p5c4IndivMgmtRes.status}`);

    const p5c4PortMgmtRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(p5c4PortMgmtRes.status, 200, `Expected 200 for Phase 5C.4 portfolio management_review, got ${p5c4PortMgmtRes.status}`);

    const p5c4ProjRes = await postReport(owner.idToken, {
      reportType: 'project_status',
      format: 'xlsx',
      projectId: projAId,
    });
    assert.equal(p5c4ProjRes.status, 200, `Expected 200 for Phase 5C.4 project_status, got ${p5c4ProjRes.status}`);

    const p5c4MeetingRes = await postReport(owner.idToken, {
      reportType: 'meeting_summary',
      format: 'xlsx',
      meetingId: recChunkedId,
    });
    assert.equal(p5c4MeetingRes.status, 200, `Expected 200 for Phase 5C.4 meeting_summary, got ${p5c4MeetingRes.status}`);

    const p5c4Captures = fs
      .readdirSync(captureDir)
      .filter((f) => !beforeP5c4Files.has(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));

    const capP5c4Indiv = p5c4Captures.find((c) => c.reportType === 'management_review' && c.projectId === projAId);
    assert.ok(capP5c4Indiv, 'Expected captured provenance for Phase 5C.4 individual management_review');
    assert.ok(capP5c4Indiv.deterministicIntelligence?.executionSignals, 'executionSignals must remain present');
    assert.ok(capP5c4Indiv.deterministicIntelligence?.riskEvaluation, 'riskEvaluation must remain present');
    const contIndiv = capP5c4Indiv.deterministicIntelligence?.continuity;
    assert.ok(contIndiv, 'Expected deterministicIntelligence.continuity on individual management_review');
    assert.equal(contIndiv.status, 'complete');
    assert.equal(contIndiv.structuredAgendaRef?.projectId, projAId);

    const fRecIndiv = contIndiv.findings.find((f: any) => f.sourceTaskId === tContRecId);
    assert.ok(fRecIndiv && fRecIndiv.hasVerifiedExecutionLink === true && fRecIndiv.verifiedExecutionLink?.relationshipType === 'task_source_recording');
    const fCrIndiv = contIndiv.findings.find((f: any) => f.sourceTaskId === tContCrId);
    assert.ok(fCrIndiv && fCrIndiv.hasVerifiedExecutionLink === true && fCrIndiv.verifiedExecutionLink?.relationshipType === 'continuity_resolution');
    const fFuIndiv = contIndiv.findings.find((f: any) => f.sourceTaskId === tContFuId);
    assert.ok(fFuIndiv && fFuIndiv.hasVerifiedExecutionLink === true && fFuIndiv.verifiedExecutionLink?.relationshipType === 'follow_up_conversion');
    const fUnvIndiv = contIndiv.findings.find((f: any) => f.sourceTaskId === tContUnvId);
    assert.ok(fUnvIndiv && fUnvIndiv.hasVerifiedExecutionLink === false && fUnvIndiv.verifiedExecutionLink === undefined);
    assert.ok(contIndiv.findings.some((f: any) => String(f.title).includes('Disaster Recovery Drill Cadence')));

    const capP5c4Port = p5c4Captures.find((c) => c.reportType === 'management_review' && c.projectId === 'portfolio');
    assert.ok(capP5c4Port, 'Expected captured provenance for Phase 5C.4 portfolio management_review');
    const contPort = capP5c4Port.deterministicIntelligence?.continuity;
    assert.ok(contPort, 'Expected deterministicIntelligence.continuity on portfolio management_review');
    assert.equal(contPort.structuredAgendaRef, null);
    assert.ok(contPort.findings.some((f: any) => f.projectId === projAId && f.sourceTaskId === tContRecId));
    assert.ok(contPort.findings.some((f: any) => f.projectId === projA2Id));
    assert.ok(!contPort.findings.some((f: any) => f.projectId === projBId), 'Cross-tenant project must not enter portfolio continuity');

    const capP5c4Proj = p5c4Captures.find((c) => c.reportType === 'project_status' && c.projectId === projAId);
    assert.equal(capP5c4Proj?.deterministicIntelligence?.continuity, undefined, 'Project Status must remain unchanged without continuity section');
    const capP5c4Meeting = p5c4Captures.find((c) => c.reportType === 'meeting_summary' && c.meetingId === recChunkedId);
    assert.equal(capP5c4Meeting?.deterministicIntelligence, undefined, 'Meeting Summary must remain unchanged without deterministicIntelligence');

    // Phase 5C.4 Final Correction: Continuity source read failure cannot silently produce status='complete'
    const beforeContFailFiles = new Set(fs.readdirSync(captureDir));
    const p5c4FailSourceRes = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Continuity-Fail-Source': 'recommendations' }
    );
    assert.equal(p5c4FailSourceRes.status, 200, `Expected 200 partial management_review on source failure, got ${p5c4FailSourceRes.status}`);
    const failSourceCaptures = fs
      .readdirSync(captureDir)
      .filter((f) => !beforeContFailFiles.has(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));
    const capFailSource = failSourceCaptures.find((c) => c.reportType === 'management_review' && c.projectId === projAId);
    assert.ok(capFailSource, 'Expected captured provenance for continuity source failure test');
    const contFail = capFailSource.deterministicIntelligence?.continuity;
    assert.ok(contFail, 'Expected deterministicIntelligence.continuity on partial source failure');
    assert.equal(contFail.status, 'partial', 'Continuity source read failure must produce status="partial", never "complete"');
    assert.ok(
      contFail.limitations.some((l: string) => l.includes('recommendations')),
      'Partial continuity section must disclose the failed recommendations source'
    );
    assert.ok(
      contFail.findings.some((f: any) => f.sourceTaskId === tContRecId && f.hasVerifiedExecutionLink === true),
      'Valid continuity findings from non-failing sources must remain usable'
    );
    console.log('PASS 16: Phase 5C.4 continuity intelligence across Individual & Portfolio Management Review (and unchanged Project Status / Meeting Summary + source failure transparency) verified');

    // 17. Phase 5C.5: Portfolio partial completeness when one authorized project has 0 tasks & report-level consistency
    const projAEmptyId = `ws2_p5c5_empty_${ts}`;
    await track(db.collection('projects').doc(projAEmptyId)).set({
      name: 'Tenant A Empty Project',
      userId: owner.uid,
      createdAt: recentCreatedIso,
    });
    const beforeP5c5Files = new Set(fs.readdirSync(captureDir));
    const p5c5PortRes = await postReport(owner.idToken, {
      reportType: 'management_review',
      format: 'xlsx',
      projectId: 'portfolio',
    });
    assert.equal(p5c5PortRes.status, 200, `Expected 200 for Phase 5C.5 portfolio with empty project, got ${p5c5PortRes.status}`);

    const p5c5Captures = fs
      .readdirSync(captureDir)
      .filter((f) => !beforeP5c5Files.has(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));
    const capP5c5Port = p5c5Captures.find((c) => c.reportType === 'management_review' && c.projectId === 'portfolio');
    assert.ok(capP5c5Port, 'Expected captured provenance for Phase 5C.5 portfolio');
    assert.notEqual(capP5c5Port.validation?.status, 'invalid');
    const di5c5 = capP5c5Port.deterministicIntelligence;
    assert.equal(di5c5?.executionSignals?.status, 'partial', 'Portfolio executionSignals must be partial when an authorized project has 0 tasks');
    assert.ok(di5c5?.executionSignals?.limitations?.some((l: string) => l.includes(projAEmptyId)));
    assert.equal(di5c5?.riskEvaluation?.status, 'partial', 'Portfolio riskEvaluation must be partial when an authorized project has 0 tasks');
    assert.ok(di5c5?.riskEvaluation?.historicalDataLimitations?.some((l: string) => l.includes(projAEmptyId)));
    assert.equal(di5c5?.continuity?.status, 'partial', 'Portfolio continuity must be partial when an authorized project has insufficient data');
    assert.ok(di5c5?.continuity?.limitations?.some((l: string) => l.includes(projAEmptyId)));
    assert.ok(di5c5?.executionSignals?.signals?.some((s: any) => s.projectId === projAId), 'Valid project findings must be preserved');
    assert.equal(di5c5?.executionSignals?.period?.startDate, di5c5?.riskEvaluation?.period?.startDate);
    assert.equal(di5c5?.executionSignals?.period?.startDate, di5c5?.continuity?.period?.startDate);
    console.log('PASS 17: Phase 5C.5 portfolio partial completeness, period consistency, and provenance alignment verified');

    // 18. Phase 5C.5 Final Bounded Correction: Truncation + Source Failure HTTP header & status matrix
    // 18a. Individual: Continuity truncation without source failure -> X-Report-Truncated: true, status='truncated'
    const before18Files = new Set(fs.readdirSync(captureDir));
    const indivTruncOnly = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Continuity-Truncate': 'true' }
    );
    assert.equal(indivTruncOnly.status, 200);
    assert.equal(indivTruncOnly.headers.get('x-report-truncated'), 'true', 'Continuity truncation without failure must emit X-Report-Truncated: true');
    assert.ok(String(indivTruncOnly.headers.get('x-report-warnings') || '').includes('bounded limit'));

    // 18b. Individual: Continuity source failure without truncation -> no X-Report-Truncated, warnings present, status='partial'
    const indivFailOnly = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Continuity-Fail-Source': 'recommendations' }
    );
    assert.equal(indivFailOnly.status, 200);
    assert.equal(indivFailOnly.headers.get('x-report-truncated'), null, 'Source failure without truncation must not falsely emit X-Report-Truncated');
    assert.ok(String(indivFailOnly.headers.get('x-report-warnings') || '').includes('recommendations'));

    // 18c. Individual: Continuity source failure + truncation -> BOTH X-Report-Truncated: true AND warnings, status='partial'
    const indivFailAndTrunc = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: projAId },
      { 'X-Test-Continuity-Fail-Source': 'recommendations', 'X-Test-Continuity-Truncate': 'true' }
    );
    assert.equal(indivFailAndTrunc.status, 200);
    assert.equal(indivFailAndTrunc.headers.get('x-report-truncated'), 'true', 'Combined failure + truncation must emit X-Report-Truncated: true');
    assert.ok(String(indivFailAndTrunc.headers.get('x-report-warnings') || '').includes('recommendations'));
    assert.ok(String(indivFailAndTrunc.headers.get('x-report-warnings') || '').includes('bounded limit'));

    // 18d. Portfolio: Failure without truncation vs Failure + truncation
    const portFailOnly = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: 'portfolio' },
      { 'X-Test-Continuity-Fail-Source': 'recommendations' }
    );
    assert.equal(portFailOnly.status, 200);
    assert.equal(portFailOnly.headers.get('x-report-truncated'), null, 'Portfolio source failure without truncation must not emit X-Report-Truncated');
    assert.ok(String(portFailOnly.headers.get('x-report-warnings') || '').includes('recommendations'));

    const portFailAndTrunc = await postReport(
      owner.idToken,
      { reportType: 'management_review', format: 'xlsx', projectId: 'portfolio' },
      { 'X-Test-Continuity-Fail-Source': 'recommendations', 'X-Test-Continuity-Truncate': 'true' }
    );
    assert.equal(portFailAndTrunc.status, 200);
    assert.equal(portFailAndTrunc.headers.get('x-report-truncated'), 'true', 'Portfolio combined failure + truncation must emit X-Report-Truncated: true');
    assert.ok(String(portFailAndTrunc.headers.get('x-report-warnings') || '').includes('recommendations'));
    assert.ok(String(portFailAndTrunc.headers.get('x-report-warnings') || '').includes('bounded limit'));

    const p18Captures = fs
      .readdirSync(captureDir)
      .filter((f) => !before18Files.has(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));
    const capIndivTruncOnly = p18Captures.find((c) => c.projectId === projAId && c.deterministicIntelligence?.continuity?.status === 'truncated');
    assert.ok(capIndivTruncOnly, 'Expected status="truncated" for continuity truncation without source failure');
    const partialIndivCount = p18Captures.filter((c) => c.projectId === projAId && c.deterministicIntelligence?.continuity?.status === 'partial').length;
    assert.equal(partialIndivCount, 2, 'Both fail-only and fail+truncation individual requests must preserve status="partial"');
    const partialPortCount = p18Captures.filter((c) => c.projectId === 'portfolio' && c.deterministicIntelligence?.continuity?.status === 'partial').length;
    assert.equal(partialPortCount, 2, 'Both fail-only and fail+truncation portfolio requests must preserve status="partial"');
    console.log('PASS 18: Phase 5C.5 truncation + source failure HTTP header & status matrix (individual & portfolio) verified');

    // =========================================================================
    // PHASE 5D.4: Route Integration & HTTP Emulator Acceptance (Tests 19-25)
    // =========================================================================
    const aiOwner = await getEmulatorToken(
      apiKey,
      `ws2_p5d4_owner_${ts}@example.com`,
      'Pass1234!',
      'WS2 5D4 Owner',
      (u) => createdUids.push(u)
    );
    const aiOutsider = await getEmulatorToken(
      apiKey,
      `ws2_p5d4_outsider_${ts}@example.com`,
      'Pass1234!',
      'WS2 5D4 Outsider',
      (u) => createdUids.push(u)
    );

    await track(db.collection('users').doc(aiOwner.uid)).set({
      uid: aiOwner.uid,
      email: aiOwner.email,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });
    await track(db.collection('users').doc(aiOutsider.uid)).set({
      uid: aiOutsider.uid,
      email: aiOutsider.email,
      plan: 'free',
      monthlyThinkingUsed: 0,
      thinkingUsed: 0,
      thinkingTopupBalance: 0,
      aiRequestReservedCount: 0,
      aiTopupReservedCount: 0,
    });

    const aiProj1Id = `ws2_5d4_p1_${ts}`;
    const aiProj2Id = `ws2_5d4_p2_${ts}`;
    const aiOutsiderProjId = `ws2_5d4_outsider_p_${ts}`;
    await track(db.collection('projects').doc(aiProj1Id)).set({
      id: aiProj1Id,
      name: 'Alpha AI Synthesis Project',
      userId: aiOwner.uid,
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('projects').doc(aiProj2Id)).set({
      id: aiProj2Id,
      name: 'Beta AI Synthesis Project',
      userId: aiOwner.uid,
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('projects').doc(aiOutsiderProjId)).set({
      id: aiOutsiderProjId,
      name: 'Outsider Secret Project',
      userId: aiOutsider.uid,
      createdAt: new Date().toISOString(),
    });

    const pastDueIso = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await track(db.collection('tasks').doc(`ws2_5d4_t1_${ts}`)).set({
      id: `ws2_5d4_t1_${ts}`,
      projectId: aiProj1Id,
      userId: aiOwner.uid,
      title: 'Overdue Alpha Deliverable',
      status: 'pending',
      priority: 'high',
      dueDate: pastDueIso,
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('tasks').doc(`ws2_5d4_t2_${ts}`)).set({
      id: `ws2_5d4_t2_${ts}`,
      projectId: aiProj2Id,
      userId: aiOwner.uid,
      title: 'Overdue Beta Deliverable',
      status: 'pending',
      priority: 'urgent',
      dueDate: pastDueIso,
      createdAt: new Date().toISOString(),
    });
    await track(db.collection('tasks').doc(`ws2_5d4_t_out_${ts}`)).set({
      id: `ws2_5d4_t_out_${ts}`,
      projectId: aiOutsiderProjId,
      userId: aiOutsider.uid,
      title: 'Outsider Confidential Task',
      status: 'pending',
      priority: 'high',
      dueDate: pastDueIso,
      createdAt: new Date().toISOString(),
    });

    const readNewCaptures = (beforeSet: Set<string>) =>
      fs
        .readdirSync(captureDir)
        .filter((f) => !beforeSet.has(f))
        .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')));

    // 19. Opt-in & default behavior: omitted, false, true (project_status), individual mgmt, portfolio mgmt, meeting_summary
    {
      const before19 = new Set(fs.readdirSync(captureDir));

      // 19a. project_status without includeAiSynthesis -> deterministic only
      const noOptIn = await postReport(aiOwner.idToken, {
        reportType: 'project_status',
        format: 'xlsx',
        projectId: aiProj1Id,
      });
      assert.equal(noOptIn.status, 200);
      assert.equal(noOptIn.headers.get('x-report-ai-requested'), 'false');
      assert.equal(noOptIn.headers.get('x-report-ai-status'), 'not_requested');
      assert.equal(noOptIn.headers.get('x-report-ai-reason'), null);

      // 19b. project_status with includeAiSynthesis: false -> deterministic only
      const falseOptIn = await postReport(aiOwner.idToken, {
        reportType: 'project_status',
        format: 'pptx',
        projectId: aiProj1Id,
        includeAiSynthesis: false,
      });
      assert.equal(falseOptIn.status, 200);
      assert.equal(falseOptIn.headers.get('x-report-ai-requested'), 'false');
      assert.equal(falseOptIn.headers.get('x-report-ai-status'), 'not_requested');
      assert.equal(falseOptIn.headers.get('x-report-ai-reason'), null);

      const userAfterDisabled = (await db.collection('users').doc(aiOwner.uid).get()).data()!;
      assert.equal(userAfterDisabled.monthlyThinkingUsed, 0, 'Disabled/omitted AI must not consume quota');

      // 19c. project_status with includeAiSynthesis: true (xlsx) + client-supplied evidence injection ignored
      const projOptIn = await postReport(
        aiOwner.idToken,
        {
          reportType: 'project_status',
          format: 'xlsx',
          projectId: aiProj1Id,
          includeAiSynthesis: true,
          evidenceCatalog: [{ evidenceId: 'ev_client_forged', projectId: aiOutsiderProjId }],
          evidenceIds: ['ev_client_forged'],
          aiSynthesis: { status: 'complete', conclusions: [{ conclusionId: 'forged' }] },
        },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(projOptIn.status, 200);

      // 19d. Individual management_review with includeAiSynthesis: true
      const indivMgmtOptIn = await postReport(
        aiOwner.idToken,
        {
          reportType: 'management_review',
          format: 'xlsx',
          projectId: aiProj1Id,
          includeAiSynthesis: true,
        },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(indivMgmtOptIn.status, 200);

      // 19e. Portfolio management_review with includeAiSynthesis: true
      const portMgmtOptIn = await postReport(
        aiOwner.idToken,
        {
          reportType: 'management_review',
          format: 'pptx',
          projectId: 'portfolio',
          includeAiSynthesis: true,
        },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_portfolio' }
      );
      assert.equal(portMgmtOptIn.status, 200);

      // 19f. meeting_summary with includeAiSynthesis: true -> synthesis remains unattempted
      const userBeforeMeeting = (await db.collection('users').doc(aiOwner.uid).get()).data()!;
      const meetingOptIn = await postReport(
        owner.idToken,
        {
          reportType: 'meeting_summary',
          format: 'xlsx',
          meetingId: recChunkedId,
          includeAiSynthesis: true,
        },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(meetingOptIn.status, 200);
      assert.equal(meetingOptIn.headers.get('x-report-ai-requested'), 'true');
      assert.equal(meetingOptIn.headers.get('x-report-ai-status'), 'unsupported_report_type');
      assert.equal(meetingOptIn.headers.get('x-report-ai-reason'), 'unsupported_report_type');

      const captures19 = readNewCaptures(before19);
      const projDisabledCaps = captures19.filter((c) => c.reportType === 'project_status' && !c.aiSynthesis);
      assert.equal(projDisabledCaps.length, 2, 'Omitted and false opt-in must not attach aiSynthesis');

      const projEnabledCap = captures19.find((c) => c.reportType === 'project_status' && c.aiSynthesis);
      assert.ok(projEnabledCap, 'Opted-in project_status must attach aiSynthesis');
      assert.ok(['complete', 'partial'].includes(projEnabledCap.aiSynthesis.status), `Unexpected status: ${projEnabledCap.aiSynthesis.status}`);
      assert.equal(projEnabledCap.aiSynthesis.conclusions.length, 1);
      assert.equal(projEnabledCap.aiSynthesis.recommendations[0].requiresHumanApproval, true);
      assert.ok(!JSON.stringify(projEnabledCap.aiSynthesis).includes('ev_client_forged'));
      assert.equal(projEnabledCap.aiSynthesisMeta?.quotaOutcome, 'settled');
      assert.equal(projEnabledCap.aiSynthesisMeta?.geminiCallCount, 1);
      assert.equal(projEnabledCap.aiSynthesisMeta?.aiAdmissionActiveAfter, 0);

      const indivCap = captures19.find((c) => c.reportType === 'management_review' && c.projectId === aiProj1Id && c.aiSynthesis);
      assert.ok(indivCap);
      assert.ok(['complete', 'partial'].includes(indivCap.aiSynthesis.status), `Unexpected status: ${indivCap.aiSynthesis.status}`);
      assert.equal(indivCap.aiSynthesis.conclusions[0].projectId, aiProj1Id);

      const portCap = captures19.find((c) => c.reportType === 'management_review' && c.projectId === 'portfolio' && c.aiSynthesis);
      assert.ok(portCap);
      assert.ok(['complete', 'partial'].includes(portCap.aiSynthesis.status), `Unexpected status: ${portCap.aiSynthesis.status}`);
      assert.equal(portCap.aiSynthesis.conclusions[0].projectId, 'portfolio');
      assert.ok(portCap.aiSynthesis.conclusions[0].supportingEvidenceIds.length >= 2);
      assert.ok(!JSON.stringify(portCap.provenance).includes(aiOutsiderProjId));

      const meetingCap = captures19.find((c) => c.reportType === 'meeting_summary');
      assert.ok(meetingCap);
      assert.equal(meetingCap.aiSynthesis, undefined, 'meeting_summary must never invoke AI synthesis');

      const userAfter3Synth = (await db.collection('users').doc(aiOwner.uid).get()).data()!;
      assert.equal(userAfter3Synth.monthlyThinkingUsed, 3, 'Exactly 3 opted-in syntheses settled (no duplicates)');
      assert.equal(userAfter3Synth.aiRequestReservedCount, 0);
      assert.equal(userBeforeMeeting.monthlyThinkingUsed, 3);
      console.log('PASS 19: Phase 5D.4 opt-in, project/portfolio synthesis, client-injection guard, & meeting_summary exclusion verified');
    }

    // 20. Authorization & cross-tenant isolation
    {
      const unauthAi = await postReport(
        null,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(unauthAi.status, 401);
      assert.equal(unauthAi.headers.get('x-report-ai-requested'), null);
      assert.equal(unauthAi.headers.get('x-report-ai-status'), null);
      assert.equal(unauthAi.headers.get('x-report-ai-reason'), null);

      const crossTenantProj = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiOutsiderProjId, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(crossTenantProj.status, 403);
      assert.equal(crossTenantProj.headers.get('x-report-ai-requested'), null);
      assert.equal(crossTenantProj.headers.get('x-report-ai-status'), null);
      assert.equal(crossTenantProj.headers.get('x-report-ai-reason'), null);

      const userAfterDenied = (await db.collection('users').doc(aiOwner.uid).get()).data()!;
      assert.equal(userAfterDenied.monthlyThinkingUsed, 3, 'Unauthorized requests must not invoke synthesis or consume quota');
      console.log('PASS 20: Unauthenticated and cross-tenant requests blocked before AI synthesis');
    }

    // 21. Failure & fallback matrix: provider_error, timeout, invalid_json, confirmed_non_execution, truncation preservation
    {
      const before21 = new Set(fs.readdirSync(captureDir));

      // 21a. Provider error -> recovery_required, deterministic preserved, sanitized disclosure, admission slot released
      const errRes = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'provider_error' }
      );
      assert.equal(errRes.status, 200);
      assert.equal(errRes.headers.get('x-report-ai-requested'), 'true');
      assert.equal(errRes.headers.get('x-report-ai-status'), 'failed');
      assert.equal(errRes.headers.get('x-report-ai-reason'), 'provider_error');

      // 21b. Timeout -> recovery_required, deterministic preserved, admission slot released
      const timeoutRes = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'timeout' }
      );
      assert.equal(timeoutRes.status, 200);
      assert.equal(timeoutRes.headers.get('x-report-ai-requested'), 'true');
      assert.equal(timeoutRes.headers.get('x-report-ai-status'), 'failed');
      assert.equal(timeoutRes.headers.get('x-report-ai-reason'), 'provider_timeout');

      // 21c. Invalid JSON -> settled (no refund!), deterministic preserved, admission slot released
      const invalidJsonRes = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'invalid_json' }
      );
      assert.equal(invalidJsonRes.status, 200);
      assert.equal(invalidJsonRes.headers.get('x-report-ai-requested'), 'true');
      assert.equal(invalidJsonRes.headers.get('x-report-ai-status'), 'failed');
      assert.equal(invalidJsonRes.headers.get('x-report-ai-reason'), 'malformed_output');

      // 21d. Confirmed non-execution -> released, deterministic preserved, admission slot released
      const nonExecRes = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'confirmed_non_execution' }
      );
      assert.equal(nonExecRes.status, 200);
      assert.equal(nonExecRes.headers.get('x-report-ai-requested'), 'true');
      assert.equal(nonExecRes.headers.get('x-report-ai-status'), 'failed');
      assert.equal(nonExecRes.headers.get('x-report-ai-reason'), 'provider_non_execution');

      // 21e. Truncated continuity + AI synthesis preserves X-Report-Truncated & X-Report-Warnings
      const truncAiRes = await postReport(
        aiOwner.idToken,
        { reportType: 'management_review', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project', 'X-Test-Continuity-Truncate': 'true' }
      );
      assert.equal(truncAiRes.status, 200);
      assert.equal(truncAiRes.headers.get('x-report-truncated'), 'true');
      assert.ok(String(truncAiRes.headers.get('x-report-warnings') || '').includes('bounded limit'));
      assert.equal(truncAiRes.headers.get('x-report-ai-requested'), 'true');
      assert.equal(truncAiRes.headers.get('x-report-ai-status'), 'truncated');
      assert.equal(truncAiRes.headers.get('x-report-ai-reason'), 'truncated_data');

      const caps21 = readNewCaptures(before21);
      const errCap = caps21.find((c) => c.aiSynthesisMeta?.quotaOutcome === 'recovery_required' && c.aiSynthesis?.failureReason?.includes('temporary provider error'));
      assert.ok(errCap);
      assert.equal(errCap.aiSynthesis.status, 'failed');
      assert.ok(!errCap.aiSynthesis.failureReason.includes('ECONNRESET'));
      assert.ok(!errCap.aiSynthesis.failureReason.includes('internal-secret-key'));
      assert.ok(errCap.deterministicIntelligence?.executionSignals?.signals?.length >= 1, 'Deterministic intelligence preserved');
      assert.equal(errCap.aiSynthesisMeta.aiAdmissionActiveAfter, 0);

      const toCap = caps21.find((c) => c.aiSynthesis?.failureReason?.includes('timed out'));
      assert.ok(toCap);
      assert.equal(toCap.aiSynthesisMeta.quotaOutcome, 'recovery_required');
      assert.equal(toCap.aiSynthesisMeta.aiAdmissionActiveAfter, 0);

      const badJsonCap = caps21.find((c) => c.aiSynthesis?.failureReason?.includes('malformed output'));
      assert.ok(badJsonCap);
      assert.equal(badJsonCap.aiSynthesisMeta.quotaOutcome, 'settled', 'Invalid JSON after inference must not refund');
      assert.equal(badJsonCap.aiSynthesisMeta.aiAdmissionActiveAfter, 0);

      const relCap = caps21.find((c) => c.aiSynthesisMeta?.quotaOutcome === 'released');
      assert.ok(relCap);
      assert.equal(relCap.aiSynthesis.status, 'failed');
      assert.equal(relCap.aiSynthesisMeta.aiAdmissionActiveAfter, 0);

      const resSnap = await db.collection('ai_request_reservations').where('userId', '==', aiOwner.uid).get();
      for (const d of resSnap.docs) {
        createdRefs.push(d.ref);
      }
      const statuses = resSnap.docs.map((d) => d.data().status);
      assert.equal(statuses.filter((s) => s === 'recovery_required').length, 2, 'Provider error + timeout must persist as recovery_required');
      assert.equal(statuses.filter((s) => s === 'released').length, 1, 'Confirmed non-execution must persist as released');
      assert.equal(statuses.filter((s) => s === 'settled').length, 5, '3 valid + 1 invalid_json + 1 truncAiRes = 5 settled');
      console.log('PASS 21: Provider failure, timeout, invalid JSON no-refund, release, truncation, & admission release verified');
    }

    // 22. Quota exhaustion fallback & accounting-integrity strong failure
    {
      const before22 = new Set(fs.readdirSync(captureDir));
      // Set aiOwner monthlyThinkingUsed to free plan limit (15) with valid reservedCount (2 from recovery_required)
      await db.collection('users').doc(aiOwner.uid).update({
        monthlyThinkingUsed: 15,
        aiRequestReservedCount: 2,
      });

      const exhaustedRes = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(exhaustedRes.status, 200, 'Quota exhaustion must preserve deterministic report fallback');
      assert.equal(exhaustedRes.headers.get('x-report-ai-requested'), 'true');
      assert.equal(exhaustedRes.headers.get('x-report-ai-status'), 'failed');
      assert.equal(exhaustedRes.headers.get('x-report-ai-reason'), 'quota_exhausted');
      const caps22 = readNewCaptures(before22);
      const exCap = caps22[0];
      assert.equal(exCap.aiSynthesis?.status, 'failed');
      assert.equal(exCap.aiSynthesisMeta?.quotaOutcome, 'quota_exhausted');
      assert.equal(exCap.aiSynthesisMeta?.geminiCallCount, 0);
      assert.equal(exCap.aiSynthesisMeta?.aiAdmissionActiveAfter, 0);

      // Corrupt aiRequestReservedCount to -1 -> accounting-integrity error must NOT be swallowed
      await db.collection('users').doc(aiOwner.uid).update({
        aiRequestReservedCount: -1,
      });
      const integrityRes = await postReport(
        aiOwner.idToken,
        { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
        { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
      );
      assert.equal(integrityRes.status, 409);
      assert.equal(integrityRes.json?.code, 'AI_QUOTA_STATE_INCONSISTENT');
      assert.equal(integrityRes.headers.get('x-report-ai-requested'), null);
      assert.equal(integrityRes.headers.get('x-report-ai-status'), null);
      assert.equal(integrityRes.headers.get('x-report-ai-reason'), null);
      console.log('PASS 22: Quota exhaustion deterministic fallback & accounting-integrity 409 failure verified');
    }

    // 23. Phase 5E.3 — Automated OOXML & HTTP Emulator Acceptance (XLSX via ExcelJS & PPTX via JSZip)
    {
      const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

      const loadXlsx = async (buf: Buffer): Promise<ExcelJS.Workbook> => {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buf as any);
        return wb;
      };

      const getSheetText = (ws: ExcelJS.Worksheet): string => {
        const parts: string[] = [];
        ws.eachRow((row) => {
          row.eachCell((cell) => {
            if (cell.value !== null && cell.value !== undefined) {
              if (typeof cell.value === 'object' && 'formula' in cell.value) {
                parts.push(String((cell.value as any).result ?? ''));
              } else {
                parts.push(String(cell.value));
              }
            }
          });
        });
        return parts.join('\n');
      };

      const inspectPptx = async (buf: Buffer): Promise<{ slideCount: number; slideTexts: string[] }> => {
        const zip = await JSZip.loadAsync(buf);
        const slideFiles = Object.keys(zip.files)
          .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
          .sort((a, b) => Number(a.match(/slide(\d+)\.xml/)![1]) - Number(b.match(/slide(\d+)\.xml/)![1]));
        assert.ok(slideFiles.length > 0, 'PPTX must contain at least one slide XML');

        const slideTexts: string[] = [];
        for (let i = 0; i < slideFiles.length; i++) {
          const xml = await zip.file(slideFiles[i])!.async('string');
          assert.ok(
            xml.includes(`Slide ${i + 1} of ${slideFiles.length}`),
            `Slide ${i + 1} missing sequential footer "Slide ${i + 1} of ${slideFiles.length}"`
          );
          assert.ok(xml.includes('EchoNote Executive Reporting'), `Slide ${i + 1} missing brand footer`);
          const text = Array.from(xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
            .map((m) =>
              m[1]
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&apos;/g, "'")
            )
            .join(' ');
          slideTexts.push(text);
        }
        return { slideCount: slideFiles.length, slideTexts };
      };

      // Create fresh Phase 5E users so per-minute AI rate-limit buckets are isolated from Tests 19-22
      const phase5eUser1 = await getEmulatorToken(
        apiKey,
        `ws2_5e3_u1_${ts}@example.com`,
        'Pass1234!',
        'WS2 5E User 1',
        (u) => createdUids.push(u)
      );
      const phase5eUser2 = await getEmulatorToken(
        apiKey,
        `ws2_5e3_u2_${ts}@example.com`,
        'Pass1234!',
        'WS2 5E User 2',
        (u) => createdUids.push(u)
      );
      for (const u of [phase5eUser1, phase5eUser2]) {
        await track(db.collection('users').doc(u.uid)).set({
          uid: u.uid,
          email: u.email,
          plan: 'free',
          monthlyThinkingUsed: 0,
          aiRequestReservedCount: 0,
          createdAt: new Date().toISOString(),
        });
        for (const pid of [aiProj1Id, aiProj2Id]) {
          await track(db.collection('projectMembers').doc(`${pid}_${u.uid}`)).set({
            projectId: pid,
            userId: u.uid,
            email: u.email,
            role: 'admin',
            status: 'active',
            createdAt: new Date().toISOString(),
          });
        }
      }

      // Seed formula-injection tasks in aiProj1Id to verify HTTP->XLSX sanitization end-to-end
      const injPrefixes = ['=CMD("calc")', '+EVIL_PLUS', '-EVIL_MINUS', '@HYPERLINK("http://evil")', '\t=TAB_INJECT', '\r=CR_INJECT'];
      for (let i = 0; i < injPrefixes.length; i++) {
        const injId = `ws2_5e3_inj_${i}_${ts}`;
        await track(db.collection('tasks').doc(injId)).set({
          id: injId,
          projectId: aiProj1Id,
          userId: aiOwner.uid,
          title: injPrefixes[i],
          status: 'pending',
          priority: 'high',
          dueDate: pastDueIso,
          createdAt: new Date().toISOString(),
        });
      }

      // 23a. Project Status — AI-disabled (XLSX & PPTX)
      {
        const xlsxDisabled = await postReport(phase5eUser1.idToken, {
          reportType: 'project_status',
          format: 'xlsx',
          projectId: aiProj1Id,
          includeAiSynthesis: false,
        });
        assert.equal(xlsxDisabled.status, 200);
        assert.equal(xlsxDisabled.headers.get('content-type'), XLSX_MIME);
        assert.equal(xlsxDisabled.headers.get('x-report-ai-requested'), 'false');
        assert.equal(xlsxDisabled.headers.get('x-report-ai-status'), 'not_requested');
        assert.equal(xlsxDisabled.headers.get('x-report-ai-reason'), null);
        const wbDis = await loadXlsx(xlsxDisabled.buf);
        assert.deepEqual(
          wbDis.worksheets.map((s) => s.name),
          [
            'Status Summary',
            'Tasks Register',
            'Meetings & Decisions',
            'Deterministic Intelligence',
            'Evidence References',
            'Limitations & Disclosures',
          ]
        );
        assert.equal(wbDis.getWorksheet('AI Conclusions'), undefined);
        assert.equal(wbDis.getWorksheet('AI Recommendations'), undefined);
        const summarySheet = wbDis.getWorksheet('Status Summary')!;
        assert.ok(
          typeof (summarySheet.getRow(4).getCell(2).value as any)?.formula === 'string',
          'Status Summary must retain live Excel formulas'
        );
        assert.ok(getSheetText(wbDis.getWorksheet('Limitations & Disclosures')!).includes('not_attached'));

        // Verify formula-injection sanitization across all 6 dangerous prefixes in Tasks Register & Deterministic Intelligence
        // (Note: OOXML XML parsing normalizes '\r' to '\n', so verify each injected marker is neutralized with a leading apostrophe.)
        const injMarkers = ['CMD("calc")', 'EVIL_PLUS', 'EVIL_MINUS', 'HYPERLINK("http://evil")', 'TAB_INJECT', 'CR_INJECT'];
        const taskSheet = wbDis.getWorksheet('Tasks Register')!;
        const diSheet = wbDis.getWorksheet('Deterministic Intelligence')!;
        for (const marker of injMarkers) {
          let foundInTasks = false;
          taskSheet.eachRow((row, rowNum) => {
            if (rowNum === 1) return;
            const val = String(row.getCell(2).value ?? '');
            if (val.includes(marker)) {
              assert.ok(val.startsWith("'"), `Tasks Register cell containing ${marker} must start with apostrophe, got ${JSON.stringify(val)}`);
              foundInTasks = true;
            }
          });
          assert.ok(foundInTasks, `Tasks Register must contain sanitized row for ${marker}`);

          let foundInDi = false;
          diSheet.eachRow((row, rowNum) => {
            if (rowNum === 1) return;
            const val = String(row.getCell(7).value ?? '');
            if (val.includes(marker)) {
              assert.ok(val.startsWith("'"), `Deterministic Intelligence cell containing ${marker} must start with apostrophe, got ${JSON.stringify(val)}`);
              foundInDi = true;
            }
          });
          assert.ok(foundInDi, `Deterministic Intelligence must contain sanitized row for ${marker}`);
        }

        const pptxDisabled = await postReport(phase5eUser1.idToken, {
          reportType: 'project_status',
          format: 'pptx',
          projectId: aiProj1Id,
          includeAiSynthesis: false,
        });
        assert.equal(pptxDisabled.status, 200);
        assert.equal(pptxDisabled.headers.get('content-type'), PPTX_MIME);
        assert.equal(pptxDisabled.headers.get('x-report-ai-requested'), 'false');
        assert.equal(pptxDisabled.headers.get('x-report-ai-status'), 'not_requested');
        assert.equal(pptxDisabled.headers.get('x-report-ai-reason'), null);
        const pptDis = await inspectPptx(pptxDisabled.buf);
        const pptDisText = pptDis.slideTexts.join('\n');
        assert.ok(pptDisText.includes('Intelligence & Evidence Overview'));
        assert.ok(pptDisText.includes('Deterministic Intelligence Findings'));
        assert.ok(pptDisText.includes('Evidence References'));
        assert.ok(pptDisText.includes('Limitations & Disclosures'));
        assert.ok(pptDisText.includes('Not attached'));
        assert.ok(!pptDisText.includes('AI Conclusions'));
        assert.ok(!pptDisText.includes('Proposed AI Recommendations'));
      }

      // 23b. Project Status — AI-enabled (XLSX & PPTX)
      {
        const xlsxEnabled = await postReport(
          phase5eUser1.idToken,
          { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
        );
        assert.equal(xlsxEnabled.status, 200);
        assert.equal(xlsxEnabled.headers.get('content-type'), XLSX_MIME);
        assert.equal(xlsxEnabled.headers.get('x-report-ai-requested'), 'true');
        const xlsxEnabledAiStatus = xlsxEnabled.headers.get('x-report-ai-status');
        assert.ok(xlsxEnabledAiStatus === 'complete' || xlsxEnabledAiStatus === 'partial', `Unexpected AI status: ${xlsxEnabledAiStatus}`);
        assert.equal(
          xlsxEnabled.headers.get('x-report-ai-reason'),
          xlsxEnabledAiStatus === 'complete' ? null : 'insufficient_evidence'
        );
        const wbEn = await loadXlsx(xlsxEnabled.buf);
        assert.deepEqual(
          wbEn.worksheets.map((s) => s.name),
          [
            'Status Summary',
            'Tasks Register',
            'Meetings & Decisions',
            'Deterministic Intelligence',
            'AI Conclusions',
            'AI Recommendations',
            'Evidence References',
            'Limitations & Disclosures',
          ]
        );
        const concText = getSheetText(wbEn.getWorksheet('AI Conclusions')!);
        assert.ok(concText.includes('http-proj-conc-1'));
        assert.ok(concText.includes('AI Interpretation (ai_interpretation)'));
        assert.ok(concText.includes('Not a recorded fact or deterministic finding'));
        const recText = getSheetText(wbEn.getWorksheet('AI Recommendations')!);
        assert.ok(recText.includes('http-proj-rec-1'));
        assert.ok(recText.includes('REQUIRES HUMAN APPROVAL'));
        assert.ok(!getSheetText(wbEn.getWorksheet('Evidence References')!).includes('UNRESOLVED REFERENCE'));

        const pptxEnabled = await postReport(
          phase5eUser1.idToken,
          { reportType: 'project_status', format: 'pptx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
        );
        assert.equal(pptxEnabled.status, 200);
        assert.equal(pptxEnabled.headers.get('content-type'), PPTX_MIME);
        assert.equal(pptxEnabled.headers.get('x-report-ai-requested'), 'true');
        const pptxEnabledAiStatus = pptxEnabled.headers.get('x-report-ai-status');
        assert.ok(pptxEnabledAiStatus === 'complete' || pptxEnabledAiStatus === 'partial', `Unexpected AI status: ${pptxEnabledAiStatus}`);
        assert.equal(
          pptxEnabled.headers.get('x-report-ai-reason'),
          pptxEnabledAiStatus === 'complete' ? null : 'insufficient_evidence'
        );
        const pptEn = await inspectPptx(pptxEnabled.buf);
        const pptEnText = pptEn.slideTexts.join('\n');
        assert.ok(pptEnText.includes('Intelligence & Evidence Overview'));
        assert.ok(pptEnText.includes('AI INTERPRETATION'));
        assert.ok(pptEnText.includes('REQUIRES HUMAN APPROVAL'));
        assert.ok(pptEnText.includes('Hypothesis:'));
        assert.ok(pptEnText.includes('Overdue Alpha Deliverable'));
        assert.ok(pptEnText.includes('Limitations & Disclosures'));
      }

      // 23c. Individual Management Review — AI-enabled (XLSX & PPTX)
      {
        const indivXlsx = await postReport(
          phase5eUser1.idToken,
          { reportType: 'management_review', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
        );
        assert.equal(indivXlsx.status, 200);
        assert.equal(indivXlsx.headers.get('content-type'), XLSX_MIME);
        assert.equal(indivXlsx.headers.get('x-report-ai-requested'), 'true');
        const indivXlsxAiStatus = indivXlsx.headers.get('x-report-ai-status');
        assert.ok(indivXlsxAiStatus === 'complete' || indivXlsxAiStatus === 'partial', `Unexpected AI status: ${indivXlsxAiStatus}`);
        assert.equal(
          indivXlsx.headers.get('x-report-ai-reason'),
          indivXlsxAiStatus === 'complete' ? null : 'insufficient_evidence'
        );
        const wbIndiv = await loadXlsx(indivXlsx.buf);
        const indivNames = wbIndiv.worksheets.map((s) => s.name);
        for (const reqSheet of [
          'Executive Dashboard',
          'Risks & Overdue Work',
          'Decisions for Management',
          'Deterministic Intelligence',
          'AI Conclusions',
          'AI Recommendations',
          'Evidence References',
          'Limitations & Disclosures',
        ]) {
          assert.ok(indivNames.includes(reqSheet), `Individual Management Review XLSX missing sheet: ${reqSheet}`);
        }
        assert.ok(getSheetText(wbIndiv.getWorksheet('AI Conclusions')!).includes(aiProj1Id));
        assert.ok(getSheetText(wbIndiv.getWorksheet('AI Recommendations')!).includes('REQUIRES HUMAN APPROVAL'));

        const indivPptx = await postReport(
          phase5eUser1.idToken,
          { reportType: 'management_review', format: 'pptx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
        );
        assert.equal(indivPptx.status, 200);
        assert.equal(indivPptx.headers.get('content-type'), PPTX_MIME);
        assert.equal(indivPptx.headers.get('x-report-ai-requested'), 'true');
        const indivPptxAiStatus = indivPptx.headers.get('x-report-ai-status');
        assert.ok(indivPptxAiStatus === 'complete' || indivPptxAiStatus === 'partial', `Unexpected AI status: ${indivPptxAiStatus}`);
        assert.equal(
          indivPptx.headers.get('x-report-ai-reason'),
          indivPptxAiStatus === 'complete' ? null : 'insufficient_evidence'
        );
        const pptIndiv = await inspectPptx(indivPptx.buf);
        const pptIndivText = pptIndiv.slideTexts.join('\n');
        assert.ok(pptIndivText.includes('Intelligence & Evidence Overview'));
        assert.ok(pptIndivText.includes('AI INTERPRETATION'));
        assert.ok(pptIndivText.includes('REQUIRES HUMAN APPROVAL'));
        assert.ok(pptIndivText.includes('Hypothesis:'));
        assert.ok(pptIndivText.includes(aiProj1Id));
      }

      // 23d. Portfolio Management Review — AI-enabled (XLSX & PPTX)
      {
        const portXlsx = await postReport(
          phase5eUser1.idToken,
          { reportType: 'management_review', format: 'xlsx', projectId: 'portfolio', includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_portfolio' }
        );
        assert.equal(portXlsx.status, 200);
        assert.equal(portXlsx.headers.get('content-type'), XLSX_MIME);
        assert.equal(portXlsx.headers.get('x-report-ai-requested'), 'true');
        const portXlsxAiStatus = portXlsx.headers.get('x-report-ai-status');
        assert.ok(portXlsxAiStatus === 'complete' || portXlsxAiStatus === 'partial', `Unexpected AI status: ${portXlsxAiStatus}`);
        assert.equal(
          portXlsx.headers.get('x-report-ai-reason'),
          portXlsxAiStatus === 'complete' ? null : 'insufficient_evidence'
        );
        const wbPort = await loadXlsx(portXlsx.buf);
        const portDiText = getSheetText(wbPort.getWorksheet('Deterministic Intelligence')!);
        assert.ok(portDiText.includes(aiProj1Id) && portDiText.includes(aiProj2Id), 'Portfolio XLSX must attribute both authorized projects');
        assert.ok(getSheetText(wbPort.getWorksheet('AI Conclusions')!).includes('http-port-conc-1'));
        assert.ok(getSheetText(wbPort.getWorksheet('AI Recommendations')!).includes('REQUIRES HUMAN APPROVAL'));
        for (const ws of wbPort.worksheets) {
          const t = getSheetText(ws);
          assert.ok(!t.includes(aiOutsiderProjId) && !t.includes('Outsider Confidential Task'), 'Cross-project leakage detected in portfolio XLSX');
        }

        const portPptx = await postReport(
          phase5eUser1.idToken,
          { reportType: 'management_review', format: 'pptx', projectId: 'portfolio', includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_portfolio' }
        );
        assert.equal(portPptx.status, 200);
        assert.equal(portPptx.headers.get('content-type'), PPTX_MIME);
        assert.equal(portPptx.headers.get('x-report-ai-requested'), 'true');
        const portPptxAiStatus = portPptx.headers.get('x-report-ai-status');
        assert.ok(portPptxAiStatus === 'complete' || portPptxAiStatus === 'partial', `Unexpected AI status: ${portPptxAiStatus}`);
        assert.equal(
          portPptx.headers.get('x-report-ai-reason'),
          portPptxAiStatus === 'complete' ? null : 'insufficient_evidence'
        );
        const pptPort = await inspectPptx(portPptx.buf);
        const pptPortText = pptPort.slideTexts.join('\n');
        assert.ok(pptPortText.includes(aiProj1Id) && pptPortText.includes(aiProj2Id), 'Portfolio PPTX must attribute both authorized projects');
        assert.ok(pptPortText.includes('AI INTERPRETATION'));
        assert.ok(pptPortText.includes('REQUIRES HUMAN APPROVAL'));
        assert.ok(pptPortText.includes('Hypothesis:'));
        assert.ok(!pptPortText.includes(aiOutsiderProjId) && !pptPortText.includes('Outsider Confidential Task'));
      }

      // 23e. Failed AI State (XLSX & PPTX) — sanitized failure disclosure, deterministic preserved
      {
        const failXlsx = await postReport(
          phase5eUser2.idToken,
          { reportType: 'project_status', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'provider_error' }
        );
        assert.equal(failXlsx.status, 200);
        assert.equal(failXlsx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(failXlsx.headers.get('x-report-ai-status'), 'failed');
        assert.equal(failXlsx.headers.get('x-report-ai-reason'), 'provider_error');
        const wbFail = await loadXlsx(failXlsx.buf);
        assert.equal(wbFail.getWorksheet('AI Conclusions'), undefined);
        assert.equal(wbFail.getWorksheet('AI Recommendations'), undefined);
        assert.ok(getSheetText(wbFail.getWorksheet('Deterministic Intelligence')!).includes('Overdue Alpha Deliverable'));
        const failDiscText = getSheetText(wbFail.getWorksheet('Limitations & Disclosures')!);
        assert.ok(failDiscText.includes('failed'));
        assert.ok(failDiscText.includes('AI synthesis encountered a temporary provider error; deterministic report intelligence remains intact.'));
        assert.ok(!failDiscText.includes('ECONNRESET') && !failDiscText.includes('internal-secret-key'));

        const failPptx = await postReport(
          phase5eUser2.idToken,
          { reportType: 'project_status', format: 'pptx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'provider_error' }
        );
        assert.equal(failPptx.status, 200);
        assert.equal(failPptx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(failPptx.headers.get('x-report-ai-status'), 'failed');
        assert.equal(failPptx.headers.get('x-report-ai-reason'), 'provider_error');
        const pptFail = await inspectPptx(failPptx.buf);
        const pptFailText = pptFail.slideTexts.join('\n');
        assert.ok(pptFailText.includes('Overdue Alpha Deliverable'));
        assert.ok(pptFailText.includes('AI Synthesis (failed): AI synthesis encountered a temporary provider error'));
        assert.ok(!pptFailText.includes('ECONNRESET') && !pptFailText.includes('internal-secret-key'));
        assert.ok(!pptFailText.includes('AI Conclusions') && !pptFailText.includes('Proposed AI Recommendations'));
      }

      // 23f. Truncated & Partial AI States (XLSX & PPTX)
      {
        // Truncated state (X-Test-Continuity-Truncate: true -> aiSynthesis.status === 'truncated')
        const truncXlsx = await postReport(
          phase5eUser2.idToken,
          { reportType: 'management_review', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project', 'X-Test-Continuity-Truncate': 'true' }
        );
        assert.equal(truncXlsx.status, 200);
        assert.equal(truncXlsx.headers.get('x-report-truncated'), 'true');
        assert.equal(truncXlsx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(truncXlsx.headers.get('x-report-ai-status'), 'truncated');
        assert.equal(truncXlsx.headers.get('x-report-ai-reason'), 'truncated_data');
        const wbTrunc = await loadXlsx(truncXlsx.buf);
        const truncDiscText = getSheetText(wbTrunc.getWorksheet('Limitations & Disclosures')!);
        assert.ok(truncDiscText.includes('truncated'), 'Truncated AI status must be disclosed in XLSX');
        assert.ok(truncDiscText.includes('bounded limit'), 'Truncation warning must be disclosed in XLSX');

        const truncPptx = await postReport(
          phase5eUser2.idToken,
          { reportType: 'management_review', format: 'pptx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project', 'X-Test-Continuity-Truncate': 'true' }
        );
        assert.equal(truncPptx.status, 200);
        assert.equal(truncPptx.headers.get('x-report-truncated'), 'true');
        assert.equal(truncPptx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(truncPptx.headers.get('x-report-ai-status'), 'truncated');
        assert.equal(truncPptx.headers.get('x-report-ai-reason'), 'truncated_data');
        const pptTrunc = await inspectPptx(truncPptx.buf);
        const pptTruncText = pptTrunc.slideTexts.join('\n');
        assert.ok(pptTruncText.includes('truncated'), 'Truncated AI status must be disclosed in PPTX');
        assert.ok(pptTruncText.includes('bounded limit'), 'Truncation warning must be disclosed in PPTX');
        assert.ok(pptTruncText.includes('AI INTERPRETATION') && pptTruncText.includes('REQUIRES HUMAN APPROVAL'));

        // Partial state (X-Test-Continuity-Fail-Source: recommendations -> continuity & aiSynthesis status === 'partial')
        const partXlsx = await postReport(
          phase5eUser2.idToken,
          { reportType: 'management_review', format: 'xlsx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project', 'X-Test-Continuity-Fail-Source': 'recommendations' }
        );
        assert.equal(partXlsx.status, 200);
        assert.equal(partXlsx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(partXlsx.headers.get('x-report-ai-status'), 'partial');
        assert.equal(partXlsx.headers.get('x-report-ai-reason'), 'insufficient_evidence');
        const wbPart = await loadXlsx(partXlsx.buf);
        const partDiscText = getSheetText(wbPart.getWorksheet('Limitations & Disclosures')!);
        assert.ok(partDiscText.includes('partial'), 'Partial AI/continuity status must be disclosed in XLSX');

        const partPptx = await postReport(
          phase5eUser2.idToken,
          { reportType: 'management_review', format: 'pptx', projectId: aiProj1Id, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project', 'X-Test-Continuity-Fail-Source': 'recommendations' }
        );
        assert.equal(partPptx.status, 200);
        assert.equal(partPptx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(partPptx.headers.get('x-report-ai-status'), 'partial');
        assert.equal(partPptx.headers.get('x-report-ai-reason'), 'insufficient_evidence');
        const pptPart = await inspectPptx(partPptx.buf);
        const pptPartText = pptPart.slideTexts.join('\n');
        assert.ok(pptPartText.includes('partial'), 'Partial AI/continuity status must be disclosed in PPTX');
        assert.ok(pptPartText.includes('AI INTERPRETATION') && pptPartText.includes('REQUIRES HUMAN APPROVAL'));
      }

      // 23g. Meeting Summary Backward Compatibility (XLSX & PPTX)
      {
        const mtgXlsx = await postReport(
          owner.idToken,
          { reportType: 'meeting_summary', format: 'xlsx', meetingId: recChunkedId, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
        );
        assert.equal(mtgXlsx.status, 200);
        assert.equal(mtgXlsx.headers.get('content-type'), XLSX_MIME);
        assert.equal(mtgXlsx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(mtgXlsx.headers.get('x-report-ai-status'), 'unsupported_report_type');
        assert.equal(mtgXlsx.headers.get('x-report-ai-reason'), 'unsupported_report_type');
        const wbMtg = await loadXlsx(mtgXlsx.buf);
        assert.deepEqual(
          wbMtg.worksheets.map((s) => s.name),
          ['Meeting Overview', 'Decisions & Action Items', 'Transcript Excerpts']
        );

        const mtgPptx = await postReport(
          owner.idToken,
          { reportType: 'meeting_summary', format: 'pptx', meetingId: recChunkedId, includeAiSynthesis: true },
          { 'X-Test-Ai-Synthesis-Scenario': 'valid_project' }
        );
        assert.equal(mtgPptx.status, 200);
        assert.equal(mtgPptx.headers.get('content-type'), PPTX_MIME);
        assert.equal(mtgPptx.headers.get('x-report-ai-requested'), 'true');
        assert.equal(mtgPptx.headers.get('x-report-ai-status'), 'unsupported_report_type');
        assert.equal(mtgPptx.headers.get('x-report-ai-reason'), 'unsupported_report_type');
        const pptMtg = await inspectPptx(mtgPptx.buf);
        const pptMtgText = pptMtg.slideTexts.join('\n');
        assert.ok(pptMtgText.includes('Chunked Sync'));
        assert.ok(!pptMtgText.includes('Intelligence & Evidence Overview'));
        assert.ok(!pptMtgText.includes('AI Conclusions'));
        assert.ok(!pptMtgText.includes('Proposed AI Recommendations'));

        const mtgOmitted = await postReport(
          owner.idToken,
          { reportType: 'meeting_summary', format: 'xlsx', meetingId: recChunkedId }
        );
        assert.equal(mtgOmitted.status, 200);
        assert.equal(mtgOmitted.headers.get('x-report-ai-requested'), 'false');
        assert.equal(mtgOmitted.headers.get('x-report-ai-status'), 'not_requested');
        assert.equal(mtgOmitted.headers.get('x-report-ai-reason'), null);

        const mtgFalse = await postReport(
          owner.idToken,
          { reportType: 'meeting_summary', format: 'pptx', meetingId: recChunkedId, includeAiSynthesis: false }
        );
        assert.equal(mtgFalse.status, 200);
        assert.equal(mtgFalse.headers.get('x-report-ai-requested'), 'false');
        assert.equal(mtgFalse.headers.get('x-report-ai-status'), 'not_requested');
        assert.equal(mtgFalse.headers.get('x-report-ai-reason'), null);
      }

      console.log('PASS 23: Phase 5E.3 HTTP-to-OOXML acceptance (XLSX/PPTX across Project Status, Individual/Portfolio Management Review, AI states, sanitization, & Meeting Summary compatibility) verified');
    }

    // 24. Phase 5F.2 Batch 2 — CORS exposedHeaders verification
    {
      const corsRes = await fetch(`${BASE_URL}/api/reports/generate`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5173',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, Authorization',
        },
      });
      assert.ok(corsRes.status === 204 || corsRes.status === 200, `Expected 204/200 for CORS preflight, got ${corsRes.status}`);
      const exposedRaw = corsRes.headers.get('access-control-expose-headers') || '';
      const exposedSet = new Set(
        exposedRaw
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      );
      for (const expectedHeader of [
        'content-disposition',
        'content-type',
        'x-report-truncated',
        'x-report-warnings',
        'x-report-ai-requested',
        'x-report-ai-status',
        'x-report-ai-reason',
      ]) {
        assert.ok(
          exposedSet.has(expectedHeader),
          `CORS Access-Control-Expose-Headers missing "${expectedHeader}". Got: "${exposedRaw}"`
        );
      }
      console.log('PASS 24: CORS Access-Control-Expose-Headers verified for all report & AI outcome headers');
    }

    console.log('=== ALL WS2 PHASE 2 REAL SERVER.TS + EMULATOR HTTP TESTS PASSED ===');
  } finally {
    await stopProcess(serverProc);
    for (const ref of createdRefs.reverse()) {
      await ref.delete().catch(() => {});
    }
    if (createdUids.length > 0) {
      await getAuth().deleteUsers(createdUids).catch(() => {});
    }
    fs.rmSync(captureDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
