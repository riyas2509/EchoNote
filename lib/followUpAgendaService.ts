import crypto from 'crypto';
import express from 'express';
import { db as defaultDb } from './firebaseAdmin.ts';
import {
  requireAuth,
  resolveProjectAccess,
  AuthenticatedRequest,
} from '../middleware/auth.ts';
import {
  FollowUpAgendaCategory,
  FollowUpAgendaExpectedOutcome,
  FollowUpAgendaItem,
  FollowUpAgendaLinkedRecommendationMeta,
  FollowUpManualAgendaItem,
  FollowUpMeeting,
  FollowUpRecommendationRecord,
  StructuredFollowUpAgenda,
} from '../types.ts';
import {
  evaluateFactualExecutionSignals,
  ExecutionSignal,
} from './executionSignals.ts';
import {
  evaluateExecutionRisks,
  ExecutionRisk,
} from './executionRisk.ts';
import {
  isActiveTask,
} from './executionMetrics.ts';
import { parseCalendarDate, formatCalendarDate } from './taskScheduling.ts';
import {
  getRecommendationsCollectionRef,
  isValidSafeId,
  MAX_SOURCE_SCAN_DOCS,
  RecommendationServiceError,
} from './followUpRecommendationService.ts';

export const DEFAULT_MAX_AGENDA_ITEMS = 25;
export const MAX_AGENDA_ITEMS_LIMIT = 50;

export const ALL_AGENDA_CATEGORIES: readonly FollowUpAgendaCategory[] = [
  'critical_overdue',
  'blocked_dependencies',
  'repeated_deferrals',
  'unresolved_commitments',
  'unassigned_commitments',
  'deadline_slippage',
  'execution_bottlenecks',
  'progress_regressions',
  'pending_recommendations',
  'deferred_topics',
] as const;

const SEVERITY_WEIGHT: Record<'low' | 'medium' | 'high' | 'critical', number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const CATEGORY_ORDER_WEIGHT: Record<FollowUpAgendaCategory, number> = {
  critical_overdue: 10,
  blocked_dependencies: 20,
  execution_bottlenecks: 25,
  repeated_deferrals: 30,
  unassigned_commitments: 40,
  deadline_slippage: 50,
  progress_regressions: 55,
  unresolved_commitments: 60,
  pending_recommendations: 65,
  deferred_topics: 70,
};

export interface BuildAgendaInput {
  projectId: string;
  organizationId: string | null;
  tasks: any[];
  exceptions?: any[];
  recordings?: any[];
  meetingSessions?: any[];
  continuityResolutions?: any[];
  decisions?: any[];
  recommendations?: FollowUpRecommendationRecord[];
  priorFollowUpMeetings?: FollowUpMeeting[];
  targetMeetingId?: string | null;
  followUpDraftId?: string | null;
  referenceDate?: Date | number | string;
  maxItems?: number;
  maxPerCategory?: number;
  includeCategories?: FollowUpAgendaCategory[];
  existingManualItems?: FollowUpManualAgendaItem[];
  existingUserAuthoredAgenda?: string | null;
  truncatedSources?: boolean;
}

interface ResolvedReferenceWindow {
  refDateStr: string;
  refIso: string;
  refEndOfDayMs: number;
  evalNowMs: number;
}

function toUtcDateString(ms: number): string {
  const d = new Date(ms);
  return formatCalendarDate({
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  });
}

function resolveReferenceWindow(referenceDate?: Date | number | string): ResolvedReferenceWindow {
  let evalNowMs: number;
  let refDateStr: string;

  if (referenceDate instanceof Date) {
    evalNowMs = referenceDate.getTime();
    refDateStr = toUtcDateString(evalNowMs);
  } else if (typeof referenceDate === 'number' && !isNaN(referenceDate)) {
    evalNowMs = referenceDate;
    refDateStr = toUtcDateString(evalNowMs);
  } else if (typeof referenceDate === 'string' && referenceDate.trim()) {
    const trimmed = referenceDate.trim();
    const cal = parseCalendarDate(trimmed);
    if (cal && trimmed.length === 10) {
      refDateStr = trimmed;
      evalNowMs = Date.UTC(cal.year, cal.month - 1, cal.day, 23, 59, 59, 999);
    } else {
      const parsed = Date.parse(trimmed);
      if (isNaN(parsed)) {
        throw new RecommendationServiceError(400, 'INVALID_REFERENCE_DATE', 'Invalid referenceDate provided.');
      }
      evalNowMs = parsed;
      refDateStr = toUtcDateString(evalNowMs);
    }
  } else {
    evalNowMs = Date.now();
    refDateStr = toUtcDateString(evalNowMs);
  }

  const cal = parseCalendarDate(refDateStr)!;
  const refEndOfDayMs = Date.UTC(cal.year, cal.month - 1, cal.day, 23, 59, 59, 999);

  return {
    refDateStr,
    refIso: new Date(evalNowMs).toISOString(),
    refEndOfDayMs,
    evalNowMs,
  };
}

