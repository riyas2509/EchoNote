import crypto from 'node:crypto';
import { FieldPath, Timestamp, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import {
  getCanonicalTaskMirrorDivergence,
  isTerminalResolution,
  isTerminalTask,
  normalizeTaskStatus,
} from './executionMetrics';
import { validateTaskDates, validateTaskSubTasks, validateTaskTitle } from './taskValidation';

export type MigrationSourceName = 'projectTasks' | 'projectSubcollections';

export type TaskMigrationOutcome =
  | 'created'
  | 'already_matching'
  | 'merged'
  | 'conflict'
  | 'invalid'
  | 'failed';

export type StoredResultOutcome = TaskMigrationOutcome | 'pending_apply';

export type TaskRetryState =
  | 'none'
  | 'retry_pending'
  | 'exhausted'
  | 'succeeded_after_retry'
  | 'permanent';

export interface TaskFieldDiff {
  field: string;
  canonicalValue: unknown;
  legacyValue: unknown;
  source: string;
}

export interface TaskConflictRecord {
  taskId: string;
  reason: string;
  sourcesPresent: string[];
  fieldDiffs: TaskFieldDiff[];
}

export interface TaskInvalidRecord {
  taskId: string;
  source: string;
  reasons: string[];
}

export interface TaskQuarantinedRecord extends TaskInvalidRecord {
  quarantineReason: string;
}

export interface TaskFailedRecord {
  taskId: string;
  source: string;
  error: string;
  attemptCount: number;
  retryable: boolean;
  retryState: TaskRetryState;
}

export interface DuplicateLogicalTaskCandidate {
  logicalKey: string;
  projectId: string;
  normalizedTitle: string;
  taskIds: string[];
}

export interface OwnershipMetadataIssue {
  taskId: string;
  source: string;
  issue: string;
}

export interface DiscoveredSourceRecord {
  sourceRecordId: string;
  sourcePath: string;
  taskId: string;
  sourceType: 'projectTasks' | 'projectSubcollection';
  expectedProjectId?: string;
  discoveredAt: string;
}

export interface StoredTaskMigrationRecord {
  taskId: string;
  sourceCount: number;
  sourcePathsSample: string[];
  sourcePathsTruncated: boolean;
  outcome: StoredResultOutcome;
  examinedCanonical: boolean;
  attemptCount: number;
  retryState: TaskRetryState;
  lastError?: string;
  conflict?: TaskConflictRecord;
  invalid?: TaskInvalidRecord;
  failed?: TaskFailedRecord;
  ownershipIssues?: OwnershipMetadataIssue[];
  logicalCandidate?: { projectId: string; normalizedTitle: string };
  logicalKey?: string;
  updatedAt: string;
}

export interface TaskMigrationCheckpoint {
  schemaVersion: 2;
  runId: string;
  status: 'running' | 'interrupted' | 'completed' | 'failed';
  dryRun: boolean;
  phase: 'discover_projectTasks' | 'discover_subcollections' | 'apply_tasks' | 'done';
  lastProjectTasksDocId: string | null;
  lastSubcollectionProjectId: string | null;
  lastSubcollectionTaskDocId: string | null;
  lastAppliedTaskId: string | null;
  pagesProcessed: number;
  config: {
    pageSize: number;
    maxTaskRetries: number;
    retryBackoffMs: number;
  };
  scanned: {
    projectTasks: number;
    projectSubcollections: number;
    canonicalExamined: number;
  };
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface TaskMigrationReport {
  reportVersion: 2;
  runId: string;
  dryRun: boolean;
  resumed: boolean;
  migrationCompleted: boolean;
  startedAt: string;
  completedAt: string;
  sourceCollections: {
    projectTasks: string;
    projects: string;
    subcollectionName: string;
  };
  destinationCollection: string;
  checkpointCollection: string;
  diagnosticSampleLimit: number;
  scanned: {
    projectTasks: number;
    projectSubcollections: number;
    canonicalExamined: number;
  };
  outcomes: {
    created: number;
    already_matching: number;
    merged: number;
    conflict: number;
    invalid: number;
    failed: number;
  };
  diagnosticCounts: {
    conflicts: number;
    invalidRecords: number;
    failedRecords: number;
    ownershipIssues: number;
    duplicateLogicalTaskGroups: number;
  };
  diagnosticsTruncated: {
    conflicts: boolean;
    invalidRecords: boolean;
    failedRecords: boolean;
    ownershipIssues: boolean;
    duplicateLogicalTaskCandidates: boolean;
  };
  conflicts: TaskConflictRecord[];
  invalidRecords: TaskInvalidRecord[];
  failedRecords: TaskFailedRecord[];
  duplicateLogicalTaskCandidates: DuplicateLogicalTaskCandidate[];
  ownershipIssues: OwnershipMetadataIssue[];
  checkpoint: TaskMigrationCheckpoint;
}

export type DiagnosticKind = 'conflicts' | 'invalid' | 'failed' | 'ownershipIssues' | 'all_results';

export interface MigrationDiagnosticsPage {
  runId: string;
  kind: DiagnosticKind;
  pageSize: number;
  nextCursor: string | null;
  hasMore: boolean;
  items: Array<
    | TaskConflictRecord
    | TaskInvalidRecord
    | TaskFailedRecord
    | OwnershipMetadataIssue
    | StoredTaskMigrationRecord
  >;
}

export interface TaskMigrationParityReport {
  verifiedAt: string;
  parityPassed: boolean;
  scanned: {
    projectTasks: number;
    projectSubcollections: number;
    canonicalTasks: number;
  };
  missingInCanonical: Array<{ taskId: string; source: string; projectId: string }>;
  fieldDivergences: TaskConflictRecord[];
  ownershipMismatches: OwnershipMetadataIssue[];
  invalidSourceRecords: TaskInvalidRecord[];
  quarantinedRecords: TaskQuarantinedRecord[];
  quarantinePolicyApplied: {
    approvedCount: number;
    reason: string | null;
  };
}

export interface RunTaskMigrationOptions {
  db: Firestore;
  runId?: string;
  dryRun?: boolean;
  execute?: boolean;
  resume?: boolean;
  pageSize?: number;
  maxPages?: number;
  maxTaskRetries?: number;
  retryBackoffMs?: number;
  maxSourcesPerTaskTransaction?: number;
  diagnosticSampleLimit?: number;
  leaseDurationMs?: number;
  collections?: {
    tasks?: string;
    projectTasks?: string;
    projects?: string;
    subcollectionTasks?: string;
    checkpoints?: string;
  };
  /** Test-only hook invoked after each page commit. */
  onPageProcessed?: (checkpoint: TaskMigrationCheckpoint) => Promise<void> | void;
  /** Test-only hook invoked right before entering each canonical task mutation transaction. */
  onBeforeTaskTransaction?: (taskId: string, attemptCount: number) => Promise<void> | void;
  /** Test-only hook invoked right before a discovery page transaction commits. */
  onBeforeDiscoveryPageCommit?: (phase: string, pageIndex: number) => Promise<void> | void;
  /** Test-only hook invoked inside db.runTransaction callbacks to test genuine Firestore retries & rollbacks. */
  onInsideTransactionAttempt?: (ctx: {
    kind: 'discovery' | 'apply' | 'checkpoint';
    taskId?: string;
    txAttempt: number;
  }) => Promise<void> | void;
}

export interface VerifyTaskMigrationOptions {
  db: Firestore;
  pageSize?: number;
  quarantinePolicy?: {
    approvedTaskIds?: string[];
    reason?: string;
  };
  collections?: {
    tasks?: string;
    projectTasks?: string;
    projects?: string;
    subcollectionTasks?: string;
  };
}

const MAX_BOUNDED_PAGE_SIZE = 100; // Ensures discovery tx writes <= 2*100 + 2 = 202 (< 500 limit)
const MAX_SOURCE_PATHS_SAMPLE = 20;
const DEFAULT_MAX_SOURCES_PER_TASK_TX = 200; // Keeps per-task tx reads <= 2*200 + 4 = 404 (< 500 ops / 10 MiB)
const DEFAULT_DIAGNOSTIC_SAMPLE_LIMIT = 50;

const KNOWN_TASK_STATUSES = new Set([
  'pending',
  'in_progress',
  'completed',
  'done',
  'cancelled',
  'canceled',
  'superseded',
]);

const CORE_COMPARED_FIELDS = [
  'title',
  'description',
  'assigneeEmail',
  'assigneeId',
  'priority',
  'startDate',
  'dueDate',
  'subTasks',
  'prerequisiteTaskIds',
  'completedAt',
  'completedBy',
  'cancelledAt',
  'cancelledBy',
  'supersededByTaskId',
  'supersededAt',
  'supersededBy',
] as const;

const RETRYABLE_GRPC_CODES = new Set<number | string>([
  2, // UNKNOWN
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED
  10, // ABORTED
  13, // INTERNAL
  14, // UNAVAILABLE
  'UNKNOWN',
  'DEADLINE_EXCEEDED',
  'RESOURCE_EXHAUSTED',
  'ABORTED',
  'INTERNAL',
  'UNAVAILABLE',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
]);

export function deriveSourceRecordId(sourcePath: string): string {
  return `src_${crypto.createHash('sha256').update(sourcePath).digest('hex').slice(0, 40)}`;
}

export function validateDiscoveredSourceMetadata(
  rec: Partial<DiscoveredSourceRecord> | null | undefined,
  config: {
    projectTasksCol: string;
    projectsCol: string;
    subcollectionTasksName: string;
  }
): { valid: true; reason?: undefined } | { valid: false; reason: string } {
  if (!rec || typeof rec !== 'object') {
    return { valid: false, reason: 'Source metadata record is missing or not an object' };
  }
  const sourcePath = typeof rec.sourcePath === 'string' ? rec.sourcePath : '';
  const sourceRecordId = typeof rec.sourceRecordId === 'string' ? rec.sourceRecordId : '';
  const taskId = typeof rec.taskId === 'string' ? rec.taskId : '';
  const sourceType = rec.sourceType;

  if (!sourcePath || sourcePath.trim() !== sourcePath || sourcePath.startsWith('/') || sourcePath.endsWith('/')) {
    return { valid: false, reason: `Invalid sourcePath '${sourcePath}'` };
  }
  const segments = sourcePath.split('/');
  if (segments.some((s) => !s || s.trim() !== s)) {
    return { valid: false, reason: `Malformed path segments in '${sourcePath}'` };
  }
  if (!taskId || taskId.trim() !== taskId || taskId.includes('/')) {
    return { valid: false, reason: `Invalid taskId '${taskId}'` };
  }
  if (sourceRecordId !== deriveSourceRecordId(sourcePath)) {
    return {
      valid: false,
      reason: `sourceRecordId '${sourceRecordId}' does not match derived hash for '${sourcePath}'`,
    };
  }
  if (segments[segments.length - 1] !== taskId) {
    return {
      valid: false,
      reason: `Final path segment '${segments[segments.length - 1]}' does not match taskId '${taskId}'`,
    };
  }

  if (sourceType === 'projectTasks') {
    if (segments.length !== 2 || segments[0] !== config.projectTasksCol) {
      return {
        valid: false,
        reason: `projectTasks sourcePath '${sourcePath}' does not match '${config.projectTasksCol}/{taskId}'`,
      };
    }
    if (rec.expectedProjectId !== undefined) {
      return {
        valid: false,
        reason: `projectTasks source must not set expectedProjectId (got '${String(rec.expectedProjectId)}')`,
      };
    }
    return { valid: true };
  }

  if (sourceType === 'projectSubcollection') {
    if (
      segments.length !== 4 ||
      segments[0] !== config.projectsCol ||
      segments[2] !== config.subcollectionTasksName
    ) {
      return {
        valid: false,
        reason: `projectSubcollection sourcePath '${sourcePath}' does not match '${config.projectsCol}/{projectId}/${config.subcollectionTasksName}/{taskId}'`,
      };
    }
    const pathProjectId = segments[1];
    if (!rec.expectedProjectId || typeof rec.expectedProjectId !== 'string' || rec.expectedProjectId !== pathProjectId) {
      return {
        valid: false,
        reason: `expectedProjectId '${String(rec.expectedProjectId)}' does not match path project '${pathProjectId}'`,
      };
    }
    return { valid: true };
  }

  return { valid: false, reason: `Unrecognized sourceType '${String(sourceType)}'` };
}

export function classifyMigrationFailure(err: any): { retryable: boolean; message: string } {
  const message = err?.message || String(err);
  if (err?.retryable === false) {
    return { retryable: false, message };
  }
  if (err?.retryable === true) {
    return { retryable: true, message };
  }
  if (err?.code !== undefined && RETRYABLE_GRPC_CODES.has(err.code)) {
    return { retryable: true, message };
  }
  if (/\b(ABORTED|UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|ECONNRESET|ETIMEDOUT)\b/i.test(message)) {
    return { retryable: true, message };
  }
  return { retryable: false, message };
}

function normalizeTimestampValue(val: unknown): unknown {
  if (val && typeof val === 'object' && typeof (val as any).toDate === 'function') {
    try {
      return (val as Timestamp).toDate().toISOString();
    } catch {
      return val;
    }
  }
  return val;
}

function stableNormalizeForCompare(val: unknown): unknown {
  const tsNorm = normalizeTimestampValue(val);
  if (Array.isArray(tsNorm)) {
    return tsNorm.map((item) => stableNormalizeForCompare(item));
  }
  if (tsNorm && typeof tsNorm === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(tsNorm as Record<string, unknown>).sort()) {
      const v = (tsNorm as Record<string, unknown>)[k];
      if (v !== undefined) {
        out[k] = stableNormalizeForCompare(v);
      }
    }
    return out;
  }
  return tsNorm;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(stableNormalizeForCompare(a)) === JSON.stringify(stableNormalizeForCompare(b));
}

function isNonEmptyValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function extractOrgId(data: Record<string, any> | null | undefined): string {
  if (!data) return '';
  const raw = data.organizationId ?? data.orgId ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function activityEntryKey(entry: any): string {
  if (!entry || typeof entry !== 'object') return JSON.stringify(entry);
  if (typeof entry.idempotencyKey === 'string' && entry.idempotencyKey.trim()) {
    return `idem:${entry.idempotencyKey.trim()}`;
  }
  if (typeof entry.id === 'string' && entry.id.trim()) {
    return `id:${entry.id.trim()}`;
  }
  const action = typeof entry.action === 'string' ? entry.action.trim() : '';
  const performedBy = typeof entry.performedBy === 'string' ? entry.performedBy.trim() : '';
  const timestamp = String(normalizeTimestampValue(entry.timestamp) ?? '');
  const details = typeof entry.details === 'string' ? entry.details.trim() : '';
  return `sig:${action}|${performedBy}|${timestamp}|${details}`;
}

export function deduplicateActivityHistory(
  primary: unknown,
  secondary: unknown
): { merged: any[]; addedCount: number } {
  const baseList = Array.isArray(primary) ? [...primary] : [];
  const extraList = Array.isArray(secondary) ? secondary : [];
  const seen = new Set<string>();
  const merged: any[] = [];

  for (const item of baseList) {
    if (!item || typeof item !== 'object') continue;
    const key = activityEntryKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }

  let addedCount = 0;
  for (const item of extraList) {
    if (!item || typeof item !== 'object') continue;
    const key = activityEntryKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
      addedCount++;
    }
  }

  return { merged, addedCount };
}

function validateTaskShape(
  taskId: string,
  data: Record<string, any>,
  expectedProjectId?: string
): { valid: boolean; reasons: string[]; projectId: string; orgId: string } {
  const reasons: string[] = [];
  if (!taskId || typeof taskId !== 'string' || taskId.trim().length === 0 || taskId.includes('/')) {
    reasons.push('Invalid or empty taskId');
  }

  const rawProjId = typeof data.projectId === 'string' ? data.projectId.trim() : '';
  const effectiveProjId = rawProjId || (expectedProjectId ? expectedProjectId.trim() : '');
  if (!effectiveProjId) {
    reasons.push('Missing projectId');
  } else if (expectedProjectId && rawProjId && rawProjId !== expectedProjectId.trim()) {
    reasons.push(`Subcollection projectId mismatch: doc has '${rawProjId}', parent has '${expectedProjectId}'`);
  }

  const titleCheck = validateTaskTitle(data.title);
  if (!titleCheck.valid) {
    reasons.push(titleCheck.error || 'Missing or invalid title');
  }

  const normStatus = normalizeTaskStatus(data.status);
  if (!normStatus || !KNOWN_TASK_STATUSES.has(normStatus)) {
    reasons.push(`Missing or unrecognized status: '${String(data.status ?? '')}'`);
  }

  if (data.startDate !== undefined || data.dueDate !== undefined) {
    const dateCheck = validateTaskDates(
      typeof data.startDate === 'string' ? data.startDate : (normalizeTimestampValue(data.startDate) as string | undefined),
      typeof data.dueDate === 'string' ? data.dueDate : (normalizeTimestampValue(data.dueDate) as string | undefined)
    );
    if (!dateCheck.valid) {
      reasons.push(dateCheck.error || 'Invalid task dates');
    }
  }

  if (data.subTasks !== undefined) {
    const subCheck = validateTaskSubTasks(data.subTasks);
    if (!subCheck.valid) {
      reasons.push(subCheck.error || 'Invalid subTasks');
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
    projectId: effectiveProjId,
    orgId: extractOrgId(data),
  };
}

function compareRecordsForConflicts(
  taskId: string,
  canonicalData: Record<string, any> | null,
  legacyRecords: Array<{
    source: string;
    data: Record<string, any>;
    expectedProjectId?: string;
    parentProjectOrgId?: string;
  }>
): {
  conflicts: TaskFieldDiff[];
  ownershipReason: string | null;
} {
  const diffs: TaskFieldDiff[] = [];

  const allNamed: Array<{ source: string; data: Record<string, any>; projectId: string; orgId: string }> = [];
  if (canonicalData) {
    allNamed.push({
      source: 'tasks',
      data: canonicalData,
      projectId: typeof canonicalData.projectId === 'string' ? canonicalData.projectId.trim() : '',
      orgId: extractOrgId(canonicalData),
    });
  }
  for (const leg of legacyRecords) {
    const legProj =
      (typeof leg.data.projectId === 'string' && leg.data.projectId.trim()) ||
      (leg.expectedProjectId ? leg.expectedProjectId.trim() : '');
    const legOrg = extractOrgId(leg.data);
    if (leg.parentProjectOrgId && legOrg && leg.parentProjectOrgId !== legOrg) {
      return {
        conflicts: [
          {
            field: 'organizationId',
            canonicalValue: leg.parentProjectOrgId,
            legacyValue: legOrg,
            source: `${leg.source} vs parent project`,
          },
        ],
        ownershipReason: 'Cross-organization ownership conflict between task and parent project',
      };
    }
    allNamed.push({
      source: leg.source,
      data: leg.data,
      projectId: legProj,
      orgId: legOrg,
    });
  }

  const projectIds = new Set(allNamed.map((r) => r.projectId).filter(Boolean));
  if (projectIds.size > 1) {
    return {
      conflicts: [
        {
          field: 'projectId',
          canonicalValue: canonicalData?.projectId ?? null,
          legacyValue: legacyRecords.map((l) => ({ source: l.source, projectId: l.data.projectId ?? l.expectedProjectId })),
          source: legacyRecords.map((l) => l.source).join(','),
        },
      ],
      ownershipReason: 'Cross-project ownership conflict across task records',
    };
  }

  const expectedProjectIds = new Set(
    legacyRecords.map((l) => l.expectedProjectId?.trim()).filter(Boolean) as string[]
  );
  if (expectedProjectIds.size > 1) {
    return {
      conflicts: [
        {
          field: 'subcollectionParentProject',
          canonicalValue: canonicalData?.projectId ?? null,
          legacyValue: legacyRecords.map((l) => ({ source: l.source, expectedProjectId: l.expectedProjectId })),
          source: legacyRecords.map((l) => l.source).join(','),
        },
      ],
      ownershipReason: 'Task ID exists under multiple distinct project subcollections',
    };
  }

  const orgIds = new Set(allNamed.map((r) => r.orgId).filter(Boolean));
  if (orgIds.size > 1) {
    return {
      conflicts: [
        {
          field: 'organizationId',
          canonicalValue: canonicalData ? extractOrgId(canonicalData) : null,
          legacyValue: legacyRecords.map((l) => ({ source: l.source, orgId: extractOrgId(l.data) })),
          source: legacyRecords.map((l) => l.source).join(','),
        },
      ],
      ownershipReason: 'Cross-organization ownership conflict across task records',
    };
  }

  const reference = allNamed[0];
  for (let i = 1; i < allNamed.length; i++) {
    const other = allNamed[i];
    const checkCreatedBy = Boolean(reference.data.createdBy && other.data.createdBy);
    const divergence = getCanonicalTaskMirrorDivergence(
      { ...reference.data, projectId: reference.projectId },
      { ...other.data, projectId: other.projectId },
      { checkCreatedBy }
    );
    if (divergence) {
      diffs.push({
        field: 'mirror_lifecycle_or_identity',
        canonicalValue: {
          status: reference.data.status,
          resolution: reference.data.resolution?.outcome ?? reference.data.resolutionOutcome ?? null,
          createdBy: reference.data.createdBy ?? null,
        },
        legacyValue: {
          status: other.data.status,
          resolution: other.data.resolution?.outcome ?? other.data.resolutionOutcome ?? null,
          createdBy: other.data.createdBy ?? null,
        },
        source: `${reference.source} vs ${other.source}: ${divergence}`,
      });
    }

    for (const field of CORE_COMPARED_FIELDS) {
      const refVal = reference.data[field];
      const othVal = other.data[field];
      if (isNonEmptyValue(refVal) && isNonEmptyValue(othVal) && !valuesEqual(refVal, othVal)) {
        diffs.push({
          field,
          canonicalValue: normalizeTimestampValue(refVal),
          legacyValue: normalizeTimestampValue(othVal),
          source: `${reference.source} vs ${other.source}`,
        });
      }
    }

    if (
      isTerminalResolution(reference.data) !== isTerminalResolution(other.data) ||
      isTerminalTask(reference.data) !== isTerminalTask(other.data)
    ) {
      diffs.push({
        field: 'terminalState',
        canonicalValue: isTerminalTask(reference.data),
        legacyValue: isTerminalTask(other.data),
        source: `${reference.source} vs ${other.source}`,
      });
    }
  }

  return {
    conflicts: diffs,
    ownershipReason: diffs.length > 0 ? diffs.map((d) => `${d.field} (${d.source})`).join('; ') : null,
  };
}

function buildCanonicalCreatePayload(
  taskId: string,
  legacyRecords: Array<{ source: string; data: Record<string, any>; expectedProjectId?: string }>
): Record<string, any> {
  const ordered = [...legacyRecords].sort((a, b) => {
    if (a.source === 'projectTasks' && b.source !== 'projectTasks') return 1;
    if (b.source === 'projectTasks' && a.source !== 'projectTasks') return -1;
    return a.source.localeCompare(b.source);
  });

  const merged: Record<string, any> = {};
  let mergedActivity: any[] = [];
  let derivedProjectId = '';
  let derivedOrgId = '';

  for (const rec of ordered) {
    const d = rec.data;
    if (!derivedProjectId) {
      derivedProjectId =
        (typeof d.projectId === 'string' && d.projectId.trim()) ||
        (rec.expectedProjectId ? rec.expectedProjectId.trim() : '');
    }
    if (!derivedOrgId) {
      derivedOrgId = extractOrgId(d);
    }

    for (const [k, v] of Object.entries(d)) {
      if (v === undefined) continue;
      if (k === 'activityHistory') {
        mergedActivity = deduplicateActivityHistory(mergedActivity, v).merged;
      } else if (merged[k] === undefined || isNonEmptyValue(v)) {
        merged[k] = v;
      }
    }
  }

  merged.id = taskId;
  if (derivedProjectId) {
    merged.projectId = derivedProjectId;
  }
  if (derivedOrgId && !merged.organizationId) {
    merged.organizationId = derivedOrgId;
  }
  if (Array.isArray(merged.activityHistory) || mergedActivity.length > 0) {
    merged.activityHistory = mergedActivity;
  }

  return merged;
}

function buildAdditiveMergeUpdates(
  taskId: string,
  canonicalData: Record<string, any>,
  legacyRecords: Array<{ source: string; data: Record<string, any>; expectedProjectId?: string }>
): Record<string, any> | null {
  const updates: Record<string, any> = {};
  let hasChanges = false;

  if (!canonicalData.id) {
    updates.id = taskId;
    hasChanges = true;
  }

  const canonicalOrgId = extractOrgId(canonicalData);
  if (!canonicalOrgId) {
    for (const rec of legacyRecords) {
      const legOrgId = extractOrgId(rec.data);
      if (legOrgId) {
        updates.organizationId = legOrgId;
        hasChanges = true;
        break;
      }
    }
  }

  let currentActivity = Array.isArray(canonicalData.activityHistory) ? [...canonicalData.activityHistory] : [];
  let activityAdded = 0;

  for (const rec of legacyRecords) {
    const d = rec.data;
    for (const [k, v] of Object.entries(d)) {
      if (k === 'id' || k === 'orgId' || v === undefined) continue;
      if (k === 'activityHistory') {
        const res = deduplicateActivityHistory(currentActivity, v);
        currentActivity = res.merged;
        activityAdded += res.addedCount;
        continue;
      }
      if (!isNonEmptyValue(canonicalData[k]) && isNonEmptyValue(v)) {
        if (!isNonEmptyValue(updates[k])) {
          updates[k] = v;
          hasChanges = true;
        }
      }
    }
  }

  if (activityAdded > 0) {
    updates.activityHistory = currentActivity;
    hasChanges = true;
  }

  return hasChanges ? updates : null;
}

export async function aggregateMigrationReportFromResults(params: {
  checkpoint: TaskMigrationCheckpoint;
  dryRun: boolean;
  resumed: boolean;
  migrationCompleted: boolean;
  sourceCollections: { projectTasks: string; projects: string; subcollectionName: string };
  destinationCollection: string;
  checkpointCollection: string;
  readResultsPage: (cursor: string | null, limit: number) => Promise<StoredTaskMigrationRecord[]>;
  readResultsByLogicalKeyPage?: (
    cursor: { logicalKey: string; taskId: string; docSnap?: any } | null,
    limit: number
  ) => Promise<Array<{ taskId: string; logicalKey: string; logicalCandidate: { projectId: string; normalizedTitle: string }; docSnap?: any }>>;
  pageSize?: number;
  diagnosticSampleLimit?: number;
}): Promise<TaskMigrationReport> {
  const outcomes = {
    created: 0,
    already_matching: 0,
    merged: 0,
    conflict: 0,
    invalid: 0,
    failed: 0,
  };
  const diagnosticSampleLimit = Math.min(
    Math.max(params.diagnosticSampleLimit ?? DEFAULT_DIAGNOSTIC_SAMPLE_LIMIT, 1),
    200
  );
  const diagnosticCounts = {
    conflicts: 0,
    invalidRecords: 0,
    failedRecords: 0,
    ownershipIssues: 0,
    duplicateLogicalTaskGroups: 0,
  };
  const conflicts: TaskConflictRecord[] = [];
  const invalidRecords: TaskInvalidRecord[] = [];
  const failedRecords: TaskFailedRecord[] = [];
  const ownershipIssues: OwnershipMetadataIssue[] = [];
  const duplicateLogicalTaskCandidates: DuplicateLogicalTaskCandidate[] = [];
  const pageSize = Math.min(Math.max(params.pageSize ?? 100, 1), MAX_BOUNDED_PAGE_SIZE);

  let cursor: string | null = null;
  while (true) {
    const page = await params.readResultsPage(cursor, pageSize);
    if (page.length === 0) break;

    for (const rec of page) {
      if (rec.outcome !== 'pending_apply') {
        outcomes[rec.outcome]++;
      }
      if (rec.conflict) {
        diagnosticCounts.conflicts++;
        if (conflicts.length < diagnosticSampleLimit) conflicts.push(rec.conflict);
      }
      if (rec.invalid) {
        diagnosticCounts.invalidRecords++;
        if (invalidRecords.length < diagnosticSampleLimit) invalidRecords.push(rec.invalid);
      }
      if (rec.failed) {
        diagnosticCounts.failedRecords++;
        if (failedRecords.length < diagnosticSampleLimit) failedRecords.push(rec.failed);
      }
      if (rec.ownershipIssues && rec.ownershipIssues.length > 0) {
        diagnosticCounts.ownershipIssues += rec.ownershipIssues.length;
        for (const oi of rec.ownershipIssues) {
          if (ownershipIssues.length < diagnosticSampleLimit) ownershipIssues.push(oi);
        }
      }
    }

    cursor = page[page.length - 1].taskId;
    if (page.length < pageSize) break;
  }

  // Stream logicalKey-ordered results to count duplicate logical-task groups in O(1) memory
  if (params.readResultsByLogicalKeyPage) {
    let lkCursor: { logicalKey: string; taskId: string; docSnap?: any } | null = null;
    let currentKey: string | null = null;
    let currentProjectId = '';
    let currentTitle = '';
    let currentTaskIds: string[] = [];

    const flushLogicalGroup = () => {
      if (currentKey && currentTaskIds.length > 1) {
        diagnosticCounts.duplicateLogicalTaskGroups++;
        if (duplicateLogicalTaskCandidates.length < diagnosticSampleLimit) {
          duplicateLogicalTaskCandidates.push({
            logicalKey: currentKey,
            projectId: currentProjectId,
            normalizedTitle: currentTitle,
            taskIds: [...currentTaskIds].sort(),
          });
        }
      }
    };

    while (true) {
      const lkPage = await params.readResultsByLogicalKeyPage(lkCursor, pageSize);
      if (lkPage.length === 0) break;

      for (const item of lkPage) {
        if (item.logicalKey !== currentKey) {
          flushLogicalGroup();
          currentKey = item.logicalKey;
          currentProjectId = item.logicalCandidate.projectId;
          currentTitle = item.logicalCandidate.normalizedTitle;
          currentTaskIds = [item.taskId];
        } else {
          if (currentTaskIds.length <= diagnosticSampleLimit) {
            currentTaskIds.push(item.taskId);
          }
        }
      }

      const last = lkPage[lkPage.length - 1];
      lkCursor = { logicalKey: last.logicalKey, taskId: last.taskId, docSnap: last.docSnap };
      if (lkPage.length < pageSize) break;
    }
    flushLogicalGroup();
  }

  return {
    reportVersion: 2,
    runId: params.checkpoint.runId,
    dryRun: params.dryRun,
    resumed: params.resumed,
    migrationCompleted: params.migrationCompleted,
    startedAt: params.checkpoint.startedAt,
    completedAt: params.checkpoint.completedAt || params.checkpoint.updatedAt,
    sourceCollections: params.sourceCollections,
    destinationCollection: params.destinationCollection,
    checkpointCollection: params.checkpointCollection,
    diagnosticSampleLimit,
    scanned: { ...params.checkpoint.scanned },
    outcomes,
    diagnosticCounts,
    diagnosticsTruncated: {
      conflicts: diagnosticCounts.conflicts > conflicts.length,
      invalidRecords: diagnosticCounts.invalidRecords > invalidRecords.length,
      failedRecords: diagnosticCounts.failedRecords > failedRecords.length,
      ownershipIssues: diagnosticCounts.ownershipIssues > ownershipIssues.length,
      duplicateLogicalTaskCandidates:
        diagnosticCounts.duplicateLogicalTaskGroups > duplicateLogicalTaskCandidates.length,
    },
    conflicts,
    invalidRecords,
    failedRecords,
    duplicateLogicalTaskCandidates,
    ownershipIssues,
    checkpoint: params.checkpoint,
  };
}

export interface ParsedOwnershipDiagnosticsCursor {
  docId: string;
  mode: 'at' | 'after';
  issueIndex: number;
}

const DIAGNOSTICS_CURSOR_VERSION_PREFIX_RE = /^v\d+:/;
const OWNERSHIP_CURSOR_V2_PREFIX = 'v2:ownership:';

export function encodeOwnershipDiagnosticsCursor(params: {
  docId: string;
  mode: 'at' | 'after';
  issueIndex: number;
}): string {
  if (!params.docId || typeof params.docId !== 'string' || params.docId.includes('/')) {
    throw new Error(`[Migration Diagnostics Error]: Invalid cursor docId "${params.docId}".`);
  }
  if (!Number.isInteger(params.issueIndex) || params.issueIndex < 0) {
    throw new Error(`[Migration Diagnostics Error]: Invalid cursor issueIndex "${params.issueIndex}".`);
  }
  if (params.mode === 'after' && params.issueIndex !== 0) {
    throw new Error('[Migration Diagnostics Error]: "after" cursor must have issueIndex 0.');
  }
  const payload = Buffer.from(
    JSON.stringify({
      v: 2,
      kind: 'ownershipIssues',
      docId: params.docId,
      mode: params.mode,
      issueIndex: params.issueIndex,
    }),
    'utf8'
  ).toString('base64url');
  return `${OWNERSHIP_CURSOR_V2_PREFIX}${payload}`;
}

export function parseDiagnosticsCursor(
  cursor: string | null | undefined,
  kind: DiagnosticKind
): ParsedOwnershipDiagnosticsCursor | null {
  if (cursor === null || cursor === undefined) {
    return null;
  }
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.trim() !== cursor) {
    throw new Error(
      '[Migration Diagnostics Error]: Malformed diagnostics cursor: expected a non-empty string without leading or trailing whitespace.'
    );
  }

  if (DIAGNOSTICS_CURSOR_VERSION_PREFIX_RE.test(cursor)) {
    if (!cursor.startsWith(OWNERSHIP_CURSOR_V2_PREFIX)) {
      throw new Error(
        `[Migration Diagnostics Error]: Unsupported or malformed versioned diagnostics cursor "${cursor}".`
      );
    }
    if (kind !== 'ownershipIssues') {
      throw new Error(
        `[Migration Diagnostics Error]: Incompatible diagnostics cursor: ownershipIssues cursor cannot be used for kind "${kind}".`
      );
    }
    const encoded = cursor.slice(OWNERSHIP_CURSOR_V2_PREFIX.length);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new Error('[Migration Diagnostics Error]: Malformed ownershipIssues cursor encoding.');
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      throw new Error('[Migration Diagnostics Error]: Malformed ownershipIssues cursor payload.');
    }
    if (!decoded || typeof decoded !== 'object') {
      throw new Error('[Migration Diagnostics Error]: Malformed ownershipIssues cursor object.');
    }
    const obj = decoded as Record<string, unknown>;
    if (
      obj.v !== 2 ||
      obj.kind !== 'ownershipIssues' ||
      typeof obj.docId !== 'string' ||
      obj.docId.length === 0 ||
      obj.docId.includes('/') ||
      (obj.mode !== 'at' && obj.mode !== 'after') ||
      typeof obj.issueIndex !== 'number' ||
      !Number.isInteger(obj.issueIndex) ||
      obj.issueIndex < 0 ||
      (obj.mode === 'after' && obj.issueIndex !== 0)
    ) {
      throw new Error('[Migration Diagnostics Error]: Invalid ownershipIssues cursor fields.');
    }
    return {
      docId: obj.docId,
      mode: obj.mode,
      issueIndex: obj.issueIndex,
    };
  }

  if (cursor.includes('/')) {
    throw new Error(
      `[Migration Diagnostics Error]: Malformed diagnostics cursor "${cursor}": document ID cannot contain "/".`
    );
  }

  return {
    docId: cursor,
    mode: 'after',
    issueIndex: 0,
  };
}

