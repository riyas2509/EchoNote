import {
  normalizeEmail,
  normalizeOrgRole,
  validateOrgMemberStatus,
  validateProjectMemberStatus,
} from '../middleware/auth.ts';
import { dateToUtcDays, parseCalendarDate } from './taskScheduling.ts';

export const MAX_TASK_TITLE_LENGTH = 300;
export const MAX_TASK_DESCRIPTION_LENGTH = 5000;
export const MAX_TASK_SUBTASKS = 50;

const ELIGIBLE_RAW_ORG_ASSIGNEE_ROLES = new Set([
  'owner',
  'super_admin',
  'org_admin',
  'admin',
  'team_manager',
  'team_lead',
  'manager',
  'member',
]);
const ELIGIBLE_CANONICAL_ORG_ASSIGNEE_ROLES = new Set([
  'owner',
  'org_admin',
  'team_manager',
  'member',
]);

/**
 * Verifies that an assignee email belongs to an eligible project owner, project member,
 * or active organization member before assigning a task, preserving authoritative UID.
 */
export async function verifyEligibleAssignee(
  firestoreDb: any,
  projectId: string,
  projectData: any,
  assigneeEmail?: string,
  transaction?: any
): Promise<{ eligible: boolean; memberName?: string; memberUid?: string; message?: string }> {
  if (!assigneeEmail || typeof assigneeEmail !== 'string' || !assigneeEmail.trim()) {
    return { eligible: true, memberName: 'Unassigned', memberUid: '' };
  }
  const cleanEmail = normalizeEmail(assigneeEmail);
  if (!cleanEmail) {
    return { eligible: true, memberName: 'Unassigned', memberUid: '' };
  }

  const runGet = (refOrQuery: any) => (transaction ? transaction.get(refOrQuery) : refOrQuery.get());

  // Check authoritative project owner before evaluating potentially stale membership records
  const normalizedOwnerEmail = normalizeEmail(projectData?.ownerEmail);
  if (normalizedOwnerEmail && normalizedOwnerEmail === cleanEmail) {
    return {
      eligible: true,
      memberName: projectData.ownerName || cleanEmail.split('@')[0],
      memberUid: projectData.ownerId || projectData.userId || '',
    };
  }

  // Check projectMembers collection by projectId and match emails case-insensitively
  let membersSnap: any;
  try {
    membersSnap = await runGet(
      firestoreDb.collection('projectMembers').where('projectId', '==', projectId)
    );
  } catch (err) {
    console.warn('[verifyEligibleAssignee] projectMembers lookup failed (failing closed):', err);
    return {
      eligible: false,
      message: `Unable to verify project membership for "${cleanEmail}".`,
    };
  }

  const matchingDocs = (membersSnap?.docs || []).filter((d: any) => {
    const data = d.data();
    const docProjectId = data?.projectId;
    if (docProjectId !== undefined && docProjectId !== projectId) return false;
    return normalizeEmail(data?.email) === cleanEmail;
  });

  if (matchingDocs.length > 0) {
    const activeDoc = matchingDocs.find((d: any) => validateProjectMemberStatus(d.data()).valid);
    if (activeDoc) {
      const mData = activeDoc.data();
      return {
        eligible: true,
        memberName: mData.displayName || mData.name || cleanEmail.split('@')[0],
        memberUid: mData.userId || mData.uid || '',
      };
    }
    return {
      eligible: false,
      message: `Assignee "${cleanEmail}" does not have an active project membership.`,
    };
  }

  // Check embedded projectData.members array
  if (Array.isArray(projectData?.members)) {
    const matchedEmbedded = projectData.members.filter(
      (m: any) => normalizeEmail(m?.email) === cleanEmail
    );
    if (matchedEmbedded.length > 0) {
      const activeEmbedded = matchedEmbedded.find((m: any) => validateProjectMemberStatus(m).valid);
      if (activeEmbedded) {
        return {
          eligible: true,
          memberName: activeEmbedded.displayName || activeEmbedded.name || cleanEmail.split('@')[0],
          memberUid: activeEmbedded.uid || activeEmbedded.userId || '',
        };
      }
      return {
        eligible: false,
        message: `Assignee "${cleanEmail}" does not have an active project membership.`,
      };
    }
  }

  // If project is in an org, fall back to authoritative organization owner or active orgMembers
  // read directly through the active transaction (never non-transactional checkOrgAccess or users fallback).
  const orgId = projectData?.organizationId || projectData?.orgId;
  if (orgId) {
    try {
      const orgSnap = await runGet(firestoreDb.collection('organizations').doc(orgId));
      if (orgSnap?.exists) {
        const orgData = orgSnap.data() || {};
        if (normalizeEmail(orgData.ownerEmail) === cleanEmail) {
          return {
            eligible: true,
            memberName: orgData.ownerName || cleanEmail.split('@')[0],
            memberUid: orgData.ownerId || orgData.userId || '',
          };
        }
      }

      const orgMembersSnap = await runGet(
        firestoreDb.collection('orgMembers').where('orgId', '==', orgId)
      );
      const matchingOrgDocs = (orgMembersSnap?.docs || []).filter((d: any) => {
        const data = d.data();
        return data?.orgId === orgId && normalizeEmail(data?.email) === cleanEmail;
      });

      if (matchingOrgDocs.length > 0) {
        const eligibleOrgDocs = matchingOrgDocs.filter((d: any) => {
          const data = d.data();
          if (!validateOrgMemberStatus(data).valid) return false;
          const rawRole = typeof data?.role === 'string' ? data.role.trim().toLowerCase() : '';
          if (!ELIGIBLE_RAW_ORG_ASSIGNEE_ROLES.has(rawRole)) return false;
          return ELIGIBLE_CANONICAL_ORG_ASSIGNEE_ROLES.has(normalizeOrgRole(rawRole));
        });

        if (eligibleOrgDocs.length === 0) {
          return {
            eligible: false,
            message: `Assignee "${cleanEmail}" does not have an active, eligible organization membership.`,
          };
        }

        const resolvedUids = new Set<string>(
          eligibleOrgDocs
            .map((d: any) => String(d.data()?.userId || d.data()?.uid || '').trim())
            .filter(Boolean)
        );
        if (resolvedUids.size > 1) {
          return {
            eligible: false,
            message: `Assignee "${cleanEmail}" has ambiguous organization membership records.`,
          };
        }

        const chosenData = eligibleOrgDocs[0].data();
        return {
          eligible: true,
          memberName: chosenData.displayName || chosenData.name || cleanEmail.split('@')[0],
          memberUid: chosenData.userId || chosenData.uid || '',
        };
      }
    } catch (err) {
      console.warn('[verifyEligibleAssignee] orgMembers lookup failed (failing closed):', err);
      return {
        eligible: false,
        message: `Unable to verify organization membership for "${cleanEmail}".`,
      };
    }
  }

  return {
    eligible: false,
    message: `Assignee "${cleanEmail}" is not an active member of this project or organization.`,
  };
}

