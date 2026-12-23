/**
 * Security Remediation S2.1.1 Regression Test Suite
 *
 * Validates:
 * Recording association owner verification in DELETE /api/recordings/:id/projects/:projectId
 *
 * 1. Matching recording-owner UID — authorized under the existing project-membership conditions.
 * 2. Non-matching UID with matching email and email_verified: true — denied.
 * 3. Email-only legacy owner with matching email and email_verified: true — authorized under existing project-membership conditions.
 * 4. Email-only legacy owner with email_verified: false — denied.
 * 5. Email-only legacy owner with missing email_verified — denied.
 * 6. Email-only legacy owner with malformed email_verified: "true" — denied.
 * 7. Email-only legacy owner with a different email — denied.
 * 8. Project administrator retains the existing authorized path.
 * 9. Platform administrator retains the existing authorized path.
 * 10. Ordinary project member who is not the recording owner remains denied.
 *
 * Additional edge cases:
 * - Recording owner by UID who is not a member of the target project is denied.
 * - Non-matching UID cannot override present UID even with verified email.
 * - Safe handling of null, undefined, empty user/record inputs.
 * - Case-insensitive email normalization on valid verification claims.
 */

import {
  isVerifiedRecordingOwner,
  evaluateRecordingAssociationRemovalAuth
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
  console.log("🛡️  S2.1.1 — RECORDING ASSOCIATION OWNER VERIFICATION REGRESSION SUITE");
  console.log("================================================================================\n");

  // ============================================================================
  // SECTION 1: UNIT TESTS FOR isVerifiedRecordingOwner()
  // ============================================================================
  console.log("--- SECTION 1: isVerifiedRecordingOwner() Helper Unit Tests ---");

  // A. Matching recording-owner UID
  const recWithUid = { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" };
  assertTest(
    "1.1 isVerifiedRecordingOwner: Matching recording-owner UID succeeds authoritatively",
    isVerifiedRecordingOwner(recWithUid, { uid: "usr_owner_1", email: "owner1@corp.com", email_verified: false }) === true
  );

  // B. Non-matching UID with matching email and email_verified: true (MUST NOT OVERRIDE)
  assertTest(
    "1.2 isVerifiedRecordingOwner: Non-matching UID with matching verified email is strictly rejected",
    isVerifiedRecordingOwner(recWithUid, { uid: "usr_imposter", email: "owner1@corp.com", email_verified: true }) === false
  );

  // C. Record specifies owner UID, caller has no UID: fails closed
  assertTest(
    "1.3 isVerifiedRecordingOwner: Record has ownerId but caller lacks UID -> rejected",
    isVerifiedRecordingOwner(recWithUid, { email: "owner1@corp.com", email_verified: true }) === false
  );

  // D. Email-only legacy owner (record.userId absent) with email_verified: true
  const recLegacyEmail = { id: "rec_legacy", ownerEmail: "legacy@corp.com" };
  assertTest(
    "1.4 isVerifiedRecordingOwner: Email-only legacy owner with email_verified: true succeeds",
    isVerifiedRecordingOwner(recLegacyEmail, { uid: "usr_legacy", email: "legacy@corp.com", email_verified: true }) === true
  );

  // E. Email-only legacy owner with email_verified: false -> denied
  assertTest(
    "1.5 isVerifiedRecordingOwner: Email-only legacy owner with email_verified: false is denied",
    isVerifiedRecordingOwner(recLegacyEmail, { uid: "usr_legacy", email: "legacy@corp.com", email_verified: false }) === false
  );

  // F. Email-only legacy owner with missing email_verified -> denied
  assertTest(
    "1.6 isVerifiedRecordingOwner: Email-only legacy owner with missing email_verified is denied",
    isVerifiedRecordingOwner(recLegacyEmail, { uid: "usr_legacy", email: "legacy@corp.com" }) === false
  );

  // G. Email-only legacy owner with malformed verification claim: string "true" -> denied
  assertTest(
    "1.7a isVerifiedRecordingOwner: Malformed email_verified string 'true' is denied",
    isVerifiedRecordingOwner(recLegacyEmail, { uid: "usr_legacy", email: "legacy@corp.com", email_verified: "true" }) === false
  );

  // H. Email-only legacy owner with malformed verification claim: number 1 -> denied
  assertTest(
    "1.7b isVerifiedRecordingOwner: Malformed email_verified number 1 is denied",
    isVerifiedRecordingOwner(recLegacyEmail, { uid: "usr_legacy", email: "legacy@corp.com", email_verified: 1 }) === false
  );

  // I. Email-only legacy owner with different email -> denied
  assertTest(
    "1.8 isVerifiedRecordingOwner: Different email is denied even with email_verified: true",
    isVerifiedRecordingOwner(recLegacyEmail, { uid: "usr_other", email: "other@corp.com", email_verified: true }) === false
  );

  // J. Email comparison is case-insensitive when verified
  assertTest(
    "1.9 isVerifiedRecordingOwner: Case-insensitive email comparison succeeds when verified",
    isVerifiedRecordingOwner({ id: "rec_legacy_2", ownerEmail: "LEGACY@CORP.COM" }, { uid: "usr_legacy", email: "legacy@corp.com", email_verified: true }) === true
  );

  // K. Null, undefined, empty objects safely return false
  assertTest(
    "1.10 isVerifiedRecordingOwner: Null/undefined record or user safely returns false",
    isVerifiedRecordingOwner(null, { uid: "usr_1" }) === false &&
    isVerifiedRecordingOwner(recWithUid, null) === false &&
    isVerifiedRecordingOwner({}, {}) === false
  );

  // ============================================================================
  // SECTION 2: PRODUCTION ROUTE AUTHORIZATION DECISION MATRIX
  //            evaluateRecordingAssociationRemovalAuth()
  // ============================================================================
  console.log("\n--- SECTION 2: evaluateRecordingAssociationRemovalAuth() Matrix Tests ---");

  // Standard target project membership mock contexts
  const targetProjMemberContext = {
    hasAccess: true,
    role: "member",
    permissions: { canView: true, canComment: true, canEditContent: false, canDelete: false }
  };

  const targetProjAdminContext = {
    hasAccess: true,
    role: "admin",
    permissions: { canView: true, canComment: true, canEditContent: true, canDelete: true }
  };

  const targetProjOwnerContext = {
    hasAccess: true,
    role: "owner",
    permissions: { canView: true, canComment: true, canEditContent: true, canDelete: true }
  };

  const nonMemberTargetProjContext = {
    hasAccess: false,
    role: null,
    permissions: { canView: false, canComment: false, canEditContent: false, canDelete: false }
  };

  // Case 1: Matching recording-owner UID — authorized under existing project-membership conditions
  const c1 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_owner_1", email: "owner1@corp.com" },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.1 Case 1: Matching recording-owner UID who is target project member -> AUTHORIZED",
    c1.authorized === true && c1.isOwner === true && c1.isTargetProjMember === true
  );

  // Case 1b: Matching recording-owner UID who is NOT a member of target project -> DENIED
  const c1b = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_owner_1", email: "owner1@corp.com" },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    nonMemberTargetProjContext
  );
  assertTest(
    "2.1b Case 1b: Recording owner who is NOT target project member -> DENIED with membership reason",
    c1b.authorized === false &&
    c1b.isOwner === true &&
    c1b.isTargetProjMember === false &&
    c1b.denialReason === "Recording owner must be a member of the target project to remove association."
  );

  // Case 2: Non-matching UID with matching email and email_verified: true — DENIED
  const c2 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_attacker", email: "owner1@corp.com", email_verified: true },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.2 Case 2: Non-matching UID with matching verified email -> DENIED (UID cannot be overridden)",
    c2.authorized === false && c2.isOwner === false
  );

  // Case 3: Email-only legacy owner with matching email and email_verified: true — authorized under existing project-membership conditions
  const c3 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_legacy", email: "legacy@corp.com", email_verified: true },
    { id: "rec_legacy", ownerEmail: "legacy@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.3 Case 3: Email-only legacy owner with email_verified: true and target project membership -> AUTHORIZED",
    c3.authorized === true && c3.isOwner === true && c3.isTargetProjMember === true
  );

  // Case 3b: Email-only legacy owner with email_verified: true but NOT target project member -> DENIED
  const c3b = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_legacy", email: "legacy@corp.com", email_verified: true },
    { id: "rec_legacy", ownerEmail: "legacy@corp.com" },
    nonMemberTargetProjContext
  );
  assertTest(
    "2.3b Case 3b: Email-only legacy owner without target project membership -> DENIED with membership reason",
    c3b.authorized === false &&
    c3b.isOwner === true &&
    c3b.denialReason === "Recording owner must be a member of the target project to remove association."
  );

  // Case 4: Email-only legacy owner with email_verified: false — DENIED
  const c4 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_legacy", email: "legacy@corp.com", email_verified: false },
    { id: "rec_legacy", ownerEmail: "legacy@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.4 Case 4: Email-only legacy owner with email_verified: false -> DENIED",
    c4.authorized === false && c4.isOwner === false
  );

  // Case 5: Email-only legacy owner with missing email_verified — DENIED
  const c5 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_legacy", email: "legacy@corp.com" },
    { id: "rec_legacy", ownerEmail: "legacy@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.5 Case 5: Email-only legacy owner with missing email_verified -> DENIED",
    c5.authorized === false && c5.isOwner === false
  );

  // Case 6: Email-only legacy owner with malformed email_verified: "true" — DENIED
  const c6 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_legacy", email: "legacy@corp.com", email_verified: "true" },
    { id: "rec_legacy", ownerEmail: "legacy@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.6 Case 6: Email-only legacy owner with malformed string 'true' -> DENIED",
    c6.authorized === false && c6.isOwner === false
  );

  // Case 7: Email-only legacy owner with a different email — DENIED
  const c7 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_other", email: "other@corp.com", email_verified: true },
    { id: "rec_legacy", ownerEmail: "legacy@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.7 Case 7: Email-only legacy owner with different email -> DENIED",
    c7.authorized === false && c7.isOwner === false
  );

  // Case 8: Project administrator retains the existing authorized path
  const c8Admin = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_proj_admin", email: "admin@corp.com" },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    targetProjAdminContext
  );
  assertTest(
    "2.8a Case 8: Target project administrator retains authorized path",
    c8Admin.authorized === true && c8Admin.isTargetProjAdmin === true
  );

  const c8Owner = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_proj_owner", email: "projowner@corp.com" },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    targetProjOwnerContext
  );
  assertTest(
    "2.8b Case 8: Target project owner retains authorized path",
    c8Owner.authorized === true && c8Owner.isTargetProjAdmin === true
  );

  // Case 9: Platform administrator retains the existing authorized path
  const c9 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_platform_admin", email: "sysadmin@echonote.ai", platform_admin: true },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    nonMemberTargetProjContext // Even if not member of target project!
  );
  assertTest(
    "2.9 Case 9: Platform administrator retains unconditional authorized path",
    c9.authorized === true && c9.isPlatformAdmin === true
  );

  // Case 10: Ordinary project member who is not the recording owner remains denied
  const c10 = evaluateRecordingAssociationRemovalAuth(
    { uid: "usr_ordinary_member", email: "member@corp.com" },
    { id: "rec_1", userId: "usr_owner_1", ownerEmail: "owner1@corp.com" },
    targetProjMemberContext
  );
  assertTest(
    "2.10 Case 10: Ordinary project member who is not recording owner -> DENIED",
    c10.authorized === false &&
    c10.isOwner === false &&
    c10.isTargetProjAdmin === false &&
    c10.isPlatformAdmin === false &&
    c10.denialReason === "Only project administrators or project members who own the recording can remove this association."
  );

  // ============================================================================
  // SUMMARY
  // ============================================================================
  console.log("\n================================================================================");
  console.log(`📊 S2.1.1 TEST RESULTS: ${passedCount} PASSED, ${failedCount} FAILED (TOTAL: ${passedCount + failedCount})`);
  console.log("================================================================================\n");

  if (failedCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error("Test execution fatal error:", err);
  process.exit(1);
});
