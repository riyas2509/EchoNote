/**
 * EchoNote Monitored Source GCS Storage Adapter
 *
 * Phase 2, Step C.5A.2.2: Concrete Google Cloud Storage streaming adapter
 * for monitored-source audio ingestion.
 *
 * Guarantees:
 * 1. Streams audio data incrementally into GCS (via createWriteStream) without loading the entire payload into heap memory.
 * 2. Continuously hashes audio content (SHA-256) and validates actual size against maximum upload ceiling (100 MiB).
 * 3. Handles backpressure properly via stream.pipeline / async pipe coordination.
 * 4. Verifies written object generation and metadata immediately after write.
 * 5. Safely aborts write and deletes partial storage artifacts if a streaming error, size violation, or checksum mismatch occurs.
 * 6. Implements ServerAudioStorageAdapter interface required by the monitored-source ingestion bridge.
 */

import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  normalizeAudioMimeType,
  normalizeSha256Hex,
  type ResumableStorageAdapter,
  type TrustedStorageObjectMetadata,
} from './uploadSessionService.js';
import {
  MonitoredSourceError,
  StreamingHashingVerifier,
  toNodeReadableStream,
  type ServerAudioStorageAdapter,
} from './monitoredSourceService.js';

const pipelinePromise = promisify(pipeline);

// ============================================================================
// GCS Storage Interfaces (Dependency-Injected / Mockable)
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

