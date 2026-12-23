/**
 * Priority 3, Step 3.7, Fix Group 1: Task Scheduling Correctness
 * Focused regression tests for lib/taskScheduling.ts
 */

import assert from 'node:assert/strict';
import {
  parseCalendarDate,
  calculateDeadlinePropagation,
  isTerminalTaskForScheduling,
  isFulfilledTaskForScheduling,
  type SchedulableTask,
} from '../lib/taskScheduling.ts';
import {
  isFulfilledCompleted,
  isActiveTask,
  isTerminalResolution,
  isTerminalTask,
  computeExecutionMetrics,
  computeLocalExecutionTrackerMetrics,
} from '../lib/executionMetrics.ts';

function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.7 Fix Group 1 — Task Scheduling Correctness Tests');
  console.log('================================================================================\n');

  // 1. Strict calendar-date & ISO timestamp parsing
  {
    assert.deepEqual(parseCalendarDate('2026-10-20'), { year: 2026, month: 10, day: 20 });
    assert.deepEqual(parseCalendarDate(' 2026-01-05 '), { year: 2026, month: 1, day: 5 });

    // Valid ISO timestamps & boundary offsets
    assert.deepEqual(parseCalendarDate('2026-10-20T14:30:00.000Z'), { year: 2026, month: 10, day: 20 });
    assert.deepEqual(parseCalendarDate('2026-10-20T10:00:00+05:30'), { year: 2026, month: 10, day: 20 });
    assert.deepEqual(parseCalendarDate('2026-10-20T00:00:00+14:00'), { year: 2026, month: 10, day: 20 });
    assert.deepEqual(parseCalendarDate('2026-10-20T00:00:00-14:00'), { year: 2026, month: 10, day: 20 });
    assert.deepEqual(parseCalendarDate('2026-10-20T00:00:00+13:45'), { year: 2026, month: 10, day: 20 });
    assert.deepEqual(parseCalendarDate('2026-10-20T00:00:00-12:00'), { year: 2026, month: 10, day: 20 });

    // Out-of-range ISO offsets
    for (const badOffset of [
      '2026-10-20T00:00:00+14:01',
      '2026-10-20T00:00:00+14:30',
      '2026-10-20T00:00:00-15:00',
      '2026-10-20T00:00:00+23:59',
      '2026-10-20T00:00:00+99:00',
    ]) {
      assert.equal(parseCalendarDate(badOffset), null, `Expected null for invalid ISO offset "${badOffset}"`);
    }

    // Leap-year boundaries
    assert.deepEqual(parseCalendarDate('2024-02-29'), { year: 2024, month: 2, day: 29 });
    assert.deepEqual(parseCalendarDate('2000-02-29'), { year: 2000, month: 2, day: 29 });
    assert.equal(parseCalendarDate('2023-02-29'), null);
    assert.equal(parseCalendarDate('2100-02-29'), null);

    // Impossible month lengths
    assert.equal(parseCalendarDate('2026-04-31'), null);
    assert.equal(parseCalendarDate('2026-02-30'), null);
    assert.equal(parseCalendarDate('2026-13-01'), null);

    // Invalid suffixes, trailing garbage, malformed values
    for (const bad of [
      '2026-10-20garbage',
      '2026-10-20 extra',
      '2026-10-20/01',
      '2026-10-20T25:00:00Z',
      '2026-10-20T12:60:00Z',
      '2026-10-20T12:00:00abc',
      '2026-1-5',
      'not-a-date',
      '',
      null,
      undefined,
    ]) {
      assert.equal(parseCalendarDate(bad as any), null, `Expected null for malformed date "${bad}"`);
    }
    console.log('✅ Test 1 passed: Strict calendar-date, ISO timestamp, leap-year, and malformed suffix parsing verified.');
  }

  // 2. Target schedule validation (startDate > dueDate)
  {
    const tasks: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'Target', status: 'in_progress', startDate: '2026-11-05', dueDate: '2026-11-10' },
      { id: 't2', projectId: 'p1', title: 'Downstream', status: 'pending', startDate: '2026-11-10', dueDate: '2026-11-15', prerequisiteTaskIds: ['t1'] },
    ];

    // Explicit inverted proposed dates
    const inv1 = calculateDeadlinePropagation(tasks, 't1', { newStartDate: '2026-11-20', newDueDate: '2026-11-10' });
    assert.equal(inv1.hasConflicts, true);
    assert.equal(inv1.affectedTasks.length, 0);
    assert.ok(inv1.conflicts.some((c) => c.includes('later than dueDate')));

    // Proposed dueDate earlier than existing startDate
    const inv2 = calculateDeadlinePropagation(tasks, 't1', { newDueDate: '2026-11-01' });
    assert.equal(inv2.hasConflicts, true);
    assert.equal(inv2.affectedTasks.length, 0);
    console.log('✅ Test 2 passed: Inverted target schedules (startDate > dueDate) rejected with conflict.');
  }

  // 3. Start-date-only changes preserve duration & propagate downstream
  {
    const tasks: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'Target', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-06' }, // 5-day duration
      { id: 't2', projectId: 'p1', title: 'Downstream', status: 'pending', startDate: '2026-11-06', dueDate: '2026-11-10', prerequisiteTaskIds: ['t1'] }, // 4-day duration
    ];

    const res = calculateDeadlinePropagation(tasks, 't1', { newStartDate: '2026-11-04' });
    assert.equal(res.hasConflicts, false);
    const t1 = res.affectedTasks.find((a) => a.taskId === 't1')!;
    const t2 = res.affectedTasks.find((a) => a.taskId === 't2')!;
    assert.equal(t1.proposedStartDate, '2026-11-04');
    assert.equal(t1.proposedDueDate, '2026-11-09'); // 5-day duration preserved
    assert.equal(t2.proposedStartDate, '2026-11-09');
    assert.equal(t2.proposedDueDate, '2026-11-13'); // 4-day duration preserved
    console.log('✅ Test 3 passed: Start-date-only update preserves target and downstream durations.');
  }

  // 4. Existing negative task duration detected on target and downstream tasks
  {
    const targetNeg: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'Broken Target', status: 'pending', startDate: '2026-11-15', dueDate: '2026-11-10' },
      { id: 't2', projectId: 'p1', title: 'Child', status: 'pending', startDate: '2026-11-15', dueDate: '2026-11-20', prerequisiteTaskIds: ['t1'] },
    ];
    const rTargetNeg = calculateDeadlinePropagation(targetNeg, 't1', { newStartDate: '2026-11-16' });
    assert.equal(rTargetNeg.hasConflicts, true);
    assert.equal(rTargetNeg.affectedTasks.length, 0);
    assert.ok(rTargetNeg.unresolvedTasks.some((u) => u.taskId === 't1' && u.reason.includes('negative duration')));

    const downstreamNeg: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'Valid Target', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
      { id: 't2', projectId: 'p1', title: 'Broken Downstream', status: 'pending', startDate: '2026-11-12', dueDate: '2026-11-08', prerequisiteTaskIds: ['t1'] },
      { id: 't3', projectId: 'p1', title: 'Valid Downstream', status: 'pending', startDate: '2026-11-05', dueDate: '2026-11-09', prerequisiteTaskIds: ['t1'] },
    ];
    const rDownNeg = calculateDeadlinePropagation(downstreamNeg, 't1', { newDueDate: '2026-11-15' });
    assert.equal(rDownNeg.hasConflicts, true);
    assert.equal(rDownNeg.affectedTasks.length, 0, 'Fail closed: no partial affectedTasks when any downstream task conflicts');
    assert.ok(rDownNeg.unresolvedTasks.some((u) => u.taskId === 't2' && u.reason.includes('negative duration')));
    console.log('✅ Test 4 passed: Existing negative durations fail closed without silent repair or partial schedules.');
  }

  // 5. Terminal target tasks rejected & terminal downstream tasks preserve non-completed semantics
  {
    for (const terminalSpec of [
      { label: 'completed', status: 'completed', expectFulfilled: true },
      { label: 'done', status: 'done', expectFulfilled: true },
      { label: 'cancelled', status: 'cancelled', expectFulfilled: false },
      { label: 'canceled', status: 'canceled', expectFulfilled: false },
      { label: 'superseded resolution', status: 'pending', resolution: { outcome: 'superseded' }, expectFulfilled: false },
      { label: 'cancelled resolution', status: 'in_progress', resolution: { outcome: 'cancelled' }, expectFulfilled: false },
    ]) {
      assert.equal(isTerminalTaskForScheduling(terminalSpec as any), true);

      // 5a. Terminal target must fail closed with conflict and no downstream propagation
      const targetTermTasks: SchedulableTask[] = [
        {
          id: 't1',
          projectId: 'p1',
          title: `Terminal Target (${terminalSpec.label})`,
          status: terminalSpec.status,
          resolution: (terminalSpec as any).resolution,
          startDate: '2026-11-01',
          dueDate: '2026-11-05',
        },
        { id: 't2', projectId: 'p1', title: 'Downstream', status: 'pending', startDate: '2026-11-05', dueDate: '2026-11-08', prerequisiteTaskIds: ['t1'] },
      ];
      const termTargetRes = calculateDeadlinePropagation(targetTermTasks, 't1', { newDueDate: '2026-11-12' });
      assert.equal(termTargetRes.hasConflicts, true, `Terminal target (${terminalSpec.label}) must conflict`);
      assert.equal(termTargetRes.affectedTasks.length, 0, 'Terminal target must not produce affectedTasks');

      // 5b. Terminal downstream remains unshifted; isCompleted is true ONLY for fulfilled statuses
      const tasks: SchedulableTask[] = [
        { id: 't1', projectId: 'p1', title: 'Prereq', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
        {
          id: 't2',
          projectId: 'p1',
          title: `Terminal (${terminalSpec.label})`,
          status: terminalSpec.status,
          resolution: (terminalSpec as any).resolution,
          startDate: '2026-11-05',
          dueDate: '2026-11-08',
          prerequisiteTaskIds: ['t1'],
        },
      ];
      const res = calculateDeadlinePropagation(tasks, 't1', { newDueDate: '2026-11-12' });
      assert.equal(res.hasConflicts, false);
      assert.equal(res.hasWarnings, true);
      const t2 = res.affectedTasks.find((a) => a.taskId === 't2')!;
      assert.equal(t2.isCompleted, terminalSpec.expectFulfilled);
      assert.equal(t2.isTerminal, true);
      assert.equal(t2.proposedStartDate, '2026-11-05');
      assert.equal(t2.proposedDueDate, '2026-11-08');
      assert.equal(t2.shiftDays, 0);
      assert.ok(res.affectedCompletedTasks.some((c) => c.taskId === 't2'));
    }
    console.log('✅ Test 5 passed: Terminal targets rejected and terminal downstream tasks preserve accurate completion semantics.');
  }

  // 5c. Malformed stored dates (target & downstream) and terminal downstream with invalid stored dates
  {
    const badTargetStart: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'Bad Start', status: 'pending', startDate: '2026-11-01garbage', dueDate: '2026-11-10' },
    ];
    const r1 = calculateDeadlinePropagation(badTargetStart, 't1', { newDueDate: '2026-11-12' });
    assert.equal(r1.hasConflicts, true);
    assert.equal(r1.affectedTasks.length, 0);
    assert.ok(r1.unresolvedTasks.some((u) => u.taskId === 't1' && u.reason.includes('malformed')));

    const badTargetDue: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'Bad Due', status: 'pending', startDate: '2026-11-01', dueDate: '2026-02-30' },
    ];
    const r2 = calculateDeadlinePropagation(badTargetDue, 't1', { newStartDate: '2026-11-02' });
    assert.equal(r2.hasConflicts, true);
    assert.equal(r2.affectedTasks.length, 0);
    assert.ok(r2.unresolvedTasks.some((u) => u.taskId === 't1' && u.reason.includes('malformed')));

    const badDownstreamStart: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'OK', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
      { id: 't2', projectId: 'p1', title: 'Bad Down Start', status: 'pending', startDate: 'not-a-date', dueDate: '2026-11-10', prerequisiteTaskIds: ['t1'] },
    ];
    const r3 = calculateDeadlinePropagation(badDownstreamStart, 't1', { newDueDate: '2026-11-08' });
    assert.equal(r3.hasConflicts, true);
    assert.equal(r3.affectedTasks.length, 0);
    assert.ok(r3.unresolvedTasks.some((u) => u.taskId === 't2' && u.reason.includes('malformed')));

    const badDownstreamDue: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'OK', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
      { id: 't2', projectId: 'p1', title: 'Bad Down Due', status: 'pending', startDate: '2026-11-05', dueDate: '2026-04-31', prerequisiteTaskIds: ['t1'] },
    ];
    const r4 = calculateDeadlinePropagation(badDownstreamDue, 't1', { newDueDate: '2026-11-08' });
    assert.equal(r4.hasConflicts, true);
    assert.equal(r4.affectedTasks.length, 0);
    assert.ok(r4.unresolvedTasks.some((u) => u.taskId === 't2' && u.reason.includes('malformed')));

    // Terminal downstream with negative duration or malformed date must still surface conflict
    const termDownNeg: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'OK', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
      { id: 't2', projectId: 'p1', title: 'Completed Neg', status: 'completed', startDate: '2026-11-10', dueDate: '2026-11-06', prerequisiteTaskIds: ['t1'] },
    ];
    const r5 = calculateDeadlinePropagation(termDownNeg, 't1', { newDueDate: '2026-11-08' });
    assert.equal(r5.hasConflicts, true);
    assert.equal(r5.affectedTasks.length, 0);

    const termDownMalformed: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'OK', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
      { id: 't2', projectId: 'p1', title: 'Completed Malformed', status: 'completed', startDate: '2026-11-05', dueDate: '2026-11-08bad', prerequisiteTaskIds: ['t1'] },
    ];
    const r6 = calculateDeadlinePropagation(termDownMalformed, 't1', { newDueDate: '2026-11-08' });
    assert.equal(r6.hasConflicts, true);
    assert.equal(r6.affectedTasks.length, 0);
    console.log('✅ Test 5c passed: Malformed stored dates and invalid terminal downstream schedules fail closed.');
  }

  // 6. Normal valid propagation remains unchanged
  {
    const tasks: SchedulableTask[] = [
      { id: 't1', projectId: 'p1', title: 'A', status: 'in_progress', startDate: '2026-11-01', dueDate: '2026-11-05' },
      { id: 't2', projectId: 'p1', title: 'B', status: 'pending', startDate: '2026-11-05', dueDate: '2026-11-10', prerequisiteTaskIds: ['t1'] },
      { id: 't3', projectId: 'p1', title: 'C', status: 'pending', startDate: '2026-11-20', dueDate: '2026-11-25', prerequisiteTaskIds: ['t1'] },
    ];
    const res = calculateDeadlinePropagation(tasks, 't1', { newDueDate: '2026-11-08' });
    assert.equal(res.hasConflicts, false);
    const t2 = res.affectedTasks.find((a) => a.taskId === 't2')!;
    assert.equal(t2.proposedStartDate, '2026-11-08');
    assert.equal(t2.proposedDueDate, '2026-11-13');
    // t3 starts 2026-11-20 which is already after 2026-11-08, so unaffected
    assert.equal(res.affectedTasks.find((a) => a.taskId === 't3'), undefined);
    console.log('✅ Test 6 passed: Normal valid propagation unchanged.');
  }

  console.log('\n================================================================================');
  console.log('ALL STEP 3.7 FIX GROUP 1 SCHEDULING CORRECTNESS TESTS PASSED!');
  console.log('================================================================================');
}

