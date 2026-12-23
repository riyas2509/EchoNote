/**
 * EchoNote Monitored Source Autonomous Dispatch Service, Task Worker & Recovery Reaper
 *
 * Phase 2, Step C.5B.3:
 * 1. MonitoredSourceDispatcher:
 *    - Queries due active schedules with bounded pagination.
 *    - Claims schedules atomically and creates/recovers deterministic dispatches.
 *    - Enqueues deterministic Cloud Tasks with source identity, slot, and generation.
 *    - Safely handles ALREADY_EXISTS and ambiguous enqueue responses.
 * 2. MonitoredSourceSyncWorker:
 *    - Authenticates requests with OIDC verification.
 *    - Validates task payload against durable dispatch and source records.
 *    - Enforces tenant isolation and rejects stale fencing generations.
 *    - Handles idempotent replay of terminal dispatches.
 *    - Transitions dispatch to running and coordinates execution.
 * 3. MonitoredSourceRecoveryReaper:
 *    - Bounded recovery of expired dispatches.
 *    - Re-reads durable state and verifies current fencing token before mutating.
 *    - Recovers interrupted claimed and running dispatches with retry limits.
 *    - Protects terminal states (completed, abandoned) from regression.
 */

import type { Express, Request, Response } from 'express';
import type {
  MonitoredSourceDispatchRecord,
  MonitoredSourceDispatchStatus,
  MonitoredSourceRecord,
  SourceSyncScheduleRecord,
} from '../types.js';
import {
  assertNoCredentialsInMetadata,
  MonitoredSourceError,
} from './monitoredSourceService.js';
import {
  buildDispatchId,
  type MonitoredSourceOutboxPersistenceAdapter,
} from './monitoredSourceFirestoreAdapter.js';
import {
  buildCloudTasksParent,
  buildCloudTasksTaskName,
  classifyCloudTasksError,
  isCloudTasksAlreadyExistsError,
  validateCloudTasksConfig,
  type CloudTasksClientLike,
  type CloudTasksHttpTaskPayload,
  type CloudTasksQueueConfig,
} from './cloudTasksQueueAdapter.js';
import {
  createGoogleOidcVerifier,
  type OidcTokenVerifier,
  type WorkerOidcConfig,
} from './ingestionWorkerRoutes.js';
import {
  authenticateInternalWorker,
  type InternalWorkerAuthOptions,
} from './adminWorkerRoutes.js';

// ============================================================================
// Constants & Defaults
// ============================================================================

export const DEFAULT_DISPATCH_CLAIM_DURATION_MS = 120_000; // 2 minutes for dispatcher claim
export const DEFAULT_WORKER_CLAIM_DURATION_MS = 600_000;   // 10 minutes for worker lease
export const DEFAULT_DISPATCH_BATCH_LIMIT = 25;
export const MAX_DISPATCH_BATCH_LIMIT = 100;
export const DEFAULT_MAX_RETRIES = 3;

const DEFAULT_GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

// ============================================================================
// Identity & Payload Helpers
// ============================================================================

export interface MonitoredSourceTaskPayload {
  sourceId: string;
  dispatchId: string;
  scheduledSlot: string | number;
  fencingToken: number;
}

/**
 * Builds a deterministic, RFC-compliant Cloud Tasks identifier
 * incorporating source identity, scheduled slot, and fencing generation.
 */
export function buildDeterministicTaskId(
  sourceId: string,
  scheduledSlot: string | number,
  fencingToken: number
): string {
  const cleanSource = sourceId.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanSlot = String(scheduledSlot).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return `disp_${cleanSource}_${cleanSlot}_gen${fencingToken}`;
}

/**
 * Validates and normalizes incoming task worker payload.
 * Rejects untrusted or malformed fields.
 */
export function validateMonitoredSourceTaskPayload(
  rawBody: unknown
): { valid: boolean; payload?: MonitoredSourceTaskPayload; error?: string } {
  if (!rawBody || typeof rawBody !== 'object') {
    return { valid: false, error: 'Request body must be a non-null object.' };
  }
  const body = rawBody as Record<string, any>;

  const sourceId = typeof body.sourceId === 'string' ? body.sourceId.trim() : '';
  if (!sourceId) {
    return { valid: false, error: 'sourceId must be a non-empty string.' };
  }

  const dispatchId = typeof body.dispatchId === 'string' ? body.dispatchId.trim() : '';
  if (!dispatchId) {
    return { valid: false, error: 'dispatchId must be a non-empty string.' };
  }

  const scheduledSlot = body.scheduledSlot;
  if (
    scheduledSlot === undefined ||
    scheduledSlot === null ||
    (typeof scheduledSlot !== 'string' && typeof scheduledSlot !== 'number') ||
    String(scheduledSlot).trim() === ''
  ) {
    return { valid: false, error: 'scheduledSlot must be a non-empty string or number.' };
  }

  const fencingToken = body.fencingToken;
  if (typeof fencingToken !== 'number' || !Number.isInteger(fencingToken) || fencingToken <= 0) {
    return { valid: false, error: 'fencingToken must be a positive integer.' };
  }

  return {
    valid: true,
    payload: {
      sourceId,
      dispatchId,
      scheduledSlot,
      fencingToken,
    },
  };
}

// ============================================================================
// Worker Runner Interface
// ============================================================================

export interface MonitoredSourceSyncContext {
  source: MonitoredSourceRecord;
  dispatch: MonitoredSourceDispatchRecord;
  schedule: SourceSyncScheduleRecord;
  workerId: string;
  fencingToken: number;
  abortSignal?: AbortSignal;
}

export interface MonitoredSourceSyncWorkerResult {
  outcome: 'completed' | 'retryable_failure' | 'permanent_failure' | 'incomplete';
  error?: string;
  nextSyncAt?: string;
}

