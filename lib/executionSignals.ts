/**
 * Pure Factual Execution Signal Aggregator (Step 3.3B)
 *
 * Deterministic, side-effect-free signal detection operating strictly on existing
 * authoritative task, dependency, exception, activity, continuity, meeting, and
 * milestone/decision records.
 *
 * Scope invariants:
 * - Strictly factual signals only (no AI recommendations, risk escalation tiers,
 *   priority scoring, notifications, or database mutations).
 * - Preserves project and source provenance on every emitted signal.
 * - Excludes completed, superseded, and cancelled commitments from active signals.
 */

import { isActiveTask, isFulfilledCompleted, isTerminalResolution, normalizeTaskStatus } from './executionMetrics';
import { parseCalendarDate, formatCalendarDate, diffCalendarDays } from './taskScheduling';

export type FactualExecutionSignalType =
  | 'overdue_task'
  | 'approaching_deadline'
  | 'blocked_dependency'
  | 'repeated_deferral'
  | 'multi_meeting_carryover'
  | 'unassigned_active_commitment'
  | 'deadline_slippage'
  | 'missed_milestone';

export interface ExecutionSignalProvenance {
  sourceRecordingId?: string | null;
  sourceMeetingSessionId?: string | null;
  sourceDecisionId?: string | null;
  sourceActionItem?: string | null;
}

export interface ExecutionSignal {
  signalId: string;
  signalType: FactualExecutionSignalType;
  projectId: string;
  sourceEntityType: 'task' | 'milestone' | 'decision';
  sourceTaskId?: string;
  sourceMilestoneId?: string;
  sourceDecisionId?: string;
  title: string;
  provenance: ExecutionSignalProvenance;
  detectedAt: string;
  evidence: string;
  dueDate?: string | null;
  assignee?: {
    assigneeId?: string | null;
    assigneeEmail?: string | null;
    assigneeName?: string | null;
  };
  dependencies?: {
    prerequisiteTaskIds: string[];
    unresolvedPrerequisiteIds: string[];
    unresolvedPrerequisiteTitles: string[];
  };
  details: Record<string, any>;
}

export interface EvaluateExecutionSignalsOptions {
  referenceDate?: Date | number | string;
  approachingWindowDays?: number;
}

export interface EvaluateExecutionSignalsInput {
  projectId: string;
  tasks: any[];
  exceptions?: any[];
  meetings?: any[];
  continuityResolutions?: any[];
  milestones?: any[];
  decisions?: any[];
  options?: EvaluateExecutionSignalsOptions;
}

export interface ExecutionSignalReport {
  projectId: string;
  referenceDate: string; // YYYY-MM-DD (UTC)
  detectedAt: string;    // ISO 8601 UTC timestamp
  signals: ExecutionSignal[];
  summary: {
    totalSignals: number;
    byType: Record<FactualExecutionSignalType, number>;
  };
}

const ALL_SIGNAL_TYPES: FactualExecutionSignalType[] = [
  'overdue_task',
  'approaching_deadline',
  'blocked_dependency',
  'repeated_deferral',
  'multi_meeting_carryover',
  'unassigned_active_commitment',
  'deadline_slippage',
  'missed_milestone',
];

