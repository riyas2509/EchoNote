import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Project, ProjectMember, Team, OrgMember } from '../types';
import { mergeVisibleProjects } from '../App';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('🧪 Starting SEC-03 Step 2C: Organization Project Visibility Test Suite...\n');

let passedTests = 0;
let totalTests = 0;

function runTest(name: string, fn: () => void) {
  totalTests++;
  try {
    fn();
    console.log(`  ✅ Passed: ${name}`);
    passedTests++;
  } catch (err: any) {
    console.error(`  ❌ Failed: ${name}`);
    console.error(`     ${err.message}`);
    throw err;
  }
}

// Mock test data fixtures
const userA_Id = 'user_alice_owner';
const userB_Id = 'user_bob_admin';
const userC_Id = 'user_charlie_member';
const userD_Id = 'user_david_peer';

const orgAlpha = {
  id: 'org_alpha_123',
  name: 'Acme Alpha Corp',
  ownerEmail: 'alice@acme.com',
};

const orgBeta = {
  id: 'org_beta_456',
  name: 'Beta Industries',
  ownerEmail: 'bob@beta.com',
};

const personalProjectAlice: Project = {
  id: 'proj_alice_pers',
  name: "Alice's Personal Notes",
  userId: userA_Id,
  ownerEmail: 'alice@acme.com',
  createdAt: '2026-01-01T00:00:00Z',
  organizationId: null,
  members: [],
};

const peerProjectInOrgAlpha: Project = {
  id: 'proj_david_in_alpha',
  name: "David's Alpha Q4 Roadmap",
  userId: userD_Id,
  ownerEmail: 'david@acme.com',
  createdAt: '2026-01-02T00:00:00Z',
  organizationId: 'org_alpha_123',
  members: [],
};

const legacyPeerProjectInOrgAlpha: Project = {
  id: 'proj_legacy_david_in_alpha',
  name: "David's Legacy Alpha Project",
  userId: userD_Id,
  ownerEmail: 'david@acme.com',
  createdAt: '2026-01-03T00:00:00Z',
  orgId: 'org_alpha_123',
  members: [],
};

const peerProjectInOrgBeta: Project = {
  id: 'proj_david_in_beta',
  name: "David's Beta Operations",
  userId: userD_Id,
  ownerEmail: 'david@beta.com',
  createdAt: '2026-01-04T00:00:00Z',
  organizationId: 'org_beta_456',
  members: [],
};

const teamEngineering: Team = {
  id: 'team_eng_1',
  name: 'Engineering',
  orgId: 'org_alpha_123',
  projectIds: ['proj_team_eng_shared'],
  createdAt: '2026-01-01T00:00:00Z',
};

const teamEngProject: Project = {
  id: 'proj_team_eng_shared',
  name: 'Engineering Infrastructure',
  userId: userD_Id,
  ownerEmail: 'david@acme.com',
  createdAt: '2026-01-05T00:00:00Z',
  organizationId: 'org_alpha_123',
  members: [],
};

const explicitSharedMembership: ProjectMember = {
  projectId: 'proj_explicit_shared',
  uid: userC_Id,
  userId: userC_Id,
  email: 'charlie@acme.com',
  role: 'editor',
  joinedAt: '2026-01-06T00:00:00Z',
};

const explicitSharedProject: Project = {
  id: 'proj_explicit_shared',
  name: 'Explicit Shared Project',
  userId: userD_Id,
  ownerEmail: 'david@acme.com',
  createdAt: '2026-01-06T00:00:00Z',
  members: [explicitSharedMembership],
};

// ==========================================
// Test 1: Owner sees peer-created organization projects
// ==========================================
runTest('Scenario 1: Organization Owner sees peer-created organization projects', () => {
  const visible = mergeVisibleProjects({
    personalProjects: [personalProjectAlice],
    orgProjects: [peerProjectInOrgAlpha, legacyPeerProjectInOrgAlpha],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'owner',
    orgTeams: [teamEngineering],
    currentOrgMember: {
      id: 'm1',
      orgId: orgAlpha.id,
      userId: userA_Id,
      email: 'alice@acme.com',
      role: 'owner',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00Z',
    },
    currentUserId: userA_Id,
  });

  const ids = visible.map(p => p.id);
  assert(ids.includes('proj_alice_pers'), 'Personal project must be included');
  assert(ids.includes('proj_david_in_alpha'), 'Canonical org project must be visible to owner');
  assert(ids.includes('proj_legacy_david_in_alpha'), 'Legacy org project must be visible to owner');
  assert.strictEqual(visible.length, 3);
});

