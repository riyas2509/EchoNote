import type {
  AuthoritativeExecutionRelationship,
  FollowUpMeeting,
  FollowUpRecommendationRecord,
  IntelligenceEvaluationStatus,
  ManagementReviewData,
  ReportContinuityIntelligenceSection,
  ReportContinuityTopicFinding,
  ReportExecutionIntelligenceSection,
  ReportExecutionSignalFinding,
  ReportIntelligencePeriod,
  ReportMetricPopulation,
  ReportRiskFinding,
  ReportRiskIntelligenceSection,
  ReportRiskSeverity,
  ReportVerifiedExecutionLink,
  StructuredFollowUpAgenda,
} from '../types.ts';
import { isActiveTask } from './executionMetrics.ts';
import { evaluateFactualExecutionSignals } from './executionSignals.ts';
import {
  evaluateExecutionRisks,
  type ExecutionRisk,
  type ExecutionRiskType,
  type MeetingSnapshotRecord,
} from './executionRisk.ts';
import { buildContinuityAwareAgenda } from './followUpAgendaService.ts';
import { getRecommendationsCollectionRef, MAX_SOURCE_SCAN_DOCS } from './followUpRecommendationService.ts';
import {
  validateIntelligenceSectionContract,
  type IntelligenceContractValidationOptions,
} from './reportIntelligenceContracts.ts';

export class ExecutionIntelligenceValidationError extends Error {
  errors: string[];
  constructor(message: string, errors: string[] = []) {
    super(message);
    this.name = 'ExecutionIntelligenceValidationError';
    this.errors = errors;
  }
}

function resolvePeriod(
  referenceDate: string,
  dateRange?: { startDate?: string; endDate?: string }
): ReportIntelligencePeriod {
  const startDate = dateRange?.startDate?.trim() || undefined;
  const endDate = dateRange?.endDate?.trim() || undefined;
  if (startDate || endDate) {
    return {
      observationMode: 'period_bounded_evaluation',
      referenceDate,
      timezone: 'UTC',
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      historicalComparisonSupported: false,
    };
  }
  return {
    observationMode: 'current_state_snapshot',
    referenceDate,
    timezone: 'UTC',
    historicalComparisonSupported: false,
  };
}

function sanitizeCollectionLimits(limits?: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  if (limits && typeof limits === 'object') {
    for (const [k, v] of Object.entries(limits)) {
      if (k.trim() && typeof v === 'number' && Number.isInteger(v) && v > 0) {
        out[k] = v;
      }
    }
  }
  if (Object.keys(out).length === 0) {
    out.MAX_TASKS_PER_REPORT = 500;
  }
  return out;
}

export interface ProjectExecutionSignalsInput {
  projectId: string;
  tasks: any[];
  meetings?: any[];
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  referenceDate?: string;
  collectionLimits?: Record<string, number>;
  authorizedScope: NonNullable<IntelligenceContractValidationOptions['authorizedScope']>;
}

/**
 * Shared deterministic execution-signal orchestrator for Project Status and single-project Management Review.
 * Reuses evaluateFactualExecutionSignals() and validates output against Phase 5C.1 contracts.
 */
export function buildProjectExecutionSignalsSection(
  params: ProjectExecutionSignalsInput
): ReportExecutionIntelligenceSection {
  const {
    projectId,
    tasks,
    meetings = [],
    isTruncated,
    warnings = [],
    dateRange,
    referenceDate = new Date().toISOString().split('T')[0],
    collectionLimits,
    authorizedScope,
  } = params;

  const allowedTaskSet = new Set(authorizedScope.taskIds || []);
  const seenTaskIds = new Set<string>();
  const scopedTasks: any[] = [];
  for (const t of tasks || []) {
    if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
    if (t.projectId && t.projectId !== projectId) continue;
    if (!allowedTaskSet.has(t.id)) continue;
    if (seenTaskIds.has(t.id)) continue;
    seenTaskIds.add(t.id);
    scopedTasks.push(t);
  }

  const period = resolvePeriod(referenceDate, dateRange);
  const signalReport = evaluateFactualExecutionSignals({
    projectId,
    tasks: scopedTasks,
    meetings,
    options: { referenceDate },
  });

  const evaluatedTaskIds: string[] = [];
  const excludedTaskIds: string[] = [];
  const taskToProjectMap: Record<string, string> = {};

  for (const t of scopedTasks) {
    taskToProjectMap[t.id] = projectId;
    if (isActiveTask(t)) {
      evaluatedTaskIds.push(t.id);
    } else {
      excludedTaskIds.push(t.id);
    }
  }

  const evaluatedSet = new Set(evaluatedTaskIds);
  const matchingTaskIdSet = new Set<string>();
  const findings: ReportExecutionSignalFinding[] = [];
  const byType: Record<string, number> = {};

  for (const sig of signalReport.signals) {
    if (sig.sourceTaskId && evaluatedSet.has(sig.sourceTaskId)) {
      matchingTaskIdSet.add(sig.sourceTaskId);
    }
    byType[sig.signalType] = (byType[sig.signalType] || 0) + 1;
    findings.push({
      signalId: sig.signalId,
      signalType: sig.signalType,
      projectId: sig.projectId,
      sourceEntityType: sig.sourceEntityType,
      ...(sig.sourceTaskId ? { sourceTaskId: sig.sourceTaskId } : {}),
      ...(sig.provenance?.sourceRecordingId !== undefined ? { sourceRecordingId: sig.provenance.sourceRecordingId } : {}),
      title: sig.title,
      evidence: sig.evidence,
      detectedAt: sig.detectedAt,
    });
  }

  const matchingTaskIds = Array.from(matchingTaskIdSet);
  const evaluatedPopulation: ReportMetricPopulation = {
    sourceProjectIds: [projectId],
    evaluatedTaskIds,
    matchingTaskIds,
    contributingTaskIds: evaluatedTaskIds,
    excludedTaskIds,
    taskToProjectMap,
    ...(period.observationMode === 'period_bounded_evaluation'
      ? {
          reportingPeriod: {
            ...(period.startDate ? { startDate: period.startDate } : {}),
            ...(period.endDate ? { endDate: period.endDate } : {}),
          },
        }
      : { snapshotDate: period.referenceDate }),
    calculationMethod: 'evaluateFactualExecutionSignals(tasks, meetings, referenceDate) over active project tasks',
    numerator: matchingTaskIds.length,
    denominator: evaluatedTaskIds.length,
    includedStatusCategories: ['pending', 'in_progress'],
    excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
    exclusionReason: 'Only active (pending/in_progress) non-superseded tasks are evaluated for execution signals.',
    collectionLimits: sanitizeCollectionLimits(collectionLimits),
    isTruncated,
  };

  const limitations: string[] = [];
  let status: IntelligenceEvaluationStatus;
  if (isTruncated) {
    status = 'truncated';
    limitations.push('Execution signal evaluation ran on a bounded/truncated source collection; omitted tasks were not evaluated.');
  } else if (scopedTasks.length === 0) {
    status = 'insufficient_data';
    limitations.push('No project tasks were collected in the requested scope to evaluate execution signals.');
  } else {
    status = 'complete';
  }
  limitations.push('Task exceptions and continuity resolutions are not yet wired into on-demand execution signal evaluation.');

  const section: ReportExecutionIntelligenceSection = {
    status,
    period,
    totalSignals: findings.length,
    byType,
    signals: findings,
    evaluatedPopulation,
    limitations,
    warnings: [...warnings],
  };

  const validation = validateIntelligenceSectionContract(section, { authorizedScope });
  if (!validation.valid) {
    throw new ExecutionIntelligenceValidationError(
      `Execution intelligence contract validation failed: ${validation.errors.join('; ')}`,
      validation.errors
    );
  }

  return section;
}

