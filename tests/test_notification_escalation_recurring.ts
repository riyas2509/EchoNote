import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import {
  DEFAULT_ESCALATION_POLICY,
  evaluateEscalationIntents,
  processProjectNotificationEscalations,
  registerNotificationEscalationRoutes,
} from '../lib/executionEscalationService.ts';
import {
  TASK_NOTIFICATIONS_COLLECTION,
  verifyRecipientEligibility,
  claimTaskNotification,
  dispatchTaskNotification,
  processNotificationDispatchBatch,
} from '../lib/taskNotificationService.ts';
import {
  processDueRecurringSchedules,
  buildManagementReviewData,
  getOccurrenceId,
} from '../lib/recurringScheduleWorker.ts';
import {
  generateManagementReviewExcel,
  generateManagementReviewPowerPoint,
} from '../services/reportService.ts';
import { computeExecutionMetrics } from '../lib/executionMetrics.ts';
import type { TaskNotificationRecord } from '../types.ts';

// ---------------------------------------------------------------------------
// Minimal In-Memory Firestore Mock with Subcollections, Queries & Transactions
// ---------------------------------------------------------------------------

function getNestedField(obj: any, path: string): any {
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

class MockDocSnap {
  constructor(
    public readonly id: string,
    private readonly _data: any | null,
    public readonly ref: MockDocRef
  ) {}
  get exists() {
    return this._data !== null;
  }
  data() {
    return this._data ? structuredClone(this._data) : undefined;
  }
}

class MockDocRef {
  constructor(
    private readonly store: Map<string, Map<string, any>>,
    public readonly path: string,
    public readonly id: string,
    private readonly injectedErrorPath?: string | null
  ) {}

  collection(subName: string) {
    return new MockCollectionRef(this.store, `${this.path}/${subName}`, this.injectedErrorPath);
  }

  async get() {
    const col = this.store.get(this.colPath);
    const data = col ? col.get(this.id) ?? null : null;
    return new MockDocSnap(this.id, data ? structuredClone(data) : null, this);
  }

  async set(data: any, options?: { merge?: boolean }) {
    if (!this.store.has(this.colPath)) this.store.set(this.colPath, new Map());
    const col = this.store.get(this.colPath)!;
    if (options?.merge && col.has(this.id)) {
      col.set(this.id, { ...col.get(this.id), ...structuredClone(data), id: this.id });
    } else {
      col.set(this.id, { ...structuredClone(data), id: this.id });
    }
  }

  async update(partial: any) {
    const col = this.store.get(this.colPath);
    if (!col || !col.has(this.id)) {
      throw new Error(`Document not found at ${this.path}`);
    }
    col.set(this.id, { ...col.get(this.id), ...structuredClone(partial), id: this.id });
  }

  async delete() {
    const col = this.store.get(this.colPath);
    if (col) col.delete(this.id);
  }

  private get colPath() {
    const idx = this.path.lastIndexOf('/');
    return this.path.slice(0, idx);
  }
}

class MockQuery {
  constructor(
    protected readonly store: Map<string, Map<string, any>>,
    public readonly colPath: string,
    protected readonly filters: Array<{ field: string; op: string; val: any }> = [],
    protected readonly sorts: Array<{ field: string; dir: 'asc' | 'desc' }> = [],
    protected readonly limitVal: number | null = null,
    protected readonly injectedErrorPath?: string | null
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(
      this.store,
      this.colPath,
      [...this.filters, { field, op, val }],
      this.sorts,
      this.limitVal,
      this.injectedErrorPath
    );
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
    return new MockQuery(
      this.store,
      this.colPath,
      this.filters,
      [...this.sorts, { field, dir }],
      this.limitVal,
      this.injectedErrorPath
    );
  }

  limit(n: number) {
    return new MockQuery(
      this.store,
      this.colPath,
      this.filters,
      this.sorts,
      n,
      this.injectedErrorPath
    );
  }

  async get() {
    if (this.injectedErrorPath && this.colPath.endsWith(this.injectedErrorPath)) {
      throw new Error(`Injected read failure on ${this.colPath}`);
    }
    const col = this.store.get(this.colPath);
    let entries = col ? Array.from(col.entries()) : [];

    entries = entries.filter(([, doc]) => {
      return this.filters.every(({ field, op, val }) => {
        const cur = field === '__name__' ? doc.id : getNestedField(doc, field);
        if (op === '==') return cur === val;
        if (op === '<=') return cur !== undefined && cur !== null && cur <= val;
        if (op === '>=') return cur !== undefined && cur !== null && cur >= val;
        if (op === '<') return cur !== undefined && cur !== null && cur < val;
        if (op === '>') return cur !== undefined && cur !== null && cur > val;
        if (op === 'in') return Array.isArray(val) && val.includes(cur);
        return false;
      });
    });

    if (this.sorts.length > 0) {
      entries.sort(([, a], [, b]) => {
        for (const { field, dir } of this.sorts) {
          const av = getNestedField(a, field);
          const bv = getNestedField(b, field);
          if (av === bv) continue;
          if (av === undefined || av === null) return dir === 'asc' ? 1 : -1;
          if (bv === undefined || bv === null) return dir === 'asc' ? -1 : 1;
          const cmp = av < bv ? -1 : 1;
          return dir === 'asc' ? cmp : -cmp;
        }
        return 0;
      });
    }

    if (typeof this.limitVal === 'number') {
      entries = entries.slice(0, this.limitVal);
    }

    const docs = entries.map(([id, data]) => {
      const ref = new MockDocRef(this.store, `${this.colPath}/${id}`, id, this.injectedErrorPath);
      return new MockDocSnap(id, structuredClone(data), ref);
    });

    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach(cb: (d: MockDocSnap) => void) {
        docs.forEach(cb);
      },
    };
  }
}

