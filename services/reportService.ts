/**
 * AH.184 — Report Generation Service for PowerPoint (.pptx) and Excel (.xlsx)
 *
 * Provides deterministic, structured generation of:
 * 1. Meeting Summary Reports
 * 2. Project Status Reports
 * 3. Management Review Reports
 *
 * Implements security hardening:
 * - Spreadsheet Formula Injection Prevention (sanitizes '=', '+', '-', '@', '\t', '\r')
 * - Type-safe cell population with frozen header rows and auto-filters
 * - Presentation styling with title slides, metrics summaries, tables, and pagination
 */

import ExcelJS from 'exceljs';
import pptxgen from 'pptxgenjs';
import {
  MeetingReportData,
  ProjectReportData,
  ManagementReviewData,
  ReportDeterministicIntelligence,
  ReportAiSynthesisSection,
  ReportProvenanceMetadata,
  ReportIntelligencePeriod,
  ReportInsightEvidence,
  ReportInsightClassification,
  ReportEvidenceLocator
} from '../types.ts';
import {
  computeExecutionMetrics,
  getUtcTodayStartMs,
  isActiveTask,
  isTaskOverdue
} from '../lib/executionMetrics.ts';

// Robust constructor resolution across ESM and CommonJS runtimes
const PptxGenClass: any = (pptxgen as any).default || pptxgen;

// EchoNote Brand Colors
const BRAND_PRIMARY = '0F172A'; // Slate 900
const BRAND_ACCENT = '2563EB';  // Blue 600
const BRAND_BG = 'F8FAFC';      // Slate 50
const BRAND_SUCCESS = '10B981'; // Emerald 500
const BRAND_WARNING = 'F59E0B'; // Amber 500
const BRAND_DANGER = 'EF4444';  // Red 500
const BRAND_MUTED = '64748B';   // Slate 500

/**
 * Sanitizes untrusted user text to prevent spreadsheet formula injection.
 * If text starts with optional leading whitespace followed by dangerous characters
 * ('=', '+', '-', '@', '\t', '\r'), prepends a single apostrophe (') so spreadsheet
 * software evaluates it strictly as text.
 */
export function sanitizeSpreadsheetText(value: any): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[\s]*[=\+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Enables text wrapping and sets readable row heights for multiline or long text cells.
 */
function applyWrappedRowSizing(
  sheet: ExcelJS.Worksheet,
  textColIndices: number[],
  minHeight = 20
): void {
  const MAX_ROW_HEIGHT = 240;
  const heightCappedRowNumbers: number[] = [];

  sheet.eachRow((row, rowNumber) => {
    let maxLines = 1;
    const labelCell = row.getCell(1);
    labelCell.alignment = {
      ...(labelCell.alignment || {}),
      wrapText: true,
      vertical: rowNumber === 1 ? 'middle' : 'top',
    };
    textColIndices.forEach((colIdx) => {
      const cell = row.getCell(colIdx);
      cell.alignment = {
        ...(cell.alignment || {}),
        wrapText: true,
        vertical: rowNumber === 1 ? 'middle' : 'top',
      };
      if (rowNumber > 1 && cell.value !== null && cell.value !== undefined) {
        const text = typeof cell.value === 'object' ? '' : String(cell.value);
        if (text.length > 0) {
          const colWidth = Math.max(12, Number(sheet.getColumn(colIdx).width) || 30);
          const charsPerLine = Math.max(10, Math.floor(colWidth * 0.9));
          const paragraphs = text.split(/\r?\n/);
          let lines = 0;
          for (const p of paragraphs) {
            lines += Math.max(1, Math.ceil(p.length / charsPerLine));
          }
          if (lines > maxLines) maxLines = lines;
        }
      }
    });
    if (rowNumber > 1 && maxLines > 1) {
      const desiredHeight = Math.max(minHeight, maxLines * 15 + 6);
      if (desiredHeight > MAX_ROW_HEIGHT) {
        heightCappedRowNumbers.push(rowNumber);
        row.height = MAX_ROW_HEIGHT;
      } else {
        row.height = desiredHeight;
      }
    }
  });

  if (heightCappedRowNumbers.length > 0) {
    const noticeText = `Row(s) ${heightCappedRowNumbers.join(', ')} exceed the ${MAX_ROW_HEIGHT}pt spreadsheet row-height display cap; full cell values are preserved.`;
    const noticeRow = sheet.addRow([]);
    noticeRow.getCell(1).value = 'Display Notice';
    noticeRow.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    // Place notice text in the widest text column (excluding column 1) for readability
    const candidateCols = textColIndices.filter((c) => c > 1);
    const targetCol = candidateCols.length > 0
      ? candidateCols.reduce((best, col) =>
          (Number(sheet.getColumn(col).width) || 0) > (Number(sheet.getColumn(best).width) || 0) ? col : best,
        candidateCols[0])
      : 2;
    noticeRow.getCell(targetCol).value = noticeText;
    noticeRow.font = { italic: true, color: { argb: `FF${BRAND_MUTED}` } };
    noticeRow.getCell(targetCol).alignment = { wrapText: true, vertical: 'top' };
    const noticeColWidth = Math.max(12, Number(sheet.getColumn(targetCol).width) || 30);
    const noticeCharsPerLine = Math.max(10, Math.floor(noticeColWidth * 0.9));
    const noticeLines = Math.max(1, Math.ceil(noticeText.length / noticeCharsPerLine));
    noticeRow.height = Math.min(180, Math.max(30, noticeLines * 15 + 8));
  }
}

// ============================================================================
// EXCEL REPORT BUILDERS
// ============================================================================

function toExcelDateOrText(value: string | undefined | null, fallback = '-'): Date | string {
  if (!value) return fallback;
  const trimmed = String(value).trim();
  if (!trimmed) return fallback;
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const d = new Date(trimmed);
    if (!isNaN(d.getTime())) return d;
  }
  return sanitizeSpreadsheetText(trimmed);
}

function addOverdueConditionalFormatting(sheet: ExcelJS.Worksheet, ref: string): void {
  sheet.addConditionalFormatting({
    ref,
    rules: [
      {
        type: 'containsText',
        operator: 'containsText',
        text: 'YES',
        priority: 1,
        style: {
          fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFEE2E2' } },
          font: { bold: true, color: { argb: 'FFB91C1C' } }
        }
      }
    ]
  });
}

function addSeverityConditionalFormatting(sheet: ExcelJS.Worksheet, ref: string): void {
  sheet.addConditionalFormatting({
    ref,
    rules: [
      {
        type: 'containsText',
        operator: 'containsText',
        text: 'urgent',
        priority: 1,
        style: {
          fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFEE2E2' } },
          font: { bold: true, color: { argb: 'FFB91C1C' } }
        }
      },
      {
        type: 'containsText',
        operator: 'containsText',
        text: 'high',
        priority: 2,
        style: {
          fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFEF3C7' } },
          font: { bold: true, color: { argb: 'FFB45309' } }
        }
      }
    ]
  });
}

/**
 * Builds an Excel workbook for an individual Meeting Summary.
 */
export async function generateMeetingExcel(data: MeetingReportData): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'EchoNote Enterprise Intelligence';
  workbook.created = new Date();

  const decisionsCount = data.summary.decisions?.length || 0;
  const actionItemsCount = data.tasks && data.tasks.length > 0
    ? data.tasks.length
    : (data.summary.actionItems?.length || 0);
  const completedTasksCount = (data.tasks || []).filter(t => t.status === 'completed' || t.status === 'done').length;
  const totalDetailRows = decisionsCount + actionItemsCount;
  const detailLastRow = Math.max(2, totalDetailRows + 1);

  // Sheet 1: Overview & Summary
  const overviewSheet = workbook.addWorksheet('Meeting Overview', {
    views: [{ showGridLines: true }]
  });

  overviewSheet.columns = [
    { header: 'Property', key: 'prop', width: 28 },
    { header: 'Details', key: 'val', width: 75 }
  ];

  overviewSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  overviewSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };

  overviewSheet.addRow({ prop: 'Meeting Title', val: sanitizeSpreadsheetText(data.title) });
  const dateRow = overviewSheet.addRow({ prop: 'Meeting Date', val: toExcelDateOrText(data.date, data.date) });
  if (dateRow.getCell(2).value instanceof Date) dateRow.getCell(2).numFmt = 'yyyy-mm-dd';
  overviewSheet.addRow({ prop: 'Primary Project', val: sanitizeSpreadsheetText(data.primaryProjectName) });
  overviewSheet.addRow({ prop: 'Associated Projects', val: sanitizeSpreadsheetText(data.associatedProjects.join(', ') || 'None') });
  overviewSheet.addRow({ prop: 'Recording Owner', val: sanitizeSpreadsheetText(data.ownerEmail) });
  overviewSheet.addRow({ prop: 'Speakers Detected', val: sanitizeSpreadsheetText(data.speakers.join(', ') || 'N/A') });
  overviewSheet.addRow({ prop: 'Transcript Segments', val: data.transcriptExcerptCount ?? 0 });
  overviewSheet.addRow({ prop: 'Main Discussion Topic', val: sanitizeSpreadsheetText(data.summary.mainTopic || 'General discussion') });
  overviewSheet.addRow({});

  // Live KPI Summary Block
  overviewSheet.addRow({ prop: 'MEETING OUTCOME KPIs', val: '' });
  overviewSheet.lastRow!.font = { bold: true, color: { argb: `FF${BRAND_ACCENT}` } };

  const decKpiRow = overviewSheet.addRow({
    prop: 'Decisions Finalized',
    val: totalDetailRows > 0
      ? { formula: `COUNTIF('Decisions & Action Items'!A2:A${detailLastRow},"Decision")`, result: decisionsCount }
      : 0
  });
  decKpiRow.getCell(2).numFmt = '#,##0';

  const actKpiRow = overviewSheet.addRow({
    prop: 'Action Items Tracked',
    val: totalDetailRows > 0
      ? { formula: `COUNTIF('Decisions & Action Items'!A2:A${detailLastRow},"Action Item")`, result: actionItemsCount }
      : 0
  });
  actKpiRow.getCell(2).numFmt = '#,##0';

  const compKpiRow = overviewSheet.addRow({
    prop: 'Completed Action Items',
    val: totalDetailRows > 0
      ? { formula: `COUNTIFS('Decisions & Action Items'!A2:A${detailLastRow},"Action Item",'Decisions & Action Items'!D2:D${detailLastRow},"completed*")+COUNTIFS('Decisions & Action Items'!A2:A${detailLastRow},"Action Item",'Decisions & Action Items'!D2:D${detailLastRow},"done*")`, result: completedTasksCount }
      : 0
  });
  compKpiRow.getCell(2).numFmt = '#,##0';

  overviewSheet.addRow({});

  // Key Discussion Points
  overviewSheet.addRow({ prop: 'KEY DISCUSSION POINTS', val: '' });
  const keyPointsRow = overviewSheet.lastRow;
  if (keyPointsRow) {
    keyPointsRow.font = { bold: true, color: { argb: `FF${BRAND_ACCENT}` } };
  }
  if (data.summary.keyPoints && data.summary.keyPoints.length > 0) {
    data.summary.keyPoints.forEach((point, idx) => {
      overviewSheet.addRow({ prop: `Point ${idx + 1}`, val: sanitizeSpreadsheetText(point) });
    });
  } else {
    overviewSheet.addRow({ prop: 'Key Points', val: 'No explicit key points recorded.' });
  }

  // Executive Summary if available
  if (data.executiveSummary && data.executiveSummary.length > 0) {
    overviewSheet.addRow({});
    overviewSheet.addRow({ prop: 'EXECUTIVE SUMMARY', val: '' });
    overviewSheet.lastRow!.font = { bold: true, color: { argb: `FF${BRAND_ACCENT}` } };
    data.executiveSummary.forEach((bullet, idx) => {
      overviewSheet.addRow({ prop: `Takeaway ${idx + 1}`, val: sanitizeSpreadsheetText(bullet) });
    });
  }

  // Strategic Takeaways if available (no placeholder generation when absent)
  let strategicHeadingRowNumber: number | null = null;
  const validStrategicTakeaways = Array.isArray(data.strategicTakeaways)
    ? data.strategicTakeaways
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map(t => t.trim())
    : [];
  if (validStrategicTakeaways.length > 0) {
    overviewSheet.addRow({});
    const headingRow = overviewSheet.addRow({ prop: 'STRATEGIC TAKEAWAYS', val: '' });
    strategicHeadingRowNumber = headingRow.number;
    headingRow.font = { bold: true, color: { argb: `FF${BRAND_ACCENT}` } };
    validStrategicTakeaways.forEach((takeaway, idx) => {
      overviewSheet.addRow({
        prop: `Strategic Takeaway ${idx + 1}`,
        val: sanitizeSpreadsheetText(takeaway)
      });
    });
  }

  // Sheet 2: Decisions & Action Items
  const actionsSheet = workbook.addWorksheet('Decisions & Action Items', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  actionsSheet.columns = [
    { header: 'Type', key: 'type', width: 16 },
    { header: 'Item / Description', key: 'desc', width: 45 },
    { header: 'Owner / Assignee', key: 'owner', width: 25 },
    { header: 'Status', key: 'status', width: 18 },
    { header: 'Priority', key: 'priority', width: 12 },
    { header: 'Due Date', key: 'dueDate', width: 15 }
  ];

  actionsSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  actionsSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };
  actionsSheet.autoFilter = 'A1:F1';

  // Decisions
  if (data.summary.decisions && data.summary.decisions.length > 0) {
    data.summary.decisions.forEach(dec => {
      const r = actionsSheet.addRow({
        type: 'Decision',
        desc: sanitizeSpreadsheetText(dec),
        owner: 'Meeting Consensus',
        status: 'Decided',
        priority: 'Normal',
        dueDate: toExcelDateOrText(data.date, data.date)
      });
      if (r.getCell(6).value instanceof Date) r.getCell(6).numFmt = 'yyyy-mm-dd';
    });
  }

  // Action Items / Converted Tasks
  if (data.tasks && data.tasks.length > 0) {
    data.tasks.forEach(t => {
      const r = actionsSheet.addRow({
        type: 'Action Item',
        desc: sanitizeSpreadsheetText(t.title),
        owner: sanitizeSpreadsheetText(t.assigneeName || t.assigneeEmail),
        status: sanitizeSpreadsheetText(t.resolution?.outcome ? `${t.status} (${t.resolution.outcome})` : t.status),
        priority: sanitizeSpreadsheetText(t.priority || 'medium'),
        dueDate: toExcelDateOrText(t.dueDate, 'No Deadline')
      });
      if (r.getCell(6).value instanceof Date) r.getCell(6).numFmt = 'yyyy-mm-dd';
    });
  } else if (data.summary.actionItems && data.summary.actionItems.length > 0) {
    data.summary.actionItems.forEach(ai => {
      actionsSheet.addRow({
        type: 'Action Item',
        desc: sanitizeSpreadsheetText(ai),
        owner: 'Unassigned',
        status: 'Pending',
        priority: 'Normal',
        dueDate: 'Unspecified'
      });
    });
  }

  if (totalDetailRows > 0) {
    addSeverityConditionalFormatting(actionsSheet, `E2:E${detailLastRow}`);
  }

  // Sheet 3 (Optional): Transcript Excerpts Evidence
  if (data.transcriptExcerpts && data.transcriptExcerpts.length > 0) {
    const excerptSheet = workbook.addWorksheet('Transcript Excerpts', {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
    });

    excerptSheet.columns = [
      { header: 'Timestamp', key: 'ts', width: 20 },
      { header: 'Speaker', key: 'speaker', width: 24 },
      { header: 'Transcript Excerpt', key: 'text', width: 85 }
    ];

    excerptSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    excerptSheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: `FF${BRAND_PRIMARY}` }
    };
    excerptSheet.autoFilter = 'A1:C1';

    data.transcriptExcerpts.forEach(ex => {
      const fmtTs = (sec?: number) => {
        if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
        const t = Math.floor(sec);
        const h = Math.floor(t / 3600);
        const m = Math.floor((t % 3600) / 60);
        const s = t % 60;
        return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
      };
      const start = fmtTs(ex.startTime);
      const end = fmtTs(ex.endTime);
      const tsLabel = start && end ? `${start} - ${end}` : (start || '-');
      excerptSheet.addRow({
        ts: tsLabel,
        speaker: sanitizeSpreadsheetText(ex.speaker || 'Speaker'),
        text: sanitizeSpreadsheetText(ex.text || '')
      });
    });

    if (data.transcriptExcerptsTruncated) {
      const noteRow = excerptSheet.addRow({
        ts: 'Notice',
        speaker: 'Bounded Excerpt',
        text: `Showing ${data.transcriptExcerpts.length} of ${data.transcriptExcerptCount} total transcript segments (excerpt bounded).`
      });
      noteRow.font = { italic: true, color: { argb: `FF${BRAND_MUTED}` } };
    }
    applyWrappedRowSizing(excerptSheet, [2, 3]);
  }

  applyWrappedRowSizing(overviewSheet, [2]);
  if (strategicHeadingRowNumber !== null && strategicHeadingRowNumber > 1) {
    let cumulativeBefore = 0;
    for (let r = 1; r < strategicHeadingRowNumber; r++) {
      cumulativeBefore += overviewSheet.getRow(r).height || 18;
    }
    const headingHeight = overviewSheet.getRow(strategicHeadingRowNumber).height || 18;
    const firstTakeawayHeight = overviewSheet.getRow(strategicHeadingRowNumber + 1).height || 18;
    // Keep STRATEGIC TAKEAWAYS heading together with at least the first takeaway across page breaks
    if (cumulativeBefore + headingHeight + firstTakeawayHeight > 470) {
      overviewSheet.getRow(strategicHeadingRowNumber - 1).addPageBreak();
    }
  }
  applyWrappedRowSizing(actionsSheet, [2, 3, 4]);

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ============================================================================
// PHASE 5E.1 — XLSX INTELLIGENCE, PROVENANCE & DISCLOSURE HELPERS
// ============================================================================

const GENERIC_SAFE_FAILURE_DISCLOSURE =
  'Evaluation failed due to an internal processing issue; technical details omitted.';

const KNOWN_SAFE_FAILURE_MESSAGES = new Set<string>([
  'AI synthesis is currently unavailable because the AI provider is not configured.',
  'AI synthesis was skipped because your AI request quota has been reached.',
  'AI synthesis could not be executed for this request; deterministic report intelligence remains intact.',
  'AI synthesis timed out before completion; deterministic report intelligence remains intact.',
  'AI synthesis encountered a temporary provider error; deterministic report intelligence remains intact.',
  'AI synthesis returned malformed output and could not be validated.',
  'AI synthesis output was malformed and could not be validated.',
  'AI synthesis output was missing required conclusions or recommendations arrays.',
  'Generated AI conclusions and recommendations failed grounding or schema validation.',
  'AI synthesis returned no conclusions or recommendations despite available eligible evidence.',
  'AI synthesis timed out before returning a valid response.',
  'Risk evaluator exceeded memory budget.',
]);

