import crypto from 'crypto';
import express from 'express';
import { db as defaultDb } from './firebaseAdmin.ts';
import {
  requireAuth,
  resolveProjectAccess,
  AuthenticatedRequest,
} from '../middleware/auth.ts';
import {
  FollowUpMeeting,
  FollowUpRecommendationApplyAction,
  FollowUpRecommendationHistoryEntry,
  FollowUpRecommendationRecord,
  FollowUpRecommendationStatus,
  FollowUpRecommendationType,
  GenerateFollowUpRecommendationsResponse,
  ListFollowUpRecommendationsResponse,
  ProjectTask,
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
  getCanonicalTaskMirrorDivergence,
  isActiveTask,
  isFulfilledCompleted,
  isTerminalResolution,
  isTerminalTask,
} from './executionMetrics.ts';
import {
  validateTaskDates,
  verifyEligibleAssignee,
} from './taskValidation.ts';
import {
  findDownstreamCandidates,
} from './prerequisiteCompletionService.ts';
import {
  generatePrerequisiteCompletedDedupKey,
  formatPrerequisiteCompletedMessage,
  isValidEmail,
  normalizeEmail,
} from './notificationModel.ts';

export const RECOMMENDATIONS_SUBCOLLECTION = 'followUpRecommendations';
export const MAX_SOURCE_SCAN_DOCS = 500;
export const MAX_RECOMMENDATIONS_PER_RUN = 100;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;

export const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export const VALID_RECOMMENDATION_STATUSES: readonly FollowUpRecommendationStatus[] = [
  'pending',
  'approved',
  'dismissed',
  'snoozed',
  'applied',
] as const;

export const VALID_APPLY_ACTIONS: readonly FollowUpRecommendationApplyAction[] = [
  'assign_task',
  'update_task_due_date',
  'update_task_priority',
  'transition_task_status',
  'create_follow_up_draft',
] as const;

export const EXPLICITLY_UNSUPPORTED_APPLY_ACTIONS = [
  'delete_task',
  'modify_dependencies',
  'remove_prerequisite',
  'resolve_exception',
  'dismiss_exception',
  'schedule_external_calendar',
  'send_notification',
  'arbitrary_patch',
] as const;

export const ALLOWED_RECOMMENDATION_TRANSITIONS: Record<
  FollowUpRecommendationStatus,
  FollowUpRecommendationStatus[]
> = {
  pending: ['approved', 'dismissed', 'snoozed'],
  approved: ['applied', 'dismissed', 'snoozed'],
  snoozed: ['dismissed', 'snoozed'],
  dismissed: [],
  applied: [],
};

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);

export class RecommendationServiceError extends Error {
  constructor(
    public statusCode: number,
    public errorCode: string,
    message: string
  ) {
    super(message);
    this.name = 'RecommendationServiceError';
  }
}

export interface ActorIdentity {
  uid: string;
  email?: string;
  name?: string;
}

export interface RecommendationCandidate {
  id: string;
  projectId: string;
  organizationId: string | null;
  type: FollowUpRecommendationType;
  title: string;
  factualTrigger: string;
  explanation: string;
  recommendedAction: string;
  suggestedActionType: FollowUpRecommendationApplyAction;
  supportedApplyActions: FollowUpRecommendationApplyAction[];
  priority: 'low' | 'medium' | 'high' | 'urgent';
  severity: 'low' | 'medium' | 'high' | 'critical';
  sourceSignalIds: string[];
  sourceRiskIds: string[];
  sourceTaskId: string | null;
  sourceDecisionId: string | null;
  sourceContinuityItemId: string | null;
  sourceExceptionId: string | null;
  sourceMeetingId: string | null;
  sourceRecordingId: string | null;
  sourceMeetingSessionId: string | null;
  targetKind: 'task' | 'exception' | 'continuity_topic' | 'decision';
  targetId: string;
  evidence: Record<string, any>;
  relevantDates: {
    dueDate?: string | null;
    startDate?: string | null;
    detectedAt?: string | null;
    snoozedUntil?: string | null;
  };
  evidenceFingerprint: string;
  dedupKey: string;
}

export function getRecommendationsCollectionRef(db: any, projectId: string) {
  return db
    .collection('projects')
    .doc(projectId)
    .collection(RECOMMENDATIONS_SUBCOLLECTION);
}

export function isValidSafeId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ID_REGEX.test(id.trim());
}

export function normalizePriorityFromSeverity(
  severity: 'low' | 'medium' | 'high' | 'critical'
): 'low' | 'medium' | 'high' | 'urgent' {
  switch (severity) {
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

function stableSortValue(value: any): any {
  if (Array.isArray(value)) {
    return value.map(stableSortValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, any> = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) {
        sorted[k] = stableSortValue(value[k]);
      }
    }
    return sorted;
  }
  return value;
}

const TYPE_SHORT_CODE: Record<FollowUpRecommendationType, string> = {
  address_overdue_commitment: 'overdue',
  resolve_blocked_dependency: 'blocked',
  assign_unassigned_commitment: 'unassigned',
  review_repeated_slippage: 'slippage',
  revisit_deferred_item: 'deferred',
  review_execution_bottleneck: 'bottleneck',
  investigate_progress_regression: 'regression',
  review_exception: 'exception',
};

export function computeRecommendationId(
  projectId: string,
  type: FollowUpRecommendationType,
  targetKind: RecommendationCandidate['targetKind'],
  targetId: string
): string {
  const canonical = `${projectId}|${type}|${targetKind}|${targetId}`;
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 20);
  return `rec_${TYPE_SHORT_CODE[type]}_${digest}`;
}

export function computeEvidenceFingerprint(payload: Record<string, any>): string {
  const serialized = JSON.stringify(stableSortValue(payload));
  return crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 24);
}

function getActorDisplayName(actor: ActorIdentity): string {
  if (actor.name && actor.name.trim()) return actor.name.trim();
  if (actor.email && actor.email.includes('@')) return actor.email.split('@')[0];
  return actor.uid || 'System';
}

function normalizeTaskDoc(doc: any): any {
  const data = typeof doc.data === 'function' ? doc.data() : doc;
  return { ...data, id: doc.id || data?.id };
}

function requireAtomicTransactionSupport(db: any): void {
  if (!db || typeof db.runTransaction !== 'function') {
    throw new RecommendationServiceError(
      503,
      'ATOMIC_TRANSACTION_UNAVAILABLE',
      'Atomic transaction support is required for recommendation persistence and lifecycle transitions.'
    );
  }
}

/**
 * Pure, deterministic candidate generator combining Step 3.3B signals, Step 3.3C risks,
 * verified open exceptions, and verified open continuity deferred topics/decisions.
 */
