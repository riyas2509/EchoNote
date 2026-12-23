/**
 * EchoNote Monitored Source Firestore Persistence Adapter
 *
 * Phase 2, Step C.5A.2 & Step C.5B.2: Durable Firestore-backed persistence adapter for:
 * - `monitoredSources/{sourceId}`: Authoritative MonitoredSourceRecord
 * - `monitoredSourceImportAttempts/{importKeyDocId}`: C.5A MonitoredSourceImportAttempt
 * - `sourceSyncSchedules/{sourceId}`: C.5B Control Plane SourceSyncScheduleRecord
 * - `monitoredSourceDispatches/{dispatchId}`: C.5B Dispatch Outbox MonitoredSourceDispatchRecord
 * - `monitoredSourceDiscoveries/{discoveryId}`: C.5B Discovery Outbox MonitoredSourceDiscoveryRecord
 *
 * Guarantees:
 * 1. Transactional read-before-write concurrency protection using Firestore transactions.
 * 2. Immutable ownership fields (organizationId, userId, sourceType, folderId) and tenant validation.
 * 3. Status transition protection (no regressing terminal states).
 * 4. Strict recursive credential/token/signed-URL sanitization check on all saved records.
 * 5. Deterministic base64url document ID mapping for import keys, discovery keys, and dispatch slots.
 * 6. Isolated test harness support while keeping production contracts clean.
 */

import type {
  MonitoredSourceDispatchRecord,
  MonitoredSourceDispatchStatus,
  MonitoredSourceDiscoveryRecord,
  MonitoredSourceDiscoveryStatus,
  MonitoredSourceImportAttempt,
  MonitoredSourceRecord,
  MonitoredSourceShortcutRecord,
  MonitoredSourceStatus,
  MonitoredSourceType,
  MonitoredSourceCredentialRecord,
  SourceSyncScheduleRecord,
} from '../types.js';
import {
  assertNoCredentialsInMetadata,
  MonitoredSourceError,
  type MonitoredSourcePersistenceAdapter,
  type MonitoredSourceTransactionContext,
} from './monitoredSourceService.js';

// ============================================================================
// Firestore Structural Interfaces
// ============================================================================

export interface FirestoreDocSnapshotLike {
  exists: boolean;
  data(): Record<string, any> | undefined;
}

export interface FirestoreDocRefLike {
  id: string;
  path: string;
  collection?(subPath: string): FirestoreCollectionRefLike;
  get?(): Promise<FirestoreDocSnapshotLike>;
}

export interface FirestoreQuerySnapshotLike {
  empty: boolean;
  docs: Array<{
    id: string;
    data(): Record<string, any>;
  }>;
}

export interface FirestoreQueryLike {
  where(field: string, op: string, value: any): FirestoreQueryLike;
  orderBy?(field: string, direction?: 'asc' | 'desc'): FirestoreQueryLike;
  startAfter?(...args: any[]): FirestoreQueryLike;
  limit(n: number): FirestoreQueryLike;
  get(): Promise<FirestoreQuerySnapshotLike>;
}

export interface FirestoreCollectionRefLike {
  doc(id: string): FirestoreDocRefLike;
  where?(field: string, op: string, value: any): FirestoreQueryLike;
  orderBy?(field: string, direction?: 'asc' | 'desc'): FirestoreQueryLike;
  startAfter?(...args: any[]): FirestoreQueryLike;
  limit?(n: number): FirestoreQueryLike;
  get?(): Promise<FirestoreQuerySnapshotLike>;
}

export interface FirestoreTransactionLike {
  get(docRef: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(
    docRef: FirestoreDocRefLike,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ): void;
  delete?(docRef: FirestoreDocRefLike): void;
}

export interface FirestoreLike {
  collection(name: string): FirestoreCollectionRefLike;
  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

export interface FirestoreMonitoredSourceAdapterOptions {
  sourcesCollectionName?: string;
  importAttemptsCollectionName?: string;
  schedulesCollectionName?: string;
  dispatchesCollectionName?: string;
  discoveriesCollectionName?: string;
  credentialsCollectionName?: string;
  serverTimestampProvider?: () => unknown;
}

// ============================================================================
// Document ID Encoding & Utilities
// ============================================================================

/**
 * Encodes an arbitrary importKey string into a safe Firestore document ID
 * containing no forward slashes or invalid characters.
 */
export function encodeImportKeyDocId(importKey: string): string {
  const clean = (importKey || '').trim();
  if (!clean) {
    throw new MonitoredSourceError('INVALID_PAYLOAD', 'importKey must not be empty.');
  }
  return Buffer.from(clean, 'utf-8').toString('base64url');
}

/**
 * Decodes a base64url-encoded document ID back to the canonical importKey string.
 */
export function decodeImportKeyDocId(docId: string): string {
  return Buffer.from(docId, 'base64url').toString('utf-8');
}

/**
 * Encodes discovery identity tuple into a deterministic base64url document ID.
 */
export function encodeDiscoveryDocId(
  sourceId: string,
  providerArtifactId: string,
  providerRevision: string
): string {
  const cleanSource = (sourceId || '').trim();
  const cleanArtifact = (providerArtifactId || '').trim();
  const cleanRev = (providerRevision || '').trim();
  if (!cleanSource || !cleanArtifact) {
    throw new MonitoredSourceError(
      'INVALID_PAYLOAD',
      'sourceId and providerArtifactId must not be empty for discovery document ID.'
    );
  }
  const canonical = `${cleanSource}:${cleanArtifact}:${cleanRev}`;
  return Buffer.from(canonical, 'utf-8').toString('base64url');
}

export function encodeDiscoveryDocIdForAppearance(
  sourceId: string,
  providerArtifactId: string,
  providerRevision: string,
  appearanceEpoch = 0
): string {
  if (!Number.isFinite(appearanceEpoch) || appearanceEpoch <= 0) {
    return encodeDiscoveryDocId(sourceId, providerArtifactId, providerRevision);
  }
  const cleanSource = (sourceId || '').trim();
  const cleanArtifact = (providerArtifactId || '').trim();
  const cleanRev = (providerRevision || '').trim();
  if (!cleanSource || !cleanArtifact) {
    throw new MonitoredSourceError(
      'INVALID_PAYLOAD',
      'sourceId and providerArtifactId must not be empty for discovery document ID.'
    );
  }
  const canonical = `${cleanSource}:${cleanArtifact}:${cleanRev}:app${Math.floor(appearanceEpoch)}`;
  return Buffer.from(canonical, 'utf-8').toString('base64url');
}

/**
 * Decodes a base64url document ID back to discovery identity tuple.
 */
export function encodeShortcutDocId(sourceId: string, shortcutId: string): string {
  const cleanSource = (sourceId || '').trim();
  const cleanShortcut = (shortcutId || '').trim();
  if (!cleanSource || !cleanShortcut) {
    throw new MonitoredSourceError(
      'INVALID_PAYLOAD',
      'sourceId and shortcutId must not be empty for shortcut relationship ID.'
    );
  }
  return Buffer.from(`${cleanSource}:${cleanShortcut}`, 'utf-8').toString('base64url');
}

export function decodeDiscoveryDocId(docId: string): {
  sourceId: string;
  providerArtifactId: string;
  providerRevision: string;
} {
  const clean = (docId || '').trim();
  if (!clean) {
    throw new MonitoredSourceError('INVALID_PAYLOAD', 'docId must not be empty.');
  }
  const decoded = Buffer.from(clean, 'base64url').toString('utf-8');
  const first = decoded.indexOf(':');
  const second = decoded.indexOf(':', first + 1);
  if (first === -1 || second === -1) {
    throw new MonitoredSourceError('INVALID_PAYLOAD', `Invalid discovery docId format: "${docId}".`);
  }
  const rawRevision = decoded.substring(second + 1);
  return {
    sourceId: decoded.substring(0, first),
    providerArtifactId: decoded.substring(first + 1, second),
    providerRevision: rawRevision.replace(/:app\d+$/, ''),
  };
}

/**
 * Constructs a deterministic dispatch document ID from source ID and scheduled slot.
 */
export function buildDispatchId(sourceId: string, scheduledSlot: number | string): string {
  const cleanSource = (sourceId || '').trim();
  if (!cleanSource) {
    throw new MonitoredSourceError('INVALID_SOURCE', 'sourceId must not be empty.');
  }
  const cleanSlot = String(scheduledSlot ?? '').trim();
  if (!cleanSlot) {
    throw new MonitoredSourceError('INVALID_PAYLOAD', 'scheduledSlot must not be empty.');
  }
  return `disp_${cleanSource}_${cleanSlot}`;
}

// ============================================================================
// Record Validators & Sanitizers
// ============================================================================

export function validateSourceSyncSchedule(schedule: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!schedule || typeof schedule !== 'object') {
    return { valid: false, errors: ['SourceSyncScheduleRecord must be an object.'] };
  }
  const s = schedule as Partial<SourceSyncScheduleRecord>;
  if (typeof s.id !== 'string' || s.id.trim().length === 0) {
    errors.push('id must be a non-empty string.');
  }
  if (typeof s.userId !== 'string' || s.userId.trim().length === 0) {
    errors.push('userId must be a non-empty string.');
  }
  if (s.organizationId !== null && (typeof s.organizationId !== 'string' || s.organizationId.trim().length === 0)) {
    errors.push('organizationId must be a non-empty string or null.');
  }
  if (!s.status || !['active', 'paused', 'disabled'].includes(s.status)) {
    errors.push("status must be one of: 'active', 'paused', 'disabled'.");
  }
  if (typeof s.nextSyncAt !== 'string' || Number.isNaN(Date.parse(s.nextSyncAt))) {
    errors.push('nextSyncAt must be a valid ISO timestamp.');
  }
  if (typeof s.dispatchFencingToken !== 'number' || s.dispatchFencingToken < 0 || !Number.isInteger(s.dispatchFencingToken)) {
    errors.push('dispatchFencingToken must be a non-negative integer.');
  }
  if (typeof s.version !== 'number' || s.version < 1 || !Number.isInteger(s.version)) {
    errors.push('version must be a positive integer (>= 1).');
  }
  return { valid: errors.length === 0, errors };
}

export function validateMonitoredSourceDispatch(dispatch: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!dispatch || typeof dispatch !== 'object') {
    return { valid: false, errors: ['MonitoredSourceDispatchRecord must be an object.'] };
  }
  const d = dispatch as Partial<MonitoredSourceDispatchRecord>;
  if (typeof d.id !== 'string' || d.id.trim().length === 0) {
    errors.push('id must be a non-empty string.');
  }
  if (typeof d.sourceId !== 'string' || d.sourceId.trim().length === 0) {
    errors.push('sourceId must be a non-empty string.');
  }
  if (typeof d.userId !== 'string' || d.userId.trim().length === 0) {
    errors.push('userId must be a non-empty string.');
  }
  if (d.organizationId !== null && (typeof d.organizationId !== 'string' || d.organizationId.trim().length === 0)) {
    errors.push('organizationId must be a non-empty string or null.');
  }
  const validStatuses: MonitoredSourceDispatchStatus[] = ['claimed', 'enqueued', 'running', 'completed', 'failed', 'abandoned'];
  if (!d.status || !validStatuses.includes(d.status)) {
    errors.push(`status must be one of: ${validStatuses.join(', ')}.`);
  }
  if (typeof d.fencingToken !== 'number' || d.fencingToken < 1 || !Number.isInteger(d.fencingToken)) {
    errors.push('fencingToken must be a positive integer (>= 1).');
  }
  if (typeof d.claimOwner !== 'string' || d.claimOwner.trim().length === 0) {
    errors.push('claimOwner must be a non-empty string.');
  }
  if (typeof d.claimExpiresAt !== 'number' || d.claimExpiresAt <= 0) {
    errors.push('claimExpiresAt must be a positive epoch timestamp.');
  }
  return { valid: errors.length === 0, errors };
}

