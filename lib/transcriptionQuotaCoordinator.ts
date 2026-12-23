/**
 * lib/transcriptionQuotaCoordinator.ts
 *
 * Shared, fail-closed transcription-minute accounting coordinator built on top of
 * `TranscriptionQuotaService`.
 *
 * Centralizes:
 * - Billable-minute derivation from authoritative measured audio duration
 * - Deterministic quota reservation & duplicate/recovery guards
 * - Durable inference-result checkpointing & crash-window recovery
 * - Pre-inference validation release vs. in-flight uncertainty preservation
 * - Independent quota heartbeat lifecycle
 * - Settlement on verified completion & late-completion evidence recording on lease loss
 */

import {
  deriveQuotaReservationKey,
  TranscriptionQuotaService,
  validateAudioDurationSeconds,
  type GeminiTokenUsageMetadata,
  type SettleQuotaResult,
} from './transcriptionQuotaService.js';

export const DEFAULT_QUOTA_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_QUOTA_INFERENCE_LEASE_MS = 180_000;
export const INFERENCE_CHECKPOINTS_COLLECTION = 'transcription_inference_checkpoints';

const DEFINITIVE_PRE_API_ERROR_CODES = new Set([
  'MISSING_AUDIO_DATA',
  'AUDIO_EXCEEDS_FILE_LIMIT',
  'AUDIO_EXCEEDS_INLINE_LIMIT',
  'FILE_API_UNAVAILABLE',
  'INVALID_TARGET_LANGUAGE',
  'INVALID_AUDIO_FORMAT',
]);

export function computeBillableMinutes(audioDurationSeconds: number): number {
  const validSeconds = validateAudioDurationSeconds(audioDurationSeconds);
  return Math.max(1, Math.ceil(validSeconds / 60));
}

export function isDefinitiveNonExecutionGeminiError(err: any): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err.definitiveNonExecution === true) return true;
  return typeof err.code === 'string' && DEFINITIVE_PRE_API_ERROR_CODES.has(err.code);
}

export interface InferenceResultCheckpoint<T> {
  userId: string;
  reservationId: string;
  organizationId?: string | null;
  operationId: string;
  inferenceOperationId: string;
  audioDurationSeconds: number;
  billableMinutes: number;
  result: T;
  createdAt: string;
}

export interface InferenceCheckpointStore<T> {
  load(key: string): Promise<InferenceResultCheckpoint<T> | null>;
  save(key: string, checkpoint: InferenceResultCheckpoint<T>): Promise<void>;
}

export function createFirestoreInferenceCheckpointStore<T>(db: any): InferenceCheckpointStore<T> {
  return {
    async load(key: string): Promise<InferenceResultCheckpoint<T> | null> {
      if (!db || typeof db.collection !== 'function') return null;
      const snap = await db.collection(INFERENCE_CHECKPOINTS_COLLECTION).doc(key).get();
      if (!snap.exists) return null;
      return (snap.data() as InferenceResultCheckpoint<T>) ?? null;
    },
    async save(key: string, checkpoint: InferenceResultCheckpoint<T>): Promise<void> {
      if (!db || typeof db.collection !== 'function') return;
      await db.collection(INFERENCE_CHECKPOINTS_COLLECTION).doc(key).set(checkpoint);
    },
  };
}

export interface ExecuteMeteredTranscriptionOptions<T> {
  quotaService: TranscriptionQuotaService;
  userId: string;
  reservationId: string;
  organizationId?: string | null;
  audioDurationSeconds: number;
  attemptSuffix?: string | number;
  allowCrossBillingPeriodSettlement?: boolean;
  heartbeatIntervalMs?: number;
  inferenceLeaseDurationMs?: number;
  checkpointStore?: InferenceCheckpointStore<T> | null;
  existingCompletedResult?: T;
  preInferenceCheck?: () => Promise<
    | { ok: true }
    | { ok: false; code: string; message: string; isRetryable?: boolean }
  >;
  runInference: (ctx: {
    reservationId: string;
    operationId: string;
    inferenceOperationId: string;
  }) => Promise<T>;
  extractTokenUsage?: (result: T) => GeminiTokenUsageMetadata | undefined;
  isDefinitiveNonExecution?: (err: any) => boolean;
  onHeartbeatFailure?: (err: any) => void;
  nowProvider?: () => number;
  logger?: {
    warn?: (msg: string, meta?: any) => void;
    error?: (msg: string, meta?: any) => void;
  };
}

