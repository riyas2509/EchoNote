/**
 * tests/test_google_drive_folder_dom.ts
 *
 * EchoNote Milestone 2C.4.5b.5b:
 * React DOM Test Infrastructure & Google Drive Folder Browser Verification
 *
 * Mounts the production React component `components/GoogleDriveFolderManager.tsx`
 * in an authentic JSDOM environment with React Testing Library, exercising:
 * 1. Initial rendering, empty states, loading states, error states & retries.
 * 2. Add Folder modal lifecycle, form controls, mode switching (browse vs manual).
 * 3. Remote folder browsing, Shared Drives, subfolder navigation, breadcrumbs & pagination.
 * 4. Folder selection preview and explicit registration.
 * 5. Shortcut handling (valid shortcuts with effective IDs, inaccessible shortcuts).
 * 6. Folder lifecycle actions: pause, resume, delete confirmation & cancellation.
 * 7. Identity isolation & race condition suppression via deferred promises (org switch, credential switch).
 * 8. Assessment of IntegrationsView integration boundary.
 */

import '../lib/bootstrapEnv.ts';
import { createRequire } from 'node:module';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// ----------------------------------------------------------------------------
// 1. JSDOM & Browser Environment Setup (MUST run before React / RTL imports)
// ----------------------------------------------------------------------------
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
defineGlobal('HTMLSelectElement', (dom.window as any).HTMLSelectElement);
defineGlobal('Element', dom.window.Element);
defineGlobal('Node', dom.window.Node);
defineGlobal('MutationObserver', dom.window.MutationObserver);
defineGlobal('CustomEvent', dom.window.CustomEvent);
defineGlobal('Event', dom.window.Event);
defineGlobal('KeyboardEvent', dom.window.KeyboardEvent);
defineGlobal('MouseEvent', dom.window.MouseEvent);
defineGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(callback, 0) as any);
defineGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
defineGlobal('IS_REACT_ACT_ENVIRONMENT', true);

// Clear VITE_API_URL so apiClient uses standard same-origin dev resolution for localhost
delete process.env.VITE_API_URL;

// Window matchMedia & ResizeObserver stubs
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

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
defineGlobal('ResizeObserver', MockResizeObserver);

// ----------------------------------------------------------------------------
// 2. Dynamic Imports: Guarantees document.body is present before RTL evaluates
// ----------------------------------------------------------------------------
const React = (await import('react')).default;
const { render, screen, fireEvent, waitFor, cleanup, act } = await import('@testing-library/react');
const { MotionGlobalConfig } = await import('framer-motion');
MotionGlobalConfig.skipAnimations = true;
const { GoogleDriveFolderManager } = await import('../components/GoogleDriveFolderManager.tsx');
import type {
  MonitoredFolderSummary,
  GoogleDriveCredentialSummary,
  ListRemoteFoldersResponse,
} from '../services/googleDriveClient.ts';

// ----------------------------------------------------------------------------
// 3. Test Fixtures & Helpers
// ----------------------------------------------------------------------------

function renderFolderManager(props: any) {
  return render(React.createElement(GoogleDriveFolderManager, props));
}

function getOpenModalButton() {
  return screen.getByRole('button', { name: 'Add Monitored Folder' });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: any) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockCredActive1: GoogleDriveCredentialSummary = {
  id: 'cred_google_1',
  provider: 'google_drive',
  connectedAccountEmail: 'alex@example.com',
  status: 'active',
  createdAt: '2026-11-01T10:00:00Z',
  lastRefreshedAt: '2026-11-20T10:00:00Z',
};

const mockCredActive2: GoogleDriveCredentialSummary = {
  id: 'cred_google_2',
  provider: 'google_drive',
  connectedAccountEmail: 'sarah@example.com',
  status: 'active',
  createdAt: '2026-11-05T12:00:00Z',
  lastRefreshedAt: '2026-11-20T12:00:00Z',
};

const mockFolderActive: MonitoredFolderSummary = {
  id: 'mon_folder_1',
  organizationId: 'org_test_1',
  userId: 'user_test_1',
  sourceType: 'google_drive',
  folderId: 'folder_gdrive_sync',
  displayName: 'Team Sync Recordings',
  status: 'active',
  credentialRef: 'cred_google_1',
  lastSyncAt: '2026-11-25T08:00:00Z',
  createdAt: '2026-11-10T10:00:00Z',
  updatedAt: '2026-11-25T08:00:00Z',
};

const mockFolderPaused: MonitoredFolderSummary = {
  id: 'mon_folder_2',
  organizationId: 'org_test_1',
  userId: 'user_test_1',
  sourceType: 'google_drive',
  folderId: 'folder_gdrive_archived',
  displayName: 'Archived Meeting Audio',
  status: 'paused',
  credentialRef: 'cred_google_1',
  lastSyncAt: '2026-11-20T14:00:00Z',
  createdAt: '2026-11-12T10:00:00Z',
  updatedAt: '2026-11-20T14:00:00Z',
};

// ----------------------------------------------------------------------------
// 4. Test Suite Execution
// ----------------------------------------------------------------------------