export interface MonitoredSourceSyncWorkerRunner {
  run(context: MonitoredSourceSyncContext): Promise<MonitoredSourceSyncWorkerResult>;
}

/**
 * Test-only no-op runner for unit test environments.
 * Must NEVER be used as a production default.
 * @internal
 */
export function createTestOnlyNoOpSyncWorkerRunner(): MonitoredSourceSyncWorkerRunner {
  return {
    async run(_context: MonitoredSourceSyncContext): Promise<MonitoredSourceSyncWorkerResult> {
      return { outcome: 'completed' };
    },
  };
}

// ============================================================================
// Dispatcher Implementation
// ============================================================================

export interface DispatcherOptions {
  limit?: number;
  claimDurationMs?: number;
  workerId?: string;
  nowMs?: number;
  nowIso?: string;
  maxRetries?: number;
}

export interface SingleDispatchOutcome {
  sourceId: string;
  dispatchId: string;
  status: MonitoredSourceDispatchStatus | 'skipped';
  taskName?: string | null;
  error?: string | null;
}

export interface DispatcherRunResult {
  scanned: number;
  claimed: number;
  enqueued: number;
  failed: number;
  skipped: number;
  outcomes: SingleDispatchOutcome[];
}

export interface MonitoredSourceDispatcherDeps {
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  queueConfig: CloudTasksQueueConfig;
  queueClient: CloudTasksClientLike;
  options?: DispatcherOptions;
  nowProvider?: () => number;
  calculateNextSyncAt?: (currentSyncAt: string) => string;
}

/**
 * Executes a bounded dispatcher cycle:
 * 1. Enumerates due active schedules.
 * 2. Claims schedule and creates durable dispatch atomically.
 * 3. Enqueues deterministic Cloud Task with OIDC.
 * 4. Transitions dispatch to 'enqueued' (or handles ALREADY_EXISTS / ambiguous outcome).
 */
export async function runMonitoredSourceDispatcher(
  deps: MonitoredSourceDispatcherDeps
): Promise<DispatcherRunResult> {
  const {
    persistence,
    queueConfig,
    queueClient,
    options = {},
    nowProvider = () => Date.now(),
    calculateNextSyncAt = (current) => {
      const ms = Date.parse(current);
      const base = Number.isFinite(ms) ? ms : nowProvider();
      return new Date(base + 3600_000).toISOString();
    },
  } = deps;

  validateCloudTasksConfig(queueConfig);

  const nowMs = options.nowMs ?? nowProvider();
  const nowIso = options.nowIso ?? new Date(nowMs).toISOString();
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_DISPATCH_BATCH_LIMIT, 1), MAX_DISPATCH_BATCH_LIMIT);
  const claimDurationMs = options.claimDurationMs ?? DEFAULT_DISPATCH_CLAIM_DURATION_MS;
  const workerId = options.workerId ?? `dispatcher-${process.pid}-${nowMs}`;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

  const result: DispatcherRunResult = {
    scanned: 0,
    claimed: 0,
    enqueued: 0,
    failed: 0,
    skipped: 0,
    outcomes: [],
  };

  // 1. Enumerate only due active schedules through bounded query
  const dueSchedules = await persistence.listActiveSchedulesDue({
    nowIso,
    limit,
  });

  result.scanned = dueSchedules.length;

  for (const schedule of dueSchedules) {
    if (schedule.status !== 'active') {
      result.skipped++;
      result.outcomes.push({
        sourceId: schedule.id,
        dispatchId: '',
        status: 'skipped',
        error: 'Schedule is not active',
      });
      continue;
    }

    // Skip if actively claimed and unexpired
    if (
      schedule.dispatchClaimExpiresAt !== null &&
      schedule.dispatchClaimExpiresAt > nowMs &&
      schedule.dispatchClaimOwner !== workerId
    ) {
      result.skipped++;
      result.outcomes.push({
        sourceId: schedule.id,
        dispatchId: schedule.activeDispatchId ?? '',
        status: 'skipped',
        error: 'Schedule is already actively claimed by another dispatcher',
      });
      continue;
    }

    const scheduledSlot = schedule.nextSyncAt;
    let dispatchRecord: MonitoredSourceDispatchRecord | null = null;

    try {
      // 2. Claim schedule and create/retrieve dispatch atomically
      const claimResult = await persistence.claimScheduleAndCreateDispatch({
        sourceId: schedule.id,
        scheduledSlot,
        claimOwner: workerId,
        claimDurationMs,
        maxRetries,
        nowMs,
      });

      dispatchRecord = claimResult.dispatch;
      result.claimed++;

      // 3. Build deterministic task identity
      const taskId = buildDeterministicTaskId(
        schedule.id,
        scheduledSlot,
        dispatchRecord.fencingToken
      );
      const taskName = buildCloudTasksTaskName(queueConfig, taskId);

      // Minimal, unprivileged payload: never trust tenant/credentials from task payload
      const taskPayload: MonitoredSourceTaskPayload = {
        sourceId: schedule.id,
        dispatchId: dispatchRecord.id,
        scheduledSlot,
        fencingToken: dispatchRecord.fencingToken,
      };
      const bodyBase64 = Buffer.from(JSON.stringify(taskPayload), 'utf8').toString('base64');

      const audience = (queueConfig.audience ?? queueConfig.workerUrl).trim();
      const httpTask: CloudTasksHttpTaskPayload = {
        name: taskName,
        httpRequest: {
          httpMethod: 'POST',
          url: queueConfig.workerUrl,
          headers: {
            'Content-Type': 'application/json',
          },
          body: bodyBase64,
          oidcToken: {
            serviceAccountEmail: queueConfig.serviceAccountEmail.trim(),
            audience,
          },
        },
      };

      // 4. Enqueue task with idempotency & ambiguous result protection
      let enqueueSucceeded = false;
      try {
        await queueClient.createTask({
          parent: buildCloudTasksParent(queueConfig),
          task: httpTask,
        });
        enqueueSucceeded = true;
      } catch (enqueueErr: any) {
        if (isCloudTasksAlreadyExistsError(enqueueErr)) {
          // ALREADY_EXISTS is treated as idempotent recovery since task name is deterministic
          enqueueSucceeded = true;
        } else {
          const classified = classifyCloudTasksError(enqueueErr);
          if (classified.transient) {
            // Ambiguous/transient error: Do NOT assume failure or delete claim!
            // Preserve durable dispatch in 'claimed' status with lastError recorded so reaper can verify.
            await persistence.saveDispatch({
              ...dispatchRecord,
              taskName,
              lastError: `Ambiguous enqueue outcome: ${classified.message}`,
              updatedAt: new Date(nowMs).toISOString(),
            });
            result.failed++;
            result.outcomes.push({
              sourceId: schedule.id,
              dispatchId: dispatchRecord.id,
              status: 'claimed',
              taskName,
              error: `Transient enqueue error: ${classified.message}`,
            });
            continue;
          } else {
            // Permanent failure: increment retryCount, transition to 'abandoned' + advance nextSyncAt
            // if exhausted, otherwise 'failed' (both atomically release the schedule claim in transitionDispatch).
            const newRetryCount = dispatchRecord.retryCount + 1;
            const exhausted = newRetryCount >= dispatchRecord.maxRetries;
            const nextSyncAt = exhausted ? calculateNextSyncAt(schedule.nextSyncAt) : undefined;
            const outcomeStatus: MonitoredSourceDispatchStatus = exhausted ? 'abandoned' : 'failed';

            await persistence.transitionDispatch({
              dispatchId: dispatchRecord.id,
              fromStatuses: ['claimed'],
              toStatus: outcomeStatus,
              expectedFencingToken: dispatchRecord.fencingToken,
              taskName,
              retryCount: newRetryCount,
              lastError: `Permanent enqueue rejection: ${classified.message}`,
              nextSyncAt,
              nowMs,
            });
            result.failed++;
            result.outcomes.push({
              sourceId: schedule.id,
              dispatchId: dispatchRecord.id,
              status: outcomeStatus,
              taskName,
              error: classified.message,
            });
            continue;
          }
        }
      }

      if (enqueueSucceeded) {
        // 5. Advance dispatch to 'enqueued' in lockstep
        await persistence.transitionDispatch({
          dispatchId: dispatchRecord.id,
          fromStatuses: ['claimed'],
          toStatus: 'enqueued',
          expectedFencingToken: dispatchRecord.fencingToken,
          taskName,
          nowMs,
        });
        result.enqueued++;
        result.outcomes.push({
          sourceId: schedule.id,
          dispatchId: dispatchRecord.id,
          status: 'enqueued',
          taskName,
        });
      }
    } catch (err: any) {
      result.failed++;
      result.outcomes.push({
        sourceId: schedule.id,
        dispatchId: dispatchRecord?.id ?? '',
        status: 'failed',
        error: err?.message || String(err),
      });
    }
  }

  return result;
}

