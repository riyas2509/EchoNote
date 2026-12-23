/**
 * components/GoogleDriveFolderManager.tsx
 *
 * Encapsulated React component for Google Drive monitored folder management.
 * Milestone 2C.4.3 & 2C.4.3.2: Google Drive Monitored Folders UI & Production Lifecycle Guards
 *
 * Features & Lifecycle Invariants:
 * - Lists monitored folders in current organization (or personal workspace).
 * - Enforces includeDisconnected=true on listing to display existing folder records.
 * - Add Folder modal with strict Google Drive URL / Folder ID parsing.
 * - Pause, resume, and delete actions with ownership-aware action locks.
 * - Per-folder action loading state keyed by composite ${organizationId}:${monitoredFolderId}.
 * - Complete organization-transition and request-generation concurrency guards.
 * - Registration state and modal reset on organization transitions.
 * - Isolated delete confirmation modal with synchronous render-time organization scoping.
 * - Distinguishes between remote Drive folderId and EchoNote monitored-source record ID.
 */

import React, { useState, useEffect, useCallback, useRef, useLayoutEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Folder,
  Plus,
  RefreshCw,
  AlertCircle,
  Check,
  Pause,
  Play,
  Trash2,
  X,
  AlertTriangle,
  ChevronRight,
  HardDrive,
  Users,
  Link2,
  FolderOpen,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  listMonitoredFolders,
  registerMonitoredFolder,
  pauseMonitoredFolder,
  resumeMonitoredFolder,
  deleteMonitoredFolder,
  listRemoteFolders,
  listRemoteSharedDrives,
  getRemoteFolderMetadata,
  MonitoredFolderSummary,
  GoogleDriveCredentialSummary,
  RemoteFolderItem,
  RemoteSharedDriveItem,
  RemoteFolderScope,
  WorkspaceScope,
  RemoteFolderMetadataResponse,
} from '../services/googleDriveClient';

// ============================================================================
// 1. Pure Production Lifecycle Helpers & Utilities
// ============================================================================

/**
 * Parses and validates a Google Drive folder identifier from a raw ID or standard Google Drive URL.
 *
 * Requirements:
 * - Accept raw ID satisfying: ^[a-zA-Z0-9_-]{10,128}$
 * - Accept standard URL: https://drive.google.com/drive/folders/{id}
 * - Accept user-indexed URL: https://drive.google.com/drive/u/{number}/folders/{id}
 * - Require HTTPS protocol
 * - Require exact hostname 'drive.google.com'
 * - Reject credentials embedded in URL
 * - Reject unexpected ports
 * - Reject path traversal tokens ('..')
 * - Reject non-folder paths, unrelated domains, or malformed inputs
 */
