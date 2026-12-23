/**
 * tests/test_zoom_import_authorization.ts
 *
 * EchoNote Enterprise Completion - Phase 1, Step 1.2.1.1
 * Production Route Regression Test Suite for Zoom Import Authorization Remediation
 * (POST /api/integrations/zoom/import-recording).
 *
 * Directly tests:
 * 1. The REAL production `createZoomImportHandler` implementation from `lib/zoomImportRoutes.ts`
 *    (the exact same handler wired to `POST /api/integrations/zoom/import-recording` in `server.ts`).
 * 2. The REAL production `requireAuth` middleware from `middleware/auth.ts`.
 * 3. The REAL authorization helper logic (`checkOrgAccess` and `resolveProjectAccess`).
 *
 * Security Regression Matrix:
 * - Suite A: Authentication & Unauthorized Organization (401 / 403)
 * - Suite B: Unauthorized Project (Non-member 403, Viewer 403, Not Found 404)
 * - Suite C: Organization and Project Mismatch (403)
 * - Suite D: Authorized Organization and Project (200)
 * - Suite E: Malformed Identifiers (400)
 * - Suite F: Missing Optional Identifiers & Supported Modes (Personal, Org-only, Project-only)
 * - Suite G: Multi-Factor Authentication (MFA) Enforced (403 MFA_REQUIRED)
 * - Suite H: Identity Spoofing Protection & Parameter Forwarding Integrity
 */

import express from "express";
import http from "http";
import { AddressInfo } from "net";
import admin from "firebase-admin";
import {
  requireAuth,
  checkOrgAccess,
  resolveProjectAccess,
  createMfaForbiddenResponse,
  AuthenticatedRequest
} from "../middleware/auth.ts";
import { createZoomImportHandler } from "../lib/zoomImportRoutes.ts";
import { computeZoomProvenanceManifestId } from "../lib/zoomWebhookSecurity.ts";

let passedCount = 0;
let failedCount = 0;

function assert(condition: boolean, testId: string, description: string): void {
  if (condition) {
    passedCount++;
    console.log(`  ✅ PASS [${testId}]: ${description}`);
  } else {
    failedCount++;
    console.error(`  ❌ FAIL [${testId}]: ${description}`);
    throw new Error(`Test assertion failed: [${testId}] ${description}`);
  }
}

// In-Memory Mock Firestore implementing collection, doc, where, limit, and get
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
  constructor(private db: MockFirestore, private collectionName: string) {}

  doc(id?: string) {
    const collName = this.collectionName;
    const db = this.db;
    const docId = id || `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    return {
      id: docId,
      get: async () => new MockDocSnapshot(docId, db.store.get(`${collName}/${docId}`)),
      set: async (data: any) => { db.store.set(`${collName}/${docId}`, { ...data }); },
      update: async (data: any) => {
        const ex = db.store.get(`${collName}/${docId}`);
        if (!ex) throw new Error(`Document ${collName}/${docId} not found`);
        db.store.set(`${collName}/${docId}`, { ...ex, ...data });
      },
      delete: async () => { db.store.delete(`${collName}/${docId}`); }
    };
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
  ) {}

  where(field: string, op: string, val: any) {
    return new MockQuery(this.db, this.collectionName, [...this.filters, { field, op, val }]);
  }

  limit(n: number) {
    this._limit = n;
    return this;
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
      if (matches) matched.push(new MockDocSnapshot(id, data));
    }
    if (typeof this._limit === "number") matched = matched.slice(0, this._limit);
    return new MockQuerySnapshot(matched);
  }
}

class MockFirestore {
  public store = new Map<string, any>();
  collection(name: string): any { return new MockCollectionReference(this, name); }
}

function createSampleManifest(meetingId: string) {
  return {
    manifestId: computeZoomProvenanceManifestId(meetingId),
    externalMeetingId: meetingId,
    rawArtifacts: [
      {
        artifactId: `art_${meetingId}`,
        type: "recording",
        uri: `https://zoom.us/rec/play/${meetingId}.m4a`,
        sizeBytes: 1048576,
        mimeType: "audio/mp4"
      }
    ]
  };
}

