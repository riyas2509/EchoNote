/**
 * tests/test_ws2_phase5f2_batch1_outcome_contract.ts
 *
 * EchoNote — Workstream 2, Phase 5F.2, Batch 1
 * Verifies typed ReportAiStatus / ReportAiReason outcomeReason mapping
 * across all terminal paths of synthesizeReportIntelligence().
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReportAiEvidenceCatalog,
  synthesizeReportIntelligence,
  type GeminiClientLike,
  type ReportAiQuotaServiceLike,
} from '../lib/reportAiSynthesis.ts';
import type {
  ReportAiReason,
  ReportDeterministicIntelligence,
  ReportIntelligencePeriod,
} from '../types.ts';

const PERIOD: ReportIntelligencePeriod = {
  observationMode: 'current_state_snapshot',
  referenceDate: '2026-12-13',
  timezone: 'UTC',
  historicalComparisonSupported: false,
  startDate: '2026-11-13',
  endDate: '2026-12-13',
};

function makeDeterministicIntelligence(opts?: {
  status?: 'complete' | 'partial' | 'truncated';
  isTruncated?: boolean;
}): ReportDeterministicIntelligence {
  const status = opts?.status ?? 'complete';
  const isTruncated = opts?.isTruncated ?? false;
  return {
    executionSignals: {
      status,
      period: PERIOD,
      totalSignals: 1,
      byType: {
        overdue_task: 1,
        due_soon_task: 0,
        blocked_task: 0,
        unassigned_task: 0,
        stale_task: 0,
        decision_without_follow_up_task: 0,
      },
      signals: [
        {
          signalId: 'sig-1',
          signalType: 'overdue_task',
          projectId: 'proj-1',
          sourceTaskId: 'task-1',
          title: 'Overdue deliverable',
          evidence: 'Task is overdue by 3 days.',
          severity: 'high',
          classification: 'deterministic_finding',
          reportingPeriod: PERIOD,
        } as any,
      ],
      limitations: isTruncated ? ['Bounded collection'] : [],
      warnings: isTruncated ? ['Truncated'] : [],
    },
    riskEvaluation: {
      status: 'complete',
      period: PERIOD,
      totalRisks: 0,
      byType: {},
      bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
      risks: [],
      historicalDataLimitations: [],
      warnings: [],
    },
  };
}

function makeMockQuota(opts?: { limitExceeded?: boolean }) {
  const calls: string[] = [];
  const service: ReportAiQuotaServiceLike = {
    async reserveAiRequest() {
      calls.push('reserve');
      if (opts?.limitExceeded) {
        return {
          ok: false,
          status: 402,
          code: 'AI_REQUEST_LIMIT_EXCEEDED',
          message: 'Limit reached',
          used: 10,
          limit: 10,
          topupBalance: 0,
        };
      }
      return {
        ok: true,
        reservationId: 'res-1',
        operationId: 'op-1',
        alreadySettled: false,
        source: 'monthly',
      };
    },
    async settleAiRequest() {
      calls.push('settle');
      return { settled: true, alreadySettled: false };
    },
    async releaseAiRequest() {
      calls.push('release');
      return { released: true, alreadyReleased: false };
    },
    async markAiReservationRecoveryRequired() {
      calls.push('recovery_required');
    },
  };
  return { service, calls };
}

function makeValidPayload(evidenceId: string, extraBadItem = false): string {
  const conclusions: any[] = [
    {
      conclusionId: 'conc-1',
      category: 'execution_signal',
      statement: 'Overdue deliverable requires attention.',
      origin: 'ai_interpretation',
      projectId: 'proj-1',
      supportingEvidenceIds: [evidenceId],
      interpretationConfidence: 'medium',
      limitations: ['Advisory only.'],
    },
  ];
  if (extraBadItem) {
    conclusions.push({
      conclusionId: 'conc-bad',
      category: 'execution_signal',
      statement: 'Fabricated citation claim.',
      origin: 'ai_interpretation',
      projectId: 'proj-1',
      supportingEvidenceIds: ['nonexistent-ev-id'],
      interpretationConfidence: 'high',
      limitations: ['Invalid.'],
    });
  }
  return JSON.stringify({
    conclusions,
    recommendations: [
      {
        recommendationId: 'rec-1',
        projectId: 'proj-1',
        proposedAction: 'Review overdue task owner and due date.',
        rationale: 'Grounded in sig-1.',
        supportingEvidenceIds: [evidenceId],
        expectedOutcomeHypothesis: 'Hypothesis: reviewing owner may unblock delivery.',
        priority: 'high',
        priorityJustification: 'High severity signal.',
        limitations: ['Requires human approval.'],
        requiresHumanApproval: true,
      },
    ],
  });
}

const ALLOWED_REASONS = new Set<ReportAiReason>([
  'quota_exhausted',
  'provider_unconfigured',
  'insufficient_evidence',
  'provider_timeout',
  'provider_non_execution',
  'provider_error',
  'malformed_output',
  'validation_failed',
  'partial_validation',
  'truncated_data',
  'unsupported_report_type',
]);

describe('Workstream 2 Phase 5F.2 Batch 1 — outcomeReason contract', () => {
  it('omits outcomeReason when includeAiSynthesis is explicitly false', async () => {
    const quota = makeMockQuota();
    let providerCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          providerCalls += 1;
          return { text: '{}' };
        },
      },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: false,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'not_opted_in');
    assert.equal(res.section, undefined);
    assert.equal(res.outcomeReason, undefined);
    assert.equal(res.quotaOutcome, 'not_attempted');
    assert.equal(providerCalls, 0);
    assert.deepEqual(quota.calls, []);
  });

  it('skips synthesis and omits outcomeReason when includeAiSynthesis property is omitted', async () => {
    const quota = makeMockQuota();
    let providerCalls = 0;
    const aiClient: GeminiClientLike = {
      models: {
        async generateContent() {
          providerCalls += 1;
          return { text: '{}' };
        },
      },
    };
    const input = {
      userId: 'u-1',
      reportType: 'project_status' as const,
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient,
      quotaService: quota.service,
    };
    assert.equal('includeAiSynthesis' in input, false, 'includeAiSynthesis must be completely omitted');

    const res = await synthesizeReportIntelligence(input);
    assert.equal(res.attempted, false);
    assert.equal(res.skippedReason, 'not_opted_in');
    assert.equal(res.quotaOutcome, 'not_attempted');
    assert.equal(res.section, undefined);
    assert.equal(res.outcomeReason, undefined);
    assert.equal(providerCalls, 0, 'AI provider must not be invoked');
    assert.deepEqual(quota.calls, [], 'no quota reservation, settlement, release, or recovery may occur');
  });

  it('maps empty evidence catalog to insufficient_data / insufficient_evidence', async () => {
    const quota = makeMockQuota();
    const emptyDI = makeDeterministicIntelligence();
    emptyDI.executionSignals!.signals = [];
    emptyDI.executionSignals!.totalSignals = 0;

    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: emptyDI,
      quotaService: quota.service,
    });
    assert.equal(res.section?.status, 'insufficient_data');
    assert.equal(res.outcomeReason, 'insufficient_evidence');
    assert.equal(res.quotaOutcome, 'not_attempted');
  });

  it('maps unavailable AI provider to failed / provider_unconfigured', async () => {
    const quota = makeMockQuota();
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient: null,
      quotaService: quota.service,
    });
    assert.equal(res.section?.status, 'failed');
    assert.equal(res.outcomeReason, 'provider_unconfigured');
    assert.equal(res.quotaOutcome, 'not_attempted');
  });

  it('maps quota exhaustion to failed / quota_exhausted', async () => {
    const quota = makeMockQuota({ limitExceeded: true });
    const aiClient: GeminiClientLike = {
      models: { async generateContent() { throw new Error('must not be called'); } },
    };
    const res = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient,
      quotaService: quota.service,
    });
    assert.equal(res.section?.status, 'failed');
    assert.equal(res.outcomeReason, 'quota_exhausted');
    assert.equal(res.quotaOutcome, 'quota_exhausted');
  });

  it('maps confirmed non-execution, timeout, and ambiguous provider errors without leaking raw text', async () => {
    // 1. Confirmed non-execution
    const q1 = makeMockQuota();
    const resNonExec = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient: {
        models: {
          async generateContent() {
            const err: any = new Error('Sensitive internal prompt failure secret-key-123');
            err.code = 'INVALID_AI_INPUT';
            throw err;
          },
        },
      },
      quotaService: q1.service,
    });
    assert.equal(resNonExec.section?.status, 'failed');
    assert.equal(resNonExec.outcomeReason, 'provider_non_execution');
    assert.equal(resNonExec.quotaOutcome, 'released');

    // 2. Timeout
    const q2 = makeMockQuota();
    const resTimeout = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      timeoutMs: 15,
      aiClient: {
        models: {
          async generateContent(params) {
            return await new Promise((resolve) => {
              const t = setTimeout(() => resolve({ text: '{}' }), 200);
              params.config?.abortSignal?.addEventListener('abort', () => clearTimeout(t));
            });
          },
        },
      },
      quotaService: q2.service,
    });
    assert.equal(resTimeout.section?.status, 'failed');
    assert.equal(resTimeout.outcomeReason, 'provider_timeout');
    assert.equal(resTimeout.quotaOutcome, 'recovery_required');

    // 3. Ambiguous provider error
    const q3 = makeMockQuota();
    const resAmbig = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient: {
        models: {
          async generateContent() {
            const err: any = new Error('ECONNRESET internal-secret-token-xyz');
            err.code = 'ECONNRESET';
            throw err;
          },
        },
      },
      quotaService: q3.service,
    });
    assert.equal(resAmbig.section?.status, 'failed');
    assert.equal(resAmbig.outcomeReason, 'provider_error');
    assert.equal(resAmbig.quotaOutcome, 'recovery_required');
    assert.ok(ALLOWED_REASONS.has(resAmbig.outcomeReason!));
    assert.equal(JSON.stringify(resAmbig).includes('internal-secret-token-xyz'), false);
  });

  it('maps malformed output and all-rejected validation output to malformed_output and validation_failed', async () => {
    const q1 = makeMockQuota();
    const resMalformed = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient: { models: { async generateContent() { return { text: '{bad-json' }; } } },
      quotaService: q1.service,
    });
    assert.equal(resMalformed.section?.status, 'failed');
    assert.equal(resMalformed.outcomeReason, 'malformed_output');
    assert.equal(resMalformed.quotaOutcome, 'settled');

    const q2 = makeMockQuota();
    const resRejected = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: makeDeterministicIntelligence(),
      aiClient: {
        models: {
          async generateContent() {
            return { text: JSON.stringify({ conclusions: [], recommendations: [] }) };
          },
        },
      },
      quotaService: q2.service,
    });
    assert.equal(resRejected.section?.status, 'failed');
    assert.equal(resRejected.outcomeReason, 'validation_failed');
    assert.equal(resRejected.quotaOutcome, 'settled');
  });

  it('maps complete, partial_validation, incomplete-evidence partial, and truncated outputs accurately', async () => {
    const diComplete = makeDeterministicIntelligence();
    const catalog = buildReportAiEvidenceCatalog({
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: diComplete,
    });
    const evId = catalog.items[0].evidenceId;

    // 1. Complete -> no outcomeReason
    const q1 = makeMockQuota();
    const resComplete = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: diComplete,
      aiClient: { models: { async generateContent() { return { text: makeValidPayload(evId, false) }; } } },
      quotaService: q1.service,
    });
    assert.equal(resComplete.section?.status, 'complete');
    assert.equal(resComplete.outcomeReason, undefined);
    assert.equal(resComplete.quotaOutcome, 'settled');

    // 2. Partial due to rejected content -> partial_validation
    const q2 = makeMockQuota();
    const resPartialVal = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: diComplete,
      aiClient: { models: { async generateContent() { return { text: makeValidPayload(evId, true) }; } } },
      quotaService: q2.service,
    });
    assert.equal(resPartialVal.section?.status, 'partial');
    assert.equal(resPartialVal.outcomeReason, 'partial_validation');

    // 3. Partial due to incomplete evidence without truncation -> insufficient_evidence
    const diPartial = makeDeterministicIntelligence({ status: 'partial', isTruncated: false });
    const q3 = makeMockQuota();
    const resPartialInc = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: diPartial,
      aiClient: { models: { async generateContent() { return { text: makeValidPayload(evId, false) }; } } },
      quotaService: q3.service,
    });
    assert.equal(resPartialInc.section?.status, 'partial');
    assert.equal(resPartialInc.outcomeReason, 'insufficient_evidence');

    // 4. Precedence: both rejected content AND incomplete evidence -> partial_validation
    const q4 = makeMockQuota();
    const resBoth = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: diPartial,
      aiClient: { models: { async generateContent() { return { text: makeValidPayload(evId, true) }; } } },
      quotaService: q4.service,
    });
    assert.equal(resBoth.section?.status, 'partial');
    assert.equal(resBoth.outcomeReason, 'partial_validation');

    // 5. Truncated evidence with valid output -> truncated / truncated_data
    const diTrunc = makeDeterministicIntelligence({ status: 'truncated', isTruncated: true });
    const q5 = makeMockQuota();
    const resTrunc = await synthesizeReportIntelligence({
      userId: 'u-1',
      includeAiSynthesis: true,
      reportType: 'project_status',
      scopeId: 'proj-1',
      period: PERIOD,
      authorizedProjectIds: ['proj-1'],
      deterministicIntelligence: diTrunc,
      isTruncated: true,
      aiClient: { models: { async generateContent() { return { text: makeValidPayload(evId, false) }; } } },
      quotaService: q5.service,
    });
    assert.equal(resTrunc.section?.status, 'truncated');
    assert.equal(resTrunc.outcomeReason, 'truncated_data');
  });
});
