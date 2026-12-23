/**
 * Shared Execution Intelligence Metric Helpers
 *
 * Canonical Definitions:
 * 1. Terminal non-fulfilled outcomes/statuses: `resolution.outcome` in `'superseded' | 'cancelled' | 'canceled'`
 *    or `status` in `'cancelled' | 'canceled'`.
 *    These indicate a commitment was replaced or abandoned rather than fulfilled.
 * 2. Fulfilled completed tasks: `status` is `'completed'` or legacy `'done'`, AND NOT superseded/cancelled.
 *    Includes continuity outcomes marked `'resolved'` (which transition status to `'completed'`)
 *    and regular completed tasks without terminal supersession/cancellation metadata.
 * 3. Active tasks: `status` is explicitly `'pending'` or `'in_progress'` only, AND NOT superseded/cancelled.
 *    Unknown and derived labels (such as `'blocked'`, `'overdue'`, `''`, or `undefined`)
 *    are not active persisted task statuses and are excluded from active counts.
 * 4. Active or fulfilled tasks (`activeOrFulfilledTasks`):
 *    `fulfilledCompletedTasks + activeTasks` (excludes terminal non-fulfilled commitments and unknown statuses).
 *    Used as the `completionRate` denominator so replaced, abandoned, or unrecognized entries
 *    neither falsely inflate completed counts nor artificially depress completion rate.
 * 5. Completion Rate Formula:
 *    `completionRate = activeOrFulfilledTasks > 0 ? Math.round((fulfilledCompletedTasks / activeOrFulfilledTasks) * 100) : 0`
 */

export interface MetricTaskLike {
  status?: string;
  dueDate?: string;
  startDate?: string;
  assigneeEmail?: string;
  resolution?: {
    outcome?: string;
  } | null;
}

export interface ExecutionMetricSummary {
  totalTasks: number;
  activeOrFulfilledTasks: number;
  fulfilledCompletedTasks: number;
  completedTasks: number;
  activeTasks: number;
  pendingTasks: number;
  inProgressTasks: number;
  supersededOrCancelledTasks: number;
  overdueTasks: number;
  dueSoonTasks: number;
  startingSoonTasks: number;
  unscheduledTasks: number;
  assignedTasks: number;
  unassignedTasks: number;
  completionRate: number;
  delayRate: number;
}

export const ACTIVE_TASK_STATUSES = new Set(['pending', 'in_progress']);
export const FULFILLED_COMPLETED_STATUSES = new Set(['completed', 'done']);
export const CANCELLED_TASK_STATUSES = new Set(['cancelled', 'canceled']);

export function normalizeTaskStatus(status: unknown): string {
  return typeof status === 'string' ? status.trim().toLowerCase() : '';
}

/**
 * Returns true if the task has a terminal non-fulfilled continuity resolution
 * ('superseded' or 'cancelled') or a cancelled task status ('cancelled' | 'canceled').
 */
export function isTerminalResolution(task?: MetricTaskLike | null): boolean {
  const outcome = typeof task?.resolution?.outcome === 'string'
    ? task.resolution.outcome.trim().toLowerCase()
    : '';
  if (outcome === 'superseded' || outcome === 'cancelled' || outcome === 'canceled') {
    return true;
  }
  return CANCELLED_TASK_STATUSES.has(normalizeTaskStatus(task?.status));
}

/**
 * Returns true if the task counts as a fulfilled completed deliverable
 * (`status` is `'completed'` or `'done'`, and not superseded/cancelled).
 */
export function isFulfilledCompleted(task?: MetricTaskLike | null): boolean {
  if (!task || isTerminalResolution(task)) return false;
  return FULFILLED_COMPLETED_STATUSES.has(normalizeTaskStatus(task.status));
}

/**
 * Returns true if the task is currently active (explicitly `'pending'` or `'in_progress'`,
 * and not superseded or cancelled). Unknown or derived labels (e.g. `'blocked'`, `'overdue'`)
 * are not treated as active persisted statuses.
 */
export function isActiveTask(task?: MetricTaskLike | null): boolean {
  if (!task || isTerminalResolution(task)) return false;
  return ACTIVE_TASK_STATUSES.has(normalizeTaskStatus(task.status));
}

