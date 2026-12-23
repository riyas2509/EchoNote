import crypto from 'node:crypto';
import type express from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { Type, ThinkingLevel } from '@google/genai';
import {
  normalizeEmail,
  resolveProjectAccess,
  validateProjectMemberStatus,
} from '../middleware/auth';
import {
  validateTaskDates,
  validateTaskTitle,
  verifyEligibleAssignee,
} from './taskValidation';
import {
  getCanonicalTaskMirrorDivergence,
  isFulfilledCompleted,
  isTerminalResolution,
  isTerminalTask,
} from './executionMetrics';

export interface AutomatedTaggingHandlerDeps {
  db: FirebaseFirestore.Firestore;
  aiGen: {
    models: {
      generateContent: (params: any) => Promise<any>;
    };
  };
  verifyAiResourceAccess: (
    user: any,
    options: {
      recordingId?: string | null;
      projectId?: string | null;
      operationType: 'read' | 'write';
    }
  ) => Promise<{
    allowed: boolean;
    status: number;
    message: string;
    record?: any;
  }>;
  resolveUserContext: (req: any) => Promise<{
    userId: string;
    email: string;
    plan: string;
  }>;
  admitExpensiveOperation: (
    req: any,
    res: express.Response,
    bucket: string
  ) => { release: () => void } | null;
  trackAIUsage: (params: any) => Promise<void>;
  executeMeteredAi: <T>(
    req: any,
    res: express.Response,
    userId: string,
    featureName: string,
    fn: () => Promise<T>
  ) => Promise<{ ok: true; value: T } | { ok: false; handled: true }>;
}

