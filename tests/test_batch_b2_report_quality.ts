import assert from 'node:assert/strict';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import {
  generateMeetingExcel,
  generateMeetingPowerPoint,
  generateProjectStatusExcel,
  generateProjectStatusPowerPoint,
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint
} from '../services/reportService.ts';
import type {
  MeetingReportData,
  ProjectReportData,
  ManagementReviewData
} from '../types.ts';

function makeMeetingFixture(): MeetingReportData {
  return {
    meetingId: 'mtg-b2-1',
    title: '=CMD("calc") Q4 Architecture Sync',
    date: '2026-12-08',
    primaryProjectName: '+Alpha Core',
    associatedProjects: ['=Alpha', 'Beta'],
    ownerEmail: 'lead@example.com',
    summary: {
      mainTopic: '-Review delivery milestones and database cutover.',
      keyPoints: ['Bullet 1', 'Bullet 2', 'Bullet 3'],
      decisions: Array.from({ length: 8 }, (_, i) => `Decision #${i + 1}: =Approve phase ${i + 1}`),
      actionItems: ['Legacy action item']
    },
    executiveSummary: ['Executive takeaway 1', '@Takeaway 2'],
    tasks: Array.from({ length: 7 }, (_, i) => ({
      id: `task-${i + 1}`,
      title: i === 0 ? '=EVIL_TASK()' : `Deliverable ${i + 1}`,
      assigneeName: `Owner ${i + 1}`,
      assigneeEmail: `owner${i + 1}@example.com`,
      status: i < 3 ? 'completed' : 'in_progress',
      priority: i % 2 === 0 ? 'high' : 'medium',
      dueDate: '2026-12-15',
      resolution: i === 0 ? { outcome: 'completed' } : null
    })),
    speakers: ['Alice', 'Bob'],
    transcriptExcerptCount: 42
  };
}

function makeProjectFixture(): ProjectReportData {
  return {
    projectId: 'proj-b2-1',
    projectName: '=Project Phoenix',
    reportingDate: '2026-12-08',
    metrics: {
      totalTasks: 8,
      completedTasks: 3,
      inProgressTasks: 3,
      pendingTasks: 2,
      overdueTasks: 2,
      tasksWithoutDeadline: 1,
      tasksDueNext7Days: 3,
      blockedTasks: 1
    },
    tasks: Array.from({ length: 8 }, (_, i) => ({
      id: `pt-${i + 1}`,
      title: i === 0 ? '+FORMULA_INJECT()' : `Project Task ${i + 1}`,
      assigneeName: `Dev ${i + 1}`,
      assigneeEmail: `dev${i + 1}@example.com`,
      status: i < 3 ? 'completed' : i < 6 ? 'in_progress' : 'pending',
      priority: i < 2 ? 'urgent' : 'high',
      dueDate: i < 7 ? '2026-12-10' : undefined,
      isOverdue: i >= 3 && i < 5,
      dependencyStatus: i === 5 ? 'blocked' : 'ready',
      blockingPrerequisitesCount: i === 5 ? 1 : 0,
      resolution: i < 3 ? { outcome: 'completed' } : null
    })),
    meetings: Array.from({ length: 7 }, (_, i) => ({
      id: `pm-${i + 1}`,
      title: `Sprint Sync #${i + 1}`,
      date: `2026-12-0${(i % 8) + 1}`,
      summaryTopic: '=Topic',
      decisionsCount: 2,
      actionItemsCount: 3
    })),
    decisions: Array.from({ length: 7 }, (_, i) => ({
      title: `Project Decision #${i + 1}`,
      source: `Sprint Sync #${i + 1}`,
      date: '2026-12-05'
    })),
    outstandingActionItems: []
  };
}

