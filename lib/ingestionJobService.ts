import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  IngestionJob,
  IngestionJobResultMetadata,
  IngestionJobStatus,
  IngestionJobType,
  KeywordAnalysisDiagnostic,
  KeywordAnalysisStatus,
  MeetingKeywordIntelligence,
  RecordingPurgeGuardRecord,
  SemanticKeywordCandidate,
  TranscriptChunkDocument,
  TranscriptSegment,
  TranscriptVersionMetadata,
  UploadSessionRecord,
} from '../types';
import {
  assertPurgeGuardAllowsWrite,
  isRecordingPurgeFrozenState,
  isValidLifecycleId,
  RecordingLifecycleError,
} from './recordingLifecycleService';
export type { IngestionJob } from '../types';
import type { StagingAttemptRecord } from './transcriptStagingService';
import type { TranscriptChunkReader } from './transcriptPaginationService';
import {
  hydratePublishedTranscriptChunks,
  TranscriptHydrationError,
} from './transcriptChunkService';
import {
  extractDeterministicKeywordIntelligence,
  sanitizeDiagnosticMessage,
} from './keywordAnalysisService';
import {
  canAdministerRetentionOrLegalHold,
  isPlatformAdminActor,
  resolveActorOrgId,
  resolveNowMs,
  type RetentionActorContext,
} from './retentionPolicyService';
import {
  completeMonitoredDiscoveriesForRecording,
  isValidSha256,
  normalizeSha256,
  type MonitoredDiscoveryCompletionPersistence,
} from './transcriptPublicationGate';
import {
  doesKeywordIntelligenceMatchVersionAndHash,
  isValidSha256Hex,
} from './keywordProvenance';

export const INGESTION_JOB_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_INGESTION_ATTEMPTS = 5;
export const DEFAULT_MAX_LEASE_RECOVERIES = 10;
export const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_BACKOFF_BASE_MS = 10_000; // 10 seconds
export const DEFAULT_BACKOFF_MAX_MS = 15 * 60 * 1000; // 15 minutes

export type IngestionJobErrorCode =
  | 'UNAUTHORIZED'
  | 'TENANT_MISMATCH'
  | 'USER_MISMATCH'
  | 'RECORDING_MISMATCH'
  | 'INVALID_JOB'
  | 'UPLOAD_NOT_VERIFIED'
  | 'DUPLICATE_LINKED_EXCLUDED'
  | 'JOB_NOT_FOUND'
  | 'RECORDING_NOT_FOUND'
  | 'TRANSCRIPT_VERSION_NOT_FOUND'
  | 'TRANSCRIPT_NOT_PUBLISHED'
  | 'STAGING_ATTEMPT_NOT_FOUND'
  | 'STAGING_ATTEMPT_NOT_PUBLISHED'
  | 'PROVENANCE_MISMATCH'
  | 'CONTENT_HASH_MISMATCH'
  | 'CONFIGURATION_MISMATCH'
  | 'INVALID_CHUNK_SOURCE'
  | 'INVALID_STATE_TRANSITION'
  | 'COMPLETED_JOB_IMMUTABLE'
  | 'CANCELLED_JOB_TERMINAL'
  | 'LEASE_CONFLICT'
  | 'LEASE_EXPIRED'
  | 'STALE_WORKER_LEASE'
  | 'MAX_ATTEMPTS_EXCEEDED'
  | 'QUEUE_ENQUEUE_FAILED'
  | 'CANONICAL_TRANSCRIPT_NOT_FOUND'
  | 'KEYWORD_REPAIR_FAILED';

export class IngestionJobError extends Error {
  readonly code: IngestionJobErrorCode;

  constructor(code: IngestionJobErrorCode, message: string) {
    super(message);
    this.name = 'IngestionJobError';
    this.code = code;
  }
}

export const TERMINAL_INGESTION_JOB_STATES = new Set<IngestionJobStatus>([
  'completed',
  'cancelled',
  'expired',
]);

export const VALID_INGESTION_JOB_TRANSITIONS: Record<IngestionJobStatus, IngestionJobStatus[]> = {
  queued: ['leased', 'cancelled', 'expired', 'failed'],
  leased: ['processing', 'retry_wait', 'failed', 'cancelled', 'expired', 'leased', 'completed'],
  processing: ['completed', 'retry_wait', 'failed', 'cancelled', 'expired', 'leased'],
  retry_wait: ['leased', 'cancelled', 'expired', 'failed'],
  failed: ['queued'],
  completed: [],
  cancelled: [],
  expired: [],
};

export interface EnqueueIngestionTaskParams {
  jobId: string;
  taskId: string;
  recordingId: string;
  organizationId: string | null;
  userId: string;
  jobType: IngestionJobType;
  dispatchEpoch?: number;
  scheduleTimeIso?: string | null;
  idempotencyKey: string;
}

export interface EnqueueIngestionTaskResult {
  taskName: string;
  alreadyExists?: boolean;
  verifiedLogicalTask?: boolean;
}

export interface IngestionQueueAdapter {
  readonly provider: 'cloud_tasks' | 'in_memory_mock' | 'local_http';
  enqueueTask(params: EnqueueIngestionTaskParams): Promise<EnqueueIngestionTaskResult>;
}

export interface IngestionJobTransactionContext {
  getJob(jobId: string): Promise<IngestionJob | null>;
  saveJob(job: IngestionJob): Promise<void>;
  getRecording?(recordingId: string): Promise<AudioToTextRecord | null>;
  saveRecording?(recording: AudioToTextRecord): Promise<void>;
  getPurgeGuard?(recordingId: string): Promise<RecordingPurgeGuardRecord | null>;
  getTranscriptVersionMetadata?(
    recordingId: string,
    version: number
  ): Promise<TranscriptVersionMetadata | null>;
  getStagingAttempt?(
    recordingId: string,
    stagedAttemptKey: string
  ): Promise<StagingAttemptRecord | null>;
  getPublishedChunk?(
    recordingId: string,
    version: number,
    chunkIndex: number
  ): Promise<TranscriptChunkDocument | null>;
}

export interface IngestionJobPersistenceAdapter {
  runTransaction<T>(fn: (tx: IngestionJobTransactionContext) => Promise<T>): Promise<T>;
  monitoredDiscoveryPersistence?: MonitoredDiscoveryCompletionPersistence;
  queryJobsForReconciliation?: (params: {
    statuses: IngestionJobStatus[];
    limit: number;
    cursor?: string;
  }) => Promise<{ jobs: IngestionJob[]; nextCursor?: string }>;
}

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export function computeRetryBackoffMs(attemptCount: number, options?: BackoffOptions): number {
  const base = options?.baseDelayMs ?? DEFAULT_BACKOFF_BASE_MS;
  const max = options?.maxDelayMs ?? DEFAULT_BACKOFF_MAX_MS;
  if (!Number.isInteger(attemptCount) || attemptCount < 1) {
    return base;
  }
  const exponent = Math.min(attemptCount - 1, 20);
  const delay = base * Math.pow(2, exponent);
  return Math.min(delay, max);
}

export function buildIngestionJobId(params: {
  organizationId: string | null;
  userId: string;
  recordingId: string;
  jobType: IngestionJobType;
}): string {
  const scopeType = params.organizationId ? 'org' : 'user';
  const scopeId = params.organizationId ?? params.userId;
  const canonicalTuple = JSON.stringify([scopeType, scopeId, params.recordingId, params.jobType]);
  const digest = crypto.createHash('sha256').update(canonicalTuple, 'utf8').digest('hex');
  return `job_${digest}`;
}

export function buildQueueTaskId(
  jobId: string,
  retryEpoch = 0,
  recoveryGeneration?: number
): string {
  const base = retryEpoch > 0 ? `task_${jobId}_r${retryEpoch}` : `task_${jobId}`;
  if (typeof recoveryGeneration === 'number' && recoveryGeneration > 0) {
    return `${base}_g${recoveryGeneration}`;
  }
  return base;
}

export function resolveDispatchEpoch(job: Pick<IngestionJob, 'dispatchEpoch'>): number {
  return typeof job.dispatchEpoch === 'number' &&
    Number.isInteger(job.dispatchEpoch) &&
    job.dispatchEpoch >= 0
    ? job.dispatchEpoch
    : 0;
}

export function resolveBusinessAttemptCount(
  job: Pick<IngestionJob, 'businessAttemptCount' | 'attemptCount'>
): number {
  if (
    typeof job.businessAttemptCount === 'number' &&
    Number.isInteger(job.businessAttemptCount) &&
    job.businessAttemptCount >= 0
  ) {
    return job.businessAttemptCount;
  }
  return Math.max(0, job.attemptCount ?? 0);
}

export function resolveLeaseRecoveryCount(job: Pick<IngestionJob, 'leaseRecoveryCount'>): number {
  return typeof job.leaseRecoveryCount === 'number' &&
    Number.isInteger(job.leaseRecoveryCount) &&
    job.leaseRecoveryCount >= 0
    ? job.leaseRecoveryCount
    : 0;
}

export function validateIngestionJobTransition(
  currentStatus: IngestionJobStatus,
  nextStatus: IngestionJobStatus
): void {
  if (currentStatus === 'completed') {
    throw new IngestionJobError(
      'COMPLETED_JOB_IMMUTABLE',
      'Completed ingestion jobs are immutable and cannot transition.'
    );
  }
  if (currentStatus === 'cancelled') {
    throw new IngestionJobError(
      'CANCELLED_JOB_TERMINAL',
      'Cancelled ingestion jobs cannot restart without a new job identity.'
    );
  }
  const allowed = VALID_INGESTION_JOB_TRANSITIONS[currentStatus] ?? [];
  if (!allowed.includes(nextStatus)) {
    throw new IngestionJobError(
      'INVALID_STATE_TRANSITION',
      `Invalid ingestion job state transition from "${currentStatus}" to "${nextStatus}".`
    );
  }
}

export function isIngestionLeaseExpired(
  job: Pick<IngestionJob, 'status' | 'leaseExpiresAt'>,
  nowMs: number
): boolean {
  if (job.status !== 'leased' && job.status !== 'processing') {
    return false;
  }
  if (!job.leaseExpiresAt) {
    return true;
  }
  const expiresMs = Date.parse(job.leaseExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    return true;
  }
  return nowMs >= expiresMs;
}

export function canAcquireIngestionLease(
  job: Pick<
    IngestionJob,
    | 'status'
    | 'attemptCount'
    | 'businessAttemptCount'
    | 'leaseRecoveryCount'
    | 'maxAttempts'
    | 'maxLeaseRecoveries'
    | 'nextAttemptAt'
    | 'leaseExpiresAt'
  >,
  nowMs: number
): { eligible: boolean; reason: string } {
  const businessAttempts = resolveBusinessAttemptCount(job);
  if (businessAttempts >= job.maxAttempts && job.status !== 'queued') {
    return { eligible: false, reason: 'Maximum retry attempts reached.' };
  }
  if (job.status === 'queued') {
    return { eligible: true, reason: 'Job is queued.' };
  }
  if (job.status === 'retry_wait') {
    if (!job.nextAttemptAt) {
      return { eligible: true, reason: 'Retry wait has no nextAttemptAt restriction.' };
    }
    const nextMs = Date.parse(job.nextAttemptAt);
    if (!Number.isFinite(nextMs) || nowMs >= nextMs) {
      return { eligible: true, reason: 'Retry wait window elapsed.' };
    }
    return { eligible: false, reason: `Retry scheduled for ${job.nextAttemptAt}.` };
  }
  if (isIngestionLeaseExpired(job, nowMs)) {
    const maxRecoveries = job.maxLeaseRecoveries ?? DEFAULT_MAX_LEASE_RECOVERIES;
    if (resolveLeaseRecoveryCount(job) >= maxRecoveries) {
      return { eligible: false, reason: 'Maximum lease recovery limit reached.' };
    }
    if (businessAttempts >= job.maxAttempts) {
      return { eligible: false, reason: 'Lease expired and maximum attempts reached.' };
    }
    return { eligible: true, reason: 'Previous worker lease expired; eligible for recovery.' };
  }
  return { eligible: false, reason: `Job status "${job.status}" is not eligible for lease.` };
}

