import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { getAuth } from 'firebase-admin/auth';
import { appAdmin, db } from '../lib/firebaseAdmin';

const SERVER_PORT = 3205;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}`;

function assertEmulatorsReady() {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.trim()) throw new Error('FIRESTORE_EMULATOR_HOST required.');
  if (!process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()) throw new Error('FIREBASE_AUTH_EMULATOR_HOST required.');
}

async function getEmulatorToken(apiKey: string, email: string, password: string, displayName: string, onCreated: (uid: string) => void) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST!.trim();
  const res = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, returnSecureToken: true }),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`Auth Emulator signUp failed for ${email}: ${JSON.stringify(data)}`);
  onCreated(data.localId as string);
  return { uid: data.localId as string, idToken: data.idToken as string, email };
}

async function waitForHealth(timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Server health check timed out');
}

async function stopProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;
    const cleanupTimers = () => {
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve();
    };
    proc.once('exit', onExit);
    if (proc.exitCode !== null || proc.signalCode !== null) {
      proc.removeListener('exit', onExit);
      onExit();
      return;
    }
    killTimer = setTimeout(() => {
      if (settled) return;
      try { proc.kill('SIGKILL'); } catch {}
      hardTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.removeListener('exit', onExit);
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
        } else {
          reject(new Error(`Test server process pid=${proc.pid} failed to exit after SIGTERM and SIGKILL`));
        }
      }, 5_000);
    }, 5_000);
    try {
      proc.kill('SIGTERM');
    } catch {
      try { proc.kill(); } catch {}
    }
  });
}

async function api(method: string, urlPath: string, token: string, body?: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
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
  const createdUids: string[] = [];
  const track = (ref: FirebaseFirestore.DocumentReference) => { createdRefs.push(ref); return ref; };

  let serverProc: ChildProcess | null = null;
  try {
    const require = createRequire(import.meta.url);
    const tsxCli = require.resolve('tsx/cli');
    serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
      env: { ...process.env, PORT: String(SERVER_PORT), NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    await waitForHealth();

    const owner = await getEmulatorToken(apiKey, `a1_owner_${ts}@example.com`, 'Pass1234!', 'Owner', (u) => createdUids.push(u));
    const outsider = await getEmulatorToken(apiKey, `a1_out_${ts}@example.com`, 'Pass1234!', 'Outsider', (u) => createdUids.push(u));
    const closedUser = await getEmulatorToken(apiKey, `a1_closed_${ts}@example.com`, 'Pass1234!', 'Closed', (u) => createdUids.push(u));
    await track(db.collection('users').doc(closedUser.uid)).set({ uid: closedUser.uid, email: closedUser.email, accountStatus: 'closed' });

    const orgId = `org_a1_${ts}`;
    const projectId = `proj_a1_${ts}`;
    await track(db.collection('organizations').doc(orgId)).set({ id: orgId, name: 'A1 Org', ownerId: owner.uid });
    await track(db.collection('orgMembers').doc(`${orgId}_${owner.uid}`)).set({
      orgId, organizationId: orgId, userId: owner.uid, email: owner.email, status: 'active', role: 'owner',
    });
    await track(db.collection('projects').doc(projectId)).set({
      id: projectId, name: 'A1 Project', organizationId: orgId, userId: owner.uid, members: [], createdAt: new Date().toISOString(),
    });

    // 1. Mounted hardened template creation route rejects closed account (403) & allows starter creation (201)
    const closedRes = await api('POST', '/api/templates/starter_meeting_followup/create-project', closedUser.idToken, {
      projectName: 'Should Fail Closed',
    });
    assert.equal(closedRes.status, 403, `Expected 403 for closed account, got ${closedRes.status}`);

    const starterRes = await api('POST', '/api/templates/starter_meeting_followup/create-project', owner.idToken, {
      projectName: `A1 Starter Project ${ts}`,
      organizationId: orgId,
    });
    assert.equal(starterRes.status, 201, `Expected 201 for starter template, got ${starterRes.status}: ${JSON.stringify(starterRes.data)}`);
    const newProjId = starterRes.data.project?.id;
    assert.ok(newProjId);
    track(db.collection('projects').doc(newProjId));
    track(db.collection('projectMembers').doc(`${owner.uid}_${newProjId}`));
    for (const tid of starterRes.data.createdTaskIds || []) {
      track(db.collection('tasks').doc(tid));
      assert.equal((await db.collection('projectTasks').doc(tid).get()).exists, false);
    }
    console.log('✅ A1.1 Hardened template project creation route mounted & verified.');

    // 2. Mounted recommendation & notification escalation routes
    const recListOk = await api('GET', `/api/projects/${projectId}/recommendations`, owner.idToken);
    assert.equal(recListOk.status, 200);
    const recListDeny = await api('GET', `/api/projects/${projectId}/recommendations`, outsider.idToken);
    assert.equal(recListDeny.status, 403);

    const escOk = await api('GET', `/api/projects/${projectId}/notifications/outcomes`, owner.idToken);
    assert.equal(escOk.status, 200);
    const escDeny = await api('GET', `/api/projects/${projectId}/notifications/outcomes`, outsider.idToken);
    assert.equal(escDeny.status, 403);
    console.log('✅ A1.2 Recommendation & notification escalation routes mounted & authorized.');

    // 3. Reject terminal prerequisite during POST /tasks (400 INVALID_PREREQUISITE_STATE)
    const termPrereqId = `t_a1_term_${ts}`;
    await track(db.collection('tasks').doc(termPrereqId)).set({
      id: termPrereqId, projectId, organizationId: orgId, title: 'Cancelled Prereq', status: 'cancelled', resolution: { outcome: 'cancelled' }, createdBy: owner.uid,
    });
    const badPrereqCreate = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, {
      title: 'Blocked On Cancelled',
      prerequisiteTaskIds: [termPrereqId],
    });
    assert.equal(badPrereqCreate.status, 400);
    assert.equal(badPrereqCreate.data.code, 'INVALID_PREREQUISITE_STATE');
    console.log('✅ A1.3 Terminal prerequisite rejected on POST /tasks.');

    // 4. Concurrent duplicate exception creation -> one 201, one 409, guard exists
    const exTaskRes = await api('POST', `/api/projects/${projectId}/tasks`, owner.idToken, { title: 'Exception Task' });
    assert.equal(exTaskRes.status, 201);
    const exTaskId = exTaskRes.data.task.id;
    track(db.collection('tasks').doc(exTaskId));

    const [c1, c2] = await Promise.all([
      api('POST', `/api/projects/${projectId}/tasks/${exTaskId}/exceptions`, owner.idToken, { type: 'blocked', title: 'Race 1' }),
      api('POST', `/api/projects/${projectId}/tasks/${exTaskId}/exceptions`, owner.idToken, { type: 'blocked', title: 'Race 2' }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, [201, 409], `Expected [201, 409] on concurrent duplicate exception, got ${JSON.stringify(statuses)}`);
    const createdExId = c1.status === 201 ? c1.data.exception.id : c2.data.exception.id;
    track(db.collection('taskExceptions').doc(createdExId));
    const guardBlockedRef = track(db.collection('taskExceptionActiveGuards').doc(`${exTaskId}_blocked`));
    assert.equal((await guardBlockedRef.get()).exists, true, 'taskExceptionActiveGuards must be created transactionally');
    console.log('✅ A1.4 Concurrent duplicate exception creation guarded transactionally.');

    // 5. Delete task with open, acknowledged, and in_progress exceptions -> all dismissed & guards deleted
    const ackRes = await api('POST', `/api/projects/${projectId}/tasks/${exTaskId}/exceptions`, owner.idToken, { type: 'overdue', title: 'Ack Ex' });
    assert.equal(ackRes.status, 201);
    const ackId = ackRes.data.exception.id;
    track(db.collection('taskExceptions').doc(ackId));
    track(db.collection('taskExceptionActiveGuards').doc(`${exTaskId}_overdue`));
    assert.equal((await api('PATCH', `/api/exceptions/${ackId}`, owner.idToken, { status: 'acknowledged' })).status, 200);

    const ipRes = await api('POST', `/api/projects/${projectId}/tasks/${exTaskId}/exceptions`, owner.idToken, { type: 'at_risk', title: 'InProgress Ex' });
    assert.equal(ipRes.status, 201);
    const ipId = ipRes.data.exception.id;
    track(db.collection('taskExceptions').doc(ipId));
    track(db.collection('taskExceptionActiveGuards').doc(`${exTaskId}_at_risk`));
    assert.equal((await api('PATCH', `/api/exceptions/${ipId}`, owner.idToken, { status: 'in_progress' })).status, 200);

    const delRes = await api('DELETE', `/api/tasks/${exTaskId}`, owner.idToken);
    assert.equal(delRes.status, 200);
    assert.equal((await db.collection('taskExceptions').doc(createdExId).get()).data()?.status, 'dismissed');
    assert.equal((await db.collection('taskExceptions').doc(ackId).get()).data()?.status, 'dismissed');
    assert.equal((await db.collection('taskExceptions').doc(ipId).get()).data()?.status, 'dismissed');
    assert.equal((await db.collection('taskExceptionActiveGuards').doc(`${exTaskId}_blocked`).get()).exists, false);
    assert.equal((await db.collection('taskExceptionActiveGuards').doc(`${exTaskId}_overdue`).get()).exists, false);
    assert.equal((await db.collection('taskExceptionActiveGuards').doc(`${exTaskId}_at_risk`).get()).exists, false);
    console.log('✅ A1.5 Task deletion dismisses open/acknowledged/in_progress exceptions and deletes all guards.');
  } finally {
    await stopProcess(serverProc);
    for (const ref of createdRefs) {
      try { await ref.delete(); } catch {}
    }
    const auth = getAuth(appAdmin);
    for (const uid of createdUids) {
      try { await auth.deleteUser(uid); } catch {}
    }
  }
}

runTests().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
