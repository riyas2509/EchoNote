import React, { useState, useEffect, useCallback, useRef } from 'react';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import { db } from '../firebase';
import { 
  ClipboardList, 
  CheckCircle2, 
  Clock, 
  AlertCircle, 
  TrendingUp, 
  Info, 
  User, 
  RefreshCw, 
  Check, 
  AlertTriangle, 
  FolderGit2, 
  Layers, 
  Calendar,
  X,
  History,
  GitBranch,
  CheckCheck,
  Ban,
  Forward,
  ChevronDown,
  ShieldAlert
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { 
  ExecutionTracker, 
  ExecutionTask, 
  ProjectTask, 
  Project, 
  ContinuityItem, 
  ContinuityResolutionOutcome 
} from '../types';
import { 
  syncMeetingExecution, 
  getProjectTasks, 
  updateTask,
  getMeetingContinuity,
  resolveContinuityItem
} from '../lib/apiClient';
import {
  computeExecutionMetrics,
  computeLocalExecutionTrackerMetrics,
  isFulfilledCompleted,
  isTaskOverdue,
  isTerminalResolution,
  normalizeTaskStatus
} from '../lib/executionMetrics';

export interface ExecutionTrackerViewProps {
  tracker: ExecutionTracker;
  onChangeTracker?: (updatedTracker: ExecutionTracker) => void;
  projectId?: string;
  recordingId?: string;
  projects?: Project[];
  onTasksSynchronized?: (tasks: ProjectTask[]) => void;
  onTaskUpdated?: (task: ProjectTask) => void;
  showContinuity?: boolean;
}

interface SyncFeedback {
  type: 'success' | 'warning' | 'error';
  message: string;
  details?: string[];
}

export interface ExecuteAuthoritativeStatusChangeParams {
  taskId: string;
  newStatus: 'pending' | 'in_progress' | 'completed';
  getLatestTasks: () => ProjectTask[] | null;
  isUpdating: boolean;
  setUpdatingTaskId: (id: string | null) => void;
  setActiveDropdownTaskId: (id: string | null) => void;
  setAuthoritativeTasks: React.Dispatch<React.SetStateAction<ProjectTask[] | null>>;
  setSyncFeedback: React.Dispatch<React.SetStateAction<SyncFeedback | null>>;
  updateTaskFn?: (taskId: string, updates: { status: 'pending' | 'in_progress' | 'completed' }) => Promise<{ task?: ProjectTask }>;
  onTaskUpdated?: (task: ProjectTask) => void;
  tracker?: ExecutionTracker;
  onChangeTracker?: (updatedTracker: ExecutionTracker) => void;
}

export async function executeAuthoritativeStatusChange({
  taskId,
  newStatus,
  getLatestTasks,
  isUpdating,
  setUpdatingTaskId,
  setActiveDropdownTaskId,
  setAuthoritativeTasks,
  setSyncFeedback,
  updateTaskFn = updateTask,
  onTaskUpdated,
  tracker,
  onChangeTracker,
}: ExecuteAuthoritativeStatusChangeParams): Promise<{ blocked?: boolean; updated?: boolean }> {
  if (isUpdating) return { blocked: true };

  const currentTasks = getLatestTasks();
  const targetTask = currentTasks?.find((t) => t.id === taskId);
  if (targetTask && isTerminalResolution(targetTask)) {
    setActiveDropdownTaskId(null);
    setSyncFeedback({
      type: 'warning',
      message: `Task "${targetTask.title}" is ${targetTask.resolution?.outcome || normalizeTaskStatus(targetTask.status)} and cannot be modified or reopened.`,
    });
    return { blocked: true };
  }

  setUpdatingTaskId(taskId);
  setActiveDropdownTaskId(null);

  const previousTasks = currentTasks ? [...currentTasks] : [];
  if (currentTasks) {
    setAuthoritativeTasks((prev) =>
      prev ? prev.map((t) => (t.id === taskId ? { ...t, status: newStatus } : t)) : prev
    );
  }

  try {
    const res = await updateTaskFn(taskId, { status: newStatus });
    if (res && res.task) {
      setAuthoritativeTasks((prev) => (prev || []).map((t) => (t.id === taskId ? res.task! : t)));
      if (onTaskUpdated) {
        onTaskUpdated(res.task);
      }
    }

    // Also harmonize local tracker if callback provided
    if (onChangeTracker && tracker?.tasks) {
      const canonicalToLegacy = (st: string): 'Pending' | 'In Progress' | 'Completed' | 'Overdue' => {
        if (st === 'completed') return 'Completed';
        if (st === 'in_progress') return 'In Progress';
        return 'Pending';
      };
      const updatedLocalTasks = tracker.tasks.map((lt) => {
        if (lt.id === taskId || lt.description.includes(taskId)) {
          return { ...lt, status: canonicalToLegacy(newStatus) };
        }
        return lt;
      });
      const localMetrics = computeLocalExecutionTrackerMetrics({
        ...tracker,
        tasks: updatedLocalTasks,
      });
      onChangeTracker({
        ...tracker,
        tasks: updatedLocalTasks,
        totalTasks: localMetrics.totalTasks,
        completedTasks: localMetrics.completedTasks,
        pendingTasks: localMetrics.pendingTasks,
        overdueTasks: localMetrics.overdueTasks,
        completionRate: localMetrics.completionRate,
        delayRate: localMetrics.delayRate,
      });
    }
    return { updated: true };
  } catch (err: any) {
    console.error('[ExecutionTrackerView] Task status update failed:', err);
    setAuthoritativeTasks(previousTasks);
    setSyncFeedback({
      type: 'error',
      message: err.message || 'Failed to update task status.',
    });
    return { updated: false };
  } finally {
    setUpdatingTaskId(null);
  }
}

export function filterExecutionTrackerTasks(list: ProjectTask[], recId?: string): ProjectTask[] {
  if (!recId) return list;
  return list.filter((t: ProjectTask) =>
    t.sourceRecordingId === recId ||
    t.sourceMeetingSessionId === recId ||
    (t.sourceDecisionId && t.sourceDecisionId.includes(recId)) ||
    (t.sourceActionItem && t.sourceActionItem.includes(recId))
  );
}

export function attachExecutionTrackerSync(params: {
  projectId?: string;
  recordingId?: string;
  syncEpochRef: { current: number };
  loadAuthoritativeTasks: (projId: string, recId?: string, isStale?: () => boolean) => Promise<void>;
  showContinuity?: boolean;
  loadContinuityContext: (projId: string, recId?: string) => Promise<void>;
  subscribeProjectTasks: (
    projId: string,
    onData: (rawTasks: ProjectTask[]) => void,
    onError: (err: any) => void
  ) => () => void;
  setAuthoritativeTasks: (tasks: ProjectTask[] | null) => void;
  setIsLoadingAuthoritative: (loading: boolean) => void;
  setSyncFeedback: (fb: { type: 'success' | 'warning' | 'error'; message: string } | null) => void;
  setContinuityItems: (items: any[]) => void;
}): () => void {
  const {
    projectId,
    recordingId,
    syncEpochRef,
    loadAuthoritativeTasks,
    showContinuity,
    loadContinuityContext,
    subscribeProjectTasks,
    setAuthoritativeTasks,
    setIsLoadingAuthoritative,
    setSyncFeedback,
    setContinuityItems,
  } = params;

  if (!projectId) {
    setAuthoritativeTasks(null);
    setContinuityItems([]);
    return () => {};
  }

  const epoch = ++syncEpochRef.current;
  let cancelled = false;
  let snapshotReceived = false;

  void loadAuthoritativeTasks(
    projectId,
    recordingId,
    () => cancelled || snapshotReceived || epoch !== syncEpochRef.current
  );
  if (showContinuity) {
    void loadContinuityContext(projectId, recordingId);
  }

  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = subscribeProjectTasks(
      projectId,
      (raw) => {
        if (cancelled || epoch !== syncEpochRef.current) return;
        snapshotReceived = true;
        setAuthoritativeTasks(filterExecutionTrackerTasks(raw, recordingId));
        setIsLoadingAuthoritative(false);
      },
      (err) => {
        if (cancelled) return;
        console.warn('[ExecutionTrackerView] Real-time task listener error:', err);
        setSyncFeedback({
          type: 'warning',
          message: err?.message || 'Real-time task synchronization error; showing latest loaded tasks.'
        });
      }
    );
  } catch (listenerErr: any) {
    console.warn('[ExecutionTrackerView] Unable to attach real-time task listener:', listenerErr);
    setSyncFeedback({
      type: 'warning',
      message: listenerErr?.message || 'Unable to attach real-time task listener.'
    });
  }

  return () => {
    cancelled = true;
    if (unsubscribe) unsubscribe();
  };
}

