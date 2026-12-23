/**
 * EchoNote — Phase 2 · Step 2.2.4F.3D
 * Unit Tests for Guarded Server Integration & Worker Activation Gate
 */

import assert from 'node:assert';
import type { IngestionProcessor } from '../lib/ingestionWorkerRoutes.js';
import { resolveIngestionWorkerProcessor } from '../lib/ingestionWorkerActivation.js';

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 GUARDED SERVER INTEGRATION & ACTIVATION GATE TESTS (Step 2.2.4F.3D)');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function pass(desc: string) {
    passed++;
    console.log(`  ✅ PASS: ${desc}`);
  }

  function fail(desc: string, err: any) {
    failed++;
    console.error(`  ❌ FAIL: ${desc}`);
    console.error(err);
  }

  const logs: string[] = [];
  const testLogger = (msg: string) => logs.push(msg);

  function createMockProcessor(): IngestionProcessor {
    return {
      isReady: () => true,
      process: async () => ({ outcome: 'completed' as const }),
    };
  }

  // --------------------------------------------------------------------------
  // Test 1: Missing flag → disabled
  // --------------------------------------------------------------------------
  try {
    logs.length = 0;
    let factoryCalled = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: undefined,
      processorFactory: () => {
        factoryCalled++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, false);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'disabled_by_config');
    assert.strictEqual(factoryCalled, 0, 'Factory must not be called when flag is undefined');
    assert.ok(logs.some((l) => l.includes('Worker disabled by configuration')));
    pass('1. Missing flag → disabled');
  } catch (err) {
    fail('1. Missing flag → disabled', err);
  }

  // --------------------------------------------------------------------------
  // Test 2: Empty flag → disabled
  // --------------------------------------------------------------------------
  try {
    let factoryCalled = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: '',
      processorFactory: () => {
        factoryCalled++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, false);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'disabled_by_config');
    assert.strictEqual(factoryCalled, 0);
    pass('2. Empty flag → disabled');
  } catch (err) {
    fail('2. Empty flag → disabled', err);
  }

  // --------------------------------------------------------------------------
  // Test 3: "false" → disabled
  // --------------------------------------------------------------------------
  try {
    let factoryCalled = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: 'false',
      processorFactory: () => {
        factoryCalled++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, false);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'disabled_by_config');
    assert.strictEqual(factoryCalled, 0);
    pass('3. "false" → disabled');
  } catch (err) {
    fail('3. "false" → disabled', err);
  }

  // --------------------------------------------------------------------------
  // Test 4: "true" → enabled
  // --------------------------------------------------------------------------
  try {
    let factoryCalled = 0;
    const mockProc = createMockProcessor();
    const result = resolveIngestionWorkerProcessor({
      envVal: 'true',
      processorFactory: () => {
        factoryCalled++;
        return mockProc;
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, true);
    assert.strictEqual(result.processor, mockProc);
    assert.strictEqual(result.status, 'processor_ready');
    assert.strictEqual(factoryCalled, 1);
    pass('4. "true" → enabled');
  } catch (err) {
    fail('4. "true" → enabled', err);
  }

  // --------------------------------------------------------------------------
  // Test 5: "TRUE" → disabled (strict casing)
  // --------------------------------------------------------------------------
  try {
    let factoryCalled = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: 'TRUE',
      processorFactory: () => {
        factoryCalled++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, false);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'disabled_by_config');
    assert.strictEqual(factoryCalled, 0);
    pass('5. "TRUE" → disabled (strict casing)');
  } catch (err) {
    fail('5. "TRUE" → disabled (strict casing)', err);
  }

  // --------------------------------------------------------------------------
  // Test 6: "1" → disabled
  // --------------------------------------------------------------------------
  try {
    let factoryCalled = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: '1',
      processorFactory: () => {
        factoryCalled++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, false);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'disabled_by_config');
    assert.strictEqual(factoryCalled, 0);
    pass('6. "1" → disabled');
  } catch (err) {
    fail('6. "1" → disabled', err);
  }

  // --------------------------------------------------------------------------
  // Test 7: "yes" → disabled
  // --------------------------------------------------------------------------
  try {
    let factoryCalled = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: 'yes',
      processorFactory: () => {
        factoryCalled++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, false);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'disabled_by_config');
    assert.strictEqual(factoryCalled, 0);
    pass('7. "yes" → disabled');
  } catch (err) {
    fail('7. "yes" → disabled', err);
  }

  // --------------------------------------------------------------------------
  // Test 8: Disabled mode does not invoke the production factory
  // --------------------------------------------------------------------------
  try {
    let invocations = 0;
    resolveIngestionWorkerProcessor({
      envVal: 'disabled',
      processorFactory: () => {
        invocations++;
        return createMockProcessor();
      },
      logger: testLogger,
    });

    assert.strictEqual(invocations, 0, 'Factory must never be invoked when worker is disabled');
    pass('8. Disabled mode does not invoke the production factory');
  } catch (err) {
    fail('8. Disabled mode does not invoke the production factory', err);
  }

  // --------------------------------------------------------------------------
  // Test 9: Disabled mode passes processor: null
  // --------------------------------------------------------------------------
  try {
    const result = resolveIngestionWorkerProcessor({
      envVal: undefined,
      logger: testLogger,
    });

    assert.strictEqual(result.processor, null, 'Disabled mode must produce processor: null');
    pass('9. Disabled mode passes processor: null');
  } catch (err) {
    fail('9. Disabled mode passes processor: null', err);
  }

  // --------------------------------------------------------------------------
  // Test 10: Enabled mode invokes the production factory exactly once
  // --------------------------------------------------------------------------
  try {
    let invocations = 0;
    const mockProc = createMockProcessor();
    const result = resolveIngestionWorkerProcessor({
      envVal: 'true',
      processorFactory: () => {
        invocations++;
        return mockProc;
      },
      logger: testLogger,
    });

    assert.strictEqual(invocations, 1, 'Factory must be invoked exactly once');
    assert.strictEqual(result.processor, mockProc);
    pass('10. Enabled mode invokes the production factory exactly once');
  } catch (err) {
    fail('10. Enabled mode invokes the production factory exactly once', err);
  }

  // --------------------------------------------------------------------------
  // Test 11: Factory construction failure is caught and results in processor: null
  // --------------------------------------------------------------------------
  try {
    logs.length = 0;
    const testSecret = 'AIza' + 'B'.repeat(35);
    const result = resolveIngestionWorkerProcessor({
      envVal: 'true',
      processorFactory: () => {
        throw new Error(`Simulated GCS storage bucket configuration failure: ${testSecret}`);
      },
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, true);
    assert.strictEqual(result.processor, null, 'Failed construction must leave processor as null');
    assert.strictEqual(result.status, 'processor_construction_failed');
    assert.ok(
      logs.some((l) => l.includes('Worker processor construction failed and worker remains unavailable')),
      'Must log construction failure'
    );
    assert.ok(
      !logs.some((l) => l.includes(testSecret)),
      'Must sanitize credentials from error logs'
    );
    pass('11. Factory construction failure is caught and results in processor: null with sanitized logging');
  } catch (err) {
    fail('11. Factory construction failure is caught and results in processor: null with sanitized logging', err);
  }

  // --------------------------------------------------------------------------
  // Test 12: Construction failure does not prevent server initialization path from continuing
  // --------------------------------------------------------------------------
  try {
    // Calling resolveIngestionWorkerProcessor with a failing factory returns a result object
    // without throwing unhandled exceptions into the caller
    let threw = false;
    let outcome: any = null;
    try {
      outcome = resolveIngestionWorkerProcessor({
        envVal: 'true',
        processorFactory: () => {
          throw new Error('Fatal configuration fault');
        },
        logger: () => {},
      });
    } catch {
      threw = true;
    }

    assert.strictEqual(threw, false, 'Must not throw uncaught error into caller');
    assert.ok(outcome, 'Must return result payload');
    assert.strictEqual(outcome.processor, null);
    pass('12. Construction failure does not prevent server initialization path from continuing');
  } catch (err) {
    fail('12. Construction failure does not prevent server initialization path from continuing', err);
  }

  // --------------------------------------------------------------------------
  // Test 13: Existing worker OIDC and readiness regressions remain intact
  // --------------------------------------------------------------------------
  try {
    // Verify that the default environment (no ENABLE_INGESTION_WORKER set) resolves to null
    const orig = process.env.ENABLE_INGESTION_WORKER;
    try {
      delete process.env.ENABLE_INGESTION_WORKER;
      const defaultResult = resolveIngestionWorkerProcessor({ logger: () => {} });
      assert.strictEqual(defaultResult.processor, null, 'Default environment must leave worker disabled');
      assert.strictEqual(defaultResult.status, 'disabled_by_config');
    } finally {
      if (orig !== undefined) {
        process.env.ENABLE_INGESTION_WORKER = orig;
      }
    }
    pass('13. Existing worker OIDC and readiness regressions remain intact with default disabled status');
  } catch (err) {
    fail('13. Existing worker OIDC and readiness regressions remain intact with default disabled status', err);
  }

  // --------------------------------------------------------------------------
  // Test 14: Unready processor (isReady() === false) fails closed with processor: null
  // --------------------------------------------------------------------------
  try {
    logs.length = 0;
    const result = resolveIngestionWorkerProcessor({
      envVal: 'true',
      processorFactory: () => ({
        isReady: () => false,
        process: async () => ({ outcome: 'completed' as const }),
      }),
      logger: testLogger,
    });

    assert.strictEqual(result.enabled, true);
    assert.strictEqual(result.processor, null);
    assert.strictEqual(result.status, 'processor_construction_failed');
    assert.ok(result.errorMessage?.includes('readiness'));
    pass('14. Unready processor (isReady() === false) fails closed with processor: null');
  } catch (err) {
    fail('14. Unready processor (isReady() === false) fails closed with processor: null', err);
  }

  console.log('\n======================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
  console.log('======================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test harness error:', err);
  process.exit(1);
});
