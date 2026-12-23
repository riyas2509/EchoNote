import crypto from 'crypto';
import { FieldValue, Firestore, Transaction } from 'firebase-admin/firestore';
import {
  getCanonicalTaskMirrorDivergence,
  isActiveTask,
  isFulfilledCompleted,
  isTerminalResolution,
  isTerminalTask,
  normalizeTaskStatus,
} from './executionMetrics.ts';
import { isValidEmail } from './notificationModel.ts';
import {
  normalizeEmail,
  normalizeOrgRole,
  validateOrgMemberStatus,
  validateProjectMemberStatus,
} from '../middleware/auth.ts';
import {
  getProjectRolePermissions,
  normalizeProjectRole,
} from '../types.ts';

export class TaskLifecycleError extends Error {
  statusCode: number;
  errorCode?: string;
  details?: Record<string, any>;

  constructor(
    statusCode: number,
    message: string,
    errorCode?: string,
    details?: Record<string, any>
  ) {
    super(message);
    this.name = 'TaskLifecycleError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.details = details;
  }
}

export const FORBIDDEN_PATCH_LIFECYCLE_FIELDS = [
  'resolution',
  'resolutionOutcome',
  'cancelledAt',
  'cancelledBy',
  'supersededAt',
  'supersededBy',
  'supersededByTaskId',
  'supersedesTaskIds',
  'reopenedAt',
  'reopenedBy',
  'dependencyState',
  'blockedByTerminalPrerequisites',
] as const;

export function findForbiddenPatchLifecycleFields(body: Record<string, any> | null | undefined): string[] {
  if (!body || typeof body !== 'object') return [];
  const found: string[] = [];
  for (const field of FORBIDDEN_PATCH_LIFECYCLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined) {
      found.push(field);
    }
  }
  return found;
}

export function getMirrorInconsistencyReason(
  taskData: Record<string, any> | null,
  projectTaskData: Record<string, any> | null
): string | null {
  return getCanonicalTaskMirrorDivergence(taskData, projectTaskData, { checkCreatedBy: true });
}

export interface MirrorReadResult {
  taskRef: FirebaseFirestore.DocumentReference;
  projectTaskRef: FirebaseFirestore.DocumentReference;
  taskSnap: FirebaseFirestore.DocumentSnapshot;
  projectTaskSnap: FirebaseFirestore.DocumentSnapshot;
  taskData: Record<string, any> | null;
  projectTaskData: Record<string, any> | null;
  currentTask: Record<string, any>;
}

export async function readAndVerifyTaskMirrorsInTransaction(
  db: Firestore,
  transaction: Transaction,
  taskId: string,
  expectedProjectId: string
): Promise<MirrorReadResult> {
  const taskRef = db.collection('tasks').doc(taskId);
  const projectTaskRef = db.collection('projectTasks').doc(taskId);
  const [taskSnap, projectTaskSnap] = await Promise.all([
    transaction.get(taskRef),
    transaction.get(projectTaskRef),
  ]);

  if (!taskSnap.exists && !projectTaskSnap.exists) {
    throw new TaskLifecycleError(404, 'Task not found.', 'TASK_NOT_FOUND');
  }

  const taskData = taskSnap.exists ? taskSnap.data() || {} : null;
  const projectTaskData = projectTaskSnap.exists ? projectTaskSnap.data() || {} : null;
  const currentTask = taskData || projectTaskData || {};

  if (typeof currentTask.projectId !== 'string' || currentTask.projectId.trim().length === 0) {
    throw new TaskLifecycleError(400, 'Task is missing projectId.', 'MISSING_PROJECT_ID');
  }
  if (currentTask.projectId !== expectedProjectId) {
    throw new TaskLifecycleError(403, 'Task project mismatch.', 'PROJECT_MISMATCH');
  }

  return {
    taskRef,
    projectTaskRef,
    taskSnap,
    projectTaskSnap,
    taskData,
    projectTaskData,
    currentTask,
  };
}

function writeTaskMirrorsInTransaction(
  transaction: Transaction,
  taskRef: FirebaseFirestore.DocumentReference,
  _projectTaskRef: FirebaseFirestore.DocumentReference,
  taskSnap: FirebaseFirestore.DocumentSnapshot,
  _projectTaskSnap: FirebaseFirestore.DocumentSnapshot,
  updates: Record<string, any>,
  fullMergedTask: Record<string, any>
): void {
  if (taskSnap.exists) {
    transaction.set(taskRef, updates, { merge: true });
  } else {
    transaction.set(taskRef, fullMergedTask);
  }
}

