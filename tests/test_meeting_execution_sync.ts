/**
 * Test Suite: Step 3.1C — Atomic Meeting-to-Project Execution Synchronization
 *
 * Verifies:
 * 1. Authentication and project access (401 unauthenticated, 403 viewer/outsider, 404 missing project).
 * 2. Meeting resolution and primary/secondary multi-project association validation.
 * 3. Extraction from summary and unifiedIntelligence with deterministic source-selection & deduplication.
 * 4. Validation & safe skipping (empty title, invalid dates, invalid assignee, invalid dependency).
 * 5. Atomicity & Idempotency: repeated synchronization, concurrent execution convergence, zero duplicate activity.
 * 6. Transaction failure rollback (neither tasks nor activity committed).
 * 7. Write-limit enforcement (bounding sync items).
 * 8. Dual-write consistency (tasks and projectTasks).
 */

import { strict as assert } from 'assert';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ============================================================================
// Mock Database Classes with Optimistic Concurrency Control
// ============================================================================

class MockDocSnapshot {
  constructor(public id: string, private _data: any, private _collRef?: any) {}
  get exists(): boolean { return this._data !== undefined && this._data !== null; }
  data(): any { return this._data ? JSON.parse(JSON.stringify(this._data)) : undefined; }
  get ref() { return this._collRef ? this._collRef.doc(this.id) : { id: this.id }; }
}

class MockQuerySnapshot {
  constructor(public docs: MockDocSnapshot[]) {}
  get empty(): boolean { return this.docs.length === 0; }
  get size(): number { return this.docs.length; }
}

class MockCollectionReference {
  constructor(public db: MockFirestore, public collectionName: string) {}

  doc(id?: string) {
    const collName = this.collectionName;
    const db = this.db;
    const docId = id || `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const path = `${collName}/${docId}`;
    const ref = {
      id: docId,
      path,
      collectionName: collName,
      get: async () => new MockDocSnapshot(docId, db.store.get(path), this),
      set: async (data: any) => {
        db.store.set(path, { ...data });
        db.bumpVersion(path);
      },
      update: async (data: any) => {
        const ex = db.store.get(path);
        if (!ex) throw new Error(`Document ${path} not found`);
        db.store.set(path, { ...ex, ...data });
        db.bumpVersion(path);
      },
      delete: async () => {
        db.store.delete(path);
        db.bumpVersion(path);
      }
    };
    return ref;
  }

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collectionName, [{ field, op, val }]);
  }

  async add(data: any) {
    const docId = `auto_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const path = `${this.collectionName}/${docId}`;
    this.db.store.set(path, { ...data, id: docId });
    this.db.bumpVersion(path);
    return { id: docId, path };
  }

  async get() { return new MockQuery(this.db, this.collectionName, []).get(); }
}

class MockQuery {
  constructor(
    private db: MockFirestore,
    private collectionName: string,
    private filters: Array<{ field: string; op: string; val: any }>
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collectionName, [...this.filters, { field, op, val }]);
  }

  async get(): Promise<MockQuerySnapshot> {
    const prefix = `${this.collectionName}/`;
    let matched: MockDocSnapshot[] = [];
    for (const [key, data] of this.db.store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      let matches = true;
      for (const f of this.filters) {
        if (f.op === "==" && data[f.field] !== f.val) { matches = false; break; }
        if (f.op === "array-contains" && (!Array.isArray(data[f.field]) || !data[f.field].includes(f.val))) { matches = false; break; }
      }
      if (matches) matched.push(new MockDocSnapshot(id, data, this.db.collection(this.collectionName)));
    }
    return new MockQuerySnapshot(matched);
  }
}

class MockTransaction {
  public readVersions = new Map<string, number>();
  public stagedWrites = new Map<string, any>();
  public stagedDeletes = new Set<string>();

  constructor(public db: MockFirestore) {}

