import crypto from 'crypto';
import express from 'express';
import { db as defaultDb } from './firebaseAdmin.ts';
import { requireAuth, resolveProjectAccess, AuthenticatedRequest } from '../middleware/auth.ts';
import {
  EscalationHistoryEntry,
  EscalationPolicyConfig,
  EscalationRoutingRole,
  EscalationTier,
  NotificationRoutingOutcome,
  TaskNotificationRecord,
  TaskNotificationType,
} from '../types.ts';
import { evaluateFactualExecutionSignals, ExecutionSignal } from './executionSignals.ts';
import { evaluateExecutionRisks, ExecutionRisk } from './executionRisk.ts';
import { isActiveTask } from './executionMetrics.ts';
import { parseCalendarDate, formatCalendarDate, diffCalendarDays } from './taskScheduling.ts';
import {
  enqueueTaskNotification,
  isValidEmailAddress,
  normalizeEmail,
  TASK_NOTIFICATIONS_COLLECTION,
  verifyRecipientEligibility,
} from './taskNotificationService.ts';
import { maskEmailForLogs } from './emailService.ts';

export const NOTIFICATION_OUTCOMES_SUBCOLLECTION = 'notificationOutcomes';
export const MAX_ESCALATION_SCAN_DOCS = 500;

export const DEFAULT_ESCALATION_POLICY: EscalationPolicyConfig = {
  overdueDays: {
    tier1Reminder: 1,
    tier2Elevated: 5,
    tier3Critical: 14,
  },
  unassignedDays: {
    tier2Elevated: 3,
    tier3Critical: 7,
  },
  slippage: {
    tier2MinRevisions: 2,
    tier3MinRevisions: 3,
    tier3MinCumulativeDays: 30,
  },
  deferral: {
    tier2MinDeferrals: 2,
    tier3MinDeferrals: 3,
  },
  bottleneck: {
    tier2MinDownstream: 2,
    tier3MinDownstream: 4,
  },
};

export interface EscalationCandidateIntent {
  intentKey: string;
  taskId: string;
  taskTitle: string;
  dueDate: string | null;
  priority: string | null;
  status: string | null;
  notificationType: TaskNotificationType;
  escalationTier: EscalationTier | null;
  triggerCategory:
    | 'overdue_escalation'
    | 'unassigned_escalation'
    | 'blocked_dependency_routing'
    | 'slippage_escalation'
    | 'deferral_escalation'
    | 'bottleneck_escalation';
  reason: string;
  targetRoles: EscalationRoutingRole[];
  prerequisiteTaskId?: string | null;
  prerequisiteOwnerEmail?: string | null;
  downstreamAssigneeEmail?: string | null;
  sourceSignalIds: string[];
  sourceRiskIds: string[];
  versionKey: string;
}

export interface ProjectEscalationRunSummary {
  projectId: string;
  referenceDate: string;
  policy: EscalationPolicyConfig;
  intentsEvaluated: number;
  queuedCount: number;
  reusedCount: number;
  suppressedCount: number;
  permanentlyFailedCount: number;
  noEligibleRecipientCount: number;
  outcomes: NotificationRoutingOutcome[];
}

function resolveRefWindow(referenceDate?: Date | number | string): {
  refDateStr: string;
  refIso: string;
  refMs: number;
} {
  let refMs: number;
  let refDateStr: string;

  const toStr = (ms: number) => {
    const d = new Date(ms);
    return formatCalendarDate({
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
    });
  };

  if (referenceDate instanceof Date) {
    refMs = referenceDate.getTime();
    refDateStr = toStr(refMs);
  } else if (typeof referenceDate === 'number' && !isNaN(referenceDate)) {
    refMs = referenceDate;
    refDateStr = toStr(refMs);
  } else if (typeof referenceDate === 'string' && referenceDate.trim()) {
    const trimmed = referenceDate.trim();
    const cal = parseCalendarDate(trimmed);
    if (cal && trimmed.length === 10) {
      refDateStr = trimmed;
      refMs = Date.UTC(cal.year, cal.month - 1, cal.day, 23, 59, 59, 999);
    } else {
      const parsed = Date.parse(trimmed);
      refMs = isNaN(parsed) ? Date.now() : parsed;
      refDateStr = toStr(refMs);
    }
  } else {
    refMs = Date.now();
    refDateStr = toStr(refMs);
  }

  return {
    refDateStr,
    refIso: new Date(refMs).toISOString(),
    refMs,
  };
}

function mergePolicy(override?: Partial<EscalationPolicyConfig>): EscalationPolicyConfig {
  return {
    overdueDays: {
      ...DEFAULT_ESCALATION_POLICY.overdueDays,
      ...(override?.overdueDays || {}),
    },
    unassignedDays: {
      ...DEFAULT_ESCALATION_POLICY.unassignedDays,
      ...(override?.unassignedDays || {}),
    },
    slippage: {
      ...DEFAULT_ESCALATION_POLICY.slippage,
      ...(override?.slippage || {}),
    },
    deferral: {
      ...DEFAULT_ESCALATION_POLICY.deferral,
      ...(override?.deferral || {}),
    },
    bottleneck: {
      ...DEFAULT_ESCALATION_POLICY.bottleneck,
      ...(override?.bottleneck || {}),
    },
  };
}