export interface PortfolioExecutionSignalsInput {
  perProjectInputs: Array<{
    projectId: string;
    tasks: any[];
    meetings?: any[];
    isTruncated?: boolean;
  }>;
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  referenceDate?: string;
  collectionLimits?: Record<string, number>;
  authorizedScope: NonNullable<IntelligenceContractValidationOptions['authorizedScope']>;
}

/**
 * Shared deterministic execution-signal orchestrator for Portfolio Management Review.
 * Evaluates each authorized project independently via evaluateFactualExecutionSignals()
 * and consolidates findings with deduplicated task populations and project mappings.
 */
export function buildPortfolioExecutionSignalsSection(
  params: PortfolioExecutionSignalsInput
): ReportExecutionIntelligenceSection {
  const {
    perProjectInputs,
    isTruncated,
    warnings = [],
    dateRange,
    referenceDate = new Date().toISOString().split('T')[0],
    collectionLimits,
    authorizedScope,
  } = params;

  const allowedProjects = new Set(authorizedScope.projectIds || []);
  const allowedTasks = new Set(authorizedScope.taskIds || []);
  const period = resolvePeriod(referenceDate, dateRange);

  const sourceProjectIds: string[] = [];
  const seenProjects = new Set<string>();
  const seenTaskIds = new Set<string>();
  const evaluatedTaskIds: string[] = [];
  const excludedTaskIds: string[] = [];
  const taskToProjectMap: Record<string, string> = {};
  const matchingTaskIdSet = new Set<string>();
  const findings: ReportExecutionSignalFinding[] = [];
  const seenSignalIds = new Set<string>();
  const byType: Record<string, number> = {};
  let totalTasksCollected = 0;
  let anyProjTruncated = Boolean(isTruncated);
  const emptyProjects: string[] = [];

  for (const proj of perProjectInputs) {
    if (!allowedProjects.has(proj.projectId)) continue;
    if (proj.isTruncated) anyProjTruncated = true;
    if (!seenProjects.has(proj.projectId)) {
      seenProjects.add(proj.projectId);
      sourceProjectIds.push(proj.projectId);
    }

    const projTasks: any[] = [];
    for (const t of proj.tasks || []) {
      if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
      if (t.projectId && t.projectId !== proj.projectId) continue;
      if (!allowedTasks.has(t.id)) continue;
      if (seenTaskIds.has(t.id)) continue;
      seenTaskIds.add(t.id);
      totalTasksCollected++;
      projTasks.push(t);
      taskToProjectMap[t.id] = proj.projectId;
      if (isActiveTask(t)) {
        evaluatedTaskIds.push(t.id);
      } else {
        excludedTaskIds.push(t.id);
      }
    }
    if (projTasks.length === 0) {
      emptyProjects.push(proj.projectId);
    }

    const report = evaluateFactualExecutionSignals({
      projectId: proj.projectId,
      tasks: projTasks,
      meetings: proj.meetings || [],
      options: { referenceDate },
    });

    const evaluatedSet = new Set(evaluatedTaskIds);
    for (const sig of report.signals) {
      if (seenSignalIds.has(sig.signalId)) continue;
      seenSignalIds.add(sig.signalId);
      if (sig.sourceTaskId && evaluatedSet.has(sig.sourceTaskId)) {
        matchingTaskIdSet.add(sig.sourceTaskId);
      }
      byType[sig.signalType] = (byType[sig.signalType] || 0) + 1;
      findings.push({
        signalId: sig.signalId,
        signalType: sig.signalType,
        projectId: sig.projectId,
        sourceEntityType: sig.sourceEntityType,
        ...(sig.sourceTaskId ? { sourceTaskId: sig.sourceTaskId } : {}),
        ...(sig.provenance?.sourceRecordingId !== undefined ? { sourceRecordingId: sig.provenance.sourceRecordingId } : {}),
        title: sig.title,
        evidence: sig.evidence,
        detectedAt: sig.detectedAt,
      });
    }
  }

  const matchingTaskIds = Array.from(matchingTaskIdSet);
  const evaluatedPopulation: ReportMetricPopulation = {
    sourceProjectIds,
    evaluatedTaskIds,
    matchingTaskIds,
    contributingTaskIds: evaluatedTaskIds,
    excludedTaskIds,
    taskToProjectMap,
    ...(period.observationMode === 'period_bounded_evaluation'
      ? {
          reportingPeriod: {
            ...(period.startDate ? { startDate: period.startDate } : {}),
            ...(period.endDate ? { endDate: period.endDate } : {}),
          },
        }
      : { snapshotDate: period.referenceDate }),
    calculationMethod: 'Per-project evaluateFactualExecutionSignals(tasks, meetings, referenceDate) consolidated across authorized portfolio projects',
    numerator: matchingTaskIds.length,
    denominator: evaluatedTaskIds.length,
    includedStatusCategories: ['pending', 'in_progress'],
    excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
    exclusionReason: 'Only active (pending/in_progress) non-superseded tasks are evaluated for execution signals.',
    collectionLimits: sanitizeCollectionLimits(collectionLimits),
    isTruncated: anyProjTruncated,
  };

  const limitations: string[] = [];
  let status: IntelligenceEvaluationStatus;
  if (anyProjTruncated) {
    status = 'truncated';
    limitations.push('Portfolio execution signal evaluation ran on a bounded/truncated source collection.');
  } else if (totalTasksCollected === 0) {
    status = 'insufficient_data';
    limitations.push('No portfolio tasks were collected in the requested scope to evaluate execution signals.');
  } else if (emptyProjects.length > 0) {
    status = 'partial';
    limitations.push(`Portfolio execution signal evaluation is partial: project(s) [${emptyProjects.join(', ')}] had no collected tasks in scope.`);
  } else {
    status = 'complete';
  }
  limitations.push('Task exceptions and continuity resolutions are not yet wired into on-demand execution signal evaluation.');

  const section: ReportExecutionIntelligenceSection = {
    status,
    period,
    totalSignals: findings.length,
    byType,
    signals: findings,
    evaluatedPopulation,
    limitations,
    warnings: [...warnings],
  };

  const validation = validateIntelligenceSectionContract(section, { authorizedScope });
  if (!validation.valid) {
    throw new ExecutionIntelligenceValidationError(
      `Portfolio execution intelligence contract validation failed: ${validation.errors.join('; ')}`,
      validation.errors
    );
  }

  return section;
}

const ALL_REPORT_RISK_TYPES: ExecutionRiskType[] = [
  'age_tier_escalation',
  'dependency_bottleneck',
  'repeated_deadline_slippage',
  'progress_drift',
];

const ALL_REPORT_RISK_SEVERITIES: ReportRiskSeverity[] = ['low', 'medium', 'high', 'critical'];

function formatRiskRuleAttribution(risk: ExecutionRisk): string {
  const m = risk.metrics || {};
  switch (risk.riskType) {
    case 'age_tier_escalation':
      return `age_tier_escalation(${m.tier || risk.severity}; ageDays=${m.ageDays ?? 'unknown'}; threshold>=${m.appliedThresholdDays ?? 'unknown'}d)`;
    case 'dependency_bottleneck':
      return `dependency_bottleneck(severity=${risk.severity}; downstreamBlocked=${m.downstreamBlockedCount ?? 'unknown'})`;
    case 'repeated_deadline_slippage':
      return `repeated_deadline_slippage(severity=${risk.severity}; revisions=${m.revisionCount ?? 'unknown'}; slippageDays=${m.totalSlippageDays ?? 'unknown'})`;
    case 'progress_drift':
      return `progress_drift(${m.driftKind || 'snapshot_comparison'}; snapshots=${m.comparableSnapshotCount ?? 'unknown'})`;
    default:
      return `${risk.riskType}(severity=${risk.severity})`;
  }
}

