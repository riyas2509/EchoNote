/**
 * Workstream 2, Phase 5E.1 — XLSX Report Intelligence Presentation Tests
 *
 * Verifies deterministic intelligence, AI synthesis, provenance evidence references,
 * limitations/disclosures, backward compatibility, formula-injection sanitization,
 * and row-height cap handling in generateProjectStatusExcel and generateManagementReviewExcel.
 */

import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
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
  ReportAiSynthesisSection,
  ReportDeterministicIntelligence,
  ReportIntelligencePeriod,
  ReportProvenanceMetadata,
} from '../types.ts';

const PERIOD: ReportIntelligencePeriod = {
  observationMode: 'period_bounded_evaluation',
  referenceDate: '2026-12-10',
  timezone: 'UTC',
  startDate: '2026-11-10',
  endDate: '2026-12-10',
  historicalComparisonSupported: false,
};

function makeBaseProjectReport(overrides: Partial<ProjectReportData> = {}): ProjectReportData {
  return {
    projectId: 'proj-alpha',
    projectName: 'Alpha Core',
    reportingDate: '2026-12-10',
    metrics: {
      totalTasks: 4,
      completedTasks: 1,
      inProgressTasks: 2,
      pendingTasks: 1,
      overdueTasks: 1,
      tasksWithoutDeadline: 0,
      tasksDueNext7Days: 1,
      blockedTasks: 1,
    },
    tasks: [
      {
        id: 't-1',
        projectId: 'proj-alpha',
        title: 'API Cutover',
        assigneeName: 'Alice',
        assigneeEmail: 'alice@example.com',
        status: 'in_progress',
        priority: 'high',
        startDate: '2026-12-01',
        dueDate: '2026-12-05',
        isOverdue: true,
        dependencyStatus: 'blocked',
        blockingPrerequisitesCount: 1,
      },
      {
        id: 't-2',
        projectId: 'proj-alpha',
        title: 'Schema Migration',
        assigneeName: 'Bob',
        assigneeEmail: 'bob@example.com',
        status: 'completed',
        priority: 'medium',
        startDate: '2026-11-20',
        dueDate: '2026-12-01',
        isOverdue: false,
        dependencyStatus: 'ready',
        blockingPrerequisitesCount: 0,
        resolution: { outcome: 'completed' },
      },
    ],
    meetings: [
      {
        id: 'm-1',
        title: 'Weekly Sync',
        date: '2026-12-08',
        summaryTopic: 'Cutover readiness',
        decisionsCount: 1,
        actionItemsCount: 1,
      },
    ],
    decisions: [
      {
        title: 'Freeze non-critical schema changes',
        source: 'Weekly Sync',
        date: '2026-12-08',
        recordingId: 'm-1',
      },
    ],
    outstandingActionItems: [],
    ...overrides,
  };
}

function makeBaseManagementReview(overrides: Partial<ManagementReviewData> = {}): ManagementReviewData {
  return {
    projectName: 'Portfolio Review',
    projectId: 'portfolio',
    reportingPeriod: {
      startDate: '2026-11-10',
      endDate: '2026-12-10',
    },
    generatedAt: '2026-12-10',
    executiveSummary: ['Portfolio execution is active across two workstreams.'],
    metrics: {
      totalTasks: 6,
      completedTasks: 2,
      inProgressTasks: 2,
      pendingTasks: 2,
      overdueTasks: 2,
      tasksWithoutDeadline: 1,
      tasksDueNext7Days: 1,
      blockedTasks: 1,
    },
    majorMilestones: [],
    keyDecisions: [
      {
        decision: 'Prioritize security audit remediation',
        context: 'Executive sync',
        date: '2026-12-07',
      },
    ],
    blockersAndRisks: [
      {
        taskTitle: 'API Cutover',
        severity: 'high',
        blockerReason: 'Awaiting upstream auth token fix',
        owner: 'Alice',
      },
    ],
    overdueCommitments: [
      {
        taskTitle: 'Vendor Sign-off',
        owner: 'Bob',
        dueDate: '2026-12-03',
        daysOverdue: 7,
        priority: 'urgent',
      },
    ],
    sourceMeetings: [{ id: 'm-1', title: 'Exec Sync', date: '2026-12-07' }],
    ...overrides,
  };
}

function makeDeterministicIntelligence(): ReportDeterministicIntelligence {
  return {
    executionSignals: {
      status: 'complete',
      period: PERIOD,
      totalSignals: 2,
      byType: { overdue_task: 1, blocked_dependency: 1 },
      signals: [
        {
          signalId: 'sig-1',
          signalType: 'overdue_task',
          projectId: 'proj-alpha',
          sourceEntityType: 'task',
          sourceTaskId: 't-1',
          title: 'API Cutover Overdue',
          evidence: 'Due date 2026-12-05 passed.',
          detectedAt: '2026-12-10T00:00:00.000Z',
          evidenceInsightId: 'ev-det-1',
        },
        {
          signalId: 'sig-2',
          signalType: 'blocked_dependency',
          projectId: 'proj-beta',
          sourceEntityType: 'task',
          sourceTaskId: 't-9',
          title: 'Billing Webhook Blocked',
          evidence: 'Waiting on upstream gateway task.',
          detectedAt: '2026-12-10T00:00:00.000Z',
          evidenceInsightId: 'ev-fact-1',
        },
      ],
      limitations: ['Snapshot reflects UTC day boundary.'],
      warnings: [],
    },
    riskEvaluation: {
      status: 'complete',
      period: PERIOD,
      totalRisks: 1,
      byType: {
        dependency_bottleneck: 1,
        age_tier_escalation: 0,
        repeated_deadline_slippage: 0,
        progress_drift: 0,
      },
      bySeverity: { low: 0, medium: 0, high: 1, critical: 0 },
      risks: [
        {
          riskId: 'risk-1',
          riskType: 'dependency_bottleneck',
          severity: 'high',
          projectId: 'proj-alpha',
          sourceTaskId: 't-1',
          title: 'Cutover Dependency Bottleneck',
          evidence: 'Blocks 2 downstream tasks.',
          ruleAttribution: 'dependency_bottleneck(downstream=2)',
          signalIds: ['sig-1'],
          supportingTaskIds: ['t-1'],
          detectedAt: '2026-12-10T00:00:00.000Z',
          evidenceInsightId: 'ev-det-1',
        },
      ],
      historicalDataLimitations: ['Historical baseline comparison unavailable.'],
      warnings: ['1 task lacks a start date.'],
    },
    continuity: {
      status: 'complete',
      period: PERIOD,
      unresolvedItemsCount: 1,
      findings: [
        {
          itemId: 'cont-1',
          category: 'unresolved_action_item',
          projectId: 'proj-beta',
          title: 'Confirm SLA threshold with legal',
          reason: 'Carried over across 2 consecutive meetings.',
          sourceRecordingIds: ['m-1'],
          hasVerifiedExecutionLink: true,
          verifiedExecutionLink: {
            linkedTaskId: 't-9',
            relationshipType: 'follow_up_conversion',
            sourceRecordId: 'm-1',
            projectId: 'proj-beta',
          },
          evidenceInsightId: 'ev-stmt-1',
        },
      ],
      limitations: [],
      warnings: [],
    },
  };
}

