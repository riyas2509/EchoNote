import { AppWorkflow, Project } from '../types';

export interface ParsedAppRoute {
  tab: AppWorkflow;
  projectId: string | null;
  projectName: string | null;
  groupFilter: string | null;
  showSettings: boolean;
  recordId: string | null;
  isInvalidAppRoute: boolean;
}

export interface BuildAppUrlParams {
  tab: AppWorkflow;
  projectId?: string | null;
  groupFilter?: string | null;
  showSettings?: boolean;
  recordId?: string | null;
}

const VALID_WORKFLOW_VALUES = new Set<string>(Object.values(AppWorkflow));

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function resolveProjectFromIdentifier(
  identifier: string | null | undefined,
  projects: Project[] = []
): { projectId: string | null; projectName: string | null } {
  if (!identifier) {
    return { projectId: null, projectName: null };
  }
  const matched = projects.find((p) => p.id === identifier || p.name === identifier);
  if (matched) {
    return { projectId: matched.id, projectName: matched.name };
  }
  if (identifier.toLowerCase() === 'general') {
    return { projectId: 'general', projectName: 'General' };
  }
  return { projectId: identifier, projectName: null };
}

/**
 * Parses a `/app` pathname and query string into normalized workspace navigation state.
 */
export function parseAppLocation(
  pathname: string,
  search: string = '',
  projects: Project[] = []
): ParsedAppRoute {
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(search);
  const settingsParam = params.get('settings');
  const showSettingsFromQuery = settingsParam === 'profile';
  const recordIdParam = params.get('recordId');
  const groupParam = params.get('group');
  const projectIdParam = params.get('projectId');
  const tabParam = params.get('tab');

  // Root /app (optionally with ?tab=... for backward compatibility)
  if (normalizedPath === '/app') {
    if (tabParam) {
      if (!VALID_WORKFLOW_VALUES.has(tabParam)) {
        return {
          tab: AppWorkflow.HOME,
          projectId: null,
          projectName: null,
          groupFilter: null,
          showSettings: showSettingsFromQuery,
          recordId: null,
          isInvalidAppRoute: true,
        };
      }
      const tab = tabParam as AppWorkflow;
      const resolved =
        tab === AppWorkflow.COLLABORATION_DASHBOARD
          ? resolveProjectFromIdentifier(projectIdParam || groupParam, projects)
          : { projectId: null, projectName: null };
      const groupFilter =
        tab === AppWorkflow.COLLABORATION_DASHBOARD
          ? resolved.projectName || groupParam || null
          : tab === AppWorkflow.HISTORY
            ? groupParam || null
            : null;
      return {
        tab,
        projectId: resolved.projectId,
        projectName: resolved.projectName,
        groupFilter,
        showSettings: showSettingsFromQuery,
        recordId: tab === AppWorkflow.HISTORY ? recordIdParam : null,
        isInvalidAppRoute: false,
      };
    }

    return {
      tab: AppWorkflow.HOME,
      projectId: null,
      projectName: null,
      groupFilter: null,
      showSettings: showSettingsFromQuery,
      recordId: null,
      isInvalidAppRoute: false,
    };
  }

  // Direct Profile Settings route: /app/settings
  if (normalizedPath === '/app/settings') {
    return {
      tab: AppWorkflow.HOME,
      projectId: null,
      projectName: null,
      groupFilter: null,
      showSettings: true,
      recordId: null,
      isInvalidAppRoute: false,
    };
  }

  // Projects Overview: /app/projects
  if (normalizedPath === '/app/projects') {
    const resolved = resolveProjectFromIdentifier(projectIdParam || groupParam, projects);
    return {
      tab: AppWorkflow.COLLABORATION_DASHBOARD,
      projectId: resolved.projectId,
      projectName: resolved.projectName,
      groupFilter: resolved.projectName || groupParam || null,
      showSettings: showSettingsFromQuery,
      recordId: null,
      isInvalidAppRoute: false,
    };
  }

  // Specific Project Workspace: /app/projects/:projectId
  const projectMatch = normalizedPath.match(/^\/app\/projects\/([^/]+)$/);
  if (projectMatch) {
    const rawId = safeDecodeURIComponent(projectMatch[1]);
    if (rawId === null || rawId.trim() === '') {
      return {
        tab: AppWorkflow.HOME,
        projectId: null,
        projectName: null,
        groupFilter: null,
        showSettings: false,
        recordId: null,
        isInvalidAppRoute: true,
      };
    }
    const resolved = resolveProjectFromIdentifier(rawId, projects);
    return {
      tab: AppWorkflow.COLLABORATION_DASHBOARD,
      projectId: resolved.projectId,
      projectName: resolved.projectName,
      groupFilter: resolved.projectName,
      showSettings: showSettingsFromQuery,
      recordId: null,
      isInvalidAppRoute: false,
    };
  }

  // Standard workflow routes: /app/<AppWorkflow>
  const workflowMatch = normalizedPath.match(/^\/app\/([^/]+)$/);
  if (workflowMatch) {
    const slug = safeDecodeURIComponent(workflowMatch[1]);
    if (slug !== null && VALID_WORKFLOW_VALUES.has(slug)) {
      const tab = slug as AppWorkflow;
      if (tab === AppWorkflow.COLLABORATION_DASHBOARD) {
        const resolved = resolveProjectFromIdentifier(projectIdParam || groupParam, projects);
        return {
          tab,
          projectId: resolved.projectId,
          projectName: resolved.projectName,
          groupFilter: resolved.projectName || groupParam || null,
          showSettings: showSettingsFromQuery,
          recordId: null,
          isInvalidAppRoute: false,
        };
      }
      return {
        tab,
        projectId: null,
        projectName: null,
        groupFilter: tab === AppWorkflow.HISTORY ? groupParam || null : null,
        showSettings: showSettingsFromQuery,
        recordId: tab === AppWorkflow.HISTORY ? recordIdParam : null,
        isInvalidAppRoute: false,
      };
    }
  }

  return {
    tab: AppWorkflow.HOME,
    projectId: null,
    projectName: null,
    groupFilter: null,
    showSettings: false,
    recordId: null,
    isInvalidAppRoute: true,
  };
}

/**
 * Builds the canonical `/app` URL for a workspace navigation destination.
 */
export function buildAppUrl({
  tab,
  projectId = null,
  groupFilter = null,
  showSettings = false,
  recordId = null,
}: BuildAppUrlParams): string {
  let basePath = '/app';

  if (tab === AppWorkflow.HOME) {
    basePath = '/app';
  } else if (tab === AppWorkflow.COLLABORATION_DASHBOARD) {
    const targetIdentifier = projectId || groupFilter;
    basePath = targetIdentifier
      ? `/app/projects/${encodeURIComponent(targetIdentifier)}`
      : '/app/projects';
  } else {
    basePath = `/app/${tab}`;
  }

  const params = new URLSearchParams();
  if (tab === AppWorkflow.HISTORY) {
    if (recordId) {
      params.set('recordId', recordId);
    }
    if (groupFilter) {
      params.set('group', groupFilter);
    }
  }
  if (showSettings) {
    params.set('settings', 'profile');
  }

  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
}
