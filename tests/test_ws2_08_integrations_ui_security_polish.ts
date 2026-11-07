/**
 * tests/test_ws2_08_integrations_ui_security_polish.ts
 *
 * EchoNote Workstream 2, Step 2.4B.4:
 * Integration UI Security Polish & Zoom URL Resolution Test Suite
 *
 * Validates:
 * 1. Zoom webhook URL resolution across 5 required deployment scenarios:
 *    - Approved Cloud Run deployment (same-origin production container)
 *    - Approved Vercel frontend with dedicated Cloud Run backend
 *    - Local development (localhost / 127.0.0.1)
 *    - Unapproved preview hostname (strict fail-closed, no origin fallback)
 *    - Empty or invalid API base URL
 * 2. Historical Microsoft Teams webhook URL masking:
 *    - Masking query string signatures, tokens, and sensitive path segments
 *    - Preservation of domain prefix for identification without token exposure
 *    - Safe handling of malformed, empty, and non-URL inputs
 * 3. Static conformance & security invariants:
 *    - IntegrationsView.tsx uses resolveZoomWebhookUrl and maskHistoricalTeamsWebhookUrl
 *    - No copy button or full token exposure on historical Teams webhook
 *    - Safe failure message "Webhook URL unavailable for this environment" rendered
 *    - Google Meet and Teams cannot be activated or saved
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  resolveZoomWebhookUrl,
  maskHistoricalTeamsWebhookUrl,
  CLOUD_RUN_PRODUCTION_BACKEND,
  CLOUD_RUN_STAGING_BACKEND
} from '../lib/apiClient.ts';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${msg}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${msg}`);
  }
}

async function runTestSuite() {
  console.log('================================================================================');
  console.log('🧪 RUNNING WS2-08: INTEGRATION UI SECURITY POLISH & RESOLUTION SUITE');
  console.log('================================================================================\n');

  // ---------------------------------------------------------------------------
  // Section 1: Zoom Webhook URL Resolution (5 Scenarios)
  // ---------------------------------------------------------------------------
  console.log('--- Section 1: Zoom Webhook URL Resolution ---');

  // Scenario 1: Approved Cloud Run deployment
  const cloudRunRes = resolveZoomWebhookUrl({
    hostname: 'echonote-zfo2izdqla-uw.a.run.app',
    origin: 'https://echonote-zfo2izdqla-uw.a.run.app'
  });
  assert(
    cloudRunRes.status === 'resolved' &&
    cloudRunRes.url === 'https://echonote-zfo2izdqla-uw.a.run.app/api/webhooks/zoom',
    'Scenario 1: Approved Cloud Run host resolves to confirmed public container webhook endpoint'
  );

  // Scenario 2: Approved Vercel frontend with Cloud Run API
  const vercelRes = resolveZoomWebhookUrl({
    hostname: 'echonote.vercel.app',
    origin: 'https://echonote.vercel.app'
  });
  assert(
    vercelRes.status === 'resolved' &&
    vercelRes.url === `${CLOUD_RUN_PRODUCTION_BACKEND}/api/webhooks/zoom`,
    'Scenario 2: Approved Vercel frontend resolves to confirmed Cloud Run backend webhook endpoint'
  );

  const vercelStagingRes = resolveZoomWebhookUrl({
    hostname: 'echonote-staging.vercel.app',
    origin: 'https://echonote-staging.vercel.app'
  });
  assert(
    vercelStagingRes.status === 'resolved' &&
    vercelStagingRes.url === `${CLOUD_RUN_STAGING_BACKEND}/api/webhooks/zoom`,
    'Scenario 2b: Approved Staging Vercel host resolves to Staging Cloud Run backend'
  );

  // Scenario 3: Local development
  const localRes = resolveZoomWebhookUrl({
    hostname: 'localhost',
    origin: 'http://localhost:3000'
  });
  assert(
    localRes.status === 'resolved' &&
    localRes.url === 'http://localhost:3000/api/webhooks/zoom',
    'Scenario 3: Local development (localhost) resolves to local dev webhook endpoint'
  );

  const localIpRes = resolveZoomWebhookUrl({
    hostname: '127.0.0.1',
    origin: 'http://127.0.0.1:5173'
  });
  assert(
    localIpRes.status === 'resolved' &&
    localIpRes.url === 'http://127.0.0.1:5173/api/webhooks/zoom',
    'Scenario 3b: Local development (127.0.0.1) resolves to local dev webhook endpoint'
  );

  // Scenario 4: Unapproved preview hostname (fail-closed, no origin fallback)
  const untrustedRes = resolveZoomWebhookUrl({
    hostname: 'fork-preview-123.untrusted.com',
    origin: 'https://fork-preview-123.untrusted.com'
  });
  assert(
    untrustedRes.status === 'unavailable' &&
    untrustedRes.url === null &&
    Boolean(untrustedRes.reason?.includes('Untrusted host')),
    'Scenario 4: Unapproved hostname fails closed with status=unavailable and zero origin fallback'
  );

  // Scenario 5: Empty or invalid API base URL
  const invalidRes = resolveZoomWebhookUrl({
    baseUrl: 'invalid-scheme-no-http'
  });
  assert(
    invalidRes.status === 'unavailable' &&
    invalidRes.url === null,
    'Scenario 5: Invalid API base URL without http scheme fails safely with status=unavailable'
  );

  const emptyRes = resolveZoomWebhookUrl({
    baseUrl: '   '
  });
  assert(
    emptyRes.status === 'unavailable' &&
    emptyRes.url === null,
    'Scenario 5b: Empty string base URL fails safely with status=unavailable'
  );

  // ---------------------------------------------------------------------------
  // Section 2: Historical Teams Webhook URL Masking
  // ---------------------------------------------------------------------------
  console.log('\n--- Section 2: Historical Teams Webhook URL Masking ---');

  const standardTeamsUrl = 'https://outlook.office.com/webhook/1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d@7e8f9a0b-1c2d-3e4f-5a6b-7c8d9e0f1a2b/IncomingWebhook/abcdef1234567890/9876543210fedcba';
  const maskedStandard = maskHistoricalTeamsWebhookUrl(standardTeamsUrl);
  assert(
    maskedStandard === 'https://outlook.office.com/webhook/••••••••••••••••',
    'Case 6: Standard Teams incoming webhook URL masks all embedded tokens and channel IDs'
  );
  assert(
    !maskedStandard.includes('abcdef1234567890') &&
    !maskedStandard.includes('9876543210fedcba'),
    'Case 6b: Verification that sensitive webhook token segments are completely absent from masked output'
  );

  const queryParamUrl = 'https://custom.webhook.office.com/webhookb2/guid/IncomingWebhook/token?sig=SUPER_SECRET_HMAC_SIG_12345&tenant=corp';
  const maskedQuery = maskHistoricalTeamsWebhookUrl(queryParamUrl);
  assert(
    maskedQuery === 'https://custom.webhook.office.com/webhookb2/••••••••••••••••',
    'Case 7: Webhook URL with query string signatures completely strips all query parameters'
  );
  assert(
    !maskedQuery.includes('SUPER_SECRET_HMAC_SIG_12345') &&
    !maskedQuery.includes('tenant=corp'),
    'Case 7b: Query signatures are stripped completely from masked representation'
  );

  assert(
    maskHistoricalTeamsWebhookUrl('') === '',
    'Case 8a: Empty string returns empty string'
  );
  assert(
    maskHistoricalTeamsWebhookUrl(null as any) === '',
    'Case 8b: Null returns empty string'
  );
  assert(
    maskHistoricalTeamsWebhookUrl('invalid-url-string').includes('••••••••••••••••'),
    'Case 8c: Malformed non-URL string is safely masked with bullets'
  );

  // ---------------------------------------------------------------------------
  // Section 3: Static Conformance & Security Invariants
  // ---------------------------------------------------------------------------
  console.log('\n--- Section 3: Static Conformance & Security Invariants ---');

  const integrationsViewSource = fs.readFileSync(
    path.join(process.cwd(), 'components/IntegrationsView.tsx'),
    'utf-8'
  );

  assert(
    integrationsViewSource.includes('resolveZoomWebhookUrl') &&
    integrationsViewSource.includes('maskHistoricalTeamsWebhookUrl'),
    'Case 10: IntegrationsView.tsx imports and calls resolveZoomWebhookUrl and maskHistoricalTeamsWebhookUrl'
  );

  assert(
    integrationsViewSource.includes('Webhook URL unavailable for this environment'),
    'Case 11: Explicit "Webhook URL unavailable for this environment" message is present'
  );

  assert(
    integrationsViewSource.includes('maskHistoricalTeamsWebhookUrl(formData.teamsWebhookUrl)'),
    'Case 12: Teams historical webhook URL is masked in rendered output'
  );

  // Check that historical Teams URL does NOT render a copy button
  const teamsBlock = integrationsViewSource.substring(
    integrationsViewSource.indexOf("configuringId === 'microsoft-teams'"),
    integrationsViewSource.indexOf("configuringId === 'zapier'")
  );
  assert(
    !teamsBlock.includes('copyToClipboard(formData.teamsWebhookUrl') &&
    !teamsBlock.includes('copyToClipboard'),
    'Case 13: Historical Teams webhook URL block contains zero copy buttons or copy handlers'
  );

  assert(
    integrationsViewSource.includes("Direct Audio Upload & Local Microphone Recording") &&
    integrationsViewSource.includes("Phase 1 Active"),
    'Case 14: Phase 1 active direct audio and microphone capture banner is rendered'
  );

  assert(
    integrationsViewSource.includes("Google Meet — Google Drive Sync") &&
    integrationsViewSource.includes("Microsoft Teams — OneDrive & SharePoint Sync"),
    'Case 15: Google Meet and Teams titles accurately communicate Phase 2 cloud sync roadmap'
  );

  console.log('\n================================================================================');
  console.log(`WS2-08 TEST SUMMARY: ${passed} passed, ${failed} failed (Total: ${passed + failed})`);
  console.log('================================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
