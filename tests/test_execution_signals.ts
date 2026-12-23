/**
 * Test Suite: Step 3.3B — Factual Execution Signals & Metric Consistency
 *
 * Covers:
 * 1. Deterministic factual signals in lib/executionSignals.ts (all 8 signal types).
 * 2. Authoritative top-level `tasks` overdue alert scanning & terminal continuity exclusion.
 * 3. Task notification service exclusion of superseded/cancelled tasks & deduplication.
 * 4. Cross-layer metric parity across:
 *    - lib/executionMetrics.ts (computeExecutionMetrics & computeLocalExecutionTrackerMetrics)
 *    - services/reportService.ts (collectProjectReportData)
 *    - lib/recurringScheduleWorker.ts (buildManagementReviewData)
 *    - Executive summary canonical denominator alignment
 */

import { strict as assert } from 'assert';
import {
  evaluateFactualExecutionSignals,
  type ExecutionSignalReport
} from '../lib/executionSignals.ts';
import {
  computeExecutionMetrics,
  computeLocalExecutionTrackerMetrics
} from '../lib/executionMetrics.ts';
import {
  scanAndCreateOverdueNotifications,
  createOverdueNotificationAtomic,
  evaluateTaskOverdueEligibility
} from '../lib/overdueTaskAlertService.ts';
import {
  generateTaskNotificationsForProject
} from '../lib/taskNotificationService.ts';
import {
  collectProjectReportData
} from '../services/reportService.ts';
import {
  buildManagementReviewData
} from '../lib/recurringScheduleWorker.ts';

// ============================================================================
// Minimal In-Memory Firestore Mock Supporting Top-Level + Subcollection Queries
// ============================================================================

class MockDocSnapshot {
  constructor(public id: string, private _data: any, public ref: any) {}
  get exists(): boolean { return this._data !== undefined && this._data !== null; }
  data(): any { return this._data ? JSON.parse(JSON.stringify(this._data)) : undefined; }
}

class MockQuerySnapshot {
  constructor(public docs: MockDocSnapshot[]) {}
  get empty(): boolean { return this.docs.length === 0; }
  get size(): number { return this.docs.length; }
}

class MockQuery {
  constructor(
    private db: MockFirestore,
    private collName: string,
    private parentPath: string | null,
    private filters: Array<{ field: string; op: string; val: any }> = [],
    private limitVal?: number,
    private startAfterDoc?: any
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collName, this.parentPath, [...this.filters, { field, op, val }], this.limitVal, this.startAfterDoc);
  }

  orderBy(_field: string) {
    return this;
  }

  limit(n: number) {
    return new MockQuery(this.db, this.collName, this.parentPath, this.filters, n, this.startAfterDoc);
  }

  startAfter(docOrId: any) {
    return new MockQuery(this.db, this.collName, this.parentPath, this.filters, this.limitVal, docOrId);
  }

  async get(): Promise<MockQuerySnapshot> {
    const prefix = this.parentPath ? `${this.parentPath}/${this.collName}/` : `${this.collName}/`;
    let docs: MockDocSnapshot[] = [];

    for (const [key, val] of this.db.store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const remainder = key.slice(prefix.length);
      if (remainder.includes('/')) continue;

      let matches = true;
      for (const f of this.filters) {
        const actual = val ? val[f.field] : undefined;
        if (f.op === '==' && actual !== f.val) { matches = false; break; }
        if (f.op === 'in' && Array.isArray(f.val) && !f.val.includes(actual)) { matches = false; break; }
        if (f.op === 'array-contains' && (!Array.isArray(actual) || !actual.includes(f.val))) { matches = false; break; }
      }

      if (matches) {
        const ref = this.db.makeRef(key, remainder, this.collName, this.parentPath);
        docs.push(new MockDocSnapshot(remainder, val, ref));
      }
    }

    docs.sort((a, b) => a.id.localeCompare(b.id));

    if (this.startAfterDoc) {
      const afterId = typeof this.startAfterDoc === 'string' ? this.startAfterDoc : this.startAfterDoc.id;
      const idx = docs.findIndex(d => d.id === afterId);
      if (idx !== -1) {
        docs = docs.slice(idx + 1);
      }
    }

    if (this.limitVal !== undefined) {
      docs = docs.slice(0, this.limitVal);
    }

    return new MockQuerySnapshot(docs);
  }
}

class MockCollectionGroupQuery {
  constructor(private db: MockFirestore, private groupName: string, private limitVal?: number, private startAfterDoc?: any) {}

  limit(n: number) { return new MockCollectionGroupQuery(this.db, this.groupName, n, this.startAfterDoc); }
  startAfter(doc: any) { return new MockCollectionGroupQuery(this.db, this.groupName, this.limitVal, doc); }

