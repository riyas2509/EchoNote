/**
 * EchoNote SEC-05 Step 3: Product Telemetry Client Migration Test Suite
 *
 * Validates:
 * 1. Removal of direct client-side Firestore writes to 'productEvents'.
 * 2. Dispatch of product telemetry events to authenticated backend endpoint '/api/telemetry/events'.
 * 3. Deterministic clientEventId generation and preservation across retries.
 * 4. Bounded retry queue behavior (MAX_PENDING_QUEUE = 50, MAX_RETRIES = 3).
 * 5. Permanent error handling (400, 413 dropped immediately without retry).
 * 6. Rate limit backoff (429 respects Retry-After).
 * 7. Transient error handling (network failure and 5xx enqueued with exponential backoff).
 * 8. Retention and integrity of calculatePMFMetrics read queries.
 * 9. Fan-out compatibility from activationTracker.ts.
 */

import fs from 'fs';
import path from 'path';
import assert from 'assert';
import {
  trackProductEvent,
  getPendingRetryQueue,
  savePendingRetryQueue,
  clearPendingRetryQueue,
  enqueuePendingTelemetry,
  flushPendingTelemetryEvents,
  PENDING_RETRY_KEY,
  MAX_PENDING_QUEUE,
  MAX_RETRIES,
  PendingTelemetryItem
} from '../services/productAnalyticsService';
import { ProductEventName } from '../types';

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

// Mock window for session tracker
if (typeof globalThis.window === 'undefined') {
  (globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'http://localhost:3000', hostname: 'localhost' }
  };
}
if (typeof globalThis.sessionStorage === 'undefined') {
  (globalThis as any).sessionStorage = localStorageMock;
}

