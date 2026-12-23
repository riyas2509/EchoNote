/**
 * Test Suite: Step 3.3E — Continuity-Aware Follow-Up Agenda Generation
 *
 * All tests run strictly against in-memory MockFirestore + Express (no live Firestore or emulator).
 */

import { strict as assert } from 'assert';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { AddressInfo } from 'net';
import {
  ALL_AGENDA_CATEGORIES,
  buildContinuityAwareAgenda,
  generateFollowUpAgendaPreview,
  saveFollowUpDraftAgenda,
  updateDraftManualAgenda,
  registerFollowUpAgendaRoutes,
} from '../lib/followUpAgendaService.ts';
import { FollowUpRecommendationRecord } from '../types.ts';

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

  commit() {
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
  }
}

class MockFirestore {
  public store = new Map<string, any>();
  public versions = new Map<string, number>();

  getVersion(path: string): number {
    return this.versions.get(path) || 0;
  }
  bumpVersion(path: string): void {
    this.versions.set(path, (this.versions.get(path) || 0) + 1);
  }
  collection(name: string) {
    return new MockCollectionReference(this, name);
  }
  async runTransaction<T>(fn: (tx: MockTransaction) => Promise<T>): Promise<T> {
    const tx = new MockTransaction(this);
    const res = await fn(tx);
    tx.commit();
    return res;
  }
}

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as any)) {
      deepFreeze(val);
    }
  }
  return obj;
}

const REF_DATE = '2026-10-20';
const REF_NOW_MS = Date.UTC(2026, 9, 20, 23, 59, 59, 999);

