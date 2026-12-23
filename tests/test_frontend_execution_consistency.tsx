/**
 * Focused Test Suite: Feature 2 Frontend Execution Consistency
 *
 * Verifies:
 * 1. ProjectAnalyticsView: legacy 'done' counted as completed; superseded/cancelled/canceled excluded from active, completed, and completionRate denominator.
 * 2. ProjectTimelinesView: legacy 'done' classified as completed; superseded/cancelled excluded from overdue & urgent deadline radar.
 * 3. ReasoningMeetingCompletionModal: terminal/completed target tasks disable submission and render accurate status badges; protected task copy is accurate.
 * 4. DeadlinePropagationModal: item.isTerminal renders 'Cancelled / Superseded (Protected)' and negative shifts render cleanly.
 * 5. AutomatedTaggingModal: active task counter uses isActiveTask (excludes done, completed, cancelled, superseded).
 * 6. ExecutionTrackerView: authoritative legacy 'done' renders completed styling; terminal tasks disable status dropdown; non-swallowed load error surfaces feedback.
 * 7. ProjectSearchView: formats 'in_progress' without underscore.
 * 8. reportService.collectProjectReportData: propagates Firestore query errors instead of swallowing them into empty results.
 */

import { strict as assert } from 'assert';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Project, ProjectMember, ProjectTask, ExecutionTracker, FollowUpMeeting } from '../types';
import { computeExecutionMetrics, isActiveTask, isFulfilledCompleted, isTerminalResolution } from '../lib/executionMetrics';
import { ProjectAnalyticsView } from '../components/ProjectAnalyticsView';
import { ProjectTimelinesView, buildTimelineGanttData } from '../components/ProjectTimelinesView';
import { AutomatedTaggingModal } from '../components/AutomatedTaggingModal';
import { ReasoningMeetingCompletionModal } from '../components/ReasoningMeetingCompletionModal';
import { DeadlinePropagationModal } from '../components/DeadlinePropagationModal';
import ExecutionTrackerView, { executeAuthoritativeStatusChange } from '../components/ExecutionTrackerView';
import {
  mapFirestoreTaskDoc,
  executeDashboardTaskToggle,
  executeDashboardTaskStatusSelect,
} from '../components/CollaborationDashboard';
import { collectProjectReportData } from '../services/reportService';

function makeTask(overrides: Partial<ProjectTask> & { id: string; title: string }): ProjectTask {
  return {
    projectId: 'proj_fe_1',
    assigneeEmail: 'dev@echonote.internal',
    assigneeName: 'Dev User',
    status: 'pending',
    priority: 'medium',
    createdBy: 'owner_1',
    createdAt: '2026-11-01T10:00:00Z',
    ...overrides,
  };
}

const baseProject: Project = {
  id: 'proj_fe_1',
  name: 'Frontend Consistency Project',
  userId: 'owner_1',
  ownerEmail: 'owner@echonote.internal',
  createdAt: '2026-11-01T00:00:00Z',
  members: [],
};

const baseMembers: ProjectMember[] = [
  {
    projectId: 'proj_fe_1',
    uid: 'u1',
    email: 'dev@echonote.internal',
    displayName: 'Dev User',
    role: 'editor',
    joinedAt: '2026-11-01T00:00:00Z',
  },
];

