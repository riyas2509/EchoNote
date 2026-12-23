/**
 * Priority 3, Step 3.4: Reusable Template Hardening & Client Wrapper Cleanup Tests
 *
 * Tests:
 * 1. API wrapper contracts (listProjectTaskTemplates, createProjectTaskTemplate)
 * 2. Live HTTP route validation (POST /api/projects/:projectId/task-templates, PATCH /api/task-templates/:templateId, PATCH /api/templates/:templateId)
 * 3. Defensive validation during template application (POST /api/projects/:projectId/task-templates/:templateId/apply)
 * 4. CollaborationDashboard UI regression (browsing, creating, error states, stale project switch isolation)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');
const { JSDOM } = require('jsdom');

process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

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

import { listProjectTaskTemplates, createProjectTaskTemplate } from '../lib/apiClient.ts';
import { AuthStatus } from '../types.ts';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;

if (!admin.apps.length) {
  admin.initializeApp({ projectId: 'echonote-2509' });
}
const db = admin.firestore();

async function getEmulatorToken(email: string, password: string, displayName: string) {
  let res = await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
  });
  let data: any = await res.json();
  if (!res.ok && data?.error?.message === 'EMAIL_EXISTS') {
    res = await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    data = await res.json();
  }
  if (!res.ok) throw new Error(`Auth Emulator error for ${email}: ${JSON.stringify(data)}`);
  return { uid: data.localId as string, idToken: data.idToken as string, email };
}

async function api(method: string, urlPath: string, token: string | null, body?: any) {
  const res = await fetch(`http://localhost:3000${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.4 — Reusable Template Hardening & Client Wrapper Cleanup Tests');
  console.log('================================================================================\n');

  // 1. API Wrapper Contract Tests
  {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; headers: any; body: any }> = [];

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers || {});
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, headers: headers.get('Content-Type'), body });

      if (url.includes('err_400')) {
        return new Response(JSON.stringify({ error: 'Bad Request', message: 'Invalid template offset' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('bad_json')) {
        return new Response('<html>not json</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      if (url.includes('net_err')) {
        throw new TypeError('Failed to fetch');
      }

      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            success: true,
            projectId: 'proj/1',
            organizationId: null,
            templates: [{ id: 'tpl_1', name: 'T1', scope: 'project', tasks: [], createdBy: 'u1', createdAt: '', updatedAt: '' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          message: 'Task template created successfully.',
          template: { id: 'tpl_new', name: body.name, scope: body.scope || 'project', tasks: body.tasks, createdBy: 'u1', createdAt: '', updatedAt: '' },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    try {
      const listRes = await listProjectTaskTemplates('proj/with space');
      assert.equal(calls[0].method, 'GET');
      assert.equal(calls[0].url, '/api/projects/proj%2Fwith%20space/task-templates');
      assert.equal(listRes.templates.length, 1);

      const createRes = await createProjectTaskTemplate('proj/with space', {
        name: 'Sprint Template',
        description: 'Desc',
        scope: 'project',
        tasks: [{ id: 't1', title: 'Task 1', priority: 'high', startOffsetDays: 0, dueOffsetDays: 2 }],
      });
      assert.equal(calls[1].method, 'POST');
      assert.equal(calls[1].url, '/api/projects/proj%2Fwith%20space/task-templates');
      assert.equal(calls[1].headers, 'application/json');
      assert.equal(calls[1].body.name, 'Sprint Template');
      assert.equal(createRes.template.id, 'tpl_new');

      await assert.rejects(() => listProjectTaskTemplates('err_400'), /Invalid template offset/);
      await assert.rejects(() => listProjectTaskTemplates('net_err'), /Unable to reach EchoNote API|Failed to fetch/);
      await assert.rejects(() => listProjectTaskTemplates('bad_json'), /Unexpected non-JSON|JSON/i);
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 1 passed: listProjectTaskTemplates and createProjectTaskTemplate contracts verified.');
  }

  // 2. Live HTTP Route Validation & Application Tests
  const ts = Date.now();
  const owner = await getEmulatorToken(`s34_owner_${ts}@example.com`, 'Pass1234!', 'Step 3.4 Owner');
  await db.collection('users').doc(owner.uid).set({ uid: owner.uid, email: owner.email, displayName: 'Step 3.4 Owner', status: 'active' });

  const projectId = `proj_s34_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Step 3.4 Template Project',
    userId: owner.uid,
    ownerEmail: owner.email,
    organizationId: null,
    members: [],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${owner.uid}_${projectId}`).set({
    id: `${owner.uid}_${projectId}`,
    projectId,
    userId: owner.uid,
    role: 'admin',
    email: owner.email,
    displayName: 'Step 3.4 Owner',
  });

  // 2a. Valid omitted, zero, and ordered offsets
  let validTemplateId = '';
  {
    const rValid = await api('POST', `/api/projects/${projectId}/task-templates`, owner.idToken, {
      name: 'Valid Hardened Template',
      tasks: [
        { id: 't_omitted', title: 'Omitted offsets', priority: 'medium' },
        { id: 't_zero', title: 'Zero offsets', priority: 'high', startOffsetDays: 0, dueOffsetDays: 0 },
        { id: 't_ordered', title: 'Ordered offsets', priority: 'low', startOffsetDays: 1, dueOffsetDays: 36500, prerequisiteTemplateItemIds: ['t_zero'] },
      ],
    });
    assert.equal(rValid.status, 201, `Expected 201, got ${rValid.status}: ${JSON.stringify(rValid.data)}`);
    validTemplateId = rValid.data.template.id;

    const rList = await api('GET', `/api/projects/${projectId}/task-templates`, owner.idToken);
    assert.equal(rList.status, 200);
    assert.ok(rList.data.templates.some((t: any) => t.id === validTemplateId));
    console.log('✅ Test 2 passed: Valid omitted, zero, and ordered offsets (up to 36500) accepted.');
  }

  // 2b. Reject all malformed / out-of-range / reversed offsets on POST and PATCH
  {
    const invalidOffsetCases: Array<{ label: string; startOffsetDays?: any; dueOffsetDays?: any }> = [
      { label: 'negative start', startOffsetDays: -1, dueOffsetDays: 2 },
      { label: 'negative due', startOffsetDays: 0, dueOffsetDays: -5 },
      { label: 'fractional start', startOffsetDays: 1.5, dueOffsetDays: 3 },
      { label: 'fractional due', startOffsetDays: 0, dueOffsetDays: 2.25 },
      { label: 'null start', startOffsetDays: null, dueOffsetDays: 2 },
      { label: 'unsafe integer', startOffsetDays: 0, dueOffsetDays: Number.MAX_SAFE_INTEGER + 1 },
      { label: '> 36500', startOffsetDays: 0, dueOffsetDays: 36501 },
      { label: 'boolean true', startOffsetDays: true, dueOffsetDays: 2 },
      { label: 'boolean false', startOffsetDays: false, dueOffsetDays: 2 },
      { label: 'empty string', startOffsetDays: '', dueOffsetDays: 2 },
      { label: 'whitespace string', startOffsetDays: '   ', dueOffsetDays: 2 },
      { label: 'numeric string', startOffsetDays: '1', dueOffsetDays: 2 },
      { label: 'array', startOffsetDays: [], dueOffsetDays: 2 },
      { label: 'non-empty array', startOffsetDays: [1], dueOffsetDays: 2 },
      { label: 'object', startOffsetDays: { days: 1 }, dueOffsetDays: 2 },
      { label: 'reversed offsets', startOffsetDays: 5, dueOffsetDays: 2 },
    ];

    for (const c of invalidOffsetCases) {
      const postRes = await api('POST', `/api/projects/${projectId}/task-templates`, owner.idToken, {
        name: `Bad ${c.label}`,
        tasks: [{ id: 't1', title: 'Bad Task', priority: 'medium', startOffsetDays: c.startOffsetDays, dueOffsetDays: c.dueOffsetDays }],
      });
      assert.equal(postRes.status, 400, `POST should reject ${c.label} with 400, got ${postRes.status}`);

      const patchTaskTplRes = await api('PATCH', `/api/task-templates/${validTemplateId}`, owner.idToken, {
        tasks: [{ id: 't1', title: 'Bad Task', priority: 'medium', startOffsetDays: c.startOffsetDays, dueOffsetDays: c.dueOffsetDays }],
      });
      assert.equal(patchTaskTplRes.status, 400, `PATCH /api/task-templates should reject ${c.label} with 400`);

      const patchTplRes = await api('PATCH', `/api/templates/${validTemplateId}`, owner.idToken, {
        tasks: [{ id: 't1', title: 'Bad Task', priority: 'medium', startOffsetDays: c.startOffsetDays, dueOffsetDays: c.dueOffsetDays }],
      });
      assert.equal(patchTplRes.status, 400, `PATCH /api/templates should reject ${c.label} with 400`);
    }
    console.log('✅ Test 3 passed: POST and PATCH routes reject all malformed, non-number, unsafe, >36500, and reversed offsets.');
  }

  // 2b-extra. POST /api/templates validation + zero Firestore writes on invalid offsets
  {
    const beforeSnap = await db.collection('taskTemplates').where('createdBy', '==', owner.uid).get();
    const countBefore = beforeSnap.size;

    const validTplRes = await api('POST', '/api/templates', owner.idToken, {
      name: `Custom API Template ${ts}`,
      scope: 'project',
      projectId,
      tasks: [
        { id: 'ct_1', title: 'Omitted Offsets', priority: 'medium' },
        { id: 'ct_2', title: 'Zero & Ordered', priority: 'high', startOffsetDays: 0, dueOffsetDays: 36500 },
      ],
    });
    assert.equal(validTplRes.status, 201, `Expected 201 for valid POST /api/templates, got ${validTplRes.status}: ${JSON.stringify(validTplRes.data)}`);
    assert.ok(validTplRes.data.template?.id);

    const afterValidSnap = await db.collection('taskTemplates').where('createdBy', '==', owner.uid).get();
    assert.equal(afterValidSnap.size, countBefore + 1);

    const badCases: Array<{ label: string; startOffsetDays?: any; dueOffsetDays?: any }> = [
      { label: 'boolean true', startOffsetDays: true, dueOffsetDays: 2 },
      { label: 'null', startOffsetDays: null, dueOffsetDays: 2 },
      { label: 'whitespace string', startOffsetDays: '   ', dueOffsetDays: 2 },
      { label: 'numeric string', startOffsetDays: '3', dueOffsetDays: 5 },
      { label: 'array', startOffsetDays: [1], dueOffsetDays: 2 },
      { label: 'negative', startOffsetDays: -1, dueOffsetDays: 2 },
      { label: 'fractional', startOffsetDays: 1.5, dueOffsetDays: 3 },
      { label: 'unsafe integer', startOffsetDays: 0, dueOffsetDays: Number.MAX_SAFE_INTEGER + 1 },
      { label: '> 36500', startOffsetDays: 0, dueOffsetDays: 36501 },
      { label: 'reversed', startOffsetDays: 6, dueOffsetDays: 2 },
    ];

    for (const c of badCases) {
      const badRes = await api('POST', '/api/templates', owner.idToken, {
        name: `Invalid API Template ${c.label}`,
        scope: 'project',
        projectId,
        tasks: [{ id: 'bad_1', title: 'Bad Offset', priority: 'medium', startOffsetDays: c.startOffsetDays, dueOffsetDays: c.dueOffsetDays }],
      });
      assert.equal(badRes.status, 400, `POST /api/templates should reject ${c.label} with 400, got ${badRes.status}`);
    }

    const afterBadSnap = await db.collection('taskTemplates').where('createdBy', '==', owner.uid).get();
    assert.equal(afterBadSnap.size, countBefore + 1, 'Invalid POST /api/templates requests must not create Firestore documents');
    console.log('✅ Test 3b passed: POST /api/templates validates offsets and writes zero Firestore docs on 400.');
  }

  // 2c. Defensive validation during template application (legacy corrupted Firestore docs + invalid base dates)
  {
    const badApplyCases = [
      { id: `tpl_bad_type_${ts}`, tasks: [{ id: 't1', title: 'Legacy Str', priority: 'medium', startOffsetDays: '2', dueOffsetDays: 5 }] },
      { id: `tpl_bad_neg_${ts}`, tasks: [{ id: 't1', title: 'Legacy Neg', priority: 'medium', startOffsetDays: -1, dueOffsetDays: 3 }] },
      { id: `tpl_bad_range_${ts}`, tasks: [{ id: 't1', title: 'Legacy Big', priority: 'medium', startOffsetDays: 0, dueOffsetDays: 40000 }] },
      { id: `tpl_bad_rev_${ts}`, tasks: [{ id: 't1', title: 'Legacy Rev', priority: 'medium', startOffsetDays: 10, dueOffsetDays: 4 }] },
    ];

    for (const tc of badApplyCases) {
      await db.collection('taskTemplates').doc(tc.id).set({
        id: tc.id,
        name: tc.id,
        scope: 'project',
        projectId,
        organizationId: null,
        tasks: tc.tasks,
        createdBy: owner.uid,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const applyRes = await api('POST', `/api/projects/${projectId}/task-templates/${tc.id}/apply`, owner.idToken, {
        anchorDate: '2026-06-01',
      });
      assert.equal(applyRes.status, 400, `Expected 400 for malformed stored template ${tc.id}, got ${applyRes.status}`);
    }

    // Invalid base date & overflow date arithmetic
    const badAnchor = await api('POST', `/api/projects/${projectId}/task-templates/${validTemplateId}/apply`, owner.idToken, {
      anchorDate: 'not-a-real-date',
    });
    assert.equal(badAnchor.status, 400);

    const overflowAnchor = await api('POST', `/api/projects/${projectId}/task-templates/${validTemplateId}/apply`, owner.idToken, {
      anchorDate: '+275760-09-13',
    });
    assert.equal(overflowAnchor.status, 400);

    // Zero tasks created across all failed apply calls
    const tasksAfterFailedApply = await db.collection('tasks').where('projectId', '==', projectId).get();
    assert.equal(tasksAfterFailedApply.size, 0, 'Failed apply attempts must create zero tasks');

    // Valid apply works with prerequisite remapping and accurate relative dates
    const goodApply = await api('POST', `/api/projects/${projectId}/task-templates/${validTemplateId}/apply`, owner.idToken, {
      anchorDate: '2026-06-01',
    });
    assert.equal(goodApply.status, 201, `Expected 201 for valid apply, got ${goodApply.status}: ${JSON.stringify(goodApply.data)}`);
    assert.equal(goodApply.data.createdTasksCount, 3);
    const zeroTask = goodApply.data.tasks.find((t: any) => t.title === 'Zero offsets');
    const orderedTask = goodApply.data.tasks.find((t: any) => t.title === 'Ordered offsets');
    assert.equal(zeroTask.startDate, '2026-06-01');
    assert.equal(zeroTask.dueDate, '2026-06-01');
    assert.equal(orderedTask.startDate, '2026-06-02');
    assert.deepEqual(orderedTask.prerequisiteTaskIds, [zeroTask.id]);
    console.log('✅ Test 4 passed: Apply defensively rejects corrupted templates/dates with 0 tasks written, and valid apply works.');
  }

  // 3. CollaborationDashboard UI regression tests (browsing, creation, error states, stale project switch)
  {
    const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
    const { Toaster } = await import('sonner');
    const { CollaborationDashboard } = await import('../components/CollaborationDashboard.tsx');

    const origFetch = globalThis.fetch;
    let resolveProjAGet!: (r: Response) => void;
    let projAGetPending = new Promise<Response>((res) => {
      resolveProjAGet = res;
    });

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method || 'GET';

      if (url.includes('/api/projects/proj_ui_a/task-templates') && method === 'GET') {
        return projAGetPending;
      }
      if (url.includes('/api/projects/proj_ui_b/task-templates') && method === 'GET') {
        return new Response(
          JSON.stringify({
            success: true,
            projectId: 'proj_ui_b',
            organizationId: null,
            templates: [{ id: 'tpl_b', name: 'Project B Template', scope: 'project', tasks: [{ id: 't1', title: 'B1', priority: 'medium' }], createdBy: 'u1', createdAt: '', updatedAt: '' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/projects/proj_ui_b/task-templates') && method === 'POST') {
        const body = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            success: true,
            message: 'Created',
            template: { id: 'tpl_b_new', name: body.name, scope: body.scope, tasks: body.tasks, createdBy: 'u1', createdAt: '', updatedAt: '' },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/projects/proj_ui_net_err/task-templates')) {
        throw new TypeError('Network failure');
      }
      return new Response(JSON.stringify({ success: true, tasks: [], exceptions: [], meetings: [], recommendations: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    try {
      const projA: any = { id: 'proj_ui_a', name: 'Project A', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' };
      const projB: any = { id: 'proj_ui_b', name: 'Project B', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' };
      const projErr: any = { id: 'proj_ui_net_err', name: 'Project Err', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' };

      const commonProps: any = {
        authStatus: AuthStatus.LOGGED_IN,
        userProfile: { id: 'u1', uid: 'u1', email: 'u1@example.com', displayName: 'U1' },
        audioHistory: [],
        textHistory: [],
        onSelectGroup: () => {},
        onInviteToProject: () => {},
        onNavigateToHistory: () => {},
        setTab: () => {},
      };

      const view = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Toaster),
          React.createElement(CollaborationDashboard, { ...commonProps, projects: [projA, projB, projErr], activeGroup: 'Project A', selectedProjectId: projA.id })
        )
      );

      // Open Templates modal on Project A (GET is pending)
      act(() => {
        fireEvent.click(view.getByTitle('Browse and apply reusable task templates'));
      });

      // Switch to Project B before Project A GET resolves
      await act(async () => {
        view.rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster),
            React.createElement(CollaborationDashboard, { ...commonProps, projects: [projA, projB, projErr], activeGroup: 'Project B', selectedProjectId: projB.id })
          )
        );
      });
      act(() => {
        fireEvent.click(view.getByTitle('Browse and apply reusable task templates'));
      });
      await act(async () => {
        await Promise.resolve();
      });

      // Now resolve stale Project A GET -> must NOT overwrite Project B's template list
      await act(async () => {
        resolveProjAGet(
          new Response(
            JSON.stringify({
              success: true,
              projectId: 'proj_ui_a',
              organizationId: null,
              templates: [{ id: 'tpl_a', name: 'Stale Project A Template', scope: 'project', tasks: [], createdBy: 'u1', createdAt: '', updatedAt: '' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
        await Promise.resolve();
      });

      assert.ok(view.getByText('Project B Template'), 'Project B template must be displayed');
      assert.equal(view.queryByText('Stale Project A Template'), null, 'Stale Project A template must not leak into Project B');

      // Switch to Project Err -> network failure shows visible error toast & restores loading state
      await act(async () => {
        view.rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster),
            React.createElement(CollaborationDashboard, { ...commonProps, projects: [projA, projB, projErr], activeGroup: 'Project Err', selectedProjectId: projErr.id })
          )
        );
      });
      await act(async () => {
        fireEvent.click(view.getByTitle('Browse and apply reusable task templates'));
      });
      await act(async () => {
        await Promise.resolve();
      });
      assert.ok(document.body.textContent?.includes('Unable to reach EchoNote API') || document.body.textContent?.includes('Failed to load'), 'Visible error shown on network failure');
      cleanup();
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 5 passed: CollaborationDashboard template browsing, error toast, and stale project switch isolation verified.');
  }

  console.log('\n🎉 ALL STEP 3.4 TEMPLATE HARDENING & WRAPPER CLEANUP TESTS PASSED!\n');
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ STEP 3.4 TEST FAILED:', err);
    process.exit(1);
  });
