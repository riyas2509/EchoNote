import type express from 'express';
import {
  evaluateExecutionRisks,
  type ExecutionRisk,
  type ExecutionRiskReport,
  type MeetingSnapshotRecord,
} from './executionRisk.ts';
import type { AuthenticatedRequest } from '../middleware/auth.ts';

export const MAX_TRACKING_SCAN_DOCS = 500;
export const SAFE_TRACKING_PROJECT_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export interface TrackingContextCoverage {
  tasksCount: number;
  exceptionsCount: number;
  meetingsCount: number;
  continuityResolutionsCount: number;
  decisionsCount: number;
  meetingSnapshotsCount: number;
  truncatedSources: string[];
  failedSources: string[];
}

export interface ProjectTrackingInsightsPayload {
  success: true;
  projectId: string;
  metrics: any;
  risks: any[];
  deterministicRisks: ExecutionRisk[];
  riskSummary: ExecutionRiskReport['summary'];
  historicalDataLimitations: string[];
  contextCoverage: TrackingContextCoverage;
  evaluatedAt: string;
  source: 'live_evaluation';
}

export interface TrackingInsightsUiState {
  status: 'loading' | 'error' | 'empty_with_limitations' | 'empty_clean' | 'ready';
  hasDeterministicRisks: boolean;
  hasLimitations: boolean;
  totalDeterministicRisks: number;
  summaryBySeverity: Record<string, number>;
  summaryByType: Record<string, number>;
  limitations: string[];
  error: string | null;
}

/**
 * Pure UI state helper for the Tracking tab.
 * Never computes or fabricates risks; strictly reflects backend-supplied fields.
 */
export function deriveTrackingInsightsUiState(params: {
  loading: boolean;
  error: string | null;
  deterministicRisks: ExecutionRisk[];
  riskSummary: ExecutionRiskReport['summary'] | null;
  historicalDataLimitations: string[];
}): TrackingInsightsUiState {
  const limitations = Array.isArray(params.historicalDataLimitations)
    ? params.historicalDataLimitations.filter((l) => typeof l === 'string' && l.trim().length > 0)
    : [];
  const risks = Array.isArray(params.deterministicRisks) ? params.deterministicRisks : [];
  const totalDeterministicRisks =
    typeof params.riskSummary?.totalRisks === 'number' ? params.riskSummary.totalRisks : risks.length;

  const summaryBySeverity: Record<string, number> = {
    critical: params.riskSummary?.bySeverity?.critical ?? risks.filter((r) => r.severity === 'critical').length,
    high: params.riskSummary?.bySeverity?.high ?? risks.filter((r) => r.severity === 'high').length,
    medium: params.riskSummary?.bySeverity?.medium ?? risks.filter((r) => r.severity === 'medium').length,
    low: params.riskSummary?.bySeverity?.low ?? risks.filter((r) => r.severity === 'low').length,
  };

  const summaryByType: Record<string, number> = {
    age_tier_escalation:
      params.riskSummary?.byType?.age_tier_escalation ??
      risks.filter((r) => r.riskType === 'age_tier_escalation').length,
    dependency_bottleneck:
      params.riskSummary?.byType?.dependency_bottleneck ??
      risks.filter((r) => r.riskType === 'dependency_bottleneck').length,
    repeated_deadline_slippage:
      params.riskSummary?.byType?.repeated_deadline_slippage ??
      risks.filter((r) => r.riskType === 'repeated_deadline_slippage').length,
    progress_drift:
      params.riskSummary?.byType?.progress_drift ??
      risks.filter((r) => r.riskType === 'progress_drift').length,
  };

  let status: TrackingInsightsUiState['status'];
  if (params.loading) {
    status = 'loading';
  } else if (params.error) {
    status = 'error';
  } else if (risks.length > 0) {
    status = 'ready';
  } else if (limitations.length > 0) {
    status = 'empty_with_limitations';
  } else {
    status = 'empty_clean';
  }

  return {
    status,
    hasDeterministicRisks: risks.length > 0,
    hasLimitations: limitations.length > 0,
    totalDeterministicRisks,
    summaryBySeverity,
    summaryByType,
    limitations,
    error: params.error || null,
  };
}

