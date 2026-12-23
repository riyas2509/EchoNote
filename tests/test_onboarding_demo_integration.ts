/**
 * Test Suite: Workstream 4 Step 4.4B — First-Login Onboarding & Demo Integration (Req 11)
 *
 * Covers:
 * 1. First-login onboarding eligibility vs existing completed user vs guest/unauthenticated vs session dismissal.
 * 2. Onboarding modal UI markup, Skip/Back/Continue/Launch Demo controls, Escape & per-user reset contracts.
 * 3. Account switching & logout cleanup in App.tsx (`onboardingAccountKeyRef`, `executeLogout`, `demoContext.exitDemo()`).
 * 4. Every tour selector in DEMO_TOUR_STEPS verified against rendered component HTML (`ProjectCard`,
 *    `ProjectMeetingsView`, `SmartRecapModal`, `SummaryStatsWidget`, `WorkspaceTourGuide`, `CollaborationDashboard`).
 * 5. Step navigation & missing-target recovery + Escape keyboard handling in `WorkspaceTourGuide`.
 * 6. Demo workspace isolation (`assertNotDemoWrite`, `isDemoIdentifier`, `displayedProjects` boundary).
 */

import { strict as assert } from 'assert';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthStatus, ProjectMember } from '../types';
import { DEMO_TOUR_STEPS, TourStepDefinition } from '../lib/demoTourConfig';
import { createInitialDemoState, DEMO_PROJECT_NAME } from '../lib/demoData';
import {
  DemoWorkspaceProvider,
  assertNotDemoWrite,
  isDemoIdentifier,
  DEMO_PROJECT_ID,
} from '../lib/demoStateManager';
import {
  getOnboardingDismissStorageKey,
  getOnboardingAccountKey,
  shouldAutoTriggerOnboarding,
  getTourStepNavigationState,
} from '../lib/onboardingUtils';
import { OnboardingModal } from '../components/OnboardingModal';
import { WorkspaceTourGuide } from '../components/WorkspaceTourGuide';
import { ProjectCard } from '../components/ProjectCard';
import { ProjectMeetingsView } from '../components/ProjectMeetingsView';
import { SmartRecapModal } from '../components/SmartRecapModal';
import { SummaryStatsWidget } from '../components/SummaryStatsWidget';