/**
 * Strictly discloses failure reasons to report recipients using an exact allowlist.
 * Only messages in KNOWN_SAFE_FAILURE_MESSAGES are rendered; every other non-empty
 * failure reason is replaced with GENERIC_SAFE_FAILURE_DISCLOSURE.
 */
function sanitizeFailureReasonForReport(reason?: string | null): string {
  if (!reason || !String(reason).trim()) {
    return sanitizeSpreadsheetText('Evaluation failed; detailed diagnostics omitted.');
  }
  const normalized = String(reason).trim().replace(/\s+/g, ' ');

  if (KNOWN_SAFE_FAILURE_MESSAGES.has(normalized)) {
    return sanitizeSpreadsheetText(normalized);
  }

  return sanitizeSpreadsheetText(GENERIC_SAFE_FAILURE_DISCLOSURE);
}

function formatIntelligencePeriod(period?: ReportIntelligencePeriod | null): string {
  if (!period) return sanitizeSpreadsheetText('Unspecified');
  const base = `${period.observationMode} | ref: ${period.referenceDate} (${period.timezone})`;
  if (period.startDate || period.endDate) {
    return sanitizeSpreadsheetText(`${base} | window: ${period.startDate || '?'} to ${period.endDate || '?'}`);
  }
  return sanitizeSpreadsheetText(base);
}

function formatClassificationLabel(classification: ReportInsightClassification | string): string {
  switch (classification) {
    case 'recorded_fact':
      return 'Recorded Fact (recorded_fact)';
    case 'recorded_statement':
      return 'Recorded Statement (recorded_statement)';
    case 'deterministic_finding':
      return 'Deterministic Finding (deterministic_finding)';
    case 'ai_interpretation':
      return 'AI Interpretation (ai_interpretation)';
    case 'previously_generated_ai_content':
      return 'Previously Generated AI Content (previously_generated_ai_content)';
    case 'static_template':
      return 'Static Template (static_template)';
    default:
      return sanitizeSpreadsheetText(String(classification));
  }
}

function formatEvidenceLocators(locators?: ReportEvidenceLocator[], onAbbreviated?: () => void): string {
  if (!locators || locators.length === 0) return 'None';
  const parts = locators.map((loc) => {
    const base = loc.sourceFieldPath
      ? `${loc.sourceType}:${loc.sourceRecordId}.${loc.sourceFieldPath}`
      : `${loc.sourceType}:${loc.sourceRecordId}`;
    const details: string[] = [];
    if (loc.segmentId) details.push(`seg=${loc.segmentId}`);
    if (typeof loc.segmentIndex === 'number') details.push(`idx=${loc.segmentIndex}`);
    if (loc.contributingProjectIds && loc.contributingProjectIds.length > 0) {
      details.push(`projects=${loc.contributingProjectIds.join(',')}`);
    }
    if (loc.sourceTimestamp) details.push(`ts=${loc.sourceTimestamp}`);
    if (loc.excerpt) {
      const cleanExcerpt = loc.excerpt.replace(/\s+/g, ' ').trim();
      let shortExcerpt = cleanExcerpt;
      if (cleanExcerpt.length > 100) {
        onAbbreviated?.();
        shortExcerpt = `${cleanExcerpt.slice(0, 97)}...`;
      }
      details.push(`excerpt="${shortExcerpt}"`);
    }
    return details.length > 0 ? `${base} (${details.join(', ')})` : base;
  });
  return sanitizeSpreadsheetText(parts.join('; '));
}

function resolveSupportingEvidenceIds(
  ids: string[] | undefined,
  evidenceMap: Map<string, ReportInsightEvidence>
): { formatted: string; unresolvedIds: string[] } {
  const list = Array.isArray(ids) ? ids : [];
  if (list.length === 0) {
    return { formatted: 'None', unresolvedIds: [] };
  }
  const unresolvedIds: string[] = [];
  const parts = list.map((id) => {
    const match = evidenceMap.get(id);
    if (match) {
      return `${id} [${match.classification}: ${match.category}]`;
    }
    unresolvedIds.push(id);
    return `${id} [UNRESOLVED REFERENCE]`;
  });
  return {
    formatted: sanitizeSpreadsheetText(parts.join('; ')),
    unresolvedIds
  };
}

function styleIntelligenceHeaderRow(sheet: ExcelJS.Worksheet, autoFilterRange: string): void {
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };
  sheet.autoFilter = autoFilterRange;
}

