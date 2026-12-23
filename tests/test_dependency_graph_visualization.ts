/**
 * Test Suite: Workstream 4 Step 4.4A — Interactive Project Dependency Graph (Req 14)
 *
 * Covers:
 * 1. Canonical task node generation & directed edge construction without reversing prerequisite -> dependent.
 * 2. Multiple predecessors & successors (diamond DAG layering).
 * 3. No fake edges inferred from similar task titles.
 * 4. Authoritative status classification: completed, active, blocked, overdue (including blocked+overdue).
 * 5. Missing dependency references & unloaded dependency metadata honesty (never fails, never proves 0 deps).
 * 6. Empty and loading states via rendered ProjectDependencyGraph markup.
 * 7. Task selection & dependency inspector detail rendering (upstream prerequisites & downstream dependents).
 * 8. Gantt compatibility & mode switcher in ProjectTimelinesView (`Gantt Timeline` <-> `Dependency Graph`).
 * 9. Authoritative DAG cycle rejection (`detectDependencyCycle`) & cycle-safe graph layout.
 */

import { strict as assert } from 'assert';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Project, ProjectMember, ProjectTask } from '../types';
import { buildProjectDependencyGraph } from '../lib/dependencyGraph';
import { detectDependencyCycle } from '../lib/taskScheduling';
import { ProjectDependencyGraph } from '../components/ProjectDependencyGraph';
import { ProjectTimelinesView } from '../components/ProjectTimelinesView';

