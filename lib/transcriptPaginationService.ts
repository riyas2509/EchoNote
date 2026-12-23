import crypto from 'node:crypto';
import type {
  AudioToTextRecord,
  TranscriptChunkDocument,
  TranscriptStorageMode,
  TranscriptVersionMetadata,
  VersionedTranscriptSegment,
} from '../types';
import { resolveLegacySegmentsWithSyntheticIds } from './transcriptChunkService';

export const DEFAULT_TRANSCRIPT_PAGE_SIZE = 50;
export const MAX_TRANSCRIPT_PAGE_SIZE = 200;
export const DEFAULT_EXPORT_MAX_PAGES = 200;
export const DEFAULT_EXPORT_MAX_SEGMENTS = 20_000;

export type TranscriptPaginationErrorCode =
  | 'INVALID_PAGE_SIZE'
  | 'INVALID_VERSION'
  | 'VERSION_NOT_FOUND'
  | 'INVALID_CURSOR'
  | 'TAMPERED_CURSOR'
  | 'CURSOR_SECRET_UNAVAILABLE'
  | 'MISSING_CHUNK'
  | 'INCONSISTENT_CHUNK'
  | 'EXPORT_BOUND_EXCEEDED';

export class TranscriptPaginationError extends Error {
  readonly code: TranscriptPaginationErrorCode;
  readonly status: number;

  constructor(code: TranscriptPaginationErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'TranscriptPaginationError';
    this.code = code;
    this.status = status;
  }
}

export interface TranscriptCursorPayload {
  recordingId: string;
  version: number;
  chunkIndex: number;
  segmentOffset: number;
  mode: 'versioned_chunks' | 'legacy_inline';
  sig?: string;
}

export interface TranscriptChunkReader {
  getVersionMetadata(
    recordingId: string,
    version: number
  ): Promise<TranscriptVersionMetadata | null>;
  getChunk(
    recordingId: string,
    version: number,
    chunkIndex: number
  ): Promise<TranscriptChunkDocument | null>;
}

export interface PaginatedTranscriptResponse {
  recordingId: string;
  version: number;
  source: 'versioned_chunks' | 'legacy_inline';
  storageMode: TranscriptStorageMode;
  versionMetadata: TranscriptVersionMetadata | null;
  segments: VersionedTranscriptSegment[];
  nextCursor: string | null;
  hasMore: boolean;
  pageSize: number;
}

function requireCursorSecret(cursorSecret?: string): string {
  if (typeof cursorSecret !== 'string' || cursorSecret.trim().length === 0) {
    throw new TranscriptPaginationError(
      'CURSOR_SECRET_UNAVAILABLE',
      'Transcript pagination cursor signing is unavailable.',
      500
    );
  }
  return cursorSecret;
}

function computeCursorSignature(
  payload: Omit<TranscriptCursorPayload, 'sig'>,
  secret: string
): string {
  const canonical = `${payload.recordingId}|${payload.version}|${payload.chunkIndex}|${payload.segmentOffset}|${payload.mode}`;
  return crypto.createHmac('sha256', secret).update(canonical).digest('base64url');
}

export function encodeTranscriptCursor(
  payload: Omit<TranscriptCursorPayload, 'sig'>,
  cursorSecret: string
): string {
  const secret = requireCursorSecret(cursorSecret);
  const fullPayload: TranscriptCursorPayload = {
    ...payload,
    sig: computeCursorSignature(payload, secret),
  };
  return Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
}

