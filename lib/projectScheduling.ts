import { parseCalendarDate, dateToUtcDays } from './taskScheduling.ts';

export type ProjectDateInput = string | null | undefined;

export interface ParsedProjectDateResult {
  valid: boolean;
  /** `undefined` when omitted, `null` when explicitly cleared (`null` or `""`), or `YYYY-MM-DD` string */
  value?: string | null;
  error?: string;
}

export interface ProjectScheduleValidationResult {
  valid: boolean;
  /** `undefined` if omitted, `null` if cleared, or `YYYY-MM-DD` */
  startDate?: string | null;
  /** `undefined` if omitted, `null` if cleared, or `YYYY-MM-DD` */
  endDate?: string | null;
  error?: string;
}

const STRICT_CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Strictly validates a single project calendar date (`YYYY-MM-DD`).
 * Rejects timestamps, timezone offsets, non-strings, malformed formats, and impossible calendar dates (e.g. 2026-02-30).
 * Accepts `null` or `""` to represent explicit clearing.
 */
export function validateStrictProjectCalendarDate(
  raw: unknown,
  fieldName: 'startDate' | 'endDate'
): ParsedProjectDateResult {
  if (raw === undefined) {
    return { valid: true, value: undefined };
  }
  if (raw === null || raw === '') {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') {
    return {
      valid: false,
      error: `${fieldName} must be a YYYY-MM-DD calendar date string or null to clear.`
    };
  }

  const trimmed = raw.trim();
  if (trimmed === '') {
    return { valid: true, value: null };
  }

  if (!STRICT_CALENDAR_DATE_REGEX.test(trimmed)) {
    return {
      valid: false,
      error: `Invalid ${fieldName} format "${raw}". Expected strict YYYY-MM-DD calendar date without time or timezone.`
    };
  }

  const parsed = parseCalendarDate(trimmed);
  if (!parsed) {
    return {
      valid: false,
      error: `Invalid ${fieldName} calendar date "${trimmed}".`
    };
  }

  return { valid: true, value: trimmed };
}

/**
 * Validates optional project `startDate` and `endDate` (including effective range against existing stored dates)
 * and enforces `effectiveStartDate <= effectiveEndDate` using timezone-free UTC day comparison.
 */
export function validateProjectScheduleDates(params: {
  startDate?: unknown;
  endDate?: unknown;
  existingStartDate?: string | null;
  existingEndDate?: string | null;
}): ProjectScheduleValidationResult {
  const startRes = validateStrictProjectCalendarDate(params.startDate, 'startDate');
  if (!startRes.valid) {
    return { valid: false, error: startRes.error };
  }

  const endRes = validateStrictProjectCalendarDate(params.endDate, 'endDate');
  if (!endRes.valid) {
    return { valid: false, error: endRes.error };
  }

  const effectiveStart =
    startRes.value !== undefined ? startRes.value : (params.existingStartDate || null);
  const effectiveEnd =
    endRes.value !== undefined ? endRes.value : (params.existingEndDate || null);

  if (effectiveStart && effectiveEnd) {
    const pStart = parseCalendarDate(effectiveStart);
    const pEnd = parseCalendarDate(effectiveEnd);
    if (!pStart || !pEnd) {
      return { valid: false, error: 'Project schedule contains an invalid calendar date.' };
    }
    if (dateToUtcDays(pStart) > dateToUtcDays(pEnd)) {
      return {
        valid: false,
        error: `Project scheduling conflict: startDate (${effectiveStart}) cannot be after endDate (${effectiveEnd}).`
      };
    }
  }

  return {
    valid: true,
    startDate: startRes.value,
    endDate: endRes.value
  };
}

export type TaskProjectBoundaryStatus =
  | 'within_bounds'
  | 'starts_before_project'
  | 'ends_after_project'
  | 'outside_both'
  | 'no_project_bounds'
  | 'no_task_dates';

export interface TaskBoundaryDateFields {
  startDate?: string | null;
  dueDate?: string | null;
}

export interface ProjectBoundaryDateFields {
  startDate?: string | null;
  endDate?: string | null;
}

/**
 * Evaluates a task's calendar dates against optional project start and end boundaries.
 * Pure, non-mutating, and timezone-free via `parseCalendarDate` / `dateToUtcDays`.
 */
export function evaluateTaskProjectBoundary(
  task: TaskBoundaryDateFields | null | undefined,
  project: ProjectBoundaryDateFields | null | undefined
): TaskProjectBoundaryStatus {
  const taskStart = parseCalendarDate(task?.startDate);
  const taskDue = parseCalendarDate(task?.dueDate);

  if (!taskStart && !taskDue) {
    return 'no_task_dates';
  }

  const projStart = parseCalendarDate(project?.startDate);
  const projEnd = parseCalendarDate(project?.endDate);

  if (!projStart && !projEnd) {
    return 'no_project_bounds';
  }

  const startsBefore = Boolean(
    taskStart && projStart && dateToUtcDays(taskStart) < dateToUtcDays(projStart)
  );
  const endsAfter = Boolean(
    taskDue && projEnd && dateToUtcDays(taskDue) > dateToUtcDays(projEnd)
  );

  if (startsBefore && endsAfter) {
    return 'outside_both';
  }
  if (startsBefore) {
    return 'starts_before_project';
  }
  if (endsAfter) {
    return 'ends_after_project';
  }

  return 'within_bounds';
}