  async get(): Promise<MockQuerySnapshot> {
    let docs: MockDocSnapshot[] = [];
    const marker = `/${this.groupName}/`;
    for (const [key, val] of this.db.store.entries()) {
      if (key.includes(marker)) {
        const parts = key.split(marker);
        const docId = parts[1];
        if (!docId.includes('/')) {
          const parentPath = parts[0];
          const ref = this.db.makeRef(key, docId, this.groupName, parentPath);
          docs.push(new MockDocSnapshot(docId, val, ref));
        }
      }
    }
    docs.sort((a, b) => a.id.localeCompare(b.id));
    if (this.startAfterDoc) {
      const idx = docs.findIndex(d => d.id === this.startAfterDoc.id);
      if (idx !== -1) docs = docs.slice(idx + 1);
    }
    if (this.limitVal !== undefined) docs = docs.slice(0, this.limitVal);
    return new MockQuerySnapshot(docs);
  }
}

class MockCollectionReference {
  constructor(private db: MockFirestore, private collName: string, private parentPath: string | null = null) {}

  doc(id?: string) {
    const docId = id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const fullPath = this.parentPath ? `${this.parentPath}/${this.collName}/${docId}` : `${this.collName}/${docId}`;
    return this.db.makeRef(fullPath, docId, this.collName, this.parentPath);
  }

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collName, this.parentPath, [{ field, op, val }]);
  }

  orderBy(_field: string) {
    return new MockQuery(this.db, this.collName, this.parentPath);
  }

  limit(n: number) {
    return new MockQuery(this.db, this.collName, this.parentPath, [], n);
  }

  async get() {
    return new MockQuery(this.db, this.collName, this.parentPath).get();
  }
}

class MockFirestore {
  public store = new Map<string, any>();

  makeRef(fullPath: string, id: string, collName: string, parentPath: string | null) {
    const parentId = parentPath ? parentPath.split('/').pop() : null;
    const db = this;
    return {
      id,
      path: fullPath,
      parent: {
        id: collName,
        parent: parentId ? { id: parentId, path: parentPath } : null
      },
      get: async () => new MockDocSnapshot(id, db.store.get(fullPath), db.makeRef(fullPath, id, collName, parentPath)),
      set: async (data: any, options?: { merge?: boolean }) => {
        if (options?.merge) {
          const ex = db.store.get(fullPath) || {};
          db.store.set(fullPath, { ...ex, ...data });
        } else {
          db.store.set(fullPath, { ...data });
        }
      },
      collection: (sub: string) => new MockCollectionReference(db, sub, fullPath)
    };
  }

  collection(name: string) {
    return new MockCollectionReference(this, name, null);
  }

  collectionGroup(name: string) {
    return new MockCollectionGroupQuery(this, name);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const staged = new Map<string, any>();
    const tx = {
      get: async (ref: any) => {
        const data = staged.has(ref.path) ? staged.get(ref.path) : this.store.get(ref.path);
        return new MockDocSnapshot(ref.id, data, ref);
      },
      set: (ref: any, data: any, options?: { merge?: boolean }) => {
        if (options?.merge) {
          const base = staged.has(ref.path) ? staged.get(ref.path) : (this.store.get(ref.path) || {});
          staged.set(ref.path, { ...base, ...data });
        } else {
          staged.set(ref.path, { ...data });
        }
      },
      update: (ref: any, data: any) => {
        const base = staged.has(ref.path) ? staged.get(ref.path) : (this.store.get(ref.path) || {});
        staged.set(ref.path, { ...base, ...data });
      }
    };
    const res = await fn(tx);
    for (const [k, v] of staged.entries()) {
      this.store.set(k, v);
    }
    return res;
  }
}

// ============================================================================
// Execution
// ============================================================================

