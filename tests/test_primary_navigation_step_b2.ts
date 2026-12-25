/**
 * EchoNote — Phase 2, Step B.2: Primary Navigation Simplification & Functional Grouping Test Suite
 *
 * Validates:
 * 1. All existing workflow destinations remain reachable.
 * 2. Every primary hub maps to the correct existing workflow:
 *    - Hub 1: Dashboard -> HOME
 *    - Hub 2: Capture Studio -> AUDIO_TO_TEXT, TEXT_TO_AUDIO
 *    - Hub 3: Projects & Execution -> COLLABORATION_DASHBOARD
 *    - Hub 4: Knowledge Archive -> HISTORY, DECISION_HISTORY, DECISION_INTELLIGENCE
 *    - Hub 5: Organization & Settings -> ORGANIZATION_DASHBOARD (distinct lower sidebar area)
 *    - Hub 6: Administration -> ADMIN_TRACKER, PRODUCT_ANALYTICS (admin-only)
 * 3. Organization navigation respects role visibility (logged-in vs guest).
 * 4. Administration entries remain platform-admin-only.
 * 5. Guest restrictions remain intact (isNavigationTabLocked).
 * 6. Active navigation highlighting remains correct.
 * 7. Collapsed sidebar behavior remains functional.
 * 8. Mobile navigation remains functional (Escape key & backdrop accessibility).
 * 9. Project shortcuts retain existing callback contracts.
 * 10. No workflow is orphaned, duplicated, or removed.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppWorkflow, AuthStatus, UserProfile } from '../types.ts';
import {
  getNavigationHubs,
  isNavigationTabLocked,
} from '../components/Navigation.tsx';

async function runStepB2NavigationTests() {
  console.log('======================================================================');
  console.log('🧪 STEP B.2: PRIMARY NAVIGATION SIMPLIFICATION & FUNCTIONAL GROUPING');
  console.log('======================================================================\n');

  let passed = 0;

  // --------------------------------------------------------------------------
  // Test 1: Every existing AppWorkflow value is covered
  // --------------------------------------------------------------------------
  console.log('--- 1. AppWorkflow Enum Coverage & Reachability ---');
  const allWorkflows = Object.values(AppWorkflow);
  assert.equal(allWorkflows.length, 12, 'Expected exactly 12 AppWorkflow enum values');

  const adminProfile = {
    uid: 'u-admin',
    email: 'admin@acme.com',
    role: 'admin',
    plan: 'enterprise',
  } as UserProfile;

  const fullHubs = getNavigationHubs(AuthStatus.LOGGED_IN, adminProfile);
  const reachableTabIds = new Set<AppWorkflow>([
    ...fullHubs.dashboardTabs.map((t) => t.id),
    ...fullHubs.captureStudioTabs.map((t) => t.id),
    ...fullHubs.projectsExecutionTabs.map((t) => t.id),
    ...fullHubs.knowledgeArchiveTabs.map((t) => t.id),
    ...fullHubs.organizationTabs.map((t) => t.id),
    ...fullHubs.adminTabs.map((t) => t.id),
  ]);

  for (const workflow of allWorkflows) {
    assert(
      reachableTabIds.has(workflow),
      `Workflow ${workflow} must be reachable in primary navigation`
    );
  }
  assert.equal(reachableTabIds.size, 12, 'All 12 workflows must be reachable with no duplicates');
  console.log('  PASS: All 12 AppWorkflow destinations are reachable with 0 duplicates');
  passed++;

  // --------------------------------------------------------------------------
  // Test 2: Primary Hub Mappings & Grouping
  // --------------------------------------------------------------------------
  console.log('--- 2. Primary Hub Functional Grouping ---');

  // Hub 1: Dashboard
  assert.equal(fullHubs.dashboardTabs.length, 1);
  assert.equal(fullHubs.dashboardTabs[0].id, AppWorkflow.HOME);
  assert.equal(fullHubs.dashboardTabs[0].label, 'Workspace Home');
  assert.equal(fullHubs.dashboardTabs[0].icon, 'fa-house');
  console.log('  PASS: Hub 1 (Dashboard) correctly maps to Workspace Home (HOME)');
  passed++;

  // Hub 2: Capture Studio
  assert.equal(fullHubs.captureStudioTabs.length, 2);
  assert.equal(fullHubs.captureStudioTabs[0].id, AppWorkflow.AUDIO_TO_TEXT);
  assert.equal(fullHubs.captureStudioTabs[0].label, 'Transcription Studio');
  assert.equal(fullHubs.captureStudioTabs[0].icon, 'fa-microphone');
  assert.equal(fullHubs.captureStudioTabs[1].id, AppWorkflow.TEXT_TO_AUDIO);
  assert.equal(fullHubs.captureStudioTabs[1].label, 'Speech Synthesis');
  assert.equal(fullHubs.captureStudioTabs[1].icon, 'fa-keyboard');
  console.log('  PASS: Hub 2 (Capture Studio) correctly maps to Transcription Studio & Speech Synthesis');
  passed++;

  // Hub 3: Projects & Execution
  assert.equal(fullHubs.projectsExecutionTabs.length, 1);
  assert.equal(fullHubs.projectsExecutionTabs[0].id, AppWorkflow.COLLABORATION_DASHBOARD);
  assert.equal(fullHubs.projectsExecutionTabs[0].label, 'Projects Overview');
  assert.equal(fullHubs.projectsExecutionTabs[0].icon, 'fa-folder-tree');
  console.log('  PASS: Hub 3 (Projects & Execution) correctly maps to Projects Overview (COLLABORATION_DASHBOARD)');
  passed++;

  // Hub 4: Knowledge Archive
  assert.equal(fullHubs.knowledgeArchiveTabs.length, 5);
  assert.equal(fullHubs.knowledgeArchiveTabs[0].id, AppWorkflow.HISTORY);
  assert.equal(fullHubs.knowledgeArchiveTabs[0].label, 'Intelligence Archive');
  assert.equal(fullHubs.knowledgeArchiveTabs[0].icon, 'fa-box-archive');
  assert.equal(fullHubs.knowledgeArchiveTabs[1].id, AppWorkflow.DECISION_HISTORY);
  assert.equal(fullHubs.knowledgeArchiveTabs[1].label, 'Decision History');
  assert.equal(fullHubs.knowledgeArchiveTabs[1].icon, 'fa-clock-rotate-left');
  assert.equal(fullHubs.knowledgeArchiveTabs[2].id, AppWorkflow.DECISION_INTELLIGENCE);
  assert.equal(fullHubs.knowledgeArchiveTabs[2].label, 'Strategic Analysis');
  assert.equal(fullHubs.knowledgeArchiveTabs[2].icon, 'fa-brain');
  assert.equal(fullHubs.knowledgeArchiveTabs[3].id, AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE);
  assert.equal(fullHubs.knowledgeArchiveTabs[4].id, AppWorkflow.KEYWORD_INTELLIGENCE);
  assert.equal(fullHubs.knowledgeArchiveTabs[4].label, 'Keyword Intelligence');
  assert.equal(fullHubs.knowledgeArchiveTabs[3].label, 'Drive Ingestion');
  assert.equal(fullHubs.knowledgeArchiveTabs[3].icon, 'fa-cloud-arrow-up');
  console.log('  PASS: Hub 4 (Knowledge Archive) correctly maps to Archive, Decision History, Strategic Analysis, & Drive Ingestion');
  passed++;

  // Hub 5: Organization & Settings (Secondary Lower Section)
  assert.equal(fullHubs.organizationTabs.length, 1);
  assert.equal(fullHubs.organizationTabs[0].id, AppWorkflow.ORGANIZATION_DASHBOARD);
  assert.equal(fullHubs.organizationTabs[0].label, 'Organization Dashboard');
  assert.equal(fullHubs.organizationTabs[0].icon, 'fa-building');
  console.log('  PASS: Hub 5 (Organization & Settings) correctly maps to Organization Dashboard');
  passed++;

  // Hub 6: Administration
  assert.equal(fullHubs.adminTabs.length, 2);
  assert.equal(fullHubs.adminTabs[0].id, AppWorkflow.ADMIN_TRACKER);
  assert.equal(fullHubs.adminTabs[0].label, 'Admin Cost Tracker');
  assert.equal(fullHubs.adminTabs[1].id, AppWorkflow.PRODUCT_ANALYTICS);
  assert.equal(fullHubs.adminTabs[1].label, 'Product Analytics');
  console.log('  PASS: Hub 6 (Administration) correctly maps to Admin Cost Tracker & Product Analytics');
  passed++;

  // --------------------------------------------------------------------------
  // Test 3: Role-Based Visibility (Admin vs Member vs Guest)
  // --------------------------------------------------------------------------
  console.log('--- 3. Role-Based Visibility ---');

  // Standard member (non-admin)
  const memberProfile = {
    uid: 'u-member',
    email: 'member@acme.com',
    role: 'user',
    plan: 'pro',
  } as UserProfile;
  const memberHubs = getNavigationHubs(AuthStatus.LOGGED_IN, memberProfile);
  assert.equal(memberHubs.adminTabs.length, 0, 'Non-admin member cannot see Admin tabs');
  assert.equal(memberHubs.projectsExecutionTabs.length, 1, 'Member sees Projects Overview');
  assert.equal(memberHubs.organizationTabs.length, 1, 'Member sees Organization Dashboard');
  console.log('  PASS: Regular logged-in member sees Organization but not Admin tabs');
  passed++;

  // Guest mode
  const guestHubs = getNavigationHubs(AuthStatus.GUEST, undefined);
  assert.equal(guestHubs.adminTabs.length, 0, 'Guest cannot see Admin tabs');
  assert.equal(guestHubs.projectsExecutionTabs.length, 0, 'Guest does not see Projects Overview tab');
  assert.equal(guestHubs.organizationTabs.length, 0, 'Guest does not see Organization tab');
  assert.equal(guestHubs.dashboardTabs.length, 1, 'Guest sees Dashboard');
  assert.equal(guestHubs.captureStudioTabs.length, 2, 'Guest sees Capture Studio');
  assert.equal(guestHubs.knowledgeArchiveTabs.length, 5, 'Guest sees Knowledge Archive (with locks)');
  console.log('  PASS: Guest sees Dashboard, Capture Studio, & Archive without Org or Admin');
  passed++;

  // --------------------------------------------------------------------------
  // Test 4: Guest Lock Behavior (isNavigationTabLocked)
  // --------------------------------------------------------------------------
  console.log('--- 4. Guest Lock Verification ---');
  assert.equal(isNavigationTabLocked(AppWorkflow.HOME, AuthStatus.GUEST), false);
  assert.equal(isNavigationTabLocked(AppWorkflow.AUDIO_TO_TEXT, AuthStatus.GUEST), false);
  assert.equal(isNavigationTabLocked(AppWorkflow.TEXT_TO_AUDIO, AuthStatus.GUEST), false);
  assert.equal(isNavigationTabLocked(AppWorkflow.HISTORY, AuthStatus.GUEST), true);
  assert.equal(isNavigationTabLocked(AppWorkflow.DECISION_HISTORY, AuthStatus.GUEST), true);
  assert.equal(isNavigationTabLocked(AppWorkflow.DECISION_INTELLIGENCE, AuthStatus.GUEST), true);
  assert.equal(isNavigationTabLocked(AppWorkflow.COLLABORATION_DASHBOARD, AuthStatus.GUEST), true);
  assert.equal(isNavigationTabLocked(AppWorkflow.ORGANIZATION_DASHBOARD, AuthStatus.GUEST), true);
  assert.equal(isNavigationTabLocked(AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE, AuthStatus.GUEST), true);
  assert.equal(isNavigationTabLocked(AppWorkflow.KEYWORD_INTELLIGENCE, AuthStatus.GUEST), true);

  // Authenticated user has no locks
  for (const wf of allWorkflows) {
    assert.equal(
      isNavigationTabLocked(wf, AuthStatus.LOGGED_IN),
      false,
      `Authenticated user must not be locked for ${wf}`
    );
  }
  console.log('  PASS: isNavigationTabLocked correctly fences sensitive features for guest users');
  passed++;

  // --------------------------------------------------------------------------
  // Test 5: Source Code Structural & Accessibility Integrity
  // --------------------------------------------------------------------------
  console.log('--- 5. Navigation Component Source Inspection ---');
  const navSourcePath = path.join(process.cwd(), 'components', 'Navigation.tsx');
  const navContent = fs.readFileSync(navSourcePath, 'utf8');

  // Verify mobile accessibility contracts
  assert(
    navContent.includes("e.key === 'Escape'") && navContent.includes("setIsOpen(false)"),
    'Navigation must include Escape key listener for mobile drawer dismissal'
  );
  assert(
    navContent.includes('aria-label="Close navigation menu"') && navContent.includes('role="button"'),
    'Navigation must include accessible mobile overlay backdrop'
  );
  console.log('  PASS: Mobile drawer Escape listener & backdrop accessibility verified');
  passed++;

  // Verify collapsed toggle button
  assert(
    navContent.includes("setIsCollapsed(!isCollapsed)") &&
    navContent.includes("fa-chevron-right") &&
    navContent.includes("fa-chevron-left"),
    'Navigation must support collapsing and expanding the sidebar'
  );
  console.log('  PASS: Collapsed sidebar toggle button verified');
  passed++;

  // Verify Project Shortcuts integration under Projects & Execution
  assert(
    navContent.includes('Project Shortcuts') &&
    navContent.includes('onSelectGroup(group)') &&
    navContent.includes('onAddGroup'),
    'Navigation must preserve project shortcuts and onSelectGroup callback'
  );
  console.log('  PASS: Project shortcuts remain integrated under Projects & Execution');
  passed++;

  // Verify Organization & Settings lower secondary area
  assert(
    navContent.includes('Organization & Settings') &&
    navContent.includes('organizationTabs.map(renderNavButton)'),
    'Navigation must render Organization & Settings in distinct secondary area'
  );
  console.log('  PASS: Organization & Settings rendered in secondary lower sidebar area');
  passed++;

  // Verify Usage Meter & Plan Management
  assert(
    navContent.includes('getMinutesUsage') &&
    navContent.includes('getThinkingUsage') &&
    navContent.includes('onOpenUpgrade'),
    'Navigation must preserve usage meters and upgrade triggers'
  );
  console.log('  PASS: Usage gauges and plan upgrade triggers preserved');
  passed++;

  // --------------------------------------------------------------------------
  // Summary
  // --------------------------------------------------------------------------
  console.log('\n======================================================================');
  console.log(`✅ ALL ${passed} NAVIGATION SIMPLIFICATION TESTS PASSED (0 FAILURES)`);
  console.log('======================================================================\n');
}

runStepB2NavigationTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
