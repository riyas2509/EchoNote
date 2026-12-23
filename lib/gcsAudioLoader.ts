/**
 * EchoNote Production-Capable GCS Audio Loader Adapter
 *
 * Phase 2, Step 2.2.4B.2: Concrete GCS audio-loader adapter for the
 * transcription ingestion processor.
 *
 * Guarantees:
 * 1. Accepts canonical recording reference and loads ONLY its server-authorized GCS object.
 * 2. Uses canonical bucket and object path from trusted recording metadata; rejects client-supplied paths.
 * 3. Pins reads to expected object generation; rejects replaces or generation mismatches.
 * 4. Retrieves and verifies trusted GCS metadata (generation, size, MIME, SHA-256) BEFORE downloading.
 * 5. Compares retrieved metadata against canonical recording metadata and rejects mismatches.
 * 6. Enforces strict 100 MB upload limit (DEFAULT_MAX_UPLOAD_BYTES); rejects missing, invalid, zero-length, or oversized objects.
 * 7. Returns audio buffer and verified metadata in the exact shape required by IngestionProcessor (LoadedAudioPayload).
 * 8. Classifies failures clearly (missing, generation, size, MIME, checksum, invalid meta, transient vs. permanent).
 * 9. Avoids logging audio bytes, signed URLs, credentials, or sensitive object contents.
 * 10. Strictly fails closed; never falls back to another generation or guessed path.
 */

import crypto from 'node:crypto';
import type { AudioToTextRecord } from '../types.js';
import { normalizeAudioMimeType } from './audioUtils.js';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  normalizeSha256Hex,
} from './uploadSessionService.js';
import type {
  AudioLoaderStorageAdapter,
  LoadedAudioPayload,
} from './transcriptionIngestionProcessor.js';

// ============================================================================
// Types and Error Classification
// ============================================================================

export type GcsAudioLoaderErrorCode =
  | 'MISSING_OBJECT'
  | 'GENERATION_MISMATCH'
  | 'SIZE_MISMATCH'
  | 'OBJECT_EMPTY'
  | 'OBJECT_TOO_LARGE'
  | 'MIME_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'INVALID_STORAGE_METADATA'
  | 'TRANSIENT_STORAGE_ERROR'
  | 'STORAGE_PERMISSION_DENIED'
  | 'STORAGE_CONFIGURATION_ERROR';

export class GcsAudioLoaderError extends Error {
  readonly code: GcsAudioLoaderErrorCode;
  readonly isRetryable: boolean;
  readonly status?: number;
  readonly details?: unknown;

  constructor(options: {
    code: GcsAudioLoaderErrorCode;
    message: string;
    isRetryable: boolean;
    status?: number;
    details?: unknown;
  }) {
    super(options.message);
    this.name = 'GcsAudioLoaderError';
    this.code = options.code;
    this.isRetryable = options.isRetryable;
    this.status = options.status;
    this.details = options.details;
    Object.setPrototypeOf(this, GcsAudioLoaderError.prototype);
  }
}

export function classifyGcsError(err: unknown, storagePath: string): GcsAudioLoaderError {
  if (err instanceof GcsAudioLoaderError) {
    return err;
  }

  const anyErr = err as Record<string, any> | undefined;
  const status = Number(anyErr?.code ?? anyErr?.status ?? anyErr?.statusCode);
  const msg = anyErr?.message ? String(anyErr.message) : 'Unknown storage error';
  const errCodeStr = String(anyErr?.code || '');

  // 404: Not Found
  if (
    status === 404 ||
    msg.toLowerCase().includes('not found') ||
    msg.toLowerCase().includes('no such object')
  ) {
    return new GcsAudioLoaderError({
      code: 'MISSING_OBJECT',
      message: `Audio object not found in GCS at path: ${storagePath}`,
      isRetryable: false,
      status: 404,
      details: err,
    });
  }

  // 401 / 403: Unauthorized / Forbidden
  if (
    status === 401 ||
    status === 403 ||
    msg.toLowerCase().includes('permission denied') ||
    msg.toLowerCase().includes('access denied')
  ) {
    return new GcsAudioLoaderError({
      code: 'STORAGE_PERMISSION_DENIED',
      message: `Storage permission denied accessing path: ${storagePath}`,
      isRetryable: false,
      status: status || 403,
      details: err,
    });
  }

  // Transient rate limit / connection / unavailable errors
  const isTransient =
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    errCodeStr === 'ECONNRESET' ||
    errCodeStr === 'ETIMEDOUT' ||
    errCodeStr === 'EAI_AGAIN' ||
    errCodeStr === 'ENOTFOUND' ||
    msg.toLowerCase().includes('service unavailable') ||
    msg.toLowerCase().includes('rate limit') ||
    msg.toLowerCase().includes('timeout') ||
    msg.toLowerCase().includes('connection reset');

  if (isTransient) {
    return new GcsAudioLoaderError({
      code: 'TRANSIENT_STORAGE_ERROR',
      message: `Transient GCS error accessing path "${storagePath}": ${msg}`,
      isRetryable: true,
      status: status || 503,
      details: err,
    });
  }

  // Permanent configuration or unknown failure
  return new GcsAudioLoaderError({
    code: 'STORAGE_CONFIGURATION_ERROR',
    message: `Permanent GCS error accessing path "${storagePath}": ${msg}`,
    isRetryable: false,
    status: status || 500,
    details: err,
  });
}

