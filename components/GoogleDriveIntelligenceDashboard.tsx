import React, { useState, useEffect, useRef, useCallback, useLayoutEffect } from 'react';
import {
  Folder,
  FileAudio,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  ChevronLeft,
  ChevronRight,
  Filter,
  Search,
  Sparkles,
  AlertTriangle,
  FolderSync,
  Layers,
  ArrowRight,
  Info,
  BarChart3,
  Hash,
  Users,
  Calendar,
  Tag
} from 'lucide-react';
import {
  fetchMonitoredSourceFiles,
  fetchMonitoredSourceAnalytics,
  fetchMonitoredSourceKeywords,
  fetchMonitoredSourceSpeakers,
  syncMonitoredFolder,
  type MonitoredSourceFileItem,
  type MonitoredSourceFilesResponse,
  type MonitoredSourceKeywordsResponse,
  type MonitoredSourceSpeakersResponse
} from '../services/monitoredSourceClient';
import {
  listMonitoredFolders,
  type MonitoredFolderSummary
} from '../services/googleDriveClient';
import type {
  AggregatedFolderKeyword,
  AggregatedFolderSpeaker,
  MonitoredSourceAnalytics,
  MonitoredSourceDiscoveryStatus
} from '../types';

export type DashboardTab = 'overview' | 'files' | 'keywords' | 'speakers';

export interface GoogleDriveIntelligenceDashboardProps {
  organization?: {
    id: string;
    name: string;
  } | null;
  initialTab?: DashboardTab;
  onNavigateToTranscript?: (recordingId: string) => void;
  onNavigateToSettings?: () => void;
}