function mapExecutionRiskToFinding(
  risk: ExecutionRisk,
  allowedTaskSet: Set<string>,
  allowedSignalSet?: Set<string>
): ReportRiskFinding {
  const rawTaskRefs = [
    ...(risk.sourceTaskId ? [risk.sourceTaskId] : []),
    ...(Array.isArray(risk.supportingRefs?.taskIds) ? risk.supportingRefs.taskIds : []),
    ...(Array.isArray(risk.supportingRefs?.downstreamTaskIds) ? risk.supportingRefs.downstreamTaskIds : []),
    ...(Array.isArray(risk.supportingRefs?.prerequisiteTaskIds) ? risk.supportingRefs.prerequisiteTaskIds : []),
  ];
  const supportingTaskIds = Array.from(
    new Set(
      rawTaskRefs.filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && allowedTaskSet.has(id))
    )
  );
  const rawSignalIds = Array.isArray(risk.signalIds) ? risk.signalIds : [];
  const signalIds = Array.from(
    new Set(
      rawSignalIds.filter(
        (id): id is string =>
          typeof id === 'string' && id.trim().length > 0 && (!allowedSignalSet || allowedSignalSet.has(id))
      )
    )
  );
  const scopedSourceTaskId =
    risk.sourceTaskId && allowedTaskSet.has(risk.sourceTaskId) ? risk.sourceTaskId : undefined;

  return {
    riskId: risk.riskId,
    riskType: risk.riskType,
    severity: risk.severity,
    projectId: risk.projectId,
    ...(scopedSourceTaskId ? { sourceTaskId: scopedSourceTaskId } : {}),
    title: risk.title,
    evidence: risk.evidence,
    ruleAttribution: formatRiskRuleAttribution(risk),
    signalIds,
    supportingTaskIds,
    detectedAt: risk.detectedAt,
  };
}

export interface ProjectExecutionRisksInput {
  projectId: string;
  tasks: any[];
  meetings?: any[];
  meetingSnapshots?: MeetingSnapshotRecord[];
  executionSignalsSection?: ReportExecutionIntelligenceSection;
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  referenceDate?: string;
  collectionLimits?: Record<string, number>;
  authorizedScope: NonNullable<IntelligenceContractValidationOptions['authorizedScope']>;
}

/**
 * Shared deterministic execution-risk orchestrator for Project Status and single-project Management Review.
 * Reuses evaluateExecutionRisks() over the exact authorized task population and validates against Phase 5C.1 contracts.
 */
export function buildProjectExecutionRisksSection(
  params: ProjectExecutionRisksInput
): ReportRiskIntelligenceSection {
  const {
    projectId,
    tasks,
    meetings = [],
    meetingSnapshots = [],
    executionSignalsSection,
    isTruncated,
    warnings = [],
    dateRange,
    referenceDate = new Date().toISOString().split('T')[0],
    collectionLimits,
    authorizedScope,
  } = params;

  const allowedTaskSet = new Set(authorizedScope.taskIds || []);
  const allowedSignalSet = executionSignalsSection
    ? new Set(executionSignalsSection.signals.map((s) => s.signalId))
    : undefined;

  const seenTaskIds = new Set<string>();
  const scopedTasks: any[] = [];
  for (const t of tasks || []) {
    if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
    if (t.projectId && t.projectId !== projectId) continue;
    if (!allowedTaskSet.has(t.id)) continue;
    if (seenTaskIds.has(t.id)) continue;
    seenTaskIds.add(t.id);
    scopedTasks.push(t);
  }

  const period = executionSignalsSection?.period ?? resolvePeriod(referenceDate, dateRange);
  const riskReport = evaluateExecutionRisks(
    {
      projectId,
      tasks: scopedTasks,
      meetings,
      meetingSnapshots,
    },
    { referenceDate: period.referenceDate }
  );

  const evaluatedTaskIds: string[] = [];
  const excludedTaskIds: string[] = [];
  const taskToProjectMap: Record<string, string> = {};
  for (const t of scopedTasks) {
    taskToProjectMap[t.id] = projectId;
    if (isActiveTask(t)) {
      evaluatedTaskIds.push(t.id);
    } else {
      excludedTaskIds.push(t.id);
    }
  }

  const evaluatedSet = new Set(evaluatedTaskIds);
  const matchingTaskIdSet = new Set<string>();
  const findings: ReportRiskFinding[] = [];
  const byType: Record<string, number> = {};
  for (const rt of ALL_REPORT_RISK_TYPES) byType[rt] = 0;
  const bySeverity: Record<ReportRiskSeverity, number> = { low: 0, medium: 0, high: 0, critical: 0 };

  for (const r of riskReport.risks) {
    const finding = mapExecutionRiskToFinding(r, allowedTaskSet, allowedSignalSet);
    findings.push(finding);
    byType[finding.riskType] = (byType[finding.riskType] || 0) + 1;
    bySeverity[finding.severity] = (bySeverity[finding.severity] || 0) + 1;
    if (finding.sourceTaskId && evaluatedSet.has(finding.sourceTaskId)) {
      matchingTaskIdSet.add(finding.sourceTaskId);
    }
    for (const sid of finding.supportingTaskIds) {
      if (evaluatedSet.has(sid)) matchingTaskIdSet.add(sid);
    }
  }

  const matchingTaskIds = Array.from(matchingTaskIdSet);
  const evaluatedPopulation: ReportMetricPopulation = {
    sourceProjectIds: [projectId],
    evaluatedTaskIds,
    matchingTaskIds,
    contributingTaskIds: evaluatedTaskIds,
    excludedTaskIds,
    taskToProjectMap,
    ...(period.observationMode === 'period_bounded_evaluation'
      ? {
          reportingPeriod: {
            ...(period.startDate ? { startDate: period.startDate } : {}),
            ...(period.endDate ? { endDate: period.endDate } : {}),
          },
        }
      : { snapshotDate: period.referenceDate }),
    calculationMethod: 'evaluateExecutionRisks(tasks, meetings, meetingSnapshots, referenceDate) over active project tasks',
    numerator: matchingTaskIds.length,
    denominator: evaluatedTaskIds.length,
    includedStatusCategories: ['pending', 'in_progress'],
    excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
    exclusionReason: 'Only active (pending/in_progress) non-superseded tasks are evaluated for execution risks.',
    collectionLimits: sanitizeCollectionLimits(collectionLimits),
    isTruncated,
  };

  const historicalDataLimitations: string[] = [];
  let status: IntelligenceEvaluationStatus;
  if (isTruncated) {
    status = 'truncated';
    historicalDataLimitations.push(
      'Execution risk evaluation ran on a bounded/truncated source collection; omitted tasks were not evaluated.'
    );
  } else if (scopedTasks.length === 0) {
    status = 'insufficient_data';
    historicalDataLimitations.push(
      'No project tasks were collected in the requested scope to evaluate execution risks.'
    );
  } else {
    status = 'complete';
  }
  for (const lim of riskReport.historicalDataLimitations || []) {
    if (typeof lim === 'string' && lim.trim() && !historicalDataLimitations.includes(lim)) {
      historicalDataLimitations.push(lim);
    }
  }
  historicalDataLimitations.push(
    'Task exceptions and continuity resolutions are not yet wired into on-demand execution risk evaluation.'
  );

  const section: ReportRiskIntelligenceSection = {
    status,
    period,
    totalRisks: findings.length,
    byType,
    bySeverity,
    risks: findings,
    evaluatedPopulation,
    historicalDataLimitations,
    warnings: [...warnings],
  };

  const validation = validateIntelligenceSectionContract(section, { authorizedScope });
  if (!validation.valid) {
    throw new ExecutionIntelligenceValidationError(
      `Execution risk intelligence contract validation failed: ${validation.errors.join('; ')}`,
      validation.errors
    );
  }

  return section;
}

