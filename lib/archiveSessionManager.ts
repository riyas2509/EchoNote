/**
 * lib/archiveSessionManager.ts
 *
 * EchoNote — Archive State & Hydration Session Isolation Module
 * Milestone 1 Closure: Authoritative Generation & Production Lifecycle
 *
 * Provides a single authoritative session-generation mechanism, synchronous
 * render-time account isolation, and manages the Firestore archive subscription
 * lifecycle for recordings and transcriptions.
 */

import { useState, useCallback, useRef, useEffect, type SetStateAction } from 'react';
import type { AudioToTextRecord, TextToAudioRecord, CallSummary, TranscriptSegment } from '../types.js';
import { AuthStatus } from '../types.js';
import { db, collection, query, where, orderBy, onSnapshot, handleFirestoreError, OperationType, serverTimestamp } from '../firebase.js';
import { saveRecordingArchiveViaApi } from './apiClient.js';

export interface ArchiveSessionState {
  currentUid: string | null;
  sessionGen: number;
  audioHistory: AudioToTextRecord[];
  textHistory: TextToAudioRecord[];
  loadingRecordings: boolean;
  recordingsLoaded: boolean;
  recordingsError: string | null;
  loadingTranscriptions: boolean;
  transcriptionsLoaded: boolean;
  transcriptionsError: string | null;
  selectedRecordId: string | null;
  selectedRecordType: 'audio' | 'text' | null;
  activeRecordId: string | null;
}

export interface RenderTimeArchiveData {
  audioHistory: AudioToTextRecord[];
  textHistory: TextToAudioRecord[];
  selectedRecordId: string | null;
  selectedRecordType: 'audio' | 'text' | null;
  activeRecordId: string | null;
  loadingRecordings: boolean;
  recordingsLoaded: boolean;
  recordingsError: string | null;
  loadingTranscriptions: boolean;
  transcriptionsLoaded: boolean;
  transcriptionsError: string | null;
  loadingArchive: boolean;
  archiveLoaded: boolean;
  archiveError: string | null;
}

const EMPTY_AUDIO: AudioToTextRecord[] = [];
const EMPTY_TEXT: TextToAudioRecord[] = [];

export function createInitialArchiveSessionState(initialUid: string | null = null): ArchiveSessionState {
  const isAuth = Boolean(initialUid);
  return {
    currentUid: initialUid,
    sessionGen: 1,
    audioHistory: [],
    textHistory: [],
    loadingRecordings: isAuth,
    recordingsLoaded: !isAuth,
    recordingsError: null,
    loadingTranscriptions: isAuth,
    transcriptionsLoaded: !isAuth,
    transcriptionsError: null,
    selectedRecordId: null,
    selectedRecordType: null,
    activeRecordId: null,
  };
}

/**
 * Evaluates whether the currently stored archive state belongs to the current authenticated UID.
 * If there is an identity mismatch (e.g. during an intermediate render when switching User A -> User B,
 * or when transitioning to guest/unauthenticated), returns an isolated empty archive state so that
 * previous-account data is NEVER exposed during render.
 */
export function getRenderTimeArchiveData(
  state: ArchiveSessionState,
  currentAuthenticatedUid: string | null
): RenderTimeArchiveData {
  const isAuthMatch = currentAuthenticatedUid !== null && state.currentUid === currentAuthenticatedUid;
  const isGuestMatch = currentAuthenticatedUid === null && state.currentUid === null;

  if (isAuthMatch) {
    return {
      audioHistory: state.audioHistory,
      textHistory: state.textHistory,
      selectedRecordId: state.selectedRecordId,
      selectedRecordType: state.selectedRecordType,
      activeRecordId: state.activeRecordId,
      loadingRecordings: state.loadingRecordings,
      recordingsLoaded: state.recordingsLoaded,
      recordingsError: state.recordingsError,
      loadingTranscriptions: state.loadingTranscriptions,
      transcriptionsLoaded: state.transcriptionsLoaded,
      transcriptionsError: state.transcriptionsError,
      loadingArchive: state.loadingRecordings,
      archiveLoaded: state.recordingsLoaded,
      archiveError: state.recordingsError,
    };
  }

  if (isGuestMatch) {
    return {
      audioHistory: state.audioHistory,
      textHistory: state.textHistory,
      selectedRecordId: state.selectedRecordId,
      selectedRecordType: state.selectedRecordType,
      activeRecordId: state.activeRecordId,
      loadingRecordings: false,
      recordingsLoaded: true,
      recordingsError: null,
      loadingTranscriptions: false,
      transcriptionsLoaded: true,
      transcriptionsError: null,
      loadingArchive: false,
      archiveLoaded: true,
      archiveError: null,
    };
  }

  // Identity mismatch (e.g., intermediate render during account transition from User A to User B,
  // or authenticated to guest/unauthenticated).
  // Strictly gate and isolate: never expose previous account data or selection.
  const isPendingAuth = currentAuthenticatedUid !== null;
  return {
    audioHistory: EMPTY_AUDIO,
    textHistory: EMPTY_TEXT,
    selectedRecordId: null,
    selectedRecordType: null,
    activeRecordId: null,
    loadingRecordings: isPendingAuth,
    recordingsLoaded: !isPendingAuth,
    recordingsError: null,
    loadingTranscriptions: isPendingAuth,
    transcriptionsLoaded: !isPendingAuth,
    transcriptionsError: null,
    loadingArchive: isPendingAuth,
    archiveLoaded: !isPendingAuth,
    archiveError: null,
  };
}

