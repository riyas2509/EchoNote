/**
 * EchoNote Transcription Ingestion Processor
 *
 * Phase 2, Step 2.2.3D: Server-side IngestionProcessor implementation that
 * orchestrates the end-to-end audio transcription pipeline:
 * 1. Validates canonical job, recording, tenant boundaries, and worker lease.
 * 2. Resolves and loads audio via injected AudioLoaderStorageAdapter.
 * 3. Enforces audio integrity (path, generation, size, SHA-256, supported MIME, 20MB inline cap).
 * 4. Invokes reusable executeGeminiTranscription service.
 * 5. Converts output into versioned transcript segments and prepares staging chunks.
 * 6. Stages chunks with an independent staging manifest and lease-fenced writes.
 * 7. Deeply verifies staged chunks against the independent manifest.
 * 8. Atomically publishes the verified transcript version.
 * 9. Returns structured IngestionProcessorResult without marking the job completed directly.
 */

import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  IngestionJob,
  IngestionJobResultMetadata,
  KeywordAnalysisDiagnostic,
  MeetingKeywordIntelligence,
} from '../types.js';
import {
  AudioDurationProbeError,
  normalizeAudioMimeType,
  probeAudioDurationSeconds,
} from './audioUtils.js';
import {
  DEFAULT_MAX_INLINE_AUDIO_BYTES,
  DEFAULT_MAX_AUDIO_BYTES,
  executeGeminiTranscription,
  FileCleanupDiagnostic,
  GeminiClientLike,
  isTransientTranscriptionError,
  raceWithAbort,
  TranscriptionServiceError,
} from './geminiTranscriptionService.js';
import {
  executeMeteredTranscription,
  isDefinitiveNonExecutionGeminiError,
} from './transcriptionQuotaCoordinator.js';
import type { TranscriptionQuotaService } from './transcriptionQuotaService.js';
import {
  extractDeterministicKeywordIntelligence,
  sanitizeDiagnosticMessage,
} from './keywordAnalysisService.js';
import {
  IngestionProcessor,
  IngestionProcessorResult,
} from './ingestionWorkerRoutes.js';
import {
  prepareStagedChunks,
  publishStagedTranscript,
  stageTranscriptChunks,
  StagingAttemptIdentity,
  TranscriptStagingError,
  TranscriptStagingPersistenceAdapter,
  verifyStagedTranscript,
} from './transcriptStagingService.js';

export interface LoadedAudioPayload {
  buffer: Buffer;
  normalizedMimeType: string;
  storagePath: string;
  generation?: string | number;
  size: number;
  sha256?: string | null;
}

export interface AudioLoaderStorageAdapter {
  loadAudio(storagePath: string): Promise<LoadedAudioPayload | null>;
}

export interface CanonicalEntityLookupAdapter {
  getJob(jobId: string): Promise<IngestionJob | null>;
  getRecording(recordingId: string): Promise<AudioToTextRecord | null>;
}

export type TranscriptionProcessorLogger =
  | ((warning: string, details?: Record<string, unknown>) => void)
  | {
      warn: (warning: string, details?: Record<string, unknown>) => void;
    };

/**
 * Sanitizes cleanup error messages for operational logging and diagnostics:
 * - Redacts Google / Gemini API keys (AIza...)
 * - Redacts OpenAI / secret keys (sk-...)
 * - Redacts Bearer tokens
 * - Redacts credential parameter assignments (key=..., apiKey=..., token=..., secret=...)
 * - Redacts URLs / URIs (https://...)
 * - Redacts Gemini / Google provider file identifiers (files/...)
 * - Redacts Google Cloud Storage signatures (X-Goog-Signature=..., Signature=...)
 * - Redacts specific known provider file IDs passed in `knownRedactions`
 * - Bounds maximum length to 500 chars
 */