/**
 * Deduplicates paired recording & meetingSession objects so the same meeting never triggers
 * double escalation events or double carryover triggers.
 */
function deduplicateMeetings(recordings: any[], meetingSessions: any[]): any[] {
  const byKey = new Map<string, any>();
  const combined = [...recordings, ...meetingSessions].filter((m) => m && m.id);
  combined.sort((a, b) => String(a.id).localeCompare(String(b.id)));

  for (const m of combined) {
    const recId = m.recordingId || (m.meetingSessionId ? m.id : null);
    const sessId = m.meetingSessionId || (m.recordingId ? m.id : null);
    const key = recId && sessId ? [recId, sessId].sort().join('::') : m.id;
    if (!byKey.has(key)) {
      byKey.set(key, m);
    }
  }
  return Array.from(byKey.values());
}

/**
 * Pure deterministic escalation & role-routing evaluator.
 * Produces zero database writes, zero notification records, and zero side effects.
 */
export function evaluateEscalationIntents(params: {
  projectId: string;
  tasks: any[];
  exceptions?: any[];
  recordings?: any[];
  meetingSessions?: any[];
  continuityResolutions?: any[];
  policy?: Partial<EscalationPolicyConfig>;
  referenceDate?: Date | number | string;
}): {
  referenceDate: string;
  evaluatedAt: string;
  policy: EscalationPolicyConfig;
  intents: EscalationCandidateIntent[];
} {
  const {
    projectId,
    tasks = [],
    exceptions = [],
    recordings = [],
    meetingSessions = [],
    continuityResolutions = [],
  } = params;
  const policy = mergePolicy(params.policy);
  const { refDateStr, refIso } = resolveRefWindow(params.referenceDate);

  const terminalResolutionTaskIds = new Set(
    continuityResolutions
      .filter((r: any) => r && (r.outcome === 'superseded' || r.outcome === 'cancelled') && (r.taskId || r.targetTaskId))
      .map((r: any) => r.taskId || r.targetTaskId)
  );

  const activeTasks = tasks.filter(
    (t) =>
      t &&
      t.id &&
      (!t.projectId || t.projectId === projectId) &&
      isActiveTask(t) &&
      t.status !== 'cancelled' &&
      t.status !== 'superseded' &&
      !terminalResolutionTaskIds.has(t.id)
  );
  const taskMap = new Map<string, any>();
  for (const t of activeTasks) {
    taskMap.set(t.id, t);
  }

  const dedupedMeetings = deduplicateMeetings(recordings, meetingSessions);

  const signalReport = evaluateFactualExecutionSignals({
    projectId,
    tasks: activeTasks,
    exceptions,
    meetings: dedupedMeetings,
    continuityResolutions,
    options: { referenceDate: refIso },
  });

  const riskReport = evaluateExecutionRisks(
    {
      projectId,
      tasks: activeTasks,
      exceptions,
      meetings: dedupedMeetings,
      continuityResolutions,
    },
    { referenceDate: refIso }
  );

  const signalsByTask = new Map<string, ExecutionSignal[]>();
  for (const s of signalReport.signals) {
    if (!s.sourceTaskId) continue;
    const list = signalsByTask.get(s.sourceTaskId) || [];
    list.push(s);
    signalsByTask.set(s.sourceTaskId, list);
  }

  const risksByTask = new Map<string, ExecutionRisk[]>();
  for (const r of riskReport.risks) {
    if (!r.sourceTaskId) continue;
    const list = risksByTask.get(r.sourceTaskId) || [];
    list.push(r);
    risksByTask.set(r.sourceTaskId, list);
  }

  const intents: EscalationCandidateIntent[] = [];

  for (const task of activeTasks) {
    const taskSignals = signalsByTask.get(task.id) || [];
    const taskRisks = risksByTask.get(task.id) || [];
    const assigneeEmail = normalizeEmail(task.assigneeEmail || '');
    const hasAssignee = Boolean(isValidEmailAddress(assigneeEmail));

    // 1. Overdue escalation (routes to assignee at tier 1; adds project_owner_admin at tier 2/3)
    const overdueSig = taskSignals.find((s) => s.signalType === 'overdue_task');
    if (overdueSig) {
      const daysOverdue = Number(overdueSig.details?.daysOverdue || 0);
      let tier: EscalationTier | null = null;
      if (daysOverdue >= policy.overdueDays.tier3Critical) {
        tier = 'tier_3_critical';
      } else if (daysOverdue >= policy.overdueDays.tier2Elevated) {
        tier = 'tier_2_elevated';
      } else if (daysOverdue >= policy.overdueDays.tier1Reminder) {
        tier = 'tier_1_reminder';
      }

      if (tier) {
        const targetRoles: EscalationRoutingRole[] =
          tier === 'tier_1_reminder'
            ? [hasAssignee ? 'assignee' : 'project_owner_admin']
            : hasAssignee
            ? ['assignee', 'project_owner_admin']
            : ['project_owner_admin'];

        intents.push({
          intentKey: `overdue_esc:${task.id}:${tier}`,
          taskId: task.id,
          taskTitle: task.title || 'Untitled Task',
          dueDate: overdueSig.dueDate || task.dueDate || null,
          priority: task.priority || null,
          status: task.status || 'pending',
          notificationType: tier === 'tier_1_reminder' && hasAssignee ? 'overdue_task' : 'risk_escalation',
          escalationTier: tier,
          triggerCategory: 'overdue_escalation',
          reason: `Task "${task.title}" is ${daysOverdue} calendar day(s) overdue (due ${overdueSig.details?.dueDate || task.dueDate}; threshold tier=${tier}).`,
          targetRoles,
          sourceSignalIds: [overdueSig.signalId],
          sourceRiskIds: taskRisks.map((r) => r.riskId).sort(),
          versionKey: `overdue_esc|${tier}|due:${overdueSig.details?.dueDate || ''}`,
        });
      }
    }

    // 2. Unassigned commitment escalation -> routes ONLY to eligible project owners/admins
    const unassignedSig = taskSignals.find((s) => s.signalType === 'unassigned_active_commitment');
    if (unassignedSig) {
      const createdDateRaw = task.createdAt || task.acceptedAt || null;
      let ageDays = 0;
      if (typeof createdDateRaw === 'string' && createdDateRaw.trim()) {
        const calStr = createdDateRaw.trim().slice(0, 10);
        const diff = diffCalendarDays(refDateStr, calStr);
        if (diff !== null && diff >= 0) ageDays = diff;
      }
      const isOverdueTask = Boolean(overdueSig);
      let tier: EscalationTier = 'tier_1_reminder';
      if (ageDays >= policy.unassignedDays.tier3Critical || (isOverdueTask && Number(overdueSig?.details?.daysOverdue || 0) >= policy.overdueDays.tier2Elevated)) {
        tier = 'tier_3_critical';
      } else if (ageDays >= policy.unassignedDays.tier2Elevated || isOverdueTask) {
        tier = 'tier_2_elevated';
      }

      intents.push({
        intentKey: `unassigned_esc:${task.id}:${tier}`,
        taskId: task.id,
        taskTitle: task.title || 'Untitled Task',
        dueDate: task.dueDate || null,
        priority: task.priority || null,
        status: task.status || 'pending',
        notificationType: 'risk_escalation',
        escalationTier: tier,
        triggerCategory: 'unassigned_escalation',
        reason: `Unassigned commitment "${task.title}" has remained without an owner for ${ageDays} day(s) (tier=${tier}).`,
        targetRoles: ['project_owner_admin'],
        sourceSignalIds: [unassignedSig.signalId],
        sourceRiskIds: taskRisks.map((r) => r.riskId).sort(),
        versionKey: `unassigned_esc|${tier}`,
      });
    }

    // 3. Repeated deadline slippage escalation -> only when genuine repeated slippage meets threshold
    const slippageRisk = taskRisks.find((r) => r.riskType === 'repeated_deadline_slippage');
    if (slippageRisk && slippageRisk.metrics?.isRepeated) {
      const revisions = Number(slippageRisk.metrics.revisionCount || 0);
      const cumDays = Number(slippageRisk.metrics.totalSlippageDays || 0);
      if (revisions >= policy.slippage.tier2MinRevisions) {
        const tier: EscalationTier =
          revisions >= policy.slippage.tier3MinRevisions || cumDays >= policy.slippage.tier3MinCumulativeDays
            ? 'tier_3_critical'
            : 'tier_2_elevated';
        intents.push({
          intentKey: `slippage_esc:${task.id}:${tier}`,
          taskId: task.id,
          taskTitle: task.title || 'Untitled Task',
          dueDate: task.dueDate || null,
          priority: task.priority || null,
          status: task.status || 'pending',
          notificationType: 'risk_escalation',
          escalationTier: tier,
          triggerCategory: 'slippage_escalation',
          reason: `Task "${task.title}" slipped ${revisions} time(s) (+${cumDays} cumulative day(s); tier=${tier}).`,
          targetRoles: hasAssignee ? ['assignee', 'project_owner_admin'] : ['project_owner_admin'],
          sourceSignalIds: [...(slippageRisk.signalIds || [])].sort(),
          sourceRiskIds: [slippageRisk.riskId],
          versionKey: `slippage_esc|${tier}`,
        });
      }
    }

    // 4. Repeated explicit deferral escalation (NEVER triggers from ordinary meeting revisits alone!)
    const deferralSig = taskSignals.find((s) => s.signalType === 'repeated_deferral');
    if (deferralSig) {
      const defCount = Number(deferralSig.details?.deferralCount || 0);
      if (defCount >= policy.deferral.tier2MinDeferrals) {
        const tier: EscalationTier =
          defCount >= policy.deferral.tier3MinDeferrals ? 'tier_3_critical' : 'tier_2_elevated';
        intents.push({
          intentKey: `deferral_esc:${task.id}:${tier}`,
          taskId: task.id,
          taskTitle: task.title || 'Untitled Task',
          dueDate: task.dueDate || null,
          priority: task.priority || null,
          status: task.status || 'pending',
          notificationType: 'risk_escalation',
          escalationTier: tier,
          triggerCategory: 'deferral_escalation',
          reason: `Commitment "${task.title}" has been explicitly deferred ${defCount} time(s) (tier=${tier}).`,
          targetRoles: hasAssignee ? ['assignee', 'project_owner_admin'] : ['project_owner_admin'],
          sourceSignalIds: [deferralSig.signalId],
          sourceRiskIds: taskRisks.map((r) => r.riskId).sort(),
          versionKey: `deferral_esc|${tier}`,
        });
      }
    }

    // 5. Blocked dependency routing -> prerequisite owner + downstream assignee
    const blockedSig = taskSignals.find((s) => s.signalType === 'blocked_dependency');
    if (blockedSig) {
      const blockerIds = [...(blockedSig.dependencies?.unresolvedPrerequisiteIds || [])].sort();
      for (const prereqId of blockerIds) {
        const prereqTask = taskMap.get(prereqId);
        const prereqOwnerEmail = prereqTask ? normalizeEmail(prereqTask.assigneeEmail || '') : '';
        const downstreamEmail = hasAssignee ? assigneeEmail : null;
        const targetRoles: EscalationRoutingRole[] = [];
        if (prereqOwnerEmail) targetRoles.push('prerequisite_owner');
        if (downstreamEmail) targetRoles.push('downstream_assignee');
        if (targetRoles.length === 0) targetRoles.push('project_owner_admin');

        intents.push({
          intentKey: `blocked_dep:${task.id}:${prereqId}`,
          taskId: task.id,
          taskTitle: task.title || 'Untitled Task',
          dueDate: task.dueDate || null,
          priority: task.priority || null,
          status: task.status || 'pending',
          notificationType: 'blocked_task',
          escalationTier: 'tier_1_reminder',
          triggerCategory: 'blocked_dependency_routing',
          reason: `Task "${task.title}" is blocked by incomplete prerequisite "${prereqTask?.title || prereqId}".`,
          targetRoles,
          prerequisiteTaskId: prereqId,
          prerequisiteOwnerEmail: isValidEmailAddress(prereqOwnerEmail) ? prereqOwnerEmail : null,
          downstreamAssigneeEmail: downstreamEmail,
          sourceSignalIds: [blockedSig.signalId],
          sourceRiskIds: taskRisks.map((r) => r.riskId).sort(),
          versionKey: `blocked_dep|${prereqId}`,
        });
      }
    }

    // 6. Critical dependency bottleneck escalation -> prerequisite owner + project owner/admin
    const bottleneckRisk = taskRisks.find((r) => r.riskType === 'dependency_bottleneck');
    if (bottleneckRisk) {
      const dsCount = Number(bottleneckRisk.metrics?.affectedDownstreamCount || 0);
      const hasCycle = Boolean(bottleneckRisk.metrics?.hasGraphCycle);
      const prereqOverdue = Boolean(bottleneckRisk.metrics?.prerequisiteOverdue);
      if (dsCount >= policy.bottleneck.tier2MinDownstream || hasCycle || prereqOverdue) {
        const tier: EscalationTier =
          dsCount >= policy.bottleneck.tier3MinDownstream || hasCycle || prereqOverdue
            ? 'tier_3_critical'
            : 'tier_2_elevated';
        intents.push({
          intentKey: `bottleneck_esc:${task.id}:${tier}`,
          taskId: task.id,
          taskTitle: task.title || 'Untitled Task',
          dueDate: task.dueDate || null,
          priority: task.priority || null,
          status: task.status || 'pending',
          notificationType: 'risk_escalation',
          escalationTier: tier,
          triggerCategory: 'bottleneck_escalation',
          reason: `Prerequisite bottleneck "${task.title}" blocks ${dsCount} active downstream task(s)${hasCycle ? ' (cycle)' : ''}${prereqOverdue ? ' while overdue' : ''} (tier=${tier}).`,
          targetRoles: hasAssignee ? ['assignee', 'project_owner_admin'] : ['project_owner_admin'],
          sourceSignalIds: [...(bottleneckRisk.signalIds || [])].sort(),
          sourceRiskIds: [bottleneckRisk.riskId],
          versionKey: `bottleneck_esc|${tier}`,
        });
      }
    }
  }

  intents.sort((a, b) => a.intentKey.localeCompare(b.intentKey));
  return {
    referenceDate: refDateStr,
    evaluatedAt: refIso,
    policy,
    intents,
  };
}