/**
 * Handles authenticated user identity transitions.
 * Pure state reducer helper.
 */
export function transitionArchiveUser(
  state: ArchiveSessionState,
  nextUid: string | null
): { state: ArchiveSessionState; transitioned: boolean } {
  if (state.currentUid === nextUid) {
    return { state, transitioned: false };
  }

  const nextGen = state.sessionGen + 1;
  const isAuth = Boolean(nextUid);

  return {
    transitioned: true,
    state: {
      currentUid: nextUid,
      sessionGen: nextGen,
      // Immediately clear previous user's records and selections
      audioHistory: [],
      textHistory: [],
      selectedRecordId: null,
      selectedRecordType: null,
      activeRecordId: null,
      // Reset hydration states for new session
      loadingRecordings: isAuth,
      recordingsLoaded: !isAuth,
      recordingsError: null,
      loadingTranscriptions: isAuth,
      transcriptionsLoaded: !isAuth,
      transcriptionsError: null,
    },
  };
}

/**
 * Handles recordings listener snapshot.
 * Ignored if callback sessionGen does not match current sessionGen.
 * Updates only recordings hydration.
 */
export function applyRecordingsSnapshot(
  state: ArchiveSessionState,
  sessionGen: number,
  records: AudioToTextRecord[]
): ArchiveSessionState {
  if (sessionGen !== state.sessionGen) {
    return state; // Stale callback from previous session dropped
  }
  return {
    ...state,
    audioHistory: records,
    loadingRecordings: false,
    recordingsLoaded: true,
    recordingsError: null,
  };
}

/**
 * Handles recordings listener error.
 * Ignored if callback sessionGen does not match current sessionGen.
 */
export function applyRecordingsError(
  state: ArchiveSessionState,
  sessionGen: number,
  errorMessage: string
): ArchiveSessionState {
  if (sessionGen !== state.sessionGen) {
    return state;
  }
  return {
    ...state,
    loadingRecordings: false,
    recordingsLoaded: true,
    recordingsError: errorMessage,
  };
}

/**
 * Handles transcriptions listener snapshot.
 * Ignored if callback sessionGen does not match current sessionGen.
 * Updates only transcriptions hydration.
 */
export function applyTranscriptionsSnapshot(
  state: ArchiveSessionState,
  sessionGen: number,
  records: TextToAudioRecord[]
): ArchiveSessionState {
  if (sessionGen !== state.sessionGen) {
    return state; // Stale callback from previous session dropped
  }
  return {
    ...state,
    textHistory: records,
    loadingTranscriptions: false,
    transcriptionsLoaded: true,
    transcriptionsError: null,
  };
}

/**
 * Handles transcriptions listener error.
 * Ignored if callback sessionGen does not match current sessionGen.
 */
export function applyTranscriptionsError(
  state: ArchiveSessionState,
  sessionGen: number,
  errorMessage: string
): ArchiveSessionState {
  if (sessionGen !== state.sessionGen) {
    return state;
  }
  return {
    ...state,
    loadingTranscriptions: false,
    transcriptionsLoaded: true,
    transcriptionsError: errorMessage,
  };
}

/**
 * Options for session-aware archive mutations.
 */
export interface ArchiveMutationOptions {
  expectedUid?: string | null;
  expectedSessionGen?: number;
}

/**
 * Applies an in-memory audioHistory mutation only if the expected UID and session generation
 * match the current state and authoritative generation.
 * Returns the updated state if valid, or the original state if stale/mismatched.
 */
