/**
 * EchoNote Reusable Gemini Audio Transcription Service
 *
 * Phase 2, Step 2.2.3B: Pure server-side service for transcribing audio via Gemini.
 * Callable by both synchronous endpoints and asynchronous background workers.
 *
 * Enforces:
 * - Strict inline audio size limits (no silent truncation)
 * - Safe MIME type normalization
 * - Schema-enforced structured verbatim transcription
 * - Deep validation of timestamps, speakers, and summary contracts
 * - Granular transient vs. permanent error classification
 * - Sensitive credential & token redaction in all error states
 */

import { Type, ThinkingLevel, FileState } from '@google/genai';
import type { SemanticKeywordCandidate } from '../types.js';
import { normalizeAudioMimeType } from './audioUtils.js';
import { buildTranscriptionLanguageInstruction } from './transcriptionPrompt.js';
import { resolveDetectedLanguageMetadata } from './languageUtils.js';

export const DEFAULT_MAX_INLINE_AUDIO_BYTES = 20 * 1024 * 1024; // 20 MB safe inline payload limit
export const DEFAULT_MAX_AUDIO_BYTES = 100 * 1024 * 1024; // 100 MB maximum supported audio limit
export const DEFAULT_FILE_READINESS_TIMEOUT_MS = 60 * 1000; // 60 seconds
export const DEFAULT_FILE_READINESS_POLL_INTERVAL_MS = 1000; // 1 second
export const DEFAULT_TRANSCRIPTION_MODEL = 'gemini-3.5-flash';

export interface RawTranscriptSegment {
  speaker: string;
  text: string;
  startTime: number;
  endTime: number;
}

export interface TranscriptionSummary {
  mainTopic: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: string[];
}

export interface GeminiFilesClientLike {
  upload(params: {
    file: string | globalThis.Blob;
    config?: { mimeType?: string; displayName?: string; abortSignal?: AbortSignal };
  }): Promise<{
    name?: string;
    uri?: string;
    mimeType?: string;
    state?: FileState | string;
    error?: any;
    [key: string]: any;
  }>;
  get(params: { name: string; config?: { abortSignal?: AbortSignal } }): Promise<{
    name?: string;
    uri?: string;
    mimeType?: string;
    state?: FileState | string;
    error?: any;
    [key: string]: any;
  }>;
  delete(params: { name: string; config?: { abortSignal?: AbortSignal } }): Promise<any>;
}

export interface GeminiClientLike {
  models: {
    generateContent(params: any): Promise<any>;
  };
  files?: GeminiFilesClientLike;
}

export interface FileCleanupDiagnostic {
  fileId: string;
  success: boolean;
  error?: string;
}

export interface GeminiTranscriptionOptions {
  audioBuffer: Buffer;
  mimeType: string;
  targetLanguage?: 'original' | 'english' | string;
  geminiClient: GeminiClientLike;
  maxInlineBytes?: number;
  maxFileBytes?: number;
  model?: string;
  fileReadinessTimeoutMs?: number;
  fileReadinessPollIntervalMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onCleanupDiagnostic?: (diagnostic: FileCleanupDiagnostic) => void;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  nowProvider?: () => number;
}

export interface GeminiTranscriptionResult {
  transcript: RawTranscriptSegment[];
  qualityScore: number;
  summary: TranscriptionSummary;
  detectedLanguage?: string;
  detectedLanguageTag?: string;
  keywordCandidates?: SemanticKeywordCandidate[];
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  modelUsed: string;
  fileCleanupDiagnostic?: FileCleanupDiagnostic;
}

export type TranscriptionErrorCode =
  | 'AUDIO_EXCEEDS_INLINE_LIMIT'
  | 'AUDIO_EXCEEDS_FILE_LIMIT'
  | 'FILE_API_UNAVAILABLE'
  | 'FILE_API_UPLOAD_FAILED'
  | 'FILE_API_READINESS_FAILED'
  | 'FILE_API_TIMEOUT'
  | 'INFERENCE_TIMEOUT'
  | 'INVALID_AUDIO_FORMAT'
  | 'INVALID_TARGET_LANGUAGE'
  | 'MISSING_AUDIO_DATA'
  | 'TRANSCRIPTION_PARSE_ERROR'
  | 'SCHEMA_VALIDATION_ERROR'
  | 'GEMINI_TRANSIENT_ERROR'
  | 'GEMINI_PERMANENT_ERROR'
  | 'TRANSCRIPTION_ABORTED';

