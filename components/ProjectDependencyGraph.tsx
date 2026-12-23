import React, { useMemo, useState, useEffect } from 'react';
import {
  GitBranch,
  CheckCircle2,
  Lock,
  AlertTriangle,
  Clock,
  ArrowRight,
  Search,
  User,
  Calendar,
  Info,
  X,
} from 'lucide-react';
import type { ProjectTask } from '../types';
import {
  buildProjectDependencyGraph,
  DependencyGraphNode,
  DependencyVisualStatus,
} from '../lib/dependencyGraph';

interface ProjectDependencyGraphProps {
  tasks: ProjectTask[];
  loading?: boolean;
  projectName?: string;
  initialSelectedTaskId?: string | null;
}

const NODE_WIDTH = 248;
const NODE_HEIGHT = 116;
const COL_GAP = 76;
const ROW_GAP = 20;
const CANVAS_PAD = 24;

const STATUS_BADGE_STYLES: Record<
  DependencyVisualStatus,
  { badge: string; border: string; label: string }
> = {
  completed: {
    badge: 'bg-emerald-100 text-emerald-800 border-emerald-200',
    border: 'border-emerald-200 bg-emerald-50/40',
    label: 'Completed',
  },
  blocked: {
    badge: 'bg-rose-100 text-rose-800 border-rose-200',
    border: 'border-rose-200 bg-rose-50/40',
    label: 'Blocked',
  },
  overdue: {
    badge: 'bg-red-100 text-red-800 border-red-200',
    border: 'border-red-200 bg-red-50/40',
    label: 'Overdue',
  },
  active: {
    badge: 'bg-indigo-100 text-indigo-800 border-indigo-200',
    border: 'border-slate-200 bg-white',
    label: 'Active',
  },
  terminal: {
    badge: 'bg-slate-100 text-slate-700 border-slate-300',
    border: 'border-slate-200 bg-slate-50/70',
    label: 'Cancelled / Superseded',
  },
};

