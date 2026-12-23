/**
 * EchoNote Monitored Source Provider Client Abstraction
 *
 * Phase 2, Step C.5B.4: Provider-neutral interface isolating cloud storage
 * provider protocols (Google Drive, OneDrive, etc.) from delta synchronization orchestration.
 */

import type {
  MonitoredSourceRecord,
  MonitoredSourceType,
} from '../types.js';

export interface ProviderAuthContext {
  sourceId: string;
  folderId: string;
  credentialRef?: string | null;
  organizationId: string | null;
  userId: string;
}

export interface ProviderShortcutDetails {
  targetId?: string;
  targetMimeType?: string;
  targetResourceKey?: string;
}

export interface ProviderFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime: string;
  createdTime?: string;
  trashed?: boolean;
  parents?: string[];
  revisionId?: string | null;
  md5Checksum?: string | null;
  webContentLink?: string | null;
  driveId?: string | null;
  shortcutDetails?: ProviderShortcutDetails;
}

export interface ProviderChangeItem {
  changeType: 'file' | 'drive';
  fileId: string;
  removed: boolean;
  time?: string;
  file?: ProviderFileMetadata;
}

export interface ProviderChangesPage {
  changes: ProviderChangeItem[];
  nextPageToken?: string | null;
  newStartPageToken?: string | null;
}

export interface ProviderFilesPage {
  files: ProviderFileMetadata[];
  nextPageToken?: string | null;
}

export type ProviderErrorCode =
  | 'AUTHENTICATION_FAILED'  // 401: Invalid or expired credentials
  | 'AUTHORIZATION_FAILED'   // 403: Forbidden, permission denied
  | 'NOT_FOUND'              // 404: Resource deleted or inaccessible
  | 'RATE_LIMITED'           // 429: Quota or rate limit exceeded
  | 'SERVICE_UNAVAILABLE'    // 5xx: Transient provider server failure
  | 'PAGE_TOKEN_EXPIRED'     // Invalid or expired delta page token
  | 'NETWORK_ERROR'          // Network timeout, socket hang up, DNS error
  | 'STREAM_READ_FAILED'     // Failure reading content stream
  | 'INVALID_CONFIG'         // Configuration missing or invalid
  | 'UNKNOWN';

export class MonitoredSourceProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly originalError?: unknown;

  constructor(params: {
    code: ProviderErrorCode;
    message: string;
    statusCode?: number;
    retryable?: boolean;
    retryAfterSeconds?: number;
    originalError?: unknown;
  }) {
    super(params.message);
    this.name = 'MonitoredSourceProviderError';
    this.code = params.code;
    this.statusCode = params.statusCode;
    this.retryable =
      params.retryable ??
      (params.code === 'RATE_LIMITED' ||
        params.code === 'SERVICE_UNAVAILABLE' ||
        params.code === 'NETWORK_ERROR');
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.originalError = params.originalError;
  }
}

/**
 * Pluggable token provider interface for resolving OAuth access tokens.
 * Keeps raw credentials out of Firestore records and decouples token resolution.
 */
export interface MonitoredSourceTokenProvider {
  getAccessToken(auth: ProviderAuthContext): Promise<string>;
  invalidateToken?(auth: ProviderAuthContext): void | Promise<void>;
}

export interface FileEligibilityResult {
  eligible: boolean;
  reason?: string;
}

/**
 * Universal provider client contract implemented by all storage providers.
 */
export interface MonitoredSourceProviderClient {
  readonly providerType: MonitoredSourceType;

  /**
   * Retrieves an initial delta synchronization token representing the current state.
   */
  getStartPageToken(auth: ProviderAuthContext): Promise<string>;

  /**
   * Retrieves a single page of changes starting from pageToken.
   */
  listChanges(
    auth: ProviderAuthContext,
    pageToken: string,
    pageSize?: number
  ): Promise<ProviderChangesPage>;

  /**
   * Lists files and folders in a specified parent folder.
   */
  listFiles(
    auth: ProviderAuthContext,
    options?: {
      folderId?: string;
      pageToken?: string;
      pageSize?: number;
    }
  ): Promise<ProviderFilesPage>;

  /**
   * Retrieves file metadata for a specific file ID.
   */
  getFileMetadata(
    auth: ProviderAuthContext,
    fileId: string
  ): Promise<ProviderFileMetadata | null>;

  /**
   * Evaluates whether a file is an eligible audio file.
   */
  isAudioEligible(
    file: ProviderFileMetadata
  ): FileEligibilityResult;

  /**
   * Opens a streaming download for the specified file ID.
   */
  openFileStream(
    auth: ProviderAuthContext,
    fileId: string
  ): Promise<NodeJS.ReadableStream>;
}
