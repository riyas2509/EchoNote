import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { UsageStats, UserProfile, AuthStatus, AppWorkflow, AppNotification, SearchHistoryEntry } from '../types';
import { formatRefreshDate } from '../lib/usageUtils';
import {
  getSearchHistory,
  recordSearchHistory,
  deleteSearchHistoryEntry,
  clearSearchHistory,
} from '../lib/apiClient';
import {
  GLOBAL_SEARCH_HISTORY_LIMIT,
  isSearchHistoryAuthenticated,
  upsertGlobalSearchHistoryEntry,
  removeGlobalSearchHistoryEntry,
  getNextSearchHistoryIndex,
  formatSearchHistoryRelativeTime,
  formatSearchHistoryFilterSummary,
  deriveGlobalSearchHistoryUiState,
} from '../lib/globalSearchHistory';

interface TopbarProps {
  usageStats: UsageStats;
  userProfile?: UserProfile;
  authStatus: AuthStatus;
  onLogout: () => void;
  onOpenSettings: () => void;
  onOpenUpgrade?: () => void;
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  onRestoreSearchHistory?: (entry: SearchHistoryEntry) => void;
  showSearch?: boolean;
  selectedProjectName?: string | null;
  onSelectProjectName?: (projectName: string | null) => void;
  currentWorkflow?: AppWorkflow;
  onNavigateWorkflow?: (workflow: AppWorkflow) => void;
  onOpenOnboarding?: () => void;
  onOpenDemo?: () => void;
  onToggleSidebar?: () => void;
  notifications?: AppNotification[];
  onMarkNotificationRead?: (id: string) => void;
  onClearNotifications?: () => void;
}

