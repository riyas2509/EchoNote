import { apiFetch } from '../lib/apiClient';
import type {
  AggregatedFolderKeyword,
  AggregatedFolderSpeaker,
  MonitoredSourceAnalytics,
  MonitoredSourceDiscoveryStatus,
} from '../types';

export interface MonitoredSourceFileRecordingInfo {
  id?: string | null;
  status: string | null;
  contentHash: string | null;
  date: string | null;
  speakers: string[];
  speakerMap: Record<string, string>;
  keywordCount: number;
  topKeywords: string[];
  hasSummary: boolean;
  hasTranscript: boolean;
  transcriptVersion?: number | null;
  intelligenceIndexedAt?: string | null;
  intelligenceIndexStatus?: 'indexed' | 'pending' | 'not_eligible' | 'failed' | null;
  error?: string | null;
}

export interface MonitoredSourceFileItem {
  id: string;
  sourceId: string;
  driveFileId: string;
  fileName: string;
  mimeType: string;
  status: MonitoredSourceDiscoveryStatus;
  discoveredAt: string;
  updatedAt: string;
  importedAt: string | null;
  processedAt: string | null;
  contentHash: string | null;
  recordingId: string | null;
  attemptCount: number;
  transcriptVersion?: number | null;
  intelligenceIndexedAt?: string | null;
  intelligenceIndexStatus?: 'indexed' | 'pending' | 'not_eligible' | 'failed' | null;
  error: string | null;
  recording: MonitoredSourceFileRecordingInfo | null;
}

export interface MonitoredSourceFilesPagination {
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
}

export interface MonitoredSourceFilesResponse {
  sourceId: string;
  files: MonitoredSourceFileItem[];
  pagination: MonitoredSourceFilesPagination;
}

export interface FetchMonitoredSourceFilesOptions {
  limit?: number;
  cursor?: string;
  status?: MonitoredSourceDiscoveryStatus;
  filterFileName?: string;
  workspaceId?: string;
}

/**
 * Fetches the paginated file registry for a monitored Google Drive source.
 * Calls GET /api/monitored-sources/:id/files using authenticated apiFetch.
 */
export async function fetchMonitoredSourceFiles(
  sourceId: string,
  options: FetchMonitoredSourceFilesOptions = {}
): Promise<MonitoredSourceFilesResponse> {
  if (!sourceId || typeof sourceId !== 'string') {
    throw new Error('A valid sourceId string is required to fetch monitored source files.');
  }

  const queryParams = new URLSearchParams();

  if (typeof options.limit === 'number') {
    queryParams.set('limit', String(options.limit));
  }

  if (options.cursor && typeof options.cursor === 'string') {
    queryParams.set('cursor', options.cursor);
  }

  if (options.status && typeof options.status === 'string') {
    queryParams.set('status', options.status);
  }

  if (options.filterFileName && typeof options.filterFileName === 'string') {
    queryParams.set('filterFileName', options.filterFileName);
  }

  if (options.workspaceId && typeof options.workspaceId === 'string' && options.workspaceId.trim().length > 0) {
    queryParams.set('workspaceId', options.workspaceId.trim());
  }

  const queryString = queryParams.toString();
  const endpoint = `/api/monitored-sources/${encodeURIComponent(sourceId)}/files${
    queryString ? `?${queryString}` : ''
  }`;

  const response = await apiFetch(endpoint, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    let errorDetail = '';
    try {
      const errBody = await response.json();
      errorDetail = errBody.error || errBody.message || JSON.stringify(errBody);
    } catch {
      try {
        errorDetail = await response.text();
      } catch {
        errorDetail = response.statusText;
      }
    }
    throw new Error(
      `Failed to fetch monitored source files (HTTP ${response.status}): ${
        errorDetail || response.statusText
      }`
    );
  }

  return (await response.json()) as MonitoredSourceFilesResponse;
}

export interface FetchMonitoredSourceAnalyticsOptions {
  workspaceId?: string;
  topKeywordLimit?: number;
}

/**
 * Fetches folder-wide analytics across all recordings for a monitored source.
 * Calls GET /api/monitored-sources/:id/analytics
 */
export async function fetchMonitoredSourceAnalytics(
  sourceId: string,
  options: FetchMonitoredSourceAnalyticsOptions = {}
): Promise<MonitoredSourceAnalytics> {
  if (!sourceId || typeof sourceId !== 'string') {
    throw new Error('A valid sourceId string is required to fetch monitored source analytics.');
  }

  const queryParams = new URLSearchParams();
  if (options.workspaceId && typeof options.workspaceId === 'string' && options.workspaceId.trim().length > 0) {
    queryParams.set('workspaceId', options.workspaceId.trim());
  }
  if (typeof options.topKeywordLimit === 'number') {
    queryParams.set('topKeywordLimit', String(options.topKeywordLimit));
  }

  const queryString = queryParams.toString();
  const endpoint = `/api/monitored-sources/${encodeURIComponent(sourceId)}/analytics${
    queryString ? `?${queryString}` : ''
  }`;

  const response = await apiFetch(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    let errorDetail = '';
    try {
      const errBody = await response.json();
      errorDetail = errBody.error || errBody.message || JSON.stringify(errBody);
    } catch {
      errorDetail = response.statusText;
    }
    throw new Error(`Failed to fetch folder analytics (HTTP ${response.status}): ${errorDetail}`);
  }

  return (await response.json()) as MonitoredSourceAnalytics;
}

export interface FetchMonitoredSourceKeywordsOptions {
  limit?: number;
  cursor?: string;
  search?: string;
  sortBy?: 'occurrences' | 'recordings' | 'alphabetical';
  minOccurrences?: number;
  recordingId?: string;
  workspaceId?: string;
}