function resolveReferenceInstant(refInput?: Date | number | string): {
  refDate: Date;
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
    refDate,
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

function isValidEmail(email: any): boolean {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim().toLowerCase();
  if (!trimmed || trimmed === 'unassigned' || trimmed === 'none') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function extractCalendarDateStr(raw: any): string | null {
  if (typeof raw !== 'string') return null;
  const parsed = parseCalendarDate(raw.trim());
  return parsed ? formatCalendarDate(parsed) : null;
}

function buildCanonicalMeetingKeyMap(meetings: any[]): Map<string, string> {
  const pairMap = new Map<string, string>();
  for (const m of meetings || []) {
    if (!m || typeof m !== 'object') continue;
    const ids = [m.id, m.recordingId, m.meetingSessionId].filter(
      (v): v is string => typeof v === 'string' && v.trim().length > 0
    );
    if (ids.length <= 1) continue;
    const uniqueIds = Array.from(new Set(ids)).sort();
    const canonical = uniqueIds.join('::');
    for (const id of uniqueIds) {
      pairMap.set(id, canonical);
    }
  }
  return pairMap;
}

/**
 * Extracts explicit deferral events from a task's activityHistory and matching continuityResolutions.
 * Ordinary meeting revisits, unresolved outcomes, or comments are never counted as deferrals.
 */
function collectExplicitDeferralEvents(
  task: any,
  continuityResolutions: any[],
  meetingKeyMap: Map<string, string> = new Map()
): Array<{
  meetingId: string | null;
  timestamp: string | null;
  source: 'activity_history' | 'continuity_resolution';
  details?: string;
}> {
  const events: Array<{
    meetingId: string | null;
    timestamp: string | null;
    source: 'activity_history' | 'continuity_resolution';
    details?: string;
  }> = [];
  const seenKeys = new Set<string>();

  const resolveMeetingDedupId = (rec: any, extractedMeetingId: string | null): string | null => {
    const candidates = [
      extractedMeetingId,
      rec?.resolvedInMeetingId,
      rec?.meetingId,
      rec?.sourceMeetingId,
      rec?.recordingId,
      rec?.meetingSessionId,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (candidates.length === 0) return null;
    for (const c of candidates) {
      const mapped = meetingKeyMap.get(c);
      if (mapped) return mapped;
    }
    return candidates[0];
  };

  const activities = Array.isArray(task?.activityHistory) ? task.activityHistory : [];
  for (let i = 0; i < activities.length; i++) {
    const act = activities[i];
    if (!act || typeof act !== 'object') continue;
    const action = String(act.action || '').trim();
    const details = typeof act.details === 'string' ? act.details : '';

    const isExplicitDeferral =
      action === 'continuity_deferred' ||
      action === 'task_deferred' ||
      (action === 'continuity_outcome' &&
        (act.outcome === 'deferred' || /\bmarked as deferred\b/i.test(details)));

    if (!isExplicitDeferral) continue;

    let meetingId: string | null =
      act.meetingId || act.resolvedInMeetingId || act.sourceMeetingId || act.recordingId || act.meetingSessionId || null;
    if (!meetingId && details) {
      const m = details.match(/meeting context "([^"]+)"/i);
      if (m && m[1]) meetingId = m[1];
    }

    const canonicalMeetingId = resolveMeetingDedupId(act, meetingId);
    const dedupKey = canonicalMeetingId
      ? `meeting:${canonicalMeetingId}`
      : `idx:${i}:${act.timestamp || ''}`;

    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      events.push({
        meetingId,
        timestamp: act.timestamp || null,
        source: 'activity_history',
        details: details || undefined,
      });
    }
  }

  // Supplement from continuityResolutions only if distinct from already-counted activity events
  const taskId = task?.id;
  for (const res of continuityResolutions) {
    if (!res || res.outcome !== 'deferred') continue;
    const matchesTask =
      res.taskId === taskId ||
      (typeof res.itemId === 'string' && res.itemId === `task_${taskId}`);
    if (!matchesTask) continue;

    const meetingId =
      res.resolvedInMeetingId || res.meetingId || res.sourceMeetingId || res.recordingId || res.meetingSessionId || null;
    const canonicalMeetingId = resolveMeetingDedupId(res, meetingId);
    const dedupKey = canonicalMeetingId
      ? `meeting:${canonicalMeetingId}`
      : `res:${res.id || res.resolvedAt || ''}`;

    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      events.push({
        meetingId,
        timestamp: res.resolvedAt || null,
        source: 'continuity_resolution',
        details: res.notes || undefined,
      });
    }
  }

  return events;
}

/**
 * Extracts verified due-date push revisions from task activityHistory.
 * Distinguishes actual due-date pushes (newDue > prevDue) from:
 * - Unrelated schedule actions (start_date_set, start_date_cleared)
 * - Same-date schedule confirmations
 * - Setting a due date for the very first time (when no prior due date existed)
 * - Tightening a deadline to an earlier date
 */
