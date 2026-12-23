/**
 * EchoNote — Durable Ingestion Dispatch & Lease Recovery Reconciler
 *
 * Batch 2F: Bounded, paginated, concurrent-safe reconciler for `ingestionJobs`.
 *
 * Recovers:
 * 1. `queued` jobs whose dispatchStatus is `pending` or `failed`.
 * 2. `retry_wait` jobs whose dispatchStatus is `pending` or `failed` (scheduling at `nextAttemptAt`).
 * 3. Jobs whose Cloud Task was already created (`ALREADY_EXISTS`) before Firestore dispatchStatus updated.
 * 4. `leased` / `processing` jobs whose lease has expired (`isIngestionLeaseExpired`), enqueueing a
 *    deterministic recovery task at the current `dispatchEpoch` without creating a new business retry epoch.
 *
 * Deployment invocation contract (future batch):
 * - Invoked periodically (e.g., every 1–2 minutes) by Cloud Scheduler hitting an OIDC-authenticated
 *   internal endpoint (or worker admin route) that calls `reconcileIngestionJobs(...)`.
 */

import type { IngestionJob, IngestionJobStatus } from '../types';
import {
  buildQueueTaskId,
  DEFAULT_MAX_LEASE_RECOVERIES,
  exhaustIngestionJobLeaseRecovery,
  isIngestionLeaseExpired,
  recordIngestionDispatchOutcome,
  resolveBusinessAttemptCount,
  resolveDispatchEpoch,
  resolveLeaseRecoveryCount,
  TERMINAL_INGESTION_JOB_STATES,
  type IngestionJobPersistenceAdapter,
  type IngestionQueueAdapter,
} from './ingestionJobService';

export const DEFAULT_RECONCILER_PAGE_SIZE = 25;
export const DEFAULT_RECONCILER_MAX_PAGES = 10;
export const DEFAULT_RECONCILER_LEASE_DURATION_MS = 60_000;

export type ReconcilerLogEventType =
  | 'reconciler_started'
  | 'reconciler_aborted'
  | 'reconciler_skipped_active_lease'
  | 'reconciler_lease_renewed'
  | 'reconciler_lease_lost'
  | 'reconciler_job_enqueued'
  | 'reconciler_already_exists_healed'
  | 'reconciler_expired_lease_recovered'
  | 'reconciler_lease_recovery_exhausted'
  | 'reconciler_job_skipped'
  | 'reconciler_job_failed'
  | 'reconciler_cursor_advance_fenced'
  | 'reconciler_completed';

export interface ReconcilerLogEvent {
  event: ReconcilerLogEventType;
  timestamp: string;
  jobId?: string;
  status?: IngestionJobStatus;
  dispatchEpoch?: number;
  leaseGeneration?: number;
  reason?: string;
  errorMessage?: string;
  counters?: ReconcilerCounters;
}

export interface ReconcilerCounters {
  scanned: number;
  enqueued: number;
  alreadyExistsHealed: number;
  expiredLeaseRecovered: number;
  exhaustedLeaseFailed: number;
  skippedTerminal: number;
  skippedActiveLease: number;
  skippedAlreadyDispatched: number;
  skippedObsolete: number;
  failed: number;
  pagesProcessed: number;
}

export interface ReconcilerCursorLease {
  ownerId: string;
  leaseGeneration: number;
  cursor: string | undefined;
}

/**
 * Transactional, lease-fenced continuation cursor store so overlapping scheduled
 * invocations cannot overwrite each other's progress or block permanently on crash.
 */