function makeManagementReviewFixture(): ManagementReviewData {
  return {
    projectName: '@Portfolio Executive Review',
    projectId: 'portfolio',
    reportingPeriod: {
      startDate: '2026-11-01',
      endDate: '2026-12-08'
    },
    generatedAt: '2026-12-08',
    executiveSummary: ['Portfolio delivery at 60% completion.', '2 blockers escalated.'],
    metrics: {
      totalTasks: 10,
      completedTasks: 6,
      inProgressTasks: 2,
      pendingTasks: 2,
      overdueTasks: 4,
      tasksWithoutDeadline: 0,
      tasksDueNext7Days: 2,
      blockedTasks: 4
    },
    majorMilestones: [],
    keyDecisions: Array.from({ length: 8 }, (_, i) => ({
      decision: `Strategic Decision ${i + 1}`,
      context: `Context ${i + 1}`,
      date: '2026-12-04'
    })),
    blockersAndRisks: Array.from({ length: 4 }, (_, i) => ({
      taskTitle: i === 0 ? '=BLOCKER_CMD()' : `Blocker ${i + 1}`,
      severity: 'high',
      blockerReason: 'Waiting on upstream sign-off',
      owner: `Owner ${i + 1}`
    })),
    overdueCommitments: Array.from({ length: 4 }, (_, i) => ({
      taskTitle: `Overdue Task ${i + 1}`,
      owner: `Owner ${i + 1}`,
      dueDate: '2026-12-01',
      daysOverdue: 7,
      priority: 'urgent'
    })),
    sourceMeetings: [{ id: 'm1', title: 'Exec Sync', date: '2026-12-07' }],
    structuredAgenda: {
      items: Array.from({ length: 7 }, (_, i) => ({
        id: `ag-${i + 1}`,
        category: 'blocker',
        severity: 'high',
        title: `Agenda Item ${i + 1}`,
        discussionObjective: 'Unblock delivery'
      }))
    } as any,
    pendingRecommendations: [
      { id: 'rec-1', type: 'reassignment', title: 'Reassign blocker', priority: 'high', status: 'pending', targetId: 't1' }
    ]
  };
}

async function inspectPptxBuffer(buf: Buffer, label: string) {
  const zip = await JSZip.loadAsync(buf);
  const slideFiles = Object.keys(zip.files)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml$/)?.[1] || 0);
      const nb = Number(b.match(/slide(\d+)\.xml$/)?.[1] || 0);
      return na - nb;
    });
  const chartFiles = Object.keys(zip.files).filter(name => /^ppt\/charts\/chart\d+\.xml$/.test(name));
  const relFiles = Object.keys(zip.files).filter(name => /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/.test(name));

  assert.ok(slideFiles.length >= 4, `${label}: expected >=4 slides, got ${slideFiles.length}`);
  assert.ok(chartFiles.length >= 1, `${label}: expected >=1 chart XML, got ${chartFiles.length}`);

  let chartRelFound = false;
  for (const relName of relFiles) {
    const relXml = await zip.file(relName)!.async('string');
    if (/charts\/chart\d+\.xml/.test(relXml)) {
      chartRelFound = true;
    }
  }
  assert.ok(chartRelFound, `${label}: expected slide rels to reference a chart XML`);

  const allSlideXml: string[] = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.file(slideFiles[i])!.async('string');
    assert.ok(xml.includes(`Slide ${i + 1} of ${slideFiles.length}`), `${label}: slide ${i + 1} missing page number footer`);
    assert.ok(xml.includes('EchoNote Executive Reporting'), `${label}: slide ${i + 1} missing footer brand text`);
    allSlideXml.push(xml);
  }

  return { slideFiles, chartFiles, allSlideXml };
}

function collectSheetConditionals(ws: ExcelJS.Worksheet): number {
  const model = ws.model as any;
  return Array.isArray(model?.conditionalFormattings) ? model.conditionalFormattings.length : 0;
}

