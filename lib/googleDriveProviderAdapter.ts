/**
 * EchoNote Google Drive Provider Adapter
 *
 * Phase 2, Step C.5B.4: Concrete provider adapter implementing Google Drive
 * Changes API delta synchronization, audio eligibility checking, stability window,
 * and streaming download.
 */

import { Readable } from 'node:stream';
import {
  DEFAULT_ALLOWED_AUDIO_MIME_TYPES,
  normalizeAudioMimeType,
} from './uploadSessionService.js';
import {
  MonitoredSourceProviderError,
  type FileEligibilityResult,
  type MonitoredSourceProviderClient,
  type MonitoredSourceTokenProvider,
  type ProviderAuthContext,
  type ProviderChangeItem,
  type ProviderChangesPage,
  type ProviderFileMetadata,
  type ProviderFilesPage,
} from './monitoredSourceProviderClient.js';

export const GOOGLE_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
export const DEFAULT_STABILITY_WINDOW_MS = 60_000; // 60 seconds
export const MAX_AUDIO_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MiB (C.5A cap)
export const GOOGLE_DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
export const GOOGLE_DRIVE_SHORTCUT_MIME_TYPE = 'application/vnd.google-apps.shortcut';
export const MAX_BROWSE_PAGE_SIZE = 100;
export const DEFAULT_BROWSE_PAGE_SIZE = 50;
export const MAX_PAGE_TOKEN_LENGTH = 2048;
export const MAX_BREADCRUMB_DEPTH = 10;

const DRIVE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export type RemoteFolderScope = 'my_drive' | 'shared_with_me' | 'shared_drive';

/**
 * Dedicated pre-registration browsing context.
 * Does not require a monitored-source record ID or Firestore registration.
 */
export interface RemoteBrowseAuthContext {
  credentialRef: string;
  organizationId: string | null;
  userId: string;
}

/**
 * Deterministically maps a pre-registration browsing context to ProviderAuthContext
 * without creating any fake monitored-source documents or schedules.
 */
export function toProviderBrowseAuthContext(
  browseAuth: RemoteBrowseAuthContext
): ProviderAuthContext {
  const cleanCredRef = typeof browseAuth?.credentialRef === 'string' ? browseAuth.credentialRef.trim() : '';
  const cleanUserId = typeof browseAuth?.userId === 'string' ? browseAuth.userId.trim() : '';
  if (!cleanCredRef || !cleanUserId) {
    throw new MonitoredSourceProviderError({
      code: 'AUTHENTICATION_FAILED',
      message: 'Valid credentialRef and userId are required for remote browsing.',
      statusCode: 401,
      retryable: false,
    });
  }
  return {
    sourceId: `browse:${cleanCredRef}`,
    folderId: 'root',
    credentialRef: cleanCredRef,
    organizationId: browseAuth.organizationId ?? null,
    userId: cleanUserId,
  };
}

/**
 * Validates a Google Drive folder or Shared Drive identifier.
 * Rejects whitespace, quotes, slashes, path traversal ('..'), and malformed values.
 */
export function isValidDriveItemId(id: unknown, allowRoot = false): id is string {
  if (typeof id !== 'string') return false;
  if (id.length === 0 || id.trim() !== id) return false;
  if (id.includes('..') || id.includes("'") || id.includes('"') || id.includes('/') || id.includes('\\')) {
    return false;
  }
  if (id === 'root') {
    return allowRoot;
  }
  return DRIVE_ID_PATTERN.test(id);
}

/**
 * Clamps browse pageSize to 1..100, defaulting to 50.
 */
export function validateBrowsePageSize(pageSize?: unknown): number {
  if (pageSize === undefined || pageSize === null || pageSize === '') {
    return DEFAULT_BROWSE_PAGE_SIZE;
  }
  const num = typeof pageSize === 'number' ? pageSize : Number(pageSize);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw new MonitoredSourceProviderError({
      code: 'INVALID_CONFIG',
      message: 'pageSize must be an integer between 1 and 100.',
      statusCode: 400,
      retryable: false,
    });
  }
  return Math.min(Math.max(num, 1), MAX_BROWSE_PAGE_SIZE);
}

/**
 * Validates an opaque Google Drive pagination token (max 2,048 characters).
 */
export function validateBrowsePageToken(pageToken?: unknown): string | undefined {
  if (pageToken === undefined || pageToken === null) {
    return undefined;
  }
  if (typeof pageToken !== 'string') {
    throw new MonitoredSourceProviderError({
      code: 'INVALID_CONFIG',
      message: 'pageToken must be a string.',
      statusCode: 400,
      retryable: false,
    });
  }
  const trimmed = pageToken.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length > MAX_PAGE_TOKEN_LENGTH || /[\x00-\x1F\x7F]/.test(trimmed)) {
    throw new MonitoredSourceProviderError({
      code: 'INVALID_CONFIG',
      message: `pageToken is invalid or exceeds maximum length of ${MAX_PAGE_TOKEN_LENGTH} characters.`,
      statusCode: 400,
      retryable: false,
    });
  }
  return trimmed;
}