function collectDueDateSlippagerevisions(task: any): Array<{
  previousDueDate: string;
  newDueDate: string;
  slippageDays: number;
  timestamp: string | null;
  action: string;
}> {
  const activities = Array.isArray(task?.activityHistory) ? [...task.activityHistory] : [];
  if (activities.length === 0) return [];

  // Preserve chronological order where timestamps exist, falling back to array index
  const indexed = activities.map((act, index) => ({
    act,
    index,
    timeMs: act?.timestamp ? Date.parse(act.timestamp) : NaN,
  }));
  indexed.sort((a, b) => {
    const aValid = !Number.isNaN(a.timeMs);
    const bValid = !Number.isNaN(b.timeMs);
    if (aValid && bValid && a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    return a.index - b.index;
  });

  const revisions: Array<{
    previousDueDate: string;
    newDueDate: string;
    slippageDays: number;
    timestamp: string | null;
    action: string;
  }> = [];

  let lastKnownDueDate: string | null = null;
  const seenActivityKeys = new Set<string>();

  for (const { act } of indexed) {
    if (!act || typeof act !== 'object') continue;
    const action = String(act.action || '').trim();

    // Ignore duplicate activity entries (e.g., retried writes with identical ID or exact signature)
    const actSignature = act.id
      ? `id:${act.id}`
      : `sig:${action}:${act.timestamp || ''}:${act.details || ''}:${act.previousDueDate || ''}:${act.newDueDate || act.dueDate || ''}`;
    if (seenActivityKeys.has(actSignature)) {
      continue;
    }
    seenActivityKeys.add(actSignature);

    // Explicitly ignore unrelated actions
    if (
      action === 'start_date_set' ||
      action === 'start_date_cleared' ||
      action === 'due_date_cleared' ||
      action === 'task_created'
    ) {
      continue;
    }

    const isDueRevisionAction =
      action === 'due_date_set' ||
      action === 'schedule_updated' ||
      action === 'schedule_propagated' ||
      action === 'reasoning_rescheduled';

    if (!isDueRevisionAction) continue;

    // 1. Check structured previousDueDate & newDueDate if logged
    const explicitPrev = extractCalendarDateStr(act.previousDueDate);
    const explicitNew = extractCalendarDateStr(act.newDueDate || act.dueDate);

    if (explicitPrev && explicitNew) {
      const diff = diffCalendarDays(explicitNew, explicitPrev);
      if (diff !== null && diff > 0) {
        revisions.push({
          previousDueDate: explicitPrev,
          newDueDate: explicitNew,
          slippageDays: diff,
          timestamp: act.timestamp || null,
          action,
        });
      }
      lastKnownDueDate = explicitNew;
      continue;
    }

    // 2. Extract target due date from server.ts activity details format
    let parsedNewDue: string | null = explicitNew;
    const details = typeof act.details === 'string' ? act.details : '';

    if (!parsedNewDue && details) {
      if (action === 'due_date_set') {
        const m = details.match(/Set due date to (\d{4}-\d{2}-\d{2})/i);
        if (m) parsedNewDue = extractCalendarDateStr(m[1]);
      } else if (action === 'schedule_updated' || action === 'schedule_propagated') {
        const m = details.match(/due:\s*(\d{4}-\d{2}-\d{2})/i);
        if (m) parsedNewDue = extractCalendarDateStr(m[1]);
      } else if (action === 'reasoning_rescheduled') {
        const m = details.match(/Agreed (?:due date|deadline):\s*(\d{4}-\d{2}-\d{2})/i);
        if (m) parsedNewDue = extractCalendarDateStr(m[1]);
      }
    }

    if (!parsedNewDue) continue;

    if (lastKnownDueDate !== null && parsedNewDue !== lastKnownDueDate) {
      const diff = diffCalendarDays(parsedNewDue, lastKnownDueDate);
      if (diff !== null && diff > 0) {
        revisions.push({
          previousDueDate: lastKnownDueDate,
          newDueDate: parsedNewDue,
          slippageDays: diff,
          timestamp: act.timestamp || null,
          action,
        });
      }
    }

    lastKnownDueDate = parsedNewDue;
  }

  return revisions;
}

interface NormalizedMeetingNode {
  id: string;
  canonicalKey: string;
  title: string;
  timeMs: number;
  isoDate: string;
  recordingId: string | null;
  meetingSessionId: string | null;
}

function buildNormalizedProjectMeetings(
  projectId: string,
  meetings: any[],
  refEndOfDayMs: number
): NormalizedMeetingNode[] {
  const byLogicalKey = new Map<string, NormalizedMeetingNode>();

  for (const m of meetings) {
    if (!m || !m.id) continue;

    // Project scope guard when meeting carries project metadata
    if (m.projectId !== undefined || Array.isArray(m.projectIds)) {
      const matchesPrimary = m.projectId === projectId;
      const matchesMulti = Array.isArray(m.projectIds) && m.projectIds.includes(projectId);
      if (!matchesPrimary && !matchesMulti) continue;
    }

    const rawTime = m.actualStartTime || m.scheduledStartTime || m.startTime || m.date || m.createdAt;
    if (!rawTime) continue;
    const timeMs = Date.parse(rawTime);
    if (Number.isNaN(timeMs) || timeMs > refEndOfDayMs) continue;

    const recId = m.recordingId || (m.meetingSessionId ? m.id : null);
    const sessId = m.meetingSessionId || (m.recordingId ? m.id : null);

    // Pair linked recording <-> session docs into one logical meeting occurrence
    let canonicalKey: string;
    if (recId && sessId) {
      canonicalKey = [recId, sessId].sort().join('::');
    } else {
      canonicalKey = m.id;
    }

    if (!byLogicalKey.has(canonicalKey)) {
      byLogicalKey.set(canonicalKey, {
        id: m.id,
        canonicalKey,
        title: m.title || m.fileName || 'Project Meeting',
        timeMs,
        isoDate: new Date(timeMs).toISOString(),
        recordingId: recId || m.id,
        meetingSessionId: sessId || null,
      });
    }
  }

  return Array.from(byLogicalKey.values()).sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Pure deterministic evaluator producing factual execution signals for a project.
 */
export function evaluateFactualExecutionSignals(
  input: EvaluateExecutionSignalsInput
): ExecutionSignalReport {
  const {
    projectId,
    tasks = [],
    meetings = [],
    continuityResolutions = [],
    milestones = [],
    decisions = [],
    options = {},
  } = input;

  const { refDateStr, refIso, refEndOfDayMs } = resolveReferenceInstant(options.referenceDate);
  const approachingWindowDays =
    typeof options.approachingWindowDays === 'number' && options.approachingWindowDays >= 0
      ? Math.floor(options.approachingWindowDays)
      : 3;

  const signals: ExecutionSignal[] = [];

  // Index project-scoped tasks cleanly
  const projectTasks = tasks.filter(
    t => t && t.id && (!t.projectId || t.projectId === projectId)
  );
  const taskMap = new Map<string, any>();
  for (const t of projectTasks) {
    taskMap.set(t.id, t);
  }

  // Normalized chronological meetings occurred at or before referenceDate
  const normalizedMeetings = buildNormalizedProjectMeetings(projectId, meetings, refEndOfDayMs);
  const canonicalMeetingKeyMap = buildCanonicalMeetingKeyMap(meetings);

  for (const task of projectTasks) {
    // Completed, superseded, and cancelled tasks are strictly excluded from active signals
    if (!isActiveTask(task)) continue;

    const provenance = buildTaskProvenance(task);
    const assignee = {
      assigneeId: task.assigneeId || null,
      assigneeEmail: task.assigneeEmail || null,
      assigneeName: task.assigneeName || null,
    };

    const dueDateStr = extractCalendarDateStr(task.dueDate);

    // 1. overdue_task & 2. approaching_deadline
    if (dueDateStr) {
      const daysOverdue = diffCalendarDays(refDateStr, dueDateStr);
      if (daysOverdue !== null && daysOverdue > 0) {
        signals.push({
          signalId: `overdue_task::task::${task.id}`,
          signalType: 'overdue_task',
          projectId,
          sourceEntityType: 'task',
          sourceTaskId: task.id,
          title: task.title || 'Untitled Task',
          provenance,
          detectedAt: refIso,
          evidence: `Task due date (${dueDateStr}) passed ${daysOverdue} calendar day(s) before ${refDateStr} while status remains "${task.status || 'pending'}".`,
          dueDate: task.dueDate,
          assignee,
          details: {
            daysOverdue,
            dueDate: dueDateStr,
            status: task.status || 'pending',
          },
        });
      } else {
        const daysRemaining = diffCalendarDays(dueDateStr, refDateStr);
        if (daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= approachingWindowDays) {
          signals.push({
            signalId: `approaching_deadline::task::${task.id}`,
            signalType: 'approaching_deadline',
            projectId,
            sourceEntityType: 'task',
            sourceTaskId: task.id,
            title: task.title || 'Untitled Task',
            provenance,
            detectedAt: refIso,
            evidence:
              daysRemaining === 0
                ? `Task is due today (${dueDateStr}) while status remains "${task.status || 'pending'}".`
                : `Task is due on ${dueDateStr} (${daysRemaining} calendar day(s) remaining within ${approachingWindowDays}-day window).`,
            dueDate: task.dueDate,
            assignee,
            details: {
              daysRemaining,
              windowDays: approachingWindowDays,
              dueDate: dueDateStr,
              status: task.status || 'pending',
            },
          });
        }
      }
    }

    // 3. blocked_dependency
    const prereqIds: string[] = Array.isArray(task.prerequisiteTaskIds)
      ? Array.from(new Set(task.prerequisiteTaskIds.filter((id: any) => typeof id === 'string' && id.trim())))
      : [];
    const unresolvedPrerequisiteIds: string[] = [];
    const unresolvedPrerequisiteTitles: string[] = [];

    for (const pid of prereqIds) {
      const prereqTask = taskMap.get(pid);
      if (prereqTask) {
        if (!isFulfilledCompleted(prereqTask)) {
          unresolvedPrerequisiteIds.push(pid);
          unresolvedPrerequisiteTitles.push(prereqTask.title || pid);
        }
      } else if (Array.isArray(task.blockingPrerequisites)) {
        const meta = task.blockingPrerequisites.find((bp: any) => bp && bp.id === pid);
        if (meta && !isFulfilledCompleted(meta)) {
          unresolvedPrerequisiteIds.push(pid);
          unresolvedPrerequisiteTitles.push(meta.title || pid);
        }
      }
    }

    if (unresolvedPrerequisiteIds.length > 0) {
      signals.push({
        signalId: `blocked_dependency::task::${task.id}`,
        signalType: 'blocked_dependency',
        projectId,
        sourceEntityType: 'task',
        sourceTaskId: task.id,
        title: task.title || 'Untitled Task',
        provenance,
        detectedAt: refIso,
        evidence: `Task has ${unresolvedPrerequisiteIds.length} unresolved prerequisite dependency(ies): ${unresolvedPrerequisiteTitles.join(', ')}.`,
        dueDate: task.dueDate || null,
        assignee,
        dependencies: {
          prerequisiteTaskIds: prereqIds,
          unresolvedPrerequisiteIds,
          unresolvedPrerequisiteTitles,
        },
        details: {
          unresolvedCount: unresolvedPrerequisiteIds.length,
          unresolvedPrerequisiteIds,
          unresolvedPrerequisiteTitles,
        },
      });
    }

    // 4. repeated_deferral
    const deferralEvents = collectExplicitDeferralEvents(task, continuityResolutions, canonicalMeetingKeyMap);
    if (deferralEvents.length >= 2) {
      signals.push({
        signalId: `repeated_deferral::task::${task.id}`,
        signalType: 'repeated_deferral',
        projectId,
        sourceEntityType: 'task',
        sourceTaskId: task.id,
        title: task.title || 'Untitled Task',
        provenance,
        detectedAt: refIso,
        evidence: `Task was explicitly deferred ${deferralEvents.length} times in continuity outcomes.`,
        dueDate: task.dueDate || null,
        assignee,
        details: {
          deferralCount: deferralEvents.length,
          deferralEvents,
        },
      });
    }

    // 5. multi_meeting_carryover (proven via actual meeting provenance and chronology)
    const isMeetingDerived = Boolean(
      task.sourceRecordingId ||
      task.sourceMeetingSessionId ||
      task.sourceType === 'meeting_decision' ||
      task.sourceType === 'meeting_action_item' ||
      task.sourceType === 'transcript_mention'
    );

    if (isMeetingDerived && normalizedMeetings.length >= 2) {
      const originMeeting = normalizedMeetings.find(
        m =>
          (task.sourceRecordingId &&
            (m.id === task.sourceRecordingId || m.recordingId === task.sourceRecordingId)) ||
          (task.sourceMeetingSessionId &&
            (m.id === task.sourceMeetingSessionId || m.meetingSessionId === task.sourceMeetingSessionId))
      );

      let originTimeMs: number | null = originMeeting ? originMeeting.timeMs : null;
      if (originTimeMs === null && task.createdAt) {
        const parsedCreated = Date.parse(task.createdAt);
        if (!Number.isNaN(parsedCreated)) originTimeMs = parsedCreated;
      }

      if (originTimeMs !== null) {
        const subsequentMeetings = normalizedMeetings.filter(m => {
          if (originMeeting && m.canonicalKey === originMeeting.canonicalKey) return false;
          if (task.sourceRecordingId && (m.id === task.sourceRecordingId || m.recordingId === task.sourceRecordingId)) return false;
          if (task.sourceMeetingSessionId && (m.id === task.sourceMeetingSessionId || m.meetingSessionId === task.sourceMeetingSessionId)) return false;
          return m.timeMs > originTimeMs! && m.timeMs <= refEndOfDayMs;
        });

        if (subsequentMeetings.length >= 2) {
          signals.push({
            signalId: `multi_meeting_carryover::task::${task.id}`,
            signalType: 'multi_meeting_carryover',
            projectId,
            sourceEntityType: 'task',
            sourceTaskId: task.id,
            title: task.title || 'Untitled Task',
            provenance,
            detectedAt: refIso,
            evidence: `Meeting-derived commitment remains active across ${subsequentMeetings.length} distinct subsequent project meetings.`,
            dueDate: task.dueDate || null,
            assignee,
            details: {
              originMeetingId: originMeeting?.id || task.sourceRecordingId || task.sourceMeetingSessionId || null,
              originTimestamp: new Date(originTimeMs).toISOString(),
              subsequentMeetingCount: subsequentMeetings.length,
              subsequentMeetingIds: subsequentMeetings.map(m => m.id),
            },
          });
        }
      }
    }

    // 6. unassigned_active_commitment
    const hasValidAssigneeId =
      typeof task.assigneeId === 'string' && task.assigneeId.trim().length > 0;
    const hasValidAssigneeEmail = isValidEmail(task.assigneeEmail);

    if (!hasValidAssigneeId && !hasValidAssigneeEmail) {
      signals.push({
        signalId: `unassigned_active_commitment::task::${task.id}`,
        signalType: 'unassigned_active_commitment',
        projectId,
        sourceEntityType: 'task',
        sourceTaskId: task.id,
        title: task.title || 'Untitled Task',
        provenance,
        detectedAt: refIso,
        evidence: 'Active commitment has neither a valid assigneeId nor a valid assigneeEmail.',
        dueDate: task.dueDate || null,
        assignee,
        details: {
          status: task.status || 'pending',
        },
      });
    }

    // 7. deadline_slippage
    const slippageRevisions = collectDueDateSlippagerevisions(task);
    if (slippageRevisions.length >= 1) {
      const firstRev = slippageRevisions[0];
      const latestRev = slippageRevisions[slippageRevisions.length - 1];
      const totalSlippageDays = diffCalendarDays(latestRev.newDueDate, firstRev.previousDueDate) || 0;

      signals.push({
        signalId: `deadline_slippage::task::${task.id}`,
        signalType: 'deadline_slippage',
        projectId,
        sourceEntityType: 'task',
        sourceTaskId: task.id,
        title: task.title || 'Untitled Task',
        provenance,
        detectedAt: refIso,
        evidence: `Task due date was pushed back ${slippageRevisions.length} time(s) from ${firstRev.previousDueDate} to ${latestRev.newDueDate} (+${totalSlippageDays} day(s)).`,
        dueDate: task.dueDate || latestRev.newDueDate,
        assignee,
        details: {
          revisionCount: slippageRevisions.length,
          previousDueDate: firstRev.previousDueDate,
          updatedDueDate: latestRev.newDueDate,
          totalSlippageDays,
          revisions: slippageRevisions,
        },
      });
    }
  }

  // 8. missed_milestone (strictly when milestone or decision carries an explicit verifiable target date)
  for (const ms of milestones) {
    if (!ms || !ms.id) continue;
    if (ms.projectId && ms.projectId !== projectId) continue;
    const msStatus = normalizeTaskStatus(ms.status);
    if (isFulfilledCompleted(ms) || isTerminalResolution(ms) || msStatus === 'superseded' || msStatus === 'resolved') continue;

    const targetDateStr = extractCalendarDateStr(ms.dueDate || ms.targetDate);
    if (!targetDateStr) continue; // Do not invent or infer missing target dates

    const daysOverdue = diffCalendarDays(refDateStr, targetDateStr);
    if (daysOverdue !== null && daysOverdue > 0) {
      signals.push({
        signalId: `missed_milestone::milestone::${ms.id}`,
        signalType: 'missed_milestone',
        projectId,
        sourceEntityType: 'milestone',
        sourceMilestoneId: ms.id,
        title: ms.title || 'Untitled Milestone',
        provenance: {
          sourceRecordingId: ms.sourceRecordingId || null,
          sourceMeetingSessionId: ms.sourceMeetingSessionId || null,
        },
        detectedAt: refIso,
        evidence: `Milestone target date (${targetDateStr}) passed ${daysOverdue} calendar day(s) before ${refDateStr} while status remains "${ms.status || 'pending'}".`,
        dueDate: ms.dueDate || ms.targetDate,
        details: {
          targetDate: targetDateStr,
          daysOverdue,
          status: ms.status || 'pending',
        },
      });
    }
  }

  for (const dec of decisions) {
    if (!dec || !dec.id) continue;
    if (dec.projectId && dec.projectId !== projectId) continue;
    const decStatus = normalizeTaskStatus(dec.status);
    if (isFulfilledCompleted(dec) || isTerminalResolution(dec) || decStatus === 'resolved' || decStatus === 'superseded') continue;

    // Only trigger when the decision itself has an explicit verifiable targetDate or dueDate
    const targetDateStr = extractCalendarDateStr(dec.targetDate || dec.dueDate);
    if (!targetDateStr) continue;

    const daysOverdue = diffCalendarDays(refDateStr, targetDateStr);
    if (daysOverdue !== null && daysOverdue > 0) {
      signals.push({
        signalId: `missed_milestone::decision::${dec.id}`,
        signalType: 'missed_milestone',
        projectId,
        sourceEntityType: 'decision',
        sourceDecisionId: dec.id,
        title: dec.title || dec.decisionText || 'Decision Target Date Missed',
        provenance: {
          sourceRecordingId: dec.sourceRecordingId || dec.recordingId || null,
          sourceMeetingSessionId: dec.sourceMeetingSessionId || dec.meetingSessionId || null,
          sourceDecisionId: dec.id,
        },
        detectedAt: refIso,
        evidence: `Decision target date (${targetDateStr}) passed ${daysOverdue} calendar day(s) before ${refDateStr}.`,
        dueDate: dec.targetDate || dec.dueDate,
        details: {
          targetDate: targetDateStr,
          daysOverdue,
          status: decStatus || 'open',
        },
      });
    }
  }

  // Sort deterministically so identical input always yields identical signal ordering
  signals.sort((a, b) => a.signalId.localeCompare(b.signalId));

  const byType = {} as Record<FactualExecutionSignalType, number>;
  for (const st of ALL_SIGNAL_TYPES) {
    byType[st] = 0;
  }
  for (const sig of signals) {
    byType[sig.signalType] = (byType[sig.signalType] || 0) + 1;
  }

  return {
    projectId,
    referenceDate: refDateStr,
    detectedAt: refIso,
    signals,
    summary: {
      totalSignals: signals.length,
      byType,
    },
  };
}
