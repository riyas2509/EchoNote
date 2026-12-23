/**
 * Priority 3, Step 3.6, Phase 2 — Workstream 2
 * Recurring Follow-up Worker Hardening Tests
 *
 * Covers:
 * 1. Complete and incomplete non-draft scheduled records
 * 2. Invalid scheduling data (scheduledFor, durationMinutes)
 * 3. Draft refresh under concurrent user edits
 * 4. Draft refresh racing with confirmation or cancellation
 * 5. Invalid, inactive, and non-member recipients vs valid project/org members
 * 6. Preservation of user-authored agenda, manual items, and history
 */

import assert from 'node:assert/strict';
import {
  resolveVerifiedFollowUpParticipants,
  buildValidatedScheduledFollowUpRecord,
  refreshOrCreateScheduleDraftFollowUp,
  processDueRecurringSchedules,
  MembershipVerificationError,
} from '../lib/recurringScheduleWorker.ts';
import type { RecurringSchedule, FollowUpMeeting } from '../types.ts';

class MockDocRef {
  constructor(public id: string, private store: Map<string, any>) {}

  async get() {
    const data = this.store.get(this.id);
    return {
      exists: data !== undefined && data !== null,
      data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
      id: this.id,
    };
  }

  async set(data: any) {
    this.store.set(this.id, JSON.parse(JSON.stringify(data)));
  }

  async delete() {
    this.store.delete(this.id);
  }
}

class MockQuery {
  private filters: Array<{ field: string; op: string; value: any }> = [];
  constructor(private store: Map<string, any>) {}

  where(field: string, op: string, value: any) {
    const q = new MockQuery(this.store);
    q.filters = [...this.filters, { field, op, value }];
    return q;
  }

  limit(n: number) {
    return this;
  }

  async get() {
    const docs: any[] = [];
    for (const [id, data] of this.store.entries()) {
      let match = true;
      for (const f of this.filters) {
        const parts = f.field.split('.');
        let val = data;
        for (const p of parts) val = val?.[p];
        if (f.op === '==' && val !== f.value) match = false;
        if (f.op === '<=' && !(val <= f.value)) match = false;
        if (f.op === 'in' && (!Array.isArray(f.value) || !f.value.includes(val))) match = false;
      }
      if (match) {
        docs.push({ id, exists: true, data: () => JSON.parse(JSON.stringify(data)) });
      }
    }
    return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb: any) => docs.forEach(cb) };
  }
}

class MockCollectionRef {
  constructor(private name: string, private store: Map<string, any>) {}
  doc(id?: string) {
    const docId = id || `${this.name}_${Math.random().toString(36).slice(2, 10)}`;
    return new MockDocRef(docId, this.store);
  }
  where(field: string, op: string, value: any) {
    return new MockQuery(this.store).where(field, op, value);
  }
  async get() {
    return new MockQuery(this.store).get();
  }
}

class MockDb {
  public store = new Map<string, Map<string, any>>();
  collection(name: string) {
    if (!this.store.has(name)) this.store.set(name, new Map());
    return new MockCollectionRef(name, this.store.get(name)!);
  }
  async runTransaction(fn: (tx: any) => Promise<any>) {
    const tx = {
      get: async (docRef: MockDocRef) => docRef.get(),
      set: (docRef: MockDocRef, data: any) => docRef.set(data),
      update: (docRef: MockDocRef, data: any) => {
        const existing = (docRef as any).store.get(docRef.id);
        if (!existing) throw new Error('Document does not exist');
        const merged = { ...existing };
        for (const [k, v] of Object.entries(data)) {
          if (k.includes('.')) {
            const parts = k.split('.');
            let cur = merged;
            for (let i = 0; i < parts.length - 1; i++) {
              cur[parts[i]] = cur[parts[i]] || {};
              cur = cur[parts[i]];
            }
            cur[parts[parts.length - 1]] = v;
          } else {
            merged[k] = v;
          }
        }
        (docRef as any).store.set(docRef.id, JSON.parse(JSON.stringify(merged)));
      },
      delete: (docRef: MockDocRef) => docRef.delete(),
    };
    return fn(tx);
  }
}

