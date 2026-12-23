/**
 * Priority 3, Step 3.6, Phase 2 — Workstream 2
 * Real Firebase Firestore Emulator Integration Tests for Recurring Follow-up Worker
 *
 * Uses actual Firestore Emulator transactions (127.0.0.1:8080) to verify:
 * 1. Concurrent user edits (title, purpose, userAuthoredAgenda, manualItems, participants, times, history) vs worker refresh
 * 2. Concurrent user confirmation vs worker refresh
 * 3. Concurrent user cancellation vs worker refresh
 * 4. Two concurrent worker refreshes targeting the same draft
 * 5. Live Firestore participant reconciliation (preserve eligible manual, add eligible schedule, remove inactive/outsider, deduplicate)
 */

import '../lib/bootstrapEnv.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { refreshOrCreateScheduleDraftFollowUp, processDueRecurringSchedules } from '../lib/recurringScheduleWorker.ts';
import type { RecurringSchedule, FollowUpMeeting } from '../types.ts';

const require = createRequire(import.meta.url);
const admin = require('firebase-admin');

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
const PROJECT_ID = 'echonote-2509';

if (!admin.apps.length) {
  admin.initializeApp({ projectId: PROJECT_ID });
}
const db = admin.firestore();

function createBarrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Wraps the real Firestore Admin `db` so that on attempt 1 of `runTransaction`,
 * after reading `targetDraftId` from the real Firestore Emulator, the callback
 * signals `onFirstRead` and waits for `releaseGate` before proceeding to write.
 * Retries (attempts > 1) execute immediately against the real Firestore Emulator.
 */
