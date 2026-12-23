/**
 * Priority 3, Step 3.6: Automatic Follow-ups & Meeting Rescheduling
 * Phase 1: Security and Lifecycle Integrity Hardening Suite
 *
 * Exercises:
 * - Live Express routes in server.ts
 * - Firebase Auth & Firestore Emulators (including firestore.rules)
 * - Centralized lifecycle state machine & transactional concurrency safety
 * - PATCH date validation (standalone start/end & ordering)
 * - Complete-reasoning vs cancel concurrency safety
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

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

async function firestoreQuery(collectionId: string, projectIdFilter: string, token: string) {
  const url = `http://127.0.0.1:8080/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'projectId' },
            op: 'EQUAL',
            value: { stringValue: projectIdFilter },
          },
        },
      },
    }),
  });
  return { status: res.status, ok: res.ok, data: await res.json().catch(() => ({})) };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.6 — Phase 1 Security & Lifecycle Integrity Suite');
  console.log('================================================================================\n');

  const suffix = Date.now();
  const owner = await getEmulatorToken(`s36_owner_${suffix}@echonote.test`, 'Password123!', 'Owner User');
  const member = await getEmulatorToken(`s36_member_${suffix}@echonote.test`, 'Password123!', 'Member User');
  const outsider = await getEmulatorToken(`s36_outsider_${suffix}@echonote.test`, 'Password123!', 'Outsider User');

  const projId = `proj_s36_${suffix}`;
  const otherProjId = `proj_s36_other_${suffix}`;
  const taskId = `task_s36_${suffix}`;

  await db.collection('users').doc(owner.uid).set({ uid: owner.uid, email: owner.email, displayName: 'Owner User', role: 'user' });
  await db.collection('users').doc(member.uid).set({ uid: member.uid, email: member.email, displayName: 'Member User', role: 'user' });
  await db.collection('users').doc(outsider.uid).set({ uid: outsider.uid, email: outsider.email, displayName: 'Outsider User', role: 'user' });

  await db.collection('projects').doc(projId).set({
    id: projId,
    name: 'Step 3.6 Security Test Project',
    userId: owner.uid,
    ownerEmail: owner.email,
    organizationId: null,
    members: [],
    createdAt: new Date().toISOString(),
  });

  await db.collection('projects').doc(otherProjId).set({
    id: otherProjId,
    name: 'Other Isolated Project',
    userId: outsider.uid,
    ownerEmail: outsider.email,
    organizationId: null,
    members: [],
    createdAt: new Date().toISOString(),
  });

  await Promise.all([
    db.collection('projectMembers').doc(`${owner.uid}_${projId}`).set({
      id: `${owner.uid}_${projId}`,
      projectId: projId,
      userId: owner.uid,
      role: 'admin',
      email: owner.email,
      displayName: 'Owner User',
    }),
    db.collection('projectMembers').doc(`${member.uid}_${projId}`).set({
      id: `${member.uid}_${projId}`,
      projectId: projId,
      userId: member.uid,
      role: 'editor',
      email: member.email,
      displayName: 'Member User',
    }),
    db.collection('projectMembers').doc(`${outsider.uid}_${otherProjId}`).set({
      id: `${outsider.uid}_${otherProjId}`,
      projectId: otherProjId,
      userId: outsider.uid,
      role: 'admin',
      email: outsider.email,
      displayName: 'Outsider User',
    }),
  ]);

  await db.collection('tasks').doc(taskId).set({
    id: taskId,
    projectId: projId,
    title: 'Delay Recovery Task',
    status: 'in_progress',
    priority: 'high',
    startDate: '2026-12-05',
    dueDate: '2026-12-10',
    assigneeId: member.uid,
    assigneeEmail: member.email,
    createdBy: owner.uid,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  // Helper to create a follow-up via live Express route
  async function createMeeting(title: string, opts: { allowDuplicate?: boolean; taskIds?: string[] } = {}) {
    const res = await api('POST', `/api/projects/${projId}/follow-ups`, owner.idToken, {
      title,
      purpose: 'Verify lifecycle & concurrency',
      taskIds: opts.taskIds ?? [],
      proposedStartTime: '2026-12-15T10:00:00.000Z',
      proposedEndTime: '2026-12-15T10:30:00.000Z',
      allowDuplicate: opts.allowDuplicate ?? true,
    });
    assert.equal(res.status, 201, `Expected 201 creating meeting "${title}", got ${res.status}: ${JSON.stringify(res.data)}`);
    return res.data.meeting;
  }

  // 1. Valid lifecycle transitions
  {
    const m = await createMeeting('Valid Lifecycle Meeting');
    assert.equal(m.status, 'draft');

    let r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'proposed' });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.status, 'proposed');

    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'awaiting_confirmation' });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.status, 'awaiting_confirmation');

    r = await api('POST', `/api/follow-ups/${m.id}/confirm`, owner.idToken, {});
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.status, 'scheduled');

    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'reschedule_requested' });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.status, 'reschedule_requested');

    r = await api('POST', `/api/follow-ups/${m.id}/reschedule`, owner.idToken, {
      newStartTime: '2026-12-16T11:00:00.000Z',
      newEndTime: '2026-12-16T11:45:00.000Z',
      reason: 'Aligned availability',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.status, 'scheduled');

    r = await api('POST', `/api/follow-ups/${m.id}/complete`, owner.idToken, { outcomeNotes: 'Done' });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.status, 'completed');
    assert.ok(r.data.meeting.history.length >= 6);
    console.log('✔ 1. Valid lifecycle transitions passed');
  }

  // 2. Invalid lifecycle transitions
  {
    const m = await createMeeting('Invalid Transitions Meeting');
    let r = await api('POST', `/api/follow-ups/${m.id}/complete`, owner.idToken, {});
    assert.equal(r.status, 400, 'draft -> complete must fail with 400');

    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'completed' });
    assert.equal(r.status, 400, 'draft -> completed via PATCH must fail with 400');

    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'proposed' });
    assert.equal(r.status, 200);
    r = await api('POST', `/api/follow-ups/${m.id}/complete`, owner.idToken, {});
    assert.equal(r.status, 400, 'proposed -> complete must fail with 400');
    console.log('✔ 2. Invalid lifecycle transitions rejected');
  }

  // 3. Completed -> cancelled rejection
  {
    const m = await createMeeting('Completed No Cancel');
    await api('POST', `/api/follow-ups/${m.id}/confirm`, owner.idToken, {});
    await api('POST', `/api/follow-ups/${m.id}/complete`, owner.idToken, {});

    const cancelRes = await api('POST', `/api/follow-ups/${m.id}/cancel`, owner.idToken, { reason: 'Too late' });
    assert.equal(cancelRes.status, 400, 'completed -> cancelled via /cancel must fail with 400');

    const patchCancelRes = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'cancelled' });
    assert.equal(patchCancelRes.status, 400, 'completed -> cancelled via PATCH must fail with 400');

    const reopenRes = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'draft' });
    assert.equal(reopenRes.status, 400, 'completed -> draft via PATCH must fail with 400');
    console.log('✔ 3. Completed -> cancelled/reopen rejected');
  }

  // 4. Cancelled -> completed rejection
  {
    const m = await createMeeting('Cancelled No Complete', { taskIds: [taskId] });
    const cancelRes = await api('POST', `/api/follow-ups/${m.id}/cancel`, owner.idToken, { reason: 'Cancelled' });
    assert.equal(cancelRes.status, 200);

    const completeRes = await api('POST', `/api/follow-ups/${m.id}/complete`, owner.idToken, {});
    assert.equal(completeRes.status, 400, 'cancelled -> completed via /complete must fail with 400');

    const patchRes = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'completed' });
    assert.equal(patchRes.status, 400, 'cancelled -> completed via PATCH must fail with 400');

    const reasoningRes = await api('POST', `/api/follow-ups/${m.id}/complete-reasoning`, owner.idToken, {
      rootCause: 'Should not succeed',
      agreedDueDate: '2026-12-20',
      scheduleVersionToken: 'any',
      autoPropagateDownstream: false,
    });
    assert.equal(reasoningRes.status, 400, 'cancelled -> complete-reasoning must fail with 400');
    console.log('✔ 4. Cancelled -> completed rejected');
  }

  // 5. Failed -> scheduled rejection through confirmation & reschedule
  {
    const m = await createMeeting('Failed No Confirm');
    await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'awaiting_confirmation' });
    const failRes = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'failed' });
    assert.equal(failRes.status, 200);

    const confirmRes = await api('POST', `/api/follow-ups/${m.id}/confirm`, owner.idToken, {});
    assert.equal(confirmRes.status, 400, 'failed -> scheduled via /confirm must fail with 400');

    const reschedRes = await api('POST', `/api/follow-ups/${m.id}/reschedule`, owner.idToken, {
      newStartTime: '2026-12-17T10:00:00.000Z',
    });
    assert.equal(reschedRes.status, 400, 'failed -> scheduled via /reschedule must fail with 400');

    const patchRes = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { status: 'scheduled' });
    assert.equal(patchRes.status, 400, 'failed -> scheduled via PATCH must fail with 400');
    console.log('✔ 5. Failed -> scheduled rejected');
  }

  // 6. Concurrent confirmation and cancellation
  {
    const m = await createMeeting('Concurrent Confirm vs Cancel');
    const [c1, c2] = await Promise.all([
      api('POST', `/api/follow-ups/${m.id}/confirm`, owner.idToken, {}),
      api('POST', `/api/follow-ups/${m.id}/cancel`, owner.idToken, { reason: 'Race cancel' }),
    ]);
    assert.equal(c2.status, 200, 'Cancel should succeed from draft or scheduled');
    assert.ok([200, 400].includes(c1.status), `Confirm returned unexpected status ${c1.status}`);

    const snap = await db.collection('followUpMeetings').doc(m.id).get();
    const finalDoc = snap.data()!;
    assert.equal(finalDoc.status, 'cancelled');
    if (c1.status === 200) {
      assert.ok(finalDoc.history.some((h: any) => h.action === 'confirmed'), 'Winner confirm history must be preserved');
    }
    assert.ok(finalDoc.history.some((h: any) => h.action === 'cancelled'), 'Cancel history must be preserved');
    console.log('✔ 6. Concurrent confirmation and cancellation safe');
  }

  // 7. Concurrent rescheduling requests & 9. History preservation
  {
    const m = await createMeeting('Concurrent Reschedule');
    await api('POST', `/api/follow-ups/${m.id}/confirm`, owner.idToken, {});

    const [r1, r2, r3] = await Promise.all([
      api('POST', `/api/follow-ups/${m.id}/reschedule`, owner.idToken, {
        newStartTime: '2026-12-18T09:00:00.000Z',
        newEndTime: '2026-12-18T09:30:00.000Z',
        reason: 'Slot A',
      }),
      api('POST', `/api/follow-ups/${m.id}/reschedule`, owner.idToken, {
        newStartTime: '2026-12-19T14:00:00.000Z',
        newEndTime: '2026-12-19T14:30:00.000Z',
        reason: 'Slot B',
      }),
      api('POST', `/api/follow-ups/${m.id}/reschedule`, owner.idToken, {
        newStartTime: '2026-12-20T16:00:00.000Z',
        newEndTime: '2026-12-20T16:30:00.000Z',
        reason: 'Slot C',
      }),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);

    const snap = await db.collection('followUpMeetings').doc(m.id).get();
    const finalDoc = snap.data()!;
    const reschedEntries = finalDoc.history.filter((h: any) => h.action === 'rescheduled');
    assert.equal(reschedEntries.length, 3, `Expected all 3 rescheduled history entries preserved, got ${reschedEntries.length}`);
    console.log('✔ 7 & 9. Concurrent rescheduling preserves all history entries');
  }

  // 8. Concurrent completion (complete-reasoning) and cancellation
  {
    const m = await createMeeting('Concurrent Reasoning vs Cancel', { taskIds: [taskId] });
    await api('POST', `/api/follow-ups/${m.id}/confirm`, owner.idToken, {});

    const preview = await api('POST', `/api/projects/${projId}/tasks/${taskId}/propagate/preview`, owner.idToken, {
      newDueDate: '2026-12-12',
    });
    assert.equal(preview.status, 200, `Preview failed: ${JSON.stringify(preview.data)}`);
    const token = preview.data.preview.scheduleVersionToken;

    const [reasonRes, cancelRes] = await Promise.all([
      api('POST', `/api/follow-ups/${m.id}/complete-reasoning`, owner.idToken, {
        rootCause: 'Vendor delay',
        agreedDueDate: '2026-12-12',
        scheduleVersionToken: token,
        autoPropagateDownstream: false,
      }),
      api('POST', `/api/follow-ups/${m.id}/cancel`, owner.idToken, { reason: 'Concurrent cancel' }),
    ]);

    const snap = await db.collection('followUpMeetings').doc(m.id).get();
    const finalDoc = snap.data()!;

    // Exactly one must win and the other must be rejected with 400
    if (reasonRes.status === 200) {
      assert.equal(cancelRes.status, 400, 'Cancel after reasoning completion must be rejected');
      assert.equal(finalDoc.status, 'completed');
    } else {
      assert.equal(reasonRes.status, 400, 'Reasoning completion after cancel must be rejected');
      assert.equal(cancelRes.status, 200);
      assert.equal(finalDoc.status, 'cancelled');
    }
    console.log('✔ 8. Concurrent complete-reasoning and cancel mutually exclusive');
  }

  // 10, 11, 12. PATCH date validation (standalone start, standalone end, invalid/ordering)
  {
    const m = await createMeeting('PATCH Date Validation');
    // Original: 2026-12-15T10:00:00.000Z -> 2026-12-15T10:30:00.000Z

    // 10. Update only proposedStartTime (valid)
    let r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, {
      proposedStartTime: '2026-12-15T10:15:00.000Z',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.proposedStartTime, '2026-12-15T10:15:00.000Z');
    assert.equal(r.data.meeting.proposedEndTime, '2026-12-15T10:30:00.000Z');

    // Update only proposedStartTime >= existing end (must fail)
    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, {
      proposedStartTime: '2026-12-15T10:45:00.000Z',
    });
    assert.equal(r.status, 400);

    // 11. Update only proposedEndTime (valid)
    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, {
      proposedEndTime: '2026-12-15T11:00:00.000Z',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.meeting.proposedStartTime, '2026-12-15T10:15:00.000Z');
    assert.equal(r.data.meeting.proposedEndTime, '2026-12-15T11:00:00.000Z');

    // Update only proposedEndTime <= existing start (must fail)
    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, {
      proposedEndTime: '2026-12-15T10:00:00.000Z',
    });
    assert.equal(r.status, 400);

    // 12. Invalid timestamps and equal start/end
    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { proposedStartTime: 'not-a-date' });
    assert.equal(r.status, 400);

    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, { proposedEndTime: 'not-a-date' });
    assert.equal(r.status, 400);

    r = await api('PATCH', `/api/follow-ups/${m.id}`, owner.idToken, {
      proposedStartTime: '2026-12-15T12:00:00.000Z',
      proposedEndTime: '2026-12-15T12:00:00.000Z',
    });
    assert.equal(r.status, 400);
    console.log('✔ 10, 11, 12. PATCH standalone start/end and ordering validation passed');
  }

  // 13, 14, 15. Firestore Security Rules via Emulator REST API
  {
    const m = await createMeeting('Firestore Rules Test Meeting');

    // 13. Direct client create/update/delete denied even for owner
    const directCreate = await firestoreRest('POST', `followUpMeetings?documentId=client_forged_${suffix}`, owner.idToken, {
      fields: {
        id: { stringValue: `client_forged_${suffix}` },
        projectId: { stringValue: projId },
        title: { stringValue: 'Forged Client Meeting' },
        purpose: { stringValue: 'Bypass' },
        status: { stringValue: 'scheduled' },
      },
    });
    assert.equal(directCreate.status, 403, `Direct client create must be denied (403), got ${directCreate.status}`);

    const directUpdate = await firestoreRest('PATCH', `followUpMeetings/${m.id}?updateMask.fieldPaths=status`, owner.idToken, {
      fields: { status: { stringValue: 'completed' } },
    });
    assert.equal(directUpdate.status, 403, `Direct client update must be denied (403), got ${directUpdate.status}`);

    const directDelete = await firestoreRest('DELETE', `followUpMeetings/${m.id}`, owner.idToken);
    assert.equal(directDelete.status, 403, `Direct client delete must be denied (403), got ${directDelete.status}`);

    // 14. Authorized project-member get and list reads allowed
    const memberGet = await firestoreRest('GET', `followUpMeetings/${m.id}`, member.idToken);
    assert.equal(memberGet.status, 200, `Project member get must succeed (200), got ${memberGet.status}`);

    const memberList = await firestoreQuery('followUpMeetings', projId, member.idToken);
    assert.equal(memberList.status, 200, `Project member list must succeed (200), got ${memberList.status}`);

    // 15. Unauthorized / cross-project get and list reads denied
    const outsiderGet = await firestoreRest('GET', `followUpMeetings/${m.id}`, outsider.idToken);
    assert.equal(outsiderGet.status, 403, `Outsider get must be denied (403), got ${outsiderGet.status}`);

    const outsiderList = await firestoreQuery('followUpMeetings', projId, outsider.idToken);
    assert.equal(outsiderList.status, 403, `Outsider list must be denied (403), got ${outsiderList.status}`);

    console.log('✔ 13, 14, 15. Firestore Security Rules verified against Emulator');
  }

  // 16. Creation contract: direct Firestore persistence of participants, customAgenda, generatedAgenda fallback, boundary checks, and counts
  {
    const withCustomRes = await api('POST', `/api/projects/${projId}/follow-ups`, owner.idToken, {
      title: 'Custom Agenda & Participants Test',
      taskIds: [taskId],
      participants: [member.email],
      customAgenda: '1. Review contract alignment\n2. Confirm owner',
      allowDuplicate: true,
    });
    assert.equal(withCustomRes.status, 201, `Create with customAgenda failed: ${JSON.stringify(withCustomRes.data)}`);
    const mCustom = withCustomRes.data.meeting;

    // Direct Admin SDK Firestore read-back for customAgenda + participants
    const customSnap = await db.collection('followUpMeetings').doc(mCustom.id).get();
    assert.equal(customSnap.exists, true, 'Created follow-up with customAgenda must exist in Firestore');
    const persistedCustom = customSnap.data()!;
    assert.equal(persistedCustom.userAuthoredAgenda, '1. Review contract alignment\n2. Confirm owner');
    assert.ok(
      typeof persistedCustom.generatedAgenda === 'string' && persistedCustom.generatedAgenda.length > 0,
      'Persisted generatedAgenda must remain preserved alongside userAuthoredAgenda'
    );
    assert.ok(
      Array.isArray(persistedCustom.proposedParticipants) &&
        persistedCustom.proposedParticipants.some((p: any) => p.email === member.email),
      'Eligible participant must be persisted in Firestore proposedParticipants'
    );

    const fallbackRes = await api('POST', `/api/projects/${projId}/follow-ups`, owner.idToken, {
      title: 'Generated Agenda Fallback Test',
      taskIds: [taskId],
      allowDuplicate: true,
    });
    assert.equal(fallbackRes.status, 201);
    const mFallback = fallbackRes.data.meeting;

    // Direct Admin SDK Firestore read-back for generated-agenda fallback
    const fallbackSnap = await db.collection('followUpMeetings').doc(mFallback.id).get();
    assert.equal(fallbackSnap.exists, true, 'Created fallback follow-up must exist in Firestore');
    const persistedFallback = fallbackSnap.data()!;
    assert.equal(persistedFallback.userAuthoredAgenda, null);
    assert.ok(
      typeof persistedFallback.generatedAgenda === 'string' && persistedFallback.generatedAgenda.length > 0,
      'Persisted generatedAgenda fallback must be populated'
    );

    // Boundary tests: > 5000 chars and non-string customAgenda must return 400 and create no Firestore document
    const beforeBoundarySnap = await db.collection('followUpMeetings').where('projectId', '==', projId).get();
    const countBeforeBoundary = beforeBoundarySnap.size;

    const tooLongRes = await api('POST', `/api/projects/${projId}/follow-ups`, owner.idToken, {
      title: 'Too Long Custom Agenda',
      taskIds: [taskId],
      customAgenda: 'x'.repeat(5001),
      allowDuplicate: true,
    });
    assert.equal(tooLongRes.status, 400, `Expected 400 for >5000 char customAgenda, got ${tooLongRes.status}`);
    assert.match(tooLongRes.data.message || '', /5000/);

    const nonStringRes = await api('POST', `/api/projects/${projId}/follow-ups`, owner.idToken, {
      title: 'Non-String Custom Agenda',
      taskIds: [taskId],
      customAgenda: ['not', 'a', 'string'],
      allowDuplicate: true,
    });
    assert.equal(nonStringRes.status, 400, `Expected 400 for non-string customAgenda, got ${nonStringRes.status}`);
    assert.match(nonStringRes.data.message || '', /string/i);

    const afterBoundarySnap = await db.collection('followUpMeetings').where('projectId', '==', projId).get();
    assert.equal(
      afterBoundarySnap.size,
      countBeforeBoundary,
      'Invalid customAgenda requests must not create Firestore documents'
    );

    const listRes = await api('GET', `/api/projects/${projId}/follow-ups`, owner.idToken);
    assert.equal(listRes.status, 200);
    assert.ok(Array.isArray(listRes.data.meetings));
    assert.equal(typeof listRes.data.counts.awaiting_confirmation, 'number');
    assert.equal(typeof listRes.data.counts.failed, 'number');
    console.log('✔ 16. Direct Firestore persistence, customAgenda boundary checks, fallback, and counts verified');
  }

  console.log('\n================================================================================');
  console.log('ALL STEP 3.6 PHASE 1 SECURITY & LIFECYCLE TESTS PASSED!');
  console.log('================================================================================');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
