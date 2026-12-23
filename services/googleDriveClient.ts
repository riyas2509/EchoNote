/**
 * services/googleDriveClient.ts
 *
 * Dedicated frontend API client for Google Drive OAuth integration.
 * Wraps backend endpoints registered in lib/googleDriveOAuthRoutes.ts:
 *  - GET /api/integrations/google-drive/auth-url
 *  - GET /api/integrations/google-drive/callback
 *  - GET /api/integrations/google-drive/status
 *  - DELETE /api/integrations/google-drive/credentials/:credentialId
 *  - GET /api/integrations/google-drive/folders
 *  - POST /api/integrations/google-drive/folders
 *  - POST /api/integrations/google-drive/folders/:id/pause
 *  - POST /api/integrations/google-drive/folders/:id/resume
 *  - DELETE /api/integrations/google-drive/folders/:id
 *
 * Grounded in backend contracts:
 *  - Never logs OAuth codes, state tokens, access/refresh tokens, or credentials.
 *  - Relies authoritatively on existing apiFetch for Firebase ID token attachment.
 *  - Preserves backend error codes and descriptive messages.
 */

import { apiFetch, parseApiResponse, ApiResponse } from '../lib/apiClient';

// ============================================================================
// Response Contracts (matching lib/googleDriveOAuthRoutes.ts)
// ============================================================================

export interface GoogleDriveAuthUrlResponse {
  url: string;
  state: string;
}

export interface GoogleDriveCallbackResponse {
  success: boolean;
  credentialId: string;
  provider: string;
  connectedAccountEmail: string;
  status: 'active' | 'error' | 'revoked' | string;
  createdAt: string;
  returnUrl?: string;
}

/**
 * Sanitized credential summary matching GET /api/integrations/google-drive/status
 */
export interface GoogleDriveCredentialSummary {
  id: string;
  provider: string;
  connectedAccountEmail: string;
  status: string;
  createdAt: string;
  lastRefreshedAt: string | null;
}

export interface GoogleDriveConnectionStatusResponse {
  connected: boolean;
  provider: 'google_drive';
  organizationId: string | null;
  credentials: GoogleDriveCredentialSummary[];
}

export interface GoogleDriveDisconnectResponse {
  success: boolean;
  status: string;
  credentialId: string;
}

/**
 * Monitored folder metadata matching backend MonitoredSourceRecord summary.
 */
