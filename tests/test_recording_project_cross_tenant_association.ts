/**
 * tests/test_recording_project_cross_tenant_association.ts
 *
 * Comprehensive Regression Test Suite for P1 Recording–Project Cross-Tenant Association (Step 1.2.4)
 *
 * Verifies:
 * 1. Authentication & Parameter Validation:
 *    - Unauthenticated request is rejected with 401.
 *    - Missing recordingId or projectId is rejected with 400.
 *    - Non-existent recording is rejected with 404.
 *    - Non-existent target project is rejected with 404.
 * 2. Authorization & Permissions:
 *    - Caller lacking recording access is rejected with 403.
 *    - Caller with only viewer role on target project is rejected with 403.
 *    - Non-owner attempting to associate someone else's personal recording is rejected with 403.
 * 3. Tenant Boundary & Isolation:
 *    - Cross-tenant association (Org Alpha recording to Org Beta project) is strictly rejected with 403.
 *    - Organization recording exfiltration to personal project is strictly rejected with 403.
 *    - All rejected tenant-isolation attempts leave recording and transcription documents 100% unchanged.
 * 4. Permitted Operations:
 *    - Same-tenant enterprise recording association succeeds (200 OK).
 *    - Personal recording association to personal project by verified owner succeeds (200 OK).
 *    - Personal recording adoption into enterprise project by verified owner stamps destination organizationId (200 OK).
 *    - Duplicate association is idempotent and prevents duplicate projectIds entries (200 OK).
 * 5. Transaction-Time Authorization Revalidation:
 *    - Closed or disabled caller account rejected at transaction time with 403.
 *    - Revoked project membership rejected at transaction time with 403.
 *    - Target project organization changed at transaction time rejected with 403.
 *    - Target organization MFA policy enforced; caller without session MFA rejected with 403.
 *    - Target organization MFA passes when caller presents verified second-factor session claim.
 *    - Invariant: Zero writes committed on any transaction authorization failure.
 *    - Invariant: Client-supplied organizationId, userId, and other spoofed body fields are completely ignored.
 *    - Invariant: Reads-before-writes ordering enforced.
 */

import express from "express";
import http from "http";
import { AddressInfo } from "net";
import fs from "fs";
import path from "path";
import admin from "firebase-admin";
import {
  requireAuth,
  authorizeRecordingAccess,
  evaluateRecordingAssociationAddAuth,
  revalidateRecordingAssociationAddTxn
} from "../middleware/auth.ts";
import {
  createRecordingProjectAssociationHandler,
  createRecordingProjectListHandler,
  resolveAssociatedProjectsForCaller
} from "../lib/recordingAssociationRoutes.ts";
import { recordAuthAuditEvent } from "../lib/auditLogger.ts";

let passedCount = 0;
let failedCount = 0;

function assert(condition: boolean, testId: string, description: string): void {
  if (condition) {
    passedCount++;
    console.log(`  ✅ PASS [${testId}]: ${description}`);
  } else {
    failedCount++;
    console.error(`  ❌ FAIL [${testId}]: ${description}`);
    throw new Error(`Assertion failed: [${testId}] ${description}`);
  }
}

// ============================================================================
// Mock Firestore Database
// ============================================================================

class MockDocSnapshot {
  constructor(public id: string, private _data: any) {}
  get exists(): boolean { return this._data !== undefined && this._data !== null; }
  data(): any { return this._data ? JSON.parse(JSON.stringify(this._data)) : undefined; }
}

class MockQuerySnapshot {
  constructor(public docs: MockDocSnapshot[]) {}
  get empty(): boolean { return this.docs.length === 0; }
  get size(): number { return this.docs.length; }
}

class MockCollectionReference {
  constructor(private db: MockFirestore, private colName: string) {}

  doc(id?: string) {
    const docId = id || `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const fullKey = `${this.colName}/${docId}`;

    return {
      id: docId,
      fullPath: fullKey,
      get: async () => {
        const val = this.db.store.get(fullKey);
        return new MockDocSnapshot(docId, val);
      },
      set: async (data: any, options?: any) => {
        if (options?.merge && this.db.store.has(fullKey)) {
          const existing = this.db.store.get(fullKey) || {};
          this.db.store.set(fullKey, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        } else {
          this.db.store.set(fullKey, JSON.parse(JSON.stringify(data)));
        }
      },
      update: async (data: any) => {
        if (!this.db.store.has(fullKey)) {
          throw new Error(`Document ${fullKey} does not exist`);
        }
        const existing = this.db.store.get(fullKey) || {};
        this.db.store.set(fullKey, { ...existing, ...JSON.parse(JSON.stringify(data)) });
      },
      delete: async () => {
        this.db.store.delete(fullKey);
      },
      collection: (subCol: string) => this.db.collection(`${this.colName}/${docId}/${subCol}`)
    };
  }

  async add(data: any) {
    const docId = `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const ref = this.doc(docId);
    await ref.set(data);
    return ref;
  }

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.colName, [{ field, op, val }]);
  }

  limit(n: number) {
    return new MockQuery(this.db, this.colName, [], n);
  }

  async get() {
    return new MockQuery(this.db, this.colName, []).get();
  }
}

class MockQuery {
  constructor(
    private db: MockFirestore,
    private colName: string,
    private filters: Array<{ field: string; op: string; val: any }> = [],
    private limitCount?: number
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.colName, [...this.filters, { field, op, val }], this.limitCount);
  }

  limit(n: number) {
    return new MockQuery(this.db, this.colName, this.filters, n);
  }

  async get(): Promise<MockQuerySnapshot> {
    const prefix = `${this.colName}/`;
    const matchedDocs: MockDocSnapshot[] = [];

    for (const [key, data] of this.db.store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const docId = key.slice(prefix.length);

      let matches = true;
      for (const filter of this.filters) {
        const propVal = data ? data[filter.field] : undefined;
        if (filter.op === "==") {
          if (propVal !== filter.val) {
            matches = false;
            break;
          }
        } else if (filter.op === "array-contains") {
          if (!Array.isArray(propVal) || !propVal.includes(filter.val)) {
            matches = false;
            break;
          }
        }
      }

      if (matches) {
        matchedDocs.push(new MockDocSnapshot(docId, data));
        if (this.limitCount && matchedDocs.length >= this.limitCount) {
          break;
        }
      }
    }

    return new MockQuerySnapshot(matchedDocs);
  }
}

class MockFirestore {
  public store = new Map<string, any>();
  public onBeforeTransactionReads?: () => void;

  collection(name: string) {
    return new MockCollectionReference(this, name);
  }

  async runTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    if (this.onBeforeTransactionReads) {
      this.onBeforeTransactionReads();
    }

    let writesOccurred = false;
    const readsLog: string[] = [];
    const writesLog: string[] = [];

    const stagedWrites: Array<() => void> = [];

    const tx = {
      get: async (docRef: any) => {
        if (writesOccurred) {
          throw new Error("FIRESTORE_TXN_INVARIANT: Reads must occur strictly before any writes");
        }
        readsLog.push(docRef.fullPath);
        const val = this.store.get(docRef.fullPath);
        return new MockDocSnapshot(docRef.id, val);
      },
      set: (docRef: any, data: any, options?: any) => {
        writesOccurred = true;
        writesLog.push(docRef.fullPath);
        stagedWrites.push(() => {
          if (options?.merge && this.store.has(docRef.fullPath)) {
            const existing = this.store.get(docRef.fullPath) || {};
            this.store.set(docRef.fullPath, { ...existing, ...JSON.parse(JSON.stringify(data)) });
          } else {
            this.store.set(docRef.fullPath, JSON.parse(JSON.stringify(data)));
          }
        });
      },
      update: (docRef: any, data: any) => {
        writesOccurred = true;
        writesLog.push(docRef.fullPath);
        stagedWrites.push(() => {
          if (!this.store.has(docRef.fullPath)) {
            throw new Error(`Document ${docRef.fullPath} does not exist for update`);
          }
          const existing = this.store.get(docRef.fullPath) || {};
          this.store.set(docRef.fullPath, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        });
      },
      delete: (docRef: any) => {
        writesOccurred = true;
        writesLog.push(docRef.fullPath);
        stagedWrites.push(() => {
          this.store.delete(docRef.fullPath);
        });
      }
    };

    try {
      const result = await updateFunction(tx);
      for (const op of stagedWrites) {
        op();
      }
      return result;
    } catch (err) {
      // Aborted: staged writes are dropped (atomic rollback)
      throw err;
    }
  }
}

// ============================================================================
// Synthetic Test Environment Setup
// ============================================================================