const ExecutionTrackerView: React.FC<ExecutionTrackerViewProps> = ({ 
  tracker, 
  onChangeTracker,
  projectId,
  recordingId,
  projects = [],
  onTasksSynchronized,
  onTaskUpdated,
  showContinuity = true
}) => {
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projectId || '');
  const [authoritativeTasks, setAuthoritativeTasks] = useState<ProjectTask[] | null>(null);
  const authoritativeTasksRef = useRef<ProjectTask[] | null>(authoritativeTasks);
  authoritativeTasksRef.current = authoritativeTasks;
  const [isLoadingAuthoritative, setIsLoadingAuthoritative] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncFeedback, setSyncFeedback] = useState<SyncFeedback | null>(null);
  const [activeDropdownTaskId, setActiveDropdownTaskId] = useState<string | null>(null);
  const [updatingTaskId, setUpdatingTaskId] = useState<string | null>(null);

  // Continuity state
  const [continuityItems, setContinuityItems] = useState<ContinuityItem[]>([]);
  const [priorMeetings, setPriorMeetings] = useState<Array<{ id: string; title: string; date: string | null }>>([]);
  const [isLoadingContinuity, setIsLoadingContinuity] = useState<boolean>(false);
  const [resolvingItemId, setResolvingItemId] = useState<string | null>(null);
  const [activeContinuityDropdownId, setActiveContinuityDropdownId] = useState<string | null>(null);

  // Sync selectedProjectId if incoming prop updates
  useEffect(() => {
    if (projectId && projectId !== selectedProjectId) {
      setSelectedProjectId(projectId);
    }
  }, [projectId]);

  const effectiveProjectId = projectId || selectedProjectId;

  const syncEpochRef = useRef<number>(0);

  const filterTasksForScope = useCallback((list: ProjectTask[], recId?: string): ProjectTask[] => {
    return filterExecutionTrackerTasks(list, recId);
  }, []);

  // Load authoritative project tasks for this project (and optional recording)
  const loadAuthoritativeTasks = useCallback(async (
    projId: string,
    recId?: string,
    isStale?: () => boolean
  ) => {
    if (!projId) return;
    setIsLoadingAuthoritative(true);
    try {
      const res = await getProjectTasks(projId);
      if (isStale?.()) return;
      if (res && Array.isArray(res.tasks)) {
        setAuthoritativeTasks(filterTasksForScope(res.tasks, recId));
      }
    } catch (err: any) {
      if (isStale?.()) return;
      console.warn('[ExecutionTrackerView] Unable to load authoritative project tasks:', err);
      setSyncFeedback((prev) => prev || {
        type: 'warning',
        message: err?.message || 'Unable to load authoritative project tasks; showing local meeting tracker.'
      });
    } finally {
      if (!isStale?.()) {
        setIsLoadingAuthoritative(false);
      }
    }
  }, [filterTasksForScope]);

  // Load continuity items (carried-forward commitments and deferred topics from prior meetings)
  const loadContinuityContext = useCallback(async (projId: string, recId?: string) => {
    if (!projId) return;
    setIsLoadingContinuity(true);
    try {
      const res = await getMeetingContinuity(projId, recId);
      if (res && res.success) {
        setContinuityItems(res.items || []);
        setPriorMeetings(res.priorMeetings || []);
      }
    } catch (err: any) {
      console.warn('[ExecutionTrackerView] Unable to load meeting continuity context:', err);
      setSyncFeedback((prev) => prev || {
        type: 'warning',
        message: err?.message || 'Unable to load meeting continuity context.'
      });
    } finally {
      setIsLoadingContinuity(false);
    }
  }, []);

  // Fetch on mount or when effective project or recording changes, plus real-time onSnapshot sync
  useEffect(() => {
    return attachExecutionTrackerSync({
      projectId: effectiveProjectId,
      recordingId,
      syncEpochRef,
      loadAuthoritativeTasks,
      showContinuity,
      loadContinuityContext,
      subscribeProjectTasks: (projId, onData, onError) => {
        const qTasks = query(collection(db, 'tasks'), where('projectId', '==', projId));
        return onSnapshot(
          qTasks,
          (snapshot) => {
            const raw: ProjectTask[] = [];
            snapshot.forEach((docSnap) => {
              raw.push({ id: docSnap.id, ...(docSnap.data() as any) } as ProjectTask);
            });
            onData(raw);
          },
          onError
        );
      },
      setAuthoritativeTasks,
      setIsLoadingAuthoritative,
      setSyncFeedback,
      setContinuityItems,
    });
  }, [effectiveProjectId, recordingId, loadAuthoritativeTasks, loadContinuityContext, showContinuity]);

  // Determine whether to use authoritative tasks or local extracted tracker
  const hasAuthoritativeTasks = authoritativeTasks !== null && authoritativeTasks.length > 0;

  // Compute metrics: either from authoritative project tasks via shared helper or from fallback tracker
  const nowDate = new Date();
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const activeMetrics = hasAuthoritativeTasks
    ? computeExecutionMetrics(authoritativeTasks, nowDate)
    : computeLocalExecutionTrackerMetrics(tracker, nowDate);

  const totalTasks = activeMetrics.totalTasks;
  const completedTasks = activeMetrics.completedTasks;
  const pendingTasks = activeMetrics.activeTasks;
  const overdueTasks = activeMetrics.overdueTasks;
  const completionRate = activeMetrics.completionRate;
  const delayRate = activeMetrics.delayRate;

  const stats = [
    { 
      label: 'Total Tasks', 
      value: totalTasks, 
      icon: <ClipboardList size={20} className="text-slate-500" />,
      color: 'text-slate-900'
    },
    { 
      label: 'Completed', 
      value: completedTasks, 
      icon: <CheckCircle2 size={20} className="text-emerald-500" />,
      color: 'text-emerald-600'
    },
    { 
      label: 'Pending / In Progress', 
      value: pendingTasks, 
      icon: <Clock size={20} className="text-amber-500" />,
      color: 'text-amber-600'
    },
    { 
      label: 'Overdue', 
      value: overdueTasks, 
      icon: <AlertCircle size={20} className="text-rose-500" />,
      color: 'text-rose-600'
    }
  ];

  // In-flight safe execution synchronization
  const handleSyncExecution = async () => {
    if (isSyncing) return; // Prevent duplicate in-flight submissions
    
    if (!effectiveProjectId) {
      setSyncFeedback({
        type: 'warning',
        message: 'No project selected. Please choose a project to synchronize tasks to the project execution engine.'
      });
      return;
    }

    if (!recordingId) {
      setSyncFeedback({
        type: 'warning',
        message: 'No meeting or recording ID associated with this session. Cannot synchronize.'
      });
      return;
    }

    setIsSyncing(true);
    setSyncFeedback(null);

    try {
      const res = await syncMeetingExecution(effectiveProjectId, recordingId, {
        syncDecisions: true,
        syncActionItems: true
      });

      const created = res.summary?.createdTasksCount ?? 0;
      const reused = res.summary?.reusedTasksCount ?? 0;
      const skippedCount = res.summary?.skippedItemsCount ?? (res.skipped ? res.skipped.length : 0);

      let msg = res.message || `Successfully synchronized ${created + reused} task(s) to project (${created} created, ${reused} reused).`;
      if (skippedCount > 0) {
        msg += ` ${skippedCount} item(s) skipped due to missing properties.`;
      }

      const skippedList = Array.isArray(res.skipped) 
        ? res.skipped.map(s => `${s.title}: ${s.message || s.reason}`)
        : undefined;

      setSyncFeedback({
        type: skippedCount > 0 && created === 0 && reused === 0 ? 'warning' : 'success',
        message: msg,
        details: skippedList && skippedList.length > 0 ? skippedList : undefined
      });

      // Refresh authoritative tasks and continuity context
      await Promise.all([
        loadAuthoritativeTasks(effectiveProjectId, recordingId),
        loadContinuityContext(effectiveProjectId, recordingId)
      ]);

      if (onTasksSynchronized) {
        try {
          const fresh = await getProjectTasks(effectiveProjectId);
          const matching = (fresh.tasks || []).filter((t: ProjectTask) => 
            t.sourceRecordingId === recordingId || 
            t.sourceMeetingSessionId === recordingId ||
            (t.sourceDecisionId && t.sourceDecisionId.includes(recordingId)) ||
            (t.sourceActionItem && t.sourceActionItem.includes(recordingId))
          );
          onTasksSynchronized(matching);
        } catch {
          // ignore notification refresh error
        }
      }
    } catch (err: any) {
      console.error('[ExecutionTrackerView] Sync execution failed:', err);
      setSyncFeedback({
        type: 'error',
        message: err.message || 'Failed to synchronize execution items with project tasks.'
      });
    } finally {
      setIsSyncing(false);
    }
  };

  // Authoritative status change (PATCH /api/tasks/:taskId) with terminal-task guard
  const handleAuthoritativeStatusChange = async (taskId: string, newStatus: 'pending' | 'in_progress' | 'completed') => {
    await executeAuthoritativeStatusChange({
      taskId,
      newStatus,
      getLatestTasks: () => authoritativeTasksRef.current,
      isUpdating: Boolean(updatingTaskId),
      setUpdatingTaskId,
      setActiveDropdownTaskId,
      setAuthoritativeTasks,
      setSyncFeedback,
      onTaskUpdated,
      tracker,
      onChangeTracker,
    });
  };

  // Continuity item resolution handler
  const handleResolveContinuity = async (item: ContinuityItem, outcome: ContinuityResolutionOutcome) => {
    if (!effectiveProjectId || !recordingId || resolvingItemId) return;
    setResolvingItemId(item.id);
    setActiveContinuityDropdownId(null);

    try {
      await resolveContinuityItem(effectiveProjectId, recordingId, {
        itemId: item.id,
        taskId: item.taskId,
        outcome
      });

      // Optimistically remove or update continuity items
      if (outcome === 'resolved' || outcome === 'superseded' || outcome === 'cancelled') {
        setContinuityItems(prev => prev.filter(ci => ci.id !== item.id));
      } else {
        setContinuityItems(prev => prev.map(ci => ci.id === item.id ? { ...ci, status: outcome } : ci));
      }

      // Refresh authoritative project tasks if linked to a task
      if (item.taskId) {
        await loadAuthoritativeTasks(effectiveProjectId, recordingId);
        onTaskUpdated?.();
      }
    } catch (err: any) {
      console.error('[ExecutionTrackerView] Continuity resolution failed:', err);
      setSyncFeedback({
        type: 'error',
        message: err.message || 'Failed to record continuity item outcome.'
      });
    } finally {
      setResolvingItemId(null);
    }
  };

  // Fallback status change for detached local tracker
  const handleLocalStatusChange = (taskId: string, newStatus: 'Pending' | 'In Progress' | 'Completed' | 'Overdue') => {
    if (!onChangeTracker) return;

    const updatedTasks = tracker.tasks.map((t) => {
      if (t.id === taskId) {
        return { ...t, status: newStatus };
      }
      return t;
    });

    const localMetrics = computeLocalExecutionTrackerMetrics({ ...tracker, tasks: updatedTasks });

    const updatedTracker: ExecutionTracker = {
      ...tracker,
      totalTasks: localMetrics.totalTasks,
      completedTasks: localMetrics.completedTasks,
      pendingTasks: localMetrics.activeTasks,
      overdueTasks: localMetrics.overdueTasks,
      completionRate: localMetrics.completionRate,
      delayRate: localMetrics.delayRate,
      tasks: updatedTasks
    };

    onChangeTracker(updatedTracker);
  };

  const selectedProjectObj = projects.find(p => p.id === effectiveProjectId);

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
      {/* Header & Controls */}
      <div className="bg-brand-primary/5 border border-brand-primary/10 rounded-2xl p-8 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center space-x-3">
              <TrendingUp size={24} className="text-brand-primary" />
              <h3 className="text-xl font-bold text-brand-primary uppercase tracking-widest">Execution Intelligence</h3>
              {hasAuthoritativeTasks && (
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-200">
                  Authoritative Project Tasks
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 font-medium">
              {hasAuthoritativeTasks 
                ? 'Tasks synchronized directly into the project task engine.'
                : 'Extracted meeting actions and decisions ready for project task synchronization.'}
            </p>
          </div>

          <div className="flex items-center space-x-6">
            <div className="text-right">
              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Completion Rate</p>
              <p className="text-2xl font-black text-emerald-600">{completionRate}%</p>
            </div>
            <div className="text-right">
              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Delay Rate</p>
              <p className="text-2xl font-black text-rose-600">{delayRate}%</p>
            </div>
          </div>
        </div>

        {/* Project Association & Synchronization Bar */}
        <div className="pt-4 border-t border-brand-primary/10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center space-x-3">
            <FolderGit2 size={18} className="text-slate-400 shrink-0" />
            {effectiveProjectId ? (
              <div className="flex items-center space-x-2">
                <span className="text-xs font-bold text-slate-700">Project:</span>
                <span className="px-2 py-1 rounded bg-slate-100 text-xs font-bold text-slate-800 font-mono">
                  {selectedProjectObj ? selectedProjectObj.name : effectiveProjectId}
                </span>
              </div>
            ) : projects && projects.length > 0 ? (
              <div className="flex items-center space-x-2">
                <span className="text-xs font-bold text-slate-600">Select Project:</span>
                <select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                  className="text-xs font-bold text-slate-800 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-brand-primary"
                >
                  <option value="">-- Choose Project --</option>
                  {projects.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>
            ) : (
              <div className="flex items-center space-x-2 text-xs text-amber-700 bg-amber-50 px-3 py-1.5 rounded-lg border border-amber-200">
                <AlertCircle size={14} />
                <span>No project associated. Connect recording to a project to sync execution.</span>
              </div>
            )}
          </div>

          <div className="flex items-center space-x-3">
            <button
              onClick={handleSyncExecution}
              disabled={isSyncing || !effectiveProjectId || !recordingId}
              data-testid="sync-execution-button"
              className={`px-4 py-2 rounded-xl text-xs font-bold uppercase tracking-wider flex items-center space-x-2 shadow-sm transition-all duration-200 ${
                isSyncing || !effectiveProjectId || !recordingId
                  ? 'bg-slate-100 text-slate-400 cursor-not-allowed border border-slate-200'
                  : 'bg-brand-primary hover:bg-brand-primary/90 text-white cursor-pointer active:scale-95'
              }`}
            >
              <RefreshCw size={14} className={isSyncing ? 'animate-spin' : ''} />
              <span>{isSyncing ? 'Synchronizing...' : hasAuthoritativeTasks ? 'Re-sync with Project' : 'Sync to Project Tasks'}</span>
            </button>
          </div>
        </div>

        {/* Sync Feedback Alert */}
        <AnimatePresence>
          {syncFeedback && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className={`p-4 rounded-xl border text-xs font-medium relative ${
                syncFeedback.type === 'success' 
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : syncFeedback.type === 'warning'
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              <div className="flex items-start justify-between">
                <div className="flex items-start space-x-2">
                  {syncFeedback.type === 'success' && <Check size={16} className="mt-0.5 text-emerald-600 shrink-0" />}
                  {syncFeedback.type === 'warning' && <AlertTriangle size={16} className="mt-0.5 text-amber-600 shrink-0" />}
                  {syncFeedback.type === 'error' && <AlertCircle size={16} className="mt-0.5 text-rose-600 shrink-0" />}
                  <div className="space-y-1">
                    <p className="font-bold">{syncFeedback.message}</p>
                    {syncFeedback.details && syncFeedback.details.length > 0 && (
                      <ul className="list-disc list-inside space-y-0.5 text-[11px] text-slate-600 pt-1">
                        {syncFeedback.details.map((d, i) => (
                          <li key={i}>{d}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
                <button 
                  onClick={() => setSyncFeedback(null)} 
                  className="text-slate-400 hover:text-slate-600 ml-4 p-1"
                >
                  <X size={14} />
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        
        {/* Key Insights */}
        {tracker.keyInsights && tracker.keyInsights.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {tracker.keyInsights.map((insight, idx) => (
              <div key={idx} className="flex items-center space-x-3 bg-white/50 p-3 rounded-xl border border-brand-primary/5">
                <div className="w-2 h-2 rounded-full bg-brand-primary" />
                <p className="text-sm font-bold text-slate-700">{insight}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Stats Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {stats.map((s, idx) => (
          <motion.div 
            key={idx}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ delay: idx * 0.1 }}
            className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-2"
          >
            <div className="flex items-center space-x-2">
              {s.icon}
              <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">{s.label}</span>
            </div>
            <p className={`text-3xl font-black ${s.color}`}>{s.value}</p>
          </motion.div>
        ))}
      </div>

      {/* Step 3.2 — Meeting Continuity: Carried-Forward Commitments & Blockers */}
      {showContinuity && effectiveProjectId && (
        <div className="bg-white border border-purple-200 rounded-2xl overflow-hidden shadow-sm">
          <div className="px-8 py-4 border-b border-purple-100 bg-purple-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center space-x-3">
              <History size={18} className="text-purple-600" />
              <div>
                <h4 className="text-sm font-bold text-purple-950 uppercase tracking-widest">
                  Meeting-to-Meeting Continuity & Open Commitments
                </h4>
                <p className="text-[11px] text-purple-700 font-medium">
                  {continuityItems.length > 0 
                    ? `${continuityItems.length} unresolved item(s) carried forward from prior project meetings`
                    : 'All commitments from prior meetings are resolved or up to date.'}
                </p>
              </div>
            </div>
            <div className="flex items-center space-x-2">
              {isLoadingContinuity && <RefreshCw size={12} className="animate-spin text-purple-400" />}
              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-purple-100 text-purple-800 border border-purple-200">
                Prior Context
              </span>
            </div>
          </div>

          <div className="divide-y divide-purple-100/60">
            {continuityItems.length > 0 ? (
              continuityItems.map((item) => {
                const isBlocked = item.type === 'blocker';
                const isResolving = resolvingItemId === item.id;

                return (
                  <div key={item.id} className="p-6 hover:bg-purple-50/30 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-4 group">
                    <div className="flex items-start space-x-4">
                      <div className={`mt-1.5 w-2.5 h-2.5 rounded-full shrink-0 ${
                        isBlocked ? 'bg-rose-500' : 
                        item.type === 'open_commitment' ? 'bg-amber-500' :
                        item.type === 'deferred_topic' ? 'bg-purple-500' : 'bg-blue-500'
                      }`} />
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-bold text-slate-800 group-hover:text-purple-900 transition-colors">
                            {item.title}
                          </p>
                          <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider ${
                            isBlocked ? 'bg-rose-100 text-rose-800' :
                            item.type === 'open_commitment' ? 'bg-amber-100 text-amber-800' :
                            item.type === 'deferred_topic' ? 'bg-purple-100 text-purple-800' : 'bg-slate-100 text-slate-700'
                          }`}>
                            {item.type.replace('_', ' ')}
                          </span>
                          {item.sourceMeetingTitle && (
                            <span className="px-2 py-0.5 rounded text-[9px] font-bold text-slate-600 bg-slate-100 border border-slate-200 flex items-center space-x-1">
                              <span>From: {item.sourceMeetingTitle}</span>
                              {item.sourceMeetingDate && (
                                <span className="font-mono text-[8px] text-slate-400">
                                  ({new Date(item.sourceMeetingDate).toLocaleDateString([], { month: 'short', day: 'numeric' })})
                                </span>
                              )}
                            </span>
                          )}
                          {item.revisitedMeetingIds && item.revisitedMeetingIds.length > 0 && (
                            <span className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-sky-50 text-sky-700 border border-sky-100">
                              Revisited {item.revisitedMeetingIds.length}x
                            </span>
                          )}
                        </div>

                        {item.description && (
                          <p className="text-xs text-slate-500 line-clamp-2">{item.description}</p>
                        )}

                        <div className="flex flex-wrap items-center gap-4 text-xs font-medium text-slate-500">
                          {item.assignee && (item.assignee.name || item.assignee.email) && (
                            <div className="flex items-center space-x-1.5">
                              <User size={12} className="text-slate-400" />
                              <span>{item.assignee.name || item.assignee.email}</span>
                            </div>
                          )}
                          {item.dueDate && (
                            <div className="flex items-center space-x-1.5 font-mono text-[11px]">
                              <Calendar size={12} className="text-slate-400" />
                              <span>Due {item.dueDate.split('T')[0]}</span>
                            </div>
                          )}
                          {item.blockingPrerequisites && item.blockingPrerequisites.length > 0 && (
                            <div className="flex items-center space-x-1 text-rose-600 font-bold text-[10px]">
                              <ShieldAlert size={12} />
                              <span>Blocked by {item.blockingPrerequisites.length} prerequisite(s)</span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Outcome / Resolution Actions */}
                    <div className="flex items-center space-x-3 shrink-0 relative">
                      <button
                        disabled={isResolving}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveContinuityDropdownId(activeContinuityDropdownId === item.id ? null : item.id);
                        }}
                        className={`px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border transition-all duration-150 flex items-center space-x-1.5 ${
                          isResolving 
                            ? 'bg-slate-100 text-slate-400 cursor-not-allowed border-slate-200' 
                            : 'bg-white hover:bg-purple-50 text-purple-900 border-purple-200 active:scale-95 cursor-pointer shadow-sm'
                        }`}
                      >
                        {isResolving && <RefreshCw size={10} className="animate-spin" />}
                        <span>Update Outcome</span>
                        <ChevronDown size={10} />
                      </button>

                      {activeContinuityDropdownId === item.id && (
                        <>
                          <div 
                            className="fixed inset-0 z-10" 
                            onClick={(e) => {
                              e.stopPropagation();
                              setActiveContinuityDropdownId(null);
                            }} 
                          />
                          <div className="absolute right-0 mt-8 w-44 bg-white border border-slate-200 rounded-lg shadow-lg py-1.5 z-20 animate-in fade-in slide-in-from-top-1 duration-150 text-left space-y-0.5">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleResolveContinuity(item, 'resolved');
                              }}
                              className="w-full text-left px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider flex items-center space-x-2 text-emerald-700 hover:bg-emerald-50"
                            >
                              <CheckCheck size={12} className="text-emerald-500" />
                              <span>Mark Resolved</span>
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleResolveContinuity(item, 'superseded');
                              }}
                              className="w-full text-left px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider flex items-center space-x-2 text-blue-700 hover:bg-blue-50"
                            >
                              <Forward size={12} className="text-blue-500" />
                              <span>Mark Superseded</span>
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleResolveContinuity(item, 'deferred');
                              }}
                              className="w-full text-left px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider flex items-center space-x-2 text-purple-700 hover:bg-purple-50"
                            >
                              <History size={12} className="text-purple-500" />
                              <span>Defer to Later</span>
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleResolveContinuity(item, 'cancelled');
                              }}
                              className="w-full text-left px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider flex items-center space-x-2 text-rose-700 hover:bg-rose-50"
                            >
                              <Ban size={12} className="text-rose-500" />
                              <span>Cancel Item</span>
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="p-8 text-center text-xs text-slate-400 italic">
                No open commitments or unresolved topics carried forward from previous meetings.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Task List: Authoritative Tasks or Local Extracted Tasks */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
        <div className="px-8 py-4 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between">
          <div className="flex items-center space-x-2">
            <h4 className="text-sm font-bold text-slate-800 uppercase tracking-widest">
              {hasAuthoritativeTasks ? 'Current Meeting Task Breakdown' : 'Extracted Task Breakdown'}
            </h4>
            {isLoadingAuthoritative && (
              <RefreshCw size={12} className="animate-spin text-slate-400" />
            )}
          </div>
          <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest font-mono">
            {hasAuthoritativeTasks ? 'Live Project Status' : 'Recording Status Mirror'}
          </span>
        </div>

        <div className="divide-y divide-slate-100">
          {/* Authoritative Tasks Rendering */}
          {hasAuthoritativeTasks ? (
            authoritativeTasks.map((task) => {
              const isOverdue = isTaskOverdue(task, todayStart);
              const isUpdating = updatingTaskId === task.id;
              const isFulfilled = isFulfilledCompleted(task);
              const isTerminal = isTerminalResolution(task);
              const normStatus = normalizeTaskStatus(task.status);

              return (
                <div key={task.id} className="p-6 hover:bg-slate-50 transition-colors flex items-center justify-between group">
                  <div className="flex items-start space-x-4">
                    <div className={`mt-1.5 w-2.5 h-2.5 rounded-full shrink-0 ${
                      isFulfilled ? 'bg-emerald-500' :
                      isTerminal ? 'bg-slate-400' :
                      normStatus === 'in_progress' ? 'bg-blue-500' :
                      isOverdue ? 'bg-rose-500' : 'bg-amber-500'
                    }`} />
                    <div className="space-y-1.5">
                      <div className="flex items-center space-x-2">
                        <p className="text-sm font-bold text-slate-800 group-hover:text-brand-primary transition-colors">
                          {task.title}
                        </p>
                        {task.sourceType && (
                          <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider ${
                            task.sourceType === 'meeting_decision' 
                              ? 'bg-purple-100 text-purple-700' 
                              : 'bg-blue-100 text-blue-700'
                          }`}>
                            {task.sourceType === 'meeting_decision' ? 'Decision' : 'Action Item'}
                          </span>
                        )}
                        {task.priority && (
                          <span className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase tracking-wider ${
                            task.priority === 'urgent' ? 'bg-rose-100 text-rose-700' :
                            task.priority === 'high' ? 'bg-amber-100 text-amber-700' :
                            task.priority === 'medium' ? 'bg-sky-100 text-sky-700' :
                            'bg-slate-100 text-slate-600'
                          }`}>
                            {task.priority}
                          </span>
                        )}
                        {isOverdue && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-black uppercase tracking-wider bg-rose-100 text-rose-700">
                            Overdue
                          </span>
                        )}
                        {task.resolution && (
                          <span className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase tracking-wider ${
                            task.resolution.outcome === 'resolved' ? 'bg-emerald-100 text-emerald-800' :
                            task.resolution.outcome === 'superseded' ? 'bg-indigo-100 text-indigo-800' :
                            task.resolution.outcome === 'cancelled' || task.resolution.outcome === 'canceled' ? 'bg-rose-100 text-rose-800' :
                            'bg-purple-100 text-purple-800'
                          }`}>
                            {task.resolution.outcome}
                          </span>
                        )}
                      </div>

                      {task.description && task.description !== task.title && (
                        <p className="text-xs text-slate-500 line-clamp-2">{task.description}</p>
                      )}

                      <div className="flex items-center space-x-4 text-xs font-medium text-slate-500">
                        <div className="flex items-center space-x-1.5">
                          <User size={12} className="text-slate-400" />
                          <span>{task.assigneeName || task.assigneeEmail || 'Unassigned'}</span>
                        </div>
                        {task.dueDate && (
                          <div className="flex items-center space-x-1.5 font-mono text-[11px]">
                            <Calendar size={12} className="text-slate-400" />
                            <span>Due {task.dueDate.split('T')[0]}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Status Dropdown */}
                  <div className="flex items-center space-x-4 relative">
                    <button
                      disabled={isUpdating || isTerminal}
                      title={isTerminal ? 'Terminal superseded/cancelled tasks cannot be reopened.' : undefined}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isTerminal) {
                          setActiveDropdownTaskId(activeDropdownTaskId === task.id ? null : task.id);
                        }
                      }}
                      className={`px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest border transition-all duration-150 flex items-center space-x-1 ${
                        isFulfilled ? 'bg-emerald-50 border-emerald-100 text-emerald-600' : 
                        isTerminal ? 'bg-slate-100 border-slate-200 text-slate-600' :
                        normStatus === 'in_progress' ? 'bg-blue-50 border-blue-100 text-blue-600' :
                        'bg-amber-50 border-amber-100 text-amber-600'
                      } ${!isUpdating && !isTerminal ? 'hover:opacity-80 active:scale-95 cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}
                    >
                      {isUpdating && <RefreshCw size={10} className="animate-spin mr-1" />}
                      <span>
                        {isTerminal
                          ? (task.resolution?.outcome || normStatus).replace(/_/g, ' ')
                          : isFulfilled
                            ? 'completed'
                            : normStatus === 'in_progress'
                              ? 'In Progress'
                              : task.status}
                      </span>
                    </button>

                    {activeDropdownTaskId === task.id && (
                      <>
                        <div 
                          className="fixed inset-0 z-10" 
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveDropdownTaskId(null);
                          }} 
                        />
                        <div className="absolute right-0 mt-8 w-36 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-20 animate-in fade-in slide-in-from-top-1 duration-150 text-left">
                          {(['pending', 'in_progress', 'completed'] as const).map((status) => (
                            <button
                              key={status}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleAuthoritativeStatusChange(task.id, status);
                              }}
                              className={`w-full text-left px-4 py-2 text-[10px] font-black uppercase tracking-widest flex items-center space-x-2 hover:bg-slate-50 ${
                                task.status === status ? 'text-brand-primary bg-slate-50' : 'text-slate-600'
                              }`}
                            >
                              <div className={`w-2 h-2 rounded-full shrink-0 ${
                                status === 'completed' ? 'bg-emerald-500' :
                                status === 'in_progress' ? 'bg-blue-500' : 'bg-amber-500'
                              }`} />
                              <span>{status === 'in_progress' ? 'In Progress' : status}</span>
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          ) : (
            // Extracted Local Tasks Fallback
            tracker.tasks.map((task) => {
              const localNorm = normalizeTaskStatus(task.status);
              const localFulfilled = isFulfilledCompleted(task as any);
              const localTerminal = isTerminalResolution(task as any);
              return (
              <div key={task.id} className="p-6 hover:bg-slate-50 transition-colors flex items-center justify-between group">
                <div className="flex items-start space-x-4">
                  <div className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${
                    localFulfilled ? 'bg-emerald-500' : 
                    localTerminal ? 'bg-slate-400' :
                    localNorm === 'in progress' || localNorm === 'in_progress' ? 'bg-blue-500' :
                    localNorm === 'overdue' ? 'bg-rose-500' : 'bg-amber-500'
                  }`} />
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-slate-800 group-hover:text-brand-primary transition-colors">{task.description}</p>
                    <div className="flex items-center space-x-3">
                      <div className="flex items-center space-x-1.5">
                        <User size={12} className="text-slate-400" />
                        <span className="text-xs font-medium text-slate-500">{task.assignee}</span>
                      </div>
                    </div>
                  </div>
                </div>
                <div className="flex items-center space-x-4 relative">
                  <button
                    disabled={!onChangeTracker}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onChangeTracker) {
                        setActiveDropdownTaskId(activeDropdownTaskId === task.id ? null : task.id);
                      }
                    }}
                    className={`px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest border transition-all duration-150 ${
                      localFulfilled ? 'bg-emerald-50 border-emerald-100 text-emerald-600' : 
                      localTerminal ? 'bg-slate-100 border-slate-200 text-slate-600' :
                      localNorm === 'in progress' || localNorm === 'in_progress' ? 'bg-blue-50 border-blue-100 text-blue-600' :
                      localNorm === 'overdue' ? 'bg-rose-50 border-rose-100 text-rose-600' : 
                      'bg-amber-50 border-amber-100 text-amber-600'
                    } ${onChangeTracker ? 'hover:opacity-80 active:scale-95 cursor-pointer' : 'cursor-default'}`}
                  >
                    {task.status}
                  </button>

                  {activeDropdownTaskId === task.id && (
                    <>
                      <div 
                        className="fixed inset-0 z-10" 
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveDropdownTaskId(null);
                        }} 
                      />
                      <div className="absolute right-0 mt-8 w-36 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-20 animate-in fade-in slide-in-from-top-1 duration-150 text-left">
                        {(['Pending', 'In Progress', 'Completed', 'Overdue'] as const).map((status) => (
                          <button
                            key={status}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleLocalStatusChange(task.id, status);
                              setActiveDropdownTaskId(null);
                            }}
                            className={`w-full text-left px-4 py-2 text-[10px] font-black uppercase tracking-widest flex items-center space-x-2 hover:bg-slate-50 ${
                              task.status === status ? 'text-brand-primary bg-slate-50' : 'text-slate-600'
                            }`}
                          >
                            <div className={`w-2 h-2 rounded-full shrink-0 ${
                              status === 'Completed' ? 'bg-emerald-500' :
                              status === 'In Progress' ? 'bg-blue-500' :
                              status === 'Overdue' ? 'bg-rose-500' : 'bg-amber-500'
                            }`} />
                            <span>{status}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
              );
            })
          )}

          {/* Empty state */}
          {((hasAuthoritativeTasks && authoritativeTasks.length === 0) || (!hasAuthoritativeTasks && tracker.tasks.length === 0)) && (
            <div className="p-12 text-center">
              <p className="text-slate-400 text-sm italic">No tasks found for execution tracking.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default ExecutionTrackerView;