function assertActorTenantMatch(
  actor: RetentionActorContext | null | undefined,
  resourceOrgId: string | null,
  resourceUserId: string
): void {
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new IngestionJobError('UNAUTHORIZED', 'Authenticated actor is required.');
  }
  if (isPlatformAdminActor(actor)) {
    return;
  }
  const actorOrgId = resolveActorOrgId(actor);
  if (resourceOrgId) {
    if (actorOrgId !== resourceOrgId) {
      throw new IngestionJobError(
        'TENANT_MISMATCH',
        `Actor organization "${actorOrgId ?? 'none'}" does not match job organization "${resourceOrgId}".`
      );
    }
    return;
  }
  if (actorOrgId || actor.uid !== resourceUserId) {
    throw new IngestionJobError(
      'TENANT_MISMATCH',
      'Cross-user or cross-tenant access to personal ingestion job is forbidden.'
    );
  }
}

export async function createOrEnqueueIngestionJob(params: {
  actor: RetentionActorContext | null | undefined;
  uploadSession: UploadSessionRecord;
  jobType?: IngestionJobType;
  maxAttempts?: number;
  persistence: IngestionJobPersistenceAdapter;
  queueAdapter: IngestionQueueAdapter;
  now?: Date | string | number;
}): Promise<{
  job: IngestionJob;
  created: boolean;
  idempotentReplay: boolean;
  taskName?: string;
  queueError?: string;
}> {
  const { actor, uploadSession, persistence, queueAdapter } = params;
  const jobType: IngestionJobType = params.jobType ?? 'audio_transcription';
  const maxAttempts = params.maxAttempts ?? DEFAULT_MAX_INGESTION_ATTEMPTS;

  assertActorTenantMatch(actor, uploadSession.organizationId, uploadSession.userId);

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new IngestionJobError('INVALID_JOB', 'maxAttempts must be a positive integer.');
  }

  if (uploadSession.state === 'duplicate_linked') {
    throw new IngestionJobError(
      'DUPLICATE_LINKED_EXCLUDED',
      'Duplicate-linked uploads must not trigger a second transcription job.'
    );
  }

  if (
    uploadSession.state !== 'verified' &&
    uploadSession.state !== 'queued' &&
    uploadSession.state !== 'completed'
  ) {
    throw new IngestionJobError(
      'UPLOAD_NOT_VERIFIED',
      `Upload session "${uploadSession.sessionId}" is in state "${uploadSession.state}" and is not verified for ingestion.`
    );
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new IngestionJobError('INVALID_JOB', 'Invalid creation timestamp.');
  }
  const nowIso = new Date(nowMs).toISOString();

  const jobId = buildIngestionJobId({
    organizationId: uploadSession.organizationId,
    userId: uploadSession.userId,
    recordingId: uploadSession.recordingId,
    jobType,
  });

  const { job, created } = await persistence.runTransaction(async (tx) => {
    const [existing, recording, guard] = await Promise.all([
      tx.getJob(jobId),
      tx.getRecording ? tx.getRecording(uploadSession.recordingId) : Promise.resolve(null),
      tx.getPurgeGuard ? tx.getPurgeGuard(uploadSession.recordingId) : Promise.resolve(null),
    ]);

    assertPurgeGuardAllowsWrite(
      guard,
      uploadSession.recordingId,
      uploadSession.recordingLifecycleId ?? recording?.lifecycleId
    );
    if (recording && isRecordingPurgeFrozenState(recording.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot create/enqueue ingestion job: recording "${uploadSession.recordingId}" is frozen (purgeState="${recording.purgeState}").`
      );
    }
    if (
      recording?.lifecycleId &&
      uploadSession.recordingLifecycleId &&
      recording.lifecycleId !== uploadSession.recordingLifecycleId
    ) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Upload session lifecycle "${uploadSession.recordingLifecycleId}" does not match recording lifecycle "${recording.lifecycleId}".`
      );
    }

    const resolvedLifecycleId = recording?.lifecycleId ?? uploadSession.recordingLifecycleId;

    if (existing) {
      if (
        existing.recordingLifecycleId &&
        resolvedLifecycleId &&
        existing.recordingLifecycleId !== resolvedLifecycleId
      ) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Existing ingestion job "${jobId}" belongs to lifecycle "${existing.recordingLifecycleId}", not "${resolvedLifecycleId}".`
        );
      }
      return { job: existing, created: false };
    }

    const createdJob: IngestionJob = {
      jobId,
      schemaVersion: INGESTION_JOB_SCHEMA_VERSION,
      recordingId: uploadSession.recordingId,
      ...(resolvedLifecycleId ? { recordingLifecycleId: resolvedLifecycleId } : {}),
      uploadSessionId: uploadSession.sessionId,
      userId: uploadSession.userId,
      organizationId: uploadSession.organizationId,
      jobType,
      status: 'queued',
      dispatchStatus: 'pending',
      dispatchEpoch: 0,
      dispatchTaskId: buildQueueTaskId(jobId, 0),
      dispatchTaskName: null,
      dispatchAttempts: 0,
      dispatchedAt: null,
      lastDispatchError: null,
      idempotencyKey: `${jobId}:v1`,
      contentHash: uploadSession.verifiedSha256 ?? uploadSession.expectedSha256,
      attemptCount: 0,
      businessAttemptCount: 0,
      leaseRecoveryCount: 0,
      maxAttempts,
      maxLeaseRecoveries: DEFAULT_MAX_LEASE_RECOVERIES,
      nextAttemptAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      startedAt: null,
      completedAt: null,
      leaseOwner: null,
      leaseGeneration: 0,
      leaseExpiresAt: null,
      lastHeartbeatAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      cancellation: null,
      result: null,
    };

    await tx.saveJob(createdJob);
    return { job: createdJob, created: true };
  });

  // If existing job is already dispatched or no longer queued, do not re-enqueue unnecessarily.
  if (!created && (job.status !== 'queued' || job.dispatchStatus === 'dispatched')) {
    return {
      job,
      created: false,
      idempotentReplay: true,
      taskName: job.dispatchTaskName ?? undefined,
    };
  }

  const expectedEpoch = resolveDispatchEpoch(job);
  const expectedTaskId = job.dispatchTaskId ?? buildQueueTaskId(job.jobId, expectedEpoch);

  try {
    const enqueueRes = await queueAdapter.enqueueTask({
      jobId: job.jobId,
      taskId: expectedTaskId,
      recordingId: job.recordingId,
      organizationId: job.organizationId,
      userId: job.userId,
      jobType: job.jobType,
      dispatchEpoch: expectedEpoch,
      scheduleTimeIso: job.nextAttemptAt,
      idempotencyKey: job.idempotencyKey,
    });

    if (enqueueRes.alreadyExists && enqueueRes.verifiedLogicalTask !== true) {
      throw new Error(
        `Queue task "${expectedTaskId}" already exists but could not be verified as the same logical task.`
      );
    }

    const dispatchedJob = await persistence.runTransaction(async (tx) => {
      const latest = await tx.getJob(job.jobId);
      if (!latest) {
        throw new IngestionJobError(
          'JOB_NOT_FOUND',
          `Ingestion job "${job.jobId}" was deleted during initial dispatch.`
        );
      }
      if (
        resolveDispatchEpoch(latest) !== expectedEpoch ||
        (latest.dispatchTaskId && latest.dispatchTaskId !== expectedTaskId) ||
        TERMINAL_INGESTION_JOB_STATES.has(latest.status) ||
        latest.status === 'failed' ||
        latest.status === 'retry_wait' ||
        latest.dispatchStatus === 'dispatched'
      ) {
        return latest;
      }
      const next: IngestionJob = {
        ...latest,
        dispatchStatus: 'dispatched',
        dispatchTaskId: expectedTaskId,
        dispatchTaskName: enqueueRes.taskName,
        dispatchAttempts: (latest.dispatchAttempts ?? 0) + 1,
        dispatchedAt: nowIso,
        lastDispatchError: null,
        lastErrorCode: latest.lastErrorCode === 'QUEUE_ENQUEUE_FAILED' ? null : latest.lastErrorCode,
        lastErrorMessage:
          latest.lastErrorCode === 'QUEUE_ENQUEUE_FAILED' ? null : latest.lastErrorMessage,
        updatedAt: nowIso,
      };
      await tx.saveJob(next);
      return next;
    });

    return {
      job: dispatchedJob,
      created,
      idempotentReplay: !created,
      taskName: dispatchedJob.dispatchTaskName ?? enqueueRes.taskName,
    };
  } catch (err: any) {
    if (err instanceof IngestionJobError && err.code === 'JOB_NOT_FOUND') {
      throw err;
    }
    const errMsg = err?.message ? String(err.message) : 'Queue dispatch failed.';
    const updatedJob = await persistence.runTransaction(async (tx) => {
      const latest = await tx.getJob(job.jobId);
      if (!latest) {
        throw new IngestionJobError(
          'JOB_NOT_FOUND',
          `Ingestion job "${job.jobId}" was deleted during initial dispatch.`
        );
      }
      if (
        resolveDispatchEpoch(latest) !== expectedEpoch ||
        (latest.dispatchTaskId && latest.dispatchTaskId !== expectedTaskId) ||
        latest.status !== 'queued' ||
        latest.dispatchStatus === 'dispatched'
      ) {
        return latest;
      }
      const recorded: IngestionJob = {
        ...latest,
        dispatchStatus: 'failed',
        dispatchTaskId: expectedTaskId,
        dispatchAttempts: (latest.dispatchAttempts ?? 0) + 1,
        lastDispatchError: errMsg,
        lastErrorCode: 'QUEUE_ENQUEUE_FAILED',
        lastErrorMessage: errMsg,
        updatedAt: nowIso,
      };
      await tx.saveJob(recorded);
      return recorded;
    });
    return {
      job: updatedJob,
      created,
      idempotentReplay: !created,
      queueError: errMsg,
    };
  }
}

export async function acquireIngestionJobLease(params: {
  jobId: string;
  workerId: string;
  leaseDurationMs?: number;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const { jobId, workerId, persistence } = params;
  const leaseDurationMs = params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  if (!workerId || workerId.trim().length === 0) {
    throw new IngestionJobError('INVALID_JOB', 'workerId is required to acquire a lease.');
  }

  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  }
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + leaseDurationMs).toISOString();

  return persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(jobId);
    if (!job) {
      throw new IngestionJobError('JOB_NOT_FOUND', `Ingestion job "${jobId}" not found.`);
    }
    const [jobGuard, jobRec] = await Promise.all([
      tx.getPurgeGuard ? tx.getPurgeGuard(job.recordingId) : Promise.resolve(null),
      tx.getRecording ? tx.getRecording(job.recordingId) : Promise.resolve(null),
    ]);
    assertPurgeGuardAllowsWrite(jobGuard, job.recordingId, job.recordingLifecycleId);
    if (jobRec && isRecordingPurgeFrozenState(jobRec.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot acquire lease: recording "${job.recordingId}" is frozen.`
      );
    }
    if (job.recordingLifecycleId && jobRec?.lifecycleId && job.recordingLifecycleId !== jobRec.lifecycleId) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Job lifecycle "${job.recordingLifecycleId}" does not match recording lifecycle "${jobRec.lifecycleId}".`
      );
    }

    if (TERMINAL_INGESTION_JOB_STATES.has(job.status)) {
      throw new IngestionJobError(
        job.status === 'completed' ? 'COMPLETED_JOB_IMMUTABLE' : 'INVALID_STATE_TRANSITION',
        `Ingestion job "${jobId}" is in terminal state "${job.status}".`
      );
    }

    const eligibility = canAcquireIngestionLease(job, nowMs);
    if (!eligibility.eligible) {
      if (
        resolveBusinessAttemptCount(job) >= job.maxAttempts ||
        resolveLeaseRecoveryCount(job) >= (job.maxLeaseRecoveries ?? DEFAULT_MAX_LEASE_RECOVERIES)
      ) {
        throw new IngestionJobError('MAX_ATTEMPTS_EXCEEDED', eligibility.reason);
      }
      throw new IngestionJobError('LEASE_CONFLICT', eligibility.reason);
    }

    const isExpiredLeaseRecovery = job.status === 'leased' || job.status === 'processing';
    validateIngestionJobTransition(job.status, 'leased');

    const leased: IngestionJob = {
      ...job,
      status: 'leased',
      attemptCount: isExpiredLeaseRecovery ? job.attemptCount : job.attemptCount + 1,
      businessAttemptCount:
        typeof job.businessAttemptCount === 'number'
          ? job.businessAttemptCount
          : job.attemptCount,
      leaseRecoveryCount: isExpiredLeaseRecovery
        ? resolveLeaseRecoveryCount(job) + 1
        : resolveLeaseRecoveryCount(job),
      leaseOwner: workerId.trim(),
      leaseGeneration: job.leaseGeneration + 1,
      leaseExpiresAt: expiresIso,
      lastHeartbeatAt: nowIso,
      updatedAt: nowIso,
    };
    await tx.saveJob(leased);
    return leased;
  });
}

function assertValidActiveWorkerLease(
  job: IngestionJob,
  workerId: string,
  leaseGeneration: number,
  nowMs: number
): void {
  if (job.status === 'completed') {
    throw new IngestionJobError(
      'COMPLETED_JOB_IMMUTABLE',
      'Completed ingestion job is immutable.'
    );
  }
  if (job.status !== 'leased' && job.status !== 'processing') {
    throw new IngestionJobError(
      'STALE_WORKER_LEASE',
      `Job "${job.jobId}" is in state "${job.status}", not leased/processing.`
    );
  }
  if (job.leaseGeneration !== leaseGeneration || job.leaseOwner !== workerId) {
    throw new IngestionJobError(
      'STALE_WORKER_LEASE',
      `Worker "${workerId}" with leaseGeneration ${leaseGeneration} is fenced out (current owner="${job.leaseOwner}", generation=${job.leaseGeneration}).`
    );
  }
  if (isIngestionLeaseExpired(job, nowMs)) {
    throw new IngestionJobError(
      'LEASE_EXPIRED',
      `Worker "${workerId}" lease expired at ${job.leaseExpiresAt}.`
    );
  }
}

export async function markIngestionJobProcessing(params: {
  jobId: string;
  workerId: string;
  leaseGeneration: number;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    const [guard, rec] = await Promise.all([
      tx.getPurgeGuard ? tx.getPurgeGuard(job.recordingId) : Promise.resolve(null),
      tx.getRecording ? tx.getRecording(job.recordingId) : Promise.resolve(null),
    ]);
    assertPurgeGuardAllowsWrite(guard, job.recordingId, job.recordingLifecycleId);
    if (rec && isRecordingPurgeFrozenState(rec.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot mark job processing: recording "${job.recordingId}" is frozen.`
      );
    }
    assertValidActiveWorkerLease(job, params.workerId, params.leaseGeneration, nowMs);
    validateIngestionJobTransition(job.status, 'processing');

    const updated: IngestionJob = {
      ...job,
      status: 'processing',
      startedAt: job.startedAt ?? nowIso,
      lastHeartbeatAt: nowIso,
      updatedAt: nowIso,
    };
    await tx.saveJob(updated);
    return updated;
  });
}