export async function deleteTaskTransactionally(
  db: Firestore,
  params: {
    taskId: string;
    expectedProjectId: string;
    actorUid: string;
    actorEmail?: string;
    actorName: string;
    isPlatformAdmin?: boolean;
    nowIso: string;
  }
): Promise<{ taskId: string; dismissedExceptionsCount: number; cancelledNotificationsCount: number }> {
  const { taskId, expectedProjectId, actorUid, actorEmail = '', actorName, isPlatformAdmin = false, nowIso } = params;
  const normActorEmail = normalizeEmail(actorEmail);

  return await db.runTransaction(async (transaction) => {
    const mirrors = await readAndVerifyTaskMirrorsInTransaction(db, transaction, taskId, expectedProjectId);
    const { taskRef, projectTaskRef, taskSnap, projectTaskSnap, currentTask } = mirrors;

    // Revalidate project ownership, projectMembers lead/editor access, and org supervisor status transactionally
    const projSnap = await transaction.get(db.collection('projects').doc(expectedProjectId));
    if (!projSnap.exists) {
      throw new TaskLifecycleError(404, 'Project not found.', 'PROJECT_NOT_FOUND');
    }
    const projData = projSnap.data() || {};
    const projectOrgId = typeof projData.organizationId === 'string' ? projData.organizationId.trim() : '';

    const txIsDirectOwner = Boolean(
      projData.ownerId === actorUid ||
      projData.userId === actorUid ||
      (normActorEmail && normalizeEmail(projData.ownerEmail) === normActorEmail)
    );

    const pmDocRef = db.collection('projectMembers').doc(`${actorUid}_${expectedProjectId}`);
    const pmQueries: Promise<FirebaseFirestore.QuerySnapshot>[] = [
      transaction.get(db.collection('projectMembers').where('projectId', '==', expectedProjectId).where('userId', '==', actorUid)),
    ];
    if (normActorEmail) {
      pmQueries.push(
        transaction.get(db.collection('projectMembers').where('projectId', '==', expectedProjectId).where('email', '==', normActorEmail))
      );
    }

    const [pmDocSnap, ...pmQuerySnaps] = await Promise.all([
      transaction.get(pmDocRef),
      ...pmQueries,
    ]);

    const pmDocs: Record<string, any>[] = [];
    if (pmDocSnap.exists) pmDocs.push(pmDocSnap.data() || {});
    for (const qSnap of pmQuerySnaps) {
      for (const d of qSnap.docs) pmDocs.push(d.data() || {});
    }
    if (Array.isArray(projData.members)) {
      for (const m of projData.members) {
        if (!m || typeof m !== 'object') continue;
        if (m.userId === actorUid || m.uid === actorUid || (normActorEmail && normalizeEmail(m.email) === normActorEmail)) {
          pmDocs.push(m);
        }
      }
    }

    let txIsProjectAdmin = false;
    let txHasProjectEditAccess = false;
    for (const pm of pmDocs) {
      if (!validateProjectMemberStatus(pm).valid) continue;
      const role = normalizeProjectRole(pm.role);
      if (role === 'owner' || role === 'admin') {
        txIsProjectAdmin = true;
      }
      if (getProjectRolePermissions(role).canEditContent) {
        txHasProjectEditAccess = true;
      }
    }

    let txIsOrgSupervisor = false;
    let txIsOrgMember = !projectOrgId;
    if (projectOrgId) {
      const [orgSnap, orgMembersSnap] = await Promise.all([
        transaction.get(db.collection('organizations').doc(projectOrgId)),
        transaction.get(db.collection('orgMembers').where('orgId', '==', projectOrgId)),
      ]);
      const orgData = orgSnap.exists ? orgSnap.data() || {} : {};
      if (
        orgData.ownerId === actorUid ||
        orgData.userId === actorUid ||
        (normActorEmail && normalizeEmail(orgData.ownerEmail) === normActorEmail)
      ) {
        txIsOrgSupervisor = true;
        txIsOrgMember = true;
      } else {
        for (const omDoc of orgMembersSnap.docs) {
          const om = omDoc.data() || {};
          const matchesUser =
            om.userId === actorUid ||
            om.uid === actorUid ||
            (normActorEmail && normalizeEmail(om.email) === normActorEmail);
          if (!matchesUser) continue;
          if (!validateOrgMemberStatus(om).valid) continue;
          txIsOrgMember = true;
          const orgRole = normalizeOrgRole(om.role);
          if (orgRole === 'owner' || orgRole === 'org_admin') {
            txIsOrgSupervisor = true;
          }
        }
      }
    }

    const txIsLead = Boolean(isPlatformAdmin || txIsDirectOwner || txIsProjectAdmin || txIsOrgSupervisor);
    const txHasAccess = Boolean(
      isPlatformAdmin || txIsDirectOwner || txIsOrgSupervisor || (txHasProjectEditAccess && txIsOrgMember)
    );
    const isCreator = currentTask.createdBy === actorUid;

    if (!txHasAccess || (!isCreator && !txIsLead)) {
      throw new TaskLifecycleError(
        403,
        'Permission denied: Only the task creator or project administrator can delete this task.',
        'FORBIDDEN'
      );
    }

    // Check dependent tasks across BOTH 'tasks' and 'projectTasks' inside the transaction
    const [tasksDependentsSnap, projectTasksDependentsSnap] = await Promise.all([
      transaction.get(db.collection('tasks').where('prerequisiteTaskIds', 'array-contains', taskId)),
      transaction.get(db.collection('projectTasks').where('prerequisiteTaskIds', 'array-contains', taskId)),
    ]);

    const dependentMap = new Map<string, { id: string; title: string; projectId: string }>();
    for (const doc of projectTasksDependentsSnap.docs) {
      if (doc.id === taskId) continue;
      const d = doc.data() || {};
      if (Array.isArray(d.prerequisiteTaskIds) && d.prerequisiteTaskIds.includes(taskId)) {
        dependentMap.set(doc.id, {
          id: doc.id,
          title: d.title || doc.id,
          projectId: d.projectId || '',
        });
      }
    }
    for (const doc of tasksDependentsSnap.docs) {
      if (doc.id === taskId) continue;
      const d = doc.data() || {};
      if (Array.isArray(d.prerequisiteTaskIds) && d.prerequisiteTaskIds.includes(taskId)) {
        dependentMap.set(doc.id, {
          id: doc.id,
          title: d.title || doc.id,
          projectId: d.projectId || '',
        });
      }
    }

    const dependentTasks = Array.from(dependentMap.values());
    if (dependentTasks.length > 0) {
      const dependentTitles = dependentTasks.map((d) => `"${d.title}"`).join(', ');
      throw new TaskLifecycleError(
        400,
        `Cannot delete task "${currentTask.title || taskId}": It is required as a prerequisite by ${dependentTasks.length} task(s) (${dependentTitles}). Please remove this prerequisite from dependent tasks before deleting it.`,
        'TASK_HAS_DEPENDENTS',
        { dependentTasks }
      );
    }

    // Read active exceptions & guards for this task inside the transaction
    const exceptionsSnap = await transaction.get(
      db.collection('taskExceptions').where('taskId', '==', taskId)
    );
    const activeExceptionRefsToDismiss: Array<{
      ref: FirebaseFirestore.DocumentReference;
      guardRef: FirebaseFirestore.DocumentReference | null;
      guardExists: boolean;
      history: any[];
    }> = [];

    for (const exDoc of exceptionsSnap.docs) {
      const exData = exDoc.data() || {};
      if (exData.status === 'open' || exData.status === 'acknowledged' || exData.status === 'in_progress') {
        let guardRef: FirebaseFirestore.DocumentReference | null = null;
        let guardExists = false;
        if (typeof exData.type === 'string' && exData.type.trim().length > 0) {
          const guardId = `${taskId}_${exData.type.trim()}`;
          guardRef = db.collection('taskExceptionActiveGuards').doc(guardId);
          const guardSnap = await transaction.get(guardRef);
          guardExists = guardSnap.exists;
        }
        activeExceptionRefsToDismiss.push({
          ref: exDoc.ref,
          guardRef,
          guardExists,
          history: Array.isArray(exData.history) ? [...exData.history] : [],
        });
      }
    }

    // Read pending/retryable email dispatch notifications for this task inside the transaction
    const taskNotifsSnap = await transaction.get(
      db.collection('taskNotifications').where('taskId', '==', taskId)
    );
    const pendingTaskNotifRefs = taskNotifsSnap.docs
      .filter((d) => {
        const st = d.data()?.status;
        return st === 'pending' || st === 'retryable_failed';
      })
      .map((d) => d.ref);

    // Enforce Firestore 500-write transaction limit
    const totalWrites =
      (taskSnap.exists ? 1 : 0) +
      (projectTaskSnap.exists ? 1 : 0) +
      activeExceptionRefsToDismiss.reduce((sum, item) => sum + 1 + (item.guardExists ? 1 : 0), 0) +
      pendingTaskNotifRefs.length +
      1; // projectActivities audit entry

    if (totalWrites > 500) {
      throw new TaskLifecycleError(
        413,
        `Transaction would perform ${totalWrites} writes, exceeding Firestore limit of 500.`,
        'PAYLOAD_TOO_LARGE'
      );
    }

    // Atomic writes: delete both task mirrors
    if (taskSnap.exists) {
      transaction.delete(taskRef);
    }
    if (projectTaskSnap.exists) {
      transaction.delete(projectTaskRef);
    }

    // Dismiss active exceptions & remove their active guards (preserve exception history)
    for (const item of activeExceptionRefsToDismiss) {
      item.history.push({
        id: crypto.randomUUID().substring(0, 8),
        action: 'dismissed',
        performedBy: actorName,
        performedById: actorUid,
        timestamp: nowIso,
        details: 'Parent task deleted',
      });
      transaction.set(
        item.ref,
        {
          status: 'dismissed',
          dismissalReason: 'Parent task deleted',
          dismissedBy: actorUid,
          dismissedAt: nowIso,
          updatedAt: nowIso,
          history: item.history,
        },
        { merge: true }
      );
      if (item.guardRef && item.guardExists) {
        transaction.delete(item.guardRef);
      }
    }

    // Cancel pending dispatch notifications without deleting historical sent records
    for (const notifRef of pendingTaskNotifRefs) {
      transaction.set(
        notifRef,
        {
          status: 'cancelled',
          cancellationReason: 'Parent task deleted',
          updatedAt: nowIso,
        },
        { merge: true }
      );
    }

    // Append immutable audit record in taskAuditLogs (preserving projectActivities untouched)
    const activityRef = db.collection('taskAuditLogs').doc();
    transaction.set(activityRef, {
      id: activityRef.id,
      projectId: expectedProjectId,
      type: 'task_deleted',
      taskId,
      taskTitle: currentTask.title || taskId,
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
    });

    return {
      taskId,
      dismissedExceptionsCount: activeExceptionRefsToDismiss.length,
      cancelledNotificationsCount: pendingTaskNotifRefs.length,
    };
  });
}

