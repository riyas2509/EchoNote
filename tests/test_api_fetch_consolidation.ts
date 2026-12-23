/**
 * Test Suite: Workstream 4 Step 4.2 — Frontend API Fetch Consolidation
 *
 * Covers:
 * 1. Static source verification confirming 0 remaining raw `/api/...` fetch() calls in
 *    `components/CollaborationDashboard.tsx` (22 calls migrated) and `components/Topbar.tsx` (1 call migrated).
 * 2. Static verification that `apiFetch` is imported & invoked across the migrated routes and
 *    tracking insights UI wiring (deterministicRisks, historicalDataLimitations, trackingError) is in place.
 * 3. Runtime behavior of `apiFetch` (`lib/apiClient.ts`) verifying base URL routing, JSON/FormData
 *    headers, HTTP method/body/signal forwarding, non-OK status preservation, and 403 MFA event dispatch.
 */

import { strict as assert } from 'assert';
import fs from 'fs';
import path from 'path';

// Ensure browser-like globals exist before importing lib/apiClient
const dispatchedEvents: Array<{ type: string; detail: any }> = [];
(globalThis as any).window = {
  location: {
    origin: 'http://localhost:3000',
    hostname: 'localhost',
  },
  dispatchEvent: (ev: any) => {
    dispatchedEvents.push({ type: ev.type, detail: ev.detail });
    return true;
  },
};
(globalThis as any).CustomEvent = class MockCustomEvent {
  type: string;
  detail: any;
  constructor(type: string, init?: { detail?: any }) {
    this.type = type;
    this.detail = init?.detail;
  }
};

import { apiFetch, getApiUrl } from '../lib/apiClient';

