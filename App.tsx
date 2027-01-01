import {
  hydrateMissingSharedProjects,
  LiveContextManager,
  OwnerLease,
  LeaseRegistry,
  RefreshEpochManager,
  attachProjectListenerWithLease
} from './lib/sharedProjectHydrationService';
import {
  isTerminalIngestionJobStatus,
  useDurableJobPolling,
} from './services/durableIngestionStatus';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { withFirestoreDocumentId } from './lib/firestoreDocument';
import { Routes, Route, useNavigate, useLocation, Navigate, Link, useBlocker } from 'react-router-dom';
import Navigation from './components/Navigation';
import Topbar from './components/Topbar';
import HomeView from './components/HomeView';
import AuthView from './components/AuthView';
import AudioToTextView from './components/AudioToTextView';
import TextToAudioView from './components/TextToAudioView';
import DecisionIntelligence from './components/DecisionIntelligence';
import DecisionHistory from './components/DecisionHistory';
import HistoryDashboard from './components/HistoryDashboard';
import { AdminTrackerView } from './components/AdminTrackerView';
import { ProductAnalyticsView } from './components/ProductAnalyticsView';
import GlobalPlayer from './components/GlobalPlayer';
import LandingNavbar from './components/LandingNavbar';
import LandingFooter from './components/LandingFooter';
import PrivacyPolicy from './components/PrivacyPolicy';
import TermsOfService from './components/TermsOfService';
import SecurityPage from './components/SecurityPage';
import ContactPage from './components/ContactPage';
import BookDemoPage from './components/BookDemoPage';
import JoinPage from './pages/JoinPage';
import OrgInviteAcceptPage from './pages/OrgInviteAcceptPage';
import { GoogleDriveCallbackView } from './components/GoogleDriveCallbackView';
import { GoogleDriveIntelligenceDashboard } from './components/GoogleDriveIntelligenceDashboard';
import { KeywordIntelligenceDashboard } from './components/KeywordIntelligenceDashboard';
import PricingPage from './pages/PricingPage';
import EchoNoteAssistant from './components/EchoNoteAssistant';
import Home from './pages/Home';
import Features from './pages/Features';
import Solutions from './pages/Solutions';
import SubscriptionModal from './components/SubscriptionModal';
import { CollaborationDashboard } from './components/CollaborationDashboard';
import { OrganizationDashboard } from './components/OrganizationDashboard';
import { MfaPolicyEnforcementModal } from './components/MfaPolicyEnforcementModal';
import { MfaWorkspaceGuard } from './components/MfaWorkspaceGuard';
import { OnboardingModal } from './components/OnboardingModal';
import { CreateProjectModal } from './components/CreateProjectModal';
import { InteractiveDemoModal } from './components/InteractiveDemoModal';
import { useDemoWorkspace, DEMO_PROJECT_NAME } from './lib/demoStateManager';
import { getOnboardingAccountKey, getOnboardingDismissStorageKey, shouldAutoTriggerOnboarding } from './lib/onboardingUtils';
import { MfaPolicyChallengeDetail } from './lib/apiClient';
import { AppWorkflow, AudioToTextRecord, TextToAudioRecord, AuthStatus, UserProfile, PlaybackMetadata, PlaybackStatus, AppNotification, UsageStats, SubscriptionTier, Project, ProjectMember, CollaborationRole, MainView, ProjectActivity, OrgRole, OrgMember, Team, normalizeOrgRole, resolveIsPlatformAdmin, SearchHistoryEntry } from './types';
import { PLAN_FEATURES } from './config/planConfig';
import { useFirebase } from './components/FirebaseProvider';
import { Toaster } from 'sonner';
import { auth, db, collection, query, where, getDocs, onSnapshot, doc, setDoc, updateDoc, deleteDoc, orderBy, handleFirestoreError, OperationType, serverTimestamp, getDoc, increment, addDoc } from './firebase';
import { summarizeTranscript, analyzeDecisionIntelligence, analyzeStrategically } from './services/geminiService';
import {
  getMinutesUsage,
  getThinkingUsage,
  formatRefreshDate,
  shouldIncrementClientTranscriptionUsage,
  applyGuestTranscriptionUsage,
} from './lib/usageUtils';
import { logAction } from './services/auditService';
import { apiFetch, safeApiJson, createProject } from './lib/apiClient';
import { clearGuestSessionToken } from './lib/guestSessionClient';
import { parseAppLocation, buildAppUrl } from './lib/appNavigation';
import { useDocumentSeo } from './components/public/SeoManager';
import { Analytics } from '@vercel/analytics/react';
import { useArchiveLifecycle, executeSaveAudioRecord, executeSummarizeTranscript } from './lib/archiveSessionManager';
import {
  saveRecordingArchiveViaApi,
  setRecordingTrashStateViaApi,
} from './lib/apiClient';

const ScrollToTop = () => {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
};

export interface MergeVisibleProjectsParams {
  personalProjects: Project[];
  orgProjects?: Project[];
  sharedProjects?: Project[];
  sharedProjectMemberships: ProjectMember[];
  isPlatformAdmin: boolean;
  currentOrg: any | null;
  userOrgRole: string | undefined;
  orgTeams: Team[];
  currentOrgMember: OrgMember | null;
  currentUserId: string;
}

export type PendingNavigation =
  | { type: 'tab'; tab: AppWorkflow; groupFilter?: string | null; projectId?: string | null }
  | { type: 'route'; path: string }
  | { type: 'logout' };
// AST signature compatibility: { type: 'tab'; tab: AppWorkflow; groupFilter?: string | null }

export function mergeVisibleProjects({
  personalProjects,
  orgProjects = [],
  sharedProjects = [],
  sharedProjectMemberships,
  isPlatformAdmin,
  currentOrg,
  userOrgRole,
  orgTeams,
  currentOrgMember,
  currentUserId,
}: MergeVisibleProjectsParams): Project[] {
  // Deduplicating map for candidate projects keyed by project.id
  const candidateMap = new Map<string, Project>();

  for (const p of personalProjects) {
    if (p && p.id) {
      candidateMap.set(p.id, p);
    }
  }

  // SEC-04: Add authoritatively hydrated shared projects to candidate map
  for (const p of sharedProjects) {
    if (p && p.id && !candidateMap.has(p.id)) {
      candidateMap.set(p.id, p);
    }
  }

  const isOrgSupervisor = Boolean(
    currentOrg?.id && (userOrgRole === 'owner' || userOrgRole === 'org_admin')
  );

  if (isOrgSupervisor) {
    for (const p of orgProjects) {
      if (p && p.id) {
        if (candidateMap.has(p.id)) {
          const existing = candidateMap.get(p.id)!;
          candidateMap.set(p.id, {
            ...existing,
            ...p,
            organizationId: p.organizationId || existing.organizationId || null,
            members: (p.members && p.members.length > 0) ? p.members : existing.members,
          });
        } else {
          candidateMap.set(p.id, p);
        }
      }
    }
  }

  const allCandidates = Array.from(candidateMap.values());
  let visibleProjects: Project[] = [];

  if (isPlatformAdmin) {
    visibleProjects = [...allCandidates];
  } else if (currentOrg) {
    const orgOwnerEmail = currentOrg.ownerEmail;
    const orgTeamProjIds = new Set(orgTeams.flatMap(t => t.projectIds || []));

    if (isOrgSupervisor) {
      // Org Owners and Admins see all projects belonging to the org plus own personal projects
      visibleProjects = allCandidates.filter(p =>
        p.userId === currentUserId ||
        (p.organizationId && p.organizationId === currentOrg.id) ||
        (p.orgId && p.orgId === currentOrg.id) ||
        p.ownerEmail === orgOwnerEmail ||
        orgTeamProjIds.has(p.id) ||
        sharedProjectMemberships.some(m => m.projectId === p.id)
      );
    } else if (userOrgRole === 'team_manager') {
      // Team Managers see assigned projects, plus owned or shared projects
      visibleProjects = allCandidates.filter(p =>
        p.userId === currentUserId ||
        orgTeamProjIds.has(p.id) ||
        sharedProjectMemberships.some(m => m.projectId === p.id)
      );
    } else {
      // Members and Viewers see projects assigned to their specific team, or owned, or explicitly shared
      const userTeamId = currentOrgMember?.teamId;
      const userTeams = userTeamId ? orgTeams.filter(t => t.id === userTeamId) : orgTeams;
      const teamProjIds = new Set(userTeams.flatMap(t => t.projectIds || []));

      visibleProjects = allCandidates.filter(p =>
        p.userId === currentUserId ||
        teamProjIds.has(p.id) ||
        sharedProjectMemberships.some(m => m.projectId === p.id)
      );
    }
  } else {
    // Personal scope: owned + shared
    visibleProjects = allCandidates.filter(p =>
      p.userId === currentUserId ||
      sharedProjectMemberships.some(m => m.projectId === p.id)
    );
  }

  // Add authoritatively hydrated shared projects if not already present
  sharedProjectMemberships.forEach(membership => {
    if (!visibleProjects.find(p => p.id === membership.projectId)) {
      const originalProj = candidateMap.get(membership.projectId);
      if (originalProj) {
        visibleProjects.push(originalProj);
      }
    }
  });

  return visibleProjects;
}

