import crypto from 'node:crypto';
import { FieldPath } from 'firebase-admin/firestore';
import type {
  AudioToTextRecord,
  DurablePurgeExecutionRecord,
  DurablePurgeManifestPage,
  DurablePurgeManifestRecord,
  DurablePurgeManifestStatus,
  MeetingProvenancePreservationEvidence,
  MeetingSessionPreservationEvidence,
  PreservedJsonValue,
  PreservedMeetingParticipant,
  ProjectActivityPreservationEvidence,
  PurgeManifestCategoryState,
  PurgeManifestEntry,
  PurgeManifestExclusionProof,
  PurgeManifestLifecycleVerification,
  PurgeManifestPageDigest,
  PurgeManifestPreservationEvidence,
  PurgeManifestReference,
  PurgeManifestResourceCategory,
  RecordingPurgeGuardRecord,
  ZoomImportJobPreservationEvidence,
} from '../types.js';
import { classifyCanonicalStoragePath } from './ingestionProcessorFactory.js';
import {
  isActiveWriterDrained,
  isValidIsoTimestamp,
  isValidLegalHoldRecord,
  isValidLifecycleId,
  isValidPurgeGuardRecord,
  RECORDING_LEGAL_HOLDS_COLLECTION,
  RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION,
  RECORDING_PURGE_GUARDS_COLLECTION,
} from './recordingLifecycleService.js';
import {
  isValidPurgeExecutionId,
  isValidPurgeExecutionRecord,
  RECORDING_PURGE_EXECUTIONS_COLLECTION,
} from './recordingPurgeExecutionService.js';
import { isIndependentTtsRecord } from './recordingPurgeService.js';
import { deriveReservationKey } from './transcriptionReservationService.js';
import {
  buildDedupScopeKey,
  isValidUploadIdempotencyIndexState,
} from './uploadSessionService.js';
import {
  canAdministerRetentionOrLegalHold,
  isPlatformAdminActor,
  resolveActorOrgId,
  resolveRecordOrgId,
  type RetentionActorContext,
} from './retentionPolicyService.js';
import { stripUndefinedFields } from './transcriptStagingFirestoreAdapter.js';

export const RECORDING_PURGE_MANIFESTS_COLLECTION = 'recordingPurgeManifests';
export const RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION = 'pages';
export const RECORDING_PURGE_MANIFEST_ENTRY_KEYS_SUBCOLLECTION = 'entryKeys';

export const MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT = 400;
export const MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT = 200;

const MANIFEST_ID_REGEX =
  /^manifest_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export const DEFAULT_MANIFEST_PAGE_SIZE = 50;
export const MAX_MANIFEST_PAGE_SIZE = 200;
export const MAX_MANIFEST_ENTRIES_PER_PAGE_DOC = 100;
export const MAX_PROVENANCE_DISCOVERY_PAGES = 200;

export const VALID_DURABLE_MANIFEST_STATUSES = new Set<DurablePurgeManifestStatus>([
  'building',
  'sealing',
  'sealed',
  'failed',
]);

export const DEFAULT_REQUIRED_MANIFEST_CATEGORIES: readonly PurgeManifestResourceCategory[] = [
  'recording_metadata',
  'transcript_versions',
  'transcript_version_chunks',
  'staged_attempts',
  'staged_attempt_chunks',
  'transcriptions',
  'comments',
  'decision_history',
  'ingestion_jobs',
  'ingestion_job_attempts',
  'monitored_source_discoveries',
  'source_intelligence_contributions',
  'generated_reports',
  'audio_storage_objects',
  'content_dedup_index',
  'upload_sessions',
  'upload_idempotency_index',
  'zoom_import_jobs',
  'tasks_and_mirrors',
  'meeting_sessions',
  'meeting_provenance_manifests',
  'monitored_source_import_attempts',
  'project_activities',
  'transcription_reservations',
] as const;

export const VALID_REDACT_DETACH_MODES_BY_CATEGORY: Readonly<
  Partial<Record<PurgeManifestResourceCategory, string>>
> = {
  upload_sessions: 'duplicate_linked_session_detach',
  upload_idempotency_index: 'idempotency_tombstone',
  zoom_import_jobs: 'zoom_job_tombstone',
  tasks_and_mirrors: 'task_recording_refs',
  meeting_sessions: 'meeting_session_recording_refs',
  meeting_provenance_manifests: 'provenance_tombstone',
  monitored_source_import_attempts: 'import_tombstone',
  project_activities: 'project_activity_recording_ref_detach',
  transcription_reservations: 'reservation_recording_ref_detach',
};

export const SUPPORTED_MANIFEST_CATEGORIES = new Set<PurgeManifestResourceCategory>(
  DEFAULT_REQUIRED_MANIFEST_CATEGORIES
);

export const UNRESOLVED_RECORDING_RESOURCE_CATEGORIES: readonly string[] = [];

export const PROBEABLE_UNRESOLVED_CATEGORIES = new Set<string>([]);

export type PurgeManifestErrorCode =
  | 'TRANSACTION_UNAVAILABLE'
  | 'UNAUTHORIZED'
  | 'TENANT_MISMATCH'
  | 'MISSING_AUTHORITATIVE_IDENTITY'
  | 'INVALID_RECORDING_ID'
  | 'INVALID_LIFECYCLE_ID'
  | 'INVALID_EXECUTION_ID'
  | 'INVALID_MANIFEST_ID'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_CATEGORY'
  | 'INVALID_CURSOR'
  | 'INVALID_EXCLUSION_PROOF'
  | 'ATOMIC_VERIFICATION_LIMIT_EXCEEDED'
  | 'UNSUPPORTED_RESOURCE_CATEGORY'
  | 'RESOURCE_CATEGORY_INACCESSIBLE'
  | 'PURGE_GUARD_NOT_FOUND'
  | 'MALFORMED_PURGE_GUARD'
  | 'EXECUTION_NOT_FOUND'
  | 'MALFORMED_PURGE_EXECUTION'
  | 'GUARD_EXECUTION_STATE_MISMATCH'
  | 'GUARD_EXECUTION_GENERATION_MISMATCH'
  | 'STALE_EXECUTION_GENERATION'
  | 'LIFECYCLE_MISMATCH'
  | 'LEGAL_HOLD_AUTHORITY_MISSING'
  | 'MALFORMED_LEGAL_HOLD_AUTHORITY'
  | 'LEGAL_HOLD_ACTIVE'
  | 'MANIFEST_NOT_FOUND'
  | 'MALFORMED_MANIFEST'
  | 'MANIFEST_IMMUTABLE'
  | 'MANIFEST_SEALING_IN_PROGRESS'
  | 'MANIFEST_FAILED'
  | 'MANIFEST_INCOMPLETE'
  | 'PURGE_NOT_ELIGIBLE'
  | 'CHECKSUM_MISMATCH'
  | 'DUPLICATE_INVENTORY_ENTRY'
  | 'INVALID_STATUS_TRANSITION'
  | 'ACTIVE_WRITERS_UNRESOLVED';

export const RETRYABLE_MANIFEST_ERROR_CODES = new Set<PurgeManifestErrorCode>([
  'ACTIVE_WRITERS_UNRESOLVED',
  'LEGAL_HOLD_ACTIVE',
  'RESOURCE_CATEGORY_INACCESSIBLE',
  'TRANSACTION_UNAVAILABLE',
  'MANIFEST_SEALING_IN_PROGRESS',
]);

export const TERMINAL_MANIFEST_ERROR_CODES = new Set<PurgeManifestErrorCode>([
  'LIFECYCLE_MISMATCH',
  'TENANT_MISMATCH',
  'CHECKSUM_MISMATCH',
  'DUPLICATE_INVENTORY_ENTRY',
  'MALFORMED_MANIFEST',
  'UNSUPPORTED_RESOURCE_CATEGORY',
  'INVALID_CURSOR',
]);

export class PurgeManifestError extends Error {
  public readonly code: PurgeManifestErrorCode;

  constructor(code: PurgeManifestErrorCode, message: string) {
    super(message);
    this.name = 'PurgeManifestError';
    this.code = code;
  }
}

export function generatePurgeManifestId(): string {
  return `manifest_${crypto.randomUUID()}`;
}

export function isValidPurgeManifestId(value: unknown): value is string {
  return typeof value === 'string' && MANIFEST_ID_REGEX.test(value.trim());
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_REGEX.test(value);
}

export function formatManifestPageId(pageIndex: number): string {
  return `page_${String(pageIndex).padStart(6, '0')}`;
}

export function hashEntryKey(entryKey: string): string {
  return crypto.createHash('sha256').update(entryKey, 'utf8').digest('hex');
}

export function computeInitialRollingPageSetHash(manifestId: string): string {
  return crypto.createHash('sha256').update(`EMPTY|${manifestId}`, 'utf8').digest('hex');
}

export function advanceRollingPageSetHash(
  prevHash: string,
  pageId: string,
  pageChecksum: string
): string {
  return crypto
    .createHash('sha256')
    .update(`${prevHash}|${pageId}|${pageChecksum}`, 'utf8')
    .digest('hex');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveNowIso(now: Date | string | number | undefined): string {
  const date = now !== undefined ? new Date(now) : new Date();
  if (!Number.isFinite(date.getTime())) {
    throw new PurgeManifestError('INVALID_TIMESTAMP', 'Invalid timestamp supplied for purge manifest.');
  }
  return date.toISOString();
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`;
}

export function computeManifestPageChecksum(entries: PurgeManifestEntry[]): string {
  const sorted = [...entries].sort((a, b) => a.entryKey.localeCompare(b.entryKey));
  return crypto.createHash('sha256').update(canonicalizeJson(sorted), 'utf8').digest('hex');
}

export function computeReservationUnrelatedMetadataDigest(metadata: unknown): {
  digest: string;
  hasUnrelatedFields: boolean;
} {
  if (metadata === undefined || metadata === null) {
    return {
      digest: crypto.createHash('sha256').update('{}', 'utf8').digest('hex'),
      hasUnrelatedFields: false,
    };
  }
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      'Reservation metadata must be a plain object or null/undefined.'
    );
  }
  const filtered: Record<string, PreservedJsonValue> = {};
  for (const [k, v] of Object.entries(metadata as Record<string, unknown>)) {
    if (k === 'recordingId' || k === 'transcriptionId') continue;
    if (v === undefined) continue;
    filtered[k] = normalizePreservedJsonValue(v, `metadata.${k}`);
  }
  const hasUnrelatedFields = Object.keys(filtered).length > 0;
  const digest = crypto
    .createHash('sha256')
    .update(canonicalizeJson(filtered), 'utf8')
    .digest('hex');
  return { digest, hasUnrelatedFields };
}

export function computeManifestChecksum(params: {
  manifestId: string;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  ownerUserId: string;
  organizationId: string | null;
  requiredCategories: PurgeManifestResourceCategory[];
  categoryCounts: Record<string, number>;
  totalResourceCount: number;
  entries: PurgeManifestEntry[];
}): string {
  const sortedCategories = [...params.requiredCategories].sort();
  const sortedCounts: Record<string, number> = {};
  for (const cat of Object.keys(params.categoryCounts).sort()) {
    sortedCounts[cat] = params.categoryCounts[cat];
  }
  const sortedEntries = [...params.entries].sort((a, b) => a.entryKey.localeCompare(b.entryKey));
  const payload = {
    manifestId: params.manifestId,
    recordingId: params.recordingId,
    lifecycleId: params.lifecycleId,
    executionId: params.executionId,
    executionGeneration: params.executionGeneration,
    ownerUserId: params.ownerUserId,
    organizationId: params.organizationId,
    requiredCategories: sortedCategories,
    categoryCounts: sortedCounts,
    totalResourceCount: params.totalResourceCount,
    entries: sortedEntries,
  };
  return crypto.createHash('sha256').update(canonicalizeJson(payload), 'utf8').digest('hex');
}

export function computeExclusionEvidenceDigest(
  proof: Omit<PurgeManifestExclusionProof, 'evidenceDigest'>
): string {
  return crypto
    .createHash('sha256')
    .update(
      canonicalizeJson({
        category: proof.category,
        recordingId: proof.recordingId,
        lifecycleId: proof.lifecycleId,
        executionId: proof.executionId,
        executionGeneration: proof.executionGeneration,
        manifestId: proof.manifestId,
        verifiedBy: proof.verifiedBy,
        verifiedAt: proof.verifiedAt,
        verificationMethod: proof.verificationMethod,
        queriesChecked: [...proof.queriesChecked].sort(),
        observedCounts: proof.observedCounts,
      }),
      'utf8'
    )
    .digest('hex');
}

export function isValidExclusionProof(
  proof: unknown,
  manifest: Pick<
    DurablePurgeManifestRecord,
    'manifestId' | 'recordingId' | 'lifecycleId' | 'executionId' | 'executionGeneration'
  >
): proof is PurgeManifestExclusionProof {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return false;
  const p = proof as Record<string, unknown>;
  if (!isNonEmptyString(p.category) || !PROBEABLE_UNRESOLVED_CATEGORIES.has(p.category)) return false;
  if (p.recordingId !== manifest.recordingId) return false;
  if (p.lifecycleId !== manifest.lifecycleId) return false;
  if (p.executionId !== manifest.executionId) return false;
  if (p.executionGeneration !== manifest.executionGeneration) return false;
  if (p.manifestId !== manifest.manifestId) return false;
  if (!isNonEmptyString(p.verifiedBy)) return false;
  if (!isValidIsoTimestamp(p.verifiedAt)) return false;
  if (p.verificationMethod !== 'firestore_zero_match_probe') return false;
  if (!Array.isArray(p.queriesChecked) || p.queriesChecked.length === 0) return false;
  if (!p.observedCounts || typeof p.observedCounts !== 'object' || Array.isArray(p.observedCounts)) {
    return false;
  }
  const counts = p.observedCounts as Record<string, unknown>;
  for (const q of p.queriesChecked) {
    if (!isNonEmptyString(q)) return false;
    if (counts[q] !== 0) return false;
  }
  if (!isValidSha256Hex(p.evidenceDigest)) return false;
  const expectedDigest = computeExclusionEvidenceDigest({
    category: p.category,
    recordingId: p.recordingId,
    lifecycleId: p.lifecycleId,
    executionId: p.executionId,
    executionGeneration: p.executionGeneration,
    manifestId: p.manifestId,
    verifiedBy: p.verifiedBy,
    verifiedAt: p.verifiedAt,
    verificationMethod: 'firestore_zero_match_probe',
    queriesChecked: p.queriesChecked as string[],
    observedCounts: counts as Record<string, number>,
  });
  return p.evidenceDigest === expectedDigest;
}

function resolveExpectedUnresolvedBaseline(override?: readonly string[]): readonly string[] {
  const isExplicitTestRuntime =
    process.env.NODE_ENV === 'test' &&
    process.env.STAGING_ISOLATION_REQUIRED !== 'true' &&
    !process.env.K_SERVICE &&
    Boolean(process.env.FIRESTORE_EMULATOR_HOST) &&
    process.env.ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE === '1';

  if (override && isExplicitTestRuntime) {
    return override;
  }
  return UNRESOLVED_RECORDING_RESOURCE_CATEGORIES;
}

export function verifyPersistedExclusionProofs(
  manifest: DurablePurgeManifestRecord,
  expectedBaselineOverride?: readonly string[]
): void {
  const baseline = resolveExpectedUnresolvedBaseline(expectedBaselineOverride);
  const proofs = manifest.exclusionProofs ?? [];
  const provenCategories = new Set<string>();
  for (const proof of proofs) {
    if (!isValidExclusionProof(proof, manifest)) {
      throw new PurgeManifestError(
        'INVALID_EXCLUSION_PROOF',
        `Exclusion proof for category "${(proof as any)?.category ?? 'unknown'}" on manifest "${manifest.manifestId}" is invalid, stale, or tampered.`
      );
    }
    if (provenCategories.has(proof.category)) {
      throw new PurgeManifestError(
        'INVALID_EXCLUSION_PROOF',
        `Duplicate exclusion proof for category "${proof.category}" on manifest "${manifest.manifestId}".`
      );
    }
    provenCategories.add(proof.category);
  }

  const expectedUnresolved = baseline.filter(
    (cat) => !provenCategories.has(cat)
  );
  const actualUnresolved = manifest.unresolvedCategories ?? [];
  if (
    expectedUnresolved.length !== actualUnresolved.length ||
    expectedUnresolved.some((cat, idx) => actualUnresolved[idx] !== cat)
  ) {
    throw new PurgeManifestError(
      'INVALID_EXCLUSION_PROOF',
      `Manifest "${manifest.manifestId}" unresolvedCategories disagrees with verified exclusionProofs.`
    );
  }
}

export function isValidGcsGenerationString(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value.trim());
}

export function normalizePreservedTimestampValue(value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof (obj as any).toDate === 'function') {
      const d = (obj as any).toDate();
      if (d instanceof Date && Number.isFinite(d.getTime())) {
        return d.toISOString();
      }
    }
    const secs =
      typeof obj._seconds === 'number'
        ? obj._seconds
        : typeof obj.seconds === 'number'
          ? obj.seconds
          : null;
    const nanos =
      typeof obj._nanoseconds === 'number'
        ? obj._nanoseconds
        : typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : 0;
    if (secs !== null && Number.isFinite(secs)) {
      const ms = secs * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1_000_000);
      const d = new Date(ms);
      if (Number.isFinite(d.getTime())) return d.toISOString();
    }
  }
  throw new PurgeManifestError('MALFORMED_MANIFEST', 'Invalid timestamp value in preserved audit field.');
}

export function normalizePreservedMeetingParticipants(
  raw: unknown,
  resourcePath = 'unknown'
): PreservedMeetingParticipant[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Resource "${resourcePath}" participants field must be an array.`
    );
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Resource "${resourcePath}" participant[${idx}] is malformed.`
      );
    }
    const p = item as Record<string, unknown>;
    if (typeof p.name !== 'string') {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Resource "${resourcePath}" participant[${idx}] is missing string name.`
      );
    }
    return {
      id: typeof p.id === 'string' ? p.id : null,
      externalUserId: typeof p.externalUserId === 'string' ? p.externalUserId : null,
      name: p.name,
      email: typeof p.email === 'string' ? p.email : null,
      role: typeof p.role === 'string' ? p.role : null,
      joinedAt: typeof p.joinedAt === 'string' ? p.joinedAt : null,
      leftAt: typeof p.leftAt === 'string' ? p.leftAt : null,
    };
  });
}

function normalizePreservedEmailArray(raw: unknown, resourcePath: string): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.some((e) => typeof e !== 'string')) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Resource "${resourcePath}" participantEmails must be an array of strings.`
    );
  }
  return [...raw];
}

export const PROJECT_ACTIVITY_DETACHED_OR_PURGE_MARKED_FIELDS = new Set<string>([
  'recordingId',
  'recordingPurged',
]);

function isTimestampLikeObject(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof (obj as any).toDate === 'function') return true;
  const keys = Object.keys(obj);
  const hasSecs = typeof obj._seconds === 'number' || typeof obj.seconds === 'number';
  const hasOnlyTimestampKeys = keys.every(
    (k) => k === '_seconds' || k === '_nanoseconds' || k === 'seconds' || k === 'nanoseconds'
  );
  return hasSecs && hasOnlyTimestampKeys;
}

export function normalizePreservedJsonValue(
  value: unknown,
  fieldPath = 'field'
): PreservedJsonValue {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Non-finite number in preserved field "${fieldPath}".`);
    }
    return value;
  }
  if (value instanceof Date || isTimestampLikeObject(value)) {
    const normalizedTs = normalizePreservedTimestampValue(value);
    if (normalizedTs === null) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Invalid timestamp in preserved field "${fieldPath}".`);
    }
    return normalizedTs;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => {
      if (item === undefined) {
        throw new PurgeManifestError('MALFORMED_MANIFEST', `Undefined array element in preserved field "${fieldPath}[${idx}]".`);
      }
      return normalizePreservedJsonValue(item, `${fieldPath}[${idx}]`);
    });
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Unsupported object prototype in preserved field "${fieldPath}".`);
    }
    const obj = value as Record<string, unknown>;
    const out: { [key: string]: PreservedJsonValue } = {};
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] !== undefined) {
        out[key] = normalizePreservedJsonValue(obj[key], `${fieldPath}.${key}`);
      }
    }
    return out;
  }
  throw new PurgeManifestError('MALFORMED_MANIFEST', `Unsupported value type "${typeof value}" in preserved field "${fieldPath}".`);
}

export function extractProjectActivityPreservedFields(
  data: Record<string, any>,
  resourcePath: string
): Record<string, PreservedJsonValue> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new PurgeManifestError('MALFORMED_MANIFEST', `Project activity "${resourcePath}" document data is malformed.`);
  }
  const out: Record<string, PreservedJsonValue> = {};
  for (const key of Object.keys(data).sort()) {
    if (PROJECT_ACTIVITY_DETACHED_OR_PURGE_MARKED_FIELDS.has(key)) {
      continue;
    }
    if (data[key] !== undefined) {
      out[key] = normalizePreservedJsonValue(data[key], `${resourcePath}.${key}`);
    }
  }
  return out;
}

export function isValidPreservedJsonValue(value: unknown): value is PreservedJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isValidPreservedJsonValue(item));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj).every((k) => obj[k] !== undefined && isValidPreservedJsonValue(obj[k]));
  }
  return false;
}

export function isValidPreservedFieldsRecord(value: unknown): value is Record<string, PreservedJsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return Object.keys(obj).every((k) => obj[k] !== undefined && isValidPreservedJsonValue(obj[k]));
}

export function buildProjectActivityPreservationEvidence(
  data: Record<string, any>,
  resourcePath: string
): ProjectActivityPreservationEvidence {
  if (!isNonEmptyString(data.projectId) || !isNonEmptyString(data.userId) || !isNonEmptyString(data.actionType) || typeof data.description !== 'string') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Project activity "${resourcePath}" is missing required C1 audit fields for preservation evidence.`
    );
  }
  if (data.commentId !== undefined && data.commentId !== null && typeof data.commentId !== 'string') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Project activity "${resourcePath}" has non-string commentId.`
    );
  }
  return {
    kind: 'project_activity',
    resourcePath,
    projectId: data.projectId,
    userId: data.userId,
    actionType: data.actionType,
    description: data.description,
    commentId: typeof data.commentId === 'string' ? data.commentId : null,
    createdAt: normalizePreservedTimestampValue(data.createdAt),
    userEmail: typeof data.userEmail === 'string' ? data.userEmail : null,
    userName: typeof data.userName === 'string' ? data.userName : null,
    organizationId: typeof data.organizationId === 'string' ? data.organizationId : null,
    preservedFields: extractProjectActivityPreservedFields(data, resourcePath),
  };
}

export function buildMeetingSessionPreservationEvidence(
  data: Record<string, any>,
  resourcePath: string
): MeetingSessionPreservationEvidence {
  if (!isNonEmptyString(data.provider) || !isNonEmptyString(data.externalMeetingId) || !isNonEmptyString(data.title)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Meeting session "${resourcePath}" is missing required meeting identity fields (provider, externalMeetingId, title).`
    );
  }
  return {
    kind: 'meeting_session',
    provider: data.provider,
    externalMeetingId: data.externalMeetingId,
    title: data.title,
    userId: typeof data.userId === 'string' ? data.userId : null,
    organizationId: typeof data.organizationId === 'string' ? data.organizationId : null,
    provenanceManifestId: typeof data.provenanceManifestId === 'string' ? data.provenanceManifestId : null,
    participants: normalizePreservedMeetingParticipants(data.participants, resourcePath),
    participantEmails: normalizePreservedEmailArray(data.participantEmails, resourcePath),
  };
}

export function buildMeetingProvenancePreservationEvidence(
  data: Record<string, any>,
  resourcePath: string
): MeetingProvenancePreservationEvidence {
  if (!isNonEmptyString(data.meetingSessionId) || !isNonEmptyString(data.externalMeetingId)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Meeting provenance manifest "${resourcePath}" is missing required identity fields (meetingSessionId, externalMeetingId).`
    );
  }
  return {
    kind: 'meeting_provenance_manifest',
    manifestId: typeof data.manifestId === 'string' ? data.manifestId : null,
    meetingSessionId: data.meetingSessionId,
    provider: typeof data.provider === 'string' ? data.provider : null,
    externalMeetingId: data.externalMeetingId,
    participants: normalizePreservedMeetingParticipants(data.participants, resourcePath),
    participantEmails: normalizePreservedEmailArray(data.participantEmails, resourcePath),
  };
}