interface BoundedQueryResult {
  docs: any[];
  truncated: boolean;
  failed: boolean;
}

async function fetchBoundedCollectionDocs(
  queryOrRef: any,
  limitCount: number = MAX_TRACKING_SCAN_DOCS
): Promise<BoundedQueryResult> {
  try {
    if (!queryOrRef || typeof queryOrRef.limit !== 'function') {
      return { docs: [], truncated: false, failed: false };
    }
    const snap = await queryOrRef.limit(limitCount + 1).get();
    const rawDocs = Array.isArray(snap?.docs) ? snap.docs : [];
    const truncated = rawDocs.length > limitCount;
    const docs = rawDocs.slice(0, limitCount).map((d: any) => ({
      ...(typeof d.data === 'function' ? d.data() : d),
      id: d.id,
    }));
    return { docs, truncated, failed: false };
  } catch {
    return { docs: [], truncated: false, failed: true };
  }
}

function belongsToProjectTenant(doc: any, projectId: string, organizationId: string | null): boolean {
  if (!doc || typeof doc !== 'object') return false;
  if (doc.projectId !== undefined || Array.isArray(doc.projectIds)) {
    const primaryMatch = doc.projectId === projectId;
    const multiMatch = Array.isArray(doc.projectIds) && doc.projectIds.includes(projectId);
    if (!primaryMatch && !multiMatch) {
      return false;
    }
  }
  if (organizationId && doc.organizationId && doc.organizationId !== organizationId) {
    return false;
  }
  return true;
}

function normalizeMeetingSnapshotDoc(doc: any): MeetingSnapshotRecord | null {
  if (!doc || typeof doc !== 'object') return null;
  const meetingId =
    (typeof doc.meetingId === 'string' && doc.meetingId.trim()) ||
    (typeof doc.recordingId === 'string' && doc.recordingId.trim()) ||
    (typeof doc.meetingSessionId === 'string' && doc.meetingSessionId.trim()) ||
    (typeof doc.id === 'string' && doc.id.trim()) ||
    '';
  const timestamp =
    (typeof doc.timestamp === 'string' && doc.timestamp.trim()) ||
    (typeof doc.capturedAt === 'string' && doc.capturedAt.trim()) ||
    (typeof doc.createdAt === 'string' && doc.createdAt.trim()) ||
    '';
  const rawEntries = Array.isArray(doc.tasks)
    ? doc.tasks
    : Array.isArray(doc.taskSnapshots)
    ? doc.taskSnapshots
    : [];

  if (!meetingId || !timestamp || rawEntries.length === 0) {
    return null;
  }

  return {
    meetingId,
    recordingId: typeof doc.recordingId === 'string' ? doc.recordingId : null,
    meetingSessionId: typeof doc.meetingSessionId === 'string' ? doc.meetingSessionId : null,
    title: typeof doc.title === 'string' ? doc.title : undefined,
    timestamp,
    tasks: rawEntries,
  };
}

/**
 * Loads bounded, tenant-scoped historical execution context for a project and evaluates
 * both legacy task risk indicators and Workstream 3 deterministic execution risks.
 */
