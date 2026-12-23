/**
 * EchoNote — Dedicated Ingestion Worker & Reconciler HTTP Entrypoint
 *
 * Batch 3A / 3A.1: Separate Cloud Run worker process (`dist/worker.cjs`).
 *
 * Guarantees:
 * - Mounts ONLY worker execution (`POST /api/internal/workers/ingestion`),
 *   reconciliation (`POST /api/internal/workers/ingestion/reconcile`), and
 *   healthcheck (`GET /api/health`).
 * - Never mounts web-app UI, Razorpay, Zoom, or user-facing routes.
 * - Fails closed at startup if Firebase isolation, ENABLE_INGESTION_WORKER=true,
 *   Gemini/GCS processor readiness, Cloud Tasks queue config, or independent
 *   worker/reconciler OIDC config is missing or invalid.
 * - `reconcilerGuaranteed` defaults to `false`; enabled ONLY when
 *   `INGESTION_RECONCILER_SCHEDULED === 'true'` AND reconciler auth is configured
 *   (infrastructure prerequisite: Cloud Scheduler must be provisioned and invoking
 *   `/api/internal/workers/ingestion/reconcile` periodically).
 * - Bounded graceful shutdown tracks active requests, rejects new requests with 503,
 *   and propagates cancellation via `AbortSignal` (note: underlying GCS SDK download
 *   or already-transmitted Gemini/Firestore RPCs may continue externally while
 *   transactional lease fencing prevents stale publication or completion).
 */

import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import {
  db as defaultDb,
  getAuthoritativeBucketName,
  getFirebaseConfig,
} from './lib/firebaseAdmin.js';
import {
  createFirestoreIngestionJobPersistenceAdapter,
  createFirestoreReconcilerCursorStore,
} from './lib/ingestionJobFirestoreAdapter.js';
import {
  resolveIngestionWorkerProcessor,
} from './lib/ingestionWorkerActivation.js';
import {
  isLocalWorkerAuthEligible,
  registerIngestionWorkerRoutes,
  type IngestionOperationalLogger,
  type IngestionProcessor,
  type LocalWorkerAuthEligibilityOptions,
  type OidcTokenVerifier,
  type WorkerOidcConfig,
} from './lib/ingestionWorkerRoutes.js';
import { registerIngestionReconcilerRoutes } from './lib/ingestionReconcilerRoutes.js';
import { registerQuotaReaperRoutes } from './lib/quotaReaperRoutes.js';
import { getTranscriptionQuotaService, type TranscriptionQuotaService } from './lib/transcriptionQuotaService.js';
import { createProductionCloudTasksQueueAdapter } from './lib/cloudTasksClientFactory.js';
import type {
  IngestionJobPersistenceAdapter,
  IngestionQueueAdapter,
} from './lib/ingestionJobService.js';
import type { ReconcilerCursorStore } from './lib/ingestionJobReconciler.js';
import { getIntegrationKeyring } from './lib/integrationSecurity.js';
import { MonitoredSourceCredentialStore } from './lib/monitoredSourceCredentialStore.js';
import { GoogleDriveOAuthTokenProvider } from './lib/googleDriveOAuthTokenProvider.js';
import {
  createFirestoreMonitoredSourcePersistenceAdapter,
  type MonitoredSourceOutboxPersistenceAdapter,
} from './lib/monitoredSourceFirestoreAdapter.js';
import {
  resolveMonitoredSourceBridge,
} from './lib/monitoredSourceFactory.js';
import {
  resolveGoogleDriveSyncWorkerRunner,
  type GoogleDriveSyncWorkerRunner,
} from './lib/googleDriveSyncWorkerRunner.js';
import {
  registerMonitoredSourceDispatchRoutes,
  type MonitoredSourceSyncWorkerRunner,
} from './lib/monitoredSourceDispatchService.js';