/**
 * Read-only paginated diagnostic reader over run-scoped `results/{taskId}` documents.
 * Uses bounded page reads and O(pageSize) memory so operators can inspect every diagnostic record.
 * For `ownershipIssues`, supports lossless intra-document continuation via versioned `v2:ownership:` cursors
 * while preserving backward compatibility for legacy plain `docId` cursors (`mode: 'after'`).
 */
export async function readMigrationDiagnosticsPage(options: {
  db: Firestore;
  runId: string;
  kind: DiagnosticKind;
  pageSize?: number;
  cursor?: string | null;
  checkpointsCol?: string;
}): Promise<MigrationDiagnosticsPage> {
  const checkpointsCol = options.checkpointsCol ?? 'taskMigrationCheckpoints';
  const pageSize = Math.min(Math.max(options.pageSize ?? 50, 1), MAX_BOUNDED_PAGE_SIZE);
  const resultsCol = options.db.collection(checkpointsCol).doc(options.runId).collection('results');

  const parsedCursor = parseDiagnosticsCursor(options.cursor, options.kind);
  const items: MigrationDiagnosticsPage['items'] = [];

  if (options.kind === 'ownershipIssues') {
    let cursorMode: 'start' | 'at' | 'after' = parsedCursor ? parsedCursor.mode : 'start';
    let scanDocId: string | null = parsedCursor ? parsedCursor.docId : null;
    let pendingIssueIndex = parsedCursor ? parsedCursor.issueIndex : 0;
    let nextCursor: string | null = null;
    let hasMore = false;

    while (items.length < pageSize) {
      const fetchLimit = pageSize + 1;
      let q = resultsCol.orderBy(FieldPath.documentId()).limit(fetchLimit);
      if (cursorMode === 'at' && scanDocId) {
        q = q.startAt(scanDocId);
      } else if (cursorMode === 'after' && scanDocId) {
        q = q.startAfter(scanDocId);
      }
      const snap = await q.get();

      if (cursorMode === 'at' && scanDocId) {
        if (snap.empty || snap.docs[0].id !== scanDocId) {
          throw new Error(
            `[Migration Diagnostics Error]: Stale ownershipIssues cursor: document "${scanDocId}" was not found.`
          );
        }
      }

      if (snap.empty) {
        hasMore = false;
        nextCursor = null;
        break;
      }

      for (let i = 0; i < snap.docs.length; i++) {
        const docSnap = snap.docs[i];
        const rec = docSnap.data() as StoredTaskMigrationRecord;
        const issues = Array.isArray(rec.ownershipIssues) ? rec.ownershipIssues : [];
        const startIdx = cursorMode === 'at' && i === 0 ? pendingIssueIndex : 0;

        if (cursorMode === 'at' && i === 0 && startIdx >= issues.length) {
          throw new Error(
            `[Migration Diagnostics Error]: Stale ownershipIssues cursor: issueIndex ${startIdx} is out of bounds for document "${docSnap.id}" (length ${issues.length}).`
          );
        }

        if (issues.length > startIdx) {
          const remainingCapacity = pageSize - items.length;
          const slice = issues.slice(startIdx, startIdx + remainingCapacity);
          items.push(...slice);
          const nextIdx = startIdx + slice.length;

          if (items.length >= pageSize) {
            if (nextIdx < issues.length) {
              hasMore = true;
              nextCursor = encodeOwnershipDiagnosticsCursor({
                docId: docSnap.id,
                mode: 'at',
                issueIndex: nextIdx,
              });
            } else {
              let moreDocsExist = i < snap.docs.length - 1;
              if (!moreDocsExist && snap.size === fetchLimit) {
                const probeSnap = await resultsCol
                  .orderBy(FieldPath.documentId())
                  .startAfter(docSnap.id)
                  .limit(1)
                  .get();
                moreDocsExist = !probeSnap.empty;
              }
              hasMore = moreDocsExist;
              nextCursor = hasMore
                ? encodeOwnershipDiagnosticsCursor({
                    docId: docSnap.id,
                    mode: 'after',
                    issueIndex: 0,
                  })
                : null;
            }
            break;
          }
        }
      }

      if (items.length >= pageSize) break;
      if (snap.size < fetchLimit) {
        hasMore = false;
        nextCursor = null;
        break;
      }
      scanDocId = snap.docs[snap.docs.length - 1].id;
      cursorMode = 'after';
      pendingIssueIndex = 0;
    }

    return {
      runId: options.runId,
      kind: options.kind,
      pageSize,
      nextCursor: hasMore ? nextCursor : null,
      hasMore,
      items,
    };
  }

  let scanCursor: string | null = parsedCursor ? parsedCursor.docId : null;
  let lastDocId: string | null = null;
  let hasMore = false;

  // Bounded scan: advance until we collect up to pageSize matching items or reach end of results
  while (items.length < pageSize) {
    let q = resultsCol.orderBy(FieldPath.documentId()).limit(pageSize);
    if (scanCursor) {
      q = q.startAfter(scanCursor);
    }
    const snap = await q.get();
    if (snap.empty) {
      hasMore = false;
      break;
    }

    for (let i = 0; i < snap.docs.length; i++) {
      const docSnap = snap.docs[i];
      const rec = docSnap.data() as StoredTaskMigrationRecord;
      lastDocId = docSnap.id;

      if (options.kind === 'all_results') {
        items.push(rec);
      } else if (options.kind === 'conflicts' && rec.conflict) {
        items.push(rec.conflict);
      } else if (options.kind === 'invalid' && rec.invalid) {
        items.push(rec.invalid);
      } else if (options.kind === 'failed' && rec.failed) {
        items.push(rec.failed);
      }

      if (items.length >= pageSize) {
        const remainingInPage = i < snap.docs.length - 1;
        hasMore = remainingInPage || snap.size === pageSize;
        break;
      }
    }

    if (items.length >= pageSize) break;
    scanCursor = snap.docs[snap.docs.length - 1].id;
    if (snap.size < pageSize) {
      hasMore = false;
      break;
    }
  }

  return {
    runId: options.runId,
    kind: options.kind,
    pageSize,
    nextCursor: hasMore ? lastDocId : null,
    hasMore,
    items,
  };
}

