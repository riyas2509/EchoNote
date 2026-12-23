
import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { auth, onAuthStateChanged, User, getRedirectResult, db, doc, onSnapshot, updateDoc } from '../firebase';
import { UserProfile, CustomClaims } from '../types';
import { shouldResetUsage, getAdvancedRefreshDate, migrateLegacyUserFields, calculateNextRefreshDate } from '../lib/usageUtils';
import { apiFetch } from '../lib/apiClient';

export type ProfileReadinessStatus =
  | 'unauthenticated'
  | 'loading'
  | 'ready'
  | 'retryable_error'
  | 'blocked';

export interface ProfileReadinessError {
  code: string;
  message: string;
  retryable: boolean;
}

const SUPPORTED_AUTHENTICATED_PLANS = new Set([
  'free',
  'pro',
  'team',
  'enterprise',
]);

const NUMERIC_QUOTA_FIELDS = [
  'minutesUsed',
  'thinkingUsed',
  'extraMinutes',
  'monthlyMinuteLimit',
  'monthlyMinutesUsed',
  'minuteTopupBalance',
  'monthlyThinkingLimit',
  'monthlyThinkingUsed',
  'thinkingTopupBalance',
  'transcriptionReservedMinutes',
] as const;

type ProfileValidationResult =
  | { ok: true; profile: UserProfile }
  | { ok: false; code: string; message: string };

function validateAndNormalizeProfile(
  data: unknown,
  expectedUid: string
): ProfileValidationResult {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      code: 'PROFILE_INCONSISTENT',
      message: 'Your account profile is malformed and requires support.',
    };
  }
  const rec = data as Record<string, unknown>;
  if (rec.uid !== expectedUid) {
    return {
      ok: false,
      code: 'PROFILE_INCONSISTENT',
      message: 'Your account profile identity does not match your session.',
    };
  }
  if (rec.accountStatus === 'closed') {
    return {
      ok: false,
      code: 'ACCOUNT_CLOSED',
      message: 'This account has been closed and cannot access EchoNote.',
    };
  }
  if (rec.accountStatus === 'disabled' || rec.disabled === true) {
    return {
      ok: false,
      code: 'ACCOUNT_DISABLED',
      message: 'This account has been disabled. Please contact your administrator.',
    };
  }
  if (typeof rec.plan !== 'string' || !SUPPORTED_AUTHENTICATED_PLANS.has(rec.plan.toLowerCase())) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PLAN',
      message: 'Your account plan is not supported and requires administrative review.',
    };
  }
  for (const field of NUMERIC_QUOTA_FIELDS) {
    const val = rec[field];
    if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val) || val < 0)) {
      return {
        ok: false,
        code: 'PROFILE_INCONSISTENT',
        message: 'Your account usage metadata is invalid and requires support.',
      };
    }
  }

  const normalizedPlan = rec.plan.toLowerCase() as UserProfile['plan'];
  const normalizedMinutesUsed =
    typeof rec.minutesUsed === 'number'
      ? rec.minutesUsed
      : typeof rec.monthlyMinutesUsed === 'number'
        ? rec.monthlyMinutesUsed
        : 0;
  const normalizedThinkingUsed =
    typeof rec.thinkingUsed === 'number'
      ? rec.thinkingUsed
      : typeof rec.monthlyThinkingUsed === 'number'
        ? rec.monthlyThinkingUsed
        : 0;

  const profile: UserProfile = {
    ...(rec as Record<string, any>),
    uid: expectedUid,
    email: typeof rec.email === 'string' ? rec.email : '',
    plan: normalizedPlan,
    minutesUsed: normalizedMinutesUsed,
    thinkingUsed: normalizedThinkingUsed,
    planExpiresAt:
      typeof rec.planExpiresAt === 'string'
        ? rec.planExpiresAt
        : typeof rec.nextRefreshDate === 'string'
          ? rec.nextRefreshDate
          : '',
    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
  };

  return { ok: true, profile };
}