export function applySessionAwareAudioMutation(
  state: ArchiveSessionState,
  expectedUid: string | null,
  expectedSessionGen: number,
  action: SetStateAction<AudioToTextRecord[]>
): { state: ArchiveSessionState; applied: boolean } {
  if (state.currentUid !== expectedUid || state.sessionGen !== expectedSessionGen) {
    return { state, applied: false };
  }
  const nextAudio = typeof action === 'function' ? action(state.audioHistory) : action;
  return {
    applied: true,
    state: {
      ...state,
      audioHistory: nextAudio,
    },
  };
}

/**
 * Applies an in-memory textHistory mutation only if the expected UID and session generation
 * match the current state and authoritative generation.
 * Returns the updated state if valid, or the original state if stale/mismatched.
 */
export function applySessionAwareTextMutation(
  state: ArchiveSessionState,
  expectedUid: string | null,
  expectedSessionGen: number,
  action: SetStateAction<TextToAudioRecord[]>
): { state: ArchiveSessionState; applied: boolean } {
  if (state.currentUid !== expectedUid || state.sessionGen !== expectedSessionGen) {
    return { state, applied: false };
  }
  const nextText = typeof action === 'function' ? action(state.textHistory) : action;
  return {
    applied: true,
    state: {
      ...state,
      textHistory: nextText,
    },
  };
}

/**
 * Production custom hook for archive state and synchronous render-time gating.
 * Owns the single authoritative session generation counter.
 */
