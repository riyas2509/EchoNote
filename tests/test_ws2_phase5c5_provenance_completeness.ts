/**
 * Workstream 2, Phase 5C.5 — Provenance, Completeness & Failure Hardening Tests
 */

import assert from 'node:assert/strict';
import {
  buildProjectExecutionSignalsSection,
  buildPortfolioExecutionSignalsSection,
  buildProjectExecutionRisksSection,
  buildPortfolioExecutionRisksSection,
  buildProjectContinuitySection,
  buildPortfolioContinuitySection,
  collectProjectContinuitySources,
  validateManagementReviewConsistency,
  type ProjectContinuitySources,
} from '../lib/reportExecutionIntelligence.ts';
import { validateIntelligenceSectionContract } from '../lib/reportIntelligenceContracts.ts';
import type {
  IntelligenceEvaluationStatus,
  ManagementReviewData,
  ReportExecutionIntelligenceSection,
  ReportInsightEvidence,
  ReportIntelligencePeriod,
  ReportMetricPopulation,
} from '../types.ts';

function emptySources(overrides: Partial<ProjectContinuitySources> = {}): ProjectContinuitySources {
  return {
    exceptions: [],
    continuityResolutions: [],
    priorFollowUpMeetings: [],
    meetingSessions: [],
    recommendations: [],
    truncatedSources: false,
    failedSources: [],
    limitations: [],
    warnings: [],
    ...overrides,
  };
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5C.5: PROVENANCE & COMPLETENESS HARDENING TESTS ===');
  const refDate = '2026-12-10';
  const period: ReportIntelligencePeriod = {
    observationMode: 'period_bounded_evaluation',
    startDate: '2026-11-10',
    endDate: '2026-12-10',
    referenceDate: refDate,
    timezone: 'UTC',
    historicalComparisonSupported: false,
  };
  const basePop: ReportMetricPopulation = {
    sourceProjectIds: ['proj-a'],
    evaluatedTaskIds: ['t-1'],
    matchingTaskIds: ['t-1'],
    contributingTaskIds: ['t-1'],
    excludedTaskIds: [],
    taskToProjectMap: { 't-1': 'proj-a' },
    reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
    calculationMethod: 'deterministic test calculation',
    numerator: 1,
    denominator: 1,
    collectionLimits: { MAX_TASKS_PER_REPORT: 500 },
    isTruncated: false,
  };
  const scopeA = { projectIds: ['proj-a'], taskIds: ['t-1'], recordingIds: ['rec-1'] };

  // A. Status semantics & conflicting status/limitation rejection
  {
    const statuses: IntelligenceEvaluationStatus[] = [
      'complete',
      'partial',
      'truncated',
      'insufficient_data',
      'unsupported',
      'failed',
    ];
    for (const status of statuses) {
      const sec: ReportExecutionIntelligenceSection = {
        status,
        period,
        totalSignals: 0,
        byType: {},
        signals: [],
        evaluatedPopulation: status === 'truncated' ? { ...basePop, isTruncated: true } : basePop,
        limitations: status === 'complete' || status === 'failed' ? [] : [`Explicit limitation for ${status}`],
        warnings: [],
        ...(status === 'failed' ? { failureReason: 'Upstream continuity service unavailable' } : {}),
      };
      assert.equal(validateIntelligenceSectionContract(sec, { authorizedScope: scopeA }).valid, true, `${status} should validate`);
    }

    // Conflicting: complete with failed-source disclosure in limitations
    assert.equal(
      validateIntelligenceSectionContract(
        {
          status: 'complete',
          period,
          totalSignals: 0,
          byType: {},
          signals: [],
          evaluatedPopulation: basePop,
          limitations: ['Continuity source "recommendations" could not be retrieved for project "proj-a".'],
          warnings: [],
        },
        { authorizedScope: scopeA }
      ).valid,
      false,
      'complete with failed-source disclosure must be rejected'
    );

    // Conflicting: complete with truncation disclosure
    assert.equal(
      validateIntelligenceSectionContract(
        {
          status: 'complete',
          period,
          totalSignals: 0,
          byType: {},
          signals: [],
          evaluatedPopulation: { ...basePop, isTruncated: true },
          limitations: [],
          warnings: [],
        },
        { authorizedScope: scopeA }
      ).valid,
      false,
      'complete with isTruncated=true must be rejected'
    );

    // Conflicting: partial/insufficient_data/unsupported with empty limitations and only a warning must be rejected
    for (const s of ['partial', 'insufficient_data', 'unsupported'] as const) {
      assert.equal(
        validateIntelligenceSectionContract(
          {
            status: s,
            period,
            totalSignals: 0,
            byType: {},
            signals: [],
            evaluatedPopulation: basePop,
            limitations: [],
            warnings: ['Generic warning only'],
          },
          { authorizedScope: scopeA }
        ).valid,
        false,
        `${s} with empty limitations (warning-only) must be rejected`
      );
    }

    // Failed without failureReason must be rejected
    assert.equal(
      validateIntelligenceSectionContract(
        {
          status: 'failed',
          period,
          totalSignals: 0,
          byType: {},
          signals: [],
          evaluatedPopulation: basePop,
          limitations: [],
          warnings: [],
        },
        { authorizedScope: scopeA }
      ).valid,
      false
    );
    console.log('PASS 1: All 6 evaluation statuses and conflicting status/limitation rejections verified');
  }

  // B. Provenance integrity & scope enforcement
  {
    const evidenceItem: ReportInsightEvidence = {
      insightId: 'ev-sig-1',
      category: 'execution_signal',
      classification: 'deterministic_finding',
      statement: 'Task t-1 is overdue',
      sourcePopulation: basePop,
      locators: [{ sourceType: 'task', sourceRecordId: 't-1', sourceFieldPath: 'dueDate' }],
      calculationMethod: 'evaluateFactualExecutionSignals',
      quality: {
        evidenceStrength: 'high',
        dataCompleteness: 'complete',
        interpretationConfidence: 'high',
      },
      requiresHumanApproval: false,
      approved: true,
    };

    const validWithEv = validateIntelligenceSectionContract(
      {
        status: 'complete',
        period,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: 'overdue_task::task::t-1',
            signalType: 'overdue_task',
            projectId: 'proj-a',
            sourceEntityType: 'task',
            sourceTaskId: 't-1',
            sourceRecordingId: 'rec-1',
            title: 'Overdue task',
            evidence: 'Due date passed',
            detectedAt: `${refDate}T00:00:00.000Z`,
            evidenceInsightId: 'ev-sig-1',
          },
        ],
        evaluatedPopulation: basePop,
        limitations: [],
        warnings: [],
      },
      {
        authorizedScope: scopeA,
        evidenceItems: [evidenceItem],
        trustedSourceResolutionAvailable: true,
      }
    );
    assert.equal(validWithEv.valid, true, 'Authorized evidence reference must pass');

    // Cross-project / unauthorized task reference rejected
    const crossProjEv = validateIntelligenceSectionContract(
      {
        status: 'complete',
        period,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: 'overdue_task::task::t-unauth',
            signalType: 'overdue_task',
            projectId: 'proj-b',
            sourceEntityType: 'task',
            sourceTaskId: 't-unauth',
            title: 'Unauthorized task',
            evidence: 'Cross-project',
            detectedAt: `${refDate}T00:00:00.000Z`,
          },
        ],
        evaluatedPopulation: basePop,
        limitations: [],
        warnings: [],
      },
      { authorizedScope: scopeA }
    );
    assert.equal(crossProjEv.valid, false, 'Cross-project/unauthorized signal must be rejected');

    // Invalid/unknown evidenceInsightId rejected
    const missingEv = validateIntelligenceSectionContract(
      {
        status: 'complete',
        period,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: 'overdue_task::task::t-1',
            signalType: 'overdue_task',
            projectId: 'proj-a',
            sourceEntityType: 'task',
            sourceTaskId: 't-1',
            title: 'Overdue task',
            evidence: 'Due date passed',
            detectedAt: `${refDate}T00:00:00.000Z`,
            evidenceInsightId: 'ev-nonexistent',
          },
        ],
        evaluatedPopulation: basePop,
        limitations: [],
        warnings: [],
      },
      {
        authorizedScope: scopeA,
        evidenceItems: [evidenceItem],
        trustedSourceResolutionAvailable: true,
      }
    );
    assert.equal(missingEv.valid, false, 'Unresolvable evidenceInsightId must be rejected');
    console.log('PASS 2: Provenance integrity, cross-project rejection, and evidence reference validation verified');
  }

  // C. Population consistency, empty successful sources, & ManagementReviewData period/scope consistency
  {
    const emptyDb = {
      collection: () => ({
        where: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }),
        doc: () => ({ collection: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }) }),
      }),
    };
    const emptySourcesRes = await collectProjectContinuitySources(emptyDb, 'proj-a');
    assert.deepEqual(emptySourcesRes.failedSources, []);
    assert.equal(emptySourcesRes.sourceStatuses?.recommendations?.status, 'ok');

    // Incorrect count rejected
    assert.equal(
      validateIntelligenceSectionContract(
        {
          status: 'complete',
          period,
          totalSignals: 2,
          byType: { overdue_task: 2 },
          signals: [],
          evaluatedPopulation: basePop,
          limitations: [],
          warnings: [],
        },
        { authorizedScope: scopeA }
      ).valid,
      false,
      'Incorrect signal count must be rejected'
    );

    // Report-level consistency check catches reporting-period mismatch
    const taskA = {
      id: 't-1',
      projectId: 'proj-a',
      title: 'Overdue Task',
      status: 'in_progress',
      dueDate: '2026-12-01',
      assigneeEmail: 'alice@acme.com',
      createdAt: '2026-11-20T10:00:00.000Z',
    };
    const sigSec = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: [taskA],
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeA,
    });
    const riskSec = buildProjectExecutionRisksSection({
      projectId: 'proj-a',
      tasks: [taskA],
      executionSignalsSection: sigSec,
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeA,
    });
    const contSec = buildProjectContinuitySection({
      projectId: 'proj-a',
      tasks: [taskA],
      continuitySources: emptySources(),
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeA,
    }).section;

    const baseReview: ManagementReviewData = {
      projectId: 'proj-a',
      projectName: 'Project A',
      reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
      generatedAt: `${refDate}T00:00:00.000Z`,
      executiveSummary: ['Summary'],
      metrics: {
        totalTasks: 1,
        completedTasks: 0,
        inProgressTasks: 1,
        pendingTasks: 0,
        overdueTasks: 1,
        tasksWithoutDeadline: 0,
        tasksDueNext7Days: 0,
        blockedTasks: 0,
      },
      majorMilestones: [],
      keyDecisions: [],
      blockersAndRisks: [],
      overdueCommitments: [],
      sourceMeetings: [],
      deterministicIntelligence: {
        executionSignals: sigSec,
        riskEvaluation: riskSec,
        continuity: contSec,
      },
    };
    assert.equal(validateManagementReviewConsistency(baseReview).valid, true);

    const mismatchedPeriodReview: ManagementReviewData = {
      ...baseReview,
      reportingPeriod: { startDate: '2026-10-01', endDate: '2026-12-10' },
    };
    const mismatchRes = validateManagementReviewConsistency(mismatchedPeriodReview);
    assert.equal(mismatchRes.valid, false, 'Reporting-period mismatch must be rejected');
    assert.ok(mismatchRes.errors.some((e) => e.includes('startDate')));
    console.log('PASS 3: Population consistency, empty query distinction, and report-level period checks verified');
  }

  // D. Portfolio partial completeness, per-project truncation propagation, & source failure preservation
  {
    const taskA = {
      id: 't-a1',
      projectId: 'proj-a',
      title: 'Proj A Overdue',
      status: 'in_progress',
      dueDate: '2026-12-01',
      assigneeEmail: 'alice@acme.com',
      createdAt: '2026-11-20T10:00:00.000Z',
    };
    const scopeAB = { projectIds: ['proj-a', 'proj-b'], taskIds: ['t-a1'], recordingIds: [] };

    // One project has tasks (complete), second project has 0 tasks -> portfolio MUST be partial (not complete)
    const sigPartial = buildPortfolioExecutionSignalsSection({
      perProjectInputs: [
        { projectId: 'proj-a', tasks: [taskA], meetings: [] },
        { projectId: 'proj-b', tasks: [], meetings: [] },
      ],
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeAB,
    });
    assert.equal(sigPartial.status, 'partial', 'Portfolio with an empty project must not claim complete');
    assert.ok(sigPartial.limitations.some((l) => l.includes('proj-b')));
    assert.ok(sigPartial.signals.some((s) => s.projectId === 'proj-a' && s.sourceTaskId === 't-a1'));

    const riskPartial = buildPortfolioExecutionRisksSection({
      perProjectInputs: [
        { projectId: 'proj-a', tasks: [taskA], meetings: [] },
        { projectId: 'proj-b', tasks: [], meetings: [] },
      ],
      executionSignalsSection: sigPartial,
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeAB,
    });
    assert.equal(riskPartial.status, 'partial', 'Portfolio risk with an empty project must not claim complete');
    assert.ok(riskPartial.historicalDataLimitations.some((l) => l.includes('proj-b')));

    // Per-project truncation propagates to portfolio truncated status
    const sigTrunc = buildPortfolioExecutionSignalsSection({
      perProjectInputs: [
        { projectId: 'proj-a', tasks: [taskA], meetings: [], isTruncated: true },
        { projectId: 'proj-b', tasks: [], meetings: [] },
      ],
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeAB,
    });
    assert.equal(sigTrunc.status, 'truncated');
    assert.equal(sigTrunc.evaluatedPopulation?.isTruncated, true);

    // Continuity: one project source failure + another project valid -> portfolio is partial & preserves valid findings
    const contPartial = buildPortfolioContinuitySection({
      perProjectInputs: [
        { projectId: 'proj-a', tasks: [taskA], continuitySources: emptySources() },
        {
          projectId: 'proj-b',
          tasks: [],
          continuitySources: emptySources({
            failedSources: ['recommendations'],
            limitations: ['Continuity source "recommendations" could not be retrieved for project "proj-b".'],
            warnings: ['Continuity source "recommendations" could not be retrieved for project "proj-b".'],
          }),
        },
      ],
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: scopeAB,
    });
    assert.equal(contPartial.status, 'partial');
    assert.ok(contPartial.findings.some((f) => f.projectId === 'proj-a' && f.sourceTaskId === 't-a1'));
    assert.ok(contPartial.limitations.some((l) => l.includes('proj-b') && l.includes('recommendations')));
    console.log('PASS 4: Portfolio partial completeness, per-project truncation propagation, and isolation verified');
  }

  console.log('=== ALL WS2 PHASE 5C.5 PROVENANCE & COMPLETENESS TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