export function buildZoomImportJobPreservationEvidence(
  data: Record<string, any>,
  resourcePath: string
): ZoomImportJobPreservationEvidence {
  if (!isNonEmptyString(data.externalMeetingId) || !isNonEmptyString(data.fileId)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Zoom import job "${resourcePath}" is missing required identity fields (externalMeetingId, fileId).`
    );
  }
  const meta = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata) ? data.metadata : null;
  if (meta?.hostEmail !== undefined && meta?.hostEmail !== null && typeof meta.hostEmail !== 'string') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Zoom import job "${resourcePath}" has non-string metadata.hostEmail.`
    );
  }
  if (meta?.hostId !== undefined && meta?.hostId !== null && typeof meta.hostId !== 'string') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Zoom import job "${resourcePath}" has non-string metadata.hostId.`
    );
  }
  return {
    kind: 'zoom_import_job',
    externalMeetingId: data.externalMeetingId,
    fileId: data.fileId,
    meetingSessionId: typeof data.meetingSessionId === 'string' ? data.meetingSessionId : null,
    userId: typeof data.userId === 'string' ? data.userId : null,
    organizationId: typeof data.organizationId === 'string' ? data.organizationId : null,
    hostEmail: typeof meta?.hostEmail === 'string' ? meta.hostEmail : null,
    hostId: typeof meta?.hostId === 'string' ? meta.hostId : null,
  };
}

function isValidPreservedParticipant(p: unknown): p is PreservedMeetingParticipant {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  const obj = p as Record<string, unknown>;
  if (obj.id !== null && typeof obj.id !== 'string') return false;
  if (obj.externalUserId !== null && typeof obj.externalUserId !== 'string') return false;
  if (typeof obj.name !== 'string') return false;
  if (obj.email !== null && typeof obj.email !== 'string') return false;
  if (obj.role !== null && typeof obj.role !== 'string') return false;
  if (obj.joinedAt !== null && typeof obj.joinedAt !== 'string') return false;
  if (obj.leftAt !== null && typeof obj.leftAt !== 'string') return false;
  return true;
}

export function isValidPreservationEvidence(
  evidence: unknown,
  category: PurgeManifestResourceCategory
): evidence is PurgeManifestPreservationEvidence {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  const ev = evidence as Record<string, unknown>;
  switch (category) {
    case 'project_activities':
      return (
        ev.kind === 'project_activity' &&
        isNonEmptyString(ev.resourcePath) &&
        isNonEmptyString(ev.projectId) &&
        isNonEmptyString(ev.userId) &&
        isNonEmptyString(ev.actionType) &&
        typeof ev.description === 'string' &&
        (ev.commentId === null || typeof ev.commentId === 'string') &&
        (ev.createdAt === null || typeof ev.createdAt === 'string' || (typeof ev.createdAt === 'number' && Number.isFinite(ev.createdAt))) &&
        (ev.userEmail === null || typeof ev.userEmail === 'string') &&
        (ev.userName === null || typeof ev.userName === 'string') &&
        (ev.organizationId === null || typeof ev.organizationId === 'string') &&
        isValidPreservedFieldsRecord(ev.preservedFields)
      );
    case 'meeting_sessions':
      return (
        ev.kind === 'meeting_session' &&
        isNonEmptyString(ev.provider) &&
        isNonEmptyString(ev.externalMeetingId) &&
        isNonEmptyString(ev.title) &&
        (ev.userId === null || typeof ev.userId === 'string') &&
        (ev.organizationId === null || typeof ev.organizationId === 'string') &&
        (ev.provenanceManifestId === null || typeof ev.provenanceManifestId === 'string') &&
        Array.isArray(ev.participants) &&
        ev.participants.every(isValidPreservedParticipant) &&
        (ev.participantEmails === null || (Array.isArray(ev.participantEmails) && ev.participantEmails.every((e) => typeof e === 'string')))
      );
    case 'meeting_provenance_manifests':
      return (
        ev.kind === 'meeting_provenance_manifest' &&
        (ev.manifestId === null || typeof ev.manifestId === 'string') &&
        isNonEmptyString(ev.meetingSessionId) &&
        (ev.provider === null || typeof ev.provider === 'string') &&
        isNonEmptyString(ev.externalMeetingId) &&
        Array.isArray(ev.participants) &&
        ev.participants.every(isValidPreservedParticipant) &&
        (ev.participantEmails === null || (Array.isArray(ev.participantEmails) && ev.participantEmails.every((e) => typeof e === 'string')))
      );
    case 'zoom_import_jobs':
      return (
        ev.kind === 'zoom_import_job' &&
        isNonEmptyString(ev.externalMeetingId) &&
        isNonEmptyString(ev.fileId) &&
        (ev.meetingSessionId === null || typeof ev.meetingSessionId === 'string') &&
        (ev.userId === null || typeof ev.userId === 'string') &&
        (ev.organizationId === null || typeof ev.organizationId === 'string') &&
        (ev.hostEmail === null || typeof ev.hostEmail === 'string') &&
        (ev.hostId === null || typeof ev.hostId === 'string')
      );
    default:
      return false;
  }
}

export function assertGcsDeletePreconditionContract(params: {
  entry: PurgeManifestEntry;
  bucketName: string;
  objectPath: string;
}): { ifGenerationMatch: string } {
  const { entry, bucketName, objectPath } = params;
  if (!isValidPurgeManifestEntry(entry)) {
    throw new PurgeManifestError('MALFORMED_MANIFEST', 'Purge manifest entry is malformed.');
  }
  if (entry.storageSystem !== 'gcs') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Entry "${entry.entryKey}" is not a GCS storage entry.`
    );
  }
  if (entry.action !== 'delete') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `GCS entry "${entry.entryKey}" action "${entry.action}" is not "delete".`
    );
  }
  if (entry.collectionOrBucket !== bucketName) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `GCS entry "${entry.entryKey}" bucket "${entry.collectionOrBucket}" does not match target bucket "${bucketName}".`
    );
  }
  if (entry.resourcePath !== objectPath || entry.resourceId !== objectPath) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `GCS entry "${entry.entryKey}" object path "${entry.resourcePath}" does not match "${objectPath}".`
    );
  }
  if (!isValidGcsGenerationString(entry.gcsGeneration)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `GCS entry "${entry.entryKey}" is missing a valid immutable gcsGeneration for ifGenerationMatch.`
    );
  }
  if (entry.metadata?.gcsBucket !== undefined && entry.metadata.gcsBucket !== bucketName) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `GCS entry "${entry.entryKey}" metadata.gcsBucket "${String(entry.metadata.gcsBucket)}" mismatches "${bucketName}".`
    );
  }
  if (entry.metadata?.gcsObjectPath !== undefined && entry.metadata.gcsObjectPath !== objectPath) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `GCS entry "${entry.entryKey}" metadata.gcsObjectPath "${String(entry.metadata.gcsObjectPath)}" mismatches "${objectPath}".`
    );
  }
  return { ifGenerationMatch: entry.gcsGeneration.trim() };
}

export function isValidPurgeManifestEntry(entry: unknown): entry is PurgeManifestEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  const e = entry as Record<string, unknown>;
  if (!isNonEmptyString(e.entryKey)) return false;
  if (typeof e.category !== 'string' || !SUPPORTED_MANIFEST_CATEGORIES.has(e.category as PurgeManifestResourceCategory)) {
    return false;
  }
  if (e.storageSystem !== 'firestore' && e.storageSystem !== 'gcs') return false;
  if (!isNonEmptyString(e.collectionOrBucket)) return false;
  if (!isNonEmptyString(e.resourceId)) return false;
  if (!isNonEmptyString(e.resourcePath)) return false;
  if (e.action !== 'delete' && e.action !== 'redact_and_detach' && e.action !== 'preserve') {
    return false;
  }
  if (e.lifecycleId !== null && !isValidLifecycleId(e.lifecycleId)) return false;
  if (
    e.lifecycleVerification !== 'direct_match' &&
    e.lifecycleVerification !== 'trusted_parent_recording' &&
    e.lifecycleVerification !== 'legacy_unverified_rejected'
  ) {
    return false;
  }
  if (e.ownerUserId !== null && !isNonEmptyString(e.ownerUserId)) return false;
  if (e.organizationId !== null && !isNonEmptyString(e.organizationId)) return false;
  if (e.storageSystem === 'gcs') {
    if (!isValidGcsGenerationString(e.gcsGeneration)) return false;
    if (e.resourceId !== e.resourcePath) return false;
    if (!e.metadata || typeof e.metadata !== 'object' || Array.isArray(e.metadata)) return false;
    const meta = e.metadata as Record<string, unknown>;
    if (!isValidGcsGenerationString(meta.gcsGeneration) || meta.gcsGeneration !== e.gcsGeneration) {
      return false;
    }
    if (!isNonEmptyString(meta.gcsBucket) || meta.gcsBucket !== e.collectionOrBucket) {
      return false;
    }
    if (!isNonEmptyString(meta.gcsObjectPath) || meta.gcsObjectPath !== e.resourcePath) {
      return false;
    }
  } else {
    if (e.gcsGeneration !== undefined && e.gcsGeneration !== null) {
      return false;
    }
    if (e.metadata && typeof e.metadata === 'object' && !Array.isArray(e.metadata)) {
      const meta = e.metadata as Record<string, unknown>;
      if (meta.gcsGeneration !== undefined && meta.gcsGeneration !== null) {
        return false;
      }
      if (meta.gcsBucket !== undefined || meta.gcsObjectPath !== undefined) {
        return false;
      }
    }
  }
  const expectedDetachMode =
    VALID_REDACT_DETACH_MODES_BY_CATEGORY[e.category as PurgeManifestResourceCategory];
  if (e.action === 'redact_and_detach' && expectedDetachMode) {
    const meta = e.metadata as Record<string, unknown> | undefined;
    if (!meta || meta.detachMode !== expectedDetachMode) {
      return false;
    }
  }
  const requiresPreservationEvidence =
    e.action === 'redact_and_detach' &&
    (e.category === 'project_activities' ||
      e.category === 'meeting_sessions' ||
      e.category === 'meeting_provenance_manifests' ||
      e.category === 'zoom_import_jobs');
  if (requiresPreservationEvidence) {
    if (!isValidPreservationEvidence(e.preservationEvidence, e.category as PurgeManifestResourceCategory)) {
      return false;
    }
    if (e.preservationEvidence.kind === 'project_activity' && e.preservationEvidence.resourcePath !== e.resourcePath) {
      return false;
    }
  } else if (e.preservationEvidence !== undefined && e.preservationEvidence !== null) {
    if (!isValidPreservationEvidence(e.preservationEvidence, e.category as PurgeManifestResourceCategory)) {
      return false;
    }
    if (e.preservationEvidence.kind === 'project_activity' && e.preservationEvidence.resourcePath !== e.resourcePath) {
      return false;
    }
  }
  return true;
}

export function isValidPurgeManifestPage(
  page: unknown,
  expectedManifestId?: string
): page is DurablePurgeManifestPage {
  if (!page || typeof page !== 'object' || Array.isArray(page)) {
    return false;
  }
  const p = page as Record<string, unknown>;
  if (!isValidPurgeManifestId(p.manifestId)) return false;
  if (expectedManifestId && p.manifestId !== expectedManifestId) return false;
  if (!isNonEmptyString(p.pageId)) return false;
  if (typeof p.pageIndex !== 'number' || !Number.isInteger(p.pageIndex) || p.pageIndex < 1) return false;
  if (p.pageId !== formatManifestPageId(p.pageIndex)) return false;
  if (!isNonEmptyString(p.recordingId)) return false;
  if (!isValidLifecycleId(p.lifecycleId)) return false;
  if (typeof p.category !== 'string' || !SUPPORTED_MANIFEST_CATEGORIES.has(p.category as PurgeManifestResourceCategory)) {
    return false;
  }
  if (!Array.isArray(p.entries)) return false;
  if (typeof p.entryCount !== 'number' || !Number.isInteger(p.entryCount) || p.entryCount !== p.entries.length) {
    return false;
  }
  for (const entry of p.entries) {
    if (!isValidPurgeManifestEntry(entry)) return false;
    if (entry.category !== p.category) return false;
  }
  if (!isValidSha256Hex(p.pageChecksum)) return false;
  if (!isValidIsoTimestamp(p.createdAt)) return false;
  return true;
}

export function isValidPurgeManifestRecord(
  record: unknown,
  expectedRecordingId?: string
): record is DurablePurgeManifestRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return false;
  }
  const r = record as Record<string, unknown>;
  if (!isValidPurgeManifestId(r.manifestId)) return false;
  if (!isNonEmptyString(r.recordingId)) return false;
  if (expectedRecordingId && r.recordingId !== expectedRecordingId) return false;
  if (!isValidLifecycleId(r.lifecycleId)) return false;
  if (!isValidPurgeExecutionId(r.executionId)) return false;
  if (typeof r.executionGeneration !== 'number' || !Number.isInteger(r.executionGeneration) || r.executionGeneration < 1) {
    return false;
  }
  if (!isNonEmptyString(r.ownerUserId)) return false;
  if (r.organizationId !== null && !isNonEmptyString(r.organizationId)) return false;
  if (typeof r.status !== 'string' || !VALID_DURABLE_MANIFEST_STATUSES.has(r.status as DurablePurgeManifestStatus)) {
    return false;
  }
  if (!isNonEmptyString(r.createdBy)) return false;
  if (!isValidIsoTimestamp(r.createdAt)) return false;
  if (!isValidIsoTimestamp(r.updatedAt)) return false;
  if (Date.parse(r.updatedAt) < Date.parse(r.createdAt)) return false;

  if (!Array.isArray(r.requiredCategories) || r.requiredCategories.length === 0) return false;
  for (const cat of r.requiredCategories) {
    if (typeof cat !== 'string' || !SUPPORTED_MANIFEST_CATEGORIES.has(cat as PurgeManifestResourceCategory)) {
      return false;
    }
  }
  if (!Array.isArray(r.inspectedCategories)) return false;
  for (const cat of r.inspectedCategories) {
    if (typeof cat !== 'string' || !SUPPORTED_MANIFEST_CATEGORIES.has(cat as PurgeManifestResourceCategory)) {
      return false;
    }
  }

  if (!r.categoryStates || typeof r.categoryStates !== 'object' || Array.isArray(r.categoryStates)) {
    return false;
  }
  if (!r.categoryCounts || typeof r.categoryCounts !== 'object' || Array.isArray(r.categoryCounts)) {
    return false;
  }
  if (typeof r.totalResourceCount !== 'number' || !Number.isInteger(r.totalResourceCount) || r.totalResourceCount < 0) {
    return false;
  }
  if (typeof r.pageCount !== 'number' || !Number.isInteger(r.pageCount) || r.pageCount < 0) {
    return false;
  }
  if (!isValidSha256Hex(r.rollingPageSetHash)) return false;
  if (typeof r.inventoryComplete !== 'boolean') return false;
  if (typeof r.purgeEligible !== 'boolean') return false;
  if (r.checksumAlgorithm !== 'sha256') return false;
  if (typeof r.generation !== 'number' || !Number.isInteger(r.generation) || r.generation < 1) {
    return false;
  }

  const unresolvedCount = Array.isArray(r.unresolvedCategories) ? r.unresolvedCategories.length : 0;

  if (r.status === 'sealed') {
    if (!isValidIsoTimestamp(r.sealedAt)) return false;
    if (!isNonEmptyString(r.sealedBy)) return false;
    if (Date.parse(r.sealedAt) < Date.parse(r.createdAt)) return false;
    if (r.inventoryComplete !== true) return false;
    if (!isValidSha256Hex(r.checksum)) return false;
    if (unresolvedCount > 0 && r.purgeEligible === true) return false;
    if (!Array.isArray(r.pageDigests) || r.pageDigests.length !== r.pageCount) return false;
    const inspectedSet = new Set(r.inspectedCategories as string[]);
    for (const reqCat of r.requiredCategories as string[]) {
      if (!inspectedSet.has(reqCat)) return false;
      const st = (r.categoryStates as Record<string, any>)[reqCat];
      if (!st || st.status !== 'completed' || st.cursor !== null) return false;
    }
  } else {
    if (r.purgeEligible !== false) return false;
    if (r.sealedAt !== null && r.sealedAt !== undefined) return false;
    if (r.sealedBy !== null && r.sealedBy !== undefined) return false;
    if (r.checksum !== null && r.checksum !== undefined) return false;
    if (r.status === 'sealing' && !isNonEmptyString(r.sealingToken)) return false;
    if (r.status === 'failed') {
      if (!isNonEmptyString(r.failureCode) || !isNonEmptyString(r.failureMessage)) return false;
      if (!isValidIsoTimestamp(r.failedAt)) return false;
    }
  }

  return true;
}

export function toPurgeManifestReference(manifest: DurablePurgeManifestRecord): PurgeManifestReference {
  return stripUndefinedFields({
    manifestId: manifest.manifestId,
    status: manifest.status === 'sealed' ? 'sealed' : 'draft',
    sealedAt: manifest.status === 'sealed' ? manifest.sealedAt : null,
    sealedBy: manifest.status === 'sealed' ? manifest.sealedBy : null,
    ...(manifest.status === 'sealed' && manifest.checksum ? { checksum: manifest.checksum } : {}),
    ...(manifest.status === 'sealed' ? { totalResourceCount: manifest.totalResourceCount } : {}),
    ...(manifest.status === 'sealed' ? { purgeEligible: manifest.purgeEligible } : {}),
  });
}

function assertManifestActorAuthorized(params: {
  actor: RetentionActorContext | null | undefined;
  organizationId: string | null;
  ownerUserId: string;
  authorizedMode: 'manual' | 'automatic_retention';
}): void {
  const { actor, organizationId, ownerUserId, authorizedMode } = params;
  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new PurgeManifestError('UNAUTHORIZED', 'Authenticated actor is required for purge manifest operations.');
  }
  if (isPlatformAdminActor(actor)) {
    return;
  }
  const actorOrgId = resolveActorOrgId(actor);
  if (organizationId && actorOrgId !== organizationId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Actor organization "${actorOrgId ?? 'none'}" does not match recording organization "${organizationId}".`
    );
  }
  if (authorizedMode === 'automatic_retention') {
    if (!canAdministerRetentionOrLegalHold(actor, organizationId)) {
      throw new PurgeManifestError(
        'UNAUTHORIZED',
        'Automatic retention purge manifest requires organization owner, org_admin, or platform_admin.'
      );
    }
    return;
  }
  const isGovernanceAdmin = canAdministerRetentionOrLegalHold(actor, organizationId);
  const isPersonalOwner = !organizationId && actor.uid === ownerUserId;
  if (!isGovernanceAdmin && !isPersonalOwner) {
    throw new PurgeManifestError(
      'UNAUTHORIZED',
      'Actor is not authorized to build or seal purge manifest for this recording.'
    );
  }
}

function assertAuthoritativeContextForManifest(params: {
  cleanRecordingId: string;
  expectedLifecycleId?: string;
  expectedExecutionId?: string;
  expectedGeneration?: number;
  actor: RetentionActorContext;
  recSnap: any;
  guardSnap: any;
  execSnap: any;
  holdSnap: any;
}): {
  guardData: RecordingPurgeGuardRecord;
  execData: DurablePurgeExecutionRecord;
  recData: Partial<AudioToTextRecord> | null;
} {
  const {
    cleanRecordingId,
    expectedLifecycleId,
    expectedExecutionId,
    expectedGeneration,
    actor,
    recSnap,
    guardSnap,
    execSnap,
    holdSnap,
  } = params;

  if (!guardSnap || !guardSnap.exists) {
    throw new PurgeManifestError(
      'PURGE_GUARD_NOT_FOUND',
      `Durable deletion guard for "${cleanRecordingId}" not found.`
    );
  }
  const guardData = typeof guardSnap.data === 'function' ? guardSnap.data() : guardSnap.data;
  if (!isValidPurgeGuardRecord(guardData, cleanRecordingId)) {
    throw new PurgeManifestError(
      'MALFORMED_PURGE_GUARD',
      `Deletion guard for "${cleanRecordingId}" is malformed.`
    );
  }

  if (!execSnap || !execSnap.exists) {
    throw new PurgeManifestError(
      'EXECUTION_NOT_FOUND',
      `Durable purge execution record for "${cleanRecordingId}" not found.`
    );
  }
  const execData = typeof execSnap.data === 'function' ? execSnap.data() : execSnap.data;
  if (!isValidPurgeExecutionRecord(execData, cleanRecordingId)) {
    throw new PurgeManifestError(
      'MALFORMED_PURGE_EXECUTION',
      `Durable purge execution record for "${cleanRecordingId}" is malformed.`
    );
  }

  if (expectedExecutionId && execData.executionId !== expectedExecutionId.trim()) {
    throw new PurgeManifestError(
      'INVALID_EXECUTION_ID',
      `Execution ID "${expectedExecutionId}" does not match authoritative "${execData.executionId}".`
    );
  }
  if (expectedLifecycleId && execData.lifecycleId !== expectedLifecycleId.trim()) {
    throw new PurgeManifestError(
      'LIFECYCLE_MISMATCH',
      `Expected lifecycleId "${expectedLifecycleId}" does not match execution lifecycleId "${execData.lifecycleId}".`
    );
  }
  if (guardData.lifecycleId !== execData.lifecycleId) {
    throw new PurgeManifestError(
      'LIFECYCLE_MISMATCH',
      `Guard lifecycleId "${guardData.lifecycleId}" disagrees with execution lifecycleId "${execData.lifecycleId}".`
    );
  }
  if (guardData.ownerUserId !== undefined && guardData.ownerUserId !== execData.ownerUserId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Guard ownerUserId "${guardData.ownerUserId}" disagrees with execution ownerUserId "${execData.ownerUserId}".`
    );
  }
  if (
    guardData.organizationId !== undefined &&
    (guardData.organizationId ?? null) !== (execData.organizationId ?? null)
  ) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Guard organizationId "${guardData.organizationId ?? 'null'}" disagrees with execution organizationId "${execData.organizationId ?? 'null'}".`
    );
  }
  if (guardData.generation !== execData.generation) {
    throw new PurgeManifestError(
      'GUARD_EXECUTION_GENERATION_MISMATCH',
      `Guard generation ${guardData.generation} disagrees with execution generation ${execData.generation}.`
    );
  }
  if (execData.state !== 'frozen' && execData.state !== 'failed') {
    if (execData.state === 'blocked_by_legal_hold') {
      throw new PurgeManifestError(
        'LEGAL_HOLD_ACTIVE',
        `Purge execution "${execData.executionId}" is in "blocked_by_legal_hold" state.`
      );
    }
    throw new PurgeManifestError(
      'INVALID_STATUS_TRANSITION',
      `Cannot build or seal manifest when execution "${execData.executionId}" is in state "${execData.state}".`
    );
  }
  if (expectedGeneration !== undefined && execData.generation !== expectedGeneration) {
    throw new PurgeManifestError(
      'STALE_EXECUTION_GENERATION',
      `Expected execution generation ${expectedGeneration}, but current generation is ${execData.generation}.`
    );
  }

  assertManifestActorAuthorized({
    actor,
    organizationId: execData.organizationId,
    ownerUserId: execData.ownerUserId,
    authorizedMode: execData.authorizedMode,
  });

  const recData =
    recSnap && recSnap.exists
      ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
      : null;

  if (recData?.lifecycleId && recData.lifecycleId !== execData.lifecycleId) {
    throw new PurgeManifestError(
      'LIFECYCLE_MISMATCH',
      `Recording "${cleanRecordingId}" lifecycleId "${recData.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
    );
  }

  if (!holdSnap || !holdSnap.exists) {
    throw new PurgeManifestError(
      'LEGAL_HOLD_AUTHORITY_MISSING',
      `Authoritative durable legal-hold record for "${cleanRecordingId}" is missing; failing closed.`
    );
  }
  const holdData = typeof holdSnap.data === 'function' ? holdSnap.data() : holdSnap.data;
  if (!isValidLegalHoldRecord(holdData, cleanRecordingId)) {
    throw new PurgeManifestError(
      'MALFORMED_LEGAL_HOLD_AUTHORITY',
      `Authoritative durable legal-hold record for "${cleanRecordingId}" is malformed; failing closed.`
    );
  }
  if (holdData.lifecycleId !== execData.lifecycleId) {
    throw new PurgeManifestError(
      'LIFECYCLE_MISMATCH',
      `Legal-hold record lifecycleId "${holdData.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
    );
  }
  if (
    holdData.ownerUserId !== execData.ownerUserId ||
    (holdData.organizationId ?? null) !== execData.organizationId
  ) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Legal-hold record identity for "${cleanRecordingId}" disagrees with authoritative recording identity.`
    );
  }
  if (holdData.held === true || recData?.legalHold === true) {
    throw new PurgeManifestError(
      'LEGAL_HOLD_ACTIVE',
      `Active legal hold on recording "${cleanRecordingId}" blocks purge manifest creation and sealing.`
    );
  }

  return { guardData, execData, recData };
}

