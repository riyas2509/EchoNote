import type { Request } from 'express';
import type admin from 'firebase-admin';

export interface TranscriptSegment {
  segmentId?: string;
  speaker: string;
  text: string;
  startTime: number;
  endTime: number;
  derivedFrom?: string[];
  supersededBy?: string[];
}

export interface Transcript {
  id: string;
  recordingId: string;
  userId: string;
  summary: string;
  actionItems: string[];
  segments: TranscriptSegment[];
  entities?: string[];
  meetingSessionId?: string;
  provenanceManifestId?: string;
  createdAt: string;
}

export interface Recording {
  id: string;
  projectId: string;
  userId: string;
  fileName: string;
  storagePath: string;
  status: 'uploading' | 'processing' | 'completed' | 'error';
  duration?: number;
  mimeType?: string;
  errorMessage?: string;
  meetingSessionId?: string;
  externalMeetingId?: string;
  provider?: MeetingPlatformProvider;
  provenanceManifestId?: string;
  isTrimmedVersion?: boolean;
  parentRecordingId?: string;
  trimRange?: {
    startTime: number;
    endTime: number;
    duration: number;
  };
  createdAt: string;
}

export interface CallSummary {
  mainTopic: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: string[];
}

export interface Bookmark {
  id: string;
  segmentIndex: number;
  speaker: string;
  text: string;
  timestamp: number;
  userName?: string;
}

export interface SpeakerMapping {
  [label: string]: string; // "Speaker 1" -> "John Doe"
}

// ============================================================================
// PROJECT COLLABORATION ROLES (Phase 1 Target Model & Backward Compatibility)
// ============================================================================

/**
 * Target canonical project collaboration roles:
 * - owner: Full project control, deletion, settings, and member management.
 * - admin: Manage project members/invites, edit/manage recordings, transcripts, and tasks.
 * - commenter: View permitted project recordings and transcripts; create and manage own comments.
 * - viewer: Read-only access to permitted project recordings and transcripts.
 */
export type TargetProjectRole = 'owner' | 'admin' | 'commenter' | 'viewer';

/**
 * Legacy project collaboration role preserved for non-destructive, backward-compatible
 * reading of existing Firestore documents without requiring immediate database migration.
 */
export type LegacyProjectRole = 'editor';

/**
 * Authoritative project collaboration role type representing both canonical target roles
 * and legacy stored roles.
 */
export type CollaborationRole = TargetProjectRole | LegacyProjectRole;

/**
 * Explicit alias to clearly distinguish Project-level collaboration role from Organization-level role.
 */
export type ProjectCollaborationRole = CollaborationRole;

/**
 * Normalizes any project collaboration role string (including legacy 'editor')
 * into the canonical target role: 'owner' | 'admin' | 'commenter' | 'viewer'.
 *
 * Non-destructive mapping:
 * - editor -> admin
 * - admin -> admin
 * - owner -> owner
 * - commenter -> commenter
 * - viewer -> viewer
 *
 * Safe default:
 * Unknown, missing, or invalid role values safely resolve to 'viewer' (least privilege).
 * Unknown values NEVER become admin.
 */
export function normalizeProjectRole(role?: string | null): TargetProjectRole {
  if (!role || typeof role !== 'string') return 'viewer';
  const normalized = role.toLowerCase().trim();
  switch (normalized) {
    case 'owner':
      return 'owner';
    case 'admin':
    case 'editor':
      return 'admin';
    case 'commenter':
      return 'commenter';
    case 'viewer':
      return 'viewer';
    default:
      return 'viewer';
  }
}

/**
 * Granular project capability permissions evaluated during server-side authorization.
 */
export type ProjectPermission =
  | 'VIEW'
  | 'COMMENT'
  | 'EDIT_CONTENT'
  | 'MANAGE_PROJECT'
  | 'MANAGE_MEMBERS'
  | 'DELETE_PROJECT';

export interface ProjectPermissions {
  canView: boolean;
  canComment: boolean;
  canEditContent: boolean;
  canManageProject: boolean;
  canManageMembers: boolean;
  canDeleteProject: boolean;
}

export interface ProjectAccessResolution {
  hasAccess: boolean;
  role: TargetProjectRole | null;
  rawRole?: string | null;
  isOwner: boolean;
  isDirectCreator: boolean;
  isOrgAdmin: boolean;
  isPlatformAdmin: boolean;
  organizationId?: string | null;
  project?: any;
  permissions: ProjectPermissions;
  reason?: string;
  notFound?: boolean;
  mfaRequired?: boolean;
  mfaRequirement?: string;
  mfaEnrolled?: boolean;
}

/**
 * Maps a canonical TargetProjectRole to its default permission capabilities.
 */
export function getProjectRolePermissions(role: TargetProjectRole | null): ProjectPermissions {
  if (!role) {
    return {
      canView: false,
      canComment: false,
      canEditContent: false,
      canManageProject: false,
      canManageMembers: false,
      canDeleteProject: false
    };
  }
  switch (role) {
    case 'owner':
      return {
        canView: true,
        canComment: true,
        canEditContent: true,
        canManageProject: true,
        canManageMembers: true,
        canDeleteProject: true
      };
    case 'admin':
      return {
        canView: true,
        canComment: true,
        canEditContent: true,
        canManageProject: true,
        canManageMembers: true,
        canDeleteProject: false
      };
    case 'commenter':
      return {
        canView: true,
        canComment: true,
        canEditContent: false,
        canManageProject: false,
        canManageMembers: false,
        canDeleteProject: false
      };
    case 'viewer':
    default:
      return {
        canView: true,
        canComment: false,
        canEditContent: false,
        canManageProject: false,
        canManageMembers: false,
        canDeleteProject: false
      };
  }
}

// ============================================================================
// ORGANIZATION ROLES (Preserved for Custom Claims and Enterprise Hierarchy)
// ============================================================================
export type AuthoritativeOrgRole = 'owner' | 'org_admin' | 'team_manager' | 'member' | 'viewer';
export type OrgRole = AuthoritativeOrgRole;

/**
 * Normalizes any legacy or arbitrary role string into an authoritative OrgRole.
 * Legacy mapping:
 * - 'owner', 'super_admin' -> 'owner'
 * - 'org_admin', 'admin' -> 'org_admin'
 * - 'team_manager', 'team_lead', 'manager', 'dept_manager', 'project_manager' -> 'team_manager'
 * - 'member' -> 'member'
 * - 'viewer', 'guest', or anything else -> 'viewer'
 */
export function normalizeOrgRole(role?: string | null): OrgRole {
  if (!role || typeof role !== 'string') return 'viewer';
  const r = role.toLowerCase().trim();
  if (r === 'owner' || r === 'super_admin') return 'owner';
  if (r === 'org_admin' || r === 'admin') return 'org_admin';
  if (r === 'team_manager' || r === 'team_lead' || r === 'manager' || r === 'dept_manager' || r === 'project_manager') return 'team_manager';
  if (r === 'member') return 'member';
  return 'viewer';
}

export type ReadStatus = 'not-read' | 'in-progress' | 'read';

export interface CustomClaims {
  orgId?: string;
  orgRole?: AuthoritativeOrgRole;
  role?: 'admin' | 'user';
  platform_admin?: boolean;
  isOwner?: boolean;
}

export interface OrgAuditEvent {
  id?: string;
  organizationId: string;
  actorUserId: string;
  actorEmail: string;
  targetUserId?: string;
  targetUserEmail?: string;
  previousRole?: string;
  newRole?: string;
  action:
    | 'ROLE_ASSIGNED'
    | 'ROLE_CHANGED'
    | 'ROLE_REVOKED'
    | 'OWNER_TRANSFERRED'
    | 'MEMBER_DEACTIVATED'
    | 'MEMBER_REACTIVATED'
    | 'MEMBER_INVITED'
    | 'MEMBER_REMOVED'
    | 'INVITATION_CANCELLED'
    | 'MEMBER_DEPARTMENT_ASSIGNED'
    | 'ORGANIZATION_CREATED'
    | 'SECURITY_UPDATED'
    | 'DOMAIN_ADDED'
    | 'DOMAIN_VERIFIED'
    | 'DOMAIN_VERIFICATION_FAILED'
    | 'DOMAIN_REMOVED'
    | 'SSO_LOGIN_SUCCESS'
    | 'SSO_LOGIN_FAILED'
    | 'SSO_LOGIN_BLOCKED'
    | 'SSO_CONFIGURATION_CREATED'
    | 'SSO_CONFIGURATION_UPDATED'
    | 'SSO_CONFIGURATION_DELETED'
    | 'SSO_BYPASS_BLOCKED'
    | 'SSO_TENANT_MISMATCH'
    | 'SSO_AUDIENCE_MISMATCH'
    | 'SSO_IDENTITY_MISMATCH'
    | 'SSO_TOKEN_TYPE_INVALID'
    | 'SSO_TOKEN_REPLAYED'
    | 'ENTERPRISE_LOGIN_SUCCESS'
    | 'ENTERPRISE_JIT_PROVISIONED'
    | 'SAML_CONFIGURATION_CREATED'
    | 'SAML_CONFIGURATION_UPDATED'
    | 'SAML_CONFIGURATION_ENABLED'
    | 'SAML_CONFIGURATION_DISABLED'
    | 'SAML_LOGIN_SUCCESS'
    | 'SAML_LOGIN_FAILURE'
    | 'SAML_LOGIN_BLOCKED'
    | 'SAML_CONFIGURATION_ERROR'
    | 'SSO_ENFORCEMENT_ENABLED'
    | 'SSO_ENFORCEMENT_DISABLED'
    | 'JIT_USER_CREATED'
    | 'JIT_USER_UPDATED'
    | 'JIT_MEMBER_CREATED'
    | 'JIT_ROLE_ASSIGNED'
    | 'JIT_ROLE_CHANGED'
    | 'JIT_DEPARTMENT_ASSIGNED'
    | 'JIT_MAPPING_APPLIED'
    | 'JIT_MAPPING_CONFLICT'
    | 'JIT_PROVISIONING_BLOCKED'
    | 'JIT_USER_DEACTIVATED'
    | 'JIT_USER_REACTIVATED'
    | 'IDENTITY_MAPPING_CREATED'
    | 'IDENTITY_MAPPING_UPDATED'
    | 'IDENTITY_MAPPING_DELETED'
    | 'PROJECT_DELETED'
    | 'PROJECT_OWNERSHIP_TRANSFERRED'
    | 'PROJECT_INVITATION_CREATED'
    | 'PROJECT_INVITATION_ACCEPTED'
    | 'PROJECT_INVITATION_REVOKED'
    | 'MFA_ENROLLMENT_STARTED'
    | 'MFA_ENABLED'
    | 'MFA_DISABLED'
    | 'MFA_CHALLENGE_SUCCESS'
    | 'MFA_CHALLENGE_FAILURE'
    | 'MFA_RECOVERY_USED'
    | 'MFA_RECOVERY_CODES_GENERATED'
    | 'MFA_RECOVERY_CODE_REDEEMED'
    | 'MEMBER_ACCOUNT_CLOSED'
    | 'ORGANIZATION_DELETION_REQUESTED'
    | 'INTEGRATION_CONFIG_UPDATED'
    | 'INTEGRATION_DISCONNECTED'
    | 'UPDATE_BILLING_CONTACT'
    | 'SUBSCRIPTION_CHANGED'
    | 'PAYMENT_COMPLETED'
    | 'PROJECT_ORG_LINKED'
    | 'API_KEY_GENERATED'
    | 'API_KEY_REVOKED'
    | 'SECURITY_EVENT_RESOLVED';
  timestamp: string;
  source?: string;
  details?: string;
  metadata?: Record<string, any>;
}

export interface ProjectMember {
  projectId: string;
  uid: string;
  userId?: string;
  email: string;
  role: CollaborationRole;
  status?: ReadStatus;
  isOnline?: boolean;
  joinedAt: string;
  displayName?: string;
  lastActive?: string | null;
  photoURL?: string | null;
}

export interface Invitation {
  id: string;
  email: string;
  projectId: string;
  projectName?: string;
  role: CollaborationRole;
  status: 'pending' | 'accepted' | 'declined';
  invitedBy: string;
  createdAt: string;
}

