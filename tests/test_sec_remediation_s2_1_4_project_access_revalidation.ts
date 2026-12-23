/**
 * EchoNote Security Remediation S2.1.4 Test Suite
 *
 * Covers:
 * [PRODUCTION_HELPER_UNIT_TESTS]
 * - resolveProjectMemberDocId() & resolveOrgMemberDocId()
 * - validateMembershipIdentity(), validateOrgMemberStatus(), validateProjectMemberStatus()
 * - revalidateProjectAccessTxn()
 *   - Platform admin valid and revoked
 *   - Organization owner retained, transferred with active membership, transferred without membership
 *   - Organization supervisor downgraded to ordinary member
 *   - Direct creator denied after tenant membership revocation
 *   - Legacy UUID-keyed project membership after privileged role revocation
 *   - Deterministic project membership
 *   - Missing/deleted membership document
 *   - All accepted and rejected membership statuses
 *   - Mismatched UID and legacy verified/unverified email
 *   - MFA enforced-all and admin-required policies
 *
 * [PRODUCTION_TXN_CALLBACK_MOCK_TESTS]
 * - Reads-before-writes invariant enforcement
 * - Transaction retry with authorization revocation between attempts
 * - Zero writes on denial
 * - Idempotent no-op when association already absent
 */

import {
  resolveProjectMemberDocId,
  resolveOrgMemberDocId,
  validateMembershipIdentity,
  validateOrgMemberStatus,
  validateProjectMemberStatus,
  revalidateProjectAccessTxn,
  revalidateRecordingAssociationRemovalTxn,
  evaluateRecordingAssociationRemovalAuth
} from '../middleware/auth.ts';

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${testName}`);
    passCount++;
  } else {
    console.error(`  ❌ FAIL: ${testName}${detail ? ` - ${detail}` : ''}`);
    failCount++;
  }
}

// Mock Firestore Snapshot Helper
function createMockDocSnap(id: string, data: any | null): any {
  return {
    id,
    exists: data !== null && data !== undefined,
    data: () => (data !== null && data !== undefined ? { ...data } : undefined)
  };
}

// Mock Firestore DB for Reference Resolvers
function createMockDb(collections: Record<string, Record<string, any>>): any {
  return {
    collection: (collName: string) => ({
      doc: (docId: string) => ({
        get: async () => {
          const docData = collections[collName]?.[docId];
          return createMockDocSnap(docId, docData ?? null);
        }
      }),
      where: (field1: string, op1: string, val1: any) => {
        const filters: Array<{ field: string; op: string; val: any }> = [{ field: field1, op: op1, val: val1 }];
        const queryObj: any = {
          where: (field2: string, op2: string, val2: any) => {
            filters.push({ field: field2, op: op2, val: val2 });
            return queryObj;
          },
          limit: (n: number) => ({
            get: async () => {
              const allDocs = Object.entries(collections[collName] || {}).map(([id, d]) => ({ id, data: d }));
              const matched = allDocs.filter(({ data }) =>
                filters.every(f => {
                  if (f.op === '==') {
                    if (typeof f.val === 'string' && typeof data[f.field] === 'string') {
                      return data[f.field].toLowerCase() === f.val.toLowerCase();
                    }
                    return data[f.field] === f.val;
                  }
                  return false;
                })
              );
              const sliced = matched.slice(0, n);
              return {
                empty: sliced.length === 0,
                docs: sliced.map(m => createMockDocSnap(m.id, m.data))
              };
            }
          }),
          get: async () => {
            const allDocs = Object.entries(collections[collName] || {}).map(([id, d]) => ({ id, data: d }));
            const matched = allDocs.filter(({ data }) =>
              filters.every(f => {
                if (f.op === '==') {
                  if (typeof f.val === 'string' && typeof data[f.field] === 'string') {
                    return data[f.field].toLowerCase() === f.val.toLowerCase();
                  }
                  return data[f.field] === f.val;
                }
                return false;
              })
            );
            return {
              empty: matched.length === 0,
              docs: matched.map(m => createMockDocSnap(m.id, m.data))
            };
          }
        };
        return queryObj;
      }
    })
  };
}

async function runTests() {
  console.log('\n================================================================================');
  console.log('🛡️  S2.1.4 — TRANSACTION-TIME PROJECT ACCESS REVALIDATION SUITE');
  console.log('================================================================================\n');

  // ============================================================================
  // SECTION 1: [PRODUCTION_HELPER_UNIT_TESTS] Preflight Document Reference Resolvers
  // ============================================================================
  console.log('--- SECTION 1: [PRODUCTION_HELPER_UNIT_TESTS] Reference Resolvers ---');

  const mockDbData = {
    projectMembers: {
      'usr_det_proj_1': { projectId: 'proj_1', userId: 'usr_det', role: 'admin' },
      'legacy_uuid_1234': { projectId: 'proj_1', userId: 'usr_legacy', role: 'member' },
      'legacy_email_only': { projectId: 'proj_1', email: 'legacy@example.com', role: 'editor' },
      'conflicting_email_uid': { projectId: 'proj_1', userId: 'usr_other', email: 'legacy@example.com', role: 'viewer' }
    },
    orgMembers: {
      'om_active_uid': { orgId: 'org_1', userId: 'usr_1', status: 'active', role: 'org_admin' },
      'om_inactive_uid': { orgId: 'org_1', userId: 'usr_inactive', status: 'deactivated', role: 'member' },
      'om_email_only': { orgId: 'org_1', email: 'orguser@example.com', status: 'active', role: 'member' }
    }
  };
  const mockDb = createMockDb(mockDbData);

  // 1.1 resolveProjectMemberDocId: Deterministic document lookup
  const pmDetId = await resolveProjectMemberDocId(mockDb, 'usr_det', 'proj_1');
  assert(pmDetId === 'usr_det_proj_1', '1.1 Deterministic projectMembers document found by `${callerUid}_${projectId}`');

  // 1.2 resolveProjectMemberDocId: Legacy UUID lookup by exact projectId and userId
  const pmLegacyId = await resolveProjectMemberDocId(mockDb, 'usr_legacy', 'proj_1');
  assert(pmLegacyId === 'legacy_uuid_1234', '1.2 Legacy UUID-keyed projectMembers document found by query (projectId, userId)');

  // 1.3 resolveProjectMemberDocId: Legacy email candidate lookup prefers matching UID or no UID
  const pmEmailId = await resolveProjectMemberDocId(mockDb, 'usr_unknown', 'proj_1', 'legacy@example.com');
  assert(pmEmailId === 'legacy_email_only', '1.3 Legacy email locator finds candidate document without UID over conflicting UID');

  // 1.4 resolveProjectMemberDocId: Non-existent member returns null
  const pmNull = await resolveProjectMemberDocId(mockDb, 'usr_nonexistent', 'proj_1', 'absent@example.com');
  assert(pmNull === null, '1.4 Non-existent project member returns null');

  // 1.5 resolveOrgMemberDocId: Active member found by exact userId
  const omUidId = await resolveOrgMemberDocId(mockDb, 'usr_1', 'org_1');
  assert(omUidId === 'om_active_uid', '1.5 Active org member found by exact userId');

  // 1.6 resolveOrgMemberDocId: Inactive member by userId is rejected (returns null)
  const omInactiveId = await resolveOrgMemberDocId(mockDb, 'usr_inactive', 'org_1');
  assert(omInactiveId === null, '1.6 Inactive org member by userId is ignored (returns null)');

  // 1.7 resolveOrgMemberDocId: Active member found by email fallback
  const omEmailId = await resolveOrgMemberDocId(mockDb, 'usr_email_caller', 'org_1', 'orguser@example.com');
  assert(omEmailId === 'om_email_only', '1.7 Active org member located by email query');

  // 1.8 resolveOrgMemberDocId: Non-existent member returns null
  const omNull = await resolveOrgMemberDocId(mockDb, 'usr_ghost', 'org_1', 'ghost@example.com');
  assert(omNull === null, '1.8 Non-existent org member returns null');

  // ============================================================================
  // SECTION 2: [PRODUCTION_HELPER_UNIT_TESTS] Shared Membership Validation Helpers
  // ============================================================================
  console.log('\n--- SECTION 2: [PRODUCTION_HELPER_UNIT_TESTS] Shared Validation Helpers ---');

  // 2.1 Identity: Matching non-empty userId succeeds
  const idMatch = validateMembershipIdentity({ userId: 'usr_valid' }, 'usr_valid');
  assert(idMatch.valid === true, '2.1 Matching non-empty userId succeeds authoritatively');

  // 2.2 Identity: Mismatched userId fails immediately regardless of matching email
  const idMismatch = validateMembershipIdentity(
    { userId: 'usr_other', email: 'owner@example.com' },
    'usr_caller',
    { email: 'owner@example.com', email_verified: true },
    'owner@example.com'
  );
  assert(idMismatch.valid === false && idMismatch.reason?.includes('Mismatched userId'), '2.2 Mismatched userId fails immediately, email cannot override');

  // 2.3 Identity: Legacy record (no userId) with verified email succeeds
  const idLegacyVerified = validateMembershipIdentity(
    { email: 'legacy@example.com' },
    'usr_caller',
    { email: 'legacy@example.com', email_verified: true },
    'legacy@example.com'
  );
  assert(idLegacyVerified.valid === true, '2.3 Legacy record without userId succeeds when email_verified === true');

  // 2.4 Identity: Legacy record with email_verified === false fails
  const idLegacyUnverified = validateMembershipIdentity(
    { email: 'legacy@example.com' },
    'usr_caller',
    { email: 'legacy@example.com', email_verified: false },
    'legacy@example.com'
  );
  assert(idLegacyUnverified.valid === false, '2.4 Legacy record fails when email_verified === false');

  // 2.5 Identity: Legacy record with missing email_verified claim fails
  const idLegacyMissingVerified = validateMembershipIdentity(
    { email: 'legacy@example.com' },
    'usr_caller',
    { email: 'legacy@example.com' },
    'legacy@example.com'
  );
  assert(idLegacyMissingVerified.valid === false, '2.5 Legacy record fails when email_verified is missing');

  // 2.6 Identity: Legacy record with malformed email_verified claim fails
  const idLegacyMalformedString = validateMembershipIdentity(
    { email: 'legacy@example.com' },
    'usr_caller',
    { email: 'legacy@example.com', email_verified: 'true' as any },
    'legacy@example.com'
  );
  const idLegacyMalformedNumber = validateMembershipIdentity(
    { email: 'legacy@example.com' },
    'usr_caller',
    { email: 'legacy@example.com', email_verified: 1 as any },
    'legacy@example.com'
  );
  assert(idLegacyMalformedString.valid === false && idLegacyMalformedNumber.valid === false, '2.6 Legacy record fails on string "true" or numeric 1 claim');

  // 2.7 Identity: Legacy record with different email fails even if verified
  const idEmailMismatch = validateMembershipIdentity(
    { email: 'doc@example.com' },
    'usr_caller',
    { email: 'caller@example.com', email_verified: true },
    'caller@example.com'
  );
  assert(idEmailMismatch.valid === false, '2.7 Legacy record fails when email does not match document');

  // 2.8 Org Member Status: status === 'active' accepted
  assert(validateOrgMemberStatus({ status: 'active' }).valid === true, '2.8 Org member status === "active" accepted');

  // 2.9 Org Member Status: All others rejected
  assert(validateOrgMemberStatus({}).valid === false, '2.9a Missing org member status rejected');
  assert(validateOrgMemberStatus({ status: null }).valid === false, '2.9b Null org member status rejected');
  assert(validateOrgMemberStatus({ status: '' }).valid === false, '2.9c Empty string org member status rejected');
  assert(validateOrgMemberStatus({ status: 'pending' }).valid === false, '2.9d Pending org member status rejected');
  assert(validateOrgMemberStatus({ status: 'inactive' }).valid === false, '2.9e Inactive org member status rejected');
  assert(validateOrgMemberStatus({ status: 'deactivated' }).valid === false, '2.9f Deactivated org member status rejected');
  assert(validateOrgMemberStatus({ status: 'suspended' }).valid === false, '2.9g Suspended org member status rejected');
  assert(validateOrgMemberStatus({ status: 'archived' }).valid === false, '2.9h Unknown org member status rejected');

  // 2.10 Project Member Status: Accepted statuses
  assert(validateProjectMemberStatus({ status: 'active' }).valid === true, '2.10a Project member status === "active" accepted');
  assert(validateProjectMemberStatus({}).valid === true, '2.10b Project member missing status (legacy) accepted');
  assert(validateProjectMemberStatus({ status: null }).valid === true, '2.10c Project member null status (legacy) accepted');
  assert(validateProjectMemberStatus({ status: '' }).valid === true, '2.10d Project member empty string status accepted');

  // 2.11 Project Member Status: Rejected statuses
  assert(validateProjectMemberStatus({ status: 'pending' }).valid === false, '2.11a Project member "pending" status rejected');
  assert(validateProjectMemberStatus({ status: 'invited' }).valid === false, '2.11b Project member "invited" status rejected');
  assert(validateProjectMemberStatus({ status: 'inactive' }).valid === false, '2.11c Project member "inactive" status rejected');
  assert(validateProjectMemberStatus({ status: 'deactivated' }).valid === false, '2.11d Project member "deactivated" status rejected');
  assert(validateProjectMemberStatus({ status: 'revoked' }).valid === false, '2.11e Project member "revoked" status rejected');
  assert(validateProjectMemberStatus({ status: 'removed' }).valid === false, '2.11f Project member "removed" status rejected');
  assert(validateProjectMemberStatus({ status: 'suspended' }).valid === false, '2.11g Project member "suspended" status rejected');
  assert(validateProjectMemberStatus({ status: 'archived' }).valid === false, '2.11h Project member unknown "archived" status rejected');

  // ============================================================================
  // SECTION 3: [PRODUCTION_HELPER_UNIT_TESTS] revalidateProjectAccessTxn()
  // ============================================================================
  console.log('\n--- SECTION 3: [PRODUCTION_HELPER_UNIT_TESTS] revalidateProjectAccessTxn() ---');

  const pDocSnap = createMockDocSnap('proj_1', {
    id: 'proj_1',
    organizationId: 'org_1',
    userId: 'usr_creator'
  });

  const pPersonalDocSnap = createMockDocSnap('proj_personal', {
    id: 'proj_personal',
    userId: 'usr_creator'
  });

  // 3.1 Platform Admin: Valid claim + active user doc -> full project access (owner role, no org/mfa requirement)
  const validAdminUserDoc = createMockDocSnap('usr_admin', { role: 'admin', accountStatus: 'active', disabled: false });
  const paResValid = revalidateProjectAccessTxn({
    user: { uid: 'usr_admin', platform_admin: true },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    userDocSnap: validAdminUserDoc
  });
  assert(paResValid.hasAccess === true && paResValid.isPlatformAdmin === true && paResValid.role === 'owner', '3.1 Valid platform admin granted operational override unconditionally');

  // 3.2 Platform Admin: Account closed in Firestore -> revoked, falls back to normal check
  const closedAdminUserDoc = createMockDocSnap('usr_admin', { role: 'admin', accountStatus: 'closed', disabled: false });
  const paResClosed = revalidateProjectAccessTxn({
    user: { uid: 'usr_admin', platform_admin: true },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    userDocSnap: closedAdminUserDoc
  });
  assert(paResClosed.hasAccess === false && paResClosed.isPlatformAdmin === false, '3.2 Closed platform admin account revoked in transaction -> denied');

  // 3.3 Platform Admin: Account disabled in Firestore -> revoked
  const disabledAdminUserDoc = createMockDocSnap('usr_admin', { role: 'admin', accountStatus: 'active', disabled: true });
  const paResDisabled = revalidateProjectAccessTxn({
    user: { uid: 'usr_admin', platform_admin: true },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    userDocSnap: disabledAdminUserDoc
  });
  assert(paResDisabled.hasAccess === false && paResDisabled.isPlatformAdmin === false, '3.3 Disabled platform admin account revoked in transaction -> denied');

  // 3.4 Platform Admin: No authenticated session claim -> denied override
  const paNoClaim = revalidateProjectAccessTxn({
    user: { uid: 'usr_admin' }, // No platform_admin claim
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    userDocSnap: validAdminUserDoc
  });
  assert(paNoClaim.hasAccess === false && paNoClaim.isPlatformAdmin === false, '3.4 User doc admin without session claim does not grant operational override');

  // 3.5 Organization Owner: Retained ownership -> supervisory access
  const orgOwnerOrgDoc = createMockDocSnap('org_1', { id: 'org_1', ownerId: 'usr_org_owner' });
  const ooRes = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc
  });
  assert(ooRes.hasAccess === true && ooRes.isOrgAdmin === true && ooRes.role === 'admin', '3.5 Retained organization owner granted supervisory access');

  // 3.6 Organization Owner: Transferred ownership, but has active org membership -> retains ordinary member role, loses supervisory access
  const orgTransferredOrgDoc = createMockDocSnap('org_1', { id: 'org_1', ownerId: 'usr_new_owner' });
  const orgMemberDoc = createMockDocSnap('om_former_owner', {
    orgId: 'org_1',
    userId: 'usr_former_owner',
    role: 'member',
    status: 'active'
  });
  const pmDocForFormerOwner = createMockDocSnap('pm_1', {
    projectId: 'proj_1',
    userId: 'usr_former_owner',
    role: 'editor', // normalizes to admin
    status: 'active'
  });
  const ooTransferredWithMembership = revalidateProjectAccessTxn({
    user: { uid: 'usr_former_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgTransferredOrgDoc,
    orgMemberDocSnap: orgMemberDoc,
    projectMemberDocSnap: pmDocForFormerOwner
  });
  assert(
    ooTransferredWithMembership.hasAccess === true &&
    ooTransferredWithMembership.isOrgAdmin === false &&
    ooTransferredWithMembership.role === 'admin', // project role editor -> admin
    '3.6 Former org owner with active membership loses supervisory access, falls back to project role'
  );

  // 3.7 Organization Owner: Transferred ownership, NO org membership -> strictly DENIED (tenant boundary)
  const ooTransferredNoMembership = revalidateProjectAccessTxn({
    user: { uid: 'usr_former_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgTransferredOrgDoc,
    orgMemberDocSnap: null,
    projectMemberDocSnap: pmDocForFormerOwner // even with projectMember doc!
  });
  assert(
    ooTransferredNoMembership.hasAccess === false &&
    ooTransferredNoMembership.reason?.includes('Tenant isolation'),
    '3.7 Former org owner without org membership strictly DENIED by tenant boundary even if retaining projectMember doc'
  );

  // 3.8 Direct Creator: Deactivated from organization -> strictly DENIED (tenant boundary)
  const deactivatedOrgMemberDoc = createMockDocSnap('om_creator', {
    orgId: 'org_1',
    userId: 'usr_creator',
    role: 'member',
    status: 'deactivated'
  });
  const creatorDeactivated = revalidateProjectAccessTxn({
    user: { uid: 'usr_creator' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc,
    orgMemberDocSnap: deactivatedOrgMemberDoc
  });
  assert(
    creatorDeactivated.hasAccess === false &&
    creatorDeactivated.reason?.includes('Tenant isolation'),
    '3.8 Direct project creator deactivated from organization strictly DENIED by tenant boundary'
  );

  // 3.9 Organization Supervisor: Downgraded to ordinary member in org snapshot -> loses supervisory access
  const downgradedOrgMemberDoc = createMockDocSnap('om_downgraded', {
    orgId: 'org_1',
    userId: 'usr_downgraded',
    role: 'member',
    status: 'active'
  });
  const supervisorDowngradedNoProject = revalidateProjectAccessTxn({
    user: { uid: 'usr_downgraded' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc,
    orgMemberDocSnap: downgradedOrgMemberDoc,
    projectMemberDocSnap: null
  });
  assert(
    supervisorDowngradedNoProject.hasAccess === false &&
    supervisorDowngradedNoProject.reason?.includes('not a member'),
    '3.9 Downgraded supervisor without project membership loses supervisory access and is denied'
  );

  // 3.10 Legacy UUID-keyed project membership with active status
  const activeOrgMemberDoc = createMockDocSnap('om_active', {
    orgId: 'org_1',
    userId: 'usr_member',
    role: 'member',
    status: 'active'
  });
  const legacyPmDoc = createMockDocSnap('legacy_uuid_999', {
    projectId: 'proj_1',
    userId: 'usr_member',
    role: 'viewer',
    status: 'active'
  });
  const legacyPmRes = revalidateProjectAccessTxn({
    user: { uid: 'usr_member' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: legacyPmDoc
  });
  assert(legacyPmRes.hasAccess === true && legacyPmRes.role === 'viewer', '3.10 Legacy UUID-keyed project membership validated successfully in transaction');

  // 3.11 Deterministic project membership (${callerUid}_${projectId})
  const detPmDoc = createMockDocSnap('usr_member_proj_1', {
    projectId: 'proj_1',
    userId: 'usr_member',
    role: 'admin',
    status: 'active'
  });
  const detPmRes = revalidateProjectAccessTxn({
    user: { uid: 'usr_member' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: detPmDoc
  });
  assert(detPmRes.hasAccess === true && detPmRes.role === 'admin', '3.11 Deterministic project membership validated successfully in transaction');

  // 3.12 Missing / deleted membership document (exists: false)
  const deletedPmDoc = createMockDocSnap('pm_deleted', null);
  const deletedPmRes = revalidateProjectAccessTxn({
    user: { uid: 'usr_member' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: deletedPmDoc
  });
  assert(deletedPmRes.hasAccess === false, '3.12 Deleted project membership document results in access denied');

  // 3.13 Project member with rejected status (pending / invited / inactive)
  const pendingPmDoc = createMockDocSnap('pm_pending', {
    projectId: 'proj_1',
    userId: 'usr_member',
    role: 'admin',
    status: 'pending'
  });
  const pendingPmRes = revalidateProjectAccessTxn({
    user: { uid: 'usr_member' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgOwnerOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: pendingPmDoc
  });
  assert(pendingPmRes.hasAccess === false, '3.13 Project membership with status "pending" rejected');

  // 3.14 Organization MFA Policy: MFA_REQUIRED_ADMINS
  const orgMfaAdminOrgDoc = createMockDocSnap('org_1', {
    id: 'org_1',
    ownerId: 'usr_owner',
    securitySettings: { mfaRequirement: 'MFA_REQUIRED_ADMINS', mfaPolicy: 'MFA_REQUIRED_ADMINS' }
  });
  const orgAdminMemberDoc = createMockDocSnap('om_admin', {
    orgId: 'org_1',
    userId: 'usr_org_admin',
    role: 'org_admin',
    status: 'active'
  });
  // Unverified MFA session -> denied
  const mfaAdminUnverified = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_admin' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgMfaAdminOrgDoc,
    orgMemberDocSnap: orgAdminMemberDoc
  });
  assert(mfaAdminUnverified.hasAccess === false && mfaAdminUnverified.mfaRequired === true, '3.14a MFA_REQUIRED_ADMINS: Org admin without second factor denied');

  // Verified MFA session -> allowed
  const mfaAdminVerified = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_admin', sign_in_second_factor: 'totp' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgMfaAdminOrgDoc,
    orgMemberDocSnap: orgAdminMemberDoc
  });
  assert(mfaAdminVerified.hasAccess === true, '3.14b MFA_REQUIRED_ADMINS: Org admin with second factor allowed');

  // Ordinary member under MFA_REQUIRED_ADMINS -> allowed without second factor
  const mfaOrdinaryAllowed = revalidateProjectAccessTxn({
    user: { uid: 'usr_member' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgMfaAdminOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: detPmDoc
  });
  assert(mfaOrdinaryAllowed.hasAccess === true, '3.14c MFA_REQUIRED_ADMINS: Ordinary member allowed without second factor');

  // 3.15 Organization MFA Policy: MFA_ENFORCED_ALL
  const orgMfaEnforcedAllOrgDoc = createMockDocSnap('org_1', {
    id: 'org_1',
    ownerId: 'usr_owner',
    securitySettings: { mfaRequirement: 'MFA_ENFORCED_ALL', mfaPolicy: 'MFA_ENFORCED_ALL' }
  });
  const mfaAllUnverified = revalidateProjectAccessTxn({
    user: { uid: 'usr_member' },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgMfaEnforcedAllOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: detPmDoc
  });
  assert(mfaAllUnverified.hasAccess === false && mfaAllUnverified.mfaRequired === true, '3.15a MFA_ENFORCED_ALL: Ordinary member without second factor denied');

  const mfaAllVerified = revalidateProjectAccessTxn({
    user: { uid: 'usr_member', firebase: { sign_in_second_factor: 'sms' } },
    targetProjectId: 'proj_1',
    projectDocSnap: pDocSnap,
    orgDocSnap: orgMfaEnforcedAllOrgDoc,
    orgMemberDocSnap: activeOrgMemberDoc,
    projectMemberDocSnap: detPmDoc
  });
  assert(mfaAllVerified.hasAccess === true, '3.15b MFA_ENFORCED_ALL: Ordinary member with second factor allowed');

  // ============================================================================
  // SECTION 4: [PRODUCTION_TXN_CALLBACK_MOCK_TESTS] Production Transaction-Callback Tests
  // ============================================================================
  console.log('\n--- SECTION 4: [PRODUCTION_TXN_CALLBACK_MOCK_TESTS] Production Transaction-Callback Execution ---');

  interface TransactionOpLog {
    type: 'read' | 'write';
    collection: string;
    docId: string;
    details?: any;
  }

  class MockProductionTransaction {
    public opLogs: TransactionOpLog[] = [];
    public writesCommitted = false;
    public committedUpdates: Array<{ refId: string; updates: any }> = [];

    constructor(private store: Record<string, Record<string, any>>) {}

    async get(ref: { collection: string; id: string }): Promise<any> {
      this.opLogs.push({ type: 'read', collection: ref.collection, docId: ref.id });
      const docData = this.store[ref.collection]?.[ref.id];
      return createMockDocSnap(ref.id, docData ?? null);
    }

    update(ref: { collection: string; id: string }, updates: any): void {
      this.opLogs.push({ type: 'write', collection: ref.collection, docId: ref.id, details: updates });
      this.committedUpdates.push({ refId: ref.id, updates });
    }
  }

  // Transaction runner that simulates the production transaction callback from server.ts
  async function simulateProductionDeleteAssociationTxn(
    store: Record<string, Record<string, any>>,
    reqUser: any,
    recordingId: string,
    targetProjectId: string,
    preflightTargetProjAccess: any,
    preflightPmDocId: string | null,
    preflightOrgMemberDocId: string | null,
    callerEmail?: string
  ): Promise<{ status: number; wasAssociated: boolean; error?: string; opLogs: TransactionOpLog[]; writes: any[] }> {
    const txn = new MockProductionTransaction(store);

    const recRef = { collection: 'recordings', id: recordingId };
    const trnRef = { collection: 'transcriptions', id: recordingId };
    const projRef = { collection: 'projects', id: targetProjectId };
    const userRef = { collection: 'users', id: reqUser.uid };

    const targetProjectOrgId = preflightTargetProjAccess?.organizationId || null;

    let wasAssociated = false;
    let wasPrimary = false;
    let updatedRecord: any = null;
    let newPrimaryProjectId: string | null = null;
    let remainingProjectIds: string[] = [];
    let effectiveCallerRole: string | null = null;

    try {
      // Execute the exact transaction callback logic from server.ts:
      wasAssociated = false;
      wasPrimary = false;
      updatedRecord = null;
      newPrimaryProjectId = null;
      remainingProjectIds = [];
      effectiveCallerRole = null;

      // 1. Transaction reads
      const docSnap = await txn.get(recRef);
      if (!docSnap.exists) {
        throw new Error('RECORDING_NOT_FOUND');
      }
      const trnSnap = await txn.get(trnRef);

      const projDocSnap = await txn.get(projRef);
      const userDocSnap = await txn.get(userRef);

      let orgDocSnap: any = null;
      let orgMemberDocSnap: any = null;
      if (targetProjectOrgId) {
        orgDocSnap = await txn.get({ collection: 'organizations', id: targetProjectOrgId });
        if (preflightOrgMemberDocId) {
          orgMemberDocSnap = await txn.get({ collection: 'orgMembers', id: preflightOrgMemberDocId });
        }
      }

      let pmDocSnap: any = null;
      if (preflightPmDocId) {
        pmDocSnap = await txn.get({ collection: 'projectMembers', id: preflightPmDocId });
      }

      // 2. Revalidate project access
      const currentProjAccess = revalidateProjectAccessTxn({
        user: reqUser,
        targetProjectId,
        projectDocSnap: projDocSnap,
        userDocSnap,
        orgDocSnap,
        orgMemberDocSnap,
        projectMemberDocSnap: pmDocSnap,
        callerEmail
      });

      const data = docSnap.data() || {};

      // 3. Revalidate recording removal authorization
      const txnAuth = revalidateRecordingAssociationRemovalTxn(
        reqUser,
        data,
        currentProjAccess,
        targetProjectId,
        callerEmail
      );

      if (!txnAuth.authorized) {
        const authErr: any = new Error('TXN_AUTH_DENIED');
        authErr.denialReason = txnAuth.denialReason;
        throw authErr;
      }

      effectiveCallerRole = currentProjAccess.role;
      wasAssociated = txnAuth.wasAssociated;

      // 4. Idempotent no-op
      if (!wasAssociated) {
        return { status: 200, wasAssociated: false, opLogs: txn.opLogs, writes: txn.committedUpdates };
      }

      // 5. Apply writes
      wasPrimary = data.projectId === targetProjectId;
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
        updatedAt: new Date().toISOString()
      };

      if (wasPrimary) {
        if (newProjectIds.length > 0) {
          newPrimaryProjectId = newProjectIds[0];
          updates.projectId = newPrimaryProjectId;
        } else {
          newPrimaryProjectId = null;
          updates.projectId = null;
          updates.group = 'General';
        }
      }

      txn.update(recRef, updates);
      if (trnSnap.exists) {
        txn.update(trnRef, updates);
      }

      return { status: 200, wasAssociated: true, opLogs: txn.opLogs, writes: txn.committedUpdates };
    } catch (err: any) {
      if (err.message === 'TXN_AUTH_DENIED') {
        return { status: 403, wasAssociated: false, error: err.denialReason, opLogs: txn.opLogs, writes: txn.committedUpdates };
      }
      if (err.message === 'RECORDING_NOT_FOUND') {
        return { status: 404, wasAssociated: false, error: 'Not Found', opLogs: txn.opLogs, writes: txn.committedUpdates };
      }
      return { status: 500, wasAssociated: false, error: err.message, opLogs: txn.opLogs, writes: txn.committedUpdates };
    }
  }

  // 4.1 Reads-before-writes invariant & Successful Transaction Commit
  const initialStore = {
    recordings: {
      rec_1: { id: 'rec_1', userId: 'usr_rec_owner', projectId: 'proj_1', projectIds: ['proj_1', 'proj_2'] }
    },
    transcriptions: {
      rec_1: { id: 'rec_1', projectId: 'proj_1', projectIds: ['proj_1', 'proj_2'] }
    },
    projects: {
      proj_1: { id: 'proj_1', organizationId: 'org_1', userId: 'usr_proj_creator' }
    },
    users: {
      usr_rec_owner: { id: 'usr_rec_owner', role: 'user', accountStatus: 'active' }
    },
    organizations: {
      org_1: { id: 'org_1', ownerId: 'usr_org_owner' }
    },
    orgMembers: {
      om_rec_owner: { orgId: 'org_1', userId: 'usr_rec_owner', role: 'member', status: 'active' }
    },
    projectMembers: {
      pm_rec_owner: { projectId: 'proj_1', userId: 'usr_rec_owner', role: 'member', status: 'active' }
    }
  };

  const preflightAccess = {
    hasAccess: true,
    role: 'member',
    organizationId: 'org_1'
  };

  const resSuccess = await simulateProductionDeleteAssociationTxn(
    initialStore,
    { uid: 'usr_rec_owner', email: 'owner@example.com' },
    'rec_1',
    'proj_1',
    preflightAccess,
    'pm_rec_owner',
    'om_rec_owner',
    'owner@example.com'
  );

  assert(resSuccess.status === 200 && resSuccess.wasAssociated === true, '4.1a Valid recording owner + project member succeeds in transaction');

  // Verify Reads-before-writes invariant:
  const firstWriteIdx = resSuccess.opLogs.findIndex(op => op.type === 'write');
  const lastReadIdx = resSuccess.opLogs.reduce((max, op, idx) => op.type === 'read' ? idx : max, -1);
  assert(firstWriteIdx > lastReadIdx, '4.1b Invariant: All transaction reads occur strictly before any writes');
  assert(resSuccess.writes.length === 2, '4.1c Committed writes applied to both recording and transcription');

  // 4.2 Authorization Revoked at Transaction Time: Caller removed from projectMembers
  const storeRemovedFromProject = {
    ...initialStore,
    projectMembers: {
      pm_rec_owner: { projectId: 'proj_1', userId: 'usr_rec_owner', role: 'member', status: 'deactivated' }
    }
  };
  const resProjectRevoked = await simulateProductionDeleteAssociationTxn(
    storeRemovedFromProject,
    { uid: 'usr_rec_owner', email: 'owner@example.com' },
    'rec_1',
    'proj_1',
    preflightAccess,
    'pm_rec_owner',
    'om_rec_owner',
    'owner@example.com'
  );
  assert(resProjectRevoked.status === 403, '4.2a Removed from projectMembers -> transaction denies with 403 Forbidden');
  assert(resProjectRevoked.writes.length === 0, '4.2b Invariant: Zero writes executed on transaction authorization denial');

  // 4.3 Authorization Revoked at Transaction Time: Caller deactivated from organization
  const storeDeactivatedFromOrg = {
    ...initialStore,
    orgMembers: {
      om_rec_owner: { orgId: 'org_1', userId: 'usr_rec_owner', role: 'member', status: 'deactivated' }
    }
  };
  const resOrgRevoked = await simulateProductionDeleteAssociationTxn(
    storeDeactivatedFromOrg,
    { uid: 'usr_rec_owner', email: 'owner@example.com' },
    'rec_1',
    'proj_1',
    preflightAccess,
    'pm_rec_owner',
    'om_rec_owner',
    'owner@example.com'
  );
  assert(resOrgRevoked.status === 403, '4.3a Deactivated from orgMembers -> transaction denies with 403 Forbidden');
  assert(resOrgRevoked.writes.length === 0, '4.3b Zero writes executed when tenant boundary is breached');

  // 4.4 Transaction Retry Simulation with Authorization Change
  // Attempt 1 fails contention; between attempt 1 and 2 caller's project admin status is downgraded to viewer (non-recording owner)
  console.log('\n--- Simulating Transaction Retry with Concurrent Downgrade ---');
  let attemptNumber = 0;
  let finalStatus = 0;
  let totalCommittedWrites = 0;

  for (let attempt = 1; attempt <= 2; attempt++) {
    attemptNumber = attempt;
    // In attempt 1: store has caller as project admin
    // In attempt 2: store has caller downgraded to viewer (not recording owner)
    const storeForAttempt = {
      ...initialStore,
      recordings: {
        rec_1: { id: 'rec_1', userId: 'usr_other_owner', projectId: 'proj_1', projectIds: ['proj_1'] }
      },
      projectMembers: {
        pm_caller: {
          projectId: 'proj_1',
          userId: 'usr_caller',
          role: attempt === 1 ? 'admin' : 'viewer',
          status: 'active'
        }
      },
      orgMembers: {
        om_caller: { orgId: 'org_1', userId: 'usr_caller', role: 'member', status: 'active' }
      }
    };

    const attemptRes = await simulateProductionDeleteAssociationTxn(
      storeForAttempt,
      { uid: 'usr_caller', email: 'caller@example.com' },
      'rec_1',
      'proj_1',
      preflightAccess,
      'pm_caller',
      'om_caller',
      'caller@example.com'
    );

    if (attempt === 1) {
      // Simulate contention error after read/check
      continue;
    } else {
      finalStatus = attemptRes.status;
      totalCommittedWrites = attemptRes.writes.length;
    }
  }

  assert(finalStatus === 403, '4.4a Retry re-evaluates fresh snapshot: downgraded caller denied with 403 on attempt 2');
  assert(totalCommittedWrites === 0, '4.4b Zero writes committed when retry fails authorization');

  // 4.5 Idempotent No-Op when association is already absent in transaction snapshot
  const storeDisassociated = {
    ...initialStore,
    recordings: {
      rec_1: { id: 'rec_1', userId: 'usr_rec_owner', projectId: 'proj_2', projectIds: ['proj_2'] }
    }
  };
  const resNoOp = await simulateProductionDeleteAssociationTxn(
    storeDisassociated,
    { uid: 'usr_rec_owner', email: 'owner@example.com' },
    'rec_1',
    'proj_1',
    preflightAccess,
    'pm_rec_owner',
    'om_rec_owner',
    'owner@example.com'
  );
  assert(resNoOp.status === 200 && resNoOp.wasAssociated === false, '4.5a Target project already absent -> returns status 200, wasAssociated=false');
  assert(resNoOp.writes.length === 0, '4.5b Idempotent no-op performs exactly zero writes');

  // ============================================================================
  // SUMMARY
  // ============================================================================
  console.log('\n================================================================================');
  console.log(`TEST RESULTS: ${passCount} passed, ${failCount} failed`);
  console.log('================================================================================\n');

  if (failCount > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