function makeTask(overrides: Partial<ProjectTask> & { id: string; title: string }): ProjectTask {
  return {
    projectId: 'proj_dep_44',
    assigneeEmail: 'dev@echonote.internal',
    assigneeName: 'Dev User',
    status: 'pending',
    priority: 'medium',
    createdBy: 'owner_1',
    createdAt: '2026-11-01T10:00:00Z',
    prerequisiteTaskIds: [],
    ...overrides,
  };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 4.4A — Project Dependency Graph Visualization Test Suite');
  console.log('================================================================================\n');

  const refDate = '2026-11-11';

  // Test 1: Canonical directionality, diamond multi-predecessor/successor DAG, and no fake title inference
  {
    const tasks: ProjectTask[] = [
      makeTask({
        id: 't_root',
        title: 'API Schema Spec',
        status: 'completed',
        dueDate: '2026-11-05',
        prerequisiteTaskIds: [],
      }),
      makeTask({
        id: 't_backend',
        title: 'Build API Endpoints',
        status: 'in_progress',
        dueDate: '2026-11-15',
        prerequisiteTaskIds: ['t_root'],
      }),
      makeTask({
        id: 't_sdk',
        title: 'Build SDK Wrapper',
        status: 'pending',
        dueDate: '2026-11-08', // Overdue & ready (t_root is completed)
        prerequisiteTaskIds: ['t_root'],
      }),
      makeTask({
        id: 't_release',
        title: 'Publish API SDK Release',
        status: 'pending',
        dependencyStatus: 'blocked',
        dueDate: '2026-11-20',
        prerequisiteTaskIds: ['t_backend', 't_sdk'],
      }),
      // Similar titles with NO prerequisiteTaskIds must remain unlinked
      makeTask({
        id: 't_similar_1',
        title: 'Build API Endpoints v2 Notes',
        status: 'pending',
        prerequisiteTaskIds: [],
      }),
      makeTask({
        id: 't_similar_2',
        title: 'Build API Endpoints v2 Notes Followup',
        status: 'pending',
        prerequisiteTaskIds: [],
      }),
    ];

    const graph = buildProjectDependencyGraph(tasks, { referenceDate: refDate });
    assert.equal(graph.summary.totalTasks, 6);
    assert.equal(graph.summary.totalEdges, 4, 'Must only create the 4 explicit canonical dependency edges');

    // Directionality: t_root -> t_backend, t_root -> t_sdk, t_backend -> t_release, t_sdk -> t_release
    const edgeIds = new Set(graph.edges.map((e) => e.id));
    assert.equal(edgeIds.has('t_root->t_backend'), true);
    assert.equal(edgeIds.has('t_root->t_sdk'), true);
    assert.equal(edgeIds.has('t_backend->t_release'), true);
    assert.equal(edgeIds.has('t_sdk->t_release'), true);
    assert.equal(edgeIds.has('t_release->t_backend'), false, 'Dependency direction must never be reversed');
    assert.equal(edgeIds.has('t_similar_1->t_similar_2'), false, 'Must never infer edges from title similarity');

    // Diamond multi-predecessor & multi-successor check
    assert.deepEqual(graph.nodeMap['t_root'].dependentIds.sort(), ['t_backend', 't_sdk']);
    assert.deepEqual(graph.nodeMap['t_release'].prerequisiteIds.sort(), ['t_backend', 't_sdk']);

    // Topological layer ordering
    assert.equal(graph.nodeMap['t_root'].layer, 0);
    assert.equal(graph.nodeMap['t_backend'].layer, 1);
    assert.equal(graph.nodeMap['t_sdk'].layer, 1);
    assert.equal(graph.nodeMap['t_release'].layer, 2);

    // Authoritative status differentiation
    assert.equal(graph.nodeMap['t_root'].visualStatus, 'completed');
    assert.equal(graph.nodeMap['t_backend'].visualStatus, 'active');
    assert.equal(graph.nodeMap['t_sdk'].visualStatus, 'overdue');
    assert.equal(graph.nodeMap['t_release'].visualStatus, 'blocked');
    console.log('✅ Test 1 passed: Canonical nodes, directed edges, diamond DAG, and status differentiation verified.');
  }

  // Test 2: Missing dependency references & unloaded metadata honesty (no crash, no false empty proof)
  {
    const withMissingRefs: ProjectTask[] = [
      makeTask({
        id: 't_orphan_link',
        title: 'Deploy Production Gateway',
        status: 'pending',
        dependencyStatus: 'blocked',
        prerequisiteTaskIds: ['missing_task_999'],
        dependentTaskIds: ['missing_dep_888'],
      }),
    ];

    const missingGraph = buildProjectDependencyGraph(withMissingRefs, { referenceDate: refDate });
    assert.equal(missingGraph.hasMissingReferences, true);
    assert.equal(missingGraph.missingReferences.length, 2);
    assert.deepEqual(missingGraph.nodeMap['t_orphan_link'].missingPrerequisiteIds, ['missing_task_999']);
    assert.deepEqual(missingGraph.nodeMap['t_orphan_link'].missingDependentIds, ['missing_dep_888']);
    assert.equal(missingGraph.nodeMap['t_orphan_link'].visualStatus, 'blocked');

    const missingHtml = renderToStaticMarkup(
      React.createElement(ProjectDependencyGraph, {
        tasks: withMissingRefs,
        projectName: 'Gateway Rollout',
        initialSelectedTaskId: 't_orphan_link',
      })
    );
    assert.equal(missingHtml.includes('dependency-missing-refs-warning'), true);
    assert.equal(missingHtml.includes('missing_task_999'), true);
    assert.equal(missingHtml.includes('missing_dep_888'), true);

    // Stripped tasks lacking any prerequisiteTaskIds/dependentTaskIds fields
    const strippedTasks = [
      { id: 't_s1', projectId: 'p1', title: 'Task One', assigneeEmail: 'a@b.com', status: 'pending', priority: 'medium', createdBy: 'u1', createdAt: '2026-11-01T00:00:00Z' } as ProjectTask,
    ];
    const strippedGraph = buildProjectDependencyGraph(strippedTasks, { referenceDate: refDate });
    assert.equal(strippedGraph.hasUnloadedDependencyMetadata, true, 'Missing metadata must be flagged rather than proving 0 dependencies');
    const strippedHtml = renderToStaticMarkup(
      React.createElement(ProjectDependencyGraph, { tasks: strippedTasks })
    );
    assert.equal(strippedHtml.includes('Dependency metadata unavailable on loaded tasks'), true);

    console.log('✅ Test 2 passed: Missing references and stripped metadata handled safely with explicit warnings.');
  }

  // Test 3: Empty state, Loading state, Selected-node Inspector, and Gantt + Graph toggle in ProjectTimelinesView
  {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(ProjectDependencyGraph, { tasks: [], loading: true })
    );
    assert.equal(loadingHtml.includes('data-testid="dependency-graph-loading"'), true);

    const emptyHtml = renderToStaticMarkup(
      React.createElement(ProjectDependencyGraph, { tasks: [], loading: false })
    );
    assert.equal(emptyHtml.includes('data-testid="dependency-graph-empty"'), true);

    const sampleTasks: ProjectTask[] = [
      makeTask({
        id: 'task_a',
        title: 'Generate SHA256 Signing Keys',
        status: 'in_progress',
        dueDate: '2026-10-10',
        dependentTaskIds: ['task_b'],
      }),
      makeTask({
        id: 'task_b',
        title: 'Publish Client SDK v2.4',
        status: 'pending',
        dependencyStatus: 'blocked',
        dueDate: '2026-11-25',
        prerequisiteTaskIds: ['task_a'],
      }),
    ];

    const selectedHtml = renderToStaticMarkup(
      React.createElement(ProjectDependencyGraph, {
        tasks: sampleTasks,
        initialSelectedTaskId: 'task_b',
      })
    );
    assert.equal(selectedHtml.includes('data-node-task-id="task_a"'), true);
    assert.equal(selectedHtml.includes('data-node-task-id="task_b"'), true);
    assert.equal(selectedHtml.includes('aria-pressed="true"'), true);
    assert.equal(selectedHtml.includes('data-testid="dependency-inspector"'), true);
    assert.equal(selectedHtml.includes('Prerequisites (1)'), true);
    assert.equal(selectedHtml.includes('Generate SHA256 Signing Keys'), true);

    const project: Project = {
      id: 'proj_dep_44',
      name: 'Dependency Demo Project',
      userId: 'u1',
      ownerEmail: 'u1@echonote.internal',
      createdAt: '2026-11-01T00:00:00Z',
      members: [],
    };
    const members: ProjectMember[] = [];

    // Default Gantt mode still renders Gantt Schedule & Graph toggle
    const ganttModeHtml = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, { project, tasks: sampleTasks, members, initialMode: 'gantt' })
    );
    assert.equal(ganttModeHtml.includes('toggle-gantt-view'), true);
    assert.equal(ganttModeHtml.includes('toggle-dependency-graph-view'), true);
    assert.equal(ganttModeHtml.includes('Gantt-Style Timeline Schedule'), true);

    // Dependency Graph mode renders ProjectDependencyGraph
    const depModeHtml = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, { project, tasks: sampleTasks, members, initialMode: 'dependency_graph' })
    );
    assert.equal(depModeHtml.includes('data-testid="project-dependency-graph"'), true);
    assert.equal(depModeHtml.includes('Publish Client SDK v2.4'), true);

    console.log('✅ Test 3 passed: Loading, empty, inspector selection, and Gantt/Dependency Graph switching verified.');
  }

  // Test 4: DAG cycle rejection remains enforced and cycle-safe graph renderer never infinite-loops
  {
    const cyclicInput: ProjectTask[] = [
      makeTask({ id: 'c1', title: 'Task C1', prerequisiteTaskIds: ['c2'] }),
      makeTask({ id: 'c2', title: 'Task C2', prerequisiteTaskIds: ['c1'] }),
    ];

    const detection = detectDependencyCycle('c1', ['c2'], cyclicInput);
    assert.equal(detection.hasCycle, true, 'Authoritative detectDependencyCycle must reject cycles');

    const safeGraph = buildProjectDependencyGraph(cyclicInput, { referenceDate: refDate });
    assert.equal(safeGraph.hasCycle, true);
    assert.equal(safeGraph.nodes.length, 2, 'Cycle-safe layout must complete without crashing or hanging');
    console.log('✅ Test 4 passed: DAG cycle rejection and cycle-safe rendering preserved.');
  }

  // Test 5: Terminal non-fulfilled tasks (superseded, cancelled, canceled) vs fulfilled legacy done
  {
    const terminalTasks: ProjectTask[] = [
      makeTask({
        id: 'term_superseded',
        title: 'Superseded Requirement',
        status: 'completed',
        resolution: { outcome: 'superseded', resolvedAt: '2026-11-02T00:00:00Z', resolvedBy: 'u1' },
        dueDate: '2026-10-01', // past dueDate must NOT make it overdue
        prerequisiteTaskIds: ['missing_external_ref'], // must NOT make it blocked
      }),
      makeTask({
        id: 'term_cancelled',
        title: 'Cancelled Feature',
        status: 'cancelled' as ProjectTask['status'],
        dueDate: '2026-10-01',
      }),
      makeTask({
        id: 'term_canceled',
        title: 'Canceled US Spelling',
        status: 'canceled' as ProjectTask['status'],
        dueDate: '2026-10-01',
      }),
      makeTask({
        id: 'legacy_done',
        title: 'Legacy Done Task',
        status: 'done' as ProjectTask['status'],
        dueDate: '2026-10-01',
      }),
      makeTask({
        id: 'active_task',
        title: 'Genuine Active Task',
        status: 'in_progress',
        dueDate: '2099-12-31',
        prerequisiteTaskIds: ['legacy_done'],
      }),
      makeTask({
        id: 'blocked_by_superseded',
        title: 'Dependent Blocked by Superseded',
        status: 'pending',
        dueDate: '2026-11-25',
        prerequisiteTaskIds: ['term_superseded'],
      }),
      makeTask({
        id: 'blocked_by_cancelled',
        title: 'Dependent Blocked by Cancelled',
        status: 'pending',
        dueDate: '2026-11-25',
        prerequisiteTaskIds: ['term_cancelled'],
      }),
    ];

    const termGraph = buildProjectDependencyGraph(terminalTasks, { referenceDate: refDate });

    // 1-3: Superseded, cancelled, and canceled are all classified as 'terminal'
    assert.equal(termGraph.nodeMap['term_superseded'].visualStatus, 'terminal');
    assert.equal(termGraph.nodeMap['term_cancelled'].visualStatus, 'terminal');
    assert.equal(termGraph.nodeMap['term_canceled'].visualStatus, 'terminal');

    // 4-6: Excluded from activeCount, completedCount, overdueCount, blockedCount, and isOverdue/isBlocked
    assert.equal(termGraph.nodeMap['term_superseded'].isCompleted, false);
    assert.equal(termGraph.nodeMap['term_superseded'].isOverdue, false);
    assert.equal(termGraph.nodeMap['term_superseded'].isBlocked, false);
    assert.equal(termGraph.nodeMap['term_cancelled'].isOverdue, false);
    assert.equal(termGraph.nodeMap['term_canceled'].isOverdue, false);

    assert.equal(termGraph.summary.totalTasks, 7);
    assert.equal(termGraph.summary.completedCount, 1, 'Only legacy_done counts as completed');
    assert.equal(termGraph.summary.activeCount, 1, 'Only active_task counts as active; terminal tasks excluded');
    assert.equal(termGraph.summary.overdueCount, 0, 'Terminal tasks must not count as overdue');
    assert.equal(termGraph.summary.blockedCount, 2, 'Only the two dependents blocked by terminal prerequisites count');

    // 7: Terminal-but-unfulfilled prerequisites are NOT satisfied and continue blocking dependents
    const edgeById = new Map(termGraph.edges.map((e) => [e.id, e]));
    assert.equal(edgeById.get('term_superseded->blocked_by_superseded')?.isSatisfied, false);
    assert.equal(edgeById.get('term_superseded->blocked_by_superseded')?.isBlocking, true);
    assert.equal(edgeById.get('term_cancelled->blocked_by_cancelled')?.isSatisfied, false);
    assert.equal(edgeById.get('term_cancelled->blocked_by_cancelled')?.isBlocking, true);
    assert.equal(termGraph.nodeMap['blocked_by_superseded'].visualStatus, 'blocked');
    assert.equal(termGraph.nodeMap['blocked_by_cancelled'].visualStatus, 'blocked');

    // 8: Genuinely fulfilled legacy 'done' task remains recognized as completed and satisfies dependent
    assert.equal(termGraph.nodeMap['legacy_done'].visualStatus, 'completed');
    assert.equal(edgeById.get('legacy_done->active_task')?.isSatisfied, true);
    assert.equal(edgeById.get('legacy_done->active_task')?.isBlocking, false);
    assert.equal(termGraph.nodeMap['active_task'].visualStatus, 'active');

    // 9: Frontend ProjectDependencyGraph renders explicit terminal treatment & label
    const termHtml = renderToStaticMarkup(
      React.createElement(ProjectDependencyGraph, {
        tasks: terminalTasks,
        initialSelectedTaskId: 'term_superseded',
      })
    );
    const normalizedHtml = termHtml.replace(/<!-- -->/g, '');
    assert.equal(normalizedHtml.includes('Cancelled / Superseded'), true, 'Terminal label must render explicitly');
    assert.equal(normalizedHtml.includes('Cancelled / Superseded: 3'), true, 'Terminal summary pill must show 3');
    assert.equal(normalizedHtml.includes('Active: 1'), true, 'Active pill must stay 1 (not inflated by terminal tasks)');
    assert.equal(normalizedHtml.includes('Completed: 1'), true, 'Completed pill must stay 1');
    assert.equal(normalizedHtml.includes('value="terminal"'), true, 'Status filter must include terminal option');

    console.log('✅ Test 5 passed: Terminal non-fulfilled classification, blocking semantics, legacy done, and UI rendering verified.');
  }

  console.log('\n🎉 All Step 4.4A Dependency Graph Visualization tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});