/**
 * Returns true if the task is in any terminal state (fulfilled completed OR cancelled/superseded).
 */
export function isTerminalTask(task?: MetricTaskLike | null): boolean {
  return Boolean(task && (isFulfilledCompleted(task) || isTerminalResolution(task)));
}

/**
 * Returns true if the task is active and has a dueDate strictly prior to todayStartMs.
 */
export function isTaskOverdue(task: MetricTaskLike | null | undefined, todayStartMs: number): boolean {
  if (!isActiveTask(task) || !task?.dueDate) return false;
  const dueTime = new Date(task.dueDate).getTime();
  return !Number.isNaN(dueTime) && dueTime < todayStartMs;
}

/**
 * Returns true if the task is an active `pending` task whose startDate falls
 * within `[todayStartMs, windowEndMs]` (inclusive). Tasks already `in_progress`,
 * completed, or cancelled/superseded are excluded.
 */
export function isTaskStartingSoon(
  task: MetricTaskLike | null | undefined,
  todayStartMs: number,
  windowEndMs: number
): boolean {
  if (!isActiveTask(task) || normalizeTaskStatus(task?.status) !== 'pending' || !task?.startDate) {
    return false;
  }
  const startTime = new Date(task.startDate).getTime();
  return !Number.isNaN(startTime) && startTime >= todayStartMs && startTime <= windowEndMs;
}

