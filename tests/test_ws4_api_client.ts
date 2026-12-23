/**
 * tests/test_ws4_api_client.ts
 *
 * Workstream 4 Regression Tests: Centralized API URL & Fetch Handling
 * - Split-origin URL construction
 * - Authenticated API requests
 * - Binary download response (without JSON parsing)
 * - Non-JSON error response
 * - Malformed JSON response
 * - Empty response
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import {
  validateAndResolveApiUrl,
  safeApiJson,
  getApiUrl,
  apiFetch,
  CLOUD_RUN_PRODUCTION_BACKEND,
} from '../lib/apiClient.ts';
import { fetchTranscriptPage } from '../lib/transcriptClient.ts';
import { executeDownload } from '../services/downloadService.ts';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ❌ FAIL: ${name} -> ${err?.stack || err?.message || err}`);
  }
}

async function main() {
  console.log('\n================================================================================');
  console.log('🌐 WORKSTREAM 4: CENTRALIZED API URL & FETCH HANDLING TESTS');
  console.log('================================================================================');

  await check('1. Split-origin URL construction resolves Cloud Run backend for approved frontend', async () => {
    const resolved = validateAndResolveApiUrl(
      CLOUD_RUN_PRODUCTION_BACKEND,
      'echonote-25.vercel.app',
      'https://echonote-25.vercel.app'
    );
    assert.equal(resolved, CLOUD_RUN_PRODUCTION_BACKEND);

    // Same-origin localhost dev
    const devResolved = getApiUrl('/api/recordings/rec_1/playback-token');
    assert.equal(devResolved, '/api/recordings/rec_1/playback-token');
  });

  await check('2. Authenticated API requests via apiFetch attach Authorization header and resolve URL', async () => {
    const origFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedHeaders: Headers | null = null;
    try {
      globalThis.fetch = (async (input: any, init?: any) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any;

      const res = await apiFetch('/api/projects/proj_1', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer test_id_token' },
      });
      assert.equal(res.status, 200);
      assert.equal(capturedUrl, '/api/projects/proj_1');
      assert.equal(capturedHeaders!.get('Authorization'), 'Bearer test_id_token');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await check('3. Binary download response uses blob() and does not parse binary payload as JSON', async () => {
    const origFetch = globalThis.fetch;
    const origDoc = (globalThis as any).document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    let clickedHref = '';
    let clickedDownload = '';
    try {
      const binaryBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]); // ID3 header bytes (invalid JSON!)
      globalThis.fetch = (async () =>
        new Response(binaryBytes, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        })) as any;

      URL.createObjectURL = () => 'blob:mock-audio-url';
      URL.revokeObjectURL = () => {};
      (globalThis as any).document = {
        createElement: () => ({
          href: '',
          download: '',
          click() {
            clickedHref = this.href;
            clickedDownload = this.download;
          },
        }),
        body: {
          appendChild: () => {},
          removeChild: () => {},
        },
      };

      await executeDownload('meeting.mp3', '/api/recordings/rec_1/content', 'mp3');
      assert.equal(clickedHref, 'blob:mock-audio-url');
      assert.equal(clickedDownload, 'meeting.mp3');
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as any).document = origDoc;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  await check('4. Non-JSON HTML error response surfaces structured Error without crashing', async () => {
    const mockFetcher = async () =>
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });

    await assert.rejects(
      () => fetchTranscriptPage({ recordingId: 'rec_1', fetcher: mockFetcher as any }),
      /HTML page/i
    );

    // Also test 200 OK returning SPA HTML
    const mockHtml200 = async () =>
      new Response('<!DOCTYPE html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    await assert.rejects(
      () => fetchTranscriptPage({ recordingId: 'rec_1', fetcher: mockHtml200 as any }),
      /HTML/i
    );
  });

  await check('5. Malformed JSON response surfaces clean Error without crashing', async () => {
    const mockFetcher = async () =>
      new Response('{"segments": [broken json', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    await assert.rejects(
      () => fetchTranscriptPage({ recordingId: 'rec_1', fetcher: mockFetcher as any }),
      /non-JSON response/i
    );
  });

  await check('6. Empty response (200 empty or 500 empty) surfaces clean Error', async () => {
    const mockEmpty200 = async () =>
      new Response('', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    await assert.rejects(
      () => fetchTranscriptPage({ recordingId: 'rec_1', fetcher: mockEmpty200 as any }),
      /empty or invalid/i
    );

    const mockEmpty500 = new Response('', { status: 500 });
    await assert.rejects(() => safeApiJson(mockEmpty500), /empty error response/i);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