function setupInitialData(db: MockFirestore) {
  db.store.clear();

  // Users
  db.store.set("users/user_alice", {
    uid: "user_alice",
    email: "alice@enterprise.com",
    accountStatus: "active"
  });
  db.store.set("users/user_bob", {
    uid: "user_bob",
    email: "bob@other.com",
    accountStatus: "active"
  });
  db.store.set("users/user_closed", {
    uid: "user_closed",
    email: "closed@enterprise.com",
    accountStatus: "closed"
  });
  db.store.set("users/user_super_admin", {
    uid: "user_super_admin",
    email: "admin@echonote.com",
    role: "admin",
    platform_admin: true,
    accountStatus: "active"
  });

  // Organizations
  db.store.set("organizations/org_alpha", {
    id: "org_alpha",
    name: "Alpha Corp",
    ownerId: "user_owner_a",
    securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
  });
  db.store.set("organizations/org_beta", {
    id: "org_beta",
    name: "Beta Corp",
    ownerId: "user_owner_b",
    securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
  });
  db.store.set("organizations/org_mfa", {
    id: "org_mfa",
    name: "MFA Corp",
    ownerId: "user_owner_mfa",
    securitySettings: { mfaRequirement: "MFA_ENFORCED_ALL" }
  });

  // Org Members
  db.store.set("orgMembers/mem_alice_alpha", {
    id: "mem_alice_alpha",
    orgId: "org_alpha",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_alice_beta", {
    id: "mem_alice_beta",
    orgId: "org_beta",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_alice_mfa", {
    id: "mem_alice_mfa",
    orgId: "org_mfa",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_bob_beta", {
    id: "mem_bob_beta",
    orgId: "org_beta",
    userId: "user_bob",
    email: "bob@other.com",
    role: "member",
    status: "active"
  });

  // Projects
  db.store.set("projects/proj_alpha_main", {
    id: "proj_alpha_main",
    name: "Alpha Main",
    organizationId: "org_alpha",
    members: [{ userId: "user_alice", role: "editor" }]
  });
  db.store.set("projects/proj_alpha_sec", {
    id: "proj_alpha_sec",
    name: "Alpha Secondary",
    organizationId: "org_alpha",
    members: [{ userId: "user_alice", role: "editor" }]
  });
  db.store.set("projects/proj_alpha_third", {
    id: "proj_alpha_third",
    name: "Alpha Third",
    organizationId: "org_alpha",
    members: [{ userId: "user_alice", role: "editor" }]
  });
  db.store.set("projects/proj_alpha_viewer", {
    id: "proj_alpha_viewer",
    name: "Alpha Viewer Only",
    organizationId: "org_alpha",
    members: [{ userId: "user_alice", role: "viewer" }]
  });
  db.store.set("projects/proj_beta_main", {
    id: "proj_beta_main",
    name: "Beta Main",
    organizationId: "org_beta",
    members: [
      { userId: "user_alice", role: "editor" },
      { userId: "user_bob", role: "editor" }
    ]
  });
  db.store.set("projects/proj_mfa_main", {
    id: "proj_mfa_main",
    name: "MFA Main",
    organizationId: "org_mfa",
    members: [{ userId: "user_alice", role: "editor" }]
  });
  db.store.set("projects/proj_personal_alice", {
    id: "proj_personal_alice",
    name: "Alice Personal",
    userId: "user_alice",
    ownerEmail: "alice@enterprise.com",
    organizationId: null
  });
  db.store.set("projects/proj_personal_bob", {
    id: "proj_personal_bob",
    name: "Bob Personal",
    userId: "user_bob",
    ownerEmail: "bob@other.com",
    organizationId: null
  });

  // Project Members
  db.store.set("projectMembers/user_alice_proj_alpha_main", {
    projectId: "proj_alpha_main",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_sec", {
    projectId: "proj_alpha_sec",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_third", {
    projectId: "proj_alpha_third",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_viewer", {
    projectId: "proj_alpha_viewer",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "viewer",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_beta_main", {
    projectId: "proj_beta_main",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_mfa_main", {
    projectId: "proj_mfa_main",
    userId: "user_alice",
    email: "alice@enterprise.com",
    role: "editor",
    status: "active"
  });

  // Recordings & Transcriptions
  // 1. Confidential enterprise recording in org_alpha
  db.store.set("recordings/rec_alpha_confidential", {
    id: "rec_alpha_confidential",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main",
    projectIds: ["proj_alpha_main"],
    fileName: "alpha_confidential.mp3"
  });
  db.store.set("transcriptions/rec_alpha_confidential", {
    id: "rec_alpha_confidential",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main",
    projectIds: ["proj_alpha_main"],
    transcript: [{ text: "Sensitive Org Alpha discussion" }]
  });

  // 2. Unassigned personal recording owned by Alice
  db.store.set("recordings/rec_personal_alice", {
    id: "rec_personal_alice",
    userId: "user_alice",
    organizationId: null,
    projectId: null,
    projectIds: [],
    fileName: "alice_notes.mp3"
  });
  db.store.set("transcriptions/rec_personal_alice", {
    id: "rec_personal_alice",
    organizationId: null,
    projectId: null,
    projectIds: []
  });

  // 3. Assigned personal recording owned by Alice in proj_personal_alice
  db.store.set("recordings/rec_personal_alice_assigned", {
    id: "rec_personal_alice_assigned",
    userId: "user_alice",
    organizationId: null,
    projectId: "proj_personal_alice",
    projectIds: ["proj_personal_alice"],
    fileName: "alice_diary.mp3"
  });
  db.store.set("transcriptions/rec_personal_alice_assigned", {
    id: "rec_personal_alice_assigned",
    organizationId: null,
    projectId: "proj_personal_alice",
    projectIds: ["proj_personal_alice"]
  });

  // 4. Personal recording owned by Bob
  db.store.set("recordings/rec_personal_bob", {
    id: "rec_personal_bob",
    userId: "user_bob",
    organizationId: null,
    projectId: null,
    projectIds: [],
    fileName: "bob_notes.mp3"
  });
  db.store.set("transcriptions/rec_personal_bob", {
    id: "rec_personal_bob",
    organizationId: null,
    projectId: null,
    projectIds: []
  });
}

// ============================================================================
// Mock Express Server Test Harness
// ============================================================================

const TEST_USERS: Record<string, any> = {
  token_alice: {
    uid: "user_alice",
    email: "alice@enterprise.com",
    email_verified: true
  },
  token_alice_mfa: {
    uid: "user_alice",
    email: "alice@enterprise.com",
    email_verified: true,
    firebase: { sign_in_second_factor: "phone" }
  },
  token_bob: {
    uid: "user_bob",
    email: "bob@other.com",
    email_verified: true
  },
  token_closed: {
    uid: "user_closed",
    email: "closed@enterprise.com",
    email_verified: true
  },
  token_super_admin: {
    uid: "user_super_admin",
    email: "admin@echonote.com",
    email_verified: true,
    role: "admin",
    platform_admin: true
  },
  token_eve: {
    uid: "user_eve",
    email: "eve@attacker.com",
    email_verified: true
  }
};

let authorizeRecordingCalls: Array<{ user: any; recordingId: string; options?: any }> = [];

function createTestServer(db: MockFirestore) {
  const app = express();
  app.use(express.json());

  // Wire Firebase Admin Auth to in-memory test token claims for the REAL requireAuth middleware
  Object.defineProperty(admin, "auth", {
    value: () => ({
      verifyIdToken: async (token: string) => {
        if (!token || token === "tok_invalid_token_999" || !TEST_USERS[token]) {
          const err: any = new Error("Invalid or revoked authentication token.");
          err.code = "auth/invalid-token";
          throw err;
        }
        return {
          ...TEST_USERS[token],
          auth_time: Math.floor(Date.now() / 1000)
        };
      }
    }),
    configurable: true,
    writable: true
  });

  const trackedAuthorizeRecording = async (user: any, recId: string, options?: any) => {
    authorizeRecordingCalls.push({ user, recordingId: recId, options });
    return authorizeRecordingAccess(db as any, user, recId, options);
  };

  const handler = createRecordingProjectAssociationHandler({
    db: db as any,
    authorizeRecording: trackedAuthorizeRecording,
    recordAudit: recordAuthAuditEvent
  });

  const listHandler = createRecordingProjectListHandler({
    db: db as any,
    authorizeRecording: trackedAuthorizeRecording
  });

  // Production route mounting with REAL requireAuth middleware
  app.post("/api/recordings/:id/projects", requireAuth, handler);
  app.get("/api/recordings/:id/projects", requireAuth, listHandler);

  // Defense-in-depth route without requireAuth to verify direct handler invocation security
  app.post("/api/test-direct-handler/:id/projects", handler);
  app.get("/api/test-direct-handler/:id/projects", listHandler);

  return app;
}

// ============================================================================
// Test Suite Execution
// ============================================================================