export async function renewIngestionJobLease(params: {
  jobId: string;
  workerId: string;
  leaseGeneration: number;
  leaseDurationMs?: number;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const leaseDurationMs = params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();
  const nextExpiresIso = new Date(nowMs + leaseDurationMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    const [guard, rec] = await Promise.all([
      tx.getPurgeGuard ? tx.getPurgeGuard(job.recordingId) : Promise.resolve(null),
      tx.getRecording ? tx.getRecording(job.recordingId) : Promise.resolve(null),
    ]);
    assertPurgeGuardAllowsWrite(guard, job.recordingId, job.recordingLifecycleId);
    if (rec && isRecordingPurgeFrozenState(rec.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot renew lease: recording "${job.recordingId}" is frozen.`
      );
    }
    assertValidActiveWorkerLease(job, params.workerId, params.leaseGeneration, nowMs);

    const renewed: IngestionJob = {
      ...job,
      leaseExpiresAt: nextExpiresIso,
      lastHeartbeatAt: nowIso,
      updatedAt: nowIso,
    };
    await tx.saveJob(renewed);
    return renewed;
  });
}

export interface IngestionProvenanceExpectations {
  recordingId?: string;
  transcriptVersion?: number;
  transcriptionAttemptId?: string;
  leaseGeneration?: number;
  contentHash?: string;
  targetLanguageStrategy?: string;
  requireProvenance?: boolean;
}

export interface CompleteIngestionJobParams {
  jobId: string;
  workerId: string;
  leaseGeneration: number;
  result: IngestionJobResultMetadata;
  persistence: IngestionJobPersistenceAdapter;
  monitoredDiscoveryPersistence?: MonitoredDiscoveryCompletionPersistence;
  now?: Date | string | number;
  expectedProvenance?: IngestionProvenanceExpectations;
}

export async function completeIngestionJob(
  params: CompleteIngestionJobParams
): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  const completedJob: IngestionJob = await params.persistence.runTransaction(async (tx) => {
    // ============================================================================
    // 1. ALL TRANSACTION READS FIRST (FIRESTORE TRANSACTION RULE)
    // ============================================================================
    const job = await tx.getJob(params.jobId);
    if (!job) {
      throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    }

    const recordingId =
      params.expectedProvenance?.recordingId ??
      params.result?.recordingId ??
      job.recordingId;

    const targetVersion =
      params.expectedProvenance?.transcriptVersion ??
      params.result?.transcriptVersion;

    let recording: AudioToTextRecord | null = null;
    let purgeGuard: RecordingPurgeGuardRecord | null = null;
    let versionMeta: TranscriptVersionMetadata | null = null;
    let stagingAttempt: StagingAttemptRecord | null = null;

    if (recordingId) {
      [recording, purgeGuard] = await Promise.all([
        tx.getRecording ? tx.getRecording(recordingId) : Promise.resolve(null),
        tx.getPurgeGuard ? tx.getPurgeGuard(recordingId) : Promise.resolve(null),
      ]);
    }

    assertPurgeGuardAllowsWrite(
      purgeGuard,
      recordingId,
      job.recordingLifecycleId ?? recording?.lifecycleId
    );
    if (recording && isRecordingPurgeFrozenState(recording.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot complete ingestion job "${job.jobId}": recording "${recordingId}" is frozen (purgeState="${recording.purgeState}").`
      );
    }
    if (tx.getPurgeGuard || isValidLifecycleId(recording?.lifecycleId)) {
      if (!isValidLifecycleId(job.recordingLifecycleId)) {
        throw new RecordingLifecycleError(
          'MISSING_LIFECYCLE_ID',
          `Cannot complete ingestion job "${job.jobId}": job is missing authoritative recordingLifecycleId.`
        );
      }
      if (tx.getRecording && !recording) {
        throw new RecordingLifecycleError(
          'RECORDING_NOT_FOUND',
          `Cannot complete ingestion job "${job.jobId}": recording "${recordingId}" not found.`
        );
      }
      if (recording && recording.lifecycleId !== job.recordingLifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Cannot complete ingestion job "${job.jobId}": job lifecycle "${job.recordingLifecycleId}" does not match recording lifecycle "${recording.lifecycleId}".`
        );
      }
    }

    const versionToRead = targetVersion ?? recording?.activeTranscriptVersion;
    if (tx.getTranscriptVersionMetadata && recordingId && versionToRead && versionToRead > 0) {
      versionMeta = await tx.getTranscriptVersionMetadata(recordingId, versionToRead);
    }

    const hasStagedAttemptKey =
      typeof versionMeta?.stagedAttemptKey === 'string' &&
      versionMeta.stagedAttemptKey.trim().length > 0;
    if (
      tx.getStagingAttempt &&
      recordingId &&
      hasStagedAttemptKey &&
      (versionMeta?.chunkSource === 'staged_attempt' || hasStagedAttemptKey)
    ) {
      stagingAttempt = await tx.getStagingAttempt(recordingId, versionMeta!.stagedAttemptKey!);
    }

    // ============================================================================
    // 2. IDEMPOTENCY HANDLING FOR ALREADY-COMPLETED JOBS
    // ============================================================================
    if (job.status === 'completed') {
      // Lease generation check: must match completing generation
      if (job.leaseGeneration !== params.leaseGeneration) {
        throw new IngestionJobError(
          'COMPLETED_JOB_IMMUTABLE',
          `Completed ingestion job has leaseGeneration ${job.leaseGeneration}, worker passed ${params.leaseGeneration}.`
        );
      }

      // Result and provenance matching check:
      const existingResult = job.result;
      if (!existingResult) {
        throw new IngestionJobError(
          'COMPLETED_JOB_IMMUTABLE',
          'Completed ingestion job missing stored result.'
        );
      }

      if (
        params.result.recordingId &&
        existingResult.recordingId &&
        existingResult.recordingId !== params.result.recordingId
      ) {
        throw new IngestionJobError(
          'COMPLETED_JOB_IMMUTABLE',
          `Conflicting recordingId for completed job: "${existingResult.recordingId}" vs "${params.result.recordingId}".`
        );
      }

      if (
        params.result.transcriptVersion !== undefined &&
        existingResult.transcriptVersion !== undefined &&
        existingResult.transcriptVersion !== params.result.transcriptVersion
      ) {
        throw new IngestionJobError(
          'COMPLETED_JOB_IMMUTABLE',
          `Conflicting transcriptVersion for completed job: ${existingResult.transcriptVersion} vs ${params.result.transcriptVersion}.`
        );
      }

      if (
        params.result.transcriptionAttemptId &&
        existingResult.transcriptionAttemptId &&
        existingResult.transcriptionAttemptId !== params.result.transcriptionAttemptId
      ) {
        throw new IngestionJobError(
          'COMPLETED_JOB_IMMUTABLE',
          `Conflicting transcriptionAttemptId for completed job: "${existingResult.transcriptionAttemptId}" vs "${params.result.transcriptionAttemptId}".`
        );
      }

      if (params.expectedProvenance) {
        if (
          params.expectedProvenance.recordingId &&
          existingResult.recordingId &&
          existingResult.recordingId !== params.expectedProvenance.recordingId
        ) {
          throw new IngestionJobError(
            'COMPLETED_JOB_IMMUTABLE',
            'Conflicting recordingId against expected provenance.'
          );
        }
        if (
          params.expectedProvenance.transcriptVersion !== undefined &&
          existingResult.transcriptVersion !== undefined &&
          existingResult.transcriptVersion !== params.expectedProvenance.transcriptVersion
        ) {
          throw new IngestionJobError(
            'COMPLETED_JOB_IMMUTABLE',
            'Conflicting transcriptVersion against expected provenance.'
          );
        }
        if (
          params.expectedProvenance.transcriptionAttemptId &&
          existingResult.transcriptionAttemptId &&
          existingResult.transcriptionAttemptId !== params.expectedProvenance.transcriptionAttemptId
        ) {
          throw new IngestionJobError(
            'COMPLETED_JOB_IMMUTABLE',
            'Conflicting transcriptionAttemptId against expected provenance.'
          );
        }
        if (
          params.expectedProvenance.contentHash &&
          job.contentHash &&
          job.contentHash !== params.expectedProvenance.contentHash
        ) {
          throw new IngestionJobError(
            'COMPLETED_JOB_IMMUTABLE',
            'Conflicting contentHash against expected provenance.'
          );
        }
      }

      // If recording lookup is available, verify recording existence on replay.
      // Missing, unpublished, malformed, or mismatched transcript-version or staging-attempt
      // metadata is handled below by clearing stale keyword intelligence rather than aborting
      // the cleanup transaction.
      if (tx.getRecording && tx.getTranscriptVersionMetadata) {
        if (!recording) {
          throw new IngestionJobError(
            'RECORDING_NOT_FOUND',
            `Referenced recording "${job.recordingId}" not found.`
          );
        }
      }

      // Exact matching idempotent replay
      if (tx.saveRecording && recording) {
        const jobKwStatus = job.keywordAnalysisStatus ?? job.result?.keywordAnalysis?.status;
        const isVersionedRecording =
          typeof recording.activeTranscriptVersion === 'number' &&
          Number.isInteger(recording.activeTranscriptVersion) &&
          recording.activeTranscriptVersion >= 1;

        let jobKwMatches = false;
        let recKwMatches = false;

        if (isVersionedRecording) {
          // Strict positive provenance for versioned recordings:
          // Authoritative published transcript-version metadata is REQUIRED.
          // Never fall back to expectedProvenance, result, job, or recording hashes.
          const hasAuthoritativeVersionMeta =
            Boolean(versionMeta) &&
            versionMeta!.published === true &&
            versionMeta!.recordingId === recording.id &&
            versionMeta!.version === recording.activeTranscriptVersion &&
            isValidSha256Hex(versionMeta!.contentHash);

          const isStagedPublication =
            Boolean(versionMeta) &&
            (versionMeta!.chunkSource === 'staged_attempt' ||
              (typeof versionMeta!.stagedAttemptKey === 'string' &&
                versionMeta!.stagedAttemptKey.trim().length > 0));

          let hasAuthoritativeStagedProvenance = true;
          if (isStagedPublication) {
            const stagedKey = versionMeta!.stagedAttemptKey;
            const hasValidKey = typeof stagedKey === 'string' && stagedKey.trim().length > 0;

            const metaJobId =
              typeof versionMeta!.jobId === 'string' && versionMeta!.jobId.trim().length > 0
                ? versionMeta!.jobId.trim()
                : versionMeta!.jobId !== undefined
                  ? ''
                  : undefined;
            const jobIdConsistent =
              metaJobId === undefined || (metaJobId.length > 0 && metaJobId === job.jobId);

            const metaLeaseGen =
              typeof versionMeta!.leaseGeneration === 'number' &&
              Number.isInteger(versionMeta!.leaseGeneration) &&
              versionMeta!.leaseGeneration >= 1
                ? versionMeta!.leaseGeneration
                : versionMeta!.leaseGeneration !== undefined
                  ? -1
                  : undefined;
            const jobLeaseGen =
              typeof job.leaseGeneration === 'number' &&
              Number.isInteger(job.leaseGeneration) &&
              job.leaseGeneration >= 1
                ? job.leaseGeneration
                : (job.leaseGeneration as unknown) !== undefined
                  ? -1
                  : undefined;
            const leaseGenConsistent =
              metaLeaseGen !== -1 &&
              jobLeaseGen !== -1 &&
              (metaLeaseGen === undefined ||
                jobLeaseGen === undefined ||
                metaLeaseGen === jobLeaseGen);
            const authoritativeLeaseGen = metaLeaseGen ?? jobLeaseGen;

            const metaAttemptId =
              typeof versionMeta!.transcriptionAttemptId === 'string' &&
              versionMeta!.transcriptionAttemptId.trim().length > 0
                ? versionMeta!.transcriptionAttemptId.trim()
                : versionMeta!.transcriptionAttemptId !== undefined
                  ? ''
                  : undefined;
            const jobResultAttemptId =
              typeof job.result?.transcriptionAttemptId === 'string' &&
              job.result.transcriptionAttemptId.trim().length > 0
                ? job.result.transcriptionAttemptId.trim()
                : job.result?.transcriptionAttemptId !== undefined
                  ? ''
                  : undefined;
            const attemptIdConsistent =
              metaAttemptId !== '' &&
              jobResultAttemptId !== '' &&
              (metaAttemptId === undefined ||
                jobResultAttemptId === undefined ||
                metaAttemptId === jobResultAttemptId);
            const authoritativeAttemptId = metaAttemptId ?? jobResultAttemptId;

            hasAuthoritativeStagedProvenance =
              hasValidKey &&
              jobIdConsistent &&
              leaseGenConsistent &&
              typeof authoritativeLeaseGen === 'number' &&
              authoritativeLeaseGen >= 1 &&
              attemptIdConsistent &&
              typeof authoritativeAttemptId === 'string' &&
              authoritativeAttemptId.length > 0 &&
              Boolean(stagingAttempt) &&
              stagingAttempt!.status === 'published' &&
              Boolean(stagingAttempt!.identity) &&
              typeof stagingAttempt!.identity === 'object' &&
              stagingAttempt!.identity.recordingId === recording.id &&
              stagingAttempt!.identity.jobId === job.jobId &&
              stagingAttempt!.identity.transcriptVersion === versionMeta!.version &&
              typeof stagingAttempt!.identity.leaseGeneration === 'number' &&
              Number.isInteger(stagingAttempt!.identity.leaseGeneration) &&
              stagingAttempt!.identity.leaseGeneration === authoritativeLeaseGen &&
              typeof stagingAttempt!.identity.transcriptionAttemptId === 'string' &&
              stagingAttempt!.identity.transcriptionAttemptId === authoritativeAttemptId;
          }

          if (hasAuthoritativeVersionMeta && hasAuthoritativeStagedProvenance) {
            const authoritativeVersion = versionMeta!.version;
            const authoritativeHash = versionMeta!.contentHash!;
            jobKwMatches = doesKeywordIntelligenceMatchVersionAndHash(
              job.result?.keywordIntelligence,
              authoritativeVersion,
              authoritativeHash
            );
            recKwMatches =
              recording.keywordAnalysisStatus === 'completed' &&
              doesKeywordIntelligenceMatchVersionAndHash(
                recording.keywordIntelligence,
                authoritativeVersion,
                authoritativeHash
              );
          } else {
            jobKwMatches = false;
            recKwMatches = false;
          }
        } else {
          // Legacy compatibility branch: recordings without a valid activeTranscriptVersion
          // rely on status + presence without version/hash fields.
          jobKwMatches = Boolean(job.result?.keywordIntelligence);
          recKwMatches =
            recording.keywordAnalysisStatus === 'completed' &&
            Boolean(recording.keywordIntelligence);
        }

        const needsKwHeal = jobKwStatus === 'completed' && !recKwMatches && jobKwMatches;
        const needsStaleKwClear =
          (Boolean(recording.keywordIntelligence) || recording.keywordAnalysisStatus === 'completed') &&
          !recKwMatches &&
          !needsKwHeal;
        const needsStatusHeal = recording.status !== 'completed';
        if (needsKwHeal || needsStaleKwClear || needsStatusHeal) {
          const healedRecording: AudioToTextRecord = {
            ...recording,
            status: 'completed',
            ...(needsKwHeal
              ? {
                  keywordAnalysisStatus: 'completed',
                  keywordIntelligence: job.result!.keywordIntelligence,
                  ...(job.result!.keywordAnalysis ? { keywordAnalysis: job.result!.keywordAnalysis } : {}),
                }
              : needsStaleKwClear
                ? {
                    keywordAnalysisStatus: jobKwStatus === 'failed' ? 'failed' : 'pending',
                    ...(jobKwStatus === 'failed' && job.result?.keywordAnalysis
                      ? { keywordAnalysis: job.result.keywordAnalysis }
                      : {}),
                  }
                : {}),
          };
          if (needsStaleKwClear) {
            delete (healedRecording as any).keywordIntelligence;
            if (jobKwStatus !== 'failed') {
              delete (healedRecording as any).keywordAnalysis;
            }
          }
          (healedRecording as any).updatedAt = nowIso;
          await tx.saveRecording(healedRecording);
        }
      }
      return job;
    }

    // ============================================================================
    // 3. WORKER LEASE VALIDATION
    // ============================================================================
    assertValidActiveWorkerLease(job, params.workerId, params.leaseGeneration, nowMs);
    validateIngestionJobTransition(job.status, 'completed');

    // ============================================================================
    // 4. AUTHORITATIVE PROVENANCE VALIDATION (WHEN PROVENANCE OR ATTEMPT IS PRESENT)
    // ============================================================================
    const requireProvenance = params.expectedProvenance?.requireProvenance === true;
    const shouldVerifyProvenance =
      requireProvenance ||
      Boolean(params.expectedProvenance) ||
      Boolean(params.result?.transcriptionAttemptId);

    if (shouldVerifyProvenance) {
      if (!tx.getRecording || !tx.getTranscriptVersionMetadata) {
        throw new IngestionJobError(
          'INVALID_JOB',
          'Persistence adapter does not provide required recording/transcript version lookups.'
        );
      }

      // 4.0 Mandatory completion provenance fields check
      const expectedAttemptId =
        params.expectedProvenance?.transcriptionAttemptId ??
        params.result?.transcriptionAttemptId;

      if (
        !expectedAttemptId ||
        typeof expectedAttemptId !== 'string' ||
        expectedAttemptId.trim().length === 0
      ) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          'transcriptionAttemptId is required for transcription job completion.'
        );
      }

      const effectiveRecordingId =
        params.expectedProvenance?.recordingId ??
        params.result?.recordingId ??
        job.recordingId;

      if (
        !effectiveRecordingId ||
        typeof effectiveRecordingId !== 'string' ||
        effectiveRecordingId.trim().length === 0
      ) {
        throw new IngestionJobError(
          'RECORDING_MISMATCH',
          'recordingId is required for transcription job completion.'
        );
      }

      // 4.1 Canonical Recording existence
      if (!recording) {
        throw new IngestionJobError(
          'RECORDING_NOT_FOUND',
          `Referenced recording "${job.recordingId}" not found.`
        );
      }

      // 4.2 Tenant & User scope alignment
      if (job.organizationId !== (recording.organizationId ?? null)) {
        throw new IngestionJobError(
          'TENANT_MISMATCH',
          `Job tenant "${job.organizationId}" does not match recording tenant "${recording.organizationId ?? null}".`
        );
      }

      if (job.userId !== recording.userId) {
        throw new IngestionJobError(
          'USER_MISMATCH',
          `Job userId "${job.userId}" does not match recording userId "${recording.userId}".`
        );
      }

      if (job.recordingId !== recording.id) {
        throw new IngestionJobError(
          'RECORDING_MISMATCH',
          `Job recordingId "${job.recordingId}" does not match recording id "${recording.id}".`
        );
      }

      if (
        params.expectedProvenance?.recordingId &&
        params.expectedProvenance.recordingId !== recording.id
      ) {
        throw new IngestionJobError(
          'RECORDING_MISMATCH',
          `Expected recordingId "${params.expectedProvenance.recordingId}" does not match recording id "${recording.id}".`
        );
      }

      if (params.result?.recordingId && params.result.recordingId !== recording.id) {
        throw new IngestionJobError(
          'RECORDING_MISMATCH',
          `Result recordingId "${params.result.recordingId}" does not match recording id "${recording.id}".`
        );
      }

      // 4.3 Active Published Transcript Version existence
      const effectiveVersion =
        params.expectedProvenance?.transcriptVersion ??
        params.result?.transcriptVersion ??
        recording.activeTranscriptVersion;

      if (
        !effectiveVersion ||
        typeof effectiveVersion !== 'number' ||
        effectiveVersion <= 0 ||
        recording.activeTranscriptVersion !== effectiveVersion
      ) {
        throw new IngestionJobError(
          'TRANSCRIPT_VERSION_NOT_FOUND',
          `No active transcript version found for recording "${recording.id}".`
        );
      }

      if (!versionMeta) {
        throw new IngestionJobError(
          'TRANSCRIPT_VERSION_NOT_FOUND',
          `Published transcript version ${effectiveVersion} not found for recording "${recording.id}".`
        );
      }

      // 4.4 Explicitly marked published
      if (versionMeta.published !== true) {
        throw new IngestionJobError(
          'TRANSCRIPT_NOT_PUBLISHED',
          `Transcript version ${effectiveVersion} is not marked published.`
        );
      }

      // 4.5 Provenance metadata alignment
      // Job ID match
      if (versionMeta.jobId !== job.jobId) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Transcript version jobId "${versionMeta.jobId}" does not match job "${job.jobId}".`
        );
      }

      // Recording ID match
      if (versionMeta.recordingId !== recording.id) {
        throw new IngestionJobError(
          'RECORDING_MISMATCH',
          `Transcript version recordingId "${versionMeta.recordingId}" does not match recording "${recording.id}".`
        );
      }

      // Content Hash match
      const expectedHash =
        params.expectedProvenance?.contentHash ??
        params.result?.contentHash ??
        job.contentHash ??
        recording.contentHash;

      if (!expectedHash || typeof expectedHash !== 'string' || expectedHash.trim().length === 0) {
        throw new IngestionJobError(
          'CONTENT_HASH_MISMATCH',
          'contentHash is required for transcription job completion.'
        );
      }

      if (!versionMeta.contentHash || versionMeta.contentHash !== expectedHash) {
        throw new IngestionJobError(
          'CONTENT_HASH_MISMATCH',
          `Transcript version contentHash "${versionMeta.contentHash}" does not match expected "${expectedHash}".`
        );
      }

      // Target Language Strategy match
      const expectedStrategy =
        params.expectedProvenance?.targetLanguageStrategy ??
        (job as any).targetLanguage ??
        (recording as any).targetLanguage ??
        'original';

      if (
        !expectedStrategy ||
        typeof expectedStrategy !== 'string' ||
        expectedStrategy.trim().length === 0
      ) {
        throw new IngestionJobError(
          'CONFIGURATION_MISMATCH',
          'targetLanguageStrategy is required for transcription job completion.'
        );
      }

      if (
        versionMeta.targetLanguageStrategy &&
        expectedStrategy &&
        versionMeta.targetLanguageStrategy !== expectedStrategy
      ) {
        throw new IngestionJobError(
          'CONFIGURATION_MISMATCH',
          `Transcript version strategy "${versionMeta.targetLanguageStrategy}" does not match expected "${expectedStrategy}".`
        );
      }

      // Transcription Attempt ID match
      if (versionMeta.transcriptionAttemptId !== expectedAttemptId) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Transcript version transcriptionAttemptId "${versionMeta.transcriptionAttemptId}" does not match expected "${expectedAttemptId}".`
        );
      }

      // Lease Generation match
      const isRecovery = params.result?.alreadyPublished === true;
      if (params.expectedProvenance?.leaseGeneration !== undefined) {
        if (versionMeta.leaseGeneration !== params.expectedProvenance.leaseGeneration) {
          throw new IngestionJobError(
            'PROVENANCE_MISMATCH',
            `Transcript version leaseGeneration ${versionMeta.leaseGeneration} does not match expected ${params.expectedProvenance.leaseGeneration}.`
          );
        }
      } else if (params.result?.leaseGeneration !== undefined) {
        if (versionMeta.leaseGeneration !== params.result.leaseGeneration) {
          throw new IngestionJobError(
            'PROVENANCE_MISMATCH',
            `Transcript version leaseGeneration ${versionMeta.leaseGeneration} does not match result ${params.result.leaseGeneration}.`
          );
        }
      } else if (!isRecovery) {
        if (versionMeta.leaseGeneration !== params.leaseGeneration) {
          throw new IngestionJobError(
            'PROVENANCE_MISMATCH',
            `Transcript version leaseGeneration ${versionMeta.leaseGeneration} does not match current lease generation ${params.leaseGeneration}.`
          );
        }
      } else {
        // Recovery: transcript was published in an earlier attempt/generation for this same job
        if (
          typeof versionMeta.leaseGeneration !== 'number' ||
          versionMeta.leaseGeneration <= 0 ||
          versionMeta.leaseGeneration > params.leaseGeneration
        ) {
          throw new IngestionJobError(
            'PROVENANCE_MISMATCH',
            `Recovered transcript version leaseGeneration ${versionMeta.leaseGeneration} is invalid for current generation ${params.leaseGeneration}.`
          );
        }
      }

      // 4.6 Published chunk-source pointer validation & Staging Attempt Verification
      if (versionMeta.chunkSource === 'direct_chunks') {
        throw new IngestionJobError(
          'INVALID_CHUNK_SOURCE',
          'direct_chunks is not a valid completion source for audio transcription ingestion.'
        );
      }

      if (versionMeta.chunkSource !== 'staged_attempt') {
        throw new IngestionJobError(
          'INVALID_CHUNK_SOURCE',
          `Transcript version chunkSource "${versionMeta.chunkSource}" is not valid.`
        );
      }

      if (
        !versionMeta.stagedAttemptKey ||
        typeof versionMeta.stagedAttemptKey !== 'string' ||
        versionMeta.stagedAttemptKey.trim().length === 0
      ) {
        throw new IngestionJobError(
          'INVALID_CHUNK_SOURCE',
          'Missing stagedAttemptKey for staged_attempt chunk source.'
        );
      }

      if (!tx.getStagingAttempt) {
        throw new IngestionJobError(
          'INVALID_JOB',
          'Persistence adapter does not provide required getStagingAttempt lookup.'
        );
      }

      if (!stagingAttempt) {
        throw new IngestionJobError(
          'STAGING_ATTEMPT_NOT_FOUND',
          `Staging attempt "${versionMeta.stagedAttemptKey}" not found for recording "${recording.id}".`
        );
      }

      if (stagingAttempt.status !== 'published') {
        throw new IngestionJobError(
          'STAGING_ATTEMPT_NOT_PUBLISHED',
          `Staging attempt "${versionMeta.stagedAttemptKey}" has status "${stagingAttempt.status}", expected "published".`
        );
      }

      if (stagingAttempt.identity.recordingId !== recording.id) {
        throw new IngestionJobError(
          'RECORDING_MISMATCH',
          `Staging attempt recordingId "${stagingAttempt.identity.recordingId}" does not match recording "${recording.id}".`
        );
      }

      if (stagingAttempt.identity.jobId !== job.jobId) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt jobId "${stagingAttempt.identity.jobId}" does not match job "${job.jobId}".`
        );
      }

      if (stagingAttempt.identity.transcriptionAttemptId !== versionMeta.transcriptionAttemptId) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt transcriptionAttemptId "${stagingAttempt.identity.transcriptionAttemptId}" does not match transcript version "${versionMeta.transcriptionAttemptId}".`
        );
      }

      if (stagingAttempt.identity.leaseGeneration !== versionMeta.leaseGeneration) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt leaseGeneration ${stagingAttempt.identity.leaseGeneration} does not match transcript version leaseGeneration ${versionMeta.leaseGeneration}.`
        );
      }

      if (stagingAttempt.identity.transcriptVersion !== versionMeta.version) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt transcriptVersion ${stagingAttempt.identity.transcriptVersion} does not match version metadata ${versionMeta.version}.`
        );
      }

      if (
        stagingAttempt.expectedChunkCount !== undefined &&
        stagingAttempt.expectedChunkCount !== versionMeta.chunkCount
      ) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt expectedChunkCount ${stagingAttempt.expectedChunkCount} does not match version chunkCount ${versionMeta.chunkCount}.`
        );
      }

      if (
        stagingAttempt.totalSegments !== undefined &&
        stagingAttempt.totalSegments !== versionMeta.segmentCount
      ) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt totalSegments ${stagingAttempt.totalSegments} does not match version segmentCount ${versionMeta.segmentCount}.`
        );
      }

      if (
        stagingAttempt.totalBytes !== undefined &&
        stagingAttempt.totalBytes !== versionMeta.totalBytes
      ) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Staging attempt totalBytes ${stagingAttempt.totalBytes} does not match version totalBytes ${versionMeta.totalBytes}.`
        );
      }

      if (stagingAttempt.manifest) {
        if (stagingAttempt.manifest.expectedChunkCount !== versionMeta.chunkCount) {
          throw new IngestionJobError(
            'PROVENANCE_MISMATCH',
            `Staging manifest expectedChunkCount ${stagingAttempt.manifest.expectedChunkCount} does not match version chunkCount ${versionMeta.chunkCount}.`
          );
        }
        if (stagingAttempt.manifest.totalSegments !== versionMeta.segmentCount) {
          throw new IngestionJobError(
            'PROVENANCE_MISMATCH',
            `Staging manifest totalSegments ${stagingAttempt.manifest.totalSegments} does not match version segmentCount ${versionMeta.segmentCount}.`
          );
        }
      }
    }

    // ============================================================================
    // 5. ATOMIC WRITE
    // ============================================================================
    const completedTranscriptVersion = versionMeta
      ? versionMeta.version
      : (params.result.transcriptVersion ?? 1);
    const completedContentHash =
      versionMeta?.contentHash ??
      params.expectedProvenance?.contentHash ??
      params.result?.contentHash ??
      job.contentHash ??
      recording?.contentHash;

    let persistedKeywordIntelligence: MeetingKeywordIntelligence | undefined =
      params.result.keywordIntelligence;
    if (persistedKeywordIntelligence) {
      if (
        persistedKeywordIntelligence.transcriptVersion !== undefined &&
        persistedKeywordIntelligence.transcriptVersion !== completedTranscriptVersion
      ) {
        throw new IngestionJobError(
          'PROVENANCE_MISMATCH',
          `Keyword intelligence transcriptVersion ${persistedKeywordIntelligence.transcriptVersion} does not match published transcript version ${completedTranscriptVersion}.`
        );
      }
      if (
        persistedKeywordIntelligence.contentHash !== undefined &&
        completedContentHash &&
        normalizeSha256(persistedKeywordIntelligence.contentHash) !== normalizeSha256(completedContentHash)
      ) {
        throw new IngestionJobError(
          'CONTENT_HASH_MISMATCH',
          `Keyword intelligence contentHash "${persistedKeywordIntelligence.contentHash}" does not match published contentHash "${completedContentHash}".`
        );
      }
      persistedKeywordIntelligence = {
        ...persistedKeywordIntelligence,
        transcriptVersion: completedTranscriptVersion,
        ...(completedContentHash ? { contentHash: completedContentHash } : {}),
      };
    }

    const completedAttemptId = versionMeta
      ? versionMeta.transcriptionAttemptId
      : params.result.transcriptionAttemptId;

    const completed: IngestionJob = {
      ...job,
      status: 'completed',
      completedAt: nowIso,
      updatedAt: nowIso,
      nextAttemptAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      ...(completedAttemptId
        ? {
            activeAttemptId: completedAttemptId,
            attempts: Array.isArray((job as any).attempts)
              ? ((job as any).attempts.includes(completedAttemptId)
                  ? (job as any).attempts
                  : [...(job as any).attempts, completedAttemptId])
              : [completedAttemptId],
          }
        : {}),
      keywordAnalysisStatus:
        params.result.keywordAnalysis?.status ??
        (persistedKeywordIntelligence ? 'completed' : 'pending'),
      result: {
        ...params.result,
        recordingId: recording ? recording.id : (params.result.recordingId ?? job.recordingId),
        transcriptVersion: completedTranscriptVersion,
        ...(completedContentHash ? { contentHash: completedContentHash } : {}),
        ...(persistedKeywordIntelligence ? { keywordIntelligence: persistedKeywordIntelligence } : {}),
        transcriptionAttemptId: completedAttemptId,
        leaseGeneration: versionMeta ? versionMeta.leaseGeneration : params.result.leaseGeneration,
        publishedAt: versionMeta?.createdAt ?? params.result.publishedAt ?? nowIso,
      },
    };
    await tx.saveJob(completed);

    if (tx.saveRecording && recording) {
      const kwStatus: KeywordAnalysisStatus =
        params.result.keywordAnalysis?.status ??
        (persistedKeywordIntelligence ? 'completed' : 'pending');

      // Concurrency guard: Do not overwrite an existing completed recording status for the SAME
      // published transcript version and contentHash with a stale failure.
      const isVersionedRecording =
        typeof recording.activeTranscriptVersion === 'number' &&
        Number.isInteger(recording.activeTranscriptVersion) &&
        recording.activeTranscriptVersion >= 1;

      const existingKwMatchesCurrent = isVersionedRecording
        ? // Strict positive provenance for versioned recordings:
          // Missing transcriptVersion or contentHash never protects against failure.
          recording.keywordAnalysisStatus === 'completed' &&
          doesKeywordIntelligenceMatchVersionAndHash(
            recording.keywordIntelligence,
            completedTranscriptVersion,
            completedContentHash
          )
        : // Legacy compatibility branch (recordings without activeTranscriptVersion >= 1)
          recording.keywordAnalysisStatus === 'completed' &&
          Boolean(recording.keywordIntelligence);

      const isStaleFailure = existingKwMatchesCurrent && kwStatus === 'failed';

      if (!isStaleFailure) {
        const updatedRecording: AudioToTextRecord = {
          ...recording,
          status: 'completed',
          keywordAnalysisStatus: kwStatus,
          ...(params.result.keywordAnalysis
            ? { keywordAnalysis: params.result.keywordAnalysis }
            : {}),
          ...(persistedKeywordIntelligence
            ? { keywordIntelligence: persistedKeywordIntelligence }
            : {}),
        };
        if (kwStatus !== 'completed' || !persistedKeywordIntelligence) {
          delete (updatedRecording as any).keywordIntelligence;
          if (kwStatus === 'pending') {
            delete (updatedRecording as any).keywordAnalysis;
          }
        }
        (updatedRecording as any).updatedAt = nowIso;
        await tx.saveRecording(updatedRecording);
      } else if (recording.status !== 'completed') {
        const updatedRecording: AudioToTextRecord = {
          ...recording,
          status: 'completed',
        };
        (updatedRecording as any).updatedAt = nowIso;
        await tx.saveRecording(updatedRecording);
      }
    }

    return completed;
  });

  // Attempt to transition any linked monitored source discoveries to 'completed'
  // using the authoritative published transcript gate and explicit monitored-source persistence contract.
  try {
    const effectiveRecordingId = completedJob.recordingId;
    const discoveryPersistence =
      params.monitoredDiscoveryPersistence ?? params.persistence.monitoredDiscoveryPersistence;

    if (effectiveRecordingId) {
      if (!discoveryPersistence) {
        console.warn(
          '[completeIngestionJob] Missing monitoredDiscoveryPersistence capability; skipping discovery completion for recording:',
          effectiveRecordingId
        );
      } else {
        const discResult = await completeMonitoredDiscoveriesForRecording({
          recordingId: effectiveRecordingId,
          expectedJobId: completedJob.jobId || params.jobId,
          expectedTranscriptionAttemptId:
            completedJob.result?.transcriptionAttemptId || params.result?.transcriptionAttemptId,
          expectedContentHash:
            completedJob.contentHash || params.expectedProvenance?.contentHash,
          expectedTenant: {
            organizationId: completedJob.organizationId,
            userId: completedJob.userId,
          },
          persistence: discoveryPersistence,
          nowIso,
        });
        if (discResult && !discResult.success && discResult.failedCount > 0) {
          console.warn(
            '[completeIngestionJob] Monitored discovery completion reported failures for recording:',
            effectiveRecordingId,
            discResult.errors
          );
        }
      }
    }
  } catch (discErr) {
    console.warn(
      '[completeIngestionJob] Error completing discoveries for recording:',
      completedJob.recordingId,
      discErr
    );
  }

  return completedJob;
}

