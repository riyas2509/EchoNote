import crypto from 'node:crypto';
import {
  buildServerStoragePath,
  transitionUploadSessionState,
  type ResumableStorageAdapter,
  type UploadPersistenceAdapter,
} from './uploadSessionService.js';
import type { UploadSessionRecord, UploadSessionState } from '../types.js';

export type UploadCleanupOutcome =
  | 'cleaned'
  | 'no_object'
  | 'already_cleaned'
  | 'skipped_not_found'
  | 'skipped_not_expired'
  | 'skipped_protected_state'
  | 'skipped_active_cleanup_lease'
  | 'skipped_stale_cleanup_owner'
  | 'skipped_canonical_recording_exists'
  | 'skipped_path_mismatch'
  | 'failed';

export interface UploadCleanupResult {
  sessionId: string;
  outcome: UploadCleanupOutcome;
  ownerToken?: string;
  storagePath?: string;
  generation?: string | number;
  error?: string;
}

const DEFAULT_CLEANUP_LEASE_MS = 60_000;
const DEFAULT_CLEANUP_OPERATION_TIMEOUT_MS = 20_000;

function parseTimestampMs(raw: Date | string | number | undefined): number {
  if (raw === undefined) return Date.now();
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'number') return raw;
  return Date.parse(raw);
}

class CleanupOperationTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} exceeded bounded timeout (${timeoutMs}ms).`);
    this.name = 'CleanupOperationTimeoutError';
  }
}

interface BoundedOperationOutcome<T> {
  settled: boolean;
  value?: T;
  error?: unknown;
  timedOut: boolean;
  inFlightPromise: Promise<T>;
}

async function runBoundedExternalOperation<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<BoundedOperationOutcome<T>> {
  const inFlightPromise = Promise.resolve().then(() => operation());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      inFlightPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new CleanupOperationTimeoutError(label, timeoutMs));
        }, timeoutMs);
      }),
    ]);
    return { settled: true, value, timedOut: false, inFlightPromise };
  } catch (error) {
    if (error instanceof CleanupOperationTimeoutError) {
      return { settled: false, error, timedOut: true, inFlightPromise };
    }
    return { settled: true, error, timedOut: false, inFlightPromise };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const PROTECTED_STATES = new Set<UploadSessionState>([
  'finalizing',
  'verified',
  'queued',
  'completed',
  'duplicate_linked',
]);

/**
 * Safely cleans up an expired, aborted, or failed upload session's unverified storage object.
 *
 * Safety invariants:
 * 1. Acquires an exclusive, time-bounded transactional cleanup lease (cleanupOwnerToken + cleanupLeaseExpiresAt).
 * 2. Refuses cleanup while another worker holds a valid active cleanup lease.
 * 3. Recovers expired cleanup leases if a previous cleanup worker crashed.
 * 4. Refuses cleanup for finalizing, verified, queued, completed, or duplicate_linked sessions,
 *    or if a canonical recording exists for recordingId / linkedCanonicalRecordingId.
 * 5. Verifies session.storagePath equals the server-derived path for that session.
 * 6. Uses object-generation preconditions (ifGenerationMatch) when deleting.
 * 7. Verifies cleanupOwnerToken ownership before recording cleanup success or failure.
 */
export async function cleanupExpiredUploadSession(params: {
  sessionId: string;
  persistence: UploadPersistenceAdapter;
  storageAdapter: ResumableStorageAdapter;
  ownerToken?: string;
  leaseDurationMs?: number;
  operationTimeoutMs?: number;
  now?: Date | string | number;
  nowProvider?: () => Date | string | number;
}): Promise<UploadCleanupResult> {
  const { sessionId, persistence, storageAdapter } = params;
  const ownerToken = (params.ownerToken ?? '').trim() || `cln_${crypto.randomUUID()}`;
  const leaseDurationMs =
    typeof params.leaseDurationMs === 'number' && params.leaseDurationMs > 0
      ? params.leaseDurationMs
      : DEFAULT_CLEANUP_LEASE_MS;
  const requestedTimeoutMs =
    typeof params.operationTimeoutMs === 'number' && params.operationTimeoutMs > 0
      ? params.operationTimeoutMs
      : Math.min(DEFAULT_CLEANUP_OPERATION_TIMEOUT_MS, Math.max(1, Math.floor(leaseDurationMs * 0.4)));
  const operationTimeoutMs = Math.min(requestedTimeoutMs, Math.max(1, leaseDurationMs - 1));

  const getNowMs = (): number =>
    params.nowProvider ? parseTimestampMs(params.nowProvider()) : parseTimestampMs(params.now);

  const nowMs = getNowMs();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();

  // Phase 1: Atomically verify eligibility and acquire exclusive cleanup lease
  const claim = await persistence.runTransaction(async (tx): Promise<
    | { eligible: false; result: UploadCleanupResult }
    | { eligible: true; session: UploadSessionRecord }
  > => {
    const current = await tx.getSession(sessionId);
    if (!current) {
      return { eligible: false, result: { sessionId, outcome: 'skipped_not_found' } };
    }

    if (PROTECTED_STATES.has(current.state)) {
      return {
        eligible: false,
        result: { sessionId, outcome: 'skipped_protected_state', storagePath: current.storagePath },
      };
    }

    if (current.cleanupStatus === 'cleaned') {
      return {
        eligible: false,
        result: { sessionId, outcome: 'already_cleaned', storagePath: current.storagePath },
      };
    }

    // Exclusive cleanup lease check
    if (
      current.cleanupStatus === 'pending' &&
      current.cleanupOwnerToken &&
      current.cleanupLeaseExpiresAt
    ) {
      const activeLeaseExpMs = Date.parse(current.cleanupLeaseExpiresAt);
      if (Number.isFinite(activeLeaseExpMs) && nowMs < activeLeaseExpMs) {
        return {
          eligible: false,
          result: {
            sessionId,
            outcome: 'skipped_active_cleanup_lease',
            storagePath: current.storagePath,
          },
        };
      }
    }

    const expiresAtMs = Date.parse(current.expiresAt);
    const isExpiredByTime =
      (current.state === 'initiated' || current.state === 'uploading') &&
      Number.isFinite(expiresAtMs) &&
      nowMs > expiresAtMs;
    const isTerminalAbortedOrFailed =
      current.state === 'expired' || current.state === 'aborted' || current.state === 'failed';

    if (!isExpiredByTime && !isTerminalAbortedOrFailed) {
      return {
        eligible: false,
        result: { sessionId, outcome: 'skipped_not_expired', storagePath: current.storagePath },
      };
    }

    const expectedPath = buildServerStoragePath({
      organizationId: current.organizationId,
      userId: current.userId,
      recordingId: current.recordingId,
      fileName: current.expectedFileName,
    });
    if (current.storagePath !== expectedPath) {
      return {
        eligible: false,
        result: { sessionId, outcome: 'skipped_path_mismatch', storagePath: current.storagePath },
      };
    }

    const ownRec = await tx.getRecording(current.recordingId);
    if (ownRec) {
      return {
        eligible: false,
        result: {
          sessionId,
          outcome: 'skipped_canonical_recording_exists',
          storagePath: current.storagePath,
        },
      };
    }
    if (current.linkedCanonicalRecordingId) {
      const linkedRec = await tx.getRecording(current.linkedCanonicalRecordingId);
      if (linkedRec) {
        return {
          eligible: false,
          result: {
            sessionId,
            outcome: 'skipped_canonical_recording_exists',
            storagePath: current.storagePath,
          },
        };
      }
    }

    const claimed: UploadSessionRecord =
      current.state === 'initiated' || current.state === 'uploading'
        ? transitionUploadSessionState(current, 'expired', nowIso, {
            failureCode: 'SESSION_EXPIRED',
            failureReason: 'Upload session expired before finalization.',
            cleanupStatus: 'pending',
            cleanupOwnerToken: ownerToken,
            cleanupLeaseExpiresAt: leaseExpiresAt,
            cleanupError: null,
          })
        : {
            ...current,
            cleanupStatus: 'pending',
            cleanupOwnerToken: ownerToken,
            cleanupLeaseExpiresAt: leaseExpiresAt,
            cleanupError: null,
            updatedAt: nowIso,
          };

    await tx.saveSession(claimed);
    return { eligible: true, session: claimed };
  });

  if (claim.eligible === false) {
    return claim.result;
  }

  const { session } = claim;

  const persistOwnedOutcome = async (
    patch: Partial<UploadSessionRecord>
  ): Promise<boolean> => {
    const persistNowMs = getNowMs();
    const persistNowIso = new Date(persistNowMs).toISOString();
    return persistence.runTransaction(async (tx) => {
      const latest = await tx.getSession(sessionId);
      if (
        !latest ||
        PROTECTED_STATES.has(latest.state) ||
        latest.cleanupOwnerToken !== ownerToken
      ) {
        return false;
      }
      const leaseExpMs = latest.cleanupLeaseExpiresAt
        ? Date.parse(latest.cleanupLeaseExpiresAt)
        : NaN;
      if (!Number.isFinite(leaseExpMs) || persistNowMs >= leaseExpMs) {
        return false;
      }
      await tx.saveSession({
        ...latest,
        ...patch,
        cleanupOwnerToken: null,
        cleanupLeaseExpiresAt: null,
        updatedAt: persistNowIso,
      });
      return true;
    });
  };

  const persistOwnedTimeoutNote = async (timeoutErrorMsg: string): Promise<boolean> => {
    const persistNowMs = getNowMs();
    const persistNowIso = new Date(persistNowMs).toISOString();
    return persistence.runTransaction(async (tx) => {
      const latest = await tx.getSession(sessionId);
      if (
        !latest ||
        PROTECTED_STATES.has(latest.state) ||
        latest.cleanupOwnerToken !== ownerToken
      ) {
        return false;
      }
      const leaseExpMs = latest.cleanupLeaseExpiresAt
        ? Date.parse(latest.cleanupLeaseExpiresAt)
        : NaN;
      if (!Number.isFinite(leaseExpMs) || persistNowMs >= leaseExpMs) {
        return false;
      }
      // Preserve cleanupStatus: 'pending', cleanupOwnerToken, and cleanupLeaseExpiresAt
      // because the external GCS operation cannot be cancelled and may still be in flight.
      await tx.saveSession({
        ...latest,
        cleanupStatus: 'pending',
        cleanupError: timeoutErrorMsg,
        updatedAt: persistNowIso,
      });
      return true;
    });
  };

  // Phase 2: Inspect GCS object metadata within bounded timeout
  const metaOutcome = await runBoundedExternalOperation(
    () => storageAdapter.getTrustedObjectMetadata(session.storagePath),
    operationTimeoutMs,
    'GCS object metadata lookup'
  );

  if (metaOutcome.timedOut) {
    const errMsg =
      metaOutcome.error instanceof Error ? metaOutcome.error.message : String(metaOutcome.error);
    const noted = await persistOwnedTimeoutNote(errMsg);
    // If the in-flight metadata lookup later settles while lease is still valid, release or complete safely.
    void metaOutcome.inFlightPromise
      .then(async (lateMeta) => {
        if (!lateMeta || !lateMeta.exists) {
          await persistOwnedOutcome({
            cleanupStatus: 'cleaned',
            cleanupCompletedAt: new Date(getNowMs()).toISOString(),
            cleanupError: null,
          });
        } else {
          await persistOwnedOutcome({
            cleanupStatus: 'delete_failed',
            cleanupError: errMsg,
          });
        }
      })
      .catch(async (lateErr) => {
        const lateMsg = lateErr instanceof Error ? lateErr.message : String(lateErr);
        await persistOwnedOutcome({
          cleanupStatus: 'delete_failed',
          cleanupError: lateMsg,
        });
      })
      .catch(() => {});

    if (!noted) {
      return {
        sessionId,
        outcome: 'skipped_stale_cleanup_owner',
        ownerToken,
        storagePath: session.storagePath,
      };
    }
    return { sessionId, outcome: 'failed', ownerToken, storagePath: session.storagePath, error: errMsg };
  }

  if (!metaOutcome.settled) {
    return { sessionId, outcome: 'failed', ownerToken, storagePath: session.storagePath };
  }

  if (metaOutcome.error !== undefined) {
    const errMsg =
      metaOutcome.error instanceof Error ? metaOutcome.error.message : String(metaOutcome.error);
    const saved = await persistOwnedOutcome({
      cleanupStatus: 'delete_failed',
      cleanupError: errMsg,
    });
    if (!saved) {
      return {
        sessionId,
        outcome: 'skipped_stale_cleanup_owner',
        ownerToken,
        storagePath: session.storagePath,
      };
    }
    return { sessionId, outcome: 'failed', ownerToken, storagePath: session.storagePath, error: errMsg };
  }

  const trustedMeta = metaOutcome.value!;

  if (!trustedMeta || !trustedMeta.exists) {
    const completedAtIso = new Date(getNowMs()).toISOString();
    const saved = await persistOwnedOutcome({
      cleanupStatus: 'cleaned',
      cleanupCompletedAt: completedAtIso,
      cleanupError: null,
    });
    if (!saved) {
      return {
        sessionId,
        outcome: 'skipped_stale_cleanup_owner',
        ownerToken,
        storagePath: session.storagePath,
      };
    }
    return { sessionId, outcome: 'no_object', ownerToken, storagePath: session.storagePath };
  }

  if (trustedMeta.storagePath !== session.storagePath) {
    return {
      sessionId,
      outcome: 'skipped_path_mismatch',
      ownerToken,
      storagePath: session.storagePath,
    };
  }

  // Phase 2.5: Transactional pre-delete ownership, lease-expiry, and protected-state verification
  const preDeleteNowMs = getNowMs();
  const preDeleteCheck = await persistence.runTransaction(async (tx): Promise<
    | { ok: true }
    | { ok: false; outcome: UploadCleanupOutcome }
  > => {
    const latest = await tx.getSession(sessionId);
    if (!latest) {
      return { ok: false, outcome: 'skipped_not_found' };
    }
    if (PROTECTED_STATES.has(latest.state)) {
      return { ok: false, outcome: 'skipped_protected_state' };
    }
    if (latest.cleanupStatus !== 'pending' || latest.cleanupOwnerToken !== ownerToken) {
      return { ok: false, outcome: 'skipped_stale_cleanup_owner' };
    }
    const leaseExpMs = latest.cleanupLeaseExpiresAt
      ? Date.parse(latest.cleanupLeaseExpiresAt)
      : NaN;
    if (!Number.isFinite(leaseExpMs) || preDeleteNowMs >= leaseExpMs) {
      return { ok: false, outcome: 'skipped_stale_cleanup_owner' };
    }
    return { ok: true };
  });

  if (preDeleteCheck.ok === false) {
    return {
      sessionId,
      outcome: preDeleteCheck.outcome,
      ownerToken,
      storagePath: session.storagePath,
    };
  }

  if (typeof storageAdapter.deleteObject !== 'function') {
    const errMsg = 'Storage adapter does not implement deleteObject.';
    const saved = await persistOwnedOutcome({
      cleanupStatus: 'delete_failed',
      cleanupError: errMsg,
    });
    if (!saved) {
      return {
        sessionId,
        outcome: 'skipped_stale_cleanup_owner',
        ownerToken,
        storagePath: session.storagePath,
      };
    }
    return {
      sessionId,
      outcome: 'failed',
      ownerToken,
      storagePath: session.storagePath,
      generation: trustedMeta.generation,
      error: errMsg,
    };
  }

  const deleteOutcome = await runBoundedExternalOperation(
    () =>
      storageAdapter.deleteObject!(session.storagePath, {
        ifGenerationMatch: trustedMeta.generation,
      }),
    operationTimeoutMs,
    'GCS object deletion'
  );

  if (deleteOutcome.timedOut) {
    const errMsg =
      deleteOutcome.error instanceof Error
        ? deleteOutcome.error.message
        : String(deleteOutcome.error);
    const noted = await persistOwnedTimeoutNote(errMsg);
    // Attach non-leaking completion handler: if the already-submitted GCS delete settles
    // while this worker still holds a valid, unexpired lease, record the authoritative outcome.
    // If the lease has already expired or been superseded, persistOwnedOutcome rejects the update.
    void deleteOutcome.inFlightPromise
      .then(async () => {
        await persistOwnedOutcome({
          cleanupStatus: 'cleaned',
          cleanupCompletedAt: new Date(getNowMs()).toISOString(),
          cleanedObjectGeneration: trustedMeta.generation,
          cleanupError: null,
        });
      })
      .catch(async (lateErr) => {
        const lateMsg = lateErr instanceof Error ? lateErr.message : String(lateErr);
        await persistOwnedOutcome({
          cleanupStatus: 'delete_failed',
          cleanupError: lateMsg,
        });
      })
      .catch(() => {});

    if (!noted) {
      return {
        sessionId,
        outcome: 'skipped_stale_cleanup_owner',
        ownerToken,
        storagePath: session.storagePath,
      };
    }
    return {
      sessionId,
      outcome: 'failed',
      ownerToken,
      storagePath: session.storagePath,
      generation: trustedMeta.generation,
      error: errMsg,
    };
  }

  if (deleteOutcome.error !== undefined) {
    const errMsg =
      deleteOutcome.error instanceof Error
        ? deleteOutcome.error.message
        : String(deleteOutcome.error);
    const saved = await persistOwnedOutcome({
      cleanupStatus: 'delete_failed',
      cleanupError: errMsg,
    });
    if (!saved) {
      return {
        sessionId,
        outcome: 'skipped_stale_cleanup_owner',
        ownerToken,
        storagePath: session.storagePath,
      };
    }
    return {
      sessionId,
      outcome: 'failed',
      ownerToken,
      storagePath: session.storagePath,
      generation: trustedMeta.generation,
      error: errMsg,
    };
  }

  const completedAtIso = new Date(getNowMs()).toISOString();
  const saved = await persistOwnedOutcome({
    cleanupStatus: 'cleaned',
    cleanupCompletedAt: completedAtIso,
    cleanedObjectGeneration: trustedMeta.generation,
    cleanupError: null,
  });
  if (!saved) {
    return {
      sessionId,
      outcome: 'skipped_stale_cleanup_owner',
      ownerToken,
      storagePath: session.storagePath,
    };
  }

  return {
    sessionId,
    outcome: 'cleaned',
    ownerToken,
    storagePath: session.storagePath,
    generation: trustedMeta.generation,
  };
}

export async function cleanupExpiredUploadSessions(params: {
  sessionIds: string[];
  persistence: UploadPersistenceAdapter;
  storageAdapter: ResumableStorageAdapter;
  ownerToken?: string;
  leaseDurationMs?: number;
  operationTimeoutMs?: number;
  now?: Date | string | number;
  nowProvider?: () => Date | string | number;
}): Promise<UploadCleanupResult[]> {
  const results: UploadCleanupResult[] = [];
  for (const sessionId of params.sessionIds) {
    results.push(
      await cleanupExpiredUploadSession({
        sessionId,
        persistence: params.persistence,
        storageAdapter: params.storageAdapter,
        ownerToken: params.ownerToken,
        leaseDurationMs: params.leaseDurationMs,
        operationTimeoutMs: params.operationTimeoutMs,
        now: params.now,
        nowProvider: params.nowProvider,
      })
    );
  }
  return results;
}