class MockStorage {
  public files = new Map<string, Buffer>();
  file(path: string) {
    return {
      save: async (buf: Buffer) => {
        this.files.set(path, buf);
      },
    };
  }
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.6 Workstream 2 — Recurring Follow-up Worker Hardening Tests');
  console.log('================================================================================\n');

  const db = new MockDb();
  const projectId = 'proj_w2';
  const orgId = 'org_w2';
  const projectData = {
    id: projectId,
    name: 'Workstream 2 Project',
    userId: 'uid_owner',
    ownerEmail: 'owner@w2.test',
    ownerName: 'Project Owner',
    organizationId: orgId,
    members: [],
  };
  await db.collection('projects').doc(projectId).set(projectData);
  await db.collection('projectMembers').doc(`uid_active_${projectId}`).set({
    projectId,
    userId: 'uid_active',
    email: 'active@w2.test',
    displayName: 'Active Member',
    role: 'editor',
    status: 'active',
  });
  await db.collection('projectMembers').doc(`uid_inactive_${projectId}`).set({
    projectId,
    userId: 'uid_inactive',
    email: 'inactive@w2.test',
    displayName: 'Inactive Member',
    role: 'editor',
    status: 'inactive',
  });
  await db.collection('projectMembers').doc(`uid_missing_status_${projectId}`).set({
    projectId,
    userId: 'uid_missing_status',
    email: 'missing_status@w2.test',
    displayName: 'Missing Status Member',
    role: 'editor',
  });
  await db.collection('projectMembers').doc(`uid_unknown_status_${projectId}`).set({
    projectId,
    userId: 'uid_unknown_status',
    email: 'unknown_status@w2.test',
    displayName: 'Unknown Status Member',
    role: 'editor',
    status: 'pending_review',
  });
  await db.collection('projectMembers').doc(`uid_malformed_status_${projectId}`).set({
    projectId,
    userId: 'uid_malformed_status',
    email: 'malformed_status@w2.test',
    displayName: 'Malformed Status Member',
    role: 'editor',
    status: { active: true },
  });
  await db.collection('orgMembers').doc(`${orgId}_orguser`).set({
    orgId,
    userId: 'uid_orguser',
    email: 'orgmember@w2.test',
    role: 'member',
    status: 'active',
  });

  const embeddedProjectData = {
    ...projectData,
    members: [
      { uid: 'uid_emb_active', email: 'emb_active@w2.test', displayName: 'Emb Active', status: 'active' },
      { uid: 'uid_emb_inactive', email: 'emb_inactive@w2.test', displayName: 'Emb Inactive', status: 'inactive' },
      { uid: 'uid_emb_missing', email: 'emb_missing@w2.test', displayName: 'Emb Missing' },
      { uid: 'uid_emb_unknown', email: 'emb_unknown@w2.test', displayName: 'Emb Unknown', status: 'invited' },
      { uid: 'uid_emb_malformed', email: 'emb_malformed@w2.test', displayName: 'Emb Malformed', status: 123 },
    ],
  };