function appendDeterministicIntelligenceSheet(
  workbook: ExcelJS.Workbook,
  di?: ReportDeterministicIntelligence,
  defaultProjectId?: string
): void {
  if (!di || (!di.executionSignals && !di.riskEvaluation && !di.continuity)) {
    return;
  }

  const sheet = workbook.addWorksheet('Deterministic Intelligence', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  sheet.columns = [
    { header: 'Section', key: 'section', width: 22 },
    { header: 'Status', key: 'status', width: 18 },
    { header: 'Classification', key: 'classification', width: 28 },
    { header: 'Finding ID', key: 'findingId', width: 28 },
    { header: 'Project Attribution', key: 'projectId', width: 20 },
    { header: 'Category / Type', key: 'category', width: 24 },
    { header: 'Title / Summary', key: 'title', width: 34 },
    { header: 'Description / Evidence', key: 'description', width: 48 },
    { header: 'Reporting Period', key: 'period', width: 36 },
    { header: 'Evidence Ref', key: 'evidenceRef', width: 28 },
    { header: 'Limitations', key: 'limitations', width: 38 },
    { header: 'Warnings', key: 'warnings', width: 32 },
    { header: 'Failure Reason', key: 'failureReason', width: 36 }
  ];
  styleIntelligenceHeaderRow(sheet, 'A1:M1');

  const fallbackProject = defaultProjectId || 'Portfolio';

  if (di.executionSignals) {
    const sec = di.executionSignals;
    const periodText = formatIntelligencePeriod(sec.period);
    const limText = sanitizeSpreadsheetText((sec.limitations || []).join('; ') || 'None');
    const warnText = sanitizeSpreadsheetText((sec.warnings || []).join('; ') || 'None');
    const failText = sec.failureReason ? sanitizeFailureReasonForReport(sec.failureReason) : '-';

    if (sec.signals.length > 0) {
      sec.signals.forEach((sig) => {
        sheet.addRow({
          section: 'Execution Signals',
          status: sanitizeSpreadsheetText(sec.status),
          classification: 'Deterministic Finding (Not AI interpretation)',
          findingId: sanitizeSpreadsheetText(sig.signalId),
          projectId: sanitizeSpreadsheetText(sig.projectId || fallbackProject),
          category: sanitizeSpreadsheetText(sig.signalType),
          title: sanitizeSpreadsheetText(sig.title),
          description: sanitizeSpreadsheetText(
            `${sig.evidence}${sig.sourceTaskId ? ` [Task: ${sig.sourceTaskId}]` : ''}${sig.sourceRecordingId ? ` [Recording: ${sig.sourceRecordingId}]` : ''}`
          ),
          period: periodText,
          evidenceRef: sanitizeSpreadsheetText(sig.evidenceInsightId || 'None'),
          limitations: limText,
          warnings: warnText,
          failureReason: failText
        });
      });
    } else {
      sheet.addRow({
        section: 'Execution Signals',
        status: sanitizeSpreadsheetText(sec.status),
        classification: 'Deterministic Section Status',
        findingId: '-',
        projectId: sanitizeSpreadsheetText(fallbackProject),
        category: 'section_status',
        title: 'No execution signals recorded',
        description: sanitizeSpreadsheetText(`Evaluation status: ${sec.status} (totalSignals: ${sec.totalSignals})`),
        period: periodText,
        evidenceRef: 'None',
        limitations: limText,
        warnings: warnText,
        failureReason: failText
      });
    }
  }

  if (di.riskEvaluation) {
    const sec = di.riskEvaluation;
    const periodText = formatIntelligencePeriod(sec.period);
    const limText = sanitizeSpreadsheetText((sec.historicalDataLimitations || []).join('; ') || 'None');
    const warnText = sanitizeSpreadsheetText((sec.warnings || []).join('; ') || 'None');
    const failText = sec.failureReason ? sanitizeFailureReasonForReport(sec.failureReason) : '-';

    if (sec.risks.length > 0) {
      sec.risks.forEach((risk) => {
        sheet.addRow({
          section: 'Risk Evaluation',
          status: sanitizeSpreadsheetText(sec.status),
          classification: 'Deterministic Finding (Not AI interpretation)',
          findingId: sanitizeSpreadsheetText(risk.riskId),
          projectId: sanitizeSpreadsheetText(risk.projectId || fallbackProject),
          category: sanitizeSpreadsheetText(`${risk.riskType} (${risk.severity})`),
          title: sanitizeSpreadsheetText(risk.title),
          description: sanitizeSpreadsheetText(`${risk.evidence} [Rule: ${risk.ruleAttribution}]`),
          period: periodText,
          evidenceRef: sanitizeSpreadsheetText(risk.evidenceInsightId || 'None'),
          limitations: limText,
          warnings: warnText,
          failureReason: failText
        });
      });
    } else {
      sheet.addRow({
        section: 'Risk Evaluation',
        status: sanitizeSpreadsheetText(sec.status),
        classification: 'Deterministic Section Status',
        findingId: '-',
        projectId: sanitizeSpreadsheetText(fallbackProject),
        category: 'section_status',
        title: 'No risk findings recorded',
        description: sanitizeSpreadsheetText(`Evaluation status: ${sec.status} (totalRisks: ${sec.totalRisks})`),
        period: periodText,
        evidenceRef: 'None',
        limitations: limText,
        warnings: warnText,
        failureReason: failText
      });
    }
  }

  if (di.continuity) {
    const sec = di.continuity;
    const periodText = formatIntelligencePeriod(sec.period);
    const limText = sanitizeSpreadsheetText((sec.limitations || []).join('; ') || 'None');
    const warnText = sanitizeSpreadsheetText((sec.warnings || []).join('; ') || 'None');
    const failText = sec.failureReason ? sanitizeFailureReasonForReport(sec.failureReason) : '-';

    if (sec.findings.length > 0) {
      sec.findings.forEach((finding) => {
        const linkNote = finding.hasVerifiedExecutionLink && finding.verifiedExecutionLink
          ? ` [Verified link: ${finding.verifiedExecutionLink.relationshipType} -> ${finding.verifiedExecutionLink.linkedTaskId}]`
          : '';
        sheet.addRow({
          section: 'Continuity Findings',
          status: sanitizeSpreadsheetText(sec.status),
          classification: 'Deterministic Finding (Not AI interpretation)',
          findingId: sanitizeSpreadsheetText(finding.itemId),
          projectId: sanitizeSpreadsheetText(finding.projectId || fallbackProject),
          category: sanitizeSpreadsheetText(finding.category),
          title: sanitizeSpreadsheetText(finding.title),
          description: sanitizeSpreadsheetText(`${finding.reason}${linkNote}`),
          period: periodText,
          evidenceRef: sanitizeSpreadsheetText(finding.evidenceInsightId || 'None'),
          limitations: limText,
          warnings: warnText,
          failureReason: failText
        });
      });
    } else {
      sheet.addRow({
        section: 'Continuity Findings',
        status: sanitizeSpreadsheetText(sec.status),
        classification: 'Deterministic Section Status',
        findingId: '-',
        projectId: sanitizeSpreadsheetText(fallbackProject),
        category: 'section_status',
        title: 'No continuity findings recorded',
        description: sanitizeSpreadsheetText(`Evaluation status: ${sec.status} (unresolvedItemsCount: ${sec.unresolvedItemsCount})`),
        period: periodText,
        evidenceRef: 'None',
        limitations: limText,
        warnings: warnText,
        failureReason: failText
      });
    }
  }

  applyWrappedRowSizing(sheet, [3, 4, 6, 7, 8, 9, 10, 11, 12, 13]);
}

export interface ReportAiIncorporationSummary {
  aiSectionPresent: boolean;
  renderedConclusionsCount: number;
  renderedRecommendationsCount: number;
  totalRenderedItems: number;
  incorporated: boolean;
}

export interface ReportBuilderOptions {
  onAiSynthesisIncorporated?: (summary: ReportAiIncorporationSummary) => void;
}

function notifyAiSynthesisIncorporated(
  options: ReportBuilderOptions | undefined,
  aiSynthesis: ReportAiSynthesisSection | undefined,
  counts: { renderedConclusionsCount: number; renderedRecommendationsCount: number }
): void {
  if (!options?.onAiSynthesisIncorporated) return;
  const totalRenderedItems =
    counts.renderedConclusionsCount + counts.renderedRecommendationsCount;
  const summary: ReportAiIncorporationSummary = {
    aiSectionPresent: Boolean(aiSynthesis),
    renderedConclusionsCount: counts.renderedConclusionsCount,
    renderedRecommendationsCount: counts.renderedRecommendationsCount,
    totalRenderedItems,
    incorporated: Boolean(aiSynthesis) && totalRenderedItems > 0,
  };
  try {
    options.onAiSynthesisIncorporated(summary);
  } catch (callbackErr) {
    console.warn('[ReportService] onAiSynthesisIncorporated callback error:', callbackErr);
  }
}

function appendAiConclusionsSheet(
  workbook: ExcelJS.Workbook,
  ai: ReportAiSynthesisSection | undefined,
  evidenceMap: Map<string, ReportInsightEvidence>
): { unresolvedIds: string[]; renderedCount: number } {
  if (!ai || !Array.isArray(ai.conclusions) || ai.conclusions.length === 0) {
    return { unresolvedIds: [], renderedCount: 0 };
  }

  const sheet = workbook.addWorksheet('AI Conclusions', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  sheet.columns = [
    { header: 'Conclusion ID', key: 'conclusionId', width: 24 },
    { header: 'Project Attribution', key: 'projectId', width: 20 },
    { header: 'Category', key: 'category', width: 22 },
    { header: 'Classification / Origin', key: 'origin', width: 38 },
    { header: 'Conclusion Statement', key: 'statement', width: 52 },
    { header: 'Reporting Period', key: 'period', width: 34 },
    { header: 'Evidence Strength', key: 'evidenceStrength', width: 18 },
    { header: 'Interpretation Confidence', key: 'interpretationConfidence', width: 22 },
    { header: 'Supporting Evidence IDs', key: 'supportingEvidenceIds', width: 42 },
    { header: 'Limitations', key: 'limitations', width: 42 }
  ];
  styleIntelligenceHeaderRow(sheet, 'A1:J1');

  const unresolvedAll: string[] = [];
  let renderedCount = 0;
  ai.conclusions.forEach((c) => {
    const resolved = resolveSupportingEvidenceIds(c.supportingEvidenceIds, evidenceMap);
    unresolvedAll.push(...resolved.unresolvedIds);
    sheet.addRow({
      conclusionId: sanitizeSpreadsheetText(c.conclusionId),
      projectId: sanitizeSpreadsheetText(c.projectId),
      category: sanitizeSpreadsheetText(c.category),
      origin: sanitizeSpreadsheetText(`AI Interpretation (${c.origin}) — Not a recorded fact or deterministic finding`),
      statement: sanitizeSpreadsheetText(c.statement),
      period: formatIntelligencePeriod(c.reportingPeriod),
      evidenceStrength: sanitizeSpreadsheetText(c.evidenceStrength),
      interpretationConfidence: sanitizeSpreadsheetText(c.interpretationConfidence),
      supportingEvidenceIds: resolved.formatted,
      limitations: sanitizeSpreadsheetText((c.limitations || []).join('; ') || 'None')
    });
    renderedCount += 1;
  });

  applyWrappedRowSizing(sheet, [4, 5, 6, 9, 10]);
  return { unresolvedIds: unresolvedAll, renderedCount };
}

function appendAiRecommendationsSheet(
  workbook: ExcelJS.Workbook,
  ai: ReportAiSynthesisSection | undefined,
  evidenceMap: Map<string, ReportInsightEvidence>
): { unresolvedIds: string[]; renderedCount: number } {
  if (!ai || !Array.isArray(ai.recommendations) || ai.recommendations.length === 0) {
    return { unresolvedIds: [], renderedCount: 0 };
  }

  const sheet = workbook.addWorksheet('AI Recommendations', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  sheet.columns = [
    { header: 'Recommendation ID', key: 'recommendationId', width: 24 },
    { header: 'Project Attribution', key: 'projectId', width: 20 },
    { header: 'Proposed Action', key: 'proposedAction', width: 44 },
    { header: 'Rationale', key: 'rationale', width: 44 },
    { header: 'Expected Outcome Hypothesis', key: 'expectedOutcome', width: 40 },
    { header: 'Priority', key: 'priority', width: 14 },
    { header: 'Priority Justification', key: 'priorityJustification', width: 36 },
    { header: 'Supporting Evidence IDs', key: 'supportingEvidenceIds', width: 42 },
    { header: 'Limitations', key: 'limitations', width: 40 },
    { header: 'Human Approval Requirement', key: 'humanApproval', width: 36 }
  ];
  styleIntelligenceHeaderRow(sheet, 'A1:J1');

  const unresolvedAll: string[] = [];
  let renderedCount = 0;
  ai.recommendations.forEach((rec) => {
    const resolved = resolveSupportingEvidenceIds(rec.supportingEvidenceIds, evidenceMap);
    unresolvedAll.push(...resolved.unresolvedIds);
    sheet.addRow({
      recommendationId: sanitizeSpreadsheetText(rec.recommendationId),
      projectId: sanitizeSpreadsheetText(rec.projectId),
      proposedAction: sanitizeSpreadsheetText(rec.proposedAction),
      rationale: sanitizeSpreadsheetText(rec.rationale),
      expectedOutcome: sanitizeSpreadsheetText(rec.expectedOutcomeHypothesis),
      priority: sanitizeSpreadsheetText(rec.priority),
      priorityJustification: sanitizeSpreadsheetText(rec.priorityJustification),
      supportingEvidenceIds: resolved.formatted,
      limitations: sanitizeSpreadsheetText((rec.limitations || []).join('; ') || 'None'),
      humanApproval: 'REQUIRES HUMAN APPROVAL — Advisory AI recommendation; not approved or applied'
    });
    renderedCount += 1;
  });

  applyWrappedRowSizing(sheet, [3, 4, 5, 7, 8, 9, 10]);
  return { unresolvedIds: unresolvedAll, renderedCount };
}

function appendEvidenceReferencesSheet(
  workbook: ExcelJS.Workbook,
  provenance: ReportProvenanceMetadata | undefined,
  unresolvedAiEvidenceIds: string[]
): void {
  const items = provenance?.evidenceItems || [];
  const unresolved = Array.from(new Set(unresolvedAiEvidenceIds));
  if (items.length === 0 && unresolved.length === 0) {
    return;
  }

  const sheet = workbook.addWorksheet('Evidence References', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  sheet.columns = [
    { header: 'Evidence ID', key: 'insightId', width: 28 },
    { header: 'Classification', key: 'classification', width: 34 },
    { header: 'Category', key: 'category', width: 22 },
    { header: 'Statement', key: 'statement', width: 52 },
    { header: 'Evidence Strength', key: 'evidenceStrength', width: 18 },
    { header: 'Data Completeness', key: 'dataCompleteness', width: 18 },
    { header: 'Interpretation Confidence', key: 'interpretationConfidence', width: 22 },
    { header: 'Source Locators', key: 'locators', width: 44 },
    { header: 'Calculation Method', key: 'calculationMethod', width: 32 },
    { header: 'Limitations', key: 'limitations', width: 40 }
  ];
  styleIntelligenceHeaderRow(sheet, 'A1:J1');

  items.forEach((ev) => {
    sheet.addRow({
      insightId: sanitizeSpreadsheetText(ev.insightId),
      classification: formatClassificationLabel(ev.classification),
      category: sanitizeSpreadsheetText(ev.category),
      statement: sanitizeSpreadsheetText(ev.statement),
      evidenceStrength: sanitizeSpreadsheetText(ev.quality?.evidenceStrength || 'N/A'),
      dataCompleteness: sanitizeSpreadsheetText(ev.quality?.dataCompleteness || 'N/A'),
      interpretationConfidence: sanitizeSpreadsheetText(ev.quality?.interpretationConfidence || 'N/A'),
      locators: formatEvidenceLocators(ev.locators),
      calculationMethod: sanitizeSpreadsheetText(ev.calculationMethod || 'N/A'),
      limitations: sanitizeSpreadsheetText((ev.limitations || []).join('; ') || 'None')
    });
  });

  unresolved.forEach((uid) => {
    sheet.addRow({
      insightId: sanitizeSpreadsheetText(uid),
      classification: 'Unresolved Evidence Reference',
      category: 'Disclosed Reference Gap',
      statement: sanitizeSpreadsheetText(
        `Referenced by AI synthesis (${uid}), but no matching server provenance evidence record was found. Reference disclosed rather than fabricated.`
      ),
      evidenceStrength: 'N/A',
      dataCompleteness: 'empty',
      interpretationConfidence: 'N/A',
      locators: 'None (unresolved reference)',
      calculationMethod: 'N/A',
      limitations: 'Unresolved supportingEvidenceId; cannot be verified against provenance.evidenceItems.'
    });
  });

  applyWrappedRowSizing(sheet, [2, 4, 8, 9, 10]);
}

function appendLimitationsAndDisclosuresSheet(
  workbook: ExcelJS.Workbook,
  params: {
    provenance?: ReportProvenanceMetadata;
    deterministicIntelligence?: ReportDeterministicIntelligence;
    aiSynthesis?: ReportAiSynthesisSection;
    reportLimitations?: string[];
    unresolvedAiEvidenceIds?: string[];
  }
): void {
  const {
    provenance,
    deterministicIntelligence: di,
    aiSynthesis: ai,
    reportLimitations,
    unresolvedAiEvidenceIds
  } = params;

  const hasReportLimitations = Array.isArray(reportLimitations) && reportLimitations.length > 0;
  const hasUnresolved = Array.isArray(unresolvedAiEvidenceIds) && unresolvedAiEvidenceIds.length > 0;
  if (!provenance && !di && !ai && !hasReportLimitations && !hasUnresolved) {
    return;
  }

  const sheet = workbook.addWorksheet('Limitations & Disclosures', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  sheet.columns = [
    { header: 'Source', key: 'source', width: 28 },
    { header: 'Category', key: 'category', width: 24 },
    { header: 'Status / Indicator', key: 'status', width: 22 },
    { header: 'Disclosure / Limitation', key: 'disclosure', width: 75 }
  ];
  styleIntelligenceHeaderRow(sheet, 'A1:D1');

  if (provenance?.reportingContext) {
    const rc = provenance.reportingContext;
    sheet.addRow({
      source: 'Report Provenance Context',
      category: 'Collection Completeness',
      status: rc.isTruncated ? 'truncated' : 'complete',
      disclosure: sanitizeSpreadsheetText(
        rc.isTruncated
          ? `Evidence date: ${rc.evidenceDate}. Source collection was truncated; omitted records were not evaluated.`
          : `Evidence date: ${rc.evidenceDate}. Source collection completed without truncation.`
      )
    });
    if (rc.missingCategories && rc.missingCategories.length > 0) {
      sheet.addRow({
        source: 'Report Provenance Context',
        category: 'Missing Categories',
        status: 'partial',
        disclosure: sanitizeSpreadsheetText(`Missing evidence categories: ${rc.missingCategories.join(', ')}`)
      });
    }
    (rc.capabilityLimitations || []).forEach((lim) => {
      sheet.addRow({
        source: 'Report Provenance Context',
        category: 'Capability Limitation',
        status: 'limitation',
        disclosure: sanitizeSpreadsheetText(lim)
      });
    });
    (rc.limitations || []).forEach((lim) => {
      sheet.addRow({
        source: 'Report Provenance Context',
        category: 'Limitation',
        status: 'limitation',
        disclosure: sanitizeSpreadsheetText(lim)
      });
    });
  }

  if (di) {
    const sections: Array<{
      label: string;
      status: string;
      limitations: string[];
      warnings: string[];
      failureReason?: string;
    }> = [];
    if (di.executionSignals) {
      sections.push({
        label: 'Deterministic: Execution Signals',
        status: di.executionSignals.status,
        limitations: di.executionSignals.limitations || [],
        warnings: di.executionSignals.warnings || [],
        failureReason: di.executionSignals.failureReason
      });
    }
    if (di.riskEvaluation) {
      sections.push({
        label: 'Deterministic: Risk Evaluation',
        status: di.riskEvaluation.status,
        limitations: di.riskEvaluation.historicalDataLimitations || [],
        warnings: di.riskEvaluation.warnings || [],
        failureReason: di.riskEvaluation.failureReason
      });
    }
    if (di.continuity) {
      sections.push({
        label: 'Deterministic: Continuity',
        status: di.continuity.status,
        limitations: di.continuity.limitations || [],
        warnings: di.continuity.warnings || [],
        failureReason: di.continuity.failureReason
      });
    }

    sections.forEach((sec) => {
      sheet.addRow({
        source: sec.label,
        category: 'Evaluation Status',
        status: sanitizeSpreadsheetText(sec.status),
        disclosure: sanitizeSpreadsheetText(
          sec.failureReason
            ? sanitizeFailureReasonForReport(sec.failureReason)
            : `Section evaluated with status: ${sec.status}`
        )
      });
      sec.limitations.forEach((lim) => {
        sheet.addRow({
          source: sec.label,
          category: 'Limitation',
          status: sanitizeSpreadsheetText(sec.status),
          disclosure: sanitizeSpreadsheetText(lim)
        });
      });
      sec.warnings.forEach((warn) => {
        sheet.addRow({
          source: sec.label,
          category: 'Warning',
          status: 'warning',
          disclosure: sanitizeSpreadsheetText(warn)
        });
      });
    });
  }

  if (!ai) {
    sheet.addRow({
      source: 'AI Synthesis',
      category: 'Attachment Status',
      status: 'not_attached',
      disclosure: 'AI synthesis was not attached to this report.'
    });
  } else {
    sheet.addRow({
      source: 'AI Synthesis',
      category: 'Evaluation Status',
      status: sanitizeSpreadsheetText(ai.status),
      disclosure: ai.status === 'failed'
        ? sanitizeFailureReasonForReport(ai.failureReason)
        : sanitizeSpreadsheetText(
            `AI synthesis status: ${ai.status}. Conclusions: ${ai.conclusions.length}, Recommendations: ${ai.recommendations.length} (all recommendations require human approval).`
          )
    });
    (ai.limitations || []).forEach((lim) => {
      sheet.addRow({
        source: 'AI Synthesis',
        category: 'Limitation',
        status: sanitizeSpreadsheetText(ai.status),
        disclosure: sanitizeSpreadsheetText(lim)
      });
    });
    (ai.warnings || []).forEach((warn) => {
      sheet.addRow({
        source: 'AI Synthesis',
        category: 'Warning',
        status: 'warning',
        disclosure: sanitizeSpreadsheetText(warn)
      });
    });
  }

  (reportLimitations || []).forEach((lim) => {
    sheet.addRow({
      source: 'Report Limitations',
      category: 'Limitation',
      status: 'limitation',
      disclosure: sanitizeSpreadsheetText(lim)
    });
  });

  if (hasUnresolved) {
    const uniqueUnresolved = Array.from(new Set(unresolvedAiEvidenceIds));
    sheet.addRow({
      source: 'Provenance Resolution',
      category: 'Unresolved Evidence References',
      status: 'warning',
      disclosure: sanitizeSpreadsheetText(
        `AI synthesis referenced evidence ID(s) not found in provenance.evidenceItems: ${uniqueUnresolved.join(', ')}`
      )
    });
  }

  applyWrappedRowSizing(sheet, [1, 2, 3, 4]);
}

function appendIntelligenceSheetsToWorkbook(
  workbook: ExcelJS.Workbook,
  params: {
    provenance?: ReportProvenanceMetadata;
    deterministicIntelligence?: ReportDeterministicIntelligence;
    aiSynthesis?: ReportAiSynthesisSection;
    reportLimitations?: string[];
    defaultProjectId?: string;
  }
): { renderedConclusionsCount: number; renderedRecommendationsCount: number } {
  const evidenceMap = new Map<string, ReportInsightEvidence>();
  (params.provenance?.evidenceItems || []).forEach((ev) => {
    evidenceMap.set(ev.insightId, ev);
  });

  appendDeterministicIntelligenceSheet(workbook, params.deterministicIntelligence, params.defaultProjectId);
  const conclusionsResult = appendAiConclusionsSheet(workbook, params.aiSynthesis, evidenceMap);
  const recsResult = appendAiRecommendationsSheet(workbook, params.aiSynthesis, evidenceMap);
  const unresolvedAll = [...conclusionsResult.unresolvedIds, ...recsResult.unresolvedIds];

  appendEvidenceReferencesSheet(workbook, params.provenance, unresolvedAll);
  appendLimitationsAndDisclosuresSheet(workbook, {
    provenance: params.provenance,
    deterministicIntelligence: params.deterministicIntelligence,
    aiSynthesis: params.aiSynthesis,
    reportLimitations: params.reportLimitations,
    unresolvedAiEvidenceIds: unresolvedAll
  });

  return {
    renderedConclusionsCount: conclusionsResult.renderedCount,
    renderedRecommendationsCount: recsResult.renderedCount,
  };
}

/**
 * Builds an Excel workbook for a Project Status Report.
 */
export async function generateProjectStatusExcel(
  data: ProjectReportData,
  options?: ReportBuilderOptions
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'EchoNote Enterprise Intelligence';
  workbook.created = new Date();

  const hasTasks = data.tasks.length > 0;
  const lastTaskRow = Math.max(2, data.tasks.length + 1);
  const meetingLastRow = Math.max(2, data.meetings.length + data.decisions.length + 1);

  // Sheet 1: Project KPI Dashboard
  const summarySheet = workbook.addWorksheet('Status Summary', {
    views: [{ showGridLines: true }]
  });

  summarySheet.columns = [
    { header: 'Metric', key: 'metric', width: 32 },
    { header: 'Value', key: 'value', width: 22 },
    { header: 'Description', key: 'desc', width: 50 }
  ];

  summarySheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  summarySheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };

  summarySheet.addRow({ metric: 'Project Name', value: sanitizeSpreadsheetText(data.projectName), desc: 'Target Workspace Container' });
  const rDateRow = summarySheet.addRow({ metric: 'Reporting Date', value: toExcelDateOrText(data.reportingDate, data.reportingDate), desc: 'Generated timestamp' });
  if (rDateRow.getCell(2).value instanceof Date) rDateRow.getCell(2).numFmt = 'yyyy-mm-dd';

  const totalRow = summarySheet.addRow({
    metric: 'Total Tasks Tracked',
    value: hasTasks ? { formula: `COUNTA('Tasks Register'!A2:A${lastTaskRow})`, result: data.metrics.totalTasks } : data.metrics.totalTasks,
    desc: 'All active tasks'
  });
  totalRow.getCell(2).numFmt = '#,##0';

  const compRow = summarySheet.addRow({
    metric: 'Completed Tasks',
    value: hasTasks ? { formula: `COUNTIF('Tasks Register'!D2:D${lastTaskRow},"completed*")+COUNTIF('Tasks Register'!D2:D${lastTaskRow},"done*")`, result: data.metrics.completedTasks } : data.metrics.completedTasks,
    desc: 'Status = completed'
  });
  compRow.getCell(2).numFmt = '#,##0';

  const compRate = data.metrics.totalTasks > 0 ? data.metrics.completedTasks / data.metrics.totalTasks : 0;
  const rateRow = summarySheet.addRow({
    metric: 'Completion Rate',
    value: { formula: `IF(B4>0,B5/B4,0)`, result: compRate },
    desc: 'Completed / Total Tasks'
  });
  rateRow.getCell(2).numFmt = '0.0%';

  const ipRow = summarySheet.addRow({
    metric: 'In Progress Tasks',
    value: hasTasks ? { formula: `COUNTIF('Tasks Register'!D2:D${lastTaskRow},"in_progress")`, result: data.metrics.inProgressTasks } : data.metrics.inProgressTasks,
    desc: 'Status = in_progress'
  });
  ipRow.getCell(2).numFmt = '#,##0';

  const pendRow = summarySheet.addRow({
    metric: 'Pending Tasks',
    value: hasTasks ? { formula: `COUNTIF('Tasks Register'!D2:D${lastTaskRow},"pending")`, result: data.metrics.pendingTasks } : data.metrics.pendingTasks,
    desc: 'Status = pending'
  });
  pendRow.getCell(2).numFmt = '#,##0';

  const overRow = summarySheet.addRow({
    metric: 'Overdue Tasks',
    value: hasTasks ? { formula: `COUNTIF('Tasks Register'!H2:H${lastTaskRow},"YES")`, result: data.metrics.overdueTasks } : data.metrics.overdueTasks,
    desc: 'Due date passed & incomplete'
  });
  overRow.getCell(2).numFmt = '#,##0';

  const noDeadRow = summarySheet.addRow({ metric: 'Tasks Lacking Deadline', value: data.metrics.tasksWithoutDeadline, desc: 'No due date assigned' });
  noDeadRow.getCell(2).numFmt = '#,##0';

  const next7Row = summarySheet.addRow({ metric: 'Tasks Due Within 7 Days', value: data.metrics.tasksDueNext7Days, desc: 'Urgent commitments' });
  next7Row.getCell(2).numFmt = '#,##0';

  const blockedRow = summarySheet.addRow({
    metric: 'Blocked Tasks',
    value: hasTasks ? { formula: `COUNTIF('Tasks Register'!I2:I${lastTaskRow},"blocked")`, result: data.metrics.blockedTasks } : data.metrics.blockedTasks,
    desc: 'Prerequisite dependencies incomplete'
  });
  blockedRow.getCell(2).numFmt = '#,##0';

  const meetCountRow = summarySheet.addRow({
    metric: 'Associated Meetings',
    value: (data.meetings.length + data.decisions.length) > 0
      ? { formula: `COUNTIF('Meetings & Decisions'!A2:A${meetingLastRow},"Meeting")`, result: data.meetings.length }
      : 0,
    desc: 'Canonical meeting sessions linked'
  });
  meetCountRow.getCell(2).numFmt = '#,##0';

  // Sheet 2: Detailed Task Register
  const taskSheet = workbook.addWorksheet('Tasks Register', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  taskSheet.columns = [
    { header: 'Task ID', key: 'id', width: 16 },
    { header: 'Title', key: 'title', width: 35 },
    { header: 'Assignee', key: 'assignee', width: 25 },
    { header: 'Status', key: 'status', width: 16 },
    { header: 'Priority', key: 'priority', width: 12 },
    { header: 'Start Date', key: 'startDate', width: 14 },
    { header: 'Due Date', key: 'dueDate', width: 14 },
    { header: 'Overdue?', key: 'isOverdue', width: 12 },
    { header: 'Dependency Status', key: 'depStatus', width: 18 }
  ];

  taskSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  taskSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };
  taskSheet.autoFilter = 'A1:I1';

  data.tasks.forEach(t => {
    const statusText = t.resolution?.outcome ? `${t.status} (${t.resolution.outcome})` : t.status;
    const row = taskSheet.addRow({
      id: sanitizeSpreadsheetText(t.id),
      title: sanitizeSpreadsheetText(t.title),
      assignee: sanitizeSpreadsheetText(t.assigneeName || t.assigneeEmail),
      status: sanitizeSpreadsheetText(statusText),
      priority: sanitizeSpreadsheetText(t.priority || 'medium'),
      startDate: toExcelDateOrText(t.startDate, '-'),
      dueDate: toExcelDateOrText(t.dueDate, 'Unset'),
      isOverdue: t.isOverdue ? 'YES' : 'NO',
      depStatus: sanitizeSpreadsheetText(t.dependencyStatus || 'ready')
    });
    if (row.getCell(6).value instanceof Date) row.getCell(6).numFmt = 'yyyy-mm-dd';
    if (row.getCell(7).value instanceof Date) row.getCell(7).numFmt = 'yyyy-mm-dd';
  });

  if (data.tasks.length > 0) {
    addOverdueConditionalFormatting(taskSheet, `H2:H${lastTaskRow}`);
    addSeverityConditionalFormatting(taskSheet, `E2:E${lastTaskRow}`);
  }

  // Sheet 3: Decisions & Meeting Intelligence
  const meetingSheet = workbook.addWorksheet('Meetings & Decisions', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  meetingSheet.columns = [
    { header: 'Category', key: 'cat', width: 15 },
    { header: 'Title / Subject', key: 'title', width: 45 },
    { header: 'Date', key: 'date', width: 14 },
    { header: 'Context / Details', key: 'context', width: 40 }
  ];

  meetingSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  meetingSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };
  meetingSheet.autoFilter = 'A1:D1';

  data.meetings.forEach(m => {
    const row = meetingSheet.addRow({
      cat: 'Meeting',
      title: sanitizeSpreadsheetText(m.title),
      date: toExcelDateOrText(m.date, 'Unknown'),
      context: sanitizeSpreadsheetText(m.summaryTopic || 'Meeting Session')
    });
    if (row.getCell(3).value instanceof Date) row.getCell(3).numFmt = 'yyyy-mm-dd';
  });

  data.decisions.forEach(d => {
    const row = meetingSheet.addRow({
      cat: 'Decision',
      title: sanitizeSpreadsheetText(d.title),
      date: toExcelDateOrText(d.date, 'Recent'),
      context: sanitizeSpreadsheetText(`Source: ${d.source}`)
    });
    if (row.getCell(3).value instanceof Date) row.getCell(3).numFmt = 'yyyy-mm-dd';
  });

  applyWrappedRowSizing(summarySheet, [1, 3]);
  applyWrappedRowSizing(taskSheet, [2, 3, 4]);
  applyWrappedRowSizing(meetingSheet, [2, 4]);

  const renderedCounts = appendIntelligenceSheetsToWorkbook(workbook, {
    provenance: data.provenance,
    deterministicIntelligence: data.deterministicIntelligence,
    aiSynthesis: data.aiSynthesis,
    defaultProjectId: data.projectId
  });

  const buffer = await workbook.xlsx.writeBuffer();
  const finalBuffer = Buffer.from(buffer);
  notifyAiSynthesisIncorporated(options, data.aiSynthesis, renderedCounts);
  return finalBuffer;
}

/**
 * Builds an Excel workbook for an Executive Management Review.
 */
export async function generateManagementReviewExcel(
  data: ManagementReviewData,
  options?: ReportBuilderOptions
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'EchoNote Enterprise Intelligence';
  workbook.created = new Date();

  const totalRiskRows = data.overdueCommitments.length + data.blockersAndRisks.length;
  const riskLastRow = Math.max(2, totalRiskRows + 1);
  const decisionsLastRow = Math.max(2, (data.keyDecisions?.length || 0) + 1);

  // Sheet 1: Executive Dashboard
  const execSheet = workbook.addWorksheet('Executive Dashboard', {
    views: [{ showGridLines: true }]
  });

  execSheet.columns = [
    { header: 'Section', key: 'sec', width: 32 },
    { header: 'Content', key: 'content', width: 75 }
  ];

  execSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  execSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };

  execSheet.addRow({ sec: 'Scope Context', content: sanitizeSpreadsheetText(data.projectName || 'All Projects Portfolio') });
  execSheet.addRow({ sec: 'Reporting Period', content: sanitizeSpreadsheetText(`${data.reportingPeriod.startDate} to ${data.reportingPeriod.endDate}`) });
  const genRow = execSheet.addRow({ sec: 'Report Generated At', content: toExcelDateOrText(data.generatedAt, data.generatedAt) });
  if (genRow.getCell(2).value instanceof Date) genRow.getCell(2).numFmt = 'yyyy-mm-dd';
  execSheet.addRow({});

  execSheet.addRow({ sec: 'EXECUTIVE SUMMARY', content: '' });
  execSheet.lastRow!.font = { bold: true, color: { argb: `FF${BRAND_ACCENT}` } };
  data.executiveSummary.forEach((bullet, idx) => {
    execSheet.addRow({ sec: `Key Takeaway ${idx + 1}`, content: sanitizeSpreadsheetText(bullet) });
  });

  execSheet.addRow({});
  execSheet.addRow({ sec: 'PORTFOLIO KPI SUMMARY', content: '' });
  execSheet.lastRow!.font = { bold: true, color: { argb: `FF${BRAND_ACCENT}` } };

  const totalRow = execSheet.addRow({ sec: 'Total Tasks Tracked', content: data.metrics.totalTasks });
  const totalCellRef = `B${totalRow.number}`;
  totalRow.getCell(2).numFmt = '#,##0';

  const compRow = execSheet.addRow({ sec: 'Completed Deliverables', content: data.metrics.completedTasks });
  const compCellRef = `B${compRow.number}`;
  compRow.getCell(2).numFmt = '#,##0';

  const compRate = data.metrics.totalTasks > 0 ? data.metrics.completedTasks / data.metrics.totalTasks : 0;
  const rateRow = execSheet.addRow({
    sec: 'Completion Rate',
    content: { formula: `IF(${totalCellRef}>0,${compCellRef}/${totalCellRef},0)`, result: compRate }
  });
  rateRow.getCell(2).numFmt = '0.0%';

  const overdueRow = execSheet.addRow({
    sec: 'Overdue Commitments',
    content: totalRiskRows > 0
      ? { formula: `COUNTIF('Risks & Overdue Work'!A2:A${riskLastRow},"Overdue Commitment")`, result: data.metrics.overdueTasks }
      : data.metrics.overdueTasks
  });
  overdueRow.getCell(2).numFmt = '#,##0';

  const blockedRow = execSheet.addRow({
    sec: 'Blocked Tasks with Dependency Risks',
    content: totalRiskRows > 0
      ? { formula: `COUNTIF('Risks & Overdue Work'!A2:A${riskLastRow},"Dependency Blocker")`, result: data.metrics.blockedTasks }
      : data.metrics.blockedTasks
  });
  blockedRow.getCell(2).numFmt = '#,##0';

  const decRow = execSheet.addRow({
    sec: 'Decisions Logged',
    content: (data.keyDecisions?.length || 0) > 0
      ? { formula: `COUNTA('Decisions for Management'!A2:A${decisionsLastRow})`, result: data.keyDecisions.length }
      : 0
  });
  decRow.getCell(2).numFmt = '#,##0';

  // Sheet 2: Blockers, Risks & Overdue Commitments
  const risksSheet = workbook.addWorksheet('Risks & Overdue Work', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  risksSheet.columns = [
    { header: 'Category', key: 'cat', width: 20 },
    { header: 'Task / Item', key: 'item', width: 35 },
    { header: 'Owner', key: 'owner', width: 25 },
    { header: 'Severity / Priority', key: 'sev', width: 18 },
    { header: 'Due Date / Age', key: 'due', width: 24 },
    { header: 'Risk Rationale', key: 'rationale', width: 45 }
  ];

  risksSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  risksSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };
  risksSheet.autoFilter = 'A1:F1';

  data.overdueCommitments.forEach(c => {
    risksSheet.addRow({
      cat: 'Overdue Commitment',
      item: sanitizeSpreadsheetText(c.taskTitle),
      owner: sanitizeSpreadsheetText(c.owner),
      sev: sanitizeSpreadsheetText(c.priority),
      due: sanitizeSpreadsheetText(`${c.dueDate} (${c.daysOverdue} days late)`),
      rationale: 'Task deadline passed without completion'
    });
  });

  data.blockersAndRisks.forEach(b => {
    risksSheet.addRow({
      cat: 'Dependency Blocker',
      item: sanitizeSpreadsheetText(b.taskTitle),
      owner: sanitizeSpreadsheetText(b.owner),
      sev: sanitizeSpreadsheetText(b.severity),
      due: 'Blocked',
      rationale: sanitizeSpreadsheetText(b.blockerReason)
    });
  });

  if (totalRiskRows > 0) {
    addSeverityConditionalFormatting(risksSheet, `D2:D${riskLastRow}`);
  }

  // Sheet 3: Key Decisions
  const decisionsSheet = workbook.addWorksheet('Decisions for Management', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
  });

  decisionsSheet.columns = [
    { header: 'Decision', key: 'decision', width: 45 },
    { header: 'Date', key: 'date', width: 14 },
    { header: 'Context / Rationale', key: 'context', width: 45 }
  ];

  decisionsSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  decisionsSheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: `FF${BRAND_PRIMARY}` }
  };
  decisionsSheet.autoFilter = 'A1:C1';

  data.keyDecisions.forEach(d => {
    const row = decisionsSheet.addRow({
      decision: sanitizeSpreadsheetText(d.decision),
      date: toExcelDateOrText(d.date, d.date),
      context: sanitizeSpreadsheetText(d.context || 'Recorded during meeting')
    });
    if (row.getCell(2).value instanceof Date) row.getCell(2).numFmt = 'yyyy-mm-dd';
  });

  // Sheet 4 (Optional): Continuity-Aware Execution Agenda, Pending Recommendations & Risk Delta
  if (
    data.structuredAgenda ||
    (data.pendingRecommendations && data.pendingRecommendations.length > 0) ||
    (data.approvedUnappliedRecommendations && data.approvedUnappliedRecommendations.length > 0) ||
    data.riskDiffSummary
  ) {
    const agendaSheet = workbook.addWorksheet('Execution Agenda & Review', {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1, showGridLines: true }]
    });
    agendaSheet.columns = [
      { header: 'Type', key: 'kind', width: 24 },
      { header: 'Priority / Tier', key: 'tier', width: 18 },
      { header: 'Title', key: 'title', width: 38 },
      { header: 'Details / Evidence', key: 'details', width: 48 },
      { header: 'Provenance / Target', key: 'prov', width: 28 }
    ];
    agendaSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    agendaSheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: `FF${BRAND_PRIMARY}` }
    };
    agendaSheet.autoFilter = 'A1:E1';

    if (data.riskDiffSummary) {
      agendaSheet.addRow({
        kind: 'Risk Comparison',
        tier: 'Summary',
        title: sanitizeSpreadsheetText(`New: ${data.riskDiffSummary.newRiskIds.length} | Continuing: ${data.riskDiffSummary.continuingRiskIds.length} | Resolved: ${data.riskDiffSummary.resolvedRiskIds.length}`),
        details: sanitizeSpreadsheetText(
          `New risk IDs: ${data.riskDiffSummary.newRiskIds.slice(0, 5).join(', ') || 'None'}`
        ),
        prov: sanitizeSpreadsheetText(data.riskDiffSummary.previousOccurrenceId || 'Initial baseline')
      });
    }

    (data.structuredAgenda?.items || []).slice(0, 25).forEach(ag => {
      agendaSheet.addRow({
        kind: sanitizeSpreadsheetText(`Agenda (${ag.category})`),
        tier: sanitizeSpreadsheetText(`Tier ${ag.priorityTier} / ${ag.severity}`),
        title: sanitizeSpreadsheetText(ag.title),
        details: sanitizeSpreadsheetText(ag.evidence?.[0] || ag.discussionObjective),
        prov: sanitizeSpreadsheetText(
          [ag.sourceTaskId, ...(ag.sourceMeetingIds || [])].filter(Boolean).join(', ') || 'Project Execution'
        )
      });
    });

    (data.pendingRecommendations || []).slice(0, 15).forEach(pr => {
      agendaSheet.addRow({
        kind: 'Pending Recommendation',
        tier: sanitizeSpreadsheetText(pr.priority),
        title: sanitizeSpreadsheetText(pr.title),
        details: sanitizeSpreadsheetText(`Advisory only (${pr.type}) — awaiting editor approval`),
        prov: sanitizeSpreadsheetText(pr.targetId)
      });
    });

    (data.approvedUnappliedRecommendations || []).slice(0, 15).forEach(ar => {
      agendaSheet.addRow({
        kind: 'Approved (Unapplied)',
        tier: sanitizeSpreadsheetText(ar.priority),
        title: sanitizeSpreadsheetText(ar.title),
        details: sanitizeSpreadsheetText(`Approved (${ar.type}) — awaiting explicit apply execution`),
        prov: sanitizeSpreadsheetText(ar.targetId)
      });
    });
    applyWrappedRowSizing(agendaSheet, [3, 4, 5]);
  }

  applyWrappedRowSizing(execSheet, [2]);
  applyWrappedRowSizing(risksSheet, [2, 3, 5, 6]);
  applyWrappedRowSizing(decisionsSheet, [1, 3]);

  const renderedCounts = appendIntelligenceSheetsToWorkbook(workbook, {
    provenance: data.provenance,
    deterministicIntelligence: data.deterministicIntelligence,
    aiSynthesis: data.aiSynthesis,
    reportLimitations: data.limitations,
    defaultProjectId: data.projectId
  });

  const buffer = await workbook.xlsx.writeBuffer();
  const finalBuffer = Buffer.from(buffer);
  notifyAiSynthesisIncorporated(options, data.aiSynthesis, renderedCounts);
  return finalBuffer;
}