export function createAutomatedTaggingHandler(deps: AutomatedTaggingHandlerDeps) {
  const {
    db,
    aiGen,
    verifyAiResourceAccess,
    resolveUserContext,
    admitExpensiveOperation,
    trackAIUsage,
    executeMeteredAi,
  } = deps;

  return async (req: any, res: express.Response) => {
    const {
      transcript,
      recordingId,
      projectId,
      autoApply = false,
      autoCreateTasks = false,
    } = req.body || {};

    const cleanProjectId = typeof projectId === 'string' ? projectId.trim() : '';
    const cleanRecordingId = typeof recordingId === 'string' ? recordingId.trim() : '';
    const wantsAutoApply = autoApply === true;
    const wantsAutoCreateTasks = autoCreateTasks === true;
    const isMutationRequest = wantsAutoApply || wantsAutoCreateTasks;

    if (!req.user || !req.user.uid) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required.' });
    }

    // 1. Authorization & resource validation
    let projectData: any = null;
    if (isMutationRequest) {
      if (!cleanProjectId) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'projectId is required when autoApply or autoCreateTasks is enabled.',
        });
      }

      const projAccess = await resolveProjectAccess(db, req.user, cleanProjectId, {
        requiredPermission: 'EDIT_CONTENT',
      });
      if (!projAccess.hasAccess || !projAccess.permissions?.canEditContent) {
        if (projAccess.notFound) {
          return res.status(404).json({ error: 'Not Found', message: 'Project not found.' });
        }
        return res.status(403).json({
          error: 'Forbidden',
          message: projAccess.mfaRequired
            ? 'MFA verification is required to modify tasks in this project.'
            : 'Permission denied: EDIT_CONTENT permission required to modify project tasks.',
          ...(projAccess.mfaRequired ? { mfaRequired: true } : {}),
        });
      }
      projectData = (projAccess as any).project || null;

      if (cleanRecordingId) {
        const recAccess = await verifyAiResourceAccess(req.user, {
          recordingId: cleanRecordingId,
          projectId: cleanProjectId,
          operationType: 'write',
        });
        if (!recAccess.allowed) {
          return res.status(recAccess.status).json({ error: 'Forbidden', message: recAccess.message });
        }
        const recData = recAccess.record || {};
        const belongsToProject =
          recData.projectId === cleanProjectId ||
          (Array.isArray(recData.projectIds) && recData.projectIds.includes(cleanProjectId));
        if (!belongsToProject) {
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Recording does not belong to the specified project.',
          });
        }
      }
    } else {
      if (!cleanProjectId && !cleanRecordingId) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Either projectId or recordingId is required.',
        });
      }

      const accessCheck = await verifyAiResourceAccess(req.user, {
        recordingId: cleanRecordingId || undefined,
        projectId: cleanProjectId || undefined,
        operationType: 'read',
      });
      if (!accessCheck.allowed) {
        return res.status(accessCheck.status).json({ error: 'Forbidden', message: accessCheck.message });
      }
      if (cleanRecordingId && cleanProjectId) {
        const recData = accessCheck.record || {};
        const belongsToProject =
          recData.projectId === cleanProjectId ||
          (Array.isArray(recData.projectIds) && recData.projectIds.includes(cleanProjectId));
        if (!belongsToProject) {
          return res.status(403).json({
            error: 'Forbidden',
            message: 'Recording does not belong to the specified project.',
          });
        }
      }
    }

    if (!transcript || (Array.isArray(transcript) && transcript.length === 0)) {
      return res.status(400).json({ error: 'Missing transcript data for automated tagging' });
    }

    const userCtx = await resolveUserContext(req);
    const userId = userCtx.userId;
    const email = userCtx.email;
    const plan = userCtx.plan;

    const start = Date.now();
    const model = 'gemini-3-flash-preview';
    const featureName = 'Automated Member Tagging';

    const slot = admitExpensiveOperation(req, res, 'ai');
    if (!slot) return;

    try {
      let transcriptText = '';
      if (Array.isArray(transcript)) {
        transcriptText = transcript.map((s: any) => `${s.speaker || 'Speaker'}: ${s.text || ''}`).join('\n');
      } else {
        transcriptText = String(transcript);
      }

      // 2. Load authoritative project, member roster, and existing tasks from Firestore (never trust client teamMembers/tasks)
      let authoritativeOrgId: string | null = null;
      const resolvedMembers: Array<{ name: string; email: string; role?: string; uid?: string }> = [];
      let resolvedTasks: Array<{
        id: string;
        title: string;
        description?: string;
        assigneeEmail?: string;
        assigneeName?: string;
        status?: string;
        dueDate?: string;
      }> = [];

      if (cleanProjectId) {
        const [membersSnap, projectDoc, tasksSnap] = await Promise.all([
          db.collection('projectMembers').where('projectId', '==', cleanProjectId).limit(100).get(),
          projectData ? Promise.resolve(null) : db.collection('projects').doc(cleanProjectId).get(),
          db.collection('tasks').where('projectId', '==', cleanProjectId).limit(100).get(),
        ]);

        if (!projectData && projectDoc?.exists) {
          projectData = projectDoc.data() || {};
        }
        authoritativeOrgId = projectData?.organizationId || projectData?.orgId || null;

        if (projectData?.ownerEmail) {
          const normOwner = normalizeEmail(projectData.ownerEmail);
          if (normOwner) {
            resolvedMembers.push({
              name: projectData.ownerName || normOwner.split('@')[0] + ' (Owner)',
              email: normOwner,
              role: 'owner',
              uid: projectData.userId || projectData.ownerId || '',
            });
          }
        }

        if (Array.isArray(projectData?.members)) {
          for (const m of projectData.members) {
            if (!validateProjectMemberStatus(m).valid) continue;
            const norm = normalizeEmail(m?.email);
            if (norm && !resolvedMembers.some(rm => rm.email === norm)) {
              resolvedMembers.push({
                name: m.displayName || m.name || norm.split('@')[0],
                email: norm,
                role: m.role || 'member',
                uid: m.uid || m.userId || '',
              });
            }
          }
        }

        membersSnap.docs.forEach(doc => {
          const data = doc.data() || {};
          if (!validateProjectMemberStatus(data).valid) return;
          const norm = normalizeEmail(data.email);
          if (norm && !resolvedMembers.some(rm => rm.email === norm)) {
            resolvedMembers.push({
              name: data.displayName || data.name || norm.split('@')[0],
              email: norm,
              role: data.role || 'member',
              uid: data.userId || data.uid || '',
            });
          }
        });

        resolvedTasks = tasksSnap.docs.map(doc => {
          const d = doc.data() || {};
          return {
            id: doc.id,
            title: d.title || 'Untitled Task',
            description: d.description || '',
            assigneeEmail: (d.assigneeEmail || '').toLowerCase(),
            assigneeName: d.assigneeName || '',
            status: d.status || 'pending',
            dueDate: d.dueDate || '',
          };
        });
      }

      const membersPromptSection = resolvedMembers.length > 0
        ? `\nKNOWN TEAM MEMBERS ON THIS PROJECT:\n` +
          resolvedMembers.map(m => `- Name: "${m.name}", Email: "${m.email}", Role: "${m.role || 'Member'}", UID: "${m.uid}"`).join('\n')
        : `\nNO PRE-CONFIGURED TEAM MEMBER ROSTER. Extract explicit names, mentions, and email addresses directly from the transcript conversation.\n`;

      const tasksPromptSection = resolvedTasks.length > 0
        ? `\nEXISTING PROJECT TASKS IN DATABASE:\n` +
          resolvedTasks.map(t => `- Task ID: "${t.id}", Title: "${t.title}", Current Assignee: "${t.assigneeEmail || 'Unassigned'}", Status: "${t.status}", Due Date: "${t.dueDate || 'None'}"`).join('\n')
        : `\nNO EXISTING TASKS SUPPLIED. Identify newly mentioned commitments or deliverables that should be tracked as tasks.\n`;

      const runTaggingModel = () =>
        aiGen.models.generateContent({
          model,
          contents: [
            {
              parts: [
                {
                  text: `You are an expert AI meeting coordinator and automated project execution officer.
Your mission is to perform automated team member mention detection and task assignment from the following meeting transcript.

OBJECTIVES:
1. Detect every mention or conversational commitment where a team member:
   - Is assigned or volunteered for a specific task, deliverable, or action item.
   - Verbally commits to an outcome (e.g., "I'll handle the API schema", "Sarah, can you take the QA audit?").
   - Is referenced as the designated lead or owner of a milestone.
2. Match the mentioned individual with high precision to the KNOWN TEAM MEMBERS list (matching by name, nickname, email, or role).
3. If an existing task in the EXISTING PROJECT TASKS list corresponds to the discussion, map the mention to that specific Task ID.
4. If the action item is brand new and not yet in the tasks list, formulate a concise, professional Task Title and leave taskId empty ("").
5. Extract the verbatim quote from the transcript proving the assignment.
6. Extract any agreed-upon deadline or target date if mentioned (e.g., "by Friday", "end of month", "tomorrow", or "YYYY-MM-DD").
7. Assign a confidence score from 0.0 to 1.0 (only include detections with confidence >= 0.65).

${membersPromptSection}
${tasksPromptSection}

TRANSCRIPT:
${transcriptText}`,
                },
              ],
            },
          ],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                summaryOfMentions: { type: Type.STRING },
                detections: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      memberEmail: { type: Type.STRING, description: 'Email address of the tagged team member (lowercase)' },
                      memberName: { type: Type.STRING, description: 'Display name of the tagged team member' },
                      memberUid: { type: Type.STRING, description: 'UID of the team member if known from list, else empty' },
                      taskId: { type: Type.STRING, description: 'Task ID if matching an existing task, else empty string' },
                      taskTitle: { type: Type.STRING, description: 'Title of the task being assigned or created' },
                      actionDescription: { type: Type.STRING, description: 'Action item description or scope' },
                      transcriptQuote: { type: Type.STRING, description: 'Exact excerpt or quote from the transcript' },
                      confidence: { type: Type.NUMBER, description: 'Confidence score between 0.0 and 1.0' },
                      detectedDeadline: { type: Type.STRING, description: 'Due date or deadline if specified, else empty string' },
                    },
                    required: ['memberEmail', 'memberName', 'taskTitle', 'transcriptQuote', 'confidence'],
                  },
                },
              },
              required: ['detections'],
            },
          },
        });

      if (typeof executeMeteredAi !== 'function') {
        return res.status(500).json({
          error: 'AI_METERING_UNAVAILABLE',
          code: 'AI_METERING_UNAVAILABLE',
          message: 'AI metering wrapper is required and not configured.',
        });
      }

      const meteredAi = await executeMeteredAi(req, res, userId, featureName, runTaggingModel);
      if (!meteredAi.ok) return;
      const response = meteredAi.value;

      const parsed = JSON.parse(response.text || '{}');
      const rawDetections = Array.isArray(parsed.detections) ? parsed.detections : [];

      const normalizedDetections: Array<Record<string, any>> = rawDetections.map((det: any) => {
        const detEmail = normalizeEmail(det.memberEmail);
        const foundMember =
          (detEmail ? resolvedMembers.find(m => m.email === detEmail) : undefined) ||
          resolvedMembers.find(m =>
            (det.memberName && m.name.toLowerCase().includes(String(det.memberName).toLowerCase())) ||
            (det.memberName && String(det.memberName).toLowerCase().includes(m.name.toLowerCase()))
          );

        return {
          memberEmail: foundMember ? foundMember.email : detEmail,
          memberName: foundMember ? foundMember.name : (det.memberName || 'Team Member'),
          memberUid: foundMember ? (foundMember.uid || '') : '',
          taskId: typeof det.taskId === 'string' ? det.taskId.trim() : '',
          taskTitle: typeof det.taskTitle === 'string' && det.taskTitle.trim() ? det.taskTitle.trim() : 'Assigned Action Item',
          actionDescription: typeof det.actionDescription === 'string' ? det.actionDescription : '',
          transcriptQuote: typeof det.transcriptQuote === 'string' ? det.transcriptQuote : '',
          confidence: typeof det.confidence === 'number' ? det.confidence : 0.85,
          detectedDeadline: typeof det.detectedDeadline === 'string' ? det.detectedDeadline : '',
          applied: false,
        };
      });

      const transcriptHash = crypto.createHash('sha256').update(transcriptText).digest('hex').slice(0, 16);
      const rawIdempotencyKey = typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey.trim() : '';
      const idempotencyScope = rawIdempotencyKey || cleanRecordingId || transcriptHash;

      const updatedTaskIds: string[] = [];
      const createdTaskIds: string[] = [];
      const failedItems: Array<{ taskId?: string; taskTitle: string; reason: string; statusCode: number; errorCode?: string }> = [];

      // 3. Apply mutations ONLY when explicitly requested AND authorized
      if (wantsAutoApply && cleanProjectId) {
        for (const det of normalizedDetections) {
          const isUpdate = Boolean(det.taskId);
          if (!isUpdate && !wantsAutoCreateTasks) {
            continue;
          }

          // Authoritative assignee validation (never trust LLM or caller-supplied teamMembers)
          const candidateEmail = normalizeEmail(det.memberEmail);
          if (!candidateEmail) {
            const reason = 'Missing or invalid assignee email.';
            det.error = reason;
            failedItems.push({ taskId: det.taskId || undefined, taskTitle: det.taskTitle, reason, statusCode: 400 });
            continue;
          }

          const eligibility = await verifyEligibleAssignee(db, cleanProjectId, projectData, candidateEmail);
          if (!eligibility.eligible) {
            const reason = eligibility.message || `Assignee "${candidateEmail}" is not an eligible member of this project.`;
            det.error = reason;
            failedItems.push({ taskId: det.taskId || undefined, taskTitle: det.taskTitle, reason, statusCode: 400 });
            continue;
          }

          const rosterMatch = resolvedMembers.find(m => m.email === candidateEmail);
          const authoritativeEmail = candidateEmail;
          const authoritativeName = eligibility.memberName || rosterMatch?.name || det.memberName || authoritativeEmail.split('@')[0];
          const authoritativeUid = eligibility.memberUid || rosterMatch?.uid || '';

          det.memberEmail = authoritativeEmail;
          det.memberName = authoritativeName;
          det.memberUid = authoritativeUid;

          const nowIso = new Date().toISOString();

          if (isUpdate) {
            const cleanTaskId = det.taskId;
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanTaskId)) {
              const reason = 'Invalid task ID format.';
              det.error = reason;
              failedItems.push({ taskId: cleanTaskId, taskTitle: det.taskTitle, reason, statusCode: 400 });
              continue;
            }

            let wasReused = false;
            let updateTxAttempt = 0;
            try {
              await db.runTransaction(async (transaction) => {
                updateTxAttempt++;
                if (
                  process.env.NODE_ENV === 'test' &&
                  (process.env.LOCAL_EMULATOR_MODE === 'true' || process.env.ENTERPRISE_OCC_TEST_MODE === 'true') &&
                  typeof (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__ === 'function'
                ) {
                  await (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__({
                    txAttempt: updateTxAttempt,
                    mode: 'update',
                    taskId: cleanTaskId,
                    projectId: cleanProjectId,
                    actorUid: req.user.uid,
                    transcript: transcriptText,
                  });
                }
                const txProjAccess = await resolveProjectAccess(db, req.user, cleanProjectId, {
                  requiredPermission: 'EDIT_CONTENT',
                  transaction,
                });
                if (
                  process.env.NODE_ENV === 'test' &&
                  (process.env.LOCAL_EMULATOR_MODE === 'true' || process.env.ENTERPRISE_OCC_TEST_MODE === 'true') &&
                  typeof (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__ === 'function'
                ) {
                  await (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__({
                    txAttempt: updateTxAttempt,
                    mode: 'update',
                    taskId: cleanTaskId,
                    projectId: cleanProjectId,
                    hasAccess: txProjAccess.hasAccess,
                    canEditContent: Boolean(txProjAccess.permissions?.canEditContent),
                    role: txProjAccess.role ?? null,
                  });
                }
                if (!txProjAccess.hasAccess || !txProjAccess.permissions?.canEditContent) {
                  if (txProjAccess.notFound) {
                    const err: any = new Error('Project not found.');
                    err.statusCode = 404;
                    err.errorCode = 'PROJECT_NOT_FOUND';
                    throw err;
                  }
                  const err: any = new Error(
                    txProjAccess.mfaRequired
                      ? 'MFA verification is required to modify tasks in this project.'
                      : 'Permission denied: EDIT_CONTENT permission required to modify project tasks.'
                  );
                  err.statusCode = 403;
                  err.errorCode = 'FORBIDDEN';
                  throw err;
                }

                const freshProjectData = txProjAccess.project;
                if (!freshProjectData || typeof freshProjectData !== 'object') {
                  const err: any = new Error('Project not found.');
                  err.statusCode = 404;
                  err.errorCode = 'PROJECT_NOT_FOUND';
                  throw err;
                }
                const rawFreshOrgId = freshProjectData.organizationId ?? freshProjectData.orgId ?? null;
                const freshAuthOrgId =
                  typeof rawFreshOrgId === 'string' && rawFreshOrgId.trim() ? rawFreshOrgId.trim() : null;

                const taskRef = db.collection('tasks').doc(cleanTaskId);
                const projTaskRef = db.collection('projectTasks').doc(cleanTaskId);
                const notifId = `notif_tag_upd_${crypto
                  .createHash('sha256')
                  .update(`${cleanProjectId}:${cleanTaskId}:${authoritativeEmail}:${idempotencyScope}`)
                  .digest('hex')
                  .slice(0, 24)}`;
                const notifRef = db.collection('notifications').doc(notifId);

                const [taskSnap, projTaskSnap, existingNotifSnap] = await Promise.all([
                  transaction.get(taskRef),
                  transaction.get(projTaskRef),
                  transaction.get(notifRef),
                ]);

                if (!taskSnap.exists && !projTaskSnap.exists) {
                  const err: any = new Error('Target task not found.');
                  err.statusCode = 404;
                  err.errorCode = 'TASK_NOT_FOUND';
                  throw err;
                }

                const validateMirrorOwnership = (docData: Record<string, any>, label: 'tasks' | 'projectTasks') => {
                  const docProjectId = typeof docData.projectId === 'string' ? docData.projectId.trim() : '';
                  if (!docProjectId || docProjectId !== cleanProjectId) {
                    const err: any = new Error(`Cross-project task update rejected (${label}).`);
                    err.statusCode = 403;
                    err.errorCode = 'CROSS_PROJECT_FORBIDDEN';
                    throw err;
                  }

                  const docId = typeof docData.id === 'string' ? docData.id.trim() : '';
                  if (docId && docId !== cleanTaskId) {
                    const err: any = new Error(`Task identity mismatch (${label}).`);
                    err.statusCode = 403;
                    err.errorCode = 'TASK_IDENTITY_MISMATCH';
                    throw err;
                  }

                  const rawDocOrgId = docData.organizationId !== undefined ? docData.organizationId : docData.orgId;
                  if (rawDocOrgId !== undefined && rawDocOrgId !== null && typeof rawDocOrgId !== 'string') {
                    const err: any = new Error(`Invalid task organization metadata (${label}).`);
                    err.statusCode = 403;
                    err.errorCode = 'INVALID_TASK_ORG';
                    throw err;
                  }
                  const docOrgId = typeof rawDocOrgId === 'string' && rawDocOrgId.trim() ? rawDocOrgId.trim() : null;
                  if (docOrgId !== freshAuthOrgId) {
                    const err: any = new Error(`Task organization mismatch (${label}).`);
                    err.statusCode = 403;
                    err.errorCode = 'TASK_ORG_MISMATCH';
                    throw err;
                  }
                };

                const taskData = taskSnap.exists ? (taskSnap.data() || {}) : null;
                const projTaskData = projTaskSnap.exists ? (projTaskSnap.data() || {}) : null;
                const existingData = (taskData || projTaskData) as Record<string, any>;

                validateMirrorOwnership(existingData, taskData ? 'tasks' : 'projectTasks');

                if (isTerminalResolution(existingData)) {
                  const err: any = new Error('Terminal superseded or cancelled tasks cannot be modified.');
                  err.statusCode = 409;
                  err.errorCode = 'TERMINAL_TASK_IMMUTABLE';
                  throw err;
                }
                if (isFulfilledCompleted(existingData) || isTerminalTask(existingData)) {
                  const err: any = new Error('Completed tasks cannot be modified.');
                  err.statusCode = 409;
                  err.errorCode = 'TERMINAL_TASK_IMMUTABLE';
                  throw err;
                }

                const txEligibility = await verifyEligibleAssignee(
                  db,
                  cleanProjectId,
                  freshProjectData,
                  candidateEmail,
                  transaction
                );
                if (!txEligibility.eligible) {
                  const err: any = new Error(
                    txEligibility.message || `Assignee "${candidateEmail}" is no longer eligible for this project.`
                  );
                  err.statusCode = 400;
                  err.errorCode = 'INVALID_ASSIGNEE';
                  throw err;
                }

                const txAuthoritativeName = txEligibility.memberName || authoritativeName;
                const txAuthoritativeUid = txEligibility.memberUid || authoritativeUid;

                const existingHistory = Array.isArray(existingData.activityHistory) ? [...existingData.activityHistory] : [];
                const activityId = `tag_${notifId.slice(-12)}`;
                const alreadyRecordedActivity = existingHistory.some(
                  (a: any) => a && (a.id === activityId || a.idempotencyKey === notifId)
                );

                let normalizedDueDate = '';
                if (det.detectedDeadline) {
                  const dateCheck = validateTaskDates(existingData.startDate, det.detectedDeadline);
                  if (dateCheck.valid && dateCheck.normalizedDueDate) {
                    normalizedDueDate = dateCheck.normalizedDueDate;
                  }
                }

                if (
                  alreadyRecordedActivity &&
                  existingNotifSnap.exists &&
                  existingData.assigneeEmail === authoritativeEmail &&
                  (!normalizedDueDate || existingData.dueDate === normalizedDueDate)
                ) {
                  wasReused = true;
                  return;
                }

                const nextHistory = alreadyRecordedActivity
                  ? existingHistory
                  : [
                      ...existingHistory,
                      {
                        id: activityId,
                        idempotencyKey: notifId,
                        action: 'automated_tagging',
                        performedBy: 'EchoNote AI (Automated Tagging)',
                        timestamp: nowIso,
                        details: `Auto-assigned to ${txAuthoritativeName} (${authoritativeEmail}) from meeting transcript mention. Quote: "${det.transcriptQuote}"`,
                      },
                    ];

                const taskOrganizationId = freshAuthOrgId;
                const updatePayload: Record<string, any> = {
                  assigneeEmail: authoritativeEmail,
                  assigneeName: txAuthoritativeName,
                  assigneeId: txAuthoritativeUid,
                  organizationId: taskOrganizationId,
                  updatedAt: nowIso,
                  activityHistory: nextHistory,
                };
                if (normalizedDueDate) {
                  updatePayload.dueDate = normalizedDueDate;
                }

                const fullMerged = {
                  ...existingData,
                  ...updatePayload,
                  id: cleanTaskId,
                  projectId: cleanProjectId,
                  organizationId: taskOrganizationId,
                };

                if (
                  process.env.NODE_ENV === 'test' &&
                  (process.env.LOCAL_EMULATOR_MODE === 'true' || process.env.ENTERPRISE_OCC_TEST_MODE === 'true') &&
                  typeof (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__ === 'function'
                ) {
                  await (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__({
                    txAttempt: updateTxAttempt,
                    mode: 'update',
                    taskId: cleanTaskId,
                    projectId: cleanProjectId,
                    actorUid: req.user.uid,
                    transcript: transcriptText,
                  });
                }

                if (taskSnap.exists) {
                  transaction.set(taskRef, updatePayload, { merge: true });
                } else {
                  transaction.set(taskRef, fullMerged);
                }

                if (!existingNotifSnap.exists) {
                  transaction.set(notifRef, {
                    id: notifId,
                    userId: txAuthoritativeUid,
                    userEmail: authoritativeEmail,
                    title: 'Task Assigned from Meeting',
                    message: `EchoNote AI detected your mention in the meeting transcript and assigned you "${det.taskTitle}". Quote: "${det.transcriptQuote}"`,
                    projectId: cleanProjectId,
                    organizationId: taskOrganizationId,
                    taskId: cleanTaskId,
                    type: 'info',
                    isRead: false,
                    idempotencyKey: notifId,
                    createdAt: FieldValue.serverTimestamp(),
                  });
                }
              });

              updatedTaskIds.push(cleanTaskId);
              det.applied = true;
              if (wasReused) det.reused = true;
            } catch (updateErr: any) {
              const statusCode = typeof updateErr?.statusCode === 'number' ? updateErr.statusCode : 500;
              const errorCode = typeof updateErr?.errorCode === 'string' ? updateErr.errorCode : undefined;
              const reason = statusCode < 500 ? updateErr.message : 'Failed to persist task update.';
              console.warn(`[automated-tagging] Failed updating task ${cleanTaskId}:`, updateErr);
              det.applied = false;
              det.error = reason;
              failedItems.push({ taskId: cleanTaskId, taskTitle: det.taskTitle, reason, statusCode, ...(errorCode ? { errorCode } : {}) });
            }
          } else if (wantsAutoCreateTasks) {
            const titleCheck = validateTaskTitle(det.taskTitle);
            if (!titleCheck.valid || !titleCheck.normalizedTitle) {
              const reason = titleCheck.error || 'Task title must be between 1 and 300 characters.';
              det.error = reason;
              failedItems.push({ taskTitle: det.taskTitle || '', reason, statusCode: 400, errorCode: 'INVALID_TASK_TITLE' });
              continue;
            }
            const cleanTaskTitle = titleCheck.normalizedTitle;
            const dateCheck = det.detectedDeadline ? validateTaskDates(undefined, det.detectedDeadline) : { valid: false, normalizedDueDate: '' };
            const normalizedDueDate = dateCheck.valid && dateCheck.normalizedDueDate ? dateCheck.normalizedDueDate : '';

            try {
              const deterministicTaskId = `task_tag_${crypto
                .createHash('sha256')
                .update(`${cleanProjectId}:${idempotencyScope}:${cleanTaskTitle.toLowerCase()}:${authoritativeEmail}`)
                .digest('hex')
                .slice(0, 24)}`;
              const newTaskRef = db.collection('tasks').doc(deterministicTaskId);
              const newProjTaskRef = db.collection('projectTasks').doc(deterministicTaskId);
              const notifId = `notif_tag_new_${deterministicTaskId}`;
              const notifRef = db.collection('notifications').doc(notifId);
              const projRef = db.collection('projects').doc(cleanProjectId);

              let wasReused = false;
              let createTxAttempt = 0;
              await db.runTransaction(async (transaction) => {
                createTxAttempt++;
                if (
                  process.env.NODE_ENV === 'test' &&
                  (process.env.LOCAL_EMULATOR_MODE === 'true' || process.env.ENTERPRISE_OCC_TEST_MODE === 'true') &&
                  typeof (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__ === 'function'
                ) {
                  await (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__({
                    txAttempt: createTxAttempt,
                    mode: 'create',
                    taskId: deterministicTaskId,
                    projectId: cleanProjectId,
                    actorUid: req.user.uid,
                    transcript: transcriptText,
                  });
                }
                const txProjAccess = await resolveProjectAccess(db, req.user, cleanProjectId, {
                  requiredPermission: 'EDIT_CONTENT',
                  transaction,
                });
                if (
                  process.env.NODE_ENV === 'test' &&
                  (process.env.LOCAL_EMULATOR_MODE === 'true' || process.env.ENTERPRISE_OCC_TEST_MODE === 'true') &&
                  typeof (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__ === 'function'
                ) {
                  await (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_AUTH__({
                    txAttempt: createTxAttempt,
                    mode: 'create',
                    taskId: deterministicTaskId,
                    projectId: cleanProjectId,
                    hasAccess: txProjAccess.hasAccess,
                    canEditContent: Boolean(txProjAccess.permissions?.canEditContent),
                    role: txProjAccess.role ?? null,
                  });
                }
                if (!txProjAccess.hasAccess || !txProjAccess.permissions?.canEditContent) {
                  if (txProjAccess.notFound) {
                    const err: any = new Error('Project not found.');
                    err.statusCode = 404;
                    err.errorCode = 'PROJECT_NOT_FOUND';
                    throw err;
                  }
                  const err: any = new Error(
                    txProjAccess.mfaRequired
                      ? 'MFA verification is required to modify tasks in this project.'
                      : 'Permission denied: EDIT_CONTENT permission required to modify project tasks.'
                  );
                  err.statusCode = 403;
                  err.errorCode = 'FORBIDDEN';
                  throw err;
                }

                const freshProjectData = txProjAccess.project;
                if (!freshProjectData || typeof freshProjectData !== 'object') {
                  const err: any = new Error('Project not found.');
                  err.statusCode = 404;
                  err.errorCode = 'PROJECT_NOT_FOUND';
                  throw err;
                }
                const rawFreshOrgId = freshProjectData.organizationId ?? freshProjectData.orgId ?? null;
                const freshAuthOrgId =
                  typeof rawFreshOrgId === 'string' && rawFreshOrgId.trim() ? rawFreshOrgId.trim() : null;

                const [existingTaskSnap, existingProjTaskSnap, existingNotifSnap] = await Promise.all([
                  transaction.get(newTaskRef),
                  transaction.get(newProjTaskRef),
                  transaction.get(notifRef),
                ]);

                const txEligibility = await verifyEligibleAssignee(
                  db,
                  cleanProjectId,
                  freshProjectData,
                  candidateEmail,
                  transaction
                );
                if (!txEligibility.eligible) {
                  const err: any = new Error(
                    txEligibility.message || `Assignee "${candidateEmail}" is no longer eligible for this project.`
                  );
                  err.statusCode = 400;
                  err.errorCode = 'INVALID_ASSIGNEE';
                  throw err;
                }

                const txAuthoritativeName = txEligibility.memberName || authoritativeName;
                const txAuthoritativeUid = txEligibility.memberUid || authoritativeUid;

                if (existingTaskSnap.exists || existingProjTaskSnap.exists) {
                  const tData = existingTaskSnap.exists ? existingTaskSnap.data() || {} : null;
                  const pData = existingProjTaskSnap.exists ? existingProjTaskSnap.data() || {} : null;
                  const existingDoc = (tData || pData) as Record<string, any>;
                  if (existingDoc.projectId !== cleanProjectId) {
                    const err: any = new Error('Cross-project task collision rejected.');
                    err.statusCode = 403;
                    err.errorCode = 'CROSS_PROJECT_FORBIDDEN';
                    throw err;
                  }
                  const rawExistingOrgId = existingDoc.organizationId !== undefined ? existingDoc.organizationId : existingDoc.orgId;
                  const existingOrgId = typeof rawExistingOrgId === 'string' && rawExistingOrgId.trim() ? rawExistingOrgId.trim() : null;
                  if (existingOrgId !== freshAuthOrgId) {
                    const err: any = new Error('Task organization mismatch.');
                    err.statusCode = 403;
                    err.errorCode = 'TASK_ORG_MISMATCH';
                    throw err;
                  }
                  wasReused = true;
                  return;
                }

                const newTaskData: Record<string, any> = {
                  id: deterministicTaskId,
                  projectId: cleanProjectId,
                  organizationId: freshAuthOrgId,
                  title: cleanTaskTitle,
                  description: (det.actionDescription || '') + `\n\n[Auto-created via meeting mention]: "${det.transcriptQuote}"`,
                  assigneeEmail: authoritativeEmail,
                  assigneeName: txAuthoritativeName,
                  assigneeId: txAuthoritativeUid,
                  status: 'pending',
                  priority: 'medium',
                  dueDate: normalizedDueDate,
                  subTasks: [],
                  activityHistory: [
                    {
                      id: crypto.randomBytes(6).toString('hex'),
                      action: 'automated_tagging',
                      performedBy: 'EchoNote AI (Automated Tagging)',
                      timestamp: nowIso,
                      details: `Task auto-created and assigned to ${txAuthoritativeName} (${authoritativeEmail}) based on transcript mention.`,
                    },
                  ],
                  createdBy: req.user.uid,
                  creatorEmail: req.user.email || email || '',
                  createdAt: nowIso,
                  updatedAt: nowIso,
                };

                if (
                  process.env.NODE_ENV === 'test' &&
                  (process.env.LOCAL_EMULATOR_MODE === 'true' || process.env.ENTERPRISE_OCC_TEST_MODE === 'true') &&
                  typeof (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__ === 'function'
                ) {
                  await (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__({
                    txAttempt: createTxAttempt,
                    mode: 'create',
                    taskId: deterministicTaskId,
                    projectId: cleanProjectId,
                    actorUid: req.user.uid,
                    transcript: transcriptText,
                  });
                }

                transaction.set(newTaskRef, newTaskData);

                if (!existingNotifSnap.exists) {
                  transaction.set(notifRef, {
                    id: notifId,
                    userId: txAuthoritativeUid,
                    userEmail: authoritativeEmail,
                    title: 'New Task Created from Meeting',
                    message: `EchoNote AI created and assigned you task "${cleanTaskTitle}" based on your mention in the transcript. Quote: "${det.transcriptQuote}"`,
                    projectId: cleanProjectId,
                    organizationId: freshAuthOrgId,
                    taskId: deterministicTaskId,
                    type: 'info',
                    isRead: false,
                    idempotencyKey: notifId,
                    createdAt: FieldValue.serverTimestamp(),
                  });
                }
              });

              if (!wasReused) {
                createdTaskIds.push(deterministicTaskId);
              }
              det.taskId = deterministicTaskId;
              det.applied = true;
              if (wasReused) det.reused = true;
            } catch (createErr: any) {
              const statusCode = typeof createErr?.statusCode === 'number' ? createErr.statusCode : 500;
              const errorCode = typeof createErr?.errorCode === 'string' ? createErr.errorCode : undefined;
              const reason = statusCode < 500 ? createErr.message : 'Failed to create task.';
              console.warn('[automated-tagging] Failed creating new task:', createErr);
              det.applied = false;
              det.error = reason;
              failedItems.push({ taskTitle: cleanTaskTitle, reason, statusCode, ...(errorCode ? { errorCode } : {}) });
            }
          }
        }
      }

      const inputTokens = response.usageMetadata?.promptTokenCount || 0;
      const outputTokens = response.usageMetadata?.candidatesTokenCount || 0;
      const duration = Date.now() - start;

      await trackAIUsage({
        userId,
        email,
        plan,
        featureName,
        modelUsed: model,
        inputTokens,
        outputTokens,
        requestDuration: duration,
        status: 'success',
      });

      // If autoApply was requested and every attempted mutation failed, fail closed with accurate status
      if (wantsAutoApply && updatedTaskIds.length === 0 && createdTaskIds.length === 0 && failedItems.length > 0) {
        const hasForbidden = failedItems.some(f => f.statusCode === 403);
        const hasConflict = !hasForbidden && failedItems.some(f => f.statusCode === 409);
        const hasNotFound = !hasForbidden && !hasConflict && failedItems.some(f => f.statusCode === 404);
        const hasServerErr = !hasForbidden && !hasConflict && !hasNotFound && failedItems.some(f => f.statusCode >= 500);
        const statusCode = hasForbidden ? 403 : hasConflict ? 409 : hasNotFound ? 404 : hasServerErr ? 500 : 400;
        const primaryFailure = failedItems.find(f => f.statusCode === statusCode) || failedItems[0];
        return res.status(statusCode).json({
          success: false,
          error:
            statusCode === 403
              ? 'Forbidden'
              : statusCode === 409
                ? 'Conflict'
                : statusCode === 404
                  ? 'Not Found'
                  : statusCode >= 500
                    ? 'Internal Server Error'
                    : 'Bad Request',
          ...(primaryFailure.errorCode ? { code: primaryFailure.errorCode } : {}),
          message: primaryFailure.reason,
          summaryOfMentions: parsed.summaryOfMentions || `Detected ${normalizedDetections.length} assignment mentions in transcript.`,
          detections: normalizedDetections,
          updatedTasksCount: 0,
          createdTasksCount: 0,
          updatedTaskIds: [],
          createdTaskIds: [],
          failedCount: failedItems.length,
          failedItems: failedItems.map(({ taskId, taskTitle, reason, errorCode }) => ({
            taskId,
            taskTitle,
            reason,
            ...(errorCode ? { code: errorCode } : {}),
          })),
        });
      }

      return res.json({
        success: true,
        autoApply: wantsAutoApply,
        summaryOfMentions: parsed.summaryOfMentions || `Detected ${normalizedDetections.length} assignment mentions in transcript.`,
        detections: normalizedDetections,
        updatedTasksCount: updatedTaskIds.length,
        createdTasksCount: createdTaskIds.length,
        updatedTaskIds,
        createdTaskIds,
        failedCount: failedItems.length,
        ...(failedItems.length > 0
          ? { failedItems: failedItems.map(({ taskId, taskTitle, reason }) => ({ taskId, taskTitle, reason })) }
          : {}),
        message: !wantsAutoApply
          ? `Detected ${normalizedDetections.length} mention(s) in preview mode (no database changes applied).`
          : updatedTaskIds.length === 0 && createdTaskIds.length === 0
            ? `Detected ${normalizedDetections.length} mention(s); 0 tasks were updated or created.`
            : `Successfully detected ${normalizedDetections.length} mentions and persisted ${updatedTaskIds.length} update(s) and ${createdTaskIds.length} new task(s).`,
      });
    } catch (error: any) {
      console.error(`[AI Endpoint Error] ${featureName}:`, error);
      const duration = Date.now() - start;
      await trackAIUsage({
        userId,
        email,
        plan,
        featureName,
        modelUsed: model,
        inputTokens: 0,
        outputTokens: 0,
        requestDuration: duration,
        status: 'failure',
      });
      return res.status(500).json({ error: error?.message || 'Failed to perform automated tagging from transcript' });
    } finally {
      slot.release();
    }
  };
}
