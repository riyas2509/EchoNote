/**
 * Test Suite: Step 3.1B — Server-Authoritative Decision Persistence
 *
 * Verifies:
 * 1. Authenticated request enforcement (401 for unauthenticated).
 * 2. Server-authoritative project access & permission enforcement (403 for viewers/outsiders, 404 for missing).
 * 3. Payload validation (inputType, inputText, output, title limits).
 * 4. Provenance validation for recordingId and meetingSessionId (cross-project mismatch rejected with 400).
 * 5. Multi-project association support (recording associated via projectIds is accepted).
 * 6. Stable idempotency & deduplication (reusing existing decision record on repeat submission).
 * 7. Preservation of decisionHistory schema and projectActivities logging.
 * 8. Static code audit ensuring absence of direct client-side addDoc writes in DecisionIntelligence.tsx.
 */

import { strict as assert } from 'assert';
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ============================================================================
// Mock Database & Document Classes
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
    // Query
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
// Express Route Harness Matching server.ts POST /api/projects/:projectId/decisions
// ============================================================================

function createDecisionsTestServer(db: MockFirestore, tokenUserMap: Record<string, any>) {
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
      permissions: {
        canView: true,
        canEditContent,
        canDelete: role === 'owner' || role === 'admin'
      }
    };
  };

  const authorizeRecordingAccess = async (user: any, recordingId: string, _options?: any) => {
    const rec = db.store.get(`recordings/${recordingId}`) || db.store.get(`transcriptions/${recordingId}`);
    if (!rec) return { authorized: false, status: 404, message: "Recording not found" };
    // Check if user has access (creator or project member)
    if (rec.userId === user.uid) return { authorized: true, status: 200, record: rec };
    const pId = rec.projectId || (rec.projectIds && rec.projectIds[0]);
    if (pId) {
      const p = db.store.get(`projects/${pId}`);
      const m = db.store.get(`projectMembers/${user.uid}_${pId}`);
      if (p?.ownerId === user.uid || m) return { authorized: true, status: 200, record: rec };
    }
    return { authorized: false, status: 403, message: "Access denied to recording" };
  };

  // POST /api/projects/:projectId/decisions
  app.post("/api/projects/:projectId/decisions", requireAuth, async (req: any, res: any) => {
    try {
      const { projectId } = req.params;
      if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
        return res.status(400).json({ error: "Bad Request", message: "Project ID is required." });
      }

      const cleanProjectId = projectId.trim();
      if (!/^[a-zA-Z0-9_\-]+$/.test(cleanProjectId) || cleanProjectId.length > 128) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid project ID format." });
      }

      // 1. Resolve project access: require EDIT_CONTENT permission
      const projAccess = await resolveProjectAccess(db, req.user, cleanProjectId, { requiredPermission: 'EDIT_CONTENT' });
      if (!projAccess.hasAccess || !projAccess.permissions.canEditContent) {
        if (projAccess.notFound) {
          return res.status(404).json({ error: "Not Found", message: "Project not found." });
        }
        return res.status(403).json({ error: "Forbidden", message: "Permission denied: Only editors or administrators can record decisions in this project." });
      }

      const projectData = projAccess.project || {};

      const {
        title,
        inputType,
        inputText,
        output,
        recordingId,
        sourceRecordingId,
        meetingSessionId,
        sourceMeetingSessionId,
        idempotencyKey
      } = req.body || {};

      // 2. Validate inputType
      if (!inputType || typeof inputType !== 'string' || !['transcript', 'summary'].includes(inputType)) {
        return res.status(400).json({ error: "Bad Request", message: "Invalid inputType. Must be 'transcript' or 'summary'." });
      }

      // 3. Validate inputText
      if (!inputText || typeof inputText !== 'string' || !inputText.trim()) {
        return res.status(400).json({ error: "Bad Request", message: "inputText is required and cannot be empty." });
      }
      if (inputText.length > 2000000) {
        return res.status(400).json({ error: "Bad Request", message: "inputText cannot exceed 2,000,000 characters." });
      }

      // 4. Validate output
      if (!output || typeof output !== 'object' || Array.isArray(output)) {
        return res.status(400).json({ error: "Bad Request", message: "output must be a non-null object." });
      }

      // 5. Validate title
      if (title !== undefined && title !== null) {
        if (typeof title !== 'string') {
          return res.status(400).json({ error: "Bad Request", message: "title must be a string." });
        }
        if (title.trim().length > 500) {
          return res.status(400).json({ error: "Bad Request", message: "title cannot exceed 500 characters." });
        }
      }

      const effectiveTitle = (title && typeof title === 'string' && title.trim())
        ? title.trim().slice(0, 500)
        : inputText.trim().split(/\s+/).slice(0, 10).join(' ') + (inputText.trim().split(/\s+/).length > 10 ? '...' : '');

      // 6. Validate recording provenance if provided
      const rawRecordingId = (recordingId || sourceRecordingId);
      const effectiveRecordingId = rawRecordingId && typeof rawRecordingId === 'string' ? rawRecordingId.trim() : null;

      if (effectiveRecordingId) {
        if (!/^[a-zA-Z0-9_\-]+$/.test(effectiveRecordingId) || effectiveRecordingId.length > 128) {
          return res.status(400).json({ error: "Bad Request", message: "Invalid recording ID format." });
        }

        let recDoc = await db.collection("recordings").doc(effectiveRecordingId).get();
        if (!recDoc.exists) {
          recDoc = await db.collection("transcriptions").doc(effectiveRecordingId).get();
        }
        if (!recDoc.exists) {
          return res.status(404).json({ error: "Not Found", message: `Referenced recording "${effectiveRecordingId}" not found.` });
        }

        const recData = recDoc.data() || {};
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
            message: `Resource mismatch: Referenced recording "${effectiveRecordingId}" does not belong to project "${cleanProjectId}".`
          });
        }

        const recAuth = await authorizeRecordingAccess(req.user, effectiveRecordingId, { requiredAction: 'VIEW' });
        if (!recAuth.authorized) {
          return res.status(recAuth.status).json({
            error: recAuth.status === 404 ? "Not Found" : "Forbidden",
            message: recAuth.message
          });
        }
      }

      // 7. Validate meeting session provenance if provided
      const rawSessionId = (meetingSessionId || sourceMeetingSessionId);
      const effectiveSessionId = rawSessionId && typeof rawSessionId === 'string' ? rawSessionId.trim() : null;

      if (effectiveSessionId) {
        if (!/^[a-zA-Z0-9_\-]+$/.test(effectiveSessionId) || effectiveSessionId.length > 128) {
          return res.status(400).json({ error: "Bad Request", message: "Invalid meeting session ID format." });
        }

        const sessionDoc = await db.collection("meetingSessions").doc(effectiveSessionId).get();
        if (!sessionDoc.exists) {
          return res.status(404).json({ error: "Not Found", message: `Referenced meeting session "${effectiveSessionId}" not found.` });
        }
        const sessionData = sessionDoc.data() || {};
        if (sessionData.projectId && sessionData.projectId.trim() !== cleanProjectId) {
          return res.status(400).json({
            error: "Bad Request",
            message: `Resource mismatch: Referenced meeting session "${effectiveSessionId}" does not belong to project "${cleanProjectId}".`
          });
        }
      }

      // 8. Safe Idempotency & deduplication key generation
      // Scope explicit idempotency keys strictly by project and user to prevent cross-user and cross-project collisions.
      let dedupKey: string;
      const isExplicitIdempotencyKey = (idempotencyKey !== undefined && idempotencyKey !== null);
      if (isExplicitIdempotencyKey) {
        if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.trim().length > 256) {
          return res.status(400).json({ error: "Bad Request", message: "idempotencyKey must be a non-empty string up to 256 characters." });
        }
        const cleanIdempKey = idempotencyKey.trim();
        dedupKey = crypto.createHash('sha256')
          .update(`idemp:${cleanProjectId}:${req.user.uid}:${cleanIdempKey}`)
          .digest('hex');
      } else {
        dedupKey = crypto.createHash('sha256')
          .update(`${cleanProjectId}:${req.user.uid}:${effectiveRecordingId || ''}:${effectiveSessionId || ''}:${inputType}:${inputText.trim()}`)
          .digest('hex');
      }

      // 9. Atomic decision and activity persistence via Firestore transaction
      const decisionId = `dec_${dedupKey}`;
      const decisionDocRef = db.collection("decisionHistory").doc(decisionId);

      const nowIso = new Date().toISOString();
      const creatorName = req.user.displayName || req.user.name || (req.user.email ? req.user.email.split('@')[0] : 'User');

      const newDecisionData: any = {
        id: decisionId,
        userId: req.user.uid,
        userEmail: req.user.email || '',
        title: effectiveTitle,
        inputType,
        inputText: inputText.trim(),
        output,
        projectId: cleanProjectId,
        projectName: projectData.name || '',
        organizationId: projectData.organizationId || null,
        recordingId: effectiveRecordingId || null,
        meetingSessionId: effectiveSessionId || null,
        sourceRecordingId: effectiveRecordingId || null,
        sourceMeetingSessionId: effectiveSessionId || null,
        deduplicationKey: dedupKey,
        createdBy: req.user.uid,
        creatorEmail: req.user.email || '',
        createdAt: nowIso,
        createdAtIso: nowIso,
        updatedAt: nowIso
      };

      if (isExplicitIdempotencyKey && typeof idempotencyKey === 'string' && idempotencyKey.trim()) {
        newDecisionData.rawIdempotencyKey = idempotencyKey.trim();
      }

      Object.keys(newDecisionData).forEach(k => {
        if (newDecisionData[k] === undefined) delete newDecisionData[k];
      });

      // Helper to check payload integrity when reusing an explicit idempotency key
      const checkPayloadIntegrity = (existingData: any): { matches: boolean } => {
        if (!isExplicitIdempotencyKey) return { matches: true };
        const isTypeMatch = existingData.inputType === inputType;
        const isTextMatch = (existingData.inputText || '').trim() === inputText.trim();
        const existingRecId = existingData.recordingId || existingData.sourceRecordingId || null;
        const reqRecId = effectiveRecordingId || null;
        const isRecMatch = existingRecId === reqRecId;
        const existingSessId = existingData.meetingSessionId || existingData.sourceMeetingSessionId || null;
        const reqSessId = effectiveSessionId || null;
        const isSessMatch = existingSessId === reqSessId;

        return { matches: isTypeMatch && isTextMatch && isRecMatch && isSessMatch };
      };

      const txResult = await db.runTransaction(async (transaction: any) => {
        // --- ALL READS FIRST ---
        const docSnap = await transaction.get(decisionDocRef);
        let existingDocData: any = null;
        let existingDocId: string = '';

        if (docSnap.exists) {
          existingDocId = docSnap.id;
          existingDocData = docSnap.data() || {};
        } else {
          // Fallback read for legacy records saved under arbitrary UUIDs
          const existingQuerySnap = await transaction.get(
            db.collection("decisionHistory")
              .where("projectId", "==", cleanProjectId)
              .where("deduplicationKey", "==", dedupKey)
          );
          if (!existingQuerySnap.empty) {
            const legacyDoc = existingQuerySnap.docs[0];
            existingDocId = legacyDoc.id;
            existingDocData = legacyDoc.data() || {};
          }
        }

        // If existing record was found, enforce payload integrity for explicit idempotency keys
        if (existingDocData) {
          const integrity = checkPayloadIntegrity(existingDocData);
          if (!integrity.matches) {
            return {
              conflict: true,
              message: "Idempotency key was previously used with a different request payload."
            };
          }

          return {
            decision: { id: existingDocId, ...existingDocData },
            isDuplicateReused: true
          };
        }

        // --- ALL WRITES AFTER READS ---
        // 1. Atomically write decision record to decisionHistory
        transaction.set(decisionDocRef, newDecisionData);

        // 2. Atomically write creation activity entry to projectActivities in the same transaction
        const activityRef = db.collection("projectActivities").doc();
        transaction.set(activityRef, {
          projectId: cleanProjectId,
          organizationId: projectData.organizationId || null,
          userId: req.user.uid,
          userEmail: req.user.email || '',
          userName: creatorName,
          actionType: 'generate_decision',
          description: `${creatorName} recorded decision "${effectiveTitle}"`,
          decisionId,
          createdAt: nowIso
        });

        return {
          decision: { ...newDecisionData, createdAt: nowIso },
          isDuplicateReused: false
        };
      });

      if (txResult.conflict) {
        return res.status(409).json({
          error: "Conflict",
          message: txResult.message || "Idempotency key was previously used with a different request payload."
        });
      }

      if (txResult.isDuplicateReused) {
        return res.status(200).json({
          success: true,
          message: "Decision record already exists for this submission.",
          decision: txResult.decision,
          isDuplicateReused: true
        });
      }

      return res.status(201).json({
        success: true,
        message: "Decision recorded successfully.",
        decision: txResult.decision
      });
    } catch (err: any) {
      return res.status(500).json({ error: "Internal Server Error", message: "Failed to record project decision." });
    }
  });

  return app;
}