export interface WorkerRuntimeOptions {
  env?: Record<string, string | undefined>;
  persistence?: IngestionJobPersistenceAdapter;
  cursorStore?: ReconcilerCursorStore;
  queueAdapter?: IngestionQueueAdapter | null;
  processorFactory?: () => IngestionProcessor;
  oidcVerifier?: OidcTokenVerifier;
  localAuthEligibilityOptions?: LocalWorkerAuthEligibilityOptions;
  localWorkerSecret?: string;
  logger?: IngestionOperationalLogger;
  skipFirebaseValidation?: boolean;
  monitoredSourcePersistence?: MonitoredSourceOutboxPersistenceAdapter;
  monitoredSourceBridge?: ReturnType<typeof resolveMonitoredSourceBridge>['bridge'];
  monitoredSourceSyncRunner?: GoogleDriveSyncWorkerRunner | MonitoredSourceSyncWorkerRunner | null;
  quotaService?: TranscriptionQuotaService;
}

function parseEmailList(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
}

export function resolveWorkerOidcConfigs(
  env: Record<string, string | undefined>,
  isLocalEligible: boolean
): {
  workerOidcConfig: WorkerOidcConfig | null;
  reconcilerOidcConfig: WorkerOidcConfig | null;
} {
  const workerAudience = (
    env.INGESTION_WORKER_OIDC_AUDIENCE ??
    env.CLOUD_TASKS_OIDC_AUDIENCE ??
    env.CLOUD_TASKS_WORKER_URL ??
    env.INGESTION_WORKER_URL ??
    ''
  ).trim();
  const workerAllowedEmails = parseEmailList(
    env.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL ?? env.CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL
  );

  const workerOidcConfig: WorkerOidcConfig | null =
    workerAudience && workerAllowedEmails.length > 0
      ? {
          expectedAudience: workerAudience,
          allowedServiceAccountEmails: workerAllowedEmails,
        }
      : null;

  // Independent reconciler audience and service-account allowlist (no silent fallback to worker SA)
  const reconcilerAudience = (
    env.RECONCILER_OIDC_AUDIENCE ??
    env.SCHEDULER_OIDC_AUDIENCE ??
    ''
  ).trim();
  const reconcilerAllowedEmails = parseEmailList(
    env.RECONCILER_SERVICE_ACCOUNT_EMAIL ?? env.SCHEDULER_SERVICE_ACCOUNT
  );

  const reconcilerOidcConfig: WorkerOidcConfig | null =
    reconcilerAudience && reconcilerAllowedEmails.length > 0
      ? {
          expectedAudience: reconcilerAudience,
          allowedServiceAccountEmails: reconcilerAllowedEmails,
        }
      : null;

  if (!isLocalEligible) {
    if (!workerOidcConfig) {
      throw new Error(
        '[WorkerStartup]: Worker OIDC authentication is required (expectedAudience and allowedServiceAccountEmails).'
      );
    }
    if (!reconcilerOidcConfig) {
      throw new Error(
        '[WorkerStartup]: Reconciler OIDC authentication is required (RECONCILER_OIDC_AUDIENCE/SCHEDULER_OIDC_AUDIENCE and RECONCILER_SERVICE_ACCOUNT_EMAIL/SCHEDULER_SERVICE_ACCOUNT).'
      );
    }
    const reconcilerEmailSet = new Set(reconcilerAllowedEmails);
    if (workerAllowedEmails.some((email) => reconcilerEmailSet.has(email))) {
      throw new Error(
        '[WorkerStartup]: Worker and reconciler service accounts must be separated in staging/production.'
      );
    }
  } else {
    const localSecret = (env.INTERNAL_WORKER_SECRET ?? '').trim();
    if (!localSecret && (!workerOidcConfig || !reconcilerOidcConfig)) {
      throw new Error(
        '[WorkerStartup]: Local worker mode requires INTERNAL_WORKER_SECRET or OIDC configuration.'
      );
    }
  }

  return { workerOidcConfig, reconcilerOidcConfig };
}

/**
 * Resolves dedicated OIDC authentication configuration for the Monitored-Source Sync Worker
 * callback (`/api/internal/workers/monitored-source-sync`).
 * Uses MONITORED_SOURCE_WORKER_OIDC_AUDIENCE / MONITORED_SOURCE_WORKER_URL without
 * falling back to ingestion worker audience or URL.
 */
