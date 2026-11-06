/**
 * EchoNote SEC-03 Step 2B: Schema & Security Rules Remediation Test Suite
 *
 * Validates:
 * 1. Canonical organization field typing in Project interface (types.ts).
 * 2. Backend precedence when only organizationId exists.
 * 3. Backend precedence when only legacy orgId exists.
 * 4. Backend precedence when both fields match.
 * 5. Conflicting-field precedence: organizationId strictly takes precedence over orgId.
 * 6. Organization owner list authorization for organizationId query.
 * 7. Organization admin list authorization for organizationId query.
 * 8. Unrelated organization denial: Admin of Org A attempting to query Org B is denied.
 * 9. Cross-organization isolation: Non-members cannot access org projects.
 * 10. Ordinary member and viewer denial of organization-wide project listing.
 * 11. Personal project access: Creator retains full access via userId == request.auth.uid.
 * 12. Source static AST and integrity verification of write paths in App.tsx, OrganizationDashboard.tsx, firestore.rules, and types.ts.
 */

import fs from 'fs';
import path from 'path';
import type { Project } from '../types.ts';
import { resolveProjectAccess } from '../middleware/auth.ts';

// Deterministic in-memory mock Firestore supporting chained .where() and .doc()
function createMockFirestoreDb(docs: Record<string, any>) {
  function getDocsForCollection(collName: string): Array<{ id: string; data: any; ref: any }> {
    const prefix = `${collName}/`;
    return Object.entries(docs)
      .filter(([k]) => k.startsWith(prefix) && !k.substring(prefix.length).includes('/'))
      .map(([k, v]) => ({
        id: k.substring(prefix.length),
        data: v,
        ref: { id: k.substring(prefix.length), path: k }
      }));
  }

  function createQuery(collName: string, filters: Array<{ field: string; op: string; val: any }> = [], limitVal?: number): any {
    return {
      where: (field: string, op: string, val: any) => {
        return createQuery(collName, [...filters, { field, op, val }], limitVal);
      },
      limit: (n: number) => {
        return createQuery(collName, filters, n);
      },
      get: async () => {
        let items = getDocsForCollection(collName);
        for (const f of filters) {
          items = items.filter(item => {
            const itemVal = item.data?.[f.field];
            if (f.op === '==') {
              if (typeof itemVal === 'string' && typeof f.val === 'string') {
                return itemVal.toLowerCase() === f.val.toLowerCase();
              }
              return itemVal === f.val;
            }
            if (f.op === '!=') return itemVal !== f.val;
            return true;
          });
        }
        if (typeof limitVal === 'number') {
          items = items.slice(0, limitVal);
        }
        return {
          empty: items.length === 0,
          size: items.length,
          docs: items.map(item => ({
            id: item.id,
            ref: item.ref,
            exists: true,
            data: () => JSON.parse(JSON.stringify(item.data))
          }))
        };
      }
    };
  }

  return {
    collection: (collName: string) => {
      const queryObj = createQuery(collName);
      return {
        ...queryObj,
        doc: (docId: string) => {
          const fullPath = `${collName}/${docId}`;
          const data = docs[fullPath];
          return {
            id: docId,
            path: fullPath,
            get: async () => ({
              id: docId,
              exists: !!data,
              data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined)
            })
          };
        }
      };
    }
  } as any;
}

