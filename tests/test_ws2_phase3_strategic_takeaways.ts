/**
 * Workstream 2, Phase 3 — strategicTakeaways Propagation & Rendering Tests
 */

import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  generateMeetingExcel,
  generateMeetingPowerPoint,
} from '../services/reportService.ts';
import type { MeetingReportData } from '../types.ts';

function baseMeeting(overrides: Partial<MeetingReportData> = {}): MeetingReportData {
  return {
    meetingId: 'mtg-p3-1',
    title: 'Phase 3 Strategic Sync',
    date: '2026-12-10',
    primaryProjectName: 'Platform Core',
    associatedProjects: [],
    ownerEmail: 'lead@acme.com',
    summary: {
      mainTopic: 'API Migration Strategy',
      keyPoints: ['Reviewed v1 deprecation schedule'],
      decisions: ['Freeze v1 onboarding by Q1'],
      actionItems: ['Notify enterprise customers'],
    },
    executiveSummary: ['Migration on schedule.'],
    tasks: [],
    speakers: ['Alice', 'Bob'],
    transcriptExcerptCount: 0,
    ...overrides,
  };
}

async function run(): Promise<void> {
  console.log('=== RUNNING WS2 PHASE 3: STRATEGIC TAKEAWAYS TESTS ===');

  // 1. Multiple ordered strategicTakeaways render in XLSX and PPTX
  {
    const data = baseMeeting({
      strategicTakeaways: [
        'Prioritize HSM key rotation before Q4 cutover.',
        '=CMD_TEST() Keep legacy read-only mirror active for 30 days.',
      ],
    });

    const xlsxBuf = await generateMeetingExcel(data);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as any);
    const overview = wb.getWorksheet('Meeting Overview')!;
    const rows: Array<{ prop: string; val: string }> = [];
    overview.eachRow((row) => {
      rows.push({
        prop: String(row.getCell(1).value ?? ''),
        val: String(row.getCell(2).value ?? ''),
      });
    });

    const headerIdx = rows.findIndex((r) => r.prop === 'STRATEGIC TAKEAWAYS');
    assert.ok(headerIdx !== -1, 'XLSX Meeting Overview must include STRATEGIC TAKEAWAYS section');
    assert.equal(rows[headerIdx + 1].prop, 'Strategic Takeaway 1');
    assert.equal(rows[headerIdx + 1].val, 'Prioritize HSM key rotation before Q4 cutover.');
    assert.equal(rows[headerIdx + 2].prop, 'Strategic Takeaway 2');
    assert.equal(
      rows[headerIdx + 2].val,
      "'=CMD_TEST() Keep legacy read-only mirror active for 30 days."
    );

    const pptxBuf = await generateMeetingPowerPoint(data);
    const zip = await JSZip.loadAsync(pptxBuf);
    const slideFiles = Object.keys(zip.files)
      .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
      .sort((a, b) => Number(a.match(/slide(\d+)/)![1]) - Number(b.match(/slide(\d+)/)![1]));
    const slideXmls = await Promise.all(slideFiles.map((f) => zip.file(f)!.async('string')));

    const takeawaySlideIdx = slideXmls.findIndex((xml) => xml.includes('Strategic Takeaways'));
    assert.ok(takeawaySlideIdx !== -1, 'PPTX must include Strategic Takeaways slide');
    const takeawayXml = slideXmls[takeawaySlideIdx];
    const firstPos = takeawayXml.indexOf('Prioritize HSM key rotation before Q4 cutover.');
    const secondPos = takeawayXml.indexOf('Keep legacy read-only mirror active for 30 days.');
    assert.ok(firstPos !== -1 && secondPos !== -1 && firstPos < secondPos, 'PPTX must preserve takeaway order');
    console.log('PASS 1: Multiple ordered strategicTakeaways render in XLSX and PPTX');
  }

  // 2. Missing, null, empty, whitespace-only, and malformed entries emit no placeholders
  {
    const variants: Array<MeetingReportData> = [
      baseMeeting({ strategicTakeaways: undefined }),
      baseMeeting({ strategicTakeaways: [] }),
      baseMeeting({ strategicTakeaways: ['   ', null as any, 123 as any, undefined as any] }),
    ];

    for (const variant of variants) {
      const xlsxBuf = await generateMeetingExcel(variant);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsxBuf as any);
      const overview = wb.getWorksheet('Meeting Overview')!;
      let foundSection = false;
      overview.eachRow((row) => {
        if (String(row.getCell(1).value ?? '') === 'STRATEGIC TAKEAWAYS') {
          foundSection = true;
        }
      });
      assert.equal(foundSection, false, 'XLSX must not emit placeholder STRATEGIC TAKEAWAYS section');

      const pptxBuf = await generateMeetingPowerPoint(variant);
      const zip = await JSZip.loadAsync(pptxBuf);
      const slideFiles = Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f));
      const slideXmls = await Promise.all(slideFiles.map((f) => zip.file(f)!.async('string')));
      assert.equal(
        slideXmls.some((xml) => xml.includes('Strategic Takeaways')),
        false,
        'PPTX must not emit placeholder Strategic Takeaways slide'
      );
    }
    console.log('PASS 2: Missing, empty, whitespace, and malformed strategicTakeaways emit no placeholders');
  }

  console.log('=== ALL WS2 PHASE 3 STRATEGIC TAKEAWAYS TESTS PASSED ===');
}

run().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