export async function evaluateProjectTrackingInsights(params: {
  db: any;
  projectId: string;
  organizationId: string | null;
  evaluateLegacyTasksRisk: (tasks: any[], exceptions: any[]) => { metrics: any; risks: any[] };
  referenceDate?: Date | number | string;
}): Promise<ProjectTrackingInsightsPayload> {
  const { db, projectId, organizationId, evaluateLegacyTasksRisk, referenceDate } = params;

  const projRef = db.collection('projects').doc(projectId);
  const subSnapshotsRef =
    projRef && typeof projRef.collection === 'function' ? projRef.collection('meetingSnapshots') : null;

  const [
    tasksRes,
    fallbackProjectTasksRes,
    exceptionsRes,
    recPrimaryRes,
    recMultiRes,
    sessPrimaryRes,
    sessMultiRes,
    continuityRes,
    decisionsRes,
    topSnapshotsRes,
    subSnapshotsRes,
    lastJobSnap,
  ] = await Promise.all([
    fetchBoundedCollectionDocs(db.collection('tasks').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('projectTasks').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('taskExceptions').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('recordings').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('recordings').where('projectIds', 'array-contains', projectId)),
    fetchBoundedCollectionDocs(db.collection('meetingSessions').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('meetingSessions').where('projectIds', 'array-contains', projectId)),
    fetchBoundedCollectionDocs(db.collection('continuityResolutions').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('decisionHistory').where('projectId', '==', projectId)),
    fetchBoundedCollectionDocs(db.collection('meetingSnapshots').where('projectId', '==', projectId)),
    subSnapshotsRef
      ? fetchBoundedCollectionDocs(subSnapshotsRef)
      : Promise.resolve({ docs: [], truncated: false, failed: false }),
    db
      .collection('trackingMonitoringJobs')
      .where('projectId', '==', projectId)
      .where('status', '==', 'completed')
      .limit(1)
      .get()
      .catch(() => ({ empty: true, docs: [] })),
  ]);

  const rawTasks = tasksRes.docs.length > 0 ? tasksRes.docs : fallbackProjectTasksRes.docs;
  const tasks = rawTasks.filter((t) => belongsToProjectTenant(t, projectId, organizationId));
  const exceptions = exceptionsRes.docs.filter((e) => belongsToProjectTenant(e, projectId, organizationId));

  // Deduplicate meetings across primary + multi-project recordings and meetingSessions
  const meetingsMap = new Map<string, any>();
  for (const m of [
    ...recPrimaryRes.docs,
    ...recMultiRes.docs,
    ...sessPrimaryRes.docs,
    ...sessMultiRes.docs,
  ]) {
    if (m?.id && belongsToProjectTenant(m, projectId, organizationId) && !meetingsMap.has(m.id)) {
      meetingsMap.set(m.id, m);
    }
  }
  const meetings = Array.from(meetingsMap.values());

  const continuityResolutions = continuityRes.docs.filter((c) =>
    belongsToProjectTenant(c, projectId, organizationId)
  );
  const decisions = decisionsRes.docs.filter((d) =>
    belongsToProjectTenant(d, projectId, organizationId)
  );

  // Deduplicate stored meetingSnapshots across top-level and project subcollection
  const snapshotsMap = new Map<string, MeetingSnapshotRecord>();
  for (const rawSnap of [...topSnapshotsRes.docs, ...subSnapshotsRes.docs]) {
    if (!belongsToProjectTenant(rawSnap, projectId, organizationId)) continue;
    const normalized = normalizeMeetingSnapshotDoc(rawSnap);
    if (!normalized) continue;
    const dedupKey = `${normalized.meetingId}::${normalized.timestamp}`;
    if (!snapshotsMap.has(dedupKey)) {
      snapshotsMap.set(dedupKey, normalized);
    }
  }
  const meetingSnapshots = Array.from(snapshotsMap.values());

  const truncatedSources: string[] = [];
  const failedSources: string[] = [];
  const extraLimitations: string[] = [];

  const sourceChecks: Array<{ label: string; res: BoundedQueryResult }> = [
    { label: 'tasks', res: tasksRes.docs.length > 0 ? tasksRes : fallbackProjectTasksRes },
    { label: 'taskExceptions', res: exceptionsRes },
    { label: 'recordings (primary)', res: recPrimaryRes },
    { label: 'recordings (shared)', res: recMultiRes },
    { label: 'meetingSessions (primary)', res: sessPrimaryRes },
    { label: 'meetingSessions (shared)', res: sessMultiRes },
    { label: 'continuityResolutions', res: continuityRes },
    { label: 'decisionHistory', res: decisionsRes },
    { label: 'meetingSnapshots', res: topSnapshotsRes },
    { label: 'project meetingSnapshots', res: subSnapshotsRes },
  ];

  for (const check of sourceChecks) {
    if (check.res.failed) {
      failedSources.push(check.label);
      extraLimitations.push(
        `Unable to load ${check.label} history; related deterministic execution risk signals may be incomplete.`
      );
    } else if (check.res.truncated) {
      truncatedSources.push(check.label);
      extraLimitations.push(
        `${check.label} history reached the ${MAX_TRACKING_SCAN_DOCS}-record scan bound; older records may be omitted.`
      );
    }
  }

  const evaluation = evaluateLegacyTasksRisk(tasks, exceptions);
  const executionRiskReport = evaluateExecutionRisks(
    {
      projectId,
      tasks,
      exceptions,
      meetings,
      continuityResolutions,
      decisions,
      meetingSnapshots,
    },
    referenceDate !== undefined ? { referenceDate } : {}
  );

  let lastSuccessfulJobRunAt: string | null = null;
  let monitoringStatus: 'healthy' | 'degraded' | 'never_run' = 'never_run';
  if (lastJobSnap && !lastJobSnap.empty && Array.isArray(lastJobSnap.docs) && lastJobSnap.docs.length > 0) {
    const jobData = typeof lastJobSnap.docs[0].data === 'function' ? lastJobSnap.docs[0].data() : lastJobSnap.docs[0];
    lastSuccessfulJobRunAt = jobData?.completedAt || jobData?.updatedAt || null;
    if (lastSuccessfulJobRunAt) {
      const hoursAgo = (Date.now() - new Date(lastSuccessfulJobRunAt).getTime()) / (3600 * 1000);
      monitoringStatus = hoursAgo < 24 ? 'healthy' : 'degraded';
    }
  }

  evaluation.metrics.lastSuccessfulJobRunAt = lastSuccessfulJobRunAt;
  evaluation.metrics.monitoringStatus = monitoringStatus;

  const historicalDataLimitations = Array.from(
    new Set([
      ...(Array.isArray(executionRiskReport.historicalDataLimitations)
        ? executionRiskReport.historicalDataLimitations
        : []),
      ...extraLimitations,
    ])
  );

  return {
    success: true,
    projectId,
    metrics: evaluation.metrics,
    risks: evaluation.risks,
    deterministicRisks: executionRiskReport.risks,
    riskSummary: executionRiskReport.summary,
    historicalDataLimitations,
    contextCoverage: {
      tasksCount: tasks.length,
      exceptionsCount: exceptions.length,
      meetingsCount: meetings.length,
      continuityResolutionsCount: continuityResolutions.length,
      decisionsCount: decisions.length,
      meetingSnapshotsCount: meetingSnapshots.length,
      truncatedSources,
      failedSources,
    },
    evaluatedAt: evaluation.metrics.evaluatedAt,
    source: 'live_evaluation',
  };
}