/**
 * Resolves project owners and administrators strictly from verified project/org role records
 * (never broadcasting to viewers or unrelated members).
 */
export async function resolveProjectManagementEmails(
  db: any,
  projectId: string
): Promise<Array<{ email: string; name?: string; role: string }>> {
  const candidates = new Map<string, { email: string; name?: string; role: string }>();
  const projectDoc = await db.collection('projects').doc(projectId).get();
  if (!projectDoc.exists) return [];

  const projectData = projectDoc.data() || {};
  const projectOrgId = projectData.organizationId || projectData.orgId || null;

  // 1. Designated project owner email (still verified individually later!)
  if (projectData.ownerEmail && isValidEmailAddress(projectData.ownerEmail)) {
    const email = normalizeEmail(projectData.ownerEmail);
    candidates.set(email, { email, name: projectData.ownerName, role: 'owner' });
  }

  // 2. Creator lookup by uid if ownerEmail absent
  if (projectData.userId && candidates.size === 0) {
    try {
      const uDoc = await db.collection('users').doc(projectData.userId).get();
      if (uDoc.exists && isValidEmailAddress(uDoc.data()?.email)) {
        const email = normalizeEmail(uDoc.data().email);
        candidates.set(email, { email, name: uDoc.data().displayName, role: 'owner' });
      }
    } catch {}
  }

  // 3. ProjectMembers collection entries with owner/admin role
  try {
    const pmSnap = await db
      .collection('projectMembers')
      .where('projectId', '==', projectId)
      .limit(MAX_ESCALATION_SCAN_DOCS)
      .get();
    for (const d of pmSnap.docs || []) {
      const md = d.data() || {};
      if (!isValidEmailAddress(md.email)) continue;
      const role = String(md.role || '').toLowerCase();
      if (!['owner', 'admin', 'project_manager'].includes(role)) continue;
      if (md.status && ['revoked', 'inactive', 'removed', 'suspended'].includes(String(md.status).toLowerCase())) {
        continue;
      }
      const email = normalizeEmail(md.email);
      if (!candidates.has(email)) {
        candidates.set(email, { email, name: md.displayName || md.name, role });
      }
    }
  } catch {}

  // 4. Embedded project.members array with owner/admin role (strictly excluding viewer/editor)
  if (Array.isArray(projectData.members)) {
    for (const m of projectData.members) {
      if (!m || typeof m !== 'object' || !isValidEmailAddress(m.email)) continue;
      const role = String(m.role || '').toLowerCase();
      if (!['owner', 'admin', 'project_manager'].includes(role)) continue;
      const email = normalizeEmail(m.email);
      if (!candidates.has(email)) {
        candidates.set(email, { email, name: m.displayName || m.name, role });
      }
    }
  }

  // 5. Fallback to org owner / org_admin ONLY if no project-level owners/admins found
  if (candidates.size === 0 && projectOrgId) {
    try {
      const orgDoc = await db.collection('organizations').doc(projectOrgId).get();
      if (orgDoc.exists) {
        const od = orgDoc.data() || {};
        if (od.ownerEmail && isValidEmailAddress(od.ownerEmail)) {
          const email = normalizeEmail(od.ownerEmail);
          candidates.set(email, { email, name: od.ownerName, role: 'org_owner' });
        }
      }
    } catch {}
  }

  return Array.from(candidates.values()).sort((a, b) => a.email.localeCompare(b.email));
}