// 7. Cross-module completion-semantics consistency (taskScheduling.ts <-> executionMetrics.ts)
{
  const cases = [
    { label: 'completed', task: { status: 'completed' }, fulfilled: true, active: false, terminalNonFulfilled: false },
    { label: 'done', task: { status: 'done' }, fulfilled: true, active: false, terminalNonFulfilled: false },
    { label: 'cancelled', task: { status: 'cancelled' }, fulfilled: false, active: false, terminalNonFulfilled: true },
    { label: 'canceled', task: { status: 'canceled' }, fulfilled: false, active: false, terminalNonFulfilled: true },
    { label: 'superseded resolution', task: { status: 'pending', resolution: { outcome: 'superseded' } }, fulfilled: false, active: false, terminalNonFulfilled: true },
    { label: 'cancelled resolution', task: { status: 'completed', resolution: { outcome: 'cancelled' } }, fulfilled: false, active: false, terminalNonFulfilled: true },
    { label: 'resolved outcome -> completed', task: { status: 'completed', resolution: { outcome: 'resolved' } }, fulfilled: true, active: false, terminalNonFulfilled: false },
    { label: 'pending active', task: { status: 'pending' }, fulfilled: false, active: true, terminalNonFulfilled: false },
    { label: 'in_progress active', task: { status: 'in_progress' }, fulfilled: false, active: true, terminalNonFulfilled: false },
  ];

  for (const c of cases) {
    assert.equal(isFulfilledCompleted(c.task), c.fulfilled, `${c.label}: isFulfilledCompleted`);
    assert.equal(isFulfilledTaskForScheduling(c.task), c.fulfilled, `${c.label}: isFulfilledTaskForScheduling`);
    assert.equal(isActiveTask(c.task), c.active, `${c.label}: isActiveTask`);
    assert.equal(isTerminalResolution(c.task), c.terminalNonFulfilled, `${c.label}: isTerminalResolution`);
    assert.equal(isTerminalTask(c.task), !c.active, `${c.label}: isTerminalTask`);
    assert.equal(isTerminalTaskForScheduling(c.task), !c.active, `${c.label}: isTerminalTaskForScheduling`);
  }

  const summary = computeExecutionMetrics(cases.map((c) => c.task));
  assert.equal(summary.fulfilledCompletedTasks, 3, 'completed + done + resolved->completed = 3 fulfilled');
  assert.equal(summary.activeTasks, 2, 'pending + in_progress = 2 active');
  assert.equal(summary.supersededOrCancelledTasks, 4, 'cancelled + canceled + superseded res + cancelled res = 4');
  assert.equal(summary.activeOrFulfilledTasks, 5);
  assert.equal(summary.completionRate, 60);

  const localSummary = computeLocalExecutionTrackerMetrics({
    tasks: [
      { status: 'done' },
      { status: 'completed' },
      { status: 'cancelled' },
      { status: 'pending' },
    ],
  });
  assert.equal(localSummary.fulfilledCompletedTasks, 2);
  assert.equal(localSummary.activeTasks, 1);
  assert.equal(localSummary.supersededOrCancelledTasks, 1);

  // Case-insensitive pending / in_progress classification + terminal exclusion
  const caseSummary = computeExecutionMetrics([
    { status: 'PENDING' },
    { status: 'Pending' },
    { status: 'IN_PROGRESS' },
    { status: 'In_Progress' },
    { status: 'PENDING', resolution: { outcome: 'superseded' } },
    { status: 'In_Progress', resolution: { outcome: 'cancelled' } },
    { status: 'DONE' },
  ]);
  assert.equal(caseSummary.pendingTasks, 2, 'PENDING + Pending = 2 (excluding superseded)');
  assert.equal(caseSummary.inProgressTasks, 2, 'IN_PROGRESS + In_Progress = 2 (excluding cancelled)');
  assert.equal(caseSummary.activeTasks, 4, 'activeTasks must match pendingTasks + inProgressTasks');
  assert.equal(caseSummary.pendingTasks + caseSummary.inProgressTasks, caseSummary.activeTasks);
  assert.equal(caseSummary.fulfilledCompletedTasks, 1, 'DONE = 1 fulfilled');
  assert.equal(caseSummary.supersededOrCancelledTasks, 2, 'superseded + cancelled = 2');

  // Unknown / derived labels ('blocked', 'overdue', 'bogus', '', undefined) must NOT inflate activeTasks
  for (const unknownStatus of ['blocked', 'overdue', 'unknown_status', '', undefined]) {
    const t = { status: unknownStatus as any };
    assert.equal(isActiveTask(t), false, `Unknown/derived status "${String(unknownStatus)}" must not be active`);
    assert.equal(isFulfilledCompleted(t), false, `Unknown/derived status "${String(unknownStatus)}" must not be fulfilled`);
    assert.equal(isTerminalResolution(t), false, `Unknown/derived status "${String(unknownStatus)}" must not be terminal resolution`);
    assert.equal(isTerminalTask(t), false, `Unknown/derived status "${String(unknownStatus)}" must not be terminal`);
  }

  // Existing terminal statuses and resolutions must remain terminal
  for (const terminalCase of [
    { status: 'completed' },
    { status: 'done' },
    { status: 'cancelled' },
    { status: 'canceled' },
    { status: 'pending', resolution: { outcome: 'superseded' } },
    { status: 'in_progress', resolution: { outcome: 'cancelled' } },
  ]) {
    assert.equal(isTerminalTask(terminalCase), true, `Terminal case ${JSON.stringify(terminalCase)} must remain terminal`);
  }

  // Local ExecutionTracker normalization: recognized statuses, 'overdue' -> 'pending', and unknown/derived exclusion
  const localRefNow = new Date('2026-04-15T12:00:00Z');
  const localNormalizedSummary = computeLocalExecutionTrackerMetrics({
    tasks: [
      { status: 'completed' },
      { status: 'done' },
      { status: 'cancelled' },
      { status: 'canceled' },
      { status: 'pending' },
      { status: 'in_progress' },
      { status: 'in progress' },
      { status: 'overdue' },
      { status: 'blocked' },
      { status: 'unknown_status' },
      { status: '' },
      { status: undefined },
    ],
  }, localRefNow);
  assert.equal(localNormalizedSummary.totalTasks, 12);
  assert.equal(localNormalizedSummary.fulfilledCompletedTasks, 2, 'completed + done = 2');
  assert.equal(localNormalizedSummary.supersededOrCancelledTasks, 2, 'cancelled + canceled = 2');
  assert.equal(localNormalizedSummary.pendingTasks, 2, 'pending + overdue = 2 (unknowns excluded)');
  assert.equal(localNormalizedSummary.inProgressTasks, 2, 'in_progress + in progress = 2');
  assert.equal(localNormalizedSummary.activeTasks, 4, 'activeTasks = 2 pending + 2 in_progress');
  assert.equal(localNormalizedSummary.overdueTasks, 1, 'only explicit overdue task counted as overdue');
  assert.equal(localNormalizedSummary.activeOrFulfilledTasks, 6, '2 fulfilled + 4 active = 6');
  assert.equal(localNormalizedSummary.completionRate, 33, 'Math.round((2 / 6) * 100) = 33');

  const mixedWithUnknown = computeExecutionMetrics([
    { status: 'pending' },
    { status: 'in_progress' },
    { status: 'blocked' },
    { status: 'overdue' },
    { status: 'bogus' },
    { status: undefined },
    { status: 'completed' },
    { status: 'done' },
    { status: 'cancelled' },
    { status: 'canceled' },
    { status: 'pending', resolution: { outcome: 'superseded' } },
  ]);
  assert.equal(mixedWithUnknown.pendingTasks, 1);
  assert.equal(mixedWithUnknown.inProgressTasks, 1);
  assert.equal(mixedWithUnknown.activeTasks, 2);
  assert.equal(mixedWithUnknown.pendingTasks + mixedWithUnknown.inProgressTasks, mixedWithUnknown.activeTasks);
  assert.equal(mixedWithUnknown.fulfilledCompletedTasks, 2);
  assert.equal(mixedWithUnknown.supersededOrCancelledTasks, 3);
  console.log('✅ Test 7 passed: Cross-module completion semantics, case-insensitive active statuses, and unknown-status exclusion consistent.');
}

runTests();
