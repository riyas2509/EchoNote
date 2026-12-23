import { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  InAppNotificationRecord,
  PrerequisiteCompletedMetadata,
  generatePrerequisiteCompletedDedupKey,
  formatPrerequisiteCompletedMessage,
  isValidEmail,
  normalizeEmail
} from './notificationModel';
import {
  getCanonicalTaskMirrorDivergence,
  isFulfilledCompleted,
  isTerminalResolution,
  isTerminalTask,
} from './executionMetrics';
import { detectDependencyCycle } from './taskScheduling';

export interface PrerequisiteNotificationRecipient {
  recipientUserId?: string | null;
  recipientEmail?: string | null;
  identifier: string;
}

export interface DownstreamCandidate {
  taskId: string;
  taskTitle: string;
  projectId: string;
  status: string;
  prerequisiteTaskIds: string[];
  recipient: PrerequisiteNotificationRecipient;
}

export interface PrerequisiteNotificationItemResult {
  downstreamTaskId: string;
  downstreamTaskTitle: string;
  recipientIdentifier: string;
  status: 'created' | 'already_notified' | 'skipped' | 'error';
  reason?: string;
  notificationId?: string;
}

export interface PrerequisiteCompletionResult {
  transitioned: boolean;
  prerequisiteTaskId: string;
  downstreamTasksScanned: number;
  notificationsCreated: number;
  notificationsReused: number;
  notificationsSkipped: number;
  details: PrerequisiteNotificationItemResult[];
  updatedTask?: Record<string, any>;
}

/**
 * Resolves the notification recipient for a downstream task and suppresses self-notifications
 * when the acting user is the assignee.
 */
export function resolvePrerequisiteNotificationRecipient(
  task: any,
  actorUid?: string | null,
  actorEmail?: string | null
): PrerequisiteNotificationRecipient | null {
  if (!task) return null;
  const normActorEmail = actorEmail ? normalizeEmail(actorEmail) : null;

  let recipient: PrerequisiteNotificationRecipient | null = null;
  if (task.assigneeId && typeof task.assigneeId === 'string' && task.assigneeId.trim()) {
    const uid = task.assigneeId.trim();
    const email = isValidEmail(task.assigneeEmail) ? normalizeEmail(task.assigneeEmail) : null;
    recipient = { recipientUserId: uid, recipientEmail: email, identifier: uid };
  } else if (task.assigneeEmail && typeof task.assigneeEmail === 'string' && isValidEmail(task.assigneeEmail)) {
    const normEmail = normalizeEmail(task.assigneeEmail);
    recipient = { recipientUserId: null, recipientEmail: normEmail, identifier: normEmail };
  }

  if (!recipient) {
    return null;
  }

  const isActor =
    (recipient.recipientUserId && actorUid && recipient.recipientUserId === actorUid) ||
    (recipient.recipientEmail && normActorEmail && recipient.recipientEmail === normActorEmail);

  return isActor ? null : recipient;
}

/**
 * Resolves downstream candidate tasks in the same project that depend on the given prerequisite.
 */
export function findDownstreamCandidates(
  prerequisiteTaskId: string,
  prerequisiteProjectId: string,
  allProjectTasks: any[],
  actorUid?: string | null,
  actorEmail?: string | null
): DownstreamCandidate[] {
  const candidates: DownstreamCandidate[] = [];

  for (const task of allProjectTasks) {
    if (!task || !task.id || task.id === prerequisiteTaskId) continue;

    // Strict cross-project protection: task must explicitly belong to the exact same project
    if (!prerequisiteProjectId || typeof task.projectId !== 'string' || task.projectId !== prerequisiteProjectId) continue;

    // Do not notify already completed/terminal tasks
    if (isTerminalTask(task)) continue;

    const prereqIds: string[] = Array.isArray(task.prerequisiteTaskIds)
      ? task.prerequisiteTaskIds.map((id: any) => String(id || '').trim()).filter(Boolean)
      : [];

    if (!prereqIds.includes(prerequisiteTaskId)) continue;

    const recipient = resolvePrerequisiteNotificationRecipient(task, actorUid, actorEmail);
    if (!recipient) {
      continue; // Unassigned, unresolvable, or self-notification
    }

    candidates.push({
      taskId: task.id,
      taskTitle: task.title || 'Untitled Task',
      projectId: prerequisiteProjectId,
      status: task.status || 'pending',
      prerequisiteTaskIds: prereqIds,
      recipient
    });
  }

  return candidates;
}

