import { resolveSpeakerDisplayName } from './speakerMapping.ts';
import {
  loadAllTranscriptSegmentsForExport,
  TranscriptPaginationError,
  type TranscriptChunkReader,
} from './transcriptPaginationService.ts';

export interface MeetingTranscriptExcerpt {
  speaker: string;
  text: string;
  startTime?: number;
  endTime?: number;
  segmentId?: string;
  segmentIndex?: number;
}

export interface ResolvedTranscriptSegmentMeta {
  segmentIndex: number;
  segmentId?: string;
  startTime?: number;
  endTime?: number;
}

export interface ResolvedMeetingTranscript {
  source: 'legacy_inline' | 'versioned_chunks';
  version?: number;
  totalSegmentCount: number;
  resolvedSegments: ResolvedTranscriptSegmentMeta[];
  excerpts: MeetingTranscriptExcerpt[];
  excerptsTruncated: boolean;
  resolvedSpeakers: string[];
}

export class MeetingTranscriptResolutionError extends Error {
  status: number;
  code: string;

  constructor(code: string, message: string, status = 500) {
    super(message);
    this.name = 'MeetingTranscriptResolutionError';
    this.code = code;
    this.status = status;
  }
}

export const DEFAULT_MAX_MEETING_EXCERPTS = 25;
export const DEFAULT_MAX_MEETING_EXCERPT_CHARS = 4000;

/**
 * Authoritatively resolves transcript segments for Meeting Summary report generation
 * across inline_v1, chunked_v2, dual_v1_v2, and genuine legacy v1 records.
 *
 * Reuses loadAllTranscriptSegmentsForExport and fails closed when versioned metadata
 * or chunks are missing, unpublished, or inconsistent.
 */