// ==========================================
// Test 2: Organization Admin sees peer-created organization projects
// ==========================================
runTest('Scenario 2: Organization Admin sees peer-created organization projects', () => {
  const visible = mergeVisibleProjects({
    personalProjects: [],
    orgProjects: [peerProjectInOrgAlpha, legacyPeerProjectInOrgAlpha],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'org_admin',
    orgTeams: [teamEngineering],
    currentOrgMember: {
      id: 'm2',
      orgId: orgAlpha.id,
      userId: userB_Id,
      email: 'bob@acme.com',
      role: 'org_admin',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00Z',
    },
    currentUserId: userB_Id,
  });

  const ids = visible.map(p => p.id);
  assert(ids.includes('proj_david_in_alpha'), 'Org admin must see canonical org project');
  assert(ids.includes('proj_legacy_david_in_alpha'), 'Org admin must see legacy org project');
  assert.strictEqual(visible.length, 2);
});

// ==========================================
// Test 3: Team Manager does not receive organization-wide subscription
// ==========================================
runTest('Scenario 3: Team Manager does not receive organization-wide peer projects without team assignment', () => {
  // If orgProjects were somehow present in memory, team manager is not an org supervisor,
  // so unassigned peer projects are excluded.
  const visible = mergeVisibleProjects({
    personalProjects: [{
      id: 'proj_bob_pers',
      name: "Bob's Project",
      userId: userB_Id,
      ownerEmail: 'bob@acme.com',
      members: [],
      createdAt: '2026-01-01T00:00:00Z',
    }],
    orgProjects: [peerProjectInOrgAlpha], // Unassigned peer org project
    sharedProjects: [teamEngProject],
    sharedProjectMemberships: [{
      projectId: 'proj_team_eng_shared',
      uid: userB_Id,
      userId: userB_Id,
      email: 'bob@acme.com',
      role: 'editor',
      joinedAt: '2026-01-01T00:00:00Z',
    }],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'team_manager',
    orgTeams: [teamEngineering],
    currentOrgMember: {
      id: 'm3',
      orgId: orgAlpha.id,
      userId: userB_Id,
      email: 'bob@acme.com',
      role: 'team_manager',
      teamId: 'team_eng_1',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00Z',
    },
    currentUserId: userB_Id,
  });

  const ids = visible.map(p => p.id);
  assert(ids.includes('proj_bob_pers'), 'Team manager sees own personal project');
  assert(ids.includes('proj_team_eng_shared'), 'Team manager sees explicitly shared/team-assigned project');
  assert(!ids.includes('proj_david_in_alpha'), 'Team manager must NOT see unassigned peer project');
  assert.strictEqual(visible.length, 2);
});

// ==========================================
// Test 4: Member and Viewer do not receive organization-wide peer projects
// ==========================================
runTest('Scenario 4: Member and Viewer do not receive unassigned peer projects', () => {
  const memberVisible = mergeVisibleProjects({
    personalProjects: [{
      id: 'proj_charlie_pers',
      name: "Charlie's Personal",
      userId: userC_Id,
      ownerEmail: 'charlie@acme.com',
      members: [],
      createdAt: '2026-01-01T00:00:00Z',
    }],
    orgProjects: [peerProjectInOrgAlpha],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'member',
    orgTeams: [teamEngineering],
    currentOrgMember: {
      id: 'm4',
      orgId: orgAlpha.id,
      userId: userC_Id,
      email: 'charlie@acme.com',
      role: 'member',
      teamId: 'team_sales',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00Z',
    },
    currentUserId: userC_Id,
  });

  const memberIds = memberVisible.map(p => p.id);
  assert(memberIds.includes('proj_charlie_pers'), 'Member sees own personal project');
  assert(!memberIds.includes('proj_david_in_alpha'), 'Member must NOT see unassigned peer project');

  const viewerVisible = mergeVisibleProjects({
    personalProjects: [{
      id: 'proj_viewer_pers',
      name: "Viewer's Personal",
      userId: 'user_v',
      ownerEmail: 'v@acme.com',
      members: [],
      createdAt: '2026-01-01T00:00:00Z',
    }],
    orgProjects: [peerProjectInOrgAlpha],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'viewer',
    orgTeams: [teamEngineering],
    currentOrgMember: {
      id: 'mv',
      orgId: orgAlpha.id,
      userId: 'user_v',
      email: 'v@acme.com',
      role: 'viewer',
      teamId: 'team_sales',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00Z',
    },
    currentUserId: 'user_v',
  });

  const viewerIds = viewerVisible.map(p => p.id);
  assert(viewerIds.includes('proj_viewer_pers'));
  assert(!viewerIds.includes('proj_david_in_alpha'), 'Viewer must NOT see unassigned peer project');
});

