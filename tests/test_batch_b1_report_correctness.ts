import assert from 'node:assert/strict';
import { collectProjectReportData } from '../services/reportService';
import { downloadReport } from '../lib/apiClient';

function makeMockDb(tasks: any[], recordings: any[]) {
  const mkSnap = (items: any[]) => ({
    docs: items.map((d) => ({ id: d.id, data: () => d })),
  });
  return {
    collection(name: string) {
      let fieldFilter: string | null = null;
      let valFilter: any = null;
      let opFilter: string | null = null;
      const q: any = {
        where(f: string, op: string, v: any) {
          fieldFilter = f;
          opFilter = op;
          valFilter = v;
          return q;
        },
        orderBy() { return q; },
        startAfter() { return q; },
        limit() { return q; },
        async get() {
          if (name === 'tasks') return mkSnap(tasks);
          if (name === 'recordings') {
            const matched = recordings.filter((r) => {
              if (opFilter === 'array-contains') {
                return Array.isArray(r[fieldFilter!]) && r[fieldFilter!].includes(valFilter);
              }
              return r[fieldFilter!] === valFilter;
            });
            return mkSnap(matched);
          }
          return mkSnap([]);
        },
      };
      return q;
    },
  };
}

async function runTests() {
  // 1. UTC boundary test: 2026-12-08T23:50:00Z vs 2026-12-09T00:05:00Z
  // A task due 2026-12-08 is NOT overdue on 2026-12-08T23:50:00Z (UTC day = 2026-12-08),
  // and IS overdue on 2026-12-09T00:05:00Z (UTC day = 2026-12-09), regardless of local TZ.
  const dbUtc = makeMockDb(
    [
      {
        id: 't_due_dec08',
        projectId: 'p1',
        title: 'Due Dec 08',
        status: 'pending',
        dueDate: '2026-12-08',
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    []
  );
  const beforeMidnight = await collectProjectReportData(dbUtc, 'p1', 'P1', undefined, new Date('2026-12-08T23:50:00.000Z'));
  assert.equal(beforeMidnight.projectData.tasks[0].isOverdue, false);
  assert.equal(beforeMidnight.projectData.metrics.overdueTasks, 0);

  const afterMidnight = await collectProjectReportData(dbUtc, 'p1', 'P1', undefined, new Date('2026-12-09T00:05:00.000Z'));
  assert.equal(afterMidnight.projectData.tasks[0].isOverdue, true);
  assert.equal(afterMidnight.projectData.metrics.overdueTasks, 1);
  console.log('✅ B1.1 UTC boundary overdue tests passed.');

  // 2. Date-range filtering applies consistently to tasks AND meetings/recordings/decisions
  const dbRange = makeMockDb(
    [
      { id: 't_in', projectId: 'p1', title: 'In Range Task', status: 'pending', createdAt: '2026-11-15T12:00:00.000Z' },
      { id: 't_out', projectId: 'p1', title: 'Out Range Task', status: 'pending', createdAt: '2026-10-01T12:00:00.000Z' },
    ],
    [
      {
        id: 'r_in',
        projectId: 'p1',
        fileName: 'Nov Meeting',
        date: '2026-11-20',
        summary: { mainTopic: 'Nov', decisions: ['Dec In'], actionItems: ['Act In'] },
      },
      {
        id: 'r_out',
        projectId: 'p1',
        fileName: 'Oct Meeting',
        date: '2026-10-10',
        summary: { mainTopic: 'Oct', decisions: ['Dec Out'], actionItems: ['Act Out'] },
      },
    ]
  );
  const ranged = await collectProjectReportData(dbRange, 'p1', 'P1', {
    startDate: '2026-11-01',
    endDate: '2026-11-30',
  });
  assert.deepEqual(ranged.projectData.tasks.map((t) => t.id), ['t_in']);
  assert.deepEqual(ranged.projectData.meetings.map((m) => m.id), ['r_in']);
  assert.deepEqual(ranged.projectData.decisions.map((d) => d.title), ['Dec In']);
  assert.deepEqual(ranged.projectData.outstandingActionItems.map((a) => a.title), ['Act In']);
  console.log('✅ B1.2 Date-range filtering for tasks, meetings, decisions, and action items passed.');

  // 3. downloadReport exposes X-Report-Truncated and X-Report-Warnings
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      headers: new Headers({
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="test.xlsx"',
        'X-Report-Truncated': 'true',
        'X-Report-Warnings': 'Task limit reached; Meeting limit reached',
      }),
      blob: async () => new Blob(['ok']),
    })) as any;

    const dlRes = await downloadReport({ reportType: 'project_status', format: 'xlsx', projectId: 'p1' });
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.truncated, true);
    assert.deepEqual(dlRes.warnings, ['Task limit reached', 'Meeting limit reached']);
    console.log('✅ B1.3 downloadReport exposes X-Report-Truncated and X-Report-Warnings.');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. Exact UI date-range semantics (midnight, midday, final minute of selected date)
  const fsMod = await import('node:fs');
  const modalSrc = fsMod.readFileSync('components/ReportExportModal.tsx', 'utf8');
  assert.equal(modalSrc.includes('new Date(startDate).toISOString()'), false, 'ReportExportModal must not convert startDate via new Date().toISOString()');
  assert.equal(modalSrc.includes('new Date(endDate).toISOString()'), false, 'ReportExportModal must not convert endDate via new Date().toISOString()');

  const dbSingleDay = makeMockDb(
    [
      { id: 't_prev', projectId: 'p1', title: 'Prev Day', status: 'pending', createdAt: '2026-12-07T23:59:59.999Z' },
      { id: 't_midnight', projectId: 'p1', title: 'Midnight', status: 'pending', createdAt: '2026-12-08T00:00:00.000Z' },
      { id: 't_midday', projectId: 'p1', title: 'Midday', status: 'pending', createdAt: '2026-12-08T12:30:00.000Z' },
      { id: 't_final_min', projectId: 'p1', title: 'Final Minute', status: 'pending', createdAt: '2026-12-08T23:59:59.999Z' },
      { id: 't_next', projectId: 'p1', title: 'Next Day', status: 'pending', createdAt: '2026-12-09T00:00:00.000Z' },
    ],
    [
      { id: 'r_midday', projectId: 'p1', fileName: 'Midday Sync', date: '2026-12-08T12:00:00.000Z', summary: { mainTopic: 'Mid', decisions: ['D_mid'], actionItems: [] } },
      { id: 'r_final', projectId: 'p1', fileName: 'Late Sync', date: '2026-12-08T23:59:00.000Z', summary: { mainTopic: 'Late', decisions: ['D_late'], actionItems: [] } },
      { id: 'r_next', projectId: 'p1', fileName: 'Next Sync', date: '2026-12-09T00:00:00.000Z', summary: { mainTopic: 'Next', decisions: ['D_next'], actionItems: [] } },
    ]
  );

  // Exact payload strings sent by ReportExportModal (<input type="date"> YYYY-MM-DD)
  const uiPayloadRange = await collectProjectReportData(dbSingleDay, 'p1', 'P1', {
    startDate: '2026-12-08',
    endDate: '2026-12-08',
  });
  assert.deepEqual(uiPayloadRange.projectData.tasks.map((t) => t.id), ['t_midnight', 't_midday', 't_final_min']);
  assert.deepEqual(uiPayloadRange.projectData.meetings.map((m) => m.id), ['r_midday', 'r_final']);

  // Also verify midnight-ISO endDate compatibility
  const isoMidnightRange = await collectProjectReportData(dbSingleDay, 'p1', 'P1', {
    startDate: '2026-12-08T00:00:00.000Z',
    endDate: '2026-12-08T00:00:00.000Z',
  });
  assert.deepEqual(isoMidnightRange.projectData.tasks.map((t) => t.id), ['t_midnight', 't_midday', 't_final_min']);
  console.log('✅ B1.4 Exact UI calendar-date inclusive semantics (midnight/midday/23:59:59) passed.');
}

runTests().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
