/**
 * Priority 3, Step 3.6, Phase 2 — Workstream 1
 * Typed API Wrapper & CollaborationDashboard UI Contract Tests
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React from 'react';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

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
defineGlobal('HTMLTextAreaElement', dom.window.HTMLTextAreaElement);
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

import {
  listProjectFollowUps,
  listFollowUpRecommendations,
  createFollowUpMeeting,
  updateFollowUpMeeting,
  confirmFollowUpMeeting,
  rescheduleFollowUpMeeting,
  cancelFollowUpMeeting,
  completeFollowUpMeeting,
} from '../lib/apiClient.ts';
import { AuthStatus, type FollowUpMeeting } from '../types.ts';
import { DemoWorkspaceProvider, DEMO_PROJECT_ID, DEMO_PROJECT_NAME } from '../lib/demoStateManager.tsx';

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.6 Workstream 1 — API Wrapper & Frontend Contract Tests');
  console.log('================================================================================\n');

  // 1. Typed API Wrapper Tests
  {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; contentType: string | null; body: any }> = [];

    const mockMeeting: FollowUpMeeting = {
      id: 'flw_1',
      projectId: 'p/1',
      relatedTaskIds: ['t1'],
      relatedExceptionIds: ['e1'],
      title: 'Sync',
      purpose: 'Align',
      generatedAgenda: '1. Auto',
      userAuthoredAgenda: '1. Custom',
      reason: 'Blocked',
      proposedParticipants: [{ email: 'a@example.com', name: 'Alice', status: 'invited' }],
      proposedStartTime: '2026-12-20T10:00:00.000Z',
      proposedEndTime: '2026-12-20T10:30:00.000Z',
      timezone: 'UTC',
      status: 'draft',
      provider: 'none',
      history: [],
      createdBy: 'u1',
      creatorName: 'U1',
      creatorEmail: 'u1@example.com',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers || {});
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, contentType: headers.get('Content-Type'), body });

      if (url.includes('/follow-ups/recommendations')) {
        return new Response(JSON.stringify({ success: true, projectId: 'p/1', count: 1, recommendations: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/follow-ups?')) {
        return new Response(
          JSON.stringify({
            success: true,
            projectId: 'p/1',
            count: 1,
            counts: {
              total: 1,
              draft: 1,
              proposed: 0,
              awaiting_confirmation: 0,
              scheduled: 0,
              reschedule_requested: 0,
              completed: 0,
              cancelled: 0,
              failed: 0,
            },
            meetings: [mockMeeting],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ success: true, message: 'ok', meeting: mockMeeting }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    try {
      const listRes = await listProjectFollowUps('p/1', { status: 'draft' });
      assert.equal(calls[0].url, '/api/projects/p%2F1/follow-ups?status=draft');
      assert.equal(calls[0].method, 'GET');
      assert.equal(listRes.meetings.length, 1);
      assert.equal(listRes.meetings[0].id, 'flw_1');

      await listFollowUpRecommendations('p/1');
      assert.equal(calls[1].url, '/api/projects/p%2F1/follow-ups/recommendations');
      assert.equal(calls[1].method, 'GET');

      await createFollowUpMeeting('p/1', {
        title: 'Sync',
        customAgenda: 'Custom items',
        participants: ['a@example.com'],
        taskIds: ['t1'],
      });
      assert.equal(calls[2].url, '/api/projects/p%2F1/follow-ups');
      assert.equal(calls[2].method, 'POST');
      assert.equal(calls[2].contentType, 'application/json');
      assert.deepEqual(calls[2].body.participants, ['a@example.com']);
      assert.equal(calls[2].body.customAgenda, 'Custom items');

      await updateFollowUpMeeting('m/1', { title: 'Updated' });
      assert.equal(calls[3].url, '/api/follow-ups/m%2F1');
      assert.equal(calls[3].method, 'PATCH');
      assert.equal(calls[3].body.title, 'Updated');

      await confirmFollowUpMeeting('m/1');
      assert.equal(calls[4].url, '/api/follow-ups/m%2F1/confirm');
      assert.equal(calls[4].method, 'POST');
      assert.equal(calls[4].body.userConfirmed, true);

      await rescheduleFollowUpMeeting('m/1', {
        newStartTime: '2026-12-21T10:00:00.000Z',
        newEndTime: '2026-12-21T10:30:00.000Z',
        reason: 'Conflict',
      });
      assert.equal(calls[5].url, '/api/follow-ups/m%2F1/reschedule');
      assert.equal(calls[5].method, 'POST');
      assert.equal(calls[5].body.newStartTime, '2026-12-21T10:00:00.000Z');
      assert.equal(calls[5].body.newEndTime, '2026-12-21T10:30:00.000Z');
      assert.equal(calls[5].body.newProposedStartTime, undefined);

      await cancelFollowUpMeeting('m/1', 'No longer needed');
      assert.equal(calls[6].url, '/api/follow-ups/m%2F1/cancel');
      assert.equal(calls[6].method, 'POST');
      assert.equal(calls[6].body.reason, 'No longer needed');

      await completeFollowUpMeeting('m/1', 'Resolved');
      assert.equal(calls[7].url, '/api/follow-ups/m%2F1/complete');
      assert.equal(calls[7].method, 'POST');
      assert.equal(calls[7].body.outcomeNotes, 'Resolved');
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 1 passed: All 8 Step 3.6 typed API wrappers verified.');
  }

  // 2. CollaborationDashboard UI: list loading (meetings), card rendering, reasoning button, create & reschedule payloads, Demo Mode
  {
    const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
    const { Toaster } = await import('sonner');
    const { CollaborationDashboard } = await import('../components/CollaborationDashboard.tsx');

    const origFetch = globalThis.fetch;
    const apiCalls: Array<{ url: string; method: string; body: any }> = [];

    const scheduledMeetingWithTask: FollowUpMeeting = {
      id: 'flw_sched_1',
      projectId: 'proj_ui_1',
      relatedTaskIds: ['task_1'],
      relatedExceptionIds: ['ex_1'],
      title: 'Scheduled Blocker Sync',
      purpose: 'Resolve blocker',
      generatedAgenda: '1. Auto generated item',
      userAuthoredAgenda: '1. User authored custom item',
      reason: 'Blocked task',
      proposedParticipants: [
        { email: 'alice@example.com', name: 'Alice Smith', status: 'invited' },
      ],
      proposedStartTime: '2026-12-20T10:00:00.000Z',
      proposedEndTime: '2026-12-20T10:30:00.000Z',
      timezone: 'UTC',
      status: 'scheduled',
      provider: 'none',
      history: [{ id: 'h1', action: 'created', performedBy: 'u1', performedByName: 'Owner', performedByEmail: 'owner@example.com', timestamp: '2026-12-01T00:00:00.000Z' }],
      createdBy: 'u1',
      creatorName: 'Owner',
      creatorEmail: 'owner@example.com',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    // Null-safety test meeting (missing/empty relatedTaskIds)
    const scheduledMeetingNoTasks: any = {
      ...scheduledMeetingWithTask,
      id: 'flw_sched_2',
      title: 'Scheduled General Sync',
      relatedTaskIds: undefined,
      relatedExceptionIds: [],
      proposedParticipants: [],
      userAuthoredAgenda: null,
    };

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(init.body) : undefined;
      apiCalls.push({ url, method, body });

      if (url.includes('/api/projects/proj_ui_1/follow-ups/recommendations')) {
        return new Response(
          JSON.stringify({
            success: true,
            projectId: 'proj_ui_1',
            count: 1,
            recommendations: [
              {
                id: 'rec_1',
                category: 'exception_review',
                urgency: 'high',
                title: 'Review critical obstacle',
                reason: 'Unresolved critical exception',
                suggestedTaskIds: ['task_1'],
                suggestedExceptionIds: ['ex_1'],
                participants: ['alice@example.com'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/projects/proj_ui_1/follow-ups') && method === 'GET') {
        return new Response(
          JSON.stringify({
            success: true,
            projectId: 'proj_ui_1',
            count: 2,
            counts: {
              total: 2,
              draft: 0,
              proposed: 0,
              awaiting_confirmation: 0,
              scheduled: 2,
              reschedule_requested: 0,
              completed: 0,
              cancelled: 0,
              failed: 0,
            },
            meetings: [scheduledMeetingWithTask, scheduledMeetingNoTasks],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/projects/proj_ui_1/members')) {
        return new Response(
          JSON.stringify({
            success: true,
            members: [
              { uid: 'u1', email: 'owner@example.com', displayName: 'Owner', role: 'owner' },
              { uid: 'u2', email: 'alice@example.com', displayName: 'Alice Smith', role: 'editor' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/follow-ups/flw_sched_1/reschedule')) {
        return new Response(
          JSON.stringify({ success: true, message: 'Rescheduled', meeting: scheduledMeetingWithTask }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/projects/proj_ui_1/follow-ups') && method === 'POST') {
        return new Response(
          JSON.stringify({ success: true, message: 'Created', meeting: scheduledMeetingWithTask }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ success: true, tasks: [], exceptions: [], meetings: [], recommendations: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    try {
      const proj: any = {
        id: 'proj_ui_1',
        name: 'UI Contract Project',
        userId: 'u1',
        ownerEmail: 'owner@example.com',
        members: [],
        createdAt: '',
      };

      const view = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Toaster),
          React.createElement(CollaborationDashboard, {
            authStatus: AuthStatus.LOGGED_IN,
            userProfile: { id: 'u1', uid: 'u1', email: 'owner@example.com', displayName: 'Owner' },
            projects: [proj],
            activeGroup: proj.name,
            selectedProjectId: proj.id,
            audioHistory: [],
            textHistory: [],
            onSelectGroup: () => {},
            onInviteToProject: () => {},
            onNavigateToHistory: () => {},
            setTab: () => {},
          } as any)
        )
      );

      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      // Switch to Intelligence -> Follow-ups tab
      const intelligenceBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Intelligence')
      );
      assert.ok(intelligenceBtn, 'Intelligence section button must exist');
      await act(async () => {
        fireEvent.click(intelligenceBtn);
        await new Promise((r) => setTimeout(r, 20));
      });

      const followUpsTabBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Follow-ups')
      );
      assert.ok(followUpsTabBtn, 'Follow-ups tab button must exist');
      await act(async () => {
        fireEvent.click(followUpsTabBtn);
        await new Promise((r) => setTimeout(r, 40));
      });

      const htmlText = view.container.textContent || '';
      assert.ok(htmlText.includes('Scheduled Blocker Sync'), 'meetings[] must populate follow-ups list');
      assert.ok(htmlText.includes('1 Task(s)'), 'relatedTaskIds badge must render');
      assert.ok(htmlText.includes('1 Exception(s)'), 'relatedExceptionIds badge must render');
      assert.ok(htmlText.includes('Alice Smith'), 'proposedParticipants must render');
      assert.ok(htmlText.includes('1. User authored custom item'), 'userAuthoredAgenda must render');
      assert.ok(htmlText.includes('1. Auto generated item'), 'generatedAgenda must remain preserved and rendered');
      assert.ok(htmlText.includes('1 participant(s)'), 'recommendation rec.participants count must render');
      assert.ok(htmlText.includes('Unresolved critical exception'), 'recommendation rec.reason must render');
      assert.ok(htmlText.includes('awaiting confirmation'), 'awaiting_confirmation filter tab must render');
      assert.ok(htmlText.includes('failed'), 'failed filter tab must render');

      // Reasoning button must render for scheduledMeetingWithTask (and not throw for scheduledMeetingNoTasks)
      const reasoningBtns = Array.from(view.container.querySelectorAll('button')).filter((b) =>
        b.textContent?.includes('Complete Reasoning...')
      );
      assert.equal(reasoningBtns.length, 1, 'Complete Reasoning... button must render for scheduled meeting with relatedTaskIds');

      // Test Reschedule modal submits newStartTime / newEndTime
      const rescheduleBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Reschedule...')
      );
      assert.ok(rescheduleBtn, 'Reschedule... button must exist');
      await act(async () => {
        fireEvent.click(rescheduleBtn);
      });
      const confirmReschedBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Confirm Reschedule')
      );
      assert.ok(confirmReschedBtn, 'Confirm Reschedule button must exist');
      await act(async () => {
        fireEvent.click(confirmReschedBtn);
        await new Promise((r) => setTimeout(r, 20));
      });

      const reschedCall = apiCalls.find((c) => c.url.includes('/reschedule') && c.method === 'POST');
      assert.ok(reschedCall, 'Reschedule API call must be made');
      assert.ok(reschedCall.body.newStartTime, 'Reschedule body must include newStartTime');
      assert.equal(reschedCall.body.newProposedStartTime, undefined, 'Reschedule body must not send newProposedStartTime');

      // Test Create Follow-up modal submits participants and customAgenda
      const scheduleBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('New Follow-up Draft')
      );
      assert.ok(scheduleBtn, 'New Follow-up Draft button must exist');
      await act(async () => {
        fireEvent.click(scheduleBtn);
      });

      const titleInput = view.container.querySelector('input[placeholder*="Follow-up:"]') as HTMLInputElement;
      const agendaTextarea = view.container.querySelector('textarea[placeholder*="automatically generate"]') as HTMLTextAreaElement;
      assert.ok(titleInput && agendaTextarea, 'Create modal inputs must exist');

      await act(async () => {
        fireEvent.change(titleInput, { target: { value: 'UI Created Meeting' } });
        fireEvent.change(agendaTextarea, { target: { value: 'Custom UI Agenda' } });
      });

      const createSubmitBtn = Array.from(view.container.querySelectorAll('button')).find(
        (b) => b.getAttribute('type') === 'submit' && b.textContent?.includes('Create Draft')
      );
      assert.ok(createSubmitBtn, 'Create Draft submit button must exist');
      await act(async () => {
        fireEvent.click(createSubmitBtn);
        await new Promise((r) => setTimeout(r, 20));
      });

      const createCall = apiCalls.find((c) => c.url === '/api/projects/proj_ui_1/follow-ups' && c.method === 'POST');
      assert.ok(createCall, 'Create API call must be made');
      assert.equal(createCall.body.customAgenda, 'Custom UI Agenda');
      assert.ok(Array.isArray(createCall.body.participants) && createCall.body.participants.includes('owner@example.com'));
      assert.equal(createCall.body.participantEmails, undefined);
      assert.equal(createCall.body.agenda, undefined);

      cleanup();

      // 3. Demo Mode preservation check
      const callsBeforeDemo = apiCalls.length;
      const demoProj: any = {
        id: DEMO_PROJECT_ID,
        name: DEMO_PROJECT_NAME,
        userId: 'demo',
        isDemo: true,
        members: [],
        createdAt: '',
      };
      const demoView = render(
        React.createElement(
          DemoWorkspaceProvider,
          { initialActive: true },
          React.createElement(Toaster),
          React.createElement(CollaborationDashboard, {
            authStatus: AuthStatus.LOGGED_IN,
            userProfile: { id: 'demo-user', uid: 'demo-user', email: 'demo@example.com', displayName: 'Demo' },
            projects: [demoProj],
            activeGroup: demoProj.name,
            selectedProjectId: demoProj.id,
            audioHistory: [],
            textHistory: [],
            onSelectGroup: () => {},
            onInviteToProject: () => {},
            onNavigateToHistory: () => {},
            setTab: () => {},
          } as any)
        )
      );
      const demoIntelBtn = Array.from(demoView.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Intelligence')
      );
      if (demoIntelBtn) {
        await act(async () => {
          fireEvent.click(demoIntelBtn);
          await new Promise((r) => setTimeout(r, 15));
        });
      }
      const demoFollowUpsTab = Array.from(demoView.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Follow-ups')
      );
      assert.ok(demoFollowUpsTab, 'Demo Follow-ups tab button must exist');
      await act(async () => {
        fireEvent.click(demoFollowUpsTab);
        await new Promise((r) => setTimeout(r, 20));
      });
      const demoText = demoView.container.textContent || '';
      assert.ok(
        demoText.includes('API Migration Blockers Review'),
        'Demo Mode must render demoContext.demoFollowUps'
      );
      assert.ok(demoText.includes('2 Task(s)'), 'Demo Mode must render relatedTaskIds');
      assert.ok(demoText.includes('1 Exception(s)'), 'Demo Mode must render relatedExceptionIds');
      assert.ok(demoText.includes('Sarah Connor'), 'Demo Mode must render proposedParticipants');
      const demoCalls = apiCalls.slice(callsBeforeDemo).filter((c) => c.url.includes('/follow-ups'));
      assert.equal(demoCalls.length, 0, 'Demo Mode must not call live /follow-ups endpoints');
      cleanup();
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 2 passed: CollaborationDashboard list loading, rendering, payloads, reasoning button, and Demo Mode verified.');
  }

  console.log('\n================================================================================');
  console.log('ALL STEP 3.6 WORKSTREAM 1 WRAPPER & UI CONTRACT TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
