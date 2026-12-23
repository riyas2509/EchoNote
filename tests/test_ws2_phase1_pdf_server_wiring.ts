/**
 * Workstream 2, Phase 1 — Live Server PDF Export Wiring & CORS Verification
 *
 * Verifies against the real server.ts Express app & middleware stack:
 * 1. POST /api/recordings/:id/export/pdf and POST /api/export/pdf are registered
 *    in server.ts (returning 401 from requireAuth rather than 404/SPA HTML).
 * 2. CORS preflight and response headers expose Content-Disposition and Content-Type
 *    for browser download handlers.
 * 3. Registration occurs exactly once in server.ts.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const SERVER_PORT = 3219;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

async function waitForHealth(timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 250));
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

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 1: LIVE SERVER PDF WIRING TESTS ===');

  // 1. Verify exact single registration in server.ts
  const serverSrc = fs.readFileSync('server.ts', 'utf8');
  const regMatches = serverSrc.match(/registerPdfExportRoutes\s*\(/g) || [];
  assert.equal(
    regMatches.length,
    1,
    `Expected registerPdfExportRoutes to be called exactly once in server.ts, found ${regMatches.length}`
  );
  console.log('PASS: registerPdfExportRoutes is invoked exactly once in server.ts');

  // 2. Boot real server.ts and test live route stack + CORS middleware
  const require = createRequire(import.meta.url);
  const tsxCli = require.resolve('tsx/cli');

  let serverLogs = '';
  const serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
    env: {
      ...process.env,
      PORT: String(SERVER_PORT),
      NODE_ENV: 'test',
      LOCAL_EMULATOR_MODE: 'true',
      FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080',
      FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099',
      PLAYBACK_SECRET: 'test-ws2-phase1-playback-secret',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      NO_PROXY: '127.0.0.1,localhost',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProc.stdout?.on('data', (chunk) => {
    serverLogs += chunk.toString();
  });
  serverProc.stderr?.on('data', (chunk) => {
    serverLogs += chunk.toString();
  });

  try {
    await waitForHealth();
    console.log(`PASS: Real server.ts booted on ${BASE_URL}`);

    // 2a. CORS preflight for persisted PDF export
    const corsPersisted = await fetch(`${BASE_URL}/api/recordings/rec-test-1/export/pdf`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, Authorization',
      },
    });
    assert.ok(corsPersisted.status === 200 || corsPersisted.status === 204, `Unexpected OPTIONS status: ${corsPersisted.status}`);
    const exposedPersisted = (corsPersisted.headers.get('access-control-expose-headers') || '').toLowerCase();
    assert.ok(exposedPersisted.includes('content-disposition'), `Expected Content-Disposition in exposed headers, got: ${exposedPersisted}`);
    assert.ok(exposedPersisted.includes('content-type'), `Expected Content-Type in exposed headers, got: ${exposedPersisted}`);
    console.log('PASS: CORS exposes Content-Disposition and Content-Type for persisted PDF route');

    // 2b. CORS preflight for transient PDF export
    const corsTransient = await fetch(`${BASE_URL}/api/export/pdf`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, Authorization',
      },
    });
    assert.ok(corsTransient.status === 200 || corsTransient.status === 204, `Unexpected OPTIONS status: ${corsTransient.status}`);
    const exposedTransient = (corsTransient.headers.get('access-control-expose-headers') || '').toLowerCase();
    assert.ok(exposedTransient.includes('content-disposition'), `Expected Content-Disposition in exposed headers, got: ${exposedTransient}`);
    console.log('PASS: CORS exposes Content-Disposition for transient PDF route');

    // 2c. Unauthenticated POST to persisted PDF route hits requireAuth (401 JSON, not 404)
    const unauthPersisted = await fetch(`${BASE_URL}/api/recordings/rec-test-1/export/pdf`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(unauthPersisted.status, 401, `Expected 401 for unauthenticated persisted PDF export, got ${unauthPersisted.status}`);
    const unauthPersistedCt = unauthPersisted.headers.get('content-type') || '';
    assert.ok(unauthPersistedCt.includes('application/json'), `Expected JSON 401 response, got ${unauthPersistedCt}`);
    console.log('PASS: POST /api/recordings/:id/export/pdf is wired and enforces requireAuth (401)');

    // 2d. Unauthenticated POST to transient PDF route hits requireAuth (401 JSON, not 404)
    const unauthTransient = await fetch(`${BASE_URL}/api/export/pdf`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Test',
        segments: [{ speaker: 'Alice', text: 'Hello' }],
      }),
    });
    assert.equal(unauthTransient.status, 401, `Expected 401 for unauthenticated transient PDF export, got ${unauthTransient.status}`);
    const unauthTransientCt = unauthTransient.headers.get('content-type') || '';
    assert.ok(unauthTransientCt.includes('application/json'), `Expected JSON 401 response, got ${unauthTransientCt}`);
    console.log('PASS: POST /api/export/pdf is wired and enforces requireAuth (401)');

    // 2e. Forged bearer token rejected on both routes (401)
    const forgedPersisted = await fetch(`${BASE_URL}/api/recordings/rec-test-1/export/pdf`, {
      method: 'POST',
      headers: { Authorization: 'Bearer forged-invalid-token' },
    });
    assert.equal(forgedPersisted.status, 401, `Expected 401 for forged token on persisted route, got ${forgedPersisted.status}`);

    const forgedTransient = await fetch(`${BASE_URL}/api/export/pdf`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer forged-invalid-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Test',
        segments: [{ speaker: 'Alice', text: 'Hello' }],
      }),
    });
    assert.equal(forgedTransient.status, 401, `Expected 401 for forged token on transient route, got ${forgedTransient.status}`);
    console.log('PASS: Forged bearer tokens rejected with 401 on both PDF endpoints');

    console.log('=== ALL WS2 PHASE 1 LIVE SERVER PDF WIRING TESTS PASSED ===');
  } catch (err) {
    console.error('Server logs on failure:\n', serverLogs.slice(-2000));
    throw err;
  } finally {
    await stopProcess(serverProc);
  }
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