// ============================================================================
// Storage Interfaces (Dependency-Injected / Mockable)
// ============================================================================

export interface GcsFileMetadataLike {
  name?: string;
  bucket?: string;
  generation?: string | number;
  metageneration?: string | number;
  contentType?: string;
  size?: number | string;
  timeCreated?: string;
  updated?: string;
  md5Hash?: string;
  crc32c?: string;
  metadata?: Record<string, string>;
  [key: string]: unknown;
}

export interface GcsFileLike {
  name: string;
  getMetadata(options?: { userProject?: string; timeout?: number }): Promise<[GcsFileMetadataLike]>;
  download(options?: {
    generation?: string | number;
    timeout?: number;
    [key: string]: unknown;
  }): Promise<[Buffer]>;
}

export interface GcsBucketLike {
  name: string;
  file(name: string, options?: { generation?: string | number; [key: string]: unknown }): GcsFileLike;
}

export interface GcsStorageLike {
  bucket(name?: string): GcsBucketLike;
}

export interface GcsAudioLoaderOptions {
  storage?: GcsStorageLike;
  bucket?: GcsBucketLike;
  bucketName?: string;
  maxUploadBytes?: number;
  /** Optional HTTP request timeout (ms) supported by @google-cloud/storage getMetadata/download */
  timeoutMs?: number;
  recordingResolver?: (storagePath: string) => Promise<AudioToTextRecord | null>;
}

export interface GcsAudioLoader extends AudioLoaderStorageAdapter {
  loadAudio(storagePathOrRecording: string | AudioToTextRecord): Promise<LoadedAudioPayload | null>;
  loadAudioForRecording(recording: AudioToTextRecord): Promise<LoadedAudioPayload>;
}

// ============================================================================
// Core Validation Helpers
// ============================================================================

export function validateStoragePath(path: unknown): string {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: 'Storage path must be a non-empty string.',
      isRetryable: false,
    });
  }
  const normalized = path.trim();
  if (normalized.includes('..') || normalized.startsWith('/') || normalized.startsWith('\\')) {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: `Storage path "${path}" contains illegal path traversal or leading slash.`,
      isRetryable: false,
    });
  }
  return normalized;
}

export function validateStorageGeneration(generation: unknown): string {
  if (generation === undefined || generation === null) {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: 'Canonical recording storageGeneration is required for generation pinning.',
      isRetryable: false,
    });
  }

  if (typeof generation === 'number') {
    if (!Number.isInteger(generation) || generation <= 0 || !Number.isFinite(generation)) {
      throw new GcsAudioLoaderError({
        code: 'INVALID_STORAGE_METADATA',
        message: `Canonical recording storageGeneration must be a positive integer, received: ${generation}.`,
        isRetryable: false,
      });
    }
    return String(generation);
  }

  if (typeof generation === 'string') {
    const trimmed = generation.trim();
    if (trimmed.length === 0 || !/^[1-9]\d*$/.test(trimmed)) {
      throw new GcsAudioLoaderError({
        code: 'INVALID_STORAGE_METADATA',
        message: `Canonical recording storageGeneration must be a valid positive numeric string, received: "${generation}".`,
        isRetryable: false,
      });
    }
    return trimmed;
  }

  throw new GcsAudioLoaderError({
    code: 'INVALID_STORAGE_METADATA',
    message: `Canonical recording storageGeneration has unsupported type: ${typeof generation}.`,
    isRetryable: false,
  });
}