function mapBootstrapFailure(status: number, body: any): ProfileReadinessError {
  const code = typeof body?.code === 'string' && body.code.trim() ? body.code.trim() : 'PROFILE_BOOTSTRAP_ERROR';
  if (status === 401) {
    return {
      code: 'UNAUTHENTICATED',
      message: 'Your authentication session has expired. Please sign in again.',
      retryable: false,
    };
  }
  if (status === 403) {
    if (code === 'ACCOUNT_CLOSED') {
      return {
        code,
        message: 'This account has been closed and cannot access EchoNote.',
        retryable: false,
      };
    }
    if (code === 'ACCOUNT_DISABLED') {
      return {
        code,
        message: 'This account has been disabled. Please contact your administrator.',
        retryable: false,
      };
    }
    return {
      code,
      message: 'This identity is not permitted to initialize a user profile.',
      retryable: false,
    };
  }
  if (status === 409) {
    return {
      code,
      message: 'Your account profile requires administrative repair before continuing. Please contact support.',
      retryable: false,
    };
  }
  return {
    code,
    message: 'Unable to prepare your account profile right now. Please retry.',
    retryable: true,
  };
}

interface FirebaseContextType {
  user: User | null;
  profile: UserProfile | null;
  customClaims: CustomClaims | null;
  isAuthReady: boolean;
  profileStatus: ProfileReadinessStatus;
  profileError: ProfileReadinessError | null;
  retryProfileSetup: () => Promise<void>;
  refreshClaims: () => Promise<CustomClaims | null>;
}

export const FirebaseContext = createContext<FirebaseContextType>({
  user: null,
  profile: null,
  customClaims: null,
  isAuthReady: false,
  profileStatus: 'unauthenticated',
  profileError: null,
  retryProfileSetup: async () => {},
  refreshClaims: async () => null,
});