export function useArchiveSession(currentAuthenticatedUid: string | null) {
  // Single authoritative generation counter across App and reducer
  const sessionGenRef = useRef(1);

  const [state, setState] = useState<ArchiveSessionState>(() =>
    createInitialArchiveSessionState(currentAuthenticatedUid)
  );

  // Synchronous render-time gating:
  // If the stored state does not belong to currentAuthenticatedUid,
  // return an isolated, safe view during render so stale data never renders.
  const visible = getRenderTimeArchiveData(state, currentAuthenticatedUid);

  const getSessionGen = useCallback(() => sessionGenRef.current, []);

  const transitionUser = useCallback((nextUid: string | null) => {
    let result = { transitioned: false, sessionGen: sessionGenRef.current };
    if (state.currentUid === nextUid) {
      return result;
    }

    sessionGenRef.current++;
    const nextGen = sessionGenRef.current;
    const isAuth = Boolean(nextUid);

    setState(prev => ({
      ...prev,
      currentUid: nextUid,
      sessionGen: nextGen,
      audioHistory: [],
      textHistory: [],
      selectedRecordId: null,
      selectedRecordType: null,
      activeRecordId: null,
      loadingRecordings: isAuth,
      recordingsLoaded: !isAuth,
      recordingsError: null,
      loadingTranscriptions: isAuth,
      transcriptionsLoaded: !isAuth,
      transcriptionsError: null,
    }));

    return { transitioned: true, sessionGen: nextGen };
  }, [state.currentUid]);

  const resetArchive = useCallback(() => {
    sessionGenRef.current++;
    const nextGen = sessionGenRef.current;
    setState(prev => ({
      ...prev,
      currentUid: null,
      sessionGen: nextGen,
      audioHistory: [],
      textHistory: [],
      selectedRecordId: null,
      selectedRecordType: null,
      activeRecordId: null,
      loadingRecordings: false,
      recordingsLoaded: true,
      recordingsError: null,
      loadingTranscriptions: false,
      transcriptionsLoaded: true,
      transcriptionsError: null,
    }));
    return { transitioned: true, sessionGen: nextGen };
  }, []);

  const applyRecordingsSuccess = useCallback((sessionGen: number, records: AudioToTextRecord[]) => {
    if (sessionGen !== sessionGenRef.current) return;
    setState(prev => {
      if (sessionGen !== prev.sessionGen) return prev;
      return {
        ...prev,
        audioHistory: records,
        loadingRecordings: false,
        recordingsLoaded: true,
        recordingsError: null,
      };
    });
  }, []);

  const applyRecordingsFailure = useCallback((sessionGen: number, errorMessage: string) => {
    if (sessionGen !== sessionGenRef.current) return;
    setState(prev => {
      if (sessionGen !== prev.sessionGen) return prev;
      return {
        ...prev,
        loadingRecordings: false,
        recordingsLoaded: true,
        recordingsError: errorMessage,
      };
    });
  }, []);

  const applyTranscriptionsSuccess = useCallback((sessionGen: number, records: TextToAudioRecord[]) => {
    if (sessionGen !== sessionGenRef.current) return;
    setState(prev => {
      if (sessionGen !== prev.sessionGen) return prev;
      return {
        ...prev,
        textHistory: records,
        loadingTranscriptions: false,
        transcriptionsLoaded: true,
        transcriptionsError: null,
      };
    });
  }, []);

  const applyTranscriptionsFailure = useCallback((sessionGen: number, errorMessage: string) => {
    if (sessionGen !== sessionGenRef.current) return;
    setState(prev => {
      if (sessionGen !== prev.sessionGen) return prev;
      return {
        ...prev,
        loadingTranscriptions: false,
        transcriptionsLoaded: true,
        transcriptionsError: errorMessage,
      };
    });
  }, []);

  const isSessionActive = useCallback(
    (expectedUid: string | null, expectedSessionGen: number): boolean => {
      return (
        sessionGenRef.current === expectedSessionGen &&
        state.currentUid === expectedUid
      );
    },
    [state.currentUid]
  );

  const mutateAudioHistory = useCallback(
    (
      expectedUid: string | null,
      expectedSessionGen: number,
      action: SetStateAction<AudioToTextRecord[]>
    ): boolean => {
      if (
        sessionGenRef.current !== expectedSessionGen ||
        state.currentUid !== expectedUid
      ) {
        return false;
      }
      setState(prev => {
        if (
          sessionGenRef.current !== expectedSessionGen ||
          prev.sessionGen !== expectedSessionGen ||
          prev.currentUid !== expectedUid
        ) {
          return prev;
        }
        return applySessionAwareAudioMutation(prev, expectedUid, expectedSessionGen, action).state;
      });
      return true;
    },
    [state.currentUid]
  );

  const mutateTextHistory = useCallback(
    (
      expectedUid: string | null,
      expectedSessionGen: number,
      action: SetStateAction<TextToAudioRecord[]>
    ): boolean => {
      if (
        sessionGenRef.current !== expectedSessionGen ||
        state.currentUid !== expectedUid
      ) {
        return false;
      }
      setState(prev => {
        if (
          sessionGenRef.current !== expectedSessionGen ||
          prev.sessionGen !== expectedSessionGen ||
          prev.currentUid !== expectedUid
        ) {
          return prev;
        }
        return applySessionAwareTextMutation(prev, expectedUid, expectedSessionGen, action).state;
      });
      return true;
    },
    [state.currentUid]
  );

  const setAudioHistory = useCallback(
    (
      action: SetStateAction<AudioToTextRecord[]>,
      options?: ArchiveMutationOptions
    ) => {
      if (options) {
        if (
          (options.expectedSessionGen !== undefined &&
            options.expectedSessionGen !== sessionGenRef.current) ||
          (options.expectedUid !== undefined &&
            options.expectedUid !== state.currentUid)
        ) {
          return;
        }
      }
      setState(prev => {
        if (options) {
          if (
            (options.expectedSessionGen !== undefined &&
              options.expectedSessionGen !== prev.sessionGen) ||
            (options.expectedUid !== undefined &&
              options.expectedUid !== prev.currentUid)
          ) {
            return prev;
          }
        }
        return {
          ...prev,
          audioHistory: typeof action === 'function' ? action(prev.audioHistory) : action,
        };
      });
    },
    [state.currentUid]
  );

  const setTextHistory = useCallback(
    (
      action: SetStateAction<TextToAudioRecord[]>,
      options?: ArchiveMutationOptions
    ) => {
      if (options) {
        if (
          (options.expectedSessionGen !== undefined &&
            options.expectedSessionGen !== sessionGenRef.current) ||
          (options.expectedUid !== undefined &&
            options.expectedUid !== state.currentUid)
        ) {
          return;
        }
      }
      setState(prev => {
        if (options) {
          if (
            (options.expectedSessionGen !== undefined &&
              options.expectedSessionGen !== prev.sessionGen) ||
            (options.expectedUid !== undefined &&
              options.expectedUid !== prev.currentUid)
          ) {
            return prev;
          }
        }
        return {
          ...prev,
          textHistory: typeof action === 'function' ? action(prev.textHistory) : action,
        };
      });
    },
    [state.currentUid]
  );

  const setSelectedRecordId = useCallback((id: string | null) => {
    setState(prev => ({ ...prev, selectedRecordId: id }));
  }, []);

  const setSelectedRecordType = useCallback((type: 'audio' | 'text' | null) => {
    setState(prev => ({ ...prev, selectedRecordType: type }));
  }, []);

  const setActiveRecordId = useCallback((id: string | null) => {
    setState(prev => ({ ...prev, activeRecordId: id }));
  }, []);

  const setLoadingRecordings = useCallback((loading: boolean) => {
    setState(prev => ({ ...prev, loadingRecordings: loading }));
  }, []);

  const setRecordingsLoaded = useCallback((loaded: boolean) => {
    setState(prev => ({ ...prev, recordingsLoaded: loaded }));
  }, []);

  const setRecordingsError = useCallback((error: string | null) => {
    setState(prev => ({ ...prev, recordingsError: error }));
  }, []);

  const setLoadingTranscriptions = useCallback((loading: boolean) => {
    setState(prev => ({ ...prev, loadingTranscriptions: loading }));
  }, []);

  const setTranscriptionsLoaded = useCallback((loaded: boolean) => {
    setState(prev => ({ ...prev, transcriptionsLoaded: loaded }));
  }, []);

  const setTranscriptionsError = useCallback((error: string | null) => {
    setState(prev => ({ ...prev, transcriptionsError: error }));
  }, []);

  const setLoadingArchive = useCallback((loading: boolean) => {
    setState(prev => ({ ...prev, loadingRecordings: loading }));
  }, []);

  const setArchiveLoaded = useCallback((loaded: boolean) => {
    setState(prev => ({ ...prev, recordingsLoaded: loaded }));
  }, []);

  const setArchiveError = useCallback((error: string | null) => {
    setState(prev => ({ ...prev, recordingsError: error }));
  }, []);

  return {
    // Render-time gated data
    audioHistory: visible.audioHistory,
    textHistory: visible.textHistory,
    selectedRecordId: visible.selectedRecordId,
    selectedRecordType: visible.selectedRecordType,
    activeRecordId: visible.activeRecordId,
    loadingRecordings: visible.loadingRecordings,
    recordingsLoaded: visible.recordingsLoaded,
    recordingsError: visible.recordingsError,
    loadingTranscriptions: visible.loadingTranscriptions,
    transcriptionsLoaded: visible.transcriptionsLoaded,
    transcriptionsError: visible.transcriptionsError,
    loadingArchive: visible.loadingArchive,
    archiveLoaded: visible.archiveLoaded,
    archiveError: visible.archiveError,

    // Authoritative session generation & metadata
    sessionGen: state.sessionGen,
    ownerUid: state.currentUid,
    getSessionGen,
    isSessionActive,

    // State mutators
    transitionUser,
    applyRecordingsSuccess,
    applyRecordingsFailure,
    applyTranscriptionsSuccess,
    applyTranscriptionsFailure,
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
  };
}