  // 1. Recipient membership validation (explicit active status enforced on both projectMembers and embedded members)
  {
    const { verifiedParticipants, rejectedRecipients } = await resolveVerifiedFollowUpParticipants(
      db,
      projectId,
      embeddedProjectData,
      [
        'owner@w2.test',
        'ACTIVE@W2.TEST',
        'active@w2.test', // duplicate case-insensitive
        'orgmember@w2.test',
        'emb_active@w2.test',
        'inactive@w2.test',
        'missing_status@w2.test',
        'unknown_status@w2.test',
        'malformed_status@w2.test',
        'emb_inactive@w2.test',
        'emb_missing@w2.test',
        'emb_unknown@w2.test',
        'emb_malformed@w2.test',
        'outsider@evil.test',
        'not-an-email',
        '',
        123 as any,
      ]
    );

    assert.equal(verifiedParticipants.length, 4, 'Only owner, active projectMembers, active embedded member, and active org member should pass');
    assert.deepEqual(
      verifiedParticipants.map((p) => p.email).sort(),
      ['active@w2.test', 'emb_active@w2.test', 'orgmember@w2.test', 'owner@w2.test']
    );
    assert.ok(verifiedParticipants.every((p) => p.status === 'invited' && p.role === 'participant'));

    for (const badEmail of [
      'inactive@w2.test',
      'missing_status@w2.test',
      'unknown_status@w2.test',
      'malformed_status@w2.test',
      'emb_inactive@w2.test',
      'emb_missing@w2.test',
      'emb_unknown@w2.test',
      'emb_malformed@w2.test',
    ]) {
      assert.ok(
        rejectedRecipients.some((r) => r.email === badEmail && r.reason === 'inactive_or_unverified_member_status'),
        `Expected ${badEmail} to be rejected with inactive_or_unverified_member_status`
      );
    }
    assert.ok(rejectedRecipients.some((r) => r.email === 'outsider@evil.test' && r.reason === 'not_project_or_org_member'));
    assert.ok(rejectedRecipients.some((r) => r.email === 'not-an-email' && r.reason === 'invalid_email_format'));

    // Membership lookup failure must fail closed with MembershipVerificationError
    const failingDb = {
      collection: (name: string) => ({
        where: () => ({
          where: () => ({
            get: async () => {
              if (name === 'projectMembers') throw new Error('FIRESTORE_UNAVAILABLE');
              return { empty: true, docs: [] };
            },
          }),
        }),
      }),
    };
    await assert.rejects(
      () => resolveVerifiedFollowUpParticipants(failingDb, projectId, projectData, ['active@w2.test']),
      (err: any) => err instanceof MembershipVerificationError && err.code === 'MEMBERSHIP_VERIFICATION_FAILED'
    );
    console.log('✅ Test 1 passed: Recipient membership validation and fail-closed lookup errors verified.');
  }

  const baseSchedule: RecurringSchedule = {
    id: 'sched_w2_1',
    projectId,
    organizationId: orgId,
    title: 'Weekly Status Sync',
    schedule: { frequency: 'weekly', timeOfDay: '10:00', timeZone: 'UTC', dayOfWeek: 1, anchorDate: '2026-12-07T10:00:00.000Z' },
    reportType: 'project_status',
    formats: ['xlsx'],
    coverage: { scope: 'all_time' },
    delivery: { recipients: ['owner@w2.test', 'outsider@evil.test'], notifyOnFailure: true },
    meetingAutomation: { enabled: true, meetingDurationMinutes: 45 },
    active: true,
    nextRunAt: '2026-12-07T10:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    createdBy: { uid: 'uid_owner', email: 'owner@w2.test', name: 'Project Owner' },
  };

  // 2. Complete & incomplete non-draft scheduled follow-up validation
  {
    const nowIso = '2026-12-07T10:00:00.000Z';
    const validRecord = buildValidatedScheduledFollowUpRecord({
      meetingId: 'flw_valid_1',
      schedule: baseSchedule,
      occurrenceId: 'occ_1',
      meetingTitle: 'Weekly Status Sync Review',
      scheduledFor: '2026-12-07T10:00:00.000Z',
      durationMinutes: 45,
      verifiedParticipants: [{ email: 'owner@w2.test', name: 'Project Owner', role: 'participant', status: 'invited' }],
      nowIso,
    });

    assert.equal(validRecord.status, 'scheduled');
    assert.equal(validRecord.provider, 'none');
    assert.equal(validRecord.confirmedAt, nowIso);
    assert.equal(validRecord.externalEventId, null);
    assert.equal(validRecord.externalEventUrl, null);
    assert.equal(validRecord.lastSchedulingError, null);
    assert.equal(validRecord.userAuthoredAgenda, null);
    assert.ok(validRecord.generatedAgenda.length > 0);
    assert.ok(validRecord.reason.length > 0);
    assert.deepEqual(validRecord.relatedTaskIds, []);
    assert.deepEqual(validRecord.relatedExceptionIds, []);
    assert.deepEqual(validRecord.sourceMeetingSessionIds, []);
    assert.equal(validRecord.proposedEndTime, '2026-12-07T10:45:00.000Z');

    // Incomplete metadata rejections
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: { ...baseSchedule, projectId: '' },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: baseSchedule,
          occurrenceId: 'occ_1',
          meetingTitle: '   ',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: { ...baseSchedule, schedule: { ...baseSchedule.schedule, timeZone: '' } },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: { ...baseSchedule, createdBy: { uid: '', email: 'a@b.c', name: 'A' } },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );

