/**
 * Test Suite: Step 3.2 — Meeting-to-Meeting Continuity & Unresolved Commitment Tracking
 *
 * Verifies:
 * 1. Retrieval of unresolved items from previous meetings.
 * 2. Strict exclusion of current meeting from its own prior-context results.
 * 3. Chronological multi-meeting sequencing within a project.
 * 4. Cross-project and tenant isolation boundaries (403/404).
 * 5. Pending and in-progress task carry-forward with full provenance.
 * 6. Exclusion of completed tasks from open commitments.
 * 7. Carried-forward deferred discussion topics from prior meeting intelligence.
 * 8. Preservation of original provenance (sourceMeetingId, sourceId, original dates, assignees).
 * 9. Idempotency & repeated retrieval without duplication.
 * 10. Explicit resolution, supersession, deferral, and cancellation handling.
 * 11. Authorization enforcement: VIEW can read continuity, only EDIT_CONTENT can resolve.
 * 12. No duplicate task creation when context is carried forward.
 * 13. Compatibility with Step 3.1C and Step 3.1D.
 */

import { strict as assert } from 'assert';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import crypto from 'crypto';
import { computeExecutionMetrics } from '../lib/executionMetrics.ts';

// ============================================================================
// Mock Database Classes
// ============================================================================

class MockDocSnapshot {
  constructor(public id: string, private _data: any, private _collRef?: any) { }
  get exists(): boolean { return this._data !== undefined && this._data !== null; }
  data(): any { return this._data ? JSON.parse(JSON.stringify(this._data)) : undefined; }
  get ref() { return this._collRef ? this._collRef.doc(this.id) : { id: this.id }; }
}

class MockQuerySnapshot {
  constructor(public docs: MockDocSnapshot[]) { }
  get empty(): boolean { return this.docs.length === 0; }
  get size(): number { return this.docs.length; }
}

class MockCollectionReference {
  constructor(public db: MockFirestore, public collectionName: string) { }

  doc(id?: string) {
    const collName = this.collectionName;
    const db = this.db;
    const docId = id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const path = `${collName}/${docId}`;
    const ref = {
      id: docId,
      path,
      get: async () => new MockDocSnapshot(docId, db.store.get(path), this),
      set: async (data: any, options?: { merge?: boolean }) => {
        if (options && options.merge) {
          const ex = db.store.get(path) || {};
          db.store.set(path, { ...ex, ...data });
        } else {
          db.store.set(path, { ...data });
        }
      },
      update: async (data: any) => {
        const ex = db.store.get(path);
        if (!ex) throw new Error(`Document ${path} does not exist`);
        db.store.set(path, { ...ex, ...data });
      },
      delete: async () => { db.store.delete(path); }
    };
    return ref;
  }

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collectionName, [{ field, op, val }]);
  }

  async get() {
    return new MockQuery(this.db, this.collectionName, []).get();
  }
}

class MockQuery {
  private _limit?: number;
  constructor(
    private db: MockFirestore,
    private collectionName: string,
    private filters: Array<{ field: string; op: string; val: any }>
  ) { }

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collectionName, [...this.filters, { field, op, val }]);
  }

  limit(n: number) {
    this._limit = n;
    return this;
  }

  async get(): Promise<MockQuerySnapshot> {
    const prefix = `${this.collectionName}/`;
    let docs: MockDocSnapshot[] = [];
    for (const [key, val] of this.db.store.entries()) {
      if (key.startsWith(prefix)) {
        const docId = key.slice(prefix.length);
        let matches = true;
        for (const f of this.filters) {
          const actual = val ? val[f.field] : undefined;
          if (f.op === '==' && actual !== f.val) { matches = false; break; }
          if (f.op === 'in' && Array.isArray(f.val) && !f.val.includes(actual)) { matches = false; break; }
          if (f.op === 'array-contains' && (!Array.isArray(actual) || !actual.includes(f.val))) { matches = false; break; }
        }
        if (matches) {
          docs.push(new MockDocSnapshot(docId, val));
        }
      }
    }
    if (this._limit !== undefined) {
      docs = docs.slice(0, this._limit);
    }
    return new MockQuerySnapshot(docs);
  }
}

class MockTransaction {
  private stagedWrites = new Map<string, any>();
  private stagedDeletes = new Set<string>();
  private readVersions = new Map<string, number>();
  private hasWritten = false;

  constructor(private db: MockFirestore) { }

  async get(queryOrDocRef: any): Promise<any> {
    if (this.hasWritten) {
      throw new Error("Firestore transactions require all reads to be executed before all writes.");
    }
    if (queryOrDocRef && queryOrDocRef.path) {
      const path = queryOrDocRef.path;
      this.readVersions.set(path, this.db.getVersion(path));
      const data = this.stagedWrites.has(path)
        ? this.stagedWrites.get(path)
        : this.db.store.get(path);
      return new MockDocSnapshot(queryOrDocRef.id, data, queryOrDocRef);
    }
    return await queryOrDocRef.get();
  }

  set(docRef: any, data: any, options?: { merge?: boolean }) {
    this.hasWritten = true;
    if (options && options.merge) {
      const base = this.stagedWrites.has(docRef.path)
        ? this.stagedWrites.get(docRef.path)
        : (this.db.store.get(docRef.path) || {});
      this.stagedWrites.set(docRef.path, { ...base, ...data });
    } else {
      this.stagedWrites.set(docRef.path, { ...data });
    }
    return this;
  }

  update(docRef: any, data: any) {
    this.hasWritten = true;
    const base = this.stagedWrites.has(docRef.path)
      ? this.stagedWrites.get(docRef.path)
      : (this.db.store.get(docRef.path) || {});
    this.stagedWrites.set(docRef.path, { ...base, ...data });
    return this;
  }

  delete(docRef: any) {
    this.hasWritten = true;
    this.stagedDeletes.add(docRef.path);
    this.stagedWrites.delete(docRef.path);
    return this;
  }

  commit(): void {
    if (this.db.failNextCommit) {
      this.db.failNextCommit = false;
      const failErr: any = new Error("TRANSACTION_COMMIT_FAILED: Simulated atomic write failure");
      failErr.code = 'COMMIT_FAILED';
      throw failErr;
    }
    for (const [path, ver] of this.readVersions.entries()) {
      if (this.db.getVersion(path) !== ver) {
        const conflictErr: any = new Error(`ABORTED: Document ${path} was concurrently modified.`);
        conflictErr.code = 'ABORTED';
        throw conflictErr;
      }
    }
    for (const [path, data] of this.stagedWrites.entries()) {
      this.db.store.set(path, data);
      this.db.bumpVersion(path);
    }
    for (const path of this.stagedDeletes) {
      this.db.store.delete(path);
      this.db.bumpVersion(path);
    }
  }
}

class MockFirestore {
  public store = new Map<string, any>();
  public versions = new Map<string, number>();
  public failNextCommit = false;
  public totalTransactionsRun = 0;

  getVersion(path: string): number {
    return this.versions.get(path) || 0;
  }

  bumpVersion(path: string): void {
    this.versions.set(path, (this.versions.get(path) || 0) + 1);
  }

  collection(name: string) {
    return new MockCollectionReference(this, name);
  }

  batch() {
    const ops: Array<() => Promise<void> | void> = [];
    return {
      set: (ref: any, data: any, options?: any) => {
        ops.push(async () => { await ref.set(data, options); });
        return this;
      },
      update: (ref: any, data: any) => {
        ops.push(async () => { await ref.update(data); });
        return this;
      },
      delete: (ref: any) => {
        ops.push(async () => { await ref.delete(); });
        return this;
      },
      commit: async () => {
        for (const op of ops) {
          await op();
        }
      }
    };
  }

  async runTransaction<T>(
    updateFunction: (transaction: MockTransaction) => Promise<T>,
    options?: { maxAttempts?: number }
  ): Promise<T> {
    const maxAttempts = options?.maxAttempts || 5;
    let attempt = 0;
    while (attempt < maxAttempts) {
      attempt++;
      this.totalTransactionsRun++;
      const tx = new MockTransaction(this);
      try {
        const result = await updateFunction(tx);
        tx.commit();
        return result;
      } catch (err: any) {
        if (err && err.code === 'ABORTED' && attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 10 * attempt));
          continue;
        }
        throw err;
      }
    }
    throw new Error("Transaction exceeded maximum retry attempts due to contention.");
  }
}

// ============================================================================
// Express App Setup for Step 3.2 Testing
// ============================================================================