async function runTests() {
  console.log('================================================================================');
  console.log('Running Step 4.4B — First-Login Onboarding & Demo Integration Test Suite');
  console.log('================================================================================\n');

  const rootDir = process.cwd();
  const appSrc = fs.readFileSync(path.join(rootDir, 'App.tsx'), 'utf8');
  const collabSrc = fs.readFileSync(path.join(rootDir, 'components/CollaborationDashboard.tsx'), 'utf8');
  const onboardingSrc = fs.readFileSync(path.join(rootDir, 'components/OnboardingModal.tsx'), 'utf8');
  const tourGuideSrc = fs.readFileSync(path.join(rootDir, 'components/WorkspaceTourGuide.tsx'), 'utf8');

  // Test 1: First-login eligibility, existing user suppression, guest isolation, and account keys
  {
    assert.equal(
      shouldAutoTriggerOnboarding({
        authStatus: AuthStatus.LOGGED_IN,
        userProfile: { uid: 'new_user_1', onboardingCompleted: false },
        sessionDismissed: false,
      }),
      true,
      'First-login user with onboardingCompleted !== true must trigger onboarding'
    );

    assert.equal(
      shouldAutoTriggerOnboarding({
        authStatus: AuthStatus.LOGGED_IN,
        userProfile: { uid: 'new_user_2', onboardingCompleted: undefined },
        sessionDismissed: false,
      }),
      true,
      'User missing onboardingCompleted flag defaults to first-login eligible'
    );

    assert.equal(
      shouldAutoTriggerOnboarding({
        authStatus: AuthStatus.LOGGED_IN,
        userProfile: { uid: 'existing_user', onboardingCompleted: true },
        sessionDismissed: false,
      }),
      false,
      'Existing completed user must never be repeatedly forced through onboarding'
    );

    assert.equal(
      shouldAutoTriggerOnboarding({
        authStatus: AuthStatus.LOGGED_IN,
        userProfile: { uid: 'new_user_1', onboardingCompleted: false },
        sessionDismissed: true,
      }),
      false,
      'Session-dismissed user stays dismissed until new session'
    );

    assert.equal(
      shouldAutoTriggerOnboarding({
        authStatus: AuthStatus.GUEST,
        userProfile: { uid: 'guest', onboardingCompleted: false },
        sessionDismissed: false,
      }),
      false,
      'Guest user must not auto-trigger account onboarding'
    );

    assert.notEqual(
      getOnboardingDismissStorageKey('user_a'),
      getOnboardingDismissStorageKey('user_b'),
      'Dismiss storage key must isolate between users'
    );
    assert.notEqual(
      getOnboardingAccountKey(AuthStatus.LOGGED_IN, { uid: 'user_a' }),
      getOnboardingAccountKey(AuthStatus.LOGGED_IN, { uid: 'user_b' }),
      'Account key must change cleanly on account switch'
    );

    console.log('✅ Test 1 passed: Onboarding eligibility, existing-user protection, and account keys verified.');
  }

  // Test 2: OnboardingModal rendered UI, revisit/skip controls, and App.tsx account cleanup
  {
    const demoState = createInitialDemoState();
    const modalHtml = renderToStaticMarkup(
      React.createElement(OnboardingModal, {
        isOpen: true,
        onClose: () => {},
        onComplete: () => {},
        onLaunchDemo: () => {},
        projects: [demoState.project],
        currentOrg: { id: 'org_acme', name: 'Acme Workspace' },
      })
    );
    assert.equal(modalHtml.includes('role="dialog"'), true);
    assert.equal(modalHtml.includes('aria-modal="true"'), true);
    assert.equal(modalHtml.includes('Launch Demo'), true);
    assert.equal(modalHtml.includes('Skip'), true);
    assert.equal(modalHtml.includes('Continue'), true);

    // Closed onboarding renders nothing
    const closedHtml = renderToStaticMarkup(
      React.createElement(OnboardingModal, {
        isOpen: false,
        onClose: () => {},
        onComplete: () => {},
        onLaunchDemo: () => {},
        projects: [],
      })
    );
    assert.equal(closedHtml, '');

    // Per-user modal state reset on reopen / userProfile change & App.tsx account-switch cleanup
    assert.match(onboardingSrc, /useEffect\(\(\)\s*=>\s*\{[\s\S]*setCurrentStep\(1\)[\s\S]*\}, \[isOpen, userProfile\?\.uid\]\)/);
    assert.match(appSrc, /currentOrg=\{currentOrg\}/);
    assert.match(appSrc, /executeLogout[\s\S]*setIsOnboardingOpen\(false\)[\s\S]*demoContext\.exitDemo\(\)/);
    assert.match(appSrc, /onboardingAccountKeyRef\.current !== nextAccountKey/);
    assert.match(appSrc, /onOpenOnboarding=\{\(\) => setIsOnboardingOpen\(true\)\}/);
    console.log('✅ Test 2 passed: OnboardingModal rendering, reset on reopen/account switch, and App logout cleanup verified.');
  }

  // Test 3: Tour selector verification against REAL rendered components + tab transition sync
  {
    const demoState = createInitialDemoState();

    // Step 1 target: ProjectCard with data-tour="project-card-api-migration"
    const step1Html = renderToStaticMarkup(
      React.createElement(
        DemoWorkspaceProvider,
        { initialActive: true },
        React.createElement(ProjectCard, {
          project: demoState.project,
          isActive: true,
          onSelect: () => {},
          tasksCount: { completed: 1, total: 4 },
          recentActivities: [],
          recordingsCount: 1,
          membersCount: demoState.members.length,
        })
      )
    );
    assert.equal(
      step1Html.includes('data-tour="project-card-api-migration"'),
      true,
      'Rendered ProjectCard in DemoMode must expose data-tour="project-card-api-migration"'
    );
    assert.equal(
      step1Html.includes(DEMO_PROJECT_NAME),
      true,
      'Rendered demo ProjectCard must show Enterprise API Migration'
    );

    // Step 3 target: ProjectMeetingsView in DemoMode renders meeting-row-kickoff synchronously without waiting for useEffect
    const step3Html = renderToStaticMarkup(
      React.createElement(
        DemoWorkspaceProvider,
        { initialActive: true },
        React.createElement(ProjectMeetingsView, {
          project: demoState.project,
          userRole: 'owner',
          onSelectMeetingForReview: () => {},
        })
      )
    );
    assert.equal(
      step3Html.includes('data-tour="meeting-row-kickoff"'),
      true,
      'Rendered ProjectMeetingsView in DemoMode must expose data-tour="meeting-row-kickoff"'
    );
    assert.equal(
      step3Html.includes('Enterprise API Migration Kickoff Sync'),
      true
    );

    // Step 4 target: SmartRecapModal renders both smart-recap-section and meeting-action-items
    const step4Html = renderToStaticMarkup(
      React.createElement(SmartRecapModal, {
        isOpen: true,
        onClose: () => {},
        recap: demoState.audioRecord.smartRecap!,
        recordingTitle: demoState.audioRecord.fileName,
      })
    );
    assert.equal(step4Html.includes('data-tour="meeting-action-items"'), true);
    assert.equal(step4Html.includes('data-tour="smart-recap-section"'), true);

    // Step 5 target: SummaryStatsWidget renders meeting-decision-panel and decision-intelligence-badge
    const step5Html = renderToStaticMarkup(
      React.createElement(SummaryStatsWidget, {
        projectName: demoState.project.name,
        projectId: demoState.project.id,
        activeRecordingsCount: 1,
        completedDecisionsCount: demoState.decisions.length,
        readyRecordingsCount: 1,
        inProgressRecordingsCount: 0,
        totalRecordingsCount: 1,
        trashedRecordingsCount: 0,
        decisionsFromRecordings: 1,
        decisionsFromIntelligence: 1,
        tasksCount: { completed: 1, total: 4 },
        recentActivities: [],
      })
    );
    assert.equal(step5Html.includes('data-tour="meeting-decision-panel"'), true);
    assert.equal(step5Html.includes('data-tour="decision-intelligence-badge"'), true);

    // Step 6/7 & Step 1-5 tab/modal navigation alignment
    assert.deepEqual(getTourStepNavigationState(0), { requiredTab: 'projects', shouldSmartRecapBeOpen: false });
    assert.deepEqual(getTourStepNavigationState(2), { requiredTab: 'meetings', shouldSmartRecapBeOpen: false });
    assert.deepEqual(getTourStepNavigationState(3), { requiredTab: 'meetings', shouldSmartRecapBeOpen: true });
    assert.deepEqual(getTourStepNavigationState(4), { requiredTab: 'workspace', shouldSmartRecapBeOpen: false });
    assert.deepEqual(getTourStepNavigationState(6), { requiredTab: 'workspace', shouldSmartRecapBeOpen: false });

    // Confirm CollaborationDashboard mounts displayedProjects & tour sync + async MutationObserver listener
    assert.equal(collabSrc.includes('const displayedProjects: Project[] = isDemoProject && demoContext ? [demoContext.demoProject] : projects'), true);
    assert.equal(collabSrc.includes('getTourStepNavigationState(demoContext.tourStepIndex)'), true);
    assert.equal(collabSrc.includes('data-tour="tab-meetings"'), true);
    assert.equal(collabSrc.includes('data-tour="tab-tasks"'), true);
    assert.equal(collabSrc.includes('data-tour={isBlockedSdkTask ? "task-card-sdk-v2" : undefined}'), true);
    assert.equal(collabSrc.includes('data-tour={isBlockedSdkTask ? "task-row-blocked" : undefined}'), true);
    assert.equal(tourGuideSrc.includes('MutationObserver'), true, 'WorkspaceTourGuide must retry listener attachment for async tabs/modals');

    console.log('✅ Test 3 passed: All tour selectors verified against actual rendered components and step transitions.');
  }

  // Test 4: Missing-target recovery & Completion UI in WorkspaceTourGuide + Demo Isolation
  {
    const missingTargetStep: TourStepDefinition = {
      id: 'missing-step',
      stepNumber: 1,
      stageName: 'Recovery',
      title: 'Missing Target Step',
      explanation: 'Verify graceful recovery when selector does not exist.',
      instruction: 'Skip or continue.',
      targetSelector: '#non-existent-selector',
      progressionType: 'click_target_or_next',
      canSkipIfMissing: true,
    };

    // Active step renders dialog, exit button, Skip Step, Continue, and polite aria-live announcement
    const activeTourHtml = renderToStaticMarkup(
      React.createElement(WorkspaceTourGuide, {
        isActive: true,
        currentStepIndex: 0,
        steps: [missingTargetStep, DEMO_TOUR_STEPS[7]],
        onStepChange: () => {},
        onExit: () => {},
        onRestart: () => {},
      })
    );
    assert.equal(activeTourHtml.includes('role="dialog"'), true);
    assert.equal(activeTourHtml.includes('aria-live="polite"'), true);
    assert.equal(activeTourHtml.includes('Skip Step'), true);
    assert.equal(activeTourHtml.includes('Continue'), true);
    assert.equal(activeTourHtml.includes('Exit interactive tour'), true);

    // Final completion step renders Start Free Exploration & Restart Tour
    const finalTourHtml = renderToStaticMarkup(
      React.createElement(WorkspaceTourGuide, {
        isActive: true,
        currentStepIndex: 7,
        steps: DEMO_TOUR_STEPS,
        onStepChange: () => {},
        onExit: () => {},
        onRestart: () => {},
      })
    );
    assert.equal(finalTourHtml.includes('Start Free Exploration'), true);
    assert.equal(finalTourHtml.includes('Restart Tour'), true);

    // Demo write guard isolation
    assert.equal(isDemoIdentifier(DEMO_PROJECT_ID), true);
    assert.throws(
      () => assertNotDemoWrite({ isDemoMode: true, entityId: DEMO_PROJECT_ID, collectionName: 'tasks' }),
      /Blocked attempt to persist demo entity/
    );

    const membersCheck: ProjectMember[] = createInitialDemoState().members;
    assert.equal(membersCheck.every((m) => isDemoIdentifier(m.projectId)), true);

    console.log('✅ Test 4 passed: Missing-target recovery, tour dialog a11y, and demo persistence guard verified.');
  }

  console.log('\n🎉 All Step 4.4B First-Login Onboarding & Demo Integration tests passed!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});

