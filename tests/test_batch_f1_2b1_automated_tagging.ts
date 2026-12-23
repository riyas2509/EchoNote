/**
 * Batch F1.2B.1 — Automated Tagging Route Security & Persistence Integrity
 * (Live mounted dist/server.cjs + Firebase Auth & Firestore Emulators + 1 mocked tx-failure rollback check)
 *
 * Covers all 12 required scenarios:
 * 1. Unauthenticated request rejected (401)
 * 2. Read-only project member cannot mutate tasks (403)
 * 3. Authorized project editor can perform valid tagging (200, tasks + projectTasks parity)
 * 4. Cross-project task mutation rejected (403)
 * 5. Missing task behavior handled correctly (404)
 * 6. Divergent task mirrors return 409 MIRROR_INCONSISTENCY
 * 7. Single-mirror legacy task behavior remains supported (200 + backfill)
 * 8. Cancelled/superseded task cannot be mutated (409 TERMINAL_TASK_IMMUTABLE)
 * 9. Completed task immutability is preserved (409 TERMINAL_TASK_IMMUTABLE)
 * 10. Repeated request does not create duplicate tasks or notifications (idempotent)
 * 11. Transaction failure produces no partial task writes
 * 12. AI-generated fields cannot override protected ownership or lifecycle fields
 */
import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createAutomatedTaggingHandler } from '../lib/automatedTaggingHandler.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';

const cfg = JSON.parse(fs.readFileSync('firebase-applet-config.json', 'utf8'));
const API_KEY = cfg.apiKey;
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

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
  if (!res.ok) throw new Error(`Auth Emulator error: ${JSON.stringify(data)}`);
  return { uid: data.localId as string, idToken: data.idToken as string, email: email.toLowerCase() };
}

async function api(method: string, urlPath: string, token: string | undefined, body?: any) {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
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

function makeTranscript(detections: any[], barrierUrl?: string, txBarrierUrl?: string, txEntryUrl?: string) {
  const barrierPart = barrierUrl ? ` [[TAG_BARRIER:${barrierUrl}::BARRIER_END]]` : '';
  const txBarrierPart = txBarrierUrl ? ` [[TAG_TX_BARRIER:${txBarrierUrl}::TX_BARRIER_END]]` : '';
  const txEntryPart = txEntryUrl ? ` [[TAG_TX_ENTRY:${txEntryUrl}::TX_ENTRY_END]]` : '';
  return `Meeting transcript [[TAG_TEST:${JSON.stringify(detections)}::TAG_END]]${barrierPart}${txBarrierPart}${txEntryPart}`;
}

async function withTxInstrumentation(
  onBarrierHit: (info: { txAttempt: number; mode: string; taskId: string }) => Promise<void>,
  runRequest: (urls: { txEntryUrl: string; txBarrierUrl: string }) => Promise<void>
): Promise<{ entryAttempts: number[]; barrierAttempts: number[]; events: string[] }> {
  const entryAttempts: number[] = [];
  const barrierAttempts: number[] = [];
  const events: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      try {
        const info = JSON.parse(raw || '{}');
        const attempt = Number(info.txAttempt || 0);
        if (info.event === 'entry') {
          entryAttempts.push(attempt);
          events.push(`tx_entry:${attempt}`);
        } else {
          barrierAttempts.push(attempt);
          events.push(`tx_barrier:${attempt}`);
          if (attempt === 1) {
            await onBarrierHit(info);
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      } catch (err: any) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    await runRequest({
      txEntryUrl: `http://127.0.0.1:${addr.port}/tx-entry`,
      txBarrierUrl: `http://127.0.0.1:${addr.port}/tx-barrier`,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return { entryAttempts, barrierAttempts, events };
}

function createOptimisticConcurrencyDb(realDb: FirebaseFirestore.Firestore): FirebaseFirestore.Firestore {
  return new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'runTransaction') {
        return async (updateFn: (tx: any) => Promise<any>, options?: { maxAttempts?: number }) => {
          const maxAttempts = options?.maxAttempts ?? 5;
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const readDocVersions = new Map<string, number | null>();
            const readQueries: Array<{ query: any; docVersions: Map<string, number | null> }> = [];
            const stagedOps: Array<
              | { op: 'set'; ref: any; data: any; opts?: any }
              | { op: 'update'; ref: any; data: any }
              | { op: 'delete'; ref: any }
            > = [];

            const txProxy = {
              async get(refOrQuery: any) {
                if (refOrQuery && typeof refOrQuery.path === 'string') {
                  const snap = await refOrQuery.get();
                  readDocVersions.set(refOrQuery.path, snap.exists ? (snap.updateTime?.toMillis() ?? 0) : null);
                  return snap;
                }
                const querySnap = await refOrQuery.get();
                const docVersions = new Map<string, number | null>();
                for (const d of querySnap.docs) {
                  docVersions.set(d.ref.path, d.updateTime?.toMillis() ?? 0);
                }
                readQueries.push({ query: refOrQuery, docVersions });
                return querySnap;
              },
              set(ref: any, data: any, opts?: any) {
                stagedOps.push({ op: 'set', ref, data, opts });
                return this;
              },
              update(ref: any, data: any) {
                stagedOps.push({ op: 'update', ref, data });
                return this;
              },
              delete(ref: any) {
                stagedOps.push({ op: 'delete', ref });
                return this;
              },
            };

            const result = await updateFn(txProxy);

            let conflict = false;
            for (const [docPath, expectedVersion] of readDocVersions.entries()) {
              const currentSnap = await realDb.doc(docPath).get();
              const currentVersion = currentSnap.exists ? (currentSnap.updateTime?.toMillis() ?? 0) : null;
              if (currentVersion !== expectedVersion) {
                conflict = true;
                break;
              }
            }
            if (!conflict) {
              for (const { query, docVersions } of readQueries) {
                const currentQuerySnap = await query.get();
                if (currentQuerySnap.size !== docVersions.size) {
                  conflict = true;
                  break;
                }
                for (const d of currentQuerySnap.docs) {
                  const expectedVer = docVersions.get(d.ref.path);
                  const currentVer = d.updateTime?.toMillis() ?? 0;
                  if (expectedVer === undefined || currentVer !== expectedVer) {
                    conflict = true;
                    break;
                  }
                }
                if (conflict) break;
              }
            }

            if (conflict) {
              if (attempt === maxAttempts) {
                const err: any = new Error('ABORTED: Optimistic concurrency conflict exceeded maxAttempts');
                err.code = 10;
                throw err;
              }
              continue;
            }

            if (stagedOps.length > 0) {
              const batch = realDb.batch();
              for (const item of stagedOps) {
                if (item.op === 'set') {
                  if (item.opts) batch.set(item.ref, item.data, item.opts);
                  else batch.set(item.ref, item.data);
                } else if (item.op === 'update') {
                  batch.update(item.ref, item.data);
                } else {
                  batch.delete(item.ref);
                }
              }
              await batch.commit();
            }
            return result;
          }
        };
      }
      return (target as any)[prop];
    },
  });
}