// ============================================================================
// Task Worker Implementation
// ============================================================================

export interface MonitoredSourceWorkerExecutionDeps {
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  runner?: MonitoredSourceSyncWorkerRunner | null;
  workerId?: string;
  leaseDurationMs?: number;
  leaseRenewIntervalMs?: number;
  retryBackoffMs?: number | ((retryCount: number) => number);
  abortSignal?: AbortSignal;
  nowProvider?: () => number;
  calculateNextSyncAt?: (currentSyncAt: string) => string;
}

export function computeDispatchRetryBackoffMs(retryCount: number): number {
  const safeAttempt = Math.max(1, Math.floor(retryCount));
  return Math.min(300_000, 10_000 * Math.pow(2, safeAttempt - 1));
}

export interface WorkerExecutionResult {
  statusCode: number;
  success: boolean;
  dispatchId?: string;
  status?: MonitoredSourceDispatchStatus;
  message?: string;
  error?: string;
}

/**
 * Authoritatively processes an internal monitored-source sync task:
 * 1. Validates payload against durable dispatch record and fencing token.
 * 2. Validates authoritative source existence, status, and tenant context.
 * 3. Transitions dispatch to 'running' with a 600s worker lease.
 * 4. Executes the runner.
 * 5. Transitions dispatch to 'completed' and advances schedule (or handles retries).
 */
