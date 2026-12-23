/**
 * Workstream 2, Phase 5C.2 — Deterministic Execution Signal Integration Tests
 */

import assert from 'node:assert/strict';
import {
  buildProjectExecutionSignalsSection,
  buildPortfolioExecutionSignalsSection,
  ExecutionIntelligenceValidationError,
} from '../lib/reportExecutionIntelligence.ts';
import {
  generateProjectStatusExcel,
  generateProjectStatusPowerPoint,
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
  generateMeetingExcel,
} from '../services/reportService.ts';
import type { ManagementReviewData, MeetingReportData, ProjectReportData } from '../types.ts';

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5C.2: EXECUTION SIGNAL INTEGRATION TESTS ===');

  const refDate = '2026-12-10';
  const tasksProjA = [
    {
      id: 't-overdue',
      projectId: 'proj-a',
      title: 'Overdue Security Audit',
      status: 'in_progress',
      priority: 'high',
      dueDate: '2026-12-01',
      assigneeEmail: 'alice@acme.com',
      sourceRecordingId: 'rec-1',
    },
    {
      id: 't-blocked',
      projectId: 'proj-a',
      title: 'Deploy HSM',
      status: 'pending',
      priority: 'urgent',
      dueDate: '2026-12-12',
      prerequisiteTaskIds: ['t-overdue'],
      assigneeEmail: 'Unassigned',
    },
    {
      id: 't-done',
      projectId: 'proj-a',
      title: 'Completed Setup',
      status: 'completed',
      priority: 'medium',
      dueDate: '2026-11-25',
      assigneeEmail: 'alice@acme.com',
    },
    // Cross-project task that must be excluded by project/scope boundary
    {
      id: 't-cross',
      projectId: 'proj-b',
      title: 'Cross-Tenant Task',
      status: 'pending',
      dueDate: '2026-11-01',
    },
  ];

  // 1. Project Status deterministic execution signals & provenance
  {
    const sec = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: tasksProjA,
      meetings: [{ id: 'rec-1', date: '2026-12-01' }],
      isTruncated: false,
      referenceDate: refDate,
      collectionLimits: { MAX_TASKS_PER_REPORT: 500 },
      authorizedScope: {
        projectIds: ['proj-a'],
        taskIds: ['t-overdue', 't-blocked', 't-done'],
        recordingIds: ['rec-1'],
      },
    });

    assert.equal(sec.status, 'complete');
    assert.equal(sec.period.observationMode, 'current_state_snapshot');
    assert.equal(sec.period.referenceDate, refDate);
    assert.ok(sec.totalSignals >= 3, `Expected >= 3 signals, got ${sec.totalSignals}`);

    const overdueSig = sec.signals.find((s) => s.signalType === 'overdue_task' && s.sourceTaskId === 't-overdue');
    assert.ok(overdueSig, 'Expected overdue_task signal for t-overdue');
    assert.equal(overdueSig.projectId, 'proj-a');
    assert.equal(overdueSig.sourceRecordingId, 'rec-1');

    const blockedSig = sec.signals.find((s) => s.signalType === 'blocked_dependency' && s.sourceTaskId === 't-blocked');
    assert.ok(blockedSig, 'Expected blocked_dependency signal for t-blocked');

    assert.ok(!sec.signals.some((s) => s.sourceTaskId === 't-cross'), 'Cross-project task must not produce signals');
    assert.deepEqual(sec.evaluatedPopulation?.evaluatedTaskIds, ['t-overdue', 't-blocked']);
    assert.deepEqual(sec.evaluatedPopulation?.excludedTaskIds, ['t-done']);
    console.log('PASS 1: Project Status execution signals, provenance, and cross-project exclusion verified');
  }

  // 2. Management Review (single & portfolio) consistency & reporting-period filtering
  {
    const singleMgmtSec = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: tasksProjA,
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: {
        projectIds: ['proj-a'],
        taskIds: ['t-overdue', 't-blocked', 't-done'],
        recordingIds: ['rec-1'],
      },
    });
    assert.equal(singleMgmtSec.period.observationMode, 'period_bounded_evaluation');
    assert.equal(singleMgmtSec.period.startDate, '2026-11-10');
    assert.equal(singleMgmtSec.period.endDate, '2026-12-10');
    assert.equal(singleMgmtSec.period.historicalComparisonSupported, false);

    const portfolioSec = buildPortfolioExecutionSignalsSection({
      perProjectInputs: [
        { projectId: 'proj-a', tasks: tasksProjA.slice(0, 3), meetings: [] },
        {
          projectId: 'proj-b',
          tasks: [{ id: 't-b1', projectId: 'proj-b', title: 'B1', status: 'pending', dueDate: '2026-12-05' }],
          meetings: [],
        },
      ],
      isTruncated: false,
      dateRange: { startDate: '2026-11-10', endDate: '2026-12-10' },
      referenceDate: refDate,
      authorizedScope: {
        projectIds: ['proj-a', 'proj-b'],
        taskIds: ['t-overdue', 't-blocked', 't-done', 't-b1'],
        recordingIds: ['rec-1'],
      },
    });
    assert.equal(portfolioSec.status, 'complete');
    assert.deepEqual(portfolioSec.evaluatedPopulation?.sourceProjectIds, ['proj-a', 'proj-b']);
    assert.equal(portfolioSec.evaluatedPopulation?.taskToProjectMap?.['t-b1'], 'proj-b');
    assert.ok(portfolioSec.signals.some((s) => s.projectId === 'proj-b' && s.sourceTaskId === 't-b1'));
    console.log('PASS 2: Management Review single & portfolio execution signals consistency verified');
  }

  // 3. Empty signals vs insufficient_data vs truncated status
  {
    const healthyTasks = [
      { id: 't-ok', projectId: 'proj-a', title: 'On track', status: 'in_progress', dueDate: '2026-12-30', assigneeEmail: 'a@acme.com' },
    ];
    const zeroSignalsComplete = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: healthyTasks,
      isTruncated: false,
      referenceDate: refDate,
      authorizedScope: { projectIds: ['proj-a'], taskIds: ['t-ok'], recordingIds: [] },
    });
    assert.equal(zeroSignalsComplete.status, 'complete');
    assert.equal(zeroSignalsComplete.totalSignals, 0);

    const missingDataSec = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: [],
      isTruncated: false,
      referenceDate: refDate,
      authorizedScope: { projectIds: ['proj-a'], taskIds: [], recordingIds: [] },
    });
    assert.equal(missingDataSec.status, 'insufficient_data');

    const truncatedSec = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: healthyTasks,
      isTruncated: true,
      warnings: ['Task limit reached'],
      referenceDate: refDate,
      collectionLimits: { MAX_TASKS_PER_REPORT: 500 },
      authorizedScope: { projectIds: ['proj-a'], taskIds: ['t-ok'], recordingIds: [] },
    });
    assert.equal(truncatedSec.status, 'truncated');
    assert.equal(truncatedSec.evaluatedPopulation?.isTruncated, true);
    console.log('PASS 3: complete (0 signals) vs insufficient_data vs truncated statuses verified');
  }

  // 4. Contract validation rejects malformed inputs & builders remain compatible
  {
    assert.throws(
      () =>
        buildProjectExecutionSignalsSection({
          projectId: 'proj-a',
          tasks: [{ id: 't-ok', projectId: 'proj-a', title: 'T', status: 'in_progress' }],
          isTruncated: false,
          referenceDate: '2026-02-30', // invalid calendar date triggers contract validation failure
          authorizedScope: { projectIds: ['proj-a'], taskIds: ['t-ok'], recordingIds: [] },
        }),
      ExecutionIntelligenceValidationError
    );

    const execSignals = buildProjectExecutionSignalsSection({
      projectId: 'proj-a',
      tasks: tasksProjA,
      isTruncated: false,
      referenceDate: refDate,
      authorizedScope: { projectIds: ['proj-a'], taskIds: ['t-overdue', 't-blocked', 't-done'], recordingIds: ['rec-1'] },
    });
    const projData: ProjectReportData = {
      projectId: 'proj-a',
      projectName: 'Proj A',
      reportingDate: refDate,
      metrics: { totalTasks: 3, completedTasks: 1, inProgressTasks: 1, pendingTasks: 1, overdueTasks: 1, tasksWithoutDeadline: 0, tasksDueNext7Days: 1, blockedTasks: 1 },
      tasks: tasksProjA.slice(0, 3) as any,
      meetings: [],
      decisions: [],
      outstandingActionItems: [],
      deterministicIntelligence: { executionSignals: execSignals },
    };
    assert.ok(Buffer.isBuffer(await generateProjectStatusExcel(projData)));
    assert.ok(Buffer.isBuffer(await generateProjectStatusPowerPoint(projData)));

    const mgmtData: ManagementReviewData = {
      projectId: 'proj-a',
      projectName: 'Proj A',
      reportingPeriod: { startDate: '2026-11-10', endDate: refDate },
      generatedAt: '2026-12-10T00:00:00Z',
      executiveSummary: ['Bullet'],
      metrics: projData.metrics,
      majorMilestones: [],
      keyDecisions: [],
      blockersAndRisks: [],
      overdueCommitments: [],
      sourceMeetings: [],
      deterministicIntelligence: { executionSignals: execSignals },
    };
    assert.ok(Buffer.isBuffer(await generateManagementReviewExcel(mgmtData)));
    assert.ok(Buffer.isBuffer(await generateManagementReviewPowerPoint(mgmtData)));

    // Meeting Summary remains unchanged without deterministicIntelligence
    const meetingData: MeetingReportData = {
      meetingId: 'rec-1',
      title: 'Meeting',
      date: refDate,
      primaryProjectName: 'Proj A',
      associatedProjects: [],
      ownerEmail: 'o@acme.com',
      summary: { mainTopic: 'Topic', keyPoints: [], decisions: [], actionItems: [] },
      tasks: [],
      speakers: [],
      transcriptExcerptCount: 0,
    };
    assert.equal((meetingData as any).deterministicIntelligence, undefined);
    assert.ok(Buffer.isBuffer(await generateMeetingExcel(meetingData)));
    console.log('PASS 4: Contract fail-closed validation, XLSX/PPTX compatibility & Meeting Summary boundary verified');
  }

  console.log('=== ALL WS2 PHASE 5C.2 EXECUTION SIGNAL TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