export function getUtcTodayStartMs(nowInput: Date | number = new Date()): number {
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

/**
 * Computes consistent execution metrics for both server endpoints and UI views.
 */
export function computeExecutionMetrics(
  taskList: MetricTaskLike[],
  nowInput: Date | number = new Date()
): ExecutionMetricSummary {
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const todayStart = getUtcTodayStartMs(now);
  const threeDaysAhead = todayStart + 3 * 24 * 60 * 60 * 1000;

  const totalTasks = taskList.length;
  const fulfilledCompletedTasks = taskList.filter(isFulfilledCompleted).length;
  const activeTasksList = taskList.filter(isActiveTask);
  const activeTasks = activeTasksList.length;
  const pendingTasks = activeTasksList.filter(t => normalizeTaskStatus(t.status) === 'pending').length;
  const inProgressTasks = activeTasksList.filter(t => normalizeTaskStatus(t.status) === 'in_progress').length;
  const supersededOrCancelledTasks = taskList.filter(isTerminalResolution).length;
  const activeOrFulfilledTasks = fulfilledCompletedTasks + activeTasks;

  const overdueTasks = activeTasksList.filter(t => isTaskOverdue(t, todayStart)).length;

  const dueSoonTasks = activeTasksList.filter(t => {
    if (!t.dueDate) return false;
    const dueTime = new Date(t.dueDate).getTime();
    return !Number.isNaN(dueTime) && dueTime >= todayStart && dueTime <= threeDaysAhead;
  }).length;

  const startingSoonTasks = activeTasksList.filter(t => isTaskStartingSoon(t, todayStart, threeDaysAhead)).length;

  const unscheduledTasks = activeTasksList.filter(t => !t.startDate && !t.dueDate).length;

  const assignedTasks = taskList.filter(t => Boolean(t?.assigneeEmail)).length;
  const unassignedTasks = totalTasks - assignedTasks;

  const completionRate = activeOrFulfilledTasks > 0
    ? Math.round((fulfilledCompletedTasks / activeOrFulfilledTasks) * 100)
    : 0;
  const delayRate = activeOrFulfilledTasks > 0
    ? Math.round((overdueTasks / activeOrFulfilledTasks) * 100)
    : 0;

  return {
    totalTasks,
    activeOrFulfilledTasks,
    fulfilledCompletedTasks,
    completedTasks: fulfilledCompletedTasks,
    activeTasks,
    pendingTasks,
    inProgressTasks,
    supersededOrCancelledTasks,
    overdueTasks,
    dueSoonTasks,
    startingSoonTasks,
    unscheduledTasks,
    assignedTasks,
    unassignedTasks,
    completionRate,
    delayRate
  };
}

export interface LocalExecutionTaskLike {
  status?: string;
  dueDate?: string;
  startDate?: string;
  assignee?: string;
  assigneeEmail?: string;
  resolution?: {
    outcome?: string;
  } | null;
}

export interface LocalExecutionTrackerLike {
  totalTasks?: number;
  completedTasks?: number;
  pendingTasks?: number;
  overdueTasks?: number;
  tasks?: LocalExecutionTaskLike[];
}

/**
 * Computes canonical metrics for a detached/local ExecutionTracker object,
 * ensuring UI fallback mode uses identical definitions as authoritative tasks.
 *
 * Unknown/derived local statuses (e.g. `'blocked'`, `'unknown_status'`, `''`, `undefined`)
 * are preserved as-is rather than coerced to `'pending'`, so they do not inflate
 * `activeTasks`, `pendingTasks`, `overdueTasks`, or `completionRate`.
 */
export function computeLocalExecutionTrackerMetrics(
  tracker: LocalExecutionTrackerLike | null | undefined,
  nowInput: Date | number = new Date()
): ExecutionMetricSummary {
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const localTasks = Array.isArray(tracker?.tasks) ? tracker!.tasks! : [];

  if (localTasks.length > 0) {
    const yesterdayIso = new Date(getUtcTodayStartMs(now) - 24 * 60 * 60 * 1000).toISOString();
    const normalized: MetricTaskLike[] = localTasks.map(lt => {
      const s = normalizeTaskStatus(lt?.status);
      let canonicalStatus: string | undefined;
      let effectiveDueDate = lt?.dueDate;

      if (FULFILLED_COMPLETED_STATUSES.has(s)) {
        canonicalStatus = 'completed';
      } else if (CANCELLED_TASK_STATUSES.has(s)) {
        canonicalStatus = 'cancelled';
      } else if (s === 'in progress' || s === 'in_progress') {
        canonicalStatus = 'in_progress';
      } else if (s === 'pending') {
        canonicalStatus = 'pending';
      } else if (s === 'overdue') {
        canonicalStatus = 'pending';
        if (!effectiveDueDate) {
          effectiveDueDate = yesterdayIso;
        }
      } else {
        // Preserve unrecognized/derived statuses so computeExecutionMetrics() excludes them from active/fulfilled counts.
        canonicalStatus = lt?.status;
      }

      return {
        status: canonicalStatus,
        dueDate: effectiveDueDate,
        startDate: lt?.startDate,
        assigneeEmail: lt?.assigneeEmail || lt?.assignee,
        resolution: lt?.resolution || null
      };
    });

    return computeExecutionMetrics(normalized, now);
  }

  // Summary-only fallback when tracker.tasks array is empty
  const completedTasks = tracker?.completedTasks || 0;
  const activeTasks = tracker?.pendingTasks || 0;
  const overdueTasks = tracker?.overdueTasks || 0;
  const activeOrFulfilledTasks = completedTasks + activeTasks;
  const totalTasks = tracker?.totalTasks || activeOrFulfilledTasks;

  return {
    totalTasks,
    activeOrFulfilledTasks,
    fulfilledCompletedTasks: completedTasks,
    completedTasks,
    activeTasks,
    pendingTasks: Math.max(0, activeTasks),
    inProgressTasks: 0,
    supersededOrCancelledTasks: 0,
    overdueTasks,
    dueSoonTasks: 0,
    startingSoonTasks: 0,
    unscheduledTasks: 0,
    assignedTasks: 0,
    unassignedTasks: totalTasks,
    completionRate: activeOrFulfilledTasks > 0 ? Math.round((completedTasks / activeOrFulfilledTasks) * 100) : 0,
    delayRate: activeOrFulfilledTasks > 0 ? Math.round((overdueTasks / activeOrFulfilledTasks) * 100) : 0
  };
}

export interface EvaluateTasksRiskOptions {
  nowMs?: number;
  dueSoonWindowDays?: number;
  startSoonWindowDays?: number;
}

/**
 * Core Risk Analysis Engine: Evaluates active tasks, dependency graphs, and exceptions
 * using canonical UTC calendar-day boundaries (`getUtcTodayStartMs`) aligned with `computeExecutionMetrics`.
 */
export function evaluateProjectTasksRisk(
  tasks: any[],
  exceptions: any[] = [],
  options: EvaluateTasksRiskOptions = {}
): { metrics: any; risks: any[] } {
  const nowMs = options.nowMs ?? Date.now();
  const todayStartMs = getUtcTodayStartMs(nowMs);
  const dueSoonDays = options.dueSoonWindowDays || 3;
  const startSoonDays = options.startSoonWindowDays || 3;

  const dueSoonThresholdMs = todayStartMs + dueSoonDays * 24 * 60 * 60 * 1000;
  const startSoonThresholdMs = todayStartMs + startSoonDays * 24 * 60 * 60 * 1000;

  // Filter active vs fulfilled completed tasks using canonical metrics rules
  const activeTasks = tasks.filter(t => isActiveTask(t));
  const completedTasks = tasks.filter(t => isFulfilledCompleted(t));

  // Build task index maps
  const taskById = new Map<string, any>();
  tasks.forEach(t => {
    if (t && t.id) taskById.set(t.id, t);
  });

  const risks: any[] = [];
  const nowIso = new Date(nowMs).toISOString();

  let overdueCount = 0;
  let dueSoonCount = 0;
  let startingSoonCount = 0;
  let blockedCount = 0;
  let blockedByOverdueCount = 0;
  let downstreamRiskCount = 0;
  let unscheduledCount = 0;

  // Map active exceptions by taskId
  const activeExceptionsByTask = new Map<string, any[]>();
  exceptions.forEach(ex => {
    if (ex && ['open', 'acknowledged', 'in_progress'].includes(ex.status) && ex.taskId) {
      const list = activeExceptionsByTask.get(ex.taskId) || [];
      list.push(ex);
      activeExceptionsByTask.set(ex.taskId, list);
    }
  });

  activeTasks.forEach(task => {
    const taskExceptions = activeExceptionsByTask.get(task.id) || [];
    const exceptionIds = taskExceptions.map(e => e.id);

    // 1. Date Validation
    let parsedDueDateMs: number | null = null;
    let parsedStartDateMs: number | null = null;

    if (task.dueDate && typeof task.dueDate === 'string') {
      const d = new Date(task.dueDate).getTime();
      if (!isNaN(d)) parsedDueDateMs = d;
    }
    if (task.startDate && typeof task.startDate === 'string') {
      const s = new Date(task.startDate).getTime();
      if (!isNaN(s)) parsedStartDateMs = s;
    }

    // Check unscheduled tasks (missing either startDate or dueDate)
    if (parsedDueDateMs === null && parsedStartDateMs === null) {
      unscheduledCount++;
      risks.push({
        taskId: task.id,
        taskTitle: task.title,
        category: 'unscheduled_active_task',
        severity: 'low',
        reason: 'Missing schedule dates',
        details: `Active task has no start date or due date defined, reducing delivery visibility.`,
        assigneeEmail: task.assigneeEmail || null,
        associatedExceptionIds: exceptionIds,
        detectedAt: nowIso
      });
    }

    // 2. Overdue detection (UTC day boundary: strictly before todayStartMs)
    if (parsedDueDateMs !== null && parsedDueDateMs < todayStartMs) {
      overdueCount++;
      risks.push({
        taskId: task.id,
        taskTitle: task.title,
        category: 'overdue',
        severity: 'critical',
        reason: 'Task deadline has elapsed',
        details: `Task was due on ${task.dueDate} and remains in status "${task.status}".`,
        dueDate: task.dueDate,
        startDate: task.startDate || null,
        assigneeEmail: task.assigneeEmail || null,
        associatedExceptionIds: exceptionIds,
        detectedAt: nowIso
      });
    } else if (parsedDueDateMs !== null && parsedDueDateMs >= todayStartMs && parsedDueDateMs <= dueSoonThresholdMs) {
      // 3. Due soon detection (UTC day boundary: from todayStartMs through dueSoonThresholdMs)
      dueSoonCount++;
      const daysRemaining = Math.max(0, Math.ceil((parsedDueDateMs - todayStartMs) / (24 * 3600 * 1000)));
      risks.push({
        taskId: task.id,
        taskTitle: task.title,
        category: 'due_soon',
        severity: 'high',
        reason: `Task due within next ${dueSoonDays} days`,
        details: `Task is due on ${task.dueDate} (${daysRemaining} day(s) remaining).`,
        dueDate: task.dueDate,
        startDate: task.startDate || null,
        assigneeEmail: task.assigneeEmail || null,
        associatedExceptionIds: exceptionIds,
        detectedAt: nowIso
      });
    }

    // 4. Starting soon detection (UTC day boundary: from todayStartMs through startSoonThresholdMs, pending only)
    if (isTaskStartingSoon(task, todayStartMs, startSoonThresholdMs)) {
      startingSoonCount++;
      risks.push({
        taskId: task.id,
        taskTitle: task.title,
        category: 'starting_soon',
        severity: 'medium',
        reason: 'Task scheduled to start soon',
        details: `Task is scheduled to start on ${task.startDate}.`,
        dueDate: task.dueDate || null,
        startDate: task.startDate,
        assigneeEmail: task.assigneeEmail || null,
        associatedExceptionIds: exceptionIds,
        detectedAt: nowIso
      });
    }

    // 5. Dependency Analysis: Incomplete and Overdue Prerequisites
    const prereqIds: string[] = Array.isArray(task.prerequisiteTaskIds) ? task.prerequisiteTaskIds : [];
    if (prereqIds.length > 0) {
      const incompletePrereqs: any[] = [];
      const overduePrereqs: any[] = [];

      prereqIds.forEach(pid => {
        const prereq = taskById.get(pid);
        if (prereq && !isFulfilledCompleted(prereq)) {
          incompletePrereqs.push(prereq);
          if (prereq.dueDate) {
            const pd = new Date(prereq.dueDate).getTime();
            if (!isNaN(pd) && pd < todayStartMs) {
              overduePrereqs.push(prereq);
            }
          }
        }
      });

      if (incompletePrereqs.length > 0) {
        blockedCount++;
        const prereqTitles = incompletePrereqs.map(p => `"${p.title}"`).join(', ');

        if (overduePrereqs.length > 0) {
          blockedByOverdueCount++;
          risks.push({
            taskId: task.id,
            taskTitle: task.title,
            category: 'blocked_by_overdue_prerequisite',
            severity: 'critical',
            reason: 'Blocked by overdue prerequisite(s)',
            details: `Task depends on prerequisite(s) ${overduePrereqs.map(p => `"${p.title}" (Due: ${p.dueDate})`).join(', ')} which are already overdue.`,
            dueDate: task.dueDate || null,
            prerequisiteIds: prereqIds,
            prerequisiteTitles: incompletePrereqs.map(p => p.title),
            blockingTaskIds: overduePrereqs.map(p => p.id),
            associatedExceptionIds: exceptionIds,
            detectedAt: nowIso
          });
        } else {
          risks.push({
            taskId: task.id,
            taskTitle: task.title,
            category: 'blocked_by_prerequisite',
            severity: 'high',
            reason: 'Blocked by incomplete prerequisite(s)',
            details: `Task cannot proceed because prerequisite(s) ${prereqTitles} are incomplete.`,
            dueDate: task.dueDate || null,
            prerequisiteIds: prereqIds,
            prerequisiteTitles: incompletePrereqs.map(p => p.title),
            blockingTaskIds: incompletePrereqs.map(p => p.id),
            associatedExceptionIds: exceptionIds,
            detectedAt: nowIso
          });
        }

        // 6. Downstream Deadline Risk
        if (parsedDueDateMs !== null) {
          const hasImpendingDeadline = parsedDueDateMs <= dueSoonThresholdMs;
          const prereqLaterThanDue = incompletePrereqs.some(p => {
            if (!p.dueDate) return false;
            const pDue = new Date(p.dueDate).getTime();
            return !isNaN(pDue) && pDue >= parsedDueDateMs!;
          });

          if (hasImpendingDeadline || prereqLaterThanDue) {
            downstreamRiskCount++;
            risks.push({
              taskId: task.id,
              taskTitle: task.title,
              category: 'downstream_deadline_at_risk',
              severity: 'critical',
              reason: 'Downstream task deadline at risk',
              details: prereqLaterThanDue
                ? `Prerequisite deadline conflicts with downstream delivery date.`
                : `Downstream task is due soon (${task.dueDate}) but prerequisites remain incomplete.`,
              dueDate: task.dueDate,
              prerequisiteIds: prereqIds,
              prerequisiteTitles: incompletePrereqs.map(p => p.title),
              blockingTaskIds: incompletePrereqs.map(p => p.id),
              associatedExceptionIds: exceptionIds,
              detectedAt: nowIso
            });
          }
        }
      }
    }

    // 7. Unresolved Exceptions Indicator
    if (taskExceptions.length > 0) {
      const critOrHigh = taskExceptions.filter(e => ['critical', 'high'].includes(e.severity));
      if (critOrHigh.length > 0) {
        risks.push({
          taskId: task.id,
          taskTitle: task.title,
          category: 'unresolved_exception',
          severity: critOrHigh.some(e => e.severity === 'critical') ? 'critical' : 'high',
          reason: `Active ${critOrHigh[0].severity} exception reported`,
          details: `Task has ${critOrHigh.length} unresolved high/critical exception(s): ${critOrHigh.map(e => `"${e.title}"`).join(', ')}.`,
          dueDate: task.dueDate || null,
          associatedExceptionIds: exceptionIds,
          detectedAt: nowIso
        });
      }
    }
  });

  // Compute Health Score: 100 minus penalties
  let penalty = 0;
  penalty += overdueCount * 25;
  penalty += blockedByOverdueCount * 20;
  penalty += downstreamRiskCount * 15;
  penalty += dueSoonCount * 5;
  penalty += blockedCount * 5;
  const healthScore = Math.max(0, Math.min(100, 100 - penalty));

  const metrics = {
    totalActiveTasks: activeTasks.length,
    completedTasks: completedTasks.length,
    overdueTasksCount: overdueCount,
    dueSoonTasksCount: dueSoonCount,
    startingSoonTasksCount: startingSoonCount,
    blockedTasksCount: blockedCount,
    blockedByOverduePrereqCount: blockedByOverdueCount,
    downstreamRiskCount,
    activeExceptionsCount: exceptions.filter(e => ['open', 'acknowledged', 'in_progress'].includes(e.status)).length,
    unscheduledTasksCount: unscheduledCount,
    healthScore,
    evaluatedAt: nowIso
  };

  return { metrics, risks };
}

/**
 * Canonical mirror-consistency check between `tasks` and `projectTasks` documents.
 * Returns a human-readable divergence reason or null when consistent (or when one mirror is null).
 */
export function getCanonicalTaskMirrorDivergence(
  taskA: Record<string, any> | null | undefined,
  taskB: Record<string, any> | null | undefined,
  options?: { checkCreatedBy?: boolean }
): string | null {
  if (!taskA || !taskB) return null;

  if ((taskA.projectId || '') !== (taskB.projectId || '')) {
    return 'projectId mismatch between task mirrors';
  }
  if (options?.checkCreatedBy && (taskA.createdBy || '') !== (taskB.createdBy || '')) {
    return 'createdBy mismatch between task mirrors';
  }
  if (normalizeTaskStatus(taskA.status) !== normalizeTaskStatus(taskB.status)) {
    return 'status mismatch between task mirrors';
  }
  const outcomeA = String(taskA.resolution?.outcome || taskA.resolutionOutcome || '').trim().toLowerCase();
  const outcomeB = String(taskB.resolution?.outcome || taskB.resolutionOutcome || '').trim().toLowerCase();
  if (outcomeA !== outcomeB) {
    return 'resolution outcome mismatch between task mirrors';
  }
  if (isTerminalResolution(taskA) !== isTerminalResolution(taskB) || isTerminalTask(taskA) !== isTerminalTask(taskB)) {
    return 'terminal-state classification mismatch between task mirrors';
  }
  return null;
}