export async function processMonitoredSourceSyncTask(
  deps: MonitoredSourceWorkerExecutionDeps,
  payload: MonitoredSourceTaskPayload,
  nowMsOverride?: number
): Promise<WorkerExecutionResult> {
  const {
    persistence,
    runner,
    workerId = `worker-${process.pid}`,
    leaseDurationMs = DEFAULT_WORKER_CLAIM_DURATION_MS,
    leaseRenewIntervalMs = Math.max(1, Math.min(Math.floor(leaseDurationMs / 3), leaseDurationMs - 1)),
    retryBackoffMs = computeDispatchRetryBackoffMs,
    abortSignal,
    nowProvider = () => Date.now(),
    calculateNextSyncAt = (current) => {
      // Default: schedule next sync 1 hour in future
      const ms = Date.parse(current);
      const base = Number.isFinite(ms) ? ms : nowProvider();
      return new Date(base + 3600_000).toISOString();
    },
  } = deps;

  // Fail closed immediately if no worker runner is configured (DEF-C5B3-01)
  if (!runner) {
    return {
      statusCode: 503,
      success: false,
      error: 'Worker runner is not configured. Production synchronization requires an authoritative provider runner.',
    };
  }

  const nowMs = nowMsOverride ?? nowProvider();

  // 1. Load durable dispatch record
  const dispatch = await persistence.getDispatch(payload.dispatchId);
  if (!dispatch) {
    return {
      statusCode: 404,
      success: false,
      error: `Dispatch record "${payload.dispatchId}" not found.`,
    };
  }

  // Verify source ID matches dispatch record
  if (dispatch.sourceId !== payload.sourceId) {
    return {
      statusCode: 400,
      success: false,
      error: `Payload sourceId "${payload.sourceId}" does not match dispatch sourceId "${dispatch.sourceId}".`,
    };
  }

  // Verify fencing token matches dispatch record (reject stale task)
  if (dispatch.fencingToken !== payload.fencingToken) {
    return {
      statusCode: 409,
      success: false,
      dispatchId: dispatch.id,
      error: `Stale fencing token: payload has ${payload.fencingToken}, dispatch has ${dispatch.fencingToken}.`,
    };
  }

  // Idempotent replay for terminal states
  if (dispatch.status === 'completed') {
    return {
      statusCode: 200,
      success: true,
      dispatchId: dispatch.id,
      status: 'completed',
      message: 'Dispatch already completed. Idempotent success.',
    };
  }
  if (dispatch.status === 'abandoned') {
    return {
      statusCode: 200,
      success: true,
      dispatchId: dispatch.id,
      status: 'abandoned',
      message: 'Dispatch was abandoned. Idempotent return without re-execution.',
    };
  }

  // Evaluate status eligibility for execution / redelivery
  if (dispatch.status === 'failed') {
    if (dispatch.retryable === false) {
      return {
        statusCode: 409,
        success: false,
        dispatchId: dispatch.id,
        error: `Dispatch "${dispatch.id}" failed permanently and is not retryable.`,
      };
    }
    if (dispatch.retryCount >= dispatch.maxRetries) {
      const sched = await persistence.getSchedule(payload.sourceId);
      const nextSyncAt = sched ? calculateNextSyncAt(sched.nextSyncAt) : undefined;
      try {
        await persistence.transitionDispatch({
          dispatchId: dispatch.id,
          fromStatuses: ['failed'],
          toStatus: 'abandoned',
          expectedFencingToken: payload.fencingToken,
          lastError: `Max retries (${dispatch.maxRetries}) exhausted.`,
          nextSyncAt,
          nowMs,
        });
      } catch {
        // Ignore if concurrently transitioned
      }
      return {
        statusCode: 200,
        success: false,
        dispatchId: dispatch.id,
        status: 'abandoned',
        error: `Dispatch "${dispatch.id}" exceeded max retries (${dispatch.maxRetries}) and was abandoned.`,
      };
    }
    if (typeof dispatch.nextRetryAt === 'number' && nowMs < dispatch.nextRetryAt) {
      return {
        statusCode: 503,
        success: false,
        dispatchId: dispatch.id,
        error: `Retry backoff active until ${dispatch.nextRetryAt} (current ${nowMs}).`,
      };
    }
  } else if (dispatch.status === 'running') {
    if (dispatch.claimExpiresAt > nowMs) {
      return {
        statusCode: 409,
        success: false,
        dispatchId: dispatch.id,
        error: `Dispatch "${dispatch.id}" is already running with an active lease owned by "${dispatch.claimOwner}".`,
      };
    }
  } else if (dispatch.status !== 'enqueued' && dispatch.status !== 'claimed') {
    return {
      statusCode: 409,
      success: false,
      dispatchId: dispatch.id,
      error: `Dispatch is in unexpected status "${dispatch.status}".`,
    };
  }

  // 2. Load authoritative source configuration
  const source = await persistence.getSource(payload.sourceId);
  if (!source) {
    return {
      statusCode: 404,
      success: false,
      dispatchId: dispatch.id,
      error: `Authoritative source "${payload.sourceId}" not found.`,
    };
  }

  // Enforce tenant boundary: source tenant must match dispatch tenant
  if (
    source.organizationId !== dispatch.organizationId ||
    source.userId !== dispatch.userId
  ) {
    return {
      statusCode: 403,
      success: false,
      dispatchId: dispatch.id,
      error: 'Tenant mismatch between authoritative source and dispatch record.',
    };
  }

  // Check source status
  if (source.status !== 'active') {
    // If source is paused, disabled, or disconnected, complete dispatch without processing.
    // If a stale fencing token arrives (e.g. folder was deactivated and rotated dispatchFencingToken),
    // acknowledge cleanly with HTTP 200 skip without mutating dispatch state or running sync.
    try {
      await persistence.transitionDispatch({
        dispatchId: dispatch.id,
        fromStatuses: [dispatch.status],
        toStatus: 'completed',
        expectedFencingToken: payload.fencingToken,
        lastError: `Source is currently in status "${source.status}"; sync skipped.`,
        nowMs,
      });
    } catch (transitionErr: any) {
      if (transitionErr instanceof MonitoredSourceError && transitionErr.code === 'FENCING_VIOLATION') {
        return {
          statusCode: 200,
          success: true,
          dispatchId: dispatch.id,
          status: 'completed',
          message: `Source status is "${source.status}" and dispatch fencing token is stale; sync skipped.`,
        };
      }
      throw transitionErr;
    }
    return {
      statusCode: 200,
      success: true,
      dispatchId: dispatch.id,
      status: 'completed',
      message: `Source status is "${source.status}". Dispatch marked completed.`,
    };
  }

  // Load schedule to coordinate
  const schedule = await persistence.getSchedule(payload.sourceId);
  if (!schedule) {
    return {
      statusCode: 404,
      success: false,
      dispatchId: dispatch.id,
      error: `Schedule for source "${payload.sourceId}" not found.`,
    };
  }

  // 3. Transition dispatch to 'running' with 600s worker lease
  let runningDispatch = dispatch;
  let runningSchedule = schedule;
  try {
    const transitionResult = await persistence.transitionDispatch({
      dispatchId: dispatch.id,
      fromStatuses: [dispatch.status],
      toStatus: 'running',
      expectedFencingToken: payload.fencingToken,
      workerId,
      leaseDurationMs,
      nowMs,
    });
    runningDispatch = transitionResult.dispatch;
    runningSchedule = transitionResult.schedule;
  } catch (transitionErr: any) {
    return {
      statusCode: 409,
      success: false,
      dispatchId: dispatch.id,
      error: `Failed to transition dispatch to running: ${transitionErr?.message || transitionErr}`,
    };
  }

  // 4. Execute the worker runner with bounded periodic lease renewal
  const leaseController = new AbortController();
  let stopped = false;
  let renewTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightRenewal: Promise<void> | null = null;
  let leaseLostError: Error | null = null;

  const onExternalAbort = () => {
    stopped = true;
    if (renewTimer) {
      clearTimeout(renewTimer);
      renewTimer = null;
    }
    if (!leaseController.signal.aborted) {
      leaseController.abort(abortSignal?.reason ?? new Error('Worker execution aborted.'));
    }
  };
  if (abortSignal) {
    if (abortSignal.aborted) {
      onExternalAbort();
    } else {
      abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const scheduleNextRenewal = () => {
    if (stopped || typeof persistence.renewDispatchLease !== 'function') return;
    renewTimer = setTimeout(() => {
      renewTimer = null;
      if (stopped) return;
      inFlightRenewal = (async () => {
        try {
          const renewNowMs = nowProvider();
          const renewed = await persistence.renewDispatchLease!({
            dispatchId: dispatch.id,
            expectedFencingToken: payload.fencingToken,
            workerId,
            leaseDurationMs,
            nowMs: renewNowMs,
          });
          runningDispatch = renewed.dispatch;
        } catch (err: any) {
          leaseLostError = err instanceof Error ? err : new Error(String(err));
          stopped = true;
          if (!leaseController.signal.aborted) {
            leaseController.abort(leaseLostError);
          }
        } finally {
          inFlightRenewal = null;
          if (!stopped) {
            scheduleNextRenewal();
          }
        }
      })();
    }, leaseRenewIntervalMs);
  };

  if (!stopped && typeof persistence.renewDispatchLease === 'function' && leaseRenewIntervalMs > 0) {
    scheduleNextRenewal();
  }

  let runResult: MonitoredSourceSyncWorkerResult;
  try {
    if (leaseController.signal.aborted) {
      runResult = {
        outcome: 'retryable_failure',
        error: leaseLostError?.message || 'Worker execution aborted prior to start.',
      };
    } else {
      runResult = await runner.run({
        source,
        dispatch: runningDispatch,
        schedule: runningSchedule,
        workerId,
        fencingToken: payload.fencingToken,
        abortSignal: leaseController.signal,
      });
    }
  } catch (execErr: any) {
    runResult = {
      outcome: 'retryable_failure',
      error: execErr?.message || String(execErr),
    };
  } finally {
    stopped = true;
    if (renewTimer) {
      clearTimeout(renewTimer);
      renewTimer = null;
    }
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onExternalAbort);
    }
    if (inFlightRenewal) {
      await inFlightRenewal.catch(() => {});
    }
  }

  if (leaseLostError) {
    return {
      statusCode: 409,
      success: false,
      dispatchId: dispatch.id,
      error: `Worker lost lease ownership during execution: ${leaseLostError.message}`,
    };
  }

  const outcomeNowMs = nowMsOverride ?? nowProvider();

  // 5. Handle execution outcome (fenced by expectedFencingToken + expectedClaimOwner)
  try {
    if (runResult.outcome === 'incomplete') {
      const nextSyncAt = runResult.nextSyncAt ?? new Date(outcomeNowMs).toISOString();
      await persistence.transitionDispatch({
        dispatchId: dispatch.id,
        fromStatuses: ['running'],
        toStatus: 'completed',
        expectedFencingToken: payload.fencingToken,
        expectedClaimOwner: workerId,
        nextSyncAt,
        nowMs: outcomeNowMs,
      });

      return {
        statusCode: 200,
        success: true,
        dispatchId: dispatch.id,
        status: 'completed',
        message: 'Inventory chunk completed; subsequent inventory execution scheduled.',
      };
    }

    if (runResult.outcome === 'completed') {
      const nextSyncAt = calculateNextSyncAt(schedule.nextSyncAt);
      await persistence.transitionDispatch({
        dispatchId: dispatch.id,
        fromStatuses: ['running'],
        toStatus: 'completed',
        expectedFencingToken: payload.fencingToken,
        expectedClaimOwner: workerId,
        nextSyncAt,
        nowMs: outcomeNowMs,
      });

      return {
        statusCode: 200,
        success: true,
        dispatchId: dispatch.id,
        status: 'completed',
        message: 'Monitored source sync completed successfully.',
      };
    }

    if (runResult.outcome === 'retryable_failure') {
      const newRetryCount = runningDispatch.retryCount + 1;
      if (newRetryCount >= runningDispatch.maxRetries) {
        const nextSyncAt = calculateNextSyncAt(schedule.nextSyncAt);

        await persistence.transitionDispatch({
          dispatchId: dispatch.id,
          fromStatuses: ['running'],
          toStatus: 'abandoned',
          expectedFencingToken: payload.fencingToken,
          expectedClaimOwner: workerId,
          retryCount: newRetryCount,
          retryable: false,
          lastError: `Max retries (${runningDispatch.maxRetries}) exhausted. Last error: ${runResult.error || 'Unknown'}`,
          nextSyncAt,
          nowMs: outcomeNowMs,
        });

        return {
          statusCode: 200,
          success: false,
          dispatchId: dispatch.id,
          status: 'abandoned',
          error: `Sync abandoned: max retries exhausted. ${runResult.error || ''}`,
        };
      } else {
        const computedBackoff =
          typeof retryBackoffMs === 'function' ? retryBackoffMs(newRetryCount) : retryBackoffMs;
        const safeBackoff = Number.isFinite(computedBackoff) && computedBackoff > 0 ? computedBackoff : 0;

        await persistence.transitionDispatch({
          dispatchId: dispatch.id,
          fromStatuses: ['running'],
          toStatus: 'failed',
          expectedFencingToken: payload.fencingToken,
          expectedClaimOwner: workerId,
          retryCount: newRetryCount,
          retryable: true,
          nextRetryAt: outcomeNowMs + safeBackoff,
          lastError: runResult.error || 'Retryable failure during sync',
          nowMs: outcomeNowMs,
        });

        // Return 500 so Cloud Tasks will retry delivery
        return {
          statusCode: 500,
          success: false,
          dispatchId: dispatch.id,
          status: 'failed',
          error: runResult.error || 'Retryable failure; Cloud Tasks retry requested.',
        };
      }
    }

    // Permanent failure (DEF-C5B3-02: advance nextSyncAt beyond abandoned slot)
    const nextSyncAt = calculateNextSyncAt(schedule.nextSyncAt);

    await persistence.transitionDispatch({
      dispatchId: dispatch.id,
      fromStatuses: ['running'],
      toStatus: 'abandoned',
      expectedFencingToken: payload.fencingToken,
      expectedClaimOwner: workerId,
      retryable: false,
      lastError: `Permanent failure: ${runResult.error || 'Unknown'}`,
      nextSyncAt,
      nowMs: outcomeNowMs,
    });

    return {
      statusCode: 200,
      success: false,
      dispatchId: dispatch.id,
      status: 'abandoned',
      error: `Permanent failure: ${runResult.error || ''}`,
    };
  } catch (outcomeErr: any) {
    return {
      statusCode: 409,
      success: false,
      dispatchId: dispatch.id,
      error: `Failed to persist dispatch outcome (ownership or fencing lost): ${outcomeErr?.message || outcomeErr}`,
    };
  }
}

