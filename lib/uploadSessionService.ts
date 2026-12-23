import type {
  AudioToTextRecord,
  ContentDedupIndexRecord,
  DurableActiveWriterRecord,
  DurableActiveWriterState,
  RecordingPurgeGuardRecord,
  UploadIdempotencyIndexRecord,
  UploadSessionRecord,
  UploadSessionState,
} from '../types';
import {
  computeAuthoritativeRetentionMetadata,
  resolveActorOrgId,
  type RetentionActorContext,
} from './retentionPolicyService';
import {
  assertPurgeGuardAllowsWrite,
  assertValidLifecycleId,
  generateLifecycleId,
  isRecordingPurgeFrozenState,
  isValidActiveWriterRecord,
  RecordingLifecycleError,
} from './recordingLifecycleService';

export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB (preserves existing limit)
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

export const DEFAULT_ALLOWED_AUDIO_MIME_TYPES = new Set<string>([
  'audio/webm',
  'audio/ogg',
  'audio/mp3',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/aac',
  'audio/flac',
  'audio/mp4',
  'audio/m4a',
]);

export type UploadSessionErrorCode =
  | 'UNAUTHENTICATED'
  | 'TENANT_MISMATCH'
  | 'PROJECT_FORBIDDEN'
  | 'TAMPERED_CLIENT_METADATA'
  | 'INVALID_FILE_NAME'
  | 'INVALID_MIME_TYPE'
  | 'INVALID_FILE_SIZE'
  | 'FILE_TOO_LARGE'
  | 'INVALID_CHECKSUM'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'UPLOAD_PURPOSE_MISMATCH'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_EXPIRED'
  | 'SESSION_ABORTED'
  | 'INVALID_STATE_TRANSITION'
  | 'OBJECT_NOT_FOUND'
  | 'SIZE_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'GENERATION_MISMATCH'
  | 'CANONICAL_ACCESS_DENIED'
  | 'CANONICAL_RECORDING_MISSING'
  | 'DEDUP_CONFLICT'
  | 'ACTIVE_WRITER_UNRESOLVED'
  | 'ACTIVE_WRITER_NOT_FOUND'
  | 'ACTIVE_WRITER_INVALID_STATE'
  | 'CANCELLATION_INCONCLUSIVE'
  | 'CANCELLATION_UNSUPPORTED';

export class UploadSessionError extends Error {
  readonly code: UploadSessionErrorCode;

  constructor(code: UploadSessionErrorCode, message: string) {
    super(message);
    this.name = 'UploadSessionError';
    this.code = code;
  }
}

export interface TrustedStorageObjectMetadata {
  exists: boolean;
  storagePath: string;
  size: number;
  contentType: string;
  generation: string | number;
  sha256?: string | null;
}

export interface ResumableStorageAdapter {
  createResumableUploadUrl(params: {
    storagePath: string;
    expectedMimeType: string;
    expectedFileSize: number;
    expiresAt: string;
    origin?: string;
  }): Promise<{ uploadUrl: string }>;
  getTrustedObjectMetadata(storagePath: string): Promise<TrustedStorageObjectMetadata | null>;
  computeObjectSha256?(storagePath: string): Promise<string | null>;
  deleteObject?(
    storagePath: string,
    options?: { ifGenerationMatch?: string | number }
  ): Promise<void>;
  cancelResumableUploadUrl?(uploadUrl: string): Promise<{
    httpStatus: number;
    postCancelUploadStatus?: number | null;
  }>;
}

export interface UploadAuthorizationAdapter {
  canAccessProject(
    actor: RetentionActorContext,
    projectId: string,
    organizationId: string | null
  ): Promise<boolean>;
  canAccessRecording(actor: RetentionActorContext, recordingId: string): Promise<boolean>;
}

export interface UploadTransactionContext {
  getSession(sessionId: string): Promise<UploadSessionRecord | null>;
  getIdempotencyIndex?(
    actorScopeKey: string,
    idempotencyKey: string
  ): Promise<UploadIdempotencyIndexRecord | null>;
  getSessionByIdempotencyKey(
    actorScopeKey: string,
    idempotencyKey: string
  ): Promise<UploadSessionRecord | null>;
  saveSession(session: UploadSessionRecord): Promise<void>;
  getDedupRecord(scopeKey: string): Promise<ContentDedupIndexRecord | null>;
  createDedupRecordIfAbsent(record: ContentDedupIndexRecord): Promise<{ created: boolean }>;
  getRecording(recordingId: string): Promise<AudioToTextRecord | null>;
  saveRecording(recording: AudioToTextRecord): Promise<void>;
  getPurgeGuard(recordingId: string): Promise<RecordingPurgeGuardRecord | null>;
  getActiveWriter(recordingId: string, writerId: string): Promise<DurableActiveWriterRecord | null>;
  saveActiveWriter(writer: DurableActiveWriterRecord): Promise<void>;
}

export interface UploadPersistenceAdapter {
  runTransaction<T>(fn: (tx: UploadTransactionContext) => Promise<T>): Promise<T>;
}

export interface InitiateUploadInput {
  fileName: string;
  mimeType: string;
  fileSize: number;
  sha256: string;
  projectId?: string | null;
  idempotencyKey: string;
  skipIngestionJob?: boolean;
  fencingGeneration?: number | null;
  fencingToken?: string | null;
  // Forbidden client-supplied authoritative fields (checked for tampering)
  storagePath?: unknown;
  organizationId?: unknown;
  userId?: unknown;
  ownerId?: unknown;
  verifiedGeneration?: unknown;
  verifiedSha256?: unknown;
  verifiedFileSize?: unknown;
}

export interface InitiateUploadOptions {
  maxUploadBytes?: number;
  allowedMimeTypes?: Set<string>;
  sessionTtlMs?: number;
  now?: Date | string | number;
  idGenerator?: () => string;
  origin?: string;
}

export interface InitiateUploadResult {
  session: UploadSessionRecord;
  uploadUrl: string;
  idempotentReplay: boolean;
}

const VALID_STATE_TRANSITIONS: Record<UploadSessionState, UploadSessionState[]> = {
  initiated: ['uploading', 'finalizing', 'aborted', 'expired', 'failed'],
  uploading: ['finalizing', 'aborted', 'expired', 'failed'],
  finalizing: ['verified', 'duplicate_linked', 'failed', 'expired'],
  verified: ['queued', 'completed', 'failed'],
  queued: ['completed', 'failed'],
  completed: [],
  failed: ['uploading', 'finalizing', 'aborted'],
  expired: [],
  aborted: [],
  duplicate_linked: [],
};

export function normalizeAudioMimeType(mimeType: string): string {
  const raw = (mimeType || '').trim().toLowerCase();
  const base = raw.includes(';') ? raw.split(';')[0].trim() : raw;
  return base === 'audio/wave' ? 'audio/wav' : base;
}

export function normalizeSha256Hex(sha256: string): string {
  const clean = (sha256 || '').trim().toLowerCase().replace(/^sha256:/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new UploadSessionError('INVALID_CHECKSUM', 'sha256 must be a valid 64-character hex digest.');
  }
  return clean;
}

export function sanitizeUploadFileName(fileName: string): string {
  if (typeof fileName !== 'string' || fileName.trim().length === 0) {
    throw new UploadSessionError('INVALID_FILE_NAME', 'fileName is required.');
  }
  const base = fileName.trim().split(/[/\\]/).pop() ?? '';
  const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new UploadSessionError('INVALID_FILE_NAME', 'fileName contains no valid filename characters.');
  }
  return sanitized;
}

export function buildServerStoragePath(params: {
  organizationId: string | null;
  userId: string;
  recordingId: string;
  fileName: string;
}): string {
  const safeName = sanitizeUploadFileName(params.fileName);
  if (params.organizationId) {
    return `orgs/${params.organizationId}/recordings/${params.recordingId}/${safeName}`;
  }
  return `recordings/${params.userId}/${params.recordingId}/${safeName}`;
}