export async function completeIngestionJobWithProvenance(
  params: CompleteIngestionJobParams
): Promise<IngestionJob> {
  return completeIngestionJob({
    ...params,
    expectedProvenance: {
      ...params.expectedProvenance,
      requireProvenance: true,
    },
  });
}

export async function failIngestionJobAttempt(params: {
  jobId: string;
  workerId: string;
  leaseGeneration: number;
  errorCode: string;
  errorMessage: string;
  backoffOptions?: BackoffOptions;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    assertValidActiveWorkerLease(job, params.workerId, params.leaseGeneration, nowMs);

    const nextBusinessAttempt = resolveBusinessAttemptCount(job) + 1;
    const canRetry = nextBusinessAttempt < job.maxAttempts;
    const nextStatus: IngestionJobStatus = canRetry ? 'retry_wait' : 'failed';
    validateIngestionJobTransition(job.status, nextStatus);

    const nextAttemptAt = canRetry
      ? new Date(
          nowMs + computeRetryBackoffMs(Math.max(1, nextBusinessAttempt), params.backoffOptions)
        ).toISOString()
      : null;

    const nextDispatchEpoch = canRetry ? resolveDispatchEpoch(job) + 1 : resolveDispatchEpoch(job);
    const nextDispatchTaskId = canRetry
      ? buildQueueTaskId(job.jobId, nextDispatchEpoch)
      : job.dispatchTaskId;

    const updated: IngestionJob = {
      ...job,
      status: nextStatus,
      businessAttemptCount: nextBusinessAttempt,
      nextAttemptAt,
      updatedAt: nowIso,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: params.errorCode,
      lastErrorMessage: params.errorMessage,
      ...(canRetry
        ? {
            dispatchEpoch: nextDispatchEpoch,
            dispatchStatus: 'pending' as const,
            dispatchTaskId: nextDispatchTaskId,
            dispatchTaskName: null,
            lastDispatchError: null,
          }
        : {}),
    };
    await tx.saveJob(updated);
    return updated;
  });
}

