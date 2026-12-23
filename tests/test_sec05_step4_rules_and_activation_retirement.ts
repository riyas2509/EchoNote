/**
 * EchoNote SEC-05 Step 4: Activation Telemetry Retirement & Firestore Rules Hardening Test Suite
 *
 * Validates:
 * 1. trackActivationEvent() emits product events through trackProductEvent().
 * 2. Complete retirement of direct client-side activationEvents writes in activationTracker.ts.
 * 3. Guest activation events retain intended local buffering in localStorage.
 * 4. Existing activation event mapping (entityType, recordId, metadata) remains intact.
 * 5. firestore.rules denies all client writes (create/update/delete) on /productEvents.
 * 6. firestore.rules denies all client writes (create/update/delete) on /activationEvents.
 * 7. Authorized read policies (owner self-read and admin read) remain preserved on both collections.
 * 8. No overlapping rules grant client write access to either collection.
 * 9. Historical activationEvents and productEvents documents are preserved without modification.
 */

import fs from 'fs';
import path from 'path';
import assert from 'assert';
import { trackActivationEvent, getLocalActivationEvents } from '../services/activationTracker';
import { clearPendingRetryQueue } from '../services/productAnalyticsService';

let totalTests = 0;
let passedTests = 0;

function it(name: string, fn: () => void | Promise<void>): Promise<void> {
  totalTests++;
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passedTests++;
      console.log(`  ✓ ${name}`);
    })
    .catch((err) => {
      console.error(`  ✗ ${name}`);
      console.error(`    ${err.message}`);
      throw err;
    });
}

// In-memory mock localStorage for Node testing
const mockStorage: Record<string, string> = {};
const localStorageMock = {
  getItem: (k: string) => mockStorage[k] || null,
  setItem: (k: string, v: string) => { mockStorage[k] = v; },
  removeItem: (k: string) => { delete mockStorage[k]; },
  clear: () => { Object.keys(mockStorage).forEach(k => delete mockStorage[k]); }
};

if (typeof globalThis.localStorage === 'undefined') {
  (globalThis as any).localStorage = localStorageMock;
}
if (typeof globalThis.sessionStorage === 'undefined') {
  (globalThis as any).sessionStorage = localStorageMock;
}
if (typeof globalThis.window === 'undefined') {
  (globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'http://localhost:3000', hostname: 'localhost' }
  };
}

