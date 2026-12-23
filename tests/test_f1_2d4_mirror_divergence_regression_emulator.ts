import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { appAdmin, db } from '../lib/firebaseAdmin';
import { createAutomatedTaggingHandler } from '../lib/automatedTaggingHandler';
import {
  applyPersistentRecommendation,
  RecommendationServiceError,
} from '../lib/followUpRecommendationService';

const SERVER_PORT = 3201;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

function assertEmulatorsReady() {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.trim()) throw new Error('FIRESTORE_EMULATOR_HOST required.');
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()) throw new Error('FIREBASE_AUTH_EMULATOR_HOST required.');
}

async function getEmulatorToken(
  apiKey: string,
  email: string,
  password: string,
  displayName: string,
  onUserCreated?: (uid: string) => void,
  options?: { allowExisting?: boolean }
) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!.trim();
  const signUpRes = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
    }
  );
  const signUpData: any = await signUpRes.json();

  if (signUpRes.ok) {
    const uid = signUpData.localId as string;
    onUserCreated?.(uid);
    return { uid, idToken: signUpData.idToken as string, email, createdByThisRun: true };
  }

  if (signUpData?.error?.message === 'EMAIL_EXISTS') {
    if (!options?.allowExisting) {
      throw new Error(`Unexpected Auth Emulator email collision for ${email}: EMAIL_EXISTS`);
    }
    const signInRes = await fetch(
      `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    const signInData: any = await signInRes.json();
    if (!signInRes.ok) {
      throw new Error(`Auth Emulator sign-in error for ${email}: ${JSON.stringify(signInData)}`);
    }
    // Pre-existing account: never invoke onUserCreated so cleanup cannot delete it.
    return {
      uid: signInData.localId as string,
      idToken: signInData.idToken as string,
      email,
      createdByThisRun: false,
    };
  }

  throw new Error(`Auth Emulator error for ${email}: ${JSON.stringify(signUpData)}`);
}

async function deleteAndVerifyAuthUsers(
  auth: Auth,
  uids: string[],
  runStep: (label: string, fn: () => Promise<void>) => Promise<void>
): Promise<void> {
  for (const uid of uids) {
    await runStep(`delete and verify Auth user ${uid}`, async () => {
      await auth.deleteUser(uid);
      let unexpectedlyFound = false;
      try {
        await auth.getUser(uid);
        unexpectedlyFound = true;
      } catch (err: any) {
        if (err?.code !== 'auth/user-not-found') {
          throw err;
        }
      }
      if (unexpectedlyFound) {
        throw new Error(`Cleanup failed: Auth Emulator user ${uid} still exists after deleteUser`);
      }
    });
  }
}

async function waitForServerHealth(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for Express server at ${BASE_URL}/api/health`);
}

interface ProcessStopResult {
  pid: number | undefined;
  signalSent: string | null;
  exited: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    return true;
  }
}