export async function recordIngestionDispatchOutcome(params: {
  jobId: string;
  expectedEpoch: number;
  outcome: 'dispatched' | 'failed';
  taskId: string;
  taskName?: string | null;
  errorMessage?: string | null;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob | null> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    const latest = await tx.getJob(params.jobId);
    if (!latest) return null;
    if (TERMINAL_INGESTION_JOB_STATES.has(latest.status) || latest.status === 'failed') {
      return latest;
    }
    // Guard against obsolete epochs overwriting newer dispatch state
    if (resolveDispatchEpoch(latest) !== params.expectedEpoch) {
      return latest;
    }
    if (params.outcome === 'dispatched') {
      if (latest.dispatchStatus === 'dispatched' && latest.dispatchTaskName === (params.taskName ?? params.taskId)) {
        return latest;
      }
      const next: IngestionJob = {
        ...latest,
        dispatchStatus: 'dispatched',
        dispatchTaskId: params.taskId,
        dispatchTaskName: params.taskName ?? latest.dispatchTaskName ?? params.taskId,
        dispatchAttempts: (latest.dispatchAttempts ?? 0) + 1,
        dispatchedAt: nowIso,
        lastDispatchError: null,
        lastErrorCode: latest.lastErrorCode === 'QUEUE_ENQUEUE_FAILED' ? null : latest.lastErrorCode,
        lastErrorMessage:
          latest.lastErrorCode === 'QUEUE_ENQUEUE_FAILED' ? null : latest.lastErrorMessage,
        updatedAt: nowIso,
      };
      await tx.saveJob(next);
      return next;
    }

    const failed: IngestionJob = {
      ...latest,
      dispatchStatus: 'failed',
      dispatchTaskId: params.taskId,
      dispatchAttempts: (latest.dispatchAttempts ?? 0) + 1,
      lastDispatchError: params.errorMessage ?? 'Queue dispatch failed.',
      updatedAt: nowIso,
    };
    await tx.saveJob(failed);
    return failed;
  });
}