const App: React.FC = () => {
  useDocumentSeo();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, profile, customClaims, isAuthReady, profileStatus, profileError, retryProfileSetup } = useFirebase();

  // Platform administrator capability mirrors firestore.rules isAdmin():
  // verified email + authoritative active non-disabled users/{uid} admin profile
  const isPlatformAdmin = resolveIsPlatformAdmin({
    emailVerified: user?.emailVerified,
    profile: profile as any,
  });

  const handleLogin = () => {
    handleNavigateRoute('/auth');
  };

  const handleBackToHome = () => {
    handleNavigateRoute('/');
  };

  const handleGoToDashboard = () => {
    navigate('/app');
  };

  const handleStartFree = () => {
    handleAuth(AuthStatus.GUEST);
    setCurrentTab(AppWorkflow.AUDIO_TO_TEXT);
    navigate(buildAppUrl({ tab: AppWorkflow.AUDIO_TO_TEXT }));
  };

  const handleNavigateToDemo = () => {
    navigate('/demo');
  };

  const [authStatus, setAuthStatus] = useState<AuthStatus>(() => {
    return localStorage.getItem('guest') === 'true' ? AuthStatus.GUEST : AuthStatus.UNAUTHENTICATED;
  });
  const [userProfile, setUserProfile] = useState<UserProfile | undefined>(undefined);

  const isGuest = authStatus === AuthStatus.GUEST || profile?.plan === 'guest';
  const isFree = authStatus === AuthStatus.LOGGED_IN && profile?.plan === 'free';

  useEffect(() => {
    console.log("User plan:", profile?.plan || (authStatus === AuthStatus.GUEST ? 'guest' : 'unknown'));
  }, [authStatus, profile]);

  useEffect(() => {
    if (isAuthReady) {
      if (user && profile && profileStatus === 'ready' && profile.uid === user.uid) {
        setAuthStatus(AuthStatus.LOGGED_IN);
        setUserProfile(profile);
        LiveContextManager.transitionAuth({ uid: user.uid }, isPlatformAdmin);
        localStorage.removeItem('guest');
        clearGuestSessionToken();

        if (localStorage.getItem('remembered_user') !== null) {
          localStorage.setItem('remembered_user', JSON.stringify(profile));
        }

        // Handle redirect after login (e.g. from invitation) - check sessionStorage first to avoid persisting token
        const redirectPath = sessionStorage.getItem('redirectAfterLogin') || localStorage.getItem('redirectAfterLogin');
        if (redirectPath) {
          sessionStorage.removeItem('redirectAfterLogin');
          localStorage.removeItem('redirectAfterLogin');
          navigate(redirectPath);
          return;
        }

        // Immediately redirect to app if we're on the auth page and login is successful
        if (location.pathname === '/auth') {
          navigate('/app');
        }
      } else if (user) {
        // Authenticated Firebase user without a ready, matching Firestore profile must never hold LOGGED_IN
        setAuthStatus(AuthStatus.UNAUTHENTICATED);
        setUserProfile(undefined);
        LiveContextManager.transitionAuth(null, false);
      } else {
        const isGuestSession = localStorage.getItem('guest') === 'true';
        setAuthStatus(isGuestSession ? AuthStatus.GUEST : AuthStatus.UNAUTHENTICATED);
        setUserProfile(undefined);
        LiveContextManager.transitionAuth(null, false);
        localStorage.removeItem('remembered_user');
        if (isGuestSession) {
          setUsageStats({
            usedMinutes: 0,
            totalMinutes: 15,
            aiRequestCount: 0,
            aiRequestLimit: 5,
            thinkingLimit: 3,
            plan: 'guest',
            mode: 'guest',
            renewalDate: 'May 1, 2026',
            minutesPerFileLimit: 5
          });
        }
      }
    }
  }, [user, profile, isAuthReady, profileStatus, isPlatformAdmin, location.pathname, navigate]);

  const isAppRoute =
    location.pathname === '/app' ||
    (location.pathname.startsWith('/app/') && !location.pathname.startsWith('/app/integrations/'));
  const parsedAppRoute = isAppRoute
    ? parseAppLocation(location.pathname, location.search, [])
    : null;

  const [currentTab, setCurrentTab] = useState<AppWorkflow>(parsedAppRoute?.tab ?? AppWorkflow.HOME);
  const [selectedGroupFilter, setSelectedGroupFilter] = useState<string | null>(parsedAppRoute?.groupFilter ?? null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(parsedAppRoute?.showSettings ?? false);
  const [isInvalidAppRoute, setIsInvalidAppRoute] = useState(parsedAppRoute?.isInvalidAppRoute ?? false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);
  const [isDemoOpen, setIsDemoOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [toasts, setToasts] = useState<{id: string, title: string, message: string, type: 'info' | 'error' | 'success'}[]>([]);
  const [targetTaskId, setTargetTaskId] = useState<string | null>(null);

  // Render-time account ownership isolation & Authoritative Archive Lifecycle
  const {
    audioHistory,
    textHistory,
    selectedRecordId,
    selectedRecordType,
    activeRecordId,
    loadingRecordings,
    recordingsLoaded,
    recordingsError,
    loadingTranscriptions,
    transcriptionsLoaded,
    transcriptionsError,
    loadingArchive,
    archiveLoaded,
    archiveError,
    sessionGen,
    getSessionGen,
    isSessionActive,
    mutateAudioHistory,
    mutateTextHistory,
    setAudioHistory,
    setTextHistory,
    setSelectedRecordId,
    setSelectedRecordType,
    setActiveRecordId,
    setLoadingRecordings,
    setRecordingsLoaded,
    setRecordingsError,
    setLoadingTranscriptions,
    setTranscriptionsLoaded,
    setTranscriptionsError,
    setLoadingArchive,
    setArchiveLoaded,
    setArchiveError,
    resetArchive,
  } = useArchiveLifecycle({ authStatus, user });

  // Live recording busy tracking & Unified SPA Navigation Guard
  const [isAudioViewBusy, setIsAudioViewBusy] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigation | null>(null);
  const isProceedingRef = useRef(false);

  // React Router Data Router Navigation Blocker
  // Intercepts browser Back (POP), Forward (POP), and in-app route changes (PUSH/REPLACE)
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !isProceedingRef.current &&
      currentTab === AppWorkflow.AUDIO_TO_TEXT &&
      isAudioViewBusy &&
      (currentLocation.pathname !== nextLocation.pathname ||
       currentLocation.search !== nextLocation.search ||
       currentLocation.hash !== nextLocation.hash ||
       currentLocation.key !== nextLocation.key)
  );

  const handleNavigateTab = (
    targetTab: AppWorkflow,
    targetGroupFilter: string | null = null,
    targetProjectId: string | null = null,
    options?: { recordId?: string | null; replace?: boolean }
  ) => {
    if (currentTab === AppWorkflow.AUDIO_TO_TEXT && targetTab !== AppWorkflow.AUDIO_TO_TEXT && isAudioViewBusy) {
      setPendingNavigation({ type: 'tab', tab: targetTab, groupFilter: targetGroupFilter, projectId: targetProjectId });
      return;
    }
    let resolvedProjectId: string | null = null;
    if (targetProjectId !== null) {
      resolvedProjectId = targetProjectId;
    } else if (targetGroupFilter !== null) {
      const p = projects.find(proj => proj.name === targetGroupFilter || proj.id === targetGroupFilter);
      resolvedProjectId = p ? p.id : (targetGroupFilter === 'General' ? 'general' : null);
    }
    setIsInvalidAppRoute(false);
    setCurrentTab(targetTab);
    setSelectedGroupFilter(targetGroupFilter);
    setSelectedProjectId(resolvedProjectId);
    setShowSettings(false);
    const targetUrl = buildAppUrl({
      tab: targetTab,
      projectId: resolvedProjectId,
      groupFilter: targetGroupFilter,
      recordId: options?.recordId ?? null,
    });
    if (`${location.pathname}${location.search}` !== targetUrl) {
      navigate(targetUrl, options?.replace ? { replace: true } : undefined);
    }
  };

  const handleOpenSettings = () => {
    setIsInvalidAppRoute(false);
    setShowSettings(true);
    const targetUrl =
      location.pathname.replace(/\/+$/, '') === '/app/settings'
        ? '/app/settings'
        : buildAppUrl({
            tab: currentTab,
            projectId: selectedProjectId,
            groupFilter: selectedGroupFilter,
            showSettings: true,
            recordId: currentTab === AppWorkflow.HISTORY ? selectedRecordId : null,
          });
    if (`${location.pathname}${location.search}` !== targetUrl) {
      navigate(targetUrl);
    }
  };

  const handleCloseSettings = () => {
    setShowSettings(false);
    const targetUrl = buildAppUrl({
      tab: currentTab,
      projectId: selectedProjectId,
      groupFilter: selectedGroupFilter,
      showSettings: false,
      recordId: currentTab === AppWorkflow.HISTORY ? selectedRecordId : null,
    });
    if (`${location.pathname}${location.search}` !== targetUrl) {
      navigate(targetUrl);
    }
  };

  const handleNavigateRoute = (path: string) => {
    if (currentTab === AppWorkflow.AUDIO_TO_TEXT && isAudioViewBusy) {
      setPendingNavigation({ type: 'route', path });
      return;
    }
    navigate(path);
  };

  const executeLogout = async () => {
    if (auth) {
      await auth.signOut();
    }
    resetArchive();
    LiveContextManager.transitionAuth(null, false);
    localStorage.removeItem('guest');
    setAuthStatus(AuthStatus.UNAUTHENTICATED);
    setUserProfile(undefined);
    setCurrentTab(AppWorkflow.HOME);
    setSelectedGroupFilter(null);
    setSelectedProjectId(null);
    setShowSettings(false);
    setIsOnboardingOpen(false);
    if (demoContext?.isDemoMode) {
      demoContext.exitDemo();
    }
    handleGlobalStop();
    localStorage.removeItem('remembered_user');
    setSearchQuery('');
    setRestoredProjectSearch(null);
    setRestoredHistorySearch(null);
    localStorage.removeItem('echonote_remember_me');
  };

  const handleLogout = () => {
    if (currentTab === AppWorkflow.AUDIO_TO_TEXT && isAudioViewBusy) {
      setPendingNavigation({ type: 'logout' });
      return;
    }
    executeLogout();
  };

  const handleConfirmLeaveTab = () => {
    // If a tab or logout action was explicitly initiated, prioritize and execute that action
    if (pendingNavigation) {
      const dest = pendingNavigation;
      setPendingNavigation(null);
      if (blocker.state === 'blocked') {
        blocker.reset();
      }
      if (dest.type === 'tab') {
        setIsInvalidAppRoute(false);
        setCurrentTab(dest.tab);
        setSelectedGroupFilter(dest.groupFilter ?? null);
        setSelectedProjectId(dest.projectId ?? null);
        setShowSettings(false);
        const targetUrl = buildAppUrl({
          tab: dest.tab,
          projectId: dest.projectId ?? null,
          groupFilter: dest.groupFilter ?? null,
        });
        if (`${location.pathname}${location.search}` !== targetUrl) {
          isProceedingRef.current = true;
          navigate(targetUrl);
          setTimeout(() => {
            isProceedingRef.current = false;
          }, 100);
        }
      } else if (dest.type === 'route') {
        isProceedingRef.current = true;
        navigate(dest.path);
        setTimeout(() => {
          isProceedingRef.current = false;
        }, 100);
      } else if (dest.type === 'logout') {
        executeLogout();
      }
      return;
    }

    // If a router transition (browser Back/Forward or in-app route) was blocked
    if (blocker.state === 'blocked') {
      blocker.proceed();
    }
  };

  const handleCancelLeaveTab = () => {
    if (blocker.state === 'blocked') {
      blocker.reset();
    }
    setPendingNavigation(null);
  };

  const onboardingAccountKeyRef = useRef<string>(
    getOnboardingAccountKey(authStatus, userProfile || (user ? { uid: user.uid } : null))
  );

  // Automatically trigger onboarding for newly logged-in users and reset stale state across account changes
  useEffect(() => {
    const effectiveProfile = userProfile || (user?.uid ? ({ uid: user.uid } as UserProfile) : null);
    const nextAccountKey = getOnboardingAccountKey(authStatus, effectiveProfile);
    if (onboardingAccountKeyRef.current !== nextAccountKey) {
      onboardingAccountKeyRef.current = nextAccountKey;
      setIsOnboardingOpen(false);
      if (demoContext?.isDemoMode && authStatus !== AuthStatus.LOGGED_IN) {
        demoContext.exitDemo();
      }
    }

    const dismissKey = getOnboardingDismissStorageKey(userProfile?.uid || user?.uid);
    const sessionDismissed = Boolean(dismissKey && sessionStorage.getItem(dismissKey));
    if (
      shouldAutoTriggerOnboarding({
        authStatus,
        userProfile,
        sessionDismissed,
      })
    ) {
      setIsOnboardingOpen(true);
    }
  }, [authStatus, userProfile?.uid, userProfile?.onboardingCompleted, user?.uid]);

  const handleCompleteOnboarding = async () => {
    if (!userProfile) {
      setIsOnboardingOpen(false);
      return;
    }

    // Call server authoritative endpoint to persist onboarding completion
    const res = await apiFetch('/api/onboarding/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: userProfile.uid || user?.uid })
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.message || 'Failed to save onboarding completion state on the server. Please try again.');
    }

    // Update local profile state on verified persistence
    const updatedProfile: UserProfile = {
      ...userProfile,
      onboardingCompleted: true,
      onboardingCompletedAt: new Date().toISOString()
    };
    setUserProfile(updatedProfile);
    setIsOnboardingOpen(false);
    addToast('Onboarding Completed', 'Welcome to your EchoNote workspace!', 'success');
  };

  const demoContext = useDemoWorkspace();

  const handleStartInteractiveDemo = () => {
    // 1. Initialize and reset in-memory demo state & activate explicit demo mode
    if (demoContext) {
      demoContext.resetDemoState();
      demoContext.enterDemo();
      demoContext.setTourStepIndex(0);
    }
    // 2. Open actual workspace UI with Enterprise API Migration project selected
    setIsOnboardingOpen(false);
    navigate('/app');
    handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, DEMO_PROJECT_NAME);
  };

  const handleDismissOnboarding = () => {
    setIsOnboardingOpen(false);
    if (userProfile?.uid || user?.uid) {
      sessionStorage.setItem(`echonote_onboarding_dismissed_${userProfile?.uid || user?.uid}`, 'true');
    }
  };

  const addToast = (title: string, message: string, type: 'info' | 'error' | 'success' = 'info') => {
    const id = Math.random().toString(36).substr(2, 9);
    setToasts(prev => [...prev, { id, title, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 5000);
  };

  const addNotification = useCallback((notif: Omit<AppNotification, 'id' | 'timestamp' | 'isRead'>) => {
    const newNotif: AppNotification = {
      ...notif,
      id: Math.random().toString(36).substr(2, 9),
      timestamp: Date.now(),
      isRead: false
    };
    setNotifications(prev => [newNotif, ...prev]);

    // Map notification types to toast types
    let toastType: 'info' | 'success' | 'error' = 'info';
    if (notif.type === 'error') toastType = 'error';
    if (notif.type === 'success') toastType = 'success';

    addToast(notif.title, notif.message, toastType);
  }, []);

  // Usage Stats State
  const [usageStats, setUsageStats] = useState<UsageStats>({
    usedMinutes: 0,
    totalMinutes: PLAN_FEATURES.free.totalMinutesLimit,
    aiRequestCount: 0,
    aiRequestLimit: PLAN_FEATURES.free.aiRequestLimit,
    thinkingLimit: PLAN_FEATURES.free.thinkingLimit,
    plan: 'free',
    mode: 'free', // Legacy support
    renewalDate: 'May 1, 2026',
    minutesPerFileLimit: PLAN_FEATURES.free.minutesPerFileLimit
  });

  useEffect(() => {
    if (userProfile) {
      const tier = userProfile.plan || 'free';
      const features = PLAN_FEATURES[tier];

      const mUsage = getMinutesUsage(userProfile);
      const tUsage = getThinkingUsage(userProfile);

      setUsageStats({
        usedMinutes: mUsage.used,
        totalMinutes: mUsage.limit,
        extraMinutes: userProfile.extraMinutes || 0,
        aiRequestCount: tUsage.used,
        aiRequestLimit: tUsage.limit,
        thinkingLimit: tUsage.limit,
        plan: tier,
        mode: tier === 'guest' ? 'guest' : 'free',
        renewalDate: formatRefreshDate(userProfile.nextRefreshDate),
        minutesPerFileLimit: features.minutesPerFileLimit
      });

      // Auto-trigger upgrade modal if limits are reached for free plan
      if (tier === 'free') {
        if (mUsage.isExceeded || tUsage.isExceeded) {
          const hasShown = sessionStorage.getItem('upgrade_modal_shown');
          if (!hasShown) {
            setShowUpgradeModal(true);
            sessionStorage.setItem('upgrade_modal_shown', 'true');
          }
        }
      }
    }
  }, [userProfile]);

  const checkThinkingLimit = useCallback(() => {
    const targetUsage = userProfile ?? (authStatus === AuthStatus.GUEST ? usageStats : undefined);
    if (!targetUsage) return true;
    const tUsage = getThinkingUsage(targetUsage);

    if (tUsage.isExceeded) {
      console.log("Thinking usage limit reached:", tUsage.used, "/", tUsage.limit);
      return false;
    }
    return true;
  }, [userProfile, authStatus, usageStats]);

  const checkTranscriptionLimit = useCallback((estimatedMinutes: number) => {
    const targetUsage = userProfile ?? (authStatus === AuthStatus.GUEST ? usageStats : undefined);
    if (!targetUsage) return true;
    const mUsage = getMinutesUsage(targetUsage);

    if (mUsage.used + estimatedMinutes > mUsage.limit) {
      addNotification({
        title: 'Transcription Limit Reached',
        message: `You don't have enough minutes left for this transcription.`,
        type: 'error'
      });
      return false;
    }
    return true;
  }, [userProfile, authStatus, usageStats, addNotification]);

  const incrementThinkingUsage = useCallback(async () => {
    if (
      !shouldIncrementClientTranscriptionUsage({
        authStatus,
        hasUser: Boolean(user),
        hasUserProfile: Boolean(userProfile),
      })
    ) {
      // Authenticated AI request usage is reserved and settled authoritatively
      // on the backend via `executeMeteredAiEndpoint` -> `AiRequestQuotaService`.
      return;
    }

    setUsageStats(prev => ({
      ...prev,
      aiRequestCount: prev.aiRequestCount + 1
    }));
  }, [authStatus, user, userProfile]);

  const incrementTranscriptionUsage = useCallback(async (minutes: number) => {
    if (
      !shouldIncrementClientTranscriptionUsage({
        authStatus,
        hasUser: Boolean(user),
        hasUserProfile: Boolean(userProfile),
      })
    ) {
      // Authenticated transcription minutes are settled authoritatively by the backend
      // (`executeMeteredTranscription` -> `settleQuota`) and synced via Firestore snapshot.
      return;
    }

    setUsageStats(prev => applyGuestTranscriptionUsage(prev, minutes));
  }, [authStatus, user, userProfile]);

  const deductMinutes = useCallback(async (minutes: number) => {
    if (authStatus === AuthStatus.LOGGED_IN && user && userProfile) {
      const userRef = doc(db, 'users', user.uid);
      try {
        const tier = userProfile.plan || 'free';
        const monthlyLimit = userProfile.monthlyMinuteLimit ?? PLAN_FEATURES[tier].totalMinutesLimit;
        const monthlyUsed = userProfile.monthlyMinutesUsed ?? userProfile.minutesUsed ?? 0;
        const topupBalance = userProfile.minuteTopupBalance ?? userProfile.extraMinutes ?? 0;

        let newMonthlyUsed = monthlyUsed;
        let newTopupBalance = topupBalance;

        const availableMonthly = Math.max(0, monthlyLimit - monthlyUsed);
        if (minutes <= availableMonthly) {
          newMonthlyUsed += minutes;
        } else {
          newMonthlyUsed = monthlyLimit;
          const remainder = minutes - availableMonthly;
          newTopupBalance = Math.max(0, topupBalance - remainder);
        }

        await updateDoc(userRef, {
          monthlyMinutesUsed: newMonthlyUsed,
          minutesUsed: increment(minutes),
          minuteTopupBalance: newTopupBalance,
          extraMinutes: newTopupBalance
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
      }
    } else {
      setUsageStats(prev => ({
        ...prev,
        usedMinutes: prev.usedMinutes + minutes
      }));
    }
  }, [authStatus, user, userProfile]);

  const [projects, setProjects] = useState<Project[]>([]);
  const lastAppliedHistoryKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isAppRoute) return;
    const parsed = parseAppLocation(location.pathname, location.search, projects);
    setIsInvalidAppRoute(parsed.isInvalidAppRoute);
    setCurrentTab(parsed.tab);
    setSelectedProjectId(parsed.projectId);
    setSelectedGroupFilter(parsed.groupFilter);
    setShowSettings(parsed.showSettings);
    const historyKey = `${location.pathname}${location.search}`;
    if (parsed.tab === AppWorkflow.HISTORY) {
      if (parsed.recordId) {
        if (lastAppliedHistoryKeyRef.current !== historyKey) {
          lastAppliedHistoryKeyRef.current = historyKey;
          setSelectedRecordId(parsed.recordId);
          setSelectedRecordType('audio');
        }
      } else {
        lastAppliedHistoryKeyRef.current = historyKey;
        setSelectedRecordId(null);
        setSelectedRecordType(null);
      }
    } else {
      lastAppliedHistoryKeyRef.current = null;
      setSelectedRecordId(null);
      setSelectedRecordType(null);
    }
  }, [isAppRoute, location.pathname, location.search, projects]);

  // Organization, Teams, and Roles States
  const [currentOrg, setCurrentOrg] = useState<any>(null);
  const [currentOrgMember, setCurrentOrgMember] = useState<OrgMember | null>(null);
  const [orgTeams, setOrgTeams] = useState<Team[]>([]);
  const [userOrgRole, setUserOrgRole] = useState<OrgRole>('viewer');

  // MFA Enforcement States (Step 3B.2)
  const [sessionMfaActive, setSessionMfaActive] = useState<boolean>(false);
  const [userMfaEnrolled, setUserMfaEnrolled] = useState<boolean>(false);
  const [showMfaPolicyModal, setShowMfaPolicyModal] = useState<boolean>(false);
  const [mfaChallengeDetail, setMfaChallengeDetail] = useState<MfaPolicyChallengeDetail | null>(null);

  // Authoritatively inspect session MFA state
  const refreshMfaSessionState = useCallback(async () => {
    if (!auth?.currentUser) {
      setSessionMfaActive(false);
      setUserMfaEnrolled(false);
      return;
    }
    try {
      const res = await apiFetch('/api/auth/mfa/status');
      if (res.ok) {
        const data = await res.json();
        setUserMfaEnrolled(Boolean(data.mfaEnabled));
        setSessionMfaActive(Boolean(data.currentSessionSecondFactor));
      } else {
        const tokenRes = await auth.currentUser.getIdTokenResult();
        const factor = (tokenRes.claims as any)?.firebase?.sign_in_second_factor;
        setSessionMfaActive(Boolean(factor));
      }
    } catch {
      // Safe fallback
    }
  }, []);

  useEffect(() => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      refreshMfaSessionState();
    }
  }, [authStatus, user, refreshMfaSessionState]);

  // Global listener for API 403 MFA policy challenges
  useEffect(() => {
    const handlePolicyChallenge = (evt: Event) => {
      const customEvt = evt as CustomEvent<MfaPolicyChallengeDetail>;
      if (customEvt.detail) {
        setMfaChallengeDetail(customEvt.detail);
        setShowMfaPolicyModal(true);
      }
    };

    window.addEventListener('echonote:mfa-policy-challenge', handlePolicyChallenge);
    return () => {
      window.removeEventListener('echonote:mfa-policy-challenge', handlePolicyChallenge);
    };
  }, []);

  // Compute if current organization workspace is gated by organization MFA policy
  const orgMfaRequirement = currentOrg?.securitySettings?.mfaRequirement || 'MFA_OPTIONAL';
  const isOrgAdminRole = userOrgRole === 'owner' || userOrgRole === 'org_admin';
  const isMfaMandatoryForOrg = Boolean(
    currentOrg && (
      orgMfaRequirement === 'MFA_ENFORCED_ALL' ||
      orgMfaRequirement === 'MFA_REQUIRED_ALL' ||
      (orgMfaRequirement === 'MFA_REQUIRED_ADMINS' && isOrgAdminRole)
    )
  );
  const isMfaWorkspaceBlocked = isMfaMandatoryForOrg && !sessionMfaActive;

  const [manualAnalyticsTrigger, setManualAnalyticsTrigger] = useState(0);

  const handleAnalyticsUpdate = useCallback(() => {
    setManualAnalyticsTrigger(prev => prev + 1);
  }, []);
  const latestOrgContextRef = useRef({
    userOrgRole,
    currentOrg,
    orgTeams,
    currentOrgMember,
  });
  latestOrgContextRef.current = {
    userOrgRole,
    currentOrg,
    orgTeams,
    currentOrgMember,
  };
  const updateMergedProjectsRef = useRef<(() => void) | null>(null);
  const maybeEnsureDefaultProjectRef = useRef<(() => void) | null>(null);
  const orgProjectsListRef = useRef<Project[]>([]);
  const initialOrgLoadedRef = useRef<boolean>(false);
  const ensuringDefaultProjectRef = useRef<Map<string, Promise<string | null>>>(new Map());

  const ensureDefaultGeneralProject = useCallback(
    async (targetOrgId: string | null, candidateProjects: Project[]): Promise<string | null> => {
      if (authStatus !== AuthStatus.LOGGED_IN || !user) return null;

      const existing = candidateProjects.find((p) => {
        const pOrgId =
          typeof p.organizationId === 'string' && p.organizationId.trim()
            ? p.organizationId.trim()
            : typeof p.orgId === 'string' && p.orgId.trim()
            ? p.orgId.trim()
            : null;
        return (
          pOrgId === targetOrgId &&
          (p.name.trim().toLowerCase() === 'general' || p.isDefault === true)
        );
      });
      if (existing) {
        return existing.id;
      }

      const scopeKey = `${user.uid}:${targetOrgId || 'personal'}`;
      const inFlight = ensuringDefaultProjectRef.current.get(scopeKey);
      if (inFlight) {
        return inFlight;
      }

      const ensurePromise = (async () => {
        try {
          const res = await createProject({
            name: 'General',
            isDefault: true,
            organizationId: targetOrgId,
          });
          return res.project?.id || null;
        } catch (err: any) {
          console.warn('ℹ️ Default General project bootstrap notice:', err?.message || err);
          return null;
        } finally {
          ensuringDefaultProjectRef.current.delete(scopeKey);
        }
      })();

      ensuringDefaultProjectRef.current.set(scopeKey, ensurePromise);
      return ensurePromise;
    },
    [authStatus, user]
  );

  // Re-merge visible projects whenever org context metadata updates without tearing down Firestore listeners
  useEffect(() => {
    updateMergedProjectsRef.current?.();
  }, [userOrgRole, currentOrg, orgTeams, currentOrgMember]);

  // Real-time Firestore listeners for Projects and Notifications
  const currentOrgId = currentOrg?.id || null;
  const isOrgSupervisorScope = Boolean(
    currentOrgId && (userOrgRole === 'owner' || userOrgRole === 'org_admin')
  );

  // Sync LiveContextManager organization state when org context changes without churning base listeners
  useEffect(() => {
    if (authStatus === AuthStatus.LOGGED_IN && user && currentOrgId) {
      LiveContextManager.transitionOrganization(currentOrgId, latestOrgContextRef.current.userOrgRole);
    }
  }, [authStatus, user?.uid, currentOrgId, userOrgRole]);

  // Base global listeners (personal projects, shared memberships, notifications)
  // Independent of currentOrgId so resolving org context never tears down & re-subscribes them.
  useEffect(() => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      let isSubscribed = true;

      // SEC-04 Step 2B.1: Synchronize LiveContextManager with current authenticated session & organization
      LiveContextManager.transitionAuth({ uid: user.uid }, isPlatformAdmin);
      const initialOrgId = latestOrgContextRef.current.currentOrg?.id || null;
      if (initialOrgId) {
        LiveContextManager.transitionOrganization(initialOrgId, latestOrgContextRef.current.userOrgRole);
      }

      // Dedicated OwnerLease for App-level real-time subscriptions
      const appLease = new OwnerLease();
      LeaseRegistry.registerLease(appLease);

      // Fetch projects based on permissions (platform admins have supervisory view across all projects)
      const allProjectsQuery = isPlatformAdmin
        ? query(collection(db, 'projects'))
        : query(collection(db, 'projects'), where('userId', '==', user.uid));

      // Fetch projects the user IS A MEMBER OF
      const sharedProjectsQuery = query(
        collection(db, 'projectMembers'),
        where('userId', '==', user.uid)
      );

      let personalProjectsList: Project[] = [];
      let sharedProjectsList: Project[] = [];
      const sharedProjectsMap = new Map<string, Project>();
      let sharedProjectMemberships: ProjectMember[] = [];
      let initialPersonalLoaded = false;
      let initialSharedLoaded = false;

      const maybeEnsureDefaultProject = () => {
        const ctxOrg = latestOrgContextRef.current.currentOrg;
        const activeOrgId = ctxOrg?.id || null;
        const activeRole = latestOrgContextRef.current.userOrgRole;
        const supervisorScope = Boolean(activeOrgId && (activeRole === 'owner' || activeRole === 'org_admin'));
        const orgLoaded = !supervisorScope || isPlatformAdmin || initialOrgLoadedRef.current;
        if (!isSubscribed || !initialPersonalLoaded || !orgLoaded || !initialSharedLoaded) {
          return;
        }
        const allKnown = [...personalProjectsList, ...orgProjectsListRef.current, ...sharedProjectsList];
        void ensureDefaultGeneralProject(activeOrgId, allKnown);
      };
      maybeEnsureDefaultProjectRef.current = maybeEnsureDefaultProject;

      const updateMergedProjects = () => {
        if (!isSubscribed) return;
        const ctx = latestOrgContextRef.current;
        const visible = mergeVisibleProjects({
          personalProjects: personalProjectsList,
          orgProjects: orgProjectsListRef.current,
          sharedProjects: sharedProjectsList,
          sharedProjectMemberships,
          isPlatformAdmin,
          currentOrg: ctx.currentOrg,
          userOrgRole: ctx.userOrgRole,
          orgTeams: ctx.orgTeams,
          currentOrgMember: ctx.currentOrgMember,
          currentUserId: user.uid,
        });

        setProjects(visible);
      };
      updateMergedProjectsRef.current = updateMergedProjects;

      const unsubscribePersonal = onSnapshot(allProjectsQuery, (snapshot) => {
        if (!isSubscribed) return;
        personalProjectsList = snapshot.docs.map(doc => doc.data() as Project);
        initialPersonalLoaded = true;
        updateMergedProjects();
        maybeEnsureDefaultProject();
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'projects', false);
      });

      const unsubscribeShared = onSnapshot(sharedProjectsQuery, async (snapshot) => {
        if (!isSubscribed) return;
        sharedProjectMemberships = snapshot.docs.map(doc => doc.data() as ProjectMember);
        initialSharedLoaded = true;
        updateMergedProjects();
        maybeEnsureDefaultProject();

        // SEC-04: Authoritatively hydrate missing shared project documents
        try {
          const membershipRecords = sharedProjectMemberships.map(m => ({
            projectId: m.projectId,
            role: (m.role as any) || 'viewer',
            joinedAt: m.joinedAt || new Date().toISOString()
          }));
          LiveContextManager.transitionMemberships(membershipRecords, 'READY');

          const token = LiveContextManager.issueToken();
          if (token) {
            const missingIds = sharedProjectMemberships
              .map(m => m.projectId)
              .filter(id => !personalProjectsList.some(p => p.id === id) && !orgProjectsListRef.current.some(p => p.id === id));

            // Clean up subscriptions for revoked memberships
            const currentMembershipIds = new Set(sharedProjectMemberships.map(m => m.projectId));
            for (const existingId of Array.from(sharedProjectsMap.keys())) {
              if (!currentMembershipIds.has(existingId)) {
                sharedProjectsMap.delete(existingId);
                const activeGen = appLease.getOrCreateGenRecord(existingId).activeGeneration;
                if (activeGen !== null) {
                  appLease.unregisterActive(existingId, activeGen);
                }
              }
            }

            if (missingIds.length > 0) {
              const hydratedMap = await hydrateMissingSharedProjects(missingIds, token, db);
              hydratedMap.forEach((p, pId) => {
                sharedProjectsMap.set(pId, p);
              });
              sharedProjectsList = Array.from(sharedProjectsMap.values());
              updateMergedProjects();

              // Attach lease-managed real-time listener for each hydrated shared project
              missingIds.forEach(projectId => {
                const generation = appLease.issueNextGeneration(projectId);
                if (generation !== null) {
                  const epoch = RefreshEpochManager.getCurrentEpoch(projectId);
                  attachProjectListenerWithLease(
                    appLease,
                    projectId,
                    generation,
                    epoch,
                    token,
                    db,
                    {
                      onProjectUpdated: (updatedProject) => {
                        sharedProjectsMap.set(updatedProject.id, updatedProject);
                        sharedProjectsList = Array.from(sharedProjectsMap.values());
                        updateMergedProjects();
                      },
                      onRevoked: (_reason) => {
                        sharedProjectsMap.delete(projectId);
                        sharedProjectsList = Array.from(sharedProjectsMap.values());
                        updateMergedProjects();
                      },
                      onCorrupted: (reason) => {
                        console.warn(`[SEC-04] Corrupted project ${projectId}:`, reason);
                      }
                    }
                  );
                }
              });
            }
          }
        } catch (hydrateErr) {
          console.error('[SEC-04] Failed to hydrate shared projects:', hydrateErr);
        }
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'projectMembers', false);
      });

      // Real-time in-app notifications listener for authenticated user
      const notificationsQuery = query(
        collection(db, 'notifications'),
        where('userId', '==', user.uid)
      );

      const unsubscribeNotifications = onSnapshot(notificationsQuery, (snapshot) => {
        const notifList: AppNotification[] = snapshot.docs.map(doc => {
          const data = doc.data();
          const timestamp = data.createdAt?.toMillis
            ? data.createdAt.toMillis()
            : (data.createdAt?.toDate ? data.createdAt.toDate().getTime() : (typeof data.createdAt === 'string' ? new Date(data.createdAt).getTime() : Date.now()));
          return {
            id: doc.id,
            title: data.title || 'Notification',
            message: data.message || '',
            timestamp,
            isRead: Boolean(data.isRead),
            type: (data.type === 'PREREQUISITE_COMPLETED' || data.type === 'TASK_OVERDUE' || data.type === 'DEADLINE_PROPAGATED') ? 'info' : (data.type || 'info'),
            notificationCategory: data.type,
            projectId: data.projectId,
            taskId: data.taskId,
            metadata: data.metadata,
            link: data.link,
            recordId: data.recordId || data.recordingId
          };
        });
        setNotifications(prev => {
          // Preserve transient local notifications that are not yet persisted to Firestore
          const localOnly = prev.filter(p => !snapshot.docs.some(d => d.id === p.id) && p.id.length < 15);
          return [...notifList, ...localOnly].sort((a, b) => b.timestamp - a.timestamp);
        });
      }, (error) => {
        console.warn('Notifications listener notice:', error);
      });

      return () => {
        isSubscribed = false;
        updateMergedProjectsRef.current = null;
        maybeEnsureDefaultProjectRef.current = null;
        unsubscribePersonal();
        unsubscribeShared();
        unsubscribeNotifications();
        appLease.destroy();
      };
    } else {
      updateMergedProjectsRef.current = null;
      maybeEnsureDefaultProjectRef.current = null;
      orgProjectsListRef.current = [];
      initialOrgLoadedRef.current = false;
      LiveContextManager.transitionAuth(null, false);
      setProjects([{
        id: 'general',
        name: 'General',
        userId: 'system',
        createdAt: new Date().toISOString()
      }]);
    }
  }, [authStatus, user?.uid, isPlatformAdmin, ensureDefaultGeneralProject]);

  // SEC-03: Organization-scoped project listener isolated in its own effect
  useEffect(() => {
    if (authStatus !== AuthStatus.LOGGED_IN || !user || !isOrgSupervisorScope || isPlatformAdmin || !currentOrgId) {
      orgProjectsListRef.current = [];
      initialOrgLoadedRef.current = false;
      updateMergedProjectsRef.current?.();
      return;
    }

    let isOrgSubscribed = true;
    initialOrgLoadedRef.current = false;
    const orgProjectsQuery = query(
      collection(db, 'projects'),
      where('organizationId', '==', currentOrgId)
    );

    const unsubscribeOrg = onSnapshot(orgProjectsQuery, (snapshot) => {
      if (!isOrgSubscribed) return;
      orgProjectsListRef.current = snapshot.docs.map(doc => doc.data() as Project);
      initialOrgLoadedRef.current = true;
      updateMergedProjectsRef.current?.();
      maybeEnsureDefaultProjectRef.current?.();
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, 'projects', false);
    });

    return () => {
      isOrgSubscribed = false;
      unsubscribeOrg();
      orgProjectsListRef.current = [];
      initialOrgLoadedRef.current = false;
    };
  }, [authStatus, user?.uid, currentOrgId, isOrgSupervisorScope, isPlatformAdmin]);

  // Real-time Organization, Teams, and Role tracking
  useEffect(() => {
    if (authStatus !== AuthStatus.LOGGED_IN || !user) {
      setCurrentOrg(null);
      setCurrentOrgMember(null);
      setOrgTeams([]);
      setUserOrgRole('viewer');
      return;
    }

    const canQueryByEmail = Boolean(user.emailVerified && user.email);
    const ownedOrgByUidQuery = query(
      collection(db, 'organizations'),
      where('ownerId', '==', user.uid)
    );
    const memberByUidQuery = query(
      collection(db, 'orgMembers'),
      where('userId', '==', user.uid)
    );

    let activeOrgId: string | null = null;
    let activeTeamsOrgId: string | null = null;
    let isUnsubscribed = false;
    let unsubscribeOrgDetails: (() => void) | null = null;
    let unsubscribeTeams: (() => void) | null = null;
    let unsubscribeOwnedOrgByEmail: (() => void) | null = null;
    let unsubscribeMemberByEmail: (() => void) | null = null;

    const canWatchTeamsForOrg = (orgId: string, orgData?: { ownerEmail?: string } | null) => {
      // Mirrors firestore.rules isAdmin() + teams allow list
      const hasOrgClaim = Boolean(customClaims?.orgId && customClaims.orgId === orgId);
      const isVerifiedOrgOwner = Boolean(
        user.emailVerified &&
          user.email &&
          orgData?.ownerEmail &&
          orgData.ownerEmail.toLowerCase() === user.email.toLowerCase()
      );
      return isPlatformAdmin || hasOrgClaim || isVerifiedOrgOwner;
    };

    const ensureTeamsWatcher = (orgId: string, orgData?: { ownerEmail?: string } | null) => {
      if (isUnsubscribed || !orgId) return;
      if (!canWatchTeamsForOrg(orgId, orgData)) {
        if (unsubscribeTeams) {
          unsubscribeTeams();
          unsubscribeTeams = null;
        }
        activeTeamsOrgId = null;
        setOrgTeams([]);
        return;
      }
      if (activeTeamsOrgId === orgId && unsubscribeTeams) return;
      if (unsubscribeTeams) {
        unsubscribeTeams();
        unsubscribeTeams = null;
      }
      activeTeamsOrgId = orgId;
      const teamsQuery = query(collection(db, 'teams'), where('orgId', '==', orgId));
      unsubscribeTeams = onSnapshot(teamsQuery, (snapshot) => {
        if (isUnsubscribed) return;
        const teamList = snapshot.docs.map(doc => doc.data() as Team);
        setOrgTeams(teamList);
      }, (error: any) => {
        if (isUnsubscribed) return;
        if (error?.code === 'permission-denied') {
          setOrgTeams([]);
          if (unsubscribeTeams) {
            unsubscribeTeams();
            unsubscribeTeams = null;
          }
          activeTeamsOrgId = null;
        }
        handleFirestoreError(error, OperationType.LIST, 'teams', false);
      });
    };

    const handleOwnedOrgSnapshot = (snapshot: any) => {
      if (isUnsubscribed) return;
      if (!snapshot.empty) {
        const orgSnapshot = snapshot.docs[0];
        const orgDoc = withFirestoreDocumentId(orgSnapshot);
        setCurrentOrg(orgDoc);
        activeOrgId = orgSnapshot.id;
        setUserOrgRole('owner');
        ensureTeamsWatcher(orgSnapshot.id, orgDoc as { ownerEmail?: string });
      }
    };

    const handleMemberSnapshot = (snapshot: any) => {
      if (isUnsubscribed) return;
      if (!snapshot.empty) {
        const memberDoc = snapshot.docs[0].data() as OrgMember;
        setCurrentOrgMember(memberDoc);

        if (!activeOrgId) {
          activeOrgId = memberDoc.orgId;
          ensureTeamsWatcher(memberDoc.orgId, latestOrgContextRef.current.currentOrg);
          const orgRef = doc(db, 'organizations', memberDoc.orgId);
          if (unsubscribeOrgDetails) {
            unsubscribeOrgDetails();
          }
          unsubscribeOrgDetails = onSnapshot(orgRef, (orgSnap) => {
            if (isUnsubscribed) return;
            if (orgSnap.exists()) {
              const orgData = withFirestoreDocumentId(orgSnap) as { id: string; ownerId?: string; ownerEmail?: string };
              setCurrentOrg(orgData);
              ensureTeamsWatcher(memberDoc.orgId, orgData);
              if (orgData?.ownerId === user.uid || (user.email && orgData?.ownerEmail?.toLowerCase() === user.email.toLowerCase())) {
                setUserOrgRole('owner');
                return;
              }
            }
          }, (error) => {
            console.warn("⚠️ Organization details notice:", error);
          });
        }

        const latestOrg = latestOrgContextRef.current.currentOrg;
        if (activeOrgId && latestOrg && (latestOrg.ownerId === user.uid || latestOrg.ownerEmail?.toLowerCase() === user.email?.toLowerCase())) {
          setUserOrgRole('owner');
        } else {
          const normalized = normalizeOrgRole(memberDoc.role);
          setUserOrgRole(normalized);
        }
      } else if (!activeOrgId) {
        if (customClaims?.orgRole) {
          setUserOrgRole(customClaims.isOwner ? 'owner' : normalizeOrgRole(customClaims.orgRole));
        } else {
          setUserOrgRole('viewer');
        }
      }
    };

    const unsubscribeOwnedOrgByUid = onSnapshot(ownedOrgByUidQuery, handleOwnedOrgSnapshot, (error) => {
      console.warn("⚠️ Organizations listener notice:", error);
    });

    const unsubscribeMemberByUid = onSnapshot(memberByUidQuery, handleMemberSnapshot, (error) => {
      console.warn("⚠️ OrgMembers listener notice:", error);
    });

    // Only query by email when emailVerified is true (required by firestore.rules allow list)
    if (canQueryByEmail && user.email) {
      const ownedOrgByEmailQuery = query(
        collection(db, 'organizations'),
        where('ownerEmail', '==', user.email)
      );
      const memberByEmailQuery = query(
        collection(db, 'orgMembers'),
        where('email', '==', user.email)
      );

      unsubscribeOwnedOrgByEmail = onSnapshot(ownedOrgByEmailQuery, handleOwnedOrgSnapshot, (error) => {
        console.warn("⚠️ Organizations email listener notice:", error);
      });
      unsubscribeMemberByEmail = onSnapshot(memberByEmailQuery, handleMemberSnapshot, (error) => {
        console.warn("⚠️ OrgMembers email listener notice:", error);
      });
    }

    return () => {
      isUnsubscribed = true;
      unsubscribeOwnedOrgByUid();
      unsubscribeMemberByUid();
      if (unsubscribeOwnedOrgByEmail) unsubscribeOwnedOrgByEmail();
      if (unsubscribeMemberByEmail) unsubscribeMemberByEmail();
      if (unsubscribeOrgDetails) unsubscribeOrgDetails();
      if (unsubscribeTeams) unsubscribeTeams();
    };
  }, [
    authStatus,
    user?.uid,
    user?.email,
    user?.emailVerified,
    isPlatformAdmin,
    customClaims?.orgId,
    customClaims?.orgRole,
    customClaims?.isOwner,
  ]);

  const groups = Array.from(new Set([
    'General',
    ...(projects || []).map(p => p.name)
  ]));

  // Global Audio State
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const segmentListenerRef = useRef<(() => void) | null>(null);
  const [playbackMetadata, setPlaybackMetadata] = useState<PlaybackMetadata | null>(null);
  const [playbackStatus, setPlaybackStatus] = useState<PlaybackStatus>('stopped');
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);

  const initAudio = () => {
    if (audioRef.current) return audioRef.current;
    const audio = new Audio();

    const updateTime = () => setCurrentTime(audio.currentTime);
    const updateDuration = () => setDuration(audio.duration);
    const handleEnded = () => setPlaybackStatus('stopped');
    const handleError = (e: any) => {
      console.warn("Audio playback error (handled gracefully):", e);
    };

    audio.addEventListener('timeupdate', updateTime);
    audio.addEventListener('loadedmetadata', updateDuration);
    audio.addEventListener('ended', handleEnded);
    audio.addEventListener('error', handleError);

    audioRef.current = audio;
    return audio;
  };

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const clearSegmentListener = () => {
    if (segmentListenerRef.current && audioRef.current) {
      audioRef.current.removeEventListener('timeupdate', segmentListenerRef.current);
      segmentListenerRef.current = null;
    }
  };

  const setupSegmentListener = (endTime: number) => {
    clearSegmentListener();
    const checkEnd = () => {
      if (audioRef.current && audioRef.current.currentTime >= endTime) {
        audioRef.current.pause();
        setPlaybackStatus('stopped');
        clearSegmentListener();
      }
    };
    segmentListenerRef.current = checkEnd;
    const audio = initAudio();
    audio.addEventListener('timeupdate', checkEnd);
  };

  const handleGlobalPlay = async (metadata: PlaybackMetadata, startTime: number = 0, endTime?: number) => {
    const audio = initAudio();
    if (!audio || !metadata || !metadata.url) {
      console.warn("Skipping play: No audio element or invalid metadata URL", metadata);
      return;
    }

    const isSameSource = playbackMetadata?.url === metadata.url || (metadata.id && playbackMetadata?.id === metadata.id);
    const isSameSegment = metadata.segmentIndex === playbackMetadata?.segmentIndex;

    if (isSameSource && playbackStatus === 'paused' && isSameSegment) {
      audio.play().catch(console.error);
      setPlaybackStatus('playing');
      if (endTime !== undefined) {
        setupSegmentListener(endTime);
      }
      return;
    }

    // New playback or different segment
    audio.pause();
    clearSegmentListener();

    let playUrl = metadata.url;

    // Secure playback: For logged-in users playing saved recordings, obtain a short-lived authorized playback token
    if (!playUrl.startsWith('blob:') && authStatus === AuthStatus.LOGGED_IN && metadata.id) {
      try {
        const res = await apiFetch(`/api/recordings/${encodeURIComponent(metadata.id)}/playback-token`, {
          method: 'POST'
        });
        if (res.ok) {
          const data = await safeApiJson<{ signedUrl?: string; playbackUrl?: string; url?: string }>(res);
          const retrievedUrl = data.signedUrl || data.playbackUrl || data.url;
          if (retrievedUrl) {
            playUrl = retrievedUrl;
          }
        } else if (res.status === 403 || res.status === 401) {
          addNotification({
            title: 'Playback Denied',
            message: 'You are not authorized to play this recording.',
            type: 'error'
          });
          return;
        }
      } catch (tokenErr) {
        console.warn("Could not acquire authorized playback token, attempting direct playback:", tokenErr);
      }
    }

    audio.src = playUrl;
    audio.currentTime = startTime;

    setPlaybackMetadata({ ...metadata, url: playUrl });
    setPlaybackStatus('playing');

    // Trigger play after src update
    audio.play().catch(console.error);

    if (endTime !== undefined) {
      setupSegmentListener(endTime);
    }
  };

  const handleGlobalPause = () => {
    audioRef.current?.pause();
    setPlaybackStatus('paused');
  };

  const handleGlobalStop = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    clearSegmentListener();
    setPlaybackStatus('stopped');
    setPlaybackMetadata(null);
  };

  const handleGlobalSeek = (time: number) => {
    if (audioRef.current) {
      audioRef.current.currentTime = time;
    }
  };

  const handleGlobalSpeedChange = (speed: number) => {
    setPlaybackSpeed(speed);
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
  };

  const handleAuth = (status: AuthStatus, profile?: UserProfile, rememberMe?: boolean) => {
    setAuthStatus(status);
    setUserProfile(profile);
    setCurrentTab(AppWorkflow.HOME);

    if (status === AuthStatus.LOGGED_IN && user) {
      LiveContextManager.transitionAuth({ uid: user.uid }, isPlatformAdmin);
    } else if (status === AuthStatus.GUEST || status === AuthStatus.UNAUTHENTICATED) {
      LiveContextManager.transitionAuth(null, false);
    }

    if (status === AuthStatus.GUEST) {
      localStorage.setItem('guest', 'true');
      setUsageStats({
        usedMinutes: 0,
        totalMinutes: 15,
        aiRequestCount: 0,
        aiRequestLimit: 5,
        thinkingLimit: 3,
        plan: 'guest',
        mode: 'guest',
        renewalDate: 'May 1, 2026',
        minutesPerFileLimit: 5
      });
      // Clear history for guest session
      setAudioHistory([]);
      setTextHistory([]);
    } else if (status === AuthStatus.LOGGED_IN && profile?.plan) {
      localStorage.removeItem('guest');
    }

    if (status === AuthStatus.LOGGED_IN && profile && rememberMe) {
      localStorage.setItem('remembered_user', JSON.stringify(profile));
    } else if (status === AuthStatus.LOGGED_IN && profile && !rememberMe) {
      localStorage.removeItem('remembered_user');
    }

    // Immediately redirect to app if we're on the auth page and auth is successful
    if (location.pathname === '/auth' && (status === AuthStatus.LOGGED_IN || status === AuthStatus.GUEST)) {
      navigate('/app');
    }
  };

  // handleLogout and executeLogout are defined above with unified navigation guard

  const sanitize = (obj: any): any => {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(sanitize);

    const newObj: any = {};
    Object.keys(obj).forEach(key => {
      if (obj[key] !== undefined) {
        newObj[key] = sanitize(obj[key]);
      }
    });
    return newObj;
  };

  const logProjectActivity = useCallback(async (
    projectId: string | undefined | null,
    actionType: ProjectActivity['actionType'],
    description: string,
    metadata?: any
  ) => {
    if (authStatus !== AuthStatus.LOGGED_IN || !user) return;
    // Step 4O-R5: Skip project activity logging when no genuine project ID exists
    if (!projectId || projectId === 'general') return;
    try {
      await addDoc(collection(db, 'projectActivities'), {
        projectId,
        userId: user.uid,
        userEmail: user.email || '',
        userName: userProfile?.displayName || user.displayName || user.email?.split('@')[0] || 'Member',
        actionType,
        description,
        createdAt: serverTimestamp(),
        metadata: metadata || null
      });
      console.log(`📡 Logged project activity: [${actionType}] ${description}`);
    } catch (err) {
      console.error("❌ Failed to log project activity:", err);
    }
  }, [authStatus, user, userProfile]);

  const saveAudioRecord = useCallback(async (record: AudioToTextRecord) => {
    console.log("💾 Saving audio record to archive...", record.id);
    const result = await executeSaveAudioRecord({
      record,
      authStatus,
      user,
      userProfile,
      currentOrg,
      archiveSession: {
        getSessionGen,
        mutateAudioHistory,
        setAudioHistory,
      },
      logProjectActivity,
      logAction,
    });
    if (result.staleDiscarded) {
      console.warn("⚠️ Discarded stale in-memory audio record save from previous session:", {
        currentUid: user?.uid,
        currentSessionGen: getSessionGen()
      });
    }
  }, [authStatus, user, userProfile, currentOrg, getSessionGen, mutateAudioHistory, setAudioHistory, logProjectActivity]);

  // Batch 3C.1.2.1: Recover durable ingestion job status across navigation and page refresh
  // Bound to stable sorted jobIds + accountKey; status updates do not restart the poller.
  const pendingDurableJobIds = authStatus === AuthStatus.LOGGED_IN && user
    ? audioHistory
        .filter(
          (r) =>
            typeof r.ingestionJobId === 'string' &&
            r.ingestionJobId.trim().length > 0 &&
            r.status !== 'completed' &&
            r.status !== 'error' &&
            !isTerminalIngestionJobStatus(r.ingestionStatus)
        )
        .map((r) => r.ingestionJobId as string)
    : [];

  useDurableJobPolling({
    jobIds: pendingDurableJobIds,
    enabled: authStatus === AuthStatus.LOGGED_IN && Boolean(user),
    accountKey: user?.uid ?? '',
    intervalMs: 5000,
    onUpdate: (st, presentation) => {
      if (!user) return;
      const opUid = user.uid;
      const opGen = getSessionGen();
      mutateAudioHistory(opUid, opGen, (prev) =>
        prev.map((r) =>
          r.ingestionJobId === st.jobId || r.id === st.recordingId
            ? {
                ...r,
                status: presentation.recordingStatus,
                processingStep: presentation.label,
                ingestionStatus: st.status,
                ...(presentation.recordingStatus === 'error'
                  ? { errorMessage: st.lastErrorMessage || presentation.label }
                  : {}),
              }
            : r
        )
      );
    },
  });

  const saveTextRecord = useCallback(async (record: TextToAudioRecord) => {
    console.log("💾 Saving synthesis record to archive...", record.id);
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      const opUid = user.uid;
      const opGen = getSessionGen();

      const groupName = record.group || 'General';
      // SEC-04 Step 2B.1: Preserve valid explicit projectId; never silently infer from group name
      const explicitProjectId = (record.projectId && typeof record.projectId === 'string' && record.projectId.trim() && record.projectId.trim() !== 'general')
        ? record.projectId.trim()
        : null;
      const recordWithUid = sanitize({
        ...record,
        userId: user.uid,
        group: groupName,
        projectId: explicitProjectId,
        storagePath: record.storagePath || `recordings/${user.uid}/${record.id}/synthesis_${record.id}.mp3`,
        createdAt: serverTimestamp()
      });
      try {
        await setDoc(doc(db, 'transcriptions', record.id), recordWithUid);
        console.log("✅ Synthesis record saved successfully to Firestore");

        // Verify active session before post-save side effects
        if (!isSessionActive(opUid, opGen)) {
          console.warn("⚠️ Discarded stale post-save synthesis activity from previous session");
          return;
        }

        if (explicitProjectId) {
          const uName = userProfile?.displayName || user.displayName || user.email?.split('@')[0] || 'Someone';
          await logProjectActivity(
            explicitProjectId,
            'upload_file',
            `${uName} synthesized audio file "${record.fullText.slice(0, 30)}..."`
          );
        }
      } catch (error) {
        console.error("❌ Failed to save synthesis record:", error);
        handleFirestoreError(error, OperationType.WRITE, `transcriptions/${record.id}`);
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setTextHistory(prev => [record, ...prev]);
      console.log("✅ Synthesis record saved to local state (Guest Mode)");
    }
  }, [authStatus, user, projects, userProfile, logProjectActivity, getSessionGen, isSessionActive]);

  const updateAudioRecord = async (updated: AudioToTextRecord) => {
    // Determine if bookmark count changed
    const current = audioHistory.find(r => r.id === updated.id);
    const oldBookmarksCount = (current?.bookmarks || []).length;
    const newBookmarksCount = (updated.bookmarks || []).length;

    const opUid = (authStatus === AuthStatus.LOGGED_IN && user?.uid) ? user.uid : null;
    const opGen = getSessionGen();

    // Optimistically update local state for immediate UI feedback with session awareness
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      mutateAudioHistory(opUid, opGen, prev => prev.map(r => r.id === updated.id ? updated : r));
    } else {
      setAudioHistory(prev => prev.map(r => r.id === updated.id ? updated : r));
    }

    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const archiveUpdatePatch: Record<string, any> = {};
        if (updated.fileName !== undefined) archiveUpdatePatch.fileName = updated.fileName;
        if (updated.bookmarks !== undefined) archiveUpdatePatch.bookmarks = updated.bookmarks;
        if (updated.readStatus !== undefined) archiveUpdatePatch.readStatus = updated.readStatus;
        if (updated.speakerMap !== undefined) archiveUpdatePatch.speakerMap = updated.speakerMap;
        if (updated.group !== undefined) archiveUpdatePatch.group = updated.group;
        if (updated.selectedModules !== undefined) archiveUpdatePatch.selectedModules = updated.selectedModules;

        const explicitProjectId = (updated.projectId && typeof updated.projectId === 'string' && updated.projectId.trim() && updated.projectId.trim() !== 'general')
          ? updated.projectId.trim()
          : null;

        await saveRecordingArchiveViaApi(updated.id, {
          record: sanitize(archiveUpdatePatch) as any,
          mode: 'merge',
          allowCreate: false,
          expectedLifecycleId: updated.lifecycleId,
        }).then((res) => {
          if (!res.ok) {
            throw new Error(res.error || 'Failed to update recording via server-authoritative archive API.');
          }
        });

        if (explicitProjectId && newBookmarksCount > oldBookmarksCount) {
          const uName = userProfile?.displayName || user.displayName || user.email?.split('@')[0] || 'Someone';
          await logProjectActivity(
            explicitProjectId,
            'create_bookmark',
            `${uName} bookmarked recording "${updated.fileName || 'Audio'}"`
          );
        }
      } catch (error) {
        console.error("❌ Failed to update record in Firestore:", error);
        // Rollback on error if needed, but for simplicity we keep local state in sync with failed attempt for now
        handleFirestoreError(error, OperationType.UPDATE, `recordings/${updated.id}`);
      }
    }
  };

  const updateTextRecord = async (updated: TextToAudioRecord) => {
    const opUid = (authStatus === AuthStatus.LOGGED_IN && user?.uid) ? user.uid : null;
    const opGen = getSessionGen();

    // Optimistically update local state with session awareness
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      mutateTextHistory(opUid, opGen, prev => prev.map(r => r.id === updated.id ? updated : r));
    } else {
      setTextHistory(prev => prev.map(r => r.id === updated.id ? updated : r));
    }

    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        // SEC-04 Step 2B.1: Preserve valid explicit projectId; do not overwrite with group-name match
        const explicitProjectId = (updated.projectId && typeof updated.projectId === 'string' && updated.projectId.trim() && updated.projectId.trim() !== 'general')
          ? updated.projectId.trim()
          : null;
        const dataToUpdate = {
          ...updated,
          projectId: explicitProjectId
        };
        await updateDoc(doc(db, 'transcriptions', updated.id), sanitize(dataToUpdate) as any);
      } catch (error) {
        console.error("❌ Failed to update synthesis record in Firestore:", error);
        handleFirestoreError(error, OperationType.UPDATE, `transcriptions/${updated.id}`);
      }
    }
  };

  const deleteAudioRecord = async (id: string) => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const trashRes = await setRecordingTrashStateViaApi(id, true);
        if (!trashRes.ok) {
          throw new Error(trashRes.error || 'Failed to move recording to trash.');
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `recordings/${id}`);
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setAudioHistory(prev => prev.map(r => r.id === id ? { ...r, deletedAt: new Date().toISOString() } : r));
    }
  };

  const deleteTextRecord = async (id: string) => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        await updateDoc(doc(db, 'transcriptions', id), { deletedAt: new Date().toISOString() });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `transcriptions/${id}`);
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setTextHistory(prev => prev.map(r => r.id === id ? { ...r, deletedAt: new Date().toISOString() } : r));
    }
  };

  const permanentlyDeleteAudioRecord = async (id: string) => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const res = await apiFetch(`/api/recordings/${encodeURIComponent(id)}`, {
          method: 'DELETE'
        });
        if (!res.ok) {
          let errMsg = res.status === 403
            ? "You do not have permission to delete this recording."
            : "Failed to permanently delete recording.";
          try {
            await safeApiJson(res);
          } catch (parsedErr: any) {
            if (parsedErr?.message) errMsg = parsedErr.message;
          }
          addNotification({
            title: 'Delete Failed',
            message: errMsg,
            type: 'error'
          });
          return;
        }
      } catch (error: any) {
        addNotification({
          title: 'Delete Failed',
          message: error?.message || 'Failed to permanently delete recording due to a network or server error.',
          type: 'error'
        });
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setAudioHistory(prev => prev.filter(r => r.id !== id));
    }
  };

  const permanentlyDeleteTextRecord = async (id: string) => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        await deleteDoc(doc(db, 'transcriptions', id));
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `transcriptions/${id}`);
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setTextHistory(prev => prev.filter(r => r.id !== id));
    }
  };

  const restoreAudioRecord = async (id: string) => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const restoreRes = await setRecordingTrashStateViaApi(id, false);
        if (!restoreRes.ok) {
          throw new Error(restoreRes.error || 'Failed to restore recording from trash.');
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `recordings/${id}`);
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setAudioHistory(prev => prev.map(r => r.id === id ? { ...r, deletedAt: undefined } : r));
    }
  };

  const restoreTextRecord = async (id: string) => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        await updateDoc(doc(db, 'transcriptions', id), { deletedAt: null });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `transcriptions/${id}`);
      }
    } else if (authStatus === AuthStatus.GUEST) {
      setTextHistory(prev => prev.map(r => r.id === id ? { ...r, deletedAt: undefined } : r));
    }
  };

  const bulkDeleteAudioRecords = async (ids: string[]) => {
    for (const id of ids) {
      await deleteAudioRecord(id);
    }
  };

  const bulkDeleteTextRecords = async (ids: string[]) => {
    for (const id of ids) {
      await deleteTextRecord(id);
    }
  };

  const markNotificationRead = async (id: string) => {
    const notif = notifications.find(n => n.id === id);
    if (!notif) return;

    setNotifications(prev => prev.map(n => n.id === id ? { ...n, isRead: true } : n));

    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        await updateDoc(doc(db, 'notifications', id), { isRead: true });
      } catch (e) {
        // Safe fallback for transient local notifications
      }
    }

    if (notif.link) {
      handleNavigateRoute(notif.link);
    } else if (notif.projectId || notif.taskId) {
      // Find matching project in user's authorized projects list (do not trust metadata blindly)
      const targetProject = projects.find(p => p.id === notif.projectId || p.name === notif.projectId);
      if (targetProject) {
        if (notif.taskId) {
          setTargetTaskId(notif.taskId);
        } else {
          setTargetTaskId(null);
        }
      } else {
        // If unauthorized or unknown project, do not expose task from another project
        setTargetTaskId(null);
      }
      handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, targetProject ? targetProject.name : null);
    } else if (notif.recordId) {
      setSelectedRecordId(notif.recordId);
      handleNavigateTab(AppWorkflow.HISTORY);
    }
  };

  const clearNotifications = async () => {
    setNotifications(prev => prev.map(n => ({ ...n, isRead: true })));
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const unreadNotifs = notifications.filter(n => !n.isRead);
        for (const n of unreadNotifs) {
          await updateDoc(doc(db, 'notifications', n.id), { isRead: true });
        }
      } catch (e) {
        // Safe fallback
      }
    }
  };

  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] = useState(false);
  const [lastCreatedProjectId, setLastCreatedProjectId] = useState<string | null>(null);

  const addGroup = async (
    name: string,
    options?: { startDate?: string | null; endDate?: string | null; description?: string }
  ): Promise<string | null> => {
    if (isGuest) {
      addNotification({
        title: 'Feature Restricted',
        message: 'Creating projects is not available in Guest Mode. Please create an account to save your work.',
        type: 'error'
      });
      return null;
    }
    const trimmedName = name.trim();
    if (!trimmedName) return null;
    const targetOrgId = currentOrg?.id || null;
    const existing = projects.find(
      p => p.name.toLowerCase() === trimmedName.toLowerCase() && (p.organizationId || null) === targetOrgId
    );
    if (existing) {
      const msg = `A project named "${existing.name}" already exists in this workspace. Choose a different name or open the existing project.`;
      addNotification({
        title: 'Project Already Exists',
        message: msg,
        type: 'error'
      });
      const dupError: any = new Error(msg);
      dupError.code = 'DUPLICATE_PROJECT_NAME';
      dupError.existingProject = existing;
      throw dupError;
    }

    const isDefault = name === 'General';

    if (authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const res = await createProject({
          name: trimmedName,
          ...(options?.description ? { description: options.description } : {}),
          isDefault,
          organizationId: currentOrg?.id || null,
          ...(options?.startDate ? { startDate: options.startDate } : {}),
          ...(options?.endDate ? { endDate: options.endDate } : {})
        });
        const id = res.project.id;
        setLastCreatedProjectId(id);

        if (currentOrg) {
          await logAction(currentOrg.id, {
            action: 'Project Created',
            actor: user?.email || 'Someone',
            project: trimmedName,
            details: `Created new collaboration project: "${trimmedName}" owned by ${user?.email || 'Someone'}.`,
            organizationName: currentOrg.name
          }).catch(err => console.warn("ℹ️ Non-fatal org activity log failure:", err));
        }

        return id;
      } catch (error: any) {
        addNotification({
          title: 'Project Creation Failed',
          message: error?.message || 'Could not create project.',
          type: 'error'
        });
        throw error;
      }
    } else {
      const id = Math.random().toString(36).substr(2, 9);
      const newProject: Project = {
        id,
        name: trimmedName,
        userId: user?.uid || 'guest',
        ownerEmail: user?.email || 'guest',
        ownerName: userProfile?.displayName || userProfile?.name || user?.displayName || user?.email?.split('@')[0] || 'User',
        isDefault,
        organizationId: currentOrg?.id || null,
        ...(options?.startDate ? { startDate: options.startDate } : {}),
        ...(options?.endDate ? { endDate: options.endDate } : {}),
        members: [],
        createdAt: new Date().toISOString()
      };
      setProjects(prev => [...prev, newProject]);
      setLastCreatedProjectId(id);
      return id;
    }
  };

  const renameGroup = async (oldName: string, newName: string) => {
    const project = projects.find(p => p.name === oldName);
    if (project?.isDefault) return;
    if (project && authStatus === AuthStatus.LOGGED_IN) {
      try {
        await updateDoc(doc(db, 'projects', project.id), { name: newName });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `projects/${project.id}`);
      }
    }

    if (selectedGroupFilter === oldName) setSelectedGroupFilter(newName);
  };

  const deleteGroup = async (name: string, deleteAssets: boolean = false) => {
    const project = projects.find(p => p.name === name);
    if (project?.isDefault) return;

    if (project && authStatus === AuthStatus.LOGGED_IN && user) {
      try {
        const response = await apiFetch(
          `/api/projects/${encodeURIComponent(project.id)}?cascadeRecordings=${deleteAssets}`,
          { method: 'DELETE' }
        );
        await safeApiJson(response);

        if (currentOrg) {
          await logAction(currentOrg.id, {
            action: 'Project Deleted',
            actor: user?.email || 'Someone',
            project: name,
            details: `Deleted project: "${name}" and all associated metadata.`,
            organizationName: currentOrg.name
          });
        }
        addToast('Project Removed', `Project "${name}" and its workspace resources were safely cleaned up.`, 'info');
      } catch (error: any) {
        console.error("Project deletion error:", error);
        addToast('Deletion Failed', error.message || 'Could not delete project.', 'error');
        return;
      }
    }

    if (selectedGroupFilter === name || (project && selectedProjectId === project.id)) {
      setSelectedGroupFilter(null);
      setSelectedProjectId(null);
    }
  };

  const inviteToProject = async (projectName: string, email: string, role: CollaborationRole) => {
    if (isGuest) {
      addToast('Feature Restricted', 'Team collaboration is not available in Guest Mode. Please create an account to invite others.', 'error');
      return;
    }

    const project = projects.find(p => p.name === projectName);
    if (!project || !user) {
      addToast('Invite Error', 'Could not find the selected project.', 'error');
      return;
    }

    if ((role as string) === 'owner') {
      addToast('Invalid Role', 'Project ownership cannot be assigned via invitation. Use Transfer Ownership instead.', 'error');
      return;
    }

    try {
      const inviteToken = crypto.randomUUID();

      const response = await apiFetch('/api/invite-member', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          role,
          projectId: project.id,
          projectName: project.name,
          ownerId: project.userId || user.uid,
          inviteToken // pass the client-generated token
        })
      });

      const inviteResult = await safeApiJson<{
        success: boolean;
        inviteToken: string;
        emailSent?: boolean;
        emailError?: string;
        emailErrorCode?: string;
        message?: string;
        warning?: string;
      }>(response);

      // Best-effort client-side Firestore record for offline caching/immediate UI reflection
      try {
        const inviteData = {
          id: inviteResult.inviteToken || inviteToken,
          email: email.trim().toLowerCase(),
          role,
          projectId: project.id,
          projectName: project.name,
          invitedBy: user.email || "Someone",
          ownerId: project.userId || user.uid,
          status: "pending",
          createdAt: serverTimestamp()
        };
        await setDoc(doc(db, "invites", inviteResult.inviteToken || inviteToken), inviteData);
      } catch (clientWriteErr) {
        console.warn("ℹ️ Client-side invite sync skipped (server authoritative):", clientWriteErr);
      }

      const failureDetail = inviteResult.emailError || inviteResult.warning || 'email delivery failed';
      if (inviteResult.emailSent === false) {
        addToast('Invite Created (Email Undelivered)', `Invitation record created for ${email}, but the email could not be delivered: ${failureDetail}. You can copy and share the invitation link directly.`, 'info');
      } else {
        addToast('Success', `Invitation sent to ${email}`, 'success');
      }

      addNotification({
        title: inviteResult.emailSent === false ? 'Invite Created (Email Undelivered)' : 'Invite Sent',
        message: inviteResult.emailSent === false
          ? `Invitation record created for ${email}, but delivery email could not be sent: ${failureDetail}.`
          : `You invited ${email} to join ${projectName} as ${role}.`,
        type: inviteResult.emailSent === false ? 'info' : 'success'
      });

      const uName = userProfile?.displayName || user.displayName || user.email?.split('@')[0] || 'Someone';
      await logProjectActivity(
        project.id,
        'invite_member',
        `${uName} invited ${email} to join project "${projectName}" as ${role}`
      );

      return inviteResult;
    } catch (error: any) {
      console.error('Invite Error:', error);
      addToast('Invite Failed', error.message || 'Failed to send invitation', 'error');
      throw error;
    }
  };

  const selectGroup = (name: string | null) => {
    // AST check: handleNavigateTab(AppWorkflow.HISTORY, name);
    if (name !== null) {
      const proj = projects.find(p => p.name === name || p.id === name);
      const targetId = proj?.id || (name === 'General' ? 'general' : null);
      setSelectedProjectId(targetId);
      handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, name, targetId);
    } else {
      setSelectedGroupFilter(null);
      setSelectedProjectId(null);
    }
  };

  const [searchQuery, setSearchQuery] = useState('');
  const [restoredProjectSearch, setRestoredProjectSearch] = useState<{ entry: SearchHistoryEntry; nonce: number } | null>(null);
  const [restoredHistorySearch, setRestoredHistorySearch] = useState<{ entry: SearchHistoryEntry; nonce: number } | null>(null);

  useEffect(() => {
    setRestoredProjectSearch(null);
    setRestoredHistorySearch(null);
  }, [authStatus, userProfile?.uid]);

  const handleRestoreSearchHistory = (entry: SearchHistoryEntry) => {
    const nonce = Date.now();
    if (entry.scope === 'project' && entry.projectId) {
      const matchedProject = projects.find(
        (p) => p.id === entry.projectId || (entry.projectName && p.name === entry.projectName)
      );
      const targetProjectId = matchedProject?.id || entry.projectId;
      const targetProjectName = matchedProject?.name || entry.projectName || null;
      setSelectedProjectId(targetProjectId);
      setSelectedGroupFilter(targetProjectName);
      setRestoredProjectSearch({ entry, nonce });
      handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, targetProjectName, targetProjectId);
      return;
    }

    setSearchQuery(entry.query);
    let targetGroup: string | null = null;
    let targetProjId: string | null = null;
    if (entry.projectName) {
      targetGroup = entry.projectName;
    } else if (entry.projectId) {
      const matchedProject = projects.find((p) => p.id === entry.projectId);
      targetGroup = matchedProject ? matchedProject.name : null;
      targetProjId = matchedProject ? matchedProject.id : entry.projectId;
    }
    setRestoredHistorySearch({ entry, nonce });
    handleNavigateTab(AppWorkflow.HISTORY, targetGroup, targetProjId);
  };
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [decisionIntelligenceInitialInput, setDecisionIntelligenceInitialInput] = useState<{ text: string; type: 'transcript' | 'summary' } | undefined>(undefined);

  const handleSummarizeTranscript = async (recordId: string) => {
    const result = await executeSummarizeTranscript({
      recordId,
      audioHistory,
      authStatus,
      user,
      plan: userProfile.plan,
      archiveSession: {
        getSessionGen,
        isSessionActive,
      },
      checkThinkingLimit,
      summarizeTranscriptFn: summarizeTranscript,
      incrementThinkingUsage,
      updateAudioRecordFn: updateAudioRecord,
      addToast,
    });
    if (result.staleDiscarded) {
      console.warn("⚠️ Discarded stale AI summarization from previous session");
    }
  };

  const handleReuseDecision = (text: string, type: 'transcript' | 'summary') => {
    setDecisionIntelligenceInitialInput({ text, type });
    handleNavigateTab(AppWorkflow.DECISION_INTELLIGENCE);
  };

  const renderContent = () => {
    if (isInvalidAppRoute) {
      return (
        <div className="flex flex-col items-center justify-center h-full text-center p-8 space-y-6 animate-in fade-in duration-500">
          <div className="w-20 h-20 bg-slate-100 rounded-2xl flex items-center justify-center text-brand-primary text-3xl shadow-inner border border-brand-divider/20">
            <i className="fa-solid fa-compass"></i>
          </div>
          <div className="space-y-2 max-w-md">
            <h1 className="text-2xl font-bold text-brand-primary">Page Not Found</h1>
            <p className="text-slate-500 text-sm">
              The requested workspace destination does not exist or could not be resolved.
            </p>
          </div>
          <button
            type="button"
            onClick={() => handleNavigateTab(AppWorkflow.HOME)}
            className="px-6 py-3 bg-brand-primary text-white rounded-lg font-semibold text-xs uppercase tracking-widest shadow-md hover:opacity-90 transition-all"
          >
            Return to Workspace Home
          </button>
        </div>
      );
    }
    if ((currentTab === AppWorkflow.HISTORY || currentTab === AppWorkflow.DECISION_HISTORY || currentTab === AppWorkflow.DECISION_INTELLIGENCE || currentTab === AppWorkflow.COLLABORATION_DASHBOARD || currentTab === AppWorkflow.ORGANIZATION_DASHBOARD || currentTab === AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE || currentTab === AppWorkflow.KEYWORD_INTELLIGENCE) && authStatus === AuthStatus.GUEST) {
      return (
        <div className="flex flex-col items-center justify-center h-full text-center space-y-8 animate-in fade-in duration-700">
          <div className="w-24 h-24 bg-brand-background rounded-lg flex items-center justify-center text-brand-primary text-4xl shadow-inner border border-brand-divider/20">
            <i className="fa-solid fa-lock"></i>
          </div>
          <div className="space-y-4 max-w-md">
            <h2 className="text-[26px] font-medium text-brand-primary tracking-[-0.01em] leading-tight">Advanced Intelligence Restricted</h2>
            <p className="text-slate-600 text-[16px] font-medium">Guest users only have access to session-based transcription and synthesis. Sign up for a free account to unlock meeting history, decision intelligence, and persistent storage.</p>
          </div>
          <button onClick={handleLogout} className="px-10 py-4 bg-brand-primary text-white rounded-lg font-semibold uppercase tracking-widest text-[13px] shadow-xl hover:opacity-90 active:scale-95 transition-all">
            Sign In for Full Access
          </button>
        </div>
      );
    }

    switch (currentTab) {
      case AppWorkflow.HOME:
        return <HomeView setTab={handleNavigateTab} authStatus={authStatus} userProfile={userProfile} onSignInClick={handleLogout} onAddGroup={addGroup} usageStats={usageStats} />;
      case AppWorkflow.AUDIO_TO_TEXT:
        return (
          <AudioToTextView
            onSave={saveAudioRecord}
            groups={groups}
            projects={projects}
            onInviteToProject={inviteToProject}
            authStatus={authStatus}
            userProfile={userProfile}
            onNewProject={() => setIsCreateProjectModalOpen(true)}
            lastCreatedProjectId={lastCreatedProjectId}
            activePlaybackId={playbackMetadata?.id}
            activePlaybackSegIdx={playbackMetadata?.segmentIndex}
            playbackStatus={playbackStatus}
            onPlay={handleGlobalPlay}
            onPause={handleGlobalPause}
            onStop={handleGlobalStop}
            addNotification={addNotification}
            usageStats={usageStats}
            onDeductMinutes={deductMinutes}
            onSignInClick={handleLogin}
            searchTerm={searchQuery}
            checkThinkingLimit={checkThinkingLimit}
            checkTranscriptionLimit={checkTranscriptionLimit}
            incrementThinkingUsage={incrementThinkingUsage}
            incrementTranscriptionUsage={incrementTranscriptionUsage}
            userOrgRole={userOrgRole}
            onNavigateToHistory={(recordId?: string) => {
              if (recordId) setSelectedRecordId(recordId);
              handleNavigateTab(AppWorkflow.HISTORY, null, null, { recordId: recordId ?? null });
            }}
            audioHistory={audioHistory}
            onBusyStateChange={setIsAudioViewBusy}
          />
        );
      case AppWorkflow.TEXT_TO_AUDIO:
        return (
          <TextToAudioView
            onSave={saveTextRecord}
            groups={groups}
            projects={projects}
            authStatus={authStatus}
            userProfile={userProfile}
            onNewProject={() => setIsCreateProjectModalOpen(true)}
            lastCreatedProjectId={lastCreatedProjectId}
            activePlaybackId={playbackMetadata?.id}
            playbackStatus={playbackStatus}
            onPlay={handleGlobalPlay}
            onPause={handleGlobalPause}
            addNotification={addNotification}
            userOrgRole={userOrgRole}
          />
        );
      case AppWorkflow.DECISION_INTELLIGENCE:
        return (
          <DecisionIntelligence
            audioHistory={audioHistory}
            authStatus={authStatus}
            userProfile={userProfile}
            addNotification={addNotification}
            initialInput={decisionIntelligenceInitialInput}
            checkThinkingLimit={checkThinkingLimit}
            incrementThinkingUsage={incrementThinkingUsage}
            onLogActivity={logProjectActivity}
            orgId={currentOrg?.id}
            orgName={currentOrg?.name}
            projects={projects}
          />
        );
      case AppWorkflow.DECISION_HISTORY:
        if (authStatus === AuthStatus.GUEST) {
          return (
            <div className="flex flex-col items-center justify-center h-full text-center space-y-8 animate-in fade-in duration-700">
              <div className="w-24 h-24 bg-brand-background rounded-lg flex items-center justify-center text-brand-primary text-4xl shadow-inner border border-brand-divider/20">
                <i className="fa-solid fa-lock"></i>
              </div>
              <div className="space-y-4 max-w-md">
                <h2 className="text-[26px] font-medium text-brand-primary tracking-[-0.01em] leading-tight">History Restricted</h2>
                <p className="text-slate-600 text-[16px] font-medium">Enterprise authentication is required to access the Decision History.</p>
              </div>
              <button onClick={handleLogout} className="px-10 py-4 bg-brand-primary text-white rounded-lg font-semibold uppercase tracking-widest text-[13px] shadow-xl hover:opacity-90 active:scale-95 transition-all">
                Sign In for History
              </button>
            </div>
          );
        }
        return (
          <DecisionHistory
            userProfile={userProfile!}
            addNotification={addNotification}
            onReuse={handleReuseDecision}
          />
        );
      case AppWorkflow.HISTORY:
        return (
          <HistoryDashboard
            audioHistory={audioHistory}
            textHistory={textHistory}
            groups={groups}
            filterGroup={selectedGroupFilter}
            authStatus={authStatus}
            userProfile={userProfile}
            onClearFilter={() => {
              setSelectedGroupFilter(null);
              setSearchQuery('');
            }}
            onUpdateAudio={updateAudioRecord}
            onUpdateText={updateTextRecord}
            onDeleteAudio={deleteAudioRecord}
            onDeleteText={deleteTextRecord}
            onPermanentlyDeleteAudio={permanentlyDeleteAudioRecord}
            onPermanentlyDeleteText={permanentlyDeleteTextRecord}
            onRestoreAudio={restoreAudioRecord}
            onRestoreText={restoreTextRecord}
            onBulkDeleteAudio={bulkDeleteAudioRecords}
            onBulkDeleteText={bulkDeleteTextRecords}
            onRenameGroup={renameGroup}
            onDeleteGroup={deleteGroup}
            onAddGroup={async (name?: string) => {
              if (name && typeof name === 'string' && name.trim()) {
                return await addGroup(name.trim());
              }
              setIsCreateProjectModalOpen(true);
              return null;
            }}
            onInviteToProject={inviteToProject}
            projects={projects}
            activePlaybackId={playbackMetadata?.id}
            activePlaybackSegIdx={playbackMetadata?.segmentIndex}
            playbackStatus={playbackStatus}
            onPlay={handleGlobalPlay}
            onPause={handleGlobalPause}
            onStop={handleGlobalStop}
            onSetFilterGroup={setSelectedGroupFilter}
            selectedRecordId={selectedRecordId}
            selectedRecordType={selectedRecordType}
            onClearSelectedRecord={() => {
              setSelectedRecordId(null);
              setSelectedRecordType(null);
            }}
            onRecordExpand={setActiveRecordId}
            usageStats={usageStats}
            searchQuery={searchQuery}
            onClearSearch={() => setSearchQuery('')}
            addNotification={addNotification}
            isRecordingsLoading={loadingRecordings}
            hasLoadedRecordings={recordingsLoaded}
            recordingsError={recordingsError}
            isTranscriptionsLoading={loadingTranscriptions}
            hasLoadedTranscriptions={transcriptionsLoaded}
            transcriptionsError={transcriptionsError}
            isLoading={loadingRecordings}
            hasLoadedInitialArchive={recordingsLoaded}
            archiveError={recordingsError}
            checkThinkingLimit={checkThinkingLimit}
            incrementThinkingUsage={incrementThinkingUsage}
            userOrgRole={userOrgRole}
            restoredSearch={restoredHistorySearch}
          />
        );
      case AppWorkflow.ADMIN_TRACKER:
        if (userProfile?.role !== 'admin') {
          return (
            <div className="flex flex-col items-center justify-center h-full text-center p-8">
              <i className="fa-solid fa-triangle-exclamation text-red-500 text-4xl mb-4"></i>
              <h1 className="text-xl font-bold">Access Denied</h1>
              <p className="text-slate-500">You must be an administrator to view this page.</p>
            </div>
          );
        }
        return <AdminTrackerView userProfile={userProfile} onAnalyticsUpdate={handleAnalyticsUpdate} />;
      case AppWorkflow.PRODUCT_ANALYTICS:
        if (userProfile?.role !== 'admin') {
          return (
            <div className="flex flex-col items-center justify-center h-full text-center p-8">
              <i className="fa-solid fa-triangle-exclamation text-red-500 text-4xl mb-4"></i>
              <h1 className="text-xl font-bold">Access Denied</h1>
              <p className="text-slate-500">You must be an administrator to view PMF Telemetry.</p>
            </div>
          );
        }
        return <ProductAnalyticsView userProfile={userProfile} onBack={() => handleNavigateTab(AppWorkflow.HOME)} />;
      case AppWorkflow.COLLABORATION_DASHBOARD:
        if (isMfaWorkspaceBlocked) {
          return (
            <MfaWorkspaceGuard
              orgName={currentOrg?.name || 'Your Organization'}
              requirement={orgMfaRequirement}
              userRole={userOrgRole}
              isEnrolled={userMfaEnrolled}
              onOpenMfaModal={() => {
                setMfaChallengeDetail({
                  code: userMfaEnrolled ? 'MFA_REQUIRED' : 'MFA_ENROLLMENT_REQUIRED',
                  message: userMfaEnrolled
                    ? 'Session second-factor challenge required.'
                    : 'Two-factor authentication enrollment required by organization security policy.',
                  mfaRequirement: orgMfaRequirement,
                  mfaEnrolled: userMfaEnrolled,
                  organizationId: currentOrg?.id,
                  role: userOrgRole
                });
                setShowMfaPolicyModal(true);
              }}
              onLogout={handleLogout}
            />
          );
        }
        return (
          <CollaborationDashboard
            projects={projects}
            selectedProjectName={selectedGroupFilter}
            selectedProjectId={selectedProjectId}
            onSelectProjectName={(name) => {
              if (name === null) {
                handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, null, null);
              } else {
                const proj = projects.find(p => p.name === name || p.id === name);
                const targetName = proj ? proj.name : name;
                const targetId = proj ? proj.id : (name === 'General' ? 'general' : null);
                handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, targetName, targetId);
              }
            }}
            onSelectProject={(projectId, projectName) => {
              handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, projectName ?? null, projectId ?? null);
            }}
            userProfile={userProfile}
            audioHistory={audioHistory}
            textHistory={textHistory}
            transcriptions={textHistory}
            addNotification={addNotification}
            onInviteToProject={inviteToProject}
            userOrgRole={userOrgRole}
            onUpdateAudio={updateAudioRecord}
            targetTaskId={targetTaskId}
            onClearTargetTaskId={() => setTargetTaskId(null)}
            restoredProjectSearch={restoredProjectSearch}
          />
        );
      case AppWorkflow.ORGANIZATION_DASHBOARD:
        if (isMfaWorkspaceBlocked) {
          return (
            <MfaWorkspaceGuard
              orgName={currentOrg?.name || 'Your Organization'}
              requirement={orgMfaRequirement}
              userRole={userOrgRole}
              isEnrolled={userMfaEnrolled}
              onOpenMfaModal={() => {
                setMfaChallengeDetail({
                  code: userMfaEnrolled ? 'MFA_REQUIRED' : 'MFA_ENROLLMENT_REQUIRED',
                  message: userMfaEnrolled
                    ? 'Session second-factor challenge required.'
                    : 'Two-factor authentication enrollment required by organization security policy.',
                  mfaRequirement: orgMfaRequirement,
                  mfaEnrolled: userMfaEnrolled,
                  organizationId: currentOrg?.id,
                  role: userOrgRole
                });
                setShowMfaPolicyModal(true);
              }}
              onLogout={handleLogout}
            />
          );
        }
        return (
          <OrganizationDashboard
            projects={projects}
            userProfile={userProfile}
            addNotification={addNotification}
            userOrgRole={userOrgRole}
          />
        );
      case AppWorkflow.KEYWORD_INTELLIGENCE:
        return (
          <KeywordIntelligenceDashboard
            onNavigateToTranscript={(recordingId) => {
              setSelectedRecordId(recordingId);
              setSelectedRecordType('audio');
              setSearchQuery('');
              handleNavigateTab(AppWorkflow.HISTORY, null, null, { recordId: recordingId });
            }}
          />
        );
      case AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE:
        return (
          <GoogleDriveIntelligenceDashboard
            organization={currentOrg ? { id: currentOrg.id, name: currentOrg.name } : null}
            onNavigateToTranscript={(recordingId) => {
              setSelectedRecordId(recordingId);
              setSelectedRecordType('audio');
              setSearchQuery('');
              handleNavigateTab(AppWorkflow.HISTORY, null, null, { recordId: recordingId });
            }}
            onNavigateToSettings={() => handleNavigateTab(AppWorkflow.ORGANIZATION_DASHBOARD)}
          />
        );
      default:
        return null;
    }
  };

  const renderDashboard = () => {
    return (
      <div className="flex flex-col md:flex-row md:h-screen md:h-[100dvh] bg-brand-background text-brand-primary overflow-hidden">
        {showSettings && (
          <AuthView onAuth={handleAuth} isSettingsMode onCloseSettings={handleCloseSettings} onLogout={handleLogout} userProfile={userProfile} onBackToHome={handleBackToHome} />
        )}

        {/* MFA Policy Enforcement Modal */}
        <MfaPolicyEnforcementModal
          isOpen={showMfaPolicyModal}
          onClose={() => setShowMfaPolicyModal(false)}
          onSuccess={async () => {
            setShowMfaPolicyModal(false);
            await refreshMfaSessionState();
          }}
          onLogout={handleLogout}
          challengeDetail={mfaChallengeDetail}
          orgName={currentOrg?.name}
          isMandatoryBlock={isMfaWorkspaceBlocked}
        />

        {/* Navigation Guard Modal for Active Recording */}
        {(pendingNavigation !== null || blocker.state === 'blocked') && (
          <div data-testid="navigation-guard-modal" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
              <div className="flex items-center space-x-3 text-amber-500">
                <i className="fa-solid fa-triangle-exclamation text-2xl"></i>
                <h3 className="text-lg font-bold text-slate-900 dark:text-white">Active Recording In Progress</h3>
              </div>
              <p className="text-sm text-slate-600 dark:text-slate-300">
                Recording or audio processing is currently active. Leaving this page will discard your in-flight recording.
              </p>
              <div className="flex justify-end space-x-3 pt-2">
                <button
                  type="button"
                  data-testid="nav-guard-stay-button"
                  onClick={handleCancelLeaveTab}
                  className="px-4 py-2 text-sm font-semibold text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 rounded-lg hover:bg-slate-200 transition-colors"
                >
                  Stay
                </button>
                <button
                  type="button"
                  data-testid="nav-guard-leave-button"
                  onClick={handleConfirmLeaveTab}
                  className="px-4 py-2 text-sm font-semibold text-white bg-rose-600 rounded-lg hover:bg-rose-700 transition-colors shadow-sm"
                >
                  Leave
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Project Creation Modal */}
        <CreateProjectModal
          isOpen={isCreateProjectModalOpen}
          onClose={() => setIsCreateProjectModalOpen(false)}
          organizationName={currentOrg?.name || null}
          organizationId={currentOrg?.id || null}
          existingProjects={projects}
          onSelectExistingProject={(existingProject) => {
            handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, existingProject.name);
          }}
          onSubmit={async ({ name, startDate, endDate }) => {
            return await addGroup(name, {
              ...(startDate ? { startDate } : {}),
              ...(endDate ? { endDate } : {})
            });
          }}
        />

        {/* Guided First-Login Onboarding */}
        <OnboardingModal
          isOpen={isOnboardingOpen}
          userProfile={userProfile}
          projects={projects}
          currentOrg={currentOrg}
          onCreateProject={addGroup}
          onSelectProject={(projectName) => {
            handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, projectName);
          }}
          onComplete={handleCompleteOnboarding}
          onClose={handleDismissOnboarding}
          onLaunchDemo={handleStartInteractiveDemo}
        />

        {/* Interactive Product Demo (Modal Fallback) */}
        <InteractiveDemoModal
          isOpen={isDemoOpen}
          onClose={() => setIsDemoOpen(false)}
        />

        <Navigation
          currentTab={currentTab}
          setTab={handleNavigateTab}
          groups={groups}
          projects={projects}
          onSelectGroup={selectGroup}
          onSelectProject={(projectId, projectName) => {
            setSelectedProjectId(projectId);
            setSelectedGroupFilter(projectName);
            handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, projectName, projectId);
          }}
          selectedProjectId={selectedProjectId}
          onRenameGroup={renameGroup}
          onDeleteGroup={deleteGroup}
          onInviteToProject={inviteToProject}
          selectedGroupFilter={selectedGroupFilter}
          authStatus={authStatus}
          userProfile={userProfile}
          onSignInClick={handleLogin}
          onAddGroup={() => setIsCreateProjectModalOpen(true)}
          onOpenSettings={handleOpenSettings}
          isSettingsOpen={showSettings}
          isInvalidRoute={isInvalidAppRoute}
          onOpenUpgrade={() => setShowUpgradeModal(true)}
          notifications={notifications}
          onMarkNotificationRead={markNotificationRead}
          onClearNotifications={clearNotifications}
          usageStats={usageStats}
          isCollapsed={isCollapsed}
          setIsCollapsed={setIsCollapsed}
          isOpen={isSidebarOpen}
          setIsOpen={setIsSidebarOpen}
          userOrgRole={userOrgRole}
        />

        <main className={`flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar bg-brand-background relative transition-all duration-300 ${isCollapsed ? 'lg:ml-20' : 'lg:ml-64 xl:ml-72'}`}>
          <Topbar
            usageStats={usageStats}
            userProfile={userProfile}
            authStatus={authStatus}
            onLogout={handleLogout}
            onOpenSettings={handleOpenSettings}
            onOpenUpgrade={() => setShowUpgradeModal(true)}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            onRestoreSearchHistory={handleRestoreSearchHistory}
            showSearch={true}
            selectedProjectName={selectedGroupFilter}
            onSelectProjectName={(name) => {
              if (name === null) {
                if (currentTab === AppWorkflow.COLLABORATION_DASHBOARD) {
                  handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, null, null);
                } else {
                  setSelectedGroupFilter(null);
                  setSelectedProjectId(null);
                }
              } else {
                const proj = projects.find(p => p.name === name || p.id === name);
                const targetName = proj ? proj.name : name;
                const targetId = proj ? proj.id : (name === 'General' ? 'general' : null);
                handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, targetName, targetId);
              }
            }}
            currentWorkflow={currentTab}
            onNavigateWorkflow={handleNavigateTab}
            onOpenOnboarding={() => setIsOnboardingOpen(true)}
            onOpenDemo={handleStartInteractiveDemo}
            onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
            notifications={notifications}
            onMarkNotificationRead={markNotificationRead}
            onClearNotifications={clearNotifications}
          />

          <div className={`w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8 md:pt-10 transition-all duration-300 ${Boolean(playbackMetadata && playbackStatus !== 'stopped') ? 'pb-32' : 'pb-16'}`}>
            {renderContent()}
          </div>

          <GlobalPlayer
            metadata={playbackMetadata}
            status={playbackStatus}
            currentTime={currentTime}
            duration={duration}
            playbackSpeed={playbackSpeed}
            onPlayPause={() => playbackStatus === 'playing' ? handleGlobalPause() : playbackMetadata && handleGlobalPlay(playbackMetadata)}
            onStop={handleGlobalStop}
            onSeek={handleGlobalSeek}
            onSpeedChange={handleGlobalSpeedChange}
            authStatus={authStatus}
          />
        </main>

        <nav aria-label="Mobile Bottom Navigation" className="md:hidden fixed bottom-0 left-0 right-0 bg-white text-brand-primary flex justify-around p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] shadow-2xl border-t border-brand-divider/20 z-30">
          <button
            type="button"
            onClick={() => handleNavigateTab(AppWorkflow.HOME)}
            aria-current={currentTab === AppWorkflow.HOME && selectedGroupFilter === null ? 'page' : undefined}
            className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.HOME && selectedGroupFilter === null ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
          >
            <i className="fa-solid fa-house text-base"></i>
            <span className="text-[11px]">Home</span>
          </button>
          {authStatus === AuthStatus.LOGGED_IN && (
            <button
              type="button"
              onClick={() => handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD)}
              aria-current={currentTab === AppWorkflow.COLLABORATION_DASHBOARD ? 'page' : undefined}
              className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.COLLABORATION_DASHBOARD ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
            >
              <i className="fa-solid fa-folder-tree text-base"></i>
              <span className="text-[11px]">Projects</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => handleNavigateTab(AppWorkflow.AUDIO_TO_TEXT)}
            aria-current={currentTab === AppWorkflow.AUDIO_TO_TEXT ? 'page' : undefined}
            className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.AUDIO_TO_TEXT ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
          >
            <i className="fa-solid fa-microphone text-base"></i>
            <span className="text-[11px]">Transcribe</span>
          </button>
          <button
            type="button"
            onClick={() => handleNavigateTab(AppWorkflow.HISTORY)}
            aria-current={currentTab === AppWorkflow.HISTORY ? 'page' : undefined}
            className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.HISTORY ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
          >
            <i className="fa-solid fa-box-archive text-base"></i>
            <span className="text-[11px]">Archive</span>
          </button>
        </nav>
      </div>
    );
  };

  const renderPublicPage = (content: React.ReactNode) => {
    return (
      <div className="min-h-screen flex flex-col bg-brand-background">
        <LandingNavbar
          onLogin={handleLogin}
          onStartFree={handleStartFree}
          onGoToDashboard={handleGoToDashboard}
          authStatus={authStatus}
        />
        <main className="flex-1">
          {content}
        </main>
        <LandingFooter />
      </div>
    );
  };

  if (!isAuthReady || (user && profileStatus === 'loading')) {
    return (
      <div className="min-h-screen bg-brand-background flex items-center justify-center">
        <div className="flex flex-col items-center space-y-6">
          <div className="w-16 h-16 bg-brand-primary rounded-2xl flex items-center justify-center text-white shadow-2xl animate-pulse overflow-hidden backdrop-blur-sm border border-white/10">
            <img
              src="/Logo-2.png"
              alt="EchoNote"
              className="h-10 w-10 object-contain"
            />
          </div>
          <div className="flex flex-col items-center space-y-2">
            <span className="text-xl font-bold text-brand-primary tracking-tight">EchoNote</span>
            <p className="text-brand-text-secondary text-[11px] font-bold tracking-[0.2em] uppercase">Initializing Security</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <ScrollToTop />
      <Toaster position="top-center" richColors />

      <SubscriptionModal
        isOpen={showUpgradeModal}
        onClose={() => setShowUpgradeModal(false)}
        userProfile={userProfile}
      />

      <Routes>
        {/* Public Routes */}
        <Route path="/" element={renderPublicPage(<Home onLogin={handleLogin} onStartFree={handleStartFree} onNavigateToDemo={handleNavigateToDemo} authStatus={authStatus} onGoToDashboard={handleGoToDashboard} />)} />
        <Route path="/features" element={renderPublicPage(<Features onLogin={handleLogin} onStartFree={handleStartFree} onNavigateToDemo={handleNavigateToDemo} authStatus={authStatus} />)} />
        <Route path="/solutions" element={renderPublicPage(<Solutions onLogin={handleLogin} onStartFree={handleStartFree} onNavigateToDemo={handleNavigateToDemo} authStatus={authStatus} />)} />
        <Route path="/pricing" element={renderPublicPage(<PricingPage />)} />
        <Route path="/contact" element={renderPublicPage(<ContactPage />)} />
        <Route path="/demo" element={renderPublicPage(<BookDemoPage />)} />
        <Route path="/privacy" element={renderPublicPage(<PrivacyPolicy />)} />
        <Route path="/terms" element={renderPublicPage(<TermsOfService />)} />
        <Route path="/security" element={renderPublicPage(<SecurityPage />)} />

        {/* Project Invitation Route */}
        <Route path="/join" element={<JoinPage />} />

        {/* Organization Invitation Deep-Link Acceptance Route (Phase 1B) */}
        <Route path="/invite/accept" element={<OrgInviteAcceptPage />} />

        {/* Google Drive OAuth Callback Route (Milestone 2B) */}
        <Route path="/app/integrations/google-drive/callback" element={<GoogleDriveCallbackView />} />

        {/* Auth Route */}
        <Route path="/auth" element={
          <div className="min-h-screen bg-brand-background">
            <nav className="px-6 py-4">
              <div
                className="flex items-center gap-3 cursor-pointer group w-fit"
                onClick={handleBackToHome}
              >
                <img
                  src="/Logo-2.png"
                  alt="EchoNote"
                  className="h-10 w-auto object-contain"
                />
                <span className="text-xl font-bold text-[#1B2A4E] tracking-tight">
                  EchoNote
                </span>
              </div>
            </nav>
            {user && (profileStatus === 'retryable_error' || profileStatus === 'blocked') ? (
              <div className="max-w-md mx-auto mt-16 p-6 bg-white rounded-2xl border border-brand-divider/20 shadow-lg text-center space-y-4">
                <h2 className="text-lg font-bold text-brand-primary">
                  {profileStatus === 'retryable_error' ? 'Profile Setup Paused' : 'Account Access Restricted'}
                </h2>
                <p className="text-sm text-brand-text-secondary">
                  {profileError?.message || 'Unable to verify your account profile.'}
                </p>
                <div className="flex items-center justify-center gap-3 pt-2">
                  {profileStatus === 'retryable_error' && (
                    <button
                      type="button"
                      onClick={() => void retryProfileSetup()}
                      className="px-5 py-2.5 bg-brand-primary text-white rounded-lg text-xs font-semibold uppercase tracking-wider"
                    >
                      Retry Profile Setup
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void executeLogout()}
                    className="px-5 py-2.5 border border-brand-divider/30 text-brand-primary rounded-lg text-xs font-semibold uppercase tracking-wider"
                  >
                    Sign Out
                  </button>
                </div>
              </div>
            ) : (
              <AuthView onAuth={handleAuth} userProfile={userProfile} onBackToHome={handleBackToHome} />
            )}
          </div>
        } />

        {/* App Route */}
        <Route path="/app/*" element={
          user && (profileStatus === 'retryable_error' || profileStatus === 'blocked') ? (
            <div className="min-h-screen bg-brand-background flex items-center justify-center p-6">
              <div className="max-w-md w-full p-8 bg-white rounded-2xl border border-brand-divider/20 shadow-xl text-center space-y-4">
                <h2 className="text-xl font-bold text-brand-primary">
                  {profileStatus === 'retryable_error' ? 'Account Setup Interrupted' : 'Account Profile Blocked'}
                </h2>
                <p className="text-sm text-brand-text-secondary">
                  {profileError?.message || 'Your account profile is not ready to access EchoNote.'}
                </p>
                <div className="flex items-center justify-center gap-3 pt-2">
                  {profileStatus === 'retryable_error' && (
                    <button
                      type="button"
                      onClick={() => void retryProfileSetup()}
                      className="px-5 py-2.5 bg-brand-primary text-white rounded-lg text-xs font-semibold uppercase tracking-wider"
                    >
                      Retry Profile Setup
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void executeLogout()}
                    className="px-5 py-2.5 border border-brand-divider/30 text-brand-primary rounded-lg text-xs font-semibold uppercase tracking-wider"
                  >
                    Sign Out
                  </button>
                </div>
              </div>
            </div>
          ) : (
            (authStatus === AuthStatus.LOGGED_IN &&
              profileStatus === 'ready' &&
              Boolean(user) &&
              Boolean(userProfile) &&
              userProfile?.uid === user?.uid) ||
            (authStatus === AuthStatus.GUEST && !user)
          )
            ? (
              <>
                {renderDashboard()}
                {/* Toast Container */}
                <div className="fixed bottom-24 right-6 z-50 flex flex-col gap-3 pointer-events-none">
                  {toasts.map(toast => (
                    <div
                      key={toast.id}
                      className={`pointer-events-auto min-w-[300px] max-w-md p-4 rounded-xl shadow-2xl border flex items-start gap-4 animate-in slide-in-from-right duration-300 ${
                        toast.type === 'error' ? 'bg-red-50 border-red-100' :
                        toast.type === 'success' ? 'bg-emerald-50 border-emerald-100' :
                        'bg-white border-brand-divider/20'
                      }`}
                    >
                      <div className={`mt-1 ${
                        toast.type === 'error' ? 'text-red-500' :
                        toast.type === 'success' ? 'text-emerald-500' :
                        'text-brand-primary'
                      }`}>
                        <i className={`fa-solid ${
                          toast.type === 'error' ? 'fa-circle-exclamation' :
                          toast.type === 'success' ? 'fa-circle-check' :
                          'fa-circle-info'
                        }`}></i>
                      </div>
                      <div className="flex-1">
                        <p className={`text-[13px] font-bold ${
                          toast.type === 'error' ? 'text-red-900' :
                          toast.type === 'success' ? 'text-emerald-900' :
                          'text-brand-primary'
                        }`}>{toast.title}</p>
                        <p className={`text-[11px] mt-0.5 ${
                          toast.type === 'error' ? 'text-red-700' :
                          toast.type === 'success' ? 'text-emerald-700' :
                          'text-slate-500'
                        }`}>{toast.message}</p>
                      </div>
                      <button
                        onClick={() => setToasts(prev => prev.filter(t => t.id !== toast.id))}
                        className="text-slate-400 hover:text-slate-600 transition-colors"
                      >
                        <i className="fa-solid fa-xmark text-xs"></i>
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )
            : <Navigate to="/auth" replace />
        } />

        {/* Fallback */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <EchoNoteAssistant
        isPlayerActive={Boolean(playbackMetadata && playbackStatus !== 'stopped')}
        context={{
          current_page: currentTab,
          current_project: selectedGroupFilter || 'All Projects',
          selected_file_name: audioHistory.find(r => r.id === activeRecordId)?.fileName || textHistory.find(r => r.id === activeRecordId)?.textPreview || 'None',
          transcript_text: audioHistory.find(r => r.id === activeRecordId)?.transcript?.map(s => s.text).join(' ') || 'None',
          summary: (typeof audioHistory.find(r => r.id === activeRecordId)?.summary === 'object' ? JSON.stringify(audioHistory.find(r => r.id === activeRecordId)?.summary) : (audioHistory.find(r => r.id === activeRecordId)?.summary as any)) || 'None',
          user_plan: usageStats.plan,
          minutes_used: usageStats.usedMinutes,
          minutes_remaining: Math.max(0, usageStats.totalMinutes - usageStats.usedMinutes)
        }}
        actions={{
          summarizeTranscript: () => {
            if (activeRecordId) {
              handleSummarizeTranscript(activeRecordId);
            } else {
              addToast('AI Action', 'Please select a file first.', 'error');
            }
          },
          runThinkingEngine: () => {
            if (activeRecordId) {
              const record = audioHistory.find(r => r.id === activeRecordId);
              if (record) {
                handleReuseDecision(record.transcript.map(s => s.text).join(' '), 'transcript');
                addToast('AI Action', 'Processing AI request...', 'info');
              }
            } else {
              addToast('AI Action', 'Please select a file first.', 'error');
            }
          },
          extractDecisions: () => {
            if (activeRecordId) {
              const record = audioHistory.find(r => r.id === activeRecordId);
              if (record) {
                handleReuseDecision(record.transcript.map(s => s.text).join(' '), 'transcript');
                addToast('AI Action', 'Extracting decisions...', 'info');
              }
            } else {
              addToast('AI Action', 'Please select a file first.', 'error');
            }
          },
          assignToProject: () => {
            if (activeRecordId) {
              addToast('AI Action', 'Opening project selector...', 'info');
              // Logic to open project selector
            } else {
              addToast('AI Action', 'Please select a file first.', 'error');
            }
          }
        }}
      />
      <Analytics />
    </>
  );
};

export default App;
