/**
 * Workstream 2, Phase 5D.1 (Batch 1) — AI Synthesis Contracts, Evidence Catalog & Pure Validator Tests
 */

import assert from 'node:assert/strict';
import {
  AI_EVIDENCE_MAX_ITEMS_PER_PROJECT,
  AI_EVIDENCE_MAX_STATEMENT_CHARS,
  AI_EVIDENCE_PORTFOLIO_MAX_ITEMS,
  AI_SYNTHESIS_MAX_CONCLUSIONS,
  AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM,
  AI_SYNTHESIS_MAX_TEXT_CHARS,
  AiSynthesisAccountingError,
  AiSynthesisAuthorizationError,
  REPORT_AI_SYNTHESIS_FEATURE_NAME,
  REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS,
  buildReportAiEvidenceCatalog,
  synthesizeReportIntelligence,
  validateAiSynthesisOutput,
  type GeminiClientLike,
  type ReportAiQuotaServiceLike,
} from '../lib/reportAiSynthesis.ts';
import { AiQuotaIntegrityError } from '../lib/aiRequestQuotaService.ts';
import type {
  ReportDeterministicIntelligence,
  ReportIntelligencePeriod,
  ReportProvenanceMetadata,
} from '../types.ts';

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5D.1 (BATCH 1): AI SYNTHESIS CONTRACTS & VALIDATOR TESTS ===');

  const period: ReportIntelligencePeriod = {
    observationMode: 'period_bounded_evaluation',
    startDate: '2026-11-10',
    endDate: '2026-12-10',
    referenceDate: '2026-12-10',
    timezone: 'UTC',
    historicalComparisonSupported: false,
  };

  const sampleDI: ReportDeterministicIntelligence = {
    executionSignals: {
      status: 'complete',
      period,
      totalSignals: 2,
      byType: { overdue_task: 1, unassigned_active_commitment: 1 },
      signals: [
        {
          signalId: 'overdue_task::task::t-1',
          signalType: 'overdue_task',
          projectId: 'proj-a',
          sourceEntityType: 'task',
          sourceTaskId: 't-1',
          title: 'Security Audit',
          evidence: 'Task due date passed 5 days ago.',
          detectedAt: '2026-12-10T00:00:00.000Z',
        },
        {
          signalId: 'unassigned_active_commitment::task::t-2',
          signalType: 'unassigned_active_commitment',
          projectId: 'proj-b',
          sourceEntityType: 'task',
          sourceTaskId: 't-2',
          title: 'Vendor Review',
          evidence: 'Active commitment has no valid assignee.',
          detectedAt: '2026-12-10T00:00:00.000Z',
        },
      ],
      limitations: [],
      warnings: [],
    },
    riskEvaluation: {
      status: 'complete',
      period,
      totalRisks: 1,
      byType: { dependency_bottleneck: 1, age_tier_escalation: 0, repeated_deadline_slippage: 0, progress_drift: 0 },
      bySeverity: { low: 0, medium: 0, high: 1, critical: 0 },
      risks: [
        {
          riskId: 'dependency_bottleneck::task::t-1',
          riskType: 'dependency_bottleneck',
          severity: 'high',
          projectId: 'proj-a',
          sourceTaskId: 't-1',
          title: 'Security Audit',
          evidence: 'Blocks 2 active downstream tasks.',
          ruleAttribution: 'dependency_bottleneck(severity=high; downstreamBlocked=2)',
          signalIds: ['overdue_task::task::t-1'],
          supportingTaskIds: ['t-1'],
          detectedAt: '2026-12-10T00:00:00.000Z',
        },
      ],
      historicalDataLimitations: [],
      warnings: [],
    },
  };

  // 1. Deterministic evidence IDs & exclusion of prior AI / transcript statements
  {
    const provWithPriorAi: ReportProvenanceMetadata = {
      reportingContext: { evidenceDate: '2026-12-10', isTruncated: false, missingCategories: [], limitations: [] },
      sourceScopes: { authorizedProjectIds: ['proj-a'], authorizedRecordingIds: [], authorizedTaskIds: ['t-1'] },
      evidenceItems: [
        {
          insightId: 'ev-prior-ai',
          category: 'key_decision',
          statement: 'Prior AI decision summary',
          classification: 'previously_generated_ai_content',
          locators: [],
          quality: { evidenceStrength: 'medium', dataCompleteness: 'complete', interpretationConfidence: 'medium' },
        },
        {
          insightId: 'ev-transcript',
          category: 'transcript_evidence',
          statement: 'Raw spoken transcript excerpt',
          classification: 'recorded_statement',
          locators: [],
          quality: { evidenceStrength: 'low', dataCompleteness: 'complete', interpretationConfidence: 'low' },
        },
      ],
    };

    const cat1 = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      provenance: provWithPriorAi,
    });
    const cat2 = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      provenance: provWithPriorAi,
    });
    assert.deepEqual(
      cat1.items.map((i) => i.evidenceId),
      cat2.items.map((i) => i.evidenceId),
      'Evidence IDs must be deterministic for identical inputs'
    );
    assert.equal(cat1.items.length, 2, 'Only proj-a items should be included (proj-b, prior AI, and transcript excluded)');
    assert.ok(!cat1.items.some((i) => i.statement.includes('Prior AI') || i.statement.includes('Raw spoken')));
    console.log('PASS 1: Deterministic evidence IDs and exclusion of prior AI / transcript statements verified');
  }

  // 2. Evidence catalog size and statement bounds + empty catalog
  {
    const manySignals = Array.from({ length: 60 }, (_, idx) => ({
      signalId: `overdue_task::task::t-${idx}`,
      signalType: 'overdue_task' as const,
      projectId: 'proj-a',
      sourceEntityType: 'task' as const,
      sourceTaskId: `t-${idx}`,
      title: `Task ${idx}`,
      evidence: 'X'.repeat(300),
      detectedAt: '2026-12-10T00:00:00.000Z',
    }));
    const manyProjB = Array.from({ length: 50 }, (_, idx) => ({
      signalId: `overdue_task::task::tb-${idx}`,
      signalType: 'overdue_task' as const,
      projectId: 'proj-b',
      sourceEntityType: 'task' as const,
      sourceTaskId: `tb-${idx}`,
      title: `Task B ${idx}`,
      evidence: 'Y'.repeat(300),
      detectedAt: '2026-12-10T00:00:00.000Z',
    }));

    const cappedSingle = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: {
        executionSignals: {
          status: 'complete',
          period,
          totalSignals: 60,
          byType: { overdue_task: 60 },
          signals: manySignals,
          limitations: [],
          warnings: [],
        },
      },
    });
    assert.equal(cappedSingle.items.length, AI_EVIDENCE_MAX_ITEMS_PER_PROJECT);
    assert.ok(cappedSingle.items.every((it) => it.statement.length <= AI_EVIDENCE_MAX_STATEMENT_CHARS));
    assert.equal(cappedSingle.isTruncated, true);

    const cappedPortfolio = buildReportAiEvidenceCatalog({
      reportType: 'management_review',
      scopeId: 'portfolio',
      period,
      authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'],
      deterministicIntelligence: {
        executionSignals: {
          status: 'complete',
          period,
          totalSignals: 110,
          byType: { overdue_task: 110 },
          signals: [
            ...manySignals,
            ...manyProjB,
            ...Array.from({ length: 20 }, (_, idx) => ({
              signalId: `overdue_task::task::tc-${idx}`,
              signalType: 'overdue_task' as const,
              projectId: 'proj-c',
              sourceEntityType: 'task' as const,
              sourceTaskId: `tc-${idx}`,
              title: `Task C ${idx}`,
              evidence: 'Z',
              detectedAt: '2026-12-10T00:00:00.000Z',
            })),
          ],
          limitations: [],
          warnings: [],
        },
      },
    });
    assert.equal(cappedPortfolio.items.length, AI_EVIDENCE_PORTFOLIO_MAX_ITEMS);

    const emptyCat = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
    });
    assert.equal(emptyCat.items.length, 0);
    const emptyVal = validateAiSynthesisOutput(
      { conclusions: [], recommendations: [] },
      { catalog: emptyCat, isPortfolio: false, authorizedProjectIds: ['proj-a'], period }
    );
    assert.equal(emptyVal.section.status, 'insufficient_data');
    console.log('PASS 2: Evidence catalog bounds, statement caps, and empty catalog handling verified');
  }

  // 3. Valid conclusion & valid recommendation + server-derived strength + portfolio attribution
  {
    const portCat = buildReportAiEvidenceCatalog({
      reportType: 'management_review',
      scopeId: 'portfolio',
      period,
      authorizedProjectIds: ['proj-a', 'proj-b'],
      deterministicIntelligence: sampleDI,
    });
    const evA = portCat.items.find((i) => i.projectId === 'proj-a')!;
    const evB = portCat.items.find((i) => i.projectId === 'proj-b')!;

    const validRes = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'conc-1',
            category: 'execution_risk',
            statement: 'Security Audit is an active dependency bottleneck in Project A.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'high',
            evidenceStrength: 'low', // model value ignored; server derives 'high'
            limitations: [],
          },
          {
            conclusionId: 'conc-port',
            category: 'portfolio_execution',
            statement: 'Both Project A and Project B have active execution findings requiring review.',
            origin: 'ai_interpretation',
            projectId: 'portfolio',
            supportingEvidenceIds: [evA.evidenceId, evB.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
        ],
        recommendations: [
          {
            recommendationId: 'rec-1',
            projectId: 'proj-a',
            proposedAction: 'Prioritize unblocking Security Audit prerequisites.',
            rationale: 'Two downstream tasks are currently blocked.',
            supportingEvidenceIds: [evA.evidenceId],
            expectedOutcomeHypothesis: 'May reduce downstream schedule slippage once resolved.',
            priority: 'high',
            priorityJustification: 'High-severity dependency bottleneck.',
            limitations: [],
            requiresHumanApproval: true,
          },
        ],
      },
      { catalog: portCat, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b'], period }
    );

    assert.equal(validRes.valid, true);
    assert.equal(validRes.section.status, 'complete');
    assert.equal(validRes.section.conclusions.length, 2);
    assert.equal(validRes.section.conclusions[0].evidenceStrength, 'high');
    assert.equal(validRes.section.recommendations.length, 1);
    assert.ok(validRes.section.recommendations[0].expectedOutcomeHypothesis.startsWith('Hypothesis:'));
    assert.equal(validRes.section.recommendations[0].requiresHumanApproval, true);
    console.log('PASS 3: Valid conclusions, recommendations, server-derived strength, and portfolio attribution verified');
  }

  // 4. Rejections: missing citation, fabricated ID, cross-project injection, invalid portfolio attribution,
  //    incorrect origin, requiresHumanApproval=false, trend/causal claims, oversized/malformed, mixed valid/invalid
  {
    const portCat = buildReportAiEvidenceCatalog({
      reportType: 'management_review',
      scopeId: 'portfolio',
      period,
      authorizedProjectIds: ['proj-a', 'proj-b'],
      deterministicIntelligence: sampleDI,
    });
    const evA = portCat.items.find((i) => i.projectId === 'proj-a')!;
    const evB = portCat.items.find((i) => i.projectId === 'proj-b')!;

    const mixedRes = validateAiSynthesisOutput(
      {
        conclusions: [
          // Valid
          {
            conclusionId: 'c-valid',
            category: 'execution_risk',
            statement: 'Security Audit blocks downstream tasks.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'high',
            limitations: [],
          },
          // Missing citation
          {
            conclusionId: 'c-missing-cit',
            category: 'execution_risk',
            statement: 'Missing citations.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Fabricated evidence ID
          {
            conclusionId: 'c-fab',
            category: 'execution_risk',
            statement: 'Fabricated ID.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: ['ev_fabricated_999'],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Cross-project citation injection (proj-a citing proj-b evidence)
          {
            conclusionId: 'c-cross',
            category: 'execution_risk',
            statement: 'Cross-project leak.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evB.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Invalid portfolio attribution (portfolio citing only 1 project)
          {
            conclusionId: 'c-bad-port',
            category: 'portfolio_execution',
            statement: 'Single project masquerading as portfolio.',
            origin: 'ai_interpretation',
            projectId: 'portfolio',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Incorrect origin
          {
            conclusionId: 'c-bad-origin',
            category: 'execution_risk',
            statement: 'Wrong origin.',
            origin: 'recorded_fact',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Unsupported historical trend claim
          {
            conclusionId: 'c-trend',
            category: 'execution_risk',
            statement: 'Execution velocity has deteriorated over recent weeks.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Unsupported causal claim
          {
            conclusionId: 'c-causal',
            category: 'execution_risk',
            statement: 'The delay was directly caused by vendor onboarding.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          // Oversized statement
          {
            conclusionId: 'c-oversized',
            category: 'execution_risk',
            statement: 'A'.repeat(AI_SYNTHESIS_MAX_TEXT_CHARS + 50),
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
        ],
        recommendations: [
          // requiresHumanApproval: false
          {
            recommendationId: 'r-no-approval',
            projectId: 'proj-a',
            proposedAction: 'Auto-approve task.',
            rationale: 'Blocked.',
            supportingEvidenceIds: [evA.evidenceId],
            expectedOutcomeHypothesis: 'Hypothesis: faster unblock.',
            priority: 'high',
            priorityJustification: 'High risk.',
            limitations: [],
            requiresHumanApproval: false,
          },
        ],
      },
      { catalog: portCat, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b'], period }
    );

    assert.equal(mixedRes.valid, true, 'Mixed valid/invalid should retain valid grounded items');
    assert.equal(mixedRes.section.status, 'partial');
    assert.equal(mixedRes.section.conclusions.length, 1);
    assert.equal(mixedRes.section.conclusions[0].conclusionId, 'c-valid');
    assert.equal(mixedRes.section.recommendations.length, 0);
    assert.ok(mixedRes.rejectedReasons.length >= 9);

    // Malformed ordinary values never throw
    for (const malformed of [null, undefined, 42, 'bad-json', {}, { conclusions: 'not-array', recommendations: [] }]) {
      const res = validateAiSynthesisOutput(malformed, {
        catalog: portCat,
        isPortfolio: true,
        authorizedProjectIds: ['proj-a', 'proj-b'],
        period,
      });
      assert.equal(res.valid, false);
      assert.equal(res.section.status, 'failed');
    }

    // Excess conclusions beyond AI_SYNTHESIS_MAX_CONCLUSIONS rejected
    const tooMany = Array.from({ length: AI_SYNTHESIS_MAX_CONCLUSIONS + 2 }, (_, idx) => ({
      conclusionId: `c-${idx}`,
      category: 'execution_risk',
      statement: `Bounded insight ${idx}.`,
      origin: 'ai_interpretation',
      projectId: 'proj-a',
      supportingEvidenceIds: [evA.evidenceId],
      interpretationConfidence: 'low',
      limitations: [],
    }));
    const boundedRes = validateAiSynthesisOutput(
      { conclusions: tooMany, recommendations: [] },
      { catalog: portCat, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b'], period }
    );
    assert.equal(boundedRes.section.conclusions.length, AI_SYNTHESIS_MAX_CONCLUSIONS);
    assert.equal(boundedRes.section.status, 'partial');
    console.log('PASS 4: All invalid citations, cross-project leaks, origin/approval, trend/causal, and malformed checks verified');
  }

  // 5. Confidence caps for incomplete / truncated data & model-inflated strength override
  {
    const truncCat = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: {
        executionSignals: {
          ...sampleDI.executionSignals!,
          status: 'truncated',
          signals: [sampleDI.executionSignals!.signals[0]],
          totalSignals: 1,
          limitations: ['Task limit reached'],
        },
      },
      isTruncated: true,
    });
    const evTrunc = truncCat.items[0];
    const truncVal = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-trunc',
            category: 'execution_signal',
            statement: 'Security Audit is overdue.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evTrunc.evidenceId],
            interpretationConfidence: 'high', // must be capped to 'medium' on truncated data
            evidenceStrength: 'high', // must be capped by server
            limitations: [],
          },
        ],
        recommendations: [],
      },
      { catalog: truncCat, isPortfolio: false, authorizedProjectIds: ['proj-a'], period }
    );
    assert.equal(truncVal.section.status, 'truncated');
    assert.equal(truncVal.section.conclusions[0].interpretationConfidence, 'medium');
    assert.equal(truncVal.section.conclusions[0].evidenceStrength, 'medium');

    const partialCat = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: {
        executionSignals: {
          ...sampleDI.executionSignals!,
          status: 'partial',
          signals: [sampleDI.executionSignals!.signals[0]],
          totalSignals: 1,
          limitations: ['Source failed'],
        },
      },
    });
    const partialVal = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-part',
            category: 'execution_signal',
            statement: 'Security Audit is overdue.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [partialCat.items[0].evidenceId],
            interpretationConfidence: 'high', // must be capped to 'low' on partial non-truncated data
            limitations: [],
          },
        ],
        recommendations: [],
      },
      { catalog: partialCat, isPortfolio: false, authorizedProjectIds: ['proj-a'], period }
    );
    assert.equal(partialVal.section.status, 'partial');
    assert.equal(partialVal.section.conclusions[0].interpretationConfidence, 'low');
    assert.equal(partialVal.section.conclusions[0].evidenceStrength, 'low');
    console.log('PASS 5: Confidence caps and server-derived evidence strength for incomplete/truncated data verified');
  }

  // 6. Provenance completeness propagation (truncation, missingCategories, limitations, capabilityLimitations, metric pop)
  {
    const provTruncCat = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: { executionSignals: { ...sampleDI.executionSignals!, signals: [sampleDI.executionSignals!.signals[0]], totalSignals: 1 } },
      provenance: {
        reportingContext: {
          evidenceDate: '2026-12-10',
          isTruncated: true,
          missingCategories: ['key_decision'],
          limitations: ['Duplicate prov lim', 'Duplicate prov lim'],
          capabilityLimitations: ['Historical snapshot unavailable'],
        },
        sourceScopes: { authorizedProjectIds: ['proj-a'], authorizedRecordingIds: [], authorizedTaskIds: ['t-1'] },
        evidenceItems: [
          {
            insightId: 'ev-pop-1',
            category: 'execution_progress',
            statement: '1 of 2 tasks completed.',
            classification: 'deterministic_finding',
            locators: [],
            quality: { evidenceStrength: 'medium', dataCompleteness: 'partial', interpretationConfidence: 'medium' },
            limitations: ['Metric population bounded'],
            sourcePopulation: {
              sourceProjectIds: ['proj-a'],
              evaluatedTaskIds: ['t-1'],
              matchingTaskIds: [],
              contributingTaskIds: ['t-1'],
              excludedTaskIds: [],
              taskToProjectMap: { 't-1': 'proj-a' },
              calculationMethod: 'completion_rate',
              numerator: 0,
              denominator: 1,
              isTruncated: true,
            },
          },
        ],
      },
    });
    assert.equal(provTruncCat.isTruncated, true);
    assert.equal(provTruncCat.dataIncomplete, true);
    assert.ok(provTruncCat.limitations.some((l) => l.includes('key_decision')));
    assert.ok(provTruncCat.limitations.some((l) => l.includes('Historical snapshot unavailable')));
    assert.ok(provTruncCat.limitations.some((l) => l.includes('Metric population bounded')));
    assert.equal(provTruncCat.limitations.filter((l) => l === 'Duplicate prov lim').length, 1);

    const provMissingOnly = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: { executionSignals: { ...sampleDI.executionSignals!, signals: [sampleDI.executionSignals!.signals[0]], totalSignals: 1 } },
      provenance: {
        reportingContext: {
          evidenceDate: '2026-12-10',
          isTruncated: false,
          missingCategories: ['blockers_and_risks'],
          limitations: [],
        },
        sourceScopes: { authorizedProjectIds: ['proj-a'], authorizedRecordingIds: [], authorizedTaskIds: ['t-1'] },
        evidenceItems: [],
      },
    });
    assert.equal(provMissingOnly.dataIncomplete, true);
    const valMissingOnly = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-miss-cat',
            category: 'execution_signal',
            statement: 'Security Audit is overdue.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [provMissingOnly.items[0].evidenceId],
            interpretationConfidence: 'high',
            limitations: [],
          },
        ],
        recommendations: [],
      },
      { catalog: provMissingOnly, isPortfolio: false, authorizedProjectIds: ['proj-a'], period }
    );
    assert.equal(valMissingOnly.section.status, 'partial');
    assert.equal(valMissingOnly.section.conclusions[0].interpretationConfidence, 'low');
    console.log('PASS 6: Provenance completeness propagation (truncation, missingCategories, limitations, metric pop) verified');
  }

  // 7. Empty synthesis with evidence, duplicate supportingEvidenceIds, malformed limitations,
  //    expanded causal/trend rejection, legitimate factual statements, & 3-project portfolio attribution
  {
    const threeProjDI: ReportDeterministicIntelligence = {
      executionSignals: {
        status: 'complete',
        period,
        totalSignals: 3,
        byType: { overdue_task: 3 },
        signals: [
          ...sampleDI.executionSignals!.signals,
          {
            signalId: 'overdue_task::task::t-3',
            signalType: 'overdue_task',
            projectId: 'proj-c',
            sourceEntityType: 'task',
            sourceTaskId: 't-3',
            title: 'Compliance Review',
            evidence: 'Due date passed 2 days ago.',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: [],
        warnings: [],
      },
    };
    const cat3 = buildReportAiEvidenceCatalog({
      reportType: 'management_review',
      scopeId: 'portfolio',
      period,
      authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'],
      deterministicIntelligence: threeProjDI,
    });
    const evA = cat3.items.find((i) => i.projectId === 'proj-a')!;
    const evB = cat3.items.find((i) => i.projectId === 'proj-b')!;

    // 7a. Empty conclusions + recommendations with non-empty catalog -> status='failed'
    const emptyOut = validateAiSynthesisOutput(
      { conclusions: [], recommendations: [] },
      { catalog: cat3, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
    );
    assert.equal(emptyOut.valid, false);
    assert.equal(emptyOut.section.status, 'failed');

    // 7b. Duplicate supportingEvidenceIds & malformed limitations rejected
    const dupAndBadLim = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-dup',
            category: 'execution_signal',
            statement: 'Security Audit is overdue.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId, evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
          {
            conclusionId: 'c-bad-lim',
            category: 'execution_signal',
            statement: 'Security Audit is overdue.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: 'not-an-array',
          },
          {
            conclusionId: 'c-bad-lim-elem',
            category: 'execution_signal',
            statement: 'Security Audit is overdue.',
            origin: 'ai_interpretation',
            projectId: 'proj-a',
            supportingEvidenceIds: [evA.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [123],
          },
        ],
        recommendations: [],
      },
      { catalog: cat3, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
    );
    assert.equal(dupAndBadLim.valid, false);
    assert.equal(dupAndBadLim.section.conclusions.length, 0);
    assert.ok(dupAndBadLim.rejectedReasons.some((r) => r.includes('duplicate evidence ID')));
    assert.ok(dupAndBadLim.rejectedReasons.some((r) => r.includes('limitations must be an array')));

    // 7c. Expanded causal & trend phrases rejected
    const badPhrases = [
      'The overdue audit led to downstream delays.',
      'Delays resulted from missing ownership.',
      'Missing ownership resulted in missed targets.',
      'Schedule risk is driven by vendor delays.',
      'Audit slipped because of staffing.',
      'Completion rate declined this period.',
      'Overdue count increased.',
      'Open blockers rose.',
      'Delivery velocity fell.',
      'Execution pace slowed.',
      'Slippage accelerated.',
    ];
    for (let idx = 0; idx < badPhrases.length; idx++) {
      const res = validateAiSynthesisOutput(
        {
          conclusions: [
            {
              conclusionId: `c-phrase-${idx}`,
              category: 'execution_signal',
              statement: badPhrases[idx],
              origin: 'ai_interpretation',
              projectId: 'proj-a',
              supportingEvidenceIds: [evA.evidenceId],
              interpretationConfidence: 'medium',
              limitations: [],
            },
          ],
          recommendations: [],
        },
        { catalog: cat3, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
      );
      assert.equal(res.section.conclusions.length, 0, `Unsupported phrase should be rejected: ${badPhrases[idx]}`);
    }

    // 7d. Legitimate deterministic factual statements & partial-portfolio attribution disclosure
    const legitRes = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-legit-fact',
            category: 'execution_signal',
            statement: 'Security Audit is overdue by 5 days and Vendor Review has no assigned owner.',
            origin: 'ai_interpretation',
            projectId: 'portfolio',
            supportingEvidenceIds: [evA.evidenceId, evB.evidenceId],
            interpretationConfidence: 'medium',
            limitations: [],
          },
        ],
        recommendations: [],
      },
      { catalog: cat3, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
    );
    assert.equal(legitRes.valid, true);
    assert.equal(legitRes.section.status, 'complete');
    assert.equal(legitRes.section.conclusions.length, 1);
    assert.ok(
      legitRes.section.conclusions[0].limitations.some((l) => l.includes('2 of 3 projects')),
      'Portfolio conclusion citing 2 of 3 catalog projects must disclose exact project coverage'
    );
    console.log('PASS 7: Empty synthesis, duplicate IDs, malformed limitations, expanded causal/trend guards, & portfolio coverage verified');
  }

  // 8. Recommendation causal/trend guards, valid deterministic recommendation, portfolio coverage, & 5-limitation cap
  {
    const threeProjIncompleteDI: ReportDeterministicIntelligence = {
      executionSignals: {
        status: 'partial',
        period,
        totalSignals: 3,
        byType: { overdue_task: 3 },
        signals: [
          ...sampleDI.executionSignals!.signals,
          {
            signalId: 'overdue_task::task::t-3',
            signalType: 'overdue_task',
            projectId: 'proj-c',
            sourceEntityType: 'task',
            sourceTaskId: 't-3',
            title: 'Compliance Review',
            evidence: 'Due date passed 2 days ago.',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: ['Source partial coverage'],
        warnings: [],
      },
    };
    const cat3Partial = buildReportAiEvidenceCatalog({
      reportType: 'management_review',
      scopeId: 'portfolio',
      period,
      authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'],
      deterministicIntelligence: threeProjIncompleteDI,
    });
    const evA = cat3Partial.items.find((i) => i.projectId === 'proj-a')!;
    const evB = cat3Partial.items.find((i) => i.projectId === 'proj-b')!;

    // 8a. Recommendation with unsupported causal & trend wording rejected; valid deterministic wording accepted
    const recGuards = validateAiSynthesisOutput(
      {
        conclusions: [],
        recommendations: [
          {
            recommendationId: 'r-causal',
            projectId: 'proj-a',
            proposedAction: 'Reassign Security Audit.',
            rationale: 'Missing owner led to overdue status.',
            supportingEvidenceIds: [evA.evidenceId],
            expectedOutcomeHypothesis: 'Hypothesis: owner assignment clarifies responsibility.',
            priority: 'high',
            priorityJustification: 'High risk.',
            limitations: [],
            requiresHumanApproval: true,
          },
          {
            recommendationId: 'r-trend',
            projectId: 'proj-a',
            proposedAction: 'Review Security Audit.',
            rationale: 'Overdue tasks increased across recent sprints.',
            supportingEvidenceIds: [evA.evidenceId],
            expectedOutcomeHypothesis: 'Hypothesis: review surfaces blockers.',
            priority: 'high',
            priorityJustification: 'High risk.',
            limitations: [],
            requiresHumanApproval: true,
          },
          {
            recommendationId: 'r-valid-5-lim',
            projectId: 'portfolio',
            proposedAction: 'Assign owners to unowned active commitments and review overdue audit tasks.',
            rationale: 'Security Audit is overdue and Vendor Review has no assigned owner.',
            supportingEvidenceIds: [evA.evidenceId, evB.evidenceId],
            expectedOutcomeHypothesis: 'Hypothesis: explicit ownership may reduce follow-up gaps.',
            priority: 'high',
            priorityJustification: 'Two projects have active execution signals.',
            limitations: ['Model lim 1', 'Model lim 2', 'Model lim 3', 'Model lim 4', 'Model lim 5'],
            requiresHumanApproval: true,
          },
        ],
      },
      { catalog: cat3Partial, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
    );
    assert.equal(recGuards.section.recommendations.length, 1);
    assert.equal(recGuards.section.recommendations[0].recommendationId, 'r-valid-5-lim');
    const recLims = recGuards.section.recommendations[0].limitations;
    assert.equal(recLims.length, AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM, 'Final recommendation limitations must not exceed 5');
    assert.ok(recLims.some((l) => l.includes('2 of 3 projects')), 'Portfolio coverage disclosure must be preserved');
    assert.ok(recLims.some((l) => /partial or incomplete/i.test(l)), 'Incomplete-data disclosure must be preserved');

    // 8b. Conclusion with 5 model limitations + portfolio coverage + incomplete data stays <= 5 and preserves server disclosures
    const conc5Lim = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-5-lim',
            category: 'portfolio_execution',
            statement: 'Security Audit is overdue and Vendor Review has no assigned owner.',
            origin: 'ai_interpretation',
            projectId: 'portfolio',
            supportingEvidenceIds: [evA.evidenceId, evB.evidenceId],
            interpretationConfidence: 'high',
            limitations: ['M1', 'M2', 'M3', 'M4', 'M5'],
          },
        ],
        recommendations: [],
      },
      { catalog: cat3Partial, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
    );
    assert.equal(conc5Lim.section.conclusions.length, 1);
    const concLims = conc5Lim.section.conclusions[0].limitations;
    assert.equal(concLims.length, AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM, 'Final conclusion limitations must not exceed 5');
    assert.ok(concLims.some((l) => l.includes('2 of 3 projects')));
    assert.ok(concLims.some((l) => /partial or incomplete/i.test(l)));
    console.log('PASS 8: Recommendation causal/trend guards, portfolio coverage, & 5-limitation bound verified');
  }

  // 9. Evidence-quality completeness ('partial' and 'empty' without ev.limitations)
  {
    for (const comp of ['partial', 'empty'] as const) {
      const qualCat = buildReportAiEvidenceCatalog({
        reportType: 'project_status',
        scopeId: 'proj-a',
        period,
        authorizedProjectIds: ['proj-a'],
        deterministicIntelligence: {
          executionSignals: { ...sampleDI.executionSignals!, signals: [sampleDI.executionSignals!.signals[0]], totalSignals: 1 },
        },
        provenance: {
          reportingContext: { evidenceDate: '2026-12-10', isTruncated: false, missingCategories: [], limitations: [] },
          sourceScopes: { authorizedProjectIds: ['proj-a'], authorizedRecordingIds: [], authorizedTaskIds: ['t-1'] },
          evidenceItems: [
            {
              insightId: `ev-qual-${comp}`,
              category: 'execution_progress',
              statement: 'Task metric summary.',
              classification: 'deterministic_finding',
              locators: [],
              quality: { evidenceStrength: 'medium', dataCompleteness: comp, interpretationConfidence: 'medium' },
              // ev.limitations intentionally omitted
            },
          ],
        },
      });
      assert.equal(qualCat.dataIncomplete, true, `${comp} quality must set dataIncomplete=true`);
      assert.ok(
        qualCat.limitations.some((l) => l.includes(comp) && l.includes(`ev-qual-${comp}`)),
        `${comp} quality without ev.limitations must record explicit explanation`
      );
      const val = validateAiSynthesisOutput(
        {
          conclusions: [
            {
              conclusionId: `c-qual-${comp}`,
              category: 'execution_signal',
              statement: 'Security Audit is overdue.',
              origin: 'ai_interpretation',
              projectId: 'proj-a',
              supportingEvidenceIds: [qualCat.items[0].evidenceId],
              interpretationConfidence: 'high',
              limitations: [],
            },
          ],
          recommendations: [],
        },
        { catalog: qualCat, isPortfolio: false, authorizedProjectIds: ['proj-a'], period }
      );
      assert.equal(val.section.status, 'partial');
      assert.equal(val.section.conclusions[0].interpretationConfidence, 'low');
      assert.equal(val.section.conclusions[0].evidenceStrength, 'low');
    }
    console.log('PASS 9: Evidence-quality partial & empty completeness disclosures and caps verified');
  }

  // 10. Concurrent truncation + incomplete-data + portfolio coverage disclosures on conclusions & recommendations
  {
    const threeProjTruncAndPartialDI: ReportDeterministicIntelligence = {
      executionSignals: {
        status: 'truncated',
        period,
        totalSignals: 3,
        byType: { overdue_task: 3 },
        signals: [
          ...sampleDI.executionSignals!.signals,
          {
            signalId: 'overdue_task::task::t-3',
            signalType: 'overdue_task',
            projectId: 'proj-c',
            sourceEntityType: 'task',
            sourceTaskId: 't-3',
            title: 'Compliance Review',
            evidence: 'Due date passed 2 days ago.',
            detectedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        limitations: ['Task collection truncated at 500'],
        warnings: [],
      },
    };
    const cat3TruncPartial = buildReportAiEvidenceCatalog({
      reportType: 'management_review',
      scopeId: 'portfolio',
      period,
      authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'],
      deterministicIntelligence: threeProjTruncAndPartialDI,
      isTruncated: true,
    });
    assert.equal(cat3TruncPartial.isTruncated, true);
    assert.equal(cat3TruncPartial.dataIncomplete, true);

    const evA = cat3TruncPartial.items.find((i) => i.projectId === 'proj-a')!;
    const evB = cat3TruncPartial.items.find((i) => i.projectId === 'proj-b')!;

    const concurrentRes = validateAiSynthesisOutput(
      {
        conclusions: [
          {
            conclusionId: 'c-concurrent',
            category: 'portfolio_execution',
            statement: 'Security Audit is overdue and Vendor Review has no assigned owner.',
            origin: 'ai_interpretation',
            projectId: 'portfolio',
            supportingEvidenceIds: [evA.evidenceId, evB.evidenceId],
            interpretationConfidence: 'high',
            limitations: ['M1', 'M2', 'M3', 'M4', 'M5'],
          },
        ],
        recommendations: [
          {
            recommendationId: 'r-concurrent',
            projectId: 'portfolio',
            proposedAction: 'Assign owners to unowned commitments and unblock Security Audit.',
            rationale: 'Security Audit is overdue and Vendor Review has no assigned owner.',
            supportingEvidenceIds: [evA.evidenceId, evB.evidenceId],
            expectedOutcomeHypothesis: 'Hypothesis: explicit ownership may reduce follow-up gaps.',
            priority: 'high',
            priorityJustification: 'Two projects have active execution signals.',
            limitations: ['RM1', 'RM2', 'RM3', 'RM4', 'RM5'],
            requiresHumanApproval: true,
          },
        ],
      },
      { catalog: cat3TruncPartial, isPortfolio: true, authorizedProjectIds: ['proj-a', 'proj-b', 'proj-c'], period }
    );
    assert.equal(concurrentRes.valid, true);

    const cLims = concurrentRes.section.conclusions[0].limitations;
    assert.equal(cLims.length, AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM);
    assert.ok(cLims.some((l) => l.includes('2 of 3 projects')), 'Conclusion must retain portfolio coverage disclosure');
    assert.ok(cLims.some((l) => l.includes('was truncated')), 'Conclusion must retain truncation disclosure');
    assert.ok(cLims.some((l) => l.includes('partial or incomplete')), 'Conclusion must retain incomplete-data disclosure');

    const rLims = concurrentRes.section.recommendations[0].limitations;
    assert.equal(rLims.length, AI_SYNTHESIS_MAX_LIMITATIONS_PER_ITEM);
    assert.ok(rLims.some((l) => l.includes('2 of 3 projects')), 'Recommendation must retain portfolio coverage disclosure');
    assert.ok(rLims.some((l) => l.includes('truncated underlying data')), 'Recommendation must retain truncation disclosure');
    assert.ok(rLims.some((l) => l.includes('partial or incomplete underlying data')), 'Recommendation must retain incomplete-data disclosure');
    console.log('PASS 10: Concurrent truncation, incomplete-data, & portfolio coverage disclosures verified within 5-item cap');
  }

  console.log('=== ALL WS2 PHASE 5D.1 (BATCH 1) TESTS PASSED ===');

  await runBatch2Tests(period, sampleDI);
}

interface QuotaMockControls {
  events: string[];
  reserveCalls: Array<{ userId: string; featureName: string; idempotencyKey?: string }>;
  settleCalls: Array<{ userId: string; reservationId: string; operationId: string }>;
  releaseCalls: Array<{ userId: string; reservationId: string; operationId: string; reason?: string }>;
  recoveryCalls: Array<{ userId: string; reservationId: string; operationId: string; reason?: string }>;
  service: ReportAiQuotaServiceLike;
}

function createMockQuotaService(overrides?: Partial<ReportAiQuotaServiceLike>): QuotaMockControls {
  const events: string[] = [];
  const reserveCalls: QuotaMockControls['reserveCalls'] = [];
  const settleCalls: QuotaMockControls['settleCalls'] = [];
  const releaseCalls: QuotaMockControls['releaseCalls'] = [];
  const recoveryCalls: QuotaMockControls['recoveryCalls'] = [];

  const service: ReportAiQuotaServiceLike = {
    async reserveAiRequest(params) {
      events.push('quota:reserve');
      reserveCalls.push({
        userId: params.userId,
        featureName: params.featureName,
        idempotencyKey: params.idempotencyKey,
      });
      if (overrides?.reserveAiRequest) {
        return overrides.reserveAiRequest(params);
      }
      return {
        ok: true,
        reservationId: 'res_test_1',
        operationId: 'op_test_1',
        alreadySettled: false,
        source: 'monthly',
      };
    },
    async settleAiRequest(params) {
      events.push('quota:settle');
      settleCalls.push(params);
      if (overrides?.settleAiRequest) {
        return overrides.settleAiRequest(params);
      }
      return { settled: true, alreadySettled: false };
    },
    async releaseAiRequest(params) {
      events.push('quota:release');
      releaseCalls.push(params);
      if (overrides?.releaseAiRequest) {
        return overrides.releaseAiRequest(params);
      }
      return { released: true, alreadyReleased: false };
    },
    async markAiReservationRecoveryRequired(params) {
      events.push('quota:recovery_required');
      recoveryCalls.push(params);
      if (overrides?.markAiReservationRecoveryRequired) {
        return overrides.markAiReservationRecoveryRequired(params);
      }
    },
  };

  return { events, reserveCalls, settleCalls, releaseCalls, recoveryCalls, service };
}

async function runBatch2Tests(
  period: ReportIntelligencePeriod,
  sampleDI: ReportDeterministicIntelligence
): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 5D.2 (BATCH 2): METERED GEMINI ADAPTER TESTS ===');

  const catalogA = buildReportAiEvidenceCatalog({
    reportType: 'project_status',
    scopeId: 'proj-a',
    period,
    authorizedProjectIds: ['proj-a'],
    deterministicIntelligence: sampleDI,
  });
  const evA1 = catalogA.items[0].evidenceId;
  const evA2 = catalogA.items[1].evidenceId;

  const validJsonPayload = () =>
    JSON.stringify({
      conclusions: [
        {
          conclusionId: 'conc-b2-1',
          category: 'execution_risk',
          statement: 'Security Audit is overdue and blocks 2 active downstream tasks in proj-a.',
          origin: 'ai_interpretation',
          projectId: 'proj-a',
          supportingEvidenceIds: [evA1, evA2],
          interpretationConfidence: 'high',
          evidenceStrength: 'low', // Deliberately wrong to prove server overrides it
          limitations: ['Single-period observation only.'],
        },
      ],
      recommendations: [
        {
          recommendationId: 'rec-b2-1',
          projectId: 'proj-a',
          proposedAction: 'Prioritize completion of Security Audit to unblock downstream tasks.',
          rationale: 'Security Audit is overdue by 5 days and blocks 2 downstream tasks.',
          supportingEvidenceIds: [evA1, evA2],
          expectedOutcomeHypothesis: 'Hypothesis: resolving Security Audit may unblock downstream work.',
          priority: 'high',
          priorityJustification: 'High severity dependency bottleneck.',
          limitations: ['Requires owner confirmation.'],
          requiresHumanApproval: true,
        },
      ],
    });

  // B2-1. Missing/false opt-in skips Gemini and quota operations
  {
    const quota = createMockQuotaService();
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiCalls += 1;
          return { text: validJsonPayload() };
        },
      },
    };

    const resMissing = await synthesizeReportIntelligence({
      userId: 'u-1',
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(resMissing.attempted, false);
    assert.equal(resMissing.skippedReason, 'not_opted_in');
    assert.equal(resMissing.section, undefined);
    assert.equal(resMissing.quotaOutcome, 'not_attempted');

    const resFalse = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: false,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(resFalse.attempted, false);
    assert.equal(resFalse.skippedReason, 'not_opted_in');
    assert.equal(resFalse.section, undefined);
    assert.equal(geminiCalls, 0);
    assert.equal(quota.events.length, 0);
    console.log('PASS B2-1: Missing/false opt-in skips Gemini and quota operations');
  }

  // B2-2. Empty evidence skips Gemini and quota reservation
  {
    const quota = createMockQuotaService();
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiCalls += 1;
          return { text: validJsonPayload() };
        },
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'insufficient_evidence');
    assert.equal(res.section?.status, 'insufficient_data');
    assert.equal(res.quotaOutcome, 'not_attempted');
    assert.equal(geminiCalls, 0);
    assert.equal(quota.events.length, 0);
    console.log('PASS B2-2: Empty evidence skips Gemini and quota reservation');
  }

  // B2-3. Partial/truncated evidence limitations are propagated into the prompt + bounded maxOutputTokens
  {
    const quota = createMockQuotaService();
    let capturedPrompt = '';
    let capturedConfig: any;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent(params) {
          capturedPrompt = params.contents?.[0]?.parts?.[0]?.text || '';
          capturedConfig = params.config;
          return { text: validJsonPayload() };
        },
      },
    };
    const partialDI: ReportDeterministicIntelligence = {
      ...sampleDI,
      executionSignals: {
        ...sampleDI.executionSignals!,
        status: 'truncated',
        limitations: ['Task query hit 500-item bound.'],
        warnings: ['Some tasks were omitted.'],
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: partialDI,
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.attempted, true);
    assert.ok(capturedPrompt.includes('Task query hit 500-item bound.'));
    assert.ok(capturedPrompt.includes('Some tasks were omitted.'));
    assert.ok(capturedPrompt.includes('"isTruncated":true'));
    assert.equal(capturedConfig?.maxOutputTokens, REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS);
    assert.equal(capturedConfig?.responseMimeType, 'application/json');
    assert.ok(capturedConfig?.responseSchema);
    console.log('PASS B2-3: Partial/truncated limitations propagated into prompt with bounded maxOutputTokens');
  }

  // B2-4. Successful inference: exact call order, settlement BEFORE parsing/validation, server-derived strength
  {
    const quota = createMockQuotaService();
    const events = quota.events;
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          events.push('gemini:generateContent');
          geminiCalls += 1;
          const raw = validJsonPayload();
          return {
            get text() {
              events.push('response:read_text');
              return raw;
            },
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
          };
        },
      },
    };

    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
    });

    assert.equal(res.attempted, true);
    assert.equal(res.quotaOutcome, 'settled');
    assert.equal(res.section?.status, 'complete');
    assert.equal(res.section?.conclusions.length, 1);
    assert.equal(res.section?.recommendations.length, 1);
    // Server-derived evidenceStrength overrides model's 'low'
    assert.equal(res.section?.conclusions[0].evidenceStrength, 'high');
    assert.equal(res.section?.recommendations[0].requiresHumanApproval, true);
    assert.equal(geminiCalls, 1);
    assert.equal(quota.reserveCalls.length, 1);
    assert.equal(quota.reserveCalls[0].featureName, REPORT_AI_SYNTHESIS_FEATURE_NAME);
    assert.equal(quota.settleCalls.length, 1);
    assert.equal(quota.releaseCalls.length, 0);
    assert.equal(quota.recoveryCalls.length, 0);
    assert.deepEqual(events, [
      'quota:reserve',
      'gemini:generateContent',
      'quota:settle',
      'response:read_text',
    ]);
    console.log('PASS B2-4: Settlement occurs strictly before response parsing/validation & strength is server-derived');
  }

  // B2-5. Malformed JSON, invalid schema, and fabricated citations after success do NOT trigger a refund
  {
    const malformedCases = [
      { label: 'malformed JSON', text: '{not-valid-json' },
      { label: 'invalid schema', text: JSON.stringify({ wrong: [] }) },
      {
        label: 'fabricated citations',
        text: JSON.stringify({
          conclusions: [
            {
              conclusionId: 'c-fab',
              category: 'execution_risk',
              statement: 'Fabricated evidence.',
              origin: 'ai_interpretation',
              projectId: 'proj-a',
              supportingEvidenceIds: ['ev_nonexistent_999'],
              interpretationConfidence: 'high',
              limitations: [],
            },
          ],
          recommendations: [],
        }),
      },
    ];

    for (const tc of malformedCases) {
      const quota = createMockQuotaService();
      const aiClient: GeminiClientLike = {
        models: {
          async generateContent() {
            quota.events.push('gemini:generateContent');
            return { text: tc.text };
          },
        },
      };
      const res = await synthesizeReportIntelligence({
        userId: 'u-1',
        includeAiSynthesis: true,
        reportType: 'project_status',
        scopeId: 'proj-a',
        period,
        authorizedProjectIds: ['proj-a'],
        deterministicIntelligence: sampleDI,
        aiClient,
        quotaService: quota.service,
      });
      assert.equal(res.quotaOutcome, 'settled', `${tc.label}: quota must remain settled`);
      assert.equal(res.section?.status, 'failed', `${tc.label}: section must fail`);
      assert.equal(res.section?.conclusions.length, 0);
      assert.equal(res.section?.recommendations.length, 0);
      assert.equal(quota.settleCalls.length, 1);
      assert.equal(quota.releaseCalls.length, 0, `${tc.label}: must not refund/release`);
      assert.equal(quota.recoveryCalls.length, 0);
    }
    console.log('PASS B2-5: Malformed JSON, invalid schema, & fabricated citations do not trigger refund');
  }

  // B2-6. Confirmed non-execution failure releases reservation (and does not retry)
  {
    const quota = createMockQuotaService();
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          quota.events.push('gemini:generateContent');
          geminiCalls += 1;
          const err: any = new Error('Invalid AI payload');
          err.code = 'INVALID_AI_INPUT';
          throw err;
        },
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.quotaOutcome, 'released');
    assert.equal(res.section?.status, 'failed');
    assert.equal(geminiCalls, 1);
    assert.equal(quota.releaseCalls.length, 1);
    assert.equal(quota.settleCalls.length, 0);
    assert.equal(quota.recoveryCalls.length, 0);
    assert.deepEqual(quota.events, ['quota:reserve', 'gemini:generateContent', 'quota:release']);
    console.log('PASS B2-6: Confirmed non-execution failure releases reservation without retry');
  }

  // B2-7. Ambiguous provider failure marks recovery required & sanitizes error details/stack traces
  {
    const quota = createMockQuotaService();
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          quota.events.push('gemini:generateContent');
          geminiCalls += 1;
          const err: any = new Error('ECONNRESET secret-api-key-12345 private project transcript leak');
          err.code = 'ECONNRESET';
          throw err;
        },
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.quotaOutcome, 'recovery_required');
    assert.equal(res.section?.status, 'failed');
    assert.equal(geminiCalls, 1);
    assert.equal(quota.recoveryCalls.length, 1);
    assert.equal(quota.releaseCalls.length, 0);
    assert.equal(quota.settleCalls.length, 0);
    assert.ok(!res.section?.failureReason?.includes('secret-api-key-12345'));
    assert.ok(!res.section?.failureReason?.includes('ECONNRESET'));
    assert.deepEqual(quota.events, ['quota:reserve', 'gemini:generateContent', 'quota:recovery_required']);
    console.log('PASS B2-7: Ambiguous provider failure marks recovery required & sanitizes error details');
  }

  // B2-8. Timeout marks recovery required, does not release, does not retry, & ignores late completion
  {
    const quota = createMockQuotaService();
    let geminiCalls = 0;
    let sawAbort = false;
    const aiClient: GeminiClientLike = {
      models: {
        generateContent(params) {
          quota.events.push('gemini:generateContent');
          geminiCalls += 1;
          params.config?.abortSignal?.addEventListener('abort', () => {
            sawAbort = true;
          });
          // Simulate a provider that resolves AFTER timeoutMs (late completion)
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve({ text: validJsonPayload() });
            }, 80);
          });
        },
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
      timeoutMs: 15,
    });

    // Wait past the 80ms late completion to verify no duplicate settlement occurs
    await new Promise((r) => setTimeout(r, 110));

    assert.equal(sawAbort, true, 'AbortController must signal timeout');
    assert.equal(res.quotaOutcome, 'recovery_required');
    assert.equal(res.section?.status, 'failed');
    assert.equal(geminiCalls, 1);
    assert.equal(quota.recoveryCalls.length, 1);
    assert.equal(quota.releaseCalls.length, 0);
    assert.equal(quota.settleCalls.length, 0);
    console.log('PASS B2-8: Timeout marks recovery required, aborts signal, & prevents late settlement');
  }

  // B2-9. Quota exhaustion produces deterministic fallback without invoking Gemini
  {
    const quota = createMockQuotaService({
      async reserveAiRequest() {
        return {
          ok: false,
          status: 402,
          code: 'AI_REQUEST_LIMIT_EXCEEDED',
          message: 'AI request limit reached (5/5).',
          used: 5,
          limit: 5,
          topupBalance: 0,
        };
      },
    });
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiCalls += 1;
          return { text: validJsonPayload() };
        },
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.quotaOutcome, 'quota_exhausted');
    assert.equal(res.section?.status, 'failed');
    assert.equal(geminiCalls, 0);
    console.log('PASS B2-9: Quota exhaustion produces deterministic fallback without calling Gemini');
  }

  // B2-10. Reservation integrity/authorization failures & settlement failure are NOT swallowed
  {
    let geminiCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          geminiCalls += 1;
          return { text: validJsonPayload() };
        },
      },
    };

    // Authorization failure on reserve
    const authQuota = createMockQuotaService({
      async reserveAiRequest() {
        return {
          ok: false,
          status: 403,
          code: 'SUBSCRIPTION_ENTITLEMENT_INVALID',
          message: 'Paid plan requires a valid active subscription.',
        };
      },
    });
    await assert.rejects(
      () =>
        synthesizeReportIntelligence({
          userId: 'u-1',
          includeAiSynthesis: true,
          reportType: 'project_status',
          scopeId: 'proj-a',
          period,
          authorizedProjectIds: ['proj-a'],
          deterministicIntelligence: sampleDI,
          aiClient,
          quotaService: authQuota.service,
        }),
      (err: any) => err instanceof AiSynthesisAuthorizationError && err.code === 'SUBSCRIPTION_ENTITLEMENT_INVALID'
    );
    assert.equal(geminiCalls, 0);

    // Accounting integrity failure on reserve
    const acctQuota = createMockQuotaService({
      async reserveAiRequest() {
        return {
          ok: false,
          status: 409,
          code: 'AI_QUOTA_STATE_INCONSISTENT',
          message: 'AI usage counters are in an inconsistent state.',
        };
      },
    });
    await assert.rejects(
      () =>
        synthesizeReportIntelligence({
          userId: 'u-1',
          includeAiSynthesis: true,
          reportType: 'project_status',
          scopeId: 'proj-a',
          period,
          authorizedProjectIds: ['proj-a'],
          deterministicIntelligence: sampleDI,
          aiClient,
          quotaService: acctQuota.service,
        }),
      (err: any) => err instanceof AiSynthesisAccountingError && err.code === 'AI_QUOTA_STATE_INCONSISTENT'
    );
    assert.equal(geminiCalls, 0);

    // Settlement failure does not return synthesis as successfully metered
    let parsedOnSettleFailure = false;
    const settleFailClient: GeminiClientLike = {
      models: {
        async generateContent() {
          return {
            get text() {
              parsedOnSettleFailure = true;
              return validJsonPayload();
            },
          };
        },
      },
    };
    const settleFailQuota = createMockQuotaService({
      async settleAiRequest() {
        throw new AiQuotaIntegrityError('Counter corrupt', 'AI_QUOTA_STATE_INCONSISTENT');
      },
    });
    await assert.rejects(
      () =>
        synthesizeReportIntelligence({
          userId: 'u-1',
          includeAiSynthesis: true,
          reportType: 'project_status',
          scopeId: 'proj-a',
          period,
          authorizedProjectIds: ['proj-a'],
          deterministicIntelligence: sampleDI,
          aiClient: settleFailClient,
          quotaService: settleFailQuota.service,
        }),
      (err: any) => err instanceof AiSynthesisAccountingError && err.code === 'AI_QUOTA_STATE_INCONSISTENT'
    );
    assert.equal(parsedOnSettleFailure, false, 'Response must not be parsed if settlement fails');
    console.log('PASS B2-10: Authorization, reservation integrity, & settlement failures surface strongly');
  }

  // B2-11. Mixed valid/invalid output retains valid items with partial status; approval bypass & zero-valid fail
  {
    const quota = createMockQuotaService();
    const mixedClient: GeminiClientLike = {
      models: {
        async generateContent() {
          return {
            text: JSON.stringify({
              conclusions: [
                {
                  conclusionId: 'c-valid',
                  category: 'execution_risk',
                  statement: 'Security Audit is overdue in proj-a.',
                  origin: 'ai_interpretation',
                  projectId: 'proj-a',
                  supportingEvidenceIds: [evA1],
                  interpretationConfidence: 'medium',
                  limitations: [],
                },
                {
                  conclusionId: 'c-invalid',
                  category: 'execution_risk',
                  statement: 'Fake citation.',
                  origin: 'ai_interpretation',
                  projectId: 'proj-a',
                  supportingEvidenceIds: ['ev_fake'],
                  interpretationConfidence: 'medium',
                  limitations: [],
                },
              ],
              recommendations: [
                {
                  recommendationId: 'r-bypass',
                  projectId: 'proj-a',
                  proposedAction: 'Bypass approval.',
                  rationale: 'Test.',
                  supportingEvidenceIds: [evA1],
                  expectedOutcomeHypothesis: 'Hypothesis: test.',
                  priority: 'high',
                  priorityJustification: 'Test.',
                  limitations: [],
                  requiresHumanApproval: false,
                },
              ],
            }),
          };
        },
      },
    };

    const mixedRes = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient: mixedClient,
      quotaService: quota.service,
    });
    assert.equal(mixedRes.quotaOutcome, 'settled');
    assert.equal(mixedRes.section?.status, 'partial');
    assert.equal(mixedRes.section?.conclusions.length, 1);
    assert.equal(mixedRes.section?.recommendations.length, 0);
    assert.ok((mixedRes.validationRejectedReasons?.length || 0) >= 2);
    assert.ok(mixedRes.section?.limitations.some((l) => l.includes('rejected')));

    // Zero valid output -> failed
    const quota2 = createMockQuotaService();
    const zeroClient: GeminiClientLike = {
      models: {
        async generateContent() {
          return { text: JSON.stringify({ conclusions: [], recommendations: [] }) };
        },
      },
    };
    const zeroRes = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient: zeroClient,
      quotaService: quota2.service,
    });
    assert.equal(zeroRes.quotaOutcome, 'settled');
    assert.equal(zeroRes.section?.status, 'failed');
    console.log('PASS B2-11: Mixed valid/invalid partial retention, approval guard, & zero-valid failure verified');
  }

  // B2-12. Synchronous confirmed non-execution & synchronous ambiguous throws from generateContent()
  {
    // Sync confirmed non-execution throw -> releaseAiRequest, no settle, no retry
    const syncReleaseQuota = createMockQuotaService();
    let syncNonExecCalls = 0;
    const syncNonExecClient: GeminiClientLike = {
      models: {
        generateContent() {
          syncReleaseQuota.events.push('gemini:generateContent_sync_throw');
          syncNonExecCalls += 1;
          const err: any = new Error('Sync invalid input');
          err.code = 'INVALID_AI_INPUT';
          throw err;
        },
      },
    };
    const syncNonExecRes = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient: syncNonExecClient,
      quotaService: syncReleaseQuota.service,
    });
    assert.equal(syncNonExecRes.quotaOutcome, 'released');
    assert.equal(syncNonExecRes.section?.status, 'failed');
    assert.equal(syncNonExecCalls, 1);
    assert.equal(syncReleaseQuota.releaseCalls.length, 1);
    assert.equal(syncReleaseQuota.settleCalls.length, 0);
    assert.equal(syncReleaseQuota.recoveryCalls.length, 0);
    assert.deepEqual(syncReleaseQuota.events, [
      'quota:reserve',
      'gemini:generateContent_sync_throw',
      'quota:release',
    ]);

    // Sync ambiguous throw -> markAiReservationRecoveryRequired, no settle, no release, no retry, sanitized message
    const syncAmbigQuota = createMockQuotaService();
    let syncAmbigCalls = 0;
    const syncAmbigClient: GeminiClientLike = {
      models: {
        generateContent() {
          syncAmbigQuota.events.push('gemini:generateContent_sync_throw');
          syncAmbigCalls += 1;
          throw new Error('Sync SDK crash with secret-token-xyz');
        },
      },
    };
    const syncAmbigRes = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-a',
      period,
      authorizedProjectIds: ['proj-a'],
      deterministicIntelligence: sampleDI,
      aiClient: syncAmbigClient,
      quotaService: syncAmbigQuota.service,
    });
    assert.equal(syncAmbigRes.quotaOutcome, 'recovery_required');
    assert.equal(syncAmbigRes.section?.status, 'failed');
    assert.ok(!syncAmbigRes.section?.failureReason?.includes('secret-token-xyz'));
    assert.equal(syncAmbigCalls, 1);
    assert.equal(syncAmbigQuota.recoveryCalls.length, 1);
    assert.equal(syncAmbigQuota.releaseCalls.length, 0);
    assert.equal(syncAmbigQuota.settleCalls.length, 0);
    assert.deepEqual(syncAmbigQuota.events, [
      'quota:reserve',
      'gemini:generateContent_sync_throw',
      'quota:recovery_required',
    ]);
    console.log('PASS B2-12: Synchronous confirmed non-execution & ambiguous throws handled with exact lifecycle order');
  }

  // B2-13. maxOutputTokens bound enforcement on actual generateContent() config
  {
    const tokenCases: Array<{ input: number | undefined; expected: number }> = [
      { input: undefined, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: 99999, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: 0, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: -50, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: Number.NaN, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: Number.POSITIVE_INFINITY, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: Number.NEGATIVE_INFINITY, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: 0.4, expected: REPORT_AI_SYNTHESIS_MAX_OUTPUT_TOKENS },
      { input: 1024.8, expected: 1024 },
      { input: 512, expected: 512 },
    ];

    for (const tc of tokenCases) {
      const quota = createMockQuotaService();
      let actualMaxTokens: unknown;
      const aiClient: GeminiClientLike = {
        models: {
          async generateContent(params) {
            actualMaxTokens = params.config?.maxOutputTokens;
            return { text: validJsonPayload() };
          },
        },
      };
      await synthesizeReportIntelligence({
        userId: 'u-1',
        includeAiSynthesis: true,
        reportType: 'project_status',
        scopeId: 'proj-a',
        period,
        authorizedProjectIds: ['proj-a'],
        deterministicIntelligence: sampleDI,
        aiClient,
        quotaService: quota.service,
        maxOutputTokens: tc.input,
      });
      assert.equal(
        actualMaxTokens,
        tc.expected,
        `maxOutputTokens=${String(tc.input)} should resolve to ${tc.expected}, got ${String(actualMaxTokens)}`
      );
    }
    console.log('PASS B2-13: maxOutputTokens clamping and invalid-value fallback verified on generateContent() config');
  }

  console.log('=== ALL WS2 PHASE 5D.2 (BATCH 2) TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