/**
 * Redacts API keys, bearer tokens, and internal stack information from error strings.
 */
export function sanitizeErrorMessage(errMsg: any): string {
  if (!errMsg || typeof errMsg !== 'string') return "AI processing failed. Please try again.";
  let sanitized = errMsg
    .replace(/AIza[0-9A-Za-z-_]{35}/g, '[REDACTED]')
    .replace(/(?:key|apiKey|token|secret|authorization)=[^&\s]+/gi, '$1=[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  if (sanitized.includes('at ') && sanitized.includes('(')) {
    sanitized = sanitized.split('\n')[0];
  }
  return sanitized;
}

export class TranscriptionServiceError extends Error {
  readonly code: TranscriptionErrorCode;
  readonly isTransient: boolean;
  readonly status: number;
  readonly originalError?: unknown;
  fileCleanupDiagnostic?: FileCleanupDiagnostic;

  constructor(options: {
    message: string;
    code: TranscriptionErrorCode;
    isTransient: boolean;
    status?: number;
    originalError?: unknown;
  }) {
    super(sanitizeErrorMessage(options.message));
    this.name = 'TranscriptionServiceError';
    this.code = options.code;
    this.isTransient = options.isTransient;
    this.status = options.status ?? (options.isTransient ? 503 : 400);
    this.originalError = options.originalError;
    Object.setPrototypeOf(this, TranscriptionServiceError.prototype);
  }
}

/**
 * Determines whether a given error from the transcription pipeline or Gemini is transient.
 */
export function isTransientTranscriptionError(error: unknown): boolean {
  if (error instanceof TranscriptionServiceError) {
    return error.isTransient;
  }

  const anyErr = error as any;
  if (!anyErr) return false;

  const status = Number(anyErr.status || anyErr.statusCode || anyErr.code);
  if (status === 429 || status === 503 || status === 504) {
    return true;
  }

  const message = String(anyErr.message || anyErr.error || anyErr.details || '').toLowerCase();
  const statusStr = String(anyErr.status || anyErr.code || '').toUpperCase();
  const nameStr = String(anyErr.name || '');

  if (
    statusStr === 'UNAVAILABLE' ||
    statusStr === 'RESOURCE_EXHAUSTED' ||
    statusStr === 'DEADLINE_EXCEEDED' ||
    statusStr === 'ETIMEDOUT' ||
    statusStr === 'ECONNRESET' ||
    statusStr === 'ENOTFOUND'
  ) {
    return true;
  }

  // Explicit timeout indicators
  if (
    anyErr.isTimeoutAbort === true ||
    anyErr.isTimeout === true ||
    anyErr.code === 'ETIMEDOUT' ||
    anyErr.code === 'TIMEOUT' ||
    nameStr === 'TimeoutError'
  ) {
    return true;
  }

  if (
    message.includes('resource_exhausted') ||
    message.includes('rate limit') ||
    message.includes('quota') ||
    message.includes('overloaded') ||
    message.includes('temporarily unavailable') ||
    message.includes('deadline exceeded') ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnreset')
  ) {
    return true;
  }

  // AbortError is ONLY transient if attributable to timeout; generic or user aborts are NOT retryable
  if (nameStr === 'AbortError') {
    if (
      anyErr.code === 'ETIMEDOUT' ||
      anyErr.code === 'TIMEOUT' ||
      anyErr.isTimeoutAbort === true ||
      anyErr.isTimeout === true ||
      anyErr.status === 504 ||
      anyErr.statusCode === 504 ||
      anyErr.reason === 'timeout' ||
      (anyErr.cause &&
        String((anyErr.cause as any).message || (anyErr.cause as any).name || '')
          .toLowerCase()
          .includes('timeout'))
    ) {
      return true;
    }
    return false;
  }

  return false;
}

export function createWorkerAbortError(abortSignal?: AbortSignal, fallbackMessage = 'Operation aborted by worker lease cancellation.'): Error {
  const reason = abortSignal?.reason;
  const msg =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason.trim()
        ? reason
        : fallbackMessage;
  const err: any = new Error(`Client cancel: ${msg}`);
  err.name = 'AbortError';
  err.isUserCancel = true;
  if (reason !== undefined) {
    err.cause = reason;
  }
  return err;
}

/**
 * Races an operation promise against an optional AbortSignal.
 * - Handles already-aborted signals synchronously upfront.
 * - Removes abort listeners immediately after settlement.
 * - Suppresses unhandled rejections if the abandoned promise rejects after abort.
 */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  abortSignal?: AbortSignal,
  onAbandon?: () => void
): Promise<T> {
  if (!abortSignal) {
    return promise;
  }
  if (abortSignal.aborted) {
    onAbandon?.();
    promise.catch(() => {});
    throw createWorkerAbortError(abortSignal);
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      onAbandon?.();
      promise.catch(() => {});
      reject(createWorkerAbortError(abortSignal));
    };
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      abortSignal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  }
}

