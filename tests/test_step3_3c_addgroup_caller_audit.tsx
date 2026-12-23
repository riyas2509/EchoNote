/**
 * Step 3.3C Final Correction: addGroup() / onAddGroup() Caller Audit & Workspace Isolation Tests
 *
 * Covers:
 * A. HomeView quick-create duplicate rejection & success
 * B. HistoryDashboard "Create Project & Reassign" duplicate rejection (must NOT reassign) & success
 * C. AudioToTextView / TextToAudioView creation flow (onNewProject -> CreateProjectModal)
 * D. Workspace isolation (same name in different organizationId is allowed; same workspace is rejected)
 * E. Existing project schedule preservation on duplicate attempts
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
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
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
import { AuthStatus, AppWorkflow, type Project } from '../types';

async function runTests() {
  const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
  const { MemoryRouter } = await import('react-router-dom');
  const { default: HomeView } = await import('../components/HomeView');
  const { default: HistoryDashboard } = await import('../components/HistoryDashboard');
  const { default: Navigation } = await import('../components/Navigation');
  const { default: TextToAudioView } = await import('../components/TextToAudioView');
  const { default: AudioToTextView } = await import('../components/AudioToTextView');
  const { CreateProjectModal } = await import('../components/CreateProjectModal');

  let unhandledRejection: any = null;
  const onUnhandled = (reason: any) => {
    unhandledRejection = reason;
  };
  process.on('unhandledRejection', onUnhandled);

  console.log('================================================================================');
  console.log('Running Step 3.3C — addGroup() / onAddGroup() Caller Audit Regression Tests');
  console.log('================================================================================\n');

  try {
    // 1. HomeView duplicate rejection & successful quick-create
    {
      const view = render(
        <HomeView
          setTab={() => {}}
          authStatus={AuthStatus.LOGGED_IN}
          onAddGroup={async (name) => {
            if (name.toLowerCase() === 'alpha') {
              const err: any = new Error('A project named "Alpha" already exists in this workspace.');
              err.code = 'DUPLICATE_PROJECT_NAME';
              throw err;
            }
            return 'proj_home_new';
          }}
        />
      );

      // Open inline form
      act(() => {
        fireEvent.click(view.getByText('Initialize group'));
      });
      act(() => {
        fireEvent.change(view.getByPlaceholderText('Project Name...'), { target: { value: 'Alpha' } });
      });
      await act(async () => {
        fireEvent.click(view.getByLabelText('Confirm Create Project'));
      });

      assert.equal(unhandledRejection, null, 'HomeView duplicate must not cause unhandledRejection');
      assert.ok(view.getByTestId('home-create-project-error').textContent?.includes('already exists'));
      assert.equal((view.getByPlaceholderText('Project Name...') as HTMLInputElement).value, 'Alpha', 'Draft preserved');

      // Now submit a unique name -> succeeds and closes form
      act(() => {
        fireEvent.change(view.getByPlaceholderText('Project Name...'), { target: { value: 'Beta Home' } });
      });
      await act(async () => {
        fireEvent.click(view.getByLabelText('Confirm Create Project'));
      });

      assert.equal(view.queryByPlaceholderText('Project Name...'), null, 'Inline form closes on success');
      cleanup();
      console.log('✅ Test 1 passed: HomeView handles duplicate rejection safely and succeeds for unique names.');
    }

    // 2. HistoryDashboard "Create Project & Reassign" duplicate rejection & success
    {
      const updatedAudio: any[] = [];
      const notifications: any[] = [];
      const rec = {
        id: 'rec_1',
        fileName: 'standup.mp3',
        date: new Date().toISOString(),
        timestamp: Date.now(),
        sourceType: 'recorded',
        readStatus: 'not-read',
        group: 'General',
        transcript: [{ speaker: 'Speaker 1', timestamp: '00:00', text: 'Hello' }],
        summary: 'Summary',
        language: 'en-US',
        duration: 10,
      };

      const view = render(
        <HistoryDashboard
          audioHistory={[rec as any]}
          textHistory={[]}
          groups={['General', 'Alpha']}
          projects={[
            {
              id: 'proj_alpha',
              name: 'Alpha',
              userId: 'u1',
              ownerEmail: 'u1@example.com',
              members: [],
              createdAt: '2026-01-01T00:00:00.000Z',
              startDate: '2026-05-01',
              endDate: '2026-05-15',
            },
          ]}
          onDeleteAudio={() => {}}
          onDeleteText={() => {}}
          onUpdateAudio={(r) => updatedAudio.push(r)}
          onUpdateText={() => {}}
          onRestoreAudio={() => {}}
          onRestoreText={() => {}}
          onBulkDeleteAudio={() => {}}
          onBulkDeleteText={() => {}}
          onRenameGroup={() => {}}
          onDeleteGroup={() => {}}
          onAddGroup={async (name) => {
            if (name.toLowerCase() === 'alpha') {
              const err: any = new Error('A project named "Alpha" already exists in this workspace.');
              err.code = 'DUPLICATE_PROJECT_NAME';
              throw err;
            }
            return 'proj_hist_new';
          }}
          addNotification={(n: any) => notifications.push(n)}
          setTab={() => {}}
          authStatus={AuthStatus.LOGGED_IN}
          userProfile={{ id: 'u1', uid: 'u1', email: 'u1@example.com', plan: 'pro', thinkingLimit: 100, thinkingUsed: 0 } as any}
          usageStats={{ mode: 'user', plan: 'pro', minutesUsed: 0, minutesLimit: 100, thinkingUsed: 0, thinkingLimit: 100 } as any}
        />
      );

      // Drag rec_1 onto "+ New Project" target to open Create Project & Reassign modal
      const card = view.getByText('standup.mp3').closest('[draggable="true"]')!;
      const dropTarget = view.getByText('New Project').closest('button')!;

      act(() => {
        fireEvent.dragStart(card, { dataTransfer: { setData: () => {}, effectAllowed: 'move' } });
      });
      act(() => {
        fireEvent.drop(dropTarget, { dataTransfer: { getData: () => '' } });
      });

      const input = view.getByPlaceholderText(/Product Strategy/i);
      act(() => {
        fireEvent.change(input, { target: { value: 'Alpha' } });
      });

      await act(async () => {
        fireEvent.click(view.getByText('Create & Move Recording'));
      });

      assert.equal(unhandledRejection, null, 'HistoryDashboard duplicate must not cause unhandledRejection');
      assert.equal(updatedAudio.length, 0, 'Recording must NOT be reassigned when project creation fails');
      assert.equal(
        notifications.some((n) => n.title === 'Project Created & Recording Reassigned'),
        false,
        'Must NOT show success notification on duplicate rejection'
      );
      assert.ok(view.getByTestId('history-create-project-error').textContent?.includes('already exists'));
      assert.equal((view.getByPlaceholderText(/Product Strategy/i) as HTMLInputElement).value, 'Alpha');

      // Now enter a unique project name -> succeeds and reassigns
      act(() => {
        fireEvent.change(view.getByPlaceholderText(/Product Strategy/i), { target: { value: 'Gamma Drop' } });
      });
      await act(async () => {
        fireEvent.click(view.getByText('Create & Move Recording'));
      });

      assert.equal(updatedAudio.length, 1);
      assert.equal(updatedAudio[0].group, 'Gamma Drop');
      assert.equal(
        notifications.some((n) => n.title === 'Project Created & Recording Reassigned'),
        true
      );
      cleanup();
      console.log('✅ Test 2 passed: HistoryDashboard awaits onAddGroup, blocks reassignment on duplicate, and succeeds for unique names.');
    }

    // 3. Workspace isolation: same project name in a different org is allowed, same org is rejected
    {
      const existingProjects: Project[] = [
        {
          id: 'proj_org_a',
          name: 'Roadmap',
          userId: 'u1',
          ownerEmail: 'u1@example.com',
          organizationId: 'org_a',
          startDate: '2026-06-01',
          endDate: '2026-06-30',
          members: [],
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ];
      const orgASnapshot = JSON.stringify(existingProjects[0]);

      // In org_b -> "Roadmap" is NOT a duplicate
      const submittedOrgB: any[] = [];
      const viewOrgB = render(
        <CreateProjectModal
          isOpen={true}
          onClose={() => {}}
          organizationId="org_b"
          organizationName="Org B"
          existingProjects={existingProjects}
          onSubmit={async (vals) => {
            submittedOrgB.push(vals);
          }}
        />
      );
      act(() => {
        fireEvent.change(viewOrgB.getByLabelText('Project Name'), { target: { value: 'Roadmap' } });
        fireEvent.change(viewOrgB.getByLabelText('Project Start Date'), { target: { value: '2026-07-01' } });
      });
      await act(async () => {
        fireEvent.click(viewOrgB.getByTestId('btn-submit-create-project'));
      });
      assert.equal(submittedOrgB.length, 1, 'Same name in org_b must be allowed');
      assert.deepEqual(submittedOrgB[0], { name: 'Roadmap', startDate: '2026-07-01' });
      cleanup();

      // In org_a -> "roadmap" IS a duplicate and preserves org_a schedule
      let submittedOrgA = false;
      const viewOrgA = render(
        <CreateProjectModal
          isOpen={true}
          onClose={() => {}}
          organizationId="org_a"
          organizationName="Org A"
          existingProjects={existingProjects}
          onSubmit={async () => {
            submittedOrgA = true;
          }}
        />
      );
      act(() => {
        fireEvent.change(viewOrgA.getByLabelText('Project Name'), { target: { value: 'roadmap' } });
        fireEvent.change(viewOrgA.getByLabelText('Project Start Date'), { target: { value: '2026-08-01' } });
      });
      await act(async () => {
        fireEvent.click(viewOrgA.getByTestId('btn-submit-create-project'));
      });
      assert.equal(submittedOrgA, false, 'Same name in org_a must be rejected');
      assert.ok(viewOrgA.getByTestId('create-project-error').textContent?.includes('already exists'));
      assert.equal(JSON.stringify(existingProjects[0]), orgASnapshot, 'Existing org_a project schedule unchanged');
      cleanup();
      console.log('✅ Test 3 passed: Workspace isolation enforces duplicates per workspace and preserves schedules.');
    }

    // 4. Defensive null / undefined / empty-string return handling in HomeView & HistoryDashboard
    {
      for (const badResult of [null, undefined, ''] as any[]) {
        const homeView = render(
          <HomeView
            setTab={() => {}}
            authStatus={AuthStatus.LOGGED_IN}
            onAddGroup={(async () => badResult) as any}
          />
        );
        act(() => { fireEvent.click(homeView.getByText('Initialize group')); });
        act(() => { fireEvent.change(homeView.getByPlaceholderText('Project Name...'), { target: { value: 'Incomplete Proj' } }); });
        await act(async () => { fireEvent.click(homeView.getByLabelText('Confirm Create Project')); });

        assert.ok(homeView.getByPlaceholderText('Project Name...'), `HomeView must stay open when onAddGroup returns ${String(badResult)}`);
        assert.equal((homeView.getByPlaceholderText('Project Name...') as HTMLInputElement).value, 'Incomplete Proj');
        cleanup();

        const updatedAudio: any[] = [];
        const notifications: any[] = [];
        const rec = {
          id: 'rec_def_1',
          fileName: 'defensive.mp3',
          date: new Date().toISOString(),
          timestamp: Date.now(),
          sourceType: 'recorded',
          readStatus: 'not-read',
          group: 'General',
          transcript: [{ speaker: 'Speaker 1', timestamp: '00:00', text: 'Hello' }],
          summary: 'Summary',
          language: 'en-US',
          duration: 10,
        };
        const histView = render(
          <HistoryDashboard
            audioHistory={[rec as any]}
            textHistory={[]}
            groups={['General']}
            projects={[]}
            onDeleteAudio={() => {}}
            onDeleteText={() => {}}
            onUpdateAudio={(r) => updatedAudio.push(r)}
            onUpdateText={() => {}}
            onRestoreAudio={() => {}}
            onRestoreText={() => {}}
            onBulkDeleteAudio={() => {}}
            onBulkDeleteText={() => {}}
            onRenameGroup={() => {}}
            onDeleteGroup={() => {}}
            onAddGroup={(async () => badResult) as any}
            addNotification={(n: any) => notifications.push(n)}
            setTab={() => {}}
            authStatus={AuthStatus.LOGGED_IN}
            userProfile={{ id: 'u1', uid: 'u1', email: 'u1@example.com', plan: 'pro', thinkingLimit: 100, thinkingUsed: 0 } as any}
            usageStats={{ mode: 'user', plan: 'pro', minutesUsed: 0, minutesLimit: 100, thinkingUsed: 0, thinkingLimit: 100 } as any}
          />
        );
        const card = histView.getByText('defensive.mp3').closest('[draggable="true"]')!;
        const dropTarget = histView.getByText('New Project').closest('button')!;
        act(() => { fireEvent.dragStart(card, { dataTransfer: { setData: () => {}, effectAllowed: 'move' } }); });
        act(() => { fireEvent.drop(dropTarget, { dataTransfer: { getData: () => '' } }); });
        act(() => { fireEvent.change(histView.getByPlaceholderText(/Product Strategy/i), { target: { value: 'Defensive Drop' } }); });
        await act(async () => { fireEvent.click(histView.getByText('Create & Move Recording')); });

        assert.equal(updatedAudio.length, 0, `HistoryDashboard must NOT reassign when onAddGroup returns ${String(badResult)}`);
        assert.equal(notifications.some((n) => n.title === 'Project Created & Recording Reassigned'), false);
        assert.ok(histView.getByPlaceholderText(/Product Strategy/i), 'HistoryDashboard modal must remain open');
        cleanup();
      }
      console.log('✅ Test 4 passed: HomeView and HistoryDashboard defensively reject null/undefined/empty-string IDs.');
    }

    // 5. Navigation, TextToAudioView, and AudioToTextView modal-opening behavior
    {
      let navArgs: any[] = [];
      let navOpened = 0;
      const navView = render(
        <MemoryRouter>
          <Navigation
            currentTab={AppWorkflow.HOME}
            setTab={() => {}}
            groups={['General']}
            projects={[]}
            onSelectGroup={() => {}}
            onSelectProject={() => {}}
            selectedProjectId={null}
            onRenameGroup={() => {}}
            onDeleteGroup={() => {}}
            onInviteToProject={() => {}}
            selectedGroupFilter="All"
            authStatus={AuthStatus.LOGGED_IN}
            onSignInClick={() => {}}
            onAddGroup={(...args: any[]) => {
              navArgs = args;
              navOpened += 1;
            }}
            usageStats={{ mode: 'user', plan: 'pro', minutesUsed: 0, minutesLimit: 100, thinkingUsed: 0, thinkingLimit: 100 } as any}
            isCollapsed={false}
            setIsCollapsed={() => {}}
            isOpen={true}
            setIsOpen={() => {}}
          />
        </MemoryRouter>
      );
      act(() => { fireEvent.click(navView.getByLabelText('Create New Project')); });
      assert.equal(navOpened, 1);
      assert.equal(navArgs.length, 0, 'Navigation onAddGroup must be called with 0 arguments');
      cleanup();

      let textNewProjectCalls = 0;
      const textView = render(
        <TextToAudioView
          onSave={() => {}}
          projects={[{ id: 'p1', name: 'General', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' }]}
          authStatus={AuthStatus.LOGGED_IN}
          onNewProject={() => { textNewProjectCalls += 1; }}
          playbackStatus={'idle' as any}
          onPlay={() => {}}
          onPause={() => {}}
          onStop={() => {}}
          addNotification={() => {}}
        />
      );
      act(() => { fireEvent.click(textView.getAllByText('General')[0]); });
      act(() => { fireEvent.click(textView.getByText('Create New Project')); });
      assert.equal(textNewProjectCalls, 1, 'TextToAudioView Create New Project must call onNewProject');
      cleanup();

      let audioNewProjectCalls = 0;
      const audioView = render(
        <AudioToTextView
          onSave={() => {}}
          groups={['General']}
          projects={[{ id: 'p1', name: 'General', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' }]}
          onInviteToProject={() => {}}
          authStatus={AuthStatus.LOGGED_IN}
          onNewProject={() => { audioNewProjectCalls += 1; }}
          playbackStatus={'idle' as any}
          onPlay={() => {}}
          onPause={() => {}}
          onStop={() => {}}
          addNotification={() => {}}
          usageStats={{ mode: 'user', plan: 'pro', minutesUsed: 0, minutesLimit: 100, thinkingUsed: 0, thinkingLimit: 100 } as any}
          onDeductMinutes={() => {}}
          onSignInClick={() => {}}
          checkThinkingLimit={() => true}
          checkTranscriptionLimit={() => true}
          incrementThinkingUsage={async () => {}}
          incrementTranscriptionUsage={async () => {}}
        />
      );
      act(() => { fireEvent.click(audioView.getByText('Batch Queue Manager')); });
      act(() => { fireEvent.click(audioView.getAllByText('General')[0]); });
      act(() => { fireEvent.click(audioView.getByText('Create New Project')); });
      assert.equal(audioNewProjectCalls, 1, 'AudioToTextView Create New Project must call onNewProject');
      cleanup();
      console.log('✅ Test 5 passed: Navigation, TextToAudioView, and AudioToTextView open CreateProjectModal cleanly.');
    }

    console.log('\n🎉 ALL STEP 3.3C CALLER AUDIT & WORKSPACE ISOLATION TESTS PASSED!\n');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

runTests().catch((err) => {
  console.error('❌ STEP 3.3C CALLER AUDIT TEST FAILED:', err);
  process.exit(1);
});