function buildFullFixtureTasks() {
  return [
    // 1. critical_overdue (19 days overdue) + blocked + pending rec + slippage (tests consolidation into 1 item!)
    {
      id: 't_crit_consolidated',
      projectId: 'proj_alpha',
      title: 'Rotate Production TLS Keys',
      status: 'in_progress',
      priority: 'urgent',
      dueDate: '2026-10-01',
      assigneeEmail: 'editor@apollo.io',
      assigneeId: 'user_editor',
      prerequisiteTaskIds: ['t_bottleneck_prereq'],
      sourceRecordingId: 'rec_prior_1',
      sourceMeetingSessionId: 'sess_prior_1',
      activityHistory: [
        { id: 's1', action: 'due_date_set', timestamp: '2026-09-20T10:00:00Z', previousDueDate: '2026-09-25', newDueDate: '2026-09-28', details: '' },
        { id: 's2', action: 'due_date_set', timestamp: '2026-09-27T10:00:00Z', previousDueDate: '2026-09-28', newDueDate: '2026-10-01', details: '' },
      ],
    },
    // 2. Non-critical ordinary overdue task (2 days overdue, medium priority -> NOT critical_overdue!)
    {
      id: 't_ordinary_overdue',
      projectId: 'proj_alpha',
      title: 'Update API Changelog',
      status: 'pending',
      priority: 'medium',
      dueDate: '2026-10-18',
      assigneeEmail: 'editor@apollo.io',
      assigneeId: 'user_editor',
    },
    // 3. blocked_dependencies (with incomplete prereq)
    {
      id: 't_blocked',
      projectId: 'proj_alpha',
      title: 'Launch Telemetry Agent',
      status: 'pending',
      priority: 'high',
      dueDate: '2026-10-26',
      assigneeEmail: 'owner@apollo.io',
      assigneeId: 'user_owner',
      prerequisiteTaskIds: ['t_bottleneck_prereq'],
    },
    // 4. execution_bottlenecks (prereq blocking t_crit_consolidated + t_blocked)
    {
      id: 't_bottleneck_prereq',
      projectId: 'proj_alpha',
      title: 'Approve HSM Key Policy',
      status: 'pending',
      priority: 'high',
      dueDate: '2026-10-22',
      assigneeEmail: 'owner@apollo.io',
      assigneeId: 'user_owner',
    },
    // 5. repeated_deferrals (deferred twice in continuity)
    {
      id: 't_deferred',
      projectId: 'proj_alpha',
      title: 'Finalize Archive Retention',
      status: 'pending',
      priority: 'medium',
      dueDate: '2026-10-29',
      assigneeEmail: 'editor@apollo.io',
      assigneeId: 'user_editor',
      revisitedMeetingIds: ['rec_prior_1', 'rec_prior_2'],
    },
    // 6. unassigned_commitments
    {
      id: 't_unassigned',
      projectId: 'proj_alpha',
      title: 'Prepare Security Questionnaire',
      status: 'pending',
      priority: 'medium',
      dueDate: '2026-10-25',
      assigneeEmail: '',
      assigneeId: '',
    },
    // 7. deadline_slippage (repeated slippage, not yet due)
    {
      id: 't_slippage',
      projectId: 'proj_alpha',
      title: 'Migrate Legacy Webhooks',
      status: 'in_progress',
      priority: 'medium',
      dueDate: '2026-10-30',
      assigneeEmail: 'editor@apollo.io',
      assigneeId: 'user_editor',
      activityHistory: [
        { id: 'sl1', action: 'due_date_set', timestamp: '2026-10-05T10:00:00Z', previousDueDate: '2026-10-22', newDueDate: '2026-10-26', details: '' },
        { id: 'sl2', action: 'due_date_set', timestamp: '2026-10-12T10:00:00Z', previousDueDate: '2026-10-26', newDueDate: '2026-10-30', details: '' },
      ],
    },
    // 8. progress_regressions (completed in snapshot 1 -> pending in snapshot 2)
    {
      id: 't_regression',
      projectId: 'proj_alpha',
      title: 'Verify Audit Export Checksum',
      status: 'pending',
      priority: 'high',
      dueDate: '2026-10-24',
      assigneeEmail: 'editor@apollo.io',
      assigneeId: 'user_editor',
    },
    // 9. pending_recommendations only (task has active exception rec but no direct signal/risk)
    {
      id: 't_pending_rec_only',
      projectId: 'proj_alpha',
      title: 'Coordinate Legal Addendum',
      status: 'in_progress',
      priority: 'low',
      dueDate: '2026-11-15',
      assigneeEmail: 'editor@apollo.io',
      assigneeId: 'user_editor',
    },
    // 10. Excluded terminal tasks (completed, superseded, cancelled)
    {
      id: 't_done',
      projectId: 'proj_alpha',
      title: 'Done Task Should Not Appear',
      status: 'completed',
      dueDate: '2026-09-01',
      assigneeEmail: '',
    },
    {
      id: 't_superseded',
      projectId: 'proj_alpha',
      title: 'Superseded Task Should Not Appear',
      status: 'pending',
      dueDate: '2026-09-01',
      assigneeEmail: '',
      resolution: { outcome: 'superseded' },
    },
    {
      id: 't_cancelled',
      projectId: 'proj_alpha',
      title: 'Cancelled Task Should Not Appear',
      status: 'pending',
      dueDate: '2026-09-01',
      assigneeEmail: '',
      resolution: { outcome: 'cancelled' },
    },
    // 11. Task originating from the excluded target meeting -> must NOT appear
    {
      id: 't_from_target_meeting',
      projectId: 'proj_alpha',
      title: 'Task From Target Meeting',
      status: 'pending',
      dueDate: '2026-10-10',
      assigneeEmail: '',
      sourceRecordingId: 'rec_target',
    },
  ];
}