/**
 * Transitions an active leased/processing job directly to terminal 'failed'
 * status when a permanent, non-retryable processor failure occurs.
 * Enforces active lease ownership, generation, status, and non-expiry.
 */
export async function failIngestionJobPermanently(params: {
  jobId: string;
  workerId: string;
  leaseGeneration: number;
  errorCode: string;
  errorMessage: string;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    assertValidActiveWorkerLease(job, params.workerId, params.leaseGeneration, nowMs);
    validateIngestionJobTransition(job.status, 'failed');

    const updated: IngestionJob = {
      ...job,
      status: 'failed',
      nextAttemptAt: null,
      updatedAt: nowIso,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: params.errorCode,
      lastErrorMessage: params.errorMessage,
    };
    await tx.saveJob(updated);
    return updated;
  });
}

/**
 * Transactionally transitions an expired `leased` or `processing` job whose lease-recovery
 * limit is exhausted to `failed` (`MAX_LEASE_RECOVERIES_EXCEEDED`), fencing out old workers
 * without incrementing `businessAttemptCount`, and preserving manual replay via `retryFailedIngestionJob`.
 */
export async function exhaustIngestionJobLeaseRecovery(params: {
  jobId: string;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
  reason?: string;
}): Promise<{ job: IngestionJob | null; transitioned: boolean }> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) {
      return { job: null, transitioned: false };
    }
    if (TERMINAL_INGESTION_JOB_STATES.has(job.status) || job.status === 'failed') {
      return { job, transitioned: false };
    }
    if (job.status !== 'leased' && job.status !== 'processing') {
      return { job, transitioned: false };
    }
    if (!isIngestionLeaseExpired(job, nowMs)) {
      return { job, transitioned: false };
    }
    const maxRecoveries = job.maxLeaseRecoveries ?? DEFAULT_MAX_LEASE_RECOVERIES;
    const recoveryCount = resolveLeaseRecoveryCount(job);
    if (recoveryCount < maxRecoveries) {
      return { job, transitioned: false };
    }

    validateIngestionJobTransition(job.status, 'failed');
    const diagnostic =
      params.reason?.trim() ||
      `Lease recovery limit exhausted (${recoveryCount}/${maxRecoveries} recoveries) after lease expired at ${job.leaseExpiresAt ?? 'unknown'}.`;

    const exhausted: IngestionJob = {
      ...job,
      status: 'failed',
      nextAttemptAt: null,
      updatedAt: nowIso,
      leaseOwner: null,
      leaseExpiresAt: null,
      // Advance leaseGeneration so any stale worker holding the prior generation cannot regain authority
      leaseGeneration: job.leaseGeneration + 1,
      lastErrorCode: 'MAX_LEASE_RECOVERIES_EXCEEDED',
      lastErrorMessage: diagnostic,
    };
    await tx.saveJob(exhausted);
    return { job: exhausted, transitioned: true };
  });
}

function assertAuthorizedToManageJob(
  actor: RetentionActorContext | null | undefined,
  job: IngestionJob
): void {
  assertActorTenantMatch(actor, job.organizationId, job.userId);
  if (isPlatformAdminActor(actor)) {
    return;
  }
  if (job.organizationId) {
    const isAdmin = canAdministerRetentionOrLegalHold(actor, job.organizationId);
    const isJobOwner = actor?.uid === job.userId;
    if (!isAdmin && !isJobOwner) {
      throw new IngestionJobError(
        'UNAUTHORIZED',
        'Only the job owner, org owner/org_admin, or platform_admin may manage this ingestion job.'
      );
    }
  }
}

export async function retryFailedIngestionJob(params: {
  jobId: string;
  actor: RetentionActorContext | null | undefined;
  persistence: IngestionJobPersistenceAdapter;
  queueAdapter: IngestionQueueAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  const requeued = await params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    const [guard, rec] = await Promise.all([
      tx.getPurgeGuard ? tx.getPurgeGuard(job.recordingId) : Promise.resolve(null),
      tx.getRecording ? tx.getRecording(job.recordingId) : Promise.resolve(null),
    ]);
    assertPurgeGuardAllowsWrite(guard, job.recordingId, job.recordingLifecycleId);
    if (rec && isRecordingPurgeFrozenState(rec.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot retry ingestion job "${job.jobId}": recording "${job.recordingId}" is frozen.`
      );
    }
    if (tx.getPurgeGuard && tx.getRecording && !rec) {
      throw new RecordingLifecycleError(
        'RECORDING_NOT_FOUND',
        `Cannot retry ingestion job "${job.jobId}": recording "${job.recordingId}" not found.`
      );
    }
    if (job.recordingLifecycleId && rec?.lifecycleId && job.recordingLifecycleId !== rec.lifecycleId) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Cannot retry ingestion job "${job.jobId}": lifecycle mismatch.`
      );
    }
    assertAuthorizedToManageJob(params.actor, job);
    validateIngestionJobTransition(job.status, 'queued');

    const nextEpoch = resolveDispatchEpoch(job) + 1;
    const retryTaskId = buildQueueTaskId(job.jobId, nextEpoch);
    const next: IngestionJob = {
      ...job,
      status: 'queued',
      dispatchStatus: 'pending',
      dispatchEpoch: nextEpoch,
      dispatchTaskId: retryTaskId,
      dispatchTaskName: null,
      lastDispatchError: null,
      attemptCount: 0,
      businessAttemptCount: 0,
      leaseRecoveryCount: 0,
      nextAttemptAt: nowIso,
      updatedAt: nowIso,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    };
    await tx.saveJob(next);
    return next;
  });

  const expectedEpoch = resolveDispatchEpoch(requeued);
  const expectedTaskId = requeued.dispatchTaskId!;

  try {
    const enqueueRes = await params.queueAdapter.enqueueTask({
      jobId: requeued.jobId,
      taskId: expectedTaskId,
      recordingId: requeued.recordingId,
      organizationId: requeued.organizationId,
      userId: requeued.userId,
      jobType: requeued.jobType,
      dispatchEpoch: expectedEpoch,
      scheduleTimeIso: requeued.nextAttemptAt,
      idempotencyKey: `${requeued.idempotencyKey}:retry:${expectedEpoch}`,
    });

    if (enqueueRes.alreadyExists && enqueueRes.verifiedLogicalTask !== true) {
      throw new Error(
        `Retry queue task "${expectedTaskId}" already exists but could not be verified.`
      );
    }

    return params.persistence.runTransaction(async (tx) => {
      const latest = await tx.getJob(requeued.jobId);
      if (!latest) {
        throw new IngestionJobError(
          'JOB_NOT_FOUND',
          `Ingestion job "${requeued.jobId}" was deleted during manual retry dispatch.`
        );
      }
      if (
        resolveDispatchEpoch(latest) !== expectedEpoch ||
        (latest.dispatchTaskId && latest.dispatchTaskId !== expectedTaskId) ||
        TERMINAL_INGESTION_JOB_STATES.has(latest.status) ||
        latest.status === 'failed' ||
        latest.status === 'retry_wait' ||
        latest.dispatchStatus === 'dispatched'
      ) {
        return latest;
      }
      const dispatched: IngestionJob = {
        ...latest,
        dispatchStatus: 'dispatched',
        dispatchTaskId: expectedTaskId,
        dispatchTaskName: enqueueRes.taskName,
        dispatchAttempts: (latest.dispatchAttempts ?? 0) + 1,
        dispatchedAt: nowIso,
        lastDispatchError: null,
        updatedAt: nowIso,
      };
      await tx.saveJob(dispatched);
      return dispatched;
    });
  } catch (err: any) {
    if (err instanceof IngestionJobError && err.code === 'JOB_NOT_FOUND') {
      throw err;
    }
    const errMsg = err?.message ? String(err.message) : 'Retry queue dispatch failed.';
    return params.persistence.runTransaction(async (tx) => {
      const latest = await tx.getJob(requeued.jobId);
      if (!latest) {
        throw new IngestionJobError(
          'JOB_NOT_FOUND',
          `Ingestion job "${requeued.jobId}" was deleted during manual retry dispatch.`
        );
      }
      if (
        resolveDispatchEpoch(latest) !== expectedEpoch ||
        (latest.dispatchTaskId && latest.dispatchTaskId !== expectedTaskId) ||
        latest.status !== 'queued' ||
        latest.dispatchStatus === 'dispatched'
      ) {
        return latest;
      }
      const failedDispatch: IngestionJob = {
        ...latest,
        dispatchStatus: 'failed',
        dispatchTaskId: expectedTaskId,
        dispatchAttempts: (latest.dispatchAttempts ?? 0) + 1,
        lastDispatchError: errMsg,
        lastErrorCode: 'QUEUE_ENQUEUE_FAILED',
        lastErrorMessage: errMsg,
        updatedAt: nowIso,
      };
      await tx.saveJob(failedDispatch);
      return failedDispatch;
    });
  }
}