export const GoogleDriveIntelligenceDashboard: React.FC<GoogleDriveIntelligenceDashboardProps> = ({
  organization,
  initialTab,
  onNavigateToTranscript,
  onNavigateToSettings
}) => {
  // Normalized organization identity
  const currentOrgId = organization?.id ? organization.id.trim() : null;
  const currentOrgIdRef = useRef<string | null>(currentOrgId);
  currentOrgIdRef.current = currentOrgId;

  // Folder selection state
  const [folders, setFolders] = useState<MonitoredFolderSummary[]>([]);
  const [folderListOrgId, setFolderListOrgId] = useState<string | null | undefined>(undefined);
  const [selectedFolderId, setSelectedFolderId] = useState<string>('');
  const [loadingFolders, setLoadingFolders] = useState<boolean>(true);
  const [folderError, setFolderError] = useState<string | null>(null);

  // Active Tab state (defaults to 'overview', or initialTab if provided)
  const [activeTab, setActiveTab] = useState<DashboardTab>(initialTab || 'overview');

  // File registry data state
  const [files, setFiles] = useState<MonitoredSourceFileItem[]>([]);
  const [loadingFiles, setLoadingFiles] = useState<boolean>(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isSyncingWithDrive, setIsSyncingWithDrive] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  // Pagination state (Files)
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([]);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [limit, setLimit] = useState<number>(25);

  // Filter state (Files)
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [fileNameFilter, setFileNameFilter] = useState<string>('');
  const [debouncedFileName, setDebouncedFileName] = useState<string>('');

  // Expandable error row IDs
  const [expandedErrorIds, setExpandedErrorIds] = useState<Set<string>>(new Set());

  // Folder-wide Analytics state (Overview Tab)
  const [analytics, setAnalytics] = useState<MonitoredSourceAnalytics | null>(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState<boolean>(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);

  // Keywords state (Keywords Tab)
  const [keywords, setKeywords] = useState<AggregatedFolderKeyword[]>([]);
  const [loadingKeywords, setLoadingKeywords] = useState<boolean>(false);
  const [keywordError, setKeywordError] = useState<string | null>(null);
  const [keywordSearch, setKeywordSearch] = useState<string>('');
  const [debouncedKeywordSearch, setDebouncedKeywordSearch] = useState<string>('');
  const [keywordSortBy, setKeywordSortBy] = useState<'occurrences' | 'recordings' | 'alphabetical'>('occurrences');
  const [keywordMinOccurrences, setKeywordMinOccurrences] = useState<number>(1);
  const [keywordLimit, setKeywordLimit] = useState<number>(50);
  const [keywordCursor, setKeywordCursor] = useState<string | undefined>(undefined);
  const [keywordCursorStack, setKeywordCursorStack] = useState<(string | undefined)[]>([]);
  const [keywordHasMore, setKeywordHasMore] = useState<boolean>(false);
  const [keywordNextCursor, setKeywordNextCursor] = useState<string | null>(null);
  const [keywordTotal, setKeywordTotal] = useState<number>(0);
  const [expandedKeywordIndices, setExpandedKeywordIndices] = useState<Set<number>>(new Set());

  // Speakers state (Speakers Tab)
  const [speakers, setSpeakers] = useState<AggregatedFolderSpeaker[]>([]);
  const [loadingSpeakers, setLoadingSpeakers] = useState<boolean>(false);
  const [speakerError, setSpeakerError] = useState<string | null>(null);
  const [speakerSearch, setSpeakerSearch] = useState<string>('');
  const [debouncedSpeakerSearch, setDebouncedSpeakerSearch] = useState<string>('');
  const [speakerLimit, setSpeakerLimit] = useState<number>(50);
  const [speakerCursor, setSpeakerCursor] = useState<string | undefined>(undefined);
  const [speakerCursorStack, setSpeakerCursorStack] = useState<(string | undefined)[]>([]);
  const [speakerHasMore, setSpeakerHasMore] = useState<boolean>(false);
  const [speakerNextCursor, setSpeakerNextCursor] = useState<string | null>(null);
  const [speakerTotal, setSpeakerTotal] = useState<number>(0);

  // Request race condition guards & component mount tracking
  const folderReqGenRef = useRef<number>(0);
  const fileReqGenRef = useRef<number>(0);
  const analyticsReqGenRef = useRef<number>(0);
  const keywordReqGenRef = useRef<number>(0);
  const speakerReqGenRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);
  const currentFolderIdRef = useRef<string>(selectedFolderId);
  currentFolderIdRef.current = selectedFolderId;

  // Component lifecycle mount tracking
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      folderReqGenRef.current++;
      fileReqGenRef.current++;
      analyticsReqGenRef.current++;
      keywordReqGenRef.current++;
      speakerReqGenRef.current++;
    };
  }, []);

  // Synchronous organization transition guard:
  // Immediately invalidates pending requests and resets state before any passive useEffect runs
  useLayoutEffect(() => {
    folderReqGenRef.current++;
    fileReqGenRef.current++;
    analyticsReqGenRef.current++;
    keywordReqGenRef.current++;
    speakerReqGenRef.current++;

    setFolderListOrgId(undefined);
    setFolders([]);
    setSelectedFolderId('');
    setFiles([]);
    setFolderError(null);
    setFileError(null);
    setSyncError(null);
    setIsSyncingWithDrive(false);
    setCursor(undefined);
    setCursorStack([]);
    setHasMore(false);
    setNextCursor(null);
    setLoadingFolders(true);
    setLoadingFiles(false);
    setIsRefreshing(false);
    setExpandedErrorIds(new Set());

    // Reset Analytics
    setAnalytics(null);
    setLoadingAnalytics(false);
    setAnalyticsError(null);

    // Reset Keywords
    setKeywords([]);
    setLoadingKeywords(false);
    setKeywordError(null);
    setKeywordCursor(undefined);
    setKeywordCursorStack([]);
    setKeywordHasMore(false);
    setKeywordNextCursor(null);
    setKeywordTotal(0);
    setExpandedKeywordIndices(new Set());

    // Reset Speakers
    setSpeakers([]);
    setLoadingSpeakers(false);
    setSpeakerError(null);
    setSpeakerCursor(undefined);
    setSpeakerCursorStack([]);
    setSpeakerHasMore(false);
    setSpeakerNextCursor(null);
    setSpeakerTotal(0);
  }, [currentOrgId]);

  // Synchronous selected-folder transition guard:
  // When switching monitored folders within the same organization, immediately increment
  // generation counters and wipe folder-scoped data synchronously before passive effects begin.
  // This closes the race window where an in-flight response for Folder A resolves before
  // Folder B's passive effect fires.
  const prevSelectedFolderIdRef = useRef<string>(selectedFolderId);
  useLayoutEffect(() => {
    if (prevSelectedFolderIdRef.current !== selectedFolderId) {
      prevSelectedFolderIdRef.current = selectedFolderId;

      // Invalidate all pending folder-scoped requests immediately
      fileReqGenRef.current++;
      analyticsReqGenRef.current++;
      keywordReqGenRef.current++;
      speakerReqGenRef.current++;

      // Wipe visible data and reset pagination / error states for the previous folder
      setFiles([]);
      setFileError(null);
      setSyncError(null);
      setIsSyncingWithDrive(false);
      setCursor(undefined);
      setCursorStack([]);
      setHasMore(false);
      setNextCursor(null);
      setLoadingFiles(Boolean(selectedFolderId));
      setIsRefreshing(false);
      setExpandedErrorIds(new Set());

      // Reset Analytics
      setAnalytics(null);
      setLoadingAnalytics(Boolean(selectedFolderId));
      setAnalyticsError(null);

      // Reset Keywords
      setKeywords([]);
      setLoadingKeywords(Boolean(selectedFolderId));
      setKeywordError(null);
      setKeywordCursor(undefined);
      setKeywordCursorStack([]);
      setKeywordHasMore(false);
      setKeywordNextCursor(null);
      setKeywordTotal(0);
      setExpandedKeywordIndices(new Set());

      // Reset Speakers
      setSpeakers([]);
      setLoadingSpeakers(Boolean(selectedFolderId));
      setSpeakerError(null);
      setSpeakerCursor(undefined);
      setSpeakerCursorStack([]);
      setSpeakerHasMore(false);
      setSpeakerNextCursor(null);
      setSpeakerTotal(0);
    }
  }, [selectedFolderId]);

  // Debounce filename input (250ms)
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedFileName(fileNameFilter.trim());
    }, 250);
    return () => clearTimeout(handler);
  }, [fileNameFilter]);

  // Debounce keyword search input (250ms)
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedKeywordSearch(keywordSearch.trim());
    }, 250);
    return () => clearTimeout(handler);
  }, [keywordSearch]);

  // Debounce speaker search input (250ms)
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSpeakerSearch(speakerSearch.trim());
    }, 250);
    return () => clearTimeout(handler);
  }, [speakerSearch]);

  // Load monitored folders for the current organization
  const loadFolders = useCallback(async () => {
    const targetOrgId = currentOrgId;
    const thisFolderGen = ++folderReqGenRef.current;
    // Invalidate any pending file requests from older organization or folder states
    fileReqGenRef.current++;

    setLoadingFolders(true);
    setFolderError(null);

    try {
      const response = await listMonitoredFolders(targetOrgId, true);
      // Suppress stale responses if unmounted, generation mismatch, or org changed
      if (
        !isMountedRef.current ||
        thisFolderGen !== folderReqGenRef.current ||
        currentOrgIdRef.current !== targetOrgId
      ) {
        return;
      }

      if (response.ok && response.data?.folders) {
        const fetchedFolders = response.data.folders;
        setFolders(fetchedFolders);
        setFolderListOrgId(targetOrgId);
        if (fetchedFolders.length > 0) {
          // Default to first active folder, or the first folder if none active
          const activeFolder = fetchedFolders.find((f) => f.status === 'active');
          const initialFolder = activeFolder || fetchedFolders[0];
          setSelectedFolderId(initialFolder.id);
        } else {
          setSelectedFolderId('');
          setFiles([]);
          setHasMore(false);
          setNextCursor(null);
          setAnalytics(null);
          setKeywords([]);
          setSpeakers([]);
        }
      } else {
        const errMessage = response.error || 'Failed to retrieve monitored Google Drive folders.';
        setFolderError(errMessage);
        setFolderListOrgId(targetOrgId);
      }
    } catch (err: any) {
      if (
        !isMountedRef.current ||
        thisFolderGen !== folderReqGenRef.current ||
        currentOrgIdRef.current !== targetOrgId
      ) {
        return;
      }
      setFolderError(err?.message || 'An unexpected error occurred while fetching monitored folders.');
      setFolderListOrgId(targetOrgId);
    } finally {
      // Only clear loading state if this is still the active generation and org
      if (
        isMountedRef.current &&
        thisFolderGen === folderReqGenRef.current &&
        currentOrgIdRef.current === targetOrgId
      ) {
        setLoadingFolders(false);
      }
    }
  }, [currentOrgId]);

  // Trigger folder load on mount or when currentOrgId changes
  useEffect(() => {
    loadFolders();
  }, [loadFolders]);

  // Fetch files for the selected folder
  const loadFiles = useCallback(
    async (
      sourceId: string,
      targetOrgId: string | null,
      targetCursor: string | undefined,
      status: string,
      nameFilter: string,
      pageSize: number,
      isRefreshAction = false
    ) => {
      if (!sourceId || currentOrgIdRef.current !== targetOrgId) {
        setFiles([]);
        setHasMore(false);
        setNextCursor(null);
        setLoadingFiles(false);
        return;
      }

      const thisFileGen = ++fileReqGenRef.current;

      if (isRefreshAction) {
        setIsRefreshing(true);
      } else {
        setLoadingFiles(true);
      }
      setFileError(null);

      try {
        const response: MonitoredSourceFilesResponse = await fetchMonitoredSourceFiles(sourceId, {
          cursor: targetCursor,
          limit: pageSize,
          status: status !== 'all' ? (status as MonitoredSourceDiscoveryStatus) : undefined,
          filterFileName: nameFilter.length > 0 ? nameFilter.slice(0, 128) : undefined,
          workspaceId: targetOrgId || undefined
        });

        // Discard stale responses from older file requests, folder changes, or org transitions
        if (
          !isMountedRef.current ||
          thisFileGen !== fileReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }

        setFiles(response.files || []);
        setHasMore(Boolean(response.pagination?.hasMore));
        setNextCursor(response.pagination?.nextCursor || null);
      } catch (err: any) {
        if (
          !isMountedRef.current ||
          thisFileGen !== fileReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }
        setFileError(err?.message || 'Failed to retrieve files for the selected monitored folder.');
      } finally {
        if (
          isMountedRef.current &&
          thisFileGen === fileReqGenRef.current &&
          currentOrgIdRef.current === targetOrgId &&
          currentFolderIdRef.current === sourceId
        ) {
          setLoadingFiles(false);
          setIsRefreshing(false);
        }
      }
    },
    []
  );

  // Trigger file load when folder, status, debounced search, or limit changes
  // Strict organization isolation: only execute if selectedFolderId belongs to the currently loaded organization
  useEffect(() => {
    if (
      !selectedFolderId ||
      folderListOrgId !== currentOrgId ||
      !folders.some((f) => f.id === selectedFolderId)
    ) {
      setFiles([]);
      setHasMore(false);
      setNextCursor(null);
      setLoadingFiles(false);
      return;
    }

    // Reset pagination to first page
    setCursor(undefined);
    setCursorStack([]);
    loadFiles(selectedFolderId, currentOrgId, undefined, statusFilter, debouncedFileName, limit);
  }, [selectedFolderId, folderListOrgId, currentOrgId, folders, statusFilter, debouncedFileName, limit, loadFiles]);

  // Handle folder selector change
  const handleFolderChange = (newSourceId: string) => {
    if (folders.some((f) => f.id === newSourceId)) {
      setSelectedFolderId(newSourceId);
    }
  };

  // Handle pagination: Next Page
  const handleNextPage = () => {
    if (!hasMore || !nextCursor || !selectedFolderId || folderListOrgId !== currentOrgId) return;
    setCursorStack((prev) => [...prev, cursor]);
    setCursor(nextCursor);
    loadFiles(selectedFolderId, currentOrgId, nextCursor, statusFilter, debouncedFileName, limit);
  };

  // Handle pagination: Previous Page
  const handlePreviousPage = () => {
    if (cursorStack.length === 0 || !selectedFolderId || folderListOrgId !== currentOrgId) return;
    const newStack = [...cursorStack];
    const prevCursor = newStack.pop();
    setCursorStack(newStack);
    setCursor(prevCursor);
    loadFiles(selectedFolderId, currentOrgId, prevCursor, statusFilter, debouncedFileName, limit);
  };

  // Handle Manual Refresh
  const handleRefresh = () => {
    if (!selectedFolderId || folderListOrgId !== currentOrgId) return;
    loadFiles(selectedFolderId, currentOrgId, cursor, statusFilter, debouncedFileName, limit, true);
    loadAnalytics(selectedFolderId, currentOrgId);
    loadKeywords(
      selectedFolderId,
      currentOrgId,
      keywordCursor,
      debouncedKeywordSearch,
      keywordSortBy,
      keywordMinOccurrences,
      keywordLimit
    );
    loadSpeakers(selectedFolderId, currentOrgId, speakerCursor, debouncedSpeakerSearch, speakerLimit);
  };

  // Handle Direct Sync with Google Drive (Local execution)
  const handleSyncWithDrive = async () => {
    if (!selectedFolderId || isSyncingWithDrive || folderListOrgId !== currentOrgId) return;

    setIsSyncingWithDrive(true);
    setSyncError(null);

    try {
      await syncMonitoredFolder(selectedFolderId, {
        workspaceId: currentOrgId || undefined,
      });
      // Refresh visible views after successful sync
      handleRefresh();
    } catch (err: any) {
      const errMsg = err?.message || 'Failed to sync with Google Drive.';
      setSyncError(errMsg);
    } finally {
      if (isMountedRef.current) {
        setIsSyncingWithDrive(false);
      }
    }
  };

  // ==========================================================================
  // Analytics Data Fetching (Overview Tab)
  // ==========================================================================
  const loadAnalytics = useCallback(
    async (sourceId: string, targetOrgId: string | null) => {
      if (!sourceId || currentOrgIdRef.current !== targetOrgId) {
        setAnalytics(null);
        setLoadingAnalytics(false);
        return;
      }

      const thisAnalyticsGen = ++analyticsReqGenRef.current;
      setLoadingAnalytics(true);
      setAnalyticsError(null);

      try {
        const data = await fetchMonitoredSourceAnalytics(sourceId, {
          workspaceId: targetOrgId || undefined
        });

        if (
          !isMountedRef.current ||
          thisAnalyticsGen !== analyticsReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }

        setAnalytics(data);
      } catch (err: any) {
        if (
          !isMountedRef.current ||
          thisAnalyticsGen !== analyticsReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }
        setAnalyticsError(err?.message || 'Failed to retrieve folder analytics.');
      } finally {
        if (
          isMountedRef.current &&
          thisAnalyticsGen === analyticsReqGenRef.current &&
          currentOrgIdRef.current === targetOrgId &&
          currentFolderIdRef.current === sourceId
        ) {
          setLoadingAnalytics(false);
        }
      }
    },
    []
  );

  // Trigger Analytics load when folder or currentOrgId changes
  useEffect(() => {
    if (
      !selectedFolderId ||
      folderListOrgId !== currentOrgId ||
      !folders.some((f) => f.id === selectedFolderId)
    ) {
      setAnalytics(null);
      setLoadingAnalytics(false);
      return;
    }

    loadAnalytics(selectedFolderId, currentOrgId);
  }, [selectedFolderId, folderListOrgId, currentOrgId, folders, loadAnalytics]);

  // ==========================================================================
  // Keywords Data Fetching (Keywords Tab)
  // ==========================================================================
  const loadKeywords = useCallback(
    async (
      sourceId: string,
      targetOrgId: string | null,
      targetCursor: string | undefined,
      search: string,
      sortBy: 'occurrences' | 'recordings' | 'alphabetical',
      minOccurrences: number,
      limitSize: number
    ) => {
      if (!sourceId || currentOrgIdRef.current !== targetOrgId) {
        setKeywords([]);
        setKeywordHasMore(false);
        setKeywordNextCursor(null);
        setLoadingKeywords(false);
        return;
      }

      const thisKwGen = ++keywordReqGenRef.current;
      setLoadingKeywords(true);
      setKeywordError(null);

      try {
        const response: MonitoredSourceKeywordsResponse = await fetchMonitoredSourceKeywords(sourceId, {
          cursor: targetCursor,
          limit: limitSize,
          search: search.length > 0 ? search : undefined,
          sortBy,
          minOccurrences: minOccurrences > 0 ? minOccurrences : undefined,
          workspaceId: targetOrgId || undefined
        });

        if (
          !isMountedRef.current ||
          thisKwGen !== keywordReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }

        setKeywords(response.keywords || []);
        setKeywordHasMore(Boolean(response.pagination?.hasMore));
        setKeywordNextCursor(response.pagination?.nextCursor || null);
        setKeywordTotal(response.pagination?.total || 0);
      } catch (err: any) {
        if (
          !isMountedRef.current ||
          thisKwGen !== keywordReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }
        setKeywordError(err?.message || 'Failed to retrieve folder keywords.');
      } finally {
        if (
          isMountedRef.current &&
          thisKwGen === keywordReqGenRef.current &&
          currentOrgIdRef.current === targetOrgId &&
          currentFolderIdRef.current === sourceId
        ) {
          setLoadingKeywords(false);
        }
      }
    },
    []
  );

  // Trigger Keywords load when folder, search, sort, minOccurrences, or limit changes
  useEffect(() => {
    if (
      !selectedFolderId ||
      folderListOrgId !== currentOrgId ||
      !folders.some((f) => f.id === selectedFolderId)
    ) {
      setKeywords([]);
      setKeywordHasMore(false);
      setKeywordNextCursor(null);
      setLoadingKeywords(false);
      return;
    }

    setKeywordCursor(undefined);
    setKeywordCursorStack([]);
    loadKeywords(
      selectedFolderId,
      currentOrgId,
      undefined,
      debouncedKeywordSearch,
      keywordSortBy,
      keywordMinOccurrences,
      keywordLimit
    );
  }, [
    selectedFolderId,
    folderListOrgId,
    currentOrgId,
    folders,
    debouncedKeywordSearch,
    keywordSortBy,
    keywordMinOccurrences,
    keywordLimit,
    loadKeywords
  ]);

  // Handle Keyword Pagination: Next
  const handleKeywordNextPage = () => {
    if (!keywordHasMore || !keywordNextCursor || !selectedFolderId || folderListOrgId !== currentOrgId) return;
    setKeywordCursorStack((prev) => [...prev, keywordCursor]);
    setKeywordCursor(keywordNextCursor);
    loadKeywords(
      selectedFolderId,
      currentOrgId,
      keywordNextCursor,
      debouncedKeywordSearch,
      keywordSortBy,
      keywordMinOccurrences,
      keywordLimit
    );
  };

  // Handle Keyword Pagination: Previous
  const handleKeywordPreviousPage = () => {
    if (keywordCursorStack.length === 0 || !selectedFolderId || folderListOrgId !== currentOrgId) return;
    const newStack = [...keywordCursorStack];
    const prevCursor = newStack.pop();
    setKeywordCursorStack(newStack);
    setKeywordCursor(prevCursor);
    loadKeywords(
      selectedFolderId,
      currentOrgId,
      prevCursor,
      debouncedKeywordSearch,
      keywordSortBy,
      keywordMinOccurrences,
      keywordLimit
    );
  };

  // ==========================================================================
  // Speakers Data Fetching (Speakers Tab)
  // ==========================================================================
  const loadSpeakers = useCallback(
    async (
      sourceId: string,
      targetOrgId: string | null,
      targetCursor: string | undefined,
      search: string,
      limitSize: number
    ) => {
      if (!sourceId || currentOrgIdRef.current !== targetOrgId) {
        setSpeakers([]);
        setSpeakerHasMore(false);
        setSpeakerNextCursor(null);
        setLoadingSpeakers(false);
        return;
      }

      const thisSpkGen = ++speakerReqGenRef.current;
      setLoadingSpeakers(true);
      setSpeakerError(null);

      try {
        const response: MonitoredSourceSpeakersResponse = await fetchMonitoredSourceSpeakers(sourceId, {
          cursor: targetCursor,
          limit: limitSize,
          search: search.length > 0 ? search : undefined,
          workspaceId: targetOrgId || undefined
        });

        if (
          !isMountedRef.current ||
          thisSpkGen !== speakerReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }

        setSpeakers(response.speakers || []);
        setSpeakerHasMore(Boolean(response.pagination?.hasMore));
        setSpeakerNextCursor(response.pagination?.nextCursor || null);
        setSpeakerTotal(response.pagination?.total || 0);
      } catch (err: any) {
        if (
          !isMountedRef.current ||
          thisSpkGen !== speakerReqGenRef.current ||
          currentOrgIdRef.current !== targetOrgId ||
          currentFolderIdRef.current !== sourceId
        ) {
          return;
        }
        setSpeakerError(err?.message || 'Failed to retrieve folder speakers.');
      } finally {
        if (
          isMountedRef.current &&
          thisSpkGen === speakerReqGenRef.current &&
          currentOrgIdRef.current === targetOrgId &&
          currentFolderIdRef.current === sourceId
        ) {
          setLoadingSpeakers(false);
        }
      }
    },
    []
  );

  // Trigger Speakers load when folder, search, or limit changes
  useEffect(() => {
    if (
      !selectedFolderId ||
      folderListOrgId !== currentOrgId ||
      !folders.some((f) => f.id === selectedFolderId)
    ) {
      setSpeakers([]);
      setSpeakerHasMore(false);
      setSpeakerNextCursor(null);
      setLoadingSpeakers(false);
      return;
    }

    setSpeakerCursor(undefined);
    setSpeakerCursorStack([]);
    loadSpeakers(selectedFolderId, currentOrgId, undefined, debouncedSpeakerSearch, speakerLimit);
  }, [
    selectedFolderId,
    folderListOrgId,
    currentOrgId,
    folders,
    debouncedSpeakerSearch,
    speakerLimit,
    loadSpeakers
  ]);

  // Handle Speaker Pagination: Next
  const handleSpeakerNextPage = () => {
    if (!speakerHasMore || !speakerNextCursor || !selectedFolderId || folderListOrgId !== currentOrgId) return;
    setSpeakerCursorStack((prev) => [...prev, speakerCursor]);
    setSpeakerCursor(speakerNextCursor);
    loadSpeakers(selectedFolderId, currentOrgId, speakerNextCursor, debouncedSpeakerSearch, speakerLimit);
  };

  // Handle Speaker Pagination: Previous
  const handleSpeakerPreviousPage = () => {
    if (speakerCursorStack.length === 0 || !selectedFolderId || folderListOrgId !== currentOrgId) return;
    const newStack = [...speakerCursorStack];
    const prevCursor = newStack.pop();
    setSpeakerCursorStack(newStack);
    setSpeakerCursor(prevCursor);
    loadSpeakers(selectedFolderId, currentOrgId, prevCursor, debouncedSpeakerSearch, speakerLimit);
  };

  // Toggle keyword references expand
  const toggleKeywordExpand = (idx: number) => {
    setExpandedKeywordIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) {
        next.delete(idx);
      } else {
        next.add(idx);
      }
      return next;
    });
  };

  // Toggle error details expand
  const toggleErrorDetails = (fileId: string) => {
    setExpandedErrorIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) {
        next.delete(fileId);
      } else {
        next.add(fileId);
      }
      return next;
    });
  };

  // Selected folder summary
  const currentFolder = folders.find((f) => f.id === selectedFolderId);

  // Page-level summary counts (clearly designated as current visible page)
  const totalFilesOnPage = files.length;
  const completedCount = files.filter(
    (f) => f.status === 'completed' && Boolean(f.recording?.hasTranscript)
  ).length;
  const failedCount = files.filter((f) => f.status === 'failed').length;
  const inProgressCount = files.filter(
    (f) => f.status === 'processing' || f.status === 'enqueued' || f.status === 'ready'
  ).length;

  // Format timestamps
  const formatTimestamp = (dateString?: string | null) => {
    if (!dateString) return '—';
    try {
      const d = new Date(dateString);
      if (isNaN(d.getTime())) return dateString;
      return d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return dateString;
    }
  };

  // Status badge styling helper
  const renderStatusBadge = (status: MonitoredSourceDiscoveryStatus) => {
    switch (status) {
      case 'completed':
        return (
          <span
            data-testid="status-badge-completed"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200"
          >
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
            Completed
          </span>
        );
      case 'processing':
        return (
          <span
            data-testid="status-badge-processing"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-200"
          >
            <RefreshCw className="w-3.5 h-3.5 text-blue-600 animate-spin" />
            Processing
          </span>
        );
      case 'enqueued':
        return (
          <span
            data-testid="status-badge-enqueued"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200"
          >
            <Clock className="w-3.5 h-3.5 text-indigo-600" />
            Enqueued
          </span>
        );
      case 'ready':
        return (
          <span
            data-testid="status-badge-ready"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-sky-50 text-sky-700 border border-sky-200"
          >
            <CheckCircle2 className="w-3.5 h-3.5 text-sky-600" />
            Ready
          </span>
        );
      case 'discovered':
        return (
          <span
            data-testid="status-badge-discovered"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200"
          >
            <Sparkles className="w-3.5 h-3.5 text-amber-600" />
            Discovered
          </span>
        );
      case 'deferred':
        return (
          <span
            data-testid="status-badge-deferred"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-yellow-50 text-yellow-800 border border-yellow-200"
          >
            <Clock className="w-3.5 h-3.5 text-yellow-600" />
            Deferred
          </span>
        );
      case 'failed':
        return (
          <span
            data-testid="status-badge-failed"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-50 text-rose-700 border border-rose-200"
          >
            <AlertCircle className="w-3.5 h-3.5 text-rose-600" />
            Failed
          </span>
        );
      case 'unsupported':
        return (
          <span
            data-testid="status-badge-unsupported"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 border border-slate-300"
          >
            <AlertTriangle className="w-3.5 h-3.5 text-slate-500" />
            Unsupported
          </span>
        );
      case 'superseded':
        return (
          <span
            data-testid="status-badge-superseded"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-zinc-100 text-zinc-600 border border-zinc-300"
          >
            <Layers className="w-3.5 h-3.5 text-zinc-500" />
            Superseded
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
            {status}
          </span>
        );
    }
  };

  // Render Transcript & Summary action buttons
  const renderActions = (file: MonitoredSourceFileItem) => {
    const hasTranscript = Boolean(file.recording?.hasTranscript && file.recordingId);
    const hasSummary = Boolean(file.recording?.hasSummary && file.recordingId);

    if (hasTranscript || hasSummary) {
      return (
        <div className="flex items-center gap-2">
          {hasTranscript && (
            <button
              type="button"
              data-testid={`open-transcript-${file.id}`}
              onClick={() => file.recordingId && onNavigateToTranscript?.(file.recordingId)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold rounded-md border border-indigo-200 transition-colors shadow-xs"
              title="Open full transcript in Intelligence Archive"
            >
              <FileText className="w-3.5 h-3.5 text-indigo-600" />
              <span>Transcript</span>
            </button>
          )}
          {hasSummary && (
            <button
              type="button"
              data-testid={`open-summary-${file.id}`}
              onClick={() => file.recordingId && onNavigateToTranscript?.(file.recordingId)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-xs font-semibold rounded-md border border-emerald-200 transition-colors shadow-xs"
              title="Open executive summary in Intelligence Archive"
            >
              <Sparkles className="w-3.5 h-3.5 text-emerald-600" />
              <span>Summary</span>
            </button>
          )}
        </div>
      );
    }

    if (['processing', 'enqueued', 'ready'].includes(file.status)) {
      return (
        <span
          data-testid={`action-not-ready-${file.id}`}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium text-slate-400 bg-slate-50 border border-slate-200"
        >
          <Clock className="w-3 h-3 text-slate-400" />
          Not ready
        </span>
      );
    }

    if (file.status === 'failed') {
      return (
        <span
          data-testid={`action-not-available-${file.id}`}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium text-rose-500 bg-rose-50 border border-rose-100"
        >
          <AlertCircle className="w-3 h-3 text-rose-400" />
          Not available
        </span>
      );
    }

    return (
      <span
        data-testid={`action-unavailable-${file.id}`}
        className="text-xs text-slate-400 font-medium"
      >
        Unavailable
      </span>
    );
  };

  return (
    <div className="w-full space-y-6" data-testid="google-drive-intelligence-dashboard">
      {/* Header & Source Selection Section */}
      <div className="bg-white rounded-xl shadow-xs border border-slate-200 p-5 md:p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <div className="p-2 bg-indigo-50 text-indigo-600 rounded-lg border border-indigo-100">
                <FolderSync className="w-5 h-5" />
              </div>
              <h1 className="text-xl md:text-2xl font-bold text-slate-900 tracking-tight">
                Google Drive Intelligence Dashboard
              </h1>
            </div>
            <p className="mt-1 text-sm text-slate-500">
              Live file registry and ingestion status for monitored Google Drive audio folders.
            </p>
          </div>

          {/* Folder Selector and Refresh */}
          <div className="flex items-center flex-wrap gap-3">
            {loadingFolders ? (
              <div className="flex items-center gap-2 text-sm text-slate-500 bg-slate-50 px-3 py-2 rounded-lg border border-slate-200">
                <RefreshCw className="w-4 h-4 animate-spin text-indigo-500" />
                <span>Loading folders...</span>
              </div>
            ) : folders.length > 0 ? (
              <div className="flex items-center gap-2">
                <label htmlFor="folder-selector" className="text-xs font-semibold text-slate-600 uppercase tracking-wider">
                  Folder:
                </label>
                <div className="relative">
                  <select
                    id="folder-selector"
                    data-testid="monitored-folder-select"
                    value={selectedFolderId}
                    onChange={(e) => handleFolderChange(e.target.value)}
                    className="pl-9 pr-8 py-2 bg-white border border-slate-300 rounded-lg text-sm font-medium text-slate-800 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                  >
                    {folders.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folder.displayName || folder.folderId} ({folder.status})
                      </option>
                    ))}
                  </select>
                  <Folder className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>
            ) : null}

            <button
              type="button"
              data-testid="sync-with-drive-btn"
              onClick={handleSyncWithDrive}
              disabled={loadingFiles || isRefreshing || isSyncingWithDrive || !selectedFolderId}
              className="inline-flex items-center gap-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium shadow-xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title="Sync with Google Drive"
            >
              <RefreshCw
                className={`w-4 h-4 text-white ${isSyncingWithDrive ? 'animate-spin' : ''}`}
              />
              <span>{isSyncingWithDrive ? 'Syncing...' : 'Sync with Drive'}</span>
            </button>

            <button
              type="button"
              data-testid="refresh-dashboard-btn"
              onClick={handleRefresh}
              disabled={loadingFiles || isRefreshing || isSyncingWithDrive || !selectedFolderId}
              className="inline-flex items-center gap-2 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg text-sm font-medium shadow-xs transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title="Refresh visible files"
            >
              <RefreshCw
                className={`w-4 h-4 text-slate-500 ${isRefreshing ? 'animate-spin text-indigo-600' : ''}`}
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Selected Folder Status Banner */}
        {currentFolder && (
          <div className="mt-4 pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between text-xs text-slate-500 gap-2">
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5 font-medium text-slate-700">
                <Folder className="w-3.5 h-3.5 text-indigo-500" />
                Folder ID: <code className="font-mono bg-slate-100 px-1 py-0.5 rounded text-slate-600">{currentFolder.folderId}</code>
              </span>
              <span className="text-slate-300">•</span>
              <span className="flex items-center gap-1">
                Status:
                <span
                  className={`font-semibold capitalize ${
                    currentFolder.status === 'active'
                      ? 'text-emerald-600'
                      : currentFolder.status === 'paused'
                      ? 'text-amber-600'
                      : 'text-slate-500'
                  }`}
                >
                  {currentFolder.status}
                </span>
              </span>
            </div>
            {currentFolder.lastSyncAt && (
              <span className="flex items-center gap-1 text-slate-400">
                <Clock className="w-3.5 h-3.5" />
                Last Polled: {formatTimestamp(currentFolder.lastSyncAt)}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Synchronization Error Banner */}
      {syncError && (
        <div
          data-testid="sync-error-banner"
          className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start justify-between gap-3 text-rose-800"
        >
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-semibold">Synchronization failed</p>
              <p className="mt-0.5 text-rose-700">{syncError}</p>
            </div>
          </div>
          <button
            type="button"
            data-testid="dismiss-sync-error-btn"
            onClick={() => setSyncError(null)}
            className="text-xs text-rose-600 hover:text-rose-800 font-semibold"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Folder Configuration Error */}
      {folderError && (
        <div
          data-testid="folder-error-banner"
          className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-3 text-rose-800"
        >
          <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold">Unable to load monitored folders</p>
            <p className="mt-0.5 text-rose-700">{folderError}</p>
            <button
              type="button"
              onClick={loadFolders}
              className="mt-2 text-xs font-semibold underline hover:text-rose-900"
            >
              Retry loading folders
            </button>
          </div>
        </div>
      )}

      {/* No Folders Empty State */}
      {!loadingFolders && folders.length === 0 && !folderError && (
        <div
          data-testid="no-folders-empty-state"
          className="bg-white rounded-xl shadow-xs border border-slate-200 p-8 text-center"
        >
          <div className="w-12 h-12 bg-indigo-50 text-indigo-600 rounded-full flex items-center justify-center mx-auto mb-3">
            <Folder className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-slate-800">No Monitored Folders Configured</h2>
          <p className="text-sm text-slate-500 max-w-md mx-auto mt-1">
            Connect your Google Drive account and register a folder to automatically monitor, discover, and transcribe audio files.
          </p>
          {onNavigateToSettings && (
            <button
              type="button"
              data-testid="configure-folders-btn"
              onClick={onNavigateToSettings}
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-semibold shadow-xs transition-colors"
            >
              <span>Configure Google Drive Folders</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Main Content Area when Folders are available */}
      {folders.length > 0 && (
        <>
          {/* Navigation Tabs */}
          <div className="flex items-center gap-1 border-b border-slate-200 pb-px" data-testid="dashboard-tabs">
            <button
              type="button"
              data-testid="tab-overview"
              onClick={() => setActiveTab('overview')}
              className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                activeTab === 'overview'
                  ? 'border-indigo-600 text-indigo-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
              }`}
            >
              <BarChart3 className="w-4 h-4" />
              <span>Overview</span>
            </button>
            <button
              type="button"
              data-testid="tab-files"
              onClick={() => setActiveTab('files')}
              className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                activeTab === 'files'
                  ? 'border-indigo-600 text-indigo-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
              }`}
            >
              <FileAudio className="w-4 h-4" />
              <span>Files</span>
            </button>
            <button
              type="button"
              data-testid="tab-keywords"
              onClick={() => setActiveTab('keywords')}
              className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                activeTab === 'keywords'
                  ? 'border-indigo-600 text-indigo-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
              }`}
            >
              <Hash className="w-4 h-4" />
              <span>Keywords</span>
            </button>
            <button
              type="button"
              data-testid="tab-speakers"
              onClick={() => setActiveTab('speakers')}
              className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors ${
                activeTab === 'speakers'
                  ? 'border-indigo-600 text-indigo-600'
                  : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
              }`}
            >
              <Users className="w-4 h-4" />
              <span>Speakers</span>
            </button>
          </div>

          {/* ================================================================= */}
          {/* TAB 1: OVERVIEW — FOLDER-WIDE ANALYTICS                           */}
          {/* ================================================================= */}
          {activeTab === 'overview' && (
            <div className="space-y-6" data-testid="overview-tab-content">
              {loadingAnalytics ? (
                <div
                  data-testid="analytics-loading-state"
                  className="bg-white rounded-xl border border-slate-200 p-16 text-center text-slate-500 flex flex-col items-center justify-center space-y-3"
                >
                  <RefreshCw className="w-8 h-8 text-indigo-500 animate-spin" />
                  <p className="text-sm font-medium">Computing folder-wide analytics across all meetings...</p>
                </div>
              ) : analyticsError ? (
                <div
                  data-testid="analytics-error-banner"
                  className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start justify-between gap-3 text-rose-800"
                >
                  <div className="flex items-start gap-3">
                    <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="font-semibold">Unable to fetch folder analytics</p>
                      <p className="mt-0.5 text-rose-700">{analyticsError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="retry-analytics-btn"
                    onClick={() => loadAnalytics(selectedFolderId, currentOrgId)}
                    className="px-3 py-1 bg-white border border-rose-300 rounded-md text-xs font-semibold text-rose-700 hover:bg-rose-50 shadow-xs transition-colors shrink-0"
                  >
                    Retry
                  </button>
                </div>
              ) : analytics ? (
                <>
                  {/* Folder-Wide Lifecycle Metrics (Across Entire Monitored Folder) */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h2 className="text-sm font-bold uppercase tracking-wider text-slate-600">
                        Folder-Wide Ingestion & Processing Metrics
                      </h2>
                      <span className="text-xs text-slate-400 font-medium">
                        Folder scope: <span className="font-semibold text-slate-700">{analytics.folderName || currentFolder?.displayName}</span>
                      </span>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3" data-testid="folder-lifecycle-metrics">
                      {/* Total Discovered */}
                      <div className="bg-white rounded-xl border border-slate-200 p-3.5 shadow-xs">
                        <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                          Total Discovered
                        </div>
                        <div data-testid="metric-total-discovered" className="mt-1 text-2xl font-bold text-slate-900">
                          {analytics.totalDiscoveredFiles}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">All files in folder</div>
                      </div>

                      {/* Completed */}
                      <div className="bg-white rounded-xl border border-emerald-200 bg-emerald-50/20 p-3.5 shadow-xs">
                        <div className="text-[11px] font-semibold text-emerald-700 uppercase tracking-wider">
                          Completed
                        </div>
                        <div data-testid="metric-completed" className="mt-1 text-2xl font-bold text-emerald-700">
                          {analytics.completedFiles}
                        </div>
                        <div className="text-[10px] text-emerald-600/80 mt-0.5">Transcribed & verified</div>
                      </div>

                      {/* Processing & Active */}
                      <div className="bg-white rounded-xl border border-blue-200 bg-blue-50/20 p-3.5 shadow-xs">
                        <div className="text-[11px] font-semibold text-blue-700 uppercase tracking-wider">
                          In Pipeline
                        </div>
                        <div data-testid="metric-pipeline" className="mt-1 text-2xl font-bold text-blue-700">
                          {analytics.processingFiles + analytics.enqueuedFiles}
                        </div>
                        <div className="text-[10px] text-blue-600/80 mt-0.5">
                          {analytics.processingFiles} proc / {analytics.enqueuedFiles} enq
                        </div>
                      </div>

                      {/* Pending & Ready */}
                      <div className="bg-white rounded-xl border border-amber-200 bg-amber-50/20 p-3.5 shadow-xs">
                        <div className="text-[11px] font-semibold text-amber-700 uppercase tracking-wider">
                          Pending
                        </div>
                        <div data-testid="metric-pending" className="mt-1 text-2xl font-bold text-amber-700">
                          {analytics.pendingFiles}
                        </div>
                        <div className="text-[10px] text-amber-600/80 mt-0.5">Awaiting pipeline</div>
                      </div>

                      {/* Failed */}
                      <div className="bg-white rounded-xl border border-rose-200 bg-rose-50/20 p-3.5 shadow-xs">
                        <div className="text-[11px] font-semibold text-rose-700 uppercase tracking-wider">
                          Failed
                        </div>
                        <div data-testid="metric-failed" className="mt-1 text-2xl font-bold text-rose-700">
                          {analytics.failedFiles}
                        </div>
                        <div className="text-[10px] text-rose-600/80 mt-0.5">Errors logged</div>
                      </div>

                      {/* Deferred / Superseded */}
                      <div className="bg-white rounded-xl border border-slate-200 p-3.5 shadow-xs">
                        <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                          Deferred / Other
                        </div>
                        <div data-testid="metric-deferred" className="mt-1 text-2xl font-bold text-slate-700">
                          {analytics.deferredFiles + analytics.supersededFiles}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          {analytics.deferredFiles} def / {analytics.supersededFiles} sup
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Folder Intelligence Summary Cards */}
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4" data-testid="intelligence-summary-cards">
                    {/* Unique Indexed Recordings */}
                    <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs">
                      <div className="flex items-center justify-between text-slate-500">
                        <span className="text-xs font-semibold uppercase tracking-wider">Indexed Recordings</span>
                        <FileText className="w-5 h-5 text-indigo-500" />
                      </div>
                      <div data-testid="metric-indexed-recordings" className="mt-2 text-3xl font-bold text-slate-900">
                        {analytics.totalUniqueIndexedRecordings}
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        Distinct published recordings with deterministic intelligence contributions.
                      </p>
                    </div>

                    {/* Unique Keywords & Total Occurrences */}
                    <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs">
                      <div className="flex items-center justify-between text-slate-500">
                        <span className="text-xs font-semibold uppercase tracking-wider">Folder Vocabulary</span>
                        <Hash className="w-5 h-5 text-indigo-500" />
                      </div>
                      <div className="mt-2 flex items-baseline gap-3">
                        <span data-testid="metric-unique-keywords" className="text-3xl font-bold text-slate-900">
                          {analytics.totalUniqueKeywords}
                        </span>
                        <span className="text-xs text-slate-500 font-medium">
                          ({analytics.totalKeywordOccurrences} total mentions)
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        Normalized cross-meeting terms extracted across published transcripts.
                      </p>
                    </div>

                    {/* Distinct Speakers */}
                    <div className="bg-white rounded-xl border border-slate-200 p-5 shadow-xs">
                      <div className="flex items-center justify-between text-slate-500">
                        <span className="text-xs font-semibold uppercase tracking-wider">Meeting Speakers</span>
                        <Users className="w-5 h-5 text-indigo-500" />
                      </div>
                      <div data-testid="metric-speaker-count" className="mt-2 text-3xl font-bold text-slate-900">
                        {analytics.speakerCount}
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        Meeting-specific speaker participants identified across recordings.
                      </p>
                    </div>
                  </div>

                  {/* Top Keywords Preview & Speaker Roster Preview */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    {/* Top Keywords Panel */}
                    <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
                      <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <Tag className="w-4 h-4 text-indigo-600" />
                          <h3 className="text-sm font-bold text-slate-800">Top Folder Keywords</h3>
                        </div>
                        <button
                          type="button"
                          data-testid="view-all-keywords-btn"
                          onClick={() => setActiveTab('keywords')}
                          className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
                        >
                          <span>View all</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {analytics.topKeywords && analytics.topKeywords.length > 0 ? (
                        <div className="p-4 divide-y divide-slate-100">
                          {analytics.topKeywords.slice(0, 8).map((kw, idx) => (
                            <div key={idx} className="py-2.5 flex items-center justify-between text-xs">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-800">{kw.keyword}</span>
                                {kw.normalizedKeyword !== kw.keyword.toLowerCase() && (
                                  <span className="text-[10px] text-slate-400 font-mono">
                                    ({kw.normalizedKeyword})
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-3">
                                <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 font-medium">
                                  {kw.totalOccurrences} {kw.totalOccurrences === 1 ? 'mention' : 'mentions'}
                                </span>
                                <span className="text-slate-400">
                                  in {kw.recordingCount} {kw.recordingCount === 1 ? 'meeting' : 'meetings'}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="p-8 text-center text-xs text-slate-400">
                          No keywords indexed yet. Keywords appear once eligible transcripts are published and indexed.
                        </div>
                      )}
                    </div>

                    {/* Speaker Roster Preview Panel */}
                    <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
                      <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <Users className="w-4 h-4 text-indigo-600" />
                          <h3 className="text-sm font-bold text-slate-800">Speaker Roster Summary</h3>
                        </div>
                        <button
                          type="button"
                          data-testid="view-all-speakers-btn"
                          onClick={() => setActiveTab('speakers')}
                          className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
                        >
                          <span>View all</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {analytics.speakerRosterSummary && analytics.speakerRosterSummary.length > 0 ? (
                        <div className="p-4 divide-y divide-slate-100">
                          {analytics.speakerRosterSummary.slice(0, 8).map((spk, idx) => (
                            <div key={idx} className="py-2.5 flex items-center justify-between text-xs">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-800">{spk.displayName}</span>
                                <span className="text-[10px] text-slate-400">
                                  ({spk.recordings.length} {spk.recordings.length === 1 ? 'recording' : 'recordings'})
                                </span>
                              </div>
                              <div className="text-slate-500 text-[11px]">
                                {spk.recordingCount} {spk.recordingCount === 1 ? 'meeting' : 'meetings'}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="p-8 text-center text-xs text-slate-400">
                          No speaker data available yet.
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Freshness & Metadata Footer */}
                  <div className="flex items-center justify-between text-xs text-slate-400 pt-2 border-t border-slate-100">
                    <span className="flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                      Freshness:{' '}
                      <span className="font-semibold capitalize text-slate-600">
                        {analytics.indexingFreshness ? analytics.indexingFreshness.replace('_', ' ') : 'Up to date'}
                      </span>
                    </span>
                    {analytics.lastAnalyticsUpdate && (
                      <span>Last computed: {formatTimestamp(analytics.lastAnalyticsUpdate)}</span>
                    )}
                  </div>
                </>
              ) : (
                <div
                  data-testid="analytics-empty-state"
                  className="bg-white rounded-xl border border-slate-200 p-12 text-center text-slate-500 space-y-2"
                >
                  <BarChart3 className="w-8 h-8 text-slate-400 mx-auto" />
                  <h3 className="text-base font-semibold text-slate-800">No Analytics Available</h3>
                  <p className="text-xs text-slate-500 max-w-sm mx-auto">
                    Analytics will be generated as recordings in this folder are discovered, transcribed, and indexed.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* ================================================================= */}
          {/* TAB 2: FILES — FILE REGISTRY                                      */}
          {/* ================================================================= */}
          {activeTab === 'files' && (
            <div className="space-y-6" data-testid="files-tab-content">
              {/* Summary Cards with explicit Current Page labeling */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4" data-testid="summary-cards">
                {/* Files on Page */}
                <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                  <div className="flex items-center justify-between text-slate-500">
                    <span className="text-xs font-semibold uppercase tracking-wider">Files Detected</span>
                    <FileAudio className="w-4 h-4 text-slate-400" />
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span data-testid="summary-files-count" className="text-2xl font-bold text-slate-900">
                      {totalFilesOnPage}
                    </span>
                    <span className="text-xs font-medium text-slate-500">visible</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
                    <Info className="w-3 h-3 text-slate-400" />
                    <span>Current page statistics (limit: {limit})</span>
                  </div>
                </div>

                {/* Transcribed on Page */}
                <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                  <div className="flex items-center justify-between text-slate-500">
                    <span className="text-xs font-semibold uppercase tracking-wider">Transcribed</span>
                    <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span data-testid="summary-transcribed-count" className="text-2xl font-bold text-emerald-700">
                      {completedCount}
                    </span>
                    <span className="text-xs font-medium text-slate-500">completed</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
                    <Info className="w-3 h-3 text-slate-400" />
                    <span>Current page statistics</span>
                  </div>
                </div>

                {/* In Progress on Page */}
                <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                  <div className="flex items-center justify-between text-slate-500">
                    <span className="text-xs font-semibold uppercase tracking-wider">In Pipeline</span>
                    <Clock className="w-4 h-4 text-indigo-500" />
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span data-testid="summary-pipeline-count" className="text-2xl font-bold text-indigo-700">
                      {inProgressCount}
                    </span>
                    <span className="text-xs font-medium text-slate-500">active</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
                    <Info className="w-3 h-3 text-slate-400" />
                    <span>Current page statistics</span>
                  </div>
                </div>

                {/* Failed on Page */}
                <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                  <div className="flex items-center justify-between text-slate-500">
                    <span className="text-xs font-semibold uppercase tracking-wider">Failed</span>
                    <AlertCircle className="w-4 h-4 text-rose-500" />
                  </div>
                  <div className="mt-2 flex items-baseline gap-2">
                    <span data-testid="summary-failed-count" className="text-2xl font-bold text-rose-700">
                      {failedCount}
                    </span>
                    <span className="text-xs font-medium text-slate-500">errors</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
                    <Info className="w-3 h-3 text-slate-400" />
                    <span>Current page statistics</span>
                  </div>
                </div>
              </div>

              {/* Filter Bar */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
                  {/* Filename Search Input with Page-Local Notice */}
                  <div className="relative flex-1 max-w-md">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      data-testid="filter-filename-input"
                      value={fileNameFilter}
                      onChange={(e) => setFileNameFilter(e.target.value.slice(0, 128))}
                      maxLength={128}
                      placeholder="Filter page files by name (max 128 chars)..."
                      className="w-full pl-9 pr-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                    />
                  </div>

                  {/* Status and Page Size Controls */}
                  <div className="flex items-center flex-wrap gap-3">
                    {/* Status Selector */}
                    <div className="flex items-center gap-2">
                      <Filter className="w-4 h-4 text-slate-400 shrink-0" />
                      <label htmlFor="status-filter" className="text-xs font-medium text-slate-600">
                        Status:
                      </label>
                      <select
                        id="status-filter"
                        data-testid="status-filter-select"
                        value={statusFilter}
                        onChange={(e) => setStatusFilter(e.target.value)}
                        className="py-1.5 px-3 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-700 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        <option value="all">All Statuses</option>
                        <option value="discovered">Discovered</option>
                        <option value="ready">Ready</option>
                        <option value="enqueued">Enqueued</option>
                        <option value="processing">Processing</option>
                        <option value="completed">Completed</option>
                        <option value="failed">Failed</option>
                        <option value="deferred">Deferred</option>
                        <option value="unsupported">Unsupported</option>
                        <option value="superseded">Superseded</option>
                      </select>
                    </div>

                    {/* Page Size Selector */}
                    <div className="flex items-center gap-2">
                      <label htmlFor="limit-select" className="text-xs font-medium text-slate-600">
                        Page Size:
                      </label>
                      <select
                        id="limit-select"
                        data-testid="limit-select"
                        value={limit}
                        onChange={(e) => setLimit(Number(e.target.value))}
                        className="py-1.5 px-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-700 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        <option value={10}>10</option>
                        <option value={25}>25</option>
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                      </select>
                    </div>
                  </div>
                </div>
                {debouncedFileName.length > 0 && (
                  <p className="mt-2 text-xs text-slate-400 italic">
                    Filtering visible batch files containing &quot;{debouncedFileName}&quot;
                  </p>
                )}
              </div>

              {/* File Error Banner */}
              {fileError && (
                <div
                  data-testid="file-error-banner"
                  className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start justify-between gap-3 text-rose-800"
                >
                  <div className="flex items-start gap-3">
                    <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="font-semibold">Unable to fetch monitored files</p>
                      <p className="mt-0.5 text-rose-700">{fileError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="retry-files-btn"
                    onClick={() =>
                      loadFiles(selectedFolderId, currentOrgId, cursor, statusFilter, debouncedFileName, limit)
                    }
                    className="px-3 py-1 bg-white border border-rose-300 rounded-md text-xs font-semibold text-rose-700 hover:bg-rose-50 shadow-xs transition-colors shrink-0"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Files Table Container */}
              <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
                {loadingFiles ? (
                  <div
                    data-testid="files-loading-state"
                    className="py-16 text-center text-slate-500 flex flex-col items-center justify-center space-y-3"
                  >
                    <RefreshCw className="w-8 h-8 text-indigo-500 animate-spin" />
                    <p className="text-sm font-medium">Fetching audio files from registry...</p>
                  </div>
                ) : files.length === 0 ? (
                  <div
                    data-testid="empty-files-state"
                    className="py-16 text-center text-slate-500 space-y-2"
                  >
                    <div className="w-12 h-12 bg-slate-100 text-slate-400 rounded-full flex items-center justify-center mx-auto mb-2">
                      <FileAudio className="w-6 h-6" />
                    </div>
                    <h3 className="text-base font-semibold text-slate-800">No Audio Files Found</h3>
                    <p className="text-xs text-slate-500 max-w-sm mx-auto">
                      {statusFilter !== 'all' || debouncedFileName
                        ? 'No files match the specified filter criteria. Try resetting status or filename filters.'
                        : 'No audio files detected in this folder yet. Any audio files uploaded to this Google Drive folder will appear here once discovered.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse" data-testid="audio-files-table">
                      <thead>
                        <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                          <th className="py-3 px-4">Audio File</th>
                          <th className="py-3 px-4">Status</th>
                          <th className="py-3 px-4">Discovered</th>
                          <th className="py-3 px-4">Updated / Processed</th>
                          <th className="py-3 px-4 text-right">Intelligence Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-sm">
                        {files.map((file) => {
                          const isExpanded = expandedErrorIds.has(file.id);
                          return (
                            <React.Fragment key={file.id}>
                              <tr
                                data-testid={`file-row-${file.id}`}
                                className="hover:bg-slate-50/60 transition-colors"
                              >
                                {/* File Name & Google Drive Link */}
                                <td className="py-3 px-4">
                                  <div className="flex items-start gap-3">
                                    <div className="p-2 bg-indigo-50/80 text-indigo-600 rounded-lg shrink-0 mt-0.5">
                                      <FileAudio className="w-4 h-4" />
                                    </div>
                                    <div className="min-w-0">
                                      <div className="flex items-center gap-2">
                                        <span
                                          className="font-medium text-slate-900 truncate max-w-xs md:max-w-md"
                                          title={file.fileName}
                                        >
                                          {file.fileName}
                                        </span>
                                        {file.driveFileId && (
                                          <a
                                            href={`https://drive.google.com/file/d/${encodeURIComponent(file.driveFileId)}/view`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="text-slate-400 hover:text-indigo-600 transition-colors shrink-0"
                                            title="View original file in Google Drive"
                                          >
                                            <ExternalLink className="w-3.5 h-3.5" />
                                          </a>
                                        )}
                                      </div>
                                      <div className="flex items-center gap-2 mt-0.5 text-xs text-slate-400">
                                        <span className="font-mono text-[11px]">{file.mimeType}</span>
                                        {file.attemptCount > 1 && (
                                          <>
                                            <span>•</span>
                                            <span className="text-amber-600 font-medium text-[11px]">
                                              Attempt {file.attemptCount}
                                            </span>
                                          </>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                </td>

                                {/* Status Badge & Error Toggle */}
                                <td className="py-3 px-4 align-top">
                                  <div className="space-y-1">
                                    {renderStatusBadge(file.status)}
                                    {file.error && (
                                      <div>
                                        <button
                                          type="button"
                                          onClick={() => toggleErrorDetails(file.id)}
                                          className="text-[11px] text-rose-600 hover:text-rose-800 font-semibold underline flex items-center gap-1 mt-1"
                                        >
                                          <AlertCircle className="w-3 h-3" />
                                          {isExpanded ? 'Hide error' : 'View error'}
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                </td>

                                {/* Discovered Timestamp */}
                                <td className="py-3 px-4 text-xs text-slate-500 align-top">
                                  {formatTimestamp(file.discoveredAt)}
                                </td>

                                {/* Processed / Updated Timestamp */}
                                <td className="py-3 px-4 text-xs text-slate-500 align-top">
                                  {formatTimestamp(file.processedAt || file.updatedAt)}
                                </td>

                                {/* Actions (Transcript / Summary) */}
                                <td className="py-3 px-4 text-right align-top">
                                  <div className="inline-flex items-center justify-end">
                                    {renderActions(file)}
                                  </div>
                                </td>
                              </tr>

                              {/* Expanded Error Details Row */}
                              {file.error && isExpanded && (
                                <tr
                                  data-testid={`error-details-row-${file.id}`}
                                  className="bg-rose-50/40 border-b border-rose-100"
                                >
                                  <td colSpan={5} className="py-2.5 px-6">
                                    <div className="text-xs text-rose-800 flex items-start gap-2 bg-white/80 p-2.5 rounded-lg border border-rose-200">
                                      <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                                      <div className="font-mono break-all whitespace-pre-wrap">
                                        {file.error}
                                      </div>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Pagination Controls Footer */}
                {files.length > 0 && (
                  <div
                    data-testid="pagination-controls"
                    className="bg-slate-50 border-t border-slate-200 px-4 py-3 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600"
                  >
                    <div className="font-medium">
                      Page <span className="font-bold text-slate-800">{cursorStack.length + 1}</span>
                      {files.length > 0 && ` (${files.length} visible files)`}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="prev-page-btn"
                        onClick={handlePreviousPage}
                        disabled={cursorStack.length === 0 || loadingFiles}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-md font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Previous</span>
                      </button>

                      <button
                        type="button"
                        data-testid="next-page-btn"
                        onClick={handleNextPage}
                        disabled={!hasMore || !nextCursor || loadingFiles}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-md font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* TAB 3: KEYWORDS — AGGREGATED FOLDER INTELLIGENCE                  */}
          {/* ================================================================= */}
          {activeTab === 'keywords' && (
            <div className="space-y-6" data-testid="keywords-tab-content">
              {/* Keywords Filter & Search Bar */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
                  {/* Search Input */}
                  <div className="relative flex-1 max-w-md">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      data-testid="keyword-search-input"
                      value={keywordSearch}
                      onChange={(e) => setKeywordSearch(e.target.value)}
                      placeholder="Search keywords across all meetings..."
                      className="w-full pl-9 pr-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                    />
                  </div>

                  {/* Filter Controls */}
                  <div className="flex items-center flex-wrap gap-3">
                    {/* Sort By */}
                    <div className="flex items-center gap-2">
                      <label htmlFor="keyword-sort-by" className="text-xs font-medium text-slate-600">
                        Sort By:
                      </label>
                      <select
                        id="keyword-sort-by"
                        data-testid="keyword-sort-select"
                        value={keywordSortBy}
                        onChange={(e) => setKeywordSortBy(e.target.value as any)}
                        className="py-1.5 px-3 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-700 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        <option value="occurrences">Mentions (High to Low)</option>
                        <option value="recordings">Meetings Count</option>
                        <option value="alphabetical">Alphabetical</option>
                      </select>
                    </div>

                    {/* Min Occurrences */}
                    <div className="flex items-center gap-2">
                      <label htmlFor="keyword-min-occurrences" className="text-xs font-medium text-slate-600">
                        Min Mentions:
                      </label>
                      <select
                        id="keyword-min-occurrences"
                        data-testid="keyword-min-select"
                        value={keywordMinOccurrences}
                        onChange={(e) => setKeywordMinOccurrences(Number(e.target.value))}
                        className="py-1.5 px-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-700 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        <option value={1}>1+</option>
                        <option value={2}>2+</option>
                        <option value={3}>3+</option>
                        <option value={5}>5+</option>
                        <option value={10}>10+</option>
                      </select>
                    </div>

                    {/* Page Size */}
                    <div className="flex items-center gap-2">
                      <label htmlFor="keyword-limit-select" className="text-xs font-medium text-slate-600">
                        Limit:
                      </label>
                      <select
                        id="keyword-limit-select"
                        data-testid="keyword-limit-select"
                        value={keywordLimit}
                        onChange={(e) => setKeywordLimit(Number(e.target.value))}
                        className="py-1.5 px-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-700 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        <option value={25}>25</option>
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>

              {/* Keyword Error Banner */}
              {keywordError && (
                <div
                  data-testid="keyword-error-banner"
                  className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start justify-between gap-3 text-rose-800"
                >
                  <div className="flex items-start gap-3">
                    <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="font-semibold">Unable to fetch folder keywords</p>
                      <p className="mt-0.5 text-rose-700">{keywordError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="retry-keywords-btn"
                    onClick={() =>
                      loadKeywords(
                        selectedFolderId,
                        currentOrgId,
                        keywordCursor,
                        debouncedKeywordSearch,
                        keywordSortBy,
                        keywordMinOccurrences,
                        keywordLimit
                      )
                    }
                    className="px-3 py-1 bg-white border border-rose-300 rounded-md text-xs font-semibold text-rose-700 hover:bg-rose-50 shadow-xs transition-colors shrink-0"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Keywords Table */}
              <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
                {loadingKeywords ? (
                  <div
                    data-testid="keywords-loading-state"
                    className="py-16 text-center text-slate-500 flex flex-col items-center justify-center space-y-3"
                  >
                    <RefreshCw className="w-8 h-8 text-indigo-500 animate-spin" />
                    <p className="text-sm font-medium">Loading aggregated keyword intelligence...</p>
                  </div>
                ) : keywords.length === 0 ? (
                  <div
                    data-testid="empty-keywords-state"
                    className="py-16 text-center text-slate-500 space-y-2"
                  >
                    <div className="w-12 h-12 bg-slate-100 text-slate-400 rounded-full flex items-center justify-center mx-auto mb-2">
                      <Hash className="w-6 h-6" />
                    </div>
                    <h3 className="text-base font-semibold text-slate-800">No Keywords Found</h3>
                    <p className="text-xs text-slate-500 max-w-sm mx-auto">
                      {debouncedKeywordSearch
                        ? 'No keywords match the search query. Try broadening your search or adjusting filters.'
                        : 'No keywords indexed for this folder yet. Complete and verified transcripts automatically generate keywords.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse" data-testid="keywords-table">
                      <thead>
                        <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                          <th className="py-3 px-4">Keyword</th>
                          <th className="py-3 px-4">Total Mentions</th>
                          <th className="py-3 px-4">Meetings</th>
                          <th className="py-3 px-4">Normalized Form</th>
                          <th className="py-3 px-4 text-right">Contributing Meetings</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-sm">
                        {keywords.map((kw, idx) => {
                          const isExpanded = expandedKeywordIndices.has(idx);
                          return (
                            <React.Fragment key={idx}>
                              <tr data-testid={`keyword-row-${idx}`} className="hover:bg-slate-50/60 transition-colors">
                                <td className="py-3 px-4">
                                  <div className="flex items-center gap-2 font-semibold text-slate-900">
                                    <Tag className="w-3.5 h-3.5 text-indigo-500" />
                                    <span>{kw.keyword}</span>
                                  </div>
                                </td>
                                <td className="py-3 px-4">
                                  <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                                    {kw.totalOccurrences} mentions
                                  </span>
                                </td>
                                <td className="py-3 px-4 text-xs text-slate-600 font-medium">
                                  {kw.recordingCount} {kw.recordingCount === 1 ? 'meeting' : 'meetings'}
                                </td>
                                <td className="py-3 px-4 text-xs font-mono text-slate-500">
                                  {kw.normalizedKeyword}
                                </td>
                                <td className="py-3 px-4 text-right">
                                  {kw.recordings && kw.recordings.length > 0 ? (
                                    <button
                                      type="button"
                                      data-testid={`toggle-keyword-recs-${idx}`}
                                      onClick={() => toggleKeywordExpand(idx)}
                                      className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 underline"
                                    >
                                      {isExpanded
                                        ? 'Hide meetings'
                                        : `Show ${kw.recordings.length} ${
                                            kw.recordings.length === 1 ? 'meeting' : 'meetings'
                                          }`}
                                    </button>
                                  ) : (
                                    <span className="text-xs text-slate-400">—</span>
                                  )}
                                </td>
                              </tr>

                              {/* Expanded Contributing Recordings Row */}
                              {isExpanded && kw.recordings && kw.recordings.length > 0 && (
                                <tr className="bg-indigo-50/20 border-b border-indigo-100">
                                  <td colSpan={5} className="py-3 px-6">
                                    <div className="space-y-2">
                                      <div className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                                        Contributing Meetings for &quot;{kw.keyword}&quot;:
                                      </div>
                                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                        {kw.recordings.map((recRef, rIdx) => (
                                          <div
                                            key={rIdx}
                                            data-testid={`keyword-rec-ref-${idx}-${rIdx}`}
                                            className="bg-white p-2.5 rounded-lg border border-slate-200 text-xs flex items-center justify-between"
                                          >
                                            <div className="min-w-0 pr-2">
                                              <div className="font-semibold text-slate-900 truncate">
                                                {recRef.fileName || recRef.recordingId}
                                              </div>
                                              <div className="text-[11px] text-slate-500 mt-0.5">
                                                {recRef.occurrences} {recRef.occurrences === 1 ? 'mention' : 'mentions'}
                                                {recRef.speakerDistribution && Object.keys(recRef.speakerDistribution).length > 0 && (
                                                  <span> • {Object.keys(recRef.speakerDistribution).length} speakers</span>
                                                )}
                                              </div>
                                            </div>
                                            {onNavigateToTranscript && (
                                              <button
                                                type="button"
                                                onClick={() => onNavigateToTranscript(recRef.recordingId)}
                                                className="inline-flex items-center gap-1 px-2 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold rounded text-[11px] shrink-0"
                                              >
                                                <span>Transcript</span>
                                                <ExternalLink className="w-3 h-3" />
                                              </button>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Keywords Pagination Controls */}
                {keywords.length > 0 && (
                  <div
                    data-testid="keyword-pagination-controls"
                    className="bg-slate-50 border-t border-slate-200 px-4 py-3 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600"
                  >
                    <div className="font-medium">
                      Page <span className="font-bold text-slate-800">{keywordCursorStack.length + 1}</span>
                      {keywordTotal > 0 && ` of ~${keywordTotal} total keywords`}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="keyword-prev-btn"
                        onClick={handleKeywordPreviousPage}
                        disabled={keywordCursorStack.length === 0 || loadingKeywords}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-md font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Previous</span>
                      </button>

                      <button
                        type="button"
                        data-testid="keyword-next-btn"
                        onClick={handleKeywordNextPage}
                        disabled={!keywordHasMore || !keywordNextCursor || loadingKeywords}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-md font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* TAB 4: SPEAKERS — MEETING SPEAKER INTELLIGENCE                    */}
          {/* ================================================================= */}
          {activeTab === 'speakers' && (
            <div className="space-y-6" data-testid="speakers-tab-content">
              {/* Speaker Identity Notice */}
              <div className="p-3.5 bg-indigo-50/60 border border-indigo-100 rounded-xl flex items-start gap-2.5 text-xs text-indigo-900">
                <Info className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                <p>
                  <strong>Meeting Speaker Isolation:</strong> Diarization labels (e.g. &quot;Speaker 1&quot;) are strictly scoped to their respective meeting recordings. Speakers are kept distinct by meeting and never conflated across sessions.
                </p>
              </div>

              {/* Speakers Search Bar */}
              <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-xs">
                <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
                  {/* Search Input */}
                  <div className="relative flex-1 max-w-md">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      data-testid="speaker-search-input"
                      value={speakerSearch}
                      onChange={(e) => setSpeakerSearch(e.target.value)}
                      placeholder="Search speakers by display name or diarization key..."
                      className="w-full pl-9 pr-4 py-2 border border-slate-300 rounded-lg text-sm text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                    />
                  </div>

                  {/* Limit Control */}
                  <div className="flex items-center gap-2">
                    <label htmlFor="speaker-limit-select" className="text-xs font-medium text-slate-600">
                      Page Size:
                    </label>
                    <select
                      id="speaker-limit-select"
                      data-testid="speaker-limit-select"
                      value={speakerLimit}
                      onChange={(e) => setSpeakerLimit(Number(e.target.value))}
                      className="py-1.5 px-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-700 shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    >
                      <option value={25}>25</option>
                      <option value={50}>50</option>
                      <option value={100}>100</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Speaker Error Banner */}
              {speakerError && (
                <div
                  data-testid="speaker-error-banner"
                  className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-start justify-between gap-3 text-rose-800"
                >
                  <div className="flex items-start gap-3">
                    <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="font-semibold">Unable to fetch folder speakers</p>
                      <p className="mt-0.5 text-rose-700">{speakerError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="retry-speakers-btn"
                    onClick={() =>
                      loadSpeakers(
                        selectedFolderId,
                        currentOrgId,
                        speakerCursor,
                        debouncedSpeakerSearch,
                        speakerLimit
                      )
                    }
                    className="px-3 py-1 bg-white border border-rose-300 rounded-md text-xs font-semibold text-rose-700 hover:bg-rose-50 shadow-xs transition-colors shrink-0"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Speakers Table */}
              <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
                {loadingSpeakers ? (
                  <div
                    data-testid="speakers-loading-state"
                    className="py-16 text-center text-slate-500 flex flex-col items-center justify-center space-y-3"
                  >
                    <RefreshCw className="w-8 h-8 text-indigo-500 animate-spin" />
                    <p className="text-sm font-medium">Loading meeting speaker database...</p>
                  </div>
                ) : speakers.length === 0 ? (
                  <div
                    data-testid="empty-speakers-state"
                    className="py-16 text-center text-slate-500 space-y-2"
                  >
                    <div className="w-12 h-12 bg-slate-100 text-slate-400 rounded-full flex items-center justify-center mx-auto mb-2">
                      <Users className="w-6 h-6" />
                    </div>
                    <h3 className="text-base font-semibold text-slate-800">No Speakers Found</h3>
                    <p className="text-xs text-slate-500 max-w-sm mx-auto">
                      {debouncedSpeakerSearch
                        ? 'No speakers match the search query.'
                        : 'No speaker records available for this monitored folder yet.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse" data-testid="speakers-table">
                      <thead>
                        <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                          <th className="py-3 px-4">Speaker</th>
                          <th className="py-3 px-4">Diarization Key</th>
                          <th className="py-3 px-4">Meeting File</th>
                          <th className="py-3 px-4">Segments / Utterances</th>
                          <th className="py-3 px-4 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-sm">
                        {speakers.map((spk, idx) => (
                          <tr key={idx} data-testid={`speaker-row-${idx}`} className="hover:bg-slate-50/60 transition-colors">
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-2">
                                <div className="p-1.5 bg-indigo-50 text-indigo-600 rounded-md">
                                  <Users className="w-3.5 h-3.5" />
                                </div>
                                <div>
                                  <span className="font-semibold text-slate-900">{spk.displayName}</span>
                                  {spk.isCustomName && (
                                    <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                                      custom
                                    </span>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="py-3 px-4 text-xs font-mono text-slate-500">
                              {spk.diarizationKey}
                            </td>
                            <td className="py-3 px-4 text-xs text-slate-600">
                              <span className="font-medium text-slate-800" title={spk.recordingId}>
                                {spk.fileName || spk.recordingId}
                              </span>
                            </td>
                            <td className="py-3 px-4 text-xs">
                              <span className="font-semibold text-slate-700">{spk.occurrenceCount}</span> utterances
                            </td>
                            <td className="py-3 px-4 text-right">
                              {onNavigateToTranscript && (
                                <button
                                  type="button"
                                  onClick={() => onNavigateToTranscript(spk.recordingId)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold rounded text-xs transition-colors"
                                >
                                  <span>Transcript</span>
                                  <ExternalLink className="w-3 h-3" />
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Speakers Pagination Controls */}
                {speakers.length > 0 && (
                  <div
                    data-testid="speaker-pagination-controls"
                    className="bg-slate-50 border-t border-slate-200 px-4 py-3 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600"
                  >
                    <div className="font-medium">
                      Page <span className="font-bold text-slate-800">{speakerCursorStack.length + 1}</span>
                      {speakerTotal > 0 && ` of ~${speakerTotal} total speakers`}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="speaker-prev-btn"
                        onClick={handleSpeakerPreviousPage}
                        disabled={speakerCursorStack.length === 0 || loadingSpeakers}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-md font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Previous</span>
                      </button>

                      <button
                        type="button"
                        data-testid="speaker-next-btn"
                        onClick={handleSpeakerNextPage}
                        disabled={!speakerHasMore || !speakerNextCursor || loadingSpeakers}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 rounded-md font-semibold text-slate-700 shadow-xs hover:bg-slate-50 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
