import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'echonote-2509' });
}
const db = admin.firestore();

function resolveBrowserExecutablePath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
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

const executablePath = resolveBrowserExecutablePath();
const baseUrl = process.env.ECHONOTE_BASE_URL || 'http://localhost:3000';

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function waitForText(page, pattern, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const text = await page.evaluate(() => document.body.innerText || '');
    if (pattern.test(text)) return text;
    await new Promise((r) => setTimeout(r, 150));
  }
  const finalText = await page.evaluate(() => document.body.innerText || '');
  throw new Error(`Timed out waiting for ${pattern}. Sample body: ${finalText.slice(0, 300)}`);
}

async function waitForActivePanelContent(page, tabId, pattern, timeoutMs = 8000) {
  const start = Date.now();
  let lastReason = 'not checked';
  while (Date.now() - start < timeoutMs) {
    const result = await page.evaluate((id, patSrc, patFlags) => {
      const tabEl = document.getElementById(id);
      if (!tabEl) return { ok: false, reason: 'tab element missing' };
      const navEl = tabEl.closest('nav[aria-label="Organization functional sections"]');
      if (!navEl) return { ok: false, reason: 'org nav container missing' };
      const root = navEl.closest('.space-y-8');
      if (!root) return { ok: false, reason: 'dashboard root .space-y-8 missing' };

      const children = Array.from(root.children);
      const headerIdx = children.findIndex((el) => el.contains(navEl));
      if (headerIdx === -1) return { ok: false, reason: 'header wrapper not found in dashboard root' };

      const panels = children
        .slice(headerIdx + 1)
        .filter((el) => el.getAttribute('role') !== 'dialog' && !el.hasAttribute('aria-modal'));
      if (panels.length !== 1) {
        return { ok: false, reason: `expected 1 active panel, found ${panels.length}` };
      }

      const panel = panels[0];
      const panelStyle = window.getComputedStyle(panel);
      const panelRect = panel.getBoundingClientRect();
      if (
        panelStyle.display === 'none' ||
        panelStyle.visibility === 'hidden' ||
        parseFloat(panelStyle.opacity || '1') < 0.95 ||
        panelRect.width <= 0 ||
        panelRect.height <= 0
      ) {
        return { ok: false, reason: `panel not visible (opacity=${panelStyle.opacity})` };
      }

      const re = new RegExp(patSrc, patFlags);
      const panelText = panel.innerText || '';
      if (!re.test(panelText)) {
        return { ok: false, reason: `panel text mismatch: ${panelText.slice(0, 140)}` };
      }

      // Confirm a visible element inside this specific panel carries the expected text
      const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
      let node;
      let visibleTextMatch = false;
      while ((node = walker.nextNode())) {
        if (re.test(node.nodeValue || '')) {
          const parentEl = node.parentElement;
          if (parentEl) {
            const st = window.getComputedStyle(parentEl);
            const r = parentEl.getBoundingClientRect();
            if (
              st.display !== 'none' &&
              st.visibility !== 'hidden' &&
              parseFloat(st.opacity || '1') > 0 &&
              r.width > 0 &&
              r.height > 0
            ) {
              visibleTextMatch = true;
              break;
            }
          }
        }
      }

      if (!visibleTextMatch) {
        return { ok: false, reason: 'expected text not in a visible element inside active panel' };
      }
      return { ok: true };
    }, tabId, pattern.source, pattern.flags);

    if (result.ok) return;
    lastReason = result.reason || 'unknown';
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for active panel content (${pattern}) for #${tabId}: ${lastReason}`);
}

async function clickNavButton(page, pattern, description, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const clicked = await page.evaluate((patSrc, patFlags) => {
      const re = new RegExp(patSrc, patFlags);
      const btns = Array.from(document.querySelectorAll('button, a'));
      const match = btns.find((b) => {
        const rect = b.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && re.test((b.textContent || '').trim());
      });
      if (!match) return false;
      match.click();
      return true;
    }, pattern.source, pattern.flags);

    if (clicked) return;
    await new Promise((r) => setTimeout(r, 100));
  }

  throw new Error(`Navigation control not found or not visible for: ${description} (${pattern})`);
}