/**
 * Express route handler factory for GET /api/projects/:projectId/tracking/insights.
 */
export function createTrackingInsightsRouteHandler(deps: {
  db: any;
  resolveProjectAccess: (db: any, user: any, projectId: string, opts: any) => Promise<any>;
  evaluateLegacyTasksRisk: (tasks: any[], exceptions: any[]) => { metrics: any; risks: any[] };
}) {
  return async (req: AuthenticatedRequest, res: express.Response) => {
    try {
      const { projectId } = req.params;
      if (!projectId || !SAFE_TRACKING_PROJECT_ID_REGEX.test(projectId.trim())) {
        return res.status(400).json({ error: 'Bad Request', message: 'Valid Project ID is required.' });
      }
      const cleanProjectId = projectId.trim();

      const projAccess = await deps.resolveProjectAccess(deps.db, req.user, cleanProjectId, {
        requiredPermission: 'VIEW',
      });
      if (!projAccess.hasAccess || !projAccess.permissions?.canView) {
        if (projAccess.notFound) {
          return res.status(404).json({ error: 'Not Found', message: 'Project not found.' });
        }
        return res
          .status(403)
          .json({ error: 'Forbidden', message: 'Access denied: viewer authorization required.' });
      }

      const projectOrgId = projAccess.project?.organizationId || projAccess.project?.orgId || null;
      if (projectOrgId && req.user?.organizationId && projectOrgId !== req.user.organizationId) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Tenant isolation: caller organization does not match project organization.',
        });
      }

      const payload = await evaluateProjectTrackingInsights({
        db: deps.db,
        projectId: cleanProjectId,
        organizationId: projectOrgId,
        evaluateLegacyTasksRisk: deps.evaluateLegacyTasksRisk,
      });

      return res.json(payload);
    } catch (err: any) {
      console.error('[Tracking Insights Error]:', err);
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to evaluate project tracking insights.',
      });
    }
  };
}