const Topbar: React.FC<TopbarProps> = ({ 
  usageStats, userProfile, authStatus, onLogout, onOpenSettings, onOpenUpgrade, searchQuery, onSearchChange, onRestoreSearchHistory, showSearch = true,
  selectedProjectName, onSelectProjectName, currentWorkflow, onNavigateWorkflow, onOpenOnboarding, onOpenDemo, onToggleSidebar, notifications = [], onMarkNotificationRead, onClearNotifications
}) => {
  const isFreePlan = (userProfile?.plan || usageStats.plan) === 'free';
  const [showNotifications, setShowNotifications] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);

  // Persistent Global Search History state (Req 10)
  const [showSearchDropdown, setShowSearchDropdown] = useState(false);
  const [showMobileSearchSheet, setShowMobileSearchSheet] = useState(false);
  const [searchHistory, setSearchHistory] = useState<SearchHistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyFeedback, setHistoryFeedback] = useState<string | null>(null);
  const [activeHistoryIndex, setActiveHistoryIndex] = useState(-1);
  const [deletingHistoryId, setDeletingHistoryId] = useState<string | null>(null);
  const [isClearingHistory, setIsClearingHistory] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  const searchContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const mobileSearchButtonRef = useRef<HTMLButtonElement>(null);
  const mobileSearchInputRef = useRef<HTMLInputElement>(null);
  const profileButtonRef = useRef<HTMLButtonElement>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const accountEpochRef = useRef<string>(`${authStatus}:${userProfile?.uid || ''}`);

  const isAuthenticated = isSearchHistoryAuthenticated(authStatus, userProfile);

  const showTimedFeedback = useCallback((message: string) => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
    }
    setHistoryFeedback(message);
    feedbackTimerRef.current = setTimeout(() => {
      setHistoryFeedback(null);
      feedbackTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  // Strict account/session cleanup on logout or account switch
  useEffect(() => {
    accountEpochRef.current = `${authStatus}:${userProfile?.uid || ''}`;
    setSearchHistory([]);
    setLoadingHistory(false);
    setHistoryError(null);
    setHistoryFeedback(null);
    setShowSearchDropdown(false);
    setShowMobileSearchSheet(false);
    setShowClearConfirm(false);
    setActiveHistoryIndex(-1);
    setDeletingHistoryId(null);
    setIsClearingHistory(false);
  }, [authStatus, userProfile?.uid]);

  const fetchGlobalSearchHistory = useCallback(async () => {
    if (!isSearchHistoryAuthenticated(authStatus, userProfile)) return;
    const callEpoch = accountEpochRef.current;
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const res = await getSearchHistory({ limit: GLOBAL_SEARCH_HISTORY_LIMIT });
      if (accountEpochRef.current !== callEpoch) return;
      if (res.ok && res.data) {
        setSearchHistory(Array.isArray(res.data.entries) ? res.data.entries : []);
      } else {
        setHistoryError(res.error || 'Failed to load recent searches.');
      }
    } catch {
      if (accountEpochRef.current !== callEpoch) return;
      setHistoryError('Unable to load recent searches.');
    } finally {
      if (accountEpochRef.current === callEpoch) {
        setLoadingHistory(false);
      }
    }
  }, [authStatus, userProfile?.uid]);

  useEffect(() => {
    if (!showNotifications && !showProfileMenu && !showSearchDropdown && !showMobileSearchSheet) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.notification-container')) {
        setShowNotifications(false);
      }
      if (!target.closest('.profile-menu-container')) {
        setShowProfileMenu(false);
      }
      if (!target.closest('.global-search-container')) {
        setShowSearchDropdown(false);
        setShowClearConfirm(false);
        setActiveHistoryIndex(-1);
      }
      if (!target.closest('.mobile-search-container')) {
        setShowMobileSearchSheet(false);
        setShowClearConfirm(false);
        setActiveHistoryIndex(-1);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showNotifications, showProfileMenu, showSearchDropdown, showMobileSearchSheet]);

  // Escape key dismissal and focus restoration for Mobile Search Sheet
  useEffect(() => {
    if (!showMobileSearchSheet) return;
    const handleMobileSearchKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowMobileSearchSheet(false);
        setShowClearConfirm(false);
        setActiveHistoryIndex(-1);
        mobileSearchButtonRef.current?.focus();
      }
    };
    document.addEventListener('keydown', handleMobileSearchKeyDown);
    return () => document.removeEventListener('keydown', handleMobileSearchKeyDown);
  }, [showMobileSearchSheet]);

  // Escape key dismissal and focus restoration for Profile Menu
  useEffect(() => {
    if (!showProfileMenu) return;
    const handleProfileKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowProfileMenu(false);
        profileButtonRef.current?.focus();
      }
    };
    document.addEventListener('keydown', handleProfileKeyDown);
    return () => document.removeEventListener('keydown', handleProfileKeyDown);
  }, [showProfileMenu]);

  const historyUiState = deriveGlobalSearchHistoryUiState({
    isAuthenticated,
    loading: loadingHistory,
    error: historyError,
    entries: searchHistory,
    searchQuery: searchQuery || '',
  });

  const openSearchDropdown = () => {
    setShowSearchDropdown(true);
    setShowMobileSearchSheet(false);
    setShowClearConfirm(false);
    if (isAuthenticated && !loadingHistory) {
      fetchGlobalSearchHistory();
    }
  };

  const closeSearchDropdown = () => {
    setShowSearchDropdown(false);
    setShowClearConfirm(false);
    setActiveHistoryIndex(-1);
  };

  const openMobileSearchSheet = () => {
    setShowMobileSearchSheet(true);
    setShowSearchDropdown(false);
    setShowNotifications(false);
    setShowProfileMenu(false);
    setShowClearConfirm(false);
    if (isAuthenticated && !loadingHistory) {
      fetchGlobalSearchHistory();
    }
    setTimeout(() => mobileSearchInputRef.current?.focus(), 20);
  };

  const closeMobileSearchSheet = () => {
    setShowMobileSearchSheet(false);
    setShowClearConfirm(false);
    setActiveHistoryIndex(-1);
  };

  const persistGlobalQuery = async (
    queryToRecord: string,
    scope: 'global' | 'project' = 'global',
    projectId: string | null = null,
    filters?: SearchHistoryEntry['filters']
  ) => {
    if (!isSearchHistoryAuthenticated(authStatus, userProfile)) return;
    const callEpoch = accountEpochRef.current;
    try {
      const res = await recordSearchHistory({
        query: queryToRecord,
        scope,
        projectId,
        filters,
      });
      if (accountEpochRef.current !== callEpoch) return;
      if (res.ok && res.data?.entry) {
        setSearchHistory((prev) => upsertGlobalSearchHistoryEntry(prev, res.data!.entry));
      }
    } catch {
      // Non-fatal: history persistence errors must not break search workflow
    }
  };

  const handleSelectHistoryEntry = (entry: SearchHistoryEntry) => {
    onSearchChange?.(entry.query);
    if (entry.scope === 'project' && entry.projectId && onRestoreSearchHistory) {
      onRestoreSearchHistory(entry);
    } else {
      onRestoreSearchHistory?.(entry);
      if (onNavigateWorkflow && currentWorkflow !== AppWorkflow.HISTORY) {
        onNavigateWorkflow(AppWorkflow.HISTORY);
      }
    }
    closeSearchDropdown();
    closeMobileSearchSheet();
    persistGlobalQuery(entry.query, entry.scope || 'global', entry.projectId || null, entry.filters);
  };

  const handleDeleteHistoryItem = async (e: React.MouseEvent, entryId: string) => {
    e.stopPropagation();
    e.preventDefault();
    if (!isAuthenticated || deletingHistoryId || isClearingHistory) return;
    const callEpoch = accountEpochRef.current;
    setDeletingHistoryId(entryId);
    setHistoryError(null);
    try {
      const res = await deleteSearchHistoryEntry(entryId);
      if (accountEpochRef.current !== callEpoch) return;
      if (res.ok) {
        setSearchHistory((prev) => removeGlobalSearchHistoryEntry(prev, entryId));
        setActiveHistoryIndex(-1);
        showTimedFeedback('Removed from search history.');
      } else {
        setHistoryError(res.error || 'Failed to delete search history entry.');
      }
    } catch {
      if (accountEpochRef.current !== callEpoch) return;
      setHistoryError('Unable to delete search history entry.');
    } finally {
      if (accountEpochRef.current === callEpoch) {
        setDeletingHistoryId(null);
      }
    }
  };

  const handleClearAllHistory = async () => {
    if (!isAuthenticated || isClearingHistory) return;
    const callEpoch = accountEpochRef.current;
    setIsClearingHistory(true);
    setHistoryError(null);
    try {
      const res = await clearSearchHistory();
      if (accountEpochRef.current !== callEpoch) return;
      if (res.ok) {
        setSearchHistory([]);
        setShowClearConfirm(false);
        setActiveHistoryIndex(-1);
        showTimedFeedback('Search history cleared.');
      } else {
        setShowClearConfirm(false);
        setHistoryError(res.error || 'Failed to clear search history.');
      }
    } catch {
      if (accountEpochRef.current !== callEpoch) return;
      setShowClearConfirm(false);
      setHistoryError('Unable to clear search history.');
    } finally {
      if (accountEpochRef.current === callEpoch) {
        setIsClearingHistory(false);
      }
    }
  };

  const handleGlobalSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if ((showSearchDropdown || showMobileSearchSheet) && activeHistoryIndex >= 0 && historyUiState.visibleEntries[activeHistoryIndex]) {
      handleSelectHistoryEntry(historyUiState.visibleEntries[activeHistoryIndex]);
      return;
    }
    const trimmed = searchQuery?.trim();
    if (!trimmed) return;
    if (onNavigateWorkflow && currentWorkflow !== AppWorkflow.HISTORY) {
      onNavigateWorkflow(AppWorkflow.HISTORY);
    }
    closeSearchDropdown();
    closeMobileSearchSheet();
    persistGlobalQuery(trimmed, 'global');
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!showSearchDropdown) {
        openSearchDropdown();
      }
      if (historyUiState.visibleEntries.length > 0) {
        setActiveHistoryIndex((prev) =>
          getNextSearchHistoryIndex(prev, e.key as 'ArrowDown' | 'ArrowUp', historyUiState.visibleEntries.length)
        );
      }
      return;
    }

    if ((e.key === 'Home' || e.key === 'End') && showSearchDropdown && historyUiState.visibleEntries.length > 0) {
      e.preventDefault();
      setActiveHistoryIndex(
        getNextSearchHistoryIndex(activeHistoryIndex, e.key, historyUiState.visibleEntries.length)
      );
      return;
    }

    if (e.key === 'Enter' && showSearchDropdown && activeHistoryIndex >= 0 && historyUiState.visibleEntries[activeHistoryIndex]) {
      e.preventDefault();
      handleSelectHistoryEntry(historyUiState.visibleEntries[activeHistoryIndex]);
      return;
    }

    if (e.key === 'Escape' && (showSearchDropdown || showClearConfirm)) {
      e.preventDefault();
      closeSearchDropdown();
    }
  };

  const unreadCount = notifications.filter(n => !n.isRead).length;

  const planButtonLabel = (() => {
    const plan = (userProfile?.plan || usageStats.plan || 'free').toLowerCase();
    if (plan === 'pro' || plan === 'team') {
      return 'Manage Plan';
    } else if (plan === 'enterprise') {
      return 'Manage Enterprise';
    } else {
      return 'Upgrade';
    }
  })();

  const renderSearchHistoryPanel = (isMobile: boolean = false) => (
    <>
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-100 bg-slate-50/70">
        <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500">
          <i className="fa-solid fa-clock-rotate-left text-indigo-500 text-[11px]" aria-hidden="true"></i>
          <span>Recent Searches</span>
        </div>

        {historyUiState.canClearAll && (
          <div>
            {showClearConfirm ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-rose-600">Clear all?</span>
                <button
                  type="button"
                  disabled={isClearingHistory}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleClearAllHistory}
                  className="text-[11px] font-bold text-rose-700 hover:underline disabled:opacity-50 py-1 px-1"
                >
                  {isClearingHistory ? 'Clearing...' : 'Yes, Clear'}
                </button>
                <button
                  type="button"
                  disabled={isClearingHistory}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setShowClearConfirm(false)}
                  className="text-[11px] font-bold text-slate-500 hover:underline disabled:opacity-50 py-1 px-1"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setShowClearConfirm(true)}
                className="text-[11px] font-semibold text-slate-400 hover:text-rose-600 transition-colors flex items-center gap-1 py-1"
              >
                <i className="fa-solid fa-trash-can text-[10px]" aria-hidden="true"></i>
                <span>Clear history</span>
              </button>
            )}
          </div>
        )}
      </div>

      {historyFeedback && (
        <div
          role="status"
          aria-live="polite"
          className="px-4 py-1.5 bg-emerald-50 border-b border-emerald-100 flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700"
        >
          <i className="fa-solid fa-circle-check text-[11px]" aria-hidden="true"></i>
          <span>{historyFeedback}</span>
        </div>
      )}

      {historyError && historyUiState.hasAnyHistory && (
        <div className="px-4 py-2 bg-rose-50 border-b border-rose-100 flex items-center justify-between gap-2 text-[11px] text-rose-700">
          <span className="truncate">{historyError}</span>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => fetchGlobalSearchHistory()}
            className="font-bold hover:underline shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      <div className={`${isMobile ? 'max-h-[50vh]' : 'max-h-72'} overflow-y-auto custom-scrollbar`}>
        {historyUiState.status === 'unauthenticated' ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            Sign in to save and revisit your recent searches.
          </div>
        ) : historyUiState.status === 'loading' ? (
          <div className="px-4 py-6 flex items-center justify-center gap-2 text-xs text-slate-500">
            <i className="fa-solid fa-spinner fa-spin text-indigo-500" aria-hidden="true"></i>
            <span>Loading recent searches...</span>
          </div>
        ) : historyUiState.status === 'error' ? (
          <div className="px-4 py-5 text-center space-y-2">
            <p className="text-xs text-rose-600 font-medium">{historyUiState.error}</p>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => fetchGlobalSearchHistory()}
              className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-bold transition-colors"
            >
              Retry
            </button>
          </div>
        ) : historyUiState.status === 'empty' ? (
          <div className="px-4 py-6 text-center text-xs text-slate-400 space-y-1">
            <p className="font-semibold text-slate-600">No recent searches yet</p>
            <p>Press Enter after typing a search to save it here.</p>
          </div>
        ) : historyUiState.status === 'no_matches' ? (
          <div className="px-4 py-5 text-center text-xs text-slate-500 space-y-1">
            <p className="font-semibold text-slate-700">
              No recent searches match &ldquo;{searchQuery?.trim()}&rdquo;
            </p>
            <p className="text-slate-400">Press Enter to search and save this query.</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {historyUiState.visibleEntries.map((entry, idx) => {
              const isActive = idx === activeHistoryIndex;
              const isDeleting = deletingHistoryId === entry.id;
              const relativeTime = formatSearchHistoryRelativeTime(entry.lastUsedAt);
              const filterSummary = formatSearchHistoryFilterSummary(entry.filters);
              const isProjectScope = entry.scope === 'project';
              return (
                <div
                  key={entry.id}
                  className={`flex items-center justify-between gap-2 px-3 ${isMobile ? 'py-2.5' : 'py-2'} transition-colors ${
                    isActive ? 'bg-indigo-50 text-indigo-950' : 'hover:bg-slate-50 text-slate-700'
                  }`}
                >
                  <button
                    id={`${isMobile ? 'mobile' : 'global'}-search-history-option-${entry.id}`}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveHistoryIndex(idx)}
                    onClick={() => handleSelectHistoryEntry(entry)}
                    className={`flex-1 min-w-0 flex flex-col gap-0.5 text-left py-1 px-1 rounded focus:outline-none ${isMobile ? 'min-h-[40px] justify-center' : ''}`}
                  >
                    <div className="flex items-center gap-2 min-w-0 w-full">
                      <i
                        className={`fa-solid fa-magnifying-glass text-[11px] shrink-0 ${
                          isActive ? 'text-indigo-600' : 'text-slate-400'
                        }`}
                        aria-hidden="true"
                      ></i>
                      <span className="text-xs font-semibold truncate">{entry.query}</span>
                      {relativeTime && (
                        <span className="text-[10px] text-slate-400 ml-auto shrink-0">
                          {relativeTime}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 pl-[19px] flex-wrap min-w-0">
                      {isProjectScope ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-100 px-1.5 py-0.5 rounded max-w-[160px] truncate">
                          <i className="fa-solid fa-folder text-[9px] shrink-0" aria-hidden="true"></i>
                          <span className="truncate">{entry.projectName || 'Project'}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded shrink-0">
                          <i className="fa-solid fa-layer-group text-[9px] shrink-0" aria-hidden="true"></i>
                          <span>Archive</span>
                        </span>
                      )}
                      {!isProjectScope && entry.projectName && (
                        <span className="text-[10px] font-bold bg-indigo-50 text-indigo-700 px-1.5 py-0.5 rounded max-w-[120px] truncate">
                          {entry.projectName}
                        </span>
                      )}
                      {filterSummary && (
                        <span className="text-[10px] text-slate-400 truncate">
                          {filterSummary}
                        </span>
                      )}
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={isDeleting || isClearingHistory}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => handleDeleteHistoryItem(e, entry.id)}
                    aria-label={`Delete search history entry: ${entry.query}`}
                    title="Remove from history"
                    className={`${isMobile ? 'p-2.5' : 'p-1.5'} text-slate-400 hover:text-rose-600 rounded-lg hover:bg-rose-50 transition-colors shrink-0 disabled:opacity-50`}
                  >
                    <i
                      className={`fa-solid ${isDeleting ? 'fa-spinner fa-spin' : 'fa-xmark'} text-xs`}
                      aria-hidden="true"
                    ></i>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className="h-16 md:h-20 bg-white/80 backdrop-blur-md border-b border-brand-divider/10 flex items-center justify-between px-3 sm:px-5 lg:px-8 sticky top-0 z-50">
      <div className="flex items-center space-x-2 sm:space-x-3 md:space-x-4 min-w-0">
        <button 
          onClick={onToggleSidebar}
          aria-label="Toggle navigation menu"
          className="lg:hidden p-2 -ml-1 text-brand-primary hover:bg-slate-100 rounded-lg transition-colors shrink-0"
        >
          <i className="fa-solid fa-bars text-lg md:text-xl"></i>
        </button>

        <div className="flex lg:hidden items-center gap-2 shrink-0">
          <Link to="/" className="flex items-center gap-2 group cursor-pointer hover:opacity-80 transition-opacity">
            <div className="bg-brand-primary p-1 md:p-1.5 rounded-lg shadow-sm group-hover:scale-105 transition-transform">
              <img 
                src="/Logo-2.png" 
                alt="EchoNote" 
                className="h-4 w-4 md:h-5 md:w-5 object-contain" 
              />
            </div>
            <span className="font-bold text-brand-primary text-sm md:text-base tracking-tight md:hidden">EchoNote</span>
          </Link>
        </div>

        {/* Semantic Navigation Breadcrumbs */}
        <nav aria-label="Breadcrumb" className="hidden sm:flex items-center text-xs text-slate-500 font-semibold space-x-1.5 min-w-0">
          <button 
            type="button"
            onClick={() => {
              if (onNavigateWorkflow) onNavigateWorkflow(AppWorkflow.HOME);
              if (onSelectProjectName) onSelectProjectName(null);
            }}
            title="Workspace Home"
            className="hover:text-brand-primary transition-colors flex items-center gap-1.5 text-slate-600 focus:outline-none focus:ring-1 focus:ring-indigo-500 rounded px-1 shrink-0"
          >
            <i className="fa-solid fa-house text-[10px] text-slate-400"></i>
            <span className={selectedProjectName ? "hidden xl:inline" : "hidden md:inline"}>Workspace</span>
          </button>

          {(selectedProjectName || currentWorkflow === AppWorkflow.COLLABORATION_DASHBOARD) && (
            <>
              <i className="fa-solid fa-chevron-right text-[9px] text-slate-300 shrink-0"></i>
              <button
                type="button"
                onClick={() => {
                  if (onNavigateWorkflow) onNavigateWorkflow(AppWorkflow.COLLABORATION_DASHBOARD);
                  if (onSelectProjectName) onSelectProjectName(null);
                }}
                title="Projects Overview"
                className={`transition-colors rounded px-1 flex items-center gap-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-500 shrink-0 ${
                  !selectedProjectName ? 'font-bold text-brand-primary' : 'hover:text-brand-primary text-slate-600'
                }`}
              >
                <i className="fa-solid fa-folder-tree text-[10px] text-slate-400"></i>
                <span className={selectedProjectName ? "hidden 2xl:inline" : "hidden sm:inline"}>Projects</span>
              </button>
            </>
          )}

          {selectedProjectName && (
            <>
              <i className="fa-solid fa-chevron-right text-[9px] text-slate-300 shrink-0"></i>
              <div 
                id="topbar-active-project-pill"
                title={selectedProjectName}
                className="flex items-center gap-1.5 px-2 py-0.5 sm:px-2.5 sm:py-1 bg-indigo-50/80 rounded-lg border border-indigo-100 text-indigo-900 font-bold max-w-[110px] sm:max-w-[140px] md:max-w-[170px] lg:max-w-[200px] xl:max-w-[260px] min-w-0"
              >
                <i className="fa-solid fa-folder text-[10px] text-indigo-500 shrink-0"></i>
                <span className="truncate uppercase tracking-wider text-[11px]">{selectedProjectName}</span>
                {onSelectProjectName && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectProjectName(null);
                    }}
                    title="Return to Projects Overview"
                    aria-label="Clear active project and return to projects overview"
                    className="ml-1 text-indigo-400 hover:text-indigo-800 p-0.5 rounded transition-colors shrink-0"
                  >
                    <i className="fa-solid fa-xmark text-[10px]"></i>
                  </button>
                )}
              </div>
            </>
          )}
        </nav>

        {showSearch && (
          <div
            ref={searchContainerRef}
            className="relative hidden md:block global-search-container min-w-0"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                closeSearchDropdown();
              }
            }}
          >
            <form
              onSubmit={handleGlobalSearchSubmit}
              className="flex items-center bg-brand-background/50 border border-brand-divider/20 rounded-xl px-3 lg:px-4 py-1.5 lg:py-2 w-36 sm:w-44 md:w-44 lg:w-52 xl:w-64 focus-within:w-48 md:focus-within:w-56 lg:focus-within:w-64 xl:focus-within:w-72 focus-within:bg-white focus-within:border-brand-primary/30 transition-all"
            >
              <i className="fa-solid fa-magnifying-glass text-slate-400 text-xs mr-3 shrink-0" aria-hidden="true"></i>
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={showSearchDropdown}
                aria-controls="global-search-history-listbox"
                aria-activedescendant={
                  showSearchDropdown &&
                  activeHistoryIndex >= 0 &&
                  historyUiState.visibleEntries[activeHistoryIndex]
                    ? `global-search-history-option-${historyUiState.visibleEntries[activeHistoryIndex].id}`
                    : undefined
                }
                aria-label="Search intelligence archive"
                placeholder="Search archive..."
                className="bg-transparent border-none focus:ring-0 focus:outline-none text-[12px] lg:text-[13px] font-medium text-brand-primary placeholder:text-slate-400 w-full min-w-0"
                value={searchQuery || ''}
                onFocus={openSearchDropdown}
                onClick={() => {
                  if (!showSearchDropdown) openSearchDropdown();
                }}
                onKeyDown={handleSearchKeyDown}
                onChange={(e) => {
                  onSearchChange?.(e.target.value);
                  setActiveHistoryIndex(-1);
                  if (!showSearchDropdown) {
                    openSearchDropdown();
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onSearchChange?.('');
                    setActiveHistoryIndex(-1);
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search query"
                  title="Clear search query"
                  className="ml-1.5 text-slate-400 hover:text-slate-700 p-0.5 rounded transition-colors shrink-0"
                >
                  <i className="fa-solid fa-xmark text-xs" aria-hidden="true"></i>
                </button>
              )}
              {isAuthenticated && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (showSearchDropdown) {
                      closeSearchDropdown();
                    } else {
                      openSearchDropdown();
                      searchInputRef.current?.focus();
                    }
                  }}
                  aria-label={showSearchDropdown ? 'Close recent searches' : 'Show recent searches'}
                  aria-expanded={showSearchDropdown}
                  title="Recent searches"
                  className="ml-1.5 text-slate-400 hover:text-brand-primary p-0.5 rounded transition-colors shrink-0"
                >
                  <i className="fa-solid fa-clock-rotate-left text-xs" aria-hidden="true"></i>
                </button>
              )}
            </form>

            {showSearchDropdown && (
              <div
                id="global-search-history-listbox"
                role="listbox"
                aria-label="Recent global searches"
                className="absolute left-0 top-full mt-2 w-72 sm:w-80 lg:w-96 max-w-[calc(100vw-2rem)] bg-white rounded-2xl shadow-2xl border border-brand-divider/20 z-[70] overflow-hidden"
              >
                {renderSearchHistoryPanel(false)}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center space-x-2 sm:space-x-3 md:space-x-4 lg:space-x-5 shrink-0">
        <button 
          type="button"
          onClick={onOpenUpgrade}
          aria-label={planButtonLabel}
          title={planButtonLabel}
          className="hidden md:flex items-center justify-center gap-2 p-2 xl:px-3.5 xl:py-2 rounded-lg shadow-sm border cursor-pointer transition-all hover:scale-105 active:scale-95 bg-[#F3F4FB] text-[#4F5B93] border-[#E8EAF3] hover:bg-brand-background shrink-0"
        >
          <i className="fa-solid fa-crown text-xs shrink-0" aria-hidden="true"></i>
          <span className="hidden xl:inline text-[11px] font-black uppercase tracking-[0.15em] whitespace-nowrap">
            {planButtonLabel}
          </span>
        </button>

        {userProfile?.nextRefreshDate && (
          <div className="hidden 2xl:flex flex-col text-right leading-tight pr-3 xl:pr-4 border-r border-brand-divider/10 text-[10px] uppercase font-bold text-slate-400 shrink-0">
            <span className="text-[9px] opacity-65 font-bold">Refreshes On</span>
            <span className="text-slate-700 font-extrabold mt-0.5 tracking-wider">
              {formatRefreshDate(userProfile.nextRefreshDate)}
            </span>
          </div>
        )}

        {/* Mobile Search & Recent Searches Trigger (< md) */}
        {showSearch && (
          <div className="relative md:hidden mobile-search-container shrink-0">
            <button
              ref={mobileSearchButtonRef}
              type="button"
              onClick={() => {
                if (showMobileSearchSheet) {
                  closeMobileSearchSheet();
                } else {
                  openMobileSearchSheet();
                }
              }}
              aria-haspopup="dialog"
              aria-expanded={showMobileSearchSheet}
              aria-controls="mobile-search-history-sheet"
              aria-label="Search archive and recent searches"
              title="Search & Recent Searches"
              className={`relative p-2 rounded-xl transition-all duration-200 flex items-center justify-center cursor-pointer ${
                showMobileSearchSheet
                  ? 'bg-indigo-50 text-indigo-600'
                  : 'text-slate-500 hover:text-brand-primary hover:bg-slate-100'
              }`}
            >
              <i className="fa-solid fa-magnifying-glass text-base" aria-hidden="true"></i>
            </button>

            {showMobileSearchSheet && (
              <div
                id="mobile-search-history-sheet"
                role="dialog"
                aria-label="Search archive and recent searches"
                className="fixed left-3 right-3 top-16 bg-white rounded-2xl shadow-2xl border border-brand-divider/20 z-[70] overflow-hidden"
              >
                <form
                  onSubmit={handleGlobalSearchSubmit}
                  className="flex items-center gap-2 px-3 py-2.5 border-b border-slate-100 bg-white"
                >
                  <i className="fa-solid fa-magnifying-glass text-slate-400 text-xs shrink-0" aria-hidden="true"></i>
                  <input
                    ref={mobileSearchInputRef}
                    type="text"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={showMobileSearchSheet}
                    aria-controls="mobile-search-history-listbox"
                    aria-activedescendant={
                      showMobileSearchSheet &&
                      activeHistoryIndex >= 0 &&
                      historyUiState.visibleEntries[activeHistoryIndex]
                        ? `mobile-search-history-option-${historyUiState.visibleEntries[activeHistoryIndex].id}`
                        : undefined
                    }
                    aria-label="Search intelligence archive"
                    placeholder="Search archive or recent..."
                    className="bg-transparent border-none focus:ring-0 focus:outline-none text-sm font-medium text-brand-primary placeholder:text-slate-400 flex-1 min-w-0"
                    value={searchQuery || ''}
                    onKeyDown={handleSearchKeyDown}
                    onChange={(e) => {
                      onSearchChange?.(e.target.value);
                      setActiveHistoryIndex(-1);
                    }}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        onSearchChange?.('');
                        setActiveHistoryIndex(-1);
                        mobileSearchInputRef.current?.focus();
                      }}
                      aria-label="Clear search query"
                      className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg shrink-0"
                    >
                      <i className="fa-solid fa-xmark text-xs" aria-hidden="true"></i>
                    </button>
                  )}
                  <button
                    type="submit"
                    className="px-3 py-1.5 bg-brand-primary text-white rounded-lg text-xs font-bold shrink-0"
                  >
                    Search
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      closeMobileSearchSheet();
                      mobileSearchButtonRef.current?.focus();
                    }}
                    aria-label="Close search"
                    className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg shrink-0"
                  >
                    <i className="fa-solid fa-chevron-up text-xs" aria-hidden="true"></i>
                  </button>
                </form>
                <div
                  id="mobile-search-history-listbox"
                  role="listbox"
                  aria-label="Recent searches"
                >
                  {renderSearchHistoryPanel(true)}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Notification Bell */}
        <div className="relative notification-container shrink-0">
          <button 
            type="button"
            onClick={() => setShowNotifications(!showNotifications)}
            aria-haspopup="true"
            aria-expanded={showNotifications}
            className="relative p-2 md:p-2.5 rounded-xl text-slate-500 hover:text-brand-primary hover:bg-slate-100 transition-all duration-200 flex items-center justify-center cursor-pointer"
            title="Notifications"
            aria-label="View notifications"
          >
            <i className="fa-solid fa-bell text-base md:text-lg"></i>
            {unreadCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 bg-yellow-400 text-[10px] font-black text-black h-4.5 min-w-[18px] px-1 rounded-full flex items-center justify-center shadow-sm">
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </button>

          <AnimatePresence>
            {showNotifications && (
              <motion.div 
                initial={{ opacity: 0, scale: 0.95, y: -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: -4 }}
                transition={{ duration: 0.15, ease: "easeOut" }}
                className="fixed sm:absolute left-3 right-3 sm:left-auto sm:right-0 top-16 sm:top-12 w-auto sm:w-96 max-w-[calc(100vw-2rem)] bg-white rounded-2xl shadow-2xl border border-brand-divider/20 z-[70] overflow-hidden"
              >
                <div className="flex justify-between items-center px-4 py-3 border-b border-brand-divider/10 bg-slate-50/70">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-brand-primary">
                      Notifications
                    </span>
                    {unreadCount > 0 && (
                      <span className="bg-yellow-400/30 text-yellow-800 text-[11px] font-black px-2 py-0.5 rounded-full">
                        {unreadCount} new
                      </span>
                    )}
                  </div>
                  {onClearNotifications && notifications.length > 0 && (
                    <button 
                      onClick={(e) => {
                        e.stopPropagation();
                        onClearNotifications();
                      }}
                      className="text-xs font-semibold text-brand-accent hover:underline cursor-pointer"
                    >
                      Clear all
                    </button>
                  )}
                </div>
                <div className="max-h-96 overflow-y-auto custom-scrollbar">
                  {notifications.length === 0 ? (
                    <div className="text-center py-12 px-4 text-slate-400 text-sm space-y-2">
                      <i className="fa-regular fa-bell text-2xl text-slate-300"></i>
                      <p className="font-medium">No new notifications</p>
                    </div>
                  ) : (
                    notifications.slice(0, 10).map(n => {
                      const isPrereq = n.notificationCategory === 'PREREQUISITE_COMPLETED';
                      const isOverdue = n.notificationCategory === 'TASK_OVERDUE';
                      const isPropagated = n.notificationCategory === 'DEADLINE_PROPAGATED';
                      const meta = n.metadata || {};

                      return (
                        <div 
                          key={n.id} 
                          onClick={() => {
                            if (onMarkNotificationRead) onMarkNotificationRead(n.id);
                            setShowNotifications(false);
                          }}
                          className={`flex items-start gap-3 px-4 py-3.5 hover:bg-slate-50 cursor-pointer border-b border-slate-100 last:border-0 transition-colors ${
                            !n.isRead ? 'bg-blue-50/30' : ''
                          }`}
                        >
                          <div className={`p-2 rounded-xl shrink-0 ${
                            isPrereq ? 'bg-emerald-100 text-emerald-600' :
                            isOverdue ? 'bg-amber-100 text-amber-600' :
                            isPropagated ? 'bg-purple-100 text-purple-600' :
                            n.type === 'error' ? 'bg-red-100 text-red-600' : 
                            n.type === 'success' ? 'bg-green-100 text-green-600' : 
                            'bg-blue-100 text-brand-accent'
                          }`}>
                            <i className={`fa-solid ${
                              isPrereq ? 'fa-circle-check' :
                              isOverdue ? 'fa-triangle-exclamation' :
                              isPropagated ? 'fa-calendar-days' :
                              n.type === 'audio' ? 'fa-microphone' : 
                              n.type === 'text' ? 'fa-keyboard' : 
                              n.type === 'error' ? 'fa-circle-exclamation' : 
                              n.type === 'success' ? 'fa-circle-check' : 
                              'fa-info-circle'
                            } text-xs`}></i>
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <p className="text-xs font-bold text-slate-800 truncate">
                                {n.title}
                              </p>
                              {isPrereq && (
                                <span className="text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                                  Unblocked
                                </span>
                              )}
                              {isOverdue && (
                                <span className="text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                                  Overdue
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                              {n.message}
                            </p>

                            {/* Rich Contextual Pills for PREREQUISITE_COMPLETED */}
                            {isPrereq && (
                              <div className="mt-2 p-2 rounded-lg bg-emerald-50/50 border border-emerald-100/80 space-y-1">
                                {meta.prerequisiteTaskTitle && (
                                  <div className="flex items-center gap-1 text-[10px] text-slate-600">
                                    <span className="font-semibold text-slate-400">Prerequisite:</span>
                                    <span className="font-medium text-emerald-900 truncate">
                                      {meta.prerequisiteTaskTitle}
                                    </span>
                                  </div>
                                )}
                                {meta.affectedTaskTitle && (
                                  <div className="flex items-center gap-1 text-[10px] text-slate-600">
                                    <span className="font-semibold text-slate-400">Your task:</span>
                                    <span className="font-bold text-slate-900 truncate">
                                      {meta.affectedTaskTitle}
                                    </span>
                                  </div>
                                )}
                                {meta.completedByUserName && (
                                  <div className="text-[10px] text-slate-500">
                                    Completed by <span className="font-medium text-slate-700">{meta.completedByUserName}</span>
                                  </div>
                                )}
                                <div className="pt-1 flex items-center justify-between text-[10px] font-bold text-emerald-700">
                                  <span>Ready to start &rarr;</span>
                                  <span className="text-[9px] text-emerald-600 font-medium">Click to view in Project Tasks</span>
                                </div>
                              </div>
                            )}

                            <p className="text-[10px] text-slate-400 mt-1 font-medium">
                              {new Date(n.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                            </p>
                          </div>
                          {!n.isRead && (
                            <div className="w-2 h-2 bg-brand-accent rounded-full mt-2 shrink-0"></div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="flex items-center space-x-2 sm:space-x-3 pl-3 sm:pl-4 border-l border-brand-divider/10 shrink-0">
          <div className="text-right hidden min-[1680px]:block leading-tight shrink-0">
            <p className="text-[13px] font-medium text-slate-400 truncate max-w-[150px] mb-0.5">
              {authStatus === AuthStatus.LOGGED_IN ? (userProfile?.displayName || userProfile?.name || userProfile?.email) : 'Guest Account'}
            </p>
            <p className="text-[11px] font-black text-slate-800 uppercase tracking-widest">
              {authStatus === AuthStatus.LOGGED_IN ? 'Authenticated' : 'Limited Access'}
            </p>
          </div>
          
          <div className="relative group profile-menu-container">
            <button 
              ref={profileButtonRef}
              type="button"
              onClick={() => setShowProfileMenu(prev => !prev)}
              aria-haspopup="true"
              aria-expanded={showProfileMenu}
              aria-controls="topbar-profile-dropdown"
              aria-label="User profile and account menu"
              className="w-9 h-9 md:w-10 md:h-10 bg-brand-primary text-slate-900 flex items-center justify-center rounded-xl font-black text-[14px] md:text-[15px] shadow-lg shadow-brand-primary/20 cursor-pointer overflow-hidden transform hover:scale-105 transition-transform"
            >
              {authStatus === AuthStatus.LOGGED_IN && (userProfile?.photoURL || userProfile?.avatarUrl) ? (
                <img 
                  src={userProfile.photoURL || userProfile.avatarUrl} 
                  alt="Profile" 
                  className="w-full h-full object-cover"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span>{(authStatus === AuthStatus.LOGGED_IN ? (userProfile?.displayName?.charAt(0) || userProfile?.name?.charAt(0) || userProfile?.email?.charAt(0) || 'r') : 'G').toLowerCase()}</span>
              )}
            </button>
            
            {/* Dropdown Menu */}
            <div 
              id="topbar-profile-dropdown"
              aria-label="User account actions"
              className={`absolute right-0 mt-2 w-56 max-w-[calc(100vw-2rem)] bg-white rounded-lg shadow-2xl border border-brand-divider/20 transition-all duration-200 z-[60] py-2 ${showProfileMenu ? 'opacity-100 visible' : 'opacity-0 invisible group-hover:opacity-100 group-hover:visible'}`}
            >
              {/* Account summary header inside menu (always available on mobile/tablet/desktop!) */}
              <div className="px-4 py-2 border-b border-brand-divider/10 min-[1680px]:hidden">
                <p className="text-xs font-bold text-slate-800 truncate">
                  {authStatus === AuthStatus.LOGGED_IN ? (userProfile?.displayName || userProfile?.name || userProfile?.email) : 'Guest Account'}
                </p>
                <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mt-0.5">
                  {authStatus === AuthStatus.LOGGED_IN ? 'Authenticated Account' : 'Limited Guest Access'}
                </p>
              </div>

              {/* Next Refresh Date in menu for viewports < 2xl */}
              {userProfile?.nextRefreshDate && (
                <div className="px-4 py-2 border-b border-brand-divider/10 bg-slate-50/70 2xl:hidden">
                  <div className="text-[9px] uppercase tracking-wider text-slate-400 font-bold">Plan Refresh</div>
                  <div className="text-xs font-bold text-slate-700 mt-0.5">
                    {formatRefreshDate(userProfile.nextRefreshDate)}
                  </div>
                </div>
              )}

              <button 
                type="button"
                onClick={() => {
                  setShowProfileMenu(false);
                  onOpenSettings();
                }}
                className="w-full flex items-center space-x-3 px-4 py-2 text-[13px] font-medium text-slate-600 hover:bg-brand-background hover:text-brand-primary transition-colors cursor-pointer"
              >
                <i className="fa-solid fa-user-gear w-4"></i>
                <span>Profile Settings</span>
              </button>
              {onOpenOnboarding && (
                <button 
                  type="button"
                  onClick={() => {
                    setShowProfileMenu(false);
                    onOpenOnboarding();
                  }}
                  className="w-full flex items-center space-x-3 px-4 py-2 text-[13px] font-medium text-slate-600 hover:bg-brand-background hover:text-brand-primary transition-colors cursor-pointer"
                >
                  <i className="fa-solid fa-compass w-4 text-brand-primary"></i>
                  <span>Guided Onboarding</span>
                </button>
              )}
              {onOpenDemo && (
                <button 
                  type="button"
                  onClick={() => {
                    setShowProfileMenu(false);
                    onOpenDemo();
                  }}
                  className="w-full flex items-center space-x-3 px-4 py-2 text-[13px] font-medium text-slate-600 hover:bg-brand-background hover:text-brand-primary transition-colors cursor-pointer"
                >
                  <i className="fa-solid fa-play-circle w-4 text-brand-accent"></i>
                  <span>Product Demo</span>
                </button>
              )}
              <div className="h-px bg-brand-divider/20 my-2 mx-4" />
              <button 
                type="button"
                onClick={() => {
                  setShowProfileMenu(false);
                  onLogout();
                }}
                className="w-full flex items-center space-x-3 px-4 py-2 text-[13px] font-medium text-red-500 hover:bg-red-50 transition-colors cursor-pointer"
              >
                <i className="fa-solid fa-right-from-bracket w-4"></i>
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Topbar;