export interface Comment {
  id: string;
  recordingId: string;
  projectId: string;
  organizationId?: string;
  userId: string;
  userEmail: string;
  userName: string;
  content: string;
  timestampSeconds?: number;
  parentCommentId?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface Project {
  id: string;
  name: string;
  description?: string;
  userId: string;
  ownerEmail?: string;
  ownerName?: string;
  isDefault?: boolean;
  /** Canonical organization identifier for enterprise workspace projects */
  organizationId?: string | null;
  /** @deprecated Legacy organization identifier retained for backward compatibility */
  orgId?: string | null;
  /** Optional canonical project start date (strict YYYY-MM-DD calendar date) */
  startDate?: string;
  /** Optional canonical project end date (strict YYYY-MM-DD calendar date) */
  endDate?: string;
  members: ProjectMember[];
  createdAt: string;
  updatedAt?: string;
}

export interface SubscriptionEvent {
  type: 'upgrade' | 'downgrade' | 'renewal' | 'signup';
  from_plan?: SubscriptionTier;
  to_plan: SubscriptionTier;
  date: string;
  amount?: number;
}

export interface UserProfile {
  uid: string;
  email: string;
  name?: string;
  displayName?: string;
  photoURL?: string;
  avatarUrl?: string;
  role?: 'admin' | 'user';
  plan: SubscriptionTier;
  minutesUsed: number;
  extraMinutes?: number;
  thinkingUsed: number;
  monthlyThinkingLimit?: number;
  monthlyThinkingUsed?: number;
  thinkingTopupBalance?: number;
  monthlyMinuteLimit?: number;
  monthlyMinutesUsed?: number;
  minuteTopupBalance?: number;
  billingStartDate?: string; // ISO string
  lastResetDate?: string; // ISO string
  lastUsageResetDate?: string; // ISO string (backward compatible alias)
  planExpiresAt: string; // ISO string
  createdAt: string;
  subscriptionStartDate?: string; // ISO string
  billingCycle?: 'monthly' | 'yearly';
  nextRefreshDate?: string; // ISO string
  mfaEnabled?: boolean;
  mfaEnrolledAt?: string; // ISO string
  onboardingCompleted?: boolean;
  onboardingCompletedAt?: string; // ISO string
}

export interface Subscription {
  id: string;
  userId: string;
  plan: 'free' | 'pro' | 'team' | 'enterprise';
  status: string;
  razorpaySubscriptionId: string;
  razorpayPlanId: string;
  currentPeriodEnd: string;
  billingCycle?: string;
}

export interface Usage {
  userId: string;
  minutesUsed: number;
  monthlyLimit: number;
}

export type VoiceGender = 'male' | 'female';

export interface StrategicAnalysis {
  coreIntent: string;
  context: string;
  assumptions: string[];
  logicalGaps: string[];
  blindSpots: string[];
  strategicQuestions: string[];
  recommendations: string[];
  alternativePerspectives: string[];
  ignoredQuestions: string[];
  unresolvedTopics: UnifiedUnresolvedTopic[];
  decisionFramework: string;
  nextSteps: string[];
}

export interface DecisionIntelligenceResult {
  keyDecisions: string[];
  assumptions: string[];
  risksAndGaps: string[];
  alternativePerspectives: string[];
  ignoredQuestions: string[];
  unresolvedTopics: UnifiedUnresolvedTopic[];
  decisionClarity: string;
  nextActions: string[];
}

export interface DecisionHistoryItem {
  id: string;
  userId: string;
  title: string;
  inputType: 'transcript' | 'summary';
  inputText: string;
  output: DecisionIntelligenceResult;
  createdAt: string;
}

export interface TaggedTeamMember {
  name: string;
  email?: string;
  role?: string;
  reason: string;
  actionItems?: string[];
  avatarUrl?: string;
}

export interface SmartRecap {
  executiveSummary: [string, string, string] | string[]; // Exactly 3-bullet point executive summary
  taggedMembers: TaggedTeamMember[];
  generatedAt: string;
  recordingId?: string;
  meetingTopic?: string;
  strategicTakeaway?: string;
}

export interface AudioToTextRecord {
  id: string;
  userId: string;
  date: string;
  fileName: string;
  sourceType: 'live' | 'recorded';
  originalAudioUrl?: string;
  transcript: TranscriptSegment[];
  transcriptText?: string;
  speakers?: string[];
  summary?: CallSummary;
  smartRecap?: SmartRecap;
  status: 'pending' | 'processing' | 'completed' | 'error' | 'draft';
  processingStep?: string;
  errorMessage?: string;
  readStatus: ReadStatus;
  bookmarks: Bookmark[];
  qualityScore?: number;
  strategicAnalysis?: StrategicAnalysis;
  meetingIntelligence?: MeetingIntelligence;
  executionTracker?: ExecutionTracker;
  calendarReminders?: SmartReminderSystem;
  unifiedIntelligence?: UnifiedMeetingIntelligence;
  selectedModules?: string[];
  ownerEmail: string;
  speakerMap: SpeakerMapping;
  collaborators: ProjectMember[];
  group: string;
  projectId?: string;
  projectIds?: string[];
  storagePath?: string;
  meetingSessionId?: string;
  externalMeetingId?: string;
  provider?: MeetingPlatformProvider;
  provenanceManifestId?: string;
  isTrimmedVersion?: boolean;
  parentRecordingId?: string;
  trimRange?: {
    startTime: number;
    endTime: number;
    duration: number;
  };
  deletedAt?: string; // ISO string when moved to trash
  _file?: Blob | File;
  contentHash?: string;
  keywordIntelligence?: MeetingKeywordIntelligence;
  keywordAnalysis?: KeywordAnalysisDiagnostic;
  keywordAnalysisStatus?: KeywordAnalysisStatus;
  fileSize?: number;
  organizationId?: string | null;
  mimeType?: string;
  // Workstream 2.1: Versioned transcript, storage, and nullable retention metadata
  schemaVersion?: number;
  activeTranscriptVersion?: number;
  transcriptStorageMode?: TranscriptStorageMode;
  sourceLanguage?: string;
  storageGeneration?: number | string;
  retentionPolicyId?: string | null;
  retentionPolicyVersion?: number | null;
  retentionUntil?: string | null;
  legalHold?: boolean | null;
  legalHoldReason?: string | null;
  legalHoldSetBy?: string | null;
  legalHoldSetAt?: string | null;
  purgeState?: PurgeState | null;
  lifecycleId?: string;
  lifecycleMigratedAt?: string;
  createdAt?: unknown;
  ingestionJobId?: string | null;
  uploadSessionId?: string | null;
  ingestionStatus?: IngestionJobStatus | null;
  // Phase 2, Step C.5A: Monitored source and provider provenance
  sourceProvenance?: MonitoredSourceProvenance;
  sourceAssociations?: MonitoredSourceProvenance[];
}

export type TranscriptStorageMode = 'inline_v1' | 'dual_v1_v2' | 'chunked_v2';

export type PurgeState =
  | 'none'
  | 'pending'
  | 'in_progress'
  | 'purged'
  | 'failed';

export type RecordingPurgeGuardStatus = 'frozen' | 'purging' | 'purged';

export type DurableActiveWriterState =
  | 'creating_session'
  | 'session_active'
  | 'writing_in_flight'
  | 'completed'
  | 'aborted_confirmed'
  | 'abandoned_unissued'
  | 'revoked'
  | 'completed_unlinked';

export interface DurableActiveWriterCancellationEvidence {
  httpStatus: number;
  postCancelUploadStatus?: number | null;
  objectAbsentVerified: boolean;
  cancelledAt: string;
}

export interface DurableActiveWriterUnissuedEvidence {
  reason: string;
  confirmedAt: string;
}

export interface DurableActiveWriterRecord {
  writerId: string;
  recordingId: string;
  lifecycleId: string;
  uploadSessionId: string;
  userId: string;
  organizationId: string | null;
  storagePath: string;
  state: DurableActiveWriterState;
  resumableSessionUri?: string | null;
  leaseExpiresAt?: string | null;
  fencingGeneration?: number | null;
  verifiedGeneration?: string | number | null;
  cancellationEvidence?: DurableActiveWriterCancellationEvidence | null;
  unissuedEvidence?: DurableActiveWriterUnissuedEvidence | null;
  unlinkedReason?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface RecordingPurgeGuardRecord {
  recordingId: string;
  lifecycleId: string;
  ownerUserId?: string;
  organizationId?: string | null;
  status: RecordingPurgeGuardStatus;
  frozenAt: string;
  frozenBy: string;
  generation: number;
  reason?: string | null;
  updatedAt: string;
}

export interface RecordingLegalHoldRecord {
  recordingId: string;
  lifecycleId: string;
  organizationId: string | null;
  ownerUserId: string;
  held: boolean;
  reason?: string | null;
  setBy?: string | null;
  setAt?: string | null;
  releasedBy?: string | null;
  releasedAt?: string | null;
  releaseReason?: string | null;
  generation: number;
  updatedAt: string;
}

export interface RecordingPurgeCommitLockRecord {
  recordingId: string;
  lifecycleId: string;
  lastHoldGeneration: number;
  committedExecutionId: string | null;
  committedExecutionGeneration: number | null;
  committedAt: string | null;
  lockVersion: number;
  updatedAt: string;
}

export type DurablePurgeExecutionState =
  | 'frozen'
  | 'purging'
  | 'purged'
  | 'failed'
  | 'blocked_by_legal_hold';

export type PurgeManifestStatus = 'none' | 'draft' | 'sealed';

export type DurablePurgeManifestStatus = 'building' | 'sealing' | 'sealed' | 'failed';

export type PurgeManifestResourceCategory =
  | 'recording_metadata'
  | 'transcript_versions'
  | 'transcript_version_chunks'
  | 'staged_attempts'
  | 'staged_attempt_chunks'
  | 'transcriptions'
  | 'comments'
  | 'decision_history'
  | 'ingestion_jobs'
  | 'ingestion_job_attempts'
  | 'monitored_source_discoveries'
  | 'source_intelligence_contributions'
  | 'generated_reports'
  | 'audio_storage_objects'
  | 'content_dedup_index'
  | 'upload_sessions'
  | 'upload_idempotency_index'
  | 'zoom_import_jobs'
  | 'tasks_and_mirrors'
  | 'meeting_sessions'
  | 'meeting_provenance_manifests'
  | 'monitored_source_import_attempts'
  | 'project_activities'
  | 'transcription_reservations';

export type PurgeManifestLifecycleVerification =
  | 'direct_match'
  | 'trusted_parent_recording'
  | 'legacy_unverified_rejected';

export interface PreservedMeetingParticipant {
  id: string | null;
  externalUserId: string | null;
  name: string;
  email: string | null;
  role: string | null;
  joinedAt: string | null;
  leftAt: string | null;
}

export type PreservedJsonValue =
  | string
  | number
  | boolean
  | null
  | PreservedJsonValue[]
  | { [key: string]: PreservedJsonValue };

export interface ProjectActivityPreservationEvidence {
  kind: 'project_activity';
  resourcePath: string;
  projectId: string;
  userId: string;
  actionType: string;
  description: string;
  commentId: string | null;
  createdAt: string | number | null;
  userEmail: string | null;
  userName: string | null;
  organizationId: string | null;
  preservedFields: Record<string, PreservedJsonValue>;
}

export interface MeetingSessionPreservationEvidence {
  kind: 'meeting_session';
  provider: string;
  externalMeetingId: string;
  title: string;
  userId: string | null;
  organizationId: string | null;
  provenanceManifestId: string | null;
  participants: PreservedMeetingParticipant[];
  participantEmails: string[] | null;
}

export interface MeetingProvenancePreservationEvidence {
  kind: 'meeting_provenance_manifest';
  manifestId: string | null;
  meetingSessionId: string;
  provider: string | null;
  externalMeetingId: string;
  participants: PreservedMeetingParticipant[];
  participantEmails: string[] | null;
}

export interface ZoomImportJobPreservationEvidence {
  kind: 'zoom_import_job';
  externalMeetingId: string;
  fileId: string;
  meetingSessionId: string | null;
  userId: string | null;
  organizationId: string | null;
  hostEmail: string | null;
  hostId: string | null;
}

export type PurgeManifestPreservationEvidence =
  | ProjectActivityPreservationEvidence
  | MeetingSessionPreservationEvidence
  | MeetingProvenancePreservationEvidence
  | ZoomImportJobPreservationEvidence;

export interface PurgeManifestEntry {
  entryKey: string;
  category: PurgeManifestResourceCategory;
  storageSystem: 'firestore' | 'gcs';
  collectionOrBucket: string;
  resourceId: string;
  resourcePath: string;
  action: 'delete' | 'redact_and_detach' | 'preserve';
  lifecycleId: string | null;
  lifecycleVerification: PurgeManifestLifecycleVerification;
  ownerUserId: string | null;
  organizationId: string | null;
  gcsGeneration?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
  preservationEvidence?: PurgeManifestPreservationEvidence | null;
}

export interface PurgeManifestCategoryState {
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  cursor: string | null;
  count: number;
  pageCount: number;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface DurablePurgeManifestPage {
  manifestId: string;
  pageId: string;
  pageIndex: number;
  recordingId: string;
  lifecycleId: string;
  category: PurgeManifestResourceCategory;
  entryCount: number;
  entries: PurgeManifestEntry[];
  pageChecksum: string;
  createdAt: string;
}

export interface PurgeManifestPageDigest {
  pageId: string;
  pageIndex: number;
  category: PurgeManifestResourceCategory;
  entryCount: number;
  pageChecksum: string;
}

export interface PurgeManifestExclusionProof {
  category: string;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  verifiedBy: string;
  verifiedAt: string;
  verificationMethod: 'firestore_zero_match_probe';
  queriesChecked: string[];
  observedCounts: Record<string, number>;
  evidenceDigest: string;
}

export interface DurablePurgeManifestRecord {
  manifestId: string;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  organizationId: string | null;
  ownerUserId: string;
  status: DurablePurgeManifestStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  sealedAt: string | null;
  sealedBy: string | null;
  sealingToken?: string | null;
  requiredCategories: PurgeManifestResourceCategory[];
  inspectedCategories: PurgeManifestResourceCategory[];
  categoryStates: Record<string, PurgeManifestCategoryState>;
  categoryCounts: Record<string, number>;
  totalResourceCount: number;
  pageCount: number;
  pageDigests?: PurgeManifestPageDigest[];
  rollingPageSetHash: string;
  inventoryComplete: boolean;
  purgeEligible: boolean;
  checksum: string | null;
  checksumAlgorithm: 'sha256';
  unresolvedCategories?: string[];
  exclusionProofs?: PurgeManifestExclusionProof[];
  failureCode?: string | null;
  failureMessage?: string | null;
  failedAt?: string | null;
  generation: number;
}

export interface PurgeManifestReference {
  manifestId: string;
  status: PurgeManifestStatus;
  sealedAt?: string | null;
  sealedBy?: string | null;
  checksum?: string | null;
  totalResourceCount?: number | null;
  purgeEligible?: boolean | null;
}

export type PurgeFailureClass =
  | 'transient_infrastructure'
  | 'lease_ownership_loss'
  | 'transaction_contention'
  | 'invalid_identity'
  | 'malformed_state'
  | 'legal_hold_blocked'
  | 'invalid_manifest'
  | 'terminal_state';

export type DurablePurgeExecutionLeaseStatus = 'active' | 'released';

export interface DurablePurgeExecutionLeaseRecord {
  recordingId: string;
  executionId: string;
  lifecycleId: string;
  organizationId: string | null;
  ownerUserId: string;
  leaseOwnerId: string;
  leaseToken: string;
  fencingGeneration: number;
  status: DurablePurgeExecutionLeaseStatus;
  acquiredAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
  releasedAt?: string | null;
  lastIdempotencyKey?: string | null;
  updatedAt: string;
}

export interface DurablePurgeExecutionRecord {
  executionId: string;
  recordingId: string;
  lifecycleId: string;
  organizationId: string | null;
  ownerUserId: string;
  state: DurablePurgeExecutionState;
  generation: number;
  initiatedBy: string;
  authorizedMode: 'manual' | 'automatic_retention';
  legalHoldBlocked: boolean;
  legalHoldReason?: string | null;
  legalHoldObservedAt?: string | null;
  manifest?: PurgeManifestReference | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastFailureClass?: PurgeFailureClass | null;
  lastFailureRetryable?: boolean | null;
  createdAt: string;
  updatedAt: string;
  purgingStartedAt?: string | null;
  completedAt?: string | null;
}

export type PurgeCleanupOperationOutcome =
  | 'deleted'
  | 'redacted_and_detached'
  | 'preserved'
  | 'already_absent'
  | 'planned'
  | 'failed';

export type PurgeCleanupVerificationOutcome = 'verified' | 'unverified' | 'failed';

export interface DurablePurgeCheckpointRecord {
  checkpointId: string;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  manifestChecksum: string;
  workerId: string;
  leaseTokenHash: string;
  fencingGeneration: number;
  category: PurgeManifestResourceCategory;
  pageIndex: number;
  resourceIndex: number;
  entryKey: string;
  intendedAction: 'delete' | 'redact_and_detach' | 'preserve';
  operationOutcome: PurgeCleanupOperationOutcome;
  verificationOutcome: PurgeCleanupVerificationOutcome;
  hasActiveFailure?: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  timestamp: string;
}

export interface DurablePurgeCategoryProgressRecord {
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string;
  manifestChecksum: string;
  category: PurgeManifestResourceCategory;
  expectedResourceCount: number;
  expectedPageCount: number;
  lastCompletedPageIndex: number;
  verifiedCount: number;
  failedCount: number;
  historicalFailureCount?: number;
  completed: boolean;
  updatedAt: string;
}

export type PurgeExecutionAuditEventType =
  | 'PURGE_FAILED'
  | 'PURGE_INTERRUPTED_LEGAL_HOLD';

export interface PurgeExecutionAuditEvent {
  eventId: string;
  eventType: PurgeExecutionAuditEventType;
  recordingId: string;
  lifecycleId: string;
  executionId: string;
  executionGeneration: number;
  manifestId: string | null;
  manifestChecksum: string | null;
  organizationId: string | null;
  ownerUserId: string;
  authorizedMode: 'manual' | 'automatic_retention';
  actorOrWorkerId: string;
  fencingGeneration: number | null;
  categoryCompletionCounts: Record<string, number>;
  verifiedResourceCount: number;
  storageVerificationResult:
    | 'verified_empty'
    | 'skipped_part_a_non_destructive'
    | 'failed'
    | 'not_reached';
  finalGuardStatus: RecordingPurgeGuardStatus;
  finalExecutionState: DurablePurgeExecutionState;
  errorCode?: string | null;
  errorMessage?: string | null;
  failureClass?: PurgeFailureClass | null;
  timestamp: string;
}

export interface VersionedTranscriptSegment {
  segmentId: string;
  speaker: string;
  text: string;
  startTime: number;
  endTime: number;
  derivedFrom?: string[];
  supersededBy?: string[];
}

export interface TranscriptVersionMetadata {
  version: number;
  recordingId: string;
  recordingLifecycleId?: string;
  userId: string;
  sourceLanguage?: string;
  storageMode: TranscriptStorageMode;
  segmentCount: number;
  chunkCount: number;
  totalBytes: number;
  createdAt: string;
  createdBy?: string;
  parentVersion?: number;
  changeManifestId?: string;
  jobId?: string;
  transcriptionAttemptId?: string;
  leaseGeneration?: number;
  contentHash?: string;
  targetLanguageStrategy?: string;
  published?: boolean;
  stagedAttemptKey?: string;
  chunkSource?: 'staged_attempt' | 'direct_chunks';
  chunkPathPattern?: string;
}

export interface TranscriptChunkDocument {
  recordingId: string;
  version: number;
  chunkIndex: number;
  segmentCount: number;
  byteLength: number;
  segments: VersionedTranscriptSegment[];
  startSegmentId?: string;
  endSegmentId?: string;
  startTime?: number;
  endTime?: number;
}

export interface TranslationSegment {
  segmentId: string;
  sourceSegmentId: string;
  speaker: string;
  text: string;
  startTime: number;
  endTime: number;
}

export interface TranslationVersionMetadata {
  translationId: string;
  recordingId: string;
  sourceTranscriptVersion: number;
  targetLanguage: string;
  segmentCount: number;
  chunkCount: number;
  totalBytes: number;
  createdAt: string;
  model?: string;
}

export interface TranslationChunkDocument {
  recordingId: string;
  translationId: string;
  sourceTranscriptVersion: number;
  targetLanguage: string;
  chunkIndex: number;
  segmentCount: number;
  byteLength: number;
  segments: TranslationSegment[];
}

export type TranscriptChangeOperationType =
  | 'insert'
  | 'update'
  | 'delete'
  | 'split'
  | 'merge'
  | 'reassign_speaker';

export interface TranscriptChangeOperation {
  operation: TranscriptChangeOperationType;
  targetSegmentIds: string[];
  resultingSegmentIds?: string[];
  previousSpeaker?: string;
  newSpeaker?: string;
}

export interface TranscriptChangeManifest {
  manifestId: string;
  recordingId: string;
  fromVersion: number;
  toVersion: number;
  createdAt: string;
  createdBy: string;
  operations: TranscriptChangeOperation[];
}

export type TranscriptValidationErrorCode =
  | 'INVALID_SEGMENT_ID'
  | 'DUPLICATE_SEGMENT_ID'
  | 'INVALID_SPEAKER'
  | 'INVALID_TEXT'
  | 'INVALID_TIMESTAMPS'
  | 'NON_MONOTONIC_TIMESTAMPS'
  | 'SEGMENT_TOO_LARGE'
  | 'CHUNK_SEGMENT_LIMIT_EXCEEDED'
  | 'CHUNK_BYTE_LIMIT_EXCEEDED'
  | 'EMPTY_CHUNKS'
  | 'INVALID_CHUNK_INDEX'
  | 'ALIGNMENT_MISMATCH';

export interface TranscriptValidationError {
  code: TranscriptValidationErrorCode;
  message: string;
  segmentIndex?: number;
  segmentId?: string;
  chunkIndex?: number;
}

// Workstream 2.1.2: Organization retention policy, legal holds, and cascade purge types
export interface OrganizationRetentionPolicy {
  policyId: string;
  organizationId: string;
  version: number;
  retentionDays: number;
  effectiveFrom: string; // ISO-8601 timestamp
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export type RetentionEvaluationStatus =
  | 'unmanaged_no_policy'
  | 'policy_disabled'
  | 'pre_effective_date_unmanaged'
  | 'blocked_by_legal_hold'
  | 'fail_closed_invalid_data'
  | 'retained'
  | 'eligible_for_purge';

export interface RetentionEvaluationResult {
  eligibleForAutoPurge: boolean;
  blockedByLegalHold: boolean;
  status: RetentionEvaluationStatus;
  reason: string;
  effectiveRetentionUntil: string | null;
  evaluatedAt: string;
}

export type LegalHoldAuditAction = 'LEGAL_HOLD_PLACED' | 'LEGAL_HOLD_RELEASED';

export interface RetentionRemediationAuditEvent {
  eventId: string;
  recordingId: string;
  organizationId?: string | null;
  action: 'RETENTION_DECISION_REMEDIATED';
  actorUserId: string;
  actorRole: string;
  reason: string;
  appliedPolicyId: string;
  appliedPolicyVersion: number;
  retentionUntil: string;
  timestamp: string;
}

export interface LegalHoldAuditEvent {
  eventId: string;
  recordingId: string;
  organizationId?: string | null;
  action: LegalHoldAuditAction;
  actorUserId: string;
  actorRole: string;
  reason: string;
  previousReason?: string | null;
  timestamp: string;
}

export type PurgeActionType =
  | 'delete'
  | 'redact_and_detach'
  | 'preserve'
  | 'skip_cross_tenant';

export type PurgeResourceType =
  | 'recording_metadata'
  | 'transcript_version'
  | 'transcript_chunk'
  | 'transcript_change_manifest'
  | 'translation_version'
  | 'translation_chunk'
  | 'audio_object'
  | 'transcription_record'
  | 'tts_record'
  | 'decision_history'
  | 'meeting_session'
  | 'project_activity'
  | 'comment'
  | 'task'
  | 'playback_token';

export interface PurgePlanStep {
  stepId: string;
  resourceType: PurgeResourceType;
  resourceId: string;
  collectionOrBucket: string;
  action: PurgeActionType;
  reason: string;
}

export interface PurgePlan {
  planId: string;
  recordingId: string;
  organizationId?: string | null;
  mode: 'automatic_retention' | 'manual';
  requestedBy: string;
  createdAt: string;
  steps: PurgePlanStep[];
}

export interface PurgeStepFailure {
  stepId: string;
  resourceType: PurgeResourceType;
  resourceId: string;
  error: string;
  failedAt: string;
}

export interface PurgeExecutionRecord {
  planId: string;
  recordingId: string;
  state: PurgeState;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  completedStepIds: string[];
  failedSteps: PurgeStepFailure[];
  attempts: number;
}

// Workstream 2.1.3: Resumable upload sessions & tenant-scoped content deduplication
export type UploadSessionState =
  | 'initiated'
  | 'uploading'
  | 'finalizing'
  | 'verified'
  | 'queued'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'aborted'
  | 'duplicate_linked';

export interface UploadSessionRecord {
  sessionId: string;
  userId: string;
  organizationId: string | null;
  projectId: string | null;
  recordingId: string;
  recordingLifecycleId?: string;
  expectedFileName: string;
  expectedMimeType: string;
  expectedFileSize: number;
  expectedSha256: string;
  storagePath: string;
  idempotencyKey: string;
  skipIngestionJob?: boolean;
  state: UploadSessionState;
  expiresAt: string;
  verifiedGeneration?: string | number | null;
  verifiedSha256?: string | null;
  verifiedFileSize?: number | null;
  verifiedMimeType?: string | null;
  dedupScopeKey?: string | null;
  linkedCanonicalRecordingId?: string | null;
  createdAt: string;
  updatedAt: string;
  finalizedAt?: string | null;
  completedAt?: string | null;
  failureCode?: string | null;
  failureReason?: string | null;
  fencingToken?: string | null;
  fencingGeneration?: number | null;
  cleanupStatus?: 'pending' | 'cleaned' | 'delete_failed' | null;
  cleanupOwnerToken?: string | null;
  cleanupLeaseExpiresAt?: string | null;
  cleanupCompletedAt?: string | null;
  cleanedObjectGeneration?: string | number | null;
  cleanupError?: string | null;
}

export interface UploadIdempotencyIndexRecord {
  sessionId: string | null;
  actorScopeKey: string;
  idempotencyKey: string;
  recordingId?: string | null;
  linkedCanonicalRecordingId?: string | null;
  tombstoneState?: 'purged_recording' | null;
  purgedRecordingId?: string | null;
  purgedLifecycleId?: string | null;
  updatedAt?: unknown;
}

export interface ContentDedupIndexRecord {
  scopeKey: string;
  scopeType: 'organization' | 'personal';
  organizationId: string | null;
  userId: string;
  sha256: string;
  canonicalRecordingId: string;
  recordingLifecycleId?: string;
  storagePath: string;
  storageGeneration: string | number;
  createdAt: string;
  createdBySessionId: string;
}

// Workstream 2.2.1: Asynchronous ingestion job model & state machine
export type IngestionJobType = 'audio_transcription' | 'transcript_enrichment';

export type IngestionJobStatus =
  | 'queued'
  | 'leased'
  | 'processing'
  | 'retry_wait'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type IngestionDispatchStatus = 'pending' | 'dispatched' | 'failed';

export type KeywordAnalysisStatus = 'pending' | 'completed' | 'failed';

export interface KeywordAnalysisDiagnostic {
  status: KeywordAnalysisStatus;
  attemptedAt?: string | null;
  completedAt?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  attemptCount: number;
  repairedAt?: string | null;
  repairedBy?: string | null;
}

export interface IngestionJobResultMetadata {
  recordingId?: string;
  transcriptVersion?: number;
  segmentCount?: number;
  chunkCount?: number;
  sourceLanguage?: string;
  durationMs?: number;
  storageMode?: string;
  totalBytes?: number;
  qualityScore?: number;
  summary?: any;
  modelUsed?: string;
  transcriptionAttemptId?: string;
  leaseGeneration?: number;
  contentHash?: string;
  publishedAt?: string;
  alreadyPublished?: boolean;
  keywordIntelligence?: MeetingKeywordIntelligence;
  keywordCandidates?: SemanticKeywordCandidate[];
  keywordAnalysis?: KeywordAnalysisDiagnostic;
}

export interface IngestionJobCancellationMetadata {
  cancelledBy: string;
  cancelledAt: string;
  reason: string;
}

export interface IngestionJob {
  jobId: string;
  schemaVersion: number;
  recordingId: string;
  recordingLifecycleId?: string;
  uploadSessionId: string;
  userId: string;
  organizationId: string | null;
  jobType: IngestionJobType;
  status: IngestionJobStatus;
  dispatchStatus: IngestionDispatchStatus;
  dispatchEpoch?: number;
  dispatchTaskId?: string | null;
  dispatchTaskName?: string | null;
  dispatchAttempts?: number;
  dispatchedAt?: string | null;
  lastDispatchError?: string | null;
  idempotencyKey: string;
  contentHash: string;
  attemptCount: number;
  businessAttemptCount?: number;
  leaseRecoveryCount?: number;
  maxAttempts: number;
  maxLeaseRecoveries?: number;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  leaseOwner?: string | null;
  leaseGeneration: number;
  leaseExpiresAt?: string | null;
  lastHeartbeatAt?: string | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  keywordAnalysisStatus?: KeywordAnalysisStatus;
  cancellation?: IngestionJobCancellationMetadata | null;
  result?: IngestionJobResultMetadata | null;
}

export interface TextToAudioRecord {
  id: string;
  userId: string;
  date: string;
  textPreview: string;
  fullText: string;
  audioUrl: string;
  gender: VoiceGender;
  group: string;
  projectId?: string;
  projectIds?: string[];
  storagePath?: string;
  collaborators: ProjectMember[];
  deletedAt?: string; // ISO string when moved to trash
}

export interface AppNotification {
  id: string;
  title: string;
  message: string;
  timestamp: number;
  isRead: boolean;
  type: 'audio' | 'text' | 'error' | 'success' | 'info';
  link?: string;
  recordId?: string;
  notificationCategory?: 'PREREQUISITE_COMPLETED' | 'TASK_OVERDUE' | 'DEADLINE_PROPAGATED' | string;
  projectId?: string;
  taskId?: string;
  metadata?: Record<string, any>;
}

export enum AppWorkflow {
  HOME = 'home',
  AUDIO_TO_TEXT = 'audio-to-text',
  TEXT_TO_AUDIO = 'text-to-audio',
  DECISION_INTELLIGENCE = 'decision-intelligence',
  DECISION_HISTORY = 'decision-history',
  HISTORY = 'history',
  ADMIN_TRACKER = 'admin-tracker',
  PRODUCT_ANALYTICS = 'product-analytics',
  COLLABORATION_DASHBOARD = 'collaboration-dashboard',
  ORGANIZATION_DASHBOARD = 'organization-dashboard',
  GOOGLE_DRIVE_INTELLIGENCE = 'google-drive-intelligence',
  KEYWORD_INTELLIGENCE = 'keyword-intelligence'
}

export enum ProductEventName {
  SIGNUP_COMPLETED = 'SIGNUP_COMPLETED',
  FIRST_APP_ENTRY = 'FIRST_APP_ENTRY',
  ONBOARDING_VIEWED = 'ONBOARDING_VIEWED',
  CAPTURE_STARTED = 'CAPTURE_STARTED',
  AUDIO_UPLOADED = 'AUDIO_UPLOADED',
  RECORDING_STARTED = 'RECORDING_STARTED',
  TRANSCRIPTION_STARTED = 'TRANSCRIPTION_STARTED',
  TRANSCRIPTION_COMPLETED = 'TRANSCRIPTION_COMPLETED',
  INTELLIGENCE_ANALYSIS_STARTED = 'INTELLIGENCE_ANALYSIS_STARTED',
  INTELLIGENCE_ANALYSIS_COMPLETED = 'INTELLIGENCE_ANALYSIS_COMPLETED',
  DECISION_VIEWED = 'DECISION_VIEWED',
  DECISION_SAVED = 'DECISION_SAVED',
  HISTORY_VIEWED = 'HISTORY_VIEWED',
  DECISION_SEARCHED = 'DECISION_SEARCHED',
  DECISION_RETRIEVED = 'DECISION_RETRIEVED',
  EXECUTION_ITEM_CREATED = 'EXECUTION_ITEM_CREATED',
  EXECUTION_ITEM_COMPLETED = 'EXECUTION_ITEM_COMPLETED',
  RETURN_SESSION = 'RETURN_SESSION',
  UPGRADE_STARTED = 'UPGRADE_STARTED',
  SUBSCRIPTION_STARTED = 'SUBSCRIPTION_STARTED'
}

export interface ProductEventPayload {
  eventName: ProductEventName | keyof typeof ProductEventName;
  userId?: string;
  organizationId?: string;
  teamId?: string;
  sessionId?: string;
  plan?: string;
  source?: string;
  entityType?: 'decision' | 'task' | 'recording' | 'search' | 'session' | 'subscription' | 'onboarding' | 'history';
  entityId?: string; // safe internal identifier
  isHistorical?: boolean; // true when retrieval represents accessing past memory, not current session
  metadata?: {
    durationMs?: number;
    decisionCount?: number;
    taskCount?: number;
    searchQueryLength?: number;
    retrievalMatchCount?: number;
    sessionIndex?: number;
    daysSinceFirstSeen?: number;
    [key: string]: string | number | boolean | undefined;
  };
}

export interface StoredProductEvent extends ProductEventPayload {
  id: string;
  timestamp: string; // ISO 8601 string
  createdAt?: any;
}

export interface OrgDomain {
  domain: string;
  orgId: string;
  status: 'verified' | 'unverified';
  dnsTxtRecord?: string;
  verifiedAt?: string;
  createdAt: string;
}

export type EnterpriseSsoProtocol = 'SAML' | 'OIDC';

export type EnterpriseProviderType =
  | 'SAML'
  | 'OIDC'
  | 'MICROSOFT_ENTRA'
  | 'GOOGLE_WORKSPACE'
  | 'OKTA'
  | 'PING'
  | 'GENERIC_SAML'
  | 'GENERIC_OIDC';

export interface OidcProviderConfig {
  issuer: string; // e.g. https://login.microsoftonline.com/{tenantId}/v2.0 or https://accounts.google.com
  clientId: string; // Client / Application ID
  clientSecretMasked?: string; // e.g. "••••••••" (secrets are never returned raw to client)
  hasClientSecret?: boolean;
  scopes?: string[]; // e.g. ['openid', 'email', 'profile']
  entraTenantId?: string; // Optional Microsoft Entra tenant ID
  entraClientId?: string;
  enabled: boolean;
  status: 'draft' | 'configured' | 'verified' | 'active';
  identityPlatformStatus?: 'synced' | 'local_fallback' | 'manual_required';
  lastTestedAt?: string;
  lastTestStatus?: 'success' | 'failed';
  lastTestError?: string;
  updatedAt?: string;
}

export interface EnterpriseSsoConfig {
  protocol: EnterpriseSsoProtocol;
  providerType: EnterpriseProviderType;
  providerId: string; // Deterministic collision-safe ID: e.g. saml.<orgId> or oidc.<orgId>
  displayName: string;
  identityPlatformTenantId?: string; // Associated Identity Platform Tenant ID
  enabled: boolean;
  enforceSso: boolean;
  status: 'draft' | 'configured' | 'verified' | 'active';
  identityPlatformStatus?: 'synced' | 'local_fallback' | 'manual_required';
  saml?: SamlProviderConfig;
  oidc?: OidcProviderConfig;
  lastTestedAt?: string;
  lastTestStatus?: 'success' | 'failed';
  lastTestState?: 'CONFIGURATION_VALID' | 'CONFIGURATION_INVALID' | 'EXTERNAL_AUTH_REQUIRED' | 'PROVIDER_NOT_CONFIGURED' | 'IDENTITY_PLATFORM_NOT_ENABLED';
  lastTestError?: string;
  configuredAt?: string;
  configuredBy?: string;
  updatedAt?: string;
}

export interface SamlProviderConfig {
  providerId: string; // Deterministic collision-safe ID: e.g. saml.<orgId>
  displayName: string; // e.g. "Okta", "OneLogin", "Ping Identity", "Enterprise SAML"
  entityId: string; // IdP Entity ID / Issuer URI
  ssoUrl: string; // IdP Single Sign-On HTTP-POST / HTTP-Redirect Service URL
  x509Certificates: string[]; // X.509 public signing certificates (supports rotation)
  spEntityId?: string; // Service Provider Entity ID / Audience
  callbackUrl?: string; // ACS Callback URL
  enabled: boolean;
  status: 'draft' | 'configured' | 'verified' | 'active';
  identityPlatformStatus?: 'synced' | 'local_fallback' | 'manual_required';
  lastTestedAt?: string;
  lastTestStatus?: 'success' | 'failed';
  lastTestError?: string;
  updatedAt?: string;
}

export type OrgSsoEnforcementState = 'SSO_DISABLED' | 'SSO_OPTIONAL' | 'SSO_REQUIRED' | 'SSO_CONFIGURATION_ERROR';

export type OrgAllowedAuthMethod = 'EMAIL_PASSWORD' | 'GOOGLE' | 'MICROSOFT' | 'OIDC' | 'SAML';

export type RemovedGroupBehavior = 'KEEP_ROLE' | 'REVERT_TO_DEFAULT_ROLE' | 'REMOVE_DEPARTMENT' | 'DEACTIVATE_MEMBER';

export type DeactivationBehavior = 'SUSPEND_ACCESS' | 'REVOKE_MEMBERSHIP';

export interface OrgSecurityHealthIssue {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

export interface OrgSecurityHealthSummary {
  status: 'HEALTHY' | 'WARNING' | 'CONFIGURATION_ERROR';
  issues: OrgSecurityHealthIssue[];
  summary: {
    verifiedDomainsCount: number;
    ssoState: OrgSsoEnforcementState;
    ssoProvider: string;
    ssoProtocol: 'OIDC' | 'SAML';
    allowedAuthMethods: OrgAllowedAuthMethod[];
    jitEnabled: boolean;
    invitationRequired: boolean;
    mappingsCount: number;
    sessionTimeoutMinutes: number;
    mfaRequirement: string;
    adminSafetyVerified: boolean;
  };
}

export interface AuthDiscoveryResult {
  authMode: 'standard' | 'enterprise';
  domain: string;
  ssoEnforced: boolean;
  ssoEnforcementState?: OrgSsoEnforcementState;
  organizationName?: string;
  ssoProvider?: string;
  ssoProviderType?: EnterpriseProviderType;
  ssoProtocol?: 'OIDC' | 'SAML';
  providerId?: string;
  samlProviderId?: string;
  ssoProviderReady?: boolean;
  ssoConfigurationError?: boolean;
  ssoErrorMessage?: string;
  entraTenantId?: string;
  identityPlatformTenantId?: string;
  allowedAuthMethods: ('sso' | 'password' | 'google' | 'microsoft')[];
  rawAllowedAuthMethods?: OrgAllowedAuthMethod[];
  orgId?: string;
  isDomainVerified?: boolean;
}

export interface OrgIdentityMapping {
  id: string;
  orgId: string;
  provider: 'entra' | 'saml' | 'google' | 'oidc' | 'all';
  sourceType: 'group' | 'department' | 'job_title' | 'claim';
  sourceValue: string;
  targetRole: AuthoritativeOrgRole;
  targetDepartmentId?: string;
  targetDepartmentName?: string;
  enabled: boolean;
  priority: number; // 1 to 100, higher number = evaluated first
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrgJitSettings {
  jitProvisioningEnabled: boolean;
  provisioningMode: 'jit_allowed' | 'invitation_required';
  defaultJitRole: AuthoritativeOrgRole;
  defaultDepartmentId?: string;
  defaultDepartmentName?: string;
  roleManagementMode: 'manual' | 'idp_managed';
  syncIdentityAttributes: boolean;
  syncGroups: boolean;
  autoDeactivateRemovedUsers?: boolean;
  removedGroupBehavior?: RemovedGroupBehavior;
  deactivationBehavior?: DeactivationBehavior;
}

export interface OrgSecuritySettings {
  identityPlatformTenantId?: string;
  ssoStatus?: 'enabled' | 'disabled';
  ssoEnforcementState?: OrgSsoEnforcementState;
  ssoProtocol?: 'OIDC' | 'SAML';
  ssoProviderType?: EnterpriseProviderType;
  enforceSso?: boolean;
  allowedAuthMethods?: OrgAllowedAuthMethod[];
  entraTenantId?: string;
  entraClientId?: string;
  samlProvider?: SamlProviderConfig;
  oidcProvider?: OidcProviderConfig;
  ssoConfig?: EnterpriseSsoConfig | {
    enabled?: boolean;
    provider?: string;
    domainDiscovery?: boolean;
    jitEnabled?: boolean;
    defaultRole?: string;
  };
  allowedDomains?: string[] | string;
  enforceMfa?: boolean;
  mfaRequirement?: 'MFA_DISABLED' | 'MFA_OPTIONAL' | 'MFA_REQUIRED_ADMINS' | 'MFA_REQUIRED_ALL' | 'MFA_ENFORCED_ALL';
  sessionTimeoutMinutes?: number;
  enforceSessionTimeout?: boolean;
  twoFactorRequired?: boolean;
  allowedIpRanges?: string[];
  jitSettings?: OrgJitSettings;
  removedGroupBehavior?: RemovedGroupBehavior;
  deactivationBehavior?: DeactivationBehavior;
}

export interface Organization {
  id: string;
  name: string;
  domain?: string;
  domains?: OrgDomain[];
  ownerId: string;
  ownerEmail: string;
  plan: SubscriptionTier;
  createdAt: string;
  identityPlatformTenantId?: string;
  settings?: {
    allowedDomains?: string[];
    enforceMfa?: boolean;
    sessionTimeoutMinutes?: number;
    jitProvisioningEnabled?: boolean;
  };
  securitySettings?: OrgSecuritySettings;
}

export interface Team {
  id: string;
  orgId: string;
  name: string;
  description?: string;
  projectIds: string[];
  createdAt: string;
}

export interface Department {
  id: string;
  orgId: string;
  name: string;
  description?: string;
  projectIds: string[];
  createdAt: string;
  minutesUsed?: number;
  aiCost?: number;
  aiUsage?: number;
  aiBudgetLimit?: number;
}

export interface OrgMember {
  id: string;
  orgId: string;
  userId: string;
  email: string;
  name?: string;
  displayName?: string;
  role: OrgRole;
  departmentId?: string;
  departmentName?: string;
  teamId?: string;
  status: 'active' | 'pending' | 'deactivated';
  provisionedVia?: 'jit' | 'manual' | 'invitation';
  identityProvider?: string;
  syncedGroups?: string[];
  syncedAttributes?: Record<string, any>;
  lastActive?: string;
  joinedAt: string;
}

export interface OrgInvoice {
  id: string;
  orgId: string;
  date: string;
  amount: number;
  seats: number;
  status: 'paid' | 'pending' | 'overdue';
  plan: SubscriptionTier;
}

export interface ProjectActivity {
  id: string;
  projectId: string;
  userId: string;
  userEmail: string;
  userName: string;
  actionType: 'upload_file' | 'create_bookmark' | 'generate_decision' | 'create_transcript' | 'invite_member' | 'join_project' | 'decline_invite' | 'comment_added' | 'comment_updated' | 'comment_deleted';
  description: string;
  createdAt: any;
  metadata?: any;
}

export enum MainView {
  LANDING = 'landing',
  APP = 'app',
  AUTH = 'auth',
  PRIVACY = 'privacy',
  TERMS = 'terms',
  SECURITY = 'security',
  CONTACT = 'contact',
  DEMO = 'demo'
}

export type SubscriptionTier = 'guest' | 'free' | 'pro' | 'team' | 'enterprise';

export interface UsageStats {
  usedMinutes: number;
  totalMinutes: number;
  aiRequestCount: number;
  aiRequestLimit: number | 'unlimited';
  thinkingLimit: number | 'unlimited';
  extraMinutes?: number;
  plan: SubscriptionTier;
  mode: 'guest' | 'free' | 'pro';
  renewalDate: string;
  minutesPerFileLimit: number;
  monthlyThinkingLimit?: number;
  monthlyThinkingUsed?: number;
  thinkingTopupBalance?: number;
  monthlyMinuteLimit?: number;
  monthlyMinutesUsed?: number;
  minuteTopupBalance?: number;
}

export enum AuthStatus {
  UNAUTHENTICATED = 'unauthenticated',
  GUEST = 'guest',
  LOGGED_IN = 'logged-in'
}

export interface MeetingTopic {
  category: string;
  items: string[];
}

export interface UnifiedDecision {
  id: string;
  title: string;
  description: string;
  context: string;
  peopleInvolved: string[];
  confidenceLevel: 'High' | 'Medium' | 'Low';
  relatedTaskIds: string[];
  meetingSessionId?: string;
  sourceTimestamp?: number;
  transcriptSegmentIndex?: number;
}

export interface UnifiedTask {
  id: string;
  description: string;
  assignee: string;
  deadline?: string;
  priority: 'High' | 'Medium' | 'Low';
  relatedDecisionId?: string;
  meetingSessionId?: string;
  sourceTimestamp?: number;
  transcriptSegmentIndex?: number;
}

export interface UnifiedUnresolvedTopic {
  id: string;
  topic: string;
  context: string;
  reasonUnresolved: string;
  suggestedAction: string;
}

export type KeywordCategory =
  | 'technical'
  | 'project'
  | 'organization'
  | 'action'
  | 'metric'
  | 'topic'
  | 'general';

export interface SemanticKeywordCandidate {
  keyword: string;
  category: KeywordCategory | string;
  relevanceScore?: number;
}

export interface KeywordOccurrence {
  segmentIndex: number;
  startTime: number;
  endTime: number;
  speaker: string;
  matchedText: string;
  characterStart?: number;
  characterEnd?: number;
}

export interface MeetingKeywordRecord {
  keyword: string;
  normalizedKeyword: string;
  category: KeywordCategory | string;
  frequency: number;
  relevanceScore?: number;
  speakerDistribution: Record<string, number>;
  occurrences: KeywordOccurrence[];
}

export interface MeetingKeywordIntelligence {
  totalUniqueKeywords: number;
  totalKeywordOccurrences: number;
  language?: string;
  keywords: MeetingKeywordRecord[];
  analyzedAt: string;
  transcriptVersion?: number;
  contentHash?: string;
}

export interface MeetingIntelligence {
  productivityScore: number;
  productivityExplanation: string;
  clarityScore: number;
  clarityExplanation: string;
  actionabilityScore: number;
  actionabilityExplanation: string;
  effectivenessSummary: string;
  keyStrengths: string[];
  keyWeaknesses: string[];
  keywordIntelligence?: MeetingKeywordIntelligence;
}

export interface FollowUp {
  email: string;
  nextMeetingAgenda: string[];
  keyPendingItems: string[];
}

export interface ExecutionTask {
  id: string;
  description: string;
  assignee: string;
  status: 'Completed' | 'Pending' | 'Overdue' | 'In Progress';
}

export interface ExecutionTracker {
  totalTasks: number;
  completedTasks: number;
  pendingTasks: number;
  overdueTasks: number;
  completionRate: number;
  delayRate: number;
  tasks: ExecutionTask[];
  keyInsights: string[];
}

export interface CalendarReminder {
  id: string;
  title: string;
  description: string;
  suggestedDateTime: string;
  priority: 'High' | 'Medium' | 'Low';
  group: 'Immediate' | 'Upcoming' | 'Long-term';
  calendarEventFormat: {
    title: string;
    description: string;
    location?: string;
    startTime: string;
    endTime: string;
  };
}

export interface SmartReminderSystem {
  reminders: CalendarReminder[];
  summary: string;
}

export interface UnifiedMeetingIntelligence {
  title: string;
  summary: string[];
  topics: MeetingTopic[];
  keyInsights: string[];
  decisions: UnifiedDecision[];
  tasks: UnifiedTask[];
  unresolvedTopics: UnifiedUnresolvedTopic[];
  meetingIntelligence: MeetingIntelligence;
  strategicAnalysis: StrategicAnalysis;
  executionTracker: ExecutionTracker;
  calendarReminders: SmartReminderSystem;
  followUp: FollowUp;
  keywordIntelligence?: MeetingKeywordIntelligence;
}

export interface PlaybackMetadata {
  id: string;
  title: string;
  url: string;
  segmentIndex?: number;
}

export type PlaybackStatus = 'playing' | 'paused' | 'stopped';

export interface SubTask {
  id: string;
  title: string;
  completed: boolean;
}

export interface TaskActivity {
  id: string;
  action: string;
  performedBy: string;
  timestamp: string;
  details?: string;
}

export interface ProjectTask {
  id: string;
  projectId: string;
  title: string;
  description?: string;
  assigneeEmail: string;
  assigneeName?: string;
  assigneeId?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'done' | 'cancelled' | 'canceled';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  dueDate?: string;
  startDate?: string;
  milestoneId?: string;
  milestoneTitle?: string;
  sourceType?: 'manual' | 'meeting_decision' | 'meeting_action_item' | 'transcript_mention';
  sourceDecisionId?: string;
  sourceActionItem?: string;
  sourceMeetingSessionId?: string;
  sourceRecordingId?: string;
  isAiSuggested?: boolean;
  acceptedBy?: string;
  acceptedAt?: string;
  subTasks?: SubTask[];
  activityHistory?: TaskActivity[];
  prerequisiteTaskIds?: string[];
  dependencyStatus?: 'ready' | 'blocked' | 'completed';
  blockingPrerequisites?: Array<{ id: string; title: string; status: string }>;
  dependentTaskIds?: string[];
  activeExceptions?: Array<{ id: string; type: string; severity: string; title: string; status: string }>;
  revisitedMeetingIds?: string[];
  resolution?: {
    outcome: ContinuityResolutionOutcome;
    notes?: string;
    resolvedInMeetingId?: string;
    resolvedAt?: string;
    resolvedBy?: string;
    supersededByTaskId?: string;
    supersededByDecisionId?: string;
  };
  createdBy: string;
  creatorEmail?: string;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
  completedBy?: string;
}

// ============================================================================
// Step 3.2 — Meeting-to-Meeting Continuity & Unresolved Commitment Tracking
// ============================================================================

export type ContinuityItemType = 'open_commitment' | 'unresolved_decision' | 'deferred_topic' | 'blocker';

export type ContinuityResolutionOutcome = 'unresolved' | 'resolved' | 'superseded' | 'cancelled' | 'deferred';

export interface ContinuityItem {
  id: string;
  type: ContinuityItemType;
  title: string;
  description?: string;
  sourceType: 'task' | 'meeting_decision' | 'meeting_action_item' | 'unresolved_topic';
  sourceId?: string;
  sourceMeetingId: string | null;
  sourceMeetingTitle: string | null;
  sourceMeetingDate: string | null;
  status: 'pending' | 'in_progress' | 'completed' | 'unresolved' | 'deferred' | 'superseded' | 'cancelled';
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  assignee?: {
    name?: string;
    email?: string;
    id?: string;
  };
  dueDate?: string;
  startDate?: string;
  createdAt?: string;
  taskId?: string;
  prerequisiteTaskIds?: string[];
  blockingPrerequisites?: Array<{ id: string; title: string; status: string }>;
  revisitedMeetingIds?: string[];
  resolution?: {
    outcome: ContinuityResolutionOutcome;
    notes?: string;
    resolvedInMeetingId?: string;
    resolvedAt?: string;
    resolvedBy?: string;
    supersededByTaskId?: string;
    supersededByDecisionId?: string;
  };
}

export interface GetMeetingContinuityResponse {
  success: boolean;
  projectId: string;
  targetMeetingId?: string;
  priorMeetingsCount: number;
  summary: {
    totalUnresolvedItems: number;
    openCommitmentsCount: number;
    unresolvedDecisionsCount: number;
    deferredTopicsCount: number;
    blockersCount: number;
  };
  items: ContinuityItem[];
  priorMeetings: Array<{
    id: string;
    title: string;
    date: string | null;
  }>;
  provenance?: ReportProvenanceMetadata;
}

export interface ResolveContinuityItemPayload {
  itemId: string;
  taskId?: string;
  outcome: ContinuityResolutionOutcome;
  notes?: string;
  supersededByTaskId?: string;
  supersededByDecisionId?: string;
}

export interface ResolveContinuityItemResponse {
  success: boolean;
  message: string;
  item: ContinuityItem;
}

export interface TaskTemplateItem {
  id: string; // Template-internal identifier (e.g. "tpl_task_1")
  title: string;
  description?: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  startOffsetDays?: number; // Relative start date offset in days from instantiation anchor date
  dueOffsetDays?: number;   // Relative due date offset in days from instantiation anchor date
  prerequisiteTemplateItemIds?: string[]; // IDs of other template tasks within the same template that must finish first
  order?: number;
}

export interface TaskTemplate {
  id: string;
  name: string;
  description?: string;
  scope: 'organization' | 'project';
  organizationId?: string;
  projectId?: string;
  tasks: TaskTemplateItem[];
  createdBy: string;
  creatorEmail?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskExceptionHistoryEntry {
  id: string;
  action: 'created' | 'acknowledged' | 'in_progress' | 'resolved' | 'dismissed' | 'reopened' | 'updated' | 'assigned';
  performedBy: string; // User ID
  performedByName: string;
  performedByEmail: string;
  timestamp: string;
  details?: string;
  previousStatus?: string;
  newStatus?: string;
}

export type TaskExceptionType = 'blocked' | 'overdue' | 'at_risk' | 'dependency_issue' | 'other';
export type TaskExceptionSeverity = 'low' | 'medium' | 'high' | 'critical';
export type TaskExceptionStatus = 'open' | 'acknowledged' | 'in_progress' | 'resolved' | 'dismissed';

export interface TaskException {
  id: string;
  organizationId?: string;
  projectId: string;
  taskId: string;
  taskTitle?: string;
  type: TaskExceptionType;
  title: string;
  description: string;
  severity: TaskExceptionSeverity;
  status: TaskExceptionStatus;
  reporterId: string;
  reporterName: string;
  reporterEmail: string;
  assignedToId?: string;
  assignedToName?: string;
  assignedToEmail?: string;
  resolutionSummary?: string;
  resolvedAt?: string;
  resolvedById?: string;
  dismissalReason?: string;
  dismissedAt?: string;
  dismissedById?: string;
  history: TaskExceptionHistoryEntry[];
  source?: 'manual' | 'tracking_engine';
  deduplicationKey?: string;
  isAutoManaged?: boolean;
  createdAt: string;
  updatedAt: string;
}

// ==========================================
// Phase 1B, Step 3.7: Dependency & Deadline Tracking Models
// ==========================================

export type TrackingRiskLevel = 'critical' | 'high' | 'medium' | 'low';

export type TrackingRiskCategory =
  | 'overdue'
  | 'due_soon'
  | 'starting_soon'
  | 'blocked_by_prerequisite'
  | 'blocked_by_overdue_prerequisite'
  | 'downstream_deadline_at_risk'
  | 'unresolved_exception'
  | 'unscheduled_active_task';

export interface TaskRiskIndicator {
  taskId: string;
  taskTitle: string;
  category: TrackingRiskCategory;
  severity: TrackingRiskLevel;
  reason: string;
  details: string;
  dueDate?: string | null;
  startDate?: string | null;
  assigneeEmail?: string | null;
  prerequisiteIds?: string[];
  prerequisiteTitles?: string[];
  blockingTaskIds?: string[];
  associatedExceptionIds?: string[];
  detectedAt: string;
}

export interface ProjectTrackingMetrics {
  totalActiveTasks: number;
  completedTasks: number;
  overdueTasksCount: number;
  dueSoonTasksCount: number;
  startingSoonTasksCount: number;
  blockedTasksCount: number;
  blockedByOverduePrereqCount: number;
  downstreamRiskCount: number;
  activeExceptionsCount: number;
  unscheduledTasksCount: number;
  healthScore: number; // 0 - 100
  evaluatedAt: string;
  lastSuccessfulJobRunAt?: string | null;
  monitoringStatus: 'healthy' | 'degraded' | 'pending' | 'never_run';
}

export type DeterministicExecutionRiskType =
  | 'age_tier_escalation'
  | 'dependency_bottleneck'
  | 'repeated_deadline_slippage'
  | 'progress_drift';

export type DeterministicExecutionRiskSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface DeterministicExecutionRisk {
  riskId: string;
  riskType: DeterministicExecutionRiskType;
  severity: DeterministicExecutionRiskSeverity;
  projectId: string;
  sourceEntityType: 'task' | 'milestone' | 'decision';
  sourceTaskId?: string;
  sourceDecisionId?: string;
  title: string;
  provenance: {
    sourceRecordingId?: string | null;
    sourceMeetingSessionId?: string | null;
    sourceDecisionId?: string | null;
    sourceActionItem?: string | null;
  };
  signalIds: string[];
  evidence: string;
  detectedAt: string;
  supportingRefs: {
    taskIds?: string[];
    downstreamTaskIds?: string[];
    prerequisiteTaskIds?: string[];
    meetingIds?: string[];
    activityActions?: string[];
  };
  metrics: Record<string, any>;
}

export interface DeterministicExecutionRiskSummary {
  totalRisks: number;
  byType: Record<DeterministicExecutionRiskType, number>;
  bySeverity: Record<DeterministicExecutionRiskSeverity, number>;
}

export interface ProjectTrackingReport {
  projectId: string;
  organizationId?: string | null;
  metrics: ProjectTrackingMetrics;
  risks: TaskRiskIndicator[];
  deterministicRisks?: DeterministicExecutionRisk[];
  riskSummary?: DeterministicExecutionRiskSummary;
  historicalDataLimitations?: string[];
  contextCoverage?: {
    tasksCount: number;
    exceptionsCount: number;
    meetingsCount: number;
    continuityResolutionsCount: number;
    decisionsCount: number;
    meetingSnapshotsCount: number;
    truncatedSources: string[];
    failedSources: string[];
  };
  evaluatedAt: string;
  source: 'live_evaluation' | 'persisted_job';
}

export type MonitoringJobStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'retryable_failed';

export interface TrackingMonitoringJob {
  id: string;
  projectId: string;
  organizationId?: string | null;
  scope: 'project' | 'organization';
  status: MonitoringJobStatus;
  attempts: number;
  maxAttempts: number;
  leaseExpiresAt?: number | null;
  workerId?: string | null;
  lastError?: string | null;
  lastRunAt?: string | null;
  completedAt?: string | null;
  nextRetryAt?: number | null;
  summary?: {
    tasksEvaluated: number;
    risksDetected: number;
    exceptionsCreated: number;
    exceptionsResolved: number;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export type FollowUpMeetingStatus =
  | 'draft'
  | 'proposed'
  | 'awaiting_confirmation'
  | 'scheduled'
  | 'reschedule_requested'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface FollowUpParticipant {
  userId?: string;
  name: string;
  email: string;
  role?: string;
  status?: 'invited' | 'accepted' | 'declined' | 'tentative';
}

export interface FollowUpHistoryEntry {
  id: string;
  action: 'created' | 'proposed' | 'confirmed' | 'reschedule_requested' | 'rescheduled' | 'completed' | 'cancelled' | 'failed' | 'updated';
  performedBy: string; // User ID
  performedByName: string;
  performedByEmail: string;
  timestamp: string;
  details?: string;
  previousStatus?: string;
  newStatus?: string;
}

export interface FollowUpMeeting {
  id: string;
  organizationId?: string | null;
  projectId: string;
  relatedTaskIds: string[];
  relatedExceptionIds: string[];
  sourceMeetingSessionIds?: string[];
  relatedScheduleId?: string | null;
  relatedOccurrenceId?: string | null;
  title: string;
  purpose: string;
  generatedAgenda: string;
  userAuthoredAgenda?: string | null;
  structuredAgenda?: StructuredFollowUpAgenda | null;
  agendaGeneratedAt?: string | null;
  agendaReferenceDate?: string | null;
  agendaItemsCount?: number;
  reason: string;
  proposedParticipants: FollowUpParticipant[];
  proposedStartTime: string; // ISO 8601 string
  proposedEndTime: string;   // ISO 8601 string
  timezone: string;
  status: FollowUpMeetingStatus;
  provider: 'none' | 'google_calendar' | 'outlook_calendar' | 'zoom';
  externalEventId?: string | null;
  externalEventUrl?: string | null;
  lastSchedulingError?: string | null;
  confirmedAt?: string | null;
  rescheduledAt?: string | null;
  cancelledAt?: string | null;
  completedAt?: string | null;
  history: FollowUpHistoryEntry[];
  reasoningOutcome?: ReasoningMeetingOutcome;
  createdBy: string;
  creatorName: string;
  creatorEmail: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReasoningMeetingOutcome {
  rootCause: string;
  agreedDueDate: string;
  agreedStartDate?: string | null;
  autoPropagateDownstream: boolean;
  propagationPerformed: boolean;
  propagationSummary: {
    targetTaskId: string;
    updatedTaskCount: number;
    updatedTasks: Array<{
      taskId: string;
      title: string;
      startDate?: string | null;
      dueDate?: string | null;
      shiftDays?: number | null;
    }>;
    notificationsCreated: number;
  };
  resolvedExceptionIds?: string[];
  annotatedExceptionIds?: string[];
  completedAt: string;
  completedBy: {
    uid: string;
    name: string;
    email: string;
  };
}

export interface CompleteReasoningMeetingRequest {
  rootCause: string;
  agreedDueDate: string;
  agreedStartDate?: string;
  scheduleVersionToken: string;
  autoPropagateDownstream: boolean;
  resolveExceptionIds?: string[];
}

export interface CompleteReasoningMeetingResponse {
  success: boolean;
  message: string;
  meeting: FollowUpMeeting;
  reasoningOutcome: ReasoningMeetingOutcome;
}

export interface FollowUpRecommendationItem {
  id: string;
  category: 'exception_review' | 'prerequisite_unblock' | 'overdue_recovery' | string;
  urgency: 'critical' | 'high' | 'medium' | 'low' | string;
  title: string;
  reason: string;
  suggestedTaskIds: string[];
  suggestedExceptionIds: string[];
  participants: string[];
}

export interface FollowUpRecommendationsResponse {
  success: boolean;
  projectId: string;
  count: number;
  recommendations: FollowUpRecommendationItem[];
  persistentSummary?: {
    pending: number;
    approved: number;
    dismissed: number;
    snoozed: number;
    applied: number;
  };
  persistentRecommendations?: FollowUpRecommendationRecord[];
}

export interface FollowUpListCounts {
  total: number;
  draft: number;
  proposed: number;
  awaiting_confirmation: number;
  scheduled: number;
  reschedule_requested: number;
  completed: number;
  cancelled: number;
  failed: number;
}

export interface FollowUpListResponse {
  success: boolean;
  projectId: string;
  count: number;
  counts: FollowUpListCounts;
  meetings: FollowUpMeeting[];
}

export interface CreateFollowUpRequest {
  taskIds?: string[];
  exceptionIds?: string[];
  meetingSessionIds?: string[];
  title?: string;
  purpose?: string;
  reason?: string;
  customAgenda?: string;
  participants?: Array<string | { email: string; name?: string; role?: string; userId?: string }>;
  proposedStartTime?: string;
  proposedEndTime?: string;
  timezone?: string;
  allowDuplicate?: boolean;
}

export interface UpdateFollowUpRequest {
  title?: string;
  purpose?: string;
  generatedAgenda?: string;
  proposedStartTime?: string;
  proposedEndTime?: string;
  timezone?: string;
  status?: FollowUpMeetingStatus;
  participants?: Array<string | { email: string; name?: string; role?: string; userId?: string }>;
}

export interface RescheduleFollowUpRequest {
  newStartTime: string;
  newEndTime?: string;
  reason?: string;
}

export interface FollowUpActionResponse {
  success: boolean;
  message: string;
  meeting: FollowUpMeeting;
  alreadyScheduled?: boolean;
  providerStatus?: string;
  providerNotice?: string;
  existingFollowUpId?: string;
}

// ============================================================================
// Step 3.3D — Persistent Follow-Up Recommendations & Human Approval Lifecycle
// ============================================================================

export type FollowUpRecommendationType =
  | 'address_overdue_commitment'
  | 'resolve_blocked_dependency'
  | 'assign_unassigned_commitment'
  | 'review_repeated_slippage'
  | 'revisit_deferred_item'
  | 'review_execution_bottleneck'
  | 'investigate_progress_regression'
  | 'review_exception';

export type FollowUpRecommendationStatus =
  | 'pending'
  | 'approved'
  | 'dismissed'
  | 'snoozed'
  | 'applied';

export type FollowUpRecommendationApplyAction =
  | 'assign_task'
  | 'update_task_due_date'
  | 'update_task_priority'
  | 'transition_task_status'
  | 'create_follow_up_draft';

export interface FollowUpRecommendationHistoryEntry {
  id: string;
  action:
    | 'generated'
    | 'refreshed'
    | 'reopened_after_snooze'
    | 'approved'
    | 'dismissed'
    | 'snoozed'
    | 'applied';
  actorUid: string;
  actorName: string;
  actorEmail: string;
  timestamp: string;
  fromStatus: FollowUpRecommendationStatus | null;
  toStatus: FollowUpRecommendationStatus;
  details: string;
  metadata?: Record<string, any>;
}

export interface FollowUpRecommendationRecord {
  id: string;
  projectId: string;
  organizationId: string | null;
  type: FollowUpRecommendationType;
  title: string;
  factualTrigger: string;
  explanation: string;
  recommendedAction: string;
  suggestedActionType: FollowUpRecommendationApplyAction;
  supportedApplyActions: FollowUpRecommendationApplyAction[];
  priority: 'low' | 'medium' | 'high' | 'urgent';
  severity: 'low' | 'medium' | 'high' | 'critical';
  sourceSignalIds: string[];
  sourceRiskIds: string[];
  sourceTaskId: string | null;
  sourceDecisionId: string | null;
  sourceContinuityItemId: string | null;
  sourceExceptionId: string | null;
  sourceMeetingId: string | null;
  sourceRecordingId: string | null;
  sourceMeetingSessionId: string | null;
  targetKind: 'task' | 'exception' | 'continuity_topic' | 'decision';
  targetId: string;
  evidence: Record<string, any>;
  relevantDates: {
    dueDate?: string | null;
    startDate?: string | null;
    detectedAt?: string | null;
    snoozedUntil?: string | null;
  };
  evidenceFingerprint: string;
  dedupKey: string;
  status: FollowUpRecommendationStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  generatedByUid?: string | null;
  generatedByEmail?: string | null;
  approval: {
    approvedByUid: string;
    approvedByEmail: string;
    approvedByName: string;
    approvedAt: string;
    note?: string | null;
  } | null;
  dismissal: {
    dismissedByUid: string;
    dismissedByEmail: string;
    dismissedByName: string;
    dismissedAt: string;
    reason?: string | null;
  } | null;
  snooze: {
    snoozedByUid: string;
    snoozedByEmail: string;
    snoozedByName: string;
    snoozedAt: string;
    snoozedUntil: string;
    reason?: string | null;
  } | null;
  application: {
    appliedByUid: string;
    appliedByEmail: string;
    appliedByName: string;
    appliedAt: string;
    actionType: FollowUpRecommendationApplyAction;
    targetTaskId?: string | null;
    createdFollowUpMeetingId?: string | null;
    appliedPayload: Record<string, any>;
    resultSummary: string;
  } | null;
  version: number;
  history: FollowUpRecommendationHistoryEntry[];
}

export interface ListFollowUpRecommendationsResponse {
  success: boolean;
  projectId: string;
  totalCount: number;
  count: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  truncated?: boolean;
  summary: {
    pending: number;
    approved: number;
    dismissed: number;
    snoozed: number;
    applied: number;
  };
  recommendations: FollowUpRecommendationRecord[];
}

export interface GenerateFollowUpRecommendationsResponse {
  success: boolean;
  projectId: string;
  generatedCount: number;
  refreshedCount: number;
  reopenedFromSnoozeCount: number;
  unchangedCount: number;
  skippedDismissedCount: number;
  skippedAppliedCount: number;
  skippedSnoozedCount: number;
  truncated: boolean;
  recommendations: FollowUpRecommendationRecord[];
}

export interface ApplyFollowUpRecommendationPayload {
  actionType: FollowUpRecommendationApplyAction;
  expectedVersion?: number;
  assigneeEmail?: string;
  dueDate?: string;
  startDate?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  status?: 'in_progress' | 'completed';
  title?: string;
  purpose?: string;
  proposedStartTime?: string;
  proposedEndTime?: string;
  allowDuplicateFollowUp?: boolean;
}

export interface FollowUpRecommendationActionResponse {
  success: boolean;
  message: string;
  recommendation: FollowUpRecommendationRecord;
  updatedTask?: ProjectTask;
  createdFollowUpMeeting?: FollowUpMeeting;
}

// ============================================================================
// Step 3.3E — Continuity-Aware Follow-Up Agenda Generation
// ============================================================================

export type FollowUpAgendaCategory =
  | 'critical_overdue'
  | 'blocked_dependencies'
  | 'repeated_deferrals'
  | 'unresolved_commitments'
  | 'unassigned_commitments'
  | 'deadline_slippage'
  | 'execution_bottlenecks'
  | 'progress_regressions'
  | 'pending_recommendations'
  | 'deferred_topics';

export type FollowUpAgendaSourceOrigin = 'system_generated' | 'user_authored';

export type FollowUpAgendaExpectedOutcome =
  | 'decision'
  | 'owner_assignment'
  | 'blocker_resolution'
  | 'deadline_confirmation'
  | 'status_verification'
  | 'recommendation_review';

export interface FollowUpAgendaLinkedRecommendationMeta {
  id: string;
  type: FollowUpRecommendationType;
  status: FollowUpRecommendationStatus;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  title: string;
  snoozedUntil?: string | null;
  reconsideredAfterSnooze?: boolean;
}

export interface FollowUpAgendaItem {
  id: string;
  category: FollowUpAgendaCategory;
  priorityTier: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  sourceOrigin: FollowUpAgendaSourceOrigin;
  title: string;
  discussionObjective: string;
  evidence: string[];
  sourceEntityKind: 'task' | 'decision' | 'continuity_topic' | 'recommendation' | 'exception' | 'manual';
  sourceTaskId: string | null;
  sourceDecisionId: string | null;
  sourceContinuityItemId: string | null;
  sourceExceptionId: string | null;
  sourceMeetingIds: string[];
  sourceRecordingIds: string[];
  relatedRecommendationIds: string[];
  relatedRecommendationsMeta: FollowUpAgendaLinkedRecommendationMeta[];
  supportingSignalIds: string[];
  supportingRiskIds: string[];
  relevantDates: {
    dueDate?: string | null;
    startDate?: string | null;
    earliestMeetingDate?: string | null;
    latestMeetingDate?: string | null;
  };
  suggestedDiscussionQuestions: string[];
  expectedOutcome: FollowUpAgendaExpectedOutcome;
  userAuthoredNote?: string | null;
  previouslyIncludedInFollowUpId?: string | null;
  sortRank: number;
}

export interface FollowUpManualAgendaItem {
  id: string;
  title: string;
  notes?: string | null;
  expectedOutcome?: FollowUpAgendaExpectedOutcome;
  createdBy?: string | null;
  createdAt?: string | null;
}

export interface StructuredFollowUpAgenda {
  agendaId: string;
  projectId: string;
  targetMeetingId: string | null;
  followUpDraftId: string | null;
  referenceDate: string; // YYYY-MM-DD (UTC)
  generatedAt: string;   // ISO 8601 timestamp
  priorMeetingsCount: number;
  sourceMeetingIds: string[];
  categoriesIncluded: FollowUpAgendaCategory[];
  totalCandidateCount: number;
  returnedItemCount: number;
  truncated: boolean;
  limitations: string[];
  items: FollowUpAgendaItem[];
  manualItems: FollowUpManualAgendaItem[];
  userAuthoredAgendaHeader?: string | null;
  renderedText: string;
}

export interface GenerateFollowUpAgendaRequest {
  targetMeetingId?: string;
  followUpDraftId?: string;
  referenceDate?: string;
  maxItems?: number;
  maxPerCategory?: number;
  includeCategories?: FollowUpAgendaCategory[];
  persistDraft?: boolean;
  title?: string;
  purpose?: string;
  manualItems?: FollowUpManualAgendaItem[];
  userAuthoredAgenda?: string;
}

export interface GenerateFollowUpAgendaResponse {
  success: boolean;
  projectId: string;
  persisted: boolean;
  agenda: StructuredFollowUpAgenda;
  meeting?: FollowUpMeeting;
}

export interface AutomatedTaggingDetection {
  memberEmail: string;
  memberName: string;
  memberUid?: string;
  taskId?: string;
  taskTitle: string;
  actionDescription: string;
  transcriptQuote: string;
  confidence: number;
  detectedDeadline?: string;
  applied?: boolean;
  error?: string;
}

export interface AutomatedTaggingResult {
  success: boolean;
  detections: AutomatedTaggingDetection[];
  updatedTasksCount: number;
  createdTasksCount: number;
  updatedTaskIds: string[];
  createdTaskIds?: string[];
  failedCount?: number;
  failedItems?: Array<{ taskId?: string; taskTitle: string; reason: string }>;
  message?: string;
}

export interface ProjectMilestone {
  id: string;
  projectId: string;
  title: string;
  description?: string;
  startDate: string;
  dueDate: string;
  status: 'completed' | 'in_progress' | 'pending' | 'at_risk' | 'overdue';
  progressPercentage: number;
  totalTasks: number;
  completedTasks: number;
  targetDeliverable?: string;
  ownerName?: string;
}

export interface TimelineGanttItem {
  id: string;
  name: string;
  category: 'Milestone' | 'Task';
  assignee: string;
  status: 'completed' | 'in_progress' | 'pending' | 'overdue';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  startDateStr: string;
  dueDateStr: string;
  startOffsetDays: number;
  completedDays: number;
  remainingDays: number;
  totalDurationDays: number;
  progress: number;
  daysRemaining: number;
  isOverdue: boolean;
  details?: string;
}

export interface AuthAuditLog {
  id: string;
  eventType: string;
  action: string;
  status: 'denied' | 'allowed' | 'warning';
  severity: 'low' | 'medium' | 'high' | 'critical';
  actorUserId?: string | null;
  actorEmail?: string | null;
  organizationId?: string | null;
  projectId?: string | null;
  resourceId?: string | null;
  resourceType?: string | null;
  requiredPermission?: string | null;
  callerRole?: string | null;
  reason?: string;
  details?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, any>;
  timestamp: string;
}

// ============================================================================
// PHASE 1B: MEETING PROVENANCE & INTEGRATION SCHEMAS (Provider-Agnostic)
// ============================================================================

export type MeetingPlatformProvider =
  | 'zoom'
  | 'google_meet'
  | 'microsoft_teams'
  | 'webex'
  | 'native_upload'
  | 'custom';

export type MeetingIntegrationStatus =
  | 'active'
  | 'disconnected'
  | 'error'
  | 'pending_auth'
  | 'rate_limited'
  | 'suspended';

export type MeetingCaptureMode =
  | 'recording'
  | 'live_transcript'
  | 'post_meeting_webhook'
  | 'manual_upload';

export type MeetingParticipantRole =
  | 'host'
  | 'co_host'
  | 'presenter'
  | 'attendee'
  | 'guest';

export interface MeetingParticipant {
  id?: string;
  externalUserId?: string;
  name: string;
  email?: string;
  role: MeetingParticipantRole;
  joinedAt?: string;
  leftAt?: string;
}

export interface MeetingSourceReference {
  provider: MeetingPlatformProvider;
  externalMeetingId: string;
  calendarEventId?: string;
  sourceUrl?: string;
  seriesId?: string;
  captureMode: MeetingCaptureMode;
  instanceStartTime?: string;
}

export interface MeetingArtifactReference {
  artifactId: string;
  type: 'recording' | 'transcript' | 'summary' | 'decision_log' | 'task_manifest' | 'trimmed_recording';
  uri: string;
  mimeType?: string;
  contentHash?: string;
  sizeBytes?: number;
  derivedFromArtifactId?: string;
  trimRange?: {
    startTime: number;
    endTime: number;
    duration: number;
  };
  createdAt: string;
}

export interface MeetingProvenanceManifest {
  manifestId: string;
  meetingSessionId: string;
  provider: MeetingPlatformProvider;
  externalMeetingId: string;
  sourceReference: MeetingSourceReference;
  captureMode: MeetingCaptureMode;
  capturedAt: string;
  ingestedAt: string;
  schemaVersion: '1.0';
  rawArtifacts: MeetingArtifactReference[];
  participants: MeetingParticipant[];
  participantEmails?: string[];
  metadataHash?: string;
}

export interface MeetingSessionRecord {
  id: string;
  projectId?: string;
  organizationId?: string;
  userId: string;
  provider: MeetingPlatformProvider;
  externalMeetingId: string;
  calendarEventId?: string;
  title: string;
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  actualStartTime?: string;
  actualEndTime?: string;
  durationSeconds?: number;
  participants: MeetingParticipant[];
  participantEmails?: string[];
  sourceReference: MeetingSourceReference;
  recordingId?: string;
  transcriptId?: string;
  provenanceManifestId: string;
  status: 'scheduled' | 'capturing' | 'ingested' | 'processing' | 'completed' | 'failed';
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IntegrationConnectionPublicView {
  id: string;
  provider: MeetingPlatformProvider;
  status: MeetingIntegrationStatus;
  organizationId?: string;
  userId: string;
  scopes: string[];
  externalAccountEmail?: string;
  externalAccountName?: string;
  lastSyncAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IntegrationConnectionConfig {
  id: string;
  provider: MeetingPlatformProvider;
  status: MeetingIntegrationStatus;
  organizationId?: string;
  userId: string;
  scopes: string[];
  externalAccountId?: string;
  externalAccountEmail?: string;
  externalAccountName?: string;
  encryptedCredentials?: string;
  encryptionKeyId?: string;
  webhookSecretEncrypted?: string;
  refreshTokenExpiresAt?: string;
  lastSyncAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrgIntegrationPublicView {
  id: string;
  enabled: boolean;
  status: 'connected' | 'disconnected' | 'error' | 'pending';
  config: Record<string, any>;
  updatedAt?: string | null;
  hasEncryptedSecrets?: boolean;
  encryptionKeyId?: string;
}

export interface OrgIntegrationListResponse {
  success: boolean;
  organizationId: string;
  integrations: Record<string, OrgIntegrationPublicView>;
}

export interface OrgIntegrationDetailResponse {
  success: boolean;
  integration: OrgIntegrationPublicView;
}

export interface IngestMeetingPayload {
  provider: MeetingPlatformProvider;
  externalMeetingId: string;
  title: string;
  projectId?: string;
  organizationId?: string;
  calendarEventId?: string;
  startTime?: string;
  endTime?: string;
  participants: MeetingParticipant[];
  participantEmails?: string[];
  sourceReference: MeetingSourceReference;
  artifacts?: {
    recordingAudioBase64?: string;
    recordingMimeType?: string;
    recordingStoragePath?: string;
    transcriptText?: string;
    transcriptSegments?: TranscriptSegment[];
  };
}

export interface IngestMeetingResponse {
  meetingSessionId: string;
  provenanceManifestId: string;
  recordingId?: string;
  transcriptId?: string;
  status: 'ingested' | 'processing' | 'completed';
}

export interface GetMeetingProvenanceResponse {
  meetingSession: MeetingSessionRecord;
  provenanceManifest: MeetingProvenanceManifest;
  recording?: Recording | null;
  transcript?: Transcript | null;
  intelligence?: {
    decisions: UnifiedDecision[];
    tasks: UnifiedTask[];
  };
}

export interface UnassociatedMeetingItem {
  id: string;
  externalMeetingId: string;
  meetingInstanceUuid?: string | null;
  title: string;
  provider: MeetingPlatformProvider;
  actualStartTime?: string | null;
  durationSeconds?: number | null;
  participants: MeetingParticipant[];
  participantEmails?: string[];
  recordingId?: string | null;
  transcriptId?: string | null;
  provenanceManifestId?: string | null;
  organizationId?: string | null;
  status: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface UnassociatedMeetingsResponse {
  success: boolean;
  meetings: UnassociatedMeetingItem[];
  count: number;
  isTruncated: boolean;
  maxLimit: number;
}

export interface AssociateMeetingPayload {
  projectId: string | null;
}

export interface AssociateMeetingResponse {
  success: boolean;
  message: string;
  sessionId: string;
  projectId: string | null;
  organizationId?: string | null;
}

export interface ProjectMeetingListResponse {
  success: boolean;
  projectId: string;
  meetings: UnassociatedMeetingItem[];
  count: number;
}

export type ProjectSearchResultType = 'meeting' | 'transcript' | 'decision' | 'task' | 'unresolved_topic';

export interface ProjectSearchResultItem {
  id: string;
  type: ProjectSearchResultType;
  title: string;
  excerpt: string;
  date?: string | null;
  score: number;
  metadata: {
    meetingSessionId?: string | null;
    externalMeetingId?: string | null;
    meetingTitle?: string | null;
    recordingId?: string | null;
    transcriptId?: string | null;
    provenanceManifestId?: string | null;
    speaker?: string | null;
    timestampSeconds?: number | null;
    assignee?: string | null;
    status?: string | null;
    priority?: string | null;
    confidenceLevel?: string | null;
    sourceType?: 'evidence' | 'intelligence' | 'execution';
  };
}

export interface ProjectSearchResponse {
  success: boolean;
  projectId: string;
  query: string;
  totalMatches: number;
  countsByType: Record<ProjectSearchResultType, number>;
  results: ProjectSearchResultItem[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface SearchHistoryFilters {
  selectedTypes?: ProjectSearchResultType[];
  startDate?: string | null;
  endDate?: string | null;
}

export interface SearchHistoryEntry {
  id: string;
  userId: string;
  organizationId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  query: string;
  scope: 'global' | 'project';
  filters?: SearchHistoryFilters;
  createdAt: string;
  lastUsedAt: string;
}

export interface SearchHistoryListResponse {
  success: boolean;
  entries: SearchHistoryEntry[];
}

// ============================================================================
// PHASE 2, STEP C.5A: MONITORED SOURCE & DISCOVERED AUDIO CONTRACTS
// ============================================================================

export type MonitoredSourceType =
  | 'google_drive'
  | 'onedrive'
  | 'dropbox'
  | 'local_folder';

export type MonitoredSourceStatus =
  | 'active'
  | 'paused'
  | 'error'
  | 'reauth_required'
  | 'disconnected';

export interface InventoryPendingFolder {
  folderId: string;
  pageToken?: string | null;
  retryCount?: number;
  lastError?: string | null;
}

export interface InventoryBlockedFolder {
  folderId: string;
  reason: 'NOT_FOUND' | 'AUTHORIZATION_FAILED' | 'RETRY_LIMIT_EXCEEDED' | string;
  errorMessage: string;
  retryCount: number;
  firstFailedAt: string;
  lastFailedAt: string;
  nextRetryAt?: string | null;
}

export interface InventoryCheckpoint {
  rootFolderId: string;
  baselineStartPageToken: string;
  pendingFolders: InventoryPendingFolder[];
  blockedFolders?: InventoryBlockedFolder[];
  visitedFolderIds: string[];
  foldersScannedTotal: number;
  status: 'in_progress' | 'completed';
  updatedAt: string;
  version: number;
}

export interface MonitoredSourceRecord {
  id: string;
  organizationId: string | null;
  userId: string;
  sourceType: MonitoredSourceType;
  folderId: string;
  displayName: string;
  status: MonitoredSourceStatus;
  credentialRef?: string | null;
  lastSyncAt?: string | null;
  nextSyncAt?: string | null;
  syncCursor?: string | null;
  descendantFolderIds?: string[];
  shortcutTargetIds?: string[];
  errorMessage?: string | null;
  inventoryCheckpoint?: InventoryCheckpoint | null;
  movedSubtreeCheckpoint?: InventoryCheckpoint | null;
  folderHierarchy?: Record<string, string[]>;
  lastTransition?: {
    action: string;
    actorUserId: string;
    actorEmail?: string;
    timestamp: string;
    transitionVersion: number;
    credentialRef?: string | null;
  } | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  tag: string;
  keyId: string;
}

export interface MonitoredSourceCredentialRecord {
  id: string;
  provider: 'google_drive';
  organizationId: string | null;
  userId: string;
  connectedAccountEmail?: string;
  connectedAccountSubject?: string;
  scopes: string[];
  encryptedRefreshToken: EncryptedPayload;
  status: 'active' | 'revoked' | 'expired';
  version?: number;
  leaseGeneration?: number;
  createdAt: string;
  updatedAt: string;
  lastRefreshedAt?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
  disconnectedAt?: string | null;
  disconnectedBy?: string | null;
  diagnosticMetadata?: Record<string, unknown>;
  refreshLease?: {
    leaseOwner: string;
    leaseExpiresAt: string;
    generation: number;
  } | null;
}

export interface GoogleDriveOAuthStatePayload {
  stateId: string;
  nonce: string;
  organizationId: string | null;
  userId: string;
  provider: 'google_drive';
  exp: number;
  returnUrl?: string | null;
}

export interface MonitoredSourceProvenance {
  sourceId: string;
  sourceType: MonitoredSourceType;
  providerArtifactId: string;
  originalFileName: string;
  providerRevision?: string | null;
  providerModifiedAt?: string | null;
  importedAt: string;
  contentHash: string;
  fileSize: number;
}

export interface DiscoveredAudioPayload {
  sourceId: string;
  providerArtifactId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  providerModifiedAt?: string | null;
  providerRevision?: string | null;
  sha256?: string | null;
  providerMetadata?: Record<string, unknown>;
  openStream: () => Promise<NodeJS.ReadableStream | ReadableStream<Uint8Array> | Buffer>;
}

export interface MonitoredSourceImportAttempt {
  importKey: string;
  sourceId: string;
  providerArtifactId: string;
  providerRevision?: string | null;
  organizationId: string | null;
  userId: string;
  sessionId: string;
  recordingId: string;
  jobId?: string | null;
  status: 'initiated' | 'uploaded' | 'promotion_pending' | 'completed' | 'duplicate_linked' | 'failed';
  contentHash?: string | null;
  errorMessage?: string | null;
  storagePath?: string | null;
  leaseExpiresAt?: number | null;
  leaseWorkerId?: string | null;
  leaseToken?: string | null;
  leaseGeneration?: number | null;
  failureReason?: string | null;
  provisionalKey?: string | null;
  intendedContentKey?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// TASK & DEADLINE NOTIFICATIONS (Phase 3 Step 3.1)
// ============================================================================

export type TaskNotificationType =
  | 'task_assignment'
  | 'upcoming_deadline'
  | 'overdue_task'
  | 'blocked_task'
  | 'risk_escalation';

export type TaskNotificationDeliveryStatus =
  | 'pending'
  | 'processing'
  | 'dispatching'
  | 'sent'
  | 'retryable_failed'
  | 'permanently_failed'
  | 'ambiguous_delivery'
  | 'suppressed';

export type EscalationTier = 'tier_1_reminder' | 'tier_2_elevated' | 'tier_3_critical';

export type EscalationRoutingRole =
  | 'assignee'
  | 'prerequisite_owner'
  | 'downstream_assignee'
  | 'project_owner_admin';

export interface EscalationHistoryEntry {
  tier: EscalationTier;
  reason: string;
  timestamp: string;
  signalIds?: string[];
  riskIds?: string[];
}

export interface EscalationPolicyConfig {
  overdueDays: {
    tier1Reminder: number;
    tier2Elevated: number;
    tier3Critical: number;
  };
  unassignedDays: {
    tier2Elevated: number;
    tier3Critical: number;
  };
  slippage: {
    tier2MinRevisions: number;
    tier3MinRevisions: number;
    tier3MinCumulativeDays: number;
  };
  deferral: {
    tier2MinDeferrals: number;
    tier3MinDeferrals: number;
  };
  bottleneck: {
    tier2MinDownstream: number;
    tier3MinDownstream: number;
  };
}

export interface NotificationRoutingOutcome {
  id: string;
  projectId: string;
  organizationId: string | null;
  taskId: string;
  taskTitle: string;
  notificationType: TaskNotificationType;
  routingRole: EscalationRoutingRole;
  escalationTier: EscalationTier | null;
  reason: string;
  recipientMasked: string | null;
  recipientUid?: string | null;
  outcome:
    | 'queued'
    | 'reused'
    | 'suppressed'
    | 'permanently_failed'
    | 'no_eligible_recipient'
    | 'skipped';
  detail: string;
  notificationId?: string | null;
  sourceSignalIds: string[];
  sourceRiskIds: string[];
  previousEscalationHistory?: EscalationHistoryEntry[];
  evaluatedAt: string;
  referenceDate: string;
}


export interface TaskNotificationPayload {
  taskId: string;
  taskTitle: string;
  projectId: string;
  projectName?: string;
  organizationId?: string | null;
  recipientEmail: string;
  recipientName?: string;
  dueDate?: string | null;
  priority?: string | null;
  status?: string | null;
  exceptionId?: string | null;
  exceptionTitle?: string | null;
  exceptionSeverity?: string | null;
  details?: string | null;
  appUrl?: string;
  escalationTier?: EscalationTier | null;
  escalationReason?: string | null;
  routingRole?: EscalationRoutingRole | null;
  sourceRiskIds?: string[];
  sourceSignalIds?: string[];
}

export interface TaskNotificationRecord {
  id: string; // Deterministic deduplication key
  taskId: string;
  projectId: string;
  organizationId: string | null;
  type: TaskNotificationType;
  recipientEmail: string;
  recipientName?: string;
  eventHash: string;
  status: TaskNotificationDeliveryStatus;
  leaseExpiresAt: number | null;
  workerId: string | null;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  providerMessageId: string | null;
  payload: TaskNotificationPayload;
  escalationTier?: EscalationTier | null;
  escalationReason?: string | null;
  routingRole?: EscalationRoutingRole | null;
  sourceRiskIds?: string[];
  sourceSignalIds?: string[];
  escalationHistory?: EscalationHistoryEntry[];
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  dispatchStartedAt?: string | null;
  quarantinedAt?: string | null;
  reconciliation?: {
    reconciledBy: string;
    reconciledAt: string;
    reconciliationReason: string;
    reconciliationDecision: string;
  } | null;
}

// ============================================================================
// AH.183: MULTI-PROJECT RECORDING ASSOCIATION DATA MODELS & API INTERFACES
// ============================================================================

export interface AssociatedProjectInfo {
  id: string;
  name: string;
  isPrimary: boolean;
  canManage: boolean;
  role?: string | null;
  description?: string;
  color?: string;
}

export interface RecordingProjectsResponse {
  success: boolean;
  recordingId: string;
  primaryProjectId: string | null;
  projectIds: string[];
  projects: AssociatedProjectInfo[];
  canManageAssociations: boolean;
  error?: string;
}

export interface AddRecordingProjectRequest {
  projectId: string;
}

export interface AddRecordingProjectResponse {
  success: boolean;
  recordingId: string;
  primaryProjectId: string | null;
  projectIds: string[];
  projects: AssociatedProjectInfo[];
  message: string;
  error?: string;
}

export interface RemoveRecordingProjectResponse {
  success: boolean;
  recordingId: string;
  primaryProjectId: string | null;
  projectIds: string[];
  projects: AssociatedProjectInfo[];
  message: string;
  error?: string;
}

// ============================================================================
// AH.184: REPORT GENERATION DATA MODELS & EXPORT INTERFACES
// ============================================================================

export type ReportType = 'meeting_summary' | 'project_status' | 'management_review';
export type ReportFormat = 'pptx' | 'xlsx';

export interface GenerateReportRequest {
  reportType: ReportType;
  format: ReportFormat;
  meetingId?: string; // required for meeting_summary
  projectId?: string; // required for project_status, optional for management_review
  startDate?: string; // ISO date string (YYYY-MM-DD)
  endDate?: string;   // ISO date string (YYYY-MM-DD)
  includeAiSynthesis?: boolean; // optional opt-in for project_status and management_review
  idempotencyKey?: string; // optional client idempotency key for AI synthesis retries
}

export interface ReportMetadata {
  title: string;
  reportType: ReportType;
  format: ReportFormat;
  generatedAt: string;
  reportingPeriod?: {
    startDate?: string | null;
    endDate?: string | null;
  };
  projectContext?: {
    id: string;
    name: string;
  };
  meetingContext?: {
    id: string;
    title: string;
    date: string;
  };
}

export type ReportInsightClassification =
  | 'recorded_fact'
  | 'recorded_statement'
  | 'previously_generated_ai_content'
  | 'deterministic_finding'
  | 'ai_interpretation'
  | 'static_template';

export type ReportEvidenceSourceType =
  | 'task'
  | 'recording'
  | 'transcript_segment'
  | 'execution_signal'
  | 'risk_evaluation'
  | 'metric_aggregation';

export type ReportConfidenceLevel = 'high' | 'medium' | 'low';
export type ReportDataCompleteness = 'complete' | 'partial' | 'empty';

export interface ReportEvidenceLocator {
  sourceType: ReportEvidenceSourceType;
  sourceRecordId: string;
  sourceFieldPath?: string;
  segmentId?: string;
  segmentIndex?: number;
  startOffset?: number;
  endOffset?: number;
  excerpt?: string;
  sourceVersion?: number | string;
  sourceTimestamp?: string;
  contributingProjectIds?: string[];
}

export interface ReportEvidenceQuality {
  evidenceStrength: ReportConfidenceLevel;
  dataCompleteness: ReportDataCompleteness;
  interpretationConfidence?: ReportConfidenceLevel;
}

export interface ReportMetricPopulation {
  sourceProjectIds: string[];
  evaluatedTaskIds: string[];
  matchingTaskIds: string[];
  contributingTaskIds: string[];
  contributingRecordingIds?: string[];
  taskToProjectMap?: Record<string, string>;
  reportingPeriod?: {
    startDate?: string;
    endDate?: string;
  };
  snapshotDate?: string;
  calculationMethod?: string;
  numerator?: number;
  denominator?: number;
  includedStatusCategories?: string[];
  excludedTaskIds?: string[];
  excludedCategories?: string[];
  exclusionReason?: string;
  collectionLimits?: Record<string, number>;
  isTruncated: boolean;
}

export interface ReportInsightEvidence {
  insightId: string;
  category: string;
  statement: string;
  classification: ReportInsightClassification;
  locators: ReportEvidenceLocator[];
  quality: ReportEvidenceQuality;
  calculationMethod?: string;
  sourcePopulation?: ReportMetricPopulation;
  supportingInsightIds?: string[];
  limitations?: string[];
  requiresHumanApproval?: boolean;
  approved?: boolean;
}

export interface ReportReportingContext {
  reportingPeriod?: {
    startDate?: string;
    endDate?: string;
  };
  evidenceDate: string;
  collectionLimits?: Record<string, number>;
  isTruncated: boolean;
  missingCategories: string[];
  capabilityLimitations?: string[];
  limitations: string[];
}

export type IntelligenceEvaluationStatus =
  | 'complete'
  | 'partial'
  | 'truncated'
  | 'insufficient_data'
  | 'unsupported'
  | 'failed';

export type ReportObservationMode = 'current_state_snapshot' | 'period_bounded_evaluation';

export interface ReportIntelligencePeriod {
  observationMode: ReportObservationMode;
  referenceDate: string; // YYYY-MM-DD (UTC)
  timezone: 'UTC';
  startDate?: string;
  endDate?: string;
  historicalComparisonSupported: boolean;
  historicalComparisonBaselineDates?: string[];
}

export interface ReportExecutionSignalFinding {
  signalId: string;
  signalType:
    | 'overdue_task'
    | 'approaching_deadline'
    | 'blocked_dependency'
    | 'repeated_deferral'
    | 'multi_meeting_carryover'
    | 'unassigned_active_commitment'
    | 'deadline_slippage'
    | 'missed_milestone';
  projectId: string;
  sourceEntityType: 'task' | 'milestone' | 'decision';
  sourceTaskId?: string;
  sourceRecordingId?: string | null;
  title: string;
  evidence: string;
  detectedAt: string;
  evidenceInsightId?: string;
}

export interface ReportExecutionIntelligenceSection {
  status: IntelligenceEvaluationStatus;
  period: ReportIntelligencePeriod;
  totalSignals: number;
  byType: Record<string, number>;
  signals: ReportExecutionSignalFinding[];
  evaluatedPopulation?: ReportMetricPopulation;
  limitations: string[];
  warnings: string[];
  failureReason?: string;
}

export type ReportRiskSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface ReportRiskFinding {
  riskId: string;
  riskType:
    | 'age_tier_escalation'
    | 'dependency_bottleneck'
    | 'repeated_deadline_slippage'
    | 'progress_drift';
  severity: ReportRiskSeverity;
  projectId: string;
  sourceTaskId?: string;
  title: string;
  evidence: string;
  ruleAttribution: string;
  signalIds: string[];
  supportingTaskIds: string[];
  detectedAt: string;
  evidenceInsightId?: string;
}

export interface ReportRiskIntelligenceSection {
  status: IntelligenceEvaluationStatus;
  period: ReportIntelligencePeriod;
  totalRisks: number;
  byType: Record<string, number>;
  bySeverity: Record<ReportRiskSeverity, number>;
  risks: ReportRiskFinding[];
  evaluatedPopulation?: ReportMetricPopulation;
  historicalDataLimitations: string[];
  warnings: string[];
  failureReason?: string;
}

export interface AuthoritativeExecutionRelationship {
  linkedTaskId: string;
  relationshipType: 'task_source_recording' | 'continuity_resolution' | 'follow_up_conversion';
  sourceRecordId: string;
  projectId?: string;
}

export interface ReportVerifiedExecutionLink {
  linkedTaskId: string;
  relationshipType: 'task_source_recording' | 'continuity_resolution' | 'follow_up_conversion';
  sourceRecordId: string;
  projectId: string;
}

export interface ReportContinuityTopicFinding {
  itemId: string;
  category: string;
  projectId: string;
  title: string;
  reason: string;
  sourceTaskId?: string;
  sourceRecordingIds: string[];
  hasVerifiedExecutionLink: boolean;
  verifiedExecutionLink?: ReportVerifiedExecutionLink;
  evidenceInsightId?: string;
}

export interface ReportContinuityIntelligenceSection {
  status: IntelligenceEvaluationStatus;
  period: ReportIntelligencePeriod;
  unresolvedItemsCount: number;
  findings: ReportContinuityTopicFinding[];
  structuredAgendaRef?: StructuredFollowUpAgenda | null;
  limitations: string[];
  warnings: string[];
  failureReason?: string;
}

export interface ReportDeterministicIntelligence {
  executionSignals?: ReportExecutionIntelligenceSection;
  riskEvaluation?: ReportRiskIntelligenceSection;
  continuity?: ReportContinuityIntelligenceSection;
}

export interface ReportAiConclusion {
  conclusionId: string;
  category: string;
  statement: string;
  origin: 'ai_interpretation';
  projectId: string;
  supportingEvidenceIds: string[];
  reportingPeriod: ReportIntelligencePeriod;
  evidenceStrength: ReportConfidenceLevel;
  interpretationConfidence: ReportConfidenceLevel;
  limitations: string[];
}

export interface ReportAiRecommendation {
  recommendationId: string;
  projectId: string;
  proposedAction: string;
  rationale: string;
  supportingEvidenceIds: string[];
  expectedOutcomeHypothesis: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  priorityJustification: string;
  limitations: string[];
  requiresHumanApproval: true;
}

export type ReportAiStatus =
  | 'not_requested'
  | 'unsupported_report_type'
  | 'complete'
  | 'partial'
  | 'truncated'
  | 'insufficient_data'
  | 'failed';

export type ReportAiReason =
  | 'quota_exhausted'
  | 'provider_unconfigured'
  | 'insufficient_evidence'
  | 'provider_timeout'
  | 'provider_non_execution'
  | 'provider_error'
  | 'malformed_output'
  | 'validation_failed'
  | 'partial_validation'
  | 'truncated_data'
  | 'unsupported_report_type';

export interface ReportAiSynthesisSection {
  status: IntelligenceEvaluationStatus;
  period: ReportIntelligencePeriod;
  conclusions: ReportAiConclusion[];
  recommendations: ReportAiRecommendation[];
  limitations: string[];
  warnings: string[];
  failureReason?: string;
}

export interface ReportProvenanceMetadata {
  reportingContext: ReportReportingContext;
  sourceScopes: {
    authorizedProjectIds: string[];
    authorizedRecordingIds: string[];
    authorizedTaskIds: string[];
  };
  evidenceItems: ReportInsightEvidence[];
}

export interface MeetingReportData {
  meetingId: string;
  title: string;
  date: string;
  primaryProjectName: string;
  associatedProjects: string[];
  ownerEmail: string;
  summary: {
    mainTopic: string;
    keyPoints: string[];
    decisions: string[];
    actionItems: string[];
  };
  executiveSummary?: string[];
  strategicTakeaways?: string[];
  tasks: Array<{
    id: string;
    projectId?: string;
    title: string;
    assigneeName?: string;
    assigneeEmail: string;
    status: string;
    priority: string;
    dueDate?: string;
    resolution?: { outcome?: string } | null;
  }>;
  speakers: string[];
  transcriptExcerptCount: number;
  transcriptExcerpts?: Array<{
    speaker: string;
    text: string;
    startTime?: number;
    endTime?: number;
  }>;
  transcriptExcerptsTruncated?: boolean;
  transcriptStorageSource?: 'legacy_inline' | 'versioned_chunks';
  transcriptVersion?: number;
  provenance?: ReportProvenanceMetadata;
}

export interface ProjectReportMetrics {
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  pendingTasks: number;
  overdueTasks: number;
  tasksWithoutDeadline: number;
  tasksDueNext7Days: number;
  blockedTasks: number;
  activeOrFulfilledTasks?: number;
  activeTasks?: number;
  supersededOrCancelledTasks?: number;
  completionRate?: number;
}

export interface ProjectReportData {
  projectId: string;
  projectName: string;
  reportingDate: string;
  metrics: ProjectReportMetrics;
  tasks: Array<{
    id: string;
    projectId?: string;
    title: string;
    description?: string;
    assigneeName?: string;
    assigneeEmail: string;
    status: 'pending' | 'in_progress' | 'completed' | 'done' | 'cancelled' | 'canceled';
    priority: 'low' | 'medium' | 'high' | 'urgent';
    startDate?: string;
    dueDate?: string;
    isOverdue: boolean;
    dependencyStatus?: string;
    blockingPrerequisitesCount: number;
    resolution?: { outcome?: string } | null;
  }>;
  meetings: Array<{
    id: string;
    title: string;
    date: string;
    summaryTopic?: string;
    decisionsCount: number;
    actionItemsCount: number;
  }>;
  decisions: Array<{
    title: string;
    source: string;
    date: string;
    recordingId?: string;
  }>;
  outstandingActionItems: Array<{
    title: string;
    owner: string;
    dueDate?: string;
    priority: string;
    status: string;
  }>;
  provenance?: ReportProvenanceMetadata;
  deterministicIntelligence?: ReportDeterministicIntelligence;
  aiSynthesis?: ReportAiSynthesisSection;
}

export interface ManagementReviewData {
  projectName?: string;
  projectId?: string;
  reportingPeriod: {
    startDate: string;
    endDate: string;
  };
  generatedAt: string;
  executiveSummary: string[];
  metrics: ProjectReportMetrics;
  majorMilestones: Array<{
    title: string;
    status: string;
    date?: string;
  }>;
  keyDecisions: Array<{
    decision: string;
    context?: string;
    date: string;
    recordingId?: string;
  }>;
  blockersAndRisks: Array<{
    taskTitle: string;
    severity: string;
    blockerReason: string;
    owner: string;
  }>;
  overdueCommitments: Array<{
    taskTitle: string;
    owner: string;
    dueDate: string;
    daysOverdue: number;
    priority: string;
  }>;
  sourceMeetings: Array<{
    id: string;
    title: string;
    date: string;
  }>;
  structuredAgenda?: StructuredFollowUpAgenda | null;
  pendingRecommendations?: Array<{
    id: string;
    type: string;
    title: string;
    priority: string;
    status: string;
    targetId: string;
  }>;
  approvedUnappliedRecommendations?: Array<{
    id: string;
    type: string;
    title: string;
    priority: string;
    status: string;
    targetId: string;
  }>;
  executionSignalsSummary?: {
    totalSignals: number;
    byType: Record<string, number>;
  };
  riskDiffSummary?: {
    newRiskIds: string[];
    continuingRiskIds: string[];
    resolvedRiskIds: string[];
    previousOccurrenceId?: string | null;
  };
  limitations?: string[];
  provenance?: ReportProvenanceMetadata;
  deterministicIntelligence?: ReportDeterministicIntelligence;
  aiSynthesis?: ReportAiSynthesisSection;
}
// ============================================================================
// AH.186: REUSABLE PROJECT TEMPLATES & END-TO-END PROJECT WORKFLOWS
// ============================================================================

export type TemplateVisibility = 'private' | 'organization' | 'public';

export interface ProjectTemplateTask {
  id: string; // Stable template-task identifier
  title: string;
  description?: string;
  phase?: string; // Optional phase or milestone grouping (e.g. 'Planning', 'Execution')
  startOffsetDays?: number; // Relative start-day offset from anchor date
  dueOffsetDays?: number; // Relative due-day offset from anchor date
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  rolePlaceholder?: string; // e.g. 'Project Lead', 'Reviewer', 'Developer', 'Designer'
  acceptanceCriteria?: string[]; // Optional completion criteria
  prerequisiteTemplateItemIds: string[]; // Prerequisite template-task IDs
  order?: number;
}

export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  category?: 'meeting_followup' | 'feature_launch' | 'weekly_review' | 'research' | 'custom' | string;
  scope: 'project' | 'organization' | 'public';
  visibility?: TemplateVisibility;
  version: number;
  projectId?: string | null;
  organizationId?: string | null;
  tasks: ProjectTemplateTask[];
  phases?: string[]; // Ordered list of phases
  rolePlaceholders?: string[]; // List of roles used in this template
  isStarter?: boolean; // Starter template flag
  createdBy: string;
  creatorEmail: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectFromTemplatePayload {
  templateId: string;
  projectName: string;
  projectDescription?: string;
  anchorDate?: string; // ISO date YYYY-MM-DD
  organizationId?: string | null;
  roleMappings?: Record<string, { email: string; name?: string; userId?: string }>; // Map rolePlaceholder -> assigned user
}

export interface ProjectTemplateListResponse {
  success: boolean;
  templates: ProjectTemplate[];
}

export interface ProjectTemplateDetailResponse {
  success: boolean;
  template: ProjectTemplate;
}

export interface CreateProjectFromTemplateResponse {
  success: boolean;
  message: string;
  project: {
    id: string;
    name: string;
    description?: string;
    organizationId?: string | null;
    templateId: string;
    templateName: string;
    createdAt: string;
  };
  createdTasksCount: number;
  createdTaskIds: string[];
  tasks: any[];
}

// ==========================================
// Requirement 24.2 - Recurrence Scheduling Types
// ==========================================

export type RecurrenceFrequency = 'weekly' | 'biweekly' | 'monthly' | 'quarterly';

export interface RecurrenceScheduleConfig {
  frequency: RecurrenceFrequency;
  timeOfDay: string; // HH:mm format (24-hour, 00:00 - 23:59)
  timeZone: string; // Valid IANA time zone identifier (e.g., 'Asia/Kolkata', 'America/New_York')
  dayOfWeek?: number; // 0 = Sunday, 1 = Monday, ..., 6 = Saturday (required for 'weekly' and 'biweekly')
  dayOfMonth?: number; // 1 - 31, or -1 for last day of month (used for 'monthly' and 'quarterly')
  anchorDate: string; // ISO 8601 string or YYYY-MM-DD anchor date for cycle alignment
  startBoundary?: string | null; // Optional ISO 8601 start boundary
  endBoundary?: string | null; // Optional ISO 8601 end boundary
}

export interface RecurrenceValidationResult {
  valid: boolean;
  errors: string[];
}

export interface NextOccurrenceResult {
  nextOccurrence: string; // ISO 8601 UTC string (e.g., '2026-11-02T03:30:00.000Z')
  localOccurrence: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    timeZone: string;
    formatted: string;
  };
  cycleIndex?: number; // Zero-indexed cycle sequence from anchor
}

// ==========================================
// Requirement 24.3 - Recurring Schedule Persistence & Management Types
// ==========================================

export type ReportCoverageScope = 'all_time' | 'since_last_run' | 'rolling_7_days' | 'rolling_30_days' | 'custom_window';

export interface ReportCoverageConfig {
  scope: ReportCoverageScope;
  windowDays?: number; // Optional number of rolling days when scope is 'custom_window'
}

export interface ReportDeliveryConfig {
  recipients: string[]; // List of user email addresses to deliver reports to
  notifyOnFailure?: boolean; // Whether to send failure alerts to creator/recipients
}

export interface MeetingAutomationConfig {
  enabled: boolean;
  meetingTitleTemplate?: string;
  meetingDurationMinutes?: number;
  autoInviteAssignees?: boolean;
}

export interface RecurringScheduleExecutionMetadata {
  lastRunAt?: string | null;
  lastRunStatus?: 'success' | 'failed' | 'in_progress' | null;
  lastError?: string | null;
  consecutiveFailures?: number;
  totalRunCount?: number;
}

export interface RecurringSchedule {
  id: string;
  projectId: string;
  organizationId: string | null;
  title: string;
  description?: string;
  schedule: RecurrenceScheduleConfig;
  reportType: ReportType;
  formats: ReportFormat[];
  coverage: ReportCoverageConfig;
  delivery: ReportDeliveryConfig;
  meetingAutomation?: MeetingAutomationConfig;
  active: boolean;
  nextRunAt: string; // ISO 8601 UTC timestamp of next scheduled execution
  execution?: RecurringScheduleExecutionMetadata;
  createdAt: string; // ISO 8601 UTC timestamp
  updatedAt: string; // ISO 8601 UTC timestamp
  createdBy: {
    uid: string;
    email: string;
    name: string;
  };
  updatedBy?: {
    uid: string;
    email: string;
    name: string;
  };
}

export interface CreateRecurringScheduleRequest {
  title: string;
  description?: string;
  schedule: RecurrenceScheduleConfig;
  reportType: ReportType;
  formats: ReportFormat[];
  coverage?: ReportCoverageConfig;
  delivery: ReportDeliveryConfig;
  meetingAutomation?: MeetingAutomationConfig;
  active?: boolean;
}

export interface UpdateRecurringScheduleRequest {
  title?: string;
  description?: string;
  schedule?: RecurrenceScheduleConfig;
  reportType?: ReportType;
  formats?: ReportFormat[];
  coverage?: ReportCoverageConfig;
  delivery?: ReportDeliveryConfig;
  meetingAutomation?: MeetingAutomationConfig;
  active?: boolean;
}

export interface ListRecurringSchedulesResponse {
  success: boolean;
  projectId: string;
  schedules: RecurringSchedule[];
  total: number;
}

export interface RecurringScheduleResponse {
  success: boolean;
  message: string;
  schedule: RecurringSchedule;
}
// ==========================================
// Requirement 24.4 - Recurring Execution Worker & Artifact Types
// ==========================================

export type RecurringOccurrenceStatus = 'pending' | 'processing' | 'succeeded' | 'failed';

export interface GeneratedReportArtifact {
  id: string; // Deterministic artifact ID
  occurrenceId: string; // Stable occurrence ID
  scheduleId: string;
  projectId: string;
  organizationId: string | null;
  reportType: ReportType;
  format: ReportFormat;
  storagePath: string; // Server-controlled Firebase Storage path
  contentType: string; // MIME type ('application/vnd.openxmlformats-officedocument.presentationml.presentation' or 'spreadsheetml.sheet')
  fileSizeBytes: number;
  reportingPeriod: {
    startDate: string;
    endDate: string;
  };
  isTruncated: boolean;
  warnings: string[];
  generatedAt: string; // ISO 8601 UTC timestamp
}

export interface RecurringScheduleOccurrence {
  id: string; // Stable occurrence ID: \_\
  scheduleId: string;
  projectId: string;
  organizationId: string | null;
  scheduledFor: string; // ISO 8601 UTC canonical scheduled occurrence instant
  status: RecurringOccurrenceStatus;
  lease?: {
    workerId: string;
    leaseExpiresAt: string; // ISO 8601 UTC timestamp
    fencingToken: number;
  } | null;
  artifacts: GeneratedReportArtifact[];
  meetingId?: string | null;
  evaluatedRiskIds?: string[];
  error?: string | null;
  retryCount: number;
  claimedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProcessRecurringResult {
  claimedCount: number;
  completedCount: number;
  skippedCount: number;
  failedCount: number;
  occurrences: Array<{
    occurrenceId: string;
    scheduleId: string;
    status: RecurringOccurrenceStatus;
    error?: string;
  }>;
  provenance?: ReportProvenanceMetadata;
}

// ==========================================
// Requirement 24.5 - Recurring Report Notification & Delivery Types
// ==========================================

export type ReportDeliveryStatus =
  | 'queued'
  | 'processing'
  | 'sent'
  | 'retryable_failure'
  | 'permanent_failure';

export type ReportDeliveryNotificationType = 'report_ready' | 'report_failed';

export interface ReportDeliveryRecord {
  id: string; // Deterministic delivery ID: delivery_<occurrenceId>_<type>_<sha256(recipient)>
  occurrenceId: string;
  scheduleId: string;
  projectId: string;
  organizationId: string | null;
  notificationType: ReportDeliveryNotificationType;
  recipientEmail: string;
  status: ReportDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  workerId?: string | null;
  leaseExpiresAt?: string | null;
  providerMessageId?: string | null;
  artifacts?: Array<{
    artifactId: string;
    format: ReportFormat;
    reportType: ReportType;
    downloadUrl: string;
    fileSizeBytes: number;
  }>;
  reportingPeriod?: {
    startDate: string;
    endDate: string;
  };
  meetingId?: string | null;
  error?: string | null;
  lastAttemptAt?: string | null;
  sentAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReportDownloadTokenClaims {
  uid?: string;
  email: string;
  projectId: string;
  artifactId: string;
  occurrenceId: string;
  exp: number; // Expiration epoch in seconds
  iat: number;
}

// ============================================================================
// PHASE 2, STEP C.5B.2: AUTONOMOUS MONITORING OUTBOX & CONTROL-PLANE CONTRACTS
// ============================================================================

export interface SourceSyncScheduleRecord {
  id: string;
  organizationId: string | null;
  userId: string;
  status: 'active' | 'paused' | 'disabled';
  nextSyncAt: string;
  activeDispatchId: string | null;
  dispatchClaimOwner: string | null;
  dispatchClaimExpiresAt: number | null;
  dispatchFencingToken: number;
  version: number;
  updatedAt: string;
}

export type MonitoredSourceDispatchStatus =
  | 'claimed'
  | 'enqueued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'abandoned';

export interface MonitoredSourceDispatchRecord {
  id: string;
  sourceId: string;
  organizationId: string | null;
  userId: string;
  fencingToken: number;
  claimOwner: string;
  claimExpiresAt: number;
  status: MonitoredSourceDispatchStatus;
  taskName: string | null;
  retryCount: number;
  maxRetries: number;
  retryable?: boolean;
  nextRetryAt?: number | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MonitoredSourceDiscoveryStatus =
  | 'discovered'
  | 'deferred'
  | 'ready'
  | 'enqueued'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'unsupported'
  | 'superseded'
  | 'purged_recording';

export interface MonitoredSourceDiscoveryRecord {
  id: string;
  sourceId: string;
  organizationId: string | null;
  userId: string;
  providerArtifactId: string;
  providerRevision: string;
  parentFolderIds?: string[];
  fileName: string;
  mimeType: string;
  fileSize: number;
  providerModifiedAt: string;
  status: MonitoredSourceDiscoveryStatus;
  activeImportKey?: string | null;
  canonicalRecordingId?: string | null;
  recordingLifecycleId?: string | null;
  lastError?: string | null;
  intelligenceIndexStatus?: 'indexed' | 'failed' | 'not_eligible' | null;
  intelligenceIndexedAt?: string | null;
  intelligenceFailedAt?: string | null;
  intelligenceLastError?: string | null;
  discoveredAt: string;
  updatedAt: string;
}

export interface MonitoredSourceShortcutRecord {
  id: string;
  sourceId: string;
  organizationId: string | null;
  userId: string;
  shortcutId: string;
  targetId: string;
  targetMimeType?: string | null;
  parentFolderIds: string[];
  status: 'active' | 'removed';
  lastFencingToken?: number;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// FOLDER-WIDE INTELLIGENCE & CROSS-MEETING DATABASE TYPES
// ============================================================================

export interface SpeakerIntelligenceEntry {
  diarizationKey: string;
  displayName: string;
  isCustomName: boolean;
  occurrenceCount: number;
  segmentIndices?: number[];
  firstSpokeTime?: number;
  lastSpokeTime?: number;
  linkedIdentityId?: string | null;
}

export interface RecordingIntelligenceContribution {
  id: string; // `${sourceId}_${recordingId}`
  sourceId: string;
  monitoredSourceId: string;
  organizationId: string | null;
  userId: string;
  discoveryId?: string;
  providerArtifactId?: string;
  recordingId: string;
  recordingLifecycleId?: string;
  fileName: string;
  contentHash: string;
  transcriptVersion: number;
  status: 'completed' | 'pending' | 'failed';
  indexedAt: string;
  keywords: MeetingKeywordRecord[];
  speakers: SpeakerIntelligenceEntry[];
  provenance?: Record<string, any>;
  summary?: CallSummary;
}

export interface KeywordRecordingReference {
  recordingId: string;
  fileName: string;
  occurrences: number;
  speakerDistribution: Record<string, number>;
  firstObservedAt?: string | null;
  lastObservedAt?: string | null;
  sampleContexts?: Array<{
    segmentIndex: number;
    speaker: string;
    startTime: number;
    endTime: number;
    matchedText: string;
  }>;
  provenance?: ReportProvenanceMetadata;
}

export interface AggregatedFolderKeyword {
  keyword: string;
  normalizedKeyword: string;
  totalOccurrences: number;
  recordingCount: number;
  category?: string;
  recordings: KeywordRecordingReference[];
}

export interface AggregatedFolderSpeaker {
  speakerId: string; // `${recordingId}:${diarizationKey}`
  recordingId: string;
  fileName: string;
  diarizationKey: string;
  displayName: string;
  isCustomName: boolean;
  occurrenceCount: number;
  firstSpokeTime?: number;
  lastSpokeTime?: number;
  linkedIdentityId?: string | null;
}

export interface MonitoredSourceAnalytics {
  sourceId: string;
  folderName: string;
  monitoringStatus: string;
  lastSuccessfulSyncAt: string | null;
  totalDiscoveredFiles: number;
  completedFiles: number;
  pendingFiles: number;
  enqueuedFiles: number;
  processingFiles: number;
  failedFiles: number;
  deferredFiles: number;
  supersededFiles: number;
  totalUniqueIndexedRecordings: number;
  totalUniqueKeywords: number;
  totalKeywordOccurrences: number;
  topKeywords: Array<{
    keyword: string;
    normalizedKeyword: string;
    totalOccurrences: number;
    recordingCount: number;
  }>;
  speakerCount: number;
  speakerRosterSummary: Array<{
    displayName: string;
    recordingCount: number;
    recordings: Array<{
      recordingId: string;
      fileName: string;
      diarizationKey: string;
      isCustomName: boolean;
    }>;
  }>;
  indexingFreshness: 'up_to_date' | 'stale' | 'indexing';
  lastAnalyticsUpdate: string;
}

/**
 * Mirrors firestore.rules isAdmin(): requires a verified email and an
 * authoritative users/{uid} profile with role === 'admin', accountStatus !== 'closed',
 * and disabled !== true. Custom claims alone do not grant platform-admin status.
 */
export function resolveIsPlatformAdmin(params: {
  emailVerified?: boolean | null;
  profile?: {
    role?: string | null;
    accountStatus?: string | null;
    disabled?: boolean | null;
  } | null;
}): boolean {
  const { emailVerified, profile } = params;
  return Boolean(
    emailVerified === true &&
      profile?.role === 'admin' &&
      profile?.accountStatus !== 'closed' &&
      profile?.disabled !== true
  );
}

export interface AuthenticatedRequest extends Request {
  user?: admin.auth.DecodedIdToken & {
    orgId?: string;
    orgRole?: AuthoritativeOrgRole;
    role?: 'admin' | 'user';
    platform_admin?: boolean;
    isOwner?: boolean;
    idToken?: string;
  };
}

export interface TranscriptExportOptions {
  languageLabel?: string;
  isTranslation?: boolean;
}
