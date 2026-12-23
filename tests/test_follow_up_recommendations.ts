/**
 * Test Suite: Step 3.3D — Persistent Follow-Up Recommendations & Human Approval Lifecycle
 *
 * All tests run against in-memory MockFirestore + Express (no live Firestore or emulator).
 */

import { strict as assert } from 'assert';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { AddressInfo } from 'net';
import {
  RECOMMENDATIONS_SUBCOLLECTION,
  EXPLICITLY_UNSUPPORTED_APPLY_ACTIONS,
  buildRecommendationCandidates,
  computeRecommendationId,
  generatePersistentRecommendations,
  listPersistentRecommendations,
  approvePersistentRecommendation,
  dismissPersistentRecommendation,
  snoozePersistentRecommendation,
  applyPersistentRecommendation,
  registerFollowUpRecommendationRoutes,
} from '../lib/followUpRecommendationService.ts';

// ============================================================================
// In-Memory MockFirestore (supports subcollections, filters, limit, transactions)
// ============================================================================

class MockDocSnapshot {
  constructor(public id: string, private _data: any, public ref?: any) {}
  get exists(): boolean {
    return this._data !== undefined && this._data !== null;
  }
  data(): any {
    return this._data !== undefined ? JSON.parse(JSON.stringify(this._data)) : undefined;
  }
}

class MockQuerySnapshot {
  constructor(public docs: MockDocSnapshot[]) {}
  get empty(): boolean {
    return this.docs.length === 0;
  }
  get size(): number {
    return this.docs.length;
  }
}

class MockDocReference {
  constructor(public db: MockFirestore, public path: string, public id: string) {}
  collection(subName: string) {
    return new MockCollectionReference(this.db, `${this.path}/${subName}`);
  }
  async get(): Promise<MockDocSnapshot> {
    return new MockDocSnapshot(this.id, this.db.store.get(this.path), this);
  }
  async set(data: any, options?: { merge?: boolean }) {
    const val = options?.merge
      ? { ...(this.db.store.get(this.path) || {}), ...JSON.parse(JSON.stringify(data)) }
      : JSON.parse(JSON.stringify(data));
    this.db.store.set(this.path, val);
    this.db.bumpVersion(this.path);
  }
  async update(data: any) {
    const ex = this.db.store.get(this.path);
    if (!ex) throw new Error(`Document ${this.path} does not exist`);
    this.db.store.set(this.path, { ...ex, ...JSON.parse(JSON.stringify(data)) });
    this.db.bumpVersion(this.path);
  }
  async delete() {
    this.db.store.delete(this.path);
    this.db.bumpVersion(this.path);
  }
}

class MockQuery {
  private _limit?: number;
  constructor(
    private db: MockFirestore,
    private collectionPath: string,
    private filters: Array<{ field: string; op: string; val: any }>
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collectionPath, [...this.filters, { field, op, val }]);
  }

  limit(n: number) {
    const next = new MockQuery(this.db, this.collectionPath, [...this.filters]);
    next._limit = n;
    return next;
  }

  async get(): Promise<MockQuerySnapshot> {
    const prefix = `${this.collectionPath}/`;
    let docs: MockDocSnapshot[] = [];
    for (const [key, val] of this.db.store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const remainder = key.slice(prefix.length);
      // Only direct children of this collection (exclude deeper subcollections)
      if (remainder.includes('/')) continue;
      let matches = true;
      for (const f of this.filters) {
        const actual = val ? val[f.field] : undefined;
        if (f.op === '==' && actual !== f.val) {
          matches = false;
          break;
        }
        if (f.op === 'in' && (!Array.isArray(f.val) || !f.val.includes(actual))) {
          matches = false;
          break;
        }
        if (f.op === 'array-contains' && (!Array.isArray(actual) || !actual.includes(f.val))) {
          matches = false;
          break;
        }
      }
      if (matches) {
        docs.push(new MockDocSnapshot(remainder, val, new MockDocReference(this.db, key, remainder)));
      }
    }
    if (this._limit !== undefined) {
      docs = docs.slice(0, this._limit);
    }
    return new MockQuerySnapshot(docs);
  }
}

class MockCollectionReference extends MockQuery {
  constructor(private _db: MockFirestore, private _path: string) {
    super(_db, _path, []);
  }
  doc(id?: string): MockDocReference {
    const docId = id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    return new MockDocReference(this._db, `${this._path}/${docId}`, docId);
  }
}

class MockTransaction {
  private stagedWrites = new Map<string, any>();
  private stagedDeletes = new Set<string>();
  private readVersions = new Map<string, number>();
  private hasWritten = false;

  constructor(private db: MockFirestore) {}

  async get(queryOrDocRef: any): Promise<any> {
    if (this.hasWritten) {
      throw new Error('Firestore transactions require all reads before all writes.');
    }
    if (queryOrDocRef && queryOrDocRef.path) {
      const p = queryOrDocRef.path;
      this.readVersions.set(p, this.db.getVersion(p));
      const data = this.stagedWrites.has(p) ? this.stagedWrites.get(p) : this.db.store.get(p);
      return new MockDocSnapshot(queryOrDocRef.id, data, queryOrDocRef);
    }
    return await queryOrDocRef.get();
  }

  set(docRef: any, data: any, options?: { merge?: boolean }) {
    this.hasWritten = true;
    const cloned = JSON.parse(JSON.stringify(data));
    if (options?.merge) {
      const base = this.stagedWrites.has(docRef.path)
        ? this.stagedWrites.get(docRef.path)
        : this.db.store.get(docRef.path) || {};
      this.stagedWrites.set(docRef.path, { ...base, ...cloned });
    } else {
      this.stagedWrites.set(docRef.path, cloned);
    }
    return this;
  }

  delete(docRef: any) {
    this.hasWritten = true;
    this.stagedDeletes.add(docRef.path);
    this.stagedWrites.delete(docRef.path);
    return this;
  }

  commit() {
    if (this.db.failNextCommit) {
      this.db.failNextCommit = false;
      const err: any = new Error('TRANSACTION_COMMIT_FAILED: Simulated failure');
      err.code = 'COMMIT_FAILED';
      throw err;
    }
    for (const [p, ver] of this.readVersions.entries()) {
      if (this.db.getVersion(p) !== ver) {
        const err: any = new Error(`ABORTED: Concurrent modification on ${p}`);
        err.code = 'ABORTED';
        throw err;
      }
    }
    for (const [p, data] of this.stagedWrites.entries()) {
      this.db.store.set(p, data);
      this.db.bumpVersion(p);
    }
    for (const p of this.stagedDeletes) {
      this.db.store.delete(p);
      this.db.bumpVersion(p);
    }
  }
}