export async function runControlledTaskMigration(
  options: RunTaskMigrationOptions
): Promise<TaskMigrationReport> {
  const db = options.db;
  const dryRun = options.execute === true ? (options.dryRun === true) : (options.dryRun ?? true);
  const resume = options.resume === true;
  const pageSize = Math.min(Math.max(options.pageSize ?? 50, 1), MAX_BOUNDED_PAGE_SIZE);
  const maxTaskRetries = Math.min(Math.max(options.maxTaskRetries ?? 3, 1), 10);
  const retryBackoffMs = Math.max(options.retryBackoffMs ?? 25, 0);
  const maxSourcesPerTask = Math.min(
    Math.max(options.maxSourcesPerTaskTransaction ?? DEFAULT_MAX_SOURCES_PER_TASK_TX, 1),
    240
  );
  const leaseDurationMs = Math.max(options.leaseDurationMs ?? 5 * 60 * 1000, 1_000);

  const tasksCol = options.collections?.tasks ?? 'tasks';
  const projectTasksCol = options.collections?.projectTasks ?? 'projectTasks';
  const projectsCol = options.collections?.projects ?? 'projects';
  const subcollectionTasksName = options.collections?.subcollectionTasks ?? 'tasks';
  const checkpointsCol = options.collections?.checkpoints ?? 'taskMigrationCheckpoints';

  const runId =
    options.runId?.trim() ||
    `task_mig_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const workerId = `worker_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const startedAt = new Date().toISOString();

  const checkpointRef = db.collection(checkpointsCol).doc(runId);
  const sourcesSubCol = checkpointRef.collection('sources');
  const resultsSubCol = checkpointRef.collection('results');
  const lockRef = db.collection(checkpointsCol).doc('_active_lock');

  let checkpoint: TaskMigrationCheckpoint = {
    schemaVersion: 2,
    runId,
    status: 'running',
    dryRun,
    phase: 'discover_projectTasks',
    lastProjectTasksDocId: null,
    lastSubcollectionProjectId: null,
    lastSubcollectionTaskDocId: null,
    lastAppliedTaskId: null,
    pagesProcessed: 0,
    config: {
      pageSize,
      maxTaskRetries,
      retryBackoffMs,
    },
    scanned: {
      projectTasks: 0,
      projectSubcollections: 0,
      canonicalExamined: 0,
    },
    startedAt,
    updatedAt: startedAt,
  };

  if (!dryRun) {
    checkpoint = await db.runTransaction(async (tx) => {
      const [lockSnap, cpSnap] = await Promise.all([tx.get(lockRef), tx.get(checkpointRef)]);
      const nowMs = Date.now();

      if (lockSnap.exists) {
        const lockData = lockSnap.data() || {};
        const lockExpiresMs = Date.parse(String(lockData.leaseExpiresAt || ''));
        const isActiveUnexpiredLock =
          lockData.status === 'running' &&
          Number.isFinite(lockExpiresMs) &&
          lockExpiresMs > nowMs;
        if (isActiveUnexpiredLock) {
          const isSameRun = lockData.runId === runId;
          const err: any = new Error(
            isSameRun
              ? `Concurrent worker '${lockData.workerId || 'unknown'}' already holds active lock for run '${runId}' until ${lockData.leaseExpiresAt}.`
              : `Concurrent migration run '${lockData.runId}' holds active lock until ${lockData.leaseExpiresAt}.`
          );
          err.code = 'CONCURRENT_MIGRATION_CONFLICT';
          throw err;
        }
      }

      let nextCp: TaskMigrationCheckpoint = structuredClone(checkpoint);
      if (resume && cpSnap.exists) {
        const existingCp = cpSnap.data() as TaskMigrationCheckpoint;
        let nextPhase = existingCp.phase;
        if (existingCp.phase === 'done') {
          const retryPendingSnap = await tx.get(
            resultsSubCol.where('retryState', '==', 'retry_pending').limit(1)
          );
          if (!retryPendingSnap.empty) {
            nextPhase = 'apply_tasks';
          }
        }
        nextCp = {
          ...existingCp,
          schemaVersion: 2,
          scanned: existingCp.scanned ?? { projectTasks: 0, projectSubcollections: 0, canonicalExamined: 0 },
          lastAppliedTaskId:
            nextPhase === 'apply_tasks' && existingCp.phase === 'done'
              ? null
              : (existingCp.lastAppliedTaskId ?? null),
          phase: nextPhase,
          status: 'running',
          dryRun,
          updatedAt: new Date().toISOString(),
        };
      } else if (resume && !cpSnap.exists) {
        const err: any = new Error(`Cannot resume migration run '${runId}': checkpoint not found.`);
        err.code = 'CHECKPOINT_NOT_FOUND';
        throw err;
      }

      tx.set(lockRef, {
        runId,
        workerId,
        status: 'running',
        dryRun,
        acquiredAt: new Date().toISOString(),
        leaseExpiresAt: new Date(nowMs + leaseDurationMs).toISOString(),
      });
      tx.set(checkpointRef, nextCp);
      return nextCp;
    });
  }

  // Dry-run in-memory stores (never persisted)
  const dryRunSources = new Map<string, DiscoveredSourceRecord>();
  const dryRunResults = new Map<string, StoredTaskMigrationRecord>();

  const assertLockValidInTx = (lockData: Record<string, any> | undefined) => {
    if (!lockData) {
      throw Object.assign(new Error('Migration lock missing during task transaction.'), {
        code: 'MIGRATION_LOCK_FENCING_ERROR',
      });
    }
    if (lockData.runId !== runId) {
      throw Object.assign(
        new Error(`Migration lock replaced by run '${String(lockData.runId)}' (expected '${runId}').`),
        { code: 'MIGRATION_LOCK_FENCING_ERROR' }
      );
    }
    if (lockData.workerId !== workerId) {
      throw Object.assign(
        new Error(`Migration lock replaced by worker '${String(lockData.workerId)}' (expected '${workerId}').`),
        { code: 'MIGRATION_LOCK_FENCING_ERROR' }
      );
    }
    if (lockData.status !== 'running') {
      throw Object.assign(
        new Error(`Migration lock status is '${String(lockData.status)}' (expected 'running').`),
        { code: 'MIGRATION_LOCK_FENCING_ERROR' }
      );
    }
    const leaseMs = Date.parse(String(lockData.leaseExpiresAt || ''));
    if (!Number.isFinite(leaseMs) || leaseMs <= Date.now()) {
      throw Object.assign(
        new Error(`Migration lock lease expired at '${String(lockData.leaseExpiresAt || '')}'.`),
        { code: 'MIGRATION_LOCK_FENCING_ERROR' }
      );
    }
  };

  interface SourceRefSpec {
    source: string;
    ref: DocumentReference;
    expectedProjectId?: string;
    parentProjectRef?: DocumentReference;
  }

  const evaluateFreshSnapshots = (
    taskId: string,
    sourcePaths: string[],
    attemptCount: number,
    wasRetried: boolean,
    canonicalData: Record<string, any> | null,
    freshSources: Array<{
      source: string;
      data: Record<string, any>;
      expectedProjectId?: string;
      parentProjectOrgId?: string;
    }>
  ): StoredTaskMigrationRecord => {
    const ownershipIssues: OwnershipMetadataIssue[] = [];
    let logicalCandidate: { projectId: string; normalizedTitle: string } | undefined;
    const retryState: TaskRetryState = wasRetried ? 'succeeded_after_retry' : 'none';
    const sample = sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE);
    const truncated = sourcePaths.length > MAX_SOURCE_PATHS_SAMPLE;
    const nowIso = new Date().toISOString();

    for (const rec of freshSources) {
      const validation = validateTaskShape(taskId, rec.data, rec.expectedProjectId);
      if (!validation.orgId) {
        ownershipIssues.push({
          taskId,
          source: rec.source,
          issue: 'Missing organizationId/orgId metadata',
        });
      }
      if (!validation.valid) {
        return {
          taskId,
          sourceCount: sourcePaths.length,
          sourcePathsSample: sample,
          sourcePathsTruncated: truncated,
          outcome: 'invalid',
          examinedCanonical: Boolean(canonicalData),
          attemptCount,
          retryState,
          invalid: {
            taskId,
            source: rec.source,
            reasons: validation.reasons,
          },
          ...(ownershipIssues.length > 0 ? { ownershipIssues } : {}),
          updatedAt: nowIso,
        };
      }
      if (!logicalCandidate && validation.projectId && typeof rec.data.title === 'string' && rec.data.title.trim()) {
        logicalCandidate = {
          projectId: validation.projectId,
          normalizedTitle: rec.data.title.trim().toLowerCase(),
        };
      }
    }

    const { conflicts, ownershipReason } = compareRecordsForConflicts(taskId, canonicalData, freshSources);
    if (conflicts.length > 0) {
      return {
        taskId,
        sourceCount: sourcePaths.length,
        sourcePathsSample: sample,
        sourcePathsTruncated: truncated,
        outcome: 'conflict',
        examinedCanonical: Boolean(canonicalData),
        attemptCount,
        retryState,
        conflict: {
          taskId,
          reason: ownershipReason || 'Field conflict detected',
          sourcesPresent: [...(canonicalData ? [tasksCol] : []), ...freshSources.map((s) => s.source)],
          fieldDiffs: conflicts,
        },
        ...(ownershipIssues.length > 0 ? { ownershipIssues } : {}),
        ...(logicalCandidate
          ? {
              logicalCandidate,
              logicalKey: `${logicalCandidate.projectId}::${logicalCandidate.normalizedTitle}`,
            }
          : {}),
        updatedAt: nowIso,
      };
    }

    if (!canonicalData) {
      return {
        taskId,
        sourceCount: sourcePaths.length,
        sourcePathsSample: sample,
        sourcePathsTruncated: truncated,
        outcome: 'created',
        examinedCanonical: false,
        attemptCount,
        retryState,
        ...(ownershipIssues.length > 0 ? { ownershipIssues } : {}),
        ...(logicalCandidate
          ? {
              logicalCandidate,
              logicalKey: `${logicalCandidate.projectId}::${logicalCandidate.normalizedTitle}`,
            }
          : {}),
        updatedAt: nowIso,
      };
    }

    const updates = buildAdditiveMergeUpdates(taskId, canonicalData, freshSources);
    return {
      taskId,
      sourceCount: sourcePaths.length,
      sourcePathsSample: sample,
      sourcePathsTruncated: truncated,
      outcome: updates ? 'merged' : 'already_matching',
      examinedCanonical: true,
      attemptCount,
      retryState,
      ...(ownershipIssues.length > 0 ? { ownershipIssues } : {}),
      ...(logicalCandidate
        ? {
            logicalCandidate,
            logicalKey: `${logicalCandidate.projectId}::${logicalCandidate.normalizedTitle}`,
          }
        : {}),
      updatedAt: nowIso,
    };
  };

  const commitDiscoveryPageAtomically = async (
    items: Array<{
      sourcePath: string;
      taskId: string;
      sourceType: 'projectTasks' | 'projectSubcollection';
      expectedProjectId?: string;
    }>,
    buildNextCheckpoint: (cp: TaskMigrationCheckpoint) => TaskMigrationCheckpoint,
    phaseLabel: string,
    pageIdx: number
  ) => {
    if (options.onBeforeDiscoveryPageCommit) {
      await options.onBeforeDiscoveryPageCommit(phaseLabel, pageIdx);
    }

    if (dryRun) {
      for (const item of items) {
        const srcId = deriveSourceRecordId(item.sourcePath);
        if (!dryRunSources.has(srcId)) {
          dryRunSources.set(srcId, {
            sourceRecordId: srcId,
            sourcePath: item.sourcePath,
            taskId: item.taskId,
            sourceType: item.sourceType,
            ...(item.expectedProjectId ? { expectedProjectId: item.expectedProjectId } : {}),
            discoveredAt: new Date().toISOString(),
          });
          if (item.sourceType === 'projectTasks') checkpoint.scanned.projectTasks++;
          else checkpoint.scanned.projectSubcollections++;
        }
        if (!dryRunResults.has(item.taskId)) {
          dryRunResults.set(item.taskId, {
            taskId: item.taskId,
            sourceCount: 0,
            sourcePathsSample: [],
            sourcePathsTruncated: false,
            outcome: 'pending_apply',
            examinedCanonical: false,
            attemptCount: 0,
            retryState: 'none',
            updatedAt: new Date().toISOString(),
          });
        }
      }
      checkpoint = buildNextCheckpoint(checkpoint);
      return;
    }

    let txAttempt = 0;
    checkpoint = await db.runTransaction(async (tx) => {
      txAttempt++;
      const [lockSnap, cpSnap] = await Promise.all([tx.get(lockRef), tx.get(checkpointRef)]);
      assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);

      const baseCp: TaskMigrationCheckpoint = cpSnap.exists
        ? structuredClone(cpSnap.data() as TaskMigrationCheckpoint)
        : structuredClone(checkpoint);

      const uniqueTaskIds = Array.from(new Set(items.map((i) => i.taskId)));
      const srcRefs = items.map((i) => sourcesSubCol.doc(deriveSourceRecordId(i.sourcePath)));
      const resRefs = uniqueTaskIds.map((tid) => resultsSubCol.doc(tid));

      const [srcSnaps, resSnaps] = await Promise.all([
        srcRefs.length > 0 ? Promise.all(srcRefs.map((r) => tx.get(r))) : Promise.resolve([]),
        resRefs.length > 0 ? Promise.all(resRefs.map((r) => tx.get(r))) : Promise.resolve([]),
      ]);

      const nowIso = new Date().toISOString();
      for (let idx = 0; idx < items.length; idx++) {
        if (!srcSnaps[idx].exists) {
          const item = items[idx];
          const srcId = deriveSourceRecordId(item.sourcePath);
          tx.set(srcRefs[idx], {
            sourceRecordId: srcId,
            sourcePath: item.sourcePath,
            taskId: item.taskId,
            sourceType: item.sourceType,
            ...(item.expectedProjectId ? { expectedProjectId: item.expectedProjectId } : {}),
            discoveredAt: nowIso,
          });
          if (item.sourceType === 'projectTasks') baseCp.scanned.projectTasks++;
          else baseCp.scanned.projectSubcollections++;
        }
      }

      for (let idx = 0; idx < uniqueTaskIds.length; idx++) {
        if (!resSnaps[idx].exists) {
          tx.set(resRefs[idx], {
            taskId: uniqueTaskIds[idx],
            sourceCount: 0,
            sourcePathsSample: [],
            sourcePathsTruncated: false,
            outcome: 'pending_apply',
            examinedCanonical: false,
            attemptCount: 0,
            retryState: 'none',
            updatedAt: nowIso,
          });
        }
      }

      const nextCp = buildNextCheckpoint(baseCp);
      nextCp.updatedAt = nowIso;
      tx.set(checkpointRef, nextCp);
      tx.set(
        lockRef,
        { leaseExpiresAt: new Date(Date.now() + leaseDurationMs).toISOString() },
        { merge: true }
      );

      if (options.onInsideTransactionAttempt) {
        await options.onInsideTransactionAttempt({ kind: 'discovery', txAttempt });
      }
      return nextCp;
    });
  };

  const persistCheckpointOnly = async (
    mutator?: (baseCp: TaskMigrationCheckpoint) => TaskMigrationCheckpoint
  ) => {
    if (dryRun) {
      if (mutator) checkpoint = mutator(checkpoint);
      return;
    }
    let txAttempt = 0;
    checkpoint = await db.runTransaction(async (tx) => {
      txAttempt++;
      const [lockSnap, cpSnap] = await Promise.all([tx.get(lockRef), tx.get(checkpointRef)]);
      assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);
      const baseCp: TaskMigrationCheckpoint = cpSnap.exists
        ? structuredClone(cpSnap.data() as TaskMigrationCheckpoint)
        : structuredClone(checkpoint);
      const nextCp = mutator ? mutator(baseCp) : baseCp;
      nextCp.updatedAt = new Date().toISOString();
      tx.set(checkpointRef, nextCp);
      tx.set(
        lockRef,
        { leaseExpiresAt: new Date(Date.now() + leaseDurationMs).toISOString() },
        { merge: true }
      );
      if (options.onInsideTransactionAttempt) {
        await options.onInsideTransactionAttempt({ kind: 'checkpoint', txAttempt });
      }
      return nextCp;
    });
  };

  const processAggregatedTask = async (
    taskId: string,
    existing: StoredTaskMigrationRecord
  ) => {
    const canProcess =
      existing.outcome === 'pending_apply' ||
      (existing.outcome === 'failed' &&
        existing.retryState === 'retry_pending' &&
        existing.attemptCount < maxTaskRetries);
    if (!canProcess) {
      return;
    }

    const prevAttempts = existing.attemptCount ?? 0;
    const attemptCount = prevAttempts + 1;
    const wasRetried = existing.outcome === 'failed';

    if (wasRetried && retryBackoffMs > 0) {
      const delay = retryBackoffMs * Math.min(2 ** Math.max(prevAttempts - 1, 0), 8);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    // Load discovered sources for this taskId via bounded cursor pagination, stopping immediately on overflow
    let discoveredList: DiscoveredSourceRecord[] = [];
    const expectedSourcesByDocId = new Map<string, DiscoveredSourceRecord>();
    let overflowDetected = false;
    if (dryRun) {
      for (const s of dryRunSources.values()) {
        if (s.taskId !== taskId) continue;
        discoveredList.push(s);
        expectedSourcesByDocId.set(s.sourceRecordId, s);
        if (discoveredList.length > maxSourcesPerTask) {
          overflowDetected = true;
          break;
        }
      }
    } else {
      let srcCursor: string | null = null;
      while (true) {
        const remaining = maxSourcesPerTask - discoveredList.length;
        const fetchLimit = Math.min(pageSize, remaining + 1);
        let sq = sourcesSubCol
          .where('taskId', '==', taskId)
          .orderBy(FieldPath.documentId())
          .limit(fetchLimit);
        if (srcCursor) {
          sq = sq.startAfter(srcCursor);
        }
        const srcQuerySnap = await sq.get();
        if (srcQuerySnap.empty) break;
        for (const d of srcQuerySnap.docs) {
          const data = d.data() as DiscoveredSourceRecord;
          discoveredList.push(data);
          expectedSourcesByDocId.set(d.id, data);
          if (discoveredList.length > maxSourcesPerTask) {
            overflowDetected = true;
            break;
          }
        }
        if (overflowDetected) break;
        srcCursor = srcQuerySnap.docs[srcQuerySnap.docs.length - 1].id;
        if (srcQuerySnap.size < fetchLimit) break;
      }
    }

    const sourceConfig = {
      projectTasksCol,
      projectsCol,
      subcollectionTasksName,
    };
    const sourcePaths = discoveredList.map((d) => (typeof d?.sourcePath === 'string' ? d.sourcePath : '<invalid>'));

    // Independent source metadata validation BEFORE constructing any SourceRefSpec or reading/writing target paths
    for (const d of discoveredList) {
      const metaCheck = validateDiscoveredSourceMetadata(d, sourceConfig);
      if (!metaCheck.valid) {
        const metaErrMsg = `INVALID_SOURCE_METADATA: ${metaCheck.reason}`;
        const invalidMetaRecord: StoredTaskMigrationRecord = {
          taskId,
          sourceCount: discoveredList.length,
          sourcePathsSample: sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE),
          sourcePathsTruncated: discoveredList.length > MAX_SOURCE_PATHS_SAMPLE,
          outcome: 'failed',
          examinedCanonical: existing.examinedCanonical ?? false,
          attemptCount,
          retryState: 'permanent',
          lastError: metaErrMsg,
          failed: {
            taskId,
            source: sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE).join(', '),
            error: metaErrMsg,
            attemptCount,
            retryable: false,
            retryState: 'permanent',
          },
          updatedAt: new Date().toISOString(),
        };
        if (dryRun) {
          dryRunResults.set(taskId, invalidMetaRecord);
        } else {
          await db.runTransaction(async (tx) => {
            const lockSnap = await tx.get(lockRef);
            assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);
            tx.set(resultsSubCol.doc(taskId), invalidMetaRecord);
          });
        }
        return;
      }
    }

    const sourceSpecs: SourceRefSpec[] = discoveredList.map((d) => ({
      source: d.sourcePath,
      ref: db.doc(d.sourcePath),
      expectedProjectId: d.expectedProjectId,
      ...(d.expectedProjectId
        ? { parentProjectRef: db.collection(projectsCol).doc(d.expectedProjectId) }
        : {}),
    }));

    // Fail closed if complete source set exceeds safe Firestore transaction read budget (without loading full set into memory)
    if (overflowDetected || discoveredList.length > maxSourcesPerTask) {
      let exactSourceCount = discoveredList.length;
      if (dryRun) {
        exactSourceCount = Array.from(dryRunSources.values()).filter((s) => s.taskId === taskId).length;
      } else {
        try {
          exactSourceCount = (await sourcesSubCol.where('taskId', '==', taskId).count().get()).data().count;
        } catch {
          // Fallback to lower bound if count() is unavailable
        }
      }
      const overflowMsg = `SOURCE_SET_EXCEEDS_TRANSACTION_LIMIT: Task '${taskId}' has ${exactSourceCount} sources (max ${maxSourcesPerTask}).`;
      const overflowRecord: StoredTaskMigrationRecord = {
        taskId,
        sourceCount: exactSourceCount,
        sourcePathsSample: sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE),
        sourcePathsTruncated: exactSourceCount > MAX_SOURCE_PATHS_SAMPLE,
        outcome: 'failed',
        examinedCanonical: existing.examinedCanonical ?? false,
        attemptCount,
        retryState: 'permanent',
        lastError: overflowMsg,
        failed: {
          taskId,
          source: sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE).join(', '),
          error: overflowMsg,
          attemptCount,
          retryable: false,
          retryState: 'permanent',
        },
        updatedAt: new Date().toISOString(),
      };
      if (dryRun) {
        dryRunResults.set(taskId, overflowRecord);
      } else {
        await db.runTransaction(async (tx) => {
          const lockSnap = await tx.get(lockRef);
          assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);
          tx.set(resultsSubCol.doc(taskId), overflowRecord);
        });
      }
      return;
    }

    try {
      if (options.onBeforeTaskTransaction) {
        await options.onBeforeTaskTransaction(taskId, attemptCount);
      }

      if (dryRun) {
        const canonicalSnap = await db.collection(tasksCol).doc(taskId).get();
        const canonicalData = canonicalSnap.exists ? (canonicalSnap.data() as Record<string, any>) : null;

        const freshSources: Array<{
          source: string;
          data: Record<string, any>;
          expectedProjectId?: string;
          parentProjectOrgId?: string;
        }> = [];

        for (const spec of sourceSpecs) {
          const [srcSnap, parentProjSnap] = await Promise.all([
            spec.ref.get(),
            spec.parentProjectRef ? spec.parentProjectRef.get() : Promise.resolve(null),
          ]);
          if (srcSnap.exists) {
            freshSources.push({
              source: spec.source,
              data: srcSnap.data() as Record<string, any>,
              expectedProjectId: spec.expectedProjectId,
              parentProjectOrgId: parentProjSnap?.exists ? extractOrgId(parentProjSnap.data()) : undefined,
            });
          }
        }

        if (freshSources.length === 0) return;
        const record = evaluateFreshSnapshots(taskId, sourcePaths, attemptCount, wasRetried, canonicalData, freshSources);
        if (record.examinedCanonical && !existing.examinedCanonical) {
          checkpoint.scanned.canonicalExamined++;
        }
        dryRunResults.set(taskId, record);
      } else {
        let txAttempt = 0;

        const txOutcome = await db.runTransaction(async (tx) => {
          txAttempt++;
          const canonicalRef = db.collection(tasksCol).doc(taskId);
          const resultRef = resultsSubCol.doc(taskId);

          const [lockSnap, cpSnap, canonicalSnap, resultSnap, txSourcesSnap] = await Promise.all([
            tx.get(lockRef),
            tx.get(checkpointRef),
            tx.get(canonicalRef),
            tx.get(resultRef),
            tx.get(sourcesSubCol.where('taskId', '==', taskId)),
          ]);
          assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);

          // Enforce full source-set & metadata consistency between paginated aggregation and mutation tx
          if (
            txSourcesSnap.size !== expectedSourcesByDocId.size ||
            txSourcesSnap.docs.some((d) => !expectedSourcesByDocId.has(d.id))
          ) {
            throw Object.assign(
              new Error(`SOURCE_SET_CHANGED_DURING_TX: Source set for '${taskId}' changed between aggregation and mutation.`),
              { code: 10, retryable: true }
            );
          }

          for (const d of txSourcesSnap.docs) {
            const expected = expectedSourcesByDocId.get(d.id)!;
            const actual = d.data() as Record<string, any>;
            const mismatches: string[] = [];
            if (actual.sourceRecordId !== expected.sourceRecordId) mismatches.push('sourceRecordId');
            if (actual.sourcePath !== expected.sourcePath) mismatches.push('sourcePath');
            if (actual.taskId !== expected.taskId) mismatches.push('taskId');
            if (actual.sourceType !== expected.sourceType) mismatches.push('sourceType');
            const expProj = expected.expectedProjectId === undefined ? undefined : expected.expectedProjectId;
            const actProj = actual.expectedProjectId === undefined ? undefined : actual.expectedProjectId;
            if (actProj !== expProj) mismatches.push('expectedProjectId');

            if (mismatches.length > 0) {
              throw Object.assign(
                new Error(
                  `SOURCE_METADATA_CHANGED_DURING_TX: Source metadata mismatch on '${d.id}' for field(s): ${mismatches.join(', ')}.`
                ),
                { code: 10, retryable: true }
              );
            }

            const metaCheck = validateDiscoveredSourceMetadata(actual as Partial<DiscoveredSourceRecord>, sourceConfig);
            if (!metaCheck.valid) {
              throw Object.assign(
                new Error(`INVALID_SOURCE_METADATA: ${metaCheck.reason}`),
                { retryable: false }
              );
            }
          }

          const canonicalData = canonicalSnap.exists ? (canonicalSnap.data() as Record<string, any>) : null;
          const freshSources: Array<{
            source: string;
            data: Record<string, any>;
            expectedProjectId?: string;
            parentProjectOrgId?: string;
          }> = [];

          for (const spec of sourceSpecs) {
            const srcSnap = await tx.get(spec.ref);
            const parentProjSnap = spec.parentProjectRef ? await tx.get(spec.parentProjectRef) : null;
            if (srcSnap.exists) {
              freshSources.push({
                source: spec.source,
                data: srcSnap.data() as Record<string, any>,
                expectedProjectId: spec.expectedProjectId,
                parentProjectOrgId: parentProjSnap?.exists ? extractOrgId(parentProjSnap.data()) : undefined,
              });
            }
          }

          if (freshSources.length === 0) {
            return { nextCheckpoint: null as TaskMigrationCheckpoint | null };
          }

          const record = evaluateFreshSnapshots(taskId, sourcePaths, attemptCount, wasRetried, canonicalData, freshSources);
          if (record.outcome === 'created') {
            const payload = buildCanonicalCreatePayload(taskId, freshSources);
            tx.set(canonicalRef, payload);
          } else if (record.outcome === 'merged' && canonicalData) {
            const updates = buildAdditiveMergeUpdates(taskId, canonicalData, freshSources);
            if (updates) {
              tx.set(canonicalRef, updates, { merge: true });
            }
          }

          tx.set(resultRef, record);

          const prevExamined = resultSnap.exists ? Boolean(resultSnap.data()?.examinedCanonical) : false;
          const examinedDelta = record.examinedCanonical && !prevExamined ? 1 : 0;
          let nextCp: TaskMigrationCheckpoint | null = null;
          if (examinedDelta > 0 && cpSnap.exists) {
            nextCp = structuredClone(cpSnap.data() as TaskMigrationCheckpoint);
            nextCp.scanned.canonicalExamined = (nextCp.scanned?.canonicalExamined ?? 0) + examinedDelta;
            nextCp.updatedAt = record.updatedAt;
            tx.set(checkpointRef, nextCp);
          }

          if (options.onInsideTransactionAttempt) {
            await options.onInsideTransactionAttempt({ kind: 'apply', taskId, txAttempt });
          }

          return { nextCheckpoint: nextCp };
        });

        if (txOutcome.nextCheckpoint) {
          checkpoint = txOutcome.nextCheckpoint;
        }
      }
    } catch (err: any) {
      if (err?.code === 'MIGRATION_LOCK_FENCING_ERROR') {
        throw err;
      }
      const classification = classifyMigrationFailure(err);
      const retryState: TaskRetryState = !classification.retryable
        ? 'permanent'
        : attemptCount >= maxTaskRetries
          ? 'exhausted'
          : 'retry_pending';

      const failedRecord: StoredTaskMigrationRecord = {
        taskId,
        sourceCount: sourcePaths.length,
        sourcePathsSample: sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE),
        sourcePathsTruncated: sourcePaths.length > MAX_SOURCE_PATHS_SAMPLE,
        outcome: 'failed',
        examinedCanonical: existing.examinedCanonical ?? false,
        attemptCount,
        retryState,
        lastError: classification.message,
        failed: {
          taskId,
          source: sourcePaths.slice(0, MAX_SOURCE_PATHS_SAMPLE).join(', '),
          error: classification.message,
          attemptCount,
          retryable: classification.retryable && retryState === 'retry_pending',
          retryState,
        },
        updatedAt: new Date().toISOString(),
      };

      if (dryRun) {
        dryRunResults.set(taskId, failedRecord);
      } else {
        await db.runTransaction(async (tx) => {
          const lockSnap = await tx.get(lockRef);
          assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);
          tx.set(resultsSubCol.doc(taskId), failedRecord);
        });
      }
    }
  };

  let pagesThisInvocation = 0;

  try {
    // Phase 1: Discover projectTasks/{taskId}
    if (checkpoint.phase === 'discover_projectTasks') {
      while (true) {
        if (options.maxPages !== undefined && pagesThisInvocation >= options.maxPages) {
          await persistCheckpointOnly((cp) => ({ ...cp, status: 'interrupted' }));
          throw Object.assign(new Error(`Paused after maxPages=${options.maxPages}`), {
            code: 'MIGRATION_PAUSED_MAX_PAGES',
          });
        }

        let q = db.collection(projectTasksCol).orderBy(FieldPath.documentId()).limit(pageSize);
        if (checkpoint.lastProjectTasksDocId) {
          q = q.startAfter(checkpoint.lastProjectTasksDocId);
        }
        const snap = await q.get();
        if (snap.empty) {
          await persistCheckpointOnly((cp) => ({ ...cp, phase: 'discover_subcollections' }));
          break;
        }

        const pageItems = snap.docs.map((docSnap) => ({
          sourcePath: docSnap.ref.path,
          taskId: docSnap.id,
          sourceType: 'projectTasks' as const,
        }));
        const nextCursor = snap.docs[snap.docs.length - 1].id;
        const isLastPage = snap.size < pageSize;

        await commitDiscoveryPageAtomically(
          pageItems,
          (baseCp) => ({
            ...baseCp,
            lastProjectTasksDocId: nextCursor,
            pagesProcessed: baseCp.pagesProcessed + 1,
            phase: isLastPage ? 'discover_subcollections' : baseCp.phase,
          }),
          'discover_projectTasks',
          pagesThisInvocation
        );

        pagesThisInvocation++;
        if (options.onPageProcessed) {
          await options.onPageProcessed({ ...checkpoint });
        }
        if (isLastPage) break;
      }
    }

    // Phase 2: Discover projects/{projectId}/tasks/{taskId}
    if (checkpoint.phase === 'discover_subcollections') {
      let currentProjectCursor = checkpoint.lastSubcollectionProjectId;
      let isFirstProjectPage = true;

      while (true) {
        let projQuery = db.collection(projectsCol).orderBy(FieldPath.documentId()).limit(pageSize);
        if (currentProjectCursor) {
          if (isFirstProjectPage && checkpoint.lastSubcollectionTaskDocId) {
            projQuery = projQuery.startAt(currentProjectCursor);
          } else {
            projQuery = projQuery.startAfter(currentProjectCursor);
          }
        }
        isFirstProjectPage = false;

        const projSnap = await projQuery.get();
        if (projSnap.empty) {
          await persistCheckpointOnly((cp) => ({ ...cp, phase: 'apply_tasks' }));
          break;
        }

        for (const projDoc of projSnap.docs) {
          const projId = projDoc.id;
          let taskCursor =
            projId === checkpoint.lastSubcollectionProjectId
              ? checkpoint.lastSubcollectionTaskDocId
              : null;

          while (true) {
            if (options.maxPages !== undefined && pagesThisInvocation >= options.maxPages) {
              await persistCheckpointOnly((cp) => ({ ...cp, status: 'interrupted' }));
              throw Object.assign(new Error(`Paused after maxPages=${options.maxPages}`), {
                code: 'MIGRATION_PAUSED_MAX_PAGES',
              });
            }

            let subQuery = db
              .collection(projectsCol)
              .doc(projId)
              .collection(subcollectionTasksName)
              .orderBy(FieldPath.documentId())
              .limit(pageSize);
            if (taskCursor) {
              subQuery = subQuery.startAfter(taskCursor);
            }

            const subSnap = await subQuery.get();
            if (subSnap.empty) {
              break;
            }

            const pageItems = subSnap.docs.map((subDoc) => ({
              sourcePath: subDoc.ref.path,
              taskId: subDoc.id,
              sourceType: 'projectSubcollection' as const,
              expectedProjectId: projId,
            }));
            const nextTaskCursor = subSnap.docs[subSnap.docs.length - 1].id;

            await commitDiscoveryPageAtomically(
              pageItems,
              (baseCp) => ({
                ...baseCp,
                lastSubcollectionProjectId: projId,
                lastSubcollectionTaskDocId: nextTaskCursor,
                pagesProcessed: baseCp.pagesProcessed + 1,
              }),
              'discover_subcollections',
              pagesThisInvocation
            );

            taskCursor = nextTaskCursor;
            pagesThisInvocation++;
            if (options.onPageProcessed) {
              await options.onPageProcessed({ ...checkpoint });
            }

            if (subSnap.size < pageSize) {
              break;
            }
          }

          checkpoint.lastSubcollectionProjectId = projId;
          checkpoint.lastSubcollectionTaskDocId = null;
          currentProjectCursor = projId;
        }

        if (projSnap.size < pageSize) {
          await persistCheckpointOnly((cp) => ({ ...cp, phase: 'apply_tasks' }));
          break;
        }
      }
    }

    // Phase 3: Paginate results/{taskId} and apply/retry each task atomically
    if (checkpoint.phase === 'apply_tasks') {
      let applyCursor = checkpoint.lastAppliedTaskId;

      if (dryRun) {
        const sortedIds = Array.from(dryRunResults.keys()).sort();
        const startIdx = applyCursor ? sortedIds.findIndex((id) => id > applyCursor!) : 0;
        const sliceIds = startIdx === -1 ? [] : sortedIds.slice(startIdx);
        for (let offset = 0; offset < sliceIds.length; offset += pageSize) {
          if (options.maxPages !== undefined && pagesThisInvocation >= options.maxPages) {
            checkpoint.status = 'interrupted';
            throw Object.assign(new Error(`Paused after maxPages=${options.maxPages}`), {
              code: 'MIGRATION_PAUSED_MAX_PAGES',
            });
          }
          const pageIds = sliceIds.slice(offset, offset + pageSize);
          for (const tid of pageIds) {
            await processAggregatedTask(tid, dryRunResults.get(tid)!);
            checkpoint.lastAppliedTaskId = tid;
          }
          checkpoint.pagesProcessed++;
          pagesThisInvocation++;
        }
        checkpoint.phase = 'done';
      } else {
        while (true) {
          if (options.maxPages !== undefined && pagesThisInvocation >= options.maxPages) {
            await persistCheckpointOnly((cp) => ({ ...cp, status: 'interrupted' }));
            throw Object.assign(new Error(`Paused after maxPages=${options.maxPages}`), {
              code: 'MIGRATION_PAUSED_MAX_PAGES',
            });
          }

          let rq = resultsSubCol.orderBy(FieldPath.documentId()).limit(pageSize);
          if (applyCursor) {
            rq = rq.startAfter(applyCursor);
          }
          const rSnap = await rq.get();
          if (rSnap.empty) {
            await persistCheckpointOnly((cp) => ({ ...cp, phase: 'done' }));
            break;
          }

          for (const rDoc of rSnap.docs) {
            const rec = rDoc.data() as StoredTaskMigrationRecord;
            await processAggregatedTask(rDoc.id, rec);
          }

          applyCursor = rSnap.docs[rSnap.docs.length - 1].id;
          const isLastApplyPage = rSnap.size < pageSize;
          pagesThisInvocation++;
          await persistCheckpointOnly((baseCp) => ({
            ...baseCp,
            lastAppliedTaskId: applyCursor,
            pagesProcessed: baseCp.pagesProcessed + 1,
            phase: isLastApplyPage ? 'done' : baseCp.phase,
          }));
          if (options.onPageProcessed) {
            await options.onPageProcessed({ ...checkpoint });
          }

          if (rSnap.size < pageSize) {
            break;
          }
        }
      }
    }

    const completedAt = new Date().toISOString();
    checkpoint.status = 'completed';
    checkpoint.phase = 'done';
    checkpoint.completedAt = completedAt;
    checkpoint.updatedAt = completedAt;

    if (!dryRun) {
      await db.runTransaction(async (tx) => {
        const lockSnap = await tx.get(lockRef);
        assertLockValidInTx(lockSnap.exists ? (lockSnap.data() as Record<string, any>) : undefined);
        tx.set(checkpointRef, checkpoint);
        tx.set(lockRef, {
          runId,
          status: 'completed',
          completedAt,
        });
      });
    }

    return await aggregateMigrationReportFromResults({
      checkpoint,
      dryRun,
      resumed: resume,
      migrationCompleted: true,
      sourceCollections: {
        projectTasks: projectTasksCol,
        projects: projectsCol,
        subcollectionName: subcollectionTasksName,
      },
      destinationCollection: tasksCol,
      checkpointCollection: checkpointsCol,
      pageSize,
      diagnosticSampleLimit: options.diagnosticSampleLimit,
      readResultsPage: async (cursor, limit) => {
        if (dryRun) {
          const all = Array.from(dryRunResults.values()).sort((a, b) => a.taskId.localeCompare(b.taskId));
          const idx = cursor ? all.findIndex((r) => r.taskId > cursor) : 0;
          return idx === -1 ? [] : all.slice(idx, idx + limit);
        }
        let q = resultsSubCol.orderBy(FieldPath.documentId()).limit(limit);
        if (cursor) q = q.startAfter(cursor);
        const snap = await q.get();
        return snap.docs.map((d) => d.data() as StoredTaskMigrationRecord);
      },
      readResultsByLogicalKeyPage: async (lkCursor, limit) => {
        if (dryRun) {
          const all = Array.from(dryRunResults.values())
            .filter((r) => Boolean(r.logicalKey && r.logicalCandidate))
            .map((r) => ({
              taskId: r.taskId,
              logicalKey: r.logicalKey!,
              logicalCandidate: r.logicalCandidate!,
            }))
            .sort((a, b) => a.logicalKey.localeCompare(b.logicalKey) || a.taskId.localeCompare(b.taskId));
          const idx = lkCursor
            ? all.findIndex(
                (r) =>
                  r.logicalKey > lkCursor.logicalKey ||
                  (r.logicalKey === lkCursor.logicalKey && r.taskId > lkCursor.taskId)
              )
            : 0;
          return idx === -1 ? [] : all.slice(idx, idx + limit);
        }
        let q = resultsSubCol.orderBy('logicalKey').limit(limit);
        if (lkCursor?.docSnap) {
          q = q.startAfter(lkCursor.docSnap);
        }
        const snap = await q.get();
        return snap.docs
          .map((d) => ({ docSnap: d, data: d.data() as StoredTaskMigrationRecord }))
          .filter((entry) => Boolean(entry.data.logicalKey && entry.data.logicalCandidate))
          .map((entry) => ({
            docSnap: entry.docSnap,
            taskId: entry.data.taskId,
            logicalKey: entry.data.logicalKey!,
            logicalCandidate: entry.data.logicalCandidate!,
          }));
      },
    });
  } catch (err: any) {
    if (!dryRun && err?.code !== 'CONCURRENT_MIGRATION_CONFLICT' && err?.code !== 'MIGRATION_LOCK_FENCING_ERROR') {
      checkpoint.status = err?.code === 'MIGRATION_PAUSED_MAX_PAGES' ? 'interrupted' : 'failed';
      checkpoint.updatedAt = new Date().toISOString();
      await db
        .runTransaction(async (tx) => {
          const lockSnap = await tx.get(lockRef);
          if (!lockSnap.exists || (lockSnap.data()?.runId === runId && lockSnap.data()?.workerId === workerId)) {
            tx.set(checkpointRef, checkpoint);
            tx.set(lockRef, {
              runId,
              status: checkpoint.status,
              updatedAt: checkpoint.updatedAt,
            });
          }
        })
        .catch(() => {});
    }
    throw err;
  }
}