function buildFixtureMeetings() {
  return {
    recordings: [
      {
        id: 'rec_prior_1',
        projectId: 'proj_alpha',
        organizationId: 'org_1',
        meetingSessionId: 'sess_prior_1',
        title: 'Sprint Review #1',
        createdAt: '2026-10-05T10:00:00.000Z',
        unifiedIntelligence: {
          unresolvedTopics: [
            { id: 'topic_open', topic: 'Multi-region Failover Drill', reasonUnresolved: 'Need ops window' },
            { id: 'topic_closed', topic: 'Closed Topic', reasonUnresolved: 'Resolved already' },
          ],
          decisions: [
            { id: 'dec_open', title: 'Adopt Zero-Downtime Schema Migrations' },
            { id: 'dec_closed', title: 'Closed Decision' },
          ],
        },
        executionTracker: {
          tasks: [{ taskId: 't_regression', status: 'completed', isProjectSnapshot: true }],
        },
      },
      {
        id: 'rec_prior_2',
        projectId: 'proj_alpha',
        organizationId: 'org_1',
        title: 'Mid-Sprint Check',
        createdAt: '2026-10-12T10:00:00.000Z',
        executionTracker: {
          tasks: [{ taskId: 't_regression', status: 'pending', isProjectSnapshot: true }],
        },
      },
      {
        id: 'rec_target',
        projectId: 'proj_alpha',
        organizationId: 'org_1',
        meetingSessionId: 'sess_target',
        title: 'Current Target Meeting',
        createdAt: '2026-10-19T10:00:00.000Z',
        unifiedIntelligence: {
          unresolvedTopics: [{ id: 'topic_from_target', topic: 'Topic Created In Target Meeting' }],
        },
      },
      {
        id: 'rec_future',
        projectId: 'proj_alpha',
        organizationId: 'org_1',
        title: 'Future Meeting After Ref Date',
        createdAt: '2026-11-05T10:00:00.000Z',
        unifiedIntelligence: {
          unresolvedTopics: [{ id: 'topic_future', topic: 'Future Topic Must Exclude' }],
        },
      },
    ],
    meetingSessions: [
      {
        id: 'sess_prior_1',
        projectId: 'proj_alpha',
        organizationId: 'org_1',
        recordingId: 'rec_prior_1', // Paired with rec_prior_1!
        title: 'Sprint Review #1 Session',
        actualStartTime: '2026-10-05T10:00:00.000Z',
      },
    ],
    continuityResolutions: [
      { id: 'cr_def_1', projectId: 'proj_alpha', taskId: 't_deferred', itemId: 'task_t_deferred', outcome: 'deferred', resolvedInMeetingId: 'rec_prior_1' },
      { id: 'cr_def_2', projectId: 'proj_alpha', taskId: 't_deferred', itemId: 'task_t_deferred', outcome: 'deferred', resolvedInMeetingId: 'rec_prior_2' },
      { id: 'cr_top_closed', projectId: 'proj_alpha', itemId: 'topic_closed', outcome: 'resolved' },
      { id: 'cr_dec_closed', projectId: 'proj_alpha', itemId: 'dec_closed', outcome: 'superseded' },
    ],
  };
}

function buildFixtureRecommendations(): FollowUpRecommendationRecord[] {
  const base = {
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    createdAt: '2026-10-15T10:00:00Z',
    updatedAt: '2026-10-15T10:00:00Z',
    createdBy: 'system:execution_intelligence',
    approval: null,
    dismissal: null,
    snooze: null,
    application: null,
    version: 1,
    history: [],
    sourceSignalIds: [],
    sourceRiskIds: [],
    sourceDecisionId: null,
    sourceContinuityItemId: null,
    sourceExceptionId: null,
    sourceMeetingId: 'rec_prior_1',
    sourceRecordingId: 'rec_prior_1',
    sourceMeetingSessionId: null,
    evidence: {},
    relevantDates: {},
    evidenceFingerprint: 'fp',
    dedupKey: 'dk',
    supportedApplyActions: ['create_follow_up_draft'],
    suggestedActionType: 'create_follow_up_draft',
  } as any;

  return [
    {
      ...base,
      id: 'rec_crit_pending',
      type: 'address_overdue_commitment',
      title: 'Recover TLS Key Rotation',
      factualTrigger: '19d overdue',
      explanation: '19d overdue',
      recommendedAction: 'Confirm new date',
      priority: 'urgent',
      severity: 'critical',
      status: 'pending',
      targetKind: 'task',
      targetId: 't_crit_consolidated',
      sourceTaskId: 't_crit_consolidated',
    },
    {
      ...base,
      id: 'rec_pending_only',
      type: 'review_exception',
      title: 'Review Legal Exception',
      factualTrigger: 'Open exception',
      explanation: 'Open exception',
      recommendedAction: 'Draft review',
      priority: 'medium',
      severity: 'medium',
      status: 'pending',
      targetKind: 'task',
      targetId: 't_pending_rec_only',
      sourceTaskId: 't_pending_rec_only',
    },
    {
      ...base,
      id: 'rec_snoozed_expired',
      type: 'review_exception',
      title: 'Reconsider Expired Snooze Rec',
      factualTrigger: 'Snooze elapsed',
      explanation: 'Reconsider',
      recommendedAction: 'Review now',
      priority: 'medium',
      severity: 'medium',
      status: 'snoozed',
      snooze: {
        snoozedByUid: 'user_owner',
        snoozedByEmail: 'owner@apollo.io',
        snoozedByName: 'Owner',
        snoozedAt: '2026-10-10T10:00:00Z',
        snoozedUntil: '2026-10-18T10:00:00Z', // Expired before REF_DATE 2026-10-20!
      },
      targetKind: 'exception',
      targetId: 'ex_standalone',
      sourceTaskId: null,
      sourceExceptionId: 'ex_standalone',
    },
    {
      ...base,
      id: 'rec_snoozed_active',
      type: 'review_exception',
      title: 'Active Snoozed Should Be Excluded',
      factualTrigger: 'Future snooze',
      explanation: 'Excluded',
      recommendedAction: 'Wait',
      priority: 'high',
      severity: 'high',
      status: 'snoozed',
      snooze: {
        snoozedByUid: 'user_owner',
        snoozedByEmail: 'owner@apollo.io',
        snoozedByName: 'Owner',
        snoozedAt: '2026-10-19T10:00:00Z',
        snoozedUntil: '2026-10-30T10:00:00Z', // Still in future relative to REF_DATE 2026-10-20!
      },
      targetKind: 'exception',
      targetId: 'ex_future_snooze',
      sourceTaskId: null,
      sourceExceptionId: 'ex_future_snooze',
    },
    {
      ...base,
      id: 'rec_dismissed',
      type: 'review_exception',
      title: 'Dismissed Should Be Excluded',
      factualTrigger: 'Dismissed',
      explanation: 'Dismissed',
      recommendedAction: 'None',
      priority: 'high',
      severity: 'high',
      status: 'dismissed',
      targetKind: 'exception',
      targetId: 'ex_dismissed',
      sourceTaskId: null,
      sourceExceptionId: 'ex_dismissed',
    },
    {
      ...base,
      id: 'rec_applied',
      type: 'review_exception',
      title: 'Applied Should Be Excluded',
      factualTrigger: 'Applied',
      explanation: 'Applied',
      recommendedAction: 'Done',
      priority: 'high',
      severity: 'high',
      status: 'applied',
      targetKind: 'exception',
      targetId: 'ex_applied',
      sourceTaskId: null,
      sourceExceptionId: 'ex_applied',
    },
  ];
}