// ----------------------------------------------------------------------------
// Default Production Firestore Subscription Helpers
// ----------------------------------------------------------------------------

function defaultSubscribeRecordings(
  uid: string,
  onSuccess: (records: AudioToTextRecord[]) => void,
  onError: (error: any) => void
): () => void {
  const audioQuery = query(
    collection(db, 'recordings'),
    where('userId', '==', uid),
    orderBy('createdAt', 'desc')
  );
  return onSnapshot(
    audioQuery,
    (snapshot) => {
      const records = snapshot.docs.map(doc => doc.data() as AudioToTextRecord);
      onSuccess(records);
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, 'recordings', false);
      onError(err);
    }
  );
}

function defaultSubscribeTranscriptions(
  uid: string,
  onSuccess: (records: TextToAudioRecord[]) => void,
  onError: (error: any) => void
): () => void {
  const textQuery = query(
    collection(db, 'transcriptions'),
    where('userId', '==', uid),
    orderBy('createdAt', 'desc')
  );
  return onSnapshot(
    textQuery,
    (snapshot) => {
      const records = snapshot.docs.map(doc => doc.data() as TextToAudioRecord);
      onSuccess(records);
    },
    (err) => {
      handleFirestoreError(err, OperationType.LIST, 'transcriptions', false);
      onError(err);
    }
  );
}

export interface ArchiveLifecycleOptions {
  authStatus: AuthStatus;
  user: { uid: string } | null;
  subscribeRecordings?: (
    uid: string,
    onSuccess: (records: AudioToTextRecord[]) => void,
    onError: (error: any) => void
  ) => () => void;
  subscribeTranscriptions?: (
    uid: string,
    onSuccess: (records: TextToAudioRecord[]) => void,
    onError: (error: any) => void
  ) => () => void;
}

/**
 * Production custom hook used by App.tsx.
 * Orchestrates the real-time Firestore archive subscription lifecycle,
 * establishes a single authoritative generation mechanism, and manages
 * synchronous render-time isolation across account transitions.
 */