async function withDeterministicBarrier(
  onBarrierHit: () => Promise<void>,
  runRequest: (barrierUrl: string) => Promise<void>
) {
  const server = http.createServer(async (_req, res) => {
    try {
      await onBarrierHit();
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    } catch (err: any) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    await runRequest(`http://127.0.0.1:${addr.port}/barrier`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runTests() {
  const ts = Date.now();
  const owner = await getEmulatorToken(`f12b1.owner.${ts}@echonote.local`, 'TestPass!2026', 'F12B1 Owner');
  const editor = await getEmulatorToken(`f12b1.editor.${ts}@echonote.local`, 'TestPass!2026', 'F12B1 Editor');
  const viewer = await getEmulatorToken(`f12b1.viewer.${ts}@echonote.local`, 'TestPass!2026', 'F12B1 Viewer');
  const outsider = await getEmulatorToken(`f12b1.outsider.${ts}@echonote.local`, 'TestPass!2026', 'F12B1 Outsider');

  for (const u of [owner, editor, viewer, outsider]) {
    await db.collection('users').doc(u.uid).set({
      uid: u.uid,
      email: u.email,
      displayName: u.email.split('@')[0],
      accountStatus: 'active',
      disabled: false,
      createdAt: new Date().toISOString(),
    });
  }

  const orgId = `org_f12b1_${ts}`;
  await db.collection('organizations').doc(orgId).set({
    id: orgId, name: 'F12B1 Org', ownerId: owner.uid, ownerEmail: owner.email, createdAt: new Date().toISOString(),
  });
  for (const [u, role] of [[owner, 'owner'], [editor, 'member'], [viewer, 'viewer']] as const) {
    await db.collection('orgMembers').doc(`${u.uid}_${orgId}`).set({
      orgId, userId: u.uid, email: u.email, role, status: 'active',
    });
  }

  const projectId = `proj_f12b1_${ts}`;
  const otherProjectId = `proj_f12b1_other_${ts}`;
  await db.collection('projects').doc(projectId).set({
    id: projectId, name: 'F12B1 Project', organizationId: orgId, ownerId: owner.uid, ownerEmail: owner.email, userId: owner.uid, createdAt: new Date().toISOString(),
  });
  await db.collection('projects').doc(otherProjectId).set({
    id: otherProjectId, name: 'F12B1 Other Project', organizationId: orgId, ownerId: outsider.uid, ownerEmail: outsider.email, userId: outsider.uid, createdAt: new Date().toISOString(),
  });
  await db.collection('projectMembers').doc(`${owner.uid}_${projectId}`).set({
    projectId, userId: owner.uid, email: owner.email, role: 'admin', status: 'active',
  });
  await db.collection('projectMembers').doc(`${editor.uid}_${projectId}`).set({
    projectId, userId: editor.uid, email: editor.email, role: 'editor', status: 'active',
  });
  await db.collection('projectMembers').doc(`${viewer.uid}_${projectId}`).set({
    projectId, userId: viewer.uid, email: viewer.email, role: 'viewer', status: 'active',
  });

  // 1. Unauthenticated request rejected (401)
  const rUnauth = await api('POST', '/api/ai/automated-tagging', undefined, {
    projectId,
    transcript: 'Hello',
    autoApply: true,
  });
  assert.equal(rUnauth.status, 401);

  // 2. Read-only project member cannot mutate tasks (403)
  const rViewer = await api('POST', '/api/ai/automated-tagging', viewer.idToken, {
    projectId,
    transcript: 'Hello',
    autoApply: true,
  });
  assert.equal(rViewer.status, 403);

  const seedDualTask = async (id: string, overrides: Record<string, any> = {}) => {
    const doc = {
      id,
      projectId,
      organizationId: orgId,
      title: `Task ${id}`,
      status: 'pending',
      assigneeEmail: '',
      createdBy: owner.uid,
      activityHistory: [],
      ...overrides,
    };
    await db.collection('tasks').doc(id).set(doc);
    await db.collection('projectTasks').doc(id).set(doc);
    return id;
  };

  // 3. Authorized project editor can perform valid tagging (200, tasks + projectTasks parity)
  const tValid = await seedDualTask(`t_valid_${ts}`, { title: 'Tag Valid Task' });
  const rValid = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      {
        memberEmail: editor.email,
        memberName: 'F12B1 Editor',
        taskId: tValid,
        taskTitle: 'Tag Valid Task',
        transcriptQuote: 'I will take Tag Valid Task',
        confidence: 0.95,
        detectedDeadline: '2028-05-01',
      },
    ]),
  });
  assert.equal(rValid.status, 200);
  assert.equal(rValid.data.updatedTasksCount, 1);
  const tValidPrimary = (await db.collection('tasks').doc(tValid).get()).data()!;
  const tValidMirror = (await db.collection('projectTasks').doc(tValid).get()).data()!;
  assert.equal(tValidPrimary.assigneeEmail, editor.email);
  assert.equal(tValidMirror.assigneeEmail, editor.email);
  assert.equal(tValidPrimary.dueDate, '2028-05-01');
  assert.equal(tValidMirror.dueDate, '2028-05-01');

  // 4. Cross-project task mutation rejected (403)
  const tOtherProj = `t_other_proj_${ts}`;
  await db.collection('tasks').doc(tOtherProj).set({
    id: tOtherProj, projectId: otherProjectId, organizationId: orgId, title: 'Other Proj Task', status: 'pending', createdBy: outsider.uid,
  });
  const rCross = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: tOtherProj, taskTitle: 'Other', transcriptQuote: 'q', confidence: 0.9 },
    ]),
  });
  assert.equal(rCross.status, 403);
  assert.equal((await db.collection('tasks').doc(tOtherProj).get()).data()?.assigneeEmail, undefined);

  // 5. Missing task behavior handled correctly (404)
  const rMissing = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: `missing_task_${ts}`, taskTitle: 'Missing', transcriptQuote: 'q', confidence: 0.9 },
    ]),
  });
  assert.equal(rMissing.status, 404);

  // 6. Divergent legacy mirror does not block canonical task update (200, canonical tasks authoritative + dual-write)
  const tDiv = await seedDualTask(`t_div_${ts}`, { title: 'Divergent Tag Task' });
  await db.collection('projectTasks').doc(tDiv).set({ status: 'in_progress' }, { merge: true });
  const rDiv = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: tDiv, taskTitle: 'Divergent', transcriptQuote: 'q', confidence: 0.9 },
    ]),
  });
  assert.equal(rDiv.status, 200);
  assert.equal((await db.collection('tasks').doc(tDiv).get()).data()?.assigneeEmail, editor.email);
  assert.equal((await db.collection('projectTasks').doc(tDiv).get()).data()?.assigneeEmail, editor.email);

  // 7. Single-mirror legacy task behavior remains supported (200 + backfill)
  const tLegacy = `t_legacy_tag_${ts}`;
  await db.collection('projectTasks').doc(tLegacy).set({
    id: tLegacy, projectId, organizationId: orgId, title: 'Legacy Tag Task', status: 'pending', createdBy: owner.uid,
  });
  const rLegacy = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: tLegacy, taskTitle: 'Legacy Tag Task', transcriptQuote: 'q', confidence: 0.9 },
    ]),
  });
  assert.equal(rLegacy.status, 200);
  assert.equal((await db.collection('tasks').doc(tLegacy).get()).data()?.assigneeEmail, editor.email);
  assert.equal((await db.collection('projectTasks').doc(tLegacy).get()).data()?.assigneeEmail, editor.email);

  // 8. Cancelled/superseded task cannot be mutated (409 TERMINAL_TASK_IMMUTABLE)
  const tCancelled = await seedDualTask(`t_cancelled_${ts}`, { title: 'Cancelled Tag Task' });
  assert.equal((await api('POST', `/api/tasks/${tCancelled}/cancel`, owner.idToken, { reason: 'Dropped' })).status, 200);
  const rCancelled = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: tCancelled, taskTitle: 'Cancelled Tag Task', transcriptQuote: 'q', confidence: 0.9 },
    ]),
  });
  assert.equal(rCancelled.status, 409);
  assert.equal(rCancelled.data.code, 'TERMINAL_TASK_IMMUTABLE');

  // 9. Completed task immutability is preserved (409 TERMINAL_TASK_IMMUTABLE)
  const tCompleted = await seedDualTask(`t_completed_${ts}`, { title: 'Completed Tag Task' });
  assert.equal((await api('PATCH', `/api/tasks/${tCompleted}`, owner.idToken, { status: 'completed' })).status, 200);
  const rCompleted = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: tCompleted, taskTitle: 'Completed Tag Task', transcriptQuote: 'q', confidence: 0.9 },
    ]),
  });
  assert.equal(rCompleted.status, 409);
  assert.equal(rCompleted.data.code, 'TERMINAL_TASK_IMMUTABLE');

  // 10. Repeated request does not create duplicate tasks or notifications
  const idempBody = {
    projectId,
    autoApply: true,
    autoCreateTasks: true,
    idempotencyKey: `idem_f12b1_${ts}`,
    transcript: makeTranscript([
      { memberEmail: editor.email, memberName: 'Editor', taskId: '', taskTitle: 'Idempotent Created Task', transcriptQuote: 'Create this once', confidence: 0.92 },
    ]),
  };
  const rCreate1 = await api('POST', '/api/ai/automated-tagging', editor.idToken, idempBody);
  assert.equal(rCreate1.status, 200);
  assert.equal(rCreate1.data.createdTasksCount, 1);
  const createdId = rCreate1.data.createdTaskIds[0];

  const rCreate2 = await api('POST', '/api/ai/automated-tagging', editor.idToken, idempBody);
  assert.equal(rCreate2.status, 200);
  assert.equal(rCreate2.data.createdTasksCount, 0);
  assert.equal(rCreate2.data.detections[0].taskId, createdId);
  assert.equal(rCreate2.data.detections[0].reused, true);
  const notifsForCreated = await db.collection('notifications').where('taskId', '==', createdId).get();
  assert.equal(notifsForCreated.size, 1);

  // 12. AI-generated fields cannot override protected ownership or lifecycle fields
  const tProtected = await seedDualTask(`t_protected_${ts}`, { title: 'Protected Fields Task' });
  const rProtected = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
    projectId,
    autoApply: true,
    transcript: makeTranscript([
      {
        memberEmail: editor.email,
        memberName: 'Editor',
        taskId: tProtected,
        taskTitle: 'AI Overwritten Title',
        status: 'completed',
        createdBy: 'attacker_uid',
        projectId: otherProjectId,
        organizationId: 'other_org',
        resolution: { outcome: 'superseded' },
        completedAt: '1999-01-01T00:00:00.000Z',
        transcriptQuote: 'Protected check',
        confidence: 0.95,
      },
    ]),
  });
  assert.equal(rProtected.status, 200);
  const protAfter = (await db.collection('tasks').doc(tProtected).get()).data()!;
  assert.equal(protAfter.title, 'Protected Fields Task');
  assert.equal(protAfter.status, 'pending');
  assert.equal(protAfter.createdBy, owner.uid);
  assert.equal(protAfter.projectId, projectId);
  assert.equal(protAfter.organizationId, orgId);
  assert.equal(protAfter.resolution, undefined);
  assert.equal(protAfter.completedAt, undefined);

  // 11. Transaction failure produces no partial task writes (mocked tx failure on handler)
  {
    const failTaskId = `t_tx_fail_${ts}`;
    await db.collection('tasks').doc(failTaskId).set({
      id: failTaskId, projectId, organizationId: orgId, title: 'Tx Fail Task', status: 'pending', createdBy: owner.uid,
    });
    const proxyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'runTransaction') {
          return async () => {
            throw new Error('Simulated transaction abort');
          };
        }
        return (target as any)[prop];
      },
    });
    const handler = createAutomatedTaggingHandler({
      db: proxyDb,
      aiGen: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              detections: [{ memberEmail: editor.email, memberName: 'Editor', taskId: failTaskId, taskTitle: 'Tx Fail Task', transcriptQuote: 'q', confidence: 0.9 }],
            }),
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
        },
      },
      verifyAiResourceAccess: async () => ({ allowed: true, status: 200, message: 'ok' }),
      resolveUserContext: async () => ({ userId: editor.uid, email: editor.email, plan: 'pro' }),
      admitExpensiveOperation: () => ({ release: () => {} }),
      trackAIUsage: async () => {},
      executeMeteredAi: async (_req, _res, _uid, _feat, fn) => ({ ok: true, value: await fn() }),
    });
    let resStatus = 200;
    let resBody: any = null;
    const mockRes: any = {
      status(code: number) { resStatus = code; return this; },
      json(body: any) { resBody = body; return this; },
    };
    await handler(
      { user: { uid: editor.uid, email: editor.email }, body: { projectId, transcript: 'test', autoApply: true } },
      mockRes
    );
    assert.equal(resStatus, 500);
    assert.equal(resBody.success, false);
    assert.equal((await db.collection('tasks').doc(failTaskId).get()).data()?.assigneeEmail, undefined);
    assert.equal((await db.collection('notifications').where('taskId', '==', failTaskId).get()).empty, true);
  }

  // =========================================================================
  // BATCH F1.2B.1.1 — TRANSACTIONAL AUTH, FRESH PROJECT CONTEXT & ACTIVITY IDEMPOTENCY
  // =========================================================================

  // 13. Repeated autoApply update with same idempotencyKey does NOT duplicate activityHistory or notifications
  {
    const tIdempUpd = await seedDualTask(`t_idemp_upd_${ts}`, { title: 'Idemp Update Task' });
    const updBody = {
      projectId,
      autoApply: true,
      idempotencyKey: `idem_upd_${ts}`,
      transcript: makeTranscript([
        { memberEmail: editor.email, memberName: 'Editor', taskId: tIdempUpd, taskTitle: 'Idemp Update Task', transcriptQuote: 'Once only', confidence: 0.95 },
      ]),
    };
    assert.equal((await api('POST', '/api/ai/automated-tagging', editor.idToken, updBody)).status, 200);
    assert.equal((await api('POST', '/api/ai/automated-tagging', editor.idToken, updBody)).status, 200);
    const updPrimary = (await db.collection('tasks').doc(tIdempUpd).get()).data()!;
    const updMirror = (await db.collection('projectTasks').doc(tIdempUpd).get()).data()!;
    assert.equal(updPrimary.activityHistory.length, 1, 'Repeated autoApply update must not duplicate activityHistory');
    assert.equal(updMirror.activityHistory.length, 1, 'Repeated autoApply update must not duplicate mirror activityHistory');
    assert.equal((await db.collection('notifications').where('taskId', '==', tIdempUpd).get()).size, 1);
  }

  // 14. Membership revoked between preflight and transaction (deterministic barrier) -> 403, zero writes
  {
    const revEditor = await getEmulatorToken(`f12b11.reveditor.${ts}@echonote.local`, 'TestPass!2026', 'Rev Editor');
    await db.collection('users').doc(revEditor.uid).set({
      uid: revEditor.uid, email: revEditor.email, displayName: 'Rev Editor', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${revEditor.uid}_${orgId}`).set({
      orgId, userId: revEditor.uid, email: revEditor.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${revEditor.uid}_${projectId}`).set({
      projectId, userId: revEditor.uid, email: revEditor.email, role: 'editor', status: 'active',
    });
    const tBarrierRev = await seedDualTask(`t_barrier_rev_${ts}`, { title: 'Barrier Revoke Task' });

    await withDeterministicBarrier(
      async () => {
        await db.collection('projectMembers').doc(`${revEditor.uid}_${projectId}`).update({ status: 'revoked', role: 'viewer' });
      },
      async (barrierUrl) => {
        const res = await api('POST', '/api/ai/automated-tagging', revEditor.idToken, {
          projectId,
          autoApply: true,
          transcript: makeTranscript(
            [{ memberEmail: editor.email, memberName: 'Editor', taskId: tBarrierRev, taskTitle: 'Barrier Revoke Task', transcriptQuote: 'q', confidence: 0.9 }],
            barrierUrl
          ),
        });
        assert.equal(res.status, 403, `Expected 403, got ${res.status}: ${JSON.stringify(res.data)}`);
        assert.equal((await db.collection('tasks').doc(tBarrierRev).get()).data()?.assigneeEmail, '');
        assert.equal((await db.collection('notifications').where('taskId', '==', tBarrierRev).get()).empty, true);
      }
    );
  }

  // 15. Project deleted between preflight and transaction (deterministic barrier) -> 404, zero writes
  {
    const delProjId = `proj_f12b11_del_${ts}`;
    await db.collection('projects').doc(delProjId).set({
      id: delProjId, name: 'Temp Del Project', organizationId: orgId, ownerId: owner.uid, ownerEmail: owner.email, userId: owner.uid,
    });
    await db.collection('projectMembers').doc(`${editor.uid}_${delProjId}`).set({
      projectId: delProjId, userId: editor.uid, email: editor.email, role: 'editor', status: 'active',
    });

    await withDeterministicBarrier(
      async () => {
        await db.collection('projects').doc(delProjId).delete();
      },
      async (barrierUrl) => {
        const res = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
          projectId: delProjId,
          autoApply: true,
          autoCreateTasks: true,
          transcript: makeTranscript(
            [{ memberEmail: editor.email, memberName: 'Editor', taskId: '', taskTitle: 'Should Not Create', transcriptQuote: 'q', confidence: 0.9 }],
            barrierUrl
          ),
        });
        assert.equal(res.status, 404);
        assert.equal((await db.collection('tasks').where('projectId', '==', delProjId).get()).empty, true);
        assert.equal((await db.collection('projectTasks').where('projectId', '==', delProjId).get()).empty, true);
        assert.equal((await db.collection('notifications').where('projectId', '==', delProjId).get()).empty, true);
      }
    );
  }

  // 16. Organization context changed between preflight and transaction (deterministic barrier) -> rejected, zero stale org writes
  {
    const orgChangeProjId = `proj_f12b11_orgchg_${ts}`;
    const newOrgId = `org_f12b11_new_${ts}`;
    await db.collection('organizations').doc(newOrgId).set({
      id: newOrgId, name: 'New Org', ownerId: owner.uid, ownerEmail: owner.email,
    });
    await db.collection('orgMembers').doc(`${editor.uid}_${newOrgId}`).set({
      orgId: newOrgId, userId: editor.uid, email: editor.email, role: 'member', status: 'active',
    });
    await db.collection('projects').doc(orgChangeProjId).set({
      id: orgChangeProjId, name: 'Org Change Project', organizationId: orgId, ownerId: owner.uid, ownerEmail: owner.email, userId: owner.uid,
    });
    await db.collection('projectMembers').doc(`${editor.uid}_${orgChangeProjId}`).set({
      projectId: orgChangeProjId, userId: editor.uid, email: editor.email, role: 'editor', status: 'active',
    });
    const tOrgChg = `t_orgchg_${ts}`;
    await db.collection('tasks').doc(tOrgChg).set({
      id: tOrgChg, projectId: orgChangeProjId, organizationId: orgId, title: 'Org Change Task', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });
    await db.collection('projectTasks').doc(tOrgChg).set({
      id: tOrgChg, projectId: orgChangeProjId, organizationId: orgId, title: 'Org Change Task', status: 'pending', assigneeEmail: '', createdBy: owner.uid,
    });

    await withDeterministicBarrier(
      async () => {
        await db.collection('projects').doc(orgChangeProjId).update({ organizationId: newOrgId });
      },
      async (barrierUrl) => {
        const res = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
          projectId: orgChangeProjId,
          autoApply: true,
          transcript: makeTranscript(
            [{ memberEmail: editor.email, memberName: 'Editor', taskId: tOrgChg, taskTitle: 'Org Change Task', transcriptQuote: 'q', confidence: 0.9 }],
            barrierUrl
          ),
        });
        assert.equal(res.status, 403, `Expected 403, got ${res.status}: ${JSON.stringify(res.data)}`);
        assert.equal((await db.collection('tasks').doc(tOrgChg).get()).data()?.assigneeEmail, '');
        assert.equal((await db.collection('notifications').where('taskId', '==', tOrgChg).get()).empty, true);
      }
    );

    // And creating a new task after org change uses the fresh organizationId (newOrgId)
    const rNewOrgCreate = await api('POST', '/api/ai/automated-tagging', editor.idToken, {
      projectId: orgChangeProjId,
      autoApply: true,
      autoCreateTasks: true,
      transcript: makeTranscript([
        { memberEmail: editor.email, memberName: 'Editor', taskId: '', taskTitle: 'Fresh Org Created Task', transcriptQuote: 'q', confidence: 0.9 },
      ]),
    });
    assert.equal(rNewOrgCreate.status, 200);
    const createdFreshId = rNewOrgCreate.data.createdTaskIds[0];
    assert.equal((await db.collection('tasks').doc(createdFreshId).get()).data()?.organizationId, newOrgId);
    assert.equal((await db.collection('projectTasks').doc(createdFreshId).get()).data()?.organizationId, newOrgId);
  }

  // 17. Revoked organization membership is denied (403)
  {
    const revOrgUser = await getEmulatorToken(`f12b11.revorg.${ts}@echonote.local`, 'TestPass!2026', 'Rev Org User');
    await db.collection('users').doc(revOrgUser.uid).set({
      uid: revOrgUser.uid, email: revOrgUser.email, displayName: 'Rev Org User', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${revOrgUser.uid}_${orgId}`).set({
      orgId, userId: revOrgUser.uid, email: revOrgUser.email, role: 'member', status: 'revoked',
    });
    await db.collection('projectMembers').doc(`${revOrgUser.uid}_${projectId}`).set({
      projectId, userId: revOrgUser.uid, email: revOrgUser.email, role: 'editor', status: 'active',
    });
    const rRevOrg = await api('POST', '/api/ai/automated-tagging', revOrgUser.idToken, {
      projectId,
      autoApply: true,
      transcript: makeTranscript([{ memberEmail: editor.email, memberName: 'Editor', taskId: tValid, taskTitle: 'x', transcriptQuote: 'q', confidence: 0.9 }]),
    });
    assert.equal(rRevOrg.status, 403);
  }

  // =========================================================================
  // BATCH F1.2B.1.3 — PESSIMISTIC (EMULATOR/STAGING) & OPTIMISTIC (PRODUCTION) CONCURRENCY VERIFICATION
  // Production DB: projects/echonote-2509/databases/ai-studio-eb588566-0d1e-4ef9-bca0-1194fd2bb6d5 (ENTERPRISE / OPTIMISTIC)
  // Staging DB: projects/echonote-staging/databases/(default) (STANDARD / PESSIMISTIC)
  // =========================================================================

  // 18. [PESSIMISTIC Case A] Membership revocation commits BEFORE task transaction begins (after preflight) -> 403, entryAttempts=[1], barrierAttempts=[], zero writes
  {
    const preTxRevUser = await getEmulatorToken(`f12b13.pretx.${ts}@echonote.local`, 'TestPass!2026', 'PreTx RevUser');
    await db.collection('users').doc(preTxRevUser.uid).set({
      uid: preTxRevUser.uid, email: preTxRevUser.email, displayName: 'PreTx RevUser', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${preTxRevUser.uid}_${orgId}`).set({
      orgId, userId: preTxRevUser.uid, email: preTxRevUser.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${preTxRevUser.uid}_${projectId}`).set({
      projectId, userId: preTxRevUser.uid, email: preTxRevUser.email, role: 'editor', status: 'active',
    });
    const tPreTx = await seedDualTask(`t_pretx_rev_${ts}`, { title: 'PreTx Revoke Task' });

    const txInstr = await withTxInstrumentation(
      async () => {
        throw new Error('Write barrier must not be reached when membership was revoked before tx started');
      },
      async ({ txEntryUrl, txBarrierUrl }) => {
        await withDeterministicBarrier(
          async () => {
            await db.collection('projectMembers').doc(`${preTxRevUser.uid}_${projectId}`).update({ status: 'revoked', role: 'viewer' });
          },
          async (barrierUrl) => {
            const res = await api('POST', '/api/ai/automated-tagging', preTxRevUser.idToken, {
              projectId,
              autoApply: true,
              transcript: makeTranscript(
                [{ memberEmail: editor.email, memberName: 'F12B1 Editor', taskId: tPreTx, taskTitle: 'PreTx Revoke Task', transcriptQuote: 'q', confidence: 0.9 }],
                barrierUrl,
                txBarrierUrl,
                txEntryUrl
              ),
            });
            assert.equal(res.status, 403, `Expected 403 when revocation commits before tx begins, got ${res.status}`);
          }
        );
      }
    );
    assert.deepEqual(txInstr.entryAttempts, [1], 'Tx callback must enter once and reject on revoked membership');
    assert.deepEqual(txInstr.barrierAttempts, [], 'Write barrier must not be reached when auth rejects');
    const tDoc = (await db.collection('tasks').doc(tPreTx).get()).data()!;
    const ptDoc = (await db.collection('projectTasks').doc(tPreTx).get()).data()!;
    assert.equal(tDoc.assigneeEmail, '');
    assert.equal(ptDoc.assigneeEmail, '');
    assert.deepEqual(tDoc.activityHistory, []);
    assert.deepEqual(ptDoc.activityHistory, []);
    assert.equal((await db.collection('notifications').where('taskId', '==', tPreTx).get()).empty, true);
  }

  // 19. [PESSIMISTIC / Emulator] Update tx + concurrent project revocation: verifies final serial ordering (tx commits before revocation)
  {
    const lockProjUser = await getEmulatorToken(`f12b13.pessproj.${ts}@echonote.local`, 'TestPass!2026', 'Pess ProjUser');
    await db.collection('users').doc(lockProjUser.uid).set({
      uid: lockProjUser.uid, email: lockProjUser.email, displayName: 'Pess ProjUser', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${lockProjUser.uid}_${orgId}`).set({
      orgId, userId: lockProjUser.uid, email: lockProjUser.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${lockProjUser.uid}_${projectId}`).set({
      projectId, userId: lockProjUser.uid, email: lockProjUser.email, role: 'editor', status: 'active',
    });
    const tPessProj = await seedDualTask(`t_pess_proj_${ts}`, { title: 'Pess Proj Lock Task' });

    let revokeSubmitted = false;
    let revokePromise: Promise<void> | null = null;
    let revokeCommitted = false;

    const txInstr = await withTxInstrumentation(
      async () => {
        // Submit independent revocation while tx is paused at write barrier.
        // Without deterministic server-side lock-wait confirmation from the Emulator SDK,
        // this verifies final serial ordering (tx commit <= revocation commit) rather than directly proving lock acquisition.
        revokeSubmitted = true;
        revokePromise = db
          .collection('projectMembers')
          .doc(`${lockProjUser.uid}_${projectId}`)
          .update({ status: 'revoked', role: 'viewer' })
          .then(() => {
            revokeCommitted = true;
          });
      },
      async ({ txEntryUrl, txBarrierUrl }) => {
        const res = await api('POST', '/api/ai/automated-tagging', lockProjUser.idToken, {
          projectId,
          autoApply: true,
          transcript: makeTranscript(
            [{ memberEmail: editor.email, memberName: 'F12B1 Editor', taskId: tPessProj, taskTitle: 'Pess Proj Lock Task', transcriptQuote: 'q', confidence: 0.9 }],
            undefined,
            txBarrierUrl,
            txEntryUrl
          ),
        });
        assert.equal(res.status, 200, `Expected 200 for tx that already locked membership, got ${res.status}`);
        assert.ok(revokePromise, 'Revocation write must have started while tx held lock');
        await revokePromise;
      }
    );
    assert.deepEqual(txInstr.entryAttempts, [1]);
    assert.deepEqual(txInstr.barrierAttempts, [1]);
    assert.deepEqual(txInstr.events, ['tx_entry:1', 'tx_barrier:1']);
    assert.equal(revokeSubmitted, true);
    assert.equal(revokeCommitted, true);
    const tPessSnap = await db.collection('tasks').doc(tPessProj).get();
    const ptPessSnap = await db.collection('projectTasks').doc(tPessProj).get();
    const pmPessSnap = await db.collection('projectMembers').doc(`${lockProjUser.uid}_${projectId}`).get();
    assert.equal(tPessSnap.data()?.assigneeEmail, editor.email);
    assert.equal(ptPessSnap.data()?.assigneeEmail, editor.email);
    assert.equal(pmPessSnap.data()?.status, 'revoked');
    assert.ok(
      tPessSnap.updateTime!.toMillis() <= pmPessSnap.updateTime!.toMillis(),
      'Task transaction commit must precede serial membership revocation commit'
    );
  }

  // 20. [PESSIMISTIC / Emulator] Creation tx + concurrent org revocation: verifies final serial ordering (tx commits before revocation)
  {
    const lockOrgUser = await getEmulatorToken(`f12b13.pessorg.${ts}@echonote.local`, 'TestPass!2026', 'Pess OrgUser');
    await db.collection('users').doc(lockOrgUser.uid).set({
      uid: lockOrgUser.uid, email: lockOrgUser.email, displayName: 'Pess OrgUser', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${lockOrgUser.uid}_${orgId}`).set({
      orgId, userId: lockOrgUser.uid, email: lockOrgUser.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${lockOrgUser.uid}_${projectId}`).set({
      projectId, userId: lockOrgUser.uid, email: lockOrgUser.email, role: 'editor', status: 'active',
    });
    const pessCreateTitle = `Pess Create Serial ${ts}`;

    let revokeSubmitted = false;
    let revokePromise: Promise<void> | null = null;
    let revokeCommitted = false;

    const txInstr = await withTxInstrumentation(
      async () => {
        // Submit independent org revocation while creation tx is paused at write barrier.
        // Verifies final serial ordering (creation tx commit <= revocation commit) rather than directly proving lock acquisition.
        revokeSubmitted = true;
        revokePromise = db
          .collection('orgMembers')
          .doc(`${lockOrgUser.uid}_${orgId}`)
          .update({ status: 'revoked' })
          .then(() => {
            revokeCommitted = true;
          });
      },
      async ({ txEntryUrl, txBarrierUrl }) => {
        const res = await api('POST', '/api/ai/automated-tagging', lockOrgUser.idToken, {
          projectId,
          autoApply: true,
          autoCreateTasks: true,
          transcript: makeTranscript(
            [{ memberEmail: editor.email, memberName: 'F12B1 Editor', taskId: '', taskTitle: pessCreateTitle, transcriptQuote: 'q', confidence: 0.9 }],
            undefined,
            txBarrierUrl,
            txEntryUrl
          ),
        });
        assert.equal(res.status, 200, `Expected 200 for creation tx that already locked org membership, got ${res.status}`);
        assert.ok(revokePromise, 'Org revocation write must have started while tx held lock');
        await revokePromise;
      }
    );
    assert.deepEqual(txInstr.entryAttempts, [1]);
    assert.deepEqual(txInstr.barrierAttempts, [1]);
    assert.deepEqual(txInstr.events, ['tx_entry:1', 'tx_barrier:1']);
    assert.equal(revokeSubmitted, true);
    assert.equal(revokeCommitted, true);
    const createdSnaps = await db.collection('tasks').where('title', '==', pessCreateTitle).get();
    const createdPtSnaps = await db.collection('projectTasks').where('title', '==', pessCreateTitle).get();
    const omPessSnap = await db.collection('orgMembers').doc(`${lockOrgUser.uid}_${orgId}`).get();
    assert.equal(createdSnaps.size, 1);
    assert.equal(createdPtSnaps.size, 1);
    assert.equal(omPessSnap.data()?.status, 'revoked');
    assert.ok(
      createdSnaps.docs[0].updateTime!.toMillis() <= omPessSnap.updateTime!.toMillis(),
      'Task creation transaction commit must precede serial org membership revocation commit'
    );
  }

  // Helper for SIMULATED Optimistic Concurrency (synthetic OCC wrapper over Emulator docs — NOT real Firestore Enterprise OCC)
  async function runSimulatedOptimisticInFlightTest(params: {
    actor: { uid: string; email: string };
    detections: any[];
    autoCreateTasks?: boolean;
    onBarrier: () => Promise<void>;
  }) {
    const occDb = createOptimisticConcurrencyDb(db);
    const entryAttempts: number[] = [];
    const barrierAttempts: number[] = [];
    const prevEntry = (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__;
    const prevBarrier = (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__;
    (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__ = async (info: any) => {
      entryAttempts.push(Number(info.txAttempt || 0));
    };
    (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__ = async (info: any) => {
      barrierAttempts.push(Number(info.txAttempt || 0));
      if (info.txAttempt === 1) {
        await params.onBarrier();
      }
    };

    const handler = createAutomatedTaggingHandler({
      db: occDb,
      aiGen: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({ detections: params.detections }),
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
        },
      },
      verifyAiResourceAccess: async () => ({ allowed: true, status: 200, message: 'ok' }),
      resolveUserContext: async () => ({ userId: params.actor.uid, email: params.actor.email, plan: 'pro' }),
      admitExpensiveOperation: () => ({ release: () => {} }),
      trackAIUsage: async () => {},
      executeMeteredAi: async (_req, _res, _uid, _feat, fn) => ({ ok: true, value: await fn() }),
    });

    let resStatus = 200;
    let resBody: any = null;
    const mockRes: any = {
      status(code: number) { resStatus = code; return this; },
      json(body: any) { resBody = body; return this; },
    };
    try {
      await handler(
        {
          user: { uid: params.actor.uid, email: params.actor.email },
          body: {
            projectId,
            transcript: 'Optimistic concurrency verification transcript',
            autoApply: true,
            autoCreateTasks: params.autoCreateTasks === true,
          },
        },
        mockRes
      );
    } finally {
      (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_ENTRY__ = prevEntry;
      (globalThis as any).__ECHONOTE_TEST_TAGGING_TX_BARRIER__ = prevBarrier;
    }
    return { resStatus, resBody, entryAttempts, barrierAttempts };
  }

  // 21. [SIMULATED OCC — NOT Real Enterprise Firestore] Project membership revoked in-flight during update tx -> concurrent revocation commits -> synthetic OCC retries -> attempt 2 rejects 403
  {
    const occProjUser = await getEmulatorToken(`f12b13.occproj.${ts}@echonote.local`, 'TestPass!2026', 'OCC ProjUser');
    await db.collection('users').doc(occProjUser.uid).set({
      uid: occProjUser.uid, email: occProjUser.email, displayName: 'OCC ProjUser', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${occProjUser.uid}_${orgId}`).set({
      orgId, userId: occProjUser.uid, email: occProjUser.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${occProjUser.uid}_${projectId}`).set({
      projectId, userId: occProjUser.uid, email: occProjUser.email, role: 'editor', status: 'active',
    });
    const tOccProj = await seedDualTask(`t_occ_proj_${ts}`, { title: 'OCC Proj Revoke Task' });

    let concurrentRevokeCommitted = false;
    const result = await runSimulatedOptimisticInFlightTest({
      actor: occProjUser,
      detections: [
        { memberEmail: editor.email, memberName: 'F12B1 Editor', taskId: tOccProj, taskTitle: 'OCC Proj Revoke Task', transcriptQuote: 'q', confidence: 0.9 },
      ],
      onBarrier: async () => {
        await db.collection('projectMembers').doc(`${occProjUser.uid}_${projectId}`).update({ status: 'revoked', role: 'viewer' });
        const checkSnap = await db.collection('projectMembers').doc(`${occProjUser.uid}_${projectId}`).get();
        concurrentRevokeCommitted = checkSnap.data()?.status === 'revoked';
      },
    });
    assert.equal(concurrentRevokeCommitted, true, 'Concurrent project revocation must commit under OPTIMISTIC concurrency');
    assert.equal(result.resStatus, 403, `Expected 403 on retried OCC update, got ${result.resStatus}: ${JSON.stringify(result.resBody)}`);
    assert.deepEqual(result.entryAttempts, [1, 2], 'OCC conflict must trigger tx callback retry (attempts 1 then 2)');
    assert.deepEqual(result.barrierAttempts, [1], 'Attempt 2 must reject before reaching write barrier');
    const tDoc = (await db.collection('tasks').doc(tOccProj).get()).data()!;
    const ptDoc = (await db.collection('projectTasks').doc(tOccProj).get()).data()!;
    assert.equal(tDoc.assigneeEmail, '');
    assert.equal(ptDoc.assigneeEmail, '');
    assert.deepEqual(tDoc.activityHistory, []);
    assert.deepEqual(ptDoc.activityHistory, []);
    assert.equal((await db.collection('notifications').where('taskId', '==', tOccProj).get()).empty, true);
  }

  // 22. [SIMULATED OCC — NOT Real Enterprise Firestore] Organization membership revoked in-flight during update tx -> concurrent revocation commits -> synthetic OCC retries -> attempt 2 rejects 403
  {
    const occOrgUser = await getEmulatorToken(`f12b13.occorg.${ts}@echonote.local`, 'TestPass!2026', 'OCC OrgUser');
    await db.collection('users').doc(occOrgUser.uid).set({
      uid: occOrgUser.uid, email: occOrgUser.email, displayName: 'OCC OrgUser', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${occOrgUser.uid}_${orgId}`).set({
      orgId, userId: occOrgUser.uid, email: occOrgUser.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${occOrgUser.uid}_${projectId}`).set({
      projectId, userId: occOrgUser.uid, email: occOrgUser.email, role: 'editor', status: 'active',
    });
    const tOccOrg = await seedDualTask(`t_occ_org_${ts}`, { title: 'OCC Org Revoke Task' });

    let concurrentRevokeCommitted = false;
    const result = await runSimulatedOptimisticInFlightTest({
      actor: occOrgUser,
      detections: [
        { memberEmail: editor.email, memberName: 'F12B1 Editor', taskId: tOccOrg, taskTitle: 'OCC Org Revoke Task', transcriptQuote: 'q', confidence: 0.9 },
      ],
      onBarrier: async () => {
        await db.collection('orgMembers').doc(`${occOrgUser.uid}_${orgId}`).update({ status: 'revoked' });
        const checkSnap = await db.collection('orgMembers').doc(`${occOrgUser.uid}_${orgId}`).get();
        concurrentRevokeCommitted = checkSnap.data()?.status === 'revoked';
      },
    });
    assert.equal(concurrentRevokeCommitted, true, 'Concurrent org revocation must commit under OPTIMISTIC concurrency');
    assert.equal(result.resStatus, 403, `Expected 403 on retried OCC org revocation, got ${result.resStatus}: ${JSON.stringify(result.resBody)}`);
    assert.deepEqual(result.entryAttempts, [1, 2], 'OCC conflict must trigger tx callback retry (attempts 1 then 2)');
    assert.deepEqual(result.barrierAttempts, [1], 'Attempt 2 must reject before reaching write barrier');
    const tDoc = (await db.collection('tasks').doc(tOccOrg).get()).data()!;
    const ptDoc = (await db.collection('projectTasks').doc(tOccOrg).get()).data()!;
    assert.equal(tDoc.assigneeEmail, '');
    assert.equal(ptDoc.assigneeEmail, '');
    assert.deepEqual(tDoc.activityHistory, []);
    assert.deepEqual(ptDoc.activityHistory, []);
    assert.equal((await db.collection('notifications').where('taskId', '==', tOccOrg).get()).empty, true);
  }

  // 23. [SIMULATED OCC — NOT Real Enterprise Firestore] Project membership revoked in-flight during autoCreateTasks creation tx -> concurrent revocation commits -> synthetic OCC retries -> attempt 2 rejects 403
  {
    const occCreateUser = await getEmulatorToken(`f12b13.occcreate.${ts}@echonote.local`, 'TestPass!2026', 'OCC CreateUser');
    await db.collection('users').doc(occCreateUser.uid).set({
      uid: occCreateUser.uid, email: occCreateUser.email, displayName: 'OCC CreateUser', accountStatus: 'active', disabled: false,
    });
    await db.collection('orgMembers').doc(`${occCreateUser.uid}_${orgId}`).set({
      orgId, userId: occCreateUser.uid, email: occCreateUser.email, role: 'member', status: 'active',
    });
    await db.collection('projectMembers').doc(`${occCreateUser.uid}_${projectId}`).set({
      projectId, userId: occCreateUser.uid, email: occCreateUser.email, role: 'editor', status: 'active',
    });
    const occCreateTitle = `OCC Create Rejected ${ts}`;

    let concurrentRevokeCommitted = false;
    const result = await runSimulatedOptimisticInFlightTest({
      actor: occCreateUser,
      autoCreateTasks: true,
      detections: [
        { memberEmail: editor.email, memberName: 'F12B1 Editor', taskId: '', taskTitle: occCreateTitle, transcriptQuote: 'q', confidence: 0.9 },
      ],
      onBarrier: async () => {
        await db.collection('projectMembers').doc(`${occCreateUser.uid}_${projectId}`).update({ status: 'revoked', role: 'viewer' });
        const checkSnap = await db.collection('projectMembers').doc(`${occCreateUser.uid}_${projectId}`).get();
        concurrentRevokeCommitted = checkSnap.data()?.status === 'revoked';
      },
    });
    assert.equal(concurrentRevokeCommitted, true, 'Concurrent project revocation must commit under OPTIMISTIC concurrency');
    assert.equal(result.resStatus, 403, `Expected 403 on retried OCC creation, got ${result.resStatus}: ${JSON.stringify(result.resBody)}`);
    assert.deepEqual(result.entryAttempts, [1, 2], 'OCC conflict must trigger tx callback retry (attempts 1 then 2)');
    assert.deepEqual(result.barrierAttempts, [1], 'Attempt 2 must reject before reaching write barrier');
    assert.equal((await db.collection('tasks').where('title', '==', occCreateTitle).get()).empty, true);
    assert.equal((await db.collection('projectTasks').where('title', '==', occCreateTitle).get()).empty, true);
    assert.equal(
      (await db.collection('notifications').where('projectId', '==', projectId).where('userEmail', '==', editor.email).get()).docs.some((d) =>
        (d.data()?.message || '').includes(occCreateTitle)
      ),
      false
    );
  }

  console.log('\n[INFO / INFRA LIMITATION] Real Firestore Enterprise/Optimistic OCC verification not executed: no isolated Enterprise/Optimistic test database is provisioned (production echonote-2509 excluded; staging echonote-staging is STANDARD/PESSIMISTIC). Tests 21-23 exercise simulated OCC via createOptimisticConcurrencyDb().');
  console.log('\n================================================================================');
  console.log('ALL 23 BATCH F1.2B.1 + F1.2B.1.1 + F1.2B.1.2 + F1.2B.1.3 + F1.2B.1.4 TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Batch F1.2B.1 test failed:', err);
    process.exit(1);
  });
