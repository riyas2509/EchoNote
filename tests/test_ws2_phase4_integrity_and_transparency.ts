/**
 * Workstream 2, Phase 4 — Report Integrity & Truncation Transparency Tests
 *
 * Covers:
 * - WS2-F06: Warning delimiter consistency & empty/malformed header handling in apiClient
 * - WS2-F08: PPTX Strategic Takeaways & Transcript Excerpts overflow/pagination/disclosure
 * - WS2-F09: XLSX wrapText, dynamic row heights, and leading-whitespace formula-injection protection
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  sanitizeSpreadsheetText,
  generateMeetingExcel,
  generateMeetingPowerPoint,
} from '../services/reportService.ts';
import { collectMeetingLinkedTasks } from '../lib/meetingReportTranscript.ts';
import { downloadReport } from '../lib/apiClient.ts';
import type { MeetingReportData } from '../types.ts';

function baseMeeting(overrides: Partial<MeetingReportData> = {}): MeetingReportData {
  return {
    meetingId: 'mtg-p4-1',
    title: 'Phase 4 Integrity Sync',
    date: '2026-12-10',
    primaryProjectName: 'Platform Core',
    associatedProjects: [],
    ownerEmail: 'lead@acme.com',
    summary: {
      mainTopic: 'Report Integrity & Readability',
      keyPoints: ['Key point 1'],
      decisions: ['Decision 1'],
      actionItems: ['Action item 1'],
    },
    executiveSummary: ['Executive summary bullet 1.'],
    tasks: [],
    speakers: ['Alice', 'Bob'],
    transcriptExcerptCount: 0,
    ...overrides,
  };
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 4: INTEGRITY & TRANSPARENCY TESTS ===');

  // 1. WS2-F06: apiClient warning parsing & server.ts consistency
  {
    const origFetch = globalThis.fetch;
    try {
      const mockDownload = async (headersMap: Record<string, string>) => {
        globalThis.fetch = (async () => ({
          ok: true,
          status: 200,
          headers: new Headers({
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': 'attachment; filename="test.xlsx"',
            ...headersMap,
          }),
          blob: async () => new Blob(['ok']),
        })) as any;
        return downloadReport({ reportType: 'management_review', format: 'xlsx', projectId: 'p1' });
      };

      const semiRes = await mockDownload({
        'X-Report-Truncated': 'true',
        'X-Report-Warnings': 'Task limit reached; Meeting limit reached',
      });
      assert.equal(semiRes.truncated, true);
      assert.deepEqual(semiRes.warnings, ['Task limit reached', 'Meeting limit reached']);

      const pipeRes = await mockDownload({
        'X-Report-Truncated': 'true',
        'X-Report-Warnings': 'Portfolio limit reached | Task limit reached',
      });
      assert.deepEqual(pipeRes.warnings, ['Portfolio limit reached', 'Task limit reached']);

      const emptyRes = await mockDownload({
        'X-Report-Warnings': ' ; | ; ',
      });
      assert.deepEqual(emptyRes.warnings, []);
    } finally {
      globalThis.fetch = origFetch;
    }

    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    assert.equal(
      serverSrc.includes("warnings.join(' | ')"),
      false,
      'server.ts must not join X-Report-Warnings with pipe delimiter'
    );
    console.log('PASS 1 (WS2-F06): Warning delimiter consistency and empty-warning handling verified');
  }

  // 2. WS2-F08: PPTX >5 Strategic Takeaways, >320 chars, multiple long takeaways, and limit disclosure
  {
    const longTakeaway900 =
      'First strategic sentence about HSM rotation and key governance. ' +
      'Second strategic sentence detailing phased rollout across all regional clusters without downtime. '.repeat(8) +
      'FINAL_END_MARKER_900.';

    // 2a. >5 takeaways + >320 char takeaway
    const manyTakeaways = Array.from({ length: 7 }, (_, i) =>
      i === 0 ? longTakeaway900 : `Strategic takeaway item #${i + 1} with actionable context.`
    );
    const pptxBuf = await generateMeetingPowerPoint(baseMeeting({ strategicTakeaways: manyTakeaways }));
    const zip = await JSZip.loadAsync(pptxBuf);
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .sort((a, b) => Number(a.match(/slide(\d+)/)![1]) - Number(b.match(/slide(\d+)/)![1]))
        .map((f) => zip.file(f)!.async('string'))
    );
    const takeawaySlides = slideXmls.filter((x) => x.includes('Strategic Takeaways'));
    assert.ok(takeawaySlides.length >= 2, `Expected >=2 Strategic Takeaways slides, got ${takeawaySlides.length}`);
    const joinedTakeaways = takeawaySlides.join('\n');
    assert.ok(joinedTakeaways.includes('FINAL_END_MARKER_900.'), 'Long >320-char takeaway must not be silently truncated');
    assert.ok(joinedTakeaways.includes('(cont.)'), 'Long takeaway continuation must be labelled');
    assert.ok(joinedTakeaways.includes('Strategic takeaway item #7'), '7th takeaway must appear on paginated slide');

    // 2b. Exceeding MAX_PPTX_TAKEAWAY_SLIDES (8 slides) discloses omission
    const hugeTakeaways = Array.from({ length: 20 }, (_, i) =>
      `Takeaway #${i + 1}: ` + 'Detailed strategic guidance for enterprise rollout. '.repeat(12)
    );
    const hugePptxBuf = await generateMeetingPowerPoint(baseMeeting({ strategicTakeaways: hugeTakeaways }));
    const hugeZip = await JSZip.loadAsync(hugePptxBuf);
    const hugeSlides = await Promise.all(
      Object.keys(hugeZip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => hugeZip.file(f)!.async('string'))
    );
    const hugeTakeawaySlides = hugeSlides.filter((x) => x.includes('Strategic Takeaways'));
    assert.equal(hugeTakeawaySlides.length, 8, 'Strategic Takeaways slides must be bounded at 8');
    assert.ok(
      hugeTakeawaySlides.join('\n').includes('omitted due to presentation slide limits'),
      'Bounded Strategic Takeaways must explicitly disclose omitted sections'
    );

    // 2c. Long transcript excerpts (>220 chars and >450 chars) paginate and disclose clipping
    const longExcerpts = Array.from({ length: 6 }, (_, i) => ({
      speaker: `Speaker ${i + 1}`,
      startTime: i * 15,
      endTime: i * 15 + 10,
      text: i === 0 ? 'B'.repeat(500) : `Excerpt ${i + 1}: ` + 'Detailed technical discussion. '.repeat(8),
    }));
    const exPptxBuf = await generateMeetingPowerPoint(
      baseMeeting({
        transcriptExcerptCount: 12,
        transcriptExcerpts: longExcerpts,
        transcriptExcerptsTruncated: true,
      })
    );
    const exZip = await JSZip.loadAsync(exPptxBuf);
    const exSlides = await Promise.all(
      Object.keys(exZip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => exZip.file(f)!.async('string'))
    );
    const excerptSlideList = exSlides.filter((x) => x.includes('Transcript Evidence'));
    assert.ok(excerptSlideList.length >= 2, `Expected line-budget pagination (>=2 slides), got ${excerptSlideList.length}`);
    assert.ok(
      excerptSlideList.join('\n').includes('Bounded excerpt: showing 6 of 12 transcript segments'),
      'Transcript Evidence must disclose bounded count and long segment bounding'
    );
    console.log('PASS 2 (WS2-F08): PPTX overflow pagination and truncation disclosure verified');
  }

  // 3. WS2-F09: XLSX leading-whitespace formula sanitization, wrapText, and dynamic row heights
  {
    assert.equal(sanitizeSpreadsheetText('  =CMD("calc")'), `'  =CMD("calc")`);
    assert.equal(sanitizeSpreadsheetText('\t+1+1'), `'\t+1+1`);
    assert.equal(sanitizeSpreadsheetText('\n-2+3'), `'\n-2+3`);
    assert.equal(sanitizeSpreadsheetText('   @SUM(A1:A2)'), `'   @SUM(A1:A2)`);
    assert.equal(sanitizeSpreadsheetText('Normal meeting note'), 'Normal meeting note');
    assert.equal(sanitizeSpreadsheetText('  Indented normal note'), '  Indented normal note');

    const multilineTakeaway = 'Line 1: Strategic priority\nLine 2: Rollout milestone\nLine 3: Security gate\nLine 4: Audit sign-off';
    const longExcerpt = '   =INJECT_EXCERPT() ' + 'Detailed transcript line that wraps across multiple lines in Excel. '.repeat(5);

    const xlsxBuf = await generateMeetingExcel(
      baseMeeting({
        strategicTakeaways: [multilineTakeaway],
        transcriptExcerptCount: 1,
        transcriptExcerpts: [{ speaker: 'Alice', text: longExcerpt, startTime: 0, endTime: 10 }],
      })
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);

    const overview = wb.getWorksheet('Meeting Overview')!;
    let takeawayRow: ExcelJS.Row | null = null;
    overview.eachRow((row) => {
      if (String(row.getCell(1).value ?? '') === 'Strategic Takeaway 1') {
        takeawayRow = row;
      }
    });
    assert.ok(takeawayRow, 'Strategic Takeaway 1 row must exist');
    assert.equal(takeawayRow!.getCell(2).alignment?.wrapText, true, 'Strategic Takeaway cell must enable wrapText');
    assert.ok((takeawayRow!.height || 0) > 20, `Expected dynamic row height > 20, got ${takeawayRow!.height}`);

    const excerptSheet = wb.getWorksheet('Transcript Excerpts')!;
    const excerptRow = excerptSheet.getRow(2);
    assert.ok(
      String(excerptRow.getCell(3).value).startsWith("'   ="),
      'Transcript excerpt with leading whitespace + = must be sanitized'
    );
    assert.equal(excerptRow.getCell(3).alignment?.wrapText, true, 'Transcript excerpt cell must enable wrapText');
    assert.ok((excerptRow.height || 0) > 20, `Expected dynamic excerpt row height > 20, got ${excerptRow.height}`);

    console.log('PASS 3 (WS2-F09): XLSX leading-whitespace formula sanitization, wrapText, and row heights verified');
  }

  // 4. Phase 4B: Linked-task +1 truncation boundary tests (below, exact, above)
  {
    const mkTaskDb = (count: number) => ({
      collection(name: string) {
        assert.equal(name, 'tasks');
        let lim = Infinity;
        const q: any = {
          where() { return q; },
          limit(n: number) { lim = n; return q; },
          async get() {
            const docs = Array.from({ length: Math.min(count, lim) }, (_, i) => ({
              id: `t-${i + 1}`,
              data: () => ({ title: `Task ${i + 1}`, status: 'pending', priority: 'medium' }),
            }));
            return { docs };
          },
        };
        return q;
      },
    });

    const below = await collectMeetingLinkedTasks(mkTaskDb(4), 'mtg-1', 5);
    assert.equal(below.isTruncated, false, '4 tasks (< 5) must not report truncation');
    assert.equal(below.tasks.length, 4);

    const exact = await collectMeetingLinkedTasks(mkTaskDb(5), 'mtg-1', 5);
    assert.equal(exact.isTruncated, false, '5 tasks (== 5) must not report false-positive truncation');
    assert.equal(exact.tasks.length, 5);

    const above = await collectMeetingLinkedTasks(mkTaskDb(6), 'mtg-1', 5);
    assert.equal(above.isTruncated, true, '6 tasks (> 5) must report truncation');
    assert.equal(above.tasks.length, 5, 'Must return only MAX_TASKS_PER_REPORT (5) tasks');
    console.log('PASS 4 (Phase 4B): Linked-task +1 lookahead boundary verified (below, exact, above)');
  }

  // 5. Phase 4B: PPTX speaker name preservation & decision/action-item clipping disclosure
  {
    const speaker45 = 'Dr. Subramanian Venkataramanan-Krishnamurthy';
    assert.ok(speaker45.length > 30 && speaker45.length <= 80);
    const longDecision260 = 'Decision: ' + 'Approve multi-region failover architecture. '.repeat(6);
    const longAction160 = 'Action: ' + 'Complete database schema verification across shards. '.repeat(4);

    const pptxBuf = await generateMeetingPowerPoint(
      baseMeeting({
        summary: {
          mainTopic: 'Boundary Test',
          keyPoints: ['K1'],
          decisions: [longDecision260],
          actionItems: [longAction160],
        },
        transcriptExcerptCount: 1,
        transcriptExcerpts: [{ speaker: speaker45, text: 'Speaker preserved in full.', startTime: 0, endTime: 5 }],
      })
    );
    const zip = await JSZip.loadAsync(pptxBuf);
    const slideXmls = await Promise.all(
      Object.keys(zip.files)
        .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
        .map((f) => zip.file(f)!.async('string'))
    );
    const joined = slideXmls.join('\n');
    assert.ok(joined.includes(speaker45), 'Speaker name >30 chars must not be silently clipped');
    assert.ok(joined.includes('Long decision text bounded to 220 characters'), 'Clipped decision must be disclosed');
    assert.ok(joined.includes('Long action item text bounded for slide layout'), 'Clipped action item must be disclosed');
    console.log('PASS 5 (Phase 4B): PPTX speaker preservation & clipping disclosures verified');
  }

  // 6. Phase 4B: XLSX 240pt row-height cap disclosure preserves full cell value
  {
    const hugeMultiline = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: Long strategic narrative text.`).join('\n') + '\nPRESERVED_LINE_30';
    const xlsxBuf = await generateMeetingExcel(
      baseMeeting({
        strategicTakeaways: [hugeMultiline],
      })
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);
    const overview = wb.getWorksheet('Meeting Overview')!;

    let cappedRow: ExcelJS.Row | null = null;
    let displayNoticeText = '';
    overview.eachRow((row) => {
      const col1 = String(row.getCell(1).value ?? '');
      if (col1 === 'Strategic Takeaway 1') cappedRow = row;
      if (col1 === 'Display Notice') displayNoticeText = String(row.getCell(2).value ?? '');
    });

    assert.ok(cappedRow, 'Strategic Takeaway 1 row must exist');
    assert.equal(cappedRow!.height, 240, 'Oversized row height must cap at 240pt');
    assert.ok(
      String(cappedRow!.getCell(2).value).includes('PRESERVED_LINE_30'),
      'Full cell value must be preserved when row height is capped'
    );
    assert.ok(
      displayNoticeText.includes('exceed the 240pt spreadsheet row-height display cap'),
      `Expected Display Notice disclosure, got: ${displayNoticeText}`
    );
    console.log('PASS 6 (Phase 4B): XLSX 240pt row-height cap disclosure & value preservation verified');
  }

  // 7. Phase 4C: PPTX speaker-name (80-char exact vs >80) & action-owner (40-char exact vs >40) boundaries
  {
    const speaker80 = 'S'.repeat(80);
    const speaker95 = 'Q'.repeat(95);
    const owner40 = 'O'.repeat(40);
    const owner55 = 'W'.repeat(55);

    // 7a. Exact 80-char speaker & exact 40-char owner -> preserved in full with NO clipping disclosure
    const exactBuf = await generateMeetingPowerPoint(
      baseMeeting({
        tasks: [{ id: 't1', title: 'Short task', assigneeName: owner40, assigneeEmail: 'o@acme.com', status: 'pending', priority: 'medium' }],
        transcriptExcerptCount: 1,
        transcriptExcerpts: [{ speaker: speaker80, text: 'Short excerpt.', startTime: 0, endTime: 5 }],
      })
    );
    const exactZip = await JSZip.loadAsync(exactBuf);
    const exactXml = (
      await Promise.all(
        Object.keys(exactZip.files)
          .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
          .map((f) => exactZip.file(f)!.async('string'))
      )
    ).join('\n');
    assert.ok(exactXml.includes(speaker80), 'Exact 80-char speaker must be preserved');
    assert.ok(exactXml.includes(owner40), 'Exact 40-char owner must be preserved');
    assert.equal(exactXml.includes('Long action item text bounded'), false, 'Exact 40-char owner must not trigger clipping disclosure');
    assert.equal(exactXml.includes('One or more long transcript excerpts were bounded'), false, 'Exact 80-char speaker must not trigger clipping disclosure');

    // 7b. Exceeding 80-char speaker & exceeding 40-char owner -> clipping disclosed & valid PPTX
    const overBuf = await generateMeetingPowerPoint(
      baseMeeting({
        tasks: [{ id: 't2', title: 'Short task 2', assigneeName: owner55, assigneeEmail: 'o@acme.com', status: 'pending', priority: 'medium' }],
        transcriptExcerptCount: 1,
        transcriptExcerpts: [{ speaker: speaker95, text: 'Short excerpt.', startTime: 0, endTime: 5 }],
      })
    );
    const overZip = await JSZip.loadAsync(overBuf);
    const overXml = (
      await Promise.all(
        Object.keys(overZip.files)
          .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
          .map((f) => overZip.file(f)!.async('string'))
      )
    ).join('\n');
    assert.ok(overXml.includes(`${'Q'.repeat(79)}…`), 'Speaker >80 chars must be bounded at 80');
    assert.ok(overXml.includes(`${'W'.repeat(39)}…`), 'Owner >40 chars must be bounded at 40');
    assert.ok(overXml.includes('One or more long transcript excerpts were bounded'), 'Speaker >80 clipping must be disclosed');
    assert.ok(overXml.includes('Long action item text bounded for slide layout'), 'Owner >40 clipping must be disclosed');
    console.log('PASS 7 (Phase 4C): PPTX speaker (80) and action-owner (40) boundaries verified');
  }

  // 8. Phase 4C: XLSX Display Notice readability across 15 consecutive capped rows
  {
    const longMultiline = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}: Consecutive row test.`).join('\n');
    const excerpts = Array.from({ length: 15 }, (_, i) => ({
      speaker: `Speaker ${i + 1}`,
      text: `${longMultiline}\nMARKER_${i + 1}`,
      startTime: i * 10,
      endTime: i * 10 + 5,
    }));

    const xlsxBuf = await generateMeetingExcel(
      baseMeeting({
        transcriptExcerptCount: 15,
        transcriptExcerpts: excerpts,
      })
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);
    const excerptSheet = wb.getWorksheet('Transcript Excerpts')!;

    // Rows 2..16 are the 15 consecutive excerpts
    for (let r = 2; r <= 16; r++) {
      assert.equal(excerptSheet.getRow(r).height, 240, `Row ${r} must be capped at 240pt`);
      assert.ok(
        String(excerptSheet.getRow(r).getCell(3).value).includes(`MARKER_${r - 1}`),
        `Row ${r} must preserve full cell value`
      );
    }

    const noticeRow = excerptSheet.getRow(excerptSheet.rowCount);
    assert.equal(String(noticeRow.getCell(1).value), 'Display Notice');
    const noticeText = String(noticeRow.getCell(3).value);
    for (let r = 2; r <= 16; r++) {
      assert.ok(noticeText.includes(String(r)), `Display Notice must reference capped row ${r}`);
    }
    assert.equal(noticeRow.getCell(3).alignment?.wrapText, true, 'Display Notice must enable wrapText');
    assert.ok((noticeRow.height || 0) >= 30, 'Display Notice row height must be readable');
    console.log('PASS 8 (Phase 4C): XLSX Display Notice verified across 15 consecutive 240pt-capped rows');
  }

  // 9. Phase 4D: XLSX Column 1 vertical alignment (header middle vs data top + wrapText)
  {
    const xlsxBuf = await generateMeetingExcel(
      baseMeeting({
        strategicTakeaways: ['Line 1: Strategic takeaway\nLine 2: Second line'],
      })
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);
    const overview = wb.getWorksheet('Meeting Overview')!;

    // Header row, Column 1 -> vertical: 'middle'
    const headerCol1 = overview.getRow(1).getCell(1);
    assert.equal(headerCol1.alignment?.vertical, 'middle', 'Header row Column 1 must keep vertical: middle');

    // Normal data row (Meeting Title), Column 1 -> vertical: 'top', wrapText: true
    const dataRowCol1 = overview.getRow(2).getCell(1);
    assert.equal(String(dataRowCol1.value), 'Meeting Title');
    assert.equal(dataRowCol1.alignment?.vertical, 'top', 'Normal data row Column 1 must have vertical: top');
    assert.equal(dataRowCol1.alignment?.wrapText, true, 'Normal data row Column 1 must have wrapText: true');

    // Strategic Takeaway 1 label (Col 1) and text (Col 2) -> both vertical: 'top', wrapText: true
    let takeawayRowNum = -1;
    overview.eachRow((row, rowNumber) => {
      if (String(row.getCell(1).value ?? '') === 'Strategic Takeaway 1') {
        takeawayRowNum = rowNumber;
      }
    });
    assert.ok(takeawayRowNum > 1, 'Strategic Takeaway 1 row must exist');
    const takeawayLabelCell = overview.getRow(takeawayRowNum).getCell(1);
    const takeawayTextCell = overview.getRow(takeawayRowNum).getCell(2);
    assert.equal(takeawayLabelCell.alignment?.vertical, 'top', 'Strategic Takeaway 1 label must have vertical: top');
    assert.equal(takeawayLabelCell.alignment?.wrapText, true, 'Strategic Takeaway 1 label must have wrapText: true');
    assert.equal(takeawayTextCell.alignment?.vertical, 'top', 'Strategic Takeaway 1 text must have vertical: top');
    assert.equal(takeawayTextCell.alignment?.wrapText, true, 'Strategic Takeaway 1 text must have wrapText: true');
    console.log('PASS 9 (Phase 4D): XLSX Column 1 vertical alignment and wrapText verified');
  }

  // 10. Phase 4D: Strategic Takeaways page-break placement (threshold exceeded vs not exceeded)
  {
    const extractRowBreakIds = (sheetXml: string): string[] => {
      const rbMatch = sheetXml.match(/<rowBreaks\b[\s\S]*?<\/rowBreaks>/);
      if (!rbMatch) return [];
      const ids: string[] = [];
      const brkRe = /<brk\b[^>]*\bid="(\d+)"/g;
      let m: RegExpExecArray | null;
      while ((m = brkRe.exec(rbMatch[0])) !== null) {
        ids.push(m[1]);
      }
      return ids;
    };

    const findTakeawayRows = (ws: ExcelJS.Worksheet) => {
      let headingRowNum = -1;
      let firstTakeawayRowNum = -1;
      ws.eachRow((row, rowNumber) => {
        const v = String(row.getCell(1).value ?? '');
        if (v === 'STRATEGIC TAKEAWAYS') headingRowNum = rowNumber;
        if (v === 'Strategic Takeaway 1') firstTakeawayRowNum = rowNumber;
      });
      return { headingRowNum, firstTakeawayRowNum };
    };

    // Case 1: Threshold exceeded (> 470pt) -> page break on row immediately before STRATEGIC TAKEAWAYS
    const tallXlsx = await generateMeetingExcel(
      baseMeeting({
        summary: {
          mainTopic: 'Report Integrity & Pagination',
          keyPoints: Array.from({ length: 10 }, (_, i) =>
            `Key point ${i + 1}: ` + 'Detailed architecture discussion point spanning multiple lines. '.repeat(3)
          ),
          decisions: ['Decision 1'],
          actionItems: ['Action 1'],
        },
        executiveSummary: [
          'Executive summary bullet 1.',
          'Executive summary bullet 2.',
        ],
        strategicTakeaways: [
          'First strategic takeaway: ' + 'Prioritize HSM key rotation and multi-region failover validation. '.repeat(5),
        ],
      })
    );
    const tallWb = new ExcelJS.Workbook();
    await tallWb.xlsx.load(tallXlsx as any);
    const tallOverview = tallWb.getWorksheet('Meeting Overview')!;
    const tallRows = findTakeawayRows(tallOverview);
    assert.ok(tallRows.headingRowNum > 2, 'STRATEGIC TAKEAWAYS heading must exist');
    assert.equal(
      tallRows.firstTakeawayRowNum,
      tallRows.headingRowNum + 1,
      'STRATEGIC TAKEAWAYS heading and Strategic Takeaway 1 must be consecutive'
    );

    const tallZip = await JSZip.loadAsync(tallXlsx);
    const tallSheetXml = await tallZip.file('xl/worksheets/sheet1.xml')!.async('string');
    const tallBreakIds = extractRowBreakIds(tallSheetXml);
    assert.ok(
      tallBreakIds.includes(String(tallRows.headingRowNum - 1)),
      `Expected row break on row ${tallRows.headingRowNum - 1} before STRATEGIC TAKEAWAYS, got breaks: ${JSON.stringify(tallBreakIds)}`
    );
    assert.equal(
      tallBreakIds.includes(String(tallRows.headingRowNum)),
      false,
      `Row break must not be attached to STRATEGIC TAKEAWAYS heading row ${tallRows.headingRowNum}`
    );

    // Case 2: Threshold not exceeded (<= 470pt) -> no unnecessary page break added
    const compactXlsx = await generateMeetingExcel(
      baseMeeting({
        strategicTakeaways: ['Concise strategic takeaway.'],
      })
    );
    const compactWb = new ExcelJS.Workbook();
    await compactWb.xlsx.load(compactXlsx as any);
    const compactOverview = compactWb.getWorksheet('Meeting Overview')!;
    const compactRows = findTakeawayRows(compactOverview);
    assert.ok(compactRows.headingRowNum > 2, 'Compact workbook must include STRATEGIC TAKEAWAYS heading');
    assert.equal(
      compactRows.firstTakeawayRowNum,
      compactRows.headingRowNum + 1,
      'Compact workbook heading and first takeaway must be consecutive'
    );

    const compactZip = await JSZip.loadAsync(compactXlsx);
    const compactSheetXml = await compactZip.file('xl/worksheets/sheet1.xml')!.async('string');
    const compactBreakIds = extractRowBreakIds(compactSheetXml);
    assert.deepEqual(
      compactBreakIds,
      [],
      `Compact workbook (<= 470pt) must not add unnecessary row breaks, got: ${JSON.stringify(compactBreakIds)}`
    );
    console.log('PASS 10 (Phase 4D): Strategic Takeaways page-break placement verified for >470pt and <=470pt');
  }

  console.log('=== ALL WS2 PHASE 4 INTEGRITY & TRANSPARENCY TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