export async function cancelIngestionJob(params: {
  jobId: string;
  actor: RetentionActorContext | null | undefined;
  reason: string;
  persistence: IngestionJobPersistenceAdapter;
  now?: Date | string | number;
}): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  const nowIso = new Date(nowMs).toISOString();

  const trimmedReason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (!trimmedReason) {
    throw new IngestionJobError('INVALID_JOB', 'Cancellation reason is required.');
  }

  return params.persistence.runTransaction(async (tx) => {
    const job = await tx.getJob(params.jobId);
    if (!job) throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    assertAuthorizedToManageJob(params.actor, job);
    validateIngestionJobTransition(job.status, 'cancelled');

    const cancelled: IngestionJob = {
      ...job,
      status: 'cancelled',
      updatedAt: nowIso,
      nextAttemptAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      cancellation: {
        cancelledBy: params.actor!.uid,
        cancelledAt: nowIso,
        reason: trimmedReason,
      },
    };
    await tx.saveJob(cancelled);
    return cancelled;
  });
}

// ============================================================================
// Keyword Analysis Recovery & Repair
// ============================================================================

export interface RepairJobKeywordAnalysisParams {
  jobId: string;
  actor: RetentionActorContext | {
    uid: string;
    orgId?: string | null;
    orgRole?: string | null;
    isPlatformAdmin?: boolean;
  };
  persistence: IngestionJobPersistenceAdapter;
  chunkReader?: TranscriptChunkReader;
  transcriptSegments?: Array<TranscriptSegment>;
  candidates?: (string | SemanticKeywordCandidate)[];
  language?: string;
  now?: Date | string | number;
}

/**
 * Repairs keyword analysis for an already-completed transcription job:
 * 1. Strictly preserves completed-job immutability: transcription, versions, chunks,
 *    and audio records are never altered, retranscribed, or re-uploaded.
 * 2. Enforces tenant and user authorization boundary checks.
 * 3. Retrieves and validates canonical transcript segments without invoking external model calls:
 *    - For `chunked_v2` and `dual_v1_v2`, canonical published chunk hydration and validation
 *      via `hydratePublishedTranscriptChunks` is ALWAYS mandatory, even when `params.transcriptSegments`
 *      or `recording.transcript` is supplied. Explicit segments cannot bypass chunk integrity checks
 *      or substitute for missing/corrupt chunks or an unavailable chunk reader.
 *    - For `inline_v1`, `params.transcriptSegments` (if supplied) or `recording.transcript` is used,
 *      and must satisfy `versionMeta.segmentCount > 0` and segment count consistency.
 * 4. Executes deterministic keyword extraction.
 * 5. Updates ONLY keyword-analysis metadata and result fields atomically.
 * 6. Guarantees concurrency safety: stale failure attempts cannot overwrite newer completed states.
 */