function makeProvenance(): ReportProvenanceMetadata {
  return {
    reportingContext: {
      reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
      evidenceDate: '2026-12-10',
      isTruncated: false,
      missingCategories: [],
      capabilityLimitations: ['Static template text is excluded from evidence counts.'],
      limitations: ['Only authorized project records were evaluated.'],
    },
    sourceScopes: {
      authorizedProjectIds: ['proj-alpha', 'proj-beta'],
      authorizedRecordingIds: ['m-1'],
      authorizedTaskIds: ['t-1', 't-2', 't-9'],
    },
    evidenceItems: [
      {
        insightId: 'ev-fact-1',
        category: 'task_status',
        statement: 'Task t-9 is marked blocked in Firestore.',
        classification: 'recorded_fact',
        locators: [{ sourceType: 'task', sourceRecordId: 't-9', sourceFieldPath: 'dependencyStatus' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
      {
        insightId: 'ev-stmt-1',
        category: 'meeting_statement',
        statement: 'Legal SLA review was requested in Weekly Sync.',
        classification: 'recorded_statement',
        locators: [{ sourceType: 'transcript_segment', sourceRecordId: 'm-1', segmentIndex: 4, excerpt: 'We need legal SLA confirmation.' }],
        quality: { evidenceStrength: 'medium', dataCompleteness: 'complete' },
      },
      {
        insightId: 'ev-det-1',
        category: 'execution_risk',
        statement: 'API Cutover is overdue and blocks 2 downstream tasks.',
        classification: 'deterministic_finding',
        locators: [{ sourceType: 'risk_evaluation', sourceRecordId: 'risk-1', contributingProjectIds: ['proj-alpha'] }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
        calculationMethod: 'deterministic_dependency_graph_v1',
        limitations: ['Assumes recorded prerequisite links are complete.'],
      },
      {
        insightId: 'ev-ai-prev-1',
        category: 'prior_summary',
        statement: 'Previous summary noted cutover pressure.',
        classification: 'previously_generated_ai_content',
        locators: [{ sourceType: 'recording', sourceRecordId: 'm-1', sourceFieldPath: 'summary.mainTopic' }],
        quality: { evidenceStrength: 'low', dataCompleteness: 'partial', interpretationConfidence: 'low' },
      },
      {
        insightId: 'ev-tpl-1',
        category: 'report_boilerplate',
        statement: 'Standard portfolio review header.',
        classification: 'static_template',
        locators: [{ sourceType: 'metric_aggregation', sourceRecordId: 'tpl-1' }],
        quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
      },
    ],
  };
}

function makeCompleteAiSynthesis(): ReportAiSynthesisSection {
  return {
    status: 'complete',
    period: PERIOD,
    conclusions: [
      {
        conclusionId: 'conc-1',
        category: 'delivery_risk',
        statement: 'API Cutover bottleneck threatens downstream Alpha Core milestones.',
        origin: 'ai_interpretation',
        projectId: 'proj-alpha',
        supportingEvidenceIds: ['ev-det-1', 'ev-fact-1'],
        reportingPeriod: PERIOD,
        evidenceStrength: 'high',
        interpretationConfidence: 'medium',
        limitations: ['Depends on current task prerequisite accuracy.'],
      },
    ],
    recommendations: [
      {
        recommendationId: 'rec-1',
        projectId: 'proj-alpha',
        proposedAction: 'Reassign prerequisite blocker review to senior backend owner.',
        rationale: 'Two downstream tasks are waiting on API Cutover.',
        supportingEvidenceIds: ['ev-det-1'],
        expectedOutcomeHypothesis: 'Unblocks downstream integration testing within 48 hours.',
        priority: 'high',
        priorityJustification: 'High downstream dependency impact.',
        limitations: ['Owner availability not verified in calendar.'],
        requiresHumanApproval: true,
      },
    ],
    limitations: ['AI synthesis is interpretive and bounded to provided evidence.'],
    warnings: [],
  };
}

async function loadWorkbook(buf: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  return wb;
}

async function loadPptxSlides(buf: Buffer): Promise<{ slideCount: number; slideXmls: string[]; slideTexts: string[] }> {
  const zip = await JSZip.loadAsync(buf);
  const slideFiles = Object.keys(zip.files)
    .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/)![1]);
      const nb = Number(b.match(/slide(\d+)\.xml/)![1]);
      return na - nb;
    });

  const slideXmls: string[] = [];
  const slideTexts: string[] = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.file(slideFiles[i])!.async('string');
    assert.ok(xml.includes(`Slide ${i + 1} of ${slideFiles.length}`), `Slide ${i + 1} missing footer page number`);
    assert.ok(xml.includes('EchoNote Executive Reporting'), `Slide ${i + 1} missing footer brand text`);
    slideXmls.push(xml);
    const extracted = Array.from(xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g))
      .map((m) =>
        m[1]
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
      )
      .join(' ');
    slideTexts.push(extracted);
  }
  return { slideCount: slideFiles.length, slideXmls, slideTexts };
}

