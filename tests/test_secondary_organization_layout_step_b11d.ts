/**
 * Step B.11D / B.11D.1: Secondary Navigation & Organization Layout Refinement Tests
 *
 * Verifies:
 * 1. Collaboration Dashboard five-hub structure remains intact (overview, work, intelligence, performance, recurring).
 * 2. Horizontal overflow affordance (responsive dynamic overflow indicators with aria-hidden, pointer-events-none).
 * 3. Overflow cues do not cover labels or intercept focus/touch interaction.
 * 4. Native horizontal touch scrolling remains enabled across all navigation bars (touch-pan-x overscroll-x-contain).
 * 5. Organization Dashboard navigation effective touch-target dimensions (min-h-[40px] interactive contract).
 * 6. Accessible focus-visible and focus-ring states remain present without clipping.
 * 7. Active hub and subtab state preservation and memory across transitions.
 * 8. Organization Dashboard six-hub structure remains intact (overview, people, work, governance, business, integrations).
 * 9. Responsive KPI grid behavior at narrow tablet widths (sm:grid-cols-2 xl:grid-cols-4) avoiding cramped 4-col rows.
 * 10. KPI labels, titles, and metric values have appropriate overflow handling (truncate, min-w-0).
 * 11. Role-based visibility and authorization logic remains unchanged (owner, org_admin, member, viewer).
 * 12. Existing organization actions and callbacks remain present.
 * 13. Project context and collaboration navigation callbacks remain intact.
 * 14. Canonical brand-token usage remains consistent and unchanged.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CollabSecondarySection,
  getCollabSectionFromTab,
  getCollabNavigationSections
} from '../components/CollaborationDashboard';
import {
  OrgDashboardTab,
  OrgSecondaryGroup,
  getOrgGroupFromTab,
  getOrgNavigationGroups
} from '../components/OrganizationDashboard';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('======================================================================');
console.log('🧪 STEP B.11D.1: SECONDARY NAVIGATION & ORGANIZATION LAYOUT TESTS');
console.log('======================================================================\n');

let passed = 0;

const collabPath = path.resolve(__dirname, '../components/CollaborationDashboard.tsx');
const orgPath = path.resolve(__dirname, '../components/OrganizationDashboard.tsx');

const collabSource = fs.readFileSync(collabPath, 'utf8');
const orgSource = fs.readFileSync(orgPath, 'utf8');

// Test 1: Collaboration five-hub structure remains intact
{
  const sections = getCollabNavigationSections();
  assert.strictEqual(sections.length, 5, 'Must have exactly 5 consolidated hubs in Collaboration Dashboard');
  const expectedHubs: CollabSecondarySection[] = ['overview', 'work', 'intelligence', 'performance', 'recurring'];
  const actualHubs = sections.map(s => s.key);
  assert.deepStrictEqual(actualHubs, expectedHubs, 'Five hubs must match expected keys in order');

  assert.ok(collabSource.includes('data-hub="overview"'), 'Overview hub rendered');
  assert.ok(collabSource.includes('data-hub="work"'), 'Work hub rendered');
  assert.ok(collabSource.includes('data-hub="intelligence"'), 'Intelligence hub rendered');
  assert.ok(collabSource.includes('data-hub="performance"'), 'Performance hub rendered');
  assert.ok(collabSource.includes('data-hub="recurring"'), 'Recurring hub rendered');

  console.log('✅ Test 1: Collaboration Dashboard five-hub structure verified');
  passed++;
}

// Test 2: Horizontal overflow affordance in Collaboration Dashboard
{
  assert.ok(
    collabSource.includes('canScrollCollabNavRight') && collabSource.includes('canScrollCollabNavLeft'),
    'Collaboration navigation must maintain dynamic overflow state tracking'
  );
  assert.ok(
    collabSource.includes('data-testid="collab-nav-overflow-right"'),
    'Collaboration navigation must render right overflow affordance indicator'
  );
  assert.ok(
    collabSource.includes('data-testid="collab-nav-overflow-left"'),
    'Collaboration navigation must render left overflow affordance indicator'
  );
  assert.ok(
    collabSource.includes('pointer-events-none'),
    'Overflow affordance must use pointer-events-none so touches and clicks pass through'
  );
  assert.ok(
    collabSource.includes('aria-hidden="true"'),
    'Overflow visual cues must declare aria-hidden="true" so screen readers ignore decorative arrows'
  );

  console.log('✅ Test 2: Dynamic horizontal overflow affordance and a11y verified');
  passed++;
}

// Test 3: Native horizontal touch scrolling and overflow protection
{
  assert.ok(
    collabSource.includes('touch-pan-x overscroll-x-contain'),
    'Collaboration navbars must declare native touch-pan-x and overscroll-x-contain'
  );
  assert.ok(
    orgSource.includes('touch-pan-x overscroll-x-contain'),
    'Organization navbars must declare native touch-pan-x and overscroll-x-contain'
  );
  assert.ok(
    collabSource.includes('overflow-x-auto custom-scrollbar'),
    'Collaboration nav must support visible custom-scrollbar'
  );
  assert.ok(
    orgSource.includes('overflow-x-auto'),
    'Organization nav must support horizontal scrolling'
  );

  console.log('✅ Test 3: Native touch scrolling and overflow containment verified');
  passed++;
}

// Test 4: Organization navigation effective touch-target dimensions
{
  assert.ok(
    orgSource.includes('min-h-[40px] flex items-center space-x-2 px-3.5 py-2'),
    'Level 1 organization hubs must guarantee min-h-[40px] touch-target contract'
  );
  assert.ok(
    orgSource.includes('min-h-[40px] flex items-center space-x-1.5 px-3 py-2'),
    'Level 2 organization subtabs must guarantee min-h-[40px] touch-target contract'
  );
  assert.ok(
    orgSource.includes('touch-manipulation'),
    'Navigation interactive items must specify touch-manipulation to eliminate tap delay'
  );

  console.log('✅ Test 4: Organization navigation minimum 40px touch-target dimensions verified');
  passed++;
}

// Test 5: Accessible focus-visible states
{
  assert.ok(
    collabSource.includes('focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-1'),
    'Collaboration navigation must maintain unclipped focus-visible ring styles'
  );
  assert.ok(
    orgSource.includes('focus:ring-2 focus:ring-indigo-500 focus:ring-offset-1'),
    'Organization navigation must maintain accessible focus rings with offset'
  );

  console.log('✅ Test 5: Accessible focus indicators verified');
  passed++;
}

// Test 6: Active hub and subtab state preservation
{
  assert.strictEqual(getCollabSectionFromTab('projects'), 'overview');
  assert.strictEqual(getCollabSectionFromTab('workspace'), 'work');
  assert.strictEqual(getCollabSectionFromTab('meetings'), 'work');
  assert.strictEqual(getCollabSectionFromTab('search'), 'intelligence');
  assert.strictEqual(getCollabSectionFromTab('exceptions'), 'intelligence');
  assert.strictEqual(getCollabSectionFromTab('followups'), 'intelligence');
  assert.strictEqual(getCollabSectionFromTab('tracking'), 'performance');
  assert.strictEqual(getCollabSectionFromTab('analytics'), 'performance');
  assert.strictEqual(getCollabSectionFromTab('timelines'), 'performance');
  assert.strictEqual(getCollabSectionFromTab('recurring'), 'recurring');

  assert.ok(collabSource.includes("aria-current={currentSection === 'overview' ? 'page' : undefined}"), 'Overview aria-current state preserved');
  assert.ok(collabSource.includes("aria-current={currentSection === 'work' ? 'page' : undefined}"), 'Work aria-current state preserved');
  assert.ok(collabSource.includes("aria-current={activeProjectTab === 'workspace' ? 'page' : undefined}"), 'Workspace subtab state preserved');

  console.log('✅ Test 6: Active hub and subtab state preservation verified');
  passed++;
}

// Test 7: Organization six-hub structure remains intact
{
  const orgGroups = getOrgNavigationGroups();
  assert.strictEqual(orgGroups.length, 6, 'Must have exactly 6 consolidated functional groups in Organization Dashboard');
  const expectedOrgGroups: OrgSecondaryGroup[] = ['overview', 'people', 'work', 'governance', 'business', 'integrations'];
  assert.deepStrictEqual(orgGroups.map(g => g.key), expectedOrgGroups, 'Organization groups must match 6 hubs');

  // All 11 original destination tabs mapped
  const allExpectedTabs: OrgDashboardTab[] = [
    'overview', 'members', 'invitations', 'departments', 'roles',
    'projects', 'security', 'settings', 'billing', 'analytics', 'integrations'
  ];
  for (const tab of allExpectedTabs) {
    const group = getOrgGroupFromTab(tab);
    assert.ok(expectedOrgGroups.includes(group), `Tab ${tab} must map to valid organization group`);
  }

  assert.ok(orgSource.includes('id={`org-group-${group.key}`}'), 'Organization group IDs intact');
  assert.ok(orgSource.includes('id={`tab-org-${subtab.id}`}'), 'Organization subtab IDs intact');

  console.log('✅ Test 7: Organization six-hub structure and 11 destinations verified');
  passed++;
}

// Test 8: Responsive KPI grid behavior at narrow tablet widths
{
  assert.ok(
    orgSource.includes('grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 sm:gap-6'),
    'Organization overview and analytics KPI grids must use responsive sm:grid-cols-2 xl:grid-cols-4'
  );
  assert.ok(
    !orgSource.includes('grid-cols-1 md:grid-cols-4'),
    'Organization dashboard must not force 4 narrow cards into 1 row at tablet width (md)'
  );

  console.log('✅ Test 8: Responsive KPI grid behavior at narrow tablet widths verified');
  passed++;
}

// Test 9: KPI labels and values have appropriate overflow handling
{
  assert.ok(
    orgSource.includes('min-w-0'),
    'KPI card containers must declare min-w-0 to prevent flex/grid blowout'
  );
  assert.ok(
    orgSource.includes('truncate'),
    'KPI metrics and titles must apply truncate for text overflow protection'
  );

  console.log('✅ Test 9: KPI labels and values overflow handling verified');
  passed++;
}

// Test 10: Role-based visibility and authorization logic remains unchanged
{
  assert.ok(orgSource.includes("const isAdmin = userOrgRole === 'owner' || userOrgRole === 'org_admin';"), 'Admin check intact');
  assert.ok(orgSource.includes("const isOwner = userOrgRole === 'owner';"), 'Owner check intact');
  assert.ok(orgSource.includes('!isOwner') || orgSource.includes('{isOwner &&'), 'Owner exclusive operations guarded');
  assert.ok(orgSource.includes('normalizeOrgRole'), 'normalizeOrgRole utility retained');

  console.log('✅ Test 10: Role-based visibility and authorization logic preserved');
  passed++;
}

// Test 11: Existing organization actions and callbacks remain present
{
  assert.ok(orgSource.includes('handleTransferOwnership'), 'handleTransferOwnership callback present');
  assert.ok(orgSource.includes('handleSaveDepartment'), 'handleSaveDepartment callback present');
  assert.ok(orgSource.includes('handleSendInvite'), 'handleSendInvite callback present');
  assert.ok(orgSource.includes('handleUpdateMemberRole'), 'handleUpdateMemberRole callback present');
  assert.ok(orgSource.includes('cancelOrgInvitation'), 'cancelOrgInvitation API client call present');

  console.log('✅ Test 11: Existing organization actions and callbacks preserved');
  passed++;
}

// Test 12: Project context and collaboration navigation callbacks remain intact
{
  assert.ok(collabSource.includes('activeProject.name'), 'Project name context displayed');
  assert.ok(collabSource.includes('data-tour="tab-tasks"'), 'Tour step tab-tasks preserved');
  assert.ok(collabSource.includes('data-tour="tab-meetings"'), 'Tour step tab-meetings preserved');
  assert.ok(collabSource.includes('handleSelectSection'), 'handleSelectSection handler preserved');
  assert.ok(collabSource.includes('setActiveProjectTab'), 'setActiveProjectTab handler preserved');

  console.log('✅ Test 12: Project context and collaboration navigation callbacks preserved');
  passed++;
}

// Test 13: Canonical brand token usage remains unchanged
{
  assert.ok(collabSource.includes('bg-brand-background') || collabSource.includes('bg-brand-secondary'), 'Collaboration Dashboard uses canonical brand background/secondary tokens');
  assert.ok(orgSource.includes('bg-brand-background') && orgSource.includes('text-brand-primary'), 'Organization Dashboard uses canonical brand background & primary tokens');

  console.log('✅ Test 13: Canonical brand token usage verified');
  passed++;
}

console.log('\n----------------------------------------------------------------------');
console.log(`🎉 All ${passed}/13 Step B.11D.1 assertions PASSED.`);
console.log('----------------------------------------------------------------------\n');
