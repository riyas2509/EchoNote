import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  computeExecutionMetrics,
  computeLocalExecutionTrackerMetrics,
  evaluateProjectTasksRisk,
  getUtcTodayStartMs,
  isActiveTask,
  isFulfilledCompleted,
  isTaskOverdue,
  isTerminalResolution,
} from '../lib/executionMetrics.ts';

test('Batch F1.1A · UTC day boundary consistency in getUtcTodayStartMs, isTaskOverdue, and computeExecutionMetrics', () => {
  // 2026-12-06T00:30:00.000Z — in UTC this is Dec 6; in UTC-5 it would be Dec 5, in UTC+5:30 Dec 6.
  const utcEarlyDec6 = new Date('2026-12-06T00:30:00.000Z');
  const expectedDec6Start = Date.UTC(2026, 11, 6);
  assert.equal(getUtcTodayStartMs(utcEarlyDec6), expectedDec6Start);

  // Task due on 2026-12-06 is NOT overdue at 2026-12-06T00:30:00.000Z; it is due soon
  assert.equal(isTaskOverdue({ status: 'pending', dueDate: '2026-12-06' }, expectedDec6Start), false);
  // Task due on 2026-12-05 IS overdue at 2026-12-06T00:30:00.000Z
  assert.equal(isTaskOverdue({ status: 'pending', dueDate: '2026-12-05' }, expectedDec6Start), true);

  // 2026-12-05T23:30:00.000Z — in UTC this is Dec 5 (in UTC+5:30 it would be Dec 6!)
  const utcLateDec5 = new Date('2026-12-05T23:30:00.000Z');
  const expectedDec5Start = Date.UTC(2026, 11, 5);
  assert.equal(getUtcTodayStartMs(utcLateDec5), expectedDec5Start);

  const metricsAtLateDec5 = computeExecutionMetrics(
    [
      { status: 'pending', dueDate: '2026-12-05' }, // due today (not overdue)
      { status: 'pending', dueDate: '2026-12-04' }, // overdue
      { status: 'pending', dueDate: '2026-12-06' }, // due soon
    ],
    utcLateDec5
  );
  assert.equal(metricsAtLateDec5.overdueTasks, 1);
  assert.equal(metricsAtLateDec5.dueSoonTasks, 2);

  // Local tracker 'Overdue' fallback uses UTC yesterday
  const localMetrics = computeLocalExecutionTrackerMetrics(
    { tasks: [{ status: 'Overdue' }] },
    utcLateDec5
  );
  assert.equal(localMetrics.overdueTasks, 1);
});

test('Batch F1.1A · Canonical terminal-state classification (done, cancelled, canceled, superseded)', () => {
  const tasks = [
    { status: 'pending' },
    { status: 'in_progress' },
    { status: 'completed' },
    { status: 'done' },
    { status: 'cancelled', dueDate: '2020-01-01' },
    { status: 'canceled' },
    { status: 'completed', resolution: { outcome: 'superseded' }, dueDate: '2020-01-01' },
  ];

  assert.equal(isActiveTask(tasks[0]), true);
  assert.equal(isActiveTask(tasks[1]), true);
  assert.equal(isFulfilledCompleted(tasks[2]), true);
  assert.equal(isFulfilledCompleted(tasks[3]), true);
  assert.equal(isTerminalResolution(tasks[4]), true);
  assert.equal(isTerminalResolution(tasks[5]), true);
  assert.equal(isTerminalResolution(tasks[6]), true);
  assert.equal(isFulfilledCompleted(tasks[6]), false);

  const summary = computeExecutionMetrics(tasks, new Date('2026-12-06T12:00:00.000Z'));
  assert.equal(summary.totalTasks, 7);
  assert.equal(summary.activeTasks, 2);
  assert.equal(summary.pendingTasks, 1);
  assert.equal(summary.inProgressTasks, 1);
  assert.equal(summary.fulfilledCompletedTasks, 2);
  assert.equal(summary.completedTasks, 2);
  assert.equal(summary.supersededOrCancelledTasks, 3);
  assert.equal(summary.activeOrFulfilledTasks, 4);
  assert.equal(summary.overdueTasks, 0);
  assert.equal(summary.unscheduledTasks, 2);
  assert.equal(summary.completionRate, 50);
});

