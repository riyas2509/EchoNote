/**
 * EchoNote Security Remediation S2.1.4.2 Test Suite
 *
 * Covers:
 * [PRODUCTION_HELPER_UNIT_TESTS]
 * 1. Non-authoritative active 'owner' membership under MFA_REQUIRED_ADMINS without session MFA:
 *    ordinary-member MFA policy applies; no owner-only MFA requirement.
 * 2. Non-authoritative active 'owner' membership under MFA_ENFORCED_ALL without session MFA:
 *    access is denied (mfaRequired: true).
 * 3. Non-authoritative active 'owner' membership with valid session MFA:
 *    access is allowed only according to ordinary project membership/creator permissions,
 *    never supervisory permissions.
 * 4. Non-authoritative active 'owner' membership without project membership or creator status:
 *    denied with "User is not a member of this project" even with valid session MFA.
 * 5. Verified current organization owner under MFA_REQUIRED_ADMINS without session MFA:
 *    access is denied (mfaRequired: true).
 * 6. Active org_admin under MFA_REQUIRED_ADMINS without session MFA:
 *    access is denied (mfaRequired: true).
 * 7. Active ordinary member remains subject to existing policy:
 *    allowed under MFA_REQUIRED_ADMINS, denied under MFA_ENFORCED_ALL without session MFA.
 *
 * [MIRRORED_MOCK_TRANSACTION_HARNESS_TESTS]
 * 8. Transaction callback: non-authoritative 'owner' with valid project membership succeeds under MFA_REQUIRED_ADMINS without 2FA.
 * 9. Transaction callback: verified org owner without session MFA is denied under MFA_REQUIRED_ADMINS with zero writes.
 */