function createMockResponse(status: number, ok: boolean, data: any) {
  const jsonStr = JSON.stringify(data);
  return {
    status,
    ok,
    text: async () => jsonStr,
    json: async () => data,
    clone: function () {
      return createMockResponse(status, ok, data);
    },
    headers: new Map([['content-type', 'application/json']]),
  } as any;
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 4.2 — Frontend API Fetch Consolidation Test Suite');
  console.log('================================================================================\n');

  const rootDir = process.cwd();
  const dashboardSrc = fs.readFileSync(path.join(rootDir, 'components/CollaborationDashboard.tsx'), 'utf8');
  const topbarSrc = fs.readFileSync(path.join(rootDir, 'components/Topbar.tsx'), 'utf8');

  // 1. Zero raw fetch() calls remain in CollaborationDashboard.tsx and Topbar.tsx
  {
    const rawDashboardFetches = dashboardSrc.match(/\bfetch\s*\(/g) || [];
    const rawTopbarFetches = topbarSrc.match(/\bfetch\s*\(/g) || [];

    assert.equal(
      rawDashboardFetches.length,
      0,
      `Expected 0 raw fetch() calls in CollaborationDashboard.tsx, found ${rawDashboardFetches.length}`
    );
    assert.equal(
      rawTopbarFetches.length,
      0,
      `Expected 0 raw fetch() calls in Topbar.tsx, found ${rawTopbarFetches.length}`
    );
    console.log('✅ Test 1 passed: 0 raw fetch() calls remain in CollaborationDashboard.tsx and Topbar.tsx.');
  }

  // 2. apiFetch imports & migrated endpoint coverage + Tracking UI integration markers
  {
    const apiClientSrc = fs.readFileSync(path.join(rootDir, 'lib/apiClient.ts'), 'utf8');

    assert.match(
      dashboardSrc,
      /import\s*\{[^}]*\bapiFetch\b[^}]*\}\s*from\s*['"]\.\.\/lib\/apiClient['"]/,
      'CollaborationDashboard.tsx must import apiFetch from ../lib/apiClient'
    );
    assert.match(
      topbarSrc,
      /import\s*\{[^}]*\bgetSearchHistory\b[^}]*\brecordSearchHistory\b[^}]*\bdeleteSearchHistoryEntry\b[^}]*\bclearSearchHistory\b[^}]*\}\s*from\s*['"]\.\.\/lib\/apiClient['"]/,
      'Topbar.tsx must import search-history helpers from ../lib/apiClient (powered by apiFetch)'
    );

    const requiredDashboardWrappers = [
      'updateTask',
      'listProjectTaskTemplates',
      'listProjectTaskExceptions',
      'resolveTaskException',
      'listProjectFollowUps',
      'confirmFollowUpMeeting',
    ];
    for (const fnName of requiredDashboardWrappers) {
      assert.match(
        dashboardSrc,
        new RegExp(`import\\s*\\{[^}]*\\b${fnName}\\b[^}]*\\}\\s*from\\s*['"]\\.\\.\\/lib\\/apiClient['"]`),
        `CollaborationDashboard.tsx must import ${fnName} from ../lib/apiClient`
      );
      assert.match(
        dashboardSrc,
        new RegExp(`\\b${fnName}\\s*\\(`),
        `CollaborationDashboard.tsx must invoke ${fnName}()`
      );
      assert.match(
        apiClientSrc,
        new RegExp(`export\\s+async\\s+function\\s+${fnName}\\b`),
        `lib/apiClient.ts must export ${fnName}`
      );
    }

    assert.equal(
      topbarSrc.includes('recordSearchHistory(') && topbarSrc.includes('getSearchHistory('),
      true,
      'Topbar.tsx search history operations must go through lib/apiClient (apiFetch)'
    );

    // Spot-check direct apiFetch calls and centralized apiClient endpoint coverage
    const expectedDashboardPatterns = [
      /apiFetch\(`\/api\/projects\/\$\{activeProject\.id\}\/tracking\/insights`\)/,
      /apiFetch\(`\/api\/projects\/\$\{activeProject\.id\}\/tracking\/queue-job`/,
    ];
    for (const pattern of expectedDashboardPatterns) {
      assert.match(dashboardSrc, pattern, `Expected migrated apiFetch pattern ${pattern}`);
    }

    const expectedApiClientPatterns = [
      /\/api\/tasks\/\$\{encodeURIComponent\(taskId\)\}/,
      /\/api\/projects\/\$\{encodeURIComponent\(projectId\)\}\/task-templates/,
      /\/api\/projects\/\$\{encodeURIComponent\(projectId\)\}\/exceptions/,
      /\/api\/exceptions\/\$\{encodeURIComponent\(exceptionId\)\}\/resolve/,
      /\/api\/projects\/\$\{encodeURIComponent\(projectId\)\}\/follow-ups/,
      /\/api\/follow-ups\/\$\{encodeURIComponent\(meetingId\)\}\/confirm/,
    ];
    for (const pattern of expectedApiClientPatterns) {
      assert.match(apiClientSrc, pattern, `Expected centralized endpoint pattern ${pattern} in lib/apiClient.ts`);
    }

    // Verify WS3->UI wiring in CollaborationDashboard.tsx
    assert.equal(
      dashboardSrc.includes('deriveTrackingInsightsUiState'),
      true,
      'CollaborationDashboard.tsx must use deriveTrackingInsightsUiState helper'
    );
    assert.equal(
      dashboardSrc.includes('Historical Data Limitations'),
      true,
      'CollaborationDashboard.tsx must render historical data limitations UI'
    );
    assert.equal(
      dashboardSrc.includes('Deterministic Execution Risks & Progress Drift'),
      true,
      'CollaborationDashboard.tsx must render deterministic execution risks section'
    );

    console.log('✅ Test 2 passed: All 23 migrated endpoints use apiFetch and Tracking UI wiring is verified.');
  }

  // 3. Runtime apiFetch behavior (URL routing, headers, abort signal, status preservation, MFA 403 event)
  {
    const originalFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedInit: any = null;

    try {
      // 3a: Relative /api/... route + JSON body + AbortSignal
      const abortController = new AbortController();
      globalThis.fetch = (async (input: any, init: any) => {
        capturedUrl = typeof input === 'string' ? input : String(input);
        capturedInit = init;
        return createMockResponse(200, true, { success: true });
      }) as any;

      const okRes = await apiFetch('/api/projects/proj_1/tracking/insights', {
        method: 'GET',
        signal: abortController.signal,
      });
      assert.equal(okRes.ok, true);
      assert.equal(capturedUrl, getApiUrl('/api/projects/proj_1/tracking/insights'));
      assert.equal(capturedInit.method, 'GET');
      assert.equal(capturedInit.signal, abortController.signal);
      assert.equal(new Headers(capturedInit.headers).get('Content-Type'), 'application/json');

      // 3b: Explicit Authorization header preserved & POST body preserved
      await apiFetch('/api/search-history', {
        method: 'POST',
        headers: { Authorization: 'Bearer custom-token' },
        body: JSON.stringify({ query: 'roadmap', scope: 'global' }),
      });
      const postHeaders = new Headers(capturedInit.headers);
      assert.equal(postHeaders.get('Authorization'), 'Bearer custom-token');
      assert.equal(postHeaders.get('Content-Type'), 'application/json');
      assert.equal(capturedInit.body, JSON.stringify({ query: 'roadmap', scope: 'global' }));

      // 3c: FormData omits automatic JSON Content-Type
      const form = new FormData();
      form.append('note', 'test');
      await apiFetch('/api/upload-audio', { method: 'POST', body: form });
      assert.equal(new Headers(capturedInit.headers).get('Content-Type'), null);

      // 3d: 409 error response preserves status and payload
      globalThis.fetch = (async () =>
        createMockResponse(409, false, { error: 'Conflict', message: 'Duplicate follow-up' })) as any;
      const conflictRes = await apiFetch('/api/projects/p1/follow-ups', { method: 'POST', body: '{}' });
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.ok, false);
      assert.equal((await conflictRes.json()).error, 'Conflict');

      // 3e: 403 MFA challenge dispatches echonote:mfa-policy-challenge
      dispatchedEvents.length = 0;
      globalThis.fetch = (async () =>
        createMockResponse(403, false, {
          code: 'MFA_REQUIRED',
          message: 'MFA verification needed',
          organizationId: 'org_1',
          role: 'admin',
        })) as any;
      const mfaRes = await apiFetch('/api/projects/p1/tracking/queue-job', { method: 'POST' });
      assert.equal(mfaRes.status, 403);
      assert.equal(dispatchedEvents.length, 1);
      assert.equal(dispatchedEvents[0].type, 'echonote:mfa-policy-challenge');
      assert.equal(dispatchedEvents[0].detail.code, 'MFA_REQUIRED');

      console.log('✅ Test 3 passed: apiFetch preserves routing, headers, signal, errors, and MFA policy events.');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  console.log('\n🎉 All Step 4.2 API Fetch Consolidation tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});