test('Batch F1.1A.1 · evaluateProjectTasksRisk & computeExecutionMetrics agree across yesterday, early/late today, and tomorrow UTC boundaries', () => {
  const baseTasks = [
    { id: 't-yesterday', title: 'Yesterday', status: 'pending', dueDate: '2026-12-05' },
    { id: 't-today', title: 'Today', status: 'in_progress', dueDate: '2026-12-06' },
    { id: 't-tomorrow', title: 'Tomorrow', status: 'pending', dueDate: '2026-12-07', startDate: '2026-12-07' },
    { id: 't-done-old', title: 'Done Old', status: 'done', dueDate: '2020-01-01' },
    { id: 't-superseded-old', title: 'Superseded Old', status: 'completed', dueDate: '2020-01-01', resolution: { outcome: 'superseded' } },
    { id: 't-cancelled-old', title: 'Cancelled Old', status: 'cancelled', dueDate: '2020-01-01' },
    { id: 't-blocked-today', title: 'Blocked by today prereq', status: 'pending', prerequisiteTaskIds: ['t-today'], dueDate: '2026-12-10' },
  ];

  // 1. Shortly after UTC midnight on 2026-12-06
  const earlyTodayMs = Date.parse('2026-12-06T00:05:00.000Z');
  const earlyMetrics = computeExecutionMetrics(baseTasks, earlyTodayMs);
  const earlyRisk = evaluateProjectTasksRisk(baseTasks, [], { nowMs: earlyTodayMs });

  assert.equal(earlyMetrics.overdueTasks, 1);
  assert.equal(earlyRisk.metrics.overdueTasksCount, earlyMetrics.overdueTasks);
  assert.equal(earlyMetrics.dueSoonTasks, 2); // t-today + t-tomorrow
  assert.equal(earlyRisk.metrics.dueSoonTasksCount, earlyMetrics.dueSoonTasks);
  assert.equal(earlyMetrics.startingSoonTasks, 1); // t-tomorrow
  assert.equal(earlyRisk.metrics.startingSoonTasksCount, earlyMetrics.startingSoonTasks);
  assert.equal(earlyRisk.metrics.totalActiveTasks, earlyMetrics.activeTasks);
  assert.equal(earlyRisk.metrics.completedTasks, earlyMetrics.fulfilledCompletedTasks);
  // t-today is NOT overdue, so t-blocked-today must be blocked_by_prerequisite (not blocked_by_overdue_prerequisite)
  assert.equal(earlyRisk.metrics.blockedByOverduePrereqCount, 0);
  assert.equal(earlyRisk.risks.some((r) => r.taskId === 't-today' && r.category === 'overdue'), false);
  assert.equal(earlyRisk.risks.some((r) => r.taskId === 't-today' && r.category === 'due_soon'), true);

  // 2. Late in the UTC day on 2026-12-06 (23:55:00Z)
  const lateTodayMs = Date.parse('2026-12-06T23:55:00.000Z');
  const lateMetrics = computeExecutionMetrics(baseTasks, lateTodayMs);
  const lateRisk = evaluateProjectTasksRisk(baseTasks, [], { nowMs: lateTodayMs });

  assert.equal(lateMetrics.overdueTasks, 1);
  assert.equal(lateRisk.metrics.overdueTasksCount, lateMetrics.overdueTasks);
  assert.equal(lateMetrics.dueSoonTasks, 2);
  assert.equal(lateRisk.metrics.dueSoonTasksCount, lateMetrics.dueSoonTasks);
  assert.equal(lateRisk.metrics.blockedByOverduePrereqCount, 0);
  assert.equal(lateRisk.risks.some((r) => r.taskId === 't-today' && r.category === 'overdue'), false);
});