async function runTests() {
  console.log("\n================================================================================");
  console.log("🛡️  PHASE 1, STEP 1.2.4 — RECORDING–PROJECT CROSS-TENANT ASSOCIATION SUITE");
  console.log("================================================================================\n");

  const db = new MockFirestore();
  setupInitialData(db);

  const app = createTestServer(db);
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function apiPost(
    recordingId: string,
    body: any,
    token?: string,
    customAuthHeader?: string,
    endpointPath?: string
  ) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (customAuthHeader !== undefined) {
      if (customAuthHeader) {
        headers["Authorization"] = customAuthHeader;
      }
    } else if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const path = endpointPath || `/api/recordings/${recordingId}/projects`;
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, body: data };
  }

  async function apiGet(
    recordingId: string,
    token?: string,
    customAuthHeader?: string,
    endpointPath?: string
  ) {
    const headers: Record<string, string> = {};
    if (customAuthHeader !== undefined) {
      if (customAuthHeader) {
        headers["Authorization"] = customAuthHeader;
      }
    } else if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const path = endpointPath || `/api/recordings/${recordingId}/projects`;
    const res = await fetch(`${baseUrl}${path}`, {
      method: "GET",
      headers
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, body: data };
  }

  try {
    // ========================================================================
    // SECTION 1: UNIT TESTS FOR EVALUATION HELPERS
    // ========================================================================
    console.log("--- SECTION 1: evaluateRecordingAssociationAddAuth() Helper Unit Tests ---");

    // 1.1 Enterprise recording into same organization project
    {
      const rec = { id: "rec_1", organizationId: "org_alpha", userId: "user_alice" };
      const projAccess = { hasAccess: true, permissions: { canEditContent: true }, organizationId: "org_alpha" };
      const res = evaluateRecordingAssociationAddAuth({ uid: "user_alice" }, rec, projAccess);
      assert(res.authorized === true, "1.1", "Enterprise recording into same-org project is authorized");
    }

    // 1.2 Enterprise recording into different organization project -> strictly denied with isTenantMismatch
    {
      const rec = { id: "rec_1", organizationId: "org_alpha", userId: "user_alice" };
      const projAccess = { hasAccess: true, permissions: { canEditContent: true }, organizationId: "org_beta" };
      const res = evaluateRecordingAssociationAddAuth({ uid: "user_alice" }, rec, projAccess);
      assert(res.authorized === false, "1.2a", "Enterprise recording into different org project is denied");
      assert(res.isTenantMismatch === true, "1.2b", "Rejection sets isTenantMismatch flag");
      assert(res.denialReason?.includes("Tenant mismatch"), "1.2c", "Denial reason explains tenant mismatch");
    }

    // 1.3 Enterprise recording into personal project -> strictly denied
    {
      const rec = { id: "rec_1", organizationId: "org_alpha", userId: "user_alice" };
      const projAccess = { hasAccess: true, permissions: { canEditContent: true }, organizationId: null };
      const res = evaluateRecordingAssociationAddAuth({ uid: "user_alice" }, rec, projAccess);
      assert(res.authorized === false, "1.3a", "Enterprise recording into personal project is denied");
      assert(res.isTenantMismatch === true, "1.3b", "Rejection sets isTenantMismatch flag");
    }

    // 1.4 Personal recording by verified owner into personal project
    {
      const rec = { id: "rec_p", organizationId: null, userId: "user_alice" };
      const projAccess = { hasAccess: true, permissions: { canEditContent: true }, organizationId: null };
      const res = evaluateRecordingAssociationAddAuth({ uid: "user_alice" }, rec, projAccess);
      assert(res.authorized === true, "1.4", "Personal recording by verified owner into personal project is authorized");
    }

    // 1.5 Personal recording by non-owner into project -> strictly denied
    {
      const rec = { id: "rec_p", organizationId: null, userId: "user_alice" };
      const projAccess = { hasAccess: true, permissions: { canEditContent: true }, organizationId: null };
      const res = evaluateRecordingAssociationAddAuth({ uid: "user_eve" }, rec, projAccess);
      assert(res.authorized === false, "1.5", "Personal recording by non-owner is denied");
    }

    // 1.6 Target project lacking EDIT_CONTENT permission
    {
      const rec = { id: "rec_1", organizationId: "org_alpha", userId: "user_alice" };
      const projAccess = { hasAccess: true, permissions: { canEditContent: false }, organizationId: "org_alpha" };
      const res = evaluateRecordingAssociationAddAuth({ uid: "user_alice" }, rec, projAccess);
      assert(res.authorized === false, "1.6", "Target project without edit permission is denied");
    }

    // ========================================================================
    // SECTION 2: HTTP ROUTE INTEGRATION & P1 VULNERABILITY REMEDIATION TESTS
    // ========================================================================
    console.log("\n--- SECTION 2: Production Route Integration Tests ---");

    // TEST 1: Unauthenticated request receives HTTP 401 via REAL requireAuth
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" });
      assert(res.status === 401, "TEST-01", "Unauthenticated request receives HTTP 401 Unauthorized");
    }

    // TEST 1B: Invalid or revoked token rejected by REAL requireAuth
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, "tok_invalid_token_999");
      assert(res.status === 401, "TEST-01B", "Invalid or revoked token rejected with HTTP 401 Unauthorized by verifyIdToken");
    }

    // TEST 1C: Malformed Authorization header rejected by REAL requireAuth
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, undefined, "Basic invalid_credentials_format");
      assert(res.status === 401, "TEST-01C", "Malformed Authorization header (non-Bearer) rejected with HTTP 401");
    }

    // TEST 1D: Direct handler invocation without req.user rejected (defense-in-depth)
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, undefined, undefined, "/api/test-direct-handler/rec_alpha_confidential/projects");
      assert(res.status === 401, "TEST-01D", "Direct handler invocation without req.user rejected with HTTP 401");
    }

    // TEST 2: Missing target projectId receives HTTP 400
    {
      const res = await apiPost("rec_alpha_confidential", {}, "token_alice");
      assert(res.status === 400, "TEST-02", "Missing target projectId returns HTTP 400 Bad Request");
    }

    // TEST 3: Non-existent recording receives HTTP 404
    {
      const res = await apiPost("non_existent_rec", { projectId: "proj_alpha_sec" }, "token_alice");
      assert(res.status === 404, "TEST-03", "Non-existent recording returns HTTP 404 Not Found");
    }

    // TEST 4: Non-existent target project receives HTTP 404
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "non_existent_proj" }, "token_alice");
      assert(res.status === 404, "TEST-04", "Non-existent target project returns HTTP 404 Not Found");
    }

    // TEST 5: Caller lacking recording access receives HTTP 403
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, "token_eve");
      assert(res.status === 403, "TEST-05", "Caller lacking recording access receives HTTP 403 Forbidden");
    }

    // TEST 6: Caller with only 'viewer' role on target project receives HTTP 403
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_viewer" }, "token_alice");
      assert(res.status === 403, "TEST-06", "Target project viewer role rejected with HTTP 403 Forbidden");
    }

    // ========================================================================
    // P1 VULNERABILITY CORE EXPLOIT PROOF & PREVENTION
    // ========================================================================

    // TEST 7: Cross-tenant association: Org Alpha recording to Org Beta project (Caller in both orgs)
    {
      const recBefore = JSON.stringify(db.store.get("recordings/rec_alpha_confidential"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_alpha_confidential"));

      // Alice is an editor in org_alpha AND an editor in org_beta (proj_beta_main).
      // Attempting to associate confidential org_alpha recording into proj_beta_main MUST BE REJECTED!
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_beta_main" }, "token_alice");

      assert(res.status === 403, "TEST-07A", "Cross-tenant association attempt rejected with HTTP 403 Forbidden");
      assert(res.body.message?.includes("Tenant mismatch"), "TEST-07B", "Response message clearly indicates tenant mismatch");

      const recAfter = JSON.stringify(db.store.get("recordings/rec_alpha_confidential"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_alpha_confidential"));
      assert(recBefore === recAfter, "TEST-07C", "Recording document completely untouched on cross-tenant rejection");
      assert(trnBefore === trnAfter, "TEST-07D", "Transcription document completely untouched on cross-tenant rejection");

      // Verify proj_beta_main was NOT added to projectIds
      const recData = db.store.get("recordings/rec_alpha_confidential");
      assert(!recData.projectIds.includes("proj_beta_main"), "TEST-07E", "Target foreign project ID never leaked into projectIds");
    }

    // TEST 8: Organization recording exfiltration to personal project rejected
    {
      const recBefore = JSON.stringify(db.store.get("recordings/rec_alpha_confidential"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_alpha_confidential"));

      // Alice owns personal project proj_personal_alice.
      // Attempting to link enterprise recording into personal project MUST BE REJECTED!
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_personal_alice" }, "token_alice");

      assert(res.status === 403, "TEST-08A", "Organization recording into personal project rejected with 403 Forbidden");
      assert(res.body.message?.includes("personal project"), "TEST-08B", "Error specifies organization recording cannot link to personal project");

      const recAfter = JSON.stringify(db.store.get("recordings/rec_alpha_confidential"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_alpha_confidential"));
      assert(recBefore === recAfter, "TEST-08C", "Recording document unchanged on personal exfiltration rejection");
      assert(trnBefore === trnAfter, "TEST-08D", "Transcription document unchanged on personal exfiltration rejection");
    }

    // TEST 9: Personal recording associated with personal project by verified owner succeeds (200 OK)
    {
      const res = await apiPost("rec_personal_alice", { projectId: "proj_personal_alice" }, "token_alice");
      assert(res.status === 200, "TEST-09A", "Personal recording associated with personal project by owner succeeds (200 OK)");
      const recData = db.store.get("recordings/rec_personal_alice");
      assert(recData.projectIds.includes("proj_personal_alice"), "TEST-09B", "Personal project added to projectIds");
      assert(recData.organizationId === null, "TEST-09C", "Personal recording organizationId remains null");
    }

    // TEST 10: Personal recording association attempted by non-owner is rejected (403 Forbidden)
    {
      const recBefore = JSON.stringify(db.store.get("recordings/rec_personal_bob"));
      const res = await apiPost("rec_personal_bob", { projectId: "proj_personal_alice" }, "token_alice");

      assert(res.status === 403, "TEST-10A", "Non-owner personal recording association rejected with 403");
      const recAfter = JSON.stringify(db.store.get("recordings/rec_personal_bob"));
      assert(recBefore === recAfter, "TEST-10B", "Bob's recording document completely unchanged");
    }

    // TEST 11: Personal recording adopted into enterprise project by verified owner succeeds (200 OK)
    {
      // Reset rec_personal_alice for clean test
      db.store.set("recordings/rec_personal_alice", {
        id: "rec_personal_alice",
        userId: "user_alice",
        organizationId: null,
        projectId: null,
        projectIds: [],
        fileName: "alice_notes.mp3"
      });
      db.store.set("transcriptions/rec_personal_alice", {
        id: "rec_personal_alice",
        organizationId: null,
        projectId: null,
        projectIds: []
      });

      const res = await apiPost("rec_personal_alice", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res.status === 200, "TEST-11A", "Personal recording adopted into enterprise project succeeds (200 OK)");

      const recData = db.store.get("recordings/rec_personal_alice");
      const trnData = db.store.get("transcriptions/rec_personal_alice");
      assert(recData.organizationId === "org_alpha", "TEST-11B", "Recording organizationId stamped with org_alpha");
      assert(trnData.organizationId === "org_alpha", "TEST-11C", "Transcription organizationId stamped with org_alpha");
      assert(recData.projectIds.includes("proj_alpha_main"), "TEST-11D", "Target project added to projectIds");
      assert(recData.projectId === "proj_alpha_main", "TEST-11E", "Target project assigned as primary projectId");
    }

    // TEST 12: Same-tenant enterprise association succeeds (200 OK)
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, "token_alice");
      assert(res.status === 200, "TEST-12A", "Same-tenant enterprise association succeeds (200 OK)");
      const recData = db.store.get("recordings/rec_alpha_confidential");
      assert(recData.projectIds.includes("proj_alpha_sec"), "TEST-12B", "Secondary project added to projectIds");
      assert(recData.projectIds.includes("proj_alpha_main"), "TEST-12C", "Primary project preserved in projectIds");
    }

    // TEST 13: Duplicate association is idempotent (200 OK, no duplicates)
    {
      const res = await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, "token_alice");
      assert(res.status === 200, "TEST-13A", "Repeated association returns 200 OK");
      const recData = db.store.get("recordings/rec_alpha_confidential");
      const count = recData.projectIds.filter((p: string) => p === "proj_alpha_sec").length;
      assert(count === 1, "TEST-13B", "Secondary project ID is present exactly once (no duplicates)");
    }

    // ========================================================================
    // SECTION 3: TRANSACTION-TIME REVALIDATION & POLICY ENFORCEMENT
    // ========================================================================
    console.log("\n--- SECTION 3: Transaction-Time Authorization Revalidation Tests ---");

    // TEST 14: Target organization MFA policy enforced; non-MFA caller rejected with 403
    {
      // Reset personal recording for MFA test
      db.store.set("recordings/rec_mfa_test", {
        id: "rec_mfa_test",
        userId: "user_alice",
        organizationId: null,
        projectId: null,
        projectIds: []
      });
      db.store.set("transcriptions/rec_mfa_test", {
        id: "rec_mfa_test",
        organizationId: null,
        projectId: null,
        projectIds: []
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_mfa_test"));
      // Alice attempts to associate into proj_mfa_main without session second factor
      const res = await apiPost("rec_mfa_test", { projectId: "proj_mfa_main" }, "token_alice");

      assert(res.status === 403, "TEST-14A", "Caller without MFA rejected with 403 Forbidden");
      assert(res.body.code === "MFA_REQUIRED" || res.body.code === "MFA_ENROLLMENT_REQUIRED", "TEST-14B", "Standard MFA error code returned");
      const recAfter = JSON.stringify(db.store.get("recordings/rec_mfa_test"));
      assert(recBefore === recAfter, "TEST-14C", "Recording document untouched on MFA rejection");
    }

    // TEST 15: Target organization MFA passes with verified session MFA claim
    {
      const res = await apiPost("rec_mfa_test", { projectId: "proj_mfa_main" }, "token_alice_mfa");
      assert(res.status === 200, "TEST-15A", "Verified session MFA succeeds under enforced MFA policy (200 OK)");
      const recData = db.store.get("recordings/rec_mfa_test");
      assert(recData.projectIds.includes("proj_mfa_main"), "TEST-15B", "Project associated after MFA verification");
    }

    // TEST 16: Closed caller account rejected at transaction time
    {
      db.store.set("recordings/rec_closed_test", {
        id: "rec_closed_test",
        userId: "user_closed",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });
      const recBefore = JSON.stringify(db.store.get("recordings/rec_closed_test"));

      const res = await apiPost("rec_closed_test", { projectId: "proj_alpha_sec" }, "token_closed");
      assert(res.status === 403, "TEST-16A", "Closed account rejected at transaction time with 403 Forbidden");
      const recAfter = JSON.stringify(db.store.get("recordings/rec_closed_test"));
      assert(recBefore === recAfter, "TEST-16B", "Recording document untouched when account is closed");
    }

    // TEST 17: Revoked project membership rejected at transaction time (simulated race condition)
    {
      db.store.set("recordings/rec_race_pm", {
        id: "rec_race_pm",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });
      const recBefore = JSON.stringify(db.store.get("recordings/rec_race_pm"));

      // Immediately before transaction reads, revoke project membership
      db.onBeforeTransactionReads = () => {
        db.store.set("projectMembers/user_alice_proj_alpha_sec", {
          projectId: "proj_alpha_sec",
          userId: "user_alice",
          role: "viewer", // Demoted to viewer!
          status: "active"
        });
        db.store.set("projects/proj_alpha_sec", {
          id: "proj_alpha_sec",
          name: "Alpha Secondary",
          organizationId: "org_alpha",
          members: [{ userId: "user_alice", role: "viewer" }]
        });
      };

      const res = await apiPost("rec_race_pm", { projectId: "proj_alpha_sec" }, "token_alice");
      db.onBeforeTransactionReads = undefined;

      // Restore project membership
      db.store.set("projectMembers/user_alice_proj_alpha_sec", {
        projectId: "proj_alpha_sec",
        userId: "user_alice",
        email: "alice@enterprise.com",
        role: "editor",
        status: "active"
      });
      db.store.set("projects/proj_alpha_sec", {
        id: "proj_alpha_sec",
        name: "Alpha Secondary",
        organizationId: "org_alpha",
        members: [{ userId: "user_alice", role: "editor" }]
      });

      assert(res.status === 403, "TEST-17A", "Revoked project membership rejected at transaction time with 403");
      const recAfter = JSON.stringify(db.store.get("recordings/rec_race_pm"));
      assert(recBefore === recAfter, "TEST-17B", "Recording document untouched when membership revoked");
    }

    // TEST 18: Target project organization changed at transaction time rejected
    {
      db.store.set("recordings/rec_race_org", {
        id: "rec_race_org",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });
      const recBefore = JSON.stringify(db.store.get("recordings/rec_race_org"));

      // Immediately before transaction reads, project is moved to org_beta
      db.onBeforeTransactionReads = () => {
        db.store.set("projects/proj_alpha_sec", {
          id: "proj_alpha_sec",
          name: "Alpha Secondary",
          organizationId: "org_beta", // Moved to org_beta!
          members: [{ userId: "user_alice", role: "editor" }]
        });
      };

      const res = await apiPost("rec_race_org", { projectId: "proj_alpha_sec" }, "token_alice");
      db.onBeforeTransactionReads = undefined;

      // Restore
      db.store.set("projects/proj_alpha_sec", {
        id: "proj_alpha_sec",
        name: "Alpha Secondary",
        organizationId: "org_alpha",
        members: [{ userId: "user_alice", role: "editor" }]
      });

      assert(res.status === 403, "TEST-18A", "Project org change at transaction time rejected with 403 Forbidden");
      assert(res.body.message?.includes("Tenant") || res.body.message?.includes("organization"), "TEST-18B", "Identified as tenant boundary violation");
      const recAfter = JSON.stringify(db.store.get("recordings/rec_race_org"));
      assert(recBefore === recAfter, "TEST-18C", "Recording document untouched on concurrent org mutation");
    }

    // TEST 19: Client-supplied spoofed parameters in body are completely ignored
    {
      db.store.set("recordings/rec_spoof_test", {
        id: "rec_spoof_test",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });

      const res = await apiPost("rec_spoof_test", {
        projectId: "proj_alpha_sec",
        organizationId: "evil_org",
        userId: "evil_user",
        ownerEmail: "evil@attacker.com"
      }, "token_alice");

      assert(res.status === 200, "TEST-19A", "Legitimate association succeeds despite spoofed body fields (200 OK)");
      const recData = db.store.get("recordings/rec_spoof_test");
      assert(recData.organizationId === "org_alpha", "TEST-19B", "Canonical organizationId preserved; spoofed org ignored");
      assert(recData.userId === "user_alice", "TEST-19C", "Canonical userId preserved; spoofed userId ignored");
    }

    // ========================================================================
    // SECTION 4: AUTHORIZATION SIGNATURE, ROUTE WIRING & DATA INTEGRITY TESTS
    // ========================================================================
    console.log("\n--- SECTION 4: Authorization Signature, Route Wiring & Data Integrity Tests ---");

    // TEST 20: Verify authorization-helper receives correct arguments
    {
      const initialCallCount = authorizeRecordingCalls.length;
      await apiPost("rec_alpha_confidential", { projectId: "proj_alpha_sec" }, "token_alice");
      const callsAfter = authorizeRecordingCalls.slice(initialCallCount);
      assert(callsAfter.length >= 1, "TEST-20A", "authorizeRecording helper was invoked during request processing");
      const lastCall = callsAfter[0];
      assert(lastCall.user.uid === "user_alice", "TEST-20B", "authorizeRecording receives authenticated user object");
      assert(lastCall.recordingId === "rec_alpha_confidential", "TEST-20C", "authorizeRecording receives canonical recording ID");
      assert(lastCall.options?.requiredAction === "EDIT_CONTENT", "TEST-20D", "authorizeRecording receives requiredAction EDIT_CONTENT");
    }

    // TEST 21: Static analysis verifying production server.ts wiring
    {
      const serverPath = path.resolve(process.cwd(), "server.ts");
      const serverCode = fs.readFileSync(serverPath, "utf8");

      assert(
        serverCode.includes('import { createRecordingProjectAssociationHandler } from "./lib/recordingAssociationRoutes.ts";'),
        "TEST-21A",
        "server.ts imports createRecordingProjectAssociationHandler from lib/recordingAssociationRoutes.ts"
      );
      assert(
        serverCode.includes("const handleRecordingProjectAssociation = createRecordingProjectAssociationHandler({"),
        "TEST-21B",
        "server.ts instantiates handleRecordingProjectAssociation with production dependencies"
      );
      assert(
        serverCode.includes('app.post("/api/recordings/:id/projects", requireAuth, handleRecordingProjectAssociation);'),
        "TEST-21C",
        "server.ts mounts handleRecordingProjectAssociation with real requireAuth on POST /api/recordings/:id/projects"
      );
    }

    // TEST 22: Existing transcription organization inconsistency rejected and leaves documents untouched
    {
      // Setup personal recording where transcription already has inconsistent organizationId 'org_beta'
      db.store.set("recordings/rec_inconsistent_trn", {
        id: "rec_inconsistent_trn",
        userId: "user_alice",
        organizationId: null,
        projectId: null,
        projectIds: [],
        fileName: "inconsistent_trn.mp3"
      });
      db.store.set("transcriptions/rec_inconsistent_trn", {
        id: "rec_inconsistent_trn",
        organizationId: "org_beta", // Inconsistent foreign org!
        projectId: null,
        projectIds: []
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_inconsistent_trn"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_inconsistent_trn"));

      // Alice tries to adopt rec_inconsistent_trn into proj_alpha_main (org_alpha)
      const res = await apiPost("rec_inconsistent_trn", { projectId: "proj_alpha_main" }, "token_alice");

      assert(res.status === 403, "TEST-22A", "Adoption with inconsistent transcription organization rejected with 403 Forbidden");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("Transcription"),
        "TEST-22B",
        "Response indicates tenant isolation or transcription organization conflict"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_inconsistent_trn"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_inconsistent_trn"));
      assert(recBefore === recAfter, "TEST-22C", "Recording document completely untouched on transcription inconsistency");
      assert(trnBefore === trnAfter, "TEST-22D", "Transcription document completely untouched on transcription inconsistency");
    }

    // TEST 22E: Enterprise recording in org_alpha with transcription in org_beta rejected
    {
      db.store.set("recordings/rec_ent_inconsistent_trn", {
        id: "rec_ent_inconsistent_trn",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });
      db.store.set("transcriptions/rec_ent_inconsistent_trn", {
        id: "rec_ent_inconsistent_trn",
        organizationId: "org_beta",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_ent_inconsistent_trn"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_ent_inconsistent_trn"));

      const res = await apiPost("rec_ent_inconsistent_trn", { projectId: "proj_alpha_sec" }, "token_alice");
      assert(res.status === 403, "TEST-22E", "Enterprise recording with mismatched transcription org rejected with 403");
      const recAfter = JSON.stringify(db.store.get("recordings/rec_ent_inconsistent_trn"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_ent_inconsistent_trn"));
      assert(recBefore === recAfter, "TEST-22F", "Recording untouched on enterprise transcription inconsistency");
      assert(trnBefore === trnAfter, "TEST-22G", "Transcription untouched on enterprise transcription inconsistency");
    }

    // TEST 23: Personal recording already associated with foreign org project cannot be adopted into different org
    {
      // Personal recording already has primary projectId pointing to proj_beta_main (in org_beta)
      db.store.set("recordings/rec_foreign_proj", {
        id: "rec_foreign_proj",
        userId: "user_alice",
        organizationId: null,
        projectId: "proj_beta_main",
        projectIds: ["proj_beta_main"],
        fileName: "foreign_proj_ref.mp3"
      });
      db.store.set("transcriptions/rec_foreign_proj", {
        id: "rec_foreign_proj",
        organizationId: null,
        projectId: "proj_beta_main",
        projectIds: ["proj_beta_main"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_foreign_proj"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_foreign_proj"));

      // Alice tries to adopt rec_foreign_proj into proj_alpha_main (org_alpha)
      const res = await apiPost("rec_foreign_proj", { projectId: "proj_alpha_main" }, "token_alice");

      assert(res.status === 403, "TEST-23A", "Adoption of recording having existing foreign project rejected with 403 Forbidden");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("organization"),
        "TEST-23B",
        "Denial explains conflict with existing project's organization"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_foreign_proj"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_foreign_proj"));
      assert(recBefore === recAfter, "TEST-23C", "Recording document completely untouched on foreign project conflict");
      assert(trnBefore === trnAfter, "TEST-23D", "Transcription document completely untouched on foreign project conflict");
    }

    // TEST 24: resolveAssociatedProjectsForCaller excludes foreign IDs from projects & projectIds and sanitizes primaryProjectId
    {
      // Subtest 24.1: Enterprise recording with foreign project as primary and in projectIds
      const enterpriseRec = {
        id: "rec_leak_test",
        organizationId: "org_alpha",
        userId: "user_alice",
        projectId: "proj_beta_main", // Foreign project in org_beta as primary
        projectIds: ["proj_beta_main", "proj_alpha_main"] // Contains foreign tenant project
      };

      const resolved = await resolveAssociatedProjectsForCaller(db as any, { uid: "user_alice" }, enterpriseRec);
      const projectIdsInProjects = resolved.projects.map((p: any) => p.id);

      assert(projectIdsInProjects.includes("proj_alpha_main"), "TEST-24A", "Same-org project is included in caller projects list");
      assert(!projectIdsInProjects.includes("proj_beta_main"), "TEST-24B", "Foreign-tenant project is excluded from caller projects list");
      assert(resolved.projectIds.includes("proj_alpha_main"), "TEST-24C", "Same-org project is included in caller projectIds list");
      assert(!resolved.projectIds.includes("proj_beta_main"), "TEST-24D", "Foreign-tenant project is excluded from caller projectIds list");
      assert(resolved.projects.length === resolved.projectIds.length, "TEST-24E", "projects array and projectIds array are strictly consistent");
      assert(resolved.primaryProjectId === "proj_alpha_main", "TEST-24F", "primaryProjectId falls back to verified same-org project, never foreign project");

      // Subtest 24.2: Enterprise recording with ONLY foreign project references
      const foreignOnlyRec = {
        id: "rec_foreign_only",
        organizationId: "org_alpha",
        userId: "user_alice",
        projectId: "proj_beta_main",
        projectIds: ["proj_beta_main"]
      };
      const resolvedForeignOnly = await resolveAssociatedProjectsForCaller(db as any, { uid: "user_alice" }, foreignOnlyRec);
      assert(resolvedForeignOnly.projects.length === 0, "TEST-24G", "projects array is empty when all references are foreign");
      assert(resolvedForeignOnly.projectIds.length === 0, "TEST-24H", "projectIds array is empty when all references are foreign");
      assert(resolvedForeignOnly.primaryProjectId === null, "TEST-24I", "primaryProjectId is null when no verified projects remain");
    }

    // TEST 25: Foreign ID in projectIds but not in projectId is rejected before mutation
    {
      db.store.set("recordings/rec_foreign_in_pids", {
        id: "rec_foreign_in_pids",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main", // Valid primary project in org_alpha
        projectIds: ["proj_alpha_main", "proj_beta_main"], // Foreign proj_beta_main in projectIds!
        fileName: "foreign_in_pids.mp3"
      });
      db.store.set("transcriptions/rec_foreign_in_pids", {
        id: "rec_foreign_in_pids",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_beta_main"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_foreign_in_pids"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_foreign_in_pids"));

      // Alice attempts to associate with valid org_alpha project proj_alpha_sec
      const res = await apiPost("rec_foreign_in_pids", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res.status === 403, "TEST-25A", "Foreign ID in projectIds rejected at transaction time with 403 Forbidden");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("Existing project"),
        "TEST-25B",
        "Denial message indicates foreign tenant project conflict"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_foreign_in_pids"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_foreign_in_pids"));
      assert(recBefore === recAfter, "TEST-25C", "Recording document completely untouched on projectIds foreign reference denial");
      assert(trnBefore === trnAfter, "TEST-25D", "Transcription document completely untouched on projectIds foreign reference denial");
    }

    // TEST 26: Multiple existing references containing one foreign project are rejected before mutation
    {
      db.store.set("recordings/rec_multi_with_foreign", {
        id: "rec_multi_with_foreign",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec", "proj_beta_main"], // 2 same-org + 1 foreign
        fileName: "multi_foreign.mp3"
      });
      db.store.set("transcriptions/rec_multi_with_foreign", {
        id: "rec_multi_with_foreign",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec", "proj_beta_main"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_multi_with_foreign"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_multi_with_foreign"));

      // Alice attempts to associate with proj_alpha_third
      const res = await apiPost("rec_multi_with_foreign", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 403, "TEST-26A", "Multiple references containing one foreign ID rejected with 403 Forbidden");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("Existing project"),
        "TEST-26B",
        "Denial message identifies tenant boundary violation in existing references"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_multi_with_foreign"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_multi_with_foreign"));
      assert(recBefore === recAfter, "TEST-26C", "Recording document completely untouched on multi-reference foreign denial");
      assert(trnBefore === trnAfter, "TEST-26D", "Transcription document completely untouched on multi-reference foreign denial");
    }

    // TEST 27: Missing/unresolvable existing project references fail closed before mutation
    {
      // Subtest 27.1: Missing primary projectId
      db.store.set("recordings/rec_unresolvable_primary", {
        id: "rec_unresolvable_primary",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_ghost_404", // Non-existent project
        projectIds: ["proj_ghost_404"],
        fileName: "ghost_primary.mp3"
      });
      db.store.set("transcriptions/rec_unresolvable_primary", {
        id: "rec_unresolvable_primary",
        organizationId: "org_alpha",
        projectId: "proj_ghost_404",
        projectIds: ["proj_ghost_404"]
      });

      const recBefore1 = JSON.stringify(db.store.get("recordings/rec_unresolvable_primary"));
      const trnBefore1 = JSON.stringify(db.store.get("transcriptions/rec_unresolvable_primary"));

      const res1 = await apiPost("rec_unresolvable_primary", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res1.status === 403, "TEST-27A", "Unresolvable primary project reference fails closed with 403 Forbidden");
      assert(
        res1.body.message?.includes("cannot be resolved or verified") || res1.body.message?.includes("Tenant isolation"),
        "TEST-27B",
        "Denial explains reference cannot be verified"
      );

      const recAfter1 = JSON.stringify(db.store.get("recordings/rec_unresolvable_primary"));
      const trnAfter1 = JSON.stringify(db.store.get("transcriptions/rec_unresolvable_primary"));
      assert(recBefore1 === recAfter1, "TEST-27C", "Recording untouched on unresolvable primary project");
      assert(trnBefore1 === trnAfter1, "TEST-27D", "Transcription untouched on unresolvable primary project");

      // Subtest 27.2: Unresolvable secondary project in projectIds
      db.store.set("recordings/rec_unresolvable_secondary", {
        id: "rec_unresolvable_secondary",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_deleted_ghost"], // Deleted secondary project
        fileName: "ghost_secondary.mp3"
      });
      db.store.set("transcriptions/rec_unresolvable_secondary", {
        id: "rec_unresolvable_secondary",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_deleted_ghost"]
      });

      const recBefore2 = JSON.stringify(db.store.get("recordings/rec_unresolvable_secondary"));
      const trnBefore2 = JSON.stringify(db.store.get("transcriptions/rec_unresolvable_secondary"));

      const res2 = await apiPost("rec_unresolvable_secondary", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res2.status === 403, "TEST-27E", "Unresolvable secondary project in projectIds fails closed with 403 Forbidden");
      assert(
        res2.body.message?.includes("cannot be resolved or verified") || res2.body.message?.includes("Tenant isolation"),
        "TEST-27F",
        "Denial explains unresolvable secondary reference"
      );

      const recAfter2 = JSON.stringify(db.store.get("recordings/rec_unresolvable_secondary"));
      const trnAfter2 = JSON.stringify(db.store.get("transcriptions/rec_unresolvable_secondary"));
      assert(recBefore2 === recAfter2, "TEST-27G", "Recording untouched on unresolvable secondary reference");
      assert(trnBefore2 === trnAfter2, "TEST-27H", "Transcription untouched on unresolvable secondary reference");
    }

    // TEST 28: Valid same-tenant multi-project associations continue to work seamlessly
    {
      db.store.set("recordings/rec_clean_multi_test", {
        id: "rec_clean_multi_test",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "clean_multi.mp3"
      });
      db.store.set("transcriptions/rec_clean_multi_test", {
        id: "rec_clean_multi_test",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });

      const res = await apiPost("rec_clean_multi_test", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res.status === 200, "TEST-28A", "Valid same-tenant multi-project association succeeds (200 OK)");
      assert(res.body.projectIds.includes("proj_alpha_main"), "TEST-28B", "Response projectIds preserves initial project");
      assert(res.body.projectIds.includes("proj_alpha_sec"), "TEST-28C", "Response projectIds includes new project");
      assert(res.body.projects.length === 2, "TEST-28D", "Response projects list includes both verified projects");

      const recData = db.store.get("recordings/rec_clean_multi_test");
      const trnData = db.store.get("transcriptions/rec_clean_multi_test");
      assert(recData.projectIds.includes("proj_alpha_main") && recData.projectIds.includes("proj_alpha_sec"), "TEST-28E", "Stored recording has both project IDs");
      assert(trnData.projectIds.includes("proj_alpha_main") && trnData.projectIds.includes("proj_alpha_sec"), "TEST-28F", "Stored transcription has both project IDs");
    }

    // ========================================================================
    // SECTION 5: PRODUCTION GET REFERENCE ISOLATION & ROUTE WIRING (STEP 1.2.4.3)
    // ========================================================================
    console.log("\n--- SECTION 5: Production GET Reference Isolation & Route Wiring ---");

    // TEST 29: Production GET endpoint enforces authentication via requireAuth
    {
      // 29A: Missing authorization header rejected with 401
      const resUnauth = await apiGet("rec_alpha_confidential");
      assert(resUnauth.status === 401, "TEST-29A", "GET /api/recordings/:id/projects requires authentication (401 on missing token)");

      // 29B: Invalid Bearer token rejected with 401
      const resInvalid = await apiGet("rec_alpha_confidential", "tok_invalid_token_999");
      assert(resInvalid.status === 401, "TEST-29B", "GET /api/recordings/:id/projects rejects invalid token with 401");

      // 29C: Direct invocation on route without requireAuth fails closed with 401 if req.user is absent
      const resDirect = await apiGet("rec_alpha_confidential", undefined, undefined, "/api/test-direct-handler/rec_alpha_confidential/projects");
      assert(resDirect.status === 401, "TEST-29C", "Direct GET handler invocation without req.user fails closed with 401");
    }

    // TEST 30: Production GET endpoint filters out foreign-tenant projects from projects and projectIds
    {
      db.store.set("recordings/rec_get_foreign_filter", {
        id: "rec_get_foreign_filter",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_beta_main"], // foreign proj_beta_main in org_beta
        fileName: "get_foreign_filter.mp3"
      });

      const res = await apiGet("rec_get_foreign_filter", "token_alice");
      assert(res.status === 200, "TEST-30A", "GET endpoint responds 200 OK for authorized caller");
      assert(Array.isArray(res.body.projectIds), "TEST-30B", "Response contains projectIds array");
      assert(res.body.projectIds.includes("proj_alpha_main"), "TEST-30C", "projectIds contains verified same-org project");
      assert(!res.body.projectIds.includes("proj_beta_main"), "TEST-30D", "projectIds excludes foreign-tenant project");
      assert(Array.isArray(res.body.projects), "TEST-30E", "Response contains projects array");
      assert(res.body.projects.length === 1, "TEST-30F", "projects array contains only verified same-org project");
      assert(res.body.projects[0].id === "proj_alpha_main", "TEST-30G", "projects array item matches verified project");
      assert(res.body.projects[0].isPrimary === true, "TEST-30H", "projects array item has isPrimary true");
    }

    // TEST 31: Production GET endpoint sanitizes foreign primary project ID
    {
      db.store.set("recordings/rec_get_foreign_primary", {
        id: "rec_get_foreign_primary",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_beta_main", // foreign primary project
        projectIds: ["proj_alpha_main", "proj_beta_main"],
        fileName: "get_foreign_primary.mp3"
      });

      const res = await apiGet("rec_get_foreign_primary", "token_alice");
      assert(res.status === 200, "TEST-31A", "GET responds 200 OK when recording has foreign primaryProjectId");
      assert(res.body.primaryProjectId !== "proj_beta_main", "TEST-31B", "Foreign primaryProjectId is never returned to caller");
      assert(res.body.primaryProjectId === "proj_alpha_main", "TEST-31C", "primaryProjectId falls back to first verified same-org project");
    }

    // TEST 32: Production GET endpoint with foreign-only references returns empty list and null primary ID
    {
      db.store.set("recordings/rec_get_foreign_only", {
        id: "rec_get_foreign_only",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_beta_main", // foreign
        projectIds: ["proj_beta_main"], // foreign
        fileName: "get_foreign_only.mp3"
      });

      const res = await apiGet("rec_get_foreign_only", "token_alice");
      assert(res.status === 200, "TEST-32A", "GET responds 200 OK when all referenced projects are foreign");
      assert(Array.isArray(res.body.projects) && res.body.projects.length === 0, "TEST-32B", "projects array is empty when all references are foreign");
      assert(Array.isArray(res.body.projectIds) && res.body.projectIds.length === 0, "TEST-32C", "projectIds array is empty when all references are foreign");
      assert(res.body.primaryProjectId === null, "TEST-32D", "primaryProjectId is null when no verified projects exist");
    }

    // TEST 33: Static verification of production wiring in server.ts
    {
      const serverPath = path.resolve(process.cwd(), "server.ts");
      const serverSrc = fs.readFileSync(serverPath, "utf-8");

      assert(
        serverSrc.includes("createRecordingProjectListHandler"),
        "TEST-33A",
        "server.ts imports or references createRecordingProjectListHandler"
      );
      assert(
        serverSrc.includes('app.get("/api/recordings/:id/projects", requireAuth, handleRecordingProjectList)'),
        "TEST-33B",
        "server.ts mounts GET /api/recordings/:id/projects with requireAuth and handleRecordingProjectList"
      );
      assert(
        !serverSrc.includes("async function resolveAssociatedProjectsForCaller("),
        "TEST-33C",
        "server.ts does NOT maintain a duplicated local resolveAssociatedProjectsForCaller function"
      );
      assert(
        serverSrc.includes("import {") && serverSrc.includes("resolveAssociatedProjectsForCaller") && serverSrc.includes("./lib/recordingAssociationRoutes.ts"),
        "TEST-33D",
        "server.ts imports resolveAssociatedProjectsForCaller from ./lib/recordingAssociationRoutes.ts"
      );
    }

    // ========================================================================
    // SECTION 6: TRANSCRIPTION REFERENCE CONSISTENCY & ZERO MUTATION (STEP 1.2.4.3)
    // ========================================================================
    console.log("\n--- SECTION 6: Transcription Reference Consistency & Zero Mutation ---");

    // TEST 34: Foreign project ID in transcription projectIds is rejected with 403; zero mutation
    {
      db.store.set("recordings/rec_trn_foreign_project_ids", {
        id: "rec_trn_foreign_project_ids",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "trn_foreign_ids.mp3"
      });
      db.store.set("transcriptions/rec_trn_foreign_project_ids", {
        id: "rec_trn_foreign_project_ids",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_beta_main"] // foreign project in transcription
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_trn_foreign_project_ids"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_trn_foreign_project_ids"));

      const res = await apiPost("rec_trn_foreign_project_ids", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res.status === 403, "TEST-34A", "Association rejected 403 Forbidden when transcription has foreign projectIds");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("Existing project"),
        "TEST-34B",
        "Denial message indicates tenant isolation violation in project references"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_trn_foreign_project_ids"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_trn_foreign_project_ids"));
      assert(recBefore === recAfter, "TEST-34C", "Recording document completely untouched on transcription foreign reference denial");
      assert(trnBefore === trnAfter, "TEST-34D", "Transcription document completely untouched on transcription foreign reference denial");
    }

    // TEST 35: Foreign transcription primary project ID is rejected with 403; zero mutation
    {
      db.store.set("recordings/rec_trn_foreign_primary", {
        id: "rec_trn_foreign_primary",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "trn_foreign_primary.mp3"
      });
      db.store.set("transcriptions/rec_trn_foreign_primary", {
        id: "rec_trn_foreign_primary",
        organizationId: "org_alpha",
        projectId: "proj_beta_main", // foreign primary project in transcription
        projectIds: ["proj_alpha_main"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_trn_foreign_primary"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_trn_foreign_primary"));

      const res = await apiPost("rec_trn_foreign_primary", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res.status === 403, "TEST-35A", "Association rejected 403 Forbidden when transcription has foreign primary projectId");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("Existing project"),
        "TEST-35B",
        "Denial message indicates tenant isolation violation in transcription primary project"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_trn_foreign_primary"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_trn_foreign_primary"));
      assert(recBefore === recAfter, "TEST-35C", "Recording document completely untouched on transcription foreign primary denial");
      assert(trnBefore === trnAfter, "TEST-35D", "Transcription document completely untouched on transcription foreign primary denial");
    }

    // TEST 36: Missing/unresolvable transcription project reference fails closed with 403; zero mutation
    {
      db.store.set("recordings/rec_trn_unresolvable", {
        id: "rec_trn_unresolvable",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "trn_unresolvable.mp3"
      });
      db.store.set("transcriptions/rec_trn_unresolvable", {
        id: "rec_trn_unresolvable",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_trn_ghost_404"] // deleted/ghost project reference in transcription
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_trn_unresolvable"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_trn_unresolvable"));

      const res = await apiPost("rec_trn_unresolvable", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res.status === 403, "TEST-36A", "Association rejected 403 Forbidden when transcription has unresolvable project reference");
      assert(
        res.body.message?.includes("cannot be resolved or verified") || res.body.message?.includes("Tenant isolation"),
        "TEST-36B",
        "Denial message indicates project reference cannot be verified"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_trn_unresolvable"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_trn_unresolvable"));
      assert(recBefore === recAfter, "TEST-36C", "Recording untouched on unresolvable transcription project reference");
      assert(trnBefore === trnAfter, "TEST-36D", "Transcription untouched on unresolvable transcription project reference");
    }

    // TEST 37: Multiple transcription references containing one foreign project are rejected before mutation
    {
      db.store.set("recordings/rec_trn_multi_with_foreign", {
        id: "rec_trn_multi_with_foreign",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec"],
        fileName: "trn_multi_foreign.mp3"
      });
      db.store.set("transcriptions/rec_trn_multi_with_foreign", {
        id: "rec_trn_multi_with_foreign",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec", "proj_beta_main"] // multi with 1 foreign in transcription
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_trn_multi_with_foreign"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_trn_multi_with_foreign"));

      const res = await apiPost("rec_trn_multi_with_foreign", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 403, "TEST-37A", "Multi-reference transcription with one foreign ID rejected with 403 Forbidden");
      assert(
        res.body.message?.includes("Tenant isolation") || res.body.message?.includes("Existing project"),
        "TEST-37B",
        "Denial identifies tenant boundary violation in transcription references"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_trn_multi_with_foreign"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_trn_multi_with_foreign"));
      assert(recBefore === recAfter, "TEST-37C", "Recording document untouched on multi-reference foreign transcription denial");
      assert(trnBefore === trnAfter, "TEST-37D", "Transcription document untouched on multi-reference foreign transcription denial");
    }

    // TEST 38: Valid same-tenant multi-project transcription references succeed with 200 OK; both updated atomically
    {
      db.store.set("recordings/rec_trn_clean_multi", {
        id: "rec_trn_clean_multi",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "trn_clean_multi.mp3"
      });
      db.store.set("transcriptions/rec_trn_clean_multi", {
        id: "rec_trn_clean_multi",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });

      const res = await apiPost("rec_trn_clean_multi", { projectId: "proj_alpha_sec" }, "token_alice");

      assert(res.status === 200, "TEST-38A", "Valid same-tenant association with transcription succeeds (200 OK)");
      assert(res.body.projectIds.includes("proj_alpha_main"), "TEST-38B", "Response projectIds preserves initial project");
      assert(res.body.projectIds.includes("proj_alpha_sec"), "TEST-38C", "Response projectIds includes new project");
      assert(res.body.projects.length === 2, "TEST-38D", "Response projects list includes both verified projects");

      const recData = db.store.get("recordings/rec_trn_clean_multi");
      const trnData = db.store.get("transcriptions/rec_trn_clean_multi");
      assert(recData.projectIds.includes("proj_alpha_main") && recData.projectIds.includes("proj_alpha_sec"), "TEST-38E", "Stored recording has both project IDs");
      assert(trnData.projectIds.includes("proj_alpha_main") && trnData.projectIds.includes("proj_alpha_sec"), "TEST-38F", "Stored transcription has both project IDs");
      assert(recData.projectId === "proj_alpha_main", "TEST-38G", "Recording primary projectId unchanged");
      assert(trnData.projectId === "proj_alpha_main", "TEST-38H", "Transcription primary projectId unchanged");
    }

    // ========================================================================
    // SECTION 7: RECORDING–TRANSCRIPTION REFERENCE-SET CONSISTENCY (STEP 1.2.4.4)
    // ========================================================================
    console.log("\n--- SECTION 7: Recording–Transcription Reference-Set Consistency ---");

    // TEST 39: Recording and transcription contain different same-tenant project sets — rejected with 403 & zero mutation
    {
      db.store.set("recordings/rec_diff_same_tenant_sets", {
        id: "rec_diff_same_tenant_sets",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "diff_sets.mp3"
      });
      db.store.set("transcriptions/rec_diff_same_tenant_sets", {
        id: "rec_diff_same_tenant_sets",
        organizationId: "org_alpha",
        projectId: "proj_alpha_sec",
        projectIds: ["proj_alpha_sec"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_diff_same_tenant_sets"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_diff_same_tenant_sets"));

      const res = await apiPost("rec_diff_same_tenant_sets", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 403, "TEST-39A", "Different same-tenant project sets rejected with 403 Forbidden");
      assert(
        res.body.message?.includes("Reference consistency") || res.body.message?.includes("inconsistent"),
        "TEST-39B",
        "Error message identifies reference consistency failure"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_diff_same_tenant_sets"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_diff_same_tenant_sets"));
      assert(recBefore === recAfter, "TEST-39C", "Recording document completely unchanged on reference-set mismatch");
      assert(trnBefore === trnAfter, "TEST-39D", "Transcription document completely unchanged on reference-set mismatch");
    }

    // TEST 40: Transcription contains an additional valid same-tenant project — rejected with 403 & zero mutation
    {
      db.store.set("recordings/rec_trn_extra_project", {
        id: "rec_trn_extra_project",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"],
        fileName: "trn_extra.mp3"
      });
      db.store.set("transcriptions/rec_trn_extra_project", {
        id: "rec_trn_extra_project",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec"] // valid same-tenant project, but extra
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_trn_extra_project"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_trn_extra_project"));

      const res = await apiPost("rec_trn_extra_project", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 403, "TEST-40A", "Transcription with extra valid same-tenant project rejected with 403");
      assert(
        res.body.message?.includes("Reference consistency") || res.body.message?.includes("inconsistent"),
        "TEST-40B",
        "Error message identifies reference inconsistency"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_trn_extra_project"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_trn_extra_project"));
      assert(recBefore === recAfter, "TEST-40C", "Recording untouched when transcription has extra project");
      assert(trnBefore === trnAfter, "TEST-40D", "Transcription untouched when transcription has extra project");
    }

    // TEST 41: Recording contains an additional valid same-tenant project — rejected with 403 & zero mutation
    {
      db.store.set("recordings/rec_rec_extra_project", {
        id: "rec_rec_extra_project",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec"], // recording has extra project
        fileName: "rec_extra.mp3"
      });
      db.store.set("transcriptions/rec_rec_extra_project", {
        id: "rec_rec_extra_project",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main"]
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_rec_extra_project"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_rec_extra_project"));

      const res = await apiPost("rec_rec_extra_project", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 403, "TEST-41A", "Recording with extra valid same-tenant project rejected with 403");
      assert(
        res.body.message?.includes("Reference consistency") || res.body.message?.includes("inconsistent"),
        "TEST-41B",
        "Error message identifies reference inconsistency"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_rec_extra_project"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_rec_extra_project"));
      assert(recBefore === recAfter, "TEST-41C", "Recording untouched when recording has extra project");
      assert(trnBefore === trnAfter, "TEST-41D", "Transcription untouched when recording has extra project");
    }

    // TEST 42: Primary projectId differences causing set mismatch — rejected with 403 & zero mutation
    {
      db.store.set("recordings/rec_primary_mismatch", {
        id: "rec_primary_mismatch",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: [],
        fileName: "primary_mismatch.mp3"
      });
      db.store.set("transcriptions/rec_primary_mismatch", {
        id: "rec_primary_mismatch",
        organizationId: "org_alpha",
        projectId: "proj_alpha_sec",
        projectIds: []
      });

      const recBefore = JSON.stringify(db.store.get("recordings/rec_primary_mismatch"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/rec_primary_mismatch"));

      const res = await apiPost("rec_primary_mismatch", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 403, "TEST-42A", "Primary projectId set mismatch rejected with 403 Forbidden");
      assert(
        res.body.message?.includes("Reference consistency") || res.body.message?.includes("inconsistent"),
        "TEST-42B",
        "Error message specifies reference consistency failure"
      );

      const recAfter = JSON.stringify(db.store.get("recordings/rec_primary_mismatch"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/rec_primary_mismatch"));
      assert(recBefore === recAfter, "TEST-42C", "Recording untouched on primary mismatch");
      assert(trnBefore === trnAfter, "TEST-42D", "Transcription untouched on primary mismatch");
    }

    // TEST 43: Same references in different array order and primary position — allowed (200 OK)
    {
      db.store.set("recordings/rec_different_order", {
        id: "rec_different_order",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec"],
        fileName: "diff_order.mp3"
      });
      db.store.set("transcriptions/rec_different_order", {
        id: "rec_different_order",
        organizationId: "org_alpha",
        projectId: "proj_alpha_sec",
        projectIds: ["proj_alpha_sec", "proj_alpha_main"] // Reversed order and different primary
      });

      const res = await apiPost("rec_different_order", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 200, "TEST-43A", "Same references in different order allowed (200 OK)");
      assert(res.body.projectIds.includes("proj_alpha_main"), "TEST-43B", "Response projectIds includes proj_alpha_main");
      assert(res.body.projectIds.includes("proj_alpha_sec"), "TEST-43C", "Response projectIds includes proj_alpha_sec");
      assert(res.body.projectIds.includes("proj_alpha_third"), "TEST-43D", "Response projectIds includes proj_alpha_third");

      const recData = db.store.get("recordings/rec_different_order");
      const trnData = db.store.get("transcriptions/rec_different_order");
      assert(
        recData.projectIds.includes("proj_alpha_main") &&
        recData.projectIds.includes("proj_alpha_sec") &&
        recData.projectIds.includes("proj_alpha_third"),
        "TEST-43E",
        "Recording has all 3 project IDs"
      );
      assert(
        trnData.projectIds.includes("proj_alpha_main") &&
        trnData.projectIds.includes("proj_alpha_sec") &&
        trnData.projectIds.includes("proj_alpha_third"),
        "TEST-43F",
        "Transcription has all 3 project IDs"
      );
    }

    // TEST 44: Matching references followed by valid new association — allowed and preserve matching references in both documents
    {
      db.store.set("recordings/rec_matching_refs_preserve", {
        id: "rec_matching_refs_preserve",
        userId: "user_alice",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec"],
        fileName: "matching_preserve.mp3"
      });
      db.store.set("transcriptions/rec_matching_refs_preserve", {
        id: "rec_matching_refs_preserve",
        organizationId: "org_alpha",
        projectId: "proj_alpha_main",
        projectIds: ["proj_alpha_main", "proj_alpha_sec"]
      });

      const res = await apiPost("rec_matching_refs_preserve", { projectId: "proj_alpha_third" }, "token_alice");

      assert(res.status === 200, "TEST-44A", "Matching references followed by valid new association succeeds (200 OK)");
      assert(res.body.projectIds.length === 3, "TEST-44B", "Response has exactly 3 projectIds");

      const recData = db.store.get("recordings/rec_matching_refs_preserve");
      const trnData = db.store.get("transcriptions/rec_matching_refs_preserve");

      // Verify exact set match between recording and transcription after update
      const recSet = new Set(recData.projectIds);
      const trnSet = new Set(trnData.projectIds);
      assert(recSet.size === trnSet.size, "TEST-44C", "Post-update recording and transcription have identical reference set size");
      assert(
        recData.projectIds.every((id: string) => trnSet.has(id)),
        "TEST-44D",
        "Post-update recording and transcription have identical reference members"
      );
      assert(recData.projectIds.includes("proj_alpha_third"), "TEST-44E", "New project added to recording");
      assert(trnData.projectIds.includes("proj_alpha_third"), "TEST-44F", "New project added to transcription");
      assert(recData.projectId === "proj_alpha_main", "TEST-44G", "Recording primary projectId preserved");
      assert(trnData.projectId === "proj_alpha_main", "TEST-44H", "Transcription primary projectId preserved");
    }

  } finally {
    server.close();
  }

  console.log("\n================================================================================");
  console.log(`TEST RESULTS: ${passedCount} passed, ${failedCount} failed (TOTAL: ${passedCount + failedCount})`);
  console.log("================================================================================\n");

  if (failedCount > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