export interface MonitoredFolderSummary {
  id: string;
  organizationId: string | null;
  userId: string;
  sourceType: 'google_drive';
  folderId: string;
  displayName: string;
  status: 'active' | 'paused' | 'disconnected';
  credentialRef: string;
  lastSyncAt?: string | null;
  nextSyncAt?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListMonitoredFoldersResponse {
  folders: MonitoredFolderSummary[];
}

export interface RegisterMonitoredFolderRequest {
  folderId: string;
  displayName?: string;
  credentialId: string;
  organizationId?: string | null;
}

export interface RegisterMonitoredFolderResponse {
  success: boolean;
  folder: MonitoredFolderSummary;
}

export interface FolderLifecycleActionResponse {
  success: boolean;
  status: 'active' | 'paused' | 'disconnected';
  id: string;
  message?: string;
}

// ============================================================================
// Remote Folder Browser Contracts (Milestone 2C.4.5a / 2C.4.5b)
// ============================================================================

export type WorkspaceScope = 'personal' | 'organization';
export type RemoteFolderScope = 'my_drive' | 'shared_with_me' | 'shared_drive';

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

export interface ListRemoteFoldersRequest {
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId?: string | null;
  scope?: RemoteFolderScope;
  parentId?: string;
  driveId?: string;
  pageToken?: string;
  pageSize?: number;
}

export interface ListRemoteFoldersResponse {
  credentialId: string;
  scope: RemoteFolderScope;
  parentId: string | null;
  driveId: string | null;
  folders: RemoteFolderItem[];
  nextPageToken: string | null;
}

export interface RemoteSharedDriveItem {
  id: string;
  name: string;
}

export interface ListRemoteSharedDrivesRequest {
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId?: string | null;
  pageToken?: string;
  pageSize?: number;
}

export interface ListRemoteSharedDrivesResponse {
  credentialId: string;
  drives: RemoteSharedDriveItem[];
  nextPageToken: string | null;
}

export interface FolderBreadcrumbSegment {
  id: string;
  name: string;
}

export interface GetRemoteFolderMetadataRequest {
  folderId: string;
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId?: string | null;
}

export interface RemoteFolderMetadataResponse {
  credentialId: string;
  id: string;
  name: string;
  driveId: string | null;
  pathSegments: FolderBreadcrumbSegment[];
}

// ============================================================================
// Client Methods
// ============================================================================

/**
 * Requests an authenticated Google Drive OAuth authorization URL from the backend.
 *
 * @param organizationId - Optional organization ID for workspace-scoped integrations.
 * @param returnUrl - Optional relative return URL after completion.
 */
export async function getAuthUrl(
  organizationId?: string | null,
  returnUrl?: string
): Promise<ApiResponse<GoogleDriveAuthUrlResponse>> {
  const params = new URLSearchParams();

  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  if (returnUrl && typeof returnUrl === 'string' && returnUrl.trim()) {
    params.set('returnUrl', returnUrl.trim());
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/auth-url${queryString ? `?${queryString}` : ''}`;

  const res = await apiFetch(endpoint, {
    method: 'GET',
  });

  const parsed = await parseApiResponse<GoogleDriveAuthUrlResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Exchanges the OAuth authorization code and state token for encrypted credentials.
 * This consumes the single-use state token on the backend.
 *
 * @param code - Authorization code returned by Google OAuth.
 * @param state - Cryptographically signed state token issued by backend.
 */
export async function exchangeCallback(
  code: string,
  state: string
): Promise<ApiResponse<GoogleDriveCallbackResponse>> {
  const cleanCode = typeof code === 'string' ? code.trim() : '';
  const cleanState = typeof state === 'string' ? state.trim() : '';

  if (!cleanCode) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Authorization code is required.',
      code: 'INVALID_CALLBACK_QUERY',
    };
  }

  if (!cleanState) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'OAuth state parameter is required.',
      code: 'INVALID_CALLBACK_QUERY',
    };
  }

  const params = new URLSearchParams({
    code: cleanCode,
    state: cleanState,
  });

  const endpoint = `/api/integrations/google-drive/callback?${params.toString()}`;

  const res = await apiFetch(endpoint, {
    method: 'GET',
  });

  const parsed = await parseApiResponse<GoogleDriveCallbackResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Retrieves sanitized Google Drive connection status for the current user and optional organization.
 * Note: The status endpoint returns credentials belonging only to the authenticated caller.
 *
 * @param organizationId - Optional organization ID for workspace-scoped integrations.
 */
export async function getConnectionStatus(
  organizationId?: string | null
): Promise<ApiResponse<GoogleDriveConnectionStatusResponse>> {
  const params = new URLSearchParams();

  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/status${queryString ? `?${queryString}` : ''}`;

  const res = await apiFetch(endpoint, {
    method: 'GET',
  });

  const parsed = await parseApiResponse<GoogleDriveConnectionStatusResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Disconnects a Google Drive credential and pauses any active monitored sources associated with it.
 * Note: Disconnect changes local credential status to 'revoked' and does not delete the document.
 *
 * @param credentialId - The ID of the credential to disconnect.
 * @param organizationId - Optional organization ID for workspace-scoped credentials.
 */
export async function disconnectCredential(
  credentialId: string,
  organizationId?: string | null
): Promise<ApiResponse<GoogleDriveDisconnectResponse>> {
  const cleanCredId = typeof credentialId === 'string' ? credentialId.trim() : '';

  if (!cleanCredId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Credential ID is required.',
      code: 'INVALID_CREDENTIAL_ID',
    };
  }

  const params = new URLSearchParams();
  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/credentials/${encodeURIComponent(cleanCredId)}${
    queryString ? `?${queryString}` : ''
  }`;

  const res = await apiFetch(endpoint, {
    method: 'DELETE',
  });

  const parsed = await parseApiResponse<GoogleDriveDisconnectResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

// ============================================================================
// Monitored Folder Client Methods (Milestone 2C.4.1)
// ============================================================================

/**
 * Lists registered monitored Google Drive folders authorized for the caller.
 *
 * @param organizationId - Optional organization ID for workspace-scoped folders.
 * @param includeDisconnected - Optional flag to include disconnected/deactivated folders.
 */
export async function listMonitoredFolders(
  organizationId?: string | null,
  includeDisconnected?: boolean
): Promise<ApiResponse<ListMonitoredFoldersResponse>> {
  const params = new URLSearchParams();

  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  if (includeDisconnected === true) {
    params.set('includeDisconnected', 'true');
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/folders${queryString ? `?${queryString}` : ''}`;

  const res = await apiFetch(endpoint, {
    method: 'GET',
  });

  const parsed = await parseApiResponse<ListMonitoredFoldersResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Registers a Google Drive folder for automated monitoring.
 *
 * @param params - Registration payload containing folderId, credentialId, optional displayName, and organizationId.
 */
export async function registerMonitoredFolder(
  params: RegisterMonitoredFolderRequest
): Promise<ApiResponse<RegisterMonitoredFolderResponse>> {
  const cleanFolderId = typeof params?.folderId === 'string' ? params.folderId.trim() : '';
  const cleanCredId = typeof params?.credentialId === 'string' ? params.credentialId.trim() : '';

  if (!cleanFolderId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Folder ID is required.',
      code: 'INVALID_FOLDER_ID',
    };
  }

  if (!cleanCredId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Credential ID is required.',
      code: 'CREDENTIAL_REQUIRED',
    };
  }

  const queryParams = new URLSearchParams();
  if (params.organizationId && typeof params.organizationId === 'string' && params.organizationId.trim()) {
    queryParams.set('organizationId', params.organizationId.trim());
  }

  const body: Record<string, string> = {
    folderId: cleanFolderId,
    credentialId: cleanCredId,
  };

  if (params.displayName && typeof params.displayName === 'string' && params.displayName.trim()) {
    body.displayName = params.displayName.trim();
  }

  const queryString = queryParams.toString();
  const endpoint = `/api/integrations/google-drive/folders${queryString ? `?${queryString}` : ''}`;

  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const parsed = await parseApiResponse<RegisterMonitoredFolderResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Pauses automated monitoring for a folder.
 *
 * @param monitoredFolderId - Identifier of the monitored folder record to pause.
 * @param organizationId - Optional organization ID for workspace-scoped folders.
 */
export async function pauseMonitoredFolder(
  monitoredFolderId: string,
  organizationId?: string | null
): Promise<ApiResponse<FolderLifecycleActionResponse>> {
  const cleanMonitoredFolderId = typeof monitoredFolderId === 'string' ? monitoredFolderId.trim() : '';

  if (!cleanMonitoredFolderId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Folder ID is required.',
      code: 'INVALID_FOLDER_ID',
    };
  }

  const params = new URLSearchParams();
  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/folders/${encodeURIComponent(cleanMonitoredFolderId)}/pause${
    queryString ? `?${queryString}` : ''
  }`;

  const res = await apiFetch(endpoint, {
    method: 'POST',
  });

  const parsed = await parseApiResponse<FolderLifecycleActionResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Resumes automated monitoring for a paused folder.
 *
 * @param monitoredFolderId - Identifier of the monitored folder record to resume.
 * @param organizationId - Optional organization ID for workspace-scoped folders.
 */
export async function resumeMonitoredFolder(
  monitoredFolderId: string,
  organizationId?: string | null
): Promise<ApiResponse<FolderLifecycleActionResponse>> {
  const cleanMonitoredFolderId = typeof monitoredFolderId === 'string' ? monitoredFolderId.trim() : '';

  if (!cleanMonitoredFolderId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Folder ID is required.',
      code: 'INVALID_FOLDER_ID',
    };
  }

  const params = new URLSearchParams();
  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/folders/${encodeURIComponent(cleanMonitoredFolderId)}/resume${
    queryString ? `?${queryString}` : ''
  }`;

  const res = await apiFetch(endpoint, {
    method: 'POST',
  });

  const parsed = await parseApiResponse<FolderLifecycleActionResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}

/**
 * Deactivates/deletes a monitored folder safely.
 *
 * @param monitoredFolderId - Identifier of the monitored folder record to deactivate.
 * @param organizationId - Optional organization ID for workspace-scoped folders.
 */
export async function deleteMonitoredFolder(
  monitoredFolderId: string,
  organizationId?: string | null
): Promise<ApiResponse<FolderLifecycleActionResponse>> {
  const cleanMonitoredFolderId = typeof monitoredFolderId === 'string' ? monitoredFolderId.trim() : '';

  if (!cleanMonitoredFolderId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Folder ID is required.',
      code: 'INVALID_FOLDER_ID',
    };
  }