export function resolveMonitoredSourceWorkerOidcConfig(
  env: Record<string, string | undefined>,
  isLocalEligible: boolean
): WorkerOidcConfig | null {
  const audience = (
    env.MONITORED_SOURCE_WORKER_OIDC_AUDIENCE ??
    env.MONITORED_SOURCE_WORKER_URL ??
    ''
  ).trim();
  const allowedEmails = parseEmailList(
    env.MONITORED_SOURCE_SERVICE_ACCOUNT_EMAIL ?? env.CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL
  );

  const oidcConfig: WorkerOidcConfig | null =
    audience && allowedEmails.length > 0
      ? {
          expectedAudience: audience,
          allowedServiceAccountEmails: allowedEmails,
        }
      : null;

  if (!isLocalEligible && !oidcConfig) {
    throw new Error(
      '[WorkerStartup]: Monitored-source worker OIDC authentication is required when ENABLE_MONITORED_SOURCES=true (MONITORED_SOURCE_WORKER_OIDC_AUDIENCE or MONITORED_SOURCE_WORKER_URL and service account email).'
    );
  }
  if (!isLocalEligible && oidcConfig) {
    const ingestionEmails = parseEmailList(env.INGESTION_WORKER_SERVICE_ACCOUNT_EMAIL);
    const reconcilerEmails = parseEmailList(
      env.RECONCILER_SERVICE_ACCOUNT_EMAIL ?? env.SCHEDULER_SERVICE_ACCOUNT
    );
    const blockedSet = new Set([...ingestionEmails, ...reconcilerEmails]);
    if (oidcConfig.allowedServiceAccountEmails.some((email) => blockedSet.has(email))) {
      throw new Error(
        '[WorkerStartup]: Monitored-source worker service account must be separated from ingestion and reconciler service accounts in staging/production.'
      );
    }
  }
  if (isLocalEligible) {
    const localSecret = (env.INTERNAL_WORKER_SECRET ?? '').trim();
    if (!localSecret && !oidcConfig) {
      throw new Error(
        '[WorkerStartup]: Local monitored-source worker mode requires INTERNAL_WORKER_SECRET or OIDC configuration.'
      );
    }
  }

  return oidcConfig;
}

/**
 * Explicit fail-safe configuration contract for `reconcilerGuaranteed`.
 * Defaults to `false`. Returns `true` ONLY when `INGESTION_RECONCILER_SCHEDULED === 'true'`
 * AND reconciler authentication is validly configured.
 */
export function resolveReconcilerGuaranteed(
  env: Record<string, string | undefined>,
  reconcilerOidcConfig: WorkerOidcConfig | null,
  isLocalEligible: boolean
): boolean {
  if (env.INGESTION_RECONCILER_SCHEDULED !== 'true') {
    return false;
  }
  if (reconcilerOidcConfig !== null) {
    return true;
  }
  if (isLocalEligible && (env.INTERNAL_WORKER_SECRET ?? '').trim().length > 0) {
    return true;
  }
  return false;
}