async function applyDownstreamTerminalPrerequisiteUpdates(
  db: Firestore,
  transaction: Transaction,
  params: {
    prereqTaskId: string;
    prereqTitle: string;
    projectId: string;
    outcome: 'cancelled' | 'superseded';
    suggestedReplacementTaskId?: string | null;
    actorName: string;
    actorUid: string;
    nowIso: string;
  }
): Promise<{
  affectedTaskIds: string[];
  writesNeeded: number;
  applyWrites: () => void;
}> {
  const {
    prereqTaskId,
    prereqTitle,
    projectId,
    outcome,
    suggestedReplacementTaskId = null,
    actorName,
    actorUid,
    nowIso,
  } = params;

  const [tasksDownstreamSnap, projectTasksDownstreamSnap] = await Promise.all([
    transaction.get(db.collection('tasks').where('prerequisiteTaskIds', 'array-contains', prereqTaskId)),
    transaction.get(db.collection('projectTasks').where('prerequisiteTaskIds', 'array-contains', prereqTaskId)),
  ]);

  const candidateIds = new Set<string>();
  for (const doc of projectTasksDownstreamSnap.docs) {
    if (doc.id !== prereqTaskId) candidateIds.add(doc.id);
  }
  for (const doc of tasksDownstreamSnap.docs) {
    if (doc.id !== prereqTaskId) candidateIds.add(doc.id);
  }

  const pendingWrites: Array<{
    taskRef: FirebaseFirestore.DocumentReference;
    projectTaskRef: FirebaseFirestore.DocumentReference;
    taskSnap: FirebaseFirestore.DocumentSnapshot;
    projectTaskSnap: FirebaseFirestore.DocumentSnapshot;
    updates: Record<string, any>;
    fullMerged: Record<string, any>;
  }> = [];

  for (const downstreamId of candidateIds) {
    const taskRef = db.collection('tasks').doc(downstreamId);
    const projectTaskRef = db.collection('projectTasks').doc(downstreamId);
    const [dTaskSnap, dProjTaskSnap] = await Promise.all([
      transaction.get(taskRef),
      transaction.get(projectTaskRef),
    ]);
    if (!dTaskSnap.exists && !dProjTaskSnap.exists) continue;

    const dTaskData = dTaskSnap.exists ? dTaskSnap.data() || {} : null;
    const dProjTaskData = dProjTaskSnap.exists ? dProjTaskSnap.data() || {} : null;
    const freshDownstream = dTaskData || dProjTaskData || {};

    if (freshDownstream.projectId !== projectId) continue;
    if (!isActiveTask(freshDownstream)) continue;

    const prereqIds = Array.isArray(freshDownstream.prerequisiteTaskIds)
      ? freshDownstream.prerequisiteTaskIds.map((id: any) => String(id || '').trim()).filter(Boolean)
      : [];
    if (!prereqIds.includes(prereqTaskId)) continue;

    const existingBlocked = Array.isArray(freshDownstream.blockedByTerminalPrerequisites)
      ? freshDownstream.blockedByTerminalPrerequisites.filter(
          (entry: any) => entry && entry.prerequisiteTaskId !== prereqTaskId
        )
      : [];
    existingBlocked.push({
      prerequisiteTaskId: prereqTaskId,
      outcome,
      ...(suggestedReplacementTaskId ? { suggestedReplacementTaskId } : {}),
      detectedAt: nowIso,
    });

    const existingHistory = Array.isArray(freshDownstream.activityHistory)
      ? [...freshDownstream.activityHistory]
      : [];
    existingHistory.push({
      id: crypto.randomUUID().substring(0, 8),
      action: outcome === 'superseded' ? 'prerequisite_superseded' : 'prerequisite_cancelled',
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
      details:
        outcome === 'superseded' && suggestedReplacementTaskId
          ? `Prerequisite "${prereqTitle}" was superseded by "${suggestedReplacementTaskId}"; completion is blocked until prerequisite is replaced.`
          : `Prerequisite "${prereqTitle}" was cancelled; completion is blocked until prerequisite is replaced or removed.`,
    });

    const updates: Record<string, any> = {
      dependencyState: 'blocked_by_terminal_prerequisite',
      blockedByTerminalPrerequisites: existingBlocked,
      updatedAt: nowIso,
      activityHistory: existingHistory,
    };

    const fullMerged: Record<string, any> = {
      ...freshDownstream,
      ...updates,
      id: downstreamId,
    };

    pendingWrites.push({
      taskRef,
      projectTaskRef,
      taskSnap: dTaskSnap,
      projectTaskSnap: dProjTaskSnap,
      updates,
      fullMerged,
    });
  }

  return {
    affectedTaskIds: pendingWrites.map((w) => w.fullMerged.id),
    writesNeeded: pendingWrites.length,
    applyWrites: () => {
      for (const w of pendingWrites) {
        writeTaskMirrorsInTransaction(
          transaction,
          w.taskRef,
          w.projectTaskRef,
          w.taskSnap,
          w.projectTaskSnap,
          w.updates,
          w.fullMerged
        );
      }
    },
  };
}

