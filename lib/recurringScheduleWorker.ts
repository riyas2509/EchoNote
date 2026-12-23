import { queueReportDeliveries } from './recurringReportDeliveryService.ts';
/**
 * Requirement 24.4 - Recurring Schedule Execution Worker & Report Pipeline
 *
 * Implements:
 * 1. POST /api/internal/reports/process-recurring worker endpoint.
 * 2. Idempotent occurrence state machine with lease claiming, expiry, and fencing tokens.
 * 3. Report generation pipeline reusing services/reportService.ts builders (pptx/xlsx).
 * 4. Safe report artifact persistence to Firebase Admin Storage & generatedReports collection.
 * 5. Optional automatic follow-up meeting creation linked to the occurrence.
 * 6. Deterministic nextRunAt schedule advancement and failure recording.
 */

import crypto from 'crypto';
import express from 'express';
import { db, getFirebaseAdminApp } from './firebaseAdmin.ts';
import { calculateNextOccurrence } from './recurrenceScheduling.ts';
import { computeExecutionMetrics, isActiveTask, isTaskOverdue } from './executionMetrics.ts';
import { evaluateFactualExecutionSignals } from './executionSignals.ts';
import { evaluateExecutionRisks } from './executionRisk.ts';
import {
  buildContinuityAwareAgenda,
  renderAgendaText,
} from './followUpAgendaService.ts';
import {
  getRecommendationsCollectionRef,
  MAX_SOURCE_SCAN_DOCS,
} from './followUpRecommendationService.ts';
import {
  collectProjectReportData,
  generateMeetingPowerPoint,
  generateMeetingExcel,
  generateProjectStatusPowerPoint,
  generateProjectStatusExcel,
  generateManagementReviewPowerPoint,
  generateManagementReviewExcel,
  REPORT_BOUNDS,
} from '../services/reportService.ts';
import type {
  RecurringSchedule,
  RecurringScheduleOccurrence,
  GeneratedReportArtifact,
  ProcessRecurringResult,
  ReportFormat,
  FollowUpMeeting,
  FollowUpParticipant,
} from '../types.ts';

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_ACTIVE_MEMBER_STATUSES = new Set(['active']);
const VALID_PARTICIPANT_STATUSES = new Set(['invited', 'accepted', 'declined', 'tentative']);

function isExplicitActiveMemberStatus(status: unknown): boolean {
  return typeof status === 'string' && ALLOWED_ACTIVE_MEMBER_STATUSES.has(status.trim().toLowerCase());
}

export class MembershipVerificationError extends Error {
  code: string;
  override cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'MembershipVerificationError';
    this.code = 'MEMBERSHIP_VERIFICATION_FAILED';
    this.cause = cause;
  }
}

function isValidIanaTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates proposed follow-up recipients against the project's actual membership
 * (owner, active projectMembers, or active orgMembers). Rejects malformed,
 * inactive, and non-member recipients, and fails closed with MembershipVerificationError
 * if Firestore membership queries fail.
 */
export async function resolveVerifiedFollowUpParticipants(
  firestoreDb: any,
  projectId: string,
  projectData: any,
  recipients: unknown,
  transaction?: any
): Promise<{
  verifiedParticipants: FollowUpParticipant[];
  rejectedRecipients: Array<{ email: string; reason: string }>;
}> {
  if (!Array.isArray(recipients) || !projectId || !projectData) {
    return { verifiedParticipants: [], rejectedRecipients: [] };
  }

  const runQuery = async (query: any) => {
    if (transaction && typeof transaction.get === 'function') {
      return transaction.get(query);
    }
    return query.get();
  };

  const verifiedParticipants: FollowUpParticipant[] = [];
  const rejectedRecipients: Array<{ email: string; reason: string }> = [];
  const seenEmails = new Set<string>();

  for (const raw of recipients) {
    const rawEmail = typeof raw === 'string' ? raw : (raw as any)?.email;
    if (typeof rawEmail !== 'string') {
      rejectedRecipients.push({ email: String(raw ?? ''), reason: 'invalid_email_type' });
      continue;
    }
    const cleanEmail = rawEmail.trim().toLowerCase();
    if (!cleanEmail || !EMAIL_FORMAT_REGEX.test(cleanEmail)) {
      rejectedRecipients.push({ email: rawEmail, reason: 'invalid_email_format' });
      continue;
    }
    if (seenEmails.has(cleanEmail)) continue;
    seenEmails.add(cleanEmail);

    const existingObj = typeof raw === 'object' && raw !== null ? (raw as Partial<FollowUpParticipant>) : null;
    const preservedRole = typeof existingObj?.role === 'string' && existingObj.role.trim() ? existingObj.role.trim() : 'participant';
    const preservedStatus =
      existingObj?.status && VALID_PARTICIPANT_STATUSES.has(existingObj.status) ? existingObj.status : 'invited';

    // 1. Check project owner
    if (projectData?.ownerEmail && String(projectData.ownerEmail).toLowerCase() === cleanEmail) {
      verifiedParticipants.push({
        ...(projectData.userId ? { userId: projectData.userId } : {}),
        email: cleanEmail,
        name: projectData.ownerName || cleanEmail.split('@')[0],
        role: preservedRole,
        status: preservedStatus,
      });
      continue;
    }

    // 2. Check embedded projectData.members array (require explicit active status)
    if (Array.isArray(projectData?.members)) {
      const embedded = projectData.members.find((m: any) => m?.email && String(m.email).toLowerCase() === cleanEmail);
      if (embedded) {
        if (!isExplicitActiveMemberStatus(embedded.status)) {
          rejectedRecipients.push({ email: cleanEmail, reason: 'inactive_or_unverified_member_status' });
          continue;
        }
        const uid = embedded.uid || embedded.userId;
        verifiedParticipants.push({
          ...(uid ? { userId: uid } : {}),
          email: cleanEmail,
          name: embedded.displayName || embedded.name || cleanEmail.split('@')[0],
          role: preservedRole,
          status: preservedStatus,
        });
        continue;
      }
    }

    // 3. Query projectMembers collection (do NOT swallow Firestore failures; require explicit active status)
    let pmSnap: any;
    try {
      pmSnap = await runQuery(
        firestoreDb
          .collection('projectMembers')
          .where('projectId', '==', projectId)
          .where('email', '==', cleanEmail)
      );
    } catch (err) {
      throw new MembershipVerificationError(
        `Failed to verify project membership for "${cleanEmail}" in project "${projectId}".`,
        err
      );
    }

    if (!pmSnap.empty) {
      const activeDoc = pmSnap.docs.find((d: any) => isExplicitActiveMemberStatus(d.data()?.status));
      if (!activeDoc) {
        rejectedRecipients.push({ email: cleanEmail, reason: 'inactive_or_unverified_member_status' });
        continue;
      }
      const mData = activeDoc.data();
      verifiedParticipants.push({
        ...(mData.userId ? { userId: mData.userId } : {}),
        email: cleanEmail,
        name: mData.displayName || cleanEmail.split('@')[0],
        role: preservedRole,
        status: preservedStatus,
      });
      continue;
    }

    // 4. If project belongs to an organization, query orgMembers (do NOT swallow Firestore failures)
    const orgId = projectData?.organizationId || projectData?.orgId;
    if (orgId) {
      let orgSnap: any;
      try {
        orgSnap = await runQuery(
          firestoreDb
            .collection('orgMembers')
            .where('orgId', '==', orgId)
            .where('email', '==', cleanEmail)
            .where('status', '==', 'active')
        );
      } catch (err) {
        throw new MembershipVerificationError(
          `Failed to verify organization membership for "${cleanEmail}" in org "${orgId}".`,
          err
        );
      }

      if (!orgSnap.empty) {
        const orgMember = orgSnap.docs[0].data();
        verifiedParticipants.push({
          ...(orgMember.userId ? { userId: orgMember.userId } : {}),
          email: cleanEmail,
          name: orgMember.displayName || cleanEmail.split('@')[0],
          role: preservedRole,
          status: preservedStatus,
        });
        continue;
      }
    }

    rejectedRecipients.push({ email: cleanEmail, reason: 'not_project_or_org_member' });
  }

  return { verifiedParticipants, rejectedRecipients };
}