export function buildDedupScopeKey(params: {
  organizationId: string | null;
  userId: string;
  sha256: string;
}): { scopeKey: string; scopeType: 'organization' | 'personal' } {
  const cleanSha = normalizeSha256Hex(params.sha256);
  if (params.organizationId) {
    return {
      scopeType: 'organization',
      scopeKey: `org:${params.organizationId}:${cleanSha}`,
    };
  }
  return {
    scopeType: 'personal',
    scopeKey: `user:${params.userId}:${cleanSha}`,
  };
}

function defaultUuid(): string {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  throw new Error('Cryptographic randomUUID is unavailable.');
}

function resolveNowIso(now?: Date | string | number): { nowMs: number; nowIso: string } {
  const ms =
    now === undefined
      ? Date.now()
      : now instanceof Date
        ? now.getTime()
        : typeof now === 'number'
          ? now
          : Date.parse(now);
  if (!Number.isFinite(ms)) {
    throw new Error('Invalid timestamp.');
  }
  return { nowMs: ms, nowIso: new Date(ms).toISOString() };
}

function assertNoTamperedAuthoritativeFields(input: Record<string, unknown>): void {
  const forbiddenKeys = [
    'storagePath',
    'organizationId',
    'userId',
    'ownerId',
    'verifiedGeneration',
    'verifiedSha256',
    'verifiedFileSize',
    'verifiedMimeType',
    'generation',
    'sha256Verified',
    'completed',
  ];
  for (const key of forbiddenKeys) {
    if (input[key] !== undefined) {
      throw new UploadSessionError(
        'TAMPERED_CLIENT_METADATA',
        `Client-supplied authoritative field "${key}" is forbidden.`
      );
    }
  }
}

const VALID_ACTIVE_WRITER_TRANSITIONS: Record<
  DurableActiveWriterState,
  ReadonlySet<DurableActiveWriterState>
> = {
  creating_session: new Set(['session_active', 'abandoned_unissued', 'aborted_confirmed']),
  session_active: new Set(['writing_in_flight', 'completed', 'completed_unlinked', 'aborted_confirmed', 'revoked']),
  writing_in_flight: new Set(['completed', 'completed_unlinked', 'aborted_confirmed']),
  completed_unlinked: new Set(['completed', 'revoked']),
  completed: new Set(),
  aborted_confirmed: new Set(),
  abandoned_unissued: new Set(),
  revoked: new Set(),
};

export function transitionActiveWriterState(
  current: DurableActiveWriterRecord,
  nextState: DurableActiveWriterState,
  nowIso: string,
  patch?: Partial<DurableActiveWriterRecord>
): DurableActiveWriterRecord {
  const allowed = VALID_ACTIVE_WRITER_TRANSITIONS[current.state];
  if (!allowed || !allowed.has(nextState)) {
    throw new UploadSessionError(
      'ACTIVE_WRITER_INVALID_STATE',
      `Invalid active-writer transition from "${current.state}" to "${nextState}".`
    );
  }
  return {
    ...current,
    ...patch,
    state: nextState,
    updatedAt: nowIso,
  };
}

function assertAuthenticatedActor(actor?: RetentionActorContext | null): {
  uid: string;
  organizationId: string | null;
} {
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new UploadSessionError('UNAUTHENTICATED', 'Authenticated user is required.');
  }
  return {
    uid: actor.uid.trim(),
    organizationId: resolveActorOrgId(actor),
  };
}

export function transitionUploadSessionState(
  session: UploadSessionRecord,
  nextState: UploadSessionState,
  nowIso: string,
  extra?: Partial<UploadSessionRecord>
): UploadSessionRecord {
  const allowed = VALID_STATE_TRANSITIONS[session.state] ?? [];
  if (session.state !== nextState && !allowed.includes(nextState)) {
    throw new UploadSessionError(
      'INVALID_STATE_TRANSITION',
      `Cannot transition upload session from "${session.state}" to "${nextState}".`
    );
  }
  return {
    ...session,
    ...extra,
    state: nextState,
    updatedAt: nowIso,
  };
}

export function isValidUploadIdempotencyIndexState(
  record: unknown
): record is UploadIdempotencyIndexRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const r = record as Record<string, unknown>;
  if (typeof r.actorScopeKey !== 'string' || r.actorScopeKey.trim().length === 0) {
    return false;
  }
  if (typeof r.idempotencyKey !== 'string' || r.idempotencyKey.trim().length === 0) {
    return false;
  }

  if (r.tombstoneState === 'purged_recording') {
    if (r.sessionId !== null && r.sessionId !== undefined) return false;
    if (typeof r.purgedRecordingId !== 'string' || r.purgedRecordingId.trim().length === 0) {
      return false;
    }
    try {
      assertValidLifecycleId(r.purgedLifecycleId, 'uploadIdempotencyIndex.purgedLifecycleId');
    } catch {
      return false;
    }
    const purgedId = r.purgedRecordingId.trim();
    if (
      r.recordingId !== undefined &&
      r.recordingId !== null &&
      (typeof r.recordingId !== 'string' || r.recordingId.trim() !== purgedId)
    ) {
      return false;
    }
    if (
      r.linkedCanonicalRecordingId !== undefined &&
      r.linkedCanonicalRecordingId !== null &&
      (typeof r.linkedCanonicalRecordingId !== 'string' ||
        r.linkedCanonicalRecordingId.trim() !== purgedId)
    ) {
      return false;
    }
    return true;
  }

  if (r.tombstoneState !== undefined && r.tombstoneState !== null) {
    return false;
  }
  if (typeof r.sessionId !== 'string' || r.sessionId.trim().length === 0) {
    return false;
  }
  if (r.purgedRecordingId !== undefined && r.purgedRecordingId !== null && r.purgedRecordingId !== '') {
    return false;
  }
  if (r.purgedLifecycleId !== undefined && r.purgedLifecycleId !== null && r.purgedLifecycleId !== '') {
    return false;
  }
  if (
    r.recordingId !== undefined &&
    r.recordingId !== null &&
    (typeof r.recordingId !== 'string' || r.recordingId.trim().length === 0)
  ) {
    return false;
  }
  if (
    r.linkedCanonicalRecordingId !== undefined &&
    r.linkedCanonicalRecordingId !== null &&
    (typeof r.linkedCanonicalRecordingId !== 'string' ||
      r.linkedCanonicalRecordingId.trim().length === 0)
  ) {
    return false;
  }
  return true;
}