// ============================================================================
// POWERPOINT REPORT BUILDERS
// ============================================================================

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function truncatePptText(text: string | undefined | null, maxLen: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

function splitLongTextForPptx(text: string, maxCharsPerBlock = 650): string[] {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxCharsPerBlock) return [clean];

  const blocks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxCharsPerBlock) {
    let splitAt = remaining.lastIndexOf('. ', maxCharsPerBlock);
    if (splitAt < Math.floor(maxCharsPerBlock * 0.4)) {
      splitAt = remaining.lastIndexOf(' ', maxCharsPerBlock);
    }
    if (splitAt <= 0) {
      splitAt = maxCharsPerBlock;
    } else if (remaining[splitAt] === '.') {
      splitAt += 1;
    }
    blocks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining.length > 0) {
    blocks.push(remaining);
  }
  return blocks;
}

function sanitizePptField(value: any, maxLen?: number, onAbbreviated?: () => void): string {
  const sanitized = sanitizeSpreadsheetText(value).replace(/\s+/g, ' ').trim();
  if (typeof maxLen === 'number' && sanitized.length > maxLen) {
    onAbbreviated?.();
    return truncatePptText(sanitized, maxLen);
  }
  return sanitized;
}

function addPptIntelligenceSlideHeader(pptx: any, slides: any[], title: string, subtitle?: string): any {
  const slide = pptx.addSlide();
  slides.push(slide);
  slide.addText(title, {
    x: 0.8,
    y: 0.45,
    w: 11.7,
    h: 0.45,
    fontSize: 21,
    bold: true,
    color: BRAND_PRIMARY,
    fontFace: 'Arial'
  });
  if (subtitle) {
    slide.addText(subtitle, {
      x: 0.8,
      y: 0.92,
      w: 11.7,
      h: 0.35,
      fontSize: 10,
      italic: true,
      color: BRAND_MUTED,
      fontFace: 'Arial'
    });
  }
  return slide;
}