function isAbortCancellation(err: any, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted) return true;
  if (!err) return false;
  if (err instanceof TranscriptionServiceError && err.code === 'TRANSCRIPTION_ABORTED') return true;
  if (err.isUserCancel === true) return true;
  return false;
}

/**
 * Checks whether an error is attributable to Gemini inference timeout.
 */
export function isGeminiInferenceTimeoutError(err: any, configuredTimeoutMs?: number): boolean {
  if (!err) return false;
  if (err instanceof TranscriptionServiceError && err.code === 'INFERENCE_TIMEOUT') return true;
  if (err.isTimeoutAbort === true) return true;

  // Genuine inference timeout occurs when a request timeout was configured on the call and triggered:
  if (
    typeof configuredTimeoutMs === 'number' &&
    configuredTimeoutMs > 0
  ) {
    const msg = String(err.message || '').toLowerCase();
    if (err.isUserCancel === true || msg.includes('user abort') || msg.includes('client cancel')) {
      return false;
    }
    if (
      err.name === 'AbortError' ||
      err.code === 20 ||
      err.name === 'TimeoutError' ||
      err.isTimeout === true ||
      msg.includes('timed out') ||
      msg.includes('timeout') ||
      msg.includes('deadline exceeded')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates the parsed Gemini structured transcription output.
 */
function validateTranscriptResponse(parsed: any): {
  transcript: RawTranscriptSegment[];
  qualityScore: number;
  summary: TranscriptionSummary;
  detectedLanguage?: string;
  detectedLanguageTag?: string;
  keywordCandidates?: SemanticKeywordCandidate[];
} {
  if (!parsed || typeof parsed !== 'object') {
    throw new TranscriptionServiceError({
      message: 'Gemini transcription response is not a valid JSON object.',
      code: 'SCHEMA_VALIDATION_ERROR',
      isTransient: false,
      status: 500,
    });
  }

  if (!Array.isArray(parsed.transcript)) {
    throw new TranscriptionServiceError({
      message: 'Gemini transcription response missing transcript array.',
      code: 'SCHEMA_VALIDATION_ERROR',
      isTransient: false,
      status: 500,
    });
  }

  const validatedSegments: RawTranscriptSegment[] = [];
  for (let i = 0; i < parsed.transcript.length; i++) {
    const seg = parsed.transcript[i];
    if (!seg || typeof seg !== 'object') {
      throw new TranscriptionServiceError({
        message: `Transcript segment at index ${i} is not a valid object.`,
        code: 'SCHEMA_VALIDATION_ERROR',
        isTransient: false,
        status: 500,
      });
    }

    const speaker = typeof seg.speaker === 'string' && seg.speaker.trim().length > 0
      ? seg.speaker.trim()
      : `Speaker ${i + 1}`;
    const text = typeof seg.text === 'string' ? seg.text : '';

    const startTime = typeof seg.startTime === 'number' ? seg.startTime : Number(seg.startTime);
    const endTime = typeof seg.endTime === 'number' ? seg.endTime : Number(seg.endTime);

    if (isNaN(startTime) || !isFinite(startTime) || startTime < 0) {
      throw new TranscriptionServiceError({
        message: `Invalid startTime (${seg.startTime}) in segment index ${i}. Must be a non-negative finite number.`,
        code: 'SCHEMA_VALIDATION_ERROR',
        isTransient: false,
        status: 500,
      });
    }

    if (isNaN(endTime) || !isFinite(endTime) || endTime < startTime) {
      throw new TranscriptionServiceError({
        message: `Invalid endTime (${seg.endTime}) in segment index ${i}. Must be greater than or equal to startTime (${startTime}).`,
        code: 'SCHEMA_VALIDATION_ERROR',
        isTransient: false,
        status: 500,
      });
    }

    validatedSegments.push({
      speaker,
      text,
      startTime,
      endTime,
    });
  }

  let qualityScore = typeof parsed.qualityScore === 'number' ? parsed.qualityScore : Number(parsed.qualityScore);
  if (isNaN(qualityScore) || !isFinite(qualityScore)) {
    qualityScore = 0;
  } else {
    qualityScore = Math.max(0, Math.min(100, Math.round(qualityScore)));
  }

  const summaryRaw = parsed.summary && typeof parsed.summary === 'object' ? parsed.summary : {};
  const summary: TranscriptionSummary = {
    mainTopic: typeof summaryRaw.mainTopic === 'string' ? summaryRaw.mainTopic : '',
    keyPoints: Array.isArray(summaryRaw.keyPoints)
      ? summaryRaw.keyPoints.filter((k: any) => typeof k === 'string')
      : [],
    decisions: Array.isArray(summaryRaw.decisions)
      ? summaryRaw.decisions.filter((d: any) => typeof d === 'string')
      : [],
    actionItems: Array.isArray(summaryRaw.actionItems)
      ? summaryRaw.actionItems.filter((a: any) => typeof a === 'string')
      : [],
  };

  const rawDetectedLang =
    typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage.trim().length > 0
      ? parsed.detectedLanguage
      : typeof parsed.sourceLanguage === 'string' && parsed.sourceLanguage.trim().length > 0
        ? parsed.sourceLanguage
        : undefined;
  const { detectedLanguage, detectedLanguageTag } =
    resolveDetectedLanguageMetadata(rawDetectedLang);

  const keywordCandidates: SemanticKeywordCandidate[] = [];
  if (Array.isArray(parsed.keywordCandidates)) {
    const seen = new Set<string>();
    for (const raw of parsed.keywordCandidates) {
      if (raw && typeof raw === 'object' && typeof raw.keyword === 'string') {
        const trimmed = raw.keyword.trim();
        const lower = trimmed.toLowerCase();
        if (trimmed.length > 0 && !seen.has(lower)) {
          seen.add(lower);
          const category =
            typeof raw.category === 'string' && raw.category.trim().length > 0
              ? raw.category.trim().toLowerCase()
              : 'general';
          const relevance =
            typeof raw.relevanceScore === 'number' && Number.isFinite(raw.relevanceScore)
              ? Math.max(0, Math.min(1, raw.relevanceScore))
              : undefined;
          keywordCandidates.push({
            keyword: trimmed,
            category,
            ...(relevance !== undefined ? { relevanceScore: relevance } : {}),
          });
        }
      }
    }
  }

  return {
    transcript: validatedSegments,
    qualityScore,
    summary,
    detectedLanguage,
    ...(detectedLanguageTag ? { detectedLanguageTag } : {}),
    keywordCandidates,
  };
}

/**
 * Pure server-side execution function for Gemini audio transcription.
 */
export async function executeGeminiTranscription(
  options: GeminiTranscriptionOptions
): Promise<GeminiTranscriptionResult> {
  const {
    audioBuffer,
    mimeType,
    targetLanguage,
    geminiClient,
    maxInlineBytes = DEFAULT_MAX_INLINE_AUDIO_BYTES,
    maxFileBytes = DEFAULT_MAX_AUDIO_BYTES,
    model = DEFAULT_TRANSCRIPTION_MODEL,
    fileReadinessTimeoutMs = DEFAULT_FILE_READINESS_TIMEOUT_MS,
    fileReadinessPollIntervalMs = DEFAULT_FILE_READINESS_POLL_INTERVAL_MS,
    sleepFn = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    onCleanupDiagnostic,
  } = options;

  if (!audioBuffer || !Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw new TranscriptionServiceError({
      message: 'Audio buffer is required and must not be empty.',
      code: 'MISSING_AUDIO_DATA',
      isTransient: false,
      status: 400,
    });
  }

  // Reject audio exceeding maximum supported ceiling (100 MiB)
  if (audioBuffer.length > maxFileBytes) {
    throw new TranscriptionServiceError({
      message: `Audio payload size (${audioBuffer.length} bytes) exceeds maximum supported limit of ${maxFileBytes} bytes.`,
      code: 'AUDIO_EXCEEDS_FILE_LIMIT',
      isTransient: false,
      status: 400,
    });
  }

  // Dispatch determination: <= maxInlineBytes uses inlineData; > maxInlineBytes uses File API
  const isInline = audioBuffer.length <= maxInlineBytes;

  if (!isInline) {
    if (!geminiClient.files || typeof geminiClient.files.upload !== 'function') {
      const isConfiguredCap = audioBuffer.length <= DEFAULT_MAX_INLINE_AUDIO_BYTES;
      throw new TranscriptionServiceError({
        message: `Audio payload size (${audioBuffer.length} bytes) exceeds application operational inline limit of ${maxInlineBytes} bytes. Google AI File API is not available on the provided Gemini client. Truncation is strictly prohibited.`,
        code: isConfiguredCap ? 'AUDIO_EXCEEDS_INLINE_LIMIT' : 'FILE_API_UNAVAILABLE',
        isTransient: false,
        status: 400,
      });
    }
  }

  // Target language validation
  let languageInstruction: string;
  try {
    languageInstruction = buildTranscriptionLanguageInstruction(targetLanguage);
  } catch (langErr: any) {
    throw new TranscriptionServiceError({
      message: langErr?.message || 'Unsupported targetLanguage strategy.',
      code: 'INVALID_TARGET_LANGUAGE',
      isTransient: false,
      status: 400,
      originalError: langErr,
    });
  }

  // Audio MIME normalization
  const normalized = normalizeAudioMimeType(mimeType);
  const geminiMime = normalized.containerMime === 'audio/x-wav' ? 'audio/wav' : normalized.containerMime;

  if (!geminiMime || !geminiMime.startsWith('audio/')) {
    throw new TranscriptionServiceError({
      message: `Invalid audio MIME type: ${mimeType || 'unknown'}. Must be a valid audio format.`,
      code: 'INVALID_AUDIO_FORMAT',
      isTransient: false,
      status: 400,
    });
  }

  const promptText = `Provide a highly accurate, word-for-word, literal (verbatim) transcription of the entire audio.
                
TRANSCRIPTION REQUIREMENTS:
1. This MUST be a true, word-for-word verbatim transcription. Do NOT summarize, condense, paraphrase, or truncate any spoken words in the transcript segments.
2. Fully preserve all speaker changes, correct punctuation, and natural paragraph structures.
3. Keep disfluencies and spoken text intact to ensure a high-fidelity verbatim record.
4. Map the transcript to precise start and end timestamps (in seconds).
5. ${languageInstruction}

TRANSCRIPTION QUALITY SCORE:
Calculate a 'Transcription Quality Score' (0-100) based on:
- Audio clarity (30%)
- Speaker clarity (40%)
- Verbatim fidelity (30%)

EXECUTIVE SUMMARY RULES (Kept strictly separate):
- Provide a professional, concise executive summary of the discussion under the 'summary' property.
- This summary remains completely separate from the transcript and should not shorten or summarize the transcript text itself.

KEYWORD CANDIDATES (Semantic Extraction):
- Identify key domain, technical, project, organizational, or metric keyword candidates under 'keywordCandidates'.
- Each candidate has 'keyword' (string), 'category' (one of 'technical', 'project', 'organization', 'action', 'metric', 'topic'), and optional 'relevanceScore' (0.0 to 1.0).
- Do NOT provide occurrence counts, timestamps, or speaker distributions in keywordCandidates.

Format the output strictly as a JSON object containing:
- 'transcript' (array of {speaker, text, startTime, endTime})
- 'qualityScore' (number)
- 'summary' (object with mainTopic, keyPoints[], decisions[], actionItems[])
- 'detectedLanguage' (optional string indicating the primary spoken language detected in the audio, e.g. 'English', 'Hindi', 'Hinglish', 'Spanish')
- 'keywordCandidates' (optional array of {keyword, category, relevanceScore})`;

  const nowProvider = options.nowProvider ?? (() => Date.now());

  const generationConfig: any = {
    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
    responseMimeType: 'application/json',
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        transcript: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              speaker: { type: Type.STRING },
              text: { type: Type.STRING },
              startTime: { type: Type.NUMBER },
              endTime: { type: Type.NUMBER },
            },
            required: ['speaker', 'text', 'startTime', 'endTime'],
          },
        },
        qualityScore: {
          type: Type.NUMBER,
        },
        summary: {
          type: Type.OBJECT,
          properties: {
            mainTopic: { type: Type.STRING },
            keyPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
            decisions: { type: Type.ARRAY, items: { type: Type.STRING } },
            actionItems: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['mainTopic', 'keyPoints', 'decisions', 'actionItems'],
        },
        detectedLanguage: {
          type: Type.STRING,
        },
        keywordCandidates: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              keyword: { type: Type.STRING },
              category: { type: Type.STRING },
              relevanceScore: { type: Type.NUMBER },
            },
            required: ['keyword', 'category'],
          },
        },
      },
      required: ['transcript', 'qualityScore', 'summary'],
    },
  };

  if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
    generationConfig.httpOptions = {
      ...(generationConfig.httpOptions || {}),
      timeout: options.timeoutMs,
    };
  }

  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      throw new TranscriptionServiceError({
        message: 'Gemini transcription aborted before starting.',
        code: 'TRANSCRIPTION_ABORTED',
        isTransient: false,
        status: 409,
        originalError: createWorkerAbortError(options.abortSignal),
      });
    }
    generationConfig.abortSignal = options.abortSignal;
  }

  const startTime = nowProvider();
  let response: any;
  let fileCleanupDiagnostic: FileCleanupDiagnostic | undefined;

  if (isInline) {
    const base64Data = audioBuffer.toString('base64');
    try {
      response = await geminiClient.models.generateContent({
        model,
        contents: [
          {
            parts: [
              {
                inlineData: {
                  data: base64Data,
                  mimeType: geminiMime,
                },
              },
              {
                text: promptText,
              },
            ],
          },
        ],
        config: generationConfig,
      });
    } catch (genErr: any) {
      if (isAbortCancellation(genErr, options.abortSignal)) {
        throw new TranscriptionServiceError({
          message: `Gemini generation aborted by worker cancellation: ${genErr?.message || 'Aborted'}`,
          code: 'TRANSCRIPTION_ABORTED',
          isTransient: false,
          status: 409,
          originalError: genErr,
        });
      }
      const isTimeout = isGeminiInferenceTimeoutError(genErr, options.timeoutMs);
      const isTransient = isTimeout || isTransientTranscriptionError(genErr);
      const errorCode: TranscriptionErrorCode = isTimeout
        ? 'INFERENCE_TIMEOUT'
        : (isTransient ? 'GEMINI_TRANSIENT_ERROR' : 'GEMINI_PERMANENT_ERROR');
      const status = isTimeout ? 504 : (isTransient ? 503 : 500);

      throw new TranscriptionServiceError({
        message: isTimeout
          ? `Gemini generation timed out after ${options.timeoutMs}ms: ${genErr?.message || 'Inference timeout'}`
          : `Gemini generation call failed: ${genErr?.message || 'Unknown error'}`,
        code: errorCode,
        isTransient,
        status,
        originalError: genErr,
      });
    }
  } else {
    // Large audio path: Google AI File API
    // Coordinated state for race-safe late upload cleanup (at most once, never using aborted signal)
    const uploadCleanupState: {
      abandoned: boolean;
      resolvedFileName: string | null;
      cleanupStarted: boolean;
    } = {
      abandoned: false,
      resolvedFileName: null,
      cleanupStarted: false,
    };

    const runUploadCleanupOnce = async (fileName: string): Promise<void> => {
      if (!fileName || uploadCleanupState.cleanupStarted) return;
      if (!geminiClient.files || typeof geminiClient.files.delete !== 'function') return;
      uploadCleanupState.cleanupStarted = true;
      try {
        await geminiClient.files.delete({ name: fileName });
        fileCleanupDiagnostic = { fileId: fileName, success: true };
        onCleanupDiagnostic?.(fileCleanupDiagnostic);
      } catch (delErr: any) {
        const sanitizedErr = sanitizeErrorMessage(delErr?.message || 'Unknown deletion error');
        fileCleanupDiagnostic = { fileId: fileName, error: sanitizedErr, success: false };
        onCleanupDiagnostic?.(fileCleanupDiagnostic);
        // Crucial: do not rethrow or mask original error!
      }
    };

    let uploadedFile: any;
    try {
      const audioBlob = new globalThis.Blob([audioBuffer], { type: geminiMime });
      const uploadPromise = geminiClient.files!.upload({
        file: audioBlob,
        config: {
          mimeType: geminiMime,
          ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        },
      });

      // Attach coordinated post-settlement handler for late upload completion/rejection
      void uploadPromise.then(
        (res) => {
          if (res && typeof res === 'object' && typeof res.name === 'string' && res.name) {
            uploadCleanupState.resolvedFileName = res.name;
            if (uploadCleanupState.abandoned) {
              void runUploadCleanupOnce(res.name);
            }
          }
          return res;
        },
        () => undefined
      );

      uploadedFile = await raceWithAbort(uploadPromise, options.abortSignal, () => {
        uploadCleanupState.abandoned = true;
        if (uploadCleanupState.resolvedFileName) {
          void runUploadCleanupOnce(uploadCleanupState.resolvedFileName);
        }
      });
    } catch (uploadErr: any) {
      if (isAbortCancellation(uploadErr, options.abortSignal)) {
        throw new TranscriptionServiceError({
          message: `Google AI File API upload aborted by worker cancellation: ${uploadErr?.message || 'Aborted'}`,
          code: 'TRANSCRIPTION_ABORTED',
          isTransient: false,
          status: 409,
          originalError: uploadErr,
        });
      }
      const isTransient = isTransientTranscriptionError(uploadErr);
      throw new TranscriptionServiceError({
        message: `Google AI File API upload failed: ${uploadErr?.message || 'Unknown error'}`,
        code: isTransient ? 'GEMINI_TRANSIENT_ERROR' : 'FILE_API_UPLOAD_FAILED',
        isTransient,
        status: isTransient ? 503 : 500,
        originalError: uploadErr,
      });
    }

    if (
      !uploadedFile ||
      typeof uploadedFile !== 'object' ||
      !uploadedFile.name ||
      typeof uploadedFile.name !== 'string'
    ) {
      throw new TranscriptionServiceError({
        message: 'Google AI File API upload response missing required file name.',
        code: 'FILE_API_UPLOAD_FAILED',
        isTransient: false,
        status: 500,
      });
    }

    const uploadedFileName = uploadedFile.name;

    try {
      let currentFile = uploadedFile;
      let currentState = currentFile.state;
      const pollStart = Date.now();

      while (
        currentState === 'PROCESSING' ||
        currentState === FileState.PROCESSING
      ) {
        if (options.abortSignal?.aborted) {
          throw new TranscriptionServiceError({
            message: 'Gemini File API readiness polling aborted by worker cancellation.',
            code: 'TRANSCRIPTION_ABORTED',
            isTransient: false,
            status: 409,
            originalError: createWorkerAbortError(options.abortSignal),
          });
        }

        if (Date.now() - pollStart >= fileReadinessTimeoutMs) {
          throw new TranscriptionServiceError({
            message: `File API readiness polling timed out after ${fileReadinessTimeoutMs}ms for file "${uploadedFileName}".`,
            code: 'FILE_API_TIMEOUT',
            isTransient: true,
            status: 504,
          });
        }

        try {
          await raceWithAbort(sleepFn(fileReadinessPollIntervalMs), options.abortSignal);
        } catch (sleepErr: any) {
          if (isAbortCancellation(sleepErr, options.abortSignal)) {
            throw new TranscriptionServiceError({
              message: 'Gemini File API readiness sleep aborted by worker cancellation.',
              code: 'TRANSCRIPTION_ABORTED',
              isTransient: false,
              status: 409,
              originalError: sleepErr,
            });
          }
          throw sleepErr;
        }

        if (typeof geminiClient.files?.get !== 'function') {
          throw new TranscriptionServiceError({
            message: 'File API get method is not available on Gemini client for readiness polling.',
            code: 'FILE_API_UNAVAILABLE',
            isTransient: false,
            status: 500,
          });
        }

        try {
          currentFile = await geminiClient.files.get({
            name: uploadedFileName,
            ...(options.abortSignal ? { config: { abortSignal: options.abortSignal } } : {}),
          });
          currentState = currentFile?.state;
        } catch (getErr: any) {
          if (isAbortCancellation(getErr, options.abortSignal)) {
            throw new TranscriptionServiceError({
              message: `Gemini File API readiness check aborted by worker cancellation: ${getErr?.message || 'Aborted'}`,
              code: 'TRANSCRIPTION_ABORTED',
              isTransient: false,
              status: 409,
              originalError: getErr,
            });
          }
          const isTransient = isTransientTranscriptionError(getErr);
          throw new TranscriptionServiceError({
            message: `Failed to poll file readiness from File API: ${getErr?.message || 'Unknown error'}`,
            code: isTransient ? 'GEMINI_TRANSIENT_ERROR' : 'FILE_API_READINESS_FAILED',
            isTransient,
            status: isTransient ? 503 : 500,
            originalError: getErr,
          });
        }
      }

      if (currentState === 'FAILED' || currentState === FileState.FAILED) {
        const errorDetails = currentFile?.error?.message || currentFile?.error?.details || 'File processing failed';
        throw new TranscriptionServiceError({
          message: `Google AI File API processing failed for "${uploadedFileName}": ${sanitizeErrorMessage(errorDetails)}`,
          code: 'FILE_API_READINESS_FAILED',
          isTransient: false,
          status: 500,
        });
      }

      const fileUri = currentFile?.uri;
      if (!fileUri || typeof fileUri !== 'string') {
        throw new TranscriptionServiceError({
          message: `File API file "${uploadedFileName}" reached ACTIVE state but is missing a valid URI.`,
          code: 'FILE_API_READINESS_FAILED',
          isTransient: false,
          status: 500,
        });
      }

      // Calculate remaining inference budget after upload and readiness polling
      const elapsedMs = nowProvider() - startTime;
      const remainingInferenceTimeoutMs =
        typeof options.timeoutMs === 'number' && options.timeoutMs > 0
          ? options.timeoutMs - elapsedMs
          : undefined;

      if (remainingInferenceTimeoutMs !== undefined && remainingInferenceTimeoutMs <= 0) {
        throw new TranscriptionServiceError({
          message: `Inference timeout budget exhausted after ${elapsedMs}ms spent in upload and readiness polling (configured timeout was ${options.timeoutMs}ms).`,
          code: 'INFERENCE_TIMEOUT',
          isTransient: true,
          status: 504,
        });
      }

      const fileGenerationConfig = {
        ...generationConfig,
        ...(remainingInferenceTimeoutMs !== undefined && remainingInferenceTimeoutMs > 0
          ? {
              httpOptions: {
                ...(generationConfig.httpOptions || {}),
                timeout: remainingInferenceTimeoutMs,
              },
            }
          : {}),
      };

      try {
        response = await geminiClient.models.generateContent({
          model,
          contents: [
            {
              parts: [
                {
                  fileData: {
                    fileUri,
                    mimeType: currentFile.mimeType || geminiMime,
                  },
                },
                {
                  text: promptText,
                },
              ],
            },
          ],
          config: fileGenerationConfig,
        });
      } catch (genErr: any) {
        if (isAbortCancellation(genErr, options.abortSignal)) {
          throw new TranscriptionServiceError({
            message: `Gemini generation aborted by worker cancellation: ${genErr?.message || 'Aborted'}`,
            code: 'TRANSCRIPTION_ABORTED',
            isTransient: false,
            status: 409,
            originalError: genErr,
          });
        }
        const isTimeout = isGeminiInferenceTimeoutError(genErr, remainingInferenceTimeoutMs ?? options.timeoutMs);
        const isTransient = isTimeout || isTransientTranscriptionError(genErr);
        const errorCode: TranscriptionErrorCode = isTimeout
          ? 'INFERENCE_TIMEOUT'
          : (isTransient ? 'GEMINI_TRANSIENT_ERROR' : 'GEMINI_PERMANENT_ERROR');
        const status = isTimeout ? 504 : (isTransient ? 503 : 500);

        throw new TranscriptionServiceError({
          message: isTimeout
            ? `Gemini generation timed out after ${remainingInferenceTimeoutMs ?? options.timeoutMs}ms: ${genErr?.message || 'Inference timeout'}`
            : `Gemini generation call failed: ${genErr?.message || 'Unknown error'}`,
          code: errorCode,
          isTransient,
          status,
          originalError: genErr,
        });
      }
    } finally {
      await runUploadCleanupOnce(uploadedFileName);
    }
  }

  const durationMs = nowProvider() - startTime;
  const inputTokens = response?.usageMetadata?.promptTokenCount || 0;
  const outputTokens = response?.usageMetadata?.candidatesTokenCount || 0;

  const rawJsonText = response?.text;
  if (!rawJsonText || typeof rawJsonText !== 'string') {
    throw new TranscriptionServiceError({
      message: 'Gemini returned empty or non-text response content.',
      code: 'TRANSCRIPTION_PARSE_ERROR',
      isTransient: false,
      status: 500,
    });
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (parseErr: any) {
    throw new TranscriptionServiceError({
      message: `Failed to parse Gemini structured JSON response: ${parseErr?.message}`,
      code: 'TRANSCRIPTION_PARSE_ERROR',
      isTransient: false,
      status: 500,
      originalError: parseErr,
    });
  }

  const validated = validateTranscriptResponse(parsed);

  return {
    transcript: validated.transcript,
    qualityScore: validated.qualityScore,
    summary: validated.summary,
    detectedLanguage: validated.detectedLanguage,
    ...(validated.detectedLanguageTag
      ? { detectedLanguageTag: validated.detectedLanguageTag }
      : {}),
    keywordCandidates: validated.keywordCandidates,
    inputTokens,
    outputTokens,
    durationMs,
    modelUsed: model,
    ...(fileCleanupDiagnostic ? { fileCleanupDiagnostic } : {}),
  };
}