export async function initiateResumableUpload(params: {
  actor: RetentionActorContext | null | undefined;
  input: InitiateUploadInput;
  authAdapter: UploadAuthorizationAdapter;
  storageAdapter: ResumableStorageAdapter;
  persistence: UploadPersistenceAdapter;
  options?: InitiateUploadOptions;
}): Promise<InitiateUploadResult> {
  const { actor, input, authAdapter, storageAdapter, persistence, options } = params;
  const { uid, organizationId } = assertAuthenticatedActor(actor);

  assertNoTamperedAuthoritativeFields(input as unknown as Record<string, unknown>);

  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new UploadSessionError('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey is required.');
  }

  const safeFileName = sanitizeUploadFileName(input.fileName);
  const normalizedMime = normalizeAudioMimeType(input.mimeType);
  const allowedMimes = options?.allowedMimeTypes ?? DEFAULT_ALLOWED_AUDIO_MIME_TYPES;
  if (!allowedMimes.has(normalizedMime)) {
    throw new UploadSessionError(
      'INVALID_MIME_TYPE',
      `MIME type "${input.mimeType}" is not supported for audio upload.`
    );
  }

  const maxUploadBytes = options?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (
    typeof input.fileSize !== 'number' ||
    !Number.isFinite(input.fileSize) ||
    !Number.isInteger(input.fileSize) ||
    input.fileSize <= 0
  ) {
    throw new UploadSessionError('INVALID_FILE_SIZE', 'fileSize must be a positive integer.');
  }
  if (input.fileSize > maxUploadBytes) {
    throw new UploadSessionError(
      'FILE_TOO_LARGE',
      `fileSize (${input.fileSize} bytes) exceeds maximum allowed upload size (${maxUploadBytes} bytes).`
    );
  }

  const expectedSha256 = normalizeSha256Hex(input.sha256);
  const projectId =
    typeof input.projectId === 'string' && input.projectId.trim().length > 0
      ? input.projectId.trim()
      : null;

  if (projectId) {
    const canProject = await authAdapter.canAccessProject(actor!, projectId, organizationId);
    if (!canProject) {
      throw new UploadSessionError(
        'PROJECT_FORBIDDEN',
        `User "${uid}" is not authorized to upload into project "${projectId}".`
      );
    }
  }

  const { nowMs, nowIso } = resolveNowIso(options?.now);
  const ttlMs = options?.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const idGen = options?.idGenerator ?? defaultUuid;
  const actorScopeKey = organizationId ? `org:${organizationId}:${uid}` : `user:${uid}`;

  const { session, isReplay, existingWriterUri } = await persistence.runTransaction(async (tx) => {
    const idempotencyIdx =
      typeof tx.getIdempotencyIndex === 'function'
        ? await tx.getIdempotencyIndex(actorScopeKey, idempotencyKey)
        : null;

    if (idempotencyIdx) {
      if (!isValidUploadIdempotencyIndexState(idempotencyIdx)) {
        throw new UploadSessionError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency index for key "${idempotencyKey}" is malformed or contradictory.`
        );
      }
      if (idempotencyIdx.tombstoneState === 'purged_recording') {
        throw new RecordingLifecycleError(
          'RECORDING_FROZEN',
          `Cannot initiate upload session: idempotency key "${idempotencyKey}" belongs to purged recording "${idempotencyIdx.purgedRecordingId}".`
        );
      }
    }

    const existing = await tx.getSessionByIdempotencyKey(actorScopeKey, idempotencyKey);

    if (idempotencyIdx && idempotencyIdx.sessionId && !existing) {
      if (idempotencyIdx.recordingId && typeof tx.getPurgeGuard === 'function') {
        const idxGuard = await tx.getPurgeGuard(idempotencyIdx.recordingId);
        const idxRec = await tx.getRecording(idempotencyIdx.recordingId);
        if (idxGuard || (idxRec && isRecordingPurgeFrozenState(idxRec.purgeState))) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Cannot initiate upload session: idempotency key "${idempotencyKey}" references frozen/purged recording "${idempotencyIdx.recordingId}".`
          );
        }
      }
      throw new UploadSessionError(
        'IDEMPOTENCY_CONFLICT',
        `Idempotency index for key "${idempotencyKey}" points to missing upload session "${idempotencyIdx.sessionId}".`
      );
    }

    if (
      existing &&
      (existing.state === 'expired' || existing.state === 'aborted' || existing.state === 'failed')
    ) {
      if (typeof tx.getPurgeGuard === 'function') {
        const [oldRec, oldGuard] = await Promise.all([
          tx.getRecording(existing.recordingId),
          tx.getPurgeGuard(existing.recordingId),
        ]);
        if (oldGuard || (oldRec && isRecordingPurgeFrozenState(oldRec.purgeState))) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Cannot reuse idempotency key "${idempotencyKey}": prior recording "${existing.recordingId}" is frozen or purged.`
          );
        }
      }
    }

    if (
      existing &&
      existing.state !== 'expired' &&
      existing.state !== 'aborted' &&
      existing.state !== 'failed'
    ) {
      if (
        existing.expectedSha256 !== expectedSha256 ||
        existing.expectedFileSize !== input.fileSize ||
        existing.expectedMimeType !== normalizedMime
      ) {
        throw new UploadSessionError(
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used with different upload parameters.'
        );
      }
      let pendingSessionUpdate = false;
      if (existing.fencingGeneration !== undefined && existing.fencingGeneration !== null) {
        if (input.fencingGeneration === undefined || input.fencingGeneration === null) {
          throw new UploadSessionError(
            'IDEMPOTENCY_CONFLICT',
            'Upload session is fenced; missing fencing generation in replay request.'
          );
        }
        const existingGen = existing.fencingGeneration;
        if (input.fencingGeneration < existingGen) {
          throw new UploadSessionError(
            'IDEMPOTENCY_CONFLICT',
            `Upload session fencing conflict: incoming generation ${input.fencingGeneration} is lower than session generation ${existingGen}.`
          );
        }
        if (input.fencingGeneration > existingGen) {
          const incomingToken = typeof input.fencingToken === 'string' ? input.fencingToken.trim() : '';
          if (!incomingToken) {
            throw new UploadSessionError(
              'IDEMPOTENCY_CONFLICT',
              'Upload session fencing conflict: higher generation takeover requires non-empty fencingToken.'
            );
          }
          existing.fencingGeneration = input.fencingGeneration;
          existing.fencingToken = incomingToken;
          existing.updatedAt = nowIso;
          pendingSessionUpdate = true;
        } else {
          // input.fencingGeneration === existingGen
          const incomingToken = typeof input.fencingToken === 'string' ? input.fencingToken.trim() : '';
          const existingToken = typeof existing.fencingToken === 'string' ? existing.fencingToken.trim() : '';
          if (!incomingToken || !existingToken || incomingToken !== existingToken) {
            throw new UploadSessionError(
              'IDEMPOTENCY_CONFLICT',
              `Upload session fencing conflict: invalid or mismatched fencing tokens on generation ${existingGen}.`
            );
          }
        }
      } else if (input.fencingGeneration !== undefined && input.fencingGeneration !== null) {
        const incomingToken = typeof input.fencingToken === 'string' ? input.fencingToken.trim() : '';
        if (!incomingToken) {
          throw new UploadSessionError(
            'IDEMPOTENCY_CONFLICT',
            'Upload session fencing conflict: fencing takeover requires non-empty fencingToken.'
          );
        }
        existing.fencingGeneration = input.fencingGeneration;
        existing.fencingToken = incomingToken;
        existing.updatedAt = nowIso;
        pendingSessionUpdate = true;
      }
      if (typeof tx.getActiveWriter !== 'function' || typeof tx.saveActiveWriter !== 'function') {
        throw new UploadSessionError(
          'ACTIVE_WRITER_UNRESOLVED',
          'Persistence adapter lacks mandatory getActiveWriter/saveActiveWriter methods.'
        );
      }
      if (typeof tx.getPurgeGuard !== 'function') {
        throw new RecordingLifecycleError(
          'MISSING_TRANSACTION_READ',
          `Cannot replay upload session for "${existing.recordingId}": persistence adapter lacks mandatory getPurgeGuard() read.`
        );
      }
      const [existingWriter, existingRec, targetGuard] = await Promise.all([
        tx.getActiveWriter(existing.recordingId, existing.sessionId),
        tx.getRecording(existing.recordingId),
        tx.getPurgeGuard(existing.recordingId),
      ]);
      const sessionLifecycleId = assertValidLifecycleId(
        existing.recordingLifecycleId,
        `upload session "${existing.sessionId}"`
      );
      if (existingRec) {
        const recordingLifecycleId = assertValidLifecycleId(
          existingRec.lifecycleId,
          `recording "${existing.recordingId}"`
        );
        if (recordingLifecycleId !== sessionLifecycleId) {
          throw new RecordingLifecycleError(
            'LIFECYCLE_MISMATCH',
            `Idempotent replay rejected: recording "${existing.recordingId}" lifecycle "${recordingLifecycleId}" does not match session lifecycle "${sessionLifecycleId}".`
          );
        }
        if (isRecordingPurgeFrozenState(existingRec.purgeState)) {
          throw new RecordingLifecycleError(
            'RECORDING_FROZEN',
            `Cannot replay upload session for frozen recording "${existing.recordingId}".`
          );
        }
      }
      assertPurgeGuardAllowsWrite(targetGuard, existing.recordingId, sessionLifecycleId);
      if (!existingWriter) {
        throw new UploadSessionError(
          'ACTIVE_WRITER_NOT_FOUND',
          `Idempotent replay rejected: active writer for session "${existing.sessionId}" is missing.`
        );
      }
      if (
        !isValidActiveWriterRecord(existingWriter, existing.recordingId) ||
        existingWriter.uploadSessionId !== existing.sessionId ||
        existingWriter.userId !== existing.userId ||
        (existingWriter.organizationId ?? null) !== existing.organizationId ||
        existingWriter.storagePath !== existing.storagePath ||
        existingWriter.lifecycleId !== sessionLifecycleId
      ) {
        throw new UploadSessionError(
          'ACTIVE_WRITER_INVALID_STATE',
          `Idempotent replay rejected: writer record for session "${existing.sessionId}" does not match authoritative session bindings.`
        );
      }
      if (existingWriter.state !== 'session_active' || !existingWriter.resumableSessionUri?.trim()) {
        throw new UploadSessionError(
          'ACTIVE_WRITER_UNRESOLVED',
          `Idempotent replay rejected: writer for session "${existing.sessionId}" is in state "${existingWriter.state}".`
        );
      }
      if (pendingSessionUpdate) {
        await tx.saveSession(existing);
      }
      return {
        session: existing,
        isReplay: true,
        existingWriterUri: existingWriter.resumableSessionUri,
      };
    }

    if (typeof tx.getActiveWriter !== 'function' || typeof tx.saveActiveWriter !== 'function') {
      throw new UploadSessionError(
        'ACTIVE_WRITER_UNRESOLVED',
        'Persistence adapter lacks mandatory getActiveWriter/saveActiveWriter methods.'
      );
    }

    const sessionId = `upl_${idGen()}`;
    const recordingId = `rec_${idGen()}`;
    if (typeof tx.getPurgeGuard !== 'function') {
      throw new RecordingLifecycleError(
        'MISSING_TRANSACTION_READ',
        `Cannot initiate upload session for "${recordingId}": persistence adapter lacks mandatory getPurgeGuard() read.`
      );
    }
    const [existingRec, targetGuard] = await Promise.all([
      tx.getRecording(recordingId),
      tx.getPurgeGuard(recordingId),
    ]);
    assertPurgeGuardAllowsWrite(targetGuard, recordingId, existingRec?.lifecycleId);
    if (existingRec && isRecordingPurgeFrozenState(existingRec.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot initiate upload session for frozen recording "${recordingId}".`
      );
    }
    const lifecycleId = existingRec?.lifecycleId
      ? assertValidLifecycleId(existingRec.lifecycleId, `recording "${recordingId}"`)
      : generateLifecycleId();
    const storagePath = buildServerStoragePath({
      organizationId,
      userId: uid,
      recordingId,
      fileName: safeFileName,
    });

    const created: UploadSessionRecord = {
      sessionId,
      userId: uid,
      organizationId,
      projectId,
      recordingId,
      recordingLifecycleId: lifecycleId,
      expectedFileName: safeFileName,
      expectedMimeType: normalizedMime,
      expectedFileSize: input.fileSize,
      expectedSha256,
      storagePath,
      idempotencyKey,
      ...(input.skipIngestionJob === true ? { skipIngestionJob: true } : {}),
      state: 'initiated',
      expiresAt,
      createdAt: nowIso,
      updatedAt: nowIso,
      fencingGeneration: input.fencingGeneration ?? null,
      fencingToken:
        typeof input.fencingToken === 'string' && input.fencingToken.trim()
          ? input.fencingToken.trim()
          : null,
    };

    const initialWriter: DurableActiveWriterRecord = {
      writerId: sessionId,
      recordingId,
      lifecycleId,
      uploadSessionId: sessionId,
      userId: uid,
      organizationId,
      storagePath,
      state: 'creating_session',
      resumableSessionUri: null,
      leaseExpiresAt: expiresAt,
      fencingGeneration: input.fencingGeneration ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Persist writer registration + session BEFORE issuing signed upload URL capability
    await tx.saveActiveWriter(initialWriter);
    await tx.saveSession(created);
    return { session: created, isReplay: false, existingWriterUri: null as string | null };
  });

  if (isReplay) {
    if (!existingWriterUri) {
      throw new UploadSessionError(
        'ACTIVE_WRITER_UNRESOLVED',
        `Idempotent replay rejected: persisted resumable URI missing for session "${session.sessionId}".`
      );
    }
    return { session, uploadUrl: existingWriterUri, idempotentReplay: true };
  }

  let uploadUrl: string;
  try {
    const createdUriRes = await storageAdapter.createResumableUploadUrl({
      storagePath: session.storagePath,
      expectedMimeType: session.expectedMimeType,
      expectedFileSize: session.expectedFileSize,
      expiresAt: session.expiresAt,
      ...(options?.origin ? { origin: options.origin } : {}),
    });
    uploadUrl = createdUriRes.uploadUrl;
  } catch (gcsErr: any) {
    if (gcsErr?.confirmedUnissued === true) {
      await persistence
        .runTransaction(async (tx) => {
          if (!tx.getActiveWriter || !tx.saveActiveWriter) return;
          const w = await tx.getActiveWriter(session.recordingId, session.sessionId);
          if (w && w.state === 'creating_session') {
            await tx.saveActiveWriter(
              transitionActiveWriterState(w, 'abandoned_unissued', nowIso, {
                unissuedEvidence: {
                  reason: gcsErr?.message || 'Confirmed unissued before GCS request.',
                  confirmedAt: nowIso,
                },
              })
            );
          }
        })
        .catch(() => {});
    }
    throw gcsErr;
  }

  const uploadingSession = await persistence.runTransaction(async (tx) => {
    if (typeof tx.getActiveWriter !== 'function' || typeof tx.saveActiveWriter !== 'function') {
      throw new UploadSessionError(
        'ACTIVE_WRITER_UNRESOLVED',
        'Persistence adapter lacks mandatory getActiveWriter/saveActiveWriter methods.'
      );
    }
    const [latestSession, latestWriter, latestGuard] = await Promise.all([
      tx.getSession(session.sessionId),
      tx.getActiveWriter(session.recordingId, session.sessionId),
      tx.getPurgeGuard(session.recordingId),
    ]);

    if (!latestWriter) {
      throw new UploadSessionError(
        'ACTIVE_WRITER_NOT_FOUND',
        `Active writer "${session.sessionId}" missing during URI persistence.`
      );
    }
    if (latestWriter.state !== 'creating_session') {
      throw new UploadSessionError(
        'ACTIVE_WRITER_INVALID_STATE',
        `Active writer "${session.sessionId}" expected creating_session during URI persistence, got "${latestWriter.state}".`
      );
    }
    await tx.saveActiveWriter(
      transitionActiveWriterState(latestWriter, 'session_active', nowIso, {
        resumableSessionUri: uploadUrl,
      })
    );

    if (latestGuard) {
      assertPurgeGuardAllowsWrite(latestGuard, session.recordingId, session.recordingLifecycleId);
    }

    const base = latestSession ?? session;
    if (base.state === 'initiated') {
      const next = transitionUploadSessionState(base, 'uploading', nowIso);
      await tx.saveSession(next);
      return next;
    }
    return base;
  });

  return { session: uploadingSession, uploadUrl, idempotentReplay: false };
}