/**
 * Independently verifies parity between legacy task sources (`projectTasks`, `projects/{projectId}/tasks`)
 * and canonical `tasks/{taskId}` using bounded pagination.
 */
export async function verifyTaskMigrationParity(
  options: VerifyTaskMigrationOptions
): Promise<TaskMigrationParityReport> {
  const db = options.db;
  const pageSize = Math.min(Math.max(options.pageSize ?? 100, 1), MAX_BOUNDED_PAGE_SIZE);
  const tasksCol = options.collections?.tasks ?? 'tasks';
  const projectTasksCol = options.collections?.projectTasks ?? 'projectTasks';
  const projectsCol = options.collections?.projects ?? 'projects';
  const subcollectionTasksName = options.collections?.subcollectionTasks ?? 'tasks';

  const approvedQuarantineIds = new Set(
    (options.quarantinePolicy?.approvedTaskIds ?? []).map((id) => id.trim()).filter(Boolean)
  );
  const quarantineReason = options.quarantinePolicy?.reason?.trim() || 'Explicitly quarantined invalid legacy record';

  const result: TaskMigrationParityReport = {
    verifiedAt: new Date().toISOString(),
    parityPassed: false,
    scanned: {
      projectTasks: 0,
      projectSubcollections: 0,
      canonicalTasks: 0,
    },
    missingInCanonical: [],
    fieldDivergences: [],
    ownershipMismatches: [],
    invalidSourceRecords: [],
    quarantinedRecords: [],
    quarantinePolicyApplied: {
      approvedCount: approvedQuarantineIds.size,
      reason: approvedQuarantineIds.size > 0 ? quarantineReason : null,
    },
  };

  const checkedTaskIds = new Set<string>();

  const verifyRecord = async (
    taskId: string,
    sourceName: string,
    legacyData: Record<string, any>,
    expectedProjectId?: string
  ) => {
    const validation = validateTaskShape(taskId, legacyData, expectedProjectId);
    if (!validation.valid) {
      if (approvedQuarantineIds.has(taskId)) {
        result.quarantinedRecords.push({
          taskId,
          source: sourceName,
          reasons: validation.reasons,
          quarantineReason,
        });
      } else {
        result.invalidSourceRecords.push({
          taskId,
          source: sourceName,
          reasons: validation.reasons,
        });
      }
      return;
    }

    const canonicalSnap = await db.collection(tasksCol).doc(taskId).get();
    if (!canonicalSnap.exists) {
      result.missingInCanonical.push({
        taskId,
        source: sourceName,
        projectId: validation.projectId,
      });
      return;
    }

    if (!checkedTaskIds.has(taskId)) {
      checkedTaskIds.add(taskId);
      result.scanned.canonicalTasks++;
    }

    const canonicalData = canonicalSnap.data() as Record<string, any>;
    const { conflicts, ownershipReason } = compareRecordsForConflicts(taskId, canonicalData, [
      { source: sourceName, data: legacyData, expectedProjectId },
    ]);

    if (conflicts.length > 0) {
      if (ownershipReason?.includes('Cross-project') || ownershipReason?.includes('Cross-organization')) {
        result.ownershipMismatches.push({
          taskId,
          source: sourceName,
          issue: ownershipReason,
        });
      }
      result.fieldDivergences.push({
        taskId,
        reason: ownershipReason || 'Field divergence between source and canonical',
        sourcesPresent: [tasksCol, sourceName],
        fieldDiffs: conflicts,
      });
    }
  };

  let ptCursor: string | null = null;
  while (true) {
    let q = db.collection(projectTasksCol).orderBy(FieldPath.documentId()).limit(pageSize);
    if (ptCursor) q = q.startAfter(ptCursor);
    const snap = await q.get();
    if (snap.empty) break;

    for (const docSnap of snap.docs) {
      result.scanned.projectTasks++;
      await verifyRecord(docSnap.id, projectTasksCol, docSnap.data() as Record<string, any>);
    }

    ptCursor = snap.docs[snap.docs.length - 1].id;
    if (snap.size < pageSize) break;
  }

  let projCursor: string | null = null;
  while (true) {
    let pq = db.collection(projectsCol).orderBy(FieldPath.documentId()).limit(pageSize);
    if (projCursor) pq = pq.startAfter(projCursor);
    const projSnap = await pq.get();
    if (projSnap.empty) break;

    for (const projDoc of projSnap.docs) {
      const projId = projDoc.id;
      let subCursor: string | null = null;
      while (true) {
        let sq = db
          .collection(projectsCol)
          .doc(projId)
          .collection(subcollectionTasksName)
          .orderBy(FieldPath.documentId())
          .limit(pageSize);
        if (subCursor) sq = sq.startAfter(subCursor);
        const subSnap = await sq.get();
        if (subSnap.empty) break;

        for (const subDoc of subSnap.docs) {
          result.scanned.projectSubcollections++;
          await verifyRecord(
            subDoc.id,
            `${projectsCol}/${projId}/${subcollectionTasksName}`,
            subDoc.data() as Record<string, any>,
            projId
          );
        }

        subCursor = subSnap.docs[subSnap.docs.length - 1].id;
        if (subSnap.size < pageSize) break;
      }
    }

    projCursor = projSnap.docs[projSnap.docs.length - 1].id;
    if (projSnap.size < pageSize) break;
  }

  result.parityPassed =
    result.missingInCanonical.length === 0 &&
    result.fieldDivergences.length === 0 &&
    result.ownershipMismatches.length === 0 &&
    result.invalidSourceRecords.length === 0;

  return result;
}
