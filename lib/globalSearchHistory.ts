import { AuthStatus, SearchHistoryEntry, SearchHistoryFilters, UserProfile } from '../types';

export const GLOBAL_SEARCH_HISTORY_LIMIT = 10;

export type SearchHistoryNavigationKey = 'ArrowDown' | 'ArrowUp' | 'Escape' | 'Home' | 'End';

export interface GlobalSearchHistoryUiState {
  status: 'unauthenticated' | 'loading' | 'error' | 'empty' | 'no_matches' | 'ready';
  visibleEntries: SearchHistoryEntry[];
  hasAnyHistory: boolean;
  canClearAll: boolean;
  error: string | null;
}

/**
 * Returns true only for an authenticated account with a non-empty uid.
 */
export function isSearchHistoryAuthenticated(
  authStatus: AuthStatus | string,
  userProfile?: Pick<UserProfile, 'uid'> | null
): boolean {
  return authStatus === AuthStatus.LOGGED_IN && Boolean(userProfile?.uid && userProfile.uid.trim().length > 0);
}

/**
 * Computes a deterministic identity key mirroring the backend deduplication signature.
 */
export function getSearchHistorySignature(entry: Pick<SearchHistoryEntry, 'query' | 'scope' | 'projectId' | 'filters'>): string {
  const q = (entry.query || '').trim().toLowerCase();
  const sc = entry.scope || 'global';
  const pId = entry.projectId || '';
  const types = Array.isArray(entry.filters?.selectedTypes)
    ? [...entry.filters!.selectedTypes].sort().join(',')
    : '';
  const sDate = entry.filters?.startDate || '';
  const eDate = entry.filters?.endDate || '';
  return `${sc}:${pId}:${q}:${types}:${sDate}:${eDate}`;
}

/**
 * Inserts or promotes a history entry to the front without client-side duplicates.
 */
export function upsertGlobalSearchHistoryEntry(
  entries: SearchHistoryEntry[],
  nextEntry: SearchHistoryEntry,
  limit: number = GLOBAL_SEARCH_HISTORY_LIMIT
): SearchHistoryEntry[] {
  const nextSig = getSearchHistorySignature(nextEntry);
  const filtered = entries.filter(
    (item) => item.id !== nextEntry.id && getSearchHistorySignature(item) !== nextSig
  );
  return [nextEntry, ...filtered].slice(0, limit);
}

/**
 * Removes a single history entry by id.
 */
export function removeGlobalSearchHistoryEntry(
  entries: SearchHistoryEntry[],
  entryId: string
): SearchHistoryEntry[] {
  return entries.filter((item) => item.id !== entryId);
}

/**
 * Filters history entries by active search query (or returns all when blank) and deduplicates by id.
 */
export function filterGlobalSearchHistory(
  entries: SearchHistoryEntry[],
  searchQuery: string = '',
  limit: number = GLOBAL_SEARCH_HISTORY_LIMIT
): SearchHistoryEntry[] {
  const normalized = searchQuery.trim().toLowerCase();
  const seenIds = new Set<string>();
  const result: SearchHistoryEntry[] = [];

  for (const entry of entries) {
    if (!entry?.id || seenIds.has(entry.id)) continue;
    if (normalized) {
      const matchesQuery = (entry.query || '').toLowerCase().includes(normalized);
      const matchesProject = (entry.projectName || '').toLowerCase().includes(normalized);
      if (!matchesQuery && !matchesProject) continue;
    }
    seenIds.add(entry.id);
    result.push(entry);
    if (result.length >= limit) break;
  }

  return result;
}

/**
 * Computes next active index for combobox listbox keyboard navigation.
 */