export interface PortfolioExecutionRisksInput {
  perProjectInputs: Array<{
    projectId: string;
    tasks: any[];
    meetings?: any[];
    meetingSnapshots?: MeetingSnapshotRecord[];
    isTruncated?: boolean;
  }>;
  executionSignalsSection?: ReportExecutionIntelligenceSection;
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  referenceDate?: string;
  collectionLimits?: Record<string, number>;
  authorizedScope: NonNullable<IntelligenceContractValidationOptions['authorizedScope']>;
}

/**
 * Shared deterministic execution-risk orchestrator for Portfolio Management Review.
 * Evaluates each authorized project independently via evaluateExecutionRisks()
 * so tasks, signals, and risks from one project can never leak into another.
 */
export function buildPortfolioExecutionRisksSection(
  params: PortfolioExecutionRisksInput
): ReportRiskIntelligenceSection {
  const {
    perProjectInputs,
    executionSignalsSection,
    isTruncated,
    warnings = [],
    dateRange,
    referenceDate = new Date().toISOString().split('T')[0],
    collectionLimits,
    authorizedScope,
  } = params;

  const allowedProjects = new Set(authorizedScope.projectIds || []);
  const allowedTasks = new Set(authorizedScope.taskIds || []);
  const allowedSignalSet = executionSignalsSection
    ? new Set(executionSignalsSection.signals.map((s) => s.signalId))
    : undefined;
  const period = executionSignalsSection?.period ?? resolvePeriod(referenceDate, dateRange);

  const sourceProjectIds: string[] = [];
  const seenProjects = new Set<string>();
  const seenTaskIds = new Set<string>();
  const evaluatedTaskIds: string[] = [];
  const excludedTaskIds: string[] = [];
  const taskToProjectMap: Record<string, string> = {};
  const matchingTaskIdSet = new Set<string>();
  const findings: ReportRiskFinding[] = [];
  const seenRiskIds = new Set<string>();
  const byType: Record<string, number> = {};
  for (const rt of ALL_REPORT_RISK_TYPES) byType[rt] = 0;
  const bySeverity: Record<ReportRiskSeverity, number> = { low: 0, medium: 0, high: 0, critical: 0 };
  const historicalDataLimitationsSet = new Set<string>();
  let totalTasksCollected = 0;
  let anyProjTruncated = Boolean(isTruncated);
  const emptyProjects: string[] = [];

  for (const proj of perProjectInputs) {
    if (!allowedProjects.has(proj.projectId)) continue;
    if (proj.isTruncated) anyProjTruncated = true;
    if (!seenProjects.has(proj.projectId)) {
      seenProjects.add(proj.projectId);
      sourceProjectIds.push(proj.projectId);
    }

    const projTaskSet = new Set<string>();
    const projTasks: any[] = [];
    for (const t of proj.tasks || []) {
      if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
      if (t.projectId && t.projectId !== proj.projectId) continue;
      if (!allowedTasks.has(t.id)) continue;
      if (seenTaskIds.has(t.id)) continue;
      seenTaskIds.add(t.id);
      totalTasksCollected++;
      projTaskSet.add(t.id);
      projTasks.push(t);
      taskToProjectMap[t.id] = proj.projectId;
      if (isActiveTask(t)) {
        evaluatedTaskIds.push(t.id);
      } else {
        excludedTaskIds.push(t.id);
      }
    }
    if (projTasks.length === 0) {
      emptyProjects.push(proj.projectId);
    }

    const riskReport = evaluateExecutionRisks(
      {
        projectId: proj.projectId,
        tasks: projTasks,
        meetings: proj.meetings || [],
        meetingSnapshots: proj.meetingSnapshots || [],
      },
      { referenceDate: period.referenceDate }
    );

    const evaluatedSet = new Set(evaluatedTaskIds);
    for (const r of riskReport.risks) {
      if (seenRiskIds.has(r.riskId)) continue;
      seenRiskIds.add(r.riskId);
      const finding = mapExecutionRiskToFinding(r, projTaskSet, allowedSignalSet);
      findings.push(finding);
      byType[finding.riskType] = (byType[finding.riskType] || 0) + 1;
      bySeverity[finding.severity] = (bySeverity[finding.severity] || 0) + 1;
      if (finding.sourceTaskId && evaluatedSet.has(finding.sourceTaskId)) {
        matchingTaskIdSet.add(finding.sourceTaskId);
      }
      for (const sid of finding.supportingTaskIds) {
        if (evaluatedSet.has(sid)) matchingTaskIdSet.add(sid);
      }
    }
    for (const lim of riskReport.historicalDataLimitations || []) {
      if (typeof lim === 'string' && lim.trim()) {
        historicalDataLimitationsSet.add(lim);
      }
    }
  }

  const matchingTaskIds = Array.from(matchingTaskIdSet);
  const evaluatedPopulation: ReportMetricPopulation = {
    sourceProjectIds,
    evaluatedTaskIds,
    matchingTaskIds,
    contributingTaskIds: evaluatedTaskIds,
    excludedTaskIds,
    taskToProjectMap,
    ...(period.observationMode === 'period_bounded_evaluation'
      ? {
          reportingPeriod: {
            ...(period.startDate ? { startDate: period.startDate } : {}),
            ...(period.endDate ? { endDate: period.endDate } : {}),
          },
        }
      : { snapshotDate: period.referenceDate }),
    calculationMethod: 'Per-project evaluateExecutionRisks(tasks, meetings, meetingSnapshots, referenceDate) consolidated across authorized portfolio projects',
    numerator: matchingTaskIds.length,
    denominator: evaluatedTaskIds.length,
    includedStatusCategories: ['pending', 'in_progress'],
    excludedCategories: ['completed', 'done', 'cancelled', 'canceled', 'superseded'],
    exclusionReason: 'Only active (pending/in_progress) non-superseded tasks are evaluated for execution risks.',
    collectionLimits: sanitizeCollectionLimits(collectionLimits),
    isTruncated: anyProjTruncated,
  };

  const historicalDataLimitations: string[] = [];
  let status: IntelligenceEvaluationStatus;
  if (anyProjTruncated) {
    status = 'truncated';
    historicalDataLimitations.push('Portfolio execution risk evaluation ran on a bounded/truncated source collection.');
  } else if (totalTasksCollected === 0) {
    status = 'insufficient_data';
    historicalDataLimitations.push('No portfolio tasks were collected in the requested scope to evaluate execution risks.');
  } else if (emptyProjects.length > 0) {
    status = 'partial';
    historicalDataLimitations.push(`Portfolio execution risk evaluation is partial: project(s) [${emptyProjects.join(', ')}] had no collected tasks in scope.`);
  } else {
    status = 'complete';
  }
  for (const lim of historicalDataLimitationsSet) {
    if (!historicalDataLimitations.includes(lim)) historicalDataLimitations.push(lim);
  }
  historicalDataLimitations.push(
    'Task exceptions and continuity resolutions are not yet wired into on-demand execution risk evaluation.'
  );

  const section: ReportRiskIntelligenceSection = {
    status,
    period,
    totalRisks: findings.length,
    byType,
    bySeverity,
    risks: findings,
    evaluatedPopulation,
    historicalDataLimitations,
    warnings: [...warnings],
  };

  const validation = validateIntelligenceSectionContract(section, { authorizedScope });
  if (!validation.valid) {
    throw new ExecutionIntelligenceValidationError(
      `Portfolio execution risk intelligence contract validation failed: ${validation.errors.join('; ')}`,
      validation.errors
    );
  }

  return section;
}