/**
 * Validates and constructs a complete non-draft `scheduled` FollowUpMeeting record.
 * Rejects incomplete or malformed schedule/meeting metadata instead of silently
 * fabricating critical fields.
 */
export function buildValidatedScheduledFollowUpRecord(params: {
  meetingId: string;
  schedule: RecurringSchedule;
  projectData?: any;
  occurrenceId: string;
  meetingTitle: string;
  scheduledFor: string;
  durationMinutes: unknown;
  verifiedParticipants: FollowUpParticipant[];
  nowIso: string;
}): FollowUpMeeting {
  const {
    meetingId,
    schedule,
    projectData,
    occurrenceId,
    meetingTitle,
    scheduledFor,
    durationMinutes,
    verifiedParticipants,
    nowIso,
  } = params;

  if (!meetingId || typeof meetingId !== 'string' || !meetingId.trim()) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: meetingId is required.');
  }
  if (!schedule?.id || typeof schedule.id !== 'string' || !schedule.id.trim()) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: schedule.id is required.');
  }
  if (!occurrenceId || typeof occurrenceId !== 'string' || !occurrenceId.trim()) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: occurrenceId is required.');
  }
  if (!schedule?.projectId || typeof schedule.projectId !== 'string' || !schedule.projectId.trim()) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: projectId is required.');
  }
  if (projectData !== undefined) {
    if (!projectData || typeof projectData !== 'object') {
      throw new Error('INVALID_SCHEDULED_FOLLOWUP: projectData is invalid.');
    }
    if (projectData.id && projectData.id !== schedule.projectId) {
      throw new Error(`INVALID_SCHEDULED_FOLLOWUP: projectData.id "${projectData.id}" does not match schedule.projectId "${schedule.projectId}".`);
    }
  }
  const cleanTitle = typeof meetingTitle === 'string' ? meetingTitle.trim().slice(0, 200) : '';
  if (!cleanTitle) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: meetingTitle must be a non-empty string.');
  }
  if (!scheduledFor || typeof scheduledFor !== 'string' || isNaN(Date.parse(scheduledFor))) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: scheduledFor must be a valid ISO timestamp.');
  }
  const startMs = Date.parse(scheduledFor);
  if (typeof durationMinutes !== 'number' || !Number.isFinite(durationMinutes) || durationMinutes <= 0 || durationMinutes > 480) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: meetingDurationMinutes must be a finite number between 1 and 480.');
  }
  const timezone = typeof schedule.schedule?.timeZone === 'string' ? schedule.schedule.timeZone.trim() : '';
  if (!timezone || !isValidIanaTimeZone(timezone)) {
    throw new Error(`INVALID_SCHEDULED_FOLLOWUP: Invalid IANA timeZone "${timezone}".`);
  }
  const creatorUid = typeof schedule.createdBy?.uid === 'string' ? schedule.createdBy.uid.trim() : '';
  const creatorName = typeof schedule.createdBy?.name === 'string' ? schedule.createdBy.name.trim() : '';
  const creatorEmail = typeof schedule.createdBy?.email === 'string' ? schedule.createdBy.email.trim().toLowerCase() : '';
  if (!creatorUid || !creatorName || !EMAIL_FORMAT_REGEX.test(creatorEmail)) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: Valid creator identity (uid, name, email) is required.');
  }
  if (!Array.isArray(verifiedParticipants)) {
    throw new Error('INVALID_SCHEDULED_FOLLOWUP: verifiedParticipants must be an array.');
  }
  for (const p of verifiedParticipants) {
    if (
      !p ||
      typeof p !== 'object' ||
      typeof p.email !== 'string' ||
      !EMAIL_FORMAT_REGEX.test(p.email.trim().toLowerCase()) ||
      typeof p.name !== 'string' ||
      !p.name.trim() ||
      (p.status !== undefined && !VALID_PARTICIPANT_STATUSES.has(p.status))
    ) {
      throw new Error('INVALID_SCHEDULED_FOLLOWUP: Malformed participant record passed to scheduled builder.');
    }
  }

  const proposedStartIso = new Date(startMs).toISOString();
  const proposedEndIso = new Date(startMs + durationMinutes * 60 * 1000).toISOString();
  const cleanPurpose = `Automated recurring report review meeting for ${schedule.title || schedule.id}`.slice(0, 2000);
  const cleanReason = `Scheduled recurring ${String(schedule.reportType || 'status').replace(/_/g, ' ')} follow-up`;
  const generatedAgenda = `1. Objective & Context: ${cleanReason}\n2. Review generated report deliverables and open action items\n3. Confirm owners and next milestone dates`;

  return {
    id: meetingId,
    projectId: schedule.projectId,
    organizationId: schedule.organizationId ?? null,
    relatedTaskIds: [],
    relatedExceptionIds: [],
    sourceMeetingSessionIds: [],
    relatedScheduleId: schedule.id,
    relatedOccurrenceId: occurrenceId,
    title: cleanTitle,
    purpose: cleanPurpose,
    generatedAgenda,
    userAuthoredAgenda: null,
    reason: cleanReason,
    proposedParticipants: verifiedParticipants,
    proposedStartTime: proposedStartIso,
    proposedEndTime: proposedEndIso,
    timezone,
    status: 'scheduled',
    provider: 'none',
    externalEventId: null,
    externalEventUrl: null,
    lastSchedulingError: null,
    confirmedAt: nowIso,
    history: [
      {
        id: crypto.randomUUID().substring(0, 8),
        action: 'created',
        performedBy: 'automated_worker',
        performedByName: 'EchoNote Scheduler',
        performedByEmail: 'system@echonote.ai',
        timestamp: nowIso,
        newStatus: 'scheduled',
        details: 'Automatically created by recurring schedule ' + (schedule.title || schedule.id),
      },
    ],
    createdBy: creatorUid,
    creatorName,
    creatorEmail,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Transactionally creates or refreshes a continuity-aware draft follow-up meeting.
 * Re-reads the latest Firestore document inside the transaction so concurrent user edits,
 * confirmations, cancellations, or completions are never overwritten, and reconciles
 * existing manually added participants with schedule recipients via live membership checks.
 */
export async function refreshOrCreateScheduleDraftFollowUp(
  firestoreDb: any,
  params: {
    draftId: string;
    schedule: RecurringSchedule;
    projectData?: any;
    occurrenceId: string;
    meetingTitle: string;
    proposedStartIso: string;
    proposedEndIso: string;
    rawTasks: any[];
    rawMeetings: any[];
    exceptions?: any[];
    continuityResolutions?: any[];
    recommendations?: any[];
    priorFollowUpMeetings?: FollowUpMeeting[];
    scheduledFor: string;
    verifiedParticipants: FollowUpParticipant[];
    nowIso: string;
  }
): Promise<{ meetingId: string; action: 'created' | 'refreshed' | 'preserved_non_draft' }> {
  const {
    draftId,
    schedule,
    projectData,
    occurrenceId,
    meetingTitle,
    proposedStartIso,
    proposedEndIso,
    rawTasks,
    rawMeetings,
    exceptions,
    continuityResolutions,
    recommendations,
    priorFollowUpMeetings,
    scheduledFor,
    verifiedParticipants,
    nowIso,
  } = params;

  const draftRef = firestoreDb.collection('followUpMeetings').doc(draftId);
  const projectRef = firestoreDb.collection('projects').doc(schedule.projectId);

  if (projectData !== undefined) {
    if (!projectData || typeof projectData !== 'object' || projectData.id !== schedule.projectId) {
      throw new Error(
        `INVALID_PROJECT_CONTEXT: Supplied projectData.id "${projectData?.id ?? ''}" does not match schedule.projectId "${schedule.projectId}".`
      );
    }
  }

  return firestoreDb.runTransaction(async (transaction: any) => {
    const freshSnap = await transaction.get(draftRef);
    const freshExisting = freshSnap.exists ? (freshSnap.data() as FollowUpMeeting) : null;

    if (
      freshExisting &&
      (freshExisting.status !== 'draft' ||
        Boolean(freshExisting.confirmedAt) ||
        Boolean(freshExisting.cancelledAt) ||
        Boolean(freshExisting.completedAt))
    ) {
      return { meetingId: freshExisting.id || draftId, action: 'preserved_non_draft' as const };
    }

    let effectiveProjectData = projectData;
    if (effectiveProjectData === undefined) {
      const projSnap = await transaction.get(projectRef);
      if (!projSnap.exists) {
        throw new Error(`Project not found: ${schedule.projectId}`);
      }
      const fetched = projSnap.data();
      effectiveProjectData = fetched && typeof fetched === 'object'
        ? { ...fetched, id: fetched.id ?? projSnap.id }
        : fetched;
      if (!effectiveProjectData || effectiveProjectData.id !== schedule.projectId) {
        throw new Error(
          `INVALID_PROJECT_CONTEXT: Fetched projectData.id "${effectiveProjectData?.id ?? ''}" does not match schedule.projectId "${schedule.projectId}".`
        );
      }
    }

    // Revalidate existing draft participants + schedule recipients (preserving existing eligible roles/statuses)
    const combinedParticipants = [
      ...(Array.isArray(freshExisting?.proposedParticipants) ? freshExisting.proposedParticipants : []),
      ...(Array.isArray(verifiedParticipants) ? verifiedParticipants : []),
    ];
    const { verifiedParticipants: reconciledParticipants } = await resolveVerifiedFollowUpParticipants(
      firestoreDb,
      schedule.projectId,
      effectiveProjectData,
      combinedParticipants,
      transaction
    );

    const agendaObj = buildContinuityAwareAgenda({
      projectId: schedule.projectId,
      organizationId: schedule.organizationId || null,
      tasks: rawTasks,
      exceptions,
      recordings: rawMeetings,
      continuityResolutions,
      recommendations,
      priorFollowUpMeetings,
      followUpDraftId: freshExisting?.id || draftId,
      referenceDate: scheduledFor || nowIso,
      existingManualItems: freshExisting?.structuredAgenda?.manualItems || [],
      existingUserAuthoredAgenda: freshExisting?.userAuthoredAgenda || null,
    });

    const renderedAgenda = renderAgendaText({
      referenceDate: agendaObj.referenceDate,
      items: agendaObj.items,
      manualItems: agendaObj.manualItems,
      userAuthoredAgendaHeader: agendaObj.userAuthoredAgendaHeader,
    });

    const meetingRecord: FollowUpMeeting = {
      ...(freshExisting || ({} as any)),
      id: draftId,
      projectId: schedule.projectId,
      organizationId: schedule.organizationId || null,
      title: freshExisting?.title || meetingTitle,
      purpose:
        freshExisting?.purpose ||
        `Recurring management review preparation draft for ${schedule.title}`,
      reason: `Recurring execution follow-up (${agendaObj.returnedItemCount} priority item(s))`,
      status: 'draft',
      provider: 'none',
      confirmedAt: null,
      externalEventId: null,
      externalEventUrl: null,
      lastSchedulingError: freshExisting?.lastSchedulingError ?? null,
      generatedAgenda: renderedAgenda,
      userAuthoredAgenda: freshExisting?.userAuthoredAgenda || null,
      structuredAgenda: agendaObj,
      agendaGeneratedAt: agendaObj.generatedAt,
      agendaReferenceDate: agendaObj.referenceDate,
      agendaItemsCount: agendaObj.returnedItemCount + agendaObj.manualItems.length,
      relatedTaskIds: agendaObj.items
        .map((i: any) => i.sourceTaskId)
        .filter(Boolean),
      relatedExceptionIds: agendaObj.items
        .map((i: any) => i.sourceExceptionId)
        .filter(Boolean),
      proposedStartTime: freshExisting?.proposedStartTime || proposedStartIso,
      proposedEndTime: freshExisting?.proposedEndTime || proposedEndIso,
      timezone: schedule.schedule.timeZone,
      proposedParticipants: reconciledParticipants,
      relatedScheduleId: schedule.id,
      relatedOccurrenceId: occurrenceId,
      history: [
        ...(Array.isArray(freshExisting?.history) ? freshExisting.history : []),
        {
          id: crypto.randomUUID().substring(0, 8),
          action: freshExisting ? 'updated' : 'created',
          performedBy: 'automated_worker',
          performedByName: 'EchoNote Scheduler',
          performedByEmail: 'system@echonote.ai',
          timestamp: nowIso,
          ...(freshExisting ? { previousStatus: 'draft' } : {}),
          newStatus: 'draft',
          details: `${freshExisting ? 'Refreshed' : 'Created'} continuity-aware draft for recurring schedule ${schedule.title}`,
        },
      ],
      createdBy: freshExisting?.createdBy || schedule.createdBy.uid,
      creatorName: freshExisting?.creatorName || schedule.createdBy.name,
      creatorEmail: freshExisting?.creatorEmail || schedule.createdBy.email,
      createdAt: freshExisting?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    transaction.set(draftRef, meetingRecord);
    return { meetingId: draftId, action: freshExisting ? ('refreshed' as const) : ('created' as const) };
  });
}

const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000; // 5 minutes
const MAX_BATCH_SIZE = 10;
const MAX_RETRIES = 3;

/**
 * Derives a canonical, stable occurrence identifier from scheduleId and scheduledFor.
 */
export function getOccurrenceId(scheduleId: string, scheduledFor: string): string {
  const sanitizedIso = scheduledFor.replace(/[^a-zA-Z0-9]/g, '_');
  return scheduleId + '_' + sanitizedIso;
}

/**
 * Computes coverage date range [startDate, endDate] from coverage configuration and occurrence instant.
 */
export function resolveCoverageWindow(
  coverage: RecurringSchedule['coverage'],
  scheduledFor: string,
  lastRunAt?: string | null
): { startDate: string; endDate: string } {
  const targetDate = new Date(scheduledFor);
  const targetIso = targetDate.toISOString().split('T')[0];

  switch (coverage.scope) {
    case 'since_last_run': {
      if (lastRunAt) {
        const lastIso = new Date(lastRunAt).toISOString().split('T')[0];
        return { startDate: lastIso, endDate: targetIso };
      }
      // If no last run recorded, default to rolling 30 days
      const thirtyDaysAgo = new Date(targetDate.getTime() - 30 * 24 * 60 * 60 * 1000);
      return { startDate: thirtyDaysAgo.toISOString().split('T')[0], endDate: targetIso };
    }
    case 'rolling_7_days': {
      const sevenDaysAgo = new Date(targetDate.getTime() - 7 * 24 * 60 * 60 * 1000);
      return { startDate: sevenDaysAgo.toISOString().split('T')[0], endDate: targetIso };
    }
    case 'rolling_30_days': {
      const thirtyDaysAgo = new Date(targetDate.getTime() - 30 * 24 * 60 * 60 * 1000);
      return { startDate: thirtyDaysAgo.toISOString().split('T')[0], endDate: targetIso };
    }
    case 'custom_window': {
      const days = coverage.windowDays && coverage.windowDays > 0 ? coverage.windowDays : 30;
      const windowStart = new Date(targetDate.getTime() - days * 24 * 60 * 60 * 1000);
      return { startDate: windowStart.toISOString().split('T')[0], endDate: targetIso };
    }
    case 'all_time':
    default: {
      return { startDate: '1970-01-01', endDate: targetIso };
    }
  }
}

/**
 * Uploads a report buffer to Firebase Admin Storage, writing to a deterministic occurrence path.
 */
export async function uploadReportArtifact(
  storageService: any,
  storagePath: string,
  buffer: Buffer,
  contentType: string
): Promise<void> {
  if (!storageService) {
    // In test or non-cloud environments without storage bucket initialized
    return;
  }
  const file = storageService.file(storagePath);
  await file.save(buffer, {
    metadata: {
      contentType,
      cacheControl: 'private, no-cache',
    },
  });
}

/**
 * Core engine for processing due recurring schedules.
 */

/**
 * Transforms ProjectReportData into ManagementReviewData conforming to types.ts
 */
export function buildManagementReviewData(
  projectData: any,
  projectName: string,
  projectId: string,
  reportingPeriod: { startDate: string; endDate: string },
  referenceDate: Date | number = new Date(),
  enrichment?: {
    structuredAgenda?: any;
    pendingRecommendations?: any[];
    approvedUnappliedRecommendations?: any[];
    executionSignalsSummary?: any;
    riskDiffSummary?: any;
    limitations?: string[];
  }
): any {
  const today = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const todayStartMs = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const rawTasks = Array.isArray(projectData.tasks) ? projectData.tasks : [];

  const overdueCommitments = rawTasks
    .filter((t: any) => isActiveTask(t) && (t.isOverdue || isTaskOverdue(t, todayStartMs)))
    .map((t: any) => {
      const dueMs = t.dueDate ? new Date(t.dueDate).getTime() : 0;
      const daysOverdue = Math.max(Math.floor((todayStartMs - dueMs) / (24 * 60 * 60 * 1000)), 1);
      return {
        taskTitle: t.title || 'Untitled Task',
        owner: t.assigneeName || t.assigneeEmail || 'Unassigned',
        dueDate: t.dueDate || 'Unset',
        daysOverdue,
        priority: t.priority || 'medium',
      };
    });

  const blockersAndRisks = rawTasks
    .filter((t: any) => isActiveTask(t) && (t.dependencyStatus === 'blocked' || (t.blockingPrerequisitesCount && t.blockingPrerequisitesCount > 0)))
    .map((t: any) => ({
      taskTitle: t.title || 'Untitled Task',
      severity: t.priority === 'urgent' || t.priority === 'high' ? 'High' : 'Medium',
      blockerReason: 'Waiting on ' + (t.blockingPrerequisitesCount || 1) + ' prerequisite dependencies',
      owner: t.assigneeName || t.assigneeEmail || 'Unassigned',
    }));

  const canonicalFromTasks = rawTasks.length > 0 ? computeExecutionMetrics(rawTasks, today) : null;
  const baseMetrics = projectData.metrics || {
    totalTasks: 0,
    completedTasks: 0,
    inProgressTasks: 0,
    pendingTasks: 0,
    overdueTasks: 0,
    tasksWithoutDeadline: 0,
    tasksDueNext7Days: 0,
    blockedTasks: 0,
  };

  const metrics = canonicalFromTasks
    ? {
        ...baseMetrics,
        totalTasks: canonicalFromTasks.totalTasks,
        completedTasks: canonicalFromTasks.completedTasks,
        inProgressTasks: canonicalFromTasks.inProgressTasks,
        pendingTasks: canonicalFromTasks.pendingTasks,
        overdueTasks: canonicalFromTasks.overdueTasks,
        activeOrFulfilledTasks: canonicalFromTasks.activeOrFulfilledTasks,
        activeTasks: canonicalFromTasks.activeTasks,
        supersededOrCancelledTasks: canonicalFromTasks.supersededOrCancelledTasks,
        completionRate: canonicalFromTasks.completionRate,
      }
    : {
        ...baseMetrics,
        activeOrFulfilledTasks:
          baseMetrics.activeOrFulfilledTasks ??
          (baseMetrics.completedTasks + (baseMetrics.inProgressTasks || 0) + (baseMetrics.pendingTasks || 0)),
        completionRate:
          baseMetrics.completionRate ??
          (() => {
            const denom =
              baseMetrics.activeOrFulfilledTasks ??
              (baseMetrics.completedTasks + (baseMetrics.inProgressTasks || 0) + (baseMetrics.pendingTasks || 0));
            return denom > 0 ? Math.round((baseMetrics.completedTasks / denom) * 100) : 0;
          })(),
      };

  const canonicalDenom = metrics.activeOrFulfilledTasks ?? metrics.totalTasks;
  const canonicalRate = metrics.completionRate ?? 0;

  const execSummary = [
    'Portfolio tracking ' + canonicalDenom + ' active/fulfilled tasks (' + metrics.totalTasks + ' total records).',
    metrics.completedTasks + ' deliverables completed (' + canonicalRate + '% completion rate).',
    metrics.overdueTasks + ' commitments currently overdue requiring management review.',
  ];

  return {
    projectName,
    projectId,
    reportingPeriod,
    generatedAt: new Date().toISOString(),
    executiveSummary: execSummary,
    metrics,
    majorMilestones: [],
    keyDecisions: (projectData.decisions || []).map((d: any) => ({
      decision: d.title || d.decision || '',
      context: d.source || '',
      date: d.date || today.toISOString().split('T')[0],
    })),
    blockersAndRisks,
    overdueCommitments,
    sourceMeetings: (projectData.meetings || []).map((m: any) => ({
      id: m.id || '',
      title: m.title || '',
      date: m.date || today.toISOString().split('T')[0],
    })),
    ...(enrichment?.structuredAgenda ? { structuredAgenda: enrichment.structuredAgenda } : {}),
    ...(enrichment?.pendingRecommendations ? { pendingRecommendations: enrichment.pendingRecommendations } : {}),
    ...(enrichment?.approvedUnappliedRecommendations
      ? { approvedUnappliedRecommendations: enrichment.approvedUnappliedRecommendations }
      : {}),
    ...(enrichment?.executionSignalsSummary ? { executionSignalsSummary: enrichment.executionSignalsSummary } : {}),
    ...(enrichment?.riskDiffSummary ? { riskDiffSummary: enrichment.riskDiffSummary } : {}),
    ...(enrichment?.limitations ? { limitations: enrichment.limitations } : {}),
  };
}

async function loadManagementReviewIntelligence(
  firestoreDb: any,
  params: {
    schedule: RecurringSchedule;
    projectData: any;
    rawTasks: any[];
    rawMeetings: any[];
    referenceDateIso: string;
    currentOccurrenceId: string;
  }
) {
  const { schedule, rawTasks, rawMeetings, referenceDateIso, currentOccurrenceId } = params;
  const projectId = schedule.projectId;
  const evalMs = Date.parse(referenceDateIso) || Date.now();

  // Propagate real query failures loudly so incomplete management reviews are never silently published
  const [exSnap, contSnap, recDocs, occSnap, followUpsSnap] = await Promise.all([
    firestoreDb
      .collection('taskExceptions')
      .where('projectId', '==', projectId)
      .limit(MAX_SOURCE_SCAN_DOCS)
      .get(),
    firestoreDb
      .collection('continuityResolutions')
      .where('projectId', '==', projectId)
      .limit(MAX_SOURCE_SCAN_DOCS)
      .get(),
    (async () => {
      const projRef = firestoreDb.collection('projects').doc(projectId);
      if (!projRef || typeof projRef.collection !== 'function') {
        return [] as any[];
      }
      const rSnap = await getRecommendationsCollectionRef(firestoreDb, projectId)
        .limit(MAX_SOURCE_SCAN_DOCS)
        .get();
      return (rSnap?.docs || []).map((d: any) => ({ ...(d.data() || {}), id: d.id }));
    })(),
    firestoreDb
      .collection('recurringScheduleOccurrences')
      .where('scheduleId', '==', schedule.id)
      .limit(20)
      .get(),
    firestoreDb
      .collection('followUpMeetings')
      .where('projectId', '==', projectId)
      .limit(MAX_SOURCE_SCAN_DOCS)
      .get(),
  ]);

  const exceptions = (exSnap?.docs || []).map((d: any) => ({ ...(d.data() || {}), id: d.id }));
  const continuityResolutions = (contSnap?.docs || []).map((d: any) => ({ ...(d.data() || {}), id: d.id }));
  const priorFollowUps = (followUpsSnap?.docs || []).map((d: any) => ({ ...(d.data() || {}), id: d.id })) as FollowUpMeeting[];

  const signalsReport = evaluateFactualExecutionSignals({
    projectId,
    tasks: rawTasks,
    exceptions,
    meetings: rawMeetings,
    continuityResolutions,
    options: { referenceDate: referenceDateIso },
  });

  const riskReport = evaluateExecutionRisks(
    {
      projectId,
      tasks: rawTasks,
      exceptions,
      meetings: rawMeetings,
      continuityResolutions,
    },
    { referenceDate: referenceDateIso }
  );

  // Separate previous succeeded occurrence to distinguish new vs continuing vs resolved risks
  const succeededPrevOccurrences = (occSnap?.docs || [])
    .map((d: any) => ({ ...(d.data() || {}), id: d.id }))
    .filter(
      (o: any) =>
        o.id !== currentOccurrenceId &&
        o.status === 'succeeded' &&
        Array.isArray(o.evaluatedRiskIds)
    )
    .sort((a: any, b: any) => Date.parse(b.completedAt || b.scheduledFor || '') - Date.parse(a.completedAt || a.scheduledFor || ''));

  const prevOccurrence = succeededPrevOccurrences[0] || null;
  const currentRiskIds = riskReport.risks.map((r) => r.riskId).sort();
  const prevRiskSet = new Set<string>(prevOccurrence ? prevOccurrence.evaluatedRiskIds : []);
  const currentRiskSet = new Set<string>(currentRiskIds);

  const riskDiffSummary = {
    newRiskIds: currentRiskIds.filter((id) => !prevRiskSet.has(id)),
    continuingRiskIds: prevOccurrence ? currentRiskIds.filter((id) => prevRiskSet.has(id)) : [],
    resolvedRiskIds: prevOccurrence
      ? (prevOccurrence.evaluatedRiskIds as string[]).filter((id) => !currentRiskSet.has(id)).sort()
      : [],
    previousOccurrenceId: prevOccurrence ? prevOccurrence.id : null,
  };

  // Partition active open recommendations into pending (including expired snoozes) vs approved-not-applied
  const pendingRecommendations: Array<{ id: string; type: string; title: string; priority: string; status: string; targetId: string }> = [];
  const approvedUnappliedRecommendations: Array<{ id: string; type: string; title: string; priority: string; status: string; targetId: string }> = [];

  for (const r of recDocs) {
    if (!r || r.status === 'dismissed' || r.status === 'applied') continue;
    if (r.status === 'snoozed') {
      const snoozeMs = r.snooze?.snoozedUntil ? Date.parse(r.snooze.snoozedUntil) : NaN;
      if (isNaN(snoozeMs) || evalMs < snoozeMs) continue;
    }
    const item = {
      id: r.id,
      type: r.type,
      title: r.title,
      priority: r.priority,
      status: r.status,
      targetId: r.targetId,
    };
    if (r.status === 'approved') {
      approvedUnappliedRecommendations.push(item);
    } else {
      pendingRecommendations.push(item);
    }
  }

  // Locate existing draft meeting for this schedule so any manual user agenda items are preserved
  const existingScheduleDraft = priorFollowUps.find(
    (m) => m.relatedScheduleId === schedule.id && m.status === 'draft' && !m.confirmedAt
  );

  const structuredAgenda = buildContinuityAwareAgenda({
    projectId,
    organizationId: schedule.organizationId || null,
    tasks: rawTasks,
    exceptions,
    recordings: rawMeetings,
    continuityResolutions,
    recommendations: recDocs,
    priorFollowUpMeetings: priorFollowUps,
    followUpDraftId: existingScheduleDraft?.id || null,
    referenceDate: referenceDateIso,
    existingManualItems: existingScheduleDraft?.structuredAgenda?.manualItems || [],
    existingUserAuthoredAgenda: existingScheduleDraft?.userAuthoredAgenda || null,
  });

  return {
    structuredAgenda,
    pendingRecommendations,
    approvedUnappliedRecommendations,
    executionSignalsSummary: signalsReport.summary,
    riskDiffSummary,
    currentRiskIds,
    priorFollowUps,
    exceptions,
    continuityResolutions,
    recommendations: recDocs,
    existingScheduleDraft,
    limitations: riskReport.historicalDataLimitations || [],
  };
}

export async function processDueRecurringSchedules(
  firestoreDb: any,
  storageService: any,
  options?: {
    workerId?: string;
    nowMs?: number;
    batchSize?: number;
    leaseDurationMs?: number;
  }
): Promise<ProcessRecurringResult> {
  const activeWorkerId = options?.workerId || ('worker_' + crypto.randomUUID().substring(0, 8));
  const nowMs = options?.nowMs || Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const batchLimit = Math.min(options?.batchSize || MAX_BATCH_SIZE, 50);
  const leaseDurationMs = options?.leaseDurationMs || DEFAULT_LEASE_DURATION_MS;

  const result: ProcessRecurringResult = {
    claimedCount: 0,
    completedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    occurrences: [],
  };

  // 1. Query active schedules where nextRunAt <= nowIso
  const schedulesSnap = await firestoreDb.collection('recurringSchedules')
    .where('active', '==', true)
    .where('nextRunAt', '<=', nowIso)
    .limit(batchLimit)
    .get();

  const dueSchedules: RecurringSchedule[] = [];
  schedulesSnap.forEach((doc: any) => {
    dueSchedules.push({ ...doc.data(), id: doc.id });
  });

  for (const schedule of dueSchedules) {
    const scheduledFor = schedule.nextRunAt;
    const occurrenceId = getOccurrenceId(schedule.id, scheduledFor);
    const occurrenceRef = firestoreDb.collection('recurringScheduleOccurrences').doc(occurrenceId);

    let claimedFencingToken: number | null = null;
    let initialOccurrenceData: RecurringScheduleOccurrence | null = null;

    // 2. Transactionally claim the occurrence
    try {
      await firestoreDb.runTransaction(async (transaction: any) => {
        const occSnap = await transaction.get(occurrenceRef);
        const schedSnap = await transaction.get(firestoreDb.collection('recurringSchedules').doc(schedule.id));

        if (!schedSnap.exists || !schedSnap.data().active) {
          throw new Error('SCHEDULE_INACTIVE');
        }

        if (occSnap.exists) {
          const occ = occSnap.data() as RecurringScheduleOccurrence;
          if (occ.status === 'succeeded') {
            throw new Error('ALREADY_COMPLETED');
          }

          // Check if active lease exists
          if (occ.status === 'processing' && occ.lease) {
            const expiryMs = new Date(occ.lease.leaseExpiresAt).getTime();
            if (nowMs < expiryMs) {
              throw new Error('LEASE_ACTIVE');
            }
          }

          // Check max retries
          if (occ.retryCount >= MAX_RETRIES) {
            throw new Error('MAX_RETRIES_EXCEEDED');
          }

          const nextToken = (occ.lease?.fencingToken || 0) + 1;
          claimedFencingToken = nextToken;
          const leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();

          const updatedOcc: Partial<RecurringScheduleOccurrence> = {
            status: 'processing',
            lease: {
              workerId: activeWorkerId,
              leaseExpiresAt,
              fencingToken: nextToken,
            },
            claimedAt: nowIso,
            updatedAt: nowIso,
          };

          transaction.update(occurrenceRef, updatedOcc);
          initialOccurrenceData = { ...occ, ...updatedOcc } as RecurringScheduleOccurrence;
        } else {
          // First claim on this occurrence
          claimedFencingToken = 1;
          const leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();

          const newOcc: RecurringScheduleOccurrence = {
            id: occurrenceId,
            scheduleId: schedule.id,
            projectId: schedule.projectId,
            organizationId: schedule.organizationId,
            scheduledFor,
            status: 'processing',
            lease: {
              workerId: activeWorkerId,
              leaseExpiresAt,
              fencingToken: 1,
            },
            artifacts: [],
            meetingId: null,
            retryCount: 0,
            claimedAt: nowIso,
            completedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          transaction.set(occurrenceRef, newOcc);
          initialOccurrenceData = newOcc;
        }
      });
    } catch (claimErr: any) {
      if (claimErr.message === 'ALREADY_COMPLETED' || claimErr.message === 'LEASE_ACTIVE' || claimErr.message === 'SCHEDULE_INACTIVE' || claimErr.message === 'MAX_RETRIES_EXCEEDED') {
        result.skippedCount++;
        result.occurrences.push({
          occurrenceId,
          scheduleId: schedule.id,
          status: 'pending',
          error: claimErr.message,
        });
        continue;
      }
      result.failedCount++;
      result.occurrences.push({
        occurrenceId,
        scheduleId: schedule.id,
        status: 'failed',
        error: claimErr.message,
      });
      continue;
    }

    result.claimedCount++;

    // 3. Execution Phase: generate artifacts and optional meeting
    try {
      // Fetch project details for report generation
      const projectDoc = await firestoreDb.collection('projects').doc(schedule.projectId).get();
      if (!projectDoc.exists) {
        throw new Error('Project not found: ' + schedule.projectId);
      }
      const projectData = {
        ...projectDoc.data(),
        id: projectDoc.id,
      };
      const projectName = projectData.name || 'Project';

      // Resolve reporting period
      const reportingPeriod = resolveCoverageWindow(
        schedule.coverage,
        scheduledFor,
        schedule.execution?.lastRunAt
      );

      // Collect project data (all_time must not filter out records lacking createdAt)
      const boundedResult = await collectProjectReportData(
        firestoreDb,
        schedule.projectId,
        projectName,
        schedule.coverage.scope === 'all_time' ? undefined : reportingPeriod
      );

      // Load continuity-aware intelligence when building management reviews or draft follow-ups
      const rawTasks = Array.isArray(boundedResult.projectData?.tasks) ? boundedResult.projectData.tasks : [];
      const rawMeetings = Array.isArray(boundedResult.projectData?.meetings) ? boundedResult.projectData.meetings : [];
      const isMgmtReview = schedule.reportType === 'management_review';
      const isDraftAutomation = Boolean(isMgmtReview || (schedule.meetingAutomation as any)?.draftOnly);

      const mgmtIntel = isMgmtReview
        ? await loadManagementReviewIntelligence(firestoreDb, {
            schedule,
            projectData,
            rawTasks,
            rawMeetings,
            referenceDateIso: scheduledFor || nowIso,
            currentOccurrenceId: occurrenceId,
          })
        : null;

      const generatedArtifacts: GeneratedReportArtifact[] = [];

      for (const format of schedule.formats) {
        let buffer: Buffer;
        let contentType: string;
        let extension: string;

        if (format === 'pptx') {
          contentType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
          extension = 'pptx';
          if (schedule.reportType === 'project_status') {
            buffer = await generateProjectStatusPowerPoint(boundedResult.projectData);
          } else if (schedule.reportType === 'management_review') {
            const reviewData = buildManagementReviewData(
              boundedResult.projectData,
              projectName,
              schedule.projectId,
              reportingPeriod,
              new Date(scheduledFor || nowIso),
              mgmtIntel || undefined
            );
            buffer = await generateManagementReviewPowerPoint(reviewData);
          } else {
            // meeting_summary requested for recurring schedule without specific meetingId
            buffer = await generateProjectStatusPowerPoint(boundedResult.projectData);
          }
        } else {
          // xlsx
          contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
          extension = 'xlsx';
          if (schedule.reportType === 'project_status') {
            buffer = await generateProjectStatusExcel(boundedResult.projectData);
          } else if (schedule.reportType === 'management_review') {
            const reviewData = buildManagementReviewData(
              boundedResult.projectData,
              projectName,
              schedule.projectId,
              reportingPeriod,
              new Date(scheduledFor || nowIso),
              mgmtIntel || undefined
            );
            buffer = await generateManagementReviewExcel(reviewData);
          } else {
            buffer = await generateProjectStatusExcel(boundedResult.projectData);
          }
        }

        const artifactId = 'art_' + crypto.randomUUID().substring(0, 12);
        const storagePath = 'reports/' + schedule.projectId + '/' + occurrenceId + '/' + artifactId + '.' + extension;

        await uploadReportArtifact(storageService, storagePath, buffer, contentType);

        const artifactMeta: GeneratedReportArtifact = {
          id: artifactId,
          occurrenceId,
          scheduleId: schedule.id,
          projectId: schedule.projectId,
          organizationId: schedule.organizationId,
          reportType: schedule.reportType,
          format,
          storagePath,
          contentType,
          fileSizeBytes: buffer.length,
          reportingPeriod,
          isTruncated: Boolean(boundedResult.isTruncated),
          warnings: boundedResult.warnings || [],
          generatedAt: new Date().toISOString(),
        };

        // Persist artifact metadata to generatedReports collection
        await firestoreDb.collection('generatedReports').doc(artifactId).set(artifactMeta);
        generatedArtifacts.push(artifactMeta);
      }

      // 4. Optional Follow-Up Meeting Draft / Automation (Step 3.3F & Step 3.6 Workstream 2 hardened)
      let createdMeetingId: string | null = null;
      if (schedule.meetingAutomation && schedule.meetingAutomation.enabled) {
        const meetingTitle = (schedule.meetingAutomation.meetingTitleTemplate || 'Recurring Review: {reportType}')
          .replace('{reportType}', schedule.reportType.replace('_', ' '))
          .replace('{projectName}', projectName);

        const durationMinutes = schedule.meetingAutomation.meetingDurationMinutes ?? 30;
        const startMs = Date.parse(scheduledFor);
        if (isNaN(startMs)) {
          throw new Error(`INVALID_SCHEDULED_FOLLOWUP: Invalid scheduledFor timestamp "${scheduledFor}".`);
        }
        if (typeof durationMinutes !== 'number' || !Number.isFinite(durationMinutes) || durationMinutes <= 0 || durationMinutes > 480) {
          throw new Error('INVALID_SCHEDULED_FOLLOWUP: meetingDurationMinutes must be a finite number between 1 and 480.');
        }

        const proposedStart = new Date(startMs);
        const proposedEnd = new Date(startMs + durationMinutes * 60 * 1000);

        const { verifiedParticipants } = await resolveVerifiedFollowUpParticipants(
          firestoreDb,
          schedule.projectId,
          projectData,
          schedule.delivery?.recipients || []
        );

        if (isDraftAutomation) {
          const deterministicDraftId = `flw_sched_${schedule.id}`;
          const existingMeetingForSched =
            (mgmtIntel?.priorFollowUps || []).find(
              (m: any) => m.id === deterministicDraftId || m.relatedScheduleId === schedule.id
            ) || null;
          const targetDraftId = existingMeetingForSched ? existingMeetingForSched.id : deterministicDraftId;

          const draftResult = await refreshOrCreateScheduleDraftFollowUp(firestoreDb, {
            draftId: targetDraftId,
            schedule,
            projectData,
            occurrenceId,
            meetingTitle,
            proposedStartIso: proposedStart.toISOString(),
            proposedEndIso: proposedEnd.toISOString(),
            rawTasks,
            rawMeetings,
            exceptions: mgmtIntel?.exceptions,
            continuityResolutions: mgmtIntel?.continuityResolutions,
            recommendations: mgmtIntel?.recommendations,
            priorFollowUpMeetings: mgmtIntel?.priorFollowUps,
            scheduledFor,
            verifiedParticipants,
            nowIso,
          });
          createdMeetingId = draftResult.meetingId;
        } else {
          const meetingRef = firestoreDb.collection('followUpMeetings').doc();
          const meetingRecord = buildValidatedScheduledFollowUpRecord({
            meetingId: meetingRef.id,
            schedule,
            projectData,
            occurrenceId,
            meetingTitle,
            scheduledFor: proposedStart.toISOString(),
            durationMinutes,
            verifiedParticipants,
            nowIso,
          });
          createdMeetingId = meetingRecord.id;
          await meetingRef.set(meetingRecord);
        }
      }

      // 5. Finalize Occurrence & Advance Schedule via Transaction
      await firestoreDb.runTransaction(async (transaction: any) => {
        const occSnap = await transaction.get(occurrenceRef);
        if (!occSnap.exists) {
          throw new Error('OCCURRENCE_DELETED');
        }
        const occ = occSnap.data() as RecurringScheduleOccurrence;

        // Fencing token check: ensure worker still owns lease
        if (occ.lease?.workerId !== activeWorkerId || occ.lease?.fencingToken !== claimedFencingToken) {
          throw new Error('LEASE_SUPERSEDED');
        }

        const schedSnap = await transaction.get(firestoreDb.collection('recurringSchedules').doc(schedule.id));
        if (!schedSnap.exists) {
          throw new Error('SCHEDULE_NOT_FOUND');
        }
        const latestSchedule = schedSnap.data() as RecurringSchedule;

        // Calculate next occurrence strictly after the current scheduledFor instant
        const nextOcc = calculateNextOccurrence(latestSchedule.schedule, scheduledFor);
        const nextRunAt = nextOcc ? nextOcc.nextOccurrence : null;
        const shouldDeactivate = nextOcc === null; // Expired recurrence schedule

        // Update occurrence as succeeded
        transaction.update(occurrenceRef, {
          status: 'succeeded',
          lease: null,
          artifacts: generatedArtifacts,
          meetingId: createdMeetingId,
          ...(mgmtIntel ? { evaluatedRiskIds: mgmtIntel.currentRiskIds } : {}),
          completedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        // Advance schedule nextRunAt
        transaction.update(firestoreDb.collection('recurringSchedules').doc(schedule.id), {
          nextRunAt,
          active: shouldDeactivate ? false : latestSchedule.active,
          'execution.lastRunAt': nowIso,
          'execution.lastRunStatus': 'success',
          'execution.lastError': null,
          'execution.consecutiveFailures': 0,
          'execution.totalRunCount': (latestSchedule.execution?.totalRunCount || 0) + 1,
          updatedAt: nowIso,
        });
      });

      result.completedCount++;
      result.occurrences.push({
        occurrenceId,
        scheduleId: schedule.id,
        status: 'succeeded',
      });

      // Queue report ready delivery notifications (Requirement 24.5)
      try {
        await queueReportDeliveries(firestoreDb, {
          schedule,
          occurrence: {
            id: occurrenceId,
            scheduleId: schedule.id,
            projectId: schedule.projectId,
            organizationId: schedule.organizationId,
            scheduledFor,
            status: 'succeeded',
            artifacts: generatedArtifacts,
            meetingId: createdMeetingId,
            retryCount: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          notificationType: 'report_ready',
        });
      } catch (queueErr) {
        console.warn('[RECURRING_WORKER] Warning: Failed to queue report delivery notifications:', queueErr);
      }
    } catch (execErr: any) {
      result.failedCount++;
      result.occurrences.push({
        occurrenceId,
        scheduleId: schedule.id,
        status: 'failed',
        error: execErr.message,
      });

      // Queue failure alert notification if enabled (Requirement 24.5)
      try {
        if (schedule.delivery?.notifyOnFailure) {
          await queueReportDeliveries(firestoreDb, {
            schedule,
            occurrence: {
              id: occurrenceId,
              scheduleId: schedule.id,
              projectId: schedule.projectId,
              organizationId: schedule.organizationId,
              scheduledFor,
              status: 'failed',
              artifacts: [],
              meetingId: null,
              retryCount: 1,
              error: execErr.message,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            notificationType: 'report_failed',
            errorMessage: execErr.message,
          });
        }
      } catch (queueFailErr) {
        console.warn('[RECURRING_WORKER] Warning: Failed to queue failure notification:', queueFailErr);
      }

      // Record occurrence failure and schedule failure count
      try {
        await firestoreDb.runTransaction(async (transaction: any) => {
          const occSnap = await transaction.get(occurrenceRef);
          if (occSnap.exists) {
            const occ = occSnap.data() as RecurringScheduleOccurrence;
            // Only update if worker still owns lease
            if (occ.lease?.fencingToken === claimedFencingToken) {
              transaction.update(occurrenceRef, {
                status: 'failed',
                lease: null,
                error: execErr.message,
                retryCount: (occ.retryCount || 0) + 1,
                updatedAt: new Date().toISOString(),
              });
            }
          }

          const schedSnap = await transaction.get(firestoreDb.collection('recurringSchedules').doc(schedule.id));
          if (schedSnap.exists) {
            const s = schedSnap.data() as RecurringSchedule;
            transaction.update(firestoreDb.collection('recurringSchedules').doc(schedule.id), {
              'execution.lastRunAt': nowIso,
              'execution.lastRunStatus': 'failed',
              'execution.lastError': execErr.message,
              'execution.consecutiveFailures': (s.execution?.consecutiveFailures || 0) + 1,
              updatedAt: nowIso,
            });
          }
        });
      } catch {}
    }
  }

  return result;
}

/**
 * Registers the internal worker endpoint: POST /api/internal/reports/process-recurring
 */
export function registerRecurringWorkerRoutes(
  app: express.Express,
  customDb?: any,
  customStorage?: any,
  customAuthFn?: (req: express.Request) => Promise<{ authorized: boolean; reason?: string }>
): void {
  const activeDb = customDb || db;
  const activeStorage = customStorage || null;

  app.post('/api/internal/reports/process-recurring', async (req: express.Request, res: express.Response) => {
    try {
      // 1. Worker Authentication
      if (customAuthFn) {
        const auth = await customAuthFn(req);
        if (!auth.authorized) {
          return res.status(401).json({ error: 'Unauthorized', message: auth.reason || 'Worker authentication failed' });
        }
      } else {
        const cronKey = req.headers['x-cron-key'];
        const configuredCronSecret = (process.env.CRON_SECRET || '').trim();
        const authHeader = req.headers.authorization;
        const configuredWorkerSecret = (process.env.INTERNAL_WORKER_SECRET || '').trim();

        let isAuthorized = false;
        if (typeof cronKey === 'string' && configuredCronSecret && cronKey === configuredCronSecret) {
          isAuthorized = true;
        } else if (authHeader && authHeader.startsWith('Bearer ')) {
          const token = authHeader.substring(7).trim();
          if (configuredWorkerSecret && token === configuredWorkerSecret) {
            isAuthorized = true;
          }
        }

        if (!isAuthorized) {
          return res.status(401).json({ error: 'Unauthorized', message: 'Valid worker credentials required.' });
        }
      }

      const requestedBatch = Number(req.body?.batchSize || req.query?.batchSize);
      const batchSize = !isNaN(requestedBatch) && requestedBatch > 0 ? requestedBatch : MAX_BATCH_SIZE;

      const result = await processDueRecurringSchedules(activeDb, activeStorage, { batchSize });
      return res.status(200).json({
        success: true,
        message: 'Processed due recurring schedules successfully.',
        ...result,
      });
    } catch (err: any) {
      console.error('[RECURRING_WORKER] Execution error:', err);
      return res.status(500).json({ error: 'Internal Server Error', message: 'Failed to process recurring schedules.' });
    }
  });
}