export function useArchiveLifecycle(options: ArchiveLifecycleOptions) {
  const { authStatus, user, subscribeRecordings, subscribeTranscriptions } = options;
  const currentAuthenticatedUid = (authStatus === AuthStatus.LOGGED_IN && user?.uid) ? user.uid : null;

  const session = useArchiveSession(currentAuthenticatedUid);
  const previousUserUidRef = useRef<string | null>(null);

  useEffect(() => {
    const isIdentityChange = previousUserUidRef.current !== currentAuthenticatedUid;
    previousUserUidRef.current = currentAuthenticatedUid;

    let sessionGenForSub = session.getSessionGen();

    if (isIdentityChange) {
      const transitionRes = session.transitionUser(currentAuthenticatedUid);
      sessionGenForSub = transitionRes.sessionGen;
    }

    if (authStatus === AuthStatus.LOGGED_IN && user?.uid) {
      let isSubscribed = true;
      const currentSessionGen = sessionGenForSub;

      session.setLoadingRecordings(true);
      session.setRecordingsLoaded(false);
      session.setRecordingsError(null);

      session.setLoadingTranscriptions(true);
      session.setTranscriptionsLoaded(false);
      session.setTranscriptionsError(null);

      const subRecordings = subscribeRecordings || defaultSubscribeRecordings;
      const subTranscriptions = subscribeTranscriptions || defaultSubscribeTranscriptions;

      const unsubscribeAudio = subRecordings(
        user.uid,
        (records) => {
          if (!isSubscribed || session.getSessionGen() !== currentSessionGen) return;
          session.applyRecordingsSuccess(currentSessionGen, records);
        },
        (err) => {
          if (!isSubscribed || session.getSessionGen() !== currentSessionGen) return;
          session.applyRecordingsFailure(currentSessionGen, err?.message || 'Failed to load recordings');
        }
      );

      const unsubscribeText = subTranscriptions(
        user.uid,
        (records) => {
          if (!isSubscribed || session.getSessionGen() !== currentSessionGen) return;
          session.applyTranscriptionsSuccess(currentSessionGen, records);
        },
        (err) => {
          if (!isSubscribed || session.getSessionGen() !== currentSessionGen) return;
          session.applyTranscriptionsFailure(currentSessionGen, err?.message || 'Failed to load transcriptions');
        }
      );

      return () => {
        isSubscribed = false;
        unsubscribeAudio();
        unsubscribeText();
      };
    } else {
      session.resetArchive();
    }
  }, [authStatus, user?.uid, currentAuthenticatedUid]);

  return session;
}

// ----------------------------------------------------------------------------
// Production Asynchronous Archive Mutation Orchestrations
// ----------------------------------------------------------------------------

export function sanitize(obj: any): any {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitize);

  const newObj: any = {};
  Object.keys(obj).forEach(key => {
    if (obj[key] !== undefined) {
      newObj[key] = sanitize(obj[key]);
    }
  });
  return newObj;
}

export interface SaveAudioRecordParams {
  record: AudioToTextRecord;
  authStatus: AuthStatus;
  user: { uid: string; displayName?: string | null; email?: string | null } | null;
  userProfile?: { displayName?: string | null; email?: string | null } | null;
  currentOrg?: { id: string; name: string } | null;
  archiveSession: {
    getSessionGen: () => number;
    mutateAudioHistory: (
      expectedUid: string | null,
      expectedSessionGen: number,
      action: SetStateAction<AudioToTextRecord[]>
    ) => boolean;
    setAudioHistory: (action: SetStateAction<AudioToTextRecord[]>) => void;
  };
  persistRecord?: (recordId: string, recordWithUid: AudioToTextRecord) => Promise<void>;
  logProjectActivity?: (projectId: string, actionType: any, description: string) => Promise<void>;
  logAction?: (orgId: string, payload: any) => Promise<void>;
}

/**
 * Production orchestration for saving an audio record to Firestore and archive.
 * Captures session generation before persistence, verifies session state before
 * in-memory mutation, and guarantees no stale activity side effects occur.
 */