function sheetText(sheet: ExcelJS.Worksheet): string {
  const parts: string[] = [];
  sheet.eachRow((row) => {
    row.eachCell((cell) => {
      if (cell.value !== null && cell.value !== undefined) {
        if (typeof cell.value === 'object' && 'formula' in cell.value) {
          parts.push(String((cell.value as any).result ?? ''));
        } else {
          parts.push(String(cell.value));
        }
      }
    });
  });
  return parts.join('\n');
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5E.1: XLSX REPORT PRESENTATION TESTS ===');

  // 1. Project Status report with deterministic intelligence & provenance, NO AI synthesis
  {
    const buf = await generateProjectStatusExcel(
      makeBaseProjectReport({
        deterministicIntelligence: makeDeterministicIntelligence(),
        provenance: makeProvenance(),
      })
    );
    const wb = await loadWorkbook(buf);
    const names = wb.worksheets.map((s) => s.name);
    assert.deepEqual(names, [
      'Status Summary',
      'Tasks Register',
      'Meetings & Decisions',
      'Deterministic Intelligence',
      'Evidence References',
      'Limitations & Disclosures',
    ]);
    assert.equal(wb.getWorksheet('AI Conclusions'), undefined);
    assert.equal(wb.getWorksheet('AI Recommendations'), undefined);

    const discText = sheetText(wb.getWorksheet('Limitations & Disclosures')!);
    assert.ok(discText.includes('not_attached'), 'Absent aiSynthesis must be labelled not_attached');
    assert.ok(!discText.toLowerCase().includes('ai synthesis\tevaluation status\tfailed'));
    console.log('✅ 1. Project Status with DI + provenance (no AI) passed.');
  }

  // 2. Project Status report with complete AI synthesis
  {
    const buf = await generateProjectStatusExcel(
      makeBaseProjectReport({
        deterministicIntelligence: makeDeterministicIntelligence(),
        provenance: makeProvenance(),
        aiSynthesis: makeCompleteAiSynthesis(),
      })
    );
    const wb = await loadWorkbook(buf);
    const names = wb.worksheets.map((s) => s.name);
    assert.deepEqual(names, [
      'Status Summary',
      'Tasks Register',
      'Meetings & Decisions',
      'Deterministic Intelligence',
      'AI Conclusions',
      'AI Recommendations',
      'Evidence References',
      'Limitations & Disclosures',
    ]);

    const concText = sheetText(wb.getWorksheet('AI Conclusions')!);
    assert.ok(concText.includes('AI Interpretation (ai_interpretation)'));
    assert.ok(concText.includes('Not a recorded fact or deterministic finding'));
    console.log('✅ 2. Project Status with complete AI synthesis passed.');
  }

  // 3 & 4. Management Review report with DI, AI conclusions, recommendations, and multi-project attribution
  {
    const ai = makeCompleteAiSynthesis();
    ai.conclusions.push({
      conclusionId: 'conc-2',
      category: 'continuity_gap',
      statement: 'Beta billing SLA item has carried over twice.',
      origin: 'ai_interpretation',
      projectId: 'proj-beta',
      supportingEvidenceIds: ['ev-stmt-1'],
      reportingPeriod: PERIOD,
      evidenceStrength: 'medium',
      interpretationConfidence: 'medium',
      limitations: [],
    });

    const buf = await generateManagementReviewExcel(
      makeBaseManagementReview({
        deterministicIntelligence: makeDeterministicIntelligence(),
        provenance: makeProvenance(),
        aiSynthesis: ai,
      })
    );
    const wb = await loadWorkbook(buf);
    const names = wb.worksheets.map((s) => s.name);
    assert.ok(names.includes('Executive Dashboard'));
    assert.ok(names.includes('Risks & Overdue Work'));
    assert.ok(names.includes('Decisions for Management'));
    assert.ok(names.includes('Deterministic Intelligence'));
    assert.ok(names.includes('AI Conclusions'));
    assert.ok(names.includes('AI Recommendations'));
    assert.ok(names.includes('Evidence References'));
    assert.ok(names.includes('Limitations & Disclosures'));

    const diText = sheetText(wb.getWorksheet('Deterministic Intelligence')!);
    assert.ok(diText.includes('proj-alpha'));
    assert.ok(diText.includes('proj-beta'));
    const concText = sheetText(wb.getWorksheet('AI Conclusions')!);
    assert.ok(concText.includes('proj-alpha'));
    assert.ok(concText.includes('proj-beta'));
    console.log('✅ 3 & 4. Management Review with DI, AI, and portfolio project attribution passed.');
  }

  // 5. Failed AI synthesis with safe failure disclosure (and unsafe stack/secret redaction)
  {
    const unsafeFailedAi: ReportAiSynthesisSection = {
      status: 'failed',
      period: PERIOD,
      conclusions: [],
      recommendations: [],
      limitations: ['AI synthesis could not be completed.'],
      warnings: ['Fallback to deterministic intelligence only.'],
      failureReason: 'TypeError: Cannot read properties of undefined at C:\\app\\server.ts:42:10 Bearer sk-secret1234567890abcdef',
    };
    const buf = await generateProjectStatusExcel(
      makeBaseProjectReport({
        deterministicIntelligence: makeDeterministicIntelligence(),
        aiSynthesis: unsafeFailedAi,
      })
    );
    const wb = await loadWorkbook(buf);
    assert.equal(wb.getWorksheet('AI Conclusions'), undefined);
    assert.equal(wb.getWorksheet('AI Recommendations'), undefined);
    const discText = sheetText(wb.getWorksheet('Limitations & Disclosures')!);
    assert.ok(discText.includes('failed'));
    assert.ok(!discText.includes('sk-secret1234567890abcdef'), 'Secrets must not be exposed');
    assert.ok(!discText.includes('server.ts:42:10'), 'Stack/file paths must not be exposed');
    assert.ok(discText.includes('internal processing issue'), 'Safe generic failure message should be shown');

    const safeFailedAi: ReportAiSynthesisSection = {
      ...unsafeFailedAi,
      failureReason: 'AI synthesis timed out before returning a valid response.',
    };
    const buf2 = await generateProjectStatusExcel(makeBaseProjectReport({ aiSynthesis: safeFailedAi }));
    const wb2 = await loadWorkbook(buf2);
    const discText2 = sheetText(wb2.getWorksheet('Limitations & Disclosures')!);
    assert.ok(discText2.includes('AI synthesis timed out before returning a valid response.'));

    // Conservative failure-reason disclosure across unknown plain-language sentences, PII-like values,
    // POSIX/Windows paths, stack traces, tokens, and formula injection
    const unrecognizedFailureInputs: Array<{ input: string; forbiddenSubstring: string }> = [
      {
        input: 'Unexpected upstream evaluation error occurred during report assembly.',
        forbiddenSubstring: 'Unexpected upstream evaluation error',
      },
      {
        input: 'Contact support at 555-867-5309 for assistance.',
        forbiddenSubstring: '555-867-5309',
      },
      {
        input: 'Evaluation failed for customer account acct-994812.',
        forbiddenSubstring: 'acct-994812',
      },
      {
        input: '/var/task/server.ts',
        forbiddenSubstring: '/var/task',
      },
      {
        input: 'Unhandled error in /workspace/app/services/reportService.ts during export',
        forbiddenSubstring: '/workspace/app',
      },
      {
        input: 'C:\\Windows\\Temp\\secret.json',
        forbiddenSubstring: 'C:\\Windows\\Temp',
      },
      {
        input: 'ReferenceError: x is not defined\n    at Object.run (handler.js:12:3)',
        forbiddenSubstring: 'ReferenceError',
      },
      {
        input: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYifQ.sig',
        forbiddenSubstring: 'eyJhbGci',
      },
      {
        input: 'Provider key ghp_1234567890abcdef1234567890abcdef rejected',
        forbiddenSubstring: 'ghp_1234',
      },
      {
        input: '=CMD("calc")',
        forbiddenSubstring: 'CMD("calc")',
      },
      {
        input: '=AI synthesis timed out before returning a valid response.',
        forbiddenSubstring: '=AI synthesis timed out',
      },
    ];
    for (const { input: badReason, forbiddenSubstring } of unrecognizedFailureInputs) {
      const wbBad = await loadWorkbook(
        await generateProjectStatusExcel(
          makeBaseProjectReport({
            aiSynthesis: { ...unsafeFailedAi, failureReason: badReason },
          })
        )
      );
      const discBad = sheetText(wbBad.getWorksheet('Limitations & Disclosures')!);
      assert.ok(
        discBad.includes('Evaluation failed due to an internal processing issue; technical details omitted.'),
        `Unrecognized failure reason must be replaced with generic disclosure: ${badReason}`
      );
      assert.ok(
        !discBad.includes(forbiddenSubstring),
        `Original sensitive/unrecognized content must be absent: ${forbiddenSubstring}`
      );
    }

    // Verify known-safe allowlisted messages remain visible
    const knownSafeMessages = [
      'AI synthesis timed out before completion; deterministic report intelligence remains intact.',
      'AI synthesis was skipped because your AI request quota has been reached.',
      'AI synthesis returned malformed output and could not be validated.',
    ];
    for (const safeMsg of knownSafeMessages) {
      const wbSafe = await loadWorkbook(
        await generateProjectStatusExcel(
          makeBaseProjectReport({
            aiSynthesis: { ...unsafeFailedAi, failureReason: safeMsg },
          })
        )
      );
      assert.ok(
        sheetText(wbSafe.getWorksheet('Limitations & Disclosures')!).includes(safeMsg),
        `Known-safe message should remain visible: ${safeMsg}`
      );
    }
    console.log('✅ 5. Failed AI synthesis with strict allowlist failure disclosure passed.');
  }

  // 6 & 7. Partial/truncated, insufficient_data, unsupported, and independent section failure
  {
    const mixedDi: ReportDeterministicIntelligence = {
      executionSignals: {
        status: 'truncated',
        period: PERIOD,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: 'sig-trunc-1',
            signalType: 'overdue_task',
            projectId: 'proj-alpha',
            sourceEntityType: 'task',
            title: 'Truncated Signal',
            evidence: 'Due date passed.',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: ['Task collection capped at 500 records.'],
        warnings: ['Some tasks were not evaluated due to truncation.'],
      },
      riskEvaluation: {
        status: 'failed',
        period: PERIOD,
        totalRisks: 0,
        byType: {},
        bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
        risks: [],
        historicalDataLimitations: ['Risk engine failed independently.'],
        warnings: ['Risk evaluation unavailable.'],
        failureReason: 'Risk evaluator exceeded memory budget.',
      },
      continuity: {
        status: 'insufficient_data',
        period: PERIOD,
        unresolvedItemsCount: 0,
        findings: [],
        limitations: ['No prior meetings in period.'],
        warnings: [],
      },
    };

    const prov = makeProvenance();
    prov.reportingContext.isTruncated = true;
    prov.reportingContext.missingCategories = ['historical_snapshots'];

    const buf = await generateManagementReviewExcel(
      makeBaseManagementReview({
        deterministicIntelligence: mixedDi,
        provenance: prov,
        limitations: ['Portfolio-level baseline is unsupported for new projects.'],
      })
    );
    const wb = await loadWorkbook(buf);
    const diText = sheetText(wb.getWorksheet('Deterministic Intelligence')!);
    assert.ok(diText.includes('truncated'));
    assert.ok(diText.includes('Truncated Signal'), 'Valid truncated section must not be suppressed by failed risk section');
    assert.ok(diText.includes('failed'));
    assert.ok(diText.includes('insufficient_data'));
    assert.ok(diText.includes('Risk evaluator exceeded memory budget.'));

    const discText = sheetText(wb.getWorksheet('Limitations & Disclosures')!);
    assert.ok(discText.includes('truncated'));
    assert.ok(discText.includes('historical_snapshots'));
    assert.ok(discText.includes('Portfolio-level baseline is unsupported for new projects.'));

    // Also test unsupported status explicitly
    const unsupportedDi: ReportDeterministicIntelligence = {
      riskEvaluation: {
        status: 'unsupported',
        period: PERIOD,
        totalRisks: 0,
        byType: {},
        bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
        risks: [],
        historicalDataLimitations: ['Historical trend comparison is unsupported.'],
        warnings: [],
      },
    };
    const wbUnsupported = await loadWorkbook(
      await generateProjectStatusExcel(makeBaseProjectReport({ deterministicIntelligence: unsupportedDi }))
    );
    const unsupText = sheetText(wbUnsupported.getWorksheet('Deterministic Intelligence')!);
    assert.ok(unsupText.includes('unsupported'));
    assert.ok(!unsupText.toLowerCase().includes('healthy'));
    console.log('✅ 6 & 7. Partial/truncated, insufficient_data, unsupported, and independent section failure passed.');
  }

  // 8. Recommendations explicitly requiring human approval
  {
    const buf = await generateProjectStatusExcel(
      makeBaseProjectReport({
        provenance: makeProvenance(),
        aiSynthesis: makeCompleteAiSynthesis(),
      })
    );
    const wb = await loadWorkbook(buf);
    const recSheet = wb.getWorksheet('AI Recommendations')!;
    const approvalCell = String(recSheet.getRow(2).getCell(10).value);
    assert.ok(approvalCell.includes('REQUIRES HUMAN APPROVAL'));
    assert.ok(approvalCell.includes('not approved or applied'));
    console.log('✅ 8. Recommendations explicitly require human approval passed.');
  }

  // 9 & 10. Evidence ID resolution and unresolved evidence reference disclosure
  {
    const ai = makeCompleteAiSynthesis();
    ai.conclusions[0].supportingEvidenceIds = ['ev-fact-1', 'ev-missing-999'];
    ai.recommendations[0].supportingEvidenceIds = ['ev-det-1', 'ev-missing-888'];

    const buf = await generateProjectStatusExcel(
      makeBaseProjectReport({
        provenance: makeProvenance(),
        aiSynthesis: ai,
      })
    );
    const wb = await loadWorkbook(buf);
    const concText = sheetText(wb.getWorksheet('AI Conclusions')!);
    assert.ok(concText.includes('ev-fact-1 [recorded_fact: task_status]'));
    assert.ok(concText.includes('ev-missing-999 [UNRESOLVED REFERENCE]'));

    const evText = sheetText(wb.getWorksheet('Evidence References')!);
    assert.ok(evText.includes('Recorded Fact (recorded_fact)'));
    assert.ok(evText.includes('Recorded Statement (recorded_statement)'));
    assert.ok(evText.includes('Deterministic Finding (deterministic_finding)'));
    assert.ok(evText.includes('Previously Generated AI Content (previously_generated_ai_content)'));
    assert.ok(evText.includes('Static Template (static_template)'));
    assert.ok(evText.includes('Unresolved Evidence Reference'));
    assert.ok(evText.includes('ev-missing-999'));
    assert.ok(evText.includes('ev-missing-888'));
    console.log('✅ 9 & 10. Evidence ID resolution & unresolved reference disclosure passed.');
  }

  // 11. Formula-injection strings in newly rendered fields are sanitized
  {
    const evilDi: ReportDeterministicIntelligence = {
      executionSignals: {
        status: 'complete',
        period: PERIOD,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: '=SIG_ID()',
            signalType: 'overdue_task',
            projectId: '+PROJ',
            sourceEntityType: 'task',
            title: '-EVIL_TITLE()',
            evidence: '@HYPERLINK("http://evil.test")',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: ['\t=LIM_INJECT()'],
        warnings: ['\r=WARN_INJECT()'],
      },
    };
    const evilAi: ReportAiSynthesisSection = {
      status: 'complete',
      period: PERIOD,
      conclusions: [
        {
          conclusionId: '=C1',
          category: '+CAT',
          statement: '@SUM(A1:A10)',
          origin: 'ai_interpretation',
          projectId: '-P1',
          supportingEvidenceIds: [],
          reportingPeriod: PERIOD,
          evidenceStrength: 'medium',
          interpretationConfidence: 'low',
          limitations: ['=LIM'],
        },
      ],
      recommendations: [
        {
          recommendationId: '=R1',
          projectId: '+P1',
          proposedAction: '=CMD("calc")',
          rationale: '-2+5',
          supportingEvidenceIds: [],
          expectedOutcomeHypothesis: '@OUTCOME',
          priority: 'high',
          priorityJustification: '\t=JUST',
          limitations: [],
          requiresHumanApproval: true,
        },
      ],
      limitations: [],
      warnings: [],
    };
    const wb = await loadWorkbook(
      await generateProjectStatusExcel(
        makeBaseProjectReport({
          deterministicIntelligence: evilDi,
          aiSynthesis: evilAi,
        })
      )
    );
    const diRow = wb.getWorksheet('Deterministic Intelligence')!.getRow(2);
    assert.equal(diRow.getCell(4).value, "'=SIG_ID()");
    assert.equal(diRow.getCell(5).value, "'+PROJ");
    assert.equal(diRow.getCell(7).value, "'-EVIL_TITLE()");
    assert.ok(String(diRow.getCell(8).value).startsWith("'@HYPERLINK"));

    const concRow = wb.getWorksheet('AI Conclusions')!.getRow(2);
    assert.equal(concRow.getCell(1).value, "'=C1");
    assert.equal(concRow.getCell(5).value, "'@SUM(A1:A10)");

    const recRow = wb.getWorksheet('AI Recommendations')!.getRow(2);
    assert.equal(recRow.getCell(3).value, "'=CMD(\"calc\")");
    assert.equal(recRow.getCell(4).value, "'-2+5");

    // Verify reporting-period sanitization (including branch where startDate and endDate are absent)
    const evilPeriodNoWindow: ReportIntelligencePeriod = {
      observationMode: '=OBS_INJECT()' as any,
      referenceDate: '+2026-12-10',
      timezone: '-UTC' as any,
      historicalComparisonSupported: false,
    };
    const wbPeriod = await loadWorkbook(
      await generateProjectStatusExcel(
        makeBaseProjectReport({
          deterministicIntelligence: {
            executionSignals: {
              status: 'complete',
              period: evilPeriodNoWindow,
              totalSignals: 0,
              byType: {},
              signals: [],
              limitations: [],
              warnings: [],
            },
          },
        })
      )
    );
    const periodCellVal = String(wbPeriod.getWorksheet('Deterministic Intelligence')!.getRow(2).getCell(9).value);
    assert.equal(periodCellVal, "'=OBS_INJECT() | ref: +2026-12-10 (-UTC)");

    // Verify ordinary valid period formatting without window is preserved
    const validPeriodNoWindow: ReportIntelligencePeriod = {
      observationMode: 'current_state_snapshot',
      referenceDate: '2026-12-10',
      timezone: 'UTC',
      historicalComparisonSupported: false,
    };
    const wbValidPeriod = await loadWorkbook(
      await generateProjectStatusExcel(
        makeBaseProjectReport({
          deterministicIntelligence: {
            executionSignals: {
              status: 'complete',
              period: validPeriodNoWindow,
              totalSignals: 0,
              byType: {},
              signals: [],
              limitations: [],
              warnings: [],
            },
          },
        })
      )
    );
    const validPeriodCellVal = String(
      wbValidPeriod.getWorksheet('Deterministic Intelligence')!.getRow(2).getCell(9).value
    );
    assert.equal(validPeriodCellVal, 'current_state_snapshot | ref: 2026-12-10 (UTC)');
    console.log('✅ 11. Formula-injection sanitization on all newly rendered fields & reporting periods passed.');
  }

  // 12. Long text and row-height cap notices
  {
    const longStatement = 'Long AI analysis sentence. '.repeat(120);
    const ai = makeCompleteAiSynthesis();
    ai.conclusions[0].statement = longStatement;

    const wb = await loadWorkbook(
      await generateProjectStatusExcel(
        makeBaseProjectReport({
          provenance: makeProvenance(),
          aiSynthesis: ai,
        })
      )
    );
    const concSheet = wb.getWorksheet('AI Conclusions')!;
    assert.equal(concSheet.getRow(2).getCell(5).value, longStatement);
    assert.ok((concSheet.getRow(2).height || 0) <= 240, 'Row height must be capped at 240pt');
    const concText = sheetText(concSheet);
    assert.ok(concText.includes('Display Notice'));
    assert.ok(concText.includes('exceed the 240pt spreadsheet row-height display cap; full cell values are preserved.'));
    console.log('✅ 12. Long text preservation and row-height cap notice passed.');
  }

  // 13. Missing optional intelligence fields preserve existing export behavior
  {
    const projWb = await loadWorkbook(await generateProjectStatusExcel(makeBaseProjectReport()));
    assert.deepEqual(projWb.worksheets.map((s) => s.name), [
      'Status Summary',
      'Tasks Register',
      'Meetings & Decisions',
    ]);
    const summarySheet = projWb.getWorksheet('Status Summary')!;
    assert.equal((summarySheet.getRow(4).getCell(2).value as any).formula, "COUNTA('Tasks Register'!A2:A3)");

    const mgmtWb = await loadWorkbook(await generateManagementReviewExcel(makeBaseManagementReview()));
    assert.deepEqual(mgmtWb.worksheets.map((s) => s.name), [
      'Executive Dashboard',
      'Risks & Overdue Work',
      'Decisions for Management',
    ]);
    console.log('✅ 13. Backward compatibility when optional intelligence fields are absent passed.');
  }

  // 14. Existing meeting Excel output remains unchanged
  {
    const meeting: MeetingReportData = {
      meetingId: 'm-1',
      title: 'Weekly Sync',
      date: '2026-12-08',
      primaryProjectName: 'Alpha Core',
      associatedProjects: ['Alpha Core'],
      ownerEmail: 'alice@example.com',
      summary: {
        mainTopic: 'Cutover',
        keyPoints: ['Point 1'],
        decisions: ['Decision 1'],
        actionItems: ['Action 1'],
      },
      tasks: [],
      speakers: ['Alice'],
      transcriptExcerptCount: 0,
      provenance: makeProvenance(),
    };
    const mtgWb = await loadWorkbook(await generateMeetingExcel(meeting));
    assert.deepEqual(mtgWb.worksheets.map((s) => s.name), [
      'Meeting Overview',
      'Decisions & Action Items',
    ]);
    console.log('✅ 14. Existing meeting Excel output remains unchanged.');
  }

  console.log('=== ALL WS2 PHASE 5E.1 TESTS PASSED ===');

  console.log('\n=== RUNNING WS2 PHASE 5E.2: POWERPOINT REPORT PRESENTATION TESTS ===');

  // P1. Project Status PowerPoint with deterministic intelligence only
  {
    const ppt = await loadPptxSlides(
      await generateProjectStatusPowerPoint(
        makeBaseProjectReport({
          deterministicIntelligence: makeDeterministicIntelligence(),
          provenance: makeProvenance(),
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('Intelligence & Evidence Overview'));
    assert.ok(allText.includes('Deterministic Intelligence Findings'));
    assert.ok(allText.includes('API Cutover Overdue'));
    assert.ok(allText.includes('Evidence References'));
    assert.ok(allText.includes('Limitations & Disclosures'));
    assert.ok(!allText.includes('AI Conclusions'));
    assert.ok(!allText.includes('Proposed AI Recommendations'));
    assert.ok(allText.includes('Not attached (AI synthesis disabled or unavailable'));
    console.log('✅ P1. Project Status PPTX with deterministic intelligence only passed.');
  }

  // P2. Management Review PowerPoint with deterministic intelligence only
  {
    const ppt = await loadPptxSlides(
      await generateManagementReviewPowerPoint(
        makeBaseManagementReview({
          deterministicIntelligence: makeDeterministicIntelligence(),
          provenance: makeProvenance(),
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('Intelligence & Evidence Overview'));
    assert.ok(allText.includes('Deterministic Intelligence Findings'));
    assert.ok(allText.includes('Evidence References'));
    assert.ok(allText.includes('Limitations & Disclosures'));
    assert.ok(!allText.includes('AI Conclusions'));
    assert.ok(!allText.includes('Proposed AI Recommendations'));
    console.log('✅ P2. Management Review PPTX with deterministic intelligence only passed.');
  }

  // P3. Project Status PPTX with complete AI conclusions and recommendations
  {
    const ppt = await loadPptxSlides(
      await generateProjectStatusPowerPoint(
        makeBaseProjectReport({
          deterministicIntelligence: makeDeterministicIntelligence(),
          provenance: makeProvenance(),
          aiSynthesis: makeCompleteAiSynthesis(),
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('AI Conclusions'));
    assert.ok(allText.includes('AI INTERPRETATION — Advisory synthesis; NOT recorded facts or deterministic findings'));
    assert.ok(allText.includes('API Cutover bottleneck threatens downstream Alpha Core milestones.'));
    assert.ok(allText.includes('Proposed AI Recommendations'));
    assert.ok(allText.includes('REQUIRES HUMAN APPROVAL — Advisory AI recommendation; not approved or applied.'));
    console.log('✅ P3. Project Status PPTX with complete AI conclusions & recommendations passed.');
  }

  // P4. Management Review PPTX with portfolio attribution across multiple projects
  {
    const ai = makeCompleteAiSynthesis();
    ai.conclusions.push({
      conclusionId: 'conc-2',
      category: 'continuity_gap',
      statement: 'Beta billing SLA item has carried over twice.',
      origin: 'ai_interpretation',
      projectId: 'proj-beta',
      supportingEvidenceIds: ['ev-stmt-1'],
      reportingPeriod: PERIOD,
      evidenceStrength: 'medium',
      interpretationConfidence: 'medium',
      limitations: [],
    });
    const ppt = await loadPptxSlides(
      await generateManagementReviewPowerPoint(
        makeBaseManagementReview({
          deterministicIntelligence: makeDeterministicIntelligence(),
          provenance: makeProvenance(),
          aiSynthesis: ai,
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('proj-alpha'));
    assert.ok(allText.includes('proj-beta'));
    console.log('✅ P4. Management Review PPTX with portfolio attribution across projects passed.');
  }

  // P5 & P11. Failed AI synthesis with deterministic intelligence preserved & unsafe failure reasons redacted
  {
    const failedAiInputs = [
      '/var/task/server.ts',
      'C:\\Windows\\Temp\\secret.json',
      'TypeError: Cannot read properties of undefined\n at Object.run (index.ts:10:2)',
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig',
      'Unexpected upstream evaluation error occurred during report assembly.',
    ];
    for (const badReason of failedAiInputs) {
      const ppt = await loadPptxSlides(
        await generateProjectStatusPowerPoint(
          makeBaseProjectReport({
            deterministicIntelligence: makeDeterministicIntelligence(),
            aiSynthesis: {
              status: 'failed',
              period: PERIOD,
              conclusions: [],
              recommendations: [],
              limitations: ['AI synthesis failed.'],
              warnings: ['Deterministic intelligence preserved.'],
              failureReason: badReason,
            },
          })
        )
      );
      const allText = ppt.slideTexts.join('\n');
      assert.ok(allText.includes('API Cutover Overdue'), 'Deterministic intelligence must be preserved when AI fails');
      assert.ok(allText.includes('AI Synthesis (failed): Evaluation failed due to an internal processing issue; technical details omitted.'));
      assert.ok(!allText.includes(badReason));
    }
    const pptSafe = await loadPptxSlides(
      await generateProjectStatusPowerPoint(
        makeBaseProjectReport({
          aiSynthesis: {
            status: 'failed',
            period: PERIOD,
            conclusions: [],
            recommendations: [],
            limitations: [],
            warnings: [],
            failureReason: 'AI synthesis timed out before returning a valid response.',
          },
        })
      )
    );
    assert.ok(pptSafe.slideTexts.join('\n').includes('AI synthesis timed out before returning a valid response.'));
    console.log('✅ P5 & P11. Failed AI synthesis preserves DI and redacts unsafe failure reasons passed.');
  }

  // P6 & P10. Partial, truncated, insufficient_data, unsupported, failed statuses + limitations & warnings
  {
    const mixedDi: ReportDeterministicIntelligence = {
      executionSignals: {
        status: 'truncated',
        period: PERIOD,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: 'sig-t1',
            signalType: 'overdue_task',
            projectId: 'proj-alpha',
            sourceEntityType: 'task',
            title: 'Truncated Signal',
            evidence: 'Due date passed.',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: ['Task collection capped at 500 records.'],
        warnings: ['Truncation warning: omitted tasks not evaluated.'],
      },
      riskEvaluation: {
        status: 'unsupported',
        period: PERIOD,
        totalRisks: 0,
        byType: {},
        bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
        risks: [],
        historicalDataLimitations: ['Historical trend comparison is unsupported.'],
        warnings: [],
      },
      continuity: {
        status: 'insufficient_data',
        period: PERIOD,
        unresolvedItemsCount: 0,
        findings: [],
        limitations: ['No prior meetings in period.'],
        warnings: ['Continuity data insufficient.'],
      },
    };
    const prov = makeProvenance();
    prov.reportingContext.isTruncated = true;
    prov.reportingContext.missingCategories = ['historical_snapshots'];

    const ppt = await loadPptxSlides(
      await generateManagementReviewPowerPoint(
        makeBaseManagementReview({
          deterministicIntelligence: mixedDi,
          provenance: prov,
          limitations: ['Management review baseline limitation.'],
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('truncated'));
    assert.ok(allText.includes('unsupported'));
    assert.ok(allText.includes('insufficient_data'));
    assert.ok(allText.includes('Task collection capped at 500 records.'));
    assert.ok(allText.includes('Truncation warning: omitted tasks not evaluated.'));
    assert.ok(allText.includes('Management review baseline limitation.'));
    console.log('✅ P6 & P10. Partial/truncated/insufficient_data/unsupported statuses & limitations/warnings passed.');
  }

  // P7, P8, P9. Human approval marker, evidence resolution, and unresolved evidence disclosure
  {
    const ai = makeCompleteAiSynthesis();
    ai.conclusions[0].supportingEvidenceIds = ['ev-fact-1', 'ev-missing-ppt-1'];
    ai.recommendations[0].supportingEvidenceIds = ['ev-det-1', 'ev-missing-ppt-2'];

    const ppt = await loadPptxSlides(
      await generateProjectStatusPowerPoint(
        makeBaseProjectReport({
          provenance: makeProvenance(),
          aiSynthesis: ai,
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('REQUIRES HUMAN APPROVAL — Advisory AI recommendation; not approved or applied.'));
    assert.ok(allText.includes('ev-fact-1 [recorded_fact: task_status]'));
    assert.ok(allText.includes('ev-missing-ppt-1 [UNRESOLVED REFERENCE]'));
    assert.ok(allText.includes('Unresolved Evidence Reference'));
    assert.ok(allText.includes('ev-missing-ppt-2'));
    console.log('✅ P7, P8 & P9. Human approval marker, evidence resolution, and unresolved disclosure passed.');
  }

  // P12. Formula/injection-like strings safely rendered in PPTX
  {
    const ppt = await loadPptxSlides(
      await generateProjectStatusPowerPoint(
        makeBaseProjectReport({
          deterministicIntelligence: {
            executionSignals: {
              status: 'complete',
              period: PERIOD,
              totalSignals: 1,
              byType: { overdue_task: 1 },
              signals: [
                {
                  signalId: 'sig-evil',
                  signalType: 'overdue_task',
                  projectId: '+PROJ',
                  sourceEntityType: 'task',
                  title: '=EVIL_PPT_TITLE()',
                  evidence: '@HYPERLINK("http://evil.test")',
                  detectedAt: '2026-12-10T00:00:00.000Z',
                },
              ],
              limitations: [],
              warnings: [],
            },
          },
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes("'=EVIL_PPT_TITLE(): @HYPERLINK"));
    assert.ok(allText.includes("'+PROJ"));
    console.log('✅ P12. Formula/injection-like strings safely rendered in PPTX passed.');
  }

  // P13. Long content paginated or abbreviated with explicit disclosure
  {
    const longStatement = 'Long AI conclusion analysis sentence. '.repeat(25);
    const ai = makeCompleteAiSynthesis();
    ai.conclusions[0].statement = longStatement;
    ai.conclusions.push(
      { ...ai.conclusions[0], conclusionId: 'conc-2', statement: 'Second conclusion.' },
      { ...ai.conclusions[0], conclusionId: 'conc-3', statement: 'Third conclusion on page 2.' }
    );
    const ppt = await loadPptxSlides(
      await generateProjectStatusPowerPoint(
        makeBaseProjectReport({
          provenance: makeProvenance(),
          aiSynthesis: ai,
        })
      )
    );
    const allText = ppt.slideTexts.join('\n');
    assert.ok(allText.includes('AI Conclusions (1/2)'));
    assert.ok(allText.includes('AI Conclusions (2/2)'));
    assert.ok(allText.includes('Third conclusion on page 2.'));
    assert.ok(
      allText.includes('Abbreviated Presentation Notice: This PowerPoint presentation contains abbreviated text for slide layout readability. The XLSX export provides the full-detail version.')
    );
    console.log('✅ P13. Long content paginated & abbreviated with explicit XLSX disclosure passed.');
  }

  // P14 & P15. Reports without intelligence data remain backward compatible & Meeting PPTX unchanged
  {
    const projPpt = await loadPptxSlides(await generateProjectStatusPowerPoint(makeBaseProjectReport()));
    const projAll = projPpt.slideTexts.join('\n');
    assert.ok(!projAll.includes('Intelligence & Evidence Overview'));
    assert.ok(!projAll.includes('AI Conclusions'));

    const mgmtPpt = await loadPptxSlides(await generateManagementReviewPowerPoint(makeBaseManagementReview()));
    const mgmtAll = mgmtPpt.slideTexts.join('\n');
    assert.ok(!mgmtAll.includes('Intelligence & Evidence Overview'));

    const mtgPpt = await loadPptxSlides(
      await generateMeetingPowerPoint({
        meetingId: 'm-1',
        title: 'Weekly Sync',
        date: '2026-12-08',
        primaryProjectName: 'Alpha Core',
        associatedProjects: ['Alpha Core'],
        ownerEmail: 'alice@example.com',
        summary: {
          mainTopic: 'Cutover',
          keyPoints: ['Point 1'],
          decisions: ['Decision 1'],
          actionItems: ['Action 1'],
        },
        tasks: [],
        speakers: ['Alice'],
        transcriptExcerptCount: 0,
        provenance: makeProvenance(),
      })
    );
    assert.equal(mtgPpt.slideCount, 4);
    assert.ok(!mtgPpt.slideTexts.join('\n').includes('Intelligence & Evidence Overview'));
    console.log('✅ P14 & P15. Backward compatibility without intelligence & Meeting PPTX unchanged passed.');
  }

  // P16. Targeted abbreviated-content disclosure causal regression tests
  {
    const ABBREV_NOTICE =
      'Abbreviated Presentation Notice: This PowerPoint presentation contains abbreviated text for slide layout readability. The XLSX export provides the full-detail version.';

    const makeCleanProvenance = (): ReportProvenanceMetadata => ({
      reportingContext: {
        reportingPeriod: { startDate: '2026-11-10', endDate: '2026-12-10' },
        evidenceDate: '2026-12-10',
        isTruncated: false,
        missingCategories: [],
        capabilityLimitations: ['Short capability note.'],
        limitations: ['Short provenance note.'],
      },
      sourceScopes: {
        authorizedProjectIds: ['proj-alpha'],
        authorizedRecordingIds: ['m-1'],
        authorizedTaskIds: ['t-1'],
      },
      evidenceItems: [
        {
          insightId: 'ev-clean-1',
          category: 'task_status',
          statement: 'Task t-1 is in progress.',
          classification: 'recorded_fact',
          locators: [{ sourceType: 'task', sourceRecordId: 't-1' }],
          quality: { evidenceStrength: 'high', dataCompleteness: 'complete' },
        },
      ],
    });

    const makeCleanDI = (): ReportDeterministicIntelligence => ({
      executionSignals: {
        status: 'complete',
        period: PERIOD,
        totalSignals: 1,
        byType: { overdue_task: 1 },
        signals: [
          {
            signalId: 'sig-clean-1',
            signalType: 'overdue_task',
            projectId: 'proj-alpha',
            sourceEntityType: 'task',
            title: 'Short Title',
            evidence: 'Short evidence.',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: ['Short deterministic limitation.'],
        warnings: ['Short deterministic warning.'],
      },
    });

    const makeCleanAI = (): ReportAiSynthesisSection => ({
      status: 'complete',
      period: PERIOD,
      conclusions: [],
      recommendations: [],
      limitations: ['Short AI limitation.'],
      warnings: ['Short AI warning.'],
    });

    const assertCausalAbbreviation = async (
      label: string,
      buildBaseline: () => Promise<Buffer>,
      buildMutated: () => Promise<Buffer>,
      expectedAbbrevPrefix: string
    ) => {
      const basePpt = await loadPptxSlides(await buildBaseline());
      const baseAll = basePpt.slideTexts.join('\n');
      assert.ok(!baseAll.includes(ABBREV_NOTICE), `${label}: baseline must NOT contain abbreviated notice`);

      const mutPpt = await loadPptxSlides(await buildMutated());
      const mutAll = mutPpt.slideTexts.join('\n');
      const finalSlide = mutPpt.slideTexts[mutPpt.slideTexts.length - 1];
      assert.ok(
        mutAll.includes(`${expectedAbbrevPrefix}`) && mutAll.includes('…'),
        `${label}: mutated target field must be abbreviated with ellipsis`
      );
      assert.ok(
        finalSlide.includes(ABBREV_NOTICE),
        `${label}: final Limitations & Disclosures slide must contain abbreviated notice`
      );
    };

    const longSuffix = 'Detailed explanation repeated to exceed the two hundred character limit. '.repeat(4);

    // 1. Provenance capability limitation
    await assertCausalAbbreviation(
      'Provenance capability limitation',
      () => generateProjectStatusPowerPoint(makeBaseProjectReport({ provenance: makeCleanProvenance() })),
      () => {
        const prov = makeCleanProvenance();
        prov.reportingContext.capabilityLimitations = [`CapLimMarker ${longSuffix}`];
        return generateProjectStatusPowerPoint(makeBaseProjectReport({ provenance: prov }));
      },
      'CapLimMarker'
    );

    // 2. Provenance limitation
    await assertCausalAbbreviation(
      'Provenance limitation',
      () => generateProjectStatusPowerPoint(makeBaseProjectReport({ provenance: makeCleanProvenance() })),
      () => {
        const prov = makeCleanProvenance();
        prov.reportingContext.limitations = [`ProvLimMarker ${longSuffix}`];
        return generateProjectStatusPowerPoint(makeBaseProjectReport({ provenance: prov }));
      },
      'ProvLimMarker'
    );

    // 3. Deterministic warning
    await assertCausalAbbreviation(
      'Deterministic warning',
      () => generateProjectStatusPowerPoint(makeBaseProjectReport({ deterministicIntelligence: makeCleanDI() })),
      () => {
        const di = makeCleanDI();
        di.executionSignals!.warnings = [`DetWarnMarker ${longSuffix}`];
        return generateProjectStatusPowerPoint(makeBaseProjectReport({ deterministicIntelligence: di }));
      },
      'DetWarnMarker'
    );

    // 4. Deterministic limitation
    await assertCausalAbbreviation(
      'Deterministic limitation',
      () => generateProjectStatusPowerPoint(makeBaseProjectReport({ deterministicIntelligence: makeCleanDI() })),
      () => {
        const di = makeCleanDI();
        di.executionSignals!.limitations = [`DetLimMarker ${longSuffix}`];
        return generateProjectStatusPowerPoint(makeBaseProjectReport({ deterministicIntelligence: di }));
      },
      'DetLimMarker'
    );

    // 5. AI limitation
    await assertCausalAbbreviation(
      'AI limitation',
      () => generateProjectStatusPowerPoint(makeBaseProjectReport({ aiSynthesis: makeCleanAI() })),
      () => {
        const ai = makeCleanAI();
        ai.limitations = [`AiLimMarker ${longSuffix}`];
        return generateProjectStatusPowerPoint(makeBaseProjectReport({ aiSynthesis: ai }));
      },
      'AiLimMarker'
    );

    // 6. AI warning
    await assertCausalAbbreviation(
      'AI warning',
      () => generateProjectStatusPowerPoint(makeBaseProjectReport({ aiSynthesis: makeCleanAI() })),
      () => {
        const ai = makeCleanAI();
        ai.warnings = [`AiWarnMarker ${longSuffix}`];
        return generateProjectStatusPowerPoint(makeBaseProjectReport({ aiSynthesis: ai }));
      },
      'AiWarnMarker'
    );

    // 7. Management-review limitation
    await assertCausalAbbreviation(
      'Management-review limitation',
      () =>
        generateManagementReviewPowerPoint(
          makeBaseManagementReview({
            limitations: ['Short management limitation.'],
          })
        ),
      () =>
        generateManagementReviewPowerPoint(
          makeBaseManagementReview({
            limitations: [`MgmtLimMarker ${longSuffix}`],
          })
        ),
      'MgmtLimMarker'
    );

    // 8. Isolated evidence-locator excerpt abbreviation
    {
      const makeLocatorProv = (excerpt: string): ReportProvenanceMetadata => {
        const prov = makeCleanProvenance();
        prov.evidenceItems[0].locators = [
          {
            sourceType: 'transcript_segment',
            sourceRecordId: 'm-1',
            excerpt,
          },
        ];
        return prov;
      };

      const basePpt = await loadPptxSlides(
        await generateProjectStatusPowerPoint(
          makeBaseProjectReport({ provenance: makeLocatorProv('Short locator excerpt.') })
        )
      );
      assert.ok(
        !basePpt.slideTexts.join('\n').includes(ABBREV_NOTICE),
        'Evidence-locator baseline must NOT contain abbreviated notice'
      );

      const longExcerpt = `LocatorExcerptMarker ${'x'.repeat(95)}`;
      const mutPpt = await loadPptxSlides(
        await generateProjectStatusPowerPoint(
          makeBaseProjectReport({ provenance: makeLocatorProv(longExcerpt) })
        )
      );
      const mutAll = mutPpt.slideTexts.join('\n');
      const finalSlide = mutPpt.slideTexts[mutPpt.slideTexts.length - 1];
      assert.ok(
        mutAll.includes('LocatorExcerptMarker') && (mutAll.includes('...') || mutAll.includes('…')),
        'Mutated evidence-locator excerpt must be abbreviated'
      );
      assert.ok(
        finalSlide.includes(ABBREV_NOTICE),
        'Final Limitations & Disclosures slide must contain abbreviated notice when locator excerpt is truncated'
      );
    }

    // 8. Multi-page Limitations & Disclosures slide check (notice remains on final Limitations & Disclosures slide)
    {
      const prov = makeCleanProvenance();
      prov.reportingContext.capabilityLimitations = ['Cap lim 1', 'Cap lim 2', 'Cap lim 3'];
      prov.reportingContext.limitations = ['Prov lim 1', 'Prov lim 2', 'Prov lim 3'];
      const ppt = await loadPptxSlides(
        await generateManagementReviewPowerPoint(
          makeBaseManagementReview({
            provenance: prov,
            limitations: ['Mgmt lim 1', 'Mgmt lim 2', `MultiPageMgmtMarker ${longSuffix}`],
          })
        )
      );
      const disclosureSlides = ppt.slideTexts.filter((t) => t.includes('Limitations & Disclosures'));
      assert.ok(disclosureSlides.length >= 2, 'Expected multiple Limitations & Disclosures slides');
      const finalDisclosureSlide = disclosureSlides[disclosureSlides.length - 1];
      assert.ok(
        finalDisclosureSlide.includes(ABBREV_NOTICE),
        'Final Limitations & Disclosures slide must contain abbreviated notice even when paginated across multiple slides'
      );
    }

    console.log('✅ P16. Targeted causal abbreviated-content disclosure regression tests passed.');
  }

  console.log('=== ALL WS2 PHASE 5E.2 POWERPOINT TESTS PASSED ===');
}

run().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
