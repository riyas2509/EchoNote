/**
 * Security Remediation S2.1 Regression Test Suite
 *
 * Validates:
 * 1. Recording-owner MFA enforcement in authorizeRecordingAccess()
 *    - Eliminates the direct owner bypass that skipped organization MFA evaluation.
 *    - Ensures organization MFA policy is enforced before granting supervisory access.
 * 2. Strict verified-email check (email_verified === true) for organization ownership fallback
 *    - UID-based ownership remains authoritative.
 *    - Email-based ownership fallback requires authenticated Firebase token with email_verified === true.
 *    - Missing, false, or malformed email_verified claims are rejected (fail closed).
 *    - Email comparisons are normalized and case-insensitive.
 *    - When UID is available but does not match, email fallback is rejected.
 * 3. Enforces these rules across:
 *    - isVerifiedOrgOwner()
 *    - checkOrgAccess()
 *    - requireOrgRole()
 *    - authorizeRecordingAccess()
 */

import {
  isVerifiedOrgOwner,
  isUserEmailVerified,
  normalizeEmail,
  checkOrgAccess,
  requireOrgRole,
  authorizeRecordingAccess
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

// In-memory mock Firestore database helper
function createMockDb(initialDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [key, val] of Object.entries(initialDocs)) {
    store.set(key, JSON.parse(JSON.stringify(val)));
  }

  function createQuery(collName: string, filters: Array<{ field: string; op: string; val: any }> = []) {
    return {
      where: (field: string, op: string, val: any) => {
        return createQuery(collName, [...filters, { field, op, val }]);
      },
      limit: (_n: number) => ({
        get: async () => {
          let docs: any[] = [];
          for (const [key, val] of store.entries()) {
            if (key.startsWith(`${collName}/`)) {
              let match = true;
              for (const f of filters) {
                const itemVal = val[f.field];
                if (f.op === '==') {
                  if (typeof itemVal === 'string' && typeof f.val === 'string') {
                    if (itemVal.toLowerCase() !== f.val.toLowerCase()) match = false;
                  } else if (itemVal !== f.val) {
                    match = false;
                  }
                }
              }
              if (match) {
                docs.push({
                  id: key.split('/')[1],
                  data: () => JSON.parse(JSON.stringify(val))
                });
              }
            }
          }
          return {
            empty: docs.length === 0,
            docs: docs.slice(0, _n)
          };
        }
      }),
      get: async () => {
        let docs: any[] = [];
        for (const [key, val] of store.entries()) {
          if (key.startsWith(`${collName}/`)) {
            let match = true;
            for (const f of filters) {
              const itemVal = val[f.field];
              if (f.op === '==') {
                if (typeof itemVal === 'string' && typeof f.val === 'string') {
                  if (itemVal.toLowerCase() !== f.val.toLowerCase()) match = false;
                } else if (itemVal !== f.val) {
                  match = false;
                }
              }
            }
            if (match) {
              docs.push({
                id: key.split('/')[1],
                data: () => JSON.parse(JSON.stringify(val))
              });
            }
          }
        }
        return {
          empty: docs.length === 0,
          docs
        };
      }
    };
  }

  return {
    store,
    collection: (collName: string) => {
      const q = createQuery(collName);
      return {
        ...q,
        doc: (docId: string) => ({
          get: async () => {
            const key = `${collName}/${docId}`;
            const exists = store.has(key);
            const val = store.get(key);
            return {
              id: docId,
              exists,
              data: () => (exists ? JSON.parse(JSON.stringify(val)) : undefined)
            };
          }
        })
      };
    }
  } as any;
}

