/**
 * Pure Project Task Dependency Graph Builder (Workstream 4 Step 4.4 — Req 14)
 *
 * Transforms canonical ProjectTask[] records into an acyclic-safe layered DAG representation
 * without mutating task state, reversing dependency directionality, or inferring fake edges.
 *
 * Directionality invariant:
 *   If task B has `prerequisiteTaskIds: [A]`, then A is the prerequisite (predecessor) and
 *   B is the dependent task (successor). Directed edge is strictly A -> B.
 */

import type { ProjectTask } from '../types';
import {
  isFulfilledCompleted,
  isTerminalResolution,
  isTerminalTask,
} from './executionMetrics';
import {
  buildDependencyGraph,
  diffCalendarDays,
  formatCalendarDate,
  parseCalendarDate,
} from './taskScheduling';

export type DependencyVisualStatus = 'completed' | 'terminal' | 'blocked' | 'overdue' | 'active';

export interface MissingDependencyReference {
  taskId: string;
  taskTitle: string;
  missingTargetId: string;
  direction: 'prerequisite' | 'dependent';
  label?: string;
}

export interface DependencyGraphNode {
  id: string;
  task: ProjectTask;
  title: string;
  description: string;
  status: ProjectTask['status'];
  visualStatus: DependencyVisualStatus;
  isBlocked: boolean;
  isOverdue: boolean;
  isCompleted: boolean;
  priority: ProjectTask['priority'];
  assigneeName: string;
  assigneeEmail: string;
  startDate: string | null;
  dueDate: string | null;
  prerequisiteIds: string[];
  dependentIds: string[];
  missingPrerequisiteIds: string[];
  missingDependentIds: string[];
  layer: number;
  inCycle: boolean;
}

export interface DependencyGraphEdge {
  id: string;
  fromTaskId: string; // Prerequisite (must complete before downstream task)
  toTaskId: string;   // Dependent (downstream task)
  fromTitle: string;
  toTitle: string;
  isSatisfied: boolean; // True when prerequisite task is completed
  isBlocking: boolean;  // True when edge blocks an active downstream task
  inCycle: boolean;
}

export interface ProjectDependencyGraphData {
  nodes: DependencyGraphNode[];
  edges: DependencyGraphEdge[];
  layers: DependencyGraphNode[][];
  nodeMap: Record<string, DependencyGraphNode>;
  missingReferences: MissingDependencyReference[];
  hasMissingReferences: boolean;
  hasUnloadedDependencyMetadata: boolean;
  hasCycle: boolean;
  cycleTaskIds: string[];
  summary: {
    totalTasks: number;
    totalEdges: number;
    connectedTasksCount: number;
    isolatedTasksCount: number;
    completedCount: number;
    activeCount: number;
    blockedCount: number;
    overdueCount: number;
    missingReferenceCount: number;
  };
}

function getTodayUtcDateStr(referenceDate?: Date | string): string {
  if (typeof referenceDate === 'string') {
    const parsed = parseCalendarDate(referenceDate);
    if (parsed) return formatCalendarDate(parsed);
  }
  const d = referenceDate instanceof Date ? referenceDate : new Date();
  return formatCalendarDate({
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  });
}

/**
 * Builds a deterministic dependency graph strictly from canonical ProjectTask[].
 */
