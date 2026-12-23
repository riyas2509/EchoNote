/**
 * Security Remediation S2.1.2 Regression Test Suite
 *
 * Validates:
 * Transaction-Level Authorization Revalidation in DELETE /api/recordings/:id/projects/:projectId
 *
 * Requirements:
 * 1. Owner UID remains unchanged: authorized operation succeeds.
 * 2. Owner UID changes between preflight authorization and transaction read: operation is denied.
 * 3. Owner UID becomes mismatched while email still matches: operation is denied.
 * 4. Legacy record with no usable owner UID and verified matching email: existing permitted behavior remains.
 * 5. Legacy record with missing, false, or malformed email_verified: denied.
 * 6. Target project association disappears before transaction execution: denied or safely handled as an idempotent no-op.
 * 7. Project-admin and platform-admin behavior remains unchanged.
 * 8. Transaction abort or authorization failure causes no partial mutation.
 * 9. All reads occur before writes.
 */

import {
  isVerifiedRecordingOwner,
  evaluateRecordingAssociationRemovalAuth,
  revalidateRecordingAssociationRemovalTxn
} from "../middleware/auth.ts";

let passedCount = 0;
let failedCount = 0;

function assertTest(name: string, condition: boolean, extraInfo?: any) {
  if (condition) {
    passedCount++;
    console.log(`  ✅ PASS: ${name}`);
  } else {
    failedCount++;
    console.error(`  ❌ FAIL: ${name}`);
    if (extraInfo !== undefined) {
      console.error(`     Details:`, extraInfo);
    }
  }
}