function normalizeRequiredCategories(
  categories?: readonly PurgeManifestResourceCategory[]
): PurgeManifestResourceCategory[] {
  const source = categories && categories.length > 0 ? categories : DEFAULT_REQUIRED_MANIFEST_CATEGORIES;
  const unique: PurgeManifestResourceCategory[] = [];
  const seen = new Set<string>();
  for (const cat of source) {
    if (!SUPPORTED_MANIFEST_CATEGORIES.has(cat)) {
      throw new PurgeManifestError(
        'UNSUPPORTED_RESOURCE_CATEGORY',
        `Resource category "${String(cat)}" does not have a verified inventory mechanism.`
      );
    }
    if (!seen.has(cat)) {
      seen.add(cat);
      unique.push(cat);
    }
  }
  return unique.sort();
}

export interface InitializePurgeManifestParams {
  db: any;
  recordingId: string;
  executionId?: string;
  expectedLifecycleId?: string;
  expectedGeneration?: number;
  actor: RetentionActorContext;
  requiredCategories?: PurgeManifestResourceCategory[];
  /** Deprecated/rejected: caller-supplied exclusion proofs are never trusted. */
  exclusionProofs?: unknown;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

export interface InitializePurgeManifestResult {
  created: boolean;
  idempotent: boolean;
  manifest: DurablePurgeManifestRecord;
}

export async function initializePurgeManifest(
  params: InitializePurgeManifestParams
): Promise<InitializePurgeManifestResult> {
  const { db, recordingId, executionId, expectedLifecycleId, expectedGeneration, actor } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeManifestError(
      'TRANSACTION_UNAVAILABLE',
      'Firestore database handle with collection() and runTransaction() is required.'
    );
  }
  if (params.exclusionProofs !== undefined) {
    throw new PurgeManifestError(
      'INVALID_EXCLUSION_PROOF',
      'Caller-supplied exclusionProofs are rejected; use verifyAndRecordUnresolvedCategoryExclusion() for evidence-backed verification.'
    );
  }

  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeManifestError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }
  if (expectedLifecycleId !== undefined && !isValidLifecycleId(expectedLifecycleId)) {
    throw new PurgeManifestError('INVALID_LIFECYCLE_ID', 'Valid UUIDv4 expectedLifecycleId is required.');
  }
  if (executionId !== undefined && !isValidPurgeExecutionId(executionId)) {
    throw new PurgeManifestError('INVALID_EXECUTION_ID', 'Valid executionId is required.');
  }

  const requiredCategories = normalizeRequiredCategories(params.requiredCategories);
  const nowIso = resolveNowIso(params.now);

  const recRef = db.collection(params.recordingsCollectionName || 'recordings').doc(cleanRecordingId);
  const guardRef = db.collection(params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId);
  const execRef = db.collection(params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(cleanRecordingId);
  const holdRef = db.collection(params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION).doc(cleanRecordingId);
  const manifestsColl = db.collection(params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION);

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, holdSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(execRef),
      tx.get(holdRef),
    ]);

    const { execData } = assertAuthoritativeContextForManifest({
      cleanRecordingId,
      expectedLifecycleId,
      expectedExecutionId: executionId,
      expectedGeneration,
      actor,
      recSnap,
      guardSnap,
      execSnap,
      holdSnap,
    });

    if (execData.manifest?.manifestId && isValidPurgeManifestId(execData.manifest.manifestId)) {
      const existingRef = manifestsColl.doc(execData.manifest.manifestId);
      const existingSnap = await tx.get(existingRef);
      if (existingSnap && existingSnap.exists) {
        const existingManifest =
          typeof existingSnap.data === 'function' ? existingSnap.data() : existingSnap.data;
        if (!isValidPurgeManifestRecord(existingManifest, cleanRecordingId)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Existing manifest "${execData.manifest.manifestId}" is malformed.`
          );
        }
        if (existingManifest.lifecycleId !== execData.lifecycleId) {
          throw new PurgeManifestError(
            'LIFECYCLE_MISMATCH',
            `Existing manifest "${existingManifest.manifestId}" belongs to lifecycle "${existingManifest.lifecycleId}", not "${execData.lifecycleId}".`
          );
        }
        if (existingManifest.status === 'sealed') {
          return { created: false, idempotent: true, manifest: existingManifest };
        }
        if (existingManifest.status === 'sealing') {
          throw new PurgeManifestError(
            'MANIFEST_SEALING_IN_PROGRESS',
            `Manifest "${existingManifest.manifestId}" is currently being sealed.`
          );
        }
        if (
          existingManifest.status === 'building' &&
          existingManifest.executionId === execData.executionId &&
          existingManifest.executionGeneration === execData.generation
        ) {
          return { created: false, idempotent: true, manifest: existingManifest };
        }
        if (existingManifest.status === 'failed') {
          throw new PurgeManifestError(
            'MANIFEST_FAILED',
            `Existing manifest "${existingManifest.manifestId}" is in failed state (${existingManifest.failureCode ?? 'UNKNOWN'}) and cannot be silently reused.`
          );
        }
      }
    }

    const manifestId = generatePurgeManifestId();
    const categoryStates: Record<string, PurgeManifestCategoryState> = {};
    const categoryCounts: Record<string, number> = {};
    for (const cat of requiredCategories) {
      categoryStates[cat] = {
        status: 'pending',
        cursor: null,
        count: 0,
        pageCount: 0,
      };
      categoryCounts[cat] = 0;
    }

    const manifest: DurablePurgeManifestRecord = stripUndefinedFields({
      manifestId,
      recordingId: cleanRecordingId,
      lifecycleId: execData.lifecycleId,
      executionId: execData.executionId,
      executionGeneration: execData.generation,
      organizationId: execData.organizationId,
      ownerUserId: execData.ownerUserId,
      status: 'building',
      createdBy: actor.uid.trim(),
      createdAt: nowIso,
      updatedAt: nowIso,
      sealedAt: null,
      sealedBy: null,
      sealingToken: null,
      requiredCategories,
      inspectedCategories: [],
      categoryStates,
      categoryCounts,
      totalResourceCount: 0,
      pageCount: 0,
      rollingPageSetHash: computeInitialRollingPageSetHash(manifestId),
      inventoryComplete: false,
      purgeEligible: false,
      checksum: null,
      checksumAlgorithm: 'sha256',
      unresolvedCategories: [...UNRESOLVED_RECORDING_RESOURCE_CATEGORIES],
      exclusionProofs: [],
      generation: 1,
    });

    if (!isValidPurgeManifestRecord(manifest, cleanRecordingId)) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Constructed manifest for "${cleanRecordingId}" failed runtime validation.`
      );
    }

    tx.set(manifestsColl.doc(manifestId), manifest);
    tx.set(execRef, {
      ...execData,
      manifest: toPurgeManifestReference(manifest),
      updatedAt: nowIso,
    });

    return { created: true, idempotent: false, manifest };
  });
}

// ---------------------------------------------------------------------------
// Evidence-Backed Exclusion Verification
// ---------------------------------------------------------------------------

