import type {
  AudioToTextRecord,
  TranscriptChunkDocument,
  TranscriptSegment,
  TranscriptStorageMode,
  TranscriptValidationError,
  TranscriptVersionMetadata,
  TranslationSegment,
  VersionedTranscriptSegment,
} from '../types';

export const MAX_SEGMENTS_PER_CHUNK = 200;
export const MAX_CHUNK_BYTES = 256 * 1024; // 256 KiB serialized UTF-8
export const MAX_LEGACY_INLINE_SEGMENTS = 400;
export const MAX_LEGACY_INLINE_BYTES = 200 * 1024; // 200 KiB serialized UTF-8

const textEncoder = new TextEncoder();

export class TranscriptChunkError extends Error {
  readonly code: TranscriptValidationError['code'];
  readonly details?: TranscriptValidationError[];

  constructor(
    code: TranscriptValidationError['code'],
    message: string,
    details?: TranscriptValidationError[]
  ) {
    super(message);
    this.name = 'TranscriptChunkError';
    this.code = code;
    this.details = details;
  }
}

export function getSerializedUtf8ByteLength(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

export function generateSegmentId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Cryptographic random generator is unavailable for segmentId generation.');
}

export function createVersionedSegment(
  segment: Omit<TranscriptSegment, 'segmentId'> & { segmentId?: string }
): VersionedTranscriptSegment {
  const segmentId =
    typeof segment.segmentId === 'string' && segment.segmentId.trim().length > 0
      ? segment.segmentId.trim()
      : generateSegmentId();

  return {
    segmentId,
    speaker: segment.speaker,
    text: segment.text,
    startTime: segment.startTime,
    endTime: segment.endTime,
    ...(segment.derivedFrom ? { derivedFrom: [...segment.derivedFrom] } : {}),
    ...(segment.supersededBy ? { supersededBy: [...segment.supersededBy] } : {}),
  };
}

export function createInitialVersionedSegments(
  segments: TranscriptSegment[]
): VersionedTranscriptSegment[] {
  return segments.map((segment) => createVersionedSegment(segment));
}

function fnv1aHex(input: string): string {
  let hash1 = 0x811c9dc5;
  let hash2 = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    hash1 ^= code;
    hash1 = Math.imul(hash1, 0x01000193) >>> 0;
    hash2 ^= code + i;
    hash2 = Math.imul(hash2, 0x01000193) >>> 0;
  }
  return hash1.toString(16).padStart(8, '0') + hash2.toString(16).padStart(8, '0');
}

/**
 * Deterministically synthesizes a stable read-only segmentId for legacy inline
 * segments that lack a persisted segmentId. Does not mutate the input segment.
 */
export function synthesizeLegacySegmentId(
  recordingId: string,
  index: number,
  segment: TranscriptSegment
): string {
  if (typeof segment.segmentId === 'string' && segment.segmentId.trim().length > 0) {
    return segment.segmentId.trim();
  }
  const canonical = `${recordingId}|${index}|${segment.speaker}|${segment.startTime}|${segment.endTime}|${segment.text}`;
  const digest = fnv1aHex(canonical);
  return `legacy_${index}_${digest}`;
}

export function resolveLegacySegmentsWithSyntheticIds(
  recordingId: string,
  segments: TranscriptSegment[]
): VersionedTranscriptSegment[] {
  return segments.map((segment, index) => ({
    segmentId: synthesizeLegacySegmentId(recordingId, index, segment),
    speaker: segment.speaker,
    text: segment.text,
    startTime: segment.startTime,
    endTime: segment.endTime,
    ...(segment.derivedFrom ? { derivedFrom: [...segment.derivedFrom] } : {}),
    ...(segment.supersededBy ? { supersededBy: [...segment.supersededBy] } : {}),
  }));
}

export interface SegmentValidationOptions {
  maxSingleSegmentBytes?: number;
  enforceMonotonicStartTimes?: boolean;
}

export interface ValidationResult {
  valid: boolean;
  errors: TranscriptValidationError[];
}