export interface GcsWriteStreamOptions {
  resumable?: boolean;
  contentType?: string;
  preconditionOpts?: {
    ifGenerationMatch?: number | string;
    [key: string]: unknown;
  };
  metadata?: {
    contentType?: string;
    metadata?: Record<string, string>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface GcsFileLike {
  name: string;
  getMetadata(options?: { userProject?: string }): Promise<[GcsFileMetadataLike]>;
  createWriteStream(options?: GcsWriteStreamOptions): NodeJS.WritableStream;
  delete(options?: { ignoreNotFound?: boolean; [key: string]: unknown }): Promise<unknown>;
  setMetadata?(metadata: Record<string, unknown>): Promise<[GcsFileMetadataLike]>;
  getSignedUrl?(options: Record<string, unknown>): Promise<[string]>;
  createResumableUpload?(options?: Record<string, unknown>): Promise<[string]>;
  createReadStream?(options?: Record<string, unknown>): NodeJS.ReadableStream;
}

export interface GcsBucketLike {
  name: string;
  file(name: string, options?: { generation?: string | number; [key: string]: unknown }): GcsFileLike;
}

export interface GcsServerAudioStorageAdapterOptions {
  maxUploadBytes?: number;
}

// ============================================================================
// Concrete GCS Server Storage Adapter Implementation
// ============================================================================

function isValidGcsGeneration(gen: unknown): gen is string | number {
  return (
    (typeof gen === 'string' && gen.trim().length > 0) ||
    (typeof gen === 'number' && Number.isFinite(gen) && gen > 0)
  );
}

async function safeGenerationMatchedCleanup(
  file: GcsFileLike,
  params: {
    writerId?: string;
    recordingId?: string;
    lifecycleId?: string;
    capturedGeneration?: string | number | null;
  }
): Promise<void> {
  if (typeof file.delete !== 'function' || typeof file.getMetadata !== 'function') {
    return;
  }
  const expectedWriterId = typeof params.writerId === 'string' ? params.writerId.trim() : '';
  const expectedRecordingId = typeof params.recordingId === 'string' ? params.recordingId.trim() : '';
  const expectedLifecycleId = typeof params.lifecycleId === 'string' ? params.lifecycleId.trim() : '';
  if (!expectedWriterId || !expectedRecordingId || !expectedLifecycleId) {
    return;
  }
  if (!isValidGcsGeneration(params.capturedGeneration)) {
    return;
  }
  try {
    const [meta] = await file.getMetadata();
    if (!meta || !isValidGcsGeneration(meta.generation)) {
      return;
    }
    if (String(meta.generation) !== String(params.capturedGeneration)) {
      return;
    }
    const customMeta = meta.metadata || {};
    if (customMeta.writerId !== expectedWriterId) {
      return;
    }
    if (customMeta.recordingId !== expectedRecordingId) {
      return;
    }
    if (customMeta.lifecycleId !== expectedLifecycleId) {
      return;
    }
    await file.delete({
      ignoreNotFound: true,
      ifGenerationMatch: params.capturedGeneration,
    });
  } catch {
    // Ignore secondary cleanup errors (e.g., 404 or 412 precondition failed)
  }
}

export function createGcsServerAudioStorageAdapter(
  bucket: GcsBucketLike,
  options?: GcsServerAudioStorageAdapterOptions
): ServerAudioStorageAdapter & { bucket: GcsBucketLike } {
  if (!bucket || typeof bucket.file !== 'function') {
    throw new MonitoredSourceError(
      'UPLOAD_FAILED',
      '[GCS Storage Adapter]: A valid GcsBucketLike reference is required.'
    );
  }

  const defaultMaxBytes = options?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;

  return {
    bucket,

    async writeAudioStream(params: {
      storagePath: string;
      stream: NodeJS.ReadableStream | AsyncIterable<Uint8Array | Buffer>;
      contentType: string;
      expectedSize?: number;
      expectedSha256?: string;
      maxBytes?: number;
      heartbeat?: (bytesProcessed: number) => Promise<void>;
      heartbeatIntervalBytes?: number;
      writerId?: string;
      recordingId?: string;
      lifecycleId?: string;
    }): Promise<{
      generation: string | number;
      storagePath: string;
      size: number;
      sha256: string;
    }> {
      const cleanPath = (params.storagePath || '').trim();
      if (!cleanPath) {
        throw new MonitoredSourceError('UPLOAD_FAILED', 'storagePath must be a non-empty string.');
      }
      if (cleanPath.includes('..') || cleanPath.startsWith('/') || cleanPath.startsWith('\\')) {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `storagePath "${params.storagePath}" contains invalid traversal or leading slashes.`
        );
      }

      const normalizedContentType = normalizeAudioMimeType(params.contentType);
      const ceiling = params.maxBytes ?? defaultMaxBytes;
      const expectedWriterId = typeof params.writerId === 'string' ? params.writerId.trim() : '';
      const expectedRecordingId = typeof params.recordingId === 'string' ? params.recordingId.trim() : '';
      const expectedLifecycleId = typeof params.lifecycleId === 'string' ? params.lifecycleId.trim() : '';
      if (!expectedWriterId || !expectedRecordingId || !expectedLifecycleId) {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          'writerId, recordingId, and lifecycleId are required before starting GCS write stream.'
        );
      }
      const file = bucket.file(cleanPath);

      const nodeStream = toNodeReadableStream(params.stream);
      const verifier = new StreamingHashingVerifier(
        ceiling,
        params.heartbeat,
        params.heartbeatIntervalBytes
      );

      const writeStream = file.createWriteStream({
        resumable: false,
        contentType: normalizedContentType,
        preconditionOpts: {
          ifGenerationMatch: 0,
        },
        metadata: {
          contentType: normalizedContentType,
          metadata: {
            ...(params.expectedSha256 ? { expectedSha256: params.expectedSha256 } : {}),
            writerId: expectedWriterId,
            recordingId: expectedRecordingId,
            lifecycleId: expectedLifecycleId,
          },
        },
      });

      const readAttemptCapturedGeneration = (): string | number | null => {
        const streamGen = (writeStream as any)?.metadata?.generation;
        if (isValidGcsGeneration(streamGen)) return streamGen;
        const fileGen = (file as any)?.metadata?.generation;
        if (isValidGcsGeneration(fileGen)) return fileGen;
        return null;
      };

      try {
        await pipelinePromise(nodeStream, verifier, writeStream);
      } catch (err: any) {
        // Safe cleanup of partial/corrupted upload, UNLESS lease was lost to another worker
        const isLeaseConflict =
          (err as any)?.code === 'LEASE_CONFLICT' ||
          (err instanceof MonitoredSourceError && (err as any).code === 'LEASE_CONFLICT');
        if (!isLeaseConflict) {
          await safeGenerationMatchedCleanup(file, {
            writerId: expectedWriterId,
            recordingId: expectedRecordingId,
            lifecycleId: expectedLifecycleId,
            capturedGeneration: readAttemptCapturedGeneration(),
          });
        }

        if (err instanceof MonitoredSourceError) {
          throw err;
        }
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `GCS audio streaming write failed: ${err?.message || err}`,
          err
        );
      }

      // Validate non-empty file
      if (verifier.bytesProcessed === 0) {
        await safeGenerationMatchedCleanup(file, {
          writerId: expectedWriterId,
          recordingId: expectedRecordingId,
          lifecycleId: expectedLifecycleId,
          capturedGeneration: readAttemptCapturedGeneration(),
        });
        throw new MonitoredSourceError('EMPTY_FILE', 'Audio stream is empty (0 bytes).');
      }

      // Validate expected byte size if specified
      if (
        params.expectedSize !== undefined &&
        params.expectedSize > 0 &&
        verifier.bytesProcessed !== params.expectedSize
      ) {
        await safeGenerationMatchedCleanup(file, {
          writerId: expectedWriterId,
          recordingId: expectedRecordingId,
          lifecycleId: expectedLifecycleId,
          capturedGeneration: readAttemptCapturedGeneration(),
        });
        throw new MonitoredSourceError(
          'SIZE_MISMATCH',
          `Streamed audio size (${verifier.bytesProcessed} bytes) did not match expected size (${params.expectedSize} bytes).`
        );
      }

      const calculatedSha256 = verifier.getSha256();

      // Validate expected SHA-256 if specified
      if (params.expectedSha256) {
        const normalizedExpected = normalizeSha256Hex(params.expectedSha256);
        if (calculatedSha256 !== normalizedExpected) {
          await safeGenerationMatchedCleanup(file, {
            writerId: expectedWriterId,
            recordingId: expectedRecordingId,
            lifecycleId: expectedLifecycleId,
            capturedGeneration: readAttemptCapturedGeneration(),
          });
          throw new MonitoredSourceError(
            'CHECKSUM_MISMATCH',
            `Calculated SHA-256 "${calculatedSha256}" does not match expected "${normalizedExpected}".`
          );
        }
      }

      // Query written object metadata to verify exact ownership, name, size, and generation
      if (typeof file.getMetadata !== 'function') {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `Storage file "${cleanPath}" lacks required getMetadata() verification.`
        );
      }
      const [meta] = await file.getMetadata();
      if (!meta || typeof meta.name !== 'string' || meta.name !== cleanPath) {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `GCS object name "${meta?.name}" does not match expected "${cleanPath}".`
        );
      }
      if (!isValidGcsGeneration(meta.generation)) {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `GCS object "${cleanPath}" is missing authoritative generation metadata after stream write.`
        );
      }
      const reportedSize = Number(meta.size);
      if (!Number.isFinite(reportedSize) || reportedSize !== verifier.bytesProcessed) {
        throw new MonitoredSourceError(
          'SIZE_MISMATCH',
          `GCS object "${cleanPath}" size (${meta.size}) does not match streamed bytes (${verifier.bytesProcessed}).`
        );
      }
      const customMeta = meta.metadata || {};
      if (
        customMeta.writerId !== expectedWriterId ||
        customMeta.recordingId !== expectedRecordingId ||
        customMeta.lifecycleId !== expectedLifecycleId
      ) {
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `GCS object "${cleanPath}" ownership metadata does not match expected writer/recording/lifecycle.`
        );
      }
      const generation: string | number = meta.generation;

      return {
        generation,
        storagePath: cleanPath,
        size: verifier.bytesProcessed,
        sha256: calculatedSha256,
      };
    },

    /**
     * Retired buffered compatibility method (no production callers; production uses `writeAudioStream`).
     * Unconditionally fails closed because buffered calls cannot independently establish
     * an authoritative Firestore active-writer registration.
     */
    async writeAudio(_params: {
      storagePath: string;
      content: Buffer;
      contentType: string;
      size: number;
      sha256: string;
      writerId?: string;
      recordingId?: string;
      lifecycleId?: string;
    }): Promise<{ generation: string | number; storagePath: string }> {
      throw new MonitoredSourceError(
        'UPLOAD_FAILED',
        'writeAudio() is retired and fails closed; use writeAudioStream() with a transactionally registered active writer.'
      );
    },

    async getTrustedObjectMetadata(storagePath: string): Promise<TrustedStorageObjectMetadata | null> {
      const cleanPath = (storagePath || '').trim();
      if (!cleanPath) return null;

      try {
        const file = bucket.file(cleanPath);
        if (typeof file.getMetadata !== 'function') {
          throw new MonitoredSourceError(
            'UPLOAD_FAILED',
            `Storage file "${cleanPath}" lacks required getMetadata() support.`
          );
        }
        const [meta] = await file.getMetadata();
        if (!meta) return null;

        if (!isValidGcsGeneration(meta.generation)) {
          throw new MonitoredSourceError(
            'UPLOAD_FAILED',
            `GCS object "${cleanPath}" is missing authoritative generation metadata.`
          );
        }

        const sizeNum =
          typeof meta.size === 'string'
            ? parseInt(meta.size, 10)
            : Number(meta.size ?? 0);

        const customSha256 =
          (meta.metadata && typeof meta.metadata === 'object' && meta.metadata.expectedSha256) ||
          (meta.metadata && typeof meta.metadata === 'object' && (meta.metadata as any).sha256) ||
          null;

        return {
          exists: true,
          storagePath: cleanPath,
          size: sizeNum,
          contentType: meta.contentType ?? 'application/octet-stream',
          generation: meta.generation,
          sha256: customSha256,
        };
      } catch (err: any) {
        if (err instanceof MonitoredSourceError) {
          throw err;
        }
        const status = Number(err?.code ?? err?.status ?? err?.statusCode);
        const msg = String(err?.message || '').toLowerCase();
        if (
          status === 404 ||
          msg.includes('not found') ||
          msg.includes('no such object')
        ) {
          return null;
        }
        throw new MonitoredSourceError(
          'UPLOAD_FAILED',
          `Failed to read metadata for storage path "${storagePath}": ${err?.message || err}`,
          err
        );
      }
    },

    async computeObjectSha256(storagePath: string): Promise<string | null> {
      const meta = await this.getTrustedObjectMetadata(storagePath);
      if (!meta || !meta.exists) return null;
      if (meta.sha256) return meta.sha256;

      const file = bucket.file(storagePath);
      if (typeof file.createReadStream === 'function') {
        const hash = crypto.createHash('sha256');
        const readStream = file.createReadStream();
        await new Promise<void>((resolve, reject) => {
          readStream.on('data', (chunk: Buffer) => hash.update(chunk));
          readStream.on('end', () => resolve());
          readStream.on('error', reject);
        });
        return hash.digest('hex');
      }
      return null;
    },

    async createResumableUploadUrl(params: {
      storagePath: string;
      expectedMimeType: string;
      expectedFileSize: number;
      expiresAt: string;
      origin?: string;
    }): Promise<{ uploadUrl: string }> {
      const cleanPath = (params.storagePath || '').trim();
      if (!cleanPath) {
        const err = new MonitoredSourceError('UPLOAD_FAILED', 'storagePath must be a non-empty string.');
        (err as any).confirmedUnissued = true;
        throw err;
      }
      const file = bucket.file(cleanPath);

      if (typeof file.createResumableUpload !== 'function') {
        const err = new MonitoredSourceError(
          'UPLOAD_FAILED',
          'Storage adapter does not support genuine GCS resumable upload session initiation.'
        );
        (err as any).confirmedUnissued = true;
        throw err;
      }

      try {
        const [uploadUrl] = await file.createResumableUpload({
          ...(params.origin ? { origin: params.origin } : {}),
          metadata: {
            contentType: params.expectedMimeType,
          },
          preconditionOpts: {
            ifGenerationMatch: 0,
          },
        });
        if (!uploadUrl || typeof uploadUrl !== 'string') {
          throw new Error('Empty resumable upload session URI returned by GCS.');
        }
        return { uploadUrl };
      } catch (err: any) {
        const wrapped = new MonitoredSourceError(
          'UPLOAD_FAILED',
          `Failed to initiate GCS resumable upload session: ${err?.message || err}`,
          err
        );
        if (err?.confirmedUnissued === true) {
          (wrapped as any).confirmedUnissued = true;
        }
        throw wrapped;
      }
    },

    async cancelResumableUploadUrl(uploadUrl: string): Promise<{
      httpStatus: number;
      postCancelUploadStatus?: number | null;
    }> {
      const cleanUri = (uploadUrl || '').trim();
      if (!cleanUri) {
        throw new MonitoredSourceError('UPLOAD_FAILED', 'Resumable upload session URI is required for cancellation.');
      }
      const delResp = await fetch(cleanUri, {
        method: 'DELETE',
        headers: { 'Content-Length': '0' },
      });
      if (delResp.status !== 499) {
        return { httpStatus: delResp.status, postCancelUploadStatus: null };
      }
      const probeResp = await fetch(cleanUri, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '1',
          'Content-Range': 'bytes 0-0/1',
        },
        body: new Uint8Array([0]),
      });
      return {
        httpStatus: delResp.status,
        postCancelUploadStatus: probeResp.status,
      };
    },

    async deleteObject(
      storagePath: string,
      deleteOptions?: { ifGenerationMatch?: string | number }
    ): Promise<void> {
      const cleanPath = (storagePath || '').trim();
      if (!cleanPath) return;
      const file = bucket.file(cleanPath);
      if (typeof file.delete === 'function') {
        const gcsDeleteOpts: Record<string, unknown> = { ignoreNotFound: true };
        if (deleteOptions?.ifGenerationMatch !== undefined) {
          gcsDeleteOpts.ifGenerationMatch = deleteOptions.ifGenerationMatch;
          await file.delete(gcsDeleteOpts);
          return;
        }
        await file.delete(gcsDeleteOpts).catch(() => {});
      }
    },
  };
}
