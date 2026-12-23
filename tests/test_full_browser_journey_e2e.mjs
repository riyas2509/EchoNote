import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const admin = require('firebase-admin');
const JSZip = require('jszip');
const { XMLParser, XMLValidator } = require('fast-xml-parser');

process.env.GOOGLE_CLOUD_PROJECT = 'echonote-2509';
process.env.GCLOUD_PROJECT = 'echonote-2509';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: 'echonote-2509',
    storageBucket: 'echonote-2509.firebasestorage.app',
  });
}
const db = admin.firestore();

function resolveBrowserExecutablePath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Chrome/Chromium executable not found. Set PUPPETEER_EXECUTABLE_PATH or CHROME_PATH.');
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const OOXML_ARRAY_TAGS = new Set([
  'Override',
  'Default',
  'Relationship',
  'sheet',
  'si',
  'r',
  'row',
  'c',
]);

function parseAndValidateXml(entryName, xmlText) {
  const validation = XMLValidator.validate(xmlText);
  if (validation !== true) {
    const detail = validation?.err
      ? `${validation.err.msg} (line ${validation.err.line}, col ${validation.err.col})`
      : JSON.stringify(validation);
    throw new Error(`Invalid XML in XLSX entry "${entryName}": ${detail}`);
  }
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    textNodeName: '#text',
    trimValues: false,
    isArray: (tagName) => OOXML_ARRAY_TAGS.has(tagName),
  });
  return parser.parse(xmlText);
}

function normalizeTextNode(node) {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return String(node);
  }
  if (typeof node === 'object' && '#text' in node) {
    return String(node['#text'] ?? '');
  }
  return '';
}

function extractSharedStrings(sstXmlObj) {
  const siList = sstXmlObj?.sst?.si;
  if (!Array.isArray(siList)) return [];
  return siList.map((si) => {
    if (si.t !== undefined) {
      return normalizeTextNode(si.t);
    }
    if (Array.isArray(si.r)) {
      return si.r.map((run) => normalizeTextNode(run.t)).join('');
    }
    return '';
  });
}

function colRefToIndex(cellRef) {
  const match = /^([A-Z]+)\d+$/i.exec(String(cellRef || ''));
  if (!match) return -1;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function extractCellValue(cell, sharedStrings) {
  const cellType = cell?.['@_t'];
  if (cellType === 's') {
    const idx = Number(normalizeTextNode(cell.v));
    assert(
      Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length,
      `Shared string index out of bounds at cell ${cell?.['@_r']}: ${idx} (sharedStrings.length=${sharedStrings.length})`
    );
    return sharedStrings[idx];
  }
  if (cellType === 'inlineStr') {
    const isNode = cell.is;
    if (!isNode) return '';
    if (isNode.t !== undefined) return normalizeTextNode(isNode.t);
    if (Array.isArray(isNode.r)) return isNode.r.map((run) => normalizeTextNode(run.t)).join('');
    return '';
  }
  if (cellType === 'str' || cellType === 'e') {
    return normalizeTextNode(cell.v);
  }
  if (cellType === 'b') {
    return normalizeTextNode(cell.v) === '1';
  }
  if (cell.v !== undefined) {
    const raw = normalizeTextNode(cell.v);
    const num = Number(raw);
    return raw !== '' && Number.isFinite(num) ? num : raw;
  }
  return '';
}

function extractSheetRows(sheetXmlObj, sharedStrings) {
  const worksheet = sheetXmlObj?.worksheet;
  assert(worksheet && typeof worksheet === 'object', 'Worksheet XML missing root <worksheet> element');
  const rows = worksheet?.sheetData?.row;
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const cells = Array.isArray(row.c) ? row.c : [];
    const values = [];
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const colIdx = colRefToIndex(cell['@_r']);
      const targetIdx = colIdx >= 0 ? colIdx : i;
      values[targetIdx] = extractCellValue(cell, sharedStrings);
    }
    return values.map((v) => (v === undefined ? '' : v));
  });
}

function normalizeOoxmlTarget(baseDir, target) {
  const cleanTarget = String(target || '').replace(/\\/g, '/');
  if (!cleanTarget) return '';
  if (cleanTarget.startsWith('/')) {
    return cleanTarget.replace(/^\/+/, '');
  }
  return path.posix.normalize(path.posix.join(baseDir, cleanTarget));
}

