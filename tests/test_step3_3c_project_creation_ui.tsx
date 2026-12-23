/**
 * Priority 3, Step 3.3C: Project Creation Scheduling UI Component Tests
 *
 * Verifies CreateProjectModal and OnboardingModal Step 3:
 * 1. Create project without dates
 * 2. Create project with both dates
 * 3. Create project with only start date / only end date
 * 4. Reversed date range blocked before submission with validation error
 * 5. API failure preserves draft & displays error
 * 6. OnboardingModal Step 3 optional dates & range validation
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

async function runTests() {
  const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
  const { CreateProjectModal } = await import('../components/CreateProjectModal');
  const { OnboardingModal } = await import('../components/OnboardingModal');

  console.log('================================================================================');
  console.log('Running Step 3.3C — Project Creation Scheduling UI Tests');
  console.log('================================================================================\n');

  // 1. Create without dates
  {
    const submitted: any[] = [];
    let closed = false;
    const view = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => { closed = true; }}
        onSubmit={async (vals) => { submitted.push(vals); return 'proj_1'; }}
      />
    );
    act(() => {
      fireEvent.change(view.getByLabelText('Project Name'), { target: { value: 'No Dates Workspace' } });
    });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-submit-create-project'));
    });
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0], { name: 'No Dates Workspace' });
    assert.equal(closed, true);
    cleanup();
    console.log('✅ Test 1 passed: CreateProjectModal submits project without dates.');
  }

  // 2. Create with both dates, start-only, and end-only
  {
    const submitted: any[] = [];
    const view = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => {}}
        onSubmit={async (vals) => { submitted.push(vals); return 'proj_1'; }}
        organizationName="Acme Corp"
      />
    );
    assert.ok(view.getByText(/Acme Corp/));
    act(() => {
      fireEvent.change(view.getByLabelText('Project Name'), { target: { value: 'Both Dates' } });
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-08-01' } });
      fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: '2026-08-31' } });
    });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-submit-create-project'));
    });
    assert.deepEqual(submitted[0], { name: 'Both Dates', startDate: '2026-08-01', endDate: '2026-08-31' });
    cleanup();

    const startOnlySubmitted: any[] = [];
    const vStart = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => {}}
        onSubmit={async (vals) => { startOnlySubmitted.push(vals); return 'proj_2'; }}
      />
    );
    act(() => {
      fireEvent.change(vStart.getByLabelText('Project Name'), { target: { value: 'Start Only' } });
      fireEvent.change(vStart.getByLabelText('Project Start Date'), { target: { value: '2026-09-01' } });
    });
    await act(async () => {
      fireEvent.click(vStart.getByTestId('btn-submit-create-project'));
    });
    assert.deepEqual(startOnlySubmitted[0], { name: 'Start Only', startDate: '2026-09-01' });
    cleanup();

    const endOnlySubmitted: any[] = [];
    const vEnd = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => {}}
        onSubmit={async (vals) => { endOnlySubmitted.push(vals); return 'proj_3'; }}
      />
    );
    act(() => {
      fireEvent.change(vEnd.getByLabelText('Project Name'), { target: { value: 'End Only' } });
      fireEvent.change(vEnd.getByLabelText('Project End Date'), { target: { value: '2026-09-30' } });
    });
    await act(async () => {
      fireEvent.click(vEnd.getByTestId('btn-submit-create-project'));
    });
    assert.deepEqual(endOnlySubmitted[0], { name: 'End Only', endDate: '2026-09-30' });
    cleanup();
    console.log('✅ Test 2 passed: CreateProjectModal supports both dates, start-only, and end-only.');
  }

  // 3. Reversed date range blocked before submission
  {
    let called = false;
    let closed = false;
    const view = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => { closed = true; }}
        onSubmit={async () => { called = true; return 'proj_4'; }}
      />
    );
    act(() => {
      fireEvent.change(view.getByLabelText('Project Name'), { target: { value: 'Invalid Range' } });
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-10-15' } });
      fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: '2026-10-01' } });
    });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-submit-create-project'));
    });
    assert.equal(called, false, 'Must not submit reversed date range');
    assert.equal(closed, false, 'Modal must stay open');
    assert.ok(view.getByTestId('create-project-error').textContent?.includes('cannot be after'));
    cleanup();
    console.log('✅ Test 3 passed: Reversed date range blocked client-side before submission.');
  }

  // 4. API error preserves draft and keeps modal open
  {
    let closed = false;
    const view = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => { closed = true; }}
        onSubmit={async () => { throw new Error('403 Forbidden: Org policy'); }}
      />
    );
    act(() => {
      fireEvent.change(view.getByLabelText('Project Name'), { target: { value: 'Failing Project' } });
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-11-01' } });
    });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-submit-create-project'));
    });
    assert.equal(closed, false);
    assert.ok(view.getByTestId('create-project-error').textContent?.includes('403 Forbidden'));
    assert.equal((view.getByLabelText('Project Name') as HTMLInputElement).value, 'Failing Project');
    assert.equal((view.getByLabelText('Project Start Date') as HTMLInputElement).value, '2026-11-01');
    cleanup();
    console.log('✅ Test 4 passed: API error preserves draft and displays alert.');
  }

  // 5. OnboardingModal Step 3 supports optional dates and rejects reversed range
  {
    const createdCalls: Array<{ name: string; options: any }> = [];
    const view = render(
      <OnboardingModal
        isOpen={true}
        onClose={() => {}}
        onComplete={() => {}}
        onLaunchDemo={() => {}}
        projects={[]}
        onCreateProject={async (name, options) => {
          createdCalls.push({ name, options });
          return 'proj_onb_1';
        }}
      />
    );
    // Advance Step 1 -> Step 2 -> Step 3
    act(() => { fireEvent.click(view.getByText('Continue')); });
    act(() => { fireEvent.click(view.getByText('Continue')); });

    act(() => {
      fireEvent.change(view.getByPlaceholderText(/Q4 Product Launch/i), { target: { value: 'Onboarding Proj' } });
      fireEvent.change(view.getByLabelText(/Start Date/i), { target: { value: '2026-12-20' } });
      fireEvent.change(view.getByLabelText(/End Date/i), { target: { value: '2026-12-10' } });
    });
    await act(async () => {
      fireEvent.click(view.getByText('Continue'));
    });
    assert.equal(createdCalls.length, 0, 'Reversed range in OnboardingModal must not submit');
    assert.ok(view.getByText(/cannot be after/i));

    act(() => {
      fireEvent.change(view.getByLabelText(/End Date/i), { target: { value: '2026-12-31' } });
    });
    await act(async () => {
      fireEvent.click(view.getByText('Continue'));
    });
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].name, 'Onboarding Proj');
    assert.deepEqual(createdCalls[0].options, { startDate: '2026-12-20', endDate: '2026-12-31' });
    cleanup();
    console.log('✅ Test 5 passed: OnboardingModal Step 3 validates and submits optional project dates.');
  }

  // 6. Duplicate project name handling in CreateProjectModal (no dates, both dates, single date)
  {
    const existingProject = {
      id: 'proj_existing_1',
      name: 'Alpha Launch',
      userId: 'u_1',
      ownerEmail: 'u@example.com',
      organizationId: null,
      startDate: '2026-05-01',
      endDate: '2026-05-15',
      members: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const existingSnapshot = JSON.stringify(existingProject);

    for (const scenario of [
      { label: 'no dates', start: '', end: '' },
      { label: 'both dates', start: '2026-07-01', end: '2026-07-31' },
      { label: 'only start date', start: '2026-07-01', end: '' },
    ]) {
      let submitted = false;
      let closed = false;
      let selectedExisting: any = null;

      const view = render(
        <CreateProjectModal
          isOpen={true}
          onClose={() => { closed = true; }}
          existingProjects={[existingProject]}
          onSelectExistingProject={(proj) => { selectedExisting = proj; }}
          onSubmit={async () => { submitted = true; return 'proj_dup'; }}
        />
      );

      act(() => {
        fireEvent.change(view.getByLabelText('Project Name'), { target: { value: 'alpha launch' } });
        if (scenario.start) {
          fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: scenario.start } });
        }
        if (scenario.end) {
          fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: scenario.end } });
        }
      });

      await act(async () => {
        fireEvent.click(view.getByTestId('btn-submit-create-project'));
      });

      assert.equal(submitted, false, `Duplicate (${scenario.label}) must not submit`);
      assert.equal(closed, false, `Modal must stay open on duplicate (${scenario.label})`);
      assert.ok(view.getByTestId('create-project-error').textContent?.includes('already exists'));
      assert.equal((view.getByLabelText('Project Name') as HTMLInputElement).value, 'alpha launch');
      assert.equal((view.getByLabelText('Project Start Date') as HTMLInputElement).value, scenario.start);
      assert.equal((view.getByLabelText('Project End Date') as HTMLInputElement).value, scenario.end);
      assert.equal(JSON.stringify(existingProject), existingSnapshot, 'Existing project dates must remain unchanged');

      // Clicking "Open Existing Project" selects the existing project without modifying its schedule
      act(() => {
        fireEvent.click(view.getByTestId('btn-open-existing-project'));
      });
      assert.equal(selectedExisting?.id, 'proj_existing_1');
      assert.equal(closed, true);
      assert.equal(JSON.stringify(existingProject), existingSnapshot);
      cleanup();
    }
    console.log('✅ Test 6 passed: CreateProjectModal rejects duplicate names (0/1/2 dates), preserves draft, and offers Open Existing Project.');
  }

  // 7. CreateProjectModal preserves draft when onSubmit rejects with duplicate error
  {
    let closed = false;
    const view = render(
      <CreateProjectModal
        isOpen={true}
        onClose={() => { closed = true; }}
        onSubmit={async () => {
          const err: any = new Error('A project named "Beta" already exists in this workspace.');
          err.code = 'DUPLICATE_PROJECT_NAME';
          throw err;
        }}
      />
    );

    act(() => {
      fireEvent.change(view.getByLabelText('Project Name'), { target: { value: 'Beta' } });
      fireEvent.change(view.getByLabelText('Project Start Date'), { target: { value: '2026-08-01' } });
      fireEvent.change(view.getByLabelText('Project End Date'), { target: { value: '2026-08-15' } });
    });
    await act(async () => {
      fireEvent.click(view.getByTestId('btn-submit-create-project'));
    });

    assert.equal(closed, false, 'Modal must stay open when onSubmit rejects duplicate');
    assert.ok(view.getByTestId('create-project-error').textContent?.includes('already exists'));
    assert.equal((view.getByLabelText('Project Name') as HTMLInputElement).value, 'Beta');
    assert.equal((view.getByLabelText('Project Start Date') as HTMLInputElement).value, '2026-08-01');
    assert.equal((view.getByLabelText('Project End Date') as HTMLInputElement).value, '2026-08-15');
    cleanup();
    console.log('✅ Test 7 passed: CreateProjectModal stays open & preserves draft when onSubmit throws duplicate error.');
  }

  // 8. OnboardingModal does not advance on duplicate project name
  {
    const existingProject = {
      id: 'proj_onb_dup',
      name: 'Existing Workspace',
      userId: 'u_1',
      ownerEmail: 'u@example.com',
      organizationId: null,
      startDate: '2026-04-01',
      endDate: '2026-04-30',
      members: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    let createCalled = false;
    let selectCalled = false;

    const view = render(
      <OnboardingModal
        isOpen={true}
        onClose={() => {}}
        onComplete={() => {}}
        onLaunchDemo={() => {}}
        projects={[existingProject]}
        onCreateProject={async () => { createCalled = true; return 'proj_onb_dup_res'; }}
        onSelectProject={() => { selectCalled = true; }}
      />
    );

    // Advance Step 1 -> Step 2 -> Step 3
    act(() => { fireEvent.click(view.getByText('Continue')); });
    act(() => { fireEvent.click(view.getByText('Continue')); });

    act(() => {
      fireEvent.change(view.getByPlaceholderText(/Q4 Product Launch/i), { target: { value: 'existing workspace' } });
      fireEvent.change(view.getByLabelText(/Start Date/i), { target: { value: '2026-10-01' } });
      fireEvent.change(view.getByLabelText(/End Date/i), { target: { value: '2026-10-15' } });
    });

    await act(async () => {
      fireEvent.click(view.getByText('Continue'));
    });

    assert.equal(createCalled, false, 'Onboarding must not call onCreateProject on duplicate');
    assert.equal(selectCalled, false, 'Onboarding must not call onSelectProject on duplicate');
    assert.ok(view.getByText(/already exists/i), 'Duplicate error displayed in OnboardingModal');
    // Still on Step 3 (New Project Name input still visible, did not advance to Step 4)
    assert.ok(view.getByPlaceholderText(/Q4 Product Launch/i), 'OnboardingModal must remain on Step 3');
    cleanup();
    console.log('✅ Test 8 passed: OnboardingModal does not advance to next step on duplicate project name.');
  }

  console.log('\n🎉 ALL STEP 3.3C PROJECT CREATION UI TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 3.3C UI TEST FAILED:', err);
  process.exit(1);
});