export const ProjectDependencyGraph: React.FC<ProjectDependencyGraphProps> = ({
  tasks,
  loading = false,
  projectName,
  initialSelectedTaskId = null,
}) => {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(initialSelectedTaskId);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | DependencyVisualStatus>('all');
  const [connectedOnly, setConnectedOnly] = useState(false);

  const graph = useMemo(() => buildProjectDependencyGraph(tasks), [tasks]);
  const terminalCount = useMemo(
    () => graph.nodes.filter((n) => n.visualStatus === 'terminal').length,
    [graph.nodes]
  );

  // Clear stale selection if task was removed or project changed
  useEffect(() => {
    if (selectedTaskId && !graph.nodeMap[selectedTaskId]) {
      setSelectedTaskId(null);
    }
  }, [graph.nodeMap, selectedTaskId]);

  const visibleNodes = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return graph.nodes.filter((node) => {
      if (
        connectedOnly &&
        node.prerequisiteIds.length === 0 &&
        node.dependentIds.length === 0 &&
        node.missingPrerequisiteIds.length === 0 &&
        node.missingDependentIds.length === 0
      ) {
        return false;
      }
      if (statusFilter !== 'all' && node.visualStatus !== statusFilter) {
        return false;
      }
      if (q) {
        const matchesTitle = node.title.toLowerCase().includes(q);
        const matchesAssignee =
          node.assigneeName.toLowerCase().includes(q) || node.assigneeEmail.toLowerCase().includes(q);
        if (!matchesTitle && !matchesAssignee) return false;
      }
      return true;
    });
  }, [graph.nodes, connectedOnly, statusFilter, searchTerm]);

  const visibleNodeIdSet = useMemo(() => new Set(visibleNodes.map((n) => n.id)), [visibleNodes]);

  // Build visible layers while compacting empty columns so filtered views stay clean
  const visibleLayers = useMemo(() => {
    const grouped = new Map<number, DependencyGraphNode[]>();
    for (const node of visibleNodes) {
      if (!grouped.has(node.layer)) grouped.set(node.layer, []);
      grouped.get(node.layer)!.push(node);
    }
    return Array.from(grouped.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, layerNodes]) => layerNodes);
  }, [visibleNodes]);

  const layout = useMemo(() => {
    const positions = new Map<string, { x: number; y: number }>();
    let maxRows = 0;

    visibleLayers.forEach((layerNodes, colIdx) => {
      maxRows = Math.max(maxRows, layerNodes.length);
      layerNodes.forEach((node, rowIdx) => {
        positions.set(node.id, {
          x: CANVAS_PAD + colIdx * (NODE_WIDTH + COL_GAP),
          y: CANVAS_PAD + rowIdx * (NODE_HEIGHT + ROW_GAP),
        });
      });
    });

    const width = Math.max(
      520,
      CANVAS_PAD * 2 +
        Math.max(1, visibleLayers.length) * NODE_WIDTH +
        Math.max(0, visibleLayers.length - 1) * COL_GAP
    );
    const height = Math.max(
      260,
      CANVAS_PAD * 2 + Math.max(1, maxRows) * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP
    );

    const visibleEdges = graph.edges.filter(
      (e) => visibleNodeIdSet.has(e.fromTaskId) && visibleNodeIdSet.has(e.toTaskId)
    );

    return { positions, width, height, visibleEdges };
  }, [visibleLayers, graph.edges, visibleNodeIdSet]);

  const selectedNode = selectedTaskId ? graph.nodeMap[selectedTaskId] || null : null;

  if (loading) {
    return (
      <div
        data-testid="dependency-graph-loading"
        className="bg-white border border-slate-200 rounded-2xl p-12 text-center space-y-3 shadow-xs"
      >
        <Clock className="w-7 h-7 animate-spin text-indigo-600 mx-auto" />
        <p className="text-sm font-bold text-slate-800">Loading project tasks and dependencies...</p>
        <p className="text-xs text-slate-500">
          Fetching canonical task records to construct the directed dependency graph.
        </p>
      </div>
    );
  }

  if (graph.nodes.length === 0) {
    return (
      <div
        data-testid="dependency-graph-empty"
        className="bg-white border border-dashed border-slate-200 rounded-2xl p-12 text-center space-y-2 shadow-xs"
      >
        <GitBranch className="w-8 h-8 text-slate-300 mx-auto" />
        <h4 className="text-sm font-bold text-slate-800">No tasks in this project yet</h4>
        <p className="text-xs text-slate-500 max-w-md mx-auto">
          Create tasks and link prerequisite dependencies in the Tasks workspace to inspect the dependency graph here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="project-dependency-graph">
      {/* Summary Metrics & Filter Controls */}
      <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-center text-indigo-600">
              <GitBranch className="w-4 h-4" />
            </div>
            <div>
              <h4 className="text-sm font-bold text-slate-900">
                Interactive Task Dependency Graph{projectName ? ` — ${projectName}` : ''}
              </h4>
              <p className="text-xs text-slate-500">
                Directed prerequisite → dependent links ({graph.summary.totalTasks} tasks, {graph.summary.totalEdges} links)
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold">
            <span className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-800 border border-rose-200">
              Blocked: {graph.summary.blockedCount}
            </span>
            <span className="px-2.5 py-1 rounded-full bg-red-50 text-red-800 border border-red-200">
              Overdue: {graph.summary.overdueCount}
            </span>
            <span className="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-800 border border-indigo-200">
              Active: {graph.summary.activeCount}
            </span>
            <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200">
              Completed: {graph.summary.completedCount}
            </span>
            {terminalCount > 0 && (
              <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-300">
                Cancelled / Superseded: {terminalCount}
              </span>
            )}
          </div>
        </div>

        {/* Missing Dependency Reference / Unloaded Metadata Honest Caveats */}
        {graph.hasUnloadedDependencyMetadata && (
          <div
            role="status"
            className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-xs text-amber-900"
          >
            <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Dependency metadata unavailable on loaded tasks</p>
              <p className="text-[11px] text-amber-800">
                Task records did not include dependency fields, so the absence of edges does not guarantee no dependencies exist.
              </p>
            </div>
          </div>
        )}

        {graph.hasMissingReferences && (
          <div
            role="status"
            data-testid="dependency-missing-refs-warning"
            className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-xs text-amber-900"
          >
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold">
                {graph.missingReferences.length} missing or external dependency reference(s) detected
              </p>
              <p className="text-[11px] text-amber-800">
                Some tasks link to prerequisite or dependent IDs not found in the active project task list. Unresolved links are flagged on affected cards instead of assumed empty.
              </p>
            </div>
          </div>
        )}

        {graph.hasCycle && (
          <div
            role="alert"
            className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2.5 text-xs text-rose-900"
          >
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Cyclic dependency detected in task data</p>
              <p className="text-[11px] text-rose-800">
                Affected task IDs: {graph.cycleTaskIds.join(', ')}. Cycle-safe layout is active.
              </p>
            </div>
          </div>
        )}

        {/* Filter Controls */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Filter tasks or assignees..."
              aria-label="Filter dependency graph tasks"
              className="w-full pl-9 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              aria-label="Filter dependency graph by status"
              className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            >
              <option value="all">Status: All</option>
              <option value="blocked">Blocked</option>
              <option value="overdue">Overdue</option>
              <option value="active">Active</option>
              <option value="completed">Completed</option>
              <option value="terminal">Cancelled / Superseded</option>
            </select>

            <button
              type="button"
              onClick={() => setConnectedOnly((prev) => !prev)}
              aria-pressed={connectedOnly}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors ${
                connectedOnly
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
              }`}
            >
              Connected Tasks Only ({graph.summary.connectedTasksCount})
            </button>
          </div>
        </div>
      </div>

      {/* Main Graph Canvas & Side Inspector */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 items-start">
        {/* Scrollable DAG Canvas */}
        <div className="xl:col-span-2 bg-white border border-slate-200 rounded-2xl p-4 shadow-xs overflow-hidden">
          {visibleNodes.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border border-dashed border-slate-200">
              No tasks match the current dependency graph filters.
            </div>
          ) : (
            <div className="space-y-3">
              {graph.summary.totalEdges === 0 && !graph.hasMissingReferences && !graph.hasUnloadedDependencyMetadata && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 flex items-center gap-2">
                  <Info className="w-4 h-4 text-slate-400 shrink-0" />
                  <span>
                    No prerequisite links are defined between these tasks yet. Nodes are shown independently; select any task to inspect details.
                  </span>
                </div>
              )}

              <div className="overflow-x-auto custom-scrollbar pb-2">
                <div
                  className="relative bg-slate-50/60 border border-slate-200/80 rounded-xl"
                  style={{ width: `${layout.width}px`, height: `${layout.height}px` }}
                >
                  {/* Directed SVG Edges (strictly Prerequisite -> Dependent) */}
                  <svg
                    width={layout.width}
                    height={layout.height}
                    className="absolute inset-0 pointer-events-none"
                    aria-hidden="true"
                  >
                    <defs>
                      <marker
                        id="dep-arrow-default"
                        viewBox="0 0 10 10"
                        refX="8"
                        refY="5"
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                      >
                        <path d="M 0 1 L 10 5 L 0 9 z" fill="#94A3B8" />
                      </marker>
                      <marker
                        id="dep-arrow-blocking"
                        viewBox="0 0 10 10"
                        refX="8"
                        refY="5"
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                      >
                        <path d="M 0 1 L 10 5 L 0 9 z" fill="#E11D48" />
                      </marker>
                      <marker
                        id="dep-arrow-highlight"
                        viewBox="0 0 10 10"
                        refX="8"
                        refY="5"
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                      >
                        <path d="M 0 1 L 10 5 L 0 9 z" fill="#4F46E5" />
                      </marker>
                    </defs>

                    {layout.visibleEdges.map((edge) => {
                      const fromPos = layout.positions.get(edge.fromTaskId);
                      const toPos = layout.positions.get(edge.toTaskId);
                      if (!fromPos || !toPos) return null;

                      const startX = fromPos.x + NODE_WIDTH;
                      const startY = fromPos.y + NODE_HEIGHT / 2;
                      const endX = toPos.x;
                      const endY = toPos.y + NODE_HEIGHT / 2;
                      const dx = Math.max(40, Math.abs(endX - startX) * 0.5);
                      const d = `M ${startX} ${startY} C ${startX + dx} ${startY}, ${endX - dx} ${endY}, ${endX} ${endY}`;

                      const isSelectedEdge =
                        selectedTaskId !== null &&
                        (edge.fromTaskId === selectedTaskId || edge.toTaskId === selectedTaskId);
                      const isDimmed = selectedTaskId !== null && !isSelectedEdge;

                      const stroke = isSelectedEdge
                        ? '#4F46E5'
                        : edge.isBlocking
                        ? '#E11D48'
                        : edge.isSatisfied
                        ? '#10B981'
                        : '#94A3B8';

                      const markerEnd = isSelectedEdge
                        ? 'url(#dep-arrow-highlight)'
                        : edge.isBlocking
                        ? 'url(#dep-arrow-blocking)'
                        : 'url(#dep-arrow-default)';

                      return (
                        <path
                          key={edge.id}
                          d={d}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={isSelectedEdge ? 2.5 : 1.75}
                          strokeDasharray={edge.isBlocking ? '5 3' : undefined}
                          opacity={isDimmed ? 0.25 : 0.9}
                          markerEnd={markerEnd}
                        />
                      );
                    })}
                  </svg>

                  {/* Positioned Graph Task Nodes */}
                  {visibleNodes.map((node) => {
                    const pos = layout.positions.get(node.id);
                    if (!pos) return null;
                    const isSelected = selectedTaskId === node.id;
                    const isRelated =
                      selectedNode !== null &&
                      (selectedNode.prerequisiteIds.includes(node.id) ||
                        selectedNode.dependentIds.includes(node.id));
                    const styleCfg = STATUS_BADGE_STYLES[node.visualStatus];

                    return (
                      <button
                        key={node.id}
                        type="button"
                        data-node-task-id={node.id}
                        aria-pressed={isSelected}
                        onClick={() => setSelectedTaskId(node.id)}
                        style={{
                          left: `${pos.x}px`,
                          top: `${pos.y}px`,
                          width: `${NODE_WIDTH}px`,
                          height: `${NODE_HEIGHT}px`,
                        }}
                        className={`absolute text-left rounded-xl border p-3 transition-all shadow-2xs flex flex-col justify-between focus:outline-none focus:ring-2 focus:ring-indigo-500 ${
                          isSelected
                            ? 'ring-2 ring-indigo-600 border-indigo-600 shadow-md bg-white z-10'
                            : isRelated
                            ? 'border-indigo-300 bg-indigo-50/40 shadow-sm'
                            : styleCfg.border
                        }`}
                      >
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[9px] font-black uppercase tracking-wider border inline-flex items-center gap-1 ${styleCfg.badge}`}
                            >
                              {node.visualStatus === 'completed' ? (
                                <CheckCircle2 className="w-2.5 h-2.5" />
                              ) : node.visualStatus === 'blocked' ? (
                                <Lock className="w-2.5 h-2.5" />
                              ) : node.visualStatus === 'overdue' ? (
                                <AlertTriangle className="w-2.5 h-2.5" />
                              ) : node.visualStatus === 'terminal' ? (
                                <X className="w-2.5 h-2.5" />
                              ) : (
                                <Clock className="w-2.5 h-2.5" />
                              )}
                              <span>{styleCfg.label}</span>
                            </span>

                            {node.isOverdue && node.visualStatus === 'blocked' && (
                              <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[9px] font-black uppercase">
                                Overdue
                              </span>
                            )}
                          </div>

                          <p className="text-xs font-bold text-slate-900 line-clamp-2 leading-snug">
                            {node.title}
                          </p>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500 pt-1.5 border-t border-slate-200/70">
                          <span className="truncate flex items-center gap-1">
                            <User className="w-3 h-3 shrink-0 text-slate-400" />
                            <span>{node.assigneeName}</span>
                          </span>
                          <span className="font-mono shrink-0 text-slate-600">
                            {node.prerequisiteIds.length} in · {node.dependentIds.length} out
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Selected Task Inspector Panel */}
        <div
          className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs space-y-4"
          data-testid="dependency-inspector"
        >
          {!selectedNode ? (
            <div className="py-10 text-center space-y-2 text-slate-500">
              <GitBranch className="w-7 h-7 text-slate-300 mx-auto" />
              <p className="text-xs font-bold text-slate-700">Select a task node</p>
              <p className="text-[11px] max-w-xs mx-auto">
                Click any node in the graph to inspect its upstream prerequisites and downstream dependent tasks.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider border ${
                        STATUS_BADGE_STYLES[selectedNode.visualStatus].badge
                      }`}
                    >
                      {STATUS_BADGE_STYLES[selectedNode.visualStatus].label}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-bold uppercase">
                      {selectedNode.priority}
                    </span>
                    {selectedNode.isOverdue && (
                      <span className="px-2 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-bold uppercase">
                        Overdue
                      </span>
                    )}
                  </div>
                  <h5 className="text-sm font-black text-slate-900">{selectedNode.title}</h5>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedTaskId(null)}
                  aria-label="Clear selected dependency node"
                  className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {selectedNode.description && (
                <p className="text-xs text-slate-600 leading-relaxed">{selectedNode.description}</p>
              )}

              <div className="grid grid-cols-2 gap-2 p-3 bg-slate-50 rounded-xl border border-slate-100 text-[11px]">
                <div>
                  <span className="text-slate-400 block">Assignee</span>
                  <span className="font-bold text-slate-800">{selectedNode.assigneeName}</span>
                </div>
                <div>
                  <span className="text-slate-400 block">Due Date</span>
                  <span className="font-bold text-slate-800 flex items-center gap-1">
                    <Calendar className="w-3 h-3 text-slate-400" />
                    <span>{selectedNode.dueDate || 'Unscheduled'}</span>
                  </span>
                </div>
              </div>

              {/* Upstream Prerequisites (Must finish first) */}
              <div className="space-y-2">
                <span className="text-[11px] font-black uppercase tracking-wider text-slate-500 block">
                  Prerequisites ({selectedNode.prerequisiteIds.length + selectedNode.missingPrerequisiteIds.length})
                </span>
                {selectedNode.prerequisiteIds.length === 0 && selectedNode.missingPrerequisiteIds.length === 0 ? (
                  <p className="text-xs text-slate-400 italic">No upstream prerequisites.</p>
                ) : (
                  <div className="space-y-1.5">
                    {selectedNode.prerequisiteIds.map((pid) => {
                      const pNode = graph.nodeMap[pid];
                      if (!pNode) return null;
                      return (
                        <button
                          key={pid}
                          type="button"
                          onClick={() => setSelectedTaskId(pNode.id)}
                          className="w-full text-left p-2.5 rounded-xl border border-slate-200 hover:border-indigo-300 hover:bg-indigo-50/40 transition-all flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="font-semibold text-slate-800 truncate">{pNode.title}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 border ${
                              STATUS_BADGE_STYLES[pNode.visualStatus].badge
                            }`}
                          >
                            {STATUS_BADGE_STYLES[pNode.visualStatus].label}
                          </span>
                        </button>
                      );
                    })}
                    {selectedNode.missingPrerequisiteIds.map((missingId) => (
                      <div
                        key={missingId}
                        className="p-2.5 rounded-xl border border-amber-200 bg-amber-50 text-xs text-amber-900 flex items-center justify-between gap-2"
                      >
                        <span className="font-semibold truncate">Missing task ({missingId})</span>
                        <span className="text-[9px] font-black uppercase px-1.5 py-0.5 bg-amber-200/70 rounded">
                          Unresolved Ref
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Downstream Dependents (Unlocked by this task) */}
              <div className="space-y-2">
                <span className="text-[11px] font-black uppercase tracking-wider text-slate-500 block">
                  Dependent Tasks ({selectedNode.dependentIds.length + selectedNode.missingDependentIds.length})
                </span>
                {selectedNode.dependentIds.length === 0 && selectedNode.missingDependentIds.length === 0 ? (
                  <p className="text-xs text-slate-400 italic">No downstream tasks depend on this item.</p>
                ) : (
                  <div className="space-y-1.5">
                    {selectedNode.dependentIds.map((did) => {
                      const dNode = graph.nodeMap[did];
                      if (!dNode) return null;
                      return (
                        <button
                          key={did}
                          type="button"
                          onClick={() => setSelectedTaskId(dNode.id)}
                          className="w-full text-left p-2.5 rounded-xl border border-slate-200 hover:border-indigo-300 hover:bg-indigo-50/40 transition-all flex items-center justify-between gap-2 text-xs"
                        >
                          <span className="flex items-center gap-1.5 font-semibold text-slate-800 truncate">
                            <ArrowRight className="w-3 h-3 text-indigo-500 shrink-0" />
                            <span className="truncate">{dNode.title}</span>
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 border ${
                              STATUS_BADGE_STYLES[dNode.visualStatus].badge
                            }`}
                          >
                            {STATUS_BADGE_STYLES[dNode.visualStatus].label}
                          </span>
                        </button>
                      );
                    })}
                    {selectedNode.missingDependentIds.map((missingId) => (
                      <div
                        key={missingId}
                        className="p-2.5 rounded-xl border border-amber-200 bg-amber-50 text-xs text-amber-900 flex items-center justify-between gap-2"
                      >
                        <span className="font-semibold truncate">Missing dependent ({missingId})</span>
                        <span className="text-[9px] font-black uppercase px-1.5 py-0.5 bg-amber-200/70 rounded">
                          Unresolved Ref
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