function seedHttpDb(db: MockFirestore) {
  db.store.set('organizations/org_1', { id: 'org_1', name: 'Apollo', ownerId: 'user_owner', ownerEmail: 'owner@apollo.io' });
  db.store.set('organizations/org_2', { id: 'org_2', name: 'Beta', ownerId: 'user_beta', ownerEmail: 'beta@beta.io' });
  db.store.set('orgMembers/om_owner', { orgId: 'org_1', userId: 'user_owner', email: 'owner@apollo.io', role: 'owner', status: 'active' });
  db.store.set('orgMembers/om_viewer', { orgId: 'org_1', userId: 'user_viewer', email: 'viewer@apollo.io', role: 'viewer', status: 'active' });
  db.store.set('orgMembers/om_beta', { orgId: 'org_2', userId: 'user_beta', email: 'beta@beta.io', role: 'owner', status: 'active' });

  db.store.set('projects/proj_alpha', {
    id: 'proj_alpha',
    name: 'Apollo',
    organizationId: 'org_1',
    userId: 'user_owner',
    ownerEmail: 'owner@apollo.io',
  });
  db.store.set('projectMembers/user_viewer_proj_alpha', {
    projectId: 'proj_alpha',
    userId: 'user_viewer',
    email: 'viewer@apollo.io',
    role: 'viewer',
    status: 'active',
  });
  db.store.set('projects/proj_beta', {
    id: 'proj_beta',
    name: 'Beta',
    organizationId: 'org_2',
    userId: 'user_beta',
    ownerEmail: 'beta@beta.io',
  });

  for (const t of buildFullFixtureTasks()) {
    db.store.set(`tasks/${t.id}`, t);
  }
  const mData = buildFixtureMeetings();
  for (const r of mData.recordings) {
    db.store.set(`recordings/${r.id}`, r);
  }
  for (const s of mData.meetingSessions) {
    db.store.set(`meetingSessions/${s.id}`, s);
  }
  for (const cr of mData.continuityResolutions) {
    db.store.set(`continuityResolutions/${cr.id}`, cr);
  }
  for (const rec of buildFixtureRecommendations()) {
    db.store.set(`projects/proj_alpha/followUpRecommendations/${rec.id}`, rec);
  }

  // Confirmed/scheduled meeting that must NEVER be overwritten
  db.store.set('followUpMeetings/flw_scheduled', {
    id: 'flw_scheduled',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Scheduled Executive Sync',
    purpose: 'Confirm milestones',
    generatedAgenda: 'Locked executive agenda',
    status: 'scheduled',
    confirmedAt: '2026-10-14T10:00:00Z',
    relatedTaskIds: [],
    relatedExceptionIds: [],
    proposedParticipants: [],
    proposedStartTime: '2026-10-21T10:00:00Z',
    proposedEndTime: '2026-10-21T10:30:00Z',
    timezone: 'UTC',
    provider: 'none',
    history: [],
    createdBy: 'user_owner',
    creatorName: 'Owner',
    creatorEmail: 'owner@apollo.io',
    createdAt: '2026-10-14T10:00:00Z',
    updatedAt: '2026-10-14T10:00:00Z',
  });

  // Prior unresolved follow-up draft containing t_ordinary_overdue
  db.store.set('followUpMeetings/flw_prev_unresolved', {
    id: 'flw_prev_unresolved',
    projectId: 'proj_alpha',
    organizationId: 'org_1',
    title: 'Earlier Follow-Up',
    purpose: 'Previous check-in',
    generatedAgenda: 'Prev agenda',
    status: 'completed',
    relatedTaskIds: ['t_ordinary_overdue'],
    relatedExceptionIds: [],
    proposedParticipants: [],
    proposedStartTime: '2026-10-15T10:00:00Z',
    proposedEndTime: '2026-10-15T10:30:00Z',
    timezone: 'UTC',
    provider: 'none',
    history: [],
    createdBy: 'user_owner',
    creatorName: 'Owner',
    creatorEmail: 'owner@apollo.io',
    createdAt: '2026-10-15T10:00:00Z',
    updatedAt: '2026-10-15T10:00:00Z',
  });
}