class MockCollectionRef extends MockQuery {
  constructor(
    store: Map<string, Map<string, any>>,
    colPath: string,
    injectedErrorPath?: string | null
  ) {
    super(store, colPath, [], [], null, injectedErrorPath);
  }

  doc(id?: string) {
    const cleanId = id || `auto_${crypto.randomUUID().slice(0, 10)}`;
    return new MockDocRef(this.store, `${this.colPath}/${cleanId}`, cleanId, this.injectedErrorPath);
  }

  async add(data: any) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

class MockFirestore {
  public readonly store = new Map<string, Map<string, any>>();
  public injectedErrorPath: string | null = null;

  collection(name: string) {
    return new MockCollectionRef(this.store, name, this.injectedErrorPath);
  }

  getAllDocs(colPath: string): any[] {
    const col = this.store.get(colPath);
    return col ? Array.from(col.values()).map((d) => structuredClone(d)) : [];
  }

  seed(colPath: string, docId: string, data: any) {
    if (!this.store.has(colPath)) this.store.set(colPath, new Map());
    this.store.get(colPath)!.set(docId, { ...structuredClone(data), id: docId });
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const tx = {
      get: (ref: MockDocRef) => ref.get(),
      set: (ref: MockDocRef, data: any, options?: { merge?: boolean }) => ref.set(data, options),
      update: (ref: MockDocRef, data: any) => ref.update(data),
      delete: (ref: MockDocRef) => ref.delete(),
    };
    return fn(tx);
  }