// ============================================================================
// Recovery Reaper Implementation
// ============================================================================

export interface ReaperOptions {
  limit?: number;
  nowMs?: number;
  claimDurationMs?: number;
}

export interface ReaperOutcome {
  dispatchId: string;
  sourceId: string;
  priorStatus: MonitoredSourceDispatchStatus;
  action: 'recovered_enqueued' | 'abandoned' | 'retry_scheduled' | 'skipped_superseded' | 'skipped_active';
  error?: string | null;
}

export interface ReaperRunResult {
  scanned: number;
  recovered: number;
  abandoned: number;
  skipped: number;
  outcomes: ReaperOutcome[];
}

export interface MonitoredSourceReaperDeps {
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  queueConfig?: CloudTasksQueueConfig;
  queueClient?: CloudTasksClientLike;
  options?: ReaperOptions;
  nowProvider?: () => number;
  calculateNextSyncAt?: (currentSyncAt: string) => string;
}

/**
 * Recovers expired or interrupted dispatches:
 * 1. Queries expired dispatches where claimExpiresAt <= nowMs.
 * 2. Transactionally re-verifies schedule generation and claim state.
 * 3. Never mutates completed or abandoned dispatches.
 * 4. Stale reaper cannot overwrite newer dispatcher cycle.
 * 5. Handles interrupted 'claimed' (crash before enqueue) and 'running' (worker crash).
 */
