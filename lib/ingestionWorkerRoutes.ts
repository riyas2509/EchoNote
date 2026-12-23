import type express from 'express';
import { OAuth2Client } from 'google-auth-library';
import type { IngestionJob, IngestionJobResultMetadata } from '../types';
import {
  acquireIngestionJobLease,
  buildQueueTaskId,
  completeIngestionJob,
  completeIngestionJobWithProvenance,
  DEFAULT_LEASE_DURATION_MS,
  exhaustIngestionJobLeaseRecovery,
  failIngestionJobAttempt,
  failIngestionJobPermanently,
  IngestionJobError,
  markIngestionJobProcessing,
  recordIngestionDispatchOutcome,
  renewIngestionJobLease,
  resolveDispatchEpoch,
  TERMINAL_INGESTION_JOB_STATES,
  type BackoffOptions,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from './ingestionJobService';
import { isLocalHost } from './firebaseAdmin.js';
import { timingSafeStringCompare } from './adminWorkerRoutes.js';

export type IngestionOperationalEventType =
  | 'task_received'
  | 'auth_rejected'
  | 'invalid_payload'
  | 'missing_job_ignored'
  | 'dispatch_epoch_ignored'
  | 'lease_acquired'
  | 'duplicate_task_ignored'
  | 'processing_started'
  | 'processing_completed'
  | 'retry_scheduled'
  | 'retry_task_enqueued'
  | 'retry_task_enqueue_failed'
  | 'job_permanently_failed'
  | 'lease_expired_or_fenced'
  | 'lease_renewed'
  | 'lease_renewal_failed'
  | 'lease_watchdog_expired'
  | 'processor_unavailable';

export interface IngestionOperationalEvent {
  event: IngestionOperationalEventType;
  timestamp: string;
  jobId?: string;
  recordingId?: string;
  organizationId?: string | null;
  workerId?: string;
  leaseGeneration?: number;
  attemptCount?: number;
  status?: string;
  errorCode?: string;
  httpStatus?: number;
}

export type IngestionOperationalLogger = (event: IngestionOperationalEvent) => void;

export interface OidcTokenClaims {
  iss?: string;
  aud?: string | string[];
  email?: string;
  email_verified?: boolean;
  sub?: string;
}

export interface OidcTokenVerifier {
  verifyBearerToken(token: string, expectedAudience: string): Promise<OidcTokenClaims>;
}

export interface WorkerOidcConfig {
  expectedAudience: string;
  allowedServiceAccountEmails: string[];
  expectedIssuers?: string[];
}

export function createGoogleOidcVerifier(): OidcTokenVerifier {
  const client = new OAuth2Client();
  return {
    async verifyBearerToken(token: string, expectedAudience: string): Promise<OidcTokenClaims> {
      const ticket = await client.verifyIdToken({
        idToken: token,
        audience: expectedAudience,
      });
      const payload = ticket.getPayload();
      if (!payload) {
        throw new Error('Empty OIDC token payload.');
      }
      return {
        iss: payload.iss,
        aud: payload.aud,
        email: payload.email,
        email_verified: payload.email_verified,
        sub: payload.sub,
      };
    },
  };
}

export interface IngestionProcessorResult {
  outcome: 'completed' | 'retryable_failure' | 'permanent_failure';
  result?: IngestionJobResultMetadata;
  errorCode?: string;
  errorMessage?: string;
}

export interface IngestionProcessor {
  isReady?: () => boolean;
  process(context: {
    job: IngestionJob;
    workerId: string;
    leaseGeneration: number;
    abortSignal?: AbortSignal;
  }): Promise<IngestionProcessorResult>;
}

export interface LocalWorkerAuthEligibilityOptions {
  localEmulatorMode?: string;
  nodeEnv?: string;
  firestoreEmulatorHost?: string;
  storageEmulatorHost?: string;
  allowProductionResources?: string;
}

/**
 * Strict predicate that determines whether local-only worker secret authentication
 * is permitted. Fails closed unless all conditions are strictly satisfied:
 * 1. LOCAL_EMULATOR_MODE === 'true'
 * 2. NODE_ENV !== 'production'
 * 3. ALLOW_PRODUCTION_RESOURCES !== 'true'
 * 4. FIRESTORE_EMULATOR_HOST is non-empty and points strictly to a local loopback address
 * 5. FIREBASE_STORAGE_EMULATOR_HOST is non-empty and points strictly to a local loopback address
 */
export function isLocalWorkerAuthEligible(options?: LocalWorkerAuthEligibilityOptions): boolean {
  const localMode = options?.localEmulatorMode !== undefined
    ? options.localEmulatorMode
    : process.env.LOCAL_EMULATOR_MODE;
  if (localMode !== 'true') return false;

  const nodeEnv = options?.nodeEnv !== undefined
    ? options.nodeEnv
    : process.env.NODE_ENV;
  if (nodeEnv === 'production') return false;

  const allowProduction = options?.allowProductionResources !== undefined
    ? options.allowProductionResources
    : process.env.ALLOW_PRODUCTION_RESOURCES;
  if (allowProduction === 'true') return false;

  const fsHost = options?.firestoreEmulatorHost !== undefined
    ? options.firestoreEmulatorHost
    : process.env.FIRESTORE_EMULATOR_HOST;
  const storageHost = options?.storageEmulatorHost !== undefined
    ? options.storageEmulatorHost
    : process.env.FIREBASE_STORAGE_EMULATOR_HOST;

  if (!fsHost || !storageHost) return false;
  if (!isLocalHost(fsHost) || !isLocalHost(storageHost)) return false;

  return true;
}

export interface HeartbeatTimerHandle {
  unref?: () => void;
}

export interface HeartbeatScheduler {
  setTimeout(fn: () => void, delayMs: number): HeartbeatTimerHandle;
  clearTimeout(handle: HeartbeatTimerHandle): void;
}

export interface HeartbeatTimingConfig {
  leaseDurationMs: number;
  safetyMarginMs: number;
  renewIntervalMs: number;
}

export function computeHeartbeatTiming(params: {
  leaseDurationMs?: number;
  renewIntervalMs?: number;
  safetyMarginMs?: number;
}): HeartbeatTimingConfig {
  const leaseDurationMs =
    typeof params.leaseDurationMs === 'number' &&
    Number.isFinite(params.leaseDurationMs) &&
    params.leaseDurationMs > 0
      ? params.leaseDurationMs
      : DEFAULT_LEASE_DURATION_MS;

  const safetyMarginMs =
    typeof params.safetyMarginMs === 'number' &&
    Number.isFinite(params.safetyMarginMs) &&
    params.safetyMarginMs > 0
      ? Math.min(params.safetyMarginMs, Math.max(1, leaseDurationMs - 1))
      : Math.min(45_000, Math.max(1, Math.floor(leaseDurationMs * 0.25)));

  const defaultInterval = Math.max(1, Math.floor((leaseDurationMs - safetyMarginMs) / 2));
  const renewIntervalMs =
    typeof params.renewIntervalMs === 'number' &&
    Number.isFinite(params.renewIntervalMs) &&
    params.renewIntervalMs > 0
      ? params.renewIntervalMs
      : defaultInterval;

  return {
    leaseDurationMs,
    safetyMarginMs,
    renewIntervalMs,
  };
}

const DEFINITIVE_LEASE_ERROR_CODES = new Set([
  'STALE_WORKER_LEASE',
  'LEASE_EXPIRED',
  'JOB_NOT_FOUND',
  'COMPLETED_JOB_IMMUTABLE',
  'INVALID_JOB_TRANSITION',
]);

export function isDefinitiveLeaseError(err: unknown): boolean {
  return err instanceof IngestionJobError && DEFINITIVE_LEASE_ERROR_CODES.has(err.code);
}

export interface IngestionLeaseHeartbeatController {
  start(): void;
  stopAndAwaitInFlight(): Promise<void>;
  isInvalidated(): boolean;
  getInvalidationError(): Error | null;
  getLastConfirmedExpiresAtMs(): number;
  getAbortSignal(): AbortSignal;
}

export function createIngestionLeaseHeartbeat(params: {
  job: IngestionJob;
  workerId: string;
  persistence: IngestionJobPersistenceAdapter;
  leaseDurationMs?: number;
  renewIntervalMs?: number;
  safetyMarginMs?: number;
  nowProvider?: () => number;
  scheduler?: HeartbeatScheduler;
  renewLeaseFn?: typeof renewIngestionJobLease;
  emit: (partial: Omit<IngestionOperationalEvent, 'timestamp'>) => void;
}): IngestionLeaseHeartbeatController {
  const {
    job,
    workerId,
    persistence,
    nowProvider = () => Date.now(),
    scheduler = {
      setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    renewLeaseFn = renewIngestionJobLease,
    emit,
  } = params;

  const timing = computeHeartbeatTiming({
    leaseDurationMs: params.leaseDurationMs,
    renewIntervalMs: params.renewIntervalMs,
    safetyMarginMs: params.safetyMarginMs,
  });

  const initialExpiresMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : NaN;
  let lastConfirmedExpiresAtMs = Number.isFinite(initialExpiresMs) ? initialExpiresMs : 0;

  let stopped = false;
  let invalidated = false;
  let invalidationError: Error | null = null;
  let inFlightRenewal: Promise<void> | null = null;
  let renewTimer: HeartbeatTimerHandle | null = null;
  let watchdogTimer: HeartbeatTimerHandle | null = null;
  const abortController = new AbortController();

  const clearTimers = () => {
    if (renewTimer !== null) {
      scheduler.clearTimeout(renewTimer);
      renewTimer = null;
    }
    if (watchdogTimer !== null) {
      scheduler.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const invalidate = (err: Error, eventType: 'lease_expired_or_fenced' | 'lease_watchdog_expired' = 'lease_expired_or_fenced') => {
    if (invalidated) return;
    invalidated = true;
    invalidationError = err;
    clearTimers();
    if (!abortController.signal.aborted) {
      abortController.abort(err);
    }
    emit({
      event: eventType,
      jobId: job.jobId,
      recordingId: job.recordingId,
      organizationId: job.organizationId,
      workerId,
      leaseGeneration: job.leaseGeneration,
      errorCode: err instanceof IngestionJobError ? err.code : 'LEASE_EXPIRED',
    });
  };

  const checkWatchdogBoundary = (): boolean => {
    if (stopped || invalidated) return true;
    const nowMs = nowProvider();
    if (!Number.isFinite(lastConfirmedExpiresAtMs) || nowMs >= lastConfirmedExpiresAtMs - timing.safetyMarginMs) {
      invalidate(
        new IngestionJobError(
          'LEASE_EXPIRED',
          `Worker lease watchdog triggered before confirmed expiry (${new Date(lastConfirmedExpiresAtMs).toISOString()}).`
        ),
        'lease_watchdog_expired'
      );
      return true;
    }
    return false;
  };

  const scheduleWatchdog = () => {
    if (watchdogTimer !== null) {
      scheduler.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    if (stopped || invalidated) return;
    const deadlineMs = lastConfirmedExpiresAtMs - timing.safetyMarginMs;
    const delayMs = Math.max(0, deadlineMs - nowProvider());
    watchdogTimer = scheduler.setTimeout(() => {
      watchdogTimer = null;
      if (stopped || invalidated) return;
      if (!checkWatchdogBoundary()) {
        scheduleWatchdog();
      }
    }, delayMs);
    if (typeof watchdogTimer?.unref === 'function') {
      watchdogTimer.unref();
    }
  };

  const scheduleNextRenewal = () => {
    if (renewTimer !== null) {
      scheduler.clearTimeout(renewTimer);
      renewTimer = null;
    }
    if (stopped || invalidated) return;
    const timeToMargin = lastConfirmedExpiresAtMs - timing.safetyMarginMs - nowProvider();
    if (timeToMargin <= 0) {
      checkWatchdogBoundary();
      return;
    }
    const delayMs = Math.max(1, Math.min(timing.renewIntervalMs, timeToMargin));
    renewTimer = scheduler.setTimeout(() => {
      renewTimer = null;
      if (stopped || invalidated) return;
      void triggerRenewal();
    }, delayMs);
    if (typeof renewTimer?.unref === 'function') {
      renewTimer.unref();
    }
  };

  const triggerRenewal = (): Promise<void> => {
    if (stopped || invalidated) return Promise.resolve();
    if (inFlightRenewal !== null) return inFlightRenewal;
    if (checkWatchdogBoundary()) return Promise.resolve();

    const p = (async () => {
      try {
        const renewed = await renewLeaseFn({
          jobId: job.jobId,
          workerId,
          leaseGeneration: job.leaseGeneration,
          leaseDurationMs: timing.leaseDurationMs,
          persistence,
          now: nowProvider(),
        });
        // Late renewal response must never revive an already stopped or invalidated heartbeat
        if (stopped || invalidated) return;

        const nextExpiresMs = renewed.leaseExpiresAt ? Date.parse(renewed.leaseExpiresAt) : NaN;
        if (Number.isFinite(nextExpiresMs) && nextExpiresMs > lastConfirmedExpiresAtMs) {
          lastConfirmedExpiresAtMs = nextExpiresMs;
          scheduleWatchdog();
        }
        emit({
          event: 'lease_renewed',
          jobId: job.jobId,
          recordingId: job.recordingId,
          organizationId: job.organizationId,
          workerId,
          leaseGeneration: job.leaseGeneration,
        });
      } catch (err: any) {
        if (stopped || invalidated) return;
        if (isDefinitiveLeaseError(err)) {
          invalidate(err);
        } else {
          // Transient error: never extend lastConfirmedExpiresAtMs; watchdog remains the boundary
          emit({
            event: 'lease_renewal_failed',
            jobId: job.jobId,
            recordingId: job.recordingId,
            organizationId: job.organizationId,
            workerId,
            leaseGeneration: job.leaseGeneration,
            errorCode: err instanceof IngestionJobError ? err.code : 'TRANSIENT_RENEWAL_ERROR',
          });
        }
      } finally {
        inFlightRenewal = null;
        if (!stopped && !invalidated) {
          scheduleNextRenewal();
        }
      }
    })();

    inFlightRenewal = p;
    return p;
  };

  return {
    start() {
      if (stopped || invalidated) return;
      if (!checkWatchdogBoundary()) {
        scheduleWatchdog();
        scheduleNextRenewal();
      }
    },
    async stopAndAwaitInFlight() {
      stopped = true;
      clearTimers();
      // If already invalidated (e.g., watchdog fired or definitive lease error), do not block on
      // a potentially hanging renewal: the route will return 409 without mutating job state.
      if (!invalidated && inFlightRenewal !== null) {
        const remainingAuthorityMs = Number.isFinite(lastConfirmedExpiresAtMs)
          ? Math.max(0, lastConfirmedExpiresAtMs - timing.safetyMarginMs - nowProvider())
          : 0;
        let shutdownTimer: HeartbeatTimerHandle | null = null;
        let timedOut = false;
        const timeoutPromise = new Promise<void>((resolve) => {
          shutdownTimer = scheduler.setTimeout(() => {
            timedOut = true;
            resolve();
          }, remainingAuthorityMs);
          if (typeof shutdownTimer?.unref === 'function') {
            shutdownTimer.unref();
          }
        });

        try {
          await Promise.race([inFlightRenewal, timeoutPromise]);
        } catch {
          // Errors are handled inside triggerRenewal
        } finally {
          if (shutdownTimer !== null) {
            scheduler.clearTimeout(shutdownTimer);
            shutdownTimer = null;
          }
        }

        if (timedOut && !invalidated) {
          invalidate(
            new IngestionJobError(
              'LEASE_EXPIRED',
              'In-flight lease renewal did not settle before safety-margin deadline during worker shutdown.'
            ),
            'lease_watchdog_expired'
          );
        }
      }
      // Final boundary check: if confirmed authority expired while stopping, mark invalidated
      if (!invalidated) {
        const nowMs = nowProvider();
        if (!Number.isFinite(lastConfirmedExpiresAtMs) || nowMs >= lastConfirmedExpiresAtMs - timing.safetyMarginMs) {
          invalidate(
            new IngestionJobError(
              'LEASE_EXPIRED',
              'Worker lease authority expired before transition.'
            ),
            'lease_watchdog_expired'
          );
        }
      }
    },
    isInvalidated: () => invalidated,
    getInvalidationError: () => invalidationError,
    getLastConfirmedExpiresAtMs: () => lastConfirmedExpiresAtMs,
    getAbortSignal: () => abortController.signal,
  };
}

export interface RegisterIngestionWorkerRoutesDeps {
  app: express.Express;
  persistence: IngestionJobPersistenceAdapter;
  processor: IngestionProcessor | null;
  oidcConfig: WorkerOidcConfig | null;
  oidcVerifier?: OidcTokenVerifier;
  logger?: IngestionOperationalLogger;
  workerId?: string;
  leaseDurationMs?: number;
  heartbeatRenewIntervalMs?: number;
  heartbeatSafetyMarginMs?: number;
  heartbeatScheduler?: HeartbeatScheduler;
  renewLeaseFn?: typeof renewIngestionJobLease;
  backoffOptions?: BackoffOptions;
  nowProvider?: () => number;
  localAuthEligibilityOptions?: LocalWorkerAuthEligibilityOptions;
  localWorkerSecret?: string;
  monitoredDiscoveryPersistence?: import('./transcriptPublicationGate').MonitoredDiscoveryCompletionPersistence;
  queueAdapter?: IngestionQueueAdapter;
  reconcilerGuaranteed?: boolean;
  shutdownSignal?: AbortSignal;
  isShuttingDown?: () => boolean;
  trackOperation?: <T>(fn: () => Promise<T>) => Promise<T>;
}

const DEFAULT_GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

function defaultLogger(event: IngestionOperationalEvent): void {
  console.log(JSON.stringify(event));
}

export function registerIngestionWorkerRoutes(deps: RegisterIngestionWorkerRoutesDeps): void {
  const {
    app,
    persistence,
    processor,
    oidcConfig,
    oidcVerifier = createGoogleOidcVerifier(),
    logger = defaultLogger,
    workerId = `worker-${process.pid}`,
    leaseDurationMs,
    heartbeatRenewIntervalMs,
    heartbeatSafetyMarginMs,
    heartbeatScheduler,
    renewLeaseFn,
    backoffOptions,
    nowProvider = () => Date.now(),
    localAuthEligibilityOptions,
    localWorkerSecret,
    monitoredDiscoveryPersistence,
    queueAdapter,
    reconcilerGuaranteed = false,
    shutdownSignal,
    isShuttingDown,
    trackOperation,
  } = deps;

  const emit = (partial: Omit<IngestionOperationalEvent, 'timestamp'>) => {
    logger({
      ...partial,
      timestamp: new Date(nowProvider()).toISOString(),
    });
  };

  app.post('/api/internal/workers/ingestion', async (req: any, res: express.Response) => {
    const execute = async () => {
    const nowMs = nowProvider();

    const authHeader =
      typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
    if (!authHeader.startsWith('Bearer ')) {
      emit({
        event: 'auth_rejected',
        errorCode: 'MISSING_BEARER_TOKEN',
        httpStatus: 401,
      });
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Bearer authentication token is required.',
      });
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      emit({
        event: 'auth_rejected',
        errorCode: 'EMPTY_BEARER_TOKEN',
        httpStatus: 401,
      });
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Bearer authentication token is required.',
      });
    }

    // --- Authentication Bridge ---
    let isAuthenticated = false;

    // 1. Evaluate Local Emulator Worker Secret path (strict fail-closed checks)
    const isLocalEligible = isLocalWorkerAuthEligible(localAuthEligibilityOptions);
    if (isLocalEligible) {
      const configuredSecret = (
        localWorkerSecret !== undefined
          ? localWorkerSecret
          : process.env.INTERNAL_WORKER_SECRET || ''
      ).trim();

      if (configuredSecret && timingSafeStringCompare(token, configuredSecret)) {
        isAuthenticated = true;
      }
    }

    // 2. If not authenticated via local worker secret, proceed to Production OIDC verification
    if (!isAuthenticated) {
      if (
        !oidcConfig ||
        !oidcConfig.expectedAudience ||
        !Array.isArray(oidcConfig.allowedServiceAccountEmails) ||
        oidcConfig.allowedServiceAccountEmails.length === 0
      ) {
        emit({
          event: 'auth_rejected',
          errorCode: isLocalEligible ? 'UNAUTHORIZED_WORKER_CREDENTIALS' : 'OIDC_CONFIG_UNAVAILABLE',
          httpStatus: isLocalEligible ? 403 : 500,
        });
        return res.status(isLocalEligible ? 403 : 500).json({
          error: isLocalEligible ? 'Forbidden' : 'Internal Server Error',
          message: isLocalEligible
            ? 'Invalid worker credentials.'
            : 'Worker authentication is not configured.',
        });
      }

      try {
        const claims = await oidcVerifier.verifyBearerToken(token, oidcConfig.expectedAudience);
        const allowedIssuers = oidcConfig.expectedIssuers ?? DEFAULT_GOOGLE_ISSUERS;
        if (!claims.iss || !allowedIssuers.includes(claims.iss)) {
          emit({
            event: 'auth_rejected',
            errorCode: 'INVALID_ISSUER',
            httpStatus: 403,
          });
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Invalid token issuer.',
          });
        }

        const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!audiences.includes(oidcConfig.expectedAudience)) {
          emit({
            event: 'auth_rejected',
            errorCode: 'INVALID_AUDIENCE',
            httpStatus: 403,
          });
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Invalid token audience.',
          });
        }

        const normalizedAllowed = new Set(
          oidcConfig.allowedServiceAccountEmails.map((e) => e.toLowerCase().trim())
        );
        const claimEmail = (claims.email ?? '').toLowerCase().trim();
        if (!claimEmail || claims.email_verified !== true || !normalizedAllowed.has(claimEmail)) {
          emit({
            event: 'auth_rejected',
            errorCode: 'UNAUTHORIZED_SERVICE_IDENTITY',
            httpStatus: 403,
          });
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Unauthorized worker service identity.',
          });
        }
        isAuthenticated = true;
      } catch {
        emit({
          event: 'auth_rejected',
          errorCode: 'OIDC_VERIFICATION_FAILED',
          httpStatus: 403,
        });
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Token verification failed.',
        });
      }
    }

    const jobId = typeof req.body?.jobId === 'string' ? req.body.jobId.trim() : '';
    const rawDispatchEpoch = req.body?.dispatchEpoch;
    const hasExplicitEpoch = rawDispatchEpoch !== undefined && rawDispatchEpoch !== null;
    const invalidExplicitEpoch =
      hasExplicitEpoch &&
      (typeof rawDispatchEpoch !== 'number' ||
        !Number.isInteger(rawDispatchEpoch) ||
        rawDispatchEpoch < 0);

    if (!jobId || invalidExplicitEpoch) {
      emit({
        event: 'invalid_payload',
        jobId: jobId || undefined,
        workerId,
        errorCode: !jobId ? 'MISSING_JOB_ID' : 'INVALID_DISPATCH_EPOCH',
        httpStatus: 200,
      });
      return res.status(200).json({
        ignored: true,
        reason: 'invalid_payload',
      });
    }

    // Load canonical job from persistence; never trust payload tenant/recording/status/lease
    let canonicalJob: IngestionJob | null;
    try {
      canonicalJob = await persistence.runTransaction((tx) => tx.getJob(jobId));
    } catch {
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to load ingestion job.',
      });
    }

    if (!canonicalJob) {
      emit({
        event: 'missing_job_ignored',
        jobId,
        workerId,
        errorCode: 'JOB_NOT_FOUND',
        httpStatus: 200,
      });
      return res.status(200).json({
        ignored: true,
        reason: 'job_not_found',
      });
    }

    emit({
      event: 'task_received',
      jobId: canonicalJob.jobId,
      recordingId: canonicalJob.recordingId,
      organizationId: canonicalJob.organizationId,
      workerId,
      status: canonicalJob.status,
    });

    if (
      TERMINAL_INGESTION_JOB_STATES.has(canonicalJob.status) ||
      canonicalJob.status === 'failed'
    ) {
      emit({
        event: 'duplicate_task_ignored',
        jobId: canonicalJob.jobId,
        recordingId: canonicalJob.recordingId,
        organizationId: canonicalJob.organizationId,
        workerId,
        status: canonicalJob.status,
        httpStatus: 200,
      });
      return res.status(200).json({
        status: canonicalJob.status,
        ignored: true,
      });
    }

    // Validate payload dispatchEpoch against authoritative Firestore job state before acquiring a lease.
    const canonicalEpoch = resolveDispatchEpoch(canonicalJob);
    if (hasExplicitEpoch) {
      if (rawDispatchEpoch !== canonicalEpoch) {
        emit({
          event: 'dispatch_epoch_ignored',
          jobId: canonicalJob.jobId,
          recordingId: canonicalJob.recordingId,
          organizationId: canonicalJob.organizationId,
          workerId,
          status: canonicalJob.status,
          errorCode: 'OBSOLETE_DISPATCH_EPOCH',
          httpStatus: 200,
        });
        return res.status(200).json({
          status: canonicalJob.status,
          ignored: true,
          reason: 'obsolete_dispatch_epoch',
        });
      }
    } else if (canonicalEpoch > 0 && canonicalJob.dispatchStatus === 'dispatched') {
      // Legacy payload without dispatchEpoch cannot override a newer durably dispatched epoch
      emit({
        event: 'dispatch_epoch_ignored',
        jobId: canonicalJob.jobId,
        recordingId: canonicalJob.recordingId,
        organizationId: canonicalJob.organizationId,
        workerId,
        status: canonicalJob.status,
        errorCode: 'OBSOLETE_LEGACY_DISPATCH',
        httpStatus: 200,
      });
      return res.status(200).json({
        status: canonicalJob.status,
        ignored: true,
        reason: 'obsolete_legacy_dispatch',
      });
    }

    // Fail-closed shutdown check BEFORE acquiring any lease or mutating job state.
    if (isShuttingDown?.() || shutdownSignal?.aborted) {
      return res.status(503).json({
        error: 'Service Unavailable',
        code: 'WORKER_SHUTTING_DOWN',
        message: 'Worker is shutting down and not accepting new tasks.',
      });
    }

    // Fail-closed processor readiness check BEFORE acquiring any lease or mutating job state.
    // Never allow client payloads or headers to override server-side processor readiness.
    const isProcessorReady = Boolean(
      processor && (typeof processor.isReady !== 'function' || processor.isReady())
    );
    if (!isProcessorReady) {
      emit({
        event: 'processor_unavailable',
        jobId: canonicalJob.jobId,
        recordingId: canonicalJob.recordingId,
        organizationId: canonicalJob.organizationId,
        workerId,
        status: canonicalJob.status,
        errorCode: 'PROCESSOR_UNAVAILABLE',
        httpStatus: 503,
      });
      return res.status(503).json({
        error: 'Service Unavailable',
        code: 'PROCESSOR_UNAVAILABLE',
        message: 'Ingestion processor is not ready.',
      });
    }

    let leasedJob: IngestionJob;
    try {
      leasedJob = await acquireIngestionJobLease({
        jobId: canonicalJob.jobId,
        workerId,
        leaseDurationMs,
        persistence,
        now: nowMs,
      });
    } catch (err: any) {
      if (err instanceof IngestionJobError) {
        if (err.code === 'LEASE_CONFLICT') {
          if (canonicalJob.status === 'retry_wait' && queueAdapter) {
            const retryTaskId =
              canonicalJob.dispatchTaskId ?? buildQueueTaskId(canonicalJob.jobId, canonicalEpoch);
            try {
              const enq = await queueAdapter.enqueueTask({
                jobId: canonicalJob.jobId,
                taskId: retryTaskId,
                recordingId: canonicalJob.recordingId,
                organizationId: canonicalJob.organizationId,
                userId: canonicalJob.userId,
                jobType: canonicalJob.jobType,
                dispatchEpoch: canonicalEpoch,
                scheduleTimeIso: canonicalJob.nextAttemptAt,
                idempotencyKey: `${canonicalJob.idempotencyKey}:retry:${canonicalEpoch}`,
              });
              if (enq.alreadyExists && enq.verifiedLogicalTask !== true) {
                throw new Error('Existing retry task failed logical identity verification.');
              }
              await recordIngestionDispatchOutcome({
                jobId: canonicalJob.jobId,
                expectedEpoch: canonicalEpoch,
                outcome: 'dispatched',
                taskId: retryTaskId,
                taskName: enq.taskName,
                persistence,
                now: nowProvider(),
              });
              emit({
                event: 'duplicate_task_ignored',
                jobId: canonicalJob.jobId,
                recordingId: canonicalJob.recordingId,
                organizationId: canonicalJob.organizationId,
                workerId,
                status: canonicalJob.status,
                errorCode: err.code,
                httpStatus: 200,
              });
              return res.status(200).json({
                status: canonicalJob.status,
                ignored: true,
                reason: 'retry_wait_scheduled',
              });
            } catch (enqueueErr: any) {
              await recordIngestionDispatchOutcome({
                jobId: canonicalJob.jobId,
                expectedEpoch: canonicalEpoch,
                outcome: 'failed',
                taskId: retryTaskId,
                errorMessage: enqueueErr?.message ?? 'Retry scheduling verification failed.',
                persistence,
                now: nowProvider(),
              }).catch(() => {});
              emit({
                event: 'retry_task_enqueue_failed',
                jobId: canonicalJob.jobId,
                recordingId: canonicalJob.recordingId,
                organizationId: canonicalJob.organizationId,
                workerId,
                status: canonicalJob.status,
                errorCode: 'QUEUE_ENQUEUE_FAILED',
                httpStatus: 503,
              });
              return res.status(503).json({
                error: 'Service Unavailable',
                message: 'Retry task scheduling not yet durably confirmed.',
              });
            }
          }

          if (
            (canonicalJob.status === 'leased' || canonicalJob.status === 'processing') &&
            reconcilerGuaranteed
          ) {
            emit({
              event: 'duplicate_task_ignored',
              jobId: canonicalJob.jobId,
              recordingId: canonicalJob.recordingId,
              organizationId: canonicalJob.organizationId,
              workerId,
              status: canonicalJob.status,
              errorCode: err.code,
              httpStatus: 200,
            });
            return res.status(200).json({
              status: canonicalJob.status,
              ignored: true,
              reason: 'active_lease_duplicate',
            });
          }

          emit({
            event: 'duplicate_task_ignored',
            jobId: canonicalJob.jobId,
            recordingId: canonicalJob.recordingId,
            organizationId: canonicalJob.organizationId,
            workerId,
            errorCode: err.code,
            httpStatus: 409,
          });
          return res.status(409).json({
            error: 'Conflict',
            message: 'Job is currently leased or awaiting retry window.',
          });
        }
        if (err.code === 'MAX_ATTEMPTS_EXCEEDED') {
          const exhaustion = await exhaustIngestionJobLeaseRecovery({
            jobId: canonicalJob.jobId,
            persistence,
            now: nowMs,
          }).catch(() => ({ job: null, transitioned: false }));
          emit({
            event: 'job_permanently_failed',
            jobId: canonicalJob.jobId,
            recordingId: canonicalJob.recordingId,
            organizationId: canonicalJob.organizationId,
            workerId,
            errorCode: exhaustion.transitioned ? 'MAX_LEASE_RECOVERIES_EXCEEDED' : err.code,
            httpStatus: 200,
          });
          return res.status(200).json({
            status: 'failed',
            ignored: true,
            ...(exhaustion.transitioned ? { reason: 'max_lease_recoveries_exhausted' } : {}),
          });
        }
      }
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to acquire worker lease.',
      });
    }

    emit({
      event: 'lease_acquired',
      jobId: leasedJob.jobId,
      recordingId: leasedJob.recordingId,
      organizationId: leasedJob.organizationId,
      workerId,
      leaseGeneration: leasedJob.leaseGeneration,
      attemptCount: leasedJob.attemptCount,
    });

    let processingJob: IngestionJob;
    try {
      processingJob = await markIngestionJobProcessing({
        jobId: leasedJob.jobId,
        workerId,
        leaseGeneration: leasedJob.leaseGeneration,
        persistence,
        now: nowProvider(),
      });
    } catch (err: any) {
      if (
        err instanceof IngestionJobError &&
        (err.code === 'STALE_WORKER_LEASE' || err.code === 'LEASE_EXPIRED')
      ) {
        emit({
          event: 'lease_expired_or_fenced',
          jobId: leasedJob.jobId,
          recordingId: leasedJob.recordingId,
          organizationId: leasedJob.organizationId,
          workerId,
          leaseGeneration: leasedJob.leaseGeneration,
          errorCode: err.code,
          httpStatus: 409,
        });
        return res.status(409).json({
          error: 'Conflict',
          message: 'Worker lease is no longer valid.',
        });
      }
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to transition job to processing.',
      });
    }

    emit({
      event: 'processing_started',
      jobId: processingJob.jobId,
      recordingId: processingJob.recordingId,
      organizationId: processingJob.organizationId,
      workerId,
      leaseGeneration: processingJob.leaseGeneration,
      attemptCount: processingJob.attemptCount,
    });

    const heartbeat = createIngestionLeaseHeartbeat({
      job: processingJob,
      workerId,
      persistence,
      leaseDurationMs,
      renewIntervalMs: heartbeatRenewIntervalMs,
      safetyMarginMs: heartbeatSafetyMarginMs,
      nowProvider,
      scheduler: heartbeatScheduler,
      renewLeaseFn,
      emit,
    });

    let procResult: IngestionProcessorResult;
    heartbeat.start();

    const combinedAbortController = new AbortController();
    const hbSignal = heartbeat.getAbortSignal();
    const forwardAbort = (reason: unknown) => {
      if (!combinedAbortController.signal.aborted) {
        combinedAbortController.abort(reason);
      }
    };
    const onHbAbort = () => forwardAbort(hbSignal.reason);
    const onShutdownAbort = () =>
      forwardAbort(shutdownSignal?.reason ?? new Error('Worker shutting down.'));

    if (hbSignal.aborted) {
      forwardAbort(hbSignal.reason);
    } else {
      hbSignal.addEventListener('abort', onHbAbort, { once: true });
    }
    if (shutdownSignal) {
      if (shutdownSignal.aborted) {
        onShutdownAbort();
      } else {
        shutdownSignal.addEventListener('abort', onShutdownAbort, { once: true });
      }
    }

    try {
      procResult = await processor.process({
        job: processingJob,
        workerId,
        leaseGeneration: processingJob.leaseGeneration,
        abortSignal: combinedAbortController.signal,
      });
    } catch (err: any) {
      procResult = {
        outcome: 'retryable_failure',
        errorCode: 'PROCESSOR_EXCEPTION',
        errorMessage: err?.message ? String(err.message) : 'Unexpected processor error.',
      };
    } finally {
      hbSignal.removeEventListener('abort', onHbAbort);
      shutdownSignal?.removeEventListener('abort', onShutdownAbort);
      await heartbeat.stopAndAwaitInFlight();
    }

    if (shutdownSignal?.aborted && !heartbeat.isInvalidated()) {
      return res.status(503).json({
        error: 'Service Unavailable',
        code: 'WORKER_SHUTTING_DOWN',
        message: 'Worker shutting down; task interrupted before durable completion.',
      });
    }

    if (heartbeat.isInvalidated()) {
      const invErr = heartbeat.getInvalidationError();
      emit({
        event: 'lease_expired_or_fenced',
        jobId: processingJob.jobId,
        recordingId: processingJob.recordingId,
        organizationId: processingJob.organizationId,
        workerId,
        leaseGeneration: processingJob.leaseGeneration,
        errorCode: invErr instanceof IngestionJobError ? invErr.code : 'LEASE_EXPIRED',
        httpStatus: 409,
      });
      return res.status(409).json({
        error: 'Conflict',
        message: 'Worker lease expired or was reassigned.',
      });
    }

    try {
      if (procResult.outcome === 'completed') {
        const completed = await completeIngestionJobWithProvenance({
          jobId: processingJob.jobId,
          workerId,
          leaseGeneration: processingJob.leaseGeneration,
          result: procResult.result ?? {},
          expectedProvenance: {
            requireProvenance: true,
            recordingId: processingJob.recordingId,
            contentHash: processingJob.contentHash,
          },
          persistence,
          monitoredDiscoveryPersistence,
          now: nowProvider(),
        });
        emit({
          event: 'processing_completed',
          jobId: completed.jobId,
          recordingId: completed.recordingId,
          organizationId: completed.organizationId,
          workerId,
          leaseGeneration: completed.leaseGeneration,
          status: completed.status,
          httpStatus: 200,
        });
        return res.status(200).json({
          status: completed.status,
          jobId: completed.jobId,
        });
      }

      if (procResult.outcome === 'permanent_failure') {
        const failed = await failIngestionJobPermanently({
          jobId: processingJob.jobId,
          workerId,
          leaseGeneration: processingJob.leaseGeneration,
          errorCode: procResult.errorCode ?? 'PERMANENT_FAILURE',
          errorMessage: procResult.errorMessage ?? 'Permanent processor failure.',
          persistence,
          now: nowProvider(),
        });
        emit({
          event: 'job_permanently_failed',
          jobId: failed.jobId,
          recordingId: failed.recordingId,
          organizationId: failed.organizationId,
          workerId,
          leaseGeneration: failed.leaseGeneration,
          errorCode: failed.lastErrorCode ?? undefined,
          status: failed.status,
          httpStatus: 200,
        });
        return res.status(200).json({
          status: failed.status,
          jobId: failed.jobId,
        });
      }

      // Retryable failure
      const failedAttempt = await failIngestionJobAttempt({
        jobId: processingJob.jobId,
        workerId,
        leaseGeneration: processingJob.leaseGeneration,
        errorCode: procResult.errorCode ?? 'RETRYABLE_FAILURE',
        errorMessage: procResult.errorMessage ?? 'Retryable processor failure.',
        backoffOptions,
        persistence,
        now: nowProvider(),
      });

      if (failedAttempt.status === 'retry_wait') {
        if (queueAdapter) {
          const nextEpoch = resolveDispatchEpoch(failedAttempt);
          const retryTaskId =
            failedAttempt.dispatchTaskId ?? buildQueueTaskId(failedAttempt.jobId, nextEpoch);
          try {
            const enqueueRes = await queueAdapter.enqueueTask({
              jobId: failedAttempt.jobId,
              taskId: retryTaskId,
              recordingId: failedAttempt.recordingId,
              organizationId: failedAttempt.organizationId,
              userId: failedAttempt.userId,
              jobType: failedAttempt.jobType,
              dispatchEpoch: nextEpoch,
              scheduleTimeIso: failedAttempt.nextAttemptAt,
              idempotencyKey: `${failedAttempt.idempotencyKey}:retry:${nextEpoch}`,
            });
            if (enqueueRes.alreadyExists && enqueueRes.verifiedLogicalTask !== true) {
              throw new Error(
                `Retry queue task "${retryTaskId}" already exists but failed logical identity verification.`
              );
            }
            await recordIngestionDispatchOutcome({
              jobId: failedAttempt.jobId,
              expectedEpoch: nextEpoch,
              outcome: 'dispatched',
              taskId: retryTaskId,
              taskName: enqueueRes.taskName,
              persistence,
              now: nowProvider(),
            });
            emit({
              event: 'retry_task_enqueued',
              jobId: failedAttempt.jobId,
              recordingId: failedAttempt.recordingId,
              organizationId: failedAttempt.organizationId,
              workerId,
              leaseGeneration: failedAttempt.leaseGeneration,
              attemptCount: failedAttempt.attemptCount,
              errorCode: failedAttempt.lastErrorCode ?? undefined,
              status: failedAttempt.status,
              httpStatus: 200,
            });
            emit({
              event: 'retry_scheduled',
              jobId: failedAttempt.jobId,
              recordingId: failedAttempt.recordingId,
              organizationId: failedAttempt.organizationId,
              workerId,
              leaseGeneration: failedAttempt.leaseGeneration,
              attemptCount: failedAttempt.attemptCount,
              errorCode: failedAttempt.lastErrorCode ?? undefined,
              status: failedAttempt.status,
              httpStatus: 200,
            });
            return res.status(200).json({
              status: failedAttempt.status,
              jobId: failedAttempt.jobId,
              dispatchEpoch: nextEpoch,
              retryScheduled: true,
            });
          } catch (enqueueErr: any) {
            await recordIngestionDispatchOutcome({
              jobId: failedAttempt.jobId,
              expectedEpoch: nextEpoch,
              outcome: 'failed',
              taskId: retryTaskId,
              errorMessage: enqueueErr?.message ?? 'Retry queue dispatch failed.',
              persistence,
              now: nowProvider(),
            }).catch(() => {});
            emit({
              event: 'retry_task_enqueue_failed',
              jobId: failedAttempt.jobId,
              recordingId: failedAttempt.recordingId,
              organizationId: failedAttempt.organizationId,
              workerId,
              leaseGeneration: failedAttempt.leaseGeneration,
              attemptCount: failedAttempt.attemptCount,
              errorCode: 'QUEUE_ENQUEUE_FAILED',
              status: failedAttempt.status,
              httpStatus: 503,
            });
            return res.status(503).json({
              status: failedAttempt.status,
              jobId: failedAttempt.jobId,
              retryScheduled: false,
            });
          }
        }

        emit({
          event: 'retry_scheduled',
          jobId: failedAttempt.jobId,
          recordingId: failedAttempt.recordingId,
          organizationId: failedAttempt.organizationId,
          workerId,
          leaseGeneration: failedAttempt.leaseGeneration,
          attemptCount: failedAttempt.attemptCount,
          errorCode: failedAttempt.lastErrorCode ?? undefined,
          status: failedAttempt.status,
          httpStatus: 503,
        });
        return res.status(503).json({
          status: failedAttempt.status,
          jobId: failedAttempt.jobId,
        });
      }

      emit({
        event: 'job_permanently_failed',
        jobId: failedAttempt.jobId,
        recordingId: failedAttempt.recordingId,
        organizationId: failedAttempt.organizationId,
        workerId,
        leaseGeneration: failedAttempt.leaseGeneration,
        attemptCount: failedAttempt.attemptCount,
        errorCode: failedAttempt.lastErrorCode ?? undefined,
        status: failedAttempt.status,
        httpStatus: 200,
      });
      return res.status(200).json({
        status: failedAttempt.status,
        jobId: failedAttempt.jobId,
      });
    } catch (err: any) {
      if (
        err instanceof IngestionJobError &&
        (err.code === 'STALE_WORKER_LEASE' ||
          err.code === 'LEASE_EXPIRED' ||
          err.code === 'COMPLETED_JOB_IMMUTABLE')
      ) {
        emit({
          event: 'lease_expired_or_fenced',
          jobId: processingJob.jobId,
          recordingId: processingJob.recordingId,
          organizationId: processingJob.organizationId,
          workerId,
          leaseGeneration: processingJob.leaseGeneration,
          errorCode: err.code,
          httpStatus: 409,
        });
        return res.status(409).json({
          error: 'Conflict',
          message: 'Worker lease expired or was reassigned.',
        });
      }
      if (!res.headersSent && !res.writableEnded) {
        return res.status(500).json({
          error: 'Internal Server Error',
          message: 'Failed to persist worker outcome.',
        });
      }
    }
    };
    return trackOperation ? trackOperation(execute) : execute();
  });
}