async function verifyXlsxWorkbook(fileBuf, expected) {
  const zip = await JSZip.loadAsync(fileBuf);
  const archiveEntries = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
  assert(archiveEntries.length > 0, 'XLSX ZIP archive contains no file entries');

  const requiredEntries = [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
  ];
  for (const entry of requiredEntries) {
    assert(zip.files[entry] && !zip.files[entry].dir, `Missing required OOXML archive entry: ${entry}`);
  }

  const contentTypesXml = await zip.files['[Content_Types].xml'].async('string');
  const contentTypesDoc = parseAndValidateXml('[Content_Types].xml', contentTypesXml);
  assert(contentTypesDoc?.Types, 'Parsed [Content_Types].xml missing <Types> root element');

  const rootRelsXml = await zip.files['_rels/.rels'].async('string');
  const rootRelsDoc = parseAndValidateXml('_rels/.rels', rootRelsXml);
  const rootRels = rootRelsDoc?.Relationships?.Relationship;
  assert(Array.isArray(rootRels) && rootRels.length > 0, '_rels/.rels contains no relationships');
  const officeDocRel = rootRels.find((rel) =>
    String(rel['@_Type'] || '').endsWith('/officeDocument')
  );
  assert(officeDocRel, '_rels/.rels missing officeDocument relationship');
  const workbookTarget = normalizeOoxmlTarget('', officeDocRel['@_Target']);
  assert(
    workbookTarget === 'xl/workbook.xml' && zip.files[workbookTarget],
    `_rels/.rels officeDocument target "${officeDocRel['@_Target']}" did not resolve to xl/workbook.xml`
  );

  const workbookXml = await zip.files['xl/workbook.xml'].async('string');
  const workbookDoc = parseAndValidateXml('xl/workbook.xml', workbookXml);
  const sheets = workbookDoc?.workbook?.sheets?.sheet;
  assert(Array.isArray(sheets) && sheets.length > 0, 'xl/workbook.xml contains no <sheet> entries');

  const wbRelsXml = await zip.files['xl/_rels/workbook.xml.rels'].async('string');
  const wbRelsDoc = parseAndValidateXml('xl/_rels/workbook.xml.rels', wbRelsXml);
  const wbRels = wbRelsDoc?.Relationships?.Relationship;
  assert(Array.isArray(wbRels) && wbRels.length > 0, 'xl/_rels/workbook.xml.rels contains no relationships');

  const relById = new Map();
  for (const rel of wbRels) {
    const id = rel['@_Id'];
    assert(id, 'Relationship in xl/_rels/workbook.xml.rels missing Id attribute');
    assert(!relById.has(id), `Duplicate relationship Id "${id}" in xl/_rels/workbook.xml.rels`);
    relById.set(id, rel);
  }

  let sharedStrings = [];
  if (zip.files['xl/sharedStrings.xml'] && !zip.files['xl/sharedStrings.xml'].dir) {
    const sstXml = await zip.files['xl/sharedStrings.xml'].async('string');
    const sstDoc = parseAndValidateXml('xl/sharedStrings.xml', sstXml);
    sharedStrings = extractSharedStrings(sstDoc);
  }

  const seenTargets = new Set();
  const sheetsByName = new Map();
  const worksheetDetails = [];

  for (const sheet of sheets) {
    const sheetName = String(sheet['@_name'] || '');
    const rId = String(sheet['@_r:id'] || '');
    assert(sheetName.length > 0, 'Worksheet entry in xl/workbook.xml missing name attribute');
    assert(rId.length > 0, `Worksheet "${sheetName}" in xl/workbook.xml missing r:id attribute`);

    const rel = relById.get(rId);
    assert(rel, `Worksheet "${sheetName}" relationship "${rId}" not found in xl/_rels/workbook.xml.rels`);
    const targetPath = normalizeOoxmlTarget('xl', rel['@_Target']);
    assert(
      targetPath && !targetPath.startsWith('..') && zip.files[targetPath] && !zip.files[targetPath].dir,
      `Worksheet "${sheetName}" relationship "${rId}" target "${rel['@_Target']}" resolved to invalid/missing entry "${targetPath}"`
    );
    assert(
      !seenTargets.has(targetPath),
      `Duplicate worksheet relationship target "${targetPath}" for worksheet "${sheetName}"`
    );
    seenTargets.add(targetPath);

    const sheetXml = await zip.files[targetPath].async('string');
    const sheetDoc = parseAndValidateXml(targetPath, sheetXml);
    const rows = extractSheetRows(sheetDoc, sharedStrings);
    sheetsByName.set(sheetName, rows);
    worksheetDetails.push({ name: sheetName, target: targetPath, rowCount: rows.length });
  }

  // Validate report contract for project_status XLSX
  const summaryRows = sheetsByName.get('Status Summary');
  assert(
    summaryRows && summaryRows.length >= 2,
    `Expected "Status Summary" worksheet with data rows; found sheets: ${Array.from(sheetsByName.keys()).join(', ')}`
  );
  assert(
    summaryRows[0][0] === 'Metric' && summaryRows[0][1] === 'Value' && summaryRows[0][2] === 'Description',
    `Unexpected "Status Summary" headers: expected ["Metric","Value","Description"], observed ${JSON.stringify(summaryRows[0])}`
  );
  const projectNameRow = summaryRows.find((r) => r[0] === 'Project Name');
  assert(
    projectNameRow && projectNameRow[1] === expected.projectName,
    `Expected "Status Summary" Project Name="${expected.projectName}", observed ${JSON.stringify(projectNameRow)}`
  );
  const assocMeetingsRow = summaryRows.find((r) => r[0] === 'Associated Meetings');
  assert(
    assocMeetingsRow && Number(assocMeetingsRow[1]) >= 1,
    `Expected "Status Summary" Associated Meetings >= 1, observed ${JSON.stringify(assocMeetingsRow)}`
  );

  const tasksRows = sheetsByName.get('Tasks Register');
  assert(tasksRows && tasksRows.length >= 1, 'Expected "Tasks Register" worksheet');
  assert(
    tasksRows[0][0] === 'Task ID' && tasksRows[0][1] === 'Title' && tasksRows[0][8] === 'Dependency Status',
    `Unexpected "Tasks Register" headers: ${JSON.stringify(tasksRows[0])}`
  );

  const meetingsRows = sheetsByName.get('Meetings & Decisions');
  assert(
    meetingsRows && meetingsRows.length >= 2,
    `Expected "Meetings & Decisions" worksheet with at least 1 data row; observed rowCount=${meetingsRows?.length ?? 0}`
  );
  assert(
    meetingsRows[0][0] === 'Category' && meetingsRows[0][1] === 'Title / Subject' && meetingsRows[0][2] === 'Date',
    `Unexpected "Meetings & Decisions" headers: ${JSON.stringify(meetingsRows[0])}`
  );
  const meetingDataRow = meetingsRows.find(
    (r, idx) => idx > 0 && r[0] === 'Meeting' && r[1] === expected.recordingFileName
  );
  assert(
    meetingDataRow,
    `Expected "Meetings & Decisions" row for Meeting "${expected.recordingFileName}", observed rows: ${JSON.stringify(meetingsRows.slice(1, 5))}`
  );

  return {
    archiveEntryCount: archiveEntries.length,
    archiveEntries,
    sharedStringCount: sharedStrings.length,
    worksheetDetails,
    projectNameObserved: projectNameRow[1],
    associatedMeetingsObserved: Number(assocMeetingsRow[1]),
    matchedMeetingRow: meetingDataRow,
  };
}