  const params = new URLSearchParams();
  if (organizationId && typeof organizationId === 'string' && organizationId.trim()) {
    params.set('organizationId', organizationId.trim());
  }

  const queryString = params.toString();
  const endpoint = `/api/integrations/google-drive/folders/${encodeURIComponent(cleanMonitoredFolderId)}${
    queryString ? `?${queryString}` : ''
  }`;

  const res = await apiFetch(endpoint, {
    method: 'DELETE',
  });

  const parsed = await parseApiResponse<FolderLifecycleActionResponse>(res);

  // Preserve backend error enum from response body if code was not directly set
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }

  return parsed;
}


// ============================================================================
// Remote Folder Browser Client Methods (Milestone 2C.4.5b)
// ============================================================================

function buildRemoteBrowseBaseParams<T>(params: {
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId?: string | null;
  pageToken?: string;
  pageSize?: number;
}):
  | { ok: true; query: URLSearchParams }
  | { ok: false; errorResponse: ApiResponse<T> } {
  const cleanCredId = typeof params?.credentialId === 'string' ? params.credentialId.trim() : '';
  if (!cleanCredId) {
    return {
      ok: false,
      errorResponse: {
        ok: false,
        status: 400,
        data: null,
        error: 'Credential ID is required.',
        code: 'CREDENTIAL_REQUIRED',
      },
    };
  }

  const scope = params?.workspaceScope;
  if (scope !== 'personal' && scope !== 'organization') {
    return {
      ok: false,
      errorResponse: {
        ok: false,
        status: 400,
        data: null,
        error: 'workspaceScope must be "personal" or "organization".',
        code: 'INVALID_WORKSPACE_SCOPE',
      },
    };
  }

  const cleanOrgId = typeof params.organizationId === 'string' ? params.organizationId.trim() : '';
  if (scope === 'organization' && !cleanOrgId) {
    return {
      ok: false,
      errorResponse: {
        ok: false,
        status: 400,
        data: null,
        error: 'organizationId is required when workspaceScope is "organization".',
        code: 'ORGANIZATION_ID_REQUIRED',
      },
    };
  }

  if (scope === 'personal' && cleanOrgId) {
    return {
      ok: false,
      errorResponse: {
        ok: false,
        status: 400,
        data: null,
        error: 'organizationId must not be provided when workspaceScope is "personal".',
        code: 'INVALID_WORKSPACE_SCOPE',
      },
    };
  }

  const query = new URLSearchParams();
  query.set('credentialId', cleanCredId);
  query.set('workspaceScope', scope);
  if (scope === 'organization') {
    query.set('organizationId', cleanOrgId);
  }

  if (typeof params.pageToken === 'string' && params.pageToken.trim()) {
    query.set('pageToken', params.pageToken.trim());
  }

  if (params.pageSize !== undefined) {
    if (!Number.isFinite(params.pageSize) || !Number.isInteger(params.pageSize)) {
      return {
        ok: false,
        errorResponse: {
          ok: false,
          status: 400,
          data: null,
          error: 'pageSize must be an integer.',
          code: 'INVALID_REQUEST',
        },
      };
    }
    query.set('pageSize', String(params.pageSize));
  }

  return { ok: true, query };
}