export interface ListFoldersOptions {
  scope?: RemoteFolderScope;
  parentId?: string;
  driveId?: string;
  pageToken?: string;
  pageSize?: number;
}

export interface RemoteFolderItem {
  id: string;
  name: string;
  mimeType: string;
  isShortcut: boolean;
  targetFolderId: string | null;
  effectiveFolderId: string;
  targetAccessible: boolean;
  driveId: string | null;
  modifiedTime: string;
}

export interface RemoteFoldersPage {
  folders: RemoteFolderItem[];
  nextPageToken: string | null;
}

export interface ListSharedDrivesOptions {
  pageToken?: string;
  pageSize?: number;
}

export interface RemoteSharedDriveItem {
  id: string;
  name: string;
}

export interface RemoteSharedDrivesPage {
  drives: RemoteSharedDriveItem[];
  nextPageToken: string | null;
}

export interface FolderBreadcrumbSegment {
  id: string;
  name: string;
}

export interface RemoteFolderMetadataWithPath {
  id: string;
  name: string;
  driveId: string | null;
  pathSegments: FolderBreadcrumbSegment[];
}

export interface GoogleDriveHttpClientLike {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export interface GoogleDriveProviderAdapterOptions {
  tokenProvider: MonitoredSourceTokenProvider;
  httpClient?: GoogleDriveHttpClientLike;
  apiBaseUrl?: string;
  stabilityWindowMs?: number;
}

/**
 * Redacts sensitive tokens and optional resource keys from Google Drive error messages.
 */
export function sanitizeProviderErrorMessage(rawMessage: string, resourceKey?: string): string {
  let sanitized = String(rawMessage || '')
    .replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:refresh_token|access_token|client_secret|code|resourceKey)=)[^\s&]+/gi, '$1[REDACTED]')
    .replace(/(X-Goog-Drive-Resource-Keys\s*:\s*)[^\r\n;]+/gi, '$1[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9_\-]+/g, '[REDACTED_ACCESS_TOKEN]')
    .replace(/1\/\/[A-Za-z0-9_\-]+/g, '[REDACTED_REFRESH_TOKEN]');

  if (resourceKey && resourceKey.trim()) {
    sanitized = sanitized.split(resourceKey.trim()).join('[REDACTED_RESOURCE_KEY]');
  }
  return sanitized;
}

/**
 * Classifies Google Drive API response errors into structured MonitoredSourceProviderError.
 */
export async function classifyGoogleDriveError(
  response: Response,
  actionDescription: string,
  resourceKey?: string
): Promise<MonitoredSourceProviderError> {
  const status = response.status;
  let errorBodyText = '';
  let errorJson: any = null;

  try {
    errorBodyText = await response.text();
    errorJson = JSON.parse(errorBodyText);
  } catch {
    // Keep errorBodyText as raw text
  }

  const reason = errorJson?.error?.errors?.[0]?.reason || errorJson?.error?.status || '';
  const rawMessage =
    errorJson?.error?.message ||
    errorBodyText ||
    `Google Drive request failed with HTTP ${status} during ${actionDescription}.`;
  const message = sanitizeProviderErrorMessage(rawMessage, resourceKey);

  const retryAfterHeader = response.headers.get('retry-after');
  let retryAfterSeconds: number | undefined;
  if (retryAfterHeader) {
    const parsed = Number(retryAfterHeader);
    if (!Number.isNaN(parsed) && parsed > 0) {
      retryAfterSeconds = parsed;
    }
  }

  // 1. Invalid or expired page tokens (400 or 410 with startPageTokenExpired / invalidPageToken)
  if (
    status === 410 ||
    (status === 400 &&
      (reason === 'startPageTokenExpired' ||
        reason === 'invalidPageToken' ||
        message.toLowerCase().includes('start page token') ||
        message.toLowerCase().includes('invalid page token') ||
        message.toLowerCase().includes('pagetoken')))
  ) {
    return new MonitoredSourceProviderError({
      code: 'PAGE_TOKEN_EXPIRED',
      message: `Google Drive page token expired or invalid: ${message}`,
      statusCode: status,
      retryable: false,
      originalError: errorJson || errorBodyText,
    });
  }

  // 2. Authentication failure (401)
  if (status === 401) {
    return new MonitoredSourceProviderError({
      code: 'AUTHENTICATION_FAILED',
      message: `Google Drive authentication failed (401 Unauthorized): ${message}`,
      statusCode: 401,
      retryable: false,
      originalError: errorJson || errorBodyText,
    });
  }

  // 3. Rate limiting (429 or 403 rateLimitExceeded / userRateLimitExceeded)
  if (
    status === 429 ||
    (status === 403 &&
      (reason === 'rateLimitExceeded' ||
        reason === 'userRateLimitExceeded' ||
        message.toLowerCase().includes('rate limit')))
  ) {
    return new MonitoredSourceProviderError({
      code: 'RATE_LIMITED',
      message: `Google Drive rate limit exceeded: ${message}`,
      statusCode: status,
      retryable: true,
      retryAfterSeconds: retryAfterSeconds ?? 10,
      originalError: errorJson || errorBodyText,
    });
  }

  // 4. Authorization / Permission failure (403 other)
  if (status === 403) {
    return new MonitoredSourceProviderError({
      code: 'AUTHORIZATION_FAILED',
      message: `Google Drive permission denied (403 Forbidden): ${message}`,
      statusCode: 403,
      retryable: false,
      originalError: errorJson || errorBodyText,
    });
  }

  // 5. Not found (404)
  if (status === 404) {
    return new MonitoredSourceProviderError({
      code: 'NOT_FOUND',
      message: `Google Drive resource not found (404 Not Found): ${message}`,
      statusCode: 404,
      retryable: false,
      originalError: errorJson || errorBodyText,
    });
  }

  // 6. Server failure (5xx)
  if (status >= 500 && status < 600) {
    return new MonitoredSourceProviderError({
      code: 'SERVICE_UNAVAILABLE',
      message: `Google Drive server error (HTTP ${status}): ${message}`,
      statusCode: status,
      retryable: true,
      retryAfterSeconds: retryAfterSeconds ?? 5,
      originalError: errorJson || errorBodyText,
    });
  }

  return new MonitoredSourceProviderError({
    code: 'UNKNOWN',
    message: `Google Drive unexpected error (HTTP ${status}): ${message}`,
    statusCode: status,
    retryable: false,
    originalError: errorJson || errorBodyText,
  });
}