async function persistRoutingOutcome(
  db: any,
  projectId: string,
  outcome: NotificationRoutingOutcome
): Promise<void> {
  try {
    const projRef = db.collection('projects').doc(projectId);
    if (projRef && typeof projRef.collection === 'function') {
      await projRef.collection(NOTIFICATION_OUTCOMES_SUBCOLLECTION).doc(outcome.id).set(outcome);
    }
  } catch {
    // Non-fatal on minimal mocks without nested subcollections
  }
}

/**
 * Evaluates escalation intents for a project and idempotently enqueues role-routed notifications
 * through existing taskNotificationService safeguards (zero email dispatch from this function).
 */
export async function processProjectNotificationEscalations(
  db: any,
  params: {
    projectId: string;
    organizationId?: string | null;
    projectName?: string;
    tasks?: any[];
    exceptions?: any[];
    recordings?: any[];
    meetingSessions?: any[];
    continuityResolutions?: any[];
    policy?: Partial<EscalationPolicyConfig>;
    referenceDate?: Date | number | string;
  }
): Promise<ProjectEscalationRunSummary> {
  const { projectId, organizationId } = params;

  const projectDoc = await db.collection('projects').doc(projectId).get();
  const projectData = projectDoc.exists ? projectDoc.data() || {} : {};
  const resolvedOrgId = organizationId ?? projectData.organizationId ?? projectData.orgId ?? null;
  const projectName = params.projectName || projectData.name || 'Project';

  const [tasksSnap, exceptionsSnap, recSnap, sessSnap, contSnap, existingNotifsSnap] = await Promise.all([
    params.tasks
      ? Promise.resolve(null)
      : db.collection('tasks').where('projectId', '==', projectId).limit(MAX_ESCALATION_SCAN_DOCS).get(),
    params.exceptions
      ? Promise.resolve(null)
      : db.collection('taskExceptions').where('projectId', '==', projectId).limit(MAX_ESCALATION_SCAN_DOCS).get(),
    params.recordings
      ? Promise.resolve(null)
      : db.collection('recordings').where('projectId', '==', projectId).limit(MAX_ESCALATION_SCAN_DOCS).get().catch(() => ({ docs: [] })),
    params.meetingSessions
      ? Promise.resolve(null)
      : db.collection('meetingSessions').where('projectId', '==', projectId).limit(MAX_ESCALATION_SCAN_DOCS).get().catch(() => ({ docs: [] })),
    params.continuityResolutions
      ? Promise.resolve(null)
      : db.collection('continuityResolutions').where('projectId', '==', projectId).limit(MAX_ESCALATION_SCAN_DOCS).get().catch(() => ({ docs: [] })),
    db.collection(TASK_NOTIFICATIONS_COLLECTION)
      .where('projectId', '==', projectId)
      .limit(MAX_ESCALATION_SCAN_DOCS)
      .get()
      .catch(() => ({ docs: [] })),
  ]);

  const tasks = params.tasks || (tasksSnap?.docs || []).map((d: any) => ({ id: d.id, ...d.data() }));
  const exceptions = params.exceptions || (exceptionsSnap?.docs || []).map((d: any) => ({ id: d.id, ...d.data() }));
  const recordings = params.recordings || (recSnap?.docs || []).map((d: any) => ({ id: d.id, ...d.data() }));
  const meetingSessions = params.meetingSessions || (sessSnap?.docs || []).map((d: any) => ({ id: d.id, ...d.data() }));
  const continuityResolutions = params.continuityResolutions || (contSnap?.docs || []).map((d: any) => ({ id: d.id, ...d.data() }));

  // Gather prior escalation history per taskId so tier upgrades record prior escalations cleanly
  const priorEscalationsByTask = new Map<string, EscalationHistoryEntry[]>();
  const seenPriorKeys = new Set<string>();
  for (const nd of existingNotifsSnap?.docs || []) {
    const rec = nd.data() as TaskNotificationRecord;
    if (rec?.taskId && rec.escalationTier) {
      const uniqKey = `${rec.taskId}|${rec.escalationTier}|${rec.createdAt}`;
      if (seenPriorKeys.has(uniqKey)) continue;
      seenPriorKeys.add(uniqKey);
      const list = priorEscalationsByTask.get(rec.taskId) || [];
      list.push({
        tier: rec.escalationTier,
        reason: rec.escalationReason || rec.payload?.details || '',
        timestamp: rec.createdAt,
        signalIds: rec.sourceSignalIds || [],
        riskIds: rec.sourceRiskIds || [],
      });
      priorEscalationsByTask.set(rec.taskId, list);
    }
  }

  const evalRes = evaluateEscalationIntents({
    projectId,
    tasks,
    exceptions,
    recordings,
    meetingSessions,
    continuityResolutions,
    policy: params.policy,
    referenceDate: params.referenceDate,
  });

  const ownerAdminCandidates = await resolveProjectManagementEmails(db, projectId);
  const taskById = new Map<string, any>();
  for (const t of tasks) {
    if (t?.id) taskById.set(t.id, t);
  }

  const summary: ProjectEscalationRunSummary = {
    projectId,
    referenceDate: evalRes.referenceDate,
    policy: evalRes.policy,
    intentsEvaluated: evalRes.intents.length,
    queuedCount: 0,
    reusedCount: 0,
    suppressedCount: 0,
    permanentlyFailedCount: 0,
    noEligibleRecipientCount: 0,
    outcomes: [],
  };

  // Prevent repeated identical blocker/escalation dispatches to the same email within one run
  const dispatchedEmailKeysInRun = new Set<string>();

  for (const intent of evalRes.intents) {
    const task = taskById.get(intent.taskId);
    const prevHistory = priorEscalationsByTask.get(intent.taskId) || [];

    // Resolve (email, role) pairs for this intent strictly by role
    const recipientTargets: Array<{ email: string; role: EscalationRoutingRole }> = [];

    for (const role of intent.targetRoles) {
      if (role === 'assignee') {
        const em = normalizeEmail(task?.assigneeEmail || '');
        if (em) recipientTargets.push({ email: em, role });
      } else if (role === 'prerequisite_owner' && intent.prerequisiteOwnerEmail) {
        recipientTargets.push({ email: intent.prerequisiteOwnerEmail, role });
      } else if (role === 'downstream_assignee' && intent.downstreamAssigneeEmail) {
        recipientTargets.push({ email: intent.downstreamAssigneeEmail, role });
      } else if (role === 'project_owner_admin') {
        for (const adminCand of ownerAdminCandidates) {
          recipientTargets.push({ email: adminCand.email, role });
        }
      }
    }

    let validDeliveredOrQueuedForIntent = 0;

    if (recipientTargets.length === 0) {
      const outcomeId = `out_${crypto
        .createHash('sha256')
        .update(`${projectId}|${intent.intentKey}|no_recipient`)
        .digest('hex')
        .slice(0, 18)}`;
      const outcome: NotificationRoutingOutcome = {
        id: outcomeId,
        projectId,
        organizationId: resolvedOrgId,
        taskId: intent.taskId,
        taskTitle: intent.taskTitle,
        notificationType: intent.notificationType,
        routingRole: intent.targetRoles[0] || 'project_owner_admin',
        escalationTier: intent.escalationTier,
        reason: intent.reason,
        recipientMasked: null,
        outcome: 'no_eligible_recipient',
        detail: 'No assigned user or eligible project owner/admin candidate existed for this notification.',
        sourceSignalIds: intent.sourceSignalIds,
        sourceRiskIds: intent.sourceRiskIds,
        previousEscalationHistory: prevHistory,
        evaluatedAt: evalRes.evaluatedAt,
        referenceDate: evalRes.referenceDate,
      };
      summary.noEligibleRecipientCount++;
      summary.outcomes.push(outcome);
      await persistRoutingOutcome(db, projectId, outcome);
      continue;
    }

    for (const target of recipientTargets) {
      const dedupTargetKey = `${intent.taskId}:${intent.triggerCategory}:${intent.prerequisiteTaskId || ''}:${target.email}`;
      if (dispatchedEmailKeysInRun.has(dedupTargetKey)) continue;
      dispatchedEmailKeysInRun.add(dedupTargetKey);

      const eligibility = await verifyRecipientEligibility(db, {
        recipientEmail: target.email,
        projectId,
        organizationId: resolvedOrgId,
        notificationType: intent.notificationType,
        isEscalation: intent.notificationType === 'risk_escalation',
      });

      const masked = maskEmailForLogs(target.email);

      if (!eligibility.isEligible) {
        const outcomeId = `out_${crypto
          .createHash('sha256')
          .update(`${projectId}|${intent.intentKey}|${target.email}|failed`)
          .digest('hex')
          .slice(0, 18)}`;
        const outcome: NotificationRoutingOutcome = {
          id: outcomeId,
          projectId,
          organizationId: resolvedOrgId,
          taskId: intent.taskId,
          taskTitle: intent.taskTitle,
          notificationType: intent.notificationType,
          routingRole: target.role,
          escalationTier: intent.escalationTier,
          reason: intent.reason,
          recipientMasked: masked,
          outcome: 'permanently_failed',
          detail: eligibility.reason || 'Recipient failed membership/account/tenant validation.',
          sourceSignalIds: intent.sourceSignalIds,
          sourceRiskIds: intent.sourceRiskIds,
          previousEscalationHistory: prevHistory,
          evaluatedAt: evalRes.evaluatedAt,
          referenceDate: evalRes.referenceDate,
        };
        summary.permanentlyFailedCount++;
        summary.outcomes.push(outcome);
        await persistRoutingOutcome(db, projectId, outcome);
        continue;
      }

      const enq = await enqueueTaskNotification(db, {
        taskId: intent.taskId,
        taskTitle: intent.taskTitle,
        projectId,
        projectName,
        organizationId: resolvedOrgId,
        recipientEmail: target.email,
        recipientName: eligibility.recipientName || target.email.split('@')[0],
        type: intent.notificationType,
        dueDate: intent.dueDate,
        priority: intent.priority,
        status: intent.status,
        exceptionId: intent.prerequisiteTaskId || null,
        exceptionTitle:
          intent.triggerCategory === 'blocked_dependency_routing'
            ? `Blocked by prerequisite ${intent.prerequisiteTaskId}`
            : `Execution Escalation (${intent.escalationTier})`,
        exceptionSeverity:
          intent.escalationTier === 'tier_3_critical' ? 'critical' : 'high',
        details: intent.reason,
        customEventVersion: intent.versionKey,
        escalationTier: intent.escalationTier,
        escalationReason: intent.reason,
        routingRole: target.role,
        sourceRiskIds: intent.sourceRiskIds,
        sourceSignalIds: intent.sourceSignalIds,
        escalationHistory: [
          ...prevHistory,
          ...(intent.escalationTier
            ? [
                {
                  tier: intent.escalationTier,
                  reason: intent.reason,
                  timestamp: evalRes.evaluatedAt,
                  signalIds: intent.sourceSignalIds,
                  riskIds: intent.sourceRiskIds,
                },
              ]
            : []),
        ],
        initialStatus: eligibility.suppressedByPreference ? 'suppressed' : 'pending',
        suppressionReason: eligibility.suppressionReason || null,
      });

      validDeliveredOrQueuedForIntent++;
      const statusOutcome: NotificationRoutingOutcome['outcome'] = eligibility.suppressedByPreference
        ? 'suppressed'
        : enq.isNew
        ? 'queued'
        : 'reused';

      if (statusOutcome === 'suppressed') summary.suppressedCount++;
      else if (statusOutcome === 'queued') summary.queuedCount++;
      else summary.reusedCount++;

      const outcome: NotificationRoutingOutcome = {
        id: `out_${crypto
          .createHash('sha256')
          .update(`${projectId}|${intent.intentKey}|${target.email}`)
          .digest('hex')
          .slice(0, 18)}`,
        projectId,
        organizationId: resolvedOrgId,
        taskId: intent.taskId,
        taskTitle: intent.taskTitle,
        notificationType: intent.notificationType,
        routingRole: target.role,
        escalationTier: intent.escalationTier,
        reason: intent.reason,
        recipientMasked: masked,
        recipientUid: eligibility.recipientUid || null,
        outcome: statusOutcome,
        detail: eligibility.suppressedByPreference
          ? eligibility.suppressionReason || 'Suppressed by preference.'
          : enq.isNew
          ? 'Enqueued notification reliably.'
          : 'Reused existing notification without duplicating.',
        notificationId: enq.deduplicationKey,
        sourceSignalIds: intent.sourceSignalIds,
        sourceRiskIds: intent.sourceRiskIds,
        previousEscalationHistory: prevHistory,
        evaluatedAt: evalRes.evaluatedAt,
        referenceDate: evalRes.referenceDate,
      };
      summary.outcomes.push(outcome);
      await persistRoutingOutcome(db, projectId, outcome);
    }

    // If all configured targets failed eligibility/account checks, also record no_eligible_recipient visibility
    if (validDeliveredOrQueuedForIntent === 0) {
      const noRecipOutcome: NotificationRoutingOutcome = {
        id: `out_${crypto
          .createHash('sha256')
          .update(`${projectId}|${intent.intentKey}|all_ineligible`)
          .digest('hex')
          .slice(0, 18)}`,
        projectId,
        organizationId: resolvedOrgId,
        taskId: intent.taskId,
        taskTitle: intent.taskTitle,
        notificationType: intent.notificationType,
        routingRole: intent.targetRoles[0] || 'project_owner_admin',
        escalationTier: intent.escalationTier,
        reason: intent.reason,
        recipientMasked: null,
        outcome: 'no_eligible_recipient',
        detail: 'All candidate recipients failed membership, tenant, or active-account validation.',
        sourceSignalIds: intent.sourceSignalIds,
        sourceRiskIds: intent.sourceRiskIds,
        previousEscalationHistory: prevHistory,
        evaluatedAt: evalRes.evaluatedAt,
        referenceDate: evalRes.referenceDate,
      };
      summary.noEligibleRecipientCount++;
      summary.outcomes.push(noRecipOutcome);
      await persistRoutingOutcome(db, projectId, noRecipOutcome);
    }
  }

  return summary;
}