import {
  revalidateProjectAccessTxn,
  revalidateRecordingAssociationRemovalTxn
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

async function runTests() {
  console.log('\n================================================================================');
  console.log('🛡️  S2.1.4.2 — EFFECTIVE MFA ROLE FOR NON-AUTHORITATIVE ORG-MEMBER OWNERS');
  console.log('================================================================================\n');

  // ============================================================================
  // SECTION 1: [PRODUCTION_HELPER_UNIT_TESTS]
  // ============================================================================
  console.log('--- SECTION 1: [PRODUCTION_HELPER_UNIT_TESTS] Helper Unit Tests ---');

  const projectDoc = createMockDocSnap('proj_1', {
    id: 'proj_1',
    organizationId: 'org_1',
    userId: 'usr_creator'
  });

  const orgDocAdminMfa = createMockDocSnap('org_1', {
    id: 'org_1',
    ownerId: 'usr_actual_owner',
    securitySettings: { mfaRequirement: 'MFA_REQUIRED_ADMINS', mfaPolicy: 'MFA_REQUIRED_ADMINS' }
  });

  const orgDocEnforcedAllMfa = createMockDocSnap('org_1', {
    id: 'org_1',
    ownerId: 'usr_actual_owner',
    securitySettings: { mfaRequirement: 'MFA_ENFORCED_ALL', mfaPolicy: 'MFA_ENFORCED_ALL' }
  });

  // Non-authoritative active orgMember doc with role: 'owner'
  const nonAuthoritativeOwnerMemberDoc = createMockDocSnap('om_non_auth_owner', {
    orgId: 'org_1',
    userId: 'usr_non_auth_owner',
    role: 'owner',
    status: 'active'
  });

  // Project member doc for usr_non_auth_owner with role: 'viewer'
  const viewerPmDoc = createMockDocSnap('pm_viewer', {
    projectId: 'proj_1',
    userId: 'usr_non_auth_owner',
    role: 'viewer',
    status: 'active'
  });

  // 1.1 Non-authoritative active owner under MFA_REQUIRED_ADMINS, without session MFA
  // Ordinary member MFA policy applies -> no owner-only MFA requirement!
  const resNonAuthNoMfa = revalidateProjectAccessTxn({
    user: { uid: 'usr_non_auth_owner' }, // no second factor
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocAdminMfa,
    orgMemberDocSnap: nonAuthoritativeOwnerMemberDoc,
    projectMemberDocSnap: viewerPmDoc
  });
  assert(
    resNonAuthNoMfa.hasAccess === true &&
    resNonAuthNoMfa.role === 'viewer' &&
    resNonAuthNoMfa.isOrgAdmin === false &&
    !resNonAuthNoMfa.mfaRequired,
    '1.1 Non-authoritative owner under MFA_REQUIRED_ADMINS without session MFA: treated as ordinary member for MFA, succeeds with project role'
  );

  // 1.2 Non-authoritative active owner under MFA_ENFORCED_ALL, without session MFA
  // Enforced for all members -> access is denied
  const resNonAuthEnforcedAll = revalidateProjectAccessTxn({
    user: { uid: 'usr_non_auth_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocEnforcedAllMfa,
    orgMemberDocSnap: nonAuthoritativeOwnerMemberDoc,
    projectMemberDocSnap: viewerPmDoc
  });
  assert(
    resNonAuthEnforcedAll.hasAccess === false &&
    resNonAuthEnforcedAll.mfaRequired === true,
    '1.2 Non-authoritative owner under MFA_ENFORCED_ALL without session MFA: access is denied (mfaRequired: true)'
  );

  // 1.3 Non-authoritative active owner with valid session MFA
  // Access is allowed ONLY according to ordinary project permissions, NOT supervisory permissions
  const resNonAuthWithMfa = revalidateProjectAccessTxn({
    user: { uid: 'usr_non_auth_owner', sign_in_second_factor: 'totp' },
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocAdminMfa,
    orgMemberDocSnap: nonAuthoritativeOwnerMemberDoc,
    projectMemberDocSnap: viewerPmDoc
  });
  assert(
    resNonAuthWithMfa.hasAccess === true &&
    resNonAuthWithMfa.role === 'viewer' &&
    resNonAuthWithMfa.isOrgAdmin === false &&
    resNonAuthWithMfa.permissions?.canManageProject === false &&
    resNonAuthWithMfa.permissions?.canDeleteProject === false,
    '1.3 Non-authoritative owner with session MFA: allowed only as ordinary viewer, no supervisory permissions'
  );

  // 1.4 Non-authoritative active owner without project membership or creator status
  // Denied because they do not have supervisory access
  const resNonAuthNoPm = revalidateProjectAccessTxn({
    user: { uid: 'usr_non_auth_owner', sign_in_second_factor: 'totp' },
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocAdminMfa,
    orgMemberDocSnap: nonAuthoritativeOwnerMemberDoc,
    projectMemberDocSnap: null
  });
  assert(
    resNonAuthNoPm.hasAccess === false &&
    resNonAuthNoPm.reason?.includes('not a member of this project'),
    '1.4 Non-authoritative owner without project membership: denied access even with valid MFA'
  );

  // 1.5 Verified current organization owner under MFA_REQUIRED_ADMINS without session MFA
  // Evaluated as owner -> denied
  const resRealOwnerNoMfa = revalidateProjectAccessTxn({
    user: { uid: 'usr_actual_owner' }, // no second factor
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocAdminMfa
  });
  assert(
    resRealOwnerNoMfa.hasAccess === false &&
    resRealOwnerNoMfa.mfaRequired === true,
    '1.5 Verified organization owner under MFA_REQUIRED_ADMINS without session MFA: access is denied (mfaRequired: true)'
  );

  // 1.6 Active org_admin under MFA_REQUIRED_ADMINS without session MFA
  // Evaluated as org_admin -> denied
  const orgAdminMemberDoc = createMockDocSnap('om_admin', {
    orgId: 'org_1',
    userId: 'usr_admin',
    role: 'org_admin',
    status: 'active'
  });
  const resAdminNoMfa = revalidateProjectAccessTxn({
    user: { uid: 'usr_admin' }, // no second factor
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocAdminMfa,
    orgMemberDocSnap: orgAdminMemberDoc
  });
  assert(
    resAdminNoMfa.hasAccess === false &&
    resAdminNoMfa.mfaRequired === true,
    '1.6 Active org_admin under MFA_REQUIRED_ADMINS without session MFA: access is denied (mfaRequired: true)'
  );

  // 1.7 Active ordinary member remains subject to existing policy
  const ordinaryMemberDoc = createMockDocSnap('om_ordinary', {
    orgId: 'org_1',
    userId: 'usr_ordinary',
    role: 'member',
    status: 'active'
  });
  const ordinaryPmDoc = createMockDocSnap('pm_ordinary', {
    projectId: 'proj_1',
    userId: 'usr_ordinary',
    role: 'member',
    status: 'active'
  });
  const resOrdinaryUnderAdminMfa = revalidateProjectAccessTxn({
    user: { uid: 'usr_ordinary' },
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocAdminMfa,
    orgMemberDocSnap: ordinaryMemberDoc,
    projectMemberDocSnap: ordinaryPmDoc
  });
  assert(
    resOrdinaryUnderAdminMfa.hasAccess === true &&
    resOrdinaryUnderAdminMfa.role === 'viewer',
    '1.7a Ordinary member under MFA_REQUIRED_ADMINS: allowed without second factor'
  );

  const resOrdinaryUnderEnforcedAll = revalidateProjectAccessTxn({
    user: { uid: 'usr_ordinary' },
    targetProjectId: 'proj_1',
    projectDocSnap: projectDoc,
    orgDocSnap: orgDocEnforcedAllMfa,
    orgMemberDocSnap: ordinaryMemberDoc,
    projectMemberDocSnap: ordinaryPmDoc
  });
  assert(
    resOrdinaryUnderEnforcedAll.hasAccess === false &&
    resOrdinaryUnderEnforcedAll.mfaRequired === true,
    '1.7b Ordinary member under MFA_ENFORCED_ALL: denied without second factor'
  );

  // ============================================================================
  // SECTION 2: [MIRRORED_MOCK_TRANSACTION_HARNESS_TESTS]
  // ============================================================================
  console.log('\n--- SECTION 2: [MIRRORED_MOCK_TRANSACTION_HARNESS_TESTS] Harness Tests ---');

  interface TransactionOpLog {
    type: 'read' | 'write';
    collection: string;
    docId: string;
    details?: any;
  }

  class MockTransactionHarness {
    public opLogs: TransactionOpLog[] = [];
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

  async function simulateTxn(
    store: Record<string, Record<string, any>>,
    reqUser: any,
    recordingId: string,
    targetProjectId: string,
    preflightTargetProjAccess: any,
    preflightPmDocId: string | null,
    preflightOrgMemberDocId: string | null,
    callerEmail?: string
  ): Promise<{ status: number; wasAssociated: boolean; error?: string; opLogs: TransactionOpLog[]; writes: any[] }> {
    const txn = new MockTransactionHarness(store);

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
      const docSnap = await txn.get(recRef);
      if (!docSnap.exists) {
        throw new Error('RECORDING_NOT_FOUND');
      }
      const trnSnap = await txn.get(trnRef);

      const projDocSnap = await txn.get(projRef);
      const freshProjectData = projDocSnap.data() || {};
      const freshOrgId = (typeof freshProjectData.organizationId === 'string' && freshProjectData.organizationId.trim())
        ? freshProjectData.organizationId.trim()
        : ((typeof freshProjectData.orgId === 'string' && freshProjectData.orgId.trim())
            ? freshProjectData.orgId.trim()
            : null);

      const userDocSnap = await txn.get(userRef);

      let orgDocSnap: any = null;
      let orgMemberDocSnap: any = null;
      if (freshOrgId) {
        orgDocSnap = await txn.get({ collection: 'organizations', id: freshOrgId });
        if (freshOrgId === targetProjectOrgId && preflightOrgMemberDocId) {
          orgMemberDocSnap = await txn.get({ collection: 'orgMembers', id: preflightOrgMemberDocId });
        }
      }

      let pmDocSnap: any = null;
      if (preflightPmDocId) {
        pmDocSnap = await txn.get({ collection: 'projectMembers', id: preflightPmDocId });
      }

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

      if (!wasAssociated) {
        return { status: 200, wasAssociated: false, opLogs: txn.opLogs, writes: txn.committedUpdates };
      }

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

  // 2.1 Transaction callback: Non-authoritative 'owner' with valid project membership
  // under MFA_REQUIRED_ADMINS succeeds without 2FA
  const storeNonAuthOwner = {
    recordings: {
      rec_1: { id: 'rec_1', userId: 'usr_non_auth_owner', projectId: 'proj_1', projectIds: ['proj_1'] }
    },
    transcriptions: {
      rec_1: { id: 'rec_1', projectId: 'proj_1', projectIds: ['proj_1'] }
    },
    projects: {
      proj_1: { id: 'proj_1', organizationId: 'org_1', userId: 'usr_creator' }
    },
    users: {
      usr_non_auth_owner: { id: 'usr_non_auth_owner', role: 'user', accountStatus: 'active' }
    },
    organizations: {
      org_1: {
        id: 'org_1',
        ownerId: 'usr_actual_owner', // actual owner is different!
        securitySettings: { mfaRequirement: 'MFA_REQUIRED_ADMINS' }
      }
    },
    orgMembers: {
      om_non_auth_owner: { orgId: 'org_1', userId: 'usr_non_auth_owner', role: 'owner', status: 'active' }
    },
    projectMembers: {
      pm_viewer: { projectId: 'proj_1', userId: 'usr_non_auth_owner', role: 'member', status: 'active' }
    }
  };

  const preflightAccess = {
    hasAccess: true,
    role: 'member',
    organizationId: 'org_1'
  };

  const resTxnNonAuthOwner = await simulateTxn(
    storeNonAuthOwner,
    { uid: 'usr_non_auth_owner', email: 'user@example.com' }, // no second factor!
    'rec_1',
    'proj_1',
    preflightAccess,
    'pm_viewer',
    'om_non_auth_owner',
    'user@example.com'
  );
  assert(
    resTxnNonAuthOwner.status === 200 && resTxnNonAuthOwner.wasAssociated === true,
    '2.1 Transaction: non-authoritative "owner" succeeds under MFA_REQUIRED_ADMINS without session MFA'
  );
  assert(resTxnNonAuthOwner.writes.length === 2, '2.1 Transaction writes applied upon successful authorization');

  // 2.2 Transaction callback: Verified org owner without session MFA is denied under MFA_REQUIRED_ADMINS
  const storeRealOwner = {
    ...storeNonAuthOwner,
    users: {
      usr_actual_owner: { id: 'usr_actual_owner', role: 'user', accountStatus: 'active' }
    }
  };
  const resTxnRealOwner = await simulateTxn(
    storeRealOwner,
    { uid: 'usr_actual_owner', email: 'owner@example.com' }, // actual owner without session MFA!
    'rec_1',
    'proj_1',
    { hasAccess: true, role: 'owner', organizationId: 'org_1' },
    null,
    null,
    'owner@example.com'
  );
  assert(
    resTxnRealOwner.status === 403,
    '2.2 Transaction: verified org owner denied under MFA_REQUIRED_ADMINS without session MFA'
  );
  assert(resTxnRealOwner.writes.length === 0, '2.2 Zero writes committed on owner MFA denial');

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
