/**
 * Priority 3, Step 3.3B: CollaborationDashboard Project Scheduling UI Component Tests
 *
 * Uses JSDOM + @testing-library/react to verify:
 * 1. ProjectScheduleHeaderControls:
 *    - Authorized editor saves start & end dates via updateProject
 *    - Either date can be independently cleared (null)
 *    - Invalid effective ranges are rejected before API call
 *    - API 400 and 403 errors preserve draft and do not show success
 *    - Viewer/commenter & demo projects have no edit/clear controls
 *    - Unrelated project fields are preserved (no local project mutation)
 * 2. TaskBoundaryWarningBadge:
 *    - Renders distinct warnings for starts_before_project, ends_after_project, outside_both
 *    - Renders nothing for within_bounds, no_project_bounds, no_task_dates
 *    - Updates when active project changes; never mutates task dates
 * 3. TaskCreationBoundaryAdvisory:
 *    - Displays advisory for out-of-bound draft dates, hides for in-bound/incomplete dates
 *    - Never blocks or mutates submitted task dates
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost:3000/app',
  pretendToBeVisual: true,
});

function defineGlobal(key: string, value: any) {
  try {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  } catch {
    (globalThis as any)[key] = value;
  }
}

defineGlobal('window', dom.window);
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('HTMLInputElement', dom.window.HTMLInputElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal(
  'matchMedia',
  dom.window.matchMedia ||
    (() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }))
);

import React from 'react';
import type { Project } from '../types';

const baseProject: Project = {
  id: 'proj_ui_1',
  name: 'UI Schedule Project',
  description: 'Unrelated description preserved',
  userId: 'u_owner',
  ownerEmail: 'owner@example.com',
  members: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  startDate: '2026-06-01',
  endDate: '2026-06-30',
};

async function runTests() {
  const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
  const { Toaster } = await import('sonner');
  const {
    ProjectScheduleHeaderControls,
    TaskBoundaryWarningBadge,
    TaskCreationBoundaryAdvisory,
  } = await import('../components/CollaborationDashboard');
  const { createTask } = await import('../lib/apiClient');
  console.log('================================================================================');
  console.log('Running Step 3.3B — CollaborationDashboard Project Scheduling UI Tests');
  console.log('================================================================================\n');

  // 1. Authorized editor saves start and end dates & preserves unrelated project object
  {
    const calls: Array<{ id: string; updates: any }> = [];
    const projSnapshot = JSON.stringify(baseProject);
    const view = render(
      <ProjectScheduleHeaderControls
        project={{ ...baseProject, startDate: undefined, endDate: undefined }}
        canEditContent={true}
        isDemoProject={false}
        onUpdateProject={async (id, updates) => {
          calls.push({ id, updates });
          return { success: true, message: 'ok', project: { ...baseProject, ...updates } };
        }}
      />
    );

    act(() => {
      fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    });
    act(() => {
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-06-05' } });
      fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: '2026-06-25' } });
    });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-save-project-schedule'));
    });

    const errNode = view.queryByTestId('project-schedule-error');
    assert.equal(errNode, null, `Unexpected validationError: ${errNode?.textContent}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 'proj_ui_1');
    assert.deepEqual(calls[0].updates, { startDate: '2026-06-05', endDate: '2026-06-25' });
    assert.equal(JSON.stringify(baseProject), projSnapshot, 'Project object must not be mutated locally');
    assert.equal(view.queryByTestId('project-schedule-editor'), null, 'Editor closes on API success');
    cleanup();
    console.log('✅ Test 1 passed: Authorized editor saved start & end dates without mutating project.');
  }

  // 2. Either date can be independently cleared
  {
    const calls: Array<{ id: string; updates: any }> = [];
    const view = render(
      <ProjectScheduleHeaderControls
        project={baseProject}
        canEditContent={true}
        isDemoProject={false}
        onUpdateProject={async (id, updates) => {
          calls.push({ id, updates });
          return { success: true, message: 'ok', project: { ...baseProject } };
        }}
      />
    );

    fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    fireEvent.click(view.getByLabelText('Clear Project Start Date'));
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-save-project-schedule'));
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].updates, { startDate: null });
    cleanup();

    const callsEnd: Array<{ id: string; updates: any }> = [];
    const viewEnd = render(
      <ProjectScheduleHeaderControls
        project={baseProject}
        canEditContent={true}
        isDemoProject={false}
        onUpdateProject={async (id, updates) => {
          callsEnd.push({ id, updates });
          return { success: true, message: 'ok', project: { ...baseProject } };
        }}
      />
    );
    fireEvent.click(viewEnd.getByTestId('btn-edit-project-schedule'));
    fireEvent.click(viewEnd.getByLabelText('Clear Project End Date'));
    await act(async () => {
      fireEvent.click(viewEnd.getByTestId('btn-save-project-schedule'));
    });
    assert.equal(callsEnd.length, 1);
    assert.deepEqual(callsEnd[0].updates, { endDate: null });
    cleanup();
    console.log('✅ Test 2 passed: Start and end dates can each be independently cleared.');
  }

  // 3. Invalid effective range rejected before API call
  {
    let called = false;
    const view = render(
      <ProjectScheduleHeaderControls
        project={baseProject}
        canEditContent={true}
        isDemoProject={false}
        onUpdateProject={async () => {
          called = true;
          return { success: true, message: 'ok', project: baseProject };
        }}
      />
    );

    fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-07-05' } });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-save-project-schedule'));
    });

    assert.equal(called, false, 'Invalid effective range must not call updateProject');
    assert.ok(view.getByTestId('project-schedule-error'), 'Validation error shown');
    assert.ok(view.getByTestId('project-schedule-editor'), 'Editor stays open preserving draft');
    cleanup();
    console.log('✅ Test 3 passed: Invalid effective range rejected before API call.');
  }

  // 4. API 400 and 403 errors preserve draft and do not close editor
  {
    for (const errMsg of ['400 Bad Request: Invalid date', '403 Forbidden: Permission denied']) {
      const view = render(
        <ProjectScheduleHeaderControls
          project={baseProject}
          canEditContent={true}
          isDemoProject={false}
          onUpdateProject={async () => {
            throw new Error(errMsg);
          }}
        />
      );
      fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
      fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: '2026-07-15' } });
      await act(async () => {
        fireEvent.click(view.getByTestId('btn-save-project-schedule'));
      });
      assert.ok(view.getByTestId('project-schedule-error').textContent?.includes(errMsg));
      assert.ok(view.getByTestId('project-schedule-editor'), 'Editor remains open on API error');
      assert.equal((view.getByLabelText('Project End Date') as HTMLInputElement).value, '2026-07-15', 'Draft preserved');
      cleanup();
    }
    console.log('✅ Test 4 passed: API 400 and 403 errors preserve draft and show error state.');
  }

  // 5. Viewer/commenter & Demo mode cannot access edit/clear controls
  {
    const viewerView = render(
      <ProjectScheduleHeaderControls
        project={baseProject}
        canEditContent={false}
        isDemoProject={false}
      />
    );
    assert.equal(viewerView.queryByTestId('btn-edit-project-schedule'), null);
    assert.equal(viewerView.queryByLabelText('Clear Project Start Date'), null);
    cleanup();

    const demoView = render(
      <ProjectScheduleHeaderControls
        project={baseProject}
        canEditContent={true}
        isDemoProject={true}
      />
    );
    assert.equal(demoView.queryByTestId('btn-edit-project-schedule'), null);
    cleanup();
    console.log('✅ Test 5 passed: Viewer/commenter and demo mode have no edit or clear controls.');
  }

  // 6. TaskBoundaryWarningBadge: violations, non-violations, project change, immutability
  {
    const taskBefore = { startDate: '2026-05-25', dueDate: '2026-06-15' };
    const taskAfter = { startDate: '2026-06-10', dueDate: '2026-07-05' };
    const taskBoth = { startDate: '2026-05-20', dueDate: '2026-07-10' };
    const taskWithin = { startDate: '2026-06-05', dueDate: '2026-06-25' };
    const taskSnapshot = JSON.stringify(taskBoth);

    const v1 = render(<TaskBoundaryWarningBadge task={taskBefore} project={baseProject} />);
    assert.ok(v1.getByTestId('task-boundary-warning-starts_before_project'));
    cleanup();

    const v2 = render(<TaskBoundaryWarningBadge task={taskAfter} project={baseProject} />);
    assert.ok(v2.getByTestId('task-boundary-warning-ends_after_project'));
    cleanup();

    const v3 = render(<TaskBoundaryWarningBadge task={taskBoth} project={baseProject} />);
    assert.ok(v3.getByTestId('task-boundary-warning-outside_both'));
    assert.equal(JSON.stringify(taskBoth), taskSnapshot, 'Task dates never mutated');
    // Changing active project so task is now within bounds clears warning
    v3.rerender(
      <TaskBoundaryWarningBadge
        task={taskBoth}
        project={{ ...baseProject, startDate: '2026-05-01', endDate: '2026-07-31' }}
      />
    );
    assert.equal(v3.queryByTestId('task-boundary-warning-outside_both'), null);
    cleanup();

    const v4 = render(<TaskBoundaryWarningBadge task={taskWithin} project={baseProject} />);
    assert.equal(v4.container.firstChild, null);
    cleanup();

    const v5 = render(<TaskBoundaryWarningBadge task={{}} project={baseProject} />);
    assert.equal(v5.container.firstChild, null);
    cleanup();

    const v6 = render(<TaskBoundaryWarningBadge task={taskWithin} project={{ startDate: undefined, endDate: undefined }} />);
    assert.equal(v6.container.firstChild, null);
    cleanup();
    console.log('✅ Test 6 passed: TaskBoundaryWarningBadge handles all violation/non-violation states & project switching.');
  }

  // 7. TaskCreationBoundaryAdvisory: non-blocking advisory + exact submitted dates preserved
  {
    const advView = render(
      <TaskCreationBoundaryAdvisory startDate="2026-05-25" dueDate="2026-06-15" project={baseProject} />
    );
    assert.ok(advView.getByTestId('task-create-boundary-advisory'));
    advView.rerender(
      <TaskCreationBoundaryAdvisory startDate="2026-06-05" dueDate="2026-06-15" project={baseProject} />
    );
    assert.equal(advView.queryByTestId('task-create-boundary-advisory'), null);
    advView.rerender(
      <TaskCreationBoundaryAdvisory startDate="" dueDate="" project={baseProject} />
    );
    assert.equal(advView.queryByTestId('task-create-boundary-advisory'), null);
    cleanup();

    // Verify createTask submits exact out-of-bound dates without shifting
    let submittedBody: any = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: any, init?: any) => {
      submittedBody = init?.body ? JSON.parse(init.body) : null;
      return new Response(JSON.stringify({ success: true, message: 'ok', task: { id: 't_out', ...submittedBody } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;
    try {
      await createTask(baseProject.id, {
        title: 'Out of bounds task',
        startDate: '2026-05-20',
        dueDate: '2026-07-10',
      });
      assert.equal(submittedBody.startDate, '2026-05-20');
      assert.equal(submittedBody.dueDate, '2026-07-10');
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 7 passed: TaskCreationBoundaryAdvisory is non-blocking and preserves exact submitted dates.');
  }

  // 8. Project switch draft isolation
  {
    const calls: Array<{ id: string; updates: any }> = [];
    const projectA: Project = { ...baseProject, id: 'proj_a', name: 'Project A', startDate: '2026-06-01', endDate: '2026-06-30' };
    const projectB: Project = { ...baseProject, id: 'proj_b', name: 'Project B', startDate: '2026-08-01', endDate: '2026-08-31' };

    const view = render(
      <ProjectScheduleHeaderControls
        project={projectA}
        canEditContent={true}
        isDemoProject={false}
        onUpdateProject={async (id, updates) => {
          calls.push({ id, updates });
          return { success: true, message: 'ok', project: { ...projectB, ...updates } };
        }}
      />
    );

    act(() => {
      fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    });
    act(() => {
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-05-01' } });
      fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: '2026-05-15' } });
    });

    // Switch to Project B while Project A editor is open with unsaved draft
    act(() => {
      view.rerender(
        <ProjectScheduleHeaderControls
          project={projectB}
          canEditContent={true}
          isDemoProject={false}
          onUpdateProject={async (id, updates) => {
            calls.push({ id, updates });
            return { success: true, message: 'ok', project: { ...projectB, ...updates } };
          }}
        />
      );
    });

    assert.equal(view.queryByTestId('project-schedule-editor'), null, 'Editor must close on project switch');
    assert.ok(view.getByTestId('project-schedule-controls').textContent?.includes('2026-08-01 → 2026-08-31'), 'Project B dates displayed');
    assert.equal(calls.length, 0, 'Project A draft must never be submitted against Project B');

    // Reopen for Project B -> draft initialized from Project B, not Project A
    act(() => {
      fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    });
    assert.equal((view.getByLabelText('Project Start Date') as HTMLInputElement).value, '2026-08-01');
    assert.equal((view.getByLabelText('Project End Date') as HTMLInputElement).value, '2026-08-31');
    cleanup();
    console.log('✅ Test 8 passed: Switching projects closes editor, resets draft to Project B, and blocks stale submission.');
  }

  // 9. In-flight save from Project A cannot affect Project B editor state or show stale success toast
  {
    const projectA: Project = { ...baseProject, id: 'proj_a_inflight', startDate: '2026-06-01', endDate: '2026-06-30' };
    const projectB: Project = { ...baseProject, id: 'proj_b_inflight', startDate: '2026-09-01', endDate: '2026-09-30' };

    let resolveSaveA!: (val: any) => void;
    const saveAPromise = new Promise<any>((resolve) => {
      resolveSaveA = resolve;
    });

    const view = render(
      <>
        <Toaster />
        <ProjectScheduleHeaderControls
          project={projectA}
          canEditContent={true}
          isDemoProject={false}
          onUpdateProject={() => saveAPromise}
        />
      </>
    );

    act(() => {
      fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    });
    act(() => {
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-06-02' } });
    });
    act(() => {
      fireEvent.click(view.getByTestId('btn-save-project-schedule'));
    });

    // Switch to Project B while Project A save is still in-flight, and open Project B editor
    act(() => {
      view.rerender(
        <>
          <Toaster />
          <ProjectScheduleHeaderControls
            project={projectB}
            canEditContent={true}
            isDemoProject={false}
            onUpdateProject={async () => ({ success: true, message: 'ok', project: projectB })}
          />
        </>
      );
    });
    act(() => {
      fireEvent.click(view.getByTestId('btn-edit-project-schedule'));
    });

    // Resolve Project A's stale in-flight request
    await act(async () => {
      resolveSaveA({ success: true, message: 'ok', project: projectA });
      await saveAPromise;
    });

    assert.ok(view.getByTestId('project-schedule-editor'), 'Project B editor must remain open');
    assert.equal((view.getByLabelText('Project Start Date') as HTMLInputElement).value, '2026-09-01');
    assert.equal(document.body.textContent?.includes('Project schedule updated.'), false, 'Stale save must not trigger success toast');
    cleanup();
    console.log('✅ Test 9 passed: Stale in-flight save from Project A cannot affect Project B editor state or toast.');
  }

  console.log('\n🎉 ALL STEP 3.3B COLLABORATION DASHBOARD SCHEDULING UI TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 3.3B TEST FAILED:', err);
  process.exit(1);
});
