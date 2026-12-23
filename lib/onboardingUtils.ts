/**
 * Pure Onboarding Eligibility & Demo Tour Transition Helpers (Workstream 4 Step 4.4 — Req 11)
 *
 * Ensures deterministic first-login eligibility, strict account-switch cleanup keys,
 * and synchronized project-tab targets across all 8 interactive tour steps.
 */

import { AuthStatus, UserProfile } from '../types';

export type ProjectDashboardTab =
  | 'projects'
  | 'workspace'
  | 'meetings'
  | 'search'
  | 'analytics'
  | 'timelines'
  | 'exceptions'
  | 'followups'
  | 'tracking'
  | 'recurring';

/**
 * Returns the per-user sessionStorage key used when a logged-in user dismisses/skips onboarding.
 */
export function getOnboardingDismissStorageKey(uid?: string | null): string | null {
  if (!uid || !uid.trim()) return null;
  return `echonote_onboarding_dismissed_${uid.trim()}`;
}

/**
 * Computes a stable account key so account switches & logouts are reliably detected.
 */
export function getOnboardingAccountKey(
  authStatus: AuthStatus | string,
  userProfile?: Pick<UserProfile, 'uid'> | null
): string {
  return `${authStatus}:${userProfile?.uid || ''}`;
}

/**
 * Determines whether guided onboarding should automatically appear on login.
 * Existing users (onboardingCompleted === true), guests, unauthenticated sessions,
 * and users who dismissed it in the current browser session are excluded.
 */
export function shouldAutoTriggerOnboarding(params: {
  authStatus: AuthStatus | string;
  userProfile?: Pick<UserProfile, 'uid' | 'onboardingCompleted'> | null;
  sessionDismissed: boolean;
}): boolean {
  if (params.authStatus !== AuthStatus.LOGGED_IN) return false;
  if (!params.userProfile?.uid) return false;
  if (params.userProfile.onboardingCompleted === true) return false;
  if (params.sessionDismissed) return false;
  return true;
}

/**
 * Maps a 0-based demo tour step index to the expected CollaborationDashboard tab and
 * whether SmartRecapModal must be open/closed so the target DOM selector is reachable.
 */
export function getTourStepNavigationState(stepIndex: number): {
  requiredTab: ProjectDashboardTab | null;
  shouldSmartRecapBeOpen: boolean;
} {
  switch (stepIndex) {
    case 0: // step-1-select-project -> [data-tour="project-card-api-migration"] (fallback: [data-tour="project-selector"])
      return { requiredTab: 'projects', shouldSmartRecapBeOpen: false };
    case 1: // step-2-open-meetings -> [data-tour="tab-meetings"]
      return { requiredTab: 'workspace', shouldSmartRecapBeOpen: false };
    case 2: // step-3-open-meeting-detail -> [data-tour="meeting-row-kickoff"]
      return { requiredTab: 'meetings', shouldSmartRecapBeOpen: false };
    case 3: // step-4-explore-transcript-actions -> [data-tour="meeting-action-items"] inside SmartRecapModal
      return { requiredTab: 'meetings', shouldSmartRecapBeOpen: true };
    case 4: // step-5-open-decision -> [data-tour="meeting-decision-panel"] in SummaryStatsWidget (must close modal)
      return { requiredTab: 'workspace', shouldSmartRecapBeOpen: false };
    case 5: // step-6-open-tasks -> [data-tour="tab-tasks"]
      return { requiredTab: 'workspace', shouldSmartRecapBeOpen: false };
    case 6: // step-7-inspect-blocked-task -> [data-tour="task-card-sdk-v2"]
      return { requiredTab: 'workspace', shouldSmartRecapBeOpen: false };
    default: // step-8-tour-complete -> centered completion dialog
      return { requiredTab: null, shouldSmartRecapBeOpen: false };
  }
}