export function buildProjectDependencyGraph(
  tasks: ProjectTask[],
  options: { referenceDate?: Date | string } = {}
): ProjectDependencyGraphData {
  const safeTasks = Array.isArray(tasks)
    ? tasks.filter((t): t is ProjectTask => Boolean(t && typeof t.id === 'string' && t.id.trim().length > 0))
    : [];

  const todayStr = getTodayUtcDateStr(options.referenceDate);
  const taskById = new Map<string, ProjectTask>();
  for (const task of safeTasks) {
    if (!taskById.has(task.id)) {
      taskById.set(task.id, task);
    }
  }

  const canonicalTasks = Array.from(taskById.values());
  const hasUnloadedDependencyMetadata =
    canonicalTasks.length > 0 &&
    canonicalTasks.every(
      (t) =>
        t.prerequisiteTaskIds === undefined &&
        t.dependentTaskIds === undefined &&
        t.blockingPrerequisites === undefined
    );

  // Use shared cycle & downstream map builder from lib/taskScheduling.ts
  const normalizedForCycle = canonicalTasks.map((t) => ({
    id: t.id,
    prerequisiteTaskIds: Array.isArray(t.prerequisiteTaskIds)
      ? t.prerequisiteTaskIds.filter((pId) => typeof pId === 'string' && taskById.has(pId))
      : [],
  }));
  const cycleSummary = buildDependencyGraph(normalizedForCycle);

  const incomingMap = new Map<string, string[]>();
  const outgoingMap = new Map<string, string[]>();
  const missingPrereqMap = new Map<string, string[]>();
  const missingDepMap = new Map<string, string[]>();
  const missingReferences: MissingDependencyReference[] = [];
  const edgeSet = new Set<string>();
  const edges: DependencyGraphEdge[] = [];

  for (const task of canonicalTasks) {
    incomingMap.set(task.id, []);
    outgoingMap.set(task.id, []);
    missingPrereqMap.set(task.id, []);
    missingDepMap.set(task.id, []);
  }

  const addDirectedEdge = (fromId: string, toId: string) => {
    const edgeId = `${fromId}->${toId}`;
    if (edgeSet.has(edgeId)) return;
    const fromTask = taskById.get(fromId);
    const toTask = taskById.get(toId);
    if (!fromTask || !toTask) return;

    edgeSet.add(edgeId);
    incomingMap.get(toId)!.push(fromId);
    outgoingMap.get(fromId)!.push(toId);

    const isSatisfied = isFulfilledCompleted(fromTask);
    const isBlocking = !isSatisfied && !isTerminalTask(toTask);
    const inCycle = cycleSummary.cycleTaskIds.has(fromId) && cycleSummary.cycleTaskIds.has(toId);

    edges.push({
      id: edgeId,
      fromTaskId: fromId,
      toTaskId: toId,
      fromTitle: fromTask.title,
      toTitle: toTask.title,
      isSatisfied,
      isBlocking,
      inCycle,
    });
  };

  // 1. Canonical prerequisiteTaskIds (upstream -> task)
  for (const task of canonicalTasks) {
    const rawPrereqs = Array.isArray(task.prerequisiteTaskIds) ? task.prerequisiteTaskIds : [];
    const seenPrereqs = new Set<string>();
    for (const prereqId of rawPrereqs) {
      if (typeof prereqId !== 'string' || !prereqId.trim() || seenPrereqs.has(prereqId)) continue;
      seenPrereqs.add(prereqId);

      if (taskById.has(prereqId)) {
        addDirectedEdge(prereqId, task.id);
      } else {
        missingPrereqMap.get(task.id)!.push(prereqId);
        const blockerHint = task.blockingPrerequisites?.find((b) => b.id === prereqId)?.title;
        missingReferences.push({
          taskId: task.id,
          taskTitle: task.title,
          missingTargetId: prereqId,
          direction: 'prerequisite',
          label: blockerHint,
        });
      }
    }

    // 2. Canonical dependentTaskIds mirror (task -> downstream), preserving missing refs safely
    const rawDependents = Array.isArray(task.dependentTaskIds) ? task.dependentTaskIds : [];
    const seenDeps = new Set<string>();
    for (const depId of rawDependents) {
      if (typeof depId !== 'string' || !depId.trim() || seenDeps.has(depId)) continue;
      seenDeps.add(depId);

      if (taskById.has(depId)) {
        addDirectedEdge(task.id, depId);
      } else {
        missingDepMap.get(task.id)!.push(depId);
        missingReferences.push({
          taskId: task.id,
          taskTitle: task.title,
          missingTargetId: depId,
          direction: 'dependent',
        });
      }
    }
  }

  // 3. Cycle-safe topological layer computation (Kahn /longest-path depth with visited guard)
  const layerMap = new Map<string, number>();
  const visiting = new Set<string>();

  const computeLayer = (taskId: string): number => {
    if (layerMap.has(taskId)) return layerMap.get(taskId)!;
    if (visiting.has(taskId)) return 0; // Cycle guard: avoid infinite recursion

    visiting.add(taskId);
    const prereqs = incomingMap.get(taskId) || [];
    let maxParentLayer = -1;
    for (const prereqId of prereqs) {
      if (prereqId === taskId) continue;
      const pLayer = computeLayer(prereqId);
      if (pLayer > maxParentLayer) {
        maxParentLayer = pLayer;
      }
    }
    visiting.delete(taskId);

    const assigned = maxParentLayer + 1;
    layerMap.set(taskId, assigned);
    return assigned;
  };

  for (const task of canonicalTasks) {
    computeLayer(task.id);
  }

  // 4. Construct annotated nodes with authoritative status & risk classification
  let completedCount = 0;
  let activeCount = 0;
  let blockedCount = 0;
  let overdueCount = 0;
  let connectedTasksCount = 0;

  const nodes: DependencyGraphNode[] = canonicalTasks.map((task) => {
    const prerequisiteIds = incomingMap.get(task.id) || [];
    const dependentIds = outgoingMap.get(task.id) || [];
    const missingPrerequisiteIds = missingPrereqMap.get(task.id) || [];
    const missingDependentIds = missingDepMap.get(task.id) || [];

    const isCompleted = isFulfilledCompleted(task);
    const isTerminalNonFulfilled = !isCompleted && isTerminalResolution(task);

    // Authoritative dueDate check (exclude fulfilled-completed and terminal non-fulfilled tasks)
    const dueParts = parseCalendarDate(task.dueDate);
    const dueStr = dueParts ? formatCalendarDate(dueParts) : null;
    const isOverdue = Boolean(!isCompleted && !isTerminalNonFulfilled && dueStr && (diffCalendarDays(dueStr, todayStr) ?? 0) < 0);

    // Authoritative blocked state from known prerequisites, explicit status, or unresolved missing prerequisites
    const hasIncompleteKnownPrereq = prerequisiteIds.some((pid) => {
      const pt = taskById.get(pid);
      return pt ? !isFulfilledCompleted(pt) : false;
    });
    const isBlocked = Boolean(
      !isCompleted &&
        !isTerminalNonFulfilled &&
        (task.dependencyStatus === 'blocked' ||
          hasIncompleteKnownPrereq ||
          (task.blockingPrerequisites && task.blockingPrerequisites.length > 0) ||
          missingPrerequisiteIds.length > 0)
    );

    let visualStatus: DependencyVisualStatus = 'active';
    if (isCompleted) {
      visualStatus = 'completed';
      completedCount++;
    } else if (isTerminalNonFulfilled) {
      visualStatus = 'terminal';
    } else if (isBlocked) {
      visualStatus = 'blocked';
      blockedCount++;
    } else if (isOverdue) {
      visualStatus = 'overdue';
      overdueCount++;
    } else {
      visualStatus = 'active';
      activeCount++;
    }

    if (
      prerequisiteIds.length > 0 ||
      dependentIds.length > 0 ||
      missingPrerequisiteIds.length > 0 ||
      missingDependentIds.length > 0
    ) {
      connectedTasksCount++;
    }

    const startParts = parseCalendarDate(task.startDate);
    const assigneeEmail = task.assigneeEmail || '';
    const assigneeName = task.assigneeName || (assigneeEmail ? assigneeEmail.split('@')[0] : 'Unassigned');

    return {
      id: task.id,
      task,
      title: task.title || 'Untitled Task',
      description: task.description || '',
      status: task.status,
      visualStatus,
      isBlocked,
      isOverdue,
      isCompleted,
      priority: task.priority || 'medium',
      assigneeName,
      assigneeEmail,
      startDate: startParts ? formatCalendarDate(startParts) : null,
      dueDate: dueStr,
      prerequisiteIds,
      dependentIds,
      missingPrerequisiteIds,
      missingDependentIds,
      layer: layerMap.get(task.id) ?? 0,
      inCycle: cycleSummary.cycleTaskIds.has(task.id),
    };
  });

  // Sort nodes deterministically within layers: blocked/overdue first, then due date, then title
  const statusWeight: Record<DependencyVisualStatus, number> = {
    blocked: 0,
    overdue: 1,
    active: 2,
    completed: 3,
    terminal: 4,
  };

  nodes.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer;
    if (statusWeight[a.visualStatus] !== statusWeight[b.visualStatus]) {
      return statusWeight[a.visualStatus] - statusWeight[b.visualStatus];
    }
    return a.title.localeCompare(b.title);
  });

  const maxLayer = nodes.reduce((max, n) => Math.max(max, n.layer), -1);
  const layers: DependencyGraphNode[][] = [];
  for (let l = 0; l <= maxLayer; l++) {
    layers.push(nodes.filter((n) => n.layer === l));
  }

  const nodeMap: Record<string, DependencyGraphNode> = {};
  for (const node of nodes) {
    nodeMap[node.id] = node;
  }

  return {
    nodes,
    edges,
    layers,
    nodeMap,
    missingReferences,
    hasMissingReferences: missingReferences.length > 0,
    hasUnloadedDependencyMetadata,
    hasCycle: cycleSummary.hasCycle,
    cycleTaskIds: Array.from(cycleSummary.cycleTaskIds),
    summary: {
      totalTasks: nodes.length,
      totalEdges: edges.length,
      connectedTasksCount,
      isolatedTasksCount: nodes.length - connectedTasksCount,
      completedCount,
      activeCount,
      blockedCount,
      overdueCount,
      missingReferenceCount: missingReferences.length,
    },
  };
}