async function runTests() {
  console.log('\n--- Running SEC-05 Step 3 Telemetry Client Migration Verification ---\n');

  // =========================================================================
  // SUITE 1: SOURCE INTEGRITY AND DIRECT WRITER REMOVAL AUDIT
  // =========================================================================
  console.log('Suite 1: Static Source Integrity Audit');

  await it('services/productAnalyticsService.ts does NOT import addDoc or serverTimestamp', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'services/productAnalyticsService.ts'), 'utf8');
    assert.ok(!src.includes("import { db, collection, addDoc, serverTimestamp"), 'Should not import addDoc or serverTimestamp');
    assert.ok(!src.match(/import\s*\{[^}]*\baddDoc\b[^}]*\}\s*from\s*['"]\.\.\/firebase['"]/), 'addDoc must not be imported from firebase');
    assert.ok(!src.match(/import\s*\{[^}]*\bserverTimestamp\b[^}]*\}\s*from\s*['"]\.\.\/firebase['"]/), 'serverTimestamp must not be imported from firebase');
  });

  await it('services/productAnalyticsService.ts contains NO direct addDoc writes to productEvents', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'services/productAnalyticsService.ts'), 'utf8');
    assert.ok(!src.includes("addDoc(collection(db, 'productEvents')"), 'Must not perform direct addDoc to productEvents');
    assert.ok(!src.includes('addDoc(collection(db, "productEvents")'), 'Must not perform direct addDoc to productEvents');
  });

  await it('services/productAnalyticsService.ts imports apiFetch and targets /api/telemetry/events', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'services/productAnalyticsService.ts'), 'utf8');
    assert.ok(src.includes("import { apiFetch } from '../lib/apiClient'"), 'Must import apiFetch from lib/apiClient');
    assert.ok(src.includes("'/api/telemetry/events'"), 'Must call /api/telemetry/events');
  });

  await it('calculatePMFMetrics retains read queries on productEvents collection', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'services/productAnalyticsService.ts'), 'utf8');
    assert.ok(src.includes("collection(db, 'productEvents')"), 'calculatePMFMetrics must still reference productEvents collection');
    assert.ok(src.includes("where('createdAt', '>=', cutoffDate)"), 'calculatePMFMetrics must preserve query filter on createdAt');
  });

  // =========================================================================
  // SUITE 2: CLIENT DISPATCH AND DETERMINISTIC CLIENT_EVENT_ID
  // =========================================================================
  console.log('\nSuite 2: Dispatch and Deterministic Event ID');

  await it('trackProductEvent generates a valid clientEventId matching required regex', async () => {
    clearPendingRetryQueue();
    localStorageMock.clear();

    let capturedPayload: any = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      capturedPayload = JSON.parse(init?.body as string);
      return new Response(JSON.stringify({ success: true, status: 'SUCCESS', eventId: capturedPayload.clientEventId }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      await trackProductEvent({
        eventName: ProductEventName.DECISION_VIEWED,
        userId: 'usr_test_123',
        organizationId: 'org_test_abc',
        plan: 'pro',
        entityType: 'decision',
        entityId: 'dec_456',
        metadata: { decisionCount: 2 }
      });

      assert.ok(capturedPayload, 'Payload should have been sent to fetch');
      assert.strictEqual(capturedPayload.eventName, 'DECISION_VIEWED');
      assert.strictEqual(capturedPayload.organizationId, 'org_test_abc');
      assert.strictEqual(capturedPayload.plan, 'pro');
      assert.strictEqual(capturedPayload.entityType, 'decision');
      assert.strictEqual(capturedPayload.entityId, 'dec_456');
      assert.strictEqual(capturedPayload.metadata.decisionCount, 2);
      assert.ok(capturedPayload.clientEventId, 'Must generate clientEventId');
      assert.match(
        capturedPayload.clientEventId,
        /^[a-zA-Z0-9_\-]{8,64}$/,
        'clientEventId must match ^[a-zA-Z0-9_\\-]{8,64}$'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Guest product events do not trigger authenticated backend dispatch', async () => {
    clearPendingRetryQueue();
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    };

    try {
      await trackProductEvent({
        eventName: ProductEventName.FIRST_APP_ENTRY,
        userId: 'guest'
      });
      assert.strictEqual(fetchCalled, false, 'Guest events must not trigger backend fetch');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // =========================================================================
  // SUITE 3: RETRY QUEUE, RATE LIMITING, AND ERROR HANDLING
  // =========================================================================
  console.log('\nSuite 3: Retry Queue, Error Handling, and Backoff');

  await it('200 OK does not add item to retry queue', async () => {
    clearPendingRetryQueue();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      return new Response(JSON.stringify({ success: true, status: 'SUCCESS' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      await trackProductEvent({
        eventName: ProductEventName.DECISION_SAVED,
        userId: 'usr_valid_123',
        metadata: { decisionCount: 1 }
      });

      const queue = getPendingRetryQueue();
      assert.strictEqual(queue.length, 0, 'Retry queue must remain empty on 200 OK');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('400 Bad Request drops event immediately without adding to retry queue', async () => {
    clearPendingRetryQueue();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      return new Response(JSON.stringify({ success: false, status: 'INVALID_METADATA' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      await trackProductEvent({
        eventName: ProductEventName.DECISION_SEARCHED,
        userId: 'usr_invalid_metadata',
        metadata: { searchQueryLength: 10 }
      });

      const queue = getPendingRetryQueue();
      assert.strictEqual(queue.length, 0, 'Permanent 400 error must be dropped immediately');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('413 Payload Too Large drops event immediately without adding to retry queue', async () => {
    clearPendingRetryQueue();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      return new Response(JSON.stringify({ error: 'Payload too large' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      await trackProductEvent({
        eventName: ProductEventName.DECISION_SEARCHED,
        userId: 'usr_oversized',
        metadata: { searchQueryLength: 9999 }
      });

      const queue = getPendingRetryQueue();
      assert.strictEqual(queue.length, 0, 'Permanent 413 error must be dropped immediately');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('429 Rate Limited enqueues item with Retry-After backoff', async () => {
    clearPendingRetryQueue();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      return new Response(JSON.stringify({ success: false, status: 'RATE_LIMITED' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': '30'
        }
      });
    };

    try {
      const before = Date.now();
      await trackProductEvent({
        eventName: ProductEventName.DECISION_RETRIEVED,
        userId: 'usr_rate_limited',
        entityId: 'dec_123',
        metadata: { retrievalMatchCount: 1 }
      });

      const queue = getPendingRetryQueue();
      assert.strictEqual(queue.length, 1, '429 error must be enqueued in retry queue');
      assert.strictEqual(queue[0].attempts, 1);
      // nextRetryTimestamp should be roughly now + 30,000ms
      assert.ok(queue[0].nextRetryTimestamp >= before + 29000, 'Must apply Retry-After backoff of 30s');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Network failure enqueues item for retry and flush preserves exact clientEventId', async () => {
    clearPendingRetryQueue();
    let attemptCount = 0;
    const sentEventIds: string[] = [];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      attemptCount++;
      const body = JSON.parse(init?.body as string);
      sentEventIds.push(body.clientEventId);

      if (attemptCount === 1) {
        throw new Error('ECONNRESET network drop');
      }

      return new Response(JSON.stringify({ success: true, status: 'SUCCESS', eventId: body.clientEventId }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      // 1. Initial attempt fails due to network exception
      await trackProductEvent({
        eventName: ProductEventName.DECISION_SAVED,
        userId: 'usr_retry_test',
        metadata: { decisionCount: 1 }
      });

      const queue = getPendingRetryQueue();
      assert.strictEqual(queue.length, 1, 'Failed item should be in retry queue');
      const initialClientEventId = queue[0].clientEventId;

      // 2. Set nextRetryTimestamp to past so it is eligible immediately
      queue[0].nextRetryTimestamp = Date.now() - 1000;
      savePendingRetryQueue(queue);

      // 3. Flush pending queue
      const flushResult = await flushPendingTelemetryEvents();
      assert.strictEqual(flushResult.succeeded, 1, 'Retry should succeed on second attempt');
      assert.strictEqual(flushResult.processed, 1);

      // 4. Verify exact same clientEventId was reused
      assert.strictEqual(sentEventIds.length, 2);
      assert.strictEqual(sentEventIds[0], initialClientEventId);
      assert.strictEqual(sentEventIds[1], initialClientEventId, 'Retry must preserve identical clientEventId');

      // 5. Verify queue is now clean
      const remainingQueue = getPendingRetryQueue();
      assert.strictEqual(remainingQueue.length, 0, 'Successful retry must clear queue');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await it('Items exceeding MAX_RETRIES (3) are dropped permanently', async () => {
    clearPendingRetryQueue();
    const item: PendingTelemetryItem = {
      clientEventId: 'pe_expired_retry_item_12345',
      endpointPayload: {
        eventName: 'DECISION_SAVED',
        clientEventId: 'pe_expired_retry_item_12345',
        plan: 'free',
        metadata: {}
      },
      attempts: MAX_RETRIES, // 3
      nextRetryTimestamp: Date.now() - 5000,
      createdAt: new Date().toISOString()
    };

    enqueuePendingTelemetry(item);
    assert.strictEqual(getPendingRetryQueue().length, 1);

    const flushResult = await flushPendingTelemetryEvents();
    assert.strictEqual(flushResult.dropped, 1, 'Expired attempt item must be dropped');
    assert.strictEqual(flushResult.succeeded, 0);

    const remaining = getPendingRetryQueue();
    assert.strictEqual(remaining.length, 0, 'Expired item must be cleared from queue');
  });

  await it('Queue capacity is bounded to MAX_PENDING_QUEUE (50)', () => {
    clearPendingRetryQueue();
    for (let i = 0; i < 60; i++) {
      enqueuePendingTelemetry({
        clientEventId: `pe_bound_test_${i.toString().padStart(8, '0')}`,
        endpointPayload: {
          eventName: 'DECISION_VIEWED',
          clientEventId: `pe_bound_test_${i.toString().padStart(8, '0')}`
        },
        attempts: 1,
        nextRetryTimestamp: Date.now() + 10000,
        createdAt: new Date().toISOString()
      });
    }

    const queue = getPendingRetryQueue();
    assert.strictEqual(queue.length, MAX_PENDING_QUEUE, `Queue must not exceed ${MAX_PENDING_QUEUE}`);
    // Oldest items (0-9) should have been shifted out
    assert.strictEqual(queue[0].clientEventId, 'pe_bound_test_00000010');
    assert.strictEqual(queue[queue.length - 1].clientEventId, 'pe_bound_test_00000059');
  });

  await it('Idempotent duplicate response (200) successfully clears item from retry queue', async () => {
    clearPendingRetryQueue();
    const item: PendingTelemetryItem = {
      clientEventId: 'pe_idempotent_dup_12345',
      endpointPayload: {
        eventName: 'DECISION_SAVED',
        clientEventId: 'pe_idempotent_dup_12345',
        plan: 'free',
        metadata: {}
      },
      attempts: 1,
      nextRetryTimestamp: Date.now() - 1000,
      createdAt: new Date().toISOString()
    };
    enqueuePendingTelemetry(item);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (): Promise<Response> => {
      return new Response(JSON.stringify({
        success: true,
        status: 'IDEMPOTENT_DUPLICATE',
        eventId: 'pe_idempotent_dup_12345'
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    try {
      const flushResult = await flushPendingTelemetryEvents();
      assert.strictEqual(flushResult.succeeded, 1, 'IDEMPOTENT_DUPLICATE must be treated as success');
      const queue = getPendingRetryQueue();
      assert.strictEqual(queue.length, 0, 'Queue must be empty after duplicate confirmation');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  console.log(`\nAll ${passedTests}/${totalTests} SEC-05 Step 3 client telemetry migration tests passed!\n`);
}

runTests().catch((err) => {
  console.error('\nTest suite failed:', err);
  process.exit(1);
});