export function sanitizeCleanupError(rawError?: unknown, knownRedactions: string[] = []): string {
  if (!rawError || typeof rawError !== 'string') {
    if (typeof rawError === 'object' && rawError !== null && 'message' in rawError) {
      rawError = String((rawError as any).message);
    } else {
      return 'Unknown file cleanup error.';
    }
  }

  let sanitized = String(rawError).trim();

  // Redact known identifiers like specific file IDs
  for (const item of knownRedactions) {
    if (item && typeof item === 'string' && item.length > 0) {
      sanitized = sanitized.split(item).join('[REDACTED_FILE_ID]');
    }
  }

  // Redact API keys (Google AIza..., OpenAI sk-...)
  sanitized = sanitized.replace(/AIza[0-9A-Za-z-_]{35}/g, '[REDACTED_API_KEY]');
  sanitized = sanitized.replace(/sk-[0-9A-Za-z-_]{20,}/g, '[REDACTED_SECRET]');

  // Redact Bearer tokens
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9-_.~+/]+=*/gi, 'Bearer [REDACTED_TOKEN]');

  // Redact credential parameters (key=..., apiKey=..., token=..., secret=...)
  sanitized = sanitized.replace(/(?:key|apiKey|token|secret|password|authorization)=[^&\s]+/gi, '$1=[REDACTED]');

  // Redact full URLs / URIs
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URI]');

  // Redact Gemini/Google provider file resources (e.g. files/123456789abc)
  sanitized = sanitized.replace(/files\/[a-zA-Z0-9_-]+/gi, '[REDACTED_FILE]');

  // Redact storage signatures (e.g. X-Goog-Signature=..., Signature=...)
  sanitized = sanitized.replace(/(?:X-Goog-Signature|Signature|GoogleAccessId)=[^&\s"'<>]+/gi, '[REDACTED_SIG]');
  sanitized = sanitized.replace(/X-Goog-[A-Za-z0-9_-]+=[^&\s"'<>]+/gi, '[REDACTED_SIG]');

  // Bound maximum length
  if (sanitized.length > 500) {
    sanitized = sanitized.slice(0, 497) + '...';
  }

  return sanitized;
}

function emitCleanupWarning(
  logger: TranscriptionProcessorLogger | undefined,
  warningMessage: string,
  details?: Record<string, unknown>
): void {
  if (typeof logger === 'function') {
    logger(warningMessage, details);
  } else if (logger && typeof (logger as any).warn === 'function') {
    (logger as any).warn(warningMessage, details);
  } else {
    console.warn(warningMessage, details);
  }
}

export const DEFAULT_MAX_INFERENCE_TIMEOUT_MS = 240 * 1000; // 240 seconds (4 minutes)
export const DEFAULT_INFERENCE_SAFETY_MARGIN_MS = 45 * 1000; // 45 seconds

export interface TranscriptionIngestionProcessorDeps {
  entityLookup: CanonicalEntityLookupAdapter;
  audioLoader: AudioLoaderStorageAdapter;
  stagingAdapter: TranscriptStagingPersistenceAdapter;
  geminiClient: GeminiClientLike;
  maxInlineBytes?: number;
  nowProvider?: () => number;
  logger?: TranscriptionProcessorLogger;
  maxInferenceTimeoutMs?: number;
  inferenceSafetyMarginMs?: number;
  quotaService?: TranscriptionQuotaService;
  audioDurationProber?: (
    buffer: Buffer,
    options: { mimeType?: string; fileName?: string }
  ) => Promise<{ durationSeconds: number }>;
  quotaHeartbeatIntervalMs?: number;
}

export class TranscriptionProcessorError extends Error {
  readonly code: string;
  readonly isPermanent: boolean;
  readonly details?: unknown;

  constructor(options: {
    code: string;
    message: string;
    isPermanent: boolean;
    details?: unknown;
  }) {
    super(options.message);
    this.name = 'TranscriptionProcessorError';
    this.code = options.code;
    this.isPermanent = options.isPermanent;
    this.details = options.details;
    Object.setPrototypeOf(this, TranscriptionProcessorError.prototype);
  }
}

/**
 * Creates the server-side IngestionProcessor for audio transcription.
 */
export function createTranscriptionIngestionProcessor(
  deps: TranscriptionIngestionProcessorDeps
): IngestionProcessor {
  const {
    entityLookup,
    audioLoader,
    stagingAdapter,
    geminiClient,
    maxInlineBytes = DEFAULT_MAX_INLINE_AUDIO_BYTES,
    nowProvider = () => Date.now(),
    maxInferenceTimeoutMs = DEFAULT_MAX_INFERENCE_TIMEOUT_MS,
    inferenceSafetyMarginMs = DEFAULT_INFERENCE_SAFETY_MARGIN_MS,
    quotaService,
    audioDurationProber,
    quotaHeartbeatIntervalMs,
  } = deps;

  return {
    isReady(): boolean {
      return Boolean(entityLookup && audioLoader && stagingAdapter && geminiClient);
    },

    async process(context: {
      job: IngestionJob;
      workerId: string;
      leaseGeneration: number;
      abortSignal?: AbortSignal;
    }): Promise<IngestionProcessorResult> {
      const { job, workerId, leaseGeneration, abortSignal } = context;

      if (abortSignal?.aborted) {
        return {
          outcome: 'retryable_failure',
          errorCode: 'STALE_WORKER_LEASE',
          errorMessage: `Worker lease cancelled before processing job ${job.jobId}.`,
        };
      }

      try {
        // ============================================================================
        // STEP 1: VALIDATE JOB & RECORDING IDENTITY AGAINST CANONICAL PERSISTENCE
        // ============================================================================
        if (job.jobType !== 'audio_transcription') {
          return {
            outcome: 'permanent_failure',
            errorCode: 'INVALID_JOB_TYPE',
            errorMessage: `Job type "${job.jobType}" is not supported by transcription processor.`,
          };
        }

        // Fetch canonical job to verify caller isn't passing spoofed/mutated job data
        const canonicalJob = await entityLookup.getJob(job.jobId);
        if (!canonicalJob) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'JOB_NOT_FOUND',
            errorMessage: `Canonical job ${job.jobId} not found in persistence.`,
          };
        }

        // Lease ownership validation boundary 1
        const initialLeaseValid = await stagingAdapter.validateWorkerLease(
          canonicalJob.jobId,
          workerId,
          leaseGeneration
        );
        if (!initialLeaseValid) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker ${workerId} does not hold active lease for job ${canonicalJob.jobId} at generation ${leaseGeneration}.`,
          };
        }

        // Fetch canonical recording
        const canonicalRecording = await entityLookup.getRecording(canonicalJob.recordingId);
        if (!canonicalRecording) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'RECORDING_NOT_FOUND',
            errorMessage: `Canonical recording ${canonicalJob.recordingId} not found.`,
          };
        }

        // Verify tenant, user, and content hash alignment
        if (canonicalJob.organizationId !== (canonicalRecording.organizationId ?? null)) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'TENANT_MISMATCH',
            errorMessage: `Tenant mismatch between job (${canonicalJob.organizationId}) and recording (${canonicalRecording.organizationId ?? null}).`,
          };
        }

        if (canonicalJob.userId !== canonicalRecording.userId) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'USER_MISMATCH',
            errorMessage: `User mismatch between job (${canonicalJob.userId}) and recording (${canonicalRecording.userId}).`,
          };
        }

        if (canonicalJob.recordingId !== canonicalRecording.id) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'RECORDING_MISMATCH',
            errorMessage: `Recording ID mismatch between job (${canonicalJob.recordingId}) and recording (${canonicalRecording.id}).`,
          };
        }

        if (
          canonicalJob.contentHash &&
          canonicalRecording.contentHash &&
          canonicalJob.contentHash !== canonicalRecording.contentHash
        ) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'CONTENT_HASH_MISMATCH',
            errorMessage: `Content hash mismatch between job (${canonicalJob.contentHash}) and recording (${canonicalRecording.contentHash}).`,
          };
        }

        // Expected transcription strategy from recording/job config; default to 'original'
        const targetLanguageStrategy =
          (canonicalRecording as any).targetLanguage ?? (canonicalJob as any).targetLanguage ?? 'original';
        const expectedHash = canonicalJob.contentHash || canonicalRecording.contentHash;

        // ============================================================================
        // STEP 1B: CROSS-GENERATION PUBLICATION RECOVERY & IDEMPOTENT COMPLETION
        // ============================================================================
        // If recording already has an activeTranscriptVersion, check if it was published
        // by the same logical ingestion job (matching recordingId, jobId, contentHash, and strategy).
        // This closes the crash window where publication succeeded but the worker crashed before
        // completing the job, causing a subsequent worker with a new lease generation / attempt count
        // to receive the job.
        const currentActiveVersion = canonicalRecording.activeTranscriptVersion ?? 0;
        if (currentActiveVersion > 0) {
          // Re-verify current worker's lease immediately before recovery inspection
          const leaseValidNow = await stagingAdapter.validateWorkerLease(
            canonicalJob.jobId,
            workerId,
            leaseGeneration
          );
          if (!leaseValidNow) {
            return {
              outcome: 'retryable_failure',
              errorCode: 'STALE_WORKER_LEASE',
              errorMessage: `Worker lease lost before publication recovery check for job ${canonicalJob.jobId}.`,
            };
          }

          const activeMeta = await stagingAdapter.getPublishedVersionMetadata(
            canonicalRecording.id,
            currentActiveVersion
          );

          if (activeMeta) {
            // Provenance verification: Must belong to the exact same logical job
            const isSameJob = activeMeta.jobId === canonicalJob.jobId;
            const isSameRecording = activeMeta.recordingId === canonicalRecording.id;
            const isPublished = activeMeta.published === true || (activeMeta as any).published === undefined; // backward compatibility

            if (isSameJob && isSameRecording) {
              // Enforce explicit published flag (retaining compatibility only when published is undefined on legacy metadata)
              if (!isPublished) {
                return {
                  outcome: 'permanent_failure',
                  errorCode: 'TRANSCRIPT_NOT_PUBLISHED',
                  errorMessage: `Active transcript version ${currentActiveVersion} is not published (published=${String((activeMeta as any).published)}).`,
                };
              }

              // Verify content hash alignment (reject missing or mismatched hash whenever expectedHash is present)
              if (expectedHash) {
                if (!activeMeta.contentHash || activeMeta.contentHash !== expectedHash) {
                  return {
                    outcome: 'permanent_failure',
                    errorCode: 'PUBLISHED_CONTENT_HASH_CONFLICT',
                    errorMessage: activeMeta.contentHash
                      ? `Active transcript version ${currentActiveVersion} was published with contentHash "${activeMeta.contentHash}", but job requires "${expectedHash}".`
                      : `Active transcript version ${currentActiveVersion} is missing required contentHash (job requires "${expectedHash}").`,
                  };
                }
              }

              // Verify transcription configuration strategy
              if (
                activeMeta.targetLanguageStrategy &&
                activeMeta.targetLanguageStrategy !== targetLanguageStrategy
              ) {
                return {
                  outcome: 'permanent_failure',
                  errorCode: 'PUBLISHED_CONFIGURATION_CONFLICT',
                  errorMessage: `Active transcript version ${currentActiveVersion} was published with targetLanguageStrategy "${activeMeta.targetLanguageStrategy}", but job requires "${targetLanguageStrategy}".`,
                };
              }

              // Verify required provenance completeness
              if (!activeMeta.jobId || !activeMeta.recordingId || !activeMeta.transcriptionAttemptId) {
                return {
                  outcome: 'permanent_failure',
                  errorCode: 'INCOMPLETE_PUBLICATION_PROVENANCE',
                  errorMessage: `Active transcript version ${currentActiveVersion} is missing required publication provenance.`,
                };
              }

              // All checks pass: Safe cross-generation publication recovery!
              // Return completed outcome without loading audio, calling Gemini, staging, or publishing another version.
              return {
                outcome: 'completed',
                result: {
                  recordingId: canonicalRecording.id,
                  transcriptVersion: currentActiveVersion,
                  chunkCount: activeMeta.chunkCount,
                  segmentCount: activeMeta.segmentCount,
                  storageMode: activeMeta.storageMode,
                  sourceLanguage: activeMeta.sourceLanguage,
                  totalBytes: activeMeta.totalBytes,
                  ...(activeMeta.contentHash
                    ? { contentHash: activeMeta.contentHash }
                    : expectedHash
                      ? { contentHash: expectedHash }
                      : {}),
                  transcriptionAttemptId: activeMeta.transcriptionAttemptId,
                  publishedAt: activeMeta.createdAt,
                  alreadyPublished: true,
                },
              };
            } else {
              // The active transcript version belongs to a different job or different recording!
              return {
                outcome: 'permanent_failure',
                errorCode: 'CONFLICTING_ACTIVE_VERSION',
                errorMessage: `Recording active transcript version ${currentActiveVersion} does not match current job ("${canonicalJob.jobId}") or recording ("${canonicalRecording.id}").`,
              };
            }
          }
        }

        const targetTranscriptVersion = currentActiveVersion + 1;

        // Transcription attempt ID: deterministic for this lease generation & attempt count
        const transcriptionAttemptId = `att_job_${canonicalJob.jobId}_gen_${leaseGeneration}_attempt_${canonicalJob.attemptCount}`;

        const stagingIdentity: StagingAttemptIdentity = {
          recordingId: canonicalRecording.id,
          jobId: canonicalJob.jobId,
          leaseOwner: workerId,
          leaseGeneration,
          transcriptionAttemptId,
          transcriptVersion: targetTranscriptVersion,
        };

        // Check if targetTranscriptVersion was already published by this exact attempt
        const existingVersionMeta = await stagingAdapter.getPublishedVersionMetadata(
          canonicalRecording.id,
          targetTranscriptVersion
        );
        if (
          existingVersionMeta &&
          (existingVersionMeta as any).transcriptionAttemptId === transcriptionAttemptId &&
          (existingVersionMeta as any).leaseGeneration === leaseGeneration
        ) {
          const successResult: IngestionJobResultMetadata = {
            recordingId: canonicalRecording.id,
            transcriptVersion: targetTranscriptVersion,
            chunkCount: existingVersionMeta.chunkCount,
            segmentCount: existingVersionMeta.segmentCount,
            storageMode: existingVersionMeta.storageMode,
            sourceLanguage: existingVersionMeta.sourceLanguage,
            totalBytes: existingVersionMeta.totalBytes,
            ...(existingVersionMeta.contentHash
              ? { contentHash: existingVersionMeta.contentHash }
              : expectedHash
                ? { contentHash: expectedHash }
                : {}),
            transcriptionAttemptId,
            publishedAt: existingVersionMeta.createdAt,
            alreadyPublished: true,
          };
          return {
            outcome: 'completed',
            result: successResult,
          };
        }

        // ============================================================================
        // STEP 2: RESOLVE AND LOAD AUDIO VIA STORAGE ADAPTER
        // ============================================================================
        const expectedStoragePath =
          canonicalRecording.storagePath ||
          (canonicalRecording as any).storageUrl ||
          `recordings/${canonicalRecording.id}/audio`;

        if (abortSignal?.aborted) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker lease cancelled before audio loading for job ${canonicalJob.jobId}.`,
          };
        }

        let loadedAudio: LoadedAudioPayload | null;
        try {
          loadedAudio = await raceWithAbort(audioLoader.loadAudio(expectedStoragePath), abortSignal);
        } catch (loadErr: any) {
          if (abortSignal?.aborted || loadErr?.isUserCancel === true) {
            return {
              outcome: 'retryable_failure',
              errorCode: 'STALE_WORKER_LEASE',
              errorMessage: `Worker lease cancelled during audio loading for job ${canonicalJob.jobId}.`,
            };
          }
          if (
            loadErr &&
            typeof loadErr === 'object' &&
            typeof loadErr.code === 'string' &&
            typeof loadErr.isRetryable === 'boolean'
          ) {
            return {
              outcome: loadErr.isRetryable ? 'retryable_failure' : 'permanent_failure',
              errorCode: loadErr.code,
              errorMessage: loadErr.message
                ? String(loadErr.message)
                : `Audio loading failed with ${loadErr.code}.`,
            };
          }
          throw loadErr;
        }
        if (!loadedAudio) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'AUDIO_NOT_FOUND',
            errorMessage: `Audio object not found at storage path: ${expectedStoragePath}`,
          };
        }

        // ============================================================================
        // STEP 3: VERIFY LOADED AUDIO INTEGRITY AGAINST CANONICAL METADATA
        // ============================================================================
        // Verify storage identity / path
        if (loadedAudio.storagePath !== expectedStoragePath) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'STORAGE_IDENTITY_MISMATCH',
            errorMessage: `Loaded audio storage path "${loadedAudio.storagePath}" does not match expected "${expectedStoragePath}".`,
          };
        }

        // Verify object generation if recording has expected generation
        if (
          canonicalRecording.storageGeneration !== undefined &&
          canonicalRecording.storageGeneration !== null &&
          loadedAudio.generation !== undefined &&
          loadedAudio.generation !== null &&
          String(canonicalRecording.storageGeneration) !== String(loadedAudio.generation)
        ) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'GENERATION_MISMATCH',
            errorMessage: `Loaded audio generation "${loadedAudio.generation}" does not match canonical recording generation "${canonicalRecording.storageGeneration}".`,
          };
        }

        // Verify MIME type normalization & Gemini compatibility FIRST
        const normalized = normalizeAudioMimeType(loadedAudio.normalizedMimeType, canonicalRecording.fileName);
        if (!normalized.isGeminiDirectSupported) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'UNSUPPORTED_AUDIO_MIME',
            errorMessage: `MIME type "${loadedAudio.normalizedMimeType}" is not supported for direct transcription.`,
          };
        }

        // Enforce application-level audio caps before invoking Gemini
        const maxAudioBytes = DEFAULT_MAX_AUDIO_BYTES;
        if (loadedAudio.buffer.length > maxAudioBytes) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'AUDIO_EXCEEDS_FILE_LIMIT',
            errorMessage: `Audio size (${loadedAudio.buffer.length} bytes) exceeds maximum supported limit of ${maxAudioBytes} bytes.`,
          };
        }

        // If audio exceeds inline cap and File API is unavailable on client, fail closed
        if (
          loadedAudio.buffer.length > maxInlineBytes &&
          (!geminiClient.files || typeof geminiClient.files.upload !== 'function')
        ) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'FILE_API_UNAVAILABLE',
            errorMessage: `Audio size (${loadedAudio.buffer.length} bytes) exceeds inline limit of ${maxInlineBytes} bytes, but Gemini File API is unavailable on client.`,
          };
        }

        // Verify buffer size consistency
        if (loadedAudio.buffer.length !== loadedAudio.size) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'AUDIO_SIZE_MISMATCH',
            errorMessage: `Actual buffer size (${loadedAudio.buffer.length} bytes) does not match reported audio size (${loadedAudio.size} bytes).`,
          };
        }

        // Verify recording expected file size if present
        if (
          canonicalRecording.fileSize !== undefined &&
          canonicalRecording.fileSize !== null &&
          canonicalRecording.fileSize > 0 &&
          loadedAudio.buffer.length !== canonicalRecording.fileSize
        ) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'AUDIO_SIZE_MISMATCH',
            errorMessage: `Audio buffer size (${loadedAudio.buffer.length}) does not match canonical recording fileSize (${canonicalRecording.fileSize}).`,
          };
        }

        // Verify SHA-256 content hash
        const actualSha256 = crypto.createHash('sha256').update(loadedAudio.buffer).digest('hex');
        if (expectedHash && expectedHash !== actualSha256) {
          return {
            outcome: 'permanent_failure',
            errorCode: 'SHA256_MISMATCH',
            errorMessage: `Audio buffer SHA-256 (${actualSha256}) does not match expected content hash (${expectedHash}).`,
          };
        }

        // Lease ownership validation boundary 2 (before invoking external AI service)
        const preGeminiLeaseValid = await stagingAdapter.validateWorkerLease(
          canonicalJob.jobId,
          workerId,
          leaseGeneration
        );
        if (!preGeminiLeaseValid) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker lease lost before Gemini execution for job ${canonicalJob.jobId}.`,
          };
        }

        // ============================================================================
        // STEP 4: EXECUTE GEMINI TRANSCRIPTION SERVICE
        // ============================================================================
        // Calculate available inference budget from actual worker lease
        const currentTime = nowProvider();
        const leaseExpiryStr = canonicalJob.leaseExpiresAt || job.leaseExpiresAt;
        const leaseExpiryMs = leaseExpiryStr ? new Date(leaseExpiryStr).getTime() : NaN;
        const remainingLeaseMs = !isNaN(leaseExpiryMs)
          ? leaseExpiryMs - currentTime
          : (300_000 - (currentTime - new Date(canonicalJob.createdAt || job.createdAt || 0).getTime() || 0));

        const availableInferenceBudgetMs = remainingLeaseMs - inferenceSafetyMarginMs;
        const inferenceTimeoutMs = Math.min(maxInferenceTimeoutMs, availableInferenceBudgetMs);

        if (inferenceTimeoutMs <= 0 || availableInferenceBudgetMs <= 0) {
          const leaseStillValid = await stagingAdapter.validateWorkerLease(
            canonicalJob.jobId,
            workerId,
            leaseGeneration
          );
          if (!leaseStillValid) {
            return {
              outcome: 'retryable_failure',
              errorCode: 'STALE_WORKER_LEASE',
              errorMessage: `Worker lease lost before Gemini execution for job ${canonicalJob.jobId}.`,
            };
          }
          return {
            outcome: 'retryable_failure',
            errorCode: 'LEASE_BUDGET_EXHAUSTED',
            errorMessage: `Insufficient lease budget remaining (${remainingLeaseMs}ms remaining, required safety margin ${inferenceSafetyMarginMs}ms) for Gemini inference on job ${canonicalJob.jobId}.`,
          };
        }

        if (abortSignal?.aborted) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker lease cancelled before Gemini execution for job ${canonicalJob.jobId}.`,
          };
        }

        let transcriptionResult: Awaited<ReturnType<typeof executeGeminiTranscription>>;
        let capturedCleanupDiagnostic: FileCleanupDiagnostic | undefined;

        const runGeminiOnce = () =>
          executeGeminiTranscription({
            audioBuffer: loadedAudio.buffer,
            mimeType: normalized.containerMime,
            targetLanguage: targetLanguageStrategy,
            geminiClient,
            maxInlineBytes,
            timeoutMs: inferenceTimeoutMs,
            abortSignal,
            nowProvider,
            onCleanupDiagnostic: (diag) => {
              capturedCleanupDiagnostic = diag;
            },
          });

        const mapGeminiError = (geminiErr: any): IngestionProcessorResult => {
          const diag = capturedCleanupDiagnostic || (geminiErr as any)?.fileCleanupDiagnostic;
          if (diag && !diag.success) {
            const sanitizedErrMsg = sanitizeCleanupError(
              diag.error,
              diag.fileId ? [diag.fileId] : []
            );
            emitCleanupWarning(
              deps.logger,
              `[IngestionProcessor] Temporary audio file cleanup failed for job ${canonicalJob.jobId}: ${sanitizedErrMsg}`,
              {
                jobId: canonicalJob.jobId,
                error: sanitizedErrMsg,
              }
            );
          }

          if (
            abortSignal?.aborted ||
            (geminiErr instanceof TranscriptionServiceError && geminiErr.code === 'TRANSCRIPTION_ABORTED')
          ) {
            return {
              outcome: 'retryable_failure',
              errorCode: 'STALE_WORKER_LEASE',
              errorMessage: `Worker lease cancelled during Gemini execution for job ${canonicalJob.jobId}.`,
            };
          }

          const isTransient =
            geminiErr instanceof TranscriptionServiceError
              ? geminiErr.isTransient
              : isTransientTranscriptionError(geminiErr);
          const errorCode =
            geminiErr instanceof TranscriptionServiceError
              ? geminiErr.code
              : isTransient
                ? 'GEMINI_TRANSIENT_ERROR'
                : 'GEMINI_PERMANENT_ERROR';
          const errorMessage = geminiErr?.message
            ? String(geminiErr.message)
            : 'Gemini transcription call failed.';

          return {
            outcome: isTransient ? 'retryable_failure' : 'permanent_failure',
            errorCode,
            errorMessage,
          };
        };

        if (quotaService) {
          if (!canonicalJob.userId || typeof canonicalJob.userId !== 'string' || !canonicalJob.userId.trim()) {
            return {
              outcome: 'permanent_failure',
              errorCode: 'MISSING_BILLING_USER',
              errorMessage: `Canonical job ${canonicalJob.jobId} is missing an authoritative billing userId.`,
            };
          }

          let probedDurationSeconds: number;
          try {
            const prober =
              audioDurationProber ??
              ((buf: Buffer, opts: { mimeType?: string; fileName?: string }) =>
                probeAudioDurationSeconds(buf, opts));
            const probeRes = await prober(loadedAudio.buffer, {
              mimeType: normalized.containerMime,
              fileName: canonicalRecording.fileName,
            });
            probedDurationSeconds = probeRes.durationSeconds;
          } catch (probeErr: any) {
            const isRetryable =
              probeErr instanceof AudioDurationProbeError ? probeErr.isRetryable : false;
            return {
              outcome: isRetryable ? 'retryable_failure' : 'permanent_failure',
              errorCode: probeErr?.code || 'AUDIO_DURATION_PROBE_FAILED',
              errorMessage: probeErr?.message || 'Failed to extract authoritative audio duration.',
            };
          }

          const metered = await executeMeteredTranscription({
            quotaService,
            userId: canonicalJob.userId,
            reservationId: `ing_${canonicalJob.jobId}`,
            organizationId: canonicalJob.organizationId,
            audioDurationSeconds: probedDurationSeconds,
            attemptSuffix: canonicalJob.attemptCount,
            heartbeatIntervalMs: quotaHeartbeatIntervalMs,
            nowProvider,
            logger: typeof deps.logger === 'object' ? (deps.logger as any) : undefined,
            isDefinitiveNonExecution: isDefinitiveNonExecutionGeminiError,
            extractTokenUsage: (res) => ({
              promptTokenCount: res.inputTokens,
              candidatesTokenCount: res.outputTokens,
              totalTokenCount: (res.inputTokens || 0) + (res.outputTokens || 0),
            }),
            preInferenceCheck: async () => {
              if (abortSignal?.aborted) {
                return {
                  ok: false,
                  code: 'STALE_WORKER_LEASE',
                  message: `Worker lease cancelled before Gemini execution for job ${canonicalJob.jobId}.`,
                  isRetryable: true,
                };
              }
              const leaseValid = await stagingAdapter.validateWorkerLease(
                canonicalJob.jobId,
                workerId,
                leaseGeneration
              );
              if (!leaseValid) {
                return {
                  ok: false,
                  code: 'STALE_WORKER_LEASE',
                  message: `Worker lease lost before Gemini execution for job ${canonicalJob.jobId}.`,
                  isRetryable: true,
                };
              }
              return { ok: true };
            },
            runInference: async () => runGeminiOnce(),
          });

          if (!metered.ok) {
            if (metered.stage === 'inference' && metered.error) {
              if (!abortSignal?.aborted) {
                const postFailureLeaseValid = await stagingAdapter.validateWorkerLease(
                  canonicalJob.jobId,
                  workerId,
                  leaseGeneration
                );
                if (!postFailureLeaseValid) {
                  return {
                    outcome: 'retryable_failure',
                    errorCode: 'STALE_WORKER_LEASE',
                    errorMessage: `Worker lease lost during or after Gemini execution for job ${canonicalJob.jobId}.`,
                  };
                }
              }
              return mapGeminiError(metered.error);
            }

            if (metered.stage === 'settle') {
              const postLeaseValid = await stagingAdapter.validateWorkerLease(
                canonicalJob.jobId,
                workerId,
                leaseGeneration
              );
              if (!postLeaseValid) {
                return {
                  outcome: 'retryable_failure',
                  errorCode: 'STALE_WORKER_LEASE',
                  errorMessage: `Worker lease lost after Gemini execution for job ${canonicalJob.jobId}.`,
                };
              }
              return {
                outcome: metered.isRetryable ? 'retryable_failure' : 'permanent_failure',
                errorCode: metered.errorCode,
                errorMessage: metered.message,
              };
            }

            return {
              outcome: metered.isRetryable ? 'retryable_failure' : 'permanent_failure',
              errorCode: metered.errorCode,
              errorMessage: metered.message,
            };
          }

          transcriptionResult = metered.result;
        } else {
          try {
            transcriptionResult = await runGeminiOnce();
          } catch (geminiErr: any) {
            const mapped = mapGeminiError(geminiErr);
            if (mapped.errorCode !== 'STALE_WORKER_LEASE') {
              const postFailureLeaseValid = await stagingAdapter.validateWorkerLease(
                canonicalJob.jobId,
                workerId,
                leaseGeneration
              );
              if (!postFailureLeaseValid) {
                return {
                  outcome: 'retryable_failure',
                  errorCode: 'STALE_WORKER_LEASE',
                  errorMessage: `Worker lease lost during or after Gemini execution for job ${canonicalJob.jobId}.`,
                };
              }
            }
            return mapped;
          }
        }

        // On successful transcription, inspect cleanup diagnostic
        const successDiag = transcriptionResult.fileCleanupDiagnostic || capturedCleanupDiagnostic;
        if (successDiag && !successDiag.success) {
          const sanitizedErrMsg = sanitizeCleanupError(
            successDiag.error,
            successDiag.fileId ? [successDiag.fileId] : []
          );
          emitCleanupWarning(
            deps.logger,
            `[IngestionProcessor] Temporary audio file cleanup failed for job ${canonicalJob.jobId}: ${sanitizedErrMsg}`,
            {
              jobId: canonicalJob.jobId,
              error: sanitizedErrMsg,
            }
          );
        }

        // Lease ownership validation boundary 3 (after Gemini execution, before staging)
        const postGeminiLeaseValid = await stagingAdapter.validateWorkerLease(
          canonicalJob.jobId,
          workerId,
          leaseGeneration
        );
        if (!postGeminiLeaseValid) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker lease lost after Gemini execution for job ${canonicalJob.jobId}.`,
          };
        }

        // ============================================================================
        // STEP 5: BUILD AND STAGE THE TRANSCRIPT WITH INDEPENDENT MANIFEST
        // ============================================================================
        let preparedStaging;
        try {
          preparedStaging = prepareStagedChunks({
            identity: stagingIdentity,
            rawSegments: transcriptionResult.transcript,
          });
        } catch (prepErr: any) {
          return {
            outcome: 'permanent_failure',
            errorCode: prepErr?.code ?? 'PREPARE_STAGING_FAILED',
            errorMessage: prepErr?.message ?? 'Failed to prepare staged chunks.',
          };
        }

        // Persist staged chunks in bounded batches
        if (abortSignal?.aborted) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker lease cancelled before chunk staging for job ${canonicalJob.jobId}.`,
          };
        }
        try {
          await stageTranscriptChunks({
            identity: stagingIdentity,
            chunks: preparedStaging.chunks,
            adapter: stagingAdapter,
            batchSize: 2, // Use bounded batch size of 2 chunks per batch
            abortSignal,
            metadata: {
              totalSegments: preparedStaging.totalSegments,
              totalBytes: preparedStaging.totalBytes,
              sourceLanguage: transcriptionResult.detectedLanguage,
              storageMode: preparedStaging.storageMode,
              inlineTranscript: preparedStaging.inlineTranscript,
              manifest: preparedStaging.manifest,
            },
          });
        } catch (stageErr: any) {
          if (stageErr instanceof TranscriptStagingError) {
            if (stageErr.code === 'STALE_WORKER_LEASE' || stageErr.code === 'LEASE_EXPIRED') {
              return {
                outcome: 'retryable_failure',
                errorCode: stageErr.code,
                errorMessage: stageErr.message,
              };
            }
          }
          return {
            outcome: 'retryable_failure',
            errorCode: 'STAGE_CHUNKS_FAILED',
            errorMessage: stageErr?.message ?? 'Failed to stage transcript chunks.',
          };
        }

        // ============================================================================
        // STEP 6: VERIFY STAGED TRANSCRIPT AGAINST INDEPENDENT MANIFEST
        // ============================================================================
        const verification = await verifyStagedTranscript({
          identity: stagingIdentity,
          adapter: stagingAdapter,
          manifest: preparedStaging.manifest,
        });

        if (!verification.valid) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'VERIFICATION_FAILED',
            errorMessage: `Staged transcript failed independent manifest verification: ${verification.errors.join('; ')}`,
          };
        }

        // Lease ownership validation boundary 4 (before atomic publication)
        const prePublishLeaseValid = await stagingAdapter.validateWorkerLease(
          canonicalJob.jobId,
          workerId,
          leaseGeneration
        );
        if (!prePublishLeaseValid) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'STALE_WORKER_LEASE',
            errorMessage: `Worker lease lost before atomic publication for job ${canonicalJob.jobId}.`,
          };
        }

        // ============================================================================
        // STEP 7: ATOMICALLY PUBLISH TRANSCRIPT VERSION
        // ============================================================================
        let publishResult;
        try {
          publishResult = await publishStagedTranscript({
            identity: stagingIdentity,
            userId: canonicalRecording.userId,
            sourceLanguage: transcriptionResult.detectedLanguage,
            contentHash: expectedHash,
            targetLanguageStrategy,
            adapter: stagingAdapter,
            expectedChunkCount: preparedStaging.chunks.length,
            totalSegments: preparedStaging.totalSegments,
            totalBytes: preparedStaging.totalBytes,
            now: nowProvider(),
            abortSignal,
          });
        } catch (pubErr: any) {
          if (pubErr instanceof TranscriptStagingError) {
            if (pubErr.code === 'STALE_WORKER_LEASE' || pubErr.code === 'LEASE_EXPIRED') {
              return {
                outcome: 'retryable_failure',
                errorCode: pubErr.code,
                errorMessage: pubErr.message,
              };
            }
            if (pubErr.code === 'ATTEMPT_ALREADY_PUBLISHED') {
              return {
                outcome: 'permanent_failure',
                errorCode: 'ATTEMPT_ALREADY_PUBLISHED',
                errorMessage: pubErr.message,
              };
            }
          }
          return {
            outcome: 'retryable_failure',
            errorCode: 'PUBLICATION_FAILED',
            errorMessage: pubErr?.message ?? 'Transcript publication failed.',
          };
        }

        if (!publishResult || !publishResult.published) {
          return {
            outcome: 'retryable_failure',
            errorCode: 'PUBLICATION_INCOMPLETE',
            errorMessage: 'Publication completed without confirming published status.',
          };
        }

        // ============================================================================
        // STEP 8: RETURN STRUCTURED SUCCESS OUTCOME (COMPLETION IS WORKER RESPONSIBILITY)
        // ============================================================================
        const nowIso = new Date(nowProvider()).toISOString();
        let keywordIntelligence: MeetingKeywordIntelligence | undefined = undefined;
        let keywordAnalysis: KeywordAnalysisDiagnostic;

        try {
          const extractedKeywords = extractDeterministicKeywordIntelligence(
            transcriptionResult.transcript,
            transcriptionResult.keywordCandidates,
            { language: transcriptionResult.detectedLanguage }
          );
          keywordIntelligence = {
            ...extractedKeywords,
            transcriptVersion: publishResult.version,
            ...(expectedHash ? { contentHash: expectedHash } : {}),
          };
          keywordAnalysis = {
            status: 'completed',
            attemptedAt: nowIso,
            completedAt: nowIso,
            errorCode: null,
            errorMessage: null,
            attemptCount: 1,
          };
        } catch (kwErr: any) {
          const sanitizedMsg = sanitizeDiagnosticMessage(
            kwErr?.message || 'Keyword intelligence extraction failed.'
          );
          keywordAnalysis = {
            status: 'failed',
            attemptedAt: nowIso,
            completedAt: null,
            errorCode: kwErr?.code || 'KEYWORD_EXTRACTION_FAILED',
            errorMessage: sanitizedMsg,
            attemptCount: 1,
          };
          console.warn('[TranscriptionProcessor]: Keyword intelligence extraction failed:', sanitizedMsg);
        }

        const successMetadata: IngestionJobResultMetadata = {
          recordingId: canonicalRecording.id,
          transcriptVersion: publishResult.version,
          chunkCount: publishResult.chunkCount,
          segmentCount: publishResult.segmentCount,
          storageMode: publishResult.storageMode,
          sourceLanguage: transcriptionResult.detectedLanguage,
          totalBytes: publishResult.totalBytes,
          ...(expectedHash ? { contentHash: expectedHash } : {}),
          qualityScore: transcriptionResult.qualityScore,
          summary: transcriptionResult.summary,
          keywordIntelligence,
          keywordCandidates: transcriptionResult.keywordCandidates,
          keywordAnalysis,
          modelUsed: transcriptionResult.modelUsed,
          transcriptionAttemptId,
          publishedAt: publishResult.publishedAt,
          alreadyPublished: publishResult.alreadyPublished,
        };

        return {
          outcome: 'completed',
          result: successMetadata,
        };
      } catch (err: any) {
        return {
          outcome: 'retryable_failure',
          errorCode: 'UNEXPECTED_PROCESSOR_ERROR',
          errorMessage: err?.message ? String(err.message) : 'An unexpected error occurred during processing.',
        };
      }
    },
  };
}