export function validateCanonicalSha256(contentHash: unknown): string {
  if (contentHash === undefined || contentHash === null) {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: 'Canonical recording contentHash (SHA-256) is required.',
      isRetryable: false,
    });
  }

  if (typeof contentHash !== 'string') {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: `Canonical recording contentHash must be a string, received: ${typeof contentHash}.`,
      isRetryable: false,
    });
  }

  const trimmed = contentHash.trim();
  if (trimmed.length === 0) {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: 'Canonical recording contentHash cannot be empty.',
      isRetryable: false,
    });
  }

  try {
    return normalizeSha256Hex(trimmed);
  } catch (err: unknown) {
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: `Canonical recording contentHash is malformed: ${(err as any)?.message || err}`,
      isRetryable: false,
    });
  }
}

// ============================================================================
// Factory Implementation
// ============================================================================

export function createGcsAudioLoader(options?: GcsAudioLoaderOptions): GcsAudioLoader {
  const maxBytes = options?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const requestTimeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : undefined;

  function resolveBucket(): GcsBucketLike {
    if (options?.bucket) {
      return options.bucket;
    }
    if (options?.storage) {
      const bName = options.bucketName;
      return options.storage.bucket(bName);
    }
    throw new GcsAudioLoaderError({
      code: 'STORAGE_CONFIGURATION_ERROR',
      message: 'GCS storage bucket is not configured or injected.',
      isRetryable: false,
    });
  }

  async function loadAudioForRecording(recording: AudioToTextRecord): Promise<LoadedAudioPayload> {
    if (!recording || typeof recording !== 'object') {
      throw new GcsAudioLoaderError({
        code: 'INVALID_STORAGE_METADATA',
        message: 'Canonical recording reference must be a valid object.',
        isRetryable: false,
      });
    }

    const storagePath = validateStoragePath(
      recording.storagePath || (recording as any).storageUrl
    );

    // 1. Mandatory canonical storageGeneration validation BEFORE constructing or accessing GCS file reference
    const canonicalGeneration = validateStorageGeneration(recording.storageGeneration);

    // 2. Mandatory canonical SHA-256 contentHash validation BEFORE any download
    const canonicalSha256 = validateCanonicalSha256(recording.contentHash);

    const bucket = resolveBucket();

    // 3. Pin generation directly on the GCS file reference - NEVER unpinned
    const fileRef = bucket.file(storagePath, { generation: canonicalGeneration });

    // 4. Retrieve metadata BEFORE downloading audio
    let meta: GcsFileMetadataLike;
    try {
      const [m] = await (requestTimeoutMs
        ? fileRef.getMetadata({ timeout: requestTimeoutMs })
        : fileRef.getMetadata());
      meta = m;
    } catch (err: unknown) {
      throw classifyGcsError(err, storagePath);
    }

    // 5. Generation verification against returned metadata
    const actualGenStr = meta.generation !== undefined && meta.generation !== null ? String(meta.generation) : '';
    if (actualGenStr !== canonicalGeneration) {
      throw new GcsAudioLoaderError({
        code: 'GENERATION_MISMATCH',
        message: `GCS object generation "${actualGenStr}" does not match expected canonical generation "${canonicalGeneration}".`,
        isRetryable: false,
        details: { actualGeneration: meta.generation, expectedGeneration: canonicalGeneration },
      });
    }

    // 6. Size validation
    const metaSize = Number(meta.size);
    if (isNaN(metaSize) || metaSize <= 0) {
      throw new GcsAudioLoaderError({
        code: 'OBJECT_EMPTY',
        message: `GCS audio object at "${storagePath}" is empty (size=${meta.size}).`,
        isRetryable: false,
      });
    }

    if (metaSize > maxBytes) {
      throw new GcsAudioLoaderError({
        code: 'OBJECT_TOO_LARGE',
        message: `GCS audio object at "${storagePath}" (${metaSize} bytes) exceeds maximum upload cap of ${maxBytes} bytes.`,
        isRetryable: false,
        details: { size: metaSize, maxBytes },
      });
    }

    if (
      recording.fileSize !== undefined &&
      recording.fileSize !== null &&
      recording.fileSize > 0 &&
      metaSize !== recording.fileSize
    ) {
      throw new GcsAudioLoaderError({
        code: 'SIZE_MISMATCH',
        message: `GCS object size (${metaSize} bytes) does not match canonical recording fileSize (${recording.fileSize} bytes).`,
        isRetryable: false,
        details: { actualSize: metaSize, expectedSize: recording.fileSize },
      });
    }

    // 7. MIME validation
    const gcsContentType = meta.contentType || '';
    const normalizedActualMime = normalizeAudioMimeType(gcsContentType, recording.fileName);
    if (recording.mimeType) {
      const normalizedExpectedMime = normalizeAudioMimeType(recording.mimeType, recording.fileName);
      if (
        normalizedActualMime.containerMime !== normalizedExpectedMime.containerMime &&
        gcsContentType !== recording.mimeType
      ) {
        throw new GcsAudioLoaderError({
          code: 'MIME_MISMATCH',
          message: `GCS object MIME type "${gcsContentType}" does not match canonical recording MIME "${recording.mimeType}".`,
          isRetryable: false,
          details: { actualMime: gcsContentType, expectedMime: recording.mimeType },
        });
      }
    }

    // 8. Custom metadata checksum check if present (early sanity check)
    const gcsMetaSha = meta.metadata?.sha256 || meta.metadata?.contentHash;
    if (gcsMetaSha) {
      const normalizedGcsMetaSha = normalizeSha256Hex(gcsMetaSha);
      if (normalizedGcsMetaSha !== canonicalSha256) {
        throw new GcsAudioLoaderError({
          code: 'CHECKSUM_MISMATCH',
          message: `GCS object custom metadata SHA-256 "${normalizedGcsMetaSha}" does not match canonical contentHash "${canonicalSha256}".`,
          isRetryable: false,
        });
      }
    }

    // 9. Download audio bytes (strictly pinned to canonical generation)
    let buffer: Buffer;
    try {
      const [downloaded] = await fileRef.download({
        generation: canonicalGeneration,
        ...(requestTimeoutMs ? { timeout: requestTimeoutMs } : {}),
      });
      buffer = downloaded;
    } catch (err: unknown) {
      throw classifyGcsError(err, storagePath);
    }

    // 10. Post-download buffer integrity checks
    if (!buffer || buffer.length === 0) {
      throw new GcsAudioLoaderError({
        code: 'OBJECT_EMPTY',
        message: `Downloaded audio buffer from "${storagePath}" is empty.`,
        isRetryable: false,
      });
    }

    if (buffer.length !== metaSize) {
      throw new GcsAudioLoaderError({
        code: 'SIZE_MISMATCH',
        message: `Downloaded audio buffer length (${buffer.length} bytes) does not match GCS metadata size (${metaSize} bytes).`,
        isRetryable: false,
      });
    }

    if (buffer.length > maxBytes) {
      throw new GcsAudioLoaderError({
        code: 'OBJECT_TOO_LARGE',
        message: `Downloaded audio buffer length (${buffer.length} bytes) exceeds maximum limit (${maxBytes} bytes).`,
        isRetryable: false,
      });
    }

    // 11. Compute and verify SHA-256 from downloaded bytes (mandatory verification)
    const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    if (actualSha256 !== canonicalSha256) {
      throw new GcsAudioLoaderError({
        code: 'CHECKSUM_MISMATCH',
        message: `Audio buffer SHA-256 (${actualSha256}) does not match expected canonical contentHash (${canonicalSha256}).`,
        isRetryable: false,
        details: { actualSha256, expectedSha256: canonicalSha256 },
      });
    }

    return {
      buffer,
      normalizedMimeType: normalizedActualMime.containerMime,
      storagePath,
      generation: canonicalGeneration,
      size: buffer.length,
      sha256: actualSha256,
    };
  }

  async function loadAudio(
    storagePathOrRecording: string | AudioToTextRecord
  ): Promise<LoadedAudioPayload | null> {
    if (typeof storagePathOrRecording === 'object' && storagePathOrRecording !== null) {
      return loadAudioForRecording(storagePathOrRecording);
    }

    const storagePath = validateStoragePath(storagePathOrRecording);

    if (options?.recordingResolver) {
      let rec: AudioToTextRecord | null = null;
      try {
        rec = await options.recordingResolver(storagePath);
      } catch (err: unknown) {
        throw classifyGcsError(err, storagePath);
      }

      if (rec) {
        try {
          return await loadAudioForRecording(rec);
        } catch (err: unknown) {
          if (err instanceof GcsAudioLoaderError && err.code === 'MISSING_OBJECT') {
            return null;
          }
          throw err;
        }
      }
    }

    // Unpinned loading without canonical recording metadata is strictly prohibited
    throw new GcsAudioLoaderError({
      code: 'INVALID_STORAGE_METADATA',
      message: `Cannot load audio for path "${storagePath}": canonical recording metadata with pinned storageGeneration and contentHash is required. Unpinned fallback is prohibited.`,
      isRetryable: false,
    });
  }

  return {
    loadAudio,
    loadAudioForRecording,
  };
}