export function getNextSearchHistoryIndex(
  currentIndex: number,
  key: SearchHistoryNavigationKey,
  itemCount: number
): number {
  if (key === 'Escape' || itemCount <= 0) {
    return -1;
  }
  if (key === 'Home') {
    return 0;
  }
  if (key === 'End') {
    return itemCount - 1;
  }
  if (key === 'ArrowDown') {
    return currentIndex < 0 ? 0 : (currentIndex + 1) % itemCount;
  }
  if (key === 'ArrowUp') {
    return currentIndex <= 0 ? itemCount - 1 : currentIndex - 1;
  }
  return currentIndex;
}

/**
 * Formats an ISO timestamp as concise relative age for recent search items.
 */
export function formatSearchHistoryRelativeTime(isoTimestamp?: string | null, nowMs: number = Date.now()): string {
  if (!isoTimestamp) return '';
  const parsed = new Date(isoTimestamp).getTime();
  if (!Number.isFinite(parsed)) return '';

  const diffMs = Math.max(0, nowMs - parsed);
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;

  try {
    return new Date(parsed).toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

/**
 * Formats a concise human-readable summary of saved search filters (types & date range).
 */
export function formatSearchHistoryFilterSummary(filters?: SearchHistoryFilters | null): string {
  if (!filters) return '';
  const parts: string[] = [];

  if (Array.isArray(filters.selectedTypes) && filters.selectedTypes.length > 0) {
    const typeLabels: Record<string, string> = {
      meeting: 'Meetings',
      transcript: 'Transcripts',
      decision: 'Decisions',
      task: 'Tasks',
      unresolved_topic: 'Unresolved',
    };
    if (filters.selectedTypes.length <= 2) {
      parts.push(filters.selectedTypes.map((t) => typeLabels[t] || t).join(', '));
    } else {
      parts.push(`${filters.selectedTypes.length} types`);
    }
  }

  if (filters.startDate || filters.endDate) {
    if (filters.startDate && filters.endDate) {
      parts.push(`${filters.startDate} – ${filters.endDate}`);
    } else if (filters.startDate) {
      parts.push(`From ${filters.startDate}`);
    } else if (filters.endDate) {
      parts.push(`Until ${filters.endDate}`);
    }
  }

  return parts.join(' · ');
}

/**
 * Returns a concise scope label for a search history entry.
 */
export function getSearchHistoryScopeLabel(
  entry: Pick<SearchHistoryEntry, 'scope' | 'projectName' | 'projectId'>
): string {
  if (entry.scope === 'project') {
    return entry.projectName ? `Project: ${entry.projectName}` : 'Project Search';
  }
  return 'Global Archive';
}

/**
 * Derives UI display state for the Topbar global search history dropdown.
 */
export function deriveGlobalSearchHistoryUiState(params: {
  isAuthenticated: boolean;
  loading: boolean;
  error: string | null;
  entries: SearchHistoryEntry[];
  searchQuery: string;
}): GlobalSearchHistoryUiState {
  if (!params.isAuthenticated) {
    return {
      status: 'unauthenticated',
      visibleEntries: [],
      hasAnyHistory: false,
      canClearAll: false,
      error: null,
    };
  }

  const hasAnyHistory = params.entries.length > 0;
  const visibleEntries = filterGlobalSearchHistory(params.entries, params.searchQuery);

  if (params.loading && !hasAnyHistory) {
    return {
      status: 'loading',
      visibleEntries: [],
      hasAnyHistory: false,
      canClearAll: false,
      error: params.error,
    };
  }

  if (params.error && !hasAnyHistory) {
    return {
      status: 'error',
      visibleEntries: [],
      hasAnyHistory: false,
      canClearAll: false,
      error: params.error,
    };
  }

  if (!hasAnyHistory) {
    return {
      status: 'empty',
      visibleEntries: [],
      hasAnyHistory: false,
      canClearAll: false,
      error: params.error,
    };
  }

  if (visibleEntries.length === 0) {
    return {
      status: 'no_matches',
      visibleEntries: [],
      hasAnyHistory: true,
      canClearAll: true,
      error: params.error,
    };
  }

  return {
    status: 'ready',
    visibleEntries,
    hasAnyHistory: true,
    canClearAll: true,
    error: params.error,
  };
}