export function validateMonitoredSourceDiscovery(discovery: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!discovery || typeof discovery !== 'object') {
    return { valid: false, errors: ['MonitoredSourceDiscoveryRecord must be an object.'] };
  }
  const d = discovery as Partial<MonitoredSourceDiscoveryRecord>;
  if (typeof d.id !== 'string' || d.id.trim().length === 0) {
    errors.push('id must be a non-empty string.');
  }
  if (typeof d.sourceId !== 'string' || d.sourceId.trim().length === 0) {
    errors.push('sourceId must be a non-empty string.');
  }
  if (typeof d.userId !== 'string' || d.userId.trim().length === 0) {
    errors.push('userId must be a non-empty string.');
  }
  if (d.organizationId !== null && (typeof d.organizationId !== 'string' || d.organizationId.trim().length === 0)) {
    errors.push('organizationId must be a non-empty string or null.');
  }
  if (typeof d.providerArtifactId !== 'string' || d.providerArtifactId.trim().length === 0) {
    errors.push('providerArtifactId must be a non-empty string.');
  }
  if (typeof d.providerRevision !== 'string') {
    errors.push('providerRevision must be a string.');
  }
  if (typeof d.fileName !== 'string' || d.fileName.trim().length === 0) {
    errors.push('fileName must be a non-empty string.');
  }
  if (typeof d.mimeType !== 'string' || d.mimeType.trim().length === 0) {
    errors.push('mimeType must be a non-empty string.');
  }
  if (typeof d.fileSize !== 'number' || d.fileSize < 0) {
    errors.push('fileSize must be a non-negative number.');
  }
  const validStatuses: MonitoredSourceDiscoveryStatus[] = [
    'discovered', 'deferred', 'ready', 'enqueued', 'processing', 'completed', 'failed', 'unsupported', 'superseded', 'purged_recording'
  ];
  if (!d.status || !validStatuses.includes(d.status)) {
    errors.push(`status must be one of: ${validStatuses.join(', ')}.`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * State-preserving merge for discovery records. Protects terminal states and in-flight work.
 */
function mergeParentFolderIds(
  existingParents?: string[],
  incomingParents?: string[]
): string[] | undefined {
  const merged = new Set<string>();
  if (Array.isArray(existingParents)) {
    for (const p of existingParents) {
      if (typeof p === 'string' && p.trim()) merged.add(p.trim());
    }
  }
  if (Array.isArray(incomingParents)) {
    for (const p of incomingParents) {
      if (typeof p === 'string' && p.trim()) merged.add(p.trim());
    }
  }
  return merged.size > 0 ? Array.from(merged) : undefined;
}

export function mergeDiscoveryRecord(
  existing: MonitoredSourceDiscoveryRecord,
  incoming: MonitoredSourceDiscoveryRecord,
  allowRetry = false
): MonitoredSourceDiscoveryRecord {
  // Enforce tenant immutability
  if (
    existing.sourceId !== incoming.sourceId ||
    existing.organizationId !== incoming.organizationId ||
    existing.userId !== incoming.userId ||
    existing.providerArtifactId !== incoming.providerArtifactId
  ) {
    throw new MonitoredSourceError(
      'TENANT_MISMATCH',
      `Cannot modify immutable tenant/identity fields on discovery record "${existing.id}".`
    );
  }

  // Terminal states (completed, superseded, unsupported, purged_recording) cannot be overwritten or regressed
  if (
    existing.status === 'completed' ||
    existing.status === 'superseded' ||
    existing.status === 'unsupported' ||
    existing.status === 'purged_recording'
  ) {
    // If incoming explicitly supersedes a non-superseded terminal, reject; revision is already final
    return {
      ...existing,
      fileName: incoming.fileName || existing.fileName,
      mimeType: incoming.mimeType || existing.mimeType,
      fileSize: incoming.fileSize >= 0 ? incoming.fileSize : existing.fileSize,
      providerModifiedAt: incoming.providerModifiedAt || existing.providerModifiedAt,
    };
  }

  const mergedParentFolderIds = mergeParentFolderIds(existing.parentFolderIds, incoming.parentFolderIds);

  // Explicit supersession transition always succeeds on non-terminal states
  if (incoming.status === 'superseded') {
    return {
      ...existing,
      status: 'superseded',
      lastError: incoming.lastError ?? existing.lastError ?? null,
      updatedAt: incoming.updatedAt,
      ...(mergedParentFolderIds ? { parentFolderIds: mergedParentFolderIds } : {}),
    };
  }

  // Active in-flight processing or enqueued cannot be regressed to earlier discovery stages
  if (
    (existing.status === 'processing' || existing.status === 'enqueued') &&
    (incoming.status === 'discovered' || incoming.status === 'deferred' || incoming.status === 'ready')
  ) {
    return {
      ...existing,
      fileName: incoming.fileName || existing.fileName,
      mimeType: incoming.mimeType || existing.mimeType,
      fileSize: incoming.fileSize >= 0 ? incoming.fileSize : existing.fileSize,
      providerModifiedAt: incoming.providerModifiedAt || existing.providerModifiedAt,
      ...(mergedParentFolderIds ? { parentFolderIds: mergedParentFolderIds } : {}),
    };
  }

  // Ready cannot be regressed to discovered or deferred by an ordinary duplicate event
  if (existing.status === 'ready' && (incoming.status === 'discovered' || incoming.status === 'deferred')) {
    return {
      ...existing,
      fileName: incoming.fileName || existing.fileName,
      mimeType: incoming.mimeType || existing.mimeType,
      fileSize: incoming.fileSize >= 0 ? incoming.fileSize : existing.fileSize,
      providerModifiedAt: incoming.providerModifiedAt || existing.providerModifiedAt,
      ...(mergedParentFolderIds ? { parentFolderIds: mergedParentFolderIds } : {}),
    };
  }

  // Failed requires explicit retry to transition back to ready
  if (
    existing.status === 'failed' &&
    (incoming.status === 'discovered' || incoming.status === 'deferred' || incoming.status === 'ready')
  ) {
    if (!allowRetry) {
      return existing;
    }
  }

  return {
    ...existing,
    ...incoming,
    id: existing.id,
    sourceId: existing.sourceId,
    organizationId: existing.organizationId,
    userId: existing.userId,
    providerArtifactId: existing.providerArtifactId,
    providerRevision: existing.providerRevision,
    discoveredAt: existing.discoveredAt, // preserve initial discovery timestamp
    ...(mergedParentFolderIds ? { parentFolderIds: mergedParentFolderIds } : {}),
  };
}

// ============================================================================
// Query Interfaces
// ============================================================================

export interface ListIncompleteAttemptsCursor {
  createdAt: string;
  importKey: string;
}

export interface ListIncompleteAttemptsQueryOptions {
  sourceId?: string;
  organizationId?: string | null;
  userId?: string;
  limit?: number;
  orderDirection?: 'asc' | 'desc';
  cursor?: ListIncompleteAttemptsCursor;
  cursorCreatedAt?: string;
  cursorImportKey?: string;
}

export interface ListActiveSchedulesDueOptions {
  nowIso?: string;
  limit?: number;
  cursor?: {
    nextSyncAt: string;
    id: string;
  };
}

export interface ListDispatchesBySourceOptions {
  status?: MonitoredSourceDispatchStatus;
  limit?: number;
  orderDirection?: 'asc' | 'desc';
  cursor?: {
    createdAt: string;
    id: string;
  };
}

export interface ListExpiredDispatchesOptions {
  nowMs?: number;
  limit?: number;
}

export interface ListDiscoveriesBySourceOptions {
  status?: MonitoredSourceDiscoveryStatus;
  organizationId?: string | null;
  userId?: string;
  limit?: number;
  cursor?: {
    updatedAt: string;
    id: string;
  };
}

export interface ListDiscoveriesByArtifactOptions {
  limit?: number;
  cursor?: {
    providerRevision: string;
    id: string;
  };
}

export interface AllocateAppearanceDiscoveryParams {
  sourceId: string;
  providerArtifactId: string;
  providerRevision: string;
  nowIso?: string;
}

export interface ListSourcesOptions {
  organizationId?: string | null;
  userId?: string;
  sourceType?: MonitoredSourceType;
  status?: MonitoredSourceStatus;
  limit?: number;
}

// ============================================================================
// Extended Adapter Interface
// ============================================================================

export interface MonitoredSourceOutboxPersistenceAdapter extends MonitoredSourcePersistenceAdapter {
  // Existing C.5A methods
  getSource(sourceId: string): Promise<MonitoredSourceRecord | null>;
  saveSource(source: MonitoredSourceRecord): Promise<void>;
  listSources?(options?: ListSourcesOptions): Promise<MonitoredSourceRecord[]>;
  getImportAttempt(importKey: string): Promise<MonitoredSourceImportAttempt | null>;
  listIncompleteAttempts(queryOptions?: ListIncompleteAttemptsQueryOptions): Promise<MonitoredSourceImportAttempt[]>;

  // C.5B Control Plane Schedule methods
  getSchedule(sourceId: string): Promise<SourceSyncScheduleRecord | null>;
  saveSchedule(schedule: SourceSyncScheduleRecord): Promise<void>;
  claimSchedule(
    sourceId: string,
    params: { claimOwner: string; claimDurationMs: number; nowMs?: number }
  ): Promise<{ schedule: SourceSyncScheduleRecord; dispatchId: string; fencingToken: number }>;
  releaseScheduleClaim(
    sourceId: string,
    params: { expectedFencingToken: number; nextSyncAt?: string; nowMs?: number }
  ): Promise<SourceSyncScheduleRecord>;
  listActiveSchedulesDue(options?: ListActiveSchedulesDueOptions): Promise<SourceSyncScheduleRecord[]>;

  // C.5B Dispatch Outbox methods
  getDispatch(dispatchId: string): Promise<MonitoredSourceDispatchRecord | null>;
  saveDispatch(dispatch: MonitoredSourceDispatchRecord): Promise<void>;
  claimScheduleAndCreateDispatch(params: {
    sourceId: string;
    scheduledSlot: number | string;
    claimOwner: string;
    claimDurationMs: number;
    maxRetries?: number;
    nowMs?: number;
  }): Promise<{ schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord }>;
  transitionDispatch(params: {
    dispatchId: string;
    fromStatuses?: MonitoredSourceDispatchStatus[];
    toStatus: MonitoredSourceDispatchStatus;
    expectedFencingToken: number;
    expectedClaimOwner?: string;
    workerId?: string;
    leaseDurationMs?: number;
    taskName?: string | null;
    lastError?: string | null;
    retryCount?: number;
    retryable?: boolean;
    nextRetryAt?: number | null;
    nextSyncAt?: string;
    nowMs?: number;
  }): Promise<{ schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord }>;
  renewDispatchLease?(params: {
    dispatchId: string;
    expectedFencingToken: number;
    workerId: string;
    leaseDurationMs: number;
    nowMs?: number;
  }): Promise<{ schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord; claimExpiresAt: number }>;
  listDispatchesBySource(sourceId: string, options?: ListDispatchesBySourceOptions): Promise<MonitoredSourceDispatchRecord[]>;
  listExpiredDispatches(params?: ListExpiredDispatchesOptions): Promise<MonitoredSourceDispatchRecord[]>;

  // C.5B Discovery Outbox methods
  getDiscovery(discoveryId: string): Promise<MonitoredSourceDiscoveryRecord | null>;
  saveDiscovery(discovery: MonitoredSourceDiscoveryRecord): Promise<void>;
  upsertDiscoveryBatch(
    discoveries: MonitoredSourceDiscoveryRecord[],
    callerContext?: {
      sourceId: string;
      organizationId: string | null;
      userId: string;
      expectedFencingToken?: number;
      allowRetry?: boolean;
    }
  ): Promise<{ saved: MonitoredSourceDiscoveryRecord[]; skipped: number }>;
  updateDiscoveryStatus(params: {
    discoveryId: string;
    toStatus: MonitoredSourceDiscoveryStatus;
    fromStatuses?: MonitoredSourceDiscoveryStatus[];
    activeImportKey?: string | null;
    canonicalRecordingId?: string | null;
    lastError?: string | null;
    nowIso?: string;
    expectedFencingToken?: number;
    sourceId?: string;
    organizationId?: string | null;
    userId?: string;
    metadataUpdates?: Partial<
      Pick<
        MonitoredSourceDiscoveryRecord,
        'fileName' | 'fileSize' | 'mimeType' | 'providerRevision' | 'providerModifiedAt'
      >
    >;
  }): Promise<MonitoredSourceDiscoveryRecord>;
  listDiscoveriesBySource(sourceId: string, options?: ListDiscoveriesBySourceOptions): Promise<MonitoredSourceDiscoveryRecord[]>;
  listDiscoveriesByArtifact(sourceId: string, providerArtifactId: string, options?: ListDiscoveriesByArtifactOptions): Promise<MonitoredSourceDiscoveryRecord[]>;
  allocateAppearanceDiscoveryId?(params: AllocateAppearanceDiscoveryParams): Promise<string>;
  reconcileDiscoveryParentFolderIds?(params: {
    discoveryId: string;
    parentFolderIds: string[];
    sourceId: string;
    organizationId: string | null;
    userId: string;
    nowIso: string;
  }): Promise<void>;
  upsertShortcutRelationships?(
    records: MonitoredSourceShortcutRecord[],
    callerContext: {
      sourceId: string;
      organizationId: string | null;
      userId: string;
      expectedFencingToken?: number;
      allowReactivation?: boolean;
      observedAt?: string;
    }
  ): Promise<void>;
  getShortcutRelationship?(
    sourceId: string,
    shortcutId: string,
    callerContext: {
      organizationId: string | null;
      userId: string;
    }
  ): Promise<MonitoredSourceShortcutRecord | null>;
  markShortcutRelationshipRemoved?(params: {
    sourceId: string;
    shortcutId: string;
    organizationId: string | null;
    userId: string;
    expectedFencingToken?: number;
    nowIso: string;
  }): Promise<MonitoredSourceShortcutRecord | null>;
  listDiscoveriesByRecording(recordingId: string, options?: { limit?: number }): Promise<MonitoredSourceDiscoveryRecord[]>;
}

// ============================================================================
// Adapter Factory
// ============================================================================

export function createFirestoreMonitoredSourcePersistenceAdapter(
  db: FirestoreLike,
  options?: FirestoreMonitoredSourceAdapterOptions
): MonitoredSourceOutboxPersistenceAdapter {
  const sourcesCollection = options?.sourcesCollectionName ?? 'monitoredSources';
  const attemptsCollection = options?.importAttemptsCollectionName ?? 'monitoredSourceImportAttempts';
  const schedulesCollection = options?.schedulesCollectionName ?? 'sourceSyncSchedules';
  const dispatchesCollection = options?.dispatchesCollectionName ?? 'monitoredSourceDispatches';
  const discoveriesCollection = options?.discoveriesCollectionName ?? 'monitoredSourceDiscoveries';
  const credentialsCollection = options?.credentialsCollectionName ?? 'monitoredSourceCredentials';
  const getServerTimestamp = options?.serverTimestampProvider;

  const adapter: MonitoredSourceOutboxPersistenceAdapter & { db?: any } = {
    db,
    async runTransaction<T>(
      fn: (tx: MonitoredSourceTransactionContext) => Promise<T>
    ): Promise<T> {
      return db.runTransaction(async (fsTx) => {
        // Cached read snapshots to eliminate hidden reads during writes and enforce read-before-write ordering
        const readSources = new Map<string, MonitoredSourceRecord | null>();
        const readSchedules = new Map<string, SourceSyncScheduleRecord | null>();
        const readAttempts = new Map<string, MonitoredSourceImportAttempt | null>();
        const readDispatches = new Map<string, MonitoredSourceDispatchRecord | null>();
        const readDiscoveries = new Map<string, MonitoredSourceDiscoveryRecord | null>();
        const readCredentials = new Map<string, MonitoredSourceCredentialRecord | null>();

        const txContext: MonitoredSourceTransactionContext & { db?: any } = {
          db,
          // --- Sources ---
          async getSource(sourceId: string): Promise<MonitoredSourceRecord | null> {
            const cleanId = (sourceId || '').trim();
            if (!cleanId) return null;
            if (readSources.has(cleanId)) {
              const cached = readSources.get(cleanId);
              return cached ? structuredClone(cached) : null;
            }
            const docRef = db.collection(sourcesCollection).doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              readSources.set(cleanId, null);
              return null;
            }
            const data = snap.data() as MonitoredSourceRecord;
            const cloned = structuredClone(data);
            readSources.set(cleanId, cloned);
            return structuredClone(data);
          },

          async saveSource(source: MonitoredSourceRecord): Promise<void> {
            if (!source || !source.id) {
              throw new MonitoredSourceError('INVALID_SOURCE', 'Source record must have an id.');
            }
            assertNoCredentialsInMetadata(source, 'monitoredSource');

            const cleanId = source.id.trim();
            if (!readSources.has(cleanId)) {
              throw new MonitoredSourceError(
                'TRANSACTION_READ_REQUIRED',
                `Cannot save monitored source "${cleanId}" without reading it first in the current transaction.`
              );
            }
            const existing = readSources.get(cleanId);
            const docRef = db.collection(sourcesCollection).doc(cleanId);

            if (existing) {
              if (existing.organizationId !== source.organizationId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable organizationId of monitored source "${source.id}".`
                );
              }
              if (existing.userId !== source.userId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable userId of monitored source "${source.id}".`
                );
              }
              if (existing.sourceType !== source.sourceType) {
                throw new MonitoredSourceError(
                  'INVALID_SOURCE',
                  `Cannot modify immutable sourceType of monitored source "${source.id}".`
                );
              }
              if (existing.folderId !== source.folderId) {
                throw new MonitoredSourceError(
                  'INVALID_SOURCE',
                  `Cannot modify immutable folderId of monitored source "${source.id}".`
                );
              }
              if (source.version < existing.version) {
                throw new MonitoredSourceError(
                  'INVALID_SOURCE',
                  `Source version ${source.version} is stale compared to stored version ${existing.version}.`
                );
              }
            }

            const payload: Record<string, any> = {
              ...source,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };

            fsTx.set(docRef, payload, { merge: true });
            readSources.set(cleanId, structuredClone(source));
          },

          // --- Import Attempts ---
          async getImportAttempt(importKey: string): Promise<MonitoredSourceImportAttempt | null> {
            const cleanKey = (importKey || '').trim();
            if (!cleanKey) return null;
            if (readAttempts.has(cleanKey)) {
              const cached = readAttempts.get(cleanKey);
              return cached ? structuredClone(cached) : null;
            }
            const docId = encodeImportKeyDocId(cleanKey);
            const docRef = db.collection(attemptsCollection).doc(docId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              readAttempts.set(cleanKey, null);
              return null;
            }
            const data = snap.data() as MonitoredSourceImportAttempt;
            const cloned = structuredClone(data);
            readAttempts.set(cleanKey, cloned);
            return structuredClone(data);
          },

          async saveImportAttempt(attempt: MonitoredSourceImportAttempt): Promise<void> {
            if (!attempt || !attempt.importKey) {
              throw new MonitoredSourceError(
                'INVALID_PAYLOAD',
                'Import attempt must have a non-empty importKey.'
              );
            }
            assertNoCredentialsInMetadata(attempt, 'monitoredSourceImportAttempt');

            const cleanKey = attempt.importKey.trim();
            if (!readAttempts.has(cleanKey)) {
              throw new MonitoredSourceError(
                'TRANSACTION_READ_REQUIRED',
                `Cannot save import attempt "${cleanKey}" without reading it first in the current transaction.`
              );
            }
            const existing = readAttempts.get(cleanKey);
            const docId = encodeImportKeyDocId(cleanKey);
            const docRef = db.collection(attemptsCollection).doc(docId);

            if (existing) {
              if (existing.sourceId !== attempt.sourceId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable sourceId of import attempt "${attempt.importKey}".`
                );
              }
              if (existing.organizationId !== attempt.organizationId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable organizationId of import attempt "${attempt.importKey}".`
                );
              }
              if (existing.userId !== attempt.userId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable userId of import attempt "${attempt.importKey}".`
                );
              }

              const currentNowMs = Date.now();
              if (
                existing.leaseWorkerId &&
                attempt.leaseWorkerId &&
                existing.leaseWorkerId !== attempt.leaseWorkerId &&
                existing.leaseExpiresAt &&
                existing.leaseExpiresAt > currentNowMs
              ) {
                throw new MonitoredSourceError(
                  'LEASE_CONFLICT',
                  `Cannot overwrite import attempt "${attempt.importKey}" currently leased by worker "${existing.leaseWorkerId}".`
                );
              }

              if (
                existing.status === 'completed' &&
                (attempt.status === 'initiated' ||
                  attempt.status === 'uploaded' ||
                  attempt.status === 'promotion_pending')
              ) {
                throw new MonitoredSourceError(
                  'INVALID_PAYLOAD',
                  `Cannot regress completed import attempt "${attempt.importKey}" to state "${attempt.status}".`
                );
              }
              if (
                existing.status === 'duplicate_linked' &&
                (attempt.status === 'initiated' ||
                  attempt.status === 'uploaded' ||
                  attempt.status === 'promotion_pending')
              ) {
                throw new MonitoredSourceError(
                  'INVALID_PAYLOAD',
                  `Cannot regress duplicate_linked import attempt "${attempt.importKey}" to state "${attempt.status}".`
                );
              }
            }

            const payload: Record<string, any> = {
              ...attempt,
              ...(getServerTimestamp
                ? {
                    serverUpdatedAt: getServerTimestamp(),
                    ...(attempt.status === 'completed'
                      ? { serverCompletedAt: getServerTimestamp() }
                      : {}),
                  }
                : {}),
            };

            fsTx.set(docRef, payload, { merge: true });
            readAttempts.set(cleanKey, structuredClone(attempt));
          },

          // Note: Blind deletion is intentional for idempotent cleanup of unread/provisional records
          // (e.g. pending import keys after promotion). A prior transactional read is not required,
          // and attempting one after saveImportAttempt would violate Firestore's read-before-write ordering rule.
          async deleteImportAttempt(importKey: string): Promise<void> {
            const cleanKey = (importKey || '').trim();
            if (!cleanKey) return;
            const docId = encodeImportKeyDocId(cleanKey);
            const docRef = db.collection(attemptsCollection).doc(docId);
            if (typeof fsTx.delete === 'function') {
              fsTx.delete(docRef);
            }
            readAttempts.set(cleanKey, null);
          },

          // --- C.5B Schedules ---
          async getSchedule(sourceId: string): Promise<SourceSyncScheduleRecord | null> {
            const cleanId = (sourceId || '').trim();
            if (!cleanId) return null;
            if (readSchedules.has(cleanId)) {
              const cached = readSchedules.get(cleanId);
              return cached ? structuredClone(cached) : null;
            }
            const docRef = db.collection(schedulesCollection).doc(cleanId);
            let snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              const fallbackCol = schedulesCollection === 'sourceSyncSchedules' ? 'monitoredSourceSchedules' : 'sourceSyncSchedules';
              const fallbackSnap = await fsTx.get(db.collection(fallbackCol).doc(cleanId));
              if (fallbackSnap && fallbackSnap.exists) {
                snap = fallbackSnap;
              } else {
                readSchedules.set(cleanId, null);
                return null;
              }
            }
            const data = snap.data() as SourceSyncScheduleRecord;
            const cloned = structuredClone(data);
            readSchedules.set(cleanId, cloned);
            return structuredClone(data);
          },

          async saveSchedule(schedule: SourceSyncScheduleRecord): Promise<void> {
            const val = validateSourceSyncSchedule(schedule);
            if (!val.valid) {
              throw new MonitoredSourceError('INVALID_SOURCE', `Invalid SourceSyncScheduleRecord: ${val.errors.join('; ')}`);
            }
            assertNoCredentialsInMetadata(schedule, 'sourceSyncSchedule');

            const cleanId = schedule.id.trim();
            if (!readSchedules.has(cleanId)) {
              throw new MonitoredSourceError(
                'TRANSACTION_READ_REQUIRED',
                `Cannot save schedule "${cleanId}" without reading it first in the current transaction.`
              );
            }
            const existing = readSchedules.get(cleanId);
            const docRef = db.collection(schedulesCollection).doc(cleanId);

            if (existing) {
              if (existing.organizationId !== schedule.organizationId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable organizationId of schedule "${schedule.id}".`
                );
              }
              if (existing.userId !== schedule.userId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable userId of schedule "${schedule.id}".`
                );
              }
              if (schedule.version <= existing.version) {
                throw new MonitoredSourceError(
                  'INVALID_SOURCE',
                  `Schedule version ${schedule.version} is stale compared to stored version ${existing.version}.`
                );
              }
            }

            const payload: Record<string, any> = {
              ...schedule,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };

            fsTx.set(docRef, payload, { merge: true });
            readSchedules.set(cleanId, structuredClone(schedule));
          },

          // --- C.5B Dispatches ---
          async getDispatch(dispatchId: string): Promise<MonitoredSourceDispatchRecord | null> {
            const cleanId = (dispatchId || '').trim();
            if (!cleanId) return null;
            if (readDispatches.has(cleanId)) {
              const cached = readDispatches.get(cleanId);
              return cached ? structuredClone(cached) : null;
            }
            const docRef = db.collection(dispatchesCollection).doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              readDispatches.set(cleanId, null);
              return null;
            }
            const data = snap.data() as MonitoredSourceDispatchRecord;
            const cloned = structuredClone(data);
            readDispatches.set(cleanId, cloned);
            return structuredClone(data);
          },

          async saveDispatch(dispatch: MonitoredSourceDispatchRecord): Promise<void> {
            const val = validateMonitoredSourceDispatch(dispatch);
            if (!val.valid) {
              throw new MonitoredSourceError('INVALID_PAYLOAD', `Invalid MonitoredSourceDispatchRecord: ${val.errors.join('; ')}`);
            }
            assertNoCredentialsInMetadata(dispatch, 'monitoredSourceDispatch');

            const cleanId = dispatch.id.trim();
            if (!readDispatches.has(cleanId)) {
              throw new MonitoredSourceError(
                'TRANSACTION_READ_REQUIRED',
                `Cannot save dispatch "${cleanId}" without reading it first in the current transaction.`
              );
            }
            const existing = readDispatches.get(cleanId);
            const docRef = db.collection(dispatchesCollection).doc(cleanId);

            if (existing) {
              if (existing.sourceId !== dispatch.sourceId ||
                  existing.organizationId !== dispatch.organizationId ||
                  existing.userId !== dispatch.userId) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Cannot modify immutable tenant/identity fields of dispatch "${dispatch.id}".`
                );
              }

              // Terminal state guard
              if (existing.status === 'completed' && dispatch.status !== 'completed') {
                throw new MonitoredSourceError('INVALID_STATE', `Cannot regress completed dispatch "${dispatch.id}".`);
              }
              if (existing.status === 'abandoned' && dispatch.status !== 'abandoned') {
                throw new MonitoredSourceError('INVALID_STATE', `Cannot regress abandoned dispatch "${dispatch.id}".`);
              }

              // Stale fencing generation guard
              if (dispatch.fencingToken < existing.fencingToken) {
                throw new MonitoredSourceError(
                  'FENCING_VIOLATION',
                  `Dispatch fencingToken ${dispatch.fencingToken} is older than stored generation ${existing.fencingToken}.`
                );
              }
            }

            const payload: Record<string, any> = {
              ...dispatch,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };

            fsTx.set(docRef, payload, { merge: true });
            readDispatches.set(cleanId, structuredClone(dispatch));
          },

          // --- C.5B Discoveries ---
          async getDiscovery(discoveryId: string): Promise<MonitoredSourceDiscoveryRecord | null> {
            const cleanId = (discoveryId || '').trim();
            if (!cleanId) return null;
            if (readDiscoveries.has(cleanId)) {
              const cached = readDiscoveries.get(cleanId);
              return cached ? structuredClone(cached) : null;
            }
            const docRef = db.collection(discoveriesCollection).doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              readDiscoveries.set(cleanId, null);
              return null;
            }
            const data = snap.data() as MonitoredSourceDiscoveryRecord;
            const cloned = structuredClone(data);
            readDiscoveries.set(cleanId, cloned);
            return structuredClone(data);
          },

          async saveDiscovery(discovery: MonitoredSourceDiscoveryRecord): Promise<void> {
            const val = validateMonitoredSourceDiscovery(discovery);
            if (!val.valid) {
              throw new MonitoredSourceError('INVALID_PAYLOAD', `Invalid MonitoredSourceDiscoveryRecord: ${val.errors.join('; ')}`);
            }
            assertNoCredentialsInMetadata(discovery, 'monitoredSourceDiscovery');

            const cleanId = discovery.id.trim();
            if (!readDiscoveries.has(cleanId)) {
              throw new MonitoredSourceError(
                'TRANSACTION_READ_REQUIRED',
                `Cannot save discovery "${cleanId}" without reading it first in the current transaction.`
              );
            }
            const existing = readDiscoveries.get(cleanId);
            const docRef = db.collection(discoveriesCollection).doc(cleanId);

            let toWrite: MonitoredSourceDiscoveryRecord = discovery;
            if (existing) {
              toWrite = mergeDiscoveryRecord(existing, discovery);
            }

            const payload: Record<string, any> = {
              ...toWrite,
              ...(getServerTimestamp ? { serverUpdatedAt: getServerTimestamp() } : {}),
            };

            fsTx.set(docRef, payload, { merge: true });
            readDiscoveries.set(cleanId, structuredClone(toWrite));
          },

          // --- Credentials (C.5B.5 Transactional Consistency) ---
          async getCredential(credentialRef: string): Promise<MonitoredSourceCredentialRecord | null> {
            const cleanRef = (credentialRef || '').trim().replace(/^\/+|\/+$/g, '');
            if (!cleanRef) return null;
            if (readCredentials.has(cleanRef)) {
              const cached = readCredentials.get(cleanRef);
              return cached ? structuredClone(cached) : null;
            }
            const docRef = db.collection(credentialsCollection).doc(cleanRef);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) {
              readCredentials.set(cleanRef, null);
              return null;
            }
            const data = snap.data() as any;
            const credRecord: MonitoredSourceCredentialRecord = {
              id: cleanRef,
              ...data,
            };
            const cloned = structuredClone(credRecord);
            readCredentials.set(cleanRef, cloned);
            return structuredClone(credRecord);
          },

          firestoreTransaction: fsTx,

          // --- Transaction-bound Provenance & Publication Gate Evidence Readers ---
          async getRecording(recordingId: string): Promise<any | null> {
            const cleanId = (recordingId || '').trim();
            if (!cleanId) return null;
            const docRef = db.collection('recordings').doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) return null;
            const data = typeof snap.data === 'function' ? snap.data() : snap;
            return { ...data, id: cleanId };
          },

          async getTranscriptVersion(recordingId: string, version: number): Promise<any | null> {
            const cleanId = (recordingId || '').trim();
            if (!cleanId || typeof version !== 'number') return null;
            const docRef = db
              .collection('recordings')
              .doc(cleanId)
              .collection('transcriptVersions')
              .doc(String(version));
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) return null;
            return typeof snap.data === 'function' ? snap.data() : snap;
          },

          async getTranscriptChunk(
            recordingId: string,
            version: number,
            chunkIndex: number,
            stagedAttemptKey?: string
          ): Promise<any | null> {
            const cleanId = (recordingId || '').trim();
            if (!cleanId || typeof version !== 'number' || typeof chunkIndex !== 'number') return null;
            const docRef = db
              .collection('recordings')
              .doc(cleanId)
              .collection('transcriptVersions')
              .doc(String(version))
              .collection('chunks')
              .doc(String(chunkIndex));
            const snap = await fsTx.get(docRef);
            if (snap && snap.exists) {
              return typeof snap.data === 'function' ? snap.data() : snap;
            }
            const cleanStagedKey = typeof stagedAttemptKey === 'string' ? stagedAttemptKey.trim() : '';
            if (cleanStagedKey) {
              const stagedChunkId = `${cleanStagedKey}_v${version}_chk_${chunkIndex}`;
              const stagedChunkRef = db
                .collection('recordings')
                .doc(cleanId)
                .collection('stagedAttempts')
                .doc(cleanStagedKey)
                .collection('chunks')
                .doc(stagedChunkId);
              const stagedSnap = await fsTx.get(stagedChunkRef);
              if (stagedSnap && stagedSnap.exists) {
                return typeof stagedSnap.data === 'function' ? stagedSnap.data() : stagedSnap;
              }
            }
            return null;
          },

          async getJob(jobId: string): Promise<any | null> {
            const cleanId = (jobId || '').trim();
            if (!cleanId) return null;
            const docRef = db.collection('ingestionJobs').doc(cleanId);
            const snap = await fsTx.get(docRef);
            if (!snap || !snap.exists) return null;
            const data = typeof snap.data === 'function' ? snap.data() : snap;
            return { ...data, id: cleanId };
          },

          async getAttempt(
            attemptId: string,
            jobId?: string,
            extra?: { recordingId?: string; stagedAttemptKey?: string }
          ): Promise<any | null> {
            const cleanId = (attemptId || '').trim();
            if (!cleanId) return null;
            // 1. Check under ingestionJobs/{jobId}/attempts/{attemptId} if jobId provided
            if (jobId) {
              const subRef = db
                .collection('ingestionJobs')
                .doc(jobId.trim())
                .collection('attempts')
                .doc(cleanId);
              const subSnap = await fsTx.get(subRef);
              if (subSnap && subSnap.exists) {
                const data = typeof subSnap.data === 'function' ? subSnap.data() : subSnap;
                return { ...data, id: cleanId, _isSubcollectionAttempt: true };
              }
            }
            // 2. Check top-level transcriptionAttempts/{attemptId}
            const topRef = db.collection('transcriptionAttempts').doc(cleanId);
            const topSnap = await fsTx.get(topRef);
            if (topSnap && topSnap.exists) {
              const data = typeof topSnap.data === 'function' ? topSnap.data() : topSnap;
              return { ...data, id: cleanId };
            }
            // 3. Check stagingAttempts/{attemptId}
            const stageRef = db.collection('stagingAttempts').doc(cleanId);
            const stageSnap = await fsTx.get(stageRef);
            if (stageSnap && stageSnap.exists) {
              const data = typeof stageSnap.data === 'function' ? stageSnap.data() : stageSnap;
              return { ...data, id: cleanId };
            }
            // 4. Check canonical recordings/{recordingId}/stagedAttempts/{stagedAttemptKey}
            const recId = extra?.recordingId?.trim();
            const stagedKey = extra?.stagedAttemptKey?.trim();
            if (recId && stagedKey) {
              const stagedRef = db
                .collection('recordings')
                .doc(recId)
                .collection('stagedAttempts')
                .doc(stagedKey);
              const stagedSnap = await fsTx.get(stagedRef);
              if (stagedSnap && stagedSnap.exists) {
                const data = (typeof stagedSnap.data === 'function' ? stagedSnap.data() : stagedSnap) as Record<string, any>;
                return {
                  ...data,
                  id: cleanId,
                  jobId: data.jobId ?? data.identity?.jobId,
                  recordingId: data.recordingId ?? data.identity?.recordingId,
                  transcriptionAttemptId:
                    data.transcriptionAttemptId ?? data.identity?.transcriptionAttemptId,
                  leaseGeneration: data.leaseGeneration ?? data.identity?.leaseGeneration,
                  _isSubcollectionAttempt: true,
                  _isStagedAttempt: true,
                };
              }
            }
            return null;
          },
        };

        return fn(txContext);
      });
    },

    // ========================================================================
    // Non-Transactional Convenience & Query Accessors
    // ========================================================================

    // --- Sources (C.5A) ---
    async getSource(sourceId: string): Promise<MonitoredSourceRecord | null> {
      return this.runTransaction(async (tx) => tx.getSource(sourceId));
    },

    async saveSource(source: MonitoredSourceRecord): Promise<void> {
      return this.runTransaction(async (tx) => {
        await tx.getSource(source.id);
        await tx.saveSource!(source);
      });
    },

    async listSources(options?: ListSourcesOptions): Promise<MonitoredSourceRecord[]> {
      const colRef = db.collection(sourcesCollection);
      if (typeof colRef.where !== 'function') {
        if (typeof (db as any).docs !== 'undefined') {
          const results: MonitoredSourceRecord[] = [];
          for (const [key, val] of (db as any).docs.entries()) {
            if (!key.startsWith(`${sourcesCollection}/`)) continue;
            const src = val as MonitoredSourceRecord;
            if (options?.organizationId !== undefined && src.organizationId !== options.organizationId) continue;
            if (options?.userId && src.userId !== options.userId) continue;
            if (options?.sourceType && src.sourceType !== options.sourceType) continue;
            if (options?.status && src.status !== options.status) continue;
            results.push(src);
          }
          return results;
        }
        return [];
      }

      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      if (options?.organizationId !== undefined) {
        q = q.where('organizationId', '==', options.organizationId);
      }
      if (options?.userId) {
        q = q.where('userId', '==', options.userId.trim());
      }
      if (options?.sourceType) {
        q = q.where('sourceType', '==', options.sourceType);
      }
      if (options?.status) {
        q = q.where('status', '==', options.status);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      let records = snap.docs.map((d) => d.data() as MonitoredSourceRecord);
      if (options?.limit && options.limit > 0) {
        records = records.slice(0, options.limit);
      }
      return records;
    },

    // --- Import Attempts (C.5A) ---
    async getImportAttempt(importKey: string): Promise<MonitoredSourceImportAttempt | null> {
      return this.runTransaction(async (tx) => tx.getImportAttempt(importKey));
    },

    async listIncompleteAttempts(
      queryOptions?: ListIncompleteAttemptsQueryOptions
    ): Promise<MonitoredSourceImportAttempt[]> {
      const colRef = db.collection(attemptsCollection);
      if (typeof colRef.where !== 'function') return [];

      if (queryOptions?.organizationId === null) {
        const cleanUserId = typeof queryOptions.userId === 'string' ? queryOptions.userId.trim() : '';
        if (!cleanUserId) {
          throw new MonitoredSourceError(
            'INVALID_QUERY',
            'userId is required and must not be empty for personal-source queries (organizationId === null).'
          );
        }
      }

      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      const cleanUserId = typeof queryOptions?.userId === 'string' ? queryOptions.userId.trim() : '';
      if (cleanUserId) {
        q = q.where('userId', '==', cleanUserId);
      }
      if (queryOptions?.organizationId !== undefined) {
        q = q.where('organizationId', '==', queryOptions.organizationId);
      }
      if (queryOptions?.sourceId) {
        q = q.where('sourceId', '==', queryOptions.sourceId);
      }
      q = q.where('status', 'in', ['initiated', 'uploaded', 'promotion_pending']);

      const orderDirection = queryOptions?.orderDirection ?? 'asc';
      if (typeof q.orderBy === 'function') {
        q = q.orderBy('createdAt', orderDirection);
        q = q.orderBy('__name__', orderDirection);
      }

      let cursor: ListIncompleteAttemptsCursor | undefined;
      if (queryOptions?.cursor) {
        cursor = queryOptions.cursor;
      } else if (queryOptions?.cursorCreatedAt) {
        cursor = {
          createdAt: queryOptions.cursorCreatedAt,
          importKey: queryOptions.cursorImportKey || '',
        };
      }

      if (cursor) {
        const cleanImportKey = (cursor.importKey || '').trim();
        if (!cursor.createdAt || !cleanImportKey) {
          throw new MonitoredSourceError(
            'INVALID_QUERY',
            'Compound cursor pagination requires valid createdAt and non-empty importKey.'
          );
        }
        if (typeof q.startAfter === 'function') {
          const cursorDocId = encodeImportKeyDocId(cleanImportKey);
          q = q.startAfter(cursor.createdAt, cursorDocId);
        } else {
          throw new MonitoredSourceError(
            'INVALID_QUERY',
            'Compound cursor pagination requires startAfter support on query adapter.'
          );
        }
      }

      const maxResults = queryOptions?.limit ?? 50;
      if (typeof q.limit === 'function') {
        q = q.limit(maxResults);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      return snap.docs
        .map((d) => d.data() as MonitoredSourceImportAttempt)
        .filter(
          (a) =>
            a.status === 'initiated' ||
            a.status === 'uploaded' ||
            a.status === 'promotion_pending'
        );
    },

    // --- Schedules (C.5B Control Plane) ---
    async getSchedule(sourceId: string): Promise<SourceSyncScheduleRecord | null> {
      return this.runTransaction(async (tx) => tx.getSchedule!(sourceId));
    },

    async saveSchedule(schedule: SourceSyncScheduleRecord): Promise<void> {
      return this.runTransaction(async (tx) => {
        await tx.getSchedule!(schedule.id);
        await tx.saveSchedule!(schedule);
      });
    },

    async claimSchedule(
      sourceId: string,
      params: { claimOwner: string; claimDurationMs: number; nowMs?: number }
    ): Promise<{ schedule: SourceSyncScheduleRecord; dispatchId: string; fencingToken: number }> {
      const nowMs = params.nowMs ?? Date.now();
      return this.runTransaction(async (tx) => {
        const sched = await tx.getSchedule!(sourceId);
        if (!sched) {
          throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${sourceId}" does not exist.`);
        }
        if (sched.status !== 'active') {
          throw new MonitoredSourceError('SOURCE_INACTIVE', `Schedule for source "${sourceId}" is not active (status: "${sched.status}").`);
        }

        // Lease check: reject if currently claimed by a different active owner
        if (
          sched.dispatchClaimOwner &&
          sched.dispatchClaimOwner !== params.claimOwner &&
          sched.dispatchClaimExpiresAt &&
          sched.dispatchClaimExpiresAt > nowMs
        ) {
          throw new MonitoredSourceError(
            'LEASE_CONFLICT',
            `Schedule "${sourceId}" is currently leased by owner "${sched.dispatchClaimOwner}".`
          );
        }

        const newFencingToken = sched.dispatchFencingToken + 1;
        const slot = Math.floor(Date.parse(sched.nextSyncAt) / 1000);
        const dispatchId = buildDispatchId(sourceId, slot);

        sched.dispatchFencingToken = newFencingToken;
        sched.activeDispatchId = dispatchId;
        sched.dispatchClaimOwner = params.claimOwner;
        sched.dispatchClaimExpiresAt = nowMs + params.claimDurationMs;
        sched.version += 1;
        sched.updatedAt = new Date(nowMs).toISOString();

        await tx.saveSchedule!(sched);
        return { schedule: sched, dispatchId, fencingToken: newFencingToken };
      });
    },

    async releaseScheduleClaim(
      sourceId: string,
      params: { expectedFencingToken: number; nextSyncAt?: string; nowMs?: number }
    ): Promise<SourceSyncScheduleRecord> {
      const nowMs = params.nowMs ?? Date.now();
      return this.runTransaction(async (tx) => {
        const sched = await tx.getSchedule!(sourceId);
        if (!sched) {
          throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${sourceId}" does not exist.`);
        }
        if (sched.dispatchFencingToken !== params.expectedFencingToken) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Cannot release schedule claim: expected fencing token ${params.expectedFencingToken}, found ${sched.dispatchFencingToken}.`
          );
        }

        sched.activeDispatchId = null;
        sched.dispatchClaimOwner = null;
        sched.dispatchClaimExpiresAt = null;
        if (params.nextSyncAt) {
          sched.nextSyncAt = params.nextSyncAt;
        }
        sched.version += 1;
        sched.updatedAt = new Date(nowMs).toISOString();

        await tx.saveSchedule!(sched);
        return sched;
      });
    },

    async listActiveSchedulesDue(
      options?: ListActiveSchedulesDueOptions
    ): Promise<SourceSyncScheduleRecord[]> {
      const colRef = db.collection(schedulesCollection);
      if (typeof colRef.where !== 'function') return [];

      const nowIso = options?.nowIso ?? new Date().toISOString();
      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      q = q.where('status', '==', 'active');
      q = q.where('nextSyncAt', '<=', nowIso);

      if (typeof q.orderBy === 'function') {
        q = q.orderBy('nextSyncAt', 'asc');
        q = q.orderBy('__name__', 'asc');
      }

      if (options?.cursor && typeof q.startAfter === 'function') {
        q = q.startAfter(options.cursor.nextSyncAt, options.cursor.id);
      }

      const maxResults = options?.limit ?? 50;
      if (typeof q.limit === 'function') {
        q = q.limit(maxResults);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      return snap.docs.map((d) => d.data() as SourceSyncScheduleRecord);
    },

    // --- Dispatches (C.5B Dispatch Outbox) ---
    async getDispatch(dispatchId: string): Promise<MonitoredSourceDispatchRecord | null> {
      return this.runTransaction(async (tx) => tx.getDispatch!(dispatchId));
    },

    async saveDispatch(dispatch: MonitoredSourceDispatchRecord): Promise<void> {
      return this.runTransaction(async (tx) => {
        await tx.getDispatch!(dispatch.id);
        await tx.saveDispatch!(dispatch);
      });
    },

    async claimScheduleAndCreateDispatch(params: {
      sourceId: string;
      scheduledSlot: number | string;
      claimOwner: string;
      claimDurationMs: number;
      maxRetries?: number;
      nowMs?: number;
    }): Promise<{ schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord }> {
      const nowMs = params.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();

      return this.runTransaction(async (tx) => {
        // 1. Transactionally read the schedule and dispatch before any writes
        const sched = await tx.getSchedule!(params.sourceId);
        if (!sched) {
          throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${params.sourceId}" does not exist.`);
        }
        if (sched.status !== 'active') {
          throw new MonitoredSourceError('SOURCE_INACTIVE', `Schedule for source "${params.sourceId}" is not active.`);
        }

        if (
          sched.dispatchClaimOwner &&
          sched.dispatchClaimOwner !== params.claimOwner &&
          sched.dispatchClaimExpiresAt &&
          sched.dispatchClaimExpiresAt > nowMs
        ) {
          throw new MonitoredSourceError(
            'LEASE_CONFLICT',
            `Schedule "${params.sourceId}" is currently leased by owner "${sched.dispatchClaimOwner}".`
          );
        }

        const newFencingToken = sched.dispatchFencingToken + 1;
        const dispatchId = buildDispatchId(params.sourceId, params.scheduledSlot);

        // Transactionally read the dispatch outbox record before any writes
        const existingDispatch = await tx.getDispatch!(dispatchId);
        let dispatch: MonitoredSourceDispatchRecord;

        if (existingDispatch) {
          if (existingDispatch.status === 'completed') {
            throw new MonitoredSourceError('INVALID_STATE', `Dispatch "${dispatchId}" is already completed.`);
          }
          if (existingDispatch.status === 'abandoned') {
            throw new MonitoredSourceError('INVALID_STATE', `Dispatch "${dispatchId}" was abandoned.`);
          }

          dispatch = {
            ...existingDispatch,
            fencingToken: newFencingToken,
            claimOwner: params.claimOwner,
            claimExpiresAt: nowMs + params.claimDurationMs,
            status: 'claimed',
            updatedAt: nowIso,
          };
        } else {
          dispatch = {
            id: dispatchId,
            sourceId: sched.id,
            organizationId: sched.organizationId,
            userId: sched.userId,
            fencingToken: newFencingToken,
            claimOwner: params.claimOwner,
            claimExpiresAt: nowMs + params.claimDurationMs,
            status: 'claimed',
            taskName: null,
            retryCount: 0,
            maxRetries: params.maxRetries ?? 3,
            lastError: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
        }

        // 2. Perform transactional writes only after all reads have completed
        sched.dispatchFencingToken = newFencingToken;
        sched.activeDispatchId = dispatchId;
        sched.dispatchClaimOwner = params.claimOwner;
        sched.dispatchClaimExpiresAt = nowMs + params.claimDurationMs;
        sched.version += 1;
        sched.updatedAt = nowIso;

        await tx.saveSchedule!(sched);
        await tx.saveDispatch!(dispatch);
        return { schedule: sched, dispatch };
      });
    },

    async transitionDispatch(params: {
      dispatchId: string;
      fromStatuses?: MonitoredSourceDispatchStatus[];
      toStatus: MonitoredSourceDispatchStatus;
      expectedFencingToken: number;
      expectedClaimOwner?: string;
      workerId?: string;
      leaseDurationMs?: number;
      taskName?: string | null;
      lastError?: string | null;
      retryCount?: number;
      retryable?: boolean;
      nextRetryAt?: number | null;
      nextSyncAt?: string;
      nowMs?: number;
    }): Promise<{ schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord }> {
      const nowMs = params.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();

      return this.runTransaction(async (tx) => {
        const dispatch = await tx.getDispatch!(params.dispatchId);
        if (!dispatch) {
          throw new MonitoredSourceError('INVALID_STATE', `Dispatch "${params.dispatchId}" does not exist.`);
        }

        // Fencing check
        if (dispatch.fencingToken !== params.expectedFencingToken) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Cannot transition dispatch "${params.dispatchId}": expected fencing token ${params.expectedFencingToken}, found ${dispatch.fencingToken}.`
          );
        }

        // Ownership check for active running worker
        if (params.expectedClaimOwner !== undefined && dispatch.claimOwner !== params.expectedClaimOwner) {
          throw new MonitoredSourceError(
            'LEASE_CONFLICT',
            `Cannot transition dispatch "${params.dispatchId}": owned by "${dispatch.claimOwner}", expected "${params.expectedClaimOwner}".`
          );
        }

        // Precondition check on existing status
        if (params.fromStatuses && params.fromStatuses.length > 0) {
          if (!params.fromStatuses.includes(dispatch.status)) {
            throw new MonitoredSourceError(
              'INVALID_STATE',
              `Dispatch "${params.dispatchId}" status is "${dispatch.status}", expected one of: ${params.fromStatuses.join(', ')}.`
            );
          }
        }

        // Prevent concurrent takeover of an unexpired 'running' lease
        if (dispatch.status === 'running' && params.toStatus === 'running' && dispatch.claimExpiresAt > nowMs) {
          throw new MonitoredSourceError(
            'LEASE_CONFLICT',
            `Dispatch "${params.dispatchId}" already has an active unexpired lease owned by "${dispatch.claimOwner}" until ${dispatch.claimExpiresAt}.`
          );
        }

        const sched = await tx.getSchedule!(dispatch.sourceId);
        if (!sched) {
          throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${dispatch.sourceId}" does not exist.`);
        }

        // Verify schedule alignment
        if (sched.dispatchFencingToken !== params.expectedFencingToken) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Schedule dispatchFencingToken (${sched.dispatchFencingToken}) does not match expected token (${params.expectedFencingToken}).`
          );
        }

        // Mutate dispatch
        dispatch.status = params.toStatus;
        if (params.workerId) {
          dispatch.claimOwner = params.workerId;
        }
        if (params.leaseDurationMs) {
          const newExpiry = nowMs + params.leaseDurationMs;
          dispatch.claimExpiresAt = newExpiry;
          sched.dispatchClaimExpiresAt = newExpiry;
          if (params.workerId) {
            sched.dispatchClaimOwner = params.workerId;
          }
        }
        if (params.taskName !== undefined) {
          dispatch.taskName = params.taskName;
        }
        if (params.lastError !== undefined) {
          dispatch.lastError = params.lastError;
        }
        if (params.retryCount !== undefined) {
          dispatch.retryCount = params.retryCount;
        }
        if (params.retryable !== undefined) {
          dispatch.retryable = params.retryable;
        }
        if (params.nextRetryAt !== undefined) {
          dispatch.nextRetryAt = params.nextRetryAt;
        }
        if (params.toStatus === 'running') {
          dispatch.nextRetryAt = null;
        }
        dispatch.updatedAt = nowIso;

        // Release schedule claim on terminal states or retryable failure
        if (params.toStatus === 'completed' || params.toStatus === 'abandoned' || params.toStatus === 'failed') {
          if (params.toStatus === 'failed' && params.retryable === true) {
            // Preserve activeDispatchId so scheduler does not spawn a competing dispatch during retry backoff
            dispatch.claimExpiresAt = nowMs;
          } else {
            sched.activeDispatchId = null;
          }
          sched.dispatchClaimOwner = null;
          sched.dispatchClaimExpiresAt = null;
        }
        if (params.nextSyncAt !== undefined) {
          sched.nextSyncAt = params.nextSyncAt;
        }
        sched.version += 1;
        sched.updatedAt = nowIso;

        await tx.saveDispatch!(dispatch);
        await tx.saveSchedule!(sched);

        return { schedule: sched, dispatch };
      });
    },

    async renewDispatchLease(params: {
      dispatchId: string;
      expectedFencingToken: number;
      workerId: string;
      leaseDurationMs: number;
      nowMs?: number;
    }): Promise<{ schedule: SourceSyncScheduleRecord; dispatch: MonitoredSourceDispatchRecord; claimExpiresAt: number }> {
      const nowMs = params.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();

      return this.runTransaction(async (tx) => {
        const dispatch = await tx.getDispatch!(params.dispatchId);
        if (!dispatch) {
          throw new MonitoredSourceError('INVALID_STATE', `Dispatch "${params.dispatchId}" does not exist.`);
        }

        if (dispatch.fencingToken !== params.expectedFencingToken) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Cannot renew lease for dispatch "${params.dispatchId}": expected fencing token ${params.expectedFencingToken}, found ${dispatch.fencingToken}.`
          );
        }

        if (dispatch.status !== 'running') {
          throw new MonitoredSourceError(
            'INVALID_STATE',
            `Cannot renew lease for dispatch "${params.dispatchId}" in status "${dispatch.status}".`
          );
        }

        if (dispatch.claimOwner !== params.workerId) {
          throw new MonitoredSourceError(
            'LEASE_CONFLICT',
            `Cannot renew lease for dispatch "${params.dispatchId}": owned by "${dispatch.claimOwner}", not "${params.workerId}".`
          );
        }

        if (dispatch.claimExpiresAt <= nowMs) {
          throw new MonitoredSourceError(
            'LEASE_CONFLICT',
            `Cannot renew expired lease for dispatch "${params.dispatchId}" (expired at ${dispatch.claimExpiresAt} <= ${nowMs}).`
          );
        }

        const sched = await tx.getSchedule!(dispatch.sourceId);
        if (!sched) {
          throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${dispatch.sourceId}" does not exist.`);
        }

        if (sched.dispatchFencingToken !== params.expectedFencingToken) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Schedule dispatchFencingToken (${sched.dispatchFencingToken}) does not match expected token (${params.expectedFencingToken}).`
          );
        }

        const newExpiry = nowMs + params.leaseDurationMs;
        dispatch.claimExpiresAt = newExpiry;
        dispatch.updatedAt = nowIso;
        sched.dispatchClaimOwner = params.workerId;
        sched.dispatchClaimExpiresAt = newExpiry;
        sched.version += 1;
        sched.updatedAt = nowIso;

        await tx.saveDispatch!(dispatch);
        await tx.saveSchedule!(sched);

        return { schedule: sched, dispatch, claimExpiresAt: newExpiry };
      });
    },

    async listDispatchesBySource(
      sourceId: string,
      options?: ListDispatchesBySourceOptions
    ): Promise<MonitoredSourceDispatchRecord[]> {
      const colRef = db.collection(dispatchesCollection);
      if (typeof colRef.where !== 'function') return [];

      const cleanId = (sourceId || '').trim();
      if (!cleanId) return [];

      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      q = q.where('sourceId', '==', cleanId);
      if (options?.status) {
        q = q.where('status', '==', options.status);
      }

      const orderDirection = options?.orderDirection ?? 'desc';
      if (typeof q.orderBy === 'function') {
        q = q.orderBy('createdAt', orderDirection);
        q = q.orderBy('__name__', orderDirection);
      }

      if (options?.cursor && typeof q.startAfter === 'function') {
        q = q.startAfter(options.cursor.createdAt, options.cursor.id);
      }

      const maxResults = options?.limit ?? 50;
      if (typeof q.limit === 'function') {
        q = q.limit(maxResults);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      return snap.docs.map((d) => d.data() as MonitoredSourceDispatchRecord);
    },

    async listExpiredDispatches(
      params?: ListExpiredDispatchesOptions
    ): Promise<MonitoredSourceDispatchRecord[]> {
      const colRef = db.collection(dispatchesCollection);
      if (typeof colRef.where !== 'function') return [];

      const nowMs = params?.nowMs ?? Date.now();
      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      q = q.where('status', 'in', ['claimed', 'running']);
      q = q.where('claimExpiresAt', '<', nowMs);

      if (typeof q.orderBy === 'function') {
        q = q.orderBy('claimExpiresAt', 'asc');
        q = q.orderBy('__name__', 'asc');
      }

      const maxResults = params?.limit ?? 50;
      if (typeof q.limit === 'function') {
        q = q.limit(maxResults);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      return snap.docs.map((d) => d.data() as MonitoredSourceDispatchRecord);
    },

    // --- Discoveries (C.5B Discovery Outbox) ---
    async getDiscovery(discoveryId: string): Promise<MonitoredSourceDiscoveryRecord | null> {
      return this.runTransaction(async (tx) => tx.getDiscovery!(discoveryId));
    },

    async saveDiscovery(discovery: MonitoredSourceDiscoveryRecord): Promise<void> {
      return this.runTransaction(async (tx) => {
        await tx.getDiscovery!(discovery.id);
        await tx.saveDiscovery!(discovery);
      });
    },

    async upsertDiscoveryBatch(
      discoveries: MonitoredSourceDiscoveryRecord[],
      callerContext?: {
        sourceId: string;
        organizationId: string | null;
        userId: string;
        expectedFencingToken?: number;
        allowRetry?: boolean;
      }
    ): Promise<{ saved: MonitoredSourceDiscoveryRecord[]; skipped: number }> {
      if (!discoveries || discoveries.length === 0) {
        return { saved: [], skipped: 0 };
      }
      if (discoveries.length > 250) {
        throw new MonitoredSourceError(
          'INVALID_PAYLOAD',
          `Discovery batch size of ${discoveries.length} exceeds maximum bounded batch limit of 250 items.`
        );
      }

      return this.runTransaction(async (tx) => {
        // Tenant context validation
        if (callerContext) {
          if (callerContext.expectedFencingToken !== undefined) {
            const sched = await tx.getSchedule!(callerContext.sourceId);
            if (!sched) {
              throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${callerContext.sourceId}" does not exist.`);
            }
            if (sched.dispatchFencingToken !== callerContext.expectedFencingToken) {
              throw new MonitoredSourceError(
                'FENCING_VIOLATION',
                `Caller fencing token (${callerContext.expectedFencingToken}) does not match schedule generation (${sched.dispatchFencingToken}).`
              );
            }
          }

          for (const item of discoveries) {
            if (item.sourceId !== callerContext.sourceId ||
                item.organizationId !== callerContext.organizationId ||
                item.userId !== callerContext.userId) {
              throw new MonitoredSourceError(
                'TENANT_MISMATCH',
                `Discovery item "${item.id}" tenant metadata does not match caller source context.`
              );
            }
          }
        }

        const savedList: MonitoredSourceDiscoveryRecord[] = [];
        let skippedCount = 0;

        // Phase 1: Read all existing discoveries before any writes
        const itemsToProcess: Array<{
          item: MonitoredSourceDiscoveryRecord;
          existing: MonitoredSourceDiscoveryRecord | null;
        }> = [];

        for (const item of discoveries) {
          const val = validateMonitoredSourceDiscovery(item);
          if (!val.valid) {
            throw new MonitoredSourceError('INVALID_PAYLOAD', `Invalid discovery record: ${val.errors.join('; ')}`);
          }

          const existing = await tx.getDiscovery!(item.id);
          itemsToProcess.push({ item, existing });
        }

        // Phase 2: Queue all writes
        for (const { item, existing } of itemsToProcess) {
          if (existing) {
            const merged = mergeDiscoveryRecord(existing, item, callerContext?.allowRetry ?? false);
            await tx.saveDiscovery!(merged);
            savedList.push(merged);
          } else {
            await tx.saveDiscovery!(item);
            savedList.push(item);
          }
        }

        return { saved: savedList, skipped: skippedCount };
      });
    },

    async updateDiscoveryStatus(params: {
      discoveryId: string;
      toStatus: MonitoredSourceDiscoveryStatus;
      fromStatuses?: MonitoredSourceDiscoveryStatus[];
      activeImportKey?: string | null;
      canonicalRecordingId?: string | null;
      lastError?: string | null;
      nowIso?: string;
      expectedFencingToken?: number;
      sourceId?: string;
      organizationId?: string | null;
      userId?: string;
      metadataUpdates?: Partial<
        Pick<
          MonitoredSourceDiscoveryRecord,
          'fileName' | 'fileSize' | 'mimeType' | 'providerRevision' | 'providerModifiedAt'
        >
      >;
    }): Promise<MonitoredSourceDiscoveryRecord> {
      const nowIso = params.nowIso ?? new Date().toISOString();

      return this.runTransaction(async (tx) => {
        const existing = await tx.getDiscovery!(params.discoveryId);
        if (!existing) {
          throw new MonitoredSourceError('INVALID_STATE', `Discovery record "${params.discoveryId}" does not exist.`);
        }

        // 1. Tenant boundary enforcement
        if (params.sourceId !== undefined && existing.sourceId !== params.sourceId) {
          throw new MonitoredSourceError(
            'TENANT_MISMATCH',
            `Discovery sourceId "${existing.sourceId}" does not match caller sourceId "${params.sourceId}".`
          );
        }
        if (params.organizationId !== undefined && existing.organizationId !== params.organizationId) {
          throw new MonitoredSourceError(
            'TENANT_MISMATCH',
            `Discovery organizationId "${existing.organizationId}" does not match caller organizationId "${params.organizationId}".`
          );
        }
        if (params.userId !== undefined && existing.userId !== params.userId) {
          throw new MonitoredSourceError(
            'TENANT_MISMATCH',
            `Discovery userId "${existing.userId}" does not match caller userId "${params.userId}".`
          );
        }

        // 2. Authoritative schedule fencing validation
        if (params.expectedFencingToken !== undefined) {
          const sched = await tx.getSchedule!(existing.sourceId);
          if (!sched) {
            throw new MonitoredSourceError('SOURCE_NOT_FOUND', `Schedule for source "${existing.sourceId}" does not exist.`);
          }
          if (sched.dispatchFencingToken !== params.expectedFencingToken) {
            throw new MonitoredSourceError(
              'FENCING_VIOLATION',
              `Caller fencingToken ${params.expectedFencingToken} does not match active schedule fencingToken ${sched.dispatchFencingToken}.`
            );
          }
        }

        // 3. Status transition state-machine check
        if (params.fromStatuses && params.fromStatuses.length > 0) {
          if (!params.fromStatuses.includes(existing.status)) {
            throw new MonitoredSourceError(
              'INVALID_STATE',
              `Discovery "${params.discoveryId}" status is "${existing.status}", expected one of: ${params.fromStatuses.join(', ')}.`
            );
          }
        }

        const updated: MonitoredSourceDiscoveryRecord = {
          ...existing,
          status: params.toStatus,
          ...(params.metadataUpdates?.fileName !== undefined ? { fileName: params.metadataUpdates.fileName } : {}),
          ...(params.metadataUpdates?.fileSize !== undefined ? { fileSize: params.metadataUpdates.fileSize } : {}),
          ...(params.metadataUpdates?.mimeType !== undefined ? { mimeType: params.metadataUpdates.mimeType } : {}),
          ...(params.metadataUpdates?.providerRevision !== undefined ? { providerRevision: params.metadataUpdates.providerRevision } : {}),
          ...(params.metadataUpdates?.providerModifiedAt !== undefined ? { providerModifiedAt: params.metadataUpdates.providerModifiedAt } : {}),
          ...(params.activeImportKey !== undefined ? { activeImportKey: params.activeImportKey } : {}),
          ...(params.canonicalRecordingId !== undefined ? { canonicalRecordingId: params.canonicalRecordingId } : {}),
          ...(params.lastError !== undefined ? { lastError: params.lastError } : {}),
          updatedAt: nowIso,
        };

        await tx.saveDiscovery!(updated);
        return updated;
      });
    },

    async listDiscoveriesBySource(
      sourceId: string,
      options?: ListDiscoveriesBySourceOptions
    ): Promise<MonitoredSourceDiscoveryRecord[]> {
      const colRef = db.collection(discoveriesCollection);
      if (typeof colRef.where !== 'function') return [];

      const cleanId = (sourceId || '').trim();
      if (!cleanId) return [];

      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      q = q.where('sourceId', '==', cleanId);
      if (options?.status) {
        q = q.where('status', '==', options.status);
      }
      if (options?.organizationId !== undefined) {
        q = q.where('organizationId', '==', options.organizationId);
      }
      if (options?.userId) {
        q = q.where('userId', '==', options.userId);
      }

      if (typeof q.orderBy === 'function') {
        q = q.orderBy('updatedAt', 'asc');
        q = q.orderBy('__name__', 'asc');
      }

      if (options?.cursor && typeof q.startAfter === 'function') {
        q = q.startAfter(options.cursor.updatedAt, options.cursor.id);
      }

      const maxResults = options?.limit ?? 50;
      if (typeof q.limit === 'function') {
        q = q.limit(maxResults);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      let records = snap.docs.map((d) => d.data() as MonitoredSourceDiscoveryRecord);
      if (options?.organizationId !== undefined) {
        records = records.filter((d) => d.organizationId === options.organizationId);
      }
      if (options?.userId) {
        records = records.filter((d) => d.userId === options.userId);
      }
      return records;
    },

    async listDiscoveriesByArtifact(
      sourceId: string,
      providerArtifactId: string,
      options?: ListDiscoveriesByArtifactOptions
    ): Promise<MonitoredSourceDiscoveryRecord[]> {
      const colRef = db.collection(discoveriesCollection);
      if (typeof colRef.where !== 'function') return [];

      const cleanSource = (sourceId || '').trim();
      const cleanArtifact = (providerArtifactId || '').trim();
      if (!cleanSource || !cleanArtifact) return [];

      let q: FirestoreQueryLike = colRef as unknown as FirestoreQueryLike;
      q = q.where('sourceId', '==', cleanSource);
      q = q.where('providerArtifactId', '==', cleanArtifact);

      if (typeof q.orderBy === 'function') {
        q = q.orderBy('providerRevision', 'asc');
        q = q.orderBy('__name__', 'asc');
      }

      if (options?.cursor && typeof q.startAfter === 'function') {
        q = q.startAfter(options.cursor.providerRevision, options.cursor.id);
      }

      const maxResults = options?.limit ?? 50;
      if (typeof q.limit === 'function') {
        q = q.limit(maxResults);
      }

      const snap = await q.get();
      if (!snap || snap.empty) return [];

      return snap.docs.map((d) => d.data() as MonitoredSourceDiscoveryRecord);
    },

    async allocateAppearanceDiscoveryId(
      params: AllocateAppearanceDiscoveryParams
    ): Promise<string> {
      const cleanSource = (params.sourceId || '').trim();
      const cleanArtifact = (params.providerArtifactId || '').trim();
      const cleanRev = (params.providerRevision || '').trim();
      const nowIso = params.nowIso || new Date().toISOString();

      // 1. Bounded pagination across all historical records for (sourceId, providerArtifactId)
      const sameRevisionDocs: MonitoredSourceDiscoveryRecord[] = [];
      let cursor: { providerRevision: string; id: string } | undefined;
      const pageSize = 50;
      while (true) {
        const page = await this.listDiscoveriesByArtifact(cleanSource, cleanArtifact, {
          limit: pageSize,
          cursor,
        });
        for (const d of page) {
          if (d.providerRevision === cleanRev) {
            sameRevisionDocs.push(d);
          }
        }
        if (page.length < pageSize) break;
        const last = page[page.length - 1];
        if (!last || !last.id) break;
        cursor = { providerRevision: last.providerRevision, id: last.id };
      }

      const existingActiveOrCompleted =
        sameRevisionDocs.find((d) => d.status === 'completed') ||
        sameRevisionDocs.find((d) =>
          ['discovered', 'deferred', 'ready', 'enqueued', 'processing', 'unsupported'].includes(d.status)
        ) ||
        sameRevisionDocs.find((d) => d.status === 'failed');

      if (existingActiveOrCompleted) {
        return existingActiveOrCompleted.id;
      }

      const observedSupersededCount = sameRevisionDocs.filter((d) => d.status === 'superseded').length;
      const baseKey = encodeDiscoveryDocId(cleanSource, cleanArtifact, cleanRev);
      const countersCol = db.collection('monitoredSourceArtifactAppearances');
      const discoveriesCol = db.collection(discoveriesCollection);

      return db.runTransaction(async (tx) => {
        const counterRef = countersCol.doc(baseKey);
        const counterSnap = await tx.get(counterRef);
        const counterData = counterSnap.exists ? (counterSnap.data() as Record<string, any>) : null;

        if (counterData && typeof counterData.activeDiscoveryId === 'string' && counterData.activeDiscoveryId) {
          const activeSnap = await tx.get(discoveriesCol.doc(counterData.activeDiscoveryId));
          if (!activeSnap.exists) {
            return counterData.activeDiscoveryId;
          }
          const activeDoc = activeSnap.data() as MonitoredSourceDiscoveryRecord;
          if (activeDoc.status !== 'superseded') {
            return activeDoc.id;
          }
        }

        const prevEpoch =
          counterData && typeof counterData.lastEpoch === 'number' ? counterData.lastEpoch : -1;
        let nextEpoch = Math.max(prevEpoch + 1, observedSupersededCount);
        let candidateId = encodeDiscoveryDocIdForAppearance(cleanSource, cleanArtifact, cleanRev, nextEpoch);

        // Guard against colliding with a pre-existing doc at candidateId
        let candidateSnap = await tx.get(discoveriesCol.doc(candidateId));
        while (candidateSnap.exists) {
          const existingDoc = candidateSnap.data() as MonitoredSourceDiscoveryRecord;
          if (existingDoc.status !== 'superseded') {
            tx.set(
              counterRef,
              {
                sourceId: cleanSource,
                providerArtifactId: cleanArtifact,
                providerRevision: cleanRev,
                lastEpoch: nextEpoch,
                activeDiscoveryId: existingDoc.id,
                updatedAt: nowIso,
              },
              { merge: true }
            );
            return existingDoc.id;
          }
          nextEpoch += 1;
          candidateId = encodeDiscoveryDocIdForAppearance(cleanSource, cleanArtifact, cleanRev, nextEpoch);
          candidateSnap = await tx.get(discoveriesCol.doc(candidateId));
        }

        tx.set(
          counterRef,
          {
            sourceId: cleanSource,
            providerArtifactId: cleanArtifact,
            providerRevision: cleanRev,
            lastEpoch: nextEpoch,
            activeDiscoveryId: candidateId,
            updatedAt: nowIso,
          },
          { merge: true }
        );
        return candidateId;
      });
    },

    async reconcileDiscoveryParentFolderIds(params: {
      discoveryId: string;
      parentFolderIds: string[];
      sourceId: string;
      organizationId: string | null;
      userId: string;
      nowIso: string;
    }): Promise<void> {
      const col = db.collection(discoveriesCollection);
      const ref = col.doc(params.discoveryId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const current = snap.data() as MonitoredSourceDiscoveryRecord;
        if (
          current.sourceId !== params.sourceId ||
          current.organizationId !== params.organizationId ||
          current.userId !== params.userId
        ) {
          throw new MonitoredSourceError(
            'TENANT_MISMATCH',
            `Tenant mismatch while reconciling parentFolderIds on discovery "${params.discoveryId}".`
          );
        }
        if (
          current.status === 'completed' ||
          current.status === 'superseded' ||
          current.status === 'unsupported' ||
          current.status === 'purged_recording'
        ) {
          return;
        }
        const deduped = Array.from(
          new Set(params.parentFolderIds.filter((p) => typeof p === 'string' && p.trim().length > 0))
        );
        tx.set(
          ref,
          {
            ...current,
            parentFolderIds: deduped,
            updatedAt: params.nowIso,
          },
          { merge: false }
        );
      });
    },

    async upsertShortcutRelationships(
      records: MonitoredSourceShortcutRecord[],
      callerContext: {
        sourceId: string;
        organizationId: string | null;
        userId: string;
        expectedFencingToken?: number;
        allowReactivation?: boolean;
        observedAt?: string;
      }
    ): Promise<void> {
      if (!records || records.length === 0) return;

      const schedulesCol = db.collection('sourceSyncSchedules');
      const shortcutsCol = db.collection('monitoredSourceShortcuts');

      const assertScheduleFencingInTx = async (
        tx: any,
        sourceId: string,
        expectedFencingToken: number,
        operation: string
      ): Promise<void> => {
        const schedSnap = await tx.get(schedulesCol.doc(sourceId));
        if (!schedSnap.exists) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Schedule for source "${sourceId}" does not exist while ${operation}.`
          );
        }
        const sched = schedSnap.data() as SourceSyncScheduleRecord;
        if (sched.dispatchFencingToken !== expectedFencingToken) {
          throw new MonitoredSourceError(
            'FENCING_VIOLATION',
            `Stale fencing token ${expectedFencingToken} (expected ${sched.dispatchFencingToken}) while ${operation}.`
          );
        }
      };

      for (let i = 0; i < records.length; i += 250) {
        const chunk = records.slice(i, i + 250);
        await db.runTransaction(async (tx) => {
          if (typeof callerContext.expectedFencingToken === 'number') {
            await assertScheduleFencingInTx(
              tx,
              callerContext.sourceId,
              callerContext.expectedFencingToken,
              'saving shortcut relationships'
            );
          }

          const existingSnaps = await Promise.all(
            chunk.map((rec) => tx.get(shortcutsCol.doc(rec.id)))
          );

          for (let j = 0; j < chunk.length; j++) {
            const rec = chunk[j];
            if (
              rec.sourceId !== callerContext.sourceId ||
              rec.organizationId !== callerContext.organizationId ||
              rec.userId !== callerContext.userId
            ) {
              throw new MonitoredSourceError(
                'TENANT_MISMATCH',
                `Tenant mismatch while upserting shortcut relationship "${rec.id}".`
              );
            }

            const snap = existingSnaps[j];
            const existing = snap.exists ? (snap.data() as MonitoredSourceShortcutRecord) : null;
            if (existing) {
              if (
                existing.sourceId !== rec.sourceId ||
                existing.organizationId !== rec.organizationId ||
                existing.userId !== rec.userId
              ) {
                throw new MonitoredSourceError(
                  'TENANT_MISMATCH',
                  `Existing shortcut relationship "${rec.id}" belongs to another tenant.`
                );
              }

              // Safe reactivation gate: a 'removed' relationship must NEVER revert to 'active'
              // from a stale/unconfirmed upsert or without an authoritative fresher observation.
              if (existing.status === 'removed') {
                const observedIso = callerContext.observedAt || rec.updatedAt || '';
                const observedMs = Date.parse(observedIso);
                const removedMs = Date.parse(existing.updatedAt || '');
                const hasConfirmedFresherObservation =
                  callerContext.allowReactivation === true &&
                  typeof callerContext.expectedFencingToken === 'number' &&
                  Number.isFinite(observedMs) &&
                  (!Number.isFinite(removedMs) || observedMs >= removedMs);

                if (!hasConfirmedFresherObservation) {
                  continue;
                }
              }
            }

            const dedupedParents = Array.from(
              new Set(
                (rec.parentFolderIds || []).filter((p) => typeof p === 'string' && p.trim().length > 0)
              )
            );
            const toWrite: MonitoredSourceShortcutRecord = {
              ...rec,
              parentFolderIds: dedupedParents,
              status: 'active',
              lastFencingToken: callerContext.expectedFencingToken,
              createdAt: existing?.createdAt || rec.createdAt,
            };
            tx.set(shortcutsCol.doc(rec.id), toWrite, { merge: false });
          }
        });
      }
    },

    async getShortcutRelationship(
      sourceId: string,
      shortcutId: string,
      callerContext: {
        organizationId: string | null;
        userId: string;
      }
    ): Promise<MonitoredSourceShortcutRecord | null> {
      const docId = encodeShortcutDocId(sourceId, shortcutId);
      const snap = await db.collection('monitoredSourceShortcuts').doc(docId).get();
      if (!snap.exists) return null;
      const rec = snap.data() as MonitoredSourceShortcutRecord;
      if (
        rec.sourceId !== sourceId ||
        rec.organizationId !== callerContext.organizationId ||
        rec.userId !== callerContext.userId
      ) {
        throw new MonitoredSourceError(
          'TENANT_MISMATCH',
          `Tenant mismatch accessing shortcut relationship "${docId}".`
        );
      }
      return rec;
    },

    async markShortcutRelationshipRemoved(params: {
      sourceId: string;
      shortcutId: string;
      organizationId: string | null;
      userId: string;
      expectedFencingToken?: number;
      nowIso: string;
    }): Promise<MonitoredSourceShortcutRecord | null> {
      const docId = encodeShortcutDocId(params.sourceId, params.shortcutId);
      const schedulesCol = db.collection('sourceSyncSchedules');
      const ref = db.collection('monitoredSourceShortcuts').doc(docId);

      return db.runTransaction(async (tx) => {
        if (typeof params.expectedFencingToken === 'number') {
          const schedSnap = await tx.get(schedulesCol.doc(params.sourceId));
          if (!schedSnap.exists) {
            throw new MonitoredSourceError(
              'FENCING_VIOLATION',
              `Schedule for source "${params.sourceId}" does not exist while removing shortcut relationship.`
            );
          }
          const sched = schedSnap.data() as SourceSyncScheduleRecord;
          if (sched.dispatchFencingToken !== params.expectedFencingToken) {
            throw new MonitoredSourceError(
              'FENCING_VIOLATION',
              `Stale fencing token ${params.expectedFencingToken} (expected ${sched.dispatchFencingToken}) while removing shortcut relationship.`
            );
          }
        }

        const snap = await tx.get(ref);
        if (!snap.exists) {
          return null;
        }
        const existing = snap.data() as MonitoredSourceShortcutRecord;
        if (
          existing.sourceId !== params.sourceId ||
          existing.organizationId !== params.organizationId ||
          existing.userId !== params.userId
        ) {
          throw new MonitoredSourceError(
            'TENANT_MISMATCH',
            `Tenant mismatch while removing shortcut relationship "${docId}".`
          );
        }

        if (existing.status === 'removed') {
          return existing;
        }

        const updated: MonitoredSourceShortcutRecord = {
          ...existing,
          status: 'removed',
          lastFencingToken: params.expectedFencingToken,
          updatedAt: params.nowIso,
        };
        tx.set(ref, updated, { merge: false });
        return existing;
      });
    },

    async listDiscoveriesByRecording(
      recordingId: string,
      options?: { limit?: number; maxPages?: number }
    ): Promise<MonitoredSourceDiscoveryRecord[]> {
      const colRef = db.collection(discoveriesCollection);
      if (typeof colRef.where !== 'function') return [];

      const cleanRecordingId = (recordingId || '').trim();
      if (!cleanRecordingId) {
        throw new MonitoredSourceError('INVALID_RECORDING_ID', 'recordingId is required for discovery listing.');
      }

      const byId = new Map<string, MonitoredSourceDiscoveryRecord>();
      const pageSize = options?.limit ?? 50;
      const maxPages = options?.maxPages ?? 100;

      // 1. Fully paginate query by canonicalRecordingId
      let lastDoc1: any = null;
      for (let page = 0; page < maxPages; page++) {
        let q1 = colRef
          .where('canonicalRecordingId', '==', cleanRecordingId)
          .orderBy('__name__', 'asc');
        if (lastDoc1 && typeof q1.startAfter === 'function') {
          q1 = q1.startAfter(lastDoc1);
        }
        if (typeof q1.limit === 'function') {
          q1 = q1.limit(pageSize);
        }
        const snap1 = await q1.get();
        if (!snap1 || snap1.empty || !snap1.docs || snap1.docs.length === 0) {
          break;
        }
        for (const doc of snap1.docs) {
          const data = typeof doc.data === 'function' ? doc.data() : doc;
          const docId = data.id || doc.id;
          byId.set(docId, { ...data, id: docId } as MonitoredSourceDiscoveryRecord);
        }
        if (snap1.docs.length < pageSize) {
          break;
        }
        lastDoc1 = snap1.docs[snap1.docs.length - 1];
      }

      // 2. Fully paginate query by legacy recordingId
      let lastDoc2: any = null;
      for (let page = 0; page < maxPages; page++) {
        let q2 = colRef
          .where('recordingId', '==', cleanRecordingId)
          .orderBy('__name__', 'asc');
        if (lastDoc2 && typeof q2.startAfter === 'function') {
          q2 = q2.startAfter(lastDoc2);
        }
        if (typeof q2.limit === 'function') {
          q2 = q2.limit(pageSize);
        }
        const snap2 = await q2.get();
        if (!snap2 || snap2.empty || !snap2.docs || snap2.docs.length === 0) {
          break;
        }
        for (const doc of snap2.docs) {
          const data = typeof doc.data === 'function' ? doc.data() : doc;
          const docId = data.id || doc.id;
          if (!byId.has(docId)) {
            byId.set(docId, { ...data, id: docId } as MonitoredSourceDiscoveryRecord);
          }
        }
        if (snap2.docs.length < pageSize) {
          break;
        }
        lastDoc2 = snap2.docs[snap2.docs.length - 1];
      }

      // 3. Validate recording association and sort deterministically
      const validRecords: MonitoredSourceDiscoveryRecord[] = [];
      for (const disc of byId.values()) {
        const canonical = disc.canonicalRecordingId || (disc as any).recordingId;
        if (canonical === cleanRecordingId) {
          validRecords.push(disc);
        }
      }

      validRecords.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return validRecords;
    },
  };
  return adapter;
}