/**
 * Prepares idempotent PREREQUISITE_COMPLETED notifications for a dependent task when
 * newly added prerequisites are already in a completed state (completion-first ordering).
 * Must be called during the READS phase of a Firestore transaction before any transaction.set().
 */
export async function prepareCompletedPrerequisiteNotificationsForDependent(
  db: Firestore,
  transaction: FirebaseFirestore.Transaction,
  params: {
    projectId: string;
    dependentTask: {
      id: string;
      title?: string;
      status?: string;
      resolution?: { outcome?: string } | null;
      assigneeId?: string;
      assigneeEmail?: string;
    };
    newlyAddedPrereqIds: string[];
    prereqDocsById: Map<string, any>;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    nowIso: string;
  }
): Promise<InAppNotificationRecord[]> {
  const { projectId, dependentTask, newlyAddedPrereqIds, prereqDocsById, actorUid, actorEmail, actorName, nowIso } = params;

  if (!dependentTask?.id || !Array.isArray(newlyAddedPrereqIds) || newlyAddedPrereqIds.length === 0) {
    return [];
  }

  if (isTerminalTask(dependentTask)) {
    return [];
  }

  const recipient = resolvePrerequisiteNotificationRecipient(dependentTask, actorUid, actorEmail);
  if (!recipient) {
    return [];
  }

  const notifications: InAppNotificationRecord[] = [];
  const seenPrereqIds = new Set<string>();

  for (const rawPrereqId of newlyAddedPrereqIds) {
    const prereqId = String(rawPrereqId || '').trim();
    if (!prereqId || prereqId === dependentTask.id || seenPrereqIds.has(prereqId)) continue;
    seenPrereqIds.add(prereqId);

    const prereqData = prereqDocsById.get(prereqId);
    if (!prereqData) continue;
    if (prereqData.projectId && prereqData.projectId !== projectId) continue;
    if (!isFulfilledCompleted(prereqData)) continue;

    const dedupKey = generatePrerequisiteCompletedDedupKey(
      projectId,
      dependentTask.id,
      prereqId,
      recipient.identifier
    );

    const notifRef = db.collection("notifications").doc(dedupKey);
    const existingNotif = await transaction.get(notifRef);
    if (existingNotif.exists) {
      continue;
    }

    const prereqTitle = prereqData.title || 'Prerequisite Task';
    const affectedTitle = dependentTask.title || 'Untitled Task';
    const completedHistoryEntry = Array.isArray(prereqData.activityHistory)
      ? [...prereqData.activityHistory].reverse().find((a: any) => a?.action === 'status_completed')
      : null;
    const completedByName = completedHistoryEntry?.performedBy || actorName || 'Team member';

    const { title: notifTitle, message: notifMessage } = formatPrerequisiteCompletedMessage({
      prerequisiteTaskTitle: prereqTitle,
      affectedTaskTitle: affectedTitle,
      completedByUserName: completedByName
    });

    const metadata: PrerequisiteCompletedMetadata = {
      prerequisiteTaskId: prereqId,
      prerequisiteTaskTitle: prereqTitle,
      affectedTaskId: dependentTask.id,
      affectedTaskTitle: affectedTitle,
      projectId,
      completedAt: prereqData.completedAt || nowIso,
      completedByUserId: prereqData.completedBy || actorUid,
      completedByUserName: completedByName,
      recipientIdentifier: recipient.identifier
    };

    notifications.push({
      id: dedupKey,
      projectId,
      taskId: dependentTask.id,
      recipientUserId: recipient.recipientUserId || null,
      recipientEmail: recipient.recipientEmail || null,
      userId: recipient.recipientUserId || null,
      userEmail: recipient.recipientEmail || null,
      type: 'PREREQUISITE_COMPLETED',
      title: notifTitle,
      message: notifMessage,
      metadata,
      isRead: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      idempotencyKey: dedupKey
    });
  }

  return notifications;
}

/**
 * Validates prerequisiteTaskIds inside an active Firestore transaction before any writes:
 * - Normalizes and deduplicates IDs
 * - Rejects self-dependencies
 * - Reads each prerequisite from authoritative `tasks` (fallback `projectTasks`) and validates existence & project ownership
 * - Reads both `tasks` and `projectTasks` for `projectId` inside the transaction, merging with `tasks` authoritative,
 *   and runs `detectDependencyCycle()` against the transactional graph.
 */
