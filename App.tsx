import {
  hydrateMissingSharedProjects,
  LiveContextManager,
  OwnerLease,
  LeaseRegistry,
  RefreshEpochManager,
  attachProjectListenerWithLease
} from './lib/sharedProjectHydrationService';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Routes, Route, useNavigate, useLocation, Navigate, Link } from 'react-router-dom';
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
import { InteractiveDemoModal } from './components/InteractiveDemoModal';
import { useDemoWorkspace, DEMO_PROJECT_NAME } from './lib/demoStateManager';
import { MfaPolicyChallengeDetail } from './lib/apiClient';
import { AppWorkflow, AudioToTextRecord, TextToAudioRecord, AuthStatus, UserProfile, PlaybackMetadata, PlaybackStatus, AppNotification, UsageStats, SubscriptionTier, Project, ProjectMember, CollaborationRole, MainView, ProjectActivity, OrgRole, OrgMember, Team, normalizeOrgRole } from './types';
import { PLAN_FEATURES } from './config/planConfig';
import { useFirebase } from './components/FirebaseProvider';
import { Toaster } from 'sonner';
import { auth, db, collection, query, where, getDocs, onSnapshot, doc, setDoc, updateDoc, deleteDoc, orderBy, handleFirestoreError, OperationType, serverTimestamp, getDoc, increment, addDoc } from './firebase';
import { summarizeTranscript, analyzeDecisionIntelligence, analyzeStrategically } from './services/geminiService';
import { getMinutesUsage, getThinkingUsage, formatRefreshDate } from './lib/usageUtils';
import { logAction } from './services/auditService';
import { apiFetch, safeApiJson } from './lib/apiClient';
import { useDocumentSeo } from './components/public/SeoManager';
import { Analytics } from '@vercel/analytics/react';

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
  const { user, profile, customClaims, isAuthReady } = useFirebase();

  // Platform administrator capability is independent of organization-specific roles
  const isPlatformAdmin = Boolean(
    profile?.role === 'admin' ||
    customClaims?.role === 'admin' ||
    customClaims?.platform_admin === true
  );

  const handleLogin = () => {
    navigate('/auth');
  };

  const handleBackToHome = () => {
    navigate('/');
  };

  const handleGoToDashboard = () => {
    navigate('/app');
  };

  const handleStartFree = () => {
    handleAuth(AuthStatus.GUEST);
    setCurrentTab(AppWorkflow.AUDIO_TO_TEXT);
    navigate('/app');
  };

  const handleNavigateToDemo = () => {
    navigate('/demo');
  };

  const [authStatus, setAuthStatus] = useState<AuthStatus>(() => {
    const remembered = localStorage.getItem('remembered_user');
    return remembered ? AuthStatus.LOGGED_IN : AuthStatus.GUEST;
  });
  const [userProfile, setUserProfile] = useState<UserProfile | undefined>(() => {
    const remembered = localStorage.getItem('remembered_user');
    try {
      return remembered ? JSON.parse(remembered) : undefined;
    } catch {
      return undefined;
    }
  });

  const isGuest = authStatus === AuthStatus.GUEST || profile?.plan === 'guest';
  const isFree = authStatus === AuthStatus.LOGGED_IN && profile?.plan === 'free';

  useEffect(() => {
    console.log("User plan:", profile?.plan || (authStatus === AuthStatus.GUEST ? 'guest' : 'unknown'));
  }, [authStatus, profile]);

  useEffect(() => {
    if (isAuthReady) {
      if (user && profile) {
        setAuthStatus(AuthStatus.LOGGED_IN);
        setUserProfile(profile);
        LiveContextManager.transitionAuth({ uid: user.uid }, isPlatformAdmin);

        const rememberMe = localStorage.getItem('echonote_remember_me') === 'true';
        if (rememberMe) {
          localStorage.setItem('remembered_user', JSON.stringify(profile));
        } else {
          localStorage.removeItem('remembered_user');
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
      } else {
        // If we have a remembered user but Firebase says we're not logged in,
        // we should probably wait for Firebase to be sure, or clear it if it's definitely null.
        // However, if user is null and isAuthReady is true, we are definitely not logged in.
        if (!user) {
          setAuthStatus(AuthStatus.GUEST);
          setUserProfile(undefined);
          LiveContextManager.transitionAuth(null, false);
          localStorage.removeItem('remembered_user');
        }
      }
    }
  }, [user, profile, isAuthReady, isPlatformAdmin, location.pathname, navigate]);

  const [currentTab, setCurrentTab] = useState<AppWorkflow>(AppWorkflow.HOME);
  const [selectedGroupFilter, setSelectedGroupFilter] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);
  const [isDemoOpen, setIsDemoOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [toasts, setToasts] = useState<{id: string, title: string, message: string, type: 'info' | 'error' | 'success'}[]>([]);
  const [targetTaskId, setTargetTaskId] = useState<string | null>(null);

  // Automatically trigger onboarding for newly logged-in users who haven't completed onboarding
  useEffect(() => {
    if (authStatus === AuthStatus.LOGGED_IN && userProfile && userProfile.onboardingCompleted !== true) {
      // Check if user has dismissed it this session to avoid annoyance
      const sessionDismissed = sessionStorage.getItem(`echonote_onboarding_dismissed_${userProfile.uid || user?.uid}`);
      if (!sessionDismissed) {
        setIsOnboardingOpen(true);
      }
    }
  }, [authStatus, userProfile, user]);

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
    setSelectedGroupFilter(DEMO_PROJECT_NAME);
    setCurrentTab(AppWorkflow.COLLABORATION_DASHBOARD);
    setIsOnboardingOpen(false);
    navigate('/app');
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
    if (!userProfile) return true;
    const tUsage = getThinkingUsage(userProfile);

    if (tUsage.isExceeded) {
      console.log("Thinking usage limit reached:", tUsage.used, "/", tUsage.limit);
      return false;
    }
    return true;
  }, [userProfile]);

  const checkTranscriptionLimit = useCallback((estimatedMinutes: number) => {
    if (!userProfile) return true;
    const mUsage = getMinutesUsage(userProfile);

    if (mUsage.used + estimatedMinutes > mUsage.limit) {
      addNotification({
        title: 'Transcription Limit Reached',
        message: `You don't have enough minutes left for this transcription.`,
        type: 'error'
      });
      return false;
    }
    return true;
  }, [userProfile, addNotification]);

  const incrementThinkingUsage = useCallback(async () => {
    if (authStatus === AuthStatus.LOGGED_IN && user && userProfile) {
      const userRef = doc(db, 'users', user.uid);

      try {
        const tier = userProfile.plan || 'free';
        const limit = userProfile.monthlyThinkingLimit ?? PLAN_FEATURES[tier].thinkingLimit;
        const currentUsage = userProfile.monthlyThinkingUsed ?? userProfile.thinkingUsed ?? 0;
        const topupBalance = userProfile.thinkingTopupBalance ?? 0;

        if (limit === 'unlimited') {
          await updateDoc(userRef, {
            monthlyThinkingUsed: increment(1),
            thinkingUsed: increment(1)
          });
        } else if (currentUsage < (limit as number)) {
          await updateDoc(userRef, {
            monthlyThinkingUsed: increment(1),
            thinkingUsed: increment(1)
          });
        } else if (topupBalance > 0) {
          await updateDoc(userRef, {
            thinkingTopupBalance: increment(-1)
          });
        } else {
          throw new Error("❌ Thinking limit exceeded");
        }

        console.log("✅ Thinking usage incremented");
      } catch (error) {
        console.error("❌ Failed to increment thinking usage:", error);
      }
    } else {
      setUsageStats(prev => ({
        ...prev,
        aiRequestCount: prev.aiRequestCount + 1
      }));
    }
  }, [authStatus, user, userProfile]);

  const incrementTranscriptionUsage = useCallback(async (minutes: number) => {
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

        console.log("✅ Transcription usage incremented by:", minutes);
      } catch (error) {
        console.error("❌ Failed to increment transcription usage:", error);
      }
    } else {
      setUsageStats(prev => ({
        ...prev,
        usedMinutes: prev.usedMinutes + minutes
      }));
    }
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

  const [audioHistory, setAudioHistory] = useState<AudioToTextRecord[]>([]);
  const [loadingArchive, setLoadingArchive] = useState(false);
  const [textHistory, setTextHistory] = useState<TextToAudioRecord[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);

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
  // Real-time Firestore listeners
  useEffect(() => {
    if (authStatus === AuthStatus.LOGGED_IN && user) {
      setLoadingArchive(true);

      // SEC-04 Step 2B.1: Synchronize LiveContextManager with current authenticated session & organization
      LiveContextManager.transitionAuth({ uid: user.uid }, isPlatformAdmin);
      if (currentOrg?.id) {
        LiveContextManager.transitionOrganization(currentOrg.id, userOrgRole);
      }

      // Dedicated OwnerLease for App-level real-time subscriptions
      const appLease = new OwnerLease();
      LeaseRegistry.registerLease(appLease);

      const audioQuery = query(
        collection(db, 'recordings'),
        where('userId', '==', user.uid),
        orderBy('createdAt', 'desc')
      );

      const unsubscribeAudio = onSnapshot(audioQuery, (snapshot) => {
        const audioRecords = snapshot.docs.map(doc => doc.data() as AudioToTextRecord);
        setAudioHistory(audioRecords);
        setLoadingArchive(false);
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'recordings', false);
        setLoadingArchive(false);
      });

      const textQuery = query(
        collection(db, 'transcriptions'),
        where('userId', '==', user.uid),
        orderBy('createdAt', 'desc')
      );

      const unsubscribeText = onSnapshot(textQuery, (snapshot) => {
        const textRecords = snapshot.docs.map(doc => doc.data() as TextToAudioRecord);
        setTextHistory(textRecords);
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'transcriptions', false);
      });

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
      let orgProjectsList: Project[] = [];
      let sharedProjectsList: Project[] = [];
      const sharedProjectsMap = new Map<string, Project>();
      let sharedProjectMemberships: ProjectMember[] = [];

      const updateMergedProjects = () => {
        const visible = mergeVisibleProjects({
          personalProjects: personalProjectsList,
          orgProjects: orgProjectsList,
          sharedProjects: sharedProjectsList,
          sharedProjectMemberships,
          isPlatformAdmin,
          currentOrg,
          userOrgRole,
          orgTeams,
          currentOrgMember,
          currentUserId: user.uid,
        });

        // Ensure General project is always present or created
        const hasGeneral = visible.some(p => p.name.toLowerCase() === 'general');
        if (!hasGeneral && visible.length > 0) {
          // Keep General at the top if possible
        }

        setProjects(visible);
      };

      const unsubscribePersonal = onSnapshot(allProjectsQuery, (snapshot) => {
        personalProjectsList = snapshot.docs.map(doc => doc.data() as Project);
        updateMergedProjects();

        const hasGeneral = personalProjectsList.some(p => p.name.toLowerCase() === 'general');
        if (!hasGeneral) {
          addGroup('General').catch(err => console.error("Auto-create General failed", err));
        }
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'projects', false);
      });

      // SEC-03: Organization-scoped project listener for verified organization supervisors
      const isOrgSupervisor = Boolean(
        currentOrg?.id && (userOrgRole === 'owner' || userOrgRole === 'org_admin')
      );

      let unsubscribeOrg: (() => void) | null = null;
      if (isOrgSupervisor && !isPlatformAdmin) {
        const orgProjectsQuery = query(
          collection(db, 'projects'),
          where('organizationId', '==', currentOrg.id)
        );
        unsubscribeOrg = onSnapshot(orgProjectsQuery, (snapshot) => {
          orgProjectsList = snapshot.docs.map(doc => doc.data() as Project);
          updateMergedProjects();
        }, (error) => {
          handleFirestoreError(error, OperationType.LIST, 'projects', false);
        });
      }

      const unsubscribeShared = onSnapshot(sharedProjectsQuery, async (snapshot) => {
        sharedProjectMemberships = snapshot.docs.map(doc => doc.data() as ProjectMember);
        updateMergedProjects();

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
              .filter(id => !personalProjectsList.some(p => p.id === id) && !orgProjectsList.some(p => p.id === id));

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
        unsubscribeAudio();
        unsubscribeText();
        unsubscribePersonal();
        if (unsubscribeOrg) {
          unsubscribeOrg();
        }
        unsubscribeShared();
        unsubscribeNotifications();
        appLease.destroy();
      };
    } else {
      LiveContextManager.transitionAuth(null, false);
      setAudioHistory([]);
      setTextHistory([]);
      setProjects([{
        id: 'general',
        name: 'General',
        userId: 'system',
        createdAt: new Date().toISOString()
      }]);
      setLoadingArchive(false);
    }
  }, [authStatus, user, userOrgRole, currentOrg, orgTeams, currentOrgMember, isPlatformAdmin]);

  // Real-time Organization, Teams, and Role tracking
  useEffect(() => {
    if (authStatus !== AuthStatus.LOGGED_IN || !user || !user.email) {
      setCurrentOrg(null);
      setCurrentOrgMember(null);
      setOrgTeams([]);
      setUserOrgRole('viewer');
      return;
    }

    // 1. First listen to organizations owned by the user
    const ownedOrgQuery = query(
      collection(db, 'organizations'),
      where('ownerEmail', '==', user.email)
    );

    // 2. Also listen to orgMembers where the user is a member
    const memberQuery = query(
      collection(db, 'orgMembers'),
      where('email', '==', user.email)
    );

    let activeOrgId: string | null = null;
    let isUnsubscribed = false;

    const unsubscribeOwnedOrg = onSnapshot(ownedOrgQuery, (snapshot) => {
      if (isUnsubscribed) return;
      if (!snapshot.empty) {
        const orgDoc = snapshot.docs[0].data();
        setCurrentOrg(orgDoc);
        activeOrgId = orgDoc.id;

        // Authoritative organization role for organization owner is always 'owner'
        setUserOrgRole('owner');
      }
    }, (error) => {
      console.warn("⚠️ Organizations listener notice:", error);
    });

    const unsubscribeMember = onSnapshot(memberQuery, (snapshot) => {
      if (isUnsubscribed) return;
      if (!snapshot.empty) {
        const memberDoc = snapshot.docs[0].data() as OrgMember;
        setCurrentOrgMember(memberDoc);

        if (!activeOrgId) {
          activeOrgId = memberDoc.orgId;
          const orgRef = doc(db, 'organizations', memberDoc.orgId);
          onSnapshot(orgRef, (orgSnap) => {
            if (isUnsubscribed) return;
            if (orgSnap.exists()) {
              const orgData = orgSnap.data();
              setCurrentOrg(orgData);
              if (orgData?.ownerId === user.uid || (user.email && orgData?.ownerEmail?.toLowerCase() === user.email.toLowerCase())) {
                setUserOrgRole('owner');
                return;
              }
            }
          }, (error) => {
            console.warn("⚠️ Organization details notice:", error);
          });
        }

        // If active organization belongs to the user as owner, ensure role is 'owner'
        if (activeOrgId && currentOrg && (currentOrg.ownerId === user.uid || currentOrg.ownerEmail?.toLowerCase() === user.email?.toLowerCase())) {
          setUserOrgRole('owner');
        } else {
          // Normalize member role (owner, org_admin, team_manager, member, viewer)
          const normalized = normalizeOrgRole(memberDoc.role);
          setUserOrgRole(normalized);
        }
      } else {
        // If not found in orgMembers and user has no owned org
        if (!activeOrgId) {
          if (customClaims?.orgRole) {
            setUserOrgRole(customClaims.isOwner ? 'owner' : normalizeOrgRole(customClaims.orgRole));
          } else {
            setUserOrgRole('viewer');
          }
        }
      }
    }, (error) => {
      console.warn("⚠️ OrgMembers listener notice:", error);
    });

    // 3. Listen to teams when organization ID is known
    let unsubscribeTeams: (() => void) | null = null;
    const watchTeams = (orgId: string) => {
      if (isUnsubscribed) return;
      const teamsQuery = query(collection(db, 'teams'), where('orgId', '==', orgId));
      unsubscribeTeams = onSnapshot(teamsQuery, (snapshot) => {
        if (isUnsubscribed) return;
        const teamList = snapshot.docs.map(doc => doc.data() as Team);
        setOrgTeams(teamList);
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'teams', false);
      });
    };

    const interval = setInterval(() => {
      if (activeOrgId) {
        clearInterval(interval);
        watchTeams(activeOrgId);
      }
    }, 1000);

    return () => {
      isUnsubscribed = true;
      unsubscribeOwnedOrg();
      unsubscribeMember();
      if (unsubscribeTeams) unsubscribeTeams();
      clearInterval(interval);
    };
  }, [authStatus, user, userProfile]);

  const groups = Array.from(new Set([
    'General',
    ...(projects || []).map(p => p.name)
  ]));

  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [activeRecordId, setActiveRecordId] = useState<string | null>(null);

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
        const idToken = await auth.currentUser?.getIdToken();
        if (idToken) {
          const res = await fetch(`/api/recordings/${encodeURIComponent(metadata.id)}/playback-token`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${idToken}`,
              'Content-Type': 'application/json'
            }
          });
          if (res.ok) {
            const data = await res.json();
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

  const handleLogout = async () => {
    if (auth) {
      await auth.signOut();
    }
    LiveContextManager.transitionAuth(null, false);
    localStorage.removeItem('guest');
    setAuthStatus(AuthStatus.UNAUTHENTICATED);
    setUserProfile(undefined);
    setCurrentTab(AppWorkflow.HOME);
    setSelectedGroupFilter(null);
    setShowSettings(false);
    handleGlobalStop();
    localStorage.removeItem('remembered_user');
    localStorage.removeItem('echonote_remember_me');
  };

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

    // GUEST MODE: Do not save to Firestore
    if (authStatus === AuthStatus.GUEST || localStorage.getItem('guest') === 'true') {
      setAudioHistory(prev => [record, ...prev]);
      console.log("✅ Record saved to local state (Guest Mode)");
      return;
    }

    if (authStatus === AuthStatus.LOGGED_IN && user) {
      const groupName = record.group || 'General';
      // SEC-04 Step 2B.1: Preserve valid explicit projectId; never silently infer from group name
      const explicitProjectId = (record.projectId && typeof record.projectId === 'string' && record.projectId.trim() && record.projectId.trim() !== 'general')
        ? record.projectId.trim()
        : null;

      // Extract transcript text and speakers for easier access in archive
      const transcriptText = record.transcript.map(s => s.text).join(' ');
      const speakers = Array.from(new Set(record.transcript.map(s => s.speaker)));

      // Filter out AI fields if they weren't selected
      const recordWithUid = sanitize({
        ...record,
        userId: user.uid,
        group: groupName,
        projectId: explicitProjectId,
        storagePath: record.storagePath || `recordings/${user.uid}/${record.id}/${record.fileName || 'audio.webm'}`,
        createdAt: serverTimestamp(),
        transcriptText,
        speakers,
        status: 'completed',
        contentHash: record.contentHash || null,
        fileSize: record.fileSize || null,
        // Ensure only selected modules are saved
        summary: record.selectedModules?.includes('summary') ? record.summary : null,
        strategicAnalysis: record.selectedModules?.includes('strategy') ? record.strategicAnalysis : null,
        meetingIntelligence: record.selectedModules?.includes('meeting') ? record.meetingIntelligence : null,
        executionTracker: record.selectedModules?.includes('execution') ? record.executionTracker : null,
        calendarReminders: record.selectedModules?.includes('reminders') ? record.calendarReminders : null,
        unifiedIntelligence: record.selectedModules && record.selectedModules.length > 0 ? record.unifiedIntelligence : null
      });

      try {
        await setDoc(doc(db, 'recordings', record.id), recordWithUid);
        console.log("✅ Record saved successfully to Firestore");

        setAudioHistory(prev => [
          recordWithUid,
          ...prev.filter(item => item.id !== record.id)
        ]);

        if (explicitProjectId) {
          const uName = userProfile?.displayName || user.displayName || user.email?.split('@')[0] || 'Someone';
          await logProjectActivity(
            explicitProjectId,
            'upload_file',
            `${uName} uploaded recording "${record.fileName || 'Audio'}"`
          );
        }

        if (currentOrg) {
          await logAction(currentOrg.id, {
            action: 'Transcript Generated',
            actor: user.email || 'Someone',
            project: groupName,
            details: `Completed AI Transcription for recording "${record.fileName || 'Audio'}" (${record.transcript.length} lines transcribed).`,
            organizationName: currentOrg.name
          });
        }
      } catch (error) {
        console.error("❌ Failed to save record:", error);
        handleFirestoreError(error, OperationType.WRITE, `recordings/${record.id}`);
      }
    }
  }, [authStatus, user, projects, userProfile, logProjectActivity, currentOrg]);

  const saveTextRecord = useCallback(async (record: TextToAudioRecord) => {
    console.log("💾 Saving synthesis record to archive...", record.id);
    if (authStatus === AuthStatus.LOGGED_IN && user) {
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
  }, [authStatus, user, projects, userProfile, logProjectActivity]);

  const updateAudioRecord = async (updated: AudioToTextRecord) => {
    // Determine if bookmark count changed
    const current = audioHistory.find(r => r.id === updated.id);
    const oldBookmarksCount = (current?.bookmarks || []).length;
    const newBookmarksCount = (updated.bookmarks || []).length;

    // Optimistically update local state for immediate UI feedback
    setAudioHistory(prev => prev.map(r => r.id === updated.id ? updated : r));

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
        await updateDoc(doc(db, 'recordings', updated.id), sanitize(dataToUpdate) as any);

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
    // Optimistically update local state
    setTextHistory(prev => prev.map(r => r.id === updated.id ? updated : r));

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
        await updateDoc(doc(db, 'recordings', id), { deletedAt: new Date().toISOString() });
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
        const idToken = await user.getIdToken();
        const res = await fetch(`/api/recordings/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${idToken}`
          }
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const errMsg = errData.message || (res.status === 403 ? "You do not have permission to delete this recording." : "Failed to permanently delete recording.");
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
        await updateDoc(doc(db, 'recordings', id), { deletedAt: null });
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
      navigate(notif.link);
    } else if (notif.projectId || notif.taskId) {
      // Find matching project in user's authorized projects list (do not trust metadata blindly)
      const targetProject = projects.find(p => p.id === notif.projectId || p.name === notif.projectId);
      if (targetProject) {
        setSelectedGroupFilter(targetProject.name);
        if (notif.taskId) {
          setTargetTaskId(notif.taskId);
        } else {
          setTargetTaskId(null);
        }
      } else {
        // If unauthorized or unknown project, do not expose task from another project
        setTargetTaskId(null);
      }
      setCurrentTab(AppWorkflow.COLLABORATION_DASHBOARD);
    } else if (notif.recordId) {
      setSelectedRecordId(notif.recordId);
      setCurrentTab(AppWorkflow.HISTORY);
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
  const [newProjectName, setNewProjectName] = useState('');
  const [lastCreatedProjectId, setLastCreatedProjectId] = useState<string | null>(null);

  const addGroup = async (name: string) => {
    if (isGuest) {
      addNotification({
        title: 'Feature Restricted',
        message: 'Creating projects is not available in Guest Mode. Please create an account to save your work.',
        type: 'error'
      });
      return null;
    }
    if (!name.trim()) return null;
    const existing = projects.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (!existing) {
      const id = Math.random().toString(36).substr(2, 9);
      const isDefault = name === 'General';
      const newProject: Project = {
        id,
        name,
        userId: user?.uid || 'guest',
        ownerEmail: user?.email || 'guest',
        ownerName: userProfile?.displayName || userProfile?.name || user?.displayName || user?.email?.split('@')[0] || 'User',
        isDefault,
        organizationId: currentOrg?.id || null,
        members: [],
        createdAt: new Date().toISOString()
      };

      if (authStatus === AuthStatus.LOGGED_IN && user) {
        try {
          await setDoc(doc(db, 'projects', id), newProject);
          setLastCreatedProjectId(id);

          try {
            await setDoc(doc(db, 'projectMembers', `${user.uid}_${id}`), {
              id: `${user.uid}_${id}`,
              projectId: id,
              userId: user.uid,
              role: 'admin',
              email: user.email || '',
              displayName: userProfile?.displayName || userProfile?.name || user?.displayName || user?.email?.split('@')[0] || 'Owner',
              joinedAt: new Date().toISOString()
            });
          } catch (pmErr) {
            console.warn("ℹ️ Could not write initial projectMember record:", pmErr);
          }

          if (currentOrg) {
            await logAction(currentOrg.id, {
              action: 'Project Created',
              actor: user?.email || 'Someone',
              project: name,
              details: `Created new collaboration project: "${name}" owned by ${user?.email || 'Someone'}.`,
              organizationName: currentOrg.name
            });
          }

          return id;
        } catch (error) {
          handleFirestoreError(error, OperationType.WRITE, `projects/${id}`);
        }
      } else {
        setProjects(prev => [...prev, newProject]);
        setLastCreatedProjectId(id);
        return id;
      }
    }
    return existing?.id || null;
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
        const idToken = await user.getIdToken();
        const response = await fetch(`/api/projects/${encodeURIComponent(project.id)}?cascadeRecordings=${deleteAssets}`, {
          method: 'DELETE',
          headers: {
            'Authorization': `Bearer ${idToken}`
          }
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error(errData.message || 'Failed to delete project on server');
        }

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

    if (selectedGroupFilter === name) setSelectedGroupFilter(null);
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
    setSelectedGroupFilter(name);
    // Only switch to HISTORY tab if we are selecting a specific project
    if (name !== null) {
      setCurrentTab(AppWorkflow.HISTORY);
    }
  };

  const [searchQuery, setSearchQuery] = useState('');
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [decisionIntelligenceInitialInput, setDecisionIntelligenceInitialInput] = useState<{ text: string; type: 'transcript' | 'summary' } | undefined>(undefined);

  const handleSummarizeTranscript = async (recordId: string) => {
    const record = audioHistory.find(r => r.id === recordId);
    if (!record || !record.transcript) {
      addToast('AI Action', 'No transcript found to summarize.', 'error');
      return;
    }

    if (!checkThinkingLimit()) return;

    addToast('AI Action', 'Summarizing transcript...', 'info');
    try {
      // Convert string transcript to TranscriptSegment[] if it's stored as string
      // In this app, it seems record.transcript is a string (the full text)
      // But geminiService.summarizeTranscript expects TranscriptSegment[]
      // Let's check the type of transcript in AudioToTextRecord

      // If it's a string, we might need a different summarizer or convert it.
      // Looking at geminiService.ts, transcribeAudio returns { transcript: TranscriptSegment[], ... }
      // And AudioToTextRecord has transcript: string; (from types.ts)

      // Wait, let's check types.ts
      const summary = await summarizeTranscript([{ speaker: 'Speaker', text: record.transcript, startTime: 0, endTime: 0 }], userProfile.plan);
      await incrementThinkingUsage();

      await updateAudioRecord({ ...record, summary });
      addToast('AI Action', 'Summary updated successfully!', 'success');
    } catch (error) {
      console.error('Summarization failed:', error);
      addToast('AI Action', 'Failed to summarize transcript.', 'error');
    }
  };

  const handleReuseDecision = (text: string, type: 'transcript' | 'summary') => {
    setDecisionIntelligenceInitialInput({ text, type });
    setCurrentTab(AppWorkflow.DECISION_INTELLIGENCE);
  };

  const renderContent = () => {
    if ((currentTab === AppWorkflow.HISTORY || currentTab === AppWorkflow.DECISION_HISTORY || currentTab === AppWorkflow.DECISION_INTELLIGENCE || currentTab === AppWorkflow.COLLABORATION_DASHBOARD || currentTab === AppWorkflow.ORGANIZATION_DASHBOARD) && authStatus === AuthStatus.GUEST) {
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
        return <HomeView setTab={setCurrentTab} authStatus={authStatus} userProfile={userProfile} onSignInClick={handleLogout} onAddGroup={addGroup} usageStats={usageStats} />;
      case AppWorkflow.AUDIO_TO_TEXT:
        return (
          <AudioToTextView
            onSave={saveAudioRecord}
            groups={groups}
            projects={projects}
            onAddGroup={addGroup}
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
            onSignInClick={handleLogout}
            searchTerm={searchQuery}
            checkThinkingLimit={checkThinkingLimit}
            checkTranscriptionLimit={checkTranscriptionLimit}
            incrementThinkingUsage={incrementThinkingUsage}
            incrementTranscriptionUsage={incrementTranscriptionUsage}
            userOrgRole={userOrgRole}
            onNavigateToHistory={(recordId?: string) => (recordId && setSelectedRecordId(recordId), setCurrentTab(AppWorkflow.HISTORY))}
            audioHistory={audioHistory}
          />
        );
      case AppWorkflow.TEXT_TO_AUDIO:
        return (
          <TextToAudioView
            onSave={saveTextRecord}
            groups={groups}
            projects={projects}
            onAddGroup={addGroup}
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
            onClearFilter={() => setSelectedGroupFilter(null)}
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
            onAddGroup={(name?: string) => {
              if (name && typeof name === 'string' && name.trim()) {
                addGroup(name.trim());
              } else {
                setIsCreateProjectModalOpen(true);
              }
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
            onClearSelectedRecord={() => setSelectedRecordId(null)}
            onRecordExpand={setActiveRecordId}
            usageStats={usageStats}
            searchQuery={searchQuery}
            addNotification={addNotification}
            isLoading={loadingArchive}
            checkThinkingLimit={checkThinkingLimit}
            incrementThinkingUsage={incrementThinkingUsage}
            userOrgRole={userOrgRole}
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
        return <ProductAnalyticsView userProfile={userProfile} onBack={() => setCurrentTab(AppWorkflow.HOME)} />;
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
            onSelectProjectName={setSelectedGroupFilter}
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
      default:
        return null;
    }
  };

  const renderDashboard = () => {
    return (
      <div className="flex flex-col md:flex-row md:h-screen md:h-[100dvh] bg-brand-background text-brand-primary overflow-hidden">
        {showSettings && (
          <AuthView onAuth={handleAuth} isSettingsMode onCloseSettings={() => setShowSettings(false)} onLogout={handleLogout} userProfile={userProfile} onBackToHome={handleBackToHome} />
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

        {/* Project Creation Modal */}
        {isCreateProjectModalOpen && (
          <div className="fixed inset-0 bg-brand-primary/60 backdrop-blur-sm z-[300] flex items-center justify-center p-6">
            <div className="bg-white rounded-xl p-8 max-w-md w-full space-y-6 shadow-2xl animate-in zoom-in-95">
              <div className="space-y-2">
                <h2 className="text-brand-primary text-2xl font-semibold">Create New Project</h2>
                <p className="text-slate-500 text-sm">Organize your assets into a new workspace.</p>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-500 uppercase tracking-widest mb-2">Project Name</label>
                  <input
                    type="text"
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    placeholder="e.g. Marketing Q2, Personal Notes..."
                    className="w-full px-4 py-3 rounded-lg bg-slate-50 border border-slate-200 focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary focus:outline-none transition-all"
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newProjectName.trim()) {
                        addGroup(newProjectName.trim());
                        setNewProjectName('');
                        setIsCreateProjectModalOpen(false);
                      }
                    }}
                  />
                </div>
              </div>

              <div className="flex items-center gap-3 pt-2">
                <button
                  onClick={() => {
                    setIsCreateProjectModalOpen(false);
                    setNewProjectName('');
                  }}
                  className="flex-1 py-3 text-sm font-medium text-slate-500 hover:bg-slate-50 rounded-lg transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={async () => {
                    if (newProjectName.trim()) {
                      await addGroup(newProjectName.trim());
                      setNewProjectName('');
                      setIsCreateProjectModalOpen(false);
                    }
                  }}
                  disabled={!newProjectName.trim()}
                  className="flex-1 py-3 bg-brand-primary text-white rounded-lg font-medium text-sm disabled:opacity-50 transition-all shadow-lg active:scale-[0.98]"
                >
                  Create Project
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Guided First-Login Onboarding */}
        <OnboardingModal
          isOpen={isOnboardingOpen}
          userProfile={userProfile}
          projects={projects}
          onCreateProject={addGroup}
          onSelectProject={(projectName) => {
            setSelectedGroupFilter(projectName);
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
          setTab={(tab) => {
            setCurrentTab(tab);
            setSelectedGroupFilter(null);
          }}
          groups={groups}
          projects={projects}
          onSelectGroup={selectGroup}
          onRenameGroup={renameGroup}
          onDeleteGroup={deleteGroup}
          onInviteToProject={inviteToProject}
          selectedGroupFilter={selectedGroupFilter}
          authStatus={authStatus}
          userProfile={userProfile}
          onSignInClick={handleLogin}
          onAddGroup={() => setIsCreateProjectModalOpen(true)}
          onOpenSettings={() => setShowSettings(true)}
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
            onOpenSettings={() => setShowSettings(true)}
            onOpenUpgrade={() => setShowUpgradeModal(true)}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            showSearch={currentTab === AppWorkflow.HISTORY}
            selectedProjectName={selectedGroupFilter}
            onSelectProjectName={setSelectedGroupFilter}
            currentWorkflow={currentTab}
            onNavigateWorkflow={setCurrentTab}
            onOpenOnboarding={() => setIsOnboardingOpen(true)}
            onOpenDemo={handleStartInteractiveDemo}
            onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
            notifications={notifications}
            onMarkNotificationRead={markNotificationRead}
            onClearNotifications={clearNotifications}
          />

          <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 md:py-10 pb-32">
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

        <nav aria-label="Mobile Bottom Navigation" className="md:hidden fixed bottom-0 left-0 right-0 bg-white text-brand-primary flex justify-around p-3 shadow-2xl border-t border-brand-divider/20 z-30">
          <button
            type="button"
            onClick={() => { setCurrentTab(AppWorkflow.HOME); setSelectedGroupFilter(null); }}
            aria-current={currentTab === AppWorkflow.HOME && selectedGroupFilter === null ? 'page' : undefined}
            className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.HOME && selectedGroupFilter === null ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
          >
            <i className="fa-solid fa-house text-base"></i>
            <span className="text-[11px]">Home</span>
          </button>
          {authStatus === AuthStatus.LOGGED_IN && (
            <button
              type="button"
              onClick={() => { setCurrentTab(AppWorkflow.COLLABORATION_DASHBOARD); }}
              aria-current={currentTab === AppWorkflow.COLLABORATION_DASHBOARD ? 'page' : undefined}
              className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.COLLABORATION_DASHBOARD ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
            >
              <i className="fa-solid fa-folder-tree text-base"></i>
              <span className="text-[11px]">Projects</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => { setCurrentTab(AppWorkflow.AUDIO_TO_TEXT); setSelectedGroupFilter(null); }}
            aria-current={currentTab === AppWorkflow.AUDIO_TO_TEXT ? 'page' : undefined}
            className={`flex flex-col items-center space-y-1 ${currentTab === AppWorkflow.AUDIO_TO_TEXT ? 'text-indigo-600 font-bold' : 'text-slate-400'}`}
          >
            <i className="fa-solid fa-microphone text-base"></i>
            <span className="text-[11px]">Transcribe</span>
          </button>
          <button
            type="button"
            onClick={() => { setCurrentTab(AppWorkflow.HISTORY); setSelectedGroupFilter(null); }}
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

  if (!isAuthReady) {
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
            <AuthView onAuth={handleAuth} userProfile={userProfile} onBackToHome={handleBackToHome} />
          </div>
        } />

        {/* App Route */}
        <Route path="/app" element={
          authStatus === AuthStatus.LOGGED_IN || authStatus === AuthStatus.GUEST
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
        context={{
          current_page: currentTab,
          current_project: selectedGroupFilter || 'All Projects',
          selected_file_name: audioHistory.find(r => r.id === activeRecordId)?.name || textHistory.find(r => r.id === activeRecordId)?.name || 'None',
          transcript_text: audioHistory.find(r => r.id === activeRecordId)?.transcript || 'None',
          summary: audioHistory.find(r => r.id === activeRecordId)?.summary || 'None',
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
                handleReuseDecision(record.transcript, 'transcript');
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
                handleReuseDecision(record.transcript, 'transcript');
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