export type ContinuitySourceName =
  | 'taskExceptions'
  | 'continuityResolutions'
  | 'followUpMeetings'
  | 'meetingSessions'
  | 'recommendations';

export interface ContinuitySourceStatus {
  status: 'ok' | 'truncated' | 'failed';
  count: number;
}

export interface ProjectContinuitySources {
  exceptions: any[];
  continuityResolutions: any[];
  priorFollowUpMeetings: FollowUpMeeting[];
  meetingSessions: any[];
  recommendations: FollowUpRecommendationRecord[];
  truncatedSources: boolean;
  failedSources?: ContinuitySourceName[];
  sourceStatuses?: Record<ContinuitySourceName, ContinuitySourceStatus>;
  limitations?: string[];
  warnings: string[];
}

const ALL_CONTINUITY_SOURCES: ContinuitySourceName[] = [
  'taskExceptions',
  'continuityResolutions',
  'followUpMeetings',
  'meetingSessions',
  'recommendations',
];

async function fetchBoundedContinuityCollection(
  db: any,
  collectionName: string,
  field: string,
  value: string,
  limitCount: number = MAX_SOURCE_SCAN_DOCS
): Promise<{ docs: any[]; truncated: boolean; failed: boolean }> {
  try {
    const snap = await db
      .collection(collectionName)
      .where(field, '==', value)
      .limit(limitCount + 1)
      .get();
    const raw = Array.isArray(snap?.docs) ? snap.docs : [];
    const truncated = raw.length > limitCount;
    const docs = raw
      .slice(0, limitCount)
      .map((d: any) => ({ ...(typeof d.data === 'function' ? d.data() : d), id: d.id }))
      .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
    return { docs, truncated, failed: false };
  } catch {
    return { docs: [], truncated: false, failed: true };
  }
}

async function fetchBoundedRecommendations(
  db: any,
  projectId: string,
  limitCount: number = MAX_SOURCE_SCAN_DOCS
): Promise<{ docs: any[]; truncated: boolean; failed: boolean }> {
  try {
    const snap = await getRecommendationsCollectionRef(db, projectId)
      .limit(limitCount + 1)
      .get();
    const raw = Array.isArray(snap?.docs) ? snap.docs : [];
    const truncated = raw.length > limitCount;
    const docs = raw
      .slice(0, limitCount)
      .map((d: any) => ({ ...(typeof d.data === 'function' ? d.data() : d), id: d.id }));
    return { docs, truncated, failed: false };
  } catch {
    return { docs: [], truncated: false, failed: true };
  }
}

/**
 * Bounded, read-only collector for project continuity sources not already returned by collectProjectReportData().
 * Uses MAX_SOURCE_SCAN_DOCS + 1 lookahead to detect truncation and tracks per-source read failures explicitly
 * so failed queries are never misrepresented as successful empty collections.
 */
export async function collectProjectContinuitySources(
  db: any,
  projectId: string,
  organizationId: string | null = null
): Promise<ProjectContinuitySources> {
  if (!db || typeof db.collection !== 'function' || !projectId) {
    const sourceStatuses = {} as Record<ContinuitySourceName, ContinuitySourceStatus>;
    for (const name of ALL_CONTINUITY_SOURCES) {
      sourceStatuses[name] = { status: 'failed', count: 0 };
    }
    const msg = 'Continuity source database handle was unavailable; continuity collections could not be queried.';
    return {
      exceptions: [],
      continuityResolutions: [],
      priorFollowUpMeetings: [],
      meetingSessions: [],
      recommendations: [],
      truncatedSources: false,
      failedSources: [...ALL_CONTINUITY_SOURCES],
      sourceStatuses,
      limitations: [msg],
      warnings: [msg],
    };
  }

  const [exceptionsRes, continuityRes, followUpsRes, sessionsRes, recsRes] = await Promise.all([
    fetchBoundedContinuityCollection(db, 'taskExceptions', 'projectId', projectId),
    fetchBoundedContinuityCollection(db, 'continuityResolutions', 'projectId', projectId),
    fetchBoundedContinuityCollection(db, 'followUpMeetings', 'projectId', projectId),
    fetchBoundedContinuityCollection(db, 'meetingSessions', 'projectId', projectId),
    fetchBoundedRecommendations(db, projectId),
  ]);

  const recommendations: FollowUpRecommendationRecord[] = recsRes.docs
    .filter((r: any) => !organizationId || !r.organizationId || r.organizationId === organizationId)
    .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));

  const sessions = sessionsRes.docs.filter(
    (s: any) => !organizationId || !s.organizationId || s.organizationId === organizationId
  );

  const resultsBySource: Record<ContinuitySourceName, { count: number; truncated: boolean; failed: boolean }> = {
    taskExceptions: { count: exceptionsRes.docs.length, truncated: exceptionsRes.truncated, failed: exceptionsRes.failed },
    continuityResolutions: { count: continuityRes.docs.length, truncated: continuityRes.truncated, failed: continuityRes.failed },
    followUpMeetings: { count: followUpsRes.docs.length, truncated: followUpsRes.truncated, failed: followUpsRes.failed },
    meetingSessions: { count: sessions.length, truncated: sessionsRes.truncated, failed: sessionsRes.failed },
    recommendations: { count: recommendations.length, truncated: recsRes.truncated, failed: recsRes.failed },
  };

  const failedSources: ContinuitySourceName[] = [];
  const sourceStatuses = {} as Record<ContinuitySourceName, ContinuitySourceStatus>;
  const limitations: string[] = [];
  const warnings: string[] = [];

  for (const name of ALL_CONTINUITY_SOURCES) {
    const info = resultsBySource[name];
    if (info.failed) {
      failedSources.push(name);
      sourceStatuses[name] = { status: 'failed', count: 0 };
      const msg = `Continuity source "${name}" could not be retrieved for project "${projectId}"; continuity evaluation for this source is incomplete.`;
      limitations.push(msg);
      warnings.push(msg);
    } else if (info.truncated) {
      sourceStatuses[name] = { status: 'truncated', count: info.count };
    } else {
      sourceStatuses[name] = { status: 'ok', count: info.count };
    }
  }

  const truncatedSources =
    exceptionsRes.truncated ||
    continuityRes.truncated ||
    followUpsRes.truncated ||
    sessionsRes.truncated ||
    recsRes.truncated;

  if (truncatedSources) {
    warnings.push(
      `Continuity source collection reached the bounded limit of ${MAX_SOURCE_SCAN_DOCS} records for project "${projectId}".`
    );
  }

  return {
    exceptions: exceptionsRes.docs,
    continuityResolutions: continuityRes.docs,
    priorFollowUpMeetings: followUpsRes.docs as FollowUpMeeting[],
    meetingSessions: sessions,
    recommendations,
    truncatedSources,
    failedSources,
    sourceStatuses,
    limitations,
    warnings,
  };
}

