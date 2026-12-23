import type {
  AudioToTextRecord,
  PurgeExecutionRecord,
  PurgePlan,
  PurgePlanStep,
  PurgeState,
  PurgeStepFailure,
  RetentionEvaluationResult,
} from '../types';
import {
  canAdministerRetentionOrLegalHold,
  isPlatformAdminActor,
  resolveActorOrgId,
  resolveNowMs,
  resolveRecordOrgId,
  RetentionGovernanceError,
  type RetentionActorContext,
  type RetentionRecordContext,
} from './retentionPolicyService';

export interface LinkedResourceRef {
  id: string;
  organizationId?: string | null;
  orgId?: string | null;
  userId?: string;
}

export interface LinkedTranscriptionRef extends LinkedResourceRef {
  recordType?: string;
  sourceType?: string;
  isTts?: boolean;
  textToAudio?: boolean;
  fullText?: string;
  audioUrl?: string;
  gender?: string;
  transcript?: unknown;
}

export interface LinkedDecisionRef extends LinkedResourceRef {
  projectId?: string | null;
  preserveBusinessRecord?: boolean;
}

export interface PurgeLinkedResources {
  transcriptVersionIds?: string[];
  transcriptChunkPaths?: string[];
  transcriptChangeManifestIds?: string[];
  translationVersionIds?: string[];
  translationChunkPaths?: string[];
  audioObjectPaths?: string[];
  transcriptionDocs?: LinkedTranscriptionRef[];
  decisionHistoryDocs?: LinkedDecisionRef[];
  meetingSessions?: LinkedResourceRef[];
  projectActivities?: LinkedResourceRef[];
  comments?: LinkedResourceRef[];
  tasks?: LinkedResourceRef[];
  playbackTokenIds?: string[];
}

export interface PurgeAuthorizationInput {
  mode: 'automatic_retention' | 'manual';
  actor: RetentionActorContext;
  actorCanDelete?: boolean;
  retentionEvaluation?: RetentionEvaluationResult | null;
}

export function isIndependentTtsRecord(doc: LinkedTranscriptionRef): boolean {
  if (doc.isTts === true || doc.textToAudio === true) {
    return true;
  }
  const rt = (doc.recordType ?? '').toLowerCase().trim();
  const st = (doc.sourceType ?? '').toLowerCase().trim();
  if (rt === 'tts' || rt === 'text_to_audio' || st === 'tts' || st === 'text_to_audio') {
    return true;
  }
  // Heuristic matching TextToAudioRecord shape when no transcript array exists
  if (
    typeof doc.fullText === 'string' &&
    typeof doc.audioUrl === 'string' &&
    typeof doc.gender === 'string' &&
    doc.transcript === undefined
  ) {
    return true;
  }
  return false;
}

function isCrossTenantResource(
  resource: Pick<LinkedResourceRef, 'organizationId' | 'orgId' | 'userId'>,
  recordingOrgId: string | null,
  recordingUserId?: string
): boolean {
  const resOrgId = resource.organizationId ?? resource.orgId ?? null;
  if (recordingOrgId) {
    return Boolean(resOrgId && resOrgId !== recordingOrgId);
  }
  if (resOrgId) {
    return true;
  }
  if (recordingUserId && resource.userId && resource.userId !== recordingUserId) {
    return true;
  }
  return false;
}