export async function executeSaveAudioRecord(params: SaveAudioRecordParams): Promise<{
  applied: boolean;
  savedRecord?: AudioToTextRecord;
  staleDiscarded?: boolean;
}> {
  const {
    record,
    authStatus,
    user,
    userProfile,
    currentOrg,
    archiveSession,
    persistRecord,
    logProjectActivity,
    logAction,
  } = params;

  // GUEST MODE: Do not save to Firestore
  if (authStatus === AuthStatus.GUEST || (typeof localStorage !== 'undefined' && localStorage.getItem('guest') === 'true')) {
    archiveSession.setAudioHistory((prev) => [record, ...prev]);
    return { applied: true, savedRecord: record };
  }

  if (authStatus === AuthStatus.LOGGED_IN && user) {
    // 1. Capture authenticated UID and authoritative archive session generation before async persistence
    const opUid = user.uid;
    const opGen = archiveSession.getSessionGen();

    const groupName = record.group || 'General';
    // SEC-04 Step 2B.1: Preserve valid explicit projectId; never silently infer from group name
    const explicitProjectId = (record.projectId && typeof record.projectId === 'string' && record.projectId.trim() && record.projectId.trim() !== 'general')
      ? record.projectId.trim()
      : null;
    // Audio-only durable upload has already created the canonical recording and
    // bound its project association. The archive update route intentionally
    // does not accept projectId mutations, so do not resend that create-only
    // field when saving the completed transcript projection.
    const durableUploadAlreadyPersisted =
      typeof (record as any)._durableRecordingId === 'string' &&
      (record as any)._durableRecordingId === record.id;

    const transcriptText = record.transcript
      ? record.transcript.map(s => s.text).join(' ')
      : (record.transcriptText || '');
    const speakers = record.transcript
      ? Array.from(new Set(record.transcript.map(s => s.speaker)))
      : (record.speakers || []);

    const isDurablePending =
      Boolean(record.ingestionJobId) ||
      record.status === 'processing' ||
      record.status === 'pending';

    const recordWithUid = sanitize({
      ...record,
      userId: user.uid,
      group: groupName,
      projectId: explicitProjectId,
      storagePath: record.storagePath || `recordings/${user.uid}/${record.id}/${record.fileName || 'audio.webm'}`,
      createdAt: record.createdAt || (typeof serverTimestamp === 'function' ? serverTimestamp() : new Date().toISOString()),
      transcriptText,
      speakers,
      status: isDurablePending ? (record.status || 'processing') : 'completed',
      ingestionJobId: record.ingestionJobId ?? null,
      uploadSessionId: record.uploadSessionId ?? null,
      ingestionStatus: record.ingestionStatus ?? null,
      contentHash: record.contentHash || null,
      fileSize: record.fileSize || null,
      summary: record.selectedModules?.includes('summary') ? record.summary : null,
      strategicAnalysis: record.selectedModules?.includes('strategy') ? record.strategicAnalysis : null,
      meetingIntelligence: record.selectedModules?.includes('meeting') ? record.meetingIntelligence : null,
      executionTracker: record.selectedModules?.includes('execution') ? record.executionTracker : null,
      calendarReminders: record.selectedModules?.includes('reminders') ? record.calendarReminders : null,
      unifiedIntelligence: record.selectedModules && record.selectedModules.length > 0 ? record.unifiedIntelligence : null
    });

    let savedRecordForState: AudioToTextRecord = recordWithUid;

    try {
      if (persistRecord) {
        await persistRecord(record.id, recordWithUid);
      } else {
        const archivePayload: Record<string, any> = isDurablePending
          ? {
              ...(recordWithUid.fileName !== undefined ? { fileName: recordWithUid.fileName } : {}),
              ...(recordWithUid.bookmarks !== undefined ? { bookmarks: recordWithUid.bookmarks } : {}),
              ...(recordWithUid.readStatus !== undefined ? { readStatus: recordWithUid.readStatus } : {}),
              ...(recordWithUid.speakerMap !== undefined ? { speakerMap: recordWithUid.speakerMap } : {}),
              ...(recordWithUid.group !== undefined ? { group: recordWithUid.group } : {}),
              ...(recordWithUid.selectedModules !== undefined ? { selectedModules: recordWithUid.selectedModules } : {}),
            }
          : {
              id: record.id,
              ...(recordWithUid.fileName !== undefined ? { fileName: recordWithUid.fileName } : {}),
              ...(recordWithUid.date !== undefined ? { date: recordWithUid.date } : {}),
              ...(recordWithUid.sourceType !== undefined ? { sourceType: recordWithUid.sourceType } : {}),
              ...(recordWithUid.duration !== undefined ? { duration: recordWithUid.duration } : {}),
              ...(recordWithUid.group !== undefined ? { group: recordWithUid.group } : {}),
              ...(!durableUploadAlreadyPersisted && explicitProjectId !== undefined
                ? { projectId: explicitProjectId }
                : {}),
              ...(recordWithUid.bookmarks !== undefined ? { bookmarks: recordWithUid.bookmarks } : {}),
              ...(recordWithUid.readStatus !== undefined ? { readStatus: recordWithUid.readStatus } : {}),
              ...(recordWithUid.speakerMap !== undefined ? { speakerMap: recordWithUid.speakerMap } : {}),
              ...(recordWithUid.selectedModules !== undefined ? { selectedModules: recordWithUid.selectedModules } : {}),
              ...(recordWithUid.mimeType !== undefined ? { mimeType: recordWithUid.mimeType } : {}),
            };
        const apiRes = await saveRecordingArchiveViaApi(record.id, {
          record: archivePayload,
          mode: 'merge',
          allowCreate: !isDurablePending,
          ...(isDurablePending && record.lifecycleId ? { expectedLifecycleId: record.lifecycleId } : {}),
        });
        if (!apiRes.ok) {
          throw new Error(apiRes.error || 'Failed to save recording via server-authoritative archive API.');
        }
        const serverLifecycleId = apiRes.data?.recording?.lifecycleId;
        if (typeof serverLifecycleId === 'string' && serverLifecycleId.trim().length > 0) {
          savedRecordForState = {
            ...recordWithUid,
            lifecycleId: serverLifecycleId.trim(),
          };
        }
      }

      // 2. Verify that the UID and session generation still match the active session before mutating in-memory archive
      const applied = archiveSession.mutateAudioHistory(opUid, opGen, (prev) => [
        savedRecordForState,
        ...prev.filter(item => item.id !== record.id)
      ]);

      if (!applied) {
        return { applied: false, staleDiscarded: true };
      }

      // 3. Side effects only run if session is still active
      if (explicitProjectId && logProjectActivity) {
        const uName = userProfile?.displayName || user.displayName || user.email?.split('@')[0] || 'Someone';
        await logProjectActivity(
          explicitProjectId,
          'upload_file',
          `${uName} uploaded recording "${record.fileName || 'Audio'}"`
        );
      }

      if (currentOrg && logAction) {
        await logAction(currentOrg.id, {
          action: 'Transcript Generated',
          actor: user.email || 'Someone',
          project: groupName,
          details: `Completed AI Transcription for recording "${record.fileName || 'Audio'}" (${record.transcript?.length || 0} lines transcribed).`,
          organizationName: currentOrg.name
        });
      }

      return { applied: true, savedRecord: savedRecordForState };
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `recordings/${record.id}`);
      throw error;
    }
  }

  return { applied: false };
}