interface ResolvedAuthoritativeContinuityLinks {
  authoritativeExecutionLinks: AuthoritativeExecutionRelationship[];
  continuityResolutionIds: string[];
  followUpMeetingIds: string[];
  linkByTaskId: Map<string, ReportVerifiedExecutionLink>;
}

function resolveAuthoritativeExecutionLinks(params: {
  projectId: string;
  tasks: any[];
  authorizedRecordingSet: Set<string>;
  authorizedTaskSet: Set<string>;
  continuityResolutions: any[];
  priorFollowUpMeetings: FollowUpMeeting[];
}): ResolvedAuthoritativeContinuityLinks {
  const {
    projectId,
    tasks,
    authorizedRecordingSet,
    authorizedTaskSet,
    continuityResolutions,
    priorFollowUpMeetings,
  } = params;

  const authoritativeExecutionLinks: AuthoritativeExecutionRelationship[] = [];
  const seenLinkKeys = new Set<string>();
  const linkByTaskId = new Map<string, ReportVerifiedExecutionLink>();

  const registerLink = (link: ReportVerifiedExecutionLink) => {
    const key = `${link.relationshipType}:${link.linkedTaskId}:${link.sourceRecordId}:${link.projectId}`;
    if (seenLinkKeys.has(key)) return;
    seenLinkKeys.add(key);
    authoritativeExecutionLinks.push(link);
    if (!linkByTaskId.has(link.linkedTaskId)) {
      linkByTaskId.set(link.linkedTaskId, link);
    }
  };

  // 1. task_source_recording: task explicitly carries an authorized sourceRecordingId
  for (const t of tasks) {
    if (!t?.id || !authorizedTaskSet.has(t.id)) continue;
    if (t.projectId && t.projectId !== projectId) continue;
    if (typeof t.sourceRecordingId === 'string' && authorizedRecordingSet.has(t.sourceRecordingId.trim())) {
      registerLink({
        linkedTaskId: t.id,
        relationshipType: 'task_source_recording',
        sourceRecordId: t.sourceRecordingId.trim(),
        projectId,
      });
    }
  }

  // 2. continuity_resolution: authorized continuityResolution record explicitly references an authorized task
  const continuityResolutionIds: string[] = [];
  for (const cr of continuityResolutions) {
    if (!cr || typeof cr.id !== 'string' || !cr.id.trim()) continue;
    if (cr.projectId && cr.projectId !== projectId) continue;
    const crId = cr.id.trim();
    continuityResolutionIds.push(crId);
    const linkedTid = typeof cr.taskId === 'string' && cr.taskId.trim() ? cr.taskId.trim() : null;
    if (linkedTid && authorizedTaskSet.has(linkedTid)) {
      registerLink({
        linkedTaskId: linkedTid,
        relationshipType: 'continuity_resolution',
        sourceRecordId: crId,
        projectId,
      });
    }
  }

  // 3. follow_up_conversion: authorized followUpMeeting record explicitly references authorized relatedTaskIds
  const followUpMeetingIds: string[] = [];
  for (const fm of priorFollowUpMeetings) {
    if (!fm || typeof fm.id !== 'string' || !fm.id.trim()) continue;
    if (fm.projectId && fm.projectId !== projectId) continue;
    const fmId = fm.id.trim();
    followUpMeetingIds.push(fmId);
    if (Array.isArray(fm.relatedTaskIds)) {
      for (const rawTid of fm.relatedTaskIds) {
        if (typeof rawTid === 'string' && authorizedTaskSet.has(rawTid.trim())) {
          registerLink({
            linkedTaskId: rawTid.trim(),
            relationshipType: 'follow_up_conversion',
            sourceRecordId: fmId,
            projectId,
          });
        }
      }
    }
  }

  return {
    authoritativeExecutionLinks,
    continuityResolutionIds: Array.from(new Set(continuityResolutionIds)),
    followUpMeetingIds: Array.from(new Set(followUpMeetingIds)),
    linkByTaskId,
  };
}

export interface ProjectContinuityInput {
  projectId: string;
  organizationId?: string | null;
  tasks: any[];
  recordings?: any[];
  decisions?: any[];
  continuitySources?: ProjectContinuitySources;
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  referenceDate?: string;
  maxAgendaItems?: number;
  maxPerCategory?: number;
  authorizedScope: NonNullable<IntelligenceContractValidationOptions['authorizedScope']>;
}

/**
 * Shared deterministic continuity-intelligence orchestrator for Individual Management Review.
 * Reuses buildContinuityAwareAgenda(), enforces strict project/task/recording authorization,
 * resolves verified execution links only from trusted server records, and validates via Phase 5C.1 contracts.
 */