export interface FinalizeUploadResult {
  session: UploadSessionRecord;
  recording: AudioToTextRecord;
  deduplicated: boolean;
  idempotentReplay: boolean;
}

export async function finalizeResumableUpload(params: {
  actor: RetentionActorContext | null | undefined;
  sessionId: string;
  authAdapter: UploadAuthorizationAdapter;
  storageAdapter: ResumableStorageAdapter;
  persistence: UploadPersistenceAdapter;
  expectedGeneration?: string | number;
  clientPayload?: Record<string, unknown>;
  allowedMimeTypes?: Set<string>;
  skipIngestionJob?: boolean;
  now?: Date | string | number;
}): Promise<FinalizeUploadResult> {
  const {
    actor,
    sessionId,
    authAdapter,
    storageAdapter,
    persistence,
    expectedGeneration,
    clientPayload,
    allowedMimeTypes,
  } = params;

  const { uid, organizationId } = assertAuthenticatedActor(actor);
  if (clientPayload) {
    assertNoTamperedAuthoritativeFields(clientPayload);
  }

  const { nowMs, nowIso } = resolveNowIso(params.now);

  const initialSession = await persistence.runTransaction((tx) => tx.getSession(sessionId));
  if (!initialSession) {
    throw new UploadSessionError('SESSION_NOT_FOUND', `Upload session "${sessionId}" not found.`);
  }

  if (initialSession.organizationId !== organizationId) {
    throw new UploadSessionError(
      'TENANT_MISMATCH',
      'Cross-tenant access to upload session is forbidden.'
    );
  }
  if (initialSession.userId !== uid) {
    throw new UploadSessionError(
      'UNAUTHENTICATED',
      'Only the initiating user may finalize this upload session.'
    );
  }

  const requestedSkipIngestionJob = params.skipIngestionJob === true;
  const persistedSkipIngestionJob = initialSession.skipIngestionJob === true;
  if (requestedSkipIngestionJob !== persistedSkipIngestionJob) {
    throw new UploadSessionError(
      'UPLOAD_PURPOSE_MISMATCH',
      persistedSkipIngestionJob
        ? 'Upload session was initiated as storage-only and cannot be finalized for ingestion.'
        : 'Upload session was initiated for ingestion and cannot be finalized as storage-only.'
    );
  }

  const verifyReplayRecordingIntegrity = async (
    replaySession: UploadSessionRecord
  ): Promise<FinalizeUploadResult> => {
    const targetRecId =
      replaySession.linkedCanonicalRecordingId ?? replaySession.recordingId;
    const existingRec = await persistence.runTransaction(async (tx) => {
      if (typeof tx.getPurgeGuard !== 'function') {
        throw new RecordingLifecycleError(
          'MISSING_TRANSACTION_READ',
          `Cannot replay finalization for "${targetRecId}": persistence adapter lacks mandatory getPurgeGuard() read.`
        );
      }
      const [rec, guard] = await Promise.all([
        tx.getRecording(targetRecId),
        tx.getPurgeGuard(targetRecId),
      ]);
      if (!rec) {
        if (guard) {
          assertPurgeGuardAllowsWrite(guard, targetRecId);
        }
        throw new UploadSessionError(
          'CANONICAL_RECORDING_MISSING',
          `Finalized recording "${targetRecId}" could not be found.`
        );
      }
      assertPurgeGuardAllowsWrite(guard, targetRecId, rec.lifecycleId);
      if (isRecordingPurgeFrozenState(rec.purgeState)) {
        throw new RecordingLifecycleError(
          'RECORDING_FROZEN',
          `Finalized recording "${targetRecId}" is frozen for deletion (purgeState="${rec.purgeState}").`
        );
      }
      if ((rec.organizationId ?? null) !== replaySession.organizationId) {
        throw new UploadSessionError(
          'TENANT_MISMATCH',
          'Finalized recording organization does not match upload session.'
        );
      }
      if (!replaySession.organizationId && rec.userId !== replaySession.userId) {
        throw new UploadSessionError(
          'TENANT_MISMATCH',
          'Finalized recording owner does not match upload session.'
        );
      }
      if (replaySession.state === 'duplicate_linked') {
        if (replaySession.linkedCanonicalRecordingId !== rec.id) {
          throw new UploadSessionError(
            'CANONICAL_RECORDING_MISSING',
            `Duplicate-linked session canonical recording "${replaySession.linkedCanonicalRecordingId}" does not match "${rec.id}".`
          );
        }
      } else {
        if (replaySession.recordingId !== rec.id) {
          throw new UploadSessionError(
            'TENANT_MISMATCH',
            `Session recordingId "${replaySession.recordingId}" does not match "${rec.id}".`
          );
        }
        if (
          replaySession.recordingLifecycleId &&
          rec.lifecycleId &&
          replaySession.recordingLifecycleId !== rec.lifecycleId
        ) {
          throw new RecordingLifecycleError(
            'LIFECYCLE_MISMATCH',
            `Session lifecycle "${replaySession.recordingLifecycleId}" does not match recording lifecycle "${rec.lifecycleId}".`
          );
        }
      }
      return rec;
    });
    return {
      session: replaySession,
      recording: existingRec,
      deduplicated: replaySession.state === 'duplicate_linked',
      idempotentReplay: true,
    };
  };

  // Idempotent replay for already-finalized sessions
  if (
    initialSession.state === 'verified' ||
    initialSession.state === 'queued' ||
    initialSession.state === 'completed' ||
    initialSession.state === 'duplicate_linked'
  ) {
    return verifyReplayRecordingIntegrity(initialSession);
  }

  if (initialSession.state === 'aborted') {
    throw new UploadSessionError('SESSION_ABORTED', 'Aborted upload session cannot be finalized.');
  }

  const expiresAtMs = Date.parse(initialSession.expiresAt);
  if (initialSession.state === 'expired' || (Number.isFinite(expiresAtMs) && nowMs > expiresAtMs)) {
    const expiredSession = await persistence.runTransaction(async (tx) => {
      const current = (await tx.getSession(sessionId)) ?? initialSession;
      if (current.state === 'expired') return current;
      const updated = transitionUploadSessionState(current, 'expired', nowIso, {
        failureCode: 'SESSION_EXPIRED',
        failureReason: 'Upload session expired before finalization.',
      });
      await tx.saveSession(updated);
      return updated;
    });
    throw new UploadSessionError(
      'SESSION_EXPIRED',
      `Upload session "${expiredSession.sessionId}" has expired.`
    );
  }

  // Move to finalizing
  const finalizingSession = await persistence.runTransaction(async (tx) => {
    const current = (await tx.getSession(sessionId)) ?? initialSession;
    if ((current.skipIngestionJob === true) !== requestedSkipIngestionJob) {
      throw new UploadSessionError(
        'UPLOAD_PURPOSE_MISMATCH',
        'Upload session purpose does not match finalization request.'
      );
    }
    if (
      current.state === 'verified' ||
      current.state === 'queued' ||
      current.state === 'completed' ||
      current.state === 'duplicate_linked'
    ) {
      return current;
    }
    const next = transitionUploadSessionState(current, 'finalizing', nowIso);
    await tx.saveSession(next);
    return next;
  });

  if (
    finalizingSession.state === 'verified' ||
    finalizingSession.state === 'queued' ||
    finalizingSession.state === 'completed' ||
    finalizingSession.state === 'duplicate_linked'
  ) {
    return verifyReplayRecordingIntegrity(finalizingSession);
  }

  const failSession = async (code: UploadSessionErrorCode, reason: string): Promise<never> => {
    await persistence.runTransaction(async (tx) => {
      const current = (await tx.getSession(sessionId)) ?? finalizingSession;
      const failed = transitionUploadSessionState(current, 'failed', nowIso, {
        failureCode: code,
        failureReason: reason,
      });
      await tx.saveSession(failed);
    });
    throw new UploadSessionError(code, reason);
  };

  // Server-authoritative GCS object verification
  const trusted = await storageAdapter.getTrustedObjectMetadata(finalizingSession.storagePath);
  if (!trusted || !trusted.exists) {
    return failSession(
      'OBJECT_NOT_FOUND',
      `Uploaded object not found at "${finalizingSession.storagePath}".`
    );
  }
  if (trusted.storagePath !== finalizingSession.storagePath) {
    return failSession(
      'TENANT_MISMATCH',
      'Trusted object storagePath does not match server-bound session destination.'
    );
  }
  if (trusted.size !== finalizingSession.expectedFileSize) {
    return failSession(
      'SIZE_MISMATCH',
      `Uploaded size ${trusted.size} does not match expected ${finalizingSession.expectedFileSize}.`
    );
  }

  const normalizedTrustedMime = normalizeAudioMimeType(trusted.contentType);
  const allowedMimes = allowedMimeTypes ?? DEFAULT_ALLOWED_AUDIO_MIME_TYPES;
  if (!allowedMimes.has(normalizedTrustedMime)) {
    return failSession(
      'INVALID_MIME_TYPE',
      `Uploaded object MIME type "${trusted.contentType}" is not allowed.`
    );
  }

  if (
    trusted.generation === undefined ||
    trusted.generation === null ||
    String(trusted.generation).trim().length === 0
  ) {
    return failSession('GENERATION_MISMATCH', 'Trusted object generation is missing.');
  }
  if (
    expectedGeneration !== undefined &&
    String(trusted.generation) !== String(expectedGeneration)
  ) {
    return failSession(
      'GENERATION_MISMATCH',
      `Object generation "${trusted.generation}" does not match expected "${expectedGeneration}".`
    );
  }

  const trustedShaRaw =
    trusted.sha256 ??
    (storageAdapter.computeObjectSha256
      ? await storageAdapter.computeObjectSha256(finalizingSession.storagePath)
      : null);
  if (!trustedShaRaw) {
    return failSession(
      'CHECKSUM_MISMATCH',
      'Server-side SHA-256 verification data is unavailable for uploaded object.'
    );
  }
  let normalizedTrustedSha: string;
  try {
    normalizedTrustedSha = normalizeSha256Hex(trustedShaRaw);
  } catch {
    return failSession('CHECKSUM_MISMATCH', 'Trusted object SHA-256 format is invalid.');
  }
  if (normalizedTrustedSha !== finalizingSession.expectedSha256) {
    return failSession(
      'CHECKSUM_MISMATCH',
      `Uploaded SHA-256 "${normalizedTrustedSha}" does not match expected "${finalizingSession.expectedSha256}".`
    );
  }

  // Tenant-scoped atomic deduplication + recording creation/linking
  const { scopeKey, scopeType } = buildDedupScopeKey({
    organizationId: finalizingSession.organizationId,
    userId: finalizingSession.userId,
    sha256: normalizedTrustedSha,
  });

  const linkToExistingDedup = async (
    tx: UploadTransactionContext,
    currentSession: UploadSessionRecord,
    existingDedup: ContentDedupIndexRecord
  ): Promise<{
    session: UploadSessionRecord;
    recording: AudioToTextRecord;
    deduplicated: boolean;
  }> => {
    if (existingDedup.scopeKey !== scopeKey) {
      throw new UploadSessionError(
        'TENANT_MISMATCH',
        'Deduplication record scopeKey mismatch.'
      );
    }
    if (typeof tx.getPurgeGuard !== 'function') {
      throw new RecordingLifecycleError(
        'MISSING_TRANSACTION_READ',
        `Cannot link upload session to canonical recording "${existingDedup.canonicalRecordingId}": persistence adapter lacks mandatory getPurgeGuard() read.`
      );
    }
    const [canonical, canonicalGuard] = await Promise.all([
      tx.getRecording(existingDedup.canonicalRecordingId),
      tx.getPurgeGuard(existingDedup.canonicalRecordingId),
    ]);
    assertPurgeGuardAllowsWrite(
      canonicalGuard,
      existingDedup.canonicalRecordingId,
      existingDedup.recordingLifecycleId ?? canonical?.lifecycleId
    );
    if (!canonical) {
      throw new UploadSessionError(
        'CANONICAL_RECORDING_MISSING',
        'Canonical recording referenced by deduplication index is missing.'
      );
    }
    if (isRecordingPurgeFrozenState(canonical.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Canonical recording "${canonical.id}" is frozen for deletion (purgeState="${canonical.purgeState}").`
      );
    }
    if (
      existingDedup.recordingLifecycleId &&
      canonical.lifecycleId &&
      existingDedup.recordingLifecycleId !== canonical.lifecycleId
    ) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Deduplication index lifecycle "${existingDedup.recordingLifecycleId}" does not match canonical recording lifecycle "${canonical.lifecycleId}".`
      );
    }
    if ((canonical.organizationId ?? null) !== currentSession.organizationId) {
      throw new UploadSessionError(
        'TENANT_MISMATCH',
        'Deduplication index crossed tenant boundary.'
      );
    }
    if (!currentSession.organizationId && canonical.userId !== currentSession.userId) {
      throw new UploadSessionError(
        'TENANT_MISMATCH',
        'Personal deduplication index crossed user boundary.'
      );
    }

    const canAccess = await authAdapter.canAccessRecording(actor!, canonical.id);
    if (!canAccess) {
      throw new UploadSessionError(
        'CANONICAL_ACCESS_DENIED',
        'Access to the existing canonical recording is denied.'
      );
    }

    const linkedSession = transitionUploadSessionState(
      currentSession,
      'duplicate_linked',
      nowIso,
      {
        verifiedGeneration: trusted.generation,
        verifiedSha256: normalizedTrustedSha,
        verifiedFileSize: trusted.size,
        verifiedMimeType: normalizedTrustedMime,
        dedupScopeKey: scopeKey,
        linkedCanonicalRecordingId: canonical.id,
        ...(canonical.lifecycleId ? { recordingLifecycleId: canonical.lifecycleId } : {}),
        finalizedAt: nowIso,
        completedAt: nowIso,
      }
    );
    await tx.saveSession(linkedSession);
    return {
      session: linkedSession,
      recording: canonical,
      deduplicated: true,
    };
  };

  let txResult: {
    session: UploadSessionRecord;
    recording: AudioToTextRecord;
    deduplicated: boolean;
  };

  try {
    const firstAttempt = await persistence.runTransaction(async (tx) => {
      const currentSession = (await tx.getSession(sessionId)) ?? finalizingSession;
      if (typeof tx.getPurgeGuard !== 'function') {
        throw new RecordingLifecycleError(
          'MISSING_TRANSACTION_READ',
          `Cannot finalize upload session for "${currentSession.recordingId}": persistence adapter lacks mandatory getPurgeGuard() read.`
        );
      }
    const [existingDedup, existingTargetRecording, targetGuard, currentWriter] = await Promise.all([
      tx.getDedupRecord(scopeKey),
      tx.getRecording(currentSession.recordingId),
      tx.getPurgeGuard(currentSession.recordingId),
      tx.getActiveWriter
        ? tx.getActiveWriter(currentSession.recordingId, currentSession.sessionId)
        : Promise.resolve(null),
    ]);

    if (targetGuard) {
      if (!existingTargetRecording) {
        try {
          assertPurgeGuardAllowsWrite(targetGuard, currentSession.recordingId);
        } catch (guardErr: any) {
          if (guardErr instanceof RecordingLifecycleError && guardErr.code === 'RECORDING_FROZEN') {
            throw new RecordingLifecycleError(
              'RECORDING_ID_REUSE_BLOCKED',
              `Cannot create or reuse recordingId "${currentSession.recordingId}": permanent deletion guard exists.`
            );
          }
          throw guardErr;
        }
      }
      assertPurgeGuardAllowsWrite(
        targetGuard,
        currentSession.recordingId,
        existingTargetRecording?.lifecycleId
      );
    }

    if (existingTargetRecording && isRecordingPurgeFrozenState(existingTargetRecording.purgeState)) {
      throw new RecordingLifecycleError(
        'RECORDING_FROZEN',
        `Cannot finalize upload for frozen recording "${currentSession.recordingId}" (purgeState="${existingTargetRecording.purgeState}").`
      );
    }

    if (existingDedup) {
      const dedupRes = await linkToExistingDedup(tx, currentSession, existingDedup);
      if (
        currentWriter &&
        tx.saveActiveWriter &&
        (currentWriter.state === 'session_active' ||
          currentWriter.state === 'writing_in_flight' ||
          currentWriter.state === 'completed_unlinked')
      ) {
        await tx.saveActiveWriter(
          transitionActiveWriterState(currentWriter, 'completed', nowIso, {
            verifiedGeneration: trusted.generation,
            completedAt: nowIso,
          })
        );
      }
      return {
        wonRace: true as const,
        result: dedupRes,
      };
    }

    if (existingTargetRecording) {
      throw new RecordingLifecycleError(
        'RECORDING_ALREADY_EXISTS',
        `Cannot create recording "${currentSession.recordingId}": recording lifecycle already exists.`
      );
    }

    const newLifecycleId = currentSession.recordingLifecycleId
      ? assertValidLifecycleId(
          currentSession.recordingLifecycleId,
          `uploadSession "${currentSession.sessionId}"`
        )
      : generateLifecycleId();
    const newDedup: ContentDedupIndexRecord = {
      scopeKey,
      scopeType,
      organizationId: currentSession.organizationId,
      userId: currentSession.userId,
      sha256: normalizedTrustedSha,
      canonicalRecordingId: currentSession.recordingId,
      recordingLifecycleId: newLifecycleId,
      storagePath: currentSession.storagePath,
      storageGeneration: trusted.generation,
      createdAt: nowIso,
      createdBySessionId: currentSession.sessionId,
    };

    const { created } = await tx.createDedupRecordIfAbsent(newDedup);
    if (!created) {
      // Lost uniqueness race; recover in a fresh transaction by linking to the winner
      return { wonRace: false as const };
    }

    const retentionMeta = computeAuthoritativeRetentionMetadata({
      createdAt: nowIso,
      date: nowIso,
      now: nowIso,
    });
    const newRecording: AudioToTextRecord = {
      id: currentSession.recordingId,
      userId: currentSession.userId,
      organizationId: currentSession.organizationId,
      date: nowIso,
      createdAt: nowIso,
      retentionUntil: retentionMeta.retentionUntil,
      legalHold: retentionMeta.legalHold,
      fileName: currentSession.expectedFileName,
      sourceType: 'recorded',
      status: 'pending',
      readStatus: 'not-read',
      bookmarks: [],
      ownerEmail:
        typeof (actor as { email?: string } | null | undefined)?.email === 'string'
          ? ((actor as { email?: string }).email ?? '')
          : '',
      collaborators: [],
      group: 'General',
      transcript: [],
      speakerMap: {},
      ...(typeof currentSession.projectId === 'string' &&
      currentSession.projectId.trim().length > 0
        ? {
            projectId: currentSession.projectId,
            projectIds: [currentSession.projectId],
          }
        : {}),
      storagePath: currentSession.storagePath,
      mimeType: normalizedTrustedMime,
      contentHash: normalizedTrustedSha,
      fileSize: trusted.size,
      schemaVersion: 2,
      transcriptStorageMode: 'inline_v1',
      storageGeneration: trusted.generation,
      lifecycleId: newLifecycleId,
    };

    await tx.saveRecording(newRecording);

    const verifiedSession = transitionUploadSessionState(currentSession, 'verified', nowIso, {
      verifiedGeneration: trusted.generation,
      verifiedSha256: normalizedTrustedSha,
      verifiedFileSize: trusted.size,
      verifiedMimeType: normalizedTrustedMime,
      dedupScopeKey: scopeKey,
      recordingLifecycleId: newLifecycleId,
      finalizedAt: nowIso,
    });
    await tx.saveSession(verifiedSession);

    if (
      currentWriter &&
      tx.saveActiveWriter &&
      (currentWriter.state === 'session_active' ||
        currentWriter.state === 'writing_in_flight' ||
        currentWriter.state === 'completed_unlinked')
    ) {
      await tx.saveActiveWriter(
        transitionActiveWriterState(currentWriter, 'completed', nowIso, {
          verifiedGeneration: trusted.generation,
          completedAt: nowIso,
        })
      );
    }

    return {
      wonRace: true as const,
      result: {
        session: verifiedSession,
        recording: newRecording,
        deduplicated: false,
      },
    };
  });

  if (firstAttempt.wonRace) {
      txResult = firstAttempt.result;
    } else {
      txResult = await persistence.runTransaction(async (tx) => {
        const currentSession = (await tx.getSession(sessionId)) ?? finalizingSession;
        const [winningDedup, currentWriter] = await Promise.all([
          tx.getDedupRecord(scopeKey),
          tx.getActiveWriter
            ? tx.getActiveWriter(currentSession.recordingId, currentSession.sessionId)
            : Promise.resolve(null),
        ]);
        if (!winningDedup) {
          throw new UploadSessionError(
            'DEDUP_CONFLICT',
            'Deduplication uniqueness conflict occurred, but winning dedup record could not be found.'
          );
        }
        const dedupRes = await linkToExistingDedup(tx, currentSession, winningDedup);
        if (
          currentWriter &&
          tx.saveActiveWriter &&
          (currentWriter.state === 'session_active' ||
            currentWriter.state === 'writing_in_flight' ||
            currentWriter.state === 'completed_unlinked')
        ) {
          await tx.saveActiveWriter(
            transitionActiveWriterState(currentWriter, 'completed', nowIso, {
              verifiedGeneration: trusted.generation,
              completedAt: nowIso,
            })
          );
        }
        return dedupRes;
      });
    }
  } catch (pubErr: any) {
    // GCS object was verified (trusted.exists === true), but recording metadata publication failed.
    // Preserve an unresolved `completed_unlinked` writer state for safe recovery/blocking.
    await persistence
      .runTransaction(async (tx) => {
        if (!tx.getActiveWriter || !tx.saveActiveWriter) return;
        const w = await tx.getActiveWriter(initialSession.recordingId, initialSession.sessionId);
        if (w && (w.state === 'session_active' || w.state === 'writing_in_flight')) {
          await tx.saveActiveWriter(
            transitionActiveWriterState(w, 'completed_unlinked', nowIso, {
              verifiedGeneration: trusted.generation,
              unlinkedReason: pubErr?.message ? String(pubErr.message) : 'Metadata publication failed.',
            })
          );
        }
      })
      .catch(() => {});
    throw pubErr;
  }

  return {
    ...txResult,
    idempotentReplay: false,
  };
}