export function decodeAndValidateTranscriptCursor(params: {
  cursor: string;
  expectedRecordingId: string;
  expectedVersion: number;
  expectedMode: 'versioned_chunks' | 'legacy_inline';
  cursorSecret: string;
}): TranscriptCursorPayload {
  const { cursor, expectedRecordingId, expectedVersion, expectedMode, cursorSecret } = params;
  const secret = requireCursorSecret(cursorSecret);
  if (typeof cursor !== 'string' || cursor.trim().length === 0) {
    throw new TranscriptPaginationError('INVALID_CURSOR', 'Cursor must be a non-empty string.', 400);
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(cursor.trim(), 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    throw new TranscriptPaginationError('INVALID_CURSOR', 'Malformed transcript pagination cursor.', 400);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new TranscriptPaginationError('INVALID_CURSOR', 'Invalid transcript pagination cursor.', 400);
  }

  const p = parsed as Record<string, unknown>;
  if (
    typeof p.recordingId !== 'string' ||
    typeof p.version !== 'number' ||
    !Number.isInteger(p.version) ||
    p.version < 0 ||
    typeof p.chunkIndex !== 'number' ||
    !Number.isInteger(p.chunkIndex) ||
    p.chunkIndex < 0 ||
    typeof p.segmentOffset !== 'number' ||
    !Number.isInteger(p.segmentOffset) ||
    p.segmentOffset < 0 ||
    (p.mode !== 'versioned_chunks' && p.mode !== 'legacy_inline')
  ) {
    throw new TranscriptPaginationError('INVALID_CURSOR', 'Cursor contains invalid fields.', 400);
  }

  if (typeof p.sig !== 'string' || p.sig.length === 0) {
    throw new TranscriptPaginationError('TAMPERED_CURSOR', 'Cursor signature is missing.', 400);
  }
  const expectedSig = computeCursorSignature(
    {
      recordingId: p.recordingId,
      version: p.version,
      chunkIndex: p.chunkIndex,
      segmentOffset: p.segmentOffset,
      mode: p.mode,
    },
    secret
  );
  const sigBuf = Buffer.from(p.sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new TranscriptPaginationError('TAMPERED_CURSOR', 'Cursor signature is invalid.', 400);
  }

  if (p.recordingId !== expectedRecordingId) {
    throw new TranscriptPaginationError(
      'TAMPERED_CURSOR',
      'Cursor does not belong to the requested recording.',
      400
    );
  }

  if (p.version !== expectedVersion || p.mode !== expectedMode) {
    throw new TranscriptPaginationError(
      'TAMPERED_CURSOR',
      'Cursor version or mode does not match the requested transcript.',
      400
    );
  }

  return {
    recordingId: p.recordingId,
    version: p.version,
    chunkIndex: p.chunkIndex,
    segmentOffset: p.segmentOffset,
    mode: p.mode,
    ...(typeof p.sig === 'string' ? { sig: p.sig } : {}),
  };
}

export function validatePageSize(pageSize?: number): number {
  if (pageSize === undefined) {
    return DEFAULT_TRANSCRIPT_PAGE_SIZE;
  }
  if (
    typeof pageSize !== 'number' ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_TRANSCRIPT_PAGE_SIZE
  ) {
    throw new TranscriptPaginationError(
      'INVALID_PAGE_SIZE',
      `pageSize must be an integer between 1 and ${MAX_TRANSCRIPT_PAGE_SIZE}.`,
      400
    );
  }
  return pageSize;
}

export async function getPaginatedTranscript(params: {
  recording: Pick<
    AudioToTextRecord,
    'id' | 'activeTranscriptVersion' | 'transcriptStorageMode' | 'transcript'
  >;
  chunkReader: TranscriptChunkReader;
  requestedVersion?: number;
  cursor?: string;
  pageSize?: number;
  cursorSecret: string;
}): Promise<PaginatedTranscriptResponse> {
  const { recording, chunkReader, requestedVersion, cursor } = params;
  const cursorSecret = requireCursorSecret(params.cursorSecret);
  const pageSize = validatePageSize(params.pageSize);

  let targetVersion: number | null = null;
  let explicitVersionRequested = false;

  if (requestedVersion !== undefined) {
    if (
      typeof requestedVersion !== 'number' ||
      !Number.isInteger(requestedVersion) ||
      requestedVersion < 1
    ) {
      throw new TranscriptPaginationError(
        'INVALID_VERSION',
        'Requested transcript version must be a positive integer.',
        400
      );
    }
    targetVersion = requestedVersion;
    explicitVersionRequested = true;
  } else if (
    typeof recording.activeTranscriptVersion === 'number' &&
    Number.isInteger(recording.activeTranscriptVersion) &&
    recording.activeTranscriptVersion > 0 &&
    recording.transcriptStorageMode !== 'inline_v1'
  ) {
    targetVersion = recording.activeTranscriptVersion;
  }

  // Versioned chunked retrieval
  if (targetVersion !== null) {
    const versionMetadata = await chunkReader.getVersionMetadata(recording.id, targetVersion);
    if (!versionMetadata) {
      if (explicitVersionRequested) {
        throw new TranscriptPaginationError(
          'VERSION_NOT_FOUND',
          `Transcript version ${targetVersion} does not exist for recording "${recording.id}".`,
          404
        );
      }
      throw new TranscriptPaginationError(
        'VERSION_NOT_FOUND',
        `Active transcript version ${targetVersion} metadata is missing for recording "${recording.id}".`,
        404
      );
    }

    if (versionMetadata.recordingId !== recording.id || versionMetadata.version !== targetVersion) {
      throw new TranscriptPaginationError(
        'INCONSISTENT_CHUNK',
        'Transcript version metadata does not match requested recording or version.',
        500
      );
    }

    const decodedCursor = cursor
      ? decodeAndValidateTranscriptCursor({
          cursor,
          expectedRecordingId: recording.id,
          expectedVersion: targetVersion,
          expectedMode: 'versioned_chunks',
          cursorSecret,
        })
      : null;

    if (
      typeof versionMetadata.chunkCount !== 'number' ||
      !Number.isInteger(versionMetadata.chunkCount) ||
      versionMetadata.chunkCount < 0 ||
      typeof versionMetadata.segmentCount !== 'number' ||
      !Number.isInteger(versionMetadata.segmentCount) ||
      versionMetadata.segmentCount < 0 ||
      (versionMetadata.chunkCount === 0) !== (versionMetadata.segmentCount === 0)
    ) {
      throw new TranscriptPaginationError(
        'INCONSISTENT_CHUNK',
        `Transcript version ${targetVersion} has inconsistent chunkCount (${versionMetadata.chunkCount}) and segmentCount (${versionMetadata.segmentCount}).`,
        500
      );
    }

    if (versionMetadata.chunkCount === 0 && versionMetadata.segmentCount === 0) {
      if (decodedCursor && (decodedCursor.chunkIndex > 0 || decodedCursor.segmentOffset > 0)) {
        throw new TranscriptPaginationError(
          'INVALID_CURSOR',
          'Cursor points past the end of an empty transcript.',
          400
        );
      }
      return {
        recordingId: recording.id,
        version: targetVersion,
        source: 'versioned_chunks',
        storageMode: versionMetadata.storageMode,
        versionMetadata,
        segments: [],
        nextCursor: null,
        hasMore: false,
        pageSize,
      };
    }

    let currentChunkIndex = decodedCursor ? decodedCursor.chunkIndex : 0;
    let currentOffset = decodedCursor ? decodedCursor.segmentOffset : 0;

    if (currentChunkIndex >= versionMetadata.chunkCount) {
      throw new TranscriptPaginationError(
        'INVALID_CURSOR',
        `Cursor chunkIndex ${currentChunkIndex} is out of bounds (chunkCount=${versionMetadata.chunkCount}).`,
        400
      );
    }

    const collected: VersionedTranscriptSegment[] = [];
    let nextChunkIndex = currentChunkIndex;
    let nextOffset = currentOffset;
    let hasMore = false;

    while (collected.length < pageSize && currentChunkIndex < versionMetadata.chunkCount) {
      const chunk = await chunkReader.getChunk(recording.id, targetVersion, currentChunkIndex);
      if (!chunk) {
        throw new TranscriptPaginationError(
          'MISSING_CHUNK',
          `Missing transcript chunk ${currentChunkIndex} for recording "${recording.id}" version ${targetVersion}.`,
          500
        );
      }
      if (
        chunk.recordingId !== recording.id ||
        chunk.version !== targetVersion ||
        chunk.chunkIndex !== currentChunkIndex ||
        !Array.isArray(chunk.segments) ||
        typeof chunk.segmentCount !== 'number' ||
        !Number.isInteger(chunk.segmentCount) ||
        chunk.segmentCount < 0 ||
        chunk.segmentCount !== chunk.segments.length ||
        typeof chunk.byteLength !== 'number' ||
        !Number.isFinite(chunk.byteLength) ||
        chunk.byteLength < 0
      ) {
        throw new TranscriptPaginationError(
          'INCONSISTENT_CHUNK',
          `Transcript chunk ${currentChunkIndex} metadata is inconsistent.`,
          500
        );
      }
      if (currentOffset > chunk.segments.length) {
        throw new TranscriptPaginationError(
          'INVALID_CURSOR',
          `Cursor segmentOffset ${currentOffset} exceeds chunk ${currentChunkIndex} length (${chunk.segments.length}).`,
          400
        );
      }

      const remainingNeeded = pageSize - collected.length;
      const slice = chunk.segments.slice(currentOffset, currentOffset + remainingNeeded);
      collected.push(...slice);

      const consumedUpTo = currentOffset + slice.length;
      if (consumedUpTo < chunk.segments.length) {
        nextChunkIndex = currentChunkIndex;
        nextOffset = consumedUpTo;
        hasMore = true;
        break;
      }

      currentChunkIndex += 1;
      currentOffset = 0;
      nextChunkIndex = currentChunkIndex;
      nextOffset = 0;
      hasMore = currentChunkIndex < versionMetadata.chunkCount;
    }

    const nextCursor = hasMore
      ? encodeTranscriptCursor(
          {
            recordingId: recording.id,
            version: targetVersion,
            chunkIndex: nextChunkIndex,
            segmentOffset: nextOffset,
            mode: 'versioned_chunks',
          },
          cursorSecret
        )
      : null;

    return {
      recordingId: recording.id,
      version: targetVersion,
      source: 'versioned_chunks',
      storageMode: versionMetadata.storageMode,
      versionMetadata,
      segments: collected,
      nextCursor,
      hasMore,
      pageSize,
    };
  }

  // Legacy inline fallback (version 0)
  const decodedCursor = cursor
    ? decodeAndValidateTranscriptCursor({
        cursor,
        expectedRecordingId: recording.id,
        expectedVersion: 0,
        expectedMode: 'legacy_inline',
        cursorSecret,
      })
    : null;

  const allLegacy = resolveLegacySegmentsWithSyntheticIds(
    recording.id,
    recording.transcript ?? []
  );
  const startOffset = decodedCursor ? decodedCursor.segmentOffset : 0;
  if (decodedCursor && (decodedCursor.chunkIndex !== 0 || startOffset > allLegacy.length)) {
    throw new TranscriptPaginationError(
      'INVALID_CURSOR',
      'Legacy cursor offset is out of bounds.',
      400
    );
  }

  const pageSegments = allLegacy.slice(startOffset, startOffset + pageSize);
  const nextOffset = startOffset + pageSegments.length;
  const hasMore = nextOffset < allLegacy.length;
  const nextCursor = hasMore
    ? encodeTranscriptCursor(
        {
          recordingId: recording.id,
          version: 0,
          chunkIndex: 0,
          segmentOffset: nextOffset,
          mode: 'legacy_inline',
        },
        cursorSecret
      )
    : null;

  return {
    recordingId: recording.id,
    version: 0,
    source: 'legacy_inline',
    storageMode: recording.transcriptStorageMode ?? 'inline_v1',
    versionMetadata: null,
    segments: pageSegments,
    nextCursor,
    hasMore,
    pageSize,
  };
}

export async function loadAllTranscriptSegmentsForExport(params: {
  recording: Pick<
    AudioToTextRecord,
    'id' | 'activeTranscriptVersion' | 'transcriptStorageMode' | 'transcript'
  >;
  chunkReader: TranscriptChunkReader;
  requestedVersion?: number;
  pageSize?: number;
  maxPages?: number;
  maxTotalSegments?: number;
  cursorSecret: string;
}): Promise<{
  version: number;
  source: 'versioned_chunks' | 'legacy_inline';
  segments: VersionedTranscriptSegment[];
}> {
  const maxPages = params.maxPages ?? DEFAULT_EXPORT_MAX_PAGES;
  const maxTotalSegments = params.maxTotalSegments ?? DEFAULT_EXPORT_MAX_SEGMENTS;
  const pageSize = validatePageSize(params.pageSize ?? MAX_TRANSCRIPT_PAGE_SIZE);

  const allSegments: VersionedTranscriptSegment[] = [];
  let cursor: string | undefined = undefined;
  let pages = 0;
  let resolvedVersion = 0;
  let resolvedSource: 'versioned_chunks' | 'legacy_inline' = 'legacy_inline';
  let expectedVersionSegmentCount: number | null = null;

  while (true) {
    if (pages >= maxPages) {
      throw new TranscriptPaginationError(
        'EXPORT_BOUND_EXCEEDED',
        `Transcript export exceeded maximum page bound (${maxPages} pages).`,
        413
      );
    }

    const page = await getPaginatedTranscript({
      recording: params.recording,
      chunkReader: params.chunkReader,
      requestedVersion: params.requestedVersion,
      cursor,
      pageSize,
      cursorSecret: params.cursorSecret,
    });

    resolvedVersion = page.version;
    resolvedSource = page.source;
    if (page.versionMetadata && typeof page.versionMetadata.segmentCount === 'number') {
      expectedVersionSegmentCount = page.versionMetadata.segmentCount;
    }
    allSegments.push(...page.segments);
    pages += 1;

    if (allSegments.length > maxTotalSegments) {
      throw new TranscriptPaginationError(
        'EXPORT_BOUND_EXCEEDED',
        `Transcript export exceeded maximum segment bound (${maxTotalSegments} segments).`,
        413
      );
    }

    if (!page.hasMore) {
      break;
    }
    if (!page.nextCursor) {
      throw new TranscriptPaginationError(
        'INCONSISTENT_CHUNK',
        'Transcript pagination indicated hasMore=true without nextCursor.',
        500
      );
    }
    cursor = page.nextCursor;
  }

  if (
    resolvedSource === 'versioned_chunks' &&
    expectedVersionSegmentCount !== null &&
    allSegments.length !== expectedVersionSegmentCount
  ) {
    throw new TranscriptPaginationError(
      'INCONSISTENT_CHUNK',
      `Reconstructed segment count (${allSegments.length}) does not match version metadata (${expectedVersionSegmentCount}).`,
      500
    );
  }

  return {
    version: resolvedVersion,
    source: resolvedSource,
    segments: allSegments,
  };
}