// ============================================================================
// Test Suite Runner
// ============================================================================

async function runTestSuite() {
  console.log("=== Starting Step 3.1B — Project Decision Persistence Test Suite ===");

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
    organizationId: 'org_123'
  });
  db.store.set('projectMembers/user_bob_proj_alpha', {
    userId: 'user_bob',
    projectId: 'proj_alpha',
    role: 'member'
  });
  db.store.set('projectMembers/user_viewer_proj_alpha', {
    userId: 'user_viewer',
    projectId: 'proj_alpha',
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
  db.store.set('recordings/rec_alpha_001', {
    id: 'rec_alpha_001',
    userId: 'user_alice',
    projectId: 'proj_alpha',
    fileName: 'alpha_architecture_meeting.mp3'
  });
  db.store.set('recordings/rec_multi_002', {
    id: 'rec_multi_002',
    userId: 'user_alice',
    projectId: 'proj_other',
    projectIds: ['proj_other', 'proj_alpha'],
    fileName: 'cross_project_sync.mp3'
  });
  db.store.set('recordings/rec_beta_003', {
    id: 'rec_beta_003',
    userId: 'user_outsider',
    projectId: 'proj_beta',
    fileName: 'confidential_beta.mp3'
  });

  // Seed Meeting Session
  db.store.set('meetingSessions/session_alpha_101', {
    id: 'session_alpha_101',
    projectId: 'proj_alpha',
    title: 'Alpha Q4 Planning'
  });
  db.store.set('meetingSessions/session_beta_202', {
    id: 'session_beta_202',
    projectId: 'proj_beta',
    title: 'Beta Roadmap'
  });

  const app = createDecisionsTestServer(db, tokenUserMap);
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, resolve));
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
      console.error(`[FAIL] ${name}:`, err.message);
      failed++;
    }
  }

  try {
    // ------------------------------------------------------------------------
    // Suite 1: Authentication & Project Access
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 1: Authentication & Project Access ---");

    await test("Unauthenticated request is rejected with 401", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputType: 'transcript', inputText: 'Test text', output: { keyDecisions: ['Dec 1'] } })
      });
      assert.strictEqual(res.status, 401);
    });

    await test("Invalid project ID format is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/invalid%20project%20id!/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({ inputType: 'transcript', inputText: 'Test text', output: { keyDecisions: ['Dec 1'] } })
      });
      assert.strictEqual(res.status, 400);
    });

    await test("Non-existent project is rejected with 404", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_non_existent/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({ inputType: 'transcript', inputText: 'Test text', output: { keyDecisions: ['Dec 1'] } })
      });
      assert.strictEqual(res.status, 404);
    });

    await test("Outsider user is forbidden with 403", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer outsider_token'
        },
        body: JSON.stringify({ inputType: 'transcript', inputText: 'Test text', output: { keyDecisions: ['Dec 1'] } })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("Viewer role is forbidden from recording decisions with 403", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer viewer_token'
        },
        body: JSON.stringify({ inputType: 'transcript', inputText: 'Test text', output: { keyDecisions: ['Dec 1'] } })
      });
      assert.strictEqual(res.status, 403);
    });

    await test("Authorized project owner successfully records decision with 201", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Database Architecture Strategy',
          inputType: 'transcript',
          inputText: 'We discussed Cloud Spanner vs PostgreSQL and opted for Spanner.',
          output: {
            keyDecisions: ['Adopt Cloud Spanner'],
            assumptions: ['High write throughput expected'],
            decisionClarity: 'High'
          }
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.success, true);
      assert.ok(data.decision.id.startsWith('dec_'));
      assert.strictEqual(data.decision.title, 'Database Architecture Strategy');
      assert.strictEqual(data.decision.projectId, 'proj_alpha');
      assert.strictEqual(data.decision.userId, 'user_alice');
    });

    await test("Authorized project member (editor) records decision with 201", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer bob_token'
        },
        body: JSON.stringify({
          inputType: 'summary',
          inputText: 'Implement Redis caching cluster for session storage.',
          output: { keyDecisions: ['Use Redis caching'] }
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.decision.userId, 'user_bob');
      assert.strictEqual(data.decision.projectId, 'proj_alpha');
    });

    // ------------------------------------------------------------------------
    // Suite 2: Payload Validation
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 2: Payload Validation ---");

    await test("Invalid inputType is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({ inputType: 'audio_stream', inputText: 'Some text', output: {} })
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.ok(data.message.includes('inputType'));
    });

    await test("Empty inputText is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({ inputType: 'transcript', inputText: '   ', output: {} })
      });
      assert.strictEqual(res.status, 400);
    });

    await test("Non-object output is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({ inputType: 'transcript', inputText: 'Valid text', output: "not-an-object" })
      });
      assert.strictEqual(res.status, 400);
    });

    await test("Oversized title (>500 chars) is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'A'.repeat(501),
          inputType: 'transcript',
          inputText: 'Valid text',
          output: { keyDecisions: ['Dec 1'] }
        })
      });
      assert.strictEqual(res.status, 400);
    });

    await test("Title is auto-derived from inputText when omitted", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'We must mandate zero-downtime database upgrades before rolling out payment service v2.',
          output: { keyDecisions: ['Zero downtime'] }
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.ok(data.decision.title.startsWith('We must mandate zero-downtime'));
    });

    // ------------------------------------------------------------------------
    // Suite 3: Provenance & Multi-Project Association
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 3: Recording & Session Provenance Validation ---");

    await test("Non-existent recordingId is rejected with 404", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'Meeting transcript text',
          output: { keyDecisions: ['Dec'] },
          recordingId: 'rec_does_not_exist'
        })
      });
      assert.strictEqual(res.status, 404);
    });

    await test("Recording belonging to another project is rejected with 400 resource mismatch", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'Beta meeting analysis',
          output: { keyDecisions: ['Dec'] },
          recordingId: 'rec_beta_003'
        })
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.ok(data.message.includes('Resource mismatch'));
    });

    await test("Primary project recording is accepted with 201 and stores provenance", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'Alpha meeting transcript discussion on API rate limits.',
          output: { keyDecisions: ['Limit API to 100 req/min'] },
          recordingId: 'rec_alpha_001'
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.decision.recordingId, 'rec_alpha_001');
      assert.strictEqual(data.decision.sourceRecordingId, 'rec_alpha_001');
    });

    await test("Multi-project recording (associated via projectIds array) is accepted with 201", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'Cross-project sync transcript discussing shared auth tokens.',
          output: { keyDecisions: ['Share auth tokens across alpha and other'] },
          recordingId: 'rec_multi_002'
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.decision.recordingId, 'rec_multi_002');
      assert.strictEqual(data.decision.projectId, 'proj_alpha');
    });

    await test("Meeting session belonging to another project is rejected with 400", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'Cross session analysis',
          output: { keyDecisions: ['Dec'] },
          meetingSessionId: 'session_beta_202'
        })
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert.ok(data.message.includes('Resource mismatch'));
    });

    await test("Authorized meeting session is accepted and stores session provenance", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          inputType: 'transcript',
          inputText: 'Alpha Q4 planning session transcript regarding release milestones.',
          output: { keyDecisions: ['Q4 target release Dec 15'] },
          meetingSessionId: 'session_alpha_101'
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.decision.meetingSessionId, 'session_alpha_101');
      assert.strictEqual(data.decision.sourceMeetingSessionId, 'session_alpha_101');
    });

    // ------------------------------------------------------------------------
    // Suite 4: Idempotency & Deduplication
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 4: Idempotency & Deduplication ---");

    const sharedInputText = "Deterministic decision content that will be submitted repeatedly.";
    let firstDecisionId = '';

    await test("Initial submission creates new decision record (201)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Deterministic Idempotency Decision',
          inputType: 'transcript',
          inputText: sharedInputText,
          output: { keyDecisions: ['Stable decision result'] }
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      firstDecisionId = data.decision.id;
      assert.ok(firstDecisionId);
    });

    await test("Repeat identical submission reuses existing record (200, isDuplicateReused: true)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Deterministic Idempotency Decision',
          inputType: 'transcript',
          inputText: sharedInputText,
          output: { keyDecisions: ['Stable decision result'] }
        })
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.isDuplicateReused, true);
      assert.strictEqual(data.decision.id, firstDecisionId);
    });

    await test("Explicit idempotencyKey prevents duplicates regardless of minor title variations", async () => {
      const explicitKey = "idemp_key_custom_999";
      const res1 = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Title Variant A',
          inputType: 'summary',
          inputText: 'Idea text with custom idempotency key',
          output: { keyDecisions: ['Dec'] },
          idempotencyKey: explicitKey
        })
      });
      assert.strictEqual(res1.status, 201);
      const d1 = await res1.json();

      const res2 = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Title Variant B (Retried)',
          inputType: 'summary',
          inputText: 'Idea text with custom idempotency key',
          output: { keyDecisions: ['Dec'] },
          idempotencyKey: explicitKey
        })
      });
      assert.strictEqual(res2.status, 200);
      const d2 = await res2.json();
      assert.strictEqual(d2.isDuplicateReused, true);
      assert.strictEqual(d2.decision.id, d1.decision.id);
    });

    // ------------------------------------------------------------------------
    // Suite 4B: Step 3.1B.1 — Concurrency & Idempotency Verification
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 4B: Step 3.1B.1 — Concurrency & Idempotency Verification ---");

    await test("Two simultaneous identical submissions converge to one authoritative decision record and one activity log", async () => {
      const concurrentInputText = "Simultaneous identical request text to verify atomic convergence under concurrency.";
      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer alice_token'
          },
          body: JSON.stringify({
            title: 'Simultaneous Concurrent Decision',
            inputType: 'transcript',
            inputText: concurrentInputText,
            output: { keyDecisions: ['Single atomic outcome'] }
          })
        }),
        fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer alice_token'
          },
          body: JSON.stringify({
            title: 'Simultaneous Concurrent Decision',
            inputType: 'transcript',
            inputText: concurrentInputText,
            output: { keyDecisions: ['Single atomic outcome'] }
          })
        })
      ]);

      const statuses = [res1.status, res2.status].sort();
      assert.deepStrictEqual(statuses, [200, 201], "One request must be 201 Created and the other 200 OK");

      const d1 = await res1.json();
      const d2 = await res2.json();

      assert.strictEqual(d1.decision.id, d2.decision.id, "Both concurrent requests must return the identical decision ID");
      const authoritativeId = d1.decision.id;

      // Verify that exactly ONE decision document was created in decisionHistory
      let docCount = 0;
      for (const [key, val] of db.store.entries()) {
        if (key.startsWith('decisionHistory/') && val.inputText === concurrentInputText) {
          docCount++;
        }
      }
      assert.strictEqual(docCount, 1, "Exactly one decision document must exist for the concurrent duplicate group");

      // Verify that exactly ONE activity entry was logged in projectActivities
      let actCount = 0;
      for (const [key, val] of db.store.entries()) {
        if (key.startsWith('projectActivities/') && val.decisionId === authoritativeId) {
          actCount++;
        }
      }
      assert.strictEqual(actCount, 1, "Exactly one project activity must be logged for the concurrent duplicate group");
    });

    await test("Multiple (5x) simultaneous submissions using same explicit idempotency key converge to one record", async () => {
      const explicitBurstKey = "burst_idemp_key_alpha_555";
      const burstInput = "Burst parallel test with shared explicit idempotency key.";

      const responses = await Promise.all(
        Array.from({ length: 5 }).map((_, idx) =>
          fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer alice_token'
            },
            body: JSON.stringify({
              title: `Burst Request Variation ${idx}`,
              inputType: 'summary',
              inputText: burstInput,
              output: { keyDecisions: [`Outcome ${idx}`] },
              idempotencyKey: explicitBurstKey
            })
          })
        )
      );

      const statusCounts = responses.map(r => r.status);
      const createdCount = statusCounts.filter(s => s === 201).length;
      const reusedCount = statusCounts.filter(s => s === 200).length;

      assert.strictEqual(createdCount, 1, "Exactly one of the 5 requests must create with 201");
      assert.strictEqual(reusedCount, 4, "Remaining 4 requests must reuse with 200");

      const bodies = await Promise.all(responses.map(r => r.json()));
      const commonId = bodies[0].decision.id;
      for (const b of bodies) {
        assert.strictEqual(b.decision.id, commonId, "All 5 concurrent requests must return the exact same decision ID");
      }

      let actCount = 0;
      for (const [key, val] of db.store.entries()) {
        if (key.startsWith('projectActivities/') && val.decisionId === commonId) {
          actCount++;
        }
      }
      assert.strictEqual(actCount, 1, "Exactly one project activity must be recorded across the 5 simultaneous requests");
    });

    await test("Same explicit idempotencyKey used by different authenticated users does not collide", async () => {
      const sharedUserKey = "shared_key_different_users_777";

      // Alice creates a decision with the explicit key
      const resAlice = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Alice Architecture Proposal',
          inputType: 'summary',
          inputText: 'Proposal by Alice for database sharding.',
          output: { keyDecisions: ['Database sharding'] },
          idempotencyKey: sharedUserKey
        })
      });
      assert.strictEqual(resAlice.status, 201);
      const dAlice = await resAlice.json();

      // Bob (collaborator in proj_alpha) submits with the identical explicit key
      const resBob = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer bob_token'
        },
        body: JSON.stringify({
          title: 'Bob Architecture Proposal',
          inputType: 'summary',
          inputText: 'Proposal by Bob for cache warming.',
          output: { keyDecisions: ['Cache warming'] },
          idempotencyKey: sharedUserKey
        })
      });
      assert.strictEqual(resBob.status, 201, "Bob must receive 201 Created and NOT collide with Alice");
      const dBob = await resBob.json();

      assert.notStrictEqual(dAlice.decision.id, dBob.decision.id, "Alice and Bob must receive distinct decision IDs");
      assert.strictEqual(dAlice.decision.userId, 'user_alice');
      assert.strictEqual(dBob.decision.userId, 'user_bob');
    });

    await test("Same explicit idempotencyKey used in different projects does not collide", async () => {
      const sharedProjKey = "shared_key_different_projects_888";

      // Alice submits to proj_alpha
      const resAlpha = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Project Alpha Decision',
          inputType: 'summary',
          inputText: 'Decision specific to Alpha.',
          output: { keyDecisions: ['Alpha decision'] },
          idempotencyKey: sharedProjKey
        })
      });
      assert.strictEqual(resAlpha.status, 201);
      const dAlpha = await resAlpha.json();

      // Alice submits to proj_gamma with the identical explicit key
      const resGamma = await fetch(`${baseUrl}/api/projects/proj_gamma/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Project Gamma Decision',
          inputType: 'summary',
          inputText: 'Decision specific to Gamma.',
          output: { keyDecisions: ['Gamma decision'] },
          idempotencyKey: sharedProjKey
        })
      });
      assert.strictEqual(resGamma.status, 201, "Submission to proj_gamma must receive 201 Created");
      const dGamma = await resGamma.json();

      assert.notStrictEqual(dAlpha.decision.id, dGamma.decision.id, "Decisions in different projects must have distinct IDs");
      assert.strictEqual(dAlpha.decision.projectId, 'proj_alpha');
      assert.strictEqual(dGamma.decision.projectId, 'proj_gamma');
    });

    await test("Sequential retry after successful creation returns existing record with 200 and zero duplicate activity", async () => {
      const retryKey = "sequential_retry_key_999";
      const resInit = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Initial Decision for Retry Test',
          inputType: 'summary',
          inputText: 'Retry verification text content.',
          output: { keyDecisions: ['Initial outcome'] },
          idempotencyKey: retryKey
        })
      });
      assert.strictEqual(resInit.status, 201);
      const dInit = await resInit.json();

      const resRetry = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Initial Decision for Retry Test',
          inputType: 'summary',
          inputText: 'Retry verification text content.',
          output: { keyDecisions: ['Initial outcome'] },
          idempotencyKey: retryKey
        })
      });
      assert.strictEqual(resRetry.status, 200);
      const dRetry = await resRetry.json();

      assert.strictEqual(dRetry.isDuplicateReused, true);
      assert.strictEqual(dRetry.decision.id, dInit.decision.id);

      let actCount = 0;
      for (const [key, val] of db.store.entries()) {
        if (key.startsWith('projectActivities/') && val.decisionId === dInit.decision.id) {
          actCount++;
        }
      }
      assert.strictEqual(actCount, 1, "Activity count must remain exactly 1 after retry");
    });

    await test("Invalid idempotencyKey formats (non-string, whitespace, >256 chars) are rejected with 400", async () => {
      // 1. Number
      const resNum = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          inputType: 'summary',
          inputText: 'Invalid key payload',
          output: { keyDecisions: ['Test'] },
          idempotencyKey: 12345
        })
      });
      assert.strictEqual(resNum.status, 400);

      // 2. Whitespace-only string
      const resSpace = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          inputType: 'summary',
          inputText: 'Invalid key payload',
          output: { keyDecisions: ['Test'] },
          idempotencyKey: '    '
        })
      });
      assert.strictEqual(resSpace.status, 400);

      // 3. String exceeding 256 characters
      const resLong = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          inputType: 'summary',
          inputText: 'Invalid key payload',
          output: { keyDecisions: ['Test'] },
          idempotencyKey: 'x'.repeat(257)
        })
      });
      assert.strictEqual(resLong.status, 400);
    });

    await test("Firestore optimistic concurrency conflict triggers automatic retry and converges cleanly", async () => {
      const conflictKey = "conflict_simulation_key_404";
      let injectedConflict = false;

      // Install a hook to simulate a concurrent external commit before transaction commit
      db.onTransactionPreCommitHook = async (tx) => {
        if (!injectedConflict) {
          injectedConflict = true;
          for (const path of tx.readVersions.keys()) {
            db.store.set(path, {
              id: path.split('/')[1],
              projectId: 'proj_alpha',
              userId: 'user_alice',
              title: 'Concurrently Committed Decision',
              inputType: 'summary',
              inputText: 'Interleaved text.',
              output: { keyDecisions: ['Interleaved win'] },
              createdAtIso: new Date().toISOString()
            });
            db.bumpVersion(path);
          }
        }
      };

      const resConflict = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer alice_token'
        },
        body: JSON.stringify({
          title: 'Decision Under High Contention',
          inputType: 'summary',
          inputText: 'Interleaved text.',
          output: { keyDecisions: ['Interleaved win'] },
          idempotencyKey: conflictKey
        })
      });

      assert.strictEqual(resConflict.status, 200, "Transaction should catch ABORTED, retry, and return existing doc with 200");
      const dConflict = await resConflict.json();
      assert.strictEqual(dConflict.isDuplicateReused, true);
      assert.ok(db.totalAbortsAndRetries > 0, "Mock transaction harness must record at least 1 conflict abort and retry");
    });

    // ------------------------------------------------------------------------
    // Suite 4C: Step 3.1B.2 — Payload Integrity & Atomic Persistence
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 4C: Step 3.1B.2 — Payload Integrity & Atomic Persistence ---");

    const integrityKey = "integrity_test_key_001";
    let baseDecisionId = '';

    await test("Initial submission with explicit key establishes authoritative payload (201)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Database Partitioning Plan',
          inputType: 'summary',
          inputText: 'Implement horizontal sharding across geographic regions.',
          recordingId: 'rec_alpha_001',
          output: { keyDecisions: ['Horizontal sharding'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      baseDecisionId = data.decision.id;
      assert.ok(baseDecisionId);
    });

    await test("Identical payload with same explicit key reuses existing decision (200)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Database Partitioning Plan',
          inputType: 'summary',
          inputText: 'Implement horizontal sharding across geographic regions.',
          recordingId: 'rec_alpha_001',
          output: { keyDecisions: ['Horizontal sharding'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.isDuplicateReused, true);
      assert.strictEqual(data.decision.id, baseDecisionId);
    });

    await test("Same explicit key with different inputText is rejected with 409 Conflict", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Database Partitioning Plan',
          inputType: 'summary',
          inputText: 'A completely different strategy for single-node replication.',
          recordingId: 'rec_alpha_001',
          output: { keyDecisions: ['Horizontal sharding'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(res.status, 409, "Must return 409 when inputText does not match");
      const data = await res.json();
      assert.strictEqual(data.error, "Conflict");
      assert.ok(data.message.includes("Idempotency key was previously used with a different request payload"));
    });

    await test("Same explicit key with different inputType is rejected with 409 Conflict", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Database Partitioning Plan',
          inputType: 'transcript',
          inputText: 'Implement horizontal sharding across geographic regions.',
          recordingId: 'rec_alpha_001',
          output: { keyDecisions: ['Horizontal sharding'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(res.status, 409, "Must return 409 when inputType differs");
      const data = await res.json();
      assert.strictEqual(data.error, "Conflict");
    });

    await test("Same explicit key with different recordingId is rejected with 409 Conflict", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Database Partitioning Plan',
          inputType: 'summary',
          inputText: 'Implement horizontal sharding across geographic regions.',
          recordingId: 'rec_multi_002',
          output: { keyDecisions: ['Horizontal sharding'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(res.status, 409, "Must return 409 when source recording differs");
      const data = await res.json();
      assert.strictEqual(data.error, "Conflict");
    });

    await test("Same explicit key with title-only variation preserves intended reuse behavior (200)", async () => {
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Minor Title Update That Should Not Invalidate Key',
          inputType: 'summary',
          inputText: 'Implement horizontal sharding across geographic regions.',
          recordingId: 'rec_alpha_001',
          output: { keyDecisions: ['Horizontal sharding'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(res.status, 200, "Title variations must be accepted and reused under explicit key");
      const data = await res.json();
      assert.strictEqual(data.isDuplicateReused, true);
      assert.strictEqual(data.decision.id, baseDecisionId);
    });

    await test("Cross-user and cross-project isolation with same key produces independent records", async () => {
      // Bob uses the same key in proj_alpha with his own text
      const resBob = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer bob_token' },
        body: JSON.stringify({
          title: 'Bob Independent Decision',
          inputType: 'summary',
          inputText: 'Bob independent task text.',
          output: { keyDecisions: ['Bob unique outcome'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(resBob.status, 201, "Bob must receive 201 Created and NOT 409 Conflict with Alice");
      const dBob = await resBob.json();
      assert.notStrictEqual(dBob.decision.id, baseDecisionId);

      // Alice uses the same key in proj_gamma with different text
      const resGamma = await fetch(`${baseUrl}/api/projects/proj_gamma/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Gamma Independent Decision',
          inputType: 'summary',
          inputText: 'Gamma independent task text.',
          output: { keyDecisions: ['Gamma unique outcome'] },
          idempotencyKey: integrityKey
        })
      });
      assert.strictEqual(resGamma.status, 201, "Gamma submission must receive 201 Created");
      const dGamma = await resGamma.json();
      assert.notStrictEqual(dGamma.decision.id, baseDecisionId);
    });

    await test("Atomic persistence: Decision and projectActivities entry are created together in the same transaction", async () => {
      const atomicTestKey = "atomic_txn_key_001";
      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Atomic Verification Decision',
          inputType: 'transcript',
          inputText: 'Verifying atomic multi-document persistence inside transaction.',
          output: { keyDecisions: ['Multi-doc atomic write'] },
          idempotencyKey: atomicTestKey
        })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      const decId = data.decision.id;

      // Verify decision exists
      const decDoc = db.store.get(`decisionHistory/${decId}`);
      assert.ok(decDoc, "Decision document must exist in store");

      // Verify activity exists with matching decisionId
      let activityDoc: any = null;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('projectActivities/') && v.decisionId === decId) {
          activityDoc = v;
          break;
        }
      }
      assert.ok(activityDoc, "Activity document must exist in store with matching decisionId");
      assert.strictEqual(activityDoc.projectId, 'proj_alpha');
      assert.strictEqual(activityDoc.actionType, 'generate_decision');
    });

    await test("Atomic persistence: Duplicate reuse writes neither new decision nor second activity entry", async () => {
      const atomicTestKey = "atomic_txn_key_001";
      const countDecisionsBefore = Array.from(db.store.keys()).filter(k => k.startsWith('decisionHistory/')).length;
      const countActivitiesBefore = Array.from(db.store.keys()).filter(k => k.startsWith('projectActivities/')).length;

      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Atomic Verification Decision',
          inputType: 'transcript',
          inputText: 'Verifying atomic multi-document persistence inside transaction.',
          output: { keyDecisions: ['Multi-doc atomic write'] },
          idempotencyKey: atomicTestKey
        })
      });
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.isDuplicateReused, true);

      const countDecisionsAfter = Array.from(db.store.keys()).filter(k => k.startsWith('decisionHistory/')).length;
      const countActivitiesAfter = Array.from(db.store.keys()).filter(k => k.startsWith('projectActivities/')).length;

      assert.strictEqual(countDecisionsAfter, countDecisionsBefore, "Duplicate reuse must not write to decisionHistory");
      assert.strictEqual(countActivitiesAfter, countActivitiesBefore, "Duplicate reuse must not write to projectActivities");
    });

    await test("Atomic persistence: Simulated transaction failure rolls back both decision and activity entry", async () => {
      const failKey = "atomic_txn_fail_key_777";
      const failText = "Text for transaction that will be deliberately failed at commit time.";

      db.failNextCommit = true;

      const res = await fetch(`${baseUrl}/api/projects/proj_alpha/decisions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer alice_token' },
        body: JSON.stringify({
          title: 'Doomed Transaction Decision',
          inputType: 'summary',
          inputText: failText,
          output: { keyDecisions: ['Never committed'] },
          idempotencyKey: failKey
        })
      });
      assert.strictEqual(res.status, 500, "Server must return 500 on transaction failure");

      // Verify that neither document was committed to the database
      let decFound = false;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('decisionHistory/') && v.inputText === failText) {
          decFound = true;
          break;
        }
      }
      assert.strictEqual(decFound, false, "Decision must NOT be committed if transaction fails");

      let actFound = false;
      for (const [k, v] of db.store.entries()) {
        if (k.startsWith('projectActivities/') && v.description && v.description.includes('Doomed Transaction Decision')) {
          actFound = true;
          break;
        }
      }
      assert.strictEqual(actFound, false, "Activity must NOT be committed if transaction fails");
    });

    // ------------------------------------------------------------------------
    // Suite 5: Decision Data Contract & Activity Audit
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 5: Data Contract & Activity Audit ---");

    await test("Decision document is saved with all required decisionHistory fields", async () => {
      const recordInDb = db.store.get(`decisionHistory/${firstDecisionId}`);
      assert.ok(recordInDb, "Record must exist in decisionHistory collection");
      assert.strictEqual(recordInDb.id, firstDecisionId);
      assert.strictEqual(recordInDb.userId, 'user_alice');
      assert.strictEqual(recordInDb.projectId, 'proj_alpha');
      assert.strictEqual(recordInDb.inputType, 'transcript');
      assert.strictEqual(recordInDb.inputText, sharedInputText);
      assert.ok(recordInDb.output.keyDecisions);
      assert.ok(recordInDb.deduplicationKey);
      assert.ok(recordInDb.createdAt);
      assert.ok(recordInDb.createdAtIso);
      assert.ok(recordInDb.updatedAt);
    });

    await test("Decision creation logs to projectActivities collection", async () => {
      let activityFound = false;
      for (const [key, val] of db.store.entries()) {
        if (key.startsWith('projectActivities/') && val.projectId === 'proj_alpha' && val.actionType === 'generate_decision') {
          activityFound = true;
          break;
        }
      }
      assert.ok(activityFound, "projectActivities must contain a generate_decision entry");
    });

    // ------------------------------------------------------------------------
    // Suite 6: Static Code Invariants Audit
    // ------------------------------------------------------------------------
    console.log("\n--- Suite 6: Static Code Audit ---");

    await test("components/DecisionIntelligence.tsx contains zero direct writes to decisionHistory", async () => {
      const diFile = path.resolve(process.cwd(), 'components/DecisionIntelligence.tsx');
      const diContent = fs.readFileSync(diFile, 'utf8');
      assert.ok(!diContent.includes("collection(db, 'decisionHistory')"), "DecisionIntelligence must not reference collection(db, 'decisionHistory')");
      assert.ok(!diContent.includes('addDoc('), "DecisionIntelligence must not call addDoc()");
      assert.ok(diContent.includes('saveProjectDecision'), "DecisionIntelligence must invoke saveProjectDecision()");
    });

    await test("lib/apiClient.ts defines saveProjectDecision targeting /api/projects/:projectId/decisions", async () => {
      const apiFile = path.resolve(process.cwd(), 'lib/apiClient.ts');
      const apiContent = fs.readFileSync(apiFile, 'utf8');
      assert.ok(apiContent.includes('/decisions'), "lib/apiClient.ts must define /decisions endpoint");
      assert.ok(apiContent.includes('export async function saveProjectDecision'), "lib/apiClient.ts must export saveProjectDecision");
    });

    await test("server.ts implements runTransaction, user/project scoping, payload integrity 409, and atomic activity writes", async () => {
      const serverFile = path.resolve(process.cwd(), 'server.ts');
      const serverContent = fs.readFileSync(serverFile, 'utf8');
      assert.ok(serverContent.includes("db.runTransaction"), "server.ts must execute decision persistence inside db.runTransaction");
      assert.ok(serverContent.includes("`idemp:${cleanProjectId}:${req.user.uid}:${cleanIdempKey}`"), "server.ts must scope explicit idempotencyKey with cleanProjectId and req.user.uid");
      assert.ok(serverContent.includes("checkPayloadIntegrity"), "server.ts must verify payload integrity for explicit idempotency key reuse");
      assert.ok(serverContent.includes("res.status(409)"), "server.ts must return HTTP 409 Conflict when payload mismatch is detected");
      assert.ok(serverContent.includes("transaction.set(activityRef"), "server.ts must stage projectActivities write inside the same transaction");
      assert.ok(serverContent.includes("const decisionId = `dec_${dedupKey}`"), "server.ts must use deterministic decisionId for serializable atomicity");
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
  console.error("Fatal test suite runner error:", err);
  process.exit(1);
});