export interface ReconcilerCursorStore {
  claimCursor(params: {
    ownerId: string;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<ReconcilerCursorLease | null>;
  renewCursorLease(params: {
    ownerId: string;
    leaseGeneration: number;
    leaseDurationMs: number;
    nowMs: number;
  }): Promise<boolean>;
  advanceCursor(params: {
    ownerId: string;
    leaseGeneration: number;
    nextCursor: string | undefined;
    nowMs: number;
  }): Promise<boolean>;
}

export interface ReconcileIngestionJobsParams {
  persistence: IngestionJobPersistenceAdapter;
  queueAdapter: IngestionQueueAdapter;
  cursorStore?: ReconcilerCursorStore;
  ownerId?: string;
  leaseDurationMs?: number;
  renewIntervalMs?: number;
  pageSize?: number;
  maxPages?: number;
  cursor?: string;
  abortSignal?: AbortSignal;
  nowProvider?: () => number;
  logger?: (event: ReconcilerLogEvent) => void;
}

export interface ReconcileIngestionJobsResult {
  counters: ReconcilerCounters;
  hasMore: boolean;
  nextCursor?: string;
  skippedActiveReconcilerLease?: boolean;
  leaseLost?: boolean;
  aborted?: boolean;
  cursorAdvanced?: boolean;
}

const RECONCILABLE_STATUSES: IngestionJobStatus[] = [
  'queued',
  'retry_wait',
  'leased',
  'processing',
];

function defaultLogger(event: ReconcilerLogEvent): void {
  console.log(JSON.stringify(event));
}

export async function reconcileIngestionJobs(
  params: ReconcileIngestionJobsParams
): Promise<ReconcileIngestionJobsResult> {
  const {
    persistence,
    queueAdapter,
    cursorStore,
    ownerId = `reconciler-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    leaseDurationMs = DEFAULT_RECONCILER_LEASE_DURATION_MS,
    renewIntervalMs = Math.max(1, Math.floor(leaseDurationMs * 0.5)),
    pageSize = DEFAULT_RECONCILER_PAGE_SIZE,
    maxPages = DEFAULT_RECONCILER_MAX_PAGES,
    abortSignal,
    nowProvider = () => Date.now(),
    logger = defaultLogger,
  } = params;

  if (typeof persistence.queryJobsForReconciliation !== 'function') {
    throw new Error(
      '[IngestionReconciler]: persistence.queryJobsForReconciliation is required.'
    );
  }

  const safePageSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
  const safeMaxPages = Math.max(1, Math.min(50, Math.floor(maxPages)));

  const counters: ReconcilerCounters = {
    scanned: 0,
    enqueued: 0,
    alreadyExistsHealed: 0,
    expiredLeaseRecovered: 0,
    exhaustedLeaseFailed: 0,
    skippedTerminal: 0,
    skippedActiveLease: 0,
    skippedAlreadyDispatched: 0,
    skippedObsolete: 0,
    failed: 0,
    pagesProcessed: 0,
  };

  const emit = (partial: Omit<ReconcilerLogEvent, 'timestamp'>) => {
    logger({
      ...partial,
      timestamp: new Date(nowProvider()).toISOString(),
    });
  };

  emit({ event: 'reconciler_started' });

  if (abortSignal?.aborted) {
    emit({
      event: 'reconciler_aborted',
      reason: 'aborted_before_start',
    });
    return {
      counters,
      hasMore: false,
      aborted: true,
      cursorAdvanced: false,
    };
  }

  let claimedLease: ReconcilerCursorLease | null = null;
  let lastRenewedAtMs = 0;
  let leaseExpiresAtMs = 0;
  let leaseLost = false;
  let aborted = false;
  let cursor = params.cursor;
  if (cursorStore && params.cursor === undefined) {
    const claimNowMs = nowProvider();
    claimedLease = await cursorStore.claimCursor({
      ownerId,
      leaseDurationMs,
      nowMs: claimNowMs,
    });
    if (!claimedLease) {
      emit({
        event: 'reconciler_skipped_active_lease',
        reason: 'active_reconciler_lease_held',
      });
      return {
        counters,
        hasMore: false,
        skippedActiveReconcilerLease: true,
        leaseLost: false,
        cursorAdvanced: false,
      };
    }
    if (abortSignal?.aborted) {
      emit({
        event: 'reconciler_aborted',
        reason: 'aborted_during_claim',
      });
      return {
        counters,
        hasMore: false,
        aborted: true,
        cursorAdvanced: false,
      };
    }
    lastRenewedAtMs = claimNowMs;
    leaseExpiresAtMs = claimNowMs + leaseDurationMs;
    cursor = claimedLease.cursor;
  }
  let hasMore = false;

  const ensureLeaseValidOrRenew = async (nowMs: number): Promise<boolean> => {
    if (!cursorStore || !claimedLease || params.cursor !== undefined) {
      return true;
    }
    if (nowMs < leaseExpiresAtMs && nowMs - lastRenewedAtMs < renewIntervalMs) {
      return true;
    }
    const renewed = await cursorStore.renewCursorLease({
      ownerId: claimedLease.ownerId,
      leaseGeneration: claimedLease.leaseGeneration,
      leaseDurationMs,
      nowMs,
    });
    if (!renewed) {
      leaseLost = true;
      emit({
        event: 'reconciler_lease_lost',
        leaseGeneration: claimedLease.leaseGeneration,
        reason: 'lease_renewal_failed_or_expired',
      });
      return false;
    }
    lastRenewedAtMs = nowMs;
    leaseExpiresAtMs = nowMs + leaseDurationMs;
    emit({
      event: 'reconciler_lease_renewed',
      leaseGeneration: claimedLease.leaseGeneration,
    });
    return true;
  };

  for (let page = 0; page < safeMaxPages; page++) {
    if (abortSignal?.aborted) {
      aborted = true;
      emit({
        event: 'reconciler_aborted',
        leaseGeneration: claimedLease?.leaseGeneration,
        reason: 'aborted_before_page',
      });
      break;
    }
    if (!(await ensureLeaseValidOrRenew(nowProvider()))) {
      break;
    }
    const queryRes = await persistence.queryJobsForReconciliation({
      statuses: RECONCILABLE_STATUSES,
      limit: safePageSize,
      cursor,
    });
    counters.pagesProcessed++;

    for (const candidate of queryRes.jobs) {
      if (abortSignal?.aborted) {
        aborted = true;
        emit({
          event: 'reconciler_aborted',
          leaseGeneration: claimedLease?.leaseGeneration,
          reason: 'aborted_before_candidate',
        });
        break;
      }
      const nowMs = nowProvider();
      if (!(await ensureLeaseValidOrRenew(nowMs))) {
        break;
      }
      counters.scanned++;

      // Re-read authoritative job state transactionally before deciding to enqueue
      const authoritativeJob = await persistence.runTransaction((tx) => tx.getJob(candidate.jobId));
      if (!authoritativeJob) {
        counters.skippedObsolete++;
        continue;
      }

      if (
        TERMINAL_INGESTION_JOB_STATES.has(authoritativeJob.status) ||
        authoritativeJob.status === 'failed'
      ) {
        counters.skippedTerminal++;
        emit({
          event: 'reconciler_job_skipped',
          jobId: authoritativeJob.jobId,
          status: authoritativeJob.status,
          reason: 'terminal_or_failed',
        });
        continue;
      }

      const epoch = resolveDispatchEpoch(authoritativeJob);

      if (authoritativeJob.status === 'queued' || authoritativeJob.status === 'retry_wait') {
        if (authoritativeJob.dispatchStatus === 'dispatched') {
          counters.skippedAlreadyDispatched++;
          continue;
        }

        const taskId =
          authoritativeJob.dispatchTaskId ?? buildQueueTaskId(authoritativeJob.jobId, epoch);
        const expectedTaskId = buildQueueTaskId(authoritativeJob.jobId, epoch);
        if (taskId !== expectedTaskId) {
          // Guard against obsolete task identity mismatch
          counters.skippedObsolete++;
          emit({
            event: 'reconciler_job_skipped',
            jobId: authoritativeJob.jobId,
            status: authoritativeJob.status,
            dispatchEpoch: epoch,
            reason: 'obsolete_task_id',
          });
          continue;
        }

        const scheduleTimeIso =
          authoritativeJob.status === 'retry_wait' && authoritativeJob.nextAttemptAt
            ? Date.parse(authoritativeJob.nextAttemptAt) > nowMs
              ? authoritativeJob.nextAttemptAt
              : new Date(nowMs).toISOString()
            : authoritativeJob.nextAttemptAt ?? new Date(nowMs).toISOString();

        try {
          const enqueueRes = await queueAdapter.enqueueTask({
            jobId: authoritativeJob.jobId,
            taskId,
            recordingId: authoritativeJob.recordingId,
            organizationId: authoritativeJob.organizationId,
            userId: authoritativeJob.userId,
            jobType: authoritativeJob.jobType,
            dispatchEpoch: epoch,
            scheduleTimeIso,
            idempotencyKey: `${authoritativeJob.idempotencyKey}:reconcile:${epoch}`,
          });

          if (enqueueRes.alreadyExists && enqueueRes.verifiedLogicalTask !== true) {
            throw new Error(
              `Task "${taskId}" already exists but failed logical identity/epoch verification.`
            );
          }

          await recordIngestionDispatchOutcome({
            jobId: authoritativeJob.jobId,
            expectedEpoch: epoch,
            outcome: 'dispatched',
            taskId,
            taskName: enqueueRes.taskName,
            persistence,
            now: nowMs,
          });

          if (enqueueRes.alreadyExists) {
            counters.alreadyExistsHealed++;
            emit({
              event: 'reconciler_already_exists_healed',
              jobId: authoritativeJob.jobId,
              status: authoritativeJob.status,
              dispatchEpoch: epoch,
            });
          } else {
            counters.enqueued++;
            emit({
              event: 'reconciler_job_enqueued',
              jobId: authoritativeJob.jobId,
              status: authoritativeJob.status,
              dispatchEpoch: epoch,
            });
          }
        } catch (err: any) {
          counters.failed++;
          const msg = err?.message ? String(err.message) : 'Reconciler enqueue failed.';
          await recordIngestionDispatchOutcome({
            jobId: authoritativeJob.jobId,
            expectedEpoch: epoch,
            outcome: 'failed',
            taskId,
            errorMessage: msg,
            persistence,
            now: nowMs,
          }).catch(() => {});
          emit({
            event: 'reconciler_job_failed',
            jobId: authoritativeJob.jobId,
            status: authoritativeJob.status,
            dispatchEpoch: epoch,
            errorMessage: msg,
          });
        }
        continue;
      }

      if (authoritativeJob.status === 'leased' || authoritativeJob.status === 'processing') {
        if (!isIngestionLeaseExpired(authoritativeJob, nowMs)) {
          counters.skippedActiveLease++;
          continue;
        }

        const maxRecoveries =
          authoritativeJob.maxLeaseRecoveries ?? DEFAULT_MAX_LEASE_RECOVERIES;
        if (resolveLeaseRecoveryCount(authoritativeJob) >= maxRecoveries) {
          const exhaustion = await exhaustIngestionJobLeaseRecovery({
            jobId: authoritativeJob.jobId,
            persistence,
            now: nowMs,
          });
          if (exhaustion.transitioned) {
            counters.exhaustedLeaseFailed++;
            emit({
              event: 'reconciler_lease_recovery_exhausted',
              jobId: authoritativeJob.jobId,
              status: 'failed',
              leaseGeneration: exhaustion.job?.leaseGeneration,
              reason: 'max_lease_recoveries_exceeded',
            });
          } else {
            counters.skippedActiveLease++;
          }
          continue;
        }
        if (resolveBusinessAttemptCount(authoritativeJob) >= authoritativeJob.maxAttempts) {
          counters.skippedTerminal++;
          emit({
            event: 'reconciler_job_skipped',
            jobId: authoritativeJob.jobId,
            status: authoritativeJob.status,
            leaseGeneration: authoritativeJob.leaseGeneration,
            reason: 'business_attempt_budget_exhausted',
          });
          continue;
        }

        // Deterministic recovery task at current dispatchEpoch + leaseGeneration
        const recoveryTaskId = buildQueueTaskId(
          authoritativeJob.jobId,
          epoch,
          Math.max(1, authoritativeJob.leaseGeneration)
        );

        try {
          const enqueueRes = await queueAdapter.enqueueTask({
            jobId: authoritativeJob.jobId,
            taskId: recoveryTaskId,
            recordingId: authoritativeJob.recordingId,
            organizationId: authoritativeJob.organizationId,
            userId: authoritativeJob.userId,
            jobType: authoritativeJob.jobType,
            dispatchEpoch: epoch,
            scheduleTimeIso: new Date(nowMs).toISOString(),
            idempotencyKey: `${authoritativeJob.idempotencyKey}:recover:${epoch}:${authoritativeJob.leaseGeneration}`,
          });

          if (enqueueRes.alreadyExists && enqueueRes.verifiedLogicalTask !== true) {
            throw new Error(
              `Recovery task "${recoveryTaskId}" already exists but failed logical identity verification.`
            );
          }

          if (enqueueRes.alreadyExists) {
            counters.alreadyExistsHealed++;
          } else {
            counters.expiredLeaseRecovered++;
            emit({
              event: 'reconciler_expired_lease_recovered',
              jobId: authoritativeJob.jobId,
              status: authoritativeJob.status,
              dispatchEpoch: epoch,
              leaseGeneration: authoritativeJob.leaseGeneration,
            });
          }
        } catch (err: any) {
          counters.failed++;
          emit({
            event: 'reconciler_job_failed',
            jobId: authoritativeJob.jobId,
            status: authoritativeJob.status,
            dispatchEpoch: epoch,
            leaseGeneration: authoritativeJob.leaseGeneration,
            errorMessage: err?.message ? String(err.message) : 'Lease recovery enqueue failed.',
          });
        }
      }
    }

    if (leaseLost || aborted) {
      hasMore = false;
      break;
    }

    cursor = queryRes.nextCursor;
    if (!cursor) {
      hasMore = false;
      break;
    }
    hasMore = page === safeMaxPages - 1;
  }

  if (!aborted && abortSignal?.aborted) {
    aborted = true;
    emit({
      event: 'reconciler_aborted',
      leaseGeneration: claimedLease?.leaseGeneration,
      reason: 'aborted_before_cursor_advance',
    });
  }

  let cursorAdvanced: boolean | undefined;
  if (cursorStore && claimedLease && params.cursor === undefined) {
    if (leaseLost || aborted) {
      cursorAdvanced = false;
      hasMore = false;
    } else {
      cursorAdvanced = await cursorStore.advanceCursor({
        ownerId: claimedLease.ownerId,
        leaseGeneration: claimedLease.leaseGeneration,
        nextCursor: hasMore ? cursor : undefined,
        nowMs: nowProvider(),
      });
      if (!cursorAdvanced) {
        leaseLost = true;
        hasMore = false;
        emit({
          event: 'reconciler_cursor_advance_fenced',
          leaseGeneration: claimedLease.leaseGeneration,
          reason: 'stale_or_expired_reconciler_lease',
        });
      }
    }
  }

  if (aborted) {
    hasMore = false;
    return {
      counters,
      hasMore: false,
      aborted: true,
      ...(leaseLost ? { leaseLost: true } : {}),
      ...(cursorAdvanced !== undefined ? { cursorAdvanced } : {}),
    };
  }

  emit({ event: 'reconciler_completed', counters });
  return {
    counters,
    hasMore,
    ...(hasMore && !leaseLost && cursor ? { nextCursor: cursor } : {}),
    ...(leaseLost ? { leaseLost: true } : {}),
    ...(cursorAdvanced !== undefined ? { cursorAdvanced } : {}),
  };
}