export interface VerifyExclusionParams {
  db: any;
  manifestId: string;
  recordingId: string;
  category: string;
  actor: RetentionActorContext;
  now?: Date | string | number;
  /** @internal Test-only baseline override, ignored unless ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE=1 */
  unresolvedBaselineOverrideForTest?: readonly string[];
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

export async function runExclusionProbesForCategory(params: {
  db: any;
  tx?: any;
  recordingId: string;
  category: string;
  recData: Partial<AudioToTextRecord> | null;
}): Promise<{ queriesChecked: string[]; observedCounts: Record<string, number> }> {
  const { db, tx, recordingId, category, recData } = params;
  if (!PROBEABLE_UNRESOLVED_CATEGORIES.has(category)) {
    throw new PurgeManifestError(
      'INVALID_EXCLUSION_PROOF',
      `Category "${category}" cannot be reliably verified absent and remains a mandatory eligibility blocker.`
    );
  }

  const queriesChecked: string[] = [];
  const observedCounts: Record<string, number> = {};

  const probeBoundedZero = async (label: string, queryObj: any) => {
    let snap: { docs: any[] };
    try {
      snap = tx && typeof tx.get === 'function' ? await tx.get(queryObj) : await queryObj.get();
    } catch (err: any) {
      throw new PurgeManifestError(
        'RESOURCE_CATEGORY_INACCESSIBLE',
        `Exclusion probe "${label}" failed: ${err?.message || String(err)}`
      );
    }
    const count = Array.isArray(snap?.docs) ? snap.docs.length : 0;
    queriesChecked.push(label);
    observedCounts[label] = count;
    if (count > 0) {
      throw new PurgeManifestError(
        'INVALID_EXCLUSION_PROOF',
        `Cannot exclude "${category}": probe "${label}" found ${count} matching resource(s).`
      );
    }
  };

  if (category === 'upload_sessions_and_zoom_import_jobs') {
    await probeBoundedZero(
      'uploadSessions:recordingId',
      db.collection('uploadSessions').where('recordingId', '==', recordingId).limit(1)
    );
    await probeBoundedZero(
      'zoom_import_jobs:recordingId',
      db.collection('zoom_import_jobs').where('recordingId', '==', recordingId).limit(1)
    );
  } else if (category === 'monitored_source_artifact_appearances_and_import_attempts') {
    await probeBoundedZero(
      'monitoredSourceArtifactAppearances:canonicalRecordingId',
      db.collection('monitoredSourceArtifactAppearances').where('canonicalRecordingId', '==', recordingId).limit(1)
    );
    await probeBoundedZero(
      'monitoredSourceArtifactAppearances:recordingId',
      db.collection('monitoredSourceArtifactAppearances').where('recordingId', '==', recordingId).limit(1)
    );
    await probeBoundedZero(
      'monitoredSourceImportAttempts:canonicalRecordingId',
      db.collection('monitoredSourceImportAttempts').where('canonicalRecordingId', '==', recordingId).limit(1)
    );
    await probeBoundedZero(
      'monitoredSourceImportAttempts:recordingId',
      db.collection('monitoredSourceImportAttempts').where('recordingId', '==', recordingId).limit(1)
    );
  } else if (category === 'meeting_sessions_indirect_links') {
    await probeBoundedZero(
      'meetingSessions:recordingId',
      db.collection('meetingSessions').where('recordingId', '==', recordingId).limit(1)
    );
    await probeBoundedZero(
      'meetingSessions:sourceRecordingId',
      db.collection('meetingSessions').where('sourceRecordingId', '==', recordingId).limit(1)
    );
  } else if (category === 'project_scoped_tasks_subcollections') {
    if (recData?.projectId && isNonEmptyString(recData.projectId)) {
      throw new PurgeManifestError(
        'INVALID_EXCLUSION_PROOF',
        `Cannot exclude "${category}": recording is associated with project "${recData.projectId}".`
      );
    }
    if (typeof db.collectionGroup !== 'function') {
      throw new PurgeManifestError(
        'RESOURCE_CATEGORY_INACCESSIBLE',
        `Cannot exclude "${category}": collectionGroup('tasks') is unavailable.`
      );
    }
    await probeBoundedZero(
      'tasks_group:sourceRecordingId',
      db.collectionGroup('tasks').where('sourceRecordingId', '==', recordingId).limit(1)
    );
    await probeBoundedZero(
      'tasks_group:recordingId',
      db.collectionGroup('tasks').where('recordingId', '==', recordingId).limit(1)
    );
  }

  return { queriesChecked, observedCounts };
}

export async function revalidateExclusionProofs(params: {
  db: any;
  tx?: any;
  manifest: DurablePurgeManifestRecord;
  recData: Partial<AudioToTextRecord> | null;
  expectedBaselineOverride?: readonly string[];
}): Promise<void> {
  const { db, tx, manifest, recData, expectedBaselineOverride } = params;
  verifyPersistedExclusionProofs(manifest, expectedBaselineOverride);
  const proofs = manifest.exclusionProofs ?? [];
  for (const proof of proofs) {
    await runExclusionProbesForCategory({
      db,
      tx,
      recordingId: manifest.recordingId,
      category: proof.category,
      recData,
    });
  }
}

/**
 * Reproducibly executes bounded Firestore zero-match probes for supported
 * unresolved categories and persists a cryptographically bound ExclusionProof
 * on the building manifest. Categories without reliable indexed probes
 * (such as `project_activities_unindexed_recording_refs`) fail closed.
 */
export async function verifyAndRecordUnresolvedCategoryExclusion(
  params: VerifyExclusionParams
): Promise<{ manifest: DurablePurgeManifestRecord; proof: PurgeManifestExclusionProof }> {
  const { db, manifestId, recordingId, category, actor } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeManifestError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }
  if (!isValidPurgeManifestId(manifestId)) {
    throw new PurgeManifestError('INVALID_MANIFEST_ID', 'Valid manifestId is required.');
  }
  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeManifestError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }
  if (!PROBEABLE_UNRESOLVED_CATEGORIES.has(category)) {
    throw new PurgeManifestError(
      'INVALID_EXCLUSION_PROOF',
      `Category "${category}" cannot be reliably verified absent and remains a mandatory eligibility blocker.`
    );
  }

  const nowIso = resolveNowIso(params.now);
  const manifestsCollName = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;
  const manifestSnapPre = await db.collection(manifestsCollName).doc(manifestId).get();
  if (!manifestSnapPre || !manifestSnapPre.exists) {
    throw new PurgeManifestError('MANIFEST_NOT_FOUND', `Purge manifest "${manifestId}" not found.`);
  }
  const preManifest =
    typeof manifestSnapPre.data === 'function' ? manifestSnapPre.data() : manifestSnapPre.data;
  if (!isValidPurgeManifestRecord(preManifest, cleanRecordingId)) {
    throw new PurgeManifestError('MALFORMED_MANIFEST', `Purge manifest "${manifestId}" is malformed.`);
  }
  if (preManifest.status !== 'building') {
    throw new PurgeManifestError('MANIFEST_IMMUTABLE', `Cannot add exclusion proof when manifest status is "${preManifest.status}".`);
  }

  assertManifestActorAuthorized({
    actor,
    organizationId: preManifest.organizationId,
    ownerUserId: preManifest.ownerUserId,
    authorizedMode: 'manual',
  });

  const recSnapPre = await db.collection(params.recordingsCollectionName || 'recordings').doc(cleanRecordingId).get();
  const recDataPre = recSnapPre?.exists
    ? (typeof recSnapPre.data === 'function' ? recSnapPre.data() : recSnapPre.data)
    : null;

  const { queriesChecked, observedCounts } = await runExclusionProbesForCategory({
    db,
    recordingId: cleanRecordingId,
    category,
    recData: recDataPre,
  });

  const baseProof = {
    category,
    recordingId: cleanRecordingId,
    lifecycleId: preManifest.lifecycleId,
    executionId: preManifest.executionId,
    executionGeneration: preManifest.executionGeneration,
    manifestId: preManifest.manifestId,
    verifiedBy: actor.uid.trim(),
    verifiedAt: nowIso,
    verificationMethod: 'firestore_zero_match_probe' as const,
    queriesChecked,
    observedCounts,
  };
  const proof: PurgeManifestExclusionProof = {
    ...baseProof,
    evidenceDigest: computeExclusionEvidenceDigest(baseProof),
  };

  const recRef = db.collection(params.recordingsCollectionName || 'recordings').doc(cleanRecordingId);
  const guardRef = db.collection(params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId);
  const execRef = db.collection(params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(cleanRecordingId);
  const holdRef = db.collection(params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION).doc(cleanRecordingId);
  const manifestRef = db.collection(manifestsCollName).doc(manifestId);

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, holdSnap, manifestSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(execRef),
      tx.get(holdRef),
      tx.get(manifestRef),
    ]);

    if (!manifestSnap || !manifestSnap.exists) {
      throw new PurgeManifestError('MANIFEST_NOT_FOUND', `Purge manifest "${manifestId}" not found.`);
    }
    const latest = typeof manifestSnap.data === 'function' ? manifestSnap.data() : manifestSnap.data;
    if (!isValidPurgeManifestRecord(latest, cleanRecordingId)) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Purge manifest "${manifestId}" is malformed.`);
    }
    if (latest.status !== 'building') {
      throw new PurgeManifestError('MANIFEST_IMMUTABLE', `Manifest "${manifestId}" is in "${latest.status}" state.`);
    }

    assertAuthoritativeContextForManifest({
      cleanRecordingId,
      expectedLifecycleId: latest.lifecycleId,
      expectedExecutionId: latest.executionId,
      expectedGeneration: latest.executionGeneration,
      actor,
      recSnap,
      guardSnap,
      execSnap,
      holdSnap,
    });

    const existingProofs: PurgeManifestExclusionProof[] = Array.isArray(latest.exclusionProofs)
      ? latest.exclusionProofs
      : [];
    const filteredProofs = existingProofs.filter((p) => p.category !== category);
    const nextProofs = [...filteredProofs, proof];
    const provenSet = new Set(nextProofs.map((p) => p.category));
    const nextUnresolved = resolveExpectedUnresolvedBaseline(params.unresolvedBaselineOverrideForTest).filter((c) => !provenSet.has(c));

    const nextManifest: DurablePurgeManifestRecord = {
      ...latest,
      exclusionProofs: nextProofs,
      unresolvedCategories: nextUnresolved,
      updatedAt: nowIso,
      generation: latest.generation + 1,
    };
    tx.set(manifestRef, nextManifest);
    return { manifest: nextManifest, proof };
  });
}

// ---------------------------------------------------------------------------
// Scalable Append Inventory Page (Bounded O(pageSize) entryKey locks)
// ---------------------------------------------------------------------------

export interface AppendManifestInventoryPageParams {
  db: any;
  manifestId: string;
  recordingId: string;
  category: PurgeManifestResourceCategory;
  pageId: string;
  pageIndex: number;
  entries: PurgeManifestEntry[];
  categoryCompleted?: boolean;
  cursor?: string | null;
  expectedManifestGeneration?: number;
  actor: RetentionActorContext;
  now?: Date | string | number;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

export interface AppendManifestInventoryPageResult {
  appended: boolean;
  idempotent: boolean;
  manifest: DurablePurgeManifestRecord;
  page: DurablePurgeManifestPage;
}

export async function appendManifestInventoryPage(
  params: AppendManifestInventoryPageParams
): Promise<AppendManifestInventoryPageResult> {
  const { db, manifestId, recordingId, category, pageId, pageIndex, entries, actor } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeManifestError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }
  if (!isValidPurgeManifestId(manifestId)) {
    throw new PurgeManifestError('INVALID_MANIFEST_ID', 'Valid manifestId is required.');
  }
  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeManifestError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }
  if (!SUPPORTED_MANIFEST_CATEGORIES.has(category)) {
    throw new PurgeManifestError('INVALID_CATEGORY', `Unsupported manifest category "${String(category)}".`);
  }
  if (!Number.isInteger(pageIndex) || pageIndex < 1) {
    throw new PurgeManifestError('MALFORMED_MANIFEST', 'pageIndex must be a positive integer.');
  }
  if (pageId !== formatManifestPageId(pageIndex)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `pageId "${pageId}" does not match expected canonical "${formatManifestPageId(pageIndex)}".`
    );
  }
  if (entries.length > MAX_MANIFEST_ENTRIES_PER_PAGE_DOC) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Page entry count ${entries.length} exceeds bounded max ${MAX_MANIFEST_ENTRIES_PER_PAGE_DOC}.`
    );
  }

  const sortedEntries = [...entries].sort((a, b) => a.entryKey.localeCompare(b.entryKey));
  const pageKeys = new Set<string>();
  for (const entry of sortedEntries) {
    if (!isValidPurgeManifestEntry(entry) || entry.category !== category) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Invalid manifest entry in category "${category}".`);
    }
    if (pageKeys.has(entry.entryKey)) {
      throw new PurgeManifestError(
        'DUPLICATE_INVENTORY_ENTRY',
        `Duplicate inventory entryKey "${entry.entryKey}" within page "${pageId}".`
      );
    }
    pageKeys.add(entry.entryKey);
  }

  const nowIso = resolveNowIso(params.now);
  const pageChecksum = computeManifestPageChecksum(sortedEntries);

  const recRef = db.collection(params.recordingsCollectionName || 'recordings').doc(cleanRecordingId);
  const guardRef = db.collection(params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId);
  const execRef = db.collection(params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(cleanRecordingId);
  const holdRef = db.collection(params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION).doc(cleanRecordingId);
  const manifestRef = db.collection(params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION).doc(manifestId);
  const pagesColl = manifestRef.collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION);
  const entryKeysColl = manifestRef.collection(RECORDING_PURGE_MANIFEST_ENTRY_KEYS_SUBCOLLECTION);
  const pageRef = pagesColl.doc(pageId);
  const entryKeyRefs = sortedEntries.map((entry) => ({
    entry,
    ref: entryKeysColl.doc(hashEntryKey(entry.entryKey)),
  }));

  return db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, holdSnap, manifestSnap, existingPageSnap, ...entryKeySnaps] =
      await Promise.all([
        tx.get(recRef),
        tx.get(guardRef),
        tx.get(execRef),
        tx.get(holdRef),
        tx.get(manifestRef),
        tx.get(pageRef),
        ...entryKeyRefs.map((item) => tx.get(item.ref)),
      ]);

    if (!manifestSnap || !manifestSnap.exists) {
      throw new PurgeManifestError('MANIFEST_NOT_FOUND', `Purge manifest "${manifestId}" not found.`);
    }
    const manifestData =
      typeof manifestSnap.data === 'function' ? manifestSnap.data() : manifestSnap.data;
    if (!isValidPurgeManifestRecord(manifestData, cleanRecordingId)) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Purge manifest "${manifestId}" is malformed.`);
    }
    if (manifestData.status === 'sealed') {
      throw new PurgeManifestError('MANIFEST_IMMUTABLE', `Purge manifest "${manifestId}" is sealed and immutable.`);
    }
    if (manifestData.status === 'sealing') {
      throw new PurgeManifestError(
        'MANIFEST_SEALING_IN_PROGRESS',
        `Purge manifest "${manifestId}" is currently fenced for sealing; append rejected.`
      );
    }
    if (manifestData.status === 'failed') {
      throw new PurgeManifestError('MANIFEST_FAILED', `Purge manifest "${manifestId}" is in failed state.`);
    }
    if (
      params.expectedManifestGeneration !== undefined &&
      manifestData.generation !== params.expectedManifestGeneration
    ) {
      throw new PurgeManifestError(
        'STALE_EXECUTION_GENERATION',
        `Expected manifest generation ${params.expectedManifestGeneration}, but current is ${manifestData.generation}.`
      );
    }
    if (!manifestData.requiredCategories.includes(category)) {
      throw new PurgeManifestError(
        'INVALID_CATEGORY',
        `Category "${category}" is not in manifest "${manifestId}" requiredCategories.`
      );
    }

    const { execData } = assertAuthoritativeContextForManifest({
      cleanRecordingId,
      expectedLifecycleId: manifestData.lifecycleId,
      expectedExecutionId: manifestData.executionId,
      expectedGeneration: manifestData.executionGeneration,
      actor,
      recSnap,
      guardSnap,
      execSnap,
      holdSnap,
    });

    for (const entry of sortedEntries) {
      if (entry.lifecycleId !== null && entry.lifecycleId !== execData.lifecycleId) {
        throw new PurgeManifestError(
          'LIFECYCLE_MISMATCH',
          `Entry "${entry.entryKey}" lifecycleId "${entry.lifecycleId}" disagrees with "${execData.lifecycleId}".`
        );
      }
      if (entry.organizationId !== null && entry.organizationId !== execData.organizationId) {
        throw new PurgeManifestError(
          'TENANT_MISMATCH',
          `Entry "${entry.entryKey}" organizationId "${entry.organizationId}" disagrees with "${execData.organizationId}".`
        );
      }
      if (!execData.organizationId && entry.ownerUserId !== null && entry.ownerUserId !== execData.ownerUserId) {
        throw new PurgeManifestError(
          'TENANT_MISMATCH',
          `Entry "${entry.entryKey}" ownerUserId "${entry.ownerUserId}" disagrees with "${execData.ownerUserId}".`
        );
      }
    }

    if (existingPageSnap && existingPageSnap.exists) {
      const existingPage =
        typeof existingPageSnap.data === 'function' ? existingPageSnap.data() : existingPageSnap.data;
      if (existingPage?.pageChecksum === pageChecksum && existingPage?.category === category) {
        return {
          appended: false,
          idempotent: true,
          manifest: manifestData,
          page: existingPage as DurablePurgeManifestPage,
        };
      }
      throw new PurgeManifestError(
        'DUPLICATE_INVENTORY_ENTRY',
        `Page "${pageId}" already exists on manifest "${manifestId}" with different contents.`
      );
    }

    if (pageIndex !== manifestData.pageCount + 1) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Expected contiguous next pageIndex ${manifestData.pageCount + 1}, got ${pageIndex}.`
      );
    }

    // Bounded O(pageSize) uniqueness check using entryKeys lock docs
    for (let i = 0; i < entryKeyRefs.length; i++) {
      const snap = entryKeySnaps[i];
      if (snap && snap.exists) {
        const lockData = typeof snap.data === 'function' ? snap.data() : snap.data;
        throw new PurgeManifestError(
          'DUPLICATE_INVENTORY_ENTRY',
          `Duplicate inventory entryKey "${entryKeyRefs[i].entry.entryKey}" already recorded in page "${lockData?.pageId ?? 'unknown'}".`
        );
      }
    }

    const prevCatState = manifestData.categoryStates[category] ?? {
      status: 'pending',
      cursor: null,
      count: 0,
      pageCount: 0,
    };
    if (prevCatState.status === 'completed') {
      throw new PurgeManifestError(
        'MANIFEST_IMMUTABLE',
        `Category "${category}" on manifest "${manifestId}" is already completed.`
      );
    }

    const nextCursor = params.categoryCompleted ? null : (params.cursor ?? null);
    if (!params.categoryCompleted && !isNonEmptyString(nextCursor)) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `In-progress category "${category}" must persist a non-empty cursor.`
      );
    }

    const newPage: DurablePurgeManifestPage = {
      manifestId,
      pageId,
      pageIndex,
      recordingId: cleanRecordingId,
      lifecycleId: execData.lifecycleId,
      category,
      entryCount: sortedEntries.length,
      entries: sortedEntries,
      pageChecksum,
      createdAt: nowIso,
    };

    const nextCatState: PurgeManifestCategoryState = {
      status: params.categoryCompleted ? 'completed' : 'in_progress',
      cursor: nextCursor,
      count: prevCatState.count + sortedEntries.length,
      pageCount: prevCatState.pageCount + 1,
    };

    const nextCategoryStates = {
      ...manifestData.categoryStates,
      [category]: nextCatState,
    };
    const nextCategoryCounts = {
      ...manifestData.categoryCounts,
      [category]: nextCatState.count,
    };
    const inspectedSet = new Set(manifestData.inspectedCategories);
    if (params.categoryCompleted) {
      inspectedSet.add(category);
    }
    const nextInspected = ([...inspectedSet] as PurgeManifestResourceCategory[]).sort();
    const allComplete = manifestData.requiredCategories.every(
      (cat) => nextCategoryStates[cat]?.status === 'completed'
    );

    const nextManifest: DurablePurgeManifestRecord = {
      ...manifestData,
      inspectedCategories: nextInspected,
      categoryStates: nextCategoryStates,
      categoryCounts: nextCategoryCounts,
      totalResourceCount: manifestData.totalResourceCount + sortedEntries.length,
      pageCount: manifestData.pageCount + 1,
      rollingPageSetHash: advanceRollingPageSetHash(
        manifestData.rollingPageSetHash,
        pageId,
        pageChecksum
      ),
      inventoryComplete: allComplete,
      updatedAt: nowIso,
      generation: manifestData.generation + 1,
    };

    tx.set(pageRef, newPage);
    for (const item of entryKeyRefs) {
      tx.set(item.ref, {
        entryKey: item.entry.entryKey,
        pageId,
        pageIndex,
        category,
        createdAt: nowIso,
      });
    }
    tx.set(manifestRef, nextManifest);

    return {
      appended: true,
      idempotent: false,
      manifest: nextManifest,
      page: newPage,
    };
  });
}

async function markPurgeManifestFailed(params: {
  db: any;
  manifestId: string;
  recordingId: string;
  expectedGeneration?: number;
  failureCode: string;
  failureMessage: string;
  now?: Date | string | number;
  purgeManifestsCollectionName?: string;
}): Promise<void> {
  const { db, manifestId, recordingId, expectedGeneration, failureCode, failureMessage } = params;
  if (!isValidPurgeManifestId(manifestId)) return;
  const nowIso = resolveNowIso(params.now);
  const manifestRef = db
    .collection(params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION)
    .doc(manifestId);
  try {
    await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(manifestRef);
      if (!snap || !snap.exists) return;
      const data = typeof snap.data === 'function' ? snap.data() : snap.data;
      if (!data || data.recordingId !== recordingId) return;
      if (data.status === 'sealed') return;
      if (expectedGeneration !== undefined && data.generation !== expectedGeneration) return;
      tx.set(manifestRef, {
        ...data,
        status: 'failed',
        sealingToken: null,
        inventoryComplete: false,
        purgeEligible: false,
        failureCode,
        failureMessage,
        failedAt: nowIso,
        updatedAt: nowIso,
        generation: (typeof data.generation === 'number' ? data.generation : 1) + 1,
      });
    });
  } catch {
    // Best-effort diagnostics; original error is still thrown
  }
}

async function releaseSealingFenceToBuilding(params: {
  db: any;
  manifestId: string;
  recordingId: string;
  sealingToken: string;
  expectedGeneration: number;
  now?: Date | string | number;
  purgeManifestsCollectionName?: string;
}): Promise<void> {
  const { db, manifestId, recordingId, sealingToken, expectedGeneration } = params;
  const nowIso = resolveNowIso(params.now);
  const manifestRef = db
    .collection(params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION)
    .doc(manifestId);
  try {
    await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(manifestRef);
      if (!snap || !snap.exists) return;
      const data = typeof snap.data === 'function' ? snap.data() : snap.data;
      if (!data || data.recordingId !== recordingId) return;
      if (data.status !== 'sealing' || data.sealingToken !== sealingToken || data.generation !== expectedGeneration) {
        return;
      }
      tx.set(manifestRef, {
        ...data,
        status: 'building',
        sealingToken: null,
        updatedAt: nowIso,
        generation: data.generation + 1,
      });
    });
  } catch {
    // Best-effort fence release
  }
}

export async function readAllManifestPages(
  db: any,
  manifestsCollectionName: string,
  manifestId: string
): Promise<DurablePurgeManifestPage[]> {
  const pagesColl = db
    .collection(manifestsCollectionName)
    .doc(manifestId)
    .collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION);

  if (typeof pagesColl.orderBy !== 'function' || typeof pagesColl.limit !== 'function') {
    throw new PurgeManifestError(
      'RESOURCE_CATEGORY_INACCESSIBLE',
      `Pages collection for manifest "${manifestId}" does not support bounded pagination.`
    );
  }

  const orderByTarget =
    typeof FieldPath?.documentId === 'function' ? FieldPath.documentId() : '__name__';
  const pages: DurablePurgeManifestPage[] = [];
  let lastDoc: any = null;
  while (true) {
    let q = pagesColl.orderBy(orderByTarget, 'asc').limit(DEFAULT_MANIFEST_PAGE_SIZE);
    if (lastDoc && typeof q.startAfter === 'function') {
      q = q.startAfter(lastDoc);
    }
    const snap = await q.get();
    const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
    if (docs.length === 0) break;
    for (const d of docs) {
      const data = typeof d.data === 'function' ? d.data() : d.data;
      pages.push(data as DurablePurgeManifestPage);
    }
    if (docs.length < DEFAULT_MANIFEST_PAGE_SIZE) break;
    lastDoc = docs[docs.length - 1];
  }
  return pages;
}

export interface VerifiedDurableManifestPagesResult {
  allEntries: PurgeManifestEntry[];
  recomputedCategoryCounts: Record<string, number>;
  pageDigests: PurgeManifestPageDigest[];
  computedRollingHash: string;
  computedChecksum: string;
}

/**
 * Verifies every durable page of a manifest, either from `preloadedPages`
 * (read atomically inside a Firestore transaction) or via bounded pagination.
 */
export async function verifyDurableManifestPagesAndChecksum(params: {
  db: any;
  manifest: DurablePurgeManifestRecord;
  preloadedPages?: DurablePurgeManifestPage[];
  expectedBaselineOverride?: readonly string[];
  purgeManifestsCollectionName?: string;
}): Promise<VerifiedDurableManifestPagesResult> {
  const { db, manifest, preloadedPages, expectedBaselineOverride } = params;
  const manifestsCollName = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;

  verifyPersistedExclusionProofs(manifest, expectedBaselineOverride);

  const inspectedSet = new Set(manifest.inspectedCategories);
  const requiredSet = new Set(manifest.requiredCategories);
  for (const reqCat of manifest.requiredCategories) {
    const catState = manifest.categoryStates[reqCat];
    if (!inspectedSet.has(reqCat) || !catState || catState.status !== 'completed' || catState.cursor !== null) {
      throw new PurgeManifestError(
        'MANIFEST_INCOMPLETE',
        `Manifest "${manifest.manifestId}" required category "${reqCat}" is not completed cleanly.`
      );
    }
  }

  const pages = preloadedPages ?? (await readAllManifestPages(db, manifestsCollName, manifest.manifestId));
  if (pages.length !== manifest.pageCount) {
    throw new PurgeManifestError(
      'MANIFEST_INCOMPLETE',
      `Manifest "${manifest.manifestId}" pageCount (${manifest.pageCount}) disagrees with persisted pages (${pages.length}).`
    );
  }

  const sortedPages = [...pages].sort((a, b) => (a?.pageIndex ?? 0) - (b?.pageIndex ?? 0));
  const allEntries: PurgeManifestEntry[] = [];
  const seenKeys = new Set<string>();
  const seenPageIds = new Set<string>();
  const recomputedCategoryCounts: Record<string, number> = {};
  const recomputedCategoryPageCounts: Record<string, number> = {};
  const pageDigests: PurgeManifestPageDigest[] = [];
  let computedRollingHash = computeInitialRollingPageSetHash(manifest.manifestId);

  for (const reqCat of manifest.requiredCategories) {
    recomputedCategoryCounts[reqCat] = 0;
    recomputedCategoryPageCounts[reqCat] = 0;
  }

  for (let i = 0; i < sortedPages.length; i++) {
    const page = sortedPages[i];
    const expectedIndex = i + 1;
    if (!isValidPurgeManifestPage(page, manifest.manifestId)) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Inventory page "${(page as any)?.pageId ?? 'unknown'}" on manifest "${manifest.manifestId}" is malformed.`
      );
    }
    if (page.pageIndex !== expectedIndex) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Non-contiguous or duplicate pageIndex ${page.pageIndex} (expected ${expectedIndex}) on manifest "${manifest.manifestId}".`
      );
    }
    if (seenPageIds.has(page.pageId)) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Duplicate pageId "${page.pageId}" on manifest "${manifest.manifestId}".`
      );
    }
    seenPageIds.add(page.pageId);

    if (!requiredSet.has(page.category)) {
      throw new PurgeManifestError(
        'INVALID_CATEGORY',
        `Page "${page.pageId}" category "${page.category}" is not in manifest requiredCategories.`
      );
    }
    if (page.recordingId !== manifest.recordingId || page.lifecycleId !== manifest.lifecycleId) {
      throw new PurgeManifestError(
        'LIFECYCLE_MISMATCH',
        `Inventory page "${page.pageId}" identity disagrees with manifest "${manifest.manifestId}".`
      );
    }

    const expectedPageChecksum = computeManifestPageChecksum(page.entries);
    if (page.pageChecksum !== expectedPageChecksum) {
      throw new PurgeManifestError(
        'CHECKSUM_MISMATCH',
        `Page "${page.pageId}" checksum mismatch on manifest "${manifest.manifestId}".`
      );
    }

    computedRollingHash = advanceRollingPageSetHash(computedRollingHash, page.pageId, page.pageChecksum);
    recomputedCategoryPageCounts[page.category] = (recomputedCategoryPageCounts[page.category] ?? 0) + 1;

    for (const entry of page.entries) {
      if (entry.category !== page.category) {
        throw new PurgeManifestError(
          'MALFORMED_MANIFEST',
          `Entry "${entry.entryKey}" category "${entry.category}" disagrees with page category "${page.category}".`
        );
      }
      if (seenKeys.has(entry.entryKey)) {
        throw new PurgeManifestError(
          'DUPLICATE_INVENTORY_ENTRY',
          `Duplicate entryKey "${entry.entryKey}" detected in manifest "${manifest.manifestId}".`
        );
      }
      seenKeys.add(entry.entryKey);
      allEntries.push(entry);
      recomputedCategoryCounts[entry.category] = (recomputedCategoryCounts[entry.category] ?? 0) + 1;
    }

    pageDigests.push({
      pageId: page.pageId,
      pageIndex: page.pageIndex,
      category: page.category,
      entryCount: page.entryCount,
      pageChecksum: page.pageChecksum,
    });
  }

  if (computedRollingHash !== manifest.rollingPageSetHash) {
    throw new PurgeManifestError(
      'CHECKSUM_MISMATCH',
      `Durable page set rolling hash mismatch on manifest "${manifest.manifestId}".`
    );
  }

  if (allEntries.length !== manifest.totalResourceCount) {
    throw new PurgeManifestError(
      'CHECKSUM_MISMATCH',
      `Total resource count (${manifest.totalResourceCount}) disagrees with aggregated entries (${allEntries.length}).`
    );
  }
  for (const reqCat of manifest.requiredCategories) {
    if ((manifest.categoryCounts[reqCat] ?? 0) !== (recomputedCategoryCounts[reqCat] ?? 0)) {
      throw new PurgeManifestError(
        'CHECKSUM_MISMATCH',
        `Category "${reqCat}" count (${manifest.categoryCounts[reqCat] ?? 0}) disagrees with aggregated count (${recomputedCategoryCounts[reqCat] ?? 0}).`
      );
    }
    const catState = manifest.categoryStates[reqCat];
    if (catState.count !== recomputedCategoryCounts[reqCat] || catState.pageCount !== recomputedCategoryPageCounts[reqCat]) {
      throw new PurgeManifestError(
        'CHECKSUM_MISMATCH',
        `Category "${reqCat}" state (count=${catState.count}, pages=${catState.pageCount}) disagrees with actual pages (count=${recomputedCategoryCounts[reqCat]}, pages=${recomputedCategoryPageCounts[reqCat]}).`
      );
    }
  }

  if (manifest.status === 'sealed' && Array.isArray(manifest.pageDigests)) {
    if (manifest.pageDigests.length !== pageDigests.length) {
      throw new PurgeManifestError(
        'CHECKSUM_MISMATCH',
        `Sealed pageDigests length (${manifest.pageDigests.length}) disagrees with persisted pages (${pageDigests.length}).`
      );
    }
    for (let i = 0; i < pageDigests.length; i++) {
      const expected = manifest.pageDigests[i];
      const actual = pageDigests[i];
      if (
        !expected ||
        expected.pageId !== actual.pageId ||
        expected.pageIndex !== actual.pageIndex ||
        expected.category !== actual.category ||
        expected.entryCount !== actual.entryCount ||
        expected.pageChecksum !== actual.pageChecksum
      ) {
        throw new PurgeManifestError(
          'CHECKSUM_MISMATCH',
          `Durable page "${actual.pageId}" disagrees with sealed pageDigests commitment.`
        );
      }
    }
  }

  const computedChecksum = computeManifestChecksum({
    manifestId: manifest.manifestId,
    recordingId: manifest.recordingId,
    lifecycleId: manifest.lifecycleId,
    executionId: manifest.executionId,
    executionGeneration: manifest.executionGeneration,
    ownerUserId: manifest.ownerUserId,
    organizationId: manifest.organizationId,
    requiredCategories: manifest.requiredCategories,
    categoryCounts: recomputedCategoryCounts,
    totalResourceCount: allEntries.length,
    entries: allEntries,
  });

  if (manifest.status === 'sealed' && manifest.checksum !== computedChecksum) {
    throw new PurgeManifestError(
      'CHECKSUM_MISMATCH',
      `Sealed manifest "${manifest.manifestId}" checksum mismatch detected against durable pages.`
    );
  }

  return { allEntries, recomputedCategoryCounts, pageDigests, computedRollingHash, computedChecksum };
}

export interface SealPurgeManifestParams {
  db: any;
  manifestId: string;
  recordingId: string;
  expectedLifecycleId?: string;
  expectedExecutionId?: string;
  expectedGeneration?: number;
  actor: RetentionActorContext;
  now?: Date | string | number;
  onBeforeFinalSealCommit?: () => Promise<void>;
  /** @internal Test-only baseline override, ignored unless ECHONOTE_TEST_ALLOW_SCOPED_EXCLUSION_BASELINE=1 */
  unresolvedBaselineOverrideForTest?: readonly string[];
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

export interface SealPurgeManifestResult {
  sealed: boolean;
  idempotent: boolean;
  manifest: DurablePurgeManifestRecord;
  manifestReference: PurgeManifestReference;
}

export async function sealPurgeManifest(
  params: SealPurgeManifestParams
): Promise<SealPurgeManifestResult> {
  const { db, manifestId, recordingId, expectedLifecycleId, expectedExecutionId, expectedGeneration, actor } = params;
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    throw new PurgeManifestError('TRANSACTION_UNAVAILABLE', 'Firestore database handle required.');
  }
  if (!isValidPurgeManifestId(manifestId)) {
    throw new PurgeManifestError('INVALID_MANIFEST_ID', 'Valid manifestId is required.');
  }
  const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
  if (!cleanRecordingId) {
    throw new PurgeManifestError('INVALID_RECORDING_ID', 'Valid recordingId is required.');
  }

  const nowIso = resolveNowIso(params.now);
  const manifestsCollName = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;

  const recRef = db.collection(params.recordingsCollectionName || 'recordings').doc(cleanRecordingId);
  const guardRef = db.collection(params.purgeGuardsCollectionName || RECORDING_PURGE_GUARDS_COLLECTION).doc(cleanRecordingId);
  const execRef = db.collection(params.purgeExecutionsCollectionName || RECORDING_PURGE_EXECUTIONS_COLLECTION).doc(cleanRecordingId);
  const holdRef = db.collection(params.legalHoldsCollectionName || RECORDING_LEGAL_HOLDS_COLLECTION).doc(cleanRecordingId);
  const manifestRef = db.collection(manifestsCollName).doc(manifestId);

  const sealingToken = crypto.randomUUID();

  // Phase 1: Acquire durable 'sealing' fence
  const fenceResult = await db.runTransaction(async (tx: any) => {
    const [recSnap, guardSnap, execSnap, holdSnap, manifestSnap] = await Promise.all([
      tx.get(recRef),
      tx.get(guardRef),
      tx.get(execRef),
      tx.get(holdRef),
      tx.get(manifestRef),
    ]);

    if (!manifestSnap || !manifestSnap.exists) {
      throw new PurgeManifestError('MANIFEST_NOT_FOUND', `Purge manifest "${manifestId}" not found.`);
    }
    const manifestData =
      typeof manifestSnap.data === 'function' ? manifestSnap.data() : manifestSnap.data;
    if (!isValidPurgeManifestRecord(manifestData, cleanRecordingId)) {
      throw new PurgeManifestError('MALFORMED_MANIFEST', `Purge manifest "${manifestId}" is malformed.`);
    }

    const { execData } = assertAuthoritativeContextForManifest({
      cleanRecordingId,
      expectedLifecycleId: expectedLifecycleId ?? manifestData.lifecycleId,
      expectedExecutionId: expectedExecutionId ?? manifestData.executionId,
      expectedGeneration: expectedGeneration ?? manifestData.executionGeneration,
      actor,
      recSnap,
      guardSnap,
      execSnap,
      holdSnap,
    });

    if (manifestData.lifecycleId !== execData.lifecycleId) {
      throw new PurgeManifestError(
        'LIFECYCLE_MISMATCH',
        `Manifest lifecycleId "${manifestData.lifecycleId}" disagrees with execution "${execData.lifecycleId}".`
      );
    }
    if (manifestData.executionId !== execData.executionId) {
      throw new PurgeManifestError(
        'INVALID_EXECUTION_ID',
        `Manifest executionId "${manifestData.executionId}" disagrees with "${execData.executionId}".`
      );
    }
    if (manifestData.executionGeneration !== execData.generation) {
      throw new PurgeManifestError(
        'STALE_EXECUTION_GENERATION',
        `Manifest executionGeneration ${manifestData.executionGeneration} disagrees with current execution generation ${execData.generation}.`
      );
    }
    if (manifestData.status === 'failed') {
      throw new PurgeManifestError(
        'MANIFEST_FAILED',
        `Cannot seal failed manifest "${manifestId}" (${manifestData.failureCode ?? 'UNKNOWN'}).`
      );
    }
    if (manifestData.pageCount > MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT) {
      throw new PurgeManifestError(
        'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
        `Cannot seal manifest "${manifestId}": pageCount (${manifestData.pageCount}) exceeds MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT (${MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT}) for atomic Firestore transaction verification.`
      );
    }
    if (manifestData.status === 'sealed') {
      return { alreadySealed: true, fencedManifest: manifestData as DurablePurgeManifestRecord };
    }
    if (manifestData.status === 'sealing') {
      throw new PurgeManifestError(
        'MANIFEST_SEALING_IN_PROGRESS',
        `Manifest "${manifestId}" is already fenced for sealing by another operation.`
      );
    }

    verifyPersistedExclusionProofs(manifestData, params.unresolvedBaselineOverrideForTest);

    const inspectedSet = new Set(manifestData.inspectedCategories);
    for (const reqCat of manifestData.requiredCategories) {
      const catState = manifestData.categoryStates[reqCat];
      if (!inspectedSet.has(reqCat) || !catState || catState.status !== 'completed' || catState.cursor !== null) {
        throw new PurgeManifestError(
          'MANIFEST_INCOMPLETE',
          `Cannot seal manifest "${manifestId}": required category "${reqCat}" is not completed.`
        );
      }
    }

    const fencedManifest: DurablePurgeManifestRecord = {
      ...manifestData,
      status: 'sealing',
      sealingToken,
      updatedAt: nowIso,
      generation: manifestData.generation + 1,
    };
    tx.set(manifestRef, fencedManifest);
    return { alreadySealed: false, fencedManifest };
  });

  if (fenceResult.alreadySealed) {
    await verifyDurableManifestPagesAndChecksum({
      db,
      manifest: fenceResult.fencedManifest,
      expectedBaselineOverride: params.unresolvedBaselineOverrideForTest,
      purgeManifestsCollectionName: manifestsCollName,
    });
    return {
      sealed: true,
      idempotent: true,
      manifest: fenceResult.fencedManifest,
      manifestReference: toPurgeManifestReference(fenceResult.fencedManifest),
    };
  }

  const fencedManifest = fenceResult.fencedManifest;

