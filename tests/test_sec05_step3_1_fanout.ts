/**
 * EchoNote SEC-05 Step 3.1: Activation Tracker Fan-Out Integration Test
 *
 * Validates the complete path:
 * 1. trackActivationEvent() in services/activationTracker.ts fans out to trackProductEvent().
 * 2. The event is dispatched to POST /api/telemetry/events via apiFetch.
 * 3. Event name, entity mapping, and supported metadata survive the dispatch intact.
 * 4. Deterministic clientEventId is generated.
 * 5. Guest activation events do not trigger backend telemetry dispatch.
 * 6. Neither activationTracker.ts nor productAnalyticsService.ts contains direct addDoc writes to productEvents.
 */

import fs from 'fs';
import path from 'path';
import assert from 'assert';
import { trackActivationEvent } from '../services/activationTracker';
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
  console.log('\n--- Running SEC-05 Step 3.1 Activation Tracker Fan-Out Tests ---\n');

  await it('trackActivationEvent fans out to trackProductEvent and reaches POST /api/telemetry/events', async () => {
    clearPendingRetryQueue();
    localStorageMock.clear();

    let capturedUrl: string | null = null;
    let capturedMethod: string | null = null;
    let capturedBody: any = null;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedMethod = init?.method || 'GET';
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
        eventName: 'INTELLIGENCE_ANALYSIS_COMPLETED',
        userId: 'usr_fanout_99',
        plan: 'enterprise',
        source: 'live',
        recordId: 'rec_decision_101',
        metadata: {
          decisionCount: 3,
          durationMs: 4500,
          step: 'synthesis'
        }
      });

      assert.ok(capturedUrl, 'Fetch must have been called');
      assert.ok(capturedUrl.includes('/api/telemetry/events'), 'Target endpoint must be /api/telemetry/events');
      assert.strictEqual(capturedMethod, 'POST', 'HTTP method must be POST');
      assert.ok(capturedBody, 'Request body must be parsed');

      // Verify event name and payload preservation
      assert.strictEqual(capturedBody.eventName, 'INTELLIGENCE_ANALYSIS_COMPLETED');
      assert.strictEqual(capturedBody.entityType, 'decision');
      assert.strictEqual(capturedBody.entityId, 'rec_decision_101');
      assert.strictEqual(capturedBody.plan, 'enterprise');
      assert.strictEqual(capturedBody.source, 'live');

      // Verify metadata preservation
      assert.strictEqual(capturedBody.metadata.decisionCount, 3);
      assert.strictEqual(capturedBody.metadata.durationMs, 4500);
      assert.strictEqual(capturedBody.metadata.step, 'synthesis');

      // Verify clientEventId
      assert.ok(capturedBody.clientEventId, 'Must generate clientEventId');
      assert.match(
        capturedBody.clientEventId,
        /^[a-zA-Z0-9_\-]{8,64}$/,
        'clientEventId must conform to required regex'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Guest activation events do not trigger backend telemetry dispatch', async () => {
    clearPendingRetryQueue();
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

      assert.strictEqual(backendCalled, false, 'Guest activation events must not call backend');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Neither activationTracker.ts nor productAnalyticsService.ts writes directly to productEvents', () => {
    const actSrc = fs.readFileSync(path.join(process.cwd(), 'services/activationTracker.ts'), 'utf8');
    const prodSrc = fs.readFileSync(path.join(process.cwd(), 'services/productAnalyticsService.ts'), 'utf8');

    assert.ok(!actSrc.includes("collection(db, 'productEvents')"), 'activationTracker.ts must not reference productEvents collection');
    assert.ok(!prodSrc.includes("addDoc(collection(db, 'productEvents')"), 'productAnalyticsService.ts must not call addDoc on productEvents');
    assert.ok(!prodSrc.includes('addDoc(collection(db, "productEvents")'), 'productAnalyticsService.ts must not call addDoc on productEvents');
  });

  console.log(`\nAll ${passedTests}/${totalTests} SEC-05 Step 3.1 fan-out tests passed!\n`);
}

runTests().catch((err) => {
  console.error('\nTest suite failed:', err);
  process.exit(1);
});