export function validateVersionedSegments(
  segments: VersionedTranscriptSegment[],
  options: SegmentValidationOptions = {}
): ValidationResult {
  const maxBytes = options.maxSingleSegmentBytes ?? MAX_CHUNK_BYTES;
  const enforceMonotonic = options.enforceMonotonicStartTimes ?? true;
  const errors: TranscriptValidationError[] = [];
  const seenIds = new Set<string>();
  let previousStartTime = -Infinity;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];

    if (typeof seg.segmentId !== 'string' || seg.segmentId.trim().length === 0) {
      errors.push({
        code: 'INVALID_SEGMENT_ID',
        message: `Segment at index ${i} must have a non-empty segmentId.`,
        segmentIndex: i,
      });
    } else if (seenIds.has(seg.segmentId)) {
      errors.push({
        code: 'DUPLICATE_SEGMENT_ID',
        message: `Duplicate segmentId "${seg.segmentId}" at index ${i}.`,
        segmentIndex: i,
        segmentId: seg.segmentId,
      });
    } else {
      seenIds.add(seg.segmentId);
    }

    if (typeof seg.speaker !== 'string' || seg.speaker.trim().length === 0) {
      errors.push({
        code: 'INVALID_SPEAKER',
        message: `Segment at index ${i} must have a non-empty speaker.`,
        segmentIndex: i,
        segmentId: seg.segmentId,
      });
    }

    if (typeof seg.text !== 'string') {
      errors.push({
        code: 'INVALID_TEXT',
        message: `Segment at index ${i} must have string text.`,
        segmentIndex: i,
        segmentId: seg.segmentId,
      });
    }

    if (
      typeof seg.startTime !== 'number' ||
      typeof seg.endTime !== 'number' ||
      !Number.isFinite(seg.startTime) ||
      !Number.isFinite(seg.endTime) ||
      seg.startTime < 0 ||
      seg.endTime < seg.startTime
    ) {
      errors.push({
        code: 'INVALID_TIMESTAMPS',
        message: `Segment at index ${i} has invalid timestamps (startTime=${seg.startTime}, endTime=${seg.endTime}).`,
        segmentIndex: i,
        segmentId: seg.segmentId,
      });
    } else {
      if (enforceMonotonic && seg.startTime < previousStartTime) {
        errors.push({
          code: 'NON_MONOTONIC_TIMESTAMPS',
          message: `Segment at index ${i} has startTime ${seg.startTime} earlier than previous startTime ${previousStartTime}.`,
          segmentIndex: i,
          segmentId: seg.segmentId,
        });
      }
      previousStartTime = seg.startTime;
    }

    const singleSegmentArrayBytes = getSerializedUtf8ByteLength([seg]);
    if (singleSegmentArrayBytes > maxBytes) {
      errors.push({
        code: 'SEGMENT_TOO_LARGE',
        message: `Segment at index ${i} (${singleSegmentArrayBytes} bytes) exceeds max chunk byte limit (${maxBytes} bytes).`,
        segmentIndex: i,
        segmentId: seg.segmentId,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function splitSegmentsIntoChunks(
  recordingId: string,
  version: number,
  segments: VersionedTranscriptSegment[],
  options?: { maxSegmentsPerChunk?: number; maxChunkBytes?: number }
): TranscriptChunkDocument[] {
  const maxSegments = options?.maxSegmentsPerChunk ?? MAX_SEGMENTS_PER_CHUNK;
  const maxBytes = options?.maxChunkBytes ?? MAX_CHUNK_BYTES;

  const validation = validateVersionedSegments(segments, {
    maxSingleSegmentBytes: maxBytes,
  });
  if (!validation.valid) {
    const first = validation.errors[0];
    throw new TranscriptChunkError(first.code, first.message, validation.errors);
  }

  if (segments.length === 0) {
    return [];
  }

  const chunks: TranscriptChunkDocument[] = [];
  let currentSegments: VersionedTranscriptSegment[] = [];

  const flushChunk = () => {
    if (currentSegments.length === 0) return;
    const chunkIndex = chunks.length;
    const byteLength = getSerializedUtf8ByteLength(currentSegments);
    const firstSeg = currentSegments[0];
    const lastSeg = currentSegments[currentSegments.length - 1];
    chunks.push({
      recordingId,
      version,
      chunkIndex,
      segmentCount: currentSegments.length,
      byteLength,
      segments: currentSegments,
      startSegmentId: firstSeg.segmentId,
      endSegmentId: lastSeg.segmentId,
      startTime: firstSeg.startTime,
      endTime: lastSeg.endTime,
    });
    currentSegments = [];
  };

  for (const seg of segments) {
    const candidate = [...currentSegments, seg];
    const candidateBytes = getSerializedUtf8ByteLength(candidate);
    if (
      currentSegments.length > 0 &&
      (candidate.length > maxSegments || candidateBytes > maxBytes)
    ) {
      flushChunk();
    }
    currentSegments.push(seg);
  }

  flushChunk();
  return chunks;
}

export function validateTranscriptChunks(
  chunks: TranscriptChunkDocument[],
  options?: { maxSegmentsPerChunk?: number; maxChunkBytes?: number }
): ValidationResult {
  const maxSegments = options?.maxSegmentsPerChunk ?? MAX_SEGMENTS_PER_CHUNK;
  const maxBytes = options?.maxChunkBytes ?? MAX_CHUNK_BYTES;
  const errors: TranscriptValidationError[] = [];

  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const allSegments: VersionedTranscriptSegment[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const chunk = sorted[i];
    if (chunk.chunkIndex !== i) {
      errors.push({
        code: 'INVALID_CHUNK_INDEX',
        message: `Expected chunkIndex ${i} but found ${chunk.chunkIndex}.`,
        chunkIndex: chunk.chunkIndex,
      });
    }

    if (chunk.segments.length === 0) {
      errors.push({
        code: 'EMPTY_CHUNKS',
        message: `Chunk ${chunk.chunkIndex} must contain at least one segment.`,
        chunkIndex: chunk.chunkIndex,
      });
    }

    if (chunk.segments.length > maxSegments) {
      errors.push({
        code: 'CHUNK_SEGMENT_LIMIT_EXCEEDED',
        message: `Chunk ${chunk.chunkIndex} has ${chunk.segments.length} segments (max ${maxSegments}).`,
        chunkIndex: chunk.chunkIndex,
      });
    }

    const actualBytes = getSerializedUtf8ByteLength(chunk.segments);
    if (actualBytes > maxBytes) {
      errors.push({
        code: 'CHUNK_BYTE_LIMIT_EXCEEDED',
        message: `Chunk ${chunk.chunkIndex} is ${actualBytes} bytes (max ${maxBytes} bytes).`,
        chunkIndex: chunk.chunkIndex,
      });
    }

    allSegments.push(...chunk.segments);
  }

  const segValidation = validateVersionedSegments(allSegments, {
    maxSingleSegmentBytes: maxBytes,
  });
  errors.push(...segValidation.errors);

  return {
    valid: errors.length === 0,
    errors,
  };
}

export interface LegacyProjectionResult {
  storageMode: Extract<TranscriptStorageMode, 'dual_v1_v2' | 'chunked_v2'>;
  inlineTranscript?: TranscriptSegment[];
  segmentCount: number;
  byteLength: number;
}

/**
 * Produces a bounded legacy inline transcript projection.
 * If the serialized size exceeds 200 KiB OR segment count exceeds 400,
 * omits inlineTranscript and returns storageMode 'chunked_v2' without truncation.
 */
export function buildLegacyInlineProjection(
  segments: VersionedTranscriptSegment[],
  options?: { maxSegments?: number; maxBytes?: number }
): LegacyProjectionResult {
  const maxSegments = options?.maxSegments ?? MAX_LEGACY_INLINE_SEGMENTS;
  const maxBytes = options?.maxBytes ?? MAX_LEGACY_INLINE_BYTES;

  const projected: TranscriptSegment[] = segments.map((seg) => ({
    segmentId: seg.segmentId,
    speaker: seg.speaker,
    text: seg.text,
    startTime: seg.startTime,
    endTime: seg.endTime,
  }));

  const byteLength = getSerializedUtf8ByteLength(projected);
  if (projected.length > maxSegments || byteLength > maxBytes) {
    return {
      storageMode: 'chunked_v2',
      inlineTranscript: undefined,
      segmentCount: projected.length,
      byteLength,
    };
  }

  return {
    storageMode: 'dual_v1_v2',
    inlineTranscript: projected,
    segmentCount: projected.length,
    byteLength,
  };
}

export interface ResolvedTranscriptRead {
  source: 'versioned_chunks' | 'legacy_inline';
  version: number;
  storageMode: TranscriptStorageMode;
  segments: VersionedTranscriptSegment[];
}

export function resolveTranscriptForRead(params: {
  recording: Pick<
    AudioToTextRecord,
    'id' | 'activeTranscriptVersion' | 'transcriptStorageMode' | 'transcript'
  >;
  versionedChunks?: TranscriptChunkDocument[];
  legacyTranscript?: TranscriptSegment[];
}): ResolvedTranscriptRead {
  const { recording, versionedChunks, legacyTranscript } = params;
  const activeVersion = recording.activeTranscriptVersion;

  if (
    typeof activeVersion === 'number' &&
    activeVersion > 0 &&
    recording.transcriptStorageMode !== 'inline_v1' &&
    Array.isArray(versionedChunks)
  ) {
    const matchingChunks = versionedChunks
      .filter((chunk) => chunk.version === activeVersion)
      .sort((a, b) => a.chunkIndex - b.chunkIndex);

    if (matchingChunks.length > 0) {
      const segments = matchingChunks.flatMap((chunk) => chunk.segments);
      return {
        source: 'versioned_chunks',
        version: activeVersion,
        storageMode: recording.transcriptStorageMode ?? 'chunked_v2',
        segments,
      };
    }
  }

  const fallbackSegments = legacyTranscript ?? recording.transcript ?? [];
  return {
    source: 'legacy_inline',
    version: 0,
    storageMode: recording.transcriptStorageMode ?? 'inline_v1',
    segments: resolveLegacySegmentsWithSyntheticIds(recording.id, fallbackSegments),
  };
}

export function validateTranslationAlignment(
  sourceSegments: VersionedTranscriptSegment[],
  translationSegments: TranslationSegment[]
): ValidationResult {
  const errors: TranscriptValidationError[] = [];
  const sourceById = new Map<string, VersionedTranscriptSegment>();
  for (const seg of sourceSegments) {
    sourceById.set(seg.segmentId, seg);
  }

  const seenTranslationIds = new Set<string>();
  const seenSourceRefs = new Set<string>();

  for (let i = 0; i < translationSegments.length; i++) {
    const tSeg = translationSegments[i];

    if (typeof tSeg.segmentId !== 'string' || tSeg.segmentId.trim().length === 0) {
      errors.push({
        code: 'INVALID_SEGMENT_ID',
        message: `Translation segment at index ${i} has an empty segmentId.`,
        segmentIndex: i,
      });
    } else if (seenTranslationIds.has(tSeg.segmentId)) {
      errors.push({
        code: 'DUPLICATE_SEGMENT_ID',
        message: `Duplicate translation segmentId "${tSeg.segmentId}".`,
        segmentIndex: i,
        segmentId: tSeg.segmentId,
      });
    } else {
      seenTranslationIds.add(tSeg.segmentId);
    }

    if (!sourceById.has(tSeg.sourceSegmentId)) {
      errors.push({
        code: 'ALIGNMENT_MISMATCH',
        message: `Translation segment at index ${i} references missing sourceSegmentId "${tSeg.sourceSegmentId}".`,
        segmentIndex: i,
        segmentId: tSeg.segmentId,
      });
      continue;
    }

    if (seenSourceRefs.has(tSeg.sourceSegmentId)) {
      errors.push({
        code: 'ALIGNMENT_MISMATCH',
        message: `Multiple translation segments reference sourceSegmentId "${tSeg.sourceSegmentId}".`,
        segmentIndex: i,
        segmentId: tSeg.segmentId,
      });
    } else {
      seenSourceRefs.add(tSeg.sourceSegmentId);
    }
  }

  if (translationSegments.length !== sourceSegments.length) {
    errors.push({
      code: 'ALIGNMENT_MISMATCH',
      message: `Translation segment count (${translationSegments.length}) does not match source segment count (${sourceSegments.length}).`,
    });
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export type TranscriptHydrationErrorCode =
  | 'TRANSCRIPT_VERSION_NOT_FOUND'
  | 'TRANSCRIPT_NOT_PUBLISHED'
  | 'RECORDING_MISMATCH'
  | 'VERSION_MISMATCH'
  | 'INVALID_MANIFEST'
  | 'CHUNK_READ_FAILED'
  | 'MISSING_CHUNK'
  | 'DUPLICATE_CHUNK'
  | 'INVALID_CHUNK_INDEX'
  | 'CHUNK_OUT_OF_ORDER'
  | 'MALFORMED_CHUNK'
  | 'EMPTY_CHUNK'
  | 'SEGMENT_COUNT_MISMATCH'
  | 'MANIFEST_MISMATCH'
  | 'EMPTY_TRANSCRIPT';

export class TranscriptHydrationError extends Error {
  readonly code: TranscriptHydrationErrorCode;
  readonly chunkIndex?: number;

  constructor(
    code: TranscriptHydrationErrorCode,
    message: string,
    chunkIndex?: number
  ) {
    super(message);
    this.name = 'TranscriptHydrationError';
    this.code = code;
    this.chunkIndex = chunkIndex;
  }
}

export interface HydratePublishedTranscriptParams {
  recordingId: string;
  versionMetadata: TranscriptVersionMetadata | null | undefined;
  expectedVersion?: number;
  allowEmpty?: boolean;
  getChunk: (
    recordingId: string,
    version: number,
    chunkIndex: number
  ) => Promise<TranscriptChunkDocument | null>;
}

export interface HydratePublishedTranscriptResult {
  recordingId: string;
  version: number;
  chunkCount: number;
  segmentCount: number;
  segments: VersionedTranscriptSegment[];
}

/**
 * Hydrates and strictly validates a complete published chunked transcript.
 * Fails closed on any missing, duplicate, out-of-order, mismatched, malformed,
 * unreadable, or manifest-inconsistent chunk. Never returns partial segments.
 */
export async function hydratePublishedTranscriptChunks(
  params: HydratePublishedTranscriptParams
): Promise<HydratePublishedTranscriptResult> {
  const { recordingId, versionMetadata, expectedVersion, allowEmpty = false, getChunk } = params;

  if (!versionMetadata || typeof versionMetadata !== 'object') {
    throw new TranscriptHydrationError(
      'TRANSCRIPT_VERSION_NOT_FOUND',
      `Published transcript version metadata not found for recording "${recordingId}".`
    );
  }

  if (versionMetadata.published !== true) {
    throw new TranscriptHydrationError(
      'TRANSCRIPT_NOT_PUBLISHED',
      `Transcript version ${versionMetadata.version} for recording "${recordingId}" is not published.`
    );
  }

  if (versionMetadata.recordingId !== recordingId) {
    throw new TranscriptHydrationError(
      'RECORDING_MISMATCH',
      `Transcript version metadata recordingId "${versionMetadata.recordingId}" does not match "${recordingId}".`
    );
  }

  if (
    typeof versionMetadata.version !== 'number' ||
    !Number.isInteger(versionMetadata.version) ||
    versionMetadata.version < 1
  ) {
    throw new TranscriptHydrationError(
      'INVALID_MANIFEST',
      `Invalid transcript version number "${String(versionMetadata.version)}" for recording "${recordingId}".`
    );
  }

  if (expectedVersion !== undefined && versionMetadata.version !== expectedVersion) {
    throw new TranscriptHydrationError(
      'VERSION_MISMATCH',
      `Transcript version metadata version ${versionMetadata.version} does not match expected version ${expectedVersion}.`
    );
  }

  const { chunkCount, segmentCount, version } = versionMetadata;
  if (
    typeof chunkCount !== 'number' ||
    !Number.isInteger(chunkCount) ||
    chunkCount < 0 ||
    typeof segmentCount !== 'number' ||
    !Number.isInteger(segmentCount) ||
    segmentCount < 0
  ) {
    throw new TranscriptHydrationError(
      'INVALID_MANIFEST',
      `Transcript version ${version} has invalid chunkCount (${String(chunkCount)}) or segmentCount (${String(segmentCount)}).`
    );
  }

  if ((chunkCount === 0) !== (segmentCount === 0)) {
    throw new TranscriptHydrationError(
      'MANIFEST_MISMATCH',
      `Transcript version ${version} has inconsistent chunkCount (${chunkCount}) and segmentCount (${segmentCount}).`
    );
  }

  if (chunkCount === 0) {
    if (!allowEmpty) {
      throw new TranscriptHydrationError(
        'EMPTY_TRANSCRIPT',
        `Published transcript version ${version} for recording "${recordingId}" is empty.`
      );
    }
    return {
      recordingId,
      version,
      chunkCount: 0,
      segmentCount: 0,
      segments: [],
    };
  }

  const seenChunkIndices = new Set<number>();
  const seenSegmentIds = new Set<string>();
  const hydratedSegments: VersionedTranscriptSegment[] = [];
  let observedTotalBytes = 0;
  let allChunksHaveByteLength = true;

  for (let i = 0; i < chunkCount; i++) {
    let chunk: TranscriptChunkDocument | null;
    try {
      chunk = await getChunk(recordingId, version, i);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TranscriptHydrationError(
        'CHUNK_READ_FAILED',
        `Failed to read transcript chunk ${i} for recording "${recordingId}" version ${version}: ${msg}`,
        i
      );
    }

    if (!chunk || typeof chunk !== 'object') {
      throw new TranscriptHydrationError(
        'MISSING_CHUNK',
        `Missing transcript chunk ${i} (of ${chunkCount}) for recording "${recordingId}" version ${version}.`,
        i
      );
    }

    if (typeof chunk.recordingId !== 'string' || chunk.recordingId !== recordingId) {
      throw new TranscriptHydrationError(
        'RECORDING_MISMATCH',
        `Chunk ${i} recordingId "${String(chunk.recordingId)}" does not match "${recordingId}".`,
        i
      );
    }

    if (
      typeof chunk.version !== 'number' ||
      !Number.isInteger(chunk.version) ||
      chunk.version !== version
    ) {
      throw new TranscriptHydrationError(
        'VERSION_MISMATCH',
        `Chunk ${i} version "${String(chunk.version)}" does not match expected version ${version}.`,
        i
      );
    }

    if (
      typeof chunk.chunkIndex !== 'number' ||
      !Number.isInteger(chunk.chunkIndex) ||
      chunk.chunkIndex < 0
    ) {
      throw new TranscriptHydrationError(
        'INVALID_CHUNK_INDEX',
        `Chunk ${i} has invalid chunkIndex (${String(chunk.chunkIndex)}).`,
        i
      );
    }

    if (seenChunkIndices.has(chunk.chunkIndex)) {
      throw new TranscriptHydrationError(
        'DUPLICATE_CHUNK',
        `Duplicate chunkIndex ${chunk.chunkIndex} detected in transcript version ${version}.`,
        i
      );
    }
    seenChunkIndices.add(chunk.chunkIndex);

    if (chunk.chunkIndex !== i) {
      throw new TranscriptHydrationError(
        'CHUNK_OUT_OF_ORDER',
        `Chunk at position ${i} has out-of-order chunkIndex ${chunk.chunkIndex}.`,
        i
      );
    }

    if (!Array.isArray(chunk.segments)) {
      throw new TranscriptHydrationError(
        'MALFORMED_CHUNK',
        `Chunk ${i} segments must be an array.`,
        i
      );
    }

    if (chunk.segments.length === 0) {
      throw new TranscriptHydrationError(
        'EMPTY_CHUNK',
        `Chunk ${i} of non-empty transcript version ${version} contains 0 segments.`,
        i
      );
    }

    if (
      typeof chunk.segmentCount !== 'number' ||
      !Number.isInteger(chunk.segmentCount) ||
      chunk.segmentCount < 0 ||
      chunk.segmentCount !== chunk.segments.length
    ) {
      throw new TranscriptHydrationError(
        'SEGMENT_COUNT_MISMATCH',
        `Chunk ${i} declared segmentCount (${String(chunk.segmentCount)}) does not match actual segments length (${chunk.segments.length}).`,
        i
      );
    }

    if (chunk.byteLength === undefined) {
      allChunksHaveByteLength = false;
    } else if (
      typeof chunk.byteLength !== 'number' ||
      !Number.isFinite(chunk.byteLength) ||
      chunk.byteLength < 0
    ) {
      throw new TranscriptHydrationError(
        'MALFORMED_CHUNK',
        `Chunk ${i} has invalid byteLength (${String(chunk.byteLength)}).`,
        i
      );
    } else {
      observedTotalBytes += chunk.byteLength;
    }

    for (let sIdx = 0; sIdx < chunk.segments.length; sIdx++) {
      const seg = chunk.segments[sIdx];
      if (!seg || typeof seg !== 'object') {
        throw new TranscriptHydrationError(
          'MALFORMED_CHUNK',
          `Chunk ${i} segment ${sIdx} is malformed.`,
          i
        );
      }
      if (typeof seg.speaker !== 'string' || seg.speaker.trim().length === 0) {
        throw new TranscriptHydrationError(
          'MALFORMED_CHUNK',
          `Chunk ${i} segment ${sIdx} has invalid speaker.`,
          i
        );
      }
      if (typeof seg.text !== 'string') {
        throw new TranscriptHydrationError(
          'MALFORMED_CHUNK',
          `Chunk ${i} segment ${sIdx} has non-string text.`,
          i
        );
      }
      if (
        typeof seg.startTime !== 'number' ||
        typeof seg.endTime !== 'number' ||
        !Number.isFinite(seg.startTime) ||
        !Number.isFinite(seg.endTime) ||
        seg.startTime < 0 ||
        seg.endTime < seg.startTime
      ) {
        throw new TranscriptHydrationError(
          'MALFORMED_CHUNK',
          `Chunk ${i} segment ${sIdx} has invalid timestamps.`,
          i
        );
      }
      if (seg.segmentId !== undefined) {
        if (typeof seg.segmentId !== 'string' || seg.segmentId.trim().length === 0) {
          throw new TranscriptHydrationError(
            'MALFORMED_CHUNK',
            `Chunk ${i} segment ${sIdx} has invalid segmentId.`,
            i
          );
        }
        if (seenSegmentIds.has(seg.segmentId)) {
          throw new TranscriptHydrationError(
            'MALFORMED_CHUNK',
            `Chunk ${i} segment ${sIdx} has duplicate segmentId "${seg.segmentId}".`,
            i
          );
        }
        seenSegmentIds.add(seg.segmentId);
      }
    }

    hydratedSegments.push(...chunk.segments);
  }

  if (seenChunkIndices.size !== chunkCount) {
    throw new TranscriptHydrationError(
      'MANIFEST_MISMATCH',
      `Hydrated chunk count (${seenChunkIndices.size}) does not match expected chunkCount (${chunkCount}).`
    );
  }

  if (hydratedSegments.length !== segmentCount) {
    throw new TranscriptHydrationError(
      'SEGMENT_COUNT_MISMATCH',
      `Hydrated total segment count (${hydratedSegments.length}) does not match version metadata segmentCount (${segmentCount}).`
    );
  }

  if (hydratedSegments.length === 0 && !allowEmpty) {
    throw new TranscriptHydrationError(
      'EMPTY_TRANSCRIPT',
      `Published transcript version ${version} for recording "${recordingId}" hydrated 0 segments.`
    );
  }

  if (
    allChunksHaveByteLength &&
    typeof versionMetadata.totalBytes === 'number' &&
    Number.isFinite(versionMetadata.totalBytes) &&
    versionMetadata.totalBytes > 0 &&
    observedTotalBytes !== versionMetadata.totalBytes
  ) {
    throw new TranscriptHydrationError(
      'MANIFEST_MISMATCH',
      `Hydrated totalBytes (${observedTotalBytes}) does not match version metadata totalBytes (${versionMetadata.totalBytes}).`
    );
  }

  return {
    recordingId,
    version,
    chunkCount,
    segmentCount,
    segments: hydratedSegments,
  };
}