export function assertPurgeAuthorized(
  recording: RetentionRecordContext | AudioToTextRecord,
  auth: PurgeAuthorizationInput
): void {
  const { mode, actor, actorCanDelete, retentionEvaluation } = auth;

  if (!actor || typeof actor.uid !== 'string' || actor.uid.trim().length === 0) {
    throw new RetentionGovernanceError('UNAUTHORIZED', 'Authenticated actor is required for purge.');
  }

  const recordOrgId = resolveRecordOrgId(recording);
  const actorOrgId = resolveActorOrgId(actor);
  const isPlatformAdmin = isPlatformAdminActor(actor);

  if (!isPlatformAdmin && recordOrgId && actorOrgId !== recordOrgId) {
    throw new RetentionGovernanceError(
      'TENANT_MISMATCH',
      `Actor organization "${actorOrgId ?? 'none'}" cannot purge recording in organization "${recordOrgId}".`
    );
  }

  if (recording.legalHold === true) {
    throw new RetentionGovernanceError(
      'LEGAL_HOLD_ACTIVE',
      `Recording "${recording.id}" is under an active legal hold and cannot be purged.`
    );
  }

  if (mode === 'automatic_retention') {
    if (!retentionEvaluation || retentionEvaluation.eligibleForAutoPurge !== true) {
      throw new RetentionGovernanceError(
        'UNAUTHORIZED',
        `Recording "${recording.id}" is not eligible for automatic retention purge.`
      );
    }
    return;
  }

  const isGovernanceAdmin = canAdministerRetentionOrLegalHold(actor, recordOrgId);
  const isSingleTenantOwner = !recordOrgId && recording.userId === actor.uid && actorCanDelete === true;
  const hasExplicitDeleteInSameOrg =
    Boolean(recordOrgId && actorOrgId === recordOrgId) && actorCanDelete === true;

  if (!isPlatformAdmin && !isGovernanceAdmin && !isSingleTenantOwner && !hasExplicitDeleteInSameOrg) {
    throw new RetentionGovernanceError(
      'UNAUTHORIZED',
      `Actor "${actor.uid}" is not authorized to purge recording "${recording.id}".`
    );
  }
}