async function runAllTests() {
  console.log("\n================================================================================");
  console.log("🛡️  SECURITY REMEDIATION S2.1 REGRESSION TEST SUITE");
  console.log("================================================================================\n");

  // ============================================================================
  // SECTION 1: UNIT TESTS FOR isUserEmailVerified & isVerifiedOrgOwner
  // ============================================================================
  console.log("--- SECTION 1: isUserEmailVerified & isVerifiedOrgOwner Unit Tests ---");

  // Email verification claim parsing
  assertTest("1.1 isUserEmailVerified: true boolean claim succeeds", isUserEmailVerified({ email_verified: true }) === true);
  assertTest("1.2 isUserEmailVerified: nested token claim with true boolean succeeds", isUserEmailVerified({ token: { email_verified: true } }) === true);
  assertTest("1.3 isUserEmailVerified: claims object with true boolean succeeds", isUserEmailVerified({ claims: { email_verified: true } }) === true);
  assertTest("1.4 isUserEmailVerified: false boolean is rejected", isUserEmailVerified({ email_verified: false }) === false);
  assertTest("1.5 isUserEmailVerified: missing claim (undefined) is rejected", isUserEmailVerified({}) === false);
  assertTest("1.6 isUserEmailVerified: malformed string 'true' is rejected", isUserEmailVerified({ email_verified: "true" }) === false);
  assertTest("1.7 isUserEmailVerified: malformed number 1 is rejected", isUserEmailVerified({ email_verified: 1 }) === false);
  assertTest("1.8 isUserEmailVerified: malformed object is rejected", isUserEmailVerified({ email_verified: {} }) === false);
  assertTest("1.9 isUserEmailVerified: null/undefined user safely returns false", isUserEmailVerified(null) === false && isUserEmailVerified(undefined) === false);

  // UID-based ownership authoritative
  const orgWithUid = { id: "org1", ownerId: "usr_alice", ownerEmail: "alice@acme.com" };
  assertTest("1.10 isVerifiedOrgOwner: UID match establishes ownership authoritatively",
    isVerifiedOrgOwner(orgWithUid, { uid: "usr_alice", email: "alice@acme.com", email_verified: false }) === true
  );

  // UID available but does not match: do not fall back to email
  assertTest("1.11 isVerifiedOrgOwner: UID mismatch NEVER falls back to email even if email_verified: true",
    isVerifiedOrgOwner(orgWithUid, { uid: "usr_attacker", email: "alice@acme.com", email_verified: true }) === false
  );

  // Org specifies ownerId, caller has no UID: fails closed
  assertTest("1.12 isVerifiedOrgOwner: Org specifies ownerId but caller lacks UID -> rejected",
    isVerifiedOrgOwner(orgWithUid, { email: "alice@acme.com", email_verified: true }) === false
  );

  // Owner identified only by email (orgData.ownerId is not set)
  const orgEmailOnly = { id: "org2", ownerEmail: "bob@acme.com" };
  assertTest("1.13 isVerifiedOrgOwner: Email-only org with email_verified: true succeeds",
    isVerifiedOrgOwner(orgEmailOnly, { uid: "usr_bob", email: "bob@acme.com", email_verified: true }) === true
  );
  assertTest("1.14 isVerifiedOrgOwner: Email-only org with email_verified: false is denied",
    isVerifiedOrgOwner(orgEmailOnly, { uid: "usr_bob", email: "bob@acme.com", email_verified: false }) === false
  );
  assertTest("1.15 isVerifiedOrgOwner: Email-only org with missing email_verified is denied",
    isVerifiedOrgOwner(orgEmailOnly, { uid: "usr_bob", email: "bob@acme.com" }) === false
  );
  assertTest("1.16 isVerifiedOrgOwner: Email-only org with malformed email_verified string is denied",
    isVerifiedOrgOwner(orgEmailOnly, { uid: "usr_bob", email: "bob@acme.com", email_verified: "true" }) === false
  );
  assertTest("1.17 isVerifiedOrgOwner: Email comparison is case-insensitive when verified",
    isVerifiedOrgOwner({ id: "org3", ownerEmail: "Owner@Acme.COM" }, { uid: "usr_c", email: "owner@acme.com", email_verified: true }) === true
  );
  assertTest("1.18 isVerifiedOrgOwner: Different email is denied even if verified",
    isVerifiedOrgOwner(orgEmailOnly, { uid: "usr_other", email: "other@acme.com", email_verified: true }) === false
  );

  // ============================================================================
  // SECTION 2: checkOrgAccess() VERIFICATION
  // ============================================================================
  console.log("\n--- SECTION 2: checkOrgAccess() Ownership & MFA Enforcement ---");

  const dbCheckOrg = createMockDb({
    "organizations/org_uid_mfa_opt": {
      id: "org_uid_mfa_opt",
      ownerId: "usr_owner_1",
      ownerEmail: "owner1@acme.com",
      securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
    },
    "organizations/org_uid_mfa_req": {
      id: "org_uid_mfa_req",
      ownerId: "usr_owner_1",
      ownerEmail: "owner1@acme.com",
      securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
    },
    "organizations/org_email_only": {
      id: "org_email_only",
      ownerEmail: "emailowner@acme.com",
      securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
    },
    "organizations/org_email_only_opt": {
      id: "org_email_only_opt",
      ownerEmail: "emailowner@acme.com",
      securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
    },
    "orgMembers/usr_member_1_org_uid_mfa_req": {
      orgId: "org_uid_mfa_req",
      userId: "usr_member_1",
      email: "member1@acme.com",
      role: "member",
      status: "active"
    }
  });

  // 1. Organization owner identified by UID, MFA not required: access succeeds
  const res1 = await checkOrgAccess(
    dbCheckOrg,
    "owner1@acme.com",
    "org_uid_mfa_opt",
    ["owner"],
    { uid: "usr_owner_1", email: "owner1@acme.com" }
  );
  assertTest(
    "2.1 checkOrgAccess: Owner by UID, MFA optional -> access succeeds",
    res1.hasAccess === true && res1.isOwner === true && res1.role === "owner"
  );

  // 2. Organization owner identified by UID, MFA required but session not MFA-verified: access is denied
  const res2 = await checkOrgAccess(
    dbCheckOrg,
    "owner1@acme.com",
    "org_uid_mfa_req",
    ["owner"],
    { uid: "usr_owner_1", email: "owner1@acme.com", firebase: { sign_in_provider: "password" } }
  );
  assertTest(
    "2.2 checkOrgAccess: Owner by UID, MFA required, unverified session -> access denied",
    res2.hasAccess === false && res2.isOwner === true && res2.mfaRequired === true
  );

  // 3. Organization owner identified by UID, MFA required and session MFA-verified: access succeeds
  const res3 = await checkOrgAccess(
    dbCheckOrg,
    "owner1@acme.com",
    "org_uid_mfa_req",
    ["owner"],
    { uid: "usr_owner_1", email: "owner1@acme.com", firebase: { sign_in_second_factor: "totp" } }
  );
  assertTest(
    "2.3 checkOrgAccess: Owner by UID, MFA required, session MFA-verified -> access succeeds",
    res3.hasAccess === true && res3.isOwner === true && res3.role === "owner"
  );

  // 4. Owner identified only by email with email_verified: true: recognized, subject to MFA
  const res4Opt = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only_opt",
    ["owner"],
    { uid: "usr_email_owner", email: "emailowner@acme.com", email_verified: true }
  );
  assertTest(
    "2.4a checkOrgAccess: Email-only owner with email_verified: true, MFA optional -> access succeeds",
    res4Opt.hasAccess === true && res4Opt.isOwner === true && res4Opt.role === "owner"
  );

  const res4ReqNoMfa = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only",
    ["owner"],
    { uid: "usr_email_owner", email: "emailowner@acme.com", email_verified: true, firebase: { sign_in_provider: "password" } }
  );
  assertTest(
    "2.4b checkOrgAccess: Email-only owner with email_verified: true, MFA required, no 2FA session -> denied with mfaRequired",
    res4ReqNoMfa.hasAccess === false && res4ReqNoMfa.isOwner === true && res4ReqNoMfa.mfaRequired === true
  );

  const res4ReqWithMfa = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only",
    ["owner"],
    { uid: "usr_email_owner", email: "emailowner@acme.com", email_verified: true, firebase: { sign_in_second_factor: "totp" } }
  );
  assertTest(
    "2.4c checkOrgAccess: Email-only owner with email_verified: true, MFA required, session MFA verified -> access succeeds",
    res4ReqWithMfa.hasAccess === true && res4ReqWithMfa.isOwner === true && res4ReqWithMfa.role === "owner"
  );

  // 5. Owner identified only by email with email_verified: false: ownership is denied
  const res5 = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only_opt",
    ["owner"],
    { uid: "usr_imposter", email: "emailowner@acme.com", email_verified: false }
  );
  assertTest(
    "2.5 checkOrgAccess: Email-only owner with email_verified: false -> denied",
    res5.hasAccess === false && res5.isOwner === false
  );

  // 6. Owner identified only by email with missing email_verified: ownership is denied
  const res6 = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only_opt",
    ["owner"],
    { uid: "usr_imposter", email: "emailowner@acme.com" }
  );
  assertTest(
    "2.6 checkOrgAccess: Email-only owner with missing email_verified -> denied",
    res6.hasAccess === false && res6.isOwner === false
  );

  // 7. Owner identified only by email with malformed verification claim: ownership is denied
  const res7Str = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only_opt",
    ["owner"],
    { uid: "usr_imposter", email: "emailowner@acme.com", email_verified: "true" }
  );
  assertTest(
    "2.7a checkOrgAccess: Email-only owner with string 'true' -> denied",
    res7Str.hasAccess === false && res7Str.isOwner === false
  );

  const res7Num = await checkOrgAccess(
    dbCheckOrg,
    "emailowner@acme.com",
    "org_email_only_opt",
    ["owner"],
    { uid: "usr_imposter", email: "emailowner@acme.com", email_verified: 1 }
  );
  assertTest(
    "2.7b checkOrgAccess: Email-only owner with number 1 -> denied",
    res7Num.hasAccess === false && res7Num.isOwner === false
  );

  // 8. Email comparison remains case-insensitive where verification is valid
  const res8 = await checkOrgAccess(
    dbCheckOrg,
    "EMAILOWNER@ACME.COM",
    "org_email_only_opt",
    ["owner"],
    { uid: "usr_email_owner", email: "EmailOwner@Acme.COM", email_verified: true }
  );
  assertTest(
    "2.8 checkOrgAccess: Case-insensitive email comparison succeeds when verified",
    res8.hasAccess === true && res8.isOwner === true
  );

  // UID mismatch rejection: attacker presents matching email but org has different ownerId
  const resUidMismatch = await checkOrgAccess(
    dbCheckOrg,
    "owner1@acme.com",
    "org_uid_mfa_opt",
    ["owner"],
    { uid: "usr_attacker", email: "owner1@acme.com", email_verified: true }
  );
  assertTest(
    "2.9 checkOrgAccess: UID mismatch rejected even with matching verified email",
    resUidMismatch.hasAccess === false && resUidMismatch.isOwner === false
  );

  // ============================================================================
  // SECTION 3: requireOrgRole() MIDDLEWARE TESTS
  // ============================================================================
  console.log("\n--- SECTION 3: requireOrgRole() Middleware Tests ---");

  const middlewareOrgRole = requireOrgRole(dbCheckOrg, "owner");

  async function testMiddleware(user: any, orgId: string) {
    let statusCode: number | null = null;
    let jsonBody: any = null;
    let nextCalled = false;

    const req: any = {
      params: { organizationId: orgId },
      user
    };
    const res: any = {
      status: (code: number) => {
        statusCode = code;
        return {
          json: (body: any) => {
            jsonBody = body;
          }
        };
      }
    };
    const next = () => { nextCalled = true; };

    await middlewareOrgRole(req, res, next);
    return { statusCode, jsonBody, nextCalled };
  }

  // Owner by UID, MFA optional -> calls next()
  const mw1 = await testMiddleware({ uid: "usr_owner_1", email: "owner1@acme.com" }, "org_uid_mfa_opt");
  assertTest("3.1 requireOrgRole: Owner by UID, MFA optional -> next() called", mw1.nextCalled === true);

  // Owner by UID, MFA required, unverified session -> 403 MFA_REQUIRED / MFA_ENROLLMENT_REQUIRED
  const mw2 = await testMiddleware({
    uid: "usr_owner_1",
    email: "owner1@acme.com",
    mfaEnrolled: true,
    firebase: { sign_in_provider: "password" }
  }, "org_uid_mfa_req");
  assertTest("3.2 requireOrgRole: Owner by UID, MFA required, unverified session -> 403 MFA_REQUIRED",
    mw2.statusCode === 403 && mw2.jsonBody?.code === "MFA_REQUIRED" && mw2.nextCalled === false
  );

  // Owner by UID, MFA required, verified session -> next() called
  const mw3 = await testMiddleware({
    uid: "usr_owner_1",
    email: "owner1@acme.com",
    firebase: { sign_in_second_factor: "totp" }
  }, "org_uid_mfa_req");
  assertTest("3.3 requireOrgRole: Owner by UID, MFA required, session verified -> next() called", mw3.nextCalled === true);

  // Email-only owner, email_verified: true, MFA optional -> next() called
  const mw4 = await testMiddleware({
    uid: "usr_email_owner",
    email: "emailowner@acme.com",
    email_verified: true
  }, "org_email_only_opt");
  assertTest("3.4 requireOrgRole: Email-only owner, email_verified: true -> next() called", mw4.nextCalled === true);

  // Email-only owner, email_verified: false -> 403 Forbidden
  const mw5 = await testMiddleware({
    uid: "usr_imposter",
    email: "emailowner@acme.com",
    email_verified: false
  }, "org_email_only_opt");
  assertTest("3.5 requireOrgRole: Email-only owner, email_verified: false -> 403 Forbidden",
    mw5.statusCode === 403 && mw5.nextCalled === false
  );

  // Email-only owner, missing email_verified -> 403 Forbidden
  const mw6 = await testMiddleware({
    uid: "usr_imposter",
    email: "emailowner@acme.com"
  }, "org_email_only_opt");
  assertTest("3.6 requireOrgRole: Email-only owner, missing email_verified -> 403 Forbidden",
    mw6.statusCode === 403 && mw6.nextCalled === false
  );

  // Email-only owner, malformed email_verified claim -> 403 Forbidden
  const mw7 = await testMiddleware({
    uid: "usr_imposter",
    email: "emailowner@acme.com",
    email_verified: "true"
  }, "org_email_only_opt");
  assertTest("3.7 requireOrgRole: Email-only owner, malformed email_verified -> 403 Forbidden",
    mw7.statusCode === 403 && mw7.nextCalled === false
  );

  // Case-insensitive email with valid verification -> next() called
  const mw8 = await testMiddleware({
    uid: "usr_email_owner",
    email: "EmailOwner@Acme.COM",
    email_verified: true
  }, "org_email_only_opt");
  assertTest("3.8 requireOrgRole: Case-insensitive verified email -> next() called", mw8.nextCalled === true);

  // ============================================================================
  // SECTION 4: authorizeRecordingAccess() TESTS (FINDINGS 1 & 2)
  // ============================================================================
  console.log("\n--- SECTION 4: authorizeRecordingAccess() MFA & Verified-Email Enforcement ---");

  const dbRec = createMockDb({
    // Organizations
    "organizations/org_secure": {
      id: "org_secure",
      name: "Secure Org",
      ownerId: "usr_owner_secure",
      ownerEmail: "owner@secure.com",
      securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
    },
    "organizations/org_opt": {
      id: "org_opt",
      name: "Optional Org",
      ownerId: "usr_owner_opt",
      ownerEmail: "owner@opt.com",
      securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
    },
    "organizations/org_fallback_email": {
      id: "org_fallback_email",
      name: "Fallback Email Org",
      ownerEmail: "fallbackowner@corp.com",
      securitySettings: { mfaRequirement: "MFA_REQUIRED_ADMINS" }
    },
    "organizations/org_fallback_email_opt": {
      id: "org_fallback_email_opt",
      name: "Fallback Email Opt Org",
      ownerEmail: "fallbackowner@corp.com",
      securitySettings: { mfaRequirement: "MFA_OPTIONAL" }
    },

    // Org Members
    "orgMembers/usr_owner_secure_org_secure": {
      orgId: "org_secure",
      userId: "usr_owner_secure",
      email: "owner@secure.com",
      role: "owner",
      status: "active"
    },
    "orgMembers/usr_admin_secure_org_secure": {
      orgId: "org_secure",
      userId: "usr_admin_secure",
      email: "admin@secure.com",
      role: "org_admin",
      status: "active"
    },
    "orgMembers/usr_member_org_secure": {
      orgId: "org_secure",
      userId: "usr_member",
      email: "member@secure.com",
      role: "member",
      status: "active"
    },
    "orgMembers/usr_viewer_org_secure": {
      orgId: "org_secure",
      userId: "usr_viewer",
      email: "viewer@secure.com",
      role: "viewer",
      status: "active"
    },

    // Projects
    "projects/proj_secure_team": {
      id: "proj_secure_team",
      name: "Team Project",
      organizationId: "org_secure",
      userId: "usr_admin_secure"
    },

    // Project Members
    "projectMembers/usr_member_proj_secure_team": {
      projectId: "proj_secure_team",
      userId: "usr_member",
      email: "member@secure.com",
      role: "member"
    },

    // Recordings
    // Rec 1: Belongs to org_secure, not in project, created by another user
    "recordings/rec_org_secure_standalone": {
      id: "rec_org_secure_standalone",
      orgId: "org_secure",
      userId: "usr_creator_other",
      fileName: "Confidential Call.wav"
    },
    // Rec 2: Belongs to org_secure, in proj_secure_team
    "recordings/rec_org_secure_in_proj": {
      id: "rec_org_secure_in_proj",
      orgId: "org_secure",
      projectId: "proj_secure_team",
      userId: "usr_creator_other",
      fileName: "Team Sprint.wav"
    },
    // Rec 3: Belongs to org_opt
    "recordings/rec_org_opt": {
      id: "rec_org_opt",
      orgId: "org_opt",
      userId: "usr_creator_other",
      fileName: "Open Discussion.wav"
    },
    // Rec 4: Belongs to org_fallback_email
    "recordings/rec_fallback_email": {
      id: "rec_fallback_email",
      orgId: "org_fallback_email",
      userId: "usr_creator_other",
      fileName: "Fallback Call.wav"
    },
    // Rec 5: Belongs to org_fallback_email_opt
    "recordings/rec_fallback_email_opt": {
      id: "rec_fallback_email_opt",
      orgId: "org_fallback_email_opt",
      userId: "usr_creator_other",
      fileName: "Fallback Call Opt.wav"
    }
  });

  // 1. Organization owner identified by UID, MFA not required: access succeeds
  const r1 = await authorizeRecordingAccess(
    dbRec,
    { uid: "usr_owner_opt", email: "owner@opt.com" },
    "rec_org_opt"
  );
  assertTest("4.1 authorizeRecordingAccess: Owner by UID, MFA optional -> access succeeds (200)",
    r1.authorized === true && r1.status === 200 && r1.isOrgAdmin === true && r1.permissions?.canDelete === true
  );

  // 2. Organization owner identified by UID, MFA required but session not MFA-verified: access is denied (FINDING 1 FIX)
  const r2 = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_owner_secure",
      email: "owner@secure.com",
      firebase: { sign_in_provider: "password" }
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.2 authorizeRecordingAccess: Owner by UID, MFA required, session not MFA-verified -> DENIED (403)",
    r2.authorized === false && r2.status === 403 && typeof r2.message === "string" && r2.message.includes("MFA")
  );

  // 3. Organization owner identified by UID, MFA required and session MFA-verified: access succeeds
  const r3 = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_owner_secure",
      email: "owner@secure.com",
      firebase: { sign_in_second_factor: "totp" }
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.3 authorizeRecordingAccess: Owner by UID, MFA required, session MFA-verified -> access succeeds (200)",
    r3.authorized === true && r3.status === 200 && r3.isOrgAdmin === true && r3.permissions?.canDelete === true
  );

  // 4. Owner identified only by email with email_verified: true: ownership recognized, subject to MFA
  const r4NoMfa = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_email_owner_session",
      email: "fallbackowner@corp.com",
      email_verified: true,
      firebase: { sign_in_provider: "password" }
    },
    "rec_fallback_email"
  );
  assertTest("4.4a authorizeRecordingAccess: Email-only owner with email_verified: true, MFA required, no 2FA -> DENIED (403)",
    r4NoMfa.authorized === false && r4NoMfa.status === 403 && typeof r4NoMfa.message === "string" && r4NoMfa.message.includes("MFA")
  );

  const r4WithMfa = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_email_owner_session",
      email: "fallbackowner@corp.com",
      email_verified: true,
      firebase: { sign_in_second_factor: "totp" }
    },
    "rec_fallback_email"
  );
  assertTest("4.4b authorizeRecordingAccess: Email-only owner with email_verified: true, MFA required, 2FA verified -> access succeeds (200)",
    r4WithMfa.authorized === true && r4WithMfa.status === 200 && r4WithMfa.isOrgAdmin === true
  );

  const r4Opt = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_email_owner_session",
      email: "fallbackowner@corp.com",
      email_verified: true
    },
    "rec_fallback_email_opt"
  );
  assertTest("4.4c authorizeRecordingAccess: Email-only owner with email_verified: true, MFA optional -> access succeeds (200)",
    r4Opt.authorized === true && r4Opt.status === 200 && r4Opt.isOrgAdmin === true
  );

  // 5. Owner identified only by email with email_verified: false: ownership is denied (FINDING 2 FIX)
  const r5 = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_attacker",
      email: "fallbackowner@corp.com",
      email_verified: false
    },
    "rec_fallback_email_opt"
  );
  assertTest("4.5 authorizeRecordingAccess: Email-only owner with email_verified: false -> DENIED (403)",
    r5.authorized === false && r5.status === 403
  );

  // 6. Owner identified only by email with missing email_verified: ownership is denied
  const r6 = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_attacker",
      email: "fallbackowner@corp.com"
    },
    "rec_fallback_email_opt"
  );
  assertTest("4.6 authorizeRecordingAccess: Email-only owner with missing email_verified -> DENIED (403)",
    r6.authorized === false && r6.status === 403
  );

  // 7. Owner identified only by email with malformed verification claim: ownership is denied
  const r7Str = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_attacker",
      email: "fallbackowner@corp.com",
      email_verified: "true"
    },
    "rec_fallback_email_opt"
  );
  assertTest("4.7a authorizeRecordingAccess: Email-only owner with string 'true' -> DENIED (403)",
    r7Str.authorized === false && r7Str.status === 403
  );

  const r7Num = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_attacker",
      email: "fallbackowner@corp.com",
      email_verified: 1
    },
    "rec_fallback_email_opt"
  );
  assertTest("4.7b authorizeRecordingAccess: Email-only owner with number 1 -> DENIED (403)",
    r7Num.authorized === false && r7Num.status === 403
  );

  // 8. Email comparison remains case-insensitive where verification is valid
  const r8 = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_email_owner_session",
      email: "FALLBACKOWNER@CORP.COM",
      email_verified: true
    },
    "rec_fallback_email_opt"
  );
  assertTest("4.8 authorizeRecordingAccess: Case-insensitive email comparison succeeds when verified",
    r8.authorized === true && r8.status === 200 && r8.isOrgAdmin === true
  );

  // 9. Ordinary active organization member retains only their permitted recording access
  // 9a. Ordinary member accessing recording outside their projects/ownership -> DENIED (403)
  const r9Denied = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_member",
      email: "member@secure.com"
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.9a authorizeRecordingAccess: Ordinary member without project or creator access -> DENIED (403)",
    r9Denied.authorized === false && r9Denied.status === 403
  );

  // 9b. Ordinary member accessing recording inside their project -> granted project role permissions (NOT supervisor)
  const r9Allowed = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_member",
      email: "member@secure.com"
    },
    "rec_org_secure_in_proj"
  );
  assertTest("4.9b authorizeRecordingAccess: Ordinary member with project access receives project role, NOT supervisor",
    r9Allowed.authorized === true &&
    r9Allowed.status === 200 &&
    (r9Allowed.role === "viewer" || r9Allowed.role === "commenter" || r9Allowed.role === "admin") &&
    r9Allowed.isOrgAdmin !== true &&
    r9Allowed.permissions?.canDelete === false
  );

  // 9c. Org viewer accessing recording outside their project -> DENIED (403)
  const r9Viewer = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_viewer",
      email: "viewer@secure.com"
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.9c authorizeRecordingAccess: Org viewer does not receive supervisor access -> DENIED (403)",
    r9Viewer.authorized === false && r9Viewer.status === 403
  );

  // 10. Organization admin/supervisor permissions are not accidentally removed when MFA is satisfied
  const r10OrgAdmin = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_admin_secure",
      email: "admin@secure.com",
      firebase: { sign_in_second_factor: "totp" }
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.10 authorizeRecordingAccess: Org Admin with verified MFA retains supervisory permissions (200)",
    r10OrgAdmin.authorized === true &&
    r10OrgAdmin.status === 200 &&
    r10OrgAdmin.role === "admin" &&
    r10OrgAdmin.isOrgAdmin === true &&
    r10OrgAdmin.permissions?.canDelete === true &&
    r10OrgAdmin.permissions?.canEditContent === true
  );

  // 11. Platform-admin operational override retains its existing explicitly intended behavior
  const r11PlatformAdmin = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_platform_admin",
      email: "sysadmin@echonote.ai",
      platform_admin: true,
      firebase: { sign_in_provider: "password" } // Lacks MFA, not in org!
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.11 authorizeRecordingAccess: Platform admin override succeeds unconditionally (200)",
    r11PlatformAdmin.authorized === true &&
    r11PlatformAdmin.status === 200 &&
    r11PlatformAdmin.isPlatformAdmin === true &&
    r11PlatformAdmin.permissions?.canDelete === true
  );

  // 12. Recording access is denied when organization authorization or MFA evaluation fails
  // 12a. Cross-organization caller
  const r12CrossOrg = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_cross_org",
      email: "stranger@other.com"
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.12a authorizeRecordingAccess: Cross-organization caller strictly rejected (403)",
    r12CrossOrg.authorized === false && r12CrossOrg.status === 403 && r12CrossOrg.message.includes("Tenant isolation")
  );

  // 12b. Org Admin without MFA session is rejected (403)
  const r12AdminNoMfa = await authorizeRecordingAccess(
    dbRec,
    {
      uid: "usr_admin_secure",
      email: "admin@secure.com",
      firebase: { sign_in_provider: "password" }
    },
    "rec_org_secure_standalone"
  );
  assertTest("4.12b authorizeRecordingAccess: Org Admin without MFA session strictly rejected (403)",
    r12AdminNoMfa.authorized === false && r12AdminNoMfa.status === 403 && r12AdminNoMfa.message.includes("MFA")
  );

  // ============================================================================
  // SUMMARY
  // ============================================================================
  console.log("\n================================================================================");
  console.log(`📊 TEST RESULTS: ${passedCount} PASSED, ${failedCount} FAILED (TOTAL: ${passedCount + failedCount})`);
  console.log("================================================================================\n");

  if (failedCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error("Test execution fatal error:", err);
  process.exit(1);
});