export interface CancelActiveWriterResult {
  cancelled: boolean;
  writer: DurableActiveWriterRecord;
  httpStatus: number;
  postCancelUploadStatus: number | null;
  objectAbsentVerified: boolean;
}

/**
 * Cancels a persisted GCS resumable session bound to an active writer and transitions
 * the writer to `aborted_confirmed` ONLY when the complete evidence contract is met:
 * HTTP 499 on DELETE, 4xx on subsequent probe PUT, and independent object absence.
 */
export async function cancelActiveWriterResumableSession(params: {
  actor: RetentionActorContext | null | undefined;
  recordingId: string;
  expectedLifecycleId: string;
  writerId: string;
  persistence: UploadPersistenceAdapter;
  storageAdapter: ResumableStorageAdapter;
  now?: Date | string | number;
}): Promise<CancelActiveWriterResult> {
  const { actor, recordingId, expectedLifecycleId, writerId, persistence, storageAdapter } = params;
  const { uid, organizationId } = assertAuthenticatedActor(actor);
  const cleanRecId = recordingId.trim();
  const cleanWriterId = writerId.trim();
  const cleanLifecycleId = assertValidLifecycleId(expectedLifecycleId, `cancel writer "${cleanWriterId}"`);
  const { nowIso } = resolveNowIso(params.now);

  if (typeof storageAdapter.cancelResumableUploadUrl !== 'function') {
    throw new UploadSessionError(
      'CANCELLATION_UNSUPPORTED',
      'Storage adapter does not support resumable upload session cancellation.'
    );
  }

  const writer = await persistence.runTransaction(async (tx) => {
    if (!tx.getActiveWriter) {
      throw new UploadSessionError(
        'CANCELLATION_UNSUPPORTED',
        'Persistence adapter does not support active-writer lookup.'
      );
    }
    const w = await tx.getActiveWriter(cleanRecId, cleanWriterId);
    if (!w) {
      throw new UploadSessionError(
        'ACTIVE_WRITER_NOT_FOUND',
        `Active writer "${cleanWriterId}" for recording "${cleanRecId}" not found.`
      );
    }
    if ((w.organizationId ?? null) !== organizationId) {
      throw new UploadSessionError('TENANT_MISMATCH', 'Cross-tenant writer cancellation is forbidden.');
    }
    if (!w.organizationId && w.userId !== uid && actor?.platform_admin !== true) {
      throw new UploadSessionError('UNAUTHENTICATED', 'Not authorized to cancel this writer.');
    }
    if (w.lifecycleId !== cleanLifecycleId) {
      throw new RecordingLifecycleError(
        'LIFECYCLE_MISMATCH',
        `Writer "${cleanWriterId}" lifecycleId "${w.lifecycleId}" does not match "${cleanLifecycleId}".`
      );
    }
    return w;
  });

  if (writer.state !== 'session_active' || !writer.resumableSessionUri) {
    throw new UploadSessionError(
      'ACTIVE_WRITER_INVALID_STATE',
      `Writer "${cleanWriterId}" in state "${writer.state}" cannot be cancelled via resumable URI.`
    );
  }

  let cancelResp: { httpStatus: number; postCancelUploadStatus?: number | null };
  try {
    cancelResp = await storageAdapter.cancelResumableUploadUrl(writer.resumableSessionUri);
  } catch (err: any) {
    throw new UploadSessionError(
      'CANCELLATION_INCONCLUSIVE',
      `Resumable session cancellation failed ambiguously for writer "${cleanWriterId}": ${err?.message || 'network/timeout error'}`
    );
  }

  const postStatus = cancelResp.postCancelUploadStatus ?? null;
  const is499 = cancelResp.httpStatus === 499;
  const is4xxPostProbe = typeof postStatus === 'number' && postStatus >= 400 && postStatus < 500;

  let objectAbsentVerified = false;
  if (is499 && is4xxPostProbe) {
    try {
      const meta = await storageAdapter.getTrustedObjectMetadata(writer.storagePath);
      objectAbsentVerified = !meta || meta.exists === false;
    } catch {
      objectAbsentVerified = false;
    }
  }

  if (!is499 || !is4xxPostProbe || !objectAbsentVerified) {
    return {
      cancelled: false,
      writer,
      httpStatus: cancelResp.httpStatus,
      postCancelUploadStatus: postStatus,
      objectAbsentVerified,
    };
  }

  const updatedWriter = await persistence.runTransaction(async (tx) => {
    if (!tx.getActiveWriter || !tx.saveActiveWriter) {
      throw new UploadSessionError('CANCELLATION_UNSUPPORTED', 'Persistence adapter lacks active-writer write.');
    }
    const latest = await tx.getActiveWriter(cleanRecId, cleanWriterId);
    if (!latest) {
      throw new UploadSessionError('ACTIVE_WRITER_NOT_FOUND', `Active writer "${cleanWriterId}" disappeared.`);
    }
    if (latest.state === 'aborted_confirmed') {
      return latest;
    }
    const next = transitionActiveWriterState(latest, 'aborted_confirmed', nowIso, {
      cancellationEvidence: {
        httpStatus: cancelResp.httpStatus,
        postCancelUploadStatus: postStatus,
        objectAbsentVerified: true,
        cancelledAt: nowIso,
      },
    });
    await tx.saveActiveWriter(next);
    return next;
  });

  return {
    cancelled: true,
    writer: updatedWriter,
    httpStatus: cancelResp.httpStatus,
    postCancelUploadStatus: postStatus,
    objectAbsentVerified: true,
  };
}

