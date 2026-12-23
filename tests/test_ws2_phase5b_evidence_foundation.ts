/**
 * Workstream 2, Phase 5B / 5B.1 / 5B.2 — Evidence & Provenance Foundation Tests
 */

import assert from 'node:assert/strict';
import {
  buildMeetingReportProvenance,
  buildProjectReportProvenance,
  buildManagementReviewProvenance,
  buildExpectedMetricPopulations,
  validateReportEvidence,
  validateReportProvenance,
  isInternalProvenanceCaptureEnabled,
  type AuthorizedEvidenceScope,
} from '../lib/reportEvidence.ts';
import { resolveMeetingTranscriptForReport } from '../lib/meetingReportTranscript.ts';
import {
  collectProjectReportData,
  REPORT_BOUNDS,
  generateMeetingExcel,
  generateMeetingPowerPoint,
  generateProjectStatusExcel,
  generateProjectStatusPowerPoint,
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
} from '../services/reportService.ts';
import type {
  ManagementReviewData,
  MeetingReportData,
  ProjectReportData,
  ReportInsightEvidence,
  ReportReportingContext,
} from '../types.ts';

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5B/5B.1/5B.2: EVIDENCE & PROVENANCE TESTS ===');

  const completeCtx: ReportReportingContext = {
    reportingPeriod: { startDate: '2026-12-01', endDate: '2026-12-10' },
    evidenceDate: '2026-12-10T12:00:00.000Z',
    isTruncated: false,
    missingCategories: [],
    limitations: [],
  };

  const baseScope: AuthorizedEvidenceScope = {
    projectIds: ['proj-1'],
    recordingIds: ['rec-1', 'rec-5b-1'],
    taskIds: ['task-1', 'task-5b-1'],
  };

  // 1. Correction A & B: recorded_statement classification & precise transcript segment locators
  {
    const meetingData: MeetingReportData = {
      meetingId: 'rec-5b-1',
      title: 'Architecture Sync',
      date: '2026-12-10',
      primaryProjectName: 'Core',
      associatedProjects: [],
      ownerEmail: 'owner@acme.com',
      summary: {
        mainTopic: 'Storage Migration',
        keyPoints: ['K1'],
        decisions: ['Adopt chunked_v2'],
        actionItems: ['AI1'],
      },
      executiveSummary: ['Summary bullet 1'],
      strategicTakeaways: ['Prioritize HSM key rotation'],
      tasks: [
        {
          id: 'task-5b-1',
          title: 'Rotate keys',
          assigneeEmail: 'a@acme.com',
          status: 'pending',
          priority: 'high',
          dueDate: '2026-12-31',
        },
      ],
      speakers: ['Alice'],
      transcriptExcerptCount: 1,
      transcriptExcerpts: [
        { speaker: 'Alice', text: 'We must rotate HSM keys.', startTime: 10, endTime: 18, segmentId: 'seg-1', segmentIndex: 0 } as any,
      ],
      transcriptStorageSource: 'versioned_chunks',
      transcriptVersion: 2,
    };

    const prov = buildMeetingReportProvenance({
      data: meetingData,
      authorizedProjectIds: ['proj-1'],
      isTruncated: false,
      evidenceDate: '2026-12-10T12:00:00.000Z',
    });

    const excerptItem = prov.evidenceItems.find((i) => i.category === 'transcript_evidence')!;
    assert.equal(excerptItem.classification, 'recorded_statement', 'Transcript excerpts must use recorded_statement');
    assert.ok(excerptItem.statement.includes('Recorded speaker statement'));
    assert.ok(excerptItem.limitations?.some((l) => l.includes('does not independently verify factual accuracy')));
    assert.equal(excerptItem.locators[0].segmentId, 'seg-1');
    assert.equal(excerptItem.locators[0].segmentIndex, 0);
    assert.equal(excerptItem.locators[0].sourceVersion, 2);

    const taskItem = prov.evidenceItems.find((i) => i.category === 'action_item')!;
    assert.equal(taskItem.classification, 'recorded_fact');
    assert.equal(taskItem.locators[0].sourceTimestamp, undefined, 'Task dueDate must not be used as sourceTimestamp');

    const transcriptSegments = [{ segmentIndex: 0, segmentId: 'seg-1', startTime: 10, endTime: 18 }];
    const provRes = validateReportProvenance(prov, {
      authorizedScope: {
        projectIds: prov.sourceScopes.authorizedProjectIds,
        recordingIds: prov.sourceScopes.authorizedRecordingIds,
        taskIds: prov.sourceScopes.authorizedTaskIds,
      },
      transcriptSegments,
      activeTranscriptVersion: 2,
    });
    assert.equal(provRes.status, 'valid_with_limitations');

    // All 11 transcript locator validation cases
    const makeSegEvidence = (locPatch: Record<string, any>): ReportInsightEvidence => ({
      insightId: 'seg-test',
      category: 'transcript_evidence',
      statement: 'Recorded speaker statement (Alice): Hi',
      classification: 'recorded_statement',
      locators: [{ sourceType: 'transcript_segment', sourceRecordId: 'rec-1', segmentIndex: 0, segmentId: 'seg-a', startOffset: 5, endOffset: 12, sourceVersion: 3, ...locPatch }],
      quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
    });
    const twoSegs = [
      { segmentIndex: 0, segmentId: 'seg-a', startTime: 5, endTime: 12 },
      { segmentIndex: 1, segmentId: 'seg-b', startTime: 13, endTime: 20 },
    ];
    const segOpts = { authorizedScope: baseScope, transcriptSegments: twoSegs, activeTranscriptVersion: 3 };

    // Valid segment ID and index
    assert.equal(validateReportEvidence(makeSegEvidence({}), completeCtx, segOpts).status, 'valid');
    // Missing segment ID
    assert.equal(validateReportEvidence(makeSegEvidence({ segmentId: undefined }), completeCtx, segOpts).status, 'invalid');
    // Missing segment index
    assert.equal(validateReportEvidence(makeSegEvidence({ segmentIndex: undefined }), completeCtx, segOpts).status, 'invalid');
    // Fabricated segment ID
    assert.equal(validateReportEvidence(makeSegEvidence({ segmentId: 'seg-fake' }), completeCtx, segOpts).status, 'invalid');
    // Mismatched ID/index
    assert.equal(validateReportEvidence(makeSegEvidence({ segmentIndex: 0, segmentId: 'seg-b' }), completeCtx, segOpts).status, 'invalid');
    // Negative offsets
    assert.equal(validateReportEvidence(makeSegEvidence({ startOffset: -1 }), completeCtx, segOpts).status, 'invalid');
    // Inverted offsets
    assert.equal(validateReportEvidence(makeSegEvidence({ startOffset: 15, endOffset: 12 }), completeCtx, segOpts).status, 'invalid');
    // Offsets inconsistent with actual source segment
    assert.equal(validateReportEvidence(makeSegEvidence({ startOffset: 6, endOffset: 12 }), completeCtx, segOpts).status, 'invalid');
    // Out-of-range index
    assert.equal(validateReportEvidence(makeSegEvidence({ segmentIndex: 2, segmentId: 'seg-a' }), completeCtx, segOpts).status, 'invalid');
    // Active-version mismatch
    assert.equal(validateReportEvidence(makeSegEvidence({ sourceVersion: 2 }), completeCtx, segOpts).status, 'invalid');

    // Legitimate truncation without falsely invalidating valid included excerpts
    const resolvedTrunc = await resolveMeetingTranscriptForReport({
      meetingId: 'rec-5b-1',
      record: {
        transcriptStorageMode: 'inline_v1',
        transcript: [
          { id: 's0', speaker: 'Alice', text: 'First segment', startTime: 0, endTime: 4 },
          { id: 's1', speaker: 'Bob', text: 'Second segment', startTime: 5, endTime: 9 },
          { id: 's2', speaker: 'Alice', text: 'Third segment', startTime: 10, endTime: 14 },
        ],
      },
      maxExcerpts: 2,
    });
    assert.equal(resolvedTrunc.excerptsTruncated, true);
    assert.equal(resolvedTrunc.resolvedSegments.length, 3);
    const truncMeetingProv = buildMeetingReportProvenance({
      data: {
        ...meetingData,
        transcriptExcerptCount: resolvedTrunc.totalSegmentCount,
        transcriptExcerpts: resolvedTrunc.excerpts,
        transcriptExcerptsTruncated: resolvedTrunc.excerptsTruncated,
        transcriptStorageSource: resolvedTrunc.source,
        transcriptVersion: undefined,
      },
      authorizedProjectIds: ['proj-1'],
      isTruncated: true,
    });
    assert.equal(
      validateReportProvenance(truncMeetingProv, {
        authorizedScope: {
          projectIds: ['proj-1'],
          recordingIds: ['rec-5b-1'],
          taskIds: ['task-5b-1'],
        },
        transcriptSegments: resolvedTrunc.resolvedSegments,
      }).status,
      'valid_with_limitations'
    );
    console.log('PASS 1: recorded_statement & all 11 transcript locator checks verified');
  }

  // 2. Validator invariants & source types
  {
    const baseValid: ReportInsightEvidence = {
      insightId: 'ev-1',
      category: 'execution_progress',
      statement: '1 of 2 tasks completed.',
      classification: 'deterministic_finding',
      calculationMethod: 'computeExecutionMetrics',
      sourcePopulation: {
        sourceProjectIds: ['proj-1'],
        evaluatedTaskIds: ['task-1', 'task-5b-1'],
        matchingTaskIds: ['task-1'],
        contributingTaskIds: ['task-1', 'task-5b-1'],
        taskToProjectMap: { 'task-1': 'proj-1', 'task-5b-1': 'proj-1' },
        numerator: 1,
        denominator: 2,
        isTruncated: false,
      },
      locators: [{ sourceType: 'task', sourceRecordId: 'task-1' }],
      quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
    };

    const scopeWithMap: AuthorizedEvidenceScope = {
      ...baseScope,
      taskProjectMap: { 'task-1': 'proj-1', 'task-5b-1': 'proj-1' },
    };

    assert.equal(validateReportEvidence(baseValid, completeCtx, { authorizedScope: scopeWithMap }).status, 'valid');
    assert.equal(validateReportEvidence(baseValid, completeCtx, {} as any).status, 'invalid');
    assert.equal(
      validateReportEvidence({ ...baseValid, locators: [{ sourceType: 'task', sourceRecordId: 'task-other' }] }, completeCtx, { authorizedScope: scopeWithMap }).status,
      'invalid'
    );
    assert.equal(
      validateReportEvidence({ ...baseValid, locators: [{ sourceType: 'execution_signal', sourceRecordId: 'sig-1' }] }, completeCtx, { authorizedScope: scopeWithMap }).status,
      'invalid'
    );
    assert.equal(
      validateReportEvidence({ ...baseValid, locators: [{ sourceType: 'risk_evaluation', sourceRecordId: 'risk-1' }] }, completeCtx, { authorizedScope: scopeWithMap }).status,
      'invalid'
    );
    // Missing sourcePopulation on deterministic_finding rejected
    assert.equal(
      validateReportEvidence({ ...baseValid, sourcePopulation: undefined }, completeCtx, { authorizedScope: scopeWithMap }).status,
      'invalid'
    );
    // Cross-scope task in sourcePopulation rejected
    assert.equal(
      validateReportEvidence(
        {
          ...baseValid,
          sourcePopulation: {
            sourceProjectIds: ['proj-1'],
            evaluatedTaskIds: ['task-other-tenant'],
            matchingTaskIds: [],
            contributingTaskIds: ['task-other-tenant'],
            isTruncated: false,
          },
        },
        completeCtx,
        { authorizedScope: scopeWithMap }
      ).status,
      'invalid'
    );
    // Duplicate task IDs in evaluatedTaskIds rejected
    assert.equal(
      validateReportEvidence(
        {
          ...baseValid,
          sourcePopulation: {
            ...baseValid.sourcePopulation!,
            evaluatedTaskIds: ['task-1', 'task-1'],
          },
        },
        completeCtx,
        { authorizedScope: scopeWithMap }
      ).status,
      'invalid'
    );
    // Matching task ID not in evaluatedTaskIds rejected
    assert.equal(
      validateReportEvidence(
        {
          ...baseValid,
          sourcePopulation: {
            ...baseValid.sourcePopulation!,
            evaluatedTaskIds: ['task-1'],
            matchingTaskIds: ['task-5b-1'],
          },
        },
        completeCtx,
        { authorizedScope: scopeWithMap }
      ).status,
      'invalid'
    );
    // Mismatched taskToProjectMap rejected
    assert.equal(
      validateReportEvidence(
        {
          ...baseValid,
          sourcePopulation: {
            ...baseValid.sourcePopulation!,
            taskToProjectMap: { 'task-1': 'proj-other', 'task-5b-1': 'proj-1' },
          },
        },
        completeCtx,
        { authorizedScope: scopeWithMap }
      ).status,
      'invalid'
    );
    // Expected population mismatch rejected
    assert.equal(
      validateReportEvidence(baseValid, completeCtx, {
        authorizedScope: scopeWithMap,
        expectedPopulations: {
          'ev-1': {
            evaluatedTaskIds: ['task-1', 'task-5b-1'],
            matchingTaskIds: ['task-1', 'task-5b-1'],
            excludedTaskIds: [],
            numerator: 2,
            denominator: 2,
            isTruncated: false,
          },
        },
      }).status,
      'invalid'
    );
    // Truncated sourcePopulation claiming complete rejected
    assert.equal(
      validateReportEvidence(
        {
          ...baseValid,
          sourcePopulation: {
            ...baseValid.sourcePopulation!,
            isTruncated: true,
          },
        },
        completeCtx,
        { authorizedScope: scopeWithMap }
      ).status,
      'invalid'
    );
    // Unapproved recommendation disguised as recorded_statement rejected
    assert.equal(
      validateReportEvidence(
        { ...baseValid, classification: 'recorded_statement', requiresHumanApproval: true, sourcePopulation: undefined },
        completeCtx,
        { authorizedScope: scopeWithMap }
      ).status,
      'invalid'
    );
    console.log('PASS 2: Stronger validator invariants & task-project binding verified');
  }

  // 3. Phase 5B.3: Exact evaluated/matching populations, zero-result metrics, decision verification & Management Review
  {
    const tasks: ProjectReportData['tasks'] = [
      { id: 't-done', projectId: 'proj-a', title: 'Done', assigneeEmail: 'a@acme.com', status: 'completed', priority: 'medium', isOverdue: false, blockingPrerequisitesCount: 0 },
      { id: 't-active-overdue', projectId: 'proj-a', title: 'Overdue', assigneeEmail: 'a@acme.com', status: 'in_progress', priority: 'high', isOverdue: true, blockingPrerequisitesCount: 0 },
      { id: 't-active-blocked', projectId: 'proj-b', title: 'Blocked', assigneeEmail: 'a@acme.com', status: 'pending', priority: 'urgent', isOverdue: false, dependencyStatus: 'blocked', blockingPrerequisitesCount: 1 },
      { id: 't-cancelled', projectId: 'proj-a', title: 'Cancelled', assigneeEmail: 'a@acme.com', status: 'cancelled', priority: 'low', isOverdue: false, blockingPrerequisitesCount: 0 },
    ];
    const projTasks = tasks.map((t) => ({ ...t, projectId: 'proj-a' }));
    const projData: ProjectReportData = {
      projectId: 'proj-a',
      projectName: 'Project A',
      reportingDate: '2026-12-10',
      metrics: {
        totalTasks: 4,
        completedTasks: 1,
        inProgressTasks: 1,
        pendingTasks: 1,
        overdueTasks: 1,
        tasksWithoutDeadline: 0,
        tasksDueNext7Days: 0,
        blockedTasks: 1,
        activeOrFulfilledTasks: 3,
        activeTasks: 2,
        supersededOrCancelledTasks: 1,
        completionRate: 33,
      },
      tasks: projTasks,
      meetings: [{ id: 'm1', title: 'M1', date: '2026-12-10', decisionsCount: 1, actionItemsCount: 0 }],
      decisions: [{ title: 'Ship v2', source: 'M1', date: '2026-12-10', recordingId: 'm1' }],
      outstandingActionItems: [],
    };

    const projProv = buildProjectReportProvenance({ projectData: projData, isTruncated: false });
    const compItem = projProv.evidenceItems.find((i) => i.category === 'execution_progress')!;
    assert.equal(compItem.sourcePopulation?.numerator, 1);
    assert.equal(compItem.sourcePopulation?.denominator, 3);
    assert.deepEqual(compItem.sourcePopulation?.evaluatedTaskIds, ['t-done', 't-active-overdue', 't-active-blocked']);
    assert.deepEqual(compItem.sourcePopulation?.matchingTaskIds, ['t-done']);
    assert.deepEqual(compItem.sourcePopulation?.excludedTaskIds, ['t-cancelled']);
    assert.equal(compItem.sourcePopulation?.taskToProjectMap?.['t-done'], 'proj-a');

    // Overdue & blocked include ALL evaluated active tasks, not just positive matches
    const overdueItem = projProv.evidenceItems.find((i) => i.category === 'overdue_tasks')!;
    assert.equal(overdueItem.sourcePopulation?.numerator, 1);
    assert.equal(overdueItem.sourcePopulation?.denominator, 2);
    assert.deepEqual(overdueItem.sourcePopulation?.evaluatedTaskIds, ['t-active-overdue', 't-active-blocked']);
    assert.deepEqual(overdueItem.sourcePopulation?.matchingTaskIds, ['t-active-overdue']);

    const blockedItem = projProv.evidenceItems.find((i) => i.category === 'blocked_tasks')!;
    assert.equal(blockedItem.sourcePopulation?.numerator, 1);
    assert.equal(blockedItem.sourcePopulation?.denominator, 2);
    assert.deepEqual(blockedItem.sourcePopulation?.evaluatedTaskIds, ['t-active-overdue', 't-active-blocked']);
    assert.deepEqual(blockedItem.sourcePopulation?.matchingTaskIds, ['t-active-blocked']);

    const projExpected = buildExpectedMetricPopulations({
      reportType: 'project_status',
      scopeId: 'proj-a',
      tasks: projTasks,
      isTruncated: false,
      defaultProjectId: 'proj-a',
    });
    assert.equal(
      validateReportProvenance(projProv, {
        authorizedScope: {
          projectIds: ['proj-a'],
          recordingIds: ['m1'],
          taskIds: projTasks.map((t) => t.id),
          taskProjectMap: { 't-done': 'proj-a', 't-active-overdue': 'proj-a', 't-active-blocked': 'proj-a', 't-cancelled': 'proj-a' },
        },
        expectedPopulations: projExpected,
      }).status,
      'valid_with_limitations'
    );

    // Zero-result metric: non-empty evaluatedTaskIds and empty matchingTaskIds
    const zeroOverdueTasks: ProjectReportData['tasks'] = [
      { id: 't-ok-1', projectId: 'proj-a', title: 'On track', assigneeEmail: 'a@acme.com', status: 'in_progress', priority: 'medium', isOverdue: false, blockingPrerequisitesCount: 0 },
    ];
    const zeroProjData: ProjectReportData = {
      ...projData,
      metrics: { ...projData.metrics, totalTasks: 1, completedTasks: 0, inProgressTasks: 1, overdueTasks: 0, blockedTasks: 0, activeOrFulfilledTasks: 1, activeTasks: 1, supersededOrCancelledTasks: 0 },
      tasks: zeroOverdueTasks,
    };
    const zeroProv = buildProjectReportProvenance({ projectData: zeroProjData, isTruncated: false });
    const zeroOverdue = zeroProv.evidenceItems.find((i) => i.category === 'overdue_tasks')!;
    assert.equal(zeroOverdue.sourcePopulation?.numerator, 0);
    assert.equal(zeroOverdue.sourcePopulation?.denominator, 1);
    assert.deepEqual(zeroOverdue.sourcePopulation?.evaluatedTaskIds, ['t-ok-1']);
    assert.deepEqual(zeroOverdue.sourcePopulation?.matchingTaskIds, []);

    // Management Review provenance coverage + decision-to-recording verification + portfolio taskToProjectMap
    const mgmtData: ManagementReviewData = {
      projectId: 'portfolio',
      projectName: 'Portfolio',
      reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
      generatedAt: '2026-12-10T00:00:00Z',
      executiveSummary: [
        'Portfolio tracking 4 total tasks across active work streams.',
        'Review priorities with stakeholders.',
      ],
      metrics: projData.metrics,
      majorMilestones: [],
      keyDecisions: [
        { decision: 'Ship v2', context: 'M1', date: '2026-12-10', recordingId: 'm1' },
        { decision: 'Forged decision not in recording', context: 'M1', date: '2026-12-10', recordingId: 'm1' },
        { decision: 'Legacy unlinked decision', context: 'Unknown', date: '2026-12-10' },
      ],
      blockersAndRisks: [{ taskTitle: 'Blocked', severity: 'High', blockerReason: 'Waiting on 1 prerequisite dependencies', owner: 'a@acme.com' }],
      overdueCommitments: [{ taskTitle: 'Overdue', owner: 'a@acme.com', dueDate: '2026-12-01', daysOverdue: 9, priority: 'high' }],
      sourceMeetings: [{ id: 'm1', title: 'M1', date: '2026-12-10' }],
    };

    const verifiedDecisionsByRecording = { m1: ['Ship v2'] };
    const mgmtProv = buildManagementReviewProvenance({
      reviewData: mgmtData,
      authorizedProjectIds: ['proj-a', 'proj-b'],
      authorizedTasks: tasks,
      isTruncated: false,
      verifiedDecisionsByRecording,
    });

    const mgmtExecMetric = mgmtProv.evidenceItems.find((i) => i.category === 'portfolio_execution')!;
    assert.equal(mgmtExecMetric.sourcePopulation?.taskToProjectMap?.['t-done'], 'proj-a');
    assert.equal(mgmtExecMetric.sourcePopulation?.taskToProjectMap?.['t-active-blocked'], 'proj-b');

    const execQuant = mgmtProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_exec_summary_1')!;
    assert.equal(execQuant.classification, 'deterministic_finding');
    assert.ok((execQuant.supportingInsightIds?.length ?? 0) >= 1);

    const execStatic = mgmtProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_exec_summary_2')!;
    assert.equal(execStatic.classification, 'static_template');

    const kdLinked = mgmtProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_1')!;
    assert.equal(kdLinked.classification, 'previously_generated_ai_content');
    assert.equal(kdLinked.locators[0].sourceRecordId, 'm1');

    // Forged decision claiming recordingId m1 is downgraded to static_template because m1.summary.decisions lacks it
    const kdForged = mgmtProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_2')!;
    assert.equal(kdForged.classification, 'static_template');
    assert.deepEqual(kdForged.locators, []);

    const kdUnlinked = mgmtProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_3')!;
    assert.equal(kdUnlinked.classification, 'static_template');

    const mgmtExpected = buildExpectedMetricPopulations({
      reportType: 'management_review',
      scopeId: 'portfolio',
      tasks,
      isTruncated: false,
      executiveSummary: mgmtData.executiveSummary,
    });

    assert.equal(
      validateReportProvenance(mgmtProv, {
        authorizedScope: {
          projectIds: ['proj-a', 'proj-b'],
          recordingIds: ['m1'],
          taskIds: tasks.map((t) => t.id),
          taskProjectMap: { 't-done': 'proj-a', 't-active-overdue': 'proj-a', 't-active-blocked': 'proj-b', 't-cancelled': 'proj-a' },
        },
        expectedPopulations: mgmtExpected,
        verifiedDecisionsByRecording,
      }).status,
      'valid_with_limitations'
    );

    // Explicitly verify validator rejects an unverified previously_generated_ai_content decision
    assert.equal(
      validateReportEvidence(
        {
          ...kdLinked,
          statement: 'Invented decision not in m1',
        },
        mgmtProv.reportingContext,
        {
          authorizedScope: { projectIds: ['proj-a', 'proj-b'], recordingIds: ['m1'], taskIds: [] },
          verifiedDecisionsByRecording,
        }
      ).status,
      'invalid'
    );
    // Validator must also reject previously_generated_ai_content key_decision when verifiedDecisionsByRecording is omitted
    assert.equal(
      validateReportEvidence(kdLinked, mgmtProv.reportingContext, {
        authorizedScope: { projectIds: ['proj-a', 'proj-b'], recordingIds: ['m1'], taskIds: [] },
      }).status,
      'invalid'
    );
    // Phase 5B.5: Exact decision sourceFieldPath & single recording locator enforcement
    assert.equal(
      validateReportEvidence(
        {
          ...kdLinked,
          locators: [{ sourceType: 'recording', sourceRecordId: 'm1', sourceFieldPath: 'summary.mainTopic', sourceTimestamp: '2026-12-10' }],
        },
        mgmtProv.reportingContext,
        {
          authorizedScope: { projectIds: ['proj-a', 'proj-b'], recordingIds: ['m1'], taskIds: [] },
          verifiedDecisionsByRecording,
        }
      ).status,
      'invalid',
      'Incorrect sourceFieldPath (summary.mainTopic) must be rejected even with valid decision text'
    );
    assert.equal(
      validateReportEvidence(
        {
          ...kdLinked,
          locators: [{ sourceType: 'recording', sourceRecordId: 'm1', sourceTimestamp: '2026-12-10' }],
        },
        mgmtProv.reportingContext,
        {
          authorizedScope: { projectIds: ['proj-a', 'proj-b'], recordingIds: ['m1'], taskIds: [] },
          verifiedDecisionsByRecording,
        }
      ).status,
      'invalid',
      'Missing sourceFieldPath on verified key_decision must be rejected'
    );
    assert.equal(
      validateReportEvidence(
        {
          ...kdLinked,
          locators: [
            { sourceType: 'recording', sourceRecordId: 'm1', sourceFieldPath: 'summary.decisions', sourceTimestamp: '2026-12-10' },
            { sourceType: 'recording', sourceRecordId: 'm1', sourceFieldPath: 'summary.mainTopic', sourceTimestamp: '2026-12-10' },
          ],
        },
        mgmtProv.reportingContext,
        {
          authorizedScope: { projectIds: ['proj-a', 'proj-b'], recordingIds: ['m1'], taskIds: [] },
          verifiedDecisionsByRecording,
        }
      ).status,
      'invalid',
      'Multiple/conflicting locators on verified key_decision must be rejected'
    );
    assert.equal(
      validateReportEvidence(
        {
          ...kdLinked,
          locators: [{ sourceType: 'task', sourceRecordId: 't-done', sourceFieldPath: 'summary.decisions' }],
        },
        mgmtProv.reportingContext,
        {
          authorizedScope: { projectIds: ['proj-a', 'proj-b'], recordingIds: ['m1'], taskIds: ['t-done'] },
          verifiedDecisionsByRecording,
        }
      ).status,
      'invalid',
      'Non-recording locator on verified key_decision must be rejected'
    );

    // Phase 5B.4: Fail-closed decision verification when mapping is omitted, empty, or unauthorized recordingId
    const omittedMapProv = buildManagementReviewProvenance({
      reviewData: mgmtData,
      authorizedProjectIds: ['proj-a', 'proj-b'],
      authorizedTasks: tasks,
      isTruncated: false,
    });
    assert.equal(
      omittedMapProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_1')!.classification,
      'static_template',
      'Omitted verifiedDecisionsByRecording must downgrade decision to static_template'
    );
    assert.deepEqual(omittedMapProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_1')!.locators, []);

    const emptyMapProv = buildManagementReviewProvenance({
      reviewData: mgmtData,
      authorizedProjectIds: ['proj-a', 'proj-b'],
      authorizedTasks: tasks,
      isTruncated: false,
      verifiedDecisionsByRecording: {},
    });
    assert.equal(
      emptyMapProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_1')!.classification,
      'static_template'
    );

    const unauthRecProv = buildManagementReviewProvenance({
      reviewData: {
        ...mgmtData,
        keyDecisions: [{ decision: 'Ship v2', context: 'Other', date: '2026-12-10', recordingId: 'rec-unauthorized' }],
      },
      authorizedProjectIds: ['proj-a', 'proj-b'],
      authorizedTasks: tasks,
      isTruncated: false,
      verifiedDecisionsByRecording: { 'rec-unauthorized': ['Ship v2'] },
    });
    assert.equal(
      unauthRecProv.evidenceItems.find((i) => i.insightId === 'mgmt_portfolio_decision_1')!.classification,
      'static_template'
    );

    // Phase 5B.4: Bounded verifiedDecisionsByRecording in collectProjectReportData
    const manyDecisions = Array.from({ length: REPORT_BOUNDS.MAX_DECISIONS_PER_REPORT + 5 }, (_, i) => `Decision ${i + 1}`);
    const mockDb: any = {
      collection: (name: string) => ({
        where: (_f: string, _op: string, val: any) => ({
          orderBy: () => ({
            limit: () => ({
              get: async () => {
                if (name === 'recordings' && _f === 'projectId' && val === 'proj-bound') {
                  return {
                    docs: [
                      {
                        id: 'rec-bound-1',
                        data: () => ({
                          fileName: 'Bound Meeting.mp3',
                          date: '2026-12-10',
                          summary: { decisions: manyDecisions, actionItems: [] },
                        }),
                      },
                    ],
                  };
                }
                return { docs: [] };
              },
            }),
          }),
        }),
      }),
    };
    const boundedCollected = await collectProjectReportData(mockDb, 'proj-bound', 'Bounded Proj');
    assert.equal(boundedCollected.isTruncated, true);
    assert.ok(
      boundedCollected.warnings?.some((w) => w.includes('Verified decision provenance map reached')),
      'Expected truncation warning when verifiedDecisionsByRecording exceeds MAX_DECISIONS_PER_REPORT'
    );
    assert.equal(
      boundedCollected.verifiedDecisionsByRecording?.['rec-bound-1']?.length,
      REPORT_BOUNDS.MAX_DECISIONS_PER_REPORT
    );
    assert.equal(boundedCollected.verifiedDecisionsByRecording?.['rec-bound-1']?.[0], 'Decision 1');
    assert.equal(
      boundedCollected.verifiedDecisionsByRecording?.['rec-bound-1']?.includes(`Decision ${REPORT_BOUNDS.MAX_DECISIONS_PER_REPORT + 1}`),
      false
    );

    // Phase 5B.4: Internal provenance capture seam restricted to NODE_ENV === 'test' && LOCAL_EMULATOR_MODE === 'true'
    assert.equal(
      isInternalProvenanceCaptureEnabled({
        NODE_ENV: 'production',
        LOCAL_EMULATOR_MODE: 'true',
        ECHONOTE_INTERNAL_PROVENANCE_CAPTURE_DIR: '/tmp/cap',
      } as any),
      null
    );
    assert.equal(
      isInternalProvenanceCaptureEnabled({
        NODE_ENV: 'test',
        LOCAL_EMULATOR_MODE: 'false',
        ECHONOTE_INTERNAL_PROVENANCE_CAPTURE_DIR: '/tmp/cap',
      } as any),
      null
    );
    assert.equal(
      isInternalProvenanceCaptureEnabled({
        NODE_ENV: 'test',
        LOCAL_EMULATOR_MODE: 'true',
        ECHONOTE_INTERNAL_PROVENANCE_CAPTURE_DIR: '/tmp/cap',
      } as any),
      '/tmp/cap'
    );
    console.log('PASS 3: Complete evaluated/matching populations, task-project binding & decision verification passed');
  }

  // 4. Backward compatibility across all 6 PPTX/XLSX builders
  {
    const meetingData: MeetingReportData = {
      meetingId: 'rec-compat',
      title: 'Compat Test',
      date: '2026-12-10',
      primaryProjectName: 'Core',
      associatedProjects: [],
      ownerEmail: 'o@acme.com',
      summary: { mainTopic: 'Compat', keyPoints: ['K'], decisions: ['D'], actionItems: ['A'] },
      tasks: [],
      speakers: ['Alice'],
      transcriptExcerptCount: 0,
    };
    meetingData.provenance = buildMeetingReportProvenance({
      data: meetingData,
      authorizedProjectIds: [],
      isTruncated: false,
    });
    assert.ok(Buffer.isBuffer(await generateMeetingExcel(meetingData)));
    assert.ok(Buffer.isBuffer(await generateMeetingPowerPoint(meetingData)));

    const projData: ProjectReportData = {
      projectId: 'p-compat',
      projectName: 'Compat Project',
      reportingDate: '2026-12-10',
      metrics: { totalTasks: 1, completedTasks: 1, inProgressTasks: 0, pendingTasks: 0, overdueTasks: 0, tasksWithoutDeadline: 0, tasksDueNext7Days: 0, blockedTasks: 0 },
      tasks: [{ id: 't1', title: 'T1', assigneeEmail: 'a@acme.com', status: 'completed', priority: 'medium', isOverdue: false, blockingPrerequisitesCount: 0 }],
      meetings: [],
      decisions: [],
      outstandingActionItems: [],
    };
    projData.provenance = buildProjectReportProvenance({ projectData: projData, isTruncated: false });
    assert.ok(Buffer.isBuffer(await generateProjectStatusExcel(projData)));
    assert.ok(Buffer.isBuffer(await generateProjectStatusPowerPoint(projData)));

    const mgmtData: ManagementReviewData = {
      projectId: 'p-compat',
      projectName: 'Compat Mgmt',
      reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
      generatedAt: '2026-12-10T00:00:00Z',
      executiveSummary: ['Bullet 1'],
      metrics: projData.metrics,
      majorMilestones: [],
      keyDecisions: [],
      blockersAndRisks: [],
      overdueCommitments: [],
      sourceMeetings: [],
    };
    mgmtData.provenance = buildManagementReviewProvenance({
      reviewData: mgmtData,
      authorizedProjectIds: ['p-compat'],
      authorizedTasks: projData.tasks,
      isTruncated: false,
    });
    assert.ok(Buffer.isBuffer(await generateManagementReviewExcel(mgmtData)));
    assert.ok(Buffer.isBuffer(await generateManagementReviewPowerPoint(mgmtData)));
    console.log('PASS 4: Backward compatibility across all 6 PPTX/XLSX builders verified');
  }

  console.log('=== ALL WS2 PHASE 5B/5B.1/5B.2 TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