describe('Milestone 2C.4.5b.5b: GoogleDriveFolderManager React DOM Verification', () => {
  const originalGlobalFetch = globalThis.fetch;
  const originalWindowFetch = (globalThis.window as any).fetch;
  let fetchMockHandler: (url: string, init?: RequestInit) => Promise<Response>;

  beforeEach(() => {
    document.body.innerHTML = '';
    fetchMockHandler = async (url: string) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(JSON.stringify({ folders: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      return fetchMockHandler(url, init);
    };

    globalThis.fetch = mockFetch;
    (globalThis.window as any).fetch = mockFetch;
    dom.window.fetch = mockFetch as any;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalGlobalFetch;
    (globalThis.window as any).fetch = originalWindowFetch;
    dom.window.fetch = originalWindowFetch;
    document.body.innerHTML = '';
  });

  // ==========================================================================
  // Section A: Initial Rendering & Error/Retry Lifecycle
  // ==========================================================================

  it('A1. mounts successfully and renders loading state initially', async () => {
    const deferred = createDeferred<Response>();
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return deferred.promise;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    assert.ok(screen.getByText('Loading monitored folders...'));

    await act(async () => {
      deferred.resolve(new Response(JSON.stringify({ folders: [] }), { status: 200 }));
    });

    await waitFor(() => {
      assert.strictEqual(screen.queryByText('Loading monitored folders...'), null);
      assert.ok(screen.getByText('No Monitored Folders'));
    });
  });

  it('A2. renders monitored folder table when folders exist', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(
          JSON.stringify({ folders: [mockFolderActive, mockFolderPaused] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Team Sync Recordings'));
      assert.ok(screen.getByText('Archived Meeting Audio'));
      const emailMatches = screen.getAllByText('alex@example.com');
      assert.ok(emailMatches.length >= 1);
    });
  });

  it('A3. renders empty state when folder list is empty', async () => {
    fetchMockHandler = async () => new Response(JSON.stringify({ folders: [] }), { status: 200 });

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(screen.getByText('No Monitored Folders'));
      assert.ok(screen.getByText('Add First Folder'));
    });
  });

  it('A4. renders error state and recovers via Retry button', async () => {
    let callCount = 0;
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/folders')) {
        callCount++;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({ error: 'Backend Firestore query failed.' }),
            { status: 500 }
          );
        }
        return new Response(
          JSON.stringify({ folders: [mockFolderActive] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Failed to load monitored folders'));
      assert.ok(screen.getByText('Backend Firestore query failed.'));
    });

    const retryButton = screen.getByRole('button', { name: /retry/i });
    await act(async () => {
      fireEvent.click(retryButton);
    });

    await waitFor(() => {
      assert.strictEqual(screen.queryByText('Failed to load monitored folders'), null);
      assert.ok(screen.getByText('Team Sync Recordings'));
    });
  });

  it('A5. displays warning banner and disables Add Folder when no active credentials exist', async () => {
    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [],
    });

    await waitFor(() => {
      assert.ok(screen.getByText('No active Google Drive account connected.'));
      const addButton = screen.getByRole('button', { name: 'Add Monitored Folder' });
      assert.strictEqual(addButton.hasAttribute('disabled'), true);
    });
  });

  // ==========================================================================
  // Section B: Add Folder Modal & Mode Switching
  // ==========================================================================

  it('B1. opens modal on user click, renders form controls, and closes on cancel', async () => {
    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(getOpenModalButton());
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    const cancelBtn = screen.getByRole('button', { name: /cancel/i });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      assert.strictEqual(screen.queryByText('Add Monitored Google Drive Folder'), null);
    });
  });

  it('B2. switches between Browse Google Drive and Paste URL/ID modes cleanly', async () => {
    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(getOpenModalButton());
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
      assert.ok(screen.getByText('Browse Google Drive'));
      assert.ok(screen.getByText('Paste URL / ID'));
      assert.ok(screen.getAllByText('My Drive').length >= 1);
    });

    const manualBtn = screen.getByText('Paste URL / ID');
    await act(async () => {
      fireEvent.click(manualBtn);
    });

    await waitFor(() => {
      assert.ok(screen.getByText(/Google Drive Folder URL or Folder ID/));
      assert.ok(screen.getByPlaceholderText(/https:\/\/drive\.google\.com\/drive\/folders/));
    });

    const browseBtn = screen.getByText('Browse Google Drive');
    await act(async () => {
      fireEvent.click(browseBtn);
    });

    await waitFor(() => {
      assert.ok(screen.getAllByText('My Drive').length >= 1);
    });
  });

  it('B3. validates manual input and rejects invalid folder IDs', async () => {
    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Paste URL / ID'));
    });

    const input = screen.getByPlaceholderText(/https:\/\/drive\.google\.com\/drive\/folders/);
    await act(async () => {
      fireEvent.change(input, { target: { value: 'https://evil.com/drive/folders/invalid' } });
    });

    const submitBtn = screen.getByRole('button', { name: /add folder/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      assert.ok(screen.getByText(/Please provide a valid Google Drive folder URL/));
    });
  });

  it('B4. closing and reopening modal resets manual inputs and does not leak stale values', async () => {
    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Paste URL / ID'));
    });

    const input = screen.getByPlaceholderText(/https:\/\/drive\.google\.com\/drive\/folders/);
    await act(async () => {
      fireEvent.change(input, { target: { value: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Paste URL / ID'));
    });

    const freshInput = screen.getByPlaceholderText(/https:\/\/drive\.google\.com\/drive\/folders/) as HTMLInputElement;
    assert.strictEqual(freshInput.value, '');
  });

  // ==========================================================================
  // Section C: Folder Browsing, Breadcrumbs & Pagination
  // ==========================================================================

  it('C1. renders My Drive remote folders on browse initialization', async () => {
    const mockRemoteFolders: ListRemoteFoldersResponse = {
      credentialId: 'cred_google_1',
      scope: 'my_drive',
      parentId: null,
      driveId: null,
      folders: [
        {
          id: 'folder_quarterly',
          name: 'Quarterly Financials',
          mimeType: 'application/vnd.google-apps.folder',
          isShortcut: false,
          targetFolderId: null,
          effectiveFolderId: 'folder_quarterly',
          targetAccessible: true,
          driveId: null,
          modifiedTime: '2026-11-20T10:00:00Z',
        },
        {
          id: 'folder_recordings',
          name: 'Executive Sync Audio',
          mimeType: 'application/vnd.google-apps.folder',
          isShortcut: false,
          targetFolderId: null,
          effectiveFolderId: 'folder_recordings',
          targetAccessible: true,
          driveId: null,
          modifiedTime: '2026-11-22T10:00:00Z',
        },
      ],
      nextPageToken: null,
    };

    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(JSON.stringify(mockRemoteFolders), { status: 200 });
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Quarterly Financials'));
      assert.ok(screen.getByText('Executive Sync Audio'));
    });
  });

  it('C2. navigates into nested subfolder and returns via breadcrumb click', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        const parsed = new URL(url, 'http://localhost:3000');
        const requestedParentId = parsed.searchParams.get('parentId');

        if (requestedParentId === 'folder_quarterly') {
          return new Response(
            JSON.stringify({
              credentialId: 'cred_google_1',
              scope: 'my_drive',
              parentId: 'folder_quarterly',
              driveId: null,
              folders: [
                {
                  id: 'folder_q4_2026',
                  name: 'Q4 2026 Final',
                  mimeType: 'application/vnd.google-apps.folder',
                  isShortcut: false,
                  targetFolderId: null,
                  effectiveFolderId: 'folder_q4_2026',
                  targetAccessible: true,
                  driveId: null,
                  modifiedTime: '2026-11-24T10:00:00Z',
                },
              ],
              nextPageToken: null,
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_quarterly',
                name: 'Quarterly Financials',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_quarterly',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Quarterly Financials'));
    });

    const folderButton = screen.getByText('Quarterly Financials');
    await act(async () => {
      fireEvent.click(folderButton);
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Q4 2026 Final'));
      assert.ok(screen.getByTitle('Quarterly Financials'));
    });

    const rootBreadcrumb = screen.getByTitle('My Drive');
    await act(async () => {
      fireEvent.click(rootBreadcrumb);
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Quarterly Financials'));
    });
  });

  it('C3. loads additional folders when pagination token exists', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        const parsed = new URL(url, 'http://localhost:3000');
        const token = parsed.searchParams.get('pageToken');
        if (token === 'page_2') {
          return new Response(
            JSON.stringify({
              credentialId: 'cred_google_1',
              scope: 'my_drive',
              parentId: null,
              driveId: null,
              folders: [
                {
                  id: 'folder_page_2',
                  name: 'Page 2 Audio Notes',
                  mimeType: 'application/vnd.google-apps.folder',
                  isShortcut: false,
                  targetFolderId: null,
                  effectiveFolderId: 'folder_page_2',
                  targetAccessible: true,
                  driveId: null,
                  modifiedTime: '2026-11-20T10:00:00Z',
                },
              ],
              nextPageToken: null,
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_page_1',
                name: 'Page 1 Meetings',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_page_1',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: 'page_2',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Page 1 Meetings'));
      assert.ok(screen.getByRole('button', { name: /load more folders/i }));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /load more folders/i }));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Page 1 Meetings'));
      assert.ok(screen.getByText('Page 2 Audio Notes'));
      assert.strictEqual(screen.queryByRole('button', { name: /load more folders/i }), null);
    });
  });

  it('C4. switches to Shared Drives tab, lists shared drives, and navigates into a drive', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/drives')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            drives: [{ id: 'drive_eng', name: 'Engineering Team Shared Drive' }],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'shared_drive',
            parentId: null,
            driveId: 'drive_eng',
            folders: [
              {
                id: 'folder_architecture',
                name: 'System Architecture Recordings',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_architecture',
                targetAccessible: true,
                driveId: 'drive_eng',
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    const sharedDrivesTab = screen.getByRole('button', { name: /shared drives/i });
    await act(async () => {
      fireEvent.click(sharedDrivesTab);
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Engineering Team Shared Drive'));
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Engineering Team Shared Drive'));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('System Architecture Recordings'));
    });
  });

  it('C5. switches to Shared with Me tab, requests scope=shared_with_me, and renders shared folders', async () => {
    const scopesRequested: string[] = [];
    let capturedParentId: string | null = null;

    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        const u = new URL(url, 'http://localhost');
        const s = u.searchParams.get('scope');
        if (s) scopesRequested.push(s);
        capturedParentId = u.searchParams.get('parentId');

        if (s === 'shared_with_me') {
          return new Response(
            JSON.stringify({
              credentialId: 'cred_google_1',
              scope: 'shared_with_me',
              parentId: null,
              driveId: null,
              folders: [
                {
                  id: 'folder_client_collab',
                  name: 'Client Collaboration Audio',
                  mimeType: 'application/vnd.google-apps.folder',
                  isShortcut: false,
                  targetFolderId: null,
                  effectiveFolderId: 'folder_client_collab',
                  targetAccessible: true,
                  driveId: null,
                  modifiedTime: '2026-11-20T10:00:00Z',
                },
              ],
              nextPageToken: null,
            }),
            { status: 200 }
          );
        } else if (capturedParentId === 'folder_client_collab') {
          return new Response(
            JSON.stringify({
              credentialId: 'cred_google_1',
              scope: 'my_drive',
              parentId: 'folder_client_collab',
              driveId: null,
              folders: [
                {
                  id: 'subfolder_q3_reviews',
                  name: 'Q3 Reviews',
                  mimeType: 'application/vnd.google-apps.folder',
                  isShortcut: false,
                  targetFolderId: null,
                  effectiveFolderId: 'subfolder_q3_reviews',
                  targetAccessible: true,
                  driveId: null,
                  modifiedTime: '2026-11-20T10:00:00Z',
                },
              ],
              nextPageToken: null,
            }),
            { status: 200 }
          );
        }
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    const sharedWithMeTab = screen.getByRole('button', { name: /shared with me/i });
    await act(async () => {
      fireEvent.click(sharedWithMeTab);
    });

    await waitFor(() => {
      assert.ok(scopesRequested.includes('shared_with_me'));
      assert.ok(screen.getByText('Client Collaboration Audio'));
      assert.ok(screen.getAllByText('Shared with Me').length >= 1);
    });

    // Drill into the folder
    await act(async () => {
      fireEvent.click(screen.getByText('Client Collaboration Audio'));
    });

    await waitFor(() => {
      assert.strictEqual(capturedParentId, 'folder_client_collab');
      assert.ok(screen.getByText('Q3 Reviews'));
    });
  });

  // ==========================================================================
  // Section D: Folder Selection & Registration
  // ==========================================================================

  it('D1. selecting a folder populates preview without triggering registration call', async () => {
    let registrationFired = false;
    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/api/integrations/google-drive/folders')) {
        registrationFired = true;
        return new Response(JSON.stringify({ success: true, folder: mockFolderActive }), { status: 201 });
      }
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_design_review',
                name: 'Product Design Reviews',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_design_review',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Product Design Reviews'));
    });

    const selectBtn = screen.getByRole('button', { name: /^select$/i });
    await act(async () => {
      fireEvent.click(selectBtn);
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Selected: Product Design Reviews'));
      assert.ok(screen.getByRole('button', { name: /^selected$/i }));
    });

    assert.strictEqual(registrationFired, false);
  });

  it('D2. submitting Add Folder registers folder and refreshes monitored list', async () => {
    let registeredPayload: any = null;

    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/api/integrations/google-drive/folders')) {
        registeredPayload = JSON.parse(init.body as string);
        return new Response(
          JSON.stringify({
            success: true,
            folder: {
              ...mockFolderActive,
              folderId: 'folder_design_review',
              displayName: 'Product Design Reviews',
            },
          }),
          { status: 201 }
        );
      }
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_design_review',
                name: 'Product Design Reviews',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_design_review',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        if (registeredPayload) {
          return new Response(
            JSON.stringify({
              folders: [
                {
                  ...mockFolderActive,
                  folderId: 'folder_design_review',
                  displayName: 'Product Design Reviews',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ folders: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Product Design Reviews'));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^select$/i }));
    });

    const submitBtn = screen.getByRole('button', { name: /add folder/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      assert.strictEqual(registeredPayload?.folderId, 'folder_design_review');
      assert.strictEqual(registeredPayload?.credentialId, 'cred_google_1');
      assert.ok(screen.getByText('Product Design Reviews'));
      assert.strictEqual(screen.queryByText('Add Monitored Google Drive Folder'), null);
    });
  });

  it('D3. prevents duplicate submission while registration is pending', async () => {
    const deferredReg = createDeferred<Response>();
    let postCount = 0;

    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/api/integrations/google-drive/folders')) {
        postCount++;
        return deferredReg.promise;
      }
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_locked',
                name: 'Locked Registration Test',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_locked',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Locked Registration Test'));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^select$/i }));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Selected: Locked Registration Test'));
    });

    const submitBtn = screen.getByRole('button', { name: /add folder/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Registering...'));
      assert.strictEqual(postCount, 1);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /registering/i }));
    });
    assert.strictEqual(postCount, 1);

    await act(async () => {
      deferredReg.resolve(
        new Response(
          JSON.stringify({
            success: true,
            folder: { ...mockFolderActive, folderId: 'folder_locked', displayName: 'Locked Registration Test' },
          }),
          { status: 201 }
        )
      );
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    await waitFor(() => {
      assert.strictEqual(screen.queryByText('Registering...'), null);
    });
  });

  // ==========================================================================
  // Section E: Shortcut Handling
  // ==========================================================================

  it('E1. displays shortcut badge and selects target folder for valid shortcut', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'shortcut_item_1',
                name: 'Shortcut to Sales Audio',
                mimeType: 'application/vnd.google-apps.shortcut',
                isShortcut: true,
                targetFolderId: 'target_folder_sales_999',
                effectiveFolderId: 'target_folder_sales_999',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Shortcut to Sales Audio'));
      assert.ok(screen.getByText('Shortcut'));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^select$/i }));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Selected: Shortcut to Sales Audio'));
    });
  });

  it('E2. marks inaccessible shortcut and disables selection', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'shortcut_inaccessible',
                name: 'Deleted Project Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                isShortcut: true,
                targetFolderId: 'missing_target_000',
                effectiveFolderId: 'shortcut_inaccessible',
                targetAccessible: false,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Deleted Project Shortcut'));
      assert.ok(screen.getByText('Inaccessible Shortcut'));
      const selectBtn = screen.getByRole('button', { name: /^select$/i });
      assert.strictEqual(selectBtn.hasAttribute('disabled'), true);
    });
  });

  it('E3. unresolved shortcut with missing target ID cannot be selected or registered as ordinary folder', async () => {
    let registrationAttempts = 0;
    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/api/integrations/google-drive/folders')) {
        registrationAttempts++;
        return new Response(JSON.stringify({ success: true }), { status: 201 });
      }
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'shortcut_unresolved_id',
                name: 'Unresolved Broken Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                isShortcut: true,
                targetFolderId: null,
                effectiveFolderId: null,
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Unresolved Broken Shortcut'));
      assert.ok(screen.getByRole('button', { name: /^select$/i }));
    });

    // 1. Attempt to select unresolved shortcut
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^select$/i }));
    });

    // Verifies inline error appears and selection preview is NOT populated
    await waitFor(() => {
      assert.ok(screen.getByText('Folder target identifier is unavailable.'));
      assert.strictEqual(screen.queryByText(/Selected: Unresolved Broken Shortcut/), null);
    });

    // 2. Attempt to register without a valid selection
    const submitBtn = screen.getByRole('button', { name: /add folder/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // Verifies form submission is blocked: zero network calls and validation error rendered
    await waitFor(() => {
      assert.strictEqual(registrationAttempts, 0, 'Zero registration POST calls dispatched');
      assert.ok(screen.getByText(/Please provide a valid Google Drive folder URL/));
    });
  });

  it('E4. cross-drive shortcut resolves target driveId metadata upon navigation and registers target folderId', async () => {
    let registrationPayload: any = null;
    let metadataFetchedForId: string | null = null;
    let remoteFoldersParams: { scope?: string; driveId?: string; parentId?: string } = {};

    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/api/integrations/google-drive/folders')) {
        registrationPayload = JSON.parse(init.body as string);
        return new Response(
          JSON.stringify({
            success: true,
            folder: {
              ...mockFolderActive,
              folderId: registrationPayload.folderId,
              displayName: 'Engineering Shared Cross-Drive Shortcut',
            },
          }),
          { status: 201 }
        );
      }
      if (url.includes('/api/integrations/google-drive/remote/folders/target_eng_shared_folder')) {
        metadataFetchedForId = 'target_eng_shared_folder';
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            id: 'target_eng_shared_folder',
            name: 'Target Engineering Shared Drive Root',
            mimeType: 'application/vnd.google-apps.folder',
            driveId: 'shared_drive_eng_001',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        const u = new URL(url, 'http://localhost');
        remoteFoldersParams = {
          scope: u.searchParams.get('scope') || undefined,
          driveId: u.searchParams.get('driveId') || undefined,
          parentId: u.searchParams.get('parentId') || undefined,
        };

        if (remoteFoldersParams.scope === 'shared_drive') {
          return new Response(
            JSON.stringify({
              credentialId: 'cred_google_1',
              scope: 'shared_drive',
              parentId: 'target_eng_shared_folder',
              driveId: 'shared_drive_eng_001',
              folders: [
                {
                  id: 'eng_nested_sprint_audio',
                  name: 'Sprint 99 Standups',
                  mimeType: 'application/vnd.google-apps.folder',
                  isShortcut: false,
                  targetFolderId: null,
                  effectiveFolderId: 'eng_nested_sprint_audio',
                  targetAccessible: true,
                  driveId: 'shared_drive_eng_001',
                  modifiedTime: '2026-11-20T10:00:00Z',
                },
              ],
              nextPageToken: null,
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'shortcut_cross_drive',
                name: 'Engineering Shared Cross-Drive Shortcut',
                mimeType: 'application/vnd.google-apps.shortcut',
                isShortcut: true,
                targetFolderId: 'target_eng_shared_folder',
                effectiveFolderId: 'target_eng_shared_folder',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Engineering Shared Cross-Drive Shortcut'));
    });

    // 1. First verify selection targets the targetFolderId rather than the shortcut ID
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^select$/i }));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Selected: Engineering Shared Cross-Drive Shortcut'));
    });

    const submitBtn = screen.getByRole('button', { name: /add folder/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      assert.strictEqual(
        registrationPayload?.folderId,
        'target_eng_shared_folder',
        'Registration must target effectiveFolderId / targetFolderId, NOT the shortcut resource ID'
      );
    });

    // 2. Next test navigation into cross-drive shortcut: opens target drive with verified driveId
    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Engineering Shared Cross-Drive Shortcut'));
    });

    // Click on the folder name button to navigate
    await act(async () => {
      fireEvent.click(screen.getByText('Engineering Shared Cross-Drive Shortcut'));
    });

    await waitFor(() => {
      assert.strictEqual(metadataFetchedForId, 'target_eng_shared_folder');
      assert.strictEqual(remoteFoldersParams.scope, 'shared_drive');
      assert.strictEqual(remoteFoldersParams.driveId, 'shared_drive_eng_001');
      assert.strictEqual(remoteFoldersParams.parentId, 'target_eng_shared_folder');
      assert.ok(screen.getByText('Sprint 99 Standups'));
    });
  });

  // ==========================================================================
  // Section F: Folder Lifecycle Actions (Pause, Resume, Delete)
  // ==========================================================================

  it('F1. pauses an active monitored folder and updates status badge', async () => {
    let pauseRequested = false;
    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/folders/mon_folder_1/pause')) {
        pauseRequested = true;
        return new Response(JSON.stringify({ success: true, status: 'paused', id: 'mon_folder_1' }), { status: 200 });
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(
          JSON.stringify({
            folders: [
              pauseRequested ? { ...mockFolderActive, status: 'paused' } : mockFolderActive,
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Team Sync Recordings'));
      assert.ok(screen.getByRole('button', { name: /^pause$/i }));
      assert.ok(screen.getByText('Active'));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^pause$/i }));
    });

    await waitFor(() => {
      assert.strictEqual(pauseRequested, true);
      assert.ok(screen.getByText('Paused'));
      assert.ok(screen.getByRole('button', { name: /^resume$/i }));
      assert.strictEqual(screen.queryByRole('button', { name: /^pause$/i }), null);
    });
  });

  it('F2. resumes a paused monitored folder and updates status badge', async () => {
    let resumeRequested = false;
    fetchMockHandler = async (url, init) => {
      if (init?.method === 'POST' && url.includes('/folders/mon_folder_2/resume')) {
        resumeRequested = true;
        return new Response(JSON.stringify({ success: true, status: 'active', id: 'mon_folder_2' }), { status: 200 });
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(
          JSON.stringify({
            folders: [
              resumeRequested ? { ...mockFolderPaused, status: 'active' } : mockFolderPaused,
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Archived Meeting Audio'));
      assert.ok(screen.getByRole('button', { name: /^resume$/i }));
      assert.ok(screen.getByText('Paused'));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^resume$/i }));
    });

    await waitFor(() => {
      assert.strictEqual(resumeRequested, true);
      assert.ok(screen.getByText('Active'));
      assert.ok(screen.getByRole('button', { name: /^pause$/i }));
      assert.strictEqual(screen.queryByRole('button', { name: /^resume$/i }), null);
    });
  });

  it('F3. opens delete confirmation modal, cancels without deleting, then confirms and deletes', async () => {
    let deleteRequested = false;
    fetchMockHandler = async (url, init) => {
      if (init?.method === 'DELETE' && url.includes('/folders/mon_folder_1')) {
        deleteRequested = true;
        return new Response(JSON.stringify({ success: true, status: 'disconnected', id: 'mon_folder_1' }), { status: 200 });
      }
      if (url.includes('/api/integrations/google-drive/folders')) {
        return new Response(
          JSON.stringify({
            folders: deleteRequested ? [] : [mockFolderActive],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await waitFor(() => {
      assert.ok(screen.getByTitle('Remove folder from monitoring'));
    });

    // 1. Click delete icon
    await act(async () => {
      fireEvent.click(screen.getByTitle('Remove folder from monitoring'));
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Remove Monitored Folder'));
      assert.ok(screen.getByRole('button', { name: /confirm remove/i }));
    });

    // 2. Click Cancel
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    assert.strictEqual(deleteRequested, false);
    assert.ok(screen.getAllByText('Team Sync Recordings').length >= 1);

    // 3. Confirm deletion
    await act(async () => {
      fireEvent.click(screen.getByTitle('Remove folder from monitoring'));
    });

    await waitFor(() => {
      assert.ok(screen.getByRole('button', { name: /confirm remove/i }));
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /confirm remove/i }));
    });

    await waitFor(() => {
      assert.strictEqual(deleteRequested, true);
      assert.strictEqual(screen.queryByText('Team Sync Recordings'), null);
    });
  });

  // ==========================================================================
  // Section G: Identity Isolation & Asynchronous Stale Race Conditions
  // ==========================================================================

  it('G1. organization change while folder list is pending suppresses stale response', async () => {
    const deferredOrg1 = createDeferred<Response>();
    const deferredOrg2 = createDeferred<Response>();

    fetchMockHandler = async (url) => {
      if (url.includes('organizationId=org_alpha')) {
        return deferredOrg1.promise;
      }
      if (url.includes('organizationId=org_beta')) {
        return deferredOrg2.promise;
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    const { rerender } = renderFolderManager({
      organization: { id: 'org_alpha', name: 'Alpha Corp' },
      credentials: [mockCredActive1],
    });

    rerender(
      React.createElement(GoogleDriveFolderManager, {
        organization: { id: 'org_beta', name: 'Beta Corp' },
        credentials: [mockCredActive1],
      })
    );

    await act(async () => {
      deferredOrg1.resolve(
        new Response(
          JSON.stringify({
            folders: [
              {
                ...mockFolderActive,
                id: 'mon_stale_alpha',
                displayName: 'Stale Alpha Folder',
                organizationId: 'org_alpha',
              },
            ],
          }),
          { status: 200 }
        )
      );
    });

    assert.strictEqual(screen.queryByText('Stale Alpha Folder'), null);

    await act(async () => {
      deferredOrg2.resolve(
        new Response(
          JSON.stringify({
            folders: [
              {
                ...mockFolderActive,
                id: 'mon_fresh_beta',
                displayName: 'Fresh Beta Folder',
                organizationId: 'org_beta',
              },
            ],
          }),
          { status: 200 }
        )
      );
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Fresh Beta Folder'));
      assert.strictEqual(screen.queryByText('Stale Alpha Folder'), null);
    });
  });

  it('G2. credential transition while browse request is pending suppresses stale browse state', async () => {
    const deferredCred1 = createDeferred<Response>();
    const deferredCred2 = createDeferred<Response>();

    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        if (url.includes('credentialId=cred_google_1')) {
          return deferredCred1.promise;
        }
        if (url.includes('credentialId=cred_google_2')) {
          return deferredCred2.promise;
        }
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Org' },
      credentials: [mockCredActive1, mockCredActive2],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    const credSelect = screen.getByRole('combobox');
    await act(async () => {
      fireEvent.change(credSelect, { target: { value: 'cred_google_2' } });
    });

    await act(async () => {
      deferredCred1.resolve(
        new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_cred1',
                name: 'Private Credential 1 Folder',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_cred1',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        )
      );
    });

    assert.strictEqual(screen.queryByText('Private Credential 1 Folder'), null);

    await act(async () => {
      deferredCred2.resolve(
        new Response(
          JSON.stringify({
            credentialId: 'cred_google_2',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_cred2',
                name: 'Authorized Credential 2 Folder',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_cred2',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        )
      );
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Authorized Credential 2 Folder'));
      assert.strictEqual(screen.queryByText('Private Credential 1 Folder'), null);
    });
  });

  it('G3. modal immediately closes and resets when organization prop changes without sleep', async () => {
    const deferredOrg1Browse = createDeferred<Response>();
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return deferredOrg1Browse.promise;
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    const { rerender } = renderFolderManager({
      organization: { id: 'org_alpha', name: 'Alpha Org' },
      credentials: [mockCredActive1],
    });

    // 1. Open modal in Org Alpha
    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
    });

    // Type into input to establish old form state
    const manualBtn = screen.getByText('Paste URL / ID');
    await act(async () => {
      fireEvent.click(manualBtn);
    });
    const input = screen.getByPlaceholderText(/https:\/\/drive\.google\.com\/drive\/folders/);
    await act(async () => {
      fireEvent.change(input, { target: { value: 'https://drive.google.com/drive/folders/alpha_secret_folder' } });
    });

    // 2. Organization changes to Org Beta: commit immediately via act with ZERO sleep
    await act(async () => {
      rerender(
        React.createElement(GoogleDriveFolderManager, {
          organization: { id: 'org_beta', name: 'Beta Org' },
          credentials: [mockCredActive1],
        })
      );
    });

    // 3. Assert immediately: stale modal is gone immediately after transition
    assert.strictEqual(
      screen.queryByText('Add Monitored Google Drive Folder'),
      null,
      'Modal must be suppressed immediately upon organization change'
    );
    assert.strictEqual(
      screen.queryByDisplayValue('https://drive.google.com/drive/folders/alpha_secret_folder'),
      null,
      'Old form state must not be exposed in DOM under new identity'
    );

    // 4. Resolve the stale Org Alpha browse request
    await act(async () => {
      deferredOrg1Browse.resolve(
        new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'alpha_stale_folder',
                name: 'Alpha Confidential Recordings',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'alpha_stale_folder',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        )
      );
    });

    // 5. Stale response cannot repopulate new identity's UI or reopen modal
    assert.strictEqual(screen.queryByText('Add Monitored Google Drive Folder'), null);
    assert.strictEqual(screen.queryByText('Alpha Confidential Recordings'), null);

    // 6. When opening modal under Org Beta, form input is completely reset and clean
    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Paste URL / ID'));
    });
    const betaInput = screen.getByPlaceholderText(/https:\/\/drive\.google\.com\/drive\/folders/) as HTMLInputElement;
    assert.strictEqual(betaInput.value, '', 'New modal opens with completely pristine input');
  });

  it('G4. unmounting component while asynchronous request is pending produces zero React unmount errors or unhandled rejections', async () => {
    const deferred = createDeferred<Response>();
    fetchMockHandler = async () => deferred.promise;

    const capturedErrors: string[] = [];
    const capturedWarnings: string[] = [];
    const unhandledRejections: any[] = [];

    const originalConsoleError = console.error;
    const originalConsoleWarn = console.warn;
    const rejectionHandler = (reason: any) => {
      unhandledRejections.push(reason);
    };

    process.on('unhandledRejection', rejectionHandler);
    console.error = (...args: any[]) => {
      const msg = args.map((a) => (typeof a === 'string' ? a : a?.message || String(a))).join(' ');
      capturedErrors.push(msg);
      originalConsoleError.apply(console, args);
    };
    console.warn = (...args: any[]) => {
      const msg = args.map((a) => (typeof a === 'string' ? a : a?.message || String(a))).join(' ');
      capturedWarnings.push(msg);
      originalConsoleWarn.apply(console, args);
    };

    try {
      // 1. Mount the component and start the pending asynchronous request
      const { unmount } = renderFolderManager({
        organization: { id: 'org_test_1', name: 'Test Org' },
        credentials: [mockCredActive1],
      });

      // 2. Unmount the component tree while the request is still pending
      unmount();

      // 3. Resolve the pending asynchronous request after unmount within act
      await act(async () => {
        deferred.resolve(
          new Response(JSON.stringify({ folders: [mockFolderActive] }), { status: 200 })
        );
      });

      // 4. Deterministically complete the Node event-loop turn so unhandledRejection events can flush
      await new Promise<void>((resolve) => setImmediate(resolve));

      // 5. Meaningfully inspect both captured warnings and errors for React lifecycle or unmount issues
      const badStateErrors = capturedErrors.filter(
        (e) =>
          e.includes("Can't perform a React state update on an unmounted component") ||
          e.includes('not wrapped in act') ||
          e.includes('memory leak')
      );
      const badStateWarnings = capturedWarnings.filter(
        (w) =>
          w.includes("Can't perform a React state update on an unmounted component") ||
          w.includes('not wrapped in act') ||
          w.includes('memory leak')
      );

      assert.strictEqual(
        badStateErrors.length,
        0,
        `Unexpected React lifecycle errors after unmount: ${badStateErrors.join('; ')}`
      );
      assert.strictEqual(
        badStateWarnings.length,
        0,
        `Unexpected React lifecycle warnings after unmount: ${badStateWarnings.join('; ')}`
      );

      // 6. Assert zero unhandled promise rejections were emitted during or after the unmount turn
      assert.strictEqual(
        unhandledRejections.length,
        0,
        `Unexpected unhandled promise rejections after unmount: ${unhandledRejections
          .map((r) => r?.message || String(r))
          .join('; ')}`
      );
    } finally {
      // 7. Ensure listeners and original console methods are restored even if assertions fail
      process.off('unhandledRejection', rejectionHandler);
      console.error = originalConsoleError;
      console.warn = originalConsoleWarn;
    }
  });

  it('G5. credential disconnection while browsing immediately closes modal and clears stale browse state', async () => {
    fetchMockHandler = async (url) => {
      if (url.includes('/api/integrations/google-drive/remote/folders')) {
        return new Response(
          JSON.stringify({
            credentialId: 'cred_google_1',
            scope: 'my_drive',
            parentId: null,
            driveId: null,
            folders: [
              {
                id: 'folder_cred1_secret',
                name: 'Confidential Client Audio',
                mimeType: 'application/vnd.google-apps.folder',
                isShortcut: false,
                targetFolderId: null,
                effectiveFolderId: 'folder_cred1_secret',
                targetAccessible: true,
                driveId: null,
                modifiedTime: '2026-11-20T10:00:00Z',
              },
            ],
            nextPageToken: null,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ folders: [] }), { status: 200 });
    };

    const { rerender } = renderFolderManager({
      organization: { id: 'org_test_1', name: 'Test Organization' },
      credentials: [mockCredActive1],
    });

    await act(async () => {
      fireEvent.click(getOpenModalButton());
    });

    await waitFor(() => {
      assert.ok(screen.getByText('Add Monitored Google Drive Folder'));
      assert.ok(screen.getByText('Confidential Client Audio'));
    });

    // Credential is now disconnected (credentials array becomes empty)
    await act(async () => {
      rerender(
        React.createElement(GoogleDriveFolderManager, {
          organization: { id: 'org_test_1', name: 'Test Organization' },
          credentials: [],
        })
      );
    });

    // Assert immediately: modal must be closed, stale confidential folder is removed from DOM
    assert.strictEqual(
      screen.queryByText('Add Monitored Google Drive Folder'),
      null,
      'Modal must immediately close upon credential disconnection'
    );
    assert.strictEqual(
      screen.queryByText('Confidential Client Audio'),
      null,
      'Stale browse results from disconnected credential must be completely wiped from DOM'
    );

    // Warning banner is displayed and Add Folder button is disabled
    assert.ok(screen.getByText('No active Google Drive account connected.'));
    const addBtn = screen.getByRole('button', { name: 'Add Monitored Folder' });
    assert.strictEqual(addBtn.hasAttribute('disabled'), true);
  });

  // ==========================================================================
  // Section H: Component Isolation Boundary & Explicit Scope Documentation
  // ==========================================================================

  it('H1. documents isolated component test scope: GoogleDriveFolderManager is tested in isolation', () => {
    // Explicit boundary documentation:
    // GoogleDriveFolderManager is designed as a self-contained, prop-driven component
    // that operates with zero direct dependencies on Firebase Auth context or Firebase emulators.
    //
    // IntegrationsView is explicitly NOT mounted in this test suite because IntegrationsView
    // imports `auth` from `firebase.ts` which evaluates Firebase configuration at module
    // load time and throws: "[Firebase Configuration Error]: Local development requires Firestore
    // and Storage emulators to be configured."
    //
    // This suite exclusively and authoritatively validates GoogleDriveFolderManager
    // mounting and interaction in hermetic isolation.
    assert.strictEqual(typeof GoogleDriveFolderManager, 'function');
    assert.strictEqual(GoogleDriveFolderManager.name, 'GoogleDriveFolderManager');
  });
});
