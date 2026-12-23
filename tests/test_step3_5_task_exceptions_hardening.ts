/**
 * Priority 3, Step 3.5: Task Exception Handling Remediation & Hardening Suite
 *
 * Exercises:
 * - Live Express routes in server.ts
 * - Firebase Auth & Firestore Emulators (including Firestore Security Rules)
 * - Typed API wrappers in lib/apiClient.ts
 * - CollaborationDashboard UI project-switch isolation, error handling, and permission gating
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

import {
  listProjectTaskExceptions,
  getTaskExceptionDetail,
  createTaskException,
  updateTaskException,
  resolveTaskException,
  dismissTaskException,
  reopenTaskException,
} from '../lib/apiClient.ts';
import { AuthStatus } from '../types.ts';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;
const PROJECT_ID = 'echonote-2509';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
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

async function firestoreRest(method: string, path: string, token: string, body?: any) {
  const url = `http://127.0.0.1:8080/v1/projects/${PROJECT_ID}/databases/(default)/documents/${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, ok: res.ok, data: await res.json().catch(() => ({})) };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.5 — Task Exception Handling Hardening & Emulator Suite');
  console.log('================================================================================\n');

  // 1. Typed API Client Wrapper Contract Tests
  {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; contentType: string | null; body: any }> = [];

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers || {});
      const body = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, contentType: headers.get('Content-Type'), body });

      if (url.includes('409_conflict')) {
        return new Response(JSON.stringify({ error: 'Conflict', message: 'Active duplicate exists' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/exceptions?')) {
        return new Response(JSON.stringify({ success: true, projectId: 'p/1', exceptions: [], metrics: { total: 0, activeTotal: 0 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true, message: 'ok', exception: { id: 'ex_1', history: [] }, taskSnapshot: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    try {
      await listProjectTaskExceptions('p/1', { status: 'open', severity: 'high' });
      assert.equal(calls[0].method, 'GET');
      assert.ok(calls[0].url.startsWith('/api/projects/p%2F1/exceptions?'));
      assert.ok(calls[0].url.includes('status=open'));
      assert.ok(calls[0].url.includes('severity=high'));

      await getTaskExceptionDetail('ex/1');
      assert.equal(calls[1].method, 'GET');
      assert.equal(calls[1].url, '/api/exceptions/ex%2F1');

      await createTaskException('p/1', 't/1', { type: 'blocked', title: 'Blocked', severity: 'critical' });
      assert.equal(calls[2].method, 'POST');
      assert.equal(calls[2].url, '/api/projects/p%2F1/tasks/t%2F1/exceptions');
      assert.equal(calls[2].contentType, 'application/json');

      await updateTaskException('ex/1', { severity: 'low' });
      assert.equal(calls[3].method, 'PATCH');
      assert.equal(calls[3].url, '/api/exceptions/ex%2F1');
      assert.equal(calls[3].contentType, 'application/json');

      await resolveTaskException('ex/1', { resolutionSummary: 'Fixed' });
      assert.equal(calls[4].url, '/api/exceptions/ex%2F1/resolve');

      await dismissTaskException('ex/1', { dismissalReason: 'Not needed' });
      assert.equal(calls[5].url, '/api/exceptions/ex%2F1/dismiss');

      await reopenTaskException('ex/1', { reason: 'Regressed' });
      assert.equal(calls[6].url, '/api/exceptions/ex%2F1/reopen');

      await assert.rejects(() => createTaskException('409_conflict', 't1', { type: 'blocked', title: 'Dup' }), /Active duplicate exists/);
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 1 passed: All 7 typed task-exception API wrappers verified.');
  }

  // 2. Live Emulator Setup
  const ts = Date.now();
  const owner = await getEmulatorToken(`s35_owner_${ts}@example.com`, 'Pass1234!', 'S35 Owner');
  const editor = await getEmulatorToken(`s35_editor_${ts}@example.com`, 'Pass1234!', 'S35 Editor');
  const viewer = await getEmulatorToken(`s35_viewer_${ts}@example.com`, 'Pass1234!', 'S35 Viewer');
  const outsider = await getEmulatorToken(`s35_outsider_${ts}@example.com`, 'Pass1234!', 'S35 Outsider');

  await Promise.all([
    db.collection('users').doc(owner.uid).set({ uid: owner.uid, email: owner.email, displayName: 'S35 Owner', status: 'active' }),
    db.collection('users').doc(editor.uid).set({ uid: editor.uid, email: editor.email, displayName: 'S35 Editor', status: 'active' }),
    db.collection('users').doc(viewer.uid).set({ uid: viewer.uid, email: viewer.email, displayName: 'S35 Viewer', status: 'active' }),
    db.collection('users').doc(outsider.uid).set({ uid: outsider.uid, email: outsider.email, displayName: 'S35 Outsider', status: 'active' }),
  ]);

  const projectId = `proj_s35_${ts}`;
  const otherProjectId = `proj_s35_other_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'Step 3.5 Project',
    userId: owner.uid,
    ownerEmail: owner.email,
    organizationId: null,
    startDate: '2026-06-01',
    endDate: '2026-06-30',
    members: [],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId,
    name: 'Other Project',
    userId: owner.uid,
    ownerEmail: owner.email,
    organizationId: null,
    members: [],
    createdAt: new Date().toISOString(),
  });

  await Promise.all([
    db.collection('projectMembers').doc(`${owner.uid}_${projectId}`).set({ id: `${owner.uid}_${projectId}`, projectId, userId: owner.uid, role: 'admin', email: owner.email, displayName: 'S35 Owner' }),
    db.collection('projectMembers').doc(`${editor.uid}_${projectId}`).set({ id: `${editor.uid}_${projectId}`, projectId, userId: editor.uid, role: 'editor', email: editor.email, displayName: 'S35 Editor' }),
    db.collection('projectMembers').doc(`${viewer.uid}_${projectId}`).set({ id: `${viewer.uid}_${projectId}`, projectId, userId: viewer.uid, role: 'viewer', email: viewer.email, displayName: 'S35 Viewer' }),
  ]);

  const taskId = `task_s35_${ts}`;
  const cleanTaskId = `task_s35_clean_${ts}`;
  const otherTaskId = `task_s35_other_${ts}`;
  const initialTaskData = {
    id: taskId,
    projectId,
    title: 'Deploy API Gateway',
    status: 'in_progress',
    priority: 'high',
    startDate: '2026-06-05',
    dueDate: '2026-06-15',
    prerequisiteTaskIds: [cleanTaskId],
    sourceType: 'meeting_decision',
    sourceDecisionId: 'dec_123',
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await Promise.all([
    db.collection('tasks').doc(taskId).set(initialTaskData),
    db.collection('projectTasks').doc(taskId).set(initialTaskData),
    db.collection('tasks').doc(cleanTaskId).set({ id: cleanTaskId, projectId, title: 'Clean Task', status: 'pending', priority: 'medium', createdBy: owner.uid }),
    db.collection('tasks').doc(otherTaskId).set({ id: otherTaskId, projectId: otherProjectId, title: 'Foreign Task', status: 'pending', priority: 'low', createdBy: owner.uid }),
  ]);

  // 3. Authorization, nonexistent/cross-project task, assignee eligibility
  {
    assert.equal((await api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, null, { type: 'blocked', title: 'Unauth' })).status, 401);
    assert.equal((await api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, viewer.idToken, { type: 'blocked', title: 'Viewer' })).status, 403);
    assert.equal((await api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, outsider.idToken, { type: 'blocked', title: 'Outsider' })).status, 403);
    assert.equal((await api('POST', `/api/projects/${projectId}/tasks/nonexistent_task/exceptions`, owner.idToken, { type: 'blocked', title: 'Missing' })).status, 404);
    assert.equal((await api('POST', `/api/projects/${projectId}/tasks/${otherTaskId}/exceptions`, owner.idToken, { type: 'blocked', title: 'Cross-project' })).status, 404);
    assert.equal((await api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, owner.idToken, { type: 'blocked', title: 'Bad Assignee', assignedToEmail: outsider.email })).status, 400);
    console.log('✅ Test 2 passed: Authorization, nonexistent/cross-project task rejection, and assignee eligibility verified.');
  }

  // 4. Concurrent duplicate creation -> exactly 1 active exception + 4x 409
  let createdExId = '';
  {
    const concurrentResults = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, editor.idToken, {
          type: 'blocked',
          title: `Concurrent Blocker ${i}`,
          severity: 'critical',
          assignedToEmail: owner.email,
        })
      )
    );
    const created = concurrentResults.filter((r) => r.status === 201);
    const conflicts = concurrentResults.filter((r) => r.status === 409);
    assert.equal(created.length, 1, `Expected exactly 1 201 Created, got ${created.length}`);
    assert.equal(conflicts.length, 4, `Expected 4 409 Conflicts, got ${conflicts.length}`);
    createdExId = created[0].data.exception.id;

    const persistedActiveSnap = await db.collection('taskExceptions').where('taskId', '==', taskId).where('type', '==', 'blocked').get();
    assert.equal(persistedActiveSnap.size, 1, 'Exactly 1 active exception persisted in Firestore');
    console.log('✅ Test 3 passed: Concurrent duplicate creation allows exactly 1 active exception (1x 201, 4x 409).');
  }

  // 5. Concurrent PATCH updates preserve all audit-history entries + title change history
  {
    const [r1, r2, r3] = await Promise.all([
      api('PATCH', `/api/exceptions/${createdExId}`, editor.idToken, { status: 'acknowledged', notes: 'Ack note' }),
      api('PATCH', `/api/exceptions/${createdExId}`, owner.idToken, { severity: 'high' }),
      api('PATCH', `/api/exceptions/${createdExId}`, editor.idToken, { title: 'Updated Gateway Blocker', description: 'Updated desc' }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);

    const freshEx = (await db.collection('taskExceptions').doc(createdExId).get()).data()!;
    const historyDetails = (freshEx.history || []).map((h: any) => h.details || '');
    assert.ok(historyDetails.some((d: string) => d.includes('Ack note')), 'Ack history preserved');
    assert.ok(historyDetails.some((d: string) => d.includes('Severity changed')), 'Severity history preserved');
    assert.ok(historyDetails.some((d: string) => d.includes('Title changed')), 'Title change history recorded & preserved');
    assert.ok(historyDetails.some((d: string) => d.includes('Updated exception description')), 'Description history preserved');
    console.log('✅ Test 4 passed: Concurrent PATCH updates preserve all audit-history entries.');
  }

  // 6. Lifecycle transitions, resolve/dismiss validation, guard release, reopen guard reacquisition & conflict
  {
    // Empty resolution summary / dismissal reason rejected
    assert.equal((await api('POST', `/api/exceptions/${createdExId}/resolve`, editor.idToken, { resolutionSummary: '   ' })).status, 400);
    assert.equal((await api('POST', `/api/exceptions/${createdExId}/dismiss`, editor.idToken, { dismissalReason: '' })).status, 400);

    // Resolve ex1 -> releases guard
    const resResolve = await api('POST', `/api/exceptions/${createdExId}/resolve`, editor.idToken, { resolutionSummary: 'Firewall rule opened' });
    assert.equal(resResolve.status, 200);
    assert.equal(resResolve.data.exception.status, 'resolved');

    // Illegal transition from resolved -> in_progress rejected
    assert.equal((await api('PATCH', `/api/exceptions/${createdExId}`, owner.idToken, { status: 'in_progress' })).status, 400);

    // Unauthorized reopen by viewer/outsider rejected
    assert.equal((await api('POST', `/api/exceptions/${createdExId}/reopen`, viewer.idToken, { reason: 'Nope' })).status, 403);
    assert.equal((await api('POST', `/api/exceptions/${createdExId}/reopen`, outsider.idToken, { reason: 'Nope' })).status, 403);

    // Since guard was released, creating a new active exception ex2 of same type succeeds
    const resEx2 = await api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, editor.idToken, {
      type: 'blocked',
      title: 'Second Blocker After Resolve',
      severity: 'medium',
    });
    assert.equal(resEx2.status, 201);
    const ex2Id = resEx2.data.exception.id;

    // Reopening ex1 while ex2 is active -> 409 Conflict
    const reopenConflict = await api('POST', `/api/exceptions/${createdExId}/reopen`, owner.idToken, { reason: 'Should conflict' });
    assert.equal(reopenConflict.status, 409);

    // Dismiss ex2 -> releases guard
    const resDismiss = await api('POST', `/api/exceptions/${ex2Id}/dismiss`, owner.idToken, { dismissalReason: 'False alarm' });
    assert.equal(resDismiss.status, 200);
    assert.equal(resDismiss.data.exception.status, 'dismissed');

    // Now reopening ex1 succeeds and reacquires guard
    const reopenOk = await api('POST', `/api/exceptions/${createdExId}/reopen`, owner.idToken, { reason: 'Issue returned' });
    assert.equal(reopenOk.status, 200);
    assert.equal(reopenOk.data.exception.status, 'open');

    // New duplicate POST while ex1 is reopened -> 409 Conflict
    const postAfterReopen = await api('POST', `/api/projects/${projectId}/tasks/${taskId}/exceptions`, editor.idToken, {
      type: 'blocked',
      title: 'Blocked by Reopened Ex1',
    });
    assert.equal(postAfterReopen.status, 409);
    console.log('✅ Test 5 passed: Guard release on resolve/dismiss, reopen reacquisition, and reopen conflict verified.');
  }

  // 7. Filtering, metrics, task enrichment compatibility, and task/project immutability
  {
    const listRes = await api('GET', `/api/projects/${projectId}/exceptions?status=open&severity=high&taskId=${taskId}`, viewer.idToken);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.exceptions.length, 1);
    assert.equal(listRes.data.exceptions[0].id, createdExId);
    assert.equal(listRes.data.metrics.activeTotal, 1);
    assert.equal(listRes.data.metrics.dismissed, 1);

    const tasksRes = await api('GET', `/api/projects/${projectId}/tasks`, viewer.idToken);
    assert.equal(tasksRes.status, 200);
    const enrichedTask = tasksRes.data.tasks.find((t: any) => t.id === taskId);
    const cleanTask = tasksRes.data.tasks.find((t: any) => t.id === cleanTaskId);
    assert.equal(enrichedTask.activeExceptions.length, 1);
    assert.deepEqual(cleanTask.activeExceptions, [], 'Existing tasks without exceptions remain compatible');

    // Verify task & project execution state untouched
    const persistedTask = (await db.collection('tasks').doc(taskId).get()).data()!;
    assert.equal(persistedTask.status, initialTaskData.status);
    assert.equal(persistedTask.startDate, initialTaskData.startDate);
    assert.equal(persistedTask.dueDate, initialTaskData.dueDate);
    assert.deepEqual(persistedTask.prerequisiteTaskIds, initialTaskData.prerequisiteTaskIds);
    assert.equal(persistedTask.sourceType, initialTaskData.sourceType);
    console.log('✅ Test 6 passed: Filtering, metrics, task enrichment compatibility, and task immutability verified.');
  }

  // 8. Firestore Security Rules: authorized reads allowed, direct client create/update/delete denied
  {
    const readOwn = await firestoreRest('GET', `taskExceptions/${createdExId}`, owner.idToken);
    assert.equal(readOwn.status, 200, 'Authorized project member can read taskExceptions');

    const readOutsider = await firestoreRest('GET', `taskExceptions/${createdExId}`, outsider.idToken);
    assert.equal(readOutsider.status, 403, 'Outsider cannot read taskExceptions');

    const directCreate = await firestoreRest('POST', `taskExceptions?documentId=ex_bypass_${ts}`, owner.idToken, {
      fields: { id: { stringValue: `ex_bypass_${ts}` }, projectId: { stringValue: projectId }, taskId: { stringValue: taskId }, title: { stringValue: 'Bypass' } },
    });
    assert.equal(directCreate.status, 403, 'Direct client create on taskExceptions denied (403)');

    const directUpdate = await firestoreRest('PATCH', `taskExceptions/${createdExId}?updateMask.fieldPaths=history`, owner.idToken, {
      fields: { history: { arrayValue: { values: [] } } },
    });
    assert.equal(directUpdate.status, 403, 'Direct client update on taskExceptions history denied (403)');

    const directDelete = await firestoreRest('DELETE', `taskExceptions/${createdExId}`, owner.idToken);
    assert.equal(directDelete.status, 403, 'Direct client delete on taskExceptions denied (403)');

    const seededGuardId = `exguard_sec_test_${ts}`;
    const seededGuardData = {
      id: seededGuardId,
      taskId,
      projectId,
      type: 'at_risk',
      activeExceptionId: createdExId,
      status: 'open',
      updatedAt: new Date().toISOString(),
    };
    await db.collection('taskExceptionActiveGuards').doc(seededGuardId).set(seededGuardData);

    const guardRead = await firestoreRest('GET', `taskExceptionActiveGuards/${seededGuardId}`, owner.idToken);
    assert.equal(guardRead.status, 403, 'Direct client read on taskExceptionActiveGuards denied (403)');

    const guardCreate = await firestoreRest('POST', `taskExceptionActiveGuards?documentId=exguard_bypass_${ts}`, owner.idToken, {
      fields: { id: { stringValue: `exguard_bypass_${ts}` }, activeExceptionId: { stringValue: 'forged' } },
    });
    assert.equal(guardCreate.status, 403, 'Direct client create on taskExceptionActiveGuards denied (403)');

    const guardUpdate = await firestoreRest('PATCH', `taskExceptionActiveGuards/${seededGuardId}?updateMask.fieldPaths=activeExceptionId`, owner.idToken, {
      fields: { activeExceptionId: { stringValue: 'hijacked_ex' } },
    });
    assert.equal(guardUpdate.status, 403, 'Direct client update on taskExceptionActiveGuards denied (403)');

    const guardDelete = await firestoreRest('DELETE', `taskExceptionActiveGuards/${seededGuardId}`, owner.idToken);
    assert.equal(guardDelete.status, 403, 'Direct client delete on taskExceptionActiveGuards denied (403)');

    const guardAfterSnap = await db.collection('taskExceptionActiveGuards').doc(seededGuardId).get();
    assert.equal(guardAfterSnap.exists, true, 'Seeded guard must remain intact after denied client writes');
    assert.deepEqual(guardAfterSnap.data(), seededGuardData, 'Seeded guard data must remain unchanged');
    console.log('✅ Test 7 passed: Firestore rules allow authorized reads and block all direct client mutations (including taskExceptionActiveGuards).');
  }

  // 9. CollaborationDashboard UI: project-switch isolation, error handling, permission-based UI
  {
    const { render, cleanup, act, fireEvent } = await import('@testing-library/react');
    const { Toaster } = await import('sonner');
    const { CollaborationDashboard } = await import('../components/CollaborationDashboard.tsx');

    const origFetch = globalThis.fetch;
    let resolveProjAGet!: (r: Response) => void;
    const projAGetPromise = new Promise<Response>((res) => {
      resolveProjAGet = res;
    });

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes('/api/projects/proj_ex_a/exceptions')) return projAGetPromise;
      if (url.includes('/api/projects/proj_ex_b/exceptions')) {
        return new Response(
          JSON.stringify({
            success: true,
            projectId: 'proj_ex_b',
            exceptions: [
              {
                id: 'ex_b_1',
                projectId: 'proj_ex_b',
                taskId: 't_b_1',
                taskTitle: 'Task B',
                type: 'at_risk',
                title: 'Project B Exception',
                description: 'Desc B',
                severity: 'high',
                status: 'open',
                reporterId: 'u1',
                reporterName: 'U1',
                reporterEmail: 'u1@example.com',
                history: [{ id: 'h1', action: 'created', performedBy: 'u1', performedByName: 'U1', performedByEmail: 'u1@example.com', timestamp: '' }],
                createdAt: '',
                updatedAt: '',
              },
            ],
            metrics: { total: 1, activeTotal: 1, critical: 0, high: 1 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/projects/proj_ex_err/exceptions')) {
        throw new TypeError('Exceptions network failure');
      }
      return new Response(JSON.stringify({ success: true, tasks: [], exceptions: [], meetings: [], recommendations: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    try {
      const projA: any = { id: 'proj_ex_a', name: 'Ex Proj A', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' };
      const projB: any = { id: 'proj_ex_b', name: 'Ex Proj B', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' };
      const projErr: any = { id: 'proj_ex_err', name: 'Ex Proj Err', userId: 'u1', ownerEmail: 'u1@example.com', members: [], createdAt: '' };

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
          React.createElement(CollaborationDashboard, { ...commonProps, projects: [projA, projB, projErr], activeGroup: 'Ex Proj A', selectedProjectId: projA.id })
        )
      );

      // Switch to Project B while Project A GET is pending
      await act(async () => {
        view.rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster),
            React.createElement(CollaborationDashboard, { ...commonProps, projects: [projA, projB, projErr], activeGroup: 'Ex Proj B', selectedProjectId: projB.id })
          )
        );
      });
      await act(async () => { await Promise.resolve(); });

      // Resolve stale Project A GET -> must not overwrite Project B exceptions
      await act(async () => {
        resolveProjAGet(
          new Response(
            JSON.stringify({
              success: true,
              projectId: 'proj_ex_a',
              exceptions: [
                {
                  id: 'ex_a_stale',
                  projectId: 'proj_ex_a',
                  taskId: 't_a',
                  type: 'blocked',
                  title: 'Stale Project A Exception',
                  description: '',
                  severity: 'critical',
                  status: 'open',
                  reporterId: 'u1',
                  reporterName: 'U1',
                  reporterEmail: 'u1@example.com',
                  history: [],
                  createdAt: '',
                  updatedAt: '',
                },
              ],
              metrics: { total: 1, activeTotal: 1, critical: 1, high: 0 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
        await Promise.resolve();
      });

      // Open Intelligence hub -> Exceptions tab on Project B (owner canEditContent = true -> Acknowledge button visible)
      act(() => {
        const intelHubBtn = document.querySelector('[data-hub="intelligence"]');
        assert.ok(intelHubBtn, 'Intelligence hub button must exist');
        fireEvent.click(intelHubBtn);
      });
      act(() => {
        const exTabBtn = document.getElementById('tab-project-exceptions');
        assert.ok(exTabBtn, 'Exceptions tab button must exist');
        fireEvent.click(exTabBtn);
      });
      assert.ok(view.getByText('Project B Exception'), 'Project B exception displayed');
      assert.equal(view.queryByText('Stale Project A Exception'), null, 'Stale Project A exception must not leak');
      assert.ok(view.getByText('Acknowledge'), 'Editor/owner sees lifecycle action button');

      // Viewer on Project B -> lifecycle action buttons hidden
      const viewerProjB: any = {
        ...projB,
        userId: 'u_other',
        ownerEmail: 'other@example.com',
        members: [{ uid: 'u1', userId: 'u1', email: 'u1@example.com', role: 'viewer' }],
      };
      await act(async () => {
        view.rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster),
            React.createElement(CollaborationDashboard, { ...commonProps, projects: [viewerProjB], activeGroup: 'Ex Proj B', selectedProjectId: viewerProjB.id })
          )
        );
      });
      await act(async () => { await Promise.resolve(); });
      assert.equal(view.queryByText('Acknowledge'), null, 'Viewer must not see Acknowledge button');

      // Network error project shows visible error toast
      await act(async () => {
        view.rerender(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Toaster),
            React.createElement(CollaborationDashboard, { ...commonProps, projects: [projErr], activeGroup: 'Ex Proj Err', selectedProjectId: projErr.id })
          )
        );
      });
      await act(async () => { await Promise.resolve(); });
      assert.ok(
        document.body.textContent?.includes('Unable to reach EchoNote API') || document.body.textContent?.includes('Failed to load'),
        'Visible error toast shown on network failure'
      );
      cleanup();
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Test 8 passed: CollaborationDashboard project-switch isolation, permission gating, and error handling verified.');
  }

  console.log('\n🎉 ALL STEP 3.5 TASK EXCEPTION HARDENING TESTS PASSED!\n');
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ STEP 3.5 HARDENING TEST FAILED:', err);
    process.exit(1);
  });