/**
 * Validates and normalizes optional task startDate and dueDate strings using strict
 * calendar-date parsing (`parseCalendarDate`), enforcing startDate <= dueDate.
 */
export function validateTaskDates(
  startDate?: any,
  dueDate?: any
): { valid: boolean; normalizedStartDate?: string; normalizedDueDate?: string; error?: string } {
  let cleanStart: string | undefined = undefined;
  let cleanDue: string | undefined = undefined;
  let parsedStartParts: { year: number; month: number; day: number } | null = null;
  let parsedDueParts: { year: number; month: number; day: number } | null = null;

  // Validate startDate if provided and non-empty
  if (startDate !== undefined && startDate !== null && startDate !== '') {
    if (typeof startDate !== 'string') {
      return { valid: false, error: 'Start date must be an ISO 8601 string or YYYY-MM-DD date.' };
    }
    const trimmed = startDate.trim();
    const parts = parseCalendarDate(trimmed);
    if (!parts) {
      return { valid: false, error: `Invalid start date format: "${startDate}". Must be a valid YYYY-MM-DD or ISO 8601 date.` };
    }
    const parsedMs = Date.parse(trimmed);
    if (isNaN(parsedMs)) {
      return { valid: false, error: `Invalid start date format: "${startDate}". Must be a valid date.` };
    }
    parsedStartParts = parts;
    cleanStart = trimmed.length === 10 ? trimmed : new Date(parsedMs).toISOString();
  }

  // Validate dueDate if provided and non-empty
  if (dueDate !== undefined && dueDate !== null && dueDate !== '') {
    if (typeof dueDate !== 'string') {
      return { valid: false, error: 'Due date must be an ISO 8601 string or YYYY-MM-DD date.' };
    }
    const trimmed = dueDate.trim();
    const parts = parseCalendarDate(trimmed);
    if (!parts) {
      return { valid: false, error: `Invalid due date format: "${dueDate}". Must be a valid YYYY-MM-DD or ISO 8601 date.` };
    }
    const parsedMs = Date.parse(trimmed);
    if (isNaN(parsedMs)) {
      return { valid: false, error: `Invalid due date format: "${dueDate}". Must be a valid date.` };
    }
    parsedDueParts = parts;
    cleanDue = trimmed.length === 10 ? trimmed : new Date(parsedMs).toISOString();
  }

  // Enforce relationship: startDate <= dueDate
  if (cleanStart && cleanDue && parsedStartParts && parsedDueParts) {
    const startDays = dateToUtcDays(parsedStartParts);
    const dueDays = dateToUtcDays(parsedDueParts);
    const startTime = new Date(cleanStart).getTime();
    const dueTime = new Date(cleanDue).getTime();
    if (startDays > dueDays || (startDays === dueDays && startTime > dueTime)) {
      return {
        valid: false,
        error: `Task scheduling conflict: Start date (${cleanStart.substring(0, 10)}) cannot be after Due date (${cleanDue.substring(0, 10)}).`,
      };
    }
  }

  return {
    valid: true,
    normalizedStartDate: cleanStart,
    normalizedDueDate: cleanDue,
  };
}

