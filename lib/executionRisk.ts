/**
 * Pure Deterministic Execution Risk & Progress-Drift Engine (Step 3.3C)
 *
 * Evaluates evidence-backed execution risks strictly from factual execution signals
 * (Step 3.3B), dependency graphs (lib/taskScheduling.ts), canonical status helpers
 * (lib/executionMetrics.ts), and explicit historical meeting snapshots.
 *
 * Non-mutation & Scope Guarantees:
 * - Pure, side-effect-free evaluation; zero Firestore reads/writes.
 * - Never emits AI-generated guesses, notification records, or recommendation objects.
 * - Never mutates tasks, dates, owners, priorities, or canonical task statuses.
 * - Identical inputs + referenceDate always produce identical sorted outputs.
 */

import { isActiveTask } from './executionMetrics';
import {
  evaluateFactualExecutionSignals,
  type ExecutionSignal,
  type ExecutionSignalProvenance,
  type ExecutionSignalReport
} from './executionSignals';
import {
  parseCalendarDate,
  formatCalendarDate,
  diffCalendarDays,
  buildDependencyGraph,
  collectTransitiveDownstreamIds
} from './taskScheduling';

export type ExecutionRiskType =
  | 'age_tier_escalation'
  | 'dependency_bottleneck'
  | 'repeated_deadline_slippage'
  | 'progress_drift';

export type ExecutionRiskSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface AgeTierThresholds {
  medium: number;   // Default: 7 days since creation
  high: number;     // Default: 14 days since creation
  critical: number; // Default: 30 days since creation
}

export interface DependencyBottleneckThresholds {
  highMinDownstream: number;     // Default: 2 active blocked downstream tasks
  criticalMinDownstream: number; // Default: 4 active blocked downstream tasks
}

export interface RepeatedSlippageThresholds {
  highMinRevisions: number;          // Default: 2 due-date push revisions
  criticalMinRevisions: number;      // Default: 3 due-date push revisions
  highMinCumulativeDays: number;     // Default: 14 cumulative days slipped
  criticalMinCumulativeDays: number; // Default: 30 cumulative days slipped
}

export interface ExecutionRiskOptions {
  referenceDate?: Date | number | string;
  approachingWindowDays?: number;
  ageTiersDays?: Partial<AgeTierThresholds>;
  bottleneckThresholds?: Partial<DependencyBottleneckThresholds>;
  slippageThresholds?: Partial<RepeatedSlippageThresholds>;
}

export interface MeetingTaskSnapshotEntry {
  taskId?: string;
  sourceTaskId?: string;
  id?: string;
  sourceActionItem?: string;
  sourceDecisionId?: string;
  title?: string;
  status?: string;
  progressPercentage?: number;
  dueDate?: string | null;
  completedSubTasks?: number;
  totalSubTasks?: number;
}

export interface MeetingSnapshotRecord {
  meetingId: string;
  recordingId?: string | null;
  meetingSessionId?: string | null;
  title?: string;
  timestamp: string;
  tasks: MeetingTaskSnapshotEntry[];
}

export interface EvaluateExecutionRisksInput {
  projectId: string;
  tasks: any[];
  exceptions?: any[];
  meetings?: any[];
  continuityResolutions?: any[];
  milestones?: any[];
  decisions?: any[];
  meetingSnapshots?: MeetingSnapshotRecord[];
}

export interface ExecutionRisk {
  riskId: string;
  riskType: ExecutionRiskType;
  severity: ExecutionRiskSeverity;
  projectId: string;
  sourceEntityType: 'task' | 'milestone' | 'decision';
  sourceTaskId?: string;
  sourceDecisionId?: string;
  title: string;
  provenance: ExecutionSignalProvenance;
  signalIds: string[];
  evidence: string;
  detectedAt: string;
  supportingRefs: {
    taskIds?: string[];
    downstreamTaskIds?: string[];
    prerequisiteTaskIds?: string[];
    meetingIds?: string[];
    activityActions?: string[];
  };
  metrics: Record<string, any>;
}

export interface ExecutionRiskReport {
  projectId: string;
  referenceDate: string; // YYYY-MM-DD (UTC)
  detectedAt: string;    // ISO 8601 UTC timestamp
  thresholdsApplied: {
    ageTiersDays: AgeTierThresholds;
    bottleneckThresholds: DependencyBottleneckThresholds;
    slippageThresholds: RepeatedSlippageThresholds;
  };
  signalSummary: ExecutionSignalReport['summary'];
  risks: ExecutionRisk[];
  summary: {
    totalRisks: number;
    byType: Record<ExecutionRiskType, number>;
    bySeverity: Record<ExecutionRiskSeverity, number>;
  };
  historicalDataLimitations: string[];
}