async function runSec03Step2BTests() {
  console.log('🧪 Starting test_sec03_step2b_schema_rules.ts...\n');
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${message}`);
      failed++;
    }
  }

  // ==========================================================================
  // 1. Canonical Schema & Type Contract
  // ==========================================================================
  console.log('--- 1. Canonical Organization Field Typing in Project Interface ---');
  {
    const sampleProject: Project = {
      id: 'proj_schema_test_1',
      name: 'Alpha Project',
      userId: 'usr_creator_123',
      organizationId: 'org_enterprise_alpha',
      orgId: 'org_enterprise_alpha',
      isDefault: false,
      members: [],
      createdAt: new Date().toISOString()
    };

    assert(sampleProject.organizationId === 'org_enterprise_alpha', 'Project interface accepts canonical organizationId');
    assert(sampleProject.orgId === 'org_enterprise_alpha', 'Project interface accepts legacy orgId');

    const personalProject: Project = {
      id: 'proj_personal_test',
      name: 'Personal Scratchpad',
      userId: 'usr_creator_123',
      organizationId: null,
      members: [],
      createdAt: new Date().toISOString()
    };
    assert(personalProject.organizationId === null, 'Project interface permits null organizationId for personal projects');
  }

  // ==========================================================================
  // 2. Backend Precedence & Resolution Tests (middleware/auth.ts)
  // ==========================================================================
  console.log('\n--- 2. Backend Precedence & Resolution (resolveProjectAccess) ---');

  const orgAlphaId = 'org_alpha';
  const orgBetaId = 'org_beta';
  const orgOwnerUid = 'usr_org_owner';
  const orgOwnerEmail = 'owner@alpha.com';
  const orgAdminUid = 'usr_org_admin';
  const orgAdminEmail = 'admin@alpha.com';
  const orgMemberUid = 'usr_org_member';
  const orgMemberEmail = 'member@alpha.com';
  const orgViewerUid = 'usr_org_viewer';
  const orgViewerEmail = 'viewer@alpha.com';
  const outsiderUid = 'usr_outsider';
  const outsiderEmail = 'stranger@nowhere.com';

  const baseDbState: Record<string, any> = {
    [`organizations/${orgAlphaId}`]: {
      id: orgAlphaId,
      name: 'Org Alpha',
      ownerId: orgOwnerUid,
      ownerEmail: orgOwnerEmail
    },
    [`organizations/${orgBetaId}`]: {
      id: orgBetaId,
      name: 'Org Beta',
      ownerId: 'usr_beta_owner',
      ownerEmail: 'owner@beta.com'
    },
    [`orgMembers/${orgOwnerUid}_${orgAlphaId}`]: {
      id: `${orgOwnerUid}_${orgAlphaId}`,
      orgId: orgAlphaId,
      userId: orgOwnerUid,
      email: orgOwnerEmail,
      role: 'owner',
      status: 'active'
    },
    [`orgMembers/${orgAdminUid}_${orgAlphaId}`]: {
      id: `${orgAdminUid}_${orgAlphaId}`,
      orgId: orgAlphaId,
      userId: orgAdminUid,
      email: orgAdminEmail,
      role: 'org_admin',
      status: 'active'
    },
    [`orgMembers/${orgMemberUid}_${orgAlphaId}`]: {
      id: `${orgMemberUid}_${orgAlphaId}`,
      orgId: orgAlphaId,
      userId: orgMemberUid,
      email: orgMemberEmail,
      role: 'member',
      status: 'active'
    },
    [`orgMembers/${orgViewerUid}_${orgAlphaId}`]: {
      id: `${orgViewerUid}_${orgAlphaId}`,
      orgId: orgAlphaId,
      userId: orgViewerUid,
      email: orgViewerEmail,
      role: 'viewer',
      status: 'active'
    }
  };

  // Scenario 2A: Only organizationId exists
  {
    const dbState = {
      ...baseDbState,
      'projects/proj_org_only': {
        id: 'proj_org_only',
        name: 'Canonical Project',
        userId: orgMemberUid,
        organizationId: orgAlphaId
      }
    };
    const mockDb = createMockFirestoreDb(dbState);

    const ownerRes = await resolveProjectAccess(mockDb, { uid: orgOwnerUid, email: orgOwnerEmail }, 'proj_org_only');
    assert(ownerRes.hasAccess === true, 'Org Owner accesses project with only organizationId');
    assert(ownerRes.organizationId === orgAlphaId, 'Resolution accurately identifies organizationId');
    assert(ownerRes.isOrgAdmin === true, 'Org Owner receives supervisory admin status');

    const adminRes = await resolveProjectAccess(mockDb, { uid: orgAdminUid, email: orgAdminEmail }, 'proj_org_only');
    assert(adminRes.hasAccess === true, 'Org Admin accesses project with only organizationId');
    assert(adminRes.isOrgAdmin === true, 'Org Admin receives supervisory admin status');
  }

  // Scenario 2B: Only legacy orgId exists
  {
    const dbState = {
      ...baseDbState,
      'projects/proj_legacy_only': {
        id: 'proj_legacy_only',
        name: 'Legacy Project',
        userId: orgMemberUid,
        orgId: orgAlphaId
      }
    };
    const mockDb = createMockFirestoreDb(dbState);

    const ownerRes = await resolveProjectAccess(mockDb, { uid: orgOwnerUid, email: orgOwnerEmail }, 'proj_legacy_only');
    assert(ownerRes.hasAccess === true, 'Org Owner accesses project with only legacy orgId');
    assert(ownerRes.organizationId === orgAlphaId, 'Resolution falls back to legacy orgId');

    const adminRes = await resolveProjectAccess(mockDb, { uid: orgAdminUid, email: orgAdminEmail }, 'proj_legacy_only');
    assert(adminRes.hasAccess === true, 'Org Admin accesses project with only legacy orgId');
    assert(adminRes.isOrgAdmin === true, 'Org Admin receives supervisory admin status for legacy project');
  }

  // Scenario 2C: Both fields match
  {
    const dbState = {
      ...baseDbState,
      'projects/proj_both_match': {
        id: 'proj_both_match',
        name: 'Dual Match Project',
        userId: orgMemberUid,
        organizationId: orgAlphaId,
        orgId: orgAlphaId
      }
    };
    const mockDb = createMockFirestoreDb(dbState);

    const adminRes = await resolveProjectAccess(mockDb, { uid: orgAdminUid, email: orgAdminEmail }, 'proj_both_match');
    assert(adminRes.hasAccess === true, 'Access granted when both fields match');
    assert(adminRes.organizationId === orgAlphaId, 'Resolved org matches both fields');
  }

  // Scenario 2D: Conflicting-field precedence (organizationId MUST win over orgId)
  {
    const dbState = {
      ...baseDbState,
      'projects/proj_conflict': {
        id: 'proj_conflict',
        name: 'Conflicting Fields Project',
        userId: orgMemberUid,
        organizationId: orgAlphaId,
        orgId: orgBetaId // Conflicting legacy field
      }
    };
    const mockDb = createMockFirestoreDb(dbState);

    // Caller is admin of Org Alpha. If organizationId wins, access is granted to Org Alpha.
    const alphaAdminRes = await resolveProjectAccess(mockDb, { uid: orgAdminUid, email: orgAdminEmail }, 'proj_conflict');
    assert(alphaAdminRes.hasAccess === true, 'Org Alpha admin granted access because canonical organizationId takes precedence');
    assert(alphaAdminRes.organizationId === orgAlphaId, 'Resolved organization is Org Alpha, not Org Beta');

    // Caller is admin of Org Beta. If organizationId wins, Org Beta caller is rejected under tenant isolation.
    const betaAdminRes = await resolveProjectAccess(mockDb, { uid: 'usr_beta_owner', email: 'owner@beta.com' }, 'proj_conflict');
    assert(betaAdminRes.hasAccess === false, 'Org Beta caller is denied under tenant isolation because project belongs to Org Alpha');
    assert(betaAdminRes.reason?.includes('Tenant isolation') === true, 'Rejection specifically cites tenant isolation');
  }

  // ==========================================================================
  // 3. Role-Based Supervisory Access vs Ordinary Member Restriction
  // ==========================================================================
  console.log('\n--- 3. Role-Based Supervisory Access vs Ordinary Member Restrictions ---');
  {
    const dbState = {
      ...baseDbState,
      'projects/proj_team_internal': {
        id: 'proj_team_internal',
        name: 'Internal Org Project',
        userId: 'usr_some_author',
        organizationId: orgAlphaId
      }
    };
    const mockDb = createMockFirestoreDb(dbState);

    // 1. Org Owner: Supervisory view
    const ownerRes = await resolveProjectAccess(mockDb, { uid: orgOwnerUid, email: orgOwnerEmail }, 'proj_team_internal');
    assert(ownerRes.hasAccess === true && ownerRes.permissions.canView === true, 'Org Owner has supervisory canView');
    assert(ownerRes.permissions.canManageProject === true, 'Org Owner has supervisory canManageProject');

    // 2. Org Admin: Supervisory view
    const adminRes = await resolveProjectAccess(mockDb, { uid: orgAdminUid, email: orgAdminEmail }, 'proj_team_internal');
    assert(adminRes.hasAccess === true && adminRes.permissions.canView === true, 'Org Admin has supervisory canView');

    // 3. Ordinary Member (not creator, not in projectMembers): Access Denied
    const memberRes = await resolveProjectAccess(mockDb, { uid: orgMemberUid, email: orgMemberEmail }, 'proj_team_internal');
    assert(memberRes.hasAccess === false, 'Ordinary org member without explicit project membership is DENIED access');

    // 4. Viewer (not creator, not in projectMembers): Access Denied
    const viewerRes = await resolveProjectAccess(mockDb, { uid: orgViewerUid, email: orgViewerEmail }, 'proj_team_internal');
    assert(viewerRes.hasAccess === false, 'Org viewer without explicit project membership is DENIED access');

    // 5. Outsider (not in org): Tenant Isolation Denied
    const outsiderRes = await resolveProjectAccess(mockDb, { uid: outsiderUid, email: outsiderEmail }, 'proj_team_internal');
    assert(outsiderRes.hasAccess === false, 'Outsider is strictly denied access');
    assert(outsiderRes.reason?.includes('Tenant isolation') === true, 'Outsider blocked by tenant isolation');
  }

  // ==========================================================================
  // 4. Personal Projects Isolation
  // ==========================================================================
  console.log('\n--- 4. Personal Projects Isolation ---');
  {
    const dbState = {
      ...baseDbState,
      'projects/proj_personal': {
        id: 'proj_personal',
        name: 'Personal Scratch Project',
        userId: 'usr_solo_user',
        organizationId: null
      }
    };
    const mockDb = createMockFirestoreDb(dbState);

    // Creator retains full ownership
    const creatorRes = await resolveProjectAccess(mockDb, { uid: 'usr_solo_user', email: 'solo@example.com' }, 'proj_personal');
    assert(creatorRes.hasAccess === true && creatorRes.isOwner === true, 'Personal project creator has full owner access');

    // Org Owner of Org Alpha cannot access unrelated personal project
    const orgOwnerRes = await resolveProjectAccess(mockDb, { uid: orgOwnerUid, email: orgOwnerEmail }, 'proj_personal');
    assert(orgOwnerRes.hasAccess === false, 'Org Owner cannot access unattached personal project of another user');
  }

  // ==========================================================================
  // 5. Firestore Rules Static Contract Verification (firestore.rules)
  // ==========================================================================
  console.log('\n--- 5. Firestore Rules Contract Verification ---');
  {
    const rulesPath = path.resolve('firestore.rules');
    const rulesContent = fs.readFileSync(rulesPath, 'utf8');

    // Must contain organizationId-scoped list rule with isOrgAdminDirect
    assert(
      rulesContent.includes('(resource.data.organizationId != null && isOrgAdminDirect(resource.data.organizationId))'),
      'firestore.rules allow list contains "(resource.data.organizationId != null && isOrgAdminDirect(resource.data.organizationId))"'
    );

    // Must preserve personal projects list condition
    assert(
      rulesContent.includes('resource.data.userId == request.auth.uid'),
      'firestore.rules allow list preserves personal project "resource.data.userId == request.auth.uid"'
    );

    // Must preserve platform admin override
    assert(
      rulesContent.includes('isAdmin()'),
      'firestore.rules allow list preserves "isAdmin()"'
    );

    // Must maintain immutable keys on update (preventing client cross-tenant project reassignment)
    assert(
      rulesContent.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['userId', 'id', 'organizationId', 'orgId'])"),
      'firestore.rules allow update strictly forbids client modification of organizationId, orgId, userId, or id'
    );
  }

  // ==========================================================================
  // 6. Write Paths Static AST & Alignment Verification
  // ==========================================================================
  console.log('\n--- 6. Write-Path Alignment Verification ---');
  {
    // App.tsx: addGroup must write organizationId: currentOrg?.id || null
    const appPath = path.resolve('App.tsx');
    const appContent = fs.readFileSync(appPath, 'utf8');

    assert(
      appContent.includes('organizationId: currentOrg?.id || null'),
      'App.tsx addGroup writes canonical "organizationId: currentOrg?.id || null"'
    );
    assert(
      !appContent.includes('orgId: currentOrg?.id'),
      'App.tsx addGroup does NOT dual-write legacy orgId'
    );

    // components/OrganizationDashboard.tsx: must write organizationId, not orgId
    const orgDashPath = path.resolve('components/OrganizationDashboard.tsx');
    const orgDashContent = fs.readFileSync(orgDashPath, 'utf8');

    assert(
      orgDashContent.includes('organizationId: orgId') && orgDashContent.includes("status: 'active'"),
      'OrganizationDashboard.tsx writes canonical "organizationId: orgId" during project provisioning'
    );
    assert(
      !orgDashContent.includes("updateDoc(doc(db, 'projects', p.id), {\r\n          orgId,") &&
      !orgDashContent.includes("updateDoc(doc(db, 'projects', p.id), {\n          orgId,"),
      'OrganizationDashboard.tsx no longer writes standalone orgId to projects'
    );

    // middleware/auth.ts: must prioritize organizationId
    const authPath = path.resolve('middleware/auth.ts');
    const authContent = fs.readFileSync(authPath, 'utf8');

    assert(
      authContent.includes('const projectOrgId = projectData.organizationId || projectData.orgId || null;'),
      'middleware/auth.ts prioritizes canonical organizationId over legacy orgId'
    );
  }

  console.log(`\n========================================`);
  console.log(`Total tests passed: ${passed}`);
  console.log(`Total tests failed: ${failed}`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runSec03Step2BTests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