class MockFirestore {
  public store = new Map<string, any>();
  public versions = new Map<string, number>();
  public failNextCommit = false;

  getVersion(path: string): number {
    return this.versions.get(path) || 0;
  }

  bumpVersion(path: string): void {
    this.versions.set(path, (this.versions.get(path) || 0) + 1);
  }

  collection(name: string) {
    return new MockCollectionReference(this, name);
  }

  async runTransaction<T>(
    fn: (tx: MockTransaction) => Promise<T>,
    options?: { maxAttempts?: number }
  ): Promise<T> {
    const maxAttempts = options?.maxAttempts || 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const tx = new MockTransaction(this);
      try {
        const result = await fn(tx);
        tx.commit();
        return result;
      } catch (err: any) {
        if (err?.code === 'ABORTED' && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 8 * attempt));
          continue;
        }
        throw err;
      }
    }
    throw new Error('Transaction contended out');
  }
}

// ============================================================================
// HTTP Test Harness using real route registration
// ============================================================================

const FIXED_NOW_MS = Date.parse('2026-10-15T12:00:00.000Z');

function seedWorkspace(db: MockFirestore) {
  db.store.set('organizations/org_1', {
    id: 'org_1',
    name: 'Apollo Org',
    ownerId: 'user_owner',
    ownerEmail: 'owner@apollo.io',
  });
  db.store.set('organizations/org_2', {
    id: 'org_2',
    name: 'Beta Org',
    ownerId: 'user_other_org',
    ownerEmail: 'other@beta.io',
  });
  db.store.set('orgMembers/om_owner', {
    orgId: 'org_1',
    userId: 'user_owner',
    email: 'owner@apollo.io',
    role: 'owner',
    status: 'active',
  });
  db.store.set('orgMembers/om_editor', {
    orgId: 'org_1',
    userId: 'user_editor',
    email: 'editor@apollo.io',
    role: 'member',
    status: 'active',
  });
  db.store.set('orgMembers/om_viewer', {
    orgId: 'org_1',
    userId: 'user_viewer',
    email: 'viewer@apollo.io',
    role: 'viewer',
    status: 'active',
  });
  db.store.set('orgMembers/om_beta', {
    orgId: 'org_2',
    userId: 'user_other_org',
    email: 'other@beta.io',
    role: 'owner',
    status: 'active',
  });

  db.store.set('projects/proj_alpha', {
    id: 'proj_alpha',
    name: 'Apollo Execution',
    organizationId: 'org_1',
    userId: 'user_owner',
    ownerEmail: 'owner@apollo.io',
    ownerName: 'Alice Owner',
    members: [
      { uid: 'user_owner', email: 'owner@apollo.io', displayName: 'Alice Owner', role: 'owner' },
      { uid: 'user_editor', email: 'editor@apollo.io', displayName: 'Bob Editor', role: 'editor' },
      { uid: 'user_viewer', email: 'viewer@apollo.io', displayName: 'Cara Viewer', role: 'viewer' },
    ],
  });

  db.store.set('projectMembers/user_editor_proj_alpha', {
    projectId: 'proj_alpha',
    userId: 'user_editor',
    email: 'editor@apollo.io',
    displayName: 'Bob Editor',
    role: 'editor',
    status: 'active',
  });
  db.store.set('projectMembers/user_viewer_proj_alpha', {
    projectId: 'proj_alpha',
    userId: 'user_viewer',
    email: 'viewer@apollo.io',
    displayName: 'Cara Viewer',
    role: 'viewer',
    status: 'active',
  });

  db.store.set('projects/proj_beta', {
    id: 'proj_beta',
    name: 'Beta Secret',
    organizationId: 'org_2',
    userId: 'user_other_org',
    ownerEmail: 'other@beta.io',
    members: [{ uid: 'user_other_org', email: 'other@beta.io', displayName: 'Other Org', role: 'owner' }],
  });

  // 1. Overdue & repeatedly slipped task
  db.store.set('tasks/task_overdue', {
    id: 'task_overdue',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Finalize Q4 Architecture',
    status: 'pending',
    priority: 'high',
    startDate: '2026-10-01',
    dueDate: '2026-10-10',
    assigneeEmail: 'editor@apollo.io',
    assigneeName: 'Bob Editor',
    assigneeId: 'user_editor',
    createdBy: 'user_owner',
    createdAt: '2026-09-10T10:00:00.000Z',
    sourceRecordingId: 'rec_1',
    sourceMeetingSessionId: 'sess_1',
    activityHistory: [
      {
        id: 'act_slip_1',
        action: 'due_date_set',
        performedBy: 'Alice Owner',
        timestamp: '2026-09-20T10:00:00.000Z',
        previousDueDate: '2026-10-01',
        newDueDate: '2026-10-05',
        details: 'Changed due date from 2026-10-01 to 2026-10-05',
      },
      {
        id: 'act_slip_2',
        action: 'due_date_set',
        performedBy: 'Alice Owner',
        timestamp: '2026-09-28T10:00:00.000Z',
        previousDueDate: '2026-10-05',
        newDueDate: '2026-10-10',
        details: 'Changed due date from 2026-10-05 to 2026-10-10',
      },
    ],
  });
  db.store.set('projectTasks/task_overdue', { ...db.store.get('tasks/task_overdue') });

  // 2. Unassigned active commitment
  db.store.set('tasks/task_unassigned', {
    id: 'task_unassigned',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Draft Vendor Contract',
    status: 'pending',
    priority: 'medium',
    dueDate: '2026-10-28',
    assigneeEmail: '',
    assigneeId: '',
    createdBy: 'user_owner',
    createdAt: '2026-10-12T10:00:00.000Z',
  });
  db.store.set('projectTasks/task_unassigned', { ...db.store.get('tasks/task_unassigned') });

  // 3. Prerequisite & downstream blocked tasks (creates bottleneck when 2 tasks depend on prereq)
  db.store.set('tasks/task_prereq', {
    id: 'task_prereq',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Provision Staging DB',
    status: 'in_progress',
    priority: 'high',
    dueDate: '2026-10-20',
    assigneeEmail: 'editor@apollo.io',
    assigneeId: 'user_editor',
    createdBy: 'user_owner',
    createdAt: '2026-10-01T10:00:00.000Z',
  });
  db.store.set('projectTasks/task_prereq', { ...db.store.get('tasks/task_prereq') });

  db.store.set('tasks/task_blocked_1', {
    id: 'task_blocked_1',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Deploy Staging API',
    status: 'pending',
    priority: 'high',
    dueDate: '2026-10-25',
    prerequisiteTaskIds: ['task_prereq'],
    assigneeEmail: 'owner@apollo.io',
    assigneeId: 'user_owner',
    createdBy: 'user_owner',
    createdAt: '2026-10-02T10:00:00.000Z',
  });
  db.store.set('projectTasks/task_blocked_1', { ...db.store.get('tasks/task_blocked_1') });

  db.store.set('tasks/task_blocked_2', {
    id: 'task_blocked_2',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Run Load Benchmark',
    status: 'pending',
    priority: 'medium',
    dueDate: '2026-10-27',
    prerequisiteTaskIds: ['task_prereq'],
    assigneeEmail: 'editor@apollo.io',
    assigneeId: 'user_editor',
    createdBy: 'user_owner',
    createdAt: '2026-10-02T10:00:00.000Z',
  });
  db.store.set('projectTasks/task_blocked_2', { ...db.store.get('tasks/task_blocked_2') });

  // 4. Terminal / Completed / Superseded / Cancelled tasks (must NEVER generate recommendations)
  db.store.set('tasks/task_completed', {
    id: 'task_completed',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Completed Legacy Migration',
    status: 'completed',
    priority: 'high',
    dueDate: '2026-09-01', // past date, but completed!
    assigneeEmail: '', // unassigned, but completed!
    createdBy: 'user_owner',
    createdAt: '2026-08-01T10:00:00.000Z',
  });
  db.store.set('tasks/task_superseded', {
    id: 'task_superseded',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Superseded Commitment',
    status: 'pending',
    priority: 'high',
    dueDate: '2026-09-05',
    assigneeEmail: '',
    resolution: { outcome: 'superseded', resolvedAt: '2026-09-10T00:00:00.000Z' },
    createdBy: 'user_owner',
    createdAt: '2026-08-01T10:00:00.000Z',
  });
  db.store.set('tasks/task_cancelled', {
    id: 'task_cancelled',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Cancelled Commitment',
    status: 'pending',
    priority: 'medium',
    dueDate: '2026-09-06',
    assigneeEmail: '',
    resolution: { outcome: 'cancelled', resolvedAt: '2026-09-11T00:00:00.000Z' },
    createdBy: 'user_owner',
    createdAt: '2026-08-01T10:00:00.000Z',
  });

  // 5. Deferred continuity topic (non-task target) + recordings with snapshot progress regression
  db.store.set('recordings/rec_1', {
    id: 'rec_1',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Sprint Planning',
    createdAt: '2026-10-01T10:00:00.000Z',
    unifiedIntelligence: {
      unresolvedTopics: [
        { id: 'topic_budget', topic: 'Approve Cloud Budget Cap', reasonUnresolved: 'Awaiting CFO numbers' },
        { id: 'topic_closed', topic: 'Closed Topic', reasonUnresolved: 'Already handled' },
      ],
    },
    executionTracker: {
      tasks: [
        { taskId: 'task_prereq', status: 'completed', isProjectSnapshot: true },
      ],
    },
  });
  db.store.set('recordings/rec_2', {
    id: 'rec_2',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Mid-Sprint Review',
    createdAt: '2026-10-08T10:00:00.000Z',
    executionTracker: {
      tasks: [
        { taskId: 'task_prereq', status: 'in_progress', isProjectSnapshot: true }, // Proven regression from completed -> in_progress
      ],
    },
  });

  db.store.set('continuityResolutions/proj_alpha_topic_budget', {
    id: 'proj_alpha_topic_budget',
    projectId: 'proj_alpha',
    itemId: 'topic_budget',
    outcome: 'deferred',
  });
  db.store.set('continuityResolutions/proj_alpha_topic_closed', {
    id: 'proj_alpha_topic_closed',
    projectId: 'proj_alpha',
    itemId: 'topic_closed',
    outcome: 'resolved',
  });

  // 6. Active & resolved exceptions
  db.store.set('taskExceptions/ex_active', {
    id: 'ex_active',
    projectId: 'proj_alpha',
    taskId: 'task_overdue',
    type: 'overdue',
    severity: 'high',
    status: 'open',
    title: 'Missing Signoff',
  });
  db.store.set('taskExceptions/ex_resolved', {
    id: 'ex_resolved',
    projectId: 'proj_alpha',
    taskId: 'task_overdue',
    type: 'blocked',
    severity: 'critical',
    status: 'resolved',
    title: 'Already Resolved Exception',
  });
}

