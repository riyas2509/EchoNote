/**
 * Workstream 2, Phase 5C.3 — Deterministic Execution Risk Integration Tests
 */

import assert from 'node:assert/strict';
import { evaluateExecutionRisks, type MeetingSnapshotRecord } from '../lib/executionRisk.ts';
import {
  buildProjectExecutionSignalsSection,
  buildPortfolioExecutionSignalsSection,
  buildProjectExecutionRisksSection,
  buildPortfolioExecutionRisksSection,
  ExecutionIntelligenceValidationError,
} from '../lib/reportExecutionIntelligence.ts';
import {
  generateProjectStatusExcel,
  generateProjectStatusPowerPoint,
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
} from '../services/reportService.ts';
import type { ManagementReviewData, ProjectReportData } from '../types.ts';

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5C.3: EXECUTION RISK INTEGRATION TESTS ===');

  const refDate = '2026-12-10';

  const tasksProjA = [
    // Age-tier escalation (35 days old -> critical) + repeated deadline slippage (2 revisions, 20d) + prerequisite bottleneck
    {
      id: 't-root',
      projectId: 'proj-a',
      title: 'Core Auth Migration',
      status: 'in_progress',
      priority: 'high',
      createdAt: '2026-11-05T10:00:00.000Z',
      dueDate: '2026-12-20',
      assigneeEmail: 'alice@acme.com',
      activityHistory: [
        {
          action: 'due_date_set',
          timestamp: '2026-11-18T10:00:00.000Z',
          previousDueDate: '2026-11-30',
          newDueDate: '2026-12-10',
        },
        {
          action: 'due_date_set',
          timestamp: '2026-12-01T10:00:00.000Z',
          previousDueDate: '2026-12-10',
          newDueDate: '2026-12-20',
        },
      ],
    },
    {
      id: 't-down-1',
      projectId: 'proj-a',
      title: 'Deploy API Gateway',
      status: 'pending',
      priority: 'high',
      createdAt: '2026-12-08T10:00:00.000Z',
      dueDate: '2026-12-22',
      prerequisiteTaskIds: ['t-root'],
      assigneeEmail: 'bob@acme.com',
    },
    {
      id: 't-down-2',
      projectId: 'proj-a',
      title: 'Enable SSO Login',
      status: 'pending',
      priority: 'medium',
      createdAt: '2026-12-08T10:00:00.000Z',
      dueDate: '2026-12-25',
      prerequisiteTaskIds: ['t-root'],
      assigneeEmail: 'carol@acme.com',
    },
    // Completed task must be excluded from active risk evaluation
    {
      id: 't-done',
      projectId: 'proj-a',
      title: 'Old Completed Task',
      status: 'completed',
      createdAt: '2026-09-01T10:00:00.000Z',
      dueDate: '2026-09-15',
    },
    // Malformed task missing createdAt/dueDate should not fabricate risks or throw
    {
      id: 't-malformed',
      projectId: 'proj-a',
      title: 'Sparse Task',
      status: 'pending',
      createdAt: 'not-a-date',
      dueDate: null,
    },
    // Cross-project task that must be excluded by project/scope boundary
    {
      id: 't-cross',
      projectId: 'proj-b',
      title: 'Cross-Tenant Task',
      status: 'in_progress',
      createdAt: '2026-10-01T10:00:00.000Z',
      dueDate: '2026-10-15',
    },
  ];

  const snapshotsProjA: MeetingSnapshotRecord[] = [
    {
      meetingId: 'm-1',
      title: 'Sync 1',
      timestamp: '2026-12-01T10:00:00.000Z',
      tasks: [{ taskId: 't-root', status: 'in_progress', progressPercentage: 60 }],
    },
    {
      meetingId: 'm-2',
      title: 'Sync 2',
      timestamp: '2026-12-08T10:00:00.000Z',
      tasks: [{ taskId: 't-root', status: 'in_progress', progressPercentage: 40 }],
    },
  ];

  // A. Direct risk engine coverage across all 4 risk categories + exclusions + empty evidence
  {
    const directReport = evaluateExecutionRisks(
      {
        projectId: 'proj-a',
        tasks: tasksProjA,
        meetingSnapshots: snapshotsProjA,
      },
      { referenceDate: refDate }
    );
    assert.ok(directReport.risks.some((r) => r.riskType === 'age_tier_escalation' && r.sourceTaskId === 't-root'));
    assert.ok(directReport.risks.some((r) => r.riskType === 'dependency_bottleneck' && r.sourceTaskId === 't-root'));
    assert.ok(directReport.risks.some((r) => r.riskType === 'repeated_deadline_slippage' && r.sourceTaskId === 't-root'));
    assert.ok(directReport.risks.some((r) => r.riskType === 'progress_drift' && r.sourceTaskId === 't-root'));
    assert.ok(!directReport.risks.some((r) => r.sourceTaskId === 't-done'), 'Completed task must not produce risks');
    assert.ok(!directReport.risks.some((r) => r.sourceTaskId === 't-malformed'), 'Malformed dates must not fabricate risks');
    assert.ok(!directReport.risks.some((r) => r.sourceTaskId === 't-cross'), 'Cross-project task must be excluded');

    const emptyReport = evaluateExecutionRisks(
      { projectId: 'proj-empty', tasks: [] },
      { referenceDate: refDate }
    );
    assert.equal(emptyReport.risks.length, 0);
    assert.ok(emptyReport.historicalDataLimitations.length >= 1, 'Expected historicalDataLimitations when no snapshots exist');
    console.log('PASS 1: Risk engine categories, exclusions, malformed input, and empty evidence verified');
  }

  // B. Project Status risk builder coverage
  {
    const scopeA = {
      projectIds: ['proj-a'],
      taskIds: ['t-root', 't-down-1', 't-down-2', 't-done', 't-malformed'],
      recordingIds: [],
    };
    const sigSec = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: tasksProjA,
      isTruncated: false,
      referenceDate: refDate,
      authorizedScope: scopeA,
    });
    const riskSec = buildProjectExecutionRisksSection({
      projectId: 'proj-a',
      tasks: tasksProjA,
      meetingSnapshots: snapshotsProjA,
      executionSignalsSection: sigSec,
      isTruncated: false,
      referenceDate: refDate,
      authorizedScope: scopeA,
    });

    assert.equal(riskSec.status, 'complete');
    assert.equal(riskSec.period.observationMode, 'current_state_snapshot');
    assert.equal(riskSec.totalRisks, 4);
    assert.equal(riskSec.byType.age_tier_escalation, 1);
    assert.equal(riskSec.byType.dependency_bottleneck, 1);
    assert.equal(riskSec.byType.repeated_deadline_slippage, 1);
    assert.equal(riskSec.byType.progress_drift, 1);

    const bottleneck = riskSec.risks.find((r) => r.riskType === 'dependency_bottleneck');
    assert.ok(bottleneck, 'Expected dependency_bottleneck risk');
    assert.equal(bottleneck.projectId, 'proj-a');
    assert.equal(bottleneck.sourceTaskId, 't-root');
    assert.ok(bottleneck.supportingTaskIds.includes('t-down-1'));
    assert.ok(bottleneck.supportingTaskIds.includes('t-down-2'));
    assert.ok(bottleneck.signalIds.includes('blocked_dependency::task::t-down-1'));
    assert.ok(bottleneck.ruleAttribution.includes('dependency_bottleneck'));

    assert.ok(riskSec.evaluatedPopulation?.excludedTaskIds?.includes('t-done'));
    assert.ok(!riskSec.risks.some((r) => r.sourceTaskId === 't-cross'));
    console.log('PASS 2: Project Status risk section, signal/task attribution, and scope exclusion verified');
  }

  // C. Portfolio Management Review independent per-project risk evaluation & cross-project isolation
  {
    const tasksProjB = [
      {
        id: 't-b-root',
        projectId: 'proj-b',
        title: 'Proj B Old Task',
        status: 'in_progress',
        createdAt: '2026-10-01T10:00:00.000Z',
        dueDate: '2026-12-20',
      },
      // Attempted cross-project dependency reference from proj-b into proj-a
      {
        id: 't-b-leak',
        projectId: 'proj-b',
        title: 'Proj B Task Referencing Proj A',
        status: 'pending',
        createdAt: '2026-12-08T10:00:00.000Z',
        prerequisiteTaskIds: ['t-root'],
      },
    ];
    const portfolioScope = {
      projectIds: ['proj-a', 'proj-b'],
      taskIds: ['t-root', 't-down-1', 't-down-2', 't-done', 't-b-root', 't-b-leak'],
      recordingIds: [],
    };
    const perProjectInputs = [
      { projectId: 'proj-a', tasks: tasksProjA.slice(0, 4), meetings: [] },
      { projectId: 'proj-b', tasks: tasksProjB, meetings: [] },
    ];
    const sigPort = buildPortfolioExecutionSignalsSection({
      perProjectInputs,
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: portfolioScope,
    });
    const riskPort = buildPortfolioExecutionRisksSection({
      perProjectInputs,
      executionSignalsSection: sigPort,
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: portfolioScope,
    });

    assert.equal(riskPort.status, 'complete');
    assert.equal(riskPort.period.observationMode, 'period_bounded_evaluation');
    assert.deepEqual(riskPort.evaluatedPopulation?.sourceProjectIds, ['proj-a', 'proj-b']);
    assert.ok(riskPort.risks.some((r) => r.projectId === 'proj-a' && r.sourceTaskId === 't-root'));
    assert.ok(riskPort.risks.some((r) => r.projectId === 'proj-b' && r.sourceTaskId === 't-b-root'));
    // Proj B's task referencing t-root must not attribute t-root to proj-b or inflate proj-a's bottleneck
    const projABottleneck = riskPort.risks.find((r) => r.projectId === 'proj-a' && r.riskType === 'dependency_bottleneck');
    assert.ok(projABottleneck && !projABottleneck.supportingTaskIds.includes('t-b-leak'));
    assert.ok(
      riskPort.historicalDataLimitations.some((l) => l.includes('Insufficient historical meeting task snapshots')),
      'Portfolio risk section must preserve historicalDataLimitations'
    );
    console.log('PASS 3: Portfolio per-project risk evaluation and cross-project isolation verified');
  }

  // D. Truncated/insufficient_data statuses, contract fail-closed rejection, & XLSX/PPTX compatibility
  {
    const truncatedRisk = buildProjectExecutionRisksSection({
      projectId: 'proj-a',
      tasks: tasksProjA.slice(0, 1),
      isTruncated: true,
      warnings: ['Task limit reached'],
      referenceDate: refDate,
      collectionLimits: { MAX_TASKS_PER_REPORT: 500 },
      authorizedScope: { projectIds: ['proj-a'], taskIds: ['t-root'], recordingIds: [] },
    });
    assert.equal(truncatedRisk.status, 'truncated');
    assert.equal(truncatedRisk.evaluatedPopulation?.isTruncated, true);
    assert.ok(truncatedRisk.historicalDataLimitations.some((l) => /truncat/i.test(l)));

    const insufficientRisk = buildProjectExecutionRisksSection({
      projectId: 'proj-a',
      tasks: [],
      isTruncated: false,
      referenceDate: refDate,
      authorizedScope: { projectIds: ['proj-a'], taskIds: [], recordingIds: [] },
    });
    assert.equal(insufficientRisk.status, 'insufficient_data');

    assert.throws(
      () =>
        buildProjectExecutionRisksSection({
          projectId: 'proj-a',
          tasks: tasksProjA.slice(0, 1),
          isTruncated: false,
          referenceDate: '2026-02-30',
          authorizedScope: { projectIds: ['proj-a'], taskIds: ['t-root'], recordingIds: [] },
        }),
      (err) => err instanceof ExecutionIntelligenceValidationError
    );

    const sampleProject: ProjectReportData = {
      projectId: 'proj-a',
      projectName: 'Project A',
      reportingDate: refDate,
      metrics: {
        totalTasks: 1,
        completedTasks: 0,
        inProgressTasks: 1,
        pendingTasks: 0,
        overdueTasks: 0,
        tasksWithoutDeadline: 0,
        tasksDueNext7Days: 0,
        blockedTasks: 0,
      },
      tasks: [],
      meetings: [],
      decisions: [],
      outstandingActionItems: [],
      deterministicIntelligence: { riskEvaluation: truncatedRisk },
    };
    assert.ok((await generateProjectStatusExcel(sampleProject)).length > 0);
    assert.ok((await generateProjectStatusPowerPoint(sampleProject)).length > 0);

    const sampleMgmt: ManagementReviewData = {
      projectId: 'proj-a',
      projectName: 'Project A',
      reportingPeriod: { startDate: '2026-11-10', endDate: refDate },
      generatedAt: `${refDate}T00:00:00.000Z`,
      executiveSummary: ['Summary'],
      metrics: sampleProject.metrics,
      majorMilestones: [],
      keyDecisions: [],
      blockersAndRisks: [],
      overdueCommitments: [],
      sourceMeetings: [],
      deterministicIntelligence: { riskEvaluation: truncatedRisk },
    };
    assert.ok((await generateManagementReviewExcel(sampleMgmt)).length > 0);
    assert.ok((await generateManagementReviewPowerPoint(sampleMgmt)).length > 0);
    console.log('PASS 4: Truncated/insufficient statuses, fail-closed validation, and XLSX/PPTX compatibility verified');
  }

  console.log('=== ALL WS2 PHASE 5C.3 EXECUTION RISK TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
