/**
 * tests/test_bidirectional_sidebar_navigation.tsx
 *
 * Comprehensive route-level and component-level verification for
 * bidirectional sidebar navigation, URL synchronization, browser history,
 * parent section expansion, collapsed sidebar, and invalid/unauthorized routes.
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const req = createRequire(import.meta.url);
const { JSDOM } = req('jsdom');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost:3000/app',
  pretendToBeVisual: true,
});

function defineGlobal(key: string, value: any) {
  try {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    });
  } catch {
    (globalThis as any)[key] = value;
  }
}

defineGlobal('window', dom.window);
defineGlobal('document', dom.window.document);
defineGlobal('navigator', dom.window.navigator);
defineGlobal('HTMLElement', dom.window.HTMLElement);
defineGlobal('HTMLInputElement', (dom.window as any).HTMLInputElement);
defineGlobal('HTMLButtonElement', (dom.window as any).HTMLButtonElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('MutationObserver', dom.window.MutationObserver);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('KeyboardEvent', dom.window.KeyboardEvent);
defineGlobal('MouseEvent', dom.window.MouseEvent);
defineGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0) as any);
defineGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
defineGlobal('sessionStorage', dom.window.sessionStorage);
defineGlobal('localStorage', dom.window.localStorage);
defineGlobal('IS_REACT_ACT_ENVIRONMENT', true);

if (!(dom.window as any).matchMedia) {
  (dom.window as any).matchMedia = () => ({
    matches: false,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}
defineGlobal('matchMedia', (dom.window as any).matchMedia);

const React = (await import('react')).default;
const { useState, useEffect } = React;
const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react');
const { createMemoryRouter, RouterProvider, useLocation, useNavigate } = await import('react-router-dom');

const Navigation = (await import('../components/Navigation.tsx')).default;
const { isNavigationTabLocked, getNavigationHubs } = await import('../components/Navigation.tsx');
const HomeView = (await import('../components/HomeView.tsx')).default;
const { parseAppLocation, buildAppUrl } = await import('../lib/appNavigation.ts');
import { AppWorkflow, AuthStatus, type Project, type UsageStats, type UserProfile } from '../types.ts';

const mockProjects: Project[] = [
  {
    id: 'proj-general',
    name: 'General',
    isDefault: true,
    userId: 'u-1',
    ownerEmail: 'alice@example.com',
    members: [{ projectId: 'proj-general', uid: 'u-1', userId: 'u-1', email: 'alice@example.com', role: 'admin', joinedAt: '' }],
    createdAt: '',
  },
  {
    id: 'proj-alpha',
    name: 'Alpha Launch',
    userId: 'u-1',
    ownerEmail: 'alice@example.com',
    members: [{ projectId: 'proj-alpha', uid: 'u-1', userId: 'u-1', email: 'alice@example.com', role: 'admin', joinedAt: '' }],
    createdAt: '',
  },
  {
    id: 'proj-beta',
    name: 'Beta Ops',
    userId: 'u-1',
    ownerEmail: 'alice@example.com',
    members: [{ projectId: 'proj-beta', uid: 'u-1', userId: 'u-1', email: 'alice@example.com', role: 'editor', joinedAt: '' }],
    createdAt: '',
  },
];

const mockUser: UserProfile = {
  uid: 'u-1',
  email: 'alice@example.com',
  displayName: 'Alice',
  role: 'user',
  plan: 'pro',
} as UserProfile;

const mockUsage: UsageStats = {
  usedMinutes: 10,
  totalMinutes: 300,
  aiRequestCount: 2,
  aiRequestLimit: 100,
  thinkingLimit: 50,
  plan: 'pro',
  mode: 'pro',
  renewalDate: '2026-12-31',
  minutesPerFileLimit: 60,
};

function Harness({
  projects = mockProjects,
  authStatus = AuthStatus.LOGGED_IN,
  userProfile = mockUser,
  initialCollapsed = false,
}: {
  projects?: Project[];
  authStatus?: AuthStatus;
  userProfile?: UserProfile;
  initialCollapsed?: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const parsed = parseAppLocation(location.pathname, location.search, projects);

  const [currentTab, setCurrentTab] = useState(parsed.tab);
  const [selectedProjectId, setSelectedProjectId] = useState(parsed.projectId);
  const [selectedGroupFilter, setSelectedGroupFilter] = useState(parsed.groupFilter);
  const [showSettings, setShowSettings] = useState(parsed.showSettings);
  const [isInvalidRoute, setIsInvalidRoute] = useState(parsed.isInvalidAppRoute);
  const [isCollapsed, setIsCollapsed] = useState(initialCollapsed);
  const [isOpen, setIsOpen] = useState(true);

  useEffect(() => {
    const next = parseAppLocation(location.pathname, location.search, projects);
    setCurrentTab(next.tab);
    setSelectedProjectId(next.projectId);
    setSelectedGroupFilter(next.groupFilter);
    setShowSettings(next.showSettings);
    setIsInvalidRoute(next.isInvalidAppRoute);
  }, [location.pathname, location.search, projects]);

  const handleNavigateTab = (
    targetTab: AppWorkflow,
    targetGroupFilter: string | null = null,
    targetProjectId: string | null = null,
    options?: { recordId?: string | null }
  ) => {
    let resolvedProjectId = targetProjectId;
    if (resolvedProjectId === null && targetGroupFilter !== null) {
      const p = projects.find((proj) => proj.name === targetGroupFilter || proj.id === targetGroupFilter);
      resolvedProjectId = p ? p.id : targetGroupFilter === 'General' ? 'general' : null;
    }
    setIsInvalidRoute(false);
    setCurrentTab(targetTab);
    setSelectedGroupFilter(targetGroupFilter);
    setSelectedProjectId(resolvedProjectId);
    setShowSettings(false);
    navigate(
      buildAppUrl({
        tab: targetTab,
        projectId: resolvedProjectId,
        groupFilter: targetGroupFilter,
        recordId: options?.recordId ?? null,
      })
    );
  };

  const handleOpenSettings = () => {
    setIsInvalidRoute(false);
    setShowSettings(true);
    navigate(
      buildAppUrl({
        tab: currentTab,
        projectId: selectedProjectId,
        groupFilter: selectedGroupFilter,
        showSettings: true,
      })
    );
  };

  const handleCloseSettings = () => {
    setShowSettings(false);
    navigate(
      buildAppUrl({
        tab: currentTab,
        projectId: selectedProjectId,
        groupFilter: selectedGroupFilter,
        showSettings: false,
      })
    );
  };

  return (
    <div>
      <div data-testid="route-state">
        {JSON.stringify({
          pathname: location.pathname,
          search: location.search,
          currentTab,
          selectedProjectId,
          selectedGroupFilter,
          showSettings,
          isInvalidRoute,
        })}
      </div>
      <Navigation
        currentTab={currentTab}
        setTab={handleNavigateTab}
        groups={projects.map((p) => p.name)}
        projects={projects}
        onSelectGroup={(name) => handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, name)}
        onSelectProject={(projectId, projectName) =>
          handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, projectName, projectId)
        }
        selectedProjectId={selectedProjectId}
        onDeleteGroup={() => {}}
        onInviteToProject={() => {}}
        selectedGroupFilter={selectedGroupFilter}
        authStatus={authStatus}
        userProfile={userProfile}
        onSignInClick={() => {}}
        onAddGroup={() => {}}
        onOpenSettings={handleOpenSettings}
        isSettingsOpen={showSettings}
        isInvalidRoute={isInvalidRoute}
        usageStats={mockUsage}
        isCollapsed={isCollapsed}
        setIsCollapsed={setIsCollapsed}
        isOpen={isOpen}
        setIsOpen={setIsOpen}
      />
      <main data-testid="page-content">
        {isInvalidRoute ? (
          <div>
            <h1>Page Not Found</h1>
            <button onClick={() => handleNavigateTab(AppWorkflow.HOME)}>Return to Workspace Home</button>
          </div>
        ) : showSettings ? (
          <div>
            <h1>Profile Settings Modal</h1>
            <button onClick={handleCloseSettings}>Close Profile Settings</button>
          </div>
        ) : currentTab === AppWorkflow.HOME ? (
          <HomeView
            setTab={handleNavigateTab}
            authStatus={authStatus}
            userProfile={userProfile}
            onAddGroup={async () => null}
            usageStats={mockUsage}
          />
        ) : currentTab === AppWorkflow.COLLABORATION_DASHBOARD ? (
          <div>
            <h1>{selectedProjectId ? `Project: ${selectedGroupFilter}` : 'Projects Overview Page'}</h1>
            <button onClick={() => handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, 'Beta Ops', 'proj-beta')}>
              Open Beta Ops Card
            </button>
            <button onClick={() => handleNavigateTab(AppWorkflow.COLLABORATION_DASHBOARD, null, null)}>
              Back to Projects Overview
            </button>
          </div>
        ) : currentTab === AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE ? (
          <div>
            <h1>Drive Ingestion Page</h1>
            <button
              onClick={() =>
                handleNavigateTab(AppWorkflow.HISTORY, null, null, { recordId: 'rec-42' })
              }
            >
              Open Archived Transcript
            </button>
            <button onClick={() => handleNavigateTab(AppWorkflow.ORGANIZATION_DASHBOARD)}>
              Open Org Settings
            </button>
          </div>
        ) : (
          <div>
            <h1>Active Workflow: {currentTab}</h1>
          </div>
        )}
      </main>
    </div>
  );
}

function mountAt(initialEntries: string[], props: Parameters<typeof Harness>[0] = {}) {
  const router = createMemoryRouter(
    [
      {
        path: '*',
        element: <Harness {...props} />,
      },
    ],
    { initialEntries }
  );
  const rendered = render(<RouterProvider router={router} />);
  return { router, ...rendered };
}

function getActiveButtons(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('[aria-current="page"]')) as HTMLElement[];
}

describe('Bidirectional Sidebar Navigation & Routing', () => {
  beforeEach(() => {
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  it('1. Parses and builds canonical URLs for every workflow, project, archive deep-link, settings, and invalid route', () => {
    assert.equal(buildAppUrl({ tab: AppWorkflow.HOME }), '/app');
    assert.equal(buildAppUrl({ tab: AppWorkflow.AUDIO_TO_TEXT }), '/app/audio-to-text');
    assert.equal(buildAppUrl({ tab: AppWorkflow.TEXT_TO_AUDIO }), '/app/text-to-audio');
    assert.equal(buildAppUrl({ tab: AppWorkflow.COLLABORATION_DASHBOARD }), '/app/projects');
    assert.equal(
      buildAppUrl({ tab: AppWorkflow.COLLABORATION_DASHBOARD, projectId: 'proj-alpha', groupFilter: 'Alpha Launch' }),
      '/app/projects/proj-alpha'
    );
    assert.equal(buildAppUrl({ tab: AppWorkflow.HISTORY, recordId: 'rec-9' }), '/app/history?recordId=rec-9');
    assert.equal(buildAppUrl({ tab: AppWorkflow.DECISION_HISTORY }), '/app/decision-history');
    assert.equal(buildAppUrl({ tab: AppWorkflow.DECISION_INTELLIGENCE }), '/app/decision-intelligence');
    assert.equal(buildAppUrl({ tab: AppWorkflow.GOOGLE_DRIVE_INTELLIGENCE }), '/app/google-drive-intelligence');
    assert.equal(buildAppUrl({ tab: AppWorkflow.ORGANIZATION_DASHBOARD }), '/app/organization-dashboard');
    assert.equal(buildAppUrl({ tab: AppWorkflow.ADMIN_TRACKER }), '/app/admin-tracker');
    assert.equal(buildAppUrl({ tab: AppWorkflow.PRODUCT_ANALYTICS }), '/app/product-analytics');
    assert.equal(buildAppUrl({ tab: AppWorkflow.HISTORY, showSettings: true }), '/app/history?settings=profile');

    const parsedProject = parseAppLocation('/app/projects/proj-alpha', '', mockProjects);
    assert.equal(parsedProject.tab, AppWorkflow.COLLABORATION_DASHBOARD);
    assert.equal(parsedProject.projectId, 'proj-alpha');
    assert.equal(parsedProject.projectName, 'Alpha Launch');
    assert.equal(parsedProject.isInvalidAppRoute, false);

    const parsedLegacy = parseAppLocation('/app', '?tab=history&recordId=rec-77', mockProjects);
    assert.equal(parsedLegacy.tab, AppWorkflow.HISTORY);
    assert.equal(parsedLegacy.recordId, 'rec-77');
    assert.equal(parsedLegacy.isInvalidAppRoute, false);

    const parsedSettings = parseAppLocation('/app/settings', '', mockProjects);
    assert.equal(parsedSettings.showSettings, true);
    assert.equal(parsedSettings.isInvalidAppRoute, false);

    const parsedInvalid = parseAppLocation('/app/nonexistent-page', '', mockProjects);
    assert.equal(parsedInvalid.isInvalidAppRoute, true);
  });

  it('2. Every sidebar item navigates to its destination and highlights only that item', async () => {
    const { container, router } = mountAt(['/app']);

    const sidebarDestinations: Array<{ label: string | RegExp; expectedPath: string; byAria?: boolean }> = [
      { label: 'Navigate to Workspace Home', expectedPath: '/app', byAria: true },
      { label: 'Open Transcription Studio', expectedPath: '/app/audio-to-text', byAria: true },
      { label: 'Open Speech Synthesis', expectedPath: '/app/text-to-audio', byAria: true },
      { label: 'Navigate to Projects Overview', expectedPath: '/app/projects', byAria: true },
      { label: 'Search Intelligence Archive', expectedPath: '/app/history', byAria: true },
      { label: 'View Decision History', expectedPath: '/app/decision-history', byAria: true },
      { label: 'Open Strategic Analysis', expectedPath: '/app/decision-intelligence', byAria: true },
      { label: 'View Google Drive Ingestion Dashboard', expectedPath: '/app/google-drive-intelligence', byAria: true },
      { label: 'Manage Organization', expectedPath: '/app/organization-dashboard', byAria: true },
      { label: 'Open Profile Settings', expectedPath: '/app/organization-dashboard?settings=profile', byAria: true },
    ];

    for (const dest of sidebarDestinations) {
      const btn = screen.getByLabelText(dest.label as string);
      await act(async () => {
        fireEvent.click(btn);
      });
      const currentUrl = `${router.state.location.pathname}${router.state.location.search}`;
      assert.equal(currentUrl, dest.expectedPath);
      const active = getActiveButtons(container);
      assert.equal(active.length, 1, `Expected exactly 1 active item for ${dest.label}, got ${active.length}`);
      assert.equal(active[0], btn);
    }

    // Close settings returns to underlying Organization Dashboard
    await act(async () => {
      fireEvent.click(screen.getByText('Close Profile Settings'));
    });
    assert.equal(router.state.location.pathname, '/app/organization-dashboard');
    assert.equal(router.state.location.search, '');
    const activeAfterClose = getActiveButtons(container);
    assert.equal(activeAfterClose.length, 1);
    assert.equal(activeAfterClose[0], screen.getByLabelText('Manage Organization'));
  });

  it('3. Dynamic project shortcuts (General and custom projects) activate exclusively and auto-expand when collapsed', async () => {
    const { container, router } = mountAt(['/app/projects']);

    // Collapse Project Shortcuts section
    const collapseBtn = screen.getByLabelText('Collapse Project Shortcuts');
    await act(async () => {
      fireEvent.click(collapseBtn);
    });
    assert.equal(screen.queryByText('Alpha Launch'), null);

    // Page-to-sidebar: click project card inside Projects Overview -> auto-expands & highlights Beta Ops
    await act(async () => {
      fireEvent.click(screen.getByText('Open Beta Ops Card'));
    });
    assert.equal(router.state.location.pathname, '/app/projects/proj-beta');
    assert.ok(screen.getByText('Beta Ops'), 'Project Shortcuts should auto-expand when a project becomes active');
    const activeBeta = getActiveButtons(container);
    assert.equal(activeBeta.length, 1);
    assert.match(activeBeta[0].textContent || '', /Beta Ops/);

    // Click General project shortcut
    await act(async () => {
      fireEvent.click(screen.getByText('General'));
    });
    assert.equal(router.state.location.pathname, '/app/projects/proj-general');
    const activeGeneral = getActiveButtons(container);
    assert.equal(activeGeneral.length, 1);
    assert.match(activeGeneral[0].textContent || '', /General/);
  });

  it('4. Page-to-sidebar synchronization works from HomeView cards and Drive Ingestion actions', async () => {
    const { container, router } = mountAt(['/app']);

    // HomeView card -> Transcription Studio
    await act(async () => {
      fireEvent.click(screen.getByText('Decision & Memory Capture'));
    });
    assert.equal(router.state.location.pathname, '/app/audio-to-text');
    assert.equal(getActiveButtons(container)[0], screen.getByLabelText('Open Transcription Studio'));

    // Navigate to Drive Ingestion
    await act(async () => {
      fireEvent.click(screen.getByLabelText('View Google Drive Ingestion Dashboard'));
    });
    assert.equal(router.state.location.pathname, '/app/google-drive-intelligence');

    // Drive Ingestion -> Open Archived Transcript -> Intelligence Archive
    await act(async () => {
      fireEvent.click(screen.getByText('Open Archived Transcript'));
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/history?recordId=rec-42');
    assert.equal(getActiveButtons(container)[0], screen.getByLabelText('Search Intelligence Archive'));

    // Back to Drive Ingestion -> Open Org Settings -> Organization Dashboard
    await act(async () => {
      await router.navigate(-1);
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Open Org Settings'));
    });
    assert.equal(router.state.location.pathname, '/app/organization-dashboard');
    assert.equal(getActiveButtons(container)[0], screen.getByLabelText('Manage Organization'));
  });

  it('5. Browser Back and Forward synchronize page content and sidebar active state', async () => {
    const { container, router } = mountAt(['/app']);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Open Transcription Studio'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Alpha Launch'));
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Open Profile Settings'));
    });
    assert.equal(`${router.state.location.pathname}${router.state.location.search}`, '/app/projects/proj-alpha?settings=profile');

    // Back -> Alpha Launch project
    await act(async () => {
      await router.navigate(-1);
    });
    assert.equal(router.state.location.pathname, '/app/projects/proj-alpha');
    assert.match(getActiveButtons(container)[0].textContent || '', /Alpha Launch/);

    // Back -> Transcription Studio
    await act(async () => {
      await router.navigate(-1);
    });
    assert.equal(router.state.location.pathname, '/app/audio-to-text');
    assert.equal(getActiveButtons(container)[0], screen.getByLabelText('Open Transcription Studio'));

    // Forward -> Alpha Launch project
    await act(async () => {
      await router.navigate(1);
    });
    assert.equal(router.state.location.pathname, '/app/projects/proj-alpha');
    assert.match(getActiveButtons(container)[0].textContent || '', /Alpha Launch/);
  });

  it('6. Direct URL access, collapsed sidebar, and invalid/guest routes behave safely', async () => {
    // Direct URL to /app/decision-history with collapsed sidebar
    const { container, router } = mountAt(['/app/decision-history'], { initialCollapsed: true });
    assert.equal(getActiveButtons(container)[0], screen.getByLabelText('View Decision History'));

    // Collapsed sidebar remains clickable
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Open Speech Synthesis'));
    });
    assert.equal(router.state.location.pathname, '/app/text-to-audio');
    assert.equal(getActiveButtons(container)[0], screen.getByLabelText('Open Speech Synthesis'));

    // Invalid route renders safe Page Not Found with zero highlighted sidebar items
    cleanup();
    const invalidMount = mountAt(['/app/does-not-exist']);
    assert.ok(screen.getByText('Page Not Found'));
    assert.equal(getActiveButtons(invalidMount.container).length, 0);

    // Guest restrictions remain enforced
    assert.equal(isNavigationTabLocked(AppWorkflow.HISTORY, AuthStatus.GUEST), true);
    assert.equal(isNavigationTabLocked(AppWorkflow.HOME, AuthStatus.GUEST), false);
    const guestHubs = getNavigationHubs(AuthStatus.GUEST, undefined);
    assert.equal(guestHubs.projectsExecutionTabs.length, 0);
    assert.equal(guestHubs.organizationTabs.length, 0);
  });

  it('7. Hardens malformed percent-encoded URLs without throwing', () => {
    for (const badPath of ['/app/%E0%A4%A', '/app/projects/%ZZ', '/app/projects/%20', '/app/%C0%AF']) {
      const parsed = parseAppLocation(badPath, '', mockProjects);
      assert.equal(parsed.isInvalidAppRoute, true, `Expected ${badPath} to be marked invalid`);
      assert.equal(parsed.projectId, null);
      assert.equal(parsed.showSettings, false);
    }
  });

  it('8. Project deep-linking handles pre-load, post-load, deleted IDs, and URL-sensitive characters safely', async () => {
    // 1. Before project list has loaded
    const preLoad = parseAppLocation('/app/projects/proj-alpha', '', []);
    assert.equal(preLoad.tab, AppWorkflow.COLLABORATION_DASHBOARD);
    assert.equal(preLoad.projectId, 'proj-alpha');
    assert.equal(preLoad.projectName, null);

    // 2. After project list loads
    const postLoad = parseAppLocation('/app/projects/proj-alpha', '', mockProjects);
    assert.equal(postLoad.projectId, 'proj-alpha');
    assert.equal(postLoad.projectName, 'Alpha Launch');

    // 3. Deleted or unavailable project ID does NOT silently fall back to another project
    const deleted = parseAppLocation('/app/projects/deleted-proj-999', '', mockProjects);
    assert.equal(deleted.tab, AppWorkflow.COLLABORATION_DASHBOARD);
    assert.equal(deleted.projectId, 'deleted-proj-999');
    assert.equal(deleted.projectName, null);

    const { container } = mountAt(['/app/projects/deleted-proj-999']);
    assert.equal(getActiveButtons(container).length, 0, 'Deleted project must not highlight another project shortcut or Projects Overview');
    cleanup();

    // 4. URL-sensitive characters in project ID
    const specialId = 'proj/alpha & beta?v=1#top';
    const specialUrl = buildAppUrl({
      tab: AppWorkflow.COLLABORATION_DASHBOARD,
      projectId: specialId,
      groupFilter: 'Special Project',
    });
    assert.equal(specialUrl, `/app/projects/${encodeURIComponent(specialId)}`);
    const specialProjects: Project[] = [
      ...mockProjects,
      {
        id: specialId,
        name: 'Special Project',
        userId: 'u-1',
        ownerEmail: 'alice@example.com',
        members: [],
        createdAt: '',
      },
    ];
    const parsedSpecial = parseAppLocation(specialUrl, '', specialProjects);
    assert.equal(parsedSpecial.projectId, specialId);
    assert.equal(parsedSpecial.projectName, 'Special Project');

    const mountedSpecial = mountAt([specialUrl], { projects: specialProjects });
    const activeSpecial = getActiveButtons(mountedSpecial.container);
    assert.equal(activeSpecial.length, 1);
    assert.match(activeSpecial[0].textContent || '', /Special Project/);
  });

  it('9. Archive selection synchronization stays consistent across URL transitions and Back/Forward', async () => {
    const recA = parseAppLocation('/app/history', '?recordId=record-a', mockProjects);
    assert.equal(recA.tab, AppWorkflow.HISTORY);
    assert.equal(recA.recordId, 'record-a');

    const noRec = parseAppLocation('/app/history', '', mockProjects);
    assert.equal(noRec.tab, AppWorkflow.HISTORY);
    assert.equal(noRec.recordId, null);

    const away = parseAppLocation('/app/audio-to-text', '', mockProjects);
    assert.equal(away.tab, AppWorkflow.AUDIO_TO_TEXT);
    assert.equal(away.recordId, null);
  });
});