  batch() {
    const ops: Array<() => Promise<void>> = [];
    return {
      set: (ref: MockDocRef, data: any, options?: { merge?: boolean }) => {
        ops.push(() => ref.set(data, options));
      },
      update: (ref: MockDocRef, data: any) => {
        ops.push(() => ref.update(data));
      },
      delete: (ref: MockDocRef) => {
        ops.push(() => ref.delete());
      },
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  }
}

class MockStorage {
  public files = new Map<string, { buffer: Buffer; contentType: string }>();
  file(storagePath: string) {
    return {
      save: async (buffer: Buffer, opts: any) => {
        this.files.set(storagePath, {
          buffer: Buffer.from(buffer),
          contentType: opts?.metadata?.contentType || 'application/octet-stream',
        });
      },
    };
  }
  bucket() {
    return this;
  }
}

async function httpJsonRequest(
  server: http.Server,
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, { method, headers });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

function seedBaseProject(db: MockFirestore, projectId = 'proj_1', orgId = 'org_alpha') {
  if (orgId) {
    db.seed('organizations', orgId, {
      id: orgId,
      name: 'Alpha Org',
      ownerId: 'uid_owner',
      ownerEmail: 'owner@alpha.com',
    });
    db.seed('orgMembers', `uid_owner_${orgId}`, {
      orgId,
      userId: 'uid_owner',
      email: 'owner@alpha.com',
      role: 'owner',
      status: 'active',
    });
    db.seed('orgMembers', `uid_admin_${orgId}`, {
      orgId,
      userId: 'uid_admin',
      email: 'admin@alpha.com',
      role: 'org_admin',
      status: 'active',
    });
    db.seed('orgMembers', `uid_alice_${orgId}`, {
      orgId,
      userId: 'uid_alice',
      email: 'alice@alpha.com',
      role: 'member',
      status: 'active',
    });
    db.seed('orgMembers', `uid_bob_${orgId}`, {
      orgId,
      userId: 'uid_bob',
      email: 'bob@alpha.com',
      role: 'member',
      status: 'active',
    });
    db.seed('orgMembers', `uid_carol_${orgId}`, {
      orgId,
      userId: 'uid_carol',
      email: 'carol@alpha.com',
      role: 'viewer',
      status: 'active',
    });
  }

  db.seed('projects', projectId, {
    id: projectId,
    name: 'Apollo Launch',
    organizationId: orgId,
    ownerId: 'uid_owner',
    ownerEmail: 'owner@alpha.com',
  });
  db.seed('users', 'uid_owner', {
    uid: 'uid_owner',
    email: 'owner@alpha.com',
    displayName: 'Olivia Owner',
    organizationId: orgId,
    disabled: false,
    accountStatus: 'active',
  });
  db.seed('users', 'uid_admin', {
    uid: 'uid_admin',
    email: 'admin@alpha.com',
    displayName: 'Adam Admin',
    organizationId: orgId,
    disabled: false,
    accountStatus: 'active',
  });
  db.seed('users', 'uid_alice', {
    uid: 'uid_alice',
    email: 'alice@alpha.com',
    displayName: 'Alice Assignee',
    organizationId: orgId,
    disabled: false,
    accountStatus: 'active',
  });
  db.seed('users', 'uid_bob', {
    uid: 'uid_bob',
    email: 'bob@alpha.com',
    displayName: 'Bob Prereq',
    organizationId: orgId,
    disabled: false,
    accountStatus: 'active',
  });
  db.seed('users', 'uid_carol', {
    uid: 'uid_carol',
    email: 'carol@alpha.com',
    displayName: 'Carol Spectator',
    organizationId: orgId,
    disabled: false,
    accountStatus: 'active',
  });

  db.seed('projectMembers', `uid_owner_${projectId}`, {
    projectId,
    userId: 'uid_owner',
    email: 'owner@alpha.com',
    role: 'owner',
    status: 'active',
    organizationId: orgId,
  });
  db.seed('projectMembers', `uid_admin_${projectId}`, {
    projectId,
    userId: 'uid_admin',
    email: 'admin@alpha.com',
    role: 'admin',
    status: 'active',
    organizationId: orgId,
  });
  db.seed('projectMembers', `uid_alice_${projectId}`, {
    projectId,
    userId: 'uid_alice',
    email: 'alice@alpha.com',
    role: 'member',
    status: 'active',
    organizationId: orgId,
  });
  db.seed('projectMembers', `uid_bob_${projectId}`, {
    projectId,
    userId: 'uid_bob',
    email: 'bob@alpha.com',
    role: 'member',
    status: 'active',
    organizationId: orgId,
  });
  db.seed('projectMembers', `uid_carol_${projectId}`, {
    projectId,
    userId: 'uid_carol',
    email: 'carol@alpha.com',
    role: 'viewer',
    status: 'active',
    organizationId: orgId,
  });
}

// ---------------------------------------------------------------------------
// Test Runner
// ---------------------------------------------------------------------------

async function runTests() {
  let passed = 0;

  // TEST 1: Pure evaluation has zero side effects + excludes completed/superseded/cancelled + distinguishes revisit vs deferral
  {
    const refDate = '2026-10-20';
    const evalRes = evaluateEscalationIntents({
      projectId: 'proj_1',
      referenceDate: refDate,
      tasks: [
        {
          id: 't_completed',
          projectId: 'proj_1',
          title: 'Done Task',
          status: 'completed',
          dueDate: '2026-10-01',
          assigneeEmail: 'alice@alpha.com',
        },
        {
          id: 't_superseded',
          projectId: 'proj_1',
          title: 'Superseded Commitment',
          status: 'superseded',
          dueDate: '2026-10-01',
          assigneeEmail: 'alice@alpha.com',
        },
        {
          id: 't_cancelled',
          projectId: 'proj_1',
          title: 'Cancelled Commitment',
          status: 'cancelled',
          dueDate: '2026-10-01',
          assigneeEmail: 'alice@alpha.com',
        },
        {
          id: 't_revisited_only',
          projectId: 'proj_1',
          title: 'Ordinary Revisited Task',
          status: 'in_progress',
          dueDate: '2026-10-28',
          assigneeEmail: 'alice@alpha.com',
          revisitedMeetingIds: ['m1', 'm2', 'm3'],
          activityHistory: [
            { action: 'updated', details: 'Discussed in weekly sync', timestamp: '2026-10-10T00:00:00.000Z' },
            { action: 'commented', details: 'Still tracking', timestamp: '2026-10-14T00:00:00.000Z' },
          ],
        },
        {
          id: 't_deferred_pair',
          projectId: 'proj_1',
          title: 'Paired Single Meeting Deferral',
          status: 'pending',
          dueDate: '2026-10-28',
          assigneeEmail: 'alice@alpha.com',
          activityHistory: [
            {
              action: 'continuity_deferred',
              details: 'Deferred in Sync 1',
              timestamp: '2026-10-12T00:00:00.000Z',
              sourceMeetingId: 'rec_1',
              meetingSessionId: 'sess_1',
            },
          ],
        },
        {
          id: 't_deferred_three',
          projectId: 'proj_1',
          title: 'Deferred Twice Distinct Meetings',
          status: 'pending',
          dueDate: '2026-10-28',
          assigneeEmail: 'alice@alpha.com',
          activityHistory: [
            {
              action: 'continuity_deferred',
              details: 'Deferred first time',
              timestamp: '2026-10-12T00:00:00.000Z',
              sourceMeetingId: 'rec_1',
            },
            {
              action: 'continuity_deferred',
              details: 'Deferred second time',
              timestamp: '2026-10-16T00:00:00.000Z',
              sourceMeetingId: 'rec_2',
            },
          ],
        },
      ],
      recordings: [
        { id: 'rec_1', projectId: 'proj_1', meetingSessionId: 'sess_1', title: 'Sync 1' },
        { id: 'rec_2', projectId: 'proj_1', title: 'Sync 2' },
      ],
      meetingSessions: [
        { id: 'sess_1', projectId: 'proj_1', recordingId: 'rec_1', title: 'Sync 1' },
      ],
      continuityResolutions: [
        {
          id: 'cr_pair_1',
          projectId: 'proj_1',
          taskId: 't_deferred_pair',
          outcome: 'deferred',
          recordingId: 'rec_1',
          meetingSessionId: 'sess_1',
          resolvedAt: '2026-10-12T00:00:00.000Z',
        },
      ],
    });

    assert.equal(evalRes.intents.some((i) => i.taskId === 't_completed'), false, 'Completed task must never escalate');
    assert.equal(evalRes.intents.some((i) => i.taskId === 't_superseded'), false, 'Superseded task must never escalate');
    assert.equal(evalRes.intents.some((i) => i.taskId === 't_cancelled'), false, 'Cancelled task must never escalate');
    assert.equal(
      evalRes.intents.some((i) => i.taskId === 't_revisited_only' && i.triggerCategory === 'deferral_escalation'),
      false,
      'Ordinary revisit must NOT trigger deferral_escalation'
    );
    assert.equal(
      evalRes.intents.some((i) => i.taskId === 't_deferred_pair' && i.triggerCategory === 'deferral_escalation'),
      false,
      'Single paired recording/meetingSession deferral must not double-count as repeated deferral'
    );
    assert.equal(
      evalRes.intents.some((i) => i.taskId === 't_deferred_three' && i.triggerCategory === 'deferral_escalation'),
      true,
      'Explicit deferral history >= 2 must trigger deferral_escalation'
    );
    passed++;
    console.log('✓ Test 1: Pure evaluation exclusions & deferral vs ordinary revisit distinction');
  }

  // TEST 2: Role-aware routing precision + blocker dual routing + no unrelated broadcast + unassigned owner/admin only
  {
    const db = new MockFirestore();
    seedBaseProject(db);

    const tasks = [
      // Tier 1 overdue (3 days overdue): should notify ONLY assignee alice@alpha.com
      {
        id: 't_overdue_1',
        projectId: 'proj_1',
        title: 'API Spec Review',
        status: 'pending',
        dueDate: '2026-10-17',
        assigneeEmail: 'alice@alpha.com',
        createdAt: '2026-10-10T00:00:00.000Z',
      },
      // Unassigned active commitment (5 days old -> tier 2 elevated): notify owner & admin ONLY, not members/viewers
      {
        id: 't_unassigned_1',
        projectId: 'proj_1',
        title: 'Assign Launch Lead',
        status: 'pending',
        createdAt: '2026-10-14T00:00:00.000Z',
      },
      // Blocked dependency: prereq owned by Bob, blocked downstream owned by Alice
      {
        id: 't_prereq',
        projectId: 'proj_1',
        title: 'Auth Schema Freeze',
        status: 'pending',
        dueDate: '2026-10-18',
        assigneeEmail: 'bob@alpha.com',
        createdAt: '2026-10-08T00:00:00.000Z',
      },
      {
        id: 't_downstream',
        projectId: 'proj_1',
        title: 'Client SDK Release',
        status: 'pending',
        dueDate: '2026-10-22',
        assigneeEmail: 'alice@alpha.com',
        prerequisiteTaskIds: ['t_prereq'],
        createdAt: '2026-10-12T00:00:00.000Z',
      },
    ];

    const res1 = await processProjectNotificationEscalations(db, {
      projectId: 'proj_1',
      organizationId: 'org_alpha',
      tasks,
      exceptions: [],
      referenceDate: '2026-10-20',
    });

    assert.ok(res1.queuedCount >= 5);
    const notifs = db.getAllDocs(TASK_NOTIFICATIONS_COLLECTION) as TaskNotificationRecord[];

    const overdue1Notifs = notifs.filter((n) => n.taskId === 't_overdue_1' && n.routingRole === 'assignee');
    assert.equal(overdue1Notifs.length, 1);
    assert.equal(overdue1Notifs[0].recipientEmail, 'alice@alpha.com');
    assert.equal(
      notifs.some((n) => n.taskId === 't_overdue_1' && n.recipientEmail === 'carol@alpha.com'),
      false,
      'Viewer carol must never receive task escalation broadcast'
    );

    const unassignedNotifs = notifs.filter((n) => n.taskId === 't_unassigned_1');
    const unassignedEmails = new Set(unassignedNotifs.map((n) => n.recipientEmail));
    assert.equal(unassignedEmails.has('owner@alpha.com'), true);
    assert.equal(unassignedEmails.has('admin@alpha.com'), true);
    assert.equal(unassignedEmails.has('alice@alpha.com'), false, 'Regular member must not receive unassigned commitment alert');
    assert.equal(unassignedEmails.has('carol@alpha.com'), false);

    const blockerNotifs = notifs.filter((n) => n.taskId === 't_downstream' && n.routingRole !== undefined);
    const blockerRoles = new Set(blockerNotifs.map((n) => `${n.routingRole}:${n.recipientEmail}`));
    assert.equal(blockerRoles.has('prerequisite_owner:bob@alpha.com'), true);
    assert.equal(blockerRoles.has('downstream_assignee:alice@alpha.com'), true);

    // Re-run with unchanged evidence -> zero duplicates, all reused
    const countBeforeRerun = notifs.length;
    const res2 = await processProjectNotificationEscalations(db, {
      projectId: 'proj_1',
      organizationId: 'org_alpha',
      tasks,
      exceptions: [],
      referenceDate: '2026-10-20',
    });
    assert.equal(res2.queuedCount, 0, 'Zero new notifications when unchanged');
    assert.ok(res2.reusedCount >= 5);
    assert.equal(db.getAllDocs(TASK_NOTIFICATIONS_COLLECTION).length, countBeforeRerun);

    // Escalation tier upgrade: advance clock to 2026-10-25 (8 days overdue -> tier_2_elevated)
    const res3 = await processProjectNotificationEscalations(db, {
      projectId: 'proj_1',
      organizationId: 'org_alpha',
      tasks: [tasks[0]],
      exceptions: [],
      referenceDate: '2026-10-25',
    });
    assert.ok(res3.queuedCount >= 1);
    const upgradedNotif = (db.getAllDocs(TASK_NOTIFICATIONS_COLLECTION) as TaskNotificationRecord[]).find(
      (n) => n.taskId === 't_overdue_1' && n.escalationTier === 'tier_2_elevated'
    );
    assert.ok(upgradedNotif, 'New notification must be created on genuine tier upgrade');
    assert.ok(
      Array.isArray(upgradedNotif!.escalationHistory) &&
        upgradedNotif!.escalationHistory.some((h) => h.tier === 'tier_1_reminder'),
      'Escalation history must retain prior tier_1_reminder record'
    );

    passed++;
    console.log('✓ Test 2: Role routing, deduplication on unchanged evidence, and tier-upgrade escalation history');
  }

  // TEST 3: Missing recipient, disabled/revoked/cross-tenant users, and opt-out suppression
  {
    const db = new MockFirestore();
    db.seed('projects', 'proj_no_owner', {
      id: 'proj_no_owner',
      name: 'Orphan Project',
      organizationId: 'org_alpha',
    });

    const missingOut = await processProjectNotificationEscalations(db, {
      projectId: 'proj_no_owner',
      organizationId: 'org_alpha',
      tasks: [
        {
          id: 't_orphan',
          projectId: 'proj_no_owner',
          title: 'Unassigned Without Owner',
          status: 'pending',
          createdAt: '2026-10-10T00:00:00.000Z',
        },
      ],
      referenceDate: '2026-10-20',
    });
    assert.equal(missingOut.noEligibleRecipientCount, 1);
    assert.equal(missingOut.outcomes[0].outcome, 'no_eligible_recipient');

    // Now test disabled account, closed account, cross-tenant, revoked member, and preference suppression
    const db2 = new MockFirestore();
    db2.seed('projects', 'proj_sec', {
      id: 'proj_sec',
      name: 'Security Checks',
      organizationId: 'org_alpha',
      ownerEmail: 'disabled_owner@alpha.com',
    });
    db2.seed('users', 'u_dis', {
      uid: 'u_dis',
      email: 'disabled_owner@alpha.com',
      organizationId: 'org_alpha',
      disabled: true,
    });
    db2.seed('users', 'u_cross', {
      uid: 'u_cross',
      email: 'intruder@beta.com',
      organizationId: 'org_beta',
      disabled: false,
    });
    db2.seed('users', 'u_muted', {
      uid: 'u_muted',
      email: 'muted@alpha.com',
      organizationId: 'org_alpha',
      disabled: false,
      notificationPreferences: { escalationsEnabled: false },
    });
    db2.seed('projectMembers', 'u_muted_proj_sec', {
      projectId: 'proj_sec',
      userId: 'u_muted',
      email: 'muted@alpha.com',
      role: 'member',
      status: 'active',
      organizationId: 'org_alpha',
    });
    db2.seed('projectMembers', 'u_revoked_proj_sec', {
      projectId: 'proj_sec',
      userId: 'u_revoked',
      email: 'revoked@alpha.com',
      role: 'member',
      status: 'revoked',
      organizationId: 'org_alpha',
    });

    const elDisabled = await verifyRecipientEligibility(db2, {
      recipientEmail: 'disabled_owner@alpha.com',
      projectId: 'proj_sec',
      organizationId: 'org_alpha',
    });
    assert.equal(elDisabled.isEligible, false, 'Disabled project owner must still be rejected');

    const elCross = await verifyRecipientEligibility(db2, {
      recipientEmail: 'intruder@beta.com',
      projectId: 'proj_sec',
      organizationId: 'org_alpha',
    });
    assert.equal(elCross.isEligible, false, 'Cross-tenant user must be rejected');

    const elRevoked = await verifyRecipientEligibility(db2, {
      recipientEmail: 'revoked@alpha.com',
      projectId: 'proj_sec',
      organizationId: 'org_alpha',
    });
    assert.equal(elRevoked.isEligible, false, 'Revoked member must be rejected');

    const secSummary = await processProjectNotificationEscalations(db2, {
      projectId: 'proj_sec',
      organizationId: 'org_alpha',
      tasks: [
        {
          id: 't_muted',
          projectId: 'proj_sec',
          title: 'Opted-Out Escalation Task',
          status: 'pending',
          dueDate: '2026-10-15',
          assigneeEmail: 'muted@alpha.com',
        },
        {
          id: 't_revoked',
          projectId: 'proj_sec',
          title: 'Revoked Owner Task',
          status: 'pending',
          dueDate: '2026-10-15',
          assigneeEmail: 'revoked@alpha.com',
        },
      ],
      referenceDate: '2026-10-20',
    });
    assert.ok(secSummary.suppressedCount >= 1, 'Muted preference must result in suppressed outcome');
    assert.ok(secSummary.permanentlyFailedCount >= 1, 'Revoked member must result in permanently_failed outcome');

    // Run dispatch batch in live mode -> suppressed record MUST NOT trigger emailSenderOverride!
    let emailsAttempted = 0;
    const batchRes = await processNotificationDispatchBatch(db2, {
      forceLiveDispatch: true,
      emailSenderOverride: async () => {
        emailsAttempted++;
        return { success: true, id: 'msg_1' };
      },
    });
    assert.equal(emailsAttempted, 0, 'Suppressed notifications must never be dispatched');
    assert.equal(batchRes.sent, 0);

    passed++;
    console.log('✓ Test 3: Missing recipient, disabled/cross-tenant/revoked rejection, and opt-out suppression');
  }

  // TEST 4: Lease fencing concurrency, ambiguous_delivery quarantine, & batch outcome distinction
  {
    const db = new MockFirestore();
    seedBaseProject(db);

    await processProjectNotificationEscalations(db, {
      projectId: 'proj_1',
      organizationId: 'org_alpha',
      tasks: [
        {
          id: 't_fence',
          projectId: 'proj_1',
          title: 'Fenced Escalation',
          status: 'pending',
          dueDate: '2026-10-17',
          assigneeEmail: 'alice@alpha.com',
        },
      ],
      referenceDate: '2026-10-20',
    });

    const notifs = db.getAllDocs(TASK_NOTIFICATIONS_COLLECTION) as TaskNotificationRecord[];
    assert.equal(notifs.length, 1);
    const notifId = notifs[0].id;

    // Concurrent claims
    const c1 = await claimTaskNotification(db, notifId, 'worker_A', 60_000);
    const c2 = await claimTaskNotification(db, notifId, 'worker_B', 60_000);
    assert.equal(c1.claimed, true);
    assert.equal(c2.claimed, false, 'Concurrent second worker must be blocked by active lease');

    // Stale worker B cannot dispatch with old/wrong workerId
    const staleDispatch = await dispatchTaskNotification(db, notifId, 'worker_B', {
      emailSenderOverride: async () => ({ success: true, id: 'unexpected' }),
    });
    assert.equal(staleDispatch.success, false);

    // Seed an ambiguous_delivery record -> dispatch must quarantine and refuse resend
    const ambigId = 'notif_ambig_test';
    db.seed(TASK_NOTIFICATIONS_COLLECTION, ambigId, {
      ...notifs[0],
      id: ambigId,
      dedupKey: 'ambig_key_1',
      status: 'ambiguous_delivery',
      attempts: 1,
    });
    let ambigSent = 0;
    const ambigDispatch = await dispatchTaskNotification(db, ambigId, 'worker_A', {
      emailSenderOverride: async () => {
        ambigSent++;
        return { success: true, id: 'bad' };
      },
    });
    assert.equal(ambigSent, 0);
    assert.equal(ambigDispatch.success, false);

    // Valid worker A dispatches t_fence notification cleanly
    const liveDispatch = await dispatchTaskNotification(db, notifId, 'worker_A', {
      emailSenderOverride: async () => ({ success: true, id: 'provider_msg_123' }),
    });
    assert.equal(liveDispatch.success, true);
    const liveDoc = (await db.collection(TASK_NOTIFICATIONS_COLLECTION).doc(notifId).get()).data();
    assert.equal(liveDoc.status, 'sent');

    passed++;
    console.log('✓ Test 4: Concurrent claim lease fencing, ambiguous_delivery quarantine, and live send');
  }

  // TEST 5: HTTP Route Authorization & PII Masking (GET /api/projects/:projectId/notifications/outcomes)
  {
    const db = new MockFirestore();
    seedBaseProject(db, 'proj_http', 'org_alpha');
    db.seed('projects/proj_http/notificationOutcomes', 'out_1', {
      id: 'out_1',
      projectId: 'proj_http',
      organizationId: 'org_alpha',
      taskId: 't_1',
      taskTitle: 'Masked Outcome Task',
      notificationType: 'risk_escalation',
      routingRole: 'assignee',
      escalationTier: 'tier_1_reminder',
      reason: 'Overdue by 3 days',
      recipientMasked: 'a***@alpha.com',
      outcome: 'queued',
      sourceSignalIds: ['sig_1'],
      sourceRiskIds: ['risk_1'],
      evaluatedAt: '2026-10-20T09:00:00.000Z',
      referenceDate: '2026-10-20',
    });

    const app = express();
    app.use(express.json());
    const testAuth = (req: any, res: any, next: any) => {
      const uid = req.headers['x-test-uid'];
      if (!uid) return res.status(401).json({ error: 'Unauthorized' });
      req.user = {
        uid: String(uid),
        email: String(req.headers['x-test-email'] || ''),
        organizationId: String(req.headers['x-test-org'] || 'org_alpha'),
      };
      next();
    };
    registerNotificationEscalationRoutes(app, db, testAuth);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const unauth = await httpJsonRequest(server, 'GET', '/api/projects/proj_http/notifications/outcomes');
      assert.equal(unauth.status, 401);

      const outsider = await httpJsonRequest(server, 'GET', '/api/projects/proj_http/notifications/outcomes', {
        'x-test-uid': 'uid_outsider',
        'x-test-email': 'outsider@beta.com',
        'x-test-org': 'org_beta',
      });
      assert.equal(outsider.status, 403);

      const memberOk = await httpJsonRequest(server, 'GET', '/api/projects/proj_http/notifications/outcomes', {
        'x-test-uid': 'uid_alice',
        'x-test-email': 'alice@alpha.com',
        'x-test-org': 'org_alpha',
      });
      assert.equal(memberOk.status, 200);
      assert.equal(memberOk.body.count, 1);
      assert.equal(memberOk.body.outcomes[0].recipientMasked, 'a***@alpha.com');
      assert.equal(JSON.stringify(memberOk.body).includes('alice@alpha.com'), false, 'Raw email must never be leaked');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    passed++;
    console.log('✓ Test 5: HTTP outcome endpoint authorization, tenant isolation, and PII masking');
  }

  // TEST 6: Recurring Management Review Integration (Metrics, Agenda, Recommendations, Risk Delta, Draft Safety, XLSX/PPTX, Explicit Errors)
  {
    const db = new MockFirestore();
    const storage = new MockStorage();
    seedBaseProject(db, 'proj_rev', 'org_alpha');

    // Seed tasks with completed, superseded, cancelled, overdue, and blocked tasks
    const revTasks = [
      {
        id: 'rt_done',
        projectId: 'proj_rev',
        title: 'Completed Milestone',
        status: 'completed',
        priority: 'medium',
        assigneeEmail: 'alice@alpha.com',
      },
      {
        id: 'rt_superseded',
        projectId: 'proj_rev',
        title: 'Superseded Commitment',
        status: 'completed',
        resolution: { outcome: 'superseded' },
        priority: 'medium',
        dueDate: '2026-10-05',
      },
      {
        id: 'rt_cancelled',
        projectId: 'proj_rev',
        title: 'Cancelled Commitment',
        status: 'completed',
        resolution: { outcome: 'cancelled' },
        priority: 'low',
        dueDate: '2026-10-05',
      },
      {
        id: 'rt_overdue',
        projectId: 'proj_rev',
        title: 'Overdue Security Audit',
        status: 'in_progress',
        priority: 'urgent',
        dueDate: '2026-10-12',
        assigneeEmail: 'bob@alpha.com',
        deadlineChangeCount: 2,
      },
    ];
    for (const t of revTasks) {
      db.seed('tasks', t.id, t);
      db.seed('projectTasks', t.id, t);
    }

    // Seed recommendations: 1 pending, 1 approved (not yet applied!)
    db.seed('projects/proj_rev/followUpRecommendations', 'rec_pend', {
      id: 'rec_pend',
      projectId: 'proj_rev',
      organizationId: 'org_alpha',
      dedupKey: 'dk_pend',
      recommendationType: 'overdue_follow_up',
      status: 'pending',
      priority: 'high',
      priorityScore: 85,
      title: 'Follow up on Overdue Security Audit',
      rationale: 'Overdue with 2 deadline shifts',
      sourceTaskId: 'rt_overdue',
      supportedApplyActions: ['create_follow_up_draft'],
      version: 1,
      createdAt: '2026-10-18T00:00:00.000Z',
      updatedAt: '2026-10-18T00:00:00.000Z',
    });
    db.seed('projects/proj_rev/followUpRecommendations', 'rec_app', {
      id: 'rec_app',
      projectId: 'proj_rev',
      organizationId: 'org_alpha',
      dedupKey: 'dk_app',
      recommendationType: 'deadline_slippage_review',
      status: 'approved',
      priority: 'urgent',
      priorityScore: 95,
      title: 'Approved Deadline Reset Review (Not Yet Applied)',
      rationale: 'Approved by owner, awaiting apply execution',
      sourceTaskId: 'rt_overdue',
      supportedApplyActions: ['update_task_due_date'],
      appliedAt: null,
      version: 2,
      createdAt: '2026-10-18T00:00:00.000Z',
      updatedAt: '2026-10-19T00:00:00.000Z',
    });

    // Seed prior succeeded occurrence with one resolved risk + one continuing risk
    db.seed('recurringScheduleOccurrences', 'occ_prev_1', {
      id: 'occ_prev_1',
      scheduleId: 'sched_mgmt_1',
      projectId: 'proj_rev',
      organizationId: 'org_alpha',
      scheduledFor: '2026-10-13T09:00:00.000Z',
      status: 'succeeded',
      completedAt: '2026-10-13T09:02:00.000Z',
      evaluatedRiskIds: ['risk_resolved_legacy'],
      artifacts: [],
      retryCount: 0,
      claimedAt: '2026-10-13T09:00:00.000Z',
      createdAt: '2026-10-13T09:00:00.000Z',
      updatedAt: '2026-10-13T09:02:00.000Z',
    });

    const firstDueIso = '2026-10-20T09:00:00.000Z';
    db.seed('recurringSchedules', 'sched_mgmt_1', {
      id: 'sched_mgmt_1',
      projectId: 'proj_rev',
      organizationId: 'org_alpha',
      title: 'Weekly Executive Execution Review',
      reportType: 'management_review',
      formats: ['xlsx', 'pptx'],
      active: true,
      schedule: { frequency: 'weekly', dayOfWeek: 2, timeOfDay: '09:00', timeZone: 'UTC', anchorDate: '2026-10-20' },
      coverage: { scope: 'all_time' },
      delivery: { mode: 'artifact_only', recipients: ['owner@alpha.com'] },
      meetingAutomation: {
        enabled: true,
        draftOnly: true,
        meetingTitleTemplate: 'Weekly Review: {projectName}',
        meetingDurationMinutes: 30,
      },
      nextRunAt: firstDueIso,
      createdBy: { uid: 'uid_owner', email: 'owner@alpha.com', name: 'Olivia Owner' },
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });

    // Run 1: creates artifacts + draft meeting
    const run1 = await processDueRecurringSchedules(db, storage, {
      workerId: 'worker_rev_1',
      nowMs: Date.parse('2026-10-20T09:01:00.000Z'),
    });
    assert.equal(run1.completedCount, 1);
    assert.equal(run1.failedCount, 0);

    // Verify XLSX & PPTX outputs generated & valid ZIP archives
    assert.equal(storage.files.size, 2);
    for (const [, file] of storage.files) {
      assert.equal(file.buffer.subarray(0, 4).toString('binary'), 'PK\x03\x04', 'Report artifact must be valid XLSX/PPTX zip');
    }

    // Verify canonical metric alignment & risk diff & recommendations in direct buildManagementReviewData call
    const directMetrics = computeExecutionMetrics(revTasks);
    assert.equal(directMetrics.supersededOrCancelledTasks, 2);
    assert.equal(directMetrics.completedTasks, 1);

    // Verify draft meeting created strictly as draft & includes pending + approved-unapplied recs & structured agenda
    const followUps1 = db.getAllDocs('followUpMeetings');
    assert.equal(followUps1.length, 1);
    const draft1 = followUps1[0];
    assert.equal(draft1.status, 'draft');
    assert.equal(draft1.provider, 'none');
    assert.equal(draft1.confirmedAt, null);
    assert.ok(draft1.structuredAgenda.items.length >= 1);
    assert.ok(draft1.generatedAgenda.includes('Overdue Security Audit'));
    assert.ok(JSON.stringify(draft1.structuredAgenda).includes('Follow up on Overdue Security Audit'));

    // Verify zero auto-mutations to tasks or recommendation approvals
    const rtOverdueAfter = (await db.collection('tasks').doc('rt_overdue').get()).data();
    assert.equal(rtOverdueAfter.assigneeEmail, 'bob@alpha.com');
    assert.equal(rtOverdueAfter.dueDate, '2026-10-12');
    const recAppAfter = (await db.collection('projects/proj_rev/followUpRecommendations').doc('rec_app').get()).data();
    assert.equal(recAppAfter.status, 'approved');
    assert.equal(recAppAfter.appliedAt, null);

    // Add user-authored notes + manual item onto draft, then trigger 2nd occurrence
    await db.collection('followUpMeetings').doc(draft1.id).update({
      userAuthoredAgenda: 'Founder Notes: Keep client launch on Nov 1.',
      structuredAgenda: {
        ...draft1.structuredAgenda,
        manualItems: [
          {
            id: 'manual_1',
            title: 'Confirm Q4 Compliance Sign-off',
            notes: 'Added by PM',
            expectedOutcome: 'decision',
            createdAt: '2026-10-21T00:00:00.000Z',
          },
        ],
      },
    });
    const nextSched = (await db.collection('recurringSchedules').doc('sched_mgmt_1').get()).data();
    const run2Due = nextSched.nextRunAt;
    const run2 = await processDueRecurringSchedules(db, storage, {
      workerId: 'worker_rev_2',
      nowMs: Date.parse(run2Due) + 60_000,
    });
    assert.equal(run2.completedCount, 1);

    // Still only 1 draft meeting (refreshed idempotently without duplication) AND user-authored content preserved!
    const followUps2 = db.getAllDocs('followUpMeetings');
    assert.equal(followUps2.length, 1, 'Must refresh draft in-place without duplicating draft meetings');
    assert.equal(followUps2[0].status, 'draft');
    assert.equal(followUps2[0].userAuthoredAgenda, 'Founder Notes: Keep client launch on Nov 1.');
    assert.equal(followUps2[0].structuredAgenda.manualItems.length, 1);
    assert.equal(followUps2[0].structuredAgenda.manualItems[0].title, 'Confirm Q4 Compliance Sign-off');

    // Direct report export check on updated management review data (including risk delta)
    const reviewData = buildManagementReviewData(
      { tasks: revTasks, decisions: [], meetings: [], milestones: [], risks: [], exceptions: [], activities: [] },
      'Apollo Launch',
      'proj_rev',
      { startDate: '2026-10-13', endDate: '2026-10-20' },
      new Date('2026-10-20T09:00:00.000Z'),
      {
        structuredAgenda: followUps2[0].structuredAgenda,
        pendingRecommendations: [recAppAfter],
        approvedUnappliedRecommendations: [recAppAfter],
        executionSignalsSummary: { totalSignals: 2 } as any,
        riskDiffSummary: {
          previousOccurrenceId: 'occ_prev_1',
          previousCompletedAt: '2026-10-13T09:02:00.000Z',
          newRiskIds: ['risk_new_1'],
          continuingRiskIds: [],
          resolvedRiskIds: ['risk_resolved_legacy'],
        },
        limitations: [],
      }
    );
    assert.equal(reviewData.riskDiffSummary?.resolvedRiskIds.length, 1);
    const xlsxBuf = await generateManagementReviewExcel(reviewData);
    const pptxBuf = await generateManagementReviewPowerPoint(reviewData);
    assert.equal(xlsxBuf.subarray(0, 4).toString('binary'), 'PK\x03\x04');
    assert.equal(pptxBuf.subarray(0, 4).toString('binary'), 'PK\x03\x04');

    // Now mark that meeting as CONFIRMED ('scheduled') -> next occurrence must NEVER overwrite confirmed meeting!
    await db.collection('followUpMeetings').doc(followUps2[0].id).update({
      status: 'scheduled',
      confirmedAt: '2026-10-22T10:00:00.000Z',
      provider: 'google_calendar',
      externalEventId: 'gcal_evt_999',
      generatedAgenda: 'CONFIRMED FINAL AGENDA DO NOT OVERWRITE',
    });
    const nextSched3 = (await db.collection('recurringSchedules').doc('sched_mgmt_1').get()).data();
    const run3 = await processDueRecurringSchedules(db, storage, {
      workerId: 'worker_rev_3',
      nowMs: Date.parse(nextSched3.nextRunAt) + 60_000,
    });
    assert.equal(run3.completedCount, 1);
    const followUps3 = db.getAllDocs('followUpMeetings');
    assert.equal(followUps3.length, 1);
    assert.equal(followUps3[0].status, 'scheduled');
    assert.equal(followUps3[0].externalEventId, 'gcal_evt_999');
    assert.equal(
      followUps3[0].generatedAgenda,
      'CONFIRMED FINAL AGENDA DO NOT OVERWRITE',
      'Confirmed/scheduled follow-up meeting must never be overwritten by recurring automation'
    );

    // Failure visibility check: inject read failure on followUpRecommendations -> occurrence MUST fail explicitly!
    const nextSched4 = (await db.collection('recurringSchedules').doc('sched_mgmt_1').get()).data();
    db.injectedErrorPath = 'followUpRecommendations';
    const failRun = await processDueRecurringSchedules(db, storage, {
      workerId: 'worker_rev_err',
      nowMs: Date.parse(nextSched4.nextRunAt) + 60_000,
    });
    db.injectedErrorPath = null;
    assert.equal(failRun.failedCount, 1, 'Source fetch error must fail occurrence explicitly, never succeed with degraded silent data');
    const errOccId = getOccurrenceId('sched_mgmt_1', nextSched4.nextRunAt);
    const errOcc = (await db.collection('recurringScheduleOccurrences').doc(errOccId).get()).data();
    assert.equal(errOcc.status, 'failed');
    assert.ok(String(errOcc.error || errOcc.lastError || '').includes('Injected read failure'));

    passed++;
    console.log('✓ Test 6: Recurring management review integration, risk diff, XLSX/PPTX, draft preservation, confirmed protection, and explicit failure visibility');
  }

  console.log(`\nALL STEP 3.3F TESTS PASSED (${passed}/${passed} suites)`);
}

runTests().catch((err) => {
  console.error('STEP 3.3F TEST FAILURE:', err);
  process.exit(1);
});
