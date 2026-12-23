/**
 * Priority 2, Step 2.3: HistoryDashboard Task Conversion API Migration Tests
 *
 * Covers:
 * 1. createTask() sends POST to correctly encoded /api/projects/:projectId/tasks endpoint.
 * 2. Request body preserves sourceDecisionId for decision conversions.
 * 3. Request body preserves sourceActionItem for action-item conversions.
 * 4. Newly created task response (no isDuplicateReused) is handled as new task.
 * 5. Duplicate task response (isDuplicateReused: true) is handled as existing task.
 * 6. HTTP errors propagate backend error messages.
 * 7. HistoryDashboard.tsx handleConvertToTask() uses createTask() (no raw fetch / res.json)
 *    and preserves project association validation, convertingTaskId finally cleanup, and isDuplicateReused === true check.
 * 8. Authenticated Firebase Emulator integration test against live POST /api/projects/:projectId/tasks
 *    verifying HTTP 201 (new task) and HTTP 200 (isDuplicateReused: true) outcomes.
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createTask, CreateTaskPayload } from '../lib/apiClient.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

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

async function api(method: string, urlPath: string, token: string, body?: any) {
  const res = await fetch(`http://localhost:3000${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 2.3 — HistoryDashboard Task Conversion API Migration Suite');
  console.log('================================================================================\n');

  // 1-6. Mocked apiClient.createTask() unit/contract tests
  {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method: init?.method || 'GET', body: parsedBody });

      if (url.includes('/api/projects/proj_err/tasks')) {
        return new Response(JSON.stringify({ error: 'Bad Request', message: 'Task title is required.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (parsedBody?.sourceActionItem === 'ai_dup') {
        return new Response(
          JSON.stringify({
            success: true,
            message: 'Task already exists for this source decision/action item.',
            task: { id: 'task_existing', title: parsedBody.title, status: 'in_progress' },
            isDuplicateReused: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          message: 'Task created successfully.',
          task: { id: 'task_new', title: parsedBody.title, status: 'pending' },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    try {
      // Test 1 & 2 & 4: Decision conversion with special-character projectId encoding + new task (no isDuplicateReused)
      const decisionPayload: CreateTaskPayload = {
        title: 'Approve Q4 Budget',
        description: 'Generated from meeting "Q4 Sync" (Decision)',
        priority: 'medium',
        status: 'pending',
        sourceType: 'meeting_decision',
        sourceMeetingSessionId: 'rec_1',
        sourceRecordingId: 'rec_1',
        sourceDecisionId: 'dec_0',
        isAiSuggested: true,
        createdBy: 'owner@example.com',
      };
      const decRes = await createTask('proj/special 1', decisionPayload);
      assert.equal(calls[0].method, 'POST');
      assert.ok(calls[0].url.endsWith('/api/projects/proj%2Fspecial%201/tasks'), 'Project ID must be URI-encoded');
      assert.equal(calls[0].body.sourceDecisionId, 'dec_0');
      assert.equal(calls[0].body.sourceActionItem, undefined);
      assert.equal(decRes.isDuplicateReused, undefined);
      assert.equal(decRes.isDuplicateReused === true, false, 'New task must not trigger duplicate branch');

      // Test 3 & 5: Action item conversion + duplicate response (isDuplicateReused: true)
      const actionPayload: CreateTaskPayload = {
        title: 'Send Follow-up',
        description: 'Generated from meeting "Q4 Sync" (Action Item)',
        priority: 'medium',
        status: 'pending',
        sourceType: 'meeting_action_item',
        sourceMeetingSessionId: 'rec_1',
        sourceRecordingId: 'rec_1',
        sourceActionItem: 'ai_dup',
        isAiSuggested: true,
        createdBy: 'owner@example.com',
      };
      const actRes = await createTask('proj_1', actionPayload);
      assert.equal(calls[1].body.sourceActionItem, 'ai_dup');
      assert.equal(calls[1].body.sourceDecisionId, undefined);
      assert.equal(actRes.isDuplicateReused, true);
      assert.equal(actRes.task.title, 'Send Follow-up');
      assert.equal(actRes.task.status, 'in_progress');

      // Test 6: HTTP error propagation
      await assert.rejects(() => createTask('proj_err', { title: '' }), /Task title is required\./);
    } finally {
      globalThis.fetch = origFetch;
    }
    console.log('✅ Wrapper contract tests (1-6) passed: createTask encoding, decision/action payloads, duplicate flag, and error propagation verified.');
  }

  // 7 & 8. Source invariants on HistoryDashboard.tsx handleConvertToTask()
  {
    const src = fs.readFileSync(path.join(process.cwd(), 'components', 'HistoryDashboard.tsx'), 'utf8');
    const startIdx = src.indexOf('const handleConvertToTask = async');
    const endIdx = src.indexOf('const handleTriggerSmartRecap = async');
    assert.ok(startIdx !== -1 && endIdx > startIdx, 'Could not locate handleConvertToTask in HistoryDashboard.tsx');
    const fnBody = src.slice(startIdx, endIdx);

    assert.ok(/createTask\s*\(\s*project\.id\s*,\s*payload\s*\)/.test(fnBody), 'handleConvertToTask must call createTask(project.id, payload)');
    assert.ok(!/\bfetch\s*\(/.test(fnBody), 'handleConvertToTask must not perform raw fetch()');
    assert.ok(!/res\.json\s*\(/.test(fnBody), 'handleConvertToTask must not manually parse res.json()');
    assert.ok(!/data\.reused\b/.test(fnBody), 'handleConvertToTask must not check non-existent data.reused');
    assert.ok(/data\.isDuplicateReused\s*===\s*true/.test(fnBody), 'handleConvertToTask must check data.isDuplicateReused === true');
    assert.ok(/resolveRecordingProjectAssociation\s*\(/.test(fnBody), 'Project association validation preserved');
    assert.ok(/finally\s*\{[\s\S]*setConvertingTaskId\s*\(\s*null\s*\)/.test(fnBody), 'convertingTaskId finally cleanup preserved');
    assert.ok(/Existing Task Linked/.test(fnBody) && /Task Created/.test(fnBody), 'Both notification branches preserved');
    console.log('✅ Source invariants (7-8) passed: handleConvertToTask uses createTask(), checks isDuplicateReused === true, and preserves validation/finally.');
  }

  // 9. Authenticated Firebase Emulator integration test against live POST /api/projects/:projectId/tasks
  {
    const owner = await getEmulatorToken('hd.owner@echonote.local', 'TestPass!2026', 'HD Owner');
    const projectId = `proj_hd_${Date.now()}`;

    await db.collection('projects').doc(projectId).set({
      id: projectId,
      name: 'HD Conversion Project',
      userId: owner.uid,
      ownerId: owner.uid,
      ownerEmail: owner.email,
      members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', displayName: 'HD Owner' }],
      memberIds: [owner.uid],
      createdAt: new Date().toISOString(),
    });

    // Decision conversion: 1st call -> 201 (new task, no isDuplicateReused)
    const dec1 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Finalize Architecture',
      description: 'Generated from meeting "Arch Sync" (Decision)',
      priority: 'medium',
      status: 'pending',
      sourceType: 'meeting_decision',
      sourceMeetingSessionId: 'rec_arch_1',
      sourceRecordingId: 'rec_arch_1',
      sourceDecisionId: 'dec_arch_0',
      isAiSuggested: true,
      createdBy: owner.email,
    });
    assert.equal(dec1.status, 201, `Expected 201 on new decision conversion, got ${dec1.status}: ${JSON.stringify(dec1.data)}`);
    assert.equal(dec1.data.success, true);
    assert.equal(dec1.data.isDuplicateReused, undefined);
    assert.equal(dec1.data.reused, undefined);

    // Decision conversion: 2nd call -> 200 (isDuplicateReused: true)
    const dec2 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Finalize Architecture',
      description: 'Generated from meeting "Arch Sync" (Decision)',
      priority: 'medium',
      status: 'pending',
      sourceType: 'meeting_decision',
      sourceMeetingSessionId: 'rec_arch_1',
      sourceRecordingId: 'rec_arch_1',
      sourceDecisionId: 'dec_arch_0',
      isAiSuggested: true,
      createdBy: owner.email,
    });
    assert.equal(dec2.status, 200, `Expected 200 on duplicate decision conversion, got ${dec2.status}`);
    assert.equal(dec2.data.isDuplicateReused, true);
    assert.equal(dec2.data.task.id, dec1.data.task.id);

    // Action item conversion: 1st call -> 201, 2nd call -> 200 (isDuplicateReused: true)
    const act1 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Draft Release Notes',
      description: 'Generated from meeting "Arch Sync" (Action Item)',
      priority: 'medium',
      status: 'pending',
      sourceType: 'meeting_action_item',
      sourceMeetingSessionId: 'rec_arch_1',
      sourceRecordingId: 'rec_arch_1',
      sourceActionItem: 'ai_arch_0',
      isAiSuggested: true,
      createdBy: owner.email,
    });
    assert.equal(act1.status, 201);
    assert.equal(act1.data.isDuplicateReused, undefined);

    const act2 = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Draft Release Notes',
      description: 'Generated from meeting "Arch Sync" (Action Item)',
      priority: 'medium',
      status: 'pending',
      sourceType: 'meeting_action_item',
      sourceMeetingSessionId: 'rec_arch_1',
      sourceRecordingId: 'rec_arch_1',
      sourceActionItem: 'ai_arch_0',
      isAiSuggested: true,
      createdBy: owner.email,
    });
    assert.equal(act2.status, 200);
    assert.equal(act2.data.isDuplicateReused, true);
    assert.equal(act2.data.task.id, act1.data.task.id);

    console.log('✅ Live Emulator integration tests passed: HTTP 201 new-task and HTTP 200 isDuplicateReused=true verified for decisions & action items.');
  }

  console.log('\n🎉 ALL STEP 2.3 HISTORY DASHBOARD TASK CONVERSION TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('❌ STEP 2.3 TEST FAILED:', err);
  process.exit(1);
});