export function buildRecordingPurgePlan(params: {
  recording: RetentionRecordContext | AudioToTextRecord;
  linkedResources: PurgeLinkedResources;
  mode: 'automatic_retention' | 'manual';
  actor: RetentionActorContext;
  actorCanDelete?: boolean;
  retentionEvaluation?: RetentionEvaluationResult | null;
  now?: Date | string | number;
}): PurgePlan {
  const { recording, linkedResources, mode, actor, actorCanDelete, retentionEvaluation } = params;
  assertPurgeAuthorized(recording, { mode, actor, actorCanDelete, retentionEvaluation });

  const nowMs = resolveNowMs(params.now) ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const recordOrgId = resolveRecordOrgId(recording);
  const steps: PurgePlanStep[] = [];

  const addSorted = (
    items: string[] | undefined,
    buildStep: (id: string) => PurgePlanStep
  ) => {
    if (!items || items.length === 0) return;
    const uniqueSorted = [...new Set(items)].sort();
    for (const id of uniqueSorted) {
      steps.push(buildStep(id));
    }
  };

  // 1. Original audio objects in GCS (delete)
  addSorted(linkedResources.audioObjectPaths, (path) => ({
    stepId: `delete:audio_object:${path}`,
    resourceType: 'audio_object',
    resourceId: path,
    collectionOrBucket: 'gcs',
    action: 'delete',
    reason: 'Delete recording-owned audio object.',
  }));

  // 2. Transcript chunks, versions, and change manifests (delete)
  addSorted(linkedResources.transcriptChunkPaths, (path) => ({
    stepId: `delete:transcript_chunk:${path}`,
    resourceType: 'transcript_chunk',
    resourceId: path,
    collectionOrBucket: 'transcriptChunks',
    action: 'delete',
    reason: 'Delete recording-owned transcript chunk.',
  }));
  addSorted(linkedResources.transcriptVersionIds, (id) => ({
    stepId: `delete:transcript_version:${id}`,
    resourceType: 'transcript_version',
    resourceId: id,
    collectionOrBucket: 'transcriptVersions',
    action: 'delete',
    reason: 'Delete recording-owned transcript version metadata.',
  }));
  addSorted(linkedResources.transcriptChangeManifestIds, (id) => ({
    stepId: `delete:transcript_change_manifest:${id}`,
    resourceType: 'transcript_change_manifest',
    resourceId: id,
    collectionOrBucket: 'transcriptChanges',
    action: 'delete',
    reason: 'Delete recording-owned transcript change manifest.',
  }));

  // 3. Translation chunks and versions (delete)
  addSorted(linkedResources.translationChunkPaths, (path) => ({
    stepId: `delete:translation_chunk:${path}`,
    resourceType: 'translation_chunk',
    resourceId: path,
    collectionOrBucket: 'translationChunks',
    action: 'delete',
    reason: 'Delete recording-owned translation chunk.',
  }));
  addSorted(linkedResources.translationVersionIds, (id) => ({
    stepId: `delete:translation_version:${id}`,
    resourceType: 'translation_version',
    resourceId: id,
    collectionOrBucket: 'translations',
    action: 'delete',
    reason: 'Delete recording-owned translation version metadata.',
  }));

  // 4. Playback tokens (delete)
  addSorted(linkedResources.playbackTokenIds, (id) => ({
    stepId: `delete:playback_token:${id}`,
    resourceType: 'playback_token',
    resourceId: id,
    collectionOrBucket: 'recordingPlaybackTokens',
    action: 'delete',
    reason: 'Delete recording-scoped playback token.',
  }));

  // 5. transcriptions collection: delete recording-derived docs, preserve independent TTS records
  const sortedTranscriptions = [...(linkedResources.transcriptionDocs ?? [])].sort((a, b) =>
    a.id.localeCompare(b.id)
  );
  for (const doc of sortedTranscriptions) {
    if (isCrossTenantResource(doc, recordOrgId, recording.userId)) {
      steps.push({
        stepId: `skip:transcription_record:${doc.id}`,
        resourceType: 'transcription_record',
        resourceId: doc.id,
        collectionOrBucket: 'transcriptions',
        action: 'skip_cross_tenant',
        reason: 'Cross-tenant resource skipped.',
      });
    } else if (isIndependentTtsRecord(doc)) {
      steps.push({
        stepId: `preserve:tts_record:${doc.id}`,
        resourceType: 'tts_record',
        resourceId: doc.id,
        collectionOrBucket: 'transcriptions',
        action: 'preserve',
        reason: 'Independent TTS synthesis record preserved.',
      });
    } else {
      steps.push({
        stepId: `delete:transcription_record:${doc.id}`,
        resourceType: 'transcription_record',
        resourceId: doc.id,
        collectionOrBucket: 'transcriptions',
        action: 'delete',
        reason: 'Delete recording-derived transcription document.',
      });
    }
  }

  // 6. decisionHistory: delete recording-only decisions; redact/detach project-linked business records
  const sortedDecisions = [...(linkedResources.decisionHistoryDocs ?? [])].sort((a, b) =>
    a.id.localeCompare(b.id)
  );
  for (const doc of sortedDecisions) {
    if (isCrossTenantResource(doc, recordOrgId, recording.userId)) {
      steps.push({
        stepId: `skip:decision_history:${doc.id}`,
        resourceType: 'decision_history',
        resourceId: doc.id,
        collectionOrBucket: 'decisionHistory',
        action: 'skip_cross_tenant',
        reason: 'Cross-tenant decisionHistory skipped.',
      });
    } else if (doc.preserveBusinessRecord === true || Boolean(doc.projectId)) {
      steps.push({
        stepId: `redact_and_detach:decision_history:${doc.id}`,
        resourceType: 'decision_history',
        resourceId: doc.id,
        collectionOrBucket: 'decisionHistory',
        action: 'redact_and_detach',
        reason: 'Preserve project decision record while redacting/detaching recording reference.',
      });
    } else {
      steps.push({
        stepId: `delete:decision_history:${doc.id}`,
        resourceType: 'decision_history',
        resourceId: doc.id,
        collectionOrBucket: 'decisionHistory',
        action: 'delete',
        reason: 'Delete recording-only decisionHistory record.',
      });
    }
  }

  // 7. Independent/shared business records: meetingSessions, projectActivities, comments, tasks
  const addDetachSteps = (
    items: LinkedResourceRef[] | undefined,
    resourceType: 'meeting_session' | 'project_activity' | 'comment' | 'task',
    collectionOrBucket: string,
    reason: string
  ) => {
    if (!items || items.length === 0) return;
    const sorted = [...items].sort((a, b) => a.id.localeCompare(b.id));
    for (const item of sorted) {
      if (isCrossTenantResource(item, recordOrgId, recording.userId)) {
        steps.push({
          stepId: `skip:${resourceType}:${item.id}`,
          resourceType,
          resourceId: item.id,
          collectionOrBucket,
          action: 'skip_cross_tenant',
          reason: 'Cross-tenant resource skipped.',
        });
      } else {
        steps.push({
          stepId: `redact_and_detach:${resourceType}:${item.id}`,
          resourceType,
          resourceId: item.id,
          collectionOrBucket,
          action: 'redact_and_detach',
          reason,
        });
      }
    }
  };

  addDetachSteps(
    linkedResources.meetingSessions,
    'meeting_session',
    'meetingSessions',
    'Preserve meetingSession and redact/detach purged recording reference.'
  );
  addDetachSteps(
    linkedResources.projectActivities,
    'project_activity',
    'projectActivities',
    'Preserve projectActivity audit log and redact recording-derived excerpt.'
  );
  addDetachSteps(
    linkedResources.comments,
    'comment',
    'comments',
    'Preserve comment record and redact/detach purged recording reference.'
  );
  addDetachSteps(
    linkedResources.tasks,
    'task',
    'tasks',
    'Preserve task record and redact/detach purged recording reference.'
  );

  // 8. Root recording metadata document last (delete)
  steps.push({
    stepId: `delete:recording_metadata:${recording.id}`,
    resourceType: 'recording_metadata',
    resourceId: recording.id,
    collectionOrBucket: 'recordings',
    action: 'delete',
    reason: 'Delete root recording metadata document after child cleanup.',
  });

  return {
    planId: `purge_plan_${recording.id}_${mode}`,
    recordingId: recording.id,
    organizationId: recordOrgId,
    mode,
    requestedBy: actor.uid,
    createdAt,
    steps,
  };
}