export async function resolveMeetingTranscriptForReport(params: {
  meetingId: string;
  record: any;
  chunkReader?: TranscriptChunkReader;
  cursorSecret?: string;
  maxExcerpts?: number;
  maxExcerptChars?: number;
}): Promise<ResolvedMeetingTranscript> {
  const {
    meetingId,
    record,
    chunkReader,
    cursorSecret,
    maxExcerpts: rawMaxExcerpts,
    maxExcerptChars: rawMaxExcerptChars,
  } = params;

  const maxExcerpts =
    typeof rawMaxExcerpts === 'number' && Number.isFinite(rawMaxExcerpts) && rawMaxExcerpts >= 1
      ? Math.min(Math.floor(rawMaxExcerpts), DEFAULT_MAX_MEETING_EXCERPTS)
      : DEFAULT_MAX_MEETING_EXCERPTS;
  const maxExcerptChars =
    typeof rawMaxExcerptChars === 'number' && Number.isFinite(rawMaxExcerptChars) && rawMaxExcerptChars >= 1
      ? Math.min(Math.floor(rawMaxExcerptChars), DEFAULT_MAX_MEETING_EXCERPT_CHARS)
      : DEFAULT_MAX_MEETING_EXCERPT_CHARS;

  const rawMode = record?.transcriptStorageMode;
  let isLegacyInline = false;

  if (rawMode === 'inline_v1') {
    isLegacyInline = true;
  } else if (rawMode === 'chunked_v2' || rawMode === 'dual_v1_v2') {
    isLegacyInline = false;
  } else if (rawMode === undefined || rawMode === null || rawMode === '') {
    const hasNoVersionMeta =
      record?.activeTranscriptVersion === undefined || record?.activeTranscriptVersion === null;
    const isHistoricalSchema = !record?.schemaVersion || record?.schemaVersion === 1;

    if (hasNoVersionMeta && isHistoricalSchema) {
      // Genuine legacy record (may have inline transcript array or no transcript yet)
      isLegacyInline = true;
    } else {
      throw new MeetingTranscriptResolutionError(
        'INVALID_STORAGE_MODE',
        `Recording "${meetingId}" has missing or inconsistent transcript storage mode.`,
        500
      );
    }
  } else {
    throw new MeetingTranscriptResolutionError(
      'INVALID_STORAGE_MODE',
      `Unknown or inconsistent transcript storage mode "${String(rawMode)}" for recording "${meetingId}".`,
      500
    );
  }

  let rawSegments: any[] = [];
  let source: 'legacy_inline' | 'versioned_chunks' = 'legacy_inline';
  let resolvedVersion: number | undefined = undefined;

  if (isLegacyInline) {
    rawSegments = Array.isArray(record?.transcript) ? record.transcript : [];
  } else {
    const targetVersion = record?.activeTranscriptVersion;
    if (
      targetVersion === undefined ||
      typeof targetVersion !== 'number' ||
      !Number.isInteger(targetVersion) ||
      targetVersion < 1
    ) {
      throw new MeetingTranscriptResolutionError(
        'VERSION_NOT_FOUND',
        `Active transcript version metadata is missing for recording "${meetingId}".`,
        404
      );
    }

    if (!chunkReader) {
      throw new MeetingTranscriptResolutionError(
        'CHUNK_READER_UNAVAILABLE',
        'Transcript chunk reader is not available.',
        500
      );
    }

    const versionMeta = await chunkReader.getVersionMetadata(meetingId, targetVersion);
    if (!versionMeta) {
      throw new MeetingTranscriptResolutionError(
        'VERSION_NOT_FOUND',
        `Active transcript version ${targetVersion} metadata is missing for recording "${meetingId}".`,
        404
      );
    }

    if (versionMeta.published !== true) {
      throw new MeetingTranscriptResolutionError(
        'TRANSCRIPT_NOT_PUBLISHED',
        `Transcript version ${targetVersion} is not published for recording "${meetingId}".`,
        409
      );
    }

    if (versionMeta.recordingId !== meetingId || versionMeta.version !== targetVersion) {
      throw new MeetingTranscriptResolutionError(
        'INCONSISTENT_CHUNK',
        'Transcript version metadata does not match requested recording or version.',
        500
      );
    }

    if (!cursorSecret || cursorSecret.trim().length === 0) {
      throw new MeetingTranscriptResolutionError(
        'CURSOR_SECRET_UNAVAILABLE',
        'Transcript pagination cursor signing is unavailable.',
        500
      );
    }

    const exportResult = await loadAllTranscriptSegmentsForExport({
      recording: {
        id: record.id || meetingId,
        activeTranscriptVersion: record.activeTranscriptVersion,
        transcriptStorageMode: record.transcriptStorageMode,
        transcript: Array.isArray(record.transcript) ? record.transcript : [],
      },
      chunkReader,
      requestedVersion: targetVersion,
      cursorSecret,
    });

    source = exportResult.source;
    resolvedVersion = exportResult.version;
    rawSegments = exportResult.segments;
  }

  const speakerSet = new Set<string>();
  const normalizedSegments: MeetingTranscriptExcerpt[] = rawSegments.map((seg: any, idx: number) => {
    const speaker = resolveSpeakerDisplayName(record?.speakerMap, seg?.speaker);
    if (speaker) speakerSet.add(speaker);
    return {
      speaker,
      text: typeof seg?.text === 'string' ? seg.text : '',
      segmentIndex: idx,
      ...(typeof seg?.segmentId === 'string' && seg.segmentId.trim()
        ? { segmentId: seg.segmentId.trim() }
        : typeof seg?.id === 'string' && seg.id.trim()
          ? { segmentId: seg.id.trim() }
          : {}),
      ...(typeof seg?.startTime === 'number' && Number.isFinite(seg.startTime)
        ? { startTime: seg.startTime }
        : {}),
      ...(typeof seg?.endTime === 'number' && Number.isFinite(seg.endTime)
        ? { endTime: seg.endTime }
        : {}),
    };
  });

  // Build bounded excerpts from non-empty segments without fabricating content
  const nonEmptySegments = normalizedSegments.filter((s) => s.text.trim().length > 0);
  const excerpts: MeetingTranscriptExcerpt[] = [];
  let charCount = 0;
  let excerptsTruncated = false;

  for (const seg of nonEmptySegments) {
    if (excerpts.length >= maxExcerpts) {
      excerptsTruncated = true;
      break;
    }
    const remaining = maxExcerptChars - charCount;
    if (remaining <= 0) {
      excerptsTruncated = true;
      break;
    }
    if (seg.text.length > remaining) {
      excerpts.push({
        ...seg,
        text: `${seg.text.slice(0, Math.max(0, remaining - 1))}…`,
      });
      charCount += remaining;
      excerptsTruncated = true;
      break;
    }
    excerpts.push(seg);
    charCount += seg.text.length;
  }

  return {
    source,
    ...(resolvedVersion !== undefined ? { version: resolvedVersion } : {}),
    totalSegmentCount: normalizedSegments.length,
    resolvedSegments: normalizedSegments.map((s, idx) => ({
      segmentIndex: typeof s.segmentIndex === 'number' ? s.segmentIndex : idx,
      ...(typeof s.segmentId === 'string' && s.segmentId ? { segmentId: s.segmentId } : {}),
      ...(typeof s.startTime === 'number' ? { startTime: s.startTime } : {}),
      ...(typeof s.endTime === 'number' ? { endTime: s.endTime } : {}),
    })),
    excerpts,
    excerptsTruncated,
    resolvedSpeakers: Array.from(speakerSet),
  };
}

export { TranscriptPaginationError };

/**
 * Fetches linked tasks for a meeting summary bounded by maxTasks using maxTasks + 1
 * lookahead so exact-limit counts do not emit false-positive truncation warnings.
 */
export async function collectMeetingLinkedTasks(
  firestoreDb: any,
  meetingId: string,
  maxTasks: number
): Promise<{ tasks: any[]; isTruncated: boolean }> {
  const effectiveMax = Math.max(1, Math.floor(maxTasks));
  const tSnap = await firestoreDb
    .collection('tasks')
    .where('sourceRecordingId', '==', meetingId)
    .limit(effectiveMax + 1)
    .get();

  const docs = Array.isArray(tSnap?.docs) ? tSnap.docs : [];
  const isTruncated = docs.length > effectiveMax;
  const tasks = docs.slice(0, effectiveMax).map((d: any) => {
    const td = typeof d.data === 'function' ? d.data() : d.data || {};
    return {
      id: d.id,
      title: td.title || '',
      assigneeName: td.assigneeName || '',
      assigneeEmail: td.assigneeEmail || '',
      status: td.status || 'pending',
      priority: td.priority || 'medium',
      dueDate: td.dueDate || '',
      resolution: td.resolution || null,
      resolutionOutcome: td.resolutionOutcome || null,
    };
  });

  return { tasks, isTruncated };
}
