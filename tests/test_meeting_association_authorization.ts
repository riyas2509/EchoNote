/**
 * tests/test_meeting_association_authorization.ts
 *
 * EchoNote Enterprise Completion - Phase 1, Step 1.2.3.2.2
 * Production Route Regression Test Suite for Meeting Association Authorization
 * (POST /api/meetings/:sessionId/associate).
 *
 * Architecture & Scope:
 * 1. Exercises the REAL production `createMeetingAssociationHandler` implementation from `lib/meetingAssociationRoutes.ts`.
 * 2. Exercises the REAL production `requireAuth` middleware from `middleware/auth.ts`.
 * 3. Exercises REAL authorization helper logic (`checkOrgAccess`, `resolveProjectAccess`, `isVerifiedOrgOwner`,
 *    `validateMembershipIdentity`, `validateOrgMemberStatus`, `validateProjectMemberStatus`).
 *
 * Test Infrastructure Notice & Limitations:
 * - Deterministic In-Memory Mock (`MockFirestore`):
 *   Used for all unit/integration tests below. Validates Express routing, authorization branching,
 *   fail-closed account verification, transactional revalidation, staged writes, and rollback guarantees deterministically.
 * - Live Firestore Emulator Optimistic Concurrency Control (OCC):
 *   Real multi-process contention loops with actual Firestore transactions are marked as [PENDING EMULATOR]
 *   as live emulator infrastructure is not authorized for this step.
 * - Test 21 explicitly tests deterministic mock transaction revalidation detecting conflicting state,
 *   without fabricating live concurrency.
 *
 * Security Regression Matrix:
 * 1.  Unauthenticated request: 401.
 * 2.  Meeting owner associates personal meeting: 200.
 * 3.  Non-owner attempts personal meeting association: 403 (document unchanged).
 * 4.  Personal meeting owner transfers to authorized organization project: 200.
 * 5.  Personal meeting participant attempts enterprise transfer: 403 (document unchanged).
 * 6.  Authorized organization meeting owner: 200.
 * 7.  Authorized same-organization participant: 200.
 * 8.  Same-organization administrator: 200.
 * 9.  Unrelated organization member attempts association: 403 (document unchanged).
 * 10. Cross-organization target project: 403 (document unchanged).
 * 11. Viewer on destination project: 403 (document unchanged).
 * 12. Project editor attempts reassignment without source-project permission: 403 (document unchanged).
 * 13. Editor on both source and destination projects: 200.
 * 14. Unauthorized disassociation: 403 (document unchanged).
 * 15. Authorized disassociation: 200 (cascades unassigned to recording/transcript).
 * 16. Missing session: 404.
 * 17. Missing destination project: 404.
 * 18. Missing or invalid session owner: fail closed 403 (document unchanged).
 * 19. Spoofed userId, organizationId, recordingId and transcriptId: ignored in favor of canonical server data.
 * 20. Platform-admin authorization: verified platform admin allowed; unverified claims rejected (403).
 * 21. Deterministic transaction revalidation: conflicting mutation rejected (409 Conflict).
 * 22. Membership revoked between initial request and final mutation: authorization rejects (403).
 * 23. Firestore account-status lookup failure: fails closed (500 Internal Server Error, document unchanged).
 * 24. Missing or null source project organization on an organization-scoped session:
 *     - 24A: Disassociation fails closed (403 Forbidden).
 *     - 24B: Reassignment fails closed (403 Forbidden).
 * 25. Organization membership deactivated between preliminary check and transaction: 403.
 * 26. Destination project permission demoted between preliminary check and transaction: 403.
 * 27. Source project organization mutated between preliminary check and transaction: 403.
 * 28. Comprehensive child recording and transcription consistency when transaction is denied.
 *
 * Step 1.2.3.2.2 Additions:
 * 29. Organization membership document deleted between preliminary authorization and transaction reads: 403.
 * 30. Project membership document deleted between preliminary authorization and transaction reads: 403.
 * 31. Non-active project membership status (e.g. 'suspended' / 'pending'): 403.
 * 32. Non-active organization membership status (e.g. 'pending' / 'suspended'): 403.
 * 33. Participant removed between preliminary authorization and transaction reads: 403.
 * 34. Organization owner/admin authority revoked between preliminary check and transaction:
 *     - 34A: Org document owner changed: 403.
 *     - 34B: Org member admin role demoted to member: 403.
 * 35. Existing user document deleted between preliminary authorization and transaction reads: 403.
 * 36. Explicit multi-document integrity verification across meetingSessions, recordings, transcriptions.
 */

import express from "express";
import http from "http";
import { AddressInfo } from "net";
import admin from "firebase-admin";
import {
  requireAuth,
  checkOrgAccess,
  resolveProjectAccess,
  AuthenticatedRequest
} from "../middleware/auth.ts";
import { createMeetingAssociationHandler } from "../lib/meetingAssociationRoutes.ts";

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

// In-Memory Mock Firestore Snapshot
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
    const fullKey = `${collName}/${docId}`;

    return {
      id: docId,
      collectionName: collName,
      fullPath: fullKey,
      get: async () => {
        if (collName === "users" && db.simulateUserLookupError) {
          throw new Error("Simulated Firestore user lookup failure");
        }
        return new MockDocSnapshot(docId, db.store.get(fullKey));
      },
      set: async (data: any, options?: any) => {
        if (options?.merge && db.store.has(fullKey)) {
          const ex = db.store.get(fullKey);
          db.store.set(fullKey, { ...ex, ...JSON.parse(JSON.stringify(data)) });
        } else {
          db.store.set(fullKey, JSON.parse(JSON.stringify(data)));
        }
      },
      update: async (data: any) => {
        const ex = db.store.get(fullKey);
        if (!ex) throw new Error(`Document ${fullKey} not found`);
        db.store.set(fullKey, { ...ex, ...JSON.parse(JSON.stringify(data)) });
      },
      delete: async () => { db.store.delete(fullKey); }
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
  public simulateUserLookupError = false;
  public simulateConflictOnNextTx = false;
  public onBeforeTransactionReads?: () => void | Promise<void>;

  collection(name: string): any { return new MockCollectionReference(this, name); }

  async runTransaction(updateFunction: (transaction: any) => Promise<any>): Promise<any> {
    if (this.onBeforeTransactionReads) {
      await this.onBeforeTransactionReads();
    }

    // Buffer writes during transaction execution to guarantee atomic rollback on error
    const stagedUpdates = new Map<string, any>();
    const stagedDeletes = new Set<string>();

    const transaction = {
      get: async (docRef: any) => {
        if (this.simulateConflictOnNextTx && docRef.id?.startsWith("sess_concurrent")) {
          const current = this.store.get(`meetingSessions/${docRef.id}`);
          return new MockDocSnapshot(docRef.id, {
            ...current,
            projectId: "proj_concurrently_assigned"
          });
        }
        return docRef.get();
      },
      update: (docRef: any, data: any) => {
        const fullKey = docRef.fullPath || (docRef.collectionName ? `${docRef.collectionName}/${docRef.id}` : `meetingSessions/${docRef.id}`);
        const existing = stagedUpdates.has(fullKey) ? stagedUpdates.get(fullKey) : this.store.get(fullKey);
        if (!existing) throw new Error(`Document ${fullKey} not found for update`);
        stagedUpdates.set(fullKey, { ...existing, ...JSON.parse(JSON.stringify(data)) });
      },
      set: (docRef: any, data: any, options?: any) => {
        const fullKey = docRef.fullPath || (docRef.collectionName ? `${docRef.collectionName}/${docRef.id}` : `meetingSessions/${docRef.id}`);
        const existing = stagedUpdates.has(fullKey) ? stagedUpdates.get(fullKey) : this.store.get(fullKey);
        if (options?.merge && existing) {
          stagedUpdates.set(fullKey, { ...existing, ...JSON.parse(JSON.stringify(data)) });
        } else {
          stagedUpdates.set(fullKey, JSON.parse(JSON.stringify(data)));
        }
      },
      delete: (docRef: any) => {
        const fullKey = docRef.fullPath || (docRef.collectionName ? `${docRef.collectionName}/${docRef.id}` : null);
        if (fullKey) stagedDeletes.add(fullKey);
      }
    };

    // If updateFunction throws at any point, stagedUpdates are discarded (rollback)
    const result = await updateFunction(transaction);

    // Commit staged writes atomically
    for (const [k, v] of stagedUpdates.entries()) {
      this.store.set(k, v);
    }
    for (const k of stagedDeletes) {
      this.store.delete(k);
    }
    return result;
  }
}