export interface SummarizeTranscriptParams {
  recordId: string;
  audioHistory: AudioToTextRecord[];
  authStatus: AuthStatus;
  user: { uid: string } | null;
  plan: string;
  archiveSession: {
    getSessionGen: () => number;
    isSessionActive: (expectedUid: string | null, expectedGen: number) => boolean;
  };
  checkThinkingLimit: () => boolean;
  summarizeTranscriptFn: (transcript: TranscriptSegment[], plan: string) => Promise<CallSummary>;
  incrementThinkingUsage?: () => Promise<void>;
  updateAudioRecordFn: (updated: AudioToTextRecord) => Promise<void>;
  addToast?: (title: string, message: string, type: 'info' | 'success' | 'error') => void;
}

/**
 * Production orchestration for AI transcript summarization.
 * Prevents stale asynchronous summarization responses from updating
 * archive state across account transitions or logouts.
 */
export async function executeSummarizeTranscript(params: SummarizeTranscriptParams): Promise<{
  applied: boolean;
  summary?: CallSummary;
  staleDiscarded?: boolean;
}> {
  const {
    recordId,
    audioHistory,
    authStatus,
    user,
    plan,
    archiveSession,
    checkThinkingLimit,
    summarizeTranscriptFn,
    incrementThinkingUsage,
    updateAudioRecordFn,
    addToast,
  } = params;

  const record = audioHistory.find(r => r.id === recordId);
  if (!record || !record.transcript) {
    if (addToast) addToast('AI Action', 'No transcript found to summarize.', 'error');
    return { applied: false };
  }

  if (!checkThinkingLimit()) {
    return { applied: false };
  }

  const opUid = (authStatus === AuthStatus.LOGGED_IN && user?.uid) ? user.uid : null;
  const opGen = archiveSession.getSessionGen();

  if (addToast) addToast('AI Action', 'Summarizing transcript...', 'info');

  try {
    const summary = await summarizeTranscriptFn(record.transcript, plan);
    if (incrementThinkingUsage) {
      await incrementThinkingUsage();
    }

    // Guard against stale asynchronous AI summarization finishing after account change
    if (!archiveSession.isSessionActive(opUid, opGen)) {
      return { applied: false, staleDiscarded: true };
    }

    await updateAudioRecordFn({ ...record, summary });
    if (addToast) addToast('AI Action', 'Summary updated successfully!', 'success');
    return { applied: true, summary };
  } catch (error) {
    if (addToast) addToast('AI Action', 'Failed to summarize transcript.', 'error');
    throw error;
  }
}