const DEFAULT_AGE_TIERS: AgeTierThresholds = {
  medium: 7,
  high: 14,
  critical: 30,
};

const DEFAULT_BOTTLENECK_THRESHOLDS: DependencyBottleneckThresholds = {
  highMinDownstream: 2,
  criticalMinDownstream: 4,
};

const DEFAULT_SLIPPAGE_THRESHOLDS: RepeatedSlippageThresholds = {
  highMinRevisions: 2,
  criticalMinRevisions: 3,
  highMinCumulativeDays: 14,
  criticalMinCumulativeDays: 30,
};

const ALL_RISK_TYPES: ExecutionRiskType[] = [
  'age_tier_escalation',
  'dependency_bottleneck',
  'repeated_deadline_slippage',
  'progress_drift',
];

const SEVERITY_ORDER: ExecutionRiskSeverity[] = ['low', 'medium', 'high', 'critical'];

function resolveReferenceInstant(refInput?: Date | number | string): {
  refDateStr: string;
  refIso: string;
  refEndOfDayMs: number;
} {
  let refDate: Date;
  if (refInput instanceof Date) {
    refDate = Number.isNaN(refInput.getTime()) ? new Date() : new Date(refInput.getTime());
  } else if (typeof refInput === 'number') {
    refDate = Number.isNaN(refInput) ? new Date() : new Date(refInput);
  } else if (typeof refInput === 'string' && refInput.trim()) {
    const parsedCal = parseCalendarDate(refInput.trim());
    if (parsedCal && /^\d{4}-\d{2}-\d{2}$/.test(refInput.trim())) {
      refDate = new Date(Date.UTC(parsedCal.year, parsedCal.month - 1, parsedCal.day, 0, 0, 0, 0));
    } else {
      const ms = Date.parse(refInput.trim());
      refDate = Number.isNaN(ms) ? new Date() : new Date(ms);
    }
  } else {
    refDate = new Date();
  }

  const refDateStr = formatCalendarDate({
    year: refDate.getUTCFullYear(),
    month: refDate.getUTCMonth() + 1,
    day: refDate.getUTCDate(),
  });
  const refEndOfDayMs = Date.UTC(
    refDate.getUTCFullYear(),
    refDate.getUTCMonth(),
    refDate.getUTCDate(),
    23,
    59,
    59,
    999
  );

  return {
    refDateStr,
    refIso: refDate.toISOString(),
    refEndOfDayMs,
  };
}

function buildTaskProvenance(task: any): ExecutionSignalProvenance {
  return {
    sourceRecordingId: task?.sourceRecordingId || null,
    sourceMeetingSessionId: task?.sourceMeetingSessionId || null,
    sourceDecisionId: task?.sourceDecisionId || null,
    sourceActionItem: task?.sourceActionItem || null,
  };
}

function extractStrictDateStr(raw: any): string | null {
  if (raw && typeof raw === 'object' && typeof raw.toDate === 'function') {
    const d = raw.toDate();
    if (d instanceof Date && !Number.isNaN(d.getTime())) {
      return formatCalendarDate({
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
      });
    }
    return null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  const cal = parseCalendarDate(trimmed);
  if (!cal) return null;
  // Also reject non-calendar timestamp gibberish if full ISO string has NaN time
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsedMs = Date.parse(trimmed);
    if (Number.isNaN(parsedMs)) return null;
  }
  return formatCalendarDate(cal);
}

/**
 * Normalizes supported snapshot task status into an ordinal progression rank.
 * Returns null if status is absent or unsupported (never invents rank).
 */
function normalizeSnapshotStatusRank(status: any): { normalized: string; rank: number; isCompleted: boolean } | null {
  if (typeof status !== 'string' || !status.trim()) return null;
  const s = status.trim().toLowerCase();
  if (s === 'completed' || s === 'done') {
    return { normalized: 'completed', rank: 3, isCompleted: true };
  }
  if (s === 'in_progress' || s === 'in progress') {
    return { normalized: 'in_progress', rank: 2, isCompleted: false };
  }
  if (s === 'pending' || s === 'todo') {
    return { normalized: 'pending', rank: 1, isCompleted: false };
  }
  if (s === 'overdue') {
    return { normalized: 'overdue', rank: 0, isCompleted: false };
  }
  return null;
}

interface NormalizedMeetingSnapshot {
  canonicalMeetingKey: string;
  meetingId: string;
  meetingTitle: string;
  timestampIso: string;
  timeMs: number;
  itemsByEntityKey: Map<string, MeetingTaskSnapshotEntry>;
}