async function runZoomImportAuthorizationTests() {
  console.log("================================================================");
  console.log("RUNNING: Production Zoom Import Authorization Regression Suite");
  console.log("================================================================\n");

  const db = new MockFirestore();

  // Populate Mock Data
  // 1. Organizations
  db.store.set("organizations/org_alpha", {
    id: "org_alpha",
    name: "Alpha Corp",
    ownerId: "user_owner_a",
    status: "active"
  });
  db.store.set("organizations/org_beta", {
    id: "org_beta",
    name: "Beta Industries",
    ownerId: "user_owner_b",
    status: "active"
  });
  db.store.set("organizations/org_mfa_enforced", {
    id: "org_mfa_enforced",
    name: "MFA Enforced Org",
    ownerId: "user_owner_mfa",
    status: "active",
    securitySettings: {
      mfaRequirement: "MFA_ENFORCED_ALL"
    }
  });

  // 2. Organization Members
  db.store.set("orgMembers/mem_alice", {
    id: "mem_alice",
    orgId: "org_alpha",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_bob", {
    id: "mem_bob",
    orgId: "org_beta",
    userId: "user_bob",
    email: "bob@beta.com",
    role: "member",
    status: "active"
  });
  // Charlie is a member of both organizations
  db.store.set("orgMembers/mem_charlie_alpha", {
    id: "mem_charlie_alpha",
    orgId: "org_alpha",
    userId: "user_charlie",
    email: "charlie@multiorg.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_charlie_beta", {
    id: "mem_charlie_beta",
    orgId: "org_beta",
    userId: "user_charlie",
    email: "charlie@multiorg.com",
    role: "member",
    status: "active"
  });
  // Alice is also a member in org_mfa_enforced, but lacks MFA
  db.store.set("orgMembers/mem_alice_mfa", {
    id: "mem_alice_mfa",
    orgId: "org_mfa_enforced",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "member",
    status: "active"
  });

  // 3. Projects
  db.store.set("projects/proj_alpha_main", {
    id: "proj_alpha_main",
    name: "Alpha Main Project",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_alpha_viewer", {
    id: "proj_alpha_viewer",
    name: "Alpha Read-Only Project",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_beta_main", {
    id: "proj_beta_main",
    name: "Beta Main Project",
    organizationId: "org_beta",
    userId: "user_owner_b"
  });
  db.store.set("projects/proj_personal_alice", {
    id: "proj_personal_alice",
    name: "Alice Personal Project",
    organizationId: null,
    userId: "user_alice"
  });
  db.store.set("projects/proj_mfa_enforced", {
    id: "proj_mfa_enforced",
    name: "MFA Enforced Project",
    organizationId: "org_mfa_enforced",
    userId: "user_owner_mfa"
  });

  // 4. Project Members
  db.store.set("projectMembers/pm_alice_alpha", {
    id: "pm_alice_alpha",
    projectId: "proj_alpha_main",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/pm_alice_viewer", {
    id: "pm_alice_viewer",
    projectId: "proj_alpha_viewer",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "viewer",
    status: "active"
  });
  db.store.set("projectMembers/pm_bob_beta", {
    id: "pm_bob_beta",
    projectId: "proj_beta_main",
    userId: "user_bob",
    email: "bob@beta.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/pm_charlie_beta", {
    id: "pm_charlie_beta",
    projectId: "proj_beta_main",
    userId: "user_charlie",
    email: "charlie@multiorg.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/pm_alice_mfa_proj", {
    id: "pm_alice_mfa_proj",
    projectId: "proj_mfa_enforced",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "editor",
    status: "active"
  });

  // 5. Pre-populate Meeting Provenance Manifests for test meeting IDs
  const knownMeetingIds = [
    "987654321",
    "123456789",
    "meeting_unassociated_1",
    "meeting_org_only_1",
    "meeting_proj_only_1",
    "mfa_meeting_org",
    "mfa_meeting_proj",
    "spoof_meeting_1"
  ];
  for (const mid of knownMeetingIds) {
    const manId = computeZoomProvenanceManifestId(mid);
    db.store.set(`meetingProvenanceManifests/${manId}`, createSampleManifest(mid));
  }

  // Token User Mapping for Authentication
  const tokenUserMap: Record<string, any> = {
    token_alice: {
      uid: "user_alice",
      email: "alice@alpha.com",
      role: "user"
    },
    token_bob: {
      uid: "user_bob",
      email: "bob@beta.com",
      role: "user"
    },
    token_charlie: {
      uid: "user_charlie",
      email: "charlie@multiorg.com",
      role: "user"
    }
  };

  // Wire Firebase Admin Auth to in-memory test token claims for the REAL requireAuth middleware
  Object.defineProperty(admin, "auth", {
    value: () => ({
      verifyIdToken: async (token: string) => {
        if (!token || token === "tok_invalid_token_999" || !tokenUserMap[token]) {
          const err: any = new Error("Invalid or revoked authentication token.");
          err.code = "auth/invalid-token";
          throw err;
        }
        return {
          ...tokenUserMap[token],
          auth_time: Math.floor(Date.now() / 1000)
        };
      }
    }),
    configurable: true,
    writable: true
  });

  // Spy / mock for the external importZoomRecording service to verify exact parameter forwarding
  let lastImportParams: any = null;
  const mockImportFn = async (_db: any, params: any, _options?: any) => {
    lastImportParams = params;
    return {
      success: true,
      status: "completed",
      jobId: "zoom_job_test_123",
      recordingId: "rec_mock_123",
      externalMeetingId: params.externalMeetingId,
      organizationId: params.organizationId,
      projectId: params.projectId,
      userId: params.userId
    };
  };

  // Construct Express server with REAL production route handler and REAL requireAuth middleware
  const app = express();
  app.use(express.json());

  // Instantiate the EXACT production handler from lib/zoomImportRoutes.ts
  const zoomImportHandler = createZoomImportHandler({
    db,
    getStorageBucket: () => ({}),
    importRecording: mockImportFn
  });

  // Wire with REAL requireAuth middleware
  app.post("/api/integrations/zoom/import-recording", requireAuth, zoomImportHandler);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function postImport(body: any, token?: string, rawAuthHeader?: string) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (rawAuthHeader !== undefined) {
      headers["Authorization"] = rawAuthHeader;
    } else if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const resp = await fetch(`${baseUrl}/api/integrations/zoom/import-recording`, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  }

  try {
    // =========================================================================
    // SUITE A: Authentication & Unauthorized Organization
    // =========================================================================
    console.log("--- Suite A: Authentication & Unauthorized Organization ---");

    // A.1: Unauthorized organization (Alice attempting to import into Beta)
    const a1 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "org_beta"
    }, "token_alice");
    assert(a1.status === 403, "A.1", "Alice rejected with 403 when importing into unauthorized org_beta");
    assert(a1.data.message === "You do not have access to this organization's integrations.", "A.1b", "Correct forbidden error message");

    // A.2: Unauthenticated request (omitted Authorization header) via REAL requireAuth
    const a2 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "org_alpha"
    });
    assert(a2.status === 401, "A.2", "Unauthenticated request rejected with 401 Unauthorized via requireAuth");
    assert(a2.data.error === "Unauthorized", "A.2b", "requireAuth returned 401 Unauthorized error");

    // A.3: Invalid / expired token rejected by REAL requireAuth
    const a3 = await postImport({
      externalMeetingId: "987654321"
    }, "tok_invalid_token_999");
    assert(a3.status === 401, "A.3", "Invalid token rejected with 401 Unauthorized by verifyIdToken in requireAuth");

    // A.4: Malformed Authorization header rejected by REAL requireAuth
    const a4 = await postImport(
      { externalMeetingId: "987654321" },
      undefined,
      "Basic invalid_credentials_format"
    );
    assert(a4.status === 401, "A.4", "Malformed Authorization header (non-Bearer) rejected with 401");

    // A.5: Defense-in-depth: direct handler invocation without req.user
    let directStatus: number = 0;
    let directBody: any = null;
    const mockRes: any = {
      status: (s: number) => { directStatus = s; return mockRes; },
      json: (b: any) => { directBody = b; return mockRes; }
    };
    await zoomImportHandler({ body: { externalMeetingId: "987654321" } } as any, mockRes, () => {});
    assert(directStatus === 401, "A.5", "Direct handler invocation without req.user rejects with 401 (defense-in-depth)");
    assert(directBody.message === "Authentication required", "A.5b", "Direct handler returns authentication required message");

    // =========================================================================
    // SUITE B: Unauthorized Project
    // =========================================================================
    console.log("\n--- Suite B: Unauthorized Project ---");

    const b1 = await postImport({
      externalMeetingId: "987654321",
      projectId: "proj_beta_main" // Alice is not a member of proj_beta_main
    }, "token_alice");
    assert(b1.status === 403, "B.1", "Alice rejected with 403 when importing into non-member project proj_beta_main");

    const b2 = await postImport({
      externalMeetingId: "987654321",
      projectId: "proj_alpha_viewer" // Alice is a viewer on proj_alpha_viewer, cannot EDIT_CONTENT
    }, "token_alice");
    assert(b2.status === 403, "B.2", "Alice rejected with 403 when importing into read-only viewer project");
    assert(b2.data.message === "You do not have permission to import recordings into this project.", "B.2b", "Correct permission message");

    const b3 = await postImport({
      externalMeetingId: "987654321",
      projectId: "proj_does_not_exist"
    }, "token_alice");
    assert(b3.status === 404, "B.3", "Non-existent project rejected with 404 Not Found");

    // =========================================================================
    // SUITE C: Organization and Project Mismatch
    // =========================================================================
    console.log("\n--- Suite C: Organization and Project Mismatch ---");

    // Charlie has access to org_alpha AND proj_beta_main (which belongs to org_beta)
    const c1 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "org_alpha",
      projectId: "proj_beta_main"
    }, "token_charlie");
    assert(c1.status === 403, "C.1", "Mismatched org_alpha and proj_beta_main rejected with 403");
    assert(c1.data.message === "Specified project does not belong to the specified organization.", "C.1b", "Correct mismatch error message");

    // Alice supplies organizationId: org_alpha with personal project (no org)
    const c2 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "org_alpha",
      projectId: "proj_personal_alice"
    }, "token_alice");
    assert(c2.status === 403, "C.2", "Personal project without org rejected when paired with org_alpha");

    // =========================================================================
    // SUITE D: Authorized Organization and Project
    // =========================================================================
    console.log("\n--- Suite D: Authorized Organization and Project ---");

    const d1 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "org_alpha",
      projectId: "proj_alpha_main"
    }, "token_alice");
    assert(d1.status === 200, "D.1", "Alice successfully imports into authorized org_alpha and proj_alpha_main");
    assert(d1.data.organizationId === "org_alpha", "D.1b", "Response carries clean organizationId");
    assert(d1.data.projectId === "proj_alpha_main", "D.1c", "Response carries clean projectId");
    assert(d1.data.userId === "user_alice", "D.1d", "Response carries verified userId");

    const d2 = await postImport({
      externalMeetingId: "123456789",
      organizationId: "org_beta",
      projectId: "proj_beta_main"
    }, "token_bob");
    assert(d2.status === 200, "D.2", "Bob successfully imports into authorized org_beta and proj_beta_main");

    // =========================================================================
    // SUITE E: Malformed Identifiers
    // =========================================================================
    console.log("\n--- Suite E: Malformed Identifiers ---");

    const e1 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "../bad_path_traversal"
    }, "token_alice");
    assert(e1.status === 400, "E.1", "Path traversal organizationId rejected with 400 Bad Request");
    assert(e1.data.message === "Invalid organization ID format.", "E.1b", "Correct organization format error");

    const e2 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "org with spaces"
    }, "token_alice");
    assert(e2.status === 400, "E.2", "OrganizationId with whitespace rejected with 400 Bad Request");

    const e3 = await postImport({
      externalMeetingId: "987654321",
      organizationId: 12345
    }, "token_alice");
    assert(e3.status === 400, "E.3", "Non-string organizationId rejected with 400 Bad Request");

    const e4 = await postImport({
      externalMeetingId: "987654321",
      projectId: "proj/traversal"
    }, "token_alice");
    assert(e4.status === 400, "E.4", "Path traversal projectId rejected with 400 Bad Request");
    assert(e4.data.message === "Invalid project ID format.", "E.4b", "Correct project format error");

    const e5 = await postImport({
      externalMeetingId: "987654321",
      projectId: "proj with spaces"
    }, "token_alice");
    assert(e5.status === 400, "E.5", "ProjectId with whitespace rejected with 400 Bad Request");

    const e6 = await postImport({
      externalMeetingId: 12345
    }, "token_alice");
    assert(e6.status === 400, "E.6", "Non-string externalMeetingId rejected with 400 Bad Request");

    const e7 = await postImport({
      externalMeetingId: ""
    }, "token_alice");
    assert(e7.status === 400, "E.7", "Empty externalMeetingId rejected with 400 Bad Request");

    const e8 = await postImport({
      externalMeetingId: "987654321",
      organizationId: "a".repeat(129)
    }, "token_alice");
    assert(e8.status === 400, "E.8", "Oversized organizationId (> 128 chars) rejected with 400 Bad Request");

    const e9 = await postImport({
      externalMeetingId: "987654321",
      projectId: "p".repeat(129)
    }, "token_alice");
    assert(e9.status === 400, "E.9", "Oversized projectId (> 128 chars) rejected with 400 Bad Request");

    // =========================================================================
    // SUITE F: Missing Optional Identifiers & Supported Modes
    // =========================================================================
    console.log("\n--- Suite F: Missing Optional Identifiers & Supported Modes ---");

    // F.1: Both omitted (personal unassociated import)
    const f1 = await postImport({
      externalMeetingId: "meeting_unassociated_1"
    }, "token_alice");
    assert(f1.status === 200, "F.1", "Personal import with omitted org and project allowed (HTTP 200)");
    assert(f1.data.organizationId === null, "F.1b", "organizationId persisted as null");
    assert(f1.data.projectId === null, "F.1c", "projectId persisted as null");

    // F.2: organizationId supplied, projectId omitted
    const f2 = await postImport({
      externalMeetingId: "meeting_org_only_1",
      organizationId: "org_alpha"
    }, "token_alice");
    assert(f2.status === 200, "F.2", "Org-only import allowed when user has access to org (HTTP 200)");
    assert(f2.data.organizationId === "org_alpha", "F.2b", "organizationId persisted correctly");
    assert(f2.data.projectId === null, "F.2c", "projectId remains null");

    // F.3: projectId supplied, organizationId omitted
    const f3 = await postImport({
      externalMeetingId: "meeting_proj_only_1",
      projectId: "proj_alpha_main"
    }, "token_alice");
    assert(f3.status === 200, "F.3", "Project-only import allowed when user has edit access to project (HTTP 200)");
    assert(f3.data.organizationId === null, "F.3b", "organizationId remains null");
    assert(f3.data.projectId === "proj_alpha_main", "F.3c", "projectId persisted correctly");

    // =========================================================================
    // SUITE G: Multi-Factor Authentication (MFA) Enforced
    // =========================================================================
    console.log("\n--- Suite G: Multi-Factor Authentication (MFA) Enforced ---");

    // G.1: Organization requires MFA, user session lacks MFA verification
    const g1 = await postImport({
      externalMeetingId: "mfa_meeting_org",
      organizationId: "org_mfa_enforced"
    }, "token_alice");
    assert(g1.status === 403, "G.1", "Organization with enforced MFA rejects non-MFA session with 403");
    assert(g1.data.code === "MFA_ENROLLMENT_REQUIRED" || g1.data.code === "MFA_REQUIRED", "G.1b", "Returns MFA error code");
    assert(g1.data.mfaRequirement === "MFA_ENFORCED_ALL", "G.1c", "Returns MFA requirement policy");

    // G.2: Project requires MFA, user session lacks MFA verification
    const g2 = await postImport({
      externalMeetingId: "mfa_meeting_proj",
      projectId: "proj_mfa_enforced"
    }, "token_alice");
    assert(g2.status === 403, "G.2", "Project with enforced MFA rejects non-MFA session with 403");
    assert(g2.data.code === "MFA_ENROLLMENT_REQUIRED" || g2.data.code === "MFA_REQUIRED", "G.2b", "Returns MFA error code for project");

    // =========================================================================
    // SUITE H: Identity Spoofing Protection & Parameter Forwarding Integrity
    // =========================================================================
    console.log("\n--- Suite H: Identity Spoofing Protection & Parameter Forwarding Integrity ---");

    // H.1: Attacker attempts to spoof userId by passing it in request body
    lastImportParams = null;
    const h1 = await postImport({
      externalMeetingId: "spoof_meeting_1",
      organizationId: "org_alpha",
      projectId: "proj_alpha_main",
      userId: "victim_user_attacker_target" // Malicious spoof attempt
    }, "token_alice");
    assert(h1.status === 200, "H.1", "Request completes and returns 200");
    assert(lastImportParams !== null, "H.1b", "importZoomRecording service was invoked");
    assert(lastImportParams.userId === "user_alice", "H.1c", "Production handler forwarded caller's authenticated UID (user_alice)");
    assert(lastImportParams.userId !== "victim_user_attacker_target", "H.1d", "Production handler completely ignored spoofed body.userId");
    assert(lastImportParams.organizationId === "org_alpha", "H.1e", "Production handler forwarded validated organizationId");
    assert(lastImportParams.projectId === "proj_alpha_main", "H.1f", "Production handler forwarded validated projectId");
    assert(lastImportParams.externalMeetingId === "spoof_meeting_1", "H.1g", "Production handler forwarded externalMeetingId");

    // H.2: Request for meeting with neither explicit files nor provenance manifest returns 404
    const h2 = await postImport({
      externalMeetingId: "unheard_of_nonexistent_meeting_9999",
      organizationId: "org_alpha"
    }, "token_alice");
    assert(h2.status === 404, "H.2", "Meeting with no eligible recording files returns 404 Not Found");
    assert(h2.data.message === "No eligible recording files found for this meeting instance.", "H.2b", "Correct 404 error message");

  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log("\n================================================================");
  console.log(`TEST RESULTS: ${passedCount} PASSED, ${failedCount} FAILED (TOTAL: ${passedCount + failedCount})`);
  console.log("================================================================\n");

  if (failedCount > 0) {
    throw new Error(`${failedCount} regression tests failed.`);
  }
}

runZoomImportAuthorizationTests().catch((err) => {
  console.error("FATAL ERROR IN TEST SUITE:", err);
  process.exit(1);
});