export function createWorkerApp(options?: WorkerRuntimeOptions): express.Express {
  const env = options?.env ?? process.env;

  // 1. Validate authoritative Firebase project/database/bucket isolation (fail closed)
  if (!options?.skipFirebaseValidation) {
    getFirebaseConfig();
    getAuthoritativeBucketName();
  }

  // 2. Resolve and verify worker processor (fail closed unless ENABLE_INGESTION_WORKER === 'true')
  const activation = resolveIngestionWorkerProcessor({
    envVal: env.ENABLE_INGESTION_WORKER,
    processorFactory: options?.processorFactory,
  });
  if (!activation.enabled || activation.status !== 'processor_ready' || !activation.processor) {
    throw new Error(
      `[WorkerStartup]: Ingestion worker processor is not ready (status=${activation.status}${activation.errorMessage ? `, reason=${activation.errorMessage}` : ''}).`
    );
  }
  if (
    typeof activation.processor.isReady === 'function' &&
    !activation.processor.isReady()
  ) {
    throw new Error('[WorkerStartup]: Ingestion worker processor failed readiness check.');
  }

  // 3. Resolve persistence, cursor store, and Cloud Tasks queue adapter (fail closed)
  const persistence =
    options?.persistence ??
    createFirestoreIngestionJobPersistenceAdapter(defaultDb as any, {
      serverTimestampProvider: () => FieldValue.serverTimestamp(),
    });
  const cursorStore =
    options?.cursorStore ?? createFirestoreReconcilerCursorStore(defaultDb as any);

  const queueAdapter =
    options?.queueAdapter !== undefined
      ? options.queueAdapter
      : createProductionCloudTasksQueueAdapter({ env });
  if (!queueAdapter) {
    throw new Error(
      '[WorkerStartup]: Cloud Tasks queue adapter is required for durable retries and reconciliation.'
    );
  }

  // 4. Validate independent OIDC / local auth configuration (fail closed)
  const localAuthOpts: LocalWorkerAuthEligibilityOptions =
    options?.localAuthEligibilityOptions ?? {
      localEmulatorMode: env.LOCAL_EMULATOR_MODE,
      nodeEnv: env.NODE_ENV,
      firestoreEmulatorHost: env.FIRESTORE_EMULATOR_HOST,
      storageEmulatorHost: env.FIREBASE_STORAGE_EMULATOR_HOST,
      allowProductionResources: env.ALLOW_PRODUCTION_RESOURCES,
    };
  const isLocalEligible = isLocalWorkerAuthEligible(localAuthOpts);
  const { workerOidcConfig, reconcilerOidcConfig } = resolveWorkerOidcConfigs(
    env,
    isLocalEligible
  );
  const reconcilerGuaranteed = resolveReconcilerGuaranteed(
    env,
    reconcilerOidcConfig,
    isLocalEligible
  );

  // 5. Shutdown & active async-operation lifecycle tracking (independent of client socket close)
  let shuttingDown = false;
  const shutdownController = new AbortController();
  const activeOperations = new Set<Promise<unknown>>();

  const trackOperation = async <T>(fn: () => Promise<T>): Promise<T> => {
    const opPromise = Promise.resolve().then(fn);
    activeOperations.add(opPromise);
    try {
      return await opPromise;
    } finally {
      activeOperations.delete(opPromise);
    }
  };

  // 6. Construct dedicated Express app
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.locals.reconcilerGuaranteed = reconcilerGuaranteed;
  app.locals.getActiveRequestCount = () => activeOperations.size;
  app.locals.isShuttingDown = () => shuttingDown;
  app.locals.shutdownGracefully = async (timeoutMs = 8_000): Promise<{ drained: boolean }> => {
    shuttingDown = true;
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(new Error('Worker graceful shutdown triggered.'));
    }
    if (activeOperations.size === 0) {
      return { drained: true };
    }
    let drained = false;
    await Promise.race([
      Promise.allSettled([...activeOperations]).then(() => {
        drained = true;
      }),
      new Promise<void>((resolve) => setTimeout(resolve, Math.max(1, timeoutMs)).unref()),
    ]);
    return { drained };
  };

  app.get('/api/health', (_req, res) => {
    if (shuttingDown) {
      return res.status(503).json({
        status: 'shutting_down',
        service: 'echonote-ingestion-worker',
      });
    }
    return res.status(200).json({
      status: 'ok',
      service: 'echonote-ingestion-worker',
    });
  });

  const monitoredPersistence =
    options?.monitoredSourcePersistence ??
    createFirestoreMonitoredSourcePersistenceAdapter(defaultDb as any);

  registerIngestionWorkerRoutes({
    app,
    persistence,
    processor: activation.processor,
    oidcConfig: workerOidcConfig,
    oidcVerifier: options?.oidcVerifier,
    logger: options?.logger,
    localAuthEligibilityOptions: localAuthOpts,
    localWorkerSecret: options?.localWorkerSecret ?? env.INTERNAL_WORKER_SECRET,
    monitoredDiscoveryPersistence: monitoredPersistence,
    queueAdapter,
    reconcilerGuaranteed,
    shutdownSignal: shutdownController.signal,
    isShuttingDown: () => shuttingDown,
    trackOperation,
  });

  registerIngestionReconcilerRoutes({
    app,
    persistence,
    cursorStore,
    queueAdapter,
    oidcConfig: reconcilerOidcConfig,
    oidcVerifier: options?.oidcVerifier,
    localAuthEligibilityOptions: localAuthOpts,
    localWorkerSecret: options?.localWorkerSecret ?? env.INTERNAL_WORKER_SECRET,
    shutdownSignal: shutdownController.signal,
    isShuttingDown: () => shuttingDown,
    trackOperation,
  });

  const quotaService = options?.quotaService ?? getTranscriptionQuotaService(defaultDb as any);
  registerQuotaReaperRoutes({
    app,
    quotaService,
    oidcConfig: reconcilerOidcConfig,
    oidcVerifier: options?.oidcVerifier,
    localAuthEligibilityOptions: localAuthOpts,
    localWorkerSecret: options?.localWorkerSecret ?? env.INTERNAL_WORKER_SECRET,
    isShuttingDown: () => shuttingDown,
    trackOperation,
  });

  // 7. Mount dedicated Monitored-Source Sync Worker callback ONLY when ENABLE_MONITORED_SOURCES === 'true'
  if (env.ENABLE_MONITORED_SOURCES === 'true') {
    const monitoredOidcConfig = resolveMonitoredSourceWorkerOidcConfig(env, isLocalEligible);

    let syncRunner: GoogleDriveSyncWorkerRunner | MonitoredSourceSyncWorkerRunner | null =
      options?.monitoredSourceSyncRunner ?? null;

    if (options?.monitoredSourceSyncRunner === undefined) {
      const bridge =
        options?.monitoredSourceBridge !== undefined
          ? options.monitoredSourceBridge
          : resolveMonitoredSourceBridge({
              envVal: env.ENABLE_MONITORED_SOURCES,
            }).bridge;

      const clientId = (env.GOOGLE_DRIVE_OAUTH_CLIENT_ID ?? '').trim();
      const clientSecret = (env.GOOGLE_DRIVE_OAUTH_CLIENT_SECRET ?? '').trim();
      const keyring = getIntegrationKeyring();

      let tokenProvider: GoogleDriveOAuthTokenProvider | undefined;
      if (keyring && clientId && clientSecret) {
        const credentialStore = new MonitoredSourceCredentialStore(defaultDb as any);
        tokenProvider = new GoogleDriveOAuthTokenProvider({
          credentialStore,
          clientId,
          clientSecret,
        });
      }

      const runnerRes = resolveGoogleDriveSyncWorkerRunner({
        persistence: monitoredPersistence,
        tokenProvider,
        bridge,
      });
      if (!runnerRes.configured || !runnerRes.runner) {
        if (!isLocalEligible) {
          throw new Error(
            `[WorkerStartup]: Monitored-source sync runner is not configured (${runnerRes.reason || runnerRes.status}).`
          );
        }
      }
      syncRunner = runnerRes.runner;
    }

    registerMonitoredSourceDispatchRoutes({
      app,
      persistence: monitoredPersistence,
      queueConfig: null,
      queueClient: null,
      oidcConfig: monitoredOidcConfig,
      oidcVerifier: options?.oidcVerifier,
      runner: syncRunner,
      mountRoutes: { dispatch: false, sync: true, reap: false },
    });
  }

  return app;
}

export function startWorkerServer(): void {
  const port = Number(process.env.PORT || 8080);
  const app = createWorkerApp();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`[IngestionWorker] Dedicated worker listening on 0.0.0.0:${port}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[IngestionWorker] Received ${signal}. Initiating bounded graceful shutdown...`);
    server.close();
    const { drained } = await app.locals.shutdownGracefully(8_000);
    console.log(`[IngestionWorker] Graceful shutdown complete (drained=${drained}).`);
    process.exit(drained ? 0 : 1);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const isDirectEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  (process.argv[1].endsWith('workerServer.ts') ||
    process.argv[1].endsWith('worker.cjs') ||
    process.argv[1].endsWith('workerServer.js'));

if (isDirectEntry) {
  startWorkerServer();
}