function preserveBackendErrorCode<T>(parsed: ApiResponse<T>): ApiResponse<T> {
  if (!parsed.ok && !parsed.code && parsed.data && typeof (parsed.data as any).error === 'string') {
    parsed.code = (parsed.data as any).error;
  }
  return parsed;
}

/**
 * Lists remote Google Drive folders for pre-registration browsing.
 */
export async function listRemoteFolders(
  params: ListRemoteFoldersRequest
): Promise<ApiResponse<ListRemoteFoldersResponse>> {
  const base = buildRemoteBrowseBaseParams<ListRemoteFoldersResponse>(params);
  if ('errorResponse' in base) return base.errorResponse;

  const browseScope: RemoteFolderScope = params.scope ?? 'my_drive';
  if (browseScope !== 'my_drive' && browseScope !== 'shared_with_me' && browseScope !== 'shared_drive') {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'scope must be "my_drive", "shared_with_me", or "shared_drive".',
      code: 'INVALID_BROWSE_SCOPE',
    };
  }

  base.query.set('scope', browseScope);

  if (browseScope === 'shared_drive') {
    const cleanDriveId = typeof params.driveId === 'string' ? params.driveId.trim() : '';
    if (!cleanDriveId) {
      return {
        ok: false,
        status: 400,
        data: null,
        error: 'driveId is required when scope is "shared_drive".',
        code: 'INVALID_DRIVE_ID',
      };
    }
    base.query.set('driveId', cleanDriveId);
  }

  if (typeof params.parentId === 'string' && params.parentId.trim()) {
    base.query.set('parentId', params.parentId.trim());
  }

  const endpoint = `/api/integrations/google-drive/remote/folders?${base.query.toString()}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return preserveBackendErrorCode(await parseApiResponse<ListRemoteFoldersResponse>(res));
}

/**
 * Lists Google Shared Drives accessible to the selected credential.
 */
export async function listRemoteSharedDrives(
  params: ListRemoteSharedDrivesRequest
): Promise<ApiResponse<ListRemoteSharedDrivesResponse>> {
  const base = buildRemoteBrowseBaseParams<ListRemoteSharedDrivesResponse>(params);
  if ('errorResponse' in base) return base.errorResponse;

  const endpoint = `/api/integrations/google-drive/remote/drives?${base.query.toString()}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return preserveBackendErrorCode(await parseApiResponse<ListRemoteSharedDrivesResponse>(res));
}

/**
 * Retrieves remote Google Drive folder metadata and bounded ancestor breadcrumb path.
 */
export async function getRemoteFolderMetadata(
  params: GetRemoteFolderMetadataRequest
): Promise<ApiResponse<RemoteFolderMetadataResponse>> {
  const cleanFolderId = typeof params?.folderId === 'string' ? params.folderId.trim() : '';
  if (!cleanFolderId) {
    return {
      ok: false,
      status: 400,
      data: null,
      error: 'Folder ID is required.',
      code: 'INVALID_FOLDER_ID',
    };
  }

  const base = buildRemoteBrowseBaseParams<RemoteFolderMetadataResponse>(params);
  if ('errorResponse' in base) return base.errorResponse;

  const endpoint = `/api/integrations/google-drive/remote/folders/${encodeURIComponent(
    cleanFolderId
  )}?${base.query.toString()}`;
  const res = await apiFetch(endpoint, { method: 'GET' });
  return preserveBackendErrorCode(await parseApiResponse<RemoteFolderMetadataResponse>(res));
}