    // Invalid scheduling data rejections
    for (const badStart of ['not-a-date', '', undefined as any]) {
      assert.throws(
        () =>
          buildValidatedScheduledFollowUpRecord({
            meetingId: 'flw_bad',
            schedule: baseSchedule,
            occurrenceId: 'occ_1',
            meetingTitle: 'Valid',
            scheduledFor: badStart,
            durationMinutes: 30,
            verifiedParticipants: [],
            nowIso,
          }),
        /INVALID_SCHEDULED_FOLLOWUP/
      );
    }
    for (const badDur of [0, -15, NaN, 481]) {
      assert.throws(
        () =>
          buildValidatedScheduledFollowUpRecord({
            meetingId: 'flw_bad',
            schedule: baseSchedule,
            occurrenceId: 'occ_1',
            meetingTitle: 'Valid',
            scheduledFor: nowIso,
            durationMinutes: badDur,
            verifiedParticipants: [],
            nowIso,
          }),
        /INVALID_SCHEDULED_FOLLOWUP/
      );
    }

    // Project data / ID consistency
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: baseSchedule,
          projectData: { id: 'other_project_id', name: 'Mismatch' },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );

    // Invalid IANA timeZone
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: { ...baseSchedule, schedule: { ...baseSchedule.schedule, timeZone: 'Mars/Olympus_Mons' } },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );

    // Missing/invalid creator name or email
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: { ...baseSchedule, createdBy: { uid: 'u1', name: '', email: 'owner@w2.test' } },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );
    assert.throws(
      () =>
        buildValidatedScheduledFollowUpRecord({
          meetingId: 'flw_bad',
          schedule: { ...baseSchedule, createdBy: { uid: 'u1', name: 'Owner', email: 'not-an-email' } },
          occurrenceId: 'occ_1',
          meetingTitle: 'Valid',
          scheduledFor: nowIso,
          durationMinutes: 30,
          verifiedParticipants: [],
          nowIso,
        }),
      /INVALID_SCHEDULED_FOLLOWUP/
    );

    // Malformed participant records passed directly as verifiedParticipants
    for (const badParticipants of [
      [{ email: 'bad-email', name: 'Bad' }],
      [{ email: 'owner@w2.test', name: '' }],
      [{ email: 'owner@w2.test', name: 'Owner', status: 'bogus_status' as any }],
    ]) {
      assert.throws(
        () =>
          buildValidatedScheduledFollowUpRecord({
            meetingId: 'flw_bad',
            schedule: baseSchedule,
            occurrenceId: 'occ_1',
            meetingTitle: 'Valid',
            scheduledFor: nowIso,
            durationMinutes: 30,
            verifiedParticipants: badParticipants as any,
            nowIso,
          }),
        /INVALID_SCHEDULED_FOLLOWUP/
      );
    }
    console.log('✅ Test 2 passed: Complete non-draft scheduled schema enforced and incomplete/invalid scheduling data rejected.');
  }

  // 3. Transactional draft refresh preserves concurrent user edits, userAuthoredAgenda, and history
  {
    const draftId = `flw_sched_${baseSchedule.id}`;
    const existingDraft: FollowUpMeeting = {
      id: draftId,
      projectId,
      organizationId: orgId,
      relatedTaskIds: [],
      relatedExceptionIds: [],
      title: 'User Edited Custom Title',
      purpose: 'User Edited Custom Purpose',
      generatedAgenda: 'Old generated agenda',
      userAuthoredAgenda: '1. User custom talking point\n2. Budget review',
      structuredAgenda: {
        projectId,
        referenceDate: '2026-12-01T00:00:00.000Z',
        generatedAt: '2026-12-01T00:00:00.000Z',
        totalCandidateCount: 0,
        returnedItemCount: 0,
        truncated: false,
        items: [],
        manualItems: [
          {
            id: 'man_1',
            title: 'User Manual Agenda Item',
            notes: 'Keep this',
            addedBy: 'uid_owner',
            addedByName: 'Project Owner',
            addedAt: '2026-12-02T00:00:00.000Z',
          } as any,
        ],
      } as any,
      reason: 'Old reason',
      proposedParticipants: [
        { email: 'active@w2.test', name: 'Active Member', role: 'organizer', status: 'accepted' },
        { email: 'inactive@w2.test', name: 'Inactive Member', role: 'participant', status: 'invited' },
        { email: 'outsider@evil.test', name: 'Outsider', role: 'participant', status: 'invited' },
      ],
      proposedStartTime: '2026-12-08T15:00:00.000Z',
      proposedEndTime: '2026-12-08T15:45:00.000Z',
      timezone: 'UTC',
      status: 'draft',
      provider: 'none',
      history: [
        {
          id: 'h_user_edit',
          action: 'updated',
          performedBy: 'uid_owner',
          performedByName: 'Project Owner',
          performedByEmail: 'owner@w2.test',
          timestamp: '2026-12-02T12:00:00.000Z',
          details: 'User edited title and custom agenda',
        },
      ],
      createdBy: 'uid_owner',
      creatorName: 'Project Owner',
      creatorEmail: 'owner@w2.test',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-02T12:00:00.000Z',
    };
    await db.collection('followUpMeetings').doc(draftId).set(existingDraft);

    const res = await refreshOrCreateScheduleDraftFollowUp(db, {
      draftId,
      schedule: baseSchedule,
      projectData,
      occurrenceId: 'occ_2',
      meetingTitle: 'Default Worker Title',
      proposedStartIso: '2026-12-07T10:00:00.000Z',
      proposedEndIso: '2026-12-07T10:45:00.000Z',
      rawTasks: [],
      rawMeetings: [],
      scheduledFor: '2026-12-07T10:00:00.000Z',
      verifiedParticipants: [
        { email: 'owner@w2.test', name: 'Project Owner', role: 'participant', status: 'invited' },
        { email: 'ACTIVE@w2.test', name: 'Active Member', role: 'participant', status: 'invited' },
      ],
      nowIso: '2026-12-07T10:00:00.000Z',
    });

    assert.equal(res.action, 'refreshed');
    const refreshed = (await db.collection('followUpMeetings').doc(draftId).get()).data() as FollowUpMeeting;
    assert.equal(refreshed.title, 'User Edited Custom Title');
    assert.equal(refreshed.purpose, 'User Edited Custom Purpose');
    assert.equal(refreshed.userAuthoredAgenda, '1. User custom talking point\n2. Budget review');
    assert.equal(refreshed.proposedStartTime, '2026-12-08T15:00:00.000Z');
    assert.equal(refreshed.structuredAgenda?.manualItems.length, 1);
    assert.equal(refreshed.structuredAgenda?.manualItems[0].title, 'User Manual Agenda Item');
    assert.equal(refreshed.history.length, 2, 'Concurrent user history entry must be preserved');
    assert.equal(refreshed.history[0].id, 'h_user_edit');
    assert.deepEqual(
      refreshed.proposedParticipants.map((p) => p.email),
      ['active@w2.test', 'owner@w2.test'],
      'Eligible manual participant preserved, schedule recipient added, inactive/outsider stripped, case-insensitive deduplicated'
    );
    assert.equal(refreshed.proposedParticipants[0].role, 'organizer');
    assert.equal(refreshed.proposedParticipants[0].status, 'accepted');

    // Mismatched projectData must fail closed before trusting owner/members/org
    await assert.rejects(
      () =>
        refreshOrCreateScheduleDraftFollowUp(db, {
          draftId: `flw_mismatch_${baseSchedule.id}`,
          schedule: baseSchedule,
          projectData: {
            id: 'other_untrusted_project',
            ownerEmail: 'attacker@evil.test',
            members: [{ email: 'attacker@evil.test', status: 'active' }],
          },
          occurrenceId: 'occ_mismatch',
          meetingTitle: 'Should Fail',
          proposedStartIso: '2026-12-07T10:00:00.000Z',
          proposedEndIso: '2026-12-07T10:45:00.000Z',
          rawTasks: [],
          rawMeetings: [],
          scheduledFor: '2026-12-07T10:00:00.000Z',
          verifiedParticipants: [{ email: 'attacker@evil.test', name: 'Attacker', role: 'participant', status: 'invited' }],
          nowIso: '2026-12-07T10:00:00.000Z',
        }),
      /INVALID_PROJECT_CONTEXT/
    );
    const mismatchSnap = await db.collection('followUpMeetings').doc(`flw_mismatch_${baseSchedule.id}`).get();
    assert.equal(mismatchSnap.exists, false, 'Mismatched projectData must not create a draft document');
    console.log('✅ Test 3 passed: Transactional draft refresh preserves concurrent user edits, userAuthoredAgenda, manual items, and history, and rejects mismatched projectData.');
  }

  // 4. Draft refresh racing with confirmation or cancellation never overwrites non-draft state
  {
    for (const terminalOrConfirmed of [
      { id: 'flw_race_confirmed', status: 'scheduled' as const, confirmedAt: '2026-12-07T09:00:00.000Z' },
      { id: 'flw_race_cancelled', status: 'cancelled' as const, cancelledAt: '2026-12-07T09:05:00.000Z' },
    ]) {
      await db.collection('followUpMeetings').doc(terminalOrConfirmed.id).set({
        id: terminalOrConfirmed.id,
        projectId,
        title: 'Locked Meeting',
        purpose: 'Locked',
        generatedAgenda: 'Locked agenda',
        reason: 'Locked',
        relatedTaskIds: [],
        relatedExceptionIds: [],
        proposedParticipants: [],
        proposedStartTime: '2026-12-07T10:00:00.000Z',
        proposedEndTime: '2026-12-07T10:30:00.000Z',
        timezone: 'UTC',
        provider: 'none',
        history: [{ id: 'h_lock', action: 'confirmed', performedBy: 'uid_owner', performedByName: 'Owner', performedByEmail: 'owner@w2.test', timestamp: '2026-12-07T09:00:00.000Z' }],
        createdBy: 'uid_owner',
        creatorName: 'Owner',
        creatorEmail: 'owner@w2.test',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-07T09:00:00.000Z',
        ...terminalOrConfirmed,
      });

      const res = await refreshOrCreateScheduleDraftFollowUp(db, {
        draftId: terminalOrConfirmed.id,
        schedule: baseSchedule,
        occurrenceId: 'occ_3',
        meetingTitle: 'Should Not Overwrite',
        proposedStartIso: '2026-12-07T10:00:00.000Z',
        proposedEndIso: '2026-12-07T10:30:00.000Z',
        rawTasks: [],
        rawMeetings: [],
        scheduledFor: '2026-12-07T10:00:00.000Z',
        verifiedParticipants: [],
        nowIso: '2026-12-07T10:00:00.000Z',
      });

      assert.equal(res.action, 'preserved_non_draft');
      const after = (await db.collection('followUpMeetings').doc(terminalOrConfirmed.id).get()).data()!;
      assert.equal(after.status, terminalOrConfirmed.status);
      assert.equal(after.title, 'Locked Meeting');
      assert.equal(after.history.length, 1);
    }
    console.log('✅ Test 4 passed: Draft refresh racing with confirmation or cancellation preserves lifecycle state.');
  }

  // 5. End-to-end worker run validates recipients & writes complete scheduled record
  {
    const storage = new MockStorage();
    await db.collection('recurringSchedules').doc(baseSchedule.id).set(baseSchedule);

    const res = await processDueRecurringSchedules(db, storage, {
      nowMs: new Date('2026-12-07T10:05:00.000Z').getTime(),
      workerId: 'worker_w2',
    });

    assert.equal(res.completedCount, 1);
    assert.equal(res.failedCount, 0);

    const meetingsSnap = await db
      .collection('followUpMeetings')
      .where('relatedScheduleId', '==', baseSchedule.id)
      .where('status', '==', 'scheduled')
      .get();
    assert.equal(meetingsSnap.size, 1);
    const created = meetingsSnap.docs[0].data() as FollowUpMeeting;
    assert.equal(created.provider, 'none');
    assert.ok(created.confirmedAt);
    assert.ok(created.generatedAgenda.length > 0);
    assert.deepEqual(
      created.proposedParticipants.map((p) => p.email),
      ['owner@w2.test'],
      'Outsider recipient must be excluded from persisted proposedParticipants'
    );
    console.log('✅ Test 5 passed: processDueRecurringSchedules produces complete scheduled record with verified participants only.');
  }

  console.log('\n================================================================================');
  console.log('ALL STEP 3.6 WORKSTREAM 2 RECURRING WORKER HARDENING TESTS PASSED!');
  console.log('================================================================================');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