export async function validateTaskPrerequisitesInTransaction(
  db: Firestore,
  transaction: Transaction,
  params: {
    taskId: string;
    projectId: string;
    prerequisiteTaskIds: any[];
  }
): Promise<{
  normalizedPrereqIds: string[];
  prereqDocsById: Map<string, any>;
}> {
  const { taskId, projectId, prerequisiteTaskIds } = params;
  const normalizedPrereqIds = Array.from(
    new Set(prerequisiteTaskIds.map((id: any) => String(id || '').trim()).filter(Boolean))
  );

  if (normalizedPrereqIds.includes(taskId)) {
    const err: any = new Error("A task cannot depend on itself.");
    err.statusCode = 400;
    throw err;
  }

  const prereqDocsById = new Map<string, any>();
  if (normalizedPrereqIds.length === 0) {
    return { normalizedPrereqIds, prereqDocsById };
  }

  for (const pid of normalizedPrereqIds) {
    const [pSnap, altSnap] = await Promise.all([
      transaction.get(db.collection("tasks").doc(pid)),
      transaction.get(db.collection("projectTasks").doc(pid)),
    ]);
    if (!pSnap.exists && !altSnap.exists) {
      const err: any = new Error(`Prerequisite task "${pid}" does not exist.`);
      err.statusCode = 400;
      throw err;
    }

    const pData: Record<string, any> | undefined = pSnap.exists ? pSnap.data() : altSnap.data();

    if (pData?.projectId !== projectId) {
      const err: any = new Error(
        `Cross-project dependency rejected: Prerequisite task "${pid}" belongs to project "${pData?.projectId}", not "${projectId}".`
      );
      err.statusCode = 400;
      throw err;
    }

    if (isTerminalResolution(pData)) {
      const err: any = new Error(
        `Cannot use cancelled or superseded task "${pData?.title || pid}" (${pid}) as a prerequisite.`
      );
      err.statusCode = 400;
      err.errorCode = "INVALID_PREREQUISITE_STATE";
      throw err;
    }

    prereqDocsById.set(pid, pData);
  }

  // Read both collections inside the transaction so concurrent writes to either collection
  // trigger optimistic concurrency retry, with `tasks` authoritative over `projectTasks`.
  const [tasksSnap, projectTasksSnap] = await Promise.all([
    transaction.get(db.collection("tasks").where("projectId", "==", projectId)),
    transaction.get(db.collection("projectTasks").where("projectId", "==", projectId))
  ]);

  const mergedTasksById = new Map<string, { id: string; title: string; prerequisiteTaskIds: string[] }>();
  for (const doc of projectTasksSnap.docs) {
    const d = doc.data() || {};
    mergedTasksById.set(doc.id, {
      id: doc.id,
      title: d.title || doc.id,
      prerequisiteTaskIds: Array.isArray(d.prerequisiteTaskIds) ? d.prerequisiteTaskIds : []
    });
  }
  for (const doc of tasksSnap.docs) {
    const d = doc.data() || {};
    mergedTasksById.set(doc.id, {
      id: doc.id,
      title: d.title || doc.id,
      prerequisiteTaskIds: Array.isArray(d.prerequisiteTaskIds) ? d.prerequisiteTaskIds : []
    });
  }

  const existingTarget = mergedTasksById.get(taskId);
  mergedTasksById.set(taskId, {
    id: taskId,
    title: existingTarget?.title || taskId,
    prerequisiteTaskIds: normalizedPrereqIds
  });

  const cycleResult = detectDependencyCycle(taskId, normalizedPrereqIds, Array.from(mergedTasksById.values()));
  if (cycleResult.hasCycle) {
    const err: any = new Error(
      `Dependency cycle detected: Adding this prerequisite creates a circular dependency (${cycleResult.cyclePath || taskId}).`
    );
    err.statusCode = 400;
    throw err;
  }

  return { normalizedPrereqIds, prereqDocsById };
}