  try {
    const verified = await verifyDurableManifestPagesAndChecksum({
      db,
      manifest: fencedManifest,
      expectedBaselineOverride: params.unresolvedBaselineOverrideForTest,
      purgeManifestsCollectionName: manifestsCollName,
    });

    if (params.onBeforeFinalSealCommit) {
      await params.onBeforeFinalSealCommit();
    }

    // Bounded pre-scan of activeWriters subcollection (if supported by guardRef)
    const activeWritersCollRef =
      typeof guardRef.collection === 'function'
        ? guardRef.collection(RECORDING_PURGE_ACTIVE_WRITERS_SUBCOLLECTION)
        : null;
    const discoveredWriterRefs: any[] = [];
    if (activeWritersCollRef) {
      let writerCursor: string | null = null;
      while (true) {
        const wPage = await fetchBoundedCollectionPage({
          collectionRef: activeWritersCollRef,
          afterCursor: writerCursor,
          pageSize: 50,
        });
        for (const wDoc of wPage.docs) {
          discoveredWriterRefs.push(activeWritersCollRef.doc(wDoc.id));
        }
        if (discoveredWriterRefs.length > MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT) {
          throw new PurgeManifestError(
            'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
            `Cannot seal manifest "${manifestId}": activeWriters count exceeds MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT (${MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT}).`
          );
        }
        if (!wPage.hasMore) break;
        writerCursor = wPage.nextAfterCursor;
      }
    }

    return await db.runTransaction(async (tx: any) => {
      const pageRefs: any[] = [];
      if (
        fencedManifest.pageCount <= MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT &&
        typeof manifestRef.collection === 'function'
      ) {
        const pagesCollRef = manifestRef.collection(RECORDING_PURGE_MANIFEST_PAGES_SUBCOLLECTION);
        for (let idx = 1; idx <= fencedManifest.pageCount; idx++) {
          pageRefs.push(pagesCollRef.doc(formatManifestPageId(idx)));
        }
      }

      const [recSnap, guardSnap, execSnap, holdSnap, manifestSnap, ...restSnaps] = await Promise.all([
        tx.get(recRef),
        tx.get(guardRef),
        tx.get(execRef),
        tx.get(holdRef),
        tx.get(manifestRef),
        ...pageRefs.map((ref) => tx.get(ref)),
        ...discoveredWriterRefs.map((ref) => tx.get(ref)),
      ]);
      const pageSnaps = restSnaps.slice(0, pageRefs.length);
      const writerSnaps = restSnaps.slice(pageRefs.length);

      // In Firestore Admin SDK / Emulator / compliant mocks, execute a bounded transactional query
      // over activeWriters so any writer created concurrently after pre-scan is caught atomically.
      // Never silently fall back to a pre-scan snapshot if the transactional query fails.
      let txWriterDocs: unknown[] | null = null;
      if (activeWritersCollRef) {
        if (typeof activeWritersCollRef.limit !== 'function') {
          throw new PurgeManifestError(
            'RESOURCE_CATEGORY_INACCESSIBLE',
            `Cannot seal manifest "${manifestId}": activeWriters collection does not support bounded transactional query.`
          );
        }
        let querySnap: any;
        try {
          querySnap = await tx.get(
            activeWritersCollRef.limit(MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT + 1)
          );
        } catch (qErr: any) {
          if (qErr instanceof PurgeManifestError) throw qErr;
          throw new PurgeManifestError(
            'RESOURCE_CATEGORY_INACCESSIBLE',
            `Cannot seal manifest "${manifestId}": transactional activeWriters query failed (${qErr?.message || String(qErr)}).`
          );
        }
        if (!querySnap || !Array.isArray(querySnap.docs)) {
          throw new PurgeManifestError(
            'RESOURCE_CATEGORY_INACCESSIBLE',
            `Cannot seal manifest "${manifestId}": transactional activeWriters query returned invalid snapshot.`
          );
        }
        if (querySnap.docs.length > MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT) {
          throw new PurgeManifestError(
            'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
            `Cannot seal manifest "${manifestId}": activeWriters count exceeds MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT (${MAX_TRANSACTIONAL_ACTIVE_WRITER_VERIFY_COUNT}).`
          );
        }
        txWriterDocs = querySnap.docs.map((d: any) => (typeof d.data === 'function' ? d.data() : d.data));
      }

      const writersToVerify: unknown[] =
        txWriterDocs !== null
          ? txWriterDocs
          : writerSnaps
              .filter((s: any) => s && s.exists)
              .map((s: any) => (typeof s.data === 'function' ? s.data() : s.data));

      for (const wData of writersToVerify) {
        if (!isActiveWriterDrained(wData, cleanRecordingId)) {
          const wState = (wData as any)?.state ?? 'malformed';
          const wId = (wData as any)?.writerId ?? 'unknown';
          throw new PurgeManifestError(
            'ACTIVE_WRITERS_UNRESOLVED',
            `Cannot seal manifest "${manifestId}": active writer "${wId}" is unresolved or malformed (state="${String(wState)}").`
          );
        }
      }

      if (!manifestSnap || !manifestSnap.exists) {
        throw new PurgeManifestError('MANIFEST_NOT_FOUND', `Purge manifest "${manifestId}" not found.`);
      }
      const latestManifest =
        typeof manifestSnap.data === 'function' ? manifestSnap.data() : manifestSnap.data;
      if (!isValidPurgeManifestRecord(latestManifest, cleanRecordingId)) {
        throw new PurgeManifestError('MALFORMED_MANIFEST', `Purge manifest "${manifestId}" is malformed.`);
      }
      if (
        latestManifest.status !== 'sealing' ||
        latestManifest.sealingToken !== sealingToken ||
        latestManifest.generation !== fencedManifest.generation ||
        latestManifest.rollingPageSetHash !== verified.computedRollingHash
      ) {
        throw new PurgeManifestError(
          'MANIFEST_IMMUTABLE',
          `Manifest "${manifestId}" sealing fence or page-set commitment was lost or superseded during sealing.`
        );
      }
      if (latestManifest.pageCount > MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT) {
        throw new PurgeManifestError(
          'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
          `Cannot seal manifest "${manifestId}": pageCount (${latestManifest.pageCount}) exceeds MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT (${MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT}).`
        );
      }

      const { execData, recData } = assertAuthoritativeContextForManifest({
        cleanRecordingId,
        expectedLifecycleId: latestManifest.lifecycleId,
        expectedExecutionId: latestManifest.executionId,
        expectedGeneration: latestManifest.executionGeneration,
        actor,
        recSnap,
        guardSnap,
        execSnap,
        holdSnap,
      });

      // Re-verify pages atomically inside TX2 when <= MAX_TRANSACTIONAL_PAGE_VERIFY_COUNT
      let txVerified = verified;
      if (pageRefs.length > 0) {
        const preloadedPages = pageSnaps
          .filter((s: any) => s && s.exists)
          .map((s: any) => (typeof s.data === 'function' ? s.data() : s.data));
        txVerified = await verifyDurableManifestPagesAndChecksum({
          db,
          manifest: latestManifest,
          preloadedPages,
          expectedBaselineOverride: params.unresolvedBaselineOverrideForTest,
          purgeManifestsCollectionName: manifestsCollName,
        });
      }

      // Live transactional revalidation of all persisted exclusion proofs
      await revalidateExclusionProofs({
        db,
        tx,
        manifest: latestManifest,
        recData,
        expectedBaselineOverride: params.unresolvedBaselineOverrideForTest,
      });

      const unresolvedCount = latestManifest.unresolvedCategories?.length ?? 0;
      const purgeEligible = unresolvedCount === 0;

      const sealedManifest: DurablePurgeManifestRecord = {
        ...latestManifest,
        status: 'sealed',
        sealingToken: null,
        inventoryComplete: true,
        purgeEligible,
        pageDigests: txVerified.pageDigests,
        checksum: txVerified.computedChecksum,
        sealedAt: nowIso,
        sealedBy: actor.uid.trim(),
        updatedAt: nowIso,
        generation: latestManifest.generation + 1,
      };

      if (!isValidPurgeManifestRecord(sealedManifest, cleanRecordingId)) {
        throw new PurgeManifestError('MALFORMED_MANIFEST', `Sealed manifest "${manifestId}" failed validation.`);
      }

      const sealedRef = toPurgeManifestReference(sealedManifest);

      tx.set(manifestRef, sealedManifest);
      tx.set(execRef, {
        ...execData,
        manifest: sealedRef,
        updatedAt: nowIso,
      });

      return {
        sealed: true,
        idempotent: false,
        manifest: sealedManifest,
        manifestReference: sealedRef,
      };
    });
  } catch (err) {
    await releaseSealingFenceToBuilding({
      db,
      manifestId,
      recordingId: cleanRecordingId,
      sealingToken,
      expectedGeneration: fencedManifest.generation,
      now: params.now,
      purgeManifestsCollectionName: manifestsCollName,
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Genuinely Bounded Incremental Discovery (Compact O(1) Cursors)
// ---------------------------------------------------------------------------

function resolveRecordingStoragePath(record: Partial<AudioToTextRecord> | null): string | null {
  if (!record) return null;
  if (typeof (record as any).storagePath === 'string' && (record as any).storagePath.trim().length > 0) {
    return (record as any).storagePath.trim();
  }
  const url = (record as any).originalAudioUrl || (record as any).audioUrl;
  if (typeof url === 'string' && url.length > 0) {
    const match = url.match(/\/o\/([^?]+)/);
    if (match && match[1]) {
      return decodeURIComponent(match[1]);
    }
  }
  return null;
}

function validateAndClassifyResourceIdentity(params: {
  data: Record<string, any>;
  resourcePath: string;
  authoritativeRecordingId: string;
  authoritativeLifecycleId: string;
  authoritativeOwnerUserId: string;
  authoritativeOrgId: string | null;
  trustedParent: boolean;
}): {
  lifecycleId: string | null;
  lifecycleVerification: PurgeManifestLifecycleVerification;
  ownerUserId: string | null;
  organizationId: string | null;
} {
  const {
    data,
    resourcePath,
    authoritativeRecordingId,
    authoritativeLifecycleId,
    authoritativeOwnerUserId,
    authoritativeOrgId,
    trustedParent,
  } = params;

  const docOrgId =
    data.organizationId !== undefined || data.orgId !== undefined
      ? resolveRecordOrgId({
          id: data.id ?? resourcePath,
          organizationId: data.organizationId,
          orgId: data.orgId,
        })
      : null;

  if (data.organizationId !== undefined || data.orgId !== undefined) {
    if (docOrgId !== authoritativeOrgId) {
      throw new PurgeManifestError(
        'TENANT_MISMATCH',
        `Resource "${resourcePath}" organizationId "${docOrgId ?? 'null'}" disagrees with authoritative "${authoritativeOrgId ?? 'null'}".`
      );
    }
  }

  const docUserId = isNonEmptyString(data.userId) ? data.userId.trim() : null;
  if (!authoritativeOrgId && docUserId && docUserId !== authoritativeOwnerUserId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Resource "${resourcePath}" userId "${docUserId}" disagrees with authoritative "${authoritativeOwnerUserId}".`
    );
  }

  const rawLifecycle = data.recordingLifecycleId ?? data.lifecycleId ?? null;
  if (rawLifecycle !== null && rawLifecycle !== undefined && rawLifecycle !== '') {
    if (!isValidLifecycleId(rawLifecycle) || rawLifecycle.trim() !== authoritativeLifecycleId) {
      throw new PurgeManifestError(
        'LIFECYCLE_MISMATCH',
        `Resource "${resourcePath}" lifecycle "${String(rawLifecycle)}" disagrees with authoritative "${authoritativeLifecycleId}".`
      );
    }
    return {
      lifecycleId: authoritativeLifecycleId,
      lifecycleVerification: 'direct_match',
      ownerUserId: docUserId ?? authoritativeOwnerUserId,
      organizationId: docOrgId ?? authoritativeOrgId,
    };
  }

  if (trustedParent) {
    if (isNonEmptyString(data.recordingId) && data.recordingId.trim() !== authoritativeRecordingId) {
      throw new PurgeManifestError(
        'LIFECYCLE_MISMATCH',
        `Subcollection resource "${resourcePath}" recordingId "${data.recordingId}" disagrees with "${authoritativeRecordingId}".`
      );
    }
    return {
      lifecycleId: null,
      lifecycleVerification: 'trusted_parent_recording',
      ownerUserId: docUserId ?? authoritativeOwnerUserId,
      organizationId: docOrgId ?? authoritativeOrgId,
    };
  }

  const hasRecordingMatch =
    data.recordingId === authoritativeRecordingId ||
    data.canonicalRecordingId === authoritativeRecordingId ||
    data.meetingId === authoritativeRecordingId ||
    resourcePath.endsWith(`/${authoritativeRecordingId}`);
  const hasOwnershipEvidence = Boolean(docUserId || data.organizationId !== undefined || data.orgId !== undefined);

  if (!hasRecordingMatch || !hasOwnershipEvidence) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Legacy resource "${resourcePath}" lacks sufficient ownership/recording evidence for safe verification.`
    );
  }

  return {
    lifecycleId: null,
    lifecycleVerification: 'trusted_parent_recording',
    ownerUserId: docUserId ?? authoritativeOwnerUserId,
    organizationId: docOrgId ?? authoritativeOrgId,
  };
}

async function fetchBoundedCollectionPage(params: {
  collectionRef: any;
  whereField?: string;
  whereValue?: string;
  afterCursor: string | null;
  pageSize: number;
  dbForDocCursor?: any;
}): Promise<{
  docs: Array<{ id: string; path: string; data: Record<string, any> }>;
  nextAfterCursor: string | null;
  hasMore: boolean;
}> {
  const { collectionRef, whereField, whereValue, afterCursor, pageSize, dbForDocCursor } = params;
  if (
    !collectionRef ||
    typeof collectionRef.orderBy !== 'function' ||
    typeof collectionRef.limit !== 'function'
  ) {
    throw new PurgeManifestError(
      'RESOURCE_CATEGORY_INACCESSIBLE',
      `Collection or query "${collectionRef?.path ?? 'unknown'}" does not support bounded ordered pagination.`
    );
  }

  const orderByTarget =
    typeof FieldPath?.documentId === 'function' ? FieldPath.documentId() : '__name__';
  let q = whereField ? collectionRef.where(whereField, '==', whereValue) : collectionRef;
  q = q.orderBy(orderByTarget, 'asc');
  if (afterCursor && typeof q.startAfter === 'function') {
    if (dbForDocCursor && typeof dbForDocCursor.doc === 'function' && afterCursor.includes('/')) {
      const cursorSnap = await dbForDocCursor.doc(afterCursor).get();
      q = q.startAfter(cursorSnap);
    } else {
      q = q.startAfter(afterCursor);
    }
  }
  q = q.limit(pageSize + 1);

  let snap: any;
  try {
    snap = await q.get();
  } catch (err: any) {
    throw new PurgeManifestError(
      'RESOURCE_CATEGORY_INACCESSIBLE',
      `Bounded query failed: ${err?.message || String(err)}`
    );
  }

  const rawDocs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
  const hasMore = rawDocs.length > pageSize;
  const pageDocs = hasMore ? rawDocs.slice(0, pageSize) : rawDocs;
  const docs = pageDocs.map((doc) => {
    const data = typeof doc.data === 'function' ? doc.data() : doc.data;
    const id = doc.id || data?.id;
    const path = doc.ref?.path || `${collectionRef.path}/${id}`;
    return { id, path, data: data ?? {} };
  });
  const last = docs.length > 0 ? docs[docs.length - 1] : null;
  const nextAfterCursor = hasMore && last ? (dbForDocCursor ? last.path : last.id) : null;
  return { docs, nextAfterCursor, hasMore };
}

/**
 * Compact O(1) cursor — never embeds growing arrays (no seenIds, sourceIds, or parentIds).
 */
interface CompactCursor {
  phase: number;
  docCursor: string | null;
  parentCursor?: string | null;
  childCursor?: string | null;
  assocIndex?: number;
  prefixIndex?: number;
  pageToken?: string | null;
  stepCount?: number;
}

function encodeCursor(c: CompactCursor): string {
  return JSON.stringify(c);
}

function decodeCursor(raw: string | null): CompactCursor {
  if (!raw) return { phase: 0, docCursor: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.phase !== 'number') {
      throw new Error('Missing phase');
    }
    return parsed as CompactCursor;
  } catch {
    throw new PurgeManifestError('INVALID_CURSOR', `Malformed pagination cursor "${raw}".`);
  }
}

async function filterOutAlreadyRecordedEntries(
  db: any,
  manifestsCollName: string,
  manifestId: string,
  entries: PurgeManifestEntry[]
): Promise<PurgeManifestEntry[]> {
  if (entries.length === 0) return entries;
  const entryKeysColl = db
    .collection(manifestsCollName)
    .doc(manifestId)
    .collection(RECORDING_PURGE_MANIFEST_ENTRY_KEYS_SUBCOLLECTION);
  const snaps = await Promise.all(
    entries.map((e) => entryKeysColl.doc(hashEntryKey(e.entryKey)).get())
  );
  return entries.filter((_, idx) => !snaps[idx]?.exists);
}

function makeEntryBuilder(params: {
  category: PurgeManifestResourceCategory;
  recordingId: string;
  lifecycleId: string;
  ownerUserId: string;
  organizationId: string | null;
}) {
  return (opts: {
    collectionOrBucket: string;
    resourceId: string;
    resourcePath: string;
    action: 'delete' | 'redact_and_detach' | 'preserve';
    data: Record<string, any>;
    trustedParent: boolean;
    metadata?: Record<string, string | number | boolean | null>;
    preservationEvidence?: PurgeManifestPreservationEvidence | null;
    skipLegacyMatchCheck?: boolean;
  }): PurgeManifestEntry => {
    const identity = opts.skipLegacyMatchCheck
      ? {
          lifecycleId: isValidLifecycleId(opts.data.recordingLifecycleId ?? opts.data.lifecycleId)
            ? String(opts.data.recordingLifecycleId ?? opts.data.lifecycleId).trim()
            : null,
          lifecycleVerification: (
            isValidLifecycleId(opts.data.recordingLifecycleId ?? opts.data.lifecycleId)
              ? 'direct_match'
              : 'trusted_parent_recording'
          ) as PurgeManifestLifecycleVerification,
          ownerUserId: isNonEmptyString(opts.data.userId)
            ? opts.data.userId.trim()
            : params.ownerUserId,
          organizationId:
            opts.data.organizationId !== undefined
              ? ((opts.data.organizationId as string | null) ?? null)
              : params.organizationId,
        }
      : validateAndClassifyResourceIdentity({
          data: opts.data,
          resourcePath: opts.resourcePath,
          authoritativeRecordingId: params.recordingId,
          authoritativeLifecycleId: params.lifecycleId,
          authoritativeOwnerUserId: params.ownerUserId,
          authoritativeOrgId: params.organizationId,
          trustedParent: opts.trustedParent,
        });
    return {
      entryKey: `${params.category}:firestore:${opts.resourcePath}`,
      category: params.category,
      storageSystem: 'firestore',
      collectionOrBucket: opts.collectionOrBucket,
      resourceId: opts.resourceId,
      resourcePath: opts.resourcePath,
      action: opts.action,
      lifecycleId: identity.lifecycleId,
      lifecycleVerification: identity.lifecycleVerification,
      ownerUserId: identity.ownerUserId,
      organizationId: identity.organizationId,
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
      ...(opts.preservationEvidence ? { preservationEvidence: opts.preservationEvidence } : {}),
    };
  };
}

function extractSourceIdsFromRecording(recData: Partial<AudioToTextRecord> | null): string[] {
  const ids = new Set<string>();
  const provSourceId = (recData as any)?.sourceProvenance?.sourceId;
  if (isNonEmptyString(provSourceId)) ids.add(provSourceId.trim());
  const associations = (recData as any)?.sourceAssociations;
  if (Array.isArray(associations)) {
    for (const assoc of associations) {
      if (typeof assoc === 'string' && assoc.trim().length > 0) {
        ids.add(assoc.trim());
      } else if (assoc && typeof assoc === 'object') {
        const sId = assoc.sourceId ?? assoc.monitoredSourceId ?? assoc.id;
        if (isNonEmptyString(sId)) ids.add(sId.trim());
      }
    }
  }
  return [...ids].sort();
}

function validateStorageObjectBelongsToRecording(params: {
  objectPath: string;
  recordingId: string;
  ownerUserId: string;
  organizationId: string | null;
}): void {
  const { objectPath, recordingId, ownerUserId, organizationId } = params;
  const classified = classifyCanonicalStoragePath(objectPath);
  if (!classified) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Storage object "${objectPath}" does not match any canonical EchoNote recording storage layout.`
    );
  }
  if (classified.recordingId !== recordingId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Storage object "${objectPath}" belongs to recording "${classified.recordingId}", not "${recordingId}".`
    );
  }
  if (classified.type === 'organization' && classified.organizationId !== organizationId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Storage object "${objectPath}" belongs to organization "${classified.organizationId}", not "${organizationId ?? 'null'}".`
    );
  }
  if (classified.type === 'user' && !organizationId && classified.userId !== ownerUserId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Storage object "${objectPath}" belongs to user "${classified.userId}", not "${ownerUserId}".`
    );
  }
}

function validateProvenanceRecordIdentity(params: {
  data: Record<string, any>;
  resourcePath: string;
  kind: 'meeting_session' | 'meeting_provenance_manifest';
  authoritativeRecordingId: string;
  authoritativeLifecycleId: string;
  authoritativeOwnerUserId: string;
  authoritativeOrgId: string | null;
}): void {
  const {
    data,
    resourcePath,
    kind,
    authoritativeRecordingId,
    authoritativeLifecycleId,
    authoritativeOwnerUserId,
    authoritativeOrgId,
  } = params;

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new PurgeManifestError('MALFORMED_MANIFEST', `Provenance resource "${resourcePath}" is malformed.`);
  }

  const extractOptionalTenantString = (
    fieldName: 'organizationId' | 'orgId' | 'userId',
    rawVal: unknown
  ): string | null => {
    if (rawVal === undefined || rawVal === null) return null;
    if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Resource "${resourcePath}" has malformed or empty ${fieldName}.`
      );
    }
    return rawVal.trim();
  };

  const rawOrganizationId = extractOptionalTenantString('organizationId', data.organizationId);
  const rawOrgId = extractOptionalTenantString('orgId', data.orgId);

  if (rawOrganizationId !== null && rawOrgId !== null && rawOrganizationId !== rawOrgId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Resource "${resourcePath}" has conflicting organizationId "${rawOrganizationId}" and orgId "${rawOrgId}".`
    );
  }

  const docOrgId = rawOrganizationId ?? rawOrgId;
  const docUserId = extractOptionalTenantString('userId', data.userId);

  if (authoritativeOrgId !== null) {
    if (docOrgId !== null) {
      if (docOrgId !== authoritativeOrgId) {
        throw new PurgeManifestError(
          'TENANT_MISMATCH',
          `Resource "${resourcePath}" organizationId "${docOrgId}" disagrees with authoritative "${authoritativeOrgId}".`
        );
      }
    } else if (kind === 'meeting_provenance_manifest') {
      // Legacy exception scoped strictly to meeting_provenance_manifest:
      // MeetingProvenanceManifest v1.0 (types.ts) omits organizationId/userId,
      // zoomWebhookSecurity.ts sets organizationId: null for multi-org hosts, and
      // meetingAssociationRoutes.ts backfills organizationId on meetingSessions
      // but never on meetingProvenanceManifests.
      // Permitted ONLY when userId is present and matches authoritativeOwnerUserId.
      if (docUserId === null || docUserId !== authoritativeOwnerUserId) {
        throw new PurgeManifestError(
          'TENANT_MISMATCH',
          `Provenance manifest "${resourcePath}" is missing organizationId/orgId and lacks matching owner userId for org "${authoritativeOrgId}".`
        );
      }
    } else {
      // meeting_session: MeetingSessionRecord includes organizationId and
      // meetingAssociationRoutes.ts backfills it on project association.
      // Do not inherit the provenance-manifest legacy exception; fail closed.
      throw new PurgeManifestError(
        'TENANT_MISMATCH',
        `Meeting session "${resourcePath}" is missing organizationId/orgId for org "${authoritativeOrgId}".`
      );
    }
  } else {
    if (docOrgId !== null) {
      throw new PurgeManifestError(
        'TENANT_MISMATCH',
        `Resource "${resourcePath}" organizationId "${docOrgId}" disagrees with personal recording.`
      );
    }
    if (docUserId === null || docUserId !== authoritativeOwnerUserId) {
      throw new PurgeManifestError(
        'TENANT_MISMATCH',
        `Resource "${resourcePath}" userId "${docUserId ?? 'null'}" disagrees with authoritative "${authoritativeOwnerUserId}".`
      );
    }
  }

  const validateLifecycleField = (fieldName: 'recordingLifecycleId' | 'lifecycleId', rawVal: unknown) => {
    if (rawVal === undefined || rawVal === null) return;
    if (!isValidLifecycleId(rawVal)) {
      throw new PurgeManifestError(
        'LIFECYCLE_MISMATCH',
        `Resource "${resourcePath}" has malformed ${fieldName} "${String(rawVal)}".`
      );
    }
    if (rawVal.trim() !== authoritativeLifecycleId) {
      throw new PurgeManifestError(
        'LIFECYCLE_MISMATCH',
        `Resource "${resourcePath}" ${fieldName} "${rawVal.trim()}" disagrees with authoritative "${authoritativeLifecycleId}".`
      );
    }
  };
  validateLifecycleField('recordingLifecycleId', data.recordingLifecycleId);
  validateLifecycleField('lifecycleId', data.lifecycleId);

  if (isNonEmptyString(data.recordingId) && data.recordingId.trim() !== authoritativeRecordingId) {
    throw new PurgeManifestError(
      'LIFECYCLE_MISMATCH',
      `Resource "${resourcePath}" recordingId "${data.recordingId.trim()}" disagrees with authoritative "${authoritativeRecordingId}".`
    );
  }

  if (
    kind === 'meeting_session' &&
    !isNonEmptyString(data.recordingId) &&
    isNonEmptyString(data.sourceRecordingId) &&
    data.sourceRecordingId.trim() !== authoritativeRecordingId
  ) {
    throw new PurgeManifestError(
      'LIFECYCLE_MISMATCH',
      `Meeting session "${resourcePath}" sourceRecordingId "${data.sourceRecordingId.trim()}" disagrees with authoritative "${authoritativeRecordingId}".`
    );
  }
}

