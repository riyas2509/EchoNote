/**
 * Workstream 2, Phase 5C.1 — Shared Deterministic Intelligence Contracts Tests
 */

import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  parseStrictCalendarDateUtcMs,
  validateReportIntelligencePeriod,
  validateIntelligenceSectionContract,
  type IntelligenceContractValidationOptions,
} from '../lib/reportIntelligenceContracts.ts';
import {
  generateProjectStatusExcel,
  generateProjectStatusPowerPoint,
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
} from '../services/reportService.ts';
import type {
  IntelligenceEvaluationStatus,
  ManagementReviewData,
  ProjectReportData,
  ReportContinuityIntelligenceSection,
  ReportExecutionIntelligenceSection,
  ReportInsightEvidence,
  ReportIntelligencePeriod,
  ReportMetricPopulation,
  StructuredFollowUpAgenda,
} from '../types.ts';

function assertFailsWith(
  res: { valid: boolean; errors: string[] },
  expectedSubstring: string,
  contextMsg?: string
): void {
  assert.equal(res.valid, false, contextMsg || `Expected invalid result containing "${expectedSubstring}"`);
  assert.ok(
    res.errors.some((e) => e.toLowerCase().includes(expectedSubstring.toLowerCase())),
    `Expected error containing "${expectedSubstring}", got: ${JSON.stringify(res.errors)}`
  );
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5C.1: FINAL CONTRACT BOUNDARY TESTS ===');

  const snapshotPeriod: ReportIntelligencePeriod = {
    observationMode: 'current_state_snapshot',
    referenceDate: '2026-12-10',
    timezone: 'UTC',
    historicalComparisonSupported: false,
  };
  const boundedPeriod: ReportIntelligencePeriod = {
    observationMode: 'period_bounded_evaluation',
    referenceDate: '2026-12-10',
    timezone: 'UTC',
    startDate: '2026-11-10',
    endDate: '2026-12-10',
    historicalComparisonSupported: false,
  };
  const basePop: ReportMetricPopulation = {
    sourceProjectIds: ['p1'],
    evaluatedTaskIds: ['t1'],
    matchingTaskIds: [],
    contributingTaskIds: ['t1'],
    taskToProjectMap: { t1: 'p1' },
    snapshotDate: '2026-12-10',
    numerator: 0,
    denominator: 1,
    collectionLimits: { MAX_TASKS_PER_REPORT: 500 },
    isTruncated: false,
  };
  const boundedPop: ReportMetricPopulation = {
    ...basePop,
    reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
  };
  const defaultScopeOpts: IntelligenceContractValidationOptions = {
    authorizedScope: { projectIds: ['p1'], taskIds: ['t1'], recordingIds: ['rec-1'] },
  };

  // 1. Historical comparison & strict reporting-period checks
  {
    assert.ok(parseStrictCalendarDateUtcMs('2026-12-10') !== null);
    assert.equal(parseStrictCalendarDateUtcMs('2026-02-30'), null);
    assert.equal(parseStrictCalendarDateUtcMs('2025-02-29'), null);
    assert.equal(parseStrictCalendarDateUtcMs('2026-12-10T00:00:00Z'), null);

    assert.equal(validateReportIntelligencePeriod(snapshotPeriod).valid, true);
    assert.equal(validateReportIntelligencePeriod(boundedPeriod).valid, true);

    assertFailsWith(
      validateReportIntelligencePeriod({ ...snapshotPeriod, historicalComparisonSupported: true }),
      'historicalComparisonSupported=true is rejected'
    );
    assertFailsWith(
      validateReportIntelligencePeriod(
        { ...boundedPeriod, historicalComparisonSupported: true, historicalComparisonBaselineDates: ['2026-11-10'] },
        { historicalSnapshotsAvailable: true }
      ),
      'historicalComparisonSupported=true is rejected'
    );
    assertFailsWith(
      validateReportIntelligencePeriod({ ...boundedPeriod, historicalComparisonBaselineDates: ['2026-11-10', '2026-11-10'] }),
      'duplicate date'
    );
    assertFailsWith(
      validateReportIntelligencePeriod({ ...boundedPeriod, historicalComparisonBaselineDates: ['2026-12-10'] }),
      'must strictly precede referenceDate'
    );
    console.log('PASS 1: Historical comparison & strict reporting-period checks verified');
  }

  // 2. Authorization scope & Evaluated population invariants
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
        period: snapshotPeriod,
        totalSignals: 0,
        byType: {},
        signals: [],
        evaluatedPopulation: status === 'truncated' ? { ...basePop, isTruncated: true } : basePop,
        limitations:
          status === 'partial' || status === 'insufficient_data' || status === 'unsupported' || status === 'truncated'
            ? [`Disclosed reason for ${status}`]
            : [],
        warnings: [],
        ...(status === 'failed' ? { failureReason: 'Query timeout' } : {}),
      };
      assert.equal(validateIntelligenceSectionContract(sec, defaultScopeOpts).valid, true, `Valid ${status} section should pass`);
    }

    const makeExecWithPop = (popPatch: Partial<ReportMetricPopulation>, useBounded = false): ReportExecutionIntelligenceSection => ({
      status: 'complete',
      period: useBounded ? boundedPeriod : snapshotPeriod,
      totalSignals: 0,
      byType: {},
      signals: [],
      evaluatedPopulation: { ...(useBounded ? boundedPop : basePop), ...popPatch },
      limitations: [],
      warnings: [],
    });

    // Missing authorization scope, missing task/recording scope, invalid scope object & iterables
    assertFailsWith(validateIntelligenceSectionContract(makeExecWithPop({})), 'authorizedScope');
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({}), { authorizedScope: { projectIds: ['p1'] } }),
      'authorizedScope.taskIds was omitted'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({}), { authorizedScope: 'bad' as any }),
      'authorizedScope'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({}), { authorizedScope: { projectIds: 'p1' as any } }),
      'iterable collection'
    );

    // Missing required snapshotDate & reportingPeriod checks
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ snapshotDate: undefined }), defaultScopeOpts),
      'snapshotDate is required for current_state_snapshot'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ snapshotDate: '2026-12-09' }), defaultScopeOpts),
      'must match section referenceDate'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ reportingPeriod: undefined }, true), defaultScopeOpts),
      'reportingPeriod is required for period_bounded_evaluation'
    );

    // Invalid and empty collectionLimits
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ collectionLimits: {} }), defaultScopeOpts),
      'must not be empty'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ collectionLimits: { MAX_TASKS: 0 } }), defaultScopeOpts),
      'positive finite integer'
    );

    // Contradictory population subsets, overlapping excluded populations, incomplete & extra taskToProjectMap
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ matchingTaskIds: ['t-bad'] }), {
        authorizedScope: { projectIds: ['p1'], taskIds: ['t1', 't-bad'] },
      }),
      'not in evaluatedTaskIds'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ excludedTaskIds: ['t1'] }), defaultScopeOpts),
      'overlaps with evaluated/matching'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ taskToProjectMap: undefined }), defaultScopeOpts),
      'taskToProjectMap is required'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(makeExecWithPop({ taskToProjectMap: { t1: 'p1', 't-extra': 'p1' } }), defaultScopeOpts),
      'outside evaluated/excluded populations'
    );
    console.log('PASS 2: Authorization scope & evaluated population invariants verified');
  }

  // 3. Continuity, Evidence ownership, & Agenda validation
  {
    const validEvidence: ReportInsightEvidence[] = [
      {
        insightId: 'ev-cont-1',
        category: 'continuity',
        statement: 'Continuity item 1',
        classification: 'recorded_fact',
        sourcePopulation: {
          sourceProjectIds: ['p1'],
          evaluatedTaskIds: ['t1'],
          matchingTaskIds: ['t1'],
          contributingTaskIds: ['t1'],
          isTruncated: false,
        },
        locators: [{ sourceType: 'task', sourceRecordId: 't1' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
      {
        insightId: 'ev-fake-metric-agg',
        category: 'continuity',
        statement: 'Fake project via metric_aggregation only',
        classification: 'recorded_fact',
        locators: [{ sourceType: 'metric_aggregation', sourceRecordId: 'p1' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
      {
        insightId: 'ev-wrong-cat',
        category: 'transcript_evidence',
        statement: 'Wrong category',
        classification: 'recorded_statement',
        sourcePopulation: {
          sourceProjectIds: ['p1'],
          evaluatedTaskIds: ['t1'],
          matchingTaskIds: ['t1'],
          contributingTaskIds: ['t1'],
          isTruncated: false,
        },
        locators: [{ sourceType: 'task', sourceRecordId: 't1' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
      {
        insightId: 'ev-dup',
        category: 'continuity',
        statement: 'Dup 1',
        classification: 'recorded_fact',
        sourcePopulation: {
          sourceProjectIds: ['p1'],
          evaluatedTaskIds: ['t1'],
          matchingTaskIds: ['t1'],
          contributingTaskIds: ['t1'],
          isTruncated: false,
        },
        locators: [{ sourceType: 'task', sourceRecordId: 't1' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
      {
        insightId: 'ev-dup',
        category: 'continuity',
        statement: 'Dup 2',
        classification: 'recorded_fact',
        sourcePopulation: {
          sourceProjectIds: ['p1'],
          evaluatedTaskIds: ['t1'],
          matchingTaskIds: ['t1'],
          contributingTaskIds: ['t1'],
          isTruncated: false,
        },
        locators: [{ sourceType: 'task', sourceRecordId: 't1' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
    ];

    const validAgenda: StructuredFollowUpAgenda = {
      agendaId: 'ag-1',
      projectId: 'p1',
      targetMeetingId: null,
      followUpDraftId: null,
      referenceDate: '2026-12-10',
      generatedAt: '2026-12-10T00:00:00Z',
      priorMeetingsCount: 1,
      sourceMeetingIds: ['rec-1'],
      categoriesIncluded: ['unresolved_commitments'],
      totalCandidateCount: 1,
      returnedItemCount: 1,
      truncated: false,
      limitations: [],
      items: [
        {
          id: 'item-1',
          category: 'unresolved_commitments',
          priorityTier: 1,
          severity: 'medium',
          priority: 'medium',
          sourceOrigin: 'system_generated',
          title: 'Agenda item',
          discussionObjective: 'Confirm task status',
          evidence: ['Ev'],
          sourceEntityKind: 'task',
          sourceTaskId: 't1',
          sourceDecisionId: null,
          sourceContinuityItemId: null,
          sourceExceptionId: null,
          sourceMeetingIds: ['rec-1'],
          sourceRecordingIds: ['rec-1'],
          relatedRecommendationIds: [],
          relatedRecommendationsMeta: [],
          supportingSignalIds: [],
          supportingRiskIds: [],
          relevantDates: {},
          suggestedDiscussionQuestions: [],
          expectedOutcome: 'status_verification',
          sortRank: 100,
        },
      ],
      manualItems: [
        {
          id: 'manual-1',
          title: 'Manual review item',
          notes: null,
          expectedOutcome: 'decision',
          createdBy: 'user-1',
          createdAt: '2026-12-10T00:00:00Z',
        },
      ],
      renderedText: 'Agenda',
    };

    const opts: IntelligenceContractValidationOptions = {
      authorizedScope: { projectIds: ['p1'], taskIds: ['t1'], recordingIds: ['rec-1'] },
      evidenceItems: validEvidence,
      continuityResolutionIds: ['cr-1'],
      followUpMeetingIds: ['fm-1'],
    };

    // Valid continuity finding without unverified evidence ownership assertion
    const validFinding = {
      itemId: 'cont-1',
      category: 'deferred_topics',
      projectId: 'p1',
      title: 'Unverified topic',
      reason: 'No verified execution link claimed.',
      sourceRecordingIds: ['rec-1'],
      hasVerifiedExecutionLink: false,
    };

    const validCont: ReportContinuityIntelligenceSection = {
      status: 'complete',
      period: boundedPeriod,
      unresolvedItemsCount: 1,
      findings: [validFinding],
      structuredAgendaRef: validAgenda,
      limitations: [],
      warnings: [],
    };
    assert.equal(validateIntelligenceSectionContract(validCont, opts).valid, true);

    // Continuity: hasVerifiedExecutionLink=true MUST remain rejected
    assertFailsWith(
      validateIntelligenceSectionContract(
        {
          ...validCont,
          findings: [
            {
              ...validFinding,
              sourceTaskId: 't1',
              hasVerifiedExecutionLink: true,
              verifiedExecutionLink: {
                linkedTaskId: 't1',
                relationshipType: 'task_source_recording',
                sourceRecordId: 'rec-1',
                projectId: 'p1',
              },
            },
          ],
        },
        opts
      ),
      'hasVerifiedExecutionLink=true'
    );

    // Evidence: caller-asserted project ownership without trusted source resolution -> fail closed
    assertFailsWith(
      validateIntelligenceSectionContract(
        { ...validCont, findings: [{ ...validFinding, evidenceInsightId: 'ev-cont-1' }] },
        opts
      ),
      'trusted server-side source resolver'
    );
    // Missing evidence collection, duplicate evidence IDs, invalid category, fake metric_aggregation
    assertFailsWith(
      validateIntelligenceSectionContract(
        { ...validCont, findings: [{ ...validFinding, evidenceInsightId: 'ev-cont-1' }] },
        { authorizedScope: opts.authorizedScope }
      ),
      'evidenceItems collection is missing'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(
        { ...validCont, findings: [{ ...validFinding, evidenceInsightId: 'ev-dup' }] },
        opts
      ),
      'duplicate evidence items'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(
        { ...validCont, findings: [{ ...validFinding, evidenceInsightId: 'ev-wrong-cat' }] },
        opts
      ),
      'incompatible evidence category'
    );
    assertFailsWith(
      validateIntelligenceSectionContract(
        { ...validCont, findings: [{ ...validFinding, evidenceInsightId: 'ev-fake-metric-agg' }] },
        opts
      ),
      'sourcePopulation.sourceProjectIds'
    );

    // Agenda: duplicate IDs across items & manualItems
    assertFailsWith(
      validateIntelligenceSectionContract(
        {
          ...validCont,
          structuredAgendaRef: {
            ...validAgenda,
            manualItems: [{ id: 'item-1', title: 'Colliding ID' }],
          },
        },
        opts
      ),
      'duplicate item/manual id'
    );
    // Malformed manual agenda item (invalid expectedOutcome & timestamp)
    assertFailsWith(
      validateIntelligenceSectionContract(
        {
          ...validCont,
          structuredAgendaRef: {
            ...validAgenda,
            manualItems: [{ id: 'manual-bad', title: 'Bad manual', expectedOutcome: 'invalid_outcome' as any, createdAt: 'not-a-date' }],
          },
        },
        opts
      ),
      'expectedOutcome'
    );
    // Duplicate IDs in agenda source arrays
    assertFailsWith(
      validateIntelligenceSectionContract(
        {
          ...validCont,
          structuredAgendaRef: { ...validAgenda, sourceMeetingIds: ['rec-1', 'rec-1'] },
        },
        opts
      ),
      'duplicate ID'
    );
    // Test A — Unauthorized agenda task (Phase 5C.1.5)
    assertFailsWith(
      validateIntelligenceSectionContract(
        {
          ...validCont,
          structuredAgendaRef: {
            ...validAgenda,
            items: [{ ...validAgenda.items[0], sourceTaskId: 't-unauthorized' }],
          },
        },
        opts
      ),
      'unauthorized task "t-unauthorized"',
      'Agenda item with unauthorized sourceTaskId must fail'
    );
    // Test B — Missing agenda task scope (Phase 5C.1.5)
    assertFailsWith(
      validateIntelligenceSectionContract(validCont, {
        ...opts,
        authorizedScope: { projectIds: ['p1'], recordingIds: ['rec-1'] },
      }),
      'authorizedScope.taskIds',
      'Agenda item with non-empty sourceTaskId must fail when authorizedScope.taskIds is omitted'
    );
    // Mixed-project agenda/findings
    assertFailsWith(
      validateIntelligenceSectionContract(
        {
          ...validCont,
          unresolvedItemsCount: 2,
          findings: [validFinding, { ...validFinding, itemId: 'cont-2', projectId: 'p-other' }],
        },
        { ...opts, authorizedScope: { projectIds: ['p1', 'p-other'], taskIds: ['t1'], recordingIds: ['rec-1'] } }
      ),
      'mix findings from multiple projects'
    );
    console.log('PASS 3: Continuity, evidence ownership, & agenda invariants verified');
  }

  // 4. Malformed nested runtime inputs
  {
    for (const malformed of [null, undefined, 'string', 42, [], { status: 'complete', period: null, warnings: 'bad' }]) {
      const res = validateIntelligenceSectionContract(malformed as any, defaultScopeOpts);
      assert.equal(res.valid, false);
      assert.ok(res.errors.length > 0);
    }
    console.log('PASS 4: Runtime robustness on malformed nested inputs verified');
  }

  // 5. Existing XLSX & PPTX builder compatibility (structural OOXML check only; does not test intelligence rendering)
  {
    const projData: ProjectReportData = {
      projectId: 'p1',
      projectName: 'Contract Compat Project',
      reportingDate: '2026-12-10',
      metrics: { totalTasks: 1, completedTasks: 1, inProgressTasks: 0, pendingTasks: 0, overdueTasks: 0, tasksWithoutDeadline: 0, tasksDueNext7Days: 0, blockedTasks: 0 },
      tasks: [{ id: 't1', projectId: 'p1', title: 'T1', assigneeEmail: 'a@acme.com', status: 'completed', priority: 'medium', isOverdue: false, blockingPrerequisitesCount: 0 }],
      meetings: [],
      decisions: [],
      outstandingActionItems: [],
      deterministicIntelligence: {
        executionSignals: {
          status: 'complete',
          period: snapshotPeriod,
          totalSignals: 0,
          byType: {},
          signals: [],
          evaluatedPopulation: basePop,
          limitations: [],
          warnings: [],
        },
      },
    };
    const projXlsx = await generateProjectStatusExcel(projData);
    const wbProj = new ExcelJS.Workbook();
    await wbProj.xlsx.load(projXlsx as any);
    assert.ok(wbProj.getWorksheet('Status Summary'));

    const projPptx = await generateProjectStatusPowerPoint(projData);
    const zipProj = await JSZip.loadAsync(projPptx);
    assert.ok(zipProj.file('ppt/slides/slide1.xml'));

    const mgmtData: ManagementReviewData = {
      projectId: 'p1',
      projectName: 'Contract Compat Mgmt',
      reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
      generatedAt: '2026-12-10T00:00:00Z',
      executiveSummary: ['Bullet 1'],
      metrics: projData.metrics,
      majorMilestones: [],
      keyDecisions: [],
      blockersAndRisks: [],
      overdueCommitments: [],
      sourceMeetings: [],
      deterministicIntelligence: projData.deterministicIntelligence,
    };
    const mgmtXlsx = await generateManagementReviewExcel(mgmtData);
    const wbMgmt = new ExcelJS.Workbook();
    await wbMgmt.xlsx.load(mgmtXlsx as any);
    assert.ok(wbMgmt.getWorksheet('Executive Dashboard'));

    const mgmtPptx = await generateManagementReviewPowerPoint(mgmtData);
    const zipMgmt = await JSZip.loadAsync(mgmtPptx);
    assert.ok(zipMgmt.file('ppt/slides/slide1.xml'));
    console.log('PASS 5: Project Status & Management Review XLSX/PPTX OOXML builder compatibility verified');
  }

  console.log('=== ALL WS2 PHASE 5C.1 FINAL CONTRACT BOUNDARY TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