export async function cancelTaskTransactionally(
  db: Firestore,
  params: {
    taskId: string;
    expectedProjectId: string;
    reason?: string;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    nowIso: string;
  }
): Promise<{ task: Record<string, any>; affectedDownstreamTaskIds: string[] }> {
  const { taskId, expectedProjectId, reason, actorUid, actorEmail, actorName, nowIso } = params;
  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 1000) : 'Task cancelled';

  return await db.runTransaction(async (transaction) => {
    const mirrors = await readAndVerifyTaskMirrorsInTransaction(db, transaction, taskId, expectedProjectId);
    const { taskRef, projectTaskRef, taskSnap, projectTaskSnap, currentTask } = mirrors;

    if (isTerminalTask(currentTask)) {
      throw new TaskLifecycleError(
        409,
        `Cannot cancel task "${currentTask.title || taskId}" because it is already in terminal state "${currentTask.resolution?.outcome || currentTask.status}".`,
        'TERMINAL_TASK_IMMUTABLE'
      );
    }

    const downstream = await applyDownstreamTerminalPrerequisiteUpdates(db, transaction, {
      prereqTaskId: taskId,
      prereqTitle: currentTask.title || taskId,
      projectId: expectedProjectId,
      outcome: 'cancelled',
      actorName,
      actorUid,
      nowIso,
    });

    const totalWrites = 1 + downstream.writesNeeded + 1;
    if (totalWrites > 500) {
      throw new TaskLifecycleError(
        413,
        `Transaction would perform ${totalWrites} writes, exceeding Firestore limit of 500.`,
        'PAYLOAD_TOO_LARGE'
      );
    }

    const existingHistory = Array.isArray(currentTask.activityHistory) ? [...currentTask.activityHistory] : [];
    existingHistory.push({
      id: crypto.randomUUID().substring(0, 8),
      action: 'status_cancelled',
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
      details: `Cancelled task: ${cleanReason}`,
    });

    const updates: Record<string, any> = {
      status: 'cancelled',
      resolution: {
        outcome: 'cancelled',
        reason: cleanReason,
        actorId: actorUid,
        actorEmail: isValidEmail(actorEmail) ? actorEmail.trim().toLowerCase() : actorEmail || '',
        actorName,
        timestamp: nowIso,
      },
      resolutionOutcome: 'cancelled',
      cancelledAt: nowIso,
      cancelledBy: actorUid,
      updatedAt: nowIso,
      activityHistory: existingHistory,
    };

    const fullMerged: Record<string, any> = {
      ...currentTask,
      ...updates,
      id: taskId,
    };
    delete fullMerged.completedAt;
    delete fullMerged.completedBy;
    if (currentTask.completedAt !== undefined) fullMerged.completedAt = currentTask.completedAt;
    if (currentTask.completedBy !== undefined) fullMerged.completedBy = currentTask.completedBy;

    writeTaskMirrorsInTransaction(
      transaction,
      taskRef,
      projectTaskRef,
      taskSnap,
      projectTaskSnap,
      updates,
      fullMerged
    );
    downstream.applyWrites();

    const activityRef = db.collection('projectActivities').doc();
    transaction.set(activityRef, {
      id: activityRef.id,
      projectId: expectedProjectId,
      type: 'task_cancelled',
      taskId,
      taskTitle: currentTask.title || taskId,
      reason: cleanReason,
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
    });

    return { task: fullMerged, affectedDownstreamTaskIds: downstream.affectedTaskIds };
  });
}