async function run() {
  console.log('=== Batch B2 Report Quality Structural Validation ===');

  // 1. Meeting Summary PPTX & XLSX
  const meetingData = makeMeetingFixture();
  const meetingPptx = await generateMeetingPowerPoint(meetingData);
  const meetingPptxInfo = await inspectPptxBuffer(meetingPptx, 'MeetingPPTX');
  // 1 cover + 1 overview + 2 decision pages (8 decisions / 6) + 2 action pages (7 tasks / 5) = 6 slides
  assert.equal(meetingPptxInfo.slideFiles.length, 6, 'MeetingPPTX should paginate 8 decisions and 7 tasks into 6 slides');
  assert.ok(meetingPptxInfo.allSlideXml.some(x => x.includes('Decision #8')), 'MeetingPPTX must contain Decision #8 on paginated slide');
  console.log(`PASS: MeetingPPTX validated (${meetingPptxInfo.slideFiles.length} slides, ${meetingPptxInfo.chartFiles.length} chart)`);

  const meetingXlsx = await generateMeetingExcel(meetingData);
  const wbMeeting = new ExcelJS.Workbook();
  await wbMeeting.xlsx.load(meetingXlsx as any);
  const mOverview = wbMeeting.getWorksheet('Meeting Overview')!;
  const mDetail = wbMeeting.getWorksheet('Decisions & Action Items')!;
  assert.ok(mOverview, 'Meeting Overview sheet missing');
  assert.ok(mDetail, 'Decisions & Action Items sheet missing');
  // Check sanitized values
  assert.ok(String(mOverview.getCell('B2').value).startsWith("'="), 'Meeting title formula injection must be sanitized');
  // Check numeric & formula KPI cells
  let hasFormulaInMeeting = false;
  mOverview.eachRow(row => {
    row.eachCell(cell => {
      if (cell.value && typeof cell.value === 'object' && 'formula' in cell.value) {
        hasFormulaInMeeting = true;
      }
    });
  });
  assert.ok(hasFormulaInMeeting, 'Meeting Overview must contain live Excel formulas');
  assert.ok(collectSheetConditionals(mDetail) >= 1, 'Decisions & Action Items must have conditional formatting');
  assert.ok(Boolean(mDetail.autoFilter), 'Decisions & Action Items must have autoFilter');
  console.log('PASS: MeetingXLSX validated (formulas, numFmt, sanitization, autoFilter, conditional formatting)');

  // 1b. Meeting Summary Excel KPI formula must count BOTH 'completed' and 'done'
  const mixedStatusMeeting: MeetingReportData = {
    ...makeMeetingFixture(),
    tasks: [
      { id: 'm-c1', title: 'Completed Task', assigneeEmail: 'a@example.com', status: 'completed', priority: 'high' },
      { id: 'm-d1', title: 'Done Task', assigneeEmail: 'b@example.com', status: 'done', priority: 'medium' },
      { id: 'm-p1', title: 'Pending Task', assigneeEmail: 'c@example.com', status: 'pending', priority: 'low' },
    ],
  };
  const mixedMeetingXlsx = await generateMeetingExcel(mixedStatusMeeting);
  const wbMixed = new ExcelJS.Workbook();
  await wbMixed.xlsx.load(mixedMeetingXlsx as any);
  const mixedOverview = wbMixed.getWorksheet('Meeting Overview')!;
  let completedFormulaCell: any = null;
  mixedOverview.eachRow(row => {
    if (String(row.getCell(1).value) === 'Completed Action Items') {
      completedFormulaCell = row.getCell(2).value;
    }
  });
  assert.ok(completedFormulaCell && typeof completedFormulaCell === 'object' && 'formula' in completedFormulaCell, 'Completed Action Items must be a formula cell');
  assert.ok(
    completedFormulaCell.formula.includes('"completed*"') && completedFormulaCell.formula.includes('"done*"'),
    `Completed Action Items formula must count both completed and done, got: ${completedFormulaCell.formula}`
  );
  assert.equal(completedFormulaCell.result, 2, 'Completed Action Items cached result must equal 2 (1 completed + 1 done)');
  console.log('PASS: MeetingXLSX Completed Action Items formula & cached result match for completed + done');

  // 2. Project Status PPTX & XLSX
  const projectData = makeProjectFixture();
  const projectPptx = await generateProjectStatusPowerPoint(projectData);
  const projectPptxInfo = await inspectPptxBuffer(projectPptx, 'ProjectStatusPPTX');
  // 1 cover + 1 KPI/chart + 2 task pages (8/6) + 2 meeting pages (7/6) + 2 decision pages (7/6) = 8 slides
  assert.equal(projectPptxInfo.slideFiles.length, 8, 'ProjectStatusPPTX should include paginated tasks, meetings, and decisions (8 slides)');
  assert.ok(projectPptxInfo.allSlideXml.some(x => x.includes('Sprint Sync #7')), 'ProjectStatusPPTX must include paginated meetings');
  assert.ok(projectPptxInfo.allSlideXml.some(x => x.includes('Project Decision #7')), 'ProjectStatusPPTX must include paginated decisions');
  console.log(`PASS: ProjectStatusPPTX validated (${projectPptxInfo.slideFiles.length} slides, ${projectPptxInfo.chartFiles.length} chart)`);

  const projectXlsx = await generateProjectStatusExcel(projectData);
  const wbProject = new ExcelJS.Workbook();
  await wbProject.xlsx.load(projectXlsx as any);
  const pSummary = wbProject.getWorksheet('Status Summary')!;
  const pTasks = wbProject.getWorksheet('Tasks Register')!;
  let hasPercentFmt = false;
  let hasCountFmt = false;
  let hasFormulaInProject = false;
  pSummary.eachRow(row => {
    row.eachCell(cell => {
      if (cell.numFmt === '0.0%') hasPercentFmt = true;
      if (cell.numFmt === '#,##0') hasCountFmt = true;
      if (cell.value && typeof cell.value === 'object' && 'formula' in cell.value) {
        hasFormulaInProject = true;
      }
    });
  });
  assert.ok(hasFormulaInProject, 'Project Status Summary must contain live Excel formulas');
  assert.ok(hasPercentFmt, 'Project Status Summary must format completion rate as 0.0%');
  assert.ok(hasCountFmt, 'Project Status Summary must format counts as #,##0');
  assert.equal(pTasks.getCell('G2').numFmt, 'yyyy-mm-dd', 'Tasks Register due date must use yyyy-mm-dd format');
  assert.ok(String(pTasks.getCell('B2').value).startsWith("'+"), 'Task formula injection must be sanitized');
  assert.ok(collectSheetConditionals(pTasks) >= 1, 'Tasks Register must have conditional formatting');
  assert.ok(Boolean(pTasks.autoFilter), 'Tasks Register must have autoFilter');
  console.log('PASS: ProjectStatusXLSX validated (formulas, numFmt, sanitization, autoFilter, conditional formatting)');

  // 3. Management Review PPTX & XLSX
  const mgmtData = makeManagementReviewFixture();
  const mgmtPptx = await generateManagementReviewPowerPoint(mgmtData);
  const mgmtPptxInfo = await inspectPptxBuffer(mgmtPptx, 'ManagementReviewPPTX');
  // 1 cover + 1 KPI/summary/chart + 2 risk pages (8/6) + 2 decision pages (8/6) + 2 agenda pages (7/6) = 8 slides
  assert.equal(mgmtPptxInfo.slideFiles.length, 8, 'ManagementReviewPPTX should paginate risks, decisions, and agenda (8 slides)');
  assert.ok(
    mgmtPptxInfo.allSlideXml.some(x => x.includes('No milestone records configured in source data')),
    'ManagementReviewPPTX must explicitly represent missing milestones'
  );
  assert.ok(mgmtPptxInfo.allSlideXml.some(x => x.includes('Blocker 4')), 'ManagementReviewPPTX must not silently truncate blockers beyond 3');
  assert.ok(mgmtPptxInfo.allSlideXml.some(x => x.includes('Strategic Decision 8')), 'ManagementReviewPPTX must not silently truncate decisions beyond 6');
  assert.ok(mgmtPptxInfo.allSlideXml.some(x => x.includes('Agenda Item 7')), 'ManagementReviewPPTX must not silently truncate agenda items beyond 6');
  console.log(`PASS: ManagementReviewPPTX validated (${mgmtPptxInfo.slideFiles.length} slides, ${mgmtPptxInfo.chartFiles.length} chart)`);

  const mgmtXlsx = await generateManagementReviewExcel(mgmtData);
  const wbMgmt = new ExcelJS.Workbook();
  await wbMgmt.xlsx.load(mgmtXlsx as any);
  const mgmtDash = wbMgmt.getWorksheet('Executive Dashboard')!;
  const mgmtRisks = wbMgmt.getWorksheet('Risks & Overdue Work')!;
  const mgmtAgenda = wbMgmt.getWorksheet('Execution Agenda & Review')!;
  assert.ok(mgmtDash, 'Executive Dashboard sheet missing');
  assert.ok(mgmtRisks, 'Risks & Overdue Work sheet missing');
  assert.ok(mgmtAgenda, 'Execution Agenda & Review sheet missing');
  assert.ok(Boolean(mgmtAgenda.autoFilter), 'Execution Agenda & Review must have autoFilter');
  assert.ok(collectSheetConditionals(mgmtRisks) >= 1, 'Risks & Overdue Work must have conditional formatting');
  assert.ok(
    String(mgmtDash.getCell('B2').value).startsWith("'@"),
    'Management Review project name formula injection must be sanitized'
  );
  console.log('PASS: ManagementReviewXLSX validated (KPI formulas, autoFilter on agenda, conditional formatting, sanitization)');

  console.log('=== ALL BATCH B2 REPORT QUALITY TESTS PASSED ===');
}

run().catch(err => {
  console.error('FAILED:', err);
  process.exit(1);
});