function validateTranscriptionReservationRecord(params: {
  data: Record<string, any>;
  docId: string;
  authoritativeOwnerUserId: string;
}): void {
  const { data, docId, authoritativeOwnerUserId } = params;
  const resourcePath = `transcription_reservations/${docId}`;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new PurgeManifestError('MALFORMED_MANIFEST', `Reservation "${resourcePath}" is malformed.`);
  }
  if (!isNonEmptyString(data.reservationId) || data.reservationId.trim() !== docId) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" reservationId "${String(data.reservationId)}" does not match document ID.`
    );
  }
  if (!isNonEmptyString(data.operationId)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" is missing valid operationId.`
    );
  }
  if (!isNonEmptyString(data.userId)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" is missing valid userId.`
    );
  }
  if (!isNonEmptyString(data.contentHash)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" is missing valid contentHash.`
    );
  }
  const expectedKey = deriveReservationKey(data.userId, data.contentHash);
  if (data.reservationId.trim() !== expectedKey) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" reservationId does not match derived key "${expectedKey}".`
    );
  }
  if (data.userId.trim() !== authoritativeOwnerUserId) {
    throw new PurgeManifestError(
      'TENANT_MISMATCH',
      `Reservation "${resourcePath}" userId "${data.userId.trim()}" disagrees with authoritative owner "${authoritativeOwnerUserId}".`
    );
  }
  if (data.status !== 'in_flight' && data.status !== 'completed' && data.status !== 'failed') {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" has invalid status "${String(data.status)}".`
    );
  }
  if (typeof data.createdAt !== 'number' || !Number.isFinite(data.createdAt)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" has invalid createdAt.`
    );
  }
  if (typeof data.leaseExpiresAt !== 'number' || !Number.isFinite(data.leaseExpiresAt)) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" has invalid leaseExpiresAt.`
    );
  }
  if (data.completedAt !== undefined && (typeof data.completedAt !== 'number' || !Number.isFinite(data.completedAt))) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" has invalid completedAt.`
    );
  }
  if (data.failedAt !== undefined && (typeof data.failedAt !== 'number' || !Number.isFinite(data.failedAt))) {
    throw new PurgeManifestError(
      'MALFORMED_MANIFEST',
      `Reservation "${resourcePath}" has invalid failedAt.`
    );
  }
  if (data.metadata !== undefined && data.metadata !== null) {
    if (typeof data.metadata !== 'object' || Array.isArray(data.metadata)) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Reservation "${resourcePath}" has malformed metadata.`
      );
    }
    if (
      data.metadata.recordingId !== undefined &&
      data.metadata.recordingId !== null &&
      typeof data.metadata.recordingId !== 'string'
    ) {
      throw new PurgeManifestError(
        'MALFORMED_MANIFEST',
        `Reservation "${resourcePath}" has non-string metadata.recordingId.`
      );
    }
  }
}

async function discoverCategoryNextPage(params: {
  db: any;
  bucket?: any;
  manifestsCollName: string;
  manifestId: string;
  category: PurgeManifestResourceCategory;
  recordingId: string;
  lifecycleId: string;
  ownerUserId: string;
  organizationId: string | null;
  recData: Partial<AudioToTextRecord> | null;
  cursor: string | null;
  pageSize: number;
  requireGcsGeneration?: boolean;
  maxPagesPerCategory?: number;
}): Promise<{
  entries: PurgeManifestEntry[];
  nextCursor: string | null;
  completed: boolean;
}> {
  const {
    db,
    bucket,
    manifestsCollName,
    manifestId,
    category,
    recordingId,
    lifecycleId,
    ownerUserId,
    organizationId,
    recData,
    cursor,
    pageSize,
    requireGcsGeneration,
  } = params;
  const parsed = decodeCursor(cursor);
  const buildEntry = makeEntryBuilder({ category, recordingId, lifecycleId, ownerUserId, organizationId });
  const recRef = db.collection('recordings').doc(recordingId);

  switch (category) {
    case 'recording_metadata': {
      const snap = await recRef.get();
      const entries: PurgeManifestEntry[] = [];
      if (snap && snap.exists) {
        const data = typeof snap.data === 'function' ? snap.data() : snap.data;
        entries.push(
          buildEntry({
            collectionOrBucket: 'recordings',
            resourceId: recordingId,
            resourcePath: `recordings/${recordingId}`,
            action: 'delete',
            data: data ?? {},
            trustedParent: true,
          })
        );
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'transcript_versions': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: recRef.collection('transcriptVersions'),
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const entries = page.docs.map((v) =>
        buildEntry({
          collectionOrBucket: 'transcriptVersions',
          resourceId: v.id,
          resourcePath: `recordings/${recordingId}/transcriptVersions/${v.id}`,
          action: 'delete',
          data: v.data,
          trustedParent: true,
        })
      );
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'staged_attempts': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: recRef.collection('stagedAttempts'),
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const entries = page.docs.map((a) =>
        buildEntry({
          collectionOrBucket: 'stagedAttempts',
          resourceId: a.id,
          resourcePath: `recordings/${recordingId}/stagedAttempts/${a.id}`,
          action: 'delete',
          data: a.data,
          trustedParent: true,
        })
      );
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'transcript_version_chunks':
    case 'staged_attempt_chunks': {
      // Bounded 1-parent-at-a-time streaming traversal: never materializes all parent IDs
      const parentSub = category === 'transcript_version_chunks' ? 'transcriptVersions' : 'stagedAttempts';
      let currentParentId: string | null = null;
      let childCursor: string | null = parsed.childCursor ?? null;

      if (parsed.parentCursor && childCursor !== null) {
        currentParentId = parsed.parentCursor;
      } else {
        const nextParentPage = await fetchBoundedCollectionPage({
          collectionRef: recRef.collection(parentSub),
          afterCursor: parsed.parentCursor ?? null,
          pageSize: 1,
        });
        if (nextParentPage.docs.length === 0) {
          return { entries: [], nextCursor: null, completed: true };
        }
        const p = nextParentPage.docs[0];
        validateAndClassifyResourceIdentity({
          data: p.data,
          resourcePath: `recordings/${recordingId}/${parentSub}/${p.id}`,
          authoritativeRecordingId: recordingId,
          authoritativeLifecycleId: lifecycleId,
          authoritativeOwnerUserId: ownerUserId,
          authoritativeOrgId: organizationId,
          trustedParent: true,
        });
        currentParentId = p.id;
        childCursor = null;
      }

      const cPage = await fetchBoundedCollectionPage({
        collectionRef: recRef.collection(parentSub).doc(currentParentId).collection('chunks'),
        afterCursor: childCursor,
        pageSize,
      });
      const entries = cPage.docs.map((c) =>
        buildEntry({
          collectionOrBucket: 'chunks',
          resourceId: `${currentParentId}/${c.id}`,
          resourcePath: `recordings/${recordingId}/${parentSub}/${currentParentId}/chunks/${c.id}`,
          action: 'delete',
          data: c.data,
          trustedParent: true,
        })
      );

      if (cPage.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({
            phase: 0,
            docCursor: null,
            parentCursor: currentParentId,
            childCursor: cPage.nextAfterCursor,
          }),
          completed: false,
        };
      }

      // Check if another parent exists (bounded limit(1))
      const peekNextParent = await fetchBoundedCollectionPage({
        collectionRef: recRef.collection(parentSub),
        afterCursor: currentParentId,
        pageSize: 1,
      });
      const hasNextParent = peekNextParent.docs.length > 0;
      return {
        entries,
        nextCursor: hasNextParent
          ? encodeCursor({ phase: 0, docCursor: null, parentCursor: currentParentId, childCursor: null })
          : null,
        completed: !hasNextParent,
      };
    }

    case 'transcriptions': {
      if (parsed.phase === 0) {
        const entries: PurgeManifestEntry[] = [];
        const directSnap = await db.collection('transcriptions').doc(recordingId).get();
        if (directSnap && directSnap.exists) {
          const data = typeof directSnap.data === 'function' ? directSnap.data() : directSnap.data;
          entries.push(
            buildEntry({
              collectionOrBucket: 'transcriptions',
              resourceId: recordingId,
              resourcePath: `transcriptions/${recordingId}`,
              action: isIndependentTtsRecord({ id: recordingId, ...(data ?? {}) }) ? 'preserve' : 'delete',
              data: data ?? {},
              trustedParent: false,
            })
          );
        }
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null }),
          completed: false,
        };
      }

      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('transcriptions'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const rawEntries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'transcriptions',
          resourceId: d.id,
          resourcePath: `transcriptions/${d.id}`,
          action: isIndependentTtsRecord({ id: d.id, ...d.data }) ? 'preserve' : 'delete',
          data: d.data,
          trustedParent: false,
        })
      );
      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 1, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'comments': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('comments'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const entries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'comments',
          resourceId: d.id,
          resourcePath: `comments/${d.id}`,
          action: 'redact_and_detach',
          data: d.data,
          trustedParent: false,
        })
      );
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'decision_history': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('decisionHistory'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const entries = page.docs.map((d) => {
        const preserve = d.data.preserveBusinessRecord === true || Boolean(d.data.projectId);
        return buildEntry({
          collectionOrBucket: 'decisionHistory',
          resourceId: d.id,
          resourcePath: `decisionHistory/${d.id}`,
          action: preserve ? 'redact_and_detach' : 'delete',
          data: d.data,
          trustedParent: false,
        });
      });
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'ingestion_jobs': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('ingestionJobs'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const entries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'ingestionJobs',
          resourceId: d.id,
          resourcePath: `ingestionJobs/${d.id}`,
          action: 'delete',
          data: d.data,
          trustedParent: false,
        })
      );
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'monitored_source_discoveries': {
      const field = parsed.phase === 0 ? 'canonicalRecordingId' : 'recordingId';
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('monitoredSourceDiscoveries'),
        whereField: field,
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const rawEntries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'monitoredSourceDiscoveries',
          resourceId: d.id,
          resourcePath: `monitoredSourceDiscoveries/${d.id}`,
          action: 'redact_and_detach',
          data: d.data,
          trustedParent: false,
        })
      );
      const entries =
        parsed.phase === 1
          ? await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries)
          : rawEntries;

      if (page.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: parsed.phase, docCursor: page.nextAfterCursor }),
          completed: false,
        };
      }
      if (parsed.phase === 0) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null }),
          completed: false,
        };
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'source_intelligence_contributions': {
      // Phase 0: bounded pagination over root sourceIntelligenceContributions + canonical subcollection read
      // Phase 1: bounded slice over recording's sourceProvenance / sourceAssociations
      // Phase 2: bounded pagination over monitoredSourceDiscoveries (canonicalRecordingId) -> canonical subcollection
      // Phase 3: bounded pagination over monitoredSourceDiscoveries (recordingId) -> canonical subcollection
      // Phase 4: bounded pagination over collectionGroup('contributions')
      const readCanonicalSubContribution = async (srcId: string): Promise<PurgeManifestEntry | null> => {
        const subSnap = await db
          .collection('monitoredSources')
          .doc(srcId)
          .collection('contributions')
          .doc(recordingId)
          .get();
        if (!subSnap || !subSnap.exists) return null;
        const sData = typeof subSnap.data === 'function' ? subSnap.data() : subSnap.data;
        return buildEntry({
          collectionOrBucket: 'contributions',
          resourceId: `${srcId}/${recordingId}`,
          resourcePath: `monitoredSources/${srcId}/contributions/${recordingId}`,
          action: 'delete',
          data: sData ?? {},
          trustedParent: false,
        });
      };

      if (parsed.phase === 0) {
        const page = await fetchBoundedCollectionPage({
          collectionRef: db.collection('sourceIntelligenceContributions'),
          whereField: 'recordingId',
          whereValue: recordingId,
          afterCursor: parsed.docCursor,
          pageSize,
        });
        const candidates: PurgeManifestEntry[] = [];
        for (const d of page.docs) {
          candidates.push(
            buildEntry({
              collectionOrBucket: 'sourceIntelligenceContributions',
              resourceId: d.id,
              resourcePath: `sourceIntelligenceContributions/${d.id}`,
              action: 'delete',
              data: d.data,
              trustedParent: false,
            })
          );
          if (isNonEmptyString(d.data.sourceId)) {
            const sub = await readCanonicalSubContribution(d.data.sourceId.trim());
            if (sub) candidates.push(sub);
          }
        }
        const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, candidates);
        return {
          entries,
          nextCursor: page.hasMore
            ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor })
            : encodeCursor({ phase: 1, docCursor: null, assocIndex: 0 }),
          completed: false,
        };
      }

      if (parsed.phase === 1) {
        const recSourceIds = extractSourceIdsFromRecording(recData);
        const start = parsed.assocIndex ?? 0;
        const end = Math.min(recSourceIds.length, start + pageSize);
        const candidates: PurgeManifestEntry[] = [];
        for (let i = start; i < end; i++) {
          const sub = await readCanonicalSubContribution(recSourceIds[i]);
          if (sub) candidates.push(sub);
        }
        const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, candidates);
        const moreAssocs = end < recSourceIds.length;
        return {
          entries,
          nextCursor: moreAssocs
            ? encodeCursor({ phase: 1, docCursor: null, assocIndex: end })
            : encodeCursor({ phase: 2, docCursor: null }),
          completed: false,
        };
      }

      if (parsed.phase === 2 || parsed.phase === 3) {
        const field = parsed.phase === 2 ? 'canonicalRecordingId' : 'recordingId';
        const page = await fetchBoundedCollectionPage({
          collectionRef: db.collection('monitoredSourceDiscoveries'),
          whereField: field,
          whereValue: recordingId,
          afterCursor: parsed.docCursor,
          pageSize,
        });
        const candidates: PurgeManifestEntry[] = [];
        for (const d of page.docs) {
          validateAndClassifyResourceIdentity({
            data: d.data,
            resourcePath: `monitoredSourceDiscoveries/${d.id}`,
            authoritativeRecordingId: recordingId,
            authoritativeLifecycleId: lifecycleId,
            authoritativeOwnerUserId: ownerUserId,
            authoritativeOrgId: organizationId,
            trustedParent: false,
          });
          if (isNonEmptyString(d.data.sourceId)) {
            const sub = await readCanonicalSubContribution(d.data.sourceId.trim());
            if (sub) candidates.push(sub);
          }
        }
        const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, candidates);
        if (page.hasMore) {
          return {
            entries,
            nextCursor: encodeCursor({ phase: parsed.phase, docCursor: page.nextAfterCursor }),
            completed: false,
          };
        }
        return {
          entries,
          nextCursor: encodeCursor({ phase: parsed.phase + 1, docCursor: null }),
          completed: false,
        };
      }

      // Phase 4: bounded paginated collectionGroup('contributions')
      if (typeof db.collectionGroup !== 'function') {
        throw new PurgeManifestError(
          'RESOURCE_CATEGORY_INACCESSIBLE',
          'Database handle does not support collectionGroup("contributions") bounded pagination.'
        );
      }
      const cgPage = await fetchBoundedCollectionPage({
        collectionRef: db.collectionGroup('contributions'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
        dbForDocCursor: db,
      });
      const candidates: PurgeManifestEntry[] = [];
      for (const cDoc of cgPage.docs) {
        const parts = cDoc.path.split('/');
        if (parts.length === 4 && parts[0] === 'monitoredSources' && parts[2] === 'contributions') {
          candidates.push(
            buildEntry({
              collectionOrBucket: 'contributions',
              resourceId: `${parts[1]}/${parts[3]}`,
              resourcePath: cDoc.path,
              action: 'delete',
              data: cDoc.data,
              trustedParent: false,
            })
          );
        }
      }
      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, candidates);
      return {
        entries,
        nextCursor: cgPage.hasMore ? encodeCursor({ phase: 4, docCursor: cgPage.nextAfterCursor }) : null,
        completed: !cgPage.hasMore,
      };
    }

    case 'generated_reports': {
      const field = parsed.phase === 0 ? 'recordingId' : 'meetingId';
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('generatedReports'),
        whereField: field,
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const rawEntries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'generatedReports',
          resourceId: d.id,
          resourcePath: `generatedReports/${d.id}`,
          action: 'delete',
          data: d.data,
          trustedParent: false,
        })
      );
      const entries =
        parsed.phase === 1
          ? await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries)
          : rawEntries;

      if (page.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: parsed.phase, docCursor: page.nextAfterCursor }),
          completed: false,
        };
      }
      if (parsed.phase === 0) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null }),
          completed: false,
        };
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'audio_storage_objects': {
      if (!bucket || typeof bucket.getFiles !== 'function') {
        throw new PurgeManifestError(
          'RESOURCE_CATEGORY_INACCESSIBLE',
          'Cloud Storage bucket with getFiles() is required to inventory audio_storage_objects.'
        );
      }
      if (!isNonEmptyString(bucket.name)) {
        throw new PurgeManifestError(
          'RESOURCE_CATEGORY_INACCESSIBLE',
          'Cloud Storage bucket name is required to inventory audio_storage_objects.'
        );
      }
      const bucketName = bucket.name.trim();
      const prefixes: string[] = [];
      if (organizationId) {
        prefixes.push(`orgs/${organizationId}/recordings/${recordingId}/`);
      }
      prefixes.push(`recordings/${ownerUserId}/${recordingId}/`);
      prefixes.push(`recordings/${recordingId}/`);

      if (parsed.phase === 0) {
        const entries: PurgeManifestEntry[] = [];
        const primaryPath = resolveRecordingStoragePath(recData);
        if (primaryPath && typeof bucket.file === 'function') {
          const file = bucket.file(primaryPath);
          const [exists] = await file.exists();
          if (exists) {
            validateStorageObjectBelongsToRecording({
              objectPath: primaryPath,
              recordingId,
              ownerUserId,
              organizationId,
            });
            if (typeof file.getMetadata !== 'function') {
              throw new PurgeManifestError(
                'RESOURCE_CATEGORY_INACCESSIBLE',
                `Storage object "${primaryPath}" bucket handle lacks getMetadata() required to capture authoritative GCS generation.`
              );
            }
            const [meta] = await file.getMetadata();
            const rawGen = meta?.generation !== undefined && meta?.generation !== null ? String(meta.generation).trim() : '';
            if (!isValidGcsGenerationString(rawGen)) {
              throw new PurgeManifestError(
                'RESOURCE_CATEGORY_INACCESSIBLE',
                `Storage object "${primaryPath}" has missing or malformed GCS generation.`
              );
            }
            const capturedGeneration = rawGen;
            entries.push({
              entryKey: `${category}:gcs:${primaryPath}`,
              category,
              storageSystem: 'gcs',
              collectionOrBucket: bucketName,
              resourceId: primaryPath,
              resourcePath: primaryPath,
              action: 'delete',
              lifecycleId: recData?.lifecycleId ?? null,
              lifecycleVerification: recData?.lifecycleId ? 'direct_match' : 'trusted_parent_recording',
              ownerUserId,
              organizationId,
              gcsGeneration: capturedGeneration,
              metadata: {
                gcsBucket: bucketName,
                gcsObjectPath: primaryPath,
                gcsGeneration: capturedGeneration,
              },
            });
          }
        }
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null, prefixIndex: 0, pageToken: null }),
          completed: false,
        };
      }

      const prefixIdx = parsed.prefixIndex ?? 0;
      if (prefixIdx >= prefixes.length) {
        return { entries: [], nextCursor: null, completed: true };
      }
      const activePrefix = prefixes[prefixIdx];
      let res: any;
      try {
        res = await bucket.getFiles({
          prefix: activePrefix,
          maxResults: pageSize,
          autoPaginate: false,
          ...(parsed.pageToken ? { pageToken: parsed.pageToken } : {}),
        });
      } catch (gcsErr: any) {
        throw new PurgeManifestError(
          'RESOURCE_CATEGORY_INACCESSIBLE',
          `Storage listing failed for prefix "${activePrefix}": ${gcsErr?.message || String(gcsErr)}`
        );
      }

      const files: any[] = Array.isArray(res?.[0]) ? res[0] : [];
      const nextQuery = res?.[1];
      const candidates: PurgeManifestEntry[] = [];
      for (const f of files) {
        const objPath = f?.name || f?.path;
        if (!isNonEmptyString(objPath)) continue;
        validateStorageObjectBelongsToRecording({
          objectPath: objPath,
          recordingId,
          ownerUserId,
          organizationId,
        });
        const rawGenCandidate = f?.metadata?.generation ?? f?.generation;
        if (rawGenCandidate === undefined || rawGenCandidate === null) {
          throw new PurgeManifestError(
            'RESOURCE_CATEGORY_INACCESSIBLE',
            `Storage object "${objPath}" listing is missing authoritative GCS generation.`
          );
        }
        const genStr = String(rawGenCandidate).trim();
        if (!isValidGcsGenerationString(genStr)) {
          throw new PurgeManifestError(
            'RESOURCE_CATEGORY_INACCESSIBLE',
            `Storage object "${objPath}" has malformed GCS generation "${genStr}".`
          );
        }
        const capturedGeneration = genStr;
        candidates.push({
          entryKey: `${category}:gcs:${objPath}`,
          category,
          storageSystem: 'gcs',
          collectionOrBucket: bucketName,
          resourceId: objPath,
          resourcePath: objPath,
          action: 'delete',
          lifecycleId: recData?.lifecycleId ?? null,
          lifecycleVerification: recData?.lifecycleId ? 'direct_match' : 'trusted_parent_recording',
          ownerUserId,
          organizationId,
          gcsGeneration: capturedGeneration,
          metadata: {
            gcsBucket: bucketName,
            gcsObjectPath: objPath,
            gcsGeneration: capturedGeneration,
          },
        });
      }
      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, candidates);

      if (nextQuery?.pageToken) {
        if (files.length === 0) {
          throw new PurgeManifestError(
            'RESOURCE_CATEGORY_INACCESSIBLE',
            `Incomplete storage pagination: pageToken returned with 0 files for prefix "${activePrefix}".`
          );
        }
        return {
          entries,
          nextCursor: encodeCursor({
            phase: 1,
            docCursor: null,
            prefixIndex: prefixIdx,
            pageToken: nextQuery.pageToken,
          }),
          completed: false,
        };
      }

      const nextPrefixIdx = prefixIdx + 1;
      const done = nextPrefixIdx >= prefixes.length;
      return {
        entries,
        nextCursor: done
          ? null
          : encodeCursor({ phase: 1, docCursor: null, prefixIndex: nextPrefixIdx, pageToken: null }),
        completed: done,
      };
    }

    case 'ingestion_job_attempts': {
      let currentJobId: string | null = null;
      let childCursor: string | null = parsed.childCursor ?? null;

      if (parsed.parentCursor && childCursor !== null) {
        currentJobId = parsed.parentCursor;
      } else {
        const nextJobPage = await fetchBoundedCollectionPage({
          collectionRef: db.collection('ingestionJobs'),
          whereField: 'recordingId',
          whereValue: recordingId,
          afterCursor: parsed.parentCursor ?? null,
          pageSize: 1,
        });
        if (nextJobPage.docs.length === 0) {
          return { entries: [], nextCursor: null, completed: true };
        }
        const jobDoc = nextJobPage.docs[0];
        validateAndClassifyResourceIdentity({
          data: jobDoc.data,
          resourcePath: `ingestionJobs/${jobDoc.id}`,
          authoritativeRecordingId: recordingId,
          authoritativeLifecycleId: lifecycleId,
          authoritativeOwnerUserId: ownerUserId,
          authoritativeOrgId: organizationId,
          trustedParent: false,
        });
        currentJobId = jobDoc.id;
        childCursor = null;
      }

      const attemptsPage = await fetchBoundedCollectionPage({
        collectionRef: db.collection('ingestionJobs').doc(currentJobId).collection('attempts'),
        afterCursor: childCursor,
        pageSize,
      });
      const entries = attemptsPage.docs.map((a) =>
        buildEntry({
          collectionOrBucket: 'attempts',
          resourceId: `${currentJobId}/${a.id}`,
          resourcePath: `ingestionJobs/${currentJobId}/attempts/${a.id}`,
          action: 'delete',
          data: a.data,
          trustedParent: true,
        })
      );

      if (attemptsPage.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({
            phase: 0,
            docCursor: null,
            parentCursor: currentJobId,
            childCursor: attemptsPage.nextAfterCursor,
          }),
          completed: false,
        };
      }

      const peekNextJob = await fetchBoundedCollectionPage({
        collectionRef: db.collection('ingestionJobs'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: currentJobId,
        pageSize: 1,
      });
      if (peekNextJob.docs.length > 0) {
        return {
          entries,
          nextCursor: encodeCursor({
            phase: 0,
            docCursor: null,
            parentCursor: currentJobId,
            childCursor: null,
          }),
          completed: false,
        };
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'content_dedup_index': {
      const validateDedupDoc = (docId: string, d: Record<string, any>) => {
        if (!d || typeof d !== 'object' || Array.isArray(d)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" is missing or malformed.`
          );
        }
        if (!isNonEmptyString(d.canonicalRecordingId)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" is missing canonicalRecordingId.`
          );
        }
        if (d.canonicalRecordingId.trim() !== recordingId) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" canonicalRecordingId "${d.canonicalRecordingId}" does not match "${recordingId}".`
          );
        }
        if (!isNonEmptyString(d.userId)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" is missing required userId.`
          );
        }
        if ((d.organizationId ?? null) !== organizationId) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `contentDedupIndex "${docId}" organizationId "${String(d.organizationId)}" disagrees with "${organizationId}".`
          );
        }
        if (!organizationId && d.userId.trim() !== ownerUserId) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `contentDedupIndex "${docId}" userId "${d.userId}" disagrees with "${ownerUserId}".`
          );
        }
        const expectedScopeType = organizationId ? 'organization' : 'personal';
        if (d.scopeType !== expectedScopeType) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" scopeType "${String(d.scopeType)}" does not match expected "${expectedScopeType}".`
          );
        }
        if (typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(d.sha256.trim())) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" is missing or has malformed sha256.`
          );
        }
        if (!isNonEmptyString(d.scopeKey)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" is missing required scopeKey.`
          );
        }
        const { scopeKey: expectedScope } = buildDedupScopeKey({
          organizationId,
          userId: d.userId.trim(),
          sha256: d.sha256.trim(),
        });
        if (d.scopeKey !== expectedScope) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex "${docId}" scopeKey "${d.scopeKey}" does not match expected "${expectedScope}".`
          );
        }
        const expectedDocId = Buffer.from(expectedScope, 'utf8').toString('base64url');
        if (docId !== expectedDocId) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `contentDedupIndex document ID "${docId}" does not match expected "${expectedDocId}".`
          );
        }
        if (d.recordingLifecycleId !== undefined && d.recordingLifecycleId !== null && d.recordingLifecycleId !== '') {
          if (!isValidLifecycleId(d.recordingLifecycleId) || d.recordingLifecycleId.trim() !== lifecycleId) {
            throw new PurgeManifestError(
              'LIFECYCLE_MISMATCH',
              `contentDedupIndex "${docId}" recordingLifecycleId "${String(d.recordingLifecycleId)}" disagrees with "${lifecycleId}".`
            );
          }
        }
      };

      if (parsed.phase === 0) {
        const page = await fetchBoundedCollectionPage({
          collectionRef: db.collection('contentDedupIndex'),
          whereField: 'canonicalRecordingId',
          whereValue: recordingId,
          afterCursor: parsed.docCursor,
          pageSize,
        });
        const entries = page.docs.map((d) => {
          validateDedupDoc(d.id, d.data);
          return buildEntry({
            collectionOrBucket: 'contentDedupIndex',
            resourceId: d.id,
            resourcePath: `contentDedupIndex/${d.id}`,
            action: 'delete',
            data: d.data,
            trustedParent: false,
          });
        });
        if (page.hasMore) {
          return {
            entries,
            nextCursor: encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }),
            completed: false,
          };
        }
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null }),
          completed: false,
        };
      }

      // Phase 1: Independent deterministic scope-key check using recording contentHash
      const entries: PurgeManifestEntry[] = [];
      const rawHash = (recData as any)?.contentHash;
      if (typeof rawHash !== 'string' || !/^[0-9a-f]{64}$/i.test(rawHash.trim())) {
        throw new PurgeManifestError(
          'MALFORMED_MANIFEST',
          `Cannot verify contentDedupIndex completeness for "${recordingId}": recording is missing a valid 64-char hex contentHash.`
        );
      }
      const { scopeKey } = buildDedupScopeKey({
        organizationId,
        userId: ownerUserId,
        sha256: rawHash.trim(),
      });
      const docId = Buffer.from(scopeKey, 'utf8').toString('base64url');
      const snap = await db.collection('contentDedupIndex').doc(docId).get();
      if (snap && snap.exists) {
        const d = typeof snap.data === 'function' ? snap.data() : snap.data;
        validateDedupDoc(docId, d);
        const candidate = buildEntry({
          collectionOrBucket: 'contentDedupIndex',
          resourceId: docId,
          resourcePath: `contentDedupIndex/${docId}`,
          action: 'delete',
          data: d,
          trustedParent: false,
        });
        const filtered = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, [candidate]);
        entries.push(...filtered);
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'upload_sessions': {
      const field = parsed.phase === 0 ? 'recordingId' : 'linkedCanonicalRecordingId';
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('uploadSessions'),
        whereField: field,
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const rawEntries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'uploadSessions',
          resourceId: d.id,
          resourcePath: `uploadSessions/${d.id}`,
          action: parsed.phase === 0 ? 'delete' : 'redact_and_detach',
          data: d.data,
          trustedParent: false,
          ...(parsed.phase === 1
            ? {
                metadata: { detachMode: 'duplicate_linked_session_detach' },
                skipLegacyMatchCheck: true,
              }
            : {}),
        })
      );
      const entries =
        parsed.phase === 1
          ? await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries)
          : rawEntries;

      if (page.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: parsed.phase, docCursor: page.nextAfterCursor }),
          completed: false,
        };
      }
      if (parsed.phase === 0) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null }),
          completed: false,
        };
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'upload_idempotency_index': {
      const assertIndexTenantMatches = (idxData: Record<string, any>, docPath: string) => {
        if (!isValidUploadIdempotencyIndexState(idxData)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Upload idempotency index "${docPath}" is malformed or contradictory.`
          );
        }
        const scope = typeof idxData.actorScopeKey === 'string' ? idxData.actorScopeKey : '';
        if (organizationId) {
          if (scope && !scope.startsWith(`org:${organizationId}:`)) {
            throw new PurgeManifestError(
              'TENANT_MISMATCH',
              `Upload idempotency index "${docPath}" scope "${scope}" disagrees with org "${organizationId}".`
            );
          }
        } else if (scope && !scope.startsWith(`user:${ownerUserId}`)) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `Upload idempotency index "${docPath}" scope "${scope}" disagrees with user "${ownerUserId}".`
          );
        }
      };

      if (parsed.phase === 0 || parsed.phase === 2) {
        const whereField = parsed.phase === 0 ? 'recordingId' : 'linkedCanonicalRecordingId';
        const page = await fetchBoundedCollectionPage({
          collectionRef: db.collection('uploadIdempotencyIndex'),
          whereField,
          whereValue: recordingId,
          afterCursor: parsed.docCursor,
          pageSize,
        });
        const rawEntries = page.docs.map((d) => {
          assertIndexTenantMatches(d.data, `uploadIdempotencyIndex/${d.id}`);
          return buildEntry({
            collectionOrBucket: 'uploadIdempotencyIndex',
            resourceId: d.id,
            resourcePath: `uploadIdempotencyIndex/${d.id}`,
            action: 'redact_and_detach',
            data: d.data,
            trustedParent: false,
            metadata: { detachMode: 'idempotency_tombstone' },
            skipLegacyMatchCheck: true,
          });
        });
        const entries =
          parsed.phase === 2
            ? await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries)
            : rawEntries;

        if (page.hasMore) {
          return {
            entries,
            nextCursor: encodeCursor({ phase: parsed.phase, docCursor: page.nextAfterCursor }),
            completed: false,
          };
        }
        return {
          entries,
          nextCursor: parsed.phase === 0 ? encodeCursor({ phase: 1, docCursor: null }) : null,
          completed: parsed.phase === 2,
        };
      }

      // Phase 1: Cross-check uploadSessions owned by recordingId
      const sessPage = await fetchBoundedCollectionPage({
        collectionRef: db.collection('uploadSessions'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const candidateEntries: PurgeManifestEntry[] = [];
      for (const s of sessPage.docs) {
        const idmpKey = typeof s.data?.idempotencyKey === 'string' ? s.data.idempotencyKey.trim() : '';
        if (!idmpKey) continue;
        const sessOrg = s.data.organizationId ?? null;
        const sessUser = s.data.userId;
        const actorScopeKey = sessOrg ? `org:${sessOrg}:${sessUser}` : `user:${sessUser}`;
        const docId = Buffer.from(`${actorScopeKey}:${idmpKey}`, 'utf8').toString('base64url');
        const idxSnap = await db.collection('uploadIdempotencyIndex').doc(docId).get();
        if (!idxSnap || !idxSnap.exists) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Upload session "${s.id}" has idempotencyKey "${idmpKey}" but uploadIdempotencyIndex/${docId} is missing.`
          );
        }
        const idxData = typeof idxSnap.data === 'function' ? idxSnap.data() : idxSnap.data;
        assertIndexTenantMatches(idxData, `uploadIdempotencyIndex/${docId}`);
        if (idxData.sessionId !== s.id) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `uploadIdempotencyIndex/${docId} sessionId "${String(idxData.sessionId)}" does not match "${s.id}".`
          );
        }
        if (idxData.recordingId && idxData.recordingId !== recordingId) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `uploadIdempotencyIndex/${docId} recordingId "${idxData.recordingId}" disagrees with "${recordingId}".`
          );
        }
        candidateEntries.push(
          buildEntry({
            collectionOrBucket: 'uploadIdempotencyIndex',
            resourceId: docId,
            resourcePath: `uploadIdempotencyIndex/${docId}`,
            action: 'redact_and_detach',
            data: idxData,
            trustedParent: false,
            metadata: { detachMode: 'idempotency_tombstone' },
            skipLegacyMatchCheck: true,
          })
        );
      }
      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, candidateEntries);
      if (sessPage.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: sessPage.nextAfterCursor }),
          completed: false,
        };
      }
      return {
        entries,
        nextCursor: encodeCursor({ phase: 2, docCursor: null }),
        completed: false,
      };
    }

    case 'zoom_import_jobs': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('zoom_import_jobs'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const entries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'zoom_import_jobs',
          resourceId: d.id,
          resourcePath: `zoom_import_jobs/${d.id}`,
          action: 'redact_and_detach',
          data: d.data,
          trustedParent: false,
          metadata: { detachMode: 'zoom_job_tombstone' },
          preservationEvidence: buildZoomImportJobPreservationEvidence(
            d.data,
            `zoom_import_jobs/${d.id}`
          ),
        })
      );
      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'tasks_and_mirrors': {
      if (typeof db.collectionGroup !== 'function') {
        throw new PurgeManifestError(
          'RESOURCE_CATEGORY_INACCESSIBLE',
          'Database handle does not support collectionGroup("tasks") bounded pagination.'
        );
      }

      // Collect decisionHistory IDs scheduled for deletion (not preserved project decisions)
      const deletedDecisionIds: string[] = [];
      let decCursor: string | null = null;
      while (true) {
        const decPage = await fetchBoundedCollectionPage({
          collectionRef: db.collection('decisionHistory'),
          whereField: 'recordingId',
          whereValue: recordingId,
          afterCursor: decCursor,
          pageSize: 200,
        });
        for (const dec of decPage.docs) {
          const preserve = dec.data.preserveBusinessRecord === true || Boolean(dec.data.projectId);
          if (!preserve) {
            deletedDecisionIds.push(dec.id);
          }
        }
        if (!decPage.hasMore) break;
        decCursor = decPage.nextAfterCursor;
      }
      deletedDecisionIds.sort();

      const phase = parsed.phase;
      type TaskQuerySpec = {
        collectionRef: any;
        collectionOrBucket: string;
        whereField: string;
        whereValue: string;
        isCollectionGroup: boolean;
      };
      const specs: TaskQuerySpec[] = [
        { collectionRef: db.collection('tasks'), collectionOrBucket: 'tasks', whereField: 'sourceRecordingId', whereValue: recordingId, isCollectionGroup: false },
        { collectionRef: db.collection('tasks'), collectionOrBucket: 'tasks', whereField: 'recordingId', whereValue: recordingId, isCollectionGroup: false },
        { collectionRef: db.collection('projectTasks'), collectionOrBucket: 'projectTasks', whereField: 'sourceRecordingId', whereValue: recordingId, isCollectionGroup: false },
        { collectionRef: db.collection('projectTasks'), collectionOrBucket: 'projectTasks', whereField: 'recordingId', whereValue: recordingId, isCollectionGroup: false },
        { collectionRef: db.collectionGroup('tasks'), collectionOrBucket: 'tasks', whereField: 'sourceRecordingId', whereValue: recordingId, isCollectionGroup: true },
        { collectionRef: db.collectionGroup('tasks'), collectionOrBucket: 'tasks', whereField: 'recordingId', whereValue: recordingId, isCollectionGroup: true },
      ];
      for (const decId of deletedDecisionIds) {
        specs.push(
          { collectionRef: db.collection('tasks'), collectionOrBucket: 'tasks', whereField: 'sourceDecisionId', whereValue: decId, isCollectionGroup: false },
          { collectionRef: db.collection('projectTasks'), collectionOrBucket: 'projectTasks', whereField: 'sourceDecisionId', whereValue: decId, isCollectionGroup: false },
          { collectionRef: db.collectionGroup('tasks'), collectionOrBucket: 'tasks', whereField: 'sourceDecisionId', whereValue: decId, isCollectionGroup: true }
        );
      }

      if (phase >= specs.length) {
        return { entries: [], nextCursor: null, completed: true };
      }

      const activeSpec = specs[phase];
      const page = await fetchBoundedCollectionPage({
        collectionRef: activeSpec.collectionRef,
        whereField: activeSpec.whereField,
        whereValue: activeSpec.whereValue,
        afterCursor: parsed.docCursor,
        pageSize,
        dbForDocCursor: activeSpec.isCollectionGroup ? db : undefined,
      });

      const deletedDecisionSet = new Set(deletedDecisionIds);
      const rawEntries: PurgeManifestEntry[] = [];

      const validateTaskIdentity = (
        taskPath: string,
        taskData: Record<string, any>
      ): { ownerId: string; projectId: string } => {
        if (!taskData || typeof taskData !== 'object') {
          throw new PurgeManifestError('MALFORMED_MANIFEST', `Task "${taskPath}" is malformed.`);
        }
        const rawOwner = taskData.createdBy ?? taskData.userId;
        if (!isNonEmptyString(rawOwner)) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `Task "${taskPath}" is missing required owner identity (createdBy/userId).`
          );
        }
        const dataProjectId = isNonEmptyString(taskData.projectId) ? taskData.projectId.trim() : null;
        if (!dataProjectId) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Task "${taskPath}" is missing required projectId.`
          );
        }
        const pathMatch = /^projects\/([^/]+)\/tasks\/[^/]+$/.exec(taskPath);
        const pathProjectId = pathMatch ? pathMatch[1] : null;
        if (pathProjectId && pathProjectId !== dataProjectId) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `Task "${taskPath}" path projectId "${pathProjectId}" does not match document projectId "${dataProjectId}".`
          );
        }
        if (organizationId !== null) {
          if (!isNonEmptyString(taskData.organizationId) || taskData.organizationId.trim() !== organizationId) {
            throw new PurgeManifestError(
              'TENANT_MISMATCH',
              `Task "${taskPath}" organizationId "${String(taskData.organizationId)}" is missing or disagrees with "${organizationId}".`
            );
          }
        } else if (taskData.organizationId !== undefined && taskData.organizationId !== null) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `Task "${taskPath}" organizationId "${String(taskData.organizationId)}" disagrees with personal recording.`
          );
        }
        return { ownerId: rawOwner.trim(), projectId: dataProjectId };
      };

      const checkTaskMirrorCounterpart = async (
        taskId: string,
        sourcePath: string,
        taskData: Record<string, any>
      ): Promise<{ mirrorConflict: boolean; missingMirror: boolean }> => {
        const srcIdentity = validateTaskIdentity(sourcePath, taskData);
        let mirrorConflict = false;
        let missingMirror = false;

        const isLegacyProjectScoped = sourcePath.startsWith('projects/');
        const candidateMirrors: Array<{ path: string; col: string; required: boolean; ref: any }> = [
          {
            path: `tasks/${taskId}`,
            col: 'tasks',
            required: !isLegacyProjectScoped,
            ref: db.collection('tasks').doc(taskId),
          },
          {
            path: `projectTasks/${taskId}`,
            col: 'projectTasks',
            required: !isLegacyProjectScoped,
            ref: db.collection('projectTasks').doc(taskId),
          },
          {
            path: `projects/${srcIdentity.projectId}/tasks/${taskId}`,
            col: 'projects_tasks',
            required: false,
            ref: db.collection('projects').doc(srcIdentity.projectId).collection('tasks').doc(taskId),
          },
        ];

        for (const cp of candidateMirrors) {
          if (cp.path === sourcePath) continue;
          let snap: any;
          try {
            snap = await cp.ref.get();
          } catch (err: any) {
            throw new PurgeManifestError(
              'RESOURCE_CATEGORY_INACCESSIBLE',
              `Failed to inspect task mirror "${cp.path}": ${err?.message || String(err)}`
            );
          }
          if (!snap || !snap.exists) {
            if (cp.required) {
              throw new PurgeManifestError(
                'MALFORMED_MANIFEST',
                `Task "${sourcePath}" is missing required counterpart "${cp.path}".`
              );
            }
            if (cp.col === 'tasks' || cp.col === 'projectTasks') {
              missingMirror = true;
            }
            continue;
          }
          const cpData = (typeof snap.data === 'function' ? snap.data() : snap.data) || {};
          const cpIdentity = validateTaskIdentity(cp.path, cpData);
          if (cpIdentity.ownerId !== srcIdentity.ownerId) {
            throw new PurgeManifestError(
              'TENANT_MISMATCH',
              `Task mirror "${cp.path}" owner "${cpIdentity.ownerId}" conflicts with "${sourcePath}" owner "${srcIdentity.ownerId}".`
            );
          }
          if (cpIdentity.projectId !== srcIdentity.projectId) {
            throw new PurgeManifestError(
              'TENANT_MISMATCH',
              `Task mirror "${cp.path}" projectId "${cpIdentity.projectId}" conflicts with "${sourcePath}" projectId "${srcIdentity.projectId}".`
            );
          }
          if (
            (cpData.sourceRecordingId ?? null) !== (taskData.sourceRecordingId ?? null) ||
            (cpData.recordingId ?? null) !== (taskData.recordingId ?? null) ||
            (cpData.sourceDecisionId ?? null) !== (taskData.sourceDecisionId ?? null)
          ) {
            mirrorConflict = true;
            throw new PurgeManifestError(
              'MALFORMED_MANIFEST',
              `Task mirror "${cp.path}" recording/decision references conflict with "${sourcePath}".`
            );
          }
        }
        return { mirrorConflict, missingMirror };
      };

      for (const d of page.docs) {
        const resPath = d.path || `${activeSpec.collectionOrBucket}/${d.id}`;
        const mirrorStatus = await checkTaskMirrorCounterpart(d.id, resPath, d.data);
        const detachDecision =
          typeof d.data.sourceDecisionId === 'string' &&
          deletedDecisionSet.has(d.data.sourceDecisionId);
        rawEntries.push(
          buildEntry({
            collectionOrBucket: activeSpec.collectionOrBucket,
            resourceId: d.id,
            resourcePath: resPath,
            action: 'redact_and_detach',
            data: d.data,
            trustedParent: false,
            skipLegacyMatchCheck: true,
            metadata: {
              detachMode: 'task_recording_refs',
              detachDecision,
              mirrorConflict: mirrorStatus.mirrorConflict,
              missingMirror: mirrorStatus.missingMirror,
            },
          })
        );
      }

      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);
      if (page.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({ phase, docCursor: page.nextAfterCursor }),
          completed: false,
        };
      }
      const nextPhase = phase + 1;
      if (nextPhase < specs.length) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: nextPhase, docCursor: null }),
          completed: false,
        };
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'meeting_sessions': {
      const maxPages = params.maxPagesPerCategory ?? MAX_PROVENANCE_DISCOVERY_PAGES;
      const stepCount = parsed.stepCount ?? 0;
      if (stepCount >= maxPages) {
        throw new PurgeManifestError(
          'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
          `Discovery for "meeting_sessions" exceeded maximum bound of ${maxPages} pages.`
        );
      }
      const nextStep = stepCount + 1;

      if (parsed.phase === 0 || parsed.phase === 1) {
        const whereField = parsed.phase === 0 ? 'recordingId' : 'sourceRecordingId';
        const page = await fetchBoundedCollectionPage({
          collectionRef: db.collection('meetingSessions'),
          whereField,
          whereValue: recordingId,
          afterCursor: parsed.docCursor,
          pageSize,
        });
        const rawEntries = page.docs.map((d) => {
          validateProvenanceRecordIdentity({
            data: d.data,
            resourcePath: `meetingSessions/${d.id}`,
            kind: 'meeting_session',
            authoritativeRecordingId: recordingId,
            authoritativeLifecycleId: lifecycleId,
            authoritativeOwnerUserId: ownerUserId,
            authoritativeOrgId: organizationId,
          });
          return buildEntry({
            collectionOrBucket: 'meetingSessions',
            resourceId: d.id,
            resourcePath: `meetingSessions/${d.id}`,
            action: 'redact_and_detach',
            data: d.data,
            trustedParent: false,
            skipLegacyMatchCheck: true,
            metadata: {
              detachMode: 'meeting_session_recording_refs',
              targetRecordingId: recordingId,
            },
            preservationEvidence: buildMeetingSessionPreservationEvidence(
              d.data,
              `meetingSessions/${d.id}`
            ),
          });
        });
        const entries =
          parsed.phase === 1
            ? await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries)
            : rawEntries;

        if (page.hasMore) {
          return {
            entries,
            nextCursor: encodeCursor({
              phase: parsed.phase,
              docCursor: page.nextAfterCursor,
              stepCount: nextStep,
            }),
            completed: false,
          };
        }
        return {
          entries,
          nextCursor: encodeCursor({
            phase: parsed.phase + 1,
            docCursor: null,
            stepCount: nextStep,
          }),
          completed: false,
        };
      }

      // Phase 2: Direct check of recData.meetingSessionId if present
      const entries: PurgeManifestEntry[] = [];
      const recSessionId = isNonEmptyString((recData as any)?.meetingSessionId)
        ? String((recData as any).meetingSessionId).trim()
        : null;
      if (recSessionId) {
        const snap = await db.collection('meetingSessions').doc(recSessionId).get();
        if (snap && snap.exists) {
          const d = typeof snap.data === 'function' ? snap.data() : snap.data;
          validateProvenanceRecordIdentity({
            data: d,
            resourcePath: `meetingSessions/${recSessionId}`,
            kind: 'meeting_session',
            authoritativeRecordingId: recordingId,
            authoritativeLifecycleId: lifecycleId,
            authoritativeOwnerUserId: ownerUserId,
            authoritativeOrgId: organizationId,
          });
          const candidate = buildEntry({
            collectionOrBucket: 'meetingSessions',
            resourceId: recSessionId,
            resourcePath: `meetingSessions/${recSessionId}`,
            action: 'redact_and_detach',
            data: d,
            trustedParent: false,
            skipLegacyMatchCheck: true,
            metadata: {
              detachMode: 'meeting_session_recording_refs',
              targetRecordingId: recordingId,
            },
            preservationEvidence: buildMeetingSessionPreservationEvidence(
              d,
              `meetingSessions/${recSessionId}`
            ),
          });
          const filtered = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, [candidate]);
          entries.push(...filtered);
        }
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'meeting_provenance_manifests': {
      const maxPages = params.maxPagesPerCategory ?? MAX_PROVENANCE_DISCOVERY_PAGES;
      const stepCount = parsed.stepCount ?? 0;
      if (stepCount >= maxPages) {
        throw new PurgeManifestError(
          'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
          `Discovery for "meeting_provenance_manifests" exceeded maximum bound of ${maxPages} pages.`
        );
      }
      const nextStep = stepCount + 1;

      const buildManifestEntry = (manifestDocId: string, manifestData: Record<string, any>): PurgeManifestEntry => {
        const path = `meetingProvenanceManifests/${manifestDocId}`;
        validateProvenanceRecordIdentity({
          data: manifestData,
          resourcePath: path,
          kind: 'meeting_provenance_manifest',
          authoritativeRecordingId: recordingId,
          authoritativeLifecycleId: lifecycleId,
          authoritativeOwnerUserId: ownerUserId,
          authoritativeOrgId: organizationId,
        });
        return buildEntry({
          collectionOrBucket: 'meetingProvenanceManifests',
          resourceId: manifestDocId,
          resourcePath: path,
          action: 'redact_and_detach',
          data: manifestData,
          trustedParent: false,
          skipLegacyMatchCheck: true,
          metadata: { detachMode: 'provenance_tombstone' },
          preservationEvidence: buildMeetingProvenancePreservationEvidence(manifestData, path),
        });
      };

      // Phases 0 & 1: Bounded two-level pagination over meetingSessions (recordingId, then sourceRecordingId)
      if (parsed.phase === 0 || parsed.phase === 1) {
        const whereField = parsed.phase === 0 ? 'recordingId' : 'sourceRecordingId';
        const childCursor = parsed.childCursor ?? null;
        let currentSessionId: string | null = null;
        let currentSessionData: Record<string, any> | null = null;
        let hasMoreSessions = false;

        if (parsed.parentCursor && childCursor !== null) {
          currentSessionId = parsed.parentCursor;
          const sessSnap = await db.collection('meetingSessions').doc(currentSessionId).get();
          if (sessSnap && sessSnap.exists) {
            currentSessionData = typeof sessSnap.data === 'function' ? sessSnap.data() : sessSnap.data;
          }
          const nextSessProbe = await fetchBoundedCollectionPage({
            collectionRef: db.collection('meetingSessions'),
            whereField,
            whereValue: recordingId,
            afterCursor: currentSessionId,
            pageSize: 1,
          });
          hasMoreSessions = nextSessProbe.docs.length > 0;
        } else {
          const sessPage = await fetchBoundedCollectionPage({
            collectionRef: db.collection('meetingSessions'),
            whereField,
            whereValue: recordingId,
            afterCursor: parsed.parentCursor ?? null,
            pageSize: 1,
          });
          if (sessPage.docs.length > 0) {
            currentSessionId = sessPage.docs[0].id;
            currentSessionData = sessPage.docs[0].data;
            hasMoreSessions = sessPage.hasMore;
          }
        }

        if (!currentSessionId) {
          return {
            entries: [],
            nextCursor: encodeCursor({
              phase: parsed.phase + 1,
              docCursor: null,
              parentCursor: null,
              childCursor: null,
              stepCount: nextStep,
            }),
            completed: false,
          };
        }

        if (currentSessionData) {
          validateProvenanceRecordIdentity({
            data: currentSessionData,
            resourcePath: `meetingSessions/${currentSessionId}`,
            kind: 'meeting_session',
            authoritativeRecordingId: recordingId,
            authoritativeLifecycleId: lifecycleId,
            authoritativeOwnerUserId: ownerUserId,
            authoritativeOrgId: organizationId,
          });
        }

        const rawEntries: PurgeManifestEntry[] = [];
        if (childCursor === null && currentSessionData && isNonEmptyString(currentSessionData.provenanceManifestId)) {
          const directManifestId = String(currentSessionData.provenanceManifestId).trim();
          const directSnap = await db.collection('meetingProvenanceManifests').doc(directManifestId).get();
          if (directSnap && directSnap.exists) {
            const d = typeof directSnap.data === 'function' ? directSnap.data() : directSnap.data;
            rawEntries.push(buildManifestEntry(directManifestId, d));
          }
        }

        const manifestsPage = await fetchBoundedCollectionPage({
          collectionRef: db.collection('meetingProvenanceManifests'),
          whereField: 'meetingSessionId',
          whereValue: currentSessionId,
          afterCursor: childCursor,
          pageSize,
        });
        for (const d of manifestsPage.docs) {
          rawEntries.push(buildManifestEntry(d.id, d.data));
        }
        const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);

        if (manifestsPage.hasMore) {
          return {
            entries,
            nextCursor: encodeCursor({
              phase: parsed.phase,
              docCursor: null,
              parentCursor: currentSessionId,
              childCursor: manifestsPage.nextAfterCursor,
              stepCount: nextStep,
            }),
            completed: false,
          };
        }

        if (hasMoreSessions) {
          return {
            entries,
            nextCursor: encodeCursor({
              phase: parsed.phase,
              docCursor: null,
              parentCursor: currentSessionId,
              childCursor: null,
              stepCount: nextStep,
            }),
            completed: false,
          };
        }

        return {
          entries,
          nextCursor: encodeCursor({
            phase: parsed.phase + 1,
            docCursor: null,
            parentCursor: null,
            childCursor: null,
            stepCount: nextStep,
          }),
          completed: false,
        };
      }

      // Phase 2: Direct check of recData.meetingSessionId (if present) -> manifests by meetingSessionId & session.provenanceManifestId
      if (parsed.phase === 2) {
        const recSessId = isNonEmptyString((recData as any)?.meetingSessionId)
          ? String((recData as any).meetingSessionId).trim()
          : null;
        if (!recSessId) {
          return {
            entries: [],
            nextCursor: encodeCursor({
              phase: 3,
              docCursor: null,
              stepCount: nextStep,
            }),
            completed: false,
          };
        }

        const rawEntries: PurgeManifestEntry[] = [];
        if (parsed.docCursor === null) {
          const sessSnap = await db.collection('meetingSessions').doc(recSessId).get();
          if (sessSnap && sessSnap.exists) {
            const sData = typeof sessSnap.data === 'function' ? sessSnap.data() : sessSnap.data;
            validateProvenanceRecordIdentity({
              data: sData,
              resourcePath: `meetingSessions/${recSessId}`,
              kind: 'meeting_session',
              authoritativeRecordingId: recordingId,
              authoritativeLifecycleId: lifecycleId,
              authoritativeOwnerUserId: ownerUserId,
              authoritativeOrgId: organizationId,
            });
            if (isNonEmptyString(sData?.provenanceManifestId)) {
              const sessManifestId = String(sData.provenanceManifestId).trim();
              const mSnap = await db.collection('meetingProvenanceManifests').doc(sessManifestId).get();
              if (mSnap && mSnap.exists) {
                const mData = typeof mSnap.data === 'function' ? mSnap.data() : mSnap.data;
                rawEntries.push(buildManifestEntry(sessManifestId, mData));
              }
            }
          }
        }

        const manifestsPage = await fetchBoundedCollectionPage({
          collectionRef: db.collection('meetingProvenanceManifests'),
          whereField: 'meetingSessionId',
          whereValue: recSessId,
          afterCursor: parsed.docCursor,
          pageSize,
        });
        for (const d of manifestsPage.docs) {
          rawEntries.push(buildManifestEntry(d.id, d.data));
        }
        const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);

        if (manifestsPage.hasMore) {
          return {
            entries,
            nextCursor: encodeCursor({
              phase: 2,
              docCursor: manifestsPage.nextAfterCursor,
              stepCount: nextStep,
            }),
            completed: false,
          };
        }

        return {
          entries,
          nextCursor: encodeCursor({
            phase: 3,
            docCursor: null,
            stepCount: nextStep,
          }),
          completed: false,
        };
      }

      // Phase 3: Direct check of recData.provenanceManifestId if present
      const rawEntries: PurgeManifestEntry[] = [];
      const recManifestId = isNonEmptyString((recData as any)?.provenanceManifestId)
        ? String((recData as any).provenanceManifestId).trim()
        : null;
      if (recManifestId) {
        const snap = await db.collection('meetingProvenanceManifests').doc(recManifestId).get();
        if (snap && snap.exists) {
          const d = typeof snap.data === 'function' ? snap.data() : snap.data;
          rawEntries.push(buildManifestEntry(recManifestId, d));
        }
      }
      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);
      return { entries, nextCursor: null, completed: true };
    }

    case 'monitored_source_import_attempts': {
      const field = parsed.phase === 0 ? 'canonicalRecordingId' : 'recordingId';
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('monitoredSourceImportAttempts'),
        whereField: field,
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const rawEntries = page.docs.map((d) =>
        buildEntry({
          collectionOrBucket: 'monitoredSourceImportAttempts',
          resourceId: d.id,
          resourcePath: `monitoredSourceImportAttempts/${d.id}`,
          action: 'redact_and_detach',
          data: d.data,
          trustedParent: false,
          metadata: { detachMode: 'import_tombstone' },
        })
      );
      const entries =
        parsed.phase === 1
          ? await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries)
          : rawEntries;

      if (page.hasMore) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: parsed.phase, docCursor: page.nextAfterCursor }),
          completed: false,
        };
      }
      if (parsed.phase === 0) {
        return {
          entries,
          nextCursor: encodeCursor({ phase: 1, docCursor: null }),
          completed: false,
        };
      }
      return { entries, nextCursor: null, completed: true };
    }

    case 'project_activities': {
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('projectActivities'),
        whereField: 'recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });

      const allowedProjects = new Set<string>();
      if (isNonEmptyString((recData as any)?.projectId)) {
        allowedProjects.add(String((recData as any).projectId).trim());
      }
      if (Array.isArray((recData as any)?.projectIds)) {
        for (const pid of (recData as any).projectIds) {
          if (isNonEmptyString(pid)) allowedProjects.add(pid.trim());
        }
      }

      const entries: PurgeManifestEntry[] = page.docs.map((d) => {
        const expectedPath = `projectActivities/${d.id}`;
        if (d.path && d.path !== expectedPath) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Unexpected projectActivities document path "${d.path}" (expected "${expectedPath}").`
          );
        }
        if (!isNonEmptyString(d.data.projectId)) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Project activity "${expectedPath}" is missing required projectId.`
          );
        }
        if (!isNonEmptyString(d.data.userId) || !isNonEmptyString(d.data.actionType) || typeof d.data.description !== 'string') {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Project activity "${expectedPath}" has malformed audit schema (missing userId, actionType, or description).`
          );
        }
        if (d.data.recordingId !== recordingId) {
          throw new PurgeManifestError(
            'MALFORMED_MANIFEST',
            `Project activity "${expectedPath}" recordingId "${String(d.data.recordingId)}" does not match "${recordingId}".`
          );
        }
        if (allowedProjects.size > 0 && !allowedProjects.has(d.data.projectId.trim())) {
          throw new PurgeManifestError(
            'TENANT_MISMATCH',
            `Project activity "${expectedPath}" projectId "${d.data.projectId}" does not match recording project associations.`
          );
        }
        return buildEntry({
          collectionOrBucket: 'projectActivities',
          resourceId: d.id,
          resourcePath: expectedPath,
          action: 'redact_and_detach',
          data: d.data,
          trustedParent: false,
          metadata: {
            detachMode: 'project_activity_recording_ref_detach',
          },
          preservationEvidence: buildProjectActivityPreservationEvidence(d.data, expectedPath),
        });
      });

      return {
        entries,
        nextCursor: page.hasMore ? encodeCursor({ phase: 0, docCursor: page.nextAfterCursor }) : null,
        completed: !page.hasMore,
      };
    }

    case 'transcription_reservations': {
      const maxPages = params.maxPagesPerCategory ?? MAX_PROVENANCE_DISCOVERY_PAGES;
      const stepCount = parsed.stepCount ?? 0;
      if (stepCount >= maxPages) {
        throw new PurgeManifestError(
          'ATOMIC_VERIFICATION_LIMIT_EXCEEDED',
          `Discovery for "transcription_reservations" exceeded maximum bound of ${maxPages} pages.`
        );
      }
      const nextStep = stepCount + 1;

      const buildReservationDetachEntry = (docId: string, d: Record<string, any>): PurgeManifestEntry => {
        const resourcePath = `transcription_reservations/${docId}`;
        const { digest, hasUnrelatedFields } = computeReservationUnrelatedMetadataDigest(d.metadata);
        return {
          entryKey: `transcription_reservations:firestore:${resourcePath}`,
          category: 'transcription_reservations',
          storageSystem: 'firestore',
          collectionOrBucket: 'transcription_reservations',
          resourceId: docId,
          resourcePath,
          action: 'redact_and_detach',
          lifecycleId: null,
          lifecycleVerification: 'trusted_parent_recording',
          ownerUserId: d.userId.trim(),
          organizationId,
          metadata: {
            detachMode: 'reservation_recording_ref_detach',
            targetRecordingId: recordingId,
            expectedOperationId: d.operationId,
            expectedStatus: d.status,
            unrelatedMetadataDigest: digest,
            hadUnrelatedMetadata: hasUnrelatedFields,
          },
        };
      };

      // Phase 0: Direct lookup via deriveReservationKey(ownerUserId, recData.contentHash)
      if (parsed.phase === 0) {
        const rawEntries: PurgeManifestEntry[] = [];
        const contentHash = isNonEmptyString((recData as any)?.contentHash)
          ? String((recData as any).contentHash).trim()
          : '';
        if (contentHash && isNonEmptyString(ownerUserId)) {
          const directKey = deriveReservationKey(ownerUserId, contentHash);
          const snap = await db.collection('transcription_reservations').doc(directKey).get();
          if (snap && snap.exists) {
            const d = (typeof snap.data === 'function' ? snap.data() : snap.data) as Record<string, any>;
            validateTranscriptionReservationRecord({
              data: d,
              docId: directKey,
              authoritativeOwnerUserId: ownerUserId,
            });
            if (d.status === 'in_flight') {
              throw new PurgeManifestError(
                'ACTIVE_WRITERS_UNRESOLVED',
                `Reservation "${directKey}" is currently in_flight and blocks purge eligibility.`
              );
            }
            const metaRecId = isNonEmptyString(d.metadata?.recordingId)
              ? d.metadata.recordingId.trim()
              : null;
            if (metaRecId === recordingId) {
              rawEntries.push(buildReservationDetachEntry(directKey, d));
            }
            // If metaRecId is absent or belongs to another recording, do not claim ownership.
          }
        }
        const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);
        return {
          entries,
          nextCursor: encodeCursor({
            phase: 1,
            docCursor: null,
            stepCount: nextStep,
          }),
          completed: false,
        };
      }

      // Phase 1: Bounded paginated query on metadata.recordingId == recordingId
      const page = await fetchBoundedCollectionPage({
        collectionRef: db.collection('transcription_reservations'),
        whereField: 'metadata.recordingId',
        whereValue: recordingId,
        afterCursor: parsed.docCursor,
        pageSize,
      });
      const rawEntries: PurgeManifestEntry[] = [];
      for (const d of page.docs) {
        validateTranscriptionReservationRecord({
          data: d.data,
          docId: d.id,
          authoritativeOwnerUserId: ownerUserId,
        });
        if (d.data.status === 'in_flight') {
          throw new PurgeManifestError(
            'ACTIVE_WRITERS_UNRESOLVED',
            `Reservation "${d.id}" is currently in_flight and blocks purge eligibility.`
          );
        }
        rawEntries.push(buildReservationDetachEntry(d.id, d.data));
      }
      const entries = await filterOutAlreadyRecordedEntries(db, manifestsCollName, manifestId, rawEntries);
      return {
        entries,
        nextCursor: page.hasMore
          ? encodeCursor({ phase: 1, docCursor: page.nextAfterCursor, stepCount: nextStep })
          : null,
        completed: !page.hasMore,
      };
    }
  }
}

export interface BuildRecordingPurgeManifestParams {
  db: any;
  bucket?: any;
  recordingId: string;
  executionId?: string;
  expectedLifecycleId?: string;
  expectedGeneration?: number;
  actor: RetentionActorContext;
  requiredCategories?: PurgeManifestResourceCategory[];
  /** Deprecated/rejected: caller-supplied exclusion proofs are never trusted. */
  exclusionProofs?: unknown;
  pageSize?: number;
  maxPagesPerCategory?: number;
  autoSeal?: boolean;
  requireGcsGeneration?: boolean;
  now?: Date | string | number;
  onAfterPageAppended?: (manifest: DurablePurgeManifestRecord, page: DurablePurgeManifestPage) => Promise<void>;
  recordingsCollectionName?: string;
  purgeGuardsCollectionName?: string;
  purgeExecutionsCollectionName?: string;
  legalHoldsCollectionName?: string;
  purgeManifestsCollectionName?: string;
}

export interface BuildRecordingPurgeManifestResult {
  manifest: DurablePurgeManifestRecord;
  manifestReference: PurgeManifestReference;
  sealed: boolean;
}

export async function buildRecordingPurgeManifestInventory(
  params: BuildRecordingPurgeManifestParams
): Promise<BuildRecordingPurgeManifestResult> {
  const { db, bucket, recordingId, actor } = params;
  const pageSize = Math.max(
    1,
    Math.min(MAX_MANIFEST_PAGE_SIZE, Math.min(MAX_MANIFEST_ENTRIES_PER_PAGE_DOC, params.pageSize ?? DEFAULT_MANIFEST_PAGE_SIZE))
  );
  const manifestsCollName = params.purgeManifestsCollectionName || RECORDING_PURGE_MANIFESTS_COLLECTION;

  const init = await initializePurgeManifest({
    db,
    recordingId,
    executionId: params.executionId,
    expectedLifecycleId: params.expectedLifecycleId,
    expectedGeneration: params.expectedGeneration,
    actor,
    requiredCategories: params.requiredCategories,
    exclusionProofs: params.exclusionProofs,
    now: params.now,
    recordingsCollectionName: params.recordingsCollectionName,
    purgeGuardsCollectionName: params.purgeGuardsCollectionName,
    purgeExecutionsCollectionName: params.purgeExecutionsCollectionName,
    legalHoldsCollectionName: params.legalHoldsCollectionName,
    purgeManifestsCollectionName: manifestsCollName,
  });

  let manifest = init.manifest;
  if (manifest.status === 'sealed') {
    return {
      manifest,
      manifestReference: toPurgeManifestReference(manifest),
      sealed: true,
    };
  }

  const recSnap = await db
    .collection(params.recordingsCollectionName || 'recordings')
    .doc(manifest.recordingId)
    .get();
  const recData =
    recSnap && recSnap.exists
      ? ((typeof recSnap.data === 'function' ? recSnap.data() : recSnap.data) as Partial<AudioToTextRecord>)
      : null;

  try {
    for (const category of manifest.requiredCategories) {
      let catState = manifest.categoryStates[category];
      if (catState?.status === 'completed') {
        continue;
      }

      let cursor: string | null = catState?.cursor ?? null;
      while (true) {
        const discovered = await discoverCategoryNextPage({
          db,
          bucket,
          manifestsCollName,
          manifestId: manifest.manifestId,
          category,
          recordingId: manifest.recordingId,
          lifecycleId: manifest.lifecycleId,
          ownerUserId: manifest.ownerUserId,
          organizationId: manifest.organizationId,
          recData,
          cursor,
          pageSize,
          requireGcsGeneration: params.requireGcsGeneration,
          maxPagesPerCategory: params.maxPagesPerCategory,
        });

        const pageIndex = manifest.pageCount + 1;
        const pageId = formatManifestPageId(pageIndex);

        const appendRes = await appendManifestInventoryPage({
          db,
          manifestId: manifest.manifestId,
          recordingId: manifest.recordingId,
          category,
          pageId,
          pageIndex,
          entries: discovered.entries,
          categoryCompleted: discovered.completed,
          cursor: discovered.nextCursor,
          expectedManifestGeneration: manifest.generation,
          actor,
          now: params.now,
          recordingsCollectionName: params.recordingsCollectionName,
          purgeGuardsCollectionName: params.purgeGuardsCollectionName,
          purgeExecutionsCollectionName: params.purgeExecutionsCollectionName,
          legalHoldsCollectionName: params.legalHoldsCollectionName,
          purgeManifestsCollectionName: manifestsCollName,
        });

        manifest = appendRes.manifest;
        cursor = discovered.nextCursor;

        if (params.onAfterPageAppended) {
          await params.onAfterPageAppended(manifest, appendRes.page);
        }

        if (discovered.completed) {
          break;
        }
      }
    }

    if (params.autoSeal === false) {
      return {
        manifest,
        manifestReference: toPurgeManifestReference(manifest),
        sealed: false,
      };
    }

    const sealRes = await sealPurgeManifest({
      db,
      manifestId: manifest.manifestId,
      recordingId: manifest.recordingId,
      expectedLifecycleId: manifest.lifecycleId,
      expectedExecutionId: manifest.executionId,
      expectedGeneration: manifest.executionGeneration,
      actor,
      now: params.now,
      recordingsCollectionName: params.recordingsCollectionName,
      purgeGuardsCollectionName: params.purgeGuardsCollectionName,
      purgeExecutionsCollectionName: params.purgeExecutionsCollectionName,
      legalHoldsCollectionName: params.legalHoldsCollectionName,
      purgeManifestsCollectionName: manifestsCollName,
    });

    return {
      manifest: sealRes.manifest,
      manifestReference: sealRes.manifestReference,
      sealed: true,
    };
  } catch (err: any) {
    const code = err instanceof PurgeManifestError ? err.code : 'RESOURCE_CATEGORY_INACCESSIBLE';
    if (TERMINAL_MANIFEST_ERROR_CODES.has(code)) {
      await markPurgeManifestFailed({
        db,
        manifestId: manifest.manifestId,
        recordingId: manifest.recordingId,
        expectedGeneration: manifest.generation,
        failureCode: code,
        failureMessage: err?.message ? String(err.message) : String(err),
        now: params.now,
        purgeManifestsCollectionName: manifestsCollName,
      });
    }
    throw err;
  }
}