export async function supersedeTaskTransactionally(
  db: Firestore,
  params: {
    taskId: string;
    replacementTaskId: string;
    expectedProjectId: string;
    reason?: string;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    nowIso: string;
  }
): Promise<{ task: Record<string, any>; replacementTask: Record<string, any>; affectedDownstreamTaskIds: string[] }> {
  const { taskId, replacementTaskId, expectedProjectId, reason, actorUid, actorEmail, actorName, nowIso } = params;
  const cleanReplacementId = typeof replacementTaskId === 'string' ? replacementTaskId.trim() : '';
  if (!cleanReplacementId) {
    throw new TaskLifecycleError(400, 'replacementTaskId is required to supersede a task.', 'MISSING_REPLACEMENT_TASK');
  }
  if (cleanReplacementId === taskId) {
    throw new TaskLifecycleError(400, 'A task cannot supersede itself.', 'SELF_SUPERSESSION');
  }
  const cleanReason =
    typeof reason === 'string' && reason.trim()
      ? reason.trim().slice(0, 1000)
      : `Superseded by task ${cleanReplacementId}`;

  return await db.runTransaction(async (transaction) => {
    const [mirrors, replacementMirrors] = await Promise.all([
      readAndVerifyTaskMirrorsInTransaction(db, transaction, taskId, expectedProjectId),
      readAndVerifyTaskMirrorsInTransaction(db, transaction, cleanReplacementId, expectedProjectId).catch((err) => {
        if (err instanceof TaskLifecycleError && err.statusCode === 404) {
          throw new TaskLifecycleError(
            400,
            `Replacement task "${cleanReplacementId}" does not exist.`,
            'REPLACEMENT_TASK_NOT_FOUND'
          );
        }
        if (err instanceof TaskLifecycleError && err.statusCode === 403) {
          throw new TaskLifecycleError(
            400,
            `Cross-project supersession rejected: Replacement task "${cleanReplacementId}" does not belong to project "${expectedProjectId}".`,
            'CROSS_PROJECT_REPLACEMENT'
          );
        }
        throw err;
      }),
    ]);

    const { taskRef, projectTaskRef, taskSnap, projectTaskSnap, currentTask } = mirrors;
    const {
      taskRef: repTaskRef,
      projectTaskRef: repProjectTaskRef,
      taskSnap: repTaskSnap,
      projectTaskSnap: repProjectTaskSnap,
      currentTask: repCurrentTask,
    } = replacementMirrors;

    if (isTerminalTask(currentTask)) {
      throw new TaskLifecycleError(
        409,
        `Cannot supersede task "${currentTask.title || taskId}" because it is already in terminal state "${currentTask.resolution?.outcome || currentTask.status}".`,
        'TERMINAL_TASK_IMMUTABLE'
      );
    }

    if (isTerminalResolution(repCurrentTask)) {
      throw new TaskLifecycleError(
        400,
        `Replacement task "${repCurrentTask.title || cleanReplacementId}" is already cancelled or superseded and cannot be used as a replacement.`,
        'INVALID_REPLACEMENT_TASK'
      );
    }

    const downstream = await applyDownstreamTerminalPrerequisiteUpdates(db, transaction, {
      prereqTaskId: taskId,
      prereqTitle: currentTask.title || taskId,
      projectId: expectedProjectId,
      outcome: 'superseded',
      suggestedReplacementTaskId: cleanReplacementId,
      actorName,
      actorUid,
      nowIso,
    });

    const totalWrites = 2 + downstream.writesNeeded + 1;
    if (totalWrites > 500) {
      throw new TaskLifecycleError(
        413,
        `Transaction would perform ${totalWrites} writes, exceeding Firestore limit of 500.`,
        'PAYLOAD_TOO_LARGE'
      );
    }

    const existingHistory = Array.isArray(currentTask.activityHistory) ? [...currentTask.activityHistory] : [];
    existingHistory.push({
      id: crypto.randomUUID().substring(0, 8),
      action: 'status_superseded',
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
      details: `Superseded by "${repCurrentTask.title || cleanReplacementId}" (${cleanReplacementId}): ${cleanReason}`,
    });

    const updates: Record<string, any> = {
      status: 'superseded',
      resolution: {
        outcome: 'superseded',
        supersededByTaskId: cleanReplacementId,
        reason: cleanReason,
        actorId: actorUid,
        actorEmail: isValidEmail(actorEmail) ? actorEmail.trim().toLowerCase() : actorEmail || '',
        actorName,
        timestamp: nowIso,
      },
      resolutionOutcome: 'superseded',
      supersededByTaskId: cleanReplacementId,
      supersededAt: nowIso,
      supersededBy: actorUid,
      updatedAt: nowIso,
      activityHistory: existingHistory,
    };

    const fullMerged: Record<string, any> = {
      ...currentTask,
      ...updates,
      id: taskId,
    };
    delete fullMerged.completedAt;
    delete fullMerged.completedBy;
    if (currentTask.completedAt !== undefined) fullMerged.completedAt = currentTask.completedAt;
    if (currentTask.completedBy !== undefined) fullMerged.completedBy = currentTask.completedBy;

    // Record source task linkage on the replacement task
    const existingSupersedesIds = Array.isArray(repCurrentTask.supersedesTaskIds)
      ? Array.from(new Set([...repCurrentTask.supersedesTaskIds.map(String), taskId]))
      : [taskId];
    const repHistory = Array.isArray(repCurrentTask.activityHistory) ? [...repCurrentTask.activityHistory] : [];
    repHistory.push({
      id: crypto.randomUUID().substring(0, 8),
      action: 'supersedes_task',
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
      details: `Supersedes task "${currentTask.title || taskId}" (${taskId})`,
    });
    const repUpdates: Record<string, any> = {
      supersedesTaskIds: existingSupersedesIds,
      updatedAt: nowIso,
      activityHistory: repHistory,
    };
    const repFullMerged: Record<string, any> = {
      ...repCurrentTask,
      ...repUpdates,
      id: cleanReplacementId,
    };

    writeTaskMirrorsInTransaction(
      transaction,
      taskRef,
      projectTaskRef,
      taskSnap,
      projectTaskSnap,
      updates,
      fullMerged
    );
    writeTaskMirrorsInTransaction(
      transaction,
      repTaskRef,
      repProjectTaskRef,
      repTaskSnap,
      repProjectTaskSnap,
      repUpdates,
      repFullMerged
    );
    downstream.applyWrites();

    const activityRef = db.collection('projectActivities').doc();
    transaction.set(activityRef, {
      id: activityRef.id,
      projectId: expectedProjectId,
      type: 'task_superseded',
      taskId,
      taskTitle: currentTask.title || taskId,
      replacementTaskId: cleanReplacementId,
      replacementTaskTitle: repCurrentTask.title || cleanReplacementId,
      reason: cleanReason,
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
    });

    return {
      task: fullMerged,
      replacementTask: repFullMerged,
      affectedDownstreamTaskIds: downstream.affectedTaskIds,
    };
  });
}