async function runScenario({ label, emailVerified, withOrgClaim }) {
  const ts = Date.now();
  const testEmail = `org.e2e.${label}.${ts}@echonote.local`;
  const testPass = 'OrgE2E!2026';
  const orgId = `org_e2e_${label}_${ts}`;
  const projId = `proj_e2e_${label}_${ts}`;
  const orgName = `E2E Org ${label}`;

  const userRec = await admin.auth().createUser({
    email: testEmail,
    password: testPass,
    displayName: `E2E ${label}`,
    emailVerified,
  });
  if (withOrgClaim) {
    await admin.auth().setCustomUserClaims(userRec.uid, { orgId, orgRole: 'org_admin' });
  }

  await db.collection('users').doc(userRec.uid).set({
    uid: userRec.uid,
    email: testEmail,
    displayName: `E2E ${label}`,
    role: 'user',
    onboardingCompleted: true,
    createdAt: new Date(ts).toISOString(),
  });
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: orgName,
    ownerId: 'someone_else_uid',
    ownerEmail: `other.${ts}@echonote.local`,
    createdAt: new Date(ts).toISOString(),
  });
  await db.collection('orgMembers').doc(`${userRec.uid}_${orgId}`).set({
    id: `${userRec.uid}_${orgId}`,
    orgId,
    userId: userRec.uid,
    email: testEmail,
    role: 'org_admin',
    status: 'active',
    joinedAt: new Date(ts).toISOString(),
  });
  await db.collection('projects').doc(projId).set({
    id: projId,
    name: `E2E Org Project ${label}`,
    userId: 'someone_else_uid',
    organizationId: orgId,
    status: 'active',
    createdAt: new Date(ts).toISOString(),
  });

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const events = [];

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.on('request', (req) => {
      const url = req.url();
      try {
        const host = new URL(url).hostname;
        if (
          host !== '127.0.0.1' &&
          host !== 'localhost' &&
          (host === 'firestore.googleapis.com' ||
            host === 'identitytoolkit.googleapis.com' ||
            host === 'securetoken.googleapis.com' ||
            host === 'firebasestorage.googleapis.com' ||
            host.includes('firebaseapp.com') ||
            host.includes('firebaseio.com'))
        ) {
          events.push({ t: new Date().toISOString(), type: 'prod_request', text: url });
        }
      } catch {
        // ignore
      }
    });
    page.on('console', (msg) => {
      const txt = msg.text();
      if (
        msg.type() === 'error' ||
        txt.includes('INTERNAL ASSERTION') ||
        txt.includes('b815') ||
        txt.includes('ca9') ||
        txt.includes('PERMISSION_DENIED') ||
        txt.includes('permission-denied') ||
        txt.includes('maximum of 1000 expressions') ||
        txt.includes('listener notice')
      ) {
        events.push({ t: new Date().toISOString(), type: msg.type(), text: txt });
      }
    });
    page.on('pageerror', (err) => {
      events.push({
        t: new Date().toISOString(),
        type: 'pageerror',
        text: err.stack || err.message || String(err),
      });
    });

    // 1. Login and verify Workspace Home
    await page.goto(`${baseUrl}/auth`, { waitUntil: 'networkidle0', timeout: 30000 });
    await page.type('input[type="email"]', testEmail);
    await page.type('input[type="password"]', testPass);
    await page.click('form button[type="submit"]');

    await waitForText(page, /ORGANIZATIONAL DECISION & EXECUTION MEMORY/i, 12000);
    assert(page.url().includes('/app'), `Expected /app after login, got ${page.url()}`);

    const tabChecks = [
      { key: 'overview', label: 'Overview', content: /Active Workspace Members/i },
      { key: 'people', label: 'People', content: /Organization Directory/i },
      { key: 'work', label: 'Work', content: /Corporate Workspace Projects/i },
      { key: 'governance', label: 'Governance', content: /Enterprise Security Center/i },
      { key: 'business', label: 'Business', content: /Current Plan Profile/i },
      { key: 'integrations', label: 'Integrations', content: /Enterprise Integration Portals/i },
    ];

    let verifiedTabs = 0;

    // 2. Navigate Workspace Home <-> Organization Dashboard 3 times + check all 6 tabs
    for (let i = 0; i < 3; i++) {
      await clickNavButton(page, /^Organization Dashboard$/i, `Organization Dashboard nav (cycle ${i + 1})`);
      await waitForText(page, new RegExp(orgName, 'i'), 12000);

      if (i === 0) {
        for (const { key, label: tabLabel, content } of tabChecks) {
          const tabId = `org-group-${key}`;
          const clickedTab = await page.evaluate((id, expectedTitle) => {
            const el = document.getElementById(id);
            if (!el) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (!(el.textContent || '').toLowerCase().includes(expectedTitle.toLowerCase())) return false;
            el.click();
            return true;
          }, tabId, tabLabel);
          assert(clickedTab, `Organization tab control #${tabId} (${tabLabel}) not found or not visible`);

          // Assert clicked tab becomes active via aria-current="page"
          const isActive = await page.evaluate((id) => {
            const start = Date.now();
            return new Promise((resolve) => {
              const check = () => {
                const el = document.getElementById(id);
                if (el && el.getAttribute('aria-current') === 'page') {
                  resolve(true);
                  return;
                }
                if (Date.now() - start > 3000) {
                  resolve(false);
                  return;
                }
                setTimeout(check, 50);
              };
              check();
            });
          }, tabId);
          assert(isActive, `Organization tab #${tabId} (${tabLabel}) did not become active (aria-current="page")`);

          // Assert unique panel content scoped to the single visible active panel (not document.body or exiting panel)
          await waitForActivePanelContent(page, tabId, content, 6000);
          verifiedTabs++;
        }
        assert(verifiedTabs === tabChecks.length, `Expected ${tabChecks.length} verified tabs, got ${verifiedTabs}`);
      }

      await clickNavButton(page, /^Workspace Home$|^Home$/i, `Workspace Home nav (cycle ${i + 1})`);
      await waitForText(page, /ORGANIZATIONAL DECISION & EXECUTION MEMORY/i, 8000);
    }

    // 3. Open Organization Dashboard and reload twice, verifying restoration
    await clickNavButton(page, /^Organization Dashboard$/i, 'Organization Dashboard before reload');
    await waitForText(page, new RegExp(orgName, 'i'), 12000);

    for (let r = 0; r < 2; r++) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      await waitForText(page, /ORGANIZATIONAL DECISION & EXECUTION MEMORY/i, 12000);
      await clickNavButton(page, /^Organization Dashboard$/i, `Organization Dashboard after reload ${r + 1}`);
      await waitForText(page, new RegExp(orgName, 'i'), 12000);
    }

    const bodyText = await page.evaluate(() => document.body.innerText);
    const hasInitFailed =
      bodyText.includes('Initialization failed') ||
      bodyText.includes('INTERNAL ASSERTION') ||
      bodyText.includes('b815') ||
      bodyText.includes('ca9');

    const badEvents = events.filter(
      (e) =>
        e.type === 'pageerror' ||
        e.type === 'prod_request' ||
        e.text.includes('INTERNAL ASSERTION') ||
        e.text.includes('b815') ||
        e.text.includes('ca9') ||
        e.text.includes('PERMISSION_DENIED') ||
        e.text.includes('permission-denied') ||
        e.text.includes('maximum of 1000 expressions') ||
        e.text.includes('listener notice')
    );

    console.log(
      JSON.stringify({
        scenario: label,
        verifiedTabs,
        hasInitFailed,
        badEventCount: badEvents.length,
        currentUrl: page.url(),
      })
    );
    if (hasInitFailed || badEvents.length > 0) {
      console.error(`FAIL [${label}]:`, JSON.stringify(badEvents, null, 2));
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    await db.collection('users').doc(userRec.uid).delete().catch(() => {});
    await db.collection('projects').doc(projId).delete().catch(() => {});
    await db.collection('orgMembers').doc(`${userRec.uid}_${orgId}`).delete().catch(() => {});
    await db.collection('organizations').doc(orgId).delete().catch(() => {});
    await admin.auth().deleteUser(userRec.uid).catch(() => {});
  }
}

await runScenario({ label: 'verified_with_claim', emailVerified: true, withOrgClaim: true });
await runScenario({ label: 'unverified_without_claim', emailVerified: false, withOrgClaim: false });