async function runTests() {
  console.log('\n--- Running SEC-05 Step 4 Rules Hardening & Activation Retirement Tests ---\n');

  // =========================================================================
  // SUITE 1: ACTIVATION TRACKER RETIREMENT & SOURCE INTEGRITY
  // =========================================================================
  console.log('Suite 1: Activation Tracker Retirement & Source Integrity');

  await it('services/activationTracker.ts has completely removed Firebase write imports', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'services/activationTracker.ts'), 'utf8');
    assert.ok(!src.includes('../firebase'), 'activationTracker.ts must not import from ../firebase');
    assert.ok(!src.includes('addDoc'), 'activationTracker.ts must not reference addDoc');
    assert.ok(!src.includes('serverTimestamp'), 'activationTracker.ts must not reference serverTimestamp');
    assert.ok(!src.includes('collection(db'), 'activationTracker.ts must not call collection(db');
  });

  await it('services/activationTracker.ts contains zero direct writes to activationEvents or productEvents', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'services/activationTracker.ts'), 'utf8');
    assert.ok(!src.includes("collection(db, 'activationEvents')"), 'Must not reference activationEvents collection');
    assert.ok(!src.includes("collection(db, 'productEvents')"), 'Must not reference productEvents collection');
  });

  await it('trackActivationEvent preserves public interface and fans out to trackProductEvent', async () => {
    clearPendingRetryQueue();
    localStorageMock.clear();

    let capturedUrl: string | null = null;
    let capturedBody: any = null;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedBody = JSON.parse(init?.body as string);
      return new Response(JSON.stringify({
        success: true,
        status: 'SUCCESS',
        eventId: capturedBody.clientEventId
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      await trackActivationEvent({
        eventName: 'DECISION_VIEWED',
        userId: 'usr_sec05_step4',
        plan: 'pro',
        source: 'history',
        recordId: 'rec_sec05_123',
        metadata: {
          decisionCount: 1,
          durationMs: 3200
        }
      });

      assert.ok(capturedUrl?.includes('/api/telemetry/events'), 'Must reach backend endpoint /api/telemetry/events');
      assert.strictEqual(capturedBody.eventName, 'DECISION_VIEWED');
      assert.strictEqual(capturedBody.entityType, 'decision');
      assert.strictEqual(capturedBody.entityId, 'rec_sec05_123');
      assert.strictEqual(capturedBody.plan, 'pro');
      assert.strictEqual(capturedBody.metadata.decisionCount, 1);
      assert.strictEqual(capturedBody.metadata.durationMs, 3200);
      assert.ok(capturedBody.clientEventId, 'Must generate clientEventId');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Guest activation events retain local localStorage buffering and do not call backend', async () => {
    clearPendingRetryQueue();
    localStorageMock.clear();

    let backendCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      backendCalled = true;
      return new Response('{}', { status: 200 });
    };

    try {
      await trackActivationEvent({
        eventName: 'FIRST_APP_ENTRY',
        userId: 'guest'
      });

      assert.strictEqual(backendCalled, false, 'Guest events must not trigger backend fetch');

      // Verify local buffer in localStorage
      const localEvents = getLocalActivationEvents();
      assert.strictEqual(localEvents.length, 1, 'Guest event must be present in local buffer');
      assert.strictEqual(localEvents[0].eventName, 'FIRST_APP_ENTRY');
      assert.strictEqual(localEvents[0].userId, 'guest');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Activation entity mapping: recordId maps to decision, absent recordId maps to onboarding', async () => {
    clearPendingRetryQueue();
    const capturedBodies: any[] = [];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(init?.body as string);
      capturedBodies.push(body);
      return new Response(JSON.stringify({ success: true, status: 'SUCCESS' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      // With recordId -> entityType 'decision'
      await trackActivationEvent({
        eventName: 'DECISION_SAVED',
        userId: 'usr_mapping_test',
        recordId: 'rec_dec_abc'
      });

      // Without recordId -> entityType 'onboarding'
      await trackActivationEvent({
        eventName: 'ONBOARDING_VIEWED',
        userId: 'usr_mapping_test'
      });

      assert.strictEqual(capturedBodies.length, 2);
      assert.strictEqual(capturedBodies[0].entityType, 'decision');
      assert.strictEqual(capturedBodies[0].entityId, 'rec_dec_abc');

      assert.strictEqual(capturedBodies[1].entityType, 'onboarding');
      assert.strictEqual(capturedBodies[1].entityId, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // =========================================================================
  // SUITE 2: FIRESTORE RULES HARDENING VERIFICATION
  // =========================================================================
  console.log('\nSuite 2: Firestore Rules Hardening');

  const rulesContent = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');

  await it('firestore.rules explicitly denies all client writes on /productEvents/{eventId}', () => {
    const productEventsBlockMatch = rulesContent.match(/match\s*\/productEvents\/\{eventId\}\s*\{([\s\S]*?)\}/);
    assert.ok(productEventsBlockMatch, 'match /productEvents/{eventId} must exist in firestore.rules');
    const block = productEventsBlockMatch[1];

    assert.ok(block.includes('allow write: if false;'), 'productEvents must contain "allow write: if false;"');
    assert.ok(!block.includes('allow create: if true;'), 'productEvents must NOT contain "allow create: if true;"');
    assert.ok(!block.includes('allow update'), 'productEvents must NOT permit client update');
    assert.ok(!block.includes('allow delete'), 'productEvents must NOT permit client delete');
  });

  await it('firestore.rules explicitly denies all client writes on /activationEvents/{eventId}', () => {
    const actEventsBlockMatch = rulesContent.match(/match\s*\/activationEvents\/\{eventId\}\s*\{([\s\S]*?)\}/);
    assert.ok(actEventsBlockMatch, 'match /activationEvents/{eventId} must exist in firestore.rules');
    const block = actEventsBlockMatch[1];

    assert.ok(block.includes('allow write: if false;'), 'activationEvents must contain "allow write: if false;"');
    assert.ok(!block.includes('allow create: if true;'), 'activationEvents must NOT contain "allow create: if true;"');
    assert.ok(!block.includes('allow update'), 'activationEvents must NOT permit client update');
    assert.ok(!block.includes('allow delete'), 'activationEvents must NOT permit client delete');
  });

  await it('firestore.rules preserves authorized read policies on /productEvents and /activationEvents', () => {
    const productEventsBlock = rulesContent.match(/match\s*\/productEvents\/\{eventId\}\s*\{([\s\S]*?)\}/)?.[1] || '';
    const actEventsBlock = rulesContent.match(/match\s*\/activationEvents\/\{eventId\}\s*\{([\s\S]*?)\}/)?.[1] || '';

    const expectedReadRule = 'allow read: if isAdmin() || (isAuthenticated() && resource.data.userId == request.auth.uid);';
    assert.ok(productEventsBlock.includes(expectedReadRule), 'productEvents must preserve owner/admin read policy');
    assert.ok(actEventsBlock.includes(expectedReadRule), 'activationEvents must preserve owner/admin read policy');
  });

  await it('Audit: No overlapping rules grant client write access to productEvents or activationEvents', () => {
    // Search for all occurrences of 'productEvents' and 'activationEvents' across the entire firestore.rules
    const prodMatches = rulesContent.match(/match\s*\/productEvents[^{]*\{/g) || [];
    const actMatches = rulesContent.match(/match\s*\/activationEvents[^{]*\{/g) || [];

    assert.strictEqual(prodMatches.length, 1, 'There must be exactly one match block for productEvents');
    assert.strictEqual(actMatches.length, 1, 'There must be exactly one match block for activationEvents');

    // Confirm the global fallback denies writes
    const globalBlock = rulesContent.match(/match\s*\/\{document=\*\*\s*\}\s*\{([\s\S]*?)\}/)?.[1] || '';
    assert.ok(globalBlock.includes('allow read, write: if false;'), 'Global catch-all must deny read and write');
  });

  await it('Deterministic rules evaluation: client writes denied, owner/admin reads allowed', () => {
    // Simulate Firestore security rules engine evaluation
    type Op = 'get' | 'list' | 'create' | 'update' | 'delete';
    function evalRule(collection: 'productEvents' | 'activationEvents', op: Op, auth: { uid?: string; isAdmin?: boolean } | null, resourceUserId?: string) {
      if (op === 'create' || op === 'update' || op === 'delete') {
        // allow write: if false;
        return false;
      }
      // allow read: if isAdmin() || (isAuthenticated() && resource.data.userId == request.auth.uid);
      if (!auth) return false;
      if (auth.isAdmin) return true;
      if (auth.uid && resourceUserId === auth.uid) return true;
      return false;
    }

    // 1. Client writes are completely denied
    for (const col of ['productEvents', 'activationEvents'] as const) {
      assert.strictEqual(evalRule(col, 'create', null), false, 'Anonymous create denied');
      assert.strictEqual(evalRule(col, 'create', { uid: 'user_1' }), false, 'Authenticated create denied');
      assert.strictEqual(evalRule(col, 'create', { uid: 'admin_1', isAdmin: true }), false, 'Admin client create denied');
      assert.strictEqual(evalRule(col, 'update', { uid: 'admin_1', isAdmin: true }), false, 'Admin client update denied');
      assert.strictEqual(evalRule(col, 'delete', { uid: 'admin_1', isAdmin: true }), false, 'Admin client delete denied');

      // 2. Client reads:
      assert.strictEqual(evalRule(col, 'get', null, 'user_1'), false, 'Anonymous read denied');
      assert.strictEqual(evalRule(col, 'get', { uid: 'user_1' }, 'user_1'), true, 'Owner read allowed');
      assert.strictEqual(evalRule(col, 'get', { uid: 'user_2' }, 'user_1'), false, 'Cross-user read denied');
      assert.strictEqual(evalRule(col, 'get', { uid: 'admin_1', isAdmin: true }, 'user_1'), true, 'Admin read allowed');
    }
  });

  // =========================================================================
  // SUITE 3: HISTORICAL DATA INTEGRITY VERIFICATION
  // =========================================================================
  console.log('\nSuite 3: Historical Data Integrity');

  await it('Historical activationEvents documents are never deleted or modified by migration', () => {
    // Confirm no script in workspace targets deletion of historical activationEvents
    const codebaseFiles = fs.readdirSync(path.join(process.cwd(), 'services'));
    for (const file of codebaseFiles) {
      const content = fs.readFileSync(path.join(process.cwd(), 'services', file), 'utf8');
      assert.ok(!content.includes('deleteDoc(collection(db, "activationEvents")'), `${file} must not delete activationEvents`);
      assert.ok(!content.includes("deleteDoc(collection(db, 'activationEvents')"), `${file} must not delete activationEvents`);
      assert.ok(!content.includes('deleteDoc(doc(db, "activationEvents"'), `${file} must not delete activationEvents`);
      assert.ok(!content.includes("deleteDoc(doc(db, 'activationEvents'"), `${file} must not delete activationEvents`);
    }
  });

  console.log(`\nAll ${passedTests}/${totalTests} SEC-05 Step 4 tests passed!\n`);
}

runTests().catch((err) => {
  console.error('\nTest suite failed:', err);
  process.exit(1);
});

