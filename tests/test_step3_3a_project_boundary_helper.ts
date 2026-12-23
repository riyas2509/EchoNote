/**
 * Priority 3, Step 3.3A: Shared Project Boundary Evaluation Helper Tests
 *
 * Tests `evaluateTaskProjectBoundary(task, project)` in `lib/projectScheduling.ts`.
 */

import assert from 'node:assert/strict';
import {
  evaluateTaskProjectBoundary,
  TaskBoundaryDateFields,
  ProjectBoundaryDateFields,
} from '../lib/projectScheduling.ts';

function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.3A — Shared Project Boundary Evaluation Helper Tests');
  console.log('================================================================================\n');

  const fullProject: ProjectBoundaryDateFields = {
    startDate: '2026-06-01',
    endDate: '2026-06-30',
  };

  // 1. Task starts before project start
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-05-25', dueDate: '2026-06-15' }, fullProject),
    'starts_before_project'
  );

  // 2. Task ends after project end
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-10', dueDate: '2026-07-05' }, fullProject),
    'ends_after_project'
  );

  // 3. Task violates both boundaries
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-05-20', dueDate: '2026-07-10' }, fullProject),
    'outside_both'
  );

  // 4. Task is within both boundaries
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-05', dueDate: '2026-06-25' }, fullProject),
    'within_bounds'
  );

  // 5. Project has only a start date
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-05-31', dueDate: '2026-12-31' }, { startDate: '2026-06-01' }),
    'starts_before_project'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-05', dueDate: '2026-12-31' }, { startDate: '2026-06-01', endDate: null }),
    'within_bounds'
  );

  // 6. Project has only an end date
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-01-01', dueDate: '2026-07-01' }, { endDate: '2026-06-30' }),
    'ends_after_project'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-01-01', dueDate: '2026-06-20' }, { startDate: '', endDate: '2026-06-30' }),
    'within_bounds'
  );

  // 7. Project has no dates
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-05', dueDate: '2026-06-10' }, {}),
    'no_project_bounds'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-05', dueDate: '2026-06-10' }, { startDate: null, endDate: '' }),
    'no_project_bounds'
  );

  // 8. Task has no dates
  assert.equal(
    evaluateTaskProjectBoundary({}, fullProject),
    'no_task_dates'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: null, dueDate: '' }, fullProject),
    'no_task_dates'
  );

  // 9. Task has only a start date
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-05-30' }, fullProject),
    'starts_before_project'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-15' }, fullProject),
    'within_bounds'
  );

  // 10. Task has only a due date
  assert.equal(
    evaluateTaskProjectBoundary({ dueDate: '2026-07-02' }, fullProject),
    'ends_after_project'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ dueDate: '2026-06-15' }, fullProject),
    'within_bounds'
  );

  // 11. Equal task/project boundary dates
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-01', dueDate: '2026-06-30' }, fullProject),
    'within_bounds'
  );

  // 12. Invalid dates handled safely and consistently with parseCalendarDate
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-02-30', dueDate: 'not-a-date' }, fullProject),
    'no_task_dates'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-06-05', dueDate: '2026-06-10' }, { startDate: '2025-02-29', endDate: 'bad' }),
    'no_project_bounds'
  );
  assert.equal(
    evaluateTaskProjectBoundary({ startDate: '2026-02-30', dueDate: '2026-07-05' }, fullProject),
    'ends_after_project'
  );

  // 13. Input objects remain unchanged (immutability)
  const taskInput: TaskBoundaryDateFields = { startDate: '2026-05-20', dueDate: '2026-07-10' };
  const projectInput: ProjectBoundaryDateFields = { startDate: '2026-06-01', endDate: '2026-06-30' };
  const taskSnapshot = JSON.stringify(taskInput);
  const projectSnapshot = JSON.stringify(projectInput);

  assert.equal(evaluateTaskProjectBoundary(taskInput, projectInput), 'outside_both');
  assert.equal(JSON.stringify(taskInput), taskSnapshot, 'Task input object must not be mutated');
  assert.equal(JSON.stringify(projectInput), projectSnapshot, 'Project input object must not be mutated');

  console.log('✅ All 13 Step 3.3A boundary evaluation scenarios passed!');
}

runTests();