/**
 * Transactionally checks the shared purge guard and registers or transitions a
 * `DurableActiveWriterRecord` into `writing_in_flight` before any monitored-source
 * GCS `createWriteStream()` call can start.
 */
export async function beginMonitoredSourceStreamingWriter(params: {
  session: UploadSessionRecord;
  persistence: UploadPersistenceAdapter;
  fencingGeneration?: number | null;
  leaseExpiresAt?: string | null;
  now?: Date | string | number;
}): Promise<DurableActiveWriterRecord> {
  const { session, persistence, fencingGeneration, leaseExpiresAt, now } = params;
  const { nowIso } = resolveNowIso(now);

  if (!session || !session.recordingId || !session.sessionId || !session.storagePath) {
    throw new UploadSessionError(
      'ACTIVE_WRITER_INVALID_STATE',
      'Cannot begin streaming write: upload session is missing required identity fields.'
    );
  }

  const lifecycleId = assertValidLifecycleId(
    session.recordingLifecycleId,
    `upload session "${session.sessionId}"`
  );

  return persistence.runTransaction(async (tx) => {
    if (typeof tx.getPurgeGuard !== 'function') {
      throw new RecordingLifecycleError(
        'MISSING_TRANSACTION_READ',
        `Cannot begin streaming write for "${session.recordingId}": persistence adapter lacks mandatory getPurgeGuard() read.`
      );
    }
    if (typeof tx.getActiveWriter !== 'function' || typeof tx.saveActiveWriter !== 'function') {
      throw new UploadSessionError(
        'ACTIVE_WRITER_UNRESOLVED',
        'Persistence adapter lacks mandatory getActiveWriter/saveActiveWriter methods.'
      );
    }

    const [guard, existingRec, existingWriter, latestSession] = await Promise.all([
      tx.getPurgeGuard(session.recordingId),
      tx.getRecording(session.recordingId),
      tx.getActiveWriter(session.recordingId, session.sessionId),
      tx.getSession(session.sessionId),
    ]);

    if (existingRec) {
      const recLifecycleId = assertValidLifecycleId(
        existingRec.lifecycleId,
        `recording "${session.recordingId}"`
      );
      if (recLifecycleId !== lifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Cannot begin streaming write: recording "${session.recordingId}" lifecycle "${recLifecycleId}" does not match session lifecycle "${lifecycleId}".`
        );
      }
      if (isRecordingPurgeFrozenState(existingRec.purgeState)) {
        throw new RecordingLifecycleError(
          'RECORDING_FROZEN',
          `Cannot begin streaming write for frozen recording "${session.recordingId}" (purgeState="${existingRec.purgeState}").`
        );
      }
    }

    assertPurgeGuardAllowsWrite(guard, session.recordingId, lifecycleId);

    const authoritativeSession = latestSession ?? session;
    if (
      authoritativeSession.recordingId !== session.recordingId ||
      authoritativeSession.storagePath !== session.storagePath ||
      authoritativeSession.userId !== session.userId ||
      (authoritativeSession.organizationId ?? null) !== (session.organizationId ?? null)
    ) {
      throw new UploadSessionError(
        'ACTIVE_WRITER_INVALID_STATE',
        `Cannot begin streaming write: upload session "${session.sessionId}" bindings do not match.`
      );
    }

    if (existingWriter) {
      if (
        !isValidActiveWriterRecord(existingWriter, session.recordingId) ||
        existingWriter.uploadSessionId !== session.sessionId ||
        existingWriter.userId !== session.userId ||
        (existingWriter.organizationId ?? null) !== (session.organizationId ?? null) ||
        existingWriter.storagePath !== session.storagePath
      ) {
        throw new UploadSessionError(
          'ACTIVE_WRITER_INVALID_STATE',
          `Cannot begin streaming write: active writer "${session.sessionId}" is malformed or mismatched.`
        );
      }
      if (existingWriter.lifecycleId !== lifecycleId) {
        throw new RecordingLifecycleError(
          'LIFECYCLE_MISMATCH',
          `Cannot begin streaming write: writer "${session.sessionId}" lifecycle "${existingWriter.lifecycleId}" does not match session lifecycle "${lifecycleId}".`
        );
      }

      if (existingWriter.state === 'session_active') {
        const nextWriter = transitionActiveWriterState(existingWriter, 'writing_in_flight', nowIso, {
          ...(fencingGeneration !== undefined ? { fencingGeneration } : {}),
          ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
        });
        await tx.saveActiveWriter(nextWriter);
        return nextWriter;
      }

      if (existingWriter.state === 'writing_in_flight') {
        const refreshedWriter: DurableActiveWriterRecord = {
          ...existingWriter,
          ...(fencingGeneration !== undefined ? { fencingGeneration } : {}),
          ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
          updatedAt: nowIso,
        };
        await tx.saveActiveWriter(refreshedWriter);
        return refreshedWriter;
      }

      throw new UploadSessionError(
        'ACTIVE_WRITER_INVALID_STATE',
        `Cannot begin streaming write: active writer "${session.sessionId}" is in state "${existingWriter.state}".`
      );
    }

    const newWriter: DurableActiveWriterRecord = {
      writerId: session.sessionId,
      recordingId: session.recordingId,
      lifecycleId,
      uploadSessionId: session.sessionId,
      userId: session.userId,
      organizationId: session.organizationId ?? null,
      storagePath: session.storagePath,
      state: 'writing_in_flight',
      resumableSessionUri: null,
      leaseExpiresAt: leaseExpiresAt ?? session.expiresAt ?? null,
      fencingGeneration: fencingGeneration ?? session.fencingGeneration ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await tx.saveActiveWriter(newWriter);
    return newWriter;
  });
}