export const useFirebase = () => useContext(FirebaseContext);

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [customClaims, setCustomClaims] = useState<CustomClaims | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [profileStatus, setProfileStatus] = useState<ProfileReadinessStatus>('unauthenticated');
  const [profileError, setProfileError] = useState<ProfileReadinessError | null>(null);
  const [setupAttemptNonce, setSetupAttemptNonce] = useState(0);
  const activeSessionRef = useRef<{ uid: string | null; generation: number }>({
    uid: null,
    generation: 0,
  });

  const refreshClaims = useCallback(async (): Promise<CustomClaims | null> => {
    if (!auth?.currentUser) {
      setCustomClaims(null);
      return null;
    }

    try {
      // 1. Force refresh the Firebase ID Token
      const tokenResult = await auth.currentUser.getIdTokenResult(true);
      const claims: CustomClaims = {
        orgId: tokenResult.claims.orgId as string | undefined,
        orgRole: tokenResult.claims.orgRole as any,
        role: tokenResult.claims.role as any,
        platform_admin: Boolean(tokenResult.claims.platform_admin),
        isOwner: Boolean(tokenResult.claims.isOwner || tokenResult.claims.orgRole === 'owner')
      };

      // 2. If claims are not yet set or need backend sync, call sync-claims
      if (!claims.orgId) {
        try {
          const syncRes = await apiFetch('/api/auth/sync-claims', {
            method: 'POST'
          });
          if (syncRes.ok) {
            const data = await syncRes.json();
            if (data.claims) {
              const freshTokenResult = await auth.currentUser.getIdTokenResult(true);
              const updatedClaims: CustomClaims = {
                orgId: freshTokenResult.claims.orgId as string | undefined || data.claims.orgId,
                orgRole: freshTokenResult.claims.orgRole as any || data.claims.orgRole,
                role: freshTokenResult.claims.role as any || data.claims.role,
                platform_admin: Boolean(freshTokenResult.claims.platform_admin || data.claims.platform_admin),
                isOwner: Boolean(freshTokenResult.claims.isOwner || data.claims.orgRole === 'owner')
              };
              setCustomClaims(updatedClaims);
              return updatedClaims;
            }
          }
        } catch (syncErr) {
          console.warn("⚠️ Claim sync request warning:", syncErr);
        }
      }

      setCustomClaims(claims);
      return claims;
    } catch (err) {
      console.error("⚠️ Failed to refresh claims:", err);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!auth) {
      setProfileStatus('unauthenticated');
      setProfileError(null);
      setIsAuthReady(true);
      return;
    }

    // Check for enterprise or social redirect result
    getRedirectResult(auth)
      .then(async (result) => {
        if (result?.user) {
          try {
            await apiFetch('/api/auth/sso/validate', {
              method: 'POST'
            });
            await result.user.getIdToken(true);
          } catch (syncErr) {
            console.warn("⚠️ Redirect auth synchronization note:", syncErr);
          }
        }
      })
      .catch((err) => {
        console.warn("⚠️ Redirect authentication result info:", err);
      });

    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      const nextUid = firebaseUser?.uid ?? null;
      const uidChanged = activeSessionRef.current.uid !== nextUid;

      if (!firebaseUser) {
        activeSessionRef.current = {
          uid: null,
          generation: activeSessionRef.current.generation + 1,
        };
        setUser(null);
        setProfile(null);
        setCustomClaims(null);
        setProfileStatus('unauthenticated');
        setProfileError(null);
        setIsAuthReady(true);
        return;
      }

      if (uidChanged) {
        activeSessionRef.current = {
          uid: nextUid,
          generation: activeSessionRef.current.generation + 1,
        };
        setProfile(null);
        setCustomClaims(null);
        setProfileStatus('loading');
        setProfileError(null);
        setIsAuthReady(false);
      }

      setUser(firebaseUser);

      const capturedGen = activeSessionRef.current.generation;
      try {
        const tokenResult = await firebaseUser.getIdTokenResult();
        if (
          activeSessionRef.current.uid !== nextUid ||
          activeSessionRef.current.generation !== capturedGen
        ) {
          return;
        }
        const claims: CustomClaims = {
          orgId: tokenResult.claims.orgId as string | undefined,
          orgRole: tokenResult.claims.orgRole as any,
          role: tokenResult.claims.role as any,
          platform_admin: Boolean(tokenResult.claims.platform_admin),
          isOwner: Boolean(tokenResult.claims.isOwner || tokenResult.claims.orgRole === 'owner')
        };
        setCustomClaims(claims);
      } catch (err: any) {
        if (
          activeSessionRef.current.uid !== nextUid ||
          activeSessionRef.current.generation !== capturedGen
        ) {
          return;
        }
        console.warn("⚠️ Initial claims inspection note:", err?.code || err?.message || 'Unknown claims error');
      }
    });

    return () => unsubscribe();
  }, []);

  const retryProfileSetup = useCallback(async () => {
    const activeUid = auth?.currentUser?.uid ?? null;
    if (!activeUid) return;
    activeSessionRef.current = {
      uid: activeUid,
      generation: activeSessionRef.current.generation + 1,
    };
    setProfile(null);
    setProfileStatus('loading');
    setProfileError(null);
    setIsAuthReady(false);
    setSetupAttemptNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!user) return;

    const expectedUid = user.uid;
    const attemptGeneration = activeSessionRef.current.generation;
    let isMounted = true;
    let hasReachedReady = false;
    let hasAttemptedAuxSync = false;
    const isAttemptActive = () =>
      isMounted &&
      activeSessionRef.current.uid === expectedUid &&
      activeSessionRef.current.generation === attemptGeneration &&
      Boolean(auth?.currentUser && auth.currentUser.uid === expectedUid);

    let unsubscribeProfile: (() => void) | null = null;

    const setupProfile = async () => {
      try {
        if (!isAttemptActive()) return;
        setProfileStatus('loading');
        setProfileError(null);

        const idToken =
          typeof user.getIdToken === 'function' ? await user.getIdToken() : null;
        if (!isAttemptActive()) return;

        const bootstrapResp = await apiFetch('/api/auth/bootstrap-profile', {
          method: 'POST',
          headers: idToken ? { Authorization: `Bearer ${idToken}` } : {},
          body: '{}',
        });
        if (!isAttemptActive()) return;

        if (!bootstrapResp.ok) {
          const errBody = await bootstrapResp.json().catch(() => ({}));
          if (!isAttemptActive()) return;
          const mappedErr = mapBootstrapFailure(bootstrapResp.status, errBody);
          setProfile(null);
          setProfileStatus(mappedErr.retryable ? 'retryable_error' : 'blocked');
          setProfileError(mappedErr);
          setIsAuthReady(true);
          return;
        }

        const userDocRef = doc(db, 'users', expectedUid);

        if (!isAttemptActive()) return;
        unsubscribeProfile = onSnapshot(
          userDocRef,
          { includeMetadataChanges: true },
          async (docSnap) => {
            if (!isAttemptActive()) return;
            const isFromCache = Boolean((docSnap as any)?.metadata?.fromCache);
            if (isFromCache) {
              // Never authorize readiness or run profile mutations/migrations from cache-backed snapshots
              return;
            }
            try {
              if (!docSnap.exists()) {
                setProfile(null);
                setProfileStatus('blocked');
                setProfileError({
                  code: 'PROFILE_NOT_FOUND',
                  message: 'Your account profile could not be found in Firestore.',
                  retryable: false,
                });
                setIsAuthReady(true);
                return;
              }

              const rawData = docSnap.data();
              const validation = validateAndNormalizeProfile(rawData, expectedUid);
              if (validation.ok === false) {
                setProfile(null);
                setProfileStatus('blocked');
                setProfileError({
                  code: validation.code,
                  message: validation.message,
                  retryable: false,
                });
                setIsAuthReady(true);
                return;
              }

              let data = validation.profile;

              // Restore standalone billingStartDate and Auth displayName/photoURL sync (once per attempt)
              if (!hasAttemptedAuxSync) {
                hasAttemptedAuxSync = true;
                const auxUpdates: Record<string, any> = {};
                if (!data.billingStartDate) {
                  auxUpdates.billingStartDate = data.createdAt || new Date().toISOString();
                }
                if (!data.displayName && user.displayName) {
                  auxUpdates.displayName = user.displayName;
                  auxUpdates.name = user.displayName;
                }
                if (user.photoURL && (!data.photoURL || !data.avatarUrl)) {
                  auxUpdates.photoURL = user.photoURL;
                  auxUpdates.avatarUrl = user.photoURL;
                }
                if (Object.keys(auxUpdates).length > 0) {
                  try {
                    await updateDoc(userDocRef, auxUpdates);
                    if (!isAttemptActive()) return;
                    data = { ...data, ...auxUpdates };
                  } catch (auxErr: any) {
                    console.warn("⚠️ Auxiliary profile sync skipped:", auxErr?.code || auxErr?.message || 'Write failed');
                    if (!isAttemptActive()) return;
                  }
                }
              }

            // Check if fields are missing
            if (!data.subscriptionStartDate || !data.nextRefreshDate || !data.billingCycle || !data.lastUsageResetDate || data.monthlyMinuteLimit === undefined) {
              const migratedFields = migrateLegacyUserFields(data);
              const planLimits = {
                free: { minutes: 60, thinking: 10 },
                pro: { minutes: 1200, thinking: 250 },
                team: { minutes: 5000, thinking: 1500 },
                enterprise: { minutes: 25000, thinking: 10000 }
              };
              const limits = planLimits[(data.plan || "free") as keyof typeof planLimits] || planLimits.free;

              const liveUpdateObj = {
                ...migratedFields,
                billingStartDate: migratedFields.subscriptionStartDate,
                lastResetDate: migratedFields.lastUsageResetDate,
                monthlyMinutesUsed: data.monthlyMinutesUsed ?? data.minutesUsed ?? 0,
                minuteTopupBalance: data.minuteTopupBalance ?? data.extraMinutes ?? 0,
                monthlyThinkingUsed: data.monthlyThinkingUsed ?? data.thinkingUsed ?? 0,
                thinkingTopupBalance: data.thinkingTopupBalance ?? 0
              };

              try {
                await updateDoc(userDocRef, liveUpdateObj);
                if (!isAttemptActive()) return;
                hasReachedReady = true;
                setProfile({
                  ...data,
                  ...liveUpdateObj,
                  monthlyMinuteLimit: data.monthlyMinuteLimit ?? limits.minutes,
                  monthlyThinkingLimit: data.monthlyThinkingLimit ?? limits.thinking
                });
                setProfileStatus('ready');
                setProfileError(null);
                setIsAuthReady(true);
              } catch (migErr: any) {
                console.warn("⚠️ Live migration client update failed; preserving existing profile:", migErr?.code || migErr?.message || 'Write failed');
                if (!isAttemptActive()) return;
                hasReachedReady = true;
                setProfile(data);
                setProfileStatus('ready');
                setProfileError(null);
                setIsAuthReady(true);
              }
              return;
            }

            // Check if usage reset is needed
            if (shouldResetUsage(data.nextRefreshDate)) {
              const advancedNextRefresh = getAdvancedRefreshDate(data.nextRefreshDate, data.billingCycle, data.plan);
              const resetPayload = {
                minutesUsed: 0,
                thinkingUsed: 0,
                monthlyMinutesUsed: 0,
                monthlyThinkingUsed: 0,
                nextRefreshDate: advancedNextRefresh.toISOString(),
                lastUsageResetDate: data.nextRefreshDate,
                lastResetDate: data.nextRefreshDate
              };
              try {
                await updateDoc(userDocRef, resetPayload);
                if (!isAttemptActive()) return;
                hasReachedReady = true;
                setProfile({
                  ...data,
                  ...resetPayload
                });
                setProfileStatus('ready');
                setProfileError(null);
                setIsAuthReady(true);
              } catch (resetErr: any) {
                console.warn("⚠️ Billing cycle reset update failed; preserving existing profile:", resetErr?.code || resetErr?.message || 'Write failed');
                if (!isAttemptActive()) return;
                hasReachedReady = true;
                setProfile(data);
                setProfileStatus('ready');
                setProfileError(null);
                setIsAuthReady(true);
              }
              return;
            }

            // CHECK FOR EXPIRY
            if (data.plan !== 'free' && data.plan !== 'guest' && data.planExpiresAt) {
              const expiry = new Date(data.planExpiresAt);
              if (expiry < new Date()) {
                const nowStr = new Date().toISOString();
                const nextRefreshFree = calculateNextRefreshDate(nowStr, 'monthly', 'free', data.createdAt || nowStr);
                const expiryPayload = {
                  billingCycle: 'monthly' as const,
                  subscriptionStartDate: data.createdAt || nowStr,
                  nextRefreshDate: nextRefreshFree.toISOString(),
                  planExpiresAt: nextRefreshFree.toISOString()
                };
                try {
                  await updateDoc(userDocRef, expiryPayload);
                  if (!isAttemptActive()) return;
                  hasReachedReady = true;
                  setProfile({
                    ...data,
                    ...expiryPayload
                  });
                  setProfileStatus('ready');
                  setProfileError(null);
                  setIsAuthReady(true);
                } catch (expErr: any) {
                  console.warn("⚠️ Plan expiry update failed; preserving existing profile:", expErr?.code || expErr?.message || 'Write failed');
                  if (!isAttemptActive()) return;
                  hasReachedReady = true;
                  setProfile(data);
                  setProfileStatus('ready');
                  setProfileError(null);
                  setIsAuthReady(true);
                }
                return;
              }
            }

            hasReachedReady = true;
            setProfile(data);
            setProfileStatus('ready');
            setProfileError(null);
            setIsAuthReady(true);
          } catch (snapshotProcessErr: any) {
            console.warn("⚠️ Profile snapshot processing error:", snapshotProcessErr?.code || snapshotProcessErr?.message || 'Unknown error');
            if (!isAttemptActive()) return;
            if (!hasReachedReady) {
              setProfile(null);
              setProfileStatus('retryable_error');
              setProfileError({
                code: 'PROFILE_SNAPSHOT_ERROR',
                message: 'Unable to load your profile. Please retry.',
                retryable: true,
              });
              setIsAuthReady(true);
            }
          }
        }, (error: any) => {
          if (!isAttemptActive()) return;
          if (auth.currentUser) {
            console.warn('⚠️ Profile listener notice:', error?.code || error?.message || 'Listener error');
          }
          if (!hasReachedReady) {
            setProfile(null);
            setProfileStatus('retryable_error');
            setProfileError({
              code: 'PROFILE_LISTENER_ERROR',
              message: 'Unable to connect to your profile. Please retry.',
              retryable: true,
            });
          }
          setIsAuthReady(true);
        });
      } catch (error: any) {
        console.warn('⚠️ Profile setup notice:', error?.code || error?.message || 'Setup error');
        if (!isAttemptActive()) return;
        setProfile(null);
        setProfileStatus('retryable_error');
        setProfileError({
          code: 'PROFILE_BOOTSTRAP_UNAVAILABLE',
          message: 'Unable to prepare your account profile right now. Please retry.',
          retryable: true,
        });
        setIsAuthReady(true);
      }
    };

    setupProfile();

    return () => {
      isMounted = false;
      if (unsubscribeProfile) {
        unsubscribeProfile();
        unsubscribeProfile = null;
      }
    };
  }, [user?.uid, setupAttemptNonce]);

  return (
    <FirebaseContext.Provider
      value={{
        user,
        profile,
        customClaims,
        isAuthReady,
        profileStatus,
        profileError,
        retryProfileSetup,
        refreshClaims,
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
};
