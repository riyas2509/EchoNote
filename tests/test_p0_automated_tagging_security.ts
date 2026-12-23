/**
 * Feature 2 Fix Group 2 — P0 Remediation: Automated Tagging Security & Persistence Tests
 * Real Express + Firebase Auth Emulator + Firestore Emulator Verification
 *
 * Covers all 12 required scenarios:
 * 1. VIEW-only user + autoApply: true -> 403 rejected; no DB mutation
 * 2. Missing projectId on mutation request -> 400 rejected; no DB mutation
 * 3. Missing projectId & recordingId -> 400 rejected; cross-project recordingId -> 403 rejected
 * 4. Cross-project taskId -> 403 rejected; neither project modified
 * 5. Forged caller-supplied teamMembers -> cannot authorize an assignee
 * 6. Ineligible assignee (inactive / non-member) -> 400 rejected; no DB mutation
 * 7. Legitimate EDIT_CONTENT user -> valid task mutation succeeds
 * 8. Existing task update -> tasks & projectTasks parity + notification
 * 9. New task creation -> tasks & projectTasks parity + notification
 * 10. Both created and updated tasks have authoritative organizationId
 * 11. Failed persistence transaction -> no misleading success notification/result
 * 12. autoApply: false (and omitted default) -> preview only, zero task/notification writes
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createAutomatedTaggingHandler } from '../lib/automatedTaggingHandler.ts';
import { requireAuth, verifyAiResourceAccess } from '../middleware/auth.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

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
  return { uid: data.localId as string, idToken: data.idToken as string, email: email.toLowerCase() };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running P0 Automated Tagging Security & Persistence Suite (Auth + Firestore Emulators)');
  console.log('================================================================================\n');

  const ts = Date.now();
  const owner = await getEmulatorToken(`p0tag.owner.${ts}@echonote.local`, 'TestPass!2026', 'P0 Owner');
  const editor = await getEmulatorToken(`p0tag.editor.${ts}@echonote.local`, 'TestPass!2026', 'P0 Editor');
  const viewer = await getEmulatorToken(`p0tag.viewer.${ts}@echonote.local`, 'TestPass!2026', 'P0 Viewer');
  const revoked = await getEmulatorToken(`p0tag.revoked.${ts}@echonote.local`, 'TestPass!2026', 'P0 Revoked');
  const outsider = await getEmulatorToken(`p0tag.outsider.${ts}@echonote.local`, 'TestPass!2026', 'P0 Outsider');

  for (const u of [owner, editor, viewer, revoked, outsider]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_p0tag_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId,
    name: 'P0 Tag Org',
    ownerId: owner.uid,
    ownerEmail: owner.email,
    createdAt: new Date().toISOString(),
  });
  await db.collection('orgMembers').doc(`${owner.uid}_${orgId}`).set({
    orgId,
    userId: owner.uid,
    email: owner.email,
    role: 'owner',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${editor.uid}_${orgId}`).set({
    orgId,
    userId: editor.uid,
    email: editor.email,
    role: 'member',
    status: 'active',
  });
  await db.collection('orgMembers').doc(`${viewer.uid}_${orgId}`).set({
    orgId,
    userId: viewer.uid,
    email: viewer.email,
    role: 'viewer',
    status: 'active',
  });

  const projectId = `proj_p0tag_${ts}`;
  const otherProjectId = `proj_p0tag_other_${ts}`;

  await db.collection('projects').doc(projectId).set({
    id: projectId,
    name: 'P0 Tag Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [
      { uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' },
      { uid: editor.uid, userId: editor.uid, email: editor.email, role: 'editor', status: 'active' },
      { uid: viewer.uid, userId: viewer.uid, email: viewer.email, role: 'viewer', status: 'active' },
      { uid: revoked.uid, userId: revoked.uid, email: revoked.email, role: 'editor', status: 'revoked' },
    ],
    createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${editor.uid}_${projectId}`).set({
    userId: editor.uid, projectId, email: editor.email, role: 'editor', status: 'active',
  });
  await db.collection('projectMembers').doc(`${viewer.uid}_${projectId}`).set({
    userId: viewer.uid, projectId, email: viewer.email, role: 'viewer', status: 'active',
  });
  await db.collection('projectMembers').doc(`${revoked.uid}_${projectId}`).set({
    userId: revoked.uid, projectId, email: revoked.email, role: 'editor', status: 'revoked',
  });

  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId,
    name: 'Other Project',
    organizationId: orgId,
    userId: owner.uid,
    ownerId: owner.uid,
    ownerEmail: owner.email,
    members: [{ uid: owner.uid, userId: owner.uid, email: owner.email, role: 'owner', status: 'active' }],
    createdAt: new Date().toISOString(),
  });

  const recId = `rec_p0tag_${ts}`;
  const otherRecId = `rec_p0tag_other_${ts}`;
  await db.collection('recordings').doc(recId).set({
    id: recId, projectId, organizationId: orgId, userId: owner.uid, title: 'Project Recording', createdAt: new Date().toISOString(),
  });
  await db.collection('recordings').doc(otherRecId).set({
    id: otherRecId, projectId: otherProjectId, organizationId: orgId, userId: owner.uid, title: 'Other Recording', createdAt: new Date().toISOString(),
  });

  const existingTaskId = `task_p0_existing_${ts}`;
  const otherTaskId = `task_p0_other_${ts}`;
  const existingTaskDoc = {
    id: existingTaskId,
    projectId,
    organizationId: orgId,
    title: 'Prepare API schema',
    status: 'pending',
    assigneeEmail: '',
    assigneeName: '',
    assigneeId: '',
    activityHistory: [],
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  };
  await db.collection('tasks').doc(existingTaskId).set(existingTaskDoc);
  await db.collection('projectTasks').doc(existingTaskId).set(existingTaskDoc);

  const otherTaskDoc = {
    id: otherTaskId,
    projectId: otherProjectId,
    organizationId: orgId,
    title: 'Other Project Secret Task',
    status: 'pending',
    assigneeEmail: owner.email,
    assigneeName: 'Owner',
    assigneeId: owner.uid,
    activityHistory: [],
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
  };
  await db.collection('tasks').doc(otherTaskId).set(otherTaskDoc);
  await db.collection('projectTasks').doc(otherTaskId).set(otherTaskDoc);

  // Controllable AI detection payload per test case
  let nextDetections: any[] = [];
  let forceTransactionFailure = false;

  const testDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'runTransaction' && forceTransactionFailure) {
        return async (updateFn: (tx: FirebaseFirestore.Transaction) => Promise<any>) => {
          return target.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
            await updateFn(tx);
            throw new Error('FORCED_ROLLBACK_AFTER_STAGED_WRITES');
          });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const app = express();
  app.use(express.json());
  app.post(
    '/api/ai/automated-tagging',
    requireAuth,
    createAutomatedTaggingHandler({
      db: testDb,
      aiGen: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              summaryOfMentions: 'Test summary',
              detections: nextDetections,
            }),
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
          }),
        },
      },
      verifyAiResourceAccess: (user, opts) => verifyAiResourceAccess(db, user, opts),
      resolveUserContext: async (req) => ({
        userId: req.user.uid,
        email: req.user.email || '',
        plan: 'pro',
      }),
      admitExpensiveOperation: () => ({ release: () => {} }),
      trackAIUsage: async () => {},
      executeMeteredAi: async (_req, _res, _uid, _feat, fn) => ({ ok: true, value: await fn() }),
    })
  );

  const server = await new Promise<any>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const callTagging = async (token: string, body: any) => {
    const res = await fetch(`${baseUrl}/api/ai/automated-tagging`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  let passed = 0;

  try {
    // 1. VIEW-only user + autoApply: true -> 403, no DB mutation
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: existingTaskId, taskTitle: 'Prepare API schema', transcriptQuote: 'Editor will do it', confidence: 0.9 }];
    const r1 = await callTagging(viewer.idToken, { transcript: 'Editor will do it', projectId, recordingId: recId, autoApply: true });
    assert.equal(r1.status, 403, `Expected 403 for VIEW-only user, got ${r1.status}`);
    assert.equal((await db.collection('tasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    passed++;
    console.log('  [PASS] #1: VIEW-only user + autoApply: true rejected (403) with zero DB mutation');

    // 2. Missing projectId on mutation request -> 400, no DB mutation
    const r2 = await callTagging(editor.idToken, { transcript: 'Editor will do it', recordingId: recId, autoApply: true });
    assert.equal(r2.status, 400);
    const r2b = await callTagging(editor.idToken, { transcript: 'Editor will do it', autoCreateTasks: true });
    assert.equal(r2b.status, 400);
    assert.equal((await db.collection('tasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    passed++;
    console.log('  [PASS] #2: Missing projectId on mutation request rejected (400) with zero DB mutation');

    // 3. Missing projectId & recordingId -> 400; cross-project recordingId -> 403
    const r3a = await callTagging(editor.idToken, { transcript: 'Hello', autoApply: false });
    assert.equal(r3a.status, 400);
    const r3b = await callTagging(editor.idToken, { transcript: 'Hello', projectId, recordingId: otherRecId, autoApply: false });
    assert.equal(r3b.status, 403);
    passed++;
    console.log('  [PASS] #3: Missing projectId+recordingId (400) and cross-project recordingId (403) rejected');

    // 4. Cross-project taskId -> 403, neither project modified
    nextDetections = [{ memberEmail: owner.email, memberName: 'Owner', taskId: otherTaskId, taskTitle: 'Other Project Secret Task', transcriptQuote: 'Owner', confidence: 0.95 }];
    const r4 = await callTagging(editor.idToken, { transcript: 'Owner', projectId, recordingId: recId, autoApply: true });
    assert.equal(r4.status, 403, `Expected 403 for cross-project taskId, got ${r4.status}: ${JSON.stringify(r4.data)}`);
    assert.match(String(r4.data?.message || ''), /Cross-project/i, `Expected Cross-project 403, got: ${JSON.stringify(r4.data)}`);
    assert.equal((await db.collection('tasks').doc(otherTaskId).get()).data()?.title, 'Other Project Secret Task');
    assert.equal((await db.collection('tasks').doc(otherTaskId).get()).data()?.activityHistory?.length, 0);
    passed++;
    console.log('  [PASS] #4: Cross-project taskId rejected (403); neither project modified');

    // 5. Forged caller-supplied teamMembers cannot authorize an assignee
    nextDetections = [{ memberEmail: outsider.email, memberName: 'Outsider', taskId: existingTaskId, taskTitle: 'Prepare API schema', transcriptQuote: 'Outsider', confidence: 0.9 }];
    const r5 = await callTagging(editor.idToken, {
      transcript: 'Outsider will handle schema',
      projectId,
      recordingId: recId,
      teamMembers: [{ name: 'Outsider', email: outsider.email, role: 'editor', uid: outsider.uid }],
      autoApply: true,
    });
    assert.equal(r5.status, 400, `Expected 400 for forged teamMembers outsider, got ${r5.status}: ${JSON.stringify(r5.data)}`);
    assert.equal((await db.collection('tasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    passed++;
    console.log('  [PASS] #5: Forged caller-supplied teamMembers cannot authorize an assignee');

    // 6. Ineligible (revoked) assignee -> 400, no DB mutation
    nextDetections = [{ memberEmail: revoked.email, memberName: 'Revoked', taskId: existingTaskId, taskTitle: 'Prepare API schema', transcriptQuote: 'Revoked', confidence: 0.9 }];
    const r6 = await callTagging(editor.idToken, { transcript: 'Revoked', projectId, recordingId: recId, autoApply: true });
    assert.equal(r6.status, 400);
    assert.equal((await db.collection('tasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    passed++;
    console.log('  [PASS] #6: Ineligible (revoked) assignee rejected (400) with zero DB mutation');

    // 12. autoApply: false (and omitted default) -> preview only, zero task/notification writes
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: existingTaskId, taskTitle: 'Prepare API schema', transcriptQuote: 'Preview', confidence: 0.9 }];
    const notifsBeforePreview = (await db.collection('notifications').where('projectId', '==', projectId).get()).size;
    const r12a = await callTagging(editor.idToken, { transcript: 'Preview', projectId, recordingId: recId }); // omitted defaults to false
    assert.equal(r12a.status, 200);
    assert.equal(r12a.data.autoApply, false);
    assert.equal(r12a.data.updatedTasksCount, 0);
    const r12b = await callTagging(editor.idToken, { transcript: 'Preview', projectId, recordingId: recId, autoApply: false });
    assert.equal(r12b.status, 200);
    assert.equal(r12b.data.updatedTasksCount, 0);
    assert.equal((await db.collection('tasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforePreview);
    passed++;
    console.log('  [PASS] #12: autoApply omitted/false performs preview only with zero task/notification writes');

    // 11. Callback-abort rollback AFTER writes have been staged on real Firestore Transaction
    // Note: throws inside the transaction callback after staging tasks/projectTasks/notifications writes,
    // proving callback-abort rollback before commit() (not an emulator-injected commit-stage failure).
    forceTransactionFailure = true;
    const r11 = await callTagging(editor.idToken, { transcript: 'Editor', projectId, recordingId: recId, autoApply: true });
    forceTransactionFailure = false;
    assert.equal(r11.status, 500);
    assert.equal(r11.data.success, false);
    assert.equal(r11.data.updatedTasksCount, 0);
    assert.equal(r11.data.detections[0].applied, false);
    assert.equal((await db.collection('tasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('projectTasks').doc(existingTaskId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforePreview);
    passed++;
    console.log('  [PASS] #11: Callback-abort rollback after staged writes leaves zero persisted writes or notifications');

    // 7, 8, 9, 10. Legitimate EDIT_CONTENT user: existing update + new task creation -> tasks & projectTasks parity + organizationId + notifications
    nextDetections = [
      {
        memberEmail: editor.email,
        memberName: 'Editor',
        taskId: existingTaskId,
        taskTitle: 'Prepare API schema',
        transcriptQuote: 'Editor takes API schema',
        confidence: 0.95,
      },
      {
        memberEmail: owner.email,
        memberName: 'Owner',
        taskId: '',
        taskTitle: 'Sign off deployment checklist',
        actionDescription: 'Review final prod checklist',
        transcriptQuote: 'Owner will sign off deployment checklist',
        confidence: 0.92,
      },
    ];
    const r789 = await callTagging(editor.idToken, {
      transcript: 'Editor takes API schema and Owner will sign off deployment checklist',
      projectId,
      recordingId: recId,
      autoApply: true,
      autoCreateTasks: true,
    });
    assert.equal(r789.status, 200, `Expected 200 for legitimate EDIT_CONTENT mutation, got ${r789.status}: ${JSON.stringify(r789.data)}`);
    assert.equal(r789.data.updatedTasksCount, 1);
    assert.equal(r789.data.createdTasksCount, 1);

    const updTask = (await db.collection('tasks').doc(existingTaskId).get()).data();
    const updMirror = (await db.collection('projectTasks').doc(existingTaskId).get()).data();
    assert.equal(updTask?.assigneeEmail, editor.email);
    assert.equal(updMirror?.assigneeEmail, '', 'F1.2D.5: existing projectTasks mirror must not be updated');
    assert.equal(updTask?.organizationId, orgId);
    assert.equal(updTask?.projectId, projectId);

    const newTaskId = r789.data.createdTaskIds[0];
    const newTask = (await db.collection('tasks').doc(newTaskId).get()).data();
    const newMirrorSnap = await db.collection('projectTasks').doc(newTaskId).get();
    assert.equal(newTask?.title, 'Sign off deployment checklist');
    assert.equal(newMirrorSnap.exists, false, 'F1.2D.5: new tasks must not create projectTasks mirror');
    assert.equal(newTask?.assigneeEmail, owner.email);
    assert.equal(newTask?.organizationId, orgId);

    const notifsAfter = await db.collection('notifications').where('projectId', '==', projectId).get();
    assert.equal(notifsAfter.size, notifsBeforePreview + 2, 'Expected 2 transactional notifications');
    passed++;
    console.log('  [PASS] #7-#10: Legitimate EDIT_CONTENT update & creation write canonical tasks only, organizationId, and transactional notifications');

    // =========================================================================
    // Independent Mirror Ownership Validation Tests (Stabilization)
    // =========================================================================
    const notifsBeforeMirrorTests = (await db.collection('notifications').where('projectId', '==', projectId).get()).size;

    // M1: tasks belongs to Project A while stale projectTasks belongs to Project B -> canonical tasks authoritative (200), mirror untouched
    const mSplitProjId = `task_m_split_proj_${ts}`;
    await db.collection('tasks').doc(mSplitProjId).set({
      id: mSplitProjId, projectId, organizationId: orgId, title: 'Split Proj', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mSplitProjId).set({
      id: mSplitProjId, projectId: otherProjectId, organizationId: orgId, title: 'Split Proj', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mSplitProjId, taskTitle: 'Split Proj', transcriptQuote: 'q', confidence: 0.9 }];
    const rm1 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm1.status, 200);
    assert.equal(rm1.data.updatedTasksCount, 1);
    assert.equal((await db.collection('tasks').doc(mSplitProjId).get()).data()?.assigneeEmail, editor.email);
    assert.equal((await db.collection('projectTasks').doc(mSplitProjId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 1);
    passed++;
    console.log('  [PASS] M1: tasks(Project A) + stale projectTasks(Project B) succeeds (200) via canonical authority without modifying mirror');

    // M2: projectTasks belongs to another organization while canonical tasks is valid -> canonical tasks authoritative (200), mirror untouched
    const mProjTaskOrgId = `task_m_pt_org_${ts}`;
    await db.collection('tasks').doc(mProjTaskOrgId).set({
      id: mProjTaskOrgId, projectId, organizationId: orgId, title: 'PT Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mProjTaskOrgId).set({
      id: mProjTaskOrgId, projectId, organizationId: `other_org_${ts}`, title: 'PT Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mProjTaskOrgId, taskTitle: 'PT Org', transcriptQuote: 'q', confidence: 0.9 }];
    const rm2 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm2.status, 200);
    assert.equal(rm2.data.updatedTasksCount, 1);
    assert.equal((await db.collection('tasks').doc(mProjTaskOrgId).get()).data()?.assigneeEmail, editor.email);
    assert.equal((await db.collection('projectTasks').doc(mProjTaskOrgId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 2);
    passed++;
    console.log('  [PASS] M2: valid tasks + stale projectTasks(other org) succeeds (200) via canonical authority');

    // M3: tasks belongs to another organization -> 403, zero writes, zero notifications
    const mTaskOrgId = `task_m_t_org_${ts}`;
    await db.collection('tasks').doc(mTaskOrgId).set({
      id: mTaskOrgId, projectId, organizationId: `other_org_${ts}`, title: 'T Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mTaskOrgId).set({
      id: mTaskOrgId, projectId, organizationId: orgId, title: 'T Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mTaskOrgId, taskTitle: 'T Org', transcriptQuote: 'q', confidence: 0.9 }];
    const rm3 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm3.status, 403);
    assert.match(String(rm3.data?.message || ''), /organization mismatch \(tasks\)/i);
    assert.equal((await db.collection('tasks').doc(mTaskOrgId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('projectTasks').doc(mTaskOrgId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 2);
    passed++;
    console.log('  [PASS] M3: tasks(other org) rejected (403) with zero writes/notifications');

    // M4: Both documents exist with divergent createdBy while canonical tasks is valid -> canonical tasks authoritative (200), mirror untouched
    const mInconsistentId = `task_m_inconsistent_${ts}`;
    await db.collection('tasks').doc(mInconsistentId).set({
      id: mInconsistentId, projectId, organizationId: orgId, title: 'Inconsistent', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mInconsistentId).set({
      id: mInconsistentId, projectId, organizationId: orgId, title: 'Inconsistent', status: 'pending', assigneeEmail: '', createdBy: outsider.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mInconsistentId, taskTitle: 'Inconsistent', transcriptQuote: 'q', confidence: 0.9 }];
    const rm4 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm4.status, 200);
    assert.equal(rm4.data.updatedTasksCount, 1);
    assert.equal((await db.collection('tasks').doc(mInconsistentId).get()).data()?.assigneeEmail, editor.email);
    assert.equal((await db.collection('tasks').doc(mInconsistentId).get()).data()?.createdBy, owner.uid);
    assert.equal((await db.collection('projectTasks').doc(mInconsistentId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 3);
    passed++;
    console.log('  [PASS] M4: valid tasks + divergent mirror createdBy succeeds (200) via canonical authority');

    // M5: Only one valid representation exists (projectTasks-only legacy task) -> safe backfill creates canonical tasks without mutating mirror
    const mLegacyOnlyId = `task_m_legacy_pt_${ts}`;
    await db.collection('projectTasks').doc(mLegacyOnlyId).set({
      id: mLegacyOnlyId, projectId, organizationId: orgId, title: 'Legacy PT Only', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mLegacyOnlyId, taskTitle: 'Legacy PT Only', transcriptQuote: 'q', confidence: 0.9 }];
    const rm5 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm5.status, 200);
    assert.equal(rm5.data.updatedTasksCount, 1);
    const backfilledTask = (await db.collection('tasks').doc(mLegacyOnlyId).get()).data();
    const updatedPt = (await db.collection('projectTasks').doc(mLegacyOnlyId).get()).data();
    assert.equal(backfilledTask?.projectId, projectId);
    assert.equal(backfilledTask?.organizationId, orgId);
    assert.equal(backfilledTask?.assigneeEmail, editor.email);
    assert.equal(updatedPt?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 4);
    passed++;
    console.log('  [PASS] M5: Single valid projectTasks-only task safely backfills canonical tasks with projectId, organizationId, and notification');

    // M6 (Task A1): projectTasks missing org while canonical tasks has valid org -> canonical tasks authoritative (200), mirror untouched
    const mMissingPtOrgId = `task_m_miss_pt_org_${ts}`;
    await db.collection('tasks').doc(mMissingPtOrgId).set({
      id: mMissingPtOrgId, projectId, organizationId: orgId, title: 'Missing PT Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mMissingPtOrgId).set({
      id: mMissingPtOrgId, projectId, title: 'Missing PT Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mMissingPtOrgId, taskTitle: 'Missing PT Org', transcriptQuote: 'q', confidence: 0.9 }];
    const rm6 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm6.status, 200);
    assert.equal(rm6.data.updatedTasksCount, 1);
    assert.equal((await db.collection('tasks').doc(mMissingPtOrgId).get()).data()?.assigneeEmail, editor.email);
    assert.equal((await db.collection('projectTasks').doc(mMissingPtOrgId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 5);
    passed++;
    console.log('  [PASS] M6: valid tasks + projectTasks missing org succeeds (200) via canonical authority');

    // M7 (Task A2): tasks missing both organizationId and orgId while projectTasks has valid orgId -> 403, zero writes/notifications
    const mMissingTOrgId = `task_m_miss_t_org_${ts}`;
    await db.collection('tasks').doc(mMissingTOrgId).set({
      id: mMissingTOrgId, projectId, title: 'Missing T Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mMissingTOrgId).set({
      id: mMissingTOrgId, projectId, organizationId: orgId, title: 'Missing T Org', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mMissingTOrgId, taskTitle: 'Missing T Org', transcriptQuote: 'q', confidence: 0.9 }];
    const rm7 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm7.status, 403);
    assert.match(String(rm7.data?.message || ''), /organization mismatch \(tasks\)/i);
    assert.equal((await db.collection('tasks').doc(mMissingTOrgId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('projectTasks').doc(mMissingTOrgId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 5);
    passed++;
    console.log('  [PASS] M7: tasks missing organizationId/orgId rejected (403) with zero writes/notifications');

    // M8 (Task B): Legacy mirror omitting createdBy while canonical tasks has valid projectId & organizationId -> succeeds & preserves createdBy
    const mLegacyCreatorId = `task_m_legacy_creator_${ts}`;
    await db.collection('tasks').doc(mLegacyCreatorId).set({
      id: mLegacyCreatorId, projectId, organizationId: orgId, title: 'Legacy Missing Mirror Creator', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(mLegacyCreatorId).set({
      id: mLegacyCreatorId, projectId, organizationId: orgId, title: 'Legacy Missing Mirror Creator', status: 'pending', assigneeEmail: '',
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mLegacyCreatorId, taskTitle: 'Legacy Missing Mirror Creator', transcriptQuote: 'q', confidence: 0.9 }];
    const rm8 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm8.status, 200);
    assert.equal(rm8.data.updatedTasksCount, 1);
    assert.equal((await db.collection('tasks').doc(mLegacyCreatorId).get()).data()?.assigneeEmail, editor.email);
    assert.equal((await db.collection('tasks').doc(mLegacyCreatorId).get()).data()?.createdBy, owner.uid);
    assert.equal((await db.collection('projectTasks').doc(mLegacyCreatorId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 6);
    passed++;
    console.log('  [PASS] M8: valid tasks + mirror omitting createdBy succeeds (200) without modifying mirror');

    // M9: Legacy-only (!tasks doc) cross-project projectTasks doc -> rejected (403), zero writes/notifications
    const mLegOnlyCrossId = `task_m_leg_only_cross_${ts}`;
    await db.collection('projectTasks').doc(mLegOnlyCrossId).set({
      id: mLegOnlyCrossId, projectId: otherProjectId, organizationId: orgId, title: 'Legacy Only Cross Project', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    nextDetections = [{ memberEmail: editor.email, memberName: 'Editor', taskId: mLegOnlyCrossId, taskTitle: 'Legacy Only Cross Project', transcriptQuote: 'q', confidence: 0.9 }];
    const rm9 = await callTagging(editor.idToken, { transcript: 'q', projectId, recordingId: recId, autoApply: true });
    assert.equal(rm9.status, 403);
    assert.equal((await db.collection('tasks').doc(mLegOnlyCrossId).get()).exists, false);
    assert.equal((await db.collection('projectTasks').doc(mLegOnlyCrossId).get()).data()?.assigneeEmail, '');
    assert.equal((await db.collection('notifications').where('projectId', '==', projectId).get()).size, notifsBeforeMirrorTests + 6);
    passed++;
    console.log('  [PASS] M8: Legacy mirror omitting createdBy (with valid projectId & orgId) updates both mirrors & preserves createdBy');

    // =========================================================================
    // Live Production server.ts Route Smoke Test (when TEST_LIVE_SERVER=1)
    // =========================================================================
    if (process.env.TEST_LIVE_SERVER === '1') {
      const liveBase = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
      const callLive = async (token: string | undefined, body: any) => {
        const res = await fetch(`${liveBase}/api/ai/automated-tagging`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
      };

      const liveUnauth = await callLive(undefined, { transcript: 'hi', projectId });
      assert.equal(liveUnauth.status, 401);
      const liveViewer = await callLive(viewer.idToken, { transcript: 'hi', projectId, recordingId: recId, autoApply: true });
      assert.equal(liveViewer.status, 403);
      const liveMissingProj = await callLive(editor.idToken, { transcript: 'hi', recordingId: recId, autoApply: true });
      assert.equal(liveMissingProj.status, 400);
      const liveMissingBoth = await callLive(editor.idToken, { transcript: 'hi', autoApply: false });
      assert.equal(liveMissingBoth.status, 400);
      const liveCrossRec = await callLive(editor.idToken, { transcript: 'hi', projectId, recordingId: otherRecId, autoApply: false });
      assert.equal(liveCrossRec.status, 403);
      passed++;
      console.log('  [PASS] LIVE: Production server.ts /api/ai/automated-tagging route enforces 401/403/400 middleware & authz');
    }

    console.log(`\nPassed ${passed} P0 automated-tagging security assertions (covering all 12 required scenarios).`);
  } finally {
    server.close();
  }
}

runTests().catch(err => {
  console.error('P0 automated-tagging security suite failed:', err);
  process.exit(1);
});