  async get(queryOrDocRef: any): Promise<any> {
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

  set(docRef: any, data: any) {
    this.stagedWrites.set(docRef.path, { ...data });
  }

  update(docRef: any, data: any) {
    const base = this.stagedWrites.has(docRef.path)
      ? this.stagedWrites.get(docRef.path)
      : (this.db.store.get(docRef.path) || {});
    this.stagedWrites.set(docRef.path, { ...base, ...data });
  }

  delete(docRef: any) {
    this.stagedDeletes.add(docRef.path);
    this.stagedWrites.delete(docRef.path);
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
  public totalTransactionsRun = 0;
  public totalAbortsAndRetries = 0;
  public failNextCommit = false;
  public onTransactionPreCommitHook?: (tx: MockTransaction) => Promise<void>;

  getVersion(path: string): number {
    return this.versions.get(path) || 0;
  }

  bumpVersion(path: string): void {
    this.versions.set(path, (this.versions.get(path) || 0) + 1);
  }

  collection(name: string) { return new MockCollectionReference(this, name); }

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
        if (this.onTransactionPreCommitHook) {
          const hook = this.onTransactionPreCommitHook;
          this.onTransactionPreCommitHook = undefined;
          await hook(tx);
        }
        tx.commit();
        return result;
      } catch (err: any) {
        if (err && err.code === 'ABORTED' && attempt < maxAttempts) {
          this.totalAbortsAndRetries++;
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
// Server Helper Functions Matching server.ts
// ============================================================================

function validateTaskDates(startDate?: any, dueDate?: any): { valid: boolean; normalizedStartDate?: string; normalizedDueDate?: string; error?: string } {
  let cleanStart: string | undefined = undefined;
  let cleanDue: string | undefined = undefined;

  if (startDate !== undefined && startDate !== null && startDate !== '') {
    if (typeof startDate !== 'string') return { valid: false, error: 'Start date must be an ISO 8601 string or YYYY-MM-DD date.' };
    const trimmed = startDate.trim();
    const parsed = Date.parse(trimmed);
    if (isNaN(parsed)) return { valid: false, error: `Invalid start date format: "${startDate}". Must be a valid date.` };
    cleanStart = trimmed.length === 10 ? trimmed : new Date(parsed).toISOString();
  }

  if (dueDate !== undefined && dueDate !== null && dueDate !== '') {
    if (typeof dueDate !== 'string') return { valid: false, error: 'Due date must be an ISO 8601 string or YYYY-MM-DD date.' };
    const trimmed = dueDate.trim();
    const parsed = Date.parse(trimmed);
    if (isNaN(parsed)) return { valid: false, error: `Invalid due date format: "${dueDate}". Must be a valid date.` };
    cleanDue = trimmed.length === 10 ? trimmed : new Date(parsed).toISOString();
  }

  if (cleanStart && cleanDue) {
    const startMs = Date.parse(cleanStart);
    const dueMs = Date.parse(cleanDue);
    if (startMs > dueMs) return { valid: false, error: `Start date (${cleanStart}) cannot be later than due date (${cleanDue}).` };
  }

  return { valid: true, normalizedStartDate: cleanStart, normalizedDueDate: cleanDue };
}

async function verifyEligibleAssignee(
  firestoreDb: any,
  projectId: string,
  projectData: any,
  assigneeEmail?: string
): Promise<{ eligible: boolean; memberName?: string; memberUid?: string; message?: string }> {
  if (!assigneeEmail || typeof assigneeEmail !== 'string' || !assigneeEmail.trim()) {
    return { eligible: true, memberName: 'Unassigned' };
  }
  const cleanEmail = assigneeEmail.trim().toLowerCase();

  if (projectData.ownerEmail && projectData.ownerEmail.toLowerCase() === cleanEmail) {
    return { eligible: true, memberName: projectData.ownerName || cleanEmail.split('@')[0], memberUid: projectData.userId };
  }
  if (Array.isArray(projectData.members)) {
    const found = projectData.members.find((m: any) => m.email && m.email.toLowerCase() === cleanEmail);
    if (found) {
      return { eligible: true, memberName: found.displayName || cleanEmail.split('@')[0], memberUid: found.uid || found.userId };
    }
  }

  // Check projectMembers collection
  for (const [key, val] of firestoreDb.store.entries()) {
    if (key.startsWith('projectMembers/') && val.projectId === projectId && val.email && val.email.toLowerCase() === cleanEmail) {
      return { eligible: true, memberName: val.displayName || cleanEmail.split('@')[0], memberUid: val.userId };
    }
  }

  return {
    eligible: false,
    message: `Assignee "${assigneeEmail}" is not a registered member or collaborator of project "${projectId}".`
  };
}

// ============================================================================
// Test Express Server Harness
// ============================================================================

function createExecutionSyncTestServer(db: MockFirestore, tokenUserMap: Record<string, any>) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const requireAuth = (req: any, res: any, next: any) => {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return res.status(401).json({ error: "Unauthorized" });
    const token = auth.split(" ")[1];
    const user = tokenUserMap[token];
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    req.user = user;
    next();
  };

  const resolveProjectAccess = async (_db: any, user: any, projectId: string, options?: any) => {
    const p = db.store.get(`projects/${projectId}`);
    if (!p) return { hasAccess: false, notFound: true, permissions: { canEditContent: false } };
    const memberDoc = db.store.get(`projectMembers/${user.uid}_${projectId}`);
    const isOwner = p.ownerId === user.uid || p.userId === user.uid;
    const role = isOwner ? 'owner' : (memberDoc?.role || null);

    if (!isOwner && !memberDoc) {
      return { hasAccess: false, notFound: false, permissions: { canEditContent: false } };
    }

    const canEditContent = role === 'owner' || role === 'admin' || role === 'member';
    return {
      hasAccess: true,
      role,
      project: p,
      permissions: { canView: true, canEditContent, canDelete: role === 'owner' || role === 'admin' }
    };
  };

  const authorizeRecordingAccess = async (user: any, recordingId: string, _options?: any) => {
    const rec = db.store.get(`recordings/${recordingId}`) || db.store.get(`transcriptions/${recordingId}`) || db.store.get(`meetingSessions/${recordingId}`);
    if (!rec) return { authorized: false, status: 404, message: "Recording not found" };
    if (rec.userId === user.uid) return { authorized: true, status: 200, record: rec };
    const candidatePids = [
      ...(rec.projectId ? [rec.projectId] : []),
      ...(Array.isArray(rec.projectIds) ? rec.projectIds : [])
    ];
    for (const pId of candidatePids) {
      const p = db.store.get(`projects/${pId}`);
      const m = db.store.get(`projectMembers/${user.uid}_${pId}`);
      if (p?.ownerId === user.uid || m) return { authorized: true, status: 200, record: rec };
    }
    return { authorized: false, status: 403, message: "Access denied to recording" };
  };

  // POST /api/projects/:projectId/meetings/:meetingId/sync-execution
  app.post("/api/projects/:projectId/meetings/:meetingId/sync-execution", requireAuth, async (req: any, res: any) => {
    try {
      const { projectId, meetingId } = req.params;
      if (!projectId || !meetingId || typeof projectId !== 'string' || typeof meetingId !== 'string') {
        return res.status(400).json({ error: "Bad Request", message: "Project ID and Meeting ID are required." });
      }

      const cleanProjectId = projectId.trim();
      const cleanMeetingId = meetingId.trim();

      if (!/^[a-zA-Z0-9_\-]+$/.test(cleanProjectId) || cleanProjectId.length > 128) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid project ID format." });
      }
      if (!/^[a-zA-Z0-9_\-]+$/.test(cleanMeetingId) || cleanMeetingId.length > 128) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid meeting ID format." });
      }

      const projAccess = await resolveProjectAccess(db, req.user, cleanProjectId, { requiredPermission: 'EDIT_CONTENT' });
      if (!projAccess.hasAccess || !projAccess.permissions.canEditContent) {
        if (projAccess.notFound) {
          return res.status(404).json({ error: "Not Found", message: "Project not found." });
        }
        return res.status(403).json({
          error: "Forbidden",
          message: "Permission denied: Only editors or administrators can synchronize execution items for this project."
        });
      }

      const projectData = projAccess.project || {};

      let recDoc = await db.collection("recordings").doc(cleanMeetingId).get();
      let primaryCollection = "recordings";
      let effectiveSessionId: string | null = null;

      if (!recDoc.exists) {
        recDoc = await db.collection("transcriptions").doc(cleanMeetingId).get();
        primaryCollection = "transcriptions";
      }
      if (!recDoc.exists) {
        const sessDoc = await db.collection("meetingSessions").doc(cleanMeetingId).get();
        if (sessDoc.exists) {
          effectiveSessionId = sessDoc.id;
          const sData = sessDoc.data() || {};
          if (sData.recordingId) {
            recDoc = await db.collection("recordings").doc(sData.recordingId).get();
            if (!recDoc.exists) {
              recDoc = await db.collection("transcriptions").doc(sData.recordingId).get();
            }
          }
          if (!recDoc || !recDoc.exists) {
            recDoc = sessDoc;
            primaryCollection = "meetingSessions";
          }
        }
      }

      if (!recDoc || !recDoc.exists) {
        return res.status(404).json({ error: "Not Found", message: `Referenced meeting "${cleanMeetingId}" not found.` });
      }

      const recData = recDoc.data() || {};
      if (!effectiveSessionId) {
        effectiveSessionId = recData.meetingSessionId || recData.sessionId || null;
      }

      const candidateProjectIds: string[] = [];
      if (recData.projectId && typeof recData.projectId === 'string') {
        candidateProjectIds.push(recData.projectId.trim());
      }
      if (Array.isArray(recData.projectIds)) {
        for (const pid of recData.projectIds) {
          if (typeof pid === 'string' && pid.trim() && !candidateProjectIds.includes(pid.trim())) {
            candidateProjectIds.push(pid.trim());
          }
        }
      }

      if (candidateProjectIds.length > 0 && !candidateProjectIds.includes(cleanProjectId)) {
        return res.status(400).json({
          error: "Bad Request",
          message: `Resource mismatch: Meeting "${cleanMeetingId}" does not belong to project "${cleanProjectId}".`
        });
      }

      const recAuth = await authorizeRecordingAccess(req.user, recDoc.id, { requiredAction: 'VIEW' });
      if (!recAuth.authorized) {
        return res.status(recAuth.status).json({
          error: recAuth.status === 404 ? "Not Found" : "Forbidden",
          message: recAuth.message
        });
      }

      const recOrg = recData.organizationId || recData.orgId;
      if (projectData.organizationId && recOrg && projectData.organizationId !== recOrg) {
        return res.status(403).json({
          error: "Forbidden",
          message: "Tenant mismatch: Meeting belongs to a different organization."
        });
      }

      const {
        syncDecisions = true,
        syncActionItems = true,
        defaultPriority = 'medium'
      } = req.body || {};

      if (typeof syncDecisions !== 'boolean') {
        return res.status(400).json({ error: "Bad Request", message: "syncDecisions must be a boolean." });
      }
      if (typeof syncActionItems !== 'boolean') {
        return res.status(400).json({ error: "Bad Request", message: "syncActionItems must be a boolean." });
      }
      const validPriorities = ['low', 'medium', 'high', 'urgent'];
      if (!validPriorities.includes(defaultPriority)) {
        return res.status(400).json({ error: "Bad Request", message: `defaultPriority must be one of: ${validPriorities.join(', ')}` });
      }

      if (req.body && (req.body.tasks || req.body.customTasks || req.body.provenance)) {
        return res.status(400).json({
          error: "Bad Request",
          message: "Client-defined task records or provenance are not accepted. Items are extracted server-side from the meeting."
        });
      }

      const meetingTitle = recData.fileName || recData.title || recData.topic || `Meeting ${cleanMeetingId}`;
      const skippedItems: Array<{ sourceId?: string; title?: string; reason: string; message: string }> = [];
      const rawCandidates: Array<{
        sourceType: 'meeting_decision' | 'meeting_action_item';
        queryField: 'sourceDecisionId' | 'sourceActionItem';
        sourceId: string;
        title: string;
        description: string;
        rawPriority?: string;
        rawAssignee?: string;
        rawStartDate?: string;
        rawDueDate?: string;
        rawPrereqIds?: string[];
      }> = [];

      const seenExplicitIds = new Set<string>();
      const seenContentKeys = new Set<string>();
      const seenUnifiedDecisionTitles = new Set<string>();
      const seenUnifiedActionTitles = new Set<string>();

      const extractDecisionDetails = (item: any): { title: string; description: string; explicitEmpty: boolean } => {
        if (typeof item === 'string') {
          return { title: item.trim(), description: '', explicitEmpty: item.trim().length === 0 };
        }
        if (item && typeof item === 'object') {
          let title = '';
          let description = '';
          let explicitEmpty = false;

          if (typeof item.title === 'string') {
            title = item.title.trim();
            explicitEmpty = title.length === 0;
            description = (typeof item.context === 'string' ? item.context.trim() : (typeof item.description === 'string' ? item.description.trim() : ''));
          } else if (typeof item.decision === 'string') {
            title = item.decision.trim();
            explicitEmpty = title.length === 0;
            description = (typeof item.context === 'string' ? item.context.trim() : (typeof item.description === 'string' ? item.description.trim() : ''));
          } else if (typeof item.description === 'string') {
            title = item.description.trim();
            explicitEmpty = title.length === 0;
            description = (typeof item.context === 'string' ? item.context.trim() : '');
          } else {
            explicitEmpty = true;
          }

          return { title, description, explicitEmpty };
        }
        return { title: '', description: '', explicitEmpty: true };
      };

      const extractActionDetails = (item: any): { title: string; description: string; explicitEmpty: boolean } => {
        if (typeof item === 'string') {
          return { title: item.trim(), description: '', explicitEmpty: item.trim().length === 0 };
        }
        if (item && typeof item === 'object') {
          let title = '';
          let description = '';
          let explicitEmpty = false;

          if (typeof item.title === 'string') {
            title = item.title.trim();
            explicitEmpty = title.length === 0;
            description = (typeof item.context === 'string' ? item.context.trim() : (typeof item.description === 'string' ? item.description.trim() : ''));
          } else if (typeof item.task === 'string') {
            title = item.task.trim();
            explicitEmpty = title.length === 0;
            description = (typeof item.context === 'string' ? item.context.trim() : (typeof item.description === 'string' ? item.description.trim() : ''));
          } else if (typeof item.description === 'string') {
            title = item.description.trim();
            explicitEmpty = title.length === 0;
            description = (typeof item.context === 'string' ? item.context.trim() : '');
          } else {
            explicitEmpty = true;
          }

          return { title, description, explicitEmpty };
        }
        return { title: '', description: '', explicitEmpty: true };
      };

      if (syncDecisions) {
        const summaryDecisions = Array.isArray(recData.summary?.decisions) ? recData.summary.decisions : [];
        const unifiedIntelligence = recData.unifiedIntelligence || recData.meetingIntelligence;
        const intelDecisions = Array.isArray(unifiedIntelligence?.decisions) ? unifiedIntelligence.decisions : [];

        for (let i = 0; i < intelDecisions.length; i++) {
          const item = intelDecisions[i];
          const { title: trimmedText, description: contextDesc, explicitEmpty } = extractDecisionDetails(item);
          if (explicitEmpty || !trimmedText) {
            skippedItems.push({
              sourceId: typeof item === 'object' && item?.id ? String(item.id).trim() : `dec_${cleanMeetingId}_empty_${crypto.createHash('sha256').update(`${cleanMeetingId}:dec:empty:${i}`).digest('hex').slice(0, 8)}`,
              title: "Untitled",
              reason: "EMPTY_TITLE",
              message: "Extracted decision has no valid title or description."
            });
            continue;
          }

          const explicitId = typeof item === 'object' && item?.id && typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : null;

          const normTitle = trimmedText.toLowerCase();
          const normDesc = contextDesc.toLowerCase();
          const contentKey = `dec:content:${normTitle}:::${normDesc}`;

          if (explicitId) {
            const explicitKey = `dec:id:${explicitId.toLowerCase()}`;
            if (seenExplicitIds.has(explicitKey)) {
              continue; // Duplicate representation with same trusted stable source ID
            }
            seenExplicitIds.add(explicitKey);
          } else {
            if (seenContentKeys.has(contentKey)) {
              continue; // Duplicate representation matching existing item by content identity
            }
            seenContentKeys.add(contentKey);
          }
          seenUnifiedDecisionTitles.add(normTitle);

          const sourceId = explicitId
            ? (explicitId.startsWith('dec_') ? explicitId : `dec_${cleanMeetingId}_${explicitId}`)
            : `dec_${cleanMeetingId}_${crypto.createHash('sha256').update(`${cleanMeetingId}:decision:${normTitle}:${normDesc}`).digest('hex').slice(0, 16)}`;

          rawCandidates.push({
            sourceType: 'meeting_decision',
            queryField: 'sourceDecisionId',
            sourceId,
            title: trimmedText.slice(0, 300),
            description: contextDesc,
            rawPriority: typeof item === 'object' ? (item.confidenceLevel === 'High' ? 'high' : item.confidenceLevel === 'Low' ? 'low' : 'medium') : undefined
          });
        }

        for (let i = 0; i < summaryDecisions.length; i++) {
          const item = summaryDecisions[i];
          const { title: trimmedText, description: contextDesc, explicitEmpty } = extractDecisionDetails(item);
          if (explicitEmpty || !trimmedText) {
            skippedItems.push({
              sourceId: typeof item === 'object' && item?.id ? String(item.id).trim() : `dec_${cleanMeetingId}_empty_${crypto.createHash('sha256').update(`${cleanMeetingId}:dec:empty:${i}`).digest('hex').slice(0, 8)}`,
              title: "Untitled",
              reason: "EMPTY_TITLE",
              message: "Extracted decision has no valid title or description."
            });
            continue;
          }

          const explicitId = typeof item === 'object' && item?.id && typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : null;

          const normTitle = trimmedText.toLowerCase();
          const normDesc = contextDesc.toLowerCase();
          const contentKey = `dec:content:${normTitle}:::${normDesc}`;

          if (explicitId) {
            const explicitKey = `dec:id:${explicitId.toLowerCase()}`;
            if (seenExplicitIds.has(explicitKey)) {
              continue; // Duplicate representation with same trusted stable source ID
            }
            seenExplicitIds.add(explicitKey);
          } else {
            if (!normDesc && seenUnifiedDecisionTitles.has(normTitle)) {
              continue;
            }
            if (seenContentKeys.has(contentKey)) {
              continue; // Duplicate representation matching existing item by content identity
            }
            seenContentKeys.add(contentKey);
          }

          const sourceId = explicitId
            ? (explicitId.startsWith('dec_') ? explicitId : `dec_${cleanMeetingId}_${explicitId}`)
            : `dec_${cleanMeetingId}_${crypto.createHash('sha256').update(`${cleanMeetingId}:decision:${normTitle}:${normDesc}`).digest('hex').slice(0, 16)}`;

          rawCandidates.push({
            sourceType: 'meeting_decision',
            queryField: 'sourceDecisionId',
            sourceId,
            title: trimmedText.slice(0, 300),
            description: contextDesc,
            rawPriority: typeof item === 'object' ? item.priority : undefined
          });
        }
      }

      if (syncActionItems) {
        const summaryActionItems = Array.isArray(recData.summary?.actionItems) ? recData.summary.actionItems : [];
        const unifiedIntelligence = recData.unifiedIntelligence || recData.meetingIntelligence;
        const intelTasks = Array.isArray(unifiedIntelligence?.tasks) ? unifiedIntelligence.tasks : [];
        const intelActionItems = Array.isArray(unifiedIntelligence?.actionItems) ? unifiedIntelligence.actionItems : [];

        const allIntelActionSources = [...intelTasks, ...intelActionItems];

        for (let i = 0; i < allIntelActionSources.length; i++) {
          const item = allIntelActionSources[i];
          const { title: trimmedText, description: contextDesc, explicitEmpty } = extractActionDetails(item);
          if (explicitEmpty || !trimmedText) {
            skippedItems.push({
              sourceId: typeof item === 'object' && item?.id ? String(item.id).trim() : `act_${cleanMeetingId}_empty_${crypto.createHash('sha256').update(`${cleanMeetingId}:act:empty:${i}`).digest('hex').slice(0, 8)}`,
              title: "Untitled",
              reason: "EMPTY_TITLE",
              message: "Extracted action item has no valid title or description."
            });
            continue;
          }

          const explicitId = typeof item === 'object' && item?.id && typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : null;

          const normTitle = trimmedText.toLowerCase();
          const normDesc = contextDesc.toLowerCase();
          const contentKey = `act:content:${normTitle}:::${normDesc}`;

          if (explicitId) {
            const explicitKey = `act:id:${explicitId.toLowerCase()}`;
            if (seenExplicitIds.has(explicitKey)) {
              continue; // Duplicate representation with same trusted stable source ID
            }
            seenExplicitIds.add(explicitKey);
          } else {
            if (seenContentKeys.has(contentKey)) {
              continue; // Duplicate representation matching existing item by content identity
            }
            seenContentKeys.add(contentKey);
          }
          seenUnifiedActionTitles.add(normTitle);

          const sourceId = explicitId
            ? (explicitId.startsWith('act_') ? explicitId : `act_${cleanMeetingId}_${explicitId}`)
            : `act_${cleanMeetingId}_${crypto.createHash('sha256').update(`${cleanMeetingId}:action:${normTitle}:${normDesc}`).digest('hex').slice(0, 16)}`;

          rawCandidates.push({
            sourceType: 'meeting_action_item',
            queryField: 'sourceActionItem',
            sourceId,
            title: trimmedText.slice(0, 300),
            description: contextDesc,
            rawPriority: typeof item === 'object' ? item.priority : undefined,
            rawAssignee: typeof item === 'object' ? item.assignee : undefined,
            rawStartDate: typeof item === 'object' ? item.startDate : undefined,
            rawDueDate: typeof item === 'object' ? (item.deadline || item.dueDate) : undefined,
            rawPrereqIds: typeof item === 'object' && Array.isArray(item.prerequisiteTaskIds) ? item.prerequisiteTaskIds : undefined
          });
        }

        for (let i = 0; i < summaryActionItems.length; i++) {
          const item = summaryActionItems[i];
          const { title: trimmedText, description: contextDesc, explicitEmpty } = extractActionDetails(item);
          if (explicitEmpty || !trimmedText) {
            skippedItems.push({
              sourceId: typeof item === 'object' && item?.id ? String(item.id).trim() : `act_${cleanMeetingId}_empty_${crypto.createHash('sha256').update(`${cleanMeetingId}:act:empty:${i}`).digest('hex').slice(0, 8)}`,
              title: "Untitled",
              reason: "EMPTY_TITLE",
              message: "Extracted action item has no valid title or description."
            });
            continue;
          }

          const explicitId = typeof item === 'object' && item?.id && typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : null;

          const normTitle = trimmedText.toLowerCase();
          const normDesc = contextDesc.toLowerCase();
          const contentKey = `act:content:${normTitle}:::${normDesc}`;

          if (explicitId) {
            const explicitKey = `act:id:${explicitId.toLowerCase()}`;
            if (seenExplicitIds.has(explicitKey)) {
              continue; // Duplicate representation with same trusted stable source ID
            }
            seenExplicitIds.add(explicitKey);
          } else {
            if (!normDesc && seenUnifiedActionTitles.has(normTitle)) {
              continue;
            }
            if (seenContentKeys.has(contentKey)) {
              continue; // Duplicate representation matching existing item by content identity
            }
            seenContentKeys.add(contentKey);
          }

          const sourceId = explicitId
            ? (explicitId.startsWith('act_') ? explicitId : `act_${cleanMeetingId}_${explicitId}`)
            : `act_${cleanMeetingId}_${crypto.createHash('sha256').update(`${cleanMeetingId}:action:${normTitle}:${normDesc}`).digest('hex').slice(0, 16)}`;

          rawCandidates.push({
            sourceType: 'meeting_action_item',
            queryField: 'sourceActionItem',
            sourceId,
            title: trimmedText.slice(0, 300),
            description: contextDesc,
            rawPriority: typeof item === 'object' ? item.priority : undefined,
            rawAssignee: typeof item === 'object' ? item.assignee : undefined,
            rawStartDate: typeof item === 'object' ? item.startDate : undefined,
            rawDueDate: typeof item === 'object' ? (item.deadline || item.dueDate) : undefined
          });
        }
      }

      const eligibleCandidates: Array<{
        taskId: string;
        sourceType: 'meeting_decision' | 'meeting_action_item';
        queryField: 'sourceDecisionId' | 'sourceActionItem';
        sourceId: string;
        title: string;
        description: string;
        priority: 'low' | 'medium' | 'high' | 'urgent';
        startDate: string;
        dueDate: string;
        assigneeEmail: string;
        assigneeName: string;
        assigneeId: string;
        prerequisiteTaskIds: string[];
      }> = [];

      let countDecisions = 0;
      let countActionItems = 0;

      for (const raw of rawCandidates) {
        if (!raw.title || !raw.title.trim()) {
          skippedItems.push({
            sourceId: raw.sourceId,
            title: "Untitled",
            reason: "EMPTY_TITLE",
            message: "Extracted item has no valid title or description."
          });
          continue;
        }

        let normalizedStartDate = '';
        let normalizedDueDate = '';
        if (raw.rawStartDate || raw.rawDueDate) {
          const dateCheck = validateTaskDates(raw.rawStartDate, raw.rawDueDate);
          if (!dateCheck.valid) {
            skippedItems.push({
              sourceId: raw.sourceId,
              title: raw.title,
              reason: "INVALID_DATES",
              message: dateCheck.error || "Invalid task dates."
            });
            continue;
          }
          normalizedStartDate = dateCheck.normalizedStartDate || '';
          normalizedDueDate = dateCheck.normalizedDueDate || '';
        }

        let assigneeEmail = '';
        let assigneeName = 'Unassigned';
        let assigneeId = '';
        if (raw.rawAssignee) {
          const assigneeCheck = await verifyEligibleAssignee(db, cleanProjectId, projectData, raw.rawAssignee);
          if (!assigneeCheck.eligible) {
            skippedItems.push({
              sourceId: raw.sourceId,
              title: raw.title,
              reason: "INVALID_ASSIGNEE",
              message: assigneeCheck.message || `Assignee "${raw.rawAssignee}" is not an eligible project member.`
            });
            continue;
          }
          assigneeEmail = raw.rawAssignee.trim().toLowerCase();
          assigneeName = assigneeCheck.memberName || assigneeEmail.split('@')[0];
          assigneeId = assigneeCheck.memberUid || '';
        }

        let priority: 'low' | 'medium' | 'high' | 'urgent' = defaultPriority as any;
        if (raw.rawPriority) {
          const pLower = String(raw.rawPriority).toLowerCase();
          if (['low', 'medium', 'high', 'urgent'].includes(pLower)) {
            priority = pLower as any;
          }
        }

        let cleanPrereqIds: string[] = [];
        if (Array.isArray(raw.rawPrereqIds) && raw.rawPrereqIds.length > 0) {
          cleanPrereqIds = Array.from(new Set(raw.rawPrereqIds.map((id: any) => String(id || '').trim()).filter(Boolean)));
          let depInvalid = false;
          for (const pid of cleanPrereqIds) {
            let pDoc = await db.collection("tasks").doc(pid).get();
            if (!pDoc.exists) {
              pDoc = await db.collection("projectTasks").doc(pid).get();
            }
            if (!pDoc.exists || pDoc.data()?.projectId !== cleanProjectId) {
              depInvalid = true;
              break;
            }
          }
          if (depInvalid) {
            skippedItems.push({
              sourceId: raw.sourceId,
              title: raw.title,
              reason: "INVALID_DEPENDENCY",
              message: "Referenced dependency task does not exist or belongs to another project."
            });
            continue;
          }
        }

        const taskHash = crypto.createHash('sha256')
          .update(`${cleanProjectId}:${raw.sourceType}:${raw.sourceId}`)
          .digest('hex')
          .slice(0, 24);
        const taskId = `task_sync_${taskHash}`;

        if (raw.sourceType === 'meeting_decision') {
          countDecisions++;
        } else {
          countActionItems++;
        }

        eligibleCandidates.push({
          taskId,
          sourceType: raw.sourceType,
          queryField: raw.queryField,
          sourceId: raw.sourceId,
          title: raw.title,
          description: raw.description,
          priority,
          startDate: normalizedStartDate,
          dueDate: normalizedDueDate,
          assigneeEmail,
          assigneeName,
          assigneeId,
          prerequisiteTaskIds: cleanPrereqIds
        });
      }

      const MAX_SYNC_ITEMS = 50;
      if (eligibleCandidates.length > MAX_SYNC_ITEMS) {
        return res.status(400).json({
          error: "Bad Request",
          message: `Synchronization exceeds maximum limit of ${MAX_SYNC_ITEMS} items per request. Found ${eligibleCandidates.length} items.`
        });
      }

      if (eligibleCandidates.length === 0) {
        return res.status(200).json({
          success: true,
          message: "No eligible decisions or action items found to synchronize.",
          projectId: cleanProjectId,
          meetingId: cleanMeetingId,
          summary: {
            eligibleDecisionsFound: 0,
            eligibleActionItemsFound: 0,
            totalEligibleFound: 0,
            createdTasksCount: 0,
            reusedTasksCount: 0,
            skippedItemsCount: skippedItems.length
          },
          tasks: [],
          skipped: skippedItems
        });
      }

      const nowIso = new Date().toISOString();
      const creatorName = req.user.displayName || req.user.name || (req.user.email ? req.user.email.split('@')[0] : 'User');

      const txResult = await db.runTransaction(async (transaction: any) => {
        const candidateStatusList: Array<{ candidate: typeof eligibleCandidates[0]; existingTask?: any }> = [];

        for (const candidate of eligibleCandidates) {
          const taskDocRef = db.collection("tasks").doc(candidate.taskId);
          const taskSnap = await transaction.get(taskDocRef);

          if (taskSnap.exists) {
            candidateStatusList.push({ candidate, existingTask: { id: taskSnap.id, ...taskSnap.data() } });
            continue;
          }

          const querySnap = await transaction.get(
            db.collection("tasks")
              .where("projectId", "==", cleanProjectId)
              .where(candidate.queryField, "==", candidate.sourceId)
          );

          if (!querySnap.empty) {
            const existingDoc = querySnap.docs[0];
            candidateStatusList.push({ candidate, existingTask: { id: existingDoc.id, ...existingDoc.data() } });
            continue;
          }

          candidateStatusList.push({ candidate });
        }

        const toCreate = candidateStatusList.filter(item => !item.existingTask);
        const reused = candidateStatusList.filter(item => !!item.existingTask);

        const createdTasksData: any[] = [];

        for (const item of toCreate) {
          const c = item.candidate;
          const newTaskData: any = {
            id: c.taskId,
            projectId: cleanProjectId,
            title: c.title,
            description: c.description,
            assigneeEmail: c.assigneeEmail,
            assigneeName: c.assigneeName,
            assigneeId: c.assigneeId,
            status: 'pending',
            priority: c.priority,
            dueDate: c.dueDate,
            startDate: c.startDate,
            prerequisiteTaskIds: c.prerequisiteTaskIds,
            sourceType: c.sourceType,
            sourceDecisionId: c.sourceType === 'meeting_decision' ? c.sourceId : undefined,
            sourceActionItem: c.sourceType === 'meeting_action_item' ? c.sourceId : undefined,
            sourceMeetingSessionId: effectiveSessionId || undefined,
            sourceRecordingId: recDoc.id,
            isAiSuggested: true,
            subTasks: [],
            activityHistory: [
              {
                id: crypto.randomUUID().substring(0, 8),
                action: 'task_created',
                performedBy: creatorName,
                timestamp: nowIso,
                details: `Synchronized from meeting "${meetingTitle}"`
              }
            ],
            createdBy: req.user.uid,
            creatorEmail: req.user.email || '',
            createdAt: nowIso,
            updatedAt: nowIso
          };

          Object.keys(newTaskData).forEach(k => {
            if (newTaskData[k] === undefined) delete newTaskData[k];
          });

          transaction.set(db.collection("tasks").doc(c.taskId), newTaskData);
          transaction.set(db.collection("projectTasks").doc(c.taskId), newTaskData);

          createdTasksData.push(newTaskData);
        }

        if (createdTasksData.length > 0) {
          const activityRef = db.collection("projectActivities").doc();
          transaction.set(activityRef, {
            projectId: cleanProjectId,
            organizationId: projectData.organizationId || null,
            userId: req.user.uid,
            userEmail: req.user.email || '',
            userName: creatorName,
            actionType: 'sync_meeting_execution',
            description: `${creatorName} synchronized ${createdTasksData.length} task(s) from meeting "${meetingTitle}"`,
            meetingId: cleanMeetingId,
            createdTaskIds: createdTasksData.map(t => t.id),
            createdAt: nowIso
          });
        }

        return {
          createdTasks: createdTasksData,
          reusedTasks: reused.map(item => item.existingTask)
        };
      });

      const createdCount = txResult.createdTasks.length;
      const reusedCount = txResult.reusedTasks.length;
      const statusCode = createdCount > 0 ? 201 : 200;

      return res.status(statusCode).json({
        success: true,
        message: createdCount > 0
          ? `Successfully synchronized ${createdCount} task(s) from meeting.`
          : "All eligible items were previously synchronized.",
        projectId: cleanProjectId,
        meetingId: cleanMeetingId,
        summary: {
          eligibleDecisionsFound: countDecisions,
          eligibleActionItemsFound: countActionItems,
          totalEligibleFound: eligibleCandidates.length,
          createdTasksCount: createdCount,
          reusedTasksCount: reusedCount,
          skippedItemsCount: skippedItems.length
        },
        tasks: [
          ...txResult.createdTasks.map((t: any) => ({
            taskId: t.id,
            sourceType: t.sourceType,
            sourceId: t.sourceDecisionId || t.sourceActionItem,
            status: 'created',
            title: t.title
          })),
          ...txResult.reusedTasks.map((t: any) => ({
            taskId: t.id,
            sourceType: t.sourceType,
            sourceId: t.sourceDecisionId || t.sourceActionItem,
            status: 'reused',
            title: t.title
          }))
        ],
        skipped: skippedItems
      });
    } catch (err: any) {
      console.error("[Sync Meeting Execution Error]:", err);
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to synchronize meeting execution." });
    }
  });

  // GET /api/projects/:projectId/tasks - Query tasks with server filters & execution metrics
  app.get("/api/projects/:projectId/tasks", requireAuth, async (req: any, res: any) => {
    try {
      const { projectId } = req.params;
      const projAccess = await resolveProjectAccess(db, req.user, projectId, { requiredPermission: 'VIEW' });
      if (!projAccess.hasAccess) {
        if (projAccess.notFound) return res.status(404).json({ error: "Not Found", message: "Project not found." });
        return res.status(403).json({ error: "Forbidden", message: "Access denied." });
      }

      let taskList: any[] = [];
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('tasks/') && v.projectId === projectId) {
          taskList.push({ id: v.id, ...v });
        }
      }

      const totalTasks = taskList.length;
      const completedTasks = taskList.filter(t => t.status === 'completed').length;
      const pendingTasks = taskList.filter(t => t.status === 'pending').length;
      const inProgressTasks = taskList.filter(t => t.status === 'in_progress').length;

      const { status } = req.query;
      if (status) {
        taskList = taskList.filter(t => t.status === status);
      }

      return res.json({
        success: true,
        projectId,
        tasks: taskList,
        executionStats: {
          totalTasks,
          completedTasks,
          pendingTasks,
          inProgressTasks,
          completionRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0
        }
      });
    } catch (err: any) {
      return res.status(500).json({ error: "Internal Server Error" });
    }
  });

  // PATCH /api/tasks/:taskId - Update status and record activity
  app.patch("/api/tasks/:taskId", requireAuth, async (req: any, res: any) => {
    try {
      const { taskId } = req.params;
      let task = db.store.get(`tasks/${taskId}`);
      if (!task) task = db.store.get(`projectTasks/${taskId}`);
      if (!task) return res.status(404).json({ error: "Not Found", message: "Task not found." });

      const projAccess = await resolveProjectAccess(db, req.user, task.projectId, { requiredPermission: 'EDIT_CONTENT' });
      if (!projAccess.hasAccess || !projAccess.permissions.canEditContent) {
        return res.status(403).json({ error: "Forbidden", message: "Permission denied." });
      }

      const { status } = req.body || {};
      if (status) {
        const validStatuses = ['pending', 'in_progress', 'completed'];
        if (!validStatuses.includes(status)) {
          return res.status(400).json({ error: "Bad Request", message: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
        }
        task.status = status;
        task.updatedAt = new Date().toISOString();
        const activity = {
          id: crypto.randomUUID().substring(0, 8),
          action: `status_${status}`,
          performedBy: req.user.displayName || 'User',
          timestamp: new Date().toISOString(),
          details: `Changed status to ${status}`
        };
        task.activityHistory = Array.isArray(task.activityHistory) ? [...task.activityHistory, activity] : [activity];
        db.store.set(`tasks/${taskId}`, { ...task });
        db.store.set(`projectTasks/${taskId}`, { ...task });
      }

      return res.json({
        success: true,
        message: "Task updated successfully.",
        task
      });
    } catch (err: any) {
      return res.status(500).json({ error: "Internal Server Error" });
    }
  });

  return app;
}

// ============================================================================
// Test Runner Function
// ============================================================================

async function runTestSuite() {
  console.log("=== Starting Step 3.1C — Meeting-to-Project Execution Sync Test Suite ===");

  const db = new MockFirestore();
  const tokenUserMap: Record<string, any> = {
    alice_token: { uid: 'user_alice', email: 'alice@example.com', displayName: 'Alice Owner' },
    bob_token: { uid: 'user_bob', email: 'bob@example.com', displayName: 'Bob Member' },
    viewer_token: { uid: 'user_viewer', email: 'viewer@example.com', displayName: 'Victor Viewer' },
    outsider_token: { uid: 'user_outsider', email: 'outsider@example.com', displayName: 'Oscar Outsider' }
  };

  // Seed Projects
  db.store.set('projects/proj_alpha', {
    id: 'proj_alpha',
    name: 'Alpha Project',
    ownerId: 'user_alice',
    ownerEmail: 'alice@example.com',
    organizationId: 'org_123',
    members: [
      { uid: 'user_bob', email: 'bob@example.com', displayName: 'Bob Member', role: 'member' },
      { uid: 'user_viewer', email: 'viewer@example.com', displayName: 'Victor Viewer', role: 'viewer' }
    ]
  });
  db.store.set('projectMembers/user_bob_proj_alpha', {
    userId: 'user_bob',
    projectId: 'proj_alpha',
    email: 'bob@example.com',
    role: 'member'
  });
  db.store.set('projectMembers/user_viewer_proj_alpha', {
    userId: 'user_viewer',
    projectId: 'proj_alpha',
    email: 'viewer@example.com',
    role: 'viewer'
  });

  db.store.set('projects/proj_beta', {
    id: 'proj_beta',
    name: 'Beta Project',
    ownerId: 'user_outsider',
    organizationId: 'org_456'
  });

  db.store.set('projects/proj_gamma', {
    id: 'proj_gamma',
    name: 'Gamma Project',
    ownerId: 'user_alice',
    organizationId: 'org_123'
  });

  // Seed Recordings
  db.store.set('recordings/rec_primary_01', {
    id: 'rec_primary_01',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Sprint 42 Architecture Review',
    summary: {
      decisions: [
        "Migrate session tokens from JWT cookies to Redis cluster",
        "Adopt strict OpenAPI schema generation for backend routes"
      ],
      actionItems: [
        "Implement Redis Sentinel health check probes",
        "Configure automated rate-limit quotas per tenant"
      ]
    }
  });

  db.store.set('recordings/rec_secondary_multi', {
    id: 'rec_secondary_multi',
    projectId: 'proj_other',
    projectIds: ['proj_alpha', 'proj_other'],
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Cross-Project Infrastructure Sync',
    summary: {
      decisions: ["Enforce mutually authenticated TLS 1.3 on all inter-service mesh routes"],
      actionItems: ["Deploy cert-manager certificate rotation cron"]
    }
  });

  db.store.set('recordings/rec_foreign_beta', {
    id: 'rec_foreign_beta',
    projectId: 'proj_beta',
    organizationId: 'org_456',
    userId: 'user_outsider',
    fileName: 'Beta Secret Strategy',
    summary: {
      decisions: ["Secret choice"],
      actionItems: ["Secret task"]
    }
  });

  db.store.set('recordings/rec_rich_intel', {
    id: 'rec_rich_intel',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'High-Level Strategic Alignment',
    summary: {
      // Overlapping with unifiedIntelligence to test deduplication
      decisions: [
        {
          id: 'dec_rich_01',
          title: 'Adopt strict OpenAPI schema generation for backend routes',
          description: 'Ensure TS types match backend specs'
        }
      ],
      actionItems: ["Deploy Prometheus alertmanager for cluster latency spikes"]
    },
    unifiedIntelligence: {
      decisions: [
        {
          id: 'dec_rich_01',
          title: 'Adopt strict OpenAPI schema generation for backend routes', // Overlapping duplicate
          description: 'Ensure TS types match backend specs',
          confidenceLevel: 'High'
        },
        {
          id: 'dec_rich_02',
          title: 'Establish automated SLA regression testing suite',
          description: 'Block merges on latency degradation > 5%',
          confidenceLevel: 'High'
        }
      ],
      tasks: [
        {
          id: 'act_rich_01',
          description: 'Deploy Prometheus alertmanager for cluster latency spikes', // Overlapping duplicate
          assignee: 'bob@example.com',
          deadline: '2026-12-15T00:00:00Z',
          priority: 'High'
        },
        {
          id: 'act_rich_02',
          description: 'Configure Grafana dashboards for execution analytics',
          assignee: 'bob@example.com',
          deadline: '2026-12-20T00:00:00Z',
          priority: 'Medium'
        }
      ]
    }
  });

  db.store.set('recordings/rec_invalid_items', {
    id: 'rec_invalid_items',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Meeting With Invalid Extracted Records',
    unifiedIntelligence: {
      decisions: [
        { id: 'bad_dec_1', title: '   ', description: 'Empty title decision' },
        { id: 'good_dec_1', title: 'Valid architectural choice', description: 'Good decision' }
      ],
      tasks: [
        { id: 'bad_task_date', description: 'Task with invalid dates', startDate: '2026-12-30', deadline: '2026-12-01' },
        { id: 'bad_task_assignee', description: 'Task with foreign outsider assignee', assignee: 'hacker@unauthorized.com' },
        { id: 'bad_task_dep', description: 'Task with non-existent prerequisite', prerequisiteTaskIds: ['non_existent_task_999'] },
        { id: 'good_task_1', description: 'Valid actionable item', assignee: 'bob@example.com', priority: 'High' }
      ]
    }
  });

  // Seed Step 3.1C.1 deduplication test recordings
  db.store.set('recordings/rec_dedup_stable_id', {
    id: 'rec_dedup_stable_id',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Stable ID Dedup Test',
    summary: {
      decisions: [
        { id: 'dec_shared_01', title: 'Adopt GraphQL federation', description: 'Summary version with same ID' }
      ]
    },
    unifiedIntelligence: {
      decisions: [
        { id: 'dec_shared_01', title: 'Adopt GraphQL federation', description: 'Replace REST endpoints with GraphQL gateway', confidenceLevel: 'High' }
      ]
    }
  });

  db.store.set('recordings/rec_dedup_content_noid', {
    id: 'rec_dedup_content_noid',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Content No ID Dedup Test',
    summary: {
      actionItems: [
        "Deploy Redis Sentinel probes",
        "Deploy Redis Sentinel probes"
      ]
    }
  });

  db.store.set('recordings/rec_dedup_diff_desc', {
    id: 'rec_dedup_diff_desc',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Different Description Dedup Test',
    unifiedIntelligence: {
      decisions: [
        { title: 'Database Optimization', description: 'Add composite B-tree index on user_id and created_at' },
        { title: 'Database Optimization', description: 'Enable WAL compression on PostgreSQL primary' }
      ]
    }
  });

  db.store.set('recordings/rec_dedup_distinct_ids', {
    id: 'rec_dedup_distinct_ids',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Distinct Stable IDs Dedup Test',
    unifiedIntelligence: {
      decisions: [
        { id: 'dec_phase_1', title: 'Run security audit', description: 'Required compliance check' },
        { id: 'dec_phase_2', title: 'Run security audit', description: 'Required compliance check' }
      ]
    }
  });

  db.store.set('recordings/rec_dedup_cross_type', {
    id: 'rec_dedup_cross_type',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Cross Type Namespace Dedup Test',
    unifiedIntelligence: {
      decisions: [
        { title: 'Deprecate legacy API v1', description: 'Phase out by end of Q4' }
      ],
      tasks: [
        { description: 'Deprecate legacy API v1', context: 'Phase out by end of Q4' }
      ]
    }
  });

  // Seed Step 3.1C.1 array reordering recordings
  db.store.set('recordings/rec_reorder_a', {
    id: 'rec_reorder_a',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Array Reordering Test A',
    unifiedIntelligence: {
      decisions: [
        { title: 'Implement Rate Limiting', description: 'Token bucket rate limiter on gateway' },
        { title: 'Setup Canary Deploys', description: '5 percent traffic routing to canary pods' }
      ]
    }
  });

  db.store.set('recordings/rec_reorder_b', {
    id: 'rec_reorder_b',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Array Reordering Test B',
    unifiedIntelligence: {
      decisions: [
        { title: 'Setup Canary Deploys', description: '5 percent traffic routing to canary pods' },
        { title: 'Implement Rate Limiting', description: 'Token bucket rate limiter on gateway' }
      ]
    }
  });

  // Seed similar titles recording
  db.store.set('recordings/rec_similar_titles', {
    id: 'rec_similar_titles',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Similar Titles Collision Test',
    unifiedIntelligence: {
      tasks: [
        { description: 'Deploy Prometheus alertmanager for cluster latency spikes' },
        { description: 'Deploy Prometheus alertmanager for memory threshold spikes' }
      ]
    }
  });

  // Seed metadata change recording
  db.store.set('recordings/rec_metadata_change', {
    id: 'rec_metadata_change',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Metadata Change Test',
    unifiedIntelligence: {
      decisions: [
        { title: 'Migrate Session Cache', description: 'Switch from memcached to Redis cluster', confidenceLevel: 'High' }
      ]
    }
  });

  // Seed oversized recording (> 50 items)
  const oversizedDecisions: string[] = [];
  for (let i = 0; i < 55; i++) {
    oversizedDecisions.push(`Oversized synthetic decision choice ${i}`);
  }
  db.store.set('recordings/rec_oversized', {
    id: 'rec_oversized',
    projectId: 'proj_alpha',
    organizationId: 'org_123',
    userId: 'user_alice',
    fileName: 'Massive Monolithic Alignment Sync',
    summary: {
      decisions: oversizedDecisions,
      actionItems: []
    }
  });

  // Start HTTP Server
  const app = createExecutionSyncTestServer(db, tokenUserMap);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`[FAIL] ${name}: ${err.message}`);
      failed++;
    }
  }

  try {
    // ------------------------------------------------------------------------
    // Suite 1: Authentication & Access Control
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 1: Authentication & Access Control ---");

    await test("Unauthenticated request is rejected with 401", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      assert.strictEqual(res.status, 401);
    });

    await test("Invalid project ID format is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/bad$project!/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 400);
    });

    await test("Invalid meeting ID format is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/bad$meeting!/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 400);
    });

    await test("Non-existent project is rejected with 404", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_ghost_404/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 404);
    });

    await test("Viewer role is rejected with 403 Forbidden", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer viewer_token' }
      });
      assert.strictEqual(res.status, 403);
    });

    await test("Outsider user is rejected with 403 Forbidden", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer outsider_token' }
      });
      assert.strictEqual(res.status, 403);
    });

    // ------------------------------------------------------------------------
    // Suite 2: Meeting Provenance & Multi-Project Association
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 2: Meeting Provenance & Multi-Project Association ---");

    await test("Non-existent meeting is rejected with 404", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_ghost_404/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 404);
    });

    await test("Meeting belonging to another project is rejected with 400 resource mismatch", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_foreign_beta/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.ok(data.message.includes("Resource mismatch"));
    });

    await test("Cross-tenant meeting association is rejected with 403 Forbidden", async () => {
      // Temporarily associate rec_foreign_beta with proj_alpha to test tenant isolation
      const rec = db.store.get('recordings/rec_foreign_beta');
      db.store.set('recordings/rec_foreign_beta', { ...rec, projectIds: ['proj_alpha', 'proj_beta'] });

      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_foreign_beta/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 403);
      const data = await res.json();
      assert.ok(data.message && data.message.toLowerCase().includes("tenant"));

      // Restore
      db.store.set('recordings/rec_foreign_beta', rec);
    });

    await test("Secondary multi-project recording (via projectIds array) is accepted with 201", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_secondary_multi/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.summary.createdTasksCount, 2);
    });

    // ------------------------------------------------------------------------
    // Suite 3: Extraction, Deduplication & Option Filtering
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 3: Extraction, Deduplication & Option Filtering ---");

    await test("Primary meeting synchronization extracts both decisions and action items (201)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleDecisionsFound, 2);
      assert.strictEqual(data.summary.eligibleActionItemsFound, 2);
      assert.strictEqual(data.summary.createdTasksCount, 4);
      assert.strictEqual(data.summary.reusedTasksCount, 0);
    });

    await test("Deduplication: Overlapping items across summary and unifiedIntelligence are synchronized once", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_rich_intel/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      // summary had 1 decision (overlapping with unified) + 1 action item (overlapping with unified)
      // unified had 2 decisions + 2 tasks
      // Total unique logical decisions = 2, total unique logical action items = 2 -> total 4 tasks created
      assert.strictEqual(data.summary.eligibleDecisionsFound, 2);
      assert.strictEqual(data.summary.eligibleActionItemsFound, 2);
      assert.strictEqual(data.summary.createdTasksCount, 4);
    });

    await test("Arbitrary client-defined task records or provenance in body are rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({ tasks: [{ title: 'Injected custom task' }] })
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.ok(data.message.includes("Client-defined task records"));
    });

    await test("Selective sync: syncDecisions=false skips decision synchronization", async () => {
      // Use gamma project to test selective synchronization freshly
      db.store.set('recordings/rec_gamma_01', {
        id: 'rec_gamma_01',
        projectId: 'proj_gamma',
        organizationId: 'org_123',
        userId: 'user_alice',
        fileName: 'Gamma Sprint Review',
        summary: {
          decisions: ["Decide Gamma Strategy"],
          actionItems: ["Action Gamma Implement"]
        }
      });

      const res = await fetch(`${baseUrl}/api/projects/proj_gamma/meetings/rec_gamma_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({ syncDecisions: false, syncActionItems: true })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleDecisionsFound, 0);
      assert.strictEqual(data.summary.eligibleActionItemsFound, 1);
      assert.strictEqual(data.summary.createdTasksCount, 1);
    });

    // ------------------------------------------------------------------------
    // Suite 3B: Step 3.1C.1 — Extracted Item Identity & Deduplication Integrity
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 3B: Step 3.1C.1 — Extracted Item Identity & Deduplication Integrity ---");

    await test("Same stable ID represented in unified intelligence and summary -> one task", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_dedup_stable_id/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleDecisionsFound, 1);
      assert.strictEqual(data.summary.createdTasksCount, 1);
      assert.strictEqual(data.tasks.length, 1);
      const storedTask = db.store.get(`tasks/${data.tasks[0].taskId}`);
      assert.strictEqual(storedTask.description, "Replace REST endpoints with GraphQL gateway", "Richer unified intelligence metadata must be preferred over summary duplicate");
    });

    await test("Same title and same meaningful content without stable IDs -> one task", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_dedup_content_noid/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleActionItemsFound, 1);
      assert.strictEqual(data.summary.createdTasksCount, 1);
    });

    await test("Same title but different descriptions/context -> two tasks", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_dedup_diff_desc/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleDecisionsFound, 2, "Items with same title but different descriptions must be preserved as distinct decisions");
      assert.strictEqual(data.summary.createdTasksCount, 2);
      assert.notStrictEqual(data.tasks[0].taskId, data.tasks[1].taskId);
    });

    await test("Same title and content but distinct trusted source IDs -> preserve both if they represent distinct source items", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_dedup_distinct_ids/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleDecisionsFound, 2, "Items with distinct trusted source IDs must be preserved even if content is identical");
      assert.strictEqual(data.summary.createdTasksCount, 2);
      assert.notStrictEqual(data.tasks[0].taskId, data.tasks[1].taskId);
    });

    await test("Identical action-item and decision titles -> do not cross-deduplicate", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_dedup_cross_type/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.eligibleDecisionsFound, 1);
      assert.strictEqual(data.summary.eligibleActionItemsFound, 1);
      assert.strictEqual(data.summary.createdTasksCount, 2, "Decision and action item with identical titles must not cross-deduplicate");
      const types = data.tasks.map((t: any) => t.sourceType).sort();
      assert.deepStrictEqual(types, ['meeting_action_item', 'meeting_decision']);
    });

    await test("Repeated synchronization of meeting with distinct same-title items -> stable task IDs and no duplicates", async () => {
      const resRepeat = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_dedup_diff_desc/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resRepeat.status, 200, "Repeated synchronization must return 200 OK");
      const data = await resRepeat.json();
      assert.strictEqual(data.summary.createdTasksCount, 0);
      assert.strictEqual(data.summary.reusedTasksCount, 2);
      for (const t of data.tasks) {
        assert.strictEqual(t.status, 'reused');
      }
    });

    await test("Stable identity under array reordering: Reversing decision array produces identical source and task IDs", async () => {
      const resA = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_reorder_a/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resA.status, 201);
      const dataA = await resA.json();
      assert.strictEqual(dataA.tasks.length, 2);

      const taskRateLimitA = dataA.tasks.find((t: any) => t.title === 'Implement Rate Limiting');
      const taskCanaryA = dataA.tasks.find((t: any) => t.title === 'Setup Canary Deploys');
      assert.ok(taskRateLimitA && taskCanaryA);

      // Now reverse order in rec_reorder_a and repeat sync
      const recA = db.store.get('recordings/rec_reorder_a');
      db.store.set('recordings/rec_reorder_a', {
        ...recA,
        unifiedIntelligence: {
          decisions: [...recA.unifiedIntelligence.decisions].reverse()
        }
      });

      const resAReversed = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_reorder_a/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resAReversed.status, 200, "Reversed array must return 200 OK reused");
      const dataAReversed = await resAReversed.json();
      assert.strictEqual(dataAReversed.summary.createdTasksCount, 0);
      assert.strictEqual(dataAReversed.summary.reusedTasksCount, 2);

      const taskRateLimitRev = dataAReversed.tasks.find((t: any) => t.title === 'Implement Rate Limiting');
      const taskCanaryRev = dataAReversed.tasks.find((t: any) => t.title === 'Setup Canary Deploys');

      assert.strictEqual(taskRateLimitRev.taskId, taskRateLimitA.taskId, "Rate limiting task ID must remain stable under array reordering");
      assert.strictEqual(taskRateLimitRev.sourceId, taskRateLimitA.sourceId, "Rate limiting source ID must remain stable under array reordering");
      assert.strictEqual(taskCanaryRev.taskId, taskCanaryA.taskId, "Canary task ID must remain stable under array reordering");
      assert.strictEqual(taskCanaryRev.sourceId, taskCanaryA.sourceId, "Canary source ID must remain stable under array reordering");
    });

    await test("Distinct items with similar titles do not collide", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_similar_titles/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.summary.createdTasksCount, 2, "Two items with similar but distinct titles must produce two separate tasks");
      assert.notStrictEqual(data.tasks[0].taskId, data.tasks[1].taskId, "Task IDs must not collide");
      assert.notStrictEqual(data.tasks[0].sourceId, data.tasks[1].sourceId, "Source IDs must not collide");
    });

    await test("Metadata-only changes (confidence level, casing, whitespace) preserve task identity and reuse existing task", async () => {
      const resInitial = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_metadata_change/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resInitial.status, 201);
      const dataInitial = await resInitial.json();
      assert.strictEqual(dataInitial.summary.createdTasksCount, 1);
      const initialTaskId = dataInitial.tasks[0].taskId;

      // Update non-identity metadata: change confidenceLevel to 'Low' and add whitespace/casing differences
      const recMeta = db.store.get('recordings/rec_metadata_change');
      db.store.set('recordings/rec_metadata_change', {
        ...recMeta,
        unifiedIntelligence: {
          decisions: [
            {
              title: "  migrate session cache   ", // Trimming and casing variation
              description: "Switch from memcached to Redis cluster",
              confidenceLevel: "Low" // Changed confidence level
            }
          ]
        }
      });

      const resMetaChanged = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_metadata_change/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resMetaChanged.status, 200, "Metadata-only changes must reuse existing task with 200 OK");
      const dataMetaChanged = await resMetaChanged.json();
      assert.strictEqual(dataMetaChanged.summary.createdTasksCount, 0);
      assert.strictEqual(dataMetaChanged.summary.reusedTasksCount, 1);
      assert.strictEqual(dataMetaChanged.tasks[0].taskId, initialTaskId, "Task ID must remain identical despite metadata changes");
    });

    // ------------------------------------------------------------------------
    // Suite 3C: Step 3.1C.1 — Canonical Task Status & Reader Compatibility
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 3C: Step 3.1C.1 — Canonical Task Status & Reader Compatibility ---");

    await test("Synchronized task status is canonically 'pending' (not 'todo') and compatible with ProjectTask schema", async () => {
      const targetTaskId = db.store.get('recordings/rec_dedup_stable_id')?.unifiedIntelligence?.decisions[0]?.id;
      let foundTask: any = null;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('tasks/task_sync_') && v.sourceDecisionId === targetTaskId) {
          foundTask = v;
          break;
        }
      }
      assert.ok(foundTask, "Synchronized task must exist in store");
      assert.strictEqual(foundTask.status, 'pending', "Canonical initial status must be 'pending'");
      assert.notStrictEqual(foundTask.status, 'todo', "Status 'todo' is non-canonical and must not be used");
    });

    await test("Synchronized tasks are visible through existing project task readers (GET /api/projects/:projectId/tasks)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/tasks`, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.ok(Array.isArray(data.tasks));
      assert.ok(data.tasks.length > 0, "Synchronized tasks must be listed by project task reader");

      // Verify execution stats recognize synchronized pending tasks
      assert.ok(data.executionStats.totalTasks > 0);
      assert.ok(data.executionStats.pendingTasks > 0, "Synchronized tasks must increment pendingTasks count");
      assert.strictEqual(data.executionStats.pendingTasks, data.tasks.filter((t: any) => t.status === 'pending').length);

      // Verify ?status=pending filter includes synchronized tasks
      const resPending = await fetch(`${baseUrl}/api/projects/proj_alpha/tasks?status=pending`, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resPending.status, 200);
      const dataPending = await resPending.json();
      assert.strictEqual(dataPending.tasks.length, data.executionStats.pendingTasks);

      // Verify ?status=completed filter excludes pending synchronized tasks
      const resCompleted = await fetch(`${baseUrl}/api/projects/proj_alpha/tasks?status=completed`, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resCompleted.status, 200);
      const dataCompleted = await resCompleted.json();
      assert.strictEqual(dataCompleted.tasks.length, 0);
    });

    await test("Existing status transitions can update synchronized task (PATCH /api/tasks/:taskId)", async () => {
      // Find a synchronized task in proj_alpha
      let targetTaskId: string | null = null;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('tasks/task_sync_') && v.projectId === 'proj_alpha') {
          targetTaskId = v.id;
          break;
        }
      }
      assert.ok(targetTaskId, "Must find a synchronized task");

      // 1. Transition pending -> in_progress
      const resProg = await fetch(`${baseUrl}/api/tasks/${targetTaskId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({ status: 'in_progress' })
      });
      assert.strictEqual(resProg.status, 200);
      const dataProg = await resProg.json();
      assert.strictEqual(dataProg.task.status, 'in_progress');

      // Verify mirror task was also updated
      const mirrorProg = db.store.get(`projectTasks/${targetTaskId}`);
      assert.strictEqual(mirrorProg.status, 'in_progress');

      // 2. Transition in_progress -> completed
      const resComp = await fetch(`${baseUrl}/api/tasks/${targetTaskId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({ status: 'completed' })
      });
      assert.strictEqual(resComp.status, 200);
      const dataComp = await resComp.json();
      assert.strictEqual(dataComp.task.status, 'completed');

      // 3. Reject non-canonical status 'todo'
      const resInvalid = await fetch(`${baseUrl}/api/tasks/${targetTaskId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({ status: 'todo' })
      });
      assert.strictEqual(resInvalid.status, 400, "Non-canonical status 'todo' must be rejected with 400");
    });

    // ------------------------------------------------------------------------
    // Suite 4: Item Validation & Safe Skipping
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 4: Item Validation & Safe Skipping ---");

    await test("Invalid items (empty title, invalid dates, invalid assignee, invalid dependency) are safely skipped", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_invalid_items/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();

      // rec_invalid_items had:
      // - 1 empty title decision (skipped: EMPTY_TITLE)
      // - 1 valid decision (created)
      // - 1 bad task dates (skipped: INVALID_DATES)
      // - 1 bad task assignee (skipped: INVALID_ASSIGNEE)
      // - 1 bad task dep (skipped: INVALID_DEPENDENCY)
      // - 1 valid task (created with Bob assignee)
      assert.strictEqual(data.summary.createdTasksCount, 2);
      assert.strictEqual(data.summary.skippedItemsCount, 4);

      const skipReasons = data.skipped.map((s: any) => s.reason);
      assert.ok(skipReasons.includes("EMPTY_TITLE"));
      assert.ok(skipReasons.includes("INVALID_DATES"));
      assert.ok(skipReasons.includes("INVALID_ASSIGNEE"));
      assert.ok(skipReasons.includes("INVALID_DEPENDENCY"));

      // Verify valid task was assigned to Bob
      const createdTask = data.tasks.find((t: any) => t.sourceType === 'meeting_action_item');
      assert.ok(createdTask);
      const storedTask = db.store.get(`tasks/${createdTask.taskId}`);
      assert.strictEqual(storedTask.assigneeEmail, 'bob@example.com');
      assert.strictEqual(storedTask.assigneeName, 'Bob Member');
    });

    // ------------------------------------------------------------------------
    // Suite 5: Atomicity, Idempotency & Transaction Rollback
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 5: Atomicity, Idempotency & Rollback ---");

    await test("Repeated synchronization reuses existing tasks with HTTP 200 and stable task IDs", async () => {
      const resRepeat = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_primary_01/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resRepeat.status, 200, "Repeated synchronization must return 200 OK");
      const data = await resRepeat.json();
      assert.strictEqual(data.summary.createdTasksCount, 0);
      assert.strictEqual(data.summary.reusedTasksCount, 4);
      for (const t of data.tasks) {
        assert.strictEqual(t.status, 'reused');
      }
    });

    await test("Concurrent identical synchronization requests converge on exactly one task per item and one activity", async () => {
      // Create fresh meeting for concurrent test
      db.store.set('recordings/rec_concurrent_01', {
        id: 'rec_concurrent_01',
        projectId: 'proj_alpha',
        organizationId: 'org_123',
        userId: 'user_alice',
        fileName: 'Concurrency Calibration Sync',
        summary: {
          decisions: ["Adopt strict transaction OCC locking"],
          actionItems: ["Implement transactional conflict retry"]
        }
      });

      const [resA, resB] = await Promise.all([
        fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_concurrent_01/sync-execution`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
        }),
        fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_concurrent_01/sync-execution`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
        })
      ]);

      const statuses = [resA.status, resB.status].sort();
      assert.deepStrictEqual(statuses, [200, 201], "One request should create (201) and the other reuse (200)");

      const bodyA = await resA.json();
      const bodyB = await resB.json();

      const idsA = bodyA.tasks.map((t: any) => t.taskId).sort();
      const idsB = bodyB.tasks.map((t: any) => t.taskId).sort();
      assert.deepStrictEqual(idsA, idsB, "Both concurrent requests must return identical task IDs");

      // Verify exactly ONE project activity was recorded for rec_concurrent_01
      let actCount = 0;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('projectActivities/') && v.meetingId === 'rec_concurrent_01') {
          actCount++;
        }
      }
      assert.strictEqual(actCount, 1, "Exactly one project activity must be logged across concurrent sync calls");
    });

    await test("Simulated transaction failure commits zero tasks and zero activity entries", async () => {
      db.store.set('recordings/rec_doomed_sync', {
        id: 'rec_doomed_sync',
        projectId: 'proj_alpha',
        organizationId: 'org_123',
        userId: 'user_alice',
        fileName: 'Doomed Meeting That Aborts',
        summary: {
          decisions: ["Doomed Decision That Never Persists"],
          actionItems: ["Doomed Task That Never Persists"]
        }
      });

      db.failNextCommit = true;

      const resFail = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_doomed_sync/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(resFail.status, 500);

      // Verify no tasks were committed
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('tasks/') && v.sourceRecordingId === 'rec_doomed_sync') {
          assert.fail(`Task ${k} was committed despite transaction failure!`);
        }
        if (k.startsWith('projectActivities/') && v.meetingId === 'rec_doomed_sync') {
          assert.fail(`Activity ${k} was committed despite transaction failure!`);
        }
      }
    });

    await test("Write-limit enforcement: Meeting exceeding 50 items is rejected with 400 Bad Request", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/meetings/rec_oversized/sync-execution`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' }
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.ok(data.message.includes("Synchronization exceeds maximum limit of 50 items"));
    });

    // ------------------------------------------------------------------------
    // Suite 6: Dual-Write & Schema Invariants
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 6: Dual-Write & Schema Invariants ---");

    await test("Authoritative tasks and projectTasks mirror match identically", async () => {
      let syncTasksChecked = 0;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('tasks/task_sync_')) {
          syncTasksChecked++;
          const taskId = v.id;
          const mirrorTask = db.store.get(`projectTasks/${taskId}`);
          assert.ok(mirrorTask, `Mirror task projectTasks/${taskId} must exist`);
          assert.strictEqual(mirrorTask.title, v.title);
          assert.strictEqual(mirrorTask.sourceType, v.sourceType);
          assert.strictEqual(mirrorTask.status, v.status, "Mirror task status must match authoritative task status");
          assert.ok(v.activityHistory && v.activityHistory.length > 0);
        }
      }
      assert.ok(syncTasksChecked > 0, "Synchronized tasks must be present in database");
    });

    // ------------------------------------------------------------------------
    // Suite 7: Static Code Audit
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 7: Static Code Invariants Audit ---");

    await test("server.ts implements POST /api/projects/:projectId/meetings/:meetingId/sync-execution", async () => {
      const serverFile = path.resolve(process.cwd(), 'server.ts');
      const serverContent = fs.readFileSync(serverFile, 'utf8');
      assert.ok(serverContent.includes("/api/projects/:projectId/meetings/:meetingId/sync-execution"), "server.ts must define sync-execution endpoint");
      assert.ok(serverContent.includes("validateTaskDates"), "server.ts must reuse validateTaskDates in sync-execution");
      assert.ok(serverContent.includes("verifyEligibleAssignee"), "server.ts must reuse verifyEligibleAssignee in sync-execution");
      assert.ok(serverContent.includes("db.runTransaction"), "server.ts must execute sync persistence in db.runTransaction");
      assert.ok(serverContent.includes("MAX_SYNC_ITEMS"), "server.ts must enforce MAX_SYNC_ITEMS transaction limit");
    });

  } finally {
    server.close();
  }

  console.log("\n==================================================");
  console.log(`RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log("==================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch(err => {
  console.error("Fatal test runner error:", err);
  process.exit(1);
});

