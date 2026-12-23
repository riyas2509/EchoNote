/**
 * EchoNote Security Remediation S2.1.4.1 Test Suite
 *
 * Covers:
 * [PRODUCTION_HELPER_UNIT_TESTS]
 * 1. Supplied organization snapshot ID does not match fresh project organization ID -> denied.
 * 2. Fresh project is org-owned but matching org doc not read / missing -> denied.
 * 3. Org-member role: 'owner' without authoritative org ownership does NOT grant supervisor privileges.
 * 4. Active org-member role: 'org_admin' still grants supervisor privileges, subject to MFA.
 * 5. Actual verified organization owner still receives supervisor privileges, subject to MFA.
 * 6. Former owner with active ordinary membership receives only ordinary-member access.
 * 7. Former owner without active membership is denied, even if direct project creator or has project-member document.
 * 8. Platform-admin break-glass operational override preserved after two-part check.
 *
 * [MIRRORED_MOCK_TRANSACTION_HARNESS_TESTS]
 * 9. Project organization changes from Org A to Org B between preflight and transaction. An Org A owner without valid Org B membership is denied.
 * 10. Project organization changes between preflight and transaction, and old Org A doc is mistakenly supplied -> helper denies.
 * 11. Transaction retry where project organization changes between attempts: recomputed authorization denies when caller no longer belongs to new organization.
 * 12. Reads-before-writes invariant: all reads happen before any write, and authorization denial produces zero committed writes.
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
  console.log('🛡️  S2.1.4.1 — TRANSACTION-TIME ORG BINDING & SUPERVISOR ROLE GAPS');
  console.log('================================================================================\n');

  // ============================================================================
  // SECTION 1: [PRODUCTION_HELPER_UNIT_TESTS]
  // ============================================================================
  console.log('--- SECTION 1: [PRODUCTION_HELPER_UNIT_TESTS] Production Helper Unit Tests ---');

  const projOrgB = createMockDocSnap('proj_1', {
    id: 'proj_1',
    organizationId: 'org_B',
    userId: 'usr_creator'
  });

  const orgDocA = createMockDocSnap('org_A', {
    id: 'org_A',
    ownerId: 'usr_org_a_owner'
  });

  const orgDocB = createMockDocSnap('org_B', {
    id: 'org_B',
    ownerId: 'usr_org_b_owner'
  });

  // 1.1 Snapshot ID mismatch: Supplied organization snapshot ID does not match fresh project organization ID
  const resMismatch = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_a_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: orgDocA // org_A passed for project belonging to org_B!
  });
  assert(
    resMismatch.hasAccess === false &&
    resMismatch.reason?.includes('Organization snapshot does not match project organization'),
    '1.1 Supplied organization snapshot ID does not match fresh project organization ID -> denied'
  );

  // 1.2 Matching org doc not read / missing for org project
  const resMissingOrg = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_b_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: null
  });
  assert(
    resMissingOrg.hasAccess === false &&
    resMissingOrg.reason?.includes('Target organization not found'),
    '1.2 Organization-owned project without matching organization snapshot -> denied'
  );

  // 1.3 Org-member role: 'owner' without authoritative organization ownership does NOT grant supervisor privileges
  // Caller has an active orgMember document with role: 'owner', but organization doc ownerId is usr_org_b_owner!
  const orgMemberRoleOwner = createMockDocSnap('om_imposter_owner', {
    orgId: 'org_B',
    userId: 'usr_fake_owner',
    role: 'owner',
    status: 'active'
  });
  const resMemberRoleOwnerNoProject = revalidateProjectAccessTxn({
    user: { uid: 'usr_fake_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: orgDocB,
    orgMemberDocSnap: orgMemberRoleOwner,
    projectMemberDocSnap: null
  });
  assert(
    resMemberRoleOwnerNoProject.hasAccess === false &&
    resMemberRoleOwnerNoProject.isOrgAdmin === false &&
    resMemberRoleOwnerNoProject.reason?.includes('not a member of this project'),
    '1.3 Org-member role: "owner" without authoritative organization ownership does NOT grant supervisor privileges'
  );

  // 1.4 Active org-member role: 'org_admin' still grants supervisor privileges, subject to MFA
  const orgMemberRoleAdmin = createMockDocSnap('om_real_admin', {
    orgId: 'org_B',
    userId: 'usr_org_b_admin',
    role: 'org_admin',
    status: 'active'
  });
  const resAdminSupervisor = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_b_admin' },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: orgDocB,
    orgMemberDocSnap: orgMemberRoleAdmin,
    projectMemberDocSnap: null
  });
  assert(
    resAdminSupervisor.hasAccess === true &&
    resAdminSupervisor.isOrgAdmin === true &&
    resAdminSupervisor.role === 'admin',
    '1.4 Active org-member role: "org_admin" grants supervisor privileges'
  );

  // 1.5 Actual verified organization owner still receives supervisor privileges, subject to MFA
  const resRealOwner = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_b_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: orgDocB
  });
  assert(
    resRealOwner.hasAccess === true &&
    resRealOwner.isOrgAdmin === true &&
    resRealOwner.isOwner === false, // supervisory admin on project since not direct creator
    '1.5 Actual verified organization owner receives supervisor privileges'
  );

  // 1.6 Former owner with active ordinary membership receives only ordinary-member access (no supervisory access)
  const pmForOrdinary = createMockDocSnap('pm_ordinary', {
    projectId: 'proj_1',
    userId: 'usr_former_owner',
    role: 'viewer',
    status: 'active'
  });
  const omOrdinary = createMockDocSnap('om_ordinary', {
    orgId: 'org_B',
    userId: 'usr_former_owner',
    role: 'member',
    status: 'active'
  });
  const resFormerOwnerWithMembership = revalidateProjectAccessTxn({
    user: { uid: 'usr_former_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: orgDocB,
    orgMemberDocSnap: omOrdinary,
    projectMemberDocSnap: pmForOrdinary
  });
  assert(
    resFormerOwnerWithMembership.hasAccess === true &&
    resFormerOwnerWithMembership.isOrgAdmin === false &&
    resFormerOwnerWithMembership.role === 'viewer',
    '1.6 Former owner with active ordinary membership receives only ordinary-member access'
  );

  // 1.7 Former owner without active membership is denied, even if direct project creator or has projectMember doc
  const resFormerOwnerNoMembership = revalidateProjectAccessTxn({
    user: { uid: 'usr_creator' }, // user is direct project creator!
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    orgDocSnap: orgDocB,
    orgMemberDocSnap: null // no active membership in org_B
  });
  assert(
    resFormerOwnerNoMembership.hasAccess === false &&
    resFormerOwnerNoMembership.reason?.includes('Tenant isolation'),
    '1.7 Former owner/creator without active org membership strictly DENIED by tenant boundary'
  );

  // 1.8 Platform admin operational override preserved after two-part check
  const userAdminDoc = createMockDocSnap('usr_platform_admin', {
    role: 'admin',
    accountStatus: 'active',
    disabled: false
  });
  const resPlatformAdmin = revalidateProjectAccessTxn({
    user: { uid: 'usr_platform_admin', platform_admin: true },
    targetProjectId: 'proj_1',
    projectDocSnap: projOrgB,
    userDocSnap: userAdminDoc
  });
  assert(
    resPlatformAdmin.hasAccess === true &&
    resPlatformAdmin.isPlatformAdmin === true &&
    resPlatformAdmin.role === 'owner',
    '1.8 Platform-admin operational override preserved unconditionally without org membership'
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

  class MockHarnessTransaction {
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

  // Exact transactional algorithm mirroring server.ts S2.1.4.1 implementation
  async function simulateTransactionCallback(
    store: Record<string, Record<string, any>>,
    reqUser: any,
    recordingId: string,
    targetProjectId: string,
    preflightTargetProjAccess: any,
    preflightPmDocId: string | null,
    preflightOrgMemberDocId: string | null,
    callerEmail?: string
  ): Promise<{ status: number; wasAssociated: boolean; error?: string; opLogs: TransactionOpLog[]; writes: any[] }> {
    const txn = new MockHarnessTransaction(store);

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
      // 1. Transaction reads
      const docSnap = await txn.get(recRef);
      if (!docSnap.exists) {
        throw new Error('RECORDING_NOT_FOUND');
      }
      const trnSnap = await txn.get(trnRef);

      // S2.1.4.1 (Issue 1): Read fresh project document first
      const projDocSnap = await txn.get(projRef);

      // Derive authoritative organization ID exclusively from fresh project snapshot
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
        // Only supply preflight orgMember doc if fresh project still belongs to exact preflight organization
        if (freshOrgId === targetProjectOrgId && preflightOrgMemberDocId) {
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

      if (!wasAssociated) {
        return { status: 200, wasAssociated: false, opLogs: txn.opLogs, writes: txn.committedUpdates };
      }

      // 4. Writes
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

  // 2.1 Project organization changes from Org A to Org B between preflight and transaction.
  // Org A owner without valid Org B membership must be denied.
  const storeProjectMoved = {
    recordings: {
      rec_1: { id: 'rec_1', userId: 'usr_other', projectId: 'proj_1', projectIds: ['proj_1'] }
    },
    transcriptions: {
      rec_1: { id: 'rec_1', projectId: 'proj_1', projectIds: ['proj_1'] }
    },
    projects: {
      proj_1: { id: 'proj_1', organizationId: 'org_B', userId: 'usr_creator' } // moved to org_B!
    },
    users: {
      usr_org_a_owner: { id: 'usr_org_a_owner', role: 'user', accountStatus: 'active' }
    },
    organizations: {
      org_A: { id: 'org_A', ownerId: 'usr_org_a_owner' },
      org_B: { id: 'org_B', ownerId: 'usr_org_b_owner' }
    },
    orgMembers: {
      om_org_a: { orgId: 'org_A', userId: 'usr_org_a_owner', role: 'owner', status: 'active' }
    },
    projectMembers: {}
  };

  const preflightAccessOrgA = {
    hasAccess: true,
    role: 'owner',
    organizationId: 'org_A' // preflight thought it belonged to org_A
  };

  const resOrgMoved = await simulateTransactionCallback(
    storeProjectMoved,
    { uid: 'usr_org_a_owner', email: 'owner_a@example.com' },
    'rec_1',
    'proj_1',
    preflightAccessOrgA,
    null,
    'om_org_a',
    'owner_a@example.com'
  );
  assert(resOrgMoved.status === 403, '2.1 Project moved from Org A to Org B -> Org A owner denied with 403 Forbidden');
  assert(resOrgMoved.writes.length === 0, '2.1 Zero writes committed when project organization moved');

  // 2.2 Project organization changes and old organization document is mistakenly supplied to helper
  const resOldOrgSupplied = revalidateProjectAccessTxn({
    user: { uid: 'usr_org_a_owner' },
    targetProjectId: 'proj_1',
    projectDocSnap: createMockDocSnap('proj_1', { organizationId: 'org_B' }),
    orgDocSnap: createMockDocSnap('org_A', { ownerId: 'usr_org_a_owner' }) // Old Org A doc
  });
  assert(
    resOldOrgSupplied.hasAccess === false &&
    resOldOrgSupplied.reason?.includes('Organization snapshot does not match project organization'),
    '2.2 Old organization snapshot supplied to helper is strictly rejected'
  );

  // 2.3 Transaction retry where project organization changes between attempts
  console.log('\n--- Simulating Retry with Concurrent Project Organization Change ---');
  let attemptStatus = 0;
  let attemptWrites = 0;

  for (let attempt = 1; attempt <= 2; attempt++) {
    // Attempt 1: Project belongs to org_A, caller is owner
    // Attempt 2: Project concurrently moved to org_B, caller not in org_B
    const storeForAttempt = {
      ...storeProjectMoved,
      projects: {
        proj_1: {
          id: 'proj_1',
          organizationId: attempt === 1 ? 'org_A' : 'org_B',
          userId: 'usr_creator'
        }
      }
    };

    const resAttempt = await simulateTransactionCallback(
      storeForAttempt,
      { uid: 'usr_org_a_owner', email: 'owner_a@example.com' },
      'rec_1',
      'proj_1',
      preflightAccessOrgA,
      null,
      'om_org_a',
      'owner_a@example.com'
    );

    if (attempt === 1) {
      assert(resAttempt.status === 200, '2.3a Attempt 1 authorized when project was in Org A');
      // Contention retry happens...
      continue;
    } else {
      attemptStatus = resAttempt.status;
      attemptWrites = resAttempt.writes.length;
    }
  }

  assert(attemptStatus === 403, '2.3b Attempt 2 recomputes fresh project org and denies with 403 Forbidden');
  assert(attemptWrites === 0, '2.3c Zero writes committed on denied retry');

  // 2.4 Reads-before-writes invariant: All reads occur before any writes
  const storeSuccessfulOwnerB = {
    ...storeProjectMoved,
    users: {
      usr_org_b_owner: { id: 'usr_org_b_owner', role: 'user', accountStatus: 'active' }
    }
  };
  const preflightAccessOrgB = {
    hasAccess: true,
    role: 'owner',
    organizationId: 'org_B'
  };
  const resOwnerB = await simulateTransactionCallback(
    storeSuccessfulOwnerB,
    { uid: 'usr_org_b_owner', email: 'owner_b@example.com' },
    'rec_1',
    'proj_1',
    preflightAccessOrgB,
    null,
    null,
    'owner_b@example.com'
  );

  assert(resOwnerB.status === 200 && resOwnerB.wasAssociated === true, '2.4a Org B owner succeeds when project is in Org B');
  const firstWrite = resOwnerB.opLogs.findIndex(op => op.type === 'write');
  const lastRead = resOwnerB.opLogs.reduce((max, op, idx) => op.type === 'read' ? idx : max, -1);
  assert(firstWrite > lastRead, '2.4b Invariant: All transaction reads occur strictly before any writes');
  assert(resOwnerB.writes.length === 2, '2.4c Exactly two updates committed on successful removal');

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