export function parseGoogleDriveFolderId(input: string): string | null {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Reject path traversal tokens immediately
  if (trimmed.includes('..')) return null;

  // 1. Try URL parsing
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return null;
    }

    if (parsedUrl.protocol !== 'https:') return null;
    if (parsedUrl.hostname !== 'drive.google.com') return null;
    if (parsedUrl.username || parsedUrl.password) return null;
    if (parsedUrl.port) return null;

    // Supported paths:
    //  /drive/folders/{id}
    //  /drive/u/{number}/folders/{id}
    const standardMatch = parsedUrl.pathname.match(/^\/drive\/folders\/([a-zA-Z0-9_-]+)\/?$/);
    const userIndexedMatch = parsedUrl.pathname.match(/^\/drive\/u\/\d+\/folders\/([a-zA-Z0-9_-]+)\/?$/);

    const extractedId = standardMatch ? standardMatch[1] : (userIndexedMatch ? userIndexedMatch[1] : null);
    if (!extractedId) return null;

    if (/^[a-zA-Z0-9_-]{1,128}$/.test(extractedId)) {
      return extractedId;
    }
    return null;
  }

  // 2. Raw folder ID (1-128 chars matching backend contract)
  if (/^[a-zA-Z0-9_-]{1,128}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

/**
 * Generates an organization-scoped composite key for folder actions and locks.
 */
export function getFolderActionKey(orgId: string | null | undefined, folderId: string): string {
  return `${orgId || 'personal'}:${folderId}`;
}

/**
 * Checks whether a delete confirmation modal state is scoped to the current organization.
 */
export function isDeleteModalScopedToOrg(
  confirmDeleteOrgId: string | null | undefined,
  currentOrgId: string | null | undefined
): boolean {
  return (confirmDeleteOrgId || 'personal') === (currentOrgId || 'personal');
}

/**
 * Action type supported on individual monitored folders.
 */
export type FolderActionType = 'pause' | 'resume' | 'delete';

export interface PendingFolderAction {
  actionType: FolderActionType;
  token: number;
}

export type PendingActionsMap = Record<string, PendingFolderAction>;

/**
 * Sets pending action state for a specific folder action key.
 */
export function setFolderPendingAction(
  prev: PendingActionsMap,
  key: string,
  actionType: FolderActionType,
  token: number
): PendingActionsMap {
  return {
    ...prev,
    [key]: { actionType, token },
  };
}

/**
 * Clears pending action state for a folder key only if the token matches the active operation.
 * Prevents older completed operations from clearing a newer operation's loading state.
 */
export function clearFolderPendingAction(
  prev: PendingActionsMap,
  key: string,
  token: number
): PendingActionsMap {
  if (prev[key]?.token !== token) {
    return prev;
  }
  const next = { ...prev };
  delete next[key];
  return next;
}

/**
 * Evaluates whether an asynchronous callback response is current and safe to commit.
 */
export function isResponseCurrent(
  isMounted: boolean,
  targetOrgId: string | null | undefined,
  latestOrgId: string | null | undefined,
  capturedGen: number,
  currentGen: number
): boolean {
  return isMounted && (targetOrgId || null) === (latestOrgId || null) && capturedGen === currentGen;
}

/**
 * Validates registration input fields prior to lock acquisition and API dispatch.
 */
export function validateFolderRegistrationInput(
  folderInput: string,
  selectedCredId: string,
  activeCreds: GoogleDriveCredentialSummary[]
): {
  valid: boolean;
  error?: string;
  extractedFolderId?: string;
  selectedCred?: GoogleDriveCredentialSummary;
} {
  const extractedFolderId = parseGoogleDriveFolderId(folderInput);
  if (!extractedFolderId) {
    return {
      valid: false,
      error: 'Please provide a valid Google Drive folder URL or 1-128 character folder ID.',
    };
  }

  const selectedCred = activeCreds.find((c) => c.id === selectedCredId);
  if (!selectedCred) {
    return {
      valid: false,
      error: 'Please select an active Google Drive account to associate with this folder.',
    };
  }

  return {
    valid: true,
    extractedFolderId,
    selectedCred,
  };
}

export type RemoteBrowseTab = 'my_drive' | 'shared_drives' | 'shared_with_me';
export type AddFolderMode = 'browse' | 'manual';

export interface BrowseBreadcrumb {
  scope: RemoteFolderScope;
  driveId: string | null;
  folderId: string | null;
  name: string;
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId: string | null;
}

export interface PaginationIdentity {
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId: string | null;
  scope: RemoteFolderScope;
  driveId: string | null;
  parentId: string | null;
}

export interface SharedDrivePaginationIdentity {
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId: string | null;
  listingContext: 'shared_drives';
}

export interface SelectedRemoteFolder {
  folderId: string;
  name: string;
  pathLabel: string;
}

export interface RemoteBrowseState {
  stateOrgId: string | null;
  stateCredId: string;
  activeTab: RemoteBrowseTab;
  selectedSharedDrive: RemoteSharedDriveItem | null;
  sharedDrives: RemoteSharedDriveItem[];
  drivesNextPageToken: string | null;
  drivesPaginationIdentity: SharedDrivePaginationIdentity | null;
  drivesLoading: boolean;
  drivesLoadingMore: boolean;
  breadcrumbs: BrowseBreadcrumb[];
  remoteFolders: RemoteFolderItem[];
  foldersNextPageToken: string | null;
  paginationIdentity: PaginationIdentity | null;
  browseLoading: boolean;
  browseLoadingMore: boolean;
  browseError: string | null;
  selectedRemoteFolder: SelectedRemoteFolder | null;
}

/**
 * Resolves explicit workspaceScope and optional organizationId for remote browse requests.
 * Never includes organizationId for personal scope.
 */
export function resolveWorkspaceScopeParams(organizationId?: string | null): {
  workspaceScope: WorkspaceScope;
  organizationId?: string;
} {
  const cleanOrgId = typeof organizationId === 'string' ? organizationId.trim() : '';
  if (cleanOrgId) {
    return {
      workspaceScope: 'organization',
      organizationId: cleanOrgId,
    };
  }
  return {
    workspaceScope: 'personal',
  };
}

/**
 * Computes a canonical identity string for pagination token binding.
 */
export function getPaginationIdentityKey(identity: PaginationIdentity): string {
  return [
    identity.credentialId,
    identity.workspaceScope,
    identity.organizationId || 'personal',
    identity.scope,
    identity.driveId || '-',
    identity.parentId || '-',
  ].join('|');
}

/**
 * Verifies whether two pagination identities match exactly.
 */
export function isPaginationIdentityMatch(
  a: PaginationIdentity | null | undefined,
  b: PaginationIdentity | null | undefined
): boolean {
  if (!a || !b) return false;
  return getPaginationIdentityKey(a) === getPaginationIdentityKey(b);
}

/**
 * Computes a canonical identity string for Shared Drive pagination token binding.
 */
export function getSharedDrivePaginationIdentityKey(
  identity: SharedDrivePaginationIdentity
): string {
  return [
    identity.credentialId,
    identity.workspaceScope,
    identity.organizationId || 'personal',
    identity.listingContext,
  ].join('|');
}

/**
 * Verifies whether two Shared Drive pagination identities match exactly.
 */
export function isSharedDrivePaginationIdentityMatch(
  a: SharedDrivePaginationIdentity | null | undefined,
  b: SharedDrivePaginationIdentity | null | undefined
): boolean {
  if (!a || !b) return false;
  return getSharedDrivePaginationIdentityKey(a) === getSharedDrivePaginationIdentityKey(b);
}

/**
 * Checks whether the current browseState belongs to the active organization and credential,
 * and verifies the selected credential remains active in the current credentials list.
 * Used at render time to synchronously suppress stale data during identity or status transitions.
 */
export function isBrowseStateScopedToIdentity(
  browseState: RemoteBrowseState,
  currentOrgId: string | null | undefined,
  currentCredId: string,
  activeCreds?: GoogleDriveCredentialSummary[]
): boolean {
  const cleanCredId = currentCredId || '';
  if (!cleanCredId) return false;
  const basicMatch =
    (browseState.stateOrgId || null) === (currentOrgId || null) &&
    browseState.stateCredId === cleanCredId;
  if (!basicMatch) return false;
  if (activeCreds !== undefined) {
    return activeCreds.some((c) => c.id === cleanCredId && c.status === 'active');
  }
  return true;
}

export interface AddFolderModalIdentity {
  isOpen: boolean;
  orgId: string | null;
  credentialId: string;
}

/**
 * Verifies at render/submit time that the Add Folder modal and its registration data
 * belong to the current organization, selected credential, and an active credential.
 */
export function isAddModalScopedToIdentity(
  modalIdentity: AddFolderModalIdentity,
  currentOrgId: string | null | undefined,
  currentCredId: string,
  activeCreds: GoogleDriveCredentialSummary[]
): boolean {
  if (!modalIdentity.isOpen) return false;
  const cleanCredId = currentCredId || '';
  if (!cleanCredId) return false;
  if ((modalIdentity.orgId || null) !== (currentOrgId || null)) return false;
  if (modalIdentity.credentialId !== cleanCredId) return false;
  return activeCreds.some((c) => c.id === cleanCredId && c.status === 'active');
}

/**
 * Synchronously resolves effective Add Folder modal visibility and inputs,
 * suppressing stale modal state immediately on organization or credential mismatch.
 */
export function resolveEffectiveAddModalState(params: {
  modalIdentity: AddFolderModalIdentity;
  currentOrgId: string | null | undefined;
  currentCredId: string;
  activeCreds: GoogleDriveCredentialSummary[];
  addFolderInput: string;
  addDisplayName: string;
  addValidationError: string | null;
}): {
  isOpen: boolean;
  addFolderInput: string;
  addDisplayName: string;
  addValidationError: string | null;
} {
  if (
    !isAddModalScopedToIdentity(
      params.modalIdentity,
      params.currentOrgId,
      params.currentCredId,
      params.activeCreds
    )
  ) {
    return {
      isOpen: false,
      addFolderInput: '',
      addDisplayName: '',
      addValidationError: null,
    };
  }
  return {
    isOpen: true,
    addFolderInput: params.addFolderInput,
    addDisplayName: params.addDisplayName,
    addValidationError: params.addValidationError,
  };
}

/**
 * Validates that a breadcrumb belongs to the current credential, workspaceScope, and organizationId.
 */
export function isBreadcrumbValidForIdentity(
  crumb: BrowseBreadcrumb | null | undefined,
  currentCredId: string,
  currentOrgId: string | null | undefined
): boolean {
  if (!crumb || !currentCredId) return false;
  const expectedScope = resolveWorkspaceScopeParams(currentOrgId);
  return (
    crumb.credentialId === currentCredId &&
    crumb.workspaceScope === expectedScope.workspaceScope &&
    (crumb.organizationId || null) === (expectedScope.organizationId || null)
  );
}

export type BrowseRetryTarget =
  | { kind: 'shared_drives' }
  | {
      kind: 'folder';
      scope: RemoteFolderScope;
      parentId: string | null;
      driveId: string | null;
      breadcrumbs: BrowseBreadcrumb[];
    }
  | { kind: 'reinit'; tab: RemoteBrowseTab };

/**
 * Determines the exact retry target for folder-listing or Shared Drives errors,
 * preserving nested folder breadcrumbs/scope/driveId/parentId and reloading from page 1.
 */
export function resolveRetryActionTarget(
  browseState: RemoteBrowseState,
  currentCredId: string,
  currentOrgId: string | null | undefined,
  activeCreds?: GoogleDriveCredentialSummary[]
): BrowseRetryTarget {
  if (!isBrowseStateScopedToIdentity(browseState, currentOrgId, currentCredId, activeCreds)) {
    return { kind: 'reinit', tab: browseState.activeTab };
  }
  if (browseState.activeTab === 'shared_drives' && browseState.breadcrumbs.length === 0) {
    return { kind: 'shared_drives' };
  }
  const activeCrumb = browseState.breadcrumbs[browseState.breadcrumbs.length - 1];
  if (activeCrumb && isBreadcrumbValidForIdentity(activeCrumb, currentCredId, currentOrgId)) {
    return {
      kind: 'folder',
      scope: activeCrumb.scope,
      parentId: activeCrumb.folderId,
      driveId: activeCrumb.driveId,
      breadcrumbs: browseState.breadcrumbs,
    };
  }
  return { kind: 'reinit', tab: browseState.activeTab };
}

/**
 * Checks whether an async remote-browse response is still current for the active
 * mount, organization, credential, and browse request generation.
 */
export function isBrowseResponseCurrent(params: {
  isMounted: boolean;
  targetOrgId: string | null | undefined;
  latestOrgId: string | null | undefined;
  targetCredId: string;
  latestCredId: string;
  capturedGen: number;
  currentGen: number;
}): boolean {
  return (
    params.isMounted &&
    (params.targetOrgId || null) === (params.latestOrgId || null) &&
    params.targetCredId === params.latestCredId &&
    params.capturedGen === params.currentGen
  );
}

/**
 * Appends incoming remote folders while deduplicating by Drive object ID.
 */
export function mergeUniqueRemoteFolders(
  existing: RemoteFolderItem[],
  incoming: RemoteFolderItem[]
): RemoteFolderItem[] {
  const seen = new Set<string>();
  const merged: RemoteFolderItem[] = [];
  for (const item of existing) {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  for (const item of incoming) {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Appends incoming Shared Drives while deduplicating by drive ID.
 */
export function mergeUniqueSharedDrives(
  existing: RemoteSharedDriveItem[],
  incoming: RemoteSharedDriveItem[]
): RemoteSharedDriveItem[] {
  const seen = new Set<string>();
  const merged: RemoteSharedDriveItem[] = [];
  for (const item of existing) {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  for (const item of incoming) {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Resolves whether a remote folder item (ordinary folder or shortcut) can be selected
 * for monitored-folder registration, returning its effective target folder ID.
 */
export function resolveFolderShortcutSelection(item: RemoteFolderItem | null | undefined): {
  selectable: boolean;
  folderId: string | null;
  displayName: string;
  reason?: string;
} {
  if (!item || typeof item !== 'object') {
    return { selectable: false, folderId: null, displayName: '', reason: 'Invalid folder item.' };
  }
  if (item.isShortcut && !item.targetAccessible) {
    return {
      selectable: false,
      folderId: null,
      displayName: item.name || '',
      reason: 'This folder shortcut points to an inaccessible or deleted folder.',
    };
  }
  const effectiveId = item.isShortcut
    ? (item.effectiveFolderId || item.targetFolderId || '').trim()
    : (item.effectiveFolderId || item.id || '').trim();
  if (!effectiveId) {
    return {
      selectable: false,
      folderId: null,
      displayName: item.name || '',
      reason: 'Folder target identifier is unavailable.',
    };
  }
  return {
    selectable: true,
    folderId: effectiveId,
    displayName: item.name || effectiveId,
  };
}

/**
 * Builds the next explicit breadcrumb entry when navigating into a folder or verified shortcut.
 * Never infers a Shared Drive from an unverified shortcut resource driveId; transitions to
 * shared_drive only when verified target metadata establishes the target's driveId.
 */
export function buildNextBreadcrumbForFolder(params: {
  credentialId: string;
  workspaceScope: WorkspaceScope;
  organizationId: string | null;
  currentScope: RemoteFolderScope;
  currentDriveId: string | null;
  item: RemoteFolderItem;
  verifiedTargetMetadata?: RemoteFolderMetadataResponse | null;
}): { ok: true; breadcrumb: BrowseBreadcrumb } | { ok: false; error: string } {
  const {
    credentialId,
    workspaceScope,
    organizationId,
    currentScope,
    currentDriveId,
    item,
    verifiedTargetMetadata,
  } = params;

  if (item.isShortcut && !item.targetAccessible) {
    return {
      ok: false,
      error: 'Cannot open an inaccessible or deleted folder shortcut.',
    };
  }

  if (item.isShortcut) {
    const targetId = verifiedTargetMetadata?.id || item.effectiveFolderId || item.targetFolderId || '';
    if (!targetId) {
      return { ok: false, error: 'Shortcut target folder ID is missing.' };
    }
    if (verifiedTargetMetadata?.driveId) {
      return {
        ok: true,
        breadcrumb: {
          scope: 'shared_drive',
          driveId: verifiedTargetMetadata.driveId,
          folderId: targetId,
          name: verifiedTargetMetadata.name || item.name || targetId,
          credentialId,
          workspaceScope,
          organizationId,
        },
      };
    }
    return {
      ok: true,
      breadcrumb: {
        scope: 'my_drive',
        driveId: null,
        folderId: targetId,
        name: verifiedTargetMetadata?.name || item.name || targetId,
        credentialId,
        workspaceScope,
        organizationId,
      },
    };
  }

  // Ordinary folder navigation
  if (currentScope === 'shared_drive' && currentDriveId) {
    return {
      ok: true,
      breadcrumb: {
        scope: 'shared_drive',
        driveId: currentDriveId,
        folderId: item.id,
        name: item.name || item.id,
        credentialId,
        workspaceScope,
        organizationId,
      },
    };
  }

  // From my_drive or shared_with_me root, drilling into a folder uses its actual folder ID
  return {
    ok: true,
    breadcrumb: {
      scope: 'my_drive',
      driveId: null,
      folderId: item.id,
      name: item.name || item.id,
      credentialId,
      workspaceScope,
      organizationId,
    },
  };
}

/**
 * Creates a clean initial state for the remote folder browser.
 */
export function createInitialBrowseState(
  activeTab: RemoteBrowseTab = 'my_drive',
  stateOrgId: string | null = null,
  stateCredId: string = ''
): RemoteBrowseState {
  return {
    stateOrgId: stateOrgId || null,
    stateCredId: stateCredId || '',
    activeTab,
    selectedSharedDrive: null,
    sharedDrives: [],
    drivesNextPageToken: null,
    drivesPaginationIdentity: null,
    drivesLoading: false,
    drivesLoadingMore: false,
    breadcrumbs: [],
    remoteFolders: [],
    foldersNextPageToken: null,
    paginationIdentity: null,
    browseLoading: false,
    browseLoadingMore: false,
    browseError: null,
    selectedRemoteFolder: null,
  };
}

/**
 * Produces clean state resets for organization transitions.
 */
export function resetStateOnOrgTransition(): {
  folders: MonitoredFolderSummary[];
  folderListOrgId: string | null;
  error: string | null;
  confirmDeleteState: null;
  pendingActions: PendingActionsMap;
  registering: boolean;
  isAddModalOpen: boolean;
  addModalIdentity: AddFolderModalIdentity;
  addFolderInput: string;
  addDisplayName: string;
  addValidationError: string | null;
  browseState: RemoteBrowseState;
} {
  return {
    folders: [],
    folderListOrgId: null,
    error: null,
    confirmDeleteState: null,
    pendingActions: {},
    registering: false,
    isAddModalOpen: false,
    addModalIdentity: { isOpen: false, orgId: null, credentialId: '' },
    addFolderInput: '',
    addDisplayName: '',
    addValidationError: null,
    browseState: createInitialBrowseState(),
  };
}

/**
 * Ownership-aware lock manager managing monotonically increasing sequence tokens.
 * Clearing locks releases all reservations without resetting the sequence counter,
 * guaranteeing that older requests can never match a newly allocated token.
 */
export class FolderActionLockManager {
  private locks = new Map<string, number>();
  private seq = 0;

  acquire(key: string): number | null {
    if (this.locks.has(key)) return null;
    const token = ++this.seq;
    this.locks.set(key, token);
    return token;
  }

  release(key: string, token: number): boolean {
    if (this.locks.get(key) === token) {
      this.locks.delete(key);
      return true;
    }
    return false;
  }

  isLocked(key: string): boolean {
    return this.locks.has(key);
  }

  getLockToken(key: string): number | undefined {
    return this.locks.get(key);
  }

  clear(): void {
    this.locks.clear();
  }
}

/**
 * Safely formats an ISO timestamp into localized date/time string.
 */
function formatDateTime(isoString?: string | null): string {
  if (!isoString) return 'Never synchronized';
  try {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return 'Never synchronized';
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return 'Never synchronized';
  }
}

// ============================================================================
// 2. Component Props
// ============================================================================

export interface GoogleDriveFolderManagerProps {
  organization?: {
    id: string;
    name: string;
  } | null;
  credentials?: GoogleDriveCredentialSummary[];
  onFolderListChanged?: () => void;
}

// ============================================================================
// 3. Component Implementation
// ============================================================================

export const GoogleDriveFolderManager: React.FC<GoogleDriveFolderManagerProps> = ({
  organization,
  credentials = [],
  onFolderListChanged,
}) => {
  // Folder list state
  const [folders, setFolders] = useState<MonitoredFolderSummary[]>([]);
  const [folderListOrgId, setFolderListOrgId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  // Add Folder Modal State
  const [addModalIdentity, setAddModalIdentity] = useState<AddFolderModalIdentity>({
    isOpen: false,
    orgId: null,
    credentialId: '',
  });
  const [addFolderMode, setAddFolderMode] = useState<AddFolderMode>('browse');
  const [addFolderInput, setAddFolderInput] = useState<string>('');
  const [addDisplayName, setAddDisplayName] = useState<string>('');
  const [addSelectedCredId, setAddSelectedCredId] = useState<string>('');
  const [addValidationError, setAddValidationError] = useState<string | null>(null);
  const [registering, setRegistering] = useState<boolean>(false);
  const [browseState, setBrowseState] = useState<RemoteBrowseState>(() => createInitialBrowseState());

  // Delete Confirmation Modal State
  const [confirmDeleteState, setConfirmDeleteState] = useState<{
    folder: MonitoredFolderSummary;
    orgId: string;
  } | null>(null);

  // Per-folder action loading state: maps composite key `${orgId}:${folderId}` to { actionType, token }
  const [pendingActions, setPendingActions] = useState<PendingActionsMap>({});

  // Concurrency and Lifecycle Guards
  const isMountedRef = useRef<boolean>(true);
  const requestGenerationRef = useRef<number>(0);
  const actionGenerationRef = useRef<number>(0);
  const browseGenerationRef = useRef<number>(0);
  const latestOrgIdRef = useRef<string | undefined>(organization?.id);
  const latestBrowseCredIdRef = useRef<string>('');
  const lockManagerRef = useRef<FolderActionLockManager>(new FolderActionLockManager());

  // Active credentials available for new folder registration
  const activeCreds = credentials.filter((c) => c.status === 'active');

  // Synchronize latest organization ID ref in commit-phase
  useLayoutEffect(() => {
    latestOrgIdRef.current = organization?.id;
    actionGenerationRef.current += 1;
    browseGenerationRef.current += 1;
    lockManagerRef.current.clear();
  }, [organization?.id]);

  useLayoutEffect(() => {
    latestBrowseCredIdRef.current = addSelectedCredId;
  }, [addSelectedCredId]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestGenerationRef.current += 1;
      actionGenerationRef.current += 1;
      browseGenerationRef.current += 1;
      lockManagerRef.current.clear();
    };
  }, []);

  // Keep selected credential valid if credentials disconnect/change
  useEffect(() => {
    if (activeCreds.length === 0) {
      if (addSelectedCredId !== '' || addModalIdentity.isOpen) {
        browseGenerationRef.current += 1;
        setAddSelectedCredId('');
        setAddModalIdentity({ isOpen: false, orgId: null, credentialId: '' });
        setBrowseState(createInitialBrowseState('my_drive', organization?.id || null, ''));
        setAddFolderInput('');
        setAddDisplayName('');
        setAddValidationError(null);
      }
      return;
    }
    const stillActive = activeCreds.some((c) => c.id === addSelectedCredId);
    if (!addSelectedCredId || !stillActive) {
      const nextCredId = activeCreds[0].id;
      browseGenerationRef.current += 1;
      setAddSelectedCredId(nextCredId);
      setAddModalIdentity({ isOpen: false, orgId: null, credentialId: '' });
      setBrowseState(createInitialBrowseState('my_drive', organization?.id || null, nextCredId));
      setAddFolderInput('');
      setAddDisplayName('');
      setAddValidationError(null);
    }
  }, [activeCreds, addSelectedCredId, addModalIdentity.isOpen, organization?.id]);

  // ==========================================================================
  // Fetch Monitored Folders
  // ==========================================================================

  const fetchFolders = useCallback(async () => {
    const targetOrgId = latestOrgIdRef.current;
    const currentGen = ++requestGenerationRef.current;

    setLoading(true);
    setError(null);

    try {
      // Pass true for includeDisconnected to show historical/deactivated records
      const res = await listMonitoredFolders(targetOrgId || null, true);

      // Verify lifecycle validity
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentGen,
          requestGenerationRef.current
        )
      ) {
        return;
      }

      if (res.ok && res.data) {
        setFolders(res.data.folders || []);
        setFolderListOrgId(targetOrgId || null);
        setError(null);
      } else {
        setFolders([]);
        setFolderListOrgId(targetOrgId || null);
        setError(res.error || 'Failed to retrieve monitored folders.');
      }
    } catch (err: any) {
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentGen,
          requestGenerationRef.current
        )
      ) {
        return;
      }
      setFolders([]);
      setFolderListOrgId(targetOrgId || null);
      setError(err?.message || 'An unexpected error occurred while fetching folders.');
    } finally {
      if (
        isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentGen,
          requestGenerationRef.current
        )
      ) {
        setLoading(false);
      }
    }
  }, []);

  // Re-fetch and safely reset all action and modal states on organization change using production helper
  useEffect(() => {
    const reset = resetStateOnOrgTransition();
    setFolders(reset.folders);
    setFolderListOrgId(reset.folderListOrgId);
    setError(reset.error);
    setConfirmDeleteState(reset.confirmDeleteState);
    setPendingActions(reset.pendingActions);
    setRegistering(reset.registering);
    setAddModalIdentity(reset.addModalIdentity);
    setAddFolderInput(reset.addFolderInput);
    setAddDisplayName(reset.addDisplayName);
    setAddValidationError(reset.addValidationError);
    setBrowseState(reset.browseState);

    fetchFolders();

    return () => {
      requestGenerationRef.current += 1;
      browseGenerationRef.current += 1;
    };
  }, [organization?.id, fetchFolders]);

  // ==========================================================================
  // Remote Folder Browser Handlers (Read-Only, Pre-Registration)
  // ==========================================================================

  const loadRemoteFoldersPage = useCallback(
    async (params: {
      credentialId: string;
      scope: RemoteFolderScope;
      parentId: string | null;
      driveId: string | null;
      breadcrumbs: BrowseBreadcrumb[];
      pageToken?: string;
      append?: boolean;
    }) => {
      const targetOrgId = latestOrgIdRef.current;
      const scopeParams = resolveWorkspaceScopeParams(targetOrgId);
      const capturedGen = ++browseGenerationRef.current;
      const targetCredId = params.credentialId;

      if (!targetCredId) return;

      const identity: PaginationIdentity = {
        credentialId: targetCredId,
        workspaceScope: scopeParams.workspaceScope,
        organizationId: scopeParams.organizationId ?? null,
        scope: params.scope,
        driveId: params.driveId,
        parentId: params.parentId,
      };

      setBrowseState((prev) => ({
        ...prev,
        stateOrgId: targetOrgId || null,
        stateCredId: targetCredId,
        breadcrumbs: params.breadcrumbs,
        browseError: null,
        browseLoading: !params.append,
        browseLoadingMore: Boolean(params.append),
        ...(params.append
          ? {}
          : {
              remoteFolders: [],
              foldersNextPageToken: null,
              paginationIdentity: identity,
            }),
      }));

      try {
        const res = await listRemoteFolders({
          credentialId: targetCredId,
          workspaceScope: scopeParams.workspaceScope,
          organizationId: scopeParams.organizationId,
          scope: params.scope,
          parentId: params.parentId ?? undefined,
          driveId: params.driveId ?? undefined,
          pageToken: params.pageToken,
          pageSize: 50,
        });

        if (
          !isBrowseResponseCurrent({
            isMounted: isMountedRef.current,
            targetOrgId,
            latestOrgId: latestOrgIdRef.current,
            targetCredId,
            latestCredId: latestBrowseCredIdRef.current,
            capturedGen,
            currentGen: browseGenerationRef.current,
          })
        ) {
          return;
        }

        if (res.ok && res.data) {
          const incoming = res.data.folders || [];
          setBrowseState((prev) => {
            if (params.append && !isPaginationIdentityMatch(prev.paginationIdentity, identity)) {
              return prev;
            }
            return {
              ...prev,
              remoteFolders: params.append
                ? mergeUniqueRemoteFolders(prev.remoteFolders, incoming)
                : incoming,
              foldersNextPageToken: res.data?.nextPageToken ?? null,
              paginationIdentity: identity,
              browseLoading: false,
              browseLoadingMore: false,
              browseError: null,
            };
          });
        } else {
          const isExpiredToken = res.code === 'INVALID_PAGE_TOKEN';
          setBrowseState((prev) => ({
            ...prev,
            browseLoading: false,
            browseLoadingMore: false,
            foldersNextPageToken: isExpiredToken ? null : prev.foldersNextPageToken,
            browseError: isExpiredToken
              ? 'Folder page expired. Please refresh this folder to continue.'
              : res.error || 'Failed to load remote Google Drive folders.',
          }));
        }
      } catch (err: any) {
        if (
          !isBrowseResponseCurrent({
            isMounted: isMountedRef.current,
            targetOrgId,
            latestOrgId: latestOrgIdRef.current,
            targetCredId,
            latestCredId: latestBrowseCredIdRef.current,
            capturedGen,
            currentGen: browseGenerationRef.current,
          })
        ) {
          return;
        }
        setBrowseState((prev) => ({
          ...prev,
          browseLoading: false,
          browseLoadingMore: false,
          browseError: err?.message || 'Unexpected error loading Google Drive folders.',
        }));
      }
    },
    []
  );

  const loadRemoteSharedDrivesPage = useCallback(
    async (params: { credentialId: string; pageToken?: string; append?: boolean }) => {
      const targetOrgId = latestOrgIdRef.current;
      const scopeParams = resolveWorkspaceScopeParams(targetOrgId);
      const capturedGen = ++browseGenerationRef.current;
      const targetCredId = params.credentialId;

      if (!targetCredId) return;

      const drivesIdentity: SharedDrivePaginationIdentity = {
        credentialId: targetCredId,
        workspaceScope: scopeParams.workspaceScope,
        organizationId: scopeParams.organizationId ?? null,
        listingContext: 'shared_drives',
      };

      setBrowseState((prev) => ({
        ...prev,
        stateOrgId: targetOrgId || null,
        stateCredId: targetCredId,
        browseError: null,
        drivesLoading: !params.append,
        drivesLoadingMore: Boolean(params.append),
        ...(params.append
          ? {}
          : {
              sharedDrives: [],
              drivesNextPageToken: null,
              drivesPaginationIdentity: drivesIdentity,
              selectedSharedDrive: null,
              remoteFolders: [],
              foldersNextPageToken: null,
              paginationIdentity: null,
              breadcrumbs: [],
            }),
      }));

      try {
        const res = await listRemoteSharedDrives({
          credentialId: targetCredId,
          workspaceScope: scopeParams.workspaceScope,
          organizationId: scopeParams.organizationId,
          pageToken: params.pageToken,
          pageSize: 50,
        });

        if (
          !isBrowseResponseCurrent({
            isMounted: isMountedRef.current,
            targetOrgId,
            latestOrgId: latestOrgIdRef.current,
            targetCredId,
            latestCredId: latestBrowseCredIdRef.current,
            capturedGen,
            currentGen: browseGenerationRef.current,
          })
        ) {
          return;
        }

        if (res.ok && res.data) {
          const incoming = res.data.drives || [];
          setBrowseState((prev) => {
            if (
              params.append &&
              (!isSharedDrivePaginationIdentityMatch(prev.drivesPaginationIdentity, drivesIdentity) ||
                prev.activeTab !== 'shared_drives')
            ) {
              return prev;
            }
            return {
              ...prev,
              sharedDrives: params.append
                ? mergeUniqueSharedDrives(prev.sharedDrives, incoming)
                : incoming,
              drivesNextPageToken: res.data?.nextPageToken ?? null,
              drivesPaginationIdentity: drivesIdentity,
              drivesLoading: false,
              drivesLoadingMore: false,
              browseError: null,
            };
          });
        } else {
          const isExpiredToken = res.code === 'INVALID_PAGE_TOKEN';
          setBrowseState((prev) => ({
            ...prev,
            drivesLoading: false,
            drivesLoadingMore: false,
            drivesNextPageToken: isExpiredToken ? null : prev.drivesNextPageToken,
            browseError: isExpiredToken
              ? 'Shared Drives page expired. Please retry to reload Shared Drives.'
              : res.error || 'Failed to load Shared Drives.',
          }));
        }
      } catch (err: any) {
        if (
          !isBrowseResponseCurrent({
            isMounted: isMountedRef.current,
            targetOrgId,
            latestOrgId: latestOrgIdRef.current,
            targetCredId,
            latestCredId: latestBrowseCredIdRef.current,
            capturedGen,
            currentGen: browseGenerationRef.current,
          })
        ) {
          return;
        }
        setBrowseState((prev) => ({
          ...prev,
          drivesLoading: false,
          drivesLoadingMore: false,
          browseError: err?.message || 'Unexpected error loading Shared Drives.',
        }));
      }
    },
    []
  );

  const initializeBrowseTab = useCallback(
    (tab: RemoteBrowseTab, credentialId: string) => {
      if (!credentialId) return;
      const targetOrgId = latestOrgIdRef.current;
      const scopeParams = resolveWorkspaceScopeParams(targetOrgId);
      const orgIdVal = scopeParams.organizationId ?? null;

      setBrowseState((prev) => ({
        ...createInitialBrowseState(tab, orgIdVal, credentialId),
        selectedRemoteFolder: isBrowseStateScopedToIdentity(prev, targetOrgId, credentialId, activeCreds)
          ? prev.selectedRemoteFolder
          : null,
      }));

      if (tab === 'my_drive') {
        const rootCrumb: BrowseBreadcrumb = {
          scope: 'my_drive',
          driveId: null,
          folderId: 'root',
          name: 'My Drive',
          credentialId,
          workspaceScope: scopeParams.workspaceScope,
          organizationId: orgIdVal,
        };
        loadRemoteFoldersPage({
          credentialId,
          scope: 'my_drive',
          parentId: 'root',
          driveId: null,
          breadcrumbs: [rootCrumb],
        });
      } else if (tab === 'shared_with_me') {
        const rootCrumb: BrowseBreadcrumb = {
          scope: 'shared_with_me',
          driveId: null,
          folderId: null,
          name: 'Shared with Me',
          credentialId,
          workspaceScope: scopeParams.workspaceScope,
          organizationId: orgIdVal,
        };
        loadRemoteFoldersPage({
          credentialId,
          scope: 'shared_with_me',
          parentId: null,
          driveId: null,
          breadcrumbs: [rootCrumb],
        });
      } else {
        loadRemoteSharedDrivesPage({ credentialId });
      }
    },
    [loadRemoteFoldersPage, loadRemoteSharedDrivesPage]
  );

  const handleOpenFolderItem = async (item: RemoteFolderItem) => {
    const targetOrgId = latestOrgIdRef.current;
    const scopeParams = resolveWorkspaceScopeParams(targetOrgId);
    const credId = latestBrowseCredIdRef.current;
    if (!credId) return;

    if (item.isShortcut && !item.targetAccessible) {
      return;
    }

    const activeCrumb = browseState.breadcrumbs[browseState.breadcrumbs.length - 1];
    const currentScope: RemoteFolderScope = activeCrumb?.scope ?? 'my_drive';
    const currentDriveId: string | null = activeCrumb?.driveId ?? null;

    let verifiedTargetMetadata: RemoteFolderMetadataResponse | null = null;
    if (item.isShortcut) {
      const targetId = item.effectiveFolderId || item.targetFolderId || '';
      if (!targetId) return;
      const capturedGen = ++browseGenerationRef.current;
      setBrowseState((prev) => ({ ...prev, browseLoading: true, browseError: null }));
      const metaRes = await getRemoteFolderMetadata({
        folderId: targetId,
        credentialId: credId,
        workspaceScope: scopeParams.workspaceScope,
        organizationId: scopeParams.organizationId,
      });
      if (
        !isBrowseResponseCurrent({
          isMounted: isMountedRef.current,
          targetOrgId,
          latestOrgId: latestOrgIdRef.current,
          targetCredId: credId,
          latestCredId: latestBrowseCredIdRef.current,
          capturedGen,
          currentGen: browseGenerationRef.current,
        })
      ) {
        return;
      }
      if (!metaRes.ok || !metaRes.data) {
        setBrowseState((prev) => ({
          ...prev,
          browseLoading: false,
          browseError: metaRes.error || 'Shortcut target folder is inaccessible.',
        }));
        return;
      }
      verifiedTargetMetadata = metaRes.data;
    }

    const next = buildNextBreadcrumbForFolder({
      credentialId: credId,
      workspaceScope: scopeParams.workspaceScope,
      organizationId: scopeParams.organizationId ?? null,
      currentScope,
      currentDriveId,
      item,
      verifiedTargetMetadata,
    });

    if (!next.ok) {
      const errMsg = 'error' in next ? next.error : 'Unable to open folder.';
      setBrowseState((prev) => ({ ...prev, browseLoading: false, browseError: errMsg }));
      return;
    }

    const updatedBreadcrumbs = [...browseState.breadcrumbs, next.breadcrumb];
    await loadRemoteFoldersPage({
      credentialId: credId,
      scope: next.breadcrumb.scope,
      parentId: next.breadcrumb.folderId,
      driveId: next.breadcrumb.driveId,
      breadcrumbs: updatedBreadcrumbs,
    });
  };

  const handleSelectFolderItem = (item: RemoteFolderItem) => {
    const selection = resolveFolderShortcutSelection(item);
    if (!selection.selectable || !selection.folderId) {
      setBrowseState((prev) => ({
        ...prev,
        browseError: selection.reason || 'Selected folder cannot be monitored.',
      }));
      return;
    }

    const trailNames = browseState.breadcrumbs.map((b) => b.name).filter(Boolean);
    const pathLabel = [...trailNames, selection.displayName].join(' / ');

    setBrowseState((prev) => ({
      ...prev,
      browseError: null,
      selectedRemoteFolder: {
        folderId: selection.folderId!,
        name: selection.displayName,
        pathLabel,
      },
    }));
    setAddFolderInput(selection.folderId);
    setAddDisplayName(selection.displayName);
    setAddValidationError(null);
  };

  const handleSelectSharedDrive = (drive: RemoteSharedDriveItem) => {
    const credId = latestBrowseCredIdRef.current;
    if (!credId) return;
    const scopeParams = resolveWorkspaceScopeParams(latestOrgIdRef.current);
    const rootCrumb: BrowseBreadcrumb = {
      scope: 'shared_drive',
      driveId: drive.id,
      folderId: drive.id,
      name: drive.name,
      credentialId: credId,
      workspaceScope: scopeParams.workspaceScope,
      organizationId: scopeParams.organizationId ?? null,
    };
    setBrowseState((prev) => ({
      ...prev,
      selectedSharedDrive: drive,
    }));
    loadRemoteFoldersPage({
      credentialId: credId,
      scope: 'shared_drive',
      parentId: drive.id,
      driveId: drive.id,
      breadcrumbs: [rootCrumb],
    });
  };

  const handleBreadcrumbClick = (index: number) => {
    const credId = latestBrowseCredIdRef.current;
    const currentOrgId = latestOrgIdRef.current;
    if (!credId) return;
    const targetCrumb = browseState.breadcrumbs[index];
    if (!isBreadcrumbValidForIdentity(targetCrumb, credId, currentOrgId)) {
      return;
    }
    const nextBreadcrumbs = browseState.breadcrumbs.slice(0, index + 1);
    loadRemoteFoldersPage({
      credentialId: credId,
      scope: targetCrumb.scope,
      parentId: targetCrumb.folderId,
      driveId: targetCrumb.driveId,
      breadcrumbs: nextBreadcrumbs,
    });
  };

  const handleLoadMoreSharedDrives = () => {
    const credId = latestBrowseCredIdRef.current;
    if (
      !credId ||
      !browseState.drivesNextPageToken ||
      browseState.drivesLoadingMore ||
      browseState.activeTab !== 'shared_drives'
    ) {
      return;
    }
    const scopeParams = resolveWorkspaceScopeParams(latestOrgIdRef.current);
    const currentIdentity: SharedDrivePaginationIdentity = {
      credentialId: credId,
      workspaceScope: scopeParams.workspaceScope,
      organizationId: scopeParams.organizationId ?? null,
      listingContext: 'shared_drives',
    };
    if (!isSharedDrivePaginationIdentityMatch(browseState.drivesPaginationIdentity, currentIdentity)) {
      return;
    }
    loadRemoteSharedDrivesPage({
      credentialId: credId,
      pageToken: browseState.drivesNextPageToken,
      append: true,
    });
  };

  const handleRetryBrowse = () => {
    const credId = latestBrowseCredIdRef.current;
    if (!credId) return;
    const target = resolveRetryActionTarget(browseState, credId, latestOrgIdRef.current, activeCreds);
    if (target.kind === 'shared_drives') {
      loadRemoteSharedDrivesPage({ credentialId: credId });
    } else if (target.kind === 'folder') {
      loadRemoteFoldersPage({
        credentialId: credId,
        scope: target.scope,
        parentId: target.parentId,
        driveId: target.driveId,
        breadcrumbs: target.breadcrumbs,
      });
    } else {
      initializeBrowseTab(target.tab, credId);
    }
  };

  const handleLoadMoreFolders = () => {
    const credId = latestBrowseCredIdRef.current;
    if (!credId || !browseState.foldersNextPageToken || browseState.browseLoadingMore) return;
    const activeCrumb = browseState.breadcrumbs[browseState.breadcrumbs.length - 1];
    if (!activeCrumb) return;
    const scopeParams = resolveWorkspaceScopeParams(latestOrgIdRef.current);
    const currentIdentity: PaginationIdentity = {
      credentialId: credId,
      workspaceScope: scopeParams.workspaceScope,
      organizationId: scopeParams.organizationId ?? null,
      scope: activeCrumb.scope,
      driveId: activeCrumb.driveId,
      parentId: activeCrumb.folderId,
    };
    if (!isPaginationIdentityMatch(browseState.paginationIdentity, currentIdentity)) {
      return;
    }
    loadRemoteFoldersPage({
      credentialId: credId,
      scope: activeCrumb.scope,
      parentId: activeCrumb.folderId,
      driveId: activeCrumb.driveId,
      breadcrumbs: browseState.breadcrumbs,
      pageToken: browseState.foldersNextPageToken,
      append: true,
    });
  };

  // ==========================================================================
  // Add Folder Handler
  // ==========================================================================

  const handleOpenAddModal = () => {
    setAddFolderInput('');
    setAddDisplayName('');
    setAddValidationError(null);
    const defaultCredId = activeCreds.length > 0 ? activeCreds[0].id : '';
    setAddSelectedCredId(defaultCredId);
    latestBrowseCredIdRef.current = defaultCredId;
    const initialMode: AddFolderMode = defaultCredId ? 'browse' : 'manual';
    setAddFolderMode(initialMode);
    setAddModalIdentity({
      isOpen: true,
      orgId: organization?.id || null,
      credentialId: defaultCredId,
    });
    if (defaultCredId && initialMode === 'browse') {
      initializeBrowseTab('my_drive', defaultCredId);
    } else {
      setBrowseState(createInitialBrowseState('my_drive', organization?.id || null, defaultCredId));
    }
  };

  const handleCloseAddModal = () => {
    if (registering) return;
    browseGenerationRef.current += 1;
    setAddModalIdentity({ isOpen: false, orgId: null, credentialId: '' });
    setAddFolderInput('');
    setAddDisplayName('');
    setAddValidationError(null);
    setBrowseState(createInitialBrowseState());
  };

  const handleRegisterFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddValidationError(null);

    const targetOrgId = latestOrgIdRef.current;
    const currentActionGen = actionGenerationRef.current;

    // Synchronous identity guard: never allow registration from stale modal state
    if (!isAddModalScopedToIdentity(addModalIdentity, targetOrgId, addSelectedCredId, activeCreds)) {
      return;
    }

    // Validate inputs using production helper
    const validation = validateFolderRegistrationInput(addFolderInput, addSelectedCredId, activeCreds);
    if (!validation.valid || !validation.extractedFolderId || !validation.selectedCred) {
      setAddValidationError(validation.error || 'Invalid folder registration inputs.');
      return;
    }

    // Acquire duplicate-submission lock
    const registerLockKey = getFolderActionKey(targetOrgId, '__register__');
    const lockToken = lockManagerRef.current.acquire(registerLockKey);
    if (lockToken === null) {
      return;
    }

    setRegistering(true);

    try {
      const res = await registerMonitoredFolder({
        folderId: validation.extractedFolderId,
        credentialId: validation.selectedCred.id,
        displayName: addDisplayName.trim() || undefined,
        organizationId: targetOrgId || null,
      });

      // Verify lifecycle safety after async boundary
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }

      if (res.ok && res.data?.success) {
        toast.success(`Google Drive folder "${res.data.folder.displayName}" successfully registered for monitoring.`);
        setAddModalIdentity({ isOpen: false, orgId: null, credentialId: '' });
        setAddFolderInput('');
        setAddDisplayName('');
        setAddValidationError(null);
        await fetchFolders();
        if (onFolderListChanged) onFolderListChanged();
      } else {
        const errorMsg = res.error || 'Failed to register folder for monitoring.';
        setAddValidationError(errorMsg);
        toast.error(errorMsg);
      }
    } catch (err: any) {
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }
      const errorMsg = err?.message || 'An unexpected error occurred while registering folder.';
      setAddValidationError(errorMsg);
      toast.error(errorMsg);
    } finally {
      lockManagerRef.current.release(registerLockKey, lockToken);
      if (
        isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        setRegistering(false);
      }
    }
  };

  // ==========================================================================
  // Lifecycle Actions: Pause, Resume, Delete
  // ==========================================================================

  const handlePauseFolder = async (folder: MonitoredFolderSummary) => {
    const targetOrgId = latestOrgIdRef.current;
    const currentActionGen = actionGenerationRef.current;
    const actionKey = getFolderActionKey(targetOrgId, folder.id);

    const lockToken = lockManagerRef.current.acquire(actionKey);
    if (lockToken === null) return;

    setPendingActions((prev) => setFolderPendingAction(prev, actionKey, 'pause', lockToken));

    try {
      // Must pass folder.id (monitoredFolderId), NEVER folder.folderId
      const res = await pauseMonitoredFolder(folder.id, targetOrgId || null);

      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }

      if (res.ok && res.data?.success) {
        toast.success(`Folder "${folder.displayName}" paused.`);
        await fetchFolders();
        if (onFolderListChanged) onFolderListChanged();
      } else {
        toast.error(res.error || `Failed to pause folder "${folder.displayName}".`);
      }
    } catch (err: any) {
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }
      toast.error(err?.message || `Failed to pause folder "${folder.displayName}".`);
    } finally {
      lockManagerRef.current.release(actionKey, lockToken);
      if (
        isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        setPendingActions((prev) => clearFolderPendingAction(prev, actionKey, lockToken));
      }
    }
  };

  const handleResumeFolder = async (folder: MonitoredFolderSummary) => {
    const targetOrgId = latestOrgIdRef.current;
    const currentActionGen = actionGenerationRef.current;
    const actionKey = getFolderActionKey(targetOrgId, folder.id);

    const lockToken = lockManagerRef.current.acquire(actionKey);
    if (lockToken === null) return;

    setPendingActions((prev) => setFolderPendingAction(prev, actionKey, 'resume', lockToken));

    try {
      // Must pass folder.id (monitoredFolderId), NEVER folder.folderId
      const res = await resumeMonitoredFolder(folder.id, targetOrgId || null);

      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }

      if (res.ok && res.data?.success) {
        toast.success(`Folder "${folder.displayName}" resumed.`);
        await fetchFolders();
        if (onFolderListChanged) onFolderListChanged();
      } else {
        toast.error(res.error || `Failed to resume folder "${folder.displayName}".`);
      }
    } catch (err: any) {
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }
      toast.error(err?.message || `Failed to resume folder "${folder.displayName}".`);
    } finally {
      lockManagerRef.current.release(actionKey, lockToken);
      if (
        isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        setPendingActions((prev) => clearFolderPendingAction(prev, actionKey, lockToken));
      }
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDeleteState) return;

    const targetOrgId = latestOrgIdRef.current;
    const currentActionGen = actionGenerationRef.current;
    const folder = confirmDeleteState.folder;

    // Verify modal still matches current organization using production helper
    if (!isDeleteModalScopedToOrg(confirmDeleteState.orgId, targetOrgId)) {
      setConfirmDeleteState(null);
      return;
    }

    const actionKey = getFolderActionKey(targetOrgId, folder.id);
    const lockToken = lockManagerRef.current.acquire(actionKey);
    if (lockToken === null) return;

    setPendingActions((prev) => setFolderPendingAction(prev, actionKey, 'delete', lockToken));

    try {
      // Must pass folder.id (monitoredFolderId), NEVER folder.folderId
      const res = await deleteMonitoredFolder(folder.id, targetOrgId || null);

      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }

      if (res.ok && res.data?.success) {
        toast.success(`Folder "${folder.displayName}" removed from monitoring.`);
        setConfirmDeleteState(null);
        await fetchFolders();
        if (onFolderListChanged) onFolderListChanged();
      } else {
        toast.error(res.error || `Failed to remove folder "${folder.displayName}".`);
      }
    } catch (err: any) {
      if (
        !isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        return;
      }
      toast.error(err?.message || `Failed to remove folder "${folder.displayName}".`);
    } finally {
      lockManagerRef.current.release(actionKey, lockToken);
      if (
        isResponseCurrent(
          isMountedRef.current,
          targetOrgId,
          latestOrgIdRef.current,
          currentActionGen,
          actionGenerationRef.current
        )
      ) {
        setPendingActions((prev) => clearFolderPendingAction(prev, actionKey, lockToken));
      }
    }
  };

  // ==========================================================================
  // Render-time Scoping
  // ==========================================================================

  const currentOrgId = organization?.id || null;
  const isOrgMatch = Boolean(currentOrgId === null ? folderListOrgId === null : folderListOrgId === currentOrgId);
  const isEffectiveLoading = loading || !isOrgMatch;
  const effectiveFolders = isOrgMatch ? folders : [];
  const effectiveError = isOrgMatch ? error : null;

  // Render-time delete modal isolation using production helper
  const isDeleteModalForCurrentOrg = Boolean(
    confirmDeleteState && isDeleteModalScopedToOrg(confirmDeleteState.orgId, currentOrgId)
  );
  const activeDeleteFolder = isDeleteModalForCurrentOrg ? confirmDeleteState?.folder : null;
  const isDeletingActiveFolder = activeDeleteFolder
    ? pendingActions[getFolderActionKey(currentOrgId, activeDeleteFolder.id)]?.actionType === 'delete'
    : false;

  const effectiveBrowseState: RemoteBrowseState = isBrowseStateScopedToIdentity(
    browseState,
    organization?.id,
    addSelectedCredId,
    activeCreds
  )
    ? browseState
    : createInitialBrowseState(browseState.activeTab, organization?.id || null, addSelectedCredId);

  const effectiveAddModal = resolveEffectiveAddModalState({
    modalIdentity: addModalIdentity,
    currentOrgId: organization?.id,
    currentCredId: addSelectedCredId,
    activeCreds,
    addFolderInput,
    addDisplayName,
    addValidationError,
  });

  return (
    <div className="space-y-4 pt-6 border-t border-slate-200/80">
      {/* Section Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <div className="p-1.5 bg-emerald-50 border border-emerald-100 rounded-lg text-emerald-700">
              <Folder size={16} />
            </div>
            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
              Google Drive Monitored Folders
            </h3>
            {effectiveFolders.length > 0 && !isEffectiveLoading && (
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                {effectiveFolders.length}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 font-medium leading-relaxed">
            Automatically scan and ingest audio files from selected Google Drive folders into EchoNote.
          </p>
        </div>

        {/* Header Action Button */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={activeCreds.length === 0}
            onClick={handleOpenAddModal}
            className="py-2 px-3.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm"
            title={activeCreds.length === 0 ? 'Connect an active Google Drive account to add folders' : 'Add Google Drive folder to monitor'}
          >
            <Plus size={13} />
            Add Monitored Folder
          </button>
        </div>
      </div>

      {/* No Active Credentials Warning Banner */}
      {activeCreds.length === 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-[11px] text-amber-800 flex items-start gap-2.5">
          <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <span className="font-bold">No active Google Drive account connected.</span>
            <p className="text-[10px] text-amber-700 leading-normal">
              Existing monitored folders remain visible, but automated synchronization is paused until an authorized Google Drive account is reconnected.
            </p>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      {isEffectiveLoading ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-slate-500 text-[11px] font-medium flex items-center justify-center gap-2 shadow-sm">
          <RefreshCw size={14} className="animate-spin text-slate-400" />
          <span>Loading monitored folders...</span>
        </div>
      ) : effectiveError ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50/40 p-6 space-y-3 shadow-sm">
          <div className="flex items-center gap-2 text-rose-700 text-xs font-bold uppercase tracking-wider">
            <AlertCircle size={15} />
            <span>Failed to load monitored folders</span>
          </div>
          <p className="text-[11px] text-rose-600 font-medium">{effectiveError}</p>
          <button
            type="button"
            onClick={() => fetchFolders()}
            className="px-3 py-1.5 bg-white border border-rose-300 hover:bg-rose-50 rounded-xl text-[10px] font-bold text-rose-700 uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm"
          >
            <RefreshCw size={11} />
            Retry
          </button>
        </div>
      ) : effectiveFolders.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/50 p-8 text-center space-y-3">
          <div className="mx-auto w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center text-slate-400">
            <Folder size={18} />
          </div>
          <div className="space-y-1">
            <p className="text-xs font-bold text-slate-800 uppercase tracking-wider">No Monitored Folders</p>
            <p className="text-[11px] text-slate-500 font-medium max-w-sm mx-auto leading-relaxed">
              No Google Drive folders are currently registered for automated ingestion in this workspace.
            </p>
          </div>
          {activeCreds.length > 0 && (
            <button
              type="button"
              onClick={handleOpenAddModal}
              className="px-3.5 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl text-[10px] font-bold text-slate-700 uppercase tracking-wider inline-flex items-center gap-1.5 transition-all shadow-sm"
            >
              <Plus size={12} />
              Add First Folder
            </button>
          )}
        </div>
      ) : (
        /* Folder Table */
        <div className="border border-slate-200 rounded-2xl bg-white shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/60 text-[9px] font-black uppercase text-slate-400 tracking-wider">
                  <th className="p-3.5">Folder Name & Remote ID</th>
                  <th className="p-3.5">Connected Account</th>
                  <th className="p-3.5">Monitoring Status</th>
                  <th className="p-3.5">Last Sync</th>
                  <th className="p-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-[11px] font-semibold text-slate-700">
                {effectiveFolders.map((folder) => {
                  const matchedCred = credentials.find((c) => c.id === folder.credentialRef);
                  const isCredActive = matchedCred?.status === 'active';

                  const actionKey = getFolderActionKey(currentOrgId, folder.id);
                  const currentPending = pendingActions[actionKey];
                  const isActionPending = Boolean(currentPending);

                  return (
                    <tr key={folder.id} className="hover:bg-slate-50/50 transition-colors">
                      {/* Name & Remote ID */}
                      <td className="p-3.5 max-w-xs">
                        <div className="font-bold text-slate-900 truncate" title={folder.displayName}>
                          {folder.displayName}
                        </div>
                        <div
                          className="font-mono text-[9px] text-slate-400 truncate mt-0.5 flex items-center gap-1"
                          title={`Remote Google Drive Folder ID: ${folder.folderId}`}
                        >
                          <span className="text-slate-300">ID:</span>
                          <span>{folder.folderId}</span>
                        </div>
                        {folder.errorMessage && (
                          <div
                            className="mt-1 flex items-center gap-1 text-[9px] font-medium text-rose-600 bg-rose-50 px-2 py-0.5 rounded border border-rose-100"
                            title={folder.errorMessage}
                          >
                            <AlertCircle size={10} className="shrink-0" />
                            <span className="truncate">{folder.errorMessage}</span>
                          </div>
                        )}
                      </td>

                      {/* Associated Account */}
                      <td className="p-3.5 max-w-[180px]">
                        {matchedCred ? (
                          <div className="space-y-0.5">
                            <span className="font-medium text-slate-800 truncate block" title={matchedCred.connectedAccountEmail}>
                              {matchedCred.connectedAccountEmail}
                            </span>
                            <span
                              className={`text-[8px] font-bold uppercase tracking-wider px-1.5 py-0.2 rounded ${
                                isCredActive
                                   ? 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                                   : 'bg-rose-50 text-rose-700 border border-rose-100'
                              }`}
                            >
                              {isCredActive ? 'Account Active' : 'Account Revoked'}
                            </span>
                          </div>
                        ) : (
                          <span className="text-slate-400 font-medium italic text-[10px] flex items-center gap-1">
                            <AlertCircle size={11} className="text-slate-300" />
                            Credential disconnected
                          </span>
                        )}
                      </td>

                      {/* Status Badge */}
                      <td className="p-3.5">
                        {folder.status === 'active' ? (
                          <span className="inline-flex items-center gap-1 text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-100">
                            <Check size={10} />
                            Active
                          </span>
                        ) : folder.status === 'paused' ? (
                          <span className="inline-flex items-center gap-1 text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                            <Pause size={10} />
                            Paused
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                            Disconnected
                          </span>
                        )}
                      </td>

                      {/* Last Synchronized */}
                      <td className="p-3.5 text-slate-500 font-medium whitespace-nowrap">
                        <div>{formatDateTime(folder.lastSyncAt)}</div>
                        {folder.nextSyncAt && folder.status === 'active' && (
                          <div className="text-[9px] text-slate-400 mt-0.5 font-normal">
                            Next: {formatDateTime(folder.nextSyncAt)}
                          </div>
                        )}
                      </td>

                      {/* Actions */}
                      <td className="p-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {/* Pause button */}
                          {folder.status === 'active' && (
                            <button
                              type="button"
                              disabled={isActionPending}
                              onClick={() => handlePauseFolder(folder)}
                              className="px-2 py-1 bg-white hover:bg-amber-50 text-amber-700 border border-slate-200 hover:border-amber-300 rounded-lg text-[9px] font-bold uppercase tracking-wider flex items-center gap-1 transition-all shadow-sm disabled:opacity-50"
                              title="Pause automated monitoring for this folder"
                            >
                              {currentPending?.actionType === 'pause' ? (
                                <RefreshCw size={10} className="animate-spin" />
                              ) : (
                                <Pause size={10} />
                              )}
                              Pause
                            </button>
                          )}

                          {/* Resume button */}
                          {folder.status === 'paused' && (
                            <button
                              type="button"
                              disabled={isActionPending || !isCredActive}
                              onClick={() => handleResumeFolder(folder)}
                              className="px-2 py-1 bg-white hover:bg-emerald-50 text-emerald-700 border border-slate-200 hover:border-emerald-300 rounded-lg text-[9px] font-bold uppercase tracking-wider flex items-center gap-1 transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                              title={
                                !isCredActive
                                  ? 'Cannot resume: Bound Google Drive account is disconnected'
                                  : 'Resume automated monitoring for this folder'
                              }
                            >
                              {currentPending?.actionType === 'resume' ? (
                                <RefreshCw size={10} className="animate-spin" />
                              ) : (
                                <Play size={10} />
                              )}
                              Resume
                            </button>
                          )}

                          {/* Delete button */}
                          <button
                            type="button"
                            disabled={isActionPending}
                            onClick={() => {
                              setConfirmDeleteState({
                                folder,
                                orgId: currentOrgId || 'personal',
                              });
                            }}
                            className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg border border-transparent hover:border-rose-100 transition-colors disabled:opacity-50"
                            title="Remove folder from monitoring"
                          >
                            {currentPending?.actionType === 'delete' ? (
                              <RefreshCw size={13} className="animate-spin text-rose-500" />
                            ) : (
                              <Trash2 size={13} />
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* Add Monitored Folder Modal                                           */}
      {/* ==================================================================== */}
      <AnimatePresence>
        {effectiveAddModal.isOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-sm">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white rounded-2xl shadow-xl border border-slate-200 max-w-lg w-full overflow-hidden"
            >
              {/* Modal Header */}
              <div className="flex items-center justify-between p-5 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <div className="p-1.5 bg-emerald-50 border border-emerald-100 rounded-lg text-emerald-700">
                    <Folder size={16} />
                  </div>
                  <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                    Add Monitored Google Drive Folder
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={registering}
                  onClick={handleCloseAddModal}
                  className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Modal Form */}
              <form onSubmit={handleRegisterFolder} className="p-5 space-y-4">
                {/* Validation Error Banner */}
                {effectiveAddModal.addValidationError && (
                  <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-rose-700 text-[11px]">
                    <AlertCircle size={14} className="shrink-0 mt-0.5" />
                    <span>{effectiveAddModal.addValidationError}</span>
                  </div>
                )}

                {/* Google Account Selector */}
                <div className="space-y-1">
                  <label className="block text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                    Associated Google Account <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={addSelectedCredId}
                    onChange={(e) => {
                      const nextCredId = e.target.value;
                      browseGenerationRef.current += 1;
                      latestBrowseCredIdRef.current = nextCredId;
                      setAddSelectedCredId(nextCredId);
                      setAddModalIdentity((prev) =>
                        prev.isOpen ? { ...prev, credentialId: nextCredId } : prev
                      );
                      setAddFolderInput('');
                      setAddDisplayName('');
                      setAddValidationError(null);
                      if (addFolderMode === 'browse' && nextCredId) {
                        initializeBrowseTab(browseState.activeTab, nextCredId);
                      } else {
                        setBrowseState(
                          createInitialBrowseState(browseState.activeTab, organization?.id || null, nextCredId)
                        );
                      }
                    }}
                    disabled={registering}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:border-emerald-600 transition-colors"
                    required
                  >
                    {activeCreds.map((cred) => (
                      <option key={cred.id} value={cred.id}>
                        {cred.connectedAccountEmail} (Active)
                      </option>
                    ))}
                  </select>
                  <p className="text-[10px] text-slate-400">
                    Select the account that possesses read access to this folder.
                  </p>
                </div>

                {/* Mode Switcher: Browse vs Manual URL/ID */}
                <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl">
                  <button
                    type="button"
                    disabled={registering || !addSelectedCredId}
                    onClick={() => {
                      setAddFolderMode('browse');
                      if (addSelectedCredId && browseState.breadcrumbs.length === 0 && !browseState.browseLoading) {
                        initializeBrowseTab(browseState.activeTab, addSelectedCredId);
                      }
                    }}
                    className={`flex-1 py-1.5 px-3 rounded-lg text-[10px] font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-all ${
                      addFolderMode === 'browse'
                        ? 'bg-white text-emerald-700 shadow-sm'
                        : 'text-slate-600 hover:text-slate-800'
                    }`}
                  >
                    <FolderOpen size={12} />
                    <span>Browse Google Drive</span>
                  </button>
                  <button
                    type="button"
                    disabled={registering}
                    onClick={() => setAddFolderMode('manual')}
                    className={`flex-1 py-1.5 px-3 rounded-lg text-[10px] font-bold uppercase tracking-wider flex items-center justify-center gap-1.5 transition-all ${
                      addFolderMode === 'manual'
                        ? 'bg-white text-emerald-700 shadow-sm'
                        : 'text-slate-600 hover:text-slate-800'
                    }`}
                  >
                    <Link2 size={12} />
                    <span>Paste URL / ID</span>
                  </button>
                </div>

                {addFolderMode === 'browse' ? (
                  <div className="space-y-3 border border-slate-200 rounded-xl p-3 bg-slate-50/70">
                    {/* Drive Source Tabs */}
                    <div className="flex items-center gap-1 border-b border-slate-200 pb-2">
                      {(
                        [
                          { id: 'my_drive', label: 'My Drive', icon: HardDrive },
                          { id: 'shared_drives', label: 'Shared Drives', icon: Folder },
                          { id: 'shared_with_me', label: 'Shared with Me', icon: Users },
                        ] as const
                      ).map((tab) => {
                        const Icon = tab.icon;
                        const active = effectiveBrowseState.activeTab === tab.id;
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            disabled={registering || !addSelectedCredId}
                            onClick={() => initializeBrowseTab(tab.id, addSelectedCredId)}
                            className={`px-2.5 py-1.5 rounded-lg text-[10px] font-bold flex items-center gap-1 transition-colors ${
                              active
                                ? 'bg-emerald-600 text-white'
                                : 'text-slate-600 hover:bg-slate-200/70'
                            }`}
                          >
                            <Icon size={11} />
                            <span>{tab.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Breadcrumbs */}
                    {effectiveBrowseState.breadcrumbs.length > 0 && (
                      <div className="flex items-center flex-wrap gap-1 text-[10px] text-slate-600">
                        {effectiveBrowseState.activeTab === 'shared_drives' && (
                          <>
                            <button
                              type="button"
                              onClick={() => initializeBrowseTab('shared_drives', addSelectedCredId)}
                              className="hover:text-emerald-700 font-semibold hover:underline"
                            >
                              Shared Drives
                            </button>
                            <ChevronRight size={10} className="text-slate-400" />
                          </>
                        )}
                        {effectiveBrowseState.breadcrumbs.map((crumb, idx) => {
                          const isLast = idx === effectiveBrowseState.breadcrumbs.length - 1;
                          return (
                            <React.Fragment key={`${crumb.scope}-${crumb.folderId || 'root'}-${idx}`}>
                              {idx > 0 && <ChevronRight size={10} className="text-slate-400" />}
                              <button
                                type="button"
                                disabled={isLast || effectiveBrowseState.browseLoading}
                                onClick={() => handleBreadcrumbClick(idx)}
                                className={
                                  isLast
                                    ? 'font-bold text-slate-900 truncate max-w-[140px]'
                                    : 'hover:text-emerald-700 font-semibold hover:underline truncate max-w-[120px]'
                                }
                                title={crumb.name}
                              >
                                {crumb.name}
                              </button>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    )}

                    {/* Browse Error */}
                    {effectiveBrowseState.browseError && (
                      <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg flex items-center justify-between gap-2 text-rose-700 text-[11px]">
                        <div className="flex items-start gap-1.5">
                          <AlertCircle size={13} className="shrink-0 mt-0.5" />
                          <span>{effectiveBrowseState.browseError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={handleRetryBrowse}
                          className="text-[10px] font-bold uppercase tracking-wider underline shrink-0"
                        >
                          Retry
                        </button>
                      </div>
                    )}

                    {/* Shared Drives Picker (when in shared_drives tab and no drive opened yet) */}
                    {effectiveBrowseState.activeTab === 'shared_drives' && effectiveBrowseState.breadcrumbs.length === 0 ? (
                      <div className="max-h-52 overflow-y-auto space-y-1">
                        {effectiveBrowseState.drivesLoading ? (
                          <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-500">
                            <RefreshCw size={14} className="animate-spin" />
                            <span>Loading Shared Drives...</span>
                          </div>
                        ) : effectiveBrowseState.sharedDrives.length === 0 ? (
                          <div className="py-6 text-center text-[11px] text-slate-500">
                            No Shared Drives found for this account.
                          </div>
                        ) : (
                          <>
                            {effectiveBrowseState.sharedDrives.map((drive) => (
                              <button
                                key={drive.id}
                                type="button"
                                onClick={() => handleSelectSharedDrive(drive)}
                                className="w-full px-3 py-2 bg-white hover:bg-emerald-50 border border-slate-200 rounded-lg flex items-center justify-between text-left transition-colors"
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <HardDrive size={14} className="text-emerald-600 shrink-0" />
                                  <span className="text-xs font-medium text-slate-800 truncate">
                                    {drive.name}
                                  </span>
                                </div>
                                <ChevronRight size={14} className="text-slate-400 shrink-0" />
                              </button>
                            ))}
                            {effectiveBrowseState.drivesNextPageToken && (
                              <button
                                type="button"
                                disabled={effectiveBrowseState.drivesLoadingMore}
                                onClick={handleLoadMoreSharedDrives}
                                className="w-full py-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-700 hover:bg-emerald-50 rounded-lg border border-emerald-200"
                              >
                                {effectiveBrowseState.drivesLoadingMore ? 'Loading more...' : 'Load More Shared Drives'}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    ) : (
                      /* Folder Listing */
                      <div className="max-h-52 overflow-y-auto space-y-1">
                        {effectiveBrowseState.browseLoading ? (
                          <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-500">
                            <RefreshCw size={14} className="animate-spin" />
                            <span>Loading folders...</span>
                          </div>
                        ) : effectiveBrowseState.remoteFolders.length === 0 ? (
                          <div className="py-6 text-center text-[11px] text-slate-500">
                            No subfolders found in this location.
                          </div>
                        ) : (
                          <>
                            {effectiveBrowseState.remoteFolders.map((item) => {
                              const inaccessibleShortcut = item.isShortcut && !item.targetAccessible;
                              const effectiveId = item.effectiveFolderId || item.id;
                              const isSelected =
                                effectiveBrowseState.selectedRemoteFolder?.folderId === effectiveId &&
                                !inaccessibleShortcut;

                              return (
                                <div
                                  key={item.id}
                                  className={`px-2.5 py-2 rounded-lg border flex items-center justify-between gap-2 transition-colors ${
                                    inaccessibleShortcut
                                      ? 'bg-slate-100 border-slate-200 opacity-60'
                                      : isSelected
                                        ? 'bg-emerald-50 border-emerald-400'
                                        : 'bg-white border-slate-200 hover:border-slate-300'
                                  }`}
                                >
                                  <button
                                    type="button"
                                    disabled={inaccessibleShortcut || registering}
                                    onClick={() => handleOpenFolderItem(item)}
                                    className="flex items-center gap-2 min-w-0 flex-1 text-left disabled:cursor-not-allowed"
                                    title={
                                      inaccessibleShortcut
                                        ? 'Shortcut target is inaccessible or deleted'
                                        : `Open "${item.name}"`
                                    }
                                  >
                                    <Folder
                                      size={14}
                                      className={
                                        inaccessibleShortcut ? 'text-slate-400 shrink-0' : 'text-amber-500 shrink-0'
                                      }
                                    />
                                    <span className="text-xs font-medium text-slate-800 truncate">
                                      {item.name}
                                    </span>
                                    {item.isShortcut && (
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                                          inaccessibleShortcut
                                            ? 'bg-rose-100 text-rose-700'
                                            : 'bg-slate-100 text-slate-600'
                                        }`}
                                      >
                                        {inaccessibleShortcut ? 'Inaccessible Shortcut' : 'Shortcut'}
                                      </span>
                                    )}
                                  </button>

                                  <div className="flex items-center gap-1 shrink-0">
                                    <button
                                      type="button"
                                      disabled={inaccessibleShortcut || registering}
                                      onClick={() => handleSelectFolderItem(item)}
                                      className={`px-2 py-1 rounded text-[10px] font-bold uppercase tracking-wider transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                                        isSelected
                                          ? 'bg-emerald-600 text-white'
                                          : 'bg-slate-100 hover:bg-emerald-100 text-slate-700 hover:text-emerald-800'
                                      }`}
                                    >
                                      {isSelected ? 'Selected' : 'Select'}
                                    </button>
                                    {!inaccessibleShortcut && (
                                      <button
                                        type="button"
                                        disabled={registering}
                                        onClick={() => handleOpenFolderItem(item)}
                                        className="p-1 text-slate-400 hover:text-slate-700 rounded"
                                        title="Open subfolder"
                                      >
                                        <ChevronRight size={14} />
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}

                            {effectiveBrowseState.foldersNextPageToken && (
                              <button
                                type="button"
                                disabled={effectiveBrowseState.browseLoadingMore}
                                onClick={handleLoadMoreFolders}
                                className="w-full py-1.5 text-[10px] font-bold uppercase tracking-wider text-emerald-700 hover:bg-emerald-50 rounded-lg border border-emerald-200"
                              >
                                {effectiveBrowseState.browseLoadingMore ? 'Loading more...' : 'Load More Folders'}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    {/* Selected Remote Folder Preview */}
                    {effectiveBrowseState.selectedRemoteFolder && (
                      <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-[11px] text-emerald-900 space-y-0.5">
                        <div className="font-bold flex items-center gap-1.5">
                          <Check size={12} className="text-emerald-600 shrink-0" />
                          <span>Selected: {effectiveBrowseState.selectedRemoteFolder.name}</span>
                        </div>
                        <div className="text-[10px] text-emerald-700 truncate">
                          Path: {effectiveBrowseState.selectedRemoteFolder.pathLabel}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  /* Google Drive URL or Folder ID (Manual Fallback) */
                  <div className="space-y-1">
                    <label className="block text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                      Google Drive Folder URL or Folder ID <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={effectiveAddModal.addFolderInput}
                      onChange={(e) => {
                        setAddFolderInput(e.target.value);
                        if (addValidationError) setAddValidationError(null);
                      }}
                      placeholder="https://drive.google.com/drive/folders/1BxiMVs0XRA5n... or Folder ID"
                      disabled={registering}
                      className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:border-emerald-600 transition-colors placeholder:text-slate-400 font-mono text-[11px]"
                      required
                    />
                    <p className="text-[10px] text-slate-400">
                      Paste the full URL from your browser address bar or supply the raw folder ID.
                    </p>
                  </div>
                )}

                {/* Optional Display Name */}
                <div className="space-y-1">
                  <label className="block text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                    Display Name <span className="text-slate-400 font-normal lowercase">(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={effectiveAddModal.addDisplayName}
                    onChange={(e) => setAddDisplayName(e.target.value)}
                    placeholder="e.g. Weekly Executive Sync"
                    disabled={registering}
                    maxLength={255}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:border-emerald-600 transition-colors placeholder:text-slate-400"
                  />
                  <p className="text-[10px] text-slate-400">
                    Friendly label for identifying this folder in EchoNote. If omitted, defaults to the folder ID.
                  </p>
                </div>

                {/* Modal Actions */}
                <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                  <button
                    type="button"
                    disabled={registering}
                    onClick={handleCloseAddModal}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-[10px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={registering}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {registering ? (
                      <>
                        <RefreshCw size={12} className="animate-spin" />
                        <span>Registering...</span>
                      </>
                    ) : (
                      <>
                        <Plus size={12} />
                        <span>Add Folder</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ==================================================================== */}
      {/* Delete Monitored Folder Confirmation Modal                           */}
      {/* ==================================================================== */}
      <AnimatePresence>
        {activeDeleteFolder && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-sm">
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white rounded-2xl shadow-xl border border-slate-200 max-w-md w-full p-6 space-y-4"
            >
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-rose-50 border border-rose-100 rounded-xl text-rose-600 shrink-0">
                  <Trash2 size={20} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Remove Monitored Folder</h3>
                  <p className="text-[11px] text-slate-500 font-medium">This will stop automated audio ingestion</p>
                </div>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-100 rounded-xl space-y-1">
                <div className="font-bold text-xs text-slate-800">{activeDeleteFolder.displayName}</div>
                <div className="font-mono text-[10px] text-slate-400">ID: {activeDeleteFolder.folderId}</div>
              </div>

              <p className="text-[11px] text-slate-600 leading-relaxed">
                Are you sure you want to stop monitoring this Google Drive folder? Automated polling and audio transcription will be disabled. Previously ingested recordings will remain intact in EchoNote.
              </p>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={isDeletingActiveFolder}
                  onClick={() => setConfirmDeleteState(null)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-[10px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isDeletingActiveFolder}
                  onClick={handleConfirmDelete}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isDeletingActiveFolder ? (
                    <>
                      <RefreshCw size={12} className="animate-spin" />
                      <span>Removing...</span>
                    </>
                  ) : (
                    <>
                      <Trash2 size={12} />
                      <span>Confirm Remove</span>
                    </>
                  )}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};