test('Batch F1.1A.1 · Equivalent timestamps produce identical metrics & risk results under different machine timezones (TZ)', () => {
  const script = `
    import { computeExecutionMetrics, evaluateProjectTasksRisk } from './lib/executionMetrics.ts';
    const nowMs = Date.parse('2026-12-06T00:05:00.000Z');
    const tasks = [
      { id: '1', title: 'Y', status: 'pending', dueDate: '2026-12-05' },
      { id: '2', title: 'T', status: 'pending', dueDate: '2026-12-06', startDate: '2026-12-06' },
      { id: '3', title: 'N', status: 'pending', dueDate: '2026-12-07' },
    ];
    const m = computeExecutionMetrics(tasks, nowMs);
    const r = evaluateProjectTasksRisk(tasks, [], { nowMs });
    console.log(JSON.stringify({
      overdueM: m.overdueTasks,
      dueSoonM: m.dueSoonTasks,
      startingSoonM: m.startingSoonTasks,
      overdueR: r.metrics.overdueTasksCount,
      dueSoonR: r.metrics.dueSoonTasksCount,
      startingSoonR: r.metrics.startingSoonTasksCount,
      healthScore: r.metrics.healthScore,
    }));
  `;

  const results = ['America/Los_Angeles', 'UTC', 'Asia/Kolkata'].map((tz) => {
    const out = execFileSync(
      process.execPath,
      ['node_modules/tsx/dist/cli.mjs', '--input-type=module', '-e', script],
      {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      }
    ).trim();
    return JSON.parse(out.split('\n').pop()!);
  });

  for (const res of results) {
    assert.deepEqual(res, {
      overdueM: 1,
      dueSoonM: 2,
      startingSoonM: 1,
      overdueR: 1,
      dueSoonR: 2,
      startingSoonR: 1,
      healthScore: 65,
    });
  }
});

test('Batch F1.1A.1.1 · startingSoonTasks and evaluateProjectTasksRisk agree on pending-only eligibility and window boundary', () => {
  const nowMs = Date.parse('2026-12-06T12:00:00.000Z'); // UTC today = 2026-12-06, +3d boundary = 2026-12-09

  const cases: Array<{ name: string; tasks: any[]; expectedStartingSoon: number }> = [
    {
      name: 'Pending task starting today',
      tasks: [{ id: 'p-today', title: 'P Today', status: 'pending', startDate: '2026-12-06' }],
      expectedStartingSoon: 1,
    },
    {
      name: 'Pending task starting tomorrow',
      tasks: [{ id: 'p-tomorrow', title: 'P Tomorrow', status: 'pending', startDate: '2026-12-07' }],
      expectedStartingSoon: 1,
    },
    {
      name: 'In-progress task starting today (excluded)',
      tasks: [{ id: 'ip-today', title: 'IP Today', status: 'in_progress', startDate: '2026-12-06' }],
      expectedStartingSoon: 0,
    },
    {
      name: 'In-progress task starting tomorrow (excluded)',
      tasks: [{ id: 'ip-tomorrow', title: 'IP Tomorrow', status: 'in_progress', startDate: '2026-12-07' }],
      expectedStartingSoon: 0,
    },
    {
      name: 'Completed, done, cancelled, and superseded tasks with upcoming start dates (excluded)',
      tasks: [
        { id: 'c-1', title: 'Completed', status: 'completed', startDate: '2026-12-06' },
        { id: 'c-2', title: 'Done', status: 'done', startDate: '2026-12-07' },
        { id: 'c-3', title: 'Cancelled', status: 'cancelled', startDate: '2026-12-07' },
        { id: 'c-4', title: 'Superseded', status: 'pending', startDate: '2026-12-07', resolution: { outcome: 'superseded' } },
      ],
      expectedStartingSoon: 0,
    },
    {
      name: 'Task starting exactly at the 3-day window boundary (inclusive) vs 1 day after (excluded)',
      tasks: [
        { id: 'b-in', title: 'Boundary In', status: 'pending', startDate: '2026-12-09' },
        { id: 'b-out', title: 'Boundary Out', status: 'pending', startDate: '2026-12-10' },
      ],
      expectedStartingSoon: 1,
    },
  ];

  for (const c of cases) {
    const metrics = computeExecutionMetrics(c.tasks, nowMs);
    const risk = evaluateProjectTasksRisk(c.tasks, [], { nowMs });
    assert.equal(metrics.startingSoonTasks, c.expectedStartingSoon, `${c.name}: computeExecutionMetrics mismatch`);
    assert.equal(risk.metrics.startingSoonTasksCount, metrics.startingSoonTasks, `${c.name}: risk vs metrics mismatch`);
  }

  // Combined mix assertion
  const mixed = cases.flatMap((c) => c.tasks);
  const mixedMetrics = computeExecutionMetrics(mixed, nowMs);
  const mixedRisk = evaluateProjectTasksRisk(mixed, [], { nowMs });
  assert.equal(mixedMetrics.startingSoonTasks, 3);
  assert.equal(mixedRisk.metrics.startingSoonTasksCount, 3);
});