export async function reapExpiredDispatches(
  deps: MonitoredSourceReaperDeps
): Promise<ReaperRunResult> {
  const {
    persistence,
    queueConfig,
    queueClient,
    options = {},
    nowProvider = () => Date.now(),
    calculateNextSyncAt = (current) => {
      // Default: schedule next sync 1 hour in future
      const ms = Date.parse(current);
      const base = Number.isFinite(ms) ? ms : nowProvider();
      return new Date(base + 3600_000).toISOString();
    },
  } = deps;

  const nowMs = options.nowMs ?? nowProvider();
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_DISPATCH_BATCH_LIMIT, 1), MAX_DISPATCH_BATCH_LIMIT);

  const result: ReaperRunResult = {
    scanned: 0,
    recovered: 0,
    abandoned: 0,
    skipped: 0,
    outcomes: [],
  };

  const expiredDispatches = await persistence.listExpiredDispatches({
    nowMs,
    limit,
  });

  result.scanned = expiredDispatches.length;

  for (const dispatch of expiredDispatches) {
    // Re-read durable schedule to verify current generation
    const schedule = await persistence.getSchedule(dispatch.sourceId);
    if (!schedule) {
      result.skipped++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'skipped_superseded',
        error: 'Schedule no longer exists',
      });
      continue;
    }

    // Fencing check: if schedule's fencing token is newer than this dispatch,
    // this dispatch has already been superseded by a newer dispatcher cycle.
    if (schedule.dispatchFencingToken !== dispatch.fencingToken) {
      result.skipped++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'skipped_superseded',
        error: `Schedule fencing token (${schedule.dispatchFencingToken}) superseded dispatch token (${dispatch.fencingToken})`,
      });
      continue;
    }

    // Terminal immutability: completed or abandoned dispatches must never be modified
    if (dispatch.status === 'completed' || dispatch.status === 'abandoned') {
      result.skipped++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'skipped_active',
        error: 'Dispatch is in terminal status',
      });
      continue;
    }

    // Double check expiry
    if (dispatch.claimExpiresAt > nowMs) {
      result.skipped++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'skipped_active',
        error: 'Dispatch lease is not expired',
      });
      continue;
    }

    // Check retry exhaustion (DEF-C5B3-02: advance nextSyncAt beyond abandoned slot)
    if (dispatch.retryCount >= dispatch.maxRetries) {
      const nextSyncAt = calculateNextSyncAt(schedule.nextSyncAt);

      await persistence.transitionDispatch({
        dispatchId: dispatch.id,
        fromStatuses: [dispatch.status],
        toStatus: 'abandoned',
        expectedFencingToken: dispatch.fencingToken,
        lastError: `Reaper: max retries (${dispatch.maxRetries}) exhausted.`,
        nextSyncAt,
        nowMs,
      });

      result.abandoned++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'abandoned',
        error: 'Max retries exhausted',
      });
      continue;
    }

    // Case A: Expired in 'claimed' status (crashed before enqueue or ambiguous outcome)
    if (dispatch.status === 'claimed') {
      // If taskName was recorded and queueClient provides getTask, inspect task
      let taskExists = false;
      if (dispatch.taskName && queueClient?.getTask) {
        try {
          const existingTask = await queueClient.getTask({ name: dispatch.taskName });
          if (existingTask) taskExists = true;
        } catch {
          // Task not found or lookup failed
        }
      }

      if (taskExists) {
        // Cloud Tasks actually accepted the task! Recover to 'enqueued'
        await persistence.transitionDispatch({
          dispatchId: dispatch.id,
          fromStatuses: ['claimed'],
          toStatus: 'enqueued',
          expectedFencingToken: dispatch.fencingToken,
          taskName: dispatch.taskName,
          nowMs,
        });
        result.recovered++;
        result.outcomes.push({
          dispatchId: dispatch.id,
          sourceId: dispatch.sourceId,
          priorStatus: dispatch.status,
          action: 'recovered_enqueued',
        });
        continue;
      }

      // If task does not exist and queue client is available, attempt enqueue recovery
      if (queueConfig && queueClient) {
        try {
          const scheduledSlot = schedule.nextSyncAt;
          const taskId = buildDeterministicTaskId(schedule.id, scheduledSlot, dispatch.fencingToken);
          const taskName = buildCloudTasksTaskName(queueConfig, taskId);

          const taskPayload: MonitoredSourceTaskPayload = {
            sourceId: schedule.id,
            dispatchId: dispatch.id,
            scheduledSlot,
            fencingToken: dispatch.fencingToken,
          };
          const bodyBase64 = Buffer.from(JSON.stringify(taskPayload), 'utf8').toString('base64');
          const audience = (queueConfig.audience ?? queueConfig.workerUrl).trim();

          let enqueuedOk = false;
          try {
            await queueClient.createTask({
              parent: buildCloudTasksParent(queueConfig),
              task: {
                name: taskName,
                httpRequest: {
                  httpMethod: 'POST',
                  url: queueConfig.workerUrl,
                  headers: { 'Content-Type': 'application/json' },
                  body: bodyBase64,
                  oidcToken: {
                    serviceAccountEmail: queueConfig.serviceAccountEmail.trim(),
                    audience,
                  },
                },
              },
            });
            enqueuedOk = true;
          } catch (enqErr: any) {
            if (isCloudTasksAlreadyExistsError(enqErr)) {
              enqueuedOk = true;
            }
          }

          if (enqueuedOk) {
            await persistence.transitionDispatch({
              dispatchId: dispatch.id,
              fromStatuses: ['claimed'],
              toStatus: 'enqueued',
              expectedFencingToken: dispatch.fencingToken,
              taskName,
              nowMs,
            });
            result.recovered++;
            result.outcomes.push({
              dispatchId: dispatch.id,
              sourceId: dispatch.sourceId,
              priorStatus: dispatch.status,
              action: 'recovered_enqueued',
            });
            continue;
          }
        } catch {
          // Fall through to retry increment
        }
      }
    }

    // Case B: Expired in 'running' status (worker crashed or hung)
    const newRetryCount = dispatch.retryCount + 1;
    if (newRetryCount >= dispatch.maxRetries) {
      // DEF-C5B3-02: advance nextSyncAt beyond abandoned slot
      const nextSyncAt = calculateNextSyncAt(schedule.nextSyncAt);

      await persistence.transitionDispatch({
        dispatchId: dispatch.id,
        fromStatuses: [dispatch.status],
        toStatus: 'abandoned',
        expectedFencingToken: dispatch.fencingToken,
        lastError: `Reaper: worker lease expired and max retries (${dispatch.maxRetries}) exhausted.`,
        nextSyncAt,
        nowMs,
      });

      result.abandoned++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'abandoned',
        error: 'Max retries exhausted after worker lease expiry',
      });
    } else {
      // DEF-C5B3-03: Fenced transition to 'failed' with incremented retry count.
      // Re-verifies dispatch status, fencingToken, and schedule alignment atomically in transaction.
      await persistence.transitionDispatch({
        dispatchId: dispatch.id,
        fromStatuses: [dispatch.status],
        toStatus: 'failed',
        expectedFencingToken: dispatch.fencingToken,
        retryCount: newRetryCount,
        lastError: `Reaper: worker lease expired; marked failed for retry (attempt ${newRetryCount}/${dispatch.maxRetries}).`,
        nowMs,
      });

      await persistence.releaseScheduleClaim(dispatch.sourceId, {
        expectedFencingToken: dispatch.fencingToken,
        nowMs,
      });

      result.recovered++;
      result.outcomes.push({
        dispatchId: dispatch.id,
        sourceId: dispatch.sourceId,
        priorStatus: dispatch.status,
        action: 'retry_scheduled',
      });
    }
  }

  return result;
}