function createTestServer(db: MockFirestore) {
  const app = express();
  app.use(express.json());
  const mockAuth = (req: any, res: any, next: any) => {
    const auth = req.headers.authorization;
    if (!auth) return res.status(401).json({ error: 'Unauthorized' });
    if (auth === 'Bearer token_owner') {
      req.user = { uid: 'user_owner', email: 'owner@apollo.io', displayName: 'Alice Owner', organizationId: 'org_1' };
    } else if (auth === 'Bearer token_viewer') {
      req.user = { uid: 'user_viewer', email: 'viewer@apollo.io', displayName: 'Cara Viewer', organizationId: 'org_1' };
    } else if (auth === 'Bearer token_beta') {
      req.user = { uid: 'user_beta', email: 'beta@beta.io', displayName: 'Beta Owner', organizationId: 'org_2' };
    } else {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  };
  registerFollowUpAgendaRoutes(app, db, mockAuth);
  return app;
}

async function reqJson(baseUrl: string, method: string, p: string, token?: string, body?: any) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 3.3E — Continuity-Aware Follow-Up Agenda Generation Test Suite');
  console.log('================================================================================\n');

  // 1 & 2. All 10 categories covered, deterministic ordering, non-critical ordinary overdue classification, zero input mutation
  {
    const tasks = deepFreeze(buildFullFixtureTasks());
    const meetings = deepFreeze(buildFixtureMeetings());
    const recs = deepFreeze(buildFixtureRecommendations());

    const agendaA = buildContinuityAwareAgenda({
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      tasks: [...tasks],
      recordings: [...meetings.recordings],
      meetingSessions: [...meetings.meetingSessions],
      continuityResolutions: [...meetings.continuityResolutions],
      recommendations: [...recs],
      targetMeetingId: 'rec_target',
      referenceDate: REF_DATE,
    });

    // Reverse inputs to prove permutation invariance & deterministic IDs/order
    const agendaB = buildContinuityAwareAgenda({
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      tasks: [...tasks].reverse(),
      recordings: [...meetings.recordings].reverse(),
      meetingSessions: [...meetings.meetingSessions].reverse(),
      continuityResolutions: [...meetings.continuityResolutions].reverse(),
      recommendations: [...recs].reverse(),
      targetMeetingId: 'rec_target',
      referenceDate: REF_DATE,
    });

    assert.equal(agendaA.agendaId, agendaB.agendaId);
    assert.deepEqual(
      agendaA.items.map((i) => ({ id: i.id, category: i.category, priorityTier: i.priorityTier })),
      agendaB.items.map((i) => ({ id: i.id, category: i.category, priorityTier: i.priorityTier }))
    );

    // Confirm EVERY supported category appears cleanly in this comprehensive scenario
    const seenCats = new Set(agendaA.items.map((i) => i.category));
    for (const expectedCat of ALL_AGENDA_CATEGORIES) {
      assert.ok(seenCats.has(expectedCat), `Expected category "${expectedCat}" to be produced`);
    }

    // Ordinary short overdue task (t_ordinary_overdue, 2d overdue, medium) must NOT be critical_overdue
    const ordinaryItem = agendaA.items.find((i) => i.sourceTaskId === 't_ordinary_overdue');
    assert.ok(ordinaryItem);
    assert.equal(ordinaryItem.category, 'unresolved_commitments');
    assert.notEqual(ordinaryItem.severity, 'critical');

    // Verify strictly non-decreasing priorityTier across sorted items
    for (let i = 1; i < agendaA.items.length; i++) {
      assert.ok(
        agendaA.items[i - 1].priorityTier <= agendaA.items[i].priorityTier,
        `Items out of tier order at index ${i}`
      );
    }

    console.log('  ✓ 1 & 2. All 10 agenda categories, deterministic IDs/ordering & zero mutation verified');
  }

  // 3, 4, 5, 6, 7. Consolidation, paired meeting dedup, target/future exclusion, terminal & recommendation filtering
  {
    const meetings = buildFixtureMeetings();
    const agenda = buildContinuityAwareAgenda({
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      tasks: buildFullFixtureTasks(),
      recordings: meetings.recordings,
      meetingSessions: meetings.meetingSessions,
      continuityResolutions: meetings.continuityResolutions,
      recommendations: buildFixtureRecommendations(),
      priorFollowUpMeetings: [
        {
          id: 'flw_prev_unresolved',
          projectId: 'proj_alpha',
          title: 'Prior Review',
          purpose: 'Check',
          generatedAgenda: '',
          reason: '',
          relatedTaskIds: ['t_ordinary_overdue'],
          relatedExceptionIds: [],
          proposedParticipants: [],
          proposedStartTime: '2026-10-14T10:00:00Z',
          proposedEndTime: '2026-10-14T10:30:00Z',
          timezone: 'UTC',
          status: 'completed',
          provider: 'none',
          history: [],
          createdBy: 'u1',
          creatorName: 'Owner',
          creatorEmail: 'owner@apollo.io',
          createdAt: '2026-10-14T10:00:00Z',
          updatedAt: '2026-10-14T10:00:00Z',
        },
      ],
      targetMeetingId: 'rec_target',
      referenceDate: REF_DATE,
    });

    // Consolidation: t_crit_consolidated has overdue + blocked + repeated slippage + pending rec -> MUST appear EXACTLY ONCE!
    const critOccurrences = agenda.items.filter((i) => i.sourceTaskId === 't_crit_consolidated');
    assert.equal(critOccurrences.length, 1, 'Overlapping signals for same task must consolidate into 1 item');
    const critItem = critOccurrences[0];
    assert.ok(critItem.supportingSignalIds.some((s) => s.startsWith('overdue_task')));
    assert.ok(critItem.supportingSignalIds.some((s) => s.startsWith('blocked_dependency')));
    assert.ok(critItem.relatedRecommendationIds.includes('rec_crit_pending'));

    // Paired rec_prior_1 + sess_prior_1 deduplicates to 1 canonical entry 'rec_prior_1'
    assert.deepEqual(critItem.sourceMeetingIds, ['rec_prior_1']);
    assert.ok(!agenda.sourceMeetingIds.includes('sess_prior_1'), 'Paired session ID must deduplicate into canonical recording ID');

    // Target meeting & future meeting topics/tasks strictly excluded
    assert.ok(!agenda.items.some((i) => i.sourceTaskId === 't_from_target_meeting'));
    assert.ok(!agenda.items.some((i) => i.sourceContinuityItemId === 'topic_from_target'));
    assert.ok(!agenda.items.some((i) => i.sourceContinuityItemId === 'topic_future'));
    assert.ok(!agenda.sourceMeetingIds.includes('rec_target'));
    assert.ok(!agenda.sourceMeetingIds.includes('rec_future'));

    // Completed, superseded, cancelled tasks & resolved/superseded topics/decisions strictly excluded
    assert.ok(!agenda.items.some((i) => i.sourceTaskId === 't_done'));
    assert.ok(!agenda.items.some((i) => i.sourceTaskId === 't_superseded'));
    assert.ok(!agenda.items.some((i) => i.sourceTaskId === 't_cancelled'));
    assert.ok(!agenda.items.some((i) => i.sourceContinuityItemId === 'topic_closed'));
    assert.ok(!agenda.items.some((i) => i.sourceDecisionId === 'dec_closed'));

    // Dismissed, applied, and unexpired snoozed recommendations excluded; expired snoozed included with reconsideredAfterSnooze
    const allLinkedRecIds = agenda.items.flatMap((i) => i.relatedRecommendationIds);
    assert.ok(!allLinkedRecIds.includes('rec_dismissed'));
    assert.ok(!allLinkedRecIds.includes('rec_applied'));
    assert.ok(!allLinkedRecIds.includes('rec_snoozed_active'));
    assert.ok(allLinkedRecIds.includes('rec_snoozed_expired'));
    const expiredItem = agenda.items.find((i) => i.relatedRecommendationIds.includes('rec_snoozed_expired'));
    assert.ok(expiredItem?.relatedRecommendationsMeta[0].reconsideredAfterSnooze);

    // Prior unresolved follow-up linkage preserved
    const ordItem = agenda.items.find((i) => i.sourceTaskId === 't_ordinary_overdue');
    assert.equal(ordItem?.previouslyIncludedInFollowUpId, 'flw_prev_unresolved');

    console.log('  ✓ 3-7. Consolidation, paired meeting dedup, exclusions, snooze expiry & continuity links verified');
  }

  // 8. Configurable item limits & bounded scan behavior
  {
    const db = new MockFirestore();
    seedHttpDb(db);
    // Seed 505 tasks to exceed MAX_SOURCE_SCAN_DOCS (500)
    for (let i = 0; i < 505; i++) {
      db.store.set(`tasks/t_bulk_${i}`, {
        id: `t_bulk_${i}`,
        projectId: 'proj_alpha',
        title: `Bulk Task ${i}`,
        status: 'pending',
        dueDate: '2026-10-10',
        assigneeEmail: 'editor@apollo.io',
      });
    }

    const bounded = await generateFollowUpAgendaPreview(db, {
      projectId: 'proj_alpha',
      organizationId: 'org_1',
      referenceDate: REF_DATE,
      maxItems: 5,
    });
    assert.equal(bounded.returnedItemCount, 5);
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.limitations.some((l) => l.includes('500')));
    console.log('  ✓ 8. Configurable limits and bounded source scans verified');
  }

  // 9, 10, 11, 12. Draft persistence, manual preservation, idempotent refresh, confirmed/scheduled protection, HTTP RBAC & tenant isolation
  {
    const db = new MockFirestore();
    seedHttpDb(db);
    const app = createTestServer(db);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Auth & tenant isolation checks
      assert.equal((await reqJson(baseUrl, 'GET', '/api/projects/proj_alpha/follow-ups/agenda-preview')).status, 401);
      assert.equal(
        (await reqJson(baseUrl, 'GET', '/api/projects/proj_alpha/follow-ups/agenda-preview', 'token_beta')).status,
        403
      );

      // Viewer can preview agenda (read-only) with zero DB mutations
      const storeBeforePreview = JSON.stringify(Array.from(db.store.entries()).sort());
      const viewerPrev = await reqJson(
        baseUrl,
        'GET',
        `/api/projects/proj_alpha/follow-ups/agenda-preview?referenceDate=${REF_DATE}&targetMeetingId=rec_target`,
        'token_viewer'
      );
      assert.equal(viewerPrev.status, 200);
      assert.equal(viewerPrev.data.persisted, false);
      assert.equal(JSON.stringify(Array.from(db.store.entries()).sort()), storeBeforePreview, 'Preview must not write to DB or mutate tasks/recs');

      // Viewer denied saving drafts
      const viewerSave = await reqJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/follow-ups/agenda',
        'token_viewer',
        { persistDraft: true, referenceDate: REF_DATE }
      );
      assert.equal(viewerSave.status, 403);

      // Owner persists a new draft with manual user-authored items & header (stays strictly 'draft')
      const created = await reqJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/follow-ups/agenda',
        'token_owner',
        {
          persistDraft: true,
          targetMeetingId: 'rec_target',
          referenceDate: REF_DATE,
          title: 'Sprint Recovery Agenda Draft',
          userAuthoredAgenda: 'Opening note: Keep Q4 SLA at 99.9%.',
          manualItems: [{ id: 'ag_manual_ceo', title: 'Discuss Q4 hiring freeze', notes: 'CEO item' }],
        }
      );
      assert.equal(created.status, 200);
      assert.equal(created.data.persisted, true);
      assert.equal(created.data.meeting.status, 'draft');
      assert.equal(created.data.meeting.provider, 'none');
      assert.equal(created.data.meeting.confirmedAt, null);
      const draftId = created.data.meeting.id;

      // Regenerate same draft idempotently -> preserves userAuthoredAgenda & manualItems without duplicating!
      const refreshed = await reqJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/follow-ups/agenda',
        'token_owner',
        {
          persistDraft: true,
          followUpDraftId: draftId,
          targetMeetingId: 'rec_target',
          referenceDate: REF_DATE,
        }
      );
      assert.equal(refreshed.status, 200);
      assert.equal(refreshed.data.meeting.id, draftId);
      assert.equal(refreshed.data.meeting.status, 'draft');
      assert.equal(refreshed.data.agenda.manualItems.length, 1);
      assert.equal(refreshed.data.agenda.manualItems[0].id, 'ag_manual_ceo');
      assert.ok(refreshed.data.meeting.generatedAgenda.includes('Discuss Q4 hiring freeze'));
      assert.ok(refreshed.data.meeting.generatedAgenda.includes('Keep Q4 SLA at 99.9%.'));

      // PATCH manual items preserves system-generated items cleanly
      const patched = await reqJson(
        baseUrl,
        'PATCH',
        `/api/projects/proj_alpha/follow-ups/${draftId}/agenda`,
        'token_owner',
        {
          manualItems: [
            { id: 'ag_manual_ceo', title: 'Discuss Q4 hiring freeze', notes: 'Updated note' },
            { id: 'ag_manual_sec', title: 'Review SOC2 timeline' },
          ],
        }
      );
      assert.equal(patched.status, 200);
      assert.equal(patched.data.meeting.structuredAgenda.manualItems.length, 2);
      assert.ok(patched.data.meeting.structuredAgenda.items.length > 0, 'System-generated items preserved on PATCH');

      // GET draft agenda (viewer allowed)
      const fetched = await reqJson(
        baseUrl,
        'GET',
        `/api/projects/proj_alpha/follow-ups/${draftId}/agenda`,
        'token_viewer'
      );
      assert.equal(fetched.status, 200);
      assert.equal(fetched.data.followUpId, draftId);

      // Refusal to overwrite confirmed/scheduled meeting agenda (409 Conflict)
      const lockedOverwrite = await reqJson(
        baseUrl,
        'POST',
        '/api/projects/proj_alpha/follow-ups/agenda',
        'token_owner',
        { persistDraft: true, followUpDraftId: 'flw_scheduled', referenceDate: REF_DATE }
      );
      assert.equal(lockedOverwrite.status, 409);
      assert.equal(lockedOverwrite.data.errorCode, 'MEETING_NOT_EDITABLE_DRAFT');
      assert.equal(db.store.get('followUpMeetings/flw_scheduled').generatedAgenda, 'Locked executive agenda');

      // Zero task mutations & zero notification dispatches & zero recommendation approvals occurred across all calls
      assert.equal(db.store.get('tasks/t_crit_consolidated').status, 'in_progress');
      assert.equal(db.store.get('projects/proj_alpha/followUpRecommendations/rec_crit_pending').status, 'pending');
      const notifs = Array.from(db.store.keys()).filter((k) => k.startsWith('notifications/'));
      assert.equal(notifs.length, 0);

      console.log('  ✓ 9-12. Draft lifecycle, manual preservation, idempotency, scheduled protection, RBAC & zero side-effects verified');
    } finally {
      server.close();
    }
  }

  // 13. Zero direct client Firestore writes for agenda
  {
    const dashboardSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/CollaborationDashboard.tsx'), 'utf8');
    const apiClientSrc = fs.readFileSync(path.resolve(process.cwd(), 'lib/apiClient.ts'), 'utf8');
    assert.ok(apiClientSrc.includes('/follow-ups/agenda-preview'));
    assert.ok(dashboardSrc.includes('previewFollowUpAgenda'));
    assert.ok(dashboardSrc.includes('generateOrSaveFollowUpAgenda'));
    assert.ok(!/(?:setDoc|addDoc|updateDoc)\([^)]*['"`]followUpMeetings['"`]/.test(dashboardSrc));
    console.log('  ✓ 13. Zero direct client Firestore agenda writes verified');
  }

  console.log('\n================================================================================');
  console.log('All Step 3.3E Continuity-Aware Follow-Up Agenda Generation Tests Passed!');
  console.log('================================================================================\n');
}

runTests().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