async function waitForText(page, pattern, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const text = await page.evaluate(() => document.body.innerText || '');
    if (pattern.test(text)) return text;
    await new Promise((r) => setTimeout(r, 200));
  }
  const finalText = await page.evaluate(() => document.body.innerText || '');
  throw new Error(`Timed out waiting for ${pattern}. Body tail: ${finalText.slice(-800)}`);
}

async function clickElementByText(page, selector, pattern, description, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const clicked = await page.evaluate((sel, patSrc, patFlags) => {
      const re = new RegExp(patSrc, patFlags);
      const els = Array.from(document.querySelectorAll(sel));
      const match = els.find((el) => {
        if (el.disabled) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
        return re.test(txt);
      });
      if (!match) return false;
      match.scrollIntoView({ block: 'center', inline: 'center' });
      match.click();
      return true;
    }, selector, pattern.source, pattern.flags);

    if (clicked) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Control not found or not clickable for: ${description} (${pattern})`);
}

async function isServerReachable(url) {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function stopServerProcess(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(forceTimer);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill();
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, timeoutMs);
    const forceTimer = setTimeout(finish, timeoutMs + 2000);
  });
}

async function startAppServer(port, onSpawn) {
  const baseUrl = `http://localhost:${port}`;
  if (await isServerReachable(baseUrl)) {
    throw new Error(
      `[E2E] Port ${port} already has a running server at ${baseUrl}. Refusing to reuse an unrelated server instance; set ECHONOTE_E2E_PORT to a free port.`
    );
  }

  const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const logs = [];
  const child = spawn(process.execPath, [tsxCli, 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'development',
      GOOGLE_CLOUD_PROJECT: 'echonote-2509',
      GCLOUD_PROJECT: 'echonote-2509',
      LOCAL_EMULATOR_MODE: 'true',
      ENABLE_INGESTION_WORKER: 'true',
      ENABLE_DURABLE_UPLOAD_INGESTION: 'true',
      INTERNAL_WORKER_SECRET: process.env.INTERNAL_WORKER_SECRET || 'echonote-local-e2e-worker-secret',
      FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
      FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
      FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST,
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_USE_FIREBASE_AUTH_EMULATOR: 'true',
      VITE_FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
      VITE_FIREBASE_STORAGE_EMULATOR_HOST: process.env.FIREBASE_STORAGE_EMULATOR_HOST,
      VITE_FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
      VITE_ENABLE_DURABLE_UPLOAD_INGESTION: 'true',
      VITE_API_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  onSpawn?.(child, logs);

  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));

  const start = Date.now();
  let lastWorkerReady = false;
  while (Date.now() - start < 120000) {
    if (child.exitCode !== null) {
      throw new Error(`App server exited early (code=${child.exitCode}). Logs:\n${logs.join('').slice(-1500)}`);
    }
    const joined = logs.join('');
    const hasLocalWorker =
      joined.includes('Local emulator worker route registered') &&
      joined.includes('processor_ready');
    lastWorkerReady = hasLocalWorker;
    if ((await isServerReachable(baseUrl)) && hasLocalWorker) {
      console.log(`[E2E] App server ready at ${baseUrl} (localWorkerReady=true, processor_ready confirmed)`);
      return { baseUrl, child, logs };
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  await stopServerProcess(child);
  throw new Error(
    `Timed out waiting for app server & local worker readiness at ${baseUrl} (localWorkerReady=${lastWorkerReady}). Logs:\n${logs.join('').slice(-1500)}`
  );
}

async function runFullJourney() {
  const ts = Date.now();
  const uniqueEmail = `journey.${ts}@echonote.local`;
  const uniquePass = 'JourneyE2E!2026';
  const uniqueName = `Journey User ${ts}`;
  const uniqueOrgName = `Journey Org ${ts}`;
  const uniqueProjectName = `Journey Project ${ts}`;
  const fixturePath = path.resolve(process.cwd(), 'tests', 'fixtures', 'e2e_sample.wav');
  assert(fs.existsSync(fixturePath), `Missing audio fixture at ${fixturePath}`);

  let downloadDir = null;
  let serverChild = null;
  let serverLogs = [];
  let browser = null;

  const consoleErrors = [];
  const failedRequests = [];
  const prodLeaks = [];
  const searchResponses = [];
  let journeyError = null;
  let journeySummary = null;
  const cleanupErrors = [];
  let createdUid = null;
  let createdSubId = null;
  let createdOrgId = null;
  let createdProjectId = null;
  let createdRecordingId = null;
  let createdJobId = null;

  try {
    downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echonote-e2e-dl-'));
    const port = Number(process.env.ECHONOTE_E2E_PORT || 3099);
    const started = await startAppServer(port, (child, logs) => {
      serverChild = child;
      serverLogs = logs;
    });
    const baseUrl = started.baseUrl;

    const executablePath = resolveBrowserExecutablePath();
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    const client = await page.createCDPSession();
    await client.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
    });

    page.on('request', (req) => {
      const url = req.url();
      try {
        const host = new URL(url).hostname;
        if (
          host !== '127.0.0.1' &&
          host !== 'localhost' &&
          host !== 'fonts.googleapis.com' &&
          (host.includes('googleapis.com') ||
            host.includes('firebaseapp.com') ||
            host.includes('firebaseio.com') ||
            host.includes('run.app'))
        ) {
          prodLeaks.push(url);
        }
      } catch {
        // ignore
      }
    });

    page.on('response', async (res) => {
      const url = res.url();
      if (url.includes('/api/organizations') || url.includes('/api/projects') || url.includes('/api/uploads') || url.includes('/api/reports')) {
        console.log(`[Browser HTTP] ${res.request().method()} ${url} -> ${res.status()}`);
      }
      if (url.includes('/api/projects/') && url.includes('/search')) {
        try {
          const payload = await res.json();
          searchResponses.push({ status: res.status(), url, payload });
        } catch {
          searchResponses.push({ status: res.status(), url, payload: null });
        }
      }
      if (res.status() >= 400) {
        if (!url.includes('favicon.ico')) {
          failedRequests.push({ status: res.status(), url });
        }
      }
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    page.on('pageerror', (err) => {
      consoleErrors.push(`pageerror: ${err.message || err}`);
    });

    // =========================================================================
    // STEP A: Register -> Logout -> Login
    // =========================================================================
    console.log('[Step A] Registering new user via /auth UI...');
    await page.goto(`${baseUrl}/auth`, { waitUntil: 'networkidle0', timeout: 30000 });
    await clickElementByText(page, 'button', /^New Account$/i, 'New Account tab');
    await page.type('input[placeholder="Jane Doe"]', uniqueName);
    await page.type('input[placeholder="name@company.com"]', uniqueEmail);
    await page.type('input[placeholder="At least 8 characters"]', uniquePass);
    await page.type('input[placeholder="Re-enter password"]', uniquePass);
    await clickElementByText(page, 'button[type="submit"]', /Create Account/i, 'Create Account submit');

    await waitForText(page, /ORGANIZATIONAL DECISION & EXECUTION MEMORY/i, 20000);
    assert(page.url().includes('/app'), `Expected /app after registration, got ${page.url()}`);

    const userRecord = await admin.auth().getUserByEmail(uniqueEmail);
    createdUid = userRecord.uid;
    createdSubId = `sub_e2e_${ts}`;
    await db.collection('subscriptions').doc(createdSubId).set({
      id: createdSubId,
      userId: createdUid,
      plan: 'pro',
      status: 'active',
      currentEndTimestamp: Date.now() + 30 * 24 * 60 * 60 * 1000,
      createdAt: new Date().toISOString(),
    });
    await db.collection('users').doc(createdUid).set(
      {
        plan: 'pro',
        subscriptionId: createdSubId,
        monthlyMinuteLimit: 1200,
        monthlyThinkingLimit: 500,
      },
      { merge: true }
    );
    console.log(`[Step A] Registered uid=${createdUid} (entitled pro sub=${createdSubId}). Testing Logout -> Login...`);

    // Logout & re-login
    await clickElementByText(page, 'button', /Sign Out/i, 'Sign Out button');
    await waitForText(page, /Sign In/i, 15000);
    await page.goto(`${baseUrl}/auth`, { waitUntil: 'networkidle0', timeout: 20000 });
    await page.type('input[type="email"]', uniqueEmail);
    await page.type('input[type="password"]', uniquePass);
    await clickElementByText(page, 'form button[type="submit"]', /Sign In/i, 'Sign In submit');
    await waitForText(page, /ORGANIZATIONAL DECISION & EXECUTION MEMORY/i, 20000);
    // Dismiss OnboardingModal if shown for newly registered user
    await page.evaluate(() => {
      const skipBtn = document.querySelector('button[aria-label="Skip onboarding"]');
      if (skipBtn) skipBtn.click();
    });
    await new Promise((r) => setTimeout(r, 300));
    console.log('[Step A] PASSED: Registration, Logout, and Login verified.');

    // =========================================================================
    // STEP B: Create Organization via UI
    // =========================================================================
    console.log('[Step B] Creating organization via UI...');
    await clickElementByText(page, 'button, a', /^Organization Dashboard$/i, 'Organization Dashboard nav');
    await clickElementByText(page, 'button', /Bootstrap Enterprise Workspace/i, 'Bootstrap Enterprise Workspace button');

    await waitForText(page, /ECHONOTE Corporation/i, 15000);
    const orgSnap = await db.collection('organizations').where('ownerId', '==', createdUid).limit(1).get();
    assert(!orgSnap.empty, 'Organization was not persisted in Firestore');
    createdOrgId = orgSnap.docs[0].id;
    console.log(`[Step B] PASSED: Organization created (${createdOrgId}).`);

    // =========================================================================
    // STEP C: Create Project via UI
    // =========================================================================
    console.log('[Step C] Creating project via UI...');
    await clickElementByText(page, 'button, a', /^Workspace Home$|^Home$/i, 'Workspace Home nav');
    await waitForText(page, /Initialize group/i, 10000);
    await clickElementByText(page, 'button', /Initialize group/i, 'Initialize group button');
    await page.type('input[placeholder="Project Name..."]', uniqueProjectName);
    await clickElementByText(page, 'button[aria-label="Confirm Create Project"]', /.*/, 'Confirm Create Project');

    await waitForText(page, new RegExp(uniqueProjectName, 'i'), 15000);
    const projSnap = await db.collection('projects').where('name', '==', uniqueProjectName).limit(1).get();
    assert(!projSnap.empty, 'Project was not persisted in Firestore');
    createdProjectId = projSnap.docs[0].id;
    console.log(`[Step C] PASSED: Project created (${createdProjectId}).`);

    // =========================================================================
    // STEP D: Audio Upload via UI
    // =========================================================================
    console.log('[Step D] Uploading WAV fixture via Transcription Studio UI...');
    await clickElementByText(page, 'button, a', /Transcription Studio/i, 'Transcription Studio nav');
    await waitForText(page, /Batch Queue Manager/i, 10000);
    await clickElementByText(page, 'button', /Batch Queue Manager/i, 'Batch Queue Manager button');
    await new Promise((r) => setTimeout(r, 500));
    const domDiag = await page.evaluate(() => ({
      url: location.href,
      fileInputs: document.querySelectorAll('input[type="file"]').length,
      hasBatchQueue: document.body.innerText.includes('Batch Queue Manager'),
      hasRecorded: /recorded/i.test(document.body.innerText),
    }));
    console.log('[Step D] DOM diag after Batch Queue Manager click:', JSON.stringify(domDiag));

    // Select the created project in AudioToTextView's ProjectDropdown (scoped to <main>, never sidebar)
    await page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const btns = Array.from(main.querySelectorAll('button'));
      const dropdownBtn = btns.find((b) => (b.textContent || '').includes('General'));
      if (dropdownBtn) dropdownBtn.click();
    });
    await new Promise((r) => setTimeout(r, 200));
    await page.evaluate((projName) => {
      const main = document.querySelector('main') || document.body;
      const btns = Array.from(main.querySelectorAll('button'));
      const target = btns.find((b) => (b.textContent || '').trim() === projName);
      if (target) target.click();
    }, uniqueProjectName);

    const fileInput = await page.waitForSelector('main input[type="file"]', { timeout: 10000 });
    assert(fileInput, 'Audio file input not found in Batch Queue Manager');
    await fileInput.uploadFile(fixturePath);

    await waitForText(page, /e2e_sample\.wav/i, 10000);
    await clickElementByText(page, 'button', /^Original$/i, 'Original strategy button');
    await clickElementByText(page, 'button', /Initialize Analysis/i, 'Initialize Analysis button');
    console.log('[Step D] Upload initiated via UI.');

    // =========================================================================
    // STEP E: Ingestion (Authoritative Firestore Job & Recording Polling)
    // =========================================================================
    console.log('[Step E] Polling authoritative Firestore ingestionJobs & recordings...');
    const pollStart = Date.now();
    while (Date.now() - pollStart < 30000) {
      const recSnap = await db.collection('recordings').where('userId', '==', createdUid).get();
      if (!recSnap.empty) {
        const recDoc = recSnap.docs[0];
        const recData = recDoc.data();
        createdRecordingId = recDoc.id;
        createdJobId = recData.ingestionJobId || createdJobId;

        if (createdJobId) {
          const jobDoc = await db.collection('ingestionJobs').doc(createdJobId).get();
          const jobData = jobDoc.data();
          if (jobData?.status === 'completed' && recData.status === 'completed' && (recData.activeTranscriptVersion || 0) >= 1) {
            break;
          }
          if (jobData?.status === 'failed') {
            throw new Error(`Ingestion job ${createdJobId} failed: ${jobData.lastErrorCode} - ${jobData.lastErrorMessage}`);
          }
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    assert(createdRecordingId && createdJobId, 'Recording or ingestion job was not created in Firestore');
    const finalJob = (await db.collection('ingestionJobs').doc(createdJobId).get()).data();
    const finalRec = (await db.collection('recordings').doc(createdRecordingId).get()).data();
    assert(finalJob?.status === 'completed', `Expected job completed, got ${finalJob?.status}`);
    assert(finalRec?.status === 'completed', `Expected recording completed, got ${finalRec?.status}`);
    assert((finalRec?.activeTranscriptVersion || 0) >= 1, 'Expected activeTranscriptVersion >= 1');
    assert(
      finalRec?.projectId === createdProjectId,
      `Expected finalRec.projectId (${finalRec?.projectId}) === createdProjectId (${createdProjectId})`
    );
    console.log(
      `[Step E] PASSED: jobId=${createdJobId}, recordingId=${createdRecordingId}, version=${finalRec.activeTranscriptVersion}, recording.projectId=${finalRec.projectId} === createdProjectId=${createdProjectId}`
    );

    // =========================================================================
    // STEP F: Transcript Verification in UI (Intelligence Archive)
    // =========================================================================
    console.log('[Step F] Opening transcript in Intelligence Archive...');
    await clickElementByText(page, 'button, a', /^Intelligence Archive$/i, 'Intelligence Archive nav');
    await waitForText(page, /e2e_sample\.wav/i, 15000);
    await clickElementByText(page, 'button, div, h3, h4, span', /e2e_sample\.wav/i, 'Open e2e_sample.wav recording');

    const transcriptDeadline = Date.now() + 15000;
    let foundTranscriptInUi = false;
    while (Date.now() < transcriptDeadline) {
      const uiState = await page.evaluate(() => {
        const bodyText = document.body.innerText || '';
        const textareaText = Array.from(document.querySelectorAll('textarea'))
          .map((t) => t.value || '')
          .join('\n');
        const combined = `${bodyText}\n${textareaText}`;
        return {
          hasTranscript:
            /Local emulator deterministic transcript segment one discussing project milestones/i.test(combined),
          hasSpeakers: /Speaker 1/i.test(combined) && /Speaker 2/i.test(combined),
        };
      });
      if (uiState.hasTranscript && uiState.hasSpeakers) {
        foundTranscriptInUi = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert(foundTranscriptInUi, 'Expected deterministic transcript text and Speaker 1/2 in UI');
    console.log('[Step F] PASSED: Transcript and speakers rendered in browser.');

    // =========================================================================
    // STEP G: Search via UI
    // =========================================================================
    console.log('[Step G] Searching transcript via Project Search UI...');
    await clickElementByText(page, 'aside button, nav button', new RegExp(uniqueProjectName, 'i'), 'Open project from sidebar shortcut');
    await page.waitForSelector('#btn-export-report-header', { timeout: 15000 });
    await clickElementByText(page, 'button[data-hub="intelligence"]', /.*/i, 'Intelligence hub tab');
    await new Promise((r) => setTimeout(r, 300));
    await clickElementByText(page, '#tab-project-search', /.*/i, 'Search & Knowledge tab');

    const searchInput = await page.waitForSelector('input[placeholder*="Search transcripts"]', { timeout: 10000 });
    const searchRespPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/projects/${createdProjectId}/search`) && res.url().includes('q=milestones'),
      { timeout: 15000 }
    );
    await searchInput.type('milestones');
    await searchRespPromise;
    await waitForText(page, /project milestones/i, 15000);
    await waitForText(page, /View Source/i, 15000);

    const matchingSearchResp = searchResponses.find(
      (r) =>
        r.status === 200 &&
        r.payload?.projectId === createdProjectId &&
        Array.isArray(r.payload?.results) &&
        r.payload.results.some(
          (item) =>
            item.type === 'transcript' &&
            item.metadata?.recordingId === createdRecordingId &&
            /milestones/i.test(String(item.excerpt || ''))
        )
    );
    assert(
      matchingSearchResp,
      `Expected project search API response for project=${createdProjectId} containing transcript match for recording=${createdRecordingId}. Observed: ${JSON.stringify(searchResponses.slice(-3))}`
    );
    const matchedItem = matchingSearchResp.payload.results.find(
      (item) => item.type === 'transcript' && item.metadata?.recordingId === createdRecordingId
    );
    console.log(
      `[Step G] Search result verified: projectId=${matchingSearchResp.payload.projectId}, recordingId=${matchedItem.metadata.recordingId}, excerpt="${matchedItem.excerpt}"`
    );

    await clickElementByText(page, 'span, button', /View Source/i, 'View Source button');
    await waitForText(page, /e2e_sample\.wav/i, 15000);
    await waitForText(page, /project milestones/i, 15000);
    console.log('[Step G] PASSED: Search returned uploaded chunked transcript and View Source opened the correct recording.');

    // =========================================================================
    // STEP H: Report Generation & Download via UI
    // =========================================================================
    console.log('[Step H] Generating & downloading deterministic .xlsx report via UI...');
    await clickElementByText(page, 'aside button, nav button', new RegExp(uniqueProjectName, 'i'), 'Open project from sidebar for report');

    await clickElementByText(page, '#btn-export-report-header', /.*/i, 'Export Report header button');
    await page.waitForSelector('#btn-confirm-export-report', { timeout: 10000 });

    // Select .xlsx format if not already selected
    await clickElementByText(page, 'button', /Excel Workbook|\.xlsx/i, 'Select .xlsx format');
    const reportRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/reports/generate') && res.request().method() === 'POST',
      { timeout: 20000 }
    );
    await page.click('#btn-confirm-export-report');
    const reportResp = await reportRespPromise;
    assert(reportResp.status() === 200, `Expected POST /api/reports/generate 200, got ${reportResp.status()}`);
    const reportReqBody = JSON.parse(reportResp.request().postData() || '{}');
    assert(
      reportReqBody.reportType === 'project_status' &&
        reportReqBody.format === 'xlsx' &&
        reportReqBody.projectId === createdProjectId,
      `Unexpected report request payload: ${JSON.stringify(reportReqBody)}`
    );

    // Wait for downloaded .xlsx file in downloadDir
    let downloadedFile = null;
    const dlStart = Date.now();
    while (Date.now() - dlStart < 20000) {
      const files = fs.readdirSync(downloadDir).filter((f) => f.endsWith('.xlsx') && !f.endsWith('.crdownload'));
      if (files.length > 0) {
        downloadedFile = path.join(downloadDir, files[0]);
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    assert(downloadedFile, 'Expected .xlsx report file to be downloaded');
    const fileBuf = fs.readFileSync(downloadedFile);
    assert(fileBuf.length > 100, `Downloaded report too small: ${fileBuf.length} bytes`);
    assert(fileBuf[0] === 0x50 && fileBuf[1] === 0x4b, 'Downloaded .xlsx does not have valid PK zip header');
    const xlsxValidation = await verifyXlsxWorkbook(fileBuf, {
      projectName: uniqueProjectName,
      recordingFileName: 'e2e_sample.wav',
    });
    console.log(
      `[Step H] PASSED: Downloaded ${path.basename(downloadedFile)} (${fileBuf.length} bytes, valid PK header, ${xlsxValidation.archiveEntryCount} archive entries, sheets=${xlsxValidation.worksheetDetails.map((s) => `${s.name}(${s.rowCount})`).join(', ')}).`
    );

    assert(prodLeaks.length === 0, `Detected production network requests: ${prodLeaks.join(', ')}`);

    journeySummary = {
      uid: createdUid,
      orgId: createdOrgId,
      projectId: createdProjectId,
      recordingId: createdRecordingId,
      recordingProjectId: finalRec.projectId,
      jobId: createdJobId,
      downloadedFile: path.basename(downloadedFile),
      downloadedBytes: fileBuf.length,
      pkHeaderValid: fileBuf[0] === 0x50 && fileBuf[1] === 0x4b,
      xlsxValidation,
      consoleErrorCount: consoleErrors.length,
      failedRequestCount: failedRequests.length,
    };
  } catch (err) {
    journeyError = err;
  } finally {
    const recordCleanupError = (label, err) => {
      cleanupErrors.push(`${label}: ${err?.message || err}`);
    };

    if (browser) {
      await browser.close().catch((err) => recordCleanupError('browser.close', err));
    }
    if (serverChild) {
      await stopServerProcess(serverChild).catch((err) => recordCleanupError('server.stop', err));
    }
    if (downloadDir) {
      try {
        fs.rmSync(downloadDir, { recursive: true, force: true });
      } catch (err) {
        recordCleanupError('downloadDir.rmSync', err);
      }
    }

    let recStoragePath = null;
    let recUploadSessionId = null;
    const deletedVersionChunkPaths = [];
    const deletedStagedChunkPaths = [];

    // Bounded cleanup of only entities created by this test run
    if (createdRecordingId) {
      try {
        const recRef = db.collection('recordings').doc(createdRecordingId);
        const recSnap = await recRef.get();
        const recData = recSnap.exists ? recSnap.data() : null;
        recStoragePath = recData?.storagePath || null;
        recUploadSessionId = recData?.uploadSessionId || null;

        if (recStoragePath) {
          await admin
            .storage()
            .bucket()
            .file(recStoragePath)
            .delete({ ignoreNotFound: true })
            .catch((err) => recordCleanupError(`storage:${recStoragePath}`, err));
        }

        const versionsSnap = await recRef.collection('transcriptVersions').get();
        for (const vDoc of versionsSnap.docs) {
          const vChunksSnap = await vDoc.ref.collection('chunks').get();
          for (const cDoc of vChunksSnap.docs) {
            deletedVersionChunkPaths.push(cDoc.ref.path);
            await cDoc.ref.delete().catch((err) => recordCleanupError(`transcriptVersionChunk:${cDoc.id}`, err));
          }
          await vDoc.ref.delete().catch((err) => recordCleanupError(`transcriptVersion:${vDoc.id}`, err));
        }

        const attemptsSnap = await recRef.collection('stagedAttempts').get();
        for (const aDoc of attemptsSnap.docs) {
          const aChunksSnap = await aDoc.ref.collection('chunks').get();
          for (const cDoc of aChunksSnap.docs) {
            deletedStagedChunkPaths.push(cDoc.ref.path);
            await cDoc.ref.delete().catch((err) => recordCleanupError(`stagedChunk:${cDoc.id}`, err));
          }
          await aDoc.ref.delete().catch((err) => recordCleanupError(`stagedAttempt:${aDoc.id}`, err));
        }

        if (recUploadSessionId) {
          await db
            .collection('uploadSessions')
            .doc(recUploadSessionId)
            .delete()
            .catch((err) => recordCleanupError(`uploadSession:${recUploadSessionId}`, err));
        }

        await recRef.delete().catch((err) => recordCleanupError(`recording:${createdRecordingId}`, err));
      } catch (err) {
        recordCleanupError(`recordingTree:${createdRecordingId}`, err);
      }
    }
    if (createdJobId) {
      await db
        .collection('ingestionJobs')
        .doc(createdJobId)
        .delete()
        .catch((err) => recordCleanupError(`ingestionJob:${createdJobId}`, err));
    }
    if (createdProjectId) {
      const projMembers = await db
        .collection('projectMembers')
        .where('projectId', '==', createdProjectId)
        .get()
        .catch((err) => {
          recordCleanupError(`projectMembersQuery:${createdProjectId}`, err);
          return null;
        });
      if (projMembers) {
        for (const pm of projMembers.docs) {
          await pm.ref.delete().catch((err) => recordCleanupError(`projectMember:${pm.id}`, err));
        }
      }
      await db
        .collection('projects')
        .doc(createdProjectId)
        .delete()
        .catch((err) => recordCleanupError(`project:${createdProjectId}`, err));
    }
    if (createdOrgId) {
      const members = await db
        .collection('orgMembers')
        .where('orgId', '==', createdOrgId)
        .get()
        .catch((err) => {
          recordCleanupError(`orgMembersQuery:${createdOrgId}`, err);
          return null;
        });
      if (members) {
        for (const m of members.docs) {
          await m.ref.delete().catch((err) => recordCleanupError(`orgMember:${m.id}`, err));
        }
      }
      await db
        .collection('organizations')
        .doc(createdOrgId)
        .delete()
        .catch((err) => recordCleanupError(`organization:${createdOrgId}`, err));
    }
    if (createdSubId) {
      await db
        .collection('subscriptions')
        .doc(createdSubId)
        .delete()
        .catch((err) => recordCleanupError(`subscription:${createdSubId}`, err));
    }
    if (createdUid) {
      await db
        .collection('users')
        .doc(createdUid)
        .delete()
        .catch((err) => recordCleanupError(`userDoc:${createdUid}`, err));
      await admin
        .auth()
        .deleteUser(createdUid)
        .catch((err) => recordCleanupError(`authUser:${createdUid}`, err));
    }

    // Post-cleanup absence verification for every created resource
    const verifyAbsent = async (label, checkFn) => {
      try {
        const stillExists = await checkFn();
        if (stillExists) {
          cleanupErrors.push(`postCleanupVerify:${label} still exists`);
        }
      } catch (err) {
        recordCleanupError(`postCleanupVerify:${label}`, err);
      }
    };

    if (recStoragePath) {
      await verifyAbsent(`storage:${recStoragePath}`, async () => {
        const [exists] = await admin.storage().bucket().file(recStoragePath).exists();
        return exists;
      });
    }
    if (createdRecordingId) {
      const recRef = db.collection('recordings').doc(createdRecordingId);
      await verifyAbsent(`recording:${createdRecordingId}`, async () => (await recRef.get()).exists);
      await verifyAbsent(`transcriptVersions:${createdRecordingId}`, async () => !(await recRef.collection('transcriptVersions').get()).empty);
      for (const p of deletedVersionChunkPaths) {
        await verifyAbsent(`transcriptVersionChunk:${p}`, async () => (await db.doc(p).get()).exists);
      }
      await verifyAbsent(`stagedAttempts:${createdRecordingId}`, async () => !(await recRef.collection('stagedAttempts').get()).empty);
      for (const p of deletedStagedChunkPaths) {
        await verifyAbsent(`stagedChunk:${p}`, async () => (await db.doc(p).get()).exists);
      }
      if (recUploadSessionId) {
        await verifyAbsent(`uploadSession:${recUploadSessionId}`, async () => (await db.collection('uploadSessions').doc(recUploadSessionId).get()).exists);
      }
    }
    if (createdJobId) {
      await verifyAbsent(`ingestionJob:${createdJobId}`, async () => (await db.collection('ingestionJobs').doc(createdJobId).get()).exists);
    }
    if (createdProjectId) {
      await verifyAbsent(`project:${createdProjectId}`, async () => (await db.collection('projects').doc(createdProjectId).get()).exists);
      await verifyAbsent(`projectMembers:${createdProjectId}`, async () => !(await db.collection('projectMembers').where('projectId', '==', createdProjectId).get()).empty);
    }
    if (createdOrgId) {
      await verifyAbsent(`organization:${createdOrgId}`, async () => (await db.collection('organizations').doc(createdOrgId).get()).exists);
      await verifyAbsent(`orgMembers:${createdOrgId}`, async () => !(await db.collection('orgMembers').where('orgId', '==', createdOrgId).get()).empty);
    }
    if (createdSubId) {
      await verifyAbsent(`subscription:${createdSubId}`, async () => (await db.collection('subscriptions').doc(createdSubId).get()).exists);
    }
    if (createdUid) {
      await verifyAbsent(`userDoc:${createdUid}`, async () => (await db.collection('users').doc(createdUid).get()).exists);
      await verifyAbsent(`authUser:${createdUid}`, async () => {
        try {
          await admin.auth().getUser(createdUid);
          return true;
        } catch (err) {
          if (err?.code === 'auth/user-not-found') return false;
          throw err;
        }
      });
    }

    console.log(
      `[Cleanup] Bounded cleanup & absence verification complete (errors=${cleanupErrors.length}${cleanupErrors.length ? `: ${cleanupErrors.join('; ')}` : ''}).`
    );

    if (serverLogs.length > 0 && journeyError) {
      console.error('--- Server Logs Tail ---\n', serverLogs.join('').slice(-2500));
    }
    if (consoleErrors.length > 0) {
      console.error('--- Console Errors ---\n', JSON.stringify(consoleErrors, null, 2));
    }
    if (failedRequests.length > 0) {
      console.error('--- Failed Requests ---\n', JSON.stringify(failedRequests, null, 2));
    }
    if (cleanupErrors.length > 0) {
      console.error('--- Cleanup Errors ---\n', JSON.stringify(cleanupErrors, null, 2));
    }
  }

  if (journeyError) {
    throw journeyError;
  }
  if (cleanupErrors.length > 0) {
    throw new Error(`E2E cleanup failed (${cleanupErrors.length} error(s)): ${cleanupErrors.join('; ')}`);
  }
  console.log(
    JSON.stringify({
      status: 'PASSED',
      ...journeySummary,
      cleanupErrors: 0,
    })
  );
}

runFullJourney().catch((err) => {
  console.error('❌ Full Browser Journey E2E FAILED:', err);
  process.exit(1);
});