async function stopAndWaitForProcess(
  proc: ChildProcess | null,
  timeoutMs = 5_000,
  killTimeoutMs = 5_000
): Promise<ProcessStopResult> {
  if (!proc) {
    return { pid: undefined, signalSent: null, exited: true, exitCode: null, signalCode: null };
  }
  if (proc.exitCode !== null || proc.signalCode !== null) {
    if (isPidAlive(proc.pid)) {
      throw new Error(`Process pid=${proc.pid} reported exitCode=${proc.exitCode} but is still alive`);
    }
    return {
      pid: proc.pid,
      signalSent: null,
      exited: true,
      exitCode: proc.exitCode,
      signalCode: proc.signalCode,
    };
  }

  return await new Promise<ProcessStopResult>((resolve, reject) => {
    let settled = false;
    let signalSent: string | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      proc.removeListener('exit', onExit);
      proc.removeListener('error', onError);
    };

    const finishExited = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isPidAlive(proc.pid)) {
        reject(new Error(`Server process pid=${proc.pid} emitted exit but OS process is still alive`));
        return;
      }
      resolve({
        pid: proc.pid,
        signalSent,
        exited: true,
        exitCode: proc.exitCode,
        signalCode: proc.signalCode,
      });
    };

    const onExit = () => finishExited();

    const onError = (err: Error) => {
      if (settled) return;
      if (proc.exitCode !== null || proc.signalCode !== null) {
        finishExited();
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    proc.once('exit', onExit);
    proc.once('error', onError);

    // Handle race where the process exited while listeners were being registered.
    if (proc.exitCode !== null || proc.signalCode !== null) {
      finishExited();
      return;
    }

    graceTimer = setTimeout(() => {
      if (settled) return;
      if (proc.exitCode !== null || proc.signalCode !== null) {
        finishExited();
        return;
      }
      try {
        signalSent = 'SIGKILL';
        proc.kill('SIGKILL');
      } catch (err) {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          finishExited();
          return;
        }
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      killTimer = setTimeout(() => {
        if (settled) return;
        if (proc.exitCode !== null || proc.signalCode !== null) {
          finishExited();
          return;
        }
        settled = true;
        cleanup();
        reject(
          new Error(
            `Server process (pid=${proc.pid ?? 'unknown'}, signalSent=${signalSent}) did not exit within ${timeoutMs}ms graceful + ${killTimeoutMs}ms SIGKILL timeout`
          )
        );
      }, killTimeoutMs);
    }, timeoutMs);

    try {
      signalSent = 'SIGTERM';
      proc.kill();
    } catch (err) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        finishExited();
        return;
      }
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

async function api(method: string, urlPath: string, token: string, body?: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  assertEmulatorsReady();
  const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
  const apiKey: string = cfg.apiKey;
  const ts = Date.now();
  const createdRefs: FirebaseFirestore.DocumentReference[] = [];
  const trackedTaskIds: string[] = [];
  const createdUserUids: string[] = [];
  const track = (ref: FirebaseFirestore.DocumentReference) => {
    createdRefs.push(ref);
    return ref;
  };
  const trackTask = (taskId: string) => {
    trackedTaskIds.push(taskId);
    track(db.collection('tasks').doc(taskId));
    track(db.collection('projectTasks').doc(taskId));
    return taskId;
  };

  let serverProc: ChildProcess | null = null;
  let mainError: unknown = null;

  try {
    const require = createRequire(import.meta.url);
    const tsxCliPath = require.resolve('tsx/cli');
    serverProc = spawn(process.execPath, [tsxCliPath, 'server.ts'], {
      env: { ...process.env, PORT: String(SERVER_PORT), NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let serverLogs = '';
    serverProc.stdout?.on('data', (d) => {
      serverLogs += d.toString();
    });
    serverProc.stderr?.on('data', (d) => {
      serverLogs += d.toString();
    });
    try {
      await waitForServerHealth(60_000);
    } catch (bootErr: any) {
      throw new Error(`${bootErr?.message || bootErr}\n--- SERVER LOGS ---\n${serverLogs}`);
    }

    const trackUserUid = (uid: string) => {
      if (!createdUserUids.includes(uid)) {
        createdUserUids.push(uid);
      }
    };
    const owner = await getEmulatorToken(apiKey, `f12d41_owner_${ts}@example.com`, 'Pass1234!', 'Owner', trackUserUid);
    const assignee = await getEmulatorToken(apiKey, `f12d41_assignee_${ts}@example.com`, 'Pass1234!', 'Assignee', trackUserUid);
    const outsider = await getEmulatorToken(apiKey, `f12d41_outsider_${ts}@example.com`, 'Pass1234!', 'Outsider', trackUserUid);

    const orgId = `org_f12d41_${ts}`;
    const projectId = `proj_f12d41_${ts}`;
    const otherProjId = `proj_other_f12d41_${ts}`;
    const projectData = {
      id: projectId,
      name: 'F12D41 Project',
      organizationId: orgId,
      userId: owner.uid,
      members: [],
      createdAt: new Date().toISOString(),
    };

    await track(db.collection('organizations').doc(orgId)).set({ id: orgId, name: 'F12D41 Org', ownerId: owner.uid });
    await track(db.collection('orgMembers').doc(`${orgId}_${owner.uid}`)).set({
      orgId,
      organizationId: orgId,
      userId: owner.uid,
      email: owner.email,
      name: 'Owner',
      status: 'active',
      role: 'owner',
    });
    await track(db.collection('orgMembers').doc(`${orgId}_${assignee.uid}`)).set({
      orgId,
      organizationId: orgId,
      userId: assignee.uid,
      email: assignee.email,
      name: 'Assignee',
      status: 'active',
      role: 'member',
    });
    await track(db.collection('projects').doc(projectId)).set(projectData);
    await track(db.collection('projectMembers').doc(`${assignee.uid}_${projectId}`)).set({
      projectId,
      userId: assignee.uid,
      email: assignee.email,
      role: 'editor',
      status: 'active',
    });
    await track(db.collection('projects').doc(otherProjId)).set({
      id: otherProjId,
      name: 'Other Project',
      organizationId: orgId,
      userId: owner.uid,
      members: [],
      createdAt: new Date().toISOString(),
    });

    // =========================================================================
    // Finding 1: PATCH non-completion lifecycle completion state
    // =========================================================================
    // 1.1 Canonical pending + legacy completed -> non-status update succeeds (200) and syncs
    const tCanPendLegComp = trackTask(`t_f1_pend_comp_${ts}`);
    await db.collection('tasks').doc(tCanPendLegComp).set({
      id: tCanPendLegComp,
      projectId,
      organizationId: orgId,
      title: 'Before Update',
      status: 'pending',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tCanPendLegComp).set({
      id: tCanPendLegComp,
      projectId,
      organizationId: orgId,
      title: 'Stale Completed Mirror',
      status: 'completed',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_1 = await api('PATCH', `/api/tasks/${tCanPendLegComp}`, owner.idToken, { title: 'After Canonical Update' });
    assert.equal(rF1_1.status, 200);
    assert.equal((await db.collection('tasks').doc(tCanPendLegComp).get()).data()?.title, 'After Canonical Update');
    assert.equal((await db.collection('projectTasks').doc(tCanPendLegComp).get()).data()?.title, 'Stale Completed Mirror');

    // 1.2 Canonical completed + legacy pending -> non-reopening modification rejected (409 TERMINAL_TASK_IMMUTABLE)
    const tCanCompLegPend = trackTask(`t_f1_comp_pend_${ts}`);
    await db.collection('tasks').doc(tCanCompLegPend).set({
      id: tCanCompLegPend,
      projectId,
      organizationId: orgId,
      title: 'Canonical Completed',
      status: 'completed',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tCanCompLegPend).set({
      id: tCanCompLegPend,
      projectId,
      organizationId: orgId,
      title: 'Stale Pending Mirror',
      status: 'pending',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_2 = await api('PATCH', `/api/tasks/${tCanCompLegPend}`, owner.idToken, { title: 'Should Fail' });
    assert.equal(rF1_2.status, 409);
    assert.equal(rF1_2.data.code, 'TERMINAL_TASK_IMMUTABLE');
    assert.equal((await db.collection('tasks').doc(tCanCompLegPend).get()).data()?.title, 'Canonical Completed');

    // 1.3 Canonical cancelled + legacy active -> modification rejected (409 TERMINAL_TASK_IMMUTABLE)
    const tCanCancLegAct = trackTask(`t_f1_canc_act_${ts}`);
    await db.collection('tasks').doc(tCanCancLegAct).set({
      id: tCanCancLegAct,
      projectId,
      organizationId: orgId,
      title: 'Canonical Cancelled',
      status: 'cancelled',
      resolution: { outcome: 'cancelled' },
      createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(tCanCancLegAct).set({
      id: tCanCancLegAct,
      projectId,
      organizationId: orgId,
      title: 'Stale Active Mirror',
      status: 'pending',
      createdBy: owner.uid,
    });
    const rF1_3 = await api('PATCH', `/api/tasks/${tCanCancLegAct}`, owner.idToken, { status: 'completed' });
    assert.equal(rF1_3.status, 409);
    assert.equal(rF1_3.data.code, 'TERMINAL_TASK_IMMUTABLE');

    // 1.4 Canonical missing + valid legacy document -> supported fallback remains functional
    const tLegOnly = trackTask(`t_f1_leg_only_${ts}`);
    await db.collection('projectTasks').doc(tLegOnly).set({
      id: tLegOnly,
      projectId,
      organizationId: orgId,
      title: 'Legacy Fallback Task',
      status: 'pending',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_4 = await api('PATCH', `/api/tasks/${tLegOnly}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rF1_4.status, 200);
    assert.equal((await db.collection('tasks').doc(tLegOnly).get()).data()?.status, 'in_progress');
    assert.equal((await db.collection('projectTasks').doc(tLegOnly).get()).data()?.status, 'pending');

    // 1.5a Canonical pending/unresolved (resolution.note) + legacy resolution.outcome='resolved' -> canonical resolution preserved
    const tResPendLegObj = trackTask(`t_f1_res_pend_obj_${ts}`);
    await db.collection('tasks').doc(tResPendLegObj).set({
      id: tResPendLegObj,
      projectId,
      organizationId: orgId,
      title: 'Pending With Note',
      status: 'pending',
      resolution: { note: 'keep-pending-note' },
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tResPendLegObj).set({
      id: tResPendLegObj,
      projectId,
      organizationId: orgId,
      title: 'Stale Resolved Mirror',
      status: 'completed',
      resolution: { outcome: 'resolved' },
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_5a = await api('PATCH', `/api/tasks/${tResPendLegObj}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rF1_5a.status, 200);
    assert.deepEqual((await db.collection('tasks').doc(tResPendLegObj).get()).data()?.resolution, { note: 'keep-pending-note' });

    // 1.5b Canonical completed + unresolved resolution object + legacy resolution.outcome='resolved' -> reopen preserves canonical resolution
    const tResReopenLegObj = trackTask(`t_f1_res_reopen_obj_${ts}`);
    await db.collection('tasks').doc(tResReopenLegObj).set({
      id: tResReopenLegObj,
      projectId,
      organizationId: orgId,
      title: 'Completed Unresolved Obj',
      status: 'completed',
      resolution: { outcome: 'pending_review', note: 'keep-canonical-resolution' },
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tResReopenLegObj).set({
      id: tResReopenLegObj,
      projectId,
      organizationId: orgId,
      title: 'Stale Resolved Obj Mirror',
      status: 'completed',
      resolution: { outcome: 'resolved' },
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_5b = await api('PATCH', `/api/tasks/${tResReopenLegObj}`, owner.idToken, { status: 'pending' });
    assert.equal(rF1_5b.status, 200);
    assert.equal(rF1_5b.data?.task?.status, 'pending');
    assert.deepEqual((await db.collection('tasks').doc(tResReopenLegObj).get()).data()?.resolution, {
      outcome: 'pending_review',
      note: 'keep-canonical-resolution',
    });

    // 1.6a Canonical pending (resolutionOutcome='pending_review') + legacy resolutionOutcome='resolved' -> preserved
    const tResPendLegStr = trackTask(`t_f1_res_pend_str_${ts}`);
    await db.collection('tasks').doc(tResPendLegStr).set({
      id: tResPendLegStr,
      projectId,
      organizationId: orgId,
      title: 'Pending With Outcome Str',
      status: 'pending',
      resolutionOutcome: 'pending_review',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tResPendLegStr).set({
      id: tResPendLegStr,
      projectId,
      organizationId: orgId,
      title: 'Stale Resolved Str Mirror',
      status: 'completed',
      resolutionOutcome: 'resolved',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_6a = await api('PATCH', `/api/tasks/${tResPendLegStr}`, owner.idToken, { status: 'in_progress' });
    assert.equal(rF1_6a.status, 200);
    assert.equal((await db.collection('tasks').doc(tResPendLegStr).get()).data()?.resolutionOutcome, 'pending_review');

    // 1.6b Canonical completed + resolutionOutcome='pending_review' + legacy resolutionOutcome='resolved' -> reopen preserves canonical resolutionOutcome
    const tResReopenLegStr = trackTask(`t_f1_res_reopen_str_${ts}`);
    await db.collection('tasks').doc(tResReopenLegStr).set({
      id: tResReopenLegStr,
      projectId,
      organizationId: orgId,
      title: 'Completed Unresolved Str',
      status: 'completed',
      resolutionOutcome: 'pending_review',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tResReopenLegStr).set({
      id: tResReopenLegStr,
      projectId,
      organizationId: orgId,
      title: 'Stale Resolved Str Mirror',
      status: 'completed',
      resolutionOutcome: 'resolved',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_6b = await api('PATCH', `/api/tasks/${tResReopenLegStr}`, owner.idToken, { status: 'pending' });
    assert.equal(rF1_6b.status, 200);
    assert.equal((await db.collection('tasks').doc(tResReopenLegStr).get()).data()?.resolutionOutcome, 'pending_review');

    // 1.7 Canonical resolved (resolution.outcome='resolved') + legacy unresolved -> reopen deletes canonical resolution
    const tCanResLegUnres = trackTask(`t_f1_can_res_leg_unres_${ts}`);
    await db.collection('tasks').doc(tCanResLegUnres).set({
      id: tCanResLegUnres,
      projectId,
      organizationId: orgId,
      title: 'Canonical Resolved',
      status: 'completed',
      resolution: { outcome: 'resolved', resolvedAt: new Date().toISOString() },
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tCanResLegUnres).set({
      id: tCanResLegUnres,
      projectId,
      organizationId: orgId,
      title: 'Legacy Unresolved',
      status: 'completed',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_7 = await api('PATCH', `/api/tasks/${tCanResLegUnres}`, owner.idToken, { status: 'pending' });
    assert.equal(rF1_7.status, 200);
    assert.equal((await db.collection('tasks').doc(tCanResLegUnres).get()).data()?.resolution, undefined);
    assert.equal((await db.collection('projectTasks').doc(tCanResLegUnres).get()).data()?.resolution, undefined);

    // 1.8 Canonical legacy-format resolutionOutcome='resolved' + legacy unresolved -> reopen deletes canonical resolutionOutcome
    const tCanLegFmt = trackTask(`t_f1_can_leg_fmt_${ts}`);
    await db.collection('tasks').doc(tCanLegFmt).set({
      id: tCanLegFmt,
      projectId,
      organizationId: orgId,
      title: 'Canonical Legacy Format',
      status: 'completed',
      resolutionOutcome: 'resolved',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tCanLegFmt).set({
      id: tCanLegFmt,
      projectId,
      organizationId: orgId,
      title: 'Legacy Unresolved',
      status: 'completed',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_8 = await api('PATCH', `/api/tasks/${tCanLegFmt}`, owner.idToken, { status: 'pending' });
    assert.equal(rF1_8.status, 200);
    assert.equal((await db.collection('tasks').doc(tCanLegFmt).get()).data()?.resolutionOutcome, undefined);

    // 1.9 Canonical absent + resolved legacy fallback -> reopen deletes resolution & resolutionOutcome on both backfilled canonical and legacy
    const tLegResFallback = trackTask(`t_f1_leg_res_fb_${ts}`);
    await db.collection('projectTasks').doc(tLegResFallback).set({
      id: tLegResFallback,
      projectId,
      organizationId: orgId,
      title: 'Legacy Resolved Fallback',
      status: 'completed',
      resolution: { outcome: 'resolved' },
      resolutionOutcome: 'resolved',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const rF1_9 = await api('PATCH', `/api/tasks/${tLegResFallback}`, owner.idToken, { status: 'pending' });
    assert.equal(rF1_9.status, 200);
    const tF1_9Can = (await db.collection('tasks').doc(tLegResFallback).get()).data();
    const tF1_9Leg = (await db.collection('projectTasks').doc(tLegResFallback).get()).data();
    assert.equal(tF1_9Can?.status, 'pending');
    assert.equal(tF1_9Leg?.status, 'completed');
    assert.equal(tF1_9Can?.resolution, undefined);
    assert.equal(tF1_9Can?.resolutionOutcome, undefined);
    assert.deepEqual(tF1_9Leg?.resolution, { outcome: 'resolved' });
    assert.equal(tF1_9Leg?.resolutionOutcome, 'resolved');
    console.log('✅ Finding 1 (PATCH canonical completion & resolution authority) passed.');

    // =========================================================================
    // Finding 2: Follow-up recommendation fail-closed project ownership
    // =========================================================================
    const actor = { uid: owner.uid, email: owner.email, displayName: 'Owner' };
    const seedRec = async (recId: string, sourceTaskId: string) => {
      await track(db.collection('projects').doc(projectId).collection('followUpRecommendations').doc(recId)).set({
        id: recId,
        projectId,
        organizationId: orgId,
        type: 'escalate_blocked_task',
        title: `Rec ${recId}`,
        supportedApplyActions: ['transition_task_status'],
        sourceTaskId,
        targetKind: 'task',
        targetId: sourceTaskId,
        status: 'approved',
        version: 1,
        history: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      return recId;
    };

    // 2.1 Canonical valid projectId + divergent legacy -> succeeds
    const tRecValid = trackTask(`t_rec_valid_${ts}`);
    await db.collection('tasks').doc(tRecValid).set({
      id: tRecValid, projectId, organizationId: orgId, title: 'Rec Valid', status: 'pending', activityHistory: [],
    });
    await db.collection('projectTasks').doc(tRecValid).set({
      id: tRecValid, projectId: otherProjId, organizationId: orgId, title: 'Stale', status: 'cancelled', activityHistory: [],
    });
    const rec21 = await seedRec(`rec_21_${ts}`, tRecValid);
    await applyPersistentRecommendation(db, {
      projectId,
      projectData,
      organizationId: orgId,
      recommendationId: rec21,
      actor,
      payload: { actionType: 'transition_task_status', status: 'in_progress' },
    });
    assert.equal((await db.collection('tasks').doc(tRecValid).get()).data()?.status, 'in_progress');
    assert.equal((await db.collection('projectTasks').doc(tRecValid).get()).data()?.status, 'cancelled');

    // 2.2 Canonical missing projectId (even with valid legacy mirror) -> rejected, zero writes
    const tRecMissingProj = trackTask(`t_rec_miss_proj_${ts}`);
    await db.collection('tasks').doc(tRecMissingProj).set({
      id: tRecMissingProj, organizationId: orgId, title: 'Missing Proj', status: 'pending',
    });
    await db.collection('projectTasks').doc(tRecMissingProj).set({
      id: tRecMissingProj, projectId, organizationId: orgId, title: 'Valid Legacy', status: 'pending',
    });
    const rec22 = await seedRec(`rec_22_${ts}`, tRecMissingProj);
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId,
          projectData,
          organizationId: orgId,
          recommendationId: rec22,
          actor,
          payload: { actionType: 'transition_task_status', status: 'in_progress' },
        }),
      (err: any) => err instanceof RecommendationServiceError && err.statusCode === 400 && err.errorCode === 'MISSING_PROJECT_ID'
    );
    assert.equal((await db.collection('tasks').doc(tRecMissingProj).get()).data()?.status, 'pending');

    // 2.3 Canonical empty projectId -> rejected, zero writes
    const tRecEmptyProj = trackTask(`t_rec_empty_proj_${ts}`);
    await db.collection('tasks').doc(tRecEmptyProj).set({
      id: tRecEmptyProj, projectId: '   ', organizationId: orgId, title: 'Empty Proj', status: 'pending',
    });
    const rec23 = await seedRec(`rec_23_${ts}`, tRecEmptyProj);
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId,
          projectData,
          organizationId: orgId,
          recommendationId: rec23,
          actor,
          payload: { actionType: 'transition_task_status', status: 'in_progress' },
        }),
      (err: any) => err instanceof RecommendationServiceError && err.statusCode === 400 && err.errorCode === 'MISSING_PROJECT_ID'
    );

    // 2.4 Canonical wrong projectId -> rejected (403 PROJECT_MISMATCH), zero writes
    const tRecWrongProj = trackTask(`t_rec_wrong_proj_${ts}`);
    await db.collection('tasks').doc(tRecWrongProj).set({
      id: tRecWrongProj, projectId: otherProjId, organizationId: orgId, title: 'Other Proj', status: 'pending',
    });
    const rec24 = await seedRec(`rec_24_${ts}`, tRecWrongProj);
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId,
          projectData,
          organizationId: orgId,
          recommendationId: rec24,
          actor,
          payload: { actionType: 'transition_task_status', status: 'in_progress' },
        }),
      (err: any) => err instanceof RecommendationServiceError && err.statusCode === 403 && err.errorCode === 'PROJECT_MISMATCH'
    );
    assert.equal((await db.collection('tasks').doc(tRecWrongProj).get()).data()?.status, 'pending');

    // 2.4b Canonical null projectId -> rejected (400 MISSING_PROJECT_ID), zero writes
    const tRecNullProj = trackTask(`t_rec_null_proj_${ts}`);
    await db.collection('tasks').doc(tRecNullProj).set({
      id: tRecNullProj, projectId: null, organizationId: orgId, title: 'Null Proj', status: 'pending',
    });
    const rec24b = await seedRec(`rec_24b_${ts}`, tRecNullProj);
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId,
          projectData,
          organizationId: orgId,
          recommendationId: rec24b,
          actor,
          payload: { actionType: 'transition_task_status', status: 'in_progress' },
        }),
      (err: any) => err instanceof RecommendationServiceError && err.statusCode === 400 && err.errorCode === 'MISSING_PROJECT_ID'
    );
    assert.equal((await db.collection('tasks').doc(tRecNullProj).get()).data()?.status, 'pending');

    // 2.4c Canonical numeric projectId -> rejected (400 MISSING_PROJECT_ID), zero writes
    const tRecNumProj = trackTask(`t_rec_num_proj_${ts}`);
    await db.collection('tasks').doc(tRecNumProj).set({
      id: tRecNumProj, projectId: 12345 as any, organizationId: orgId, title: 'Numeric Proj', status: 'pending',
    });
    const rec24c = await seedRec(`rec_24c_${ts}`, tRecNumProj);
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId,
          projectData,
          organizationId: orgId,
          recommendationId: rec24c,
          actor,
          payload: { actionType: 'transition_task_status', status: 'in_progress' },
        }),
      (err: any) => err instanceof RecommendationServiceError && err.statusCode === 400 && err.errorCode === 'MISSING_PROJECT_ID'
    );
    assert.equal((await db.collection('tasks').doc(tRecNumProj).get()).data()?.status, 'pending');

    // 2.5 Canonical missing + valid legacy task -> supported fallback works
    const tRecLegFallback = trackTask(`t_rec_leg_${ts}`);
    await db.collection('projectTasks').doc(tRecLegFallback).set({
      id: tRecLegFallback, projectId, organizationId: orgId, title: 'Legacy Rec Task', status: 'pending', activityHistory: [],
    });
    const rec25 = await seedRec(`rec_25_${ts}`, tRecLegFallback);
    await applyPersistentRecommendation(db, {
      projectId,
      projectData,
      organizationId: orgId,
      recommendationId: rec25,
      actor,
      payload: { actionType: 'transition_task_status', status: 'in_progress' },
    });
    assert.equal((await db.collection('tasks').doc(tRecLegFallback).get()).data()?.status, 'in_progress');
    assert.equal((await db.collection('projectTasks').doc(tRecLegFallback).get()).data()?.status, 'pending');
    console.log('✅ Finding 2 (Follow-up recommendation fail-closed project ownership) passed.');

    // =========================================================================
    // Finding 3: Downstream lifecycle regression coverage (cancel prerequisite)
    // =========================================================================
    const prereqCancel = trackTask(`t_prereq_cancel_${ts}`);
    await db.collection('tasks').doc(prereqCancel).set({
      id: prereqCancel, projectId, organizationId: orgId, title: 'Prereq To Cancel', status: 'pending', createdBy: owner.uid, activityHistory: [],
    });
    await db.collection('projectTasks').doc(prereqCancel).set({
      id: prereqCancel, projectId, organizationId: orgId, title: 'Prereq To Cancel', status: 'pending', createdBy: owner.uid, activityHistory: [],
    });

    // 3a. Downstream canonical active, legacy mirror terminal & otherProjId -> canonical active IS blocked
    const downCanActLegTerm = trackTask(`t_down_can_act_${ts}`);
    await db.collection('tasks').doc(downCanActLegTerm).set({
      id: downCanActLegTerm, projectId, organizationId: orgId, title: 'Down Active', status: 'pending', prerequisiteTaskIds: [prereqCancel], createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(downCanActLegTerm).set({
      id: downCanActLegTerm, projectId: otherProjId, organizationId: orgId, title: 'Down Stale Term', status: 'cancelled', prerequisiteTaskIds: [prereqCancel], createdBy: owner.uid,
    });

    // 3b. Downstream canonical terminal (completed), legacy mirror active -> canonical terminal NOT modified
    const downCanTermLegAct = trackTask(`t_down_can_term_${ts}`);
    await db.collection('tasks').doc(downCanTermLegAct).set({
      id: downCanTermLegAct, projectId, organizationId: orgId, title: 'Down Term', status: 'completed', prerequisiteTaskIds: [prereqCancel], createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(downCanTermLegAct).set({
      id: downCanTermLegAct, projectId, organizationId: orgId, title: 'Down Stale Act', status: 'pending', prerequisiteTaskIds: [prereqCancel], createdBy: owner.uid,
    });

    // 3c. Downstream exists ONLY in legacy projectTasks -> legacy fallback gets blocked
    const downLegOnly = trackTask(`t_down_leg_only_${ts}`);
    await db.collection('projectTasks').doc(downLegOnly).set({
      id: downLegOnly, projectId, organizationId: orgId, title: 'Down Legacy Only', status: 'pending', prerequisiteTaskIds: [prereqCancel], createdBy: owner.uid,
    });

    // 3d. Cross-project canonical downstream -> NOT modified
    const downCrossProj = trackTask(`t_down_cross_${ts}`);
    await db.collection('tasks').doc(downCrossProj).set({
      id: downCrossProj, projectId: otherProjId, organizationId: orgId, title: 'Down Cross Proj', status: 'pending', prerequisiteTaskIds: [prereqCancel], createdBy: owner.uid,
    });

    const cancelRes = await api('POST', `/api/tasks/${prereqCancel}/cancel`, owner.idToken, { reason: 'Lifecycle test' });
    assert.equal(cancelRes.status, 200);
    assert.equal((await db.collection('tasks').doc(downCanActLegTerm).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');
    assert.equal((await db.collection('projectTasks').doc(downCanActLegTerm).get()).data()?.dependencyState, undefined);
    assert.equal((await db.collection('tasks').doc(downCanTermLegAct).get()).data()?.dependencyState, undefined);
    assert.equal((await db.collection('tasks').doc(downLegOnly).get()).data()?.dependencyState, 'blocked_by_terminal_prerequisite');
    assert.equal((await db.collection('projectTasks').doc(downLegOnly).get()).data()?.dependencyState, undefined);
    assert.equal((await db.collection('tasks').doc(downCrossProj).get()).data()?.dependencyState, undefined);
    const prereqHist = (await db.collection('tasks').doc(prereqCancel).get()).data()?.activityHistory || [];
    assert.equal(prereqHist.length, 1);
    console.log('✅ Finding 3 (Downstream lifecycle regression coverage) passed.');

    // =========================================================================
    // Finding 4: Notification regression coverage (completion-first + dedup)
    // =========================================================================
    const prereqDone = trackTask(`t_prereq_done_${ts}`);
    await db.collection('tasks').doc(prereqDone).set({
      id: prereqDone, projectId, organizationId: orgId, title: 'Prereq To Complete', status: 'in_progress', createdBy: owner.uid, activityHistory: [],
    });
    const downNotify = trackTask(`t_down_notify_${ts}`);
    await db.collection('tasks').doc(downNotify).set({
      id: downNotify,
      projectId,
      organizationId: orgId,
      title: 'Downstream Notify Target',
      status: 'pending',
      prerequisiteTaskIds: [prereqDone],
      assigneeId: assignee.uid,
      assigneeEmail: assignee.email,
      createdBy: owner.uid,
    });
    // Stale legacy mirror has outsider email — must NOT trigger unauthorized notification
    await db.collection('projectTasks').doc(downNotify).set({
      id: downNotify,
      projectId,
      organizationId: orgId,
      title: 'Downstream Notify Target',
      status: 'pending',
      prerequisiteTaskIds: [prereqDone],
      assigneeId: outsider.uid,
      assigneeEmail: outsider.email,
      createdBy: owner.uid,
    });

    const completePrereqRes = await api('PATCH', `/api/tasks/${prereqDone}`, owner.idToken, { status: 'completed' });
    assert.equal(completePrereqRes.status, 200, `Expected 200 on first completion, got ${completePrereqRes.status}`);
    assert.equal((await db.collection('tasks').doc(prereqDone).get()).data()?.status, 'completed');

    const notifsSnap = await db.collection('notifications').where('taskId', '==', downNotify).get();
    assert.equal(notifsSnap.size, 1, 'Expected exactly 1 prerequisite-completion notification for canonical assignee');
    const firstNotifDoc = notifsSnap.docs[0];
    const deterministicNotifId = firstNotifDoc.id;
    assert.equal(firstNotifDoc.data()?.recipientEmail, assignee.email);
    assert.equal(firstNotifDoc.data()?.userId, assignee.uid);
    notifsSnap.docs.forEach((d) => track(d.ref));

    const outsiderNotifsBefore = await db
      .collection('notifications')
      .where('taskId', '==', downNotify)
      .where('userId', '==', outsider.uid)
      .get();
    assert.equal(outsiderNotifsBefore.size, 0, 'Stale legacy assignee must not receive a notification');

    // Re-open and assert reopen succeeded + canonical status actually reopened
    const reopenPrereqRes = await api('PATCH', `/api/tasks/${prereqDone}`, owner.idToken, { status: 'in_progress' });
    assert.equal(reopenPrereqRes.status, 200, `Expected 200 on reopen, got ${reopenPrereqRes.status}`);
    assert.equal((await db.collection('tasks').doc(prereqDone).get()).data()?.status, 'in_progress');

    // Re-complete and assert second completion succeeded + canonical status reached completed again
    const recompletePrereqRes = await api('PATCH', `/api/tasks/${prereqDone}`, owner.idToken, { status: 'completed' });
    assert.equal(recompletePrereqRes.status, 200, `Expected 200 on re-completion, got ${recompletePrereqRes.status}`);
    assert.equal((await db.collection('tasks').doc(prereqDone).get()).data()?.status, 'completed');

    const notifsAfterRetry = await db.collection('notifications').where('taskId', '==', downNotify).get();
    assert.equal(notifsAfterRetry.size, 1, 'Deterministic notification ID must prevent duplicate notifications on retry');
    assert.equal(notifsAfterRetry.docs[0].id, deterministicNotifId, 'Notification document ID must remain identical across retry');
    assert.equal(notifsAfterRetry.docs[0].data()?.recipientEmail, assignee.email);
    assert.equal(notifsAfterRetry.docs[0].data()?.userId, assignee.uid);

    const outsiderNotifsAfter = await db
      .collection('notifications')
      .where('taskId', '==', downNotify)
      .where('recipientEmail', '==', outsider.email)
      .get();
    assert.equal(outsiderNotifsAfter.size, 0, 'Stale legacy assignee must not receive a notification on retry');

    const prereqDoneHist = (await db.collection('tasks').doc(prereqDone).get()).data()?.activityHistory || [];
    assert.equal(prereqDoneHist.length, 4, 'Expected 4 lifecycle entries (complete, status_changed + status_reopened, re-complete) without duplicates');
    const uniqueHistIds = new Set(prereqDoneHist.map((entry: any) => entry.id));
    assert.equal(uniqueHistIds.size, 4, 'Activity history entries must have unique IDs');
    console.log('✅ Finding 4 (Notification dedup & canonical recipient isolation) passed.');

    // =========================================================================
    // Finding 5: Automated tagging (deterministic stub + invalid canonical ownership)
    // =========================================================================
    const tTagDiv = trackTask(`t_tag_div_${ts}`);
    await db.collection('tasks').doc(tTagDiv).set({
      id: tTagDiv,
      projectId,
      organizationId: orgId,
      title: 'Tag Divergent Canonical',
      status: 'pending',
      assigneeEmail: '',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(tTagDiv).set({
      id: tTagDiv,
      projectId: otherProjId,
      organizationId: 'stale_org',
      title: 'Stale Legacy Tag',
      status: 'cancelled',
      createdBy: 'stale_user',
      activityHistory: [],
    });

    const makeHandler = (taskIdToReturn: string) =>
      createAutomatedTaggingHandler({
        db,
        aiGen: {
          models: {
            generateContent: async () => ({
              text: JSON.stringify({
                summaryOfMentions: '1 mention detected',
                detections: [
                  {
                    memberEmail: owner.email,
                    memberName: 'Owner',
                    taskId: taskIdToReturn,
                    taskTitle: 'Tag Divergent Canonical',
                    transcriptQuote: 'Owner will handle this',
                    confidence: 0.95,
                  },
                ],
              }),
            }),
          },
        },
        verifyAiResourceAccess: async () => ({ allowed: true, status: 200, message: 'OK' }),
        resolveUserContext: async () => ({ userId: owner.uid, email: owner.email, plan: 'enterprise' }),
        admitExpensiveOperation: () => ({ release: () => {} }),
        trackAIUsage: async () => {},
        executeMeteredAi: async (_req, _res, _uid, _feat, fn) => ({ ok: true, value: await fn() }),
      });

    let tagStatus = 200;
    let tagBody: any = null;
    await makeHandler(tTagDiv)(
      {
        user: { uid: owner.uid, email: owner.email, name: 'Owner' },
        body: { projectId, autoApply: true, transcript: 'Owner will handle this task' },
      } as any,
      {
        status(code: number) {
          tagStatus = code;
          return this;
        },
        json(payload: any) {
          tagBody = payload;
          return this;
        },
      } as any
    );
    assert.equal(tagStatus, 200, `Expected 200, got ${tagStatus}: ${JSON.stringify(tagBody)}`);
    assert.equal((await db.collection('tasks').doc(tTagDiv).get()).data()?.assigneeEmail, owner.email);
    assert.equal((await db.collection('projectTasks').doc(tTagDiv).get()).data()?.assigneeEmail, undefined);

    // Invalid canonical project ownership must still be rejected with 403 and zero writes
    const tTagBadProj = trackTask(`t_tag_bad_proj_${ts}`);
    await db.collection('tasks').doc(tTagBadProj).set({
      id: tTagBadProj,
      projectId: otherProjId,
      organizationId: orgId,
      title: 'Wrong Project Canonical',
      status: 'pending',
      assigneeEmail: '',
    });
    await db.collection('projectTasks').doc(tTagBadProj).set({
      id: tTagBadProj,
      projectId,
      organizationId: orgId,
      title: 'Stale Matching Mirror',
      status: 'pending',
      assigneeEmail: '',
    });
    let badTagStatus = 200;
    await makeHandler(tTagBadProj)(
      {
        user: { uid: owner.uid, email: owner.email, name: 'Owner' },
        body: { projectId, autoApply: true, transcript: 'Owner will handle this task' },
      } as any,
      {
        status(code: number) {
          badTagStatus = code;
          return this;
        },
        json() {
          return this;
        },
      } as any
    );
    assert.equal(badTagStatus, 403);
    assert.equal((await db.collection('tasks').doc(tTagBadProj).get()).data()?.assigneeEmail, '');
    console.log('✅ Finding 5 (Automated tagging deterministic stub & ownership rejection) passed.');

    // =========================================================================
    // Finding 6: Harness self-tests (partial Auth, EMAIL_EXISTS ownership, direct Node exit)
    // =========================================================================
    const authAdmin = getAuth(appAdmin);
    const partialUids: string[] = [];
    const registerPartialUid = (uid: string) => {
      if (!partialUids.includes(uid)) partialUids.push(uid);
    };
    let setupFailedAsExpected = false;
    try {
      await getEmulatorToken(apiKey, `f12d422_partial1_${ts}@example.com`, 'Pass1234!', 'Partial1', registerPartialUid);
      throw new Error('SIMULATED_PARTIAL_AUTH_FAILURE');
    } catch (err: any) {
      if (err?.message === 'SIMULATED_PARTIAL_AUTH_FAILURE') {
        setupFailedAsExpected = true;
      } else {
        throw err;
      }
    } finally {
      const partialCleanupErrors: Error[] = [];
      await deleteAndVerifyAuthUsers(authAdmin, partialUids, async (label, fn) => {
        try {
          await fn();
        } catch (err) {
          partialCleanupErrors.push(err instanceof Error ? err : new Error(`${label}: ${String(err)}`));
        }
      });
      assert.equal(partialCleanupErrors.length, 0, 'Partial Auth cleanup must succeed without errors');
    }
    assert.equal(setupFailedAsExpected, true);
    assert.equal(partialUids.length, 1, 'Already-created Auth UID must be tracked before subsequent failure');

    // Verify EMAIL_EXISTS fails closed by default and, even with allowExisting: true, never transfers cleanup ownership
    const preexistingEmail = `f12d4221_preexisting_${ts}@example.com`;
    const preexistingUser = await authAdmin.createUser({
      email: preexistingEmail,
      password: 'Pass1234!',
      displayName: 'Preexisting User',
    });
    const collisionTrackedUids: string[] = [];
    const registerCollisionUid = (uid: string) => {
      if (!collisionTrackedUids.includes(uid)) collisionTrackedUids.push(uid);
    };
    try {
      await assert.rejects(
        () => getEmulatorToken(apiKey, preexistingEmail, 'Pass1234!', 'Collision', registerCollisionUid),
        /EMAIL_EXISTS/
      );
      assert.equal(collisionTrackedUids.length, 0, 'Default fail-closed collision must not register existing UID');

      const existingSignIn = await getEmulatorToken(
        apiKey,
        preexistingEmail,
        'Pass1234!',
        'Collision',
        registerCollisionUid,
        { allowExisting: true }
      );
      assert.equal(existingSignIn.uid, preexistingUser.uid);
      assert.equal(existingSignIn.createdByThisRun, false);
      assert.equal(
        collisionTrackedUids.length,
        0,
        'EMAIL_EXISTS fallback must NOT register pre-existing UID for cleanup deletion'
      );

      // Running cleanup on tracked UIDs must leave the pre-existing account untouched
      await deleteAndVerifyAuthUsers(authAdmin, collisionTrackedUids, async (_label, fn) => fn());
      const stillExists = await authAdmin.getUser(preexistingUser.uid);
      assert.equal(stillExists.uid, preexistingUser.uid, 'Pre-existing Auth user must remain intact');
    } finally {
      await deleteAndVerifyAuthUsers(authAdmin, [preexistingUser.uid], async (_label, fn) => fn());
    }

    const dummyProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      shell: false,
    });
    const dummyStop = await stopAndWaitForProcess(dummyProc, 500, 2_000);
    assert.equal(dummyStop.exited, true);
    assert.equal(isPidAlive(dummyStop.pid), false, 'Dummy Node child process must be confirmed exited');
    console.log('✅ Finding 6 (Partial Auth, EMAIL_EXISTS ownership safety, & direct Node exit) passed.');

    // =========================================================================
    // Finding 7 (F1.2D.5): Canonical-only creation & W-05 deletion no-resurrection
    // =========================================================================
    // 7.1 New task creation writes canonical tasks/{taskId} only (no projectTasks mirror)
    const createRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Canonical Only Created Task',
      status: 'pending',
    });
    assert.equal(createRes.status, 201);
    const createdCanonicalId = trackTask(createRes.data?.task?.id);
    assert.ok(createdCanonicalId, 'Expected created task id');
    assert.equal((await db.collection('tasks').doc(createdCanonicalId).get()).exists, true);
    assert.equal((await db.collection('projectTasks').doc(createdCanonicalId).get()).exists, false);

    // 7.2 W-05 deletion removes both canonical and legacy mirror, preventing fallback resurrection
    const delTaskId = trackTask(`t_w05_delete_${ts}`);
    await db.collection('tasks').doc(delTaskId).set({
      id: delTaskId,
      projectId,
      organizationId: orgId,
      title: 'Task To Delete W-05',
      status: 'pending',
      createdBy: owner.uid,
      activityHistory: [],
    });
    await db.collection('projectTasks').doc(delTaskId).set({
      id: delTaskId,
      projectId,
      organizationId: orgId,
      title: 'Stale Mirror To Delete W-05',
      status: 'pending',
      createdBy: owner.uid,
      activityHistory: [],
    });
    const delNotifRef = track(db.collection('taskNotifications').doc(`notif_w05_${ts}`));
    await delNotifRef.set({
      id: `notif_w05_${ts}`,
      taskId: delTaskId,
      projectId,
      userId: assignee.uid,
      status: 'pending',
      createdAt: new Date().toISOString(),
    });

    const delRes = await api('DELETE', `/api/tasks/${delTaskId}`, owner.idToken);
    assert.equal(delRes.status, 200, `Expected 200 on DELETE, got ${delRes.status}: ${JSON.stringify(delRes.data)}`);
    assert.equal((await db.collection('tasks').doc(delTaskId).get()).exists, false, 'Canonical task must be deleted');
    assert.equal((await db.collection('projectTasks').doc(delTaskId).get()).exists, false, 'Legacy mirror must be deleted by W-05');

    const getDeletedRes = await api('GET', `/api/tasks/${delTaskId}`, owner.idToken);
    assert.equal(getDeletedRes.status, 404, 'GET deleted task must return 404 (no fallback resurrection)');

    const listProjectTasksRes = await api('GET', `/api/projects/${projectId}/tasks`, owner.idToken);
    assert.equal(listProjectTasksRes.status, 200);
    const listedIds = (listProjectTasksRes.data?.tasks || []).map((t: any) => t.id);
    assert.equal(listedIds.includes(delTaskId), false, 'Project task listing must exclude deleted task');

    const delNotifAfter = (await delNotifRef.get()).data();
    assert.equal(delNotifAfter?.status, 'cancelled', 'Pending taskNotification for deleted task must be cancelled');
    const delAuditLogs = await db
      .collection('taskAuditLogs')
      .where('projectId', '==', projectId)
      .where('taskId', '==', delTaskId)
      .get();
    assert.equal(delAuditLogs.size >= 1, true, 'Expected taskAuditLogs deletion audit record');
    delAuditLogs.docs.forEach((d) => track(d.ref));
    console.log('✅ Finding 7 (F1.2D.5 canonical-only creation & W-05 deletion no-resurrection) passed.');

    console.log('\n================================================================================');
    console.log('ALL F1.2D.4.1 HARDENED MIRROR-DIVERGENCE REGRESSION TESTS PASSED!');
    console.log('================================================================================');
  } catch (err) {
    mainError = err;
    throw err;
  } finally {
    const cleanupErrors: Error[] = [];
    const runCleanupStep = async (label: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (err) {
        const errObj = err instanceof Error ? err : new Error(`${label}: ${String(err)}`);
        cleanupErrors.push(errObj);
        console.error(`❌ Cleanup step "${label}" failed:`, errObj);
      }
    };

    let serverStopResult: ProcessStopResult | null = null;
    await runCleanupStep('stopAndWaitForProcess(serverProc)', async () => {
      serverStopResult = await stopAndWaitForProcess(serverProc);
    });

    const trackedActivityRefs: FirebaseFirestore.DocumentReference[] = [];
    await runCleanupStep('query projectActivities', async () => {
      const actSnap = await db.collection('projectActivities').where('projectId', '==', `proj_f12d41_${ts}`).get();
      for (const docSnap of actSnap.docs) {
        trackedActivityRefs.push(docSnap.ref);
        createdRefs.push(docSnap.ref);
      }
    });

    for (const ref of createdRefs) {
      await runCleanupStep(`delete doc ${ref.path}`, async () => {
        await ref.delete();
      });
    }

    await runCleanupStep('verify Firestore cleanup', async () => {
      for (const tid of trackedTaskIds) {
        const [tSnap, ptSnap] = await Promise.all([
          db.collection('tasks').doc(tid).get(),
          db.collection('projectTasks').doc(tid).get(),
        ]);
        assert.equal(tSnap.exists, false, `Cleanup failed: tasks/${tid} still exists`);
        assert.equal(ptSnap.exists, false, `Cleanup failed: projectTasks/${tid} still exists`);
      }
      for (const ref of createdRefs) {
        const snap = await ref.get();
        assert.equal(snap.exists, false, `Cleanup failed: ${ref.path} still exists`);
      }
    });

    const auth = getAuth(appAdmin);
    await deleteAndVerifyAuthUsers(auth, createdUserUids, runCleanupStep);

    if (mainError === null && cleanupErrors.length > 0) {
      throw cleanupErrors[0];
    }

    if (cleanupErrors.length === 0) {
      console.log(
        `✅ Cleanup verified: serverProc pid=${serverStopResult?.pid} exited (signal=${serverStopResult?.signalSent}, exitCode=${serverStopResult?.exitCode}, signalCode=${serverStopResult?.signalCode}), ${createdRefs.length} Firestore docs deleted, ${createdUserUids.length} Auth Emulator users absent.`
      );
    }
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ F1.2D.4.1 regression test failed:', err);
    process.exit(1);
  });