/**
 * Transactional executor for task completion and prerequisite notification generation.
 *
 * Runs inside a Firestore transaction:
 * 1. Reads current prerequisite task document.
 * 2. Checks if task transitions from non-completed to completed.
 *    If already completed, returns without generating duplicates.
 * 3. Finds downstream dependent tasks in the same project.
 * 4. Validates write limit (Firestore 500 writes limit).
 * 5. Creates idempotent PREREQUISITE_COMPLETED notification records.
 * 6. Updates prerequisite task document to completed.
 */
export async function executeTaskCompletionWithNotifications(
  db: Firestore,
  params: {
    taskId: string;
    projectId: string;
    taskUpdates: Record<string, any>;
    newActivities?: any[];
    hasNonStatusFieldUpdates?: boolean;
    validateInsideTransaction?: (
      transaction: FirebaseFirestore.Transaction,
      currentTask: Record<string, any>
    ) => Promise<void>;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    nowIso: string;
    onTransactionReadForTest?: (attempt: number, currentTask: Record<string, any>) => Promise<void> | void;
  }
): Promise<PrerequisiteCompletionResult> {
  const {
    taskId,
    projectId,
    taskUpdates,
    newActivities,
    hasNonStatusFieldUpdates = false,
    validateInsideTransaction,
    actorUid,
    actorEmail,
    actorName,
    nowIso,
    onTransactionReadForTest,
  } = params;

  const taskRef = db.collection("tasks").doc(taskId);
  const projectTaskRef = db.collection("projectTasks").doc(taskId);
  let txAttempt = 0;

  const runCompletionTx = () => db.runTransaction(async (transaction) => {
    txAttempt++;
    const [taskSnap, projectTaskSnap] = await Promise.all([
      transaction.get(taskRef),
      transaction.get(projectTaskRef),
    ]);
    if (!taskSnap.exists && !projectTaskSnap.exists) {
      const err: any = new Error("Task not found");
      err.statusCode = 404;
      throw err;
    }

    const taskData = taskSnap.exists ? taskSnap.data() || {} : null;
    const projectTaskData = projectTaskSnap.exists ? projectTaskSnap.data() || {} : null;
    const currentTask = taskData || projectTaskData || {};

    // Strict fail-closed project boundary across every existing mirror
    if (typeof projectId !== 'string' || projectId.trim().length === 0) {
      const err: any = new Error("Task is missing projectId");
      err.statusCode = 400;
      throw err;
    }
    if (typeof currentTask.projectId !== 'string' || currentTask.projectId.trim().length === 0) {
      const err: any = new Error("Task is missing projectId");
      err.statusCode = 400;
      throw err;
    }
    if (currentTask.projectId !== projectId) {
      const err: any = new Error("Task project mismatch");
      err.statusCode = 403;
      throw err;
    }

    if (onTransactionReadForTest) {
      await onTransactionReadForTest(txAttempt, currentTask);
    }

    // Transactional terminal-state guard (canonical tasks authoritative; legacy fallback if canonical missing)
    if (isTerminalResolution(currentTask)) {
      const err: any = new Error("Terminal superseded or cancelled tasks cannot be modified.");
      err.statusCode = 409;
      err.errorCode = "TERMINAL_TASK_IMMUTABLE";
      throw err;
    }

    const wasCompleted = isFulfilledCompleted(currentTask);

    if (wasCompleted && hasNonStatusFieldUpdates) {
      const err: any = new Error("Completed tasks cannot be modified.");
      err.statusCode = 409;
      err.errorCode = "TERMINAL_TASK_IMMUTABLE";
      throw err;
    }

    if (validateInsideTransaction) {
      await validateInsideTransaction(transaction, currentTask);
    }

    const targetStatus = taskUpdates.status !== undefined ? taskUpdates.status : currentTask.status;
    const targetResolution = taskUpdates.resolution !== undefined ? taskUpdates.resolution : currentTask.resolution;
    const isNowCompleted = isFulfilledCompleted({
      ...currentTask,
      ...taskUpdates,
      status: targetStatus,
      resolution: targetResolution
    });

    const willTransitionToCompleted = !wasCompleted && isNowCompleted;

    // Validate prerequisiteTaskIds inside the completion transaction before any writes
    let normalizedPrereqIds: string[] | undefined;
    if (Array.isArray(taskUpdates.prerequisiteTaskIds)) {
      const validated = await validateTaskPrerequisitesInTransaction(db, transaction, {
        taskId,
        projectId,
        prerequisiteTaskIds: taskUpdates.prerequisiteTaskIds
      });
      normalizedPrereqIds = validated.normalizedPrereqIds;
    }

    // Enforce that every prerequisite is fulfilled inside the same transaction before completing
    if (willTransitionToCompleted) {
      const rawPrereqIds: string[] =
        normalizedPrereqIds !== undefined
          ? normalizedPrereqIds
          : Array.from(
              new Set(
                (Array.isArray(currentTask.prerequisiteTaskIds) ? currentTask.prerequisiteTaskIds : [])
                  .map((id: any) => String(id || '').trim())
                  .filter(Boolean)
              )
            );

      for (const pid of rawPrereqIds) {
        if (pid === taskId) {
          const err: any = new Error("A task cannot depend on itself.");
          err.statusCode = 400;
          err.errorCode = "SELF_DEPENDENCY";
          throw err;
        }
        const [pTaskSnap, pProjTaskSnap] = await Promise.all([
          transaction.get(db.collection("tasks").doc(pid)),
          transaction.get(db.collection("projectTasks").doc(pid)),
        ]);

        if (!pTaskSnap.exists && !pProjTaskSnap.exists) {
          const err: any = new Error(`Cannot complete task: prerequisite "${pid}" does not exist.`);
          err.statusCode = 409;
          err.errorCode = "PREREQUISITE_MISSING";
          throw err;
        }

        const pSnap = pTaskSnap.exists ? pTaskSnap : pProjTaskSnap;
        const pData = pSnap.data() || {};
        if (pData.projectId !== projectId) {
          const err: any = new Error(`Cannot complete task: prerequisite "${pid}" belongs to another project.`);
          err.statusCode = 409;
          err.errorCode = "PREREQUISITE_PROJECT_MISMATCH";
          throw err;
        }
        if (currentTask.organizationId && pData.organizationId && pData.organizationId !== currentTask.organizationId) {
          const err: any = new Error(`Cannot complete task: prerequisite "${pid}" belongs to another organization.`);
          err.statusCode = 409;
          err.errorCode = "PREREQUISITE_ORG_MISMATCH";
          throw err;
        }
        if (!isFulfilledCompleted(pData)) {
          const err: any = new Error(
            `Cannot complete task: prerequisite "${pData.title || pid}" is not fulfilled (status: ${pData.status || 'unknown'}).`
          );
          err.statusCode = 409;
          err.errorCode = "PREREQUISITE_INCOMPLETE";
          throw err;
        }
      }
    }

    const result: PrerequisiteCompletionResult = {
      transitioned: willTransitionToCompleted,
      prerequisiteTaskId: taskId,
      downstreamTasksScanned: 0,
      notificationsCreated: 0,
      notificationsReused: 0,
      notificationsSkipped: 0,
      details: []
    };

    const notificationsToCreate: InAppNotificationRecord[] = [];

    if (willTransitionToCompleted) {
      // Query downstream dependent tasks INSIDE the transaction across both 'tasks' and 'projectTasks'
      // so concurrent task creations, legacy-only tasks, or dependency updates cannot escape the consistency boundary.
      const [tasksDownstreamSnap, projectTasksDownstreamSnap] = await Promise.all([
        transaction.get(db.collection("tasks").where("prerequisiteTaskIds", "array-contains", taskId)),
        transaction.get(db.collection("projectTasks").where("prerequisiteTaskIds", "array-contains", taskId)),
      ]);
      const downstreamById = new Map<string, any>();
      for (const d of projectTasksDownstreamSnap.docs) {
        downstreamById.set(d.id, { id: d.id, ...d.data() });
      }
      for (const d of tasksDownstreamSnap.docs) {
        downstreamById.set(d.id, { id: d.id, ...d.data() });
      }
      const allProjectTasks = Array.from(downstreamById.values());

      // Find downstream tasks that depend on this task
      const candidates = findDownstreamCandidates(
        taskId,
        projectId,
        allProjectTasks,
        actorUid,
        actorEmail
      );

      result.downstreamTasksScanned = candidates.length;

      // Re-read candidate tasks transactionally (with projectTasks fallback) to guarantee fresh state
      for (const cand of candidates) {
        const candRef = db.collection("tasks").doc(cand.taskId);
        let candSnap = await transaction.get(candRef);
        if (!candSnap.exists) {
          candSnap = await transaction.get(db.collection("projectTasks").doc(cand.taskId));
        }
        if (!candSnap.exists) {
          result.notificationsSkipped++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: cand.taskTitle,
            recipientIdentifier: cand.recipient.identifier,
            status: 'skipped',
            reason: 'Downstream task no longer exists'
          });
          continue;
        }

        const freshCandData = candSnap.data() || {};

        // Strict cross-project check against fresh doc
        if (typeof freshCandData.projectId !== 'string' || freshCandData.projectId !== projectId) {
          result.notificationsSkipped++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: freshCandData.title || cand.taskTitle,
            recipientIdentifier: cand.recipient.identifier,
            status: 'skipped',
            reason: 'Downstream task project mismatch'
          });
          continue;
        }

        // Fresh completion/terminal check: skip if downstream task is already completed or terminal
        if (isTerminalTask(freshCandData)) {
          result.notificationsSkipped++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: freshCandData.title || cand.taskTitle,
            recipientIdentifier: cand.recipient.identifier,
            status: 'skipped',
            reason: 'Downstream task is already completed'
          });
          continue;
        }

        // Verify prerequisite relationship still holds
        const freshPrereqIds: string[] = Array.isArray(freshCandData.prerequisiteTaskIds)
          ? freshCandData.prerequisiteTaskIds.map((id: any) => String(id || '').trim()).filter(Boolean)
          : [];

        if (!freshPrereqIds.includes(taskId)) {
          result.notificationsSkipped++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: freshCandData.title || cand.taskTitle,
            recipientIdentifier: cand.recipient.identifier,
            status: 'skipped',
            reason: 'Prerequisite dependency removed'
          });
          continue;
        }

        // Re-check recipient against fresh doc
        let freshRecipient: PrerequisiteNotificationRecipient | null = null;
        if (freshCandData.assigneeId && typeof freshCandData.assigneeId === 'string' && freshCandData.assigneeId.trim()) {
          const uid = freshCandData.assigneeId.trim();
          const email = isValidEmail(freshCandData.assigneeEmail) ? normalizeEmail(freshCandData.assigneeEmail) : null;
          freshRecipient = { recipientUserId: uid, recipientEmail: email, identifier: uid };
        } else if (freshCandData.assigneeEmail && typeof freshCandData.assigneeEmail === 'string' && isValidEmail(freshCandData.assigneeEmail)) {
          const normEmail = normalizeEmail(freshCandData.assigneeEmail);
          freshRecipient = { recipientUserId: null, recipientEmail: normEmail, identifier: normEmail };
        }

        if (!freshRecipient) {
          result.notificationsSkipped++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: freshCandData.title || cand.taskTitle,
            recipientIdentifier: 'unassigned',
            status: 'skipped',
            reason: 'Downstream task has no valid recipient'
          });
          continue;
        }

        // Suppress self-notification to actor
        const normActorEmail = actorEmail ? normalizeEmail(actorEmail) : null;
        const isActor = (freshRecipient.recipientUserId && actorUid && freshRecipient.recipientUserId === actorUid) ||
                        (freshRecipient.recipientEmail && normActorEmail && freshRecipient.recipientEmail === normActorEmail);
        if (isActor) {
          result.notificationsSkipped++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: freshCandData.title || cand.taskTitle,
            recipientIdentifier: freshRecipient.identifier,
            status: 'skipped',
            reason: 'Recipient is the acting user'
          });
          continue;
        }

        // Deterministic deduplication key
        const dedupKey = generatePrerequisiteCompletedDedupKey(
          projectId,
          cand.taskId,
          taskId,
          freshRecipient.identifier
        );

        // Transactional check for existing notification
        const notifRef = db.collection("notifications").doc(dedupKey);
        const existingNotifSnap = await transaction.get(notifRef);

        if (existingNotifSnap.exists) {
          result.notificationsReused++;
          result.details.push({
            downstreamTaskId: cand.taskId,
            downstreamTaskTitle: freshCandData.title || cand.taskTitle,
            recipientIdentifier: freshRecipient.identifier,
            status: 'already_notified',
            reason: 'Notification already exists',
            notificationId: dedupKey
          });
          continue;
        }

        const prereqTitle = currentTask.title || 'Prerequisite Task';
        const affectedTitle = freshCandData.title || cand.taskTitle;
        const { title: notifTitle, message: notifMessage } = formatPrerequisiteCompletedMessage({
          prerequisiteTaskTitle: prereqTitle,
          affectedTaskTitle: affectedTitle,
          completedByUserName: actorName
        });

        const metadata: PrerequisiteCompletedMetadata = {
          prerequisiteTaskId: taskId,
          prerequisiteTaskTitle: prereqTitle,
          affectedTaskId: cand.taskId,
          affectedTaskTitle: affectedTitle,
          projectId,
          completedAt: nowIso,
          completedByUserId: actorUid,
          completedByUserName: actorName,
          recipientIdentifier: freshRecipient.identifier
        };

        const notifRecord: InAppNotificationRecord = {
          id: dedupKey,
          projectId,
          taskId: cand.taskId,
          recipientUserId: freshRecipient.recipientUserId || null,
          recipientEmail: freshRecipient.recipientEmail || null,
          userId: freshRecipient.recipientUserId || null,
          userEmail: freshRecipient.recipientEmail || null,
          type: 'PREREQUISITE_COMPLETED',
          title: notifTitle,
          message: notifMessage,
          metadata,
          isRead: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          idempotencyKey: dedupKey
        };

        notificationsToCreate.push(notifRecord);
        result.notificationsCreated++;
        result.details.push({
          downstreamTaskId: cand.taskId,
          downstreamTaskTitle: affectedTitle,
          recipientIdentifier: freshRecipient.identifier,
          status: 'created',
          notificationId: dedupKey
        });
      }
    }

    // Enforce Firestore 500-write limit: canonical task write + notifications
    const totalWrites = 1 + notificationsToCreate.length;
    if (totalWrites > 500) {
      const err: any = new Error(`Transaction would perform ${totalWrites} writes, exceeding Firestore limit of 500.`);
      err.statusCode = 413;
      err.errorCode = "PAYLOAD_TOO_LARGE";
      throw err;
    }

    // Apply notification writes
    for (const notif of notificationsToCreate) {
      const notifRef = db.collection("notifications").doc(notif.id);
      transaction.set(notifRef, notif);
    }

    // Merge activityHistory transactionally so concurrent updates never overwrite each other
    const existingHistory = Array.isArray(currentTask.activityHistory) ? [...currentTask.activityHistory] : [];
    const finalTaskUpdates: Record<string, any> = { ...taskUpdates };
    if (normalizedPrereqIds !== undefined) {
      finalTaskUpdates.prerequisiteTaskIds = normalizedPrereqIds;
    }
    if (Array.isArray(newActivities) && newActivities.length > 0) {
      finalTaskUpdates.activityHistory = [...existingHistory, ...newActivities];
    } else if (!Array.isArray(finalTaskUpdates.activityHistory)) {
      finalTaskUpdates.activityHistory = existingHistory;
    }

    // Persist server-derived completion metadata on transition to completed; preserve on retry/unrelated update
    if (willTransitionToCompleted) {
      finalTaskUpdates.completedAt = nowIso;
      finalTaskUpdates.completedBy = actorUid;
    } else if (wasCompleted && isNowCompleted) {
      if (currentTask.completedAt) {
        finalTaskUpdates.completedAt = currentTask.completedAt;
      }
      if (currentTask.completedBy) {
        finalTaskUpdates.completedBy = currentTask.completedBy;
      }
    }

    // Apply task update atomically to canonical 'tasks', backfilling a complete record
    // whenever the canonical document does not yet exist (preventing sparse skeleton documents).
    const fullMergedTask = { ...currentTask, ...finalTaskUpdates, id: taskId };
    if (taskSnap.exists) {
      transaction.set(taskRef, finalTaskUpdates, { merge: true });
    } else {
      transaction.set(taskRef, fullMergedTask);
    }

    result.updatedTask = fullMergedTask;
    return result;
  });

  for (let outerAttempt = 0; outerAttempt < 3; outerAttempt++) {
    try {
      return await runCompletionTx();
    } catch (txErr: any) {
      const msg = String(txErr?.details || txErr?.message || '');
      const isRetryableTxClosure =
        (txErr?.code === 3 && msg.includes('Transaction is invalid or closed')) ||
        txErr?.code === 10;
      if (isRetryableTxClosure && outerAttempt < 2) {
        continue;
      }
      throw txErr;
    }
  }
  throw new Error('Transaction failed after retries.');
}