export interface MonitoredSourceKeywordsResponse {
  sourceId: string;
  keywords: AggregatedFolderKeyword[];
  pagination: {
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

/**
 * Fetches the aggregated keyword database for a monitored folder.
 * Calls GET /api/monitored-sources/:id/keywords
 */
export async function fetchMonitoredSourceKeywords(
  sourceId: string,
  options: FetchMonitoredSourceKeywordsOptions = {}
): Promise<MonitoredSourceKeywordsResponse> {
  if (!sourceId || typeof sourceId !== 'string') {
    throw new Error('A valid sourceId string is required to fetch monitored source keywords.');
  }

  const queryParams = new URLSearchParams();
  if (typeof options.limit === 'number') queryParams.set('limit', String(options.limit));
  if (options.cursor) queryParams.set('cursor', options.cursor);
  if (options.search) queryParams.set('search', options.search);
  if (options.sortBy) queryParams.set('sortBy', options.sortBy);
  if (typeof options.minOccurrences === 'number') queryParams.set('minOccurrences', String(options.minOccurrences));
  if (options.recordingId) queryParams.set('recordingId', options.recordingId);
  if (options.workspaceId) queryParams.set('workspaceId', options.workspaceId.trim());

  const queryString = queryParams.toString();
  const endpoint = `/api/monitored-sources/${encodeURIComponent(sourceId)}/keywords${
    queryString ? `?${queryString}` : ''
  }`;

  const response = await apiFetch(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    let errorDetail = '';
    try {
      const errBody = await response.json();
      errorDetail = errBody.error || errBody.message || JSON.stringify(errBody);
    } catch {
      errorDetail = response.statusText;
    }
    throw new Error(`Failed to fetch folder keywords (HTTP ${response.status}): ${errorDetail}`);
  }

  return (await response.json()) as MonitoredSourceKeywordsResponse;
}

export interface FetchMonitoredSourceSpeakersOptions {
  limit?: number;
  cursor?: string;
  search?: string;
  recordingId?: string;
  workspaceId?: string;
}

export interface MonitoredSourceSpeakersResponse {
  sourceId: string;
  speakers: AggregatedFolderSpeaker[];
  pagination: {
    total: number;
    hasMore: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

/**
 * Fetches the meeting speaker database for a monitored folder.
 * Calls GET /api/monitored-sources/:id/speakers
 */
export async function fetchMonitoredSourceSpeakers(
  sourceId: string,
  options: FetchMonitoredSourceSpeakersOptions = {}
): Promise<MonitoredSourceSpeakersResponse> {
  if (!sourceId || typeof sourceId !== 'string') {
    throw new Error('A valid sourceId string is required to fetch monitored source speakers.');
  }

  const queryParams = new URLSearchParams();
  if (typeof options.limit === 'number') queryParams.set('limit', String(options.limit));
  if (options.cursor) queryParams.set('cursor', options.cursor);
  if (options.search) queryParams.set('search', options.search);
  if (options.recordingId) queryParams.set('recordingId', options.recordingId);
  if (options.workspaceId) queryParams.set('workspaceId', options.workspaceId.trim());

  const queryString = queryParams.toString();
  const endpoint = `/api/monitored-sources/${encodeURIComponent(sourceId)}/speakers${
    queryString ? `?${queryString}` : ''
  }`;

  const response = await apiFetch(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    let errorDetail = '';
    try {
      const errBody = await response.json();
      errorDetail = errBody.error || errBody.message || JSON.stringify(errBody);
    } catch {
      errorDetail = response.statusText;
    }
    throw new Error(`Failed to fetch folder speakers (HTTP ${response.status}): ${errorDetail}`);
  }

  return (await response.json()) as MonitoredSourceSpeakersResponse;
}

export interface SyncMonitoredFolderOptions {
  workspaceId?: string;
}

export interface SyncMonitoredFolderResponse {
  success: boolean;
  dispatchId?: string;
  status?: string;
  message?: string;
}

/**
 * Triggers a direct synchronization for a monitored Google Drive folder (local development).
 * Calls POST /api/integrations/google-drive/folders/:id/sync
 */
export async function syncMonitoredFolder(
  sourceId: string,
  options: SyncMonitoredFolderOptions = {}
): Promise<SyncMonitoredFolderResponse> {
  if (!sourceId || typeof sourceId !== 'string') {
    throw new Error('A valid sourceId string is required to sync a monitored folder.');
  }

  const queryParams = new URLSearchParams();
  if (options.workspaceId && typeof options.workspaceId === 'string' && options.workspaceId.trim().length > 0) {
    queryParams.set('organizationId', options.workspaceId.trim());
    queryParams.set('workspaceId', options.workspaceId.trim());
  }

  const queryString = queryParams.toString();
  const endpoint = `/api/integrations/google-drive/folders/${encodeURIComponent(sourceId)}/sync${
    queryString ? `?${queryString}` : ''
  }`;

  const response = await apiFetch(endpoint, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    let errorDetail = '';
    let errorCode = '';
    try {
      const errBody = await response.json();
      errorCode = errBody.error || '';
      errorDetail = errBody.message || errBody.error || JSON.stringify(errBody);
    } catch {
      errorDetail = response.statusText;
    }
    const err: any = new Error(`Failed to sync folder (HTTP ${response.status}): ${errorDetail}`);
    err.status = response.status;
    err.code = errorCode;
    throw err;
  }

  return (await response.json()) as SyncMonitoredFolderResponse;
}