// ============================================================================
// Internal Worker Route Registration
// ============================================================================

export interface RegisterMonitoredSourceDispatchRoutesDeps {
  app: Express;
  persistence: MonitoredSourceOutboxPersistenceAdapter;
  queueConfig?: CloudTasksQueueConfig | null;
  queueClient?: CloudTasksClientLike | null;
  oidcConfig?: WorkerOidcConfig | null;
  oidcVerifier?: OidcTokenVerifier;
  authenticateWorker?: (
    req: Request,
    options?: InternalWorkerAuthOptions
  ) => Promise<{ authorized: boolean; reason?: string; identity?: string }>;
  runner?: MonitoredSourceSyncWorkerRunner;
  workerId?: string;
  leaseDurationMs?: number;
  nowProvider?: () => number;
  mountRoutes?: {
    dispatch?: boolean;
    sync?: boolean;
    reap?: boolean;
  };
}

export function registerMonitoredSourceDispatchRoutes(
  deps: RegisterMonitoredSourceDispatchRoutesDeps
): void {
  const {
    app,
    persistence,
    queueConfig,
    queueClient,
    oidcConfig,
    oidcVerifier,
    authenticateWorker: injectedAuth,
    runner,
    workerId = `worker-${process.pid}`,
    leaseDurationMs = DEFAULT_WORKER_CLAIM_DURATION_MS,
    nowProvider = () => Date.now(),
    mountRoutes = { dispatch: true, sync: true, reap: true },
  } = deps;
  const mountDispatch = mountRoutes.dispatch !== false;
  const mountSync = mountRoutes.sync !== false;
  const mountReap = mountRoutes.reap !== false;

  const authHelper = injectedAuth || authenticateInternalWorker;

  /**
   * Helper to verify canonical internal worker authorization.
   * Leverages canonical authenticateInternalWorker (CRON key, worker secret, Scheduler/Tasks OIDC).
   * Bridges oidcConfig / oidcVerifier if provided for test doubles and backward compatibility.
   */
  async function verifyWorkerAuth(req: Request, res: Response): Promise<boolean> {
    const authOptions: InternalWorkerAuthOptions = {
      schedulerAudience: oidcConfig?.expectedAudience,
      schedulerServiceAccount: oidcConfig?.allowedServiceAccountEmails?.join(','),
      oidcClient: oidcVerifier
        ? {
            async verifyIdToken({ idToken, audience }) {
              const claims = await oidcVerifier.verifyBearerToken(idToken, audience);
              return {
                getPayload: () => ({
                  iss: claims.iss,
                  aud: claims.aud,
                  email: claims.email,
                  email_verified: claims.email_verified,
                  sub: claims.sub,
                }),
              };
            },
          }
        : undefined,
    };

    const authResult = await authHelper(req, authOptions);

    if (!authResult.authorized) {
      res.status(401).json({
        error: 'UNAUTHORIZED',
        message: authResult.reason || 'Valid worker credentials required.',
      });
      return false;
    }
    return true;
  }

  /**
   * Internal Task Worker Endpoint:
   * Invoked by Cloud Tasks with OIDC authentication to execute a sync dispatch.
   */
  if (mountSync) {
    app.post(
      '/api/internal/workers/monitored-source-sync',
      async (req: Request, res: Response) => {
        const authorized = await verifyWorkerAuth(req, res);
        if (!authorized) return;

        // Fail closed immediately if no worker runner is configured (DEF-C5B3-01)
        if (!runner) {
          res.status(503).json({
            error: 'SERVICE_UNAVAILABLE',
            message: 'Worker runner is not configured. Production synchronization requires an authoritative provider runner.',
          });
          return;
        }

        let rawBody = req.body;
        // Handle Base64-encoded string body from Cloud Tasks if needed
        if (typeof rawBody === 'string') {
          try {
            const decoded = Buffer.from(rawBody, 'base64').toString('utf8');
            rawBody = JSON.parse(decoded);
          } catch {
            try {
              rawBody = JSON.parse(rawBody);
            } catch {
              res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Unable to parse request body.' });
              return;
            }
          }
        }

        const { valid, payload, error } = validateMonitoredSourceTaskPayload(rawBody);
        if (!valid || !payload) {
          res.status(400).json({ error: 'INVALID_PAYLOAD', message: error });
          return;
        }

        const outcome = await processMonitoredSourceSyncTask(
          {
            persistence,
            runner,
            workerId,
            leaseDurationMs,
            nowProvider,
          },
          payload
        );

        res.status(outcome.statusCode).json(outcome);
      }
    );
  }

  /**
   * Internal Dispatcher Endpoint:
   * Invoked by Cloud Scheduler to scan due schedules and enqueue tasks.
   */
  if (mountDispatch) {
    app.post(
      '/api/internal/workers/monitored-source-dispatch',
      async (req: Request, res: Response) => {
        const authorized = await verifyWorkerAuth(req, res);
        if (!authorized) return;

        if (!queueConfig || !queueClient) {
          res.status(503).json({
            error: 'SERVICE_UNAVAILABLE',
            message: 'Cloud Tasks queue configuration is not available on this server.',
          });
          return;
        }

        try {
          const limit = req.body?.limit ? Number(req.body.limit) : undefined;
          const result = await runMonitoredSourceDispatcher({
            persistence,
            queueConfig,
            queueClient,
            options: { limit },
            nowProvider,
          });
          res.status(200).json({ success: true, ...result });
        } catch (err: any) {
          res.status(500).json({
            error: 'DISPATCHER_ERROR',
            message: err?.message || String(err),
          });
        }
      }
    );
  }

  /**
   * Internal Reaper Endpoint:
   * Invoked by Cloud Scheduler to recover expired/interrupted dispatches.
   */
  if (mountReap) {
    app.post(
      '/api/internal/workers/monitored-source-reap',
      async (req: Request, res: Response) => {
        const authorized = await verifyWorkerAuth(req, res);
        if (!authorized) return;

        try {
          const limit = req.body?.limit ? Number(req.body.limit) : undefined;
          const result = await reapExpiredDispatches({
            persistence,
            queueConfig: queueConfig ?? undefined,
            queueClient: queueClient ?? undefined,
            options: { limit },
            nowProvider,
          });
          res.status(200).json({ success: true, ...result });
        } catch (err: any) {
          res.status(500).json({
            error: 'REAPER_ERROR',
            message: err?.message || String(err),
          });
        }
      }
    );
  }
}