function computeAgendaItemId(
  projectId: string,
  category: FollowUpAgendaCategory,
  sourceKind: FollowUpAgendaItem['sourceEntityKind'],
  entityId: string
): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${projectId}|${category}|${sourceKind}|${entityId}`)
    .digest('hex')
    .slice(0, 18);
  return `ag_${category}_${digest}`;
}

function normalizeSeverityToPriority(
  sev: 'low' | 'medium' | 'high' | 'critical'
): 'low' | 'medium' | 'high' | 'urgent' {
  switch (sev) {
    case 'critical':
      return 'urgent';
    case 'high':
      return 'high';
    case 'medium':
      return 'medium';
    default:
      return 'low';
  }
}

function parseSortableDueMs(dueDate?: string | null): number {
  if (!dueDate || typeof dueDate !== 'string') return Number.MAX_SAFE_INTEGER;
  const cal = parseCalendarDate(dueDate.trim());
  if (cal) return Date.UTC(cal.year, cal.month - 1, cal.day);
  const parsed = Date.parse(dueDate.trim());
  return isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
}

function computePriorityTier(
  category: FollowUpAgendaCategory,
  severity: 'low' | 'medium' | 'high' | 'critical',
  sourceEntityKind: FollowUpAgendaItem['sourceEntityKind']
): number {
  if (category === 'critical_overdue' || severity === 'critical') return 1;
  if (category === 'blocked_dependencies' || category === 'execution_bottlenecks') return 2;
  if (category === 'repeated_deferrals' || sourceEntityKind === 'decision') return 3;
  if (category === 'unassigned_commitments') return 4;
  if (category === 'deadline_slippage' || category === 'progress_regressions') return 5;
  if (category === 'unresolved_commitments' || category === 'pending_recommendations') return 6;
  return 7; // deferred_topics
}

interface CanonicalMeetingNode {
  canonicalId: string;
  recordingId: string | null;
  meetingSessionId: string | null;
  rawIds: Set<string>;
  title: string;
  dateIso: string;
  timeMs: number;
  rawDoc: any;
}

/**
 * Normalizes and deduplicates recordings + meetingSessions while strictly excluding the target meeting
 * and any meetings occurring after the evaluation cutoff timestamp.
 */
function buildDedupedHistoricalMeetings(params: {
  projectId: string;
  recordings: any[];
  meetingSessions: any[];
  targetMeetingId: string | null;
  targetPairedIds: Set<string>;
  cutoffTimeMs: number;
}): {
  historicalNodes: CanonicalMeetingNode[];
  excludedRawIds: Set<string>;
  canonicalIdByRawId: Map<string, string>;
  nodeByCanonicalId: Map<string, CanonicalMeetingNode>;
} {
  const { projectId, recordings, meetingSessions, targetMeetingId, targetPairedIds, cutoffTimeMs } = params;
  const allDocs = [...recordings, ...meetingSessions];
  const excludedRawIds = new Set<string>(targetPairedIds);
  if (targetMeetingId) excludedRawIds.add(targetMeetingId);

  const byLogicalKey = new Map<string, CanonicalMeetingNode>();
  const canonicalIdByRawId = new Map<string, string>();

  // Sort deterministically by raw ID before merging paired docs
  const sortedDocs = [...allDocs]
    .filter((d) => d && d.id)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));

  for (const m of sortedDocs) {
    if (m.projectId !== undefined || Array.isArray(m.projectIds)) {
      const matchesPrimary = m.projectId === projectId;
      const matchesMulti = Array.isArray(m.projectIds) && m.projectIds.includes(projectId);
      if (!matchesPrimary && !matchesMulti) continue;
    }

    const rawTime = m.actualStartTime || m.scheduledStartTime || m.startTime || m.date || m.createdAt;
    if (!rawTime) continue;
    const timeMs = Date.parse(rawTime);
    if (isNaN(timeMs)) continue;

    const recId: string | null = m.recordingId || (m.meetingSessionId ? m.id : null);
    const sessId: string | null = m.meetingSessionId || (m.recordingId ? m.id : null);

    const isTarget =
      (targetMeetingId && (m.id === targetMeetingId || recId === targetMeetingId || sessId === targetMeetingId)) ||
      targetPairedIds.has(m.id) ||
      (recId && targetPairedIds.has(recId)) ||
      (sessId && targetPairedIds.has(sessId));

    if (isTarget || timeMs > cutoffTimeMs) {
      excludedRawIds.add(m.id);
      if (recId) excludedRawIds.add(recId);
      if (sessId) excludedRawIds.add(sessId);
      continue;
    }

    const logicalKey = recId && sessId ? [recId, sessId].sort().join('::') : m.id;
    const existing = byLogicalKey.get(logicalKey);
    if (!existing) {
      const canonicalId = recId || m.id;
      const node: CanonicalMeetingNode = {
        canonicalId,
        recordingId: recId || m.id,
        meetingSessionId: sessId || null,
        rawIds: new Set<string>([m.id, ...(recId ? [recId] : []), ...(sessId ? [sessId] : [])]),
        title: m.title || m.fileName || 'Prior Meeting',
        dateIso: new Date(timeMs).toISOString(),
        timeMs,
        rawDoc: m,
      };
      byLogicalKey.set(logicalKey, node);
    } else {
      existing.rawIds.add(m.id);
      if (recId) existing.rawIds.add(recId);
      if (sessId) existing.rawIds.add(sessId);
      // Prefer recording document raw payload when pairing recording + session
      if (m.unifiedIntelligence || m.summary || m.executionTracker) {
        existing.rawDoc = m;
        existing.title = m.title || m.fileName || existing.title;
      }
    }
  }

  const nodeByCanonicalId = new Map<string, CanonicalMeetingNode>();
  const historicalNodes = Array.from(byLogicalKey.values()).sort((a, b) => a.timeMs - b.timeMs);
  for (const node of historicalNodes) {
    nodeByCanonicalId.set(node.canonicalId, node);
    for (const rid of node.rawIds) {
      canonicalIdByRawId.set(rid, node.canonicalId);
    }
  }

  return {
    historicalNodes,
    excludedRawIds,
    canonicalIdByRawId,
    nodeByCanonicalId,
  };
}

/**
 * Pure, deterministic continuity-aware agenda builder.
 * Does not mutate inputs, create notifications, approve recommendations, or modify tasks/meetings.
 */
export function buildContinuityAwareAgenda(input: BuildAgendaInput): StructuredFollowUpAgenda {
  const {
    projectId,
    tasks = [],
    exceptions = [],
    recordings = [],
    meetingSessions = [],
    continuityResolutions = [],
    decisions = [],
    recommendations = [],
    priorFollowUpMeetings = [],
    targetMeetingId = null,
    followUpDraftId = null,
    referenceDate,
    maxItems = DEFAULT_MAX_AGENDA_ITEMS,
    maxPerCategory,
    includeCategories,
    existingManualItems = [],
    existingUserAuthoredAgenda = null,
    truncatedSources = false,
  } = input;

  const { refDateStr, refIso, refEndOfDayMs, evalNowMs } = resolveReferenceWindow(referenceDate);
  const clampedMaxItems = Math.min(Math.max(Math.floor(maxItems || DEFAULT_MAX_AGENDA_ITEMS), 1), MAX_AGENDA_ITEMS_LIMIT);
  const allowedCategorySet =
    Array.isArray(includeCategories) && includeCategories.length > 0
      ? new Set<FollowUpAgendaCategory>(includeCategories)
      : null;

  const limitations: string[] = [];
  if (truncatedSources) {
    limitations.push(`Project records exceeded bounded scan limit (${MAX_SOURCE_SCAN_DOCS}); oldest entries may be omitted.`);
  }

  // Resolve paired IDs and timestamp for targetMeetingId if present in supplied recordings/sessions
  const targetPairedIds = new Set<string>();
  let targetTimeMs: number | null = null;
  if (targetMeetingId) {
    targetPairedIds.add(targetMeetingId);
    for (const m of [...recordings, ...meetingSessions]) {
      if (!m?.id) continue;
      if (m.id === targetMeetingId || m.recordingId === targetMeetingId || m.meetingSessionId === targetMeetingId) {
        targetPairedIds.add(m.id);
        if (m.recordingId) targetPairedIds.add(m.recordingId);
        if (m.meetingSessionId) targetPairedIds.add(m.meetingSessionId);
        const rawT = m.actualStartTime || m.scheduledStartTime || m.startTime || m.date || m.createdAt;
        if (rawT) {
          const parsed = Date.parse(rawT);
          if (!isNaN(parsed)) {
            targetTimeMs = targetTimeMs === null ? parsed : Math.min(targetTimeMs, parsed);
          }
        }
      }
    }
  }

  const cutoffTimeMs = targetTimeMs !== null ? Math.min(targetTimeMs, refEndOfDayMs) : refEndOfDayMs;

  const {
    historicalNodes,
    excludedRawIds,
    canonicalIdByRawId,
    nodeByCanonicalId,
  } = buildDedupedHistoricalMeetings({
    projectId,
    recordings,
    meetingSessions,
    targetMeetingId,
    targetPairedIds,
    cutoffTimeMs,
  });

  // Helper: map any raw meeting/recording IDs to deduplicated canonical historical IDs (dropping excluded target/future meetings)
  const normalizeMeetingIds = (rawIds: Array<string | null | undefined>): string[] => {
    const out = new Set<string>();
    for (const raw of rawIds) {
      if (!raw || typeof raw !== 'string') continue;
      if (excludedRawIds.has(raw)) continue;
      const mapped = canonicalIdByRawId.get(raw);
      if (mapped) {
        out.add(mapped);
      } else if (historicalNodes.some((n) => n.canonicalId === raw)) {
        out.add(raw);
      }
    }
    return Array.from(out).sort();
  };

  // Filter tasks: project-scoped, active (non-completed/superseded/cancelled), and not created exclusively by excluded target/future meeting
  const activeProjectTasks = tasks.filter((t) => {
    if (!t?.id || (t.projectId && t.projectId !== projectId)) return false;
    if (!isActiveTask(t)) return false;
    if (
      targetMeetingId &&
      ((t.sourceRecordingId && targetPairedIds.has(t.sourceRecordingId)) ||
        (t.sourceMeetingSessionId && targetPairedIds.has(t.sourceMeetingSessionId)))
    ) {
      return false;
    }
    return true;
  });

  const taskById = new Map<string, any>();
  for (const t of activeProjectTasks) {
    taskById.set(t.id, t);
  }

  // Only pass deduplicated prior meeting docs to signals & risk evaluators so future/target meetings never leak into carryovers or snapshots
  const historicalMeetingDocs = historicalNodes.map((n) => n.rawDoc);

  const signalReport = evaluateFactualExecutionSignals({
    projectId,
    tasks: activeProjectTasks,
    exceptions,
    meetings: historicalMeetingDocs,
    continuityResolutions,
    decisions,
    options: { referenceDate: refIso },
  });

  const riskReport = evaluateExecutionRisks(
    {
      projectId,
      tasks: activeProjectTasks,
      exceptions,
      meetings: historicalMeetingDocs,
      continuityResolutions,
      decisions,
    },
    { referenceDate: refIso }
  );

  // Build continuity resolution lookup (resolved, superseded, cancelled)
  const continuityMap = new Map<string, any>();
  for (const cr of continuityResolutions) {
    if (cr?.id) continuityMap.set(cr.id, cr);
    if (cr?.itemId) continuityMap.set(cr.itemId, cr);
  }

  // Track which tasks/topics/decisions previously appeared unresolved in earlier follow-up agendas
  const previousFollowUpByEntityKey = new Map<string, string>();
  for (const fm of priorFollowUpMeetings) {
    if (!fm?.id || fm.id === followUpDraftId) continue;
    if (fm.status === 'cancelled') continue;
    const fmCreatedMs = fm.createdAt ? Date.parse(fm.createdAt) : 0;
    if (fmCreatedMs > refEndOfDayMs) continue;

    if (fm.structuredAgenda?.items) {
      for (const prevItem of fm.structuredAgenda.items) {
        if (prevItem.sourceTaskId && !previousFollowUpByEntityKey.has(`task:${prevItem.sourceTaskId}`)) {
          previousFollowUpByEntityKey.set(`task:${prevItem.sourceTaskId}`, fm.id);
        }
        if (prevItem.sourceContinuityItemId && !previousFollowUpByEntityKey.has(`topic:${prevItem.sourceContinuityItemId}`)) {
          previousFollowUpByEntityKey.set(`topic:${prevItem.sourceContinuityItemId}`, fm.id);
        }
      }
    }
    for (const tid of fm.relatedTaskIds || []) {
      if (!previousFollowUpByEntityKey.has(`task:${tid}`)) {
        previousFollowUpByEntityKey.set(`task:${tid}`, fm.id);
      }
    }
  }

  // Index eligible persisted recommendations (pending, unapplied approved, or expired snoozed with active evidence;
  // NEVER dismissed, NEVER applied, NEVER active unexpired snoozed!)
  const eligibleRecsByTaskId = new Map<string, Array<{ rec: FollowUpRecommendationRecord; expiredSnooze: boolean }>>();
  const eligibleRecsByTopicId = new Map<string, Array<{ rec: FollowUpRecommendationRecord; expiredSnooze: boolean }>>();
  const standaloneEligibleRecs: Array<{ rec: FollowUpRecommendationRecord; expiredSnooze: boolean }> = [];

  for (const rec of recommendations) {
    if (!rec?.id || (rec.projectId && rec.projectId !== projectId)) continue;
    if (rec.status === 'dismissed' || rec.status === 'applied') continue;

    let expiredSnooze = false;
    if (rec.status === 'snoozed') {
      const snoozeMs = rec.snooze?.snoozedUntil ? Date.parse(rec.snooze.snoozedUntil) : NaN;
      if (isNaN(snoozeMs) || evalNowMs < snoozeMs) {
        continue; // Snooze deadline still in the future relative to reference window
      }
      expiredSnooze = true;
    }

    // Verify source item isn't terminal/completed
    if (rec.sourceTaskId) {
      const linkedTask = tasks.find((t) => t?.id === rec.sourceTaskId);
      if (linkedTask && !isActiveTask(linkedTask)) continue;
      if (!linkedTask) continue;
    }
    if (rec.sourceContinuityItemId) {
      const cr = continuityMap.get(rec.sourceContinuityItemId) || continuityMap.get(`${projectId}_${rec.sourceContinuityItemId}`);
      if (cr && ['resolved', 'superseded', 'cancelled'].includes(cr.outcome)) continue;
    }

    if (rec.sourceTaskId && taskById.has(rec.sourceTaskId)) {
      const list = eligibleRecsByTaskId.get(rec.sourceTaskId) || [];
      list.push({ rec, expiredSnooze });
      eligibleRecsByTaskId.set(rec.sourceTaskId, list);
    } else if (rec.sourceContinuityItemId) {
      const list = eligibleRecsByTopicId.get(rec.sourceContinuityItemId) || [];
      list.push({ rec, expiredSnooze });
      eligibleRecsByTopicId.set(rec.sourceContinuityItemId, list);
    } else {
      standaloneEligibleRecs.push({ rec, expiredSnooze });
    }
  }

  // Index signals, risks, exceptions by taskId
  const signalsByTaskId = new Map<string, ExecutionSignal[]>();
  for (const sig of signalReport.signals) {
    if (sig.sourceTaskId) {
      const list = signalsByTaskId.get(sig.sourceTaskId) || [];
      list.push(sig);
      signalsByTaskId.set(sig.sourceTaskId, list);
    }
  }

  const risksByTaskId = new Map<string, ExecutionRisk[]>();
  for (const r of riskReport.risks) {
    if (r.sourceTaskId) {
      const list = risksByTaskId.get(r.sourceTaskId) || [];
      list.push(r);
      risksByTaskId.set(r.sourceTaskId, list);
    }
  }

  const exceptionsByTaskId = new Map<string, any[]>();
  for (const ex of exceptions) {
    if (!ex?.id || ex.projectId !== projectId) continue;
    if (!['open', 'acknowledged', 'in_progress'].includes(ex.status)) continue;
    if (ex.taskId && taskById.has(ex.taskId)) {
      const list = exceptionsByTaskId.get(ex.taskId) || [];
      list.push(ex);
      exceptionsByTaskId.set(ex.taskId, list);
    }
  }

  const rawItems: FollowUpAgendaItem[] = [];

  // --------------------------------------------------------------------------
  // Group A: Consolidated Per-Task Agenda Items (avoids duplicate discussion items!)
  // --------------------------------------------------------------------------
  for (const task of activeProjectTasks) {
    const taskSignals = signalsByTaskId.get(task.id) || [];
    const taskRisks = risksByTaskId.get(task.id) || [];
    const taskExceptions = exceptionsByTaskId.get(task.id) || [];
    const taskRecEntries = eligibleRecsByTaskId.get(task.id) || [];
    const prevFollowUpId = previousFollowUpByEntityKey.get(`task:${task.id}`) || null;

    const isMeetingOriginatedPrior = Boolean(
      (task.sourceRecordingId && canonicalIdByRawId.has(task.sourceRecordingId)) ||
        (task.sourceMeetingSessionId && canonicalIdByRawId.has(task.sourceMeetingSessionId)) ||
        task.sourceType === 'meeting_action_item' ||
        task.sourceType === 'meeting_decision'
    );

    const hasSignalsOrRisks = taskSignals.length > 0 || taskRisks.length > 0 || taskExceptions.length > 0;
    if (!hasSignalsOrRisks && taskRecEntries.length === 0 && !prevFollowUpId && !isMeetingOriginatedPrior) {
      continue;
    }

    const overdueSig = taskSignals.find((s) => s.signalType === 'overdue_task');
    const blockedSig = taskSignals.find((s) => s.signalType === 'blocked_dependency');
    const deferralSig = taskSignals.find((s) => s.signalType === 'repeated_deferral');
    const carryoverSig = taskSignals.find((s) => s.signalType === 'multi_meeting_carryover');
    const unassignedSig = taskSignals.find((s) => s.signalType === 'unassigned_active_commitment');
    const approachingSig = taskSignals.find((s) => s.signalType === 'approaching_deadline');

    const bottleneckRisk = taskRisks.find(
      (r) =>
        r.riskType === 'dependency_bottleneck' &&
        (Number(r.metrics?.affectedDownstreamCount || 0) >= 2 ||
          Boolean(r.metrics?.hasGraphCycle) ||
          Boolean(r.metrics?.prerequisiteOverdue))
    );
    const slippageRisk = taskRisks.find((r) => r.riskType === 'repeated_deadline_slippage');
    const regressionRisk = taskRisks.find(
      (r) => r.riskType === 'progress_drift' && r.metrics?.driftKind === 'proven_regression'
    );

    const daysOverdue = overdueSig ? Number(overdueSig.details?.daysOverdue || 0) : 0;
    const hasCriticalException = taskExceptions.some((ex) => ex.severity === 'critical');
    const hasCriticalRisk = taskRisks.some((r) => r.severity === 'critical');

    // Compute consolidated severity carefully (NEVER auto-classify all overdue tasks as critical!)
    let itemSeverity: 'low' | 'medium' | 'high' | 'critical' = 'medium';
    if (
      daysOverdue >= 14 ||
      (daysOverdue >= 7 && task.priority === 'urgent') ||
      hasCriticalException ||
      hasCriticalRisk
    ) {
      itemSeverity = 'critical';
    } else if (
      daysOverdue >= 5 ||
      blockedSig ||
      taskRisks.some((r) => r.severity === 'high') ||
      taskExceptions.some((ex) => ex.severity === 'high') ||
      task.priority === 'urgent' ||
      task.priority === 'high'
    ) {
      itemSeverity = 'high';
    } else if (overdueSig || approachingSig || unassignedSig || slippageRisk || carryoverSig || deferralSig) {
      itemSeverity = 'medium';
    } else {
      itemSeverity = task.priority === 'low' ? 'low' : 'medium';
    }

    // Select canonical primary category (single consolidated item per task)
    const isCriticalOverdue = Boolean(
      overdueSig &&
        (daysOverdue >= 14 ||
          (daysOverdue >= 7 && task.priority === 'urgent') ||
          hasCriticalException ||
          bottleneckRisk?.severity === 'critical' ||
          regressionRisk?.severity === 'critical')
    );

    let category: FollowUpAgendaCategory;
    let expectedOutcome: FollowUpAgendaExpectedOutcome;

    if (isCriticalOverdue) {
      category = 'critical_overdue';
      expectedOutcome = 'deadline_confirmation';
    } else if (blockedSig) {
      category = 'blocked_dependencies';
      expectedOutcome = 'blocker_resolution';
    } else if (bottleneckRisk) {
      category = 'execution_bottlenecks';
      expectedOutcome = 'blocker_resolution';
    } else if (deferralSig || (carryoverSig && Number(carryoverSig.details?.subsequentMeetingCount || 0) >= 2)) {
      category = 'repeated_deferrals';
      expectedOutcome = 'decision';
    } else if (unassignedSig) {
      category = 'unassigned_commitments';
      expectedOutcome = 'owner_assignment';
    } else if (regressionRisk) {
      category = 'progress_regressions';
      expectedOutcome = 'status_verification';
    } else if (slippageRisk && slippageRisk.metrics?.isRepeated) {
      category = 'deadline_slippage';
      expectedOutcome = 'deadline_confirmation';
    } else if (!hasSignalsOrRisks && taskRecEntries.length > 0) {
      category = 'pending_recommendations';
      expectedOutcome = 'recommendation_review';
    } else {
      category = 'unresolved_commitments';
      expectedOutcome = overdueSig ? 'deadline_confirmation' : 'status_verification';
    }

    // Gather all deduplicated source meeting references (origin, revisit, signal meetings)
    const rawMeetingRefs: Array<string | null | undefined> = [
      task.sourceRecordingId,
      task.sourceMeetingSessionId,
      ...(Array.isArray(task.revisitedMeetingIds) ? task.revisitedMeetingIds : []),
    ];
    for (const s of taskSignals) {
      if (s.provenance?.sourceRecordingId) rawMeetingRefs.push(s.provenance.sourceRecordingId);
      if (s.provenance?.sourceMeetingSessionId) rawMeetingRefs.push(s.provenance.sourceMeetingSessionId);
      if (Array.isArray(s.details?.subsequentMeetingIds)) {
        rawMeetingRefs.push(...s.details.subsequentMeetingIds);
      }
    }
    for (const r of taskRisks) {
      if (Array.isArray(r.supportingRefs?.meetingIds)) {
        rawMeetingRefs.push(...r.supportingRefs.meetingIds);
      }
    }
    const sourceMeetingIds = normalizeMeetingIds(rawMeetingRefs);
    const sourceRecordingIds = sourceMeetingIds
      .map((cid) => nodeByCanonicalId.get(cid)?.recordingId || cid)
      .filter((x, idx, arr) => Boolean(x) && arr.indexOf(x) === idx) as string[];

    const meetingDates = sourceMeetingIds
      .map((cid) => nodeByCanonicalId.get(cid)?.dateIso)
      .filter((d): d is string => Boolean(d))
      .sort();

    // Consolidate clear factual evidence bullets & questions
    const evidenceLines: string[] = [];
    const questions: string[] = [];

    if (overdueSig) {
      evidenceLines.push(overdueSig.evidence);
      questions.push('What is blocking completion, and what revised completion date is realistic?');
    }
    if (blockedSig) {
      evidenceLines.push(blockedSig.evidence);
      questions.push(
        `When will prerequisite(s) (${blockedSig.dependencies?.unresolvedPrerequisiteTitles?.join(', ') || 'upstream tasks'}) complete?`
      );
    }
    if (bottleneckRisk) {
      evidenceLines.push(bottleneckRisk.evidence);
      questions.push('How can we sequence or parallelize this bottleneck to unblock downstream work?');
    }
    if (deferralSig) {
      evidenceLines.push(deferralSig.evidence);
      questions.push('Should we execute, rescope, or explicitly close/supersede this repeatedly deferred commitment?');
    }
    if (carryoverSig) {
      evidenceLines.push(carryoverSig.evidence);
      if (!deferralSig) {
        questions.push('Why has this commitment carried across multiple meetings without closure?');
      }
    }
    if (unassignedSig) {
      evidenceLines.push(unassignedSig.evidence);
      questions.push('Which project member will own this commitment through completion?');
    }
    if (regressionRisk) {
      evidenceLines.push(regressionRisk.evidence);
      questions.push('What caused recorded progress to regress across meeting checkpoints?');
    }
    if (slippageRisk) {
      evidenceLines.push(slippageRisk.evidence);
      questions.push('What scope or dependency change caused deadline slippage, and is the current due date reliable?');
    }
    if (approachingSig && !overdueSig) {
      evidenceLines.push(approachingSig.evidence);
      questions.push('Is this task on track for its approaching deadline?');
    }
    for (const ex of taskExceptions) {
      evidenceLines.push(`Active ${ex.severity} exception (${ex.type}): ${ex.title}`);
    }
    if (prevFollowUpId) {
      evidenceLines.push(`Previously included without resolution in follow-up meeting "${prevFollowUpId}".`);
    }
    for (const entry of taskRecEntries) {
      const r = entry.rec;
      const stateTag = entry.expiredSnooze
        ? 'snooze elapsed — eligible for reconsideration'
        : r.status === 'approved'
        ? 'approved — not yet applied'
        : 'pending approval';
      evidenceLines.push(`Linked recommendation (${stateTag}): "${r.title}"`);
    }
    if (evidenceLines.length === 0) {
      evidenceLines.push(`Active meeting-derived commitment in "${task.status}" status.`);
      questions.push('Confirm current progress and next concrete milestone.');
    }

    const relatedRecommendationsMeta: FollowUpAgendaLinkedRecommendationMeta[] = taskRecEntries
      .map(({ rec, expiredSnooze }) => ({
        id: rec.id,
        type: rec.type,
        status: rec.status,
        priority: rec.priority,
        title: rec.title,
        snoozedUntil: rec.snooze?.snoozedUntil || null,
        reconsideredAfterSnooze: expiredSnooze,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    const itemId = computeAgendaItemId(projectId, category, 'task', task.id);
    const tier = computePriorityTier(category, itemSeverity, 'task');

    rawItems.push({
      id: itemId,
      category,
      priorityTier: tier,
      severity: itemSeverity,
      priority: normalizeSeverityToPriority(itemSeverity),
      sourceOrigin: 'system_generated',
      title: task.title || 'Untitled Commitment',
      discussionObjective:
        category === 'critical_overdue'
          ? `Recover critical overdue commitment "${task.title}" (${daysOverdue}d overdue).`
          : category === 'blocked_dependencies'
          ? `Unblock "${task.title}" by resolving prerequisite bottlenecks.`
          : category === 'unassigned_commitments'
          ? `Assign accountable ownership for "${task.title}".`
          : `Confirm execution status and concrete next steps for "${task.title}".`,
      evidence: evidenceLines,
      sourceEntityKind: 'task',
      sourceTaskId: task.id,
      sourceDecisionId: task.sourceDecisionId || null,
      sourceContinuityItemId: null,
      sourceExceptionId: taskExceptions[0]?.id || null,
      sourceMeetingIds,
      sourceRecordingIds,
      relatedRecommendationIds: relatedRecommendationsMeta.map((m) => m.id),
      relatedRecommendationsMeta,
      supportingSignalIds: taskSignals.map((s) => s.signalId).sort(),
      supportingRiskIds: taskRisks.map((r) => r.riskId).sort(),
      relevantDates: {
        dueDate: task.dueDate || null,
        startDate: task.startDate || null,
        earliestMeetingDate: meetingDates[0] || null,
        latestMeetingDate: meetingDates[meetingDates.length - 1] || null,
      },
      suggestedDiscussionQuestions: Array.from(new Set(questions)),
      expectedOutcome,
      previouslyIncludedInFollowUpId: prevFollowUpId,
      sortRank: tier * 100 + (CATEGORY_ORDER_WEIGHT[category] || 90),
    });
  }

  // --------------------------------------------------------------------------
  // Group B & C: Unresolved Decisions & Deferred Topics from Deduplicated Prior Meetings
  // --------------------------------------------------------------------------
  const taskDecisionIds = new Set(activeProjectTasks.map((t) => t.sourceDecisionId).filter(Boolean));
  const seenDecisionKeys = new Set<string>();
  const seenTopicKeys = new Set<string>();

  for (const node of historicalNodes) {
    const rec = node.rawDoc;

    // Decisions not converted into tasks and not terminally closed
    const decList = Array.isArray(rec.unifiedIntelligence?.decisions)
      ? rec.unifiedIntelligence.decisions
      : Array.isArray(rec.summary?.decisions)
      ? rec.summary.decisions
      : [];
    for (let idx = 0; idx < decList.length; idx++) {
      const dec = decList[idx];
      const decKey = dec?.id ? String(dec.id) : `dec_${node.canonicalId}_${idx}`;
      if (taskDecisionIds.has(decKey) || seenDecisionKeys.has(decKey)) continue;

      const cr = continuityMap.get(decKey) || continuityMap.get(`${projectId}_${decKey}`);
      if (cr && ['resolved', 'superseded', 'cancelled'].includes(cr.outcome)) continue;

      const text = typeof dec === 'string' ? dec : dec?.decision || dec?.title || dec?.text || '';
      if (!text || !text.trim()) continue;
      seenDecisionKeys.add(decKey);

      const revCount = Array.isArray(cr?.revisitedMeetingIds) ? cr.revisitedMeetingIds.length : 0;
      const isDeferred = cr?.outcome === 'deferred' || revCount >= 2;
      const category: FollowUpAgendaCategory =
        isDeferred ? 'repeated_deferrals' : 'unresolved_commitments';
      const itemSeverity: 'medium' | 'high' = isDeferred ? 'high' : 'medium';
      const tier = computePriorityTier(category, itemSeverity, 'decision');

      rawItems.push({
        id: computeAgendaItemId(projectId, category, 'decision', decKey),
        category,
        priorityTier: tier,
        severity: itemSeverity,
        priority: normalizeSeverityToPriority(itemSeverity),
        sourceOrigin: 'system_generated',
        title: `Decision: ${text.trim().slice(0, 120)}`,
        discussionObjective: 'Confirm decision finality or convert into an owned project task.',
        evidence: [
          `Recorded decision from "${node.title}" (${node.dateIso.slice(0, 10)}) remains unresolved${cr?.outcome ? ` (${cr.outcome})` : ''}.`,
        ],
        sourceEntityKind: 'decision',
        sourceTaskId: null,
        sourceDecisionId: decKey,
        sourceContinuityItemId: decKey,
        sourceExceptionId: null,
        sourceMeetingIds: [node.canonicalId],
        sourceRecordingIds: node.recordingId ? [node.recordingId] : [node.canonicalId],
        relatedRecommendationIds: [],
        relatedRecommendationsMeta: [],
        supportingSignalIds: [],
        supportingRiskIds: [],
        relevantDates: {
          earliestMeetingDate: node.dateIso,
          latestMeetingDate: node.dateIso,
        },
        suggestedDiscussionQuestions: [
          'Is this decision finalized, or does it require an explicit owner and action item?',
        ],
        expectedOutcome: 'decision',
        sortRank: tier * 100 + (CATEGORY_ORDER_WEIGHT[category] || 90),
      });
    }

    // Unresolved / deferred continuity topics
    const unresTopics = Array.isArray(rec.unifiedIntelligence?.unresolvedTopics)
      ? rec.unifiedIntelligence.unresolvedTopics
      : [];
    for (let idx = 0; idx < unresTopics.length; idx++) {
      const ut = unresTopics[idx];
      const rawTopicText = typeof ut === 'string' ? ut : ut?.topic || ut?.context || '';
      if (!rawTopicText || !rawTopicText.trim()) continue;

      const topicKey = typeof ut === 'object' && ut?.id ? String(ut.id) : `topic_${node.canonicalId}_${idx}`;
      if (seenTopicKeys.has(topicKey)) continue;

      const cr = continuityMap.get(topicKey) || continuityMap.get(`${projectId}_${topicKey}`);
      if (cr && ['resolved', 'superseded', 'cancelled'].includes(cr.outcome)) continue;

      seenTopicKeys.add(topicKey);
      const topicRecEntries = eligibleRecsByTopicId.get(topicKey) || [];
      const topicRevCount = Array.isArray(cr?.revisitedMeetingIds) ? cr.revisitedMeetingIds.length : 0;
      const deferralCount = Math.max(
        Number(cr?.deferralCount || (cr?.outcome === 'deferred' ? 1 : 0)),
        topicRevCount
      );
      const category: FollowUpAgendaCategory =
        deferralCount >= 2 ? 'repeated_deferrals' : 'deferred_topics';
      const itemSeverity: 'medium' | 'high' = deferralCount >= 2 ? 'high' : 'medium';
      const tier = computePriorityTier(category, itemSeverity, 'continuity_topic');

      const relatedRecommendationsMeta: FollowUpAgendaLinkedRecommendationMeta[] = topicRecEntries
        .map(({ rec: r, expiredSnooze }) => ({
          id: r.id,
          type: r.type,
          status: r.status,
          priority: r.priority,
          title: r.title,
          snoozedUntil: r.snooze?.snoozedUntil || null,
          reconsideredAfterSnooze: expiredSnooze,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

      rawItems.push({
        id: computeAgendaItemId(projectId, category, 'continuity_topic', topicKey),
        category,
        priorityTier: tier,
        severity: itemSeverity,
        priority: normalizeSeverityToPriority(itemSeverity),
        sourceOrigin: 'system_generated',
        title: `Topic: ${rawTopicText.trim().slice(0, 120)}`,
        discussionObjective: `Revisit unresolved topic from "${node.title}" and reach a concrete resolution.`,
        evidence: [
          `Unresolved discussion topic carried from "${node.title}" (${node.dateIso.slice(0, 10)})${cr?.outcome === 'deferred' ? ' — explicitly deferred' : ''}.`,
          ...(typeof ut === 'object' && ut?.reasonUnresolved ? [`Reason: ${ut.reasonUnresolved}`] : []),
          ...relatedRecommendationsMeta.map((m) => `Linked recommendation (${m.status}): "${m.title}"`),
        ],
        sourceEntityKind: 'continuity_topic',
        sourceTaskId: null,
        sourceDecisionId: null,
        sourceContinuityItemId: topicKey,
        sourceExceptionId: null,
        sourceMeetingIds: [node.canonicalId],
        sourceRecordingIds: node.recordingId ? [node.recordingId] : [node.canonicalId],
        relatedRecommendationIds: relatedRecommendationsMeta.map((m) => m.id),
        relatedRecommendationsMeta,
        supportingSignalIds: [],
        supportingRiskIds: [],
        relevantDates: {
          earliestMeetingDate: node.dateIso,
          latestMeetingDate: node.dateIso,
        },
        suggestedDiscussionQuestions: [
          'Can this topic now be resolved, converted into a task, or formally closed?',
        ],
        expectedOutcome: 'decision',
        previouslyIncludedInFollowUpId: previousFollowUpByEntityKey.get(`topic:${topicKey}`) || null,
        sortRank: tier * 100 + (CATEGORY_ORDER_WEIGHT[category] || 90),
      });
    }
  }

  // --------------------------------------------------------------------------
  // Group D: Standalone Pending / Approved / Expired-Snoozed Recommendations
  // --------------------------------------------------------------------------
  for (const { rec, expiredSnooze } of standaloneEligibleRecs) {
    const sev = rec.severity || 'medium';
    const category: FollowUpAgendaCategory = 'pending_recommendations';
    const tier = computePriorityTier(category, sev, 'recommendation');
    const sourceMeetingIds = normalizeMeetingIds([rec.sourceRecordingId, rec.sourceMeetingSessionId, rec.sourceMeetingId]);

    rawItems.push({
      id: computeAgendaItemId(projectId, category, 'recommendation', rec.id),
      category,
      priorityTier: tier,
      severity: sev,
      priority: rec.priority,
      sourceOrigin: 'system_generated',
      title: rec.title,
      discussionObjective: rec.recommendedAction,
      evidence: [
        rec.factualTrigger,
        expiredSnooze
          ? 'Recommendation snooze deadline expired with active evidence — reconsider decision.'
          : rec.status === 'approved'
          ? 'Approved recommendation awaiting explicit application step.'
          : 'Pending recommendation awaiting editor review.',
      ],
      sourceEntityKind: 'recommendation',
      sourceTaskId: rec.sourceTaskId || null,
      sourceDecisionId: rec.sourceDecisionId || null,
      sourceContinuityItemId: rec.sourceContinuityItemId || null,
      sourceExceptionId: rec.sourceExceptionId || null,
      sourceMeetingIds,
      sourceRecordingIds: rec.sourceRecordingId ? [rec.sourceRecordingId] : sourceMeetingIds,
      relatedRecommendationIds: [rec.id],
      relatedRecommendationsMeta: [
        {
          id: rec.id,
          type: rec.type,
          status: rec.status,
          priority: rec.priority,
          title: rec.title,
          snoozedUntil: rec.snooze?.snoozedUntil || null,
          reconsideredAfterSnooze: expiredSnooze,
        },
      ],
      supportingSignalIds: [...(rec.sourceSignalIds || [])].sort(),
      supportingRiskIds: [...(rec.sourceRiskIds || [])].sort(),
      relevantDates: {
        dueDate: rec.relevantDates?.dueDate || null,
        startDate: rec.relevantDates?.startDate || null,
      },
      suggestedDiscussionQuestions: [
        'Should this recommendation be approved, applied, snoozed, or dismissed?',
      ],
      expectedOutcome: 'recommendation_review',
      sortRank: tier * 100 + CATEGORY_ORDER_WEIGHT.pending_recommendations,
    });
  }

  // Filter by requested categories if provided
  let filteredItems = allowedCategorySet
    ? rawItems.filter((item) => allowedCategorySet.has(item.category))
    : rawItems;

  // Deterministic ordering by priorityTier asc -> severity desc -> earliest dueDate asc -> category weight -> stable ID
  filteredItems.sort((a, b) => {
    if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
    const sevDiff = SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const dueA = parseSortableDueMs(a.relevantDates?.dueDate);
    const dueB = parseSortableDueMs(b.relevantDates?.dueDate);
    if (dueA !== dueB) return dueA - dueB;
    const catDiff = (CATEGORY_ORDER_WEIGHT[a.category] || 99) - (CATEGORY_ORDER_WEIGHT[b.category] || 99);
    if (catDiff !== 0) return catDiff;
    return a.id.localeCompare(b.id);
  });

  // Apply optional per-category cap before global cap
  if (typeof maxPerCategory === 'number' && maxPerCategory > 0) {
    const cap = Math.floor(maxPerCategory);
    const catCounts = new Map<FollowUpAgendaCategory, number>();
    filteredItems = filteredItems.filter((item) => {
      const c = catCounts.get(item.category) || 0;
      if (c >= cap) return false;
      catCounts.set(item.category, c + 1);
      return true;
    });
  }

  const totalCandidateCount = filteredItems.length;
  const boundedItems = filteredItems.slice(0, clampedMaxItems);
  const truncated = truncatedSources || totalCandidateCount > boundedItems.length;

  const cleanManualItems: FollowUpManualAgendaItem[] = (existingManualItems || [])
    .filter((m) => m && typeof m.title === 'string' && m.title.trim())
    .map((m, idx) => ({
      id: m.id && isValidSafeId(m.id) ? m.id : `ag_manual_${idx + 1}`,
      title: m.title.trim().slice(0, 200),
      notes: typeof m.notes === 'string' && m.notes.trim() ? m.notes.trim().slice(0, 1000) : null,
      expectedOutcome: m.expectedOutcome || 'decision',
      createdBy: m.createdBy || null,
      createdAt: m.createdAt || null,
    }));

  const categoriesIncluded = Array.from(new Set(boundedItems.map((i) => i.category)));
  const sourceMeetingIds = Array.from(
    new Set(boundedItems.flatMap((i) => i.sourceMeetingIds))
  ).sort();

  const renderedText = renderAgendaText({
    referenceDate: refDateStr,
    items: boundedItems,
    manualItems: cleanManualItems,
    userAuthoredAgendaHeader: existingUserAuthoredAgenda,
  });

  const agendaHash = crypto
    .createHash('sha256')
    .update(`${projectId}|${targetMeetingId || 'project'}|${refDateStr}`)
    .digest('hex')
    .slice(0, 16);

  return {
    agendaId: `agenda_${agendaHash}`,
    projectId,
    targetMeetingId: targetMeetingId || null,
    followUpDraftId: followUpDraftId || null,
    referenceDate: refDateStr,
    generatedAt: refIso,
    priorMeetingsCount: historicalNodes.length,
    sourceMeetingIds,
    categoriesIncluded,
    totalCandidateCount,
    returnedItemCount: boundedItems.length,
    truncated,
    limitations,
    items: boundedItems,
    manualItems: cleanManualItems,
    userAuthoredAgendaHeader: existingUserAuthoredAgenda || null,
    renderedText,
  };
}

export function renderAgendaText(params: {
  referenceDate: string;
  items: FollowUpAgendaItem[];
  manualItems: FollowUpManualAgendaItem[];
  userAuthoredAgendaHeader?: string | null;
}): string {
  const lines: string[] = [];

  if (params.userAuthoredAgendaHeader && params.userAuthoredAgendaHeader.trim()) {
    lines.push('[User-Authored Agenda]');
    lines.push(params.userAuthoredAgendaHeader.trim());
    lines.push('');
  }

  if (params.manualItems.length > 0) {
    lines.push('[User-Authored Agenda Items]');
    params.manualItems.forEach((m, idx) => {
      lines.push(`${idx + 1}. [USER] ${m.title}${m.notes ? ` — ${m.notes}` : ''}`);
    });
    lines.push('');
  }

  lines.push(`[System-Generated Continuity Agenda | Reference Date: ${params.referenceDate}]`);
  if (params.items.length === 0) {
    lines.push('No active continuity commitments, risks, or pending recommendations requiring follow-up.');
  } else {
    params.items.forEach((item, idx) => {
      const duePart = item.relevantDates?.dueDate ? ` | Due: ${item.relevantDates.dueDate}` : '';
      lines.push(
        `${idx + 1}. [${item.category.toUpperCase()} | Tier ${item.priorityTier} | ${item.severity.toUpperCase()}${duePart}] ${item.title}`
      );
      lines.push(`   Objective: ${item.discussionObjective}`);
      if (item.evidence[0]) lines.push(`   Evidence: ${item.evidence[0]}`);
      lines.push(`   Expected Outcome: ${item.expectedOutcome.replace(/_/g, ' ')}`);
    });
  }

  return lines.join('\n');
}

async function fetchBoundedProjectCollection(
  db: any,
  collectionName: string,
  field: string,
  value: string,
  limitCount: number = MAX_SOURCE_SCAN_DOCS
): Promise<{ docs: any[]; truncated: boolean }> {
  try {
    const snap = await db
      .collection(collectionName)
      .where(field, '==', value)
      .limit(limitCount + 1)
      .get();
    const raw = Array.isArray(snap?.docs) ? snap.docs : [];
    const truncated = raw.length > limitCount;
    const docs = raw.slice(0, limitCount).map((d: any) => ({
      ...(typeof d.data === 'function' ? d.data() : d),
      id: d.id,
    }));
    return { docs, truncated };
  } catch {
    return { docs: [], truncated: false };
  }
}

async function validateTargetMeetingInProject(
  db: any,
  projectId: string,
  organizationId: string | null,
  targetMeetingId: string
): Promise<void> {
  let doc = await db.collection('recordings').doc(targetMeetingId).get();
  if (!doc.exists) {
    doc = await db.collection('transcriptions').doc(targetMeetingId).get();
  }
  if (!doc.exists) {
    doc = await db.collection('meetingSessions').doc(targetMeetingId).get();
  }
  if (!doc.exists) {
    throw new RecommendationServiceError(404, 'TARGET_MEETING_NOT_FOUND', `Target meeting "${targetMeetingId}" not found.`);
  }
  const data = doc.data() || {};
  const primaryPid = data.projectId;
  const multiPids = Array.isArray(data.projectIds) ? data.projectIds : [];
  if (primaryPid !== projectId && !multiPids.includes(projectId)) {
    throw new RecommendationServiceError(
      400,
      'MEETING_PROJECT_MISMATCH',
      `Target meeting "${targetMeetingId}" is not associated with project "${projectId}".`
    );
  }
  if (organizationId && data.organizationId && data.organizationId !== organizationId) {
    throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Cross-tenant meeting reference rejected.');
  }
}

async function gatherProjectAgendaSources(
  db: any,
  projectId: string,
  organizationId: string | null
) {
  const [
    tasksRes,
    fallbackTasksRes,
    exceptionsRes,
    recPrimaryRes,
    recMultiRes,
    sessPrimaryRes,
    sessMultiRes,
    continuityRes,
    followUpsRes,
    recsSnap,
  ] = await Promise.all([
    fetchBoundedProjectCollection(db, 'tasks', 'projectId', projectId),
    fetchBoundedProjectCollection(db, 'projectTasks', 'projectId', projectId),
    fetchBoundedProjectCollection(db, 'taskExceptions', 'projectId', projectId),
    fetchBoundedProjectCollection(db, 'recordings', 'projectId', projectId),
    fetchBoundedProjectCollection(db, 'recordings', 'projectIds', projectId),
    fetchBoundedProjectCollection(db, 'meetingSessions', 'projectId', projectId),
    fetchBoundedProjectCollection(db, 'meetingSessions', 'projectIds', projectId),
    fetchBoundedProjectCollection(db, 'continuityResolutions', 'projectId', projectId),
    fetchBoundedProjectCollection(db, 'followUpMeetings', 'projectId', projectId),
    getRecommendationsCollectionRef(db, projectId)
      .limit(MAX_SOURCE_SCAN_DOCS + 1)
      .get()
      .catch(() => ({ docs: [] })),
  ]);

  const tasks = tasksRes.docs.length > 0 ? tasksRes.docs : fallbackTasksRes.docs;

  const recMap = new Map<string, any>();
  for (const r of [...recPrimaryRes.docs, ...recMultiRes.docs]) {
    if (r?.id && (!organizationId || !r.organizationId || r.organizationId === organizationId)) {
      recMap.set(r.id, r);
    }
  }
  const sessMap = new Map<string, any>();
  for (const s of [...sessPrimaryRes.docs, ...sessMultiRes.docs]) {
    if (s?.id && (!organizationId || !s.organizationId || s.organizationId === organizationId)) {
      sessMap.set(s.id, s);
    }
  }

  const rawRecDocs = Array.isArray(recsSnap?.docs) ? recsSnap.docs : [];
  const recommendations: FollowUpRecommendationRecord[] = rawRecDocs
    .slice(0, MAX_SOURCE_SCAN_DOCS)
    .map((d: any) => ({ ...(typeof d.data === 'function' ? d.data() : d), id: d.id }))
    .filter((r: any) => !organizationId || !r.organizationId || r.organizationId === organizationId);

  const truncatedSources =
    tasksRes.truncated ||
    fallbackTasksRes.truncated ||
    exceptionsRes.truncated ||
    recPrimaryRes.truncated ||
    recMultiRes.truncated ||
    sessPrimaryRes.truncated ||
    sessMultiRes.truncated ||
    continuityRes.truncated ||
    followUpsRes.truncated ||
    rawRecDocs.length > MAX_SOURCE_SCAN_DOCS;

  return {
    tasks,
    exceptions: exceptionsRes.docs,
    recordings: Array.from(recMap.values()),
    meetingSessions: Array.from(sessMap.values()),
    continuityResolutions: continuityRes.docs,
    priorFollowUpMeetings: followUpsRes.docs as FollowUpMeeting[],
    recommendations,
    truncatedSources,
  };
}

/**
 * Generates a read-only continuity-aware follow-up agenda preview without mutating any database state.
 */
export async function generateFollowUpAgendaPreview(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    targetMeetingId?: string | null;
    followUpDraftId?: string | null;
    referenceDate?: Date | number | string;
    maxItems?: number;
    maxPerCategory?: number;
    includeCategories?: FollowUpAgendaCategory[];
  }
): Promise<StructuredFollowUpAgenda> {
  const { projectId, organizationId, targetMeetingId, followUpDraftId } = params;

  if (targetMeetingId) {
    if (!isValidSafeId(targetMeetingId)) {
      throw new RecommendationServiceError(400, 'INVALID_MEETING_ID', 'Invalid targetMeetingId format.');
    }
    await validateTargetMeetingInProject(db, projectId, organizationId, targetMeetingId);
  }

  let existingManualItems: FollowUpManualAgendaItem[] = [];
  let existingUserAuthoredAgenda: string | null = null;
  if (followUpDraftId) {
    if (!isValidSafeId(followUpDraftId)) {
      throw new RecommendationServiceError(400, 'INVALID_DRAFT_ID', 'Invalid followUpDraftId format.');
    }
    const draftSnap = await db.collection('followUpMeetings').doc(followUpDraftId).get();
    if (!draftSnap.exists) {
      throw new RecommendationServiceError(404, 'FOLLOWUP_NOT_FOUND', 'Follow-up meeting draft not found.');
    }
    const draftData = draftSnap.data() || {};
    if (draftData.projectId !== projectId) {
      throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Follow-up draft belongs to another project.');
    }
    if (organizationId && draftData.organizationId && draftData.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
    }
    existingManualItems = draftData.structuredAgenda?.manualItems || [];
    existingUserAuthoredAgenda = draftData.userAuthoredAgenda || null;
  }

  const sources = await gatherProjectAgendaSources(db, projectId, organizationId);

  return buildContinuityAwareAgenda({
    projectId,
    organizationId,
    ...sources,
    targetMeetingId: targetMeetingId || null,
    followUpDraftId: followUpDraftId || null,
    referenceDate: params.referenceDate,
    maxItems: params.maxItems,
    maxPerCategory: params.maxPerCategory,
    includeCategories: params.includeCategories,
    existingManualItems,
    existingUserAuthoredAgenda,
  });
}

/**
 * Atomically persists or refreshes a continuity-aware agenda strictly on a 'draft' followUpMeetings record.
 * Refuses to overwrite confirmed/scheduled/completed/cancelled meetings and preserves user-authored content.
 */
export async function saveFollowUpDraftAgenda(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    actor: { uid: string; email?: string; name?: string };
    targetMeetingId?: string | null;
    followUpDraftId?: string | null;
    referenceDate?: Date | number | string;
    maxItems?: number;
    maxPerCategory?: number;
    includeCategories?: FollowUpAgendaCategory[];
    title?: string;
    purpose?: string;
    manualItems?: FollowUpManualAgendaItem[];
    userAuthoredAgenda?: string;
  }
): Promise<{ agenda: StructuredFollowUpAgenda; meeting: FollowUpMeeting }> {
  if (!db || typeof db.runTransaction !== 'function') {
    throw new RecommendationServiceError(
      503,
      'ATOMIC_TRANSACTION_UNAVAILABLE',
      'Atomic transaction support is required to persist follow-up draft agendas.'
    );
  }

  const { projectId, organizationId, actor, targetMeetingId, followUpDraftId } = params;
  if (targetMeetingId) {
    if (!isValidSafeId(targetMeetingId)) {
      throw new RecommendationServiceError(400, 'INVALID_MEETING_ID', 'Invalid targetMeetingId format.');
    }
    await validateTargetMeetingInProject(db, projectId, organizationId, targetMeetingId);
  }
  if (followUpDraftId && !isValidSafeId(followUpDraftId)) {
    throw new RecommendationServiceError(400, 'INVALID_DRAFT_ID', 'Invalid followUpDraftId format.');
  }

  const actorName =
    actor.name?.trim() || (actor.email?.includes('@') ? actor.email.split('@')[0] : actor.uid) || 'User';

  const sources = await gatherProjectAgendaSources(db, projectId, organizationId);

  let savedMeeting!: FollowUpMeeting;
  let savedAgenda!: StructuredFollowUpAgenda;

  await db.runTransaction(async (transaction: any) => {
    const nowIso = new Date().toISOString();
    let existingMeeting: FollowUpMeeting | null = null;
    let meetingRef: any;

    if (followUpDraftId) {
      meetingRef = db.collection('followUpMeetings').doc(followUpDraftId);
      const snap = await transaction.get(meetingRef);
      if (!snap.exists) {
        throw new RecommendationServiceError(404, 'FOLLOWUP_NOT_FOUND', 'Follow-up meeting draft not found.');
      }
      existingMeeting = { ...(snap.data() as FollowUpMeeting), id: snap.id };
      if (existingMeeting.projectId !== projectId) {
        throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Follow-up meeting belongs to another project.');
      }
      if (organizationId && existingMeeting.organizationId && existingMeeting.organizationId !== organizationId) {
        throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
      }
      if (existingMeeting.status !== 'draft' || existingMeeting.confirmedAt) {
        throw new RecommendationServiceError(
          409,
          'MEETING_NOT_EDITABLE_DRAFT',
          `Cannot overwrite agenda on follow-up meeting with status "${existingMeeting.status}". Only draft agendas may be regenerated.`
        );
      }
    } else {
      const newId = `flw_ag_${crypto.randomUUID().slice(0, 12)}`;
      meetingRef = db.collection('followUpMeetings').doc(newId);
    }

    const mergedManualItems =
      params.manualItems !== undefined
        ? params.manualItems
        : existingMeeting?.structuredAgenda?.manualItems || [];

    const mergedUserAgenda =
      params.userAuthoredAgenda !== undefined
        ? params.userAuthoredAgenda
        : existingMeeting?.userAuthoredAgenda || null;

    const agenda = buildContinuityAwareAgenda({
      projectId,
      organizationId,
      ...sources,
      targetMeetingId: targetMeetingId || null,
      followUpDraftId: meetingRef.id,
      referenceDate: params.referenceDate,
      maxItems: params.maxItems,
      maxPerCategory: params.maxPerCategory,
      includeCategories: params.includeCategories,
      existingManualItems: mergedManualItems,
      existingUserAuthoredAgenda: mergedUserAgenda,
    });

    const relatedTaskIds = Array.from(
      new Set([
        ...(existingMeeting?.relatedTaskIds || []),
        ...agenda.items.map((i) => i.sourceTaskId).filter((x): x is string => Boolean(x)),
      ])
    ).sort();
    const relatedExceptionIds = Array.from(
      new Set([
        ...(existingMeeting?.relatedExceptionIds || []),
        ...agenda.items.map((i) => i.sourceExceptionId).filter((x): x is string => Boolean(x)),
      ])
    ).sort();
    const sourceSessionIds = Array.from(
      new Set([...(existingMeeting?.sourceMeetingSessionIds || []), ...agenda.sourceMeetingIds])
    ).sort();

    if (existingMeeting) {
      const historyEntry = {
        id: crypto.randomUUID().slice(0, 8),
        action: 'updated' as const,
        performedBy: actor.uid,
        performedByName: actorName,
        performedByEmail: actor.email || '',
        timestamp: nowIso,
        details: `Regenerated continuity-aware draft agenda (${agenda.returnedItemCount} system items, ${agenda.manualItems.length} manual items preserved).`,
      };

      savedMeeting = {
        ...existingMeeting,
        title: params.title?.trim() || existingMeeting.title,
        purpose: params.purpose?.trim() || existingMeeting.purpose,
        relatedTaskIds,
        relatedExceptionIds,
        sourceMeetingSessionIds: sourceSessionIds,
        generatedAgenda: agenda.renderedText,
        userAuthoredAgenda: agenda.userAuthoredAgendaHeader || null,
        structuredAgenda: agenda,
        agendaGeneratedAt: agenda.generatedAt,
        agendaReferenceDate: agenda.referenceDate,
        agendaItemsCount: agenda.returnedItemCount + agenda.manualItems.length,
        updatedAt: nowIso,
        history: [...(Array.isArray(existingMeeting.history) ? existingMeeting.history : []), historyEntry],
      };
    } else {
      const tomorrowStart = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      const tomorrowEnd = new Date(Date.now() + 24.5 * 3600 * 1000).toISOString();
      const draftTitle =
        params.title?.trim() || `Continuity Follow-up Draft (${agenda.referenceDate})`;
      const draftPurpose =
        params.purpose?.trim() ||
        `Review ${agenda.returnedItemCount} prioritized unresolved execution item(s) carried across project meetings.`;

      savedMeeting = {
        id: meetingRef.id,
        organizationId: organizationId || null,
        projectId,
        relatedTaskIds,
        relatedExceptionIds,
        sourceMeetingSessionIds: sourceSessionIds,
        title: draftTitle,
        purpose: draftPurpose,
        generatedAgenda: agenda.renderedText,
        userAuthoredAgenda: agenda.userAuthoredAgendaHeader || null,
        structuredAgenda: agenda,
        agendaGeneratedAt: agenda.generatedAt,
        agendaReferenceDate: agenda.referenceDate,
        agendaItemsCount: agenda.returnedItemCount + agenda.manualItems.length,
        reason: `Continuity-aware follow-up preparation (${agenda.returnedItemCount} item(s))`,
        proposedParticipants: [],
        proposedStartTime: tomorrowStart,
        proposedEndTime: tomorrowEnd,
        timezone: 'UTC',
        status: 'draft',
        provider: 'none',
        externalEventId: null,
        externalEventUrl: null,
        confirmedAt: null,
        history: [
          {
            id: crypto.randomUUID().slice(0, 8),
            action: 'created',
            performedBy: actor.uid,
            performedByName: actorName,
            performedByEmail: actor.email || '',
            timestamp: nowIso,
            details: `Created continuity-aware follow-up draft (${agenda.returnedItemCount} system items, ${agenda.manualItems.length} manual items).`,
            newStatus: 'draft',
          },
        ],
        createdBy: actor.uid,
        creatorName: actorName,
        creatorEmail: actor.email || '',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }

    savedAgenda = agenda;
    const actRef = db.collection('projectActivities').doc(`act_ag_${crypto.randomUUID().slice(0, 12)}`);
    transaction.set(meetingRef, savedMeeting);
    transaction.set(actRef, {
      projectId,
      organizationId: organizationId || null,
      userId: actor.uid,
      userEmail: actor.email || '',
      userName: actorName,
      actionType: 'follow_up_agenda_draft_saved',
      description: `${actorName} generated continuity-aware agenda on draft "${savedMeeting.title}" (${agenda.returnedItemCount} items).`,
      meetingId: meetingRef.id,
      createdAt: nowIso,
    });
  });

  return { agenda: savedAgenda, meeting: savedMeeting };
}

/**
 * Updates user-authored manual agenda items/notes on an existing 'draft' followUpMeetings doc
 * without altering system-generated continuity items or scheduling status.
 */
export async function updateDraftManualAgenda(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    followUpId: string;
    actor: { uid: string; email?: string; name?: string };
    manualItems?: FollowUpManualAgendaItem[];
    userAuthoredAgenda?: string;
  }
): Promise<FollowUpMeeting> {
  if (!db || typeof db.runTransaction !== 'function') {
    throw new RecommendationServiceError(503, 'ATOMIC_TRANSACTION_UNAVAILABLE', 'Atomic transaction required.');
  }

  const { projectId, organizationId, followUpId, actor } = params;
  if (!isValidSafeId(followUpId)) {
    throw new RecommendationServiceError(400, 'INVALID_DRAFT_ID', 'Invalid followUpId format.');
  }

  const actorName =
    actor.name?.trim() || (actor.email?.includes('@') ? actor.email.split('@')[0] : actor.uid) || 'User';
  const meetingRef = db.collection('followUpMeetings').doc(followUpId);
  let updatedMeeting!: FollowUpMeeting;

  await db.runTransaction(async (transaction: any) => {
    const snap = await transaction.get(meetingRef);
    if (!snap.exists) {
      throw new RecommendationServiceError(404, 'FOLLOWUP_NOT_FOUND', 'Follow-up meeting not found.');
    }
    const existing = { ...(snap.data() as FollowUpMeeting), id: snap.id };
    if (existing.projectId !== projectId) {
      throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Follow-up meeting belongs to another project.');
    }
    if (organizationId && existing.organizationId && existing.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
    }
    if (existing.status !== 'draft' || existing.confirmedAt) {
      throw new RecommendationServiceError(
        409,
        'MEETING_NOT_EDITABLE_DRAFT',
        `Cannot edit agenda on follow-up meeting with status "${existing.status}".`
      );
    }

    const nowIso = new Date().toISOString();
    const cleanManualItems: FollowUpManualAgendaItem[] =
      params.manualItems !== undefined
        ? params.manualItems
            .filter((m) => m && typeof m.title === 'string' && m.title.trim())
            .map((m, idx) => ({
              id: m.id && isValidSafeId(m.id) ? m.id : `ag_manual_${idx + 1}`,
              title: m.title.trim().slice(0, 200),
              notes: typeof m.notes === 'string' && m.notes.trim() ? m.notes.trim().slice(0, 1000) : null,
              expectedOutcome: m.expectedOutcome || 'decision',
              createdBy: m.createdBy || actor.uid,
              createdAt: m.createdAt || nowIso,
            }))
        : existing.structuredAgenda?.manualItems || [];

    const userHeader =
      params.userAuthoredAgenda !== undefined
        ? params.userAuthoredAgenda.trim() || null
        : existing.userAuthoredAgenda || null;

    const existingStructured = existing.structuredAgenda;
    const systemItems = existingStructured?.items || [];
    const refDate = existingStructured?.referenceDate || nowIso.slice(0, 10);

    const renderedText = renderAgendaText({
      referenceDate: refDate,
      items: systemItems,
      manualItems: cleanManualItems,
      userAuthoredAgendaHeader: userHeader,
    });

    const nextStructured: StructuredFollowUpAgenda = existingStructured
      ? {
          ...existingStructured,
          manualItems: cleanManualItems,
          userAuthoredAgendaHeader: userHeader,
          renderedText,
        }
      : {
          agendaId: `agenda_${existing.id}`,
          projectId,
          targetMeetingId: null,
          followUpDraftId: existing.id,
          referenceDate: refDate,
          generatedAt: nowIso,
          priorMeetingsCount: 0,
          sourceMeetingIds: existing.sourceMeetingSessionIds || [],
          categoriesIncluded: [],
          totalCandidateCount: 0,
          returnedItemCount: 0,
          truncated: false,
          limitations: [],
          items: [],
          manualItems: cleanManualItems,
          userAuthoredAgendaHeader: userHeader,
          renderedText,
        };

    updatedMeeting = {
      ...existing,
      generatedAgenda: renderedText,
      userAuthoredAgenda: userHeader,
      structuredAgenda: nextStructured,
      agendaItemsCount: systemItems.length + cleanManualItems.length,
      updatedAt: nowIso,
      history: [
        ...(Array.isArray(existing.history) ? existing.history : []),
        {
          id: crypto.randomUUID().slice(0, 8),
          action: 'updated',
          performedBy: actor.uid,
          performedByName: actorName,
          performedByEmail: actor.email || '',
          timestamp: nowIso,
          details: `Updated manual agenda notes/items (${cleanManualItems.length} manual items; system-generated items preserved).`,
        },
      ],
    };

    transaction.set(meetingRef, updatedMeeting);
  });

  return updatedMeeting;
}

function sendAgendaError(res: express.Response, err: any, fallbackMessage: string) {
  if (err instanceof RecommendationServiceError) {
    const label =
      err.statusCode === 400
        ? 'Bad Request'
        : err.statusCode === 403
        ? 'Forbidden'
        : err.statusCode === 404
        ? 'Not Found'
        : err.statusCode === 409
        ? 'Conflict'
        : err.statusCode === 503
        ? 'Service Unavailable'
        : 'Error';
    return res.status(err.statusCode).json({ error: label, errorCode: err.errorCode, message: err.message });
  }
  console.error('[Follow-up Agenda Error]:', err);
  return res.status(500).json({ error: 'Internal Server Error', message: fallbackMessage });
}

async function authorizeAgendaRoute(
  db: any,
  user: any,
  projectId: string,
  permission: 'VIEW' | 'EDIT_CONTENT',
  res: express.Response
): Promise<{ ok: true; projAccess: any } | { ok: false }> {
  if (!isValidSafeId(projectId)) {
    res.status(400).json({ error: 'Bad Request', message: 'Invalid project ID format.' });
    return { ok: false };
  }
  const projAccess = await resolveProjectAccess(db, user, projectId.trim(), { requiredPermission: permission });
  if (!projAccess.hasAccess) {
    if (projAccess.notFound) {
      res.status(404).json({ error: 'Not Found', message: 'Project not found.' });
    } else {
      res.status(403).json({ error: 'Forbidden', message: 'Permission denied.' });
    }
    return { ok: false };
  }
  if (permission === 'EDIT_CONTENT' && !projAccess.permissions?.canEditContent) {
    res.status(403).json({ error: 'Forbidden', message: 'Editor access required.' });
    return { ok: false };
  }
  const orgId = projAccess.project?.organizationId || projAccess.project?.orgId || null;
  if (orgId && user?.organizationId && orgId !== user.organizationId) {
    res.status(403).json({ error: 'Forbidden', message: 'Tenant mismatch.' });
    return { ok: false };
  }
  return { ok: true, projAccess };
}

/**
 * Registers Step 3.3E continuity-aware follow-up agenda routes cleanly.
 */
export function registerFollowUpAgendaRoutes(
  app: express.Express,
  customDb?: any,
  customAuthMiddleware?: any
): void {
  const activeDb = customDb || defaultDb;
  const activeAuth = customAuthMiddleware || requireAuth;

  // 1. GET /api/projects/:projectId/follow-ups/agenda-preview (VIEW allowed, read-only)
  app.get(
    '/api/projects/:projectId/follow-ups/agenda-preview',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId } = req.params;
        const authRes = await authorizeAgendaRoute(activeDb, req.user, projectId, 'VIEW', res);
        if (!authRes.ok) return;

        const orgId =
          authRes.projAccess.project?.organizationId || authRes.projAccess.project?.orgId || null;
        const categoriesParam =
          typeof req.query.includeCategories === 'string' && req.query.includeCategories.trim()
            ? (req.query.includeCategories
                .split(',')
                .map((s) => s.trim())
                .filter((c) =>
                  ALL_AGENDA_CATEGORIES.includes(c as FollowUpAgendaCategory)
                ) as FollowUpAgendaCategory[])
            : undefined;

        const agenda = await generateFollowUpAgendaPreview(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          targetMeetingId:
            typeof req.query.targetMeetingId === 'string' ? req.query.targetMeetingId.trim() : null,
          followUpDraftId:
            typeof req.query.followUpDraftId === 'string' ? req.query.followUpDraftId.trim() : null,
          referenceDate:
            typeof req.query.referenceDate === 'string' ? req.query.referenceDate.trim() : undefined,
          maxItems: req.query.maxItems !== undefined ? Number(req.query.maxItems) : undefined,
          maxPerCategory:
            req.query.maxPerCategory !== undefined ? Number(req.query.maxPerCategory) : undefined,
          includeCategories: categoriesParam,
        });

        return res.json({
          success: true,
          projectId: projectId.trim(),
          persisted: false,
          agenda,
        });
      } catch (err: any) {
        return sendAgendaError(res, err, 'Failed to generate follow-up agenda preview.');
      }
    }
  );

  // 2. POST /api/projects/:projectId/follow-ups/agenda (EDIT_CONTENT required; optional persistDraft)
  app.post(
    '/api/projects/:projectId/follow-ups/agenda',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId } = req.params;
        const authRes = await authorizeAgendaRoute(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authRes.ok) return;

        const orgId =
          authRes.projAccess.project?.organizationId || authRes.projAccess.project?.orgId || null;
        const body = req.body || {};

        const categoriesParam = Array.isArray(body.includeCategories)
          ? (body.includeCategories.filter((c: any) =>
              ALL_AGENDA_CATEGORIES.includes(c)
            ) as FollowUpAgendaCategory[])
          : undefined;

        if (body.persistDraft === true || body.followUpDraftId) {
          const { agenda, meeting } = await saveFollowUpDraftAgenda(activeDb, {
            projectId: projectId.trim(),
            organizationId: orgId,
            actor: {
              uid: req.user.uid,
              email: req.user.email,
              name: req.user.displayName || req.user.name,
            },
            targetMeetingId:
              typeof body.targetMeetingId === 'string' ? body.targetMeetingId.trim() : null,
            followUpDraftId:
              typeof body.followUpDraftId === 'string' ? body.followUpDraftId.trim() : null,
            referenceDate: body.referenceDate,
            maxItems: body.maxItems,
            maxPerCategory: body.maxPerCategory,
            includeCategories: categoriesParam,
            title: body.title,
            purpose: body.purpose,
            manualItems: Array.isArray(body.manualItems) ? body.manualItems : undefined,
            userAuthoredAgenda:
              typeof body.userAuthoredAgenda === 'string' ? body.userAuthoredAgenda : undefined,
          });

          return res.json({
            success: true,
            projectId: projectId.trim(),
            persisted: true,
            agenda,
            meeting,
          });
        }

        const agenda = await generateFollowUpAgendaPreview(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          targetMeetingId:
            typeof body.targetMeetingId === 'string' ? body.targetMeetingId.trim() : null,
          referenceDate: body.referenceDate,
          maxItems: body.maxItems,
          maxPerCategory: body.maxPerCategory,
          includeCategories: categoriesParam,
        });

        return res.json({
          success: true,
          projectId: projectId.trim(),
          persisted: false,
          agenda,
        });
      } catch (err: any) {
        return sendAgendaError(res, err, 'Failed to generate follow-up agenda.');
      }
    }
  );

  // 3. GET /api/projects/:projectId/follow-ups/:followUpId/agenda (VIEW allowed)
  app.get(
    '/api/projects/:projectId/follow-ups/:followUpId/agenda',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId, followUpId } = req.params;
        const authRes = await authorizeAgendaRoute(activeDb, req.user, projectId, 'VIEW', res);
        if (!authRes.ok) return;
        if (!isValidSafeId(followUpId)) {
          return res.status(400).json({ error: 'Bad Request', message: 'Invalid followUpId format.' });
        }

        const doc = await activeDb.collection('followUpMeetings').doc(followUpId.trim()).get();
        if (!doc.exists) {
          return res.status(404).json({ error: 'Not Found', message: 'Follow-up meeting not found.' });
        }
        const meeting = { ...(doc.data() as FollowUpMeeting), id: doc.id };
        const orgId =
          authRes.projAccess.project?.organizationId || authRes.projAccess.project?.orgId || null;

        if (meeting.projectId !== projectId.trim()) {
          return res.status(403).json({ error: 'Forbidden', message: 'Follow-up does not belong to this project.' });
        }
        if (orgId && meeting.organizationId && meeting.organizationId !== orgId) {
          return res.status(403).json({ error: 'Forbidden', message: 'Tenant mismatch.' });
        }

        return res.json({
          success: true,
          projectId: projectId.trim(),
          followUpId: meeting.id,
          status: meeting.status,
          generatedAgenda: meeting.generatedAgenda,
          userAuthoredAgenda: meeting.userAuthoredAgenda || null,
          structuredAgenda: meeting.structuredAgenda || null,
          agendaGeneratedAt: meeting.agendaGeneratedAt || null,
          agendaReferenceDate: meeting.agendaReferenceDate || null,
        });
      } catch (err: any) {
        return sendAgendaError(res, err, 'Failed to retrieve follow-up agenda.');
      }
    }
  );

  // 4. PATCH /api/projects/:projectId/follow-ups/:followUpId/agenda (EDIT_CONTENT, draft only)
  app.patch(
    '/api/projects/:projectId/follow-ups/:followUpId/agenda',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId, followUpId } = req.params;
        const authRes = await authorizeAgendaRoute(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authRes.ok) return;

        const orgId =
          authRes.projAccess.project?.organizationId || authRes.projAccess.project?.orgId || null;
        const meeting = await updateDraftManualAgenda(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          followUpId: followUpId.trim(),
          actor: {
            uid: req.user.uid,
            email: req.user.email,
            name: req.user.displayName || req.user.name,
          },
          manualItems: Array.isArray(req.body?.manualItems) ? req.body.manualItems : undefined,
          userAuthoredAgenda:
            typeof req.body?.userAuthoredAgenda === 'string'
              ? req.body.userAuthoredAgenda
              : undefined,
        });

        return res.json({
          success: true,
          message: 'Follow-up draft manual agenda updated.',
          meeting,
        });
      } catch (err: any) {
        return sendAgendaError(res, err, 'Failed to update follow-up draft agenda.');
      }
    }
  );
}