function appendPptIntelligenceOverviewSlides(
  pptx: any,
  slides: any[],
  params: {
    provenance?: ReportProvenanceMetadata;
    deterministicIntelligence?: ReportDeterministicIntelligence;
    aiSynthesis?: ReportAiSynthesisSection;
    defaultProjectId?: string;
    reportingPeriodLabel: string;
    onAbbreviated: () => void;
  }
): void {
  const { provenance, deterministicIntelligence: di, aiSynthesis: ai, defaultProjectId, reportingPeriodLabel, onAbbreviated } = params;
  if (!di && !provenance) return;

  const overviewSlide = addPptIntelligenceSlideHeader(
    pptx,
    slides,
    'Intelligence & Evidence Overview',
    'Epistemic Distinction: Recorded Facts (observed records) | Deterministic Findings (rule-based) | AI Interpretations (advisory)'
  );

  const overviewBullets: Array<{ text: string; options: any }> = [];
  overviewBullets.push({
    text: `Reporting Period: ${sanitizePptField(reportingPeriodLabel, 140, onAbbreviated)}`,
    options: { bullet: true, bold: true, fontSize: 11, color: BRAND_PRIMARY, fontFace: 'Arial', breakLine: true }
  });

  if (provenance?.reportingContext) {
    const rc = provenance.reportingContext;
    overviewBullets.push({
      text: `Provenance Context: Evidence date ${sanitizePptField(rc.evidenceDate, 40, onAbbreviated)} | Collection: ${rc.isTruncated ? 'TRUNCATED (partial evaluation)' : 'Complete'}${rc.missingCategories?.length ? ` | Missing: ${sanitizePptField(rc.missingCategories.join(', '), 80, onAbbreviated)}` : ''}`,
      options: { bullet: true, fontSize: 10.5, color: '334155', fontFace: 'Arial', breakLine: true }
    });
  }

  if (di) {
    const statuses: string[] = [];
    if (di.executionSignals) statuses.push(`Execution Signals: ${di.executionSignals.status} (${di.executionSignals.totalSignals} findings)`);
    if (di.riskEvaluation) statuses.push(`Risk Evaluation: ${di.riskEvaluation.status} (${di.riskEvaluation.totalRisks} findings)`);
    if (di.continuity) statuses.push(`Continuity: ${di.continuity.status} (${di.continuity.unresolvedItemsCount} unresolved)`);
    overviewBullets.push({
      text: `Deterministic Intelligence Statuses: ${sanitizePptField(statuses.join(' | '), 180, onAbbreviated)}`,
      options: { bullet: true, fontSize: 10.5, color: '334155', fontFace: 'Arial', breakLine: true }
    });
  } else {
    overviewBullets.push({
      text: 'Deterministic Intelligence Status: Not attached to this report.',
      options: { bullet: true, fontSize: 10.5, color: BRAND_MUTED, fontFace: 'Arial', breakLine: true }
    });
  }

  const aiStatusLabel = !ai
    ? 'Not attached (AI synthesis disabled or unavailable; deterministic intelligence preserved)'
    : `${ai.status} (${ai.conclusions.length} conclusions, ${ai.recommendations.length} recommendations)`;
  overviewBullets.push({
    text: `AI Synthesis Status: ${sanitizePptField(aiStatusLabel, 150, onAbbreviated)}`,
    options: { bullet: true, fontSize: 10.5, color: ai?.status === 'failed' ? BRAND_DANGER : '334155', fontFace: 'Arial', breakLine: true }
  });

  if (provenance?.evidenceItems && provenance.evidenceItems.length > 0) {
    const counts = new Map<string, number>();
    provenance.evidenceItems.forEach((ev) => {
      counts.set(ev.classification, (counts.get(ev.classification) || 0) + 1);
    });
    const classSummary = Array.from(counts.entries())
      .map(([cls, count]) => `${cls}: ${count}`)
      .join(', ');
    overviewBullets.push({
      text: `Server Provenance Evidence (${provenance.evidenceItems.length} items): ${sanitizePptField(classSummary, 160, onAbbreviated)}`,
      options: { bullet: true, fontSize: 10.5, color: '334155', fontFace: 'Arial', breakLine: true }
    });
  }

  overviewSlide.addText(overviewBullets, {
    x: 0.8,
    y: 1.4,
    w: 11.7,
    h: 5.2,
    valign: 'top'
  });

  // Paginated Deterministic Findings Table
  if (di) {
    type DetRow = {
      section: string;
      projectId: string;
      statusType: string;
      finding: string;
      periodRef: string;
    };
    const rows: DetRow[] = [];
    const fallbackProject = defaultProjectId || 'Portfolio';

    if (di.executionSignals) {
      const sec = di.executionSignals;
      const periodText = formatIntelligencePeriod(sec.period);
      if (sec.signals.length > 0) {
        sec.signals.forEach((sig) => {
          rows.push({
            section: 'Execution Signals',
            projectId: sanitizePptField(sig.projectId || fallbackProject, 28, onAbbreviated),
            statusType: `${sec.status} / ${sig.signalType}`,
            finding: sanitizePptField(`${sig.title}: ${sig.evidence}`, 150, onAbbreviated),
            periodRef: sanitizePptField(`${periodText}${sig.evidenceInsightId ? ` | Ref: ${sig.evidenceInsightId}` : ''}`, 90, onAbbreviated)
          });
        });
      } else {
        rows.push({
          section: 'Execution Signals',
          projectId: sanitizePptField(fallbackProject, 28, onAbbreviated),
          statusType: sec.status,
          finding: sanitizePptField(
            sec.failureReason
              ? `No findings (${sec.status}): ${sanitizeFailureReasonForReport(sec.failureReason)}`
              : `No execution signals recorded (status: ${sec.status})`,
            150,
            onAbbreviated
          ),
          periodRef: sanitizePptField(periodText, 90, onAbbreviated)
        });
      }
    }

    if (di.riskEvaluation) {
      const sec = di.riskEvaluation;
      const periodText = formatIntelligencePeriod(sec.period);
      if (sec.risks.length > 0) {
        sec.risks.forEach((risk) => {
          rows.push({
            section: 'Risk Evaluation',
            projectId: sanitizePptField(risk.projectId || fallbackProject, 28, onAbbreviated),
            statusType: `${sec.status} / ${risk.riskType} (${risk.severity})`,
            finding: sanitizePptField(`${risk.title}: ${risk.evidence}`, 150, onAbbreviated),
            periodRef: sanitizePptField(`${periodText}${risk.evidenceInsightId ? ` | Ref: ${risk.evidenceInsightId}` : ''}`, 90, onAbbreviated)
          });
        });
      } else {
        rows.push({
          section: 'Risk Evaluation',
          projectId: sanitizePptField(fallbackProject, 28, onAbbreviated),
          statusType: sec.status,
          finding: sanitizePptField(
            sec.failureReason
              ? `No findings (${sec.status}): ${sanitizeFailureReasonForReport(sec.failureReason)}`
              : `No risk findings recorded (status: ${sec.status})`,
            150,
            onAbbreviated
          ),
          periodRef: sanitizePptField(periodText, 90, onAbbreviated)
        });
      }
    }

    if (di.continuity) {
      const sec = di.continuity;
      const periodText = formatIntelligencePeriod(sec.period);
      if (sec.findings.length > 0) {
        sec.findings.forEach((f) => {
          rows.push({
            section: 'Continuity',
            projectId: sanitizePptField(f.projectId || fallbackProject, 28, onAbbreviated),
            statusType: `${sec.status} / ${f.category}`,
            finding: sanitizePptField(`${f.title}: ${f.reason}`, 150, onAbbreviated),
            periodRef: sanitizePptField(`${periodText}${f.evidenceInsightId ? ` | Ref: ${f.evidenceInsightId}` : ''}`, 90, onAbbreviated)
          });
        });
      } else {
        rows.push({
          section: 'Continuity',
          projectId: sanitizePptField(fallbackProject, 28, onAbbreviated),
          statusType: sec.status,
          finding: sanitizePptField(
            sec.failureReason
              ? `No findings (${sec.status}): ${sanitizeFailureReasonForReport(sec.failureReason)}`
              : `No continuity findings recorded (status: ${sec.status})`,
            150,
            onAbbreviated
          ),
          periodRef: sanitizePptField(periodText, 90, onAbbreviated)
        });
      }
    }

    const detChunks = chunkArray(rows, 5);
    detChunks.forEach((chunk, pageIdx) => {
      const slide = addPptIntelligenceSlideHeader(
        pptx,
        slides,
        `Deterministic Intelligence Findings ${detChunks.length > 1 ? `(${pageIdx + 1}/${detChunks.length})` : ''}`,
        'Rule-based deterministic evaluations — distinct from recorded facts and AI interpretations'
      );
      const tableRows = [
        [
          { text: 'Section', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Project', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Status / Type', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Deterministic Finding', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Period & Evidence Ref', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...chunk.map((r) => [
          { text: r.section },
          { text: r.projectId },
          { text: r.statusType },
          { text: r.finding },
          { text: r.periodRef }
        ])
      ];
      slide.addTable(tableRows, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [1.6, 1.5, 2.0, 4.4, 2.2],
        fontSize: 9.5,
        fontFace: 'Arial',
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    });
  }
}

function appendPptAiConclusionsSlides(
  pptx: any,
  slides: any[],
  ai: ReportAiSynthesisSection | undefined,
  evidenceMap: Map<string, ReportInsightEvidence>,
  onAbbreviated: () => void
): { unresolvedIds: string[]; renderedCount: number } {
  if (!ai || !Array.isArray(ai.conclusions) || ai.conclusions.length === 0) {
    return { unresolvedIds: [], renderedCount: 0 };
  }

  const unresolvedAll: string[] = [];
  let renderedCount = 0;
  const chunks = chunkArray(ai.conclusions, 2);
  chunks.forEach((chunk, pageIdx) => {
    const slide = addPptIntelligenceSlideHeader(
      pptx,
      slides,
      `AI Conclusions ${chunks.length > 1 ? `(${pageIdx + 1}/${chunks.length})` : ''}`,
      'AI INTERPRETATION — Advisory synthesis; NOT recorded facts or deterministic findings'
    );

    chunk.forEach((c, idx) => {
      const topY = 1.4 + idx * 2.7;
      slide.addShape(pptx.ShapeType.rect, {
        x: 0.8,
        y: topY,
        w: 11.7,
        h: 2.5,
        fill: { color: BRAND_BG },
        line: { color: 'CBD5E1', pt: 0.75 }
      });

      const resolved = resolveSupportingEvidenceIds(c.supportingEvidenceIds, evidenceMap);
      unresolvedAll.push(...resolved.unresolvedIds);

      const headerLine = sanitizePptField(
        `[${c.category}] Project: ${c.projectId} | Origin: AI Interpretation | Evidence Strength: ${c.evidenceStrength} | Confidence: ${c.interpretationConfidence}`,
        140,
        onAbbreviated
      );
      const stmtLine = sanitizePptField(c.statement, 280, onAbbreviated);
      const periodLine = sanitizePptField(`Period: ${formatIntelligencePeriod(c.reportingPeriod)}`, 120, onAbbreviated);
      const evLine = sanitizePptField(`Supporting Evidence: ${resolved.formatted}`, 150, onAbbreviated);
      const limLine = sanitizePptField(
        `Limitations: ${(c.limitations || []).join('; ') || 'None'}`,
        140,
        onAbbreviated
      );

      slide.addText(
        [
          { text: headerLine, options: { bold: true, fontSize: 10, color: BRAND_ACCENT, fontFace: 'Arial', breakLine: true } },
          { text: stmtLine, options: { bold: true, fontSize: 10.5, color: BRAND_PRIMARY, fontFace: 'Arial', breakLine: true } },
          { text: periodLine, options: { fontSize: 9, color: BRAND_MUTED, fontFace: 'Arial', breakLine: true } },
          { text: evLine, options: { fontSize: 9, color: '334155', fontFace: 'Arial', breakLine: true } },
          { text: limLine, options: { italic: true, fontSize: 9, color: BRAND_MUTED, fontFace: 'Arial', breakLine: false } }
        ],
        { x: 0.95, y: topY + 0.08, w: 11.4, h: 2.35, valign: 'top' }
      );
      renderedCount += 1;
    });
  });

  return { unresolvedIds: unresolvedAll, renderedCount };
}

function appendPptAiRecommendationsSlides(
  pptx: any,
  slides: any[],
  ai: ReportAiSynthesisSection | undefined,
  evidenceMap: Map<string, ReportInsightEvidence>,
  onAbbreviated: () => void
): { unresolvedIds: string[]; renderedCount: number } {
  if (!ai || !Array.isArray(ai.recommendations) || ai.recommendations.length === 0) {
    return { unresolvedIds: [], renderedCount: 0 };
  }

  const unresolvedAll: string[] = [];
  let renderedCount = 0;
  const chunks = chunkArray(ai.recommendations, 2);
  chunks.forEach((chunk, pageIdx) => {
    const slide = addPptIntelligenceSlideHeader(
      pptx,
      slides,
      `Proposed AI Recommendations ${chunks.length > 1 ? `(${pageIdx + 1}/${chunks.length})` : ''}`,
      'Advisory AI recommendations only — NOT approved, accepted, or executed'
    );

    chunk.forEach((rec, idx) => {
      const topY = 1.4 + idx * 2.7;
      slide.addShape(pptx.ShapeType.rect, {
        x: 0.8,
        y: topY,
        w: 11.7,
        h: 2.55,
        fill: { color: BRAND_BG },
        line: { color: BRAND_WARNING, pt: 1.0 }
      });

      const resolved = resolveSupportingEvidenceIds(rec.supportingEvidenceIds, evidenceMap);
      unresolvedAll.push(...resolved.unresolvedIds);

      const approvalLine = 'REQUIRES HUMAN APPROVAL — Advisory AI recommendation; not approved or applied.';
      const metaLine = sanitizePptField(
        `Priority: ${rec.priority.toUpperCase()} (${rec.priorityJustification}) | Project: ${rec.projectId} | ID: ${rec.recommendationId}`,
        140,
        onAbbreviated
      );
      const actionLine = sanitizePptField(`Proposed Action: ${rec.proposedAction}`, 180, onAbbreviated);
      const rationaleLine = sanitizePptField(
        `Rationale: ${rec.rationale} | Expected Outcome: ${rec.expectedOutcomeHypothesis}`,
        200,
        onAbbreviated
      );
      const evLimLine = sanitizePptField(
        `Evidence: ${resolved.formatted} | Limitations: ${(rec.limitations || []).join('; ') || 'None'}`,
        160,
        onAbbreviated
      );

      slide.addText(
        [
          { text: approvalLine, options: { bold: true, fontSize: 9.5, color: BRAND_DANGER, fontFace: 'Arial', breakLine: true } },
          { text: metaLine, options: { bold: true, fontSize: 9.5, color: BRAND_PRIMARY, fontFace: 'Arial', breakLine: true } },
          { text: actionLine, options: { bold: true, fontSize: 10, color: BRAND_PRIMARY, fontFace: 'Arial', breakLine: true } },
          { text: rationaleLine, options: { fontSize: 9, color: '334155', fontFace: 'Arial', breakLine: true } },
          { text: evLimLine, options: { italic: true, fontSize: 8.5, color: BRAND_MUTED, fontFace: 'Arial', breakLine: false } }
        ],
        { x: 0.95, y: topY + 0.06, w: 11.4, h: 2.42, valign: 'top' }
      );
      renderedCount += 1;
    });
  });

  return { unresolvedIds: unresolvedAll, renderedCount };
}

function appendPptEvidenceReferencesSlides(
  pptx: any,
  slides: any[],
  provenance: ReportProvenanceMetadata | undefined,
  unresolvedAiEvidenceIds: string[],
  onAbbreviated: () => void
): void {
  const items = provenance?.evidenceItems || [];
  const unresolved = Array.from(new Set(unresolvedAiEvidenceIds));
  if (items.length === 0 && unresolved.length === 0) return;

  type EvRow = {
    id: string;
    classification: string;
    statementQuality: string;
    locators: string;
    methodLim: string;
  };
  const rows: EvRow[] = items.map((ev) => {
    const qualityParts = [
      `strength=${ev.quality?.evidenceStrength || 'N/A'}`,
      `completeness=${ev.quality?.dataCompleteness || 'N/A'}`,
      ev.quality?.interpretationConfidence ? `confidence=${ev.quality.interpretationConfidence}` : ''
    ].filter(Boolean);
    const methodLimParts = [
      ev.calculationMethod ? `Method: ${ev.calculationMethod}` : '',
      ev.limitations && ev.limitations.length > 0 ? `Limits: ${ev.limitations.join('; ')}` : ''
    ].filter(Boolean);

    return {
      id: sanitizePptField(ev.insightId, 32, onAbbreviated),
      classification: sanitizePptField(formatClassificationLabel(ev.classification), 40, onAbbreviated),
      statementQuality: sanitizePptField(`${ev.statement} (${qualityParts.join(', ')})`, 160, onAbbreviated),
      locators: sanitizePptField(formatEvidenceLocators(ev.locators, onAbbreviated), 110, onAbbreviated),
      methodLim: sanitizePptField(methodLimParts.join(' | ') || 'N/A', 100, onAbbreviated)
    };
  });

  unresolved.forEach((uid) => {
    rows.push({
      id: sanitizePptField(uid, 32, onAbbreviated),
      classification: 'Unresolved Evidence Reference',
      statementQuality: sanitizePptField(
        `Referenced by AI synthesis (${uid}), but no matching server provenance evidence record was found. Disclosed rather than fabricated.`,
        160,
        onAbbreviated
      ),
      locators: 'None (unresolved)',
      methodLim: 'Cannot verify against provenance.evidenceItems'
    });
  });

  const chunks = chunkArray(rows, 5);
  chunks.forEach((chunk, pageIdx) => {
    const slide = addPptIntelligenceSlideHeader(
      pptx,
      slides,
      `Evidence References ${chunks.length > 1 ? `(${pageIdx + 1}/${chunks.length})` : ''}`,
      'Server-provided provenance.evidenceItems — preserving classification and project attribution'
    );
    const tableRows = [
      [
        { text: 'Evidence ID', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Classification', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Statement & Quality', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Source Locators', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Method / Limitations', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
      ],
      ...chunk.map((r) => [
        { text: r.id },
        { text: r.classification },
        { text: r.statementQuality },
        { text: r.locators },
        { text: r.methodLim }
      ])
    ];
    slide.addTable(tableRows, {
      x: 0.8,
      y: 1.35,
      w: 11.7,
      colW: [1.8, 2.0, 3.7, 2.2, 2.0],
      fontSize: 9,
      fontFace: 'Arial',
      border: { pt: 0.5, color: 'CBD5E1' },
      autoPage: false
    });
  });
}

function appendPptLimitationsAndDisclosuresSlides(
  pptx: any,
  slides: any[],
  params: {
    provenance?: ReportProvenanceMetadata;
    deterministicIntelligence?: ReportDeterministicIntelligence;
    aiSynthesis?: ReportAiSynthesisSection;
    reportLimitations?: string[];
    unresolvedAiEvidenceIds?: string[];
    getHasAbbreviatedContent: () => boolean;
    onAbbreviated: () => void;
  }
): void {
  const {
    provenance,
    deterministicIntelligence: di,
    aiSynthesis: ai,
    reportLimitations,
    unresolvedAiEvidenceIds,
    getHasAbbreviatedContent,
    onAbbreviated
  } = params;

  const hasReportLimitations = Array.isArray(reportLimitations) && reportLimitations.length > 0;
  const hasUnresolved = Array.isArray(unresolvedAiEvidenceIds) && unresolvedAiEvidenceIds.length > 0;
  if (!provenance && !di && !ai && !hasReportLimitations && !hasUnresolved && !getHasAbbreviatedContent()) {
    return;
  }

  const disclosures: Array<{ label: string; isError?: boolean }> = [];

  if (provenance?.reportingContext) {
    const rc = provenance.reportingContext;
    disclosures.push({
      label: sanitizePptField(
        `Provenance Context (${rc.evidenceDate}): ${rc.isTruncated ? 'Collection was truncated; omitted records were not evaluated.' : 'Collection completed without truncation.'}`,
        220,
        onAbbreviated
      )
    });
    if (rc.missingCategories?.length) {
      disclosures.push({
        label: sanitizePptField(`Missing Evidence Categories: ${rc.missingCategories.join(', ')}`, 200, onAbbreviated)
      });
    }
    (rc.capabilityLimitations || []).forEach((lim) => {
      disclosures.push({ label: sanitizePptField(`Capability Limitation: ${lim}`, 200, onAbbreviated) });
    });
    (rc.limitations || []).forEach((lim) => {
      disclosures.push({ label: sanitizePptField(`Provenance Limitation: ${lim}`, 200, onAbbreviated) });
    });
  }

  if (di) {
    const sections = [
      di.executionSignals && {
        name: 'Execution Signals',
        status: di.executionSignals.status,
        limitations: di.executionSignals.limitations || [],
        warnings: di.executionSignals.warnings || [],
        failureReason: di.executionSignals.failureReason
      },
      di.riskEvaluation && {
        name: 'Risk Evaluation',
        status: di.riskEvaluation.status,
        limitations: di.riskEvaluation.historicalDataLimitations || [],
        warnings: di.riskEvaluation.warnings || [],
        failureReason: di.riskEvaluation.failureReason
      },
      di.continuity && {
        name: 'Continuity',
        status: di.continuity.status,
        limitations: di.continuity.limitations || [],
        warnings: di.continuity.warnings || [],
        failureReason: di.continuity.failureReason
      }
    ].filter(Boolean) as Array<{
      name: string;
      status: string;
      limitations: string[];
      warnings: string[];
      failureReason?: string;
    }>;

    sections.forEach((sec) => {
      const statusDetail = sec.failureReason
        ? `${sec.name} (${sec.status}): ${sanitizeFailureReasonForReport(sec.failureReason)}`
        : `${sec.name} evaluation status: ${sec.status}`;
      disclosures.push({ label: sanitizePptField(statusDetail, 220, onAbbreviated), isError: sec.status === 'failed' });
      sec.limitations.forEach((lim) => {
        disclosures.push({ label: sanitizePptField(`${sec.name} Limitation: ${lim}`, 200, onAbbreviated) });
      });
      sec.warnings.forEach((warn) => {
        disclosures.push({ label: sanitizePptField(`${sec.name} Warning: ${warn}`, 200, onAbbreviated) });
      });
    });
  }

  if (!ai) {
    disclosures.push({
      label: 'AI Synthesis: Not attached (AI synthesis was not requested or attached to this report).'
    });
  } else {
    const aiDetail = ai.status === 'failed'
      ? `AI Synthesis (failed): ${sanitizeFailureReasonForReport(ai.failureReason)}`
      : `AI Synthesis (${ai.status}): ${ai.conclusions.length} conclusions, ${ai.recommendations.length} recommendations (all require human approval).`;
    disclosures.push({ label: sanitizePptField(aiDetail, 220, onAbbreviated), isError: ai.status === 'failed' });
    (ai.limitations || []).forEach((lim) => {
      disclosures.push({ label: sanitizePptField(`AI Limitation: ${lim}`, 200, onAbbreviated) });
    });
    (ai.warnings || []).forEach((warn) => {
      disclosures.push({ label: sanitizePptField(`AI Warning: ${warn}`, 200, onAbbreviated) });
    });
  }

  (reportLimitations || []).forEach((lim) => {
    disclosures.push({ label: sanitizePptField(`Report Limitation: ${lim}`, 200, onAbbreviated) });
  });

  if (hasUnresolved) {
    const uniqueUnresolved = Array.from(new Set(unresolvedAiEvidenceIds));
    disclosures.push({
      label: sanitizePptField(
        `Unresolved Evidence Reference(s): ${uniqueUnresolved.join(', ')} (not found in provenance.evidenceItems; disclosed without fabrication).`,
        220,
        onAbbreviated
      ),
      isError: true
    });
  }

  if (getHasAbbreviatedContent()) {
    disclosures.push({
      label: 'Abbreviated Presentation Notice: This PowerPoint presentation contains abbreviated text for slide layout readability. The XLSX export provides the full-detail version.'
    });
  }

  const chunks = chunkArray(disclosures, 8);
  chunks.forEach((chunk, pageIdx) => {
    const slide = addPptIntelligenceSlideHeader(
      pptx,
      slides,
      `Limitations & Disclosures ${chunks.length > 1 ? `(${pageIdx + 1}/${chunks.length})` : ''}`,
      'Evaluation statuses, provenance limitations, warnings, and safe failure disclosures'
    );
    slide.addText(
      chunk.map((d) => ({
        text: d.label,
        options: {
          bullet: true,
          fontSize: 10,
          color: d.isError ? BRAND_DANGER : '334155',
          fontFace: 'Arial',
          breakLine: true
        }
      })),
      { x: 0.8, y: 1.4, w: 11.7, h: 5.3, valign: 'top' }
    );
  });
}

function appendIntelligenceSlidesToPresentation(
  pptx: any,
  slides: any[],
  params: {
    provenance?: ReportProvenanceMetadata;
    deterministicIntelligence?: ReportDeterministicIntelligence;
    aiSynthesis?: ReportAiSynthesisSection;
    reportLimitations?: string[];
    defaultProjectId?: string;
    reportingPeriodLabel: string;
  }
): { renderedConclusionsCount: number; renderedRecommendationsCount: number } {
  let hasAbbreviatedContent = false;
  const markAbbreviated = () => {
    hasAbbreviatedContent = true;
  };

  const evidenceMap = new Map<string, ReportInsightEvidence>();
  (params.provenance?.evidenceItems || []).forEach((ev) => {
    evidenceMap.set(ev.insightId, ev);
  });

  appendPptIntelligenceOverviewSlides(pptx, slides, {
    provenance: params.provenance,
    deterministicIntelligence: params.deterministicIntelligence,
    aiSynthesis: params.aiSynthesis,
    defaultProjectId: params.defaultProjectId,
    reportingPeriodLabel: params.reportingPeriodLabel,
    onAbbreviated: markAbbreviated
  });

  const conclusionsResult = appendPptAiConclusionsSlides(
    pptx,
    slides,
    params.aiSynthesis,
    evidenceMap,
    markAbbreviated
  );
  const recsResult = appendPptAiRecommendationsSlides(
    pptx,
    slides,
    params.aiSynthesis,
    evidenceMap,
    markAbbreviated
  );
  const unresolvedAll = [...conclusionsResult.unresolvedIds, ...recsResult.unresolvedIds];

  appendPptEvidenceReferencesSlides(pptx, slides, params.provenance, unresolvedAll, markAbbreviated);

  appendPptLimitationsAndDisclosuresSlides(pptx, slides, {
    provenance: params.provenance,
    deterministicIntelligence: params.deterministicIntelligence,
    aiSynthesis: params.aiSynthesis,
    reportLimitations: params.reportLimitations,
    unresolvedAiEvidenceIds: unresolvedAll,
    getHasAbbreviatedContent: () => hasAbbreviatedContent,
    onAbbreviated: markAbbreviated
  });

  return {
    renderedConclusionsCount: conclusionsResult.renderedCount,
    renderedRecommendationsCount: recsResult.renderedCount,
  };
}

function finalizeSlideFooters(slides: any[], footerLabel: string): void {
  const total = slides.length;
  slides.forEach((slide, idx) => {
    const isCover = idx === 0;
    const textColor = isCover ? '94A3B8' : BRAND_MUTED;
    slide.addText(`EchoNote Executive Reporting  |  ${truncatePptText(footerLabel, 60)}`, {
      x: 0.8,
      y: 7.05,
      w: 8.5,
      h: 0.3,
      fontSize: 9,
      color: textColor,
      fontFace: 'Arial'
    });
    slide.addText(`Slide ${idx + 1} of ${total}`, {
      x: 9.5,
      y: 7.05,
      w: 3.0,
      h: 0.3,
      fontSize: 9,
      color: textColor,
      align: 'right',
      fontFace: 'Arial'
    });
  });
}

/**
 * Builds a PowerPoint presentation for an individual Meeting Summary.
 */
export async function generateMeetingPowerPoint(data: MeetingReportData): Promise<Buffer> {
  const pptx = new PptxGenClass();
  pptx.layout = 'LAYOUT_WIDE';
  const slides: any[] = [];

  // Slide 1: Title Slide
  const slide1 = pptx.addSlide();
  slides.push(slide1);
  slide1.bkgd = BRAND_PRIMARY;

  slide1.addText('ECHONOTE EXECUTIVE REPORT', {
    x: 0.8,
    y: 1.5,
    w: 8.5,
    fontSize: 14,
    color: '94A3B8',
    bold: true,
    fontFace: 'Arial'
  });

  slide1.addText(truncatePptText(data.title || 'Meeting Summary', 110), {
    x: 0.8,
    y: 2.2,
    w: 11.5,
    fontSize: 32,
    color: 'FFFFFF',
    bold: true,
    fontFace: 'Arial'
  });

  slide1.addText(`Date: ${data.date}   |   Project: ${data.primaryProjectName}   |   Owner: ${data.ownerEmail}`, {
    x: 0.8,
    y: 4.8,
    w: 11.5,
    fontSize: 14,
    color: 'CBD5E1',
    fontFace: 'Arial'
  });

  slide1.addText(`Associated Projects: ${data.associatedProjects.join(', ') || 'None'}`, {
    x: 0.8,
    y: 5.3,
    w: 11.5,
    fontSize: 12,
    color: '94A3B8',
    fontFace: 'Arial'
  });

  // Slide 2: Executive Summary, Main Topic & Outcomes Chart
  const slide2 = pptx.addSlide();
  slides.push(slide2);
  slide2.addText('Meeting Overview & Core Topic', {
    x: 0.8,
    y: 0.55,
    w: 11.5,
    fontSize: 22,
    bold: true,
    color: BRAND_PRIMARY
  });

  slide2.addText('Discussion Subject', {
    x: 0.8,
    y: 1.25,
    w: 6.7,
    fontSize: 14,
    bold: true,
    color: BRAND_ACCENT
  });

  slide2.addText(truncatePptText(data.summary.mainTopic || 'General team collaboration and sync session.', 280), {
    x: 0.8,
    y: 1.65,
    w: 6.7,
    h: 1.1,
    fontSize: 12,
    color: '334155',
    valign: 'top'
  });

  slide2.addText('Executive Takeaways', {
    x: 0.8,
    y: 2.95,
    w: 6.7,
    fontSize: 14,
    bold: true,
    color: BRAND_ACCENT
  });

  const allSummaryBullets = (data.executiveSummary && data.executiveSummary.length > 0
    ? data.executiveSummary
    : data.summary.keyPoints
  );
  const summaryBullets = allSummaryBullets.slice(0, 6);

  if (summaryBullets.length > 0) {
    const textItems = summaryBullets.map(b => ({
      text: truncatePptText(b, 160),
      options: { bullet: true, fontSize: 12, color: '334155', breakLine: true }
    }));
    if (allSummaryBullets.length > 6) {
      textItems.push({
        text: `(+${allSummaryBullets.length - 6} additional bullet(s) omitted for slide fit — see Excel export)`,
        options: { bullet: false, fontSize: 10, color: BRAND_WARNING, breakLine: true }
      });
    }
    slide2.addText(textItems, { x: 0.8, y: 3.35, w: 6.7, h: 3.3, valign: 'top' });
  } else {
    slide2.addText('No detailed executive bullets extracted.', {
      x: 0.8,
      y: 3.35,
      w: 6.7,
      fontSize: 12,
      color: BRAND_MUTED
    });
  }

  const completedCount = data.tasks.filter(t => t.status === 'completed' || t.status === 'done').length;
  const openCount = Math.max(0, data.tasks.length - completedCount);
  const decisionsCount = data.summary.decisions?.length || 0;
  const actionCount = data.tasks.length > 0 ? data.tasks.length : (data.summary.actionItems?.length || 0);

  slide2.addChart(
    pptx.ChartType.bar,
    [
      {
        name: 'Meeting Items',
        labels: ['Decisions', 'Action Items', 'Completed', 'Open'],
        values: [decisionsCount, actionCount, completedCount, openCount]
      }
    ],
    {
      x: 7.8,
      y: 1.3,
      w: 4.7,
      h: 5.1,
      barDir: 'col',
      showTitle: true,
      title: 'Meeting Outcomes Summary',
      titleFontSize: 12,
      showLegend: false,
      showValue: true,
      chartColors: [BRAND_ACCENT],
      valAxisMinVal: 0
    }
  );

  // Slide 2b+ (Optional): Strategic Takeaways (rendered only when authoritative takeaways exist)
  const validPptStrategicTakeaways = Array.isArray(data.strategicTakeaways)
    ? data.strategicTakeaways
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map(t => t.trim())
    : [];
  if (validPptStrategicTakeaways.length > 0) {
    const MAX_PPTX_TAKEAWAY_SLIDES = 8;
    const MAX_CHARS_PER_TAKEAWAY_SLIDE = 850;
    const MAX_ITEMS_PER_TAKEAWAY_SLIDE = 4;

    const takeawayBlocks: Array<{ text: string; isContinuation: boolean }> = [];
    for (const rawTakeaway of validPptStrategicTakeaways) {
      const parts = splitLongTextForPptx(rawTakeaway, 650);
      parts.forEach((part, idx) => {
        takeawayBlocks.push({ text: part, isContinuation: idx > 0 });
      });
    }

    const takeawayPages: Array<Array<{ text: string; isContinuation: boolean }>> = [];
    let currentPage: Array<{ text: string; isContinuation: boolean }> = [];
    let currentChars = 0;

    for (const block of takeawayBlocks) {
      const wouldExceedBudget =
        currentPage.length > 0 &&
        (currentPage.length >= MAX_ITEMS_PER_TAKEAWAY_SLIDE ||
          currentChars + block.text.length > MAX_CHARS_PER_TAKEAWAY_SLIDE);
      if (wouldExceedBudget) {
        takeawayPages.push(currentPage);
        currentPage = [];
        currentChars = 0;
      }
      currentPage.push(block);
      currentChars += block.text.length;
    }
    if (currentPage.length > 0) {
      takeawayPages.push(currentPage);
    }

    const takeawaysBounded = takeawayPages.length > MAX_PPTX_TAKEAWAY_SLIDES;
    const renderedPages = takeawayPages.slice(0, MAX_PPTX_TAKEAWAY_SLIDES);
    const omittedBlockCount = takeawayPages
      .slice(MAX_PPTX_TAKEAWAY_SLIDES)
      .reduce((acc, p) => acc + p.length, 0);

    renderedPages.forEach((chunk, pageIdx) => {
      const slideTakeaway = pptx.addSlide();
      slides.push(slideTakeaway);
      slideTakeaway.addText(
        `Strategic Takeaways ${renderedPages.length > 1 ? `(${pageIdx + 1}/${renderedPages.length})` : ''}`,
        {
          x: 0.8,
          y: 0.55,
          w: 11.5,
          fontSize: 22,
          bold: true,
          color: BRAND_PRIMARY
        }
      );
      const takeawayItems: Array<{ text: string; options: any }> = chunk.map(item => ({
        text: item.isContinuation ? `(cont.) ${item.text}` : item.text,
        options: { bullet: !item.isContinuation, fontSize: 12.5, color: '1E293B', breakLine: true }
      }));
      if (takeawaysBounded && pageIdx === renderedPages.length - 1) {
        takeawayItems.push({
          text: `Note: ${omittedBlockCount} additional strategic takeaway section(s) omitted due to presentation slide limits (${MAX_PPTX_TAKEAWAY_SLIDES} slides max).`,
          options: { bullet: false, fontSize: 10.5, italic: true, color: BRAND_WARNING, breakLine: true }
        });
      }
      slideTakeaway.addText(takeawayItems, {
        x: 0.8,
        y: 1.4,
        w: 11.7,
        h: 5.2,
        valign: 'top'
      });
    });
  }

  // Slide 3+: Strategic Decisions Made (Paginated in chunks of 6)
  const decisions = data.summary.decisions || [];
  const decisionChunks = chunkArray(decisions, 6);
  if (decisionChunks.length === 0) {
    const slide3 = pptx.addSlide();
    slides.push(slide3);
    slide3.addText('Strategic Decisions Made', {
      x: 0.8,
      y: 0.55,
      w: 11.5,
      fontSize: 22,
      bold: true,
      color: BRAND_PRIMARY
    });
    slide3.addText('No strategic decisions were explicitly finalized during this meeting.', {
      x: 0.8,
      y: 2.0,
      w: 11.5,
      fontSize: 13,
      color: BRAND_MUTED
    });
  } else {
    decisionChunks.forEach((chunk, pageIdx) => {
      const slideDec = pptx.addSlide();
      slides.push(slideDec);
      slideDec.addText(
        `Strategic Decisions Made ${decisionChunks.length > 1 ? `(${pageIdx + 1}/${decisionChunks.length})` : ''}`,
        {
          x: 0.8,
          y: 0.55,
          w: 11.5,
          fontSize: 22,
          bold: true,
          color: BRAND_PRIMARY
        }
      );

      const anyDecClipped = chunk.some(dec => String(dec ?? '').replace(/\s+/g, ' ').trim().length > 220);
      if (anyDecClipped) {
        slideDec.addText('Note: Long decision text bounded to 220 characters for slide layout — see Excel export for full text.', {
          x: 0.8,
          y: 1.0,
          w: 11.5,
          fontSize: 10,
          italic: true,
          color: BRAND_WARNING
        });
      }

      const decTable = [
        [
          { text: '#', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Decision Agreed Upon', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Impact / Source', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...chunk.map((dec, i) => [
          { text: String(pageIdx * 6 + i + 1) },
          { text: truncatePptText(dec, 220) },
          { text: 'Consensus' }
        ])
      ];

      slideDec.addTable(decTable, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [0.8, 8.4, 2.5],
        fontSize: 11,
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    });
  }

  // Slide 4+: Action Items & Task Assignees (Paginated in chunks of 5)
  const actionItems = data.tasks.length > 0
    ? data.tasks.map(t => ({
      title: truncatePptText(t.title, 130),
      owner: truncatePptText(t.assigneeName || t.assigneeEmail, 40),
      status: t.resolution?.outcome ? `${t.status} (${t.resolution.outcome})` : t.status,
      dueDate: t.dueDate || 'Unset'
    }))
    : data.summary.actionItems.map(ai => ({
      title: truncatePptText(ai, 130),
      owner: 'Unassigned',
      status: 'pending',
      dueDate: 'Unspecified'
    }));

  const pageSize = 5;
  const pageCount = Math.ceil(Math.max(actionItems.length, 1) / pageSize);

  for (let p = 0; p < pageCount; p++) {
    const pageItems = actionItems.slice(p * pageSize, (p + 1) * pageSize);
    const slideAction = pptx.addSlide();
    slides.push(slideAction);
    slideAction.addText(`Action Items & Deliverables ${pageCount > 1 ? `(${p + 1}/${pageCount})` : ''}`, {
      x: 0.8,
      y: 0.55,
      w: 11.5,
      fontSize: 22,
      bold: true,
      color: BRAND_PRIMARY
    });

    if (pageItems.length > 0) {
      const anyActionClipped = data.tasks.length > 0
        ? data.tasks.slice(p * pageSize, (p + 1) * pageSize).some(t =>
            String(t.title ?? '').replace(/\s+/g, ' ').trim().length > 130 ||
            String(t.assigneeName || t.assigneeEmail || '').replace(/\s+/g, ' ').trim().length > 40
          )
        : data.summary.actionItems.slice(p * pageSize, (p + 1) * pageSize).some(ai =>
            String(ai ?? '').replace(/\s+/g, ' ').trim().length > 130
          );
      if (anyActionClipped) {
        slideAction.addText('Note: Long action item text bounded for slide layout — see Excel export for full text.', {
          x: 0.8,
          y: 1.0,
          w: 11.5,
          fontSize: 10,
          italic: true,
          color: BRAND_WARNING
        });
      }

      const taskTable = [
        [
          { text: 'Action Item / Deliverable', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Owner', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Status', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Deadline', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...pageItems.map(item => [
          { text: item.title },
          { text: item.owner },
          { text: item.status.toUpperCase() },
          { text: item.dueDate }
        ])
      ];

      slideAction.addTable(taskTable, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [5.5, 2.5, 1.9, 1.8],
        fontSize: 11,
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    } else {
      slideAction.addText('No actionable deliverables were recorded for this meeting.', {
        x: 0.8,
        y: 2.0,
        w: 11.5,
        fontSize: 13,
        color: BRAND_MUTED
      });
    }
  }

  // Slide 5+ (Optional): Transcript Evidence & Excerpts (Line-budget paginated to prevent footer overlap)
  if (data.transcriptExcerpts && data.transcriptExcerpts.length > 0) {
    const fmtTs = (sec?: number) => {
      if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
      const t = Math.floor(sec);
      const h = Math.floor(t / 3600);
      const m = Math.floor((t % 3600) / 60);
      const s = t % 60;
      return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
    };

    const MAX_EXCERPT_CELL_CHARS = 450;
    const MAX_SPEAKER_CELL_CHARS = 80;
    const MAX_LINES_PER_EXCERPT_SLIDE = 14;
    let anyRowClipped = false;

    const preparedExcerpts = data.transcriptExcerpts.map(ex => {
      const start = fmtTs(ex.startTime);
      const end = fmtTs(ex.endTime);
      const tsLabel = start && end ? `${start} - ${end}` : (start || '-');
      const rawSpeaker = String(ex.speaker || 'Speaker').replace(/\s+/g, ' ').trim();
      const speakerClipped = rawSpeaker.length > MAX_SPEAKER_CELL_CHARS;
      if (speakerClipped) anyRowClipped = true;
      const cleanSpeaker = speakerClipped
        ? `${rawSpeaker.slice(0, MAX_SPEAKER_CELL_CHARS - 1)}…`
        : rawSpeaker;
      const cleanRaw = String(ex.text ?? '').replace(/\s+/g, ' ').trim();
      const clipped = cleanRaw.length > MAX_EXCERPT_CELL_CHARS;
      if (clipped) anyRowClipped = true;
      const cellText = clipped ? `${cleanRaw.slice(0, MAX_EXCERPT_CELL_CHARS - 1)}…` : cleanRaw;
      // colW[2] = 7.7" fits ~82 chars/line; colW[1] = 2.2" fits ~22 chars/line at 10pt font
      const speakerLines = Math.max(1, Math.ceil(cleanSpeaker.length / 22));
      const excerptLines = Math.max(1, Math.ceil(cellText.length / 82));
      const estLines = Math.max(speakerLines, excerptLines);
      return { tsLabel, speaker: cleanSpeaker, text: cellText, estLines };
    });

    const excerptPages: Array<typeof preparedExcerpts> = [];
    let currentExPage: typeof preparedExcerpts = [];
    let currentLines = 0;

    for (const row of preparedExcerpts) {
      if (
        currentExPage.length > 0 &&
        (currentExPage.length >= 5 || currentLines + row.estLines > MAX_LINES_PER_EXCERPT_SLIDE)
      ) {
        excerptPages.push(currentExPage);
        currentExPage = [];
        currentLines = 0;
      }
      currentExPage.push(row);
      currentLines += row.estLines;
    }
    if (currentExPage.length > 0) {
      excerptPages.push(currentExPage);
    }

    const showTruncationNotice = Boolean(data.transcriptExcerptsTruncated) || anyRowClipped;

    excerptPages.forEach((chunk, pageIdx) => {
      const slideEx = pptx.addSlide();
      slides.push(slideEx);
      slideEx.addText(
        `Transcript Evidence & Excerpts ${excerptPages.length > 1 ? `(${pageIdx + 1}/${excerptPages.length})` : ''}`,
        {
          x: 0.8,
          y: 0.55,
          w: 11.5,
          fontSize: 22,
          bold: true,
          color: BRAND_PRIMARY
        }
      );

      if (showTruncationNotice && pageIdx === excerptPages.length - 1) {
        const noticeText = data.transcriptExcerptsTruncated
          ? `Bounded excerpt: showing ${data.transcriptExcerpts!.length} of ${data.transcriptExcerptCount} transcript segments${anyRowClipped ? ' (long segment text bounded)' : ''}.`
          : `Note: One or more long transcript excerpts were bounded to ${MAX_EXCERPT_CELL_CHARS} characters for slide layout; see Excel export for full excerpt text.`;
        slideEx.addText(noticeText, {
          x: 0.8,
          y: 1.0,
          w: 11.5,
          fontSize: 10,
          italic: true,
          color: BRAND_WARNING
        });
      }

      const excerptTable = [
        [
          { text: 'Timestamp', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Speaker', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Excerpt', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...chunk.map(ex => [
          { text: ex.tsLabel },
          { text: ex.speaker },
          { text: ex.text }
        ])
      ];

      slideEx.addTable(excerptTable, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [1.8, 2.2, 7.7],
        fontSize: 10,
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    });
  }

  finalizeSlideFooters(slides, `${data.primaryProjectName} (${data.date})`);
  const rawBuffer = await pptx.write({ outputType: 'nodebuffer' });
  return Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer as ArrayBuffer);
}

/**
 * Builds a PowerPoint presentation for a Project Status Report.
 */
export async function generateProjectStatusPowerPoint(
  data: ProjectReportData,
  options?: ReportBuilderOptions
): Promise<Buffer> {
  const pptx = new PptxGenClass();
  pptx.layout = 'LAYOUT_WIDE';
  const slides: any[] = [];

  // Slide 1: Title Slide
  const s1 = pptx.addSlide();
  slides.push(s1);
  s1.bkgd = BRAND_PRIMARY;
  s1.addText('PROJECT STATUS & EXECUTION REPORT', {
    x: 0.8,
    y: 1.5,
    w: 8.5,
    fontSize: 14,
    color: '94A3B8',
    bold: true
  });
  s1.addText(truncatePptText(data.projectName, 100), {
    x: 0.8,
    y: 2.2,
    w: 11.5,
    fontSize: 34,
    color: 'FFFFFF',
    bold: true
  });
  s1.addText(`Reporting Date: ${data.reportingDate}   |   EchoNote Workspace Intelligence`, {
    x: 0.8,
    y: 5.0,
    w: 11.5,
    fontSize: 14,
    color: 'CBD5E1'
  });

  // Slide 2: KPI Dashboard + Task Status Chart
  const s2 = pptx.addSlide();
  slides.push(s2);
  const completionPct = data.metrics.totalTasks > 0
    ? Math.round((data.metrics.completedTasks / data.metrics.totalTasks) * 100)
    : 0;
  s2.addText(`Key Project Performance Indicators (${completionPct}% Complete)`, {
    x: 0.8,
    y: 0.55,
    w: 11.7,
    fontSize: 22,
    bold: true,
    color: BRAND_PRIMARY
  });

  const cards = [
    { label: 'Total Tasks', value: String(data.metrics.totalTasks), color: BRAND_PRIMARY },
    { label: 'Completed', value: String(data.metrics.completedTasks), color: BRAND_SUCCESS },
    { label: 'In Progress', value: String(data.metrics.inProgressTasks), color: BRAND_ACCENT },
    { label: 'Overdue Work', value: String(data.metrics.overdueTasks), color: BRAND_DANGER }
  ];

  cards.forEach((card, idx) => {
    const xPos = 0.8 + idx * 2.95;
    s2.addShape(pptx.ShapeType.rect, {
      x: xPos,
      y: 1.25,
      w: 2.75,
      h: 1.35,
      fill: { color: BRAND_BG },
      line: { color: 'CBD5E1', width: 1 }
    });
    s2.addText(card.value, {
      x: xPos,
      y: 1.38,
      w: 2.75,
      fontSize: 28,
      bold: true,
      color: card.color,
      align: 'center'
    });
    s2.addText(card.label, {
      x: xPos,
      y: 2.08,
      w: 2.75,
      fontSize: 11,
      color: BRAND_MUTED,
      align: 'center'
    });
  });

  s2.addChart(
    pptx.ChartType.bar,
    [
      {
        name: 'Task Distribution',
        labels: ['Completed', 'In Progress', 'Pending', 'Overdue', 'Blocked'],
        values: [
          data.metrics.completedTasks,
          data.metrics.inProgressTasks,
          data.metrics.pendingTasks,
          data.metrics.overdueTasks,
          data.metrics.blockedTasks
        ]
      }
    ],
    {
      x: 0.8,
      y: 2.85,
      w: 6.2,
      h: 3.85,
      barDir: 'col',
      showTitle: true,
      title: 'Task Status Breakdown',
      titleFontSize: 12,
      showLegend: false,
      showValue: true,
      chartColors: [BRAND_ACCENT],
      valAxisMinVal: 0
    }
  );

  s2.addShape(pptx.ShapeType.rect, {
    x: 7.3,
    y: 2.85,
    w: 5.2,
    h: 3.85,
    fill: { color: BRAND_BG },
    line: { color: 'CBD5E1', width: 1 }
  });
  s2.addText('Operational Deadlines & Governance', {
    x: 7.5,
    y: 3.05,
    w: 4.8,
    fontSize: 14,
    bold: true,
    color: BRAND_PRIMARY
  });

  const subStats = [
    `• Due within 7 Days: ${data.metrics.tasksDueNext7Days} tasks`,
    `• Missing Target Deadlines: ${data.metrics.tasksWithoutDeadline} tasks`,
    `• Blocked by Prerequisites: ${data.metrics.blockedTasks} tasks`,
    `• Canonical Meetings: ${data.meetings.length} sessions`,
    `• Logged Decisions: ${data.decisions.length} items`
  ];
  s2.addText(subStats.map(s => ({ text: s, options: { breakLine: true, fontSize: 12, color: '334155' } })), {
    x: 7.5,
    y: 3.55,
    w: 4.8,
    h: 2.9,
    valign: 'top'
  });

  // Slide 3+: Task Register (Paginated in chunks of 6)
  const taskChunks = chunkArray(data.tasks, 6);
  if (taskChunks.length === 0) {
    const sTask = pptx.addSlide();
    slides.push(sTask);
    sTask.addText('Project Task Register', { x: 0.8, y: 0.55, w: 11.5, fontSize: 22, bold: true, color: BRAND_PRIMARY });
    sTask.addText('No active tasks logged for this project container.', { x: 0.8, y: 2.0, w: 11.5, fontSize: 13, color: BRAND_MUTED });
  } else {
    taskChunks.forEach((chunk, pageIdx) => {
      const sTask = pptx.addSlide();
      slides.push(sTask);
      sTask.addText(`Task Register ${taskChunks.length > 1 ? `(${pageIdx + 1}/${taskChunks.length})` : ''}`, {
        x: 0.8,
        y: 0.55,
        w: 11.5,
        fontSize: 22,
        bold: true,
        color: BRAND_PRIMARY
      });

      const tableData = [
        [
          { text: 'Task Title', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Assignee', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Status', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Due Date', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Overdue?', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...chunk.map(t => [
          { text: truncatePptText(t.title, 95) },
          { text: truncatePptText(t.assigneeName || t.assigneeEmail, 35) },
          { text: t.resolution?.outcome ? `${t.status.toUpperCase()} (${t.resolution.outcome})` : t.status.toUpperCase() },
          { text: t.dueDate || 'Unset' },
          { text: t.isOverdue ? 'YES' : 'No' }
        ])
      ];

      sTask.addTable(tableData, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [4.7, 2.4, 1.9, 1.5, 1.2],
        fontSize: 10.5,
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    });
  }

  // Slide(s): Meetings Summary (Paginated in chunks of 6)
  const meetingChunks = chunkArray(data.meetings, 6);
  meetingChunks.forEach((chunk, pageIdx) => {
    const sMeet = pptx.addSlide();
    slides.push(sMeet);
    sMeet.addText(`Project Meetings ${meetingChunks.length > 1 ? `(${pageIdx + 1}/${meetingChunks.length})` : ''}`, {
      x: 0.8,
      y: 0.55,
      w: 11.5,
      fontSize: 22,
      bold: true,
      color: BRAND_PRIMARY
    });
    const meetTable = [
      [
        { text: 'Meeting Title', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Date', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Decisions', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Action Items', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
      ],
      ...chunk.map(m => [
        { text: truncatePptText(m.title, 110) },
        { text: m.date },
        { text: String(m.decisionsCount) },
        { text: String(m.actionItemsCount) }
      ])
    ];
    sMeet.addTable(meetTable, {
      x: 0.8,
      y: 1.35,
      w: 11.7,
      colW: [6.7, 2.0, 1.5, 1.5],
      fontSize: 11,
      border: { pt: 0.5, color: 'CBD5E1' },
      autoPage: false
    });
  });

  // Slide(s): Decisions Summary (Paginated in chunks of 6)
  const decisionChunks = chunkArray(data.decisions, 6);
  decisionChunks.forEach((chunk, pageIdx) => {
    const sDec = pptx.addSlide();
    slides.push(sDec);
    sDec.addText(`Project Decisions ${decisionChunks.length > 1 ? `(${pageIdx + 1}/${decisionChunks.length})` : ''}`, {
      x: 0.8,
      y: 0.55,
      w: 11.5,
      fontSize: 22,
      bold: true,
      color: BRAND_PRIMARY
    });
    const decTable = [
      [
        { text: 'Decision', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Source Meeting', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
        { text: 'Date', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
      ],
      ...chunk.map(d => [
        { text: truncatePptText(d.title, 150) },
        { text: truncatePptText(d.source, 60) },
        { text: d.date }
      ])
    ];
    sDec.addTable(decTable, {
      x: 0.8,
      y: 1.35,
      w: 11.7,
      colW: [6.5, 3.4, 1.8],
      fontSize: 10.5,
      border: { pt: 0.5, color: 'CBD5E1' },
      autoPage: false
    });
  });

  const renderedCounts = appendIntelligenceSlidesToPresentation(pptx, slides, {
    provenance: data.provenance,
    deterministicIntelligence: data.deterministicIntelligence,
    aiSynthesis: data.aiSynthesis,
    defaultProjectId: data.projectId,
    reportingPeriodLabel: data.reportingDate
  });

  finalizeSlideFooters(slides, `${data.projectName} (${data.reportingDate})`);
  const rawBuffer = await pptx.write({ outputType: 'nodebuffer' });
  const finalBuffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer as ArrayBuffer);
  notifyAiSynthesisIncorporated(options, data.aiSynthesis, renderedCounts);
  return finalBuffer;
}

/**
 * Builds a PowerPoint presentation for an Executive Management Review.
 */
export async function generateManagementReviewPowerPoint(
  data: ManagementReviewData,
  options?: ReportBuilderOptions
): Promise<Buffer> {
  const pptx = new PptxGenClass();
  pptx.layout = 'LAYOUT_WIDE';
  const slides: any[] = [];

  // Slide 1: Title Slide
  const s1 = pptx.addSlide();
  slides.push(s1);
  s1.bkgd = BRAND_PRIMARY;
  s1.addText('MANAGEMENT REVIEW & STRATEGIC BRIEFING', {
    x: 0.8,
    y: 1.5,
    w: 8.5,
    fontSize: 14,
    color: '94A3B8',
    bold: true
  });
  s1.addText(truncatePptText(data.projectName || 'Portfolio Review', 100), {
    x: 0.8,
    y: 2.2,
    w: 11.5,
    fontSize: 34,
    color: 'FFFFFF',
    bold: true
  });
  s1.addText(`Period: ${data.reportingPeriod.startDate} to ${data.reportingPeriod.endDate}   |   Generated: ${data.generatedAt}`, {
    x: 0.8,
    y: 5.0,
    w: 11.5,
    fontSize: 14,
    color: 'CBD5E1'
  });

  // Slide 2: Executive KPI Cards, Summary, Milestones & Execution Chart
  const s2 = pptx.addSlide();
  slides.push(s2);
  s2.addText('Executive Summary & Portfolio KPIs', {
    x: 0.8,
    y: 0.55,
    w: 11.7,
    fontSize: 22,
    bold: true,
    color: BRAND_PRIMARY
  });

  const completionPct = data.metrics.totalTasks > 0
    ? Math.round((data.metrics.completedTasks / data.metrics.totalTasks) * 100)
    : 0;
  const kpiCards = [
    { label: 'Total Tasks', value: String(data.metrics.totalTasks), color: BRAND_PRIMARY },
    { label: 'Completion Rate', value: `${completionPct}%`, color: BRAND_SUCCESS },
    { label: 'Overdue Items', value: String(data.metrics.overdueTasks), color: BRAND_DANGER },
    { label: 'Blocked Tasks', value: String(data.metrics.blockedTasks), color: BRAND_WARNING }
  ];

  kpiCards.forEach((card, idx) => {
    const xPos = 0.8 + idx * 2.95;
    s2.addShape(pptx.ShapeType.rect, {
      x: xPos,
      y: 1.2,
      w: 2.75,
      h: 1.2,
      fill: { color: BRAND_BG },
      line: { color: 'CBD5E1', width: 1 }
    });
    s2.addText(card.value, {
      x: xPos,
      y: 1.3,
      w: 2.75,
      fontSize: 26,
      bold: true,
      color: card.color,
      align: 'center'
    });
    s2.addText(card.label, {
      x: xPos,
      y: 1.92,
      w: 2.75,
      fontSize: 11,
      color: BRAND_MUTED,
      align: 'center'
    });
  });

  const execBullets = (data.executiveSummary || []).slice(0, 5).map(b => ({
    text: truncatePptText(b, 150),
    options: { bullet: true, fontSize: 11.5, color: '334155', breakLine: true }
  }));

  if (data.majorMilestones && data.majorMilestones.length > 0) {
    data.majorMilestones.slice(0, 3).forEach(m => {
      execBullets.push({
        text: `Milestone: ${truncatePptText(m.title, 80)} [${m.status}${m.date ? `, ${m.date}` : ''}]`,
        options: { bullet: true, fontSize: 11, color: BRAND_ACCENT, breakLine: true }
      });
    });
  } else {
    execBullets.push({
      text: 'Major Milestones: No milestone records configured in source data.',
      options: { bullet: true, fontSize: 11, color: BRAND_MUTED, breakLine: true }
    });
  }

  s2.addText(execBullets, { x: 0.8, y: 2.65, w: 6.6, h: 4.1, valign: 'top' });

  s2.addChart(
    pptx.ChartType.bar,
    [
      {
        name: 'Portfolio Tasks',
        labels: ['Completed', 'In Progress', 'Pending', 'Overdue', 'Blocked'],
        values: [
          data.metrics.completedTasks,
          data.metrics.inProgressTasks,
          data.metrics.pendingTasks,
          data.metrics.overdueTasks,
          data.metrics.blockedTasks
        ]
      }
    ],
    {
      x: 7.65,
      y: 2.65,
      w: 4.85,
      h: 4.05,
      barDir: 'col',
      showTitle: true,
      title: 'Execution Health Breakdown',
      titleFontSize: 12,
      showLegend: false,
      showValue: true,
      chartColors: [BRAND_ACCENT],
      valAxisMinVal: 0
    }
  );

  // Slide 3+: Blockers, Risks & Critical Overdue Items (Paginated in chunks of 6 — no silent truncation)
  const riskRows = [
    ...data.overdueCommitments.map(c => [
      { text: 'Overdue' },
      { text: truncatePptText(c.taskTitle, 95) },
      { text: truncatePptText(c.owner, 35) },
      { text: `${c.dueDate} (${c.daysOverdue}d late)` },
      { text: c.priority.toUpperCase() }
    ]),
    ...data.blockersAndRisks.map(b => [
      { text: 'Blocker' },
      { text: truncatePptText(b.taskTitle, 95) },
      { text: truncatePptText(b.owner, 35) },
      { text: truncatePptText(b.blockerReason, 75) },
      { text: b.severity.toUpperCase() }
    ])
  ];

  const riskChunks = chunkArray(riskRows, 6);
  if (riskChunks.length === 0) {
    const s3 = pptx.addSlide();
    slides.push(s3);
    s3.addText('Critical Risks & Overdue Commitments', {
      x: 0.8,
      y: 0.55,
      w: 11.5,
      fontSize: 22,
      bold: true,
      color: BRAND_PRIMARY
    });
    s3.addText('No critical blockers or overdue commitments requiring immediate escalation.', {
      x: 0.8,
      y: 2.0,
      w: 11.5,
      fontSize: 13,
      color: BRAND_SUCCESS
    });
  } else {
    riskChunks.forEach((chunk, pageIdx) => {
      const sRisk = pptx.addSlide();
      slides.push(sRisk);
      sRisk.addText(
        `Critical Risks & Overdue Commitments ${riskChunks.length > 1 ? `(${pageIdx + 1}/${riskChunks.length})` : ''}`,
        {
          x: 0.8,
          y: 0.55,
          w: 11.5,
          fontSize: 22,
          bold: true,
          color: BRAND_PRIMARY
        }
      );

      const riskTable = [
        [
          { text: 'Type', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Item', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Owner', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Details / Deadline', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Severity', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...chunk
      ];

      sRisk.addTable(riskTable, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [1.4, 4.1, 2.2, 2.7, 1.3],
        fontSize: 10,
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    });
  }

  // Slide 4+: Key Decisions Requiring Management Attention (Paginated in chunks of 6)
  const keyDecisionChunks = chunkArray(data.keyDecisions || [], 6);
  if (keyDecisionChunks.length === 0) {
    const s4 = pptx.addSlide();
    slides.push(s4);
    s4.addText('Decisions Requiring Attention', {
      x: 0.8,
      y: 0.55,
      w: 11.5,
      fontSize: 22,
      bold: true,
      color: BRAND_PRIMARY
    });
    s4.addText('No outstanding strategic decisions currently recorded.', {
      x: 0.8,
      y: 2.0,
      w: 11.5,
      fontSize: 13,
      color: BRAND_MUTED
    });
  } else {
    keyDecisionChunks.forEach((chunk, pageIdx) => {
      const sDec = pptx.addSlide();
      slides.push(sDec);
      sDec.addText(
        `Decisions Requiring Attention ${keyDecisionChunks.length > 1 ? `(${pageIdx + 1}/${keyDecisionChunks.length})` : ''}`,
        {
          x: 0.8,
          y: 0.55,
          w: 11.5,
          fontSize: 22,
          bold: true,
          color: BRAND_PRIMARY
        }
      );

      const anyMgmtDecClipped = chunk.some(d =>
        String(d.decision ?? '').replace(/\s+/g, ' ').trim().length > 140 ||
        String(d.context || 'Meeting outcome').replace(/\s+/g, ' ').trim().length > 140
      );
      if (anyMgmtDecClipped) {
        sDec.addText('Note: Long decision text bounded to 140 characters for slide layout — see Excel export for full text.', {
          x: 0.8,
          y: 1.0,
          w: 11.5,
          fontSize: 10,
          italic: true,
          color: BRAND_WARNING
        });
      }

      const decTable = [
        [
          { text: 'Strategic Decision', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Date', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } },
          { text: 'Context / Rationale', options: { bold: true, color: 'FFFFFF', fill: { color: BRAND_PRIMARY } } }
        ],
        ...chunk.map(d => [
          { text: truncatePptText(d.decision, 140) },
          { text: d.date },
          { text: truncatePptText(d.context || 'Meeting outcome', 140) }
        ])
      ];

      sDec.addTable(decTable, {
        x: 0.8,
        y: 1.35,
        w: 11.7,
        colW: [5.1, 1.6, 5.0],
        fontSize: 10,
        border: { pt: 0.5, color: 'CBD5E1' },
        autoPage: false
      });
    });
  }

  // Slide 5+ (Optional): Prioritized Follow-Up Agenda & Open Recommendations (Paginated in chunks of 6)
  if (
    data.structuredAgenda ||
    (data.pendingRecommendations && data.pendingRecommendations.length > 0) ||
    data.riskDiffSummary
  ) {
    const agendaItems = data.structuredAgenda?.items || [];
    const agendaChunks = agendaItems.length > 0 ? chunkArray(agendaItems, 6) : [[]];
    agendaChunks.forEach((chunk, pageIdx) => {
      const s5 = pptx.addSlide();
      slides.push(s5);
      s5.addText(
        `Prioritized Follow-Up Agenda & Risk Delta ${agendaChunks.length > 1 ? `(${pageIdx + 1}/${agendaChunks.length})` : ''}`,
        {
          x: 0.8,
          y: 0.55,
          w: 11.7,
          fontSize: 22,
          bold: true,
          color: BRAND_PRIMARY
        }
      );

      const summaryLines: Array<{ text: string; options: any }> = [];
      if (pageIdx === 0) {
        if (data.riskDiffSummary) {
          summaryLines.push({
            text: `Risk Delta: ${data.riskDiffSummary.newRiskIds.length} new, ${data.riskDiffSummary.continuingRiskIds.length} continuing, ${data.riskDiffSummary.resolvedRiskIds.length} resolved`,
            options: { bullet: true, bold: true, fontSize: 11, color: BRAND_ACCENT, breakLine: true }
          });
        }
        if (data.pendingRecommendations?.length || data.approvedUnappliedRecommendations?.length) {
          summaryLines.push({
            text: `Recommendations: ${data.pendingRecommendations?.length || 0} pending approval, ${data.approvedUnappliedRecommendations?.length || 0} approved (not yet applied)`,
            options: { bullet: true, fontSize: 11, color: '334155', breakLine: true }
          });
        }
      }
      chunk.forEach((item, idx) => {
        summaryLines.push({
          text: `${pageIdx * 6 + idx + 1}. [${item.category} | ${item.severity}] ${truncatePptText(item.title, 80)} — ${truncatePptText(item.discussionObjective, 90)}`,
          options: { bullet: false, fontSize: 10.5, color: '334155', breakLine: true }
        });
      });

      if (summaryLines.length > 0) {
        s5.addText(summaryLines, { x: 0.8, y: 1.35, w: 11.7, h: 5.3, valign: 'top' });
      }
    });
  }

  const renderedCounts = appendIntelligenceSlidesToPresentation(pptx, slides, {
    provenance: data.provenance,
    deterministicIntelligence: data.deterministicIntelligence,
    aiSynthesis: data.aiSynthesis,
    reportLimitations: data.limitations,
    defaultProjectId: data.projectId,
    reportingPeriodLabel: `${data.reportingPeriod.startDate} to ${data.reportingPeriod.endDate}`
  });

  finalizeSlideFooters(slides, `${data.projectName || 'Portfolio Review'} (${data.reportingPeriod.startDate} to ${data.reportingPeriod.endDate})`);
  const rawBuffer = await pptx.write({ outputType: 'nodebuffer' });
  const finalBuffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer as ArrayBuffer);
  notifyAiSynthesisIncorporated(options, data.aiSynthesis, renderedCounts);
  return finalBuffer;
}

// ============================================================================
// AH.191: BOUNDED REPORT DATA COLLECTION & RESOURCE LIMITS
// ============================================================================

export const REPORT_BOUNDS = {
  /** Maximum tasks loaded and processed per report */
  MAX_TASKS_PER_REPORT: 500,
  /** Maximum meeting recordings loaded and processed per report */
  MAX_RECORDINGS_PER_REPORT: 200,
  /** Maximum decisions extracted across meetings per report */
  MAX_DECISIONS_PER_REPORT: 300,
  /** Maximum action items extracted across meetings per report */
  MAX_ACTION_ITEMS_PER_REPORT: 300,
  /** Firestore page fetch batch size */
  PAGE_BATCH_SIZE: 100
};

export interface BoundedReportResult {
  projectData: ProjectReportData;
  rawTasks?: any[];
  rawRecordings?: any[];
  isTruncated: boolean;
  warnings?: string[];
  verifiedDecisionsByRecording?: Record<string, string[]>;
  metricsSummary: {
    totalTasksScanned: number;
    totalRecordingsScanned: number;
    tasksBounded: boolean;
    recordingsBounded: boolean;
  };
}

/**
 * Bounded helper to collect verified project tasks and metrics for reporting.
 * Paginates queries with deterministic cursor ordering and bounds in-memory arrays.
 */
function parseUtcTimestampMs(value: any): number | null {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value?.toDate === 'function') {
    const d = value.toDate();
    return d instanceof Date && !isNaN(d.getTime()) ? d.getTime() : null;
  }
  if (value instanceof Date) return !isNaN(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function isWithinDateRange(
  candidateMs: number | null,
  dateRange?: { startDate?: string; endDate?: string }
): boolean {
  if (!dateRange?.startDate && !dateRange?.endDate) return true;
  if (candidateMs === null) return false;
  if (dateRange.startDate) {
    const trimmedStart = dateRange.startDate.trim();
    const startMs = /^\d{4}-\d{2}-\d{2}$/.test(trimmedStart)
      ? Date.parse(`${trimmedStart}T00:00:00.000Z`)
      : Date.parse(trimmedStart);
    if (Number.isFinite(startMs) && candidateMs < startMs) return false;
  }
  if (dateRange.endDate) {
    const trimmedEnd = dateRange.endDate.trim();
    const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmedEnd);
    const isUtcMidnightIso = /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(trimmedEnd);
    if (isDateOnly || isUtcMidnightIso) {
      const endDayStart = Date.parse(isDateOnly ? `${trimmedEnd}T00:00:00.000Z` : trimmedEnd);
      if (Number.isFinite(endDayStart) && candidateMs >= endDayStart + 86400000) {
        return false;
      }
    } else {
      const endParsed = Date.parse(trimmedEnd);
      if (Number.isFinite(endParsed) && candidateMs > endParsed) return false;
    }
  }
  return true;
}

export async function collectProjectReportData(
  firestoreDb: any,
  projectId: string,
  projectName: string,
  dateRange?: { startDate?: string; endDate?: string },
  nowOverride?: Date
): Promise<BoundedReportResult> {
  const now = nowOverride ?? new Date();
  const warnings: string[] = [];
  const todayMs = getUtcTodayStartMs(now);
  const in7DaysMs = todayMs + (7 * 24 * 60 * 60 * 1000);

  const rawFilteredTasks: any[] = [];
  const tasksList: any[] = [];
  let noDeadlineCount = 0;
  let dueNext7DaysCount = 0;
  let blockedCount = 0;

  let totalTasksScanned = 0;
  let tasksBounded = false;
  let lastTaskId: string | null = null;
  let hasMoreTasks = true;

  // 1. Paged task collection bounded by MAX_TASKS_PER_REPORT
  while (hasMoreTasks && totalTasksScanned < REPORT_BOUNDS.MAX_TASKS_PER_REPORT) {
    const fetchLimit = Math.min(
      REPORT_BOUNDS.PAGE_BATCH_SIZE,
      REPORT_BOUNDS.MAX_TASKS_PER_REPORT - totalTasksScanned
    );

    let query = firestoreDb
      .collection("tasks")
      .where("projectId", "==", projectId);

    if (typeof query.orderBy === 'function') {
      query = query.orderBy("__name__");
    }
    if (lastTaskId && typeof query.startAfter === 'function') {
      query = query.startAfter(lastTaskId);
    }
    if (typeof query.limit === 'function') {
      query = query.limit(fetchLimit);
    }

    const taskSnap = await query.get();
    if (!taskSnap.docs || taskSnap.docs.length === 0) {
      hasMoreTasks = false;
      break;
    }

    for (const tDoc of taskSnap.docs) {
      totalTasksScanned++;
      lastTaskId = tDoc.id;

      const t = typeof tDoc.data === 'function' ? tDoc.data() : tDoc.data;
      const taskCreatedMs = parseUtcTimestampMs(t.createdAt);

      // Date range filtering if requested
      if (!isWithinDateRange(taskCreatedMs, dateRange)) continue;

      const normalizedTask = { ...t, id: tDoc.id, status: t.status || 'pending' };
      rawFilteredTasks.push(normalizedTask);

      const activeTask = isActiveTask(normalizedTask);
      const isOverdue = isTaskOverdue(normalizedTask, todayMs);

      if (activeTask && normalizedTask.dueDate) {
        const dueMs = new Date(normalizedTask.dueDate).getTime();
        if (!isNaN(dueMs) && dueMs >= todayMs && dueMs <= in7DaysMs) {
          dueNext7DaysCount++;
        }
      } else if (activeTask && !normalizedTask.dueDate) {
        noDeadlineCount++;
      }

      if (
        activeTask &&
        (normalizedTask.dependencyStatus === 'blocked' ||
          (Array.isArray(normalizedTask.blockingPrerequisites) && normalizedTask.blockingPrerequisites.length > 0))
      ) {
        blockedCount++;
      }

      tasksList.push({
        id: tDoc.id,
        projectId: normalizedTask.projectId || projectId,
        title: normalizedTask.title || "Untitled Task",
        description: normalizedTask.description || "",
        assigneeName: normalizedTask.assigneeName || "",
        assigneeEmail: normalizedTask.assigneeEmail || "Unassigned",
        status: normalizedTask.status,
        priority: normalizedTask.priority || "medium",
        startDate: normalizedTask.startDate || null,
        dueDate: normalizedTask.dueDate || null,
        isOverdue,
        dependencyStatus: normalizedTask.dependencyStatus || "ready",
        blockingPrerequisitesCount: Array.isArray(normalizedTask.blockingPrerequisites)
          ? normalizedTask.blockingPrerequisites.length
          : 0,
        resolution: normalizedTask.resolution || null
      });

      if (totalTasksScanned >= REPORT_BOUNDS.MAX_TASKS_PER_REPORT) {
        tasksBounded = true;
        hasMoreTasks = false;
        break;
      }
    }

    if (taskSnap.docs.length < fetchLimit) {
      hasMoreTasks = false;
    }
  }

  if (tasksBounded) {
    warnings.push(`Task results reached the maximum report limit of ${REPORT_BOUNDS.MAX_TASKS_PER_REPORT}. Additional tasks omitted for performance.`);
  }

  // 2. Bounded Recording Collection (Primary & Multi-Project Associations)
  const seenRecIds = new Set<string>();
  const rawRecordings: any[] = [];
  const meetings: any[] = [];
  const decisions: any[] = [];
  const outstandingActionItems: any[] = [];
  const verifiedDecisionsByRecording: Record<string, string[]> = {};
  let verifiedDecisionCount = 0;
  let verifiedDecisionsBounded = false;

  let totalRecordingsScanned = 0;
  let recordingsBounded = false;

  const fetchRecordingsBounded = async (filterField: string, filterOp: string, val: any) => {
    let lastRecId: string | null = null;
    let hasMore = true;

    while (hasMore && totalRecordingsScanned < REPORT_BOUNDS.MAX_RECORDINGS_PER_REPORT) {
      const fetchLimit = Math.min(
        REPORT_BOUNDS.PAGE_BATCH_SIZE,
        REPORT_BOUNDS.MAX_RECORDINGS_PER_REPORT - totalRecordingsScanned
      );

      let q = firestoreDb
        .collection("recordings")
        .where(filterField, filterOp, val);

      if (typeof q.orderBy === 'function') {
        q = q.orderBy("__name__");
      }
      if (lastRecId && typeof q.startAfter === 'function') {
        q = q.startAfter(lastRecId);
      }
      if (typeof q.limit === 'function') {
        q = q.limit(fetchLimit);
      }

      const snap = await q.get();
      if (!snap.docs || snap.docs.length === 0) {
        break;
      }

      for (const rDoc of snap.docs) {
        lastRecId = rDoc.id;
        if (seenRecIds.has(rDoc.id)) continue;
        seenRecIds.add(rDoc.id);

        totalRecordingsScanned++;

        const r = typeof rDoc.data === 'function' ? rDoc.data() : rDoc.data;
        if (r.deletedAt) continue;

        const recDateMs = parseUtcTimestampMs(r.date ?? r.createdAt);
        if (!isWithinDateRange(recDateMs, dateRange)) continue;

        const summary = r.summary || {};
        const decList = Array.isArray(summary.decisions) ? summary.decisions : [];
        const aiList = Array.isArray(summary.actionItems) ? summary.actionItems : [];

        rawRecordings.push({ ...r, id: rDoc.id });
        meetings.push({
          id: rDoc.id,
          title: r.fileName || "Meeting Session",
          date: r.date || "Unknown",
          summaryTopic: summary.mainTopic || "",
          decisionsCount: decList.length,
          actionItemsCount: aiList.length
        });

        // Bounded decision extraction & verification map
        for (const d of decList) {
          const decTitle = typeof d === 'string' ? d : (d?.title || 'Decision');
          if (verifiedDecisionCount < REPORT_BOUNDS.MAX_DECISIONS_PER_REPORT) {
            if (!verifiedDecisionsByRecording[rDoc.id]) {
              verifiedDecisionsByRecording[rDoc.id] = [];
            }
            verifiedDecisionsByRecording[rDoc.id].push(decTitle);
            verifiedDecisionCount++;
          } else {
            verifiedDecisionsBounded = true;
          }
          if (decisions.length < REPORT_BOUNDS.MAX_DECISIONS_PER_REPORT) {
            decisions.push({
              title: decTitle,
              source: r.fileName || "Meeting",
              date: r.date || "Recent",
              recordingId: rDoc.id,
            });
          }
        }

        // Bounded action items extraction
        for (const ai of aiList) {
          if (outstandingActionItems.length < REPORT_BOUNDS.MAX_ACTION_ITEMS_PER_REPORT) {
            outstandingActionItems.push({
              title: typeof ai === 'string' ? ai : (ai?.title || 'Action Item'),
              owner: (ai && typeof ai === 'object' && ai.owner) ? ai.owner : "Team Member",
              dueDate: (ai && typeof ai === 'object' && ai.dueDate) ? ai.dueDate : (r.date || "Unspecified"),
              priority: (ai && typeof ai === 'object' && ai.priority) ? ai.priority : "Normal",
              status: "pending"
            });
          }
        }

        if (totalRecordingsScanned >= REPORT_BOUNDS.MAX_RECORDINGS_PER_REPORT) {
          recordingsBounded = true;
          hasMore = false;
          break;
        }
      }

      if (snap.docs.length < fetchLimit) {
        hasMore = false;
      }
    }
  };

  // Fetch primary recordings
  await fetchRecordingsBounded("projectId", "==", projectId);
  // Fetch secondary associated recordings if bounds allow
  if (!recordingsBounded) {
    await fetchRecordingsBounded("projectIds", "array-contains", projectId);
  }

  if (recordingsBounded) {
    warnings.push(`Meeting recordings reached the maximum report limit of ${REPORT_BOUNDS.MAX_RECORDINGS_PER_REPORT}. Additional sessions omitted for performance.`);
  }
  if (verifiedDecisionsBounded) {
    warnings.push(`Verified decision provenance map reached the maximum report limit of ${REPORT_BOUNDS.MAX_DECISIONS_PER_REPORT}. Additional decisions were not verified.`);
  }

  const isTruncated = tasksBounded || recordingsBounded || verifiedDecisionsBounded;

  const canonicalMetrics = computeExecutionMetrics(rawFilteredTasks, now);

  const projectData: ProjectReportData = {
    projectId,
    projectName,
    reportingDate: now.toISOString().split("T")[0],
    metrics: {
      totalTasks: canonicalMetrics.totalTasks,
      completedTasks: canonicalMetrics.completedTasks,
      inProgressTasks: canonicalMetrics.inProgressTasks,
      pendingTasks: canonicalMetrics.pendingTasks,
      overdueTasks: canonicalMetrics.overdueTasks,
      tasksWithoutDeadline: noDeadlineCount,
      tasksDueNext7Days: dueNext7DaysCount,
      blockedTasks: blockedCount,
      activeOrFulfilledTasks: canonicalMetrics.activeOrFulfilledTasks,
      activeTasks: canonicalMetrics.activeTasks,
      supersededOrCancelledTasks: canonicalMetrics.supersededOrCancelledTasks,
      completionRate: canonicalMetrics.completionRate
    },
    tasks: tasksList,
    meetings,
    decisions,
    outstandingActionItems
  };

  return {
    projectData,
    rawTasks: rawFilteredTasks,
    rawRecordings,
    isTruncated,
    warnings: warnings.length > 0 ? warnings : undefined,
    verifiedDecisionsByRecording,
    metricsSummary: {
      totalTasksScanned,
      totalRecordingsScanned,
      tasksBounded,
      recordingsBounded
    }
  };
}

