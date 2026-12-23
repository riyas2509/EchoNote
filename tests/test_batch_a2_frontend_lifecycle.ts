import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cancelTask, supersedeTask, reopenTask, logProjectActivity } from '../lib/apiClient';
import { validateSupersedeSelection, executeSupersedeWorkflow } from '../components/CollaborationDashboard';
import { attachExecutionTrackerSync, filterExecutionTrackerTasks } from '../components/ExecutionTrackerView';
import type { ProjectTask } from '../types';

async function runTests() {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string, init: any) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method || 'GET', body });
      const payload = { success: true, task: { id: 't1', status: 'cancelled' }, id: 'act_1' };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      } as any;
    }) as any;

    await cancelTask('t_1', 'No longer needed');
    await supersedeTask('t_1', 't_2', 'Replaced');
    await reopenTask('t_1', 'in_progress', 'Needs recheck');
    await logProjectActivity('p_1', 'update_task', 'Reassigned task');

    assert.equal(calls.length, 4);
    assert.ok(calls[0].url.endsWith('/api/tasks/t_1/cancel'));
    assert.deepEqual(calls[0].body, { reason: 'No longer needed' });
    assert.ok(calls[1].url.endsWith('/api/tasks/t_1/supersede'));
    assert.deepEqual(calls[1].body, { replacementTaskId: 't_2', reason: 'Replaced' });
    assert.ok(calls[2].url.endsWith('/api/tasks/t_1/reopen'));
    assert.deepEqual(calls[2].body, { targetStatus: 'in_progress', reason: 'Needs recheck' });
    assert.ok(calls[3].url.endsWith('/api/projects/p_1/activities'));
    assert.deepEqual(calls[3].body, { actionType: 'update_task', description: 'Reassigned task' });
    console.log('✅ A2.1 Lifecycle & activity API client wrappers verified.');
  } finally {
    globalThis.fetch = origFetch;
  }

  // Verify ReasoningMeetingCompletionModal CSS typos are resolved
  const modalSrc = fs.readFileSync('components/ReasoningMeetingCompletionModal.tsx', 'utf8');
  assert.equal(modalSrc.includes('max-h-[NNvh]'), false);
  assert.equal(modalSrc.includes('itemu-start'), false);
  assert.equal(modalSrc.includes('focus)ring-amber-500'), false);
  assert.equal(modalSrc.includes('max-w-[50%;'), false);

  // Verify CollaborationDashboard no longer performs direct addDoc to projectActivities
  const dashSrc = fs.readFileSync('components/CollaborationDashboard.tsx', 'utf8');
  assert.equal(/addDoc\s*\(\s*collection\s*\(\s*db\s*,\s*['"]projectActivities['"]/.test(dashSrc), false);
  console.log('✅ A2.2 Modal CSS & REST activity logging verified.');

  // A2.3 Supersede workflow validation & execution tests
  const taskA: ProjectTask = {
    id: 'task_a',
    projectId: 'proj_1',
    title: 'Old Task',
    assigneeEmail: 'a@example.com',
    status: 'pending',
    priority: 'medium',
    createdBy: 'u1',
    createdAt: '2026-12-01T00:00:00Z',
  };
  const taskB: ProjectTask = { ...taskA, id: 'task_b', title: 'Replacement Task' };
  const crossProjTask: ProjectTask = { ...taskA, id: 'task_other', projectId: 'proj_2', title: 'Other Project Task' };

  // Cancellation / invalid / self / cross-project / auth / demo checks
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: '', projectTasks: [taskA, taskB], activeProjectId: 'proj_1',
    reason: 'Replaced', isDemoProject: false, canEditContent: true,
  }).valid, false);
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: 'task_a', projectTasks: [taskA, taskB], activeProjectId: 'proj_1',
    reason: 'Self', isDemoProject: false, canEditContent: true,
  }).valid, false);
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: 'task_missing', projectTasks: [taskA, taskB], activeProjectId: 'proj_1',
    reason: 'Missing', isDemoProject: false, canEditContent: true,
  }).valid, false);
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: 'task_other', projectTasks: [taskA, taskB, crossProjTask], activeProjectId: 'proj_1',
    reason: 'Cross project', isDemoProject: false, canEditContent: true,
  }).valid, false);
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: 'task_b', projectTasks: [taskA, taskB], activeProjectId: 'proj_1',
    reason: '   ', isDemoProject: false, canEditContent: true,
  }).valid, false);
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: 'task_b', projectTasks: [taskA, taskB], activeProjectId: 'proj_1',
    reason: 'Valid', isDemoProject: false, canEditContent: false,
  }).valid, false);
  assert.equal(validateSupersedeSelection({
    sourceTask: taskA, replacementTaskId: 'task_b', projectTasks: [taskA, taskB], activeProjectId: 'proj_1',
    reason: 'Valid', isDemoProject: true, canEditContent: true,
  }).valid, false);

  // Successful supersede refreshes authoritative tasks and logs activity
  let loggedActivity = false;
  const supRes = await executeSupersedeWorkflow({
    sourceTask: taskA,
    replacementTaskId: 'task_b',
    reason: 'Consolidated scope',
    projectId: 'proj_1',
    supersedeFn: async (tid, repId, rsn) => {
      assert.equal(tid, 'task_a');
      assert.equal(repId, 'task_b');
      assert.equal(rsn, 'Consolidated scope');
      return { success: true };
    },
    refreshFn: async () => ({ tasks: [{ ...taskA, status: 'cancelled', resolution: { outcome: 'superseded' } }, taskB] }),
    logActivityFn: async () => { loggedActivity = true; },
  });
  assert.equal(loggedActivity, true);
  assert.equal(supRes.refreshedTasks?.[0].resolution?.outcome, 'superseded');

  // API failure propagates cleanly
  await assert.rejects(
    () => executeSupersedeWorkflow({
      sourceTask: taskA,
      replacementTaskId: 'task_b',
      reason: 'Consolidated scope',
      projectId: 'proj_1',
      supersedeFn: async () => { throw new Error('Backend 500 failure'); },
      refreshFn: async () => ({ tasks: [] }),
    }),
    /Backend 500 failure/
  );
  console.log('✅ A2.3 Supersede UI workflow (success, validation, cross-project, auth/demo, API failure) verified.');

  // A2.4 ExecutionTrackerView synchronization tests
  const syncEpochRef = { current: 0 };
  const taskRec1: ProjectTask = { ...taskA, id: 't_rec1', sourceRecordingId: 'rec_1' };
  const taskRec2: ProjectTask = { ...taskA, id: 't_rec2', sourceRecordingId: 'rec_2' };

  // 1) Project-only subscription (no recordingId)
  let latestAuthTasks: ProjectTask[] | null = null;
  let unsubCount = 0;
  let onDataCb: ((raw: ProjectTask[]) => void) | null = null;
  let onErrCb: ((err: any) => void) | null = null;
  let feedbackMsg: { type: string; message: string } | null = null;

  const cleanupProjOnly = attachExecutionTrackerSync({
    projectId: 'proj_1',
    recordingId: undefined,
    syncEpochRef,
    loadAuthoritativeTasks: async () => {},
    loadContinuityContext: async () => {},
    subscribeProjectTasks: (_pid, onData, onError) => {
      onDataCb = onData;
      onErrCb = onError;
      return () => { unsubCount++; };
    },
    setAuthoritativeTasks: (t) => { latestAuthTasks = t; },
    setIsLoadingAuthoritative: () => {},
    setSyncFeedback: (fb) => { feedbackMsg = fb; },
    setContinuityItems: () => {},
  });
  onDataCb!([taskRec1, taskRec2]);
  assert.deepEqual((latestAuthTasks as ProjectTask[] | null)?.map((t) => t.id), ['t_rec1', 't_rec2']);

  // Listener error surfaces visibly
  onErrCb!(new Error('Permission denied on tasks listener'));
  assert.equal(feedbackMsg?.type, 'warning');
  assert.ok(feedbackMsg?.message.includes('Permission denied on tasks listener'));

  // Unsubscribe cleanup
  cleanupProjOnly();
  assert.equal(unsubCount, 1);

  // 2) Recording-filtered subscription + stale async fetch does not overwrite newer snapshot
  let snapshotApplied = false;
  let staleFetchFinished = false;
  let resolveFetch!: () => void;
  const fetchPromise = new Promise<void>((r) => { resolveFetch = r; });
  let recAuthTasks: ProjectTask[] | null = null;
  let recOnData!: (raw: ProjectTask[]) => void;

  const cleanupRec = attachExecutionTrackerSync({
    projectId: 'proj_1',
    recordingId: 'rec_1',
    syncEpochRef,
    loadAuthoritativeTasks: async (pid, rid, isStale) => {
      await fetchPromise;
      staleFetchFinished = true;
      if (isStale?.()) return;
      recAuthTasks = filterExecutionTrackerTasks([{ ...taskRec1, title: 'STALE_HTTP' }], rid);
    },
    loadContinuityContext: async () => {},
    subscribeProjectTasks: (_pid, onData) => {
      recOnData = onData;
      return () => { unsubCount++; };
    },
    setAuthoritativeTasks: (t) => { recAuthTasks = t; snapshotApplied = true; },
    setIsLoadingAuthoritative: () => {},
    setSyncFeedback: () => {},
    setContinuityItems: () => {},
  });
  // Live snapshot arrives FIRST with fresh data
  recOnData([{ ...taskRec1, title: 'LIVE_SNAPSHOT' }, taskRec2]);
  assert.equal(snapshotApplied, true);
  assert.deepEqual((recAuthTasks as ProjectTask[] | null)?.map((t) => t.id), ['t_rec1']);
  assert.equal((recAuthTasks as ProjectTask[] | null)?.[0].title, 'LIVE_SNAPSHOT');
  // Now slow HTTP fetch resolves — must NOT overwrite LIVE_SNAPSHOT
  resolveFetch();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(staleFetchFinished, true);
  assert.equal((recAuthTasks as ProjectTask[] | null)?.[0].title, 'LIVE_SNAPSHOT');
  cleanupRec();
  assert.equal(unsubCount, 2);
  console.log('✅ A2.4 ExecutionTrackerView sync (project-only, recording-filtered, listener error, unsubscribe, stale-fetch race) verified.');
}

runTests().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