async function setupTestApp() {
  const app = express();
  app.use(express.json());

  const mockDb = new MockFirestore();
  let currentUser: any = { uid: "user_owner_1", email: "owner@example.com", name: "Alice Owner", organizationId: "org_alpha" };

  const authMiddleware = (req: any, res: any, next: any) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized", message: "Missing or invalid authorization header." });
    }
    const token = authHeader.replace("Bearer ", "").trim();
    if (token === "unauthenticated") {
      return res.status(401).json({ error: "Unauthorized", message: "Token verification failed." });
    }
    if (token === "viewer") {
      req.user = { uid: "user_viewer_2", email: "viewer@example.com", name: "Bob Viewer", organizationId: "org_alpha" };
    } else if (token === "outsider") {
      req.user = { uid: "user_outsider_3", email: "outsider@other.com", name: "Charlie Outsider", organizationId: "org_beta" };
    } else {
      req.user = currentUser;
    }
    next();
  };

  const resolveAccess = async (user: any, projectId: string, reqPerm: 'VIEW' | 'EDIT_CONTENT') => {
    const projDoc = await mockDb.collection("projects").doc(projectId).get();
    if (!projDoc.exists) return { hasAccess: false, notFound: true };
    const pData = projDoc.data();

    // Tenant check
    if (pData.organizationId && user.organizationId && pData.organizationId !== user.organizationId) {
      return { hasAccess: false, tenantMismatch: true };
    }

    if (pData.userId === user.uid || pData.ownerEmail === user.email) {
      return { hasAccess: true, permissions: { canView: true, canEditContent: true }, project: pData };
    }
    const mem = (pData.members || []).find((m: any) => m.userId === user.uid || m.email === user.email);
    if (mem) {
      const isViewer = mem.role === 'viewer';
      if (reqPerm === 'EDIT_CONTENT' && isViewer) {
        return { hasAccess: false, permissions: { canView: true, canEditContent: false }, project: pData };
      }
      return { hasAccess: true, permissions: { canView: true, canEditContent: !isViewer }, project: pData };
    }
    return { hasAccess: false, permissions: { canView: false, canEditContent: false }, project: pData };
  };

  // 1. GET /api/projects/:projectId/meetings/:meetingId/continuity
  const handleGetContinuity = async (req: any, res: any) => {
    try {
      const { projectId, meetingId } = req.params;
      const targetMeetingId = meetingId || (typeof req.query.meetingId === 'string' ? req.query.meetingId.trim() : undefined);

      if (!projectId) {
        return res.status(400).json({ error: "Bad Request", message: "Project ID is required." });
      }

      const access = await resolveAccess(req.user, projectId, 'VIEW');
      if (!access.hasAccess) {
        if (access.notFound) return res.status(404).json({ error: "Not Found", message: "Project not found." });
        if (access.tenantMismatch) return res.status(403).json({ error: "Forbidden", message: "Tenant mismatch: Access denied across organization boundaries." });
        return res.status(403).json({ error: "Forbidden", message: "Access denied to project continuity context." });
      }

      let targetMeetingTime: number = Date.now();
      let targetMeetingRecordId: string | null = null;
      let targetMeetingSessionId: string | null = null;

      if (targetMeetingId) {
        let recDoc = await mockDb.collection("recordings").doc(targetMeetingId).get();
        let targetCollection = "recordings";
        if (!recDoc.exists) {
          recDoc = await mockDb.collection("transcriptions").doc(targetMeetingId).get();
          targetCollection = "transcriptions";
        }
        if (!recDoc.exists) {
          const sessDoc = await mockDb.collection("meetingSessions").doc(targetMeetingId).get();
          if (sessDoc.exists) {
            recDoc = sessDoc;
            targetCollection = "meetingSessions";
          }
        }

        if (!recDoc.exists) {
          return res.status(404).json({ error: "Not Found", message: "Source meeting recording not found." });
        }

        const rData = recDoc.data() || {};
        if (targetCollection === "meetingSessions") {
          targetMeetingSessionId = recDoc.id;
          targetMeetingRecordId = rData.recordingId || null;
        } else {
          targetMeetingRecordId = recDoc.id;
          targetMeetingSessionId = rData.meetingSessionId || null;
        }

        const pId = rData.projectId;
        const pIds = Array.isArray(rData.projectIds) ? rData.projectIds : [];
        if (pId !== projectId && !pIds.includes(projectId)) {
          return res.status(400).json({ error: "Bad Request", message: "Meeting is not associated with this project." });
        }

        // Tenant boundary enforcement
        if (rData.organizationId && req.user?.organizationId) {
          if (rData.organizationId !== req.user.organizationId) {
            return res.status(403).json({ error: "Forbidden", message: "Tenant mismatch: Access denied across organization boundaries." });
          }
        }

        const rawTime = rData.actualStartTime || rData.scheduledStartTime || rData.createdAt;
        if (rawTime) {
          const parsed = new Date(rawTime).getTime();
          if (!isNaN(parsed)) targetMeetingTime = parsed;
        }
      }

      // Query prior meetings
      const [snapRecPrimary, snapRecMulti, snapSessPrimary, snapSessMulti] = await Promise.all([
        mockDb.collection("recordings").where("projectId", "==", projectId).get(),
        mockDb.collection("recordings").where("projectIds", "array-contains", projectId).get(),
        mockDb.collection("meetingSessions").where("projectId", "==", projectId).get(),
        mockDb.collection("meetingSessions").where("projectIds", "array-contains", projectId).get()
      ]);

      const candidateMeetings = new Map<string, any>();
      for (const d of [...snapRecPrimary.docs, ...snapRecMulti.docs, ...snapSessPrimary.docs, ...snapSessMulti.docs]) {
        if (!candidateMeetings.has(d.id)) {
          candidateMeetings.set(d.id, { id: d.id, ...d.data() });
        }
      }

      const priorMeetings: Array<{ id: string; title: string; date: string | null }> = [];
      const meetingMetaMap = new Map<string, { id: string; title: string; date: string | null }>();

      for (const [mId, mData] of candidateMeetings.entries()) {
        if (targetMeetingId && (
          mId === targetMeetingId ||
          (targetMeetingRecordId && mId === targetMeetingRecordId) ||
          (targetMeetingSessionId && mId === targetMeetingSessionId)
        )) {
          continue; // Strict exclusion of current meeting!
        }

        const mDate = mData.actualStartTime || mData.scheduledStartTime || mData.createdAt || null;
        const mTime = mDate ? new Date(mDate).getTime() : 0;

        if (targetMeetingId && mTime > targetMeetingTime) {
          continue; // Exclude future meetings
        }

        const meta = { id: mId, title: mData.title || mData.fileName || "Prior Meeting", date: mDate };
        meetingMetaMap.set(mId, meta);
        priorMeetings.push(meta);
      }

      priorMeetings.sort((a, b) => {
        const tA = a.date ? new Date(a.date).getTime() : 0;
        const tB = b.date ? new Date(b.date).getTime() : 0;
        return tB - tA;
      });

      // Query tasks
      const tasksSnap = await mockDb.collection("tasks").where("projectId", "==", projectId).get();
      const rawTasks = tasksSnap.docs.map(d => ({ id: d.id, ...d.data() }));

      // Query continuity resolutions
      const resolutionsSnap = await mockDb.collection("continuityResolutions").where("projectId", "==", projectId).get();
      const resolvedItemsMap = new Map<string, any>();
      for (const d of resolutionsSnap.docs) {
        const rData = d.data();
        resolvedItemsMap.set(d.id, rData);
        if (rData.itemId) resolvedItemsMap.set(rData.itemId, rData);
      }

      const continuityItems: any[] = [];

      // A. Open Commitments and Blockers from Authoritative Tasks
      for (const task of rawTasks) {
        if (targetMeetingId) {
          const isCurrentMeetingTask = Boolean(
            (targetMeetingRecordId && task.sourceRecordingId === targetMeetingRecordId) ||
            (targetMeetingSessionId && task.sourceMeetingSessionId === targetMeetingSessionId) ||
            task.sourceRecordingId === targetMeetingId ||
            task.sourceMeetingSessionId === targetMeetingId
          );
          if (isCurrentMeetingTask) {
            continue; // Exclude tasks created by target meeting!
          }
        }

        if (task.status === 'completed') {
          continue; // Exclude completed tasks!
        }

        if (task.resolution && (task.resolution.outcome === 'resolved' || task.resolution.outcome === 'superseded' || task.resolution.outcome === 'cancelled')) {
          continue; // Exclude resolved/superseded tasks
        }

        const isBlocked = task.dependencyStatus === 'blocked' || (Array.isArray(task.blockingPrerequisites) && task.blockingPrerequisites.length > 0);
        const sourceMeetingId = task.sourceRecordingId || task.sourceMeetingSessionId || null;
        const meetingMeta = sourceMeetingId ? meetingMetaMap.get(sourceMeetingId) : null;

        continuityItems.push({
          id: `task_${task.id}`,
          type: isBlocked ? 'blocker' : 'open_commitment',
          title: task.title,
          description: task.description || '',
          sourceType: task.sourceType || 'task',
          sourceId: task.sourceDecisionId || task.sourceActionItem || task.id,
          sourceMeetingId,
          sourceMeetingTitle: meetingMeta?.title || (sourceMeetingId ? "Prior Meeting" : "Project Task"),
          sourceMeetingDate: meetingMeta?.date || task.createdAt || null,
          status: task.status || 'pending',
          priority: task.priority || 'medium',
          assignee: {
            name: task.assigneeName || (task.assigneeEmail ? task.assigneeEmail.split('@')[0] : 'Unassigned'),
            email: task.assigneeEmail || '',
            id: task.assigneeId || ''
          },
          dueDate: task.dueDate || null,
          startDate: task.startDate || null,
          createdAt: task.createdAt || null,
          taskId: task.id,
          prerequisiteTaskIds: Array.isArray(task.prerequisiteTaskIds) ? task.prerequisiteTaskIds : [],
          blockingPrerequisites: Array.isArray(task.blockingPrerequisites) ? task.blockingPrerequisites : [],
          revisitedMeetingIds: Array.isArray(task.revisitedMeetingIds) ? task.revisitedMeetingIds : [],
          resolution: task.resolution || null
        });
      }

      // B. Deferred Topics from Prior Meetings
      for (const priorM of priorMeetings) {
        const pData = candidateMeetings.get(priorM.id);
        if (!pData) continue;

        const intelligence = pData.unifiedIntelligence || pData.meetingIntelligence;
        const unresTopics = Array.isArray(intelligence?.unresolvedTopics) ? intelligence.unresolvedTopics : [];

        for (let idx = 0; idx < unresTopics.length; idx++) {
          const ut = unresTopics[idx];
          const rawTopicText = typeof ut === 'string' ? ut : (ut.topic || ut.context || '');
          if (!rawTopicText.trim()) continue;

          const topicKey = typeof ut === 'object' && ut.id ? ut.id : `topic_${priorM.id}_${idx}`;
          const resolutionKey = `${projectId}_${topicKey}`;

          if (resolvedItemsMap.has(topicKey) || resolvedItemsMap.has(resolutionKey)) {
            const resData = resolvedItemsMap.get(topicKey) || resolvedItemsMap.get(resolutionKey);
            if (resData.outcome === 'resolved' || resData.outcome === 'superseded' || resData.outcome === 'cancelled') {
              continue;
            }
          }

          continuityItems.push({
            id: `topic_${priorM.id}_${idx}`,
            type: 'deferred_topic',
            title: rawTopicText.trim(),
            description: typeof ut === 'object' ? [ut.context, ut.reasonUnresolved].filter(Boolean).join(' - ') : '',
            sourceType: 'unresolved_topic',
            sourceId: topicKey,
            sourceMeetingId: priorM.id,
            sourceMeetingTitle: priorM.title,
            sourceMeetingDate: priorM.date,
            status: 'deferred',
            priority: 'medium',
            createdAt: priorM.date,
            revisitedMeetingIds: []
          });
        }
      }

      const summary = {
        totalUnresolvedItems: continuityItems.length,
        openCommitmentsCount: continuityItems.filter(i => i.type === 'open_commitment').length,
        unresolvedDecisionsCount: continuityItems.filter(i => i.type === 'unresolved_decision').length,
        deferredTopicsCount: continuityItems.filter(i => i.type === 'deferred_topic').length,
        blockersCount: continuityItems.filter(i => i.type === 'blocker').length
      };

      return res.status(200).json({
        success: true,
        projectId,
        targetMeetingId: targetMeetingId || undefined,
        priorMeetingsCount: priorMeetings.length,
        summary,
        items: continuityItems,
        priorMeetings
      });
    } catch (err: any) {
      console.error("[Get Continuity Error]:", err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to retrieve meeting continuity." });
    }
  };

  app.get("/api/projects/:projectId/meetings/:meetingId/continuity", authMiddleware, handleGetContinuity);
  app.get("/api/projects/:projectId/continuity", authMiddleware, handleGetContinuity);

  // 2. POST /api/projects/:projectId/meetings/:meetingId/continuity/resolve
  app.post("/api/projects/:projectId/meetings/:meetingId/continuity/resolve", authMiddleware, async (req: any, res: any) => {
    try {
      const { projectId, meetingId } = req.params;
      const access = await resolveAccess(req.user, projectId, 'EDIT_CONTENT');
      if (!access.hasAccess || !access.permissions?.canEditContent) {
        if (access.notFound) return res.status(404).json({ error: "Not Found", message: "Project not found." });
        if (access.tenantMismatch) return res.status(403).json({ error: "Forbidden", message: "Tenant mismatch: Access denied across organization boundaries." });
        return res.status(403).json({ error: "Forbidden", message: "Permission denied: Only editors or administrators can resolve continuity items." });
      }

      // Validate target meeting existence, project association and tenant boundary
      let meetingDoc = await mockDb.collection("recordings").doc(meetingId).get();
      let targetColl = "recordings";
      if (!meetingDoc.exists) {
        meetingDoc = await mockDb.collection("transcriptions").doc(meetingId).get();
        targetColl = "transcriptions";
      }
      if (!meetingDoc.exists) {
        const sessDoc = await mockDb.collection("meetingSessions").doc(meetingId).get();
        if (sessDoc.exists) {
          meetingDoc = sessDoc;
          targetColl = "meetingSessions";
        }
      }

      if (!meetingDoc.exists) {
        return res.status(404).json({ error: "Not Found", message: "Target meeting recording not found." });
      }

      const meetingData = meetingDoc.data() || {};
      const primaryPid = meetingData.projectId;
      const multiPids = Array.isArray(meetingData.projectIds) ? meetingData.projectIds : [];
      if (primaryPid !== projectId && !multiPids.includes(projectId)) {
        return res.status(400).json({ error: "Bad Request", message: "Target meeting is not associated with this project." });
      }

      if (meetingData.organizationId && req.user?.organizationId) {
        if (meetingData.organizationId !== req.user.organizationId) {
          return res.status(403).json({ error: "Forbidden", message: "Tenant mismatch: Target meeting belongs to a different organization." });
        }
      }

      let targetMeetingRecordId: string | null = null;
      let targetMeetingSessionId: string | null = null;
      if (targetColl === "meetingSessions") {
        targetMeetingSessionId = meetingDoc.id;
        targetMeetingRecordId = meetingData.recordingId || null;
      } else {
        targetMeetingRecordId = meetingDoc.id;
        targetMeetingSessionId = meetingData.meetingSessionId || null;
      }

      const { itemId, taskId, outcome, notes, supersededByTaskId, supersededByDecisionId } = req.body || {};
      if (!itemId && !taskId) {
        return res.status(400).json({ error: "Bad Request", message: "Item ID or Task ID is required." });
      }

      const allowedOutcomes = ['unresolved', 'resolved', 'superseded', 'cancelled', 'deferred'];
      if (!outcome || !allowedOutcomes.includes(outcome)) {
        return res.status(400).json({ error: "Bad Request", message: `Invalid outcome "${outcome}".` });
      }

      const effectiveTaskId = taskId || (typeof itemId === 'string' && itemId.startsWith('task_') ? itemId.replace(/^task_/, '') : null);

      if (outcome === 'superseded' && supersededByTaskId && effectiveTaskId && supersededByTaskId === effectiveTaskId) {
        return res.status(400).json({ error: "Bad Request", message: "A task cannot be superseded by itself." });
      }

      // Require atomic transaction mechanism; fail before any write if unavailable
      if (typeof (mockDb as any).runTransaction !== 'function') {
        return res.status(500).json({
          error: "Internal Server Error",
          message: "Atomic persistence unavailable: Firestore transaction required for continuity resolution."
        });
      }

      const nowIso = new Date().toISOString();
      const updaterName = req.user.name || (req.user.email ? req.user.email.split('@')[0] : 'User');

      const resolutionData: any = {
        outcome,
        notes: notes || '',
        resolvedInMeetingId: meetingId,
        resolvedAt: nowIso,
        resolvedBy: req.user.email || req.user.uid
      };
      if (supersededByTaskId) resolutionData.supersededByTaskId = supersededByTaskId;
      if (supersededByDecisionId) resolutionData.supersededByDecisionId = supersededByDecisionId;

      if (effectiveTaskId) {
        const taskRef = mockDb.collection("tasks").doc(effectiveTaskId);
        const projectTaskRef = mockDb.collection("projectTasks").doc(effectiveTaskId);
        const resolutionDocId = `${projectId}_task_${effectiveTaskId}`;
        const resolutionRef = mockDb.collection("continuityResolutions").doc(resolutionDocId);

        const txResult = await mockDb.runTransaction(async (transaction: any) => {
          // --- ALL READS FIRST ---
          let succTaskSnap: any = null;
          let succProjTaskSnap: any = null;
          if (outcome === 'superseded' && supersededByTaskId) {
            succTaskSnap = await transaction.get(mockDb.collection("tasks").doc(supersededByTaskId));
            succProjTaskSnap = await transaction.get(mockDb.collection("projectTasks").doc(supersededByTaskId));
          }

          let succDecSnap: any = null;
          let succAltDecSnap: any = null;
          if (outcome === 'superseded' && supersededByDecisionId) {
            succDecSnap = await transaction.get(mockDb.collection("decisionHistory").doc(supersededByDecisionId));
            succAltDecSnap = await transaction.get(mockDb.collection("decisions").doc(supersededByDecisionId));
          }

          const taskSnap = await transaction.get(taskRef);
          const projTaskSnap = await transaction.get(projectTaskRef);

          // --- VALIDATIONS ON TRANSACTION SNAPSHOTS ---
          if (outcome === 'superseded' && supersededByTaskId) {
            const validSuccSnap = succTaskSnap?.exists ? succTaskSnap : succProjTaskSnap;
            if (!validSuccSnap || !validSuccSnap.exists) {
              return { errorStatus: 400, error: "Bad Request", message: "Superseding successor task not found." };
            }
            const succData = validSuccSnap.data() || {};
            if (succData.projectId !== projectId) {
              return { errorStatus: 403, error: "Forbidden", message: "Superseding successor task belongs to a different project." };
            }
            if (succData.organizationId && req.user?.organizationId && succData.organizationId !== req.user.organizationId) {
              return { errorStatus: 403, error: "Forbidden", message: "Tenant mismatch: Superseding task belongs to a different organization." };
            }
          }

          if (outcome === 'superseded' && supersededByDecisionId) {
            const validDecSnap = succDecSnap?.exists ? succDecSnap : succAltDecSnap;
            if (!validDecSnap || !validDecSnap.exists) {
              return { errorStatus: 400, error: "Bad Request", message: "Superseding successor decision not found." };
            }
            const decData = validDecSnap.data() || {};
            if (decData.projectId !== projectId) {
              return { errorStatus: 403, error: "Forbidden", message: "Superseding decision belongs to a different project." };
            }
            if (decData.organizationId && req.user?.organizationId && decData.organizationId !== req.user.organizationId) {
              return { errorStatus: 403, error: "Forbidden", message: "Tenant mismatch: Superseding decision belongs to a different organization." };
            }
          }

          const primaryTaskSnap = taskSnap.exists ? taskSnap : projTaskSnap;
          if (!primaryTaskSnap.exists) {
            return { errorStatus: 404, error: "Not Found", message: "Target project task not found." };
          }

          const taskData = primaryTaskSnap.data() || {};
          if (taskData.projectId !== projectId) {
            return { errorStatus: 403, error: "Forbidden", message: "Task does not belong to authorized project." };
          }
          if (taskData.organizationId && req.user?.organizationId && taskData.organizationId !== req.user.organizationId) {
            return { errorStatus: 403, error: "Forbidden", message: "Tenant mismatch: Task belongs to a different organization." };
          }

          const isCurrentMeetingTask = Boolean(
            (targetMeetingRecordId && taskData.sourceRecordingId === targetMeetingRecordId) ||
            (targetMeetingSessionId && taskData.sourceMeetingSessionId === targetMeetingSessionId) ||
            taskData.sourceRecordingId === meetingId ||
            taskData.sourceMeetingSessionId === meetingId
          );
          if (isCurrentMeetingTask) {
            return {
              errorStatus: 400,
              error: "Bad Request",
              message: "Cannot resolve a task in the same meeting where it originated. Continuity resolution only applies to items carried forward from prior meetings."
            };
          }

          if (taskData.resolution && ['resolved', 'superseded', 'cancelled'].includes(taskData.resolution.outcome)) {
            return {
              errorStatus: 400,
              error: "Bad Request",
              message: `Task has already been closed with resolution outcome: "${taskData.resolution.outcome}".`
            };
          }

          const existingRevisited = Array.isArray(taskData.revisitedMeetingIds) ? [...taskData.revisitedMeetingIds] : [];
          if (!existingRevisited.includes(meetingId)) existingRevisited.push(meetingId);

          const activities = Array.isArray(taskData.activityHistory) ? [...taskData.activityHistory] : [];
          activities.push({
            id: crypto.randomUUID().substring(0, 8),
            action: 'continuity_outcome',
            performedBy: updaterName,
            timestamp: nowIso,
            details: `Continuity item marked as ${outcome} in meeting context "${meetingId}"`
          });

          const taskUpdates: any = {
            revisitedMeetingIds: existingRevisited,
            resolution: resolutionData,
            activityHistory: activities,
            updatedAt: nowIso
          };

          if (outcome === 'resolved') {
            taskUpdates.status = 'completed';
          } else {
            taskUpdates.status = taskData.status || 'pending';
          }

          const continuityRecord = {
            id: resolutionDocId,
            projectId,
            itemId: `task_${effectiveTaskId}`,
            taskId: effectiveTaskId,
            ...resolutionData,
            createdAt: nowIso
          };

          // --- ALL WRITES AFTER READS ---
          const primaryWrite = taskSnap.exists ? taskUpdates : { ...taskData, ...taskUpdates };
          const mirrorWrite = projTaskSnap.exists ? taskUpdates : { ...taskData, ...taskUpdates };

          transaction.set(taskRef, primaryWrite, { merge: true });
          transaction.set(projectTaskRef, mirrorWrite, { merge: true });
          transaction.set(resolutionRef, continuityRecord, { merge: true });

          return {
            errorStatus: null,
            item: {
              id: `task_${effectiveTaskId}`,
              taskId: effectiveTaskId,
              status: taskUpdates.status,
              resolution: resolutionData,
              revisitedMeetingIds: existingRevisited
            }
          };
        });

        if (txResult.errorStatus) {
          return res.status(txResult.errorStatus).json({ error: txResult.error, message: txResult.message });
        }

        return res.status(200).json({
          success: true,
          message: `Continuity task successfully updated to ${outcome}.`,
          item: txResult.item
        });
      }

      // Non-task item (e.g. deferred topic)
      const itemKey = itemId || `item_${Date.now()}`;
      const resDocId = `${projectId}_${itemKey}`;
      const resRef = mockDb.collection("continuityResolutions").doc(resDocId);

      const nonTaskTxResult = await mockDb.runTransaction(async (transaction: any) => {
        let succTaskSnap: any = null;
        let succProjTaskSnap: any = null;
        if (outcome === 'superseded' && supersededByTaskId) {
          succTaskSnap = await transaction.get(mockDb.collection("tasks").doc(supersededByTaskId));
          succProjTaskSnap = await transaction.get(mockDb.collection("projectTasks").doc(supersededByTaskId));
        }

        let succDecSnap: any = null;
        let succAltDecSnap: any = null;
        if (outcome === 'superseded' && supersededByDecisionId) {
          succDecSnap = await transaction.get(mockDb.collection("decisionHistory").doc(supersededByDecisionId));
          succAltDecSnap = await transaction.get(mockDb.collection("decisions").doc(supersededByDecisionId));
        }

        await transaction.get(resRef);

        if (outcome === 'superseded' && supersededByTaskId) {
          const validSuccSnap = succTaskSnap?.exists ? succTaskSnap : succProjTaskSnap;
          if (!validSuccSnap || !validSuccSnap.exists) {
            return { errorStatus: 400, error: "Bad Request", message: "Superseding successor task not found." };
          }
          const succData = validSuccSnap.data() || {};
          if (succData.projectId !== projectId) {
            return { errorStatus: 403, error: "Forbidden", message: "Superseding successor task belongs to a different project." };
          }
          if (succData.organizationId && req.user?.organizationId && succData.organizationId !== req.user.organizationId) {
            return { errorStatus: 403, error: "Forbidden", message: "Tenant mismatch: Superseding task belongs to a different organization." };
          }
        }

        if (outcome === 'superseded' && supersededByDecisionId) {
          const validDecSnap = succDecSnap?.exists ? succDecSnap : succAltDecSnap;
          if (!validDecSnap || !validDecSnap.exists) {
            return { errorStatus: 400, error: "Bad Request", message: "Superseding successor decision not found." };
          }
          const decData = validDecSnap.data() || {};
          if (decData.projectId !== projectId) {
            return { errorStatus: 403, error: "Forbidden", message: "Superseding decision belongs to a different project." };
          }
          if (decData.organizationId && req.user?.organizationId && decData.organizationId !== req.user.organizationId) {
            return { errorStatus: 403, error: "Forbidden", message: "Tenant mismatch: Superseding decision belongs to a different organization." };
          }
        }

        transaction.set(resRef, {
          id: resDocId,
          projectId,
          itemId: itemKey,
          outcome,
          notes: notes || '',
          resolvedInMeetingId: meetingId,
          resolvedAt: nowIso,
          resolvedBy: req.user.email || req.user.uid,
          supersededByTaskId: supersededByTaskId || null,
          supersededByDecisionId: supersededByDecisionId || null,
          createdAt: nowIso
        }, { merge: true });

        return { errorStatus: null };
      });

      if (nonTaskTxResult.errorStatus) {
        return res.status(nonTaskTxResult.errorStatus).json({ error: nonTaskTxResult.error, message: nonTaskTxResult.message });
      }

      return res.status(200).json({
        success: true,
        message: `Continuity item successfully updated to ${outcome}.`,
        item: {
          id: itemKey,
          status: outcome,
          resolution: resolutionData
        }
      });
    } catch (err: any) {
      console.error("[Resolve Continuity Error]:", err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to resolve continuity item." });
    }
  });

  // 3. GET /api/projects/:projectId/tasks (Mirror server.ts using shared computeExecutionMetrics)
  app.get("/api/projects/:projectId/tasks", authMiddleware, async (req: any, res: any) => {
    try {
      const { projectId } = req.params;
      const access = await resolveAccess(req.user, projectId, 'VIEW');
      if (!access.hasAccess) {
        if (access.notFound) return res.status(404).json({ error: "Not Found", message: "Project not found." });
        return res.status(403).json({ error: "Forbidden", message: "Access denied." });
      }

      let tasksSnap = await mockDb.collection("tasks").where("projectId", "==", projectId).get();
      if (tasksSnap.empty) {
        tasksSnap = await mockDb.collection("projectTasks").where("projectId", "==", projectId).get();
      }

      const taskList = tasksSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const executionStats = computeExecutionMetrics(taskList);

      return res.status(200).json({
        success: true,
        projectId,
        tasks: taskList,
        executionStats
      });
    } catch (err: any) {
      return res.status(500).json({ error: "Internal Server Error", message: err.message });
    }
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return { server, baseUrl, mockDb, setUser: (u: any) => { currentUser = u; } };
}

// ============================================================================
// Test Runner
// ============================================================================

async function runContinuityTests() {
  console.log("================================================================================");
  console.log("Running Step 3.2 — Meeting Continuity & Unresolved Commitment Test Suite");
  console.log("================================================================================\n");

  const { server, baseUrl, mockDb, setUser } = await setupTestApp();

  try {
    // -------------------------------------------------------------------------
    // Setup Mock Data
    // -------------------------------------------------------------------------
    const projectIdA = "proj_alpha";
    const projectIdB = "proj_beta";

    mockDb.store.set(`projects/${projectIdA}`, {
      id: projectIdA,
      name: "Alpha Project",
      userId: "user_owner_1",
      ownerEmail: "owner@example.com",
      organizationId: "org_alpha",
      members: [
        { userId: "user_owner_1", email: "owner@example.com", role: "admin" },
        { userId: "user_viewer_2", email: "viewer@example.com", role: "viewer" }
      ]
    });

    mockDb.store.set(`projects/${projectIdB}`, {
      id: projectIdB,
      name: "Beta Project",
      userId: "user_outsider_3",
      ownerEmail: "outsider@other.com",
      organizationId: "org_beta",
      members: [
        { userId: "user_outsider_3", email: "outsider@other.com", role: "admin" }
      ]
    });

    // Meeting 1 (Oct 10) - Prior meeting with open commitments and deferred topic
    const meeting1Id = "rec_meeting_1";
    mockDb.store.set(`recordings/${meeting1Id}`, {
      id: meeting1Id,
      projectId: projectIdA,
      title: "Sprint 40 Planning",
      actualStartTime: "2026-10-10T10:00:00Z",
      createdAt: "2026-10-10T10:00:00Z",
      unifiedIntelligence: {
        unresolvedTopics: [
          {
            id: "ut_1",
            topic: "Database read replica provisioning",
            context: "Requires infrastructure team cost approval",
            reasonUnresolved: "Budget cap unconfirmed",
            suggestedAction: "Revisit with VP of Engineering next sprint"
          }
        ]
      }
    });

    // Meeting 2 (Oct 17) - Subsequent meeting
    const meeting2Id = "rec_meeting_2";
    mockDb.store.set(`recordings/${meeting2Id}`, {
      id: meeting2Id,
      projectId: projectIdA,
      title: "Sprint 41 Review & Sync",
      actualStartTime: "2026-10-17T10:00:00Z",
      createdAt: "2026-10-17T10:00:00Z"
    });

    // Meeting 3 (Oct 24) - Latest meeting
    const meeting3Id = "rec_meeting_3";
    mockDb.store.set(`recordings/${meeting3Id}`, {
      id: meeting3Id,
      projectId: projectIdA,
      title: "Sprint 42 Architecture Alignment",
      actualStartTime: "2026-10-24T10:00:00Z",
      createdAt: "2026-10-24T10:00:00Z"
    });

    // Authoritative Tasks for Meeting 1:
    // Task 1: Pending (carried forward)
    const task1Id = "task_open_1";
    mockDb.store.set(`tasks/${task1Id}`, {
      id: task1Id,
      projectId: projectIdA,
      title: "Implement database read replicas",
      description: "Setup read replica cluster",
      status: "pending",
      priority: "high",
      dueDate: "2026-10-25T00:00:00Z",
      sourceType: "meeting_action_item",
      sourceActionItem: "act_m1_1",
      sourceRecordingId: meeting1Id,
      assigneeEmail: "bob@example.com",
      assigneeName: "Bob",
      createdAt: "2026-10-10T10:30:00Z"
    });

    // Task 2: Completed (MUST NOT carry forward)
    const task2Id = "task_completed_2";
    mockDb.store.set(`tasks/${task2Id}`, {
      id: task2Id,
      projectId: projectIdA,
      title: "Update security certificates",
      status: "completed",
      priority: "medium",
      sourceType: "meeting_action_item",
      sourceRecordingId: meeting1Id,
      createdAt: "2026-10-10T10:30:00Z"
    });

    // Task 3: Blocked (carried forward as blocker)
    const task3Id = "task_blocked_3";
    mockDb.store.set(`tasks/${task3Id}`, {
      id: task3Id,
      projectId: projectIdA,
      title: "Deploy payment gateway v2",
      status: "pending",
      priority: "urgent",
      dependencyStatus: "blocked",
      blockingPrerequisites: [{ id: "task_prereq_x", title: "PCI DSS compliance check", status: "pending" }],
      sourceType: "meeting_action_item",
      sourceRecordingId: meeting1Id,
      createdAt: "2026-10-10T10:30:00Z"
    });

    // Task 4: Created in Meeting 2 (pending)
    const task4Id = "task_meeting2_4";
    mockDb.store.set(`tasks/${task4Id}`, {
      id: task4Id,
      projectId: projectIdA,
      title: "Review monitoring telemetry alerts",
      status: "in_progress",
      priority: "medium",
      sourceType: "meeting_decision",
      sourceRecordingId: meeting2Id,
      createdAt: "2026-10-17T10:30:00Z"
    });

    // Task 5: Created in Meeting 3 (current meeting - MUST NOT appear in prior context of Meeting 3)
    const task5Id = "task_meeting3_5";
    mockDb.store.set(`tasks/${task5Id}`, {
      id: task5Id,
      projectId: projectIdA,
      title: "Finalize Sprint 42 architectural roadmap",
      status: "pending",
      priority: "high",
      sourceType: "meeting_action_item",
      sourceRecordingId: meeting3Id,
      createdAt: "2026-10-24T10:30:00Z"
    });

    // -------------------------------------------------------------------------
    // Suite 1: Authorization & Boundary Enforcement
    // -------------------------------------------------------------------------
    console.log("Suite 1: Authorization & Boundary Enforcement");

    // 1.1 Unauthenticated returns 401
    const res11 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting2Id}/continuity`, {
      headers: { 'Authorization': 'Bearer unauthenticated' }
    });
    assert.strictEqual(res11.status, 401, "Expected 401 Unauthorized");
    console.log("  ✓ 1.1 Unauthenticated request rejected with HTTP 401");

    // 1.2 Tenant isolation: outsider from different org returns 403 Forbidden
    const res12 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting2Id}/continuity`, {
      headers: { 'Authorization': 'Bearer outsider' }
    });
    assert.strictEqual(res12.status, 403, "Expected 403 Forbidden across tenant boundaries");
    console.log("  ✓ 1.2 Tenant mismatch rejected with HTTP 403 Forbidden");

    // 1.3 Viewer role CAN read continuity (read-only context)
    const res13 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting2Id}/continuity`, {
      headers: { 'Authorization': 'Bearer viewer' }
    });
    assert.strictEqual(res13.status, 200, "Viewer role must have VIEW permission to read continuity");
    console.log("  ✓ 1.3 Viewer role successfully reads continuity context (HTTP 200)");

    // 1.4 Meeting belonging to another project returns 400 resource mismatch
    mockDb.store.set(`recordings/rec_other_proj`, {
      id: "rec_other_proj",
      projectId: projectIdB,
      actualStartTime: "2026-10-10T10:00:00Z"
    });
    const res14 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/rec_other_proj/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    });
    assert.strictEqual(res14.status, 400, "Expected 400 for meeting belonging to another project");
    console.log("  ✓ 1.4 Unassociated meeting rejected with HTTP 400 resource mismatch");

    // -------------------------------------------------------------------------
    // Suite 2: Strict Exclusion of Current Meeting & Completed Tasks
    // -------------------------------------------------------------------------
    console.log("\nSuite 2: Strict Exclusion of Current Meeting & Completed Tasks");

    // When querying continuity for Meeting 3 (Oct 24):
    const res2 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    });
    assert.strictEqual(res2.status, 200);
    const data2 = await res2.json();

    // 2.1 Verify Meeting 3 is NOT in prior meetings list
    const priorIds = data2.priorMeetings.map((m: any) => m.id);
    assert.strictEqual(priorIds.includes(meeting3Id), false, "Current meeting must be strictly excluded from prior meetings");
    assert.ok(priorIds.includes(meeting1Id), "Meeting 1 must be in prior meetings");
    assert.ok(priorIds.includes(meeting2Id), "Meeting 2 must be in prior meetings");
    console.log("  ✓ 2.1 Current meeting is strictly excluded from prior meetings list");

    // 2.2 Verify task5 (created in Meeting 3) is strictly excluded
    const itemIds = data2.items.map((i: any) => i.id);
    assert.strictEqual(itemIds.includes(`task_${task5Id}`), false, "Current meeting's own tasks must be excluded from carried-forward items");
    console.log("  ✓ 2.2 Tasks created by the current meeting are excluded from carried-forward context");

    // 2.3 Verify completed task (task2) is excluded
    assert.strictEqual(itemIds.includes(`task_${task2Id}`), false, "Completed task must NOT carry forward");
    console.log("  ✓ 2.3 Completed tasks are strictly excluded from unresolved continuity items");

    // -------------------------------------------------------------------------
    // Suite 3: Pending, In-Progress, Blockers & Deferred Topics Carry-Forward
    // -------------------------------------------------------------------------
    console.log("\nSuite 3: Carry-Forward Commitments, Blockers & Deferred Topics");

    // 3.1 Verify Task 1 (pending) is carried forward with full provenance
    const itemTask1 = data2.items.find((i: any) => i.id === `task_${task1Id}`);
    assert.ok(itemTask1, "Task 1 must be present in carried-forward items");
    assert.strictEqual(itemTask1.type, "open_commitment");
    assert.strictEqual(itemTask1.sourceMeetingId, meeting1Id);
    assert.strictEqual(itemTask1.sourceMeetingTitle, "Sprint 40 Planning");
    assert.strictEqual(itemTask1.status, "pending");
    assert.strictEqual(itemTask1.assignee.email, "bob@example.com");
    console.log("  ✓ 3.1 Pending task carried forward with intact source meeting provenance");

    // 3.2 Verify Task 3 (blocked) is classified as blocker
    const itemTask3 = data2.items.find((i: any) => i.id === `task_${task3Id}`);
    assert.ok(itemTask3, "Task 3 must be present in carried-forward items");
    assert.strictEqual(itemTask3.type, "blocker");
    assert.strictEqual(itemTask3.blockingPrerequisites.length, 1);
    console.log("  ✓ 3.2 Blocked task correctly classified as blocker with prerequisite metadata");

    // 3.3 Verify Task 4 (in_progress from Meeting 2) is carried forward
    const itemTask4 = data2.items.find((i: any) => i.id === `task_${task4Id}`);
    assert.ok(itemTask4, "Task 4 must be present in carried-forward items");
    assert.strictEqual(itemTask4.status, "in_progress");
    assert.strictEqual(itemTask4.sourceMeetingId, meeting2Id);
    console.log("  ✓ 3.3 In-progress task from preceding meeting carried forward");

    // 3.4 Verify deferred topic from Meeting 1 is carried forward
    const topicItem = data2.items.find((i: any) => i.type === "deferred_topic");
    assert.ok(topicItem, "Deferred topic must be present in carried-forward items");
    assert.strictEqual(topicItem.title, "Database read replica provisioning");
    assert.strictEqual(topicItem.sourceMeetingId, meeting1Id);
    console.log("  ✓ 3.4 Deferred discussion topic from prior meeting intelligence carried forward");

    // -------------------------------------------------------------------------
    // Suite 4: Repeated Retrieval Idempotency & Chronological Sequencing
    // -------------------------------------------------------------------------
    console.log("\nSuite 4: Repeated Retrieval Idempotency & Chronological Sequencing");

    // 4.1 Repeated retrieval produces identical item list (zero side-effects or task duplication)
    const res41 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    });
    const data41 = await res41.json();
    assert.strictEqual(data41.items.length, data2.items.length);
    assert.deepStrictEqual(data41.summary, data2.summary);
    console.log("  ✓ 4.1 Repeated retrieval is strictly idempotent with zero duplicate tasks created");

    // 4.2 Querying continuity for Meeting 2 (Oct 17) only includes Meeting 1 (Oct 10), NOT Meeting 3 (Oct 24)
    const res42 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting2Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    });
    const data42 = await res42.json();
    const meeting2Priors = data42.priorMeetings.map((m: any) => m.id);
    assert.ok(meeting2Priors.includes(meeting1Id));
    assert.strictEqual(meeting2Priors.includes(meeting3Id), false, "Future meeting must NOT appear in earlier meeting's continuity");
    console.log("  ✓ 4.2 Chronological meeting order strictly observed (future meetings excluded)");

    // -------------------------------------------------------------------------
    // Suite 5: Resolution, Supersession, Deferral & Explicit Authorization
    // -------------------------------------------------------------------------
    console.log("\nSuite 5: Resolution, Supersession, Deferral & Explicit Authorization");

    // 5.1 Viewer cannot resolve continuity items (403 Forbidden)
    const viewerResolveRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer viewer' },
      body: JSON.stringify({ itemId: `task_${task1Id}`, outcome: 'resolved' })
    });
    assert.strictEqual(viewerResolveRes.status, 403, "Viewer must be rejected when attempting to resolve items");
    console.log("  ✓ 5.1 Viewer denied permission to resolve continuity items (HTTP 403)");

    // 5.2 Defer Task 1 to later meeting: status remains pending, revisitedMeetings updated
    const deferRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task1Id}`, outcome: 'deferred', notes: 'Deferred to Q4 roadmap' })
    });
    assert.strictEqual(deferRes.status, 200);
    const deferData = await deferRes.json();
    assert.strictEqual(deferData.item.status, "pending");
    assert.ok(deferData.item.revisitedMeetingIds.includes(meeting3Id));
    console.log("  ✓ 5.2 Task deferral recorded with revisited meeting ID while keeping status pending");

    // 5.3 Mark Task 4 as superseded: preserves canonical in_progress status and records resolution metadata
    const supersedeRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: `task_${task4Id}`,
        outcome: 'superseded',
        supersededByTaskId: task5Id,
        notes: 'Superseded by Sprint 42 architecture roadmap task'
      })
    });
    assert.strictEqual(supersedeRes.status, 200);
    const supersedeData = await supersedeRes.json();
    assert.strictEqual(supersedeData.item.status, "in_progress", "Superseded task must retain open canonical status");
    assert.strictEqual(supersedeData.item.resolution.outcome, "superseded");
    console.log("  ✓ 5.3 Task superseded outcome preserves open canonical status with supersession linkage");

    // 5.4 Mark deferred topic as resolved
    const topicResolveRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: "ut_1",
        outcome: 'resolved',
        notes: 'Budget approved by VP of Engineering'
      })
    });
    assert.strictEqual(topicResolveRes.status, 200);
    console.log("  ✓ 5.4 Deferred discussion topic marked resolved");

    // 5.5 Subsequent continuity query excludes superseded task and resolved topic
    const refreshedContinuity = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    });
    const refreshedData = await refreshedContinuity.json();
    const refreshedItemIds = refreshedData.items.map((i: any) => i.id);
    assert.strictEqual(refreshedItemIds.includes(`task_${task4Id}`), false, "Superseded task must not appear in unresolved continuity");
    assert.strictEqual(refreshedItemIds.some((id: string) => id.includes("ut_1")), false, "Resolved topic must not appear in unresolved continuity");
    console.log("  ✓ 5.5 Resolved and superseded items cleanly excluded from subsequent continuity context");

    // -------------------------------------------------------------------------
    // Suite 6: Step 3.2.1 Verification — Semantics, Identifier Integrity, Authorization & Atomicity
    // -------------------------------------------------------------------------
    console.log("\nSuite 6: Step 3.2.1 Semantics, Identifier Integrity & Authorization Invariants");

    // Seed additional items for Step 3.2.1 precision testing
    const task6Id = "task_6_resolve_semantic";
    const task7Id = "task_7_supersede_semantic";
    const task8Id = "task_8_successor_task";
    const task9Id = "task_9_cancel_semantic";
    const task10Id = "task_10_defer_semantic";

    mockDb.store.set(`tasks/${task6Id}`, {
      id: task6Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Task 6 for Resolution Fulfillment Verification",
      status: "pending",
      sourceRecordingId: meeting1Id,
      assigneeEmail: "dev6@example.com",
      createdAt: "2026-10-10T11:00:00Z"
    });
    mockDb.store.set(`projectTasks/${task6Id}`, mockDb.store.get(`tasks/${task6Id}`));

    mockDb.store.set(`tasks/${task7Id}`, {
      id: task7Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Task 7 for Supersession Invariant Verification",
      status: "pending",
      sourceRecordingId: meeting1Id,
      assigneeEmail: "dev7@example.com",
      createdAt: "2026-10-10T12:00:00Z"
    });
    mockDb.store.set(`projectTasks/${task7Id}`, mockDb.store.get(`tasks/${task7Id}`));

    mockDb.store.set(`tasks/${task8Id}`, {
      id: task8Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Task 8 Successor Replacement Task",
      status: "pending",
      sourceRecordingId: meeting2Id,
      assigneeEmail: "dev8@example.com",
      createdAt: "2026-10-17T11:00:00Z"
    });
    mockDb.store.set(`projectTasks/${task8Id}`, mockDb.store.get(`tasks/${task8Id}`));

    mockDb.store.set(`tasks/${task9Id}`, {
      id: task9Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Task 9 Abandoned / Cancelled Task with Overdue Deadline",
      status: "pending",
      sourceRecordingId: meeting1Id,
      dueDate: "2020-01-01T00:00:00Z", // Historical overdue date
      assigneeEmail: "dev9@example.com",
      createdAt: "2026-10-10T13:00:00Z"
    });
    mockDb.store.set(`projectTasks/${task9Id}`, mockDb.store.get(`tasks/${task9Id}`));

    mockDb.store.set(`tasks/${task10Id}`, {
      id: task10Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Task 10 Re-deferred Commitment",
      status: "in_progress",
      sourceRecordingId: meeting1Id,
      assigneeEmail: "dev10@example.com",
      createdAt: "2026-10-10T14:00:00Z"
    });
    mockDb.store.set(`projectTasks/${task10Id}`, mockDb.store.get(`tasks/${task10Id}`));

    // 6.1 Resolved outcome transitions canonical status to completed and increments completedTasks
    const preResolveStats = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/tasks`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    const preCompletedCount = preResolveStats.executionStats.completedTasks;

    const res61 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: `task_${task6Id}`,
        outcome: 'resolved',
        notes: 'Task verified and delivered'
      })
    });
    assert.strictEqual(res61.status, 200);
    const data61 = await res61.json();
    assert.strictEqual(data61.item.status, "completed", "Resolved outcome must transition status to completed");

    const postResolveStats = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/tasks`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    assert.strictEqual(postResolveStats.executionStats.completedTasks, preCompletedCount + 1, "Completed tasks count must increment by exactly 1 on resolved outcome");
    console.log("  ✓ 6.1 Resolved outcome transitions status to completed and is counted in execution stats");

    // 6.2 Superseded outcome preserves open status ('pending') and does NOT inflate completedTasks or completionRate
    const preSupersedeCompleted = postResolveStats.executionStats.completedTasks;
    const res62 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: `task_${task7Id}`,
        outcome: 'superseded',
        supersededByTaskId: task8Id,
        notes: 'Replaced by Task 8'
      })
    });
    assert.strictEqual(res62.status, 200);
    const data62 = await res62.json();
    assert.strictEqual(data62.item.status, "pending", "Superseded task must retain its canonical open status");
    assert.strictEqual(data62.item.resolution.outcome, "superseded");
    assert.strictEqual(data62.item.resolution.supersededByTaskId, task8Id);

    const postSupersedeStats = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/tasks`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    assert.strictEqual(postSupersedeStats.executionStats.completedTasks, preSupersedeCompleted, "Superseded task must NOT inflate completedTasks count");
    console.log("  ✓ 6.2 Superseded outcome preserves canonical open status and does NOT inflate completion stats");

    // 6.3 Cancelled outcome preserves open status and does NOT count as completed or active overdue
    const preCancelCompleted = postSupersedeStats.executionStats.completedTasks;
    const preCancelOverdue = postSupersedeStats.executionStats.overdueTasks;

    const res63 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: `task_${task9Id}`,
        outcome: 'cancelled',
        notes: 'Cancelled due to deprioritized product scope'
      })
    });
    assert.strictEqual(res63.status, 200);
    const data63 = await res63.json();
    assert.strictEqual(data63.item.status, "pending", "Cancelled task must retain open status");
    assert.strictEqual(data63.item.resolution.outcome, "cancelled");

    const postCancelStats = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/tasks`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    assert.strictEqual(postCancelStats.executionStats.completedTasks, preCancelCompleted, "Cancelled task must NOT inflate completedTasks");
    assert.strictEqual(postCancelStats.executionStats.overdueTasks, preCancelOverdue - 1, "Cancelled task must no longer be counted as active overdue");
    console.log("  ✓ 6.3 Cancelled outcome preserves canonical open status and does NOT count as completed or overdue");

    // 6.4 Superseded and cancelled items excluded from subsequent continuity context
    const checkContinuity64 = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    const contItemIds64 = checkContinuity64.items.map((i: any) => i.id);
    assert.strictEqual(contItemIds64.includes(`task_${task6Id}`), false, "Resolved task must be excluded from continuity");
    assert.strictEqual(contItemIds64.includes(`task_${task7Id}`), false, "Superseded task must be excluded from continuity");
    assert.strictEqual(contItemIds64.includes(`task_${task9Id}`), false, "Cancelled task must be excluded from continuity");
    console.log("  ✓ 6.4 Resolved, superseded, and cancelled items cleanly excluded from active continuity context");

    // 6.5 Deferred and unresolved outcomes retain open status and are carried forward
    const res65 = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: `task_${task10Id}`,
        outcome: 'deferred',
        notes: 'Deferred to next cycle'
      })
    });
    assert.strictEqual(res65.status, 200);
    const data65 = await res65.json();
    assert.strictEqual(data65.item.status, "in_progress", "Deferred task must retain in_progress status");
    assert.strictEqual(data65.item.resolution.outcome, "deferred");

    const checkContinuity65 = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    const contItemIds65 = checkContinuity65.items.map((i: any) => i.id);
    assert.ok(contItemIds65.includes(`task_${task10Id}`), "Deferred task must remain present in active continuity context");
    console.log("  ✓ 6.5 Deferred and unresolved outcomes retain open status and remain in active continuity");

    // 6.6 Separation of Recording ID and Meeting-Session ID without conflation
    const sess99Id = "sess_99_distinction";
    const rec99Id = "rec_99_distinction";
    const taskSess99Id = "task_sess_99";

    mockDb.store.set(`meetingSessions/${sess99Id}`, {
      id: sess99Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Live Collaborative Session 99",
      recordingId: rec99Id,
      actualStartTime: "2026-10-20T10:00:00Z"
    });
    mockDb.store.set(`recordings/${rec99Id}`, {
      id: rec99Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Recorded Audio 99",
      meetingSessionId: sess99Id,
      actualStartTime: "2026-10-20T10:00:00Z"
    });
    mockDb.store.set(`tasks/${taskSess99Id}`, {
      id: taskSess99Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Task originating in Session 99",
      status: "pending",
      sourceRecordingId: rec99Id,
      sourceMeetingSessionId: sess99Id,
      createdAt: "2026-10-20T11:00:00Z"
    });

    const contSessRes = await (await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${sess99Id}/continuity`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    const contSessIds = contSessRes.items.map((i: any) => i.id);
    assert.strictEqual(contSessIds.includes(`task_${taskSess99Id}`), false, "Tasks originating in session 99 must be excluded when session 99 is target meeting");
    console.log("  ✓ 6.6 Separation of Recording ID and Meeting-Session ID verified without conflation");

    // 6.7 Target meeting existence (404) and project association (400) enforcement
    const nonExistentMeetingRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/no_such_meeting/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'resolved' })
    });
    assert.strictEqual(nonExistentMeetingRes.status, 404, "Target meeting non-existence must return 404");

    const unassocMeetingRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/rec_other_proj/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'resolved' })
    });
    assert.strictEqual(unassocMeetingRes.status, 400, "Target meeting from unassociated project must return 400");
    console.log("  ✓ 6.7 Target meeting existence (404) and project association (400) strictly enforced");

    // 6.8 Cross-tenant target meeting rejection (403)
    const crossTenantMeetingId = "rec_tenant_beta_foreign";
    mockDb.store.set(`recordings/${crossTenantMeetingId}`, {
      id: crossTenantMeetingId,
      projectId: projectIdA,
      organizationId: "org_beta", // Foreign tenant
      title: "Foreign Tenant Meeting"
    });
    const crossTenantMeetingRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${crossTenantMeetingId}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'resolved' })
    });
    assert.strictEqual(crossTenantMeetingRes.status, 403, "Cross-tenant target meeting access must return 403");
    console.log("  ✓ 6.8 Cross-tenant target meeting rejection returns HTTP 403 Forbidden");

    // 6.9 Cross-project and cross-tenant task resolution rejection (403)
    const taskProjBId = "task_foreign_project_b";
    mockDb.store.set(`tasks/${taskProjBId}`, {
      id: taskProjBId,
      projectId: projectIdB, // Belongs to Project B
      organizationId: "org_alpha",
      title: "Foreign Project Task",
      status: "pending"
    });
    const crossProjTaskRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${taskProjBId}`, outcome: 'resolved' })
    });
    assert.strictEqual(crossProjTaskRes.status, 403, "Cross-project task resolution must return 403");

    const taskTenantBId = "task_foreign_tenant_b";
    mockDb.store.set(`tasks/${taskTenantBId}`, {
      id: taskTenantBId,
      projectId: projectIdA,
      organizationId: "org_beta", // Foreign tenant
      title: "Foreign Tenant Task",
      status: "pending"
    });
    const crossTenantTaskRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${taskTenantBId}`, outcome: 'resolved' })
    });
    assert.strictEqual(crossTenantTaskRes.status, 403, "Cross-tenant task resolution must return 403");
    console.log("  ✓ 6.9 Cross-project and cross-tenant task resolution strictly rejected with HTTP 403");

    // 6.10 Context eligibility: Cannot resolve a task in the same meeting where it originated (400)
    const sameMeetingTaskRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task5Id}`, outcome: 'resolved' })
    });
    assert.strictEqual(sameMeetingTaskRes.status, 400, "Resolving a task in its own originating meeting must return 400");
    console.log("  ✓ 6.10 Attempt to resolve a task in its own originating meeting rejected with HTTP 400");

    // 6.11 Terminal state invariant: Cannot re-resolve an already closed/resolved task (400)
    const reResolveRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task6Id}`, outcome: 'cancelled' })
    });
    assert.strictEqual(reResolveRes.status, 400, "Attempt to re-resolve already closed task must return 400");
    console.log("  ✓ 6.11 Attempt to re-resolve an already closed task rejected with HTTP 400");

    // 6.12 Superseding successor task validations
    const selfSuperRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByTaskId: task10Id })
    });
    assert.strictEqual(selfSuperRes.status, 400, "Self-supersession must return 400");

    const missingSuperRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByTaskId: "non_existent_successor" })
    });
    assert.strictEqual(missingSuperRes.status, 400, "Non-existent successor task must return 400");

    const crossProjSuperRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByTaskId: taskProjBId })
    });
    assert.strictEqual(crossProjSuperRes.status, 403, "Cross-project successor task must return 403");

    const crossTenantSuperRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByTaskId: taskTenantBId })
    });
    assert.strictEqual(crossTenantSuperRes.status, 403, "Cross-tenant successor task must return 403");
    console.log("  ✓ 6.12 Superseding successor task validations (self, missing, cross-project, cross-tenant) enforced");

    // 6.13 Superseding successor decision validations
    const decValidId = "dec_valid_sprint_42";
    const decProjBId = "dec_foreign_proj_b";
    const decTenantBId = "dec_foreign_tenant_b";

    mockDb.store.set(`decisionHistory/${decValidId}`, {
      id: decValidId,
      projectId: projectIdA,
      organizationId: "org_alpha",
      decisionText: "Approved successor design pattern"
    });
    mockDb.store.set(`decisionHistory/${decProjBId}`, {
      id: decProjBId,
      projectId: projectIdB,
      organizationId: "org_alpha",
      decisionText: "Foreign project decision"
    });
    mockDb.store.set(`decisionHistory/${decTenantBId}`, {
      id: decTenantBId,
      projectId: projectIdA,
      organizationId: "org_beta",
      decisionText: "Foreign tenant decision"
    });

    const missingDecRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByDecisionId: "no_such_decision" })
    });
    assert.strictEqual(missingDecRes.status, 400, "Non-existent successor decision must return 400");

    const crossProjDecRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByDecisionId: decProjBId })
    });
    assert.strictEqual(crossProjDecRes.status, 403, "Cross-project successor decision must return 403");

    const crossTenantDecRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task10Id}`, outcome: 'superseded', supersededByDecisionId: decTenantBId })
    });
    assert.strictEqual(crossTenantDecRes.status, 403, "Cross-tenant successor decision must return 403");

    const validDecSuperRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({
        itemId: `task_${task10Id}`,
        outcome: 'superseded',
        supersededByDecisionId: decValidId,
        notes: 'Superseded by architectural decision'
      })
    });
    assert.strictEqual(validDecSuperRes.status, 200);
    const validDecData = await validDecSuperRes.json();
    assert.strictEqual(validDecData.item.resolution.supersededByDecisionId, decValidId);
    console.log("  ✓ 6.13 Superseding successor decision validations (missing, cross-project, cross-tenant, valid) enforced");

    // 6.14 Batch write atomicity across tasks, projectTasks, and continuityResolutions
    const storedTaskDoc = mockDb.store.get(`tasks/${task10Id}`);
    const storedProjTaskDoc = mockDb.store.get(`projectTasks/${task10Id}`);
    const storedResolutionDoc = mockDb.store.get(`continuityResolutions/${projectIdA}_task_${task10Id}`);

    assert.ok(storedTaskDoc, "Task record in tasks collection must be updated");
    assert.ok(storedProjTaskDoc, "Task record in projectTasks collection must be updated");
    assert.ok(storedResolutionDoc, "Resolution record in continuityResolutions must be created");
    assert.strictEqual(storedTaskDoc.resolution.outcome, "superseded");
    assert.strictEqual(storedProjTaskDoc.resolution.outcome, "superseded");
    assert.strictEqual(storedResolutionDoc.outcome, "superseded");
    assert.strictEqual(storedResolutionDoc.supersededByDecisionId, decValidId);
    console.log("  ✓ 6.14 Batch write atomicity across tasks, projectTasks, and continuityResolutions verified");

    // -------------------------------------------------------------------------
    // Suite 7: Step 3.2.2 — Atomicity & Execution Metric Consistency
    // -------------------------------------------------------------------------
    console.log("\nSuite 7: Step 3.2.2 Continuity Atomicity & Execution Metric Consistency");

    const task71Id = "task_7_1_atomicity";
    const initialTask71 = {
      id: task71Id,
      projectId: projectIdA,
      organizationId: "org_alpha",
      title: "Atomicity Invariant Verification Task",
      status: "pending",
      sourceRecordingId: meeting1Id,
      assigneeEmail: "dev71@example.com",
      activityHistory: [{ id: "init_1", action: "created", performedBy: "Alice Owner", timestamp: "2026-10-10T10:00:00Z", details: "Created" }],
      createdAt: "2026-10-10T10:00:00Z"
    };
    mockDb.store.set(`tasks/${task71Id}`, JSON.parse(JSON.stringify(initialTask71)));
    mockDb.store.set(`projectTasks/${task71Id}`, JSON.parse(JSON.stringify(initialTask71)));

    // 7.1 Atomicity mechanism unavailable -> request fails before any write
    const origRunTx = (mockDb as any).runTransaction;
    (mockDb as any).runTransaction = undefined;
    try {
      const noTxRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
        body: JSON.stringify({ itemId: `task_${task71Id}`, outcome: 'resolved', notes: 'Should not persist' })
      });
      assert.strictEqual(noTxRes.status, 500, "Unavailable transaction mechanism must fail with 500");

      // Also verify non-task item fails cleanly before write when transaction is unavailable
      const noTxTopicRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
        body: JSON.stringify({ itemId: 'ut_atomicity_missing', outcome: 'resolved', notes: 'Should not persist' })
      });
      assert.strictEqual(noTxTopicRes.status, 500, "Unavailable transaction mechanism must fail for non-task items too");
    } finally {
      (mockDb as any).runTransaction = origRunTx;
    }
    assert.strictEqual(mockDb.store.get(`tasks/${task71Id}`).status, "pending", "Task status untouched when transaction unavailable");
    assert.strictEqual(mockDb.store.get(`tasks/${task71Id}`).resolution, undefined, "Task resolution untouched");
    assert.strictEqual(mockDb.store.get(`tasks/${task71Id}`).activityHistory.length, 1, "Activity history untouched");
    assert.strictEqual(mockDb.store.get(`continuityResolutions/${projectIdA}_task_${task71Id}`), undefined, "No resolution doc created");
    assert.strictEqual(mockDb.store.get(`continuityResolutions/${projectIdA}_ut_atomicity_missing`), undefined, "No topic resolution doc created");
    console.log("  ✓ 7.1 Unavailable atomicity mechanism fails before any write with zero partial persistence");

    // 7.2 Failure during atomic commit -> zero partial writes across all collections
    mockDb.failNextCommit = true;
    const commitFailRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task71Id}`, outcome: 'resolved', notes: 'Rollback commit test' })
    });
    assert.strictEqual(commitFailRes.status, 500, "Failed transaction commit must return HTTP 500");
    assert.strictEqual(mockDb.store.get(`tasks/${task71Id}`).status, "pending", "Rollback preserves tasks status");
    assert.strictEqual(mockDb.store.get(`tasks/${task71Id}`).resolution, undefined, "Rollback preserves tasks resolution");
    assert.strictEqual(mockDb.store.get(`tasks/${task71Id}`).activityHistory.length, 1, "Rollback preserves tasks activityHistory");
    assert.strictEqual(mockDb.store.get(`projectTasks/${task71Id}`).status, "pending", "Rollback preserves projectTasks status");
    assert.strictEqual(mockDb.store.get(`continuityResolutions/${projectIdA}_task_${task71Id}`), undefined, "Rollback leaves zero continuityResolutions record");
    console.log("  ✓ 7.2 Transaction commit failure rolls back with zero partial writes");

    // 7.3 Successful resolution commits tasks, projectTasks, continuityResolutions, and activityHistory atomically
    const txSuccessRes = await fetch(`${baseUrl}/api/projects/${projectIdA}/meetings/${meeting3Id}/continuity/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer valid_owner' },
      body: JSON.stringify({ itemId: `task_${task71Id}`, outcome: 'resolved', notes: 'Atomically verified' })
    });
    assert.strictEqual(txSuccessRes.status, 200);
    const savedT71 = mockDb.store.get(`tasks/${task71Id}`);
    const savedPT71 = mockDb.store.get(`projectTasks/${task71Id}`);
    const savedRes71 = mockDb.store.get(`continuityResolutions/${projectIdA}_task_${task71Id}`);
    assert.strictEqual(savedT71.status, "completed");
    assert.strictEqual(savedPT71.status, "completed");
    assert.strictEqual(savedT71.resolution.outcome, "resolved");
    assert.strictEqual(savedPT71.resolution.outcome, "resolved");
    assert.strictEqual(savedRes71.outcome, "resolved");
    assert.strictEqual(savedT71.activityHistory.length, 2, "Primary task activityHistory committed with resolution");
    assert.strictEqual(savedPT71.activityHistory.length, 2, "Mirror projectTask activityHistory committed with resolution");
    assert.strictEqual(savedT71.activityHistory[1].action, "continuity_outcome");
    console.log("  ✓ 7.3 Successful atomic commit updates tasks, projectTasks, continuityResolutions, and activityHistory together");

    // 7.4 & 7.5 & 7.6 Execution metric denominator & server/UI consistency
    const metricsProjectId = "proj_metrics_consistency";
    mockDb.store.set(`projects/${metricsProjectId}`, {
      id: metricsProjectId,
      name: "Metrics Consistency Project",
      userId: "user_owner_1",
      ownerEmail: "owner@example.com",
      organizationId: "org_alpha",
      members: [{ userId: "user_owner_1", email: "owner@example.com", role: "owner" }]
    });

    const metricTestTasks = [
      // 1. Resolved continuity task (fulfilled)
      { id: "m_resolved_1", projectId: metricsProjectId, status: "completed", resolution: { outcome: "resolved" }, assigneeEmail: "a@x.com" },
      // 2. Direct completed task (fulfilled)
      { id: "m_completed_2", projectId: metricsProjectId, status: "completed", assigneeEmail: "b@x.com" },
      // 3. Active pending task
      { id: "m_active_pending", projectId: metricsProjectId, status: "pending", assigneeEmail: "c@x.com" },
      // 4. Active overdue in_progress task
      { id: "m_active_overdue", projectId: metricsProjectId, status: "in_progress", dueDate: "2020-01-01T00:00:00Z", assigneeEmail: "d@x.com" },
      // 5. Superseded commitment (open status) -> excluded from active & denominator
      { id: "m_superseded_open", projectId: metricsProjectId, status: "pending", resolution: { outcome: "superseded" } },
      // 6. Cancelled overdue commitment -> excluded from active, overdue, & denominator
      { id: "m_cancelled_overdue", projectId: metricsProjectId, status: "pending", dueDate: "2020-01-01T00:00:00Z", resolution: { outcome: "cancelled" } },
      // 7. Legacy superseded record with status='completed' -> excluded from fulfilled & denominator (no migration required)
      { id: "m_legacy_superseded_completed", projectId: metricsProjectId, status: "completed", resolution: { outcome: "superseded" } }
    ];
    for (const mt of metricTestTasks) {
      mockDb.store.set(`tasks/${mt.id}`, mt);
    }

    const metricsRes = await fetch(`${baseUrl}/api/projects/${metricsProjectId}/tasks`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    });
    assert.strictEqual(metricsRes.status, 200);
    const metricsData = await metricsRes.json();
    const sStats = metricsData.executionStats;

    assert.strictEqual(sStats.totalTasks, 7, "Total records count preserves all 7 items");
    assert.strictEqual(sStats.fulfilledCompletedTasks, 2, "Only resolved + regular completed tasks count as fulfilled");
    assert.strictEqual(sStats.completedTasks, 2, "completedTasks equals fulfilledCompletedTasks (legacy superseded excluded)");
    assert.strictEqual(sStats.activeTasks, 2, "Only pending + in_progress without terminal outcome count as active");
    assert.strictEqual(sStats.pendingTasks, 1, "Superseded and cancelled tasks excluded from pending count");
    assert.strictEqual(sStats.inProgressTasks, 1, "Active in_progress count accurate");
    assert.strictEqual(sStats.supersededOrCancelledTasks, 3, "Superseded/cancelled count matches 3");
    assert.strictEqual(sStats.overdueTasks, 1, "Cancelled overdue task excluded from active overdue count");
    assert.strictEqual(sStats.activeOrFulfilledTasks, 4, "Denominator includes 2 fulfilled + 2 active, excluding 3 superseded/cancelled");
    assert.strictEqual(sStats.completionRate, 50, "Completion rate is 2 / 4 * 100 = 50% (not diluted by superseded/cancelled)");
    console.log("  ✓ 7.4 Superseded & cancelled commitments excluded from active counts, overdue counts, and completionRate denominator");

    // 7.5 Add another resolved task and verify numerator & denominator increment accurately
    mockDb.store.set(`tasks/m_resolved_extra`, {
      id: "m_resolved_extra",
      projectId: metricsProjectId,
      status: "completed",
      resolution: { outcome: "resolved" }
    });
    const metricsRes2 = await (await fetch(`${baseUrl}/api/projects/${metricsProjectId}/tasks`, {
      headers: { 'Authorization': 'Bearer valid_owner' }
    })).json();
    assert.strictEqual(metricsRes2.executionStats.fulfilledCompletedTasks, 3);
    assert.strictEqual(metricsRes2.executionStats.activeOrFulfilledTasks, 5);
    assert.strictEqual(metricsRes2.executionStats.completionRate, 60);
    console.log("  ✓ 7.5 Resolved tasks included in both fulfilled counts and completionRate denominator");

    // 7.6 Verify server endpoint and ExecutionTrackerView shared UI metric calculation agree identically
    const uiMetrics = computeExecutionMetrics(metricsRes2.tasks);
    assert.deepStrictEqual(uiMetrics, metricsRes2.executionStats, "Server executionStats and ExecutionTrackerView computeExecutionMetrics must agree identically");
    console.log("  ✓ 7.6 Server and ExecutionTrackerView metric calculations match identically");

    console.log("\n================================================================================");
    console.log("All Step 3.2 & Step 3.2.2 Continuity Tests Passed Successfully!");
    console.log("================================================================================\n");

  } finally {
    server.close();
  }
}

runContinuityTests().catch(err => {
  console.error("Test execution failed:", err);
  process.exit(1);
});