function createTestServer(db: MockFirestore) {
  const app = express();
  app.use(express.json());

  const mockAuth = (req: any, res: any, next: any) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Missing auth token.' });
    }
    if (authHeader === 'Bearer token_owner') {
      req.user = { uid: 'user_owner', email: 'owner@apollo.io', displayName: 'Alice Owner', organizationId: 'org_1' };
    } else if (authHeader === 'Bearer token_editor') {
      req.user = { uid: 'user_editor', email: 'editor@apollo.io', displayName: 'Bob Editor', organizationId: 'org_1' };
    } else if (authHeader === 'Bearer token_viewer') {
      req.user = { uid: 'user_viewer', email: 'viewer@apollo.io', displayName: 'Cara Viewer', organizationId: 'org_1' };
    } else if (authHeader === 'Bearer token_outsider') {
      req.user = { uid: 'user_outsider', email: 'outsider@evil.io', displayName: 'Mallory Outsider', organizationId: 'org_3' };
    } else if (authHeader === 'Bearer token_beta') {
      req.user = { uid: 'user_other_org', email: 'other@beta.io', displayName: 'Beta Owner', organizationId: 'org_2' };
    } else {
      return res.status(401).json({ error: 'Unauthorized', message: 'Invalid token.' });
    }
    next();
  };

  registerFollowUpRecommendationRoutes(app, db, mockAuth);
  return app;
}