// ==========================================
// Test 5: Personal projects remain visible across all roles
// ==========================================
runTest('Scenario 5: Personal projects remain visible across all roles', () => {
  const roles = ['owner', 'org_admin', 'team_manager', 'member', 'viewer', undefined];
  for (const role of roles) {
    const personal: Project = {
      id: `proj_pers_${role}`,
      name: `Notes for ${role}`,
      userId: 'curr_u',
      ownerEmail: 'u@test.com',
      members: [],
      createdAt: '2026-01-01T00:00:00Z',
    };
    const visible = mergeVisibleProjects({
      personalProjects: [personal],
      orgProjects: [],
      sharedProjectMemberships: [],
      isPlatformAdmin: false,
      currentOrg: orgAlpha,
      userOrgRole: role,
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: 'curr_u',
    });
    assert(visible.some(p => p.id === personal.id), `Personal project must remain visible for role ${role}`);
  }
});

// ==========================================
// Test 6: Explicitly shared projects remain visible across all roles
// ==========================================
runTest('Scenario 6: Explicitly shared projects remain visible across all roles', () => {
  const roles = ['owner', 'org_admin', 'team_manager', 'member', 'viewer', undefined];
  for (const role of roles) {
    const visible = mergeVisibleProjects({
      personalProjects: [],
      orgProjects: [],
      sharedProjects: [explicitSharedProject],
      sharedProjectMemberships: [explicitSharedMembership],
      isPlatformAdmin: false,
      currentOrg: orgAlpha,
      userOrgRole: role,
      orgTeams: [],
      currentOrgMember: null,
      currentUserId: userC_Id,
    });
    assert(visible.some(p => p.id === explicitSharedMembership.projectId), `Explicitly shared project must remain visible for role ${role}`);
  }
});

// ==========================================
// Test 7: Duplicate projects appear only once
// ==========================================
runTest('Scenario 7: Duplicate projects in personal and org arrays appear only once (deduplication)', () => {
  const sharedDupProjectPersonal: Project = {
    id: 'proj_dup_1',
    name: 'Duplicate Project (Personal listener copy)',
    userId: userA_Id,
    ownerEmail: 'alice@acme.com',
    createdAt: '2026-01-01T00:00:00Z',
    organizationId: orgAlpha.id,
    members: [],
  };
  const sharedDupProjectOrg: Project = {
    id: 'proj_dup_1',
    name: 'Duplicate Project (Org listener copy)',
    userId: userA_Id,
    ownerEmail: 'alice@acme.com',
    createdAt: '2026-01-01T00:00:00Z',
    organizationId: orgAlpha.id,
    members: [{
      projectId: 'proj_dup_1',
      uid: userA_Id,
      userId: userA_Id,
      email: 'alice@acme.com',
      role: 'owner',
      joinedAt: '2026-01-01T00:00:00Z',
    }],
  };

  const visible = mergeVisibleProjects({
    personalProjects: [sharedDupProjectPersonal],
    orgProjects: [sharedDupProjectOrg],
    sharedProjectMemberships: [{
      projectId: 'proj_dup_1',
      uid: userA_Id,
      userId: userA_Id,
      email: 'alice@acme.com',
      role: 'owner',
      joinedAt: '2026-01-01T00:00:00Z',
    }],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'owner',
    orgTeams: [],
    currentOrgMember: null,
    currentUserId: userA_Id,
  });

  assert.strictEqual(visible.length, 1, 'Duplicate project must appear exactly once');
  assert.strictEqual(visible[0].id, 'proj_dup_1');
  assert.strictEqual(visible[0].members?.length, 1, 'Deduplication merges metadata cleanly');
});

// ==========================================
// Test 8: Organization switching removes previous organization projects
// ==========================================
runTest('Scenario 8: Organization switching cleanly removes previous organization projects', () => {
  // In org Alpha
  const visibleInAlpha = mergeVisibleProjects({
    personalProjects: [personalProjectAlice],
    orgProjects: [peerProjectInOrgAlpha],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'owner',
    orgTeams: [],
    currentOrgMember: null,
    currentUserId: userA_Id,
  });
  assert(visibleInAlpha.some(p => p.id === 'proj_david_in_alpha'));

  // Switch to org Beta (orgProjects query re-executes for Beta, orgProjectsList resets)
  const visibleInBeta = mergeVisibleProjects({
    personalProjects: [personalProjectAlice],
    orgProjects: [peerProjectInOrgBeta], // New query results
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgBeta,
    userOrgRole: 'owner',
    orgTeams: [],
    currentOrgMember: null,
    currentUserId: userA_Id,
  });

  const idsInBeta = visibleInBeta.map(p => p.id);
  assert(!idsInBeta.includes('proj_david_in_alpha'), 'Previous org projects must NOT be present after switch');
  assert(idsInBeta.includes('proj_david_in_beta'), 'New org projects must be present');
  assert(idsInBeta.includes('proj_alice_pers'), 'Personal project remains present');
});