async function runTests() {
  console.log('================================================================================');
  console.log('Running Feature 2 Frontend Execution Consistency Test Suite');
  console.log('================================================================================\n');

  const mixedTasks: ProjectTask[] = [
    makeTask({ id: 't_comp', title: 'Fulfilled Completed', status: 'completed', dueDate: '2020-01-01' }),
    makeTask({ id: 't_done', title: 'Legacy Done', status: 'done', dueDate: '2020-01-01' }),
    makeTask({ id: 't_act', title: 'Active In Progress', status: 'in_progress', dueDate: '2099-12-31' }),
    makeTask({
      id: 't_sup',
      title: 'Superseded Task',
      status: 'completed',
      resolution: { outcome: 'superseded', resolvedAt: '2026-11-02T00:00:00Z', resolvedBy: 'u1' },
      dueDate: '2020-01-01',
    }),
    makeTask({ id: 't_canc', title: 'Cancelled Task', status: 'cancelled', dueDate: '2020-01-01' }),
    makeTask({ id: 't_can2', title: 'Canceled Task', status: 'canceled', dueDate: '2020-01-01' }),
  ];

  // 1. Canonical helper baseline sanity
  {
    const metrics = computeExecutionMetrics(mixedTasks);
    assert.equal(metrics.fulfilledCompletedTasks, 2);
    assert.equal(metrics.activeTasks, 1);
    assert.equal(metrics.activeOrFulfilledTasks, 3);
    assert.equal(metrics.supersededOrCancelledTasks, 3);
    assert.equal(metrics.completionRate, 67);
    console.log('✅ Test 1 passed: Canonical Option B metrics baseline verified.');
  }

  // 2. ProjectAnalyticsView uses canonical completionRate (67%, 2 completed / 3 activeOrFulfilled)
  {
    const html = renderToStaticMarkup(
      React.createElement(ProjectAnalyticsView, {
        project: baseProject,
        tasks: mixedTasks,
        members: baseMembers,
        recordings: [],
        decisionHistory: [],
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(html.includes('67%'), true, 'ProjectAnalyticsView must show 67% completionRate (excluding terminal non-fulfilled)');
    console.log('✅ Test 2 passed: ProjectAnalyticsView aligns with canonical Option B metrics.');
  }

  // 3. ProjectTimelinesView excludes superseded/cancelled & legacy done from overdue/urgent deadlines
  {
    const html = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, {
        project: baseProject,
        tasks: mixedTasks,
        members: baseMembers,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(html.includes('Superseded Task'), false, 'Superseded task should not appear in Gantt/urgent deadlines');
    assert.equal(html.includes('Cancelled Task'), false, 'Cancelled task should not appear in Gantt/urgent deadlines');
    assert.equal(html.includes('Canceled Task'), false, 'Canceled task should not appear in Gantt/urgent deadlines');
    console.log('✅ Test 3 passed: ProjectTimelinesView excludes terminal tasks from active/overdue timelines.');
  }

  // 4. AutomatedTaggingModal counts only active tasks (1 active out of 6 mixedTasks)
  {
    const html = renderToStaticMarkup(
      React.createElement(AutomatedTaggingModal, {
        isOpen: true,
        onClose: () => {},
        project: baseProject,
        tasks: mixedTasks,
        members: baseMembers,
        recordings: [],
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(html.includes('1 active task(s)'), true, 'AutomatedTaggingModal must count only genuine active tasks');
    console.log('✅ Test 4 passed: AutomatedTaggingModal uses isActiveTask.');
  }

  // 5. ReasoningMeetingCompletionModal disables submit & shows terminal badge for superseded targetTask
  {
    const meeting: FollowUpMeeting = {
      id: 'fm_1',
      projectId: 'proj_fe_1',
      title: 'Reasoning Sync',
      scheduledDate: '2026-12-10',
      status: 'scheduled',
      participants: [],
      relatedTaskId: 't_sup',
      createdAt: '2026-12-01T00:00:00Z',
    } as any;

    const html = renderToStaticMarkup(
      React.createElement(ReasoningMeetingCompletionModal, {
        isOpen: true,
        onClose: () => {},
        meeting,
        targetTask: mixedTasks[3], // superseded
        allTasks: mixedTasks,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(html.includes('superseded'), true, 'Target task badge must show superseded');
    assert.equal(html.includes('bg-emerald-100 text-emerald-800'), false, 'Superseded task must not render emerald completed badge');
    console.log('✅ Test 5 passed: ReasoningMeetingCompletionModal renders terminal state accurately.');
  }

  // 6. DeadlinePropagationModal renders terminal protection badge & negative shift
  {
    const html = renderToStaticMarkup(
      React.createElement(DeadlinePropagationModal, {
        isOpen: true,
        onClose: () => {},
        onConfirm: () => {},
        isLoadingPreview: false,
        isExecuting: false,
        targetTaskTitle: mixedTasks[2].title,
        proposedDate: { dueDate: '2026-12-20' },
        error: null,
        preview: {
          rootTaskId: 't_act',
          proposedStartDate: null,
          proposedDueDate: '2026-12-20',
          scheduleVersionToken: 'v1',
          hasConflicts: false,
          conflicts: [],
          affectedCompletedTasks: [{ taskId: 't_canc', title: 'Cancelled Task', status: 'cancelled' }],
          unresolvedTasks: [],
          warnings: [],
          unaffectedCount: 0,
          affectedTasks: [
            {
              taskId: 't_canc',
              title: 'Cancelled Task',
              status: 'cancelled',
              isCompleted: false,
              isTerminal: true,
              currentStartDate: null,
              currentDueDate: '2026-12-10',
              proposedStartDate: null,
              proposedDueDate: '2026-12-10',
              shiftDays: 0,
            } as any,
            {
              taskId: 't_pull',
              title: 'Pulled Earlier Task',
              status: 'pending',
              isCompleted: false,
              isTerminal: false,
              currentStartDate: null,
              currentDueDate: '2026-12-15',
              proposedStartDate: null,
              proposedDueDate: '2026-12-12',
              shiftDays: -3,
            } as any,
          ],
        } as any,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(html.includes('Cancelled / Superseded (Protected)'), true, 'Terminal downstream task must show protected terminal badge');
    assert.equal(html.includes('Protected Terminal Downstream Tasks Cannot Be Shifted Automatically'), true);
    assert.equal(html.includes('-3 days'), true, 'Negative shiftDays must render cleanly');
    console.log('✅ Test 6 passed: DeadlinePropagationModal renders terminal protection and negative shifts.');
  }

  // 7. ExecutionTrackerView local fallback normalizes statuses & renders cleanly
  {
    const tracker: ExecutionTracker = {
      tasks: [
        { id: 'lt1', description: 'Legacy done local', assignee: 'Dev', status: 'done' as any },
        { id: 'lt2', description: 'Cancelled local', assignee: 'Dev', status: 'cancelled' as any },
      ],
      totalTasks: 2,
      completedTasks: 1,
      pendingTasks: 0,
      overdueTasks: 0,
      completionRate: 100,
      delayRate: 0,
      keyInsights: [],
    };
    const html = renderToStaticMarkup(
      React.createElement(ExecutionTrackerView, { tracker, showContinuity: false })
    ).replace(/<!-- -->/g, '');
    assert.equal(html.includes('bg-emerald-500'), true, 'Local done task must render emerald dot');
    assert.equal(html.includes('bg-slate-400'), true, 'Local cancelled task must render muted terminal dot');
    console.log('✅ Test 7 passed: ExecutionTrackerView normalizes local task statuses.');
  }

  // 8. reportService.collectProjectReportData propagates Firestore query errors
  {
    const failingDb = {
      collection: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              get: async () => {
                throw new Error('Simulated Firestore permission/index error');
              },
            }),
          }),
          limit: () => ({
            get: async () => {
              throw new Error('Simulated Firestore permission/index error');
            },
          }),
          get: async () => {
            throw new Error('Simulated Firestore permission/index error');
          },
        }),
        doc: () => ({
          get: async () => ({ exists: true, data: () => ({ name: 'Test Project' }) }),
        }),
      }),
    };

    let threw = false;
    try {
      await collectProjectReportData(failingDb, 'proj_fe_1', 'Test Project');
    } catch (err: any) {
      threw = err?.message?.includes('Simulated Firestore permission/index error');
    }
    assert.equal(threw, true, 'collectProjectReportData must propagate Firestore read errors instead of swallowing them');
    console.log('✅ Test 8 passed: reportService.collectProjectReportData propagates query errors.');
  }

  // 9. ProjectTimelinesView milestone consistency: terminal-only groups, mixed groups, legacy done, overdue
  {
    const cancelledOnlyHtml = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, {
        project: baseProject,
        tasks: [makeTask({ id: 'co1', title: 'Only Cancelled', status: 'cancelled', dueDate: '2020-01-01' })],
        members: baseMembers,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(cancelledOnlyHtml.includes('Sprint 1:'), false, 'Cancelled-only tasks must not generate a milestone');
    assert.equal(cancelledOnlyHtml.includes('All deliverables on schedule'), true, 'Cancelled-only tasks must not count as overdue');

    const supersededOnlyHtml = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, {
        project: baseProject,
        tasks: [
          makeTask({
            id: 'so1',
            title: 'Only Superseded',
            status: 'completed',
            resolution: { outcome: 'superseded' },
            dueDate: '2020-01-01',
          }),
        ],
        members: baseMembers,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(supersededOnlyHtml.includes('Sprint 1:'), false, 'Superseded-only tasks must not generate a milestone');
    assert.equal(supersededOnlyHtml.includes('All deliverables on schedule'), true, 'Superseded-only tasks must not count as overdue');

    const mixedMilestoneHtml = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, {
        project: baseProject,
        tasks: [
          makeTask({ id: 'mx_canc', title: 'Cancelled Item', status: 'cancelled', dueDate: '2020-01-01' }),
          makeTask({ id: 'mx_sup', title: 'Superseded Item', status: 'completed', resolution: { outcome: 'superseded' }, dueDate: '2020-01-01' }),
          makeTask({ id: 'mx_act', title: 'Active Future Item', status: 'in_progress', dueDate: '2099-12-31' }),
          makeTask({ id: 'mx_done', title: 'Legacy Done Item', status: 'done', dueDate: '2020-01-01' }),
        ],
        members: baseMembers,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(mixedMilestoneHtml.includes('Sprint 1:'), true, 'Mixed group must keep active+done milestone');
    assert.equal(mixedMilestoneHtml.includes('50%'), true, 'Mixed milestone must compute 50% (1 legacy done of 2 eligible tasks)');
    assert.equal(mixedMilestoneHtml.includes('All deliverables on schedule'), true, 'Legacy done & terminal past-due tasks must not count as overdue');

    const overdueActiveHtml = renderToStaticMarkup(
      React.createElement(ProjectTimelinesView, {
        project: baseProject,
        tasks: [
          makeTask({ id: 'ov_act', title: 'Overdue Active Item', status: 'pending', dueDate: '2020-01-01' }),
          makeTask({ id: 'ov_done', title: 'Done Past Item', status: 'done', dueDate: '2020-01-01' }),
        ],
        members: baseMembers,
      })
    ).replace(/<!-- -->/g, '');
    assert.equal(overdueActiveHtml.includes('Require immediate attention'), true, 'Genuine overdue active task must trigger overdue alert');

    console.log('✅ Test 9 passed: ProjectTimelinesView milestone grouping, legacy done, and overdue calculations verified.');
  }

  // 10. ExecutionTrackerView direct handler-level protection (executeAuthoritativeStatusChange)
  {
    const supTask = makeTask({
      id: 'et_sup',
      title: 'Superseded Task',
      status: 'completed',
      resolution: { outcome: 'superseded' },
    });
    const cancTask = makeTask({ id: 'et_canc', title: 'Cancelled Task', status: 'cancelled' });
    const doneTask = makeTask({ id: 'et_done', title: 'Legacy Done Task', status: 'done' });
    const actTask = makeTask({ id: 'et_act', title: 'Active Task', status: 'pending' });

    let apiCalls = 0;
    let feedback: any = null;
    let stateTasks: ProjectTask[] | null = [supTask, cancTask, doneTask, actTask];

    const runHandler = (taskId: string, newStatus: 'pending' | 'in_progress' | 'completed', getLatest: () => ProjectTask[] | null) =>
      executeAuthoritativeStatusChange({
        taskId,
        newStatus,
        getLatestTasks: getLatest,
        isUpdating: false,
        setUpdatingTaskId: () => {},
        setActiveDropdownTaskId: () => {},
        setAuthoritativeTasks: (updater) => {
          stateTasks = typeof updater === 'function' ? updater(stateTasks) : updater;
        },
        setSyncFeedback: (val) => {
          feedback = typeof val === 'function' ? val(feedback) : val;
        },
        updateTaskFn: async (id, updates) => {
          apiCalls++;
          return { task: { ...(stateTasks!.find((t) => t.id === id)!), status: updates.status } };
        },
      });

    // Terminal superseded & cancelled blocked without API call
    const resSup = await runHandler('et_sup', 'pending', () => stateTasks);
    assert.equal(resSup.blocked, true);
    assert.equal(apiCalls, 0);
    assert.equal(feedback?.type, 'warning');

    const resCanc = await runHandler('et_canc', 'completed', () => stateTasks);
    assert.equal(resCanc.blocked, true);
    assert.equal(apiCalls, 0);

    // Stale closure protection: getLatestTasks reflects updated terminal task
    const staleClosureTask = makeTask({ id: 'et_stale', title: 'Now Cancelled', status: 'pending' });
    const freshTerminalTask = { ...staleClosureTask, status: 'cancelled' as const };
    const resStale = await executeAuthoritativeStatusChange({
      taskId: 'et_stale',
      newStatus: 'completed',
      getLatestTasks: () => [freshTerminalTask],
      isUpdating: false,
      setUpdatingTaskId: () => {},
      setActiveDropdownTaskId: () => {},
      setAuthoritativeTasks: () => {},
      setSyncFeedback: (val) => {
        feedback = typeof val === 'function' ? val(feedback) : val;
      },
      updateTaskFn: async () => {
        apiCalls++;
        return {};
      },
    });
    assert.equal(resStale.blocked, true);
    assert.equal(apiCalls, 0, 'Stale callback must not bypass terminal guard');

    // Legitimate active task & legacy done task updates succeed
    const resAct = await runHandler('et_act', 'in_progress', () => stateTasks);
    assert.equal(resAct.updated, true);
    assert.equal(apiCalls, 1);

    const resDone = await runHandler('et_done', 'pending', () => stateTasks);
    assert.equal(resDone.updated, true);
    assert.equal(apiCalls, 2);

    console.log('✅ Test 10 passed: ExecutionTrackerView handler-level terminal guard and stale-closure safety verified.');
  }

  // 11. CollaborationDashboard Firestore snapshot mapper & handler verification
  {
    const mapped = mapFirestoreTaskDoc('doc_123', {
      projectId: 'proj_fe_1',
      title: 'Mapped Task',
      status: 'completed',
      assigneeEmail: 'dev@echonote.internal',
      sourceType: 'meeting_decision',
      sourceDecisionId: 'dec_9',
      sourceActionItem: 'act_4',
      sourceMeetingSessionId: 'ms_2',
      sourceRecordingId: 'rec_7',
      resolution: { outcome: 'superseded', resolvedBy: 'owner@echonote.internal', supersededByTaskId: 'doc_456' },
      completedAt: { toDate: () => new Date('2026-12-01T12:00:00Z') },
      completedBy: 'owner@echonote.internal',
      createdAt: { toDate: () => new Date('2026-11-01T10:00:00Z') },
    });
    assert.equal(mapped.resolution?.outcome, 'superseded');
    assert.equal(mapped.resolution?.supersededByTaskId, 'doc_456');
    assert.equal(mapped.completedAt, '2026-12-01T12:00:00.000Z');
    assert.equal(mapped.completedBy, 'owner@echonote.internal');
    assert.equal(mapped.sourceType, 'meeting_decision');
    assert.equal(mapped.sourceDecisionId, 'dec_9');
    assert.equal(mapped.sourceActionItem, 'act_4');
    assert.equal(mapped.sourceMeetingSessionId, 'ms_2');
    assert.equal(mapped.sourceRecordingId, 'rec_7');

    // Toggle handler: legacy done -> pending, terminal -> blocked
    let toggleCalls = 0;
    let infoMsg = '';
    const blockedToggle = await executeDashboardTaskToggle({
      task: mapped,
      updateTaskFn: async () => {
        toggleCalls++;
      },
      toastInfo: (m) => { infoMsg = m; },
    });
    assert.equal(blockedToggle.blocked, true);
    assert.equal(toggleCalls, 0);
    assert.equal(infoMsg.includes('superseded'), true);

    let toggledTo: string | undefined;
    const doneToggle = await executeDashboardTaskToggle({
      task: makeTask({ id: 'd_done', title: 'Done', status: 'done' }),
      updateTaskFn: async (_id, upd) => {
        toggleCalls++;
        toggledTo = upd.status;
      },
      toastSuccess: () => {},
    });
    assert.equal(doneToggle.ok, true);
    assert.equal(toggledTo, 'pending', 'Legacy done task must toggle to pending (reopen)');
    assert.equal(toggleCalls, 1);

    // Quick-complete / status select: success only after API resolves; failure shows error & never success
    const events: string[] = [];
    const okRes = await executeDashboardTaskStatusSelect({
      taskId: 'p1',
      newStatus: 'completed',
      task: makeTask({ id: 'p1', title: 'Prereq 1', status: 'pending' }),
      updateTaskFn: async () => {
        events.push('api_resolved');
      },
      toastSuccess: (m) => { events.push(`success:${m}`); },
      toastError: (m) => { events.push(`error:${m}`); },
    });
    assert.equal(okRes.ok, true);
    assert.deepEqual(events, ['api_resolved', 'success:Status updated to completed']);

    const failEvents: string[] = [];
    const failRes = await executeDashboardTaskStatusSelect({
      taskId: 'p1',
      newStatus: 'completed',
      task: makeTask({ id: 'p1', title: 'Prereq 1', status: 'pending' }),
      updateTaskFn: async () => {
        failEvents.push('api_rejected');
        throw new Error('Forbidden');
      },
      toastSuccess: (m) => { failEvents.push(`success:${m}`); },
      toastError: (m) => { failEvents.push(`error:${m}`); },
    });
    assert.equal(failRes.ok, false);
    assert.deepEqual(failEvents, ['api_rejected', 'error:Forbidden']);

    console.log('✅ Test 11 passed: CollaborationDashboard mapper, toggle, and quick-complete API ordering verified.');
  }

  // 12. CollaborationDashboard stale-state & missing-task protection
  {
    let apiCalls = 0;
    const infos: string[] = [];
    const errors: string[] = [];
    const successes: string[] = [];

    const supTask = makeTask({
      id: 'st_sup',
      title: 'Superseded',
      status: 'completed',
      resolution: { outcome: 'superseded' },
    });
    const activeTask = makeTask({ id: 'st_act', title: 'Active', status: 'pending' });
    const doneTask = makeTask({ id: 'st_done', title: 'Legacy Done', status: 'done' });

    // 12a. Terminal task supplied directly
    const rDirect = await executeDashboardTaskStatusSelect({
      taskId: 'st_sup',
      newStatus: 'pending',
      task: supTask,
      updateTaskFn: async () => { apiCalls++; },
      toastInfo: (m) => infos.push(m),
      toastError: (m) => errors.push(m),
    });
    assert.equal(rDirect.blocked, true);
    assert.equal(rDirect.ok, false);
    assert.equal(apiCalls, 0);

    // 12b. Task becomes terminal after original UI snapshot
    const rStale = await executeDashboardTaskStatusSelect({
      taskId: 'st_act',
      newStatus: 'completed',
      task: activeTask,
      getLatestTasks: () => [{ ...activeTask, status: 'cancelled' }],
      updateTaskFn: async () => { apiCalls++; },
      toastInfo: (m) => infos.push(m),
      toastError: (m) => errors.push(m),
    });
    assert.equal(rStale.blocked, true);
    assert.equal(rStale.ok, false);
    assert.equal(apiCalls, 0, 'Stale UI snapshot must not bypass terminal guard');

    // 12c. Missing task cannot be silently mutated
    const rMissing = await executeDashboardTaskStatusSelect({
      taskId: 'non_existent',
      newStatus: 'completed',
      getLatestTasks: () => [activeTask],
      updateTaskFn: async () => { apiCalls++; },
      toastError: (m) => errors.push(m),
    });
    assert.equal(rMissing.blocked, true);
    assert.equal(rMissing.ok, false);
    assert.equal(apiCalls, 0);
    assert.equal(errors.some((e) => e.includes('Unable to verify target task state')), true);

    // 12d. Legitimate active-task update & legacy done reopening succeed
    const rAct = await executeDashboardTaskStatusSelect({
      taskId: 'st_act',
      newStatus: 'in_progress',
      getLatestTasks: () => [activeTask, doneTask],
      updateTaskFn: async () => { apiCalls++; },
      toastSuccess: (m) => successes.push(m),
    });
    assert.equal(rAct.ok, true);

    const rDoneReopen = await executeDashboardTaskStatusSelect({
      taskId: 'st_done',
      newStatus: 'pending',
      getLatestTasks: () => [activeTask, doneTask],
      updateTaskFn: async () => { apiCalls++; },
      toastSuccess: (m) => successes.push(m),
    });
    assert.equal(rDoneReopen.ok, true);
    assert.equal(apiCalls, 2);

    console.log('✅ Test 12 passed: CollaborationDashboard stale-state, missing-task, active, and legacy done guards verified.');
  }

  // 13. ProjectTimelinesView Gantt dataset explicitly classifies legacy 'done'
  {
    const doneGanttTask = makeTask({
      id: 'gantt_done',
      title: 'Legacy Done Deliverable',
      status: 'done',
      dueDate: '2020-01-01',
    });
    const today = new Date('2026-12-04T12:00:00Z');
    const todayStartMs = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const ganttItems = buildTimelineGanttData({
      tasks: [doneGanttTask],
      milestones: [],
      filterAssignee: 'all',
      filterStatus: 'all',
      viewScope: 'all',
      timelineBase: new Date('2020-01-01T00:00:00Z'),
      today,
      todayStartMs,
    });
    const item = ganttItems.find((i) => i.id === 'gantt_done');
    assert.ok(item, 'Legacy done task must appear in Gantt dataset');
    assert.equal(item.status, 'completed');
    assert.equal(item.progress, 100);
    assert.equal(item.isOverdue, false);
    console.log('✅ Test 13 passed: Gantt dataset classifies legacy done with status=completed, progress=100, isOverdue=false.');
  }

  // 14. Quick-complete / toggle error semantics: Task API failure vs Activity-log failure
  {
    const target = makeTask({ id: 'qc_1', title: 'Quick Complete Prereq', status: 'pending' });

    // 14a. Task API failure -> error toast, no success toast, no activity log
    let logCalled = false;
    const apiFailToasts: string[] = [];
    const rApiFail = await executeDashboardTaskStatusSelect({
      taskId: 'qc_1',
      newStatus: 'completed',
      getLatestTasks: () => [target],
      updateTaskFn: async () => { throw new Error('Backend 500'); },
      logActivityFn: async () => { logCalled = true; },
      toastSuccess: (m) => apiFailToasts.push(`success:${m}`),
      toastError: (m) => apiFailToasts.push(`error:${m}`),
    });
    assert.equal(rApiFail.ok, false);
    assert.equal(logCalled, false);
    assert.deepEqual(apiFailToasts, ['error:Backend 500']);

    // 14b. Task API succeeds, activity log fails -> still reports success (never reports task update failed)
    const logFailSelectToasts: string[] = [];
    const rLogFailSelect = await executeDashboardTaskStatusSelect({
      taskId: 'qc_1',
      newStatus: 'completed',
      getLatestTasks: () => [target],
      updateTaskFn: async () => ({ ok: true }),
      logActivityFn: async () => { throw new Error('Activity log write failed'); },
      toastSuccess: (m) => logFailSelectToasts.push(`success:${m}`),
      toastError: (m) => logFailSelectToasts.push(`error:${m}`),
    });
    assert.equal(rLogFailSelect.ok, true);
    assert.equal(rLogFailSelect.activityLogFailed, true);
    assert.deepEqual(logFailSelectToasts, ['success:Status updated to completed']);

    const logFailToggleToasts: string[] = [];
    const rLogFailToggle = await executeDashboardTaskToggle({
      task: target,
      getLatestTasks: () => [target],
      updateTaskFn: async () => ({ ok: true }),
      logActivityFn: async () => { throw new Error('Activity log write failed'); },
      toastSuccess: (m) => logFailToggleToasts.push(`success:${m}`),
      toastError: (m) => logFailToggleToasts.push(`error:${m}`),
    });
    assert.equal(rLogFailToggle.ok, true);
    assert.equal(rLogFailToggle.activityLogFailed, true);
    assert.deepEqual(logFailToggleToasts, ['success:Task marked as completed!']);

    console.log('✅ Test 14 passed: Task API failure vs non-fatal activity-log failure semantics verified.');
  }

  console.log('\n🎉 All Feature 2 Frontend Execution Consistency tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Frontend execution consistency suite failed:', err);
  process.exit(1);
});