/**
 * Extracts and deduplicates chronological meeting task snapshots.
 * Pairs recording <-> meetingSession documents pointing to the same logical meeting.
 * Only binds items possessing a stable cross-meeting identity (`taskId`, `sourceTaskId`,
 * `sourceActionItem`, `sourceDecisionId`, or explicit snapshot entries from `meetingSnapshots`).
 */
function buildComparableMeetingSnapshots(
  projectId: string,
  meetings: any[],
  explicitSnapshots: MeetingSnapshotRecord[],
  refEndOfDayMs: number
): NormalizedMeetingSnapshot[] {
  const mergedByCanonicalKey = new Map<string, NormalizedMeetingSnapshot>();

  const registerSnapshot = (params: {
    id: string;
    recordingId?: string | null;
    meetingSessionId?: string | null;
    title?: string;
    rawTime?: string;
    entries: MeetingTaskSnapshotEntry[];
    allowBareId: boolean;
  }) => {
    if (!params.id || !params.rawTime) return;
    const timeMs = Date.parse(params.rawTime);
    if (Number.isNaN(timeMs) || timeMs > refEndOfDayMs) return;

    const recId = params.recordingId || null;
    const sessId = params.meetingSessionId || null;
    const canonicalKey =
      recId && sessId ? [recId, sessId].sort().join('::') : (recId || sessId || params.id);

    let bucket = mergedByCanonicalKey.get(canonicalKey);
    if (!bucket) {
      bucket = {
        canonicalMeetingKey: canonicalKey,
        meetingId: params.id,
        meetingTitle: params.title || 'Project Meeting',
        timestampIso: new Date(timeMs).toISOString(),
        timeMs,
        itemsByEntityKey: new Map<string, MeetingTaskSnapshotEntry>(),
      };
      mergedByCanonicalKey.set(canonicalKey, bucket);
    }

    for (const entry of params.entries) {
      if (!entry || typeof entry !== 'object') continue;
      const stableKey =
        entry.taskId ||
        entry.sourceTaskId ||
        entry.sourceActionItem ||
        entry.sourceDecisionId ||
        (params.allowBareId ? entry.id : undefined);

      if (!stableKey || typeof stableKey !== 'string' || !stableKey.trim()) continue;
      const cleanKey = stableKey.trim();

      const existing = bucket.itemsByEntityKey.get(cleanKey);
      if (!existing) {
        bucket.itemsByEntityKey.set(cleanKey, { ...entry });
      } else {
        // Merge fields without overwriting earlier explicit fields with undefined
        bucket.itemsByEntityKey.set(cleanKey, {
          ...existing,
          ...Object.fromEntries(
            Object.entries(entry).filter(([, v]) => v !== undefined)
          ),
        });
      }
    }
  };

  // 1. Explicit structured meetingSnapshots array
  for (const snap of explicitSnapshots) {
    if (!snap || !snap.meetingId) continue;
    registerSnapshot({
      id: snap.meetingId,
      recordingId: snap.recordingId || null,
      meetingSessionId: snap.meetingSessionId || null,
      title: snap.title,
      rawTime: snap.timestamp,
      entries: Array.isArray(snap.tasks) ? snap.tasks : [],
      allowBareId: true,
    });
  }

  // 2. Stored meeting/recording documents containing explicit taskSnapshots or project-identified tracker entries
  for (const m of meetings) {
    if (!m || !m.id) continue;
    if (m.projectId !== undefined || Array.isArray(m.projectIds)) {
      const primaryOk = m.projectId === projectId;
      const multiOk = Array.isArray(m.projectIds) && m.projectIds.includes(projectId);
      if (!primaryOk && !multiOk) continue;
    }

    const rawTime = m.actualStartTime || m.scheduledStartTime || m.startTime || m.date || m.createdAt;
    const explicitTaskSnaps = Array.isArray(m.taskSnapshots) ? m.taskSnapshots : [];
    const trackerTasks = Array.isArray(m.executionTracker?.tasks) ? m.executionTracker.tasks : [];

    // Guard against conflating local recording IDs: only accept bare tracker `id` if explicitly flagged as authoritative project snapshot
    const recId = m.recordingId || (m.meetingSessionId ? m.id : null);
    const sessId = m.meetingSessionId || (m.recordingId ? m.id : null);

    if (explicitTaskSnaps.length > 0) {
      registerSnapshot({
        id: m.id,
        recordingId: recId,
        meetingSessionId: sessId,
        title: m.title || m.fileName,
        rawTime,
        entries: explicitTaskSnaps,
        allowBareId: true,
      });
    } else if (trackerTasks.length > 0) {
      registerSnapshot({
        id: m.id,
        recordingId: recId,
        meetingSessionId: sessId,
        title: m.title || m.fileName,
        rawTime,
        entries: trackerTasks,
        allowBareId: Boolean(m.isProjectSnapshot),
      });
    }
  }

  return Array.from(mergedByCanonicalKey.values()).sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Pure deterministic risk and progress-drift evaluator built on top of Step 3.3B signals.
 */
export function evaluateExecutionRisks(
  input: EvaluateExecutionRisksInput,
  options: ExecutionRiskOptions = {}
): ExecutionRiskReport {
  const {
    projectId,
    tasks = [],
    exceptions = [],
    meetings = [],
    continuityResolutions = [],
    milestones = [],
    decisions = [],
    meetingSnapshots = [],
  } = input;

  const { refDateStr, refIso, refEndOfDayMs } = resolveReferenceInstant(options.referenceDate);

  const ageTiers: AgeTierThresholds = {
    medium: options.ageTiersDays?.medium ?? DEFAULT_AGE_TIERS.medium,
    high: options.ageTiersDays?.high ?? DEFAULT_AGE_TIERS.high,
    critical: options.ageTiersDays?.critical ?? DEFAULT_AGE_TIERS.critical,
  };

  const bottleneckThresholds: DependencyBottleneckThresholds = {
    highMinDownstream:
      options.bottleneckThresholds?.highMinDownstream ?? DEFAULT_BOTTLENECK_THRESHOLDS.highMinDownstream,
    criticalMinDownstream:
      options.bottleneckThresholds?.criticalMinDownstream ?? DEFAULT_BOTTLENECK_THRESHOLDS.criticalMinDownstream,
  };

  const slippageThresholds: RepeatedSlippageThresholds = {
    highMinRevisions:
      options.slippageThresholds?.highMinRevisions ?? DEFAULT_SLIPPAGE_THRESHOLDS.highMinRevisions,
    criticalMinRevisions:
      options.slippageThresholds?.criticalMinRevisions ?? DEFAULT_SLIPPAGE_THRESHOLDS.criticalMinRevisions,
    highMinCumulativeDays:
      options.slippageThresholds?.highMinCumulativeDays ?? DEFAULT_SLIPPAGE_THRESHOLDS.highMinCumulativeDays,
    criticalMinCumulativeDays:
      options.slippageThresholds?.criticalMinCumulativeDays ?? DEFAULT_SLIPPAGE_THRESHOLDS.criticalMinCumulativeDays,
  };

  // Compute factual signals once using exact same referenceDate
  const signalReport = evaluateFactualExecutionSignals({
    projectId,
    tasks,
    exceptions,
    meetings,
    continuityResolutions,
    milestones,
    decisions,
    options: {
      referenceDate: options.referenceDate ?? refIso,
      approachingWindowDays: options.approachingWindowDays,
    },
  });

  const projectTasks = tasks.filter(
    t => t && t.id && (!t.projectId || t.projectId === projectId)
  );
  const taskMap = new Map<string, any>();
  const signalsByTaskId = new Map<string, ExecutionSignal[]>();

  for (const t of projectTasks) {
    taskMap.set(t.id, t);
  }
  for (const sig of signalReport.signals) {
    if (sig.sourceTaskId) {
      const list = signalsByTaskId.get(sig.sourceTaskId) || [];
      list.push(sig);
      signalsByTaskId.set(sig.sourceTaskId, list);
    }
  }

  const risks: ExecutionRisk[] = [];
  const historicalDataLimitations: string[] = [];

  // --------------------------------------------------------------------------
  // A. Age-tier escalation (highest applicable tier only, valid createdAt only)
  // --------------------------------------------------------------------------
  for (const task of projectTasks) {
    if (!isActiveTask(task)) continue;

    const createdStr = extractStrictDateStr(task.createdAt || task.acceptedAt);
    if (!createdStr) continue;

    const ageDays = diffCalendarDays(refDateStr, createdStr);
    if (ageDays === null || ageDays < ageTiers.medium) continue;

    let severity: ExecutionRiskSeverity;
    let appliedThreshold: number;
    let tierLabel: string;

    if (ageDays >= ageTiers.critical) {
      severity = 'critical';
      appliedThreshold = ageTiers.critical;
      tierLabel = 'critical_age_tier';
    } else if (ageDays >= ageTiers.high) {
      severity = 'high';
      appliedThreshold = ageTiers.high;
      tierLabel = 'high_age_tier';
    } else {
      severity = 'medium';
      appliedThreshold = ageTiers.medium;
      tierLabel = 'medium_age_tier';
    }

    const taskSignals = signalsByTaskId.get(task.id) || [];
    const relatedSignalIds = taskSignals
      .filter(s => s.signalType === 'multi_meeting_carryover' || s.signalType === 'repeated_deferral')
      .map(s => s.signalId);

    risks.push({
      riskId: `age_tier_escalation::task::${task.id}`,
      riskType: 'age_tier_escalation',
      severity,
      projectId,
      sourceEntityType: 'task',
      sourceTaskId: task.id,
      title: task.title || 'Untitled Task',
      provenance: buildTaskProvenance(task),
      signalIds: relatedSignalIds,
      evidence: `Active task has remained unresolved for ${ageDays} calendar day(s) since creation on ${createdStr} (age tier >= ${appliedThreshold} days; age alone does not assert a missed deadline).`,
      detectedAt: refIso,
      supportingRefs: {
        taskIds: [task.id],
      },
      metrics: {
        createdDate: createdStr,
        ageDays,
        tier: tierLabel,
        appliedThresholdDays: appliedThreshold,
        thresholds: ageTiers,
        status: task.status || 'pending',
      },
    });
  }

  // --------------------------------------------------------------------------
  // B. Dependency bottlenecks (reuses lib/taskScheduling.ts graph & cycle guard)
  // --------------------------------------------------------------------------
  const depGraph = buildDependencyGraph(projectTasks);

  for (const prereqTask of projectTasks) {
    // Completed, superseded, and cancelled prerequisites are not active bottlenecks
    if (!isActiveTask(prereqTask)) continue;

    const rawDownstreamIds = collectTransitiveDownstreamIds(prereqTask.id, depGraph.downstreamMap);
    const activeDownstreamIds = Array.from(rawDownstreamIds)
      .filter(did => {
        const dt = taskMap.get(did);
        return Boolean(dt && isActiveTask(dt));
      })
      .sort();

    if (activeDownstreamIds.length === 0) continue;

    const directActiveDownstreamIds = (depGraph.downstreamMap.get(prereqTask.id) || [])
      .filter(did => {
        const dt = taskMap.get(did);
        return Boolean(dt && isActiveTask(dt));
      })
      .sort();

    const prereqSignals = signalsByTaskId.get(prereqTask.id) || [];
    const prereqOverdueSignal = prereqSignals.find(s => s.signalType === 'overdue_task');
    const inCycle = depGraph.cycleTaskIds.has(prereqTask.id);
    const isMultiBottleneck = activeDownstreamIds.length >= bottleneckThresholds.highMinDownstream;

    let severity: ExecutionRiskSeverity;
    if (isMultiBottleneck) {
      if (
        activeDownstreamIds.length >= bottleneckThresholds.criticalMinDownstream ||
        Boolean(prereqOverdueSignal)
      ) {
        severity = 'critical';
      } else {
        severity = 'high';
      }
    } else {
      // Single blocked downstream task is explicitly lower severity unless prerequisite itself is overdue or cyclic
      severity = prereqOverdueSignal || inCycle ? 'medium' : 'low';
    }

    const bottleneckKind = isMultiBottleneck ? 'multi_task_bottleneck' : 'single_blocked_dependency';

    const linkedSignalIds: string[] = [];
    if (prereqOverdueSignal) linkedSignalIds.push(prereqOverdueSignal.signalId);
    for (const did of activeDownstreamIds) {
      const dsSignals = signalsByTaskId.get(did) || [];
      const blockedSig = dsSignals.find(s => s.signalType === 'blocked_dependency');
      if (blockedSig) linkedSignalIds.push(blockedSig.signalId);
    }

    risks.push({
      riskId: `dependency_bottleneck::task::${prereqTask.id}`,
      riskType: 'dependency_bottleneck',
      severity,
      projectId,
      sourceEntityType: 'task',
      sourceTaskId: prereqTask.id,
      title: prereqTask.title || 'Untitled Prerequisite',
      provenance: buildTaskProvenance(prereqTask),
      signalIds: Array.from(new Set(linkedSignalIds)).sort(),
      evidence: isMultiBottleneck
        ? `Incomplete prerequisite blocks ${activeDownstreamIds.length} active downstream task(s) (${directActiveDownstreamIds.length} direct), forming a multi-task execution bottleneck${prereqOverdueSignal ? ' while itself overdue' : ''}${inCycle ? ' (graph cycle detected)' : ''}.`
        : `Incomplete prerequisite directly/transitively blocks 1 active downstream task${prereqOverdueSignal ? ' while prerequisite is overdue' : ''}${inCycle ? ' (graph cycle detected)' : ''}.`,
      detectedAt: refIso,
      supportingRefs: {
        taskIds: [prereqTask.id],
        downstreamTaskIds: activeDownstreamIds,
      },
      metrics: {
        bottleneckKind,
        affectedDownstreamCount: activeDownstreamIds.length,
        directDownstreamCount: directActiveDownstreamIds.length,
        directDownstreamTaskIds: directActiveDownstreamIds,
        transitiveDownstreamTaskIds: activeDownstreamIds,
        prerequisiteOverdue: Boolean(prereqOverdueSignal),
        hasGraphCycle: inCycle,
        thresholds: bottleneckThresholds,
      },
    });
  }

  // --------------------------------------------------------------------------
  // C. Repeated deadline slippage (consumes Step 3.3B deadline_slippage signal)
  // --------------------------------------------------------------------------
  const slippageSignals = signalReport.signals.filter(s => s.signalType === 'deadline_slippage');
  for (const sig of slippageSignals) {
    const taskId = sig.sourceTaskId!;
    const task = taskMap.get(taskId);
    if (!task || !isActiveTask(task)) continue;

    const revisionCount: number = Number(sig.details.revisionCount || 0);
    const totalSlippageDays: number = Number(sig.details.totalSlippageDays || 0);
    const isRepeated = revisionCount >= slippageThresholds.highMinRevisions;

    let severity: ExecutionRiskSeverity;
    let slippagePattern: 'single_extension' | 'single_major_extension' | 'repeated_slippage';

    if (
      revisionCount >= slippageThresholds.criticalMinRevisions ||
      (isRepeated && totalSlippageDays >= slippageThresholds.criticalMinCumulativeDays)
    ) {
      severity = 'critical';
      slippagePattern = 'repeated_slippage';
    } else if (isRepeated) {
      severity = 'high';
      slippagePattern = 'repeated_slippage';
    } else if (totalSlippageDays >= slippageThresholds.criticalMinCumulativeDays) {
      severity = 'high';
      slippagePattern = 'single_major_extension';
    } else if (totalSlippageDays >= slippageThresholds.highMinCumulativeDays) {
      severity = 'medium';
      slippagePattern = 'single_extension';
    } else {
      severity = 'low';
      slippagePattern = 'single_extension';
    }

    risks.push({
      riskId: `repeated_deadline_slippage::task::${taskId}`,
      riskType: 'repeated_deadline_slippage',
      severity,
      projectId,
      sourceEntityType: 'task',
      sourceTaskId: taskId,
      title: sig.title,
      provenance: sig.provenance,
      signalIds: [sig.signalId],
      evidence: isRepeated
        ? `Deadline pushed back ${revisionCount} times (cumulative +${totalSlippageDays} day(s), from ${sig.details.previousDueDate} to ${sig.details.updatedDueDate}).`
        : `Single deadline extension pushed due date +${totalSlippageDays} day(s) from ${sig.details.previousDueDate} to ${sig.details.updatedDueDate}.`,
      detectedAt: refIso,
      supportingRefs: {
        taskIds: [taskId],
        activityActions: (sig.details.revisions || []).map((r: any) => r.action),
      },
      metrics: {
        isRepeated,
        slippagePattern,
        revisionCount,
        originalDueDate: sig.details.previousDueDate,
        revisedDueDate: sig.details.updatedDueDate,
        totalSlippageDays,
        revisions: sig.details.revisions || [],
        thresholds: slippageThresholds,
      },
    });
  }

  // --------------------------------------------------------------------------
  // D. Progress drift across comparable historical meeting snapshots
  // --------------------------------------------------------------------------
  const orderedSnapshots = buildComparableMeetingSnapshots(
    projectId,
    meetings,
    meetingSnapshots,
    refEndOfDayMs
  );

  if (orderedSnapshots.length < 2) {
    historicalDataLimitations.push(
      `Insufficient historical meeting task snapshots for project "${projectId}": found ${orderedSnapshots.length} snapshot meeting(s) (minimum 2 comparable meetings required).`
    );
  } else {
    // Group entity appearances chronologically across snapshots
    const appearancesByEntity = new Map<
      string,
      Array<{ snapshot: NormalizedMeetingSnapshot; entry: MeetingTaskSnapshotEntry }>
    >();

    for (const snap of orderedSnapshots) {
      for (const [entityKey, entry] of snap.itemsByEntityKey.entries()) {
        const list = appearancesByEntity.get(entityKey) || [];
        list.push({ snapshot: snap, entry });
        appearancesByEntity.set(entityKey, list);
      }
    }

    let comparableEntityPairsFound = 0;

    for (const [entityKey, timeline] of appearancesByEntity.entries()) {
      if (timeline.length < 2) continue;

      const linkedTask = taskMap.get(entityKey) ||
        projectTasks.find(
          t => t.sourceActionItem === entityKey || t.sourceDecisionId === entityKey
        );

      // If authoritative record exists and is completed/superseded/cancelled, exclude from active risk
      if (linkedTask && !isActiveTask(linkedTask)) continue;

      // Also skip if latest historical snapshot already shows terminal resolution or completion (no regression after)
      const firstEntry = timeline[0].entry;
      const latestEntry = timeline[timeline.length - 1].entry;

      const regressions: Array<{
        kind: 'due_date_pushed' | 'status_regression' | 'progress_percentage_regression';
        fromMeetingId: string;
        toMeetingId: string;
        details: string;
      }> = [];
      let hadComparableProgressField = false;
      let hadMeasurableAdvancement = false;

      for (let i = 1; i < timeline.length; i++) {
        const prev = timeline[i - 1];
        const next = timeline[i];

        // 1. Compare due dates only if BOTH snapshots provide valid calendar dates
        const prevDue = extractStrictDateStr(prev.entry.dueDate);
        const nextDue = extractStrictDateStr(next.entry.dueDate);
        if (prevDue && nextDue) {
          hadComparableProgressField = true;
          const pushDays = diffCalendarDays(nextDue, prevDue);
          if (pushDays !== null && pushDays > 0) {
            regressions.push({
              kind: 'due_date_pushed',
              fromMeetingId: prev.snapshot.meetingId,
              toMeetingId: next.snapshot.meetingId,
              details: `Due date pushed +${pushDays} day(s) from ${prevDue} (${prev.snapshot.meetingTitle}) to ${nextDue} (${next.snapshot.meetingTitle}).`,
            });
          }
        }

        // 2. Compare status ranks only if BOTH snapshots provide valid supported statuses
        const prevStatus = normalizeSnapshotStatusRank(prev.entry.status);
        const nextStatus = normalizeSnapshotStatusRank(next.entry.status);
        if (prevStatus && nextStatus) {
          hadComparableProgressField = true;
          if (nextStatus.rank < prevStatus.rank) {
            regressions.push({
              kind: 'status_regression',
              fromMeetingId: prev.snapshot.meetingId,
              toMeetingId: next.snapshot.meetingId,
              details: `Status regressed from "${prevStatus.normalized}" (${prev.snapshot.meetingTitle}) to "${nextStatus.normalized}" (${next.snapshot.meetingTitle}).`,
            });
          } else if (nextStatus.rank > prevStatus.rank) {
            hadMeasurableAdvancement = true;
          }
        }

        // 3. Compare progressPercentage only if BOTH snapshots provide finite numeric values
        if (
          typeof prev.entry.progressPercentage === 'number' &&
          Number.isFinite(prev.entry.progressPercentage) &&
          typeof next.entry.progressPercentage === 'number' &&
          Number.isFinite(next.entry.progressPercentage)
        ) {
          hadComparableProgressField = true;
          if (next.entry.progressPercentage < prev.entry.progressPercentage) {
            regressions.push({
              kind: 'progress_percentage_regression',
              fromMeetingId: prev.snapshot.meetingId,
              toMeetingId: next.snapshot.meetingId,
              details: `Completion progress regressed from ${prev.entry.progressPercentage}% to ${next.entry.progressPercentage}% between "${prev.snapshot.meetingTitle}" and "${next.snapshot.meetingTitle}".`,
            });
          } else if (next.entry.progressPercentage > prev.entry.progressPercentage) {
            hadMeasurableAdvancement = true;
          }
        }

        // 4. Compare subtask completion count if BOTH provide numeric completedSubTasks
        if (
          typeof prev.entry.completedSubTasks === 'number' &&
          typeof next.entry.completedSubTasks === 'number'
        ) {
          hadComparableProgressField = true;
          if (next.entry.completedSubTasks > prev.entry.completedSubTasks) {
            hadMeasurableAdvancement = true;
          }
        }
      }

      if (!hadComparableProgressField) {
        historicalDataLimitations.push(
          `Entity "${entityKey}" appeared in ${timeline.length} snapshots without shared comparable status, progressPercentage, or dueDate fields.`
        );
        continue;
      }

      comparableEntityPairsFound++;

      const latestStatusObj = normalizeSnapshotStatusRank(latestEntry.status);
      const isLatestCompleted = Boolean(latestStatusObj?.isCompleted);
      // Do not report stagnation if latest snapshot already completed without regression
      if (isLatestCompleted && regressions.length === 0) continue;

      const resolvedTaskId = linkedTask?.id || (firstEntry.taskId || firstEntry.sourceTaskId);
      const entityTitle = linkedTask?.title || latestEntry.title || firstEntry.title || entityKey;
      const provenance = linkedTask ? buildTaskProvenance(linkedTask) : {
        sourceRecordingId: timeline[0].snapshot.meetingId,
        sourceMeetingSessionId: null,
        sourceDecisionId: firstEntry.sourceDecisionId || null,
        sourceActionItem: firstEntry.sourceActionItem || null,
      };

      const taskSignals = resolvedTaskId ? (signalsByTaskId.get(resolvedTaskId) || []) : [];
      const relatedSignalIds = taskSignals
        .filter(s => s.signalType === 'multi_meeting_carryover' || s.signalType === 'deadline_slippage')
        .map(s => s.signalId);

      if (regressions.length > 0) {
        const regressedFromCompleted = timeline.some(
          (item, idx) =>
            idx > 0 &&
            normalizeSnapshotStatusRank(timeline[idx - 1].entry.status)?.isCompleted &&
            !normalizeSnapshotStatusRank(item.entry.status)?.isCompleted
        );
        const severity: ExecutionRiskSeverity =
          regressions.length >= 2 || regressedFromCompleted ? 'critical' : 'high';

        risks.push({
          riskId: `progress_drift::${resolvedTaskId ? 'task' : 'entity'}::${resolvedTaskId || entityKey}`,
          riskType: 'progress_drift',
          severity,
          projectId,
          sourceEntityType: 'task',
          sourceTaskId: resolvedTaskId,
          title: entityTitle,
          provenance,
          signalIds: relatedSignalIds,
          evidence: `Proven progress regression across ${timeline.length} comparable meeting snapshots: ${regressions.map(r => r.details).join(' ')}`,
          detectedAt: refIso,
          supportingRefs: {
            taskIds: resolvedTaskId ? [resolvedTaskId] : undefined,
            meetingIds: timeline.map(t => t.snapshot.meetingId),
          },
          metrics: {
            driftKind: 'proven_regression',
            comparableSnapshotCount: timeline.length,
            regressionCount: regressions.length,
            regressions,
            snapshotMeetingIds: timeline.map(t => t.snapshot.meetingId),
          },
        });
      } else if (!hadMeasurableAdvancement) {
        const severity: ExecutionRiskSeverity = timeline.length >= 3 ? 'high' : 'medium';

        risks.push({
          riskId: `progress_drift::${resolvedTaskId ? 'task' : 'entity'}::${resolvedTaskId || entityKey}`,
          riskType: 'progress_drift',
          severity,
          projectId,
          sourceEntityType: 'task',
          sourceTaskId: resolvedTaskId,
          title: entityTitle,
          provenance,
          signalIds: relatedSignalIds,
          evidence: `No recorded progress across ${timeline.length} comparable meeting snapshots (${timeline[0].snapshot.meetingTitle} through ${timeline[timeline.length - 1].snapshot.meetingTitle}); commitment remained unresolved without advancing comparable fields.`,
          detectedAt: refIso,
          supportingRefs: {
            taskIds: resolvedTaskId ? [resolvedTaskId] : undefined,
            meetingIds: timeline.map(t => t.snapshot.meetingId),
          },
          metrics: {
            driftKind: 'no_recorded_progress',
            comparableSnapshotCount: timeline.length,
            regressionCount: 0,
            regressions: [],
            snapshotMeetingIds: timeline.map(t => t.snapshot.meetingId),
          },
        });
      }
    }

    if (comparableEntityPairsFound === 0) {
      historicalDataLimitations.push(
        `No shared stable commitment identity had >= 2 comparable historical snapshots across meetings; progress drift omitted.`
      );
    }
  }

  // Deterministic ordering by riskId
  risks.sort((a, b) => a.riskId.localeCompare(b.riskId));

  const byType = {} as Record<ExecutionRiskType, number>;
  for (const rt of ALL_RISK_TYPES) byType[rt] = 0;

  const bySeverity = {} as Record<ExecutionRiskSeverity, number>;
  for (const sev of SEVERITY_ORDER) bySeverity[sev] = 0;

  for (const r of risks) {
    byType[r.riskType] = (byType[r.riskType] || 0) + 1;
    bySeverity[r.severity] = (bySeverity[r.severity] || 0) + 1;
  }

  return {
    projectId,
    referenceDate: refDateStr,
    detectedAt: refIso,
    thresholdsApplied: {
      ageTiersDays: ageTiers,
      bottleneckThresholds,
      slippageThresholds,
    },
    signalSummary: signalReport.summary,
    risks,
    summary: {
      totalRisks: risks.length,
      byType,
      bySeverity,
    },
    historicalDataLimitations,
  };
}