export function buildProjectContinuitySection(
  params: ProjectContinuityInput
): {
  section: ReportContinuityIntelligenceSection;
  authoritativeExecutionLinks: AuthoritativeExecutionRelationship[];
  continuityResolutionIds: string[];
  followUpMeetingIds: string[];
} {
  const {
    projectId,
    organizationId = null,
    tasks,
    recordings = [],
    decisions = [],
    continuitySources,
    isTruncated,
    warnings = [],
    dateRange,
    referenceDate = new Date().toISOString().split('T')[0],
    maxAgendaItems,
    maxPerCategory,
    authorizedScope,
  } = params;

  const allowedTaskSet = new Set(authorizedScope.taskIds || []);
  const allowedRecordingSet = new Set(authorizedScope.recordingIds || []);
  const period = resolvePeriod(referenceDate, dateRange);

  const seenTaskIds = new Set<string>();
  const scopedTasks: any[] = [];
  for (const t of tasks || []) {
    if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
    if (t.projectId && t.projectId !== projectId) continue;
    if (!allowedTaskSet.has(t.id)) continue;
    if (seenTaskIds.has(t.id)) continue;
    seenTaskIds.add(t.id);
    scopedTasks.push(t);
  }

  const seenRecIds = new Set<string>();
  const scopedRecordings: any[] = [];
  for (const r of recordings || []) {
    if (!r || typeof r.id !== 'string' || !r.id.trim()) continue;
    if (r.projectId && r.projectId !== projectId && !(Array.isArray(r.projectIds) && r.projectIds.includes(projectId))) {
      continue;
    }
    if (!allowedRecordingSet.has(r.id)) continue;
    if (seenRecIds.has(r.id)) continue;
    seenRecIds.add(r.id);
    scopedRecordings.push(r);
  }

  const scopedExceptions = (continuitySources?.exceptions || []).filter(
    (e: any) => e && e.id && (!e.projectId || e.projectId === projectId) && (!e.taskId || allowedTaskSet.has(e.taskId))
  );
  const scopedResolutions = (continuitySources?.continuityResolutions || []).filter(
    (cr: any) => cr && cr.id && (!cr.projectId || cr.projectId === projectId)
  );
  const scopedFollowUps = (continuitySources?.priorFollowUpMeetings || []).filter(
    (fm: any) => fm && fm.id && (!fm.projectId || fm.projectId === projectId)
  );
  const scopedSessions = (continuitySources?.meetingSessions || []).filter(
    (s: any) =>
      s &&
      s.id &&
      (!s.projectId || s.projectId === projectId) &&
      (!s.recordingId || allowedRecordingSet.has(s.recordingId))
  );
  const scopedRecommendations = (continuitySources?.recommendations || []).filter(
    (rec: any) =>
      rec &&
      rec.id &&
      (!rec.projectId || rec.projectId === projectId) &&
      (!rec.sourceTaskId || allowedTaskSet.has(rec.sourceTaskId))
  );

  const combinedTruncated = Boolean(isTruncated || continuitySources?.truncatedSources);
  const rawAgenda: StructuredFollowUpAgenda = buildContinuityAwareAgenda({
    projectId,
    organizationId,
    tasks: scopedTasks,
    exceptions: scopedExceptions,
    recordings: scopedRecordings,
    meetingSessions: scopedSessions,
    continuityResolutions: scopedResolutions,
    decisions,
    recommendations: scopedRecommendations,
    priorFollowUpMeetings: scopedFollowUps,
    referenceDate: period.referenceDate,
    maxItems: maxAgendaItems,
    maxPerCategory,
    truncatedSources: combinedTruncated,
  });

  // Sanitize agenda items to ensure sourceRecordingIds & sourceTaskId strictly match authorizedScope
  const sanitizedAgenda: StructuredFollowUpAgenda = {
    ...rawAgenda,
    items: rawAgenda.items.map((item) => ({
      ...item,
      sourceTaskId: item.sourceTaskId && allowedTaskSet.has(item.sourceTaskId) ? item.sourceTaskId : null,
      sourceRecordingIds: Array.from(
        new Set((item.sourceRecordingIds || []).filter((rid) => typeof rid === 'string' && allowedRecordingSet.has(rid)))
      ),
    })),
  };

  const {
    authoritativeExecutionLinks,
    continuityResolutionIds,
    followUpMeetingIds,
    linkByTaskId,
  } = resolveAuthoritativeExecutionLinks({
    projectId,
    tasks: scopedTasks,
    authorizedRecordingSet: allowedRecordingSet,
    authorizedTaskSet: allowedTaskSet,
    continuityResolutions: scopedResolutions,
    priorFollowUpMeetings: scopedFollowUps,
  });

  const findings: ReportContinuityTopicFinding[] = [];
  const seenFindingIds = new Set<string>();
  for (const item of sanitizedAgenda.items) {
    if (seenFindingIds.has(item.id)) continue;
    seenFindingIds.add(item.id);
    const verifiedLink = item.sourceTaskId ? linkByTaskId.get(item.sourceTaskId) : undefined;
    findings.push({
      itemId: item.id,
      category: item.category,
      projectId,
      title: item.title,
      reason: item.evidence[0] || item.discussionObjective || 'Unresolved continuity item.',
      ...(item.sourceTaskId ? { sourceTaskId: item.sourceTaskId } : {}),
      sourceRecordingIds: item.sourceRecordingIds,
      hasVerifiedExecutionLink: Boolean(verifiedLink),
      ...(verifiedLink ? { verifiedExecutionLink: verifiedLink } : {}),
    });
  }

  const failedSources = continuitySources?.failedSources || [];
  const allWarnings = [...warnings, ...(continuitySources?.warnings || [])];
  const limitations = [...sanitizedAgenda.limitations];
  for (const lim of continuitySources?.limitations || []) {
    if (typeof lim === 'string' && lim.trim() && !limitations.includes(lim)) {
      limitations.push(lim);
    }
  }
  if (isTruncated && !limitations.some((l) => /truncat|bound|limit/i.test(l))) {
    limitations.push('Continuity evaluation ran on a bounded/truncated project task or recording collection.');
  }

  let status: IntelligenceEvaluationStatus;
  if (failedSources.length > 0) {
    status = 'partial';
  } else if (combinedTruncated || sanitizedAgenda.truncated) {
    status = 'truncated';
  } else if (
    scopedTasks.length === 0 &&
    scopedRecordings.length === 0 &&
    scopedResolutions.length === 0 &&
    scopedRecommendations.length === 0
  ) {
    status = 'insufficient_data';
    limitations.push('No authorized project tasks, recordings, or continuity records were available in scope.');
  } else {
    status = 'complete';
  }

  const unresolvedItemsCount =
    status === 'truncated' || sanitizedAgenda.truncated
      ? Math.max(sanitizedAgenda.totalCandidateCount, findings.length)
      : findings.length;

  const section: ReportContinuityIntelligenceSection = {
    status,
    period,
    unresolvedItemsCount,
    findings,
    structuredAgendaRef: sanitizedAgenda,
    limitations,
    warnings: allWarnings,
  };

  const validation = validateIntelligenceSectionContract(section, {
    authorizedScope,
    trustedSourceResolutionAvailable: true,
    authoritativeExecutionLinks,
    continuityResolutionIds,
    followUpMeetingIds,
  });
  if (!validation.valid) {
    throw new ExecutionIntelligenceValidationError(
      `Continuity intelligence contract validation failed: ${validation.errors.join('; ')}`,
      validation.errors
    );
  }

  return {
    section,
    authoritativeExecutionLinks,
    continuityResolutionIds,
    followUpMeetingIds,
  };
}

export interface PortfolioContinuityInput {
  perProjectInputs: Array<{
    projectId: string;
    organizationId?: string | null;
    tasks: any[];
    recordings?: any[];
    decisions?: any[];
    continuitySources?: ProjectContinuitySources;
    isTruncated?: boolean;
  }>;
  isTruncated: boolean;
  warnings?: string[];
  dateRange?: { startDate?: string; endDate?: string };
  referenceDate?: string;
  maxAgendaItemsPerProject?: number;
  authorizedScope: NonNullable<IntelligenceContractValidationOptions['authorizedScope']>;
}

/**
 * Shared deterministic continuity-intelligence orchestrator for Portfolio Management Review.
 * Evaluates each authorized project independently so findings, agendas, and verified links
 * never leak across project or tenant boundaries.
 */