export function validateTaskTitle(
  title: unknown
): { valid: boolean; normalizedTitle?: string; error?: string } {
  if (typeof title !== 'string') {
    return { valid: false, error: 'Task title must be a non-empty string.' };
  }
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: 'Task title cannot be empty.' };
  }
  if (trimmed.length > MAX_TASK_TITLE_LENGTH) {
    return {
      valid: false,
      error: `Task title cannot exceed ${MAX_TASK_TITLE_LENGTH} characters.`,
    };
  }
  return { valid: true, normalizedTitle: trimmed };
}

export function validateTaskSubTasks(
  subTasks: unknown
): {
  valid: boolean;
  normalizedSubTasks?: Array<{ id: string; title: string; completed: boolean }>;
  error?: string;
} {
  if (!Array.isArray(subTasks)) {
    return { valid: false, error: 'subTasks must be an array.' };
  }
  if (subTasks.length > MAX_TASK_SUBTASKS) {
    return {
      valid: false,
      error: `A task cannot have more than ${MAX_TASK_SUBTASKS} subtasks.`,
    };
  }
  const seenIds = new Set<string>();
  const normalized: Array<{ id: string; title: string; completed: boolean }> = [];
  for (let i = 0; i < subTasks.length; i++) {
    const item = subTasks[i] as any;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, error: `subTasks[${i}] must be a valid object.` };
    }
    if (typeof item.id !== 'string' || item.id.trim().length === 0 || item.id.trim().length > 128) {
      return { valid: false, error: `subTasks[${i}].id must be a non-empty string (<= 128 chars).` };
    }
    const cleanId = item.id.trim();
    if (seenIds.has(cleanId)) {
      return { valid: false, error: `Duplicate subtask id "${cleanId}".` };
    }
    seenIds.add(cleanId);

    if (typeof item.title !== 'string' || item.title.trim().length === 0) {
      return { valid: false, error: `subTasks[${i}].title must be a non-empty string.` };
    }
    const cleanTitle = item.title.trim();
    if (cleanTitle.length > MAX_TASK_TITLE_LENGTH) {
      return {
        valid: false,
        error: `subTasks[${i}].title cannot exceed ${MAX_TASK_TITLE_LENGTH} characters.`,
      };
    }
    if (typeof item.completed !== 'boolean') {
      return { valid: false, error: `subTasks[${i}].completed must be a boolean.` };
    }
    normalized.push({ id: cleanId, title: cleanTitle, completed: item.completed });
  }
  return { valid: true, normalizedSubTasks: normalized };
}