// ==========================================
// Test 9: Role demotion removes organization-wide visibility
// ==========================================
runTest('Scenario 9: Role demotion removes organization-wide visibility', () => {
  // As Owner/Admin:
  const beforeDemotion = mergeVisibleProjects({
    personalProjects: [{
      id: 'p_mine',
      name: 'Mine',
      userId: 'user_x',
      ownerEmail: 'x@test.com',
      members: [],
      createdAt: '2026-01-01T00:00:00Z',
    }],
    orgProjects: [peerProjectInOrgAlpha],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'org_admin',
    orgTeams: [],
    currentOrgMember: null,
    currentUserId: 'user_x',
  });
  assert(beforeDemotion.some(p => p.id === 'proj_david_in_alpha'), 'Peer project visible before demotion');

  // After demotion to member (orgProjectsList reset or filtered out):
  const afterDemotion = mergeVisibleProjects({
    personalProjects: [{
      id: 'p_mine',
      name: 'Mine',
      userId: 'user_x',
      ownerEmail: 'x@test.com',
      members: [],
      createdAt: '2026-01-01T00:00:00Z',
    }],
    orgProjects: [peerProjectInOrgAlpha], // Even if array not yet emptied, supervisor check fails
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: orgAlpha,
    userOrgRole: 'member',
    orgTeams: [],
    currentOrgMember: {
      id: 'mx',
      orgId: orgAlpha.id,
      userId: 'user_x',
      email: 'x@acme.com',
      role: 'member',
      teamId: undefined,
      status: 'active',
      joinedAt: '2026-01-01T00:00:00Z',
    },
    currentUserId: 'user_x',
  });
  assert(!afterDemotion.some(p => p.id === 'proj_david_in_alpha'), 'Peer project MUST NOT be visible after demotion to member');
  assert(afterDemotion.some(p => p.id === 'p_mine'), 'Personal project remains visible');
});

// ==========================================
// Test 10: Static Code Verification - Subscription lifecycle and cleanup
// ==========================================
runTest('Scenario 10: Static Code Verification - useEffect listener lifecycle and unsubscribeOrg', () => {
  const appFile = fs.readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf-8');

  // Verify unsubscribeOrg declaration and lifecycle
  assert(appFile.includes('let unsubscribeOrg: (() => void) | null = null;'), 'Must declare unsubscribeOrg');
  assert(appFile.includes('if (unsubscribeOrg) {'), 'Must check unsubscribeOrg during cleanup');
  assert(appFile.includes('unsubscribeOrg();'), 'Must invoke unsubscribeOrg during cleanup');

  // Verify query conditions
  assert(appFile.includes("isOrgSupervisor && !isPlatformAdmin"), 'orgProjectsQuery must be guarded by isOrgSupervisor && !isPlatformAdmin');
  assert(appFile.includes("where('organizationId', '==', currentOrg.id)"), 'orgProjectsQuery must filter by organizationId');
  assert(appFile.includes("where('userId', '==', user.uid)"), 'personalProjectsQuery must filter by userId');

  // Verify dependency array includes currentOrg?.id and userOrgRole
  assert(appFile.includes("currentOrg?.id"), 'useEffect dependencies must track currentOrg?.id');
  assert(appFile.includes("userOrgRole"), 'useEffect dependencies must track userOrgRole');
});

// ==========================================
// Test 11: Static Code Verification - Error handling
// ==========================================
runTest('Scenario 11: Static Code Verification - Error handling in org projects listener', () => {
  const appFile = fs.readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf-8');

  // Verify onSnapshot error callback is present for org projects listener
  assert(appFile.includes("handleFirestoreError(error, OperationType.LIST, 'projects', false);"), 'Must handle Firestore error via handleFirestoreError');
});

// ==========================================
// Test 12: General project fallback remains functional
// ==========================================
runTest('Scenario 12: General / Default project fallback remains functional when no projects exist', () => {
  const visible = mergeVisibleProjects({
    personalProjects: [],
    orgProjects: [],
    sharedProjectMemberships: [],
    isPlatformAdmin: false,
    currentOrg: null,
    userOrgRole: undefined,
    orgTeams: [],
    currentOrgMember: null,
    currentUserId: 'user_empty',
  });

  // Empty list from mergeVisibleProjects triggers App.tsx fallback behavior
  assert.strictEqual(visible.length, 0);

  const appFile = fs.readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf-8');
  assert(appFile.includes("addGroup('General')"), 'Auto-creates General project if missing from personal list');
  assert(appFile.includes("const isDefault = name === 'General';"), 'Marks General project as isDefault');
});

console.log(`\n🎉 Test Suite Completed: ${passedTests}/${totalTests} tests passed.\n`);
process.exit(0);