export function buildPortfolioContinuitySection(
  params: PortfolioContinuityInput
): ReportContinuityIntelligenceSection {
  const {
    perProjectInputs,
    isTruncated,
    warnings = [],
    dateRange,
    referenceDate = new Date().toISOString().split('T')[0],
    maxAgendaItemsPerProject,
    authorizedScope,
  } = params;

  const allowedProjects = new Set(authorizedScope.projectIds || []);
  const allowedTasks = new Set(authorizedScope.taskIds || []);
  const allowedRecordings = new Set(authorizedScope.recordingIds || []);
  const period = resolvePeriod(referenceDate, dateRange);

  const allFindings: ReportContinuityTopicFinding[] = [];
  const seenFindingIds = new Set<string>();
  const allLinks: AuthoritativeExecutionRelationship[] = [];
  const allResolutionIds = new Set<string>();
  const allFollowUpIds = new Set<string>();
  const limitationsSet = new Set<string>();
  const allWarnings = [...warnings];

  let anyFailed = false;
  let anyTruncated = isTruncated;
  let totalUnresolvedCount = 0;
  let nonInsufficientProjects = 0;
  const insufficientProjects: string[] = [];

  for (const proj of perProjectInputs) {
    if (!allowedProjects.has(proj.projectId)) continue;
    const projTaskIds = (proj.tasks || [])
      .filter((t: any) => t?.id && (!t.projectId || t.projectId === proj.projectId) && allowedTasks.has(t.id))
      .map((t: any) => t.id);
    const projRecIds = (proj.recordings || [])
      .filter(
        (r: any) =>
          r?.id &&
          (!r.projectId || r.projectId === proj.projectId || (Array.isArray(r.projectIds) && r.projectIds.includes(proj.projectId))) &&
          allowedRecordings.has(r.id)
      )
      .map((r: any) => r.id);

    const projResult = buildProjectContinuitySection({
      projectId: proj.projectId,
      organizationId: proj.organizationId || null,
      tasks: proj.tasks || [],
      recordings: proj.recordings || [],
      decisions: proj.decisions || [],
      continuitySources: proj.continuitySources,
      isTruncated: Boolean(proj.isTruncated),
      warnings: [],
      dateRange,
      referenceDate: period.referenceDate,
      maxAgendaItems: maxAgendaItemsPerProject,
      authorizedScope: {
        projectIds: [proj.projectId],
        taskIds: projTaskIds,
        recordingIds: projRecIds,
      },
    });

    if (projResult.section.status === 'partial' || (proj.continuitySources?.failedSources?.length || 0) > 0) {
      anyFailed = true;
    }
    if (projResult.section.status === 'truncated' || projResult.section.structuredAgendaRef?.truncated) {
      anyTruncated = true;
    }
    if (projResult.section.status === 'insufficient_data') {
      insufficientProjects.push(proj.projectId);
    } else {
      nonInsufficientProjects++;
    }
    totalUnresolvedCount += projResult.section.unresolvedItemsCount;

    for (const f of projResult.section.findings) {
      if (!seenFindingIds.has(f.itemId)) {
        seenFindingIds.add(f.itemId);
        allFindings.push(f);
      }
    }
    allLinks.push(...projResult.authoritativeExecutionLinks);
    for (const crId of projResult.continuityResolutionIds) allResolutionIds.add(crId);
    for (const fmId of projResult.followUpMeetingIds) allFollowUpIds.add(fmId);
    for (const lim of projResult.section.limitations) limitationsSet.add(lim);
    for (const w of projResult.section.warnings) {
      if (!allWarnings.includes(w)) allWarnings.push(w);
    }
  }

  let status: IntelligenceEvaluationStatus;
  if (anyFailed) {
    status = 'partial';
  } else if (anyTruncated) {
    status = 'truncated';
    limitationsSet.add('Portfolio continuity evaluation ran on a bounded/truncated source collection.');
  } else if (nonInsufficientProjects === 0) {
    status = 'insufficient_data';
    limitationsSet.add('No authorized portfolio projects had tasks, recordings, or continuity records in scope.');
  } else if (insufficientProjects.length > 0) {
    status = 'partial';
    limitationsSet.add(`Portfolio continuity evaluation is partial: project(s) [${insufficientProjects.join(', ')}] had insufficient data in scope.`);
  } else {
    status = 'complete';
  }

  const section: ReportContinuityIntelligenceSection = {
    status,
    period,
    unresolvedItemsCount:
      status === 'truncated' || anyTruncated ? Math.max(totalUnresolvedCount, allFindings.length) : allFindings.length,
    findings: allFindings,
    structuredAgendaRef: null,
    limitations: Array.from(limitationsSet),
    warnings: allWarnings,
  };

  const validation = validateIntelligenceSectionContract(section, {
    authorizedScope,
    trustedSourceResolutionAvailable: true,
    authoritativeExecutionLinks: allLinks,
    continuityResolutionIds: Array.from(allResolutionIds),
    followUpMeetingIds: Array.from(allFollowUpIds),
  });
  if (!validation.valid) {
    throw new ExecutionIntelligenceValidationError(
      `Portfolio continuity intelligence contract validation failed: ${validation.errors.join('; ')}`,
      validation.errors
    );
  }

  return section;
}

/**
 * Report-level consistency check for Management Review before XLSX/PPTX generation.
 * Ensures reporting period, authorized project scope, evaluated populations, intelligence counts,
 * and provenance metadata agree without duplicating provenance validation.
 */
export function validateManagementReviewConsistency(reviewData: ManagementReviewData): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  const di = reviewData.deterministicIntelligence;
  const prov = reviewData.provenance;
  const startDate = reviewData.reportingPeriod?.startDate;
  const endDate = reviewData.reportingPeriod?.endDate;

  if (!startDate || !endDate) {
    errors.push('ManagementReviewData.reportingPeriod must specify both startDate and endDate.');
  }

  const authorizedProjectSet = prov?.sourceScopes?.authorizedProjectIds
    ? new Set(prov.sourceScopes.authorizedProjectIds)
    : null;

  const checkSectionPeriod = (name: string, period?: ReportIntelligencePeriod) => {
    if (!period) return;
    if (period.observationMode === 'period_bounded_evaluation') {
      if (startDate && period.startDate !== startDate) {
        errors.push(`${name}.period.startDate (${period.startDate}) mismatches review reportingPeriod.startDate (${startDate}).`);
      }
      if (endDate && period.endDate !== endDate) {
        errors.push(`${name}.period.endDate (${period.endDate}) mismatches review reportingPeriod.endDate (${endDate}).`);
      }
    }
  };

  if (di?.executionSignals) {
    checkSectionPeriod('executionSignals', di.executionSignals.period);
    if (di.executionSignals.signals.length !== di.executionSignals.totalSignals && di.executionSignals.status !== 'truncated') {
      errors.push('executionSignals.signals.length mismatches totalSignals.');
    }
    if (authorizedProjectSet && di.executionSignals.evaluatedPopulation?.sourceProjectIds) {
      for (const pid of di.executionSignals.evaluatedPopulation.sourceProjectIds) {
        if (!authorizedProjectSet.has(pid)) {
          errors.push(`executionSignals references project "${pid}" outside provenance.sourceScopes.authorizedProjectIds.`);
        }
      }
    }
  }

  if (di?.riskEvaluation) {
    checkSectionPeriod('riskEvaluation', di.riskEvaluation.period);
    if (di.riskEvaluation.risks.length !== di.riskEvaluation.totalRisks && di.riskEvaluation.status !== 'truncated') {
      errors.push('riskEvaluation.risks.length mismatches totalRisks.');
    }
    if (authorizedProjectSet && di.riskEvaluation.evaluatedPopulation?.sourceProjectIds) {
      for (const pid of di.riskEvaluation.evaluatedPopulation.sourceProjectIds) {
        if (!authorizedProjectSet.has(pid)) {
          errors.push(`riskEvaluation references project "${pid}" outside provenance.sourceScopes.authorizedProjectIds.`);
        }
      }
    }
  }

  if (di?.executionSignals?.evaluatedPopulation && di?.riskEvaluation?.evaluatedPopulation) {
    if (
      Boolean(di.executionSignals.evaluatedPopulation.isTruncated) !==
      Boolean(di.riskEvaluation.evaluatedPopulation.isTruncated)
    ) {
      errors.push('executionSignals and riskEvaluation disagree on evaluatedPopulation.isTruncated.');
    }
  }

  if (di?.continuity) {
    checkSectionPeriod('continuity', di.continuity.period);
    if (di.continuity.status !== 'truncated' && !di.continuity.structuredAgendaRef?.truncated) {
      if (di.continuity.findings.length !== di.continuity.unresolvedItemsCount) {
        errors.push('continuity.findings.length mismatches unresolvedItemsCount.');
      }
    }
    for (const f of di.continuity.findings) {
      if (authorizedProjectSet && !authorizedProjectSet.has(f.projectId)) {
        errors.push(`continuity finding "${f.itemId}" references project "${f.projectId}" outside authorizedProjectIds.`);
      }
      if (f.hasVerifiedExecutionLink && f.verifiedExecutionLink?.projectId !== f.projectId) {
        errors.push(`continuity finding "${f.itemId}" verifiedExecutionLink.projectId mismatches finding.projectId.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