/**
 * Registers project-scoped read-only API to inspect notification escalation outcomes
 * without exposing raw unmasked recipient emails to viewers.
 */
export function registerNotificationEscalationRoutes(
  app: express.Express,
  customDb?: any,
  customAuthMiddleware?: any
): void {
  const activeDb = customDb || defaultDb;
  const activeAuth = customAuthMiddleware || requireAuth;

  app.get(
    '/api/projects/:projectId/notifications/outcomes',
    activeAuth,
    async (req: AuthenticatedRequest, res: express.Response) => {
      try {
        const { projectId } = req.params;
        if (!projectId || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId.trim())) {
          return res.status(400).json({ error: 'Bad Request', message: 'Invalid project ID.' });
        }
        const cleanPid = projectId.trim();
        const projAccess = await resolveProjectAccess(activeDb, req.user, cleanPid, {
          requiredPermission: 'VIEW',
        });
        if (!projAccess.hasAccess) {
          if (projAccess.notFound) {
            return res.status(404).json({ error: 'Not Found', message: 'Project not found.' });
          }
          return res.status(403).json({ error: 'Forbidden', message: 'Access denied.' });
        }

        const projectOrgId = projAccess.project?.organizationId || projAccess.project?.orgId || null;
        if (projectOrgId && req.user?.organizationId && projectOrgId !== req.user.organizationId) {
          return res.status(403).json({ error: 'Forbidden', message: 'Tenant mismatch.' });
        }

        const projRef = activeDb.collection('projects').doc(cleanPid);
        let outcomes: NotificationRoutingOutcome[] = [];
        if (projRef && typeof projRef.collection === 'function') {
          const snap = await projRef
            .collection(NOTIFICATION_OUTCOMES_SUBCOLLECTION)
            .limit(100)
            .get();
          outcomes = (snap.docs || [])
            .map((d: any) => d.data() as NotificationRoutingOutcome)
            .filter((o: any) => !projectOrgId || !o.organizationId || o.organizationId === projectOrgId);
        }

        outcomes.sort((a, b) => Date.parse(b.evaluatedAt) - Date.parse(a.evaluatedAt));
        return res.json({
          success: true,
          projectId: cleanPid,
          count: outcomes.length,
          outcomes,
        });
      } catch (err: any) {
        console.error('[Notification Outcomes Error]:', err);
        return res.status(500).json({ error: 'Internal Server Error', message: 'Failed to retrieve notification outcomes.' });
      }
    }
  );
}