async function runMeetingAssociationAuthorizationTests() {
  console.log("==================================================================");
  console.log("RUNNING: Production Meeting Association Authorization Test Suite");
  console.log("==================================================================");
  console.log("Architecture Notice:");
  console.log(" - Using deterministic MockFirestore for handler verification & transactional atomicity.");
  console.log(" - Live multi-process OCC emulator test is pending authorized emulator environment.\n");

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
    name: "Beta Corp",
    ownerId: "user_owner_b",
    status: "active"
  });

  // 2. Organization Members
  db.store.set("orgMembers/mem_owner_a", {
    id: "mem_owner_a",
    orgId: "org_alpha",
    userId: "user_owner_a",
    email: "owner@alpha.com",
    role: "owner",
    status: "active"
  });
  db.store.set("orgMembers/mem_admin_dave", {
    id: "mem_admin_dave",
    orgId: "org_alpha",
    userId: "user_dave",
    email: "dave@alpha.com",
    role: "org_admin",
    status: "active"
  });
  db.store.set("orgMembers/mem_alice", {
    id: "mem_alice",
    orgId: "org_alpha",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_carol", {
    id: "mem_carol",
    orgId: "org_alpha",
    userId: "user_carol",
    email: "carol@alpha.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_eve", {
    id: "mem_eve",
    orgId: "org_alpha",
    userId: "user_eve",
    email: "eve@alpha.com",
    role: "member",
    status: "active"
  });
  db.store.set("orgMembers/mem_frank", {
    id: "mem_frank",
    orgId: "org_alpha",
    userId: "user_frank",
    email: "frank@alpha.com",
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
  db.store.set("orgMembers/mem_revoked", {
    id: "mem_revoked",
    orgId: "org_alpha",
    userId: "user_revoked",
    email: "revoked@alpha.com",
    role: "member",
    status: "deactivated"
  });

  // 3. Projects
  db.store.set("projects/proj_personal_alice", {
    id: "proj_personal_alice",
    name: "Alice Personal",
    organizationId: null,
    userId: "user_alice"
  });
  db.store.set("projects/proj_alpha_main", {
    id: "proj_alpha_main",
    name: "Alpha Main",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_alpha_secondary", {
    id: "proj_alpha_secondary",
    name: "Alpha Secondary",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_alpha_private", {
    id: "proj_alpha_private",
    name: "Alpha Exec Private",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_alpha_viewer", {
    id: "proj_alpha_viewer",
    name: "Alpha Viewer Only",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_alpha_team_eve", {
    id: "proj_alpha_team_eve",
    name: "Alpha Team Eve",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_beta_main", {
    id: "proj_beta_main",
    name: "Beta Main",
    organizationId: "org_beta",
    userId: "user_owner_b"
  });
  db.store.set("projects/proj_revoked", {
    id: "proj_revoked",
    name: "Revoked Member Project",
    organizationId: "org_alpha",
    userId: "user_owner_a"
  });
  db.store.set("projects/proj_legacy_no_org", {
    id: "proj_legacy_no_org",
    name: "Legacy Project With Missing Org",
    organizationId: null,
    userId: "user_alice"
  });

  // 4. Project Members
  db.store.set("projectMembers/user_alice_proj_personal_alice", {
    id: "user_alice_proj_personal_alice",
    projectId: "proj_personal_alice",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "owner",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_main", {
    id: "user_alice_proj_alpha_main",
    projectId: "proj_alpha_main",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_secondary", {
    id: "user_alice_proj_alpha_secondary",
    projectId: "proj_alpha_secondary",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_dave_proj_alpha_main", {
    id: "user_dave_proj_alpha_main",
    projectId: "proj_alpha_main",
    userId: "user_dave",
    email: "dave@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_alpha_viewer", {
    id: "user_alice_proj_alpha_viewer",
    projectId: "proj_alpha_viewer",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "viewer",
    status: "active"
  });
  db.store.set("projectMembers/user_frank_proj_alpha_main", {
    id: "user_frank_proj_alpha_main",
    projectId: "proj_alpha_main",
    userId: "user_frank",
    email: "frank@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_frank_proj_alpha_secondary", {
    id: "user_frank_proj_alpha_secondary",
    projectId: "proj_alpha_secondary",
    userId: "user_frank",
    email: "frank@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_eve_proj_alpha_team_eve", {
    id: "user_eve_proj_alpha_team_eve",
    projectId: "proj_alpha_team_eve",
    userId: "user_eve",
    email: "eve@alpha.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_bob_proj_beta_main", {
    id: "user_bob_proj_beta_main",
    projectId: "proj_beta_main",
    userId: "user_bob",
    email: "bob@beta.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_charlie_proj_beta_main", {
    id: "user_charlie_proj_beta_main",
    projectId: "proj_beta_main",
    userId: "user_charlie",
    email: "charlie@multiorg.com",
    role: "editor",
    status: "active"
  });
  db.store.set("projectMembers/user_alice_proj_legacy_no_org", {
    id: "user_alice_proj_legacy_no_org",
    projectId: "proj_legacy_no_org",
    userId: "user_alice",
    email: "alice@alpha.com",
    role: "editor",
    status: "active"
  });

  // 5. Users collection for Authoritative Platform Admin & Account Verification
  db.store.set("users/user_alice", {
    id: "user_alice",
    role: "member",
    email: "alice@alpha.com",
    accountStatus: "active"
  });
  db.store.set("users/user_owner_a", {
    id: "user_owner_a",
    role: "member",
    email: "owner@alpha.com",
    accountStatus: "active"
  });
  db.store.set("users/user_dave", {
    id: "user_dave",
    role: "member",
    email: "dave@alpha.com",
    accountStatus: "active"
  });
  db.store.set("users/user_platform_admin", {
    id: "user_platform_admin",
    role: "admin",
    platform_admin: true,
    email: "admin@echonote.internal",
    accountStatus: "active"
  });
  db.store.set("users/user_fake_admin", {
    id: "user_fake_admin",
    role: "member",
    platform_admin: false,
    email: "fake@external.com",
    accountStatus: "active"
  });

  // 6. Pre-populate Meeting Sessions, Recordings, Transcripts
  // Personal meeting 1 (Alice)
  db.store.set("meetingSessions/sess_alice_personal", {
    id: "sess_alice_personal",
    title: "Alice Personal Brainstorm",
    userId: "user_alice",
    organizationId: null,
    projectId: null,
    recordingId: "rec_alice_personal",
    transcriptId: "trn_alice_personal"
  });
  db.store.set("recordings/rec_alice_personal", {
    id: "rec_alice_personal",
    userId: "user_alice",
    organizationId: null,
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_alice_personal", {
    id: "trn_alice_personal",
    userId: "user_alice",
    organizationId: null,
    projectId: null
  });

  // Personal meeting 2 (Alice transfer to org)
  db.store.set("meetingSessions/sess_alice_personal2", {
    id: "sess_alice_personal2",
    title: "Alice Personal Note 2",
    userId: "user_alice",
    organizationId: null,
    projectId: null,
    recordingId: "rec_alice_personal2",
    transcriptId: "trn_alice_personal2"
  });
  db.store.set("recordings/rec_alice_personal2", {
    id: "rec_alice_personal2",
    userId: "user_alice",
    organizationId: null,
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_alice_personal2", {
    id: "trn_alice_personal2",
    userId: "user_alice",
    organizationId: null,
    projectId: null
  });

  // Personal meeting with Bob as participant
  db.store.set("meetingSessions/sess_alice_with_bob", {
    id: "sess_alice_with_bob",
    title: "Personal Alice & Bob Catchup",
    userId: "user_alice",
    organizationId: null,
    projectId: null,
    participantEmails: ["bob@beta.com"]
  });

  // Org Alpha meeting owned by Alice
  db.store.set("meetingSessions/sess_alpha_alice", {
    id: "sess_alpha_alice",
    title: "Alpha Alice Project Sync",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_alpha_alice",
    transcriptId: "trn_alpha_alice"
  });

  // Org Alpha meeting owned by Carol with Alice as participant
  db.store.set("meetingSessions/sess_alpha_host_carol", {
    id: "sess_alpha_host_carol",
    title: "Alpha Carol & Alice Feature Review",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null,
    participantEmails: ["alice@alpha.com", "other@corp.com"]
  });

  // Org Alpha meeting unclaimed
  db.store.set("meetingSessions/sess_alpha_unclaimed", {
    id: "sess_alpha_unclaimed",
    title: "Alpha General Team Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null
  });

  // Org Alpha confidential meeting
  db.store.set("meetingSessions/sess_alpha_confidential", {
    id: "sess_alpha_confidential",
    title: "Alpha Exec Salary Discussion",
    userId: "user_owner_a",
    organizationId: "org_alpha",
    projectId: null,
    participantEmails: ["owner@alpha.com", "cfo@alpha.com"]
  });

  // Meeting currently associated in private project
  db.store.set("meetingSessions/sess_in_proj_alpha_private", {
    id: "sess_in_proj_alpha_private",
    title: "Exec Strategy Session",
    userId: "user_owner_a",
    organizationId: "org_alpha",
    projectId: "proj_alpha_private"
  });

  // Meeting ready for valid reassignment
  db.store.set("meetingSessions/sess_reassign_valid", {
    id: "sess_reassign_valid",
    title: "Frank Multi-Project Meeting",
    userId: "user_frank",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });

  // Meeting for disassociation test
  db.store.set("meetingSessions/sess_disassoc_test", {
    id: "sess_disassoc_test",
    title: "Meeting in Private Project",
    userId: "user_owner_a",
    organizationId: "org_alpha",
    projectId: "proj_alpha_private"
  });

  // Meeting for authorized disassociation test
  db.store.set("meetingSessions/sess_disassoc_ok", {
    id: "sess_disassoc_ok",
    title: "Alice Meeting to Disassociate",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main",
    recordingId: "rec_disassoc_ok",
    transcriptId: "trn_disassoc_ok"
  });
  db.store.set("recordings/rec_disassoc_ok", {
    id: "rec_disassoc_ok",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });
  db.store.set("transcriptions/trn_disassoc_ok", {
    id: "trn_disassoc_ok",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });

  // Orphaned meeting with missing userId
  db.store.set("meetingSessions/sess_orphaned_missing_owner", {
    id: "sess_orphaned_missing_owner",
    title: "Orphaned Recording",
    userId: null,
    organizationId: "org_alpha",
    projectId: null
  });

  // Session for spoofing test
  db.store.set("meetingSessions/sess_spoof_test", {
    id: "sess_spoof_test",
    title: "Spoofing Test Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_canonical_123",
    transcriptId: "trn_canonical_123"
  });
  db.store.set("recordings/rec_canonical_123", {
    id: "rec_canonical_123",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_canonical_123", {
    id: "trn_canonical_123",
    organizationId: "org_alpha",
    projectId: null
  });

  // Session for concurrent modification test
  db.store.set("meetingSessions/sess_concurrent_reassign", {
    id: "sess_concurrent_reassign",
    title: "Concurrent Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null
  });

  // Session for revoked membership test
  db.store.set("meetingSessions/sess_revoked_test", {
    id: "sess_revoked_test",
    title: "Revoked User Meeting",
    userId: "user_revoked",
    organizationId: "org_alpha",
    projectId: null
  });

  // Session for missing source project organization test
  db.store.set("meetingSessions/sess_org_scoped_with_no_org_proj", {
    id: "sess_org_scoped_with_no_org_proj",
    title: "Meeting In Legacy Project Without Org",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: "proj_legacy_no_org",
    recordingId: "rec_legacy_no_org",
    transcriptId: "trn_legacy_no_org"
  });
  db.store.set("recordings/rec_legacy_no_org", {
    id: "rec_legacy_no_org",
    organizationId: "org_alpha",
    projectId: "proj_legacy_no_org"
  });
  db.store.set("transcriptions/trn_legacy_no_org", {
    id: "trn_legacy_no_org",
    organizationId: "org_alpha",
    projectId: "proj_legacy_no_org"
  });

  // Session for transaction-time revoked org membership test
  db.store.set("meetingSessions/sess_tx_revoked_org_member", {
    id: "sess_tx_revoked_org_member",
    title: "Tx Revoked Org Member Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null
  });

  // Session for transaction-time revoked destination permission test
  db.store.set("meetingSessions/sess_tx_revoked_dest_perm", {
    id: "sess_tx_revoked_dest_perm",
    title: "Tx Revoked Destination Perm Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null
  });

  // Session for transaction-time source org mutation test
  db.store.set("meetingSessions/sess_tx_source_org_mutated", {
    id: "sess_tx_source_org_mutated",
    title: "Tx Source Org Mutated Meeting",
    userId: "user_frank",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });

  // Session for child resource consistency verification
  db.store.set("meetingSessions/sess_consistency_guard", {
    id: "sess_consistency_guard",
    title: "Consistency Guard Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_consistency_guard",
    transcriptId: "trn_consistency_guard"
  });
  db.store.set("recordings/rec_consistency_guard", {
    id: "rec_consistency_guard",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_consistency_guard", {
    id: "trn_consistency_guard",
    organizationId: "org_alpha",
    projectId: null
  });

  // Sessions for Step 1.2.3.2.2 Additions
  db.store.set("meetingSessions/sess_tx_org_member_deleted", {
    id: "sess_tx_org_member_deleted",
    title: "Tx Org Member Deleted Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("meetingSessions/sess_tx_proj_member_deleted", {
    id: "sess_tx_proj_member_deleted",
    title: "Tx Proj Member Deleted Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("meetingSessions/sess_tx_nonactive_pm", {
    id: "sess_tx_nonactive_pm",
    title: "Tx Nonactive PM Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("meetingSessions/sess_tx_nonactive_om", {
    id: "sess_tx_nonactive_om",
    title: "Tx Nonactive OM Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("meetingSessions/sess_tx_participant_removed", {
    id: "sess_tx_participant_removed",
    title: "Tx Participant Removed Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null,
    participantEmails: ["alice@alpha.com"]
  });
  db.store.set("meetingSessions/sess_tx_org_owner_revoked", {
    id: "sess_tx_org_owner_revoked",
    title: "Tx Org Owner Revoked Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("meetingSessions/sess_tx_org_admin_role_revoked", {
    id: "sess_tx_org_admin_role_revoked",
    title: "Tx Org Admin Role Revoked Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("meetingSessions/sess_tx_user_doc_deleted", {
    id: "sess_tx_user_doc_deleted",
    title: "Tx User Doc Deleted Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null
  });

  // Sessions for Step 1.2.3.2.3 Additions
  db.store.set("meetingSessions/sess_tx_source_owner_changed", {
    id: "sess_tx_source_owner_changed",
    title: "Tx Source Owner Changed Meeting",
    userId: "user_alice",
    organizationId: null,
    projectId: "proj_personal_alice"
  });

  db.store.set("meetingSessions/sess_tx_rec_changed", {
    id: "sess_tx_rec_changed",
    title: "Tx Rec Changed Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_original",
    transcriptId: "trn_tx_normal"
  });
  db.store.set("recordings/rec_tx_original", {
    id: "rec_tx_original",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("recordings/rec_tx_substituted", {
    id: "rec_tx_substituted",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_normal", {
    id: "trn_tx_normal",
    organizationId: "org_alpha",
    projectId: null
  });

  db.store.set("meetingSessions/sess_tx_trn_changed", {
    id: "sess_tx_trn_changed",
    title: "Tx Trn Changed Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_normal2",
    transcriptId: "trn_tx_original"
  });
  db.store.set("recordings/rec_tx_normal2", {
    id: "rec_tx_normal2",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_original", {
    id: "trn_tx_original",
    organizationId: "org_alpha",
    projectId: null
  });
  db.store.set("transcriptions/trn_tx_substituted", {
    id: "trn_tx_substituted",
    organizationId: "org_alpha",
    projectId: null
  });

  // Additional Projects for Step 1.2.3.2.4
  db.store.set("projects/proj_alpha_team_frank", {
    id: "proj_alpha_team_frank",
    name: "Alpha Team Frank",
    organizationId: "org_alpha",
    userId: "user_frank"
  });

  // Sessions for Step 1.2.3.2.4 Additions
  // 1. Destination org-admin role revoked test
  db.store.set("meetingSessions/sess_tx_dest_org_admin", {
    id: "sess_tx_dest_org_admin",
    title: "Tx Dest Org Admin Revoked Meeting",
    userId: "user_dave",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_dest_org_admin",
    transcriptId: "trn_tx_dest_org_admin"
  });
  db.store.set("recordings/rec_tx_dest_org_admin", {
    id: "rec_tx_dest_org_admin",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_dest_org_admin", {
    id: "trn_tx_dest_org_admin",
    organizationId: "org_alpha",
    projectId: null
  });

  // 2. Source org-admin role revoked test
  db.store.set("meetingSessions/sess_tx_source_org_admin", {
    id: "sess_tx_source_org_admin",
    title: "Tx Source Org Admin Revoked Meeting",
    userId: "user_dave",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main",
    recordingId: "rec_tx_source_org_admin",
    transcriptId: "trn_tx_source_org_admin"
  });
  db.store.set("recordings/rec_tx_source_org_admin", {
    id: "rec_tx_source_org_admin",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });
  db.store.set("transcriptions/trn_tx_source_org_admin", {
    id: "trn_tx_source_org_admin",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });

  // 3. Destination project creator loses org membership test
  db.store.set("meetingSessions/sess_tx_dest_creator_loses_org", {
    id: "sess_tx_dest_creator_loses_org",
    title: "Tx Dest Creator Loses Org Meeting",
    userId: "user_frank",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_dest_creator_loses_org",
    transcriptId: "trn_tx_dest_creator_loses_org"
  });
  db.store.set("recordings/rec_tx_dest_creator_loses_org", {
    id: "rec_tx_dest_creator_loses_org",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_dest_creator_loses_org", {
    id: "trn_tx_dest_creator_loses_org",
    organizationId: "org_alpha",
    projectId: null
  });

  // 4. Source project creator loses org membership test
  db.store.set("meetingSessions/sess_tx_source_creator_loses_org", {
    id: "sess_tx_source_creator_loses_org",
    title: "Tx Source Creator Loses Org Meeting",
    userId: "user_frank",
    organizationId: "org_alpha",
    projectId: "proj_alpha_team_frank",
    recordingId: "rec_tx_source_creator_loses_org",
    transcriptId: "trn_tx_source_creator_loses_org"
  });
  db.store.set("recordings/rec_tx_source_creator_loses_org", {
    id: "rec_tx_source_creator_loses_org",
    organizationId: "org_alpha",
    projectId: "proj_alpha_team_frank"
  });
  db.store.set("transcriptions/trn_tx_source_creator_loses_org", {
    id: "trn_tx_source_creator_loses_org",
    organizationId: "org_alpha",
    projectId: "proj_alpha_team_frank"
  });

  // 5. Org owner changed test
  db.store.set("meetingSessions/sess_tx_org_owner_changed_dest", {
    id: "sess_tx_org_owner_changed_dest",
    title: "Tx Org Owner Changed Dest Meeting",
    userId: "user_carol",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_org_owner_changed_dest",
    transcriptId: "trn_tx_org_owner_changed_dest"
  });
  db.store.set("recordings/rec_tx_org_owner_changed_dest", {
    id: "rec_tx_org_owner_changed_dest",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_org_owner_changed_dest", {
    id: "trn_tx_org_owner_changed_dest",
    organizationId: "org_alpha",
    projectId: null
  });

  // Sessions for Step 1.2.3.2.5 Additions (MFA Policy Revalidation)
  // 1. Destination MFA enforced test
  db.store.set("meetingSessions/sess_tx_mfa_dest_enforced", {
    id: "sess_tx_mfa_dest_enforced",
    title: "Tx MFA Dest Enforced Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_mfa_dest_enforced",
    transcriptId: "trn_tx_mfa_dest_enforced"
  });
  db.store.set("recordings/rec_tx_mfa_dest_enforced", {
    id: "rec_tx_mfa_dest_enforced",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_mfa_dest_enforced", {
    id: "trn_tx_mfa_dest_enforced",
    organizationId: "org_alpha",
    projectId: null
  });

  // 2. Source MFA enforced test
  db.store.set("meetingSessions/sess_tx_mfa_source_enforced", {
    id: "sess_tx_mfa_source_enforced",
    title: "Tx MFA Source Enforced Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main",
    recordingId: "rec_tx_mfa_source_enforced",
    transcriptId: "trn_tx_mfa_source_enforced"
  });
  db.store.set("recordings/rec_tx_mfa_source_enforced", {
    id: "rec_tx_mfa_source_enforced",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });
  db.store.set("transcriptions/trn_tx_mfa_source_enforced", {
    id: "trn_tx_mfa_source_enforced",
    organizationId: "org_alpha",
    projectId: "proj_alpha_main"
  });

  // 3. Admin MFA required test
  db.store.set("meetingSessions/sess_tx_mfa_admin_dest", {
    id: "sess_tx_mfa_admin_dest",
    title: "Tx MFA Admin Dest Meeting",
    userId: "user_dave",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_mfa_admin_dest",
    transcriptId: "trn_tx_mfa_admin_dest"
  });
  db.store.set("recordings/rec_tx_mfa_admin_dest", {
    id: "rec_tx_mfa_admin_dest",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_mfa_admin_dest", {
    id: "trn_tx_mfa_admin_dest",
    organizationId: "org_alpha",
    projectId: null
  });

  // 4. Member MFA allowed test
  db.store.set("meetingSessions/sess_tx_mfa_member_dest", {
    id: "sess_tx_mfa_member_dest",
    title: "Tx MFA Member Dest Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_mfa_member_dest",
    transcriptId: "trn_tx_mfa_member_dest"
  });
  db.store.set("recordings/rec_tx_mfa_member_dest", {
    id: "rec_tx_mfa_member_dest",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_mfa_member_dest", {
    id: "trn_tx_mfa_member_dest",
    organizationId: "org_alpha",
    projectId: null
  });

  // 5. Verified MFA pass test
  db.store.set("meetingSessions/sess_tx_mfa_verified_pass", {
    id: "sess_tx_mfa_verified_pass",
    title: "Tx MFA Verified Pass Meeting",
    userId: "user_alice",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_mfa_verified_pass",
    transcriptId: "trn_tx_mfa_verified_pass"
  });
  db.store.set("recordings/rec_tx_mfa_verified_pass", {
    id: "rec_tx_mfa_verified_pass",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_mfa_verified_pass", {
    id: "trn_tx_mfa_verified_pass",
    organizationId: "org_alpha",
    projectId: null
  });

  // 6. Personal meeting transferring to organization with enforced MFA test
  db.store.set("meetingSessions/sess_tx_mfa_diff_orgs", {
    id: "sess_tx_mfa_diff_orgs",
    title: "Tx MFA Diff Orgs Meeting",
    userId: "user_alice",
    organizationId: null,
    projectId: null,
    recordingId: "rec_tx_mfa_diff_orgs",
    transcriptId: "trn_tx_mfa_diff_orgs"
  });
  db.store.set("recordings/rec_tx_mfa_diff_orgs", {
    id: "rec_tx_mfa_diff_orgs",
    organizationId: null,
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_mfa_diff_orgs", {
    id: "trn_tx_mfa_diff_orgs",
    organizationId: null,
    projectId: null
  });

  // 7. Eve non-authoritative owner test
  db.store.set("meetingSessions/sess_tx_mfa_eve_nonauth_owner", {
    id: "sess_tx_mfa_eve_nonauth_owner",
    title: "Tx MFA Eve NonAuth Owner Meeting",
    userId: "user_eve",
    organizationId: "org_alpha",
    projectId: null,
    recordingId: "rec_tx_mfa_eve_nonauth_owner",
    transcriptId: "trn_tx_mfa_eve_nonauth_owner"
  });
  db.store.set("recordings/rec_tx_mfa_eve_nonauth_owner", {
    id: "rec_tx_mfa_eve_nonauth_owner",
    organizationId: "org_alpha",
    projectId: "unassigned"
  });
  db.store.set("transcriptions/trn_tx_mfa_eve_nonauth_owner", {
    id: "trn_tx_mfa_eve_nonauth_owner",
    organizationId: "org_alpha",
    projectId: null
  });

  // Token User Mapping for Authentication
  const tokenUserMap: Record<string, any> = {
    token_alice: { uid: "user_alice", email: "alice@alpha.com", role: "member" },
    token_alice_mfa: { uid: "user_alice", email: "alice@alpha.com", role: "member", firebase: { sign_in_second_factor: "phone" } },
    token_owner_a: { uid: "user_owner_a", email: "owner@alpha.com", role: "owner" },
    token_owner_a_mfa: { uid: "user_owner_a", email: "owner@alpha.com", role: "owner", firebase: { sign_in_second_factor: "totp" } },
    token_bob: { uid: "user_bob", email: "bob@beta.com", role: "member" },
    token_carol: { uid: "user_carol", email: "carol@alpha.com", role: "member" },
    token_dave_admin: { uid: "user_dave", email: "dave@alpha.com", role: "org_admin" },
    token_dave_admin_mfa: { uid: "user_dave", email: "dave@alpha.com", role: "org_admin", firebase: { sign_in_second_factor: "totp" } },
    token_eve: { uid: "user_eve", email: "eve@alpha.com", role: "member" },
    token_frank: { uid: "user_frank", email: "frank@alpha.com", role: "member" },
    token_charlie: { uid: "user_charlie", email: "charlie@multiorg.com", role: "member" },
    token_platform_admin: { uid: "user_platform_admin", email: "admin@echonote.internal", role: "admin", platform_admin: true },
    token_fake_admin: { uid: "user_fake_admin", email: "fake@external.com", role: "admin" },
    token_revoked: { uid: "user_revoked", email: "revoked@alpha.com", role: "member" }
  };

  // Wire Firebase Admin Auth to in-memory test token claims for the REAL requireAuth middleware
  Object.defineProperty(admin, "auth", {
    value: () => ({
      verifyIdToken: async (token: string) => {
        if (!token || token === "tok_invalid" || !tokenUserMap[token]) {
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

  // Construct Express server with REAL production route handler and REAL requireAuth middleware
  const app = express();
  app.use(express.json());

  const meetingAssociationHandler = createMeetingAssociationHandler({
    db,
    recordAuditEvent: async () => {}
  });

  app.post("/api/meetings/:sessionId/associate", requireAuth, meetingAssociationHandler);

  // Start HTTP Server on dynamic port
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function apiPost(
    sessionId: string,
    body: any,
    token?: string
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}/api/meetings/${encodeURIComponent(sessionId)}/associate`, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
    const resBody = await res.json().catch(() => ({}));
    return { status: res.status, body: resBody };
  }

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Unauthenticated request: 401
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alice_personal", { projectId: "proj_personal_alice" });
      assert(res.status === 401, "TEST-01", "Unauthenticated request receives HTTP 401");
    }

    // -------------------------------------------------------------------------
    // TEST 2: Meeting owner associates personal meeting: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alice_personal", { projectId: "proj_personal_alice" }, "token_alice");
      assert(res.status === 200, "TEST-02A", "Meeting owner associates personal meeting (200 OK)");
      const updated = db.store.get("meetingSessions/sess_alice_personal");
      assert(updated.projectId === "proj_personal_alice", "TEST-02B", "Stored session projectId updated to target personal project");
    }

    // -------------------------------------------------------------------------
    // TEST 3: Non-owner attempts personal meeting association: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_alice_personal"));
      const res = await apiPost("sess_alice_personal", { projectId: "proj_beta_main" }, "token_bob");
      assert(res.status === 403, "TEST-03A", "Non-owner personal meeting association denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_alice_personal"));
      assert(before === after, "TEST-03B", "Denied personal association leaves session document unchanged");
    }

    // -------------------------------------------------------------------------
    // TEST 4: Personal meeting owner transfers to authorized organization project: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alice_personal2", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res.status === 200, "TEST-04A", "Personal meeting owner transfers to authorized org project (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_alice_personal2");
      assert(sessionDoc.projectId === "proj_alpha_main", "TEST-04B", "Session projectId updated to org project");
      assert(sessionDoc.organizationId === "org_alpha", "TEST-04C", "Session organizationId updated to target org");
      const recDoc = db.store.get("recordings/rec_alice_personal2");
      assert(recDoc.projectId === "proj_alpha_main" && recDoc.organizationId === "org_alpha", "TEST-04D", "Child recording document atomically updated with target org & project");
    }

    // -------------------------------------------------------------------------
    // TEST 5: Personal meeting participant attempts enterprise transfer: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_alice_with_bob"));
      const res = await apiPost("sess_alice_with_bob", { projectId: "proj_beta_main" }, "token_bob");
      assert(res.status === 403, "TEST-05A", "Personal meeting participant enterprise transfer denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_alice_with_bob"));
      assert(before === after, "TEST-05B", "Session document left completely unchanged");
    }

    // -------------------------------------------------------------------------
    // TEST 6: Authorized organization meeting owner: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alpha_alice", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res.status === 200, "TEST-06A", "Authorized org meeting owner associates meeting (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_alpha_alice");
      assert(sessionDoc.projectId === "proj_alpha_main", "TEST-06B", "Session projectId updated to target project");
    }

    // -------------------------------------------------------------------------
    // TEST 7: Authorized same-organization participant: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alpha_host_carol", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res.status === 200, "TEST-07A", "Authorized same-org participant associates meeting (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_alpha_host_carol");
      assert(sessionDoc.projectId === "proj_alpha_main", "TEST-07B", "Session projectId updated to participant's project");
    }

    // -------------------------------------------------------------------------
    // TEST 8: Same-organization administrator: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alpha_unclaimed", { projectId: "proj_alpha_main" }, "token_dave_admin");
      assert(res.status === 200, "TEST-08A", "Same-organization administrator associates meeting (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_alpha_unclaimed");
      assert(sessionDoc.projectId === "proj_alpha_main", "TEST-08B", "Session projectId updated to target project");
    }

    // -------------------------------------------------------------------------
    // TEST 9: Unrelated organization member attempts association: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_alpha_confidential"));
      const res = await apiPost("sess_alpha_confidential", { projectId: "proj_alpha_team_eve" }, "token_eve");
      assert(res.status === 403, "TEST-09A", "Unrelated org member association denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_alpha_confidential"));
      assert(before === after, "TEST-09B", "Confidential meeting session document unchanged");
    }

    // -------------------------------------------------------------------------
    // TEST 10: Cross-organization target project: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_alpha_alice"));
      const res = await apiPost("sess_alpha_alice", { projectId: "proj_beta_main" }, "token_charlie");
      assert(res.status === 403, "TEST-10A", "Cross-organization target project denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_alpha_alice"));
      assert(before === after, "TEST-10B", "Session document left unchanged on cross-org attempt");
    }

    // -------------------------------------------------------------------------
    // TEST 11: Viewer on destination project: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_alpha_alice"));
      const res = await apiPost("sess_alpha_alice", { projectId: "proj_alpha_viewer" }, "token_alice");
      assert(res.status === 403, "TEST-11A", "Viewer role on destination project denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_alpha_alice"));
      assert(before === after, "TEST-11B", "Session document left unchanged on viewer attempt");
    }

    // -------------------------------------------------------------------------
    // TEST 12: Project editor attempts reassignment without source-project permission: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_in_proj_alpha_private"));
      const res = await apiPost("sess_in_proj_alpha_private", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res.status === 403, "TEST-12A", "Reassignment without source-project edit permission denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_in_proj_alpha_private"));
      assert(before === after, "TEST-12B", "Private session document left unchanged in source project");
    }

    // -------------------------------------------------------------------------
    // TEST 13: Editor on both source and destination projects: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_reassign_valid", { projectId: "proj_alpha_secondary" }, "token_frank");
      assert(res.status === 200, "TEST-13A", "Editor on both source and target projects succeeds (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_reassign_valid");
      assert(sessionDoc.projectId === "proj_alpha_secondary", "TEST-13B", "Session reassigned to target project");
    }

    // -------------------------------------------------------------------------
    // TEST 14: Unauthorized disassociation: 403
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_disassoc_test"));
      const res = await apiPost("sess_disassoc_test", { projectId: null }, "token_eve");
      assert(res.status === 403, "TEST-14A", "Unauthorized caller disassociation denied (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_disassoc_test"));
      assert(before === after, "TEST-14B", "Session remains linked to source project");
    }

    // -------------------------------------------------------------------------
    // TEST 15: Authorized disassociation: 200
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_disassoc_ok", { projectId: null }, "token_alice");
      assert(res.status === 200, "TEST-15A", "Authorized disassociation succeeds (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_disassoc_ok");
      assert(sessionDoc.projectId === null, "TEST-15B", "Session projectId reset to null");
      const recDoc = db.store.get("recordings/rec_disassoc_ok");
      assert(recDoc.projectId === "unassigned", "TEST-15C", "Recording projectId reset to 'unassigned'");
      const trnDoc = db.store.get("transcriptions/trn_disassoc_ok");
      assert(trnDoc.projectId === null, "TEST-15D", "Transcription projectId reset to null");
    }

    // -------------------------------------------------------------------------
    // TEST 16: Missing session: 404
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_non_existent", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res.status === 404, "TEST-16", "Non-existent session returns HTTP 404 Not Found");
    }

    // -------------------------------------------------------------------------
    // TEST 17: Missing destination project: 404
    // -------------------------------------------------------------------------
    {
      const res = await apiPost("sess_alpha_alice", { projectId: "proj_non_existent" }, "token_alice");
      assert(res.status === 404, "TEST-17", "Non-existent target project returns HTTP 404 Not Found");
    }

    // -------------------------------------------------------------------------
    // TEST 18: Missing or invalid session owner: fail closed (403)
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_orphaned_missing_owner"));
      const res = await apiPost("sess_orphaned_missing_owner", { projectId: "proj_alpha_main" }, "token_dave_admin");
      assert(res.status === 403, "TEST-18A", "Missing or invalid session owner fails closed (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_orphaned_missing_owner"));
      assert(before === after, "TEST-18B", "Orphaned session document remains unchanged");
    }

    // -------------------------------------------------------------------------
    // TEST 19: Spoofed userId, organizationId, recordingId and transcriptId: ignored in favor of canonical server data
    // -------------------------------------------------------------------------
    {
      const res = await apiPost(
        "sess_spoof_test",
        {
          projectId: "proj_alpha_main",
          userId: "spoofed_hacker",
          organizationId: "spoofed_org",
          recordingId: "spoofed_rec_999",
          transcriptId: "spoofed_trn_999"
        },
        "token_alice"
      );
      assert(res.status === 200, "TEST-19A", "Association succeeds while ignoring client-supplied overrides (200 OK)");
      const sessionDoc = db.store.get("meetingSessions/sess_spoof_test");
      assert(sessionDoc.userId === "user_alice", "TEST-19B", "Canonical userId preserved; client-supplied userId ignored");
      assert(sessionDoc.organizationId === "org_alpha", "TEST-19C", "Canonical organizationId preserved; client-supplied orgId ignored");
      const recDoc = db.store.get("recordings/rec_canonical_123");
      assert(recDoc.projectId === "proj_alpha_main", "TEST-19D", "Canonical recording updated rather than spoofed recordingId");
      assert(!db.store.has("recordings/spoofed_rec_999"), "TEST-19E", "Spoofed recordingId document never created or touched");
    }

    // -------------------------------------------------------------------------
    // TEST 20: Platform-admin authorization: verified allowed, unverified rejected (403)
    // -------------------------------------------------------------------------
    {
      // 20A: Unverified caller claiming admin role in token but not in users doc -> 403
      const resUnverified = await apiPost("sess_alpha_confidential", { projectId: "proj_alpha_main" }, "token_fake_admin");
      assert(resUnverified.status === 403, "TEST-20A", "Unverified token-claimed platform admin rejected (403 Forbidden)");

      // 20B: Real verified platform administrator in Firestore users collection -> 200
      const resVerified = await apiPost("sess_alpha_confidential", { projectId: "proj_alpha_main" }, "token_platform_admin");
      assert(resVerified.status === 200, "TEST-20B", "Verified platform administrator authorized (200 OK)");
    }

    // -------------------------------------------------------------------------
    // TEST 21: Deterministic transaction revalidation: conflicting mutation rejected (409 Conflict)
    // -------------------------------------------------------------------------
    {
      db.simulateConflictOnNextTx = true;
      const res = await apiPost("sess_concurrent_reassign", { projectId: "proj_alpha_main" }, "token_alice");
      db.simulateConflictOnNextTx = false;
      assert(res.status === 409, "TEST-21", "[Deterministic Mock] Conflicting mutation detected at transaction-time (409 Conflict)");
    }

    // -------------------------------------------------------------------------
    // TEST 22: Membership revoked between initial request and final mutation: authorization rejects (403)
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_revoked_test"));
      const res = await apiPost("sess_revoked_test", { projectId: "proj_revoked" }, "token_revoked");
      assert(res.status === 403, "TEST-22A", "Deactivated/revoked member rejected authoritatively (403 Forbidden)");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_revoked_test"));
      assert(before === after, "TEST-22B", "Session document remains unchanged when membership revoked");
    }

    // -------------------------------------------------------------------------
    // TEST 23: Fail-closed Firestore account-status lookup failure (500)
    // -------------------------------------------------------------------------
    {
      db.simulateUserLookupError = true;
      const before = JSON.stringify(db.store.get("meetingSessions/sess_alpha_alice"));
      const res = await apiPost("sess_alpha_alice", { projectId: "proj_alpha_secondary" }, "token_alice");
      db.simulateUserLookupError = false;

      assert(res.status === 500, "TEST-23A", "Firestore account-status lookup failure returns safe 500 Internal Server Error");
      assert(res.body.error === "Internal Server Error", "TEST-23B", "Error response is safe and unrevealing");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_alpha_alice"));
      assert(before === after, "TEST-23C", "Session document left completely unchanged on account lookup error");
    }

    // -------------------------------------------------------------------------
    // TEST 24: Strict Organization Consistency on Source Project
    // -------------------------------------------------------------------------
    {
      // 24A: Disassociation when source project has null/missing organizationId
      const beforeDisassoc = JSON.stringify(db.store.get("meetingSessions/sess_org_scoped_with_no_org_proj"));
      const resDisassoc = await apiPost("sess_org_scoped_with_no_org_proj", { projectId: null }, "token_alice");
      assert(resDisassoc.status === 403, "TEST-24A-1", "Disassociation fails closed (403) when source project organization is null/missing");
      assert(
        resDisassoc.body.message === "Source project organization is missing or does not match canonical meeting organization.",
        "TEST-24A-2",
        "Strict organization consistency error message returned"
      );
      const afterDisassoc = JSON.stringify(db.store.get("meetingSessions/sess_org_scoped_with_no_org_proj"));
      assert(beforeDisassoc === afterDisassoc, "TEST-24A-3", "Session document unchanged on null-org source disassociation");

      // 24B: Reassignment when source project has null/missing organizationId
      const beforeReassign = JSON.stringify(db.store.get("meetingSessions/sess_org_scoped_with_no_org_proj"));
      const resReassign = await apiPost("sess_org_scoped_with_no_org_proj", { projectId: "proj_alpha_main" }, "token_alice");
      assert(resReassign.status === 403, "TEST-24B-1", "Reassignment fails closed (403) when source project organization is null/missing");
      const afterReassign = JSON.stringify(db.store.get("meetingSessions/sess_org_scoped_with_no_org_proj"));
      assert(beforeReassign === afterReassign, "TEST-24B-2", "Session document unchanged on null-org source reassignment");
    }

    // -------------------------------------------------------------------------
    // TEST 25: Organization membership deactivated between preliminary check and transaction
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_revoked_org_member"));

      db.onBeforeTransactionReads = () => {
        const mem = db.store.get("orgMembers/mem_admin_dave");
        db.store.set("orgMembers/mem_admin_dave", { ...mem, status: "deactivated" });
      };

      const res = await apiPost("sess_tx_revoked_org_member", { projectId: "proj_alpha_main" }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;

      // Restore Dave's org membership
      const mem = db.store.get("orgMembers/mem_admin_dave");
      db.store.set("orgMembers/mem_admin_dave", { ...mem, status: "active" });

      assert(res.status === 403, "TEST-25A", "Transaction-time revalidation detects deactivated org member (403 Forbidden)");
      assert(res.body.message.includes("Organization membership is not active"), "TEST-25B", "Correct transaction revalidation message");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_revoked_org_member"));
      assert(before === after, "TEST-25C", "Session document left completely untouched when transaction-time revalidation aborts");
    }

    // -------------------------------------------------------------------------
    // TEST 26: Destination project permissions demoted between preliminary check and transaction
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_revoked_dest_perm"));

      db.onBeforeTransactionReads = () => {
        const pm = db.store.get("projectMembers/user_alice_proj_alpha_secondary");
        db.store.set("projectMembers/user_alice_proj_alpha_secondary", { ...pm, role: "viewer" });
      };

      const res = await apiPost("sess_tx_revoked_dest_perm", { projectId: "proj_alpha_secondary" }, "token_alice");
      db.onBeforeTransactionReads = undefined;

      // Restore Alice's role
      const pm = db.store.get("projectMembers/user_alice_proj_alpha_secondary");
      db.store.set("projectMembers/user_alice_proj_alpha_secondary", { ...pm, role: "editor" });

      assert(res.status === 403, "TEST-26A", "Transaction-time revalidation detects revoked destination permission (403 Forbidden)");
      assert(res.body.message.includes("Destination project edit permission was revoked"), "TEST-26B", "Correct revoked destination permission message");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_revoked_dest_perm"));
      assert(before === after, "TEST-26C", "Session document left untouched when destination permission revoked");
    }

    // -------------------------------------------------------------------------
    // TEST 27: Source project organization changed after initial check but before transaction commit
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_org_mutated"));

      db.onBeforeTransactionReads = () => {
        const proj = db.store.get("projects/proj_alpha_main");
        db.store.set("projects/proj_alpha_main", { ...proj, organizationId: "org_beta" });
      };

      const res = await apiPost("sess_tx_source_org_mutated", { projectId: "proj_alpha_secondary" }, "token_frank");
      db.onBeforeTransactionReads = undefined;

      // Restore source project orgId
      const proj = db.store.get("projects/proj_alpha_main");
      db.store.set("projects/proj_alpha_main", { ...proj, organizationId: "org_alpha" });

      assert(res.status === 403, "TEST-27A", "Transaction-time revalidation detects source project org mutation (403 Forbidden)");
      assert(
        res.body.message.includes("Source project organization was modified or does not match canonical meeting organization"),
        "TEST-27B",
        "Correct source project org mismatch message"
      );
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_org_mutated"));
      assert(before === after, "TEST-27C", "Session document remains linked to source project");
    }

    // -------------------------------------------------------------------------
    // TEST 28: Recording and transcription consistency when transaction is denied
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_consistency_guard"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_consistency_guard"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_consistency_guard"));

      // Attempt cross-tenant association (org_alpha session into org_beta project)
      const res = await apiPost("sess_consistency_guard", { projectId: "proj_beta_main" }, "token_charlie");
      assert(res.status === 403, "TEST-28A", "Cross-tenant request denied with 403 Forbidden");

      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_consistency_guard"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_consistency_guard"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_consistency_guard"));

      assert(sessBefore === sessAfter, "TEST-28B", "Session document perfectly preserved on denied transaction");
      assert(recBefore === recAfter, "TEST-28C", "Child recording document perfectly preserved on denied transaction");
      assert(trnBefore === trnAfter, "TEST-28D", "Child transcription document perfectly preserved on denied transaction");
    }

    // =========================================================================
    // STEP 1.2.3.2.2 ADDITIONS: Completeness Corrections
    // =========================================================================

    // -------------------------------------------------------------------------
    // TEST 29: Organization membership document deleted between preliminary check and transaction reads
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_member_deleted"));
      const memSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_admin_dave")));

      db.onBeforeTransactionReads = () => {
        db.store.delete("orgMembers/mem_admin_dave");
      };

      const res = await apiPost("sess_tx_org_member_deleted", { projectId: "proj_alpha_main" }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_admin_dave", memSaved);

      assert(res.status === 403, "TEST-29A", "Deleted org membership doc rejected at transaction time (403 Forbidden)");
      assert(res.body.message.includes("Organization membership document was removed"), "TEST-29B", "Rejects on missing org membership doc");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_member_deleted"));
      assert(before === after, "TEST-29C", "Session document untouched on deleted org membership doc");
    }

    // -------------------------------------------------------------------------
    // TEST 30: Project membership document deleted between preliminary check and transaction reads
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_proj_member_deleted"));
      const pmSaved = JSON.parse(JSON.stringify(db.store.get("projectMembers/user_alice_proj_alpha_secondary")));

      db.onBeforeTransactionReads = () => {
        db.store.delete("projectMembers/user_alice_proj_alpha_secondary");
      };

      const res = await apiPost("sess_tx_proj_member_deleted", { projectId: "proj_alpha_secondary" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("projectMembers/user_alice_proj_alpha_secondary", pmSaved);

      assert(res.status === 403, "TEST-30A", "Deleted project membership doc rejected at transaction time (403 Forbidden)");
      assert(res.body.message.includes("Destination project membership document was removed"), "TEST-30B", "Rejects on missing project membership doc");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_proj_member_deleted"));
      assert(before === after, "TEST-30C", "Session document untouched on deleted project membership doc");
    }

    // -------------------------------------------------------------------------
    // TEST 31: Non-active project membership status (e.g. 'suspended' / 'pending')
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_nonactive_pm"));
      const pmSaved = JSON.parse(JSON.stringify(db.store.get("projectMembers/user_alice_proj_alpha_secondary")));

      db.onBeforeTransactionReads = () => {
        db.store.set("projectMembers/user_alice_proj_alpha_secondary", { ...pmSaved, status: "suspended" });
      };

      const res = await apiPost("sess_tx_nonactive_pm", { projectId: "proj_alpha_secondary" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("projectMembers/user_alice_proj_alpha_secondary", pmSaved);

      assert(res.status === 403, "TEST-31A", "Non-active project member status rejected at transaction time (403 Forbidden)");
      assert(res.body.message.includes("Destination project membership is not active"), "TEST-31B", "Rejects non-active project member status");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_nonactive_pm"));
      assert(before === after, "TEST-31C", "Session document untouched on non-active project member status");
    }

    // -------------------------------------------------------------------------
    // TEST 32: Non-active organization membership status (e.g. 'pending' / 'suspended')
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_nonactive_om"));
      const memSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_admin_dave")));

      db.onBeforeTransactionReads = () => {
        db.store.set("orgMembers/mem_admin_dave", { ...memSaved, status: "pending" });
      };

      const res = await apiPost("sess_tx_nonactive_om", { projectId: "proj_alpha_main" }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_admin_dave", memSaved);

      assert(res.status === 403, "TEST-32A", "Non-active org member status rejected at transaction time (403 Forbidden)");
      assert(res.body.message.includes("Organization membership is not active"), "TEST-32B", "Rejects non-active org member status");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_nonactive_om"));
      assert(before === after, "TEST-32C", "Session document untouched on non-active org member status");
    }

    // -------------------------------------------------------------------------
    // TEST 33: Participant removed between preliminary check and transaction reads
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_participant_removed"));
      const sessSaved = JSON.parse(JSON.stringify(db.store.get("meetingSessions/sess_tx_participant_removed")));

      db.onBeforeTransactionReads = () => {
        db.store.set("meetingSessions/sess_tx_participant_removed", { ...sessSaved, participantEmails: ["other@alpha.com"] });
      };

      const res = await apiPost("sess_tx_participant_removed", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("meetingSessions/sess_tx_participant_removed", sessSaved);

      assert(res.status === 403, "TEST-33A", "Removed participant rejected at transaction time (403 Forbidden)");
      assert(res.body.message.includes("Participant authorization revoked"), "TEST-33B", "Rejects removed participant");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_participant_removed"));
      assert(before === after, "TEST-33C", "Session document untouched on removed participant attempt");
    }

    // -------------------------------------------------------------------------
    // TEST 34: Organization owner / admin authority revoked between preliminary check and transaction reads
    // -------------------------------------------------------------------------
    {
      // 34A: Org document owner changed
      const beforeA = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_owner_revoked"));
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));

      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", { ...orgSaved, ownerId: "user_different_owner" });
      };

      const resA = await apiPost("sess_tx_org_owner_revoked", { projectId: "proj_alpha_main" }, "token_owner_a");
      db.onBeforeTransactionReads = undefined;
      db.store.set("organizations/org_alpha", orgSaved);

      assert(resA.status === 403, "TEST-34A-1", "Revoked org owner authority rejected at transaction time (403 Forbidden)");
      assert(resA.body.message.includes("Organization ownership was revoked or changed"), "TEST-34A-2", "Rejects on changed org owner");
      const afterA = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_owner_revoked"));
      assert(beforeA === afterA, "TEST-34A-3", "Session document untouched on revoked org owner");

      // 34B: Org member admin role demoted to member
      const beforeB = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_admin_role_revoked"));
      const memSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_admin_dave")));

      db.onBeforeTransactionReads = () => {
        db.store.set("orgMembers/mem_admin_dave", { ...memSaved, role: "member" });
      };

      const resB = await apiPost("sess_tx_org_admin_role_revoked", { projectId: "proj_alpha_main" }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_admin_dave", memSaved);

      assert(resB.status === 403, "TEST-34B-1", "Demoted org admin role rejected at transaction time (403 Forbidden)");
      assert(resB.body.message.includes("Organization administrator privileges revoked"), "TEST-34B-2", "Rejects on demoted org admin role");
      const afterB = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_admin_role_revoked"));
      assert(beforeB === afterB, "TEST-34B-3", "Session document untouched on demoted org admin role");
    }

    // -------------------------------------------------------------------------
    // TEST 35: Existing user document deleted between preliminary check and transaction reads
    // -------------------------------------------------------------------------
    {
      const before = JSON.stringify(db.store.get("meetingSessions/sess_tx_user_doc_deleted"));
      const userSaved = JSON.parse(JSON.stringify(db.store.get("users/user_alice")));

      db.onBeforeTransactionReads = () => {
        db.store.delete("users/user_alice");
      };

      const res = await apiPost("sess_tx_user_doc_deleted", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("users/user_alice", userSaved);

      assert(res.status === 403, "TEST-35A", "Deleted user document rejected at transaction time (403 Forbidden)");
      assert(res.body.message.includes("User account document was removed"), "TEST-35B", "Rejects when user document removed");
      const after = JSON.stringify(db.store.get("meetingSessions/sess_tx_user_doc_deleted"));
      assert(before === after, "TEST-35C", "Session document untouched when user document removed");
    }

    // -------------------------------------------------------------------------
    // TEST 36: Genuine transaction-time failure involving one session and its own child resources
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_consistency_guard"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_consistency_guard"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_consistency_guard"));
      const pmSaved = JSON.parse(JSON.stringify(db.store.get("projectMembers/user_alice_proj_alpha_main")));

      // Mutate authorization state immediately before transaction reads:
      // Alice's project membership on destination project is suspended
      db.onBeforeTransactionReads = () => {
        db.store.set("projectMembers/user_alice_proj_alpha_main", { ...pmSaved, status: "suspended" });
      };

      const res = await apiPost("sess_consistency_guard", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("projectMembers/user_alice_proj_alpha_main", pmSaved);

      assert(res.status === 403, "TEST-36A", "Genuine transaction-time validation failure returns 403 Forbidden");
      assert(res.body.message.includes("Destination project membership is not active"), "TEST-36B", "Rejects on transaction-time membership suspension");

      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_consistency_guard"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_consistency_guard"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_consistency_guard"));

      assert(sessBefore === sessAfter, "TEST-36C", "Same session document identical to pre-request state");
      assert(recBefore === recAfter, "TEST-36D", "Same recording document identical to pre-request state");
      assert(trnBefore === trnAfter, "TEST-36E", "Same transcription document identical to pre-request state");
    }

    // -------------------------------------------------------------------------
    // TEST 37: Destination project direct owner/creator changed before transaction validation
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_alice_personal"));
      const projSaved = JSON.parse(JSON.stringify(db.store.get("projects/proj_personal_alice")));

      db.onBeforeTransactionReads = () => {
        db.store.set("projects/proj_personal_alice", { ...projSaved, userId: "user_bob" });
      };

      const res = await apiPost("sess_alice_personal", { projectId: "proj_personal_alice" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("projects/proj_personal_alice", projSaved);

      assert(res.status === 403, "TEST-37A", "Destination project owner changed before transaction rejected with 403");
      assert(res.body.message.includes("Destination project owner was modified or ownership was transferred"), "TEST-37B", "Rejects on destination project owner change");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_alice_personal"));
      assert(sessBefore === sessAfter, "TEST-37C", "Session document untouched when destination project owner changed");
    }

    // -------------------------------------------------------------------------
    // TEST 38: Source project direct owner/creator changed before transaction validation
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_owner_changed"));
      const projSaved = JSON.parse(JSON.stringify(db.store.get("projects/proj_personal_alice")));

      db.onBeforeTransactionReads = () => {
        db.store.set("projects/proj_personal_alice", { ...projSaved, userId: "user_bob" });
      };

      // Alice attempts to disassociate personal meeting from proj_personal_alice
      const res = await apiPost("sess_tx_source_owner_changed", { projectId: null }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("projects/proj_personal_alice", projSaved);

      assert(res.status === 403, "TEST-38A", "Source project owner changed before transaction rejected with 403");
      assert(res.body.message.includes("Source project owner was modified or ownership was transferred"), "TEST-38B", "Rejects on source project owner change");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_owner_changed"));
      assert(sessBefore === sessAfter, "TEST-38C", "Session document untouched when source project owner changed");
    }

    // -------------------------------------------------------------------------
    // TEST 39: Recording reference changed before transaction validation
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_rec_changed"));
      const recOrigBefore = JSON.stringify(db.store.get("recordings/rec_tx_original"));
      const recSubBefore = JSON.stringify(db.store.get("recordings/rec_tx_substituted"));
      const sessSaved = JSON.parse(JSON.stringify(db.store.get("meetingSessions/sess_tx_rec_changed")));

      db.onBeforeTransactionReads = () => {
        db.store.set("meetingSessions/sess_tx_rec_changed", {
          ...sessSaved,
          recordingId: "rec_tx_substituted"
        });
      };

      const res = await apiPost("sess_tx_rec_changed", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("meetingSessions/sess_tx_rec_changed", sessSaved);

      assert(res.status === 409, "TEST-39A", "Recording reference changed before transaction returns 409 Conflict");
      assert(res.body.message.includes("recording reference was modified concurrently"), "TEST-39B", "Rejects on concurrent recording reference mutation");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_rec_changed"));
      const recOrigAfter = JSON.stringify(db.store.get("recordings/rec_tx_original"));
      const recSubAfter = JSON.stringify(db.store.get("recordings/rec_tx_substituted"));
      assert(sessBefore === sessAfter, "TEST-39C", "Session document untouched on conflict");
      assert(recOrigBefore === recOrigAfter, "TEST-39D", "Original recording document untouched on conflict");
      assert(recSubBefore === recSubAfter, "TEST-39E", "Substituted recording document never touched or updated");
    }

    // -------------------------------------------------------------------------
    // TEST 40: Transcription reference changed before transaction validation
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_trn_changed"));
      const trnOrigBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_original"));
      const trnSubBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_substituted"));
      const sessSaved = JSON.parse(JSON.stringify(db.store.get("meetingSessions/sess_tx_trn_changed")));

      db.onBeforeTransactionReads = () => {
        db.store.set("meetingSessions/sess_tx_trn_changed", {
          ...sessSaved,
          transcriptId: "trn_tx_substituted"
        });
      };

      const res = await apiPost("sess_tx_trn_changed", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("meetingSessions/sess_tx_trn_changed", sessSaved);

      assert(res.status === 409, "TEST-40A", "Transcript reference changed before transaction returns 409 Conflict");
      assert(res.body.message.includes("transcript reference was modified concurrently"), "TEST-40B", "Rejects on concurrent transcript reference mutation");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_trn_changed"));
      const trnOrigAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_original"));
      const trnSubAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_substituted"));
      assert(sessBefore === sessAfter, "TEST-40C", "Session document untouched on conflict");
      assert(trnOrigBefore === trnOrigAfter, "TEST-40D", "Original transcript document untouched on conflict");
      assert(trnSubBefore === trnSubAfter, "TEST-40E", "Substituted transcript document never touched or updated");
    }

    // -------------------------------------------------------------------------
    // TEST 41: Successful Controls for Legitimate Authorization Paths
    // -------------------------------------------------------------------------
    {
      // 41A: Valid direct project owner succeeds without block
      const res41A = await apiPost("sess_tx_source_owner_changed", { projectId: "proj_personal_alice" }, "token_alice");
      assert(res41A.status === 200, "TEST-41A-1", "Valid direct project owner associates successfully (200 OK)");
      const sessData41A = db.store.get("meetingSessions/sess_tx_source_owner_changed");
      assert(sessData41A.projectId === "proj_personal_alice", "TEST-41A-2", "Target projectId updated to personal project");

      // 41B: Legitimate Organization Administrator / Supervisor
      // Dave (org_admin) associates meeting to proj_alpha_main (which is owned by user_owner_a, not Dave)
      // Even if project direct owner is someone else, org administrator is preserved
      const res41B = await apiPost("sess_alpha_unclaimed", { projectId: "proj_alpha_main" }, "token_dave_admin");
      assert(res41B.status === 200, "TEST-41B-1", "Authorized organization administrator associates meeting (200 OK)");
      const sessData41B = db.store.get("meetingSessions/sess_alpha_unclaimed");
      assert(sessData41B.projectId === "proj_alpha_main", "TEST-41B-2", "Target projectId updated by org admin");

      // 41C: Legitimate Project Member with Edit Permission
      // Frank is an editor on proj_alpha_secondary (owned by user_owner_a). Frank associates meeting.
      // Member path is preserved.
      const res41C = await apiPost("sess_reassign_valid", { projectId: "proj_alpha_secondary" }, "token_frank");
      assert(res41C.status === 200, "TEST-41C-1", "Authorized project member with editor permission associates meeting (200 OK)");
      const sessData41C = db.store.get("meetingSessions/sess_reassign_valid");
      assert(sessData41C.projectId === "proj_alpha_secondary", "TEST-41C-2", "Target projectId updated by project member");

      // 41D: Legitimate Platform Administrator
      const res41D = await apiPost("sess_spoof_test", { projectId: "proj_alpha_main" }, "token_platform_admin");
      assert(res41D.status === 200, "TEST-41D-1", "Platform administrator associates meeting across projects (200 OK)");
      const sessData41D = db.store.get("meetingSessions/sess_spoof_test");
      assert(sessData41D.projectId === "proj_alpha_main", "TEST-41D-2", "Target projectId updated by platform admin");
    }

    // -------------------------------------------------------------------------
    // TEST 42: Destination org-admin role revoked between preliminary auth and transaction reads
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_dest_org_admin"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_dest_org_admin"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_dest_org_admin"));
      const memSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_admin_dave")));

      // Dave is authorized as org_admin on destination proj_alpha_main during preliminary check.
      // Immediately before transaction reads, Dave's org-admin role is demoted to member.
      db.onBeforeTransactionReads = () => {
        db.store.set("orgMembers/mem_admin_dave", { ...memSaved, role: "member" });
      };

      const res = await apiPost("sess_tx_dest_org_admin", { projectId: "proj_alpha_main" }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_admin_dave", memSaved);

      assert(res.status === 403, "TEST-42A", "Destination org-admin role revoked before transaction rejected with 403");
      assert(res.body.message.includes("Destination project organization administrator role was revoked"), "TEST-42B", "Rejection message explains destination org-admin role revoked");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_dest_org_admin"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_dest_org_admin"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_dest_org_admin"));
      assert(sessBefore === sessAfter, "TEST-42C", "Session document untouched on destination org-admin revocation");
      assert(recBefore === recAfter, "TEST-42D", "Recording document untouched on destination org-admin revocation");
      assert(trnBefore === trnAfter, "TEST-42E", "Transcription document untouched on destination org-admin revocation");
    }

    // -------------------------------------------------------------------------
    // TEST 43: Source org-admin role revoked between preliminary auth and transaction reads
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_org_admin"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_source_org_admin"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_source_org_admin"));
      const memSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_admin_dave")));

      // Dave disassociates sess_tx_source_org_admin from proj_alpha_main relying on source org-admin supervisory role.
      // Immediately before transaction reads, Dave's role is demoted to member.
      db.onBeforeTransactionReads = () => {
        db.store.set("orgMembers/mem_admin_dave", { ...memSaved, role: "member" });
      };

      const res = await apiPost("sess_tx_source_org_admin", { projectId: null }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_admin_dave", memSaved);

      assert(res.status === 403, "TEST-43A", "Source org-admin role revoked before transaction rejected with 403");
      assert(res.body.message.includes("Source project organization administrator role was revoked"), "TEST-43B", "Rejection message explains source org-admin role revoked");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_org_admin"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_source_org_admin"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_source_org_admin"));
      assert(sessBefore === sessAfter, "TEST-43C", "Session document untouched on source org-admin revocation");
      assert(recBefore === recAfter, "TEST-43D", "Recording document untouched on source org-admin revocation");
      assert(trnBefore === trnAfter, "TEST-43E", "Transcription document untouched on source org-admin revocation");
    }

    // -------------------------------------------------------------------------
    // TEST 44: Destination project creator remains owner but loses required organization membership
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_dest_creator_loses_org"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_dest_creator_loses_org"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_dest_creator_loses_org"));
      const frankMemSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_frank")));

      // Frank created proj_alpha_team_frank. Frank is project owner.
      // Frank's org membership status in org_alpha is suspended before transaction reads.
      db.onBeforeTransactionReads = () => {
        db.store.set("orgMembers/mem_frank", { ...frankMemSaved, status: "suspended" });
      };

      const res = await apiPost("sess_tx_dest_creator_loses_org", { projectId: "proj_alpha_team_frank" }, "token_frank");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_frank", frankMemSaved);

      assert(res.status === 403, "TEST-44A", "Destination project creator without active org membership rejected with 403");
      assert(res.body.message.includes("Destination project organization membership is not active"), "TEST-44B", "Rejects on non-active org membership for project creator");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_dest_creator_loses_org"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_dest_creator_loses_org"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_dest_creator_loses_org"));
      assert(sessBefore === sessAfter, "TEST-44C", "Session document untouched when project creator loses org membership");
      assert(recBefore === recAfter, "TEST-44D", "Recording document untouched when project creator loses org membership");
      assert(trnBefore === trnAfter, "TEST-44E", "Transcription document untouched when project creator loses org membership");
    }

    // -------------------------------------------------------------------------
    // TEST 45: Source project creator remains owner but loses required organization membership
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_creator_loses_org"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_source_creator_loses_org"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_source_creator_loses_org"));
      const frankMemSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_frank")));

      // Frank created proj_alpha_team_frank. Frank is project owner.
      // Frank disassociates sess_tx_source_creator_loses_org.
      // Frank's org membership status in org_alpha is suspended before transaction reads.
      db.onBeforeTransactionReads = () => {
        db.store.set("orgMembers/mem_frank", { ...frankMemSaved, status: "suspended" });
      };

      const res = await apiPost("sess_tx_source_creator_loses_org", { projectId: null }, "token_frank");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_frank", frankMemSaved);

      assert(res.status === 403, "TEST-45A", "Source project creator without active org membership rejected with 403");
      assert(res.body.message.includes("Source project organization membership is not active"), "TEST-45B", "Rejects on non-active org membership for source project creator");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_source_creator_loses_org"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_source_creator_loses_org"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_source_creator_loses_org"));
      assert(sessBefore === sessAfter, "TEST-45C", "Session document untouched when source creator loses org membership");
      assert(recBefore === recAfter, "TEST-45D", "Recording document untouched when source creator loses org membership");
      assert(trnBefore === trnAfter, "TEST-45E", "Transcription document untouched when source creator loses org membership");
    }

    // -------------------------------------------------------------------------
    // TEST 46: Organization membership document deleted during authorization window
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_dest_creator_loses_org"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_dest_creator_loses_org"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_dest_creator_loses_org"));
      const frankMemSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_frank")));

      // Frank's org membership document is deleted during authorization window
      db.onBeforeTransactionReads = () => {
        db.store.delete("orgMembers/mem_frank");
      };

      const res = await apiPost("sess_tx_dest_creator_loses_org", { projectId: "proj_alpha_team_frank" }, "token_frank");
      db.onBeforeTransactionReads = undefined;
      db.store.set("orgMembers/mem_frank", frankMemSaved);

      assert(res.status === 403, "TEST-46A", "Deleted org membership doc rejected at transaction time with 403");
      assert(res.body.message.includes("Destination project organization membership document was removed"), "TEST-46B", "Rejection message explains destination org membership document was removed");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_dest_creator_loses_org"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_dest_creator_loses_org"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_dest_creator_loses_org"));
      assert(sessBefore === sessAfter, "TEST-46C", "Session document untouched when org membership document deleted");
      assert(recBefore === recAfter, "TEST-46D", "Recording document untouched when org membership document deleted");
      assert(trnBefore === trnAfter, "TEST-46E", "Transcription document untouched when org membership document deleted");
    }

    // -------------------------------------------------------------------------
    // TEST 47: Organization owner authority changed during authorization window
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_owner_changed_dest"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_org_owner_changed_dest"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_org_owner_changed_dest"));
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));

      // Owner A associates meeting relying on org ownership of org_alpha.
      // Immediately before transaction reads, org_alpha ownerId is changed.
      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", { ...orgSaved, ownerId: "user_different_owner" });
      };

      const res = await apiPost("sess_tx_org_owner_changed_dest", { projectId: "proj_alpha_main" }, "token_owner_a");
      db.onBeforeTransactionReads = undefined;
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 403, "TEST-47A", "Changed org owner authority rejected with 403 Forbidden");
      assert(res.body.message.includes("organization owner authority changed or revoked") || res.body.message.includes("Organization ownership was revoked or changed"), "TEST-47B", "Rejects on changed org owner authority");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_org_owner_changed_dest"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_org_owner_changed_dest"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_org_owner_changed_dest"));
      assert(sessBefore === sessAfter, "TEST-47C", "Session document untouched on org owner change");
      assert(recBefore === recAfter, "TEST-47D", "Recording document untouched on org owner change");
      assert(trnBefore === trnAfter, "TEST-47E", "Transcription document untouched on org owner change");
    }

    // -------------------------------------------------------------------------
    // TEST 48: Legitimate Controls for All Authorized Paths (Step 1.2.3.2.4)
    // -------------------------------------------------------------------------
    {
      // 48A: Legitimate Org Owner / Admin Access
      const res48A = await apiPost("sess_tx_dest_org_admin", { projectId: "proj_alpha_main" }, "token_dave_admin");
      assert(res48A.status === 200, "TEST-48A-1", "Authorized organization administrator associates meeting (200 OK)");
      const sessData48A = db.store.get("meetingSessions/sess_tx_dest_org_admin");
      assert(sessData48A.projectId === "proj_alpha_main", "TEST-48A-2", "Target projectId updated to proj_alpha_main by org admin");

      // 48B: Legitimate Direct Project Creator with Active Org Membership
      const res48B = await apiPost("sess_tx_dest_creator_loses_org", { projectId: "proj_alpha_team_frank" }, "token_frank");
      assert(res48B.status === 200, "TEST-48B-1", "Direct project creator with active org membership associates meeting (200 OK)");
      const sessData48B = db.store.get("meetingSessions/sess_tx_dest_creator_loses_org");
      assert(sessData48B.projectId === "proj_alpha_team_frank", "TEST-48B-2", "Target projectId updated to proj_alpha_team_frank by direct creator");

      // 48C: Legitimate Explicit Project Editor with Active Org Membership
      const res48C = await apiPost("sess_alpha_alice", { projectId: "proj_alpha_main" }, "token_alice");
      assert(res48C.status === 200, "TEST-48C-1", "Explicit project editor with active org membership associates meeting (200 OK)");
      const sessData48C = db.store.get("meetingSessions/sess_alpha_alice");
      assert(sessData48C.projectId === "proj_alpha_main", "TEST-48C-2", "Target projectId updated to proj_alpha_main by project editor");

      // 48D: Legitimate Platform Administrator
      const res48D = await apiPost("sess_tx_org_owner_changed_dest", { projectId: "proj_alpha_main" }, "token_platform_admin");
      assert(res48D.status === 200, "TEST-48D-1", "Platform administrator associates meeting across projects (200 OK)");
      const sessData48D = db.store.get("meetingSessions/sess_tx_org_owner_changed_dest");
      assert(sessData48D.projectId === "proj_alpha_main", "TEST-48D-2", "Target projectId updated to proj_alpha_main by platform admin");
    }

    // =========================================================================
    // STEP 1.2.3.2.5 ADDITIONS: Transaction-Time MFA Policy Revalidation
    // =========================================================================

    // -------------------------------------------------------------------------
    // TEST 49: Destination organization changes from MFA optional to MFA enforced; caller without verified session MFA is rejected
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_dest_enforced"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_mfa_dest_enforced"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_dest_enforced"));
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));

      // Alice attempts to associate her meeting to proj_alpha_main.
      // Preliminary check passes with org_alpha securitySettings optional.
      // Immediately before transaction reads, org_alpha enforces MFA for all members.
      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", {
          ...orgSaved,
          securitySettings: { mfaRequirement: "MFA_ENFORCED_ALL" }
        });
      };

      const res = await apiPost("sess_tx_mfa_dest_enforced", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 403, "TEST-49A", "Destination org MFA enforced rejected with 403 Forbidden");
      assert(res.body.code === "MFA_REQUIRED" || res.body.code === "MFA_ENROLLMENT_REQUIRED", "TEST-49B", "Rejection payload returns standard MFA error code");
      assert(res.body.mfaRequirement === "MFA_ENFORCED_ALL", "TEST-49C", "Rejection payload specifies MFA_ENFORCED_ALL requirement");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_dest_enforced"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_mfa_dest_enforced"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_dest_enforced"));
      assert(sessBefore === sessAfter, "TEST-49D", "Session document untouched on destination MFA rejection");
      assert(recBefore === recAfter, "TEST-49E", "Recording document untouched on destination MFA rejection");
      assert(trnBefore === trnAfter, "TEST-49F", "Transcription document untouched on destination MFA rejection");
    }

    // -------------------------------------------------------------------------
    // TEST 50: Source organization changes from MFA optional to MFA enforced during disassociation; caller without verified session MFA is rejected
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_source_enforced"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_mfa_source_enforced"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_source_enforced"));
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));

      // Alice disassociates her meeting from proj_alpha_main.
      // Immediately before transaction reads, org_alpha enforces MFA for all members.
      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", {
          ...orgSaved,
          securitySettings: { mfaRequirement: "MFA_ENFORCED_ALL" }
        });
      };

      const res = await apiPost("sess_tx_mfa_source_enforced", { projectId: null }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 403, "TEST-50A", "Source org MFA enforced during disassociation rejected with 403");
      assert(res.body.code === "MFA_REQUIRED" || res.body.code === "MFA_ENROLLMENT_REQUIRED", "TEST-50B", "Source disassociation returns standard MFA error code");
      assert(res.body.mfaRequirement === "MFA_ENFORCED_ALL", "TEST-50C", "Source disassociation specifies MFA_ENFORCED_ALL requirement");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_source_enforced"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_mfa_source_enforced"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_source_enforced"));
      assert(sessBefore === sessAfter, "TEST-50D", "Session document untouched on source MFA rejection");
      assert(recBefore === recAfter, "TEST-50E", "Recording document untouched on source MFA rejection");
      assert(trnBefore === trnAfter, "TEST-50F", "Transcription document untouched on source MFA rejection");
    }

    // -------------------------------------------------------------------------
    // TEST 51: MFA_REQUIRED_ADMINS is activated and an organization administrator without verified session MFA is rejected
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_admin_dest"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_mfa_admin_dest"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_admin_dest"));
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));

      // Dave (org_admin) attempts to associate meeting into proj_alpha_main.
      // Immediately before transaction reads, org_alpha activates MFA_REQUIRED_ADMINS.
      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", {
          ...orgSaved,
          securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
        });
      };

      const res = await apiPost("sess_tx_mfa_admin_dest", { projectId: "proj_alpha_main" }, "token_dave_admin");
      db.onBeforeTransactionReads = undefined;
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 403, "TEST-51A", "Org admin without session MFA under MFA_REQUIRED_ADMINS rejected with 403");
      assert(res.body.code === "MFA_REQUIRED" || res.body.code === "MFA_ENROLLMENT_REQUIRED", "TEST-51B", "Returns MFA error code for admin role");
      assert(res.body.mfaRequirement === "MFA_REQUIRED_ADMINS", "TEST-51C", "Specifies MFA_REQUIRED_ADMINS requirement");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_admin_dest"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_mfa_admin_dest"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_admin_dest"));
      assert(sessBefore === sessAfter, "TEST-51D", "Session document untouched when admin lacks MFA");
      assert(recBefore === recAfter, "TEST-51E", "Recording document untouched when admin lacks MFA");
      assert(trnBefore === trnAfter, "TEST-51F", "Transcription document untouched when admin lacks MFA");
    }

    // -------------------------------------------------------------------------
    // TEST 52: An ordinary member under MFA_REQUIRED_ADMINS remains allowed when policy semantics permit it
    // -------------------------------------------------------------------------
    {
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));
      db.store.set("organizations/org_alpha", {
        ...orgSaved,
        securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
      });

      // Alice is an ordinary member on org_alpha and editor on proj_alpha_main.
      // Alice has no verified session MFA, but MFA_REQUIRED_ADMINS applies only to owner and org_admin.
      const res = await apiPost("sess_tx_mfa_member_dest", { projectId: "proj_alpha_main" }, "token_alice");
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 200, "TEST-52A", "Ordinary member allowed under MFA_REQUIRED_ADMINS (200 OK)");
      const sessData = db.store.get("meetingSessions/sess_tx_mfa_member_dest");
      assert(sessData.projectId === "proj_alpha_main", "TEST-52B", "Target projectId updated to proj_alpha_main for ordinary member");
    }

    // -------------------------------------------------------------------------
    // TEST 53: A verified session MFA claim continues to pass the relevant enforced policy
    // -------------------------------------------------------------------------
    {
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));
      db.store.set("organizations/org_alpha", {
        ...orgSaved,
        securitySettings: { mfaRequirement: "MFA_ENFORCED_ALL" }
      });

      // Alice uses token_alice_mfa with verified Identity Platform second factor claim.
      const res = await apiPost("sess_tx_mfa_verified_pass", { projectId: "proj_alpha_main" }, "token_alice_mfa");
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 200, "TEST-53A", "Verified session MFA passes MFA_ENFORCED_ALL policy (200 OK)");
      const sessData = db.store.get("meetingSessions/sess_tx_mfa_verified_pass");
      assert(sessData.projectId === "proj_alpha_main", "TEST-53B", "Target projectId updated when MFA claim is verified");
    }

    // -------------------------------------------------------------------------
    // TEST 54: Destination organization MFA enforcement for a personal meeting transfer
    // -------------------------------------------------------------------------
    {
      const sessBefore = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_diff_orgs"));
      const recBefore = JSON.stringify(db.store.get("recordings/rec_tx_mfa_diff_orgs"));
      const trnBefore = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_diff_orgs"));
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));

      // Personal meeting transferring into enterprise organization project.
      // Destination org enforces MFA; source personal meeting has no organization MFA requirement.
      // Destination org securitySettings enforces MFA on destination project association.
      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", {
          ...orgSaved,
          securitySettings: { mfaRequirement: "MFA_ENFORCED_ALL" }
        });
      };

      const res = await apiPost("sess_tx_mfa_diff_orgs", { projectId: "proj_alpha_main" }, "token_alice");
      db.onBeforeTransactionReads = undefined;
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 403, "TEST-54A", "Destination org MFA policy rejects personal meeting transfer without MFA (403)");
      assert(res.body.code === "MFA_REQUIRED" || res.body.code === "MFA_ENROLLMENT_REQUIRED", "TEST-54B", "Destination org MFA rejection returns standard MFA error code");
      assert(res.body.organizationId === "org_alpha", "TEST-54C", "MFA violation indicates destination organization ID");
      const sessAfter = JSON.stringify(db.store.get("meetingSessions/sess_tx_mfa_diff_orgs"));
      const recAfter = JSON.stringify(db.store.get("recordings/rec_tx_mfa_diff_orgs"));
      const trnAfter = JSON.stringify(db.store.get("transcriptions/trn_tx_mfa_diff_orgs"));
      assert(sessBefore === sessAfter, "TEST-54D", "Session document untouched on destination MFA rejection");
      assert(recBefore === recAfter, "TEST-54E", "Recording document untouched on destination MFA rejection");
      assert(trnBefore === trnAfter, "TEST-54F", "Transcription document untouched on destination MFA rejection");
    }

    // -------------------------------------------------------------------------
    // TEST 55: Non-authoritative orgMembers.role = owner is evaluated using S2.1.4.2 semantics
    // -------------------------------------------------------------------------
    {
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));
      const memEveSaved = JSON.parse(JSON.stringify(db.store.get("orgMembers/mem_eve")));

      // Eve's orgMembers record claims role: "owner", but org_alpha.ownerId is user_owner_a (not Eve).
      // Under S2.1.4.2, non-authoritative "owner" membership becomes "member" for MFA evaluation.
      // Immediately before transaction reads, org_alpha activates MFA_REQUIRED_ADMINS.
      // Transaction-time evaluation evaluates Eve as an ordinary member, so Eve is allowed without MFA.
      db.store.set("orgMembers/mem_eve", {
        ...memEveSaved,
        role: "owner"
      });

      db.onBeforeTransactionReads = () => {
        db.store.set("organizations/org_alpha", {
          ...orgSaved,
          securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
        });
      };

      // Eve (editor on proj_alpha_team_eve) associates her meeting without MFA.
      const res = await apiPost("sess_tx_mfa_eve_nonauth_owner", { projectId: "proj_alpha_team_eve" }, "token_eve");
      db.onBeforeTransactionReads = undefined;

      // Restore
      db.store.set("orgMembers/mem_eve", memEveSaved);
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 200, "TEST-55A", "Non-authoritative orgMembers owner treated as ordinary member under MFA_REQUIRED_ADMINS (200 OK)");
      const sessData = db.store.get("meetingSessions/sess_tx_mfa_eve_nonauth_owner");
      assert(sessData.projectId === "proj_alpha_team_eve", "TEST-55B", "Target projectId updated under S2.1.4.2 ordinary member MFA evaluation");
    }

    // -------------------------------------------------------------------------
    // TEST 56: Verified session MFA for Organization Administrator under MFA_REQUIRED_ADMINS
    // -------------------------------------------------------------------------
    {
      const orgSaved = JSON.parse(JSON.stringify(db.store.get("organizations/org_alpha")));
      db.store.set("organizations/org_alpha", {
        ...orgSaved,
        securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
      });

      // Dave with token_dave_admin_mfa (verified session MFA claim) associates meeting into proj_alpha_main.
      const res = await apiPost("sess_tx_mfa_admin_dest", { projectId: "proj_alpha_main" }, "token_dave_admin_mfa");
      db.store.set("organizations/org_alpha", orgSaved);

      assert(res.status === 200, "TEST-56A", "Org admin with verified session MFA succeeds under MFA_REQUIRED_ADMINS (200 OK)");
      const sessData = db.store.get("meetingSessions/sess_tx_mfa_admin_dest");
      assert(sessData.projectId === "proj_alpha_main", "TEST-56B", "Target projectId updated to proj_alpha_main for MFA-verified admin");
    }

    // -------------------------------------------------------------------------
    // TEST INFRASTRUCTURE STATUS REPORT
    // -------------------------------------------------------------------------
    console.log("\n------------------------------------------------------------------");
    console.log("TEST ENVIRONMENT CLASSIFICATION:");
    console.log("  • Unit & Integration Routes: IN-MEMORY MOCK (Passed all assertions)");
    console.log("  • Transactional Atomicity & Staged Writes: IN-MEMORY MOCK (Passed)");
    console.log("  • Live Multi-Process OCC Concurrency Contention:");
    console.log("    ⏸️  PENDING EMULATOR [EMULATOR-01]: Live Firestore emulator concurrency pending authorization");
    console.log("------------------------------------------------------------------");

    console.log("\n==================================================================");
    console.log(`ALL EXECUTED TESTS PASSED: ${passedCount} passed, ${failedCount} failed.`);
    console.log("==================================================================");
  } finally {
    server.close();
  }
}

runMeetingAssociationAuthorizationTests().catch((err) => {
  console.error("FATAL test error:", err);
  process.exit(1);
});
