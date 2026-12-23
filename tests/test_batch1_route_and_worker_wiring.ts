import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  resolveMonitoredSourceCloudTasksConfig,
  resolveProductionCloudTasksConfig,
} from '../lib/cloudTasksClientFactory';
import { CloudTasksAdapterError } from '../lib/cloudTasksQueueAdapter';
import {
  createWorkerApp,
  resolveMonitoredSourceWorkerOidcConfig,
} from '../workerServer';

async function listenApp(app: any): Promise<{ server: http.Server; baseUrl: string }> {
  return await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Health check timed out at ${baseUrl}`);
}

async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    const onExit = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve();
    };
    proc.once('exit', onExit);
    if (proc.exitCode !== null || proc.signalCode !== null) {
      proc.removeListener('exit', onExit);
      onExit();
      return;
    }
    killTimer = setTimeout(() => {
      if (settled) return;
      try { proc.kill('SIGKILL'); } catch {}
      hardTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.removeListener('exit', onExit);
        if (proc.exitCode !== null || proc.signalCode !== null) resolve();
        else reject(new Error(`Server pid=${proc.pid} did not exit`));
      }, 5_000);
    }, 5_000);
    try { proc.kill('SIGTERM'); } catch { try { proc.kill(); } catch {} }
  });
}

function makeStubPersistence(): any {
  return {
    getJob: async () => null,
    findJobsByStatus: async () => [],
    updateJob: async () => {},
  };
}

function makeStubCursorStore(): any {
  return {
    acquireLease: async () => ({ acquired: false }),
    saveCursor: async () => {},
  };
}

function makeStubQueueAdapter(): any {
  return {
    enqueueIngestionJob: async () => ({ taskName: 'stub', alreadyExists: false }),
  };
}

function makeStubProcessor(): any {
  return {
    isReady: () => true,
    process: async () => ({ status: 'completed' }),
  };
}

function makeStubMonitoredPersistence(): any {
  return {
    getDispatch: async () => null,
    getSource: async () => null,
    getSchedule: async () => null,
    listActiveSchedulesDue: async () => [],
    listExpiredDispatches: async () => [],
  };
}

async function run() {
  console.log('=== Batch 1 Route & Worker Wiring Verification ===');

  // 1. Dedicated monitored-source Cloud Tasks config never silently reuses ingestion worker URL/audience
  const baseEnv: Record<string, string | undefined> = {
    NODE_ENV: 'staging',
    CLOUD_TASKS_PROJECT_ID: 'echonote-staging',
    CLOUD_TASKS_LOCATION: 'us-central1',
    CLOUD_TASKS_QUEUE_NAME: 'echonote-queue',
    CLOUD_TASKS_WORKER_URL: 'https://worker.example.com/api/internal/workers/ingestion',
    INGESTION_WORKER_OIDC_AUDIENCE: 'https://worker.example.com/api/internal/workers/ingestion',
    CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL: 'tasks@echonote-staging.iam.gserviceaccount.com',
  };

  const ingCfg = resolveProductionCloudTasksConfig(baseEnv);
  assert.ok(ingCfg, 'Ingestion Cloud Tasks config must resolve');
  assert.equal(ingCfg.workerUrl, 'https://worker.example.com/api/internal/workers/ingestion');

  assert.throws(
    () => resolveMonitoredSourceCloudTasksConfig(baseEnv),
    (err: any) => err instanceof CloudTasksAdapterError && err.code === 'INVALID_CONFIG',
    'Missing MONITORED_SOURCE_WORKER_URL must fail closed instead of reusing CLOUD_TASKS_WORKER_URL'
  );

  const monCfg = resolveMonitoredSourceCloudTasksConfig({
    ...baseEnv,
    MONITORED_SOURCE_WORKER_URL: 'https://worker.example.com/api/internal/workers/monitored-source-sync',
    MONITORED_SOURCE_WORKER_OIDC_AUDIENCE: 'https://worker.example.com/monitored-sync-aud',
  });
  assert.ok(monCfg);
  assert.equal(monCfg.workerUrl, 'https://worker.example.com/api/internal/workers/monitored-source-sync');
  assert.equal(monCfg.audience, 'https://worker.example.com/monitored-sync-aud');
  console.log('PASS 1: Dedicated MONITORED_SOURCE_WORKER_URL & MONITORED_SOURCE_WORKER_OIDC_AUDIENCE fail closed & stay isolated from ingestion.');

  // 2. OIDC config separation on workerServer
  assert.throws(
    () => resolveMonitoredSourceWorkerOidcConfig(baseEnv, false),
    /Monitored-source worker OIDC authentication is required/,
    'Non-local monitored-source worker must fail closed when MONITORED_SOURCE_WORKER_OIDC_AUDIENCE/URL is absent'
  );
  const monOidc = resolveMonitoredSourceWorkerOidcConfig(
    {
      ...baseEnv,
      MONITORED_SOURCE_WORKER_OIDC_AUDIENCE: 'https://worker.example.com/monitored-sync-aud',
    },
    false
  );
  assert.equal(monOidc?.expectedAudience, 'https://worker.example.com/monitored-sync-aud');
  console.log('PASS 2: resolveMonitoredSourceWorkerOidcConfig enforces dedicated audience and fails closed.');

  // 3. workerServer HTTP behavior: ENABLE_MONITORED_SOURCES=false vs true
  const commonWorkerEnv = {
    NODE_ENV: 'staging',
    ENABLE_INGESTION_WORKER: 'true',
    INGESTION_WORKER_OIDC_AUDIENCE: 'https://worker.example.com/ingestion-aud',
    INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL: 'ing-sa@echonote-staging.iam.gserviceaccount.com',
    RECONCILER_OIDC_AUDIENCE: 'https://worker.example.com/reconciler-aud',
    RECONCILER_SERVICE_ACCOUNT_EMAIL: 'rec-sa@echonote-staging.iam.gserviceaccount.com',
    MONITORED_SOURCE_WORKER_OIDC_AUDIENCE: 'https://worker.example.com/monitored-sync-aud',
    MONITORED_SOURCE_SERVICE_ACCOUNT_EMAIL: 'mon-sa@echonote-staging.iam.gserviceaccount.com',
  };

  // 3a. Disabled: /monitored-source-sync is 404, /health and /ingestion remain active
  const appDisabled = createWorkerApp({
    env: { ...commonWorkerEnv, ENABLE_MONITORED_SOURCES: 'false' },
    skipFirebaseValidation: true,
    persistence: makeStubPersistence(),
    cursorStore: makeStubCursorStore(),
    queueAdapter: makeStubQueueAdapter(),
    processorFactory: makeStubProcessor,
    localAuthEligibilityOptions: { localEmulatorMode: 'false', nodeEnv: 'staging' },
    oidcVerifier: {
      verifyBearerToken: async () => { throw new Error('Invalid token'); },
    },
  });
  const srvDisabled = await listenApp(appDisabled);
  try {
    const h = await fetch(`${srvDisabled.baseUrl}/api/health`);
    assert.equal(h.status, 200);
    const monSyncDisabled = await fetch(`${srvDisabled.baseUrl}/api/internal/workers/monitored-source-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(monSyncDisabled.status, 404, 'When ENABLE_MONITORED_SOURCES=false, sync callback must not be mounted');
    const ingUnauth = await fetch(`${srvDisabled.baseUrl}/api/internal/workers/ingestion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(ingUnauth.status, 401, 'Existing ingestion worker must stay mounted and require auth');
    console.log('PASS 3a: workerServer with ENABLE_MONITORED_SOURCES=false does not expose sync route and preserves ingestion.');
  } finally {
    await closeServer(srvDisabled.server);
  }

  // 3b. Enabled: /monitored-source-sync is mounted, /dispatch & /reap are 404, OIDC audience enforced
  const appEnabled = createWorkerApp({
    env: { ...commonWorkerEnv, ENABLE_MONITORED_SOURCES: 'true' },
    skipFirebaseValidation: true,
    persistence: makeStubPersistence(),
    cursorStore: makeStubCursorStore(),
    queueAdapter: makeStubQueueAdapter(),
    processorFactory: makeStubProcessor,
    localAuthEligibilityOptions: { localEmulatorMode: 'false', nodeEnv: 'staging' },
    monitoredSourcePersistence: makeStubMonitoredPersistence(),
    monitoredSourceSyncRunner: { run: async () => ({ outcome: 'completed', stats: {} }) } as any,
    oidcVerifier: {
      verifyBearerToken: async (token, expectedAudience) => {
        if (token === 'valid-mon-token' && expectedAudience === 'https://worker.example.com/monitored-sync-aud') {
          return {
            iss: 'https://accounts.google.com',
            aud: expectedAudience,
            email: 'mon-sa@echonote-staging.iam.gserviceaccount.com',
            email_verified: true,
            sub: 'sub-mon',
          };
        }
        throw new Error('Invalid OIDC audience or token');
      },
    },
  });
  const srvEnabled = await listenApp(appEnabled);
  try {
    const noAuth = await fetch(`${srvEnabled.baseUrl}/api/internal/workers/monitored-source-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: 's1', dispatchId: 'd1', scheduledSlot: '2026-12-08T00', fencingToken: 1 }),
    });
    assert.equal(noAuth.status, 401, 'Unauthenticated sync callback must be rejected (401)');

    const badToken = await fetch(`${srvEnabled.baseUrl}/api/internal/workers/monitored-source-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-aud-token' },
      body: JSON.stringify({ sourceId: 's1', dispatchId: 'd1', scheduledSlot: '2026-12-08T00', fencingToken: 1 }),
    });
    assert.equal(badToken.status, 401, 'Invalid OIDC token/audience must be rejected (401)');

    const validTokenMissingDispatch = await fetch(`${srvEnabled.baseUrl}/api/internal/workers/monitored-source-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-mon-token' },
      body: JSON.stringify({ sourceId: 's1', dispatchId: 'd1', scheduledSlot: '2026-12-08T00', fencingToken: 1 }),
    });
    assert.equal(validTokenMissingDispatch.status, 404, 'Valid OIDC token reaches sync handler (404 dispatch not found on stub persistence)');

    const dispatchOnWorker = await fetch(`${srvEnabled.baseUrl}/api/internal/workers/monitored-source-dispatch`, { method: 'POST' });
    assert.equal(dispatchOnWorker.status, 404, 'Dispatcher endpoint must not be mounted on workerServer');
    console.log('PASS 3b: workerServer with ENABLE_MONITORED_SOURCES=true mounts /monitored-source-sync with dedicated OIDC auth.');
  } finally {
    await closeServer(srvEnabled.server);
  }

  // 4. If running with Firestore & Auth Emulators, also boot real server.ts to verify live app route boundaries
  if (process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    const require = createRequire(import.meta.url);
    const tsxCli = require.resolve('tsx/cli');
    const spawnServer = async (port: number, enabledFlag: 'true' | 'false', localEmulator = 'false') => {
      let logs = '';
      const proc = spawn(process.execPath, [tsxCli, 'server.ts'], {
        env: {
          ...process.env,
          PORT: String(port),
          NODE_ENV: 'development',
          ENABLE_MONITORED_SOURCES: enabledFlag,
          LOCAL_EMULATOR_MODE: localEmulator,
          ...(localEmulator === 'true' ? { FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199' } : {}),
          CRON_SECRET: 'test-cron-secret-batch1',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          ALL_PROXY: '',
          NO_PROXY: '127.0.0.1,localhost',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
      proc.stdout?.on('data', (d) => { logs += d.toString(); if (logs.length > 4000) logs = logs.slice(-4000); });
      proc.stderr?.on('data', (d) => { logs += d.toString(); if (logs.length > 4000) logs = logs.slice(-4000); });
      try {
        await waitForHealth(`http://127.0.0.1:${port}`, 45_000);
      } catch (e: any) {
        await stopProcess(proc).catch(() => {});
        throw new Error(`${e.message}\nSERVER LOGS:\n${logs}`);
      }
      return proc;
    };

    // 4a. server.ts with ENABLE_MONITORED_SOURCES=false
    const srvOff = await spawnServer(3211, 'false');
    try {
      const oauthUnauth = await fetch('http://127.0.0.1:3211/api/integrations/google-drive/status');
      assert.equal(oauthUnauth.status, 401, 'OAuth route must be registered on server.ts even when ENABLE_MONITORED_SOURCES=false');
      const dispOff = await fetch('http://127.0.0.1:3211/api/internal/workers/monitored-source-dispatch', {
        method: 'POST',
        headers: { 'x-cron-key': 'test-cron-secret-batch1' },
      });
      assert.equal(dispOff.status, 404, 'Dispatch route must be 404 when ENABLE_MONITORED_SOURCES=false');
      console.log('PASS 4a: Live server.ts (ENABLE_MONITORED_SOURCES=false) mounts OAuth (401 unauth) & hides dispatch (404).');
    } finally {
      await stopProcess(srvOff);
    }

    // 4b. server.ts with ENABLE_MONITORED_SOURCES=true
    const srvOn = await spawnServer(3212, 'true');
    try {
      const dispUnauth = await fetch('http://127.0.0.1:3212/api/internal/workers/monitored-source-dispatch', { method: 'POST' });
      assert.equal(dispUnauth.status, 401, 'Dispatch route must reject unauthenticated caller (401)');

      const dispAuthNoQueue = await fetch('http://127.0.0.1:3212/api/internal/workers/monitored-source-dispatch', {
        method: 'POST',
        headers: { 'x-cron-key': 'test-cron-secret-batch1' },
      });
      assert.equal(dispAuthNoQueue.status, 503, 'Dispatch route fails closed (503) when MONITORED_SOURCE_WORKER_URL/queue is missing');

      const reapFailClosed = await fetch('http://127.0.0.1:3212/api/internal/workers/monitored-source-reap', {
        method: 'POST',
        headers: { 'x-cron-key': 'test-cron-secret-batch1' },
      });
      assert.equal(reapFailClosed.status, 503, 'Reaper route fails closed (503) when bridge construction fails');

      const syncOnAppServer = await fetch('http://127.0.0.1:3212/api/internal/workers/monitored-source-sync', {
        method: 'POST',
        headers: { 'x-cron-key': 'test-cron-secret-batch1' },
      });
      assert.equal(syncOnAppServer.status, 404, 'Cloud Tasks sync callback must NOT be mounted on server.ts (hosted on workerServer.ts)');
      console.log('PASS 4b: Live server.ts (ENABLE_MONITORED_SOURCES=true, misconfigured bridge) fails closed (401 unauth -> 503 auth) & excludes /sync (404).');
    } finally {
      await stopProcess(srvOn);
    }

    // 4c. server.ts with ENABLE_MONITORED_SOURCES=true and LOCAL_EMULATOR_MODE=true (bridge ready)
    const srvLocalOn = await spawnServer(3213, 'true', 'true');
    try {
      const reapAuth = await fetch('http://127.0.0.1:3213/api/internal/workers/monitored-source-reap', {
        method: 'POST',
        headers: { 'x-cron-key': 'test-cron-secret-batch1' },
      });
      assert.equal(reapAuth.status, 200, 'Reaper route is mounted and authenticated (200) when bridge is ready');
      const dispAuthNoQueue = await fetch('http://127.0.0.1:3213/api/internal/workers/monitored-source-dispatch', {
        method: 'POST',
        headers: { 'x-cron-key': 'test-cron-secret-batch1' },
      });
      assert.equal(dispAuthNoQueue.status, 503, 'Dispatch route fails closed (503) without MONITORED_SOURCE_WORKER_URL');
      console.log('PASS 4c: Live server.ts (bridge ready) mounts authenticated reap (200) & dispatch (503 without queue).');
    } finally {
      await stopProcess(srvLocalOn);
    }
  } else {
    console.log('SKIP 4: FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST not set; run under firebase emulators:exec for live server.ts checks.');
  }

  console.log('=== ALL BATCH 1 ROUTE & WORKER WIRING TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