export async function reopenTaskTransactionally(
  db: Firestore,
  params: {
    taskId: string;
    expectedProjectId: string;
    targetStatus?: string;
    reason?: string;
    actorUid: string;
    actorName: string;
    nowIso: string;
  }
): Promise<{ task: Record<string, any> }> {
  const { taskId, expectedProjectId, targetStatus = 'pending', reason, actorUid, actorName, nowIso } = params;
  if (targetStatus !== 'pending' && targetStatus !== 'in_progress') {
    throw new TaskLifecycleError(
      400,
      'Reopening a task requires targetStatus to be "pending" or "in_progress".',
      'INVALID_REOPEN_STATUS'
    );
  }
  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 1000) : '';

  return await db.runTransaction(async (transaction) => {
    const mirrors = await readAndVerifyTaskMirrorsInTransaction(db, transaction, taskId, expectedProjectId);
    const { taskRef, projectTaskRef, taskSnap, projectTaskSnap, currentTask, taskData, projectTaskData } = mirrors;

    if (isTerminalResolution(currentTask)) {
      throw new TaskLifecycleError(
        409,
        'Terminal superseded or cancelled tasks cannot be reopened.',
        'TERMINAL_TASK_IMMUTABLE'
      );
    }

    if (!isFulfilledCompleted(currentTask)) {
      throw new TaskLifecycleError(
        409,
        `Only completed tasks can be reopened (current status: "${currentTask.status || 'unknown'}").`,
        'INVALID_STATUS_TRANSITION'
      );
    }

    const existingHistory = Array.isArray(currentTask.activityHistory) ? [...currentTask.activityHistory] : [];
    existingHistory.push({
      id: crypto.randomUUID().substring(0, 8),
      action: 'status_reopened',
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
      details: cleanReason
        ? `Reopened task to ${targetStatus.replace('_', ' ')}: ${cleanReason}`
        : `Reopened task to ${targetStatus.replace('_', ' ')}`,
    });

    const updates: Record<string, any> = {
      status: targetStatus,
      reopenedAt: nowIso,
      reopenedBy: actorUid,
      updatedAt: nowIso,
      activityHistory: existingHistory,
      completedAt: FieldValue.delete(),
      completedBy: FieldValue.delete(),
    };

    const resolvedInPrimary = taskData?.resolution?.outcome === 'resolved';
    const resolvedInMirror = projectTaskData?.resolution?.outcome === 'resolved';
    const legacyResolvedInPrimary = taskData?.resolutionOutcome === 'resolved';
    const legacyResolvedInMirror = projectTaskData?.resolutionOutcome === 'resolved';
    if (resolvedInPrimary || resolvedInMirror) {
      updates.resolution = FieldValue.delete();
    }
    if (legacyResolvedInPrimary || legacyResolvedInMirror) {
      updates.resolutionOutcome = FieldValue.delete();
    }

    const fullMerged: Record<string, any> = {
      ...currentTask,
      status: targetStatus,
      reopenedAt: nowIso,
      reopenedBy: actorUid,
      updatedAt: nowIso,
      activityHistory: existingHistory,
      id: taskId,
    };
    delete fullMerged.completedAt;
    delete fullMerged.completedBy;
    delete fullMerged.resolution;
    delete fullMerged.resolutionOutcome;

    writeTaskMirrorsInTransaction(
      transaction,
      taskRef,
      projectTaskRef,
      taskSnap,
      projectTaskSnap,
      updates,
      fullMerged
    );

    const activityRef = db.collection('projectActivities').doc();
    transaction.set(activityRef, {
      id: activityRef.id,
      projectId: expectedProjectId,
      type: 'task_reopened',
      taskId,
      taskTitle: currentTask.title || taskId,
      targetStatus,
      ...(cleanReason ? { reason: cleanReason } : {}),
      performedBy: actorName,
      performedById: actorUid,
      timestamp: nowIso,
    });

    return { task: fullMerged };
  });
}