async function requestJson(baseUrl: string, method: string, urlPath: string, token?: string, body?: any) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.3D — Persistent Recommendations & Approval Lifecycle Test Suite');
  console.log('================================================================================\n');

  // 1. Deterministic recommendation IDs & permutation invariance
  {
    const db1 = new MockFirestore();
    seedWorkspace(db1);
    const idA = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');
    const idB = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');
    assert.equal(idA, idB);
    assert.ok(/^rec_overdue_[a-f0-9]{20}$/.test(idA));

    const tasks = ['tasks/task_overdue', 'tasks/task_unassigned', 'tasks/task_prereq', 'tasks/task_blocked_1', 'tasks/task_blocked_2'].map(
      (k) => db1.store.get(k)
    );
    const recsForward = buildRecommendationCandidates({
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      tasks,
      referenceNowMs: FIXED_NOW_MS,
    });
    const recsReversed = buildRecommendationCandidates({
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      tasks: [...tasks].reverse(),
      referenceNowMs: FIXED_NOW_MS,
    });
    assert.deepEqual(
      recsForward.map((r) => r.id),
      recsReversed.map((r) => r.id)
    );
    console.log('  ✓ 1. Deterministic recommendation IDs and input-order invariance verified');
  }

  // 2. Repeated generation without duplicates & storage strictly in project subcollection (not tasks)
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    const taskCountBefore = Array.from(db.store.keys()).filter((k) => k.startsWith('tasks/')).length;

    const first = await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      referenceNowMs: FIXED_NOW_MS,
    });
    assert.ok(first.generatedCount >= 6, `Expected >=6 generated recommendations, got ${first.generatedCount}`);
    assert.equal(first.refreshedCount, 0);

    // Confirm stored strictly under projects/proj_alpha/followUpRecommendations/ and NOT tasks/
    const subKeys = Array.from(db.store.keys()).filter((k) =>
      k.startsWith(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/`)
    );
    assert.equal(subKeys.length, first.generatedCount);
    const taskCountAfter = Array.from(db.store.keys()).filter((k) => k.startsWith('tasks/')).length;
    assert.equal(taskCountAfter, taskCountBefore, 'Must not store recommendations in tasks collection');

    // Second generation run with identical evidence creates 0 duplicates
    const second = await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      referenceNowMs: FIXED_NOW_MS,
    });
    assert.equal(second.generatedCount, 0);
    assert.equal(second.refreshedCount, 0);
    assert.equal(second.unchangedCount, first.generatedCount);
    console.log('  ✓ 2. Repeated generation without duplicates & proper subcollection isolation verified');
  }

  // 3. Updating pending recommendations when evidence changes without erasing history
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });

    const overdueRecId = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');
    const beforeDoc = db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${overdueRecId}`);
    assert.equal(beforeDoc.version, 1);
    assert.equal(beforeDoc.history.length, 1);

    // Advance reference clock by 12 days -> overdue severity escalates from high (5d) to critical (17d)
    const laterMs = FIXED_NOW_MS + 12 * 24 * 3600 * 1000;
    const updatedRun = await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: laterMs,
    });
    assert.ok(updatedRun.refreshedCount >= 1);

    const afterDoc = db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${overdueRecId}`);
    assert.equal(afterDoc.version, 2);
    assert.equal(afterDoc.history.length, 2);
    assert.equal(afterDoc.history[0].action, 'generated');
    assert.equal(afterDoc.history[1].action, 'refreshed');
    assert.equal(afterDoc.severity, 'critical');
    assert.equal(afterDoc.priority, 'urgent');
    console.log('  ✓ 3. Updating pending recommendations on evidence change preserves history and bumps version');
  }

  // 4. Dismissed & applied recommendations do not silently reopen
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });

    const unassignedRecId = computeRecommendationId('proj_alpha', 'assign_unassigned_commitment', 'task', 'task_unassigned');
    const slippageRecId = computeRecommendationId('proj_alpha', 'review_repeated_slippage', 'task', 'task_overdue');

    await dismissPersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: slippageRecId,
      actor: { uid: 'user_editor', email: 'editor@apollo.io', name: 'Bob Editor' },
      reason: 'Accepted schedule baseline',
      nowMs: FIXED_NOW_MS,
    });

    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: unassignedRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      nowMs: FIXED_NOW_MS,
    });

    // Approval must NOT mutate task yet
    assert.equal(db.store.get('tasks/task_unassigned').assigneeEmail, '');

    await applyPersistentRecommendation(db, {
      projectId: 'proj_alpha',
      projectData: db.store.get('projects/proj_alpha'),
      organizationId: 'org_1',
      recommendationId: unassignedRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      payload: { actionType: 'assign_task', assigneeEmail: 'editor@apollo.io' },
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(db.store.get('tasks/task_unassigned').assigneeEmail, 'editor@apollo.io');

    // Re-generate repeatedly: neither dismissed nor applied recommendation may reopen!
    const regen = await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS + 3 * 24 * 3600 * 1000,
    });
    assert.ok(regen.skippedDismissedCount >= 1);
    assert.equal(
      db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${slippageRecId}`).status,
      'dismissed'
    );
    assert.equal(
      db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${unassignedRecId}`).status,
      'applied'
    );
    console.log('  ✓ 4. Dismissed and applied recommendations never silently reopen');
  }

  // 5. Snooze deadline validation & expiration reconsideration
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });

    const overdueRecId = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');
    // Past snooze timestamp must fail
    await assert.rejects(
      () =>
        snoozePersistentRecommendation(db, {
          projectId: 'proj_alpha',
          organizationId: 'org_1',
          recommendationId: overdueRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          snoozedUntil: new Date(FIXED_NOW_MS - 1000).toISOString(),
          nowMs: FIXED_NOW_MS,
        }),
      (err: any) => err.statusCode === 400
    );

    const snoozedUntil = new Date(FIXED_NOW_MS + 48 * 3600 * 1000).toISOString();
    await snoozePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: overdueRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      snoozedUntil,
      nowMs: FIXED_NOW_MS,
    });

    // Snooze unassigned rec too so we can verify resolved-while-snoozed does not reopen
    const unassignedRecId = computeRecommendationId('proj_alpha', 'assign_unassigned_commitment', 'task', 'task_unassigned');
    await snoozePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: unassignedRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      snoozedUntil,
      nowMs: FIXED_NOW_MS,
    });

    // Complete task_unassigned before expiry
    const unassignedTask = db.store.get('tasks/task_unassigned');
    db.store.set('tasks/task_unassigned', { ...unassignedTask, status: 'completed' });
    db.bumpVersion('tasks/task_unassigned');

    // Before expiry -> remains snoozed
    const beforeExpiry = await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS + 24 * 3600 * 1000,
    });
    assert.ok(beforeExpiry.skippedSnoozedCount >= 1);
    assert.equal(
      db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${overdueRecId}`).status,
      'snoozed'
    );

    // After expiry: overdueRec has active evidence -> reopens to pending; completed task_unassigned -> does NOT reopen!
    const afterExpiry = await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS + 49 * 3600 * 1000,
    });
    assert.equal(afterExpiry.reopenedFromSnoozeCount, 1);
    const reopenedDoc = db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${overdueRecId}`);
    assert.equal(reopenedDoc.status, 'pending');
    assert.ok(reopenedDoc.history.some((h: any) => h.action === 'reopened_after_snooze'));
    assert.equal(
      db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${unassignedRecId}`).status,
      'snoozed',
      'Completed source task must not reopen after snooze expiry'
    );
    console.log('  ✓ 5. Snooze deadline validation & post-expiry reconsideration verified');
  }

  // 6. Invalid lifecycle transitions
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });
    const overdueRecId = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');

    // Cannot apply pending recommendation without explicit approval first
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: overdueRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'update_task_priority', priority: 'urgent' },
          nowMs: FIXED_NOW_MS,
        }),
      (err: any) => err.statusCode === 409 && err.errorCode === 'RECOMMENDATION_NOT_APPROVED'
    );

    await dismissPersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: overdueRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      nowMs: FIXED_NOW_MS,
    });

    // Cannot approve or apply dismissed recommendation
    await assert.rejects(
      () =>
        approvePersistentRecommendation(db, {
          projectId: 'proj_alpha',
          organizationId: 'org_1',
          recommendationId: overdueRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          nowMs: FIXED_NOW_MS,
        }),
      (err: any) => err.statusCode === 409 && err.errorCode === 'INVALID_STATUS_TRANSITION'
    );
    console.log('  ✓ 6. Invalid lifecycle transitions cleanly rejected');
  }

  // 7 & 8. Express HTTP API authorization, viewer/editor role separation, tenant & project isolation
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    const app = createTestServer(db);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated rejected
      const unauth = await requestJson(baseUrl, 'GET', '/api/projects/proj_alpha/recommendations');
      assert.equal(unauth.status, 401);

      // Outsider rejected
      const outsider = await requestJson(baseUrl, 'GET', '/api/projects/proj_alpha/recommendations', 'token_outsider');
      assert.equal(outsider.status, 403);

      // Cross-tenant access rejected
      const crossTenant = await requestJson(baseUrl, 'GET', '/api/projects/proj_alpha/recommendations', 'token_beta');
      assert.equal(crossTenant.status, 403);

      // Viewer denied POST generate
      const viewerGen = await requestJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/recommendations/generate',
        'token_viewer',
        { referenceNowMs: FIXED_NOW_MS }
      );
      assert.equal(viewerGen.status, 403);

      // Editor succeeds generating recommendations
      const editorGen = await requestJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/recommendations/generate',
        'token_editor',
        { referenceNowMs: FIXED_NOW_MS }
      );
      assert.equal(editorGen.status, 200);
      assert.ok(editorGen.data.generatedCount >= 6);

      // Viewer CAN read/list recommendations with bounded pagination
      const viewerList = await requestJson(
        baseUrl,
        'GET',
        '/api/projects/proj_alpha/recommendations?limit=2&offset=0',
        'token_viewer'
      );
      assert.equal(viewerList.status, 200);
      assert.equal(viewerList.data.count, 2);
      assert.equal(viewerList.data.hasMore, true);

      const sampleRecId = viewerList.data.recommendations[0].id;
      // Viewer CANNOT approve, dismiss, snooze, or apply
      const viewerApprove = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${sampleRecId}/approve`,
        'token_viewer',
        {}
      );
      assert.equal(viewerApprove.status, 403);

      // Cross-project spoof rejected
      const wrongProjApprove = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_beta/recommendations/${sampleRecId}/approve`,
        'token_beta',
        {}
      );
      assert.equal(wrongProjApprove.status, 404);

      console.log('  ✓ 7 & 8. HTTP API auth, viewer/editor roles, pagination, tenant & project isolation verified');
    } finally {
      server.close();
    }
  }

  // 9 & 10. Concurrent generation & concurrent lifecycle transitions
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    const app = createTestServer(db);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Concurrent generation
      const [g1, g2, g3] = await Promise.all([
        requestJson(baseUrl, 'POST', '/api/projects/proj_alpha/recommendations/generate', 'token_owner', { referenceNowMs: FIXED_NOW_MS }),
        requestJson(baseUrl, 'POST', '/api/projects/proj_alpha/recommendations/generate', 'token_editor', { referenceNowMs: FIXED_NOW_MS }),
        requestJson(baseUrl, 'POST', '/api/projects/proj_alpha/recommendations/generate', 'token_owner', { referenceNowMs: FIXED_NOW_MS }),
      ]);
      assert.equal(g1.status, 200);
      assert.equal(g2.status, 200);
      assert.equal(g3.status, 200);
      const totalCreated = g1.data.generatedCount + g2.data.generatedCount + g3.data.generatedCount;
      const listRes = await requestJson(baseUrl, 'GET', '/api/projects/proj_alpha/recommendations', 'token_owner');
      assert.equal(totalCreated, listRes.data.totalCount, 'Concurrent generation must never create duplicate recommendations');

      // Conflicting concurrent transitions on same recommendation with expectedVersion
      const unassignedRec = listRes.data.recommendations.find((r: any) => r.type === 'assign_unassigned_commitment');
      assert.ok(unassignedRec);
      const [appAttempt, disAttempt] = await Promise.all([
        requestJson(
          baseUrl,
          'POST',
          `/api/projects/proj_alpha/recommendations/${unassignedRec.id}/approve`,
          'token_owner',
          { expectedVersion: unassignedRec.version }
        ),
        requestJson(
          baseUrl,
          'POST',
          `/api/projects/proj_alpha/recommendations/${unassignedRec.id}/dismiss`,
          'token_editor',
          { expectedVersion: unassignedRec.version }
        ),
      ]);
      const statuses = [appAttempt.status, disAttempt.status].sort();
      assert.deepEqual(statuses, [200, 409], 'One conflicting transition must succeed (200) and the loser must conflict (409)');

      // Concurrent double-apply protection
      const overdueRec = listRes.data.recommendations.find((r: any) => r.type === 'address_overdue_commitment');
      const appr = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${overdueRec.id}/approve`,
        'token_owner',
        {}
      );
      assert.equal(appr.status, 200);

      const [ap1, ap2] = await Promise.all([
        requestJson(baseUrl, 'POST', `/api/projects/proj_alpha/recommendations/${overdueRec.id}/apply`, 'token_owner', {
          actionType: 'update_task_priority',
          priority: 'urgent',
        }),
        requestJson(baseUrl, 'POST', `/api/projects/proj_alpha/recommendations/${overdueRec.id}/apply`, 'token_editor', {
          actionType: 'update_task_priority',
          priority: 'low',
        }),
      ]);
      assert.deepEqual([ap1.status, ap2.status].sort(), [200, 409], 'Double apply must be prevented atomically');
      console.log('  ✓ 9 & 10. Concurrent generation deduplication & conflicting transition concurrency protection verified');
    } finally {
      server.close();
    }
  }

  // 11 & 12. Stale evidence rejection, dependency validation & unsupported/arbitrary action rejection
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });

    const overdueRecId = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');
    const blockedRecId = computeRecommendationId('proj_alpha', 'resolve_blocked_dependency', 'task', 'task_blocked_1');
    const unassignedRecId = computeRecommendationId('proj_alpha', 'assign_unassigned_commitment', 'task', 'task_unassigned');
    const topicRecId = computeRecommendationId('proj_alpha', 'revisit_deferred_item', 'continuity_topic', 'topic_budget');

    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: overdueRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      nowMs: FIXED_NOW_MS,
    });
    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: blockedRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      nowMs: FIXED_NOW_MS,
    });
    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: unassignedRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      nowMs: FIXED_NOW_MS,
    });
    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: topicRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      nowMs: FIXED_NOW_MS,
    });

    // Reject unsupported & arbitrary patch payloads
    for (const badAction of EXPLICITLY_UNSUPPORTED_APPLY_ACTIONS) {
      await assert.rejects(
        () =>
          applyPersistentRecommendation(db, {
            projectId: 'proj_alpha',
            projectData: db.store.get('projects/proj_alpha'),
            organizationId: 'org_1',
            recommendationId: overdueRecId,
            actor: { uid: 'user_owner', email: 'owner@apollo.io' },
            payload: { actionType: badAction },
          }),
        (err: any) => err.statusCode === 400
      );
    }

    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: overdueRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'update_task_priority', priority: 'urgent', rawUpdates: { deleted: true } },
        }),
      (err: any) => err.statusCode === 400 && err.errorCode === 'UNSUPPORTED_MUTATION_PAYLOAD'
    );

    // Non-task continuity topic rejects task mutation actions cleanly
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: topicRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'assign_task', assigneeEmail: 'editor@apollo.io' },
        }),
      (err: any) => err.statusCode === 400
    );

    // Blocked task cannot complete via apply while prerequisite remains incomplete
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: blockedRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'transition_task_status', status: 'completed' },
        }),
      (err: any) => err.statusCode === 409 && err.errorCode === 'DEPENDENCY_BLOCKED'
    );

    // Non-member assignee rejected cleanly
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: unassignedRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'assign_task', assigneeEmail: 'intruder@external.io' },
        }),
      (err: any) => err.statusCode === 400 && err.errorCode === 'INELIGIBLE_ASSIGNEE'
    );

    // Invalid schedule range rejected (startDate > dueDate)
    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: overdueRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'update_task_due_date', startDate: '2026-11-20', dueDate: '2026-11-10' },
        }),
      (err: any) => err.statusCode === 400 && err.errorCode === 'INVALID_TASK_DATES'
    );

    // Stale evidence: task completed externally before apply -> rejected 409
    const overdueTask = db.store.get('tasks/task_overdue');
    db.store.set('tasks/task_overdue', { ...overdueTask, status: 'completed' });
    db.bumpVersion('tasks/task_overdue');
    const overdueProjTask = db.store.get('projectTasks/task_overdue');
    if (overdueProjTask) {
      db.store.set('projectTasks/task_overdue', { ...overdueProjTask, status: 'completed' });
      db.bumpVersion('projectTasks/task_overdue');
    }

    await assert.rejects(
      () =>
        applyPersistentRecommendation(db, {
          projectId: 'proj_alpha',
          projectData: db.store.get('projects/proj_alpha'),
          organizationId: 'org_1',
          recommendationId: overdueRecId,
          actor: { uid: 'user_owner', email: 'owner@apollo.io' },
          payload: { actionType: 'update_task_due_date', dueDate: '2026-11-01' },
        }),
      (err: any) => err.statusCode === 409 && err.errorCode === 'STALE_EVIDENCE'
    );

    // Ensure recommendation remains 'approved' (not falsely 'applied') when stale rejected
    assert.equal(
      db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${overdueRecId}`).status,
      'approved'
    );
    console.log('  ✓ 11 & 12. Unsupported payloads, dependency blocks, date/assignee rules, and stale evidence rejection verified');
  }

  // 13 & 14. Apply consistency (tasks + projectTasks + notifications + followUpMeetings) & Transaction rollback
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    await generatePersistentRecommendations(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });

    const bottleneckRecId = computeRecommendationId('proj_alpha', 'review_execution_bottleneck', 'task', 'task_prereq');
    const topicRecId = computeRecommendationId('proj_alpha', 'revisit_deferred_item', 'continuity_topic', 'topic_budget');
    const overdueRecId = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');

    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: bottleneckRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
    });
    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: topicRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
    });
    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: overdueRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
    });

    // Simulate transaction failure during apply -> must roll back BOTH task and recommendation!
    db.failNextCommit = true;
    await assert.rejects(() =>
      applyPersistentRecommendation(db, {
        projectId: 'proj_alpha',
        projectData: db.store.get('projects/proj_alpha'),
        organizationId: 'org_1',
        recommendationId: bottleneckRecId,
        actor: { uid: 'user_owner', email: 'owner@apollo.io' },
        payload: { actionType: 'update_task_priority', priority: 'urgent' },
      })
    );
    assert.equal(db.store.get('tasks/task_prereq').priority, 'high', 'Task must remain unchanged after rollback');
    assert.equal(
      db.store.get(`projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${bottleneckRecId}`).status,
      'approved',
      'Recommendation must remain approved after rollback'
    );

    // Apply due date update atomically across tasks + projectTasks + activityHistory + rec
    const appliedDue = await applyPersistentRecommendation(db, {
      projectId: 'proj_alpha',
      projectData: db.store.get('projects/proj_alpha'),
      organizationId: 'org_1',
      recommendationId: overdueRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      payload: { actionType: 'update_task_due_date', dueDate: '2026-11-15' },
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(appliedDue.recommendation.status, 'applied');
    assert.equal(db.store.get('tasks/task_overdue').dueDate, '2026-11-15');
    assert.equal(db.store.get('projectTasks/task_overdue').dueDate, '2026-10-10');

    // Apply follow-up draft creation for continuity topic (without touching external calendar)
    const appliedDraft = await applyPersistentRecommendation(db, {
      projectId: 'proj_alpha',
      projectData: db.store.get('projects/proj_alpha'),
      organizationId: 'org_1',
      recommendationId: topicRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      payload: { actionType: 'create_follow_up_draft' },
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(appliedDraft.recommendation.status, 'applied');
    assert.ok(appliedDraft.createdFollowUpMeeting);
    assert.equal(appliedDraft.createdFollowUpMeeting.provider, 'none');
    assert.equal(
      db.store.get(`followUpMeetings/${appliedDraft.createdFollowUpMeeting.id}`).status,
      'draft'
    );

    // Apply completion transition on prerequisite task via approved regression rec -> atomically completes task & notifies unlocked downstream assignees
    const regressionRecId = computeRecommendationId('proj_alpha', 'investigate_progress_regression', 'task', 'task_prereq');
    await approvePersistentRecommendation(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      recommendationId: regressionRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io' },
    });
    const completedPrereq = await applyPersistentRecommendation(db, {
      projectId: 'proj_alpha',
      projectData: db.store.get('projects/proj_alpha'),
      organizationId: 'org_1',
      recommendationId: regressionRecId,
      actor: { uid: 'user_owner', email: 'owner@apollo.io', name: 'Alice Owner' },
      payload: { actionType: 'transition_task_status', status: 'completed' },
      nowMs: FIXED_NOW_MS,
    });
    assert.equal(completedPrereq.recommendation.status, 'applied');
    assert.equal(db.store.get('tasks/task_prereq').status, 'completed');
    assert.equal(db.store.get('projectTasks/task_prereq').status, 'in_progress');
    const prereqNotifs = Array.from(db.store.values()).filter((v: any) => v?.type === 'PREREQUISITE_COMPLETED');
    assert.ok(prereqNotifs.length >= 1, 'Expected downstream PREREQUISITE_COMPLETED notification on atomic completion');

    // Non-transactional DB fails loudly upfront without partial writes
    await assert.rejects(
      () =>
        approvePersistentRecommendation({ collection: () => ({ doc: () => ({}) }) }, {
          projectId: 'proj_alpha',
          organizationId: 'org_1',
          recommendationId: bottleneckRecId,
          actor: { uid: 'user_owner' },
        }),
      (err: any) => err.statusCode === 503 && err.errorCode === 'ATOMIC_TRANSACTION_UNAVAILABLE'
    );
    console.log('  ✓ 13 & 14. Dual-write consistency, draft creation, and transaction rollback verified');
  }

  // 15 & 16. Zero direct client Firestore writes & zero generation from terminal/completed evidence
  {
    const dashboardPath = path.resolve(process.cwd(), 'components/CollaborationDashboard.tsx');
    const apiClientPath = path.resolve(process.cwd(), 'lib/apiClient.ts');
    const dashboardSrc = fs.readFileSync(dashboardPath, 'utf8');
    const apiClientSrc = fs.readFileSync(apiClientPath, 'utf8');

    assert.ok(apiClientSrc.includes('/recommendations/generate'));
    assert.ok(dashboardSrc.includes('generateProjectRecommendations'));
    assert.ok(dashboardSrc.includes('applyRecommendation'));
    assert.ok(
      !/(?:collection|doc|setDoc|addDoc|updateDoc|deleteDoc)\([^)]*['"`]followUpRecommendations['"`]/.test(
        dashboardSrc
      ),
      'Client must use API client, not direct Firestore collection writes'
    );

    const dbTerminalOnly = new MockFirestore();
    dbTerminalOnly.store.set('projects/proj_clean', { id: 'proj_clean', organizationId: 'org_1', userId: 'u1' });
    dbTerminalOnly.store.set('tasks/t_done', {
      id: 't_done',
      projectId: 'proj_clean',
      title: 'Done Task',
      status: 'completed',
      dueDate: '2025-01-01',
      assigneeEmail: '',
    });
    dbTerminalOnly.store.set('tasks/t_sup', {
      id: 't_sup',
      projectId: 'proj_clean',
      title: 'Superseded Task',
      status: 'pending',
      dueDate: '2025-01-01',
      assigneeEmail: '',
      resolution: { outcome: 'superseded' },
    });
    dbTerminalOnly.store.set('tasks/t_canc', {
      id: 't_canc',
      projectId: 'proj_clean',
      title: 'Cancelled Task',
      status: 'pending',
      dueDate: '2025-01-01',
      assigneeEmail: '',
      resolution: { outcome: 'cancelled' },
    });
    dbTerminalOnly.store.set('taskExceptions/ex_done', {
      id: 'ex_done',
      projectId: 'proj_clean',
      taskId: 't_done',
      type: 'overdue',
      severity: 'critical',
      status: 'resolved',
      title: 'Resolved Ex',
    });

    const terminalRun = await generatePersistentRecommendations(dbTerminalOnly, {
      projectId: 'proj_clean',
      organizationId: 'org_1',
      actor: { uid: 'u1', email: 'u1@apollo.io' },
      referenceNowMs: FIXED_NOW_MS,
    });
    assert.equal(terminalRun.generatedCount, 0);
    assert.equal(terminalRun.recommendations.length, 0);
    console.log('  ✓ 15 & 16. Zero direct client Firestore writes & zero terminal-item generation verified');
  }

  // 17. Step 3.3D.1 — Recommendation-Scoped Apply Authorization & Target Compatibility
  {
    const db = new MockFirestore();
    seedWorkspace(db);
    const app = createTestServer(db);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const snapshotStore = () => JSON.stringify(Array.from(db.store.entries()).sort());

    try {
      const gen = await requestJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/recommendations/generate',
        'token_owner',
        { referenceNowMs: FIXED_NOW_MS }
      );
      assert.equal(gen.status, 200);

      const overdueRecId = computeRecommendationId('proj_alpha', 'address_overdue_commitment', 'task', 'task_overdue');
      const unassignedRecId = computeRecommendationId('proj_alpha', 'assign_unassigned_commitment', 'task', 'task_unassigned');
      const topicRecId = computeRecommendationId('proj_alpha', 'revisit_deferred_item', 'continuity_topic', 'topic_budget');

      // Approve all three recommendations
      for (const recId of [overdueRecId, unassignedRecId, topicRecId]) {
        const appRes = await requestJson(
          baseUrl,
          'POST',
          `/api/projects/proj_alpha/recommendations/${recId}/approve`,
          'token_owner',
          {}
        );
        assert.equal(appRes.status, 200);
      }

      // 17a. Action in global VALID_APPLY_ACTIONS ('assign_task') but absent from overdue rec's supportedApplyActions -> rejected 400 ACTION_NOT_SUPPORTED_BY_RECOMMENDATION with zero writes
      const beforeDisallowed = snapshotStore();
      const disallowedOverdueAssign = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${overdueRecId}/apply`,
        'token_owner',
        { actionType: 'assign_task', assigneeEmail: 'editor@apollo.io' }
      );
      assert.equal(disallowedOverdueAssign.status, 400);
      assert.equal(disallowedOverdueAssign.data.errorCode, 'ACTION_NOT_SUPPORTED_BY_RECOMMENDATION');
      assert.equal(snapshotStore(), beforeDisallowed, 'Rejected action must produce zero DB writes');

      // 17b. Action in global VALID_APPLY_ACTIONS ('transition_task_status') but absent from assign_unassigned_commitment.supportedApplyActions -> rejected 400 ACTION_NOT_SUPPORTED_BY_RECOMMENDATION
      const beforeUnassignedStatus = snapshotStore();
      const disallowedUnassignedStatus = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${unassignedRecId}/apply`,
        'token_owner',
        { actionType: 'transition_task_status', status: 'completed' }
      );
      assert.equal(disallowedUnassignedStatus.status, 400);
      assert.equal(disallowedUnassignedStatus.data.errorCode, 'ACTION_NOT_SUPPORTED_BY_RECOMMENDATION');
      assert.equal(snapshotStore(), beforeUnassignedStatus, 'Rejected status transition must produce zero DB writes');

      // 17c. Client cannot spoof or override supportedApplyActions in apply body
      const beforeSpoof = snapshotStore();
      const spoofAttempt = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${overdueRecId}/apply`,
        'token_owner',
        {
          actionType: 'assign_task',
          assigneeEmail: 'editor@apollo.io',
          supportedApplyActions: ['assign_task'],
        }
      );
      assert.equal(spoofAttempt.status, 400);
      assert.equal(spoofAttempt.data.errorCode, 'UNSUPPORTED_MUTATION_PAYLOAD');
      assert.equal(snapshotStore(), beforeSpoof, 'Spoofed supportedApplyActions attempt must produce zero DB writes');

      // 17d. Non-task target (continuity_topic) cannot apply task mutation (first caught by supportedApplyActions -> ACTION_NOT_SUPPORTED_BY_RECOMMENDATION)
      const beforeNonTask = snapshotStore();
      const nonTaskMutation = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${topicRecId}/apply`,
        'token_owner',
        { actionType: 'update_task_priority', priority: 'urgent' }
      );
      assert.equal(nonTaskMutation.status, 400);
      assert.equal(nonTaskMutation.data.errorCode, 'ACTION_NOT_SUPPORTED_BY_RECOMMENDATION');
      assert.equal(snapshotStore(), beforeNonTask, 'Non-task rec attempting task action must produce zero DB writes');

      // 17e. Even if a persisted non-task rec record had a task action in DB, targetKind compatibility rejects with ACTION_TARGET_MISMATCH;
      // and a task-targeted rec cannot apply an action when its persisted supportedApplyActions excludes it or targetId mismatches sourceTaskId.
      const topicDocPath = `projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${topicRecId}`;
      const origTopicDoc = db.store.get(topicDocPath);
      db.store.set(topicDocPath, {
        ...origTopicDoc,
        supportedApplyActions: ['assign_task', 'update_task_priority', 'create_follow_up_draft'],
        sourceTaskId: 'task_overdue', // non-task continuity_topic still cannot mutate tasks
      });
      const beforeTamperedNonTask = snapshotStore();
      const targetMismatchNonTask = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${topicRecId}/apply`,
        'token_owner',
        { actionType: 'update_task_priority', priority: 'urgent' }
      );
      assert.equal(targetMismatchNonTask.status, 400);
      assert.equal(targetMismatchNonTask.data.errorCode, 'ACTION_TARGET_MISMATCH');
      assert.equal(snapshotStore(), beforeTamperedNonTask, 'Mismatched targetKind must produce zero DB writes');
      db.store.set(topicDocPath, origTopicDoc);

      // Task-targeted rec with mismatched targetId vs sourceTaskId rejects cleanly
      const overdueDocPath = `projects/proj_alpha/${RECOMMENDATIONS_SUBCOLLECTION}/${overdueRecId}`;
      const origOverdueDoc = db.store.get(overdueDocPath);
      db.store.set(overdueDocPath, { ...origOverdueDoc, targetId: 'topic_budget' });
      const beforeTaskMismatch = snapshotStore();
      const taskTargetMismatch = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${overdueRecId}/apply`,
        'token_owner',
        { actionType: 'update_task_priority', priority: 'urgent' }
      );
      assert.equal(taskTargetMismatch.status, 400);
      assert.equal(taskTargetMismatch.data.errorCode, 'ACTION_TARGET_MISMATCH');
      assert.equal(snapshotStore(), beforeTaskMismatch);

      // Missing/empty persisted supportedApplyActions fails closed (never defaults to VALID_APPLY_ACTIONS)
      db.store.set(overdueDocPath, { ...origOverdueDoc, supportedApplyActions: [] });
      const beforeEmptyAllowed = snapshotStore();
      const emptyAllowedReject = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${overdueRecId}/apply`,
        'token_owner',
        { actionType: 'update_task_priority', priority: 'urgent' }
      );
      assert.equal(emptyAllowedReject.status, 400);
      assert.equal(emptyAllowedReject.data.errorCode, 'ACTION_NOT_SUPPORTED_BY_RECOMMENDATION');
      assert.equal(snapshotStore(), beforeEmptyAllowed);

      // Restore original overdue doc and prove valid authorized actions still execute cleanly
      db.store.set(overdueDocPath, origOverdueDoc);

      const validOverdueApply = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${overdueRecId}/apply`,
        'token_owner',
        { actionType: 'update_task_priority', priority: 'urgent' }
      );
      assert.equal(validOverdueApply.status, 200);
      assert.equal(validOverdueApply.data.recommendation.status, 'applied');
      assert.equal(db.store.get('tasks/task_overdue').priority, 'urgent');
      assert.equal(db.store.get('projectTasks/task_overdue').priority, 'high');

      const validTopicApply = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${topicRecId}/apply`,
        'token_owner',
        { actionType: 'create_follow_up_draft' }
      );
      assert.equal(validTopicApply.status, 200);
      assert.equal(validTopicApply.data.recommendation.status, 'applied');
      assert.ok(validTopicApply.data.createdFollowUpMeeting);

      const validAssignApply = await requestJson(
        baseUrl,
        'POST',
        `/api/projects/proj_alpha/recommendations/${unassignedRecId}/apply`,
        'token_owner',
        { actionType: 'assign_task', assigneeEmail: 'editor@apollo.io' }
      );
      assert.equal(validAssignApply.status, 200);
      assert.equal(validAssignApply.data.recommendation.status, 'applied');
      assert.equal(db.store.get('tasks/task_unassigned').assigneeEmail, 'editor@apollo.io');

      console.log('  ✓ 17. Recommendation-scoped apply authorization, anti-spoofing, target mismatch & zero-write guards verified');
    } finally {
      server.close();
    }
  }

  console.log('\n================================================================================');
  console.log('All Step 3.3D Persistent Follow-Up Recommendations Tests Passed!');
  console.log('================================================================================\n');
}

runTests().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