/**
 * Concrete Google Drive Provider Adapter implementing MonitoredSourceProviderClient.
 */
export class GoogleDriveProviderAdapter implements MonitoredSourceProviderClient {
  readonly providerType = 'google_drive' as const;
  private readonly tokenProvider: MonitoredSourceTokenProvider;
  private readonly httpClient: GoogleDriveHttpClientLike;
  private readonly apiBaseUrl: string;
  private readonly stabilityWindowMs: number;

  constructor(options: GoogleDriveProviderAdapterOptions) {
    if (!options?.tokenProvider) {
      throw new Error('GoogleDriveProviderAdapter requires a valid tokenProvider.');
    }
    this.tokenProvider = options.tokenProvider;
    this.httpClient = options.httpClient ?? { fetch: globalThis.fetch.bind(globalThis) };
    this.apiBaseUrl = (options.apiBaseUrl ?? GOOGLE_DRIVE_API_BASE).replace(/\/+$/, '');
    this.stabilityWindowMs = options.stabilityWindowMs ?? DEFAULT_STABILITY_WINDOW_MS;
  }

  /**
   * Helper to execute an authenticated Google Drive API request.
   */
  private async executeRequest(
    auth: ProviderAuthContext,
    urlPath: string,
    actionDescription: string,
    init: RequestInit = {},
    isRetry: boolean = false
  ): Promise<Response> {
    let accessToken: string;
    try {
      accessToken = await this.tokenProvider.getAccessToken(auth);
    } catch (tokenErr: any) {
      if (tokenErr instanceof MonitoredSourceProviderError) {
        throw tokenErr;
      }
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: `Failed to acquire Google Drive access token: ${tokenErr?.message || tokenErr}`,
        statusCode: 401,
        retryable: false,
        originalError: tokenErr,
      });
    }

    if (!accessToken || typeof accessToken !== 'string' || accessToken.trim().length === 0) {
      throw new MonitoredSourceProviderError({
        code: 'AUTHENTICATION_FAILED',
        message: 'Unable to acquire valid Google Drive access token from token provider.',
        statusCode: 401,
        retryable: false,
      });
    }

    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${accessToken.trim()}`);

    const targetUrl = urlPath.startsWith('http') ? urlPath : `${this.apiBaseUrl}${urlPath}`;

    let response: Response;
    try {
      response = await this.httpClient.fetch(targetUrl, {
        ...init,
        headers,
      });
    } catch (netErr: any) {
      throw new MonitoredSourceProviderError({
        code: 'NETWORK_ERROR',
        message: `Network failure connecting to Google Drive during ${actionDescription}: ${netErr?.message || netErr}`,
        retryable: true,
        originalError: netErr,
      });
    }

    // 401 recovery: Invalidate cache and retry at most once
    if (response.status === 401 && !isRetry) {
      if (typeof this.tokenProvider.invalidateToken === 'function') {
        try {
          await this.tokenProvider.invalidateToken(auth);
        } catch {
          // ignore cache invalidation errors
        }
      }
      return this.executeRequest(auth, urlPath, actionDescription, init, true);
    }

    if (!response.ok) {
      throw await classifyGoogleDriveError(response, actionDescription);
    }

    return response;
  }

  /**
   * Acquires the initial startPageToken for delta polling.
   */
  async getStartPageToken(auth: ProviderAuthContext): Promise<string> {
    const query = new URLSearchParams({
      supportsAllDrives: 'true',
    });

    const response = await this.executeRequest(
      auth,
      `/changes/startPageToken?${query.toString()}`,
      'getStartPageToken'
    );

    const data = await response.json() as { startPageToken?: string };
    if (!data.startPageToken || typeof data.startPageToken !== 'string') {
      throw new MonitoredSourceProviderError({
        code: 'UNKNOWN',
        message: 'Google Drive changes/startPageToken returned a response without startPageToken.',
        retryable: false,
      });
    }

    return data.startPageToken;
  }

  /**
   * Lists changes incrementally starting from pageToken.
   */
  async listChanges(
    auth: ProviderAuthContext,
    pageToken: string,
    pageSize = 100
  ): Promise<ProviderChangesPage> {
    const cleanToken = (pageToken || '').trim();
    if (!cleanToken) {
      throw new MonitoredSourceProviderError({
        code: 'INVALID_CONFIG',
        message: 'pageToken must not be empty when calling listChanges.',
        retryable: false,
      });
    }

    const query = new URLSearchParams({
      pageToken: cleanToken,
      pageSize: String(Math.min(Math.max(pageSize, 1), 1000)),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      spaces: 'drive',
      fields:
        'nextPageToken,newStartPageToken,changes(changeType,time,removed,fileId,file(id,name,mimeType,size,modifiedTime,createdTime,trashed,parents,md5Checksum,headRevisionId,driveId,shortcutDetails(targetId,targetMimeType,targetResourceKey)))',
    });

    const response = await this.executeRequest(
      auth,
      `/changes?${query.toString()}`,
      'listChanges'
    );

    const data = (await response.json()) as {
      nextPageToken?: string;
      newStartPageToken?: string;
      changes?: Array<{
        changeType?: string;
        time?: string;
        removed?: boolean;
        fileId?: string;
        file?: any;
      }>;
    };

    const changes: ProviderChangeItem[] = (data.changes || []).map((raw) => {
      const rawFile = raw.file;
      const file: ProviderFileMetadata | undefined = rawFile
        ? {
            id: rawFile.id || raw.fileId || '',
            name: rawFile.name || '',
            mimeType: rawFile.mimeType || '',
            size: Number(rawFile.size) || 0,
            modifiedTime: rawFile.modifiedTime || raw.time || new Date().toISOString(),
            createdTime: rawFile.createdTime,
            trashed: Boolean(rawFile.trashed),
            parents: Array.isArray(rawFile.parents) ? rawFile.parents : [],
            revisionId: rawFile.headRevisionId || rawFile.md5Checksum || null,
            md5Checksum: rawFile.md5Checksum || null,
            driveId: rawFile.driveId || null,
            shortcutDetails: rawFile.shortcutDetails
              ? {
                  targetId: rawFile.shortcutDetails.targetId,
                  targetMimeType: rawFile.shortcutDetails.targetMimeType,
                  targetResourceKey: rawFile.shortcutDetails.targetResourceKey,
                }
              : undefined,
          }
        : undefined;

      return {
        changeType: (raw.changeType === 'drive' ? 'drive' : 'file') as 'file' | 'drive',
        fileId: raw.fileId || rawFile?.id || '',
        removed: Boolean(raw.removed),
        time: raw.time,
        file,
      };
    });

    return {
      changes,
      nextPageToken: data.nextPageToken || null,
      newStartPageToken: data.newStartPageToken || null,
    };
  }

  /**
   * Lists files and folders in a specified parent folder.
   */
  async listFiles(
    auth: ProviderAuthContext,
    options?: {
      folderId?: string;
      pageToken?: string;
      pageSize?: number;
    }
  ): Promise<ProviderFilesPage> {
    const folderId = options?.folderId || auth.folderId;
    const query = new URLSearchParams({
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      spaces: 'drive',
      pageSize: String(Math.min(Math.max(options?.pageSize ?? 100, 1), 1000)),
      fields:
        'nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,trashed,parents,md5Checksum,headRevisionId,driveId,shortcutDetails(targetId,targetMimeType,targetResourceKey))',
    });

    let q = 'trashed = false';
    if (folderId && folderId !== 'root') {
      const sanitizedFolderId = folderId.replace(/'/g, "\\'");
      q += ` and '${sanitizedFolderId}' in parents`;
    }
    query.set('q', q);

    if (options?.pageToken) {
      query.set('pageToken', options.pageToken);
    }

    const response = await this.executeRequest(
      auth,
      `/files?${query.toString()}`,
      'listFiles'
    );

    const data = (await response.json()) as {
      files?: any[];
      nextPageToken?: string;
    };

    const files: ProviderFileMetadata[] = (Array.isArray(data.files) ? data.files : []).map(
      (rawFile: any) => ({
        id: rawFile.id || '',
        name: rawFile.name || '',
        mimeType: rawFile.mimeType || '',
        size: Number(rawFile.size) || 0,
        modifiedTime: rawFile.modifiedTime || new Date().toISOString(),
        createdTime: rawFile.createdTime,
        trashed: Boolean(rawFile.trashed),
        parents: Array.isArray(rawFile.parents) ? rawFile.parents : [],
        revisionId: rawFile.headRevisionId || rawFile.md5Checksum || null,
        md5Checksum: rawFile.md5Checksum || null,
        driveId: rawFile.driveId || null,
        shortcutDetails: rawFile.shortcutDetails
          ? {
              targetId: rawFile.shortcutDetails.targetId,
              targetMimeType: rawFile.shortcutDetails.targetMimeType,
              targetResourceKey: rawFile.shortcutDetails.targetResourceKey,
            }
          : undefined,
      })
    );

    return {
      files,
      nextPageToken: data.nextPageToken || null,
    };
  }

  /**
   * Retrieves file metadata for a specific file ID.
   * Supports optional resourceKey via the X-Goog-Drive-Resource-Keys header without
   * exposing it in URLs, logs, or error messages.
   */
  async getFileMetadata(
    auth: ProviderAuthContext,
    fileId: string,
    options?: { resourceKey?: string }
  ): Promise<ProviderFileMetadata | null> {
    const cleanId = (fileId || '').trim();
    if (!cleanId) return null;

    const query = new URLSearchParams({
      supportsAllDrives: 'true',
      fields:
        'id,name,mimeType,size,modifiedTime,createdTime,trashed,parents,md5Checksum,headRevisionId,driveId,shortcutDetails(targetId,targetMimeType,targetResourceKey)',
    });

    const headers: Record<string, string> = {};
    const rawResourceKey = typeof options?.resourceKey === 'string' ? options.resourceKey.trim() : '';
    if (
      rawResourceKey &&
      rawResourceKey.length <= 256 &&
      !/[\s,\/\\\x00-\x1F\x7F]/.test(rawResourceKey)
    ) {
      headers['X-Goog-Drive-Resource-Keys'] = `${cleanId}/${rawResourceKey}`;
    }

    try {
      const response = await this.executeRequest(
        auth,
        `/files/${encodeURIComponent(cleanId)}?${query.toString()}`,
        'getFileMetadata',
        Object.keys(headers).length > 0 ? { headers } : {}
      );
      const raw = (await response.json()) as any;
      return {
        id: raw.id,
        name: raw.name || '',
        mimeType: raw.mimeType || '',
        size: Number(raw.size) || 0,
        modifiedTime: raw.modifiedTime || new Date().toISOString(),
        createdTime: raw.createdTime,
        trashed: Boolean(raw.trashed),
        parents: Array.isArray(raw.parents) ? raw.parents : [],
        revisionId: raw.headRevisionId || raw.md5Checksum || null,
        md5Checksum: raw.md5Checksum || null,
        driveId: raw.driveId || null,
        shortcutDetails: raw.shortcutDetails
          ? {
              targetId: raw.shortcutDetails.targetId,
              targetMimeType: raw.shortcutDetails.targetMimeType,
              targetResourceKey: raw.shortcutDetails.targetResourceKey,
            }
          : undefined,
      };
    } catch (err: any) {
      if (err instanceof MonitoredSourceProviderError && err.code === 'NOT_FOUND') {
        return null;
      }
      if (err instanceof MonitoredSourceProviderError && rawResourceKey) {
        throw new MonitoredSourceProviderError({
          code: err.code,
          message: sanitizeProviderErrorMessage(err.message, rawResourceKey),
          statusCode: err.statusCode,
          retryable: err.retryable,
          retryAfterSeconds: err.retryAfterSeconds,
          originalError: undefined,
        });
      }
      throw err;
    }
  }

  /**
   * Evaluates audio eligibility based on verified MIME types and metadata.
   */
  isAudioEligible(file: ProviderFileMetadata): FileEligibilityResult {
    if (!file || typeof file !== 'object') {
      return { eligible: false, reason: 'Invalid file metadata.' };
    }

    if (file.trashed) {
      return { eligible: false, reason: 'File is in trash.' };
    }

    if (file.mimeType === 'application/vnd.google-apps.folder') {
      return { eligible: false, reason: 'Item is a folder.' };
    }

    if (file.mimeType === 'application/vnd.google-apps.shortcut') {
      const targetMime = file.shortcutDetails?.targetMimeType;
      if (!targetMime) {
        return { eligible: false, reason: 'Shortcut has no target details.' };
      }
      if (targetMime === 'application/vnd.google-apps.folder') {
        return { eligible: false, reason: 'Shortcut targets a folder.' };
      }
      if (targetMime.startsWith('application/vnd.google-apps.')) {
        return { eligible: false, reason: 'Shortcut targets a Google Workspace document.' };
      }
      const normalizedTargetMime = normalizeAudioMimeType(targetMime);
      if (!DEFAULT_ALLOWED_AUDIO_MIME_TYPES.has(normalizedTargetMime)) {
        return {
          eligible: false,
          reason: `Shortcut target MIME type "${targetMime}" is not an allowed audio format.`,
        };
      }
      if (file.size > MAX_AUDIO_FILE_SIZE_BYTES) {
        return {
          eligible: false,
          reason: `File size (${file.size} bytes) exceeds maximum allowed cap of 100 MiB.`,
        };
      }
      return { eligible: true };
    }

    if (file.mimeType.startsWith('application/vnd.google-apps.')) {
      return { eligible: false, reason: 'Item is a Google Workspace document.' };
    }

    if (!file.mimeType || file.mimeType.trim().length === 0) {
      return { eligible: false, reason: 'Missing MIME type metadata.' };
    }

    const normalizedMime = normalizeAudioMimeType(file.mimeType);
    if (!DEFAULT_ALLOWED_AUDIO_MIME_TYPES.has(normalizedMime)) {
      return {
        eligible: false,
        reason: `MIME type "${file.mimeType}" is not an allowed audio format.`,
      };
    }

    if (file.size <= 0) {
      return { eligible: false, reason: 'File is empty (0 bytes).' };
    }

    if (file.size > MAX_AUDIO_FILE_SIZE_BYTES) {
      return {
        eligible: false,
        reason: `File size (${file.size} bytes) exceeds maximum allowed cap of 100 MiB.`,
      };
    }

    return { eligible: true };
  }

  /**
   * Opens a streaming download for the specified file ID.
   * Does NOT buffer in memory; preserves backpressure and stream error propagation.
   */
  async openFileStream(
    auth: ProviderAuthContext,
    fileId: string
  ): Promise<NodeJS.ReadableStream> {
    const cleanId = (fileId || '').trim();
    if (!cleanId) {
      throw new MonitoredSourceProviderError({
        code: 'NOT_FOUND',
        message: 'fileId must not be empty for openFileStream.',
        statusCode: 404,
        retryable: false,
      });
    }

    const response = await this.executeRequest(
      auth,
      `/files/${encodeURIComponent(cleanId)}?alt=media&supportsAllDrives=true`,
      'openFileStream'
    );

    if (!response.body) {
      throw new MonitoredSourceProviderError({
        code: 'STREAM_READ_FAILED',
        message: `Google Drive response body is empty for file "${fileId}".`,
        retryable: true,
      });
    }

    // Convert Web ReadableStream to Node.js Readable stream
    if (typeof (Readable as any).fromWeb === 'function') {
      return (Readable as any).fromWeb(response.body);
    }

    // Fallback reader
    const reader = response.body.getReader();
    return new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
          } else {
            this.push(Buffer.from(value));
          }
        } catch (streamErr: any) {
          this.destroy(
            new MonitoredSourceProviderError({
              code: 'STREAM_READ_FAILED',
              message: `Stream read failed: ${streamErr?.message || streamErr}`,
              retryable: true,
              originalError: streamErr,
            })
          );
        }
      },
    });
  }

  /**
   * Resolves either a pre-registration RemoteBrowseAuthContext or a ProviderAuthContext.
   */
  private resolveBrowseAuthContext(
    auth: RemoteBrowseAuthContext | ProviderAuthContext
  ): ProviderAuthContext {
    if (auth && typeof auth === 'object' && 'sourceId' in auth && typeof auth.sourceId === 'string') {
      return auth;
    }
    return toProviderBrowseAuthContext(auth as RemoteBrowseAuthContext);
  }

  /**
   * Lists remote Google Drive folders (and verified folder shortcuts) for pre-registration browsing.
   * Does NOT alter listFiles() or worker synchronization behavior.
   */
  async listFolders(
    auth: RemoteBrowseAuthContext | ProviderAuthContext,
    options: ListFoldersOptions = {}
  ): Promise<RemoteFoldersPage> {
    const providerAuth = this.resolveBrowseAuthContext(auth);
    const scope: RemoteFolderScope = options.scope ?? 'my_drive';
    if (scope !== 'my_drive' && scope !== 'shared_with_me' && scope !== 'shared_drive') {
      throw new MonitoredSourceProviderError({
        code: 'INVALID_CONFIG',
        message: 'Invalid browse scope. Must be my_drive, shared_with_me, or shared_drive.',
        statusCode: 400,
        retryable: false,
      });
    }

    const pageSize = validateBrowsePageSize(options.pageSize);
    const pageToken = validateBrowsePageToken(options.pageToken);

    const folderFilter =
      `(mimeType = '${GOOGLE_DRIVE_FOLDER_MIME_TYPE}' or ` +
      `(mimeType = '${GOOGLE_DRIVE_SHORTCUT_MIME_TYPE}' and shortcutDetails.targetMimeType = '${GOOGLE_DRIVE_FOLDER_MIME_TYPE}'))`;

    const query = new URLSearchParams({
      spaces: 'drive',
      pageSize: String(pageSize),
      orderBy: 'folder,name',
      fields:
        'nextPageToken,files(id,name,mimeType,modifiedTime,parents,driveId,shortcutDetails(targetId,targetMimeType,targetResourceKey))',
    });

    if (pageToken) {
      query.set('pageToken', pageToken);
    }

    let q: string;
    if (scope === 'my_drive') {
      const parentId = options.parentId !== undefined && options.parentId !== '' ? options.parentId : 'root';
      if (!isValidDriveItemId(parentId, true)) {
        throw new MonitoredSourceProviderError({
          code: 'INVALID_CONFIG',
          message: 'Invalid parentId for my_drive folder browsing.',
          statusCode: 400,
          retryable: false,
        });
      }
      q = `'${parentId}' in parents and trashed = false and ${folderFilter}`;
    } else if (scope === 'shared_with_me') {
      query.set('supportsAllDrives', 'true');
      query.set('includeItemsFromAllDrives', 'true');
      if (options.parentId !== undefined && options.parentId !== '') {
        if (!isValidDriveItemId(options.parentId, false)) {
          throw new MonitoredSourceProviderError({
            code: 'INVALID_CONFIG',
            message: 'Invalid parentId for shared_with_me folder browsing.',
            statusCode: 400,
            retryable: false,
          });
        }
        q = `'${options.parentId}' in parents and trashed = false and ${folderFilter}`;
      } else {
        q = `sharedWithMe = true and trashed = false and ${folderFilter}`;
      }
    } else {
      // shared_drive
      if (!isValidDriveItemId(options.driveId, false)) {
        throw new MonitoredSourceProviderError({
          code: 'INVALID_CONFIG',
          message: 'Valid driveId is required for shared_drive folder browsing.',
          statusCode: 400,
          retryable: false,
        });
      }
      const cleanDriveId = options.driveId;
      const effectiveParent =
        options.parentId !== undefined && options.parentId !== '' && options.parentId !== 'root'
          ? options.parentId
          : cleanDriveId;
      if (!isValidDriveItemId(effectiveParent, false)) {
        throw new MonitoredSourceProviderError({
          code: 'INVALID_CONFIG',
          message: 'Invalid parentId for shared_drive folder browsing.',
          statusCode: 400,
          retryable: false,
        });
      }
      query.set('supportsAllDrives', 'true');
      query.set('includeItemsFromAllDrives', 'true');
      query.set('corpora', 'drive');
      query.set('driveId', cleanDriveId);
      q = `'${effectiveParent}' in parents and trashed = false and ${folderFilter}`;
    }

    query.set('q', q);

    const response = await this.executeRequest(
      providerAuth,
      `/files?${query.toString()}`,
      'listFolders'
    );

    const data = (await response.json()) as {
      files?: any[];
      nextPageToken?: string;
    };

    const rawFiles = Array.isArray(data.files) ? data.files : [];
    const folders: RemoteFolderItem[] = [];

    for (const rawFile of rawFiles) {
      if (!rawFile || typeof rawFile !== 'object' || !rawFile.id) continue;

      if (rawFile.mimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE) {
        folders.push({
          id: rawFile.id,
          name: rawFile.name || '',
          mimeType: rawFile.mimeType,
          isShortcut: false,
          targetFolderId: null,
          effectiveFolderId: rawFile.id,
          targetAccessible: true,
          driveId: rawFile.driveId || null,
          modifiedTime: rawFile.modifiedTime || new Date().toISOString(),
        });
        continue;
      }

      if (
        rawFile.mimeType === GOOGLE_DRIVE_SHORTCUT_MIME_TYPE &&
        rawFile.shortcutDetails?.targetMimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE
      ) {
        const rawTargetId = rawFile.shortcutDetails?.targetId;
        const rawTargetResourceKey = rawFile.shortcutDetails?.targetResourceKey;
        let targetAccessible = false;
        // Never infer target driveId from the shortcut's containing driveId
        let resolvedDriveId: string | null = null;
        let resolvedTargetId: string | null = isValidDriveItemId(rawTargetId, false) ? rawTargetId : null;

        if (resolvedTargetId) {
          try {
            const targetMeta = await this.getFileMetadata(providerAuth, resolvedTargetId, {
              resourceKey: rawTargetResourceKey,
            });
            if (
              targetMeta &&
              !targetMeta.trashed &&
              targetMeta.mimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE
            ) {
              targetAccessible = true;
              resolvedTargetId = targetMeta.id;
              resolvedDriveId = targetMeta.driveId ?? null;
            }
          } catch (err: any) {
            // Re-throw authentication or rate-limit/service errors; treat 403/404 on target as inaccessible shortcut
            if (
              err instanceof MonitoredSourceProviderError &&
              (err.code === 'AUTHORIZATION_FAILED' || err.code === 'NOT_FOUND')
            ) {
              targetAccessible = false;
            } else {
              throw err;
            }
          }
        }

        folders.push({
          id: rawFile.id,
          name: rawFile.name || '',
          mimeType: rawFile.mimeType,
          isShortcut: true,
          targetFolderId: resolvedTargetId,
          effectiveFolderId: resolvedTargetId || rawFile.id,
          targetAccessible,
          driveId: resolvedDriveId,
          modifiedTime: rawFile.modifiedTime || new Date().toISOString(),
        });
      }
    }

    return {
      folders,
      nextPageToken: data.nextPageToken || null,
    };
  }

  /**
   * Lists Google Shared Drives accessible to the authenticated credential.
   */
  async listSharedDrives(
    auth: RemoteBrowseAuthContext | ProviderAuthContext,
    options: ListSharedDrivesOptions = {}
  ): Promise<RemoteSharedDrivesPage> {
    const providerAuth = this.resolveBrowseAuthContext(auth);
    const pageSize = validateBrowsePageSize(options.pageSize);
    const pageToken = validateBrowsePageToken(options.pageToken);

    const query = new URLSearchParams({
      pageSize: String(pageSize),
      fields: 'nextPageToken,drives(id,name)',
    });
    if (pageToken) {
      query.set('pageToken', pageToken);
    }

    const response = await this.executeRequest(
      providerAuth,
      `/drives?${query.toString()}`,
      'listSharedDrives'
    );

    const data = (await response.json()) as {
      drives?: Array<{ id?: string; name?: string }>;
      nextPageToken?: string;
    };

    const drives: RemoteSharedDriveItem[] = (Array.isArray(data.drives) ? data.drives : [])
      .filter((d) => d && typeof d.id === 'string' && d.id.trim().length > 0)
      .map((d) => ({
        id: d.id!,
        name: d.name || '',
      }));

    return {
      drives,
      nextPageToken: data.nextPageToken || null,
    };
  }

  /**
   * Retrieves folder metadata and bounded ancestor breadcrumb path (max depth 10).
   * Detects cycles and stops safely at inaccessible parents or Shared Drive boundaries.
   */
  async getFolderMetadataWithPath(
    auth: RemoteBrowseAuthContext | ProviderAuthContext,
    folderId: string
  ): Promise<RemoteFolderMetadataWithPath> {
    if (!isValidDriveItemId(folderId, true)) {
      throw new MonitoredSourceProviderError({
        code: 'INVALID_CONFIG',
        message: 'Invalid folderId.',
        statusCode: 400,
        retryable: false,
      });
    }

    if (folderId === 'root') {
      return {
        id: 'root',
        name: 'My Drive',
        driveId: null,
        pathSegments: [{ id: 'root', name: 'My Drive' }],
      };
    }

    const providerAuth = this.resolveBrowseAuthContext(auth);
    let targetMeta = await this.getFileMetadata(providerAuth, folderId);
    if (!targetMeta || targetMeta.trashed) {
      throw new MonitoredSourceProviderError({
        code: 'NOT_FOUND',
        message: 'Google Drive folder not found.',
        statusCode: 404,
        retryable: false,
      });
    }

    // Resolve shortcut target if the requested ID is a folder shortcut
    if (
      targetMeta.mimeType === GOOGLE_DRIVE_SHORTCUT_MIME_TYPE &&
      targetMeta.shortcutDetails?.targetMimeType === GOOGLE_DRIVE_FOLDER_MIME_TYPE &&
      isValidDriveItemId(targetMeta.shortcutDetails?.targetId, false)
    ) {
      const resolved = await this.getFileMetadata(providerAuth, targetMeta.shortcutDetails.targetId, {
        resourceKey: targetMeta.shortcutDetails?.targetResourceKey,
      });
      if (!resolved || resolved.trashed || resolved.mimeType !== GOOGLE_DRIVE_FOLDER_MIME_TYPE) {
        throw new MonitoredSourceProviderError({
          code: 'NOT_FOUND',
          message: 'Shortcut target folder is inaccessible or deleted.',
          statusCode: 404,
          retryable: false,
        });
      }
      targetMeta = resolved;
    } else if (targetMeta.mimeType !== GOOGLE_DRIVE_FOLDER_MIME_TYPE) {
      throw new MonitoredSourceProviderError({
        code: 'INVALID_CONFIG',
        message: 'Requested item is not a Google Drive folder.',
        statusCode: 400,
        retryable: false,
      });
    }

    const pathSegments: FolderBreadcrumbSegment[] = [
      { id: targetMeta.id, name: targetMeta.name || targetMeta.id },
    ];
    const visited = new Set<string>([targetMeta.id]);
    let current = targetMeta;

    while (
      Array.isArray(current.parents) &&
      current.parents.length > 0 &&
      pathSegments.length < MAX_BREADCRUMB_DEPTH
    ) {
      const parentId = current.parents[0];
      if (!isValidDriveItemId(parentId, true) || visited.has(parentId)) {
        break;
      }
      visited.add(parentId);

      // Stop at Shared Drive root boundary
      if (current.driveId && parentId === current.driveId) {
        break;
      }

      if (parentId === 'root') {
        pathSegments.unshift({ id: 'root', name: 'My Drive' });
        break;
      }

      try {
        const parentMeta = await this.getFileMetadata(providerAuth, parentId);
        if (!parentMeta || parentMeta.trashed) {
          break;
        }
        pathSegments.unshift({ id: parentMeta.id, name: parentMeta.name || parentMeta.id });
        current = parentMeta;
      } catch (err: any) {
        if (
          err instanceof MonitoredSourceProviderError &&
          (err.code === 'AUTHORIZATION_FAILED' || err.code === 'NOT_FOUND')
        ) {
          // Stop safely at inaccessible parent boundary
          break;
        }
        throw err;
      }
    }

    return {
      id: targetMeta.id,
      name: targetMeta.name || targetMeta.id,
      driveId: targetMeta.driveId || null,
      pathSegments,
    };
  }
}