export function buildRecommendationCandidates(params: {
  projectId: string;
  organizationId: string | null;
  tasks: any[];
  exceptions?: any[];
  recordings?: any[];
  meetingSessions?: any[];
  continuityResolutions?: any[];
  referenceNowMs?: number;
}): RecommendationCandidate[] {
  const {
    projectId,
    organizationId,
    tasks,
    exceptions = [],
    recordings = [],
    meetingSessions = [],
    continuityResolutions = [],
    referenceNowMs = Date.now(),
  } = params;

  const detectedAt = new Date(referenceNowMs).toISOString();
  const taskById = new Map<string, any>();
  for (const t of tasks) {
    if (t?.id && (!t.projectId || t.projectId === projectId)) {
      taskById.set(t.id, t);
    }
  }

  const combinedMeetings = [...recordings, ...meetingSessions];

  const signalsReport = evaluateFactualExecutionSignals({
    projectId,
    tasks,
    exceptions,
    meetings: combinedMeetings,
    continuityResolutions,
    options: { referenceDate: referenceNowMs },
  });

  const riskReport = evaluateExecutionRisks(
    {
      projectId,
      tasks,
      exceptions,
      meetings: combinedMeetings,
      continuityResolutions,
    },
    { referenceDate: referenceNowMs }
  );

  // Index age risks per task so active recommendations include co-occurring age risk provenance
  const ageRisksByTaskId = new Map<string, ExecutionRisk[]>();
  for (const r of riskReport.risks) {
    if (r.riskType === 'age_tier_escalation' && r.sourceTaskId) {
      const list = ageRisksByTaskId.get(r.sourceTaskId) || [];
      list.push(r);
      ageRisksByTaskId.set(r.sourceTaskId, list);
    }
  }

  // Index signals & risks by type/taskId
  const candidates = new Map<string, RecommendationCandidate>();

  const registerCandidate = (cand: RecommendationCandidate) => {
    candidates.set(cand.id, cand);
  };

  const getTaskProvenance = (task: any) => ({
    sourceTaskId: task?.id || null,
    sourceDecisionId: task?.sourceDecisionId || null,
    sourceContinuityItemId: null as string | null,
    sourceExceptionId: null as string | null,
    sourceMeetingId: task?.sourceMeetingSessionId || task?.sourceRecordingId || null,
    sourceRecordingId: task?.sourceRecordingId || null,
    sourceMeetingSessionId: task?.sourceMeetingSessionId || null,
  });

  // 1. Address overdue commitments (factual signal: overdue_task)
  const overdueSignals = signalsReport.signals.filter(
    (s: ExecutionSignal) => s.signalType === 'overdue_task'
  );
  for (const sig of overdueSignals) {
    const task = sig.sourceTaskId ? taskById.get(sig.sourceTaskId) : null;
    if (!task || !isActiveTask(task)) continue;

    const daysOverdue = Number(sig.details?.daysOverdue || 0);
    const dueStr = String(sig.details?.dueDate || sig.dueDate || task.dueDate || '');
    const ageRisks = ageRisksByTaskId.get(task.id) || [];
    const severity: RecommendationCandidate['severity'] =
      daysOverdue >= 14 ? 'critical' : daysOverdue >= 5 ? 'high' : 'medium';

    const type: FollowUpRecommendationType = 'address_overdue_commitment';
    const id = computeRecommendationId(projectId, type, 'task', task.id);
    const factualTrigger = `Task "${task.title}" is ${daysOverdue} day(s) overdue (due ${dueStr}).`;
    const evidence = {
      dueDate: dueStr,
      daysOverdue,
      taskStatus: task.status,
      assigneeEmail: task.assigneeEmail || null,
      ageRiskTiers: ageRisks.map((r) => r.metrics?.tier).filter(Boolean),
    };
    const evidenceFingerprint = computeEvidenceFingerprint({
      type,
      taskId: task.id,
      dueDate: dueStr,
      taskStatus: task.status,
      ageRiskIds: ageRisks.map((r) => r.riskId).sort(),
    });

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Address overdue task: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Current task status remains "${task.status}".`,
      recommendedAction:
        'Advisory: Verify actual completion status or agree on a revised realistic due date before updating the task.',
      suggestedActionType: 'update_task_due_date',
      supportedApplyActions: [
        'update_task_due_date',
        'transition_task_status',
        'update_task_priority',
        'create_follow_up_draft',
      ],
      priority: normalizePriorityFromSeverity(severity),
      severity,
      sourceSignalIds: [sig.signalId],
      sourceRiskIds: ageRisks.map((r) => r.riskId).sort(),
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: task.id,
      evidence,
      relevantDates: {
        dueDate: task.dueDate || dueStr || null,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint,
      dedupKey: `${projectId}|${type}|task|${task.id}`,
    });
  }

  // 2. Resolve blocked dependencies (factual signal: blocked_dependency)
  const blockedSignals = signalsReport.signals.filter(
    (s: ExecutionSignal) => s.signalType === 'blocked_dependency'
  );
  for (const sig of blockedSignals) {
    const task = sig.sourceTaskId ? taskById.get(sig.sourceTaskId) : null;
    if (!task || !isActiveTask(task)) continue;

    const blockerIds = [...(sig.dependencies?.unresolvedPrerequisiteIds || [])].sort();
    const blockerTitles = sig.dependencies?.unresolvedPrerequisiteTitles || blockerIds;
    const blockingPrerequisites = blockerIds.map((bid, idx) => ({
      id: bid,
      title: blockerTitles[idx] || bid,
    }));
    const severity: RecommendationCandidate['severity'] =
      blockerIds.length >= 2 ? 'high' : 'medium';
    const type: FollowUpRecommendationType = 'resolve_blocked_dependency';
    const id = computeRecommendationId(projectId, type, 'task', task.id);
    const factualTrigger = `Task "${task.title}" is blocked by ${blockerIds.length} incomplete prerequisite(s): ${blockerTitles.join(', ')}.`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Resolve blocked dependency: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Downstream execution cannot safely complete until prerequisites finish.`,
      recommendedAction:
        'Advisory: Draft a follow-up with prerequisite owners or adjust downstream timeline/priority if needed.',
      suggestedActionType: 'create_follow_up_draft',
      supportedApplyActions: [
        'create_follow_up_draft',
        'update_task_due_date',
        'update_task_priority',
        'transition_task_status',
      ],
      priority: normalizePriorityFromSeverity(severity),
      severity,
      sourceSignalIds: [sig.signalId],
      sourceRiskIds: [],
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: task.id,
      evidence: {
        blockingPrerequisites,
        blockerIds,
      },
      relevantDates: {
        dueDate: task.dueDate || null,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        taskId: task.id,
        blockerIds,
      }),
      dedupKey: `${projectId}|${type}|task|${task.id}`,
    });
  }

  // 3. Assign unassigned commitments (factual signal: unassigned_active_commitment)
  const unassignedSignals = signalsReport.signals.filter(
    (s: ExecutionSignal) => s.signalType === 'unassigned_active_commitment'
  );
  for (const sig of unassignedSignals) {
    const task = sig.sourceTaskId ? taskById.get(sig.sourceTaskId) : null;
    if (!task || !isActiveTask(task)) continue;

    const severity: RecommendationCandidate['severity'] =
      task.priority === 'urgent' || task.priority === 'high' ? 'high' : 'medium';
    const type: FollowUpRecommendationType = 'assign_unassigned_commitment';
    const id = computeRecommendationId(projectId, type, 'task', task.id);
    const factualTrigger = `Active task "${task.title}" lacks both assigneeId and assigneeEmail.`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Assign owner to commitment: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Clear ownership is required for reliable execution and notifications.`,
      recommendedAction:
        'Advisory: Assign an eligible project or organization member after human approval.',
      suggestedActionType: 'assign_task',
      supportedApplyActions: ['assign_task', 'update_task_priority', 'create_follow_up_draft'],
      priority: normalizePriorityFromSeverity(severity),
      severity,
      sourceSignalIds: [sig.signalId],
      sourceRiskIds: (ageRisksByTaskId.get(task.id) || []).map((r) => r.riskId).sort(),
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: task.id,
      evidence: {
        dueDate: task.dueDate || null,
        priority: task.priority || 'medium',
      },
      relevantDates: {
        dueDate: task.dueDate || null,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        taskId: task.id,
        missingAssignee: true,
        dueDate: task.dueDate || null,
      }),
      dedupKey: `${projectId}|${type}|task|${task.id}`,
    });
  }

  // 4. Review repeated deadline slippage (deterministic risk: repeated_deadline_slippage with isRepeated)
  for (const risk of riskReport.risks) {
    if (
      risk.riskType !== 'repeated_deadline_slippage' ||
      !risk.metrics?.isRepeated ||
      !risk.sourceTaskId
    ) {
      continue;
    }
    const task = taskById.get(risk.sourceTaskId);
    if (!task || !isActiveTask(task)) continue;

    const revisionCount = Number(risk.metrics.revisionCount || 0);
    const totalSlippageDays = Number(risk.metrics.totalSlippageDays || 0);
    const revisedDueDate = risk.metrics.revisedDueDate || task.dueDate || null;
    const revisions = Array.isArray(risk.metrics.revisions) ? risk.metrics.revisions : [];

    const type: FollowUpRecommendationType = 'review_repeated_slippage';
    const id = computeRecommendationId(projectId, type, 'task', task.id);
    const factualTrigger = `Task "${task.title}" deadline slipped ${revisionCount} time(s) (+${totalSlippageDays} cumulative day(s)).`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Review repeated slippage: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Current due date is ${revisedDueDate || 'unset'}.`,
      recommendedAction:
        'Advisory: Reassess scope and lock a realistic due date or draft a follow-up alignment meeting.',
      suggestedActionType: 'create_follow_up_draft',
      supportedApplyActions: [
        'create_follow_up_draft',
        'update_task_due_date',
        'update_task_priority',
      ],
      priority: normalizePriorityFromSeverity(risk.severity),
      severity: risk.severity,
      sourceSignalIds: [...(risk.signalIds || [])].sort(),
      sourceRiskIds: [risk.riskId],
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: task.id,
      evidence: {
        revisionCount,
        cumulativeSlippageDays: totalSlippageDays,
        currentDueDate: revisedDueDate,
        revisions,
      },
      relevantDates: {
        dueDate: revisedDueDate,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        taskId: task.id,
        revisionCount,
        cumulativeSlippageDays: totalSlippageDays,
        currentDueDate: revisedDueDate,
      }),
      dedupKey: `${projectId}|${type}|task|${task.id}`,
    });
  }

  // 5. Review genuine execution bottlenecks (deterministic risk: dependency_bottleneck)
  for (const risk of riskReport.risks) {
    if (risk.riskType !== 'dependency_bottleneck' || !risk.sourceTaskId) continue;

    const downstreamCount = Number(risk.metrics?.affectedDownstreamCount || 0);
    const hasCycle = Boolean(risk.metrics?.hasGraphCycle);
    const prerequisiteOverdue = Boolean(risk.metrics?.prerequisiteOverdue);
    const directDownstreamTaskIds: string[] = Array.isArray(risk.metrics?.directDownstreamTaskIds)
      ? risk.metrics.directDownstreamTaskIds
      : [];
    const transitiveDownstreamTaskIds: string[] = Array.isArray(risk.metrics?.transitiveDownstreamTaskIds)
      ? risk.metrics.transitiveDownstreamTaskIds
      : [];

    // Focus on genuine multi-task bottlenecks, cycles, or overdue blocking prerequisites
    if (downstreamCount < 2 && !hasCycle && !prerequisiteOverdue) continue;

    const task = taskById.get(risk.sourceTaskId);
    if (!task || !isActiveTask(task)) continue;

    const type: FollowUpRecommendationType = 'review_execution_bottleneck';
    const id = computeRecommendationId(projectId, type, 'task', task.id);
    const factualTrigger = hasCycle
      ? `Task "${task.title}" participates in a dependency cycle affecting ${downstreamCount} task(s).`
      : `Task "${task.title}" is blocking ${downstreamCount} downstream task(s) (direct: ${directDownstreamTaskIds.length}).`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Review execution bottleneck: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Delays on this prerequisite cascade across dependent work.`,
      recommendedAction:
        'Advisory: Escalate priority or draft an unblocking coordination follow-up with affected assignees.',
      suggestedActionType: 'create_follow_up_draft',
      supportedApplyActions: [
        'create_follow_up_draft',
        'update_task_priority',
        'update_task_due_date',
      ],
      priority: normalizePriorityFromSeverity(risk.severity),
      severity: risk.severity,
      sourceSignalIds: [...(risk.signalIds || [])].sort(),
      sourceRiskIds: [risk.riskId],
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: task.id,
      evidence: {
        downstreamCount,
        directDownstreamTaskIds,
        transitiveDownstreamTaskIds,
        prerequisiteOverdue,
        isCycle: hasCycle,
      },
      relevantDates: {
        dueDate: task.dueDate || null,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        taskId: task.id,
        transitiveDownstreamTaskIds: [...transitiveDownstreamTaskIds].sort(),
        isCycle: hasCycle,
        prerequisiteOverdue,
      }),
      dedupKey: `${projectId}|${type}|task|${task.id}`,
    });
  }

  // 6. Investigate verified progress regression (deterministic risk: progress_drift with proven_regression)
  for (const risk of riskReport.risks) {
    if (risk.riskType !== 'progress_drift' || risk.metrics?.driftKind !== 'proven_regression') continue;
    const targetId = risk.sourceTaskId || 'unknown';
    const task = risk.sourceTaskId ? taskById.get(risk.sourceTaskId) : null;
    if (!task || !isActiveTask(task)) continue;

    const regressionCount = Number(risk.metrics.regressionCount || 0);
    const comparableSnapshotCount = Number(risk.metrics.comparableSnapshotCount || 0);
    const regressions = Array.isArray(risk.metrics.regressions) ? risk.metrics.regressions : [];

    const type: FollowUpRecommendationType = 'investigate_progress_regression';
    const id = computeRecommendationId(projectId, type, 'task', targetId);
    const factualTrigger = `Task "${task.title}" showed ${regressionCount} recorded regression(s) across ${comparableSnapshotCount} meeting snapshot(s).`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Investigate progress regression: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Snapshot history shows work moved backward across recorded checkpoints.`,
      recommendedAction:
        'Advisory: Review regression root cause via follow-up meeting or confirm updated task status/schedule.',
      suggestedActionType: 'create_follow_up_draft',
      supportedApplyActions: [
        'create_follow_up_draft',
        'update_task_priority',
        'update_task_due_date',
        'transition_task_status',
      ],
      priority: normalizePriorityFromSeverity(risk.severity),
      severity: risk.severity,
      sourceSignalIds: [...(risk.signalIds || [])].sort(),
      sourceRiskIds: [risk.riskId],
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: task.id,
      evidence: {
        driftKind: risk.metrics.driftKind,
        comparableSnapshotCount,
        regressionCount,
        transitions: regressions,
      },
      relevantDates: {
        dueDate: task.dueDate || null,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        taskId: task.id,
        driftKind: risk.metrics.driftKind,
        regressionCount,
        comparableSnapshotCount,
      }),
      dedupKey: `${projectId}|${type}|task|${task.id}`,
    });
  }

  // 7. Revisit repeatedly deferred / carried-over items (task signals + unresolved continuity topics)
  const carryoverSignalsByTask = new Map<
    string,
    { deferralCount: number; carryoverCount: number; signalIds: string[]; meetingIds: string[] }
  >();

  for (const sig of signalsReport.signals) {
    if (sig.signalType !== 'repeated_deferral' && sig.signalType !== 'multi_meeting_carryover') continue;
    if (!sig.sourceTaskId) continue;
    const task = taskById.get(sig.sourceTaskId);
    if (!task || !isActiveTask(task)) continue;

    const entry = carryoverSignalsByTask.get(sig.sourceTaskId) || {
      deferralCount: 0,
      carryoverCount: 0,
      signalIds: [],
      meetingIds: [],
    };
    entry.signalIds.push(sig.signalId);
    if (sig.signalType === 'repeated_deferral') {
      entry.deferralCount = Math.max(entry.deferralCount, Number(sig.details?.deferralCount || 0));
      const deferralEvents = Array.isArray(sig.details?.deferralEvents) ? sig.details.deferralEvents : [];
      deferralEvents.forEach((ev: any) => {
        if (ev?.meetingId) entry.meetingIds.push(String(ev.meetingId));
      });
    } else {
      entry.carryoverCount = Math.max(entry.carryoverCount, Number(sig.details?.subsequentMeetingCount || 0));
      const subIds = Array.isArray(sig.details?.subsequentMeetingIds) ? sig.details.subsequentMeetingIds : [];
      subIds.forEach((m: any) => entry.meetingIds.push(String(m)));
    }
    carryoverSignalsByTask.set(sig.sourceTaskId, entry);
  }

  for (const [taskId, info] of carryoverSignalsByTask.entries()) {
    const task = taskById.get(taskId);
    if (!task || !isActiveTask(task)) continue;

    const uniqueMeetings = Array.from(new Set(info.meetingIds)).sort();
    const severity: RecommendationCandidate['severity'] =
      info.deferralCount >= 2 || info.carryoverCount >= 3 ? 'high' : 'medium';
    const type: FollowUpRecommendationType = 'revisit_deferred_item';
    const id = computeRecommendationId(projectId, type, 'task', taskId);
    const factualTrigger =
      info.deferralCount > 0
        ? `Commitment "${task.title}" was explicitly deferred ${info.deferralCount} time(s) across ${uniqueMeetings.length} meeting(s).`
        : `Commitment "${task.title}" has carried over unresolved across ${info.carryoverCount} meeting(s).`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Revisit recurring deferred commitment: ${task.title}`,
      factualTrigger,
      explanation: `${factualTrigger} Needs an explicit decision to execute, rescope, or resolve via continuity.`,
      recommendedAction:
        'Advisory: Schedule a dedicated follow-up or update commitment ownership/schedule.',
      suggestedActionType: 'create_follow_up_draft',
      supportedApplyActions: [
        'create_follow_up_draft',
        'transition_task_status',
        'update_task_due_date',
        'assign_task',
        'update_task_priority',
      ],
      priority: normalizePriorityFromSeverity(severity),
      severity,
      sourceSignalIds: [...new Set(info.signalIds)].sort(),
      sourceRiskIds: [],
      ...getTaskProvenance(task),
      targetKind: 'task',
      targetId: taskId,
      evidence: {
        deferralCount: info.deferralCount,
        carryoverCount: info.carryoverCount,
        meetingIds: uniqueMeetings,
      },
      relevantDates: {
        dueDate: task.dueDate || null,
        startDate: task.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        taskId,
        deferralCount: info.deferralCount,
        carryoverCount: info.carryoverCount,
        meetingIds: uniqueMeetings,
      }),
      dedupKey: `${projectId}|${type}|task|${taskId}`,
    });
  }

  // Check verified open continuity deferred topics across recordings that were resolved/deferred multiple times or remain open
  const resolutionMap = new Map<string, any>();
  for (const resDoc of continuityResolutions) {
    if (resDoc?.id) resolutionMap.set(resDoc.id, resDoc);
    if (resDoc?.itemId) resolutionMap.set(resDoc.itemId, resDoc);
  }

  for (const rec of recordings) {
    if (!rec?.id) continue;
    const primaryPid = rec.projectId;
    const multiPids = Array.isArray(rec.projectIds) ? rec.projectIds : [];
    if (primaryPid !== projectId && !multiPids.includes(projectId)) continue;

    const unresTopics = Array.isArray(rec.unifiedIntelligence?.unresolvedTopics)
      ? rec.unifiedIntelligence.unresolvedTopics
      : [];
    const recDate = rec.actualStartTime || rec.scheduledStartTime || rec.createdAt || null;

    for (let idx = 0; idx < unresTopics.length; idx++) {
      const ut = unresTopics[idx];
      const rawText = typeof ut === 'string' ? ut : ut?.topic || ut?.context || '';
      if (!rawText || !rawText.trim()) continue;

      const topicKey = typeof ut === 'object' && ut?.id ? String(ut.id) : `topic_${rec.id}_${idx}`;
      const resEntry = resolutionMap.get(topicKey) || resolutionMap.get(`${projectId}_${topicKey}`);
      if (
        resEntry &&
        (resEntry.outcome === 'resolved' ||
          resEntry.outcome === 'superseded' ||
          resEntry.outcome === 'cancelled')
      ) {
        continue;
      }

      // Generate recommendation for explicitly deferred continuity topics
      if (resEntry?.outcome === 'deferred') {
        const type: FollowUpRecommendationType = 'revisit_deferred_item';
        const id = computeRecommendationId(projectId, type, 'continuity_topic', topicKey);
        const factualTrigger = `Discussion topic "${rawText.trim()}" from meeting "${rec.title || rec.id}" remains in deferred continuity status.`;

        registerCandidate({
          id,
          projectId,
          organizationId,
          type,
          title: `Revisit deferred topic: ${rawText.trim()}`,
          factualTrigger,
          explanation: `${factualTrigger} Topic has no linked active task and awaits resolution in a follow-up.`,
          recommendedAction:
            'Advisory: Draft a follow-up meeting agenda item to close or convert this deferred topic.',
          suggestedActionType: 'create_follow_up_draft',
          supportedApplyActions: ['create_follow_up_draft'],
          priority: 'medium',
          severity: 'medium',
          sourceSignalIds: [],
          sourceRiskIds: [],
          sourceTaskId: null,
          sourceDecisionId: null,
          sourceContinuityItemId: topicKey,
          sourceExceptionId: null,
          sourceMeetingId: rec.meetingSessionId || rec.id,
          sourceRecordingId: rec.id,
          sourceMeetingSessionId: rec.meetingSessionId || null,
          targetKind: 'continuity_topic',
          targetId: topicKey,
          evidence: {
            topicTitle: rawText.trim(),
            outcome: resEntry.outcome,
            reasonUnresolved: typeof ut === 'object' ? ut.reasonUnresolved || null : null,
          },
          relevantDates: {
            detectedAt,
            dueDate: null,
            startDate: recDate,
          },
          evidenceFingerprint: computeEvidenceFingerprint({
            type,
            topicKey,
            outcome: resEntry.outcome,
            recordingId: rec.id,
          }),
          dedupKey: `${projectId}|${type}|continuity_topic|${topicKey}`,
        });
      }
    }
  }

  // 8. High/Critical active exceptions not targeting a terminal task
  for (const ex of exceptions) {
    if (!ex?.id || ex.projectId !== projectId) continue;
    if (!['open', 'acknowledged', 'in_progress'].includes(ex.status)) continue;
    if (!['high', 'critical'].includes(ex.severity)) continue;

    const linkedTask = ex.taskId ? taskById.get(ex.taskId) : null;
    if (linkedTask && !isActiveTask(linkedTask)) continue;

    const type: FollowUpRecommendationType = 'review_exception';
    const id = computeRecommendationId(projectId, type, 'exception', ex.id);
    const factualTrigger = `Active ${ex.severity} task exception "${ex.title}" (${ex.type}) remains in "${ex.status}" status.`;

    registerCandidate({
      id,
      projectId,
      organizationId,
      type,
      title: `Review ${ex.severity} obstacle: ${ex.title}`,
      factualTrigger,
      explanation: `${factualTrigger}${linkedTask ? ` Linked task: "${linkedTask.title}".` : ''}`,
      recommendedAction:
        'Advisory: Draft an obstacle review follow-up or reprioritize/reschedule the linked task.',
      suggestedActionType: 'create_follow_up_draft',
      supportedApplyActions: linkedTask
        ? ['create_follow_up_draft', 'update_task_priority', 'update_task_due_date']
        : ['create_follow_up_draft'],
      priority: normalizePriorityFromSeverity(ex.severity),
      severity: ex.severity,
      sourceSignalIds: [],
      sourceRiskIds: [],
      sourceTaskId: linkedTask ? linkedTask.id : ex.taskId || null,
      sourceDecisionId: linkedTask?.sourceDecisionId || null,
      sourceContinuityItemId: null,
      sourceExceptionId: ex.id,
      sourceMeetingId: linkedTask?.sourceMeetingSessionId || linkedTask?.sourceRecordingId || null,
      sourceRecordingId: linkedTask?.sourceRecordingId || null,
      sourceMeetingSessionId: linkedTask?.sourceMeetingSessionId || null,
      targetKind: 'exception',
      targetId: ex.id,
      evidence: {
        exceptionType: ex.type,
        exceptionStatus: ex.status,
        exceptionSeverity: ex.severity,
      },
      relevantDates: {
        dueDate: linkedTask?.dueDate || null,
        startDate: linkedTask?.startDate || null,
        detectedAt,
      },
      evidenceFingerprint: computeEvidenceFingerprint({
        type,
        exceptionId: ex.id,
        exceptionStatus: ex.status,
        exceptionSeverity: ex.severity,
      }),
      dedupKey: `${projectId}|${type}|exception|${ex.id}`,
    });
  }

  const severityWeight: Record<string, number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
  };

  return Array.from(candidates.values()).sort((a, b) => {
    const sDiff = (severityWeight[b.severity] || 0) - (severityWeight[a.severity] || 0);
    if (sDiff !== 0) return sDiff;
    return a.id.localeCompare(b.id);
  });
}

async function fetchBoundedProjectDocs(
  db: any,
  collectionName: string,
  field: string,
  value: string,
  limitCount: number = MAX_SOURCE_SCAN_DOCS
): Promise<{ docs: any[]; truncated: boolean }> {
  try {
    const queryLimit = limitCount + 1;
    const snap = await db
      .collection(collectionName)
      .where(field, '==', value)
      .limit(queryLimit)
      .get();
    const rawDocs = Array.isArray(snap?.docs) ? snap.docs : [];
    const truncated = rawDocs.length > limitCount;
    const sliced = rawDocs.slice(0, limitCount).map(normalizeTaskDoc);
    return { docs: sliced, truncated };
  } catch {
    return { docs: [], truncated: false };
  }
}

/**
 * Generates and reconciles persistent follow-up recommendations atomically inside a single
 * Firestore transaction. Concurrent generation requests converge cleanly on identical deterministic IDs.
 */
export async function generatePersistentRecommendations(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    actor: ActorIdentity;
    referenceNowMs?: number;
  }
): Promise<GenerateFollowUpRecommendationsResponse> {
  requireAtomicTransactionSupport(db);

  const { projectId, organizationId, actor } = params;
  const nowMs = typeof params.referenceNowMs === 'number' ? params.referenceNowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Bounded queries across authoritative collections
  const [
    tasksRes,
    fallbackProjectTasksRes,
    exceptionsRes,
    recPrimaryRes,
    recMultiRes,
    sessPrimaryRes,
    sessMultiRes,
    continuityRes,
  ] = await Promise.all([
    fetchBoundedProjectDocs(db, 'tasks', 'projectId', projectId),
    fetchBoundedProjectDocs(db, 'projectTasks', 'projectId', projectId),
    fetchBoundedProjectDocs(db, 'taskExceptions', 'projectId', projectId),
    fetchBoundedProjectDocs(db, 'recordings', 'projectId', projectId),
    fetchBoundedProjectDocs(db, 'recordings', 'projectIds', projectId),
    fetchBoundedProjectDocs(db, 'meetingSessions', 'projectId', projectId),
    fetchBoundedProjectDocs(db, 'meetingSessions', 'projectIds', projectId),
    fetchBoundedProjectDocs(db, 'continuityResolutions', 'projectId', projectId),
  ]);

  const tasks = tasksRes.docs.length > 0 ? tasksRes.docs : fallbackProjectTasksRes.docs;

  // Deduplicate recordings & sessions matched by both projectId and projectIds
  const recordingsMap = new Map<string, any>();
  for (const r of [...recPrimaryRes.docs, ...recMultiRes.docs]) {
    if (r?.id && (!organizationId || !r.organizationId || r.organizationId === organizationId)) {
      recordingsMap.set(r.id, r);
    }
  }
  const sessionsMap = new Map<string, any>();
  for (const s of [...sessPrimaryRes.docs, ...sessMultiRes.docs]) {
    if (s?.id && (!organizationId || !s.organizationId || s.organizationId === organizationId)) {
      sessionsMap.set(s.id, s);
    }
  }

  const allCandidates = buildRecommendationCandidates({
    projectId,
    organizationId,
    tasks,
    exceptions: exceptionsRes.docs,
    recordings: Array.from(recordingsMap.values()),
    meetingSessions: Array.from(sessionsMap.values()),
    continuityResolutions: continuityRes.docs,
    referenceNowMs: nowMs,
  });

  const truncated =
    tasksRes.truncated ||
    fallbackProjectTasksRes.truncated ||
    exceptionsRes.truncated ||
    recPrimaryRes.truncated ||
    recMultiRes.truncated ||
    sessPrimaryRes.truncated ||
    sessMultiRes.truncated ||
    continuityRes.truncated ||
    allCandidates.length > MAX_RECOMMENDATIONS_PER_RUN;

  const boundedCandidates = allCandidates.slice(0, MAX_RECOMMENDATIONS_PER_RUN);
  const recsColl = getRecommendationsCollectionRef(db, projectId);
  const actorName = getActorDisplayName(actor);

  const summary = {
    generatedCount: 0,
    refreshedCount: 0,
    reopenedFromSnoozeCount: 0,
    unchangedCount: 0,
    skippedDismissedCount: 0,
    skippedAppliedCount: 0,
    skippedSnoozedCount: 0,
  };

  let persistedRecs: FollowUpRecommendationRecord[] = [];

  await db.runTransaction(async (transaction: any) => {
    summary.generatedCount = 0;
    summary.refreshedCount = 0;
    summary.reopenedFromSnoozeCount = 0;
    summary.unchangedCount = 0;
    summary.skippedDismissedCount = 0;
    summary.skippedAppliedCount = 0;
    summary.skippedSnoozedCount = 0;
    persistedRecs = [];

    // 1. Perform ALL transaction.get calls before ANY writes
    const candidateSnapshots = await Promise.all(
      boundedCandidates.map(async (cand) => {
        const ref = recsColl.doc(cand.id);
        const snap = await transaction.get(ref);
        return { cand, ref, snap };
      })
    );

    const pendingWrites: Array<{ ref: any; data: FollowUpRecommendationRecord }> = [];

    for (const { cand, ref, snap } of candidateSnapshots) {
      if (!snap.exists) {
        const record: FollowUpRecommendationRecord = {
          ...cand,
          status: 'pending',
          createdAt: nowIso,
          updatedAt: nowIso,
          createdBy: 'system:execution_intelligence',
          generatedByUid: actor.uid || null,
          generatedByEmail: actor.email || null,
          approval: null,
          dismissal: null,
          snooze: null,
          application: null,
          version: 1,
          history: [
            {
              id: crypto.randomUUID().slice(0, 8),
              action: 'generated',
              actorUid: actor.uid || 'system',
              actorName,
              actorEmail: actor.email || '',
              timestamp: nowIso,
              fromStatus: null,
              toStatus: 'pending',
              details: `Generated recommendation: ${cand.factualTrigger}`,
            },
          ],
        };
        pendingWrites.push({ ref, data: record });
        persistedRecs.push(record);
        summary.generatedCount++;
        continue;
      }

      const existing = snap.data() as FollowUpRecommendationRecord;

      // Cross-tenant protection on existing stored document
      if (organizationId && existing.organizationId && existing.organizationId !== organizationId) {
        continue;
      }

      if (existing.status === 'dismissed') {
        summary.skippedDismissedCount++;
        persistedRecs.push(existing);
        continue;
      }

      if (existing.status === 'applied') {
        summary.skippedAppliedCount++;
        persistedRecs.push(existing);
        continue;
      }

      if (existing.status === 'snoozed') {
        const snoozeMs = existing.snooze?.snoozedUntil ? Date.parse(existing.snooze.snoozedUntil) : NaN;
        if (!isNaN(snoozeMs) && nowMs < snoozeMs) {
          summary.skippedSnoozedCount++;
          persistedRecs.push(existing);
          continue;
        }
        // Snooze period expired and supporting evidence is still active -> reopen to pending
        const nextVersion = (existing.version || 1) + 1;
        const updated: FollowUpRecommendationRecord = {
          ...existing,
          ...cand,
          status: 'pending',
          createdAt: existing.createdAt,
          updatedAt: nowIso,
          createdBy: existing.createdBy || 'system:execution_intelligence',
          approval: null,
          dismissal: null,
          snooze: existing.snooze,
          relevantDates: {
            ...cand.relevantDates,
            snoozedUntil: existing.snooze?.snoozedUntil || null,
          },
          version: nextVersion,
          history: [
            ...(Array.isArray(existing.history) ? existing.history : []),
            {
              id: crypto.randomUUID().slice(0, 8),
              action: 'reopened_after_snooze',
              actorUid: actor.uid || 'system',
              actorName,
              actorEmail: actor.email || '',
              timestamp: nowIso,
              fromStatus: 'snoozed',
              toStatus: 'pending',
              details: `Snooze deadline (${existing.snooze?.snoozedUntil || 'expired'}) elapsed with active supporting evidence.`,
            },
          ],
        };
        pendingWrites.push({ ref, data: updated });
        persistedRecs.push(updated);
        summary.reopenedFromSnoozeCount++;
        continue;
      }

      if (existing.status === 'approved') {
        // Never overwrite an approved human decision during automated regeneration
        summary.unchangedCount++;
        persistedRecs.push(existing);
        continue;
      }

      // Existing is 'pending' -> refresh only if evidence or metadata changed, preserving history
      const hasEvidenceChange =
        existing.evidenceFingerprint !== cand.evidenceFingerprint ||
        existing.priority !== cand.priority ||
        existing.severity !== cand.severity ||
        existing.factualTrigger !== cand.factualTrigger ||
        JSON.stringify(existing.evidence || {}) !== JSON.stringify(cand.evidence || {}) ||
        JSON.stringify(existing.sourceSignalIds || []) !== JSON.stringify(cand.sourceSignalIds) ||
        JSON.stringify(existing.sourceRiskIds || []) !== JSON.stringify(cand.sourceRiskIds);

      if (!hasEvidenceChange) {
        summary.unchangedCount++;
        persistedRecs.push(existing);
        continue;
      }

      const updatedPending: FollowUpRecommendationRecord = {
        ...existing,
        ...cand,
        status: 'pending',
        createdAt: existing.createdAt,
        updatedAt: nowIso,
        createdBy: existing.createdBy || 'system:execution_intelligence',
        approval: existing.approval || null,
        dismissal: existing.dismissal || null,
        snooze: existing.snooze || null,
        application: existing.application || null,
        version: (existing.version || 1) + 1,
        history: [
          ...(Array.isArray(existing.history) ? existing.history : []),
          {
            id: crypto.randomUUID().slice(0, 8),
            action: 'refreshed',
            actorUid: actor.uid || 'system',
            actorName,
            actorEmail: actor.email || '',
            timestamp: nowIso,
            fromStatus: 'pending',
            toStatus: 'pending',
            details: `Evidence updated: ${cand.factualTrigger}`,
          },
        ],
      };

      pendingWrites.push({ ref, data: updatedPending });
      persistedRecs.push(updatedPending);
      summary.refreshedCount++;
    }

    // 2. Apply all staged writes atomically inside transaction
    for (const item of pendingWrites) {
      transaction.set(item.ref, item.data);
    }

    if (pendingWrites.length > 0) {
      const actRef = db.collection('projectActivities').doc(`act_recgen_${crypto.randomUUID().slice(0, 12)}`);
      transaction.set(actRef, {
        projectId,
        organizationId: organizationId || null,
        userId: actor.uid || 'system',
        userEmail: actor.email || '',
        userName: actorName,
        actionType: 'recommendations_generated',
        description: `${actorName} generated/refreshed persistent recommendations (${summary.generatedCount} created, ${summary.refreshedCount} refreshed, ${summary.reopenedFromSnoozeCount} reopened after snooze).`,
        createdAt: nowIso,
      });
    }
  });

  return {
    success: true,
    projectId,
    ...summary,
    truncated,
    recommendations: persistedRecs,
  };
}

/**
 * Lists persisted project-scoped recommendations with bounded scan, tenant check, filters, and pagination.
 */
export async function listPersistentRecommendations(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    status?: string;
    type?: string;
    priority?: string;
    limit?: number;
    offset?: number;
  }
): Promise<ListFollowUpRecommendationsResponse> {
  const { projectId, organizationId, status, type, priority } = params;
  const limit = Math.min(Math.max(Number(params.limit) || DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
  const offset = Math.max(Number(params.offset) || 0, 0);

  const recsRef = getRecommendationsCollectionRef(db, projectId);
  const snap = await recsRef.limit(MAX_SOURCE_SCAN_DOCS + 1).get();
  const rawDocs = Array.isArray(snap?.docs) ? snap.docs : [];
  const truncated = rawDocs.length > MAX_SOURCE_SCAN_DOCS;

  const allRecs: FollowUpRecommendationRecord[] = [];
  for (const doc of rawDocs.slice(0, MAX_SOURCE_SCAN_DOCS)) {
    const data = doc.data() as FollowUpRecommendationRecord;
    if (!data) continue;
    if (data.projectId && data.projectId !== projectId) continue;
    if (organizationId && data.organizationId && data.organizationId !== organizationId) continue;
    allRecs.push({ ...data, id: doc.id || data.id });
  }

  const counts = {
    pending: 0,
    approved: 0,
    dismissed: 0,
    snoozed: 0,
    applied: 0,
  };
  for (const r of allRecs) {
    if (r.status in counts) {
      counts[r.status]++;
    }
  }

  const filtered = allRecs.filter((r) => {
    if (status && status !== 'all' && r.status !== status) return false;
    if (type && type !== 'all' && r.type !== type) return false;
    if (priority && priority !== 'all' && r.priority !== priority) return false;
    return true;
  });

  const priorityRank: Record<string, number> = { urgent: 4, high: 3, medium: 2, low: 1 };
  filtered.sort((a, b) => {
    const pDiff = (priorityRank[b.priority] || 0) - (priorityRank[a.priority] || 0);
    if (pDiff !== 0) return pDiff;
    const tA = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tB = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    if (tB !== tA) return tB - tA;
    return a.id.localeCompare(b.id);
  });

  const page = filtered.slice(offset, offset + limit);

  return {
    success: true,
    projectId,
    totalCount: filtered.length,
    count: page.length,
    limit,
    offset,
    hasMore: offset + page.length < filtered.length,
    truncated,
    summary: counts,
    recommendations: page,
  };
}

function validateVersionAndTransition(
  existing: FollowUpRecommendationRecord,
  targetStatus: FollowUpRecommendationStatus,
  expectedVersion?: number
): void {
  if (
    expectedVersion !== undefined &&
    expectedVersion !== null &&
    Number(expectedVersion) !== Number(existing.version || 1)
  ) {
    throw new RecommendationServiceError(
      409,
      'CONFLICT_VERSION_MISMATCH',
      `Recommendation version conflict: expected v${expectedVersion}, current is v${existing.version || 1}.`
    );
  }

  const allowed = ALLOWED_RECOMMENDATION_TRANSITIONS[existing.status] || [];
  if (!allowed.includes(targetStatus)) {
    throw new RecommendationServiceError(
      409,
      'INVALID_STATUS_TRANSITION',
      `Cannot transition recommendation from "${existing.status}" to "${targetStatus}".`
    );
  }
}

/**
 * Transitions a recommendation to 'approved' inside an atomic transaction without mutating any task.
 */
export async function approvePersistentRecommendation(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    recommendationId: string;
    actor: ActorIdentity;
    note?: string;
    expectedVersion?: number;
    nowMs?: number;
  }
): Promise<FollowUpRecommendationRecord> {
  requireAtomicTransactionSupport(db);
  const { projectId, organizationId, recommendationId, actor, note, expectedVersion } = params;
  const nowIso = new Date(typeof params.nowMs === 'number' ? params.nowMs : Date.now()).toISOString();
  const actorName = getActorDisplayName(actor);
  const recRef = getRecommendationsCollectionRef(db, projectId).doc(recommendationId);

  let updatedRecord!: FollowUpRecommendationRecord;

  await db.runTransaction(async (transaction: any) => {
    const snap = await transaction.get(recRef);
    if (!snap.exists) {
      throw new RecommendationServiceError(404, 'RECOMMENDATION_NOT_FOUND', 'Recommendation not found.');
    }
    const existing = { ...(snap.data() as FollowUpRecommendationRecord), id: snap.id || recommendationId };
    if (existing.projectId && existing.projectId !== projectId) {
      throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Recommendation does not belong to this project.');
    }
    if (organizationId && existing.organizationId && existing.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
    }

    validateVersionAndTransition(existing, 'approved', expectedVersion);

    const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null;
    const entry: FollowUpRecommendationHistoryEntry = {
      id: crypto.randomUUID().slice(0, 8),
      action: 'approved',
      actorUid: actor.uid,
      actorName,
      actorEmail: actor.email || '',
      timestamp: nowIso,
      fromStatus: existing.status,
      toStatus: 'approved',
      details: cleanNote
        ? `${actorName} approved recommendation: ${cleanNote}`
        : `${actorName} approved recommendation (advisory only; apply requires a separate explicit action).`,
    };

    updatedRecord = {
      ...existing,
      status: 'approved',
      updatedAt: nowIso,
      approval: {
        approvedByUid: actor.uid,
        approvedByEmail: actor.email || '',
        approvedByName: actorName,
        approvedAt: nowIso,
        note: cleanNote,
      },
      version: (existing.version || 1) + 1,
      history: [...(Array.isArray(existing.history) ? existing.history : []), entry],
    };

    const actRef = db.collection('projectActivities').doc(`act_recapp_${crypto.randomUUID().slice(0, 12)}`);
    transaction.set(recRef, updatedRecord);
    transaction.set(actRef, {
      projectId,
      organizationId: organizationId || null,
      userId: actor.uid,
      userEmail: actor.email || '',
      userName: actorName,
      actionType: 'recommendation_approved',
      description: `${actorName} approved follow-up recommendation "${existing.title}".`,
      recommendationId,
      taskId: existing.sourceTaskId || null,
      createdAt: nowIso,
    });
  });

  return updatedRecord;
}

/**
 * Transitions a recommendation to 'dismissed' inside an atomic transaction.
 */
export async function dismissPersistentRecommendation(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    recommendationId: string;
    actor: ActorIdentity;
    reason?: string;
    expectedVersion?: number;
    nowMs?: number;
  }
): Promise<FollowUpRecommendationRecord> {
  requireAtomicTransactionSupport(db);
  const { projectId, organizationId, recommendationId, actor, reason, expectedVersion } = params;
  const nowIso = new Date(typeof params.nowMs === 'number' ? params.nowMs : Date.now()).toISOString();
  const actorName = getActorDisplayName(actor);
  const recRef = getRecommendationsCollectionRef(db, projectId).doc(recommendationId);

  let updatedRecord!: FollowUpRecommendationRecord;

  await db.runTransaction(async (transaction: any) => {
    const snap = await transaction.get(recRef);
    if (!snap.exists) {
      throw new RecommendationServiceError(404, 'RECOMMENDATION_NOT_FOUND', 'Recommendation not found.');
    }
    const existing = { ...(snap.data() as FollowUpRecommendationRecord), id: snap.id || recommendationId };
    if (existing.projectId && existing.projectId !== projectId) {
      throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Recommendation does not belong to this project.');
    }
    if (organizationId && existing.organizationId && existing.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
    }

    validateVersionAndTransition(existing, 'dismissed', expectedVersion);

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    const entry: FollowUpRecommendationHistoryEntry = {
      id: crypto.randomUUID().slice(0, 8),
      action: 'dismissed',
      actorUid: actor.uid,
      actorName,
      actorEmail: actor.email || '',
      timestamp: nowIso,
      fromStatus: existing.status,
      toStatus: 'dismissed',
      details: cleanReason
        ? `${actorName} dismissed recommendation: ${cleanReason}`
        : `${actorName} dismissed recommendation.`,
    };

    updatedRecord = {
      ...existing,
      status: 'dismissed',
      updatedAt: nowIso,
      dismissal: {
        dismissedByUid: actor.uid,
        dismissedByEmail: actor.email || '',
        dismissedByName: actorName,
        dismissedAt: nowIso,
        reason: cleanReason,
      },
      version: (existing.version || 1) + 1,
      history: [...(Array.isArray(existing.history) ? existing.history : []), entry],
    };

    const actRef = db.collection('projectActivities').doc(`act_recdis_${crypto.randomUUID().slice(0, 12)}`);
    transaction.set(recRef, updatedRecord);
    transaction.set(actRef, {
      projectId,
      organizationId: organizationId || null,
      userId: actor.uid,
      userEmail: actor.email || '',
      userName: actorName,
      actionType: 'recommendation_dismissed',
      description: `${actorName} dismissed follow-up recommendation "${existing.title}".`,
      recommendationId,
      taskId: existing.sourceTaskId || null,
      createdAt: nowIso,
    });
  });

  return updatedRecord;
}

/**
 * Transitions a recommendation to 'snoozed' until a validated future timestamp inside an atomic transaction.
 */
export async function snoozePersistentRecommendation(
  db: any,
  params: {
    projectId: string;
    organizationId: string | null;
    recommendationId: string;
    actor: ActorIdentity;
    snoozedUntil: string;
    reason?: string;
    expectedVersion?: number;
    nowMs?: number;
  }
): Promise<FollowUpRecommendationRecord> {
  requireAtomicTransactionSupport(db);
  const { projectId, organizationId, recommendationId, actor, snoozedUntil, reason, expectedVersion } =
    params;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();

  if (!snoozedUntil || typeof snoozedUntil !== 'string' || !snoozedUntil.trim()) {
    throw new RecommendationServiceError(
      400,
      'INVALID_SNOOZE_UNTIL',
      'A future snoozedUntil ISO timestamp is required.'
    );
  }
  const parsedSnoozeMs = Date.parse(snoozedUntil.trim());
  if (isNaN(parsedSnoozeMs) || parsedSnoozeMs <= nowMs) {
    throw new RecommendationServiceError(
      400,
      'INVALID_SNOOZE_UNTIL',
      'snoozedUntil must be a valid timestamp strictly in the future.'
    );
  }

  const normalizedSnoozeIso = new Date(parsedSnoozeMs).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  const actorName = getActorDisplayName(actor);
  const recRef = getRecommendationsCollectionRef(db, projectId).doc(recommendationId);

  let updatedRecord!: FollowUpRecommendationRecord;

  await db.runTransaction(async (transaction: any) => {
    const snap = await transaction.get(recRef);
    if (!snap.exists) {
      throw new RecommendationServiceError(404, 'RECOMMENDATION_NOT_FOUND', 'Recommendation not found.');
    }
    const existing = { ...(snap.data() as FollowUpRecommendationRecord), id: snap.id || recommendationId };
    if (existing.projectId && existing.projectId !== projectId) {
      throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Recommendation does not belong to this project.');
    }
    if (organizationId && existing.organizationId && existing.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
    }

    validateVersionAndTransition(existing, 'snoozed', expectedVersion);

    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    const entry: FollowUpRecommendationHistoryEntry = {
      id: crypto.randomUUID().slice(0, 8),
      action: 'snoozed',
      actorUid: actor.uid,
      actorName,
      actorEmail: actor.email || '',
      timestamp: nowIso,
      fromStatus: existing.status,
      toStatus: 'snoozed',
      details: `Snoozed until ${normalizedSnoozeIso}${cleanReason ? `: ${cleanReason}` : ''}`,
    };

    updatedRecord = {
      ...existing,
      status: 'snoozed',
      updatedAt: nowIso,
      relevantDates: {
        ...(existing.relevantDates || {}),
        snoozedUntil: normalizedSnoozeIso,
      },
      snooze: {
        snoozedByUid: actor.uid,
        snoozedByEmail: actor.email || '',
        snoozedByName: actorName,
        snoozedAt: nowIso,
        snoozedUntil: normalizedSnoozeIso,
        reason: cleanReason,
      },
      version: (existing.version || 1) + 1,
      history: [...(Array.isArray(existing.history) ? existing.history : []), entry],
    };

    const actRef = db.collection('projectActivities').doc(`act_recsno_${crypto.randomUUID().slice(0, 12)}`);
    transaction.set(recRef, updatedRecord);
    transaction.set(actRef, {
      projectId,
      organizationId: organizationId || null,
      userId: actor.uid,
      userEmail: actor.email || '',
      userName: actorName,
      actionType: 'recommendation_snoozed',
      description: `${actorName} snoozed follow-up recommendation "${existing.title}" until ${normalizedSnoozeIso}.`,
      recommendationId,
      taskId: existing.sourceTaskId || null,
      createdAt: nowIso,
    });
  });

  return updatedRecord;
}

const ALLOWED_APPLY_BODY_KEYS = new Set([
  'actionType',
  'expectedVersion',
  'assigneeEmail',
  'dueDate',
  'startDate',
  'priority',
  'status',
  'title',
  'purpose',
  'proposedStartTime',
  'proposedEndTime',
  'allowDuplicateFollowUp',
]);

const TASK_MUTATING_APPLY_ACTIONS = new Set<FollowUpRecommendationApplyAction>([
  'assign_task',
  'update_task_due_date',
  'update_task_priority',
  'transition_task_status',
]);

/**
 * Verifies that a recommendation's persisted targetKind and targetId authorize the requested action.
 */
function validateRecommendationTargetForAction(
  rec: FollowUpRecommendationRecord,
  actionType: FollowUpRecommendationApplyAction
): void {
  if (!rec.targetId || !isValidSafeId(rec.targetId)) {
    throw new RecommendationServiceError(
      400,
      'ACTION_TARGET_MISMATCH',
      'Recommendation does not reference a valid targetId.'
    );
  }

  if (TASK_MUTATING_APPLY_ACTIONS.has(actionType)) {
    if (rec.targetKind === 'continuity_topic' || rec.targetKind === 'decision') {
      throw new RecommendationServiceError(
        400,
        'ACTION_TARGET_MISMATCH',
        `Task-mutating action "${actionType}" cannot be applied to non-task targetKind "${rec.targetKind}".`
      );
    }
    if (!rec.sourceTaskId || !isValidSafeId(rec.sourceTaskId)) {
      throw new RecommendationServiceError(
        400,
        'ACTION_TARGET_MISMATCH',
        `Action "${actionType}" requires a valid linked sourceTaskId.`
      );
    }
    if (rec.targetKind === 'task' && rec.sourceTaskId !== rec.targetId) {
      throw new RecommendationServiceError(
        400,
        'ACTION_TARGET_MISMATCH',
        `Task-targeted recommendation targetId "${rec.targetId}" does not match sourceTaskId "${rec.sourceTaskId}".`
      );
    }
    if (rec.targetKind === 'exception' && rec.sourceExceptionId !== rec.targetId) {
      throw new RecommendationServiceError(
        400,
        'ACTION_TARGET_MISMATCH',
        `Exception-targeted recommendation targetId "${rec.targetId}" does not match sourceExceptionId "${rec.sourceExceptionId}".`
      );
    }
    return;
  }

  // Non-task / follow-up draft target consistency checks
  if (rec.targetKind === 'task' && rec.sourceTaskId !== rec.targetId) {
    throw new RecommendationServiceError(
      400,
      'ACTION_TARGET_MISMATCH',
      'Task recommendation targetId does not match sourceTaskId.'
    );
  }
  if (rec.targetKind === 'exception' && rec.sourceExceptionId !== rec.targetId) {
    throw new RecommendationServiceError(
      400,
      'ACTION_TARGET_MISMATCH',
      'Exception recommendation targetId does not match sourceExceptionId.'
    );
  }
  if (rec.targetKind === 'continuity_topic' && rec.sourceContinuityItemId !== rec.targetId) {
    throw new RecommendationServiceError(
      400,
      'ACTION_TARGET_MISMATCH',
      'Continuity topic recommendation targetId does not match sourceContinuityItemId.'
    );
  }
  if (rec.targetKind === 'decision' && rec.sourceDecisionId !== rec.targetId) {
    throw new RecommendationServiceError(
      400,
      'ACTION_TARGET_MISMATCH',
      'Decision recommendation targetId does not match sourceDecisionId.'
    );
  }
}

/**
 * Applies an explicitly 'approved' recommendation via validated, server-authoritative task mutation
 * or follow-up draft creation inside a single atomic Firestore transaction.
 */
export async function applyPersistentRecommendation(
  db: any,
  params: {
    projectId: string;
    projectData: any;
    organizationId: string | null;
    recommendationId: string;
    actor: ActorIdentity;
    payload: Record<string, any>;
    nowMs?: number;
  }
): Promise<{
  recommendation: FollowUpRecommendationRecord;
  updatedTask?: ProjectTask;
  createdFollowUpMeeting?: FollowUpMeeting;
}> {
  requireAtomicTransactionSupport(db);
  const { projectId, projectData, organizationId, recommendationId, actor, payload } = params;
  const nowMs = typeof params.nowMs === 'number' ? params.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const actorName = getActorDisplayName(actor);

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RecommendationServiceError(400, 'INVALID_PAYLOAD', 'Apply payload must be a JSON object.');
  }

  // Reject arbitrary patch payloads or unexpected mutation keys upfront (never accept client supportedApplyActions)
  for (const k of Object.keys(payload)) {
    if (!ALLOWED_APPLY_BODY_KEYS.has(k)) {
      throw new RecommendationServiceError(
        400,
        'UNSUPPORTED_MUTATION_PAYLOAD',
        `Unsupported apply payload field "${k}". Arbitrary task mutations are not permitted.`
      );
    }
  }

  const actionType = payload.actionType;
  if (
    !actionType ||
    typeof actionType !== 'string' ||
    !VALID_APPLY_ACTIONS.includes(actionType as FollowUpRecommendationApplyAction)
  ) {
    throw new RecommendationServiceError(
      400,
      'UNSUPPORTED_APPLY_ACTION',
      `Unsupported or missing apply action "${String(actionType)}".`
    );
  }
  const typedAction = actionType as FollowUpRecommendationApplyAction;

  const expectedVersion = payload.expectedVersion;
  const recRef = getRecommendationsCollectionRef(db, projectId).doc(recommendationId);

  // Bounded pre-read of project tasks and active follow-ups (re-verified inside runTransaction)
  const [tasksQueryRes, existingFollowUpsRes] = await Promise.all([
    typedAction === 'transition_task_status' && payload.status === 'completed'
      ? fetchBoundedProjectDocs(db, 'tasks', 'projectId', projectId)
      : Promise.resolve({ docs: [], truncated: false }),
    typedAction === 'create_follow_up_draft'
      ? db
          .collection('followUpMeetings')
          .where('projectId', '==', projectId)
          .limit(MAX_SOURCE_SCAN_DOCS)
          .get()
          .catch(() => ({ docs: [] }))
      : Promise.resolve({ docs: [] }),
  ]);

  let resultRecommendation!: FollowUpRecommendationRecord;
  let resultUpdatedTask: ProjectTask | undefined;
  let resultFollowUp: FollowUpMeeting | undefined;

  await db.runTransaction(async (transaction: any) => {
    const recSnap = await transaction.get(recRef);
    if (!recSnap.exists) {
      throw new RecommendationServiceError(404, 'RECOMMENDATION_NOT_FOUND', 'Recommendation not found.');
    }
    const rec = { ...(recSnap.data() as FollowUpRecommendationRecord), id: recSnap.id || recommendationId };
    if (rec.projectId && rec.projectId !== projectId) {
      throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Recommendation does not belong to this project.');
    }
    if (organizationId && rec.organizationId && rec.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation.');
    }

    if (
      expectedVersion !== undefined &&
      expectedVersion !== null &&
      Number(expectedVersion) !== Number(rec.version || 1)
    ) {
      throw new RecommendationServiceError(
        409,
        'CONFLICT_VERSION_MISMATCH',
        `Recommendation version conflict: expected v${expectedVersion}, current is v${rec.version || 1}.`
      );
    }

    if (rec.status !== 'approved') {
      throw new RecommendationServiceError(
        409,
        'RECOMMENDATION_NOT_APPROVED',
        rec.status === 'applied'
          ? 'Recommendation has already been applied.'
          : `Recommendation must be in "approved" status before applying (current: "${rec.status}").`
      );
    }

    // Enforce persisted recommendation-scoped apply authorization (fail closed if missing/empty/not included)
    if (
      !Array.isArray(rec.supportedApplyActions) ||
      rec.supportedApplyActions.length === 0 ||
      !rec.supportedApplyActions.includes(typedAction)
    ) {
      throw new RecommendationServiceError(
        400,
        'ACTION_NOT_SUPPORTED_BY_RECOMMENDATION',
        `Action "${typedAction}" is not authorized by recommendation "${rec.id}" (type "${rec.type}").`
      );
    }

    // Enforce targetKind and targetId compatibility with the requested action
    validateRecommendationTargetForAction(rec, typedAction);

    // Validate action-specific parameters only after recommendation-scoped authorization passes
    let preValidatedAssignee: { eligible: boolean; memberName?: string; memberUid?: string; message?: string } | null = null;
    if (typedAction === 'assign_task') {
      const email = typeof payload.assigneeEmail === 'string' ? payload.assigneeEmail.trim().toLowerCase() : '';
      if (!email || !isValidEmail(email)) {
        throw new RecommendationServiceError(400, 'INVALID_ASSIGNEE', 'A valid assigneeEmail is required for assign_task.');
      }
      preValidatedAssignee = await verifyEligibleAssignee(db, projectId, projectData, email);
      if (!preValidatedAssignee.eligible) {
        throw new RecommendationServiceError(
          400,
          'INELIGIBLE_ASSIGNEE',
          preValidatedAssignee.message || 'Assignee is not an eligible member of this project or organization.'
        );
      }
    } else if (typedAction === 'update_task_priority') {
      if (!payload.priority || !VALID_PRIORITIES.has(payload.priority)) {
        throw new RecommendationServiceError(
          400,
          'INVALID_PRIORITY',
          'priority must be one of: low, medium, high, urgent.'
        );
      }
    } else if (typedAction === 'transition_task_status') {
      if (payload.status !== 'in_progress' && payload.status !== 'completed') {
        throw new RecommendationServiceError(
          400,
          'INVALID_TASK_STATUS',
          'status for recommendation apply must be "in_progress" or "completed".'
        );
      }
    }

    // Handle follow-up draft creation path atomically
    if (typedAction === 'create_follow_up_draft') {
      let freshTaskDoc: any = null;
      const taskRef = rec.sourceTaskId ? db.collection('tasks').doc(rec.sourceTaskId) : null;
      const taskSnap = taskRef ? await transaction.get(taskRef) : null;
      if (taskRef) {
        if (!taskSnap.exists) {
          throw new RecommendationServiceError(
            409,
            'STALE_EVIDENCE',
            `Linked source task "${rec.sourceTaskId}" no longer exists.`
          );
        }
        freshTaskDoc = { ...taskSnap.data(), id: taskSnap.id };
        if (freshTaskDoc.projectId !== projectId) {
          throw new RecommendationServiceError(403, 'PROJECT_MISMATCH', 'Linked task belongs to another project.');
        }
        if (isFulfilledCompleted(freshTaskDoc) || isTerminalResolution(freshTaskDoc)) {
          throw new RecommendationServiceError(
            409,
            'STALE_EVIDENCE',
            `Linked source task "${freshTaskDoc.title}" is already ${freshTaskDoc.resolution?.outcome || freshTaskDoc.status}.`
          );
        }
      }

      if (rec.sourceExceptionId) {
        const exSnap = await transaction.get(db.collection('taskExceptions').doc(rec.sourceExceptionId));
        if (!exSnap.exists) {
          throw new RecommendationServiceError(
            409,
            'STALE_EVIDENCE',
            `Linked source exception "${rec.sourceExceptionId}" no longer exists.`
          );
        }
        const exData = exSnap.data() || {};
        if (exData.status === 'resolved' || exData.status === 'dismissed') {
          throw new RecommendationServiceError(
            409,
            'STALE_EVIDENCE',
            `Linked source exception is already ${exData.status}.`
          );
        }
      }

      if (!payload.allowDuplicateFollowUp) {
        const activeFollowUpDocs = (existingFollowUpsRes?.docs || []).map((d: any) => ({
          ...(typeof d.data === 'function' ? d.data() : d),
          id: d.id,
        }));
        const activeDup = activeFollowUpDocs.find((f: any) => {
          if (!['draft', 'proposed', 'awaiting_confirmation', 'scheduled', 'reschedule_requested'].includes(f.status)) {
            return false;
          }
          const taskOverlap =
            rec.sourceTaskId &&
            Array.isArray(f.relatedTaskIds) &&
            f.relatedTaskIds.includes(rec.sourceTaskId);
          const exOverlap =
            rec.sourceExceptionId &&
            Array.isArray(f.relatedExceptionIds) &&
            f.relatedExceptionIds.includes(rec.sourceExceptionId);
          return Boolean(taskOverlap || exOverlap);
        });
        if (activeDup) {
          throw new RecommendationServiceError(
            409,
            'DUPLICATE_FOLLOW_UP_EXISTS',
            `An active follow-up meeting (${activeDup.id}) already covers this source item.`
          );
        }
      }

      const meetingId = `fup_rec_${crypto.randomUUID().slice(0, 12)}`;
      const meetingRef = db.collection('followUpMeetings').doc(meetingId);
      const draftTitle =
        (typeof payload.title === 'string' && payload.title.trim()) ||
        `Follow-up: ${rec.title}`;
      const draftPurpose =
        (typeof payload.purpose === 'string' && payload.purpose.trim()) ||
        rec.explanation;
      const startIso =
        (typeof payload.proposedStartTime === 'string' && payload.proposedStartTime.trim()) ||
        new Date(nowMs + 24 * 3600 * 1000).toISOString();
      const endIso =
        (typeof payload.proposedEndTime === 'string' && payload.proposedEndTime.trim()) ||
        new Date(Date.parse(startIso) + 30 * 60 * 1000).toISOString();

      const participants = freshTaskDoc?.assigneeEmail
        ? [
            {
              email: String(freshTaskDoc.assigneeEmail).toLowerCase(),
              name: freshTaskDoc.assigneeName || freshTaskDoc.assigneeEmail.split('@')[0],
              userId: freshTaskDoc.assigneeId || undefined,
              status: 'invited' as const,
            },
          ]
        : [];

      const meetingDoc: FollowUpMeeting = {
        id: meetingId,
        organizationId: organizationId || null,
        projectId,
        relatedTaskIds: rec.sourceTaskId ? [rec.sourceTaskId] : [],
        relatedExceptionIds: rec.sourceExceptionId ? [rec.sourceExceptionId] : [],
        sourceMeetingSessionIds: rec.sourceMeetingSessionId ? [rec.sourceMeetingSessionId] : [],
        title: draftTitle,
        purpose: draftPurpose,
        generatedAgenda: `1. Review trigger: ${rec.factualTrigger}\n2. Agree on concrete owner, next action, and target date.`,
        reason: rec.factualTrigger,
        proposedParticipants: participants,
        proposedStartTime: startIso,
        proposedEndTime: endIso,
        timezone: 'UTC',
        status: 'draft',
        provider: 'none',
        history: [
          {
            id: crypto.randomUUID().slice(0, 8),
            action: 'created',
            performedBy: actor.uid,
            performedByName: actorName,
            performedByEmail: actor.email || '',
            timestamp: nowIso,
            details: `Follow-up meeting draft created from approved recommendation ${rec.id}.`,
          },
        ],
        createdBy: actor.uid,
        creatorName: actorName,
        creatorEmail: actor.email || '',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const applyEntry: FollowUpRecommendationHistoryEntry = {
        id: crypto.randomUUID().slice(0, 8),
        action: 'applied',
        actorUid: actor.uid,
        actorName,
        actorEmail: actor.email || '',
        timestamp: nowIso,
        fromStatus: 'approved',
        toStatus: 'applied',
        details: `${actorName} applied recommendation via create_follow_up_draft (${meetingId}).`,
      };

      resultFollowUp = meetingDoc;
      resultRecommendation = {
        ...rec,
        status: 'applied',
        updatedAt: nowIso,
        application: {
          appliedByUid: actor.uid,
          appliedByEmail: actor.email || '',
          appliedByName: actorName,
          appliedAt: nowIso,
          actionType: typedAction,
          targetTaskId: rec.sourceTaskId || null,
          createdFollowUpMeetingId: meetingId,
          appliedPayload: { title: draftTitle },
          resultSummary: `Created follow-up meeting draft "${draftTitle}" (${meetingId}).`,
        },
        version: (rec.version || 1) + 1,
        history: [...(Array.isArray(rec.history) ? rec.history : []), applyEntry],
      };

      const actRef = db.collection('projectActivities').doc(`act_recap_${crypto.randomUUID().slice(0, 12)}`);
      transaction.set(meetingRef, meetingDoc);
      transaction.set(recRef, resultRecommendation);
      transaction.set(actRef, {
        projectId,
        organizationId: organizationId || null,
        userId: actor.uid,
        userEmail: actor.email || '',
        userName: actorName,
        actionType: 'recommendation_applied',
        description: `${actorName} applied recommendation "${rec.title}" by creating follow-up draft "${draftTitle}".`,
        recommendationId,
        meetingId,
        taskId: rec.sourceTaskId || null,
        createdAt: nowIso,
      });
      return;
    }

    // All other apply actions mutate an authoritative ProjectTask
    if (!rec.sourceTaskId) {
      throw new RecommendationServiceError(
        400,
        'UNSUPPORTED_TARGET_NO_TASK',
        `Action "${typedAction}" requires an authoritative linked project task.`
      );
    }

    const taskRef = db.collection('tasks').doc(rec.sourceTaskId);
    const projectTaskRef = db.collection('projectTasks').doc(rec.sourceTaskId);
    const [taskSnap, projectTaskSnap] = await Promise.all([
      transaction.get(taskRef),
      transaction.get(projectTaskRef),
    ]);

    const activeTaskSnap = taskSnap.exists ? taskSnap : projectTaskSnap;
    if (!activeTaskSnap.exists) {
      throw new RecommendationServiceError(
        404,
        'TASK_NOT_FOUND',
        `Source task "${rec.sourceTaskId}" does not exist.`
      );
    }

    const freshTask: any = { ...activeTaskSnap.data(), id: rec.sourceTaskId };
    if (typeof freshTask.projectId !== 'string' || freshTask.projectId.trim().length === 0) {
      throw new RecommendationServiceError(
        400,
        'MISSING_PROJECT_ID',
        'Source task is missing a valid projectId.'
      );
    }
    if (freshTask.projectId !== projectId) {
      throw new RecommendationServiceError(
        403,
        'PROJECT_MISMATCH',
        'Source task does not belong to this project.'
      );
    }
    if (organizationId && freshTask.organizationId && freshTask.organizationId !== organizationId) {
      throw new RecommendationServiceError(403, 'TENANT_MISMATCH', 'Tenant boundary violation on source task.');
    }

    if (isFulfilledCompleted(freshTask) || isTerminalResolution(freshTask)) {
      throw new RecommendationServiceError(
        409,
        'STALE_EVIDENCE',
        `Source task "${freshTask.title}" is already ${freshTask.resolution?.outcome || freshTask.status}.`
      );
    }

    const taskUpdates: Record<string, any> = { updatedAt: nowIso };
    const taskActivities: any[] = Array.isArray(freshTask.activityHistory)
      ? [...freshTask.activityHistory]
      : [];
    const notificationsToCreate: Array<{ ref: any; data: any }> = [];
    let appliedSummary = '';
    const appliedPayloadSnapshot: Record<string, any> = {};

    if (typedAction === 'assign_task') {
      const hasExistingOwner =
        Boolean(freshTask.assigneeId && String(freshTask.assigneeId).trim()) ||
        Boolean(freshTask.assigneeEmail && String(freshTask.assigneeEmail).trim());
      if (rec.type === 'assign_unassigned_commitment' && hasExistingOwner) {
        throw new RecommendationServiceError(
          409,
          'STALE_EVIDENCE',
          `Task "${freshTask.title}" is already assigned to ${freshTask.assigneeEmail || freshTask.assigneeId}.`
        );
      }

      const cleanEmail = String(payload.assigneeEmail).trim().toLowerCase();
      taskUpdates.assigneeEmail = cleanEmail;
      taskUpdates.assigneeName = preValidatedAssignee?.memberName || cleanEmail.split('@')[0];
      taskUpdates.assigneeId = preValidatedAssignee?.memberUid || '';
      taskActivities.push({
        id: crypto.randomUUID().slice(0, 8),
        action: 'reassigned',
        performedBy: actorName,
        timestamp: nowIso,
        details: `Assigned to ${taskUpdates.assigneeName} (${cleanEmail}) via recommendation ${rec.id}`,
      });
      appliedPayloadSnapshot.assigneeEmail = cleanEmail;
      appliedSummary = `Assigned task "${freshTask.title}" to ${cleanEmail}.`;
    } else if (typedAction === 'update_task_due_date') {
      if (!payload.dueDate || typeof payload.dueDate !== 'string' || !payload.dueDate.trim()) {
        throw new RecommendationServiceError(400, 'INVALID_DUE_DATE', 'A valid dueDate is required.');
      }
      const effectiveStart = payload.startDate !== undefined ? payload.startDate : freshTask.startDate;
      const dateCheck = validateTaskDates(effectiveStart, payload.dueDate);
      if (!dateCheck.valid || !dateCheck.normalizedDueDate) {
        throw new RecommendationServiceError(
          400,
          'INVALID_TASK_DATES',
          dateCheck.error || 'Invalid task dates.'
        );
      }
      if (dateCheck.normalizedDueDate === freshTask.dueDate && payload.startDate === undefined) {
        throw new RecommendationServiceError(
          409,
          'STALE_EVIDENCE',
          `Task "${freshTask.title}" already has dueDate set to ${freshTask.dueDate}.`
        );
      }
      if (payload.startDate !== undefined) {
        taskUpdates.startDate = dateCheck.normalizedStartDate || '';
        taskActivities.push({
          id: crypto.randomUUID().slice(0, 8),
          action: taskUpdates.startDate ? 'start_date_set' : 'start_date_cleared',
          performedBy: actorName,
          timestamp: nowIso,
          details: `Set start date to ${taskUpdates.startDate.slice(0, 10)} via recommendation ${rec.id}`,
        });
        appliedPayloadSnapshot.startDate = taskUpdates.startDate;
      }
      taskUpdates.dueDate = dateCheck.normalizedDueDate;
      taskActivities.push({
        id: crypto.randomUUID().slice(0, 8),
        action: 'due_date_set',
        performedBy: actorName,
        timestamp: nowIso,
        previousDueDate: freshTask.dueDate || null,
        newDueDate: dateCheck.normalizedDueDate,
        details: `Set due date to ${dateCheck.normalizedDueDate.slice(0, 10)} via recommendation ${rec.id}`,
      });
      appliedPayloadSnapshot.dueDate = dateCheck.normalizedDueDate;
      appliedSummary = `Updated due date for "${freshTask.title}" to ${dateCheck.normalizedDueDate.slice(0, 10)}.`;
    } else if (typedAction === 'update_task_priority') {
      if (freshTask.priority === payload.priority) {
        throw new RecommendationServiceError(
          409,
          'STALE_EVIDENCE',
          `Task "${freshTask.title}" already has priority "${payload.priority}".`
        );
      }
      taskUpdates.priority = payload.priority;
      taskActivities.push({
        id: crypto.randomUUID().slice(0, 8),
        action: 'priority_updated',
        performedBy: actorName,
        timestamp: nowIso,
        details: `Updated priority from ${freshTask.priority || 'medium'} to ${payload.priority} via recommendation ${rec.id}`,
      });
      appliedPayloadSnapshot.priority = payload.priority;
      appliedSummary = `Updated priority for "${freshTask.title}" to ${payload.priority}.`;
    } else if (typedAction === 'transition_task_status') {
      const targetStatus = payload.status as 'in_progress' | 'completed';
      if (freshTask.status === targetStatus) {
        throw new RecommendationServiceError(
          409,
          'STALE_EVIDENCE',
          `Task "${freshTask.title}" is already "${targetStatus}".`
        );
      }

      if (targetStatus === 'completed') {
        // Re-read prerequisites transactionally before allowing completion
        const prereqIds: string[] = Array.isArray(freshTask.prerequisiteTaskIds)
          ? freshTask.prerequisiteTaskIds.map((id: any) => String(id || '').trim()).filter(Boolean)
          : [];
        if (prereqIds.length > 0) {
          const prereqPairs = await Promise.all(
            prereqIds.map(async (pid) => {
              const [tSnap, pSnap] = await Promise.all([
                transaction.get(db.collection('tasks').doc(pid)),
                transaction.get(db.collection('projectTasks').doc(pid)),
              ]);
              return { pid, tSnap, pSnap };
            })
          );
          const blockingTitles: string[] = [];
          for (const { pid, tSnap, pSnap } of prereqPairs) {
            if (!tSnap.exists && !pSnap.exists) {
              blockingTitles.push(pid);
              continue;
            }
            const pt = (tSnap.exists ? tSnap.data() : pSnap.data()) || {};
            if (pt.projectId && pt.projectId !== projectId) {
              blockingTitles.push(pt.title || pid);
              continue;
            }
            if (!isFulfilledCompleted(pt)) {
              blockingTitles.push(pt.title || pid);
            }
          }
          if (blockingTitles.length > 0) {
            throw new RecommendationServiceError(
              409,
              'DEPENDENCY_BLOCKED',
              `Cannot complete task "${freshTask.title}" while blocking prerequisite(s) remain incomplete: ${blockingTitles.join(', ')}.`
            );
          }
        }

        // Prepare downstream prerequisite-completion notifications inside the same transaction
        const candidates = findDownstreamCandidates(
          freshTask.id,
          projectId,
          tasksQueryRes.docs,
          actor.uid,
          actor.email
        );
        for (const cand of candidates) {
          const candSnap = await transaction.get(db.collection('tasks').doc(cand.taskId));
          if (!candSnap.exists) continue;
          const freshCand = candSnap.data() || {};
          if (freshCand.projectId && freshCand.projectId !== projectId) continue;
          if (isTerminalTask(freshCand)) continue;

          const dedupKey = generatePrerequisiteCompletedDedupKey(
            projectId,
            cand.taskId,
            freshTask.id,
            cand.recipient.identifier
          );
          const notifRef = db.collection('notifications').doc(dedupKey);
          const existingNotif = await transaction.get(notifRef);
          if (existingNotif.exists) continue;

          const { title: notifTitle, message: notifMessage } = formatPrerequisiteCompletedMessage({
            prerequisiteTaskTitle: freshTask.title || 'Prerequisite Task',
            affectedTaskTitle: freshCand.title || cand.taskTitle,
            completedByUserName: actorName,
          });
          notificationsToCreate.push({
            ref: notifRef,
            data: {
              id: dedupKey,
              projectId,
              taskId: cand.taskId,
              recipientUserId: cand.recipient.recipientUserId || null,
              recipientEmail: cand.recipient.recipientEmail || null,
              userId: cand.recipient.recipientUserId || null,
              userEmail: cand.recipient.recipientEmail || null,
              type: 'PREREQUISITE_COMPLETED',
              title: notifTitle,
              message: notifMessage,
              metadata: {
                prerequisiteTaskId: freshTask.id,
                prerequisiteTaskTitle: freshTask.title || 'Prerequisite Task',
                affectedTaskId: cand.taskId,
                affectedTaskTitle: freshCand.title || cand.taskTitle,
                projectId,
                completedAt: nowIso,
                completedByUserId: actor.uid,
                completedByUserName: actorName,
                recipientIdentifier: cand.recipient.identifier,
              },
              isRead: false,
              createdAt: nowIso,
              updatedAt: nowIso,
              idempotencyKey: dedupKey,
            },
          });
        }
      }

      taskUpdates.status = targetStatus;
      taskActivities.push({
        id: crypto.randomUUID().slice(0, 8),
        action: `status_${targetStatus}`,
        performedBy: actorName,
        timestamp: nowIso,
        details: `Changed status to ${targetStatus.replace('_', ' ')} via recommendation ${rec.id}`,
      });
      appliedPayloadSnapshot.status = targetStatus;
      appliedSummary = `Transitioned task "${freshTask.title}" status to ${targetStatus}.`;
    }

    taskUpdates.activityHistory = taskActivities;
    const mergedTask: ProjectTask = { ...freshTask, ...taskUpdates, id: freshTask.id };

    const applyEntry: FollowUpRecommendationHistoryEntry = {
      id: crypto.randomUUID().slice(0, 8),
      action: 'applied',
      actorUid: actor.uid,
      actorName,
      actorEmail: actor.email || '',
      timestamp: nowIso,
      fromStatus: 'approved',
      toStatus: 'applied',
      details: `${actorName} applied recommendation via ${typedAction}: ${appliedSummary}`,
    };

    resultUpdatedTask = mergedTask;
    resultRecommendation = {
      ...rec,
      status: 'applied',
      updatedAt: nowIso,
      application: {
        appliedByUid: actor.uid,
        appliedByEmail: actor.email || '',
        appliedByName: actorName,
        appliedAt: nowIso,
        actionType: typedAction,
        targetTaskId: freshTask.id,
        createdFollowUpMeetingId: null,
        appliedPayload: appliedPayloadSnapshot,
        resultSummary: appliedSummary,
      },
      version: (rec.version || 1) + 1,
      history: [...(Array.isArray(rec.history) ? rec.history : []), applyEntry],
    };

    const actRef = db.collection('projectActivities').doc(`act_recap_${crypto.randomUUID().slice(0, 12)}`);

    // Perform ALL transaction writes strictly after ALL reads
    transaction.set(taskRef, mergedTask, { merge: true });
    transaction.set(recRef, resultRecommendation);
    transaction.set(actRef, {
      projectId,
      organizationId: organizationId || null,
      userId: actor.uid,
      userEmail: actor.email || '',
      userName: actorName,
      actionType: 'recommendation_applied',
      description: `${actorName} applied recommendation "${rec.title}": ${appliedSummary}`,
      recommendationId,
      taskId: freshTask.id,
      createdAt: nowIso,
    });
    for (const n of notificationsToCreate) {
      transaction.set(n.ref, n.data);
    }
  });

  return {
    recommendation: resultRecommendation,
    updatedTask: resultUpdatedTask,
    createdFollowUpMeeting: resultFollowUp,
  };
}

function sendErrorResponse(res: express.Response, err: any, fallbackMessage: string) {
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
    return res.status(err.statusCode).json({
      error: label,
      errorCode: err.errorCode,
      message: err.message,
    });
  }
  console.error('[Follow-up Recommendation Service Error]:', err);
  return res.status(500).json({ error: 'Internal Server Error', message: fallbackMessage });
}

async function authorizeRecommendationEndpoint(
  db: any,
  user: any,
  projectId: string,
  requiredPermission: 'VIEW' | 'EDIT_CONTENT',
  res: express.Response
): Promise<{ ok: true; projAccess: any } | { ok: false }> {
  if (!isValidSafeId(projectId)) {
    res.status(400).json({ error: 'Bad Request', message: 'Invalid project ID format.' });
    return { ok: false };
  }

  const projAccess = await resolveProjectAccess(db, user, projectId.trim(), {
    requiredPermission,
  });
  if (!projAccess.hasAccess) {
    if (projAccess.notFound) {
      res.status(404).json({ error: 'Not Found', message: 'Project not found.' });
    } else {
      res.status(403).json({
        error: 'Forbidden',
        message:
          requiredPermission === 'EDIT_CONTENT'
            ? 'Permission denied: Editor access required.'
            : 'Access denied to project recommendations.',
      });
    }
    return { ok: false };
  }

  if (requiredPermission === 'EDIT_CONTENT' && !projAccess.permissions?.canEditContent) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Permission denied: Editor access required.',
    });
    return { ok: false };
  }

  // Tenant isolation check
  const projectOrgId = projAccess.project?.organizationId || projAccess.project?.orgId || null;
  if (projectOrgId && user?.organizationId && projectOrgId !== user.organizationId) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Tenant mismatch: Access denied across organization boundaries.',
    });
    return { ok: false };
  }

  return { ok: true, projAccess };
}

/**
 * Registers project-scoped persistent follow-up recommendation routes with optional injected DB/auth
 * so both production Express and mock-DB integration tests run the exact same server code.
 */
export function registerFollowUpRecommendationRoutes(
  app: express.Express,
  customDb?: any,
  customAuthMiddleware?: any
): void {
  const activeDb = customDb || defaultDb;
  const activeAuth = customAuthMiddleware || requireAuth;

  // 1. GET /api/projects/:projectId/recommendations
  app.get(
    '/api/projects/:projectId/recommendations',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId } = req.params;
        const authResult = await authorizeRecommendationEndpoint(activeDb, req.user, projectId, 'VIEW', res);
        if (!authResult.ok) return;

        const orgId =
          authResult.projAccess.project?.organizationId ||
          authResult.projAccess.project?.orgId ||
          null;
        const result = await listPersistentRecommendations(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          type: typeof req.query.type === 'string' ? req.query.type : undefined,
          priority: typeof req.query.priority === 'string' ? req.query.priority : undefined,
          limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
          offset: req.query.offset !== undefined ? Number(req.query.offset) : undefined,
        });

        return res.json(result);
      } catch (err: any) {
        return sendErrorResponse(res, err, 'Failed to list recommendations.');
      }
    }
  );

  // 2. POST /api/projects/:projectId/recommendations/generate
  app.post(
    '/api/projects/:projectId/recommendations/generate',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId } = req.params;
        const authResult = await authorizeRecommendationEndpoint(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authResult.ok) return;

        const orgId =
          authResult.projAccess.project?.organizationId ||
          authResult.projAccess.project?.orgId ||
          null;
        const result = await generatePersistentRecommendations(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          actor: {
            uid: req.user.uid,
            email: req.user.email,
            name: req.user.displayName || req.user.name,
          },
          referenceNowMs:
            typeof req.body?.referenceNowMs === 'number' && !isNaN(req.body.referenceNowMs)
              ? req.body.referenceNowMs
              : undefined,
        });

        return res.json(result);
      } catch (err: any) {
        return sendErrorResponse(res, err, 'Failed to generate recommendations.');
      }
    }
  );

  // 3. POST /api/projects/:projectId/recommendations/:recommendationId/approve
  app.post(
    '/api/projects/:projectId/recommendations/:recommendationId/approve',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId, recommendationId } = req.params;
        const authResult = await authorizeRecommendationEndpoint(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authResult.ok) return;
        if (!isValidSafeId(recommendationId)) {
          return res.status(400).json({ error: 'Bad Request', message: 'Invalid recommendation ID format.' });
        }

        const orgId =
          authResult.projAccess.project?.organizationId ||
          authResult.projAccess.project?.orgId ||
          null;
        const recommendation = await approvePersistentRecommendation(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          recommendationId: recommendationId.trim(),
          actor: {
            uid: req.user.uid,
            email: req.user.email,
            name: req.user.displayName || req.user.name,
          },
          note: req.body?.note,
          expectedVersion: req.body?.expectedVersion,
        });

        return res.json({
          success: true,
          message: 'Recommendation approved (advisory only; apply requires an explicit apply action).',
          recommendation,
        });
      } catch (err: any) {
        return sendErrorResponse(res, err, 'Failed to approve recommendation.');
      }
    }
  );

  // 4. POST /api/projects/:projectId/recommendations/:recommendationId/dismiss
  app.post(
    '/api/projects/:projectId/recommendations/:recommendationId/dismiss',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId, recommendationId } = req.params;
        const authResult = await authorizeRecommendationEndpoint(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authResult.ok) return;
        if (!isValidSafeId(recommendationId)) {
          return res.status(400).json({ error: 'Bad Request', message: 'Invalid recommendation ID format.' });
        }

        const orgId =
          authResult.projAccess.project?.organizationId ||
          authResult.projAccess.project?.orgId ||
          null;
        const recommendation = await dismissPersistentRecommendation(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          recommendationId: recommendationId.trim(),
          actor: {
            uid: req.user.uid,
            email: req.user.email,
            name: req.user.displayName || req.user.name,
          },
          reason: req.body?.reason,
          expectedVersion: req.body?.expectedVersion,
        });

        return res.json({
          success: true,
          message: 'Recommendation dismissed.',
          recommendation,
        });
      } catch (err: any) {
        return sendErrorResponse(res, err, 'Failed to dismiss recommendation.');
      }
    }
  );

  // 5. POST /api/projects/:projectId/recommendations/:recommendationId/snooze
  app.post(
    '/api/projects/:projectId/recommendations/:recommendationId/snooze',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId, recommendationId } = req.params;
        const authResult = await authorizeRecommendationEndpoint(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authResult.ok) return;
        if (!isValidSafeId(recommendationId)) {
          return res.status(400).json({ error: 'Bad Request', message: 'Invalid recommendation ID format.' });
        }

        const orgId =
          authResult.projAccess.project?.organizationId ||
          authResult.projAccess.project?.orgId ||
          null;
        const recommendation = await snoozePersistentRecommendation(activeDb, {
          projectId: projectId.trim(),
          organizationId: orgId,
          recommendationId: recommendationId.trim(),
          actor: {
            uid: req.user.uid,
            email: req.user.email,
            name: req.user.displayName || req.user.name,
          },
          snoozedUntil: req.body?.snoozedUntil,
          reason: req.body?.reason,
          expectedVersion: req.body?.expectedVersion,
        });

        return res.json({
          success: true,
          message: `Recommendation snoozed until ${recommendation.snooze?.snoozedUntil}.`,
          recommendation,
        });
      } catch (err: any) {
        return sendErrorResponse(res, err, 'Failed to snooze recommendation.');
      }
    }
  );

  // 6. POST /api/projects/:projectId/recommendations/:recommendationId/apply
  app.post(
    '/api/projects/:projectId/recommendations/:recommendationId/apply',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId, recommendationId } = req.params;
        const authResult = await authorizeRecommendationEndpoint(
          activeDb,
          req.user,
          projectId,
          'EDIT_CONTENT',
          res
        );
        if (!authResult.ok) return;
        if (!isValidSafeId(recommendationId)) {
          return res.status(400).json({ error: 'Bad Request', message: 'Invalid recommendation ID format.' });
        }

        const orgId =
          authResult.projAccess.project?.organizationId ||
          authResult.projAccess.project?.orgId ||
          null;
        const result = await applyPersistentRecommendation(activeDb, {
          projectId: projectId.trim(),
          projectData: authResult.projAccess.project || {},
          organizationId: orgId,
          recommendationId: recommendationId.trim(),
          actor: {
            uid: req.user.uid,
            email: req.user.email,
            name: req.user.displayName || req.user.name,
          },
          payload: req.body || {},
        });

        return res.json({
          success: true,
          message: result.recommendation.application?.resultSummary || 'Recommendation applied.',
          recommendation: result.recommendation,
          ...(result.updatedTask ? { updatedTask: result.updatedTask } : {}),
          ...(result.createdFollowUpMeeting
            ? { createdFollowUpMeeting: result.createdFollowUpMeeting }
            : {}),
        });
      } catch (err: any) {
        return sendErrorResponse(res, err, 'Failed to apply recommendation.');
      }
    }
  );
}