export interface PurgeStepExecutor {
  executeStep(step: PurgePlanStep): Promise<void>;
}

export async function executeRecordingPurgePlan(params: {
  plan: PurgePlan;
  recording: RetentionRecordContext | AudioToTextRecord;
  auth: PurgeAuthorizationInput;
  executor: PurgeStepExecutor;
  previousRecord?: PurgeExecutionRecord | null;
  now?: Date | string | number;
}): Promise<PurgeExecutionRecord> {
  const { plan, recording, auth, executor, previousRecord } = params;
  const nowMs = resolveNowMs(params.now) ?? Date.now();
  const timestamp = new Date(nowMs).toISOString();

  // Immediate pre-flight check before any destructive operation
  assertPurgeAuthorized(recording, auth);

  if (previousRecord?.state === 'purged') {
    return previousRecord;
  }

  const completedSet = new Set<string>(previousRecord?.completedStepIds ?? []);
  const failedSteps: PurgeStepFailure[] = [];
  const attempts = (previousRecord?.attempts ?? 0) + 1;
  const startedAt = previousRecord?.startedAt ?? timestamp;

  let currentState: PurgeState = 'in_progress';

  for (const step of plan.steps) {
    if (completedSet.has(step.stepId)) {
      continue;
    }

    if (step.action === 'preserve' || step.action === 'skip_cross_tenant') {
      completedSet.add(step.stepId);
      continue;
    }

    try {
      await executor.executeStep(step);
      completedSet.add(step.stepId);
    } catch (err: any) {
      failedSteps.push({
        stepId: step.stepId,
        resourceType: step.resourceType,
        resourceId: step.resourceId,
        error: err?.message ? String(err.message) : String(err),
        failedAt: timestamp,
      });
    }
  }

  currentState = failedSteps.length === 0 ? 'purged' : 'failed';

  return {
    planId: plan.planId,
    recordingId: plan.recordingId,
    state: currentState,
    startedAt,
    updatedAt: timestamp,
    ...(currentState === 'purged' ? { completedAt: timestamp } : {}),
    completedStepIds: [...completedSet],
    failedSteps,
    attempts,
  };
}