export interface ExecuteMeteredTranscriptionResult<T> {
  ok: boolean;
  result?: T;
  stage?: 'reserve' | 'pre_inference_check' | 'start_inference' | 'inference' | 'checkpoint' | 'settle';
  errorCode?: string;
  message?: string;
  neverInvokedGemini?: boolean;
  isRetryable?: boolean;
  preservedForRecovery?: boolean;
  lateEvidenceRecorded?: boolean;
  recoveredFromCheckpoint?: boolean;
  alreadySettled?: boolean;
  availableMinutes?: number;
  estimatedMinutes?: number;
  reservationId?: string;
  operationId?: string;
  inferenceOperationId?: string;
  settledMinutes?: number;
  billing?: SettleQuotaResult;
  error?: any;
}

export async function executeMeteredTranscription<T>(
  options: ExecuteMeteredTranscriptionOptions<T>
): Promise<ExecuteMeteredTranscriptionResult<T>> {
  const {
    quotaService,
    userId,
    reservationId,
    organizationId,
    audioDurationSeconds,
    attemptSuffix,
    allowCrossBillingPeriodSettlement = true,
    heartbeatIntervalMs = DEFAULT_QUOTA_HEARTBEAT_INTERVAL_MS,
    inferenceLeaseDurationMs = DEFAULT_QUOTA_INFERENCE_LEASE_MS,
    preInferenceCheck,
    runInference,
    extractTokenUsage,
    isDefinitiveNonExecution = isDefinitiveNonExecutionGeminiError,
    onHeartbeatFailure,
    nowProvider = () => Date.now(),
    logger,
  } = options;

  const billableMinutes = computeBillableMinutes(audioDurationSeconds);
  let effectiveReservationId = reservationId;

  const resolvedCheckpointStore: InferenceCheckpointStore<T> | null =
    options.checkpointStore !== undefined
      ? options.checkpointStore
      : typeof (quotaService as any)?.getDb === 'function'
        ? createFirestoreInferenceCheckpointStore<T>((quotaService as any).getDb())
        : null;

  const primaryCheckpointKey = deriveQuotaReservationKey(userId, reservationId);
  let checkpoint: InferenceResultCheckpoint<T> | null = null;
  if (resolvedCheckpointStore) {
    try {
      const loaded = await resolvedCheckpointStore.load(primaryCheckpointKey);
      if (loaded && loaded.userId === userId && loaded.result !== undefined) {
        checkpoint = loaded;
      }
    } catch (cpErr: any) {
      logger?.warn?.('[TranscriptionQuotaCoordinator] Failed to load inference checkpoint.', {
        reservationId,
        error: cpErr?.message || String(cpErr),
      });
    }
  }

  const recoverableResult: T | undefined =
    options.existingCompletedResult !== undefined
      ? options.existingCompletedResult
      : checkpoint?.result;

  // 1. Reserve quota
  let reserveRes = await quotaService.reserveQuota({
    userId,
    reservationId: effectiveReservationId,
    estimatedMinutes: billableMinutes,
    ...(organizationId !== undefined ? { organizationId } : {}),
    now: nowProvider(),
  });

  // If a prior attempt released pre-inference (proving Gemini definitively never ran),
  // allocate a fresh attempt-scoped reservation ID when attemptSuffix is provided.
  if (
    !reserveRes.success &&
    reserveRes.errorCode === 'RESERVATION_ALREADY_RELEASED' &&
    attemptSuffix !== undefined &&
    String(attemptSuffix).trim().length > 0
  ) {
    effectiveReservationId = `${reservationId}_att${String(attemptSuffix).trim()}`;
    reserveRes = await quotaService.reserveQuota({
      userId,
      reservationId: effectiveReservationId,
      estimatedMinutes: billableMinutes,
      ...(organizationId !== undefined ? { organizationId } : {}),
      now: nowProvider(),
    });
  }

  if (!reserveRes.success || !reserveRes.operationId) {
    const code = reserveRes.errorCode || 'QUOTA_RESERVATION_FAILED';

    // Crash-window recovery: reservation was already settled once, and we have the durable result
    if (code === 'RESERVATION_ALREADY_SETTLED' && recoverableResult !== undefined) {
      return {
        ok: true,
        result: recoverableResult,
        recoveredFromCheckpoint: true,
        alreadySettled: true,
        reservationId: effectiveReservationId,
        operationId: checkpoint?.operationId,
        inferenceOperationId: checkpoint?.inferenceOperationId,
        settledMinutes: checkpoint?.billableMinutes ?? billableMinutes,
      };
    }

    // Crash-window recovery: reservation moved to recovery_required while checkpoint exists ->
    // ensure late-completion evidence is recorded idempotently without re-invoking Gemini
    if (code === 'RESERVATION_IN_RECOVERY' && checkpoint?.inferenceOperationId) {
      await quotaService
        .recordLateCompletionEvidence({
          userId,
          reservationId: effectiveReservationId,
          ...(organizationId ? { organizationId } : {}),
          inferenceOperationId: checkpoint.inferenceOperationId,
          audioDurationSeconds: checkpoint.audioDurationSeconds ?? audioDurationSeconds,
          billableMinutes: checkpoint.billableMinutes ?? billableMinutes,
          tokenUsage: extractTokenUsage?.(checkpoint.result),
          finishReason: 'CHECKPOINT_RECOVERY_PENDING',
          now: nowProvider(),
        })
        .catch(() => {});
    }

    const isRetryable = code === 'RESERVATION_IN_RECOVERY';
    return {
      ok: false,
      stage: 'reserve',
      errorCode: code,
      message: reserveRes.error || 'Unable to reserve transcription quota.',
      neverInvokedGemini: true,
      isRetryable,
      availableMinutes: reserveRes.availableMinutes,
      estimatedMinutes: reserveRes.estimatedMinutes ?? billableMinutes,
      reservationId: effectiveReservationId,
    };
  }

  const operationId = reserveRes.operationId;

  // Crash-window recovery: if we already have a durable completed result (from checkpoint or persisted transcript),
  // skip Gemini completely and settle quota once.
  if (recoverableResult !== undefined) {
    let activeInferenceOpId = checkpoint?.inferenceOperationId;
    if (!activeInferenceOpId) {
      const startRes = await quotaService.startInference({
        userId,
        reservationId: effectiveReservationId,
        operationId,
        leaseDurationMs: inferenceLeaseDurationMs,
        now: nowProvider(),
      });
      if (startRes.success && startRes.inferenceOperationId) {
        activeInferenceOpId = startRes.inferenceOperationId;
      }
    }

    const settleRes = await quotaService.settleQuota({
      userId,
      reservationId: effectiveReservationId,
      operationId,
      actualMinutes: billableMinutes,
      allowCrossBillingPeriodSettlement,
      now: nowProvider(),
    });

    if (settleRes.success) {
      return {
        ok: true,
        result: recoverableResult,
        recoveredFromCheckpoint: true,
        alreadySettled: Boolean(settleRes.alreadySettled),
        reservationId: effectiveReservationId,
        operationId,
        inferenceOperationId: activeInferenceOpId ?? settleRes.inferenceOperationId,
        settledMinutes: settleRes.settledMinutes ?? billableMinutes,
        billing: settleRes,
      };
    }

    let lateEvidenceRecorded = false;
    if (activeInferenceOpId) {
      const ev = await quotaService
        .recordLateCompletionEvidence({
          userId,
          reservationId: effectiveReservationId,
          ...(organizationId ? { organizationId } : {}),
          inferenceOperationId: activeInferenceOpId,
          audioDurationSeconds,
          billableMinutes,
          tokenUsage: extractTokenUsage?.(recoverableResult),
          finishReason: 'CHECKPOINT_SETTLEMENT_BLOCKED',
          now: nowProvider(),
        })
        .catch(() => ({ success: false }));
      lateEvidenceRecorded = ev.success;
    }

    return {
      ok: false,
      stage: 'settle',
      errorCode: settleRes.errorCode || 'QUOTA_SETTLEMENT_FAILED',
      message: settleRes.error || 'Quota settlement failed during checkpoint recovery.',
      neverInvokedGemini: true,
      isRetryable:
        settleRes.errorCode === 'STALE_OPERATION_ID' ||
        settleRes.errorCode === 'RESERVATION_IN_RECOVERY',
      preservedForRecovery: true,
      lateEvidenceRecorded,
      recoveredFromCheckpoint: true,
      result: recoverableResult,
      reservationId: effectiveReservationId,
      operationId,
      inferenceOperationId: activeInferenceOpId,
    };
  }

  // 2. Optional pre-inference check (e.g., worker lease validation) before startInference
  if (preInferenceCheck) {
    let checkRes: { ok: boolean; code?: string; message?: string; isRetryable?: boolean };
    try {
      checkRes = await preInferenceCheck();
    } catch (checkErr: any) {
      await quotaService
        .releaseQuota({
          userId,
          reservationId: effectiveReservationId,
          operationId,
          reason: 'PRE_INFERENCE_CHECK_THREW',
          now: nowProvider(),
        })
        .catch(() => {});
      return {
        ok: false,
        stage: 'pre_inference_check',
        errorCode: 'PRE_INFERENCE_CHECK_FAILED',
        message: checkErr?.message || 'Pre-inference validation failed.',
        neverInvokedGemini: true,
        isRetryable: true,
        reservationId: effectiveReservationId,
        operationId,
        error: checkErr,
      };
    }

    if (!checkRes.ok) {
      await quotaService
        .releaseQuota({
          userId,
          reservationId: effectiveReservationId,
          operationId,
          reason: `PRE_INFERENCE_CHECK_FAILED:${checkRes.code || 'REJECTED'}`,
          now: nowProvider(),
        })
        .catch(() => {});
      return {
        ok: false,
        stage: 'pre_inference_check',
        errorCode: checkRes.code || 'PRE_INFERENCE_CHECK_FAILED',
        message: checkRes.message || 'Pre-inference validation failed.',
        neverInvokedGemini: true,
        isRetryable: checkRes.isRetryable ?? true,
        reservationId: effectiveReservationId,
        operationId,
      };
    }
  }

  // 3. Transition reservation to 'inference_in_flight'
  const startRes = await quotaService.startInference({
    userId,
    reservationId: effectiveReservationId,
    operationId,
    leaseDurationMs: inferenceLeaseDurationMs,
    now: nowProvider(),
  });

  if (!startRes.success || !startRes.inferenceOperationId) {
    if (startRes.errorCode === 'LEASE_EXPIRED') {
      await quotaService
        .releaseQuota({
          userId,
          reservationId: effectiveReservationId,
          operationId,
          reason: 'PRE_INFERENCE_LEASE_EXPIRED',
          now: nowProvider(),
        })
        .catch(() => {});
    }
    return {
      ok: false,
      stage: 'start_inference',
      errorCode: startRes.errorCode || 'START_INFERENCE_FAILED',
      message: startRes.error || 'Failed to start metered inference.',
      neverInvokedGemini: true,
      isRetryable: true,
      reservationId: effectiveReservationId,
      operationId,
    };
  }

  // Prevent a second worker/request from repeating an inference that was already started
  if (startRes.alreadyStarted) {
    return {
      ok: false,
      stage: 'start_inference',
      errorCode: 'INFERENCE_ALREADY_IN_FLIGHT',
      message: 'Inference is already in flight or awaiting recovery for this reservation.',
      neverInvokedGemini: true,
      isRetryable: true,
      reservationId: effectiveReservationId,
      operationId,
      inferenceOperationId: startRes.inferenceOperationId,
    };
  }

  const inferenceOperationId = startRes.inferenceOperationId;

  // 4. Run independent quota heartbeat while inference is executing
  let stopped = false;
  let inFlightHeartbeat: Promise<void> | null = null;
  const triggerHeartbeat = () => {
    if (stopped || inFlightHeartbeat) return;
    inFlightHeartbeat = quotaService
      .heartbeatQuota({
        userId,
        reservationId: effectiveReservationId,
        operationId,
        now: nowProvider(),
      })
      .then((hbRes) => {
        if (!hbRes.success) {
          onHeartbeatFailure?.(new Error(hbRes.error || hbRes.errorCode || 'Quota heartbeat rejected'));
        }
      })
      .catch((hbErr) => {
        logger?.warn?.('[TranscriptionQuotaCoordinator] Quota heartbeat error (preserving in-flight reservation).', {
          reservationId: effectiveReservationId,
          error: hbErr?.message || String(hbErr),
        });
        onHeartbeatFailure?.(hbErr);
      })
      .finally(() => {
        inFlightHeartbeat = null;
      });
  };

  const intervalId =
    heartbeatIntervalMs > 0
      ? setInterval(triggerHeartbeat, heartbeatIntervalMs)
      : null;
  if (intervalId && typeof (intervalId as any).unref === 'function') {
    (intervalId as any).unref();
  }

  let inferenceResult: T;
  try {
    inferenceResult = await runInference({
      reservationId: effectiveReservationId,
      operationId,
      inferenceOperationId,
    });
  } catch (infErr: any) {
    stopped = true;
    if (intervalId) clearInterval(intervalId);
    if (inFlightHeartbeat) await inFlightHeartbeat;

    if (isDefinitiveNonExecution(infErr)) {
      await quotaService
        .releaseQuota({
          userId,
          reservationId: effectiveReservationId,
          operationId,
          reason: `DEFINITIVE_PRE_API_FAILURE:${infErr?.code || 'VALIDATION'}`,
          now: nowProvider(),
        })
        .catch(() => {});

      return {
        ok: false,
        stage: 'inference',
        errorCode: infErr?.code || 'PRE_API_VALIDATION_FAILED',
        message: infErr?.message || 'Audio failed pre-inference validation.',
        neverInvokedGemini: true,
        isRetryable: false,
        reservationId: effectiveReservationId,
        operationId,
        inferenceOperationId,
        error: infErr,
      };
    }

    // Uncertain outcome: NEVER release quota automatically; leave for recovery
    return {
      ok: false,
      stage: 'inference',
      errorCode: infErr?.code || 'INFERENCE_UNCERTAIN_FAILURE',
      message: infErr?.message || 'Transcription inference failed or aborted with uncertain outcome.',
      neverInvokedGemini: false,
      isRetryable: Boolean(infErr?.isTransient ?? true),
      preservedForRecovery: true,
      reservationId: effectiveReservationId,
      operationId,
      inferenceOperationId,
      error: infErr,
    };
  } finally {
    stopped = true;
    if (intervalId) clearInterval(intervalId);
    if (inFlightHeartbeat) await inFlightHeartbeat;
  }

  // 4.5. Persist durable inference-result checkpoint BEFORE settlement so any crash
  // before settlement or before transcript publication can recover without re-running Gemini.
  if (resolvedCheckpointStore) {
    const checkpointKey = deriveQuotaReservationKey(userId, effectiveReservationId);
    try {
      await resolvedCheckpointStore.save(checkpointKey, {
        userId,
        reservationId: effectiveReservationId,
        ...(organizationId !== undefined ? { organizationId } : {}),
        operationId,
        inferenceOperationId,
        audioDurationSeconds,
        billableMinutes,
        result: inferenceResult,
        createdAt: new Date(nowProvider()).toISOString(),
      });
    } catch (cpSaveErr: any) {
      logger?.error?.('[TranscriptionQuotaCoordinator] Failed to persist inference checkpoint; failing closed before settlement and preserving reservation for recovery.', {
        reservationId: effectiveReservationId,
        error: cpSaveErr?.message || String(cpSaveErr),
      });
      return {
        ok: false,
        stage: 'checkpoint',
        errorCode: 'INFERENCE_CHECKPOINT_PERSISTENCE_FAILED',
        message: 'Failed to persist durable inference checkpoint; preserving reservation for recovery.',
        neverInvokedGemini: false,
        isRetryable: true,
        preservedForRecovery: true,
        reservationId: effectiveReservationId,
        operationId,
        inferenceOperationId,
        error: cpSaveErr,
      };
    }
  }

  // 5. Settle quota on verified inference completion
  const settleRes = await quotaService.settleQuota({
    userId,
    reservationId: effectiveReservationId,
    operationId,
    actualMinutes: billableMinutes,
    allowCrossBillingPeriodSettlement,
    now: nowProvider(),
  });

  if (settleRes.success) {
    return {
      ok: true,
      result: inferenceResult,
      reservationId: effectiveReservationId,
      operationId,
      inferenceOperationId,
      settledMinutes: settleRes.settledMinutes ?? billableMinutes,
      billing: settleRes,
    };
  }

  // Settlement failed (e.g., lease rotated to recovery_required while Gemini ran).
  // Record immutable late-completion evidence so authorized reconciliation can settle safely.
  let lateEvidenceRecorded = false;
  try {
    const evidenceRes = await quotaService.recordLateCompletionEvidence({
      userId,
      reservationId: effectiveReservationId,
      ...(organizationId ? { organizationId } : {}),
      inferenceOperationId,
      audioDurationSeconds,
      billableMinutes,
      tokenUsage: extractTokenUsage?.(inferenceResult),
      finishReason: 'COMPLETED_SETTLEMENT_BLOCKED',
      now: nowProvider(),
    });
    lateEvidenceRecorded = evidenceRes.success;
  } catch (evErr: any) {
    logger?.warn?.('[TranscriptionQuotaCoordinator] Failed to record late completion evidence.', {
      reservationId: effectiveReservationId,
      error: evErr?.message || String(evErr),
    });
  }

  return {
    ok: false,
    stage: 'settle',
    errorCode: settleRes.errorCode || 'QUOTA_SETTLEMENT_FAILED',
    message: settleRes.error || 'Quota settlement failed after inference completion.',
    neverInvokedGemini: false,
    isRetryable:
      settleRes.errorCode === 'STALE_OPERATION_ID' ||
      settleRes.errorCode === 'RESERVATION_IN_RECOVERY',
    preservedForRecovery: true,
    lateEvidenceRecorded,
    result: inferenceResult,
    reservationId: effectiveReservationId,
    operationId,
    inferenceOperationId,
  };
}