async function runAllTests() {
  console.log("\n================================================================================");
  console.log("🛡️  S2.1.2 — TRANSACTION-LEVEL AUTHORIZATION REVALIDATION REGRESSION SUITE");
  console.log("================================================================================\n");

  // ============================================================================
  // SECTION 1: HELPER-LEVEL UNIT TESTS FOR revalidateRecordingAssociationRemovalTxn()
  // ============================================================================
  console.log("--- SECTION 1: revalidateRecordingAssociationRemovalTxn() Helper Unit Tests ---");

  const validMemberAccess = {
    hasAccess: true,
    role: "viewer",
    permissions: { canView: true, canEditContent: false }
  };

  const projectAdminAccess = {
    hasAccess: true,
    role: "admin",
    permissions: { canView: true, canEditContent: true }
  };

  const noProjectAccess = {
    hasAccess: false,
    role: null,
    permissions: null
  };

  // Case 1.1: Owner UID unchanged, target project associated
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    const snapshotData = {
      userId: "usr_alice",
      ownerEmail: "alice@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", caller.email);
    assertTest("1.1 Owner UID unchanged & project associated: authorized=true, wasAssociated=true",
      res.authorized === true && res.wasAssociated === true && res.isOwner === true
    );
  }

  // Case 1.2: Owner UID changes in snapshot to another user (TOCTOU race)
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    // Preflight had userId: "usr_alice", but transaction snapshot now has userId: "usr_bob"
    const snapshotData = {
      userId: "usr_bob",
      ownerEmail: "bob@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", caller.email);
    assertTest("1.2 Owner UID changed in snapshot to different user: authorized=false",
      res.authorized === false && res.isOwner === false && res.denialReason !== undefined
    );
  }

  // Case 1.3: Owner UID became mismatched while caller email still matches snapshot ownerEmail
  {
    const caller = { uid: "usr_alice", email: "shared@example.com", email_verified: true };
    // Snapshot has a distinct owner UID ("usr_bob") but ownerEmail is "shared@example.com"
    const snapshotData = {
      userId: "usr_bob",
      ownerEmail: "shared@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", caller.email);
    assertTest("1.3 Owner UID mismatched while email matches: email cannot override present UID -> authorized=false",
      res.authorized === false && res.isOwner === false
    );
  }

  // Case 1.4: Legacy record with no usable owner UID, matching email, and email_verified: true
  {
    const caller = { uid: "usr_legacy", email: "legacy@example.com", email_verified: true };
    const snapshotData = {
      ownerEmail: "legacy@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", caller.email);
    assertTest("1.4 Legacy record (no UID) with email_verified: true: authorized=true, wasAssociated=true",
      res.authorized === true && res.wasAssociated === true && res.isOwner === true
    );
  }

  // Case 1.5a: Legacy record with email_verified: false -> denied
  {
    const caller = { uid: "usr_legacy", email: "legacy@example.com", email_verified: false };
    const snapshotData = {
      ownerEmail: "legacy@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", caller.email);
    assertTest("1.5a Legacy record with email_verified: false: authorized=false",
      res.authorized === false && res.isOwner === false
    );
  }

  // Case 1.5b: Legacy record with missing email_verified -> denied
  {
    const caller = { uid: "usr_legacy", email: "legacy@example.com" };
    const snapshotData = {
      ownerEmail: "legacy@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", "legacy@example.com");
    assertTest("1.5b Legacy record with missing email_verified: authorized=false",
      res.authorized === false && res.isOwner === false
    );
  }

  // Case 1.5c: Legacy record with string "true" email_verified -> denied
  {
    const caller = { uid: "usr_legacy", email: "legacy@example.com", email_verified: "true" };
    const snapshotData = {
      ownerEmail: "legacy@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", "legacy@example.com");
    assertTest("1.5c Legacy record with malformed 'true' string: authorized=false",
      res.authorized === false && res.isOwner === false
    );
  }

  // Case 1.5d: Legacy record with number 1 email_verified -> denied
  {
    const caller = { uid: "usr_legacy", email: "legacy@example.com", email_verified: 1 };
    const snapshotData = {
      ownerEmail: "legacy@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_secondary"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", "legacy@example.com");
    assertTest("1.5d Legacy record with numeric 1 email_verified: authorized=false",
      res.authorized === false && res.isOwner === false
    );
  }

  // Case 1.6: Target project association disappears before transaction execution
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    // Project association was removed concurrently: neither projectId nor projectIds contains "proj_secondary"
    const snapshotData = {
      userId: "usr_alice",
      ownerEmail: "alice@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_secondary", caller.email);
    assertTest("1.6 Target project association missing in snapshot: authorized=true, wasAssociated=false",
      res.authorized === true && res.wasAssociated === false && res.isOwner === true
    );
  }

  // Case 1.7: Project Admin authorized path remains intact even when not recording owner
  {
    const caller = { uid: "usr_proj_admin", email: "admin@example.com", email_verified: true };
    const snapshotData = {
      userId: "usr_someone_else",
      ownerEmail: "someone@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_target"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, projectAdminAccess, "proj_target", caller.email);
    assertTest("1.7 Project admin authorized path: authorized=true, isTargetProjAdmin=true, wasAssociated=true",
      res.authorized === true && res.isTargetProjAdmin === true && res.wasAssociated === true && res.isOwner === false
    );
  }

  // Case 1.8: Platform Admin authorized path remains intact even without project membership
  {
    const caller = { uid: "usr_platform_admin", email: "super@example.com", platform_admin: true };
    const snapshotData = {
      userId: "usr_someone_else",
      ownerEmail: "someone@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_target"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, noProjectAccess, "proj_target", caller.email);
    assertTest("1.8 Platform admin authorized path: authorized=true, isPlatformAdmin=true, wasAssociated=true",
      res.authorized === true && res.isPlatformAdmin === true && res.wasAssociated === true
    );
  }

  // Case 1.9: Ordinary project member who is not recording owner: denied
  {
    const caller = { uid: "usr_ordinary_member", email: "member@example.com", email_verified: true };
    const snapshotData = {
      userId: "usr_owner",
      ownerEmail: "owner@example.com",
      projectId: "proj_main",
      projectIds: ["proj_main", "proj_target"]
    };
    const res = revalidateRecordingAssociationRemovalTxn(caller, snapshotData, validMemberAccess, "proj_target", caller.email);
    assertTest("1.9 Ordinary project member non-owner: authorized=false",
      res.authorized === false && res.isOwner === false && res.isTargetProjAdmin === false && res.isPlatformAdmin === false
    );
  }

  // ============================================================================
  // SECTION 2: TRANSACTION EXECUTION, READS-BEFORE-WRITES, & ATOMICITY TESTS
  // ============================================================================
  console.log("\n--- SECTION 2: Transactional Simulation & Invariant Verification ---");

  /**
   * Mock Transaction harness to verify:
   * 1. Read-before-write ordering invariant enforced by Firestore
   * 2. Revalidation before mutation
   * 3. Clean abort without partial mutations on authorization denial
   * 4. Idempotent no-op when association already removed
   */
  interface OperationLog {
    type: "get" | "update";
    ref: string;
    data?: any;
  }

  class MockTransactionSimulator {
    public operations: OperationLog[] = [];
    public writesCommitted = false;
    private hasWritten = false;

    constructor(
      private recDocData: any,
      private trnDocData: any
    ) {}

    async get(ref: { id: string; path: string }) {
      if (this.hasWritten) {
        throw new Error("FIRESTORE_VIOLATION: Firestore transactions require all reads to be executed before any writes.");
      }
      this.operations.push({ type: "get", ref: ref.path });
      if (ref.path.startsWith("recordings/")) {
        return {
          exists: this.recDocData !== null,
          data: () => this.recDocData
        };
      }
      if (ref.path.startsWith("transcriptions/")) {
        return {
          exists: this.trnDocData !== null,
          data: () => this.trnDocData
        };
      }
      return { exists: false, data: () => null };
    }

    update(ref: { id: string; path: string }, updates: any) {
      this.hasWritten = true;
      this.operations.push({ type: "update", ref: ref.path, data: updates });
    }
  }

  // Helper simulating the exact transaction logic in DELETE /api/recordings/:id/projects/:projectId
  async function simulateRouteTransaction(
    caller: any,
    targetProjAccess: any,
    targetProjectId: string,
    initialRecSnapshot: any,
    initialTrnSnapshot: any
  ) {
    const txn = new MockTransactionSimulator(initialRecSnapshot, initialTrnSnapshot);
    const recRef = { id: "rec_123", path: "recordings/rec_123" };
    const trnRef = { id: "rec_123", path: "transcriptions/rec_123" };

    let wasAssociated = false;
    let wasPrimary = false;
    let updatedRecord: any = null;
    let newPrimaryProjectId: string | null = null;
    let remainingProjectIds: string[] = [];

    // Transaction execution
    const runTxn = async (t: MockTransactionSimulator) => {
      // 1. Reads must happen before writes
      const docSnap = await t.get(recRef);
      if (!docSnap.exists) {
        throw new Error("RECORDING_NOT_FOUND");
      }
      const trnSnap = await t.get(trnRef);

      const data = docSnap.data() || {};

      // 2. Revalidate authorization against snapshot
      const txnAuth = revalidateRecordingAssociationRemovalTxn(
        caller,
        data,
        targetProjAccess,
        targetProjectId,
        (caller.email || "").toLowerCase().trim()
      );

      if (!txnAuth.authorized) {
        const authErr: any = new Error("TXN_AUTH_DENIED");
        authErr.denialReason = txnAuth.denialReason;
        throw authErr;
      }

      wasAssociated = txnAuth.wasAssociated;

      // 3. Idempotent no-op if not associated
      if (!wasAssociated) {
        updatedRecord = {
          ...data,
          id: "rec_123"
        };
        return;
      }

      wasPrimary = (data.projectId === targetProjectId);

      let currentProjectIds: string[] = [];
      if (data.projectId && typeof data.projectId === 'string' && data.projectId.trim()) {
        currentProjectIds.push(data.projectId.trim());
      }
      if (Array.isArray(data.projectIds)) {
        for (const pid of data.projectIds) {
          if (typeof pid === 'string' && pid.trim() && !currentProjectIds.includes(pid.trim())) {
            currentProjectIds.push(pid.trim());
          }
        }
      }

      const newProjectIds = currentProjectIds.filter(pid => pid !== targetProjectId);
      remainingProjectIds = newProjectIds;

      const updates: any = {
        projectIds: newProjectIds,
        updatedAt: "SERVER_TIMESTAMP"
      };

      if (wasPrimary) {
        if (newProjectIds.length > 0) {
          newPrimaryProjectId = newProjectIds[0];
          updates.projectId = newPrimaryProjectId;
        } else {
          newPrimaryProjectId = null;
          updates.projectId = null;
          updates.group = "General";
        }
      } else {
        newPrimaryProjectId = data.projectId || null;
      }

      t.update(recRef, updates);
      if (trnSnap.exists) {
        t.update(trnRef, updates);
      }

      updatedRecord = {
        ...data,
        ...updates,
        id: "rec_123"
      };
    };

    try {
      await runTxn(txn);
      txn.writesCommitted = true;
      return {
        status: 200,
        wasAssociated,
        wasPrimary,
        updatedRecord,
        newPrimaryProjectId,
        operations: txn.operations
      };
    } catch (err: any) {
      if (err?.message === "TXN_AUTH_DENIED") {
        return {
          status: 403,
          error: "Forbidden",
          denialReason: err.denialReason,
          operations: txn.operations
        };
      }
      if (err?.message === "RECORDING_NOT_FOUND") {
        return {
          status: 404,
          error: "Not Found",
          operations: txn.operations
        };
      }
      throw err;
    }
  }

  // Test 2.1: Owner UID unchanged -> transaction succeeds, reads precede writes
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    const recData = {
      userId: "usr_alice",
      ownerEmail: "alice@example.com",
      projectId: "proj_alpha",
      projectIds: ["proj_alpha", "proj_beta"]
    };
    const trnData = { ...recData };

    const result = await simulateRouteTransaction(caller, validMemberAccess, "proj_beta", recData, trnData);
    assertTest("2.1a Unchanged Owner UID: transaction returns 200 and wasAssociated=true",
      result.status === 200 && result.wasAssociated === true
    );

    // Verify read-before-write ordering
    const opTypes = result.operations.map(o => o.type);
    assertTest("2.1b Invariant: All reads occur before any writes",
      opTypes[0] === "get" && opTypes[1] === "get" && opTypes[2] === "update" && opTypes[3] === "update"
    );
  }

  // Test 2.2: TOCTOU race: Owner UID changes in snapshot -> transaction aborts with 403, zero writes
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    // Preflight had "usr_alice", but transaction snapshot has "usr_charlie"
    const changedRecData = {
      userId: "usr_charlie",
      ownerEmail: "charlie@example.com",
      projectId: "proj_alpha",
      projectIds: ["proj_alpha", "proj_beta"]
    };
    const trnData = { ...changedRecData };

    const result = await simulateRouteTransaction(caller, validMemberAccess, "proj_beta", changedRecData, trnData);
    assertTest("2.2a TOCTOU race: Owner UID changed at transaction read -> returns 403 Forbidden",
      result.status === 403 && result.error === "Forbidden"
    );

    const updateOps = result.operations.filter(o => o.type === "update");
    assertTest("2.2b TOCTOU race: Zero transaction updates executed on authorization failure",
      updateOps.length === 0
    );
  }

  // Test 2.3: TOCTOU race: Owner UID became mismatched while caller email still matches snapshot ownerEmail
  {
    const caller = { uid: "usr_alice", email: "shared@example.com", email_verified: true };
    const snapshotWithMismatch = {
      userId: "usr_charlie", // Mismatched UID
      ownerEmail: "shared@example.com", // Email matches, but cannot override present UID
      projectId: "proj_alpha",
      projectIds: ["proj_alpha", "proj_beta"]
    };

    const result = await simulateRouteTransaction(caller, validMemberAccess, "proj_beta", snapshotWithMismatch, snapshotWithMismatch);
    assertTest("2.3 Mismatched owner UID with matching email: returns 403, zero writes",
      result.status === 403 && result.operations.filter(o => o.type === "update").length === 0
    );
  }

  // Test 2.4: Target project association disappears before transaction (concurrent deletion)
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    // Concurrently removed: "proj_beta" is no longer in projectIds or projectId
    const snapshotWithoutAssoc = {
      userId: "usr_alice",
      ownerEmail: "alice@example.com",
      projectId: "proj_alpha",
      projectIds: ["proj_alpha"]
    };

    const result = await simulateRouteTransaction(caller, validMemberAccess, "proj_beta", snapshotWithoutAssoc, snapshotWithoutAssoc);
    assertTest("2.4a Concurrently removed project association: returns 200 with wasAssociated=false",
      result.status === 200 && result.wasAssociated === false
    );

    const updateOps = result.operations.filter(o => o.type === "update");
    assertTest("2.4b Concurrently removed project association: treated as idempotent no-op (zero writes)",
      updateOps.length === 0
    );
  }

  // Test 2.5: Primary project removed -> newPrimaryProjectId promoted
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    const recData = {
      userId: "usr_alice",
      ownerEmail: "alice@example.com",
      projectId: "proj_alpha",
      projectIds: ["proj_alpha", "proj_gamma"]
    };
    const trnData = { ...recData };

    const result = await simulateRouteTransaction(caller, validMemberAccess, "proj_alpha", recData, trnData);
    assertTest("2.5 Primary project removed: next project promoted (proj_gamma)",
      result.status === 200 && result.wasPrimary === true && result.newPrimaryProjectId === "proj_gamma"
    );
  }

  // Test 2.6: Sole project removed -> reverted to General
  {
    const caller = { uid: "usr_alice", email: "alice@example.com", email_verified: true };
    const recData = {
      userId: "usr_alice",
      ownerEmail: "alice@example.com",
      projectId: "proj_only",
      projectIds: ["proj_only"]
    };
    const trnData = { ...recData };

    const result = await simulateRouteTransaction(caller, validMemberAccess, "proj_only", recData, trnData);
    assertTest("2.6 Sole project removed: reverted to General group",
      result.status === 200 && result.wasPrimary === true && result.newPrimaryProjectId === null && result.updatedRecord.group === "General"
    );
  }

  // Test 2.7: Target project admin succeeds even when not recording owner
  {
    const caller = { uid: "usr_target_admin", email: "admin@example.com", email_verified: true };
    const recData = {
      userId: "usr_other",
      ownerEmail: "other@example.com",
      projectId: "proj_alpha",
      projectIds: ["proj_alpha", "proj_target"]
    };
    const trnData = { ...recData };

    const result = await simulateRouteTransaction(caller, projectAdminAccess, "proj_target", recData, trnData);
    assertTest("2.7 Target project admin succeeds in transaction mutation",
      result.status === 200 && result.wasAssociated === true && result.operations.filter(o => o.type === "update").length === 2
    );
  }

  // Test 2.8: Platform admin succeeds even when not recording owner and not target project member
  {
    const caller = { uid: "usr_platform_admin", email: "admin@corp.com", platform_admin: true };
    const recData = {
      userId: "usr_other",
      ownerEmail: "other@example.com",
      projectId: "proj_alpha",
      projectIds: ["proj_alpha", "proj_target"]
    };
    const trnData = { ...recData };

    const result = await simulateRouteTransaction(caller, noProjectAccess, "proj_target", recData, trnData);
    assertTest("2.8 Platform admin succeeds in transaction mutation",
      result.status === 200 && result.wasAssociated === true && result.operations.filter(o => o.type === "update").length === 2
    );
  }

  // ============================================================================
  // SUMMARY
  // ============================================================================
  console.log("\n================================================================================");
  console.log(`TEST RESULTS: ${passedCount} passed, ${failedCount} failed`);
  console.log("================================================================================\n");

  if (failedCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error("Test execution fatal error:", err);
  process.exit(1);
});