function createOverlapDb(realDb: any, targetDraftId: string, onFirstRead: { resolve: () => void }, releaseGate: Promise<void>) {
  let attempts = 0;
  return {
    getAttempts: () => attempts,
    collection: (name: string) => realDb.collection(name),
    runTransaction: (fn: (tx: any) => Promise<any>) =>
      realDb.runTransaction(async (realTx: any) => {
        attempts += 1;
        const currentAttempt = attempts;
        const wrappedTx = new Proxy(realTx, {
          get(target, prop) {
            if (prop === 'get') {
              return async (refOrQuery: any) => {
                const snap = await target.get(refOrQuery);
                if (currentAttempt === 1 && refOrQuery?.id === targetDraftId) {
                  onFirstRead.resolve();
                  await releaseGate;
                }
                return snap;
              };
            }
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        return fn(wrappedTx);
      }),
  };
}

async function runEmulatorTests() {
  console.log('================================================================================');
  console.log('Running Step 3.6 Workstream 2 — Firestore Emulator Concurrency Integration Tests');
  console.log('================================================================================\n');

  const suffix = Date.now();
  const projectId = `proj_w2_emu_${suffix}`;
  const orgId = `org_w2_emu_${suffix}`;

  const projectData = {
    id: projectId,
    name: 'Workstream 2 Emulator Project',
    userId: `uid_owner_${suffix}`,
    ownerEmail: `owner_${suffix}@w2.test`,
    ownerName: 'Emulator Owner',
    organizationId: orgId,
    members: [],
    createdAt: new Date().toISOString(),
  };

  await db.collection('projects').doc(projectId).set(projectData);
  await Promise.all([
    db.collection('projectMembers').doc(`uid_active_${suffix}_${projectId}`).set({
      projectId,
      userId: `uid_active_${suffix}`,
      email: `active_${suffix}@w2.test`,
      displayName: 'Active Member',
      role: 'editor',
      status: 'active',
    }),
    db.collection('projectMembers').doc(`uid_inactive_${suffix}_${projectId}`).set({
      projectId,
      userId: `uid_inactive_${suffix}`,
      email: `inactive_${suffix}@w2.test`,
      displayName: 'Inactive Member',
      role: 'editor',
      status: 'inactive',
    }),
    db.collection('orgMembers').doc(`${orgId}_org_${suffix}`).set({
      orgId,
      userId: `uid_org_${suffix}`,
      email: `org_${suffix}@w2.test`,
      displayName: 'Org Member',
      role: 'member',
      status: 'active',
    }),
  ]);

  const baseSchedule: RecurringSchedule = {
    id: `sched_emu_${suffix}`,
    projectId,
    organizationId: orgId,
    title: 'Emulator Weekly Review',
    schedule: { frequency: 'weekly', timeOfDay: '10:00', timeZone: 'UTC', dayOfWeek: 1, anchorDate: '2026-12-07T10:00:00.000Z' },
    reportType: 'management_review',
    formats: ['pptx'],
    coverage: { scope: 'all_time' },
    delivery: { recipients: [projectData.ownerEmail], notifyOnFailure: true },
    meetingAutomation: { enabled: true, meetingDurationMinutes: 30 },
    active: true,
    nextRunAt: '2026-12-07T10:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    createdBy: { uid: projectData.userId, email: projectData.ownerEmail, name: projectData.ownerName },
  };

  function makeInitialDraft(id: string): FollowUpMeeting {
    return {
      id,
      projectId,
      organizationId: orgId,
      relatedTaskIds: [],
      relatedExceptionIds: [],
      title: 'Initial Draft Title',
      purpose: 'Initial Purpose',
      generatedAgenda: 'Initial Generated Agenda',
      userAuthoredAgenda: null,
      structuredAgenda: {
        projectId,
        referenceDate: '2026-12-01T00:00:00.000Z',
        generatedAt: '2026-12-01T00:00:00.000Z',
        totalCandidateCount: 0,
        returnedItemCount: 0,
        truncated: false,
        items: [],
        manualItems: [],
      } as any,
      reason: 'Initial',
      proposedParticipants: [{ email: projectData.ownerEmail, name: projectData.ownerName, role: 'organizer', status: 'accepted' }],
      proposedStartTime: '2026-12-07T10:00:00.000Z',
      proposedEndTime: '2026-12-07T10:30:00.000Z',
      timezone: 'UTC',
      status: 'draft',
      provider: 'none',
      confirmedAt: null,
      history: [
        {
          id: 'h_init',
          action: 'created',
          performedBy: 'automated_worker',
          performedByName: 'EchoNote Scheduler',
          performedByEmail: 'system@echonote.ai',
          timestamp: '2026-12-01T00:00:00.000Z',
          newStatus: 'draft',
          details: 'Initial draft',
        },
      ],
      createdBy: projectData.userId,
      creatorName: projectData.ownerName,
      creatorEmail: projectData.ownerEmail,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
  }

  // Scenario 1: Deterministic concurrent user edit vs worker refresh (real Firestore transactions)
  {
    const draftId = `flw_emu_edit_${suffix}`;
    const draftRef = db.collection('followUpMeetings').doc(draftId);
    await draftRef.set(makeInitialDraft(draftId));

    const userRead = createBarrier();
    const workerRead = createBarrier();
    const releaseGate = createBarrier();
    let userAttempts = 0;

    const workerOverlapDb = createOverlapDb(db, draftId, workerRead, releaseGate.promise);

    const userEditTx = db.runTransaction(async (tx: any) => {
      userAttempts += 1;
      const snap = await tx.get(draftRef);
      if (userAttempts === 1) {
        userRead.resolve();
        await releaseGate.promise;
      }
      const cur = snap.data() as FollowUpMeeting;
      const updated: FollowUpMeeting = {
        ...cur,
        title: 'User Concurrent Title',
        purpose: 'User Concurrent Purpose',
        userAuthoredAgenda: '1. User concurrent agenda line',
        structuredAgenda: {
          ...(cur.structuredAgenda as any),
          manualItems: [
            ...(cur.structuredAgenda?.manualItems || []),
            {
              id: 'man_concurrent',
              title: 'Concurrent Manual Item',
              addedBy: projectData.userId,
              addedByName: projectData.ownerName,
              addedAt: '2026-12-03T00:00:00.000Z',
            },
          ],
        },
        proposedParticipants: [
          ...cur.proposedParticipants,
          { email: `active_${suffix}@w2.test`, name: 'Active Member', role: 'participant', status: 'invited' },
        ],
        proposedStartTime: '2026-12-09T14:00:00.000Z',
        proposedEndTime: '2026-12-09T14:45:00.000Z',
        history: [
          ...cur.history,
          {
            id: 'h_user_concurrent',
            action: 'updated',
            performedBy: projectData.userId,
            performedByName: projectData.ownerName,
            performedByEmail: projectData.ownerEmail,
            timestamp: '2026-12-03T00:00:00.000Z',
            details: 'User concurrent edit',
          },
        ],
        updatedAt: '2026-12-03T00:00:00.000Z',
      };
      tx.set(draftRef, updated);
    });

    const workerRefresh = refreshOrCreateScheduleDraftFollowUp(workerOverlapDb, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: `occ_edit_${suffix}`,
      meetingTitle: 'Default Worker Title',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:30:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [{ email: projectData.ownerEmail, name: projectData.ownerName, role: 'participant', status: 'invited' }],
      nowIso: '2026-12-03T00:01:00.000Z',
    });

    await Promise.all([userRead.promise, workerRead.promise]);
    releaseGate.resolve();
    await Promise.all([userEditTx, workerRefresh]);

    assert.ok(
      userAttempts + workerOverlapDb.getAttempts() >= 3,
      `Expected Firestore conflict retry (userAttempts=${userAttempts}, workerAttempts=${workerOverlapDb.getAttempts()})`
    );

    const finalDoc = (await draftRef.get()).data() as FollowUpMeeting;
    assert.equal(finalDoc.status, 'draft');
    assert.equal(finalDoc.title, 'User Concurrent Title');
    assert.equal(finalDoc.purpose, 'User Concurrent Purpose');
    assert.equal(finalDoc.userAuthoredAgenda, '1. User concurrent agenda line');
    assert.equal(finalDoc.proposedStartTime, '2026-12-09T14:00:00.000Z');
    assert.equal(finalDoc.proposedEndTime, '2026-12-09T14:45:00.000Z');
    assert.ok(finalDoc.structuredAgenda?.manualItems.some((m) => m.id === 'man_concurrent'));
    assert.ok(finalDoc.proposedParticipants.some((p) => p.email === `active_${suffix}@w2.test`));
    assert.ok(finalDoc.history.some((h) => h.id === 'h_user_concurrent'), 'User history entry must not be lost');
    assert.ok(finalDoc.history.some((h) => h.performedBy === 'automated_worker'), 'Worker history entry must be recorded');
    console.log(`✅ Scenario 1 passed: Deterministic overlap (attempts: user=${userAttempts}, worker=${workerOverlapDb.getAttempts()}) preserved all user edits & history.`);
  }

  // Scenario 2: Deterministic concurrent user confirmation vs worker refresh
  {
    const draftId = `flw_emu_confirm_${suffix}`;
    const draftRef = db.collection('followUpMeetings').doc(draftId);
    await draftRef.set(makeInitialDraft(draftId));

    const userRead = createBarrier();
    const workerRead = createBarrier();
    const releaseGate = createBarrier();
    let userAttempts = 0;

    const workerOverlapDb = createOverlapDb(db, draftId, workerRead, releaseGate.promise);

    const confirmTx = db.runTransaction(async (tx: any) => {
      userAttempts += 1;
      const snap = await tx.get(draftRef);
      if (userAttempts === 1) {
        userRead.resolve();
        await releaseGate.promise;
      }
      const cur = snap.data() as FollowUpMeeting;
      tx.set(draftRef, {
        ...cur,
        status: 'scheduled',
        confirmedAt: '2026-12-03T00:05:00.000Z',
        history: [
          ...cur.history,
          {
            id: 'h_confirm',
            action: 'confirmed',
            performedBy: projectData.userId,
            performedByName: projectData.ownerName,
            performedByEmail: projectData.ownerEmail,
            timestamp: '2026-12-03T00:05:00.000Z',
            previousStatus: 'draft',
            newStatus: 'scheduled',
          },
        ],
      });
    });

    const workerRefresh = refreshOrCreateScheduleDraftFollowUp(workerOverlapDb, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: `occ_confirm_${suffix}`,
      meetingTitle: 'Should Not Revert Status',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:30:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [],
      nowIso: '2026-12-03T00:05:01.000Z',
    });

    await Promise.all([userRead.promise, workerRead.promise]);
    releaseGate.resolve();
    await Promise.all([confirmTx, workerRefresh]);

    assert.ok(userAttempts + workerOverlapDb.getAttempts() >= 3, 'Expected Firestore conflict retry on confirm vs refresh');

    const finalDoc = (await draftRef.get()).data() as FollowUpMeeting;
    assert.equal(finalDoc.status, 'scheduled', 'Confirmed meeting must never revert to draft');
    assert.equal(finalDoc.confirmedAt, '2026-12-03T00:05:00.000Z');
    assert.ok(finalDoc.history.some((h) => h.id === 'h_confirm'));
    console.log(`✅ Scenario 2 passed: Deterministic confirm vs refresh (attempts: user=${userAttempts}, worker=${workerOverlapDb.getAttempts()}) preserved scheduled status.`);
  }

  // Scenario 3: Deterministic concurrent user cancellation vs worker refresh
  {
    const draftId = `flw_emu_cancel_${suffix}`;
    const draftRef = db.collection('followUpMeetings').doc(draftId);
    await draftRef.set(makeInitialDraft(draftId));

    const userRead = createBarrier();
    const workerRead = createBarrier();
    const releaseGate = createBarrier();
    let userAttempts = 0;

    const workerOverlapDb = createOverlapDb(db, draftId, workerRead, releaseGate.promise);

    const cancelTx = db.runTransaction(async (tx: any) => {
      userAttempts += 1;
      const snap = await tx.get(draftRef);
      if (userAttempts === 1) {
        userRead.resolve();
        await releaseGate.promise;
      }
      const cur = snap.data() as FollowUpMeeting;
      tx.set(draftRef, {
        ...cur,
        status: 'cancelled',
        cancelledAt: '2026-12-03T00:06:00.000Z',
        history: [
          ...cur.history,
          {
            id: 'h_cancel',
            action: 'cancelled',
            performedBy: projectData.userId,
            performedByName: projectData.ownerName,
            performedByEmail: projectData.ownerEmail,
            timestamp: '2026-12-03T00:06:00.000Z',
            previousStatus: 'draft',
            newStatus: 'cancelled',
          },
        ],
      });
    });

    const workerRefresh = refreshOrCreateScheduleDraftFollowUp(workerOverlapDb, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: `occ_cancel_${suffix}`,
      meetingTitle: 'Should Not Revert Cancelled',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:30:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [],
      nowIso: '2026-12-03T00:06:01.000Z',
    });

    await Promise.all([userRead.promise, workerRead.promise]);
    releaseGate.resolve();
    await Promise.all([cancelTx, workerRefresh]);

    assert.ok(userAttempts + workerOverlapDb.getAttempts() >= 3, 'Expected Firestore conflict retry on cancel vs refresh');

    const finalDoc = (await draftRef.get()).data() as FollowUpMeeting;
    assert.equal(finalDoc.status, 'cancelled', 'Cancelled meeting must never revert to draft');
    assert.equal(finalDoc.cancelledAt, '2026-12-03T00:06:00.000Z');
    assert.ok(finalDoc.history.some((h) => h.id === 'h_cancel'));
    console.log(`✅ Scenario 3 passed: Deterministic cancel vs refresh (attempts: user=${userAttempts}, worker=${workerOverlapDb.getAttempts()}) preserved cancelled status.`);
  }

  // Scenario 4: Deterministic two concurrent worker refreshes on the same draft
  {
    const draftId = `flw_emu_two_workers_${suffix}`;
    const draftRef = db.collection('followUpMeetings').doc(draftId);
    const seed = makeInitialDraft(draftId);
    seed.userAuthoredAgenda = 'Keep this user agenda';
    await draftRef.set(seed);

    const w1Read = createBarrier();
    const w2Read = createBarrier();
    const releaseGate = createBarrier();

    const w1OverlapDb = createOverlapDb(db, draftId, w1Read, releaseGate.promise);
    const w2OverlapDb = createOverlapDb(db, draftId, w2Read, releaseGate.promise);

    const p1 = refreshOrCreateScheduleDraftFollowUp(w1OverlapDb, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: `occ_w1_${suffix}`,
      meetingTitle: 'Worker 1',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:30:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [{ email: projectData.ownerEmail, name: projectData.ownerName, role: 'participant', status: 'invited' }],
      nowIso: '2026-12-03T00:07:01.000Z',
    });

    const p2 = refreshOrCreateScheduleDraftFollowUp(w2OverlapDb, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: `occ_w2_${suffix}`,
      meetingTitle: 'Worker 2',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:30:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [{ email: projectData.ownerEmail, name: projectData.ownerName, role: 'participant', status: 'invited' }],
      nowIso: '2026-12-03T00:07:02.000Z',
    });

    await Promise.all([w1Read.promise, w2Read.promise]);
    releaseGate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.action, 'refreshed');
    assert.equal(r2.action, 'refreshed');
    assert.ok(
      w1OverlapDb.getAttempts() + w2OverlapDb.getAttempts() >= 3,
      `Expected Firestore conflict retry between concurrent workers (w1=${w1OverlapDb.getAttempts()}, w2=${w2OverlapDb.getAttempts()})`
    );
    const finalDoc = (await draftRef.get()).data() as FollowUpMeeting;
    assert.equal(finalDoc.status, 'draft');
    assert.equal(finalDoc.userAuthoredAgenda, 'Keep this user agenda');
    assert.equal(finalDoc.history.length, 3, 'Initial + both concurrent worker refresh history entries must be preserved');
    console.log(`✅ Scenario 4 passed: Deterministic two-worker refresh (attempts: w1=${w1OverlapDb.getAttempts()}, w2=${w2OverlapDb.getAttempts()}) serialized cleanly and preserved all history.`);
  }

  // Scenario 5: Live Firestore Emulator participant reconciliation
  {
    const draftId = `flw_emu_reconcile_${suffix}`;
    const draftRef = db.collection('followUpMeetings').doc(draftId);
    const seed = makeInitialDraft(draftId);
    seed.proposedParticipants = [
      { email: `active_${suffix}@w2.test`, name: 'Active Member', role: 'co-host', status: 'accepted' },
      { email: `inactive_${suffix}@w2.test`, name: 'Inactive Member', role: 'participant', status: 'invited' },
      { email: `outsider_${suffix}@evil.test`, name: 'Outsider', role: 'participant', status: 'invited' },
    ];
    await draftRef.set(seed);

    await refreshOrCreateScheduleDraftFollowUp(db, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: `occ_rec_${suffix}`,
      meetingTitle: 'Reconcile Participants',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:30:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [
        { email: `org_${suffix}@w2.test`, name: 'Org Member', role: 'participant', status: 'invited' },
        { email: `ACTIVE_${suffix}@W2.TEST`, name: 'Active Member', role: 'participant', status: 'invited' },
      ],
      nowIso: '2026-12-03T00:08:00.000Z',
    });

    const finalDoc = (await draftRef.get()).data() as FollowUpMeeting;
    assert.deepEqual(
      finalDoc.proposedParticipants.map((p) => p.email),
      [`active_${suffix}@w2.test`, `org_${suffix}@w2.test`],
      'Eligible manual participant preserved, eligible org recipient added, inactive/outsider removed, case-insensitive deduplicated'
    );
    assert.equal(finalDoc.proposedParticipants[0].role, 'co-host');
    assert.equal(finalDoc.proposedParticipants[0].status, 'accepted');
    console.log('✅ Scenario 5 passed: Live Firestore Emulator participant reconciliation verified.');
  }

  // Scenario 6: processDueRecurringSchedules with project document lacking stored `id` field
  {
    const noIdProjId = `proj_w2_noid_${suffix}`;
    const noIdSchedId = `sched_noid_${suffix}`;
    const ownerEmail = `noid_owner_${suffix}@w2.test`;

    // Intentionally omit `id` from stored document data
    await db.collection('projects').doc(noIdProjId).set({
      name: 'Project Without Stored ID Field',
      userId: `uid_noid_${suffix}`,
      ownerEmail,
      ownerName: 'NoId Owner',
      organizationId: null,
      members: [],
      createdAt: new Date().toISOString(),
    });

    const schedNoId: RecurringSchedule = {
      id: noIdSchedId,
      projectId: noIdProjId,
      organizationId: null,
      title: 'No-ID Project Review',
      schedule: {
        frequency: 'weekly',
        timeOfDay: '10:00',
        timeZone: 'UTC',
        dayOfWeek: 1,
        anchorDate: '2026-12-07T10:00:00.000Z',
      },
      reportType: 'management_review',
      formats: ['xlsx'],
      coverage: { scope: 'all_time' },
      delivery: { recipients: [ownerEmail], notifyOnFailure: false },
      meetingAutomation: { enabled: true, draftOnly: true, meetingDurationMinutes: 30 } as any,
      active: true,
      nextRunAt: '2026-12-07T10:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      createdBy: { uid: `uid_noid_${suffix}`, email: ownerEmail, name: 'NoId Owner' },
    };
    await db.collection('recurringSchedules').doc(noIdSchedId).set(schedNoId);

    const mockStorage = {
      file: () => ({
        save: async () => {},
      }),
    };

    const runRes = await processDueRecurringSchedules(db, mockStorage, {
      nowMs: new Date('2026-12-07T10:05:00.000Z').getTime(),
      workerId: `worker_noid_${suffix}`,
    });

    assert.equal(runRes.completedCount, 1, `Expected 1 completed schedule, got ${JSON.stringify(runRes)}`);
    assert.equal(runRes.failedCount, 0);

    const draftSnap = await db.collection('followUpMeetings').doc(`flw_sched_${noIdSchedId}`).get();
    assert.equal(draftSnap.exists, true, 'Draft follow-up must be persisted when project doc lacks stored id field');
    const persisted = draftSnap.data() as FollowUpMeeting;
    assert.equal(persisted.projectId, noIdProjId);
    assert.equal(persisted.status, 'draft');
    assert.deepEqual(
      persisted.proposedParticipants.map((p) => p.email),
      [ownerEmail]
    );
    console.log('✅ Scenario 6 passed: processDueRecurringSchedules normalized projectDoc.id and persisted draft.');
  }

  console.log('\n================================================================================');
  console.log('ALL WORKSTREAM 2 FIRESTORE EMULATOR INTEGRATION TESTS PASSED!');
  console.log('================================================================================');
}

runEmulatorTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Emulator test failed:', err);
    process.exit(1);
  });
