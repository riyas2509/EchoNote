/**
 * tests/test_ws2_phase5f2_batch2_ai_headers_and_incorporation.ts
 *
 * EchoNote — Workstream 2, Phase 5F.2, Batch 2
 * Unit & structural verification for:
 * - Export incorporation callback contract across all 4 eligible builders
 * - Exact rendered conclusions/recommendations counting
 * - Zero-rendered-item handling, callback error safety, and serialization failure safety
 * - OOXML structural validity of generated XLSX/PPTX buffers
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import pptxgen from 'pptxgenjs';
import {
  generateProjectStatusExcel,
  generateProjectStatusPowerPoint,
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
  type ReportAiIncorporationSummary,
} from '../services/reportService.ts';
import type {
  ManagementReviewData,
  ProjectReportData,
  ReportAiSynthesisSection,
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

function makeAiSection(overrides?: Partial<ReportAiSynthesisSection>): ReportAiSynthesisSection {
  return {
    status: 'complete',
    period: PERIOD,
    conclusions: [
      {
        conclusionId: 'conc-1',
        category: 'execution_signal',
        statement: 'Authorized project evidence indicates one overdue deliverable.',
        origin: 'ai_interpretation',
        projectId: 'proj-1',
        supportingEvidenceIds: ['ev-1'],
        reportingPeriod: PERIOD,
        evidenceStrength: 'medium',
        interpretationConfidence: 'medium',
        limitations: ['Advisory only.'],
      },
      {
        conclusionId: 'conc-2',
        category: 'risk_finding',
        statement: 'Delivery risk is concentrated in blocked prerequisite tasks.',
        origin: 'ai_interpretation',
        projectId: 'proj-1',
        supportingEvidenceIds: ['ev-2'],
        reportingPeriod: PERIOD,
        evidenceStrength: 'medium',
        interpretationConfidence: 'medium',
        limitations: ['Advisory only.'],
      },
    ],
    recommendations: [
      {
        recommendationId: 'rec-1',
        projectId: 'proj-1',
        proposedAction: 'Review overdue task owner and due date.',
        rationale: 'Grounded in ev-1.',
        supportingEvidenceIds: ['ev-1'],
        expectedOutcomeHypothesis: 'Hypothesis: reviewing owner may unblock delivery.',
        priority: 'high',
        priorityJustification: 'High severity signal.',
        limitations: ['Requires human approval.'],
        requiresHumanApproval: true,
      },
    ],
    limitations: ['Advisory synthesis.'],
    warnings: [],
    ...overrides,
  };
}

function makeProjectData(aiSynthesis?: ReportAiSynthesisSection): ProjectReportData {
  return {
    projectId: 'proj-1',
    projectName: 'Batch 2 Verification Project',
    reportingDate: '2026-12-13',
    metrics: {
      totalTasks: 2,
      completedTasks: 1,
      inProgressTasks: 1,
      pendingTasks: 0,
      overdueTasks: 1,
      blockedTasks: 0,
      tasksWithoutDeadline: 0,
      tasksDueNext7Days: 0,
    },
    tasks: [
      {
        id: 't-1',
        title: 'Task One',
        assigneeName: 'Alice',
        assigneeEmail: 'alice@example.com',
        status: 'completed',
        priority: 'medium',
        dueDate: '2026-12-10',
        isOverdue: false,
        blockingPrerequisitesCount: 0,
      },
      {
        id: 't-2',
        title: 'Task Two',
        assigneeName: 'Bob',
        assigneeEmail: 'bob@example.com',
        status: 'in_progress',
        priority: 'high',
        dueDate: '2026-12-11',
        isOverdue: true,
        blockingPrerequisitesCount: 0,
      },
    ],
    meetings: [],
    decisions: [],
    outstandingActionItems: [],
    ...(aiSynthesis ? { aiSynthesis } : {}),
  };
}

function makeManagementData(aiSynthesis?: ReportAiSynthesisSection): ManagementReviewData {
  return {
    projectId: 'portfolio',
    projectName: 'Batch 2 Portfolio',
    generatedAt: '2026-12-13T00:00:00.000Z',
    reportingPeriod: { startDate: '2026-11-13', endDate: '2026-12-13' },
    metrics: {
      totalTasks: 2,
      completedTasks: 1,
      inProgressTasks: 1,
      pendingTasks: 0,
      overdueTasks: 1,
      blockedTasks: 0,
      tasksWithoutDeadline: 0,
      tasksDueNext7Days: 0,
    },
    executiveSummary: ['Portfolio summary item.'],
    overdueCommitments: [],
    blockersAndRisks: [],
    keyDecisions: [],
    majorMilestones: [],
    sourceMeetings: [],
    ...(aiSynthesis ? { aiSynthesis } : {}),
  };
}

async function assertValidXlsxBuffer(buf: Buffer): Promise<ExcelJS.Workbook> {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 0, 'Expected non-empty XLSX Buffer');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  assert.ok(wb.worksheets.length > 0, 'Expected at least one worksheet');
  return wb;
}

async function assertValidPptxBuffer(buf: Buffer): Promise<JSZip> {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 0, 'Expected non-empty PPTX Buffer');
  const zip = await JSZip.loadAsync(buf);
  const slideFiles = Object.keys(zip.files).filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k));
  assert.ok(slideFiles.length > 0, 'Expected at least one slide XML in PPTX');
  return zip;
}

describe('Workstream 2 Phase 5F.2 Batch 2 — Builder incorporation callback & OOXML verification', () => {
  it('preserves 1-argument positional compatibility across all 4 builders', async () => {
    const pXlsx = await generateProjectStatusExcel(makeProjectData());
    const pPptx = await generateProjectStatusPowerPoint(makeProjectData());
    const mXlsx = await generateManagementReviewExcel(makeManagementData());
    const mPptx = await generateManagementReviewPowerPoint(makeManagementData());

    await assertValidXlsxBuffer(pXlsx);
    await assertValidPptxBuffer(pPptx);
    await assertValidXlsxBuffer(mXlsx);
    await assertValidPptxBuffer(mPptx);
  });

  it('reports exact rendered counts and incorporated=true when AI content is rendered in all 4 builders', async () => {
    const ai = makeAiSection();
    const builders = [
      { name: 'project_status xlsx', run: (cb: (s: ReportAiIncorporationSummary) => void) => generateProjectStatusExcel(makeProjectData(ai), { onAiSynthesisIncorporated: cb }), isXlsx: true },
      { name: 'project_status pptx', run: (cb: (s: ReportAiIncorporationSummary) => void) => generateProjectStatusPowerPoint(makeProjectData(ai), { onAiSynthesisIncorporated: cb }), isXlsx: false },
      { name: 'management_review xlsx', run: (cb: (s: ReportAiIncorporationSummary) => void) => generateManagementReviewExcel(makeManagementData(ai), { onAiSynthesisIncorporated: cb }), isXlsx: true },
      { name: 'management_review pptx', run: (cb: (s: ReportAiIncorporationSummary) => void) => generateManagementReviewPowerPoint(makeManagementData(ai), { onAiSynthesisIncorporated: cb }), isXlsx: false },
    ];

    for (const b of builders) {
      const summaries: ReportAiIncorporationSummary[] = [];
      const buf = await b.run((s) => summaries.push(s));
      assert.equal(summaries.length, 1, `${b.name}: callback must run exactly once`);
      assert.deepEqual(summaries[0], {
        aiSectionPresent: true,
        renderedConclusionsCount: 2,
        renderedRecommendationsCount: 1,
        totalRenderedItems: 3,
        incorporated: true,
      }, `${b.name}: exact incorporation counts mismatch`);
      if (b.isXlsx) {
        const wb = await assertValidXlsxBuffer(buf);
        assert.ok(wb.getWorksheet('AI Conclusions'), `${b.name}: AI Conclusions sheet missing`);
        assert.ok(wb.getWorksheet('AI Recommendations'), `${b.name}: AI Recommendations sheet missing`);
      } else {
        await assertValidPptxBuffer(buf);
      }
    }
  });

  it('reports incorporated=false and zero counts when AI section is absent or has zero rendered items', async () => {
    const emptyAi = makeAiSection({ status: 'complete', conclusions: [], recommendations: [] });

    for (const ai of [undefined, emptyAi]) {
      const summariesXlsx: ReportAiIncorporationSummary[] = [];
      const xBuf = await generateProjectStatusExcel(makeProjectData(ai), {
        onAiSynthesisIncorporated: (s) => summariesXlsx.push(s),
      });
      await assertValidXlsxBuffer(xBuf);
      assert.equal(summariesXlsx.length, 1);
      assert.equal(summariesXlsx[0].aiSectionPresent, Boolean(ai));
      assert.equal(summariesXlsx[0].renderedConclusionsCount, 0);
      assert.equal(summariesXlsx[0].renderedRecommendationsCount, 0);
      assert.equal(summariesXlsx[0].totalRenderedItems, 0);
      assert.equal(summariesXlsx[0].incorporated, false);

      const summariesPptx: ReportAiIncorporationSummary[] = [];
      const pBuf = await generateProjectStatusPowerPoint(makeProjectData(ai), {
        onAiSynthesisIncorporated: (s) => summariesPptx.push(s),
      });
      await assertValidPptxBuffer(pBuf);
      assert.equal(summariesPptx.length, 1);
      assert.equal(summariesPptx[0].aiSectionPresent, Boolean(ai));
      assert.equal(summariesPptx[0].totalRenderedItems, 0);
      assert.equal(summariesPptx[0].incorporated, false);
    }
  });

  it('does not corrupt or fail an otherwise valid export when the callback throws', async () => {
    const ai = makeAiSection();
    const xBuf = await generateProjectStatusExcel(makeProjectData(ai), {
      onAiSynthesisIncorporated: () => {
        throw new Error('Simulated callback error');
      },
    });
    await assertValidXlsxBuffer(xBuf);

    const pBuf = await generateProjectStatusPowerPoint(makeProjectData(ai), {
      onAiSynthesisIncorporated: () => {
        throw new Error('Simulated callback error');
      },
    });
    await assertValidPptxBuffer(pBuf);
  });

  it('does NOT invoke incorporation callback if Excel serialization fails', async () => {
    const ai = makeAiSection();
    const originalWriteBuffer = ExcelJS.Workbook.prototype as any;
    const origXlsxDescriptor = Object.getOwnPropertyDescriptor(originalWriteBuffer, 'xlsx');
    let callbackCalls = 0;

    // Intercept workbook.xlsx getter to simulate writeBuffer failure
    Object.defineProperty(originalWriteBuffer, 'xlsx', {
      configurable: true,
      get() {
        return {
          async writeBuffer() {
            throw new Error('Simulated XLSX writeBuffer failure');
          },
        };
      },
    });

    try {
      await assert.rejects(
        () =>
          generateProjectStatusExcel(makeProjectData(ai), {
            onAiSynthesisIncorporated: () => {
              callbackCalls += 1;
            },
          }),
        /Simulated XLSX writeBuffer failure/
      );
      assert.equal(callbackCalls, 0, 'Callback must not run when Excel serialization fails');
    } finally {
      if (origXlsxDescriptor) {
        Object.defineProperty(originalWriteBuffer, 'xlsx', origXlsxDescriptor);
      } else {
        delete (originalWriteBuffer as any).xlsx;
      }
    }
  });

  it('does NOT invoke incorporation callback if PowerPoint serialization fails', async () => {
    const ai = makeAiSection();
    const PptxProto: any = ((pptxgen as any).default || pptxgen).prototype;
    const origWrite = PptxProto.write;
    let callbackCalls = 0;

    PptxProto.write = async () => {
      throw new Error('Simulated PPTX write failure');
    };

    try {
      await assert.rejects(
        () =>
          generateProjectStatusPowerPoint(makeProjectData(ai), {
            onAiSynthesisIncorporated: () => {
              callbackCalls += 1;
            },
          }),
        /Simulated PPTX write failure/
      );
      assert.equal(callbackCalls, 0, 'Callback must not run when PowerPoint serialization fails');
    } finally {
      PptxProto.write = origWrite;
    }
  });
});
