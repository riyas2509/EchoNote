import type { AudioToTextRecord, TranscriptSegment, TranscriptVersionMetadata, VersionedTranscriptSegment } from '../types';
import { apiFetch, safeApiJson } from './apiClient';
import { resolveSpeakerDisplayName } from './speakerMapping';
import type { ExportTranscriptSegment, TranscriptExportOptions } from '../services/downloadService';
import { resolveExportLanguageOptions } from './languageUtils';

export interface ClientPaginatedTranscriptPage {
  recordingId: string;
  version: number;
  source: 'versioned_chunks' | 'legacy_inline';
  versionMetadata?: TranscriptVersionMetadata | null;
  segments: VersionedTranscriptSegment[];
  nextCursor: string | null;
  hasMore: boolean;
  pageSize: number;
}

export function isChunkedVersionedRecording(
  record: Pick<AudioToTextRecord, 'activeTranscriptVersion' | 'transcriptStorageMode'>
): boolean {
  return (
    typeof record.activeTranscriptVersion === 'number' &&
    record.activeTranscriptVersion > 0 &&
    record.transcriptStorageMode !== 'inline_v1'
  );
}

/**
 * Merges incoming paginated segments into an existing list without duplicating segments
 * on retry or repeated page requests, preserving chronological order.
 */
export function mergeTranscriptSegments(
  existing: VersionedTranscriptSegment[],
  incoming: VersionedTranscriptSegment[]
): VersionedTranscriptSegment[] {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((s) => s.segmentId));
  const merged = [...existing];
  for (const seg of incoming) {
    if (!seen.has(seg.segmentId)) {
      seen.add(seg.segmentId);
      merged.push(seg);
    }
  }
  return merged;
}

export async function fetchTranscriptPage(params: {
  recordingId: string;
  version?: number;
  cursor?: string | null;
  limit?: number;
  fetcher?: typeof apiFetch;
}): Promise<ClientPaginatedTranscriptPage> {
  const fetcher = params.fetcher ?? apiFetch;
  const query = new URLSearchParams();
  if (params.version !== undefined) query.set('version', String(params.version));
  if (params.cursor) query.set('cursor', params.cursor);
  if (params.limit !== undefined) query.set('limit', String(params.limit));

  const qs = query.toString();
  const url = `/api/recordings/${encodeURIComponent(params.recordingId)}/transcript${qs ? `?${qs}` : ''}`;
  const response = await fetcher(url, { method: 'GET' });
  const contentType = response.headers?.get?.('content-type') || '';
  if (contentType.toLowerCase().includes('text/html')) {
    throw new Error(`Server returned an HTML page (HTTP ${response.status}) instead of JSON when loading transcript page.`);
  }
  const data = await safeApiJson<ClientPaginatedTranscriptPage>(response);
  if (!data || !Array.isArray(data.segments)) {
    throw new Error('Server returned an empty or invalid transcript page response.');
  }
  return data;
}

/**
 * Guards against stale responses when the user switches recordings or accounts
 * while a paginated transcript request is in flight.
 */
export class TranscriptRequestGuard {
  private epoch = 0;
  private activeKey = '';

  beginRequest(recordingId: string, accountKey: string): { token: number; key: string } {
    const key = `${accountKey}:${recordingId}`;
    if (key !== this.activeKey) {
      this.activeKey = key;
    }
    this.epoch += 1;
    return { token: this.epoch, key };
  }

  invalidate(): void {
    this.epoch += 1;
    this.activeKey = '';
  }

  isCurrent(token: number, key: string): boolean {
    return this.epoch === token && this.activeKey === key;
  }
}

/**
 * Loads the complete transcript for TXT/DOCX export with authoritative language options.
 * - For legacy inline recordings: uses inline `record.transcript`.
 * - For versioned/chunked recordings: retrieves all pages up to bounded limits and
 *   throws explicitly if incomplete or truncated (never exports partial data as complete).
 */
export async function loadExportTranscriptSegments(params: {
  record: Pick<
    AudioToTextRecord,
    'id' | 'activeTranscriptVersion' | 'transcriptStorageMode' | 'transcript' | 'speakerMap' | 'bookmarks'
  > & {
    sourceLanguage?: string;
    targetLanguage?: string;
    targetLanguageStrategy?: string;
  };
  fetcher?: typeof apiFetch;
  pageSize?: number;
  maxPages?: number;
}): Promise<ExportTranscriptSegment[]> {
  const { record, fetcher } = params;
  let rawSegments: TranscriptSegment[];
  let versionMetadata: TranscriptVersionMetadata | null = null;

  if (isChunkedVersionedRecording(record)) {
    const maxPages = params.maxPages ?? 200;
    const pageSize = params.pageSize ?? 200;
    let collected: VersionedTranscriptSegment[] = [];
    let cursor: string | null = null;
    let pages = 0;

    while (true) {
      if (pages >= maxPages) {
        throw new Error(
          `Transcript export exceeded maximum page limit (${maxPages}); refusing partial export.`
        );
      }
      const page = await fetchTranscriptPage({
        recordingId: record.id,
        version: record.activeTranscriptVersion,
        cursor,
        limit: pageSize,
        fetcher,
      });
      if (page.versionMetadata) {
        versionMetadata = page.versionMetadata;
      }
      collected = mergeTranscriptSegments(collected, page.segments);
      pages += 1;
      if (!page.hasMore) {
        break;
      }
      if (!page.nextCursor) {
        throw new Error('Incomplete paginated transcript response (missing nextCursor); refusing partial export.');
      }
      cursor = page.nextCursor;
    }
    rawSegments = collected;
  } else {
    rawSegments = record.transcript || [];
  }

  const exportOptions = resolveExportLanguageOptions(record, versionMetadata);

  const exportSegments: ExportTranscriptSegment[] = rawSegments.map((s, idx) => ({
    speaker: resolveSpeakerDisplayName(record.speakerMap, s.speaker),
    text: s.text,
    startTime: s.startTime,
    endTime: s.endTime,
    isBookmarked: (record.bookmarks || []).some((b) => b.segmentIndex === idx),
  }));

  (exportSegments as any).exportOptions = exportOptions;
  return exportSegments;
}

export function getExportTranscriptOptions(
  segments: ExportTranscriptSegment[],
  fallbackRecord?: Pick<AudioToTextRecord, 'sourceLanguage'> & {
    targetLanguage?: string;
    targetLanguageStrategy?: string;
  }
): TranscriptExportOptions {
  if ((segments as any)?.exportOptions) {
    return (segments as any).exportOptions;
  }
  if (fallbackRecord) {
    return resolveExportLanguageOptions(fallbackRecord);
  }
  return { isTranslation: false };
}