export async function repairIngestionJobKeywordAnalysis(
  params: RepairJobKeywordAnalysisParams
): Promise<IngestionJob> {
  const nowMs = resolveNowMs(params.now);
  if (nowMs === null) {
    throw new IngestionJobError('INVALID_JOB', 'Invalid timestamp.');
  }
  const nowIso = new Date(nowMs).toISOString();

  return params.persistence.runTransaction(async (tx) => {
    // 1. Transaction Read: Get Job
    const job = await tx.getJob(params.jobId);
    if (!job) {
      throw new IngestionJobError('JOB_NOT_FOUND', `Job "${params.jobId}" not found.`);
    }

    // 2. Validate Job State
    // Keyword repair is strictly scoped to completed jobs
    if (job.status !== 'completed') {
      throw new IngestionJobError(
        'INVALID_STATE_TRANSITION',
        `Keyword repair is only supported for completed jobs. Current state is "${job.status}".`
      );
    }

    // 3. Tenant / User Authorization Guard
    assertAuthorizedToManageJob(params.actor as RetentionActorContext, job);

    // Read canonical recording and deletion guard if available and verify tenant / user / lifecycle alignment
    const [recording, purgeGuard] = await Promise.all([
      tx.getRecording && job.recordingId ? tx.getRecording(job.recordingId) : Promise.resolve(null),
      tx.getPurgeGuard && job.recordingId ? tx.getPurgeGuard(job.recordingId) : Promise.resolve(null),
    ]);
    if (job.recordingId) {
      assertPurgeGuardAllowsWrite(
        purgeGuard,
        job.recordingId,
        job.recordingLifecycleId ?? recording?.lifecycleId
      );
      if (recording && isRecordingPurgeFrozenState(recording.purgeState)) {
        throw new RecordingLifecycleError(
          'RECORDING_FROZEN',
          `Cannot repair keyword intelligence: recording "${job.recordingId}" is frozen (purgeState="${recording.purgeState}").`
        );
      }
      if (tx.getPurgeGuard || isValidLifecycleId(recording?.lifecycleId)) {
        if (!isValidLifecycleId(job.recordingLifecycleId)) {
          throw new RecordingLifecycleError(
            'MISSING_LIFECYCLE_ID',
            `Cannot repair keyword intelligence for job "${job.jobId}": job is missing authoritative recordingLifecycleId.`
          );
        }
        if (tx.getRecording && !recording) {
          throw new RecordingLifecycleError(
            'RECORDING_NOT_FOUND',
            `Cannot repair keyword intelligence: recording "${job.recordingId}" not found.`
          );
        }
        if (recording && recording.lifecycleId !== job.recordingLifecycleId) {
          throw new RecordingLifecycleError(
            'LIFECYCLE_MISMATCH',
            `Cannot repair keyword intelligence: job lifecycle "${job.recordingLifecycleId}" does not match recording lifecycle "${recording.lifecycleId}".`
          );
        }
      }
    }

    if (recording) {
      if (job.organizationId !== (recording.organizationId ?? null)) {
        throw new IngestionJobError(
          'TENANT_MISMATCH',
          `Job tenant "${job.organizationId}" does not match recording tenant "${recording.organizationId ?? null}".`
        );
      }
      if (job.userId !== recording.userId) {
        throw new IngestionJobError(
          'USER_MISMATCH',
          `Job user "${job.userId}" does not match recording user "${recording.userId}".`
        );
      }
    }

    // 3B. Published Transcript Version & Content-Hash Provenance Guard (Fail-Closed)
    const targetVersion = job.result?.transcriptVersion ?? 1;
    if (
      recording &&
      typeof recording.activeTranscriptVersion === 'number' &&
      recording.activeTranscriptVersion > 0 &&
      recording.activeTranscriptVersion !== targetVersion
    ) {
      throw new IngestionJobError(
        'PROVENANCE_MISMATCH',
        `Cannot repair keyword intelligence for transcript version ${targetVersion}: recording "${recording.id}" has activeTranscriptVersion ${recording.activeTranscriptVersion}.`
      );
    }

    let versionMeta: TranscriptVersionMetadata | null = null;
    if (job.recordingId) {
      if (tx.getTranscriptVersionMetadata) {
        versionMeta = await tx.getTranscriptVersionMetadata(job.recordingId, targetVersion);
      } else if (params.chunkReader) {
        versionMeta = await params.chunkReader.getVersionMetadata(job.recordingId, targetVersion);
      }
    }

    if (!versionMeta) {
      throw new IngestionJobError(
        'TRANSCRIPT_VERSION_NOT_FOUND',
        `Published transcript version ${targetVersion} metadata not found for recording "${job.recordingId}".`
      );
    }

    if (versionMeta.published !== true) {
      throw new IngestionJobError(
        'TRANSCRIPT_NOT_PUBLISHED',
        `Transcript version ${targetVersion} for recording "${job.recordingId}" is not published.`
      );
    }

    if (versionMeta.version !== targetVersion) {
      throw new IngestionJobError(
        'PROVENANCE_MISMATCH',
        `Transcript version metadata version ${versionMeta.version} does not match expected version ${targetVersion}.`
      );
    }

    if (versionMeta.recordingId !== job.recordingId) {
      throw new IngestionJobError(
        'RECORDING_MISMATCH',
        `Transcript version recordingId "${versionMeta.recordingId}" does not match job recordingId "${job.recordingId}".`
      );
    }

    if (versionMeta.jobId && versionMeta.jobId !== job.jobId) {
      throw new IngestionJobError(
        'PROVENANCE_MISMATCH',
        `Transcript version jobId "${versionMeta.jobId}" does not match job "${job.jobId}".`
      );
    }

    if (!isValidSha256(versionMeta.contentHash)) {
      throw new IngestionJobError(
        'CONTENT_HASH_MISMATCH',
        `Transcript version ${targetVersion} is missing a valid SHA-256 contentHash.`
      );
    }

    const authoritativeHash = versionMeta.contentHash!;
    const normalizedAuthoritativeHash = normalizeSha256(authoritativeHash);

    if (
      job.contentHash &&
      normalizeSha256(job.contentHash) !== normalizedAuthoritativeHash
    ) {
      throw new IngestionJobError(
        'CONTENT_HASH_MISMATCH',
        `Transcript version contentHash "${authoritativeHash}" does not match job contentHash "${job.contentHash}".`
      );
    }

    if (
      recording?.contentHash &&
      normalizeSha256(recording.contentHash) !== normalizedAuthoritativeHash
    ) {
      throw new IngestionJobError(
        'CONTENT_HASH_MISMATCH',
        `Transcript version contentHash "${authoritativeHash}" does not match recording contentHash "${recording.contentHash}".`
      );
    }

    if (
      job.result?.contentHash &&
      normalizeSha256(job.result.contentHash) !== normalizedAuthoritativeHash
    ) {
      throw new IngestionJobError(
        'CONTENT_HASH_MISMATCH',
        `Transcript version contentHash "${authoritativeHash}" does not match job result contentHash "${job.result.contentHash}".`
      );
    }

    const effectiveVersion = versionMeta.version;
    const effectiveContentHash = authoritativeHash;

    // 4. Retrieve & Validate Canonical Published Transcript BEFORE Idempotency Shortcut
    // (Idempotency must never conceal an incomplete, stale, or invalid transcript.)
    let segments: TranscriptSegment[] = [];
    let hydrationErrorCode: string | null = null;
    let hydrationErrorMessage: string | null = null;

    const canonicalStorageMode = versionMeta.storageMode ?? 'chunked_v2';
    const requiresChunkHydration = canonicalStorageMode !== 'inline_v1';

    const chunkFetcher = params.chunkReader
      ? (recId: string, ver: number, idx: number) => params.chunkReader!.getChunk(recId, ver, idx)
      : tx.getPublishedChunk
        ? (recId: string, ver: number, idx: number) => tx.getPublishedChunk!(recId, ver, idx)
        : null;

    if (requiresChunkHydration) {
      if (versionMeta.chunkCount === 0 && versionMeta.segmentCount === 0) {
        hydrationErrorCode = 'EMPTY_TRANSCRIPT';
        hydrationErrorMessage = `Published transcript version ${targetVersion} for recording "${job.recordingId}" is empty (0 chunks, 0 segments).`;
      } else if (!chunkFetcher) {
        hydrationErrorCode = 'CHUNK_READER_UNAVAILABLE';
        hydrationErrorMessage = `Cannot hydrate chunked transcript version ${targetVersion} for recording "${job.recordingId}": no chunk reader is available.`;
      } else {
        try {
          const hydrated = await hydratePublishedTranscriptChunks({
            recordingId: job.recordingId,
            versionMetadata: versionMeta,
            expectedVersion: targetVersion,
            allowEmpty: false,
            getChunk: chunkFetcher,
          });
          segments = hydrated.segments;
        } catch (err: unknown) {
          if (err instanceof TranscriptHydrationError) {
            hydrationErrorCode = err.code;
            hydrationErrorMessage = sanitizeDiagnosticMessage(err.message);
          } else {
            hydrationErrorCode = 'CHUNK_READ_FAILED';
            hydrationErrorMessage = sanitizeDiagnosticMessage(
              err instanceof Error ? err.message : 'Failed to hydrate published transcript chunks.'
            );
          }
        }
      }
    } else {
      // Legitimate inline_v1 storage mode
      if (versionMeta.segmentCount === 0) {
        hydrationErrorCode = 'EMPTY_TRANSCRIPT';
        hydrationErrorMessage = `Published inline transcript version ${targetVersion} for recording "${job.recordingId}" has 0 expected segments.`;
      } else {
        const inlineSource = Array.isArray(params.transcriptSegments)
          ? params.transcriptSegments
          : Array.isArray(recording?.transcript)
            ? recording.transcript
            : [];
        if (inlineSource.length === 0) {
          segments = [];
        } else if (
          typeof versionMeta.segmentCount === 'number' &&
          versionMeta.segmentCount > 0 &&
          inlineSource.length !== versionMeta.segmentCount
        ) {
          hydrationErrorCode = 'SEGMENT_COUNT_MISMATCH';
          hydrationErrorMessage = `Inline transcript segment count (${inlineSource.length}) does not match version metadata segmentCount (${versionMeta.segmentCount}).`;
        } else {
          segments = inlineSource;
        }
      }
    }

    const previousDiagnostic = job.result?.keywordAnalysis;
    const existingKw = job.result?.keywordIntelligence;

    // If chunk hydration failed on an already-completed job, fail closed explicitly so an
    // idempotency shortcut cannot conceal a missing, corrupt, or incomplete transcript.
    if (
      hydrationErrorCode !== null &&
      previousDiagnostic?.status === 'completed' &&
      existingKw
    ) {
      throw new IngestionJobError(
        'INVALID_CHUNK_SOURCE',
        hydrationErrorMessage || `Published transcript chunks failed integrity verification (${hydrationErrorCode}).`
      );
    }

    // 5. Idempotency Guard (only when transcript hydration succeeded or explicit non-empty segments matched,
    // and existing intelligence provenance matches the authoritative published version & contentHash)
    const hasMatchingProvenanceOnExistingKw =
      Boolean(existingKw) &&
      existingKw!.transcriptVersion === effectiveVersion &&
      typeof existingKw!.contentHash === 'string' &&
      normalizeSha256(existingKw!.contentHash) === normalizedAuthoritativeHash;

    if (
      hydrationErrorCode === null &&
      previousDiagnostic?.status === 'completed' &&
      job.keywordAnalysisStatus !== 'failed' &&
      hasMatchingProvenanceOnExistingKw &&
      !params.candidates
    ) {
      // If the recording was missing keyword intelligence or not marked completed, heal/sync it
      if (tx.saveRecording && recording && recording.keywordAnalysisStatus !== 'completed') {
        const syncedIntelligence: MeetingKeywordIntelligence = {
          ...existingKw!,
          transcriptVersion: effectiveVersion,
          contentHash: effectiveContentHash,
        };
        const syncedRecording: AudioToTextRecord = {
          ...recording,
          keywordIntelligence: syncedIntelligence,
          keywordAnalysis: previousDiagnostic,
          keywordAnalysisStatus: 'completed',
        };
        (syncedRecording as any).updatedAt = nowIso;
        await tx.saveRecording(syncedRecording);
      }
      return job;
    }

    const previousAttempts = previousDiagnostic?.attemptCount ?? 1;
    const newAttemptCount = previousAttempts + 1;

    // If segments cannot be retrieved or chunk hydration failed, record durable failure diagnostic
    if (hydrationErrorCode !== null || segments.length === 0) {
      // Concurrency check: Do not overwrite completed state for this exact version/hash with failure
      const isVersionedRecording =
        Boolean(recording) &&
        typeof recording!.activeTranscriptVersion === 'number' &&
        Number.isInteger(recording!.activeTranscriptVersion) &&
        recording!.activeTranscriptVersion >= 1;
      const jobCompletedForCurrent =
        job.result?.keywordAnalysis?.status === 'completed' &&
        doesKeywordIntelligenceMatchVersionAndHash(
          job.result?.keywordIntelligence,
          effectiveVersion,
          effectiveContentHash
        );
      const recCompletedForCurrent = isVersionedRecording
        ? recording!.keywordAnalysisStatus === 'completed' &&
          doesKeywordIntelligenceMatchVersionAndHash(
            recording!.keywordIntelligence,
            effectiveVersion,
            effectiveContentHash
          )
        : // Legacy compatibility branch (recordings without activeTranscriptVersion >= 1)
          recording?.keywordAnalysisStatus === 'completed' &&
          Boolean(recording?.keywordIntelligence);
      if (jobCompletedForCurrent || recCompletedForCurrent) {
        return job;
      }

      const failedDiagnostic: KeywordAnalysisDiagnostic = {
        status: 'failed',
        attemptedAt: previousDiagnostic?.attemptedAt ?? job.completedAt ?? nowIso,
        completedAt: null,
        errorCode: hydrationErrorCode ?? 'CANONICAL_TRANSCRIPT_NOT_FOUND',
        errorMessage:
          hydrationErrorMessage ??
          'Published canonical transcript segments could not be retrieved for repair.',
        attemptCount: newAttemptCount,
        repairedAt: nowIso,
        repairedBy: params.actor.uid,
      };

      const failedResult = {
        ...job.result,
        keywordAnalysis: failedDiagnostic,
      };
      delete (failedResult as any).keywordIntelligence;

      const updatedJob: IngestionJob = {
        ...job,
        updatedAt: nowIso,
        keywordAnalysisStatus: 'failed',
        result: failedResult,
      };

      await tx.saveJob(updatedJob);

      if (tx.saveRecording && recording) {
        const failedRec: AudioToTextRecord = {
          ...recording,
          keywordAnalysisStatus: 'failed',
          keywordAnalysis: failedDiagnostic,
        };
        delete (failedRec as any).keywordIntelligence;
        (failedRec as any).updatedAt = nowIso;
        await tx.saveRecording(failedRec);
      }

      return updatedJob;
    }

    // 6. Execute Deterministic Keyword Analysis (no Gemini, no audio processing)
    const candidatesToUse =
      params.candidates ??
      job.result?.keywordCandidates ??
      [];

    const languageToUse =
      params.language ??
      job.result?.sourceLanguage;

    let newIntelligence: MeetingKeywordIntelligence | undefined = undefined;
    let repairErrorCode: string | null = null;
    let repairErrorMessage: string | null = null;

    try {
      const extracted = extractDeterministicKeywordIntelligence(
        segments,
        candidatesToUse,
        { language: languageToUse }
      );
      newIntelligence = {
        ...extracted,
        transcriptVersion: effectiveVersion,
        ...(effectiveContentHash ? { contentHash: effectiveContentHash } : {}),
      };
    } catch (err: any) {
      repairErrorCode = err?.code || 'KEYWORD_REPAIR_FAILED';
      repairErrorMessage = sanitizeDiagnosticMessage(err?.message || 'Keyword analysis failed during repair.');
    }

    // 7. Concurrency Protection: Never overwrite completed result for this exact version/hash with failure
    if (!newIntelligence) {
      const isVersionedRecording =
        Boolean(recording) &&
        typeof recording!.activeTranscriptVersion === 'number' &&
        Number.isInteger(recording!.activeTranscriptVersion) &&
        recording!.activeTranscriptVersion >= 1;
      const jobCompletedForCurrent =
        job.result?.keywordAnalysis?.status === 'completed' &&
        doesKeywordIntelligenceMatchVersionAndHash(
          job.result?.keywordIntelligence,
          effectiveVersion,
          effectiveContentHash
        );
      const recCompletedForCurrent = isVersionedRecording
        ? recording!.keywordAnalysisStatus === 'completed' &&
          doesKeywordIntelligenceMatchVersionAndHash(
            recording!.keywordIntelligence,
            effectiveVersion,
            effectiveContentHash
          )
        : // Legacy compatibility branch (recordings without activeTranscriptVersion >= 1)
          recording?.keywordAnalysisStatus === 'completed' &&
          Boolean(recording?.keywordIntelligence);
      if (jobCompletedForCurrent || recCompletedForCurrent) {
        return job;
      }

      const failedDiagnostic: KeywordAnalysisDiagnostic = {
        status: 'failed',
        attemptedAt: previousDiagnostic?.attemptedAt ?? job.completedAt ?? nowIso,
        completedAt: null,
        errorCode: repairErrorCode,
        errorMessage: repairErrorMessage,
        attemptCount: newAttemptCount,
        repairedAt: nowIso,
        repairedBy: params.actor.uid,
      };

      const failedResult = {
        ...job.result,
        keywordAnalysis: failedDiagnostic,
      };
      delete (failedResult as any).keywordIntelligence;

      const updatedJob: IngestionJob = {
        ...job,
        updatedAt: nowIso,
        keywordAnalysisStatus: 'failed',
        result: failedResult,
      };

      await tx.saveJob(updatedJob);

      if (tx.saveRecording && recording) {
        const failedRec: AudioToTextRecord = {
          ...recording,
          keywordAnalysisStatus: 'failed',
          keywordAnalysis: failedDiagnostic,
        };
        delete (failedRec as any).keywordIntelligence;
        (failedRec as any).updatedAt = nowIso;
        await tx.saveRecording(failedRec);
      }

      return updatedJob;
    }

    // 8. Field-Level Update: Modify ONLY keyword analysis/intelligence fields
    const completedDiagnostic: KeywordAnalysisDiagnostic = {
      status: 'completed',
      attemptedAt: previousDiagnostic?.attemptedAt ?? job.completedAt ?? nowIso,
      completedAt: nowIso,
      errorCode: null,
      errorMessage: null,
      attemptCount: newAttemptCount,
      repairedAt: nowIso,
      repairedBy: params.actor.uid,
    };

    const updatedJob: IngestionJob = {
      ...job,
      updatedAt: nowIso,
      keywordAnalysisStatus: 'completed',
      result: {
        ...job.result,
        transcriptVersion: effectiveVersion,
        ...(effectiveContentHash ? { contentHash: effectiveContentHash } : {}),
        keywordIntelligence: newIntelligence,
        keywordAnalysis: completedDiagnostic,
      },
    };

    await tx.saveJob(updatedJob);

    if (tx.saveRecording && recording) {
      const updatedRecording: AudioToTextRecord = {
        ...recording,
        keywordIntelligence: newIntelligence,
        keywordAnalysis: completedDiagnostic,
        keywordAnalysisStatus: 'completed',
      };
      (updatedRecording as any).updatedAt = nowIso;
      await tx.saveRecording(updatedRecording);
    }

    return updatedJob;
  });
}