async function runTests() {
  console.log("================================================================================");
  console.log("Running Step 3.3B — Factual Execution Signals & Metric Consistency Test Suite");
  console.log("================================================================================\n");

  const projectId = "proj_exec_signals";
  const refDate = "2026-11-11"; // Deterministic reference UTC calendar date

  // --------------------------------------------------------------------------
  // Suite 1: lib/executionSignals.ts Pure Factual Signal Tests
  // --------------------------------------------------------------------------
  console.log("Suite 1: Factual Execution Signal Aggregator (lib/executionSignals.ts)");

  // 1.1 Overdue task detection & daysOverdue
  {
    const report = evaluateFactualExecutionSignals({
      projectId,
      tasks: [
        {
          id: "t_overdue_4d",
          projectId,
          title: "Overdue API Migration",
          status: "in_progress",
          dueDate: "2026-11-07",
          assigneeEmail: "eng@example.com",
          sourceRecordingId: "rec_1",
          sourceMeetingSessionId: "sess_1"
        },
        {
          id: "t_completed_past",
          projectId,
          title: "Completed Past Task",
          status: "completed",
          dueDate: "2026-11-01",
          assigneeEmail: "eng@example.com"
        },
        {
          id: "t_superseded_past",
          projectId,
          title: "Superseded Past Task",
          status: "pending",
          dueDate: "2026-11-01",
          assigneeEmail: "eng@example.com",
          resolution: { outcome: "superseded" }
        },
        {
          id: "t_cancelled_past",
          projectId,
          title: "Cancelled Past Task",
          status: "pending",
          dueDate: "2026-11-01",
          assigneeEmail: "eng@example.com",
          resolution: { outcome: "cancelled" }
        }
      ],
      options: { referenceDate: refDate }
    });

    const overdueSignals = report.signals.filter(s => s.signalType === 'overdue_task');
    assert.strictEqual(overdueSignals.length, 1, "Only 1 active overdue task must emit overdue_task");
    assert.strictEqual(overdueSignals[0].sourceTaskId, "t_overdue_4d");
    assert.strictEqual(overdueSignals[0].details.daysOverdue, 4);
    assert.strictEqual(overdueSignals[0].provenance.sourceRecordingId, "rec_1");
    assert.strictEqual(overdueSignals[0].provenance.sourceMeetingSessionId, "sess_1");
    console.log("  ✓ 1.1 Overdue detection calculates exact daysOverdue and excludes completed/superseded/cancelled");
  }

  // 1.2 Approaching deadline boundary checks
  {
    const tasks = [
      { id: "t_due_today", projectId, title: "Due Today", status: "pending", dueDate: "2026-11-11", assigneeEmail: "a@x.com" },
      { id: "t_due_3d", projectId, title: "Due In 3 Days", status: "pending", dueDate: "2026-11-14", assigneeEmail: "a@x.com" },
      { id: "t_due_4d", projectId, title: "Due In 4 Days", status: "pending", dueDate: "2026-11-15", assigneeEmail: "a@x.com" },
      { id: "t_overdue", projectId, title: "Already Overdue", status: "pending", dueDate: "2026-11-10", assigneeEmail: "a@x.com" }
    ];

    const defaultWin = evaluateFactualExecutionSignals({ projectId, tasks, options: { referenceDate: refDate } });
    const appDefault = defaultWin.signals.filter(s => s.signalType === 'approaching_deadline');
    assert.strictEqual(appDefault.length, 2, "Default 3-day window matches day 0 and day 3, excludes day 4 and overdue");
    assert.deepStrictEqual(appDefault.map(s => s.sourceTaskId).sort(), ["t_due_3d", "t_due_today"]);
    assert.strictEqual(appDefault.find(s => s.sourceTaskId === "t_due_today")!.details.daysRemaining, 0);
    assert.strictEqual(appDefault.find(s => s.sourceTaskId === "t_due_3d")!.details.daysRemaining, 3);

    const expandedWin = evaluateFactualExecutionSignals({
      projectId,
      tasks,
      options: { referenceDate: refDate, approachingWindowDays: 5 }
    });
    const appExpanded = expandedWin.signals.filter(s => s.signalType === 'approaching_deadline');
    assert.strictEqual(appExpanded.length, 3, "Custom 5-day window includes day 4");
    console.log("  ✓ 1.2 Approaching deadline boundaries respect inclusive [0..window] days");
  }

  // 1.3 Blocked dependency detection
  {
    const tasks = [
      { id: "prereq_open", projectId, title: "DB Schema", status: "in_progress", assigneeEmail: "a@x.com" },
      { id: "prereq_done", projectId, title: "Auth Tokens", status: "completed", assigneeEmail: "a@x.com" },
      {
        id: "t_blocked",
        projectId,
        title: "Deploy Backend",
        status: "pending",
        prerequisiteTaskIds: ["prereq_open", "prereq_done"],
        assigneeEmail: "b@x.com"
      },
      {
        id: "t_unblocked",
        projectId,
        title: "Deploy Docs",
        status: "pending",
        prerequisiteTaskIds: ["prereq_done"],
        assigneeEmail: "b@x.com"
      }
    ];
    const report = evaluateFactualExecutionSignals({ projectId, tasks, options: { referenceDate: refDate } });
    const blocked = report.signals.filter(s => s.signalType === 'blocked_dependency');
    assert.strictEqual(blocked.length, 1);
    assert.strictEqual(blocked[0].sourceTaskId, "t_blocked");
    assert.deepStrictEqual(blocked[0].dependencies!.prerequisiteTaskIds, ["prereq_open", "prereq_done"]);
    assert.deepStrictEqual(blocked[0].dependencies!.unresolvedPrerequisiteIds, ["prereq_open"]);
    assert.deepStrictEqual(blocked[0].dependencies!.unresolvedPrerequisiteTitles, ["DB Schema"]);
    console.log("  ✓ 1.3 Blocked dependency detects only unresolved prerequisites with full metadata");
  }

  // 1.4 Repeated deferral vs ordinary revisit distinction
  {
    const tasks = [
      {
        id: "t_repeated_def",
        projectId,
        title: "Repeatedly Deferred Task",
        status: "pending",
        assigneeEmail: "a@x.com",
        revisitedMeetingIds: ["m2", "m3"],
        activityHistory: [
          { action: "continuity_outcome", timestamp: "2026-10-17T10:00:00Z", details: 'Continuity item marked as deferred in meeting context "m2"' },
          { action: "continuity_outcome", timestamp: "2026-10-24T10:00:00Z", details: 'Continuity item marked as deferred in meeting context "m3"' }
        ]
      },
      {
        id: "t_ordinary_revisit",
        projectId,
        title: "Reviewed Without Multiple Deferrals",
        status: "pending",
        assigneeEmail: "a@x.com",
        revisitedMeetingIds: ["m2", "m3", "m4"],
        activityHistory: [
          { action: "continuity_outcome", timestamp: "2026-10-17T10:00:00Z", details: 'Continuity item marked as deferred in meeting context "m2"' },
          { action: "continuity_outcome", timestamp: "2026-10-24T10:00:00Z", details: 'Continuity item marked as unresolved in meeting context "m3"' },
          { action: "continuity_outcome", timestamp: "2026-10-31T10:00:00Z", details: 'Continuity item marked as unresolved in meeting context "m4"' }
        ]
      }
    ];
    const report = evaluateFactualExecutionSignals({
      projectId,
      tasks,
      // Even with a continuityResolutions record mirroring m3 on t_repeated_def, deduplication keeps exact count
      continuityResolutions: [
        { id: `${projectId}_task_t_repeated_def`, taskId: "t_repeated_def", outcome: "deferred", resolvedInMeetingId: "m3", resolvedAt: "2026-10-24T10:00:00Z" }
      ],
      options: { referenceDate: refDate }
    });

    const defSignals = report.signals.filter(s => s.signalType === 'repeated_deferral');
    assert.strictEqual(defSignals.length, 1, "Only task with >=2 explicit deferrals triggers repeated_deferral");
    assert.strictEqual(defSignals[0].sourceTaskId, "t_repeated_def");
    assert.strictEqual(defSignals[0].details.deferralCount, 2);
    console.log("  ✓ 1.4 Repeated deferral distinguishes explicit deferrals from ordinary revisits");
  }

  // 1.5 Multi-meeting carryover with chronology & recording/session deduplication
  {
    const meetings = [
      { id: "m1_rec", projectId, meetingSessionId: "m1_sess", actualStartTime: "2026-10-10T10:00:00Z", title: "M1" },
      { id: "m1_sess", projectId, recordingId: "m1_rec", actualStartTime: "2026-10-10T10:00:00Z", title: "M1 Session" },
      { id: "m2_rec", projectId, actualStartTime: "2026-10-17T10:00:00Z", title: "M2" },
      { id: "m3_rec", projectId, actualStartTime: "2026-10-24T10:00:00Z", title: "M3" },
      { id: "m_future", projectId, scheduledStartTime: "2026-12-01T10:00:00Z", title: "Future M4" }
    ];
    const tasks = [
      {
        id: "t_carryover_verified",
        projectId,
        title: "Originated M1, Still Active After M2 & M3",
        status: "in_progress",
        sourceType: "meeting_action_item",
        sourceRecordingId: "m1_rec",
        assigneeEmail: "a@x.com"
      },
      {
        id: "t_from_m2_only_1_subseq",
        projectId,
        title: "Originated M2 (Only M3 Before Ref Date; M4 is Future)",
        status: "pending",
        sourceType: "meeting_action_item",
        sourceRecordingId: "m2_rec",
        assigneeEmail: "a@x.com"
      },
      {
        id: "t_unverified_revisits",
        projectId,
        title: "Manual Task With Unverified Revisit Strings",
        status: "pending",
        sourceType: "manual",
        revisitedMeetingIds: ["bogus_m1", "bogus_m2"],
        assigneeEmail: "a@x.com"
      }
    ];

    const report = evaluateFactualExecutionSignals({
      projectId,
      tasks,
      meetings,
      options: { referenceDate: refDate }
    });
    const carrySignals = report.signals.filter(s => s.signalType === 'multi_meeting_carryover');
    assert.strictEqual(carrySignals.length, 1);
    assert.strictEqual(carrySignals[0].sourceTaskId, "t_carryover_verified");
    assert.strictEqual(carrySignals[0].details.subsequentMeetingCount, 2);
    assert.deepStrictEqual(carrySignals[0].details.subsequentMeetingIds, ["m2_rec", "m3_rec"]);

    // Also verify empty meetings array never triggers carryover from raw revisitedMeetingIds alone
    const noMeetingsReport = evaluateFactualExecutionSignals({
      projectId,
      tasks: [{ ...tasks[0], revisitedMeetingIds: ["m2_rec", "m3_rec"] }],
      meetings: [],
      options: { referenceDate: refDate }
    });
    assert.strictEqual(
      noMeetingsReport.signals.filter(s => s.signalType === 'multi_meeting_carryover').length,
      0,
      "Must not infer carryover without verified meeting chronology"
    );
    console.log("  ✓ 1.5 Multi-meeting carryover verifies chronology & ignores unverified revisit arrays");
  }

  // 1.6 Unassigned active commitment
  {
    const tasks = [
      { id: "t_no_owner", projectId, title: "Unowned Work", status: "pending", assigneeId: "", assigneeEmail: "" },
      { id: "t_placeholder_owner", projectId, title: "Placeholder Owner", status: "pending", assigneeEmail: "unassigned" },
      { id: "t_uid_only", projectId, title: "Has UID", status: "pending", assigneeId: "user_99", assigneeEmail: "" },
      { id: "t_email_only", projectId, title: "Has Email", status: "pending", assigneeEmail: "owner@x.com" }
    ];
    const report = evaluateFactualExecutionSignals({ projectId, tasks, options: { referenceDate: refDate } });
    const unassigned = report.signals.filter(s => s.signalType === 'unassigned_active_commitment');
    assert.deepStrictEqual(unassigned.map(s => s.sourceTaskId).sort(), ["t_no_owner", "t_placeholder_owner"]);
    console.log("  ✓ 1.6 Unassigned commitment flags tasks lacking valid assigneeId and assigneeEmail");
  }

  // 1.7 Actual deadline revisions vs unrelated schedule updates
  {
    const tasks = [
      {
        id: "t_slipped",
        projectId,
        title: "Slipped Deliverable",
        status: "in_progress",
        dueDate: "2026-11-25",
        assigneeEmail: "a@x.com",
        activityHistory: [
          { action: "start_date_set", timestamp: "2026-10-01T10:00:00Z", details: "Set start date to 2026-10-05" },
          { action: "due_date_set", timestamp: "2026-10-02T10:00:00Z", details: "Set due date to 2026-11-05" },
          { action: "schedule_propagated", timestamp: "2026-10-15T10:00:00Z", details: "Deadline automatically propagated from prerequisite (due: 2026-11-18, start: 2026-10-10)" },
          { action: "reasoning_rescheduled", timestamp: "2026-10-28T10:00:00Z", details: 'Agreed due date: 2026-11-25' }
        ]
      },
      {
        id: "t_start_only",
        projectId,
        title: "Start Date Changed Only",
        status: "pending",
        dueDate: "2026-11-20",
        assigneeEmail: "a@x.com",
        activityHistory: [
          { action: "due_date_set", timestamp: "2026-10-01T10:00:00Z", details: "Set due date to 2026-11-20" },
          { action: "start_date_set", timestamp: "2026-10-05T10:00:00Z", details: "Set start date to 2026-10-12" },
          { action: "schedule_updated", timestamp: "2026-10-06T10:00:00Z", details: "Deadline manually updated (due: 2026-11-20, start: 2026-10-15)" }
        ]
      },
      {
        id: "t_pulled_earlier",
        projectId,
        title: "Deadline Tightened Earlier",
        status: "pending",
        dueDate: "2026-11-12",
        assigneeEmail: "a@x.com",
        activityHistory: [
          { action: "due_date_set", timestamp: "2026-10-01T10:00:00Z", details: "Set due date to 2026-11-25" },
          { action: "due_date_set", timestamp: "2026-10-05T10:00:00Z", details: "Set due date to 2026-11-12" }
        ]
      }
    ];
    const report = evaluateFactualExecutionSignals({ projectId, tasks, options: { referenceDate: refDate } });
    const slip = report.signals.filter(s => s.signalType === 'deadline_slippage');
    assert.strictEqual(slip.length, 1);
    assert.strictEqual(slip[0].sourceTaskId, "t_slipped");
    assert.strictEqual(slip[0].details.revisionCount, 2);
    assert.strictEqual(slip[0].details.previousDueDate, "2026-11-05");
    assert.strictEqual(slip[0].details.updatedDueDate, "2026-11-25");
    assert.strictEqual(slip[0].details.totalSlippageDays, 20);
    console.log("  ✓ 1.7 Deadline slippage detects pushed deadlines while ignoring unrelated or tightened schedule changes");
  }

  // 1.8 Missed milestone with & without valid targetDate
  {
    const report = evaluateFactualExecutionSignals({
      projectId,
      tasks: [],
      milestones: [
        { id: "ms_missed", projectId, title: "Alpha Beta Cut", dueDate: "2026-11-01", status: "in_progress" },
        { id: "ms_no_date", projectId, title: "Unscheduled Milestone", status: "pending" },
        { id: "ms_done", projectId, title: "Completed Milestone", dueDate: "2026-10-15", status: "completed" }
      ],
      decisions: [
        { id: "dec_missed", projectId, title: "SOC2 Target", targetDate: "2026-11-08", sourceRecordingId: "rec_2" },
        { id: "dec_no_target", projectId, title: "Adopt GraphQL", createdAt: "2026-10-01T10:00:00Z" }
      ],
      options: { referenceDate: refDate }
    });
    const missed = report.signals.filter(s => s.signalType === 'missed_milestone');
    assert.strictEqual(missed.length, 2);
    assert.deepStrictEqual(
      missed.map(m => m.sourceMilestoneId || m.sourceDecisionId).sort(),
      ["dec_missed", "ms_missed"]
    );
    assert.strictEqual(missed.find(m => m.sourceMilestoneId === "ms_missed")!.details.daysOverdue, 10);
    assert.strictEqual(missed.find(m => m.sourceDecisionId === "dec_missed")!.details.daysOverdue, 3);
    console.log("  ✓ 1.8 Missed milestone requires explicit valid targetDate and never infers missing dates");
  }

  // 1.9 Determinism & zero input mutation check
  {
    const taskList = [
      { id: "det_b", projectId, title: "B", status: "pending", dueDate: "2026-11-09" },
      { id: "det_a", projectId, title: "A", status: "in_progress", dueDate: "2026-11-12", assigneeEmail: "a@x.com" }
    ];
    const snapshotBefore = JSON.stringify(taskList);
    const run1: ExecutionSignalReport = evaluateFactualExecutionSignals({ projectId, tasks: taskList, options: { referenceDate: refDate } });
    const run2: ExecutionSignalReport = evaluateFactualExecutionSignals({ projectId, tasks: [...taskList].reverse(), options: { referenceDate: refDate } });
    assert.deepStrictEqual(run1, run2, "Reordered identical input must yield byte-identical deterministic signal report");
    assert.strictEqual(JSON.stringify(taskList), snapshotBefore, "Signal evaluator must never mutate input task objects");
    console.log("  ✓ 1.9 Signal output is deterministic across input ordering and strictly side-effect free");
  }

  // --------------------------------------------------------------------------
  // Suite 2: Overdue Alert Service, Notifications & Metric Consistency Fixes
  // --------------------------------------------------------------------------
  console.log("\nSuite 2: Authoritative Alert Monitoring & Reporting Metric Consistency");

  // 2.1 Overdue alert service scans authoritative top-level `tasks` & excludes superseded/cancelled
  {
    const db = new MockFirestore();
    const evalDate = "2026-11-11";

    db.store.set(`projects/${projectId}`, {
      id: projectId,
      name: "Signals Proj",
      userId: "u_owner",
      ownerEmail: "owner@example.com",
      members: [
        { userId: "u_owner", email: "owner@example.com", role: "owner" },
        { userId: "u_dev", email: "dev@example.com", role: "editor" }
      ]
    });

    // Authoritative top-level active overdue task
    db.store.set("tasks/auth_overdue_1", {
      id: "auth_overdue_1",
      projectId,
      title: "Authoritative Overdue",
      status: "in_progress",
      dueDate: "2026-11-09",
      assigneeId: "u_dev",
      assigneeEmail: "dev@example.com"
    });
    // Mirror in legacy subcollection with OLD dueDate to prove top-level authoritative wins & prevents duplicates
    db.store.set(`projects/${projectId}/tasks/auth_overdue_1`, {
      id: "auth_overdue_1",
      projectId,
      title: "Stale Legacy Mirror",
      status: "in_progress",
      dueDate: "2026-11-01",
      assigneeId: "u_dev",
      assigneeEmail: "dev@example.com"
    });
    // Authoritative superseded task (open status, past due date) -> MUST be excluded!
    db.store.set("tasks/auth_superseded_2", {
      id: "auth_superseded_2",
      projectId,
      title: "Superseded Open Task",
      status: "pending",
      dueDate: "2026-11-05",
      assigneeId: "u_dev",
      assigneeEmail: "dev@example.com",
      resolution: { outcome: "superseded" }
    });
    // Authoritative cancelled task (open status, past due date) -> MUST be excluded!
    db.store.set("tasks/auth_cancelled_3", {
      id: "auth_cancelled_3",
      projectId,
      title: "Cancelled Open Task",
      status: "in_progress",
      dueDate: "2026-11-05",
      assigneeId: "u_dev",
      assigneeEmail: "dev@example.com",
      resolution: { outcome: "cancelled" }
    });

    assert.strictEqual(evaluateTaskOverdueEligibility(db.store.get("tasks/auth_superseded_2"), evalDate).eligible, false);
    assert.strictEqual(evaluateTaskOverdueEligibility(db.store.get("tasks/auth_cancelled_3"), evalDate).eligible, false);

    const scan1 = await scanAndCreateOverdueNotifications(db as any, { projectId, evaluationDate: evalDate });
    assert.strictEqual(scan1.scannedCount, 3, "Scanned 3 unique tasks (stale legacy duplicate skipped)");
    assert.strictEqual(scan1.eligibleOverdueCount, 1, "Only auth_overdue_1 eligible; superseded and cancelled excluded");
    assert.strictEqual(scan1.createdCount, 1);

    const createdNotif = Array.from(db.store.entries()).find(([k]) => k.startsWith("notifications/"))?.[1];
    assert.strictEqual(createdNotif.metadata.dueDate, "2026-11-09", "Used authoritative top-level dueDate, not stale legacy dueDate");

    const scan2 = await scanAndCreateOverdueNotifications(db as any, { projectId, evaluationDate: evalDate });
    assert.strictEqual(scan2.createdCount, 0, "Repeated scan creates zero duplicates");
    assert.strictEqual(scan2.alreadyNotifiedCount, 1);

    // Direct atomic creation check on top-level authoritative superseded task
    const atomicSuperseded = await createOverdueNotificationAtomic(db as any, {
      projectId,
      taskId: "auth_superseded_2",
      taskTitle: "Superseded Open Task",
      dueDate: "2026-11-05",
      daysOverdue: 6,
      recipientUserId: "u_dev",
      recipientEmail: "dev@example.com",
      recipientIdentifier: "u_dev",
      evaluationDate: evalDate
    });
    assert.strictEqual(atomicSuperseded.status, "skipped");
    console.log("  ✓ 2.1 Overdue alert service scans authoritative top-level tasks & excludes terminal outcomes");
  }

  // 2.2 taskNotificationService excludes superseded/cancelled tasks & preserves dedup
  {
    const db = new MockFirestore();
    db.store.set(`projects/${projectId}`, {
      id: projectId,
      name: "Notif Project",
      userId: "u_owner",
      ownerEmail: "owner@example.com",
      members: [{ userId: "u_dev", email: "dev@example.com", role: "editor" }]
    });

    const summary1 = await generateTaskNotificationsForProject(db as any, {
      projectId,
      activeTasks: [
        { id: "nt_active_overdue", projectId, title: "Active Overdue", status: "pending", dueDate: "2026-11-01", assigneeEmail: "dev@example.com" },
        { id: "nt_superseded", projectId, title: "Superseded Task", status: "pending", dueDate: "2026-11-01", assigneeEmail: "dev@example.com", resolution: { outcome: "superseded" } },
        { id: "nt_cancelled", projectId, title: "Cancelled Task", status: "in_progress", dueDate: "2026-11-01", assigneeEmail: "dev@example.com", resolution: { outcome: "cancelled" } }
      ],
      exceptions: [
        { id: "ex_sup", taskId: "nt_superseded", status: "open", title: "Blocked", severity: "high" }
      ],
      options: { nowMs: Date.parse("2026-11-11T12:00:00Z") }
    });

    assert.strictEqual(summary1.notificationsCreated, 1, "Only nt_active_overdue notifies; superseded/cancelled skipped");
    assert.strictEqual(summary1.breakdown.blocked_task.created, 0, "Superseded task exception does not emit blocked_task notification");

    const summary2 = await generateTaskNotificationsForProject(db as any, {
      projectId,
      activeTasks: [
        { id: "nt_active_overdue", projectId, title: "Active Overdue", status: "pending", dueDate: "2026-11-01", assigneeEmail: "dev@example.com" }
      ],
      exceptions: [],
      options: { nowMs: Date.parse("2026-11-11T12:00:00Z") }
    });
    assert.strictEqual(summary2.notificationsCreated, 0);
    assert.strictEqual(summary2.notificationsReused, 1, "Deduplication reuses existing notification record");
    console.log("  ✓ 2.2 taskNotificationService excludes superseded/cancelled tasks & preserves deduplication");
  }

  // 2.3 Cross-layer metric parity: collectProjectReportData == buildManagementReviewData == computeExecutionMetrics == computeLocalExecutionTrackerMetrics
  {
    const db = new MockFirestore();
    const parityProj = "proj_metric_parity";
    const sampleTasks = [
      { id: "pm_1", projectId: parityProj, title: "Resolved Deliverable", status: "completed", resolution: { outcome: "resolved" }, assigneeEmail: "a@x.com" },
      { id: "pm_2", projectId: parityProj, title: "Direct Completed", status: "completed", assigneeEmail: "b@x.com" },
      { id: "pm_3", projectId: parityProj, title: "Active Pending", status: "pending", assigneeEmail: "c@x.com" },
      { id: "pm_4", projectId: parityProj, title: "Active Overdue Blocked", status: "in_progress", dueDate: "2020-01-01T00:00:00Z", dependencyStatus: "blocked", blockingPrerequisites: [{ id: "p0" }], assigneeEmail: "d@x.com" },
      { id: "pm_5", projectId: parityProj, title: "Superseded Commitment", status: "pending", resolution: { outcome: "superseded" } },
      { id: "pm_6", projectId: parityProj, title: "Cancelled Overdue", status: "pending", dueDate: "2020-01-01T00:00:00Z", resolution: { outcome: "cancelled" } },
      { id: "pm_7", projectId: parityProj, title: "Legacy Superseded Marked Completed", status: "completed", resolution: { outcome: "superseded" } }
    ];

    for (const t of sampleTasks) {
      db.store.set(`tasks/${t.id}`, t);
    }

    const reportResult = await collectProjectReportData(db as any, parityProj, "Parity Project");
    const reportMetrics = reportResult.projectData.metrics;
    const canonicalMetrics = computeExecutionMetrics(sampleTasks);

    assert.strictEqual(reportMetrics.totalTasks, canonicalMetrics.totalTasks);
    assert.strictEqual(reportMetrics.completedTasks, canonicalMetrics.completedTasks);
    assert.strictEqual(reportMetrics.pendingTasks, canonicalMetrics.pendingTasks);
    assert.strictEqual(reportMetrics.inProgressTasks, canonicalMetrics.inProgressTasks);
    assert.strictEqual(reportMetrics.overdueTasks, canonicalMetrics.overdueTasks);
    assert.strictEqual(reportMetrics.activeOrFulfilledTasks, canonicalMetrics.activeOrFulfilledTasks);
    assert.strictEqual(reportMetrics.completionRate, canonicalMetrics.completionRate);
    assert.strictEqual(reportMetrics.completionRate, 50, "2 fulfilled / 4 activeOrFulfilled = 50% (excludes 3 superseded/cancelled)");
    assert.strictEqual(reportMetrics.blockedTasks, 1);

    const mgmtReview = buildManagementReviewData(
      reportResult.projectData,
      "Parity Project",
      parityProj,
      { startDate: "2026-10-01", endDate: "2026-11-11" }
    );
    assert.strictEqual(mgmtReview.metrics.completionRate, 50);
    assert.strictEqual(mgmtReview.metrics.completedTasks, 2);
    assert.strictEqual(mgmtReview.metrics.overdueTasks, 1);
    assert.strictEqual(mgmtReview.overdueCommitments.length, 1, "Cancelled overdue task excluded from management review overdue table");
    assert.ok(mgmtReview.executiveSummary.some((b: string) => b.includes("50% completion rate")), "Management review narrative uses canonical 50% completion rate");

    // Local detached ExecutionTrackerView fallback parity
    const localTrackerMetrics = computeLocalExecutionTrackerMetrics({
      tasks: [
        { status: "Completed" },
        { status: "Completed" },
        { status: "Pending" },
        { status: "Overdue" },
        { status: "Pending", resolution: { outcome: "superseded" } },
        { status: "Overdue", resolution: { outcome: "cancelled" } }
      ]
    });
    assert.strictEqual(localTrackerMetrics.completedTasks, 2);
    assert.strictEqual(localTrackerMetrics.activeTasks, 2, "Local fallback activeTasks counts Pending + Overdue (excludes superseded/cancelled)");
    assert.strictEqual(localTrackerMetrics.overdueTasks, 1, "Cancelled Overdue excluded from local fallback overdueTasks");
    assert.strictEqual(localTrackerMetrics.activeOrFulfilledTasks, 4);
    assert.strictEqual(localTrackerMetrics.completionRate, 50);
    console.log("  ✓ 2.3 Server reports, recurring management review, computeExecutionMetrics, and Execution Tracker local fallback agree identically");
  }

  console.log("\n================================================================================");
  console.log("All Step 3.3B Factual Signals & Metric Consistency Tests Passed Successfully!");
  console.log("================================================================================\n");
}

runTests().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});

